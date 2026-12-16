"use strict";

const mongoose = require("mongoose");
const { performance } = require("perf_hooks");
const { decryptSecret } = require("./utils/crypto");
const { NodeSnapshot } = require("./models");
const { sendToNode } = require("./relay");

const BridgeKvSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  logicalNodeId: { type: String, required: true, index: true },
  db: { type: Number, required: true },
  key: { type: String, required: true },
  type: { type: String, default: "string" },
  value: { type: mongoose.Schema.Types.Mixed, default: null },
  deleted: { type: Boolean, default: false },
  expiresAt: { type: Date, default: null },
  updatedAt: { type: Date, default: Date.now }
});
BridgeKvSchema.index({ logicalNodeId: 1, db: 1, key: 1 }, { unique: true });

const userBridgeConns = new Map(); // ownerId -> { uriHash, conn, Model, lastUsedAt }
const activeBridges = new Map();   // logicalNodeId -> { ownerId, startedAt, reason, opsServed, mode, memStore? }

function isExpired(doc) {
  return Boolean(doc && doc.expiresAt && new Date(doc.expiresAt).getTime() <= Date.now());
}

async function getBridgeModelForUser(ownerId, encryptedUri) {
  const plainUri = decryptSecret(encryptedUri);
  if (!plainUri || !/^mongodb(\+srv)?:\/\//i.test(plainUri)) {
    throw new Error("Invalid or missing Bridge MongoDB URI");
  }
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

async function testBridgeConnection(rawUri) {
  const uri = String(rawUri || "").trim();
  if (!/^mongodb(\+srv)?:\/\//i.test(uri)) {
    throw Object.assign(new Error("Bridge URI must start with mongodb:// or mongodb+srv://"), { statusCode: 400 });
  }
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
  return b ? { active: true, startedAt: b.startedAt, reason: b.reason, opsServed: b.opsServed, mode: b.mode } : { active: false };
}

async function activateBridge({ logicalNodeId, ownerId, encryptedUri, reason, seedFromSnapshot }) {
  const oId = String(ownerId);
  let Model = null;
  let mode = "memory_fallback";

  if (encryptedUri) {
    try {
      Model = await getBridgeModelForUser(oId, encryptedUri);
      mode = "separate_mongodb";
    } catch (err) {
      console.warn("[BridgeBuffer] Separate MongoDB connect failed, falling back to RAM buffer:", err.message);
    }
  }

  const memStore = Model ? null : new Map();
  activeBridges.set(logicalNodeId, {
    ownerId: oId,
    Model,
    memStore,
    mode,
    startedAt: new Date().toISOString(),
    reason: reason || "changeover",
    opsServed: 0
  });

  // Pre-seed Bridge from latest encrypted Hub snapshot so reads during changeover return real data!
  if (seedFromSnapshot !== false) {
    const snaps = await NodeSnapshot.find({ logicalNodeId, ownerId }).lean().catch(() => []);
    for (const sn of snaps) {
      const plain = decryptSecret(sn.encryptedRecords);
      if (!plain) continue;
      let recs = [];
      try { recs = JSON.parse(plain); } catch { continue; }
      for (const r of recs) {
        const expAt = r.ttl && Number(r.ttl) > 0 ? new Date(Date.now() + Number(r.ttl) * 1000) : null;
        await putBridgeKey(activeBridges.get(logicalNodeId), logicalNodeId, sn.dbIndex, r.key, {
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
    const doc = await ctx.Model.findOne({ logicalNodeId, db, key: k }).lean();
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
  if (ctx.Model) {
    await ctx.Model.findOneAndUpdate(
      { logicalNodeId, db, key: k },
      { $set: { ownerId: ctx.ownerId, ...patch, updatedAt: new Date() } },
      { upsert: true }
    );
    return;
  }
  ctx.memStore.set(db + ":" + k, { ownerId: ctx.ownerId, logicalNodeId, db, key: k, ...patch, updatedAt: new Date() });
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
    return doc && doc.type === "string" ? String(doc.value ?? "") : null;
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
    if (cu === "SETEX") { expiresAt = new Date(Date.now() + Number(cmdArr[2]) * 1000); val = String(cmdArr[3] ?? ""); }
    else if (cu === "PSETEX") { expiresAt = new Date(Date.now() + Number(cmdArr[2])); val = String(cmdArr[3] ?? ""); }
    else {
      val = String(cmdArr[2] ?? "");
      for (let i = 3; i < cmdArr.length; i++) {
        const opt = String(cmdArr[i]).toUpperCase();
        if (opt === "EX" && cmdArr[i + 1]) { expiresAt = new Date(Date.now() + Number(cmdArr[++i]) * 1000); }
        else if (opt === "PX" && cmdArr[i + 1]) { expiresAt = new Date(Date.now() + Number(cmdArr[++i])); }
        else if (opt === "NX") nx = true;
        else if (opt === "XX") xx = true;
      }
    }
    const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
    if (nx && existing) return cu === "SETNX" ? 0 : null;
    if (xx && !existing) return null;
    await putBridgeKey(ctx, logicalNodeId, db, key, { type: "string", value: val, deleted: false, expiresAt });
    return cu === "SETNX" ? 1 : "OK";
  }
  if (cu === "MSET") {
    for (let i = 1; i < cmdArr.length - 1; i += 2) {
      await putBridgeKey(ctx, logicalNodeId, db, cmdArr[i], { type: "string", value: String(cmdArr[i + 1] ?? ""), deleted: false, expiresAt: null });
    }
    return "OK";
  }
  if (cu === "DEL" || cu === "UNLINK") {
    let removed = 0;
    for (let i = 1; i < cmdArr.length; i++) {
      const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[i]);
      if (existing) removed++;
      await putBridgeKey(ctx, logicalNodeId, db, cmdArr[i], { type: "string", value: null, deleted: true, expiresAt: null });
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
    const step = (cu === "INCRBY" || cu === "DECRBY") ? Number(cmdArr[2] || 0) : 1;
    const delta = (cu === "DECR" || cu === "DECRBY") ? -step : step;
    const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
    const cur = existing ? Number(existing.value || 0) : 0;
    if (!Number.isFinite(cur)) throw Object.assign(new Error("ERR value is not an integer"), { statusCode: 400 });
    const nextVal = cur + delta;
    await putBridgeKey(ctx, logicalNodeId, db, key, { type: "string", value: String(nextVal), deleted: false, expiresAt: existing ? existing.expiresAt : null });
    return nextVal;
  }
  if (cu === "EXPIRE" || cu === "PEXPIRE") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing) return 0;
    const ms = cu === "EXPIRE" ? Number(cmdArr[2]) * 1000 : Number(cmdArr[2]);
    await putBridgeKey(ctx, logicalNodeId, db, cmdArr[1], { type: existing.type, value: existing.value, deleted: false, expiresAt: new Date(Date.now() + ms) });
    return 1;
  }
  if (cu === "PERSIST") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing || !existing.expiresAt) return 0;
    await putBridgeKey(ctx, logicalNodeId, db, cmdArr[1], { type: existing.type, value: existing.value, deleted: false, expiresAt: null });
    return 1;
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
    const existing = await getBridgeKey(ctx, logicalNodeId, db, key);
    const obj = (existing && existing.type === "hash" && existing.value && typeof existing.value === "object") ? { ...existing.value } : {};
    let added = 0;
    for (let i = 2; i < cmdArr.length - 1; i += 2) {
      const f = String(cmdArr[i]);
      if (!(f in obj)) added++;
      obj[f] = String(cmdArr[i + 1] ?? "");
    }
    await putBridgeKey(ctx, logicalNodeId, db, key, { type: "hash", value: obj, deleted: false, expiresAt: existing ? existing.expiresAt : null });
    return cu === "HMSET" ? "OK" : added;
  }
  if (cu === "HGET") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing || existing.type !== "hash" || !existing.value) return null;
    const f = String(cmdArr[2]);
    return Object.prototype.hasOwnProperty.call(existing.value, f) ? existing.value[f] : null;
  }
  if (cu === "HGETALL") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing || existing.type !== "hash" || !existing.value) return {};
    return existing.value;
  }
  if (cu === "HDEL") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    if (!existing || existing.type !== "hash" || !existing.value) return 0;
    const obj = { ...existing.value };
    let rem = 0;
    for (let i = 2; i < cmdArr.length; i++) {
      const f = String(cmdArr[i]);
      if (f in obj) { delete obj[f]; rem++; }
    }
    await putBridgeKey(ctx, logicalNodeId, db, cmdArr[1], { type: "hash", value: obj, deleted: false, expiresAt: existing.expiresAt });
    return rem;
  }
  if (cu === "HLEN") {
    const existing = await getBridgeKey(ctx, logicalNodeId, db, cmdArr[1]);
    return (existing && existing.type === "hash" && existing.value) ? Object.keys(existing.value).length : 0;
  }

  throw Object.assign(new Error("Command '" + cu + "' temporarily unavailable during runner changeover bridge"), { statusCode: 503 });
}

async function handleBridgeCommand(logicalNodeId, ownerId, messageObj) {
  const ctx = activeBridges.get(logicalNodeId);
  if (!ctx || String(ctx.ownerId) !== String(ownerId)) return null;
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
      correlationId: messageObj.correlationId || "",
      ms,
      timings: { redis_ms: ms, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
    };
  }

  if (messageObj.type === "redis_pipeline" && Array.isArray(messageObj.commands)) {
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
      bridged: true, bridgeMode: ctx.mode, correlationId: messageObj.correlationId || "", ms,
      timings: { redis_ms: ms, agent_queue_wait_ms: 0, agent_processing_ms: 0, hub_processing_ms: ms, hub_agent_rtt_ms: ms }
    };
  }

  return null;
}

async function flushBridgeToTargetNode(logicalNodeId, targetNodeId, ownerId) {
  const ctx = activeBridges.get(logicalNodeId);
  if (!ctx) return { flushedKeys: 0, deletedKeys: 0 };

  let docs = [];
  if (ctx.Model) {
    docs = await ctx.Model.find({ logicalNodeId }).lean();
  } else if (ctx.memStore) {
    docs = Array.from(ctx.memStore.values());
  }

  const byDbSet = new Map();
  const byDbDel = new Map();
  for (const d of docs) {
    if (d.deleted || isExpired(d)) {
      if (!byDbDel.has(d.db)) byDbDel.set(d.db, []);
      byDbDel.get(d.db).push(d.key);
    } else {
      if (!byDbSet.has(d.db)) byDbSet.set(d.db, []);
      const ttl = d.expiresAt ? Math.max(1, Math.ceil((new Date(d.expiresAt).getTime() - Date.now()) / 1000)) : -1;
      byDbSet.get(d.db).push({ key: d.key, type: d.type || "string", ttl, value: d.value });
    }
  }

  let flushedKeys = 0, deletedKeys = 0;
  for (const [db, records] of byDbSet.entries()) {
    if (!records.length) continue;
    const res = await sendToNode(targetNodeId, ownerId, {
      type: "admin_op", _directNode: true, op: "db_import", payload: { db, records }
    }, 30000);
    flushedKeys += Number(res.imported || 0);
  }
  for (const [db, keys] of byDbDel.entries()) {
    if (!keys.length) continue;
    await sendToNode(targetNodeId, ownerId, {
      type: "admin_op", _directNode: true, op: "key_delete", payload: { db, keys }
    }, 15000).catch(() => {});
    deletedKeys += keys.length;
  }

  if (ctx.Model) {
    await ctx.Model.deleteMany({ logicalNodeId }).catch(() => {});
  }
  activeBridges.delete(logicalNodeId);
  return { flushedKeys, deletedKeys, opsServedDuringGap: ctx.opsServed };
}

function deactivateBridge(logicalNodeId) {
  activeBridges.delete(logicalNodeId);
}

module.exports = {
  testBridgeConnection,
  isBridging,
  getBridgeStatus,
  activateBridge,
  handleBridgeCommand,
  flushBridgeToTargetNode,
  deactivateBridge
};
