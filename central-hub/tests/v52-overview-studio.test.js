"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { SystemConfig } = require("../src/models");
const {
  sanitizeOverviewPrefs,
  computeOverviewHealth,
  buildOnboardingMilestones
} = require("../src/overview-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v5.2 Overview Backend: prefs sanitizer, health score, onboarding milestones & schema scope", () => {
  const scopes = SystemConfig.schema.path("scope").enumValues;
  assert.ok(scopes.includes("overview_prefs"), "SystemConfig.scope must allow overview_prefs");

  const prefs = sanitizeOverviewPrefs({ experienceMode: "pro", autoSyncSec: 3, alertSound: true, pinnedNote: "  deploy note " });
  assert.equal(prefs.experienceMode, "pro");
  assert.equal(prefs.autoSyncSec, 3);
  assert.equal(prefs.alertSound, true);

  const fallback = sanitizeOverviewPrefs({ experienceMode: "invalid", autoSyncSec: 999 });
  assert.equal(fallback.experienceMode, "hybrid");
  assert.equal(fallback.autoSyncSec, 5);

  const healthy = computeOverviewHealth({ dbConnected: true, primaryActive: true, nodeOnline: true, tokenCount: 2, openCritAlerts: 0, openWarnAlerts: 0, haArmed: true, persistenceOk: true, p95Ms: 25 });
  assert.equal(healthy.score, 100);
  assert.equal(healthy.grade, "A+");
  assert.equal(healthy.checks.length, 6);

  const onb = buildOnboardingMilestones({ totalNodes: 2, onlineNodes: 1, tokenCount: 1, totalKeys: 10, haOrBackupArmed: false });
  assert.equal(onb.total, 6);
  assert.equal(onb.completed, 5);
});

test("v5.2 Overview Routes & Topbar Fix: server mounts overview-orchestrator & topbar prevents right clipping", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachOverviewRoutes(app"), "server.js must mount attachOverviewRoutes");

  const ovSrc = fs.readFileSync(path.join(__dirname, "../src/overview-orchestrator.js"), "utf8");
  for (const r of [
    "/api/overview/command-center",
    "/api/overview/quick-ping",
    "/api/overview/quick-kv",
    "/api/overview/quick-uri",
    "/api/overview/doctor",
    "/api/overview/prefs",
    "/api/overview/export"
  ]) {
    assert.ok(ovSrc.includes('"' + r + '"'), "Missing overview route: " + r);
  }

  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  assert.ok(glassCss.includes("overflow-x: clip;"), "Main workspace must prevent horizontal clipping");
  assert.ok(glassCss.includes("@media (max-width: 1380px)"), "Topbar must wrap cleanly below 1380px");
});

test("v5.2 Overview UI Assets: home-page scroll choreography, animated alerts, strict CSP & valid SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-overview.css"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-overview.js"), "utf8");
  const svg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "overview-command.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-overview.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-overview.js"'));
  assert.ok(indexHtml.includes('id="opsChart"') && indexHtml.includes('id="memChart"'), "Legacy charts must remain preserved");
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
  assert.ok(css.includes("[data-ov-reveal]") && css.includes(".rr-ov-scroll-progress") && css.includes("rrToastPop"));
  assert.equal(/https?:\/\//i.test(css), false, "Overview CSS must not use external CDNs");
  assert.match(css, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, "Overview JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(js), false, "Overview JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, "Overview JS must never store secrets");
});
