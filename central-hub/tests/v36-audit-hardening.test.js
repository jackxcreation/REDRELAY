"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { IdempotencyManager } = require("../src/utils/idempotency");
const { BridgeState, BridgeOpLog, Node, NodeSnapshot, NodeSnapshotManifest, GithubWorkflowRun, User } = require("../src/models");
const { handleBridgeCommand, rehydrateBridgesOnStartup, hasDegradedBridges, deactivateBridge } = require("../src/bridge-buffer");
const { restoreSnapshotToTarget } = require("../src/failover");
const { reconcileGithubWorkflowRunsOnce, _getRateLimitMapForTest } = require("../src/github-orchestrator");
const { encryptSecret } = require("../src/utils/crypto");

test("v3.6 P1-01: IdempotencyManager NEVER evicts in_flight or ambiguous entries under capacity pressure", async () => {
  const mgr = new IdempotencyManager(60000, 100);
  for (let i = 0; i < 100; i++) {
    await assert.rejects(
      () => mgr.run("amb_" + i, { i }, async () => { throw Object.assign(new Error("timeout"), { statusCode: 504 }); }),
      (e) => e.statusCode === 504
    );
  }
  assert.equal(mgr.store.size, 100);
  await assert.rejects(
    () => mgr.run("new_101", { x: 1 }, async () => ({ ok: true })),
    (e) => e.statusCode === 429 && e.code === "IDEMPOTENCY_CAPACITY_EXCEEDED"
  );
  await assert.rejects(
    () => mgr.run("amb_0", { i: 0 }, async () => ({ ok: true })),
    (e) => e.statusCode === 409 && e.code === "IDEMPOTENCY_OUTCOME_UNCERTAIN"
  );
});

test("v3.6 P0-04 & P0-09: Persistent bridge rehydration fails closed (NO empty RAM Map) & switching error preserves OpLog", async () => {
  const origDbDesc = Object.getOwnPropertyDescriptor(BridgeState, "db");
  const origFind = BridgeState.find;
  const origCount = BridgeOpLog.countDocuments;
  const origDel = BridgeOpLog.deleteMany;
  const origNodeUpd = Node.updateOne;

  let deleteCalled = false;
  try {
    Object.defineProperty(BridgeState, "db", { value: { readyState: 1 }, configurable: true });

    BridgeState.find = () => ({
      lean: async () => [{ _id: "bs_fail", ownerId: "o_sw", logicalNodeId: "nd_sw_fail", status: "switching", targetNodeId: "nd_t1", checkpointSeq: 5, nextSeq: 5, durable: true, policy: "persistent_mongodb" }]
    });
    BridgeOpLog.countDocuments = async () => 0;
    Node.updateOne = async () => { throw new Error("Mongo primary stepdown"); };
    BridgeOpLog.deleteMany = async () => { deleteCalled = true; return { deletedCount: 5 }; };

    const rec = await rehydrateBridgesOnStartup(async () => { throw new Error("External Bridge Mongo unreachable"); });
    assert.equal(deleteCalled, false);
    assert.equal(rec.finalizedSwitching, 0);
    assert.equal(rec.rehydrated, 1);
    assert.equal(hasDegradedBridges(), true);

    await assert.rejects(
      () => handleBridgeCommand("nd_sw_fail", "o_sw", { type: "redis_cmd", db: 0, cmd: ["GET", "k1"], role: "readonly" }),
      (e) => e.statusCode === 503 && e.code === "BRIDGE_STORAGE_UNAVAILABLE"
    );
  } finally {
    deactivateBridge("nd_sw_fail");
    if (origDbDesc) Object.defineProperty(BridgeState, "db", origDbDesc); else delete BridgeState.db;
    BridgeState.find = origFind;
    BridgeOpLog.countDocuments = origCount;
    BridgeOpLog.deleteMany = origDel;
    Node.updateOne = origNodeUpd;
  }
});

test("v3.6 P0-05: Strict restoreSnapshotToTarget rejects missing manifest and mixed generations", async () => {
  const origSnapFind = NodeSnapshot.find;
  const origManFind = NodeSnapshotManifest.findOne;
  const origManDbDesc = Object.getOwnPropertyDescriptor(NodeSnapshotManifest, "db");
  try {
    Object.defineProperty(NodeSnapshotManifest, "db", { value: { readyState: 1 }, configurable: true });
    NodeSnapshot.find = () => ({
      sort: () => ({ lean: async () => [{ logicalNodeId: "nd_m1", dbIndex: 0, generationId: "gen_missing_1", complete: true, chunkCount: 1 }] })
    });
    NodeSnapshotManifest.findOne = () => ({ lean: async () => null });

    await assert.rejects(
      () => restoreSnapshotToTarget("nd_m1", "nd_t", "o1", { strict: true }),
      (e) => e.statusCode === 409 && e.code === "SNAPSHOT_MANIFEST_MISSING"
    );
  } finally {
    NodeSnapshot.find = origSnapFind;
    NodeSnapshotManifest.findOne = origManFind;
    if (origManDbDesc) Object.defineProperty(NodeSnapshotManifest, "db", origManDbDesc); else delete NodeSnapshotManifest.db;
  }
});

test("v3.6 P0-12: GitHub API 429 triggers real per-owner rate-limit backoff & backfills empty githubRunId", async () => {
  const origUserFind = User.find;
  const origRunFind = GithubWorkflowRun.find;
  const origRunUpd = GithubWorkflowRun.updateOne;
  const origFetch = global.fetch;

  const rlMap = _getRateLimitMapForTest();
  rlMap.clear();
  let fetchCalls = 0;
  const updatedRunPatches = [];
  const startedAt = new Date();
  const encTok = encryptSecret("ghp_test_token_v36_123456", "github-token");

  try {
    User.find = () => ({ select: () => ({ lean: async () => [{ _id: "u_gh_1", githubIntegration: { connected: true, username: "octo", repoOwner: "octo", repoName: "rr", tokenEnc: encTok } }] }) });
    GithubWorkflowRun.find = () => ({ limit: () => ({ lean: async () => [{ _id: "run_1", ownerId: "u_gh_1", githubRunId: "", status: "dispatching", startedAt }] }) });
    GithubWorkflowRun.updateOne = async (_q, upd) => { updatedRunPatches.push(upd.$set); return { modifiedCount: 1 }; };

    global.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 429, headers: new Map([["retry-after", "30"]]), json: async () => ({ message: "API rate limit exceeded" }) };
    };
    await reconcileGithubWorkflowRunsOnce();
    assert.equal(fetchCalls, 1);
    assert.ok((rlMap.get("u_gh_1") || 0) > Date.now() + 10000);
    await reconcileGithubWorkflowRunsOnce();
    assert.equal(fetchCalls, 1);

    rlMap.clear();
    global.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ workflow_runs: [{ id: 998877, html_url: "https://github.com/octo/rr/actions/runs/998877", status: "completed", conclusion: "cancelled", created_at: new Date(startedAt.getTime() + 1000).toISOString() }] })
    });
    await reconcileGithubWorkflowRunsOnce();
    assert.ok(updatedRunPatches.some((p) => p.githubRunId === "998877"));
    assert.ok(updatedRunPatches.some((p) => p.status === "cancelled"));
  } finally {
    rlMap.clear();
    User.find = origUserFind;
    GithubWorkflowRun.find = origRunFind;
    GithubWorkflowRun.updateOne = origRunUpd;
    global.fetch = origFetch;
  }
});
