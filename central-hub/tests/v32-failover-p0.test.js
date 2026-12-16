"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { CloudCredential, NodeSnapshot, Node } = require("../src/models");
const {
  setNodeFailoverRoute, getNodeFailoverRoute, resolveEffectiveNodeId,
  checkCommandRangeSafety, parseSetTtlMs
} = require("../src/relay");
const { mergeFailoverConfig } = require("../src/failover");

test("models expose CloudCredential, NodeSnapshot, and Node.failover/durabilityClass", () => {
  assert.ok(CloudCredential.schema.path("credId"));
  assert.ok(CloudCredential.schema.path("pendingSecretHash"));
  assert.ok(NodeSnapshot.schema.path("encryptedRecords"));
  assert.ok(Node.schema.path("durabilityClass"));
  assert.ok(Node.schema.path("failover"));
});

test("virtual failover routing transparently redirects logicalNodeId to standby and clears on failback", () => {
  setNodeFailoverRoute("nd_phone_a", "nd_render_b", "owner_1", "phone_offline");
  assert.equal(resolveEffectiveNodeId("nd_phone_a", "owner_1"), "nd_render_b");
  assert.equal(resolveEffectiveNodeId("nd_phone_a", "other_owner"), "nd_phone_a");
  assert.equal(getNodeFailoverRoute("nd_phone_a").targetNodeId, "nd_render_b");
  setNodeFailoverRoute("nd_phone_a", null, "owner_1");
  assert.equal(resolveEffectiveNodeId("nd_phone_a", "owner_1"), "nd_phone_a");
});

test("gateway command denylist blocks EVAL, RESTORE, BLPOP, and SORT STORE", () => {
  assert.equal(checkCommandRangeSafety(["EVAL", "return 1", "0"]).ok, false);
  assert.equal(checkCommandRangeSafety(["RESTORE", "k", "0", "payload"]).ok, false);
  assert.equal(checkCommandRangeSafety(["BLPOP", "q", "5"]).ok, false);
  assert.equal(checkCommandRangeSafety(["SORT", "list1", "STORE", "other:key"]).ok, false);
  assert.equal(checkCommandRangeSafety(["GET", "user:1"]).ok, true);
});

test("parseSetTtlMs supports EX, PX, EXAT, and PXAT", () => {
  assert.equal(parseSetTtlMs(["SET", "k", "v", "EX", "30"]), 30000);
  assert.equal(parseSetTtlMs(["SET", "k", "v", "PX", "4500"]), 4500);
  const futureSec = Math.floor(Date.now() / 1000) + 60;
  const exatMs = parseSetTtlMs(["SET", "k", "v", "EXAT", String(futureSec)]);
  assert.ok(exatMs > 50000 && exatMs <= 65000);
});

test("mergeFailoverConfig clamps bounds safely", () => {
  const cfg = mergeFailoverConfig({ enabled: true, autoFailoverAfterSec: 2, snapshotIntervalMin: 1 });
  assert.equal(cfg.autoFailoverAfterSec, 10);
  assert.equal(cfg.snapshotIntervalMin, 5);
});
