"use strict";
// v10.4: hub gateway / WS pipeline / settings-sync parity with the redrelay
// agent (REDRELAY_LOOP round 006).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  MAX_GATEWAY_PIPELINE_COMMANDS,
  parseStrictDbIndex,
  clampGatewayTimeoutMs,
  validateAgentSettingsPatch
} = require("../src/relay");

const serverSrc = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
const relaySrc = fs.readFileSync(path.join(__dirname, "..", "src", "relay.js"), "utf8");

test("parseStrictDbIndex accepts plain digit DB indexes 0-31", () => {
  assert.equal(parseStrictDbIndex("0"), 0);
  assert.equal(parseStrictDbIndex("31"), 31);
  assert.equal(parseStrictDbIndex(0), 0);
  assert.equal(parseStrictDbIndex(7), 7);
  assert.equal(parseStrictDbIndex("07"), 7);
});

test("parseStrictDbIndex rejects fractions, blanks, signs and non-digits", () => {
  for (const bad of ["-1", "32", "1.5", 1.5, " ", "", "abc", null, undefined, true, false, {}, [], "1e1", "+1", "0x1"]) {
    assert.equal(parseStrictDbIndex(bad), null, JSON.stringify(bad) + " must be rejected");
  }
});

test("clampGatewayTimeoutMs clamps into [min, max] and accepts numeric strings", () => {
  assert.equal(clampGatewayTimeoutMs(10, 4000, 500, 15000), 500);
  assert.equal(clampGatewayTimeoutMs(999999, 4000, 500, 15000), 15000);
  assert.equal(clampGatewayTimeoutMs(2000, 4000, 500, 15000), 2000);
  assert.equal(clampGatewayTimeoutMs("2500", 4000, 500, 15000), 2500);
  assert.equal(clampGatewayTimeoutMs(" 2500 ", 4000, 500, 15000), 2500);
  assert.equal(clampGatewayTimeoutMs(10, 8000, 1000, 30000), 1000);
  assert.equal(clampGatewayTimeoutMs(999999, 8000, 1000, 30000), 30000);
});

test("clampGatewayTimeoutMs falls back instead of returning NaN", () => {
  for (const bad of ["abc", NaN, true, false, null, undefined, "", " ", -50, 0, {}, [], Infinity]) {
    const out = clampGatewayTimeoutMs(bad, 4000, 500, 15000);
    assert.equal(out, 4000, JSON.stringify(bad) + " must fall back");
    assert.equal(Number.isFinite(out), true);
  }
  assert.equal(clampGatewayTimeoutMs("abc", 8000, 1000, 30000), 8000);
});

test("MAX_GATEWAY_PIPELINE_COMMANDS is 500 and enforced on HTTP + WS pipeline", () => {
  assert.equal(MAX_GATEWAY_PIPELINE_COMMANDS, 500);
  assert.match(serverSrc, /req\.body\.length > MAX_GATEWAY_PIPELINE_COMMANDS/);
  assert.match(relaySrc, /pipeline\.length > MAX_GATEWAY_PIPELINE_COMMANDS/);
  // WS pipeline items are validated before reaching the agent.
  // v10.6 (round 008): pipeline items use the shared command-array gate
  // (blank/numeric command heads rejected too), same as single commands.
  assert.match(relaySrc, /isValidRedisCommandArray\(item\)/);
  assert.match(serverSrc, /isValidRedisCommandArray\(item\)/);
});

test("WS pipeline success and error frames track meta.bytesOut", () => {
  // v10.5 (round 007) + v10.6 (round 008): all client frames go through
  // sendClientFrame -> sendWsJsonWithTelemetry, the single place that
  // increments meta.bytesOut.
  assert.match(relaySrc, /const sendClientFrame = \(ws, meta, obj\) => \{/);
  assert.match(relaySrc, /meta\.bytesOut = \(meta\.bytesOut \|\| 0\) \+ Buffer\.byteLength\(respStr, "utf8"\)/);
  const pipeStart = relaySrc.indexOf("Array.isArray(pipeline)");
  const cmdStart = relaySrc.indexOf("Array.isArray(cmd)", pipeStart);
  assert.ok(pipeStart > 0 && cmdStart > pipeStart);
  assert.match(relaySrc.slice(pipeStart, cmdStart), /sendClientFrame\(ws, meta, \{ id, correlationId: out\.correlationId, ok: true, results: out\.results/);
  const catchStart = relaySrc.indexOf("} catch (err) {", cmdStart);
  assert.ok(catchStart > cmdStart);
  assert.match(relaySrc.slice(catchStart, catchStart + 600), /sendClientFrame\(ws, meta, \{ id, correlationId, ok: false, code: err\.statusCode/);
});

test("HTTP gateway uses strict DB parsing and NaN-safe timeouts", () => {
  assert.equal((serverSrc.match(/parseStrictDbIndex\(req\.params\.db\)/g) || []).length, 2);
  assert.doesNotMatch(serverSrc, /Number\(req\.params\.db\)/);
  assert.match(serverSrc, /clampGatewayTimeoutMs\(req\.headers\["x-timeout-ms"\], 4000, 500, 15000\)/);
  assert.match(serverSrc, /clampGatewayTimeoutMs\(req\.headers\["x-timeout-ms"\], 8000, 1000, 30000\)/);
  assert.match(relaySrc, /clampGatewayTimeoutMs\(timeoutMs, 8000, 1000, 30000\)/);
  assert.match(relaySrc, /clampGatewayTimeoutMs\(timeoutMs, 4000, 500, 15000\)/);
  assert.doesNotMatch(serverSrc, /Math\.min\(15000, Math\.max\(500, Number\(req\.headers/);
  assert.doesNotMatch(relaySrc, /Math\.min\(30000, Number\(timeoutMs/);
  assert.doesNotMatch(relaySrc, /Math\.min\(15000, Number\(timeoutMs/);
});

test("validateAgentSettingsPatch accepts a valid node config patch", () => {
  const patch = validateAgentSettingsPatch({
    redisMaxMemory: "512MB",
    redisEvictionPolicy: "allkeys-lru",
    powerOverride: "auto",
    aofEnabled: true,
    maxPipelineSize: "100",
    maxResponseBytes: 4194304,
    telemetryIntervalMs: 15000,
    gpsIntervalMs: 60000,
    backupIntervalMin: 60,
    backupRetentionCount: 10,
    backupEncrypt: false,
    thermalEcoOn: 39,
    thermalThrottleOn: 43,
    thermalHardCutoffC: 46,
    telemetry: { deviceInfo: true, gps: false },
    offsiteBackup: { enabled: false, endpoint: "", bucket: "", region: "auto" }
  });
  assert.equal(patch.redisMaxMemory, "512mb");
  assert.equal(patch.maxPipelineSize, 100);
  assert.equal(patch.backupEncrypt, false);
  assert.deepEqual(validateAgentSettingsPatch({}), {});
});

test("validateAgentSettingsPatch mirrors agent thermal clamping", () => {
  const patch = validateAgentSettingsPatch({ thermalEcoOn: 10, thermalThrottleOn: 99, thermalHardCutoffC: 200 });
  assert.equal(patch.thermalEcoOn, 30);
  assert.equal(patch.thermalThrottleOn, 75);
  assert.equal(patch.thermalHardCutoffC, 85);
});

test("validateAgentSettingsPatch rejects boolean/empty/fractional numeric fields", () => {
  for (const bad of [
    { maxPipelineSize: true },
    { maxPipelineSize: "" },
    { maxPipelineSize: " " },
    { maxPipelineSize: 10.5 },
    { maxPipelineSize: 9 },
    { maxPipelineSize: 501 },
    { maxResponseBytes: null },
    { telemetryIntervalMs: "abc" },
    { gpsIntervalMs: 1000 },
    { backupIntervalMin: [] },
    { backupRetentionCount: 0 },
    { thermalEcoOn: true },
    { thermalHardCutoffC: 46.5 }
  ]) {
    assert.throws(() => validateAgentSettingsPatch(bad), (err) => err.statusCode === 400, JSON.stringify(bad));
  }
});

test("validateAgentSettingsPatch rejects bad string and boolean fields", () => {
  for (const bad of [
    { redisMaxMemory: 512 },
    { redisMaxMemory: "" },
    { redisMaxMemory: "lots" },
    { redisEvictionPolicy: 42 },
    { redisEvictionPolicy: "random-ish" },
    { powerOverride: true },
    { powerOverride: "turbo" },
    { redisBackend: "podman" },
    { aofEnabled: "yes" },
    { backupEncrypt: {} },
    { telemetry: "all" },
    { telemetry: { gps: "maybe" } },
    { offsiteBackup: [] },
    { offsiteBackup: { endpoint: "http://example.com" } },
    { offsiteBackup: { bucket: 123 } }
  ]) {
    assert.throws(() => validateAgentSettingsPatch(bad), (err) => err.statusCode === 400, JSON.stringify(bad));
  }
  assert.throws(() => validateAgentSettingsPatch(null), (err) => err.statusCode === 400);
  assert.throws(() => validateAgentSettingsPatch([]), (err) => err.statusCode === 400);
});

test("settings route validates before sending agent_config_update", () => {
  assert.match(serverSrc, /const patch = validateAgentSettingsPatch\(raw\);/);
  assert.match(serverSrc, /op: "agent_config_update", payload: patch/);
});
