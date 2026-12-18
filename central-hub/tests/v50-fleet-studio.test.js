"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  compareSemver,
  normalizePlatform,
  computeNodeHealthScore,
  buildFleetComparison
} = require("../src/fleet-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v5.0 Fleet Backend: semver compare, platform normalizer, health scoring & node comparator", () => {
  assert.equal(compareSemver("3.2.2", "3.2.2"), 0);
  assert.equal(compareSemver("3.2.1", "3.2.2"), -1);
  assert.equal(compareSemver("3.3.0", "3.2.2"), 1);

  assert.equal(normalizePlatform({ runtimeType: "render" }), "render");
  assert.equal(normalizePlatform({ runtimeType: "github" }), "github");
  assert.equal(normalizePlatform({ profile: { platformType: "pc" } }), "pc");
  assert.equal(normalizePlatform({}), "termux");

  const healthy = computeNodeHealthScore({
    online: true, maintenance: false,
    telemetry: { battery: { percentage: 85, charging: true }, temperature: { highestReliableC: 32 }, memory: { usedPct: 45 }, cpu: { usagePct: 20 } },
    redis: { usedMemoryBytes: 50 * 1024 * 1024, maxMemoryBytes: 512 * 1024 * 1024 },
    openAlerts: 0, latency: { hub_agent_rtt_ms: { p95: 35 } }, agentVersion: "3.2.2"
  });
  assert.equal(healthy.score, 100);
  assert.equal(healthy.grade, "A+");

  const degraded = computeNodeHealthScore({
    online: false, maintenance: false,
    telemetry: { battery: { percentage: 10, charging: false }, temperature: { highestReliableC: 47 } },
    redis: null, openAlerts: 3, latency: null, agentVersion: "3.1.0"
  });
  assert.ok(degraded.score < 50, "Offline + hot + low battery + open alerts must score low");
  assert.ok(degraded.reasons.length >= 3);

  const cmp = buildFleetComparison(
    { online: true, health: { score: 98, grade: "A+" }, platform: "termux", durabilityClass: "persistent_disk", agentVersion: "3.2.2", activeApps: 2, openAlerts: 0, metrics: { totalKeys: 500, opsPerSec: 120, p95Ms: 28, memUsedPct: 40, tempC: 33, batPct: 80 } },
    { online: false, health: { score: 52, grade: "C" }, platform: "render", durabilityClass: "ephemeral", agentVersion: "3.2.0", activeApps: 0, openAlerts: 1, metrics: { totalKeys: 10, opsPerSec: 0, p95Ms: 90, memUsedPct: 75, tempC: null, batPct: null } }
  );
  assert.ok(cmp.length >= 10);
  assert.equal(cmp[0].winner, "a");
});

test("v5.0 Fleet Routes & Wiring: server mounts fleet-orchestrator & all 8 endpoints exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachFleetRoutes(app"), "server.js must mount attachFleetRoutes");

  const fltSrc = fs.readFileSync(path.join(__dirname, "../src/fleet-orchestrator.js"), "utf8");
  for (const r of [
    "/api/fleet/overview",
    "/api/fleet/ping-all",
    "/api/fleet/sync-all",
    "/api/fleet/bgsave-all",
    "/api/fleet/bulk-action",
    "/api/fleet/nodes/:nodeId/power",
    "/api/fleet/compare",
    "/api/fleet/export"
  ]) {
    assert.ok(fltSrc.includes('"' + r + '"'), "Missing fleet route: " + r);
  }
});

test("v5.0 Fleet UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-fleet.css"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-fleet.js"), "utf8");
  const svg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "fleet-mesh.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-fleet.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-fleet.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(css), false, "Fleet CSS must not use external CDNs");
  assert.match(css, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, "Fleet JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(js), false, "Fleet JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, "Fleet JS must never store secrets");
});
