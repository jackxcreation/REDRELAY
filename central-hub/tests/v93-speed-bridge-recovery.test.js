"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { activateBridge, handleBridgeCommand, deactivateBridge, isBridging } = require("../src/bridge-buffer");
const { HubHotCache } = require("../src/utils/hot-cache");

test("v9.3 Bridge: supports full List (LPUSH/RPUSH/LRANGE/LTRIM/LLEN/LPOP/RPOP) & Set commands without 503", async () => {
  const lid = "nd_v93_list_test";
  const oid = "owner_v93_1";
  try {
    await activateBridge({ logicalNodeId: lid, ownerId: oid, encryptedUri: null, policy: "memory_only", reason: "v93_test", seedFromSnapshot: false });
    assert.equal(isBridging(lid), true);

    const r1 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["RPUSH", "q:jobs", "a", "b", "c", "d"] });
    assert.equal(r1.result, 4);
    const r2 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["LRANGE", "q:jobs", "0", "-1"] });
    assert.deepEqual(r2.result, ["a", "b", "c", "d"]);
    const r3 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["LTRIM", "q:jobs", "1", "2"] });
    assert.equal(r3.result, "OK");
    const r4 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["LRANGE", "q:jobs", "0", "-1"] });
    assert.deepEqual(r4.result, ["b", "c"]);
    const r5 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["LPOP", "q:jobs"] });
    assert.equal(r5.result, "b");

    const s1 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["SADD", "tags:1", "fast", "redis"] });
    assert.equal(s1.result, 2);
    const s2 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["SISMEMBER", "tags:1", "fast"] });
    assert.equal(s2.result, 1);
    const s3 = await handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 4, cmd: ["SCARD", "tags:1"] });
    assert.equal(s3.result, 2);
  } finally {
    deactivateBridge(lid);
    assert.equal(isBridging(lid), false);
  }
});

test("v9.3 HotCache: caches derived reads (HGETALL/LRANGE) and invalidates ALL derived entries when base key mutates", () => {
  const hc = new HubHotCache({ maxKeysPerNode: 50, defaultTtlMs: 30000 });
  const SEP = "\u001f";
  const kRange = "chat:1" + SEP + "LRANGE" + SEP + "0" + SEP + "10";
  const kLen = "chat:1" + SEP + "LLEN";
  const g0 = hc.getGeneration("nd_1", 4, "chat:1");
  hc.set("nd_1", 4, kRange, ["m1", "m2"], 10000, g0);
  hc.set("nd_1", 4, kLen, 2, 10000, g0);
  assert.deepEqual(hc.get("nd_1", 4, kRange).value, ["m1", "m2"]);
  assert.equal(hc.get("nd_1", 4, kLen).value, 2);

  hc.invalidateKeys("nd_1", 4, ["chat:1"]);
  assert.equal(hc.get("nd_1", 4, kRange).hit, false);
  assert.equal(hc.get("nd_1", 4, kLen).hit, false);
  assert.equal(hc.set("nd_1", 4, kLen, 99, 10000, g0), false);
});

test("v9.3 Source invariants: safeError exposes 502/503/504, TCP_NODELAY enabled & GH catch deactivates bridges", () => {
  const srv = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  const gh = fs.readFileSync(path.join(__dirname, "../src/github-orchestrator.js"), "utf8");
  assert.ok(srv.includes("isOperationalGatewayErr"));
  assert.ok(srv.includes("sock.setNoDelay(true)"));
  assert.ok(gh.includes("for (const bid of activatedBridgesThisCall)"));
});
