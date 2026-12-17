"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { BridgeState, BridgeOpLog, Node, GithubWorkflowRun, User, DistributedLock } = require("../src/models");
const { flushBridgeToTargetNode, rehydrateBridgesOnStartup, isBridging, deactivateBridge, assertDbUpdateMatched } = require("../src/bridge-buffer");
const { migrateOrFailoverNode } = require("../src/failover");
const { onGithubNodeOnline } = require("../src/github-orchestrator");
const { activeNodes, setNodeFailoverRoute, getNodeFailoverRoute } = require("../src/relay");

test("v3.8 P0: Durable bridge flush fails closed with 503 when MongoDB disconnects (NEVER treats queue as empty or deactivates bridge)", async () => {
  const origDbDesc = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origFind = BridgeState.find;
  const origCount = BridgeOpLog.countDocuments;
  const origLockDb = Object.getOwnPropertyDescriptor(DistributedLock, "db");
  const nid = "nd_v38_durable_dc";
  const oid = "owner_v38";
  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 1 }, configurable: true });
    Object.defineProperty(DistributedLock, "db", { value: { readyState: 0 }, configurable: true });
    BridgeState.find = () => ({
      lean: async () => [{
        _id: "bs_v38_1", ownerId: oid, logicalNodeId: nid,
        durable: true, policy: "memory_only", mode: "primary_durable",
        status: "active", nextSeq: 5, flushedSeq: 0, pendingCount: 5, pendingBytes: 200
      }]
    });
    BridgeOpLog.countDocuments = async () => 5;

    const reh = await rehydrateBridgesOnStartup();
    assert.equal(reh.rehydrated, 1);
    assert.equal(isBridging(nid), true);

    // Simulate MongoDB primary disconnect right before flush on this durable bridge!
    Object.defineProperty(BridgeState, "db", { value: { readyState: 0 }, configurable: true });

    await assert.rejects(
      () => flushBridgeToTargetNode(nid, "nd_tgt", oid, { sender: async () => ({ applied: true }) }),
      (err) => err.statusCode === 503 && err.code === "BRIDGE_STORAGE_UNAVAILABLE"
    );
    // Bridge MUST still remain active (NOT deactivated!)
    assert.equal(isBridging(nid), true);
  } finally {
    deactivateBridge(nid);
    if (origDbDesc) Object.defineProperty(BridgeState, "db", origDbDesc); else delete BridgeState.db;
    if (origLockDb) Object.defineProperty(DistributedLock, "db", origLockDb); else delete DistributedLock.db;
    BridgeState.find = origFind;
    BridgeOpLog.countDocuments = origCount;
  }
});

test("v3.8 P1: rehydrateBridgesOnStartup throws on BridgeState.find error & assertDbUpdateMatched rejects null/undefined", async () => {
  assert.throws(() => assertDbUpdateMatched(null, "test_null"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched(undefined, "test_undef"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched({ acknowledged: false }, "test_unack"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");
  assert.throws(() => assertDbUpdateMatched({ acknowledged: true, matchedCount: 0 }, "test_zero"), (e) => e.code === "BRIDGE_CHECKPOINT_FAILED");

  const origDbDesc = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origFind = BridgeState.find;
  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 1 }, configurable: true });
    BridgeState.find = () => ({ lean: async () => { throw new Error("Simulated Mongo primary stepdown on find"); } });
    await assert.rejects(() => rehydrateBridgesOnStartup(), /Simulated Mongo primary stepdown/);
  } finally {
    if (origDbDesc) Object.defineProperty(BridgeState, "db", origDbDesc); else delete BridgeState.db;
    BridgeState.find = origFind;
  }
});

test("v3.8 P0: Failover checks PHYSICAL currentSource fence proof (not stale primary writeFenced) & requires strict serverFenced===true", async () => {
  const origNodeFindOne = Node.findOne;
  const origNodeUpd = Node.updateOne;
  const origLockCreate = DistributedLock.create;
  const origLockDel = DistributedLock.deleteOne;
  const origLockDelMany = DistributedLock.deleteMany;
  const origLockDb = Object.getOwnPropertyDescriptor(DistributedLock, "db");

  const oid = "owner_v38_fo";
  const nodeDocs = {
    nd_prim_1: {
      nodeId: "nd_prim_1", ownerId: oid, nodeName: "Primary", revoked: false,
      failover: { enabled: true, epoch: 2, writeFenced: true, fencedEpoch: 2, fencedServerConfirmed: true, activeTargetNodeId: "nd_sb_a" }
    },
    nd_sb_a: {
      nodeId: "nd_sb_a", ownerId: oid, nodeName: "Standby A", revoked: false,
      failover: { enabled: true, epoch: 2, writeFenced: false, fencedEpoch: 0, fencedServerConfirmed: false }
    },
    nd_sb_b: {
      nodeId: "nd_sb_b", ownerId: oid, nodeName: "Standby B", revoked: false,
      failover: { enabled: true, epoch: 1, writeFenced: false, fencedEpoch: 0, fencedServerConfirmed: false }
    }
  };

  const makeMockNode = (nodeId, responder) => ({
    nodeId,
    ownerId: oid,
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
  });

  try {
    Object.defineProperty(DistributedLock, "db", { value: { readyState: 0 }, configurable: true });
    DistributedLock.create = async (d) => d;
    DistributedLock.deleteOne = async () => ({ deletedCount: 1 });
    DistributedLock.deleteMany = async () => ({ deletedCount: 0 });
    Node.findOne = (q) => { const v = nodeDocs[q.nodeId] || null; const p = Promise.resolve(v); p.lean = async () => v; return p; };
    Node.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });

    setNodeFailoverRoute("nd_prim_1", "nd_sb_a", oid, "first_failover");
    activeNodes.set("nd_sb_b", makeMockNode("nd_sb_b", () => ({ result: "PONG" })));

    // 1. Physical source nd_sb_a is offline & unfenced -> MUST fail closed 409 SOURCE_UNREACHABLE_UNFENCED (ignoring primary writeFenced:true!)
    await assert.rejects(
      () => migrateOrFailoverNode({ logicalNodeId: "nd_prim_1", ownerId: oid, targetNodeId: "nd_sb_b", reason: "second_failover" }),
      (e) => e.statusCode === 409 && e.code === "SOURCE_UNREACHABLE_UNFENCED"
    );

    // 2. Online nd_sb_a returning permissive set_epoch ack WITHOUT serverFenced:true -> MUST reject 503 SOURCE_FENCE_UNCONFIRMED!
    activeNodes.set("nd_sb_a", makeMockNode("nd_sb_a", (msg) => ({ epoch: msg.epoch, writeFenced: true })));
    await assert.rejects(
      () => migrateOrFailoverNode({ logicalNodeId: "nd_prim_1", ownerId: oid, targetNodeId: "nd_sb_b", reason: "strict_ack_test" }),
      (e) => e.statusCode === 503 && e.code === "SOURCE_FENCE_UNCONFIRMED"
    );
  } finally {
    activeNodes.delete("nd_sb_a");
    activeNodes.delete("nd_sb_b");
    setNodeFailoverRoute("nd_prim_1", null, oid);
    if (origLockDb) Object.defineProperty(DistributedLock, "db", origLockDb); else delete DistributedLock.db;
    DistributedLock.create = origLockCreate;
    DistributedLock.deleteOne = origLockDel;
    DistributedLock.deleteMany = origLockDelMany;
    Node.findOne = origNodeFindOne;
    Node.updateOne = origNodeUpd;
  }
});

test("v3.8 P0: GitHub handover aborts when previous runner is disconnected without verified fencing or GitHub job completion", async () => {
  const origNodeFindOne = Node.findOne;
  const origNodeFind = Node.find;
  const origNodeUpd = Node.updateOne;
  const origUserFindById = User.findById;
  const origRunFindOne = GithubWorkflowRun.findOne;
  const origBridgeDb = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const oid = "owner_gh_v38";

  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 0 }, configurable: true });
    const docs = {
      nd_gh_canon: { nodeId: "nd_gh_canon", deviceId: "gh_cloud_canonical", ownerId: oid, runtimeType: "github", failover: { epoch: 2 }, cloudMeta: { isCanonical: true } },
      nd_gh_new: { nodeId: "nd_gh_new", deviceId: "gh_slot_b", ownerId: oid, runtimeType: "github", isEphemeralSlot: true, cloudMeta: { provider: "github", workflowRunId: "wf_new" } },
      nd_gh_old: { nodeId: "nd_gh_old", deviceId: "gh_slot_a", ownerId: oid, runtimeType: "github", isEphemeralSlot: true, failover: { epoch: 2, writeFenced: false, fencedServerConfirmed: false } }
    };
    Node.findOne = (q) => { const v = docs[q.nodeId] || (q.deviceId === "gh_cloud_canonical" ? docs.nd_gh_canon : null); const p = Promise.resolve(v); p.lean = async () => v; return p; };
    Node.find = () => ({ lean: async () => [] });
    Node.updateOne = async () => ({ acknowledged: true, matchedCount: 1 });
    User.findById = () => ({ lean: async () => ({ _id: oid, githubIntegration: { bridgeEnabled: false } }) });
    GithubWorkflowRun.findOne = () => ({ sort: () => ({ lean: async () => ({ _id: "r_old", runnerNodeId: "nd_gh_old", status: "running", githubRunId: "" }) }) });

    setNodeFailoverRoute("nd_gh_canon", "nd_gh_old", oid, "github_active_workflow");
    activeNodes.set("nd_gh_new", {
      nodeId: "nd_gh_new",
      ownerId: oid,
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
            const rec = activeNodes.get("nd_gh_new");
            const p = rec && rec.pending.get(msg.reqId);
            if (p) { clearTimeout(p.timer); rec.pending.delete(msg.reqId); p.resolve({ result: "PONG" }); }
          });
        }
      }
    });

    await onGithubNodeOnline({ nodeId: "nd_gh_new", ownerId: oid });
    assert.equal(getNodeFailoverRoute("nd_gh_canon").targetNodeId, "nd_gh_old");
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
  }
});
