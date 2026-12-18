"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { shouldSendForEventFilter, dispatchUserIntegrations } = require("../src/alerts");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v5.4 Hub Alerts & Failover: Telegram/Webhook event filtering & failover dispatch wiring", () => {
  assert.equal(shouldSendForEventFilter({ nodeOffline: true }, { code: "NODE_OFFLINE", severity: "critical" }), true);
  assert.equal(shouldSendForEventFilter({ nodeOffline: false }, { code: "NODE_OFFLINE", severity: "critical" }), false);
  assert.equal(shouldSendForEventFilter({ failover: true }, { code: "FAILOVER_ACTIVATED", severity: "critical" }), true);
  assert.equal(shouldSendForEventFilter({ failover: false }, { code: "FAILOVER_ACTIVATED", severity: "critical" }), false);
  assert.equal(shouldSendForEventFilter({ backup: false }, { code: "BACKUP_FAIL", severity: "warn" }), false);
  assert.equal(shouldSendForEventFilter({ backup: true }, { code: "BACKUP_FAIL", severity: "warn" }), true);
  assert.equal(typeof dispatchUserIntegrations, "function");

  const foSrc = fs.readFileSync(path.join(__dirname, "../src/failover.js"), "utf8");
  assert.ok(foSrc.includes("dispatchUserIntegrations("), "failover.js must dispatch Telegram/Webhook notifications");

  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes('"/api/security/threats"'), "server.js must expose /api/security/threats");
  assert.ok(srvSrc.includes("profileMeta: { displayName:"), "/api/auth/me must include sanitized profileMeta");
});

test("v5.4 Global Polish & Cross-Studio Flow: ATP animations, Threat Radar SVG, 0-node onboarding & strict CSP", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const coreJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-core.js"), "utf8");
  const polishCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-polish.css"), "utf8");
  const polishJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-polish.js"), "utf8");
  const radarSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "security-threat-radar.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-polish.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-polish.js"'));
  assert.ok(coreJs.includes('state.tab === "profile"'), "loadNodes must hide emptyBanner on profile tab");
  assert.ok(coreJs.includes('tab === "overview" && !state.activeNodeId'), "Overview studio must render with 0 linked nodes");
  assert.ok(radarSvg.includes("<svg") && radarSvg.includes("</svg>"));
  assert.ok(polishCss.includes("rrAtpTabIn") && polishCss.includes(".rr-atp-laser") && polishCss.includes("prefers-reduced-motion"));
  assert.equal(/https?:\/\//i.test(polishCss), false, "Polish CSS must not use external CDNs");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(polishJs), false, "Polish JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(polishJs), false, "Polish JS must not inject inline event handlers");
});
