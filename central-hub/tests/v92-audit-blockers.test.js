"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { User, GithubWorkflowRun } = require("../src/models");
const { encryptSecret } = require("../src/utils/crypto");
const { reconcileGithubWorkflowRunsOnce, _getRateLimitMapForTest } = require("../src/github-orchestrator");

const SRC_DIR = path.join(__dirname, "..", "src");

test("v9.2 Audit P0/P1: SSE cleans up on res.on('close'), Support bridges to Admin SSE & Vault UI alerts on ticket updates", () => {
  const avo = fs.readFileSync(path.join(SRC_DIR, "admin-vault-orchestrator.js"), "utf8");
  const sup = fs.readFileSync(path.join(SRC_DIR, "support-orchestrator.js"), "utf8");
  const vui = fs.readFileSync(path.join(SRC_DIR, "admin-assets", "vault-ui.js"), "utf8");

  // SSE stream must clean up on res.on("close"), NOT req.on("close")
  const streamBlock = avo.slice(avo.indexOf('"/api/_sys/v/stream"'), avo.indexOf('"/api/_sys/v/overview"'));
  assert.ok(streamBlock.includes('res.on("close", cleanup)'), "SSE must bind cleanup to res.on('close')");
  assert.equal(streamBlock.includes('req.on("close"'), false, "SSE must NOT bind cleanup to req.on('close')");

  // Support orchestrator must bridge ticket events to Admin Vault SSE bus
  assert.ok(sup.includes('av.emitAdminEvent("ticket_update"'), "support-orchestrator must emit ticket_update to Admin Vault SSE");

  // Vault UI must stay strict CSP safe & notify admin when selected ticket gets an update
  assert.ok(vui.includes('parsed.kind === "ticket_update"'));
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(vui), false);
});

test("v9.2 Audit P1: Transient GitHub direct-lookup error (502/500) must NOT mark an active workflow expired", async () => {
  const origUserFind = User.find;
  const origRunFind = GithubWorkflowRun.find;
  const origRunUpd = GithubWorkflowRun.updateOne;
  const origFetch = global.fetch;

  const rlMap = _getRateLimitMapForTest();
  rlMap.clear();
  const patches = [];
  const pastPlannedEnd = new Date(Date.now() - 60 * 60 * 1000);

  try {
    const encTok = encryptSecret("ghp_v92_transient_test_12345", "github-token");
    User.find = () => ({ select: () => ({ lean: async () => [{ _id: "u_v92_1", githubIntegration: { connected: true, username: "octo", repoOwner: "octo", repoName: "rr", tokenEnc: encTok } }] }) });
    GithubWorkflowRun.find = () => ({ limit: () => ({ lean: async () => [{ _id: "run_v92_1", ownerId: "u_v92_1", githubRunId: "777888", status: "running", startedAt: new Date(Date.now() - 90 * 60 * 1000), plannedEndsAt: pastPlannedEnd }] }) });
    GithubWorkflowRun.updateOne = async (_q, upd) => { patches.push(upd.$set); return { modifiedCount: 1 }; };

    let call = 0;
    global.fetch = async (url) => {
      call++;
      if (String(url).includes("/actions/runs?per_page=")) {
        // Page 1 does not contain run 777888
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ workflow_runs: [] }) };
      }
      // Direct lookup hits a transient 502 error
      return { ok: false, status: 502, headers: new Map(), json: async () => ({ message: "Bad Gateway" }) };
    };

    await reconcileGithubWorkflowRunsOnce();
    assert.equal(call, 2, "Must attempt direct run lookup");
    assert.equal(patches.some((p) => p.status === "expired" || p.status === "timed_out"), false, "Transient 502 must NEVER expire the workflow run");
  } finally {
    rlMap.clear();
    User.find = origUserFind;
    GithubWorkflowRun.find = origRunFind;
    GithubWorkflowRun.updateOne = origRunUpd;
    global.fetch = origFetch;
  }
});
