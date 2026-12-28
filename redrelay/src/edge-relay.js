"use strict";

const http = require("http");
const https = require("https");
const fs = require("fs");
const os = require("os");
const WebSocket = require("ws");
const { WebSocketServer } = require("ws");

/**
 * RedRelay Stateless Blind Regional Edge Relay (VPS / PC / Cloud)
 * - ZERO database, ZERO disk logging of traffic, ZERO payload inspection
 * - Holds ONLY in-memory map: routeId -> { sideA, sideB, ... }
 * - Disables perMessageDeflate & enables TCP_NODELAY on every socket
 * - Enforces per-route frame-size cap, per-route bandwidth cap, tunnel cap & daily byte cap
 * - Dual-stack IPv6 (::) + IPv4 WSS/WS listener + optional strict_two_hop blind Entry->Exit forwarding
 * - Control plane uplink to Main Hub /_relay/uplink for heartbeat, drain, ready, revoke & quarantine
 */

const DEFAULT_MAX_FRAME_BYTES = 64 * 1024;
const DEFAULT_MAX_BYTES_PER_MIN_PER_ROUTE = 10 * 1024 * 1024;
const DEFAULT_MAX_TUNNELS = 100;
const DEFAULT_DAILY_DATA_CAP_MB = 5000;
const ROUTE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function extractRouteParams(reqUrl) {
  let u;
  try { u = new URL(reqUrl || "/", "http://localhost"); } catch { return null; }
  if (u.pathname !== "/relay" && u.pathname !== "/mesh") return null;
  const routeId = String(u.searchParams.get("routeId") || "").trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(routeId)) return null;
  const side = String(u.searchParams.get("side") || "").trim().toLowerCase();
  const hopToken = String(u.searchParams.get("hopToken") || "").trim();
  return { routeId, side: side === "b" ? "b" : (side === "a" ? "a" : "auto"), hopToken };
}

class EdgeRelay {
  constructor(opts) {
    const o = opts || {};
    this.relayId = String(o.relayId || "");
    this.relaySecret = String(o.relaySecret || "");
    this.hubUrl = String(o.hubUrl || "").replace(/\/+$/, "");
    this.host = o.host || "::";
    this.port = Number(o.port !== undefined ? o.port : 0);
    this.tlsCertPath = o.tlsCertPath || null;
    this.tlsKeyPath = o.tlsKeyPath || null;
    this.tlsOptions = o.tlsOptions || null;

    this.maxFrameBytes = Math.max(1024, Number(o.maxFrameBytes || DEFAULT_MAX_FRAME_BYTES));
    this.maxBytesPerMinPerRoute = Math.max(64 * 1024, Number(o.maxBytesPerMinPerRoute || DEFAULT_MAX_BYTES_PER_MIN_PER_ROUTE));
    this.maxTunnels = Math.max(1, Number(o.maxTunnels || DEFAULT_MAX_TUNNELS));
    this.dailyDataCapBytes = Math.max(1024 * 1024, Number(o.dailyDataCapMb || DEFAULT_DAILY_DATA_CAP_MB) * 1024 * 1024);
    this.requireRegisteredRoutes = Boolean(o.requireRegisteredRoutes);
    this.heartbeatIntervalMs = Math.max(1000, Number(o.heartbeatIntervalMs || 10000));
    this.region = String(o.region || "global");
    this.natType = String(o.natType || "PUBLIC_SERVER");

    // Pure stateless in-memory route table: routeId -> entry
    this.routes = new Map();
    this.server = null;
    this.wss = null;
    this.hubWs = null;
    this.heartbeatTimer = null;
    this.cleanupTimer = null;
    this.state = "ACTIVE";
    this.stopping = false;
    this.quarantined = false;

    this.totalBytesRelayed = 0;
    this.dailyBytesRelayed = 0;
    this.dailyResetDay = new Date().toISOString().slice(0, 10);
    this.droppedFrames = 0;
    this.forwardedFrames = 0;
    this.listeningPort = null;
    this.listeningAddress = null;
    this.actualProtocol = "ws";
  }

  _resetDailyIfNeeded() {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.dailyResetDay) {
      this.dailyResetDay = today;
      this.dailyBytesRelayed = 0;
    }
  }

  _getOrCreateRoute(routeId, meta) {
    let rt = this.routes.get(routeId);
    if (!rt) {
      if (this.routes.size >= this.maxTunnels) return null;
      rt = {
        routeId,
        sideA: null,
        sideB: null,
        hopRole: (meta && meta.hopRole) || "direct",
        exitRouteId: (meta && meta.exitRouteId) || "",
        exitEndpoint: (meta && meta.exitEndpoint) || "",
        hopToken: (meta && meta.hopToken) || "",
        bytesIn: 0,
        bytesOut: 0,
        windowStartMs: Date.now(),
        windowBytes: 0,
        createdAtMs: Date.now(),
        lastActiveMs: Date.now(),
        registered: Boolean(meta && meta.registered)
      };
      this.routes.set(routeId, rt);
    } else if (meta) {
      if (meta.hopRole) rt.hopRole = meta.hopRole;
      if (meta.exitRouteId) rt.exitRouteId = meta.exitRouteId;
      if (meta.exitEndpoint) rt.exitEndpoint = meta.exitEndpoint;
      if (meta.hopToken) rt.hopToken = meta.hopToken;
      if (meta.registered) rt.registered = true;
    }
    return rt;
  }

  registerRoute(routeId, meta) {
    const clean = String(routeId || "").trim().toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(clean)) return false;
    const rt = this._getOrCreateRoute(clean, { ...(meta || {}), registered: true });
    return Boolean(rt);
  }

  revokeRoute(routeId, reason) {
    const clean = String(routeId || "").trim().toLowerCase();
    const rt = this.routes.get(clean);
    if (!rt) return false;
    this.routes.delete(clean);
    const msg = String(reason || "route_revoked").slice(0, 100);
    for (const sock of [rt.sideA, rt.sideB]) {
      if (sock && (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)) {
        try { sock.close(4408, msg); } catch {}
      }
    }
    return true;
  }

  _checkRateAndCap(rt, byteLen) {
    this._resetDailyIfNeeded();
    if (byteLen > this.maxFrameBytes) {
      this.droppedFrames++;
      return { ok: false, code: 1009, reason: "Frame exceeds relay size cap" };
    }
    if (this.dailyBytesRelayed + byteLen > this.dailyDataCapBytes) {
      this.droppedFrames++;
      this.drain("daily_data_cap_reached");
      return { ok: false, code: 1013, reason: "Relay daily data cap reached" };
    }
    const now = Date.now();
    if (now - rt.windowStartMs >= 60000) {
      rt.windowStartMs = now;
      rt.windowBytes = 0;
    }
    if (rt.windowBytes + byteLen > this.maxBytesPerMinPerRoute) {
      this.droppedFrames++;
      return { ok: false, code: 4429, reason: "Route bandwidth cap exceeded" };
    }
    rt.windowBytes += byteLen;
    rt.lastActiveMs = now;
    this.dailyBytesRelayed += byteLen;
    this.totalBytesRelayed += byteLen;
    return { ok: true };
  }

  _dialExitHop(rt) {
    if (!rt || rt.hopRole !== "entry" || !rt.exitEndpoint || !rt.exitRouteId) return;
    if (rt.sideB && (rt.sideB.readyState === WebSocket.OPEN || rt.sideB.readyState === WebSocket.CONNECTING)) return;

    const sep = rt.exitEndpoint.includes("?") ? "&" : "?";
    // Blind hop attach: sends ONLY opaque exitRouteId + hopToken — NEVER client IP or metadata!
    const url = rt.exitEndpoint + sep + "routeId=" + encodeURIComponent(rt.exitRouteId) +
      "&side=a" + (rt.hopToken ? ("&hopToken=" + encodeURIComponent(rt.hopToken)) : "");

    const exitWs = new WebSocket(url, {
      perMessageDeflate: false,
      handshakeTimeout: 5000,
      maxPayload: this.maxFrameBytes
    });
    rt.sideB = exitWs;

    exitWs.on("open", () => {
      try { if (exitWs._socket && typeof exitWs._socket.setNoDelay === "function") exitWs._socket.setNoDelay(true); } catch {}
    });
    exitWs.on("message", (data, isBinary) => {
      if (!isBinary) return; // Blind relay strictly forwards opaque binary frames!
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const chk = this._checkRateAndCap(rt, buf.length);
      if (!chk.ok) { try { exitWs.close(chk.code, chk.reason); } catch {} return; }
      if (rt.sideA && rt.sideA.readyState === WebSocket.OPEN) {
        rt.bytesOut += buf.length;
        this.forwardedFrames++;
        try { rt.sideA.send(buf, { binary: true }); } catch {}
      }
    });
    exitWs.on("close", () => {
      if (rt.sideB === exitWs) {
        rt.sideB = null;
        if (rt.sideA && rt.sideA.readyState === WebSocket.OPEN) {
          try { rt.sideA.close(1001, "Exit hop closed"); } catch {}
        }
        this.routes.delete(rt.routeId);
      }
    });
    exitWs.on("error", () => {});
  }

  _attachSocket(ws, routeId, sideHint, hopToken) {
    try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}

    if (this.quarantined) {
      try { ws.close(1013, "Relay quarantined"); } catch {}
      return;
    }

    let rt = this.routes.get(routeId);
    if (this.requireRegisteredRoutes && (!rt || !rt.registered)) {
      try { ws.close(4403, "Route not registered"); } catch {}
      return;
    }
    if (!rt) {
      rt = this._getOrCreateRoute(routeId, { registered: false });
      if (!rt) {
        try { ws.close(1013, "Relay tunnel capacity reached"); } catch {}
        return;
      }
    }
    if (rt.hopRole === "exit" && rt.hopToken && sideHint === "a" && hopToken !== rt.hopToken) {
      try { ws.close(4403, "Invalid hop token"); } catch {}
      return;
    }

    let slot = sideHint;
    if (slot === "auto") {
      slot = !rt.sideA ? "a" : (!rt.sideB ? "b" : null);
    }
    if (!slot) {
      try { ws.close(4409, "Route already has two endpoints"); } catch {}
      return;
    }
    if (slot === "a") {
      if (rt.sideA && rt.sideA !== ws) { try { rt.sideA.close(1000, "Replaced"); } catch {} }
      rt.sideA = ws;
    } else {
      if (rt.sideB && rt.sideB !== ws) { try { rt.sideB.close(1000, "Replaced"); } catch {} }
      rt.sideB = ws;
    }

    // For strict_two_hop Entry Relay, immediately dial the Exit Relay once Client attaches!
    if (rt.hopRole === "entry" && slot === "a" && rt.exitEndpoint) {
      this._dialExitHop(rt);
    }

    ws.on("message", (data, isBinary) => {
      // Stateless blind pipe: NEVER log, inspect, parse, or store payload bytes!
      if (!isBinary) {
        this.droppedFrames++;
        try { ws.close(1003, "Blind relay accepts binary RRM1 frames only"); } catch {}
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const chk = this._checkRateAndCap(rt, buf.length);
      if (!chk.ok) {
        try { ws.close(chk.code, chk.reason); } catch {}
        return;
      }
      const peer = (ws === rt.sideA) ? rt.sideB : rt.sideA;
      if (peer && peer.readyState === WebSocket.OPEN) {
        if (ws === rt.sideA) rt.bytesIn += buf.length;
        else rt.bytesOut += buf.length;
        this.forwardedFrames++;
        try { peer.send(buf, { binary: true }); } catch {}
      }
    });

    ws.on("close", () => {
      if (rt.sideA === ws) rt.sideA = null;
      if (rt.sideB === ws) rt.sideB = null;
      if (!rt.sideA && !rt.sideB && !rt.registered) {
        this.routes.delete(routeId);
      } else if (rt.hopRole === "entry" && !rt.sideA && rt.sideB) {
        try { rt.sideB.close(1001, "Client disconnected"); } catch {}
        this.routes.delete(routeId);
      } else if (rt.sideA && rt.sideA.readyState === WebSocket.OPEN && ws === rt.sideB) {
        try { rt.sideA.close(1001, "Peer disconnected"); } catch {}
        this.routes.delete(routeId);
      } else if (rt.sideB && rt.sideB.readyState === WebSocket.OPEN && ws === rt.sideA) {
        try { rt.sideB.close(1001, "Peer disconnected"); } catch {}
        this.routes.delete(routeId);
      }
    });

    ws.on("error", () => {});
  }

  _sendHub(obj) {
    if (!this.hubWs || this.hubWs.readyState !== WebSocket.OPEN) return false;
    try {
      this.hubWs.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  drain(reason) {
    if (this.quarantined) return;
    this.state = "DRAINING";
    this._sendHub({ type: "relay_drain", reason: String(reason || "manual_drain"), ts: Date.now() });
  }

  ready() {
    if (this.quarantined) return;
    this.state = "ACTIVE";
    this._sendHub({ type: "relay_ready", ts: Date.now() });
  }

  connectHubUplink() {
    if (!this.hubUrl || !this.relayId || !this.relaySecret || this.stopping || this.quarantined) return;
    const wsUrl = this.hubUrl.replace(/^http/i, "ws") + "/_relay/uplink";
    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      handshakeTimeout: 10000,
      headers: {
        "x-relay-id": this.relayId,
        "x-relay-secret": this.relaySecret
      }
    });
    this.hubWs = ws;

    ws.on("open", () => {
      try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
      this._sendHeartbeat();
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => this._sendHeartbeat(), this.heartbeatIntervalMs);
      if (typeof this.heartbeatTimer.unref === "function") this.heartbeatTimer.unref();
    });

    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "relay_register_route" && msg.routeId) {
        this.registerRoute(msg.routeId, {
          hopRole: msg.hopRole || "direct",
          exitRouteId: msg.exitRouteId || "",
          exitEndpoint: msg.exitEndpoint || "",
          hopToken: msg.hopToken || ""
        });
      } else if (msg.type === "relay_revoke_route" && msg.routeId) {
        this.revokeRoute(msg.routeId, msg.reason || "revoked_by_hub");
      } else if (msg.type === "relay_quarantined") {
        this.quarantined = true;
        this.state = "QUARANTINED";
        this.stop().catch(() => {});
      }
    });

    ws.on("close", (code) => {
      clearInterval(this.heartbeatTimer);
      if (this.hubWs === ws) this.hubWs = null;
      if (code === 4410) {
        this.quarantined = true;
        this.state = "QUARANTINED";
      }
    });
    ws.on("error", () => {});
  }

  _sendHeartbeat() {
    const total = this.forwardedFrames + this.droppedFrames;
    const dropRatePct = total > 0 ? Number(((this.droppedFrames / total) * 100).toFixed(2)) : 0;
    this._sendHub({
      type: "relay_heartbeat",
      state: this.state,
      activeTunnels: this.routes.size,
      capacity: this.maxTunnels,
      dailyBytesRelayed: this.dailyBytesRelayed,
      dropRatePct,
      natType: this.natType,
      endpoints: {
        wss: this.getEndpointUrl()
      },
      ts: Date.now()
    });
  }

  getEndpointUrl() {
    if (!this.listeningPort) return "";
    const hostDisp = this.listeningAddress === "::" || this.listeningAddress === "0.0.0.0"
      ? "127.0.0.1"
      : (String(this.listeningAddress).includes(":") ? ("[" + this.listeningAddress + "]") : this.listeningAddress);
    return this.actualProtocol + "://" + hostDisp + ":" + this.listeningPort + "/relay";
  }

  getIpv6Addresses() {
    const out = [];
    const ifs = os.networkInterfaces();
    for (const list of Object.values(ifs)) {
      for (const info of list || []) {
        if (info.family === "IPv6" && !info.internal && !info.address.toLowerCase().startsWith("fe80")) {
          out.push(info.address);
        }
      }
    }
    return out;
  }

  getStats() {
    return {
      relayId: this.relayId,
      state: this.state,
      quarantined: this.quarantined,
      region: this.region,
      activeTunnels: this.routes.size,
      maxTunnels: this.maxTunnels,
      forwardedFrames: this.forwardedFrames,
      droppedFrames: this.droppedFrames,
      totalBytesRelayed: this.totalBytesRelayed,
      dailyBytesRelayed: this.dailyBytesRelayed,
      endpoint: this.getEndpointUrl(),
      ipv6Addresses: this.getIpv6Addresses()
    };
  }

  async start() {
    this.stopping = false;
    let tlsOpts = this.tlsOptions;
    if (!tlsOpts && this.tlsCertPath && this.tlsKeyPath) {
      tlsOpts = {
        cert: fs.readFileSync(this.tlsCertPath),
        key: fs.readFileSync(this.tlsKeyPath)
      };
    }

    const requestHandler = (req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: !this.quarantined, state: this.state, activeTunnels: this.routes.size }));
        return;
      }
      res.writeHead(404);
      res.end();
    };

    if (tlsOpts) {
      this.server = https.createServer(tlsOpts, requestHandler);
      this.actualProtocol = "wss";
    } else {
      this.server = http.createServer(requestHandler);
      this.actualProtocol = "ws";
    }

    this.server.on("connection", (sock) => {
      try { sock.setNoDelay(true); } catch {}
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxFrameBytes,
      perMessageDeflate: false
    });

    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      const parsed = extractRouteParams(req.url);
      if (!parsed) {
        try { socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); } catch {}
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        this._attachSocket(ws, parsed.routeId, parsed.side, parsed.hopToken);
      });
    });

    await new Promise((resolve, reject) => {
      const tryListen = (host) => {
        const onErr = (err) => {
          this.server.removeListener("listening", onListening);
          // Gracefully fallback from IPv6 dual-stack "::" to IPv4 if OS disables IPv6
          if (host === "::" && (err.code === "EAFNOSUPPORT" || err.code === "EADDRNOTAVAIL")) {
            return tryListen("0.0.0.0");
          }
          reject(err);
        };
        const onListening = () => {
          this.server.removeListener("error", onErr);
          const addr = this.server.address();
          this.listeningPort = addr && typeof addr === "object" ? addr.port : this.port;
          this.listeningAddress = addr && typeof addr === "object" ? addr.address : host;
          resolve();
        };
        this.server.once("error", onErr);
        this.server.once("listening", onListening);
        this.server.listen({ port: this.port, host, ipv6Only: false });
      };
      tryListen(this.host);
    });

    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [rid, rt] of Array.from(this.routes.entries())) {
        if (!rt.sideA && !rt.sideB && now - rt.lastActiveMs > ROUTE_IDLE_TIMEOUT_MS) {
          this.routes.delete(rid);
        }
      }
    }, 60000);
    if (typeof this.cleanupTimer.unref === "function") this.cleanupTimer.unref();

    if (this.hubUrl && this.relayId && this.relaySecret) {
      this.connectHubUplink();
    }
    return this.getStats();
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.cleanupTimer);
    for (const rid of Array.from(this.routes.keys())) {
      this.revokeRoute(rid, "relay_stopping");
    }
    if (this.hubWs) {
      try { this.hubWs.close(1000, "Relay stopping"); } catch {}
      this.hubWs = null;
    }
    if (this.wss) {
      try { this.wss.close(); } catch {}
      this.wss = null;
    }
    if (this.server) {
      await new Promise((resolve) => {
        try { this.server.close(() => resolve()); } catch { resolve(); }
      });
      this.server = null;
    }
  }
}

module.exports = {
  EdgeRelay,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_BYTES_PER_MIN_PER_ROUTE,
  DEFAULT_MAX_TUNNELS,
  extractRouteParams
};
