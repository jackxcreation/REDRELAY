"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ApiToken, SystemConfig } = require("../src/models");
const { isIpAllowedForToken } = require("../src/relay");
const {
  TOKEN_PRESETS,
  sanitizeAllowedIps,
  computeTokenSecurityScore,
  parseRedRelayUriSafe
} = require("../src/tokens-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.8 Tokens Security Backend: IP/CIDR allowlist, URI parser, hygiene score & schema fields", () => {
  for (const field of ["paused", "expiresAt", "allowedIps", "description", "tags", "rotatedCount"]) {
    assert.ok(ApiToken.schema.path(field), "ApiToken schema missing field: " + field);
  }
  const scopes = SystemConfig.schema.path("scope").enumValues;
  for (const sc of ["node_settings", "backup_policy", "cli_snippets", "browser_bookmarks"]) {
    assert.ok(scopes.includes(sc), "SystemConfig.scope enum missing: " + sc);
  }

  assert.equal(isIpAllowedForToken("1.2.3.4", []), true);
  assert.equal(isIpAllowedForToken("203.0.113.42", ["203.0.113.0/24"]), true);
  assert.equal(isIpAllowedForToken("::ffff:203.0.113.42", ["203.0.113.0/24"]), true);
  assert.equal(isIpAllowedForToken("198.51.100.7", ["203.0.113.0/24"]), false);
  assert.equal(isIpAllowedForToken("127.0.0.1", ["127.0.0.1"]), true);

  assert.deepEqual(sanitizeAllowedIps("203.0.113.5, 103.21.244.0/22"), ["203.0.113.5", "103.21.244.0/22"]);
  assert.throws(() => sanitizeAllowedIps("not-an-ip"), /Invalid IP/i);
  assert.throws(() => sanitizeAllowedIps("203.0.113.0/4"), /Invalid CIDR/i);

  const parsed = parseRedRelayUriSafe("REDRELAY_URI=redrelay://jrt_abcdef1234567890@redrelay.onrender.com/2?node=nd_123&app=ecom");
  assert.equal(parsed.db, 2);
  assert.equal(parsed.nodeId, "nd_123");
  assert.equal(parsed.app, "ecom");
  assert.throws(() => parseRedRelayUriSafe("http://redrelay.onrender.com/0"), /redrelay:\/\//i);

  const hyg = computeTokenSecurityScore([
    { allowedDbs: [0], keyPrefix: "ecom:", expiresAt: new Date(Date.now() + 86400000).toISOString(), allowedIps: ["203.0.113.5"], role: "readwrite" }
  ]);
  assert.equal(hyg.score, 100);
  assert.equal(hyg.grade, "A+");
  assert.ok(TOKEN_PRESETS.ecom_backend && TOKEN_PRESETS.analytics_ro);
});

test("v4.8 Tokens Routes & Gateway Enforcement: server & relay enforce IP allowlist, pause & expiry", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachTokensRoutes(app"), "server.js must mount attachTokensRoutes");
  assert.ok(srvSrc.includes("isIpAllowedForToken(ip, principal.allowedIps)"), "HTTP gateway must enforce IP allowlist");

  const relaySrc = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  assert.ok(relaySrc.includes("if (tokDoc.paused) return null;"), "Gateway auth must reject frozen tokens");
  assert.ok(relaySrc.includes("isIpAllowedForToken(ip, principal.allowedIps)"), "WS upgrade must enforce IP allowlist");

  const tokSrc = fs.readFileSync(path.join(__dirname, "../src/tokens-orchestrator.js"), "utf8");
  for (const r of [
    "/api/nodes/:nodeId/tokens/overview",
    "/api/nodes/:nodeId/tokens/create-advanced",
    "/api/nodes/:nodeId/tokens/:tokenId",
    "/api/nodes/:nodeId/tokens/:tokenId/pause",
    "/api/nodes/:nodeId/tokens/bulk-revoke",
    "/api/nodes/:nodeId/tokens/verify-uri",
    "/api/nodes/:nodeId/tokens/test-prefix",
    "/api/nodes/:nodeId/dbs/:db/reset-meta"
  ]) {
    assert.ok(tokSrc.includes('"' + r + '"'), "Missing token route: " + r);
  }
});

test("v4.8 Tokens & URIs UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const tokCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-tokens.css"), "utf8");
  const tokJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-tokens.js"), "utf8");
  const tokSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "tokens-vault.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-tokens.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-tokens.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(tokSvg.includes("<svg") && tokSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(tokCss), false, "Tokens CSS must not use external CDNs");
  assert.match(tokCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(tokJs), false, "Tokens JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(tokJs), false, "Tokens JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(tokJs), false, "Tokens JS must never store secrets");
});
