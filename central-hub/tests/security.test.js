"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  checkKeyPrefixScope,
  trackClientSocket,
  revokeTokenSessions,
  clientSocketsByTokenHash
} = require("../src/relay");
const {
  assertEncryptionConfig,
  encryptSecret,
  decryptSecret
} = require("../src/utils/crypto");
const { IdempotencyManager } = require("../src/utils/idempotency");

test("P0-3: Multi-key keyPrefix scope validator blocks cross-prefix bypasses", () => {
  const principal = { isAdmin: false, keyPrefix: "app:" };

  // Allowed single & multi-key commands inside prefix
  assert.equal(checkKeyPrefixScope(principal, ["GET", "app:user:1"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["MGET", "app:u1", "app:u2"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["DEL", "app:k1", "app:k2"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["UNLINK", "app:k1", "app:k2"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["MSET", "app:a", "1", "app:b", "2"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["RENAME", "app:old", "app:new"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["SCAN", "0", "MATCH", "app:*", "COUNT", "20"]), true);
  assert.equal(checkKeyPrefixScope(principal, ["PING"]), true);

  // BLOCKED multi-key bypass attempts!
  assert.equal(checkKeyPrefixScope(principal, ["MGET", "app:u1", "private:admin:pw"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["DEL", "app:u1", "private:secret"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["UNLINK", "app:u1", "other:k"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["MSET", "app:a", "1", "private:b", "2"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["MSETNX", "app:a", "1", "evil:b", "2"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["RENAME", "app:old", "private:new"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["RENAME", "private:old", "app:new"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["SCAN", "0"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["SCAN", "0", "MATCH", "*"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["SCAN", "0", "MATCH", "*app:*"]), false);
  assert.equal(checkKeyPrefixScope(principal, ["UNKNOWN_CMD", "app:1"]), false);
});

test("P0-2: revokeTokenSessions immediately closes active WebSocket connections", () => {
  let closedCode = null;
  let closedReason = null;
  const sentMsgs = [];
  const fakeWs = {
    readyState: 1,
    tokenMeta: { tokenHash: "hash_tok_123", nodeId: "nd_test1" },
    send(msg) { sentMsgs.push(msg); },
    close(code, reason) { closedCode = code; closedReason = reason; }
  };

  trackClientSocket(fakeWs, "hash_tok_123", "nd_test1");
  assert.equal(clientSocketsByTokenHash.get("hash_tok_123").size, 1);

  const count = revokeTokenSessions("hash_tok_123", "Token revoked");
  assert.equal(count, 1);
  assert.equal(closedCode, 4401);
  assert.equal(closedReason, "Token revoked");
  assert.equal(sentMsgs.length, 1);
  assert.equal(clientSocketsByTokenHash.has("hash_tok_123"), false);
});

test("P1: Mandatory dedicated HUB_ENCRYPTION_KEY in production & versioned rotation", () => {
  const prevEnv = process.env.NODE_ENV;
  const prevKey = process.env.HUB_ENCRYPTION_KEY;
  const prevId = process.env.HUB_ENCRYPTION_KEY_ID;
  const prevKeys = process.env.HUB_ENCRYPTION_PREV_KEYS;

  try {
    process.env.NODE_ENV = "production";
    delete process.env.HUB_ENCRYPTION_KEY;
    assert.throws(() => assertEncryptionConfig(), /HUB_ENCRYPTION_KEY/);

    process.env.HUB_ENCRYPTION_KEY = "a".repeat(48);
    process.env.HUB_ENCRYPTION_KEY_ID = "v1";
    const encV1 = encryptSecret("rrs_super_secret_value");
    assert.ok(encV1.startsWith("v1:"));
    assert.equal(decryptSecret(encV1), "rrs_super_secret_value");

    // Rotate to v2 while keeping v1 in HUB_ENCRYPTION_PREV_KEYS
    process.env.HUB_ENCRYPTION_KEY_ID = "v2";
    process.env.HUB_ENCRYPTION_KEY = "b".repeat(48);
    process.env.HUB_ENCRYPTION_PREV_KEYS = "v1:" + "a".repeat(48);
    assert.equal(decryptSecret(encV1), "rrs_super_secret_value");
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevKey !== undefined) process.env.HUB_ENCRYPTION_KEY = prevKey; else delete process.env.HUB_ENCRYPTION_KEY;
    if (prevId !== undefined) process.env.HUB_ENCRYPTION_KEY_ID = prevId; else delete process.env.HUB_ENCRYPTION_KEY_ID;
    if (prevKeys !== undefined) process.env.HUB_ENCRYPTION_PREV_KEYS = prevKeys; else delete process.env.HUB_ENCRYPTION_PREV_KEYS;
  }
});

test("IdempotencyManager deduplicates concurrent in-flight writes and rejects payload mismatch (409)", async () => {
  const mgr = new IdempotencyManager(10000);
  let executions = 0;

  const work = async () => {
    executions++;
    await new Promise((r) => setTimeout(r, 30));
    return { ok: true, result: 1 };
  };

  // Two simultaneous callers with same key + same payload
  const [r1, r2] = await Promise.all([
    mgr.run("k1", ["INCR", "hits"], work),
    mgr.run("k1", ["INCR", "hits"], work)
  ]);

  assert.equal(executions, 1, "In-flight duplicate request must execute only ONCE");
  assert.equal(r1.result, 1);
  assert.equal(r2.result, 1);
  assert.equal(r2.idempotentReplay, true);

  // Same key with DIFFERENT payload must throw 409
  await assert.rejects(
    () => mgr.run("k1", ["INCR", "different_key"], work),
    (err) => err.statusCode === 409
  );
});
