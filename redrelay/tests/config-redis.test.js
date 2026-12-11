"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validateConfigPatch, loadConfig } = require("../src/config");
const { collectTelemetry } = require("../src/telemetry");
const { RedisManager } = require("../src/redis-manager");
const { resetGuardForTest } = require("../src/security");

test("Config schema validation enforces HTTPS hubUrl and valid bounds", () => {
  assert.equal(validateConfigPatch("hubUrl", "https://redrelay-hub.onrender.com/"), "https://redrelay-hub.onrender.com");
  assert.equal(validateConfigPatch("hubUrl", "http://localhost:3000"), "http://localhost:3000");
  assert.throws(() => validateConfigPatch("hubUrl", "http://evil.example.com"), /Insecure hubUrl/);
  assert.throws(() => validateConfigPatch("redisMaxMemory", "999tb"), /redisMaxMemory/);
  assert.equal(validateConfigPatch("redisEvictionPolicy", "noeviction"), "noeviction");
  assert.throws(() => validateConfigPatch("redisEvictionPolicy", "random-invalid"), /Invalid eviction/);
  assert.equal(validateConfigPatch("gps", "false"), false);
  assert.equal(validateConfigPatch("gps", "true"), true);
  assert.throws(() => validateConfigPatch("telemetryIntervalMs", 100), /between 5000/);
});

test("Telemetry privacy gates redact disabled categories and default GPS to OFF", async () => {
  const cfg = {
    deviceName: "TestNode",
    telemetry: { deviceInfo: false, battery: false, network: false, networkDetails: false, gps: false },
    thermalHardCutoffC: 46
  };
  const snap = await collectTelemetry({ cfg, force: true });
  assert.equal(snap.gps.enabled, false);
  assert.equal(snap.gps.available, false);
  assert.equal(snap.device.redacted, true);
  assert.equal(snap.battery.redacted, true);
  assert.equal(snap.network.redacted, true);
});

test("RedisManager validates DB index 0..31 on all paths", async () => {
  resetGuardForTest();
  const rm = new RedisManager(loadConfig());
  assert.equal(rm.validateDb(0), 0);
  assert.equal(rm.validateDb(31), 31);
  assert.throws(() => rm.validateDb(-1), /0 and 31/);
  assert.throws(() => rm.validateDb(32), /0 and 31/);
  assert.throws(() => rm.validateDb(1.5), /0 and 31/);
  await assert.rejects(() => rm.execPipeline(99, [["PING"]], "readwrite", "test", false), /0 and 31/);
});

test("key_set rejects unsupported key type with HTTP 400 (never returns saved:true)", async () => {
  resetGuardForTest();
  const mockClient = { multi: () => ({ exec: async () => [] }) };
  const rm = new RedisManager(loadConfig(), () => mockClient);
  await assert.rejects(
    () => rm.handleAdminOp("key_set", { db: 0, key: "k1", type: "stream_invalid", value: "x" }),
    (err) => err.statusCode === 400 && /Unsupported key type/.test(err.message)
  );
});

test("db_import accurately reports partial failures and never inflates imported count", async () => {
  resetGuardForTest();
  const mockClient = {
    pipeline() {
      const ops = [];
      return {
        set(k, v) { ops.push(["SET", k, v]); },
        del(k) { ops.push(["DEL", k]); },
        hset(k, v) { ops.push(["HSET", k, v]); },
        async exec() {
          return ops.map(([, k]) => {
            if (k === "fail_key") return [new Error("OOM command not allowed"), null];
            return [null, "OK"];
          });
        }
      };
    }
  };
  const rm = new RedisManager(loadConfig(), () => mockClient);
  const res = await rm.handleAdminOp("db_import", {
    db: 0,
    records: [
      { key: "ok_key", type: "string", ttl: -1, value: "hello" },
      { key: "fail_key", type: "string", ttl: -1, value: "boom" },
      { key: "bad_type_key", type: "unknown_type", ttl: -1, value: "x" }
    ]
  });

  assert.equal(res.total, 3);
  assert.equal(res.imported, 1);
  assert.equal(res.failedCount, 2);
  assert.equal(res.partial, true);
  assert.equal(res.allSucceeded, false);
  assert.ok(res.failed.some((f) => f.key === "fail_key" && /OOM/.test(f.error)));
  assert.ok(res.failed.some((f) => f.key === "bad_type_key" && /Unsupported/.test(f.error)));
});

test("Live Redis integration (skipped unless RUN_LIVE_REDIS_TESTS=1)", { skip: process.env.RUN_LIVE_REDIS_TESTS !== "1" }, async () => {
  resetGuardForTest();
  const rm = new RedisManager(loadConfig());
  await rm.startServer();
  try {
    const setOut = await rm.execCommand(0, ["SET", "__rr_live_test", "ok", "EX", "30"], "readwrite", "live-test", false);
    assert.equal(setOut.result, "OK");
    const getOut = await rm.execCommand(0, ["GET", "__rr_live_test"], "readonly", "live-test", false);
    assert.equal(getOut.result, "ok");
    const bgsaveOut = await rm.handleAdminOp("bgsave", {});
    assert.equal(bgsaveOut.saved, true);
  } finally {
    await rm.stopServer();
  }
});
