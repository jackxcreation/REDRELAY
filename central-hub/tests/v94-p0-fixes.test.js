"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { matchRedisGlob } = require("../src/pubsub-broker");
const {
  activateBridge, handleBridgeCommand, deactivateBridge,
  NON_IDEMPOTENT_BRIDGE_CMDS, READONLY_BRIDGE_CMDS
} = require("../src/bridge-buffer");
const { HubHotCache } = require("../src/utils/hot-cache");

const SEP = "\u001f";

// ---------- 1. Pub/Sub glob: no ReDoS, * and ? only ----------
test("v9.4 glob: evil pattern completes fast with correct result", () => {
  const evil = "*a".repeat(40) + "b";
  matchRedisGlob(evil, "warmup"); // JIT warmup so timing measures the matcher
  let t0 = performance.now();
  assert.equal(matchRedisGlob(evil, "a".repeat(160)), false);
  assert.ok(performance.now() - t0 < 100, "evil non-match must finish <100ms");
  t0 = performance.now();
  assert.equal(matchRedisGlob(evil, "a".repeat(159) + "b"), true);
  assert.ok(performance.now() - t0 < 100, "evil match must finish <100ms");
});

test("v9.4 glob: * / ? semantics and literal regex metachars", () => {
  assert.equal(matchRedisGlob("chat:*", "chat:room1"), true);
  assert.equal(matchRedisGlob("chat:*", "chat:"), true);
  assert.equal(matchRedisGlob("chat:*", "chat"), false);
  assert.equal(matchRedisGlob("chat:*", "other:room1"), false);
  assert.equal(matchRedisGlob("*", ""), true);
  assert.equal(matchRedisGlob("*", "anything"), true);
  assert.equal(matchRedisGlob("", ""), true);
  assert.equal(matchRedisGlob("", "a"), false);
  assert.equal(matchRedisGlob("*a*b*", "xxaybzz"), true);
  assert.equal(matchRedisGlob("*a*b*", "xxbyazz"), false);

  assert.equal(matchRedisGlob("h?llo", "hello"), true);
  assert.equal(matchRedisGlob("h?llo", "hallo"), true);
  assert.equal(matchRedisGlob("h?llo", "hllo"), false);
  assert.equal(matchRedisGlob("h?llo", "heello"), false);
  assert.equal(matchRedisGlob("?", ""), false);
  assert.equal(matchRedisGlob("???", "abc"), true);

  // Regex metachars are literal, never pattern syntax.
  assert.equal(matchRedisGlob("a.c", "a.c"), true);
  assert.equal(matchRedisGlob("a.c", "abc"), false);
  assert.equal(matchRedisGlob("a+c", "a+c"), true);
  assert.equal(matchRedisGlob("a+c", "aaac"), false);
  assert.equal(matchRedisGlob("a(b)c", "a(b)c"), true);
  assert.equal(matchRedisGlob("a(b)c", "abc"), false);
  assert.equal(matchRedisGlob("a[bc]", "a[bc]"), true);
  assert.equal(matchRedisGlob("a[bc]", "ab"), false);
  assert.equal(matchRedisGlob("a\\b", "a\\b"), true);
  assert.equal(matchRedisGlob("a\\b", "ab"), false);
  assert.equal(matchRedisGlob("price$^|x", "price$^|x"), true);
  assert.equal(matchRedisGlob("*.log", "app.log"), true);
  assert.equal(matchRedisGlob("*.log", "appXlog"), false);
});

// ---------- 2/5. Source invariants: no founder fallback, static cache headers ----------
test("v9.4 source: no hardcoded jack09 fallback; static cache headers present", () => {
  const vault = fs.readFileSync(path.join(__dirname, "..", "src", "admin-vault-orchestrator.js"), "utf8");
  assert.equal(vault.includes('"jack09"'), false, "admin vault must not hardcode a founder username");
  const server = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.equal(/FOUNDER_USERNAME \|\| "jack09"/.test(server), false, "sponsor-admin must not fall back to jack09");
  assert.ok(server.includes('"jack09"'), "jack09 stays a reserved username");
  assert.ok(server.includes("max-age=604800") && server.includes("max-age=300") && server.includes('"no-cache"'));
  for (const f of ["support-orchestrator.js", "user-storage.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8");
    assert.equal(src.includes('"jack09"'), false, f + " must not hardcode a founder username");
  }
});

// ---------- 3. Bridge readonly allowlist + non-idempotent set ----------
test("v9.4 bridge: readonly allowlist blocks writes/unknown, reads still work", async () => {
  const lid = "nd_v94_readonly";
  const oid = "owner_v94_1";
  const cmd = (c, role) => handleBridgeCommand(lid, oid, { type: "redis_cmd", db: 0, cmd: c, role });
  try {
    await activateBridge({ logicalNodeId: lid, ownerId: oid, encryptedUri: null, policy: "memory_only", reason: "v94_test", seedFromSnapshot: false });
    await cmd(["SET", "k1", "v1"], "readwrite");
    await cmd(["RPUSH", "q1", "a", "b"], "readwrite");
    await cmd(["SADD", "s1", "m1"], "readwrite");
    await cmd(["HSET", "h1", "f", "v"], "readwrite");

    // Known reads allowed for readonly.
    assert.equal((await cmd(["GET", "k1"], "readonly")).result, "v1");
    assert.deepEqual((await cmd(["MGET", "k1", "nope"], "readonly")).result, ["v1", null]);
    assert.deepEqual((await cmd(["LRANGE", "q1", "0", "-1"], "readonly")).result, ["a", "b"]);
    assert.equal((await cmd(["LLEN", "q1"], "readonly")).result, 2);
    assert.deepEqual((await cmd(["SMEMBERS", "s1"], "readonly")).result, ["m1"]);
    assert.equal((await cmd(["SISMEMBER", "s1", "m1"], "readonly")).result, 1);
    assert.equal((await cmd(["SCARD", "s1"], "readonly")).result, 1);
    assert.deepEqual((await cmd(["HGETALL", "h1"], "readonly")).result, { f: "v" });
    assert.equal((await cmd(["HGET", "h1", "f"], "readonly")).result, "v");
    assert.equal((await cmd(["EXISTS", "k1"], "readonly")).result, 1);
    assert.equal((await cmd(["TYPE", "k1"], "readonly")).result, "string");
    assert.equal((await cmd(["TTL", "k1"], "readonly")).result, -1);
    assert.equal((await cmd(["PING"], "readonly")).result, "PONG");

    // Every write + unknown/unsupported command blocked (403), incl. the
    // list/set writes the old denylist missed.
    const blocked = [
      ["LPUSH", "q1", "x"], ["RPUSH", "q1", "x"], ["LPOP", "q1"], ["RPOP", "q1"],
      ["LTRIM", "q1", "0", "0"], ["SADD", "s1", "x"], ["SREM", "s1", "m1"],
      ["SET", "k1", "evil"], ["DEL", "k1"], ["INCR", "ctr"], ["HSET", "h1", "f", "evil"],
      ["HDEL", "h1", "f"], ["EXPIRE", "k1", "10"], ["FLUSHDB"], ["FLUSHALL"],
      ["KEYS", "*"], ["SCAN", "0"], ["ZRANGE", "z1", "0", "-1"], ["APPEND", "k1", "x"],
      ["GETDEL", "k1"], ["EVAL", "return 1", "0"], ["FOO", "k1"], ["lpush", "q1", "x"]
    ];
    for (const c of blocked) {
      await assert.rejects(() => cmd(c, "readonly"),
        (e) => e.statusCode === 403 && /blocked for readonly/.test(e.message),
        c[0] + " must be blocked for readonly");
    }
    // Pipeline path enforces the same allowlist per command.
    const pipe = await handleBridgeCommand(lid, oid, {
      type: "redis_pipeline", db: 0, role: "readonly",
      commands: [["GET", "k1"], ["LPUSH", "q1", "x"]]
    });
    assert.equal(pipe.results[0], "v1");
    assert.equal(pipe.results[1].ok, false);
    assert.match(pipe.results[1].error, /blocked for readonly/);

    // Nothing was mutated by the blocked attempts.
    assert.equal((await cmd(["GET", "k1"], "readonly")).result, "v1");
    assert.deepEqual((await cmd(["LRANGE", "q1", "0", "-1"], "readonly")).result, ["a", "b"]);
    assert.deepEqual((await cmd(["SMEMBERS", "s1"], "readonly")).result, ["m1"]);

    // Normal/admin roles are unaffected.
    assert.equal((await cmd(["LPUSH", "q1", "z"], "readwrite")).result, 3);
    assert.equal((await cmd(["LPOP", "q1"], "admin")).result, "z");
    assert.equal((await cmd(["SADD", "s1", "m2"])).result, 1); // no role = normal
  } finally {
    deactivateBridge(lid);
  }
});

test("v9.4 bridge: NON_IDEMPOTENT_BRIDGE_CMDS covers replay-unsafe writes", () => {
  const expected = [
    "INCR", "INCRBY", "DECR", "DECRBY", "INCRBYFLOAT",
    "LPUSH", "RPUSH", "LPOP", "RPOP", "APPEND", "HINCRBY", "HINCRBYFLOAT",
    "ZINCRBY", "SETNX", "GETDEL", "GETEX", "LINSERT", "LMOVE", "RPOPLPUSH",
    "SMOVE", "SPOP", "XADD", "PFADD", "BITOP", "SETBIT", "SETRANGE"
  ];
  for (const c of expected) assert.ok(NON_IDEMPOTENT_BRIDGE_CMDS.has(c), c + " must be non-idempotent");
  // Absolute writes / reads stay replay-safe.
  for (const c of ["GET", "SET", "HSET", "DEL"]) assert.equal(NON_IDEMPOTENT_BRIDGE_CMDS.has(c), false);
  for (const c of ["GET", "MGET", "HGET", "HGETALL", "LRANGE", "LLEN", "SMEMBERS", "SISMEMBER", "SCARD", "EXISTS", "TTL", "TYPE"]) {
    assert.ok(READONLY_BRIDGE_CMDS.has(c), c + " must be readonly-allowed");
  }
});

// ---------- 4. Hot cache ----------
test("v9.4 hot-cache: invalidateDb blocks stale derived repopulation, clears index", () => {
  const hc = new HubHotCache({ maxKeysPerNode: 50, defaultTtlMs: 30000 });
  const derived = "chat:1" + SEP + "LRANGE" + SEP + "0" + SEP + "-1";
  const gen = hc.getGeneration("nd_1", 4, "chat:1");
  assert.equal(hc.set("nd_1", 4, derived, ["m1"], 10000, gen), true);
  assert.equal(hc.set("nd_1", 4, "plain", "v", 10000), true);
  assert.equal(hc.set("nd_1", 5, "other-db", "v", 10000), true);
  assert.ok(hc.baseKeyIndex.size >= 3);

  hc.invalidateDb("nd_1", 4);
  assert.equal(hc.get("nd_1", 4, derived).hit, false);
  // A read that started before invalidation (old base generation) cannot
  // repopulate the derived entry afterwards.
  assert.equal(hc.set("nd_1", 4, derived, ["stale"], 10000, gen), false);
  assert.equal(hc.get("nd_1", 4, derived).hit, false);
  // Index entries for db 4 gone; db 5 untouched.
  for (const ik of hc.baseKeyIndex.keys()) assert.equal(ik.startsWith("nd_1:4:"), false, ik);
  assert.equal(hc.get("nd_1", 5, "other-db").hit, true);
});

test("v9.4 hot-cache: invalidateNode blocks stale repopulation, clears node index", () => {
  const hc = new HubHotCache({ maxKeysPerNode: 50, defaultTtlMs: 30000 });
  const derived = "chat:1" + SEP + "HGETALL";
  const gen = hc.getGeneration("nd_1", 0, "chat:1");
  hc.set("nd_1", 0, derived, { f: "v" }, 10000, gen);
  hc.set("nd_1", 2, "k2", "v2", 10000);
  const genK2 = hc.getGeneration("nd_1", 2, "k2");
  hc.set("nd_2", 0, "k2", "other-node", 10000);

  hc.invalidateNode("nd_1");
  assert.equal(hc.get("nd_1", 0, derived).hit, false);
  assert.equal(hc.set("nd_1", 0, derived, { f: "stale" }, 10000, gen), false);
  assert.equal(hc.set("nd_1", 2, "k2", "stale", 10000, genK2), false);
  for (const ik of hc.baseKeyIndex.keys()) assert.equal(ik.startsWith("nd_1:"), false, ik);
  assert.equal(hc.get("nd_2", 0, "k2").value, "other-node");
});

test("v9.4 hot-cache: expiry and global eviction untrack baseKeyIndex", () => {
  const hc = new HubHotCache({ maxKeysPerNode: 50, defaultTtlMs: 30000 });
  hc.set("nd_1", 0, "exp" + SEP + "LLEN", 3, 10000);
  assert.equal(hc.baseKeyIndex.size, 1);
  const entry = hc.nodes.get("nd_1").get("0:exp" + SEP + "LLEN");
  entry.expiresAt = Date.now() - 1; // force expiry without sleeping
  assert.equal(hc.get("nd_1", 0, "exp" + SEP + "LLEN").hit, false);
  assert.equal(hc.baseKeyIndex.size, 0, "expired entry must not leak in baseKeyIndex");

  const small = new HubHotCache({ maxKeysPerNode: 50, maxTotalBytes: 10, defaultTtlMs: 30000 });
  small.set("nd_1", 0, "a", "123456", 10000);
  small.set("nd_1", 0, "b", "123456", 10000); // forces global eviction of "a"
  assert.equal(small.get("nd_1", 0, "a").hit, false);
  assert.equal(small.baseKeyIndex.has("nd_1:0:a"), false, "evicted entry must not leak in baseKeyIndex");
  assert.equal(small.get("nd_1", 0, "b").hit, true);
});

test("v9.4 hot-cache: caller mutation cannot corrupt cached values", () => {
  const hc = new HubHotCache({ maxKeysPerNode: 50, defaultTtlMs: 30000 });
  const obj = { nested: { n: 1 }, arr: [1, 2] };
  hc.set("nd_1", 0, "obj", obj, 10000);
  obj.nested.n = 999; obj.arr.push(3); // mutate after set
  const first = hc.get("nd_1", 0, "obj").value;
  assert.deepEqual(first, { nested: { n: 1 }, arr: [1, 2] });
  first.nested.n = 555; first.arr.push(9); // mutate returned value
  assert.deepEqual(hc.get("nd_1", 0, "obj").value, { nested: { n: 1 }, arr: [1, 2] });

  const list = ["a", "b"];
  hc.set("nd_1", 0, "list", list, 10000);
  list.push("c");
  const got = hc.get("nd_1", 0, "list").value;
  assert.deepEqual(got, ["a", "b"]);
  got.push("x");
  assert.deepEqual(hc.get("nd_1", 0, "list").value, ["a", "b"]);

  hc.set("nd_1", 0, "prim", "hello", 10000);
  assert.equal(hc.get("nd_1", 0, "prim").value, "hello");
  hc.set("nd_1", 0, "num", 42, 10000);
  assert.equal(hc.get("nd_1", 0, "num").value, 42);
});
