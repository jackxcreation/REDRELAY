"use strict";

const zlib = require("zlib");
const { Node, DatabaseRecord, ApiToken, NodeSnapshot, NodeSnapshotChunk, NodeSnapshotManifest, DistributedLock } = require("./models");
const { resolveSnapshotStorageForOwner, resolveOwnerBackupConfig } = require("./user-storage");

const MAX_HUB_SNAPSHOT_BYTES_PER_USER = Math.max(512 * 1024, Number(process.env.MAX_HUB_SNAPSHOT_BYTES_PER_USER || (4 * 1024 * 1024)));

function packSnapshotRecords(jsonStr) {
  const rawBuf = Buffer.from(String(jsonStr || "[]"), "utf8");
  if (rawBuf.length >= 256) {
    try {
      const gz = zlib.gzipSync(rawBuf, { level: 6 });
      const encoded = "gz:" + gz.toString("base64");
      if (encoded.length < rawBuf.length) return encryptSecret(encoded, "snapshot-records");
    } catch {}
  }
  return encryptSecret(jsonStr, "snapshot-records");
}

function unpackSnapshotRecords(decryptedStr) {
  if (typeof decryptedStr !== "string") return null;
  if (decryptedStr.startsWith("gz:")) {
    try {
      return zlib.gunzipSync(Buffer.from(decryptedStr.slice(3), "base64")).toString("utf8");
    } catch {
      return null;
    }
  }
  return decryptedStr;
}
const { primaryHubLease } = require("./hub-lease");
const { encryptSecret, decryptSecret, sha256, randomHex } = require("./utils/crypto");
const { recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const { dispatchUserIntegrations } = require("./alerts");
const { sendAdminOpsAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert } = require("./utils/email-bridge");
const { activateBridge, flushBridgeToTargetNode, isBridging, deactivateBridge } = require("./bridge-buffer");
const {
  activeNodes, sendToNode, broadcastToOwner, invalidateAuthCache, getActiveNodeForOwner,
  hotCache, getLatencyStats, setNodeFailoverRoute, getNodeFailoverRoute, registerLifecycleHooks, resolveEffectiveNodeId,
  setAuthoritativeNodeEpoch, repointClientSocketsInPlace, directPeerService, sendAgentControlFrame, sendBackupConfigSyncToRecord, rotateDirectPeersForFailover
} = require("./relay");

const offlineFailoverTimers = new Map(); // logicalNodeId -> timer
const snapshotInProgress = new Set();
const lastSnapshotAttemptByNode = new Map(); // logicalNodeId -> last attempt ms
const localLocks = new Map();            // fallback in-memory mutex for non-DB unit tests
const preemptiveCooldown = new Map();    // nodeId -> lastTs
const failbackSoakMap = new Map();       // logicalNodeId -> active 5-min stability soak state
let snapshotSchedulerTimer = null;
let emergencyBackupHandler = null;
let githubRunnerOfflineHandler = null;

function registerEmergencyBackupHandler(fn) { emergencyBackupHandler = typeof fn === "function" ? fn : null; }
let failbackCompleteHandler = null;
function registerGithubRunnerOfflineHandler(fn) { githubRunnerOfflineHandler = typeof fn === "function" ? fn : null; }
function registerFailbackCompleteHandler(fn) { failbackCompleteHandler = typeof fn === "function" ? fn : null; }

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

async function renewDistributedLock(lockKey, holderId, ttlMs) {
  const now = Date.now();
  const expiresAt = new Date(now + Math.max(5000, Number(ttlMs || 60000)));
  const loc = localLocks.get(lockKey);
  if (loc && loc.holderId === holderId) loc.expiresAtMs = expiresAt.getTime();
  if (DistributedLock.db && DistributedLock.db.readyState === 1) {
    const res = await DistributedLock.updateOne({ lockKey, holderId }, { $set: { expiresAt } }).catch(() => null);
    return Boolean(res && Number(res.matchedCount ?? res.modifiedCount ?? 0) === 1);
  }
  return true;
}

function startLockRenewer(lockKey, holderId, ttlMs) {
  let lost = false;
  const timer = setInterval(() => {
    renewDistributedLock(lockKey, holderId, ttlMs)
      .then((renewed) => { if (!renewed) lost = true; })
      .catch(() => { lost = true; });
  }, Math.max(5000, Math.floor((ttlMs || 90000) / 3)));
  if (typeof timer.unref === "function") timer.unref();
  const stop = () => clearInterval(timer);
  stop.isLost = () => lost;
  stop.assertHeld = () => {
    if (lost) {
      throw Object.assign(new Error("FAILOVER_LOCK_LOST: distributed lock expired or lost during failover"), {
        statusCode: 409,
        code: "FAILOVER_LOCK_LOST"
      });
    }
  };
  return stop;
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
    lastSnapshotState: s.lastSnapshotState || "missing_snapshot",
    snapshotComplete: Boolean(s.snapshotComplete),
    configuredDbCount: Math.max(1, Number(s.configuredDbCount || 32)),
    epoch: Math.max(1, Number(s.epoch || 1)),
    writeFenced: Boolean(s.writeFenced),
    failbackPending: Boolean(s.failbackPending),
    autoFailbackAfterSoak: s.autoFailbackAfterSoak !== false,
    failbackSoakSec: Math.max(60, Math.min(1800, Number(s.failbackSoakSec || 300)))
  };
}

async function inspectStandbyCandidates(ownerId, excludeNodeId, preferredIds, requiredBytes) {
  const docs = await Node.find({ ownerId, revoked: false, isEphemeralSlot: { $ne: true }, nodeId: { $ne: excludeNodeId } }).lean();
  const prefList = Array.isArray(preferredIds) ? preferredIds.map(String) : [];
  const needBytes = Math.max(0, Number(requiredBytes || 0));
  const needWithHeadroom = Math.ceil(needBytes * 1.15);
  const results = [];

  for (const n of docs) {
    const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, ownerId) : activeNodes.get(n.nodeId);
    const online = Boolean(live && live.ws && live.ws.readyState === 1 && live.healthy !== false && live.redisHealthy !== false);
    const hw = (online && live.lastTelemetry) ? live.lastTelemetry : (n.lastTelemetry || {});
    const red = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || {});

    const sysMemPct = hw.memory && typeof hw.memory.usedPct === "number" ? hw.memory.usedPct : 50;
    const availSysMb = hw.memory && typeof hw.memory.availableMb === "number" ? hw.memory.availableMb : 512;
    const usedRedisBytes = Math.max(0, Number(red.usedMemoryBytes || 0));
    const maxRedisBytes = Math.max(0, Number(red.maxMemoryBytes || 0));
    const estCapBytes = maxRedisBytes > 0 ? maxRedisBytes : Math.max(256 * 1048576, Math.round(availSysMb * 0.4 * 1048576));
    const freeRedisBytes = Math.max(0, estCapBytes - usedRedisBytes);
    const redisMemPct = estCapBytes > 0 ? Math.min(100, Number(((usedRedisBytes / estCapBytes) * 100).toFixed(1))) : 0;

    const bat = hw.battery || {};
    const lowBattery = Boolean(!bat.redacted && typeof bat.percentage === "number" && !bat.charging && bat.percentage <= 12);
    const effId = n.runtimeType === "github" ? resolveEffectiveNodeId(n.nodeId, ownerId) : n.nodeId;
    const lat = getLatencyStats(effId);
    const ewma = lat && typeof lat.ewmaRttMs === "number" ? Number(lat.ewmaRttMs.toFixed(1)) : 150;

    const hasEnoughSpace = needWithHeadroom === 0 || freeRedisBytes >= needWithHeadroom;
    const eligible = Boolean(online && !n.maintenance && !lowBattery && hasEnoughSpace);

    const prefIdx = prefList.indexOf(n.nodeId);
    const freeRedisMb = Number((freeRedisBytes / 1048576).toFixed(1));
    const powerBonus = (n.runtimeType === "github" || n.runtimeType === "render" || n.runtimeType === "pc" || bat.charging) ? 40 : 0;
    const score = eligible
      ? Math.round(
          (prefIdx >= 0 ? (1000 - prefIdx * 50) : 0) +
          Math.min(400, freeRedisMb * 0.5) +
          (100 - redisMemPct) * 2 +
          (100 - sysMemPct) * 1.5 +
          powerBonus -
          Math.min(300, ewma * 0.25)
        )
      : -1;

    results.push({
      node: n,
      nodeId: n.nodeId,
      nodeName: n.nodeName,
      runtimeType: n.runtimeType || "termux",
      online,
      eligible,
      maintenance: Boolean(n.maintenance),
      lowBattery,
      hasEnoughSpace,
      totalKeys: Number(red.totalKeys || 0),
      usedRedisMb: Number((usedRedisBytes / 1048576).toFixed(2)),
      maxRedisMb: Number((estCapBytes / 1048576).toFixed(1)),
      freeRedisMb,
      redisMemPct,
      sysMemPct,
      ewmaRttMs: ewma,
      score,
      recommended: false
    });
  }

  results.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    return b.score - a.score;
  });
  if (results.length && results[0].eligible) results[0].recommended = true;
  return results;
}

async function selectBestStandbyNode(ownerId, excludeNodeId, preferredIds, opts) {
  const o = opts || {};
  const list = await inspectStandbyCandidates(ownerId, excludeNodeId, preferredIds, o.requiredBytes || 0);
  const winner = list.find((c) => c.eligible);
  return winner ? winner.node : null;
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
    const { SnapModel, ChunkModel, ManifestModel, snapshotByteLimit } = await resolveSnapshotStorageForOwner(ownerId, { writeOp: true });
    if (!nodeDoc) throw Object.assign(new Error("Node not found"), { statusCode: 404 });

    const sourceNodeId = o.sourceNodeId || resolveEffectiveNodeId(logicalNodeId, ownerId) || logicalNodeId;
    const live = activeNodes.get(sourceNodeId);
    if (!live || !live.ws || live.ws.readyState !== 1) {
      throw Object.assign(new Error("Source node is offline — cannot capture live snapshot"), { statusCode: 503 });
    }

    // P0-06: Query LIVE pre-snapshot overview directly from source node (NEVER fall back to stale telemetry silently!)
    const preOverview = await sendToNode(sourceNodeId, ownerId, { type: "admin_op", _directNode: true, op: "overview", payload: {} }, 8000).catch(() => null);
    const overviewPreOk = Boolean(preOverview);
    const red = preOverview || live.lastRedis || nodeDoc.lastRedisSummary || {};
    const isCluster = Boolean(red.isCluster);
    const clusterMasterCount = Number(red.clusterMasterCount || (isCluster ? 1 : 1));
    const configuredDbCount = isCluster ? 1 : Math.max(1, Math.min(128, Number(red.configuredDbCount || (nodeDoc.failover && nodeDoc.failover.configuredDbCount) || 32)));
    const generationId = "gen_" + Date.now() + "_" + randomHex(4);
    const curEpoch = mergeFailoverConfig(nodeDoc.failover).epoch;
    const startedAt = new Date();

    // P0-5: Multi-shard Redis Cluster cannot be safely captured by scanning a single shard — fail explicitly!
    if (isCluster && clusterMasterCount > 1) {
      await ManifestModel.create({
        generationId, ownerId, logicalNodeId, sourceNodeId, epoch: curEpoch,
        startedAt, completedAt: new Date(), databaseCoverage: [0], configuredDbCount: 1,
        isCluster: true, clusterMasterCount, consistencyMode: "cluster_partial_shard_unsupported",
        state: "incomplete_snapshot"
      }).catch(() => {});
      await Node.updateOne({ nodeId: logicalNodeId, ownerId }, { $set: { "failover.snapshotComplete": false, "failover.lastSnapshotState": "incomplete_snapshot" } }).catch(() => {});
      throw Object.assign(
        new Error("CLUSTER_SHARD_COVERAGE_INCOMPLETE: multi-shard Redis Cluster (" + clusterMasterCount + " masters) cannot be snapshotted safely from a single node"),
        { statusCode: 422, code: "CLUSTER_SHARD_COVERAGE_INCOMPLETE", snapshotState: "incomplete_snapshot" }
      );
    }

    const dbSet = new Set([0]);
    if (!isCluster) {
      if (nodeDoc.dbMeta && typeof nodeDoc.dbMeta === "object") {
        for (const k of Object.keys(nodeDoc.dbMeta)) {
          const idx = Number(k);
          if (Number.isInteger(idx) && idx >= 0 && idx < configuredDbCount) dbSet.add(idx);
        }
      }
      if (Array.isArray(red.dbs)) {
        for (const d of red.dbs) if (d.keys > 0 && d.db >= 0 && d.db < configuredDbCount) dbSet.add(d.db);
      }
    }

    const dbList = Array.from(dbSet).sort((a, b) => a - b);
    const writesBefore = Number((red.stats && red.stats.writes) || 0) + Number((red.stats && red.stats.deletes) || 0);
    const rdbChangesBefore = Number(red.rdbChangesSinceLastSave || 0);
    const runIdBefore = String(red.runId || "");
    const maxPagesPerDb = Math.max(10, Number(o.maxPagesPerDb || 250));
    let totalKeys = 0, totalBytes = 0, totalSkipped = 0, dbsCaptured = 0;
    let expectedChunkCount = 0, storedChunkCount = 0, storedCompressedBytes = 0;
    const chunkChecksums = [];
    const stagedDbSnaps = [];
    let allComplete = true;

    await ManifestModel.create({
      generationId,
      ownerId,
      logicalNodeId,
      sourceNodeId,
      epoch: curEpoch,
      sourceRunId: runIdBefore,
      startedAt,
      databaseCoverage: dbList,
      configuredDbCount,
      isCluster,
      consistencyMode: o.sourceFenced ? "fenced_scan" : "scan_non_atomic",
      state: "in_progress"
    });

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
          const encryptedRecords = packSnapshotRecords(jsonStr);
          const chunkBytes = Buffer.byteLength(jsonStr, "utf8");
          const storedEncBytes = Buffer.byteLength(encryptedRecords, "utf8");
          storedCompressedBytes += storedEncBytes;

          if (storedCompressedBytes > snapshotByteLimit) {
            const mongoUp = Boolean(ChunkModel.db && ChunkModel.db.readyState === 1);
            if (mongoUp && typeof ChunkModel.deleteMany === "function") {
              await ChunkModel.deleteMany({ logicalNodeId, ownerId, generationId }).catch(() => {});
            }
            await ManifestModel.updateOne({ generationId }, { $set: { completedAt: new Date(), state: "incomplete_snapshot" } }).catch(() => {});
            lastSnapshotAttemptByNode.set(logicalNodeId, Date.now());
            await Node.updateOne({ nodeId: logicalNodeId, ownerId }, { $set: { "failover.lastSnapshotAttemptAt": new Date().toISOString(), "failover.lastSnapshotState": "incomplete_snapshot" } }).catch(() => {});
            throw Object.assign(
              new Error("HUB_SNAPSHOT_QUOTA_EXCEEDED: compressed snapshot exceeds " + Math.round(snapshotByteLimit / 1048576) + "MB Hub quota — configure S3/R2 offsite backup or your own Bridge MongoDB URI"),
              { statusCode: 413, code: "HUB_SNAPSHOT_QUOTA_EXCEEDED" }
            );
          }

          await ChunkModel.findOneAndUpdate(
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
            singleChunkSha = chunkSha;
          }
          expectedChunkCount++;
          storedChunkCount++;
          chunkChecksums.push(dbIdx + ":" + chunkIndex + ":" + chunkSha);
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

      // v6.1: Never duplicate encryptedRecords in SnapModel (stored compressed once in ChunkModel)
      stagedDbSnaps.push({
        dbIdx,
        doc: {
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
          encryptedRecords: "",
          capturedAt: new Date()
        }
      });

      totalKeys += dbKeys;
      totalBytes += dbBytes;
      totalSkipped += dbSkipped;
      dbsCaptured++;
    }

    const postOverview = await sendToNode(sourceNodeId, ownerId, { type: "admin_op", _directNode: true, op: "overview", payload: {} }, 8000).catch(() => null);
    const overviewPostOk = Boolean(postOverview);
    const redAfter = postOverview || {};
    const writesAfter = Number((redAfter.stats && redAfter.stats.writes) || 0) + Number((redAfter.stats && redAfter.stats.deletes) || 0);
    const rdbChangesAfter = Number(redAfter.rdbChangesSinceLastSave || 0);
    const runIdAfter = String(redAfter.runId || "");
    const concurrentMutationsDetected = Boolean(
      !overviewPreOk || !overviewPostOk ||
      writesAfter > writesBefore ||
      rdbChangesAfter !== rdbChangesBefore ||
      (runIdBefore && runIdAfter && runIdBefore !== runIdAfter)
    );
    const aggregateSha256 = sha256(chunkChecksums.join("|"));
    const snapshotState = !allComplete || storedChunkCount !== expectedChunkCount
      ? "incomplete_snapshot"
      : concurrentMutationsDetected
        ? "inconsistent_concurrent_snapshot"
        : (totalKeys === 0 ? "verified_empty_snapshot" : "complete_verified_snapshot");
    const isConsistentComplete = snapshotState === "complete_verified_snapshot" || snapshotState === "verified_empty_snapshot";

    await ManifestModel.updateOne(
      { generationId },
      {
        $set: {
          completedAt: new Date(),
          expectedChunkCount,
          storedChunkCount,
          chunkChecksums,
          aggregateSha256,
          totalRecordCount: totalKeys,
          totalBytes,
          skippedRecords: totalSkipped,
          concurrentMutationsDetected,
          state: snapshotState
        }
      }
    );

    if (isConsistentComplete) {
      // Write immutable generation-scoped SnapModel docs FIRST (never touches previous generation!)
      for (const stg of stagedDbSnaps) {
        await SnapModel.findOneAndUpdate(
          { logicalNodeId, generationId, dbIndex: stg.dbIdx },
          { $set: stg.doc },
          { upsert: true }
        );
      }
    }

    const nowIso = new Date().toISOString();
    const nextDurability = nodeDoc.runtimeType === "render" && nodeDoc.durabilityClass === "ephemeral"
      ? "hub_mirrored"
      : (nodeDoc.durabilityClass || "persistent_disk");

    const nodePatch = {
      durabilityClass: nextDurability,
      "failover.snapshotComplete": isConsistentComplete,
      "failover.lastSnapshotState": snapshotState,
      "failover.lastSnapshotAttemptAt": nowIso,
      "failover.configuredDbCount": configuredDbCount
    };
    if (isConsistentComplete) {
      nodePatch["failover.lastSnapshotAt"] = nowIso;
      nodePatch["failover.lastCompleteGenerationId"] = generationId;
    }
    lastSnapshotAttemptByNode.set(logicalNodeId, Date.now());

    // Atomically switch active-generation pointer AFTER manifest + all immutable DB docs are verified & committed!
    await Node.updateOne({ nodeId: logicalNodeId, ownerId }, { $set: nodePatch });

    // v6.1 Storage-Safety: Keep ONLY active verified generation + max 5 manifests (zero Atlas bloat!)
    const mongoLive = Boolean(ChunkModel.db && ChunkModel.db.readyState === 1);
    if (!isConsistentComplete) {
      if (mongoLive && typeof ChunkModel.deleteMany === "function") {
        await ChunkModel.deleteMany({ logicalNodeId, ownerId, generationId }).catch(() => {});
      }
    } else {
      const oldChunks = await ChunkModel.distinct("generationId", { logicalNodeId, ownerId, generationId: { $ne: generationId } }).catch(() => []);
      if (oldChunks.length > 0) {
        if (mongoLive && typeof ChunkModel.deleteMany === "function") {
          await ChunkModel.deleteMany({ logicalNodeId, ownerId, generationId: { $in: oldChunks } }).catch(() => {});
        }
        if (mongoLive && typeof SnapModel.deleteMany === "function") {
          await SnapModel.deleteMany({ logicalNodeId, ownerId, generationId: { $in: oldChunks } }).catch(() => {});
        }
      }
    }

    if (mongoLive && ManifestModel.db && ManifestModel.db.readyState === 1 && typeof ManifestModel.find === "function") {
      try {
        const oldManifests = await ManifestModel.find({ logicalNodeId, ownerId }).sort({ startedAt: -1 }).skip(5).select("_id generationId").lean();
        if (Array.isArray(oldManifests) && oldManifests.length) {
          await ManifestModel.deleteMany({ _id: { $in: oldManifests.map((m) => m._id) } }).catch(() => {});
          const staleGens = oldManifests.map((m) => m.generationId).filter((g) => g && g !== generationId);
          if (staleGens.length && typeof ChunkModel.deleteMany === "function") {
            await ChunkModel.deleteMany({ logicalNodeId, ownerId, generationId: { $in: staleGens } }).catch(() => {});
          }
        }
      } catch {}
    }

    if (!o.silent || !allComplete) {
      recordAuditLog({
        ownerId, nodeId: logicalNodeId, category: "BACKUP",
        action: allComplete ? "hub_snapshot_captured" : "hub_snapshot_incomplete",
        level: allComplete ? "info" : "warn",
        actor: o.actor || "hub_mirror", ip: o.ip || "",
        message: snapshotState + ": " + totalKeys + " keys across " + dbsCaptured + " DB(s) (gen=" + generationId + ", consistency=scan_non_atomic" + (concurrentMutationsDetected ? ", concurrent_writes=true" : "") + (totalSkipped ? (", skipped=" + totalSkipped) : "") + ")"
      });
    }

    return {
      ok: true, complete: allComplete, state: snapshotState, generationId, aggregateSha256,
      expectedChunkCount, storedChunkCount, consistencyMode: "scan_non_atomic", concurrentMutationsDetected,
      logicalNodeId, sourceNodeId, dbsCaptured, databaseCoverage: dbList, configuredDbCount,
      totalKeys, totalBytes, skippedKeys: totalSkipped, capturedAt: nowIso, durabilityClass: nextDurability
    };
  } finally {
    snapshotInProgress.delete(logicalNodeId);
  }
}

async function restoreSnapshotToTarget(logicalNodeId, targetNodeId, ownerId, opts) {
  const o = opts || {};
  const strict = o.strict !== false;
  const cleanTargetDb = Boolean(o.cleanTargetDb);
  let targetGenId = o.generationId || null;
  if (!targetGenId && Node.db && Node.db.readyState === 1) {
    const nDoc = await Node.findOne({ nodeId: logicalNodeId, ownerId }).select("failover.lastCompleteGenerationId").lean().catch(() => null);
    if (nDoc && nDoc.failover && nDoc.failover.lastCompleteGenerationId) {
      targetGenId = nDoc.failover.lastCompleteGenerationId;
    }
  }
  const { SnapModel, ChunkModel, ManifestModel } = await resolveSnapshotStorageForOwner(ownerId, { writeOp: false });
  const snapQuery = targetGenId ? { logicalNodeId, ownerId, generationId: targetGenId } : { logicalNodeId, ownerId };
  const snaps = await SnapModel.find(snapQuery).sort({ dbIndex: 1 }).lean();

  if (!snaps.length) {
    return {
      snapshotState: "missing_snapshot",
      dbsRestored: 0, keysRestored: 0, failedKeys: 0, incompleteDbs: 0,
      restoredDbMeta: {}, snapshotCount: 0, clearedAbsentDbs: []
    };
  }

  const genId = targetGenId || snaps[0].generationId;
  const manifestDbConnected = Boolean(ManifestModel.db && ManifestModel.db.readyState === 1);
  let manifest = null;
  if (genId && genId !== "legacy" && manifestDbConnected) {
    manifest = await ManifestModel.findOne({ generationId: genId, ownerId, logicalNodeId }).lean();
    if (!manifest && strict) {
      throw Object.assign(new Error("Snapshot manifest missing for generation " + genId + " — refusing unverified restore"), { statusCode: 409, code: "SNAPSHOT_MANIFEST_MISSING", snapshotState: "incomplete_snapshot" });
    }
  }

  if (manifest) {
    if (manifest.state === "incomplete_snapshot" || manifest.state === "in_progress" || manifest.storedChunkCount !== manifest.expectedChunkCount || manifest.consistencyMode === "cluster_partial_shard_unsupported") {
      if (strict) {
        throw Object.assign(new Error("Snapshot generation " + genId + " is incomplete (" + manifest.storedChunkCount + "/" + manifest.expectedChunkCount + " chunks, mode=" + manifest.consistencyMode + ")"), { statusCode: 409, snapshotState: "incomplete_snapshot" });
      }
    }
    if ((manifest.state === "inconsistent_concurrent_snapshot" || manifest.concurrentMutationsDetected) && strict && !o.allowConcurrentSnapshot) {
      throw Object.assign(new Error("Snapshot generation " + genId + " had concurrent writes during non-atomic SCAN — blocked by strict consistency policy"), { statusCode: 409, snapshotState: "inconsistent_concurrent_snapshot" });
    }
    if (!["complete_verified_snapshot", "verified_empty_snapshot", "inconsistent_concurrent_snapshot"].includes(manifest.state) && strict) {
      throw Object.assign(new Error("Snapshot generation " + genId + " has non-promotable state: " + manifest.state), { statusCode: 409, snapshotState: manifest.state || "corrupt_snapshot" });
    }
  }

  const verifiedPlan = [];
  const restoredDbMeta = {};
  const coveredDbSet = new Set();
  const recomputedChunkHashes = [];
  let incompleteDbs = 0;
  let totalExpectedRecords = 0;

  for (const sn of snaps) {
    if (strict && genId && genId !== "legacy" && sn.generationId && sn.generationId !== genId) {
      throw Object.assign(new Error("Mixed snapshot generations detected (DB " + sn.dbIndex + " has " + sn.generationId + " != " + genId + ")"), { statusCode: 409, code: "SNAPSHOT_MIXED_GENERATION", snapshotState: "corrupt_snapshot" });
    }
    coveredDbSet.add(sn.dbIndex);
    if (sn.complete === false) incompleteDbs++;
    if (sn.dbMeta) restoredDbMeta[String(sn.dbIndex)] = sn.dbMeta;

    let chunks = [];
    if (sn.generationId && sn.generationId !== "legacy") {
      chunks = await ChunkModel.find({ logicalNodeId, ownerId, generationId: sn.generationId, dbIndex: sn.dbIndex }).sort({ chunkIndex: 1 }).lean();
    }
    if (!chunks.length && sn.encryptedRecords) {
      chunks = [{ chunkIndex: 0, encryptedRecords: sn.encryptedRecords, sha256: sn.sha256 || "" }];
    }
    if (sn.chunkCount && chunks.length < sn.chunkCount) {
      throw Object.assign(new Error("Missing snapshot chunks for DB " + sn.dbIndex + " (" + chunks.length + "/" + sn.chunkCount + ")"), { statusCode: 409, snapshotState: "incomplete_snapshot" });
    }

    const decodedChunks = [];
    for (const ch of chunks) {
      const rawDecrypted = decryptSecret(ch.encryptedRecords, "snapshot-records");
      const plain = rawDecrypted ? unpackSnapshotRecords(rawDecrypted) : null;
      if (!plain) {
        throw Object.assign(new Error("Snapshot decryption failed for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 500, snapshotState: "corrupt_snapshot" });
      }
      const actualHash = sha256(plain);
      if (ch.sha256 && actualHash !== ch.sha256) {
        throw Object.assign(new Error("Snapshot SHA-256 checksum mismatch for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 422, snapshotState: "corrupt_snapshot" });
      }
      let records = [];
      try { records = JSON.parse(plain); }
      catch { throw Object.assign(new Error("Snapshot JSON corrupted for DB " + sn.dbIndex + " chunk " + ch.chunkIndex), { statusCode: 500, snapshotState: "corrupt_snapshot" }); }
      if (sn.generationId && sn.generationId !== "legacy") {
        recomputedChunkHashes.push(sn.dbIndex + ":" + ch.chunkIndex + ":" + actualHash);
      }
      totalExpectedRecords += records.length;
      decodedChunks.push(records);
    }
    verifiedPlan.push({ dbIndex: sn.dbIndex, decodedChunks });
  }

  if (manifest && strict && Array.isArray(manifest.databaseCoverage) && manifest.databaseCoverage.length > 0) {
    for (const covDb of manifest.databaseCoverage) {
      if (!coveredDbSet.has(covDb)) {
        throw Object.assign(new Error("Snapshot database coverage incomplete: missing DB " + covDb + " for generation " + genId), { statusCode: 409, code: "SNAPSHOT_DB_COVERAGE_INCOMPLETE", snapshotState: "incomplete_snapshot" });
      }
    }
  }
  if (manifest && manifest.aggregateSha256 && recomputedChunkHashes.length > 0) {
    if (sha256(recomputedChunkHashes.join("|")) !== manifest.aggregateSha256) {
      throw Object.assign(new Error("Snapshot manifest aggregate SHA-256 mismatch for generation " + genId), { statusCode: 422, snapshotState: "corrupt_snapshot" });
    }
  }
  if (strict && incompleteDbs > 0) {
    throw Object.assign(new Error("Refusing restore: " + incompleteDbs + " database snapshot(s) marked incomplete"), { statusCode: 409, snapshotState: "incomplete_snapshot" });
  }

  const snapshotState = totalExpectedRecords === 0 ? "verified_empty_snapshot" : "complete_verified_snapshot";

  // Phase B: Verified import (never blind FLUSHALL; explicit per-DB reconciliation!)
  let dbsRestored = 0, keysRestored = 0, failedKeys = 0;
  for (const item of verifiedPlan) {
    let firstChunkForDb = true;
    for (const records of item.decodedChunks) {
      if (records.length > 0 || (cleanTargetDb && firstChunkForDb)) {
        const imp = await sendToNode(targetNodeId, ownerId, {
          type: "admin_op",
          _directNode: true,
          epoch: o.epoch,
          allowWhenFenced: Boolean(o.allowWhenFenced),
          op: "db_import",
          payload: { db: item.dbIndex, records, flushBeforeImport: Boolean(cleanTargetDb && firstChunkForDb) }
        }, 30000);
        keysRestored += Number(imp.imported || 0);
        failedKeys += Number(imp.failedCount || 0);
        firstChunkForDb = false;
      }
    }
    dbsRestored++;
  }

  const clearedAbsentDbs = [];
  if (cleanTargetDb && Array.isArray(o.reconcileDbScope)) {
    for (const scopeDb of o.reconcileDbScope) {
      if (coveredDbSet.has(scopeDb)) continue;
      await sendToNode(targetNodeId, ownerId, {
        type: "admin_op",
        _directNode: true,
        epoch: o.epoch,
        allowWhenFenced: Boolean(o.allowWhenFenced),
        op: "db_import",
        payload: { db: scopeDb, records: [], flushBeforeImport: true }
      }, 15000);
      clearedAbsentDbs.push(scopeDb);
    }
  }

  if (strict && failedKeys > 0) {
    throw Object.assign(new Error("Snapshot restore incomplete: " + failedKeys + " key(s) failed to import on target node"), { statusCode: 502, snapshotState: "restore_failed" });
  }
  return {
    snapshotState,
    generationId: genId || "legacy",
    dbsRestored,
    keysRestored,
    failedKeys,
    incompleteDbs,
    restoredDbMeta,
    snapshotCount: snaps.length,
    clearedAbsentDbs
  };
}

async function migrateOrFailoverNode({ logicalNodeId, targetNodeId, ownerId, reason, migrateTokensPermanently, forceUnsafeOverride, confirmOverride, actor, ip }) {
  primaryHubLease.assertValid("migrateOrFailoverNode");
  const lockKey = "failover:" + logicalNodeId;
  const holderId = await acquireDistributedLock(lockKey, ownerId, 90000, reason || "failover");
  if (!holderId) {
    throw Object.assign(new Error("Another failover/migration is already in progress for this node"), { statusCode: 409 });
  }
  const stopLockRenew = startLockRenewer(lockKey, holderId, 90000);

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
      const reqSourceBytes = Number((primary.lastRedisSummary && primary.lastRedisSummary.usedMemoryBytes) || 0);
      targetDoc = await selectBestStandbyNode(ownerId, logicalNodeId, fCfg.preferredBackupNodeIds, { requiredBytes: reqSourceBytes });
      if (!targetDoc) throw Object.assign(new Error("No healthy online standby node with sufficient free space available for failover"), { statusCode: 503 });
    }

    const unsafeOverride = Boolean(forceUnsafeOverride && confirmOverride === "UNSAFE_PROMOTE" && actor && actor !== "hub_auto_failover");
    if (forceUnsafeOverride && !unsafeOverride) {
      throw Object.assign(new Error("Manual unsafe override requires authenticated actor and confirmOverride='UNSAFE_PROMOTE'"), { statusCode: 400 });
    }

    const currentSource = resolveEffectiveNodeId(logicalNodeId, ownerId) || logicalNodeId;
    const effectiveTargetId = resolveEffectiveNodeId(targetDoc.nodeId, ownerId);
    const pingCheck = await sendToNode(effectiveTargetId, ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "FAILOVER_VERIFY" }, 5000);
    if (!pingCheck || pingCheck.result !== "PONG") {
      throw Object.assign(new Error("Target standby Redis failed pre-cutover PING health verification"), { statusCode: 503 });
    }

    // v3.8 P0: Inspect the ACTUAL physical currentSource's persisted fence proof — NEVER reuse logical primary's stale writeFenced flag!
    const currentSourceDoc = currentSource === logicalNodeId
      ? primary
      : await Node.findOne({ nodeId: currentSource, ownerId, revoked: false }).lean();
    const srcFo = (currentSourceDoc && currentSourceDoc.failover) || {};
    const srcEpoch = Math.max(1, Number(srcFo.epoch || 1));
    const physicalSourceFencedConfirmed = Boolean(
      srcFo.writeFenced === true &&
      srcFo.fencedServerConfirmed === true &&
      Number(srcFo.fencedEpoch || 0) >= srcEpoch
    );

    const nextEpoch = Math.max(fCfg.epoch, srcEpoch) + 1;

    // P0-02 Strict Fence-Before-Snapshot Ordering:
    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.epoch": nextEpoch, "failover.writeFenced": true } }
    );
    setAuthoritativeNodeEpoch(logicalNodeId, nextEpoch, true);
    if (currentSource !== logicalNodeId && currentSource !== effectiveTargetId) {
      setAuthoritativeNodeEpoch(currentSource, nextEpoch, true);
    }

    const sourceOnline = currentSource !== effectiveTargetId && activeNodes.has(currentSource);
    if (!sourceOnline && !physicalSourceFencedConfirmed && !unsafeOverride) {
      throw Object.assign(
        new Error("SOURCE_UNREACHABLE_UNFENCED: physical active source " + currentSource + " is offline with no confirmed server-side fence proof (fencedEpoch=" + Number(srcFo.fencedEpoch || 0) + ", confirmed=" + Boolean(srcFo.fencedServerConfirmed) + "); refusing unsafe promotion"),
        { statusCode: 409, code: "SOURCE_UNREACHABLE_UNFENCED" }
      );
    }
    if (sourceOnline) {
      const fenceAck = await sendToNode(currentSource, ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextEpoch, fenced: true }, 4000);
      if (!fenceAck || Number(fenceAck.epoch || 0) < nextEpoch || fenceAck.writeFenced !== true || fenceAck.serverFenced !== true) {
        throw Object.assign(
          new Error("SOURCE_FENCE_UNCONFIRMED: active source " + currentSource + " did not confirm epoch=" + nextEpoch + " serverFenced=true"),
          { statusCode: 503, code: "SOURCE_FENCE_UNCONFIRMED" }
        );
      }
      await Node.updateOne(
        { nodeId: currentSource, ownerId },
        { $set: { "failover.epoch": nextEpoch, "failover.writeFenced": true, "failover.fencedEpoch": nextEpoch, "failover.fencedServerConfirmed": true, "failover.fencedAt": new Date().toISOString() } }
      );
    }
    if (logicalNodeId !== currentSource && logicalNodeId !== effectiveTargetId && activeNodes.has(logicalNodeId)) {
      const logAck = await sendToNode(logicalNodeId, ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextEpoch, fenced: true }, 4000);
      if (!logAck || Number(logAck.epoch || 0) < nextEpoch || logAck.writeFenced !== true || logAck.serverFenced !== true) {
        throw Object.assign(
          new Error("SOURCE_FENCE_UNCONFIRMED: logical primary " + logicalNodeId + " did not confirm serverFenced=true"),
          { statusCode: 503, code: "SOURCE_FENCE_UNCONFIRMED" }
        );
      }
      await Node.updateOne(
        { nodeId: logicalNodeId, ownerId },
        { $set: { "failover.epoch": nextEpoch, "failover.writeFenced": true, "failover.fencedEpoch": nextEpoch, "failover.fencedServerConfirmed": true, "failover.fencedAt": new Date().toISOString() } }
      );
    }

    let snapshotGenId = fCfg.lastCompleteGenerationId || undefined;
    if (sourceOnline) {
      const capRes = await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: currentSource, sourceFenced: true, silent: true });
      if ((!capRes || capRes.skipped || capRes.complete !== true || (capRes.state !== "complete_verified_snapshot" && capRes.state !== "verified_empty_snapshot")) && !unsafeOverride) {
        throw Object.assign(
          new Error("Live snapshot before failover failed/skipped/inconsistent (state=" + (capRes && (capRes.state || capRes.reason)) + "); aborting unsafe switch"),
          { statusCode: 409, snapshotState: (capRes && capRes.state) || "incomplete_snapshot" }
        );
      }
      if (capRes && capRes.generationId) snapshotGenId = capRes.generationId;
    }

    // Capture active Direct Peer session specs BEFORE revoking them on the old Primary,
    // so we can re-issue fresh Ed25519 grants bound to nextEpoch on the promoted Standby!
    const priorDirectSessions = [
      ...directPeerService.getActiveSessionsForNode(logicalNodeId),
      ...(currentSource !== logicalNodeId ? directPeerService.getActiveSessionsForNode(currentSource) : [])
    ];
    const priorDirectMap = new Map();
    for (const ps of priorDirectSessions) priorDirectMap.set(ps.peerSessionId, ps);
    const directPeersToReissue = Array.from(priorDirectMap.values());

    // Step 1 (Direct-Aware Failover): Revoke active Direct Peer sessions on old Primary immediately.
    let directPeersRevoked = 0;
    const oldPrimaryRevokes = [
      ...directPeerService.revokeSessionsForNode(logicalNodeId, "Primary fenced for failover"),
      ...(currentSource !== logicalNodeId ? directPeerService.revokeSessionsForNode(currentSource, "Primary fenced for failover") : [])
    ];
    const revokedSeen = new Set();
    for (const r of oldPrimaryRevokes) {
      if (!r || !r.session || revokedSeen.has(r.session.peerSessionId)) continue;
      revokedSeen.add(r.session.peerSessionId);
      directPeersRevoked++;
      const oldRec = activeNodes.get(r.session.activeNodeId) || activeNodes.get(currentSource);
      if (oldRec && oldRec.ws && oldRec.ws.readyState === 1) {
        sendAgentControlFrame(oldRec, r.revokeFrame);
      }
    }

    const scopeSet = new Set([0]);
    if (targetDoc.dbMeta && typeof targetDoc.dbMeta === "object") {
      for (const k of Object.keys(targetDoc.dbMeta)) { const idx = Number(k); if (Number.isInteger(idx) && idx >= 0) scopeSet.add(idx); }
    }
    if (primary.dbMeta && typeof primary.dbMeta === "object") {
      for (const k of Object.keys(primary.dbMeta)) { const idx = Number(k); if (Number.isInteger(idx) && idx >= 0) scopeSet.add(idx); }
    }

    // Step 2 (BYO-MongoDB Auto-Restore): If owner has BYO-MongoDB backup enabled, sync config and restore on promoted Standby!
    let byoBackupRestored = false;
    let byoRestoredKeys = 0;
    const backupCfg = await resolveOwnerBackupConfig(ownerId).catch(() => ({ backupEnabled: false, backupProvider: "none", byoMongoUri: null, tursoUrl: null, tursoAuthToken: null }));
    const hasBackupCreds = Boolean(
      backupCfg && backupCfg.backupEnabled && (
        (backupCfg.backupProvider === "turso" && backupCfg.tursoUrl && backupCfg.tursoAuthToken) ||
        backupCfg.byoMongoUri
      )
    );
    if (hasBackupCreds) {
      const targetRec = activeNodes.get(effectiveTargetId);
      if (targetRec) sendBackupConfigSyncToRecord(targetRec, backupCfg, logicalNodeId);
      try {
        const byoRes = await sendToNode(effectiveTargetId, ownerId, {
          type: "backup_restore",
          _directNode: true,
          logicalNodeId,
          dbs: Array.from(scopeSet).sort((a, b) => a - b),
          epoch: nextEpoch,
          allowWhenFenced: true
        }, 30000);
        if (byoRes && byoRes.ok !== false) {
          byoBackupRestored = true;
          byoRestoredKeys = Number(byoRes.restoredKeys || byoRes.keysRestored || 0);
        }
      } catch {}
    }

    const restoreRes = await restoreSnapshotToTarget(logicalNodeId, effectiveTargetId, ownerId, {
      strict: !unsafeOverride && !byoBackupRestored,
      generationId: snapshotGenId,
      cleanTargetDb: !byoBackupRestored,
      reconcileDbScope: Array.from(scopeSet).sort((a, b) => a - b),
      epoch: nextEpoch,
      allowWhenFenced: true
    });
    if (restoreRes.snapshotState === "missing_snapshot" && !unsafeOverride && !byoBackupRestored) {
      throw Object.assign(
        new Error("Missing verified Hub snapshot — refusing automatic/unsafe promotion (state=missing_snapshot)"),
        { statusCode: 409, snapshotState: "missing_snapshot" }
      );
    }
    if (byoBackupRestored && byoRestoredKeys > 0) {
      restoreRes.keysRestored = Math.max(Number(restoreRes.keysRestored || 0), byoRestoredKeys);
    }

    const mergedTargetMeta = Object.assign({}, targetDoc.dbMeta || {}, primary.dbMeta || {}, restoreRes.restoredDbMeta || {});
    await Node.updateOne({ nodeId: targetDoc.nodeId, ownerId }, { $set: { dbMeta: mergedTargetMeta } });
    for (const [dbKey, m] of Object.entries(mergedTargetMeta)) {
      syncDatabaseRecord({ ownerId, nodeId: targetDoc.nodeId, dbIndex: Number(dbKey), name: m.name, desc: m.desc, color: m.color });
    }

    let tokensMoved = 0;
    const nowIso = new Date().toISOString();

    if (typeof stopLockRenew.assertHeld === "function") stopLockRenew.assertHeld();
    const targetAck = await sendToNode(effectiveTargetId, ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextEpoch, fenced: false }, 4000);
    if (!targetAck || Number(targetAck.epoch || 0) !== nextEpoch || targetAck.writeFenced !== false || targetAck.serverFenced !== false) {
      throw Object.assign(new Error("TARGET_UNFENCE_UNCONFIRMED: standby node did not confirm writable epoch " + nextEpoch), {
        statusCode: 503,
        code: "TARGET_UNFENCE_UNCONFIRMED"
      });
    }
    if (typeof stopLockRenew.assertHeld === "function") stopLockRenew.assertHeld();
    setAuthoritativeNodeEpoch(effectiveTargetId, nextEpoch, false);
    await Node.updateOne(
      { nodeId: effectiveTargetId, ownerId },
      { $set: { "failover.epoch": nextEpoch, "failover.writeFenced": false, "failover.fencedServerConfirmed": false } }
    );

    // 4. Persist durable route transition in MongoDB BEFORE switching in-memory routing (inside Zero-Drop Bridge barrier if active!)
    let bridgeFlushedKeys = 0;
    const commitFailoverCutover = async () => {
      if (migrateTokensPermanently) {
        const tokRes = await ApiToken.updateMany(
          { nodeId: logicalNodeId, ownerId, revoked: false },
          { $set: { nodeId: targetDoc.nodeId }, $addToSet: { migratedFromNodeIds: logicalNodeId } }
        );
        tokensMoved = tokRes.modifiedCount || 0;
        await Node.updateOne(
          { nodeId: logicalNodeId, ownerId },
          { $set: { "failover.activeTargetNodeId": null, "failover.epoch": nextEpoch, "failover.writeFenced": true, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "permanent_migration", "failover.failbackPending": false } }
        );
        setNodeFailoverRoute(logicalNodeId, null, ownerId);
        repointClientSocketsInPlace(logicalNodeId, targetDoc.nodeId, ownerId);
        invalidateAuthCache();
        hotCache.invalidateNode(logicalNodeId);
        hotCache.invalidateNode(targetDoc.nodeId);
      } else {
        await Node.updateOne(
          { nodeId: logicalNodeId, ownerId },
          { $set: { "failover.activeTargetNodeId": targetDoc.nodeId, "failover.epoch": nextEpoch, "failover.writeFenced": true, "failover.lastFailoverAt": nowIso, "failover.lastFailoverReason": reason || "auto_failover", "failover.failbackPending": false } }
        );
        setNodeFailoverRoute(logicalNodeId, targetDoc.nodeId, ownerId, reason || "auto_failover");
      }
    };

    if (isBridging(logicalNodeId)) {
      const fl = await flushBridgeToTargetNode(logicalNodeId, effectiveTargetId, ownerId, { onBeforeDeactivate: commitFailoverCutover });
      bridgeFlushedKeys = Number((fl && fl.flushedKeys) || 0);
      restoreRes.keysRestored = Number(restoreRes.keysRestored || 0) + bridgeFlushedKeys;
    } else {
      await commitFailoverCutover();
    }

    // Step 3 (Direct-Aware Failover): Re-issue fresh Ed25519 Direct Peer grants bound to nextEpoch to the promoted Standby!
    let directPeersReissued = 0;
    const promotedRec = activeNodes.get(effectiveTargetId);
    if (promotedRec && promotedRec.ws && promotedRec.ws.readyState === 1 && directPeerService.isEnabled() && directPeersToReissue.length) {
      for (const prev of directPeersToReissue) {
        if (String(prev.ownerId) !== String(ownerId)) continue;
        const endpoint = directPeerService.getEndpointById(prev.endpointId) || {
          endpointId: prev.endpointId,
          acceptUrl: prev.acceptUrl
        };
        if (!endpoint || !endpoint.acceptUrl) continue;
        try {
          const { session, connectFrame } = await directPeerService.createPeerSession({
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
            activeNodeId: String(effectiveTargetId),
            fencingEpoch: nextEpoch,
            defaultDb: Array.isArray(prev.allowedDbs) && prev.allowedDbs.length ? prev.allowedDbs[0] : 0
          });
          if (sendAgentControlFrame(promotedRec, connectFrame)) directPeersReissued++;
          else directPeerService.revokeSession(session.peerSessionId, "Failed to dispatch post-failover direct grant");
        } catch {}
      }
    }

    const summary = {
      logicalNodeId,
      logicalNodeName: primary.nodeName,
      targetNodeId: targetDoc.nodeId,
      targetNodeName: targetDoc.nodeName,
      epoch: nextEpoch,
      snapshotState: restoreRes.snapshotState,
      unsafeOverride,
      mode: migrateTokensPermanently ? "permanent_migration" : "virtual_failover",
      reason: reason || "failover",
      dbsRestored: restoreRes.dbsRestored,
      keysRestored: restoreRes.keysRestored,
      failedKeys: restoreRes.failedKeys,
      byoBackupRestored,
      directPeersRevoked,
      directPeersReissued,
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
    const foAlertObj = {
      nodeId: logicalNodeId,
      nodeName: primary.nodeName,
      code: "FAILOVER_ACTIVATED",
      severity: "critical",
      title: migrateTokensPermanently ? "Live Node Switch Completed" : "HA Failover Activated",
      message: primary.nodeName + " -> " + targetDoc.nodeName + " (" + restoreRes.keysRestored + " keys verified across " + restoreRes.dbsRestored + " DBs).",
      fields: { Target: targetDoc.nodeName, Epoch: String(nextEpoch), Keys: String(restoreRes.keysRestored || 0) },
      tab: "devices"
    };
    dispatchUserIntegrations(ownerId, foAlertObj).catch(() => {});
    sendAdminOpsAlert(foAlertObj).catch(() => {});
    sendAdminEmailAlert(foAlertObj).catch(() => {});
    return summary;
  } finally {
    stopLockRenew();
    await releaseDistributedLock(lockKey, holderId);
  }
}

async function failbackNode({ logicalNodeId, ownerId, syncBackData, actor, ip }) {
  primaryHubLease.assertValid("failbackNode");
  const lockKey = "failover:" + logicalNodeId;
  const holderId = await acquireDistributedLock(lockKey, ownerId, 90000, "failback");
  if (!holderId) {
    throw Object.assign(new Error("Another failover/failback is already in progress for this node"), { statusCode: 409 });
  }
  const stopLockRenew = startLockRenewer(lockKey, holderId, 90000);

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

    const nextEpoch = mergeFailoverConfig(primary.failover).epoch + 1;
    const effStandbyId = (standbyId && standbyId !== logicalNodeId) ? resolveEffectiveNodeId(standbyId, ownerId) : null;

    if (effStandbyId) {
      setAuthoritativeNodeEpoch(effStandbyId, nextEpoch, true);
      if (activeNodes.has(effStandbyId)) {
        const sbAck = await sendToNode(effStandbyId, ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextEpoch, fenced: true }, 4000);
        if (!sbAck || Number(sbAck.epoch || 0) < nextEpoch || sbAck.writeFenced !== true || sbAck.serverFenced !== true) {
          throw Object.assign(new Error("STANDBY_FENCE_UNCONFIRMED: active standby " + effStandbyId + " did not confirm serverFenced=true before failback"), { statusCode: 503, code: "STANDBY_FENCE_UNCONFIRMED" });
        }
        await Node.updateOne(
          { nodeId: effStandbyId, ownerId },
          { $set: { "failover.epoch": nextEpoch, "failover.writeFenced": true, "failover.fencedEpoch": nextEpoch, "failover.fencedServerConfirmed": true, "failover.fencedAt": new Date().toISOString() } }
        );
      } else {
        const sbDoc = await Node.findOne({ nodeId: effStandbyId, ownerId }).lean().catch(() => null);
        const sbFo = (sbDoc && sbDoc.failover) || {};
        const sbFencedOk = Boolean(sbFo.writeFenced === true && sbFo.fencedServerConfirmed === true && Number(sbFo.fencedEpoch || 0) >= Math.max(1, Number(sbFo.epoch || 1)));
        if (syncBackData !== false || !sbFencedOk) {
          throw Object.assign(new Error("STANDBY_UNREACHABLE_UNFENCED: active standby " + effStandbyId + " is offline with no verified server-side fence proof — refusing unsafe failback"), { statusCode: 503, code: "STANDBY_UNREACHABLE_UNFENCED" });
        }
      }
    }

    let failbackBridgeStarted = false;
    if (!isBridging(logicalNodeId)) {
      await activateBridge({
        logicalNodeId,
        ownerId: String(ownerId),
        encryptedUri: null,
        policy: "memory_only",
        reason: "safe_failback_cutover",
        seedFromSnapshot: false
      }).then(() => { failbackBridgeStarted = true; }).catch(() => {});
    }

    if (syncBackData !== false && effStandbyId) {
      const scopeSet = new Set([0]);
      if (primary.dbMeta && typeof primary.dbMeta === "object") {
        for (const k of Object.keys(primary.dbMeta)) { const idx = Number(k); if (Number.isInteger(idx) && idx >= 0) scopeSet.add(idx); }
      }
      const primRed = livePrimary.lastRedis || primary.lastRedisSummary || {};
      if (Array.isArray(primRed.dbs)) {
        for (const d of primRed.dbs) if (d.keys > 0 && d.db >= 0) scopeSet.add(d.db);
      }
      const reconcileScope = Array.from(scopeSet).sort((a, b) => a - b);

      // v6.5: Fast zero-Atlas Direct RAM copy from standby -> returning primary (wipes stale old keys first!)
      if (activeNodes.has(effStandbyId)) {
        const directRes = await streamDirectNodeToNodeCopy(effStandbyId, logicalNodeId, ownerId, {
          dbMeta: primary.dbMeta,
          cleanTargetDb: true,
          reconcileDbScope: reconcileScope,
          epoch: nextEpoch,
          allowWhenFenced: true
        });
        if (!directRes || directRes.failedKeys > 0) {
          if (failbackBridgeStarted && isBridging(logicalNodeId)) deactivateBridge(logicalNodeId);
          throw Object.assign(new Error("Direct failback sync had failed keys — refusing unsafe failback"), { statusCode: 502, snapshotState: "restore_failed" });
        }
        syncedKeys = directRes.keysRestored;
        syncedDbs = directRes.dbsRestored;
      } else {
        const cap = await captureNodeSnapshot(logicalNodeId, ownerId, { sourceNodeId: effStandbyId, sourceFenced: true, silent: true });
        if (!cap || cap.skipped || cap.complete !== true || (cap.state !== "complete_verified_snapshot" && cap.state !== "verified_empty_snapshot")) {
          if (failbackBridgeStarted && isBridging(logicalNodeId)) deactivateBridge(logicalNodeId);
          throw Object.assign(new Error("Standby export was incomplete/skipped/inconsistent (state=" + (cap && (cap.state || cap.reason)) + ") — refusing unsafe failback"), { statusCode: 409, snapshotState: (cap && cap.state) || "incomplete_snapshot" });
        }
        const res = await restoreSnapshotToTarget(logicalNodeId, logicalNodeId, ownerId, {
          strict: true,
          generationId: cap.generationId,
          cleanTargetDb: true,
          reconcileDbScope: reconcileScope,
          epoch: nextEpoch,
          allowWhenFenced: true
        });
        if (res.snapshotState === "missing_snapshot") {
          if (failbackBridgeStarted && isBridging(logicalNodeId)) deactivateBridge(logicalNodeId);
          throw Object.assign(new Error("No verified standby snapshot available for failback"), { statusCode: 409, snapshotState: "missing_snapshot" });
        }
        syncedKeys = res.keysRestored;
        syncedDbs = res.dbsRestored;
      }
    }

    if (typeof stopLockRenew.assertHeld === "function") stopLockRenew.assertHeld();
    const primUnfenceAck = await sendToNode(logicalNodeId, ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextEpoch, fenced: false }, 4000);
    if (!primUnfenceAck || Number(primUnfenceAck.epoch || 0) !== nextEpoch || primUnfenceAck.writeFenced !== false || primUnfenceAck.serverFenced !== false) {
      if (failbackBridgeStarted && isBridging(logicalNodeId)) deactivateBridge(logicalNodeId);
      throw Object.assign(new Error("PRIMARY_UNFENCE_UNCONFIRMED: primary node did not confirm writable epoch " + nextEpoch), {
        statusCode: 503,
        code: "PRIMARY_UNFENCE_UNCONFIRMED"
      });
    }
    if (typeof stopLockRenew.assertHeld === "function") stopLockRenew.assertHeld();

    const commitFailbackCutover = async () => {
      setAuthoritativeNodeEpoch(logicalNodeId, nextEpoch, false);
      await Node.updateOne(
        { nodeId: logicalNodeId, ownerId },
        { $set: { "failover.activeTargetNodeId": null, "failover.epoch": nextEpoch, "failover.writeFenced": false, "failover.fencedServerConfirmed": false, "failover.failbackPending": false, "failover.lastFailoverReason": "failback_completed" } }
      );
      setNodeFailoverRoute(logicalNodeId, null, ownerId);
      hotCache.invalidateNode(logicalNodeId);
    };

    if (isBridging(logicalNodeId)) {
      const fl = await flushBridgeToTargetNode(logicalNodeId, logicalNodeId, ownerId, { onBeforeDeactivate: commitFailbackCutover });
      syncedKeys += Number((fl && fl.flushedKeys) || 0);
    } else {
      await commitFailbackCutover();
    }

    const out = { logicalNodeId, primaryNodeName: primary.nodeName, previousStandbyId: standbyId || null, epoch: nextEpoch, syncedDbs, syncedKeys, completedAt: new Date().toISOString() };
    recordAuditLog({
      ownerId, nodeId: logicalNodeId, category: "DEVICE", action: "failback_completed",
      level: "info", actor: actor || "hub_failover", ip: ip || "",
      message: "Safe failback verified & completed to " + primary.nodeName + " (epoch=" + nextEpoch + ", " + syncedKeys + " keys synced across " + syncedDbs + " DBs)"
    });
    broadcastToOwner(ownerId, "failover_event", { ...out, mode: "failback" });
    const fbAlertObj = {
      nodeId: logicalNodeId,
      nodeName: primary.nodeName,
      code: "FAILBACK_COMPLETED",
      severity: "resolved",
      title: "HA Safe Failback Completed",
      message: "Live traffic restored to primary node " + primary.nodeName + " (" + syncedKeys + " keys synced across " + syncedDbs + " DBs).",
      fields: { Epoch: String(nextEpoch), SyncedKeys: String(syncedKeys || 0), DBs: String(syncedDbs || 0) },
      tab: "devices"
    };
    dispatchUserIntegrations(ownerId, fbAlertObj).catch(() => {});
    sendAdminOpsAlert(fbAlertObj).catch(() => {});
    sendAdminEmailAlert(fbAlertObj).catch(() => {});
    if (failbackCompleteHandler) {
      failbackCompleteHandler({ logicalNodeId, ownerId, standbyId, effStandbyId }).catch(() => {});
    }
    return out;
  } finally {
    stopLockRenew();
    await releaseDistributedLock(lockKey, holderId);
  }
}

function cancelOfflineFailover(nodeId) {
  const t = offlineFailoverTimers.get(nodeId);
  if (t) { clearTimeout(t); offlineFailoverTimers.delete(nodeId); }
}

function cancelFailbackSoak(logicalNodeId, reason) {
  const cur = failbackSoakMap.get(logicalNodeId);
  if (!cur) return false;
  clearInterval(cur.timer);
  failbackSoakMap.delete(logicalNodeId);
  if (reason && cur.ownerId) {
    broadcastToOwner(cur.ownerId, "failover_event", {
      mode: "failback_soak_failed",
      logicalNodeId,
      activeTargetNodeId: cur.standbyId,
      passedChecks: cur.passedChecks,
      totalChecks: cur.totalChecks,
      reason,
      message: "5-min stability soak aborted (" + reason + ") — traffic stays safely on standby."
    });
  }
  return true;
}

function getFailbackSoakState(logicalNodeId) {
  const cur = failbackSoakMap.get(logicalNodeId);
  if (!cur) return null;
  const elapsedSec = Math.floor((Date.now() - cur.startedAt) / 1000);
  return {
    active: true,
    logicalNodeId,
    standbyId: cur.standbyId,
    durationSec: cur.durationSec,
    elapsedSec,
    remainingSec: Math.max(0, cur.durationSec - elapsedSec),
    passedChecks: cur.passedChecks,
    totalChecks: cur.totalChecks,
    lastRttMs: cur.lastRttMs,
    lastCheckAt: cur.lastCheckAt,
    status: cur.status
  };
}

function startFailbackSoakTest(logicalNodeId, ownerId, standbyId, fCfg) {
  cancelFailbackSoak(logicalNodeId, null);
  const durationSec = Math.max(60, Math.min(1800, Number((fCfg && fCfg.failbackSoakSec) || 300)));
  const probeIntervalMs = 30000; // Probe SET -> GET -> DEL every 30s (10 checks for 5 min)
  const totalChecks = Math.max(2, Math.ceil((durationSec * 1000) / probeIntervalMs));

  const state = {
    logicalNodeId,
    ownerId: String(ownerId),
    standbyId,
    startedAt: Date.now(),
    durationSec,
    totalChecks,
    passedChecks: 0,
    lastRttMs: null,
    lastCheckAt: null,
    status: "soaking",
    checking: false,
    timer: null
  };
  failbackSoakMap.set(logicalNodeId, state);

  const runProbeTick = async () => {
    if (!failbackSoakMap.has(logicalNodeId) || state.checking) return;
    if (!primaryHubLease.isValid()) return;
    state.checking = true;
    try {
      const live = activeNodes.get(logicalNodeId);
      if (!live || !live.ws || live.ws.readyState !== 1 || live.healthy === false || live.redisHealthy === false) {
        return cancelFailbackSoak(logicalNodeId, "node_went_offline");
      }

      const hw = live.lastTelemetry || {};
      const tempC = hw.temperature && (hw.temperature.highestReliableC !== undefined ? hw.temperature.highestReliableC : hw.temperature.batteryC);
      if (typeof tempC === "number" && tempC >= 44) {
        return cancelFailbackSoak(logicalNodeId, "high_temp_" + tempC + "C");
      }
      const bat = hw.battery || {};
      if (!bat.redacted && typeof bat.percentage === "number" && !bat.charging && bat.percentage <= 15) {
        return cancelFailbackSoak(logicalNodeId, "low_battery_" + bat.percentage + "%");
      }

      // Functional SET -> GET -> DEL probe on fenced primary using admin role
      const probeKey = "__rr_soak_probe__:" + randomHex(4);
      const probeVal = "ok_" + Date.now() + "_" + randomHex(4);
      const t0 = Date.now();
      const setRes = await sendToNode(logicalNodeId, ownerId, {
        type: "redis_cmd", _directNode: true, db: 0, role: "admin", allowWhenFenced: true,
        cmd: ["SET", probeKey, probeVal, "EX", "45"], sourceTag: "SOAK_PROBE_SET"
      }, 6000);
      if (!setRes || setRes.result !== "OK") {
        return cancelFailbackSoak(logicalNodeId, "soak_SET_failed");
      }
      const getRes = await sendToNode(logicalNodeId, ownerId, {
        type: "redis_cmd", _directNode: true, db: 0, role: "admin", allowWhenFenced: true,
        cmd: ["GET", probeKey], sourceTag: "SOAK_PROBE_GET"
      }, 6000);
      if (!getRes || getRes.result !== probeVal) {
        return cancelFailbackSoak(logicalNodeId, "soak_GET_mismatch");
      }
      await sendToNode(logicalNodeId, ownerId, {
        type: "redis_cmd", _directNode: true, db: 0, role: "admin", allowWhenFenced: true,
        cmd: ["DEL", probeKey], sourceTag: "SOAK_PROBE_DEL"
      }, 6000);

      const probeRttMs = Date.now() - t0;
      if (probeRttMs > 4500) {
        return cancelFailbackSoak(logicalNodeId, "high_probe_latency_" + probeRttMs + "ms");
      }

      state.passedChecks++;
      state.lastRttMs = probeRttMs;
      state.lastCheckAt = new Date().toISOString();
      const remainingSec = Math.max(0, Math.round((durationSec * 1000 - (Date.now() - state.startedAt)) / 1000));

      broadcastToOwner(ownerId, "failover_event", {
        mode: "failback_soak_progress",
        logicalNodeId,
        activeTargetNodeId: standbyId,
        passedChecks: state.passedChecks,
        totalChecks: state.totalChecks,
        remainingSec,
        lastRttMs: probeRttMs,
        message: "Soak test " + state.passedChecks + "/" + state.totalChecks + " passed (SET/GET/DEL OK · " + probeRttMs + "ms · " + remainingSec + "s left)"
      });

      if (state.passedChecks >= state.totalChecks) {
        clearInterval(state.timer);
        failbackSoakMap.delete(logicalNodeId);
        recordAuditLog({
          ownerId, nodeId: logicalNodeId, category: "DEVICE", action: "failback_soak_passed",
          level: "info", actor: "hub_auto_failback",
          message: "5-min stability soak passed (" + state.passedChecks + "/" + state.totalChecks + " SET/GET/DEL checks) — wiping stale keys & transferring back"
        });
        await failbackNode({
          logicalNodeId,
          ownerId,
          syncBackData: true,
          actor: "hub_auto_failback_soak"
        }).catch((fbErr) => {
          recordAuditLog({
            ownerId, nodeId: logicalNodeId, category: "DEVICE", action: "auto_failback_failed",
            level: "error", actor: "hub_auto_failback",
            message: "Auto-failback after soak failed: " + (fbErr && fbErr.message ? fbErr.message : "unknown")
          });
        });
      }
    } catch (probeErr) {
      cancelFailbackSoak(logicalNodeId, (probeErr && probeErr.message) || "probe_error");
    } finally {
      state.checking = false;
    }
  };

  state.timer = setInterval(runProbeTick, probeIntervalMs);
  if (typeof state.timer.unref === "function") state.timer.unref();
  const initT = setTimeout(runProbeTick, 5000);
  if (typeof initT.unref === "function") initT.unref();
}

async function handleNodeOffline(record, reason) {
  if (!record || !record.nodeId) return;
  cancelOfflineFailover(record.nodeId);
  cancelFailbackSoak(record.nodeId, "node_disconnected_during_soak");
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

    // v6.5: Immediately activate Zero-Drop Memory Bridge while waiting to fail over so connected apps never error!
    if (!isBridging(record.nodeId)) {
      activateBridge({
        logicalNodeId: record.nodeId,
        ownerId: String(record.ownerId),
        encryptedUri: null,
        policy: "memory_only",
        reason: "offline_zero_drop_buffer",
        seedFromSnapshot: true
      }).catch(() => {});
    }

    const waitMs = fCfg.autoFailoverAfterSec * 1000;
    const timer = setTimeout(async () => {
      offlineFailoverTimers.delete(record.nodeId);
      if (!primaryHubLease.isValid()) return;
      const liveNow = activeNodes.get(record.nodeId);
      if (liveNow && liveNow.healthy !== false && liveNow.redisHealthy !== false) return;
      try {
        await migrateOrFailoverNode({
          logicalNodeId: record.nodeId,
          ownerId: record.ownerId,
          reason: "auto_offline_failover (" + (reason || "disconnected") + ")",
          migrateTokensPermanently: false,
          forceUnsafeOverride: false,
          actor: "hub_auto_failover"
        });
      } catch (foErr) {
        if (emergencyBackupHandler) {
          try {
            const launched = await emergencyBackupHandler(record.nodeId, record.ownerId, reason);
            if (!launched) {
              if (isBridging(record.nodeId)) deactivateBridge(record.nodeId);
              recordAuditLog({
                ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE",
                action: "auto_failover_skipped", level: "warn", actor: "hub_auto_failover",
                message: "Auto-failover skipped (" + (foErr && foErr.message ? foErr.message : "no standby") + ") and GitHub emergency backup is disabled or not connected"
              });
            }
          } catch (ghErr) {
            if (isBridging(record.nodeId)) deactivateBridge(record.nodeId);
            recordAuditLog({
              ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE",
              action: "github_backup_failed", level: "error", actor: "hub_emergency_backup",
              message: "Emergency GitHub backup launch failed: " + (ghErr && ghErr.message ? ghErr.message : "unknown error")
            });
          }
        } else if (isBridging(record.nodeId)) {
          deactivateBridge(record.nodeId);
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
    const docF = await Node.findOne({ nodeId: record.nodeId, ownerId: record.ownerId }).select("failover").lean().catch(() => null);
    const fCfg = mergeFailoverConfig(docF && docF.failover);
    const curEp = fCfg.epoch;
    setAuthoritativeNodeEpoch(record.nodeId, curEp, true);
    sendToNode(record.nodeId, record.ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: curEp, fenced: true }, 3000).catch(() => {});
    await Node.updateOne({ nodeId: record.nodeId }, { $set: { "failover.failbackPending": true, "failover.writeFenced": true } }).catch(() => {});
    if (fCfg.autoFailbackAfterSoak !== false && primaryHubLease.isValid()) {
      startFailbackSoakTest(record.nodeId, record.ownerId, route.targetNodeId, fCfg);
      broadcastToOwner(record.ownerId, "failover_event", {
        mode: "failback_ready",
        logicalNodeId: record.nodeId,
        activeTargetNodeId: route.targetNodeId,
        soakDurationSec: fCfg.failbackSoakSec,
        message: "Primary node is back online (fenced). Starting " + Math.round(fCfg.failbackSoakSec / 60) + "-min SET/GET/DEL stability soak test before auto-failback."
      });
    } else {
      broadcastToOwner(record.ownerId, "failover_event", {
        mode: "failback_ready",
        logicalNodeId: record.nodeId,
        activeTargetNodeId: route.targetNodeId,
        message: "Primary node is back online (fenced). Click Safe Failback to sync fresh keys back without split-brain."
      });
    }
    return;
  }
  // If node reconnected before failover timer expired while bridge was buffering, flush directly back!
  if (isBridging(record.nodeId)) {
    flushBridgeToTargetNode(record.nodeId, record.nodeId, record.ownerId).catch(() => deactivateBridge(record.nodeId));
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

  const allActive = await Node.find({ revoked: false }).select("nodeId ownerId failover").lean().catch(() => []);
  for (const n of allActive) {
    const fc = mergeFailoverConfig(n.failover);
    setAuthoritativeNodeEpoch(n.nodeId, fc.epoch, fc.writeFenced || Boolean(fc.activeTargetNodeId));
    if (fc.activeTargetNodeId) {
      setNodeFailoverRoute(n.nodeId, fc.activeTargetNodeId, n.ownerId, fc.lastFailoverReason || "restored_route");
    }
  }

  if (!snapshotSchedulerTimer) {
    snapshotSchedulerTimer = setInterval(async () => {
      if (!primaryHubLease.isValid()) return;
      const docsToMirror = await Node.find({ revoked: false, isEphemeralSlot: { $ne: true } }).lean().catch(() => []);
      for (const doc of docsToMirror) {
        try {
          const effId = resolveEffectiveNodeId(doc.nodeId, doc.ownerId);
          if (!activeNodes.has(effId)) continue;
          const fCfg = mergeFailoverConfig(doc.failover);
          if (!fCfg.enabled && doc.runtimeType !== "render" && doc.runtimeType !== "github") continue;
          const intervalMin = doc.runtimeType === "github" ? Math.max(10, fCfg.snapshotIntervalMin) : Math.max(5, fCfg.snapshotIntervalMin);
          const lastOkAt = fCfg.lastSnapshotAt ? new Date(fCfg.lastSnapshotAt).getTime() : 0;
          const dbAttemptAt = doc.failover && doc.failover.lastSnapshotAttemptAt ? new Date(doc.failover.lastSnapshotAttemptAt).getTime() : 0;
          const memAttemptAt = lastSnapshotAttemptByNode.get(doc.nodeId) || 0;
          const lastAttemptAt = Math.max(lastOkAt, dbAttemptAt, memAttemptAt);
          if (Date.now() - lastAttemptAt >= intervalMin * 60 * 1000) {
            lastSnapshotAttemptByNode.set(doc.nodeId, Date.now());
            await captureNodeSnapshot(doc.nodeId, doc.ownerId, { sourceNodeId: effId, silent: true }).catch(() => {});
          }
        } catch {}
      }
    }, 60 * 1000);
    if (typeof snapshotSchedulerTimer.unref === "function") snapshotSchedulerTimer.unref();
  }
}

function stopFailoverEngine() {
  if (snapshotSchedulerTimer) { clearInterval(snapshotSchedulerTimer); snapshotSchedulerTimer = null; }
  for (const [, t] of offlineFailoverTimers.entries()) clearTimeout(t);
  offlineFailoverTimers.clear();
  for (const [, st] of failbackSoakMap.entries()) clearInterval(st.timer);
  failbackSoakMap.clear();
}

async function streamDirectNodeToNodeCopy(sourceNodeId, targetNodeId, ownerId, opts) {
  const o = opts || {};
  const cleanTargetDb = Boolean(o.cleanTargetDb);
  const liveSrc = activeNodes.get(sourceNodeId);
  const liveTgt = activeNodes.get(targetNodeId);
  if (!liveSrc || !liveSrc.ws || liveSrc.ws.readyState !== 1) {
    throw Object.assign(new Error("Direct copy source node is offline"), { statusCode: 503 });
  }
  if (!liveTgt || !liveTgt.ws || liveTgt.ws.readyState !== 1) {
    throw Object.assign(new Error("Direct copy target node is offline"), { statusCode: 503 });
  }

  const overview = await sendToNode(sourceNodeId, ownerId, { type: "admin_op", _directNode: true, op: "overview", payload: {} }, 8000).catch(() => null);
  const dbSet = new Set([0]);
  if (overview && Array.isArray(overview.dbs)) {
    for (const d of overview.dbs) {
      if (d && Number.isInteger(Number(d.db)) && Number(d.db) >= 0 && Number(d.db) < 32 && Number(d.keys || 0) > 0) {
        dbSet.add(Number(d.db));
      }
    }
  }
  if (o.dbMeta && typeof o.dbMeta === "object") {
    for (const k of Object.keys(o.dbMeta)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < 32) dbSet.add(idx);
    }
  }

  const dbList = Array.from(dbSet).sort((a, b) => a - b);
  const coveredDbSet = new Set(dbList);
  let dbsRestored = 0, keysRestored = 0, failedKeys = 0;

  for (const dbIdx of dbList) {
    let cursor = "0";
    const seenKeys = new Set();
    let importedInDb = 0;
    let firstChunkForDb = true;
    for (let page = 0; page < 250; page++) {
      const exp = await sendToNode(sourceNodeId, ownerId, {
        type: "admin_op",
        _directNode: true,
        op: "db_export",
        payload: { db: dbIdx, cursor, maxKeys: 400, maxKeyBytes: 524288, maxTotalBytes: 1536 * 1024 }
      }, 25000);
      const rawRecs = Array.isArray(exp && exp.records) ? exp.records : [];
      const deduped = rawRecs.filter((r) => {
        if (!r || !r.key || seenKeys.has(r.key)) return false;
        seenKeys.add(r.key);
        return true;
      });
      if (deduped.length > 0 || (cleanTargetDb && firstChunkForDb)) {
        const imp = await sendToNode(targetNodeId, ownerId, {
          type: "admin_op",
          _directNode: true,
          epoch: o.epoch,
          allowWhenFenced: Boolean(o.allowWhenFenced),
          op: "db_import",
          payload: { db: dbIdx, records: deduped, flushBeforeImport: Boolean(cleanTargetDb && firstChunkForDb) }
        }, 30000);
        importedInDb += Number((imp && imp.imported) || 0);
        failedKeys += Number((imp && imp.failedCount) || 0);
        firstChunkForDb = false;
      }
      cursor = String((exp && exp.nextCursor) || "0");
      if (!exp || !exp.hasMore || cursor === "0") break;
    }
    keysRestored += importedInDb;
    dbsRestored++;
  }

  if (cleanTargetDb && Array.isArray(o.reconcileDbScope)) {
    for (const scopeDb of o.reconcileDbScope) {
      if (coveredDbSet.has(scopeDb)) continue;
      await sendToNode(targetNodeId, ownerId, {
        type: "admin_op",
        _directNode: true,
        epoch: o.epoch,
        allowWhenFenced: Boolean(o.allowWhenFenced),
        op: "db_import",
        payload: { db: scopeDb, records: [], flushBeforeImport: true }
      }, 15000).catch(() => {});
    }
  }

  return {
    ok: failedKeys === 0,
    directRamCopy: true,
    snapshotState: "direct_ram_handover",
    dbsRestored,
    keysRestored,
    failedKeys,
    restoredDbMeta: {},
    snapshotCount: dbsRestored
  };
}

async function wipeNodeAllDbs(physicalNodeId, ownerId, opts) {
  const o = opts || {};
  const live = activeNodes.get(physicalNodeId);
  if (!live || !live.ws || live.ws.readyState !== 1) return { wipedDbs: 0, skipped: true };
  const overview = await sendToNode(physicalNodeId, ownerId, { type: "admin_op", _directNode: true, op: "overview", payload: {} }, 8000).catch(() => null);
  const dbSet = new Set([0]);
  if (overview && Array.isArray(overview.dbs)) {
    for (const d of overview.dbs) {
      if (d && Number.isInteger(Number(d.db)) && Number(d.db) >= 0 && Number(d.db) < 32 && Number(d.keys || 0) > 0) dbSet.add(Number(d.db));
    }
  }
  if (o.dbMeta && typeof o.dbMeta === "object") {
    for (const k of Object.keys(o.dbMeta)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && idx >= 0 && idx < 32) dbSet.add(idx);
    }
  }
  let wipedDbs = 0;
  for (const dbIdx of Array.from(dbSet).sort((a, b) => a - b)) {
    await sendToNode(physicalNodeId, ownerId, {
      type: "admin_op", _directNode: true, allowWhenFenced: true, op: "db_import",
      payload: { db: dbIdx, records: [], flushBeforeImport: true }
    }, 15000).catch(() => {});
    wipedDbs++;
  }
  return { wipedDbs, skipped: false };
}

module.exports = {
  mergeFailoverConfig,
  acquireDistributedLock,
  renewDistributedLock,
  releaseDistributedLock,
  inspectStandbyCandidates,
  selectBestStandbyNode,
  captureNodeSnapshot,
  restoreSnapshotToTarget,
  streamDirectNodeToNodeCopy,
  wipeNodeAllDbs,
  getFailbackSoakState,
  cancelFailbackSoak,
  migrateOrFailoverNode,
  failbackNode,
  initFailoverEngine,
  stopFailoverEngine,
  registerEmergencyBackupHandler,
  registerGithubRunnerOfflineHandler,
  registerFailbackCompleteHandler
};


