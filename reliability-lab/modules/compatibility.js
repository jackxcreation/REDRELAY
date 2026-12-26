"use strict";

const path = require("path");
const { performance } = require("perf_hooks");
const { REPO_ROOT } = require("../lib/env");
const { EphemeralRedis, LocalGatewayHarness } = require("../lib/harness");
const { assertSafeTargetUrl } = require("../lib/safety");
const { commands } = require(path.join(REPO_ROOT, "compat", "corpus", "commands"));
const { runCorpus } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "engine"));
const { RespClient } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));
const { RedRelayHttp } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "redrelay-http"));
const { checkCommandRangeSafety } = require(path.join(REPO_ROOT, "central-hub", "src", "relay"));

async function runCompatibility(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const cases = [];
  const categories = {};
  for (const c of commands) {
    categories[c.category] = categories[c.category] || { supported: 0, blocked: 0, special: 0 };
    categories[c.category][c.expected]++;
  }

  // 1. Validate corpus integrity (always runs)
  const seen = new Set();
  let dupes = 0;
  for (const c of commands) {
    if (seen.has(c.command)) dupes++;
    seen.add(c.command);
  }
  cases.push({
    id: "corpus_integrity",
    status: dupes === 0 && commands.length > 0 ? "PASS" : "FAIL",
    detail: `${commands.length} commands registered (${Object.keys(categories).length} categories, duplicates=${dupes})`
  });

  // 2. Real Redis differential run (ephemeral local redis-server OR REDIS_URL)
  let ephRedis = null;
  let redisResp = null;
  let relayResp = null;
  let gwHarness = null;
  let relayClient = null;
  let redisUrl = process.env.REDIS_URL || null;
  let matrixReport = null;

  if (!redisUrl && !EphemeralRedis.isAvailable()) {
    cases.push({
      id: "live_redis_differential",
      status: "SKIPPED",
      detail: "redis-server not installed locally and REDIS_URL not set; run inside Render Lab Docker image or set REDIS_URL"
    });
  } else {
    let mode = "local_gateway_proxy";
    try {
      if (!redisUrl) {
        ephRedis = new EphemeralRedis();
        const info = await ephRedis.start();
        redisUrl = info.url;
        emit({ module: "compatibility", message: "Started ephemeral local redis-server on " + redisUrl });
      }

      redisResp = new RespClient(redisUrl, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
      await redisResp.connect();
      await redisResp.call(["SELECT", "0"], 5000);
      if (ephRedis) await redisResp.call(["FLUSHDB"], 5000);

      let execRelay;
      if (process.env.REDRELAY_URI) {
        assertSafeTargetUrl(process.env.REDRELAY_URI, { chaos: false });
        relayClient = new RedRelayHttp(process.env);
        execRelay = (args) => relayClient.call(args);
        mode = "live_redrelay_uri";
      } else {
        // Use an independent RespClient on DB 1 for the relay side so execRedis
        // (DB 0) and execRelay (DB 1) never mutate each other's keys.
        relayResp = new RespClient(redisUrl, { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
        await relayResp.connect();
        await relayResp.call(["SELECT", "1"], 5000);
        if (ephRedis) await relayResp.call(["FLUSHDB"], 5000);

        // Mirror both Central Hub range/blocklist gate AND the edge agent allowlist
        // so QUIT/MULTI/WATCH/FLUSHDB never mutate or close the shared RESP socket.
        const allowedCmds = new Set(
          commands.filter((c) => c.expected === "supported").map((c) => c.command.toUpperCase())
        );
        gwHarness = new LocalGatewayHarness({
          respClient: {
            call: async (args) => {
              const gate = checkCommandRangeSafety(args);
              if (!gate.ok) throw Object.assign(new Error(gate.error), { statusCode: 400 });
              const cu = String((args && args[0]) || "").toUpperCase();
              if (!allowedCmds.has(cu)) {
                throw Object.assign(
                  new Error(`Command '${cu}' is not allowed on edge gateway`),
                  { statusCode: 403 }
                );
              }
              return relayResp.call(args, 5000);
            }
          }
        });
        const gw = await gwHarness.start();
        relayClient = new RedRelayHttp({
          REDRELAY_URL: gw.url,
          REDRELAY_TOKEN: gw.token,
          REDRELAY_DB: "0",
          REDRELAY_TIMEOUT_MS: "8000"
        });
        execRelay = (args) => relayClient.call(args);
      }

      const subset = opts.only || null;
      matrixReport = await runCorpus({
        execRedis: (args) => redisResp.call(args, 5000),
        execRelay,
        label: mode,
        only: subset,
        onProgress: (ev) => {
          emit({
            module: "compatibility",
            message: `${ev.command}${ev.vector ? "/" + ev.vector : ""}: ${ev.detail || ev.status}`
          });
        }
      });

      cases.push({
        id: "live_redis_differential",
        status: matrixReport.summary.fail === 0 ? "PASS" : "FAIL",
        detail: `mode=${mode} pass=${matrixReport.summary.pass} blocked=${matrixReport.summary.blocked} skip=${matrixReport.summary.skip} fail=${matrixReport.summary.fail}`
      });
    } finally {
      if (redisResp) redisResp.close();
      if (relayResp) relayResp.close();
      if (relayClient) relayClient.close();
      if (gwHarness) await gwHarness.stop();
      if (ephRedis) await ephRedis.stopAndClean();
    }
  }

  const failed = cases.some((c) => c.status === "FAIL");
  const passed = cases.some((c) => c.status === "PASS");
  return {
    module: "compatibility",
    status: failed ? "FAIL" : (passed ? "PASS" : "SKIPPED"),
    durationMs: Math.round(performance.now() - t0),
    note: matrixReport ? `Real Redis differential (${matrixReport.label})` : "Corpus validated; live Redis skipped",
    registrySummary: { total: commands.length, categories },
    differential: matrixReport,
    cases
  };
}

module.exports = { runCompatibility };
