"use strict";

const crypto = require("crypto");
const { performance } = require("perf_hooks");
const { collectEnvironment } = require("./env");
const { writeRunReport } = require("./reporter");
const { runCompatibility } = require("../modules/compatibility");
const { runConnection } = require("../modules/connection");
const { runChaos } = require("../modules/chaos");
const { runFailover } = require("../modules/failover");
const { runIntegrity } = require("../modules/integrity");
const { runSdkConsistency } = require("../modules/sdk-consistency");
const { runBenchmarks } = require("../modules/benchmark");

const SUITE_MAP = {
  compatibility: runCompatibility,
  connection: runConnection,
  reliability: runConnection,
  chaos: runChaos,
  failover: runFailover,
  integrity: runIntegrity,
  sdk: runSdkConsistency,
  benchmarks: runBenchmarks,
  benchmark: runBenchmarks
};

const ALL_ORDER = ["compatibility", "connection", "chaos", "failover", "integrity", "sdk", "benchmarks"];

async function executeSuites(options = {}, onEvent = () => {}) {
  const runId = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14) + "_" + crypto.randomBytes(3).toString("hex");
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  let requested = options.suites;
  if (!requested || requested === "all" || (Array.isArray(requested) && requested.includes("all"))) {
    requested = ALL_ORDER.slice();
  } else if (typeof requested === "string") {
    requested = requested.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }

  const normalized = Array.from(new Set(requested.map((s) => (s === "reliability" ? "connection" : s === "benchmark" ? "benchmarks" : s))));
  const environment = collectEnvironment();
  onEvent({ type: "run_started", runId, suites: normalized, startedAt });

  const moduleTimeoutMs = Math.max(5000, Number(options.moduleTimeoutMs || process.env.LAB_MODULE_TIMEOUT_MS || 120000));
  const modules = {};
  for (const name of normalized) {
    const fn = SUITE_MAP[name];
    if (!fn) {
      modules[name] = { module: name, status: "NOT_IMPLEMENTED", durationMs: 0, cases: [{ id: name, status: "NOT_IMPLEMENTED", detail: "Unknown suite" }] };
      continue;
    }
    onEvent({ type: "module_started", runId, module: name });
    const modStart = performance.now();
    let modTimer = null;
    try {
      modules[name] = await Promise.race([
        fn(options, (ev) => onEvent({ type: "module_progress", runId, ...ev })),
        new Promise((_, reject) => {
          modTimer = setTimeout(() => {
            reject(Object.assign(new Error(`Module '${name}' timed out after ${moduleTimeoutMs}ms`), { code: "ETIMEDOUT" }));
          }, moduleTimeoutMs);
          if (modTimer.unref) modTimer.unref();
        })
      ]);
    } catch (err) {
      modules[name] = {
        module: name,
        status: "FAIL",
        durationMs: Math.round(performance.now() - modStart),
        note: err && err.code === "ETIMEDOUT" ? "Module timed out" : "Unhandled module error",
        cases: [{ id: name + (err && err.code === "ETIMEDOUT" ? "_timeout" : "_crash"), status: "FAIL", detail: err && err.message ? err.message : String(err) }]
      };
    } finally {
      if (modTimer) clearTimeout(modTimer);
    }
    onEvent({ type: "module_completed", runId, module: name, status: modules[name].status, durationMs: modules[name].durationMs });
  }

  const durationMs = Math.round(performance.now() - t0);
  const written = writeRunReport({ runId, startedAt, durationMs, environment, modules, resultsRoot: options.resultsRoot });
  onEvent({ type: "run_completed", runId, overallStatus: written.summary.overallStatus, durationMs, totals: written.summary.totals });
  return written;
}

module.exports = { executeSuites, ALL_ORDER };
