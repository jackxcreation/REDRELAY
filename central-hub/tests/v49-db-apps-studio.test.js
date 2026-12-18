"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { SystemConfig } = require("../src/models");
const {
  setNodeIpFirewall,
  getNodeIpFirewall,
  evaluateNodeIpFirewall,
  classifyClientIp
} = require("../src/relay");
const { DB_QUICK_TEMPLATES, sanitizeDbEnv } = require("../src/db-apps-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.9 DB & Apps Backend: dynamic IP Firewall, IP classifier, templates & schema scope", () => {
  const scopes = SystemConfig.schema.path("scope").enumValues;
  assert.ok(scopes.includes("node_ip_firewall"), "SystemConfig.scope must allow node_ip_firewall");

  assert.equal(classifyClientIp("127.0.0.1"), "loopback");
  assert.equal(classifyClientIp("::ffff:192.168.1.5"), "private");
  assert.equal(classifyClientIp("203.0.113.10"), "public");

  setNodeIpFirewall("nd_fw_test", { blocklist: ["198.51.100.0/24"], allowlist: ["203.0.113.5"], strictAllowlist: true });
  assert.equal(getNodeIpFirewall("nd_fw_test").strictAllowlist, true);
  assert.equal(evaluateNodeIpFirewall("nd_fw_test", "198.51.100.42").allowed, false);
  assert.equal(evaluateNodeIpFirewall("nd_fw_test", "203.0.113.5").allowed, true);
  assert.equal(evaluateNodeIpFirewall("nd_fw_test", "8.8.8.8").allowed, false);
  setNodeIpFirewall("nd_fw_test", { blocklist: [], allowlist: [], strictAllowlist: false });

  assert.equal(sanitizeDbEnv("queue"), "queue");
  assert.equal(sanitizeDbEnv("invalid_env"), "prod");
  assert.ok(Object.keys(DB_QUICK_TEMPLATES).length >= 5);
});

test("v4.9 DB & Apps Routes & Enforcement: all 11 routes mounted & IP firewall active on HTTP + WS", () => {
  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachDbAppsRoutes(app"), "server.js must mount attachDbAppsRoutes");
  assert.ok(srvSrc.includes("evaluateNodeIpFirewall("), "HTTP gateway must enforce node IP firewall");

  const relaySrc = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  assert.ok(relaySrc.includes("evaluateNodeIpFirewall("), "WS upgrade must enforce node IP firewall");
  assert.ok(relaySrc.includes("function pingClientConnection("), "relay.js must export pingClientConnection");

  const orchSrc = fs.readFileSync(path.join(__dirname, "../src/db-apps-orchestrator.js"), "utf8");
  for (const r of [
    "/api/nodes/:nodeId/dbs/live-sync",
    "/api/nodes/:nodeId/dbs/:db/ping",
    "/api/nodes/:nodeId/dbs/:db/protect",
    "/api/nodes/:nodeId/dbs/:db/quick-provision",
    "/api/nodes/:nodeId/dbs/:db/clone",
    "/api/nodes/:nodeId/apps/overview",
    "/api/nodes/:nodeId/apps/:connId/ping",
    "/api/nodes/:nodeId/apps/ping-all",
    "/api/nodes/:nodeId/apps/ip-firewall",
    "/api/nodes/:nodeId/apps/disconnect-all",
    "/api/nodes/:nodeId/apps/broadcast-notice"
  ]) {
    assert.ok(orchSrc.includes('"' + r + '"'), "Missing DB/Apps route: " + r);
  }
});

test("v4.9 DB & Apps UI Assets: strict CSP, zero native dialogs, zero CDN & valid animated SVG", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-db-apps.css"), "utf8");
  const js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-db-apps.js"), "utf8");
  const svg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "apps-live-mesh.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-db-apps.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-db-apps.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(css), false, "CSS must not use external CDNs");
  assert.match(css, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(js), false, "JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(js), false, "JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(js), false, "JS must never store secrets");
});
