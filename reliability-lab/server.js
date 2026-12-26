"use strict";

const http = require("http");
const { WebSocketServer } = require("ws");
const { runDoctor } = require("./lib/env");
const { executeSuites, ALL_ORDER } = require("./lib/runner");
const { listRuns, readRun } = require("./lib/reporter");
const { safeEqualSecret, redactDeep, reaper } = require("./lib/safety");

const PORT = Number(process.env.PORT || 4050);
const LAB_API_SECRET = String(process.env.LAB_API_SECRET || "").trim();

const state = {
  activeRun: null,
  eventsRing: [],
  wsClients: new Set()
};

function pushEvent(ev) {
  const safe = redactDeep({ ...ev, ts: new Date().toISOString() });
  state.eventsRing.push(safe);
  if (state.eventsRing.length > 150) state.eventsRing.shift();
  const frame = JSON.stringify(safe);
  for (const ws of Array.from(state.wsClients)) {
    if (ws.readyState === 1) {
      try { ws.send(frame); } catch {}
    }
  }
}

function isAuthorized(req) {
  if (!LAB_API_SECRET) {
    // Allow local dev without secret ONLY when not on Render/production
    return process.env.NODE_ENV !== "production";
  }
  const auth = String(req.headers.authorization || "");
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const hdr = String(req.headers["x-lab-secret"] || "").trim();
  return safeEqualSecret(bearer || hdr, LAB_API_SECRET);
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(redactDeep(obj)));
}

async function readJsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const ch of req) {
    bytes += ch.length;
    if (bytes > 256 * 1024) throw Object.assign(new Error("Payload too large"), { statusCode: 413 });
    chunks.push(ch);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");

  if (req.method === "GET" && (u.pathname === "/health" || u.pathname === "/api/lab/health")) {
    return sendJson(res, 200, {
      ok: true,
      service: "redrelay-reliability-lab",
      version: "1.0.0",
      uptimeSec: Math.floor(process.uptime()),
      running: Boolean(state.activeRun),
      activeRunId: state.activeRun ? state.activeRun.runId : null,
      wsClients: state.wsClients.size
    });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: "Unauthorized lab request (LAB_API_SECRET required)" });
  }

  if (req.method === "GET" && u.pathname === "/api/lab/status") {
    const doc = runDoctor();
    const runs = listRuns(undefined, 15);
    return sendJson(res, 200, {
      ok: true,
      running: Boolean(state.activeRun),
      activeRun: state.activeRun,
      availableSuites: ALL_ORDER,
      doctor: doc,
      latestRun: runs[0] || null,
      recentRuns: runs,
      recentEvents: state.eventsRing.slice(-40)
    });
  }

  if (req.method === "GET" && u.pathname === "/api/lab/runs") {
    return sendJson(res, 200, { ok: true, runs: listRuns(undefined, 30) });
  }

  const runMatch = u.pathname.match(/^\/api\/lab\/runs\/([a-zA-Z0-9_-]+)$/);
  if (req.method === "GET" && runMatch) {
    const data = readRun(runMatch[1]);
    if (!data) return sendJson(res, 404, { ok: false, error: "Run not found" });
    return sendJson(res, 200, { ok: true, run: data });
  }

  if (req.method === "POST" && u.pathname === "/api/lab/run") {
    if (state.activeRun) {
      return sendJson(res, 409, { ok: false, error: "A lab run is already in progress", activeRun: state.activeRun });
    }
    let body = {};
    try { body = await readJsonBody(req); }
    catch (err) { return sendJson(res, err.statusCode || 400, { ok: false, error: err.message }); }

    const suites = body.suites || "all";
    const opts = {
      suites,
      scenario: body.scenario || null,
      seed: body.seed ? Number(body.seed) : undefined,
      ops: body.ops ? Math.min(1000, Math.max(50, Number(body.ops))) : 200,
      concurrency: body.concurrency ? Math.min(16, Math.max(1, Number(body.concurrency))) : 6
    };

    state.activeRun = { runId: "starting", suites, startedAt: new Date().toISOString() };
    executeSuites(opts, (ev) => {
      if (ev.runId && state.activeRun) state.activeRun.runId = ev.runId;
      pushEvent(ev);
    }).catch((err) => {
      pushEvent({ type: "run_error", error: err && err.message ? err.message : String(err) });
    }).finally(() => {
      state.activeRun = null;
    });

    return sendJson(res, 202, { ok: true, accepted: true, activeRun: state.activeRun });
  }

  if (req.method === "POST" && u.pathname === "/api/lab/cancel") {
    reaper.reapAllSync();
    state.activeRun = null;
    pushEvent({ type: "run_cancelled" });
    return sendJson(res, 200, { ok: true, cancelled: true });
  }

  return sendJson(res, 404, { ok: false, error: "Not found" });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname !== "/ws/lab") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!isAuthorized(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    state.wsClients.add(ws);
    ws.send(JSON.stringify({
      type: "lab_hello",
      running: Boolean(state.activeRun),
      activeRun: state.activeRun,
      recentEvents: state.eventsRing.slice(-20)
    }));
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (msg.type === "ping" && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      }
    });
    ws.on("close", () => state.wsClients.delete(ws));
    ws.on("error", () => state.wsClients.delete(ws));
  });
});

setInterval(() => {
  for (const ws of Array.from(state.wsClients)) {
    if (ws.readyState === 1) {
      try { ws.ping(); } catch {}
    }
  }
}, 20000).unref();

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[RedRelay Reliability Lab] Listening on 0.0.0.0:${PORT} (WSS /ws/lab + HTTP /api/lab/*)`);
  });
}

module.exports = { server, state };
