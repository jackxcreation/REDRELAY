"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { HubLeaseManager } = require("../src/hub-lease");
const { BridgeOpLog, BridgeState, BridgeAppliedOp, BridgeDeadLetter, NodeSnapshot, NodeSnapshotChunk, NodeSnapshotManifest, Node, GithubWorkflowRun } = require("../src/models");
const { activateBridge, handleBridgeCommand, flushBridgeToTargetNode, deactivateBridge, rehydrateBridgesOnStartup, isBridging } = require("../src/bridge-buffer");
const { captureNodeSnapshot, restoreSnapshotToTarget } = require("../src/failover");
const { activeNodes } = require("../src/relay");
const { initGithubOrchestrator, _getPendingRotationsForTest } = require("../src/github-orchestrator");

test("FI-8: HubInstanceLease CAS acquire/renew/release, fail-stop on expiry during pause & stale holder rejection", async () => {
  const store = new Map();
  const MockLeaseModel = {
    async findOneAndUpdate(filter, update) {
      const cur = store.get(filter.leaseKey);
      const now = filter.$or && filter.$or[0] && filter.$or[0].expiresAt && filter.$or[0].expiresAt.$lte;
      const wantHolder = filter.$or && filter.$or[1] && filter.$or[1].holderId;
      if (cur && cur.holderId !== wantHolder && cur.expiresAt > now) {
        const err = new Error("E11000 duplicate key");
        err.code = 11000;
        throw err;
      }
      const nextEpoch = (cur ? cur.leaseEpoch : 0) + Number((update.$inc && update.$inc.leaseEpoch) || 0);
      const nextDoc = Object.assign({}, cur || {}, update.$set, { leaseEpoch: nextEpoch });
      store.set(filter.leaseKey, nextDoc);
      return nextDoc;
    },
    async updateOne(filter, update) {
      const cur = store.get(filter.leaseKey);
      if (!cur) return { matchedCount: 0, modifiedCount: 0 };
      if (cur.holderId !== filter.holderId || cur.leaseEpoch !== filter.leaseEpoch) return { matchedCount: 0, modifiedCount: 0 };
      if (filter.expiresAt && filter.expiresAt.$gt && cur.expiresAt <= filter.expiresAt.$gt) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(cur, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const cur = store.get(filter.leaseKey);
      if (cur && cur.holderId === filter.holderId && cur.leaseEpoch === filter.leaseEpoch) {
        store.delete(filter.leaseKey);
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    }
  };

  let fakeNow = 1_000_000;
  let hubALost = false;
  const hubA = new HubLeaseManager({ Model: MockLeaseModel, holderId: "hub_A", ttlMs: 10000, safetyMarginMs: 1000, nowFn: () => fakeNow, onLeaseLost: () => { hubALost = true; } });
  const hubB = new HubLeaseManager({ Model: MockLeaseModel, holderId: "hub_B", ttlMs: 10000, safetyMarginMs: 1000, nowFn: () => fakeNow });

  const a1 = await hubA.acquire();
  assert.equal(a1.acquired, true);
  assert.equal(a1.leaseEpoch, 1);

  const b1 = await hubB.acquire();
  assert.equal(b1.acquired, false);
  assert.throws(() => hubB.assertValid("failover"), (e) => e.code === "HUB_LEASE_LOST");

  fakeNow += 12000;
  assert.equal(hubA.isValid(), false);
  assert.equal(hubALost, true);
  assert.throws(() => hubA.assertValid("sendToNode"), (e) => e.statusCode === 503 && e.code === "HUB_LEASE_LOST");

  const b2 = await hubB.acquire();
  assert.equal(b2.acquired, true);
  assert.equal(b2.leaseEpoch, 2);

  hubA.held = true; hubA.expiresAtMs = fakeNow + 5000;
  const staleRenew = await hubA.renew();
  assert.equal(staleRenew.renewed, false);
  assert.equal((await hubB.release()).released, true);
});

test("FI-2 & FI-3: Bridge duplicate replay after lost checkpoint skips duplicate INCR; expired dedup marker fails closed to DLQ", async () => {
  const nid = "nd_fi2_bridge";
  const oid = "owner_fi2";
  await activateBridge({ logicalNodeId: nid, ownerId: oid, encryptedUri: null, policy: "memory_only", seedFromSnapshot: false });

  await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["INCR", "orders"], role: "readwrite" });

  await assert.rejects(
    () => handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["DEL", "__rr_bop:fake"], role: "readwrite" }),
    (e) => e.statusCode === 403
  );

  let redisCounter = 0;
  const targetMarkers = new Set();
  let calls = 0;
  const flakySender = async (_tid, _oid, msg) => {
    calls++;
    const { opId, cmd } = msg.payload;
    if (calls === 1) {
      targetMarkers.add(opId);
      if (cmd[0] === "INCR") redisCounter++;
      throw new Error("Simulated lost acknowledgement after target commit");
    }
    if (targetMarkers.has(opId)) return { opId, applied: true, duplicateSkipped: true };
    targetMarkers.add(opId);
    if (cmd[0] === "INCR") redisCounter++;
    return { opId, applied: true, duplicateSkipped: false };
  };

  const fl = await flushBridgeToTargetNode(nid, "nd_tgt", oid, { sender: flakySender });
  assert.equal(redisCounter, 1);
  assert.equal(fl.duplicatesSkipped, 1);
  assert.equal(calls, 2);

  const nid2 = "nd_fi3_expired";
  await activateBridge({ logicalNodeId: nid2, ownerId: oid, encryptedUri: null, policy: "memory_only", seedFromSnapshot: false });
  await handleBridgeCommand(nid2, oid, { type: "redis_cmd", db: 0, cmd: ["INCR", "balance"], role: "readwrite" });

  await assert.rejects(
    () => flushBridgeToTargetNode(nid2, "nd_tgt", oid, {
      markerTtlSec: 60,
      nowFn: () => Date.now(),
      sender: async () => { throw Object.assign(new Error("crash"), { code: "STALE_EPOCH" }); }
    }),
    (e) => e.code === "BRIDGE_REPLAY_FAILED"
  );

  let secondSendCalled = false;
  await assert.rejects(
    () => flushBridgeToTargetNode(nid2, "nd_tgt", oid, {
      markerTtlSec: 60,
      nowFn: () => Date.now() + 2 * 3600 * 1000,
      sender: async () => { secondSendCalled = true; return { applied: true }; }
    }),
    (e) => e.code === "DEDUP_MARKER_EXPIRED_UNCERTAIN"
  );
  assert.equal(secondSendCalled, false);
  deactivateBridge(nid2);
});

test("FI-5: Hub crash immediately after route flip (status=switching) finalizes route & cleans applied ops on startup", async () => {
  const origDbDesc = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origFind = BridgeState.find;
  const origUpdState = BridgeState.updateOne;
  const origCount = BridgeOpLog.countDocuments;
  const origDel = BridgeOpLog.deleteMany;
  const origNodeUpd = Node.updateOne;

  let persistedTarget = null;
  let cleanedApplied = false;
  let completedState = false;
  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 1 }, configurable: true });
    BridgeState.find = () => ({
      lean: async () => [{
        _id: "bs_1", ownerId: "own_sw", logicalNodeId: "nd_sw_1",
        status: "switching", targetNodeId: "nd_standby_1", checkpointSeq: 12, nextSeq: 12, durable: true
      }]
    });
    BridgeOpLog.countDocuments = async () => 0;
    Node.updateOne = async (_q, upd) => { persistedTarget = upd.$set && upd.$set["failover.activeTargetNodeId"]; return { modifiedCount: 1 }; };
    BridgeOpLog.deleteMany = async (q) => { if (q.logicalNodeId === "nd_sw_1" && q.seq.$lte === 12) cleanedApplied = true; return { deletedCount: 12 }; };
    BridgeState.updateOne = async (_q, upd) => { if (upd.$set && upd.$set.status === "completed") completedState = true; return { modifiedCount: 1 }; };

    const rec = await rehydrateBridgesOnStartup();
    assert.equal(rec.finalizedSwitching, 1);
    assert.equal(persistedTarget, "nd_standby_1");
    assert.equal(cleanedApplied, true);
    assert.equal(completedState, true);
    assert.equal(isBridging("nd_sw_1"), false);
  } finally {
    if (origDbDesc) Object.defineProperty(BridgeState, "db", origDbDesc); else delete BridgeState.db;
    BridgeState.find = origFind;
    BridgeState.updateOne = origUpdState;
    BridgeOpLog.countDocuments = origCount;
    BridgeOpLog.deleteMany = origDel;
    Node.updateOne = origNodeUpd;
  }
});

test("FI-6 & FI-7: Concurrent mutations during SCAN mark snapshot inconsistent & block strict restore; multi-shard Cluster snapshot rejected", async () => {
  const origNodeFindOne = Node.findOne;
  const origNodeUpd = Node.updateOne;
  const origSnapUpd = NodeSnapshot.findOneAndUpdate;
  const origChunkUpd = NodeSnapshotChunk.findOneAndUpdate;
  const origChunkDistinct = NodeSnapshotChunk.distinct;
  const origManCreate = NodeSnapshotManifest.create;
  const origManUpd = NodeSnapshotManifest.updateOne;
  const origSnapFind = NodeSnapshot.find;
  const origManFindOne = NodeSnapshotManifest.findOne;
  const origManDbDesc = Object.getOwnPropertyDescriptor(NodeSnapshotManifest, "db");

  let overviewCalls = 0;
  let capturedManifestPatch = null;
  let mockIsCluster = false;
  let mockMasters = 1;

  // Fake live agent WS responding to overview & db_export
  const nid = "nd_fi6_node";
  const oid = "own_fi6";
  const fakeRec = {
    nodeId: nid, ownerId: oid, healthy: true, pending: new Map(), pendingBytes: 0,
    lastRedis: { dbs: [{ db: 0, keys: 1 }] },
    ws: {
      readyState: 1, bufferedAmount: 0,
      send(raw) {
        const msg = JSON.parse(raw);
        const p = fakeRec.pending.get(msg.reqId);
        if (!p) return;
        fakeRec.pending.delete(msg.reqId);
        clearTimeout(p.timer);
        if (msg.op === "overview") {
          overviewCalls++;
          // Simulate concurrent writes between pre-overview (writes=10) and post-overview (writes=15)!
          p.resolve({
            isCluster: mockIsCluster, clusterMasterCount: mockMasters, configuredDbCount: 32,
            dbs: [{ db: 0, keys: 1 }],
            stats: { writes: overviewCalls === 1 ? 10 : 15, deletes: 0 }
          });
        } else if (msg.op === "db_export") {
          p.resolve({
            db: 0, nextCursor: "0", hasMore: false, count: 1, totalBytes: 32, skippedCount: 0,
            records: [{ key: "k1", type: "string", ttl: -1, pttl: -1, value: "v1" }]
          });
        }
      }
    }
  };
  activeNodes.set(nid, fakeRec);

  try {
    Node.findOne = () => ({ lean: async () => ({ nodeId: nid, ownerId: oid, runtimeType: "termux", dbMeta: { "0": { name: "Primary" } }, failover: { epoch: 2 } }) });
    Node.updateOne = async () => ({ modifiedCount: 1 });
    NodeSnapshot.findOneAndUpdate = async () => ({});
    NodeSnapshotChunk.findOneAndUpdate = async () => ({});
    NodeSnapshotChunk.distinct = async () => [];
    NodeSnapshotManifest.create = async () => ({});
    NodeSnapshotManifest.updateOne = async (_q, upd) => { capturedManifestPatch = upd.$set; return { modifiedCount: 1 }; };

    // FI-6: Concurrent writes detected -> snapshot marked inconsistent_concurrent_snapshot!
    const snap = await captureNodeSnapshot(nid, oid, { sourceNodeId: nid, silent: true });
    assert.equal(snap.concurrentMutationsDetected, true);
    assert.equal(snap.state, "inconsistent_concurrent_snapshot");
    assert.equal(capturedManifestPatch.state, "inconsistent_concurrent_snapshot");

    // Strict restore MUST block inconsistent_concurrent_snapshot!
    Object.defineProperty(NodeSnapshotManifest, "db", { value: { readyState: 1 }, configurable: true });
    NodeSnapshot.find = () => ({ sort: () => ({ lean: async () => [{ logicalNodeId: nid, dbIndex: 0, generationId: snap.generationId, complete: true, chunkCount: 1 }] }) });
    NodeSnapshotManifest.findOne = () => ({ lean: async () => ({ generationId: snap.generationId, state: "inconsistent_concurrent_snapshot", concurrentMutationsDetected: true, expectedChunkCount: 1, storedChunkCount: 1 }) });
    await assert.rejects(
      () => restoreSnapshotToTarget(nid, "nd_standby", oid, { strict: true }),
      (e) => e.statusCode === 409 && e.snapshotState === "inconsistent_concurrent_snapshot"
    );

    // FI-7: Multi-shard Redis Cluster (3 masters) MUST fail explicitly with CLUSTER_SHARD_COVERAGE_INCOMPLETE!
    mockIsCluster = true;
    mockMasters = 3;
    overviewCalls = 0;
    await assert.rejects(
      () => captureNodeSnapshot(nid, oid, { sourceNodeId: nid, silent: true }),
      (e) => e.statusCode === 422 && e.code === "CLUSTER_SHARD_COVERAGE_INCOMPLETE"
    );
  } finally {
    activeNodes.delete(nid);
    Node.findOne = origNodeFindOne;
    Node.updateOne = origNodeUpd;
    NodeSnapshot.findOneAndUpdate = origSnapUpd;
    NodeSnapshotChunk.findOneAndUpdate = origChunkUpd;
    NodeSnapshotChunk.distinct = origChunkDistinct;
    NodeSnapshotManifest.create = origManCreate;
    NodeSnapshotManifest.updateOne = origManUpd;
    NodeSnapshot.find = origSnapFind;
    NodeSnapshotManifest.findOne = origManFindOne;
    if (origManDbDesc) Object.defineProperty(NodeSnapshotManifest, "db", origManDbDesc); else delete NodeSnapshotManifest.db;
  }
});

test("FI-4 & FI-10: BridgeAppliedOp/aborted schemas exist & Hub restart rehydrates pending GitHub rotation", async () => {
  assert.ok(BridgeAppliedOp.schema.path("opId"));
  assert.ok(BridgeOpLog.schema.path("state").enumValues.includes("aborted"));

  const origFind = GithubWorkflowRun.find;
  const origDistinct = Node.distinct;
  try {
    GithubWorkflowRun.find = (q) => ({
      lean: async () => (q && q.status === "rotating")
        ? [{ ownerId: "owner_rot_1", runnerNodeId: "nd_ghr_old", canonicalNodeId: "nd_gh_canon", startedAt: new Date() }]
        : []
    });
    Node.distinct = async () => [];
    await initGithubOrchestrator();
    const rotMap = _getPendingRotationsForTest();
    assert.ok(rotMap.has("owner_rot_1"));
    assert.equal(rotMap.get("owner_rot_1").retiringNodeId, "nd_ghr_old");
    rotMap.delete("owner_rot_1");
  } finally {
    GithubWorkflowRun.find = origFind;
    Node.distinct = origDistinct;
  }
});
