"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayClient, RedRelayIORedis } = require("../src");

test("v5.4 SDK Events & Batch Builder: hub_notice / revoked listeners & extended pipeline commands", () => {
  const client = new RedRelayClient({ url: "https://redrelay.onrender.com", token: "jrt_test_notice_123456", db: 0 });
  const received = [];
  const fn = (n) => received.push(n);
  client.on("notice", fn);
  client._emit("notice", { message: "Maintenance in 5m", ts: "2026-12-18T00:00:00Z" });
  assert.equal(received.length, 1);
  assert.equal(received[0].message, "Maintenance in 5m");
  client.off("notice", fn);
  client._emit("notice", { message: "Ignored" });
  assert.equal(received.length, 1);

  const io = new RedRelayIORedis(client);
  let ioNotice = null;
  io.on("notice", (n) => { ioNotice = n; });
  client._emit("notice", { message: "Broadcast OK" });
  assert.equal(ioNotice.message, "Broadcast OK");

  const pipe = io.pipeline();
  pipe.ttl("k1").hgetall("h1").lrange("l1", 0, -1).smembers("s1").zrange("z1", 0, -1, "WITHSCORES");
  assert.equal(pipe.commands.length, 5);
  assert.deepEqual(pipe.commands[0], ["TTL", "k1"]);
  assert.deepEqual(pipe.commands[4], ["ZRANGE", "z1", "0", "-1", "WITHSCORES"]);
  client.close();
});
