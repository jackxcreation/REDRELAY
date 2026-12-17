"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayClient } = require("../src/client");

test("v3.7 P0/P1: SDK tracks retriedWrites separately from retriedReads & never retries ambiguousOutcome or 429 backpressure", async () => {
  const client = new RedRelayClient({ url: "http://127.0.0.1:9", token: "jrt_test_token_123456", db: 0 });
  client.connect = async () => {};

  // 1. Write retry increments retriedWrites (NOT retriedReads!)
  let attempts = 0;
  client._sendFrame = async (_p, opts) => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error("ws dropped"), { transient: true });
    return { result: "OK", idempotencyKey: opts.idempotencyKey };
  };
  await client.cmd(["SET", "k", "v"], { idempotencyKey: "ik_w1", retryIdempotentWrites: true });
  assert.equal(client.metrics.retriedWrites, 1);
  assert.equal(client.metrics.retriedReads, 0);

  // 2. Ambiguous 504 timeout MUST NEVER retry even when retryIdempotentWrites=true
  let ambCalls = 0;
  client._sendFrame = async () => {
    ambCalls++;
    throw Object.assign(new Error("timeout"), { statusCode: 504, transient: true, ambiguousOutcome: true });
  };
  await assert.rejects(() => client.cmd(["INCR", "c"], { idempotencyKey: "ik_amb", retryIdempotentWrites: true }), (e) => e.ambiguousOutcome === true);
  assert.equal(ambCalls, 1);

  // 3. Backpressure 429 MUST NEVER retry
  let bpCalls = 0;
  client._sendFrame = async () => {
    bpCalls++;
    throw Object.assign(new Error("backpressure"), { statusCode: 429, transient: true });
  };
  await assert.rejects(() => client.cmd(["SET", "x", "1"], { idempotencyKey: "ik_bp", retryIdempotentWrites: true }), (e) => e.statusCode === 429);
  assert.equal(bpCalls, 1);

  client.close();
});
