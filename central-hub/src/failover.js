"use strict";

const { Node, DatabaseRecord, ApiToken, NodeSnapshot, NodeSnapshotChunk, DistributedLock } = require("./models");
const { encryptSecret, decryptSecret, sha256, randomHex } = require("./utils/crypto");
const { recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const {
  activeNodes, sendToNode, broadcastToOwner, invalidateAuthCache, getActiveNodeForOwner,
  hotCache, getLatencyStats, setNodeFailoverRoute, getNodeFailoverRoute, registerLifecycleHooks, resolveEffectiveNodeId
} = require("./relay");

const offlineFailoverTimers = new Map(); // logicalNodeId -> timer
const snapshotInProgress = new Set();
const localLocks = new Map();            // fallback in-memory mutex for non-DB unit tests
const preemptiveCooldown = new Map();    // nodeId -> lastTs
let snapshotSchedulerTimer = null;
let emergencyBackupHandler = null;
let githubRunnerOfflineHandler = null;

function registerEmergencyBackupHandler(fn) { emergencyBackupHandler = typeof fn === "function" ? fn : null; }
function registerGithubRunnerOfflineHandler(fn) { githubRunnerOfflineHandler = typeof fn === "function" ? fn : null; }

async function acquireDistributedLock(lockKey, ownerId, ttlMs, reason) {
  const holderId = "h_" + process.pid + "_" + randomHex(6);
  const now = Date.now();
  const expiresAt = new Date(now + Math.max(5000, Number(ttlMs || 60000)));

  const loc = localLocks.get(lockKey);
  if (loc && loc.expiresAtMs > now) return null;
  localLocks.set(lockKey, { holderId, expiresAtMs: expiresAt.getTime() });

  if (DistributedLock.db && DistributedLock.db.readyState === 1) {
    try {
      await DistributedLock.deleteMany({ lockKey, expiresAt: { $lte: new Date(now) } }).catch(() => {});
      await DistributedLock.create({ lockKey, ownerId: String(ownerId || ""), holderId, reason: reason || "", expiresAt });
    } catch (err) {
      localLocks.delete(lockKey);
      if (err && err.code === 11000) return null;
      throw err;
    }
  }
  return holderId;
}

async function releaseDistributedLock(lockKey, holderId) {
  const loc = localLocks.get(lockKey);
  if (loc && (!holderId || loc.holderId === holderId)) localLocks.delete(lockKey);
  if (DistributedLock.db && DistributedLock.db.readyState === 1) {
    const q = holderId ? { lockKey, holderId } : { lockKey };
    await DistributedLock.deleteOne(q).catch(() => {});
  }
}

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
    lastCompleteGenerationId: s.lastCompleteGenerationId || null,
    snapshotComplete: s.snapshotComplete !== false,
    epoch: Math.max(1, Number(s.epoch || 1)),
    failbackPending: Boolean(s.failbackPending)
  };
}

async function selectBestStandbyNode(ownerId, excludeNodeId, preferredIds) {
  const docs = await Node.find({ ownerId, revoked: false, isEphemeralSlot: { $ne: true }, maintenance: { $ne: true }, nodeId: { $ne: excludeNodeId } }).lean();
  const prefList = Array.isArray(preferredIds) ? preferredIds.map(String) : [];
  const candidates = [];

  for (const n of docs) {
    const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, ownerId) : activeNodes.get(n.nodeId);
    if (!live || !live.ws || live.ws.readyState !== 1 || live.healthy === false || live.redisHealthy === false) continue;
    const hw = live.lastTelemetry || n.lastTelemetry || {};
    const memPct = hw.memory && typeof hw.memory.usedPct === "number" ? hw.memory.usedPct : 50;
    const bat = hw.battery || {};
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

// Full paginated, checksummed, generational snapshot capture across ALL populated DBs (0..31)
async function captureNodeSnapshot(logicalNodeId, ownerId, opts) {
  const o = opts || {};
  if (snapshotInProgress.has(logicalNodeId)) {
    return { skipped: true, reason: "snapshot_already_running" };
  }
  snapshotInProgress.add(logicalNodeId);
  try {
    const nodeDoc = await Node.findOne({ nodeId: logicalNodeId, ownerId, revoked: false }).lean();
    if (!nodeDoc) throw Object.assign(new Error("Node not found"), { statusCode: 404 });

    const sourceNodeId = o.sourceNodeId || resolveEffectiveNodeId(logicalNodeId, ownerId) || logicalNodeId;
    const live = activeNodes.get(sourceNodeId);
    if (!live || !live.ws || live.ws.readyState !== 1) {
      throw Object.assign(new Error("Source node is offline — cannot capture live snapshot"), { statusCode: 503 });
    }

    // Discover ALL active DBs across 0..31 (no artificial 16-DB cap!)
    const dbSet = new Set([0]);
    if (nodeDoc.dbMeta && typeof nodeDoc.dbMeta === "object") {
      for (const k of Object.keys(nodeDoc.dbMeta)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx <= 31) dbSet.add(idx);
      }
    }
    const red = live.lastRedis || nodeDoc.lastRedisSummary;
    if (red && Array.isArray(red.dbs)) {
      for (const d of red.dbs) if (d.keys > 0 && d.db >= 0 && d.db <= 31) dbSet.add(d.db);
    }

    const dbList = Array.from(dbSet).sort((a, b) => a - b);
    const generationId = "gen_" + Date.now() + "_" + randomHex(4);
    const maxPagesPerDb = Math.max(10, Number(o.maxPagesPerDb || 250));
    let totalKeys = 0, totalBytes = 0, totalSkipped = 0, dbsCaptured = 0;
    let allComplete = true;

    for (const dbIdx of dbList) {
      let cursor = "0";
      let chunkIndex = 0;
      let dbKeys = 0, dbBytes = 0, dbSkipped = 0;
      let dbComplete = false;
      let singleChunkEnc = "";
      let singleChunkSha = "";
      const seenKeys = new Set();

      for (let page = 0; page < maxPagesPerDb; page++) {
        const exp = await sendToNode(sourceNodeId, ownerId, {
          type: "admin_op",
          _directNode: true,
          op: "db_export",
          payload: { db: dbIdx, cursor, maxKeys: 400, maxKeyBytes: 524288, maxTotalBytes: 1536 * 1024 }
        }, 25000);

        const rawRecords = Array.isArray(exp.records) ? exp.records : [];
        const deduped = rawRecords.filter((r) => {
          if (!r || !r.key || seenKeys.has(r.key)) return false;
          seenKeys.add(r.key);
          return true;
        });

        const skippedThisPage = Number(exp.skippedCount || (Array.isArray(exp.skippedKeys) ? exp.skippedKeys.length : 0));
        dbSkipped += skippedThisPage;

        if (deduped.length > 0 || (page === 0 && !exp.hasMore)) {
          const jsonStr = JSON.stringify(deduped);
          const chunkSha = sha256(jsonStr);
          const encryptedRecords = encryptSecret(jsonStr);
          const chunkBytes = Buffer.byteLength(jsonStr, "utf8");

          await NodeSnapshotChunk.findOneAndUpdate(
            { logicalNodeId, generationId, dbIndex: dbIdx, chunkIndex },
            {
              $set: {
                ownerId,
                keyCount: deduped.length,
                byteSize: chunkBytes,
                sha256: chunkSha,
                encryptedRecords,
                capturedAt: new Date()
              }
            },
            { upsert: true }
          );
          if (chunkIndex === 0) {
            singleChunkEnc = encryptedRecords;
            singleChunkSha = chunkSha;
          }
          chunkIndex++;
          dbKeys += deduped.length;
          dbBytes += chunkBytes;
        }

        cursor = String(exp.nextCursor || "0");
        if (!exp.hasMore || cursor === "0") {
          dbComplete = dbSkipped === 0;
          break;
        }
      }

      if (!dbComplete) allComplete = false;
      const meta = (nodeDoc.dbMeta && nodeDoc.dbMeta[String(dbIdx)]) || null;

      await NodeSnapshot.findOneAndUpdate(
        { logicalNodeId, dbIndex: dbIdx },
        {
          $set: {
            ownerId,
            sourceNodeId,
            generationId,
            dbMeta: meta,
            keyCount: dbKeys,
            byteSize: dbBytes,
            chunkCount: chunkIndex,
            complete: dbComplete,
            skippedCount: dbSkipped,
            sha256: chunkIndex === 1 ? singleChunkSha : "",
            encryptedRecords: chunkIndex === 1 ? singleChunkEnc : "",
            capturedAt: new Date()
          }
        },
        { upsert: true }
      );

      totalKeys += dbKeys;
      totalBytes += dbBytes;
      totalSkipped += dbSkipped;
      dbsCaptured++;
    }

    const oldChunks = await NodeSnapshotChunk.distinct("generationId", { logicalNodeId, ownerId, generationId: { $ne: generationId } }).catch(() => []);
    if (oldChunks.length > 1) {
      const sortedOld = oldChunks.sort().slice(0, oldChunks.length - 1);
      await NodeSnapshotChunk.deleteMany({ logicalNodeId, ownerId, generationId: { $in: sortedOld } }).catch(() => {});
    }

    const nowIso = new Date().toISOString();
    const nextDurability = nodeDoc.runtimeType === "render" && nodeDoc.durabilityClass === "ephemeral"
      ? "hub_mirrored"
      : (nodeDoc.durabilityClass || "persistent_disk");

    const nodePatch = {
      durabilityClass: nextDurability,
      "failover.snapshotComplete": allComplete
    };
    if (allComplete) {
      nodePatch["failover.lastSnapshotAt"] = nowIso;
      nodePatch["failover.lastCompleteGenerationId"] = generationId;
    }

    await Node.updateOne({ nodeId: logicalNodeId, ownerId }, { $set: nodePatch });

    if (!o.silent || !allComplete) {
      recordAuditLog({
        ownerId, nodeId: logicalNodeId, category: "BACKUP",
        action: allComplete ? "hub_snapshot_captured" : "hub_snapshot_incomplete",
        level: allComplete ? "info" : "warn",
        actor: o.actor || "hub_mirror", ip: o.ip || "",
        message: (allComplete ? "Mirrored " : "INCOMPLETE mirror: ") + totalKeys + " keys across " + dbsCaptured + " DB(s) (gen=" + generationId + (totalSkipped ? (", skipped=" + totalSkipped) : "") + ")"
      });
    }

    return { ok: true, complete: allComplete, generationId, logicalNodeId, sourceNodeId, dbsCaptured, totalKeys, totalBytes, skippedKeys: totalSkipped, capturedAt: nowIso, durabilityClass: nextDurability };
  } finally {
    snapshotInProgress.delete(logicalNodeId);
  }
}

async function restoreSnapshotToTarget(logicalNodeId, targetNodeId, ownerId, opts) {
  const o = opts || {};
  const strict = o.strict !== false;
  const cleanTargetDb = Boolean(o.cleanTargetDb);
  const snaps = await NodeSnapshot.find({ logicalNodeId, ownerId }).sort({ dbIndex: 1 }).lean();
  let dbsRestored = 0, keysRestored = 0, failedKeys = 0, incompleteDbs = 0;
  const restoredDbMeta = {};

  for (const sn of snaps) {
    if (sn.complete === false) incompleteDbs++;
    if (sn.dbMeta) restoredDbMeta[String(sn.dbIndex)] = sn.dbMeta;

    let chunks = [];
    if (sn.generationId && sn.generationId !== "legacy") {
      chunks = await NodeSnapshotChunk.find({ logicalNodeId, ownerId, generationId: sn.generationId, dbIndex: sn.dbIndex }).sort({ chunkIndex: 1 }).lean();
    }

    if (!chunks.length && sn.encryptedRecords) {
      chunks = [{ chunkIndex: 0, encryptedRecords: sn.encryptedRecords, sha256: sn.sha256 || "" }];
    }

    let firstChunkForDb = true;
    for (const ch of chunks) {
      const plain = decryptSecret(ch.encryptedRecords);
      if (!plain) {
        throw Object.assign(new Error("Snapshot decryption failed for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 500 });
      }
      if (ch.sha256 && sha256(plain) !== ch.sha256) {
        throw Object.assign(new Error("Snapshot SHA-256 checksum mismatch for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 422 });
      }
      let records = [];
      try { records = JSON.parse(plain); }
      catch { throw Object.assign(new Error("Snapshot JSON corrupted for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 500 }); }

      if (records.length > 0 || (cleanTargetDb && firstChunkForDb)) {
        const imp = await sendToNode(targetNodeId, ownerId, {
          type: "admin_op",
          _directNode: true,
          op: "db_import",
          payload: { db: sn.dbIndex, records, flushBeforeImport: Boolean(cleanTargetDb && firstChunkForDb) }
        }, 30000);
        keysRestored += Number(imp.imported || 0);
        failedKeys += Number(imp.failedCount || 0);
        firstChunkForDb = false;
      }
    }
    dbsRestored++;
  }

  if (strict && failedKeys > 0) {
    throw Object.assign(new Error("Snapshot restore incomplete: " + failedKeys + " key(s) failed to import on target node"), { statusCode: 502 });
  }
  return { dbsRestored, keysRestored, failedKeys, incompleteDbs, restoredDbMeta, snapshotCount: snaps.length };
}

async function migrateOrFailoverNode({ logicalNodeId, targetNodeId, ownerId, reason, migrateTokensPermanently, allowEmptyRestore, actor, ip }) {
  const lockKey = "failover:" + logicalNodeId;
  const holderId = await acquireDistributedLock(lockKey, ownerId, 90000, reason || "failover");
  if (!holderId) {
    throw Object.assign(new Error("Another failover/migration is already in progress for this node"), { statusCode: 409 });
  }

  try {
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

    const currentSource = resolveEffectiveNodeId(logicalNodeId, ownerId) || logicalNodeId;
    if (currentSource !== targetDoc.nodeId && activeNodes.has(currentSource)) {
      const capRes = await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: currentSource, silent: true });
      if (capRes && capRes.complete === false && !allowEmptyRestore) {
        throw Object.assign(new Error("Live snapshot before failover was incomplete (" + capRes.skippedKeys + " skipped keys); aborting unsafe switch"), { statusCode: 409 });
      }
    }

    const effectiveTargetId = resolveEffectiveNodeId(targetDoc.nodeId, ownerId);
    const pingCheck = await sendToNode(effectiveTargetId, ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "FAILOVER_VERIFY" }, 5000);
    if (!pingCheck || pingCheck.result !== "PONG") {
      throw Object.assign(new Error("Target standby Redis failed pre-cutover PING health verification"), { statusCode: 503 });
    }

    const restoreRes = await restoreSnapshotToTarget(logicalNodeId, effectiveTargetId, ownerId, { strict: true, cleanTargetDb: false });
    if (restoreRes.snapshotCount === 0 && !allowEmptyRestore && primary.lastRedisSummary && Number(primary.lastRedisSummary.totalKeys || 0) > 0) {
      throw Object.assign(new Error("No verified Hub snapshot exists for non-empty primary node — refusing blind empty failover"), { statusCode: 409 });
    }

    const mergedTargetMeta = Object.assign({}, targetDoc.dbMeta || {}, primary.dbMeta || {}, restoreRes.restoredDbMeta || {});
    await Node.updateOne({ nodeId: targetDoc.nodeId, ownerId }, { $set: { dbMeta: mergedTargetMeta } });
    for (const [dbKey, m] of Object.entries(mergedTargetMeta)) {
      syncDatabaseRecord({ ownerId, nodeId: targetDoc.nodeId, dbIndex: Number(dbKey), name: m.name, desc: m.desc, color: m.color });
    }

    let tokensMoved = 0;
    const nowIso = new Date().toISOString();
    const nextEpoch = fCfg.epoch + 1;

    if (migrateTokensPermanently) {
      const tokRes = await ApiToken.updateMany(
        { nodeId: logicalNodeId, ownerId, revoked: false },
        { $set: { nodeId: targetDoc.nodeId }, $addToSet: { migratedFromNodeIds: logicalNodeId } }
      );
      tokensMoved = tokRes.modifiedCount || 0;
      setNodeFailoverRoute(logicalNodeId, null, ownerId);
      invalidateAuthCache();
      hotCache.invalidateNode(logicalNodeId);
      hotCache.invalidateNode(targetDoc.nodeId);
      await Node.updateOne(
        { nodeId: logicalNodeId, ownerId },
        { $set: { "failover.activeTargetNodeId": null, "failover.epoch": nextEpoch, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "permanent_migration", "failover.failbackPending": false } }
      );
    } else {
      setNodeFailoverRoute(logicalNodeId, targetDoc.nodeId, ownerId, reason || "auto_failover");
      await Node.updateOne(
        { nodeId: logicalNodeId, ownerId },
        { $set: { "failover.activeTargetNodeId": targetDoc.nodeId, "failover.epoch": nextEpoch, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "auto_failover", "failover.failbackPending": false } }
      );
    }

    const summary = {
      logicalNodeId,
      logicalNodeName: primary.nodeName,
      targetNodeId: targetDoc.nodeId,
      targetNodeName: targetDoc.nodeName,
      epoch: nextEpoch,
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
      message: (migrateTokensPermanently ? "Permanently migrated " : "Failed over ") + primary.nodeName + " -> " + targetDoc.nodeName + " (epoch=" + nextEpoch + ", " + restoreRes.dbsRestored + " DBs, " + restoreRes.keysRestored + " keys verified)"
    });

    broadcastToOwner(ownerId, "failover_event", summary);
    return summary;
  } finally {
    await releaseDistributedLock(lockKey, holderId);
  }
}

async function failbackNode({ logicalNodeId, ownerId, syncBackData, actor, ip }) {
  const lockKey = "failover:" + logicalNodeId;
  const holderId = await acquireDistributedLock(lockKey, ownerId, 90000, "failback");
  if (!holderId) {
    throw Object.assign(new Error("Another failover/failback is already in progress for this node"), { statusCode: 409 });
  }

  try {
    const primary = await Node.findOne({ nodeId: logicalNodeId, ownerId, revoked: false }).lean();
    if (!primary) throw Object.assign(new Error("Primary node not found"), { statusCode: 404 });
    const livePrimary = activeNodes.get(logicalNodeId);
    if (!livePrimary || !livePrimary.ws || livePrimary.ws.readyState !== 1) {
      throw Object.assign(new Error("Primary node must be ONLINE before failback"), { statusCode: 503 });
    }

    const primPing = await sendToNode(logicalNodeId, ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "FAILBACK_VERIFY" }, 5000);
    if (!primPing || primPing.result !== "PONG") {
      throw Object.assign(new Error("Primary node Redis failed pre-failback PING check"), { statusCode: 503 });
    }

    const activeRoute = getNodeFailoverRoute(logicalNodeId);
    const standbyId = (activeRoute && activeRoute.targetNodeId) || (primary.failover && primary.failover.activeTargetNodeId);
    let syncedKeys = 0, syncedDbs = 0;

    if (syncBackData !== false && standbyId && standbyId !== logicalNodeId) {
      // CRITICAL FIX (BUG-002): Resolve multi-hop standby (e.g. canonical GitHub Cloud -> live runner)!
      const effStandbyId = resolveEffectiveNodeId(standbyId, ownerId);
      if (activeNodes.has(effStandbyId)) {
        const cap = await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: effStandbyId, silent: true });
        if (cap && cap.complete === false) {
          throw Object.assign(new Error("Standby export was incomplete — refusing unsafe failback"), { statusCode: 409 });
        }
      } else {
        throw Object.assign(new Error("Active standby node is offline — cannot verify fresh data before failback (pass syncBackData:false to force)"), { statusCode: 503 });
      }
      const res = await restoreSnapshotToTarget(logicalNodeId, logicalNodeId, ownerId, { strict: true, cleanTargetDb: true });
      syncedKeys = res.keysRestored;
      syncedDbs = res.dbsRestored;
    }

    const nextEpoch = mergeFailoverConfig(primary.failover).epoch + 1;
    setNodeFailoverRoute(logicalNodeId, null, ownerId);
    hotCache.invalidateNode(logicalNodeId);
    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.activeTargetNodeId": null, "failover.epoch": nextEpoch, "failover.failbackPending": false, "failover.lastFailoverReason": "failback_completed" } }
    );

    const out = { logicalNodeId, primaryNodeName: primary.nodeName, previousStandbyId: standbyId || null, epoch: nextEpoch, syncedDbs, syncedKeys, completedAt: new Date().toISOString() };
    recordAuditLog({
      ownerId, nodeId: logicalNodeId, category: "DEVICE", action: "failback_completed",
      level: "info", actor: actor || "hub_failover", ip: ip || "",
      message: "Safe failback verified & completed to " + primary.nodeName + " (epoch=" + nextEpoch + ", " + syncedKeys + " keys synced across " + syncedDbs + " DBs)"
    });
    broadcastToOwner(ownerId, "failover_event", { ...out, mode: "failback" });
    return out;
  } finally {
    await releaseDistributedLock(lockKey, holderId);
  }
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
      const liveNow = activeNodes.get(record.nodeId);
      if (liveNow && liveNow.healthy !== false && liveNow.redisHealthy !== false) return;
      try {
        await migrateOrFailoverNode({
          logicalNodeId: record.nodeId,
          ownerId: record.ownerId,
          reason: "auto_offline_failover (" + (reason || "disconnected") + ")",
          migrateTokensPermanently: false,
          allowEmptyRestore: true,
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
    await Node.updateOne({ nodeId: record.nodeId }, { $set: { "failover.failbackPending": true } }).catch(() => {});
    broadcastToOwner(record.ownerId, "failover_event", {
      mode: "failback_ready",
      logicalNodeId: record.nodeId,
      activeTargetNodeId: route.targetNodeId,
      message: "Primary node is back online (fenced). Click Safe Failback to sync fresh keys back without split-brain."
    });
    return;
  }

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

  // BUG-008 FIX: Trigger failover if local Redis is dead for 2 consecutive telemetry ticks even while agent WS stays up!
  if (record.redisHealthy === false && (record.unhealthyRedisStreak || 0) >= 2) {
    if (!offlineFailoverTimers.has(record.nodeId) && !getNodeFailoverRoute(record.nodeId)) {
      await handleNodeOffline(record, "local_redis_unhealthy");
    }
    return;
  } else if (record.redisHealthy === true && offlineFailoverTimers.has(record.nodeId)) {
    cancelOfflineFailover(record.nodeId);
  }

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

  const failedOver = await Node.find({ "failover.activeTargetNodeId": { $ne: null }, revoked: false }).lean().catch(() => []);
  for (const n of failedOver) {
    if (n.failover && n.failover.activeTargetNodeId) {
      setNodeFailoverRoute(n.nodeId, n.failover.activeTargetNodeId, n.ownerId, n.failover.lastFailoverReason || "restored_route");
    }
  }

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
  acquireDistributedLock,
  releaseDistributedLock,
  selectBestStandbyNode,
  captureNodeSnapshot,
  restoreSnapshotToTarget,
  migrateOrFailoverNode,
  failbackNode,
  initFailoverEngine,
  registerEmergencyBackupHandler,
  registerGithubRunnerOfflineHandler
};
