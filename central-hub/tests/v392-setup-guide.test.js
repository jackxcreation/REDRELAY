"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v3.9.2: Illustrated Setup Guides cover Termux, Render, GitHub & PC/SDK with strict CSP compliance", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const guideJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-guide.js"), "utf8");
  const v5Js = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.js"), "utf8");
  const v5Css = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-v5.css"), "utf8");

  assert.ok(indexHtml.includes('id="tab-guide"'), "index.html must include #tab-guide section");
  assert.ok(indexHtml.includes('src="/redrelay-guide.js"'), "index.html must load external /redrelay-guide.js");
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, "index.html must have zero inline scripts");

  assert.match(v5Js, /id:\s*"nav-guide"/);
  assert.match(v5Css, /\.rr-guide-hero/);
  assert.match(v5Css, /\.rr-arch-svg/);

  for (const needle of ["F-Droid Termux", "redrelay setup", "REDRELAY_CLOUD_KEY", "/_redrelay/ping", "Blue-Green", "RedRelayIORedis", "REDRELAY_URI"]) {
    assert.ok(guideJs.includes(needle), "Guide missing required section/token: " + needle);
  }
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(guideJs), false, "Guide must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(guideJs), false, "Guide must not inject inline event handlers (CSP-safe)");
});

test("v3.9.2 P0-3 & P1-4: Setup Guides render for 0-node users & GitHub workflow resyncs on agent package version change", () => {
  const coreJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-core.js"), "utf8");
  const loadTabStart = coreJs.indexOf("function loadTab(tab)");
  const loadTabBody = coreJs.slice(loadTabStart, loadTabStart + 1500);
  const guidePos = loadTabBody.indexOf('tab === "guide"');
  const guardPos = loadTabBody.indexOf("if (!state.activeNodeId) return;");
  assert.ok(guidePos > 0 && guardPos > 0 && guidePos < guardPos, "Setup Guides must render BEFORE activeNodeId guard for 0-node users");

  const ghOrch = fs.readFileSync(path.join(__dirname, "../src/github-orchestrator.js"), "utf8");
  assert.ok(ghOrch.includes("workflowTemplatePkgVersion"), "github-orchestrator must resync workflow YAML when pinned redrelay npm version changes");
  assert.ok(ghOrch.includes("inputs.slot_id == 'b' && secrets.REDRELAY_CLOUD_KEY_B"), "Workflow YAML must select slot A/B secret dynamically by inputs.slot_id");

  const modelsSrc = fs.readFileSync(path.join(__dirname, "../src/models.js"), "utf8");
  assert.ok(modelsSrc.includes("workflowTemplatePkgVersion"), "User schema must persist workflowTemplatePkgVersion");
});

test("v3.9.2 final: relay preserves agent errCode & loadNodes respects emptyBanner on guide tab", () => {
  const relaySrc = fs.readFileSync(path.join(__dirname, "../src/relay.js"), "utf8");
  assert.ok(relaySrc.includes("if (msg.errCode) rejectErr.code = String(msg.errCode);"));
  const coreJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-core.js"), "utf8");
  assert.ok(coreJs.includes('state.tab === "guide" || state.tab === "github" || state.tab === "settings"'));
});
