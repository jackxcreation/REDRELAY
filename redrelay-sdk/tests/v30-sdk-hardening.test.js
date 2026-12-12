"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayIORedis, parseRedRelayUri } = require("../src");
const { flattenRedisArgs } = require("../src/ioredis-adapter");

test("v3.0 P1: ioredis adapter flattens array args cleanly & supports EventEmitter + extended commands", () => {
  assert.deepEqual(flattenRedisArgs([["a", "b"], "c"]), ["a", "b", "c"]);
  assert.deepEqual(flattenRedisArgs(["k1", 42]), ["k1", "42"]);

  const r = new RedRelayIORedis("redrelay://jrt_1234567890abcdef1234@redrelay.onrender.com/0");
  assert.equal(typeof r.on, "function");
  assert.equal(typeof r.setex, "function");
  assert.equal(typeof r.unlink, "function");
  assert.equal(typeof r.hincrby, "function");
  assert.equal(typeof r.lpop, "function");
  assert.equal(typeof r.sismember, "function");
});

test("v3.0 P2: parseRedRelayUri blocks plaintext http:// or ws:// for remote hosts by default", () => {
  assert.throws(() => parseRedRelayUri("http://jrt_tok@remote-host.com/0"), /Plaintext/i);
  assert.throws(() => parseRedRelayUri("ws://jrt_tok@remote-host.com/0"), /Plaintext/i);
  // Localhost http:// still allowed for local dev
  const local = parseRedRelayUri("http://jrt_tok@localhost:3000/1");
  assert.equal(local.url, "http://localhost:3000");
  assert.equal(local.db, 1);
  // Explicit allowInsecure works for tests
  const allowed = parseRedRelayUri("http://jrt_tok@remote-host.com/0", { allowInsecure: true });
  assert.equal(allowed.url, "http://remote-host.com");
});
