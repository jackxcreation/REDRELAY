"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { RedRelayClient } = require("../src/client");

test("BUG-011: SDK schedules auto-reconnect on transient HTTP 503 handshake rejection (does not permanently stall)", async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("Service Unavailable");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  const client = new RedRelayClient({ url: "http://127.0.0.1:" + port, token: "jrt_test_token_123456", db: 0 });
  let reconnectScheduled = false;
  const origSched = client._scheduleReconnect.bind(client);
  client._scheduleReconnect = () => { reconnectScheduled = true; origSched(); };

  await assert.rejects(() => client.connect(), (err) => err.statusCode === 503 && err.transient === true);
  assert.equal(reconnectScheduled, true);

  client.close();
  await new Promise((r) => srv.close(r));
});
