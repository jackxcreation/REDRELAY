"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  checkCommandRangeSafety,
  checkKeyPrefixScope,
  executeCommandWithConsistency,
  registerLifecycleHooks,
  hotCache
} = require("../src/relay");

const NODE = "nd_v94_relay_test";
const OWNER = "owner_v94_relay_test";

function setBridgeHook(fn) {
  registerLifecycleHooks({ onBridgeCommand: fn });
}
function clearBridgeHook() {
  registerLifecycleHooks({ onBridgeCommand: async () => null });
}

test("v9.4 Relay: gateway blocklist covers SWAPDB/MOVE/AUTH/SELECT/MEMORY/OBJECT/COMMAND/LATENCY/RESET/BITOP/XGROUP/INFO/SLOWLOG", () => {
  for (const cmd of ["SWAPDB", "MOVE", "AUTH", "SELECT", "MEMORY", "OBJECT", "COMMAND", "LATENCY", "RESET", "BITOP", "XGROUP", "INFO", "SLOWLOG"]) {
    const r = checkCommandRangeSafety([cmd]);
    assert.equal(r.ok, false, cmd + " must be blocked on the gateway");
    assert.match(r.error, /blocked on gateway/);
  }
  // Ordinary data commands stay allowed on the gateway.
  for (const cmd of [["GET", "k"], ["SET", "k", "v"], ["HGETALL", "h"], ["PING"]]) {
    assert.equal(checkCommandRangeSafety(cmd).ok, true, cmd[0] + " must stay allowed");
  }
});

test("v9.4 Relay: GETEX/PEXPIREAT/SETBIT are single-key commands for keyPrefix scope", () => {
  const principal = { keyPrefix: "app:" };
  assert.equal(checkKeyPrefixScope(principal, ["GETEX", "app:k", "EX", "60"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["GETEX", "other:k"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["PEXPIREAT", "app:k", "9999999999999"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["SETBIT", "app:k", "7", "1"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["SETBIT", "other:k", "7", "1"]), false);
});

test("v9.4 Relay: fast cacheable read is served from hot cache before bridge handling; strong read is not", async () => {
  hotCache.invalidateNode(NODE);
  hotCache.set(NODE, 2, "cfg:1", "cached-val");
  let bridgeCalls = 0;
  setBridgeHook(async () => { bridgeCalls++; return { result: "bridged-val", bridged: true, ms: 1, timings: {} }; });
  try {
    const fast = await executeCommandWithConsistency(NODE, OWNER,
      { type: "redis_cmd", db: 2, cmd: ["GET", "cfg:1"], correlationId: "cid_v94_fast" },
      { consistency: "fast", timeoutMs: 1000 });
    assert.equal(fast.result, "cached-val");
    assert.equal(fast.cached, true);
    assert.equal(bridgeCalls, 0, "bridge must not be consulted on a fast cache hit");

    const strong = await executeCommandWithConsistency(NODE, OWNER,
      { type: "redis_cmd", db: 2, cmd: ["GET", "cfg:1"], correlationId: "cid_v94_strong" },
      { consistency: "strong", timeoutMs: 1000 });
    assert.equal(strong.result, "bridged-val");
    assert.equal(bridgeCalls, 1, "non-fast reads must still go through the bridge");

    // Fast read with no cache entry falls through to the bridge.
    const miss = await executeCommandWithConsistency(NODE, OWNER,
      { type: "redis_cmd", db: 2, cmd: ["GET", "cfg:missing"], correlationId: "cid_v94_miss" },
      { consistency: "fast", timeoutMs: 1000 });
    assert.equal(miss.result, "bridged-val");
    assert.equal(bridgeCalls, 2);
  } finally {
    clearBridgeHook();
    hotCache.invalidateNode(NODE);
  }
});

test("v9.4 Relay: bridged mutating commands invalidate hot-cache entries (incl. new MUTATING_CMDS)", async () => {
  const cases = [
    // [cmd, keys that must be invalidated]
    [["SET", "k1", "v"], ["k1"]],
    [["LMOVE", "src", "dst", "LEFT", "RIGHT"], ["src", "dst"]],
    [["SMOVE", "src", "dst", "m"], ["src", "dst"]],
    [["RPOPLPUSH", "src", "dst"], ["src", "dst"]],
    [["GETEX", "k1", "EX", "60"], ["k1"]],
    [["GETDEL", "k1"], ["k1"]],
    [["PEXPIREAT", "k1", "9999999999999"], ["k1"]],
    [["BITOP", "AND", "dest", "src1", "src2"], ["dest", "src1", "src2"]],
    [["SETBIT", "k1", "7", "1"], ["k1"]],
    [["SETRANGE", "k1", "0", "x"], ["k1"]],
    [["XADD", "stream", "*", "f", "v"], ["stream"]],
    [["PFADD", "hll", "a"], ["hll"]]
  ];
  setBridgeHook(async () => ({ result: "OK", bridged: true, ms: 1, timings: {} }));
  try {
    for (const [cmd, keys] of cases) {
      hotCache.invalidateNode(NODE);
      for (const k of keys) hotCache.set(NODE, 0, k, "stale");
      const out = await executeCommandWithConsistency(NODE, OWNER,
        { type: "redis_cmd", db: 0, cmd, correlationId: "cid_v94_mut" },
        { consistency: "strong", timeoutMs: 1000 });
      assert.equal(out.bridged, true);
      for (const k of keys) {
        assert.equal(hotCache.get(NODE, 0, k).hit, false, cmd[0] + " must invalidate " + k);
      }
    }
  } finally {
    clearBridgeHook();
    hotCache.invalidateNode(NODE);
  }
});

test("v9.4 Relay: WS idempotency scope includes db (source invariant, mirrors HTTP scope)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  assert.ok(src.includes("let frameDb = meta.db;"), "frameDb must default to meta.db for backward compatibility");
  assert.ok(src.includes('":ws:db" + frameDb + ":"'), "single-cmd WS idempotency scope must include frameDb");
  assert.ok(src.includes('":wspipe:db" + frameDb + ":"'), "pipeline WS idempotency scope must include frameDb");
});
