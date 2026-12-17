"use strict";

const { Node, DatabaseRecord, ApiToken, NodeSnapshot } = require("./models");
const { encryptSecret, decryptSecret } = require("./utils/crypto");
const { recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const {
  activeNodes, sendToNode, broadcastToOwner, invalidateAuthCache, getActiveNodeForOwner,
  hotCache, getLatencyStats, setNodeFailoverRoute, getNodeFailoverRoute, registerLifecycleHooks, resolveEffectiveNodeId
} = require("./relay");

const offlineFailoverTimers = new Map(); // logicalNodeId -> timer
const snapshotInProgress = new Set();
const preemptiveCooldown = new Map(); // nodeId -> lastTs
let snapshotSchedulerTimer = null;
let emergencyBackupHandler = null;
let githubRunnerOfflineHandler = null;
function registerEmergencyBackupHandler(fn) { emergencyBackupHandler = typeof fn === "function" ? fn : null; }
function registerGithubRunnerOfflineHandler(fn) { githubRunnerOfflineHandler = typeof fn === "function" ? fn : null; }

function mergeFailoverConfig(raw) {
  const s = (raw && typeof raw === "object") ? raw : {};
  return {
    enabled: s.enabled !== false,
    autoFailoverAfterSec: Math.max(10, Math.min(600, Number(s.autoFailoverAfterSec || 30))),
    snapshotIntervalMin: Math.max(5, Math.min(240, Number(s.snapshotIntervalMin || 15))),
    preemptiveBatteryPct: Math.max(5, Math.min(30, Number(s.preemptiveBatteryPct || 10))),
    preferredBackupNodeIds: Array.isArray(s.preferredBackupNodeIds) ? s.preferredBackupNodeIds.map(String).slice(0, 10) : [],
    activeTargetNodeId: s.activeTargetNodeId || null,
    lastFailoverAt: s.lastFailoverAt || null,
    lastFailoverReason: s.lastFailoverReason || "",
    lastSnapshotAt: s.lastSnapshotAt || null,
    failbackPending: Boolean(s.failbackPending)
  };
}

async function selectBestStandbyNode(ownerId, excludeNodeId, preferredIds) {
  const docs = await Node.find({ ownerId, revoked: false, isEphemeralSlot: { $ne: true }, maintenance: { $ne: true }, nodeId: { $ne: excludeNodeId } }).lean();
  const prefList = Array.isArray(preferredIds) ? preferredIds.map(String) : [];
  const candidates = [];

  for (const n of docs) {
    const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, ownerId) : activeNodes.get(n.nodeId);
    if (!live || !live.ws || live.ws.readyState !== 1 || live.healthy === false) continue;
    const hw = live.lastTelemetry || n.lastTelemetry || {};
    const memPct = hw.memory && typeof hw.memory.usedPct === "number" ? hw.memory.usedPct : 50;
    const bat = hw.battery || {};
    // Avoid failing over onto another phone that is itself about to die!
    if (!bat.redacted && typeof bat.percentage === "number" && !bat.charging && bat.percentage <= 12) continue;
    const lat = getLatencyStats(n.nodeId);
    const ewma = lat && typeof lat.ewmaRttMs === "number" ? lat.ewmaRttMs : 150;
    const prefIdx = prefList.indexOf(n.nodeId);
    const score = (prefIdx >= 0 ? (1000 - prefIdx * 50) : 0) + (100 - memPct) * 2 - Math.min(300, ewma * 0.25);
    candidates.push({ node: n, score, memPct, ewma });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].node : null;
}

async function captureNodeSnapshot(logicalNodeId, ownerId, opts) {
  const o = opts || {};
  if (snapshotInProgress.has(logicalNodeId)) {
    return { skipped: true, reason: "snapshot_already_running" };
  }
  snapshotInProgress.add(logicalNodeId);
  try {
    const nodeDoc = await Node.findOne({ nodeId: logicalNodeId, ownerId, revoked: false }).lean();
    if (!nodeDoc) throw Object.assign(new Error("Node not found"), { statusCode: 404 });

    // Capture from currently active node (follows multi-hop failover chain to live runner!)
    const sourceNodeId = o.sourceNodeId || resolveEffectiveNodeId(logicalNodeId, ownerId) || logicalNodeId;
    const live = activeNodes.get(sourceNodeId);
    if (!live || !live.ws || live.ws.readyState !== 1) {
      throw Object.assign(new Error("Source node is offline — cannot capture live snapshot"), { statusCode: 503 });
    }

    // Discover active DBs (DB 0 + any configured in dbMeta + any non-empty DBs from Redis summary)
    const dbSet = new Set([0]);
    if (nodeDoc.dbMeta && typeof nodeDoc.dbMeta === "object") {
      for (const k of Object.keys(nodeDoc.dbMeta)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx <= 31) dbSet.add(idx);
      }
    }
    const red = live.lastRedis || nodeDoc.lastRedisSummary;
    if (red && Array.isArray(red.dbs)) {
      for (const d of red.dbs) if (d.keys > 0) dbSet.add(d.db);
    }

    const dbList = Array.from(dbSet).sort((a, b) => a - b).slice(0, 16);
    let totalKeys = 0, totalBytes = 0, dbsCaptured = 0;

    for (const dbIdx of dbList) {
      const exp = await sendToNode(sourceNodeId, ownerId, {
        type: "admin_op",
        _directNode: true,
        op: "db_export",
        payload: { db: dbIdx, maxKeys: 400, maxKeyBytes: 262144, maxTotalBytes: 2 * 1024 * 1024 }
      }, 25000);

      const records = Array.isArray(exp.records) ? exp.records : [];
      const meta = (nodeDoc.dbMeta && nodeDoc.dbMeta[String(dbIdx)]) || null;
      const encryptedRecords = encryptSecret(JSON.stringify(records));
      const byteSize = Number(exp.totalBytes || 0);

      await NodeSnapshot.findOneAndUpdate(
        { logicalNodeId, dbIndex: dbIdx },
        {
          $set: {
            ownerId,
            sourceNodeId,
            dbMeta: meta,
            keyCount: records.length,
            byteSize,
            encryptedRecords,
            capturedAt: new Date()
          }
        },
        { upsert: true }
      );
      totalKeys += records.length;
      totalBytes += byteSize;
      dbsCaptured++;
    }

    const nowIso = new Date().toISOString();
    const nextDurability = nodeDoc.runtimeType === "render" && nodeDoc.durabilityClass === "ephemeral"
      ? "hub_mirrored"
      : (nodeDoc.durabilityClass || "persistent_disk");

    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.lastSnapshotAt": nowIso, durabilityClass: nextDurability } }
    );

    if (!o.silent) {
      recordAuditLog({
        ownerId, nodeId: logicalNodeId, category: "BACKUP", action: "hub_snapshot_captured",
        level: "info", actor: o.actor || "hub_mirror", ip: o.ip || "",
        message: "Mirrored " + totalKeys + " keys across " + dbsCaptured + " DB(s) into encrypted Hub snapshot"
      });
    }

    return { ok: true, logicalNodeId, sourceNodeId, dbsCaptured, totalKeys, totalBytes, capturedAt: nowIso, durabilityClass: nextDurability };
  } finally {
    snapshotInProgress.delete(logicalNodeId);
  }
}

async function restoreSnapshotToTarget(logicalNodeId, targetNodeId, ownerId) {
  const snaps = await NodeSnapshot.find({ logicalNodeId, ownerId }).sort({ dbIndex: 1 }).lean();
  let dbsRestored = 0, keysRestored = 0, failedKeys = 0;
  const restoredDbMeta = {};

  for (const sn of snaps) {
    const plain = decryptSecret(sn.encryptedRecords);
    if (!plain) continue;
    let records = [];
    try { records = JSON.parse(plain); } catch { continue; }
    if (sn.dbMeta) restoredDbMeta[String(sn.dbIndex)] = sn.dbMeta;
    if (records.length > 0) {
      const imp = await sendToNode(targetNodeId, ownerId, {
        type: "admin_op",
        _directNode: true,
        op: "db_import",
        payload: { db: sn.dbIndex, records }
      }, 30000);
      keysRestored += Number(imp.imported || 0);
      failedKeys += Number(imp.failedCount || 0);
    }
    dbsRestored++;
  }
  return { dbsRestored, keysRestored, failedKeys, restoredDbMeta, snapshotCount: snaps.length };
}

async function migrateOrFailoverNode({ logicalNodeId, targetNodeId, ownerId, reason, migrateTokensPermanently, actor, ip }) {
  const primary = await Node.findOne({ nodeId: logicalNodeId, ownerId, revoked: false }).lean();
  if (!primary) throw Object.assign(new Error("Primary node not found"), { statusCode: 404 });

  const fCfg = mergeFailoverConfig(primary.failover);
  let targetDoc = null;
  if (targetNodeId) {
    targetDoc = await Node.findOne({ nodeId: targetNodeId, ownerId, revoked: false }).lean();
    if (!targetDoc) throw Object.assign(new Error("Target standby node not found"), { statusCode: 404 });
    const liveTarget = targetDoc.runtimeType === "github" ? getActiveNodeForOwner(targetDoc.nodeId, ownerId) : activeNodes.get(targetDoc.nodeId);
    if (!liveTarget || !liveTarget.ws || liveTarget.ws.readyState !== 1) {
      throw Object.assign(new Error("Selected target node is currently offline"), { statusCode: 503 });
    }
  } else {
    targetDoc = await selectBestStandbyNode(ownerId, logicalNodeId, fCfg.preferredBackupNodeIds);
    if (!targetDoc) throw Object.assign(new Error("No healthy online standby node available for failover"), { statusCode: 503 });
  }

  // If primary (or current source) is still online, grab a fresh live snapshot right before switching!
  const currentSource = getNodeFailoverRoute(logicalNodeId)?.targetNodeId || logicalNodeId;
  if (currentSource !== targetDoc.nodeId && activeNodes.has(currentSource)) {
    await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: currentSource, silent: true }).catch(() => {});
  }

  // Restore all encrypted DB keys onto the target device (resolving canonical GitHub -> live runner)
  const effectiveTargetId = resolveEffectiveNodeId(targetDoc.nodeId, ownerId);
  const restoreRes = await restoreSnapshotToTarget(logicalNodeId, effectiveTargetId, ownerId);

  // Merge DB names/labels (dbMeta) onto target node so Console shows exact DB names
  const mergedTargetMeta = Object.assign({}, targetDoc.dbMeta || {}, primary.dbMeta || {}, restoreRes.restoredDbMeta || {});
  await Node.updateOne({ nodeId: targetDoc.nodeId, ownerId }, { $set: { dbMeta: mergedTargetMeta } });
  for (const [dbKey, m] of Object.entries(mergedTargetMeta)) {
    syncDatabaseRecord({ ownerId, nodeId: targetDoc.nodeId, dbIndex: Number(dbKey), name: m.name, desc: m.desc, color: m.color });
  }

  let tokensMoved = 0;
  const nowIso = new Date().toISOString();

  if (migrateTokensPermanently) {
    // Permanent move: re-point all ApiTokens & DatabaseRecords to targetNodeId and clear virtual route
    const tokRes = await ApiToken.updateMany({ nodeId: logicalNodeId, ownerId, revoked: false }, { $set: { nodeId: targetDoc.nodeId } });
    tokensMoved = tokRes.modifiedCount || 0;
    setNodeFailoverRoute(logicalNodeId, null, ownerId);
    invalidateAuthCache();
    hotCache.invalidateNode(logicalNodeId);
    hotCache.invalidateNode(targetDoc.nodeId);
    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.activeTargetNodeId": null, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "permanent_migration", "failover.failbackPending": false } }
    );
  } else {
    // Zero-.env-change Virtual Failover: existing REDRELAY_URI & jrt_ tokens transparently hit targetNodeId!
    setNodeFailoverRoute(logicalNodeId, targetDoc.nodeId, ownerId, reason || "auto_failover");
    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.activeTargetNodeId": targetDoc.nodeId, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "auto_failover", "failover.failbackPending": false } }
    );
  }

  const summary = {
    logicalNodeId,
    logicalNodeName: primary.nodeName,
    targetNodeId: targetDoc.nodeId,
    targetNodeName: targetDoc.nodeName,
    mode: migrateTokensPermanently ? "permanent_migration" : "virtual_failover",
    reason: reason || "failover",
    dbsRestored: restoreRes.dbsRestored,
    keysRestored: restoreRes.keysRestored,
    failedKeys: restoreRes.failedKeys,
    tokensMoved,
    switchedAt: nowIso
  };

  recordAuditLog({
    ownerId, nodeId: logicalNodeId, category: "DEVICE",
    action: migrateTokensPermanently ? "device_migrated" : "auto_failover_activated",
    level: "warn", actor: actor || "hub_failover", ip: ip || "",
    message: (migrateTokensPermanently ? "Permanently migrated " : "Failed over ") + primary.nodeName + " -> " + targetDoc.nodeName + " (" + restoreRes.dbsRestored + " DBs, " + restoreRes.keysRestored + " keys restored)"
  });

  broadcastToOwner(ownerId, "failover_event", summary);
  return summary;
}

async function failbackNode({ logicalNodeId, ownerId, syncBackData, actor, ip }) {
  const primary = await Node.findOne({ nodeId: logicalNodeId, ownerId, revoked: false }).lean();
  if (!primary) throw Object.assign(new Error("Primary node not found"), { statusCode: 404 });
  const livePrimary = activeNodes.get(logicalNodeId);
  if (!livePrimary || !livePrimary.ws || livePrimary.ws.readyState !== 1) {
    throw Object.assign(new Error("Primary node must be ONLINE before failback"), { statusCode: 503 });
  }

  const activeRoute = getNodeFailoverRoute(logicalNodeId);
  const standbyId = (activeRoute && activeRoute.targetNodeId) || (primary.failover && primary.failover.activeTargetNodeId);
  let syncedKeys = 0, syncedDbs = 0;

  if (syncBackData !== false && standbyId && standbyId !== logicalNodeId) {
    if (activeNodes.has(standbyId)) {
      await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: standbyId, silent: true }).catch(() => {});
    }
    const res = await restoreSnapshotToTarget(logicalNodeId, logicalNodeId, ownerId);
    syncedKeys = res.keysRestored;
    syncedDbs = res.dbsRestored;
  }

  setNodeFailoverRoute(logicalNodeId, null, ownerId);
  await Node.updateOne(
    { nodeId: logicalNodeId, ownerId },
    { $set: { "failover.activeTargetNodeId": null, "failover.failbackPending": false, "failover.lastFailoverReason": "failback_completed" } }
  );

  const out = { logicalNodeId, primaryNodeName: primary.nodeName, previousStandbyId: standbyId || null, syncedDbs, syncedKeys, completedAt: new Date().toISOString() };
  recordAuditLog({
    ownerId, nodeId: logicalNodeId, category: "DEVICE", action: "failback_completed",
    level: "info", actor: actor || "hub_failover", ip: ip || "",
    message: "Safe failback completed to " + primary.nodeName + " (" + syncedKeys + " keys synced back across " + syncedDbs + " DBs)"
  });
  broadcastToOwner(ownerId, "failover_event", { ...out, mode: "failback" });
  return out;
}

function cancelOfflineFailover(nodeId) {
  const t = offlineFailoverTimers.get(nodeId);
  if (t) { clearTimeout(t); offlineFailoverTimers.delete(nodeId); }
}

async function handleNodeOffline(record, reason) {
  if (!record || !record.nodeId) return;
  cancelOfflineFailover(record.nodeId);
  try {
    const doc = await Node.findOne({ nodeId: record.nodeId, ownerId: record.ownerId }).lean();
    if (!doc) return;
    // Ephemeral GitHub workflow runner went offline -> delegate directly to GitHub Orchestrator!
    if (doc.runtimeType === "github" && doc.isEphemeralSlot) {
      if (githubRunnerOfflineHandler) {
        await githubRunnerOfflineHandler(record, doc, reason).catch(() => {});
      }
      return;
    }
    if (doc.revoked) return;
    const fCfg = mergeFailoverConfig(doc.failover);
    if (!fCfg.enabled) return;

    const waitMs = fCfg.autoFailoverAfterSec * 1000;
    const timer = setTimeout(async () => {
      offlineFailoverTimers.delete(record.nodeId);
      if (activeNodes.has(record.nodeId)) return; // Reconnected in time!
      try {
        await migrateOrFailoverNode({
          logicalNodeId: record.nodeId,
          ownerId: record.ownerId,
          reason: "auto_offline_failover (" + (reason || "disconnected") + ")",
          migrateTokensPermanently: false,
          actor: "hub_auto_failover"
        });
      } catch (foErr) {
        if (emergencyBackupHandler) {
          try {
            const launched = await emergencyBackupHandler(record.nodeId, record.ownerId, reason);
            if (!launched) {
              recordAuditLog({
                ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE",
                action: "auto_failover_skipped", level: "warn", actor: "hub_auto_failover",
                message: "Auto-failover skipped (" + (foErr && foErr.message ? foErr.message : "no standby") + ") and GitHub emergency backup is disabled or not connected"
              });
            }
          } catch (ghErr) {
            recordAuditLog({
              ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE",
              action: "github_backup_failed", level: "error", actor: "hub_emergency_backup",
              message: "Emergency GitHub backup launch failed: " + (ghErr && ghErr.message ? ghErr.message : "unknown error")
            });
          }
        }
      }
    }, waitMs);
    if (typeof timer.unref === "function") timer.unref();
    offlineFailoverTimers.set(record.nodeId, timer);
  } catch {}
}

async function handleNodeOnline(record) {
  if (!record || !record.nodeId) return;
  cancelOfflineFailover(record.nodeId);
  const route = getNodeFailoverRoute(record.nodeId);
  if (route && route.targetNodeId && route.targetNodeId !== record.nodeId) {
    // Split-brain protection: keep serving from standby until safe failback sync completes!
    await Node.updateOne({ nodeId: record.nodeId }, { $set: { "failover.failbackPending": true } }).catch(() => {});
    broadcastToOwner(record.ownerId, "failover_event", {
      mode: "failback_ready",
      logicalNodeId: record.nodeId,
      activeTargetNodeId: route.targetNodeId,
      message: "Primary node is back online. Click Safe Failback to sync fresh keys back without split-brain."
    });
    return;
  }

  // Auto-mirror an initial encrypted Hub snapshot 15s after connect if none exists yet
  const tSnap = setTimeout(async () => {
    try {
      if (!activeNodes.has(record.nodeId)) return;
      const doc = await Node.findOne({ nodeId: record.nodeId, revoked: false }).lean();
      if (!doc || !mergeFailoverConfig(doc.failover).enabled) return;
      if (!doc.failover || !doc.failover.lastSnapshotAt) {
        await captureNodeSnapshot(record.nodeId, doc.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => {});
      }
    } catch {}
  }, 15000);
  if (typeof tSnap.unref === "function") tSnap.unref();
}

async function handleNodeTelemetry(record) {
  if (!record || !record.lastTelemetry) return;
  const hw = record.lastTelemetry;
  const bat = hw.battery || {}, tmp = hw.temperature || {};
  const maxT = tmp.highestReliableC !== undefined ? tmp.highestReliableC : tmp.batteryC;
  const lowBat = !bat.redacted && typeof bat.percentage === "number" && !bat.charging && bat.percentage <= 10;
  const criticalHeat = typeof maxT === "number" && maxT >= 46;
  if (!lowBat && !criticalHeat) return;

  const now = Date.now();
  if (now - (preemptiveCooldown.get(record.nodeId) || 0) < 5 * 60 * 1000) return;
  preemptiveCooldown.set(record.nodeId, now);

  try {
    const doc = await Node.findOne({ nodeId: record.nodeId, ownerId: record.ownerId, revoked: false }).lean();
    if (!doc || !mergeFailoverConfig(doc.failover).enabled) return;
    await captureNodeSnapshot(record.nodeId, record.ownerId, {
      sourceNodeId: record.nodeId,
      actor: "preemptive_guard"
    }).catch(() => {});
  } catch {}
}

async function initFailoverEngine() {
  registerLifecycleHooks({
    onNodeOnline: handleNodeOnline,
    onNodeOffline: handleNodeOffline,
    onNodeTelemetry: handleNodeTelemetry
  });

  // Restore persisted failover routes on Hub restart
  const failedOver = await Node.find({ "failover.activeTargetNodeId": { $ne: null }, revoked: false }).lean().catch(() => []);
  for (const n of failedOver) {
    if (n.failover && n.failover.activeTargetNodeId) {
      setNodeFailoverRoute(n.nodeId, n.failover.activeTargetNodeId, n.ownerId, n.failover.lastFailoverReason || "restored_route");
    }
  }

  // Periodic background encrypted snapshot mirror for online failover-enabled / ephemeral Render nodes
  if (!snapshotSchedulerTimer) {
    snapshotSchedulerTimer = setInterval(async () => {
      const docsToMirror = await Node.find({ revoked: false, isEphemeralSlot: { $ne: true } }).lean().catch(() => []);
      for (const doc of docsToMirror) {
        try {
          const effId = resolveEffectiveNodeId(doc.nodeId, doc.ownerId);
          if (!activeNodes.has(effId)) continue;
          const fCfg = mergeFailoverConfig(doc.failover);
          if (!fCfg.enabled && doc.runtimeType !== "render" && doc.runtimeType !== "github") continue;
          const intervalMin = doc.runtimeType === "github" ? Math.min(5, fCfg.snapshotIntervalMin) : fCfg.snapshotIntervalMin;
          const lastAt = fCfg.lastSnapshotAt ? new Date(fCfg.lastSnapshotAt).getTime() : 0;
          if (Date.now() - lastAt >= intervalMin * 60 * 1000) {
            await captureNodeSnapshot(doc.nodeId, doc.ownerId, { sourceNodeId: effId, silent: true }).catch(() => {});
          }
        } catch {}
      }
    }, 60 * 1000);
    if (typeof snapshotSchedulerTimer.unref === "function") snapshotSchedulerTimer.unref();
  }
}

module.exports = {
  mergeFailoverConfig,
  selectBestStandbyNode,
  captureNodeSnapshot,
  restoreSnapshotToTarget,
  migrateOrFailoverNode,
  failbackNode,
  initFailoverEngine,
  registerEmergencyBackupHandler,
  registerGithubRunnerOfflineHandler
};
