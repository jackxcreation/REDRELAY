"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildDynamicWorkflowBundle, normalizeScheduledWindows } = require("../src/github-orchestrator");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const SRC_DIR = path.join(__dirname, "..", "src");

test("v7.2 GitHub Backup-Only & Scheduler: normalizeScheduledWindows & self-hosted YAML target", () => {
  const futureIso = new Date(Date.now() + 3600000).toISOString();
  const list = normalizeScheduledWindows([
    { id: "sch_1", label: "Phone Reboot Window", startAt: futureIso, durationMin: 500, enabled: true, status: "scheduled" },
    { id: "bad", startAt: "not-a-date" }
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].durationMin, 120);
  assert.equal(list[0].label, "Phone Reboot Window");

  const hosted = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "a", runtimeMin: 45, rotationIndex: 0 });
  assert.ok(hosted.yml.includes("runs-on: ubuntu-latest"));

  const selfHosted = buildDynamicWorkflowBundle({ hubUrl: "https://redrelay.onrender.com", slotId: "a", runtimeMin: 45, rotationIndex: 0, runnerTarget: "self-hosted" });
  assert.ok(selfHosted.yml.includes("runs-on: self-hosted"));
});

test("v7.2 GitHub Backup-Only Routes, Failback Auto-Stop Hook & Strict CSP UI", () => {
  const ghSrc = fs.readFileSync(path.join(SRC_DIR, "github-orchestrator.js"), "utf8");
  for (const r of ["/api/github/schedules", "/api/github/schedules/:scheduleId", "/api/github/schedules/:scheduleId/toggle"]) {
    assert.ok(ghSrc.includes('"' + r + '"'), "Missing route: " + r);
  }
  assert.ok(ghSrc.includes("backupOnlyMode"), "Backup-only mode guard missing");
  assert.ok(ghSrc.includes("dailyRunLimit"), "Daily run cap guard missing");
  assert.ok(ghSrc.includes("registerFailbackCompleteHandler"), "Failback auto-stop hook missing");

  const foSrc = fs.readFileSync(path.join(SRC_DIR, "failover.js"), "utf8");
  assert.ok(foSrc.includes("registerFailbackCompleteHandler"), "failover.js missing failback complete hook");

  const ghUi = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-github.js"), "utf8");
  assert.ok(ghUi.includes('data-gh-sub="schedule"'), "Missing Schedule subtab");
  assert.ok(ghUi.includes("rrGhPolicyWarnBanner"), "Missing GitHub policy warning banner");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(ghUi), false);
  assert.equal(/on(click|change|input)=/i.test(ghUi), false);
  assert.equal(/localStorage\.setItem\([^)]*(?:password|secret|token|cookie)/i.test(ghUi), false);
});
