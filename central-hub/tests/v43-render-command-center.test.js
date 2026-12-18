"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  validateRenderDeployHookUrl,
  buildRenderBlueprint,
  sanitizeServiceSlug,
  sanitizeRegion,
  sanitizeRenderMemory
} = require("../src/render-orchestrator");
const {
  registerCloudKeepAlive,
  setCloudKeepAliveOptions,
  getCloudPingState,
  unregisterCloudKeepAlive
} = require("../src/relay");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.3 Render Backend: deploy hook validator, blueprint generator & per-node keep-alive controls", async () => {
  assert.equal(sanitizeServiceSlug("My Render Redis!"), "my-render-redis");
  assert.equal(sanitizeRegion("singapore"), "singapore");
  assert.equal(sanitizeRegion("mars-1"), "singapore");
  assert.equal(sanitizeRenderMemory("220MB"), "220mb");
  assert.equal(sanitizeRenderMemory("bad;rm"), "220mb");

  await assert.rejects(() => validateRenderDeployHookUrl("http://api.render.com/deploy/srv-1?key=abc"), /https:\/\//i);
  await assert.rejects(() => validateRenderDeployHookUrl("https://evil.example.com/deploy/srv-1?key=abc"), /api\.render\.com/i);
  await assert.rejects(() => validateRenderDeployHookUrl("https://api.render.com/v1/services"), /\/deploy\/srv-/i);
  await assert.rejects(() => validateRenderDeployHookUrl("https://api.render.com/deploy/srv-123"), /key/i);

  const bp = buildRenderBlueprint({
    hubUrl: "https://redrelay.onrender.com",
    serviceName: "jack-render-cache",
    region: "singapore",
    maxMemory: "220mb",
    agentVersion: "3.2.2"
  });
  assert.ok(bp.renderYaml.includes("name: jack-render-cache"));
  assert.ok(bp.renderYaml.includes("healthCheckPath: /health"));
  assert.ok(bp.dockerfile.includes("redis-server"));
  assert.ok(bp.dockerfile.includes("redrelay@3.2.2"));
  assert.ok(bp.packageJson.includes('"redrelay": "^3.2.2"'));
  assert.equal(bp.envVars.length, 4);

  registerCloudKeepAlive("nd_v43_test", "owner_v43", "https://demo-v43.onrender.com/_redrelay/ping", "render", { intervalMs: 3 * 60 * 1000, paused: false });
  let st = getCloudPingState("nd_v43_test");
  assert.equal(st.intervalMs, 180000);
  assert.equal(st.paused, false);
  assert.equal(st.uptimePct, 100);
  assert.ok(Array.isArray(st.history));

  st = setCloudKeepAliveOptions("nd_v43_test", { intervalMs: 60 * 1000, paused: true });
  assert.equal(st.intervalMs, 120000, "Interval must clamp to >= 2 min");
  assert.equal(st.paused, true);
  assert.equal(st.nextPingAt, null);
  unregisterCloudKeepAlive("nd_v43_test");
  assert.equal(getCloudPingState("nd_v43_test"), null);
});

test("v4.3 Bug Fixes & Render Routes: cloudMeta dotted merge, non-clobbering bootstrap, DLQ ObjectId guard & Render routes", () => {
  const relaySrc = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  assert.equal(relaySrc.includes("patch.cloudMeta = msg.cloudMeta;"), false, "agent_hello must NOT overwrite entire cloudMeta object");
  assert.ok(relaySrc.includes('patch["cloudMeta." + fk] = msg.cloudMeta[fk]'));

  const srvSrc = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(srvSrc.includes("attachRenderRoutes(app"), "server.js must mount attachRenderRoutes");
  assert.ok(srvSrc.includes("prevCm.deployHookUrlEnc"), "Render restart bootstrap must preserve deployHookUrlEnc");

  const ghSrc = fs.readFileSync(path.join(__dirname, "../src/github-orchestrator.js"), "utf8");
  assert.ok(ghSrc.includes("mongoose.Types.ObjectId.isValid(id)"), "DLQ dismiss must validate ObjectId before deleteOne");
  assert.ok(ghSrc.includes("inFlightRun"), "GitHub workflows response must expose inFlightRun");

  const renSrc = fs.readFileSync(path.join(__dirname, "../src/render-orchestrator.js"), "utf8");
  for (const r of [
    "/api/render/overview",
    "/api/render/nodes/:nodeId/keepalive",
    "/api/render/nodes/:nodeId/ping-now",
    "/api/render/nodes/:nodeId/deploy-hook",
    "/api/render/nodes/:nodeId/redeploy",
    "/api/render/nodes/:nodeId/failover-attach",
    "/api/render/nodes/:nodeId/memory-tune",
    "/api/render/blueprint"
  ]) {
    assert.ok(renSrc.includes('"' + r + '"'), "Missing Render route: " + r);
  }
});

test("v4.3 Render UI Assets: strict CSP, zero native dialogs, valid SVG & sidebar tab wiring", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const renCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-render.css"), "utf8");
  const renJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-render.js"), "utf8");
  const renSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "render-keepalive.svg"), "utf8");
  const v5Js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.js"), "utf8");

  assert.ok(indexHtml.includes('id="tab-render"'));
  assert.ok(indexHtml.includes('href="/redrelay-render.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-render.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(v5Js.includes('id: "nav-render"') && v5Js.includes("window.enhanceAllPageSelects = enhanceAllPageSelects"));
  assert.ok(renSvg.includes("<svg") && renSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(renCss), false, "Render CSS must not depend on external CDNs");
  assert.match(renCss, /prefers-reduced-motion/);
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(renJs), false, "Render JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(renJs), false, "Render JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(renJs), false, "Render JS must never store secrets");
});
