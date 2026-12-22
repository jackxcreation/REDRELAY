"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  checkKeyPrefixScope,
  checkCommandRangeSafety,
  parseSetTtlMs
} = require("../src/relay");
const {
  hashPasswordAsync,
  verifyPasswordAsync,
  hasSufficientEntropy,
  maskSecretHint,
  isPrivateOrReservedIp,
  assertSafeWebhookUrl,
  getCandidateTokenHashes
} = require("../src/utils/crypto");
const { HubHotCache } = require("../src/utils/hot-cache");
const { IdempotencyManager } = require("../src/utils/idempotency");

test("v3.0 P0-1: Nested arrays & non-delimiter prefix bypasses are strictly blocked", () => {
  const pNoDelim = { isAdmin: false, keyPrefix: "app1" };
  const pDelim = { isAdmin: false, keyPrefix: "app1:" };

  // Nested array bypass MUST fail!
  assert.equal(checkKeyPrefixScope(pDelim, ["MGET", ["app1:a", "other:secret"]]), false);
  assert.equal(checkKeyPrefixScope(pDelim, ["DEL", ["app1:a", "other:secret"]]), false);
  assert.equal(checkKeyPrefixScope(pDelim, ["SET", { toString: () => "app1:x" }, "1"]), false);
  assert.equal(checkCommandRangeSafety(["MGET", ["app1:a", "other:secret"]]).ok, false);

  // Prefix boundary bypass (app1 must NOT match app10:x)
  assert.equal(checkKeyPrefixScope(pNoDelim, ["GET", "app1:profile"]), true);
  assert.equal(checkKeyPrefixScope(pNoDelim, ["GET", "app1_profile"]), true);
  assert.equal(checkKeyPrefixScope(pNoDelim, ["GET", "app10:secret"]), false);
});

test("v3.0 P1: Range guard blocks LRANGE 0 -1, unbounded ZRANGEBYSCORE, huge SCAN COUNT & MGET > 100", () => {
  assert.equal(checkCommandRangeSafety(["LRANGE", "myList", "0", "-1"]).ok, false);
  assert.equal(checkCommandRangeSafety(["ZRANGE", "myZset", "0", "-1"]).ok, false);
  assert.equal(checkCommandRangeSafety(["LRANGE", "myList", "0", "99"]).ok, true);
  assert.equal(checkCommandRangeSafety(["SCAN", "0", "COUNT", "50000"]).ok, false);
  assert.equal(checkCommandRangeSafety(["SCAN", "0", "COUNT", "100"]).ok, true);
  assert.equal(checkCommandRangeSafety(["ZRANGEBYSCORE", "z", "-inf", "+inf"]).ok, false);
  assert.equal(checkCommandRangeSafety(["ZRANGEBYSCORE", "z", "-inf", "+inf", "LIMIT", "0", "50"]).ok, true);
  assert.equal(checkCommandRangeSafety(["MGET", ...Array.from({ length: 105 }, (_, i) => "k" + i)]).ok, false);
});

test("v3.0 P0-4 & P1: Async scrypt, entropy checks, safe hints, pepper decoupling & SSRF guard", async () => {
  const { salt, hash } = await hashPasswordAsync("StrongPass#2026!");
  assert.equal(await verifyPasswordAsync("StrongPass#2026!", salt, hash), true);
  assert.equal(await verifyPasswordAsync("WrongPass", salt, hash), false);

  assert.equal(hasSufficientEntropy("aaaaaaaaaaaa", 20, 8), false);
  assert.equal(hasSufficientEntropy("jrt_9a8b7c6d5e4f3a2b1c0d", 20, 8), true);
  assert.equal(maskSecretHint("short1234567"), "••••");
  assert.equal(maskSecretHint("jrt_1234567890abcdef"), "••••cdef");

  // Pepper decoupling: changing HUB_ENCRYPTION_KEY when HUB_TOKEN_PEPPER is set keeps hashes identical
  const prevEnc = process.env.HUB_ENCRYPTION_KEY;
  const prevPep = process.env.HUB_TOKEN_PEPPER;
  try {
    process.env.HUB_TOKEN_PEPPER = "dedicated-pepper-32-chars-minimum-value";
    process.env.HUB_ENCRYPTION_KEY = "encryption-key-v1-32-chars-minimum-value";
    const h1 = getCandidateTokenHashes("jrt_test_secret_token")[0];
    process.env.HUB_ENCRYPTION_KEY = "encryption-key-v2-32-chars-minimum-value";
    const h2 = getCandidateTokenHashes("jrt_test_secret_token")[0];
    assert.equal(h1, h2);
  } finally {
    if (prevEnc !== undefined) process.env.HUB_ENCRYPTION_KEY = prevEnc; else delete process.env.HUB_ENCRYPTION_KEY;
    if (prevPep !== undefined) process.env.HUB_TOKEN_PEPPER = prevPep; else delete process.env.HUB_TOKEN_PEPPER;
  }

  // SSRF protection blocks localhost, private IPs, and cloud metadata 169.254.169.254
  assert.equal(isPrivateOrReservedIp("127.0.0.1"), true);
  assert.equal(isPrivateOrReservedIp("169.254.169.254"), true);
  assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
  assert.equal(isPrivateOrReservedIp("192.168.1.1"), true);
  assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);
  await assert.rejects(() => assertSafeWebhookUrl("https://169.254.169.254/latest/meta-data"), /private|reserved/i);
  await assert.rejects(() => assertSafeWebhookUrl("http://hooks.example.com/alert"), /https/i);
  const okUrl = await assertSafeWebhookUrl("https://hooks.example.com/alert", async () => [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(okUrl, "https://hooks.example.com/alert");
});

test("v3.0 P2: HotCache prevents stale GET overwrite & clamps SET EX TTL; Idempotency blocks 504 double-write", async () => {
  const hc = new HubHotCache({ maxKeysPerNode: 5, maxTotalBytes: 256, defaultTtlMs: 15000 });
  const genBefore = hc.getGeneration("nd_1", 0, "k1");
  hc.invalidateKeys("nd_1", 0, ["k1"]); // Concurrent write happened!
  assert.equal(hc.set("nd_1", 0, "k1", "stale_old_val", 5000, genBefore), false);
  assert.equal(hc.get("nd_1", 0, "k1").hit, false);

  assert.equal(parseSetTtlMs(["SET", "k", "v", "EX", "2"]), 2000);
  assert.equal(parseSetTtlMs(["SETEX", "k", "3", "v"]), 3000);

  const idem = new IdempotencyManager(10000);
  await assert.rejects(
    () => idem.run("tok:idem1", ["INCR", "bal"], async () => { throw Object.assign(new Error("timeout"), { statusCode: 504 }); }),
    (e) => e.statusCode === 504
  );
  // Immediate retry after 504 timeout MUST be blocked with 409 uncertain state instead of double-executing!
  await assert.rejects(
    () => idem.run("tok:idem1", ["INCR", "bal"], async () => ({ ok: true })),
    (e) => e.statusCode === 409
  );
});


