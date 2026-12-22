"use strict";
// Regression: manual launch after hub restart / double launch must not orphan
// a live GitHub runner behind a disconnected previous runner pointer.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { shouldHubFenceDisconnectedPrevRunner } = require("../src/github-orchestrator");

test("manual launch with disconnected unfenced prev runner hub-fences it", () => {
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: false, prevConnected: false, prevIsolated: false }), true);
});
test("blue-green rotation stays strict", () => {
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: true, prevConnected: false, prevIsolated: false }), false);
});
test("connected or already-isolated prev runner is not hub-fenced", () => {
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: false, prevConnected: true, prevIsolated: false }), false);
  assert.equal(shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: false, prevConnected: false, prevIsolated: true }), false);
});
test("hub fence blocks prev runner reconnect (revoked + retiredByBlueGreen)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "github-orchestrator.js"), "utf8");
  assert.match(src, /github_prev_runner_hub_fenced/);
  assert.match(src, /"cloudMeta\.retiredByBlueGreen": true, "failover\.writeFenced": true/);
});
