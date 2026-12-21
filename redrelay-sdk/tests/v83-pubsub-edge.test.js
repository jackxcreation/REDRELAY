"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayClient, RedRelayIORedis, RedRelayEdgeClient } = require("../src");

test("v8.3 SDK: RedRelayClient & RedRelayIORedis Pub/Sub events + RedRelayEdgeClient fetch client", async () => {
  const client = new RedRelayClient("redrelay://jrt_test_token_123456@redrelay.onrender.com/0?node=nd_test1");
  const io = new RedRelayIORedis(client);
  const received = [];
  io.on("message", (ch, msg) => received.push({ kind: "msg", ch, msg }));
  io.on("pmessage", (pat, ch, msg) => received.push({ kind: "pmsg", pat, ch, msg }));
  client._emit("message", "chat:1", "hi");
  client._emit("pmessage", "chat:*", "chat:1", "hi2");
  assert.equal(received.length, 2);
  assert.deepEqual(received[0], { kind: "msg", ch: "chat:1", msg: "hi" });
  assert.deepEqual(received[1], { kind: "pmsg", pat: "chat:*", ch: "chat:1", msg: "hi2" });
  client.close();

  // RedRelayEdgeClient fetch execution
  let lastCall = null;
  const edge = new RedRelayEdgeClient({
    uri: "redrelay://jrt_edge_tok_987654@redrelay.onrender.com/2?node=nd_edge1",
    fetch: async (url, init) => {
      lastCall = { url, headers: init.headers, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({ ok: true, result: 3 }) };
    }
  });
  const out = await edge.publish("live:alerts", "ping");
  assert.equal(out, 3);
  assert.equal(lastCall.url, "https://redrelay.onrender.com/v1/nd_edge1/db/2");
  assert.deepEqual(lastCall.body, ["PUBLISH", "live:alerts", "ping"]);
});
