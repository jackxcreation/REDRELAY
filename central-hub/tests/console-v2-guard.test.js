"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const HUB_DIR = path.resolve(__dirname, "..");

function read(relFromRoot) {
  return fs.readFileSync(path.join(ROOT, relFromRoot), "utf8");
}

test("WIP console-v2 isolation: gitignore, dockerignore, and zero-crash fs.existsSync guard", () => {
  const gitignore = read(".gitignore");
  assert.match(gitignore, /central-hub\/public-v2/);
  assert.match(gitignore, /console-v2/);

  const dockerignore = read(".dockerignore");
  assert.match(dockerignore, /central-hub\/public-v2/);
  assert.match(dockerignore, /console-v2/);

  const serverSrc = read("central-hub/src/server.js");
  assert.match(serverSrc, /fs\.existsSync\(path\.join\(PUBLIC_V2_DIR,\s*"index\.html"\)\)/);
  assert.match(serverSrc, /fs\.existsSync\(v2Index\)/);
  assert.match(serverSrc, /res\.redirect\(302,\s*"\/console"\)/);
});

test("Main /console contains complete v3.4.0 Admin Vault, toast cap/dedupe, and token geo-fence controls", () => {
  const indexHtml = read("central-hub/public/index.html");
  assert.match(indexHtml, /id="navAdminBtn"/);
  assert.match(indexHtml, /id="tab-admin"/);
  assert.match(indexHtml, /data-rr-tab="admin"\s+data-lazy-src="\/redrelay-admin\.js"/);
  assert.match(indexHtml, /id="ntRelayPolicy"/);
  assert.match(indexHtml, /id="ntContinents"/);
  assert.match(indexHtml, /id="ntCountries"/);

  // Strict CSP: zero inline event handlers or inline <script> blocks in public/index.html
  assert.doesNotMatch(indexHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(indexHtml, /\son[a-z]+\s*=/i);

  const adminJs = read("central-hub/public/redrelay-admin.js");
  assert.match(adminJs, /window\.loadAdminVaultTab\s*=\s*loadAdminVaultTab/);
  assert.match(adminJs, /\/api\/admin\/vault\/unlock/);
  assert.match(adminJs, /\/api\/admin\/runtime-config/);
  assert.match(adminJs, /\/api\/admin\/mesh\/relays/);
  assert.match(adminJs, /\/api\/federation\/join/);
  assert.doesNotMatch(adminJs, /localStorage|sessionStorage/);

  const v5Js = read("central-hub/public/redrelay-v5.js");
  assert.match(v5Js, /stack\.children\.length\s*>=\s*3/);
  assert.match(v5Js, /recentToasts/);
  assert.match(v5Js, /now\s*-\s*rec\.lastAt\s*>\s*5000/);

  const coreJs = read("central-hub/public/redrelay-core.js");
  assert.match(coreJs, /while\s*\(stack\.children\.length\s*>=\s*3\)/);
  assert.match(coreJs, /loadAdminVaultTab/);
});

test("Central Hub syntax & directory integrity without requiring public-v2", () => {
  const pkg = JSON.parse(read("central-hub/package.json"));
  assert.equal(pkg.version, "3.4.0");
  assert.ok(fs.existsSync(path.join(HUB_DIR, "public", "index.html")));
  assert.ok(fs.existsSync(path.join(HUB_DIR, "public", "redrelay-admin.js")));
});
