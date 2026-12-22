"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayClient, RedRelayIORedis } = require("../src");
const { flattenRedisArgs, hgetallToObject } = require("../src/ioredis-adapter");

const URI = "redrelay://jrt_v94_test_token_123456@redrelay.onrender.com/0?node=nd_v94";

function mockAdapter(handler) {
  const io = new RedRelayIORedis(URI);
  const calls = [];
  io.client.connected = true;
  io.client.cmd = async (cmdArray) => { calls.push(cmdArray); return { result: handler(cmdArray) }; };
  io.client.pipeline = async (commands) => { calls.push(["__pipeline__", commands]); return { results: commands.map((c) => handler(c)) }; };
  io.client.multi = async (commands) => { calls.push(["__multi__", commands]); return { results: commands.map((c) => handler(c)) }; };
  return { io, calls };
}

test("v9.4 SDK: autoPipeline is ON by default, explicit opt-out respected", () => {
  assert.equal(new RedRelayClient(URI).autoPipeline, true);
  assert.equal(new RedRelayClient({ token: "jrt_v94_test_token_123456" }).autoPipeline, true);
  assert.equal(new RedRelayClient({ token: "jrt_v94_test_token_123456", autoPipeline: false }).autoPipeline, false);
  assert.equal(new RedRelayClient(URI + "&autoPipeline=false").autoPipeline, false);
  assert.equal(new RedRelayClient(URI + "&autoPipeline=true").autoPipeline, true);
  // ioredis adapter inherits the default; opt-outs pass through.
  assert.equal(new RedRelayIORedis(URI).client.autoPipeline, true);
  assert.equal(new RedRelayIORedis(URI, { autoPipeline: false }).client.autoPipeline, false);
  assert.equal(new RedRelayIORedis({ token: "jrt_v94_test_token_123456", autoPipeline: false }).client.autoPipeline, false);
  assert.equal(new RedRelayIORedis(URI + "&autoPipeline=false").client.autoPipeline, false);
});

test("v9.4 SDK: ioredis hgetall converts flat array to object, passes objects through", async () => {
  assert.deepEqual(hgetallToObject(["a", "1", "b", "2"]), { a: "1", b: "2" });
  assert.deepEqual(hgetallToObject([]), {});
  assert.deepEqual(hgetallToObject({ a: "1" }), { a: "1" });
  assert.equal(hgetallToObject(null), null);

  const flat = mockAdapter(() => ["name", "jack", "role", "admin"]);
  assert.deepEqual(await flat.io.hgetall("u:1"), { name: "jack", role: "admin" });

  const obj = mockAdapter(() => ({ name: "jack" }));
  assert.deepEqual(await obj.io.hgetall("u:1"), { name: "jack" });
});

test("v9.4 SDK: pipeline/multi exec() clears queued commands (success and failure)", async () => {
  const { io, calls } = mockAdapter((c) => (c[0] === "HGETALL" ? ["f", "v"] : "OK"));
  const pipe = io.pipeline();
  pipe.set("k", "v").hgetall("h");
  assert.deepEqual(await pipe.exec(), [[null, "OK"], [null, { f: "v" }]]);
  // Second exec must not duplicate: empty queue resolves [] without a round-trip.
  assert.deepEqual(await pipe.exec(), []);
  assert.equal(calls.filter((c) => c[0] === "__pipeline__").length, 1);

  // Queue is also cleared when exec fails.
  const failing = mockAdapter(() => "OK");
  failing.io.client.pipeline = async () => { throw new Error("boom"); };
  const pipe2 = failing.io.pipeline();
  pipe2.set("k", "v");
  await assert.rejects(() => pipe2.exec(), /boom/);
  assert.deepEqual(await pipe2.exec(), []);

  const multi = io.multi();
  multi.set("k", "v");
  assert.deepEqual(await multi.exec(), [[null, "OK"]]);
  assert.deepEqual(await multi.exec(), []);
  assert.equal(calls.filter((c) => c[0] === "__multi__").length, 1);
});

test("v9.4 SDK: null/undefined args become empty string instead of shifting args", async () => {
  assert.deepEqual(flattenRedisArgs(["k", null, "EX", 60]), ["k", "", "EX", "60"]);
  assert.deepEqual(flattenRedisArgs(["k", undefined]), ["k", ""]);
  assert.deepEqual(flattenRedisArgs([["a", null, undefined, 1, true]]), ["a", "", "", "1", "true"]);
  assert.deepEqual(flattenRedisArgs([42, false]), ["42", "false"]);

  const { io, calls } = mockAdapter(() => "OK");
  await io.set("k", null, "EX", 60);
  assert.deepEqual(calls[0], ["SET", "k", "", "EX", "60"]);
});
