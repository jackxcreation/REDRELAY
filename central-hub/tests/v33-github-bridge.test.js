"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { User, Node } = require("../src/models");
const { pickRandomRuntime, buildDynamicWorkflowBundle } = require("../src/github-orchestrator");
const { activateBridge, handleBridgeCommand, isBridging, deactivateBridge } = require("../src/bridge-buffer");

test("User schema exposes githubIntegration and Node allows github runtimeType", () => {
  assert.ok(User.schema.path("githubIntegration"));
  assert.ok(Node.schema.path("runtimeType").enumValues.includes("github"));
});

test("pickRandomRuntime & buildDynamicWorkflowBundle vary each workflow run", () => {
  const rt = pickRandomRuntime(45, 180);
  assert.ok(rt >= 45 && rt <= 180);
  const b1 = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "a", runtimeMin: rt, rotationIndex: 0 });
  const b2 = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "b", runtimeMin: rt, rotationIndex: 1 });
  assert.notEqual(b1.profile.id, b2.profile.id);
  assert.ok(b1.yml.includes("REDRELAY_CLOUD_KEY"));
  assert.ok(b2.yml.includes("node scripts/ci-verify.js"));
});

test("BridgeBuffer seamlessly serves SET/GET/INCR/HSET/DEL during runner changeover gap", async () => {
  const nid = "nd_bridge_test";
  const oid = "owner_bridge_1";
  await activateBridge({ logicalNodeId: nid, ownerId: oid, encryptedUri: null, reason: "test_gap", seedFromSnapshot: false });
  assert.equal(isBridging(nid), true);

  const setR = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["SET", "k1", "hello", "EX", "60"], role: "readwrite" });
  assert.equal(setR.result, "OK");
  assert.equal(setR.bridged, true);

  const getR = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["GET", "k1"], role: "readonly" });
  assert.equal(getR.result, "hello");

  const incR = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["INCR", "hits"], role: "readwrite" });
  assert.equal(incR.result, 1);

  await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["HSET", "u:1", "name", "Jack"], role: "readwrite" });
  const hgetR = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["HGET", "u:1", "name"], role: "readonly" });
  assert.equal(hgetR.result, "Jack");

  const delR = await handleBridgeCommand(nid, oid, { type: "redis_cmd", db: 0, cmd: ["DEL", "k1"], role: "readwrite" });
  assert.equal(delR.result, 1);

  deactivateBridge(nid);
  assert.equal(isBridging(nid), false);
});
