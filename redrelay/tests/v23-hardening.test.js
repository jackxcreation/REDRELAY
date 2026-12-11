"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DaemonSupervisor } = require("../src/supervisor");
const { RedisManager } = require("../src/redis-manager");
const { HubUplink } = require("../src/uplink");
const { guardState, updateGuardPolicy, resetGuardForTest } = require("../src/security");

test("v2.3: Redis config file keeps requirepass out of argv and disables periodic RDB forks under AOF", () => {
  const cfg = { redisPassword: "super_secret_redis_pw", aofEnabled: true, redisMaxMemory: "384mb", redisEvictionPolicy: "noeviction", redisUseUnixSocket: false };
  const rm = new RedisManager(cfg);
  const tmpConf = path.join(os.tmpdir(), "rr-test-redis-" + Date.now() + ".conf");
  rm.writeRedisConfigFile(tmpConf);
  const text = fs.readFileSync(tmpConf, "utf8");
  assert.ok(text.includes('requirepass "super_secret_redis_pw"'));
  assert.ok(text.includes('save ""'));
  assert.ok(text.includes("no-appendfsync-on-rewrite yes"));
  assert.ok(text.includes("lazyfree-lazy-user-del yes"));
  assert.ok(text.includes("latency-monitor-threshold 20"));
  fs.unlinkSync(tmpConf);
});

test("v2.3: Uplink caps oversized responses with 413 instead of crashing WS (code 1009)", async () => {
  const sent = [];
  const fakeRedis = {
    async execCommand() {
      return { result: "X".repeat(2000), ms: 0.5, timings: { redis_ms: 0.5, agent_processing_ms: 0.8 } };
    }
  };
  const uplink = new HubUplink({ hubUrl: "https://hub.example.com", maxResponseBytes: 512 }, fakeRedis);
  uplink.ws = { readyState: 1, bufferedAmount: 0, send(str) { sent.push(JSON.parse(str)); } };
  uplink.connected = true;

  await uplink.handleHubMessage({ type: "redis_cmd", reqId: "req_big1", db: 0, cmd: ["GET", "huge_key"], role: "readwrite" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ok, false);
  assert.equal(sent[0].code, 413);
  assert.match(sent[0].error, /exceeds uplink frame cap/);

  // Fast hub_ping -> hub_pong check
  await uplink.handleHubMessage({ type: "hub_ping", pingId: "p1", ts: 12345 });
  assert.equal(sent[1].type, "hub_pong");
  assert.equal(sent[1].pingId, "p1");
});

test("v2.3: DaemonSupervisor enforces bounded respawn backoff and stops after maxCrashes", () => {
  const sup = new DaemonSupervisor({ maxCrashes: 3, windowMs: 60000 });
  const t0 = 100000;
  const r1 = sup.recordExit(1, null, t0);
  assert.equal(r1.shouldRespawn, true);
  assert.equal(r1.delayMs, 1500);
  const r2 = sup.recordExit(1, null, t0 + 1000);
  assert.equal(r2.shouldRespawn, true);
  assert.equal(r2.delayMs, 3000);
  const r3 = sup.recordExit(1, null, t0 + 2000);
  assert.equal(r3.shouldRespawn, true);
  const r4 = sup.recordExit(1, null, t0 + 3000);
  assert.equal(r4.shouldRespawn, false);
  assert.equal(r4.exhausted, true);
});

test("v2.3: Thermal throttle uses queue-depth limit instead of choking concurrency to 8", () => {
  resetGuardForTest();
  updateGuardPolicy("thermal_throttle", 43.5, "auto", 46);
  assert.equal(guardState.maxConcurrentOps, 64);
  assert.equal(guardState.maxQueueDepth, 32);
  resetGuardForTest();
});
