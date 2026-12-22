"use strict";

const { performance } = require("perf_hooks");
const { recordAuditLog } = require("./db-logger");
const {
  activeNodes, hotCache, sendToNode, getLatencyStats, resetMetricsForTest,
  renderPrometheusMetrics, getActiveNodeForOwner, resolveEffectiveNodeId, listClientConnections
} = require("./relay");

const PROBE_PROFILES = {
  ping_burst: {
    id: "ping_burst",
    label: "PING Burst (Pure RTT)",
    desc: "Measures raw Hub ↔ WSS ↔ Agent ↔ Redis round-trip with zero payload overhead",
    defaultSamples: 20,
    defaultConcurrency: 1,
    defaultPayloadBytes: 16
  },
  mixed_rw: {
    id: "mixed_rw",
    label: "Mixed SET + GET (50/50)",
    desc: "Alternates temporary EX-30 writes and reads to benchmark real application traffic",
    defaultSamples: 20,
    defaultConcurrency: 2,
    defaultPayloadBytes: 128
  },
  read_heavy: {
    id: "read_heavy",
    label: "Read-Heavy Cache (80/20)",
    desc: "Seeds a temporary probe key then executes 80% GET / 20% SET workload",
    defaultSamples: 30,
    defaultConcurrency: 4,
    defaultPayloadBytes: 256
  },
  write_heavy: {
    id: "write_heavy",
    label: "Write Throughput Stress",
    desc: "Sustained SET EX 30 writes with configurable payload size to test persistence impact",
    defaultSamples: 25,
    defaultConcurrency: 4,
    defaultPayloadBytes: 512
  },
  hash_ops: {
    id: "hash_ops",
    label: "Hash HSET / HGET Session",
    desc: "Benchmarks structured user session hash field mutations and reads",
    defaultSamples: 20,
    defaultConcurrency: 2,
    defaultPayloadBytes: 128
  },
  pipeline_batch: {
    id: "pipeline_batch",
    label: "5-Cmd Atomic Pipeline",
    desc: "Measures batched multi-command RTT over a single WebSocket frame",
    defaultSamples: 15,
    defaultConcurrency: 2,
    defaultPayloadBytes: 64
  }
};

// In-memory ring of last 20 probe runs per nodeId
const probeHistoryMap = new Map();

function pushProbeHistory(nodeId, runObj) {
  let list = probeHistoryMap.get(nodeId);
  if (!list) { list = []; probeHistoryMap.set(nodeId, list); }
  list.unshift(runObj);
  if (list.length > 20) list.length = 20;
}

function getProbeHistory(nodeId) {
  return (probeHistoryMap.get(nodeId) || []).slice();
}

function buildLatencyHistogram(samples) {
  const buckets = [
    { label: "<10ms", min: 0, max: 10, count: 0 },
    { label: "10–30ms", min: 10, max: 30, count: 0 },
    { label: "30–60ms", min: 30, max: 60, count: 0 },
    { label: "60–120ms", min: 60, max: 120, count: 0 },
    { label: "120–250ms", min: 120, max: 250, count: 0 },
    { label: "250ms+", min: 250, max: Infinity, count: 0 }
  ];
  for (const ms of samples || []) {
    const v = Number(ms);
    if (!Number.isFinite(v) || v < 0) continue;
    const hit = buckets.find((b) => v >= b.min && v < b.max) || buckets[buckets.length - 1];
    hit.count++;
  }
  return buckets.map(({ label, count }) => ({ label, count }));
}

function calcPerfStats(samples) {
  const sorted = (samples || []).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const pct = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
  const avg = Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2));
  const p50 = Number(pct(0.5).toFixed(2));
  const p95 = Number(pct(0.95).toFixed(2));
  const p99 = Number(pct(0.99).toFixed(2));
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    avg,
    p50,
    p95,
    p99,
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    jitterMs: Number(Math.max(0, p95 - p50).toFixed(2))
  };
}

function computePerfScore({ online, latency, redis }) {
  let score = 100;
  const insights = [];
  if (!online) {
    score -= 40;
    insights.push({ level: "warn", text: "Node offline — showing last persisted telemetry & historical metrics." });
  }
  const lat = latency || {};
  const rtt = lat.hub_agent_rtt_ms;
  if (rtt && typeof rtt.p95 === "number") {
    if (rtt.p95 > 300) { score -= 24; insights.push({ level: "crit", text: "High P95 RTT (" + rtt.p95 + "ms) — check mobile signal or Hub region." }); }
    else if (rtt.p95 > 120) { score -= 12; insights.push({ level: "warn", text: "Elevated P95 RTT (" + rtt.p95 + "ms) — consider enabling consistency='fast' HotCache." }); }
    else insights.push({ level: "ok", text: "Low-latency WSS link (P50 " + rtt.p50 + "ms / P95 " + rtt.p95 + "ms)." });
  }
  if (Number(lat.errorRatePct || 0) >= 5) {
    score -= 22;
    insights.push({ level: "crit", text: "Error rate is " + lat.errorRatePct + "% (" + (lat.timeoutCount || 0) + " timeouts, " + (lat.disconnectedCount || 0) + " disconnects)." });
  } else if (Number(lat.errorRatePct || 0) > 0) {
    score -= 6;
  }
  if (Number(lat.backpressureCount || 0) > 0) {
    score -= 10;
    insights.push({ level: "warn", text: lat.backpressureCount + " backpressure rejections observed — raise concurrency or pipeline writes." });
  }
  if (redis && redis.maxMemoryBytes > 0) {
    const pct = Math.round((redis.usedMemoryBytes / redis.maxMemoryBytes) * 100);
    if (pct >= 88) { score -= 14; insights.push({ level: "crit", text: "Redis RAM pressure at " + pct + "% (" + redis.usedMemoryHuman + "/" + redis.maxMemoryHuman + ")." }); }
  }
  if (redis && redis.hitRate != null && redis.hitRate < 75 && Number(redis.totalCommandsProcessed || 0) > 100) {
    score -= 6;
    insights.push({ level: "warn", text: "Cache hit ratio at " + redis.hitRate + "% — check key TTLs." });
  }
  if (!insights.length) insights.push({ level: "ok", text: "Run a Multi-Workload Probe or send SDK traffic to build live P50/P95 percentiles." });

  const clamped = Math.max(15, Math.min(100, Math.round(score)));
  const grade = clamped >= 90 ? "A+" : clamped >= 80 ? "A" : clamped >= 68 ? "B" : clamped >= 50 ? "C" : "D";
  return { score: clamped, grade, insights };
}

function getHotCacheSnapshot(nodeId) {
  const st = (hotCache && hotCache.stats) ? hotCache.stats : { hits: 0, misses: 0, invalidations: 0, staleSkips: 0, evictions: 0 };
  const nodeMap = (hotCache && hotCache.nodes && hotCache.nodes.get(nodeId)) ? hotCache.nodes.get(nodeId) : null;
  let nodeBytes = 0;
  if (nodeMap) {
    for (const v of nodeMap.values()) nodeBytes += Number(v && v.bytes ? v.bytes : 0);
  }
  const totalLookups = (st.hits || 0) + (st.misses || 0);
  return {
    nodeKeys: nodeMap ? nodeMap.size : 0,
    nodeBytes,
    maxKeysPerNode: (hotCache && hotCache.maxKeysPerNode) || 1000,
    globalBytes: (hotCache && hotCache.totalBytes) || 0,
    maxGlobalBytes: (hotCache && hotCache.maxTotalBytes) || (16 * 1024 * 1024),
    defaultTtlMs: (hotCache && hotCache.defaultTtlMs) || 15000,
    hits: st.hits || 0,
    misses: st.misses || 0,
    hitRatePct: totalLookups ? Number(((st.hits / totalLookups) * 100).toFixed(1)) : 100,
    invalidations: st.invalidations || 0,
    staleSkips: st.staleSkips || 0,
    evictions: st.evictions || 0
  };
}

function attachPerfRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, extractClientIp } = deps;

  // 1. Unified Performance, Telemetry, HotCache & 32-DB Live Sync Overview
  app.get("/api/nodes/:nodeId/perf/overview", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const t0 = performance.now();
      const n = req.nodeDoc;
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);
      const effId = n.runtimeType === "github" ? resolveEffectiveNodeId(n.nodeId, req.user._id) : n.nodeId;
      const latency = getLatencyStats(effId);

      let redisSummary = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || null);
      if (online && req.query.live === "1") {
        try { redisSummary = await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "overview" }, 5000); } catch {}
      }

      const rawDbs = (redisSummary && Array.isArray(redisSummary.dbs))
        ? redisSummary.dbs
        : Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0 }));
      const dbMeta = n.dbMeta || {};
      const dbs = rawDbs.map((d) => {
        const m = dbMeta[String(d.db)] || null;
        return {
          db: d.db,
          keys: Number(d.keys || 0),
          expires: Number(d.expires || 0),
          name: m ? m.name : (d.db === 0 ? "Default Primary" : ("Database #" + d.db)),
          color: m ? (m.color || "#38bdf8") : (d.db === 0 ? "#00e599" : "#38bdf8"),
          configured: Boolean(m) || Number(d.keys || 0) > 0 || d.db === 0
        };
      });

      const scoreObj = computePerfScore({ online, latency, redis: redisSummary });
      const hc = getHotCacheSnapshot(effId);
      const activeApps = listClientConnections(n.nodeId, req.user._id).length;

      // Build histogram from latest waterfalls + probe history
      const wfRtts = (latency.waterfalls || []).map((w) => Number(w.hub_agent_rtt_ms || 0)).filter((x) => x > 0);
      const latestProbe = getProbeHistory(n.nodeId)[0] || null;
      const histSource = wfRtts.length >= 4 ? wfRtts : ((latestProbe && latestProbe.samples) || wfRtts);

      res.json({
        ok: true,
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        runtimeType: n.runtimeType || "termux",
        online,
        connectionState: online ? "warm_persistent_wss" : "offline",
        connectedAt: online ? live.connectedAt : null,
        syncMs: Number((performance.now() - t0).toFixed(1)),
        serverTs: new Date().toISOString(),
        activeApps,
        score: scoreObj,
        latency,
        histogram: buildLatencyHistogram(histSource),
        hotCache: hc,
        redis: redisSummary ? {
          version: redisSummary.version || "--",
          opsPerSec: Number(redisSummary.opsPerSec || 0),
          hitRate: redisSummary.hitRate != null ? redisSummary.hitRate : 100,
          totalKeys: Number(redisSummary.totalKeys || 0),
          usedMemoryHuman: redisSummary.usedMemoryHuman || "--",
          maxMemoryHuman: redisSummary.maxMemoryHuman || "--",
          usedMemoryBytes: Number(redisSummary.usedMemoryBytes || 0),
          maxMemoryBytes: Number(redisSummary.maxMemoryBytes || 0),
          fragmentationRatio: redisSummary.fragmentationRatio || null,
          totalCommandsProcessed: Number(redisSummary.totalCommandsProcessed || 0),
          rdbLastBgsaveStatus: redisSummary.rdbLastBgsaveStatus || "unknown",
          aofEnabled: Boolean(redisSummary.aofEnabled),
          aofLastWriteStatus: redisSummary.aofLastWriteStatus || "unknown",
          topCommands: Array.isArray(redisSummary.topCommands) ? redisSummary.topCommands : []
        } : null,
        dbs,
        profiles: PROBE_PROFILES,
        probeHistory: getProbeHistory(n.nodeId)
      });
    } catch (err) { safeError(res, err, "Failed to load Performance overview"); }
  });

  // 2. Multi-Workload Remote RTT & Throughput Probe Studio
  app.post("/api/nodes/:nodeId/perf/probe", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const profileId = PROBE_PROFILES[b.profile] ? b.profile : "mixed_rw";
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const samples = Math.max(5, Math.min(60, Math.round(Number(b.samples || PROBE_PROFILES[profileId].defaultSamples))));
      const concurrency = Math.max(1, Math.min(8, Math.round(Number(b.concurrency || PROBE_PROFILES[profileId].defaultConcurrency))));
      const payloadBytes = Math.max(16, Math.min(4096, Math.round(Number(b.payloadBytes || PROBE_PROFILES[profileId].defaultPayloadBytes))));
      const padPayload = "x".repeat(Math.max(1, payloadBytes - 6));

      // Seed key for read-heavy workload
      if (profileId === "read_heavy") {
        await sendToNode(req.nodeDoc.nodeId, req.user._id, {
          type: "redis_cmd", db, cmd: ["SET", "__rr_perf_read", "r_" + padPayload, "EX", "45"], role: "admin", sourceTag: "PERF_SEED"
        }, 5000);
      }

      const rtts = [];
      const redisTimes = [];
      let failed = 0;
      let cursorIdx = 0;
      const startWall = performance.now();

      const worker = async () => {
        while (true) {
          const i = cursorIdx++;
          if (i >= samples) break;
          const t0 = performance.now();
          try {
            let msg;
            if (profileId === "ping_burst") {
              msg = { type: "redis_cmd", db, cmd: ["PING"], role: "readonly", isConsoleCli: true, sourceTag: "PERF_PROBE" };
            } else if (profileId === "write_heavy") {
              msg = { type: "redis_cmd", db, cmd: ["SET", "__rr_perf_w:" + (i % 6), "w" + i + "_" + padPayload, "EX", "30"], role: "admin", sourceTag: "PERF_PROBE" };
            } else if (profileId === "read_heavy") {
              msg = (i % 5 === 0)
                ? { type: "redis_cmd", db, cmd: ["SET", "__rr_perf_read", "r" + i + "_" + padPayload, "EX", "45"], role: "admin", sourceTag: "PERF_PROBE" }
                : { type: "redis_cmd", db, cmd: ["GET", "__rr_perf_read"], role: "readonly", sourceTag: "PERF_PROBE" };
            } else if (profileId === "hash_ops") {
              msg = (i % 2 === 0)
                ? { type: "redis_cmd", db, cmd: ["HSET", "__rr_perf_h", "f" + (i % 5), "h" + i + "_" + padPayload], role: "admin", sourceTag: "PERF_PROBE" }
                : { type: "redis_cmd", db, cmd: ["HGET", "__rr_perf_h", "f" + (i % 5)], role: "readonly", sourceTag: "PERF_PROBE" };
            } else if (profileId === "pipeline_batch") {
              msg = {
                type: "redis_pipeline",
                db,
                atomic: true,
                commands: [
                  ["SET", "__rr_perf_p", "p" + i, "EX", "30"],
                  ["INCR", "__rr_perf_c"],
                  ["EXPIRE", "__rr_perf_c", "30"],
                  ["GET", "__rr_perf_p"],
                  ["PING"]
                ],
                role: "admin",
                sourceTag: "PERF_PROBE"
              };
            } else {
              // mixed_rw 50/50
              msg = (i % 2 === 0)
                ? { type: "redis_cmd", db, cmd: ["SET", "__rr_perf_m:" + (i % 5), "m" + i + "_" + padPayload, "EX", "30"], role: "admin", sourceTag: "PERF_PROBE" }
                : { type: "redis_cmd", db, cmd: ["GET", "__rr_perf_m:" + (i % 5)], role: "readonly", sourceTag: "PERF_PROBE" };
            }
            const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, msg, 6000);
            rtts.push(Number((performance.now() - t0).toFixed(2)));
            if (out.timings && typeof out.timings.redis_ms === "number") redisTimes.push(out.timings.redis_ms);
          } catch {
            failed++;
          }
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, samples) }, () => worker()));
      // Clean up temporary hash key if created
      if (profileId === "hash_ops") {
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["EXPIRE", "__rr_perf_h", "30"], role: "admin", sourceTag: "PERF_CLEAN" }, 3000).catch(() => {});
      }

      const wallMs = Number(Math.max(1, performance.now() - startWall).toFixed(1));
      const rttStats = calcPerfStats(rtts);
      const redisStats = calcPerfStats(redisTimes);
      const opsPerSec = Number(((rtts.length / (wallMs / 1000)) * (profileId === "pipeline_batch" ? 5 : 1)).toFixed(1));

      const runObj = {
        id: "prb_" + Date.now(),
        ts: new Date().toISOString(),
        profile: profileId,
        profileLabel: PROBE_PROFILES[profileId].label,
        db,
        samplesRequested: samples,
        concurrency,
        payloadBytes,
        succeeded: rtts.length,
        failed,
        wallMs,
        opsPerSec,
        rtt: rttStats,
        redis: redisStats,
        histogram: buildLatencyHistogram(rtts),
        samples: rtts
      };
      pushProbeHistory(req.nodeDoc.nodeId, runObj);

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "SYSTEM", action: "perf_probe_completed",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Ran " + profileId + " probe (" + rtts.length + "/" + samples + " ok, P50=" + (rttStats ? rttStats.p50 : "--") + "ms, P95=" + (rttStats ? rttStats.p95 : "--") + "ms)"
      });

      res.json({ ok: true, probe: runObj, history: getProbeHistory(req.nodeDoc.nodeId) });
    } catch (err) { safeError(res, err, "Performance probe failed"); }
  });

  // 3. Flush Hub HotCache for This Node
  app.post("/api/nodes/:nodeId/perf/hotcache/flush", requireAuth, loadOwnedNode, (req, res) => {
    const effId = req.nodeDoc.runtimeType === "github" ? resolveEffectiveNodeId(req.nodeDoc.nodeId, req.user._id) : req.nodeDoc.nodeId;
    const before = getHotCacheSnapshot(effId);
    if (hotCache && typeof hotCache.invalidateNode === "function") hotCache.invalidateNode(effId);
    const after = getHotCacheSnapshot(effId);
    res.json({ ok: true, clearedKeys: before.nodeKeys, freedBytes: before.nodeBytes, hotCache: after });
  });

  // 4. Reset In-Memory Rolling Metrics for Clean Baseline
  app.post("/api/nodes/:nodeId/perf/reset-metrics", requireAuth, loadOwnedNode, (req, res) => {
    const effId = req.nodeDoc.runtimeType === "github" ? resolveEffectiveNodeId(req.nodeDoc.nodeId, req.user._id) : req.nodeDoc.nodeId;
    resetMetricsForTest(effId);
    probeHistoryMap.delete(req.nodeDoc.nodeId);
    res.json({ ok: true, reset: true });
  });

  // 5. Live Redis Slowlog Reader
  app.get("/api/nodes/:nodeId/perf/slowlog", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const count = Math.max(5, Math.min(50, Number(req.query.count || 25)));
      const [entriesOut, lenOut] = await Promise.all([
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["SLOWLOG", "GET", String(count)], role: "readonly", isConsoleCli: true, sourceTag: "PERF_SLOWLOG" }, 6000),
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["SLOWLOG", "LEN"], role: "readonly", isConsoleCli: true, sourceTag: "PERF_SLOWLOG" }, 6000).catch(() => ({ result: 0 }))
      ]);
      const raw = Array.isArray(entriesOut.result) ? entriesOut.result : [];
      const entries = raw.map((row) => {
        if (!Array.isArray(row)) return { id: 0, timestamp: null, durationMs: 0, command: String(row) };
        const durUs = Number(row[2] || 0);
        const cmdArr = Array.isArray(row[3]) ? row[3] : [String(row[3] || "")];
        return {
          id: Number(row[0] || 0),
          timestamp: row[1] ? new Date(Number(row[1]) * 1000).toISOString() : null,
          durationUs: durUs,
          durationMs: Number((durUs / 1000).toFixed(2)),
          command: cmdArr.map((x) => String(x)).join(" ").slice(0, 180)
        };
      });
      res.json({ ok: true, totalLen: Number(lenOut.result || entries.length), entries });
    } catch (err) { safeError(res, err, "Failed to read Redis slowlog"); }
  });

  // 6. Reset Redis Slowlog
  app.post("/api/nodes/:nodeId/perf/slowlog/reset", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "slowlog_reset" }, 6000);
      res.json({ ok: true, reset: true });
    } catch (err) { safeError(res, err, "Failed to clear slowlog"); }
  });

  // 7. Live DB Keyspace & Memory Analyzer (any DB 0-31)
  app.post("/api/nodes/:nodeId/perf/analyze-db", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const scan = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "admin_op",
        op: "keys_scan",
        payload: { db, pattern: "*", cursor: "0", count: 200, type: "all" }
      }, 12000);

      const items = Array.isArray(scan.items) ? scan.items : [];
      const byType = { string: 0, hash: 0, list: 0, set: 0, zset: 0, other: 0 };
      const ttlBuckets = { permanent: 0, lt5m: 0, m5to1h: 0, h1to24h: 0, gt24h: 0 };
      const prefixMem = new Map();
      let sampledBytes = 0;

      for (const it of items) {
        const t = String(it.type || "").toLowerCase();
        if (byType[t] !== undefined) byType[t]++; else byType.other++;
        const mb = Number(it.memBytes || 0);
        sampledBytes += mb;
        const ttl = Number(it.ttl);
        if (ttl < 0) ttlBuckets.permanent++;
        else if (ttl <= 300) ttlBuckets.lt5m++;
        else if (ttl <= 3600) ttlBuckets.m5to1h++;
        else if (ttl <= 86400) ttlBuckets.h1to24h++;
        else ttlBuckets.gt24h++;

        const pfx = String(it.key || "").includes(":") ? String(it.key).split(":")[0] + ":*" : "(root)";
        const prev = prefixMem.get(pfx) || { prefix: pfx, count: 0, bytes: 0 };
        prev.count++;
        prev.bytes += mb;
        prefixMem.set(pfx, prev);
      }

      const largestKeys = items.slice().sort((a, b) => Number(b.memBytes || 0) - Number(a.memBytes || 0)).slice(0, 12);
      const topPrefixes = Array.from(prefixMem.values()).sort((a, b) => b.bytes - a.bytes).slice(0, 10);

      res.json({
        ok: true,
        db,
        dbsize: Number(scan.dbsize || items.length),
        sampledKeys: items.length,
        sampledBytes,
        byType,
        ttlBuckets,
        largestKeys,
        topPrefixes,
        analyzedAt: new Date().toISOString()
      });
    } catch (err) { safeError(res, err, "DB keyspace analysis failed"); }
  });

  // 8. Prometheus Metrics Snapshot
  app.get("/api/nodes/:nodeId/perf/prometheus", requireAuth, loadOwnedNode, (_req, res) => {
    try {
      res.json({ ok: true, content: renderPrometheusMetrics() });
    } catch (err) { safeError(res, err); }
  });

  // 9. Export Sanitized Performance Report JSON
  app.get("/api/nodes/:nodeId/perf/export", requireAuth, loadOwnedNode, (req, res) => {
    const n = req.nodeDoc;
    const effId = n.runtimeType === "github" ? resolveEffectiveNodeId(n.nodeId, req.user._id) : n.nodeId;
    const report = {
      exportedAt: new Date().toISOString(),
      nodeId: n.nodeId,
      nodeName: n.nodeName,
      latency: getLatencyStats(effId),
      hotCache: getHotCacheSnapshot(effId),
      probeHistory: getProbeHistory(n.nodeId)
    };
    res.json({ ok: true, filename: "redrelay-perf-" + n.nodeId + "-" + Date.now() + ".json", report });
  });
}

module.exports = {
  PROBE_PROFILES,
  buildLatencyHistogram,
  calcPerfStats,
  computePerfScore,
  attachPerfRoutes
};


