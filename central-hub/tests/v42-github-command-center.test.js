"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildDynamicWorkflowBundle, resolveWorkflowProfile, sanitizeRunnerMemory } = require("../src/github-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v4.2 GitHub Backend: resolveWorkflowProfile, sanitizeRunnerMemory & workflow bundle v4 overrides", () => {
  assert.equal(resolveWorkflowProfile("net-diag", 0).id, "net-diag");
  assert.equal(resolveWorkflowProfile("nonexistent", 0).id, "cache-bench");
  assert.equal(sanitizeRunnerMemory("2GB"), "2gb");
  assert.equal(sanitizeRunnerMemory("512mb"), "512mb");
  assert.equal(sanitizeRunnerMemory("bad;rm -rf /"), "");

  const b = buildDynamicWorkflowBundle({
    hubUrl: "https://redrelay.onrender.com",
    slotId: "b",
    runtimeMin: 120,
    rotationIndex: 0,
    profileId: "ttl-suite",
    runnerMemory: "2gb"
  });
  assert.equal(b.profile.id, "ttl-suite");
  assert.ok(b.yml.includes("REDRELAY_MAX_MEMORY: ${{ inputs.max_memory || '2gb' }}"));
  assert.ok(b.yml.includes("inputs.slot_id == 'b' && secrets.REDRELAY_CLOUD_KEY_B"));
  assert.ok(b.yml.includes("permissions:\n  contents: read"));
  assert.ok(b.yml.includes("REDRELAY_SKIP_POSTINSTALL: '1'"));
});

test("v4.2 GitHub Backend Routes: all advanced management endpoints & paused guards exist", () => {
  const ghSrc = fs.readFileSync(path.join(__dirname, "../src/github-orchestrator.js"), "utf8");
  for (const route of [
    "/api/github/pause",
    "/api/github/runs/:workflowRunId/cancel",
    "/api/github/runs/:workflowRunId/logs",
    "/api/github/runs/:workflowRunId",
    "/api/github/runs/purge-stale",
    "/api/github/runs/reconcile-now",
    "/api/github/health",
    "/api/github/workflow/preview",
    "/api/github/workflow/sync",
    "/api/github/secrets/rotate-slot",
    "/api/github/bridge/test",
    "/api/github/bridge/ops",
    "/api/github/bridge/dlq/:dlqId/dismiss",
    "/api/github/bridge/dlq/clear"
  ]) {
    assert.ok(ghSrc.includes('"' + route + '"'), "Missing route: " + route);
  }
  assert.ok(ghSrc.includes("user.githubIntegration.paused"), "Auto-rotation must honor paused flag");
  assert.ok(ghSrc.includes("gh.paused"), "Emergency backup must honor paused flag");

  const modelsSrc = fs.readFileSync(path.join(__dirname, "../src/models.js"), "utf8");
  for (const f of ["paused:", "preferredProfile:", "runnerMemoryOverride:", "rotationLeadSec:", "jobsSummary:", "cancelledBy:"]) {
    assert.ok(modelsSrc.includes(f), "models.js missing field: " + f);
  }
});

test("v4.2 GitHub UI Assets: Command Center HTML/CSS/JS/SVG preserve strict CSP & zero native dialogs", () => {
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
  const ghCss = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-github.css"), "utf8");
  const ghJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-github.js"), "utf8");
  const ghSvg = fs.readFileSync(path.join(PUBLIC_DIR, "assets", "github-bluegreen.svg"), "utf8");

  assert.ok(indexHtml.includes('href="/redrelay-github.css"'));
  assert.ok(indexHtml.includes('src="/redrelay-github.js"'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false);
  assert.ok(ghSvg.includes("<svg") && ghSvg.includes("</svg>"));
  assert.equal(/https?:\/\//i.test(ghCss), false, "GitHub CSS must not use external CDNs");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(ghJs), false, "GitHub JS must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(ghJs), false, "GitHub JS must not inject inline event handlers");
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(ghJs), false, "GitHub JS must never store secrets");
});
