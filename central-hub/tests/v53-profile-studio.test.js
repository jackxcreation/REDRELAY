"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { User, SystemConfig } = require("../src/models");
const {
  AVATAR_THEMES,
  UPCOMING_CONNECTORS,
  parseUserAgentSummary,
  sanitizeProfileMeta,
  sanitizeProfilePrefs,
  sanitizeTelegramInput,
  computeAccountSecurityScore
} = require("../src/profile-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v5.3 Profile Backend: schema fields, UA parser, sanitizers, Telegram validation & security score", () => {
  assert.ok(User.schema.path("profileMeta"), "UserSchema missing profileMeta");
  assert.ok(User.schema.path("integrations"), "UserSchema missing integrations");
  assert.ok(SystemConfig.schema.path("scope").enumValues.includes("profile_hub"));

  const ua = parseUserAgentSummary("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36");
  assert.equal(ua.browser, "Chrome");
  assert.equal(ua.os, "Windows");

  const meta = sanitizeProfileMeta({ displayName: "Chandan", avatarStyle: "cyber", avatarEmblem: "bolt", website: "https://example.com" }, {});
  assert.equal(meta.displayName, "Chandan");
  assert.equal(meta.avatarStyle, "cyber");
  assert.equal(meta.website, "https://example.com/");

  const badUrlMeta = sanitizeProfileMeta({ website: "javascript:alert(1)" }, {});
  assert.equal(badUrlMeta.website, "");

  const prefs = sanitizeProfilePrefs({ theme: "light", accent: "emerald", defaultConsistency: "fast" }, {});
  assert.equal(prefs.theme, "light");
  assert.equal(prefs.accent, "emerald");
  assert.equal(prefs.defaultConsistency, "fast");

  const tg = sanitizeTelegramInput({ botToken: "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ12345", chatId: "-1001234567890" });
  assert.equal(tg.chatId, "-1001234567890");
  assert.throws(() => sanitizeTelegramInput({ botToken: "bad-token", chatId: "12345" }), /Invalid Telegram Bot Token/i);
  assert.throws(() => sanitizeTelegramInput({ botToken: "", chatId: "bad chat!" }), /Invalid Telegram Chat ID/i);

  const sec = computeAccountSecurityScore({
    passwordAgeDays: 10, activeSessions: 2, githubConnected: true, renderCredsCount: 1,
    telegramConnected: true, webhookConnected: false, scopedTokensCount: 2, profileCompletionPct: 85
  });
  assert.equal(sec.score, 100);
  assert.equal(sec.grade, "A+");
  assert.ok(AVATAR_THEMES.length >= 6 && UPCOMING_CONNECTORS.length >= 5);
});

test("v5.3 Profile Routes & Navigation Wiring: all 10 routes + sidebar/topbar/core tab hooks exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachProfileRoutes(app"), "server.js must mount attachProfileRoutes");

  const pfSrc = fs.readFileSync(path.join(__dirname, "../src/profile-orchestrator.js"), "utf8");
  for (const r of [
    "/api/profile/overview",
    "/api/profile/update",
    "/api/profile/integrations/telegram",
    "/api/profile/integrations/telegram/test",
    "/api/profile/integrations/webhook",
    "/api/profile/integrations/webhook/test",
    "/api/profile/integrations/waitlist",
    "/api/profile/preferences",
    "/api/profile/panic-revoke-all-tokens",
    "/api/profile/export"
  ]) {
    assert.ok(pfSrc.includes('"' + r + '"'), "Missing profile route: " + r);
  }

  const v5Js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.js"), "utf8");
  assert.ok(v5Js.includes('id: "nav-profile"'), "Sidebar must include nav-profile");
  assert.ok(v5Js.includes('data-prof-act="profile"'), "Topbar user menu must link to profile tab");
  const coreJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-core.js"), "utf8");
  assert.ok(coreJs.includes("loadProfileHubTab"), "redrelay-core.js must route tab=profile");
});

test("v5.3 Profile UI Assets: strict CSP, scroll/swipe/select animations, zero native dialogs & valid SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-profile.css"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-profile.js"), "utf8");
  const svg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "profile-identity-mesh.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-profile.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-profile.js"'));
  assert.ok(indexHtml.includes('id="tab-profile"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
  assert.ok(css.includes("[data-pf-reveal]") && css.includes("rrPfSlideL") && css.includes("rrPfSelectPop"));
  assert.equal(/https?:\/\//i.test(css), false, "Profile CSS must not use external CDNs");
  assert.match(css, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, "Profile JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(js), false, "Profile JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, "Profile JS must never store secrets");
});
