"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { isBridging, activateBridge, deactivateBridge } = require("../src/bridge-buffer");

test("v9.4: github-orchestrator imports deactivateBridge, clears bridges on force-reset & cancel, and uses slot cancel-in-progress", () => {
  const ghSrc = fs.readFileSync(path.join(__dirname, "../src/github-orchestrator.js"), "utf8");
  const relaySrc = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  const agentGhSrc = fs.readFileSync(path.join(__dirname, "../../redrelay/src/platforms/github.js"), "utf8");

  assert.ok(ghSrc.includes("activateBridge, deactivateBridge,"), "deactivateBridge must be imported in github-orchestrator.js");
  assert.ok(ghSrc.includes("Cleared by force-reset-runner"), "force-reset-runner must clear stuck bridges");
  assert.ok(ghSrc.includes("Stale rotating run expired on Hub boot"), "initGithubOrchestrator must expire stale rotating runs");
  assert.ok(ghSrc.includes("Post-restart auto-attach sweep"), "initGithubOrchestrator must run post-restart auto-attach sweep");
  assert.ok(ghSrc.includes('"  cancel-in-progress: true",'), "per-slot concurrency should cancel zombie runs on same slot");
  assert.ok(relaySrc.includes("res.statusCode !== 409"), "relay must safely handle async onGithubNodeOnline and retry transient boot aborts");
  assert.ok(agentGhSrc.includes("HUB_REVOKED_OR_REPLACED"), "GitHub agent must exit cleanly on 4410 revoke instead of zombieing");
  assert.ok(agentGhSrc.includes("AbortSignal.timeout(45000)"), "GitHub bootstrap must allow Render cold-start window");
});

test("v9.4: deactivateBridge cleans active in-memory bridge cleanly", async () => {
  await activateBridge({ logicalNodeId: "nd_v94_test", ownerId: "o_v94", encryptedUri: null, policy: "memory_only", reason: "test", seedFromSnapshot: false });
  assert.equal(isBridging("nd_v94_test"), true);
  deactivateBridge("nd_v94_test");
  assert.equal(isBridging("nd_v94_test"), false);
});
