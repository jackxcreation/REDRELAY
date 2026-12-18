"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  parseTimeRangeStart,
  csvSafeCell,
  rowsToCsv,
  buildTimeBuckets,
  groupErrorsByFingerprint
} = require("../src/logs-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.4 Logs Backend: time-range parser, CSV formula-injection guard, histogram buckets & error fingerprinting", () => {
  assert.equal(parseTimeRangeStart("all"), null);
  assert.ok(parseTimeRangeStart("24h") instanceof Date);

  assert.equal(csvSafeCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0", "CSV export must neutralize formula injection");
  assert.equal(csvSafeCell("+1+1"), "'+1+1");
  assert.equal(csvSafeCell('hello, "world"'), '"hello, ""world"""');

  const csv = rowsToCsv([{ label: "Msg", get: (r) => r.m }], [{ m: "ok" }, { m: "=evil" }]);
  assert.ok(csv.includes("Msg\nok\n'=evil\n"));

  const now = new Date().toISOString();
  const buckets = buildTimeBuckets([now, now], [now], [now], "24h");
  assert.equal(buckets.length, 16);
  assert.equal(buckets.reduce((a, b) => a + b.activity, 0), 2);
  assert.equal(buckets.reduce((a, b) => a + b.errors, 0), 1);

  const groups = groupErrorsByFingerprint([
    { _id: "1", source: "hub", statusCode: 500, code: "ERR_DB", path: "/api/nodes", message: "timeout", resolved: false, timestamp: now },
    { _id: "2", source: "hub", statusCode: 500, code: "ERR_DB", path: "/api/nodes", message: "timeout again", resolved: false, timestamp: now },
    { _id: "3", source: "auth", statusCode: 401, code: "HTTP_401", path: "/api/auth/login", message: "bad pass", resolved: true, timestamp: now }
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].openCount, 2);
  assert.equal(groups[1].openCount, 0);
});

test("v4.4 Logs Routes & Wiring: server mounts logs-orchestrator & all 9 endpoints + ObjectId guards exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachLogsRoutes(app"), "server.js must mount attachLogsRoutes");

  const logSrc = fs.readFileSync(path.join(__dirname, "../src/logs-orchestrator.js"), "utf8");
  for (const r of [
    "/api/logs/analytics",
    "/api/logs/activity",
    "/api/logs/errors/list",
    "/api/logs/errors/:errorId/resolve",
    "/api/logs/errors/bulk-resolve",
    "/api/logs/errors/:errorId",
    "/api/logs/trace/:correlationId",
    "/api/logs/export",
    "/api/logs/purge"
  ]) {
    assert.ok(logSrc.includes('"' + r + '"'), "Missing logs route: " + r);
  }
  assert.ok(logSrc.includes("mongoose.Types.ObjectId.isValid(id)"), "Error ID routes must validate ObjectId");
});

test("v4.4 Logs UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const logCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-logs.css"), "utf8");
  const logJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-logs.js"), "utf8");
  const logSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "logs-telemetry.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-logs.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-logs.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(logSvg.includes("<svg") && logSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(logCss), false, "Logs CSS must not use external CDNs");
  assert.match(logCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(logJs), false, "Logs JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(logJs), false, "Logs JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(logJs), false, "Logs JS must never store secrets");
});
