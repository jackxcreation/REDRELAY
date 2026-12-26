const { detectNodeClientOrigin } = require("./mobile-app-orchestrator");
"use strict";

const { performance } = require("perf_hooks");
const { Node, Alert, AuditLog } = require("./models");
const { recordAuditLog, saveSystemConfig } = require("./db-logger");
const { mergeFailoverConfig } = require("./failover");
const {
  activeNodes, sendToNode, listClientConnections, getLatencyStats,
  getNodeFailoverRoute, getActiveNodeForOwner, resolveEffectiveNodeId, getCloudPingState
} = require("./relay");

const RECOMMENDED_AGENT_VERSION = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.7").replace(/[^0-9a-zA-Z.-]/g, "");

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function normalizePlatform(n) {
  const rt = String((n && (n.runtimeType || (n.profile && n.profile.platformType))) || "termux").toLowerCase();
  if (rt === "github") return "github";
  if (rt === "render") return "render";
  if (rt === "pc" || rt === "desktop" || rt === "linux" || rt === "win32" || rt === "darwin") return "pc";
  return "termux";
}

function computeNodeHealthScore({ online, maintenance, telemetry, redis, openAlerts, latency, agentVersion }) {
  let score = 100;
  const reasons = [];
  if (!online) {
    score -= maintenance ? 18 : 42;
    reasons.push(maintenance ? "In maintenance mode" : "Offline / disconnected");
  }
  const hw = telemetry || {};
  const bat = hw.battery || {};
  const tmp = hw.temperature || {};
  const mem = hw.memory || {};
  const cpu = hw.cpu || {};
  const maxT = typeof tmp.highestReliableC === "number" ? tmp.highestReliableC : tmp.batteryC;

  if (typeof maxT === "number") {
    if (maxT >= 46) { score -= 24; reasons.push("Critical temp (" + maxT + "°C)"); }
    else if (maxT >= 42) { score -= 10; reasons.push("Warm device (" + maxT + "°C)"); }
  }
  if (!bat.redacted && typeof bat.percentage === "number" && !bat.charging) {
    if (bat.percentage <= 15) { score -= 18; reasons.push("Low battery (" + bat.percentage + "%)"); }
    else if (bat.percentage <= 25) { score -= 7; reasons.push("Battery below 25%"); }
  }
  if (typeof mem.usedPct === "number" && mem.usedPct >= 88) {
    score -= 14; reasons.push("High RAM (" + mem.usedPct + "%)");
  }
  if (typeof cpu.usagePct === "number" && cpu.usagePct >= 90) {
    score -= 10; reasons.push("High CPU (" + cpu.usagePct + "%)");
  }
  if (redis && redis.maxMemoryBytes > 0) {
    const rPct = (redis.usedMemoryBytes / redis.maxMemoryBytes) * 100;
    if (rPct >= 90) { score -= 15; reasons.push("Redis RAM >= 90%"); }
  }
  if (openAlerts > 0) {
    score -= Math.min(20, openAlerts * 5);
    reasons.push(openAlerts + " open alert(s)");
  }
  if (latency && latency.hub_agent_rtt_ms && latency.hub_agent_rtt_ms.p95 > 250) {
    score -= 8; reasons.push("High P95 RTT (" + latency.hub_agent_rtt_ms.p95 + "ms)");
  }
  if (agentVersion && agentVersion !== "unknown" && compareSemver(agentVersion, RECOMMENDED_AGENT_VERSION) < 0) {
    score -= 5; reasons.push("Agent update available (v" + RECOMMENDED_AGENT_VERSION + ")");
  }

  const finalScore = Math.max(10, Math.min(100, Math.round(score)));
  const grade = finalScore >= 90 ? "A+" : finalScore >= 80 ? "A" : finalScore >= 68 ? "B" : finalScore >= 50 ? "C" : "D";
  return { score: finalScore, grade, reasons };
}

function buildFleetNodeView(n, ownerId, openAlertsCount) {
  const platform = normalizePlatform(n);
  const live = platform === "github" ? getActiveNodeForOwner(n.nodeId, ownerId) : activeNodes.get(n.nodeId);
  const online = Boolean(live && String(live.ownerId) === String(ownerId) && live.ws && live.ws.readyState === 1);
  const telemetry = (online && live.lastTelemetry) ? live.lastTelemetry : (n.lastTelemetry || {});
  const redis = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || {});
  const effNodeId = platform === "github" ? resolveEffectiveNodeId(n.nodeId, ownerId) : n.nodeId;
  const latency = getLatencyStats(effNodeId);
  const agentVersion = (online && live.agentVersion) || n.agentVersion || "unknown";
  const outdated = Boolean(agentVersion && agentVersion !== "unknown" && compareSemver(agentVersion, RECOMMENDED_AGENT_VERSION) < 0);
  const health = computeNodeHealthScore({
    online,
    maintenance: Boolean(n.maintenance),
    telemetry,
    redis,
    openAlerts: openAlertsCount,
    latency,
    agentVersion
  });
  const livePing = getCloudPingState(n.nodeId);
  const fo = Object.assign(mergeFailoverConfig(n.failover), { activeRoute: getNodeFailoverRoute(n.nodeId) });
  const activeApps = listClientConnections(n.nodeId, ownerId).length;
  const hwBat = telemetry.battery || {};
  const hwTmp = telemetry.temperature || {};
  const hwMem = telemetry.memory || {};
  const hwCpu = telemetry.cpu || {};
  const hwNet = telemetry.network || {};
  const hwSto = telemetry.storage || {};
  const hwGps = telemetry.gps || {};

  return {
    nodeId: n.nodeId,
    nodeName: n.nodeName,
        clientOrigin: detectNodeClientOrigin(n),
    deviceId: n.deviceId,
    platform,
    runtimeType: n.runtimeType || platform,
    online,
    maintenance: Boolean(n.maintenance),
    group: n.group || "default",
    tags: Array.isArray(n.tags) ? n.tags : [],
    agentVersion,
    recommendedVersion: RECOMMENDED_AGENT_VERSION,
    outdated,
    durabilityClass: n.durabilityClass || (platform === "render" ? "ephemeral" : platform === "github" ? "hub_mirrored" : "persistent_disk"),
    powerOverride: (n.configSnapshot && n.configSnapshot.powerOverride) || "auto",
    lastHeartbeatAt: (online && live.lastHeartbeatAt) || n.lastSeenAt || n.updatedAt,
    createdAt: n.createdAt,
    openAlerts: openAlertsCount,
    activeApps,
    health,
    failover: fo,
    cloudMeta: n.cloudMeta ? Object.assign({}, n.cloudMeta, livePing ? { livePing } : {}) : null,
    profile: n.profile || {},
    metrics: {
      cpuPct: hwCpu.usagePct ?? null,
      cpuCores: hwCpu.cores || (n.profile && n.profile.cpuCores) || null,
      memUsedPct: hwMem.usedPct ?? null,
      memUsedMb: hwMem.usedMb ?? null,
      memTotalMb: hwMem.totalMb || (n.profile && n.profile.totalRamMb) || null,
      batPct: (!hwBat.redacted && hwBat.percentage != null) ? hwBat.percentage : null,
      charging: Boolean(hwBat.charging),
      tempC: hwTmp.highestReliableC !== undefined ? hwTmp.highestReliableC : (hwTmp.batteryC ?? hwBat.tempC ?? null),
      cpuTempC: hwTmp.cpuC ?? null,
      storagePct: hwSto.usedPct ?? null,
      storageUsedGb: hwSto.usedGb ?? null,
      storageTotalGb: hwSto.totalGb ?? null,
      rdbBytes: (redis.rdb && redis.rdb.sizeBytes) || hwSto.redisDataBytes || 0,
      transport: hwNet.transport || (platform === "render" ? "Render Cloud" : platform === "github" ? "GitHub Actions" : "--"),
      operator: hwNet.operator || "",
      ip: (n.cloudMeta && n.cloudMeta.ip) || hwNet.ipAddress || (n.profile && n.profile.publicIp) || "",
      dlBps: (hwNet.speed && hwNet.speed.downloadBps) || 0,
      ulBps: (hwNet.speed && hwNet.speed.uploadBps) || 0,
      dataTodayBytes: (hwNet.dataUsedToday && hwNet.dataUsedToday.termuxAgentTotalBytes) || 0,
      uptimeSec: telemetry.uptimeSec || 0,
      osUptimeSec: telemetry.osUptimeSec || 0,
      gpsAvailable: Boolean(hwGps.available && hwGps.latitude != null),
      gps: hwGps.available ? { lat: hwGps.latitude, lon: hwGps.longitude, accuracyM: hwGps.accuracyM, updatedAt: hwGps.updatedAt } : null,
      totalKeys: Number(redis.totalKeys || 0),
      opsPerSec: Number(redis.opsPerSec || 0),
      hitRate: redis.hitRate != null ? redis.hitRate : 100,
      redisMemHuman: redis.usedMemoryHuman || "--",
      redisMaxHuman: redis.maxMemoryHuman || "--",
      p50Ms: latency && latency.hub_agent_rtt_ms ? latency.hub_agent_rtt_ms.p50 : null,
      p95Ms: latency && latency.hub_agent_rtt_ms ? latency.hub_agent_rtt_ms.p95 : null
    }
  };
}

function buildFleetComparison(a, b) {
  const rows = [
    { label: "Status", a: a.online ? "ONLINE" : "OFFLINE", b: b.online ? "ONLINE" : "OFFLINE", winner: a.online === b.online ? "tie" : (a.online ? "a" : "b") },
    { label: "Health Score", a: a.health.score + "% (" + a.health.grade + ")", b: b.health.score + "% (" + b.health.grade + ")", winner: a.health.score === b.health.score ? "tie" : (a.health.score > b.health.score ? "a" : "b") },
    { label: "Platform / Durability", a: a.platform.toUpperCase() + " · " + a.durabilityClass, b: b.platform.toUpperCase() + " · " + b.durabilityClass, winner: "tie" },
    { label: "Agent Version", a: "v" + a.agentVersion, b: "v" + b.agentVersion, winner: compareSemver(a.agentVersion, b.agentVersion) === 0 ? "tie" : (compareSemver(a.agentVersion, b.agentVersion) > 0 ? "a" : "b") },
    { label: "Redis Keys", a: a.metrics.totalKeys.toLocaleString(), b: b.metrics.totalKeys.toLocaleString(), winner: a.metrics.totalKeys === b.metrics.totalKeys ? "tie" : (a.metrics.totalKeys > b.metrics.totalKeys ? "a" : "b") },
    { label: "Throughput (Ops/s)", a: a.metrics.opsPerSec + " ops/s", b: b.metrics.opsPerSec + " ops/s", winner: a.metrics.opsPerSec === b.metrics.opsPerSec ? "tie" : (a.metrics.opsPerSec > b.metrics.opsPerSec ? "a" : "b") },
    { label: "P95 Hub-Agent RTT", a: a.metrics.p95Ms != null ? a.metrics.p95Ms + "ms" : "--", b: b.metrics.p95Ms != null ? b.metrics.p95Ms + "ms" : "--", winner: (a.metrics.p95Ms != null && b.metrics.p95Ms != null && a.metrics.p95Ms !== b.metrics.p95Ms) ? (a.metrics.p95Ms < b.metrics.p95Ms ? "a" : "b") : "tie" },
    { label: "RAM Usage", a: a.metrics.memUsedPct != null ? a.metrics.memUsedPct + "%" : "--", b: b.metrics.memUsedPct != null ? b.metrics.memUsedPct + "%" : "--", winner: (a.metrics.memUsedPct != null && b.metrics.memUsedPct != null && a.metrics.memUsedPct !== b.metrics.memUsedPct) ? (a.metrics.memUsedPct < b.metrics.memUsedPct ? "a" : "b") : "tie" },
    { label: "Temperature", a: a.metrics.tempC != null ? a.metrics.tempC + "°C" : "N/A", b: b.metrics.tempC != null ? b.metrics.tempC + "°C" : "N/A", winner: (a.metrics.tempC != null && b.metrics.tempC != null && a.metrics.tempC !== b.metrics.tempC) ? (a.metrics.tempC < b.metrics.tempC ? "a" : "b") : "tie" },
    { label: "Battery", a: a.metrics.batPct != null ? a.metrics.batPct + "%" : "AC/Cloud", b: b.metrics.batPct != null ? b.metrics.batPct + "%" : "AC/Cloud", winner: "tie" },
    { label: "Connected Apps / Alerts", a: a.activeApps + " apps · " + a.openAlerts + " alerts", b: b.activeApps + " apps · " + b.openAlerts + " alerts", winner: "tie" }
  ];
  return rows;
}

function attachFleetRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, extractClientIp } = deps;

  // 1. Unified Multi-Node Fleet Command Overview
  app.get("/api/fleet/overview", requireAuth, async (req, res) => {
    try {
      const [docs, openAlertAgg, recentLogs] = await Promise.all([
        Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean(),
        Alert.aggregate([{ $match: { ownerId: req.user._id, status: "open" } }, { $group: { _id: "$nodeId", count: { $sum: 1 } } }]).catch(() => []),
        AuditLog.find({ ownerId: req.user._id, category: { $in: ["DEVICE", "CONFIG"] } }).sort({ timestamp: -1 }).limit(20).lean().catch(() => [])
      ]);

      const alertMap = new Map(openAlertAgg.map((x) => [x._id, x.count]));
      const nodes = docs.map((n) => buildFleetNodeView(n, req.user._id, alertMap.get(n.nodeId) || 0));

      const byPlatform = { termux: 0, pc: 0, render: 0, github: 0 };
      const groupSet = new Set(["default"]);
      let onlineNodes = 0, maintenanceNodes = 0, outdatedNodes = 0, totalKeys = 0, totalOpsPerSec = 0, totalApps = 0, totalOpenAlerts = 0;
      let scoreAcc = 0, batAcc = 0, batCnt = 0, maxTempC = null;

      for (const nd of nodes) {
        byPlatform[nd.platform] = (byPlatform[nd.platform] || 0) + 1;
        if (nd.group) groupSet.add(nd.group);
        if (nd.online) onlineNodes++;
        if (nd.maintenance) maintenanceNodes++;
        if (nd.outdated) outdatedNodes++;
        totalKeys += nd.metrics.totalKeys;
        totalOpsPerSec += nd.metrics.opsPerSec;
        totalApps += nd.activeApps;
        totalOpenAlerts += nd.openAlerts;
        scoreAcc += nd.health.score;
        if (typeof nd.metrics.batPct === "number") { batAcc += nd.metrics.batPct; batCnt++; }
        if (typeof nd.metrics.tempC === "number") maxTempC = maxTempC === null ? nd.metrics.tempC : Math.max(maxTempC, nd.metrics.tempC);
      }

      res.json({
        ok: true,
        recommendedVersion: RECOMMENDED_AGENT_VERSION,
        nodes,
        groups: Array.from(groupSet).sort(),
        recentLogs,
        stats: {
          totalNodes: nodes.length,
          onlineNodes,
          offlineNodes: Math.max(0, nodes.length - onlineNodes),
          maintenanceNodes,
          outdatedNodes,
          upToDateNodes: Math.max(0, nodes.length - outdatedNodes),
          totalKeys,
          totalOpsPerSec,
          totalApps,
          totalOpenAlerts,
          avgHealthScore: nodes.length ? Math.round(scoreAcc / nodes.length) : 100,
          avgBatteryPct: batCnt ? Math.round(batAcc / batCnt) : null,
          maxTempC,
          byPlatform
        }
      });
    } catch (err) { safeError(res, err, "Failed to load Fleet overview"); }
  });

  // 2. Parallel Fleet Live Ping Probe (Exact RTT + Key Count per Online Node)
  app.post("/api/fleet/ping-all", requireAuth, async (req, res) => {
    try {
      const docs = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId nodeName runtimeType").lean();
      const results = await Promise.all(docs.map(async (n) => {
        const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
        if (!live || !live.ws || live.ws.readyState !== 1) {
          return { nodeId: n.nodeId, nodeName: n.nodeName, online: false, ok: false, error: "Offline" };
        }
        const t0 = performance.now();
        try {
          const [pOut, sOut] = await Promise.all([
            sendToNode(n.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["PING"], role: "readonly", isConsoleCli: true, sourceTag: "FLEET_PING" }, 5000),
            sendToNode(n.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["DBSIZE"], role: "readonly", isConsoleCli: true, sourceTag: "FLEET_SIZE" }, 5000)
          ]);
          return {
            nodeId: n.nodeId,
            nodeName: n.nodeName,
            online: true,
            ok: true,
            rttMs: Number((performance.now() - t0).toFixed(1)),
            redisMs: pOut.timings && typeof pOut.timings.redis_ms === "number" ? pOut.timings.redis_ms : pOut.ms,
            keysDb0: Number(sOut.result || 0)
          };
        } catch (err) {
          return { nodeId: n.nodeId, nodeName: n.nodeName, online: true, ok: false, error: err && err.message ? err.message : "Ping failed" };
        }
      }));
      res.json({ ok: true, count: results.length, succeeded: results.filter((x) => x.ok).length, results });
    } catch (err) { safeError(res, err, "Fleet ping failed"); }
  });

  // 3. Parallel Live Telemetry Sync Across All Online Nodes
  app.post("/api/fleet/sync-all", requireAuth, async (req, res) => {
    try {
      const docs = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId nodeName runtimeType").lean();
      let synced = 0;
      const results = await Promise.all(docs.map(async (n) => {
        const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
        if (!live || !live.ws || live.ws.readyState !== 1) return { nodeId: n.nodeId, ok: false, reason: "offline" };
        try {
          await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "telemetry_now", payload: { forceGps: false } }, 6000);
          synced++;
          return { nodeId: n.nodeId, ok: true };
        } catch (e) {
          return { nodeId: n.nodeId, ok: false, reason: e && e.message ? e.message : "timeout" };
        }
      }));
      res.json({ ok: true, synced, total: docs.length, results });
    } catch (err) { safeError(res, err); }
  });

  // 4. Fleet-Wide Atomic BGSAVE Across All Online Nodes
  app.post("/api/fleet/bgsave-all", requireAuth, async (req, res) => {
    try {
      const docs = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId nodeName runtimeType").lean();
      let saved = 0;
      const results = await Promise.all(docs.map(async (n) => {
        const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
        if (!live || !live.ws || live.ws.readyState !== 1) return { nodeId: n.nodeId, ok: false, reason: "offline" };
        try {
          await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "bgsave" }, 8000);
          saved++;
          return { nodeId: n.nodeId, ok: true };
        } catch (e) {
          return { nodeId: n.nodeId, ok: false, reason: e && e.message ? e.message : "failed" };
        }
      }));
      recordAuditLog({ ownerId: req.user._id, category: "BACKUP", action: "fleet_bgsave_all", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Triggered fleet BGSAVE on " + saved + "/" + docs.length + " nodes" });
      res.json({ ok: true, saved, total: docs.length, results });
    } catch (err) { safeError(res, err); }
  });

  // 5. Multi-Node Bulk Fleet Actions (Maintenance, Group, Tags, Power Override, Restart Redis)
  app.post("/api/fleet/bulk-action", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const nodeIds = Array.isArray(b.nodeIds) ? b.nodeIds.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 50) : [];
      const action = String(b.action || "").trim();
      if (!nodeIds.length) return res.status(400).json({ ok: false, error: "Select at least 1 device" });

      const owned = await Node.find({ ownerId: req.user._id, nodeId: { $in: nodeIds }, revoked: false }).lean();
      if (!owned.length) return res.status(404).json({ ok: false, error: "No matching owned devices found" });
      const ownedIds = owned.map((x) => x.nodeId);
      let affected = 0;

      if (action === "maintenance_on" || action === "maintenance_off") {
        const maint = action === "maintenance_on";
        const r = await Node.updateMany({ ownerId: req.user._id, nodeId: { $in: ownedIds } }, { $set: { maintenance: maint } });
        affected = r.modifiedCount || ownedIds.length;
      } else if (action === "set_group") {
        const grp = String(b.group || "default").trim().slice(0, 32) || "default";
        const r = await Node.updateMany({ ownerId: req.user._id, nodeId: { $in: ownedIds } }, { $set: { group: grp } });
        affected = r.modifiedCount || ownedIds.length;
      } else if (action === "add_tag") {
        const tag = String(b.tag || "").trim().slice(0, 24);
        if (!tag) return res.status(400).json({ ok: false, error: "Tag name required" });
        const r = await Node.updateMany({ ownerId: req.user._id, nodeId: { $in: ownedIds } }, { $addToSet: { tags: tag } });
        affected = r.modifiedCount || ownedIds.length;
      } else if (action === "power_override") {
        const override = ["auto", "performance", "charging_eco", "thermal_throttle"].includes(b.override) ? b.override : "auto";
        await Node.updateMany({ ownerId: req.user._id, nodeId: { $in: ownedIds } }, { $set: { "configSnapshot.powerOverride": override } });
        for (const nid of ownedIds) {
          try { await sendToNode(nid, req.user._id, { type: "admin_op", op: "power_override", payload: { override } }, 6000); affected++; } catch {}
        }
      } else if (action === "restart_redis") {
        for (const nid of ownedIds) {
          try { await sendToNode(nid, req.user._id, { type: "control", action: "restart_redis" }, 12000); affected++; } catch {}
        }
      } else {
        return res.status(400).json({ ok: false, error: "Unsupported fleet bulk action" });
      }

      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "fleet_bulk_" + action,
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Fleet bulk action '" + action + "' applied to " + affected + "/" + ownedIds.length + " node(s)"
      });
      res.json({ ok: true, action, affected, total: ownedIds.length });
    } catch (err) { safeError(res, err, "Fleet bulk action failed"); }
  });

  // 6. Live Power / Thermal Profile Update on Single Node
  app.post("/api/fleet/nodes/:nodeId/power", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const override = ["auto", "performance", "charging_eco", "thermal_throttle"].includes(req.body && req.body.override) ? req.body.override : "auto";
      let appliedLive = false;
      try {
        await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "power_override", payload: { override } }, 6000);
        appliedLive = true;
      } catch {}
      await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { "configSnapshot.powerOverride": override } });
      saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_power", config: { override }, updatedBy: req.user.username });
      res.json({ ok: true, override, appliedLive });
    } catch (err) { safeError(res, err); }
  });

  // 7. Side-by-Side Fleet Node Comparator
  app.post("/api/fleet/compare", requireAuth, async (req, res) => {
    try {
      const leftId = String((req.body && req.body.leftNodeId) || "").trim();
      const rightId = String((req.body && req.body.rightNodeId) || "").trim();
      if (!leftId || !rightId || leftId === rightId) return res.status(400).json({ ok: false, error: "Choose two different devices to compare" });

      const docs = await Node.find({ ownerId: req.user._id, nodeId: { $in: [leftId, rightId] }, revoked: false }).lean();
      const dA = docs.find((x) => x.nodeId === leftId);
      const dB = docs.find((x) => x.nodeId === rightId);
      if (!dA || !dB) return res.status(404).json({ ok: false, error: "Selected node(s) not found" });

      const [cA, cB] = await Promise.all([
        Alert.countDocuments({ ownerId: req.user._id, nodeId: leftId, status: "open" }).catch(() => 0),
        Alert.countDocuments({ ownerId: req.user._id, nodeId: rightId, status: "open" }).catch(() => 0)
      ]);
      const vA = buildFleetNodeView(dA, req.user._id, cA);
      const vB = buildFleetNodeView(dB, req.user._id, cB);
      res.json({ ok: true, left: vA, right: vB, rows: buildFleetComparison(vA, vB) });
    } catch (err) { safeError(res, err, "Fleet comparison failed"); }
  });

  // 8. Export Sanitized Fleet Inventory & Health Audit JSON
  app.get("/api/fleet/export", requireAuth, async (req, res) => {
    try {
      const docs = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean();
      const nodes = docs.map((n) => buildFleetNodeView(n, req.user._id, 0));
      const report = {
        exportedAt: new Date().toISOString(),
        owner: req.user.username,
        recommendedVersion: RECOMMENDED_AGENT_VERSION,
        count: nodes.length,
        nodes: nodes.map((n) => ({
          nodeId: n.nodeId, nodeName: n.nodeName, platform: n.platform, online: n.online,
          group: n.group, tags: n.tags, maintenance: n.maintenance,
          agentVersion: n.agentVersion, health: n.health, metrics: n.metrics, failover: n.failover
        }))
      };
      res.json({ ok: true, filename: "redrelay-fleet-audit-" + Date.now() + ".json", report });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  compareSemver,
  normalizePlatform,
  computeNodeHealthScore,
  buildFleetComparison,
  attachFleetRoutes
};
