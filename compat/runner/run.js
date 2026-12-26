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

  const redis = new RespClient(process.env.REDIS_URL, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
  let relayRedis = null;
  let relay = null;
  try {
    await redis.connect();
    await redis.call(["SELECT", "0"], 5000);
    let execRelay;
    if (redisOnly) {
      // Baseline mode: use an independent RespClient on DB 1 so execRedis (DB 0)
      // and execRelay (DB 1) never mutate each other's keys, and NEVER send blocked
      // commands (BLPOP 0, BRPOP 0, MULTI, WATCH, QUIT, FLUSHDB/ALL, SELECT).
      relayRedis = new RespClient(process.env.REDIS_URL, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
      await relayRedis.connect();
      await relayRedis.call(["SELECT", "1"], 5000);
      const blockedSet = new Set(
        commands.filter((c) => c.expected === "blocked").map((c) => c.command.toUpperCase())
      );
      execRelay = (args) => {
        const cu = String((args && args[0]) || "").toUpperCase();
        if (blockedSet.has(cu)) {
          return Promise.reject(new Error(`Command '${cu}' skipped on real Redis in --redis-only mode (blocked by policy)`));
        }
        return relayRedis.call(args, 5000);
      };
    } else {
      relay = new RedRelayHttp();
      execRelay = (args) => relay.call(args);
    }

    const report = await runCorpus({
      execRedis: (args) => redis.call(args, 5000),
      execRelay,
      label,
      only,
      onProgress: (ev) => {
        console.log(`[compat] ${ev.command}${ev.vector ? "/" + ev.vector : ""}: ${ev.detail || ev.status}`);
      },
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
    process.exitCode = report.summary.fail ? 1 : 0;
  } finally {
    redis.close();
    if (relayRedis) relayRedis.close();
    if (relay) relay.close();
  }
}

main().catch((err) => { console.error("runner error:", err.message); process.exit(2); });
