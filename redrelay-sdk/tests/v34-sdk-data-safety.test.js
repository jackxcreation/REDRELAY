"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { RedRelayClient } = require("../src/client");

test("PHASE 6: SDK honors Retry-After header on HTTP 429 handshake rejection", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "7" });
    res.end("Rate Limited");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  const client = new RedRelayClient({ url: "http://127.0.0.1:" + port, token: "jrt_test_token_123456", db: 0 });
  try {
    await assert.rejects(() => client.connect(), (err) => err.statusCode === 429 && err.retryAfterMs === 7000 && err.transient === true);
    assert.equal(client.reconnectDelayMs, 7000);
  } finally {
    client.close();
    if (typeof srv.closeAllConnections === "function") srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test("PHASE 6: SDK marks timeout as ambiguousOutcome and NEVER blindly retries non-idempotent INCR", async () => {
  const client = new RedRelayClient({ url: "http://127.0.0.1:9", token: "jrt_test_token_123456", db: 0 });
  let sendCount = 0;
  client._sendFrame = async () => {
    sendCount++;
    throw Object.assign(new Error("timed out"), { statusCode: 504, transient: true, ambiguousOutcome: true });
  };
  await assert.rejects(() => client.cmd(["INCR", "balance"]), (err) => err.ambiguousOutcome === true);
  assert.equal(sendCount, 1);
  client.close();
});
