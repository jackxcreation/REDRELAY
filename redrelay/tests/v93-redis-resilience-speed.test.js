"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../src/config");
const { RedisManager } = require("../src/redis-manager");

test("v9.3 Agent: execCommand auto-evicts broken client & retries safe PING once on MaxRetriesPerRequestError", async () => {
  let factoryCalls = 0;
  const rm = new RedisManager(loadConfig(), () => {
    factoryCalls++;
    const idx = factoryCalls;
    return {
      async call(cmd) {
        if (idx === 1 && cmd === "PING") {
          const err = new Error("Reached the max retries per request limit (which is 3).");
          err.name = "MaxRetriesPerRequestError";
          throw err;
        }
        return "PONG";
      },
      disconnect() {}
    };
  });

  const out = await rm.execCommand(0, ["PING"], "admin", "v93_test", true);
  assert.equal(out.result, "PONG");
  assert.equal(factoryCalls, 2, "Must evict failed client and reconnect once transparently");

  const uplinkSrc = fs.readFileSync(path.join(__dirname, "../src/uplink.js"), "utf8");
  assert.ok(uplinkSrc.includes("ws._socket.setNoDelay(true)"));
});
