"use strict";

const { performance } = require("perf_hooks");
const { WebSocketServer } = require("ws");
const { Node, ApiToken } = require("./models");
const { sha256, hmacTokenHash, getCandidateTokenHashes, safeEqual, randomHex, extractClientIp } = require("./utils/crypto");
const { IdempotencyManager } = require("./utils/idempotency");
const { HubHotCache } = require("./utils/hot-cache");
const { evaluateAlertConditions, raiseOrUpdateAlert, mergeAlertConfig } = require("./alerts");

const MAX_PENDING_PER_NODE = 256;
const FAST_LANE_RESERVE = 32; // Reserved exclusively for small fast commands (GET/SET/PING/DEL)
const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const AUTH_CACHE_TTL_MS = 60000;
const AUTH_REFRESH_AHEAD_MS = 45000;
const MAX_WS_PER_TOKEN = Number(process.env.MAX_WS_PER_TOKEN || 20);
const DEFAULT_TOKEN_RATE_PER_MIN = 3000;
const DEFAULT_TOKEN_BURST = 200;
const MAX_RANGE_ELEMENTS = 1000; // Protects uplink against accidental LRANGE 0 -1 / ZRANGE 0 -1 huge frames

const activeNodes = new Map();
const ownerSseStreams = new Map();
const authCache = new Map();
const wsTicketStore = new Map();
const tokenRateBuckets = new Map();
const gatewayAuthFailByIp = new Map();
const clientSocketsByTokenHash = new Map();
const clientSocketsByNodeId = new Map();
const clientSocketsByConnId = new Map();
const nodeMetricsMap = new Map();
const nodeReconnectHistory = new Map();

const wsIdempotencyMgr = new IdempotencyManager(30000);
const hotCache = new HubHotCache({ maxKeysPerNode: 1000, defaultTtlMs: 15000 });

function calcPercentiles(vals) {
  const clean = vals.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0);
  if (!clean.length) return null;
  clean.sort((a, b) => a - b);
  const pct = (q) => Number((clean[Math.min(clean.length - 1, Math.floor(clean.length * q))] || 0).toFixed(2));
  const avg = Number((clean.reduce((a, x) => a + x, 0) / clean.length).toFixed(2));
  return { count: clean.length, avg, p50: pct(0.50), p95: pct(0.95), p99: pct(0.99), max: clean[clean.length - 1] };
}

function getNodeMetricsBucket(nodeId) {
  let b = nodeMetricsMap.get(nodeId);
  if (!b) {
    b = {
      samples: [], history: [], totalRequests: 0, successCount: 0, errorCount: 0,
      timeoutCount: 0, disconnectedCount: 0, backpressureCount: 0, fastCacheHits: 0,
      lastHistoryPushMs: 0, lastTouchedMs: Date.now()
    };
    nodeMetricsMap.set(nodeId, b);
  }
  b.lastTouchedMs = Date.now();
  return b;
}

function recordNodeMetric(nodeId, { ok, failureKind, opType, hubProcessingMs, hubQueueWaitMs, hubAgentRttMs, redisMs, agentMs, fromCache }) {
  const b = getNodeMetricsBucket(nodeId);
  b.totalRequests++;
  if (ok) {
    b.successCount++;
    if (fromCache) b.fastCacheHits++;
  } else {
    b.errorCount++;
    if (failureKind === "timeout") b.timeoutCount++;
    else if (failureKind === "disconnected") b.disconnectedCount++;
    else if (failureKind === "backpressure") b.backpressureCount++;
  }

  const hasRealRtt = typeof hubAgentRttMs === "number" && Number.isFinite(hubAgentRttMs) && (ok || failureKind === "timeout");
  if (hasRealRtt) {
    b.samples.push({
      ok: Boolean(ok), timedOut: failureKind === "timeout", opType: opType || "OTHER",
      hub_processing_ms: typeof hubProcessingMs === "number" ? hubProcessingMs : null,
      hub_queue_wait_ms: typeof hubQueueWaitMs === "number" ? hubQueueWaitMs : null,
      hub_agent_rtt_ms: hubAgentRttMs,
      redis_ms: (ok && typeof redisMs === "number") ? redisMs : null,
      agent_processing_ms: (ok && typeof agentMs === "number") ? agentMs : null,
      ts: Date.now()
    });
    if (b.samples.length > 500) b.samples.shift();
  }

  const now = Date.now();
  if (now - b.lastHistoryPushMs >= 5000 && b.samples.length) {
    b.lastHistoryPushMs = now;
    const recent = b.samples.slice(-50);
    const rttStats = calcPercentiles(recent.map((x) => x.hub_agent_rtt_ms));
    const redStats = calcPercentiles(recent.filter((x) => x.ok && x.redis_ms !== null).map((x) => x.redis_ms));
    b.history.push({
      ts: new Date(now).toTimeString().slice(0, 8),
      p50Rtt: rttStats ? rttStats.p50 : null, p95Rtt: rttStats ? rttStats.p95 : null,
      p50Redis: redStats ? redStats.p50 : null,
      errRatePct: Number(((b.errorCount / Math.max(1, b.totalRequests)) * 100).toFixed(2))
    });
    if (b.history.length > 60) b.history.shift();
  }
}

function getLatencyStats(nodeId) {
  const b = nodeMetricsMap.get(nodeId);
  const activeRec = activeNodes.get(nodeId);
  const queueDepth = activeRec ? activeRec.pending.size : 0;
  const ewmaRttMs = activeRec && activeRec.ewmaRttMs !== null ? Number(activeRec.ewmaRttMs.toFixed(2)) : null;
  const healthy = Boolean(activeRec && activeRec.healthy && activeRec.ws && activeRec.ws.readyState === 1);

  if (!b || b.totalRequests === 0) {
    return {
      measured: false, healthy, ewmaRttMs, sampleCount: 0, totalRequests: 0, successCount: 0, errorCount: 0,
      timeoutCount: 0, disconnectedCount: 0, backpressureCount: 0, fastCacheHits: 0,
      errorRatePct: 0, timeoutRatePct: 0, queueDepth,
      hub_agent_rtt_ms: null, hub_processing_ms: null, redis_ms: null, agent_processing_ms: null,
      byOp: { GET: null, SET: null }, history: []
    };
  }
  const okSamples = b.samples.filter((x) => x.ok);
  return {
    measured: b.samples.length > 0, healthy, ewmaRttMs, sampleCount: b.samples.length, totalRequests: b.totalRequests,
    successCount: b.successCount, errorCount: b.errorCount, timeoutCount: b.timeoutCount,
    disconnectedCount: b.disconnectedCount, backpressureCount: b.backpressureCount, fastCacheHits: b.fastCacheHits,
    errorRatePct: Number(((b.errorCount / Math.max(1, b.totalRequests)) * 100).toFixed(2)),
    timeoutRatePct: Number(((b.timeoutCount / Math.max(1, b.totalRequests)) * 100).toFixed(2)),
    queueDepth,
    hub_agent_rtt_ms: calcPercentiles(b.samples.map((x) => x.hub_agent_rtt_ms)),
    hub_processing_ms: calcPercentiles(b.samples.map((x) => x.hub_processing_ms)),
    redis_ms: calcPercentiles(okSamples.map((x) => x.redis_ms)),
    agent_processing_ms: calcPercentiles(okSamples.map((x) => x.agent_processing_ms)),
    byOp: {
      GET: calcPercentiles(b.samples.filter((x) => x.opType === "GET").map((x) => x.hub_agent_rtt_ms)),
      SET: calcPercentiles(b.samples.filter((x) => x.opType === "SET").map((x) => x.hub_agent_rtt_ms))
    },
    history: b.history.slice()
  };
}

function resetMetricsForTest(nodeId) { if (nodeId) nodeMetricsMap.delete(nodeId); else nodeMetricsMap.clear(); }

// ============================================================================
// Token Bucket Rate Limiter (Burst-Friendly, Smooth Refill, Auto-Evicted)
// ============================================================================
function checkTokenRateLimit(key, limitPerMin, burstOverride) {
  const ratePerMin = Math.max(60, Number(limitPerMin || DEFAULT_TOKEN_RATE_PER_MIN));
  const refillPerMs = ratePerMin / 60000;
  const capacity = Math.max(DEFAULT_TOKEN_BURST, Number(burstOverride || Math.min(2000, Math.ceil(ratePerMin / 6))));
  const now = Date.now();

  let b = tokenRateBuckets.get(key);
  if (!b) {
    b = { tokens: capacity - 1, lastRefillMs: now };
    tokenRateBuckets.set(key, b);
    return true;
  }

  const elapsed = Math.max(0, now - b.lastRefillMs);
  b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerMs);
  b.lastRefillMs = now;

  if (b.tokens >= 1) {
    b.tokens -= 1;
    return true;
  }
  return false;
}

// Per-IP Gateway Auth Brute-Force Shield (15 failed 401s in 5m -> 429)
function isGatewayIpBlocked(ip) {
  const e = gatewayAuthFailByIp.get(ip);
  if (!e) return false;
  if (Date.now() > e.resetAt) { gatewayAuthFailByIp.delete(ip); return false; }
  return e.count >= 15;
}

function recordGatewayAuthFail(ip) {
  const now = Date.now();
  let e = gatewayAuthFailByIp.get(ip);
  if (!e || now > e.resetAt) { e = { count: 1, resetAt: now + 5 * 60 * 1000 }; gatewayAuthFailByIp.set(ip, e); }
  else e.count++;
}

// ============================================================================
// Multi-Key keyPrefix Authorization + Range Bound Safety
// ============================================================================
const ZERO_KEY_CMDS = new Set(["PING", "ECHO", "DBSIZE", "TIME"]);
const ALL_ARGS_ARE_KEYS = new Set(["MGET", "DEL", "UNLINK", "EXISTS", "TOUCH", "WATCH", "SDIFF", "SINTER", "SUNION"]);
const ALTERNATING_KEY_VALUE_CMDS = new Set(["MSET", "MSETNX"]);
const TWO_KEY_CMDS = new Set(["RENAME", "RENAMENX", "COPY", "SMOVE", "LMOVE", "RPOPLPUSH"]);
const SINGLE_KEY_CMDS = new Set([
  "GET", "SET", "SETEX", "PSETEX", "SETNX", "GETSET", "APPEND", "STRLEN",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PERSIST", "TTL", "PTTL", "TYPE",
  "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN", "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT", "HSCAN",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LRANGE", "LLEN", "LINDEX", "LSET", "LTRIM", "LREM",
  "SADD", "SREM", "SPOP", "SMEMBERS", "SISMEMBER", "SCARD", "SSCAN",
  "ZADD", "ZREM", "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "ZSCAN",
  "PFADD", "XADD", "XDEL"
]);

const MUTATING_CMDS = new Set([
  "SET", "SETEX", "PSETEX", "SETNX", "MSET", "MSETNX", "GETSET", "APPEND",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PERSIST",
  "DEL", "UNLINK", "RENAME", "RENAMENX", "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LSET", "LTRIM", "LREM", "SADD", "SREM", "SPOP", "ZADD", "ZREM", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK"
]);

function extractCommandKeys(cmdArr) {
  if (!Array.isArray(cmdArr) || cmdArr.length < 2) return [];
  const cu = String(cmdArr[0]).toUpperCase();
  if (ALL_ARGS_ARE_KEYS.has(cu)) return cmdArr.slice(1).map(String);
  if (ALTERNATING_KEY_VALUE_CMDS.has(cu)) { const out = []; for (let i = 1; i < cmdArr.length; i += 2) out.push(String(cmdArr[i])); return out; }
  if (TWO_KEY_CMDS.has(cu)) return [String(cmdArr[1]), String(cmdArr[2])];
  if (SINGLE_KEY_CMDS.has(cu)) return [String(cmdArr[1])];
  return [];
}

function checkCommandRangeSafety(cmdArr) {
  if (!Array.isArray(cmdArr) || !cmdArr.length) return { ok: true };
  const cu = String(cmdArr[0]).toUpperCase();
  if ((cu === "LRANGE" || cu === "ZRANGE" || cu === "ZREVRANGE") && cmdArr.length >= 4) {
    const start = Number(cmdArr[2]), stop = Number(cmdArr[3]);
    if (Number.isFinite(start) && Number.isFinite(stop) && stop >= 0 && start >= 0 && (stop - start + 1) > MAX_RANGE_ELEMENTS) {
      return { ok: false, error: cu + " range exceeds max " + MAX_RANGE_ELEMENTS + " elements per call" };
    }
  }
  return { ok: true };
}

function checkScanPrefixScope(cmdArr, prefix) {
  let matchPattern = null;
  for (let i = 2; i < cmdArr.length; i++) {
    if (String(cmdArr[i]).toUpperCase() === "MATCH" && i + 1 < cmdArr.length) { matchPattern = String(cmdArr[i + 1]); break; }
  }
  if (!matchPattern || !matchPattern.startsWith(prefix)) return false;
  return !/[*?\[\]\\]/.test(matchPattern.slice(0, prefix.length));
}

function checkKeyPrefixScope(principal, cmdArr) {
  if (!principal || principal.isAdmin || !principal.keyPrefix) return true;
  if (!Array.isArray(cmdArr) || cmdArr.length === 0) return false;
  const prefix = String(principal.keyPrefix), cu = String(cmdArr[0]).toUpperCase();
  if (ZERO_KEY_CMDS.has(cu)) return true;
  if (cu === "SCAN") return checkScanPrefixScope(cmdArr, prefix);
  if (ALL_ARGS_ARE_KEYS.has(cu)) { if (cmdArr.length < 2) return false; for (let i = 1; i < cmdArr.length; i++) if (!String(cmdArr[i]).startsWith(prefix)) return false; return true; }
  if (ALTERNATING_KEY_VALUE_CMDS.has(cu)) { if (cmdArr.length < 3 || (cmdArr.length - 1) % 2 !== 0) return false; for (let i = 1; i < cmdArr.length; i += 2) if (!String(cmdArr[i]).startsWith(prefix)) return false; return true; }
  if (TWO_KEY_CMDS.has(cu)) return cmdArr.length >= 3 && String(cmdArr[1]).startsWith(prefix) && String(cmdArr[2]).startsWith(prefix);
  if (SINGLE_KEY_CMDS.has(cu)) return cmdArr.length >= 2 && String(cmdArr[1]).startsWith(prefix);
  return false;
}

// ============================================================================
// Client Socket Tracking & Revocation
// ============================================================================
function trackClientSocket(ws, tokenHash, nodeId) {
  if (!clientSocketsByTokenHash.has(tokenHash)) clientSocketsByTokenHash.set(tokenHash, new Set());
  clientSocketsByTokenHash.get(tokenHash).add(ws);
  if (!clientSocketsByNodeId.has(nodeId)) clientSocketsByNodeId.set(nodeId, new Set());
  clientSocketsByNodeId.get(nodeId).add(ws);
  if (ws.tokenMeta && ws.tokenMeta.connId) clientSocketsByConnId.set(ws.tokenMeta.connId, ws);
}

function untrackClientSocket(ws) {
  if (!ws || !ws.tokenMeta) return;
  const { tokenHash, nodeId, connId } = ws.tokenMeta;
  const tSet = clientSocketsByTokenHash.get(tokenHash); if (tSet) { tSet.delete(ws); if (!tSet.size) clientSocketsByTokenHash.delete(tokenHash); }
  const nSet = clientSocketsByNodeId.get(nodeId); if (nSet) { nSet.delete(ws); if (!nSet.size) clientSocketsByNodeId.delete(nodeId); }
  if (connId) clientSocketsByConnId.delete(connId);
}

function listClientConnections(nodeId, ownerId) {
  const set = clientSocketsByNodeId.get(nodeId);
  if (!set || !set.size) return [];
  const out = [];
  for (const ws of set) {
    const m = ws.tokenMeta;
    if (!m || String(m.ownerId) !== String(ownerId)) continue;
    const lat = calcPercentiles(m.recentRtts || []);
    out.push({
      connId: m.connId, app: m.app, sdkVersion: m.sdkVersion || "unknown", nodeId: m.nodeId,
      tokenName: m.name, tokenPrefix: m.tokenPrefix || (m.principal && m.principal.isAdmin ? "MASTER_ADMIN" : ""),
      role: m.role, db: m.db, allowedDbs: m.principal && m.principal.allowedDbs ? m.principal.allowedDbs : "ALL",
      ip: m.ip, connectedAt: m.connectedAt, uptimeSec: Math.floor((Date.now() - m.connectedAtMs) / 1000),
      lastActivityAt: m.lastActivityAt, reqCount: m.reqCount || 0, getCount: m.getCount || 0, setCount: m.setCount || 0,
      errorCount: m.errorCount || 0, errorRatePct: m.reqCount ? Number(((m.errorCount / m.reqCount) * 100).toFixed(2)) : 0,
      p95Ms: lat ? lat.p95 : null, inFlight: m.inFlight || 0
    });
  }
  return out;
}

function disconnectClientConnection(connId, ownerId, reason) {
  const ws = clientSocketsByConnId.get(connId);
  if (!ws || !ws.tokenMeta || String(ws.tokenMeta.ownerId) !== String(ownerId)) return false;
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "session_revoked", reason: reason || "Disconnected by admin" }));
    ws.close(4401, reason || "Disconnected by admin");
  } catch {}
  untrackClientSocket(ws);
  return true;
}

function revokeTokenSessions(tokenHash, reason) {
  if (!tokenHash) return 0;
  authCache.delete(tokenHash);
  for (const [ticket, entry] of wsTicketStore.entries()) {
    if (entry && entry.principal && entry.principal.cacheKey === tokenHash) wsTicketStore.delete(ticket);
  }
  const set = clientSocketsByTokenHash.get(tokenHash);
  if (!set || !set.size) return 0;
  let closed = 0;
  for (const ws of Array.from(set)) {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "session_revoked", reason: reason || "Token revoked" }));
      ws.close(4401, reason || "Token revoked"); closed++;
    } catch {}
    untrackClientSocket(ws);
  }
  return closed;
}

function revokeNodeClientSessions(nodeId, reason) {
  if (!nodeId) return 0;
  invalidateAuthCache();
  hotCache.invalidateNode(nodeId);
  const set = clientSocketsByNodeId.get(nodeId);
  if (!set || !set.size) return 0;
  let closed = 0;
  for (const ws of Array.from(set)) { try { ws.close(4401, reason || "Node unlinked"); closed++; } catch {} untrackClientSocket(ws); }
  return closed;
}

function invalidateAuthCache() { authCache.clear(); }
function issueWsTicket(principal) { const ticket = "rrt_" + randomHex(20); wsTicketStore.set(ticket, { principal, expiresAt: Date.now() + 30000 }); return ticket; }
function consumeWsTicket(ticket) { const e = wsTicketStore.get(ticket); if (!e) return null; wsTicketStore.delete(ticket); return Date.now() > e.expiresAt ? null : e.principal; }

// ============================================================================
// Refresh-Ahead Non-Blocking Auth Cache (Eliminates MongoDB RTT from Hot Path!)
// ============================================================================
async function fetchPrincipalFromDb(candidateHashes) {
  const hashes = Array.isArray(candidateHashes) ? candidateHashes : [candidateHashes];
  const tokDoc = await ApiToken.findOne({ tokenHash: { $in: hashes }, revoked: false }).lean();
  if (tokDoc) {
    ApiToken.updateOne({ _id: tokDoc._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    return {
      isAdmin: false, cacheKey: tokDoc.tokenHash, tokenPrefix: tokDoc.tokenPrefix,
      ownerId: String(tokDoc.ownerId), nodeId: tokDoc.nodeId, name: tokDoc.name, role: tokDoc.role,
      keyPrefix: tokDoc.keyPrefix || "", rateLimitPerMin: tokDoc.rateLimitPerMin || DEFAULT_TOKEN_RATE_PER_MIN,
      allowedDbs: Array.isArray(tokDoc.allowedDbs) ? tokDoc.allowedDbs : [0]
    };
  }
  const nodeDoc = await Node.findOne({ masterPasswordHash: { $in: hashes }, revoked: false }).lean();
  if (nodeDoc) {
    return {
      isAdmin: true, cacheKey: nodeDoc.masterPasswordHash, tokenPrefix: nodeDoc.masterPasswordHint || "MASTER",
      ownerId: String(nodeDoc.ownerId), nodeId: nodeDoc.nodeId, name: "admin", role: "admin",
      keyPrefix: "", rateLimitPerMin: 10000, allowedDbs: null
    };
  }
  return null;
}

async function resolveGatewayBearer(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return null;
  const candidates = getCandidateTokenHashes(clean);
  const now = Date.now();

  for (const h of candidates) {
    const c = authCache.get(h);
    if (c && now < c.expiresAt) {
      // Refresh-ahead asynchronously in background when close to expiry — ZERO latency hit to live request!
      if (!c.refreshing && now >= c.refreshAt) {
        c.refreshing = true;
        fetchPrincipalFromDb([c.principal.cacheKey]).then((fresh) => {
          if (fresh) {
            const entry = { principal: fresh, refreshAt: Date.now() + AUTH_REFRESH_AHEAD_MS, expiresAt: Date.now() + AUTH_CACHE_TTL_MS, refreshing: false };
            for (const ch of candidates) authCache.set(ch, entry);
          } else {
            for (const ch of candidates) authCache.delete(ch);
          }
        }).catch(() => { c.refreshing = false; });
      }
      return c.principal;
    }
  }

  const principal = await fetchPrincipalFromDb(candidates);
  if (!principal) return null;
  const entry = { principal, refreshAt: now + AUTH_REFRESH_AHEAD_MS, expiresAt: now + AUTH_CACHE_TTL_MS, refreshing: false };
  for (const ch of candidates) authCache.set(ch, entry);
  authCache.set(principal.cacheKey, entry);
  return principal;
}

function broadcastToOwner(ownerId, eventName, payload) {
  const set = ownerSseStreams.get(String(ownerId)); if (!set || !set.size) return;
  const frame = "event: " + eventName + "\ndata: " + JSON.stringify(payload) + "\n\n";
  for (const res of set) { try { res.write(frame); } catch { set.delete(res); } }
}

function registerOwnerSse(ownerId, res) {
  const key = String(ownerId);
  if (!ownerSseStreams.has(key)) ownerSseStreams.set(key, new Set());
  ownerSseStreams.get(key).add(res);
  return () => { const s = ownerSseStreams.get(key); if (s) { s.delete(res); if (!s.size) ownerSseStreams.delete(key); } };
}

function getActiveNodeForOwner(nodeId, ownerId) {
  const rec = activeNodes.get(nodeId);
  return (rec && String(rec.ownerId) === String(ownerId) && rec.ws && rec.ws.readyState === 1) ? rec : null;
}

function cleanupNodeRecord(record, reason) {
  if (!record) return;
  hotCache.invalidateNode(record.nodeId);
  for (const [, p] of record.pending.entries()) {
    clearTimeout(p.timer);
    recordNodeMetric(record.nodeId, { ok: false, failureKind: "disconnected", opType: p.opType });
    p.reject(Object.assign(new Error(reason || "Phone node disconnected"), { statusCode: 503 }));
  }
  record.pending.clear();
  if (activeNodes.get(record.nodeId) === record) {
    activeNodes.delete(record.nodeId);
    Node.updateOne({ nodeId: record.nodeId }, { $set: { status: "offline", lastSeenAt: new Date() } }).catch(() => {});
    broadcastToOwner(record.ownerId, "node_status", { nodeId: record.nodeId, status: "offline" });
    if (!record.intentionalDisconnect) {
      raiseOrUpdateAlert(record.ownerId, record.nodeId, { code: "NODE_OFFLINE", severity: "critical", title: "Phone Node Offline", message: "Agent uplink disconnected (" + (reason || "lost") + ")" }, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(record.ownerId, "alert", a));
    }
  }
}

function disconnectNode(nodeId, code, reason) {
  const rec = activeNodes.get(nodeId); if (!rec) return;
  rec.intentionalDisconnect = true;
  try { rec.ws.close(code || 4401, reason || "Revoked"); } catch {}
  cleanupNodeRecord(rec, reason || "Disconnected");
}

function cancelPendingRequestOnNode(nodeId, ownerId, reqId) {
  const rec = getActiveNodeForOwner(nodeId, ownerId); if (!rec) return;
  const p = rec.pending.get(reqId);
  if (p) { clearTimeout(p.timer); rec.pending.delete(reqId); p.reject(Object.assign(new Error("Client disconnected; cancelled"), { statusCode: 499 })); }
  try { if (rec.ws.readyState === 1) rec.ws.send(JSON.stringify({ type: "cancel_req", reqId })); } catch {}
}

function inferOpType(m) {
  if (!m) return "OTHER";
  if (m.type === "redis_cmd" && Array.isArray(m.cmd) && m.cmd.length) {
    const cu = String(m.cmd[0]).toUpperCase();
    return (cu === "GET" || cu === "MGET") ? "GET" : (cu === "SET" || cu === "MSET" || cu === "SETEX") ? "SET" : cu;
  }
  return m.type === "redis_pipeline" ? "PIPELINE" : "ADMIN";
}

function isBulkMessage(m) {
  if (!m) return false;
  if (m.type === "redis_pipeline" && Array.isArray(m.commands) && m.commands.length > 5) return true;
  if (m.type === "admin_op" && (m.op === "db_export" || m.op === "db_import" || m.op === "db_analyze" || m.op === "backup_create")) return true;
  return false;
}

// Execute command with optional consistency="fast" Hub Hot Cache + Priority Lanes + Fail-Fast Circuit Breaker
async function executeCommandWithConsistency(nodeId, ownerId, messageObj, opts) {
  const o = opts || {};
  const consistency = String(o.consistency || "strong").toLowerCase();
  const db = Number(messageObj.db || 0);

  // Fast-path Hub hot cache read (<5ms) when consistency="fast"
  if (consistency === "fast" && messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd)) {
    const cu = String(messageObj.cmd[0]).toUpperCase();
    if (cu === "GET" && messageObj.cmd.length >= 2) {
      const t0 = performance.now();
      const cached = hotCache.get(nodeId, db, messageObj.cmd[1]);
      if (cached.hit) {
        const ms = Number((performance.now() - t0).toFixed(2));
        recordNodeMetric(nodeId, { ok: true, opType: "GET", hubProcessingMs: ms, hubAgentRttMs: ms, redisMs: 0, agentMs: 0, fromCache: true });
        return {
          result: cached.value, cached: true, consistency: "fast", version: cached.version,
          correlationId: messageObj.correlationId || ("cid_" + randomHex(6)), ms,
          timings: { redis_ms: 0, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
        };
      }
    }
  }

  // Forward to phone node
  const out = await sendToNode(nodeId, ownerId, messageObj, o.timeoutMs, o.onReqId);

  // Maintain Hub Hot Cache consistency on reads and mutations
  if (messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd)) {
    const cu = String(messageObj.cmd[0]).toUpperCase();
    if (cu === "GET" && messageObj.cmd.length >= 2) {
      hotCache.set(nodeId, db, messageObj.cmd[1], out.result);
    } else if (cu === "SET" && messageObj.cmd.length >= 3 && out.result === "OK") {
      hotCache.set(nodeId, db, messageObj.cmd[1], String(messageObj.cmd[2]));
    } else if (MUTATING_CMDS.has(cu)) {
      hotCache.invalidateKeys(nodeId, db, extractCommandKeys(messageObj.cmd));
    }
  } else if (messageObj.type === "redis_pipeline" && Array.isArray(messageObj.commands)) {
    for (const c of messageObj.commands) {
      if (Array.isArray(c) && MUTATING_CMDS.has(String(c[0]).toUpperCase())) {
        hotCache.invalidateKeys(nodeId, db, extractCommandKeys(c));
      }
    }
  } else if (messageObj.type === "admin_op" && ["db_flush", "db_import", "key_set", "key_delete", "key_rename", "backup_restore"].includes(messageObj.op)) {
    hotCache.invalidateDb(nodeId, db);
  }

  return out;
}

function sendToNode(nodeId, ownerId, messageObj, timeoutMs, onReqId) {
  const tStartHub = performance.now(), opType = inferOpType(messageObj);
  const correlationId = (messageObj && messageObj.correlationId) || ("cid_" + randomHex(8));
  const bulk = isBulkMessage(messageObj);

  return new Promise((resolve, reject) => {
    const rec = getActiveNodeForOwner(nodeId, ownerId);
    if (!rec) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType });
      return reject(Object.assign(new Error("Phone node is currently offline"), { statusCode: 503 }));
    }
    // Fail-fast circuit breaker (<5ms) when node missed recent 5s heartbeat!
    if (rec.healthy === false) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType });
      return reject(Object.assign(new Error("Phone node uplink unhealthy (fast-fail circuit open)"), { statusCode: 503 }));
    }
    // Priority lane enforcement: bulk requests cannot consume the last FAST_LANE_RESERVE slots!
    const effectiveLimit = bulk ? (MAX_PENDING_PER_NODE - FAST_LANE_RESERVE) : MAX_PENDING_PER_NODE;
    if (rec.pending.size >= effectiveLimit) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "backpressure", opType });
      return reject(Object.assign(new Error(bulk ? "Bulk lane full (fast lane reserved)" : "Node relay queue full"), { statusCode: 429 }));
    }
    if (rec.ws.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "backpressure", opType });
      return reject(Object.assign(new Error("Node uplink backpressure limit reached"), { statusCode: 429 }));
    }

    const reqId = "req_" + randomHex(8);
    if (typeof onReqId === "function") onReqId(reqId);
    const effectiveTimeout = Number(timeoutMs || 5000);
    const tHubSend = performance.now(), hubPreSendMs = Number((tHubSend - tStartHub).toFixed(2));

    const timer = setTimeout(() => {
      rec.pending.delete(reqId);
      const rtt = Number((performance.now() - tHubSend).toFixed(2));
      recordNodeMetric(nodeId, { ok: false, failureKind: "timeout", opType, hubProcessingMs: hubPreSendMs, hubAgentRttMs: rtt });
      try { if (rec.ws.readyState === 1) rec.ws.send(JSON.stringify({ type: "cancel_req", reqId, correlationId })); } catch {}
      reject(Object.assign(new Error("Phone node request timed out (" + effectiveTimeout + "ms)"), { statusCode: 504 }));
    }, effectiveTimeout);

    rec.pending.set(reqId, { resolve, reject, timer, tHubSend, hubPreSendMs, nodeId, opType, correlationId });
    rec.ws.send(JSON.stringify({ ...messageObj, reqId, correlationId, timeoutMs: effectiveTimeout }), (err) => {
      if (err) {
        const p = rec.pending.get(reqId);
        if (p) { clearTimeout(p.timer); rec.pending.delete(reqId); recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType }); reject(Object.assign(new Error("Failed to transmit to phone node"), { statusCode: 502 })); }
      }
    });
  });
}

function isOriginAllowed(req) {
  const allowed = process.env.ALLOWED_ORIGINS;
  if (!req.headers.origin) return true;
  if (!allowed) return process.env.NODE_ENV !== "production";
  return allowed.split(",").map((s) => s.trim()).filter(Boolean).includes(req.headers.origin);
}

// Prometheus text format /metrics
function renderPrometheusMetrics() {
  const lines = [
    "# HELP redrelay_hub_online_nodes Currently connected Android edge nodes",
    "# TYPE redrelay_hub_online_nodes gauge",
    "redrelay_hub_online_nodes " + activeNodes.size,
    "# HELP redrelay_hub_client_connections Currently connected SDK/WS application clients",
    "# TYPE redrelay_hub_client_connections gauge",
    "redrelay_hub_client_connections " + clientSocketsByConnId.size,
    "# HELP redrelay_hub_hotcache_hits_total Total Hub hot cache read hits (fast mode)",
    "# TYPE redrelay_hub_hotcache_hits_total counter",
    "redrelay_hub_hotcache_hits_total " + hotCache.stats.hits,
    "# HELP redrelay_hub_hotcache_misses_total Total Hub hot cache misses",
    "# TYPE redrelay_hub_hotcache_misses_total counter",
    "redrelay_hub_hotcache_misses_total " + hotCache.stats.misses
  ];
  for (const [nodeId, b] of nodeMetricsMap.entries()) {
    const st = getLatencyStats(nodeId);
    const lbl = '{node="' + nodeId.replace(/"/g, "") + '"}';
    lines.push("redrelay_node_requests_total" + lbl + " " + b.totalRequests);
    lines.push("redrelay_node_errors_total" + lbl + " " + b.errorCount);
    lines.push("redrelay_node_timeouts_total" + lbl + " " + b.timeoutCount);
    if (st.ewmaRttMs !== null) lines.push("redrelay_node_ewma_rtt_ms" + lbl + " " + st.ewmaRttMs);
    if (st.hub_agent_rtt_ms) {
      lines.push("redrelay_node_rtt_p50_ms" + lbl + " " + st.hub_agent_rtt_ms.p50);
      lines.push("redrelay_node_rtt_p95_ms" + lbl + " " + st.hub_agent_rtt_ms.p95);
      lines.push("redrelay_node_rtt_p99_ms" + lbl + " " + st.hub_agent_rtt_ms.p99);
    }
  }
  return lines.join("\n") + "\n";
}

let shutdownInProgress = false;
async function gracefulShutdownRelay() {
  shutdownInProgress = true;
  for (const [, ws] of clientSocketsByConnId.entries()) { try { ws.close(1001, "Hub shutting down"); } catch {} }
  for (const [, rec] of activeNodes.entries()) { rec.intentionalDisconnect = true; try { rec.ws.close(1001, "Hub shutting down"); } catch {} cleanupNodeRecord(rec, "Hub shutting down"); }
  for (const [, set] of ownerSseStreams.entries()) { for (const res of set) { try { res.end(); } catch {} } }
  ownerSseStreams.clear();
}

function attachWebSockets(httpServer) {
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 5 * 1024 * 1024, perMessageDeflate: false });

  httpServer.on("upgrade", async (req, socket, head) => {
    if (shutdownInProgress) { socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n"); socket.destroy(); return; }
    let urlObj; try { urlObj = new URL(req.url, "http://127.0.0.1"); } catch { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }

    if (urlObj.pathname === "/_agent/uplink") {
      const nodeId = String(req.headers["x-node-id"] || "").trim(), nodeSecret = String(req.headers["x-node-secret"] || "").trim(), deviceId = String(req.headers["x-device-id"] || "").trim();
      if (!nodeId || !nodeSecret || !deviceId) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
      try {
        const nodeDoc = await Node.findOne({ nodeId }).lean();
        if (!nodeDoc || nodeDoc.revoked || nodeDoc.deviceId !== deviceId || !safeEqual(sha256(nodeSecret), nodeDoc.nodeSecretHash)) {
          agentWss.handleUpgrade(req, socket, head, (ws) => ws.close(4401, "Invalid or revoked node credentials")); return;
        }
        agentWss.handleUpgrade(req, socket, head, (ws) => {
          ws.nodeId = nodeDoc.nodeId; ws.ownerId = String(nodeDoc.ownerId); ws.deviceId = nodeDoc.deviceId;
          ws.alertConfig = mergeAlertConfig(nodeDoc.alertConfig); ws.agentVersion = String(req.headers["x-agent-version"] || "unknown");
          ws.agentIp = extractClientIp(req); agentWss.emit("connection", ws, req);
        });
      } catch { socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n"); socket.destroy(); }
      return;
    }

    const directMatch = urlObj.pathname.match(/^\/db\/(\d+)$/), v1Match = urlObj.pathname.match(/^\/v1\/([a-zA-Z0-9_-]+)\/db\/(\d+)$/);
    if (directMatch || v1Match) {
      const ip = extractClientIp(req);
      if (isGatewayIpBlocked(ip)) { socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n"); socket.destroy(); return; }
      if (!isOriginAllowed(req)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
      const explicitNodeId = v1Match ? v1Match[1] : null, db = Number(v1Match ? v1Match[2] : directMatch[1]);
      if (isNaN(db) || db < 0 || db > 31) { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
      const authHeader = req.headers.authorization || "", ticketParam = String(urlObj.searchParams.get("ticket") || "").trim();
      const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

      try {
        let principal = ticketParam ? consumeWsTicket(ticketParam) : null;
        if (!principal && rawToken) principal = await resolveGatewayBearer(rawToken);
        if (!principal) { recordGatewayAuthFail(ip); socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
        if (explicitNodeId && principal.nodeId !== explicitNodeId) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
        if (!principal.isAdmin && !principal.allowedDbs.includes(db)) { socket.write("HTTP/1.1 403 Forbidden\r\n\r\n"); socket.destroy(); return; }
        const existingSet = clientSocketsByTokenHash.get(principal.cacheKey);
        if (existingSet && existingSet.size >= MAX_WS_PER_TOKEN) { socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n"); socket.destroy(); return; }

        clientWss.handleUpgrade(req, socket, head, (ws) => {
          const nowMs = Date.now();
          ws.tokenMeta = {
            connId: "conn_" + randomHex(6), principal, tokenHash: principal.cacheKey, tokenPrefix: principal.tokenPrefix || "",
            ownerId: principal.ownerId, nodeId: principal.nodeId, name: principal.name, role: principal.role, db,
            app: String(urlObj.searchParams.get("app") || principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "ws",
            sdkVersion: String(urlObj.searchParams.get("sdk") || req.headers["x-redrelay-sdk"] || "custom").slice(0, 24),
            ip, connectedAt: new Date(nowMs).toISOString(), connectedAtMs: nowMs, lastActivityAt: new Date(nowMs).toISOString(),
            reqCount: 0, getCount: 0, setCount: 0, errorCount: 0, recentRtts: [], inFlight: 0, pendingAgentReqIds: new Set()
          };
          trackClientSocket(ws, principal.cacheKey, principal.nodeId);
          clientWss.emit("connection", ws, req);
        });
      } catch { socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n"); socket.destroy(); }
      return;
    }
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy();
  });

  // --- Agent Socket Lifecycle ---
  agentWss.on("connection", async (ws) => {
    const prev = activeNodes.get(ws.nodeId);
    if (prev && prev.ws && prev.ws !== ws) { prev.intentionalDisconnect = true; cleanupNodeRecord(prev, "Replaced by newer uplink"); try { prev.ws.close(1000, "Replaced"); } catch {} }

    const now = Date.now();
    let recTimes = (nodeReconnectHistory.get(ws.nodeId) || []).filter((t) => now - t < 5 * 60 * 1000);
    recTimes.push(now); nodeReconnectHistory.set(ws.nodeId, recTimes);

    const record = {
      ws, nodeId: ws.nodeId, ownerId: ws.ownerId, deviceId: ws.deviceId, agentVersion: ws.agentVersion,
      alertConfig: ws.alertConfig, intentionalDisconnect: false, healthy: true, ewmaRttMs: null,
      pingSentAtMs: null, missedPongs: 0, connectedAt: new Date(now).toISOString(),
      lastHeartbeatAt: new Date(now).toISOString(), lastTelemetry: null, lastRedis: null, lastDbPersistMs: 0, pending: new Map()
    };
    activeNodes.set(ws.nodeId, record);

    await Node.updateOne({ nodeId: ws.nodeId }, { $set: { status: "online", agentVersion: ws.agentVersion, lastSeenAt: new Date() } }).catch(() => {});
    broadcastToOwner(ws.ownerId, "node_status", { nodeId: ws.nodeId, status: "online", agentVersion: ws.agentVersion });

    if (recTimes.length >= 4) {
      raiseOrUpdateAlert(ws.ownerId, ws.nodeId, { code: "RECONNECT_SPIKE", severity: "warn", title: "Reconnection Spike", message: recTimes.length + " uplink reconnects in 5m" }, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(ws.ownerId, "alert", a));
    }

    ws.on("pong", () => { record.missedPongs = 0; record.healthy = true; record.lastHeartbeatAt = new Date().toISOString(); });

    ws.on("message", async (raw) => {
      record.missedPongs = 0; record.healthy = true; record.lastHeartbeatAt = new Date().toISOString();
      let msg; try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }

      if (msg.type === "hub_pong") {
        if (record.pingSentAtMs !== null) {
          const sampleRtt = Math.max(0.1, performance.now() - record.pingSentAtMs);
          record.pingSentAtMs = null;
          record.ewmaRttMs = record.ewmaRttMs === null ? sampleRtt : (0.3 * sampleRtt + 0.7 * record.ewmaRttMs);
        }
        return;
      }
      if (msg.type === "agent_heartbeat") return;

      if (msg.type === "response" && msg.reqId) {
        const p = record.pending.get(msg.reqId); if (!p) return;
        clearTimeout(p.timer); record.pending.delete(msg.reqId);
        const hubAgentRttMs = Number((performance.now() - p.tHubSend).toFixed(2));
        record.ewmaRttMs = record.ewmaRttMs === null ? hubAgentRttMs : (0.2 * hubAgentRttMs + 0.8 * record.ewmaRttMs);

        if (msg.ok) {
          const data = msg.data || {}, t = data.timings || {};
          const rMs = typeof t.redis_ms === "number" ? t.redis_ms : (typeof data.ms === "number" ? data.ms : null);
          const aMs = typeof t.agent_processing_ms === "number" ? t.agent_processing_ms : null;
          const qMs = typeof t.agent_queue_wait_ms === "number" ? t.agent_queue_wait_ms : null;
          recordNodeMetric(ws.nodeId, { ok: true, opType: p.opType, hubProcessingMs: p.hubPreSendMs, hubQueueWaitMs: qMs, hubAgentRttMs, redisMs: rMs, agentMs: aMs });
          p.resolve({ ...data, correlationId: p.correlationId, timings: { redis_ms: rMs, agent_queue_wait_ms: qMs, agent_processing_ms: aMs, hub_processing_ms: p.hubPreSendMs, hub_agent_rtt_ms: hubAgentRttMs } });
        } else {
          const isTimeout = msg.code === 504;
          recordNodeMetric(ws.nodeId, { ok: false, failureKind: isTimeout ? "timeout" : "error", opType: p.opType, hubAgentRttMs: isTimeout ? hubAgentRttMs : null });
          p.reject(Object.assign(new Error(msg.error || "Node error"), { statusCode: msg.code || 500 }));
        }
        return;
      }

      if (msg.type === "agent_hello") {
        if (msg.agentVersion) record.agentVersion = msg.agentVersion;
        if (msg.profile) await Node.updateOne({ nodeId: ws.nodeId }, { $set: { profile: msg.profile, agentVersion: record.agentVersion, lastSeenAt: new Date() } }).catch(() => {});
        return;
      }

      if (msg.type === "telemetry") {
        record.lastTelemetry = msg.hardware || null; record.lastRedis = msg.redis || null;
        const latStats = getLatencyStats(ws.nodeId);
        broadcastToOwner(ws.ownerId, "telemetry", { nodeId: ws.nodeId, hardware: record.lastTelemetry, redis: record.lastRedis, latency: latStats, lastHeartbeatAt: record.lastHeartbeatAt });
        const triggered = evaluateAlertConditions({ telemetry: record.lastTelemetry, redis: record.lastRedis, latency: latStats, pendingQueueDepth: record.pending.size, reconnectsIn5m: (nodeReconnectHistory.get(ws.nodeId) || []).length, alertConfig: record.alertConfig });
        for (const spec of triggered) raiseOrUpdateAlert(ws.ownerId, ws.nodeId, spec, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(ws.ownerId, "alert", a));
        const nowMs = Date.now();
        if (nowMs - record.lastDbPersistMs >= 45000) {
          record.lastDbPersistMs = nowMs;
          Node.updateOne({ nodeId: ws.nodeId }, { $set: { lastTelemetry: record.lastTelemetry, lastRedisSummary: record.lastRedis, lastSeenAt: new Date(), status: "online" } }).catch(() => {});
        }
        return;
      }

      if (msg.type === "audit_event" && msg.line) broadcastToOwner(ws.ownerId, "audit", { nodeId: ws.nodeId, line: msg.line });
    });

    ws.on("close", () => cleanupNodeRecord(record, "Phone node disconnected"));
    ws.on("error", () => {});
  });

  // --- Persistent Client App WebSocket Proxy (ZERO MongoDB RTT in hot path!) ---
  clientWss.on("connection", (ws) => {
    const meta = ws.tokenMeta;
    ws.on("message", async (raw) => {
      let msg; try { msg = JSON.parse(raw.toString("utf8")); } catch { return ws.send(JSON.stringify({ id: null, ok: false, error: "Invalid JSON" })); }
      const { id, correlationId, idempotencyKey, consistency, type, cmd, pipeline, atomic, timeoutMs } = msg || {};
      meta.lastActivityAt = new Date().toISOString();
      if (type === "ping") return ws.send(JSON.stringify({ id, ok: true, type: "pong", serverTs: Date.now() }));

      if (!checkTokenRateLimit(meta.tokenHash, meta.principal.rateLimitPerMin)) { meta.errorCount++; return ws.send(JSON.stringify({ id, correlationId, ok: false, code: 429, error: "Token rate limit exceeded" })); }
      if (meta.inFlight >= 64) { meta.errorCount++; return ws.send(JSON.stringify({ id, correlationId, ok: false, code: 429, error: "Client WS concurrency limit reached" })); }

      meta.inFlight++; meta.reqCount++;
      let trackedReqId = null;
      const trackReq = (rid) => { trackedReqId = rid; meta.pendingAgentReqIds.add(rid); };
      const t0 = performance.now();

      try {
        if (Array.isArray(pipeline) && pipeline.length) {
          for (const item of pipeline) {
            if (!checkKeyPrefixScope(meta.principal, item)) throw Object.assign(new Error("Pipeline violates token keyPrefix policy"), { statusCode: 403 });
            const rng = checkCommandRangeSafety(item); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });
          }
          const runWork = () => executeCommandWithConsistency(meta.nodeId, meta.ownerId, {
            type: "redis_pipeline", correlationId, db: meta.db, commands: pipeline, atomic: Boolean(atomic), role: meta.role, sourceTag: "WS:" + meta.app + "@" + meta.ip
          }, { consistency, timeoutMs: Math.min(30000, Number(timeoutMs || 8000)), onReqId: trackReq });

          const out = idempotencyKey
            ? await wsIdempotencyMgr.run(meta.nodeId + ":" + meta.name + ":wspipe:" + String(idempotencyKey).slice(0, 80), pipeline, runWork)
            : await runWork();

          meta.recentRtts.push(Number((performance.now() - t0).toFixed(2))); if (meta.recentRtts.length > 100) meta.recentRtts.shift();
          if (ws.readyState === 1) ws.send(JSON.stringify({ id, correlationId: out.correlationId, ok: true, results: out.results, succeeded: out.succeeded, failed: out.failed, partialFailure: out.partialFailure, idempotentReplay: out.idempotentReplay, ms: out.ms, timings: out.timings }));
          return;
        }

        if (Array.isArray(cmd) && cmd.length) {
          const cu = String(cmd[0]).toUpperCase();
          if (cu === "GET" || cu === "MGET") meta.getCount++; else if (cu === "SET" || cu === "MSET" || cu === "SETEX") meta.setCount++;
          if (!checkKeyPrefixScope(meta.principal, cmd)) throw Object.assign(new Error("Command violates token keyPrefix policy"), { statusCode: 403 });
          const rng = checkCommandRangeSafety(cmd); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });

          const runWork = () => executeCommandWithConsistency(meta.nodeId, meta.ownerId, {
            type: "redis_cmd", correlationId, db: meta.db, cmd, role: meta.role, sourceTag: "WS:" + meta.app + "@" + meta.ip
          }, { consistency, timeoutMs: Math.min(15000, Number(timeoutMs || 4000)), onReqId: trackReq });

          const out = idempotencyKey
            ? await wsIdempotencyMgr.run(meta.nodeId + ":" + meta.name + ":ws:" + String(idempotencyKey).slice(0, 80), cmd, runWork)
            : await runWork();

          meta.recentRtts.push(Number((performance.now() - t0).toFixed(2))); if (meta.recentRtts.length > 100) meta.recentRtts.shift();
          if (ws.readyState === 1) ws.send(JSON.stringify({ id, correlationId: out.correlationId, ok: true, result: out.result, cached: Boolean(out.cached), idempotentReplay: out.idempotentReplay, ms: out.ms, timings: out.timings }));
          return;
        }
        meta.errorCount++;
        if (ws.readyState === 1) ws.send(JSON.stringify({ id, correlationId, ok: false, error: 'Send {"id":1,"cmd":["GET","key"]}' }));
      } catch (err) {
        meta.errorCount++;
        if (ws.readyState === 1) ws.send(JSON.stringify({ id, correlationId, ok: false, code: err.statusCode || 500, error: err.message }));
      } finally { meta.inFlight--; if (trackedReqId) meta.pendingAgentReqIds.delete(trackedReqId); }
    });

    ws.on("close", () => {
      for (const reqId of Array.from(meta.pendingAgentReqIds)) cancelPendingRequestOnNode(meta.nodeId, meta.ownerId, reqId);
      meta.pendingAgentReqIds.clear(); untrackClientSocket(ws);
    });
    ws.on("error", () => {});
  });

  // 1. Fast 5-second app-level ping -> detects dead phone in ~10s (2 misses) + measures live EWMA RTT!
  setInterval(() => {
    for (const [, rec] of activeNodes.entries()) {
      if (rec.missedPongs >= 2) {
        try { rec.ws.terminate(); } catch {}
        cleanupNodeRecord(rec, "Agent 5s heartbeat timeout (2 misses)");
        continue;
      }
      if (rec.missedPongs >= 1) {
        // Mark unhealthy after 1 missed 5s ping -> enables <5ms fail-fast circuit breaker
        rec.healthy = false;
      }
      rec.missedPongs++;
      rec.pingSentAtMs = performance.now();
      try {
        rec.ws.ping();
        if (rec.ws.readyState === 1) rec.ws.send(JSON.stringify({ type: "hub_ping", pingId: randomHex(4), ts: Date.now() }));
      } catch {}
    }
  }, 5000).unref();

  // 2. Background 60s revalidation for active WS sockets (OFF hot path!) + stale memory eviction
  setInterval(async () => {
    const now = Date.now();
    wsIdempotencyMgr.cleanup();
    for (const [k, v] of wsTicketStore.entries()) if (now > v.expiresAt) wsTicketStore.delete(k);
    for (const [k, v] of authCache.entries()) if (now > v.expiresAt) authCache.delete(k);
    for (const [k, v] of gatewayAuthFailByIp.entries()) if (now > v.resetAt) gatewayAuthFailByIp.delete(k);
    // Evict stale rate buckets (>10m idle) and dead nodeMetricsMap (>1h idle)
    for (const [k, v] of tokenRateBuckets.entries()) if (now - v.lastRefillMs > 600000) tokenRateBuckets.delete(k);
    for (const [nid, b] of nodeMetricsMap.entries()) if (!activeNodes.has(nid) && now - b.lastTouchedMs > 3600000) nodeMetricsMap.delete(nid);

    // Background-revalidate active WS tokens without blocking live frames
    for (const [tokHash, sockSet] of Array.from(clientSocketsByTokenHash.entries())) {
      if (!sockSet || !sockSet.size) continue;
      const fresh = await fetchPrincipalFromDb([tokHash]).catch(() => undefined);
      if (fresh === undefined) continue; // Transient DB issue — don't falsely kick clients
      if (!fresh) {
        revokeTokenSessions(tokHash, "Token revoked (background revalidation)");
        continue;
      }
      for (const ws of Array.from(sockSet)) {
        const m = ws.tokenMeta;
        if (m && (fresh.role !== m.role || (!fresh.isAdmin && !fresh.allowedDbs.includes(m.db)))) {
          try { ws.close(4401, "Token permissions changed"); } catch {}
          untrackClientSocket(ws);
        } else if (m) {
          m.principal = fresh;
        }
      }
    }
  }, 60000).unref();
}

module.exports = {
  activeNodes, hotCache, clientSocketsByTokenHash, clientSocketsByNodeId, trackClientSocket, untrackClientSocket,
  listClientConnections, disconnectClientConnection, revokeTokenSessions, revokeNodeClientSessions,
  resolveGatewayBearer, invalidateAuthCache, checkTokenRateLimit, checkKeyPrefixScope, checkCommandRangeSafety,
  isGatewayIpBlocked, recordGatewayAuthFail, issueWsTicket, consumeWsTicket,
  recordNodeMetric, getLatencyStats, resetMetricsForTest, renderPrometheusMetrics,
  executeCommandWithConsistency, gracefulShutdownRelay, attachWebSockets, sendToNode,
  disconnectNode, getActiveNodeForOwner, registerOwnerSse
};
