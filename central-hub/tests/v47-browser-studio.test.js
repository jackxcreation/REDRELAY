"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  buildNamespaceTree,
  filterAndSortKeys,
  summarizeKeyBatch,
  computeKeyDiff
} = require("../src/browser-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.7 Browser Backend: namespace tree builder, TTL/sort filters, batch summary & key diff", () => {
  const sample = [
    { key: "user:1", type: "hash", ttl: 120, memBytes: 420 },
    { key: "user:2", type: "hash", ttl: -1, memBytes: 900 },
    { key: "cart:9", type: "string", ttl: 600, memBytes: 150 },
    { key: "plainkey", type: "list", ttl: -1, memBytes: 200 }
  ];

  const tree = buildNamespaceTree(sample, ":");
  assert.equal(tree.rootCount, 1);
  assert.equal(tree.folders.length, 2);
  assert.equal(tree.folders[0].prefix, "user");
  assert.equal(tree.folders[0].count, 2);

  const soon = filterAndSortKeys(sample, { ttlFilter: "soon", sortBy: "name" });
  assert.equal(soon.length, 1);
  assert.equal(soon[0].key, "user:1");

  const largest = filterAndSortKeys(sample, { ttlFilter: "all", sortBy: "mem_desc" });
  assert.equal(largest[0].key, "user:2");

  const sum = summarizeKeyBatch(sample);
  assert.equal(sum.byType.hash, 2);
  assert.equal(sum.expiringCount, 2);
  assert.equal(sum.expiringSoonCount, 1);
  assert.equal(sum.permanentCount, 2);
  assert.equal(sum.totalMemBytes, 1670);

  const diff = computeKeyDiff(
    { type: "string", memBytes: 100, value: '{"a":1,"b":2}' },
    { type: "string", memBytes: 140, value: '{"a":1,"b":3}' }
  );
  assert.equal(diff.identical, false);
  assert.equal(diff.sameType, true);
  assert.equal(diff.memDeltaBytes, 40);
  assert.ok(diff.changedLines >= 1);
});

test("v4.7 Browser Routes & Wiring: server mounts browser-orchestrator & all 8 endpoints exist", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachBrowserRoutes(app"), "server.js must mount attachBrowserRoutes");

  const brSrc = fs.readFileSync(path.join(__dirname, "../src/browser-orchestrator.js"), "utf8");
  for (const r of [
    "/api/nodes/:nodeId/browser/scan",
    "/api/nodes/:nodeId/browser/key-mutate",
    "/api/nodes/:nodeId/browser/bulk-ttl",
    "/api/nodes/:nodeId/browser/bulk-copy",
    "/api/nodes/:nodeId/browser/bulk-export",
    "/api/nodes/:nodeId/browser/diff",
    "/api/nodes/:nodeId/browser/bookmarks",
    "/api/nodes/:nodeId/browser/seed-demo"
  ]) {
    assert.ok(brSrc.includes('"' + r + '"'), "Missing browser route: " + r);
  }
});

test("v4.7 Browser UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const brCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-browser.css"), "utf8");
  const brJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-browser.js"), "utf8");
  const brSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "browser-explorer.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-browser.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-browser.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(brSvg.includes("<svg") && brSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(brCss), false, "Browser CSS must not use external CDNs");
  assert.match(brCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(brJs), false, "Browser JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(brJs), false, "Browser JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(brJs), false, "Browser JS must never store secrets");
});
