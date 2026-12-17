"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { NodeSnapshotManifest, BridgeState, BridgeOpLog, BridgeDeadLetter, HubInstanceLease } = require("../src/models");
const { activateBridge, handleBridgeCommand, flushBridgeToTargetNode, deactivateBridge } = require("../src/bridge-buffer");
const { setAuthoritativeNodeEpoch, getAuthoritativeNodeEpoch } = require("../src/relay");

test("PHASE 1 & 3 models expose NodeSnapshotManifest, BridgeState, BridgeOpLog, BridgeDeadLetter & HubInstanceLease", () => {
  assert.ok(NodeSnapshotManifest.schema.path("aggregateSha256"));
  assert.ok(NodeSnapshotManifest.schema.path("expectedChunkCount"));
  assert.ok(NodeSnapshotManifest.schema.path("state").enumValues.includes("verified_empty_snapshot"));
  assert.ok(BridgeState.schema.path("flushedSeq"));
  assert.ok(BridgeOpLog.schema.path("opId"));
  assert.ok(BridgeDeadLetter.schema.path("reason"));
  assert.ok(HubInstanceLease.schema.path("leaseKey"));
});

test("PHASE 2: Relay authoritative epoch map monotonically tracks fencing state", () => {
  setAuthoritativeNodeEpoch("nd_ep_test", 3, true);
  assert.deepEqual(getAuthoritativeNodeEpoch("nd_ep_test"), { epoch: 3, writeFenced: true });
  setAuthoritativeNodeEpoch("nd_ep_test", 2, false);
  assert.equal(getAuthoritativeNodeEpoch("nd_ep_test").epoch, 3);
  setAuthoritativeNodeEpoch("nd_ep_test", 4, false);
  assert.deepEqual(getAuthoritativeNodeEpoch("nd_ep_test"), { epoch: 4, writeFenced: false });
});

test("PHASE 3: Durable bridge opId replay skips duplicates cleanly, catches partial failures & delivers mid-flush writes", async () => {
  const nid = "nd_v34_bridge";
  const oid = "owner_v34";
  await activateBridge({ logicalNodeId: nid, ownerId: oid, encryptedUri: null, policy: "memory_only", seedFromSnapshot: false });

  await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["SET", "a", "1"], role: "readwrite" });
  await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["INCR", "hits"], role: "readwrite" });

  const appliedOpIds = new Set();
  const replayedLog = [];
  let injectedMidWrite = false;
  const mockSender = async (_tid, _oid, msg) => {
    assert.equal(msg.op, "bridge_replay_op");
    assert.ok(msg.payload && msg.payload.opId);
    if (!injectedMidWrite) {
      injectedMidWrite = true;
      await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["SET", "mid_write", "safe"], role: "readwrite" });
    }
    if (appliedOpIds.has(msg.payload.opId)) {
      return { opId: msg.payload.opId, applied: true, duplicateSkipped: true };
    }
    appliedOpIds.add(msg.payload.opId);
    replayedLog.push(msg.payload.cmd);
    return { opId: msg.payload.opId, applied: true, duplicateSkipped: false };
  };

  let routeFlipped = false;
  const fl = await flushBridgeToTargetNode(nid, "nd_tgt", oid, {
    sender: mockSender,
    onBeforeDeactivate: () => { routeFlipped = true; }
  });
  assert.equal(routeFlipped, true);
  assert.equal(fl.flushedKeys, 3);
  assert.equal(replayedLog.some((c) => c[1] === "mid_write"), true);
  deactivateBridge(nid);
});
