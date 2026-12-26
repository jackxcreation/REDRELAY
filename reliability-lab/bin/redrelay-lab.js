#!/usr/bin/env node
"use strict";

const { runDoctor } = require("../lib/env");
const { executeSuites } = require("../lib/runner");
const { listRuns, readRun } = require("../lib/reporter");
const { SCENARIOS } = require("../modules/chaos");

const argv = process.argv.slice(2);
const cmd = argv[0] || "--help";
const asJson = argv.includes("--json");

function argVal(flag, fallback = null) {
  const i = argv.indexOf(flag);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
}

function showHelp() {
  console.log([
    "RedRelay Reliability Lab CLI",
    "",
    "Usage: redrelay-lab <command> [options]",
    "",
    "Commands:",
    "  doctor                       Validate local toolchain & repo packages",
    "  env check                    Print environment & runtime capabilities",
    "  compatibility [--only A,B]   Run Module A (Redis compatibility differential)",
    "  reliability                  Run Module B (WS connection & reconnection stability)",
    "  chaos [--scenario <id>]      Run Module C (Seeded chaos: " + Object.keys(SCENARIOS).join(", ") + ")",
    "  failover                     Run Module D (Failover routing, fencing & isolation)",
    "  integrity                    Run Module E (Deterministic data & encryption integrity)",
    "  sdk                          Run Module F (Node WS, Edge HTTP & Python SDK parity)",
    "  benchmark [--ops N]          Run Module G (Warm-up & P50/P95/P99 benchmarks)",
    "  run --suite <list|all>       Run multiple suites & emit reliability-results/run-<id>/",
    "  report [--id <runId>]        Display latest or specific run summary",
    "",
    "Options:",
    "  --json                       Emit machine-readable JSON",
    "  --seed <int>                 Fixed PRNG seed for reproducible chaos/integrity runs",
    "  --ops <int>                  Operations per benchmark workload (default: 250)"
  ].join("\n"));
}

async function main() {
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return showHelp();

  if (cmd === "doctor" || (cmd === "env" && argv[1] === "check")) {
    const res = runDoctor();
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log("\n=== RedRelay Reliability Lab Doctor ===");
      for (const c of res.checks) {
        console.log(`  [${c.status.padEnd(7)}] ${c.id.padEnd(16)} ${c.detail}`);
      }
    }
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === "report") {
    const id = argVal("--id");
    if (id) {
      const data = readRun(id);
      if (!data) { console.error("Run not found:", id); process.exit(1); }
      console.log(asJson ? JSON.stringify(data, null, 2) : (data["summary.md"] || JSON.stringify(data.summary, null, 2)));
      return;
    }
    const runs = listRuns();
    if (!runs.length) { console.log("No reliability runs recorded yet."); return; }
    if (asJson) console.log(JSON.stringify(runs, null, 2));
    else {
      console.log("Recent runs:");
      for (const r of runs.slice(0, 10)) {
        console.log(`  ${r.runId}  ${r.overallStatus.padEnd(7)}  pass=${r.totals.passed} fail=${r.totals.failed} skip=${r.totals.skipped}  (${r.durationMs}ms)`);
      }
    }
    return;
  }

  const suiteArg = cmd === "run" ? argVal("--suite", "all") : cmd;
  const onlyRaw = argVal("--only");
  const opts = {
    suites: suiteArg,
    scenario: argVal("--scenario"),
    seed: argVal("--seed") ? Number(argVal("--seed")) : undefined,
    ops: argVal("--ops") ? Number(argVal("--ops")) : undefined,
    only: onlyRaw ? onlyRaw.split(",").map((s) => s.trim().toUpperCase()) : null
  };

  const out = await executeSuites(opts, (ev) => {
    if (!asJson) {
      if (ev.type === "module_started" || ev.type === "module_completed") {
        console.log(`[lab] ${ev.type}: ${ev.module}${ev.status ? " -> " + ev.status : ""}${ev.durationMs != null ? " (" + ev.durationMs + "ms)" : ""}`);
      } else if (ev.type === "module_progress" && ev.message) {
        console.log(`[lab] ${ev.module || "progress"}: ${ev.message}`);
      }
    }
  });

  if (asJson) {
    console.log(JSON.stringify(out.summary, null, 2));
  } else {
    console.log("\n" + out.markdown);
    console.log("Saved report to:", out.runDir);
  }
  process.exit(out.summary.overallStatus === "FAIL" ? 1 : 0);
}

main().catch((err) => {
  console.error("[redrelay-lab error]", err && err.message ? err.message : err);
  process.exit(2);
});
