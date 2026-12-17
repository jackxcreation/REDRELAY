"use strict";

const mongoose = require("mongoose");
const { performance } = require("perf_hooks");
const { decryptSecret, assertSafeMongoUri } = require("./utils/crypto");
const { NodeSnapshot } = require("./models");
const { sendToNode } = require("./relay");

const MAX_BRIDGE_KEYS = Number(process.env.MAX_BRIDGE_KEYS || 10000);
const BRIDGE_CONN_IDLE_MS = 10 * 60 * 1000;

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

const userBridgeConns = new Map();
const activeBridges = new Map();

setInterval(() => {
  const now = Date.now();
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

async function withKeyLock(ctx, lockKey, fn) {
  const prev = ctx.keyLocks.get(lockKey) || Promise.resolve();
  let release;
  const next = new Promise((res) => { release = res; });
  ctx.keyLocks.set(lockKey, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (ctx.keyLocks.get(lockKey) === next) ctx.keyLocks.delete(lockKey);
  }
}

async function getBridgeModelForUser(ownerId, encryptedUri) {
  const plainUri = decryptSecret(encryptedUri);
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

function getBridgeStatus(logicalNodeId) {
  const b = activeBridges.get(logicalNodeId);
  return b
    ? { active: true, startedAt: b.startedAt, reason: b.reason, opsServed: b.opsServed, mode: b.mode, durable: b.durable, seq: b.seq }
    : { active: false };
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
  const ctx = {
    ownerId: oId,
    Model,
    memStore,
    mode,
    durable,
    seq: 0,
    keyLocks: new Map(),
    flushingBarrier: null,
    startedAt: new Date().toISOString(),
    reason: reason || "changeover",
    opsServed: 0
  };
  activeBridges.set(logicalNodeId, ctx);

  if (seedFromSnapshot !== false) {
    const snaps = await NodeSnapshot.find({ logicalNodeId, ownerId }).lean().catch(() => []);
    for (const sn of snaps) {
      if (!sn.encryptedRecords) continue;
      const plain = decryptSecret(sn.encryptedRecords);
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

  return getBridgeStatus(logicalNodeId);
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
  if (!doc || doc.deleted || isExpired(doc)) return null;
  return doc;
}

async function putBridgeKey(ctx, logicalNodeId, db, key, patch) {
  const k = String(key);
  const nextSeq = ++ctx.seq;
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
    throw Object.assign(new Error("Bridge buffer capacity limit reached (" + MAX_BRIDGE_KEYS + " keys)"), { statusCode: 429 });
  }
  ctx.memStore.set(mKey, { ownerId: ctx.ownerId, logicalNodeId, db, key: k, seq: nextSeq, ...patch, updatedAt: new Date() });
  return nextSeq;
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
  const writeCmds = new Set(["SET", "SETEX", "PSETEX", "SETNX", "MSET", "DEL", "UNLINK", "INCR", "INCRBY", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "PERSIST", "HSET", "HMSET", "HDEL"]);
  if (isReadOnly && writeCmds.has(cu)) {
    throw Object.assign(new Error("Command '" + cu + "' blocked for readonly token"), { statusCode: 403 });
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
      await putBridgeKey(ctx, logicalNodeId, db, key, { type: "string", value: val, deleted: false, expiresAt });
      return cu === "SETNX" ? 1 : "OK";
    });
  }
  if (cu === "MSET") {
    for (let i = 1; i < cmdArr.length - 1; i += 2) {
      const k = String(cmdArr[i]), v = String(cmdArr[i + 1] ?? "");
      await withKeyLock(ctx, db + ":" + k, () => putBridgeKey(ctx, logicalNodeId, db, k, { type: "string", value: v, deleted: false, expiresAt: null }));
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
        await putBridgeKey(ctx, logicalNodeId, db, k, { type: "string", value: null, deleted: true, expiresAt: null });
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
      await putBridgeKey(ctx, logicalNodeId, db, key, { type: "string", value: String(nextVal), deleted: false, expiresAt: existing ? existing.expiresAt : null });
      return nextVal;
    });
  }
  if (cu === "EXPIRE" || cu === "PEXPIRE") {
    const key = String(cmdArr[1]);
    const ms = parsePositiveMs(cmdArr[2], cu === "EXPIRE" ? 1000 : 1, cu.toLowerCase());
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      if (!existing) return 0;
      await putBridgeKey(ctx, logicalNodeId, db, key, { type: existing.type, value: existing.value, deleted: false, expiresAt: new Date(Date.now() + ms) });
      return 1;
    });
  }
  if (cu === "PERSIST") {
    const key = String(cmdArr[1]);
    return withKeyLock(ctx, db + ":" + key, async () => {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
      if (!existing || !existing.expiresAt) return 0;
      await putBridgeKey(ctx, logicalNodeId, db, key, { type: existing.type, value: existing.value, deleted: false, expiresAt: null });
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

  throw Object.assign(new Error("Command '" + cu + "' temporarily unavailable during runner changeover bridge"), { statusCode: 503 });
}

async function handleBridgeCommand(logicalNodeId, ownerId, messageObj) {
  let ctx = activeBridges.get(logicalNodeId);
  if (!ctx || String(ctx.ownerId) !== String(ownerId)) return null;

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

async function replayDocsToNode(docs, targetNodeId, ownerId, customSender) {
  const sender = customSender || sendToNode;
  const byDbSet = new Map();
  const byDbDel = new Map();

  for (const d of docs) {
    if (d.deleted || isExpired(d)) {
      if (!byDbDel.has(d.db)) byDbDel.set(d.db, []);
      byDbDel.get(d.db).push(d.key);
    } else {
      if (!byDbSet.has(d.db)) byDbSet.set(d.db, []);
      const pttl = d.expiresAt ? Math.max(100, new Date(d.expiresAt).getTime() - Date.now()) : -1;
      const ttl = pttl > 0 ? Math.max(1, Math.ceil(pttl / 1000)) : -1;
      byDbSet.get(d.db).push({ key: d.key, type: d.type || "string", ttl, pttl, value: d.value });
    }
  }

  let flushedKeys = 0, deletedKeys = 0;
  for (const [db, records] of byDbSet.entries()) {
    for (let off = 0; off < records.length; off += 500) {
      const chunk = records.slice(off, off + 500);
      const res = await sender(targetNodeId, ownerId, {
        type: "admin_op", _directNode: true, op: "db_import", payload: { db, records: chunk }
      }, 30000);
      if (Number(res.failedCount || 0) > 0) {
        throw Object.assign(new Error("Bridge flush partial import failure: " + res.failedCount + " key(s) failed in DB " + db), { statusCode: 502 });
      }
      flushedKeys += Number(res.imported || 0);
    }
  }
  for (const [db, keys] of byDbDel.entries()) {
    for (let off = 0; off < keys.length; off += 500) {
      const chunk = keys.slice(off, off + 500);
      await sender(targetNodeId, ownerId, {
        type: "admin_op", _directNode: true, op: "key_delete", payload: { db, keys: chunk }
      }, 15000);
      deletedKeys += chunk.length;
    }
  }
  return { flushedKeys, deletedKeys };
}

async function flushBridgeToTargetNode(logicalNodeId, targetNodeId, ownerId, opts) {
  const o = opts || {};
  const ctx = activeBridges.get(logicalNodeId);
  if (!ctx || String(ctx.ownerId) !== String(ownerId)) return { flushedKeys: 0, deletedKeys: 0 };

  const readUpTo = async (minExclusiveSeq, maxInclusiveSeq) => {
    if (ctx.Model) {
      return ctx.Model.find({
        ownerId: ctx.ownerId,
        logicalNodeId,
        seq: { $gt: minExclusiveSeq, $lte: maxInclusiveSeq }
      }).lean();
    }
    return Array.from(ctx.memStore.values()).filter((d) => (d.seq || 0) > minExclusiveSeq && (d.seq || 0) <= maxInclusiveSeq);
  };

  // Phase 1: Bulk replay everything written up to highWater1 while traffic continues
  const highWater1 = ctx.seq;
  const phase1Docs = await readUpTo(-1, highWater1);
  const p1 = await replayDocsToNode(phase1Docs, targetNodeId, ownerId, o.sender);

  // Phase 2: Barrier holds new incoming ops while draining exact delta (highWater1 < seq <= highWater2)
  let releaseBarrier;
  const barrierPromise = new Promise((res) => { releaseBarrier = res; });
  ctx.flushingBarrier = { promise: barrierPromise, resolve: releaseBarrier };

  try {
    if (ctx.keyLocks.size > 0) {
      await Promise.allSettled(Array.from(ctx.keyLocks.values()));
    }
    const highWater2 = ctx.seq;
    let p2 = { flushedKeys: 0, deletedKeys: 0 };
    if (highWater2 > highWater1) {
      const deltaDocs = await readUpTo(highWater1, highWater2);
      p2 = await replayDocsToNode(deltaDocs, targetNodeId, ownerId, o.sender);
    }

    if (typeof o.onBeforeDeactivate === "function") {
      await o.onBeforeDeactivate();
    }

    if (ctx.Model) {
      await ctx.Model.deleteMany({ ownerId: ctx.ownerId, logicalNodeId, seq: { $lte: highWater2 } });
    } else if (ctx.memStore) {
      for (const [mk, d] of ctx.memStore.entries()) {
        if ((d.seq || 0) <= highWater2) ctx.memStore.delete(mk);
      }
    }

    activeBridges.delete(logicalNodeId);
    return {
      flushedKeys: p1.flushedKeys + p2.flushedKeys,
      deletedKeys: p1.deletedKeys + p2.deletedKeys,
      flushedSeq: highWater2,
      opsServedDuringGap: ctx.opsServed
    };
  } finally {
    ctx.flushingBarrier = null;
    releaseBarrier();
  }
}

function deactivateBridge(logicalNodeId) {
  const ctx = activeBridges.get(logicalNodeId);
  if (ctx && ctx.flushingBarrier) ctx.flushingBarrier.resolve();
  activeBridges.delete(logicalNodeId);
}

module.exports = {
  BridgeKvSchema,
  testBridgeConnection,
  isBridging,
  getBridgeStatus,
  activateBridge,
  handleBridgeCommand,
  flushBridgeToTargetNode,
  deactivateBridge
};
