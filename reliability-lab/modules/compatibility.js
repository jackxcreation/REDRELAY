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
  let redisUrl = process.env.REDIS_URL || null;
  if (!redisUrl && EphemeralRedis.isAvailable()) {
    ephRedis = new EphemeralRedis();
    const info = await ephRedis.start();
    redisUrl = info.url;
    emit({ module: "compatibility", message: "Started ephemeral local redis-server on " + redisUrl });
  }

  let matrixReport = null;
  if (!redisUrl) {
    cases.push({
      id: "live_redis_differential",
      status: "SKIPPED",
      detail: "redis-server not installed locally and REDIS_URL not set; run inside Render Lab Docker image or set REDIS_URL"
    });
  } else {
    const resp = new RespClient(redisUrl);
    await resp.connect();
    let gwHarness = null;
    let relayClient = null;
    let mode = "local_gateway_proxy";

    try {
      let execRelay;
      if (process.env.REDRELAY_URI) {
        assertSafeTargetUrl(process.env.REDRELAY_URI, { chaos: false });
        relayClient = new RedRelayHttp(process.env);
        execRelay = (args) => relayClient.call(args);
        mode = "live_redrelay_uri";
      } else {
        // Real Redis behind real Central Hub range/blocklist gate over HTTP JSON
        gwHarness = new LocalGatewayHarness({
          respClient: {
            call: async (args) => {
              const gate = checkCommandRangeSafety(args);
              if (!gate.ok) throw Object.assign(new Error(gate.error), { statusCode: 400 });
              return resp.call(args);
            }
          }
        });
        const gw = await gwHarness.start();
        relayClient = new RedRelayHttp({ REDRELAY_URL: gw.url, REDRELAY_TOKEN: gw.token, REDRELAY_DB: "0" });
        execRelay = (args) => relayClient.call(args);
      }

      const subset = opts.only || null;
      matrixReport = await runCorpus({
        execRedis: (args) => resp.call(args),
        execRelay,
        label: mode,
        only: subset
      });

      cases.push({
        id: "live_redis_differential",
        status: matrixReport.summary.fail === 0 ? "PASS" : "FAIL",
        detail: `mode=${mode} pass=${matrixReport.summary.pass} blocked=${matrixReport.summary.blocked} skip=${matrixReport.summary.skip} fail=${matrixReport.summary.fail}`
      });
    } finally {
      resp.close();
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
