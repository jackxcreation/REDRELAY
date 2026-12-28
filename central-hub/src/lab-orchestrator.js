"use strict";

const WebSocket = require("ws");
const { sendAgentControlFrame } = require("./relay");

const sseClients = new Set();

const bridgeState = {
  configured: false,
  baseUrl: "",
  wsUrl: "",
  transport: "unconfigured", // "wss" | "http_fallback" | "connecting" | "unconfigured"
  wsConnected: false,
  running: false,
  activeRun: null,
  lastHttpSyncAt: null,
  lastError: null,
  lastStatus: null,
  recentEvents: [],
  ws: null,
  reconnectTimer: null,
  pingTimer: null,
  backoffMs: 2000,
  stopping: false
};

function getLabConfig() {
  const rawUrl = String(process.env.LAB_SERVICE_URL || "").trim().replace(/\/+$/, "");
  const secret = String(process.env.LAB_API_SECRET || "").trim();
  if (!rawUrl) return { configured: false, baseUrl: "", wsUrl: "", secret: "" };
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return { configured: false, baseUrl: "", wsUrl: "", secret: "" }; }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname))) {
    return { configured: false, baseUrl: "", wsUrl: "", secret: "" };
  }
  const baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, "");
  const wsUrl = baseUrl.replace(/^http/i, "ws") + "/ws/lab";
  return { configured: true, baseUrl, wsUrl, secret };
}

function broadcastSse(eventName, payload) {
  const frame = "event: " + eventName + "\ndata: " + JSON.stringify(payload) + "\n\n";
  for (const res of Array.from(sseClients)) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

function pushBridgeEvent(ev) {
  const item = Object.assign({ ts: new Date().toISOString() }, ev);
  bridgeState.recentEvents.push(item);
  if (bridgeState.recentEvents.length > 80) bridgeState.recentEvents.shift();
  broadcastSse("lab_event", item);
}

async function labHttpRequest(method, apiPath, body, timeoutMs = 15000) {
  const cfg = getLabConfig();
  if (!cfg.configured) {
    throw Object.assign(new Error("LAB_SERVICE_URL is not configured on Central Hub."), { statusCode: 503, code: "LAB_NOT_CONFIGURED" });
  }
  const headers = { "Accept": "application/json" };
  if (cfg.secret) headers["Authorization"] = "Bearer " + cfg.secret;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(cfg.baseUrl + apiPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { ok: false, error: "Invalid JSON from Lab service (HTTP " + res.status + ")" }; }
  if (!res.ok || data.ok === false) {
    throw Object.assign(new Error(data.error || ("Lab HTTP " + res.status)), { statusCode: res.status >= 400 ? res.status : 502 });
  }
  return data;
}

function scheduleReconnect() {
  if (bridgeState.stopping) return;
  const cfg = getLabConfig();
  if (!cfg.configured) return;
  if (bridgeState.reconnectTimer) clearTimeout(bridgeState.reconnectTimer);
  const wait = bridgeState.backoffMs;
  bridgeState.backoffMs = Math.min(30000, Math.round(bridgeState.backoffMs * 1.8));
  bridgeState.reconnectTimer = setTimeout(() => {
    bridgeState.reconnectTimer = null;
    connectLabWs();
  }, wait);
  if (typeof bridgeState.reconnectTimer.unref === "function") bridgeState.reconnectTimer.unref();
}

function connectLabWs() {
  const cfg = getLabConfig();
  bridgeState.configured = cfg.configured;
  bridgeState.baseUrl = cfg.baseUrl;
  bridgeState.wsUrl = cfg.wsUrl;
  if (!cfg.configured || bridgeState.stopping || bridgeState.ws) return;

  bridgeState.transport = "connecting";
  const headers = {};
  if (cfg.secret) headers["Authorization"] = "Bearer " + cfg.secret;

  let socket;
  try {
    socket = new WebSocket(cfg.wsUrl, { headers, handshakeTimeout: 10000, perMessageDeflate: false });
  } catch (err) {
    bridgeState.transport = "http_fallback";
    bridgeState.lastError = err.message;
    scheduleReconnect();
    return;
  }

  bridgeState.ws = socket;

  socket.on("open", () => {
    try { if (socket._socket && typeof socket._socket.setNoDelay === "function") socket._socket.setNoDelay(true); } catch {}
    if (bridgeState.ws !== socket) return;
    bridgeState.wsConnected = true;
    bridgeState.transport = "wss";
    bridgeState.backoffMs = 2000;
    bridgeState.lastError = null;
    broadcastSse("transport", { transport: "wss", wsConnected: true });
    if (bridgeState.pingTimer) clearInterval(bridgeState.pingTimer);
    bridgeState.pingTimer = setInterval(() => {
      if (bridgeState.ws === socket && socket.readyState === 1) {
        sendAgentControlFrame(socket, { type: "ping", ts: Date.now() });
      }
    }, 20000);
    if (typeof bridgeState.pingTimer.unref === "function") bridgeState.pingTimer.unref();
  });

  socket.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
    if (msg.type === "lab_hello") {
      bridgeState.running = Boolean(msg.running);
      bridgeState.activeRun = msg.activeRun || null;
      if (Array.isArray(msg.recentEvents)) {
        bridgeState.recentEvents = msg.recentEvents.slice(-80);
      }
      broadcastSse("lab_hello", { running: bridgeState.running, activeRun: bridgeState.activeRun, transport: "wss" });
      return;
    }
    if (msg.type === "pong") return;
    if (msg.type === "run_started") {
      bridgeState.running = true;
      bridgeState.activeRun = { runId: msg.runId, suites: msg.suites, startedAt: msg.startedAt };
    } else if (msg.type === "run_completed" || msg.type === "run_cancelled" || msg.type === "run_error") {
      bridgeState.running = false;
      bridgeState.activeRun = null;
    }
    pushBridgeEvent(msg);
  });

  const onDown = (errMsg) => {
    if (bridgeState.ws === socket) bridgeState.ws = null;
    if (bridgeState.pingTimer) { clearInterval(bridgeState.pingTimer); bridgeState.pingTimer = null; }
    bridgeState.wsConnected = false;
    bridgeState.transport = cfg.configured ? "http_fallback" : "unconfigured";
    if (errMsg) bridgeState.lastError = errMsg;
    broadcastSse("transport", { transport: bridgeState.transport, wsConnected: false, error: errMsg || null });
    scheduleReconnect();
  };

  socket.on("close", (code, reason) => onDown("Lab WSS closed (" + code + (reason ? ": " + reason.toString() : "") + ")"));
  socket.on("error", (err) => onDown(err && err.message ? err.message : "Lab WSS error"));
}

function initLabBridge() {
  bridgeState.stopping = false;
  const cfg = getLabConfig();
  bridgeState.configured = cfg.configured;
  bridgeState.baseUrl = cfg.baseUrl;
  bridgeState.wsUrl = cfg.wsUrl;
  if (cfg.configured) connectLabWs();
}

function stopLabBridge() {
  bridgeState.stopping = true;
  if (bridgeState.reconnectTimer) { clearTimeout(bridgeState.reconnectTimer); bridgeState.reconnectTimer = null; }
  if (bridgeState.pingTimer) { clearInterval(bridgeState.pingTimer); bridgeState.pingTimer = null; }
  if (bridgeState.ws) { try { bridgeState.ws.close(1000, "Hub stopping"); } catch {} bridgeState.ws = null; }
  for (const res of Array.from(sseClients)) { try { res.end(); } catch {} }
  sseClients.clear();
}

function attachLabRoutes(app, deps) {
  const { requireAuth, resolveSessionUser, isSupportAdmin, safeError } = deps;

  app.get("/api/lab/status", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const cfg = getLabConfig();
      const sess = typeof resolveSessionUser === "function" ? await resolveSessionUser(req).catch(() => null) : null;
      const canTrigger = Boolean(sess && sess.user && typeof isSupportAdmin === "function" && isSupportAdmin(sess.user));

      if (!cfg.configured) {
        return res.json({
          ok: true,
          configured: false,
          transport: "unconfigured",
          wsConnected: false,
          canTrigger,
          running: false,
          latestRun: null,
          recentRuns: [],
          recentEvents: [],
          setupHint: "Deploy reliability-lab/ on Render and set LAB_SERVICE_URL + LAB_API_SECRET on Central Hub."
        });
      }

      if (!bridgeState.wsConnected && !bridgeState.ws) connectLabWs();

      try {
        const remote = await labHttpRequest("GET", "/api/lab/status", undefined, 12000);
        bridgeState.lastStatus = remote;
        bridgeState.lastHttpSyncAt = new Date().toISOString();
        bridgeState.running = Boolean(remote.running);
        bridgeState.activeRun = remote.activeRun || null;
        bridgeState.lastError = null;
        return res.json({
          ok: true,
          configured: true,
          transport: bridgeState.wsConnected ? "wss" : "http_fallback",
          wsConnected: bridgeState.wsConnected,
          canTrigger,
          lastHttpSyncAt: bridgeState.lastHttpSyncAt,
          running: Boolean(remote.running),
          activeRun: remote.activeRun || null,
          availableSuites: remote.availableSuites || [],
          doctor: remote.doctor || null,
          latestRun: remote.latestRun || null,
          recentRuns: remote.recentRuns || [],
          recentEvents: bridgeState.wsConnected ? bridgeState.recentEvents.slice(-30) : (remote.recentEvents || []).slice(-30)
        });
      } catch (err) {
        return res.status(503).json({
          ok: false,
          configured: true,
          transport: "http_fallback",
          wsConnected: false,
          canTrigger,
          wakingPossible: true,
          error: err.message,
          cachedStatus: bridgeState.lastStatus || null
        });
      }
    } catch (err) { safeError(res, err, "Failed to load Reliability Lab status"); }
  });

  app.get("/api/lab/runs/:runId", async (req, res) => {
    try {
      const cleanId = String(req.params.runId || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!cleanId) return res.status(400).json({ ok: false, error: "Invalid runId" });
      const data = await labHttpRequest("GET", "/api/lab/runs/" + encodeURIComponent(cleanId), undefined, 15000);
      res.json(data);
    } catch (err) { safeError(res, err, "Failed to fetch Reliability Lab run"); }
  });

  app.get("/api/lab/stream", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
    res.write("event: transport\ndata: " + JSON.stringify({ transport: bridgeState.transport, wsConnected: bridgeState.wsConnected, running: bridgeState.running }) + "\n\n");
    sseClients.add(res);
    const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 20000);
    req.on("close", () => { clearInterval(hb); sseClients.delete(res); });
  });

  app.post("/api/lab/wake", requireAuth, async (req, res) => {
    try {
      if (!isSupportAdmin(req.user)) return res.status(403).json({ ok: false, error: "Founder/Admin access required to wake Lab service." });
      const data = await labHttpRequest("GET", "/health", undefined, 45000);
      if (!bridgeState.wsConnected) connectLabWs();
      res.json({ ok: true, awake: true, health: data, transport: bridgeState.wsConnected ? "wss" : "http_fallback" });
    } catch (err) { safeError(res, err, "Failed to wake Reliability Lab service"); }
  });

  app.post("/api/lab/run", requireAuth, async (req, res) => {
    try {
      if (!isSupportAdmin(req.user)) return res.status(403).json({ ok: false, error: "Founder/Admin access required to trigger Reliability Lab runs." });
      const b = req.body && typeof req.body === "object" ? req.body : {};
      const payload = {
        suites: b.suites || "all",
        scenario: b.scenario ? String(b.scenario).slice(0, 64) : undefined,
        seed: b.seed !== undefined ? Number(b.seed) : undefined,
        ops: b.ops !== undefined ? Number(b.ops) : 200,
        concurrency: b.concurrency !== undefined ? Number(b.concurrency) : 6
      };
      const out = await labHttpRequest("POST", "/api/lab/run", payload, 20000);
      bridgeState.running = true;
      bridgeState.activeRun = out.activeRun || { runId: "starting", suites: payload.suites };
      res.status(202).json(out);
    } catch (err) { safeError(res, err, "Failed to start Reliability Lab run"); }
  });

  app.post("/api/lab/cancel", requireAuth, async (req, res) => {
    try {
      if (!isSupportAdmin(req.user)) return res.status(403).json({ ok: false, error: "Founder/Admin access required." });
      const out = await labHttpRequest("POST", "/api/lab/cancel", {}, 10000);
      bridgeState.running = false;
      bridgeState.activeRun = null;
      res.json(out);
    } catch (err) { safeError(res, err, "Failed to cancel Reliability Lab run"); }
  });
}

module.exports = { attachLabRoutes, initLabBridge, stopLabBridge, getLabConfig, bridgeState };
