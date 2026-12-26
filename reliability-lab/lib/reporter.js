"use strict";

const fs = require("fs");
const path = require("path");
const { redactDeep } = require("./safety");

const DEFAULT_RESULTS_ROOT = process.env.LAB_RESULTS_DIR
  ? path.resolve(process.env.LAB_RESULTS_DIR)
  : path.resolve(__dirname, "..", "..", "reliability-results");

const VALID_STATUSES = new Set(["PASS", "FAIL", "SKIPPED", "NOT_APPLICABLE", "NOT_IMPLEMENTED"]);

function normalizeStatus(st) {
  const s = String(st || "").toUpperCase();
  return VALID_STATUSES.has(s) ? s : "FAIL";
}

function summarizeModules(moduleReports) {
  let total = 0, passed = 0, failed = 0, skipped = 0, notApplicable = 0, notImplemented = 0;
  for (const mod of Object.values(moduleReports)) {
    if (!mod) continue;
    const cases = Array.isArray(mod.cases) ? mod.cases : [];
    for (const c of cases) {
      total++;
      const st = normalizeStatus(c.status);
      if (st === "PASS") passed++;
      else if (st === "FAIL") failed++;
      else if (st === "SKIPPED") skipped++;
      else if (st === "NOT_APPLICABLE") notApplicable++;
      else if (st === "NOT_IMPLEMENTED") notImplemented++;
    }
  }
  const overallStatus = failed > 0 ? "FAIL" : (passed > 0 ? "PASS" : "SKIPPED");
  return { overallStatus, total, passed, failed, skipped, notApplicable, notImplemented };
}

function renderSummaryMarkdown(summary, moduleReports) {
  const lines = [
    "# RedRelay Reliability Lab Report",
    "",
    `- **Run ID:** \`${summary.runId}\``,
    `- **Overall Status:** **${summary.overallStatus}**`,
    `- **Started:** \`${summary.startedAt}\``,
    `- **Duration:** \`${summary.durationMs} ms\``,
    `- **Environment:** Node \`${summary.environment.nodeVersion}\` on \`${summary.environment.platform}/${summary.environment.arch}\` (Redis: \`${summary.environment.toolchains.redisServer.version || "not installed"}\`)`,
    "",
    "## Totals",
    "",
    "| Total | PASS | FAIL | SKIPPED | NOT_APPLICABLE | NOT_IMPLEMENTED |",
    "|---:|---:|---:|---:|---:|---:|",
    `| ${summary.totals.total} | ${summary.totals.passed} | ${summary.totals.failed} | ${summary.totals.skipped} | ${summary.totals.notApplicable} | ${summary.totals.notImplemented} |`,
    "",
    "## Module Results",
    "",
    "| Module | Status | Pass | Fail | Skip | Duration (ms) | Notes |",
    "|---|---|---:|---:|---:|---:|---|"
  ];

  for (const [name, mod] of Object.entries(moduleReports)) {
    if (!mod) continue;
    const c = mod.cases || [];
    const p = c.filter((x) => x.status === "PASS").length;
    const f = c.filter((x) => x.status === "FAIL").length;
    const s = c.filter((x) => x.status === "SKIPPED" || x.status === "NOT_APPLICABLE" || x.status === "NOT_IMPLEMENTED").length;
    lines.push(`| ${name} | ${mod.status} | ${p} | ${f} | ${s} | ${mod.durationMs || 0} | ${mod.note || ""} |`);
  }

  const failures = [];
  for (const [name, mod] of Object.entries(moduleReports)) {
    for (const item of (mod && mod.cases) || []) {
      if (item.status === "FAIL") failures.push(`- **${name} / ${item.id}**: ${item.detail || "failed"}`);
    }
  }
  if (failures.length) {
    lines.push("", "## Failures", "", ...failures);
  }

  if (moduleReports.benchmarks && moduleReports.benchmarks.workloads && moduleReports.benchmarks.workloads.length) {
    lines.push("", "## Performance Benchmarks", "", "| Workload | Ops/sec | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Errors |", "|---|---:|---:|---:|---:|---:|---:|");
    for (const w of moduleReports.benchmarks.workloads) {
      lines.push(`| ${w.name} | ${w.opsPerSec} | ${w.latencyMs.p50} | ${w.latencyMs.p95} | ${w.latencyMs.p99} | ${w.latencyMs.max} | ${w.errors} |`);
    }
  }

  lines.push("", "## Known Limitations", "", "- Skipped checks are never counted as passing.", "- Local runs without `redis-server` skip live Redis server process chaos/persistence checks; run inside the Reliability Lab Docker image or Render service for live Redis execution.", "");
  return lines.join("\n");
}

function writeRunReport({ runId, startedAt, durationMs, environment, modules, resultsRoot }) {
  const root = resultsRoot || DEFAULT_RESULTS_ROOT;
  const runDir = path.join(root, "run-" + runId);
  fs.mkdirSync(runDir, { recursive: true });

  const safeEnv = redactDeep(environment);
  const safeModules = redactDeep(modules);
  const totals = summarizeModules(safeModules);
  const summary = {
    runId,
    overallStatus: totals.overallStatus,
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs,
    totals,
    environment: safeEnv,
    modules: Object.fromEntries(
      Object.entries(safeModules).map(([k, v]) => [k, { status: v.status, durationMs: v.durationMs, note: v.note || "", counts: {
        pass: (v.cases || []).filter((x) => x.status === "PASS").length,
        fail: (v.cases || []).filter((x) => x.status === "FAIL").length,
        skipped: (v.cases || []).filter((x) => x.status === "SKIPPED").length
      } }])
    )
  };

  const fileMap = {
    "summary.json": summary,
    "environment.json": safeEnv,
    "compatibility.json": safeModules.compatibility || null,
    "connection-tests.json": safeModules.connection || null,
    "chaos-tests.json": safeModules.chaos || null,
    "failover-tests.json": safeModules.failover || null,
    "integrity-tests.json": safeModules.integrity || null,
    "sdk-tests.json": safeModules.sdk || null,
    "benchmarks.json": safeModules.benchmarks || null
  };

  for (const [fname, data] of Object.entries(fileMap)) {
    if (data !== null) {
      fs.writeFileSync(path.join(runDir, fname), JSON.stringify(data, null, 2) + "\n", "utf8");
    }
  }

  const md = renderSummaryMarkdown(summary, safeModules);
  fs.writeFileSync(path.join(runDir, "summary.md"), md, "utf8");

  if (safeModules.compatibility) {
    fs.writeFileSync(path.join(runDir, "redis-compatibility-report.json"), JSON.stringify(safeModules.compatibility, null, 2) + "\n", "utf8");
  }
  if (safeModules.sdk) {
    fs.writeFileSync(path.join(runDir, "sdk-consistency-report.json"), JSON.stringify(safeModules.sdk, null, 2) + "\n", "utf8");
  }

  return { runDir, summary, markdown: md };
}

function listRuns(resultsRoot, limit = 25) {
  const root = resultsRoot || DEFAULT_RESULTS_ROOT;
  if (!fs.existsSync(root)) return [];
  const dirs = fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("run-"))
    .map((d) => d.name)
    .sort()
    .reverse()
    .slice(0, limit);

  const out = [];
  for (const name of dirs) {
    const sumPath = path.join(root, name, "summary.json");
    if (!fs.existsSync(sumPath)) continue;
    try { out.push(JSON.parse(fs.readFileSync(sumPath, "utf8"))); } catch {}
  }
  return out;
}

function readRun(runId, resultsRoot) {
  const cleanId = String(runId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) return null;
  const root = resultsRoot || DEFAULT_RESULTS_ROOT;
  const runDir = path.join(root, cleanId.startsWith("run-") ? cleanId : ("run-" + cleanId));
  if (!fs.existsSync(runDir)) return null;
  const result = {};
  for (const fname of fs.readdirSync(runDir)) {
    const full = path.join(runDir, fname);
    if (fname.endsWith(".json")) {
      try { result[fname.replace(/\.json$/, "")] = JSON.parse(fs.readFileSync(full, "utf8")); } catch {}
    } else if (fname.endsWith(".md")) {
      result[fname] = fs.readFileSync(full, "utf8");
    }
  }
  return result;
}

module.exports = { DEFAULT_RESULTS_ROOT, writeRunReport, listRuns, readRun, summarizeModules, renderSummaryMarkdown };
