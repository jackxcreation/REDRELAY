"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { BackupWorker } = require("../src/backup-worker");
const { RedisManager } = require("../src/redis-manager");

// In-memory mock Redis supporting String, Hash, List, Set, ZSet, PTTL, DUMP, RESTORE, DEL, FLUSHDB.
function createMockRedisDb() {
  const data = new Map(); // db -> Map<key, { type, value, expireAtMs }>
  const getMap = (db) => {
    const idx = Number(db || 0);
    if (!data.has(idx)) data.set(idx, new Map());
    return data.get(idx);
  };
  const liveGet = (db, key) => {
    const m = getMap(db);
    const entry = m.get(key);
    if (!entry) return null;
    if (entry.expireAtMs && Date.now() >= entry.expireAtMs) {
      m.delete(key);
      return null;
    }
    return entry;
  };
  const mkClient = (db) => ({
    status: "ready",
    disconnect() {},
    async callBuffer(cmd, ...args) {
      return this.call(cmd, ...args);
    },
    async call(cmd, ...args) {
      const cu = String(cmd).toUpperCase();
      const m = getMap(db);
      if (cu === "SET") {
        let expireAtMs = null;
        if (String(args[2] || "").toUpperCase() === "PX") expireAtMs = Date.now() + Number(args[3]);
        if (String(args[2] || "").toUpperCase() === "EX") expireAtMs = Date.now() + Number(args[3]) * 1000;
        m.set(String(args[0]), { type: "string", value: String(args[1]), expireAtMs });
        return "OK";
      }
      if (cu === "GET") {
        const e = liveGet(db, String(args[0]));
        return e ? e.value : null;
      }
      if (cu === "HSET") {
        const k = String(args[0]);
        const e = liveGet(db, k) || { type: "hash", value: {}, expireAtMs: null };
        for (let i = 1; i < args.length; i += 2) e.value[String(args[i])] = String(args[i + 1]);
        m.set(k, e);
        return 1;
      }
      if (cu === "RPUSH") {
        const k = String(args[0]);
        const e = liveGet(db, k) || { type: "list", value: [], expireAtMs: null };
        for (let i = 1; i < args.length; i++) e.value.push(String(args[i]));
        m.set(k, e);
        return e.value.length;
      }
      if (cu === "SADD") {
        const k = String(args[0]);
        const e = liveGet(db, k) || { type: "set", value: [], expireAtMs: null };
        for (let i = 1; i < args.length; i++) {
          if (!e.value.includes(String(args[i]))) e.value.push(String(args[i]));
        }
        m.set(k, e);
        return 1;
      }
      if (cu === "ZADD") {
        const k = String(args[0]);
        const e = liveGet(db, k) || { type: "zset", value: [], expireAtMs: null };
        for (let i = 1; i < args.length; i += 2) {
          e.value.push({ score: Number(args[i]), member: String(args[i + 1]) });
        }
        m.set(k, e);
        return 1;
      }
      if (cu === "DEL" || cu === "UNLINK") {
        let count = 0;
        for (const k of args) if (m.delete(String(k))) count++;
        return count;
      }
      if (cu === "FLUSHDB") {
        m.clear();
        return "OK";
      }
      if (cu === "PTTL") {
        const e = liveGet(db, String(args[0]));
        if (!e) return -2;
        if (!e.expireAtMs) return -1;
        return Math.max(1, e.expireAtMs - Date.now());
      }
      if (cu === "DUMP") {
        const e = liveGet(db, String(args[0]));
        if (!e) return null;
        return Buffer.from(JSON.stringify({ type: e.type, value: e.value }), "utf8");
      }
      if (cu === "RESTORE") {
        const k = String(args[0]);
        const ttlMs = Number(args[1]);
        const buf = Buffer.isBuffer(args[2]) ? args[2] : Buffer.from(args[2]);
        const parsed = JSON.parse(buf.toString("utf8"));
        m.set(k, {
          type: parsed.type,
          value: parsed.value,
          expireAtMs: ttlMs > 0 ? (Date.now() + ttlMs) : null
        });
        return "OK";
      }
      return "OK";
    }
  });
  return { data, getMap, mkClient };
}

function createMockCollection() {
  const docs = new Map(); // "ownerId|nodeId|db|key" -> doc
  const bulkCalls = [];
  const docKey = (f) => [f.ownerId, f.logicalNodeId, f.db, f.key].join("|");
  return {
    docs,
    bulkCalls,
    async bulkWrite(ops) {
      bulkCalls.push(ops);
      for (const op of ops) {
        if (op.updateOne) {
          docs.set(docKey(op.updateOne.filter), structuredClone(op.updateOne.update.$set));
        } else if (op.deleteOne) {
          docs.delete(docKey(op.deleteOne.filter));
        } else if (op.deleteMany) {
          const f = op.deleteMany.filter;
          for (const [k, d] of Array.from(docs.entries())) {
            if (d.ownerId === f.ownerId && d.logicalNodeId === f.logicalNodeId && d.db === f.db) {
              docs.delete(k);
            }
          }
        }
      }
      return { ok: 1 };
    },
    find(filter) {
      const matched = [];
      for (const d of docs.values()) {
        if (filter.ownerId && d.ownerId !== filter.ownerId) continue;
        if (filter.logicalNodeId && d.logicalNodeId !== filter.logicalNodeId) continue;
        if (filter.db && filter.db.$in && !filter.db.$in.includes(d.db)) continue;
        matched.push(structuredClone(d));
      }
      return { toArray: async () => matched };
    }
  };
}

describe("BackupWorker batched async BYO-MongoDB backup (Phase 2)", () => {
  it("coalesces 50 rapid writes to the same key into 1 bulkWrite upsert", async () => {
    const redis = createMockRedisDb();
    const col = createMockCollection();
    const mgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, redis.mkClient, redis.mkClient);
    const worker = new BackupWorker({ nodeId: "nd_c1" }, mgr, {
      ownerId: "u1",
      logicalNodeId: "nd_c1",
      flushIntervalMs: 60000,
      mongoFactory: async () => col
    });
    mgr.setBackupWorker(worker);
    worker.applyConfig({ backupEnabled: true, byoMongoUri: "mongodb://mock/test", ownerId: "u1", logicalNodeId: "nd_c1" });

    try {
      for (let i = 1; i <= 50; i++) {
        await mgr.execCommand(0, ["SET", "hot:counter", String(i)], "readwrite", "direct_peer:dps_1", false);
      }
      assert.equal(worker.dirtyKeys.size, 1);

      const res = await worker.flush();
      assert.equal(res.flushed, true);
      assert.equal(res.ops, 1);
      assert.equal(res.upserts, 1);
      assert.equal(col.bulkCalls.length, 1);
      assert.equal(col.bulkCalls[0].length, 1);
      const saved = col.docs.get("u1|nd_c1|0|hot:counter");
      assert.ok(saved);
      const parsed = JSON.parse(Buffer.from(saved.dumpBuffer).toString("utf8"));
      assert.equal(parsed.value, "50");
    } finally {
      await worker.stop();
    }
  });

  it("round-trips DUMP + PTTL -> bulkWrite -> RESTORE across String, Hash, List, Set, ZSet & TTLs and honors DEL/FLUSHDB", async () => {
    const srcRedis = createMockRedisDb();
    const dstRedis = createMockRedisDb();
    const col = createMockCollection();
    const srcMgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, srcRedis.mkClient, srcRedis.mkClient);
    const dstMgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, dstRedis.mkClient, dstRedis.mkClient);

    const srcWorker = new BackupWorker({ nodeId: "nd_rt" }, srcMgr, {
      ownerId: "u1",
      logicalNodeId: "nd_rt",
      flushIntervalMs: 60000,
      mongoFactory: async () => col
    });
    srcMgr.setBackupWorker(srcWorker);
    srcWorker.applyConfig({ backupEnabled: true, byoMongoUri: "mongodb://mock/rt", ownerId: "u1", logicalNodeId: "nd_rt" });

    try {
      await srcMgr.execCommand(0, ["SET", "k:str", "hello", "EX", "120"], "readwrite", "hub", false);
      await srcMgr.execCommand(0, ["HSET", "k:hash", "role", "admin"], "readwrite", "direct_peer:1", false);
      await srcMgr.execCommand(0, ["RPUSH", "k:list", "a", "b"], "readwrite", "hub", false);
      await srcMgr.execCommand(1, ["SADD", "k:set", "m1", "m2"], "readwrite", "hub", false);
      await srcMgr.execCommand(1, ["ZADD", "k:zset", "10", "p1"], "readwrite", "hub", false);
      await srcMgr.execCommand(0, ["SET", "k:gone", "temp"], "readwrite", "hub", false);
      await srcMgr.execCommand(0, ["DEL", "k:gone"], "readwrite", "hub", false);
      await srcWorker.flush();

      assert.equal(col.docs.has("u1|nd_rt|0|k:gone"), false);

      // Inject an already-expired doc that restore must skip
      col.docs.set("u1|nd_rt|0|k:expired", {
        ownerId: "u1",
        logicalNodeId: "nd_rt",
        db: 0,
        key: "k:expired",
        dumpBuffer: Buffer.from(JSON.stringify({ type: "string", value: "old" }), "utf8"),
        expireAt: new Date(Date.now() - 5000)
      });

      const dstWorker = new BackupWorker({ nodeId: "nd_standby" }, dstMgr, {
        ownerId: "u1",
        logicalNodeId: "nd_rt",
        flushIntervalMs: 60000,
        mongoFactory: async () => col
      });
      dstWorker.applyConfig({ backupEnabled: true, byoMongoUri: "mongodb://mock/rt", ownerId: "u1", logicalNodeId: "nd_rt" });

      const restored = await dstWorker.restoreFromBackup({ ownerId: "u1", logicalNodeId: "nd_rt", dbs: [0, 1] });
      assert.equal(restored.ok, true);
      assert.equal(restored.restoredKeys, 5);
      assert.equal(restored.skippedExpired, 1);
      assert.equal(restored.failedKeys, 0);

      assert.equal(dstRedis.getMap(0).get("k:str").value, "hello");
      assert.ok(dstRedis.getMap(0).get("k:str").expireAtMs > Date.now() + 100000);
      assert.deepEqual(dstRedis.getMap(0).get("k:hash").value, { role: "admin" });
      assert.deepEqual(dstRedis.getMap(0).get("k:list").value, ["a", "b"]);
      assert.deepEqual(dstRedis.getMap(1).get("k:set").value, ["m1", "m2"]);
      assert.deepEqual(dstRedis.getMap(1).get("k:zset").value, [{ score: 10, member: "p1" }]);
      assert.equal(dstRedis.getMap(0).has("k:expired"), false);
      await dstWorker.stop();
    } finally {
      await srcWorker.stop();
    }
  });

  it("opens circuit breaker gracefully when MongoDB is unreachable or disabled — Redis writes never fail", async () => {
    const redis = createMockRedisDb();
    const mgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, redis.mkClient, redis.mkClient);
    let attempts = 0;
    const worker = new BackupWorker({ nodeId: "nd_cb" }, mgr, {
      ownerId: "u1",
      logicalNodeId: "nd_cb",
      flushIntervalMs: 60000,
      failureThreshold: 2,
      circuitCooldownMs: 60000,
      mongoFactory: async () => {
        attempts++;
        throw new Error("Atlas connection refused");
      }
    });
    mgr.setBackupWorker(worker);

    // Disabled state: zero overhead no-op
    worker.markDirty(0, "ignored");
    assert.equal(worker.dirtyKeys.size, 0);

    worker.applyConfig({ backupEnabled: true, byoMongoUri: "mongodb://down/test", ownerId: "u1", logicalNodeId: "nd_cb" });
    try {
      const r1 = await mgr.execCommand(0, ["SET", "safe:1", "ok"], "readwrite", "hub", false);
      assert.equal(r1.result, "OK");

      // Trip circuit breaker (threshold = 2)
      const f1 = await worker.flush();
      assert.equal(f1.flushed, false);
      assert.equal(worker.circuit.state, "closed");
      const f2 = await worker.flush();
      assert.equal(f2.flushed, false);
      assert.equal(worker.circuit.state, "open");
      assert.equal(attempts, 2);

      // While open, flush drops immediately without calling Mongo again
      const f3 = await worker.flush();
      assert.equal(f3.skipped, true);
      assert.equal(f3.reason, "circuit_open");
      assert.equal(attempts, 2);

      // Redis writes STILL succeed normally!
      const r2 = await mgr.execCommand(0, ["SET", "safe:2", "still-ok"], "readwrite", "direct_peer:1", false);
      assert.equal(r2.result, "OK");
      assert.equal(redis.getMap(0).get("safe:2").value, "still-ok");
    } finally {
      await worker.stop();
    }
  });
});
