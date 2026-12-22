"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { isSuperAdminUser, isGlobalIpBanned } = require("../src/admin-vault-orchestrator");

const SRC_DIR = path.join(__dirname, "..", "src");
const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v8.0 Stealth Super Admin Vault: assets isolated outside public/, strict CSP, zero native dialogs & stealth 404 traps", () => {
  assert.equal(fs.existsSync(path.join(PUBLIC_DIR, "vault-ui.js")), false, "Admin UI JS must NEVER be inside public/");
  assert.equal(fs.existsSync(path.join(PUBLIC_DIR, "vault-ui.css")), false, "Admin UI CSS must NEVER be inside public/");
  const uiJs = fs.readFileSync(path.join(SRC_DIR, "admin-assets", "vault-ui.js"), "utf8");
  const uiCss = fs.readFileSync(path.join(SRC_DIR, "admin-assets", "vault-ui.css"), "utf8");
  const extJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-console-ext.js"), "utf8");
  const orchJs = fs.readFileSync(path.join(SRC_DIR, "admin-vault-orchestrator.js"), "utf8");

  assert.ok(orchJs.includes('"/admin"') && orchJs.includes("stealthNotFound(res)"), "Direct /admin URLs must return stealth 404");
  assert.ok(orchJs.includes("SameSite=Strict") && orchJs.includes("HttpOnly"), "Vault cookie must be HttpOnly + SameSite=Strict");
  assert.equal(/https?:\/\//i.test(uiCss), false, "Admin CSS must not load external CDNs");
  assert.match(uiCss, /prefers-reduced-motion/);
  for (const [name, code] of [["vault-ui.js", uiJs], ["redrelay-console-ext.js", extJs]]) {
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(code), false, name + " must not use native dialogs");
    assert.equal(/on(click|change|input)=/i.test(code), false, name + " must not inject inline event handlers");
    assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie|nonce)/i.test(code), false, name + " must not store secrets in localStorage");
  }
  // Founder allowlist must come from env explicitly -- no hardcoded fallback.
  const prevSuperAdmins = process.env.SUPER_ADMIN_USERNAMES;
  const prevFounder = process.env.FOUNDER_USERNAME;
  delete process.env.SUPER_ADMIN_USERNAMES;
  delete process.env.FOUNDER_USERNAME;
  try {
    assert.equal(isSuperAdminUser({ username: "jack09", role: "user", suspended: false }), false, "No env allowlist => no founder fallback");
    process.env.SUPER_ADMIN_USERNAMES = "jack09";
    assert.equal(isSuperAdminUser({ username: "jack09", role: "user", suspended: false }), true);
    assert.equal(isSuperAdminUser({ username: "jack09", role: "admin", suspended: true }), false, "Suspended admin must be denied");
    assert.equal(isSuperAdminUser({ username: "random_user", role: "user", suspended: false }), false);
  } finally {
    if (prevSuperAdmins === undefined) delete process.env.SUPER_ADMIN_USERNAMES; else process.env.SUPER_ADMIN_USERNAMES = prevSuperAdmins;
    if (prevFounder === undefined) delete process.env.FOUNDER_USERNAME; else process.env.FOUNDER_USERNAME = prevFounder;
  }
  assert.equal(isGlobalIpBanned("127.0.0.1"), false, "Loopback IP must never be globally banned");
});


