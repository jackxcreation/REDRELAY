"use strict";

const crypto = require("crypto");
const { performance } = require("perf_hooks");
const WebSocket = require("ws");

const { DEFAULT_CENTRAL_HUB_URL, parseRedRelayUri } = require("./uri");
const { MeshClient } = require("./mesh-client");
const SDK_VERSION = require("../package.json").version;
const SAFE_RETRY_READ_CMDS = new Set([
  "GET", "MGET", "PING", "TTL", "PTTL", "EXISTS", "TYPE", "STRLEN",
  "HGET", "HMGET", "HGETALL", "HKEYS", "HLEN", "LRANGE", "LLEN", "SMEMBERS", "SCARD", "ZRANGE", "ZCARD"
]);

function calcPercentiles(vals) {
  const clean = vals.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (!clean.length) return null;
  clean.sort((a, b) => a - b);
  const pct = (q) => Number((clean[Math.min(clean.length - 1, Math.floor(clean.length * q))] || 0).toFixed(2));
  const avg = Number((clean.reduce((a, b) => a + b, 0) / clean.length).toFixed(2));
  return { count: clean.length, avg, p50: pct(0.50), p95: pct(0.95), p99: pct(0.99), max: clean[clean.length - 1] };
}

class RedRelayClient {
  constructor(opts) {
    let rawOpts = {};
    let parsedUri = {};

    if (typeof opts === "string") {
      parsedUri = parseRedRelayUri(opts);
    } else if (opts && typeof opts === "object") {
      rawOpts = opts;
      if (rawOpts.uri || (typeof rawOpts.url === "string" && /^redrelays?:\/\//i.test(rawOpts.url))) {
        parsedUri = parseRedRelayUri(rawOpts.uri || rawOpts.url, { allowInsecure: Boolean(rawOpts.allowInsecure) });
      }
    }

    // Zero-config fallback: automatically read single REDRELAY_URI from .env if nothing passed!
    if (!parsedUri.token && !rawOpts.token && !rawOpts.ticket && process.env.REDRELAY_URI) {
      parsedUri = parseRedRelayUri(process.env.REDRELAY_URI, { allowInsecure: Boolean(rawOpts.allowInsecure) });
    }

    const o = Object.assign({}, parsedUri, rawOpts);
    if (!o.token && !o.ticket) {
      throw new Error("RedRelayClient: pass REDRELAY_URI ('redrelay://...') or { token }");
    }

    const resolvedUrl = (parsedUri.url && (!rawOpts.url || /^redrelays?:\/\//i.test(rawOpts.url)))
      ? parsedUri.url
      : (rawOpts.url || process.env.REDRELAY_URL || DEFAULT_CENTRAL_HUB_URL);

    // v5.6: Enforce TLS/localhost policy for all URL inputs (not only redrelay:// URIs)
    parseRedRelayUri(resolvedUrl, { allowInsecure: Boolean(o.allowInsecure) });
    this.baseUrl = String(resolvedUrl).replace(/\/+$/, "");
    this.bootstrapHubUrls = Array.from(new Set(
      [this.baseUrl, ...(Array.isArray(o.bootstrapHubUrls) ? o.bootstrapHubUrls : [])]
        .map((u) => String(u || "").trim().replace(/\/+$/, ""))
        .filter(Boolean)
    ));
    this._hubUrlIndex = 0;
    this.token = o.token ? String(o.token).trim() : null;
    this.nodeId = o.nodeId ? String(o.nodeId).trim() : null;
    this.useTicketAuth = Boolean(o.useTicketAuth);
    const rawDb = (o.db === undefined || o.db === null) ? 0 : o.db;
    const dbNum = (typeof rawDb === "boolean" || (typeof rawDb === "string" && rawDb.trim() === "")) ? NaN : Number(rawDb);
    if (!Number.isInteger(dbNum) || dbNum < 0 || dbNum > 31) {
      throw new RangeError("RedRelayClient: db must be an integer between 0 and 31");
    }
    this.db = dbNum;
    this.app = String(o.app || "app").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "app";
    this.defaultTimeoutMs = Number(o.timeoutMs || 3000);
    // Unified with Hub's 64 per-client in-flight limit!
    this.maxPending = Number(o.maxPending || 64);
    this.maxBufferedBytes = Number(o.maxBufferedBytes || 2 * 1024 * 1024);
    this.consistency = o.consistency === "fast" ? "fast" : "strong";
    this.retryReads = o.retryReads !== false; // Safe 1-time retry ONLY for read-only commands
    this.retryOnRateLimit = o.retryOnRateLimit !== undefined ? Boolean(o.retryOnRateLimit) : true;
    this.maxRateLimitRetries = Math.max(0, Math.min(10, Number(o.maxRateLimitRetries !== undefined ? o.maxRateLimitRetries : 3)));
    this.autoPipeline = o.autoPipeline !== undefined ? Boolean(o.autoPipeline) : true; // v9.4: ON by default; opt out with autoPipeline:false (or autoPipeline=false in URI)
    this.pingIntervalMs = Number(o.pingIntervalMs || 10000);

    // Optional Smart Hybrid Routing (Phase 1 Direct Mode).
    this.directAcceptUrl = o.directAcceptUrl ? String(o.directAcceptUrl).trim() : null;
    this.directPeerServer = o.directPeerServer || null;
    const rawDirectTimeout = Number(o.directHandshakeTimeoutMs);
    this.directHandshakeTimeoutMs = (Number.isFinite(rawDirectTimeout) && rawDirectTimeout > 0)
      ? Math.max(50, Math.min(10000, Math.round(rawDirectTimeout)))
      : 3000;
    this.transportMode = "hub";
    this._directPeerSessionId = null;
    this._directWs = null;
    this._directWsListeners = null;
    this._directRegisterWaiters = new Map();
    this._directFallbackReason = null;
    this._directHandshakePromise = null;
    this._directStats = { attempts: 0, connected: 0, fallbacks: 0, directOps: 0, hubOps: 0, lastFallbackReason: null };
    this.meshEnabled = Boolean(o.mesh);
    this.relayPolicy = ["auto", "official_only", "strict_two_hop"].includes(o.relayPolicy) ? o.relayPolicy : "auto";
    this.meshClient = this.meshEnabled
      ? new MeshClient({
          baseUrl: this.baseUrl,
          bootstrapHubUrls: this.bootstrapHubUrls,
          token: this.token,
          nodeId: this.nodeId,
          db: this.db,
          relayPolicy: this.relayPolicy,
          region: o.region || "",
          country: o.country || "",
          state: o.state || "",
          continent: o.continent || "",
          lanIp: o.lanIp || "",
          ipv6: o.ipv6 || "",
          onFallback: (reason) => this._emit("mesh_fallback", { reason }),
          onMigrated: (info) => this._emit("mesh_migrated", info),
          sendSignal: (sig) => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              try { this.ws.send(JSON.stringify(sig)); } catch {}
            }
          },
          silent: Boolean(o.silentMeshLog)
        })
      : null;

    this.ws = null;
    this.connected = false;
    this.closed = false;
    this.reconnectDelayMs = 350;
    this.reconnectTimer = null;
    this.pingTimer = null;
    this.missedPongs = 0;
    this.pending = new Map();
    this.connectPromise = null;
    this._backoffTimers = new Set();
    this._listeners = new Map();
    this._subscribedChannels = new Set();
    this._subscribedPatterns = new Set();
    this.lastNotice = null;

    // Auto-pipelining microtask batch queue
    this._batchQueue = [];
    this._batchScheduled = false;

    this.resetMetrics();
  }

  resetMetrics() {
    this.metrics = {
      connect_ms: null, cold_start_ms: null, totalRequests: 0, successCount: 0, errorCount: 0,
      timeoutCount: 0, disconnectedCount: 0, backpressureCount: 0, cancelledCount: 0,
      retriedReads: 0, retriedWrites: 0, fastCacheHits: 0, reconnectCount: 0, samples: []
    };
  }

  getWsUrl(ticket) {
    const pathPrefix = this.nodeId ? ("/v1/" + encodeURIComponent(this.nodeId) + "/db/" + this.db) : ("/db/" + this.db);
    const base = this.baseUrl.replace(/^http/i, "ws") + pathPrefix + "?app=" + encodeURIComponent(this.app) + "&sdk=" + encodeURIComponent("redrelay-sdk/" + SDK_VERSION);
    return ticket ? (base + "&ticket=" + encodeURIComponent(ticket)) : base;
  }

  async fetchWsTicket() {
    if (!this.token) throw new Error("Bearer token required to issue a short-lived WS ticket");
    const res = await fetch(this.baseUrl + "/api/v1/ws-ticket", { method: "POST", headers: { Authorization: "Bearer " + this.token } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok || !data.ticket) throw new Error(data.error || ("Failed to obtain WS ticket (HTTP " + res.status + ")"));
    return data.ticket;
  }

  async connectWithTicket() { this.useTicketAuth = true; return this._openSocket({ ticket: await this.fetchWsTicket() }); }
  connect() { return this.useTicketAuth ? this.connectWithTicket() : this._openSocket({}); }

  _openSocket({ ticket }) {
    this.closed = false;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return Promise.resolve(this);
    if (this.connectPromise) return this.connectPromise;

    const tConn0 = performance.now();
    this.connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const wsOpts = { perMessageDeflate: false, handshakeTimeout: 20000, headers: { "x-redrelay-sdk": "redrelay-sdk/" + SDK_VERSION } };
      if (!ticket && this.token) wsOpts.headers.Authorization = "Bearer " + this.token;
      const ws = new WebSocket(this.getWsUrl(ticket), wsOpts);
      this.ws = ws;

      ws.on("open", () => {
        try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
        this.connected = true;
        this.reconnectDelayMs = 350;
        this.missedPongs = 0;
        this.connectPromise = null;
        this.metrics.connect_ms = Number((performance.now() - tConn0).toFixed(2));

        // Pong watchdog: detects half-open TCP sockets in 2 missed pings!
        clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
          if (this.missedPongs >= 2) {
            try { this.ws.terminate(); } catch {}
            return;
          }
          this.missedPongs++;
          try { this.ws.send(JSON.stringify({ id: "hb", type: "ping" })); } catch {}
        }, this.pingIntervalMs);
        this.pingTimer.unref();

        this._resubscribeAll();
        if (this.meshClient) {
          this.meshClient.requestRoutePlan()
            .then((plan) => this.meshClient.connectWithPlan(plan).then(() => {
              if (this.ws && this.ws.readyState === WebSocket.OPEN && this.meshClient.sessionId) {
                try { this.ws.send(JSON.stringify({ id: "mbind_" + crypto.randomUUID(), type: "mesh_session_bind", sessionId: this.meshClient.sessionId })); } catch {}
              }
            }))
            .catch((err) => this._emit("mesh_fallback", { reason: (err && err.message) || "mesh_init_failed" }))
            .finally(() => {
              if (!settled) { settled = true; resolve(this); }
            });
        } else if (this.directAcceptUrl) {
          this._attemptDirectConnect()
            .catch(() => {})
            .finally(() => {
              if (!settled) { settled = true; resolve(this); }
            });
        } else {
          if (!settled) { settled = true; resolve(this); }
        }
      });

      ws.on("message", (raw) => {
        this.missedPongs = 0;
        let msg; try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
        if (msg.type === "pong") return;
        if (msg.type === "direct_peer_registered" && msg.id && this._directRegisterWaiters.has(msg.id)) {
          const waiter = this._directRegisterWaiters.get(msg.id);
          this._directRegisterWaiters.delete(msg.id);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
          return;
        }
        if (msg.type === "direct_peer_unregistered") return;
        if (msg.type === "pubsub_message") {
          this._emit("message", String(msg.channel || ""), String(msg.message ?? ""));
          this._emit("pubsub", { channel: String(msg.channel || ""), message: String(msg.message ?? ""), ts: msg.ts || new Date().toISOString() });
          return;
        }
        if (msg.type === "pubsub_pmessage") {
          this._emit("pmessage", String(msg.pattern || ""), String(msg.channel || ""), String(msg.message ?? ""));
          this._emit("pubsub", { pattern: String(msg.pattern || ""), channel: String(msg.channel || ""), message: String(msg.message ?? ""), ts: msg.ts || new Date().toISOString() });
          return;
        }
        if (msg.type === "hub_notice") {
          this.lastNotice = { nodeId: msg.nodeId || this.nodeId, message: String(msg.message || ""), ts: msg.ts || new Date().toISOString() };
          this._emit("notice", this.lastNotice);
          return;
        }
        if (msg.type === "session_revoked") {
          this._fatalAuthError = true;
          this._emit("revoked", { reason: msg.reason || "Token revoked by Hub" });
          return;
        }
        if (msg.type === "webrtc_answer" || msg.type === "webrtc_ice") {
          if (this.meshClient && typeof this.meshClient.handleWebRtcSignal === "function") {
            this.meshClient.handleWebRtcSignal(msg).catch(() => {});
          }
          return;
        }
        if (msg.type === "migrate_relay" && this.meshClient) {
          this.meshClient.migrateTo(msg).catch(() => {});
          return;
        }
        if (msg.type === "mesh_route_revoked" && this.meshClient) {
          this.meshClient.close();
          this._emit("mesh_revoked", msg);
          return;
        }
        if (msg.type === "session_disconnected") {
          this._emit("disconnected", { reason: msg.reason || "Disconnected by Hub" });
          return;
        }
        if (msg.type === "reconnect" && msg.afterMs) { this.reconnectDelayMs = Math.max(300, Math.min(15000, Number(msg.afterMs))); return; }

        this._resolvePendingResponse(msg, "hub");
      });

      ws.on("unexpected-response", (req, res) => {
        const sc = res && res.statusCode ? res.statusCode : 0;
        this.connectPromise = null;
        let retryAfterMs = null;
        if (sc === 429 && res && res.headers && res.headers["retry-after"]) {
          const rawRa = String(res.headers["retry-after"]).trim();
          const sec = Number(rawRa);
          if (Number.isFinite(sec) && sec > 0) retryAfterMs = Math.min(60000, Math.max(1000, sec * 1000));
          else {
            const parsedTs = Date.parse(rawRa);
            if (Number.isFinite(parsedTs)) retryAfterMs = Math.min(60000, Math.max(1000, parsedTs - Date.now()));
          }
        }
        if (sc === 401 || sc === 403) {
          this._fatalAuthError = true;
          clearTimeout(this.reconnectTimer);
        } else {
          if (retryAfterMs !== null) this.reconnectDelayMs = retryAfterMs;
          else if (sc === 429) this.reconnectDelayMs = Math.max(this.reconnectDelayMs, 15000);
          if (!this.closed && !this._fatalAuthError) this._scheduleReconnect(retryAfterMs !== null ? retryAfterMs : (sc === 429 ? this.reconnectDelayMs : null));
        }
        try { if (res && typeof res.resume === "function") res.resume(); } catch {}
        const err = Object.assign(new Error("RedRelay handshake rejected (HTTP " + sc + ")"), {
          statusCode: sc,
          retryAfterMs,
          transient: sc !== 401 && sc !== 403
        });
        if (!settled) { settled = true; reject(err); }
      });

      ws.on("close", (code) => {
        this.connected = false; this.connectPromise = null; clearInterval(this.pingTimer);
        this._rejectAllPending("RedRelay WebSocket closed (code " + code + ")", "disconnected");
        // Rotate across bootstrapHubUrls on transient close if configured
        if (this.bootstrapHubUrls.length > 1 && code !== 4401 && code !== 4410 && code !== 1000) {
          this._hubUrlIndex = (this._hubUrlIndex + 1) % this.bootstrapHubUrls.length;
          this.baseUrl = this.bootstrapHubUrls[this._hubUrlIndex];
        }
        // 4401 / 4410 = permanent revocation -> do not reconnect. 4408 = admin kick/refresh -> reconnect cleanly!
        if (!this.closed && !this._fatalAuthError && code !== 4401 && code !== 4410) this._scheduleReconnect();
      });
      ws.on("error", (err) => { this.connectPromise = null; if (!settled) { settled = true; reject(err); } });
    });
    return this.connectPromise;
  }

  _scheduleReconnect(explicitDelayMs) {
    clearTimeout(this.reconnectTimer);
    const baseDelay = (typeof explicitDelayMs === "number" && explicitDelayMs > 0) ? explicitDelayMs : this.reconnectDelayMs;
    const delay = baseDelay + Math.floor(Math.random() * 200);
    if (typeof explicitDelayMs === "number" && explicitDelayMs > 0) {
      this.reconnectDelayMs = explicitDelayMs;
    } else {
      this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 10000);
    }
    this.reconnectTimer = setTimeout(() => { if (!this.closed) { this.metrics.reconnectCount++; this.connect().catch(() => {}); } }, delay);
    this.reconnectTimer.unref();
  }

  _rejectAllPending(reason, failureKind) {
    for (const [, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      if (req.signal && req.onAbort) try { req.signal.removeEventListener("abort", req.onAbort); } catch {}
      this._recordSample({ ok: false, failureKind: failureKind || "disconnected", opType: req.opType, timings: null });
      req.reject(Object.assign(new Error(reason), { transient: true }));
    }
    this.pending.clear();
  }

  on(event, fn) {
    if (typeof fn !== "function") return this;
    const key = String(event || "");
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
    return this;
  }

  off(event, fn) {
    const set = this._listeners.get(String(event || ""));
    if (set) set.delete(fn);
    return this;
  }

  _emit(event, ...args) {
    const set = this._listeners.get(String(event || ""));
    if (!set || !set.size) return;
    for (const fn of set) { try { fn(...args); } catch {} }
  }

  _resolvePendingResponse(msg, source) {
    const req = this.pending.get(msg.id); if (!req) return;
    clearTimeout(req.timer);
    if (req.signal && req.onAbort) try { req.signal.removeEventListener("abort", req.onAbort); } catch {}
    this.pending.delete(msg.id);

    const e2eMs = Number((performance.now() - req.t0).toFixed(2)), st = msg.timings || {};
    const fullTimings = {
      sdk_serialize_ms: req.serializeMs, e2e_rtt_ms: e2eMs,
      hub_processing_ms: typeof st.hub_processing_ms === "number" ? st.hub_processing_ms : null,
      hub_agent_rtt_ms: typeof st.hub_agent_rtt_ms === "number" ? st.hub_agent_rtt_ms : null,
      agent_queue_wait_ms: typeof st.agent_queue_wait_ms === "number" ? st.agent_queue_wait_ms : null,
      agent_processing_ms: typeof st.agent_processing_ms === "number" ? st.agent_processing_ms : null,
      redis_ms: typeof st.redis_ms === "number" ? st.redis_ms : null
    };

    if (msg.ok) {
      this._recordSample({ ok: true, opType: req.opType, timings: fullTimings, fromCache: Boolean(msg.cached) });
      req.resolve({
        correlationId: msg.correlationId || req.correlationId,
        result: msg.result, results: msg.results, cached: Boolean(msg.cached),
        idempotentReplay: Boolean(msg.idempotentReplay),
        succeeded: msg.succeeded, failed: msg.failed, partialFailure: msg.partialFailure,
        transport: msg.transport || source || req.transport || "hub",
        db: msg.db !== undefined ? msg.db : req.db,
        timings: fullTimings
      });
    } else {
      const errStr = String(msg.error || "RedRelay error");
      const errCode = typeof msg.errCode === "string" && msg.errCode ? msg.errCode : null;
      const isStaleEpoch = errCode === "STALE_EPOCH" || /STALE_EPOCH/i.test(errStr);
      const isFenced = errCode === "NODE_FENCED" || /NODE_FENCED/i.test(errStr);
      const failureKind = msg.code === 504 ? "timeout" : msg.code === 429 ? "backpressure" : "error";
      this._recordSample({ ok: false, failureKind, opType: req.opType, timings: failureKind === "timeout" ? fullTimings : null });
      req.reject(Object.assign(new Error(errStr), {
        statusCode: msg.code || 500,
        code: errCode || "REDRELAY_REQUEST_FAILED",
        correlationId: msg.correlationId || req.correlationId,
        staleEpoch: isStaleEpoch,
        fenced: isFenced,
        ambiguousOutcome: msg.code === 504
      }));
    }
  }

  get activeTransportTier() {
    if (this.meshClient && this.meshClient.isActive()) return this.meshClient.activeTransportTier;
    if (this.getTransportMode() === "direct") return "DIRECT_WSS";
    return "TIER4_HUB_WSS";
  }

  getTransportMode() {
    return (this.transportMode === "direct" && this._directWs && this._directWs.readyState === WebSocket.OPEN)
      ? "direct"
      : "hub";
  }

  getDirectStats() {
    return {
      transportMode: this.getTransportMode(),
      directAcceptUrl: this.directAcceptUrl,
      peerSessionId: this._directPeerSessionId,
      ...this._directStats
    };
  }

  waitForDirectReady() {
    return this._directHandshakePromise || Promise.resolve(this.getTransportMode() === "direct");
  }

  _sendDirectRegister(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error("Hub WS not open for direct_peer_register"));
      }
      const id = "dreg_" + crypto.randomUUID();
      const timer = setTimeout(() => {
        this._directRegisterWaiters.delete(id);
        reject(Object.assign(new Error("direct_peer_register timed out after " + timeoutMs + "ms"), { code: "DIRECT_HANDSHAKE_TIMEOUT" }));
      }, Math.max(50, timeoutMs));
      if (typeof timer.unref === "function") timer.unref();
      this._directRegisterWaiters.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, type: "direct_peer_register", directAcceptUrl: this.directAcceptUrl }));
      } catch (err) {
        clearTimeout(timer);
        this._directRegisterWaiters.delete(id);
        reject(err);
      }
    });
  }

  _detachDirectPeer(notifyHub, reason) {
    const prevWs = this._directWs;
    const prevSid = this._directPeerSessionId;
    const prevListeners = this._directWsListeners;
    this._directWs = null;
    this._directWsListeners = null;
    this._directPeerSessionId = null;
    this.transportMode = "hub";

    if (prevWs && prevListeners) {
      try { prevWs.removeListener("message", prevListeners.onMessage); } catch {}
      try { prevWs.removeListener("close", prevListeners.onClose); } catch {}
      try { prevWs.removeListener("error", prevListeners.onError); } catch {}
    }
    if (prevWs && prevWs.readyState === WebSocket.OPEN) {
      try { prevWs.close(1000, reason || "Switching to Hub Relay"); } catch {}
    }
    if (notifyHub && prevSid && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ id: "dunreg_" + crypto.randomUUID(), type: "direct_peer_unregister", peerSessionId: prevSid, reason: reason || "Direct fallback" }));
      } catch {}
    }
    // Reject only pending requests that were dispatched over the dead direct pipe.
    for (const [reqId, req] of Array.from(this.pending.entries())) {
      if (req.transport === "direct") {
        clearTimeout(req.timer);
        if (req.signal && req.onAbort) try { req.signal.removeEventListener("abort", req.onAbort); } catch {}
        this.pending.delete(reqId);
        this._recordSample({ ok: false, failureKind: "disconnected", opType: req.opType, timings: null });
        req.reject(Object.assign(new Error("Direct peer dropped (" + (reason || "closed") + ")"), { transient: true, transport: "direct" }));
      }
    }
  }

  _fallbackToHub(reason, notifyHub) {
    const reasonStr = String(reason || "direct_unavailable");
    this._directFallbackReason = reasonStr;
    this._directStats.fallbacks++;
    this._directStats.lastFallbackReason = reasonStr;
    this._detachDirectPeer(notifyHub !== false, reasonStr);
    this._emit("direct_fallback", { reason: reasonStr });
    return false;
  }

  _attemptDirectConnect() {
    if (!this.directAcceptUrl) return Promise.resolve(false);
    if (!this.directPeerServer || typeof this.directPeerServer.waitForReady !== "function") {
      this._directStats.attempts++;
      return Promise.resolve(this._fallbackToHub("directPeerServer_not_configured", false));
    }

    this._directStats.attempts++;
    const deadlineMs = Date.now() + this.directHandshakeTimeoutMs;
    const p = (async () => {
      try {
        const reg = await this._sendDirectRegister(Math.max(50, deadlineMs - Date.now()));
        if (!reg || !reg.ok || !reg.enabled) {
          return this._fallbackToHub((reg && reg.error) || "direct_mode_disabled", false);
        }
        // Install Hub's Ed25519 verification key if returned and server doesn't already pin it.
        if (typeof this.directPeerServer.setPublicKey === "function" && (reg.publicKeyPem || reg.publicKeyJwk)) {
          if (!this.directPeerServer._pinnedConfig) {
            this.directPeerServer.setPublicKey(reg.kid, reg.publicKeyPem || reg.publicKeyJwk);
            if (reg.issuer && !this.directPeerServer.issuer) this.directPeerServer.issuer = reg.issuer;
            if (reg.audience && !this.directPeerServer.audience) this.directPeerServer.audience = reg.audience;
          }
        }
        const sid = String(reg.peerSessionId || "");
        this._directPeerSessionId = sid;
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          return this._fallbackToHub("direct_handshake_timeout", true);
        }
        // Wait for BOTH authenticated WSS upgrade AND protocol-level direct_peer_ready ACK!
        const peer = await this.directPeerServer.waitForReady(sid, remainingMs);
        if (this.closed || !peer || !peer.ws || peer.ws.readyState !== WebSocket.OPEN) {
          return this._fallbackToHub("direct_peer_closed_early", true);
        }
        if (this._directPeerSessionId !== sid) {
          return false;
        }
        const onMessage = (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
          if (msg.type === "pong") return;
          this._resolvePendingResponse(msg, "direct");
        };
        const onClose = () => {
          if (this._directWs === peer.ws) {
            this._fallbackToHub("direct_socket_closed", true);
          }
        };
        const onError = () => {
          if (this._directWs === peer.ws) {
            this._fallbackToHub("direct_socket_error", true);
          }
        };
        peer.ws.on("message", onMessage);
        peer.ws.on("close", onClose);
        peer.ws.on("error", onError);
        this._directWs = peer.ws;
        this._directWsListeners = { onMessage, onClose, onError };
        this.transportMode = "direct";
        this._directStats.connected++;
        this._emit("direct_ready", {
          peerSessionId: sid,
          allowedDbs: peer.readyMsg && peer.readyMsg.allowedDbs ? peer.readyMsg.allowedDbs : reg.allowedDbs,
          role: peer.readyMsg && peer.readyMsg.role ? peer.readyMsg.role : reg.role,
          fencingEpoch: peer.readyMsg && peer.readyMsg.fencingEpoch ? peer.readyMsg.fencingEpoch : reg.fencingEpoch
        });
        return true;
      } catch (err) {
        return this._fallbackToHub((err && err.message) || "direct_handshake_failed", true);
      }
    })();
    this._directHandshakePromise = p;
    return p;
  }

  close() {
    this.closed = true; clearTimeout(this.reconnectTimer); clearInterval(this.pingTimer);
    for (const item of Array.from(this._backoffTimers)) {
      clearTimeout(item.timer);
      item.resolve();
    }
    this._backoffTimers.clear();
    for (const [, waiter] of this._directRegisterWaiters.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Client closed"));
    }
    this._directRegisterWaiters.clear();
    if (this.meshClient) { try { this.meshClient.close(); } catch {} }
    this._detachDirectPeer(true, "Client shutdown");
    this._rejectAllPending("Client closed", "disconnected");
    if (this.ws) { try { this.ws.close(1000, "Client shutdown"); } catch {} this.ws = null; }
  }

  _recordSample({ ok, failureKind, opType, timings, fromCache }) {
    this.metrics.totalRequests++;
    if (ok) {
      this.metrics.successCount++;
      if (fromCache) this.metrics.fastCacheHits++;
      if (this.metrics.cold_start_ms === null && timings && typeof timings.e2e_rtt_ms === "number") this.metrics.cold_start_ms = timings.e2e_rtt_ms;
    } else {
      this.metrics.errorCount++;
      if (failureKind === "timeout") this.metrics.timeoutCount++;
      else if (failureKind === "disconnected") this.metrics.disconnectedCount++;
      else if (failureKind === "backpressure") this.metrics.backpressureCount++;
      else if (failureKind === "cancelled") this.metrics.cancelledCount++;
    }
    if (timings && typeof timings.e2e_rtt_ms === "number") {
      this.metrics.samples.push({ ok: Boolean(ok), isWarm: this.metrics.samples.length > 0, opType: opType || "OTHER", ...timings });
      if (this.metrics.samples.length > 2000) this.metrics.samples.shift();
    }
  }

  getLatencyMetrics() {
    const m = this.metrics, s = m.samples, ok = s.filter((x) => x.ok);
    return {
      measured: s.length > 0, connectionState: this.connected ? "connected" : "disconnected",
      connect_ms: m.connect_ms, cold_start_ms: m.cold_start_ms, totalRequests: m.totalRequests,
      successCount: m.successCount, errorCount: m.errorCount, timeoutCount: m.timeoutCount,
      disconnectedCount: m.disconnectedCount, backpressureCount: m.backpressureCount,
      cancelledCount: m.cancelledCount, retriedReads: m.retriedReads, retriedWrites: m.retriedWrites, fastCacheHits: m.fastCacheHits,
      reconnectCount: m.reconnectCount,
      errorRatePct: Number(((m.errorCount / Math.max(1, m.totalRequests)) * 100).toFixed(2)),
      timeoutRatePct: Number(((m.timeoutCount / Math.max(1, m.totalRequests)) * 100).toFixed(2)),
      e2e_rtt_ms: calcPercentiles(s.map((x) => x.e2e_rtt_ms)),
      warm_e2e_rtt_ms: calcPercentiles(s.filter((x) => x.isWarm).map((x) => x.e2e_rtt_ms)),
      sdk_serialize_ms: calcPercentiles(s.map((x) => x.sdk_serialize_ms)),
      hub_processing_ms: calcPercentiles(ok.map((x) => x.hub_processing_ms)),
      hub_agent_rtt_ms: calcPercentiles(ok.map((x) => x.hub_agent_rtt_ms)),
      agent_queue_wait_ms: calcPercentiles(ok.map((x) => x.agent_queue_wait_ms)),
      agent_processing_ms: calcPercentiles(ok.map((x) => x.agent_processing_ms)),
      redis_ms: calcPercentiles(ok.map((x) => x.redis_ms)),
      byOp: {
        GET: calcPercentiles(s.filter((x) => x.opType === "GET").map((x) => x.e2e_rtt_ms)),
        SET: calcPercentiles(s.filter((x) => x.opType === "SET").map((x) => x.e2e_rtt_ms))
      }
    };
  }

  _normalizeExecOpts(t, d) {
    if (typeof t === "number") return { timeoutMs: t, signal: null, correlationId: null, consistency: this.consistency, idempotencyKey: null, retryIdempotentWrites: false, db: undefined };
    const o = t || {};
    let dbVal = undefined;
    if (o.db !== undefined && o.db !== null) {
      const n = (typeof o.db === "boolean" || (typeof o.db === "string" && o.db.trim() === "")) ? NaN : Number(o.db);
      if (!Number.isInteger(n) || n < 0 || n > 31) {
        throw new RangeError("RedRelayClient: db option must be an integer between 0 and 31");
      }
      dbVal = n;
    }
    return {
      timeoutMs: Number(o.timeoutMs || d || this.defaultTimeoutMs),
      signal: o.signal || null,
      correlationId: o.correlationId || null,
      consistency: o.consistency || this.consistency,
      idempotencyKey: o.idempotencyKey || null,
      retryIdempotentWrites: Boolean(o.retryIdempotentWrites),
      db: dbVal
    };
  }

  _inferOpType(p) {
    if (p.cmd && p.cmd.length) {
      const cu = String(p.cmd[0]).toUpperCase();
      return (cu === "GET" || cu === "MGET") ? "GET" : (cu === "SET" || cu === "MSET" || cu === "SETEX") ? "SET" : cu;
    }
    return p.atomic ? "MULTI" : "PIPELINE";
  }

  _isPubSubPayload(payload) {
    if (!payload || !Array.isArray(payload.cmd) || !payload.cmd.length) return false;
    const cu = String(payload.cmd[0]).toUpperCase();
    return cu === "SUBSCRIBE" || cu === "UNSUBSCRIBE" || cu === "PSUBSCRIBE" || cu === "PUNSUBSCRIBE" || cu === "PUBLISH" || cu === "PUBSUB";
  }

  _sendFrame(payload, opts) {
    const opType = this._inferOpType(payload);
    const hasExplicitDb = opts.db !== undefined && opts.db !== null;
    const targetDb = hasExplicitDb ? opts.db : this.db;
    const useMesh = !this._isPubSubPayload(payload) && this.meshClient && this.meshClient.isActive();
    if (useMesh) {
      return (Array.isArray(payload.pipeline)
        ? this.meshClient.sendPipeline(payload.pipeline, { atomic: payload.atomic, db: targetDb, timeoutMs: opts.timeoutMs, correlationId: opts.correlationId })
        : this.meshClient.sendCommand(payload.cmd, { db: targetDb, timeoutMs: opts.timeoutMs, correlationId: opts.correlationId }));
    }
    const useDirect = !this._isPubSubPayload(payload) && this.getTransportMode() === "direct";
    const activeSocket = useDirect ? this._directWs : this.ws;
    const transport = useDirect ? "direct" : "hub";

    return new Promise((resolve, reject) => {
      if (opts.signal && opts.signal.aborted) { this._recordSample({ ok: false, failureKind: "cancelled", opType, timings: null }); return reject(Object.assign(new Error("Request aborted by caller signal"), { statusCode: 499 })); }
      if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) { this._recordSample({ ok: false, failureKind: "disconnected", opType, timings: null }); return reject(Object.assign(new Error("RedRelayClient is disconnected"), { transient: true })); }
      if (this.pending.size >= this.maxPending) { this._recordSample({ ok: false, failureKind: "backpressure", opType, timings: null }); return reject(Object.assign(new Error("RedRelayClient maxPending limit reached (" + this.maxPending + ")"), { statusCode: 429 })); }
      if (activeSocket.bufferedAmount > this.maxBufferedBytes) { this._recordSample({ ok: false, failureKind: "backpressure", opType, timings: null }); return reject(Object.assign(new Error("RedRelayClient backpressure limit reached"), { statusCode: 429 })); }

      if (useDirect) this._directStats.directOps++;
      else this._directStats.hubOps++;

      const id = crypto.randomUUID(), correlationId = opts.correlationId || ("cid_" + id.slice(0, 12));
      const t0 = performance.now();
      const wireObj = { ...payload, id, correlationId, timeoutMs: opts.timeoutMs, consistency: opts.consistency };
      if (useDirect || hasExplicitDb) wireObj.db = targetDb;
      if (opts.idempotencyKey) wireObj.idempotencyKey = opts.idempotencyKey;
      const wirePayload = JSON.stringify(wireObj);
      const serializeMs = Number((performance.now() - t0).toFixed(3));

      const sendCancel = () => {
        try {
          if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
            activeSocket.send(JSON.stringify({ type: "cancel_req", id, correlationId }));
          }
        } catch {}
      };

      const timer = setTimeout(() => {
        const p = this.pending.get(id); if (!p) return;
        this.pending.delete(id);
        if (p.signal && p.onAbort) try { p.signal.removeEventListener("abort", p.onAbort); } catch {}
        // Best-effort cancel_req only (NOT transaction rollback — write may already have committed on Redis!)
        sendCancel();
        this._recordSample({ ok: false, failureKind: "timeout", opType, timings: { sdk_serialize_ms: serializeMs, e2e_rtt_ms: Number((performance.now() - t0).toFixed(2)), hub_processing_ms: null, hub_agent_rtt_ms: null, agent_queue_wait_ms: null, agent_processing_ms: null, redis_ms: null } });
        reject(Object.assign(new Error("RedRelay request timed out after " + opts.timeoutMs + "ms"), { statusCode: 504, correlationId, ambiguousOutcome: true }));
      }, opts.timeoutMs);

      const entry = { resolve, reject, timer, t0, serializeMs, opType, correlationId, transport, db: targetDb, signal: opts.signal, onAbort: null };
      if (opts.signal) {
        entry.onAbort = () => {
          if (!this.pending.has(id)) return;
          clearTimeout(timer); this.pending.delete(id);
          sendCancel();
          this._recordSample({ ok: false, failureKind: "cancelled", opType, timings: null });
          reject(Object.assign(new Error("Request cancelled by AbortSignal"), { statusCode: 499, correlationId }));
        };
        opts.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.pending.set(id, entry);
      const handleSendFail = (err) => {
        if (this.pending.get(id) === entry) {
          clearTimeout(timer);
          if (entry.signal && entry.onAbort) try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
          this.pending.delete(id);
          if (useDirect && this._directWs === activeSocket) {
            this._fallbackToHub("direct_send_error", true);
          }
          this._recordSample({ ok: false, failureKind: "disconnected", opType, timings: null });
          reject(Object.assign(err, { transient: true }));
        }
      };
      try {
        activeSocket.send(wirePayload, (err) => { if (err) handleSendFail(err); });
      } catch (syncErr) {
        handleSendFail(syncErr);
      }
    });
  }

  // Same-tick microtask auto-pipelining (batches parallel commands in 1 WS frame!)
  _enqueueAutoPipeline(cmdArray, opts) {
    return new Promise((resolve, reject) => {
      this._batchQueue.push({ cmdArray, opts, resolve, reject });
      if (!this._batchScheduled) {
        this._batchScheduled = true;
        queueMicrotask(() => this._flushAutoPipeline());
      }
    });
  }

  async _flushAutoPipeline() {
    this._batchScheduled = false;
    const batch = this._batchQueue.splice(0, 50);
    if (!batch.length) return;
    if (this._batchQueue.length) {
      this._batchScheduled = true;
      queueMicrotask(() => this._flushAutoPipeline());
    }
    if (batch.length === 1) {
      const item = batch[0];
      try { item.resolve(await this._sendWithRetry(item.cmdArray, item.opts)); }
      catch (err) { item.reject(err); }
      return;
    }
    const groups = new Map();
    for (const item of batch) {
      const dbKey = (item.opts.db !== undefined && item.opts.db !== null) ? String(item.opts.db) : "default";
      const gk = dbKey + ":" + String(item.opts.timeoutMs) + ":" + String(item.opts.consistency || "strong");
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk).push(item);
    }
    await Promise.all(Array.from(groups.values()).map(async (subBatch) => {
      if (subBatch.length === 1) {
        const item = subBatch[0];
        try { item.resolve(await this._sendWithRetry(item.cmdArray, item.opts)); }
        catch (err) { item.reject(err); }
        return;
      }
      const cmds = subBatch.map((b) => b.cmdArray);
      const batchOpts = { timeoutMs: subBatch[0].opts.timeoutMs, consistency: subBatch[0].opts.consistency || "strong", db: subBatch[0].opts.db };
      const allSafeReads = subBatch.every((b) => Array.isArray(b.cmdArray) && SAFE_RETRY_READ_CMDS.has(String(b.cmdArray[0] || "").toUpperCase()));
      const runBatch = () => this._sendFrame({ pipeline: cmds, atomic: false }, batchOpts);
      try {
        let out;
        try {
          out = await runBatch();
        } catch (err) {
          const nonRetryable = Boolean(!err || err.staleEpoch || err.fenced || err.ambiguousOutcome || err.statusCode === 429 || err.statusCode === 409);
          if (this.retryReads && allSafeReads && !nonRetryable && err.transient && !this.closed) {
            this.metrics.retriedReads += subBatch.length;
            await this.connect().catch(() => {});
            out = await runBatch();
          } else {
            throw err;
          }
        }
        subBatch.forEach((item, idx) => {
          const res = out.results ? out.results[idx] : null;
          if (res && typeof res === "object" && res.ok === false && res.error) {
            item.reject(new Error(res.error));
          } else {
            item.resolve({ correlationId: out.correlationId, result: res, timings: out.timings, autoPipelined: true });
          }
        });
      } catch (err) {
        for (const item of subBatch) item.reject(err);
      }
    }));
  }

  async cmd(cmdArray, timeoutOrOpts) {
    const opts = this._normalizeExecOpts(timeoutOrOpts, this.defaultTimeoutMs);

    // Use auto-pipelining when enabled and not requesting Hub fast-cache or explicit idempotencyKey
    const cmdUpper = Array.isArray(cmdArray) && cmdArray.length ? String(cmdArray[0]).toUpperCase() : "";
    const isPubSubCtrl = cmdUpper === "SUBSCRIBE" || cmdUpper === "UNSUBSCRIBE" || cmdUpper === "PSUBSCRIBE" || cmdUpper === "PUNSUBSCRIBE";
    if (this.autoPipeline && !isPubSubCtrl && opts.consistency !== "fast" && !opts.idempotencyKey && !opts.signal) {
      return this._enqueueAutoPipeline(cmdArray, opts);
    }

    return this._sendWithRetry(cmdArray, opts);
  }

  // Single-command send with the safe-read / idempotent-write 1-time retry.
  // Also used for lone auto-pipeline batches so default-on autoPipeline does
  // not lose read-retry behaviour for unbatched commands.
  async _sendWithRetry(cmdArray, opts) {
    const cmdUpper = Array.isArray(cmdArray) && cmdArray.length ? String(cmdArray[0]).toUpperCase() : "";
    let rateRetries = 0;
    while (true) {
      try {
        return await this._sendFrame({ cmd: cmdArray }, opts);
      } catch (err) {
        // Jittered exponential backoff ONLY on Hub token rate-limit 429 (rejected pre-execution).
        // Never retry backpressure 429s, ambiguousOutcome 504s, or staleEpoch/fenced writes.
        const isTokenRateLimit429 = Boolean(
          err && err.statusCode === 429 && /rate limit/i.test(String(err.message || ""))
        );
        if (isTokenRateLimit429 && this.retryOnRateLimit && rateRetries < this.maxRateLimitRetries && !this.closed && !(opts.signal && opts.signal.aborted)) {
          const delayMs = Math.min(2000, Math.round((50 + Math.random() * 250) * Math.pow(2, rateRetries)));
          rateRetries++;
          await new Promise((resolve) => {
            const entry = { timer: null, resolve };
            entry.timer = setTimeout(() => {
              this._backoffTimers.delete(entry);
              resolve();
            }, delayMs);
            this._backoffTimers.add(entry);
          });
          if (this.closed) throw err;
          continue;
        }
        const isNonRetryableErr = Boolean(!err || err.staleEpoch || err.fenced || err.ambiguousOutcome || err.statusCode === 429 || err.statusCode === 409);
        const canRetryRead = Boolean(this.retryReads && !isNonRetryableErr && err.transient && SAFE_RETRY_READ_CMDS.has(cmdUpper));
        const canRetryIdempotentWrite = Boolean(opts.idempotencyKey && opts.retryIdempotentWrites && !isNonRetryableErr && err.transient);
        if ((canRetryRead || canRetryIdempotentWrite) && !this.closed) {
          if (canRetryRead) this.metrics.retriedReads++;
          else this.metrics.retriedWrites++;
          await this.connect().catch(() => {});
          return this._sendFrame({ cmd: cmdArray }, opts);
        }
        throw err;
      }
    }
  }

  async pipeline(commands, timeoutOrOpts) { return this._sendFrame({ pipeline: commands, atomic: false }, this._normalizeExecOpts(timeoutOrOpts, 8000)); }
  async multi(commands, timeoutOrOpts) { return this._sendFrame({ pipeline: commands, atomic: true }, this._normalizeExecOpts(timeoutOrOpts, 8000)); }

  async ping(opts) { return (await this.cmd(["PING"], opts)).result; }
  async get(key, opts) { return (await this.cmd(["GET", String(key)], opts)).result; }
  async set(key, val, exSecOrOpts, maybeOpts) {
    let opts = maybeOpts;
    let ex;
    let px;
    let nx = false;
    let xx = false;
    if (typeof exSecOrOpts === "number") {
      ex = exSecOrOpts;
    } else if (exSecOrOpts && typeof exSecOrOpts === "object") {
      if (exSecOrOpts.ex !== undefined || exSecOrOpts.px !== undefined || exSecOrOpts.nx !== undefined || exSecOrOpts.xx !== undefined) {
        ex = exSecOrOpts.ex;
        px = exSecOrOpts.px;
        nx = Boolean(exSecOrOpts.nx);
        xx = Boolean(exSecOrOpts.xx);
        opts = maybeOpts;
      } else {
        opts = exSecOrOpts;
      }
    }
    const args = ["SET", String(key), String(val)];
    if (ex !== undefined && ex !== null) args.push("EX", String(ex));
    else if (px !== undefined && px !== null) args.push("PX", String(px));
    if (nx) args.push("NX");
    else if (xx) args.push("XX");
    return (await this.cmd(args, opts)).result;
  }
  _splitVariadicOpts(args) {
    if (args.length > 1) {
      const last = args[args.length - 1];
      if (last && typeof last === "object" && !Array.isArray(last)) {
        return { items: args.slice(0, -1), opts: last };
      }
    }
    return { items: args, opts: undefined };
  }
  async del(...keys) { const { items, opts } = this._splitVariadicOpts(keys); return (await this.cmd(["DEL", ...items.map(String)], opts)).result; }
  async mget(...keys) { const { items, opts } = this._splitVariadicOpts(keys); return (await this.cmd(["MGET", ...items.map(String)], opts)).result; }
  async mset(obj, opts) { const flat = ["MSET"]; for (const [k, v] of Object.entries(obj)) flat.push(String(k), String(v)); return (await this.cmd(flat, opts)).result; }
  async expire(key, seconds, opts) { return (await this.cmd(["EXPIRE", String(key), String(seconds)], opts)).result; }
  async ttl(key, opts) { return (await this.cmd(["TTL", String(key)], opts)).result; }
  async incr(key, opts) { return (await this.cmd(["INCR", String(key)], opts)).result; }
  async decr(key, opts) { return (await this.cmd(["DECR", String(key)], opts)).result; }
  async exists(...keys) { const { items, opts } = this._splitVariadicOpts(keys); return (await this.cmd(["EXISTS", ...items.map(String)], opts)).result; }
  async hget(key, field, opts) { return (await this.cmd(["HGET", String(key), String(field)], opts)).result; }
  async hset(key, field, val, opts) {
    if (field && typeof field === "object" && !Array.isArray(field)) {
      const args = ["HSET", String(key)];
      for (const [k, v] of Object.entries(field)) args.push(String(k), String(v));
      return (await this.cmd(args, val)).result;
    }
    return (await this.cmd(["HSET", String(key), String(field), String(val)], opts)).result;
  }
  async hgetall(key, opts) {
    const res = (await this.cmd(["HGETALL", String(key)], opts)).result;
    if (!Array.isArray(res)) return res;
    const out = {};
    for (let i = 0; i < res.length; i += 2) out[String(res[i])] = i + 1 < res.length ? res[i + 1] : "";
    return out;
  }
  async hdel(key, ...fields) { const { items, opts } = this._splitVariadicOpts(fields); return (await this.cmd(["HDEL", String(key), ...items.map(String)], opts)).result; }
  async lpush(key, ...vals) { const { items, opts } = this._splitVariadicOpts(vals); return (await this.cmd(["LPUSH", String(key), ...items.map(String)], opts)).result; }
  async rpush(key, ...vals) { const { items, opts } = this._splitVariadicOpts(vals); return (await this.cmd(["RPUSH", String(key), ...items.map(String)], opts)).result; }
  async lpop(key, opts) { return (await this.cmd(["LPOP", String(key)], opts)).result; }
  async rpop(key, opts) { return (await this.cmd(["RPOP", String(key)], opts)).result; }
  async lrange(key, start, stop, opts) { return (await this.cmd(["LRANGE", String(key), String(start), String(stop)], opts)).result; }
  async sadd(key, ...members) { const { items, opts } = this._splitVariadicOpts(members); return (await this.cmd(["SADD", String(key), ...items.map(String)], opts)).result; }
  async srem(key, ...members) { const { items, opts } = this._splitVariadicOpts(members); return (await this.cmd(["SREM", String(key), ...items.map(String)], opts)).result; }
  async smembers(key, opts) { return (await this.cmd(["SMEMBERS", String(key)], opts)).result; }
  async zadd(key, score, member, opts) { return (await this.cmd(["ZADD", String(key), String(score), String(member)], opts)).result; }
  async zrange(key, start, stop, opts) { return (await this.cmd(["ZRANGE", String(key), String(start), String(stop)], opts)).result; }
  async keys(pattern = "*", opts) { return (await this.cmd(["KEYS", String(pattern)], opts)).result; }
  async scan(cursor = 0, matchPattern = null, count = null, opts = undefined) {
    const args = ["SCAN", String(cursor)];
    if (matchPattern) args.push("MATCH", String(matchPattern));
    if (count !== undefined && count !== null) args.push("COUNT", String(count));
    return (await this.cmd(args, opts)).result;
  }
  async dbsize(opts) { return (await this.cmd(["DBSIZE"], opts)).result; }
  async flushdb(opts) { return (await this.cmd(["FLUSHDB"], opts)).result; }
  async info(section = null, opts = undefined) { return (await this.cmd(section ? ["INFO", String(section)] : ["INFO"], opts)).result; }
  _resubscribeAll() {
    if (this._subscribedChannels.size) this.cmd(["SUBSCRIBE", ...Array.from(this._subscribedChannels)]).catch(() => {});
    if (this._subscribedPatterns.size) this.cmd(["PSUBSCRIBE", ...Array.from(this._subscribedPatterns)]).catch(() => {});
  }
  async publish(channel, message, opts) { return (await this.cmd(["PUBLISH", String(channel), String(message)], opts)).result; }
  async subscribe(...channels) {
    const { items, opts } = this._splitVariadicOpts(channels);
    const clean = items.map(String).filter(Boolean);
    if (!clean.length) throw new Error("subscribe() requires at least 1 channel");
    const res = (await this.cmd(["SUBSCRIBE", ...clean], opts)).result;
    for (const ch of clean) this._subscribedChannels.add(ch);
    return res;
  }
  async unsubscribe(...channels) {
    const { items, opts } = this._splitVariadicOpts(channels);
    const clean = items.map(String).filter(Boolean);
    const res = (await this.cmd(clean.length ? ["UNSUBSCRIBE", ...clean] : ["UNSUBSCRIBE"], opts)).result;
    if (clean.length) { for (const ch of clean) this._subscribedChannels.delete(ch); } else this._subscribedChannels.clear();
    return res;
  }
  async psubscribe(...patterns) {
    const { items, opts } = this._splitVariadicOpts(patterns);
    const clean = items.map(String).filter(Boolean);
    if (!clean.length) throw new Error("psubscribe() requires at least 1 pattern");
    const res = (await this.cmd(["PSUBSCRIBE", ...clean], opts)).result;
    for (const p of clean) this._subscribedPatterns.add(p);
    return res;
  }
  async punsubscribe(...patterns) {
    const { items, opts } = this._splitVariadicOpts(patterns);
    const clean = items.map(String).filter(Boolean);
    const res = (await this.cmd(clean.length ? ["PUNSUBSCRIBE", ...clean] : ["PUNSUBSCRIBE"], opts)).result;
    if (clean.length) { for (const p of clean) this._subscribedPatterns.delete(p); } else this._subscribedPatterns.clear();
    return res;
  }
}

module.exports = { RedRelayClient, SDK_VERSION, DEFAULT_CENTRAL_HUB_URL, SAFE_RETRY_READ_CMDS, parseRedRelayUri };
