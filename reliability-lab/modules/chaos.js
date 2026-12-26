"use strict";

const path = require("path");
const { performance } = require("perf_hooks");
const { REPO_ROOT } = require("../lib/env");
const { EphemeralRedis, LocalGatewayHarness } = require("../lib/harness");
const { mulberry32 } = require("../lib/safety");
const { RedRelayClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "client"));
const { RespClient } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));
const { IdempotencyManager } = require(path.join(REPO_ROOT, "central-hub", "src", "utils", "idempotency"));

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

function unwrap(v) {
  return v && typeof v === "object" && "result" in v ? v.result : v;
}

async function scenarioWsDisconnect(rng) {
  const gw = new LocalGatewayHarness();
  const { url, token } = await gw.start();
  const client = new RedRelayClient({ url, token, db: 0, allowInsecure: true, reconnectBaseMs: 70, reconnectMaxMs: 200 });
  try {
    await client.connect();
    const val = "chaos_" + Math.floor(rng() * 1e6);
    await client.cmd(["SET", "chaos:ws:key", val]);
    gw.dropAllClients(1006, "Injected TCP/WS cut");
    await waitFor(() => gw.sockets.size === 0, 1000, 15);
    const reconnected = await waitFor(() => gw.sockets.size > 0, 3500, 25);
    const got = reconnected ? unwrap(await client.cmd(["GET", "chaos:ws:key"])) : null;
    const ok = reconnected && got === val;
    return {
      id: "websocket-disconnect",
      objective: "Verify WS drop recovery and post-recovery read integrity",
      initialState: "Connected SDK client with committed key chaos:ws:key",
      injectionMethod: "Abrupt server-side ws.terminate() (code 1006)",
      expectedBehavior: "SDK reconnects automatically and reads exact persisted value",
      actualBehavior: ok ? "Reconnected and verified exact value" : ("reconnected=" + reconnected + " got=" + String(got)),
      recoveryVerified: reconnected,
      dataIntegrityVerified: got === val,
      status: ok ? "PASS" : "FAIL",
      detail: ok ? "Recovered cleanly" : ("Expected " + val + ", got " + String(got))
    };
  } finally {
    client.close();
    await gw.stop();
  }
}

async function scenarioNetworkDelayTimeout() {
  const gw = new LocalGatewayHarness();
  const { url, token } = await gw.start();
  const client = new RedRelayClient({ url, token, db: 0, allowInsecure: true, timeoutMs: 180 });
  try {
    await client.connect();
    await client.cmd(["SET", "chaos:counter", "0"]);
    gw.delayMs = 450;
    let errCaught = null;
    try { await client.cmd(["INCR", "chaos:counter"]); }
    catch (e) { errCaught = e; }
    gw.delayMs = 0;
    await new Promise((r) => setTimeout(r, 520));
    if (gw.sockets.size === 0) await client.connect().catch(() => {});
    const afterVal = unwrap(await client.cmd(["GET", "chaos:counter"]));
    const finalCount = Number(afterVal);
    // Crucial: SDK must NOT blindly retry non-idempotent INCR on timeout!
    const ok = Boolean(errCaught) && finalCount === 1;
    return {
      id: "network-delay-timeout",
      objective: "Verify timeout marks ambiguous outcome and never double-applies non-idempotent INCR",
      initialState: "chaos:counter = 0",
      injectionMethod: "450ms server delay > 180ms client timeout on INCR",
      expectedBehavior: "Client times out without blind retry; server counter increments at most once (final=1)",
      actualBehavior: `err=${errCaught ? errCaught.message : "none"}, ambiguous=${Boolean(errCaught && errCaught.ambiguousOutcome)}, finalCount=${finalCount}`,
      recoveryVerified: ok,
      dataIntegrityVerified: finalCount === 1,
      status: ok ? "PASS" : "FAIL",
      detail: `finalCount=${finalCount} ambiguousOutcome=${Boolean(errCaught && errCaught.ambiguousOutcome)}`
    };
  } finally {
    client.close();
    await gw.stop();
  }
}

async function scenarioDuplicateIdempotency() {
  const mgr = new IdempotencyManager(15000, 1000);
  let executions = 0;
  const work = async () => {
    executions++;
    await new Promise((r) => setTimeout(r, 30));
    return { ok: true, result: 42 };
  };
  const [r1, r2] = await Promise.all([
    mgr.run("lab:idem:1", ["INCR", "orders"], work),
    mgr.run("lab:idem:1", ["INCR", "orders"], work)
  ]);
  let mismatchBlocked = false;
  try { await mgr.run("lab:idem:1", ["INCR", "other_key"], work); }
  catch (e) { mismatchBlocked = e.statusCode === 409; }
  const ok = executions === 1 && r1.result === 42 && r2.result === 42 && mismatchBlocked;
  return {
    id: "duplicate-idempotency",
    objective: "Verify duplicate concurrent writes execute exactly once and payload mismatch returns 409",
    initialState: "Fresh IdempotencyManager with 0 executions",
    injectionMethod: "Concurrent duplicate request + conflicting payload reuse on same idempotencyKey",
    expectedBehavior: "executions=1, both callers receive 42, conflicting payload rejected with 409",
    actualBehavior: `executions=${executions}, mismatch409=${mismatchBlocked}`,
    recoveryVerified: ok,
    dataIntegrityVerified: executions === 1,
    status: ok ? "PASS" : "FAIL",
    detail: `executions=${executions} mismatch409=${mismatchBlocked}`
  };
}

async function scenarioRedisRestart() {
  if (!EphemeralRedis.isAvailable()) {
    return {
      id: "redis-restart",
      objective: "Verify AOF persistence survives sudden SIGKILL and restart of redis-server",
      initialState: "redis-server binary unavailable locally",
      injectionMethod: "SIGKILL ephemeral redis-server",
      expectedBehavior: "Committed keys readable after restart",
      actualBehavior: "Skipped: redis-server binary not on PATH",
      recoveryVerified: false,
      dataIntegrityVerified: false,
      status: "SKIPPED",
      detail: "redis-server not installed on local PATH; executes in Render Lab Docker container"
    };
  }
  const eph = new EphemeralRedis({ appendOnly: true });
  let c1 = null;
  let c2 = null;
  try {
    const info = await eph.start();
    c1 = new RespClient(info.url, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
    await c1.connect();
    await c1.call(["SET", "chaos:aof:persist", "survived_sigkill"]);
    c1.close();
    c1 = null;

    await eph.killHard();
    await eph.start();

    c2 = new RespClient(info.url, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
    await c2.connect();
    const got = await c2.call(["GET", "chaos:aof:persist"]);
    c2.close();
    c2 = null;
    const ok = got === "survived_sigkill";
    return {
      id: "redis-restart",
      objective: "Verify AOF persistence survives sudden SIGKILL and restart of redis-server",
      initialState: "Ephemeral Redis running with appendonly=yes, appendfsync=always",
      injectionMethod: "Hard SIGKILL followed by restart on same port/dir",
      expectedBehavior: "Key chaos:aof:persist equals survived_sigkill after restart",
      actualBehavior: "Read back: " + String(got),
      recoveryVerified: ok,
      dataIntegrityVerified: ok,
      status: ok ? "PASS" : "FAIL",
      detail: ok ? "AOF data survived SIGKILL" : ("Lost data after SIGKILL: " + String(got))
    };
  } finally {
    if (c1) c1.close();
    if (c2) c2.close();
    await eph.stopAndClean();
  }
}

const SCENARIOS = {
  "websocket-disconnect": scenarioWsDisconnect,
  "network-delay-timeout": scenarioNetworkDelayTimeout,
  "duplicate-idempotency": scenarioDuplicateIdempotency,
  "redis-restart": scenarioRedisRestart
};

async function runChaos(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const seed = Number(opts.seed || 20261226);
  const rng = mulberry32(seed);
  const chosen = opts.scenario ? [opts.scenario] : Object.keys(SCENARIOS);
  const cases = [];

  for (const name of chosen) {
    const fn = SCENARIOS[name];
    if (!fn) {
      cases.push({ id: name, status: "NOT_IMPLEMENTED", detail: "Unknown chaos scenario: " + name });
      continue;
    }
    emit({ module: "chaos", scenario: name, message: "Running chaos scenario: " + name });
    try {
      cases.push(await fn(rng));
    } catch (err) {
      cases.push({ id: name, status: "FAIL", detail: err.message });
    }
  }

  const failed = cases.some((c) => c.status === "FAIL");
  return {
    module: "chaos",
    seed,
    status: failed ? "FAIL" : "PASS",
    durationMs: Math.round(performance.now() - t0),
    note: `seed=${seed} scenarios=${cases.length}`,
    cases
  };
}

module.exports = { runChaos, SCENARIOS };
