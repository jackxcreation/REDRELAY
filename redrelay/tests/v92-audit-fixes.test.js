"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadConfig } = require("../src/config");
const { RedisManager } = require("../src/redis-manager");

test("v9.2 Audit P1: validateDb strictly enforces DB 0 on Redis Cluster and respects configuredDbCount", () => {
  const clusterCfg = Object.assign(loadConfig(), { isCluster: true, configuredDbCount: 1 });
  const rmCluster = new RedisManager(clusterCfg);
  assert.equal(rmCluster.validateDb(0), 0);
  assert.throws(() => rmCluster.validateDb(1), /between 0 and 0/i);
  assert.throws(() => rmCluster.validateDb(15), /between 0 and 0/i);

  const customCfg = Object.assign(loadConfig(), { isCluster: false, configuredDbCount: 16 });
  const rm16 = new RedisManager(customCfg);
  assert.equal(rm16.validateDb(15), 15);
  assert.throws(() => rm16.validateDb(16), /between 0 and 15/i);
});

test("v9.2 Audit P1: stopServer NEVER sends SHUTDOWN to an external/unowned Redis backend", async () => {
  const called = [];
  const mockClient = {
    async call(...args) { called.push(args); return "OK"; },
    disconnect() { called.push(["DISCONNECT"]); }
  };
  const extCfg = Object.assign(loadConfig(), { redisBackend: "external" });
  const rm = new RedisManager(extCfg, () => mockClient);
  rm.activeBackend = "external";
  rm._ownsRedisProcess = false;
  rm.adminClients.set(0, mockClient);

  await rm.stopServer();
  assert.equal(called.some((c) => c[0] === "SHUTDOWN"), false, "External Redis must NEVER receive SHUTDOWN SAVE");
  assert.equal(called.some((c) => c[0] === "DISCONNECT"), true, "Local client sockets must still disconnect cleanly");
});
