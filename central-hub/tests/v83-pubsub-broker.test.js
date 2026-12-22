"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  subscribeSocket, unsubscribeSocket, psubscribeSocket, punsubscribeSocket,
  cleanupSocketSubscriptions, repointNodeSubscriptions, publishToScope,
  handlePubSubInfoCommand, resetPubSubForTest
} = require("../src/pubsub-broker");

function makeMockWs() {
  const frames = [];
  return { readyState: 1, tokenMeta: { bytesOut: 0 }, frames, send(s) { frames.push(JSON.parse(s)); } };
}

test("v8.3 Pub/Sub Broker: exact, glob psubscribe, owner isolation, keyPrefix, readonly guard & live switch repoint", () => {
  resetPubSubForTest();
  const wsA = makeMockWs(), wsB = makeMockWs(), wsOtherOwner = makeMockWs();
  const pAdmin = { isAdmin: true, role: "readwrite", keyPrefix: "" };
  const pScoped = { isAdmin: false, role: "readwrite", keyPrefix: "chat:" };
  const pReadOnly = { isAdmin: false, role: "readonly", keyPrefix: "" };

  subscribeSocket(wsA, "owner1", "nd_1", pScoped, ["chat:room1"]);
  psubscribeSocket(wsB, "owner1", "nd_1", pScoped, ["chat:*"]);
  subscribeSocket(wsOtherOwner, "owner2", "nd_1", pAdmin, ["chat:room1"]);

  // Prefix bypass & readonly publish must be rejected
  assert.throws(() => subscribeSocket(wsA, "owner1", "nd_1", pScoped, ["secret:room"]), (e) => e.statusCode === 403);
  assert.throws(() => psubscribeSocket(wsB, "owner1", "nd_1", pScoped, ["*"]), (e) => e.statusCode === 403);
  assert.throws(() => publishToScope("owner1", "nd_1", pReadOnly, "chat:room1", "nope"), (e) => e.statusCode === 403);

  // Publish delivers to wsA (exact) and wsB (pattern) ONLY — zero leakage to owner2
  const delivered = publishToScope("owner1", "nd_1", pScoped, "chat:room1", "hello");
  assert.equal(delivered, 2);
  assert.equal(wsA.frames.length, 1);
  assert.equal(wsA.frames[0].type, "pubsub_message");
  assert.equal(wsA.frames[0].message, "hello");
  assert.equal(wsB.frames.length, 1);
  assert.equal(wsB.frames[0].type, "pubsub_pmessage");
  assert.equal(wsB.frames[0].pattern, "chat:*");
  assert.equal(wsOtherOwner.frames.length, 0);

  // PUBSUB info subcommands
  assert.deepEqual(handlePubSubInfoCommand("owner1", "nd_1", pAdmin, ["CHANNELS"]), ["chat:room1"]);
  assert.deepEqual(handlePubSubInfoCommand("owner1", "nd_1", pAdmin, ["NUMSUB", "chat:room1"]), ["chat:room1", 1]);
  assert.equal(handlePubSubInfoCommand("owner1", "nd_1", pAdmin, ["NUMPAT"]), 1);

  // Live Switch in-place repoint preserves all Pub/Sub listeners on nd_2!
  const moved = repointNodeSubscriptions("nd_1", "nd_2", "owner1");
  assert.equal(moved, 2);
  assert.equal(publishToScope("owner1", "nd_1", pScoped, "chat:room1", "old"), 0);
  assert.equal(publishToScope("owner1", "nd_2", pScoped, "chat:room1", "migrated"), 2);
  assert.equal(wsA.frames[1].message, "migrated");

  // Unsubscribe & cleanup
  unsubscribeSocket(wsA, ["chat:room1"]);
  punsubscribeSocket(wsB, ["chat:*"]);
  cleanupSocketSubscriptions(wsOtherOwner);
  assert.equal(publishToScope("owner1", "nd_2", pAdmin, "chat:room1", "after"), 0);

  // Strict CSP check on redrelay-recipes.js
  const rcJs = fs.readFileSync(path.join(__dirname, "..", "public", "redrelay-recipes.js"), "utf8");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(rcJs), false);
  assert.equal(/on(click|change|input)=/i.test(rcJs), false);
});


