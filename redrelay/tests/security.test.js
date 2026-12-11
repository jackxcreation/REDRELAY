"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  runWithGuard,
  guardState,
  updateGuardPolicy,
  setMaxConcurrentOpsForTest,
  resetGuardForTest,
  isCommandAllowed
} = require("../src/security");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("P0-1: Concurrency guard strictly enforces limit=1 with 6 queued ops", async () => {
  resetGuardForTest();
  setMaxConcurrentOpsForTest(1);

  let current = 0;
  let peak = 0;
  const tasks = Array.from({ length: 6 }, () =>
    runWithGuard(async () => {
      current++;
      if (current > peak) peak = current;
      await sleep(25);
      current--;
      return true;
    }, false)
  );

  const results = await Promise.all(tasks);
  assert.equal(results.length, 6);
  assert.equal(peak, 1, "Peak simultaneous operations must NEVER exceed 1 (was " + peak + ")");
  assert.equal(guardState.activeOps, 0);
  assert.equal(guardState.queuedOps, 0);
});

test("P0-1: Concurrency guard strictly enforces limit=3 with 12 queued ops", async () => {
  resetGuardForTest();
  setMaxConcurrentOpsForTest(3);

  let current = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 12 }, () =>
    runWithGuard(async () => {
      current++;
      if (current > peak) peak = current;
      await sleep(20);
      current--;
    }, false)
  ));
  assert.ok(peak <= 3, "Peak concurrent ops must be <= 3, got " + peak);
  assert.equal(guardState.activeOps, 0);
});

test("Deadline already expired rejects immediately even when queue is free", async () => {
  resetGuardForTest();
  await assert.rejects(
    () => runWithGuard(async () => "should_not_run", { isWrite: false, deadlineMs: Date.now() - 10 }),
    (err) => err.statusCode === 504
  );
  assert.equal(guardState.activeOps, 0);
});

test("AbortSignal cancels queued request without executing fn", async () => {
  resetGuardForTest();
  setMaxConcurrentOpsForTest(1);

  let executedSecond = false;
  const first = runWithGuard(async () => { await sleep(80); return "first"; }, false);

  const ctrl = new AbortController();
  const second = runWithGuard(async () => { executedSecond = true; return "second"; }, { isWrite: false, signal: ctrl.signal });

  await sleep(15);
  ctrl.abort();

  await assert.rejects(() => second, (err) => err.statusCode === 499);
  assert.equal(await first, "first");
  assert.equal(executedSecond, false);
  assert.equal(guardState.activeOps, 0);
});

test("Thermal hard safety cutoff blocks writes at >=46C even when powerOverride=performance", async () => {
  resetGuardForTest();
  updateGuardPolicy("performance", 47, "performance", 46);

  // Writes must be blocked
  await assert.rejects(
    () => runWithGuard(async () => "write_ok", { isWrite: true }),
    (err) => err.statusCode === 503 && /thermal/i.test(err.message)
  );

  // Reads still allowed
  const readVal = await runWithGuard(async () => "read_ok", { isWrite: false });
  assert.equal(readVal, "read_ok");
  resetGuardForTest();
});

test("Command allowlist blocks dangerous commands and enforces readonly role", () => {
  assert.equal(isCommandAllowed("GET", "readonly", false), true);
  assert.equal(isCommandAllowed("SET", "readonly", false), false);
  assert.equal(isCommandAllowed("SET", "readwrite", false), true);
  assert.equal(isCommandAllowed("FLUSHALL", "admin", true), false);
  assert.equal(isCommandAllowed("CONFIG", "admin", true), false);
  assert.equal(isCommandAllowed("EVAL", "readwrite", false), false);
  assert.equal(isCommandAllowed("INFO", "admin", true), true);
});
