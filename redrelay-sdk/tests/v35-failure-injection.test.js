"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { RedRelayClient } = require("../src/client");

test("FI-SDK: Opt-in idempotent write retry preserves idempotencyKey; staleEpoch/fenced writes never retry; Retry-After HTTP-date parsed", async () => {
  // 1. Explicit idempotencyKey + retryIdempotentWrites=true retries once with SAME idempotencyKey!
  const client = new RedRelayClient({ url: "http://127.0.0.1:9", token: "jrt_test_token_123456", db: 0 });
  client.connect = async () => {};
  const seenKeys = [];
  client._sendFrame = async (_payload, opts) => {
    seenKeys.push(opts.idempotencyKey);
    if (seenKeys.length === 1) throw Object.assign(new Error("socket dropped"), { transient: true });
    return { result: "OK", idempotentReplay: true };
  };
  const res = await client.cmd(["SET", "order:1", "paid"], { idempotencyKey: "idem_order_1", retryIdempotentWrites: true });
  assert.equal(res.result, "OK");
  assert.deepEqual(seenKeys, ["idem_order_1", "idem_order_1"]);

  // 2. StaleEpoch / Fenced error NEVER retries even with retryIdempotentWrites=true!
  let fencedCalls = 0;
  client._sendFrame = async () => {
    fencedCalls++;
    throw Object.assign(new Error("NODE_FENCED"), { statusCode: 409, transient: true, fenced: true });
  };
  await assert.rejects(() => client.cmd(["SET", "k", "v"], { idempotencyKey: "idem_2", retryIdempotentWrites: true }), (e) => e.fenced === true);
  assert.equal(fencedCalls, 1);
  client.close();

  // 3. HTTP 429 Retry-After with HTTP-date format
  const futureDate = new Date(Date.now() + 5000).toUTCString();
  const srv = http.createServer((req, res2) => {
    res2.writeHead(429, { "Content-Type": "text/plain", "Retry-After": futureDate });
    res2.end("Too Many Requests");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const c2 = new RedRelayClient({ url: "http://127.0.0.1:" + srv.address().port, token: "jrt_test_token_123456", db: 0 });
  try {
    await assert.rejects(() => c2.connect(), (e) => e.statusCode === 429 && e.retryAfterMs >= 1000 && e.retryAfterMs <= 10000);
  } finally {
    c2.close();
    if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});
