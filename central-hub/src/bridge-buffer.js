"use strict";

const zlib = require("zlib");
const mongoose = require("mongoose");
const { performance } = require("perf_hooks");
const { decryptSecret, assertSafeMongoUri, randomHex } = require("./utils/crypto");
const { Node, NodeSnapshot, NodeSnapshotChunk, BridgeState, BridgeOpLog, BridgeDeadLetter, BridgeAppliedOp, DistributedLock } = require("./models");
const { sendToNode } = require("./relay");
const runtimeConfig = require("./runtime-config");

const MAX_BRIDGE_KEYS = Number(process.env.MAX_BRIDGE_KEYS || 10000);
const MAX_BRIDGE_OPS = Number(process.env.MAX_BRIDGE_OPS || 20000);
const MAX_BRIDGE_BYTES = Number(process.env.MAX_BRIDGE_BYTES || 25 * 1024 * 1024);
const MAX_BRIDGE_QUEUE_AGE_MS = Number(process.env.MAX_BRIDGE_QUEUE_AGE_MS || 15 * 60 * 1000);
const MAX_REPLAY_ATTEMPTS = 3;
const BRIDGE_MARKER_TTL_SEC = Number(process.env.BRIDGE_MARKER_TTL_SEC || 7 * 86400);
const BRIDGE_CONN_IDLE_MS = 10 * 60 * 1000;
// Commands whose blind re-replay after the dedup marker expires could apply
// the mutation twice (or lose/duplicate data). Anything not listed here is
// assumed replay-safe (absolute writes like SET/HSET, deletes, expiry sets).
const NON_IDEMPOTENT_BRIDGE_CMDS = new Set([
  "INCR", "INCRBY", "DECR", "DECRBY", "INCRBYFLOAT",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LINSERT", "LMOVE", "RPOPLPUSH",
  "APPEND", "SETRANGE", "SETBIT", "BITOP",
  "HINCRBY", "HINCRBYFLOAT", "ZINCRBY",
  "SETNX", "GETDEL", "GETEX",
  "SMOVE", "SPOP", "XADD", "PFADD"
]);
// Readonly bridge tokens may run ONLY these known read commands (every one
// has a handler in executeBridgeSingleCmd). Unknown commands and every
// write command are blocked by default -- fail closed, never a denylist.
const READONLY_BRIDGE_CMDS = new Set([
  "PING", "ECHO",
  "GET", "MGET", "EXISTS", "TTL", "PTTL", "TYPE",
  "HGET", "HGETALL", "HLEN",
  "LRANGE", "LLEN", "LINDEX",
  "SMEMBERS", "SISMEMBER", "SCARD"
]);

const BridgeKvSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  db: { type: Number, required: true },
  key: { type: String, required: true },
  seq: { type: Number, default: 0, index: true },
  type: { type: String, default: "string" },
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  deleted: { type: Boolean, default: false },
  expiresAt: { type: Date, default: null },
  updatedAt: { type: Date, default: Date.now }
});
BridgeKvSchema.index({ ownerId: 1, logicalNodeId: 1, db: 1, key: 1 }, { unique: true });
BridgeKvSchema.index(
  { expiresAt: 1 },
  { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: "date" } } }
);

const userBridgeConns = new Map();
const activeBridges = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [lid, ctx] of activeBridges.entries()) {
    if (!ctx || ctx.flushingBarrier) continue;
    const ageMs = now - (ctx.startedAtMs || now);
    if (!ctx.durable && ageMs > MAX_BRIDGE_QUEUE_AGE_MS && (ctx.pendingCount || 0) === 0) {
      activeBridges.delete(lid);
      if (hasPrimaryMongo()) {
        BridgeState.updateMany(
          { logicalNodeId: lid, status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } },
          { $set: { status: "aborted", lastError: "Auto-expired stale empty memory bridge", updatedAt: new Date() } }
        ).catch(() => {});
      }
    }
  }
  for (const [oId, entry] of userBridgeConns.entries()) {
    const inUse = Array.from(activeBridges.values()).some((b) => b.ownerId === oId && b.Model);
    if (!inUse && now - entry.lastUsedAt > BRIDGE_CONN_IDLE_MS) {
      userBridgeConns.delete(oId);
      try { entry.conn.close().catch(() => {}); } catch {}
    }
  }
}, 60000).unref();

function isExpired(doc) {
  return Boolean(doc && doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now());
}

function hasPrimaryMongo() {
  return Boolean(BridgeState.db && BridgeState.db.readyState === 1);
}

async function withKeyLock(ctx, lockKey, fn) {
  const prev = ctx.keyLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((res) => { release = res; });
  const tail = prev.then(() => next);
  ctx.keyLocks.set(lockKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (ctx.keyLocks.get(lockKey) === tail) ctx.keyLocks.delete(lockKey);
  }
}

async function getBridgeModelForUser(ownerId, encryptedUri) {
  const plainUri = decryptSecret(encryptedUri, "mongo-uri");
  if (!plainUri) throw Object.assign(new Error("Invalid or missing Bridge MongoDB URI"), { statusCode: 400 });
  await assertSafeMongoUri(plainUri);

  const key = String(ownerId);
  const existing = userBridgeConns.get(key);
  if (existing && existing.plainUri === plainUri && existing.conn.readyState === 1) {
    existing.lastUsedAt = Date.now();
    return existing.Model;
  }
  if (existing) {
    try { await existing.conn.close(); } catch {}
    userBridgeConns.delete(key);
  }
  const conn = await mongoose.createConnection(plainUri, {
    serverSelectionTimeoutMS: 8000,
    maxPoolSize: 5
  }).asPromise();
  const Model = conn.models.RedRelayBridgeKv || conn.model("RedRelayBridgeKv", BridgeKvSchema, "redrelay_bridge_kv");
  userBridgeConns.set(key, { plainUri, conn, Model, lastUsedAt: Date.now() });
  return Model;
}

async function testBridgeConnection(rawUri, lookupFn, srvLookupFn) {
  const uri = await assertSafeMongoUri(rawUri, lookupFn, srvLookupFn);
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 6000, maxPoolSize: 2 }).asPromise();
  try {
    await conn.db.admin().ping();
    return { ok: true, dbName: conn.name || "default" };
  } finally {
    await conn.close().catch(() => {});
  }
}

function isBridging(logicalNodeId) {
  return activeBridges.has(logicalNodeId);
}

function assertDbUpdateMatched(res, label) {
  if (!res || typeof res !== "object") {
    throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: missing MongoDB update response for " + label), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
  }
  if (res.acknowledged === false) {
    throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: unacknowledged MongoDB write for " + label), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
  }
  const hasCountField =
    res.matchedCount !== undefined ||
    res.modifiedCount !== undefined ||
    res.upsertedId !== undefined ||
    res.upsertedCount !== undefined;
  if (!hasCountField) {
    throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: missing match/ack fields in MongoDB update response for " + label), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
  }
  const matched = res.matchedCount !== undefined ? Number(res.matchedCount) : (res.modifiedCount !== undefined ? Number(res.modifiedCount) : 0);
  if (matched < 1 && !res.upsertedId && Number(res.upsertedCount || 0) < 1) {
    throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: zero documents matched for " + label), { statusCode: 409, code: "BRIDGE_CHECKPOINT_FAILED" });
  }
}

async function acquireBridgeFlushLock(logicalNodeId, ownerId) {
  if (!DistributedLock || !DistributedLock.db || DistributedLock.db.readyState !== 1) return "local_" + randomHex(4);
  const lockKey = "bridge_flush:" + logicalNodeId;
  const holderId = "bf_" + process.pid + "_" + randomHex(6);
  const now = new Date();
  const expiresAt = new Date(Date.now() + 60000);
  await DistributedLock.deleteMany({ lockKey, expiresAt: { $lte: now } }).catch(() => {});
  try {
    await DistributedLock.create({ lockKey, ownerId: String(ownerId || ""), holderId, reason: "bridge_flush", expiresAt });
    return holderId;
  } catch (err) {
    if (err && err.code === 11000) {
      throw Object.assign(new Error("BRIDGE_FLUSH_LOCKED: another Hub instance is concurrently flushing bridge for " + logicalNodeId), { statusCode: 409, code: "BRIDGE_FLUSH_LOCKED" });
    }
    throw err;
  }
}

async function releaseBridgeFlushLock(logicalNodeId, holderId) {
  if (!holderId || !DistributedLock || !DistributedLock.db || DistributedLock.db.readyState !== 1) return;
  await DistributedLock.deleteOne({ lockKey: "bridge_flush:" + logicalNodeId, holderId }).catch(() => {});
}

function hasDegradedBridges() {
  for (const b of activeBridges.values()) {
    if (b && b.storageDegraded) return true;
  }
  return false;
}

function getBridgeStatus(logicalNodeId) {
  const b = activeBridges.get(logicalNodeId);
  return b
    ? {
        active: true, status: b.status || "active", startedAt: b.startedAt, reason: b.reason,
        opsServed: b.opsServed, mode: b.mode, durable: b.durable, storageDegraded: Boolean(b.storageDegraded),
        seq: b.seq, flushedSeq: b.flushedSeq,
        pendingOps: b.memJournal ? b.memJournal.length : b.pendingCount, pendingBytes: b.pendingBytes,
        dlqCount: b.dlqCount || 0
      }
    : { active: false };
}

async function persistBridgeState(ctx, logicalNodeId, patch) {
  if (!ctx.durable || !hasPrimaryMongo()) return;
  await BridgeState.findOneAndUpdate(
    { ownerId: ctx.ownerId, logicalNodeId },
    { $set: { ...patch, updatedAt: new Date() } },
    { upsert: true }
  );
}

async function abortBridgeOp(ctx, logicalNodeId, opDoc, reason) {
  if (!opDoc) return;
  const encodedBytes = Number(opDoc.payloadBytes || 0);
  if (ctx.durable) {
    if (!hasPrimaryMongo()) {
      ctx.storageDegraded = true;
      return;
    }
    try {
      const res = await BridgeOpLog.updateOne(
        { ownerId: ctx.ownerId, logicalNodeId, opId: opDoc.opId, state: "pending" },
        { $set: { state: "aborted", lastError: String(reason || "store_write_failed").slice(0, 240) } }
      );
      if (!res || Number(res.matchedCount || 0) !== 1) {
        ctx.storageDegraded = true;
      } else {
        await BridgeState.updateOne(
          { ownerId: ctx.ownerId, logicalNodeId },
          { $inc: { pendingCount: -1, pendingBytes: -encodedBytes }, $set: { updatedAt: new Date() } }
        ).catch(() => {});
      }
    } catch {
      ctx.storageDegraded = true;
    }
  } else if (opDoc) {
    opDoc.state = "aborted";
    opDoc.lastError = String(reason || "store_write_failed").slice(0, 240);
  }
  ctx.pendingCount = Math.max(0, (ctx.pendingCount || 0) - 1);
  ctx.pendingBytes = Math.max(0, (ctx.pendingBytes || 0) - encodedBytes);
}

async function appendBridgeOp(ctx, logicalNodeId, db, cmdArr, key, expiresAt) {
  const cu = String(cmdArr[0] || "").toUpperCase();
  const encodedBytes = Buffer.byteLength(JSON.stringify(cmdArr), "utf8");

  return withKeyLock(ctx, "__bridge_admission__", async () => {
    if (ctx.storageDegraded) {
      throw Object.assign(new Error("BRIDGE_STORAGE_DEGRADED: reconciliation required before accepting new writes"), { statusCode: 503, code: "BRIDGE_STORAGE_DEGRADED" });
    }
    const maxOps = Number(runtimeConfig.get("maxBridgeOps")) || MAX_BRIDGE_OPS;
    const maxBytes = Number(runtimeConfig.get("maxBridgeBytes")) || MAX_BRIDGE_BYTES;
    const maxAgeMs = Number(runtimeConfig.get("maxBridgeQueueAgeMs")) || MAX_BRIDGE_QUEUE_AGE_MS;
    if ((ctx.pendingCount || 0) + 1 > maxOps) {
      throw Object.assign(new Error("Bridge operation queue full (" + maxOps + " ops)"), { statusCode: 429 });
    }
    if ((ctx.pendingBytes || 0) + encodedBytes > maxBytes) {
      throw Object.assign(new Error("Bridge byte quota exceeded (" + maxBytes + " B)"), { statusCode: 429 });
    }
    const oldestMs = ctx.startedAtMs || Date.now();
    if (Date.now() - oldestMs > maxAgeMs && (ctx.pendingCount || 0) > 0) {
      throw Object.assign(new Error("Bridge queue exceeded max age — waiting for healthy target node"), { statusCode: 503 });
    }
    if (ctx.durable && !hasPrimaryMongo()) {
      throw Object.assign(new Error("BRIDGE_STORAGE_UNAVAILABLE: persistent bridge journal database is disconnected; refusing non-durable write"), { statusCode: 503, code: "BRIDGE_STORAGE_UNAVAILABLE" });
    }

    // Reserve synchronously inside admission lock before first await
    ctx.pendingCount = (ctx.pendingCount || 0) + 1;
    ctx.pendingBytes = (ctx.pendingBytes || 0) + encodedBytes;

    const makeOpDoc = (seqNum) => ({
      opId: "bop_" + logicalNodeId + "_" + seqNum + "_" + randomHex(6),
      ownerId: ctx.ownerId,
      logicalNodeId,
      seq: seqNum,
      db,
      key: String(key || ""),
      opType: cu,
      cmd: cmdArr.map((x) => (typeof x === "number" ? x : String(x))),
      payloadBytes: encodedBytes,
      expiresAt: expiresAt || null,
      state: "pending",
      replayedAt: null,
      attempts: 0,
      lastError: ""
    });

    try {
      let opDoc = null;
      if (ctx.durable) {
        let txCommitted = false;
        let session = null;
        if (typeof BridgeState.db.startSession === "function") {
          try {
            session = await BridgeState.db.startSession();
            await session.withTransaction(async () => {
              const st = await BridgeState.findOneAndUpdate(
                { ownerId: ctx.ownerId, logicalNodeId },
                { $inc: { nextSeq: 1, pendingCount: 1, pendingBytes: encodedBytes }, $set: { updatedAt: new Date() } },
                { upsert: true, returnDocument: "after", session }
              );
              opDoc = makeOpDoc(st.nextSeq);
              await BridgeOpLog.create([opDoc], { session });
              ctx.seq = Math.max(ctx.seq || 0, st.nextSeq);
            });
            txCommitted = true;
          } catch (txErr) {
            if (!/Transaction numbers are only allowed|replica set|not supported/i.test(String(txErr && txErr.message || ""))) {
              throw txErr;
            }
          } finally {
            if (session) await session.endSession().catch(() => {});
          }
        }

        if (!txCommitted) {
          const st = await BridgeState.findOneAndUpdate(
            { ownerId: ctx.ownerId, logicalNodeId },
            { $inc: { nextSeq: 1, pendingCount: 1, pendingBytes: encodedBytes }, $set: { updatedAt: new Date() } },
            { upsert: true, returnDocument: "after" }
          );
          const allocatedSeq = st.nextSeq;
          opDoc = makeOpDoc(allocatedSeq);
          try {
            await BridgeOpLog.create(opDoc);
            ctx.seq = Math.max(ctx.seq || 0, allocatedSeq);
          } catch (insErr) {
            const rolled = await BridgeState.updateOne(
              { ownerId: ctx.ownerId, logicalNodeId, nextSeq: allocatedSeq },
              { $inc: { nextSeq: -1, pendingCount: -1, pendingBytes: -encodedBytes } }
            ).catch(() => null);
            if (!rolled || Number(rolled.modifiedCount || 0) !== 1) {
              await BridgeOpLog.create({
                opId: "bop_aborted_" + logicalNodeId + "_" + allocatedSeq + "_" + randomHex(4),
                ownerId: ctx.ownerId, logicalNodeId, seq: allocatedSeq, db: 0, key: "",
                opType: "NOOP", cmd: [], payloadBytes: 0, state: "aborted", lastError: insErr.message
              }).catch(() => {});
            }
            throw Object.assign(new Error("BRIDGE_OPLOG_PERSIST_FAILED: " + insErr.message), { statusCode: 503, code: "BRIDGE_OPLOG_PERSIST_FAILED" });
          }
        }
      } else {
        const nextSeq = ++ctx.seq;
        opDoc = makeOpDoc(nextSeq);
        if (ctx.memJournal) ctx.memJournal.push(opDoc);
      }

      return opDoc;
    } catch (err) {
      ctx.pendingCount = Math.max(0, (ctx.pendingCount || 0) - 1);
      ctx.pendingBytes = Math.max(0, (ctx.pendingBytes || 0) - encodedBytes);
      throw err;
    }
  });
}

async function activateBridge({ logicalNodeId, ownerId, encryptedUri, policy, reason, seedFromSnapshot }) {
  const oId = String(ownerId);
  const effectivePolicy = policy || (encryptedUri ? "persistent_mongodb" : "memory_only");
  if (effectivePolicy === "disabled") {
    return { active: false, mode: "disabled", durable: false };
  }

  let Model = null;
  let mode = "memory_only";
  let durable = false;

  if (effectivePolicy === "persistent_mongodb") {
    if (!encryptedUri) {
      throw Object.assign(new Error("Persistent MongoDB bridge enabled but no Bridge MongoDB URI is configured"), { statusCode: 503 });
    }
    Model = await getBridgeModelForUser(oId, encryptedUri);
    mode = "separate_mongodb";
    durable = true;
  }

  const memStore = Model ? null : new Map();
  const existingState = (durable && hasPrimaryMongo())
    ? await BridgeState.findOne({ ownerId: oId, logicalNodeId }).lean().catch(() => null)
    : null;
  const startSeq = existingState ? Number(existingState.nextSeq || 0) : 0;
  const flushedSeq = existingState ? Number(existingState.flushedSeq || 0) : 0;

  const ctx = {
    ownerId: oId,
    Model,
    memStore,
    memJournal: durable ? null : [],
    mode,
    policy: effectivePolicy,
    durable,
    status: "active",
    seq: startSeq,
    flushedSeq,
    pendingCount: existingState ? Number(existingState.pendingCount || 0) : 0,
    pendingBytes: existingState ? Number(existingState.pendingBytes || 0) : 0,
    dlqCount: 0,
    keyLocks: new Map(),
    flushingBarrier: null,
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    reason: reason || "changeover",
    storageDegraded: false,
    opsServed: 0
  };

  await persistBridgeState(ctx, logicalNodeId, {
    mode, policy: effectivePolicy, durable, status: "active",
    nextSeq: startSeq, flushedSeq, reason: ctx.reason, hubHolderId: "pid_" + process.pid
  });

  if (seedFromSnapshot !== false) {
    // v6.1: Support both gzipped NodeSnapshotChunk and legacy inline encryptedRecords
    const decodeSnap = (enc) => {
      const raw = decryptSecret(enc, "snapshot-records");
      if (!raw) return null;
      if (raw.startsWith("gz:")) {
        try { return zlib.gunzipSync(Buffer.from(raw.slice(3), "base64")).toString("utf8"); } catch { return null; }
      }
      return raw;
    };
    const snaps = await NodeSnapshot.find({ logicalNodeId, ownerId }).lean().catch(() => []);
    for (const sn of snaps) {
      let encList = [];
      if (sn.encryptedRecords) {
        encList = [sn.encryptedRecords];
      } else if (sn.generationId && typeof NodeSnapshotChunk.find === "function") {
        const chs = await NodeSnapshotChunk.find({ logicalNodeId, ownerId, generationId: sn.generationId, dbIndex: sn.dbIndex }).sort({ chunkIndex: 1 }).lean().catch(() => []);
        encList = chs.map((c) => c.encryptedRecords).filter(Boolean);
      }
      for (const encItem of encList) {
        const plain = decodeSnap(encItem);
        if (!plain) continue;
        let recs = [];
        try { recs = JSON.parse(plain); } catch { continue; }
        for (const r of recs) {
          const expAt = r.pttl && Number(r.pttl) > 0
            ? new Date(Date.now() + Number(r.pttl))
            : (r.ttl && Number(r.ttl) > 0 ? new Date(Date.now() + Number(r.ttl) * 1000) : null);
          await putBridgeKey(ctx, logicalNodeId, sn.dbIndex, r.key, {
            type: r.type || "string",
            value: r.value,
            deleted: false,
            expiresAt: expAt
          });
        }
      }
    }
  }

  // v5.6: Publish ctx ONLY after persistBridgeState & snapshot seeding succeed
  activeBridges.set(logicalNodeId, ctx);
  return getBridgeStatus(logicalNodeId);
}

async function rehydrateBridgesOnStartup(resolveBridgeUriFn, opts) {
  const o = opts || {};
  // v3.9 P1: Fail closed when primary MongoDB is unavailable during mandatory startup rehydration!
  if (!hasPrimaryMongo()) {
    if (o.allowWithoutMongo === true) return { rehydrated: 0, finalizedSwitching: 0 };
    throw Object.assign(
      new Error("BRIDGE_STORAGE_UNAVAILABLE: primary MongoDB is unavailable during mandatory bridge startup rehydration"),
      { statusCode: 503, code: "BRIDGE_STORAGE_UNAVAILABLE" }
    );
  }
  // Fail-closed: NEVER swallow BridgeState.find() DB errors into [] and report Hub ready!
  const states = await BridgeState.find({
    status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] }
  }).lean();

  let rehydrated = 0, finalizedSwitching = 0;
  for (const st of states) {
    if (st.status === "switching") {
      // Fail-closed: NEVER swallow BridgeOpLog recovery query errors!
      const unapplied = await BridgeOpLog.countDocuments({
        ownerId: st.ownerId, logicalNodeId: st.logicalNodeId, state: { $in: ["pending", "replaying", "failed"] }
      });
      if (unapplied === 0) {
        let routeVerifiedAndCommitted = false;
        try {
          if (st.targetNodeId) {
            if (Node.db && Node.db.readyState === 1) {
              const targetExists = await Node.findOne({ nodeId: st.targetNodeId, ownerId: st.ownerId, revoked: false }).select("_id").lean();
              if (!targetExists) throw new Error("Target node " + st.targetNodeId + " missing or revoked during switching recovery");
            }
            const updRes = await Node.updateOne(
              { nodeId: st.logicalNodeId, ownerId: st.ownerId },
              { $set: { "failover.activeTargetNodeId": st.targetNodeId } }
            );
            assertDbUpdateMatched(updRes, "Node:switching_recovery:" + st.logicalNodeId);
          }
          routeVerifiedAndCommitted = true;
        } catch (swErr) {
          console.warn("[BridgeBuffer] Switching recovery deferred (preserving OpLog):", swErr.message);
        }
        if (routeVerifiedAndCommitted) {
          await BridgeOpLog.deleteMany({
            ownerId: st.ownerId, logicalNodeId: st.logicalNodeId,
            seq: { $lte: Number(st.checkpointSeq || st.nextSeq || 0) },
            state: { $in: ["applied", "aborted"] }
          });
          const finStateRes = await BridgeState.updateOne(
            { _id: st._id },
            { $set: { status: "completed", pendingCount: 0, pendingBytes: 0, updatedAt: new Date() } }
          );
          assertDbUpdateMatched(finStateRes, "BridgeState:switching_completed:" + st.logicalNodeId);
          finalizedSwitching++;
          continue;
        }
      }
    }

    let Model = null;
    let storageDegraded = false;
    if (st.durable && (st.policy || "persistent_mongodb") === "persistent_mongodb") {
      if (typeof resolveBridgeUriFn === "function") {
        try {
          const encUri = await resolveBridgeUriFn(st.ownerId);
          if (encUri) Model = await getBridgeModelForUser(st.ownerId, encUri);
          else storageDegraded = true;
        } catch {
          storageDegraded = true;
        }
      } else {
        storageDegraded = true;
      }
    }
    const pendingOps = await BridgeOpLog.countDocuments({
      ownerId: st.ownerId, logicalNodeId: st.logicalNodeId, state: { $in: ["pending", "replaying", "failed"] }
    });

    const ctx = {
      ownerId: String(st.ownerId),
      Model,
      memStore: (st.durable || storageDegraded) ? null : new Map(),
      memJournal: st.durable ? null : [],
      mode: st.mode || "separate_mongodb",
      policy: st.policy || "persistent_mongodb",
      durable: Boolean(st.durable),
      storageDegraded,
      resolveBridgeUriFn: typeof resolveBridgeUriFn === "function" ? resolveBridgeUriFn : null,
      status: st.status,
      seq: Number(st.nextSeq || 0),
      flushedSeq: Number(st.flushedSeq || 0),
      pendingCount: pendingOps,
      pendingBytes: Number(st.pendingBytes || 0),
      dlqCount: 0,
      keyLocks: new Map(),
      flushingBarrier: null,
      flushingPromise: null,
      startedAt: st.startedAt ? new Date(st.startedAt).toISOString() : new Date().toISOString(),
      startedAtMs: st.startedAt ? new Date(st.startedAt).getTime() : Date.now(),
      reason: st.reason || "rehydrated_after_restart",
      opsServed: Number(st.opsServed || 0)
    };
    activeBridges.set(st.logicalNodeId, ctx);
    rehydrated++;
  }
  return { rehydrated, finalizedSwitching };
}

function sweepExpiredMemKeys(ctx, maxChecks = 256) {
  if (!ctx || !ctx.memStore) return 0;
  let removed = 0;
  let checked = 0;
  for (const [mk, entry] of ctx.memStore.entries()) {
    if (entry && (entry.deleted || isExpired(entry))) {
      ctx.memStore.delete(mk);
      removed++;
    }
    if (++checked >= maxChecks && ctx.memStore.size < MAX_BRIDGE_KEYS) break;
  }
  return removed;
}

async function getBridgeKey(ctx, logicalNodeId, db, key) {
  const k = String(key);
  if (ctx.Model) {
    const doc = await ctx.Model.findOne({ ownerId: ctx.ownerId, logicalNodeId, db, key: k }).lean();
    if (!doc || doc.deleted || isExpired(doc)) return null;
    return doc;
  }
  const mKey = db + ":" + k;
  const doc = ctx.memStore.get(mKey);
  if (!doc) return null;
  if (doc.deleted || isExpired(doc)) {
    ctx.memStore.delete(mKey);
    return null;
  }
  return doc;
}

async function putBridgeKey(ctx, logicalNodeId, db, key, patch) {
  const k = String(key);
  const nextSeq = ctx.seq;
  if (ctx.Model) {
    await ctx.Model.findOneAndUpdate(
      { ownerId: ctx.ownerId, logicalNodeId, db, key: k },
      { $set: { ownerId: ctx.ownerId, logicalNodeId, db, key: k, seq: nextSeq, ...patch, updatedAt: new Date() } },
      { upsert: true }
    );
    return nextSeq;
  }
  const mKey = db + ":" + k;
  if (!ctx.memStore.has(mKey) && ctx.memStore.size >= MAX_BRIDGE_KEYS) {
    sweepExpiredMemKeys(ctx, ctx.memStore.size);
    if (ctx.memStore.size >= MAX_BRIDGE_KEYS) {
      throw Object.assign(new Error("Bridge buffer capacity limit reached (" + MAX_BRIDGE_KEYS + " keys)"), { statusCode: 429 });
    }
  }
  ctx.memStore.set(mKey, { ownerId: ctx.ownerId, logicalNodeId, db, key: k, seq: nextSeq, ...patch, updatedAt: new Date() });
  return nextSeq;
}

async function commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, expiresAt, patch) {
  if (!ctx.Model && ctx.memStore) {
    const mKey = db + ":" + String(key);
    if (!ctx.memStore.has(mKey) && ctx.memStore.size >= MAX_BRIDGE_KEYS) {
      sweepExpiredMemKeys(ctx, ctx.memStore.size);
      if (ctx.memStore.size >= MAX_BRIDGE_KEYS) {
        throw Object.assign(new Error("Bridge buffer capacity limit reached (" + MAX_BRIDGE_KEYS + " keys)"), { statusCode: 429 });
      }
    }
  }
  const opDoc = await appendBridgeOp(ctx, logicalNodeId, db, cmdArr, key, expiresAt);
  try {
    await putBridgeKey(ctx, logicalNodeId, db, key, patch);
  } catch (storeErr) {
    await abortBridgeOp(ctx, logicalNodeId, opDoc, storeErr && storeErr.message ? storeErr.message : "putBridgeKey_failed");
    throw storeErr;
  }
  return opDoc;
}

function parsePositiveMs(rawVal, mult, label) {
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) {
    throw Object.assign(new Error("ERR invalid expire time in '" + label + "' command"), { statusCode: 400 });
  }
  return n * mult;
}

function assertKeyType(existing, expectedType) {
  if (existing && existing.type && existing.type !== expectedType) {
    throw Object.assign(new Error("WRONGTYPE Operation against a key holding the wrong kind of value"), { statusCode: 400 });
  }
}

async function executeBridgeSingleCmd(ctx, logicalNodeId, db, cmdArr, role) {
  const cu = String(cmdArr[0] || "").toUpperCase();
  const isReadOnly = role === "readonly";
  if (isReadOnly && !READONLY_BRIDGE_CMDS.has(cu)) {
    throw Object.assign(new Error("Command '" + cu + "' blocked for readonly token"), { statusCode: 403 });
  }
  const keyArgs = [];
  if (cu === "MSET") { for (let i = 1; i < cmdArr.length; i += 2) keyArgs.push(String(cmdArr[i] || "")); }
  else if (cu === "MGET" || cu === "DEL" || cu === "UNLINK" || cu === "EXISTS") { for (let i = 1; i < cmdArr.length; i++) keyArgs.push(String(cmdArr[i] || "")); }
  else if (cu !== "PING" && cu !== "ECHO" && cmdArr.length >= 2) { keyArgs.push(String(cmdArr[1] || "")); }
  for (const kArg of keyArgs) {
    if (kArg.startsWith("__rr_bop:") || kArg.startsWith("__rr_internal:")) {
      throw Object.assign(new Error("Key namespace '__rr_bop:' / '__rr_internal:' is reserved for RedRelay internal durability"), { statusCode: 403 });
    }
  }

  if (cu === "PING") return cmdArr[1] ? String(cmdArr[1]) : "PONG";
  if (cu === "ECHO") return String(cmdArr[1] || "");

  if (cu === "GET") {
    const doc = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(doc, "string");
    return doc ? String(doc.value ?? "") : null;
  }
  if (cu === "MGET") {
    const out = [];
    for (let i = 1; i < cmdArr.length; i++) {
      const doc = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[i]);
      out.push(doc && doc.type === "string" ? String(doc.value ?? "") : null);
    }
    return out;
  }
  if (cu === "SET" || cu === "SETEX" || cu === "PSETEX" || cu === "SETNX") {
    const key = String(cmdArr[1]);
    let val = "", expiresAt = null, nx = cu === "SETNX", xx = false;
    if (cu === "SETEX") { expiresAt = new Date(Date.now() + parsePositiveMs(cmdArr[2], 1000, "setex")); val = String(cmdArr[3] ?? ""); }
    else if (cu === "PSETEX") { expiresAt = new Date(Date.now() + parsePositiveMs(cmdArr[2], 1, "psetex")); val = String(cmdArr[3] ?? ""); }
    else {
      val = String(cmdArr[2] ?? "");
      for (let i = 3; i < cmdArr.length; i++) {
        const opt = String(cmdArr[i]).toUpperCase();
        if (opt === "EX" && cmdArr[i + 1] !== undefined) { expiresAt = new Date(Date.now() + parsePositiveMs(cmdArr[++i], 1000, "set")); }
        else if (opt === "PX" && cmdArr[i + 1] !== undefined) { expiresAt = new Date(Date.now() + parsePositiveMs(cmdArr[++i], 1, "set")); }
        else if (opt === "NX") nx = true;
        else if (opt === "XX") xx = true;
      }
    }
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      if (nx && existing) return cu === "SETNX" ? 0 : null;
      if (xx && !existing) return null;
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, expiresAt, { type: "string", value: val, deleted: false, expiresAt });
      return cu === "SETNX" ? 1 : "OK";
    });
  }
  if (cu === "MSET") {
    if (cmdArr.length < 3 || (cmdArr.length - 1) % 2 !== 0) {
      throw Object.assign(new Error("ERR wrong number of arguments for 'mset' command"), { statusCode: 400 });
    }
    for (let i = 1; i < cmdArr.length; i += 2) {
      const k = String(cmdArr[i]), v = String(cmdArr[i + 1] ?? "");
      await withKeyLock(ctx, db + ":" + k, async () => {
        await commitBridgeWrite(ctx, logicalNodeId, db, ["SET", k, v], k, null, { type: "string", value: v, deleted: false, expiresAt: null });
      });
    }
    return "OK";
  }
  if (cu === "DEL" || cu === "UNLINK") {
    let removed = 0;
    for (let i = 1; i < cmdArr.length; i++) {
      const k = String(cmdArr[i]);
      await withKeyLock(ctx, db + ":" + k, async () => {
        const existing = await getBridgeKey(ctx, logicalNodeId, db, k);
        if (existing) removed++;
        await commitBridgeWrite(ctx, logicalNodeId, db, [cu, k], k, null, { type: "string", value: null, deleted: true, expiresAt: null });
      });
    }
    return removed;
  }
  if (cu === "EXISTS") {
    let cnt = 0;
    for (let i = 1; i < cmdArr.length; i++) if (await getBridgeKey(ctx, logicalNodeId, db, cmdArr[i])) cnt++;
    return cnt;
  }
  if (cu === "INCR" || cu === "INCRBY" || cu === "DECR" || cu === "DECRBY") {
    const key = String(cmdArr[1]);
    const step = (cu === "INCRBY" || cu === "DECRBY") ? Number(cmdArr[2]) : 1;
    if (!Number.isInteger(step)) throw Object.assign(new Error("ERR value is not an integer or out of range"), { statusCode: 400 });
    const delta = (cu === "DECR" || cu === "DECRBY") ? -step : step;
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "string");
      const cur = existing ? Number(existing.value) : 0;
      if (!Number.isInteger(cur)) throw Object.assign(new Error("ERR value is not an integer or out of range"), { statusCode: 400 });
      const nextVal = cur + delta;
      const exp = existing ? existing.expiresAt : null;
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, exp, { type: "string", value: String(nextVal), deleted: false, expiresAt: exp });
      return nextVal;
    });
  }
  if (cu === "EXPIRE" || cu === "PEXPIRE") {
    const key = String(cmdArr[1]);
    const ms = parsePositiveMs(cmdArr[2], cu === "EXPIRE" ? 1000 : 1, cu.toLowerCase());
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      if (!existing) return 0;
      const expAt = new Date(Date.now() + ms);
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, expAt, { type: existing.type, value: existing.value, deleted: false, expiresAt: expAt });
      return 1;
    });
  }
  if (cu === "PERSIST") {
    const key = String(cmdArr[1]);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      if (!existing || !existing.expiresAt) return 0;
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, null, { type: existing.type, value: existing.value, deleted: false, expiresAt: null });
      return 1;
    });
  }
  if (cu === "TTL" || cu === "PTTL") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing) return -2;
    if (!existing.expiresAt) return -1;
    const remMs = Math.max(0, new Date(existing.expiresAt).getTime() - Date.now());
    return cu === "TTL" ? Math.ceil(remMs / 1000) : remMs;
  }
  if (cu === "TYPE") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    return existing ? existing.type : "none";
  }
  if (cu === "HSET" || cu === "HMSET") {
    const key = String(cmdArr[1]);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "hash");
      const obj = (existing && existing.value && typeof existing.value === "object") ? { ...existing.value } : {};
      let added = 0;
      for (let i = 2; i < cmdArr.length - 1; i += 2) {
        const f = String(cmdArr[i]);
        if (!Object.prototype.hasOwnProperty.call(obj, f)) added++;
        obj[f] = String(cmdArr[i + 1] ?? "");
      }
      await appendBridgeOp(ctx, logicalNodeId, db, cmdArr, key, existing ? existing.expiresAt : null);
      await putBridgeKey(ctx, logicalNodeId, db, key, { type: "hash", value: obj, deleted: false, expiresAt: existing ? existing.expiresAt : null });
      return cu === "HMSET" ? "OK" : added;
    });
  }
  if (cu === "HGET") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "hash");
    if (!existing || !existing.value) return null;
    const f = String(cmdArr[2]);
    return Object.prototype.hasOwnProperty.call(existing.value, f) ? existing.value[f] : null;
  }
  if (cu === "HGETALL") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "hash");
    return (existing && existing.value) ? { ...existing.value } : {};
  }
  if (cu === "HDEL") {
    const key = String(cmdArr[1]);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "hash");
      if (!existing || !existing.value) return 0;
      const obj = { ...existing.value };
      let rem = 0;
      for (let i = 2; i < cmdArr.length; i++) {
        const f = String(cmdArr[i]);
        if (Object.prototype.hasOwnProperty.call(obj, f)) { delete obj[f]; rem++; }
      }
      await appendBridgeOp(ctx, logicalNodeId, db, cmdArr, key, existing.expiresAt);
      if (Object.keys(obj).length === 0) {
        await putBridgeKey(ctx, logicalNodeId, db, key, { type: "hash", value: null, deleted: true, expiresAt: null });
      } else {
        await putBridgeKey(ctx, logicalNodeId, db, key, { type: "hash", value: obj, deleted: false, expiresAt: existing.expiresAt });
      }
      return rem;
    });
  }
  if (cu === "HLEN") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "hash");
    return (existing && existing.value) ? Object.keys(existing.value).length : 0;
  }
  if (cu === "LPUSH" || cu === "RPUSH") {
    const key = String(cmdArr[1]);
    const vals = cmdArr.slice(2).map((v) => String(v ?? ""));
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "list");
      const arr = (existing && Array.isArray(existing.value)) ? existing.value.slice() : [];
      if (cu === "LPUSH") { for (const v of vals) arr.unshift(v); }
      else { for (const v of vals) arr.push(v); }
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, existing ? existing.expiresAt : null, {
        type: "list", value: arr, deleted: false, expiresAt: existing ? existing.expiresAt : null
      });
      return arr.length;
    });
  }
  if (cu === "LPOP" || cu === "RPOP") {
    const key = String(cmdArr[1]);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "list");
      if (!existing || !Array.isArray(existing.value) || existing.value.length === 0) return null;
      const arr = existing.value.slice();
      const popped = cu === "LPOP" ? arr.shift() : arr.pop();
      const patch = arr.length === 0
        ? { type: "list", value: null, deleted: true, expiresAt: null }
        : { type: "list", value: arr, deleted: false, expiresAt: existing.expiresAt };
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, arr.length ? existing.expiresAt : null, patch);
      return popped;
    });
  }
  if (cu === "LRANGE") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "list");
    if (!existing || !Array.isArray(existing.value) || !existing.value.length) return [];
    const arr = existing.value, len = arr.length;
    let s = parseInt(String(cmdArr[2] ?? "0"), 10);
    let e = parseInt(String(cmdArr[3] ?? "-1"), 10);
    if (Number.isNaN(s) || Number.isNaN(e)) return [];
    if (s < 0) s = Math.max(0, len + s);
    if (e < 0) e = len + e;
    if (s >= len || e < s) return [];
    return arr.slice(s, Math.min(len, e + 1));
  }
  if (cu === "LTRIM") {
    const key = String(cmdArr[1]);
    const rawS = parseInt(String(cmdArr[2] ?? "0"), 10);
    const rawE = parseInt(String(cmdArr[3] ?? "-1"), 10);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "list");
      if (!existing || !Array.isArray(existing.value) || !existing.value.length) return "OK";
      const arr = existing.value, len = arr.length;
      let s = rawS < 0 ? Math.max(0, len + rawS) : rawS;
      let e = rawE < 0 ? len + rawE : rawE;
      const nextArr = (s >= len || e < s) ? [] : arr.slice(s, Math.min(len, e + 1));
      const patch = nextArr.length === 0
        ? { type: "list", value: null, deleted: true, expiresAt: null }
        : { type: "list", value: nextArr, deleted: false, expiresAt: existing.expiresAt };
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, nextArr.length ? existing.expiresAt : null, patch);
      return "OK";
    });
  }
  if (cu === "LLEN") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "list");
    return (existing && Array.isArray(existing.value)) ? existing.value.length : 0;
  }
  if (cu === "LINDEX") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "list");
    if (!existing || !Array.isArray(existing.value)) return null;
    let idx = parseInt(String(cmdArr[2] ?? "0"), 10);
    if (idx < 0) idx = existing.value.length + idx;
    return (idx >= 0 && idx < existing.value.length) ? existing.value[idx] : null;
  }
  if (cu === "SADD") {
    const key = String(cmdArr[1]);
    const members = cmdArr.slice(2).map((v) => String(v ?? ""));
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "set");
      const setObj = new Set(existing && Array.isArray(existing.value) ? existing.value : []);
      let added = 0;
      for (const m of members) { if (!setObj.has(m)) { setObj.add(m); added++; } }
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, existing ? existing.expiresAt : null, {
        type: "set", value: Array.from(setObj), deleted: false, expiresAt: existing ? existing.expiresAt : null
      });
      return added;
    });
  }
  if (cu === "SREM") {
    const key = String(cmdArr[1]);
    const members = cmdArr.slice(2).map((v) => String(v ?? ""));
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      assertKeyType(existing, "set");
      if (!existing || !Array.isArray(existing.value)) return 0;
      const setObj = new Set(existing.value);
      let rem = 0;
      for (const m of members) { if (setObj.delete(m)) rem++; }
      const arr = Array.from(setObj);
      const patch = arr.length === 0
        ? { type: "set", value: null, deleted: true, expiresAt: null }
        : { type: "set", value: arr, deleted: false, expiresAt: existing.expiresAt };
      await commitBridgeWrite(ctx, logicalNodeId, db, cmdArr, key, arr.length ? existing.expiresAt : null, patch);
      return rem;
    });
  }
  if (cu === "SMEMBERS") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "set");
    return (existing && Array.isArray(existing.value)) ? existing.value.slice() : [];
  }
  if (cu === "SISMEMBER") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "set");
    return (existing && Array.isArray(existing.value) && existing.value.includes(String(cmdArr[2] ?? ""))) ? 1 : 0;
  }
  if (cu === "SCARD") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    assertKeyType(existing, "set");
    return (existing && Array.isArray(existing.value)) ? existing.value.length : 0;
  }

  throw Object.assign(new Error("Command '" + cu + "' temporarily unavailable during runner changeover bridge"), { statusCode: 503 });
}

async function handleBridgeCommand(logicalNodeId, ownerId, messageObj) {
  let ctx = activeBridges.get(logicalNodeId);
  if (!ctx || String(ctx.ownerId) !== String(ownerId)) return null;

  if (ctx.storageDegraded && ctx.durable) {
    if (typeof ctx.resolveBridgeUriFn === "function") {
      try {
        const encUri = await ctx.resolveBridgeUriFn(ctx.ownerId);
        if (encUri) {
          ctx.Model = await getBridgeModelForUser(ctx.ownerId, encUri);
          ctx.storageDegraded = false;
        }
      } catch {}
    }
    if (ctx.storageDegraded || !ctx.Model) {
      throw Object.assign(new Error("BRIDGE_STORAGE_UNAVAILABLE: persistent bridge external MongoDB could not be rehydrated"), { statusCode: 503, code: "BRIDGE_STORAGE_UNAVAILABLE" });
    }
  }

  if (ctx.flushingBarrier) {
    await ctx.flushingBarrier.promise;
    ctx = activeBridges.get(logicalNodeId);
    if (!ctx || String(ctx.ownerId) !== String(ownerId)) return null;
  }

  const t0 = performance.now();
  const db = Number(messageObj.db || 0);

  if (messageObj.type === "redis_cmd" && Array.isArray(messageObj.cmd)) {
    const result = await executeBridgeSingleCmd(ctx, logicalNodeId, db, messageObj.cmd, messageObj.role);
    ctx.opsServed++;
    const ms = Number((performance.now() - t0).toFixed(2));
    return {
      result,
      bridged: true,
      bridgeMode: ctx.mode,
      durable: ctx.durable,
      correlationId: messageObj.correlationId || "",
      ms,
      timings: { redis_ms: ms, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
    };
  }

  if (messageObj.type === "redis_pipeline" && Array.isArray(messageObj.commands)) {
    if (messageObj.atomic) {
      throw Object.assign(new Error("Atomic MULTI/EXEC transactions are temporarily unavailable during runner changeover bridge"), { statusCode: 503 });
    }
    const results = [];
    let succeeded = 0, failed = 0;
    for (const c of messageObj.commands) {
      try {
        results.push(await executeBridgeSingleCmd(ctx, logicalNodeId, db, c, messageObj.role));
        succeeded++;
      } catch (e) {
        results.push({ ok: false, error: e.message });
        failed++;
      }
    }
    ctx.opsServed += messageObj.commands.length;
    const ms = Number((performance.now() - t0).toFixed(2));
    return {
      results, succeeded, failed, partialFailure: failed > 0 && succeeded > 0,
      bridged: true, bridgeMode: ctx.mode, durable: ctx.durable, correlationId: messageObj.correlationId || "", ms,
      timings: { redis_ms: ms, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
    };
  }

  return null;
}

async function replayJournalOps(ctx, ops, logicalNodeId, targetNodeId, ownerId, customSender, expectedEpoch, opts) {
  const o = opts || {};
  const sender = customSender || sendToNode;
  const markerTtlSec = Math.max(60, Number(o.markerTtlSec || BRIDGE_MARKER_TTL_SEC));
  const nowMs = typeof o.nowFn === "function" ? o.nowFn() : Date.now();
  let replayed = 0, duplicatesSkipped = 0;

  let prevSeq = ctx.flushedSeq || 0;
  for (const op of ops) {
    if (op.seq > prevSeq + 1) {
      throw Object.assign(
        new Error("BRIDGE_SEQUENCE_GAP: expected seq " + (prevSeq + 1) + " but found " + op.seq + " — refusing unsafe cutover"),
        { statusCode: 409, code: "BRIDGE_SEQUENCE_GAP" }
      );
    }
    prevSeq = op.seq;
  }

  for (const op of ops) {
    // Explicitly recorded aborted NOOP tombstones advance checkpoint safely without mutating Redis
    if (op.state === "aborted" && op.opType === "NOOP") {
      ctx.flushedSeq = Math.max(ctx.flushedSeq || 0, op.seq);
      continue;
    }

    if (ctx.durable) {
      if (!hasPrimaryMongo()) {
        throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: primary MongoDB disconnected before dedup check"), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
      }
      const alreadyDurable = await BridgeAppliedOp.findOne({ opId: op.opId, ownerId: ctx.ownerId }).lean();
      if (alreadyDurable) {
        duplicatesSkipped++;
        await BridgeOpLog.updateOne({ opId: op.opId, ownerId: ctx.ownerId }, { $set: { state: "applied" } });
        await BridgeState.updateOne(
          { ownerId: ctx.ownerId, logicalNodeId },
          { $set: { flushedSeq: op.seq, checkpointSeq: op.seq, updatedAt: new Date() } }
        );
        ctx.flushedSeq = Math.max(ctx.flushedSeq || 0, op.seq);
        continue;
      }
    }

    // 2. P0-3 Fail-closed check: if op was previously in-flight (`state: "replaying"`) and Redis dedup marker TTL has expired,
    // NEVER blindly replay a non-idempotent counter op (INCR/DECR) — route to Dead-Letter Queue & abort cutover!
    const replayedAtMs = op.replayedAt ? new Date(op.replayedAt).getTime() : null;
    const markerExpired = Boolean(op.state === "replaying" && replayedAtMs && (nowMs - replayedAtMs) >= markerTtlSec * 1000);
    if (markerExpired && NON_IDEMPOTENT_BRIDGE_CMDS.has(String(op.opType || "").toUpperCase())) {
      ctx.dlqCount = (ctx.dlqCount || 0) + 1;
      if (ctx.durable && hasPrimaryMongo()) {
        await BridgeOpLog.updateOne({ opId: op.opId, ownerId: ctx.ownerId }, { $set: { state: "dlq", lastError: "DEDUP_MARKER_EXPIRED_UNCERTAIN" } });
        await BridgeDeadLetter.create({
          opId: op.opId, ownerId: ctx.ownerId, logicalNodeId, seq: op.seq, db: op.db,
          key: op.key, cmd: op.cmd, reason: "DEDUP_MARKER_EXPIRED_UNCERTAIN", attempts: op.attempts || 1
        });
      } else {
        op.state = "dlq";
      }
      throw Object.assign(
        new Error("DEDUP_MARKER_EXPIRED_UNCERTAIN: refusing unsafe duplicate replay of non-idempotent " + op.opType + " opId=" + op.opId),
        { statusCode: 409, code: "DEDUP_MARKER_EXPIRED_UNCERTAIN", dlqOpId: op.opId }
      );
    }

    if (ctx.durable) {
      if (!hasPrimaryMongo()) {
        throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: primary MongoDB disconnected before marking op replaying"), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
      }
      const repRes = await BridgeOpLog.updateOne({ opId: op.opId, ownerId: ctx.ownerId }, { $set: { state: "replaying", replayedAt: new Date(nowMs) } });
      assertDbUpdateMatched(repRes, "BridgeOpLog:replaying:" + op.opId);
    } else {
      op.state = "replaying";
      op.replayedAt = new Date(nowMs);
    }

    let applied = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_REPLAY_ATTEMPTS; attempt++) {
      try {
        const res = await sender(targetNodeId, ownerId, {
          type: "admin_op",
          _directNode: true,
          epoch: expectedEpoch,
          allowWhenFenced: true,
          op: "bridge_replay_op",
          payload: {
            opId: op.opId,
            db: op.db,
            cmd: op.cmd,
            expiresAt: op.expiresAt || null,
            markerTtlSec
          }
        }, 15000);
        if (!res || res.applied !== true) {
          throw new Error("Target node did not confirm atomic opId application");
        }
        if (res.duplicateSkipped) duplicatesSkipped++;
        else replayed++;
        applied = true;

        if (ctx.durable) {
          try {
            await BridgeAppliedOp.updateOne(
              { opId: op.opId },
              {
                $setOnInsert: {
                  opId: op.opId, ownerId: ctx.ownerId, logicalNodeId, targetNodeId,
                  seq: op.seq, opType: op.opType, appliedAt: new Date(nowMs),
                  markerExpiresAt: new Date(nowMs + markerTtlSec * 1000)
                }
              },
              { upsert: true }
            );
            const appRes = await BridgeOpLog.updateOne({ opId: op.opId, ownerId: ctx.ownerId }, { $set: { state: "applied", attempts: attempt } });
            assertDbUpdateMatched(appRes, "BridgeOpLog:applied:" + op.opId);
            const stRes = await BridgeState.updateOne(
              { ownerId: ctx.ownerId, logicalNodeId },
              { $set: { flushedSeq: op.seq, checkpointSeq: op.seq, updatedAt: new Date() } }
            );
            assertDbUpdateMatched(stRes, "BridgeState:flushedSeq:" + logicalNodeId);
          } catch (chkErr) {
            throw Object.assign(new Error("BRIDGE_CHECKPOINT_FAILED: target applied opId=" + op.opId + " but durable checkpoint failed: " + chkErr.message), { statusCode: 503, code: "BRIDGE_CHECKPOINT_FAILED" });
          }
        } else {
          op.state = "applied";
        }
        ctx.flushedSeq = Math.max(ctx.flushedSeq || 0, op.seq);
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === "STALE_EPOCH" || err.code === "NON_IDEMPOTENT_REPLAY_UNSUPPORTED" || err.code === "CLUSTER_MULTIKEY_REPLAY_UNSUPPORTED" || err.code === "BRIDGE_CHECKPOINT_FAILED")) break;
      }
    }

    if (!applied) {
      ctx.dlqCount = (ctx.dlqCount || 0) + 1;
      if (ctx.durable && hasPrimaryMongo()) {
        await BridgeOpLog.updateOne({ opId: op.opId, ownerId: ctx.ownerId }, { $set: { state: "dlq", lastError: lastErr ? lastErr.message : "unknown" } });
        await BridgeDeadLetter.create({
          opId: op.opId, ownerId: ctx.ownerId, logicalNodeId, seq: op.seq, db: op.db,
          key: op.key, cmd: op.cmd, reason: lastErr ? lastErr.message : "replay_failed", attempts: MAX_REPLAY_ATTEMPTS
        });
      }
      throw Object.assign(
        new Error("Bridge replay failed for opId=" + op.opId + " seq=" + op.seq + ": " + (lastErr ? lastErr.message : "unknown")),
        { statusCode: 502, code: "BRIDGE_REPLAY_FAILED", dlqOpId: op.opId }
      );
    }
  }

  return { flushedKeys: replayed, duplicatesSkipped, deletedKeys: 0 };
}

async function flushBridgeToTargetNode(logicalNodeId, targetNodeId, ownerId, opts) {
  const o = opts || {};
  const ctx = activeBridges.get(logicalNodeId);
  if (!ctx || String(ctx.ownerId) !== String(ownerId)) return { flushedKeys: 0, deletedKeys: 0, duplicatesSkipped: 0 };
  if (ctx.flushingPromise) return ctx.flushingPromise;

  const distLockHolder = await acquireBridgeFlushLock(logicalNodeId, ownerId);
  ctx.flushingPromise = _flushBridgeLocked(ctx, logicalNodeId, targetNodeId, ownerId, o);
  try {
    return await ctx.flushingPromise;
  } finally {
    ctx.flushingPromise = null;
    await releaseBridgeFlushLock(logicalNodeId, distLockHolder);
  }
}

async function _flushBridgeLocked(ctx, logicalNodeId, targetNodeId, ownerId, o) {
  if (ctx.storageDegraded) {
    throw Object.assign(
      new Error("BRIDGE_STORAGE_DEGRADED: bridge journal had unconfirmed abort — manual reconciliation required before cutover"),
      { statusCode: 503, code: "BRIDGE_STORAGE_DEGRADED" }
    );
  }

  const readOps = async (minExclusiveSeq, maxInclusiveSeq) => {
    // v3.8 P0: NEVER fall back to empty memJournal [] when a durable bridge loses MongoDB!
    if (ctx.durable) {
      if (!hasPrimaryMongo()) {
        throw Object.assign(
          new Error("BRIDGE_STORAGE_UNAVAILABLE: primary MongoDB disconnected during durable bridge flush — aborting cutover to preserve pending OpLog"),
          { statusCode: 503, code: "BRIDGE_STORAGE_UNAVAILABLE" }
        );
      }
      return BridgeOpLog.find({
        ownerId: ctx.ownerId,
        logicalNodeId,
        seq: { $gt: minExclusiveSeq, $lte: maxInclusiveSeq },
        state: { $in: ["pending", "replaying", "failed", "aborted"] }
      }).sort({ seq: 1 }).lean();
    }
    return (ctx.memJournal || [])
      .filter((d) => d.seq > minExclusiveSeq && d.seq <= maxInclusiveSeq && d.state !== "applied")
      .sort((a, b) => a.seq - b.seq);
  };

  const highWater1 = ctx.seq;
  await persistBridgeState(ctx, logicalNodeId, { status: "flushing_p1", highWater1 });
  const phase1Ops = await readOps(ctx.flushedSeq || 0, highWater1);
  const p1 = await replayJournalOps(ctx, phase1Ops, logicalNodeId, targetNodeId, ownerId, o.sender, o.epoch, o);

  let releaseBarrier;
  const barrierPromise = new Promise((res) => { releaseBarrier = res; });
  ctx.flushingBarrier = { promise: barrierPromise, resolve: releaseBarrier };

  try {
    while (ctx.keyLocks.size > 0) {
      await Promise.allSettled(Array.from(ctx.keyLocks.values()));
    }
    const highWater2 = ctx.seq;
    await persistBridgeState(ctx, logicalNodeId, { status: "flushing_p2", highWater2 });
    let p2 = { flushedKeys: 0, duplicatesSkipped: 0, deletedKeys: 0 };
    if (highWater2 > highWater1) {
      const deltaOps = await readOps(Math.max(highWater1, ctx.flushedSeq || 0), highWater2);
      p2 = await replayJournalOps(ctx, deltaOps, logicalNodeId, targetNodeId, ownerId, o.sender, o.epoch, o);
    }

    const remaining = await readOps(ctx.flushedSeq || 0, highWater2);
    if (remaining.length > 0) {
      throw Object.assign(new Error("Bridge flush verification failed: " + remaining.length + " unacknowledged ops remain"), { statusCode: 409 });
    }

    await persistBridgeState(ctx, logicalNodeId, { status: "switching", targetNodeId, checkpointSeq: highWater2 });
    if (typeof o.onBeforeDeactivate === "function") {
      await o.onBeforeDeactivate();
    }

    if (ctx.durable) {
      if (!hasPrimaryMongo()) {
        throw Object.assign(
          new Error("BRIDGE_STORAGE_UNAVAILABLE: primary MongoDB disconnected before finalizing durable bridge cutover"),
          { statusCode: 503, code: "BRIDGE_STORAGE_UNAVAILABLE" }
        );
      }
      await BridgeOpLog.deleteMany({ ownerId: ctx.ownerId, logicalNodeId, seq: { $lte: highWater2 }, state: { $in: ["applied", "aborted"] } });
      const finRes = await BridgeState.updateOne(
        { ownerId: ctx.ownerId, logicalNodeId },
        { $set: { status: "completed", pendingCount: 0, pendingBytes: 0, flushedSeq: highWater2, checkpointSeq: highWater2, updatedAt: new Date() } }
      );
      assertDbUpdateMatched(finRes, "BridgeState:completed:" + logicalNodeId);
    }
    if (ctx.Model) {
      await ctx.Model.deleteMany({ ownerId: ctx.ownerId, logicalNodeId, seq: { $lte: highWater2 } }).catch(() => {});
    } else if (ctx.memStore) {
      for (const [mk, d] of ctx.memStore.entries()) {
        if ((d.seq || 0) <= highWater2) ctx.memStore.delete(mk);
      }
      if (ctx.memJournal) ctx.memJournal = ctx.memJournal.filter((d) => d.seq > highWater2);
    }

    activeBridges.delete(logicalNodeId);
    return {
      flushedKeys: p1.flushedKeys + p2.flushedKeys,
      duplicatesSkipped: p1.duplicatesSkipped + p2.duplicatesSkipped,
      deletedKeys: 0,
      flushedSeq: highWater2,
      opsServedDuringGap: ctx.opsServed
    };
  } finally {
    ctx.flushingBarrier = null;
    releaseBarrier();
  }
}

// Phase 2A: enumerate in-memory bridges for the Vault bridge board.
// Safe fields only (no URIs/secrets/journal contents); capped, no DB queries.
function listBridgeStatuses(limit) {
  const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 100)));
  const out = [];
  for (const [logicalNodeId, b] of activeBridges.entries()) {
    if (!b) continue;
    out.push({
      logicalNodeId: String(logicalNodeId),
      ownerId: b.ownerId ? String(b.ownerId) : null,
      status: b.status || "active",
      mode: b.mode || "memory_only",
      durable: Boolean(b.durable),
      degraded: Boolean(b.storageDegraded),
      pendingCount: b.memJournal ? b.memJournal.length : Number(b.pendingCount || 0),
      pendingBytes: Number(b.pendingBytes || 0),
      dlqCount: Number(b.dlqCount || 0),
      opsServed: Number(b.opsServed || 0),
      startedAt: b.startedAt || null,
      reason: b.reason || null
    });
    if (out.length >= cap) break;
  }
  return out;
}

function deactivateBridge(logicalNodeId) {
  const ctx = activeBridges.get(logicalNodeId);
  if (ctx && ctx.flushingBarrier) ctx.flushingBarrier.resolve();
  activeBridges.delete(logicalNodeId);
  if (logicalNodeId && hasPrimaryMongo()) {
    BridgeState.updateMany(
      { logicalNodeId: String(logicalNodeId), status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } },
      { $set: { status: "aborted", updatedAt: new Date() } }
    ).catch(() => {});
  }
}

module.exports = {
  BridgeKvSchema,
  testBridgeConnection,
  isBridging,
  assertDbUpdateMatched,
  hasDegradedBridges,
  getBridgeStatus,
  listBridgeStatuses,
  activateBridge,
  rehydrateBridgesOnStartup,
  handleBridgeCommand,
  flushBridgeToTargetNode,
  deactivateBridge,
  NON_IDEMPOTENT_BRIDGE_CMDS,
  READONLY_BRIDGE_CMDS
};
