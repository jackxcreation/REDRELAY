"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedisManager } = require("../src/redis-manager");

test("RedisManager snapshot_export and snapshot_restore round-trip & reject SHA-256 mismatch", async () => {
  const store = new Map();
  const fakeRedis = {
    async dbsize() { return store.size; },
    async scan(cursor) {
      if (cursor !== "0") return ["0", []];
      return ["0", Array.from(store.keys())];
    },
    pipeline() {
      const ops = [];
      const pipe = {
        type(k) { ops.push(["TYPE", k]); return pipe; },
        pttl(k) { ops.push(["PTTL", k]); return pipe; },
        call(_cmd, _sub, k) { ops.push(["MEM", k]); return pipe; },
        get(k) { ops.push(["GET", k]); return pipe; },
        set(k, v) { ops.push(["SET", k, v]); return pipe; },
        async exec() {
          return ops.map(([op, k, v]) => {
            if (op === "TYPE") return [null, store.has(k) ? "string" : "none"];
            if (op === "PTTL") return [null, -1];
            if (op === "MEM") return [null, 32];
            if (op === "GET") return [null, store.get(k)];
            if (op === "SET") { store.set(k, v); return [null, "OK"]; }
            return [null, "OK"];
          });
        }
      };
      return pipe;
    },
    async flushall() { store.clear(); return "OK"; }
  };

  store.set("user:1", "alice");
  const mgr = new RedisManager(
    { nodeId: "nd_test", configuredDbCount: 1 },
    () => fakeRedis,
    () => fakeRedis
  );

  const exported = await mgr.handleAdminOp("snapshot_export", {}, { epoch: 1 });
  assert.equal(exported.format, "rr-snap-v1");
  assert.equal(exported.count, 1);
  assert.ok(exported.sha256);

  // Tamper checksum -> must reject!
  await assert.rejects(
    () => mgr.handleAdminOp("snapshot_restore", { confirm: "RESTORE", sha256: "0".repeat(64), records: exported.records }, { epoch: 1 }),
    /SHA-256 verification failed/
  );

  store.clear();
  const restored = await mgr.handleAdminOp("snapshot_restore", {
    confirm: "RESTORE",
    sha256: exported.sha256,
    records: exported.records,
    flushBeforeImport: true
  }, { epoch: 1 });
  assert.equal(restored.restored, true);
  assert.equal(restored.imported, 1);
  assert.equal(store.get("user:1"), "alice");
});
