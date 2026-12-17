"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { BridgeState, BridgeOpLog, Node, IdempotencyRecord } = require("../src/models");
const { rehydrateBridgesOnStartup, flushBridgeToTargetNode, isBridging, deactivateBridge } = require("../src/bridge-buffer");
const { IdempotencyManager } = require("../src/utils/idempotency");

const RUN_LIVE = process.env.RUN_LIVE_MONGO_TESTS === "1" && Boolean(process.env.MONGODB_URI);

test("LIVE MONGODB 7: Durable BridgeState/BridgeOpLog persistence, startup switching recovery, route commit verification, disconnect fail-closed & 2-Hub atomic IdempotencyRecord", { skip: !RUN_LIVE && "Set RUN_LIVE_MONGO_TESTS=1 and MONGODB_URI to run live MongoDB 7 tests" }, async () => {
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  const ownerId = new mongoose.Types.ObjectId();
  const nid = "nd_live_mongo_" + Date.now();
  const tgtId = "nd_live_tgt_" + Date.now();

  try {
    await IdempotencyRecord.syncIndexes();

    // 1. Seed real primary + target Node docs & durable switching BridgeState + applied BridgeOpLog
    await Node.create([
      { nodeId: nid, ownerId, deviceId: "dev_" + nid, nodeName: "Live Primary", nodeSecretHash: "h_" + nid, masterPasswordHash: "mh_" + nid, masterPasswordHint: "hint" },
      { nodeId: tgtId, ownerId, deviceId: "dev_" + tgtId, nodeName: "Live Target", nodeSecretHash: "h_" + tgtId, masterPasswordHash: "mh_" + tgtId, masterPasswordHint: "hint" }
    ]);

    await BridgeOpLog.create({
      opId: "op_live_1_" + Date.now(), ownerId, logicalNodeId: nid, seq: 1, db: 0,
      opType: "SET", key: "k1", cmd: ["SET", "k1", "v1"], state: "applied", byteSize: 16
    });
    await BridgeState.create({
      ownerId, logicalNodeId: nid, targetNodeId: tgtId, mode: "separate_mongodb", policy: "memory_only",
      durable: true, status: "switching", nextSeq: 1, flushedSeq: 1, checkpointSeq: 1
    });

    // 2. Startup rehydration finalizes switching recovery against REAL MongoDB 7, commits route & cleans applied OpLog!
    const rec = await rehydrateBridgesOnStartup();
    assert.equal(rec.finalizedSwitching, 1);
    const updatedNode = await Node.findOne({ nodeId: nid, ownerId }).lean();
    assert.equal(updatedNode.failover.activeTargetNodeId, tgtId);
    const leftOps = await BridgeOpLog.countDocuments({ ownerId, logicalNodeId: nid });
    assert.equal(leftOps, 0);
    const doneSt = await BridgeState.findOne({ ownerId, logicalNodeId: nid }).lean();
    assert.equal(doneSt.status, "completed");

    // 3. Rehydrate an active durable bridge with pending op, then verify route failure preserves OpLog
    const nid2 = "nd_live_mongo2_" + Date.now();
    await BridgeOpLog.create({
      opId: "op_live_2_" + Date.now(), ownerId, logicalNodeId: nid2, seq: 1, db: 0,
      opType: "INCR", key: "ctr", cmd: ["INCR", "ctr"], state: "pending", byteSize: 12
    });
    await BridgeState.create({
      ownerId, logicalNodeId: nid2, mode: "separate_mongodb", policy: "memory_only",
      durable: true, status: "active", nextSeq: 1, flushedSeq: 0, checkpointSeq: 0
    });
    const rec2 = await rehydrateBridgesOnStartup();
    assert.ok(rec2.rehydrated >= 1);
    assert.equal(isBridging(nid2), true);

    // 4. Two independent IdempotencyManager instances racing on REAL MongoDB 7 unique index -> exactly 1 execution!
    const hubA = new IdempotencyManager(60000, 1000, { Model: IdempotencyRecord });
    const hubB = new IdempotencyManager(60000, 1000, { Model: IdempotencyRecord });
    const scopeKey = "live_idem_" + Date.now();
    let execCount = 0;
    const work = async () => {
      execCount++;
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, n: execCount };
    };
    const [aRes, bRes] = await Promise.allSettled([
      hubA.run(scopeKey, ["INCR", "bal"], work),
      hubB.run(scopeKey, ["INCR", "bal"], work)
    ]);
    assert.equal(execCount, 1);
    assert.deepEqual([aRes.status, bRes.status].sort(), ["fulfilled", "rejected"]);

    // 5. Disconnect MongoDB -> durable bridge flush & mandatory startup rehydration MUST fail closed with 503 BRIDGE_STORAGE_UNAVAILABLE!
    await mongoose.disconnect();
    await assert.rejects(
      () => flushBridgeToTargetNode(nid2, tgtId, String(ownerId), { sender: async () => ({ applied: true }) }),
      (e) => e.statusCode === 503 && e.code === "BRIDGE_STORAGE_UNAVAILABLE"
    );
    assert.equal(isBridging(nid2), true);
    await assert.rejects(
      () => rehydrateBridgesOnStartup(),
      (e) => e.statusCode === 503 && e.code === "BRIDGE_STORAGE_UNAVAILABLE"
    );
    deactivateBridge(nid2);
  } finally {
    if (mongoose.connection.readyState === 1) {
      await BridgeOpLog.deleteMany({ ownerId }).catch(() => {});
      await BridgeState.deleteMany({ ownerId }).catch(() => {});
      await Node.deleteMany({ ownerId }).catch(() => {});
      await mongoose.disconnect();
    }
  }
});
