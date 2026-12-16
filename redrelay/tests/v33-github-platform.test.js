"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isGithubEnv, getGithubMetadata, computeSafeGithubRedisMaxMemory } = require("../src/platforms/github");

test("isGithubEnv detects GitHub Actions without colliding with Termux/PC/Render", () => {
  assert.equal(isGithubEnv({ GITHUB_ACTIONS: "true" }), true);
  assert.equal(isGithubEnv({ RENDER: "true" }), false);
  assert.equal(isGithubEnv({}), false);
});

test("getGithubMetadata creates deterministic gh_ deviceId and clamps runtime <= 345m", () => {
  const m = getGithubMetadata({
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: "newacct/rr-runner",
    GITHUB_REPOSITORY_ID: "987654321",
    GITHUB_WORKFLOW: "RedRelay CI",
    GITHUB_RUN_ID: "555111",
    REDRELAY_SLOT_ID: "a",
    REDRELAY_MAX_RUNTIME_MIN: "500"
  });
  assert.ok(m.deviceId.startsWith("gh_"));
  assert.equal(m.maxRuntimeMin, 345);
  assert.equal(m.runUrl, "https://github.com/newacct/rr-runner/actions/runs/555111");
});

test("computeSafeGithubRedisMaxMemory respects override and computes safe default", () => {
  assert.equal(computeSafeGithubRedisMaxMemory({ REDRELAY_MAX_MEMORY: "1gb" }), "1gb");
  assert.ok(/^\d+mb$/.test(computeSafeGithubRedisMaxMemory({})));
});
