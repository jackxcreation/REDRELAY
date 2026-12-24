"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { validateHubUrl, validateConfigPatch } = require("../src/config");
const { parseBatteryPercentage, parseBatteryTempC } = require("../src/telemetry");
const { HubUplink, parseReconnectDelayMs } = require("../src/uplink");
const { handleBackupCli, handleConfig } = require("../src/cli");

test("v10.3 validateHubUrl: IPv6 loopback, localhost, https accepted", () => {
  assert.equal(validateHubUrl("http://[::1]:3000"), "http://[::1]:3000");
  assert.equal(validateHubUrl("http://localhost:3000"), "http://localhost:3000");
  assert.equal(validateHubUrl("http://127.0.0.1:3000/"), "http://127.0.0.1:3000");
  assert.equal(validateHubUrl("https://redrelay.onrender.com"), "https://redrelay.onrender.com");
});

test("v10.3 validateHubUrl: remote http, embedded credentials, garbage rejected", () => {
  assert.throws(() => validateHubUrl("http://example.com"), /Insecure hubUrl/);
  assert.throws(() => validateHubUrl("https://user:pass@redrelay.onrender.com"), /embedded credentials/);
  assert.throws(() => validateHubUrl("https://user@redrelay.onrender.com"), /embedded credentials/);
  assert.throws(() => validateHubUrl(""), /Invalid hubUrl/);
  assert.throws(() => validateHubUrl("not a url"), /Invalid hubUrl/);
  assert.throws(() => validateHubUrl(null), /Invalid hubUrl/);
  assert.throws(() => validateHubUrl(123), /Invalid hubUrl/);
});

test("v10.3 validateConfigPatch: numeric type leaks rejected, integers accepted", () => {
  assert.equal(validateConfigPatch("telemetryIntervalMs", 5000), 5000);
  assert.equal(validateConfigPatch("telemetryIntervalMs", "60000"), 60000);
  for (const bad of [true, false, "", "  ", NaN, null, [], {}, 5000.5, "5000.5", "abc", 4999, 300001]) {
    assert.throws(() => validateConfigPatch("telemetryIntervalMs", bad), /telemetryIntervalMs/, String(bad));
  }
  assert.equal(validateConfigPatch("backupIntervalMin", "60"), 60);
  assert.throws(() => validateConfigPatch("backupIntervalMin", true), /backupIntervalMin/);
  assert.equal(validateConfigPatch("thermalHardCutoffC", 46), 46);
  assert.throws(() => validateConfigPatch("thermalHardCutoffC", true), /thermalHardCutoffC/);
  assert.throws(() => validateConfigPatch("thermalHardCutoffC", ""), /thermalHardCutoffC/);
  assert.equal(validateConfigPatch("maxResponseBytes", 4194304), 4194304);
  assert.throws(() => validateConfigPatch("maxResponseBytes", 1024), /maxResponseBytes/);
  assert.throws(() => validateConfigPatch("maxResponseBytes", false), /maxResponseBytes/);
});

test("v10.3 validateConfigPatch: string/bool type leaks rejected", () => {
  assert.equal(validateConfigPatch("deviceName", "My Node"), "My Node");
  assert.throws(() => validateConfigPatch("deviceName", {}), /deviceName/);
  assert.throws(() => validateConfigPatch("deviceName", true), /deviceName/);
  assert.equal(validateConfigPatch("redisMaxMemory", "256mb"), "256mb");
  assert.throws(() => validateConfigPatch("redisMaxMemory", ["256mb"]), /redisMaxMemory/);
  assert.equal(validateConfigPatch("gps", "true"), true);
  assert.equal(validateConfigPatch("gps", false), false);
  assert.throws(() => validateConfigPatch("gps", ["true"]), /gps/);
  assert.throws(() => validateConfigPatch("gps", null), /gps/);
});

test("v10.3 parseBatteryPercentage: genuine 0 kept, empty/garbage unknown", () => {
  assert.equal(parseBatteryPercentage("0"), 0);
  assert.equal(parseBatteryPercentage("100"), 100);
  assert.equal(parseBatteryPercentage(" 57\n"), 57);
  assert.equal(parseBatteryPercentage(0), 0);
  assert.equal(parseBatteryPercentage(""), null);
  assert.equal(parseBatteryPercentage("-1"), null);
  assert.equal(parseBatteryPercentage("101"), null);
  assert.equal(parseBatteryPercentage("abc"), null);
  assert.equal(parseBatteryPercentage(null), null);
  assert.equal(parseBatteryPercentage(undefined), null);
});

test("v10.3 parseBatteryTempC: empty sysfs is unknown, not 0C", () => {
  assert.equal(parseBatteryTempC(""), null);
  assert.equal(parseBatteryTempC("abc"), null);
  assert.equal(parseBatteryTempC(null), null);
  assert.equal(parseBatteryTempC("253"), 25.3);
  assert.equal(parseBatteryTempC("0"), 0);
});

test("v10.3 parseReconnectDelayMs: NaN/garbage cannot spin reconnects", () => {
  assert.equal(parseReconnectDelayMs(2000), 2000);
  assert.equal(parseReconnectDelayMs("3000"), 3000);
  assert.equal(parseReconnectDelayMs("abc"), 2000);
  assert.equal(parseReconnectDelayMs(undefined), 2000);
  assert.equal(parseReconnectDelayMs(true), 2000);
  assert.equal(parseReconnectDelayMs(""), 2000);
  assert.equal(parseReconnectDelayMs(10), 500);
  assert.equal(parseReconnectDelayMs(999999), 15000);
});

test("v10.3 getWsEndpoint: IPv6 ok, credential/insecure wsUrl falls back", () => {
  const mk = (cfg) => new HubUplink(cfg, {}, () => {});
  assert.equal(
    mk({ hubUrl: "http://[::1]:3000" }).getWsEndpoint(),
    "ws://[::1]:3000/_agent/uplink"
  );
  assert.equal(
    mk({ hubUrl: "http://[::1]:3000", wsUrl: "ws://[::1]:3000/custom" }).getWsEndpoint(),
    "ws://[::1]:3000/custom"
  );
  assert.equal(
    mk({ hubUrl: "https://redrelay.onrender.com", wsUrl: "wss://user:pass@redrelay.onrender.com/x" }).getWsEndpoint(),
    "wss://redrelay.onrender.com/_agent/uplink"
  );
  assert.equal(
    mk({ hubUrl: "https://redrelay.onrender.com", wsUrl: "ws://redrelay.onrender.com/x" }).getWsEndpoint(),
    "wss://redrelay.onrender.com/_agent/uplink"
  );
  assert.equal(
    mk({ hubUrl: "https://redrelay.onrender.com", wsUrl: "wss://other.example.com/x" }).getWsEndpoint(),
    "wss://redrelay.onrender.com/_agent/uplink"
  );
});

test("v10.3 reconnect frame actually closes the socket with the hub wait", async () => {
  const up = new HubUplink({ hubUrl: "https://redrelay.onrender.com" }, {}, () => {});
  let closedWith = null;
  up.ws = { readyState: 1, close: (code) => { closedWith = code; } };
  await up.handleHubMessage({ type: "reconnect", afterMs: "abc" });
  assert.equal(closedWith, 1012);
  assert.equal(up.reconnectDelayMs, 2000);
  assert.equal(up.hubReconnectDelayMs, 2000);
});

test("v10.3 applyConfigPatch: thermal/numeric type leaks rejected before save", async () => {
  const up = new HubUplink({ hubUrl: "https://redrelay.onrender.com", thermalHardCutoffC: 46 }, {}, () => {});
  await assert.rejects(() => up.applyConfigPatch({ thermalHardCutoffC: true }), /thermalHardCutoffC/);
  await assert.rejects(() => up.applyConfigPatch({ thermalEcoOn: "" }), /thermalEcoOn/);
  await assert.rejects(() => up.applyConfigPatch({ maxPipelineSize: "abc" }), /maxPipelineSize/);
  await assert.rejects(() => up.applyConfigPatch({ redisMaxMemory: ["256mb"] }), /redisMaxMemory/);
  assert.equal(up.cfg.thermalHardCutoffC, 46);
});

test("v10.3 cli: unknown backup/config subcommands fail without side effects", async () => {
  const prevExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await handleBackupCli(["delet"]);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    await handleBackupCli(["verify"]);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    handleConfig(["bogus"]);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    handleConfig(["set", "telemetryIntervalMs"]);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
});
