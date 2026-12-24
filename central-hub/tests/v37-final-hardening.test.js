"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { IdempotencyManager } = require("../src/utils/idempotency");
const { HubLeaseManager } = require("../src/hub-lease");
const { GithubWorkflowRun, User, NodeSnapshot } = require("../src/models");
const { reconcileGithubWorkflowRunsOnce, _getRateLimitMapForTest } = require("../src/github-orchestrator");
const { encryptSecret } = require("../src/utils/crypto");

test("v3.7 P0: Two independent Hub IdempotencyManager instances share atomic MongoDB claim (exactly one execution)", async () => {
  const dbDocs = new Map();
  const MockIdemModel = {
    db: { readyState: 1 },
    async create(doc) {
      if (dbDocs.has(doc.scopeKey)) {
        const err = new Error("E11000 duplicate key");
        err.code = 11000;
        throw err;
      }
      dbDocs.set(doc.scopeKey, { ...doc });
      return doc;
    },
    findOne(q) {
      return { lean: async () => (dbDocs.has(q.scopeKey) ? { ...dbDocs.get(q.scopeKey) } : null) };
    },
    async updateOne(q, upd) {
      const cur = dbDocs.get(q.scopeKey);
      if (!cur || cur.payloadHash !== q.payloadHash) return { acknowledged: true, matchedCount: 0 };
      Object.assign(cur, upd.$set);
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(q) { dbDocs.delete(q.scopeKey); return { deletedCount: 1 }; }
  };

  const hub1 = new IdempotencyManager(60000, 1000, { Model: MockIdemModel });
  const hub2 = new IdempotencyManager(60000, 1000, { Model: MockIdemModel });

  let executions = 0;
  const work = async () => {
    executions++;
    await new Promise((r) => setTimeout(r, 25));
    return { ok: true, count: executions };
  };

  const [r1, r2] = await Promise.allSettled([
    hub1.run("owner:k1", ["INCR", "bal"], work),
    hub2.run("owner:k1", ["INCR", "bal"], work)
  ]);

  assert.equal(executions, 1);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, ["fulfilled", "rejected"]);
  const rej = r1.status === "rejected" ? r1.reason : r2.reason;
  assert.equal(rej.statusCode, 409);
  assert.equal(rej.code, "IDEMPOTENCY_OUTCOME_UNCERTAIN");

  // Once hub1 finished, hub2 retry receives cached durable replay without re-executing!
  const replay = await hub2.run("owner:k1", ["INCR", "bal"], work);
  assert.equal(executions, 1);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.count, 1);
});

test("v3.7 P1: Failed Hub activation releases lease & keeps retry loop active until activation succeeds", async () => {
  const store = new Map();
  const MockLease = {
    async findOneAndUpdate(f, u) {
      const nextEp = ((store.get(f.leaseKey) || {}).leaseEpoch || 0) + 1;
      const doc = { ...u.$set, leaseEpoch: nextEp };
      store.set(f.leaseKey, doc);
      return doc;
    },
    async updateOne() { return { matchedCount: 1 }; },
    async deleteOne(f) { store.delete(f.leaseKey); return { deletedCount: 1 }; }
  };

  const lease = new HubLeaseManager({ Model: MockLease, holderId: "hub_act_test", ttlMs: 10000 });
  let attempts = 0;
  let activated = false;
  lease.startAcquireRetryLoop(async () => {
    attempts++;
    if (attempts === 1) throw new Error("Bridge rehydration transient error");
    activated = true;
  }, 1000);

  // Wait for 1st failure (releases lease) + 2nd success (~2.3s)
  await new Promise((r) => setTimeout(r, 2400));
  lease.stopAcquireRetryLoop();
  lease.stopRenewalLoop();
  assert.ok(attempts >= 2);
  assert.equal(activated, true);
  assert.equal(lease.held, true);
});

test("v3.7 P0/P1: Immutable NodeSnapshot generation index, GitHub success reconciliation & strict CSP without unsafe-inline in script-src", async () => {
  // 1. NodeSnapshotSchema index MUST include generationId
  const idxDefs = NodeSnapshot.schema.indexes();
  assert.ok(idxDefs.some(([spec, opts]) => spec.logicalNodeId === 1 && spec.generationId === 1 && spec.dbIndex === 1 && opts && opts.unique === true));

  // 2. Strict CSP: index.html has zero inline <script>, redrelay-core.js exists, server.js script-src has no unsafe-inline!
  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  const coreJs = fs.readFileSync(path.join(__dirname, "..", "public", "redrelay-core.js"), "utf8");
  assert.ok(serverSrc.includes("script-src 'self';"));
  assert.equal(serverSrc.includes("script-src 'self' 'unsafe-inline'"), false);
  assert.equal(indexHtml.includes("<script>"), false);
  assert.ok(indexHtml.includes('src="/redrelay-core.js"'));
  assert.ok(coreJs.includes("function renderTopbarAndViews"));

  // 3. GitHub conclusion=success maps to terminal `ended` state!
  const origUserFind = User.find;
  const origRunFind = GithubWorkflowRun.find;
  const origRunUpd = GithubWorkflowRun.updateOne;
  const origFetch = global.fetch;
  const rlMap = _getRateLimitMapForTest();
  rlMap.clear();
  const patches = [];
  try {
    const encTok = encryptSecret("ghp_v37_success_token_12345", "github-token");
    User.find = () => ({ select: () => ({ lean: async () => [{ _id: "u_ok_1", githubIntegration: { connected: true, username: "octo", repoOwner: "octo", repoName: "rr", tokenEnc: encTok } }] }) });
    GithubWorkflowRun.find = () => ({ limit: () => ({ lean: async () => [{ _id: "run_ok_1", ownerId: "u_ok_1", githubRunId: "555111", status: "running", startedAt: new Date() }] }) });
    GithubWorkflowRun.updateOne = async (_q, u) => { patches.push(u.$set); return { modifiedCount: 1 }; };
    global.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ workflow_runs: [{ id: 555111, status: "completed", conclusion: "success" }] })
    });
    await reconcileGithubWorkflowRunsOnce();
    assert.ok(patches.some((p) => p.status === "ended"));
  } finally {
    rlMap.clear();
    User.find = origUserFind;
    GithubWorkflowRun.find = origRunFind;
    GithubWorkflowRun.updateOne = origRunUpd;
    global.fetch = origFetch;
  }
});
