"use strict";

const mongoose = require("mongoose");
const { performance } = require("perf_hooks");
const { Node, ApiToken, Alert, AuditLog, ErrorLog, SystemConfig, NodeSnapshotManifest } = require("./models");
const { hmacTokenHash, randomHex, maskSecretHint } = require("./utils/crypto");
const { buildConnectionUri, maskConnectionUri, recordAuditLog } = require("./db-logger");
const { mergeFailoverConfig } = require("./failover");
const { primaryHubLease } = require("./hub-lease");
const {
  activeNodes, hotCache, sendToNode, listClientConnections, getLatencyStats,
  getNodeFailoverRoute, getActiveNodeForOwner, resolveEffectiveNodeId, getCloudPingState
} = require("./relay");

function sanitizeOverviewPrefs(raw) {
  const b = (raw && typeof raw === "object") ? raw : {};
  const experienceMode = ["beginner", "pro", "hybrid"].includes(b.experienceMode) ? b.experienceMode : "hybrid";
  const autoSyncSec = [0, 3, 5, 10, 15].includes(Number(b.autoSyncSec)) ? Number(b.autoSyncSec) : 5;
  const alertSound = Boolean(b.alertSound);
  const compactKpis = Boolean(b.compactKpis);
  const pinnedNote = typeof b.pinnedNote === "string" ? b.pinnedNote.slice(0, 1000) : "";
  return { experienceMode, autoSyncSec, alertSound, compactKpis, pinnedNote };
}

function computeOverviewHealth({ dbConnected, primaryActive, nodeOnline, tokenCount, openCritAlerts, openWarnAlerts, haArmed, persistenceOk, p95Ms }) {
  let score = 100;
  const checks = [];

  checks.push({ id: "hub_db", ok: dbConnected, label: "Central Hub MongoDB Atlas", detail: dbConnected ? "Connected & indexed" : "Disconnected", target: "logs" });
  if (!dbConnected) score -= 25;

  checks.push({ id: "hub_lease", ok: primaryActive, label: "Primary Hub Lease", detail: primaryActive ? "Authoritative primary" : "Standby / acquiring", target: "overview" });
  if (!primaryActive) score -= 10;

  checks.push({ id: "node_uplink", ok: nodeOnline, label: "Active Edge WSS Uplink", detail: nodeOnline ? "Warm persistent TLS socket" : "Node currently offline", target: "devices" });
  if (!nodeOnline) score -= 24;

  checks.push({ id: "scoped_tokens", ok: tokenCount > 0, label: "Scoped jrt_ API Tokens", detail: tokenCount > 0 ? (tokenCount + " least-privilege token(s)") : "No scoped token created yet", target: "dbs" });
  if (!tokenCount) score -= 10;

  checks.push({ id: "alerts_clean", ok: openCritAlerts === 0, label: "Zero Critical Incidents", detail: openCritAlerts === 0 ? (openWarnAlerts ? openWarnAlerts + " warning(s)" : "All sensors nominal") : (openCritAlerts + " critical alert(s) open"), target: "alerts" });
  if (openCritAlerts > 0) score -= Math.min(20, openCritAlerts * 8);

  checks.push({ id: "ha_durability", ok: haArmed || persistenceOk, label: "Durability & HA Readiness", detail: haArmed ? "Auto-failover standby armed" : (persistenceOk ? "Local RDB/AOF active" : "Configure standby or backup"), target: "backups" });
  if (!haArmed && !persistenceOk) score -= 8;

  if (typeof p95Ms === "number" && p95Ms > 250) score -= 6;

  const finalScore = Math.max(15, Math.min(100, Math.round(score)));
  const grade = finalScore >= 90 ? "A+" : finalScore >= 80 ? "A" : finalScore >= 68 ? "B" : finalScore >= 50 ? "C" : "D";
  return { score: finalScore, grade, checks };
}

function buildOnboardingMilestones({ totalNodes, onlineNodes, tokenCount, totalKeys, haOrBackupArmed }) {
  const steps = [
    { id: "hub", done: true, title: "Central Hub & MongoDB Ready", desc: "Your zero-port TLS control plane is active and secured.", actionLabel: "View Docs", target: "guide" },
    { id: "link", done: totalNodes > 0, title: "Link Your First Edge Node", desc: totalNodes > 0 ? (totalNodes + " device(s) linked to your fleet.") : "Pair an Android Termux phone, PC, Render container, or GitHub Pool.", actionLabel: "Link Device", target: "modal:link" },
    { id: "online", done: onlineNodes > 0, title: "Establish Live WSS Uplink", desc: onlineNodes > 0 ? (onlineNodes + " node(s) streaming live telemetry right now.") : "Run `npx redrelay start` on your phone/PC or wake Render.", actionLabel: "Setup Guide", target: "guide" },
    { id: "token", done: tokenCount > 0, title: "Generate Scoped REDRELAY_URI", desc: tokenCount > 0 ? (tokenCount + " scoped jrt_ token(s) ready for .env.") : "Create a least-privilege token for your backend app.", actionLabel: "Quick Generate", target: "action:quick_uri" },
    { id: "data", done: totalKeys > 0, title: "Write & Verify Your First Key", desc: totalKeys > 0 ? (totalKeys.toLocaleString() + " live keys stored in Redis.") : "Use the Mini Redis Sandbox below to SET & GET a test key in 2s.", actionLabel: "Try Sandbox", target: "scroll:sandbox" },
    { id: "ha", done: haOrBackupArmed, title: "Arm Backups or HA Failover", desc: haOrBackupArmed ? "Cloud snapshot or HA standby protection is configured." : "Pair a Render/GitHub standby or capture a Cloud Snapshot.", actionLabel: "Open Backups", target: "backups" }
  ];
  const completed = steps.filter((s) => s.done).length;
  return { completed, total: steps.length, pct: Math.round((completed / steps.length) * 100), steps };
}

function attachOverviewRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp } = deps;

  // 1. Unified Overview Command Center Payload (Single Low-Ping Sync)
  app.get("/api/overview/command-center", requireAuth, async (req, res) => {
    try {
      const t0 = performance.now();
      const uid = req.user._id;
      const reqNodeId = String(req.query.nodeId || "").trim();
      const baseUrl = getBaseUrl(req);

      const [nodeDocs, prefDoc, openAlertsAll, errorCount24h, recentAudits, recentErrors] = await Promise.all([
        Node.find({ ownerId: uid, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean(),
        SystemConfig.findOne({ ownerId: uid, nodeId: null, scope: "overview_prefs" }).lean().catch(() => null),
        Alert.find({ ownerId: uid, status: { $in: ["open", "acknowledged"] } }).sort({ lastSeenAt: -1 }).limit(12).lean().catch(() => []),
        ErrorLog.countDocuments({ ownerId: uid, timestamp: { $gte: new Date(Date.now() - 86400000) } }).catch(() => 0),
        AuditLog.find({ ownerId: uid }).sort({ timestamp: -1 }).limit(10).select("category action level actor ip nodeId message timestamp").lean().catch(() => []),
        ErrorLog.find({ ownerId: uid, resolved: { $ne: true } }).sort({ timestamp: -1 }).limit(5).select("source statusCode code message path timestamp").lean().catch(() => [])
      ]);

      const activeDoc = (reqNodeId && nodeDocs.find((x) => x.nodeId === reqNodeId)) || nodeDocs[0] || null;
      const prefs = sanitizeOverviewPrefs(prefDoc && prefDoc.config);

      // Fleet pulse across all nodes
      let onlineNodes = 0;
      const byPlatform = { termux: 0, pc: 0, render: 0, github: 0 };
      const fleetPulse = nodeDocs.map((nd) => {
        const rt = String(nd.runtimeType || (nd.profile && nd.profile.platformType) || "termux").toLowerCase();
        const plat = rt === "github" ? "github" : rt === "render" ? "render" : (rt === "pc" || rt === "desktop") ? "pc" : "termux";
        byPlatform[plat] = (byPlatform[plat] || 0) + 1;
        const lv = plat === "github" ? getActiveNodeForOwner(nd.nodeId, uid) : activeNodes.get(nd.nodeId);
        const on = Boolean(lv && String(lv.ownerId) === String(uid) && lv.ws && lv.ws.readyState === 1);
        if (on) onlineNodes++;
        const red = (on && lv.lastRedis) ? lv.lastRedis : (nd.lastRedisSummary || {});
        return {
          nodeId: nd.nodeId,
          nodeName: nd.nodeName,
          platform: plat,
          online: on,
          keys: Number(red.totalKeys || 0),
          opsPerSec: Number(red.opsPerSec || 0),
          failoverEnabled: Boolean(nd.failover && nd.failover.enabled),
          activeRoute: getNodeFailoverRoute(nd.nodeId) || null
        };
      });

      let activeView = null;
      let tokenCount = 0;
      let snapshotCount = 0;
      let activeApps = [];
      let latency = null;
      let dbs = Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0, name: i === 0 ? "Default Primary" : ("Database #" + i), color: "#38bdf8", configured: i === 0 }));
      let haArmed = false;
      let persistenceOk = false;

      if (activeDoc) {
        const plat = String(activeDoc.runtimeType || "termux").toLowerCase();
        const live = plat === "github" ? getActiveNodeForOwner(activeDoc.nodeId, uid) : activeNodes.get(activeDoc.nodeId);
        const online = Boolean(live && String(live.ownerId) === String(uid) && live.ws && live.ws.readyState === 1);
        const effId = plat === "github" ? resolveEffectiveNodeId(activeDoc.nodeId, uid) : activeDoc.nodeId;
        latency = getLatencyStats(effId);

        let redis = (online && live.lastRedis) ? live.lastRedis : (activeDoc.lastRedisSummary || {});
        if (online && req.query.live === "1") {
          try { redis = await sendToNode(activeDoc.nodeId, uid, { type: "admin_op", op: "overview" }, 10000); } catch {}
        }
        const tel = (online && live.lastTelemetry) ? live.lastTelemetry : (activeDoc.lastTelemetry || {});
        const [tCnt, sCnt] = await Promise.all([
          ApiToken.countDocuments({ ownerId: uid, nodeId: activeDoc.nodeId, revoked: false }).catch(() => 0),
          NodeSnapshotManifest.countDocuments({ ownerId: uid, logicalNodeId: activeDoc.nodeId }).catch(() => 0)
        ]);
        tokenCount = tCnt;
        snapshotCount = sCnt;
        activeApps = listClientConnections(activeDoc.nodeId, uid);

        const fo = mergeFailoverConfig(activeDoc.failover);
        haArmed = Boolean(fo.enabled && fo.standbyNodeId) || snapshotCount > 0;
        persistenceOk = Boolean(redis.aofEnabled || redis.rdbLastBgsaveStatus === "ok");

        const rawDbs = Array.isArray(redis.dbs) ? redis.dbs : Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0 }));
        const meta = activeDoc.dbMeta || {};
        dbs = rawDbs.map((d) => {
          const m = meta[String(d.db)] || null;
          return {
            db: d.db,
            keys: Number(d.keys || 0),
            expires: Number(d.expires || 0),
            name: m ? m.name : (d.db === 0 ? "Default Primary" : ("Database #" + d.db)),
            color: m ? (m.color || "#38bdf8") : (d.db === 0 ? "#00e599" : "#38bdf8"),
            configured: Boolean(m) || Number(d.keys || 0) > 0 || d.db === 0
          };
        });

        const bat = tel.battery || {}, tmp = tel.temperature || {}, cpu = tel.cpu || {}, mem = tel.memory || {}, netInfo = tel.network || {};
        const usedPct = (redis.maxMemoryBytes > 0) ? Math.min(100, Math.round((redis.usedMemoryBytes / redis.maxMemoryBytes) * 100)) : 0;

        activeView = {
          nodeId: activeDoc.nodeId,
          nodeName: activeDoc.nodeName,
          platform: plat,
          online,
          maintenance: Boolean(activeDoc.maintenance),
          agentVersion: (online && live.agentVersion) || activeDoc.agentVersion || "unknown",
          durabilityClass: activeDoc.durabilityClass || "persistent_disk",
          lastSeenAt: (online && live.lastHeartbeatAt) || activeDoc.lastSeenAt || activeDoc.updatedAt,
          endpoints: {
            maskedUri: maskConnectionUri(buildConnectionUri({ baseUrl, secret: "jrt_YOUR_SCOPED_TOKEN", db: 0, nodeId: activeDoc.nodeId, app: "my_app" })),
            httpsUrl: baseUrl + "/v1/" + activeDoc.nodeId + "/db/0",
            wssUrl: baseUrl.replace(/^http/i, "ws") + "/v1/" + activeDoc.nodeId + "/db/0"
          },
          redis: {
            version: redis.version || "--",
            usedMemoryHuman: redis.usedMemoryHuman || "--",
            maxMemoryHuman: redis.maxMemoryHuman || "--",
            peakMemoryHuman: redis.peakMemoryHuman || "--",
            usedPct,
            opsPerSec: Number(redis.opsPerSec || 0),
            hitRate: redis.hitRate != null ? redis.hitRate : 100,
            keyspaceHits: Number(redis.keyspaceHits || 0),
            keyspaceMisses: Number(redis.keyspaceMisses || 0),
            totalKeys: Number(redis.totalKeys || 0),
            activeDbs: dbs.filter((d) => d.keys > 0).length,
            expiredKeys: Number(redis.expiredKeys || 0),
            evictedKeys: Number(redis.evictedKeys || 0),
            totalCommandsProcessed: Number(redis.totalCommandsProcessed || 0),
            aofEnabled: Boolean(redis.aofEnabled),
            rdbLastBgsaveStatus: redis.rdbLastBgsaveStatus || "unknown",
            topCommands: Array.isArray(redis.topCommands) ? redis.topCommands.slice(0, 6) : []
          },
          hardware: {
            batPct: (!bat.redacted && bat.percentage != null) ? bat.percentage : null,
            charging: Boolean(bat.charging),
            tempC: tmp.highestReliableC !== undefined ? tmp.highestReliableC : (tmp.batteryC ?? bat.tempC ?? null),
            cpuPct: cpu.usagePct ?? null,
            memPct: mem.usedPct ?? null,
            transport: netInfo.transport || (plat === "render" ? "Render Cloud" : plat === "github" ? "GitHub Pool" : "--"),
            operator: netInfo.operator || "",
            ip: (activeDoc.cloudMeta && activeDoc.cloudMeta.ip) || netInfo.ipAddress || "",
            dlBps: (netInfo.speed && netInfo.speed.downloadBps) || 0,
            ulBps: (netInfo.speed && netInfo.speed.uploadBps) || 0,
            dataTodayBytes: (netInfo.dataUsedToday && netInfo.dataUsedToday.termuxAgentTotalBytes) || 0,
            uptimeSec: Number(tel.uptimeSec || 0)
          },
          failover: Object.assign(fo, { activeRoute: getNodeFailoverRoute(activeDoc.nodeId) || null }),
          cloudPing: getCloudPingState(activeDoc.nodeId),
          tokenCount,
          snapshotCount
        };
      }

      const openCrit = openAlertsAll.filter((a) => a.severity === "critical" && a.status === "open").length;
      const openWarn = openAlertsAll.filter((a) => a.severity !== "critical" && a.status === "open").length;
      const dbConnected = mongoose.connection.readyState === 1;
      const health = computeOverviewHealth({
        dbConnected,
        primaryActive: primaryHubLease.isValid(),
        nodeOnline: Boolean(activeView && activeView.online),
        tokenCount,
        openCritAlerts: openCrit,
        openWarnAlerts: openWarn,
        haArmed,
        persistenceOk,
        p95Ms: latency && latency.hub_agent_rtt_ms ? latency.hub_agent_rtt_ms.p95 : null
      });

      const onboarding = buildOnboardingMilestones({
        totalNodes: nodeDocs.length,
        onlineNodes,
        tokenCount,
        totalKeys: activeView ? activeView.redis.totalKeys : 0,
        haOrBackupArmed: haArmed
      });

      const hcSt = (hotCache && hotCache.stats) || { hits: 0, misses: 0 };
      const hcTot = (hcSt.hits || 0) + (hcSt.misses || 0);

      // Unified timeline merging recent audits + errors
      const unifiedFeed = [
        ...recentAudits.map((a) => ({ kind: "audit", level: a.level || "info", tag: a.category, title: a.action, message: a.message, timestamp: a.timestamp })),
        ...recentErrors.map((e) => ({ kind: "error", level: "error", tag: "HTTP " + e.statusCode, title: e.code, message: e.message, timestamp: e.timestamp }))
      ].sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)).slice(0, 12);

      res.json({
        ok: true,
        serverTs: new Date().toISOString(),
        syncMs: Number((performance.now() - t0).toFixed(1)),
        user: { username: req.user.username },
        hub: {
          version: "3.0.0",
          dbConnected,
          primaryActive: primaryHubLease.isValid(),
          uptimeSec: Math.floor(process.uptime()),
          rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
          hotCacheHitPct: hcTot ? Number(((hcSt.hits / hcTot) * 100).toFixed(1)) : 100
        },
        prefs,
        health,
        onboarding,
        activeNode: activeView,
        dbs,
        latency,
        fleet: {
          totalNodes: nodeDocs.length,
          onlineNodes,
          offlineNodes: Math.max(0, nodeDocs.length - onlineNodes),
          byPlatform,
          nodes: fleetPulse
        },
        apps: {
          count: activeApps.length,
          list: activeApps.slice(0, 6)
        },
        alerts: {
          openCount: openAlertsAll.length,
          criticalCount: openCrit,
          warnCount: openWarn,
          errorCount24h,
          items: openAlertsAll.map((a) => ({
            id: String(a._id),
            nodeId: a.nodeId,
            code: a.code,
            severity: a.severity,
            title: a.title,
            message: a.message,
            status: a.status,
            occurrences: a.occurrences || 1,
            lastSeenAt: a.lastSeenAt
          }))
        },
        feed: unifiedFeed
      });
    } catch (err) { safeError(res, err, "Failed to load Overview Command Center"); }
  });

  // 2. 1-Click Live E2E Ping + DBSIZE Probe directly from Overview
  app.post("/api/overview/quick-ping", requireAuth, async (req, res) => {
    try {
      const nodeId = String((req.body && req.body.nodeId) || "").trim();
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const doc = await Node.findOne({ ownerId: req.user._id, nodeId, revoked: false }).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "Node not found" });
      const t0 = performance.now();
      const [pOut, sOut] = await Promise.all([
        sendToNode(doc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["PING"], role: "readonly", isConsoleCli: true, sourceTag: "OVERVIEW_PING" }, 10000),
        sendToNode(doc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["DBSIZE"], role: "readonly", isConsoleCli: true, sourceTag: "OVERVIEW_SIZE" }, 10000)
      ]);
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      res.json({
        ok: true,
        nodeId: doc.nodeId,
        db,
        pong: String(pOut.result || "PONG"),
        keys: Number(sOut.result || 0),
        ms: elapsedMs,
        rttMs: elapsedMs,
        redisMs: pOut.timings && typeof pOut.timings.redis_ms === "number" ? pOut.timings.redis_ms : pOut.ms,
        timings: pOut.timings || null
      });
    } catch (err) { safeError(res, err, "Quick ping failed"); }
  });

  // 3. Interactive Beginner/Pro Mini Redis Sandbox (SET / GET / INCR / DEL)
  app.post("/api/overview/quick-kv", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const nodeId = String(b.nodeId || "").trim();
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const op = String(b.op || "SET").toUpperCase();
      const key = String(b.key || "").trim().slice(0, 120);
      if (!nodeId || !key) return res.status(400).json({ ok: false, error: "Active node and key name required" });

      const doc = await Node.findOne({ ownerId: req.user._id, nodeId, revoked: false }).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "Node not found" });

      let cmd;
      if (op === "GET") cmd = ["GET", key];
      else if (op === "INCR") cmd = ["INCR", key];
      else if (op === "DEL") cmd = ["DEL", key];
      else if (op === "SET") {
        const val = String(b.value ?? "hello-redrelay").slice(0, 2000);
        const ttl = Number(b.ttl || 0);
        cmd = ttl > 0 ? ["SET", key, val, "EX", String(Math.min(86400, Math.round(ttl)))] : ["SET", key, val];
      } else {
        return res.status(400).json({ ok: false, error: "Sandbox supports SET, GET, INCR, DEL" });
      }

      const t0 = performance.now();
      const out = await sendToNode(doc.nodeId, req.user._id, {
        type: "redis_cmd", db, cmd, role: "admin", isConsoleCli: true, sourceTag: "OVERVIEW_SANDBOX"
      }, 6000);
      res.json({
        ok: true,
        op,
        db,
        key,
        result: out.result,
        rttMs: Number((performance.now() - t0).toFixed(1)),
        timings: out.timings || null
      });
    } catch (err) { safeError(res, err, "Sandbox command failed"); }
  });

  // 4. 1-Click Quick Scoped REDRELAY_URI Generator right from Overview
  app.post("/api/overview/quick-uri", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const nodeId = String(b.nodeId || "").trim();
      const doc = await Node.findOne({ ownerId: req.user._id, nodeId, revoked: false }).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "Select a linked node first" });

      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const name = String(b.name || ("app_db" + db + "_" + randomHex(2))).trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
      const role = b.role === "readonly" ? "readonly" : "readwrite";
      const keyPrefix = String(b.keyPrefix || "").trim().slice(0, 32);
      const rawToken = "jrt_" + randomHex(20);
      const baseUrl = getBaseUrl(req);
      const connectionUri = buildConnectionUri({ baseUrl, secret: rawToken, db, nodeId: doc.nodeId, app: name });
      const uriHint = maskConnectionUri(connectionUri);

      const created = await ApiToken.create({
        tokenHash: hmacTokenHash(rawToken),
        tokenPrefix: maskSecretHint(rawToken),
        uriHint,
        defaultDb: db,
        ownerId: req.user._id,
        nodeId: doc.nodeId,
        name,
        allowedDbs: [db],
        role,
        keyPrefix,
        rateLimitPerMin: 3000,
        description: "Quick-generated from Overview Studio",
        tags: ["quick", "db" + db],
        paused: false
      });

      recordAuditLog({
        ownerId: req.user._id, nodeId: doc.nodeId, category: "TOKEN", action: "overview_quick_uri_created",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Quick-generated REDRELAY_URI token '" + name + "' for DB " + db
      });
      res.json({
        ok: true,
        rawToken,
        connectionUri,
        envLine: "REDRELAY_URI=" + connectionUri,
        token: { id: String(created._id), name: created.name, role: created.role, tokenPrefix: created.tokenPrefix, uriHint }
      });
    } catch (err) { safeError(res, err, "Quick URI generation failed"); }
  });

  // 5. 8-Point Connection & Survival Doctor
  app.post("/api/overview/doctor", requireAuth, async (req, res) => {
    try {
      const nodeId = String((req.body && req.body.nodeId) || "").trim();
      const doc = await Node.findOne({ ownerId: req.user._id, nodeId, revoked: false }).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "Link a device first to run Connection Doctor" });

      const live = doc.runtimeType === "github" ? getActiveNodeForOwner(doc.nodeId, req.user._id) : activeNodes.get(doc.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);
      const checks = [];
      const dbOk = mongoose.connection.readyState === 1;
      checks.push({ ok: dbOk, label: "Hub MongoDB Atlas", detail: dbOk ? "Connected" : "Degraded", fixTab: "logs" });
      checks.push({ ok: primaryHubLease.isValid(), label: "Primary Hub Lease", detail: primaryHubLease.isValid() ? "Active Leader" : "Standby", fixTab: "overview" });
      checks.push({ ok: online, label: "Edge WSS Uplink", detail: online ? ("Online (" + doc.nodeName + ")") : "Offline — start redrelay agent", fixTab: "guide" });

      let pingMs = null;
      if (online) {
        const t0 = performance.now();
        try {
          await sendToNode(doc.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["PING"], role: "readonly", isConsoleCli: true, sourceTag: "DOCTOR_PING" }, 5000);
          pingMs = Number((performance.now() - t0).toFixed(1));
          checks.push({ ok: pingMs < 350, label: "Live E2E Redis PING", detail: "PONG in " + pingMs + "ms", fixTab: "perf" });
        } catch (e) {
          checks.push({ ok: false, label: "Live E2E Redis PING", detail: e.message || "Failed", fixTab: "perf" });
        }
      } else {
        checks.push({ ok: false, label: "Live E2E Redis PING", detail: "Skipped (node offline)", fixTab: "devices" });
      }

      const tel = (online && live.lastTelemetry) ? live.lastTelemetry : (doc.lastTelemetry || {});
      const tmp = tel.temperature || {};
      const maxT = tmp.highestReliableC !== undefined ? tmp.highestReliableC : tmp.batteryC;
      checks.push({ ok: maxT == null || maxT < 44, label: "Thermal Safety", detail: maxT != null ? (maxT + "°C") : "Cloud / Cool", fixTab: "devices" });

      const red = (online && live.lastRedis) ? live.lastRedis : (doc.lastRedisSummary || {});
      const persOk = Boolean(red.aofEnabled || red.rdbLastBgsaveStatus === "ok");
      checks.push({ ok: persOk, label: "Persistence (AOF/RDB)", detail: persOk ? ("AOF=" + Boolean(red.aofEnabled) + " · RDB=" + (red.rdbLastBgsaveStatus || "ok")) : "Check persistence settings", fixTab: "backups" });

      const [tokCnt, snapCnt] = await Promise.all([
        ApiToken.countDocuments({ ownerId: req.user._id, nodeId: doc.nodeId, revoked: false }).catch(() => 0),
        NodeSnapshotManifest.countDocuments({ ownerId: req.user._id, logicalNodeId: doc.nodeId }).catch(() => 0)
      ]);
      checks.push({ ok: tokCnt > 0, label: "Least-Privilege API Tokens", detail: tokCnt > 0 ? (tokCnt + " scoped jrt_ token(s)") : "Create a scoped jrt_ token", fixTab: "dbs" });
      const fo = mergeFailoverConfig(doc.failover);
      checks.push({ ok: Boolean(fo.enabled && fo.standbyNodeId) || snapCnt > 0, label: "HA Standby / Cloud Snapshots", detail: (fo.enabled && fo.standbyNodeId) ? "Standby armed" : (snapCnt > 0 ? (snapCnt + " MongoDB snapshot(s)") : "Single node (no standby)"), fixTab: "devices" });

      const passed = checks.filter((c) => c.ok).length;
      const score = Math.round((passed / checks.length) * 100);
      res.json({ ok: true, score, passed, total: checks.length, pingMs, checks });
    } catch (err) { safeError(res, err, "Doctor check failed"); }
  });

  // 6. Save User Overview Preferences & Personal Ops Scratchpad to MongoDB
  app.post("/api/overview/prefs", requireAuth, async (req, res) => {
    try {
      const clean = sanitizeOverviewPrefs(req.body);
      await SystemConfig.findOneAndUpdate(
        { ownerId: req.user._id, nodeId: null, scope: "overview_prefs" },
        { $set: { config: clean, updatedBy: req.user.username } },
        { upsert: true, returnDocument: "after" }
      );
      res.json({ ok: true, prefs: clean });
    } catch (err) { safeError(res, err, "Failed to save overview preferences"); }
  });

  // 7. Export Sanitized Executive Snapshot JSON
  app.get("/api/overview/export", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      const [nodes, openAlerts] = await Promise.all([
        Node.find({ ownerId: uid, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId nodeName runtimeType group tags maintenance agentVersion lastSeenAt").lean(),
        Alert.find({ ownerId: uid, status: "open" }).select("nodeId code severity title message occurrences lastSeenAt").lean()
      ]);
      const report = {
        exportedAt: new Date().toISOString(),
        owner: req.user.username,
        hubUptimeSec: Math.floor(process.uptime()),
        nodes,
        openAlerts
      };
      res.json({ ok: true, filename: "redrelay-overview-report-" + Date.now() + ".json", report });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  sanitizeOverviewPrefs,
  computeOverviewHealth,
  buildOnboardingMilestones,
  attachOverviewRoutes
};


