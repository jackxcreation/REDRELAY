"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  PROBE_PROFILES,
  buildLatencyHistogram,
  calcPerfStats,
  computePerfScore
} = require("../src/perf-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v5.1 Performance Backend: workload profiles, histogram buckets, percentiles/jitter & health score", () => {
  assert.equal(Object.keys(PROBE_PROFILES).length, 6);
  const stats = calcPerfStats([8, 12, 18, 24, 30, 55, 110]);
  assert.equal(stats.count, 7);
  assert.equal(stats.min, 8);
  assert.equal(stats.max, 110);
  assert.ok(stats.jitterMs >= 0);

  const hist = buildLatencyHistogram([5, 15, 45, 90, 180, 320]);
  assert.equal(hist.length, 6);
  assert.equal(hist.reduce((a, b) => a + b.count, 0), 6);

  const good = computePerfScore({ online: true, latency: { hub_agent_rtt_ms: { p50: 18, p95: 42 }, errorRatePct: 0, backpressureCount: 0 }, redis: { usedMemoryBytes: 50, maxMemoryBytes: 500, hitRate: 98 } });
  assert.equal(good.score, 100);
  assert.equal(good.grade, "A+");

  const bad = computePerfScore({ online: false, latency: { hub_agent_rtt_ms: { p50: 120, p95: 420 }, errorRatePct: 12, backpressureCount: 4 }, redis: { usedMemoryBytes: 480, maxMemoryBytes: 500, hitRate: 60, totalCommandsProcessed: 500 } });
  assert.ok(bad.score < 40);
});

test("v5.1 Performance Routes & Wiring: server mounts perf-orchestrator & all 9 endpoints exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachPerfRoutes(app"), "server.js must mount attachPerfRoutes");

  const prfSrc = fs.readFileSync(path.join(__dirname, "../src/perf-orchestrator.js"), "utf8");
  for (const r of [
    "/api/nodes/:nodeId/perf/overview",
    "/api/nodes/:nodeId/perf/probe",
    "/api/nodes/:nodeId/perf/hotcache/flush",
    "/api/nodes/:nodeId/perf/reset-metrics",
    "/api/nodes/:nodeId/perf/slowlog",
    "/api/nodes/:nodeId/perf/slowlog/reset",
    "/api/nodes/:nodeId/perf/analyze-db",
    "/api/nodes/:nodeId/perf/prometheus",
    "/api/nodes/:nodeId/perf/export"
  ]) {
    assert.ok(prfSrc.includes('"' + r + '"'), "Missing perf route: " + r);
  }
});

test("v5.1 Performance UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-perf.css"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-perf.js"), "utf8");
  const svg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "perf-waterfall.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-perf.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-perf.js"'));
  assert.ok(indexHtml.includes('id="perfRttChart"'), "Legacy perfRttChart canvas must stay preserved in DOM");
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(css), false, "Perf CSS must not use external CDNs");
  assert.match(css, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, "Perf JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(js), false, "Perf JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, "Perf JS must never store secrets");
});
