"use strict";

const {
  activeNodes,
  getActiveNodeForOwner,
  resolveEffectiveNodeId,
  getNodeFailoverRoute,
  getLatencyStats
} = require("./relay");

const DEFAULT_HEARTBEAT_STALE_MS = Math.max(15000, Number(process.env.ADMIN_HEARTBEAT_STALE_MS || 90000));
const DEFAULT_PROBE_STALE_MS = Math.max(30000, Number(process.env.ADMIN_REDIS_PROBE_STALE_MS || 5 * 60 * 1000));

const redisProbeCache = new Map();
const githubSyncCache = new Map();

function normalizeGithubWorkflowState(runDoc) {
  if (!runDoc) {
    return {
      state: "unknown",
      rawStatus: null,
      conclusion: "",
      workflowRunId: null,
      githubRunId: null,
      runUrl: "",
      lastKeysCount: 0,
      startedAt: null,
      endedAt: null,
      errorMessage: "",
      isStale: true
    };
  }
  const raw = String(runDoc.status || "").toLowerCase().trim();
  const concl = String(runDoc.conclusion || "").toLowerCase().trim();
  let state = "unknown";

  if (raw === "created") state = "created";
  else if (raw === "dispatching") state = "dispatching";
  else if (raw === "dispatched") state = "dispatched";
  else if (raw === "queued") state = "queued";
  else if (["running", "connected", "hydrating", "verified", "active", "rotating", "in_progress"].includes(raw)) state = "running";
  else if (raw === "cancelled" || concl === "cancelled") state = "cancelled";
  else if (raw === "timed_out" || concl === "timed_out") state = "timed_out";
  else if (raw === "expired") state = "expired";
  else if (raw === "failed" || ["failure", "startup_failure", "action_required"].includes(concl)) state = "failed";
  else if (["ended", "retired", "termination_confirmed", "completed"].includes(raw)) {
    if (concl === "success" || (!concl && raw === "ended")) state = "completed_success";
    else if (concl === "cancelled") state = "cancelled";
    else if (concl === "timed_out") state = "timed_out";
    else state = "failed";
  }

  const now = Date.now();
  const plannedEndMs = runDoc.plannedEndsAt ? new Date(runDoc.plannedEndsAt).getTime() : 0;
  const isActivePhase = ["created", "dispatching", "dispatched", "queued", "running"].includes(state);
  const isStale = Boolean(isActivePhase && plannedEndMs && now > plannedEndMs + 15 * 60 * 1000);

  return {
    state,
    rawStatus: raw || null,
    conclusion: runDoc.conclusion || "",
    workflowRunId: runDoc.workflowRunId || null,
    githubRunId: runDoc.githubRunId || null,
    runUrl: runDoc.runUrl || "",
    lastKeysCount: Number(runDoc.lastKeysCount || 0),
    startedAt: runDoc.startedAt || null,
    endedAt: runDoc.endedAt || null,
    errorMessage: runDoc.errorMessage || "",
    isStale
  };
}

function recordRedisProbeResult(nodeId, info) {
  if (!nodeId) return;
  const p = info || {};
  redisProbeCache.set(String(nodeId), {
    ok: Boolean(p.ok),
    latencyMs: typeof p.latencyMs === "number" ? Number(p.latencyMs.toFixed(2)) : null,
    probedAt: new Date().toISOString(),
    error: p.error ? String(p.error).slice(0, 240) : null,
    source: p.source || "admin_probe"
  });
  if (redisProbeCache.size > 500) {
    const oldest = redisProbeCache.keys().next().value;
    if (oldest) redisProbeCache.delete(oldest);
  }
}

function recordGithubSyncStatus(ownerId, patch) {
  if (!ownerId) return;
  const key = String(ownerId);
  const prev = githubSyncCache.get(key) || {
    lastSyncAt: null,
    lastSyncError: null,
    rateLimitRemaining: null,
    rateLimitResetAt: null,
    rateLimitBackoffUntil: null
  };
  githubSyncCache.set(key, Object.assign({}, prev, patch || {}));
  if (githubSyncCache.size > 500) {
    const oldest = githubSyncCache.keys().next().value;
    if (oldest) githubSyncCache.delete(oldest);
  }
}

function getGithubSyncStatus(ownerId) {
  return githubSyncCache.get(String(ownerId || "")) || {
    lastSyncAt: null,
    lastSyncError: null,
    rateLimitRemaining: null,
    rateLimitResetAt: null,
    rateLimitBackoffUntil: null
  };
}

function resolveNodeStatus(nodeDoc, ownerId, opts) {
  const o = opts || {};
  const nowMs = Number(o.nowMs || Date.now());
  const hbThresholdMs = Math.max(10000, Number(o.heartbeatThresholdMs || DEFAULT_HEARTBEAT_STALE_MS));
  const probeThresholdMs = Math.max(15000, Number(o.probeThresholdMs || DEFAULT_PROBE_STALE_MS));
  const oid = String(ownerId || (nodeDoc && nodeDoc.ownerId) || "");
  const logicalNodeId = String((nodeDoc && nodeDoc.nodeId) || "");
  const runtimeType = String((nodeDoc && nodeDoc.runtimeType) || "termux").toLowerCase();

  const effectiveNodeId = oid && logicalNodeId ? resolveEffectiveNodeId(logicalNodeId, oid) : logicalNodeId;
  const route = logicalNodeId ? getNodeFailoverRoute(logicalNodeId) : null;
  const failoverTarget = route ? route.targetNodeId : (effectiveNodeId && effectiveNodeId !== logicalNodeId ? effectiveNodeId : null);

  let live = oid && logicalNodeId ? getActiveNodeForOwner(logicalNodeId, oid) : null;
  if (!live && logicalNodeId) {
    const direct = activeNodes.get(logicalNodeId);
    if (direct && (!oid || String(direct.ownerId) === oid)) live = direct;
  }

  const wsOpen = Boolean(live && live.ws && live.ws.readyState === 1);
  const heartbeatAt = (wsOpen && live.lastHeartbeatAt) || (nodeDoc && nodeDoc.lastSeenAt) || null;
  const heartbeatMs = heartbeatAt ? new Date(heartbeatAt).getTime() : 0;
  const heartbeatAgeMs = heartbeatMs ? Math.max(0, nowMs - heartbeatMs) : null;
  const heartbeatFresh = Boolean(wsOpen && heartbeatAgeMs !== null && heartbeatAgeMs <= hbThresholdMs);

  let runtimeState = "disconnected";
  if (wsOpen && heartbeatFresh && live.healthy !== false) runtimeState = "connected";
  else if (wsOpen) runtimeState = "stale";

  const runtimeConnectionState = {
    state: runtimeState,
    wsOpen,
    heartbeatAt,
    heartbeatAgeMs,
    heartbeatThresholdMs: hbThresholdMs,
    logicalNodeId,
    effectiveNodeId,
    failoverTarget,
    ownerId: oid,
    agentVersion: (wsOpen && live.agentVersion) || (nodeDoc && nodeDoc.agentVersion) || "unknown",
    connectedAt: (wsOpen && live.connectedAt) || null,
    lastDisconnectAt: (nodeDoc && nodeDoc.lastDisconnectedAt) || null,
    lastDisconnectReason: (nodeDoc && nodeDoc.lastDisconnectReason) || null
  };

  const ghSync = getGithubSyncStatus(oid);
  const githubWorkflowState = (runtimeType === "github" || o.latestWorkflowRun)
    ? Object.assign(normalizeGithubWorkflowState(o.latestWorkflowRun || null), {
        lastSyncAt: ghSync.lastSyncAt,
        lastSyncError: ghSync.lastSyncError,
        rateLimitRemaining: ghSync.rateLimitRemaining,
        rateLimitResetAt: ghSync.rateLimitResetAt,
        rateLimitBackoffUntil: ghSync.rateLimitBackoffUntil
      })
    : null;

  const probe = redisProbeCache.get(logicalNodeId) || (effectiveNodeId ? redisProbeCache.get(effectiveNodeId) : null) || null;
  const probeAgeMs = probe && probe.probedAt ? Math.max(0, nowMs - new Date(probe.probedAt).getTime()) : null;
  const probeFresh = Boolean(probe && probeAgeMs !== null && probeAgeMs <= probeThresholdMs);

  const liveRedis = (wsOpen && live.lastRedis) ? live.lastRedis : null;
  const cachedRedis = (nodeDoc && (nodeDoc.lastRedisSummary || nodeDoc.lastRedis)) || null;
  const redisData = liveRedis || cachedRedis || null;
  const telemetrySource = liveRedis ? "live" : (cachedRedis ? "cached" : "unavailable");

  let redisState = "unknown";
  let lastError = (probe && !probe.ok) ? probe.error : null;
  if (probeFresh) {
    redisState = probe.ok ? "healthy" : "unhealthy";
  } else if (wsOpen && live.redisHealthy === false) {
    redisState = "unhealthy";
    lastError = lastError || "Agent telemetry reported local Redis unhealthy";
  } else if (wsOpen && live.redisHealthy === true && heartbeatFresh) {
    redisState = "healthy";
  } else if (wsOpen && liveRedis && !liveRedis.error && heartbeatFresh) {
    redisState = "degraded";
  } else if (!wsOpen) {
    redisState = "unknown";
  }

  const lat = getLatencyStats ? getLatencyStats(effectiveNodeId || logicalNodeId) : null;
  const redisHealth = {
    state: redisState,
    pingOk: probeFresh ? probe.ok : null,
    probeLatencyMs: probe ? probe.latencyMs : null,
    lastSuccessfulProbeAt: (probe && probe.ok) ? probe.probedAt : null,
    lastProbeAt: probe ? probe.probedAt : null,
    lastError,
    source: telemetrySource,
    totalKeys: redisData ? Number(redisData.totalKeys || 0) : null,
    usedMemoryBytes: redisData ? Number(redisData.usedMemoryBytes || 0) : null,
    maxMemoryHuman: (redisData && redisData.maxMemoryHuman) || (nodeDoc && nodeDoc.configSnapshot && nodeDoc.configSnapshot.maxmemory) || null,
    maxMemoryPolicy: (redisData && redisData.maxMemoryPolicy) || (nodeDoc && nodeDoc.configSnapshot && nodeDoc.configSnapshot.policy) || null,
    opsPerSec: redisData ? Number(redisData.opsPerSec || 0) : null,
    rttP95Ms: lat && lat.hub_agent_rtt_ms ? lat.hub_agent_rtt_ms.p95 : null
  };

  const statusSource = wsOpen
    ? (heartbeatFresh ? "live_uplink" : "stale_uplink")
    : (cachedRedis ? "persisted_cache" : "unavailable");
  const isStale = runtimeState === "stale" || (!wsOpen && Boolean(cachedRedis)) || Boolean(githubWorkflowState && githubWorkflowState.isStale);

  return {
    runtimeConnectionState,
    githubWorkflowState,
    redisHealth,
    heartbeatAt,
    heartbeatAgeMs,
    effectiveNodeId,
    failoverTarget,
    lastSuccessfulProbeAt: redisHealth.lastSuccessfulProbeAt,
    statusSource,
    observedAt: new Date(nowMs).toISOString(),
    isStale
  };
}

module.exports = {
  DEFAULT_HEARTBEAT_STALE_MS,
  DEFAULT_PROBE_STALE_MS,
  normalizeGithubWorkflowState,
  recordRedisProbeResult,
  recordGithubSyncStatus,
  getGithubSyncStatus,
  resolveNodeStatus,
  _clearCachesForTest: () => { redisProbeCache.clear(); githubSyncCache.clear(); }
};
