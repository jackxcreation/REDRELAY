"use strict";

const WebSocket = require("ws");
const { AGENT_VERSION, VALID_EVICTION_POLICIES, VALID_POWER_MODES, initDeviceProfileAsync, saveConfig, validateHubUrl, parseStrictInt } = require("./config");
const { getAuditRing, clearAuditRing, updateGuardPolicy, writeAudit } = require("./security");
const { collectTelemetry, recordAgentTraffic, persistUsage } = require("./telemetry");
const { DirectPeerManager } = require("./direct-peer-manager");
const { MeshTunnelClient } = require("./mesh-tunnel-client");
const { BackupWorker } = require("./backup-worker");
const { getDeviceFingerprint } = require("./device-fingerprint");

const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // Strictly below Hub 8MB maxPayload (prevents WS 1009 uplink crash!)
const DEFAULT_DIRECT_STATS_INTERVAL_MS = 8000;

// Hub "reconnect" wait: garbage/NaN must not become a NaN timer (immediate
// reconnect spin); booleans/empty strings are not numbers either.
function parseReconnectDelayMs(rawAfterMs) {
  let n = NaN;
  if (typeof rawAfterMs === "number") n = rawAfterMs;
  else if (typeof rawAfterMs === "string" && rawAfterMs.trim() !== "") n = Number(rawAfterMs);
  if (!Number.isFinite(n)) n = 2000;
  return Math.max(500, Math.min(15000, Math.round(n)));
}

// Strict config number with the same type rules as config.parseStrictInt,
// but reported as a 400 for the hub instead of a plain Error.
function strictConfigInt(rawValue, fieldName, min, max) {
  try { return parseStrictInt(rawValue, fieldName, min, max); }
  catch (err) { throw Object.assign(err, { statusCode: 400 }); }
}

// Thermal thresholds historically clamp instead of rejecting; keep that for
// real numbers, but still reject booleans/empty/NaN type leaks.
function clampedConfigInt(rawValue, fieldName, min, max) {
  const n = strictConfigInt(rawValue, fieldName, -1000000, 1000000);
  return Math.max(min, Math.min(max, n));
}

class HubUplink {
  constructor(cfg, redisMgr, onStateChange) {
    this.cfg = cfg;
    this.redisMgr = redisMgr;
    this.onStateChange = typeof onStateChange === "function" ? onStateChange : () => {};
    this.ws = null; this.connected = false; this.stopping = false;
    this.reconnectDelayMs = 1500; this.openedAtMs = 0; this.reconnectTimer = null; this.heartbeatTimer = null; this.telemetryTimer = null; this.directStatsTimer = null;
    this.missedPongs = 0; this.lastHubMsgAt = null; this.lastError = null;
    this.activeRequests = new Map();
    this.customTelemetryProvider = null;
    this.customProfileProvider = null;
    this._bootstrapHubUrls = Array.from(new Set(
      [this.cfg.hubUrl, ...(Array.isArray(this.cfg.bootstrapHubUrls) ? this.cfg.bootstrapHubUrls : [])]
        .map((u) => String(u || "").trim().replace(/\/+$/, ""))
        .filter(Boolean)
    ));
    this._hubUrlIndex = 0;
    this.directPeerMgr = new DirectPeerManager(this.cfg, this.redisMgr, {
      onPeerEvent: (ev) => {
        if (this.connected && ev && (ev.type === "direct_peer_status" || ev.type === "direct_peer_sessions")) {
          this.sendJson({ ...ev, nodeId: this.cfg.nodeId, ts: ev.ts || Date.now() });
        }
      }
    });
    this.backupWorker = new BackupWorker(this.cfg, this.redisMgr);
    this.meshTunnel = new MeshTunnelClient(this.cfg, this.redisMgr, {
      hubPublicKey: this.cfg.meshHubPublicKey || null,
      signingSecret: this.cfg.nodeSecret || "",
      onControlEvent: (ev) => {
        if (this.connected && ev) this.sendJson(ev);
      }
    });
    if (this.redisMgr && typeof this.redisMgr.setBackupWorker === "function") {
      this.redisMgr.setBackupWorker(this.backupWorker);
    }
  }

  getWsEndpoint() {
    const cleanHub = validateHubUrl(this.cfg.hubUrl);
    if (this.cfg.wsUrl) {
      try {
        const h = new URL(cleanHub), w = new URL(this.cfg.wsUrl);
        // URL.host lowercases and keeps IPv6 brackets on both sides, so a
        // plain host compare is exact; also require ws/wss, no embedded
        // credentials, and wss whenever the hub itself is https.
        const protoOk = w.protocol === "ws:" || w.protocol === "wss:";
        const secureOk = h.protocol !== "https:" || w.protocol === "wss:";
        if (protoOk && secureOk && !w.username && !w.password && h.host === w.host) return this.cfg.wsUrl;
      } catch {}
    }
    return cleanHub.replace(/^http/i, "ws") + "/_agent/uplink";
  }

  start() { this.stopping = false; this.connect(); }

  stop() {
    this.stopping = true;
    clearTimeout(this.reconnectTimer); clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer); clearInterval(this.directStatsTimer);
    for (const rec of this.activeRequests.values()) { try { rec.ctrl.abort(); } catch {} }
    this.activeRequests.clear();
    if (this.directPeerMgr) this.directPeerMgr.revokeAll("Agent shutting down");
    if (this.meshTunnel) this.meshTunnel.revokeAll("Agent shutting down");
    if (this.backupWorker) this.backupWorker.stop().catch(() => {});
    persistUsage(true);
    if (this.ws) { try { this.ws.close(1000, "Agent shutting down"); } catch {} this.ws = null; }
    this.connected = false;
  }

  sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    if (this.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES && obj.type !== "response") return false;
    const str = JSON.stringify(obj);
    recordAgentTraffic(0, Buffer.byteLength(str, "utf8"));
    try { this.ws.send(str, (err) => { if (err) this.lastError = "WS send error: " + err.message; }); return true; }
    catch { return false; }
  }

  pushAuditLine(line) { if (this.connected) this.sendJson({ type: "audit_event", line }); }

  _collectLanEndpoints(port) {
    const out = [];
    try {
      const os = require("os");
      const ifs = os.networkInterfaces();
      for (const [name, list] of Object.entries(ifs)) {
        if (/^(rmnet|ccmni|lo)/i.test(name)) continue;
        for (const info of list || []) {
          if (info.family !== "IPv4" || info.internal) continue;
          const ip = info.address;
          if (ip.startsWith("127.") || ip.startsWith("169.254.")) continue;
          const p = ip.split(".").map(Number);
          if (p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)) {
            out.push({ ip, port: Number(port) });
          }
        }
      }
    } catch {}
    return out;
  }

  getFlowDiagnostics() {
    return {
      connected: this.connected,
      nodeId: this.cfg.nodeId,
      platform: this.cfg.runtimeType || this.cfg.platformType || "termux",
      activeRequests: this.activeRequests.size,
      lastHubMsgAt: this.lastHubMsgAt,
      lastError: this.lastError
    };
  }

  connect() {
    if (this.stopping) return;
    if (!this.cfg.linked || !this.cfg.nodeId || !this.cfg.nodeSecret) {
      this.lastError = "Device not linked yet. Run: redrelay setup";
      this.onStateChange(this.getStatus()); return;
    }
    let url;
    try { url = this.getWsEndpoint(); } catch (err) { this.lastError = err.message; this.onStateChange(this.getStatus()); return; }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

    this.lastError = null;
    const ws = new WebSocket(url, {
      handshakeTimeout: 12000, perMessageDeflate: false, rejectUnauthorized: true,
      headers: { "x-node-id": this.cfg.nodeId, "x-node-secret": this.cfg.nodeSecret, "x-device-id": this.cfg.deviceId, "x-agent-version": AGENT_VERSION, "x-runtime-type": this.cfg.runtimeType || "edge" }
    });
    this.ws = ws;

    ws.on("open", () => {
      try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
      void (async () => {
        if (this.stopping || this.ws !== ws) return;
        this.connected = true; this.openedAtMs = Date.now(); this.missedPongs = 0;
        this.lastHubMsgAt = new Date().toISOString(); this.lastError = null;
        const profile = this.customProfileProvider
          ? await this.customProfileProvider()
          : ((this.cfg.telemetry && this.cfg.telemetry.deviceInfo === false)
            ? { redacted: true, deviceName: this.cfg.deviceName || "Redacted Node", agentVersion: AGENT_VERSION }
            : await initDeviceProfileAsync(false));
        if (this.stopping || this.ws !== ws) return;
        const fState = this.redisMgr && typeof this.redisMgr.getFencingState === "function" ? this.redisMgr.getFencingState() : { epoch: Number(this.cfg.fencingEpoch || 1), writeFenced: Boolean(this.cfg.writeFenced) };
        this.sendJson({ type: "agent_hello", nodeId: this.cfg.nodeId, deviceId: this.cfg.deviceId, deviceFingerprint: this.cfg.deviceFingerprint || getDeviceFingerprint(), deviceName: this.cfg.deviceName, agentVersion: AGENT_VERSION, runtimeType: this.cfg.runtimeType || profile.platformType || "termux", cloudMeta: this.cfg.cloudMeta || null, profile, fencingEpoch: fState.epoch, writeFenced: fState.writeFenced, meshPubKey: this.meshTunnel ? this.meshTunnel.getPublicKeyHex() : undefined, lanEndpoints: (this.meshTunnel && this.meshTunnel.lanPort) ? this._collectLanEndpoints(this.meshTunnel.lanPort) : undefined, webrtc: Boolean(this.meshTunnel) });
        this.startLoops();
        await this.pushTelemetry(false);
        this.onStateChange(this.getStatus());
      })().catch((err) => {
        if (this.ws !== ws) return;
        this.lastError = "Connection initialization failed: " + (err && err.message ? err.message : String(err));
        this.connected = false;
        try { ws.terminate(); } catch {}
        this.onStateChange(this.getStatus());
      });
    });

    ws.on("pong", () => { this.missedPongs = 0; this.lastHubMsgAt = new Date().toISOString(); });

    ws.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
      recordAgentTraffic(buf.length, 0);
      this.missedPongs = 0; this.lastHubMsgAt = new Date().toISOString();
      let msg; try { msg = JSON.parse(buf.toString("utf8")); } catch { return; }
      this.handleHubMessage(msg).catch(() => {});
    });

    ws.on("close", (code, reasonBuf) => {
      this.connected = false; this.ws = null;
      clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer); clearInterval(this.directStatsTimer);
      for (const rec of this.activeRequests.values()) { try { rec.ctrl.abort(); } catch {} }
      this.activeRequests.clear();
      const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
      this.lastError = "Disconnected (code " + code + (reason ? ": " + reason : "") + ")";
      this.onStateChange(this.getStatus());
      // Reset backoff ONLY if the connection stayed stable for >= 15 seconds
      // (a hub-requested reconnect wait always wins over that reset).
      if (this.hubReconnectDelayMs) {
        this.reconnectDelayMs = this.hubReconnectDelayMs;
        this.hubReconnectDelayMs = null;
      } else if (this.openedAtMs && (Date.now() - this.openedAtMs) >= 15000) {
        this.reconnectDelayMs = 1500;
      }
      if (code === 4410 || ((code === 4401 || code === 4403) && /revoked|unlinked/i.test(reason))) {
        if (this.directPeerMgr) this.directPeerMgr.revokeAll("Node revoked by Hub");
        this.cfg.linked = false; this.cfg.nodeSecret = null; saveConfig(this.cfg);
        writeAudit("[REVOKED] Hub explicitly revoked this node (" + code + ": " + reason + "). Stopping uplink.");
        return;
      }
      if (code === 4401 || code === 4403) {
        // Non-explicit 4401 (e.g. hub DB transient/restore): pause 60s instead of permanently wiping fleet secret!
        writeAudit("[AUTH_WAIT] Hub rejected uplink (" + code + "). Retrying in 60s without wiping local config.");
        this.reconnectDelayMs = 60000;
      }
      this.scheduleReconnect();
    });

    ws.on("error", (err) => { this.lastError = err && err.message ? err.message : "WebSocket error"; this.onStateChange(this.getStatus()); });
  }

  startLoops() {
    clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer); clearInterval(this.directStatsTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPongs >= 2) { try { this.ws.terminate(); } catch {} return; }
      this.missedPongs++;
      try { this.ws.ping(); } catch {}
    }, 8000);

    const interval = Math.max(5000, Number(this.cfg.telemetryIntervalMs || 60000));
    this.telemetryTimer = setInterval(() => { this.pushTelemetry(false).catch(() => {}); }, interval);

    // Send aggregated direct_peer_stats every 5-10s over Hub control WSS.
    const rawStatsMs = Number(this.cfg.directStatsIntervalMs || DEFAULT_DIRECT_STATS_INTERVAL_MS);
    const statsIntervalMs = Math.max(5000, Math.min(10000, Number.isFinite(rawStatsMs) ? rawStatsMs : DEFAULT_DIRECT_STATS_INTERVAL_MS));
    this.directStatsTimer = setInterval(() => { this.pushDirectPeerStats().catch(() => {}); }, statsIntervalMs);
    if (typeof this.directStatsTimer.unref === "function") this.directStatsTimer.unref();
  }

  async pushDirectPeerStats(redisSummaryOverride) {
    if (!this.connected || !this.directPeerMgr) return null;
    try {
      const frame = await this.directPeerMgr.buildStatsFrame(redisSummaryOverride);
      this.sendJson(frame);
      if (typeof this.directPeerMgr.buildSessionsFrame === "function") {
        this.sendJson(this.directPeerMgr.buildSessionsFrame());
      }
      return frame;
    } catch { return null; }
  }

  scheduleReconnect() {
    if (this.stopping) return;
    clearTimeout(this.reconnectTimer);
    if (this._bootstrapHubUrls.length > 1) {
      this._hubUrlIndex = (this._hubUrlIndex + 1) % this._bootstrapHubUrls.length;
      this.cfg.hubUrl = this._bootstrapHubUrls[this._hubUrlIndex];
    }
    const delay = this.reconnectDelayMs + Math.floor(Math.random() * 800);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 15000);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  async pushTelemetry(forceGps) {
    if (!this.connected) return null;
    try {
      const hwPromise = this.customTelemetryProvider ? this.customTelemetryProvider({ cfg: this.cfg, forceGps }) : collectTelemetry({ cfg: this.cfg, forceGps });
      const [hw, redis] = await Promise.all([hwPromise, this.redisMgr.getRedisSummary().catch(() => null)]);
      const redisHealthy = Boolean(redis && !redis.error) || (await this.redisMgr.isLocalPingOk().catch(() => false));
      const enrichedHw = hw && typeof hw === "object" ? Object.assign({}, hw, { redisHealthy }) : { redisHealthy };
      this.sendJson({ type: "telemetry", nodeId: this.cfg.nodeId, hardware: enrichedHw, redis, redisHealthy });
      return { hardware: enrichedHw, redis, redisHealthy };
    } catch { return null; }
  }

  async handleHubMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "cancel_req" && msg.reqId) {
      const rec = this.activeRequests.get(msg.reqId);
      if (rec) {
        const prevState = rec.state; rec.state = "cancelled";
        try { rec.ctrl.abort(); } catch {}
        writeAudit((prevState === "executing" || prevState === "committed" ? "[CANCEL_LATE] " : "[CANCEL_OK] ") + "reqId=" + msg.reqId + " prev=" + prevState);
        this.activeRequests.delete(msg.reqId);
      }
      return;
    }

    const reqId = msg.reqId, correlationId = msg.correlationId || reqId;
    if (msg.type === "reconnect") {
      const wait = parseReconnectDelayMs(msg.afterMs);
      this.hubReconnectDelayMs = wait;
      this.reconnectDelayMs = wait;
      writeAudit("[RECONNECT] Hub requested reconnect in " + wait + "ms");
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        try { this.ws.close(1012, "Hub requested reconnect"); } catch { try { this.ws.terminate(); } catch {} }
      } else if (!this.stopping) {
        this.scheduleReconnect();
      }
      return;
    }
    if (msg.type === "agent_heartbeat_ack") return;
    if (msg.type === "hub_ping") return this.sendJson({ type: "hub_pong", pingId: msg.pingId, ts: msg.ts });
    if (msg.type === "ping") return this.sendJson({ type: "pong", reqId, correlationId, ts: Date.now() });

    if (msg.type === "direct_peer_connect") {
      if (this.directPeerMgr) {
        this.directPeerMgr.connectPeer(msg).catch((err) => {
          writeAudit("[DIRECT_PEER] Connect rejected session=" + String(msg.peerSessionId || "?") + " err=" + ((err && err.message) || "failed"));
        });
      }
      return;
    }
    if (msg.type === "direct_peer_revoke") {
      if (this.meshTunnel && (msg.routeId || msg.peerSessionId)) {
        this.meshTunnel.revokeRoute(msg.routeId || msg.peerSessionId, msg.reason || "Revoked by Hub");
      }
      if (this.directPeerMgr) {
        const sid = msg.peerSessionId || msg.sessionId;
        if (sid) this.directPeerMgr.revokePeer(sid, msg.reason || "Revoked by Hub");
        else if (msg.tokenId && typeof this.directPeerMgr.revokeByTokenId === "function") {
          this.directPeerMgr.revokeByTokenId(msg.tokenId, msg.reason || "Token revoked");
        }
      }
      return;
    }
    if (msg.type === "mesh_route_connect") {
      if (this.meshTunnel) {
        if (msg.hubPublicKey) this.meshTunnel.setHubPublicKey(msg.hubPublicKey);
        this.meshTunnel.signingSecret = this.cfg.nodeSecret || this.meshTunnel.signingSecret;
        this.meshTunnel.connectRoute(msg);
      }
      return;
    }
    if (msg.type === "migrate_relay") {
      if (this.meshTunnel) {
        if (msg.hubPublicKey) this.meshTunnel.setHubPublicKey(msg.hubPublicKey);
        this.meshTunnel.migrateRoute(msg);
      }
      return;
    }
    if (msg.type === "webrtc_offer" || msg.type === "webrtc_ice") {
      if (this.meshTunnel && typeof this.meshTunnel.handleWebRtcSignal === "function") {
        if (msg.hubPublicKeyHex) this.meshTunnel.setHubPublicKey(msg.hubPublicKeyHex);
        this.meshTunnel.handleWebRtcSignal(msg).catch(() => {});
      }
      return;
    }
    if (msg.type === "backup_config_sync") {
      if (this.backupWorker) this.backupWorker.applyConfig(msg);
      return;
    }

    const ctrl = new AbortController();
    const reqRecord = { ctrl, state: "received", startedAt: Date.now(), correlationId };
    if (reqId) this.activeRequests.set(reqId, reqRecord);

    const execOpts = {
      signal: ctrl.signal, correlationId,
      deadlineMs: msg.timeoutMs ? (Date.now() + Number(msg.timeoutMs)) : null,
      atomic: Boolean(msg.atomic),
      epoch: msg.epoch !== undefined ? Number(msg.epoch) : undefined,
      requireEpoch: Boolean(msg.requireEpoch),
      allowWhenFenced: Boolean(msg.allowWhenFenced),
      onState: (s) => { reqRecord.state = s; }
    };

    const maxRespBytes = Number(this.cfg.maxResponseBytes || DEFAULT_MAX_RESPONSE_BYTES);
    const replyOk = (data) => {
      if (!reqId || ctrl.signal.aborted) return;
      reqRecord.state = "responded";
      const frameObj = { type: "response", reqId, correlationId, ok: true, lifecycle: reqRecord.state, data };
      const encoded = JSON.stringify(frameObj);
      const byteLen = Buffer.byteLength(encoded, "utf8");
      if (byteLen > maxRespBytes) {
        writeAudit("[RESP_CAP] reqId=" + reqId + " blocked oversized response (" + byteLen + "B > " + maxRespBytes + "B)");
        this.sendJson({
          type: "response", reqId, correlationId, ok: false, code: 413, lifecycle: "failed",
          error: "Response payload (" + byteLen + " bytes) exceeds uplink frame cap (" + maxRespBytes + " bytes). Use SCAN/LRANGE pagination."
        });
        return;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        recordAgentTraffic(0, byteLen);
        this.ws.send(encoded, (err) => { if (err) this.lastError = "WS send error: " + err.message; });
      }
    };
    const replyErr = (err) => { if (reqId && !ctrl.signal.aborted) { reqRecord.state = "failed"; this.sendJson({ type: "response", reqId, correlationId, ok: false, code: (err && err.statusCode) || 500, errCode: (err && err.code) || undefined, lifecycle: reqRecord.state, error: (err && err.message) || "Agent execution error" }); } };

    try {
      if (msg.type === "backup_restore") {
        const res = this.backupWorker
          ? await this.backupWorker.restoreFromBackup(msg)
          : { ok: false, skipped: true, reason: "backup_worker_unavailable", restoredKeys: 0 };
        return reqId ? replyOk(res) : this.sendJson({ type: "backup_restore_result", ...res });
      }
      if (msg.type === "redis_cmd") return replyOk(await this.redisMgr.execCommand(msg.db, msg.cmd, msg.role, msg.sourceTag, msg.isConsoleCli, execOpts));
      if (msg.type === "redis_pipeline") return replyOk(await this.redisMgr.execPipeline(msg.db, msg.commands, msg.role, msg.sourceTag, msg.isConsoleCli, execOpts));
      if (msg.type === "admin_op") {
        if (msg.op === "audit_list") return replyOk({ logs: getAuditRing() });
        if (msg.op === "audit_clear") { clearAuditRing(); writeAudit("[AUDIT_CLEAR] Ring cleared"); return replyOk({ cleared: true }); }
        if (msg.op === "telemetry_now") return replyOk(await this.pushTelemetry(Boolean(msg.payload && msg.payload.forceGps)));
        if (msg.op === "telemetry_privacy") {
          if (!this.cfg.telemetry) this.cfg.telemetry = { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false };
          const p = msg.payload || {};
          for (const k of ["deviceInfo", "battery", "network", "networkDetails", "gps"]) if (typeof p[k] === "boolean") this.cfg.telemetry[k] = p[k];
          saveConfig(this.cfg); writeAudit("[PRIVACY_CFG] " + JSON.stringify(this.cfg.telemetry));
          replyOk({ telemetry: this.cfg.telemetry });
          setTimeout(() => { this.pushTelemetry(Boolean(this.cfg.telemetry.gps)).catch(() => {}); }, 80);
          return;
        }
        if (msg.op === "power_override") {
          const rawMode = String((msg.payload && msg.payload.override) || "auto").trim();
          const mode = VALID_POWER_MODES.has(rawMode) ? rawMode : "auto";
          this.cfg.powerOverride = mode; saveConfig(this.cfg);
          updateGuardPolicy(mode === "auto" ? "performance" : mode, null, mode, this.cfg.thermalHardCutoffC || 46);
          writeAudit("[POWER_OVERRIDE] mode=" + mode);
          replyOk({ powerOverride: mode });
          setTimeout(() => { this.pushTelemetry(false).catch(() => {}); }, 80);
          return;
        }
        if (msg.op === "agent_config_get") {
          return replyOk({ settings: this.getSafeConfigSnapshot() });
        }
        if (msg.op === "agent_config_update") {
          return replyOk(await this.applyConfigPatch(msg.payload || {}));
        }
        return replyOk(await this.redisMgr.handleAdminOp(msg.op, msg.payload, execOpts));
      }
      if (msg.type === "control") {
        if (msg.action === "set_epoch") {
          const updated = await this.redisMgr.setFencingEpochEnforced(msg.epoch, typeof msg.fenced === "boolean" ? msg.fenced : undefined);
          return replyOk(updated);
        }
        if (msg.action === "restart_redis") {
          writeAudit("[CONTROL] Restarting local redis-server");
          await this.redisMgr.stopServer();
          await this.redisMgr.startServer();
          replyOk({ restarted: true });
          setTimeout(() => { this.pushTelemetry(false).catch(() => {}); }, 250);
          return;
        }
        if (msg.action === "github_retire") {
          writeAudit("[CONTROL] Retire requested by Hub");
          this.stopping = true; clearTimeout(this.reconnectTimer);
          replyOk({ retiring: true });
          setTimeout(() => { if (this.ws) try { this.ws.close(1000, "Retired by Hub"); } catch {} }, 250);
          return;
        }
        if (msg.action === "graceful_disconnect") {
          writeAudit("[CONTROL] Graceful disconnect requested");
          this.stopping = true; clearTimeout(this.reconnectTimer);
          replyOk({ disconnecting: true });
          setTimeout(() => { if (this.ws) try { this.ws.close(1000, "Requested by dashboard"); } catch {} }, 200);
          return;
        }
      }
    } catch (err) { return replyErr(err); }
    finally { if (reqId) this.activeRequests.delete(reqId); }
  }

  getSafeConfigSnapshot() {
    const c = this.cfg || {};
    const ob = (c.offsiteBackup && typeof c.offsiteBackup === "object") ? c.offsiteBackup : {};
    const tel = (c.telemetry && typeof c.telemetry === "object") ? c.telemetry : {};
    return {
      redisMaxMemory: c.redisMaxMemory || "384mb",
      redisEvictionPolicy: c.redisEvictionPolicy || "noeviction",
      aofEnabled: c.aofEnabled !== false,
      maxPipelineSize: Number(c.maxPipelineSize || 100),
      maxResponseBytes: Number(c.maxResponseBytes || DEFAULT_MAX_RESPONSE_BYTES),
      redisUseUnixSocket: Boolean(c.redisUseUnixSocket),
      redisBackend: c.redisBackend || "auto",
      auditLogWrites: c.auditLogWrites !== false,
      auditLogReads: Boolean(c.auditLogReads),
      powerOverride: c.powerOverride || "auto",
      thermalEcoOn: Number(c.thermalEcoOn || 39),
      thermalEcoOff: Number(c.thermalEcoOff || 36),
      thermalThrottleOn: Number(c.thermalThrottleOn || 43),
      thermalThrottleOff: Number(c.thermalThrottleOff || 39),
      thermalHardCutoffC: Number(c.thermalHardCutoffC || 46),
      telemetryIntervalMs: Number(c.telemetryIntervalMs || 60000),
      gpsIntervalMs: Number(c.gpsIntervalMs || 60000),
      backupIntervalMin: Number(c.backupIntervalMin || 60),
      backupRetentionCount: Number(c.backupRetentionCount || 10),
      backupEncrypt: c.backupEncrypt !== false,
      backupKeyId: c.backupKeyId || "bk_v1",
      telemetry: {
        deviceInfo: tel.deviceInfo !== false,
        battery: tel.battery !== false,
        network: tel.network !== false,
        networkDetails: Boolean(tel.networkDetails),
        gps: Boolean(tel.gps)
      },
      offsiteBackup: {
        enabled: Boolean(ob.enabled),
        endpoint: String(ob.endpoint || ""),
        bucket: String(ob.bucket || ""),
        region: String(ob.region || "auto"),
        prefix: String(ob.prefix || "redrelay-backups/"),
        accessKeyId: String(ob.accessKeyId || ""),
        hasSecret: Boolean(ob.secretAccessKey)
      }
    };
  }

  async applyConfigPatch(rawPatch) {
    const p = (rawPatch && typeof rawPatch === "object") ? rawPatch : {};
    const appliedFields = [];
    let redisConfDirty = false;
    let guardDirty = false;
    let loopDirty = false;
    let restartRequired = false;

    const adminClient = (this.redisMgr && typeof this.redisMgr.getAdminClient === "function")
      ? this.redisMgr.getAdminClient(0)
      : null;

    if (p.redisMaxMemory !== undefined) {
      if (typeof p.redisMaxMemory !== "string") throw Object.assign(new Error("Invalid redisMaxMemory format (e.g. 256mb, 512mb, 1gb)"), { statusCode: 400 });
      const mm = p.redisMaxMemory.trim().toLowerCase();
      if (!/^\d+(mb|gb|m|g|kb|k)$/.test(mm)) throw Object.assign(new Error("Invalid redisMaxMemory format (e.g. 256mb, 512mb, 1gb)"), { statusCode: 400 });
      if (adminClient && typeof adminClient.call === "function") await adminClient.call("CONFIG", "SET", "maxmemory", mm);
      this.cfg.redisMaxMemory = mm;
      redisConfDirty = true;
      appliedFields.push("redisMaxMemory");
    }

    if (p.redisEvictionPolicy !== undefined) {
      if (typeof p.redisEvictionPolicy !== "string") throw Object.assign(new Error("Invalid eviction policy"), { statusCode: 400 });
      const pol = p.redisEvictionPolicy.trim();
      if (!VALID_EVICTION_POLICIES.has(pol)) throw Object.assign(new Error("Invalid eviction policy: " + pol), { statusCode: 400 });
      if (adminClient && typeof adminClient.call === "function") await adminClient.call("CONFIG", "SET", "maxmemory-policy", pol);
      this.cfg.redisEvictionPolicy = pol;
      redisConfDirty = true;
      appliedFields.push("redisEvictionPolicy");
    }

    if (typeof p.aofEnabled === "boolean") {
      if (adminClient && typeof adminClient.call === "function") {
        await adminClient.call("CONFIG", "SET", "appendonly", p.aofEnabled ? "yes" : "no");
      }
      this.cfg.aofEnabled = p.aofEnabled;
      redisConfDirty = true;
      appliedFields.push("aofEnabled");
    }

    if (p.maxPipelineSize !== undefined) {
      const n = strictConfigInt(p.maxPipelineSize, "maxPipelineSize", 10, 500);
      this.cfg.maxPipelineSize = n;
      appliedFields.push("maxPipelineSize");
    }

    if (p.maxResponseBytes !== undefined) {
      const n = strictConfigInt(p.maxResponseBytes, "maxResponseBytes", 262144, 6 * 1024 * 1024);
      this.cfg.maxResponseBytes = n;
      appliedFields.push("maxResponseBytes");
    }

    if (typeof p.redisUseUnixSocket === "boolean" && p.redisUseUnixSocket !== Boolean(this.cfg.redisUseUnixSocket)) {
      this.cfg.redisUseUnixSocket = p.redisUseUnixSocket;
      redisConfDirty = true;
      restartRequired = true;
      appliedFields.push("redisUseUnixSocket");
    }

    if (typeof p.auditLogWrites === "boolean") { this.cfg.auditLogWrites = p.auditLogWrites; appliedFields.push("auditLogWrites"); }
    if (typeof p.auditLogReads === "boolean") { this.cfg.auditLogReads = p.auditLogReads; appliedFields.push("auditLogReads"); }

    if (p.powerOverride !== undefined) {
      if (typeof p.powerOverride !== "string") throw Object.assign(new Error("Invalid powerOverride"), { statusCode: 400 });
      const mode = p.powerOverride.trim();
      if (!VALID_POWER_MODES.has(mode)) throw Object.assign(new Error("Invalid powerOverride: " + mode), { statusCode: 400 });
      this.cfg.powerOverride = mode;
      guardDirty = true;
      appliedFields.push("powerOverride");
    }

    if (p.thermalEcoOn !== undefined) {
      const n = clampedConfigInt(p.thermalEcoOn, "thermalEcoOn", 30, 65);
      this.cfg.thermalEcoOn = n; this.cfg.thermalEcoOff = Math.max(28, n - 3); appliedFields.push("thermalEcoOn"); 
    }
    if (p.thermalThrottleOn !== undefined) {
      const n = clampedConfigInt(p.thermalThrottleOn, "thermalThrottleOn", 32, 75);
      this.cfg.thermalThrottleOn = n; this.cfg.thermalThrottleOff = Math.max(30, n - 4); appliedFields.push("thermalThrottleOn"); 
    }
    if (p.thermalHardCutoffC !== undefined) {
      const n = clampedConfigInt(p.thermalHardCutoffC, "thermalHardCutoffC", 36, 85);
      this.cfg.thermalHardCutoffC = n; guardDirty = true; appliedFields.push("thermalHardCutoffC"); 
    }

    if (p.telemetryIntervalMs !== undefined) {
      const n = strictConfigInt(p.telemetryIntervalMs, "telemetryIntervalMs", 5000, 300000);
      if (n !== Number(this.cfg.telemetryIntervalMs || 60000)) loopDirty = true;
      this.cfg.telemetryIntervalMs = n;
      appliedFields.push("telemetryIntervalMs");
    }

    if (p.gpsIntervalMs !== undefined) {
      const n = strictConfigInt(p.gpsIntervalMs, "gpsIntervalMs", 30000, 3600000);
      this.cfg.gpsIntervalMs = n;
      appliedFields.push("gpsIntervalMs");
    }

    if (p.backupIntervalMin !== undefined) {
      const n = strictConfigInt(p.backupIntervalMin, "backupIntervalMin", 5, 1440);
      this.cfg.backupIntervalMin = n;
      appliedFields.push("backupIntervalMin");
    }
    if (p.backupRetentionCount !== undefined) {
      const n = strictConfigInt(p.backupRetentionCount, "backupRetentionCount", 1, 50);
      this.cfg.backupRetentionCount = n;
      appliedFields.push("backupRetentionCount");
    }
    if (typeof p.backupEncrypt === "boolean") {
      this.cfg.backupEncrypt = p.backupEncrypt;
      appliedFields.push("backupEncrypt");
    }

    if (p.offsiteBackup && typeof p.offsiteBackup === "object") {
      const ob = p.offsiteBackup;
      const prev = (this.cfg.offsiteBackup && typeof this.cfg.offsiteBackup === "object") ? this.cfg.offsiteBackup : {};
      const nextEndpoint = ob.endpoint !== undefined ? String(ob.endpoint || "").trim().slice(0, 260) : String(prev.endpoint || "");
      if (nextEndpoint && !/^https:\/\//i.test(nextEndpoint)) {
        throw Object.assign(new Error("Offsite S3 endpoint must use https://"), { statusCode: 400 });
      }
      const nextSecret = (typeof ob.secretAccessKey === "string" && ob.secretAccessKey.trim())
        ? ob.secretAccessKey.trim().slice(0, 200)
        : (prev.secretAccessKey || "");
      this.cfg.offsiteBackup = {
        enabled: typeof ob.enabled === "boolean" ? ob.enabled : Boolean(prev.enabled),
        endpoint: nextEndpoint,
        bucket: ob.bucket !== undefined ? String(ob.bucket || "").trim().slice(0, 120) : String(prev.bucket || ""),
        region: ob.region !== undefined ? String(ob.region || "auto").trim().slice(0, 48) : String(prev.region || "auto"),
        prefix: ob.prefix !== undefined ? String(ob.prefix || "redrelay-backups/").trim().slice(0, 120) : String(prev.prefix || "redrelay-backups/"),
        accessKeyId: ob.accessKeyId !== undefined ? String(ob.accessKeyId || "").trim().slice(0, 160) : String(prev.accessKeyId || ""),
        secretAccessKey: nextSecret
      };
      appliedFields.push("offsiteBackup");
    }

    saveConfig(this.cfg);
    if (redisConfDirty && this.redisMgr && typeof this.redisMgr.writeRedisConfigFile === "function") {
      try { this.redisMgr.writeRedisConfigFile(); } catch {}
    }
    if (guardDirty) {
      const mode = this.cfg.powerOverride || "auto";
      updateGuardPolicy(mode === "auto" ? "performance" : mode, null, mode, this.cfg.thermalHardCutoffC || 46);
    }
    if (loopDirty && this.connected) {
      this.startLoops();
    }
    writeAudit("[SETTINGS_SYNC] Updated fields: " + (appliedFields.join(", ") || "none"));
    return { updated: true, appliedFields, restartRequired, settings: this.getSafeConfigSnapshot() };
  }

  getStatus() {
    let ep = ""; try { ep = this.getWsEndpoint(); } catch {}
    return { connected: this.connected, hubUrl: this.cfg.hubUrl, wsEndpoint: ep, nodeId: this.cfg.nodeId, ownerUsername: this.cfg.ownerUsername, agentVersion: AGENT_VERSION, activeRequests: this.activeRequests.size, lastHubMsgAt: this.lastHubMsgAt, lastError: this.lastError };
  }
}

module.exports = { HubUplink, parseReconnectDelayMs };
