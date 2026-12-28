"use strict";

const dns = require("dns").promises;
const net = require("net");
const tls = require("tls");
const WebSocket = require("ws");
const { isTermuxEnv } = require("./config");
const { detectPlatform } = require("./platform");
const {
  validatePeerCommand,
  validatePeerPipeline,
  createPeerRateLimiter,
  isWriteOrDelete,
  writeAudit
} = require("./security");

const DIRECT_PEER_PATH = "/redrelay-peer";
const DIRECT_PEER_PORT = 443;
const MAX_PEER_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_PEER_BUFFERED_BYTES = 2 * 1024 * 1024;

// Per-node direct peer caps (PC vs Termux/Android).
const PC_DEFAULT_MAX_PEERS = 8;
const PC_HARD_MAX_PEERS = 16;
const TERMUX_DEFAULT_MAX_PEERS = 4;
const TERMUX_HARD_MAX_PEERS = 8;

// ============================================================================
// STRICT SSRF PROTECTION (ALWAYS ENABLED — NO ENV DISABLE SWITCH)
// ============================================================================
function expandIpv6(ip) {
  let s = String(ip || "").toLowerCase().trim().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const v4tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    if (net.isIP(v4tail[1]) !== 4) return null;
    const o = v4tail[1].split(".").map(Number);
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    s = s.slice(0, s.length - v4tail[1].length) + hi + ":" + lo;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part) => part === "" ? [] : part.split(":").map((g) => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return NaN;
    return parseInt(g, 16);
  });
  let groups;
  if (halves.length === 2) {
    const left = parse(halves[0]);
    const right = parse(halves[1]);
    if (left.length + right.length > 7) return null;
    groups = left.concat(new Array(8 - left.length - right.length).fill(0), right);
  } else {
    groups = parse(s);
    if (groups.length !== 8) return null;
  }
  if (groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function isPrivateIpv4Octets(p) {
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true; // unspecified, RFC1918, loopback
  if (p[0] === 169 && p[1] === 254) return true; // link-local / cloud metadata
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true; // RFC1918
  if (p[0] === 192 && p[1] === 168) return true; // RFC1918
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT 100.64.0.0/10
  if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true; // IETF protocol assignments
  if (p[0] === 192 && p[1] === 0 && p[2] === 2) return true; // TEST-NET-1
  if (p[0] === 192 && p[1] === 88 && p[2] === 99) return true; // deprecated 6to4 relay
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true; // benchmarking
  if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true; // TEST-NET-2
  if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true; // TEST-NET-3
  if (p[0] >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isPrivateOrReservedIp(ipRaw) {
  const ip = String(ipRaw || "").trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4Octets(ip.split(".").map(Number));
  if (kind === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    const embeddedV4 = () => isPrivateIpv4Octets([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]);
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-translated ::ffff:0:a.b.c.d
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[4] === 0xffff && g[5] === 0))) return embeddedV4();
    // IPv4-compatible ::a.b.c.d
    if (g.slice(0, 6).every((x) => x === 0)) return embeddedV4();
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if ((g[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation 2001:db8::/32
    if (g[0] === 0x2001 && g[1] === 0x0002) return true; // benchmarking
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
    if (g[0] === 0x0064 && g[1] === 0xff9b) return embeddedV4(); // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    if (g[0] === 0x2002) return isPrivateIpv4Octets([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]); // 6to4 2002::/16
    return false;
  }
  return true;
}

function isBlockedHostname(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (net.isIP(h)) return true; // Require public DNS hostname (no literal IPs)
  if (!h.includes(".") || h.length > 253) return true;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) return true;
  return false;
}

async function validateDirectAcceptUrl(rawUrl, lookupFn) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw Object.assign(new Error("Missing directAcceptUrl"), { statusCode: 400, code: "SSRF_INVALID_URL" });
  }
  let u;
  try { u = new URL(trimmed); } catch {
    throw Object.assign(new Error("Invalid directAcceptUrl"), { statusCode: 400, code: "SSRF_INVALID_URL" });
  }
  if (u.protocol !== "wss:") {
    throw Object.assign(new Error("Direct peer URL must use wss://"), { statusCode: 400, code: "SSRF_SCHEME_BLOCKED" });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("Direct peer URL cannot contain embedded credentials"), { statusCode: 400, code: "SSRF_CREDS_BLOCKED" });
  }
  if (u.port && u.port !== String(DIRECT_PEER_PORT)) {
    throw Object.assign(new Error("Direct peer URL must use port 443"), { statusCode: 400, code: "SSRF_PORT_BLOCKED" });
  }
  if (u.pathname !== DIRECT_PEER_PATH) {
    throw Object.assign(new Error("Direct peer URL path must be exact " + DIRECT_PEER_PATH), { statusCode: 400, code: "SSRF_PATH_BLOCKED" });
  }
  if (u.search || u.hash) {
    throw Object.assign(new Error("Direct peer URL cannot contain query parameters or fragments"), { statusCode: 400, code: "SSRF_QUERY_BLOCKED" });
  }

  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHostname(hostname)) {
    throw Object.assign(new Error("Direct peer hostname must be a public DNS hostname"), { statusCode: 400, code: "SSRF_HOST_BLOCKED" });
  }

  const doLookup = lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
  let records;
  try { records = await doLookup(hostname); } catch {
    throw Object.assign(new Error("Direct peer hostname could not be resolved"), { statusCode: 400, code: "SSRF_DNS_FAILED" });
  }
  if (!Array.isArray(records) || !records.length) {
    throw Object.assign(new Error("Direct peer hostname returned no DNS records"), { statusCode: 400, code: "SSRF_DNS_EMPTY" });
  }

  const validatedIps = [];
  for (const rec of records) {
    const addr = rec && rec.address ? String(rec.address).trim() : "";
    const family = net.isIP(addr);
    if (!family || isPrivateOrReservedIp(addr)) {
      throw Object.assign(new Error("Direct peer hostname resolves to a blocked private/reserved IP (" + addr + ")"), { statusCode: 403, code: "SSRF_IP_BLOCKED" });
    }
    validatedIps.push({ address: addr, family });
  }

  const pinned = validatedIps[0];
  return {
    url: "wss://" + hostname + DIRECT_PEER_PATH,
    hostname,
    port: DIRECT_PEER_PORT,
    path: DIRECT_PEER_PATH,
    pinnedIp: pinned.address,
    pinnedFamily: pinned.family,
    resolvedIps: validatedIps
  };
}

function createPinnedTlsSocket(target) {
  const tcp = net.connect({
    host: target.pinnedIp,
    port: target.port,
    family: target.pinnedFamily
  });
  tcp.setNoDelay(true);
  const tlsSock = tls.connect({
    socket: tcp,
    servername: target.hostname, // Preserve TLS SNI for certificate validation
    rejectUnauthorized: true
  });
  return tlsSock;
}

function resolveMaxPeers(cfg) {
  let mobile = false;
  try {
    const plat = detectPlatform();
    mobile = Boolean(isTermuxEnv() || (plat && (plat.isTermux || plat.mode === "termux" || plat.mode === "android_app")));
  } catch {
    mobile = Boolean(isTermuxEnv());
  }
  const defaultCap = mobile ? TERMUX_DEFAULT_MAX_PEERS : PC_DEFAULT_MAX_PEERS;
  const hardCap = mobile ? TERMUX_HARD_MAX_PEERS : PC_HARD_MAX_PEERS;
  const requested = cfg && cfg.maxDirectPeers !== undefined ? Number(cfg.maxDirectPeers) : defaultCap;
  if (!Number.isFinite(requested) || requested < 1) return defaultCap;
  return Math.max(1, Math.min(hardCap, Math.floor(requested)));
}

function normalizePeerContext(frame) {
  const g = (frame && frame.grant && typeof frame.grant === "object") ? frame.grant : {};
  const peerSessionId = String(frame.peerSessionId || g.peerSessionId || "").trim();
  if (!peerSessionId) {
    throw Object.assign(new Error("Missing peerSessionId in direct_peer_connect"), { statusCode: 400 });
  }
  const jwt = String(frame.jwt || "").trim();
  if (!jwt || jwt.split(".").length !== 3) {
    throw Object.assign(new Error("Missing or malformed JWT in direct_peer_connect"), { statusCode: 400 });
  }
  const rawDbs = Array.isArray(g.allowedDbs) ? g.allowedDbs : [];
  const allowedDbs = [];
  for (const d of rawDbs) {
    const n = Number(d);
    if (Number.isInteger(n) && n >= 0 && n <= 31 && !allowedDbs.includes(n)) allowedDbs.push(n);
  }
  if (!allowedDbs.length) {
    throw Object.assign(new Error("Grant contains no valid allowedDbs"), { statusCode: 400 });
  }
  const role = g.role === "readonly" ? "readonly" : "readwrite";
  const keyPrefix = typeof g.keyPrefix === "string" ? g.keyPrefix : "";
  const rateLimitPerMin = Math.max(60, Number(g.rateLimitPerMin || 3000));
  const fencingEpoch = Math.max(1, Number(g.fencingEpoch || 1));

  return {
    peerSessionId,
    jwt,
    ownerId: String(g.ownerId || ""),
    tokenId: String(g.tokenId || ""),
    logicalNodeId: String(g.logicalNodeId || ""),
    activeNodeId: String(g.activeNodeId || ""),
    endpointId: String(g.endpointId || frame.endpointId || ""),
    allowedDbs: allowedDbs.sort((a, b) => a - b),
    role,
    keyPrefix,
    rateLimitPerMin,
    fencingEpoch,
    limiter: createPeerRateLimiter(rateLimitPerMin)
  };
}

class DirectPeerManager {
  constructor(cfg, redisMgr, opts) {
    const o = opts || {};
    this.cfg = cfg || {};
    this.redisMgr = redisMgr;
    this.maxPeers = o.maxPeers !== undefined
      ? Math.max(1, Math.min(isTermuxEnv() ? TERMUX_HARD_MAX_PEERS : PC_HARD_MAX_PEERS, Math.floor(Number(o.maxPeers))))
      : resolveMaxPeers(this.cfg);
    this.lookupFn = typeof o.lookupFn === "function" ? o.lookupFn : null;
    this.onPeerEvent = typeof o.onPeerEvent === "function" ? o.onPeerEvent : () => {};
    // Test-only dependency injection hook (never driven by env vars or frames).
    this._wsFactory = typeof o._wsFactory === "function" ? o._wsFactory : null;

    this.peers = new Map(); // peerSessionId -> peerEntry
    this.stats = {
      directOps: 0,
      directReadOps: 0,
      directWriteOps: 0,
      directErrors: 0,
      rejectedAuth: 0,
      rejectedRateLimit: 0,
      bytesIn: 0,
      bytesOut: 0,
      connectionsOpened: 0,
      connectionsFailed: 0
    };
  }

  getActivePeerCount() {
    return this.peers.size;
  }

  _sendPeerFrame(entry, obj) {
    const ws = entry && entry.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (Number(ws.bufferedAmount || 0) > MAX_PEER_BUFFERED_BYTES) return false;
    const str = JSON.stringify(obj);
    const bytes = Buffer.byteLength(str, "utf8");
    entry.bytesOut += bytes;
    this.stats.bytesOut += bytes;
    try {
      ws.send(str);
      return true;
    } catch {
      return false;
    }
  }

  async connectPeer(connectFrame) {
    const ctx = normalizePeerContext(connectFrame);
    const acceptUrl = String(connectFrame.acceptUrl || "").trim();

    if (this.peers.has(ctx.peerSessionId)) {
      this.revokePeer(ctx.peerSessionId, "Replaced by newer direct grant");
    }
    if (this.peers.size >= this.maxPeers) {
      this.stats.connectionsFailed++;
      const err = Object.assign(new Error("Direct peer cap reached (" + this.maxPeers + ")"), { statusCode: 429, code: "DIRECT_PEER_CAP_REACHED" });
      this.onPeerEvent({ type: "direct_peer_status", peerSessionId: ctx.peerSessionId, status: "closed", reason: err.message });
      throw err;
    }

    let ws;
    let targetInfo;
    if (this._wsFactory) {
      ws = await this._wsFactory(acceptUrl, ctx);
      targetInfo = { url: acceptUrl, hostname: "", pinnedIp: "" };
    } else {
      // ALWAYS validate strict SSRF rules (wss://, port 443, public DNS, /redrelay-peer, pin IP + TLS SNI).
      try {
        targetInfo = await validateDirectAcceptUrl(acceptUrl, this.lookupFn);
      } catch (ssrfErr) {
        this.stats.connectionsFailed++;
        this.onPeerEvent({ type: "direct_peer_status", peerSessionId: ctx.peerSessionId, status: "closed", reason: ssrfErr.message });
        throw ssrfErr;
      }

      ws = new WebSocket(targetInfo.url, {
        handshakeTimeout: 3000,
        perMessageDeflate: false,
        followRedirects: false,
        rejectUnauthorized: true,
        maxPayload: MAX_PEER_PAYLOAD_BYTES,
        headers: {
          // JWT strictly in Authorization header — NEVER in URL query parameters!
          Authorization: "Bearer " + ctx.jwt
        },
        createConnection: () => createPinnedTlsSocket(targetInfo)
      });
    }

    const entry = {
      ctx,
      ws,
      acceptUrl: targetInfo.url,
      remoteHost: (() => {
        try { return new URL(targetInfo.url).hostname || targetInfo.hostname || ""; } catch { return targetInfo.hostname || ""; }
      })(),
      appName: String((connectFrame.grant && connectFrame.grant.appName) || connectFrame.appName || (connectFrame.grant && connectFrame.grant.tokenName) || "").trim(),
      connected: false,
      closed: false,
      connectedAt: null,
      connectedAtMs: Date.now(),
      lastActivityAtMs: Date.now(),
      ops: 0,
      errors: 0,
      bytesIn: 0,
      bytesOut: 0
    };
    this.peers.set(ctx.peerSessionId, entry);

    const onOpen = () => {
      if (entry.closed || this.peers.get(ctx.peerSessionId) !== entry) return;
      try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
      entry.connected = true;
      entry.connectedAtMs = Date.now();
      entry.lastActivityAtMs = entry.connectedAtMs;
      entry.connectedAt = new Date(entry.connectedAtMs).toISOString();
      this.stats.connectionsOpened++;
      // Protocol-level authenticated ready ACK so SDK waits before switching traffic.
      this._sendPeerFrame(entry, {
        type: "direct_peer_ready",
        peerSessionId: ctx.peerSessionId,
        allowedDbs: ctx.allowedDbs,
        role: ctx.role,
        keyPrefix: ctx.keyPrefix,
        fencingEpoch: ctx.fencingEpoch,
        ts: Date.now()
      });
      this.onPeerEvent({ type: "direct_peer_status", peerSessionId: ctx.peerSessionId, status: "active" });
      this.onPeerEvent(this.buildSessionsFrame());
      writeAudit("[DIRECT_PEER] Connected session=" + ctx.peerSessionId + " dbs=" + ctx.allowedDbs.join(","));
    };

    if (ws.readyState === WebSocket.OPEN) {
      onOpen();
    } else {
      ws.on("open", onOpen);
    }

    ws.on("message", (raw) => {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
      entry.bytesIn += buf.length;
      entry.lastActivityAtMs = Date.now();
      this.stats.bytesIn += buf.length;
      let msg;
      try { msg = JSON.parse(buf.toString("utf8")); } catch {
        this.stats.directErrors++;
        entry.errors++;
        return this._sendPeerFrame(entry, { id: null, ok: false, code: 400, error: "Invalid JSON" });
      }
      this._handlePeerMessage(entry, msg).catch(() => {});
    });

    ws.on("close", (code, reasonBuf) => {
      if (entry.closed) return;
      entry.closed = true;
      entry.connected = false;
      if (this.peers.get(ctx.peerSessionId) === entry) {
        this.peers.delete(ctx.peerSessionId);
      }
      const reason = reasonBuf ? reasonBuf.toString("utf8") : ("closed " + code);
      this.onPeerEvent({ type: "direct_peer_status", peerSessionId: ctx.peerSessionId, status: "closed", reason });
      this.onPeerEvent(this.buildSessionsFrame());
      writeAudit("[DIRECT_PEER] Closed session=" + ctx.peerSessionId + " (" + reason + ")");
    });

    ws.on("error", (err) => {
      if (!entry.connected) this.stats.connectionsFailed++;
      writeAudit("[DIRECT_PEER] Error session=" + ctx.peerSessionId + " " + ((err && err.message) || "ws error"));
    });

    return entry;
  }

  async _handlePeerMessage(entry, msg) {
    if (!msg || typeof msg !== "object") return;
    const { id, correlationId, type, cmd, pipeline, atomic, db, clientTs } = msg;
    const ctx = entry.ctx;

    if (type === "ping") {
      return this._sendPeerFrame(entry, { id, ok: true, type: "pong", serverTs: Date.now(), clientTs });
    }

    // Never allow admin/control ops on direct peer data pipe.
    if (type === "admin_op" || type === "control") {
      this.stats.directErrors++;
      entry.errors++;
      return this._sendPeerFrame(entry, { id, correlationId, ok: false, code: 403, errCode: "DIRECT_ADMIN_FORBIDDEN", error: "Admin/control ops are forbidden over Direct Mode" });
    }

    const cost = Array.isArray(pipeline) && pipeline.length ? pipeline.length : 1;
    if (!ctx.limiter.allow(cost)) {
      this.stats.directErrors++;
      this.stats.rejectedRateLimit++;
      entry.errors++;
      return this._sendPeerFrame(entry, { id, correlationId, ok: false, code: 429, errCode: "DIRECT_RATE_LIMIT", error: "Peer rate limit exceeded" });
    }

    const sourceTag = "direct_peer:" + ctx.peerSessionId;
    const execOpts = {
      correlationId: correlationId || id,
      deadlineMs: msg.timeoutMs ? (Date.now() + Math.max(200, Math.min(30000, Number(msg.timeoutMs)))) : null,
      atomic: Boolean(atomic),
      epoch: ctx.fencingEpoch,
      requireEpoch: false,
      allowWhenFenced: false
    };

    try {
      if (Array.isArray(pipeline) && pipeline.length) {
        const check = validatePeerPipeline(ctx, db, pipeline, this.cfg.maxPipelineSize || 100);
        if (!check.ok) {
          this.stats.directErrors++;
          entry.errors++;
          return this._sendPeerFrame(entry, { id, correlationId, ok: false, code: check.code, errCode: check.code === 403 ? "DIRECT_FORBIDDEN" : "DIRECT_BAD_REQUEST", error: check.error });
        }
        const out = await this.redisMgr.execPipeline(check.db, pipeline, ctx.role, sourceTag, false, execOpts);
        this.stats.directOps += pipeline.length;
        entry.ops += pipeline.length;
        for (const item of pipeline) {
          if (isWriteOrDelete(String(item[0]).toUpperCase())) this.stats.directWriteOps++;
          else this.stats.directReadOps++;
        }
        return this._sendPeerFrame(entry, {
          id, correlationId, ok: true, db: check.db, transport: "direct",
          results: out.results, succeeded: out.succeeded, failed: out.failed, partialFailure: out.partialFailure,
          ms: out.ms, timings: out.timings
        });
      }

      if (Array.isArray(cmd) && cmd.length) {
        const check = validatePeerCommand(ctx, db, cmd);
        if (!check.ok) {
          this.stats.directErrors++;
          entry.errors++;
          return this._sendPeerFrame(entry, { id, correlationId, ok: false, code: check.code, errCode: check.code === 403 ? "DIRECT_FORBIDDEN" : "DIRECT_BAD_REQUEST", error: check.error });
        }
        const out = await this.redisMgr.execCommand(check.db, cmd, ctx.role, sourceTag, false, execOpts);
        this.stats.directOps++;
        entry.ops++;
        if (isWriteOrDelete(check.cmdUpper)) this.stats.directWriteOps++;
        else this.stats.directReadOps++;
        return this._sendPeerFrame(entry, {
          id, correlationId, ok: true, db: check.db, transport: "direct",
          result: out.result, ms: out.ms, timings: out.timings
        });
      }

      this.stats.directErrors++;
      entry.errors++;
      return this._sendPeerFrame(entry, { id, correlationId, ok: false, code: 400, error: "Send cmd or pipeline array" });
    } catch (err) {
      this.stats.directErrors++;
      entry.errors++;
      return this._sendPeerFrame(entry, {
        id, correlationId, ok: false,
        code: (err && err.statusCode) || 500,
        errCode: (err && err.code) || "DIRECT_EXEC_ERROR",
        error: (err && err.message) || "Direct execution failed"
      });
    }
  }

  listActiveSessions() {
    const out = [];
    for (const entry of this.peers.values()) {
      if (entry.closed) continue;
      out.push({
        sessionId: entry.ctx.peerSessionId,
        appName: entry.appName || entry.remoteHost || entry.ctx.peerSessionId,
        tokenId: entry.ctx.tokenId || "",
        remoteHost: entry.remoteHost || "",
        connectedAt: entry.connectedAtMs || Date.now(),
        lastActivityAt: entry.lastActivityAtMs || entry.connectedAtMs || Date.now(),
        commandsCount: entry.ops || 0,
        allowedDbs: entry.ctx.allowedDbs || [],
        role: entry.ctx.role || "readwrite",
        bytesIn: entry.bytesIn || 0,
        bytesOut: entry.bytesOut || 0
      });
    }
    return out;
  }

  buildSessionsFrame() {
    return {
      type: "direct_peer_sessions",
      nodeId: this.cfg.nodeId || "",
      ts: Date.now(),
      sessions: this.listActiveSessions()
    };
  }

  revokePeer(peerSessionId, reason) {
    const entry = this.peers.get(String(peerSessionId || ""));
    if (!entry) return false;
    entry.closed = true;
    entry.connected = false;
    this.peers.delete(String(peerSessionId));
    try { entry.ws.close(4401, reason || "Revoked by Hub"); } catch {}
    this.onPeerEvent({ type: "direct_peer_status", peerSessionId: entry.ctx.peerSessionId, status: "revoked", reason: reason || "Revoked by Hub" });
    this.onPeerEvent(this.buildSessionsFrame());
    writeAudit("[DIRECT_PEER] Revoked session=" + entry.ctx.peerSessionId + " (" + (reason || "Revoked") + ")");
    return true;
  }

  revokeByTokenId(tokenId, reason) {
    const tid = String(tokenId || "");
    if (!tid) return 0;
    let count = 0;
    for (const [sid, entry] of Array.from(this.peers.entries())) {
      if (entry.ctx && entry.ctx.tokenId === tid) {
        if (this.revokePeer(sid, reason || "Token revoked")) count++;
      }
    }
    return count;
  }

  kickSession(sessionId, reason) {
    return this.revokePeer(sessionId, reason || "Kicked locally");
  }

  revokeAll(reason) {
    let count = 0;
    for (const sid of Array.from(this.peers.keys())) {
      if (this.revokePeer(sid, reason || "Shutdown")) count++;
    }
    return count;
  }

  getAggregatedStats() {
    return {
      activePeers: this.peers.size,
      maxPeers: this.maxPeers,
      directOps: this.stats.directOps,
      directReadOps: this.stats.directReadOps,
      directWriteOps: this.stats.directWriteOps,
      directErrors: this.stats.directErrors,
      rejectedAuth: this.stats.rejectedAuth,
      rejectedRateLimit: this.stats.rejectedRateLimit,
      bytesIn: this.stats.bytesIn,
      bytesOut: this.stats.bytesOut,
      connectionsOpened: this.stats.connectionsOpened,
      connectionsFailed: this.stats.connectionsFailed
    };
  }

  async buildStatsFrame(redisSummaryOverride) {
    let redisSummary = redisSummaryOverride || null;
    if (!redisSummary && this.redisMgr && typeof this.redisMgr.getRedisSummary === "function") {
      try { redisSummary = await this.redisMgr.getRedisSummary(); } catch {}
    }
    const mem = redisSummary && redisSummary.memory ? redisSummary.memory : {};
    const usedMem = Number(redisSummary && redisSummary.usedMemoryBytes !== undefined ? redisSummary.usedMemoryBytes : (mem.usedBytes ?? 0)) || null;
    const maxMem = Number(redisSummary && redisSummary.maxMemoryBytes !== undefined ? redisSummary.maxMemoryBytes : (mem.maxBytes ?? 0)) || null;
    const memPct = (usedMem !== null && maxMem && maxMem > 0)
      ? Number(((usedMem / maxMem) * 100).toFixed(1))
      : (typeof mem.usedPct === "number" ? mem.usedPct : null);
    const cpu = redisSummary && redisSummary.cpu ? redisSummary.cpu : {};
    const cpuSys = typeof (redisSummary && redisSummary.usedCpuSys) === "number"
      ? redisSummary.usedCpuSys
      : (typeof cpu.usedCpuSys === "number" ? cpu.usedCpuSys : null);
    const cpuUser = typeof (redisSummary && redisSummary.usedCpuUser) === "number"
      ? redisSummary.usedCpuUser
      : (typeof cpu.usedCpuUser === "number" ? cpu.usedCpuUser : null);
    return {
      type: "direct_peer_stats",
      nodeId: this.cfg.nodeId || "",
      ts: Date.now(),
      ...this.getAggregatedStats(),
      redisUsedMemoryBytes: usedMem,
      redisMaxMemoryBytes: maxMem,
      redisMemUsedPct: memPct,
      redisCpuSys: cpuSys,
      redisCpuUser: cpuUser,
      cpuUsagePct: typeof cpu.usagePct === "number" ? cpu.usagePct : null
    };
  }
}

module.exports = {
  DirectPeerManager,
  DIRECT_PEER_PATH,
  DIRECT_PEER_PORT,
  PC_DEFAULT_MAX_PEERS,
  PC_HARD_MAX_PEERS,
  TERMUX_DEFAULT_MAX_PEERS,
  TERMUX_HARD_MAX_PEERS,
  expandIpv6,
  isPrivateOrReservedIp,
  isBlockedHostname,
  validateDirectAcceptUrl,
  resolveMaxPeers
};
