"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const {
  sanitizeInteractiveSettings,
  createConfirmToken,
  consumeConfirmToken,
  cancelConfirmToken,
  sanitizeScanKeysForBot,
  _clearConfirmationsForTest
} = require("../src/telegram-bot-orchestrator");

const SRC_DIR = path.join(__dirname, "..", "src");
const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v9.1 Telegram Interactive Bot: safe defaults, 2-step confirmation tokens & zero-value key scan privacy", () => {
  _clearConfirmationsForTest();

  // 1. Default interactive settings: commands + failover ON, panic_revoke strictly OFF by default!
  const def = sanitizeInteractiveSettings({}, null);
  assert.equal(def.enabled, true);
  assert.equal(def.allowFailover, true);
  assert.equal(def.allowPanicRevoke, false, "allowPanicRevoke MUST default to false");

  const custom = sanitizeInteractiveSettings({ allowPanicRevoke: true }, def);
  assert.equal(custom.allowPanicRevoke, true);

  // 2. Confirmation tokens are single-use and strictly bound to ownerId + chatId + action
  const { token } = createConfirmToken({
    ownerId: "user_1",
    chatId: "999001",
    action: "panic_revoke",
    ttlMs: 30000
  });
  // Wrong chatId must fail (and consumes token to prevent brute force)
  const wrongChat = consumeConfirmToken(token, { ownerId: "user_1", chatId: "111222", expectedAction: "panic_revoke" });
  assert.equal(wrongChat.ok, false);

  const c2 = createConfirmToken({ ownerId: "user_1", chatId: "999001", action: "failover", nodeId: "nd_1", targetNodeId: "nd_2", ttlMs: 30000 });
  const ok1 = consumeConfirmToken(c2.token, { ownerId: "user_1", chatId: "999001", expectedAction: "failover" });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.record.nodeId, "nd_1");
  assert.equal(ok1.record.targetNodeId, "nd_2");
  // Replay must fail!
  const replay = consumeConfirmToken(c2.token, { ownerId: "user_1", chatId: "999001", expectedAction: "failover" });
  assert.equal(replay.ok, false);

  // Cancel works for matching owner+chat
  const c3 = createConfirmToken({ ownerId: "user_1", chatId: "999001", action: "failover", ttlMs: 30000 });
  assert.equal(cancelConfirmToken(c3.token, { ownerId: "user_2", chatId: "999001" }), false);
  assert.equal(cancelConfirmToken(c3.token, { ownerId: "user_1", chatId: "999001" }), true);

  // 3. Key scan sanitizer NEVER leaks Redis values and caps page size to 25
  const rawKeys = Array.from({ length: 40 }, (_, i) => ({
    key: "secret:key:" + i,
    type: "string",
    ttl: 120,
    value: "SUPER_SECRET_VALUE_" + i
  }));
  const safe = sanitizeScanKeysForBot({ keys: rawKeys, nextCursor: "42" });
  assert.equal(safe.keys.length, 25);
  assert.equal(safe.nextCursor, "42");
  assert.equal("value" in safe.keys[0], false, "Key values MUST NEVER be leaked to Telegram chat");
});

test("v9.1 Telegram Interactive Bot: server wiring, profile controls & strict CSP invariants", () => {
  const srvSrc = fs.readFileSync(path.join(SRC_DIR, "server.js"), "utf8");
  const pfOrchSrc = fs.readFileSync(path.join(SRC_DIR, "profile-orchestrator.js"), "utf8");
  const pfJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-profile.js"), "utf8");

  assert.ok(srvSrc.includes("attachTelegramBotRoutes("), "server.js must mount attachTelegramBotRoutes");
  assert.ok(pfOrchSrc.includes('"/api/profile/integrations/telegram/interactive"'), "profile-orchestrator.js must expose interactive settings route");
  assert.ok(pfOrchSrc.includes("interactiveCommands"), "profile overview must include interactiveCommands");
  assert.ok(pfJs.includes("rrPfTgBotPanel") && pfJs.includes("rrPfTgBotSaveBtn"), "redrelay-profile.js must render interactive bot toggles");

  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(pfJs), false, "Profile JS must not use native dialogs");
  assert.equal(/on(click|change|input|submit)=/i.test(pfJs), false, "Profile JS must not inject inline handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(pfJs), false, "Profile JS must not store secrets");
});
