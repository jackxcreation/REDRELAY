"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { assertSafeMongoUri } = require("../src/utils/crypto");
const { IdempotencyManager } = require("../src/utils/idempotency");
const { isExplicitNodeAuthorizedForPrincipal, setNodeFailoverRoute } = require("../src/relay");
const { buildDynamicWorkflowBundle } = require("../src/github-orchestrator");
const {
  BridgeKvSchema, activateBridge, handleBridgeCommand, flushBridgeToTargetNode, deactivateBridge
} = require("../src/bridge-buffer");

test("BUG-007 / SEC-01: assertSafeMongoUri blocks loopback, private RFC1918, metadata & internal hostnames", async () => {
  await assert.rejects(() => assertSafeMongoUri("mongodb://127.0.0.1:27017/test"), /private|reserved|internal/i);
  await assert.rejects(() => assertSafeMongoUri("mongodb://169.254.169.254:80/test"), /private|reserved/i);
  await assert.rejects(() => assertSafeMongoUri("mongodb://localhost:27017/test"), /internal|localhost/i);
  await assert.rejects(
    () => assertSafeMongoUri("mongodb://evil.example.com:27017/db", async () => [{ address: "10.0.0.5" }]),
    /private|internal/i
  );
  const ok = await assertSafeMongoUri("mongodb://public-db.example.com:27017/db", async () => [{ address: "8.8.8.8" }]);
  assert.ok(ok.startsWith("mongodb://"));
});

test("BUG-003 & BUG-010: Bridge enforces ownerId index, atomic INCR/SET NX, WRONGTYPE, MULTI rejection & zero-loss barrier flush", async () => {
  const idxSpecs = BridgeKvSchema.indexes();
  const hasOwnerUnique = idxSpecs.some(([fields, opts]) => fields.ownerId === 1 && fields.logicalNodeId === 1 && fields.db === 1 && fields.key === 1 && opts.unique === true);
  assert.equal(hasOwnerUnique, true);

  await assert.rejects(
    () => activateBridge({ logicalNodeId: "nd_strict", ownerId: "o1", encryptedUri: null, policy: "persistent_mongodb", seedFromSnapshot: false }),
    /no Bridge MongoDB URI/i
  );

  const nid = "nd_barrier_test";
  const oid = "owner_barrier_1";
  await activateBridge({ logicalNodeId: nid, ownerId: oid, encryptedUri: null, policy: "memory_only", seedFromSnapshot: false });

  await Promise.all(Array.from({ length: 25 }, () => handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["INCR", "ctr"], role: "readwrite" })));
  const ctrRes = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["GET", "ctr"], role: "readonly" });
  assert.equal(ctrRes.result, "25");

  const nxResults = await Promise.all(Array.from({ length: 10 }, () => handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["SET", "lock:1", "v", "NX", "EX", "60"], role: "readwrite" })));
  assert.equal(nxResults.filter((r) => r.result === "OK").length, 1);

  await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["HSET", "h:1", "f", "v"], role: "readwrite" });
  await assert.rejects(() => handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["GET", "h:1"], role: "readonly" }), /WRONGTYPE/);

  await assert.rejects(
    () => handleBridgeCommand(nid, oid, { type: "redis_pipeline", db: 0, atomic: true, commands: [["SET", "a", "1"]], role: "readwrite" }),
    (err) => err.statusCode === 503
  );

  const importedKeys = new Map();
  const appliedOpIds = new Set();
  let phase1Started = false;
  const mockSender = async (_tid, _oid, msg) => {
    if (msg.op === "bridge_replay_op") {
      const { opId, cmd } = msg.payload || {};
      if (!phase1Started) {
        phase1Started = true;
        await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["SET", "mid_flush_key", "must_not_lose"], role: "readwrite" });
      }
      if (appliedOpIds.has(opId)) return { opId, applied: true, duplicateSkipped: true };
      appliedOpIds.add(opId);
      const cu = String((cmd && cmd[0]) || "").toUpperCase();
      if (cu === "INCR") importedKeys.set(cmd[1], String(Number(importedKeys.get(cmd[1]) || 0) + 1));
      else if (cu === "SET") importedKeys.set(cmd[1], String(cmd[2] ?? ""));
      else if (cu === "HSET") importedKeys.set(cmd[1], String(cmd[3] ?? ""));
      return { opId, applied: true, duplicateSkipped: false };
    }
    return { removed: 0 };
  };

  const fl = await flushBridgeToTargetNode(nid, "nd_target", oid, { sender: mockSender });
  assert.equal(importedKeys.get("ctr"), "25");
  assert.equal(importedKeys.get("mid_flush_key"), "must_not_lose");
  assert.ok(fl.flushedKeys >= 4);
  deactivateBridge(nid);
});

test("BUG-009: Explicit node authorization blocks unrelated same-owner nodes while permitting failover & migrated aliases", () => {
  const principal = { ownerId: "u1", nodeId: "nd_prod", migratedFromNodeIds: ["nd_old_migrated"] };
  assert.equal(isExplicitNodeAuthorizedForPrincipal("nd_prod", principal), true);
  assert.equal(isExplicitNodeAuthorizedForPrincipal("nd_old_migrated", principal), true);
  assert.equal(isExplicitNodeAuthorizedForPrincipal("nd_staging_unrelated", principal), false);

  setNodeFailoverRoute("nd_phone", "nd_prod", "u1", "test");
  assert.equal(isExplicitNodeAuthorizedForPrincipal("nd_phone", principal), true);
  setNodeFailoverRoute("nd_phone", null, "u1");
});

test("BUG-005 & SEC-03: GitHub workflow YAML pins actions/package, sets contents:read permissions, concurrency & per-slot secret", () => {
  const bA = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "a", runtimeMin: 60, rotationIndex: 0 });
  const bB = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "b", runtimeMin: 60, rotationIndex: 1 });
  assert.ok(bA.yml.includes("permissions:\n  contents: read"));
  assert.ok(bA.yml.includes("concurrency:"));
  assert.ok(bA.yml.includes("REDRELAY_CLOUD_KEY_A"));
  assert.ok(bB.yml.includes("REDRELAY_CLOUD_KEY_B"));
  assert.ok(/redrelay@\d+\.\d+\.\d+/.test(bA.yml));
  assert.ok(bA.yml.includes("REDRELAY_SKIP_POSTINSTALL: '1'"));
});

test("BUG-011: IdempotencyManager enforces maxEntries LRU cap", async () => {
  const mgr = new IdempotencyManager(60000, 120);
  for (let i = 0; i < 200; i++) {
    await mgr.run("k_" + i, { i }, async () => ({ ok: true }));
  }
  assert.ok(mgr.store.size <= 120);
});
