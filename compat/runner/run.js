"use strict";
/**
 * RedRelay Compatibility Lab — differential runner.
 *
 * Usage:
 *   REDIS_URL=redis://127.0.0.1:6379 \
 *   REDRELAY_URI=redrelay://<token>@<hub-host>/0 \
 *   node compat/runner/run.js [--out compat/results/redis7.json] [--only GET,SET]
 *
 *   node compat/runner/run.js --validate     corpus sanity check, no servers
 *   node compat/runner/run.js --redis-only   baseline replies from real Redis
 *
 * Exit code: 1 only on unexpected failures (supported command mismatch,
 * or a blocked command suddenly succeeding). Blocked/skip never fail CI.
 */
const fs = require("fs");
const path = require("path");
const { commands } = require("../corpus/commands");
const { RespClient } = require("./lib/resp");
const { RedRelayHttp } = require("./lib/redrelay-http");
const { runCorpus, printSummary } = require("./lib/engine");

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : null;
}

function validate() {
  const seen = new Set();
  let problems = 0;
  for (const entry of commands) {
    if (seen.has(entry.command)) { console.log("duplicate: " + entry.command); problems++; }
    seen.add(entry.command);
    if (!entry.vectors || !entry.vectors.length) {
      console.log("no vectors: " + entry.command); problems++;
    }
    for (const vec of entry.vectors || []) {
      if (!Array.isArray(vec.args) || !vec.args.length) {
        console.log("bad vector: " + entry.command + "/" + vec.name); problems++;
      }
    }
  }
  const counts = { supported: 0, blocked: 0, special: 0 };
  for (const c of commands) counts[c.expected]++;
  console.log("corpus: " + commands.length + " commands "
    + JSON.stringify(counts) + ", problems=" + problems);
  process.exit(problems ? 1 : 0);
}

async function main() {
  if (process.argv.includes("--validate")) return validate();
  const redisOnly = process.argv.includes("--redis-only");
  const label = argValue("--label") || (redisOnly ? "redis-baseline" : "differential");
  const out = argValue("--out")
    || path.join(__dirname, "..", "results", label + ".json");
  const onlyArg = argValue("--only");
  const only = onlyArg ? onlyArg.split(",").map((s) => s.trim().toUpperCase()) : null;

  const redis = new RespClient(process.env.REDIS_URL);
  await redis.connect();
  let relay = null;
  let execRelay;
  if (redisOnly) {
    // Baseline mode: relay side mirrors redis, so everything "passes" and
    // the report records real-Redis behaviour for the matrix.
    execRelay = (args) => redis.call(args);
  } else {
    relay = new RedRelayHttp();
    execRelay = (args) => relay.call(args);
  }
  try {
    const report = await runCorpus({
      execRedis: (args) => redis.call(args),
      execRelay, label, only,
    });
    if (redisOnly) {
      for (const r of report.results) {
        if (r.expected === "blocked") r.status = "blocked";
      }
      report.summary = { pass: 0, fail: 0, blocked: 0, skip: 0 };
      for (const r of report.results) report.summary[r.status]++;
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
    printSummary(report);
    console.log("report: " + out);
    process.exit(report.summary.fail ? 1 : 0);
  } finally {
    redis.close();
    if (relay) relay.close();
  }
}

main().catch((err) => { console.error("runner error:", err.message); process.exit(2); });
