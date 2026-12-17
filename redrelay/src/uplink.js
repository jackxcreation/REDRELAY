"use strict";

const WebSocket = require("ws");
const { AGENT_VERSION, initDeviceProfileAsync, saveConfig, validateHubUrl } = require("./config");
const { getAuditRing, clearAuditRing, updateGuardPolicy, writeAudit } = require("./security");
const { collectTelemetry, recordAgentTraffic, persistUsage } = require("./telemetry");

const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024; // Strictly below Hub 8MB maxPayload (prevents WS 1009 uplink crash!)

class HubUplink {
  constructor(cfg, redisMgr, onStateChange) {
    this.cfg = cfg;
    this.redisMgr = redisMgr;
    this.onStateChange = typeof onStateChange === "function" ? onStateChange : () => {};
    this.ws = null; this.connected = false; this.stopping = false;
    this.reconnectDelayMs = 1500; this.openedAtMs = 0; this.reconnectTimer = null; this.heartbeatTimer = null; this.telemetryTimer = null;
    this.missedPongs = 0; this.lastHubMsgAt = null; this.lastError = null;
    this.activeRequests = new Map();
    this.customTelemetryProvider = null;
    this.customProfileProvider = null;
  }

  getWsEndpoint() {
    const cleanHub = validateHubUrl(this.cfg.hubUrl);
    if (this.cfg.wsUrl) {
      try { const h = new URL(cleanHub), w = new URL(this.cfg.wsUrl); if (h.host === w.host) return this.cfg.wsUrl; } catch {}
    }
    return cleanHub.replace(/^http/i, "ws") + "/_agent/uplink";
  }

  start() { this.stopping = false; this.connect(); }

  stop() {
    this.stopping = true;
    clearTimeout(this.reconnectTimer); clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer);
    for (const rec of this.activeRequests.values()) { try { rec.ctrl.abort(); } catch {} }
    this.activeRequests.clear();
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

    ws.on("open", async () => {
      this.connected = true; this.openedAtMs = Date.now(); this.missedPongs = 0;
      this.lastHubMsgAt = new Date().toISOString(); this.lastError = null;
      const profile = this.customProfileProvider
        ? await this.customProfileProvider()
        : ((this.cfg.telemetry && this.cfg.telemetry.deviceInfo === false)
          ? { redacted: true, deviceName: this.cfg.deviceName || "Redacted Node", agentVersion: AGENT_VERSION }
          : await initDeviceProfileAsync(false));
      const fState = this.redisMgr && typeof this.redisMgr.getFencingState === "function" ? this.redisMgr.getFencingState() : { epoch: Number(this.cfg.fencingEpoch || 1), writeFenced: Boolean(this.cfg.writeFenced) };
      this.sendJson({ type: "agent_hello", nodeId: this.cfg.nodeId, deviceId: this.cfg.deviceId, deviceName: this.cfg.deviceName, agentVersion: AGENT_VERSION, runtimeType: this.cfg.runtimeType || profile.platformType || "termux", cloudMeta: this.cfg.cloudMeta || null, profile, fencingEpoch: fState.epoch, writeFenced: fState.writeFenced });
      this.startLoops();
      await this.pushTelemetry(false);
      this.onStateChange(this.getStatus());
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
      clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer);
      for (const rec of this.activeRequests.values()) { try { rec.ctrl.abort(); } catch {} }
      this.activeRequests.clear();
      const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
      this.lastError = "Disconnected (code " + code + (reason ? ": " + reason : "") + ")";
      this.onStateChange(this.getStatus());
      // Reset backoff ONLY if the connection stayed stable for >= 15 seconds
      if (this.openedAtMs && (Date.now() - this.openedAtMs) >= 15000) {
        this.reconnectDelayMs = 1500;
      }
      if (code === 4410 || ((code === 4401 || code === 4403) && /revoked|unlinked/i.test(reason))) {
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
    clearInterval(this.heartbeatTimer); clearInterval(this.telemetryTimer);
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (this.missedPongs >= 2) { try { this.ws.terminate(); } catch {} return; }
      this.missedPongs++;
      try { this.ws.ping(); } catch {}
    }, 8000);

    const interval = Math.max(5000, Number(this.cfg.telemetryIntervalMs || 15000));
    this.telemetryTimer = setInterval(() => { this.pushTelemetry(false).catch(() => {}); }, interval);
  }

  scheduleReconnect() {
    if (this.stopping) return;
    clearTimeout(this.reconnectTimer);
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
    if (msg.type === "reconnect") { const wait = Math.max(500, Math.min(15000, Number(msg.afterMs || 2000))); this.reconnectDelayMs = wait; return; }
    if (msg.type === "hub_ping") return this.sendJson({ type: "hub_pong", pingId: msg.pingId, ts: msg.ts });
    if (msg.type === "ping") return this.sendJson({ type: "pong", reqId, correlationId, ts: Date.now() });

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
    const replyErr = (err) => { if (reqId && !ctrl.signal.aborted) { reqRecord.state = "failed"; this.sendJson({ type: "response", reqId, correlationId, ok: false, code: (err && err.statusCode) || 500, lifecycle: reqRecord.state, error: (err && err.message) || "Agent execution error" }); } };

    try {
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
          return replyOk({ telemetry: this.cfg.telemetry });
        }
        if (msg.op === "power_override") {
          const mode = String((msg.payload && msg.payload.override) || "auto");
          this.cfg.powerOverride = mode; saveConfig(this.cfg);
          if (mode !== "auto") updateGuardPolicy(mode, null, mode, this.cfg.thermalHardCutoffC || 46);
          writeAudit("[POWER_OVERRIDE] mode=" + mode);
          return replyOk({ powerOverride: mode });
        }
        return replyOk(await this.redisMgr.handleAdminOp(msg.op, msg.payload, execOpts));
      }
      if (msg.type === "control") {
        if (msg.action === "set_epoch") {
          const updated = await this.redisMgr.setFencingEpochEnforced(msg.epoch, typeof msg.fenced === "boolean" ? msg.fenced : undefined);
          return replyOk(updated);
        }
        if (msg.action === "restart_redis") { writeAudit("[CONTROL] Restarting local redis-server"); await this.redisMgr.stopServer(); await this.redisMgr.startServer(); return replyOk({ restarted: true }); }
        if (msg.action === "graceful_disconnect") { writeAudit("[CONTROL] Graceful disconnect requested"); replyOk({ disconnecting: true }); setTimeout(() => { if (this.ws) try { this.ws.close(1000, "Requested by dashboard"); } catch {} }, 200); return; }
      }
    } catch (err) { return replyErr(err); }
    finally { if (reqId) this.activeRequests.delete(reqId); }
  }

  getStatus() {
    let ep = ""; try { ep = this.getWsEndpoint(); } catch {}
    return { connected: this.connected, hubUrl: this.cfg.hubUrl, wsEndpoint: ep, nodeId: this.cfg.nodeId, ownerUsername: this.cfg.ownerUsername, agentVersion: AGENT_VERSION, activeRequests: this.activeRequests.size, lastHubMsgAt: this.lastHubMsgAt, lastError: this.lastError };
  }
}

module.exports = { HubUplink };
