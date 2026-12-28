"use strict";

const { performance } = require("perf_hooks");
const { WebSocketServer } = require("ws");
const { Node, ApiToken } = require("./models");
const { sha256, hmacTokenHash, isLegacyTokenHash, getCandidateTokenHashes, safeEqual, randomHex, extractClientIp, assertSafeWebhookUrl, expandIpv6 } = require("./utils/crypto");
const { IdempotencyManager } = require("./utils/idempotency");
const { subscribeSocket, unsubscribeSocket, psubscribeSocket, punsubscribeSocket, cleanupSocketSubscriptions, repointNodeSubscriptions, publishToScope, handlePubSubInfoCommand, getPubSubStats } = require("./pubsub-broker");
const { HubHotCache } = require("./utils/hot-cache");
const { evaluateAlertConditions, raiseOrUpdateAlert, autoResolveClearedAlerts, mergeAlertConfig } = require("./alerts");
const { recordAuditLog, recordErrorLog, syncDatabaseRecord } = require("./db-logger");
const { primaryHubLease } = require("./hub-lease");
const { createDirectPeerService } = require("./direct-peer");
const { createRelayRegistry } = require("./relay-registry");
const { createFederationManager } = require("./federation");
const { resolveOwnerBackupConfig } = require("./user-storage");
const runtimeConfig = require("./runtime-config");

const MAX_PENDING_PER_NODE = 256;
const FAST_LANE_RESERVE = 32;
const MAX_WS_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_BYTES_PER_NODE = 8 * 1024 * 1024;
const MAX_GLOBAL_PENDING_BYTES = 32 * 1024 * 1024;
let globalPendingBytes = 0;
const nodeFailoverRoutes = new Map();
const nodeEpochMap = new Map();
function setAuthoritativeNodeEpoch(nodeId, epoch, writeFenced) {
  if (!nodeId) return;
  const cur = nodeEpochMap.get(nodeId) || { epoch: 1, writeFenced: false };
  const nextEp = Math.max(cur.epoch, Math.max(1, Number(epoch || cur.epoch)));
  const nextFenced = typeof writeFenced === "boolean" ? writeFenced : cur.writeFenced;
  nodeEpochMap.set(nodeId, { epoch: nextEp, writeFenced: nextFenced });
}
function getAuthoritativeNodeEpoch(nodeId) {
  return nodeEpochMap.get(nodeId) || { epoch: 1, writeFenced: false };
}
const relayLifecycleHooks = { onNodeOnline: null, onNodeOffline: null, onNodeTelemetry: null, onRotationImminent: null, onBridgeCommand: null, onGithubNodeOnline: null, onAgentHelloBlockCheck: null };

function mergeDeviceMetaFromMsg(msg, prev) {
  const base = (prev && typeof prev === "object") ? { ...prev } : {};
  if (typeof msg.appVersion === "string" && msg.appVersion.trim()) base.appVersion = msg.appVersion.trim().slice(0, 32);
  if (typeof msg.appVersionCode === "number" && Number.isFinite(msg.appVersionCode)) base.appVersionCode = Math.round(msg.appVersionCode);
  if (typeof msg.deviceModel === "string" && msg.deviceModel.trim()) base.deviceModel = msg.deviceModel.trim().slice(0, 80);
  if (typeof msg.androidApi === "number" && Number.isFinite(msg.androidApi)) base.androidApi = Math.round(msg.androidApi);
  if (typeof msg.ramGb === "number" && Number.isFinite(msg.ramGb)) base.ramGb = Number(msg.ramGb);
  if (typeof msg.cpuCores === "number" && Number.isFinite(msg.cpuCores)) base.cpuCores = Math.round(msg.cpuCores);
  if (typeof msg.capabilityTier === "string" && msg.capabilityTier.trim()) base.capabilityTier = msg.capabilityTier.trim().slice(0, 16);
  if (msg.computedLimits && typeof msg.computedLimits === "object") base.computedLimits = msg.computedLimits;
  for (const k of ["activeLanPeers", "activeWebRtcPeers", "activeRelayTunnels", "batteryPct"]) {
    if (typeof msg[k] === "number" && Number.isFinite(msg[k])) base[k] = msg[k];
  }
  if (typeof msg.isCharging === "boolean") base.isCharging = msg.isCharging;
  if (typeof msg.thermalState === "string" && msg.thermalState.trim()) base.thermalState = msg.thermalState.trim().slice(0, 24);
  return Object.keys(base).length ? base : null;
}
// DB Registry routing: db-registry-orchestrator registers a resolver that
// maps (ownerId, token nodeId, logical DB index) to the node the DB entity
// is currently assigned to. Null result = legacy node routing.
let dbRegistryResolver = null;
function setDbRegistryResolver(fn) { dbRegistryResolver = typeof fn === "function" ? fn : null; }
function getDbRegistryResolver() { return dbRegistryResolver; }
// Revocation bound: cached principals are synchronously revalidated once
// AUTH_REFRESH_AHEAD_MS old (one Mongo lookup per token per window, not per
// request); the TTL is only a DB-error fallback. Explicit revoke paths
// clear the cache immediately regardless.
const AUTH_CACHE_TTL_MS = 30000;
const AUTH_REFRESH_AHEAD_MS = 10000;
function parsePositiveIntEnv(name, defaultVal, minVal = 1, maxVal = 10000, envObj = process.env) {
  const raw = envObj ? envObj[name] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === "") return defaultVal;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new Error("Invalid " + name + "='" + raw + "': must be a finite positive integer (" + minVal + ".." + maxVal + ")");
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < minVal || n > maxVal) throw new Error("Invalid " + name + "='" + raw + "': must be a finite positive integer (" + minVal + ".." + maxVal + ")");
  return n;
}
const MAX_WS_PER_TOKEN = parsePositiveIntEnv("MAX_WS_PER_TOKEN", 20, 1, 10000);
const DEFAULT_TOKEN_RATE_PER_MIN = 3000;
const DEFAULT_TOKEN_BURST = 200;
const MAX_RANGE_ELEMENTS = 1000;
const MAX_MULTI_KEYS = 100;
const MAX_SCAN_COUNT = 500;
const MAX_GATEWAY_PIPELINE_COMMANDS = 500; // agent maxPipelineSize upper bound

const activeNodes = new Map();
const ownerSseStreams = new Map(); // ownerId -> Set<{ res, nodeId }>
const ownerBroadcastListeners = new Set();
let appWsUpgradeHandler = null;
let appWsShutdownHandler = null;
function setAppWsUpgradeHandler(fn) { appWsUpgradeHandler = typeof fn === "function" ? fn : null; }
function setAppWsShutdownHandler(fn) { appWsShutdownHandler = typeof fn === "function" ? fn : null; }
function registerOwnerBroadcastListener(fn) {
  if (typeof fn === "function") ownerBroadcastListeners.add(fn);
  return () => ownerBroadcastListeners.delete(fn);
}
const authCache = new Map();
const wsTicketStore = new Map();
const tokenRateBuckets = new Map();
const gatewayAuthFailByIp = new Map();
const agentAuthThrottleByIp = new Map();
const tokenUsageBuffer = new Map(); // tokenHash -> { count, lastUsedAt }
const clientSocketsByTokenHash = new Map();
const clientSocketsByNodeId = new Map();
const clientSocketsByConnId = new Map();
const tokenHashAliases = new Map(); // legacy sha256 hash <-> upgraded h2 hash
const nodeMetricsMap = new Map();
const nodeReconnectHistory = new Map();

const publicTrafficCounters = {
  totalOps: 0,
  okOps: 0,
  errorOps: 0,
  rateLimit429: 0,
  bytesIn: 0,
  bytesOut: 0,
  payloadCount: 0,
  payloadBytesSum: 0,
  payloadBuckets: { b256: 0, b1k: 0, b4k: 0, b16kPlus: 0 },
  latencySamples: [],
  wsControlFrames: 0,
  rrm1Frames: 0
};

function _bucketPayloadSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return;
  publicTrafficCounters.payloadCount++;
  publicTrafficCounters.payloadBytesSum += n;
  if (n <= 256) publicTrafficCounters.payloadBuckets.b256++;
  else if (n <= 1024) publicTrafficCounters.payloadBuckets.b1k++;
  else if (n <= 4096) publicTrafficCounters.payloadBuckets.b4k++;
  else publicTrafficCounters.payloadBuckets.b16kPlus++;
}

function recordPublicTrafficEvent({ ingressBytes = 0, egressBytes = 0, ops = 0, ok = true, latencyMs = null, rateLimited = false, rrm1 = false, payloadBytes = 0 } = {}) {
  const bIn = Math.max(0, Number(ingressBytes) || 0);
  const bOut = Math.max(0, Number(egressBytes) || 0);
  const opN = Math.max(0, Math.round(Number(ops) || 0));
  if (bIn > 0) publicTrafficCounters.bytesIn += bIn;
  if (bOut > 0) publicTrafficCounters.bytesOut += bOut;
  if (payloadBytes > 0) _bucketPayloadSize(payloadBytes);
  if (opN > 0) {
    publicTrafficCounters.totalOps += opN;
    if (ok) publicTrafficCounters.okOps += opN;
    else publicTrafficCounters.errorOps += opN;
  }
  if (rateLimited) publicTrafficCounters.rateLimit429++;
  if (rrm1) publicTrafficCounters.rrm1Frames += Math.max(1, opN || 1);
  if (typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0) {
    publicTrafficCounters.latencySamples.push(Number(latencyMs.toFixed(2)));
    if (publicTrafficCounters.latencySamples.length > 240) publicTrafficCounters.latencySamples.shift();
  }
}

const wsIdempotencyMgr = new IdempotencyManager(30000);
const hotCache = new HubHotCache({ maxKeysPerNode: 2000, maxTotalBytes: 16 * 1024 * 1024, defaultTtlMs: 30000 });
const directPeerService = createDirectPeerService({
  onHotCacheInvalidateDb: (nodeId, db) => {
    hotCache.invalidateDb(nodeId, db);
  }
});
const relayRegistry = createRelayRegistry({
  sendToNodeControl: (nodeId, frame) => {
    const rec = activeNodes.get(nodeId);
    return rec ? sendAgentControlFrame(rec, frame) : false;
  },
  sendToClientControl: (sessionId, frame) => {
    let delivered = false;
    for (const ws of clientSocketsByConnId.values()) {
      const m = ws && ws.tokenMeta;
      if (m && (m.meshSessionId === sessionId || (m.meshSessionIds && m.meshSessionIds.has(sessionId)))) {
        if (sendWsJsonWithTelemetry(ws, m, frame)) delivered = true;
      }
    }
    return delivered;
  },
  getNodeRecord: (nodeId) => activeNodes.get(nodeId) || null,
  getNodeSecretHash: async (nodeId) => {
    try {
      const d = await Node.findOne({ nodeId }).select("nodeSecretHash").lean();
      return d ? d.nodeSecretHash : null;
    } catch { return null; }
  },
  sendRelayFrame: (ws, frameObj) => sendAgentControlFrame({ ws }, frameObj)
});
const federationManager = createFederationManager({
  relayRegistry,
  onAudit: (ev) => {
    try { recordAuditLog({ category: "SYSTEM", action: ev.action || "federation_event", level: ev.level || "info", actor: ev.actor || "federation", message: JSON.stringify(ev) }); } catch {}
  }
});
relayRegistry.configureHooks({
  onRelayQuarantined: ({ relay, reason }) => {
    if (relay && relay.federated && relay.federatedHubId) {
      federationManager.reportPeerViolation(relay.federatedHubId, reason).catch(() => {});
    }
  }
});
const FAST_CACHEABLE_READS = new Set(["GET", "HGET", "HGETALL", "LRANGE", "LLEN", "SMEMBERS", "SISMEMBER", "SCARD", "EXISTS"]);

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
      samples: [], recentOutcomes: [], waterfalls: [], history: [],
      totalRequests: 0, successCount: 0, errorCount: 0,
      timeoutCount: 0, disconnectedCount: 0, backpressureCount: 0, fastCacheHits: 0,
      lastHistoryPushMs: 0, lastTouchedMs: Date.now()
    };
    nodeMetricsMap.set(nodeId, b);
  }
  b.lastTouchedMs = Date.now();
  return b;
}

function recordNodeMetric(nodeId, { ok, failureKind, opType, hubProcessingMs, hubQueueWaitMs, hubAgentRttMs, redisMs, agentMs, fromCache, correlationId }) {
  const b = getNodeMetricsBucket(nodeId);
  b.totalRequests++;
  publicTrafficCounters.totalOps++;
  if (ok) publicTrafficCounters.okOps++;
  else publicTrafficCounters.errorOps++;
  if (failureKind === "backpressure") publicTrafficCounters.rateLimit429++;
  b.recentOutcomes.push(ok ? 1 : 0);
  if (b.recentOutcomes.length > 50) b.recentOutcomes.shift();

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
    publicTrafficCounters.latencySamples.push(Number(hubAgentRttMs.toFixed(2)));
    if (publicTrafficCounters.latencySamples.length > 240) publicTrafficCounters.latencySamples.shift();
    const sample = {
      ok: Boolean(ok), timedOut: failureKind === "timeout", opType: opType || "OTHER",
      hub_processing_ms: typeof hubProcessingMs === "number" ? hubProcessingMs : null,
      hub_queue_wait_ms: typeof hubQueueWaitMs === "number" ? hubQueueWaitMs : null,
      hub_agent_rtt_ms: hubAgentRttMs,
      redis_ms: (ok && typeof redisMs === "number") ? redisMs : null,
      agent_processing_ms: (ok && typeof agentMs === "number") ? agentMs : null,
      fromCache: Boolean(fromCache),
      correlationId: correlationId || "",
      ts: Date.now()
    };
    b.samples.push(sample);
    if (b.samples.length > 500) b.samples.shift();

    b.waterfalls.unshift(sample);
    if (b.waterfalls.length > 15) b.waterfalls.pop();
  }

  const now = Date.now();
  if (now - b.lastHistoryPushMs >= 5000 && b.samples.length) {
    b.lastHistoryPushMs = now;
    const recent = b.samples.slice(-50);
    const rttStats = calcPercentiles(recent.map((x) => x.hub_agent_rtt_ms));
    const redStats = calcPercentiles(recent.filter((x) => x.ok && x.redis_ms !== null).map((x) => x.redis_ms));
    const winFails = b.recentOutcomes.filter((x) => x === 0).length;
    const winErrPct = Number(((winFails / Math.max(1, b.recentOutcomes.length)) * 100).toFixed(2));
    b.history.push({
      ts: new Date(now).toTimeString().slice(0, 8),
      p50Rtt: rttStats ? rttStats.p50 : null, p95Rtt: rttStats ? rttStats.p95 : null,
      p50Redis: redStats ? redStats.p50 : null,
      errRatePct: winErrPct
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

  const directPeers = directPeerService.getDirectPeerStats(nodeId);
  if (!b || b.totalRequests === 0) {
    return {
      measured: false, healthy, ewmaRttMs, sampleCount: 0, totalRequests: 0, successCount: 0, errorCount: 0,
      timeoutCount: 0, disconnectedCount: 0, backpressureCount: 0, fastCacheHits: 0,
      errorRatePct: 0, windowErrorRatePct: 0, timeoutRatePct: 0, queueDepth,
      hub_agent_rtt_ms: null, hub_processing_ms: null, redis_ms: null, agent_processing_ms: null,
      byOp: { GET: null, SET: null }, waterfalls: [], history: [],
      directPeers
    };
  }
  const okSamples = b.samples.filter((x) => x.ok);
  const winFails = b.recentOutcomes.filter((x) => x === 0).length;
  const windowErrorRatePct = Number(((winFails / Math.max(1, b.recentOutcomes.length)) * 100).toFixed(2));
  return {
    measured: b.samples.length > 0, healthy, ewmaRttMs, sampleCount: b.samples.length, totalRequests: b.totalRequests,
    successCount: b.successCount, errorCount: b.errorCount, timeoutCount: b.timeoutCount,
    disconnectedCount: b.disconnectedCount, backpressureCount: b.backpressureCount, fastCacheHits: b.fastCacheHits,
    errorRatePct: Number(((b.errorCount / Math.max(1, b.totalRequests)) * 100).toFixed(2)),
    windowErrorRatePct,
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
    waterfalls: b.waterfalls.slice(0, 12),
    history: b.history.slice(),
    directPeers
  };
}

function resetMetricsForTest(nodeId) { if (nodeId) nodeMetricsMap.delete(nodeId); else nodeMetricsMap.clear(); }

function clearNodeAlertMetrics(nodeId) {
  const resetOne = (id) => {
    const b = nodeMetricsMap.get(id);
    if (!b) return;
    b.recentOutcomes = [];
    b.samples = [];
  };
  if (nodeId) {
    resetOne(nodeId);
    const route = nodeFailoverRoutes.get(nodeId);
    if (route && route.targetNodeId) resetOne(route.targetNodeId);
  } else {
    for (const id of nodeMetricsMap.keys()) resetOne(id);
  }
}

// cost = number of Redis commands being admitted (a 100-command pipeline
// costs 100, not 1). All-or-nothing: a rejected pipeline consumes nothing.
function checkTokenRateLimit(key, limitPerMin, burstOverride, cost) {
  const ratePerMin = Math.max(60, Number(limitPerMin || DEFAULT_TOKEN_RATE_PER_MIN));
  const refillPerMs = ratePerMin / 60000;
  const capacity = Math.max(DEFAULT_TOKEN_BURST, Number(burstOverride || Math.min(2000, Math.ceil(ratePerMin / 6))));
  const charge = Math.max(1, Math.min(10000, Math.floor(Number(cost) || 1)));
  const now = Date.now();
  let b = tokenRateBuckets.get(key);
  if (!b) {
    if (charge > capacity) { tokenRateBuckets.set(key, { tokens: capacity, lastRefillMs: now }); return false; }
    b = { tokens: capacity - charge, lastRefillMs: now }; tokenRateBuckets.set(key, b); return true;
  }
  const elapsed = Math.max(0, now - b.lastRefillMs);
  b.tokens = Math.min(capacity, b.tokens + elapsed * refillPerMs);
  b.lastRefillMs = now;
  if (b.tokens >= charge) { b.tokens -= charge; return true; }
  return false;
}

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

function isAgentIpThrottled(ip) {
  const now = Date.now();
  let e = agentAuthThrottleByIp.get(ip);
  if (!e || now > e.resetAt) { e = { count: 1, resetAt: now + 60000 }; agentAuthThrottleByIp.set(ip, e); return false; }
  e.count++;
  return e.count > 25;
}

// ============================================================================
// P0-1 & P1 FIXED: Strict Command Argument Validation, Delimiter-Safe keyPrefix & Range Guards
// ============================================================================
const ZERO_KEY_CMDS = new Set(["PING", "ECHO", "DBSIZE", "TIME"]);
const ALL_ARGS_ARE_KEYS = new Set(["MGET", "DEL", "UNLINK", "EXISTS", "TOUCH", "WATCH", "SDIFF", "SINTER", "SUNION"]);
const ALTERNATING_KEY_VALUE_CMDS = new Set(["MSET", "MSETNX"]);
const TWO_KEY_CMDS = new Set(["RENAME", "RENAMENX", "COPY", "SMOVE", "LMOVE", "RPOPLPUSH"]);
const SINGLE_KEY_CMDS = new Set([
  "GET", "GETDEL", "GETEX", "SET", "SETEX", "PSETEX", "SETNX", "GETSET", "SETRANGE", "SETBIT", "APPEND", "STRLEN",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT", "PERSIST", "TTL", "PTTL", "TYPE",
  "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN", "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT", "HSCAN",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LRANGE", "LLEN", "LINDEX", "LSET", "LTRIM", "LREM",
  "SADD", "SREM", "SPOP", "SMEMBERS", "SISMEMBER", "SCARD", "SSCAN",
  "ZADD", "ZREM", "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "ZSCAN",
  "PFADD", "XADD", "XDEL"
]);

const MUTATING_CMDS = new Set([
  "GETDEL", "GETEX", "SET", "SETEX", "PSETEX", "SETNX", "MSET", "MSETNX", "GETSET", "SETRANGE", "APPEND", "COPY",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PERSIST",
  "DEL", "UNLINK", "RENAME", "RENAMENX", "FLUSHDB", "FLUSHALL",
  "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LSET", "LTRIM", "LREM",
  "SADD", "SREM", "SPOP", "ZADD", "ZREM", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK",
  // v9.4 hot-cache invalidation gaps:
  "LMOVE", "SMOVE", "RPOPLPUSH", "PEXPIREAT", "BITOP", "SETBIT", "XADD", "PFADD",
  // Hub-side readonly enforcement + cache invalidation completeness:
  "SORT", "ZUNIONSTORE", "ZINTERSTORE", "ZDIFFSTORE", "PFMERGE", "GEOADD",
  "XTRIM", "XSETID", "SETRANGE", "HSETNX", "ZADD", "SINTERSTORE", "SDIFFSTORE",
  "SUNIONSTORE", "RESTORE", "MIGRATE", "SWAPDB", "MOVE"
]);
function isMutatingCommand(cmdArr) {
  if (!Array.isArray(cmdArr) || !cmdArr.length) return false;
  const cu = String(cmdArr[0] || "").trim().toUpperCase();
  if (cu === "SORT" || cu === "SORT_RO") {
    return cmdArr.some((a) => String(a).toUpperCase() === "STORE");
  }
  return MUTATING_CMDS.has(cu);
}
function isReadonlyForbidden(principal, cmdArr) {
  return Boolean(principal && !principal.isAdmin && principal.role === "readonly" && isMutatingCommand(cmdArr));
}

function areAllArgsPrimitives(cmdArr) {
  if (!Array.isArray(cmdArr) || cmdArr.length === 0) return false;
  for (let i = 0; i < cmdArr.length; i++) {
    const t = typeof cmdArr[i];
    if (t !== "string" && t !== "number") return false;
    if (t === "number" && !Number.isFinite(cmdArr[i])) return false;
  }
  return true;
}

// v10.6 (round 008): shared command-shape gate for ALL gateway entrypoints
// (HTTP single + pipeline, WS cmd + pipeline). areAllArgsPrimitives alone
// accepts [""], ["   ", "k"] and [123] -- a blank/numeric command head must
// never reach keyPrefix/range checks or execution. areAllArgsPrimitives
// itself is unchanged for backward compatibility (v30/v94 contracts).
function isValidRedisCommandArray(cmdArr) {
  return areAllArgsPrimitives(cmdArr)
    && typeof cmdArr[0] === "string"
    && cmdArr[0].trim().length > 0;
}

// ---------------------------------------------------------------------------
// v10.4 gateway parity helpers (REDRELAY_LOOP round 006). Pure + exported so
// HTTP (server.js) and WS (below) share one validation rule set, matching the
// redrelay agent's strict config parsing (round 005).
// ---------------------------------------------------------------------------

// Strict DB index: digits only. Number("1.5")/Number(" ") used to slip past
// isNaN/range checks and reach admin Redis or silently hit DB 0.
function parseStrictDbIndex(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  return n >= 0 && n <= 31 ? n : null;
}

// Timeout clamp that never yields NaN: only finite positive numbers / numeric
// strings count; "abc", "", null, booleans, objects, <= 0 fall back cleanly.
function clampGatewayTimeoutMs(raw, fallbackMs, minMs, maxMs) {
  const lo = Number.isFinite(Number(minMs)) ? Number(minMs) : 500;
  const hi = Number.isFinite(Number(maxMs)) && Number(maxMs) >= lo ? Number(maxMs) : lo;
  let fb = (typeof fallbackMs === "number" || typeof fallbackMs === "string") ? Number(fallbackMs) : NaN;
  if (!Number.isFinite(fb) || fb <= 0) fb = lo;
  fb = Math.max(lo, Math.min(hi, Math.round(fb)));
  let n = NaN;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && raw.trim() !== "") n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) return fb;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

const AGENT_EVICTION_POLICIES = new Set([
  "noeviction", "allkeys-lru", "volatile-lru", "allkeys-lfu", "volatile-lfu", "volatile-ttl", "allkeys-random"
]);
const AGENT_POWER_MODES = new Set(["auto", "performance", "charging_eco", "thermal_throttle"]);

function settingsPatchError(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

// Same type rules as agent parseStrictInt: rejects booleans, empty strings,
// null/arrays/objects, NaN and fractions; range-checked.
function strictSettingsInt(rawValue, fieldName, min, max) {
  let n;
  if (typeof rawValue === "number") n = rawValue;
  else if (typeof rawValue === "string" && /^[+-]?\d+$/.test(rawValue.trim())) n = Number(rawValue.trim());
  else throw settingsPatchError(fieldName + " must be an integer between " + min + " and " + max + ".");
  if (!Number.isInteger(n) || n < min || n > max) {
    throw settingsPatchError(fieldName + " must be an integer between " + min + " and " + max + ".");
  }
  return n;
}

// Thermal thresholds clamp on the agent instead of rejecting; mirror that,
// but still reject boolean/empty/fractional type leaks.
function clampedSettingsInt(rawValue, fieldName, min, max) {
  const n = strictSettingsInt(rawValue, fieldName, -1000000, 1000000);
  return Math.max(min, Math.min(max, n));
}

function strictSettingsBool(rawValue, fieldName) {
  if (typeof rawValue === "boolean") return rawValue;
  if (typeof rawValue === "string" || typeof rawValue === "number") {
    const s = String(rawValue).trim().toLowerCase();
    if (s === "true" || s === "1") return true;
    if (s === "false" || s === "0") return false;
  }
  throw settingsPatchError(fieldName + " must be true or false.");
}

function isPlainSettingsObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Hub-side parity for agent applyConfigPatch: validate/sanitize the known
// settings fields BEFORE the Hub -> Agent round-trip, so invalid patches
// fail fast with HTTP 400. Unknown fields pass through untouched (the agent
// ignores them), preserving existing valid patches.
function validateAgentSettingsPatch(rawPatch) {
  if (!isPlainSettingsObject(rawPatch)) {
    throw settingsPatchError("Settings patch must be a JSON object.");
  }
  const p = Object.assign({}, rawPatch);

  if (p.redisMaxMemory !== undefined) {
    if (typeof p.redisMaxMemory !== "string") throw settingsPatchError("redisMaxMemory must be a string.");
    const mm = p.redisMaxMemory.trim().toLowerCase();
    if (!/^\d+(mb|gb|m|g|kb|k)$/.test(mm)) throw settingsPatchError("redisMaxMemory must match format like 256mb, 384mb, 512mb, 1gb.");
    p.redisMaxMemory = mm;
  }
  if (p.redisEvictionPolicy !== undefined) {
    if (typeof p.redisEvictionPolicy !== "string") throw settingsPatchError("redisEvictionPolicy must be a string.");
    const pol = p.redisEvictionPolicy.trim();
    if (!AGENT_EVICTION_POLICIES.has(pol)) throw settingsPatchError("Invalid eviction policy. Allowed: " + Array.from(AGENT_EVICTION_POLICIES).join(", "));
    p.redisEvictionPolicy = pol;
  }
  if (p.powerOverride !== undefined) {
    if (typeof p.powerOverride !== "string") throw settingsPatchError("powerOverride must be a string.");
    const mode = p.powerOverride.trim();
    if (!AGENT_POWER_MODES.has(mode)) throw settingsPatchError("Invalid powerOverride. Allowed: " + Array.from(AGENT_POWER_MODES).join(", "));
    p.powerOverride = mode;
  }
  if (p.redisBackend !== undefined) {
    if (typeof p.redisBackend !== "string") throw settingsPatchError("redisBackend must be a string.");
    const backend = p.redisBackend.trim().toLowerCase();
    if (!["auto", "native", "docker", "wsl", "external"].includes(backend)) {
      throw settingsPatchError("redisBackend must be auto, native, docker, wsl, or external.");
    }
    p.redisBackend = backend;
  }
  if (p.backupKeyId !== undefined) {
    if (typeof p.backupKeyId !== "string" || !p.backupKeyId.trim()) throw settingsPatchError("backupKeyId must be a non-empty string.");
    p.backupKeyId = p.backupKeyId.trim().slice(0, 64);
  }

  const strictInts = [
    ["maxPipelineSize", 10, 500],
    ["maxResponseBytes", 262144, 6 * 1024 * 1024],
    ["telemetryIntervalMs", 5000, 300000],
    ["gpsIntervalMs", 30000, 3600000],
    ["backupIntervalMin", 5, 1440],
    ["backupRetentionCount", 1, 50]
  ];
  for (const [field, min, max] of strictInts) {
    if (p[field] !== undefined) p[field] = strictSettingsInt(p[field], field, min, max);
  }
  const clampedInts = [
    ["thermalEcoOn", 30, 65],
    ["thermalThrottleOn", 32, 75],
    ["thermalHardCutoffC", 36, 85]
  ];
  for (const [field, min, max] of clampedInts) {
    if (p[field] !== undefined) p[field] = clampedSettingsInt(p[field], field, min, max);
  }
  for (const field of ["aofEnabled", "redisUseUnixSocket", "auditLogWrites", "auditLogReads", "backupEncrypt"]) {
    if (p[field] !== undefined) p[field] = strictSettingsBool(p[field], field);
  }

  if (p.telemetry !== undefined) {
    if (!isPlainSettingsObject(p.telemetry)) throw settingsPatchError("telemetry must be an object.");
    const tel = Object.assign({}, p.telemetry);
    for (const field of ["deviceInfo", "battery", "network", "networkDetails", "gps"]) {
      if (tel[field] !== undefined) tel[field] = strictSettingsBool(tel[field], "telemetry." + field);
    }
    p.telemetry = tel;
  }
  if (p.offsiteBackup !== undefined) {
    if (!isPlainSettingsObject(p.offsiteBackup)) throw settingsPatchError("offsiteBackup must be an object.");
    const ob = Object.assign({}, p.offsiteBackup);
    if (ob.enabled !== undefined) ob.enabled = strictSettingsBool(ob.enabled, "offsiteBackup.enabled");
    for (const field of ["endpoint", "bucket", "region", "prefix", "accessKeyId", "secretAccessKey"]) {
      if (ob[field] !== undefined && typeof ob[field] !== "string") {
        throw settingsPatchError("offsiteBackup." + field + " must be a string.");
      }
    }
    if (typeof ob.endpoint === "string" && ob.endpoint.trim() && !/^https:\/\//i.test(ob.endpoint.trim())) {
      throw settingsPatchError("Offsite S3 endpoint must use https://");
    }
    p.offsiteBackup = ob;
  }
  return p;
}

function keyMatchesPrefixStrict(keyRaw, prefixRaw) {
  if (typeof keyRaw !== "string" && typeof keyRaw !== "number") return false;
  const key = String(keyRaw);
  const prefix = String(prefixRaw || "");
  if (!prefix) return true;
  // If prefix ends with a delimiter (:, _, -, /), standard startsWith is exact
  if (/[:_\-/]$/.test(prefix)) return key.startsWith(prefix);
  // Otherwise require exact match OR a delimiter immediately after prefix (blocks app1 matching app10:x!)
  if (key === prefix) return true;
  if (!key.startsWith(prefix)) return false;
  return /[:_\-/]/.test(key.charAt(prefix.length));
}

function extractCommandKeys(cmdArr) {
  // v10.8 (round 010): same blank/numeric command-head gate as the
  // gateway entrypoints -- internal callers (hot-cache invalidation on
  // executeCommandWithConsistency / WS paths) must return [] for
  // ["", "k"], ["  ", "k"] and [123, "k"] instead of upper-casing a
  // blank/numeric head and treating it as a real command.
  if (!isValidRedisCommandArray(cmdArr) || cmdArr.length < 2) return [];
  const cu = String(cmdArr[0]).toUpperCase();
  if (ALL_ARGS_ARE_KEYS.has(cu)) return cmdArr.slice(1).map(String);
  if (ALTERNATING_KEY_VALUE_CMDS.has(cu)) { const out = []; for (let i = 1; i < cmdArr.length; i += 2) out.push(String(cmdArr[i])); return out; }
  if (TWO_KEY_CMDS.has(cu)) return cmdArr.length >= 3 ? [String(cmdArr[1]), String(cmdArr[2])] : [String(cmdArr[1])];
  if (cu === "BITOP") return cmdArr.slice(2).map(String);
  if (SINGLE_KEY_CMDS.has(cu)) return [String(cmdArr[1])];
  return [];
}

function parseSetTtlMs(cmdArr) {
  if (!Array.isArray(cmdArr)) return null;
  const cu = String(cmdArr[0] || "").toUpperCase();
  if (cu === "SETEX" && cmdArr.length >= 3) { const s = Number(cmdArr[2]); return Number.isFinite(s) && s > 0 ? s * 1000 : null; }
  if (cu === "PSETEX" && cmdArr.length >= 3) { const ms = Number(cmdArr[2]); return Number.isFinite(ms) && ms > 0 ? ms : null; }
  if (cu === "SET" && cmdArr.length >= 5) {
    for (let i = 3; i < cmdArr.length - 1; i++) {
      const opt = String(cmdArr[i]).toUpperCase();
      const val = Number(cmdArr[i + 1]);
      if (!Number.isFinite(val) || val <= 0) continue;
      if (opt === "EX") return val * 1000;
      if (opt === "PX") return val;
      if (opt === "EXAT") return Math.max(100, val * 1000 - Date.now());
      if (opt === "PXAT") return Math.max(100, val - Date.now());
    }
  }
  return null;
}

function checkCommandRangeSafety(cmdArr) {
  // v10.7 (round 009): blank/non-string command head ([""], ["   ", "k"],
  // [123, "k"]) must be rejected here too, not only at gateway entrypoints.
  if (!isValidRedisCommandArray(cmdArr)) {
    return { ok: false, error: "All Redis command arguments must be plain strings or finite numbers (nested arrays/objects blocked)" };
  }
  const cu = String(cmdArr[0]).toUpperCase();
  const GATEWAY_BLOCKED = new Set(["EVAL","EVALSHA","EVAL_RO","EVALSHA_RO","FCALL","FCALL_RO","SCRIPT","FUNCTION","RESTORE","MIGRATE","BLPOP","BRPOP","BRPOPLPUSH","BLMOVE","BZPOPMIN","BZPOPMAX","BLMPOP","BZMPOP","SUBSCRIBE","PSUBSCRIBE","MONITOR","DEBUG","CONFIG","ACL","MODULE","SHUTDOWN","SLAVEOF","REPLICAOF","FLUSHALL","BGSAVE","BGREWRITEAOF","SAVE","KEYS","CLIENT","CLUSTER","SWAPDB","MOVE","AUTH","SELECT","MEMORY","OBJECT","COMMAND","LATENCY","RESET","BITOP","XGROUP","INFO","SLOWLOG"]);
  if (GATEWAY_BLOCKED.has(cu)) {
    return { ok: false, error: "Command '" + cu + "' is blocked on gateway for multi-tenant & stability safety" };
  }
  const touchedKeys = extractCommandKeys(cmdArr);
  for (const tk of touchedKeys) {
    if (tk.startsWith("__rr_bop:") || tk.startsWith("__rr_internal:")) {
      return { ok: false, error: "Key prefix '__rr_bop:' / '__rr_internal:' is reserved for RedRelay internal durability metadata" };
    }
  }
  if (cu === "SORT" || cu === "SORT_RO") {
    for (let i = 2; i < cmdArr.length; i++) {
      if (String(cmdArr[i]).toUpperCase() === "STORE") return { ok: false, error: "SORT ... STORE is blocked on gateway" };
    }
  }

  // 1. Block unbounded & negative-end LRANGE/ZRANGE/ZREVRANGE (e.g. LRANGE k 0 -1)
  if ((cu === "LRANGE" || cu === "ZRANGE" || cu === "ZREVRANGE") && cmdArr.length >= 4) {
    const start = Number(cmdArr[2]), stop = Number(cmdArr[3]);
    if (!Number.isFinite(start) || !Number.isFinite(stop)) {
      return { ok: false, error: cu + " start/stop must be numeric" };
    }
    if ((start >= 0 && stop < 0) || (start < 0 && stop >= 0)) {
      return { ok: false, error: cu + " unbounded negative range (e.g. 0 -1) is blocked; paginate with explicit bounds <= " + MAX_RANGE_ELEMENTS };
    }
    const span = stop - start + 1;
    if (span > MAX_RANGE_ELEMENTS) {
      return { ok: false, error: cu + " range exceeds max " + MAX_RANGE_ELEMENTS + " elements per call" };
    }
  }

  // 2. Cap multi-key fanout commands (MGET/DEL/UNLINK/EXISTS)
  if (ALL_ARGS_ARE_KEYS.has(cu) && (cmdArr.length - 1) > MAX_MULTI_KEYS) {
    return { ok: false, error: cu + " exceeds max " + MAX_MULTI_KEYS + " keys per call" };
  }

  // 3. Cap SCAN/HSCAN/SSCAN/ZSCAN COUNT parameter
  if (cu === "SCAN" || cu === "HSCAN" || cu === "SSCAN" || cu === "ZSCAN") {
    for (let i = 2; i < cmdArr.length - 1; i++) {
      if (String(cmdArr[i]).toUpperCase() === "COUNT") {
        const cnt = Number(cmdArr[i + 1]);
        if (!Number.isFinite(cnt) || cnt < 1 || cnt > MAX_SCAN_COUNT) {
          return { ok: false, error: cu + " COUNT must be between 1 and " + MAX_SCAN_COUNT };
        }
      }
    }
  }

  // 4. Require bounded LIMIT on ZRANGEBYSCORE
  if (cu === "ZRANGEBYSCORE") {
    let limitCount = null;
    for (let i = 4; i < cmdArr.length - 2; i++) {
      if (String(cmdArr[i]).toUpperCase() === "LIMIT") { limitCount = Number(cmdArr[i + 2]); break; }
    }
    if (limitCount === null || !Number.isFinite(limitCount) || limitCount < 0 || limitCount > MAX_RANGE_ELEMENTS) {
      return { ok: false, error: "ZRANGEBYSCORE requires LIMIT offset count (max " + MAX_RANGE_ELEMENTS + ")" };
    }
  }

  return { ok: true };
}

function checkScanPrefixScope(cmdArr, prefix) {
  let matchPattern = null;
  for (let i = 2; i < cmdArr.length; i++) {
    if (String(cmdArr[i]).toUpperCase() === "MATCH" && i + 1 < cmdArr.length) { matchPattern = String(cmdArr[i + 1]); break; }
  }
  if (!matchPattern || !keyMatchesPrefixStrict(matchPattern, prefix)) return false;
  return !/[*?\[\]\\]/.test(matchPattern.slice(0, prefix.length));
}

function checkKeyPrefixScope(principal, cmdArr) {
  // v10.7 (round 009): same blank/non-string head rejection as
  // checkCommandRangeSafety, including for admin/no-prefix principals.
  if (!isValidRedisCommandArray(cmdArr)) return false;
  if (!principal || principal.isAdmin || !principal.keyPrefix) return true;
  const prefix = String(principal.keyPrefix), cu = String(cmdArr[0]).toUpperCase();
  if (ZERO_KEY_CMDS.has(cu)) return true;
  if (cu === "SCAN") return checkScanPrefixScope(cmdArr, prefix);
  if (ALL_ARGS_ARE_KEYS.has(cu)) { if (cmdArr.length < 2) return false; for (let i = 1; i < cmdArr.length; i++) if (!keyMatchesPrefixStrict(cmdArr[i], prefix)) return false; return true; }
  if (ALTERNATING_KEY_VALUE_CMDS.has(cu)) { if (cmdArr.length < 3 || (cmdArr.length - 1) % 2 !== 0) return false; for (let i = 1; i < cmdArr.length; i += 2) if (!keyMatchesPrefixStrict(cmdArr[i], prefix)) return false; return true; }
  if (TWO_KEY_CMDS.has(cu)) return cmdArr.length >= 3 && keyMatchesPrefixStrict(cmdArr[1], prefix) && keyMatchesPrefixStrict(cmdArr[2], prefix);
  if (SINGLE_KEY_CMDS.has(cu)) return cmdArr.length >= 2 && keyMatchesPrefixStrict(cmdArr[1], prefix);
  return false;
}

// ============================================================================
// Client Socket Tracking & Revocation (4401 = fatal revoke, 4408 = reconnectable kick)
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
  cleanupSocketSubscriptions(ws);
}

const nodeIpFirewallRules = new Map(); // nodeId -> { blocklist: [], allowlist: [], strictAllowlist: false }

function setNodeIpFirewall(nodeId, rules) {
  if (!nodeId) return;
  const r = (rules && typeof rules === "object") ? rules : {};
  nodeIpFirewallRules.set(String(nodeId), {
    blocklist: Array.isArray(r.blocklist) ? r.blocklist.slice(0, 50) : [],
    allowlist: Array.isArray(r.allowlist) ? r.allowlist.slice(0, 50) : [],
    strictAllowlist: Boolean(r.strictAllowlist)
  });
}

function getNodeIpFirewall(nodeId) {
  return nodeIpFirewallRules.get(String(nodeId)) || { blocklist: [], allowlist: [], strictAllowlist: false };
}

function evaluateNodeIpFirewall(nodeId, clientIp) {
  const fw = nodeIpFirewallRules.get(String(nodeId));
  if (!fw) return { allowed: true, reason: "open" };
  if (fw.blocklist.length && isIpAllowedForToken(clientIp, fw.blocklist)) {
    return { allowed: false, reason: "IP matched node blocklist" };
  }
  if (fw.strictAllowlist && fw.allowlist.length && !isIpAllowedForToken(clientIp, fw.allowlist)) {
    return { allowed: false, reason: "IP not in strict node allowlist" };
  }
  return { allowed: true, reason: fw.allowlist.length && isIpAllowedForToken(clientIp, fw.allowlist) ? "allowlisted" : "open" };
}

function classifyClientIp(rawIp) {
  const ip = normalizeIpStr(rawIp);
  if (!ip) return "unknown";
  if (ip === "127.0.0.1" || ip === "::1") return "loopback";
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd)/.test(ip)) return "private";
  return "public";
}

function listClientConnections(nodeId, ownerId) {
  const effTarget = resolveEffectiveNodeId(nodeId, ownerId);
  const targetNodeIds = new Set([nodeId, effTarget]);
  for (const [logicalId, route] of nodeFailoverRoutes.entries()) {
    if (!route || (ownerId && String(route.ownerId) !== String(ownerId))) continue;
    const resolved = resolveEffectiveNodeId(logicalId, ownerId);
    if (route.targetNodeId === nodeId || resolved === nodeId || resolved === effTarget) {
      targetNodeIds.add(logicalId);
    }
  }
  const out = [];
  const seenConnIds = new Set();
  for (const nid of targetNodeIds) {
    // Merge Direct Peer sessions reported by the Edge Node (strictly owner-scoped).
    const directList = directPeerService.listDirectSessionsForNode(nid, ownerId);
    for (const ds of directList) {
      if (seenConnIds.has(ds.connId)) continue;
      seenConnIds.add(ds.connId);
      out.push(ds);
    }
    const set = clientSocketsByNodeId.get(nid);
    if (!set || !set.size) continue;
    for (const ws of set) {
      const m = ws.tokenMeta;
      if (!m || String(m.ownerId) !== String(ownerId)) continue;
      if (seenConnIds.has(m.connId)) continue;
      seenConnIds.add(m.connId);
      const lat = calcPercentiles(m.recentRtts || []);
      out.push({
        connId: m.connId,
        transport: "hub",
        app: nid !== nodeId ? (m.app + " (routed)") : m.app,
        sdkVersion: m.sdkVersion || "unknown",
        nodeId: m.nodeId,
        routedViaFailover: nid !== nodeId,
        tokenName: m.name, tokenPrefix: m.tokenPrefix || (m.principal && m.principal.isAdmin ? "MASTER_ADMIN" : ""),
        role: m.role, db: m.db, allowedDbs: m.principal && m.principal.allowedDbs ? m.principal.allowedDbs : "ALL",
        ip: m.ip, connectedAt: m.connectedAt, uptimeSec: Math.floor((Date.now() - m.connectedAtMs) / 1000),
        lastActivityAt: m.lastActivityAt, reqCount: m.reqCount || 0, getCount: m.getCount || 0, setCount: m.setCount || 0,
        errorCount: m.errorCount || 0, errorRatePct: m.reqCount ? Number(((m.errorCount / m.reqCount) * 100).toFixed(2)) : 0,
        p50Ms: lat ? lat.p50 : null,
        p95Ms: lat ? lat.p95 : null,
        inFlight: m.inFlight || 0,
        ipClass: classifyClientIp(m.ip),
        wsPingMs: m.lastWsPingMs != null ? m.lastWsPingMs : null,
        avgWsPingMs: (Array.isArray(m.pingHistory) && m.pingHistory.length)
          ? Number((m.pingHistory.reduce((a, x) => a + x.ms, 0) / m.pingHistory.length).toFixed(1))
          : null,
        pingCount: m.pingCount || 0,
        lastPingAt: m.lastPingAt || null,
        pingHistory: Array.isArray(m.pingHistory) ? m.pingHistory.slice(0, 12) : [],
        bytesIn: m.bytesIn || 0,
        bytesOut: m.bytesOut || 0,
        lastCmd: m.lastCmd || ""
      });
    }
  }
  return out;
}

// v10.6 (round 008): single sender for every server -> client WS JSON frame
// (clientWss replies via sendClientFrame, plus server-initiated
// session_disconnected / session_revoked / hub_notice frames). This is the
// ONLY place meta.bytesOut is written, and only for a frame actually sent
// on an open socket (readyState === 1), so telemetry never counts a frame
// a closing socket never received. Payload may be an object or a
// pre-stringified JSON string (broadcast). Returns true iff sent.
// Note: pingClientConnection uses a WS protocol ping (ws.ping), not a JSON
// frame, so it is tracked via meta.pingCount/lastWsPingMs, not bytesOut.
function sendWsJsonWithTelemetry(ws, meta, payload) {
  if (!ws || ws.readyState !== 1) return false;
  // Client outbound backpressure guard: prevent slow clients from OOMing the Hub.
  const buffered = Number(ws.bufferedAmount || 0);
  if (buffered > MAX_WS_BUFFERED_BYTES) {
    if (meta && typeof meta === "object") {
      meta.backpressureDrops = (meta.backpressureDrops || 0) + 1;
    }
    if (buffered > MAX_WS_BUFFERED_BYTES * 4 && typeof ws.close === "function") {
      try { ws.close(1013, "Client outbound backpressure exceeded"); } catch {}
    }
    return false;
  }
  const respStr = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (meta && typeof meta === "object") {
    meta.bytesOut = (meta.bytesOut || 0) + Buffer.byteLength(respStr, "utf8");
  }
  const outBytes = Buffer.byteLength(respStr, "utf8");
  publicTrafficCounters.bytesOut += outBytes;
  _bucketPayloadSize(outBytes);
  ws.send(respStr);
  return true;
}

// v10.7 (round 009): single sender for hub -> agent control frames
// (cancel_req, reconnect). Accepts the node record or a bare ws. Sends
// only on an open socket (readyState === 1), never throws on a
// synchronous send/serialize error, and counts frames/bytes on the
// record (controlFramesSent/controlBytesOut) only after a successful
// send. The main sendToNode request frame keeps its own async
// callback error handling and does not go through here.
// Returns true iff the frame was sent.
function sendAgentControlFrame(recordOrWs, payload) {
  const record = (recordOrWs && typeof recordOrWs === "object" && recordOrWs.ws)
    ? recordOrWs : null;
  const ws = record ? record.ws : recordOrWs;
  if (!ws || ws.readyState !== 1 || typeof ws.send !== "function") return false;
  let frame;
  try {
    frame = typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return false;
  }
  if (typeof frame !== "string" || !frame) return false;
  try {
    ws.send(frame);
  } catch {
    return false;
  }
  const frameBytes = Buffer.byteLength(frame, "utf8");
  publicTrafficCounters.bytesOut += frameBytes;
  publicTrafficCounters.wsControlFrames++;
  if (record) {
    record.controlFramesSent = (record.controlFramesSent || 0) + 1;
    record.controlBytesOut = (record.controlBytesOut || 0) + frameBytes;
  }
  return true;
}

function disconnectClientConnection(connId, ownerId, reason) {
  const ws = clientSocketsByConnId.get(connId);
  if (ws && ws.tokenMeta && String(ws.tokenMeta.ownerId) === String(ownerId)) {
    try {
      // 4408 = non-fatal admin disconnect (SDK can reconnect cleanly instead of permanent silent outage)
      sendWsJsonWithTelemetry(ws, ws.tokenMeta, { type: "session_disconnected", reason: reason || "Disconnected by admin" });
      ws.close(4408, reason || "Disconnected by admin");
    } catch {}
    untrackClientSocket(ws);
    return true;
  }
  // Check if connId refers to an active/reported Direct Peer session owned by this user.
  const msgReason = reason || "Disconnected by admin";
  // Also check if connId is an active Zero-Trust Mesh session or routeId owned by this user.
  for (const rt of Array.from(relayRegistry._routesById.values())) {
    if (String(rt.ownerId) === String(ownerId) && (rt.routeId === String(connId || "") || rt.sessionId === String(connId || ""))) {
      relayRegistry.revokeRoute(rt.routeId, msgReason);
      return true;
    }
  }
  const tracked = directPeerService._sessionsById.get(String(connId || ""));
  if (tracked && String(tracked.ownerId) === String(ownerId)) {
    const rev = directPeerService.revokeSession(tracked.peerSessionId, msgReason);
    directPeerService.removeReportedSession(tracked.activeNodeId, tracked.peerSessionId);
    if (rev) {
      const rec = activeNodes.get(rev.session.activeNodeId);
      if (rec) sendAgentControlFrame(rec, rev.revokeFrame);
    }
    return true;
  }
  const reported = directPeerService.findReportedSessionById(connId, ownerId);
  if (reported) {
    directPeerService.removeReportedSession(reported.nodeId, connId);
    const rec = activeNodes.get(reported.nodeId);
    if (rec) {
      sendAgentControlFrame(rec, {
        type: "direct_peer_revoke",
        peerSessionId: String(connId),
        sessionId: String(connId),
        reason: msgReason
      });
    }
    return true;
  }
  return false;
}

function disconnectMatchingClientConnections(nodeId, ownerId, filterFn, reason) {
  const set = clientSocketsByNodeId.get(nodeId);
  if (!set || !set.size) return 0;
  let closed = 0;
  for (const ws of Array.from(set)) {
    const m = ws.tokenMeta;
    if (!m || String(m.ownerId) !== String(ownerId)) continue;
    if (typeof filterFn === "function" && !filterFn(m)) continue;
    try {
      sendWsJsonWithTelemetry(ws, m, { type: "session_disconnected", reason: reason || "Disconnected by firewall/admin" });
      ws.close(4408, reason || "Disconnected by admin");
      closed++;
    } catch {}
    untrackClientSocket(ws);
  }
  return closed;
}

function pingClientConnection(connId, ownerId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = clientSocketsByConnId.get(connId);
    if (!ws || !ws.tokenMeta || String(ws.tokenMeta.ownerId) !== String(ownerId)) {
      return reject(Object.assign(new Error("Connected app session not found"), { statusCode: 404 }));
    }
    if (ws.readyState !== 1) {
      return reject(Object.assign(new Error("Client WebSocket is not open"), { statusCode: 409 }));
    }
    const meta = ws.tokenMeta;
    const t0 = performance.now();
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { ws.removeListener("pong", onPong); } catch {}
      reject(Object.assign(new Error("Client WS pong timeout"), { statusCode: 504 }));
    }, Math.max(500, Math.min(5000, Number(timeoutMs || 3000))));

    const onPong = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const ms = Number((performance.now() - t0).toFixed(2));
      const ts = new Date().toISOString();
      meta.lastWsPingMs = ms;
      meta.lastPingAt = ts;
      meta.pingCount = (meta.pingCount || 0) + 1;
      if (!Array.isArray(meta.pingHistory)) meta.pingHistory = [];
      meta.pingHistory.unshift({ ts, ms });
      if (meta.pingHistory.length > 16) meta.pingHistory.length = 16;
      resolve({ connId, app: meta.app, ip: meta.ip, ms, pingCount: meta.pingCount, ts });
    };

    try {
      ws.once("pong", onPong);
      ws.ping(Buffer.from("rr"));
    } catch (err) {
      clearTimeout(timer);
      try { ws.removeListener("pong", onPong); } catch {}
      reject(err);
    }
  });
}

function broadcastNoticeToNodeClients(nodeId, ownerId, message) {
  const set = clientSocketsByNodeId.get(nodeId);
  if (!set || !set.size) return 0;
  let sent = 0;
  const payload = JSON.stringify({ type: "hub_notice", nodeId, message: String(message || "").slice(0, 240), ts: new Date().toISOString() });
  for (const ws of set) {
    const m = ws.tokenMeta;
    if (!m || String(m.ownerId) !== String(ownerId) || ws.readyState !== 1) continue;
    try { if (sendWsJsonWithTelemetry(ws, m, payload)) sent++; } catch {}
  }
  return sent;
}

function revokeTokenSessions(tokenHash, reason, closeCode) {
  if (!tokenHash) return 0;
  // Cache entries live under EVERY candidate hash (h2 + legacy sha256 +
  // prev peppers), so deleting only the stored hash left the principal
  // reachable through another candidate until TTL. Clear by identity.
  const hashes = new Set([tokenHash]);
  const alias = tokenHashAliases.get(tokenHash);
  if (alias) hashes.add(alias);
  // Revoke any active Direct Mode peer sessions belonging to this token.
  const revokedDirect = directPeerService.revokeSessionsForToken(hashes, reason || "Token revoked");
  relayRegistry.revokeRoutesForToken(hashes, reason || "Token revoked");
  const affectedTokenIds = new Set();
  for (const r of revokedDirect) {
    if (r.session.tokenId) affectedTokenIds.add(r.session.tokenId);
    directPeerService.removeReportedSession(r.session.activeNodeId, r.session.peerSessionId);
    const rec = activeNodes.get(r.session.activeNodeId);
    if (rec) sendAgentControlFrame(rec, r.revokeFrame);
  }
  for (const tid of affectedTokenIds) {
    for (const rep of directPeerService.findReportedSessionsByTokenId(tid)) {
      directPeerService.removeReportedSession(rep.nodeId, tid, { byToken: true });
      const rec = activeNodes.get(rep.nodeId);
      if (rec) sendAgentControlFrame(rec, { type: "direct_peer_revoke", tokenId: tid, reason: reason || "Token revoked" });
    }
  }
  for (const [k, entry] of Array.from(authCache.entries())) {
    if (hashes.has(k) || (entry && entry.principal && hashes.has(entry.principal.cacheKey))) authCache.delete(k);
  }
  for (const [ticket, entry] of wsTicketStore.entries()) {
    if (entry && entry.principal && hashes.has(entry.principal.cacheKey)) wsTicketStore.delete(ticket);
  }
  const set = new Set();
  for (const h of hashes) {
    const s2 = clientSocketsByTokenHash.get(h);
    if (s2) for (const ws of s2) set.add(ws);
  }
  if (!set || !set.size) return 0;
  const code = closeCode || 4401;
  let closed = 0;
  for (const ws of Array.from(set)) {
    try {
      sendWsJsonWithTelemetry(ws, ws.tokenMeta, { type: "session_revoked", reason: reason || "Token revoked" });
      ws.close(code, reason || "Token revoked"); closed++;
    } catch {}
    untrackClientSocket(ws);
  }
  return closed;
}

function repointClientSocketsInPlace(sourceNodeId, targetNodeId, ownerId) {
  if (!sourceNodeId || !targetNodeId || sourceNodeId === targetNodeId) return 0;
  const srcSet = clientSocketsByNodeId.get(sourceNodeId);
  let moved = 0;
  if (srcSet && srcSet.size) {
    if (!clientSocketsByNodeId.has(targetNodeId)) clientSocketsByNodeId.set(targetNodeId, new Set());
    const dstSet = clientSocketsByNodeId.get(targetNodeId);
    for (const ws of Array.from(srcSet)) {
      const m = ws && ws.tokenMeta;
      if (!m || String(m.ownerId) !== String(ownerId)) continue;
      m.nodeId = targetNodeId;
      if (m.principal) {
        const prevMig = Array.isArray(m.principal.migratedFromNodeIds) ? m.principal.migratedFromNodeIds : [];
        m.principal = Object.assign({}, m.principal, {
          nodeId: targetNodeId,
          migratedFromNodeIds: prevMig.includes(sourceNodeId) ? prevMig : prevMig.concat([sourceNodeId])
        });
      }
      srcSet.delete(ws);
      dstSet.add(ws);
      moved++;
    }
    if (!srcSet.size) clientSocketsByNodeId.delete(sourceNodeId);
  }
  repointNodeSubscriptions(sourceNodeId, targetNodeId, ownerId);
  hotCache.invalidateNode(sourceNodeId);
  hotCache.invalidateNode(targetNodeId);
  return moved;
}

function sendBackupConfigSyncToRecord(record, backupCfg, logicalNodeId) {
  if (!record || !record.ws || record.ws.readyState !== 1) return false;
  const cfg = backupCfg && typeof backupCfg === "object" ? backupCfg : { backupEnabled: false, backupProvider: "none", byoMongoUri: null, tursoUrl: null, tursoAuthToken: null };
  const provider = cfg.backupProvider || (cfg.tursoUrl && cfg.tursoAuthToken ? "turso" : (cfg.byoMongoUri ? "mongodb" : "none"));
  const enabled = Boolean(
    cfg.backupEnabled && (
      (provider === "turso" && cfg.tursoUrl && cfg.tursoAuthToken) ||
      (provider === "mongodb" && cfg.byoMongoUri)
    )
  );
  // Sent ONLY over the authenticated Hub-to-Edge WSS control channel to this owner's node.
  return sendAgentControlFrame(record, {
    type: "backup_config_sync",
    ownerId: String(record.ownerId),
    logicalNodeId: String(logicalNodeId || record.nodeId),
    backupEnabled: enabled,
    backupProvider: enabled ? provider : "none",
    byoMongoUri: (enabled && provider === "mongodb") ? String(cfg.byoMongoUri) : null,
    tursoUrl: (enabled && provider === "turso") ? String(cfg.tursoUrl) : null,
    tursoAuthToken: (enabled && provider === "turso") ? String(cfg.tursoAuthToken) : null,
    ts: Date.now()
  });
}

async function syncBackupConfigToOwnerNodes(ownerId, explicitConfig) {
  const oid = String(ownerId || "");
  if (!oid) return 0;
  const cfg = explicitConfig || await resolveOwnerBackupConfig(oid).catch(() => ({ backupEnabled: false, byoMongoUri: null }));
  let sent = 0;
  for (const rec of activeNodes.values()) {
    if (String(rec.ownerId) === oid && rec.ws && rec.ws.readyState === 1) {
      if (sendBackupConfigSyncToRecord(rec, cfg, rec.nodeId)) sent++;
    }
  }
  return sent;
}

async function rotateDirectPeersForFailover({ logicalNodeId, oldActiveNodeId, newActiveNodeId, ownerId, fencingEpoch, reason }) {
  const revokedList = [];
  const seenIds = new Set();
  const candidates = [
    ...directPeerService.revokeSessionsForNode(logicalNodeId, reason || "Failover promotion"),
    ...(oldActiveNodeId && oldActiveNodeId !== logicalNodeId ? directPeerService.revokeSessionsForNode(oldActiveNodeId, reason || "Failover promotion") : [])
  ];
  for (const r of candidates) {
    if (!r || !r.session || seenIds.has(r.session.peerSessionId)) continue;
    seenIds.add(r.session.peerSessionId);
    revokedList.push(r.session);
    const oldRec = activeNodes.get(r.session.activeNodeId) || (oldActiveNodeId ? activeNodes.get(oldActiveNodeId) : null);
    if (oldRec && oldRec.ws && oldRec.ws.readyState === 1) {
      sendAgentControlFrame(oldRec, r.revokeFrame);
    }
  }

  const reissued = [];
  const newRec = newActiveNodeId ? activeNodes.get(newActiveNodeId) : null;
  if (newRec && newRec.ws && newRec.ws.readyState === 1 && String(newRec.ownerId) === String(ownerId) && directPeerService.isEnabled()) {
    for (const prev of revokedList) {
      if (String(prev.ownerId) !== String(ownerId)) continue;
      const endpoint = directPeerService.getEndpointById(prev.endpointId) || {
        endpointId: prev.endpointId,
        acceptUrl: prev.acceptUrl
      };
      if (!endpoint || !endpoint.acceptUrl) continue;
      try {
        const { session, grant, connectFrame } = await directPeerService.createPeerSession({
          endpoint,
          principal: {
            ownerId: prev.ownerId,
            tokenId: prev.tokenId,
            cacheKey: prev.tokenHash || "",
            allowedDbs: prev.allowedDbs,
            role: prev.role,
            keyPrefix: prev.keyPrefix,
            rateLimitPerMin: prev.rateLimitPerMin,
            isAdmin: prev.tokenId === "master_admin"
          },
          logicalNodeId: String(logicalNodeId),
          activeNodeId: String(newActiveNodeId),
          fencingEpoch: Math.max(1, Number(fencingEpoch || prev.fencingEpoch || 1)),
          defaultDb: Array.isArray(prev.allowedDbs) && prev.allowedDbs.length ? prev.allowedDbs[0] : 0
        });
        if (sendAgentControlFrame(newRec, connectFrame)) {
          reissued.push({ peerSessionId: session.peerSessionId, fencingEpoch: session.fencingEpoch, expiresAt: grant.expiresAt });
        } else {
          directPeerService.revokeSession(session.peerSessionId, "Failed to dispatch post-failover direct grant");
        }
      } catch {}
    }
  }

  return {
    revokedCount: revokedList.length,
    reissuedCount: reissued.length,
    revokedSessions: revokedList.map((s) => s.peerSessionId),
    reissuedSessions: reissued
  };
}

function revokeNodeClientSessions(nodeId, reason) {
  if (!nodeId) return 0;
  invalidateAuthCache();
  hotCache.invalidateNode(nodeId);
  relayRegistry.revokeRoutesForNode(nodeId, reason || "Node unlinked");
  const revokedDirect = directPeerService.revokeSessionsForNode(nodeId, reason || "Node unlinked");
  const nodeRec = activeNodes.get(nodeId);
  for (const r of revokedDirect) {
    if (nodeRec) sendAgentControlFrame(nodeRec, r.revokeFrame);
  }
  const set = clientSocketsByNodeId.get(nodeId);
  if (!set || !set.size) return 0;
  let closed = 0;
  for (const ws of Array.from(set)) { try { ws.close(4401, reason || "Node unlinked"); closed++; } catch {} untrackClientSocket(ws); }
  return closed;
}

function invalidateAuthCache() { authCache.clear(); }
function issueWsTicket(principal) { const ticket = "rrt_" + randomHex(20); wsTicketStore.set(ticket, { principal, expiresAt: Date.now() + 30000 }); return ticket; }
function consumeWsTicket(ticket) { const e = wsTicketStore.get(ticket); if (!e) return null; wsTicketStore.delete(ticket); return Date.now() > e.expiresAt ? null : e.principal; }

function noteTokenUsageInMemory(tokenHash) {
  if (!tokenHash) return;
  const cur = tokenUsageBuffer.get(tokenHash);
  if (cur) { cur.count++; cur.lastUsedAt = new Date(); }
  else tokenUsageBuffer.set(tokenHash, { count: 1, lastUsedAt: new Date() });
}

// ============================================================================
// Refresh-Ahead Non-Blocking Auth Cache (Zero Per-Refresh Mongo Write Storms!)
// ============================================================================
function normalizeIpStr(rawIp) {
  let s = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (s.startsWith("::ffff:") && s.slice(7).includes(".")) s = s.slice(7);
  return s;
}

function ipv4ToInt(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num * 256) + n;
  }
  return num >>> 0;
}

function ipv6ToBigInt(ip) {
  const g = expandIpv6(ip);
  if (!g) return null;
  // Collapse IPv4-mapped form to the embedded IPv4 for comparison.
  let v = 0n;
  for (const group of g) v = (v << 16n) | BigInt(group);
  return v;
}

function isIpAllowedForToken(clientIp, allowedIps) {
  if (!Array.isArray(allowedIps) || !allowedIps.length) return true;
  const clean = normalizeIpStr(clientIp);
  if (!clean) return false;
  const clientV4 = ipv4ToInt(clean);
  const clientV6 = clean.includes(":") ? ipv6ToBigInt(clean) : null;
  for (const rawRule of allowedIps) {
    const rule = normalizeIpStr(rawRule);
    if (!rule) continue;
    if (rule === "*" || rule === clean) return true;
    // Exact IPv6 match in a different textual form (::ffff:1.2.3.4 vs 1.2.3.4
    // is handled by normalize; 2001:db8::1 vs expanded form here).
    if (clientV6 !== null && rule.includes(":") && !rule.includes("/")) {
      const rv = ipv6ToBigInt(rule);
      if (rv !== null && rv === clientV6) return true;
    }
    if (rule.includes("/")) {
      const slash = rule.lastIndexOf("/");
      const netStr = rule.slice(0, slash), bitsStr = rule.slice(slash + 1);
      const bits = Number(bitsStr);
      if (clientV4 !== null && !netStr.includes(":")) {
        const netV4 = ipv4ToInt(netStr);
        if (netV4 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
          const mask = bits === 0 ? 0 : ((0xffffffff << (32 - bits)) >>> 0);
          if (((clientV4 & mask) >>> 0) === ((netV4 & mask) >>> 0)) return true;
        }
      } else if (clientV6 !== null && netStr.includes(":")) {
        const netV6 = ipv6ToBigInt(netStr);
        if (netV6 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 128) {
          const shift = BigInt(128 - bits);
          if (bits === 0 || (clientV6 >> shift) === (netV6 >> shift)) return true;
        }
      }
    }
  }
  return false;
}

// Opportunistic legacy-hash migration: a stored unsalted sha256 token hash
// is rehashed to h2 (HMAC) the first time the raw token authenticates.
// The raw token itself never changes, so clients/URLs keep working; after
// migration the operator can set ALLOW_LEGACY_SHA256_TOKENS=false.
async function maybeUpgradeLegacyHash(Model, docId, field, storedHash, rawToken) {
  if (!rawToken || !isLegacyTokenHash(storedHash)) return storedHash;
  if (!safeEqual(sha256(String(rawToken)), storedHash)) return storedHash;
  const upgraded = hmacTokenHash(String(rawToken));
  try {
    const r = await Model.updateOne({ _id: docId, [field]: storedHash }, { $set: { [field]: upgraded } });
    if (r && (r.modifiedCount === 1 || r.nModified === 1)) {
      tokenHashAliases.set(storedHash, upgraded);
      tokenHashAliases.set(upgraded, storedHash);
      return upgraded;
    }
  } catch {}
  return storedHash;
}

async function fetchPrincipalFromDb(candidateHashes, rawToken) {
  const hashes = Array.isArray(candidateHashes) ? candidateHashes : [candidateHashes];
  const tokDoc = await ApiToken.findOne({ tokenHash: { $in: hashes }, revoked: false }).lean();
  if (tokDoc) {
    if (tokDoc.paused) return null;
    if (tokDoc.expiresAt && new Date(tokDoc.expiresAt).getTime() <= Date.now()) return null;
    tokDoc.tokenHash = await maybeUpgradeLegacyHash(ApiToken, tokDoc._id, "tokenHash", tokDoc.tokenHash, rawToken);
    return {
      isAdmin: false, cacheKey: tokDoc.tokenHash, tokenId: String(tokDoc._id), tokenPrefix: tokDoc.tokenPrefix,
      ownerId: String(tokDoc.ownerId), nodeId: tokDoc.nodeId,
      migratedFromNodeIds: Array.isArray(tokDoc.migratedFromNodeIds) ? tokDoc.migratedFromNodeIds : [],
      name: tokDoc.name, role: tokDoc.role,
      keyPrefix: tokDoc.keyPrefix || "", rateLimitPerMin: tokDoc.rateLimitPerMin || DEFAULT_TOKEN_RATE_PER_MIN,
      relayPolicy: ["auto", "official_only", "strict_two_hop"].includes(tokDoc.relayPolicy) ? tokDoc.relayPolicy : "auto",
      allowedContinents: Array.isArray(tokDoc.allowedContinents) ? tokDoc.allowedContinents : [],
      allowedCountries: Array.isArray(tokDoc.allowedCountries) ? tokDoc.allowedCountries : [],
      allowedDbs: Array.isArray(tokDoc.allowedDbs) ? tokDoc.allowedDbs : [0],
      allowedIps: Array.isArray(tokDoc.allowedIps) ? tokDoc.allowedIps : [],
      expiresAtMs: tokDoc.expiresAt ? new Date(tokDoc.expiresAt).getTime() : null
    };
  }
  const nodeDoc = await Node.findOne({ masterPasswordHash: { $in: hashes }, revoked: false }).lean();
  if (nodeDoc) {
    nodeDoc.masterPasswordHash = await maybeUpgradeLegacyHash(Node, nodeDoc._id, "masterPasswordHash", nodeDoc.masterPasswordHash, rawToken);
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
      if (c.principal.expiresAtMs && now >= c.principal.expiresAtMs) {
        authCache.delete(h);
        continue;
      }
      if (!c.principal.isAdmin) noteTokenUsageInMemory(c.principal.cacheKey);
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
  if (!principal.isAdmin) noteTokenUsageInMemory(principal.cacheKey);
  const entry = { principal, refreshAt: now + AUTH_REFRESH_AHEAD_MS, expiresAt: now + AUTH_CACHE_TTL_MS, refreshing: false };
  for (const ch of candidates) authCache.set(ch, entry);
  authCache.set(principal.cacheKey, entry);
  return principal;
}

function hasSseViewers(ownerId, nodeId) {
  if (ownerBroadcastListeners.size > 0) return true;
  const set = ownerSseStreams.get(String(ownerId));
  if (!set || !set.size) return false;
  if (!nodeId) return true;
  for (const sub of set) if (!sub.nodeId || sub.nodeId === nodeId) return true;
  return false;
}

function broadcastToOwner(ownerId, eventName, payload, filterNodeId) {
  for (const fn of ownerBroadcastListeners) {
    try { fn(String(ownerId), eventName, payload, filterNodeId); } catch {}
  }
  const set = ownerSseStreams.get(String(ownerId)); if (!set || !set.size) return;
  const frame = "event: " + eventName + "\ndata: " + JSON.stringify(payload) + "\n\n";
  for (const sub of set) {
    if (filterNodeId && sub.nodeId && sub.nodeId !== filterNodeId && eventName !== "node_status") continue;
    try { sub.res.write(frame); } catch { set.delete(sub); }
  }
}

function registerOwnerSse(ownerId, res, nodeId) {
  const key = String(ownerId);
  if (!ownerSseStreams.has(key)) ownerSseStreams.set(key, new Set());
  const sub = { res, nodeId: nodeId || null };
  ownerSseStreams.get(key).add(sub);
  return () => { const s = ownerSseStreams.get(key); if (s) { s.delete(sub); if (!s.size) ownerSseStreams.delete(key); } };
}

function registerLifecycleHooks(hooks) {
  if (!hooks || typeof hooks !== "object") return;
  if (typeof hooks.onNodeOnline === "function") relayLifecycleHooks.onNodeOnline = hooks.onNodeOnline;
  if (typeof hooks.onNodeOffline === "function") relayLifecycleHooks.onNodeOffline = hooks.onNodeOffline;
  if (typeof hooks.onNodeTelemetry === "function") relayLifecycleHooks.onNodeTelemetry = hooks.onNodeTelemetry;
  if (typeof hooks.onRotationImminent === "function") relayLifecycleHooks.onRotationImminent = hooks.onRotationImminent;
  if (typeof hooks.onBridgeCommand === "function") relayLifecycleHooks.onBridgeCommand = hooks.onBridgeCommand;
  if (typeof hooks.onGithubNodeOnline === "function") relayLifecycleHooks.onGithubNodeOnline = hooks.onGithubNodeOnline;
  if (typeof hooks.onAgentHelloBlockCheck === "function") relayLifecycleHooks.onAgentHelloBlockCheck = hooks.onAgentHelloBlockCheck;
}

function setNodeFailoverRoute(logicalNodeId, targetNodeId, ownerId, reason) {
  hotCache.invalidateNode(logicalNodeId);
  if (!targetNodeId || targetNodeId === logicalNodeId) {
    nodeFailoverRoutes.delete(logicalNodeId);
    return null;
  }
  hotCache.invalidateNode(targetNodeId);
  const entry = { logicalNodeId, targetNodeId, ownerId: String(ownerId), switchedAt: new Date().toISOString(), reason: reason || "failover" };
  nodeFailoverRoutes.set(logicalNodeId, entry);
  return entry;
}

function getNodeFailoverRoute(logicalNodeId) {
  return nodeFailoverRoutes.get(logicalNodeId) || null;
}

function getFailoverRouteChain(nodeId, ownerId) {
  const chain = [nodeId];
  const visited = new Set([nodeId]);
  let curId = nodeId;
  for (let hop = 0; hop < 5; hop++) {
    const route = nodeFailoverRoutes.get(curId);
    if (!route || !route.targetNodeId) break;
    if (ownerId && String(route.ownerId) !== String(ownerId)) break;
    if (visited.has(route.targetNodeId)) break;
    visited.add(route.targetNodeId);
    curId = route.targetNodeId;
    chain.push(curId);
  }
  return chain;
}

function resolveEffectiveNodeId(nodeId, ownerId) {
  const chain = getFailoverRouteChain(nodeId, ownerId);
  return chain[chain.length - 1];
}

function listLogicalNodesRoutedTo(targetNodeId, ownerId) {
  const out = [];
  for (const [logicalId, route] of nodeFailoverRoutes.entries()) {
    if (!route) continue;
    if (ownerId && String(route.ownerId) !== String(ownerId)) continue;
    const chain = getFailoverRouteChain(logicalId, ownerId);
    if (chain.includes(targetNodeId) && logicalId !== targetNodeId) {
      out.push(logicalId);
    }
  }
  return out;
}

function isExplicitNodeAuthorizedForPrincipal(explicitNodeId, principal) {
  if (!explicitNodeId || !principal) return true;
  if (principal.nodeId === explicitNodeId) return true;
  if (Array.isArray(principal.migratedFromNodeIds) && principal.migratedFromNodeIds.includes(explicitNodeId)) return true;
  const effA = resolveEffectiveNodeId(explicitNodeId, principal.ownerId);
  const effB = resolveEffectiveNodeId(principal.nodeId, principal.ownerId);
  if (effA === principal.nodeId || effB === explicitNodeId || effA === effB) return true;
  return false;
}

function releasePendingBytes(rec, p) {
  if (!p || !p.payloadBytes || p.bytesReleased) return;
  p.bytesReleased = true;
  if (rec) rec.pendingBytes = Math.max(0, (rec.pendingBytes || 0) - p.payloadBytes);
  globalPendingBytes = Math.max(0, globalPendingBytes - p.payloadBytes);
}

function getActiveNodeForOwner(nodeId, ownerId, directOnly) {
  const effId = directOnly ? nodeId : resolveEffectiveNodeId(nodeId, ownerId);
  const rec = activeNodes.get(effId);
  return (rec && String(rec.ownerId) === String(ownerId) && rec.ws && rec.ws.readyState === 1) ? rec : null;
}

function cleanupNodeRecord(record, reason) {
  if (!record) return;
  hotCache.invalidateNode(record.nodeId);
  directPeerService.revokeSessionsForNode(record.nodeId, reason || "Edge node disconnected");
  directPeerService.clearReportedSessionsForNode(record.nodeId);
  for (const [, p] of record.pending.entries()) {
    clearTimeout(p.timer);
    releasePendingBytes(record, p);
    recordNodeMetric(record.nodeId, { ok: false, failureKind: "disconnected", opType: p.opType });
    p.reject(Object.assign(new Error(reason || "Edge node disconnected"), { statusCode: 503 }));
  }
  record.pending.clear();
  record.pendingBytes = 0;
  if (activeNodes.get(record.nodeId) === record) {
    activeNodes.delete(record.nodeId);
    Node.updateOne({ nodeId: record.nodeId }, { $set: { status: "offline", lastSeenAt: new Date(), lastDisconnectedAt: new Date() } }).catch(() => {});
    recordAuditLog({ ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE", action: "node_disconnected", level: record.intentionalDisconnect ? "info" : "warn", actor: "agent", message: "Edge node went offline (" + (reason || "disconnected") + ")" });
    broadcastToOwner(record.ownerId, "node_status", { nodeId: record.nodeId, status: "offline" });
    if (!record.intentionalDisconnect) {
      raiseOrUpdateAlert(record.ownerId, record.nodeId, { code: "NODE_OFFLINE", severity: "critical", title: "Edge Node Offline", message: "Agent uplink disconnected (" + (reason || "lost") + ")" }, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(record.ownerId, "alert", a, record.nodeId));
      if (typeof relayLifecycleHooks.onNodeOffline === "function") { try { relayLifecycleHooks.onNodeOffline(record, reason); } catch {} }
    }
  }
}

function disconnectNode(nodeId, code, reason) {
  const rec = activeNodes.get(nodeId); if (!rec) return;
  rec.intentionalDisconnect = true;
  try { rec.ws.close(code || 4410, reason || "Revoked"); } catch {}
  cleanupNodeRecord(rec, reason || "Disconnected");
}

function cancelPendingRequestOnNode(nodeId, ownerId, reqId) {
  const rec = getActiveNodeForOwner(nodeId, ownerId); if (!rec) return;
  const p = rec.pending.get(reqId);
  if (p) { clearTimeout(p.timer); releasePendingBytes(rec, p); rec.pending.delete(reqId); p.reject(Object.assign(new Error("Client disconnected; cancelled"), { statusCode: 499 })); }
  sendAgentControlFrame(rec, { type: "cancel_req", reqId });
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

// Execute command with optional consistency="fast" Hub Hot Cache (generation-safe + TTL-clamped!)
async function executeCommandWithConsistency(nodeId, ownerId, messageObj, opts) {
  const o = opts || {};
  const consistency = String(o.consistency || "strong").toLowerCase();
  const db = Number(messageObj.db || 0);
  // DB Registry: route by DB entity assignment at request time so the same
  // token URI follows the DB across live switches / node deletion. Only
  // gateway redis commands take this path (dashboard admin ops stay
  // node-scoped); a fenced/unassigned DB throws 503 from the resolver.
  if (dbRegistryResolver && (messageObj.type === "redis_cmd" || messageObj.type === "redis_pipeline") && !messageObj._registryBypass) {
    const routed = await dbRegistryResolver(ownerId, nodeId, db);
    if (routed && routed.nodeId) nodeId = routed.nodeId;
  }
  const cacheNodeId = resolveEffectiveNodeId(nodeId, ownerId);
  const routedLogicalIds = listLogicalNodesRoutedTo(cacheNodeId, ownerId);
  const isDirectDbActive = directPeerService.isDbDirectActive(nodeId, db)
    || directPeerService.isDbDirectActive(cacheNodeId, db)
    || routedLogicalIds.some((lid) => directPeerService.isDbDirectActive(lid, db));
  const invalidateScope = (keys) => {
    const scopes = new Set([nodeId, cacheNodeId, ...routedLogicalIds]);
    for (const sid of scopes) {
      if (keys === null) hotCache.invalidateDb(sid, db);
      else hotCache.invalidateKeys(sid, db, keys);
    }
  };
  const invalidateMutating = () => {
    if (messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd) && messageObj.cmd.length >= 1) {
      const cu = String(messageObj.cmd[0]).toUpperCase();
      if (MUTATING_CMDS.has(cu)) {
        if (cu === "FLUSHDB" || cu === "FLUSHALL") invalidateScope(null);
        else invalidateScope(extractCommandKeys(messageObj.cmd));
      }
    } else if (messageObj.type === "redis_pipeline" && Array.isArray(messageObj.commands)) {
      for (const c of messageObj.commands) {
        if (Array.isArray(c) && c.length && MUTATING_CMDS.has(String(c[0]).toUpperCase())) {
          const cu = String(c[0]).toUpperCase();
          if (cu === "FLUSHDB" || cu === "FLUSHALL") invalidateScope(null);
          else invalidateScope(extractCommandKeys(c));
        }
      }
    }
  };
  let readKey = null;
  let readStartGen = null;

  // v9.4 latency: serve consistency="fast" cacheable reads from the hot cache
  // BEFORE bridge handling, so a runner-changeover bridge (incl. its storage
  // rehydration / flushing barrier) cannot add latency to a cache hit.
  // Safety: callers (HTTP gateway + client WS) have already authenticated the
  // principal and enforced node ownership, allowed DBs and keyPrefix scope
  // before calling here; the cache is keyed by effective nodeId + db + key.
  // Only an existing, unexpired entry is served (hot-cache TTL bounds
  // staleness); non-fast reads never take this path and still go through the
  // bridge / node. Bridged writes invalidate below, so a completed bridged
  // mutation does not leave a stale entry behind.
  if (messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd) && messageObj.cmd.length >= 2) {
    const cu = String(messageObj.cmd[0]).toUpperCase();
    const isSingleKeyFastRead = FAST_CACHEABLE_READS.has(cu) && (cu !== "EXISTS" || messageObj.cmd.length === 2);
    if (isSingleKeyFastRead) {
      const baseKey = String(messageObj.cmd[1]);
      readKey = cu === "GET" ? baseKey : (baseKey + "\u001f" + cu + (messageObj.cmd.length > 2 ? ("\u001f" + messageObj.cmd.slice(2).map(String).join("\u001f")) : ""));
      readStartGen = hotCache.getGeneration(cacheNodeId, db, baseKey);
      if (consistency === "fast" && !isDirectDbActive) {
        const t0 = performance.now();
        const cached = hotCache.get(cacheNodeId, db, readKey);
        if (cached.hit) {
          const ms = Number((performance.now() - t0).toFixed(2));
          recordNodeMetric(nodeId, { ok: true, opType: cu, hubProcessingMs: ms, hubAgentRttMs: ms, redisMs: 0, agentMs: 0, fromCache: true, correlationId: messageObj.correlationId });
          return {
            result: cached.value, cached: true, consistency: "fast", version: cached.version,
            correlationId: messageObj.correlationId || ("cid_" + randomHex(6)), ms,
            timings: { redis_ms: 0, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
          };
        }
      }
    }
  }

  if (typeof relayLifecycleHooks.onBridgeCommand === "function") {
    const hopChain = getFailoverRouteChain(nodeId, ownerId);
    for (const hopId of hopChain) {
      let bridged;
      try {
        bridged = await relayLifecycleHooks.onBridgeCommand(hopId, ownerId, messageObj);
      } catch (bridgeErr) {
        // A mutating command may have partially applied in the bridge; do not
        // keep serving the pre-write cached value afterwards.
        invalidateMutating();
        throw bridgeErr;
      }
      if (bridged) {
        invalidateMutating();
        return bridged;
      }
    }
  }

  invalidateMutating();

  const out = await sendToNode(nodeId, ownerId, messageObj, o.timeoutMs, o.onReqId);

  if (messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd)) {
    const cu = String(messageObj.cmd[0]).toUpperCase();
    if (!isDirectDbActive && FAST_CACHEABLE_READS.has(cu) && readKey !== null) {
      hotCache.set(cacheNodeId, db, readKey, out.result, undefined, readStartGen);
    } else if ((cu === "SET" || cu === "SETEX" || cu === "PSETEX") && messageObj.cmd.length >= 3 && out.result === "OK") {
      const ttlMs = parseSetTtlMs(messageObj.cmd);
      const valArg = cu === "SET" ? String(messageObj.cmd[2]) : String(messageObj.cmd[3]);
      invalidateScope([String(messageObj.cmd[1])]);
      if (!isDirectDbActive) hotCache.set(cacheNodeId, db, String(messageObj.cmd[1]), valArg, ttlMs || undefined);
    } else if (MUTATING_CMDS.has(cu)) {
      if (cu === "FLUSHDB" || cu === "FLUSHALL") invalidateScope(null);
      else invalidateScope(extractCommandKeys(messageObj.cmd));
    }
  } else if (messageObj.type === "admin_op" && ["db_flush", "db_import", "key_set", "key_delete", "key_rename", "backup_restore", "snapshot_restore"].includes(messageObj.op)) {
    invalidateScope(null);
  }

  return out;
}

function sendToNode(nodeId, ownerId, messageObj, timeoutMs, onReqId) {
  const tStartHub = performance.now(), opType = inferOpType(messageObj);
  const correlationId = (messageObj && messageObj.correlationId) || ("cid_" + randomHex(8));
  const bulk = isBulkMessage(messageObj);

  const directOnly = Boolean(messageObj && messageObj._directNode);
  return new Promise((resolve, reject) => {
    try { primaryHubLease.assertValid("sendToNode"); } catch (leaseErr) { return reject(leaseErr); }
    const rec = getActiveNodeForOwner(nodeId, ownerId, directOnly);
    if (!rec) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType });
      return reject(Object.assign(new Error("Edge node is currently offline"), { statusCode: 503 }));
    }
    if (rec.healthy === false) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType });
      return reject(Object.assign(new Error("Edge node uplink unhealthy (fast-fail circuit open)"), { statusCode: 503 }));
    }
    const liveMaxPending = Number(runtimeConfig.get("maxPendingPerNode")) || MAX_PENDING_PER_NODE;
    const effectiveLimit = bulk ? Math.max(1, liveMaxPending - FAST_LANE_RESERVE) : liveMaxPending;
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
    // v10.5 (round 007): NaN/non-numeric/<=0 timeout must never become a
    // 1ms setTimeout false AGENT_TIMEOUT; legitimate 200ms-120s kept exact.
    const defaultCmdTimeout = Number(runtimeConfig.get("commandTimeoutMs")) || 8000;
    const effectiveTimeout = clampGatewayTimeoutMs(timeoutMs, defaultCmdTimeout, 200, 120000);
    const cleanMsg = Object.assign({}, messageObj); delete cleanMsg._directNode;
    const epInfo = getAuthoritativeNodeEpoch(directOnly ? nodeId : resolveEffectiveNodeId(nodeId, ownerId));
    const attachedEpoch = cleanMsg.epoch !== undefined ? cleanMsg.epoch : epInfo.epoch;
    const encodedFrame = JSON.stringify({ ...cleanMsg, epoch: attachedEpoch, reqId, correlationId, timeoutMs: effectiveTimeout });
    const payloadBytes = Buffer.byteLength(encodedFrame, "utf8");
    if ((rec.pendingBytes || 0) + payloadBytes > MAX_PENDING_BYTES_PER_NODE || globalPendingBytes + payloadBytes > MAX_GLOBAL_PENDING_BYTES) {
      recordNodeMetric(nodeId, { ok: false, failureKind: "backpressure", opType });
      return reject(Object.assign(new Error("Relay pending byte budget exceeded"), { statusCode: 429 }));
    }
    rec.pendingBytes = (rec.pendingBytes || 0) + payloadBytes;
    globalPendingBytes += payloadBytes;
    const tHubSend = performance.now(), hubPreSendMs = Number((tHubSend - tStartHub).toFixed(2));
    const entry = { resolve, reject, timer: null, tHubSend, hubPreSendMs, nodeId, opType, correlationId, payloadBytes, bytesReleased: false };
    entry.timer = setTimeout(() => {
      rec.pending.delete(reqId);
      releasePendingBytes(rec, entry);
      const rtt = Number((performance.now() - tHubSend).toFixed(2));
      recordNodeMetric(nodeId, { ok: false, failureKind: "timeout", opType, hubProcessingMs: hubPreSendMs, hubAgentRttMs: rtt, correlationId });
      sendAgentControlFrame(rec, { type: "cancel_req", reqId, correlationId });
      recordErrorLog({ ownerId, nodeId, correlationId, source: "agent", statusCode: 504, code: "AGENT_TIMEOUT", message: "Edge node request timed out (" + effectiveTimeout + "ms)" });
      reject(Object.assign(new Error("Edge node request timed out (" + effectiveTimeout + "ms)"), { statusCode: 504 }));
    }, effectiveTimeout);
    rec.pending.set(reqId, entry);
    const cleanupSendErr = () => {
      const p = rec.pending.get(reqId);
      if (p === entry) {
        clearTimeout(p.timer);
        releasePendingBytes(rec, p);
        rec.pending.delete(reqId);
        recordNodeMetric(nodeId, { ok: false, failureKind: "disconnected", opType });
        reject(Object.assign(new Error("Failed to transmit to edge node"), { statusCode: 502 }));
      }
    };
    try {
      rec.ws.send(encodedFrame, (err) => { if (err) cleanupSendErr(); });
    } catch {
      cleanupSendErr();
    }
  });
}

function isOriginAllowed(req) {
  const allowed = process.env.ALLOWED_ORIGINS;
  if (!req.headers.origin) return true;
  if (!allowed) return process.env.NODE_ENV !== "production";
  return allowed.split(",").map((s) => s.trim()).filter(Boolean).includes(req.headers.origin);
}

function escPromLabel(val) {
  return String(val || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function getPublicHubTelemetry() {
  const platforms = { androidApk: 0, cli: 0, termux: 0, docker: 0, cloud: 0 };
  const onlineOwners = new Set();
  let healthyNodes = 0;
  let totalDirectPeers = 0;
  let directOps = 0;
  let directBytesIn = 0;
  let directBytesOut = 0;
  const nodeRtts = [];

  for (const [, rec] of activeNodes.entries()) {
    if (!rec) continue;
    if (rec.ownerId) onlineOwners.add(String(rec.ownerId));
    if (rec.healthy !== false && rec.ws && rec.ws.readyState === 1) healthyNodes++;
    if (typeof rec.ewmaRttMs === "number" && Number.isFinite(rec.ewmaRttMs)) {
      nodeRtts.push(rec.ewmaRttMs);
    }
    const rt = String(rec.runtimeType || "").toLowerCase();
    const dmOrigin = String((rec.deviceMeta && rec.deviceMeta.runtimeType) || "").toLowerCase();
    if (rt === "android_apk" || rt === "android" || dmOrigin === "android_apk" || dmOrigin === "android_app") {
      platforms.androidApk++;
    } else if (rt === "termux") {
      platforms.termux++;
    } else if (rt === "docker") {
      platforms.docker++;
    } else if (rt === "render" || rt === "github") {
      platforms.cloud++;
    } else {
      platforms.cli++;
    }
    if (rec.lastDirectPeerStats) {
      totalDirectPeers += Number(rec.lastDirectPeerStats.activePeers || 0);
      directOps += Number(rec.lastDirectPeerStats.directOps || 0);
      directBytesIn += Number(rec.lastDirectPeerStats.bytesIn || 0);
      directBytesOut += Number(rec.lastDirectPeerStats.bytesOut || 0);
    }
  }

  for (const [, ws] of clientSocketsByConnId.entries()) {
    if (ws && ws.tokenMeta && ws.tokenMeta.ownerId) {
      onlineOwners.add(String(ws.tokenMeta.ownerId));
    }
  }

  const latStats = calcPercentiles(publicTrafficCounters.latencySamples.length ? publicTrafficCounters.latencySamples : nodeRtts);
  const avgPayload = publicTrafficCounters.payloadCount > 0
    ? Math.round(publicTrafficCounters.payloadBytesSum / publicTrafficCounters.payloadCount)
    : 0;

  return {
    onlineNodesCount: activeNodes.size,
    healthyNodesCount: healthyNodes,
    activeWsClients: clientSocketsByConnId.size,
    activeDirectPeers: totalDirectPeers,
    onlineUsersCount: onlineOwners.size,
    platforms,
    totalOps: publicTrafficCounters.totalOps + directOps,
    okOps: publicTrafficCounters.okOps,
    errorOps: publicTrafficCounters.errorOps,
    rateLimit429: publicTrafficCounters.rateLimit429,
    bytesIn: publicTrafficCounters.bytesIn + directBytesIn,
    bytesOut: publicTrafficCounters.bytesOut + directBytesOut,
    avgPayloadBytes: avgPayload,
    payloadBuckets: { ...publicTrafficCounters.payloadBuckets },
    latency: latStats || { count: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 },
    wsControlFrames: publicTrafficCounters.wsControlFrames,
    rrm1Frames: publicTrafficCounters.rrm1Frames + directOps,
    hotCacheHits: hotCache.stats.hits
  };
}

function renderPrometheusMetrics() {
  const lines = [
    "# HELP redrelay_hub_online_nodes Currently connected edge nodes",
    "# TYPE redrelay_hub_online_nodes gauge",
    "redrelay_hub_online_nodes " + activeNodes.size,
    "# HELP redrelay_hub_client_connections Currently connected SDK/WS application clients",
    "# TYPE redrelay_hub_client_connections gauge",
    "redrelay_hub_client_connections " + clientSocketsByConnId.size,
    "# HELP redrelay_hub_hotcache_hits_total Total Hub hot cache read hits (fast mode)",
    "# TYPE redrelay_hub_hotcache_hits_total counter",
    "redrelay_hub_hotcache_hits_total " + hotCache.stats.hits,
    "# HELP redrelay_hub_hotcache_bytes Current Hub hot cache memory bytes",
    "# TYPE redrelay_hub_hotcache_bytes gauge",
    "redrelay_hub_hotcache_bytes " + hotCache.totalBytes
  ];
  for (const [nodeId, b] of nodeMetricsMap.entries()) {
    const st = getLatencyStats(nodeId);
    const lbl = '{node="' + escPromLabel(nodeId) + '"}';
    lines.push("redrelay_node_requests_total" + lbl + " " + b.totalRequests);
    lines.push("redrelay_node_errors_total" + lbl + " " + b.errorCount);
    lines.push("redrelay_node_timeouts_total" + lbl + " " + b.timeoutCount);
    if (st.ewmaRttMs !== null) lines.push("redrelay_node_ewma_rtt_ms" + lbl + " " + st.ewmaRttMs);
    if (st.hub_agent_rtt_ms) {
      lines.push("redrelay_node_rtt_p50_ms" + lbl + " " + st.hub_agent_rtt_ms.p50);
      lines.push("redrelay_node_rtt_p95_ms" + lbl + " " + st.hub_agent_rtt_ms.p95);
      lines.push("redrelay_node_rtt_p99_ms" + lbl + " " + st.hub_agent_rtt_ms.p99);
    }
    if (st.directPeers && st.directPeers.latestStats) {
      const ds = st.directPeers.latestStats;
      lines.push("redrelay_node_direct_active_peers" + lbl + " " + ds.activePeers);
      lines.push("redrelay_node_direct_ops_total" + lbl + " " + ds.directOps);
      lines.push("redrelay_node_direct_errors_total" + lbl + " " + ds.directErrors);
      lines.push("redrelay_node_direct_bytes_in_total" + lbl + " " + ds.bytesIn);
      lines.push("redrelay_node_direct_bytes_out_total" + lbl + " " + ds.bytesOut);
    }
  }
  return lines.join("\n") + "\n";
}


// ============================================================================
// RENDER CLOUD 5-MINUTE PING-PONG KEEP-ALIVE ENGINE
// ============================================================================
const CLOUD_PING_INTERVAL_MS = 5 * 60 * 1000;
const CLOUD_PING_MIN_MS = 2 * 60 * 1000;
const CLOUD_PING_MAX_MS = 14 * 60 * 1000;
const CLOUD_PING_TICK_MS = 30 * 1000;
const CLOUD_PING_HISTORY_MAX = 24;
const cloudPingRegistry = new Map(); // nodeId -> { ownerId, keepAliveUrl, provider, state }
let cloudPingLoopTimer = null;

function clampCloudPingIntervalMs(rawMs) {
  const n = Number(rawMs);
  if (!Number.isFinite(n) || n <= 0) return CLOUD_PING_INTERVAL_MS;
  return Math.max(CLOUD_PING_MIN_MS, Math.min(CLOUD_PING_MAX_MS, Math.round(n)));
}

async function validateRenderKeepAliveUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  let u;
  try { u = new URL(trimmed); }
  catch { throw Object.assign(new Error("Invalid Render keep-alive URL"), { statusCode: 400 }); }
  const host = u.hostname.toLowerCase();
  const isLocalDev = process.env.NODE_ENV !== "production" && (host === "localhost" || host === "127.0.0.1");
  if (isLocalDev && (u.protocol === "http:" || u.protocol === "https:")) {
    return u.toString();
  }
  if (u.protocol !== "https:") throw Object.assign(new Error("Render keep-alive URL must use https://"), { statusCode: 400 });
  if (u.port && u.port !== "443") throw Object.assign(new Error("Render keep-alive URL must use standard port 443"), { statusCode: 400 });
  if (u.username || u.password) throw Object.assign(new Error("Render keep-alive URL cannot embed credentials"), { statusCode: 400 });
  if (!host.endsWith(".onrender.com") || host.length <= 13 || host.startsWith(".")) {
    throw Object.assign(new Error("Render keep-alive URL must use a valid *.onrender.com host"), { statusCode: 400 });
  }
  if (u.pathname !== "/_redrelay/ping" || u.search || u.hash) {
    throw Object.assign(new Error("Render keep-alive URL path must be exact /_redrelay/ping"), { statusCode: 400 });
  }
  return assertSafeWebhookUrl(trimmed);
}

function formatCloudPingState(entry) {
  if (!entry) return null;
  const st = entry.state || {};
  const total = Number(st.pingCount || 0);
  const okCnt = Number(st.successCount || 0);
  const uptimePct = total > 0 ? Number(((okCnt / total) * 100).toFixed(1)) : 100;
  return {
    ...st,
    history: Array.isArray(st.history) ? st.history.slice(0, CLOUD_PING_HISTORY_MAX) : [],
    uptimePct,
    keepAliveUrl: entry.keepAliveUrl,
    intervalMs: st.intervalMs || CLOUD_PING_INTERVAL_MS,
    paused: Boolean(st.paused)
  };
}

function getCloudPingState(nodeId) {
  const entry = cloudPingRegistry.get(nodeId);
  return formatCloudPingState(entry);
}

function listCloudPingStatesForOwner(ownerId) {
  const out = {};
  const oid = String(ownerId || "");
  for (const [nid, entry] of cloudPingRegistry.entries()) {
    if (String(entry.ownerId) === oid) out[nid] = formatCloudPingState(entry);
  }
  return out;
}

function setCloudKeepAliveOptions(nodeId, opts) {
  const entry = cloudPingRegistry.get(nodeId);
  if (!entry) return null;
  const o = opts || {};
  if (typeof o.keepAliveUrl === "string" && o.keepAliveUrl.trim()) {
    entry.keepAliveUrl = o.keepAliveUrl.trim();
  }
  if (o.intervalMs !== undefined) {
    entry.state.intervalMs = clampCloudPingIntervalMs(o.intervalMs);
  }
  if (typeof o.paused === "boolean") {
    entry.state.paused = o.paused;
    entry.state.active = !o.paused;
  }
  entry.state.nextPingAt = entry.state.paused
    ? null
    : new Date(Date.now() + (entry.state.intervalMs || CLOUD_PING_INTERVAL_MS)).toISOString();
  return formatCloudPingState(entry);
}

async function pingRenderNodeNow(nodeId, expectedOwnerId) {
  const entry = cloudPingRegistry.get(nodeId);
  if (!entry || !entry.keepAliveUrl) {
    throw Object.assign(new Error("No Render keep-alive URL registered for this node"), { statusCode: 404 });
  }
  if (expectedOwnerId && String(entry.ownerId) !== String(expectedOwnerId)) {
    throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
  }
  const t0 = performance.now();
  let ok = false, statusCode = 0, pong = null, errMsg = null;
  try {
    const safeUrl = await validateRenderKeepAliveUrl(entry.keepAliveUrl);
    const res = await fetch(safeUrl, {
      method: "GET",
      redirect: "error",
      headers: { "User-Agent": "RedRelay-Hub-KeepAlive/3.0", "Accept": "application/json" },
      signal: AbortSignal.timeout(10000)
    });
    statusCode = res.status;
    const rawTxt = (await res.text().catch(() => "")).slice(0, 4096);
    let body = null; try { body = JSON.parse(rawTxt); } catch {}
    ok = res.ok && Boolean(body && (body.pong || body.ok));
    pong = body;
    if (!ok) errMsg = "HTTP " + res.status;
  } catch (err) {
    errMsg = err && err.message ? err.message : "Ping failed";
  }

  const latencyMs = Number((performance.now() - t0).toFixed(1));
  const nowIso = new Date().toISOString();
  const intervalMs = entry.state.intervalMs || CLOUD_PING_INTERVAL_MS;
  entry.state.lastPingAt = nowIso;
  entry.state.lastPingMs = latencyMs;
  entry.state.lastPingOk = ok;
  entry.state.lastPingStatus = statusCode;
  entry.state.lastError = errMsg;
  entry.state.lastPong = pong || null;
  entry.state.pingCount = (entry.state.pingCount || 0) + 1;
  entry.state.successCount = (entry.state.successCount || 0) + (ok ? 1 : 0);
  entry.state.failCount = (entry.state.failCount || 0) + (ok ? 0 : 1);
  entry.state.consecutiveFailures = ok ? 0 : ((entry.state.consecutiveFailures || 0) + 1);
  if (!Array.isArray(entry.state.history)) entry.state.history = [];
  entry.state.history.unshift({ ts: nowIso, ok, statusCode, latencyMs, error: errMsg || null });
  if (entry.state.history.length > CLOUD_PING_HISTORY_MAX) entry.state.history.length = CLOUD_PING_HISTORY_MAX;
  entry.state.nextPingAt = entry.state.paused ? null : new Date(Date.now() + intervalMs).toISOString();
  const uptimePct = Number(((entry.state.successCount / Math.max(1, entry.state.pingCount)) * 100).toFixed(1));

  Node.updateOne(
    { nodeId },
    {
      $set: {
        "cloudMeta.lastPingAt": nowIso,
        "cloudMeta.lastPingMs": latencyMs,
        "cloudMeta.lastPingOk": ok,
        "cloudMeta.pingCount": entry.state.pingCount,
        "cloudMeta.pingUptimePct": uptimePct
      }
    }
  ).catch(() => {});

  broadcastToOwner(entry.ownerId, "cloud_ping", {
    nodeId,
    provider: entry.provider || "render",
    keepAliveUrl: entry.keepAliveUrl,
    ok,
    statusCode,
    latencyMs,
    pingCount: entry.state.pingCount,
    uptimePct,
    intervalMs,
    paused: Boolean(entry.state.paused),
    lastPingAt: nowIso,
    nextPingAt: entry.state.nextPingAt,
    history: entry.state.history.slice(0, 12),
    error: errMsg
  }, nodeId);

  return { ok, statusCode, latencyMs, pingCount: entry.state.pingCount, uptimePct, intervalMs, paused: Boolean(entry.state.paused), lastPingAt: nowIso, nextPingAt: entry.state.nextPingAt, pong, history: entry.state.history.slice(0, CLOUD_PING_HISTORY_MAX), error: errMsg };
}

function stopCloudPingLoop() {
  if (cloudPingLoopTimer) { clearInterval(cloudPingLoopTimer); cloudPingLoopTimer = null; }
}
function ensureCloudPingLoop() {
  if (cloudPingLoopTimer) return;
  cloudPingLoopTimer = setInterval(() => {
    if (shutdownInProgress || !primaryHubLease.isValid()) return;
    const nowMs = Date.now();
    for (const [nodeId, entry] of cloudPingRegistry.entries()) {
      if (!entry || !entry.state || entry.state.paused) continue;
      const dueMs = entry.state.nextPingAt ? new Date(entry.state.nextPingAt).getTime() : 0;
      if (!dueMs || nowMs >= dueMs) {
        pingRenderNodeNow(nodeId).catch(() => {});
      }
    }
  }, CLOUD_PING_TICK_MS);
  if (typeof cloudPingLoopTimer.unref === "function") cloudPingLoopTimer.unref();
}

function registerCloudKeepAlive(nodeId, ownerId, keepAliveUrl, provider, opts) {
  if (!nodeId || !keepAliveUrl) return false;
  const o = opts || {};
  const existing = cloudPingRegistry.get(nodeId);
  const intervalMs = o.intervalMs !== undefined
    ? clampCloudPingIntervalMs(o.intervalMs)
    : (existing && existing.state && existing.state.intervalMs) || CLOUD_PING_INTERVAL_MS;
  const paused = typeof o.paused === "boolean"
    ? o.paused
    : Boolean(existing && existing.state && existing.state.paused);
  const prevState = existing ? Object.assign({}, existing.state, {
    active: !paused,
    paused,
    intervalMs,
    nextPingAt: paused ? null : (existing.state.nextPingAt || new Date(Date.now() + intervalMs).toISOString())
  }) : {
    active: !paused, paused, intervalMs,
    lastPingAt: null, lastPingMs: null, lastPingOk: null,
    lastPingStatus: 0, lastError: null, lastPong: null,
    pingCount: 0, successCount: 0, failCount: 0, consecutiveFailures: 0,
    history: [],
    nextPingAt: paused ? null : new Date(Date.now() + intervalMs).toISOString()
  };
  cloudPingRegistry.set(nodeId, { ownerId: String(ownerId), keepAliveUrl: String(keepAliveUrl), provider: provider || "render", state: prevState });
  ensureCloudPingLoop();
  return true;
}

function unregisterCloudKeepAlive(nodeId) {
  cloudPingRegistry.delete(nodeId);
}

let shutdownInProgress = false;
let relayBootReady = true;
function setRelayBootReady(ready) { relayBootReady = Boolean(ready); }
function isRelayBootReady() { return relayBootReady; }
async function gracefulShutdownRelay() {
  if (cloudPingLoopTimer) { clearInterval(cloudPingLoopTimer); cloudPingLoopTimer = null; }
  shutdownInProgress = true;
  // Send jittered reconnect hints first, then drain in-flight operations up to 3s
  for (const [, ws] of clientSocketsByConnId.entries()) {
    try {
      const jitter = 500 + Math.floor(Math.random() * 4500);
      sendWsJsonWithTelemetry(ws, ws.tokenMeta, { type: "reconnect", afterMs: jitter, reason: "Hub restarting" });
    } catch {}
  }
  // v5.6: Bounded drain wait for in-flight requests
  const drainDeadline = Date.now() + 3000;
  while (Date.now() < drainDeadline) {
    let inFlightTotal = 0;
    for (const rec of activeNodes.values()) inFlightTotal += (rec.pending ? rec.pending.size : 0);
    if (inFlightTotal === 0) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const [, ws] of clientSocketsByConnId.entries()) {
    try { ws.close(1001, "Hub shutting down"); } catch {}
  }
  for (const [, rec] of activeNodes.entries()) {
    rec.intentionalDisconnect = true;
    try {
      const jitter = 800 + Math.floor(Math.random() * 5000);
      sendAgentControlFrame(rec, { type: "reconnect", afterMs: jitter, reason: "Hub restarting" });
      rec.ws.close(1001, "Hub shutting down");
    } catch {}
    cleanupNodeRecord(rec, "Hub shutting down");
  }
  if (typeof appWsShutdownHandler === "function") { try { appWsShutdownHandler(); } catch {} }
  relayRegistry.shutdownRelaySockets();
  for (const [, set] of ownerSseStreams.entries()) { for (const sub of set) { try { sub.res.end(); } catch {} } }
  ownerSseStreams.clear();
}

function attachWebSockets(httpServer) {
  const agentWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });

  httpServer.on("upgrade", async (req, socket, head) => {
    // Register socket error handler before asynchronous setup begins.
    let socketClosed = false;
    socket.on("error", () => { socketClosed = true; try { socket.destroy(); } catch {} });
    socket.on("close", () => { socketClosed = true; });

    const safeFail = (statusLine) => {
      if (socketClosed || socket.destroyed) return;
      try { socket.write("HTTP/1.1 " + statusLine + "\r\n\r\n"); socket.destroy(); } catch {}
    };

    if (shutdownInProgress) return safeFail("503 Service Unavailable");
    let urlObj; try { urlObj = new URL(req.url, "http://127.0.0.1"); } catch { return safeFail("400 Bad Request"); }

    if (urlObj.pathname === "/ws/app" && typeof appWsUpgradeHandler === "function") {
      return appWsUpgradeHandler(req, socket, head, urlObj);
    }

    if (urlObj.pathname === "/_relay/uplink") {
      return relayRegistry.handleRelayWsUpgrade(req, socket, head);
    }

    if (urlObj.pathname === "/_agent/uplink") {
      if (!relayBootReady || (Node.db && Node.db.readyState !== 1)) {
        return safeFail("503 Service Unavailable");
      }
      const ip = extractClientIp(req);
      if (isAgentIpThrottled(ip)) return safeFail("429 Too Many Requests");
      const nodeId = String(req.headers["x-node-id"] || "").trim(), nodeSecret = String(req.headers["x-node-secret"] || "").trim(), deviceId = String(req.headers["x-device-id"] || "").trim();
      if (!nodeId || !nodeSecret || !deviceId) return safeFail("401 Unauthorized");
      try {
        const nodeDoc = await Node.findOne({ nodeId }).lean();
        if (socketClosed || socket.destroyed) return;
        const secretOk = Boolean(nodeDoc && getCandidateTokenHashes(nodeSecret).some((h) => safeEqual(h, nodeDoc.nodeSecretHash)));
        const isGithubRunner = Boolean(nodeDoc && nodeDoc.runtimeType === "github");
        const deviceOk = Boolean(nodeDoc && (nodeDoc.deviceId === deviceId || isGithubRunner));
        // Revoked means revoked for every runtime: a GitHub runner holding
        // the node secret must not reconnect and un-revoke itself. The
        // legitimate runner-reconnect flow never sets revoked (disconnect
        // keeps revoked:false), so this does not break rotation.
        const blockedByRevoke = Boolean(nodeDoc && nodeDoc.revoked);
        if (!nodeDoc || !secretOk || !deviceOk || blockedByRevoke) {
          agentWss.handleUpgrade(req, socket, head, (ws) => {
            ws.on("error", () => {});
            ws.close(blockedByRevoke ? 4410 : 4401, blockedByRevoke ? "Revoked by owner" : "Invalid node credentials");
          });
          return;
        }
        if (isGithubRunner && nodeDoc.deviceId !== deviceId) {
          Node.updateOne({ nodeId: nodeDoc.nodeId, revoked: false }, { $set: { deviceId } }).catch(() => {});
        }
        if (isLegacyTokenHash(nodeDoc.nodeSecretHash)) {
          Node.updateOne(
            { nodeId: nodeDoc.nodeId, nodeSecretHash: nodeDoc.nodeSecretHash },
            { $set: { nodeSecretHash: hmacTokenHash(nodeSecret) } }
          ).catch(() => {});
        }
        agentWss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", () => {});
          ws.nodeId = nodeDoc.nodeId; ws.ownerId = String(nodeDoc.ownerId); ws.deviceId = nodeDoc.deviceId;
          ws.alertConfig = mergeAlertConfig(nodeDoc.alertConfig); ws.agentVersion = String(req.headers["x-agent-version"] || "unknown");
          ws.agentIp = ip; agentWss.emit("connection", ws, req);
        });
      } catch { safeFail("500 Internal Server Error"); }
      return;
    }

    const directMatch = urlObj.pathname.match(/^\/db\/(\d+)$/), v1Match = urlObj.pathname.match(/^\/v1\/([a-zA-Z0-9_-]+)\/db\/(\d+)$/);
    if (directMatch || v1Match) {
      const ip = extractClientIp(req);
      if (isGatewayIpBlocked(ip)) return safeFail("429 Too Many Requests");
      if (!isOriginAllowed(req)) return safeFail("403 Forbidden");
      const explicitNodeId = v1Match ? v1Match[1] : null, db = Number(v1Match ? v1Match[2] : directMatch[1]);
      if (isNaN(db) || db < 0 || db > 31) return safeFail("400 Bad Request");
      const authHeader = req.headers.authorization || "", ticketParam = String(urlObj.searchParams.get("ticket") || "").trim();
      const rawToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

      try {
        let principal = ticketParam ? consumeWsTicket(ticketParam) : null;
        if (!principal && rawToken) principal = await resolveGatewayBearer(rawToken);
        if (socketClosed || socket.destroyed) return;
        if (!principal) { recordGatewayAuthFail(ip); return safeFail("401 Unauthorized"); }
        const fwRes = evaluateNodeIpFirewall(explicitNodeId || principal.nodeId, ip);
        if (!fwRes.allowed) {
          recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, source: "ws", statusCode: 403, code: "WS_FIREWALL_BLOCKED", message: "WS rejected by IP Firewall (" + fwRes.reason + ") for IP " + ip, path: urlObj.pathname, method: "WS", ip });
          return safeFail("403 Forbidden");
        }
        if (!principal.isAdmin && !isIpAllowedForToken(ip, principal.allowedIps)) {
          recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, source: "ws", statusCode: 403, code: "WS_IP_FORBIDDEN", message: "WS rejected: IP " + ip + " not in allowlist for token '" + principal.name + "'", path: urlObj.pathname, method: "WS", ip });
          return safeFail("403 Forbidden");
        }
        if (explicitNodeId && !isExplicitNodeAuthorizedForPrincipal(explicitNodeId, principal)) {
          recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, source: "ws", statusCode: 403, code: "WS_NODE_MISMATCH", message: "WS rejected: token belongs to " + principal.nodeId + " but client requested " + explicitNodeId, path: urlObj.pathname, method: "WS", ip });
          return safeFail("403 Forbidden");
        }
        if (!principal.isAdmin && !principal.allowedDbs.includes(db)) {
          recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, source: "ws", statusCode: 403, code: "WS_DB_FORBIDDEN", message: "WS rejected: token '" + principal.name + "' allowed DBs [" + principal.allowedDbs.join(",") + "] does not include DB " + db, path: urlObj.pathname, method: "WS", ip });
          return safeFail("403 Forbidden");
        }
        const existingSet = clientSocketsByTokenHash.get(principal.cacheKey);
        const liveMaxWsPerToken = (principal && Number(principal.maxWsPerToken) > 0)
          ? Number(principal.maxWsPerToken)
          : (Number(runtimeConfig.get("maxWsPerToken")) || MAX_WS_PER_TOKEN);
        if (existingSet && existingSet.size >= liveMaxWsPerToken) return safeFail("429 Too Many Requests");
        const liveMaxWsPerOwner = Number(runtimeConfig.get("maxWsPerOwner")) || 500;
        let ownerWsCount = 0;
        for (const s of clientSocketsByConnId.values()) {
          if (s && s.tokenMeta && String(s.tokenMeta.ownerId) === String(principal.ownerId)) ownerWsCount++;
        }
        if (ownerWsCount >= liveMaxWsPerOwner) return safeFail("429 Too Many Requests");

        clientWss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", () => {});
          const nowMs = Date.now();
          ws.tokenMeta = {
            connId: "conn_" + randomHex(6), principal, tokenHash: principal.cacheKey, tokenPrefix: principal.tokenPrefix || "",
            ownerId: principal.ownerId, nodeId: principal.nodeId, name: principal.name, role: principal.role, db,
            app: String(urlObj.searchParams.get("app") || principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "ws",
            sdkVersion: String(urlObj.searchParams.get("sdk") || req.headers["x-redrelay-sdk"] || "custom").slice(0, 24),
            ip, connectedAt: new Date(nowMs).toISOString(), connectedAtMs: nowMs, lastActivityAt: new Date(nowMs).toISOString(),
            reqCount: 0, getCount: 0, setCount: 0, errorCount: 0, recentRtts: [], inFlight: 0, pendingAgentReqIds: new Set(),
            lastWsPingMs: null, pingCount: 0, lastPingAt: null, pingHistory: [], bytesIn: 0, bytesOut: 0, lastCmd: ""
          };
          trackClientSocket(ws, principal.cacheKey, principal.nodeId);
          clientWss.emit("connection", ws, req);
        });
      } catch { safeFail("500 Internal Server Error"); }
      return;
    }
    safeFail("404 Not Found");
  });

  // --- Agent Socket Lifecycle (P0-2 FIXED: SYNCHRONOUS listeners BEFORE any DB work!) ---
  agentWss.on("connection", (ws) => {
    ws.on("error", () => {});
    try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}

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

    // Attach ALL event listeners synchronously FIRST so zero early frames or errors are ever missed!
    ws.on("pong", () => {
      record.missedPongs = 0; record.healthy = true; record.lastHeartbeatAt = new Date().toISOString();
      if (record.pingSentAtMs !== null) {
        const sampleRtt = Math.max(0.1, performance.now() - record.pingSentAtMs);
        record.pingSentAtMs = null;
        record.ewmaRttMs = record.ewmaRttMs === null ? sampleRtt : (0.3 * sampleRtt + 0.7 * record.ewmaRttMs);
      }
    });

    ws.on("close", () => cleanupNodeRecord(record, "Edge node disconnected"));

    ws.on("message", (raw) => {
      record.missedPongs = 0; record.healthy = true; record.lastHeartbeatAt = new Date().toISOString();
      let msg; try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      // Non-response frame flood cap: telemetry/audit/hello frames trigger
      // broadcast + alert evaluation, so a compromised node cannot spin
      // hub CPU with them. Response frames are bounded by pending requests.
      if (msg.type !== "response") {
        const fNow = Date.now();
        if (!record._frameWindow || fNow - record._frameWindow.start >= 60000) record._frameWindow = { start: fNow, count: 0 };
        record._frameWindow.count++;
        if (record._frameWindow.count > 600) return;
      }

      if (msg.type === "hub_pong") {
        if (record.pingSentAtMs !== null) {
          const sampleRtt = Math.max(0.1, performance.now() - record.pingSentAtMs);
          record.pingSentAtMs = null;
          record.ewmaRttMs = record.ewmaRttMs === null ? sampleRtt : (0.3 * sampleRtt + 0.7 * record.ewmaRttMs);
        }
        return;
      }
      if (msg.type === "agent_heartbeat") {
        record.missedPongs = 0;
        record.healthy = true;
        record.lastHeartbeatAt = new Date().toISOString();
        const dm = mergeDeviceMetaFromMsg(msg, record.deviceMeta);
        if (dm) record.deviceMeta = dm;
        if (typeof msg.appVersion === "string" && msg.appVersion.trim()) record.appVersion = msg.appVersion.trim().slice(0, 32);
        if (typeof msg.appVersionCode === "number") record.appVersionCode = Math.round(msg.appVersionCode);
        sendAgentControlFrame(record, { type: "agent_heartbeat_ack", ts: msg.ts || Date.now() });
        return;
      }
      if (msg.type === "github_clean_exit") { record.intentionalDisconnect = true; return; }
      if (msg.type === "github_rotation_imminent") {
        if (typeof relayLifecycleHooks.onRotationImminent === "function") { try { relayLifecycleHooks.onRotationImminent(record, msg); } catch {} }
        return;
      }

      if (msg.type === "response" && msg.reqId) {
        const p = record.pending.get(msg.reqId); if (!p) return;
        clearTimeout(p.timer); releasePendingBytes(record, p); record.pending.delete(msg.reqId);
        const hubAgentRttMs = Number((performance.now() - p.tHubSend).toFixed(2));
        record.ewmaRttMs = record.ewmaRttMs === null ? hubAgentRttMs : (0.2 * hubAgentRttMs + 0.8 * record.ewmaRttMs);

        if (msg.ok) {
          const data = msg.data || {}, t = data.timings || {};
          const rMs = typeof t.redis_ms === "number" ? t.redis_ms : (typeof data.ms === "number" ? data.ms : null);
          const aMs = typeof t.agent_processing_ms === "number" ? t.agent_processing_ms : null;
          const qMs = typeof t.agent_queue_wait_ms === "number" ? t.agent_queue_wait_ms : null;
          recordNodeMetric(ws.nodeId, { ok: true, opType: p.opType, hubProcessingMs: p.hubPreSendMs, hubQueueWaitMs: qMs, hubAgentRttMs, redisMs: rMs, agentMs: aMs, correlationId: p.correlationId });
          p.resolve({ ...data, correlationId: p.correlationId, timings: { redis_ms: rMs, agent_queue_wait_ms: qMs, agent_processing_ms: aMs, hub_processing_ms: p.hubPreSendMs, hub_agent_rtt_ms: hubAgentRttMs } });
        } else {
          const isTimeout = msg.code === 504;
          recordNodeMetric(ws.nodeId, { ok: false, failureKind: isTimeout ? "timeout" : "error", opType: p.opType, hubAgentRttMs: isTimeout ? hubAgentRttMs : null, correlationId: p.correlationId });
          const rejectErr = Object.assign(new Error(msg.error || "Node error"), { statusCode: msg.code || 500 });
          if (msg.errCode) rejectErr.code = String(msg.errCode);
          p.reject(rejectErr);
        }
        return;
      }

      if (msg.type === "agent_hello") {
        record.missedPongs = 0;
        record.healthy = true;
        record.lastHeartbeatAt = new Date().toISOString();
        if (msg.agentVersion) record.agentVersion = msg.agentVersion;
        const patch = { agentVersion: record.agentVersion, lastSeenAt: new Date() };
        const dm = mergeDeviceMetaFromMsg(msg, record.deviceMeta);
        if (dm) {
          record.deviceMeta = dm;
          patch.deviceMeta = dm;
        }
        if (typeof msg.appVersion === "string" && msg.appVersion.trim()) {
          record.appVersion = msg.appVersion.trim().slice(0, 32);
          patch.appVersion = record.appVersion;
        }
        if (typeof msg.appVersionCode === "number" && Number.isFinite(msg.appVersionCode)) {
          record.appVersionCode = Math.round(msg.appVersionCode);
          patch.appVersionCode = record.appVersionCode;
        }
        if (typeof msg.runtimeType === "string" && msg.runtimeType.trim()) {
          record.runtimeType = msg.runtimeType.trim();
        }
        if (typeof relayLifecycleHooks.onAgentHelloBlockCheck === "function") {
          const blockRes = relayLifecycleHooks.onAgentHelloBlockCheck(record, msg);
          if (blockRes && blockRes.blocked) {
            sendAgentControlFrame(record, { type: "admin_command", command: "device_blocked", reason: blockRes.reason || "Blocked by administrator" });
            try { ws.close(4403, blockRes.reason || "Blocked by administrator"); } catch {}
            return;
          }
        }
        if (typeof msg.deviceFingerprint === "string" && /^[a-f0-9]{64}$/i.test(msg.deviceFingerprint.trim())) {
          patch.deviceFingerprint = msg.deviceFingerprint.trim().toLowerCase();
        }
        if (typeof msg.meshPubKey === "string" && msg.meshPubKey.trim()) {
          relayRegistry.setNodeMeshMetadata(ws.nodeId, {
            meshPubKey: msg.meshPubKey.trim(),
            lanIps: Array.isArray(msg.lanIps) ? msg.lanIps : undefined,
            lanEndpoints: Array.isArray(msg.lanEndpoints) ? msg.lanEndpoints : undefined,
            ipv6Addr: typeof msg.ipv6Addr === "string" ? msg.ipv6Addr : undefined,
            webrtc: typeof msg.webrtc === "boolean" ? msg.webrtc : undefined
          });
          patch.meshPubKey = relayRegistry.getNodeMeshPubKey(ws.nodeId) || "";
        }
        if (msg.profile) patch.profile = msg.profile;
        if (msg.runtimeType) patch.runtimeType = msg.runtimeType;
        const rawOrigin = String(msg.clientOrigin || (msg.profile && (msg.profile.clientSource || msg.profile.origin)) || "").toLowerCase();
        const isAndroidNative = rawOrigin === "android_app" || (msg.profile && (msg.profile.appPackage === "com.redrelay.android" || msg.profile.platformType === "android_native")) || String(record.agentVersion || "").toLowerCase().includes("android");
        if (isAndroidNative) patch.clientOrigin = "android_app";
        else if (msg.runtimeType === "github") patch.clientOrigin = "github_runner";
        else if (msg.runtimeType === "render") patch.clientOrigin = "render_cloud";
        else if (msg.runtimeType === "pc") patch.clientOrigin = "pc_cli";
        else if (msg.runtimeType === "termux") patch.clientOrigin = "termux_cli";
        if (msg.cloudMeta && typeof msg.cloudMeta === "object") {
          const allowedCloudFields = [
            "provider", "serviceId", "serviceName", "region", "externalUrl", "ip",
            "repo", "workflow", "runId", "runUrl", "slotId", "maxRuntimeMin", "endsAt",
            "workflowRunId", "canonicalNodeId"
          ];
          for (const fk of allowedCloudFields) {
            if (msg.cloudMeta[fk] !== undefined && msg.cloudMeta[fk] !== "") {
              patch["cloudMeta." + fk] = msg.cloudMeta[fk];
            }
          }
          if (msg.runtimeType === "render" && msg.cloudMeta.keepAliveUrl) {
            validateRenderKeepAliveUrl(msg.cloudMeta.keepAliveUrl).then((safeUrl) => {
              if (safeUrl) {
                const existingPing = getCloudPingState(ws.nodeId);
                if (!existingPing || !existingPing.keepAliveUrl) {
                  Node.updateOne({ nodeId: ws.nodeId }, { $set: { "cloudMeta.keepAliveUrl": safeUrl } }).catch(() => {});
                  registerCloudKeepAlive(ws.nodeId, ws.ownerId, safeUrl, "render");
                }
                const stNow = getCloudPingState(ws.nodeId);
                if (stNow && !stNow.paused) {
                  setTimeout(() => pingRenderNodeNow(ws.nodeId).catch(() => {}), 4000).unref();
                }
              }
            }).catch(() => {});
          }
        }
        Node.updateOne({ nodeId: ws.nodeId }, { $set: patch }).catch(() => {});
        // Sync owner's BYO-MongoDB backup config ONLY to this authenticated Edge Node.
        resolveOwnerBackupConfig(ws.ownerId)
          .then((backupCfg) => {
            if (activeNodes.get(ws.nodeId) === record) {
              sendBackupConfigSyncToRecord(record, backupCfg, ws.nodeId);
            }
          })
          .catch(() => {});
        return;
      }

      if (msg.type === "telemetry") {
        record.lastTelemetry = msg.hardware || null; record.lastRedis = msg.redis || null;
        const dmTel = mergeDeviceMetaFromMsg(msg, record.deviceMeta);
        if (dmTel) record.deviceMeta = dmTel;
        const rOk = msg.redisHealthy !== undefined
          ? Boolean(msg.redisHealthy)
          : (msg.hardware && msg.hardware.redisHealthy !== undefined ? Boolean(msg.hardware.redisHealthy) : Boolean(msg.redis && !msg.redis.error));
        record.redisHealthy = rOk;
        record.unhealthyRedisStreak = rOk ? 0 : ((record.unhealthyRedisStreak || 0) + 1);
        const aliases = listLogicalNodesRoutedTo(ws.nodeId, ws.ownerId);
        const viewerOnline = hasSseViewers(ws.ownerId, ws.nodeId) || aliases.some((aid) => hasSseViewers(ws.ownerId, aid));
        const latStats = viewerOnline ? getLatencyStats(ws.nodeId) : null;
        if (viewerOnline) {
          broadcastToOwner(ws.ownerId, "telemetry", { nodeId: ws.nodeId, hardware: record.lastTelemetry, redis: record.lastRedis, latency: latStats, lastHeartbeatAt: record.lastHeartbeatAt }, ws.nodeId);
          for (const aid of aliases) {
            if (hasSseViewers(ws.ownerId, aid)) {
              broadcastToOwner(ws.ownerId, "telemetry", { nodeId: aid, hardware: record.lastTelemetry, redis: record.lastRedis, latency: latStats, lastHeartbeatAt: record.lastHeartbeatAt }, aid);
            }
          }
        }
        const evalLat = latStats || getLatencyStats(ws.nodeId);
        const triggered = evaluateAlertConditions({ telemetry: record.lastTelemetry, redis: record.lastRedis, latency: evalLat, pendingQueueDepth: record.pending.size, reconnectsIn5m: (nodeReconnectHistory.get(ws.nodeId) || []).length, alertConfig: record.alertConfig });
        for (const spec of triggered) raiseOrUpdateAlert(ws.ownerId, ws.nodeId, spec, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(ws.ownerId, "alert", a, ws.nodeId), record.alertConfig);
        autoResolveClearedAlerts(ws.ownerId, ws.nodeId, triggered.map((t) => t.code)).catch(() => {});
        if (typeof relayLifecycleHooks.onNodeTelemetry === "function") { try { relayLifecycleHooks.onNodeTelemetry(record); } catch {} }

        const nowMs = Date.now();
        if (nowMs - record.lastDbPersistMs >= 60000) {
          record.lastDbPersistMs = nowMs;
          Node.updateOne({ nodeId: ws.nodeId }, { $set: { lastTelemetry: record.lastTelemetry, lastRedisSummary: record.lastRedis, deviceMeta: record.deviceMeta || null, lastSeenAt: new Date(), status: "online" } }).catch(() => {});
          if (record.lastRedis && Array.isArray(record.lastRedis.dbs)) {
            for (const dbItem of record.lastRedis.dbs) {
              if (dbItem.keys > 0 || dbItem.db === 0) syncDatabaseRecord({ ownerId: ws.ownerId, nodeId: ws.nodeId, dbIndex: dbItem.db, keyCount: dbItem.keys, expiringCount: dbItem.expires });
            }
          }
        }
        return;
      }

      if (msg.type === "audit_event" && msg.line) {
        broadcastToOwner(ws.ownerId, "audit", { nodeId: ws.nodeId, line: msg.line }, ws.nodeId);
        for (const aid of listLogicalNodesRoutedTo(ws.nodeId, ws.ownerId)) {
          broadcastToOwner(ws.ownerId, "audit", { nodeId: aid, line: msg.line }, aid);
        }
        return;
      }

      if (msg.type === "relay_integrity_violation") {
        relayRegistry.handleIntegrityViolation(msg, ws.nodeId).then((out) => {
          broadcastToOwner(ws.ownerId, "relay_integrity_violation", { nodeId: ws.nodeId, relayId: msg.relayId, reason: msg.reason, quarantined: Boolean(out && out.quarantined) }, ws.nodeId);
        }).catch(() => {});
        return;
      }

      if (msg.type === "webrtc_offer" || msg.type === "webrtc_answer" || msg.type === "webrtc_ice" || msg.type === "webrtc_reject") {
        relayRegistry.forwardWebRtcSignal("node", ws.nodeId, msg, { ownerId: ws.ownerId });
        return;
      }
      if (msg.type === "mesh_endpoints_update") {
        relayRegistry.setNodeMeshMetadata(ws.nodeId, {
          meshPubKey: typeof msg.meshPubKey === "string" ? msg.meshPubKey.trim() : undefined,
          lanIps: Array.isArray(msg.lanIps) ? msg.lanIps : undefined,
          lanEndpoints: Array.isArray(msg.lanEndpoints) ? msg.lanEndpoints : undefined,
          ipv6Addr: typeof msg.ipv6Addr === "string" ? msg.ipv6Addr : undefined,
          webrtc: typeof msg.webrtc === "boolean" ? msg.webrtc : undefined
        });
        return;
      }

      if (msg.type === "direct_peer_status" && msg.peerSessionId) {
        const existing = directPeerService._sessionsById.get(String(msg.peerSessionId));
        if (existing && (existing.activeNodeId === ws.nodeId || existing.logicalNodeId === ws.nodeId)) {
          directPeerService.updateSessionStatus(existing.peerSessionId, String(msg.status || "closed"), { reason: msg.reason });
          broadcastToOwner(ws.ownerId, "direct_peer_status", { nodeId: ws.nodeId, peerSessionId: existing.peerSessionId, status: existing.status, reason: msg.reason || "" }, ws.nodeId);
        }
        return;
      }

      if (msg.type === "direct_peer_sessions") {
        const cleaned = directPeerService.recordDirectPeerSessions(ws.nodeId, ws.ownerId, msg.sessions);
        broadcastToOwner(ws.ownerId, "direct_peer_sessions", { nodeId: ws.nodeId, sessions: cleaned }, ws.nodeId);
        for (const aid of listLogicalNodesRoutedTo(ws.nodeId, ws.ownerId)) {
          broadcastToOwner(ws.ownerId, "direct_peer_sessions", { nodeId: aid, sessions: cleaned }, aid);
        }
        return;
      }

      if (msg.type === "direct_peer_stats") {
        const snap = directPeerService.recordDirectPeerStats(ws.nodeId, ws.ownerId, msg);
        if (snap) {
          record.lastDirectPeerStats = snap;
          const aliases = listLogicalNodesRoutedTo(ws.nodeId, ws.ownerId);
          if (hasSseViewers(ws.ownerId, ws.nodeId)) {
            broadcastToOwner(ws.ownerId, "direct_peer_stats", snap, ws.nodeId);
          }
          for (const aid of aliases) {
            if (hasSseViewers(ws.ownerId, aid)) {
              broadcastToOwner(ws.ownerId, "direct_peer_stats", { ...snap, nodeId: aid }, aid);
            }
          }
        }
        return;
      }
    });

    // Perform async DB status update AFTER listeners are attached!
    Node.updateOne({ nodeId: ws.nodeId }, { $set: { status: "online", agentVersion: ws.agentVersion, lastSeenAt: new Date(), lastConnectedAt: new Date() }, $inc: { connectionCount: 1 } }).catch(() => {});
    if (recTimes.length <= 2) {
      // Sample connect audit logs when a phone is flapping to prevent Mongo write bloat
      recordAuditLog({ ownerId: ws.ownerId, nodeId: ws.nodeId, category: "DEVICE", action: "node_connected", level: "info", actor: "agent", ip: ws.agentIp, message: "Edge node connected online (agent v" + ws.agentVersion + ")" });
    }
    broadcastToOwner(ws.ownerId, "node_status", { nodeId: ws.nodeId, status: "online", agentVersion: ws.agentVersion });
    if (typeof relayLifecycleHooks.onNodeOnline === "function") {
      Promise.resolve().then(() => relayLifecycleHooks.onNodeOnline(record)).catch(() => {});
    }
    if (typeof relayLifecycleHooks.onGithubNodeOnline === "function") {
      Promise.resolve().then(() => relayLifecycleHooks.onGithubNodeOnline(record)).then((res) => {
        if (res && res.aborted && String(record.nodeId || "").startsWith("nd_ghr_") && activeNodes.get(record.nodeId) === record && record.ws && record.ws.readyState === 1 && res.statusCode !== 409) {
          const retryT = setTimeout(() => {
            if (activeNodes.get(record.nodeId) === record && record.ws && record.ws.readyState === 1) {
              Promise.resolve().then(() => relayLifecycleHooks.onGithubNodeOnline(record)).catch(() => {});
            }
          }, 3500);
          if (typeof retryT.unref === "function") retryT.unref();
        }
      }).catch(() => {});
    }
    autoResolveClearedAlerts(ws.ownerId, ws.nodeId, []).catch(() => {});

    if (recTimes.length >= 4) {
      raiseOrUpdateAlert(ws.ownerId, ws.nodeId, { code: "RECONNECT_SPIKE", severity: "warn", title: "Reconnection Spike", message: recTimes.length + " uplink reconnects in 5m" }, record.alertConfig && record.alertConfig.webhookUrl, (a) => broadcastToOwner(ws.ownerId, "alert", a, ws.nodeId));
    }
  });

  // --- Persistent Client App WebSocket Proxy ---
  clientWss.on("connection", (ws) => {
    try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
    const meta = ws.tokenMeta;
    // v10.5 (round 007) + v10.6 (round 008): every client frame (incl.
    // invalid-JSON / 429 early returns) goes through the shared
    // sendWsJsonWithTelemetry helper, the single meta.bytesOut writer
    // also used by server-initiated disconnect/revoke/notice frames.
    const sendClientFrame = (ws, meta, obj) => {
      return sendWsJsonWithTelemetry(ws, meta, obj);
    };
    ws.on("message", async (raw) => {
      const rawStr = raw.toString("utf8");
      const inBytes = Buffer.byteLength(rawStr, "utf8");
      meta.bytesIn = (meta.bytesIn || 0) + inBytes;
      publicTrafficCounters.bytesIn += inBytes;
      publicTrafficCounters.wsControlFrames++;
      _bucketPayloadSize(inBytes);
      // Frame-flood guard: ping/cancel/invalid-JSON frames bypass the token
      // rate limiter, so cap raw frames per socket per minute.
      const frameNow = Date.now();
      if (!meta._frameWindow || frameNow - meta._frameWindow.start >= 60000) meta._frameWindow = { start: frameNow, count: 0, bad: 0, pings: 0 };
      meta._frameWindow.count++;
      if (meta._frameWindow.count > 3000) { try { ws.close(4429, "Frame rate limit exceeded"); } catch {} return; }
      let msg; try { msg = JSON.parse(rawStr); } catch {
        meta._frameWindow.bad++;
        if (meta._frameWindow.bad > 60) { try { ws.close(4400, "Too many invalid frames"); } catch {} return; }
        return sendClientFrame(ws, meta, { id: null, ok: false, error: "Invalid JSON" });
      }
      const { id, correlationId, idempotencyKey, consistency, type, cmd, pipeline, atomic, timeoutMs, clientTs } = msg || {};
      meta.lastActivityAt = new Date().toISOString();
      if (type === "ping") {
        meta._frameWindow.pings++;
        if (meta._frameWindow.pings > 240) return;
        const nowTs = Date.now();
        meta.pingCount = (meta.pingCount || 0) + 1;
        meta.lastPingAt = new Date(nowTs).toISOString();
        if (Number.isFinite(Number(clientTs)) && nowTs >= Number(clientTs) && (nowTs - Number(clientTs)) < 15000) {
          const oneWayMs = Number(Math.max(0.2, nowTs - Number(clientTs)).toFixed(1));
          meta.lastWsPingMs = oneWayMs;
          if (!Array.isArray(meta.pingHistory)) meta.pingHistory = [];
          meta.pingHistory.unshift({ ts: meta.lastPingAt, ms: oneWayMs });
          if (meta.pingHistory.length > 16) meta.pingHistory.length = 16;
        }
        return sendClientFrame(ws, meta, { id, ok: true, type: "pong", serverTs: nowTs, receivedPingMs: meta.lastWsPingMs });
      }
      if (type === "cancel_req" && id) {
        if (meta.clientToAgentReqId && meta.clientToAgentReqId.has(String(id))) {
          const agReqId = meta.clientToAgentReqId.get(String(id));
          meta.clientToAgentReqId.delete(String(id));
          cancelPendingRequestOnNode(meta.nodeId, meta.ownerId, agReqId);
        }
        return;
      }
      if (type === "mesh_session_bind" && msg.sessionId) {
        if (!meta.meshSessionIds) meta.meshSessionIds = new Set();
        meta.meshSessionIds.add(String(msg.sessionId).slice(0, 64));
        meta.meshSessionId = String(msg.sessionId).slice(0, 64);
        return sendClientFrame(ws, meta, { id, correlationId, ok: true, type: "mesh_session_bound", sessionId: meta.meshSessionId });
      }
      if (type === "webrtc_offer" || type === "webrtc_answer" || type === "webrtc_ice") {
        relayRegistry.forwardWebRtcSignal("client", meta.meshSessionId || meta.connId, { ...msg, nodeId: msg.nodeId || meta.nodeId, sessionId: msg.sessionId || meta.meshSessionId }, { ownerId: meta.ownerId, tokenHash: meta.tokenHash });
        return;
      }
      if (type === "direct_peer_register") {
        try {
          if (!directPeerService.isEnabled()) {
            return sendClientFrame(ws, meta, {
              id, correlationId, ok: false, type: "direct_peer_registered", enabled: false,
              code: 503, errCode: "DIRECT_MODE_DISABLED", error: directPeerService.getDisabledReason()
            });
          }
          const activeRec = getActiveNodeForOwner(meta.nodeId, meta.ownerId);
          if (!activeRec) {
            return sendClientFrame(ws, meta, {
              id, correlationId, ok: false, type: "direct_peer_registered", enabled: true,
              code: 503, errCode: "NODE_OFFLINE", error: "Edge node is currently offline"
            });
          }
          const endpoint = await directPeerService.registerEndpoint({
            ownerId: meta.ownerId,
            tokenId: meta.principal.tokenId || (meta.principal.isAdmin ? "master_admin" : ""),
            directAcceptUrl: msg.directAcceptUrl
          });
          const epInfo = getAuthoritativeNodeEpoch(activeRec.nodeId);
          const { session, grant, connectFrame } = await directPeerService.createPeerSession({
            endpoint,
            principal: meta.principal,
            logicalNodeId: meta.nodeId,
            activeNodeId: activeRec.nodeId,
            fencingEpoch: epInfo.epoch,
            defaultDb: meta.db
          });
          if (!meta.directPeerSessionIds) meta.directPeerSessionIds = new Set();
          meta.directPeerSessionIds.add(session.peerSessionId);
          const dispatched = sendAgentControlFrame(activeRec, connectFrame);
          if (!dispatched) {
            directPeerService.revokeSession(session.peerSessionId, "Failed to dispatch to edge node");
            meta.directPeerSessionIds.delete(session.peerSessionId);
            return sendClientFrame(ws, meta, {
              id, correlationId, ok: false, type: "direct_peer_registered", enabled: true,
              code: 503, errCode: "DIRECT_DISPATCH_FAILED", error: "Failed to notify edge node for direct mode"
            });
          }
          const pub = directPeerService.getPublicKeyInfo();
          return sendClientFrame(ws, meta, {
            id, correlationId, ok: true, type: "direct_peer_registered", enabled: true,
            endpointId: endpoint.endpointId,
            peerSessionId: session.peerSessionId,
            acceptUrl: endpoint.acceptUrl,
            kid: pub.kid,
            publicKeyPem: pub.publicKeyPem,
            publicKeyJwk: pub.publicKeyJwk,
            issuer: pub.issuer,
            audience: pub.audience,
            expiresAt: grant.expiresAt,
            allowedDbs: session.allowedDbs,
            role: session.role,
            keyPrefix: session.keyPrefix,
            rateLimitPerMin: session.rateLimitPerMin,
            fencingEpoch: session.fencingEpoch,
            dnsTxtRequired: endpoint.dnsTxtRequired,
            dnsTxtVerified: endpoint.dnsTxtVerified
          });
        } catch (err) {
          return sendClientFrame(ws, meta, {
            id, correlationId, ok: false, type: "direct_peer_registered",
            enabled: directPeerService.isEnabled(),
            code: err.statusCode || 400,
            errCode: err.code || "DIRECT_REGISTER_FAILED",
            error: err.message || "Direct peer registration failed",
            dnsTxtRecord: err.dnsTxtRecord || undefined,
            dnsTxtToken: err.dnsTxtToken || undefined
          });
        }
      }
      if (type === "direct_peer_unregister") {
        const sid = String(msg.peerSessionId || "");
        if (sid && meta.directPeerSessionIds && meta.directPeerSessionIds.has(sid)) {
          meta.directPeerSessionIds.delete(sid);
          const rev = directPeerService.revokeSession(sid, msg.reason || "Client unregistered direct mode");
          if (rev) {
            const rec = activeNodes.get(rev.session.activeNodeId);
            if (rec) sendAgentControlFrame(rec, rev.revokeFrame);
          }
        }
        return sendClientFrame(ws, meta, { id, correlationId, ok: true, type: "direct_peer_unregistered", peerSessionId: sid });
      }

      const frameCost = Array.isArray(pipeline) && pipeline.length ? Math.min(pipeline.length, MAX_GATEWAY_PIPELINE_COMMANDS) : 1;
      if (!checkTokenRateLimit(meta.tokenHash, meta.principal.rateLimitPerMin, null, frameCost)) { meta.errorCount++; publicTrafficCounters.rateLimit429++; return sendClientFrame(ws, meta, { id, correlationId, ok: false, code: 429, error: "Token rate limit exceeded" }); }
      if (meta.inFlight >= 64) { meta.errorCount++; return sendClientFrame(ws, meta, { id, correlationId, ok: false, code: 429, error: "Client WS concurrency limit reached" }); }

      meta.inFlight++; meta.reqCount++;
      if (!meta.clientToAgentReqId) meta.clientToAgentReqId = new Map();
      let trackedReqId = null;
      const trackReq = (rid) => {
        trackedReqId = rid;
        meta.pendingAgentReqIds.add(rid);
        if (id !== undefined && id !== null) meta.clientToAgentReqId.set(String(id), rid);
      };
      const t0 = performance.now();

      try {
        // Optional per-frame DB selection (multiplexed fallback across DBs).
        let frameDb = meta.db;
        if (msg && msg.db !== undefined && msg.db !== null) {
          const parsedDb = parseStrictDbIndex(msg.db);
          if (parsedDb === null) throw Object.assign(new Error("Frame db must be an integer between 0 and 31"), { statusCode: 400 });
          if (!meta.principal.isAdmin && !meta.principal.allowedDbs.includes(parsedDb)) {
            throw Object.assign(new Error("Token is not allowed to access DB " + parsedDb), { statusCode: 403 });
          }
          frameDb = parsedDb;
        }
        if (Array.isArray(pipeline) && pipeline.length) {
          if (pipeline.length > MAX_GATEWAY_PIPELINE_COMMANDS) throw Object.assign(new Error("Pipeline exceeds max " + MAX_GATEWAY_PIPELINE_COMMANDS + " commands"), { statusCode: 400 });
          for (const item of pipeline) {
            if (!isValidRedisCommandArray(item)) throw Object.assign(new Error("Pipeline commands must be non-empty arrays of plain strings or finite numbers"), { statusCode: 400 });
            if (isReadonlyForbidden(meta.principal, item)) throw Object.assign(new Error("Readonly token cannot run mutating commands"), { statusCode: 403 });
            if (!checkKeyPrefixScope(meta.principal, item)) throw Object.assign(new Error("Pipeline violates token keyPrefix policy or invalid args"), { statusCode: 403 });
            const rng = checkCommandRangeSafety(item); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });
          }
          const runWork = () => executeCommandWithConsistency(meta.nodeId, meta.ownerId, {
            type: "redis_pipeline", correlationId, db: frameDb, commands: pipeline, atomic: Boolean(atomic), role: meta.role, sourceTag: "WS:" + meta.app + "@" + meta.ip
          }, { consistency, timeoutMs: clampGatewayTimeoutMs(timeoutMs, 8000, 1000, 30000), onReqId: trackReq });

          const out = idempotencyKey
            ? await wsIdempotencyMgr.run(meta.nodeId + ":" + meta.tokenHash.slice(0, 16) + ":wspipe:db" + frameDb + ":" + String(idempotencyKey).slice(0, 80), pipeline, runWork)
            : await runWork();

          meta.recentRtts.push(Number((performance.now() - t0).toFixed(2))); if (meta.recentRtts.length > 100) meta.recentRtts.shift();
          sendClientFrame(ws, meta, { id, correlationId: out.correlationId, ok: true, results: out.results, succeeded: out.succeeded, failed: out.failed, partialFailure: out.partialFailure, idempotentReplay: out.idempotentReplay, ms: out.ms, timings: out.timings });
          return;
        }

        if (Array.isArray(cmd) && cmd.length) {
          // v10.5 (round 007): validate shape before ANY branching
          // (PUBLISH/PUBSUB included) so nested objects/arrays or an
          // empty command head never reach publishToScope unvalidated.
          if (!isValidRedisCommandArray(cmd)) throw Object.assign(new Error("Command must be a non-empty array of plain strings or finite numbers"), { statusCode: 400 });
          const cu = String(cmd[0]).trim().toUpperCase();
          if (cu === "SUBSCRIBE" || cu === "UNSUBSCRIBE" || cu === "PSUBSCRIBE" || cu === "PUNSUBSCRIBE" || cu === "PUBLISH" || cu === "PUBSUB") {
            meta.lastCmd = cu;
            let psResult = null;
            if (cu === "SUBSCRIBE") psResult = subscribeSocket(ws, meta.ownerId, meta.nodeId, meta.principal, cmd.slice(1));
            else if (cu === "UNSUBSCRIBE") psResult = unsubscribeSocket(ws, cmd.slice(1));
            else if (cu === "PSUBSCRIBE") psResult = psubscribeSocket(ws, meta.ownerId, meta.nodeId, meta.principal, cmd.slice(1));
            else if (cu === "PUNSUBSCRIBE") psResult = punsubscribeSocket(ws, cmd.slice(1));
            else if (cu === "PUBLISH") {
              if (cmd.length < 3) throw Object.assign(new Error("PUBLISH requires channel and message"), { statusCode: 400 });
              psResult = publishToScope(meta.ownerId, meta.nodeId, meta.principal, cmd[1], cmd[2]);
            } else if (cu === "PUBSUB") {
              psResult = handlePubSubInfoCommand(meta.ownerId, meta.nodeId, meta.principal, cmd.slice(1));
            }
            const ms = Number((performance.now() - t0).toFixed(2));
            meta.recentRtts.push(ms); if (meta.recentRtts.length > 100) meta.recentRtts.shift();
            sendClientFrame(ws, meta, { id, correlationId, ok: true, result: psResult, ms, timings: { hub_processing_ms: ms, hub_agent_rtt_ms: 0, agent_processing_ms: 0, redis_ms: 0 } });
            return;
          }
          meta.lastCmd = cu;
          if (cu === "GET" || cu === "MGET") meta.getCount++; else if (cu === "SET" || cu === "MSET" || cu === "SETEX") meta.setCount++;
          if (isReadonlyForbidden(meta.principal, cmd)) throw Object.assign(new Error("Readonly token cannot run mutating commands"), { statusCode: 403 });
          if (!checkKeyPrefixScope(meta.principal, cmd)) throw Object.assign(new Error("Command violates token keyPrefix policy or invalid args"), { statusCode: 403 });
          const rng = checkCommandRangeSafety(cmd); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });

          const runWork = () => executeCommandWithConsistency(meta.nodeId, meta.ownerId, {
            type: "redis_cmd", correlationId, db: frameDb, cmd, role: meta.role, sourceTag: "WS:" + meta.app + "@" + meta.ip
          }, { consistency, timeoutMs: clampGatewayTimeoutMs(timeoutMs, 4000, 500, 15000), onReqId: trackReq });

          const out = idempotencyKey
            ? await wsIdempotencyMgr.run(meta.nodeId + ":" + meta.tokenHash.slice(0, 16) + ":ws:db" + frameDb + ":" + String(idempotencyKey).slice(0, 80), cmd, runWork)
            : await runWork();

          meta.recentRtts.push(Number((performance.now() - t0).toFixed(2))); if (meta.recentRtts.length > 100) meta.recentRtts.shift();
          sendClientFrame(ws, meta, { id, correlationId: out.correlationId, ok: true, result: out.result, cached: Boolean(out.cached), idempotentReplay: out.idempotentReplay, ms: out.ms, timings: out.timings });
          return;
        }
        meta.errorCount++;
        sendClientFrame(ws, meta, { id, correlationId, ok: false, code: 400, error: 'Send {"id":1,"cmd":["GET","key"]}' });
      } catch (err) {
        meta.errorCount++;
        sendClientFrame(ws, meta, { id, correlationId, ok: false, code: err.statusCode || 500, errCode: err.code || "REDRELAY_REQUEST_FAILED", error: err.message });
      } finally { meta.inFlight--; if (trackedReqId) meta.pendingAgentReqIds.delete(trackedReqId); if (id !== undefined && id !== null && meta.clientToAgentReqId) meta.clientToAgentReqId.delete(String(id)); }
    });

    ws.on("close", () => {
      for (const reqId of Array.from(meta.pendingAgentReqIds)) cancelPendingRequestOnNode(meta.nodeId, meta.ownerId, reqId);
      meta.pendingAgentReqIds.clear();
      if (meta.directPeerSessionIds && meta.directPeerSessionIds.size) {
        for (const sid of Array.from(meta.directPeerSessionIds)) {
          const rev = directPeerService.revokeSession(sid, "Client Hub WS closed");
          if (rev) {
            const rec = activeNodes.get(rev.session.activeNodeId);
            if (rec) sendAgentControlFrame(rec, rev.revokeFrame);
          }
        }
        meta.directPeerSessionIds.clear();
      }
      untrackClientSocket(ws);
    });
    ws.on("error", () => {});
  });

  // 1. Single lightweight WS protocol ping every 5s (tolerates mobile 4G/5G jitter: unhealthy at 10s, terminate at 20s)
  setInterval(() => {
    for (const [, rec] of activeNodes.entries()) {
      if (rec.missedPongs >= 4) {
        try { rec.ws.terminate(); } catch {}
        cleanupNodeRecord(rec, "Agent 5s heartbeat timeout (4 misses)");
        continue;
      }
      if (rec.missedPongs >= 2) rec.healthy = false;
      rec.missedPongs++;
      rec.pingSentAtMs = performance.now();
      try { rec.ws.ping(); } catch {}
    }
  }, 5000).unref();

  // 2. Background 60s housekeeping + non-blocking token revalidation + batched token usage flush
  let tickCount = 0;
  setInterval(async () => {
    tickCount++;
    const now = Date.now();
    wsIdempotencyMgr.cleanup();
    directPeerService.cleanupExpired();
    for (const [k, v] of wsTicketStore.entries()) if (now > v.expiresAt) wsTicketStore.delete(k);
    for (const [k, v] of authCache.entries()) if (now > v.expiresAt) authCache.delete(k);
    for (const [k, v] of gatewayAuthFailByIp.entries()) if (now > v.resetAt) gatewayAuthFailByIp.delete(k);
    for (const [k, v] of agentAuthThrottleByIp.entries()) if (now > v.resetAt) agentAuthThrottleByIp.delete(k);
    for (const [k, v] of tokenRateBuckets.entries()) if (now - v.lastRefillMs > 600000) tokenRateBuckets.delete(k);
    for (const [nid, b] of nodeMetricsMap.entries()) if (!activeNodes.has(nid) && now - b.lastTouchedMs > 3600000) nodeMetricsMap.delete(nid);
    for (const [nid, times] of nodeReconnectHistory.entries()) {
      const kept = (times || []).filter((t) => now - t < 5 * 60 * 1000);
      if (kept.length) nodeReconnectHistory.set(nid, kept); else nodeReconnectHistory.delete(nid);
    }
    for (const [h] of tokenHashAliases.entries()) if (!authCache.has(h) && !clientSocketsByTokenHash.has(h)) tokenHashAliases.delete(h);
    if (wsTicketStore.size > 10000) { for (const k of Array.from(wsTicketStore.keys()).slice(0, wsTicketStore.size - 10000)) wsTicketStore.delete(k); }

    // Flush batched token usage counts every 5 minutes (cuts Mongo writes by >95%!)
    if (tickCount % 5 === 0 && tokenUsageBuffer.size > 0) {
      const batch = Array.from(tokenUsageBuffer.entries());
      tokenUsageBuffer.clear();
      const ops = batch.map(([tokenHash, info]) => ({
        updateOne: { filter: { tokenHash }, update: { $inc: { usageCount: info.count }, $set: { lastUsedAt: info.lastUsedAt } } }
      }));
      ApiToken.bulkWrite(ops, { ordered: false }).catch(() => {});
    }

    for (const [tokHash, sockSet] of Array.from(clientSocketsByTokenHash.entries())) {
      if (!sockSet || !sockSet.size) continue;
      const fresh = await fetchPrincipalFromDb([tokHash]).catch(() => undefined);
      if (fresh === undefined) continue;
      if (!fresh) { revokeTokenSessions(tokHash, "Token revoked", 4401); continue; }
      for (const ws of Array.from(sockSet)) {
        const m = ws.tokenMeta;
        if (m && (fresh.role !== m.role || (!fresh.isAdmin && !fresh.allowedDbs.includes(m.db)) || (!fresh.isAdmin && !isIpAllowedForToken(m.ip, fresh.allowedIps)))) {
          try { ws.close(4408, "Token permissions changed"); } catch {}
          untrackClientSocket(ws);
        } else if (m) {
          m.principal = fresh;
          if (fresh.nodeId && fresh.nodeId !== m.nodeId) {
            const oldSet = clientSocketsByNodeId.get(m.nodeId);
            if (oldSet) { oldSet.delete(ws); if (!oldSet.size) clientSocketsByNodeId.delete(m.nodeId); }
            m.nodeId = fresh.nodeId;
            if (!clientSocketsByNodeId.has(fresh.nodeId)) clientSocketsByNodeId.set(fresh.nodeId, new Set());
            clientSocketsByNodeId.get(fresh.nodeId).add(ws);
          }
        }
      }
    }
  }, 60000).unref();
}

module.exports = {
  activeNodes, hotCache, directPeerService, relayRegistry, federationManager, sendBackupConfigSyncToRecord, syncBackupConfigToOwnerNodes, rotateDirectPeersForFailover, clientSocketsByTokenHash, clientSocketsByNodeId, trackClientSocket, untrackClientSocket,
  listClientConnections, disconnectClientConnection, disconnectMatchingClientConnections, repointClientSocketsInPlace, getPubSubStats, pingClientConnection, broadcastNoticeToNodeClients, setNodeIpFirewall, getNodeIpFirewall, evaluateNodeIpFirewall, classifyClientIp, revokeTokenSessions, revokeNodeClientSessions,
  resolveGatewayBearer, invalidateAuthCache, checkTokenRateLimit, checkKeyPrefixScope, isIpAllowedForToken, checkCommandRangeSafety, isMutatingCommand, isReadonlyForbidden,
  areAllArgsPrimitives, isValidRedisCommandArray, extractCommandKeys, sendWsJsonWithTelemetry, sendAgentControlFrame, keyMatchesPrefixStrict, parseSetTtlMs,
  MAX_GATEWAY_PIPELINE_COMMANDS, MAX_WS_PER_TOKEN, parsePositiveIntEnv, parseStrictDbIndex, clampGatewayTimeoutMs, validateAgentSettingsPatch,
  isGatewayIpBlocked, recordGatewayAuthFail, issueWsTicket, consumeWsTicket,
  recordNodeMetric, getLatencyStats, resetMetricsForTest, clearNodeAlertMetrics, renderPrometheusMetrics, getPublicHubTelemetry, recordPublicTrafficEvent,
  executeCommandWithConsistency, gracefulShutdownRelay, attachWebSockets, sendToNode,
  disconnectNode, getActiveNodeForOwner, registerOwnerSse,
  validateRenderKeepAliveUrl, registerCloudKeepAlive, unregisterCloudKeepAlive, pingRenderNodeNow, getCloudPingState, setCloudKeepAliveOptions, listCloudPingStatesForOwner, clampCloudPingIntervalMs,
  broadcastToOwner, registerOwnerBroadcastListener, setAppWsUpgradeHandler, setAppWsShutdownHandler, registerLifecycleHooks, setNodeFailoverRoute, getNodeFailoverRoute, resolveEffectiveNodeId, isExplicitNodeAuthorizedForPrincipal, getFailoverRouteChain, listLogicalNodesRoutedTo, setRelayBootReady, isRelayBootReady, stopCloudPingLoop, setAuthoritativeNodeEpoch, getAuthoritativeNodeEpoch, setDbRegistryResolver, getDbRegistryResolver
};
