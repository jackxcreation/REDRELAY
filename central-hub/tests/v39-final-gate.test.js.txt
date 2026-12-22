"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BridgeState, BridgeOpLog, Node, GithubWorkflowRun, User, NodeSnapshot, NodeSnapshotManifest } = require("../src/models");
const { rehydrateBridgesOnStartup, isBridging, deactivateBridge, assertDbUpdateMatched } = require("../src/bridge-buffer");
const { onGithubNodeOnline, handleGithubRunnerOffline } = require("../src/github-orchestrator");
const { activeNodes, setNodeFailoverRoute, getNodeFailoverRoute } = require("../src/relay");
const { encryptSecret } = require("../src/utils/crypto");

function makeMockOnlineNode(nodeId, ownerId, responder) {
  return {
    nodeId,
    ownerId,
    healthy: true,
    pendingBytes: 0,
    pending: new Map(),
    ws: {
      readyState: 1,
      bufferedAmount: 0,
      send(raw, cb) {
        if (typeof cb === "function") cb();
        const msg = JSON.parse(raw);
        setImmediate(() => {
          const rec = activeNodes.get(nodeId);
          const p = rec && rec.pending.get(msg.reqId);
          if (p) { clearTimeout(p.timer); rec.pending.delete(msg.reqId); p.resolve(responder(msg)); }
        });
      }
    }
  };
}

test("v3.9 PART 1 (P0): GitHub WS disconnect marks `disconnected` (NOT terminated); disconnected unfenced prev runner is hub-fenced on manual reattach so live runner promotes; API `completed` or physical fence also permit safe handover", async () => {
  const origNodeFindOne = Node.findOne;
  const origNodeFind = Node.find;
  const origNodeUpd = Node.updateOne;
  const origUserFindById = User.findById;
  const origRunFindOne = GithubWorkflowRun.findOne;
  const origRunUpdMany = GithubWorkflowRun.updateMany;
  const origRunUpdOne = GithubWorkflowRun.updateOne;
  const origRunFindOneAndUpd = GithubWorkflowRun.findOneAndUpdate;
  const origSnapFind = NodeSnapshot.find;
  const origBridgeDb = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origFetch = global.fetch;
  const oid = "owner_v39_gh";

  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 0 }, configurable: true });
    const patEnc = encryptSecret("ghp_v39_verify_token_123456");

    // 1. Verify handleGithubRunnerOffline sets `disconnected` + terminationConfirmed:false (NEVER `ended`!)
    const offlinePatches = [];
    GithubWorkflowRun.updateMany = async (_q, u) => { offlinePatches.push(u.$set); return { modifiedCount: 1 }; };
    Node.findOne = () => ({ lean: async () => null });
    Node.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });
    await handleGithubRunnerOffline({ nodeId: "nd_gh_old", ownerId: oid, lastRedis: { totalKeys: 10 } }, null, "ws_drop");
    assert.ok(offlinePatches.some((p) => p.status === "disconnected" && p.terminationConfirmed === false));
    assert.equal(offlinePatches.some((p) => p.status === "ended"), false);

    // Setup handover fixtures
    const docs = {
      nd_gh_canon: { nodeId: "nd_gh_canon", deviceId: "gh_cloud_canonical", ownerId: oid, nodeName: "GitHub Cloud", runtimeType: "github", failover: { epoch: 2 }, cloudMeta: { isCanonical: true } },
      nd_gh_new: { nodeId: "nd_gh_new", deviceId: "gh_slot_b", ownerId: oid, runtimeType: "github", isEphemeralSlot: true, cloudMeta: { provider: "github", workflowRunId: "wf_new" } },
      nd_gh_old: { nodeId: "nd_gh_old", deviceId: "gh_slot_a", ownerId: oid, runtimeType: "github", isEphemeralSlot: true, failover: { epoch: 2, writeFenced: false, fencedEpoch: 0, fencedServerConfirmed: false } }
    };
    Node.findOne = (q) => { const v = docs[q.nodeId] || (q.deviceId === "gh_cloud_canonical" ? docs.nd_gh_canon : null); const p = Promise.resolve(v); p.lean = async () => v; return p; };
    Node.find = () => ({ lean: async () => [] });
    Node.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });
    User.findById = () => ({ lean: async () => ({ _id: oid, githubIntegration: { connected: true, repoOwner: "octo", repoName: "rr-runner", tokenEnc: patEnc, bridgeEnabled: false } }) });
    GithubWorkflowRun.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });
    GithubWorkflowRun.findOneAndUpdate = async () => ({ _id: "r_new" });
    NodeSnapshot.find = () => ({ sort: () => ({ lean: async () => [] }) });

    let prevRunDoc = null;
    GithubWorkflowRun.findOne = () => ({ sort: () => ({ lean: async () => prevRunDoc }) });

    const runHandoverCase = async () => {
      deactivateBridge("nd_gh_canon");
      setNodeFailoverRoute("nd_gh_canon", "nd_gh_old", oid, "github_active_workflow");
      activeNodes.set("nd_gh_new", makeMockOnlineNode("nd_gh_new", oid, () => ({ result: "PONG" })));
      return onGithubNodeOnline({ nodeId: "nd_gh_new", ownerId: oid });
    };

    // 2. v9.8: disconnected unfenced prev runner is hub-fenced (revoked +
    // retiredByBlueGreen blocks reconnect) so the live manual runner promotes
    // instead of being orphaned behind a stale pointer after a hub restart.
    prevRunDoc = { _id: "r1", ownerId: oid, runnerNodeId: "nd_gh_old", status: "ended", terminationConfirmed: false, githubRunId: "" };
    const rLocalEnded = await runHandoverCase();
    assert.equal(rLocalEnded.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");

    // 3. GitHub API returns `in_progress` for disconnected prev -> hub-fence + promote (prev can never reconnect).
    prevRunDoc = { _id: "r2", ownerId: oid, runnerNodeId: "nd_gh_old", status: "disconnected", terminationConfirmed: false, repo: "octo/rr-runner", githubRunId: "777001" };
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 777001, status: "in_progress", repository: { full_name: "octo/rr-runner" } }) });
    const rInProg = await runHandoverCase();
    assert.equal(rInProg.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");

    // 4. GitHub API returns `queued` -> hub-fence + promote.
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 777001, status: "queued", repository: { full_name: "octo/rr-runner" } }) });
    const rQueued = await runHandoverCase();
    assert.equal(rQueued.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");

    // 5. Mismatched run ID -> still hub-fence + promote (fence does not rely on API match).
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 999999, status: "completed", repository: { full_name: "octo/rr-runner" } }) });
    const rMismatch = await runHandoverCase();
    assert.equal(rMismatch.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");

    // 6. GitHub API returns `completed` for the EXACT matching runId + repo -> PERMITS safe handover!
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 777001, status: "completed", conclusion: "success", repository: { full_name: "octo/rr-runner" } }) });
    const rCompleted = await runHandoverCase();
    assert.equal(rCompleted.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");

    // 7. Confirmed physical server-side fence on prevRunnerId ALSO permits safe handover without GitHub API!
    prevRunDoc = null;
    docs.nd_gh_old.failover = { epoch: 2, writeFenced: true, fencedEpoch: 2, fencedServerConfirmed: true };
    const rFenced = await runHandoverCase();
    assert.equal(rFenced.ok, true);
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_new");
  } finally {
    activeNodes.delete("nd_gh_new");
    deactivateBridge("nd_gh_canon");
    setNodeFailoverRoute("nd_gh_canon", null, oid);
    if (origBridgeDb) Object.defineProperty(BridgeState, "db", origBridgeDb); else delete BridgeState.db;
    Node.findOne = origNodeFindOne;
    Node.find = origNodeFind;
    Node.updateOne = origNodeUpd;
    User.findById = origUserFindById;
    GithubWorkflowRun.findOne = origRunFindOne;
    GithubWorkflowRun.updateMany = origRunUpdMany;
    GithubWorkflowRun.updateOne = origRunUpdOne;
    GithubWorkflowRun.findOneAndUpdate = origRunFindOneAndUpd;
    NodeSnapshot.find = origSnapFind;
    global.fetch = origFetch;
  }
});

test("v3.9 PART 2 & 3 (P0/P1): Switching recovery & GitHub route callbacks reject null/undefined/unacked/0-matched MongoDB updates, preserve OpLog, & fail closed when MongoDB unavailable at startup", async () => {
  // Strict assertDbUpdateMatched edge cases including empty object {}
  assert.throws(() => assertDbUpdateMatched(null, "t"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched(undefined, "t"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched({}, "t"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched({ acknowledged: false, matchedCount: 1 }, "t"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched({ acknowledged: true, matchedCount: 0 }, "t"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");

  const origBridgeDb = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origNodeDb = Object.getOwnPropertyDescriptor(Node, "db");
  const origBsFind = BridgeState.find;
  const origBsUpd = BridgeState.updateOne;
  const origOpCount = BridgeOpLog.countDocuments;
  const origOpDel = BridgeOpLog.deleteMany;
  const origNodeUpd = Node.updateOne;
  const origNodeFindOne = Node.findOne;
  const origNodeFind = Node.find;
  const origUserFindById = User.findById;
  const origSnapFind = NodeSnapshot.find;
  const origRunUpdMany = GithubWorkflowRun.updateMany;

  try {
    // 1. PART 3 (P1): Primary MongoDB unavailable at startup MUST throw 503 BRIDGE_STORAGE_UNAVAILABLE!
    Object.defineProperty(BridgeState, "db", { value: { readyState: 0 }, configurable: true });
    await assert.rejects(() => rehydrateBridgesOnStartup(), (e) => e.statusCode === 503 && e.code === "BRIDGE_STORAGE_UNAVAILABLE");

    // 2. PART 3 (P1): BridgeOpLog count query rejects during switching recovery -> MUST throw (fail closed)!
    Object.defineProperty(BridgeState, "db", { value: { readyState: 1 }, configurable: true });
    Object.defineProperty(Node, "db", { value: { readyState: 0 }, configurable: true });
    BridgeState.find = () => ({
      lean: async () => [{ _id: "sw_err_1", ownerId: "o1", logicalNodeId: "nd_sw_q", targetNodeId: "nd_tgt", status: "switching", durable: true, policy: "memory_only", nextSeq: 3, checkpointSeq: 3 }]
    });
    BridgeOpLog.countDocuments = async () => { throw new Error("OpLog query failed"); };
    await assert.rejects(() => rehydrateBridgesOnStartup(), /OpLog query failed/);

    // 3. PART 2A (P0): Node.updateOne returns null / undefined / acknowledged:false / matchedCount:0 -> OpLog MUST NOT be deleted & BridgeState MUST NOT complete!
    for (const badRes of [null, undefined, { acknowledged: false }, { acknowledged: true, matchedCount: 0 }]) {
      deactivateBridge("nd_sw_bad");
      let delCalled = false;
      let completedCalled = false;
      BridgeState.find = () => ({
        lean: async () => [{ _id: "sw_bad", ownerId: "o1", logicalNodeId: "nd_sw_bad", targetNodeId: "nd_tgt", status: "switching", durable: true, policy: "memory_only", nextSeq: 4, checkpointSeq: 4 }]
      });
      BridgeOpLog.countDocuments = async () => 0;
      Node.updateOne = async () => badRes;
      BridgeOpLog.deleteMany = async () => { delCalled = true; return { deletedCount: 4 }; };
      BridgeState.updateOne = async () => { completedCalled = true; return { acknowledged: true, matchedCount: 1 }; };

      const r = await rehydrateBridgesOnStartup();
      assert.equal(r.finalizedSwitching, 0);
      assert.equal(delCalled, false);
      assert.equal(completedCalled, false);
      assert.equal(isBridging("nd_sw_bad"), true);
      deactivateBridge("nd_sw_bad");
    }

    // 4. PART 2A (P0): Route update succeeds but OpLog deleteMany fails -> BridgeState MUST NOT be marked completed!
    let completedAfterDelFail = false;
    BridgeState.find = () => ({
      lean: async () => [{ _id: "sw_delfail", ownerId: "o1", logicalNodeId: "nd_sw_delfail", targetNodeId: "nd_tgt", status: "switching", durable: true, policy: "memory_only", nextSeq: 4, checkpointSeq: 4 }]
    });
    BridgeOpLog.countDocuments = async () => 0;
    Node.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });
    BridgeOpLog.deleteMany = async () => { throw new Error("OpLog delete failed"); };
    BridgeState.updateOne = async () => { completedAfterDelFail = true; return { acknowledged: true, matchedCount: 1 }; };
    await assert.rejects(() => rehydrateBridgesOnStartup(), /OpLog delete failed/);
    assert.equal(completedAfterDelFail, false);

    // 5. PART 2B (P0): GitHub handover — canonical route succeeds, routed logical node update returns matchedCount:0 -> routed RAM route NEVER switches!
    const oid = "owner_v39_rt";
    Object.defineProperty(BridgeState, "db", { value: { readyState: 0 }, configurable: true });
    const docs = {
      nd_gh_canon: { nodeId: "nd_gh_canon", deviceId: "gh_cloud_canonical", ownerId: oid, nodeName: "GH", runtimeType: "github", failover: { epoch: 1 }, cloudMeta: { isCanonical: true } },
      nd_gh_new: { nodeId: "nd_gh_new", deviceId: "gh_slot_a", ownerId: oid, runtimeType: "github", isEphemeralSlot: true, cloudMeta: { provider: "github", workflowRunId: "wf_rt" } },
      nd_phone_1: { nodeId: "nd_phone_1", ownerId: oid, runtimeType: "termux", failover: { activeTargetNodeId: "nd_gh_canon" } }
    };
    Node.findOne = (q) => { const v = docs[q.nodeId] || (q.deviceId === "gh_cloud_canonical" ? docs.nd_gh_canon : null); const p = Promise.resolve(v); p.lean = async () => v; return p; };
    Node.find = () => ({ lean: async () => [docs.nd_phone_1] });
    User.findById = () => ({ lean: async () => ({ _id: oid, githubIntegration: { bridgeEnabled: false } }) });
    NodeSnapshot.find = () => ({ sort: () => ({ lean: async () => [] }) });
    GithubWorkflowRun.updateMany = async () => ({ modifiedCount: 1 });
    Node.updateOne = async (q) => {
      if (q.nodeId === "nd_phone_1") return { acknowledged: true, matchedCount: 0 };
      return { acknowledged: true, matchedCount: 1 };
    };

    setNodeFailoverRoute("nd_phone_1", "nd_old_target", oid, "pre_existing");
    activeNodes.set("nd_gh_new", makeMockOnlineNode("nd_gh_new", oid, () => ({ result: "PONG" })));
    const hoRes = await onGithubNodeOnline({ nodeId: "nd_gh_new", ownerId: oid });
    assert.equal(hoRes.ok, false);
    assert.equal(hoRes.code, "BRIDGE_CHECKPOINT_FAILED");
    // Routed logical node RAM route MUST remain untouched!
    assert.equal(getNodeFailoverRoute("nd_phone_1").targetNodeId, "nd_old_target");
    activeNodes.delete("nd_gh_new");
    deactivateBridge("nd_gh_canon");
    deactivateBridge("nd_phone_1");
    setNodeFailoverRoute("nd_gh_canon", null, oid);
    setNodeFailoverRoute("nd_phone_1", null, oid);
  } finally {
    if (origBridgeDb) Object.defineProperty(BridgeState, "db", origBridgeDb); else delete BridgeState.db;
    if (origNodeDb) Object.defineProperty(Node, "db", origNodeDb); else delete Node.db;
    BridgeState.find = origBsFind;
    BridgeState.updateOne = origBsUpd;
    BridgeOpLog.countDocuments = origOpCount;
    BridgeOpLog.deleteMany = origOpDel;
    Node.updateOne = origNodeUpd;
    Node.findOne = origNodeFindOne;
    Node.find = origNodeFind;
    User.findById = origUserFindById;
    NodeSnapshot.find = origSnapFind;
    GithubWorkflowRun.updateMany = origRunUpdMany;
  }
});


