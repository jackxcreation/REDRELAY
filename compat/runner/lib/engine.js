"use strict";
/**
 * Differential engine shared by the HTTP runner and the SDK suites.
 * execRedis(args) / execRelay(args) must resolve with the reply value
 * or throw an Error with the server message.
 */
const { commands } = require("../../corpus/commands");
const { compare } = require("./normalize");

function fill(args, prefix) {
  return args.map((a) => String(a).split("{k}").join(prefix));
}

async function attempt(fn, args) {
  try { return { ok: true, value: await fn(args) }; }
  catch (error) { return { ok: false, error }; }
}

async function runCorpus({ execRedis, execRelay, label, only, onProgress }) {
  const runId = Date.now().toString(36);
  const results = [];
  const entries = only
    ? commands.filter((c) => only.includes(c.command))
    : commands;
  for (const entry of entries) {
    const prefix = "compat:" + runId + ":" + entry.command.toLowerCase() + ":";
    const vectors = [];
    if (entry.expected === "special") {
      for (const vector of entry.vectors) {
        vectors.push({ name: vector.name, status: "skip",
          detail: "transport-specific; covered by SDK suites" });
      }
    } else if (entry.expected === "blocked") {
      // Never send blocked commands (BLPOP 0, BRPOP 0, MULTI, QUIT, FLUSHALL, etc.)
      // to real Redis — compare() only verifies that the relay gate rejects them.
      for (const vector of entry.vectors) {
        const args = fill(vector.args, prefix);
        const redis = { ok: false, error: new Error("skipped on real redis (expected blocked)") };
        const relay = await attempt(execRelay, args);
        const verdict = compare(entry, vector, redis, relay);
        if (verdict.status === "fail" && typeof onProgress === "function") {
          onProgress({ command: entry.command, vector: vector.name, status: verdict.status, detail: verdict.detail });
        }
        vectors.push({ name: vector.name, status: verdict.status, detail: verdict.detail });
      }
    } else {
      for (const setupArgs of entry.setup) {
        const sArgs = fill(setupArgs, prefix);
        const sr = await attempt(execRedis, sArgs);
        if (!sr.ok && typeof onProgress === "function") {
          onProgress({ command: entry.command, phase: "setup_redis", detail: sr.error.message });
        }
        await attempt(execRelay, sArgs);
      }
      for (const vector of entry.vectors) {
        const args = fill(vector.args, prefix);
        const redis = await attempt(execRedis, args);
        const relay = await attempt(execRelay, args);
        const verdict = compare(entry, vector, redis, relay);
        if (verdict.status === "fail" && typeof onProgress === "function") {
          onProgress({ command: entry.command, vector: vector.name, status: verdict.status, detail: verdict.detail });
        }
        vectors.push({ name: vector.name, status: verdict.status, detail: verdict.detail });
      }
    }
    const status = vectors.some((x) => x.status === "fail") ? "fail"
      : vectors.every((x) => x.status === "skip") ? "skip"
      : entry.expected === "blocked" ? "blocked" : "pass";
    results.push({ command: entry.command, category: entry.category,
      expected: entry.expected, status, vectors });
  }
  const summary = { pass: 0, fail: 0, blocked: 0, skip: 0 };
  for (const r of results) summary[r.status]++;
  return {
    lab: "redrelay-compat", label: label || "differential",
    generatedAt: new Date().toISOString(), summary, results,
  };
}

function printSummary(report) {
  const s = report.summary;
  console.log("[" + report.label + "] pass=" + s.pass + " fail=" + s.fail
    + " blocked=" + s.blocked + " skip=" + s.skip);
  for (const r of report.results) {
    if (r.status !== "fail") continue;
    for (const vec of r.vectors) {
      if (vec.status === "fail") {
        console.log("  FAIL " + r.command + " / " + vec.name + " — " + vec.detail);
      }
    }
  }
}

module.exports = { runCorpus, printSummary };
