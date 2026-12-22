"use strict";

const mongoose = require("mongoose");
const { Node, Alert, NodeSnapshot, NodeSnapshotChunk, NodeSnapshotManifest, AuditLog } = require("./models");
const { assertSafeWebhookUrl, signWebhookPayload } = require("./utils/crypto");
const { recordAuditLog, saveSystemConfig } = require("./db-logger");
const { ALERT_PRESETS, mergeAlertConfig, evaluateAlertConditions, markAlertResolvedCooldown } = require("./alerts");
const { captureNodeSnapshot } = require("./failover");
const { activeNodes, sendToNode, getLatencyStats, clearNodeAlertMetrics, getActiveNodeForOwner, broadcastToOwner } = require("./relay");

function buildAlertTimeline(alerts) {
  const buckets = 12;
  const spanMs = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const start = now - spanMs;
  const step = spanMs / buckets;
  const out = Array.from({ length: buckets }, (_, i) => {
    const d = new Date(start + i * step);
    return {
      label: String(d.getHours()).padStart(2, "0") + ":00",
      critical: 0,
      warn: 0,
      resolved: 0
    };
  });
  for (const a of alerts || []) {
    const ms = new Date(a.lastSeenAt || a.firstSeenAt || 0).getTime();
    if (!Number.isFinite(ms) || ms < start) continue;
    const idx = Math.min(buckets - 1, Math.max(0, Math.floor((ms - start) / step)));
    if (a.status === "resolved") out[idx].resolved++;
    else if (a.severity === "critical") out[idx].critical++;
    else out[idx].warn++;
  }
  return out;
}

function buildLiveSensorSnapshot(nodeDoc, liveRec) {
  const tel = (liveRec && liveRec.lastTelemetry) ? liveRec.lastTelemetry : (nodeDoc.lastTelemetry || {});
  const red = (liveRec && liveRec.lastRedis) ? liveRec.lastRedis : (nodeDoc.lastRedisSummary || {});
  const lat = getLatencyStats(nodeDoc.nodeId) || {};
  const cpuPct = tel.cpu && typeof tel.cpu.usagePct === "number" ? Number(tel.cpu.usagePct) : null;
  const memPct = tel.memory && typeof tel.memory.usedPct === "number" ? Number(tel.memory.usedPct) : null;
  const tmp = tel.temperature || {};
  const tempC = typeof tmp.highestReliableC === "number" ? Number(tmp.highestReliableC) : (typeof tmp.batteryC === "number" ? Number(tmp.batteryC) : null);
  const bat = tel.battery || {};
  const batteryPct = (!bat.redacted && typeof bat.percentage === "number") ? Number(bat.percentage) : null;
  const redisMemPct = (red.maxMemoryBytes > 0 && red.usedMemoryBytes >= 0)
    ? Math.round((red.usedMemoryBytes / red.maxMemoryBytes) * 100)
    : null;
  const p95Ms = lat.hub_agent_rtt_ms && typeof lat.hub_agent_rtt_ms.p95 === "number" ? Number(lat.hub_agent_rtt_ms.p95) : null;
  const errPct = typeof lat.windowErrorRatePct === "number" ? Number(lat.windowErrorRatePct) : Number(lat.errorRatePct || 0);
  const queueDepth = Number(lat.queueDepth || 0);
  return { cpuPct, memPct, tempC, batteryPct, charging: Boolean(bat.charging), redisMemPct, p95Ms, errPct, queueDepth };
}

function attachReliabilityRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, extractClientIp } = deps;

  // ==================== A. ADVANCED ALERTS COMMAND CENTER ROUTES ====================

  // 1. Unified Alerts Overview (Config, Presets, Live Sensor Readings, Timeline, Active Rules & Incidents)
  app.get("/api/nodes/:nodeId/alerts/overview", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);
      const cfg = mergeAlertConfig(n.alertConfig);
      const alerts = await Alert.find({ ownerId: req.user._id, nodeId: n.nodeId }).sort({ lastSeenAt: -1 }).limit(120).lean();

      const sensors = buildLiveSensorSnapshot(n, online ? live : null);
      const liveEval = evaluateAlertConditions({
        telemetry: (online && live.lastTelemetry) ? live.lastTelemetry : n.lastTelemetry,
        redis: (online && live.lastRedis) ? live.lastRedis : n.lastRedisSummary,
        latency: getLatencyStats(n.nodeId),
        pendingQueueDepth: sensors.queueDepth,
        reconnectsIn5m: 0,
        alertConfig: cfg
      });
      const firingCodes = new Set(liveEval.map((x) => x.code));

      const openAlerts = alerts.filter((a) => a.status === "open");
      const ackAlerts = alerts.filter((a) => a.status === "acknowledged");
      const resAlerts = alerts.filter((a) => a.status === "resolved");
      const critOpen = openAlerts.filter((a) => a.severity === "critical").length;
      const warnOpen = openAlerts.filter((a) => a.severity !== "critical").length;

      const mutedActive = Boolean(cfg.mutedUntil && new Date(cfg.mutedUntil).getTime() > Date.now());
      const rulesMatrix = [
        { code: "HIGH_LATENCY", label: "Hub-Agent P95 RTT", limit: cfg.latencyP95Ms + "ms", current: sensors.p95Ms != null ? sensors.p95Ms + "ms" : "Unmeasured", state: firingCodes.has("HIGH_LATENCY") ? "firing" : "ok" },
        { code: "HIGH_ERROR_RATE", label: "Rolling Error Rate", limit: cfg.errorRatePct + "%", current: sensors.errPct + "%", state: firingCodes.has("HIGH_ERROR_RATE") ? "firing" : "ok" },
        { code: "HIGH_CPU", label: "Device CPU Usage", limit: cfg.cpuPct + "%", current: sensors.cpuPct != null ? sensors.cpuPct + "%" : "--", state: firingCodes.has("HIGH_CPU") ? "firing" : "ok" },
        { code: "HIGH_MEMORY", label: "System RAM Usage", limit: cfg.memoryPct + "%", current: sensors.memPct != null ? sensors.memPct + "%" : "--", state: firingCodes.has("HIGH_MEMORY") ? "firing" : "ok" },
        { code: "REDIS_MEM_HIGH", label: "Redis MaxMemory Pressure", limit: cfg.memoryPct + "%", current: sensors.redisMemPct != null ? sensors.redisMemPct + "%" : "--", state: firingCodes.has("REDIS_MEM_HIGH") ? "firing" : "ok" },
        { code: "HIGH_TEMP", label: "Thermal Safety Sensor", limit: cfg.tempC + "°C", current: sensors.tempC != null ? sensors.tempC + "°C" : "--", state: firingCodes.has("HIGH_TEMP") ? "firing" : "ok" },
        { code: "LOW_BATTERY", label: "Battery Floor (Discharging)", limit: cfg.batteryLowPct + "%", current: sensors.batteryPct != null ? (sensors.batteryPct + "%" + (sensors.charging ? " ⚡" : "")) : "AC/Cloud", state: firingCodes.has("LOW_BATTERY") ? "firing" : "ok" },
        { code: "QUEUE_CONGESTION", label: "Relay Queue Depth", limit: cfg.queueDepth + " reqs", current: String(sensors.queueDepth), state: firingCodes.has("QUEUE_CONGESTION") ? "firing" : "ok" }
      ];

      res.json({
        ok: true,
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        online,
        alertConfig: cfg,
        mutedActive,
        presets: ALERT_PRESETS,
        sensors,
        rulesMatrix,
        timeline: buildAlertTimeline(alerts),
        stats: {
          total: alerts.length,
          open: openAlerts.length,
          acknowledged: ackAlerts.length,
          resolved: resAlerts.length,
          criticalOpen: critOpen,
          warnOpen
        },
        alerts: alerts.map((a) => ({
          id: String(a._id),
          code: a.code,
          severity: a.severity,
          title: a.title,
          message: a.message,
          status: a.status,
          occurrences: a.occurrences || 1,
          firstSeenAt: a.firstSeenAt,
          lastSeenAt: a.lastSeenAt,
          acknowledgedAt: a.acknowledgedAt || null,
          resolvedAt: a.resolvedAt || null
        }))
      });
    } catch (err) { safeError(res, err, "Failed to load alert overview"); }
  });

  // 2. Bulk Alert Operations (ack_all, resolve_all, clear_resolved, delete_one)
  app.post("/api/nodes/:nodeId/alerts/bulk", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const action = String((req.body && req.body.action) || "").trim();
      const scopeAll = Boolean(req.body && req.body.scope === "all");
      const liveForNode = getActiveNodeForOwner(req.nodeDoc.nodeId, req.user._id);
      const nodeIds = Array.from(new Set([req.nodeDoc.nodeId, liveForNode && liveForNode.nodeId].filter(Boolean)));
      const baseFilter = scopeAll
        ? { ownerId: req.user._id }
        : (req.nodeDoc.runtimeType === "github"
          ? { ownerId: req.user._id, $or: [{ nodeId: { $in: nodeIds } }, { nodeId: /^nd_ghr_/ }] }
          : { ownerId: req.user._id, nodeId: { $in: nodeIds } });
      let affected = 0;

      if (action === "ack_all") {
        const r = await Alert.updateMany({ ...baseFilter, status: "open" }, { $set: { status: "acknowledged", acknowledgedAt: new Date() } });
        affected = r.modifiedCount || 0;
      } else if (action === "resolve_all") {
        const openDocs = await Alert.find({ ...baseFilter, status: { $in: ["open", "acknowledged"] } }).select("nodeId code").lean().catch(() => []);
        const r = await Alert.updateMany({ ...baseFilter, status: { $in: ["open", "acknowledged"] } }, { $set: { status: "resolved", resolvedAt: new Date() } });
        affected = r.modifiedCount || 0;
        const touchedNodes = new Set(nodeIds);
        for (const d of openDocs) {
          if (d && d.nodeId) {
            touchedNodes.add(d.nodeId);
            markAlertResolvedCooldown(d.nodeId, d.code);
          }
        }
        for (const tid of touchedNodes) {
          markAlertResolvedCooldown(tid, null);
          clearNodeAlertMetrics(tid);
        }
      } else if (action === "clear_resolved") {
        const r = await Alert.deleteMany({ ...baseFilter, status: "resolved" });
        affected = r.deletedCount || 0;
      } else if (action === "delete_one") {
        const id = String((req.body && req.body.alertId) || "").trim();
        if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid alert ID" });
        const r = await Alert.deleteOne({ ownerId: req.user._id, _id: id });
        affected = r.deletedCount || 0;
      } else {
        return res.status(400).json({ ok: false, error: "Unsupported bulk alert action" });
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "alerts_bulk_" + action,
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Alert bulk action (" + action + ") affected " + affected + " record(s)"
      });
      res.json({ ok: true, action, affected });
    } catch (err) { safeError(res, err); }
  });

  // 3. Snooze / Mute Alerts Window (0 = unmute, else minutes 5..1440)
  app.post("/api/nodes/:nodeId/alerts/mute", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const mins = Math.max(0, Math.min(1440, Number((req.body && req.body.minutes) || 0)));
      const nextUntil = mins > 0 ? new Date(Date.now() + mins * 60 * 1000).toISOString() : null;
      const merged = mergeAlertConfig(Object.assign({}, req.nodeDoc.alertConfig || {}, { mutedUntil: nextUntil }));
      await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { alertConfig: merged } });
      const live = activeNodes.get(req.nodeDoc.nodeId);
      if (live) live.alertConfig = merged;
      const routedLiveMute = getActiveNodeForOwner(req.nodeDoc.nodeId, req.user._id);
      if (routedLiveMute && routedLiveMute !== live) routedLiveMute.alertConfig = merged;
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: mins > 0 ? "alerts_muted" : "alerts_unmuted",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: mins > 0 ? ("Snoozed alert webhooks for " + mins + "m on " + req.nodeDoc.nodeName) : ("Unmuted alerts on " + req.nodeDoc.nodeName)
      });
      res.json({ ok: true, mutedUntil: nextUntil, mutedActive: Boolean(nextUntil) });
    } catch (err) { safeError(res, err); }
  });

  // 4. Live SSRF-Safe Outbound HTTPS Webhook Probe (with HMAC-SHA256 signature)
  app.post("/api/nodes/:nodeId/alerts/test-webhook", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const cfg = mergeAlertConfig(req.nodeDoc.alertConfig);
      const target = String((req.body && req.body.webhookUrl) || cfg.webhookUrl || "").trim();
      if (!target) return res.status(400).json({ ok: false, error: "Enter an https:// webhook URL first" });
      const safeUrl = await assertSafeWebhookUrl(target);
      const payload = JSON.stringify({
        event: "redrelay_alert_test",
        nodeId: req.nodeDoc.nodeId,
        nodeName: req.nodeDoc.nodeName,
        severity: "info",
        title: "RedRelay Webhook Test Probe",
        message: "Signed test delivery from RedRelay Central Hub Alert Engine.",
        at: new Date().toISOString()
      });
      const t0 = Date.now();
      const resp = await fetch(safeUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "RedRelay-Alert-Engine/4.5",
          "X-RedRelay-Signature": signWebhookPayload(payload)
        },
        body: payload,
        signal: AbortSignal.timeout(6000)
      });
      const latencyMs = Date.now() - t0;
      res.json({
        ok: resp.ok,
        statusCode: resp.status,
        latencyMs,
        signed: true,
        message: resp.ok ? ("Webhook delivered (HTTP " + resp.status + ") in " + latencyMs + "ms") : ("Webhook endpoint returned HTTP " + resp.status)
      });
    } catch (err) { safeError(res, err, "Webhook test delivery failed"); }
  });

  // 5. Simulate Safe Test Incident (tests full notification bell + SSE + resolution workflow)
  app.post("/api/nodes/:nodeId/alerts/simulate", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const created = await Alert.create({
        ownerId: req.user._id,
        nodeId: req.nodeDoc.nodeId,
        code: "TEST_INCIDENT",
        severity: (req.body && req.body.severity === "critical") ? "critical" : "warn",
        title: "Simulated Test Alert",
        message: "Manual test incident triggered by @" + req.user.username + " — safe to resolve anytime.",
        status: "open"
      });
      broadcastToOwner(req.user._id, "alert", {
        id: String(created._id),
        nodeId: req.nodeDoc.nodeId,
        code: created.code,
        severity: created.severity,
        title: created.title,
        message: created.message
      }, req.nodeDoc.nodeId);
      res.json({ ok: true, alert: { id: String(created._id), code: created.code, severity: created.severity, title: created.title, message: created.message, status: created.status } });
    } catch (err) { safeError(res, err); }
  });

  // ==================== B. ADVANCED BACKUPS & DR COMMAND CENTER ROUTES ====================

  // 6. Resilient Backups & Cloud Snapshots Overview (works BOTH when device is Online AND Offline!)
  app.get("/api/nodes/:nodeId/backups/overview", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);

      const [manifests, auditLogs] = await Promise.all([
        NodeSnapshotManifest.find({ ownerId: req.user._id, logicalNodeId: n.nodeId }).sort({ createdAt: -1 }).limit(20).lean().catch(() => []),
        AuditLog.find({
          ownerId: req.user._id,
          nodeId: n.nodeId,
          $or: [{ category: "BACKUP" }, { action: /backup|snapshot|bgsave/i }]
        }).sort({ timestamp: -1 }).limit(15).lean().catch(() => [])
      ]);

      const snapCfg = n.configSnapshot || {};
      let policy = {
        backupIntervalMin: Number(snapCfg.backupIntervalMin || 60),
        backupRetentionCount: Number(snapCfg.backupRetentionCount || 10),
        backupEncrypt: snapCfg.backupEncrypt !== undefined ? Boolean(snapCfg.backupEncrypt) : true,
        backupKeyId: snapCfg.backupKeyId || "bk_v1",
        offsiteBackup: snapCfg.offsiteBackup || { enabled: false, endpoint: "", bucket: "", region: "auto", prefix: "redrelay-backups/", accessKeyId: "", hasSecret: false }
      };

      let localStatus = {
        available: false,
        offlineReason: online ? null : "Edge device is currently offline. Local ~/.redrelay/backups will appear automatically when it reconnects — Cloud Snapshots in MongoDB remain available below.",
        backups: [],
        failures: [],
        lastRestore: null,
        retentionCount: policy.backupRetentionCount,
        intervalMin: policy.backupIntervalMin,
        note: "Stored locally on device (~/.redrelay/backups) with SHA-256 verification & AES-256-GCM (RRB3)."
      };

      if (online) {
        try {
          const [bRes, sRes] = await Promise.all([
            sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "backup_list" }, 10000),
            sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "agent_config_get" }, 6000).catch(() => null)
          ]);
          if (bRes) {
            localStatus = Object.assign({}, localStatus, bRes, { available: true, offlineReason: null });
          }
          if (sRes && sRes.settings) {
            const s = sRes.settings;
            policy = {
              backupIntervalMin: Number(s.backupIntervalMin || policy.backupIntervalMin),
              backupRetentionCount: Number(s.backupRetentionCount || policy.backupRetentionCount),
              backupEncrypt: s.backupEncrypt !== undefined ? Boolean(s.backupEncrypt) : policy.backupEncrypt,
              backupKeyId: s.backupKeyId || policy.backupKeyId,
              offsiteBackup: s.offsiteBackup || policy.offsiteBackup
            };
          }
        } catch (err) {
          localStatus.offlineReason = "Could not query live backup list from device: " + (err && err.message ? err.message : "timeout");
        }
      }

      const localBackups = Array.isArray(localStatus.backups) ? localStatus.backups : [];
      const totalLocalBytes = localBackups.reduce((acc, b) => acc + Number(b.storedSizeBytes || 0), 0);
      const verifiedCount = localBackups.filter((b) => b.verified).length;
      const encryptedCount = localBackups.filter((b) => b.encrypted).length;
      const totalCloudBytes = manifests.reduce((acc, m) => acc + Number(m.totalBytes || 0), 0);

      res.json({
        ok: true,
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        online,
        local: localStatus,
        policy,
        cloudSnapshots: manifests.map((m) => ({
          generationId: m.generationId,
          sourceNodeId: m.sourceNodeId,
          status: m.status,
          consistencyMode: m.consistencyMode,
          totalKeys: Number(m.totalRecordCount || 0),
          totalBytes: Number(m.totalBytes || 0),
          dbs: Array.isArray(m.databaseCoverage) ? m.databaseCoverage : [],
          chunkCount: Number(m.storedChunkCount || 0),
          sha256: m.aggregateSha256 || "",
          concurrentMutationsDetected: Boolean(m.concurrentMutationsDetected),
          completedAt: m.completedAt || m.createdAt
        })),
        auditLogs,
        stats: {
          localCount: localBackups.length,
          verifiedCount,
          encryptedCount,
          totalLocalBytes,
          cloudCount: manifests.length,
          totalCloudBytes,
          failureCount: Array.isArray(localStatus.failures) ? localStatus.failures.length : 0
        }
      });
    } catch (err) { safeError(res, err, "Failed to load backups overview"); }
  });

  // 7. Update Backup Schedule, Retention, Encryption & Offsite S3/R2 Policy
  app.post("/api/nodes/:nodeId/backups/policy", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const patchPayload = {};
      if (b.backupIntervalMin !== undefined) patchPayload.backupIntervalMin = Math.max(15, Math.min(1440, Math.round(Number(b.backupIntervalMin || 60))));
      if (b.backupRetentionCount !== undefined) patchPayload.backupRetentionCount = Math.max(2, Math.min(50, Math.round(Number(b.backupRetentionCount || 10))));
      if (typeof b.backupEncrypt === "boolean") patchPayload.backupEncrypt = b.backupEncrypt;
      if (b.offsiteBackup && typeof b.offsiteBackup === "object") {
        patchPayload.offsiteBackup = {
          enabled: Boolean(b.offsiteBackup.enabled),
          endpoint: String(b.offsiteBackup.endpoint || "").trim().slice(0, 200),
          bucket: String(b.offsiteBackup.bucket || "").trim().slice(0, 80),
          region: String(b.offsiteBackup.region || "auto").trim().slice(0, 40),
          prefix: String(b.offsiteBackup.prefix || "redrelay-backups/").trim().slice(0, 80),
          accessKeyId: String(b.offsiteBackup.accessKeyId || "").trim().slice(0, 128)
        };
        if (typeof b.offsiteBackup.secretAccessKey === "string" && b.offsiteBackup.secretAccessKey.trim()) {
          patchPayload.offsiteBackup.secretAccessKey = b.offsiteBackup.secretAccessKey.trim().slice(0, 256);
        }
      }

      const n = req.nodeDoc;
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);
      let appliedLive = false;

      if (online) {
        await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "agent_config_update", payload: patchPayload }, 12000);
        appliedLive = true;
      }

      // Always store redacted safe copy in MongoDB (NEVER store raw secretAccessKey)
      const safeStore = Object.assign({}, n.configSnapshot || {}, {
        backupIntervalMin: patchPayload.backupIntervalMin ?? (n.configSnapshot && n.configSnapshot.backupIntervalMin) ?? 60,
        backupRetentionCount: patchPayload.backupRetentionCount ?? (n.configSnapshot && n.configSnapshot.backupRetentionCount) ?? 10,
        backupEncrypt: patchPayload.backupEncrypt !== undefined ? patchPayload.backupEncrypt : ((n.configSnapshot && n.configSnapshot.backupEncrypt) !== false)
      });
      if (patchPayload.offsiteBackup) {
        const prevOff = (n.configSnapshot && n.configSnapshot.offsiteBackup) || {};
        safeStore.offsiteBackup = {
          enabled: patchPayload.offsiteBackup.enabled,
          endpoint: patchPayload.offsiteBackup.endpoint,
          bucket: patchPayload.offsiteBackup.bucket,
          region: patchPayload.offsiteBackup.region,
          prefix: patchPayload.offsiteBackup.prefix,
          accessKeyId: patchPayload.offsiteBackup.accessKeyId,
          hasSecret: Boolean(patchPayload.offsiteBackup.secretAccessKey || prevOff.hasSecret)
        };
      }
      await Node.updateOne({ nodeId: n.nodeId, ownerId: req.user._id }, { $set: { configSnapshot: safeStore } });
      saveSystemConfig({ ownerId: req.user._id, nodeId: n.nodeId, scope: "backup_policy", config: safeStore, updatedBy: req.user.username });
      recordAuditLog({
        ownerId: req.user._id, nodeId: n.nodeId, category: "BACKUP", action: "backup_policy_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated backup policy (every " + safeStore.backupIntervalMin + "m, keep " + safeStore.backupRetentionCount + ", encrypt=" + safeStore.backupEncrypt + ", live=" + appliedLive + ")"
      });
      res.json({ ok: true, appliedLive, policy: safeStore });
    } catch (err) { safeError(res, err, "Failed to save backup policy"); }
  });

  // 8. 1-Click Capture Immutable Hub Cloud Snapshot to MongoDB
  app.post("/api/nodes/:nodeId/backups/cloud-snapshot", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const snap = await captureNodeSnapshot(req.nodeDoc.nodeId, req.user._id, { silent: false });
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "BACKUP", action: "cloud_snapshot_captured",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Captured MongoDB Cloud Snapshot (" + (snap.totalKeys || 0) + " keys across " + (snap.dbsCaptured || 0) + " DBs)"
      });
      res.json({ ok: true, snapshot: snap });
    } catch (err) { safeError(res, err, "Cloud snapshot capture failed"); }
  });

  // 9. Prune an Old Immutable MongoDB Cloud Snapshot Generation
  app.delete("/api/nodes/:nodeId/backups/cloud-snapshots/:generationId", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const genId = String(req.params.generationId || "").trim().slice(0, 80);
      if (!genId) return res.status(400).json({ ok: false, error: "generationId required" });
      const manifest = await NodeSnapshotManifest.findOne({ generationId: genId, ownerId: req.user._id, logicalNodeId: req.nodeDoc.nodeId }).lean();
      if (!manifest) return res.status(404).json({ ok: false, error: "Cloud snapshot generation not found" });

      await Promise.all([
        NodeSnapshotManifest.deleteOne({ _id: manifest._id }),
        NodeSnapshot.deleteMany({ ownerId: req.user._id, logicalNodeId: req.nodeDoc.nodeId, generationId: genId }),
        NodeSnapshotChunk.deleteMany({ ownerId: req.user._id, logicalNodeId: req.nodeDoc.nodeId, generationId: genId })
      ]);
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "BACKUP", action: "cloud_snapshot_deleted",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Deleted MongoDB Cloud Snapshot generation " + genId
      });
      res.json({ ok: true, deleted: genId });
    } catch (err) { safeError(res, err, "Failed to delete cloud snapshot"); }
  });
}

module.exports = {
  buildAlertTimeline,
  buildLiveSensorSnapshot,
  attachReliabilityRoutes
};


