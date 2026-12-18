"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ALERT_PRESETS, mergeAlertConfig } = require("../src/alerts");
const { buildAlertTimeline, buildLiveSensorSnapshot } = require("../src/reliability-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.5 Reliability Backend: presets, mutedUntil merge, incident timeline & live sensor snapshot", () => {
  assert.ok(ALERT_PRESETS.balanced && ALERT_PRESETS.strict && ALERT_PRESETS.battery_saver && ALERT_PRESETS.cloud_ha);
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const cfg = mergeAlertConfig({ latencyP95Ms: 80, mutedUntil: future, presetName: "strict", autoResolveEnabled: false });
  assert.equal(cfg.latencyP95Ms, 80);
  assert.equal(cfg.presetName, "strict");
  assert.equal(cfg.autoResolveEnabled, false);
  assert.equal(cfg.mutedUntil, future);

  const expiredCfg = mergeAlertConfig({ mutedUntil: "2020-01-01T00:00:00.000Z" });
  assert.equal(expiredCfg.mutedUntil, null, "Expired mutedUntil must normalize to null");

  const now = new Date().toISOString();
  const tl = buildAlertTimeline([
    { severity: "critical", status: "open", lastSeenAt: now },
    { severity: "warn", status: "open", lastSeenAt: now },
    { severity: "warn", status: "resolved", lastSeenAt: now }
  ]);
  assert.equal(tl.length, 12);
  assert.equal(tl.reduce((a, b) => a + b.critical, 0), 1);
  assert.equal(tl.reduce((a, b) => a + b.warn, 0), 1);
  assert.equal(tl.reduce((a, b) => a + b.resolved, 0), 1);

  const sen = buildLiveSensorSnapshot({
    nodeId: "nd_rel_test",
    lastTelemetry: { cpu: { usagePct: 42 }, memory: { usedPct: 60 }, temperature: { highestReliableC: 35 }, battery: { percentage: 80, charging: true } },
    lastRedisSummary: { usedMemoryBytes: 50 * 1024 * 1024, maxMemoryBytes: 100 * 1024 * 1024 }
  }, null);
  assert.equal(sen.cpuPct, 42);
  assert.equal(sen.memPct, 60);
  assert.equal(sen.tempC, 35);
  assert.equal(sen.batteryPct, 80);
  assert.equal(sen.redisMemPct, 50);
});

test("v4.5 Reliability Routes & Topbar Alignment: server mounts routes & topbar prevents breadcrumb overlap", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachReliabilityRoutes(app"), "server.js must mount attachReliabilityRoutes");

  const relSrc = fs.readFileSync(path.join(__dirname, "../src/reliability-orchestrator.js"), "utf8");
  for (const r of [
    "/api/nodes/:nodeId/alerts/overview",
    "/api/nodes/:nodeId/alerts/bulk",
    "/api/nodes/:nodeId/alerts/mute",
    "/api/nodes/:nodeId/alerts/test-webhook",
    "/api/nodes/:nodeId/alerts/simulate",
    "/api/nodes/:nodeId/backups/overview",
    "/api/nodes/:nodeId/backups/policy",
    "/api/nodes/:nodeId/backups/cloud-snapshot",
    "/api/nodes/:nodeId/backups/cloud-snapshots/:generationId"
  ]) {
    assert.ok(relSrc.includes('"' + r + '"'), "Missing reliability route: " + r);
  }

  const glassCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-glass.css"), "utf8");
  assert.ok(glassCss.includes(".topbar-left > div") && glassCss.includes("overflow: hidden;"), "Topbar left container must clip overflow cleanly");
  assert.ok(glassCss.includes("#groupSubnav"), "Redundant groupSubnav bar must be hidden cleanly");
});

test("v4.5 Alerts & Backups UI Assets: strict CSP, zero native dialogs, zero CDN & valid SVGs", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const relCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-reliability.css"), "utf8");
  const relJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-reliability.js"), "utf8");
  const arSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "alerts-radar.svg"), "utf8");
  const bvSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "backups-vault.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-reliability.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-reliability.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(arSvg.includes("<svg") && arSvg.includes("</svg>"));
  assert.ok(bvSvg.includes("<svg") && bvSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(relCss), false, "Reliability CSS must not use external CDNs");
  assert.match(relCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(relJs), false, "Reliability JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(relJs), false, "Reliability JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(relJs), false, "Reliability JS must never store secrets");
});
