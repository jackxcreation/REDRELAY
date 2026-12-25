#!/usr/bin/env node
/**
 * RedRelay Independent Multi-Client WebSocket Load Test (10 -> 25 -> 50 -> 100 clients)
 *
 * Each simulated user instantiates its OWN RedRelayClient with its OWN scoped API token
 * and maintains an independent persistent WSS connection for the full stage duration.
 *
 * Usage (PowerShell):
 *   $env:REDRELAY_URL = "https://redrelay.onrender.com"
 *   $env:REDRELAY_DB = "31"
 *   $env:REDRELAY_NODE_ID = "<DEDICATED_TEST_NODE_ID>"
 *   $env:REDRELAY_TOKENS_FILE = "$PWD\.loadtest-tokens.json"
 *   node .\scripts\load-test-100-clients.mjs --stages 10,25,50,100 --stage-seconds 60 --final-stage-seconds 300
 *
 * Token file (.loadtest-tokens.json, git-ignored) accepts either:
 *   ["jrt_token_001", "jrt_token_002", ...]
 * or:
 *   { "tokens": [{ "token": "jrt_...", "keyPrefix": "rrload:c001:" }, ...] }
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { RedRelayClient } = require("../redrelay-sdk/src/index.js");

function parseArgs(argv) {
  const out = {
    stages: [10, 25, 50, 100],
    stageSeconds: 60,
    finalStageSeconds: 300,
    opIntervalMs: 5000,
    pingIntervalMs: 15000,
    ttlSec: 60,
    timeoutMs: 8000,
    outFile: ""
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--stages") out.stages = String(next() || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
    else if (a === "--stage-seconds") out.stageSeconds = Math.max(5, Number(next() || 60));
    else if (a === "--final-stage-seconds") out.finalStageSeconds = Math.max(5, Number(next() || 300));
    else if (a === "--op-interval-ms") out.opIntervalMs = Math.max(250, Number(next() || 5000));
    else if (a === "--ping-interval-ms") out.pingIntervalMs = Math.max(1000, Number(next() || 15000));
    else if (a === "--ttl") out.ttlSec = Math.max(10, Number(next() || 60));
    else if (a === "--timeout-ms") out.timeoutMs = Math.max(1000, Number(next() || 8000));
    else if (a === "--out") out.outFile = String(next() || "").trim();
  }
  if (!out.stages.length) throw new Error("--stages must list at least one positive integer");
  return out;
}

function loadTokenEntries(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error("Token file not found: " + filePath + " (create an untracked JSON array of 100 scoped test tokens)");
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.tokens) ? parsed.tokens : []);
  const list = rawList.map((item, idx) => {
    if (typeof item === "string") return { token: item.trim(), keyPrefix: "", idx: idx + 1 };
    if (item && typeof item === "object" && item.token) {
      return {
        token: String(item.token).trim(),
        keyPrefix: String(item.keyPrefix || "").trim(),
        db: item.db !== undefined ? Number(item.db) : undefined,
        nodeId: item.nodeId ? String(item.nodeId).trim() : undefined,
        idx: idx + 1
      };
    }
    return null;
  }).filter((x) => x && x.token);
  const uniqueTokens = new Set(list.map((x) => x.token));
  if (uniqueTokens.size !== list.length) {
    throw new Error("Duplicate tokens detected in " + filePath + "; each client must have its own dedicated token");
  }
  return list;
}

function percentiles(arr) {
  if (!arr.length) return { count: 0, avg: null, p50: null, p95: null, p99: null, max: null };
  const sorted = arr.slice().sort((a, b) => a - b);
  const pick = (q) => Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))].toFixed(2));
  const avg = Number((sorted.reduce((s, v) => s + v, 0) / sorted.length).toFixed(2));
  return { count: sorted.length, avg, p50: pick(0.50), p95: pick(0.95), p99: pick(0.99), max: Number(sorted[sorted.length - 1].toFixed(2)) };
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function probeHubHealth(baseUrl) {
  const t0 = performance.now();
  try {
    const [hRes, rRes] = await Promise.all([
      fetch(baseUrl + "/health", { signal: AbortSignal.timeout(8000) }),
      fetch(baseUrl + "/health/ready", { signal: AbortSignal.timeout(8000) })
    ]);
    const hJson = await hRes.json().catch(() => null);
    const rJson = await rRes.json().catch(() => null);
    return {
      at: new Date().toISOString(),
      ms: Number((performance.now() - t0).toFixed(1)),
      healthStatus: hRes.status,
      healthy: Boolean(hRes.status === 200 && hJson && hJson.ok === true && hJson.status === "healthy"),
      readyStatus: rRes.status,
      ready: Boolean(rRes.status === 200 && rJson && rJson.ok === true && rJson.ready === true),
      uptimeSec: hJson && typeof hJson.uptimeSec === "number" ? hJson.uptimeSec : null,
      onlineNodes: rJson && typeof rJson.onlineNodes === "number" ? rJson.onlineNodes : null
    };
  } catch (err) {
    return {
      at: new Date().toISOString(),
      ms: Number((performance.now() - t0).toFixed(1)),
      healthy: false,
      ready: false,
      error: err.message
    };
  }
}

function classifyError(err, stats) {
  stats.opsErrors++;
  const msg = String((err && err.message) || err || "");
  const code = Number((err && (err.statusCode || err.code)) || 0);
  if (/timeout|timed out|deadline|504/i.test(msg) || code === 504) stats.timeouts++;
  if (code === 429 || /429|rate.?limit|too many|queue full/i.test(msg)) stats.http429++;
  if ((code >= 500 && code < 600) || /\b50[0234]\b/.test(msg)) stats.err5xx++;
}

async function runStage({ stageNum, clientCount, durationSec, baseUrl, db, nodeId, tokens, runId, cfg }) {
  const stats = {
    stage: stageNum,
    targetClients: clientCount,
    durationSec,
    connected: 0,
    connectFailures: 0,
    unexpectedDisconnects: 0,
    reconnects: 0,
    opsAttempted: 0,
    opsSucceeded: 0,
    opsErrors: 0,
    timeouts: 0,
    http429: 0,
    err5xx: 0,
    readbackMismatches: 0,
    latenciesMs: [],
    hubProbes: [],
    restartsDetected: 0
  };

  console.log("\n--- Stage " + stageNum + ": " + clientCount + " independent WSS clients for " + durationSec + "s ---");
  const clients = [];
  const workers = [];
  let stopping = false;

  // Stagger handshakes gently (25ms apart) to avoid thundering-herd handshake storms while keeping all sockets simultaneous
  for (let i = 0; i < clientCount; i++) {
    const entry = tokens[i];
    const cid = "client-" + String(i + 1).padStart(3, "0");
    const client = new RedRelayClient({
      url: baseUrl,
      token: entry.token,
      db: entry.db !== undefined ? entry.db : db,
      nodeId: entry.nodeId || nodeId || undefined,
      app: "lt_" + cid,
      timeoutMs: cfg.timeoutMs,
      autoPipeline: false,
      retryReads: false
    });
    let hadConnected = false;
    client.on("disconnected", () => {
      if (!stopping) stats.unexpectedDisconnects++;
    });
    clients.push({ client, entry, cid, getHadConnected: () => hadConnected, markConnected: () => { hadConnected = true; } });
  }

  // Connect all clients concurrently in batches of 10
  for (let i = 0; i < clients.length; i += 10) {
    const slice = clients.slice(i, i + 10);
    await Promise.all(slice.map(async (w) => {
      try {
        await w.client.connect();
        w.markConnected();
        stats.connected++;
      } catch (err) {
        stats.connectFailures++;
        classifyError(err, stats);
      }
    }));
  }
  console.log("  Connected: " + stats.connected + "/" + clientCount + " (failures=" + stats.connectFailures + ")");

  // Hub readiness / restart probe loop
  let prevUptime = null;
  const probeTimer = setInterval(async () => {
    const p = await probeHubHealth(baseUrl);
    if (prevUptime !== null && p.uptimeSec !== null && p.uptimeSec < prevUptime) stats.restartsDetected++;
    if (p.uptimeSec !== null) prevUptime = p.uptimeSec;
    stats.hubProbes.push(p);
  }, 15000);
  const initialProbe = await probeHubHealth(baseUrl);
  prevUptime = initialProbe.uptimeSec;
  stats.hubProbes.push(initialProbe);

  const stageStartMs = performance.now();
  const stageEndMs = stageStartMs + durationSec * 1000;

  // Launch per-client independent workload loops
  for (let i = 0; i < clients.length; i++) {
    const { client, entry, cid, getHadConnected } = clients[i];
    if (!getHadConnected()) continue;

    workers.push((async () => {
      let seq = 0;
      let lastPingMs = 0;
      const basePrefix = entry.keyPrefix
        ? (entry.keyPrefix.endsWith(":") ? entry.keyPrefix : entry.keyPrefix + ":")
        : ("rrload:" + runId + ":" + cid + ":");

      // Jitter start across the first opIntervalMs so traffic is evenly distributed
      await sleep(Math.floor((i / Math.max(1, clientCount)) * cfg.opIntervalMs));

      while (!stopping && performance.now() < stageEndMs) {
        const cycleStart = performance.now();
        seq++;
        const key = basePrefix + "k" + seq;
        const expectedVal = runId + ":" + cid + ":" + seq;

        if (!client.connected) {
          try {
            await client.connect();
            stats.reconnects++;
          } catch (err) {
            classifyError(err, stats);
            await sleep(1000);
            continue;
          }
        }

        // 1. SET with short TTL
        try {
          stats.opsAttempted++;
          const t0 = performance.now();
          await client.set(key, expectedVal, cfg.ttlSec);
          stats.latenciesMs.push(performance.now() - t0);
          stats.opsSucceeded++;
        } catch (err) {
          classifyError(err, stats);
        }

        // 2. GET & exact readback verification
        try {
          stats.opsAttempted++;
          const t0 = performance.now();
          const got = await client.get(key);
          stats.latenciesMs.push(performance.now() - t0);
          if (got !== expectedVal) {
            stats.readbackMismatches++;
            stats.opsErrors++;
          } else {
            stats.opsSucceeded++;
          }
        } catch (err) {
          classifyError(err, stats);
        }

        // 3. DEL cleanup
        try {
          stats.opsAttempted++;
          const t0 = performance.now();
          await client.del(key);
          stats.latenciesMs.push(performance.now() - t0);
          stats.opsSucceeded++;
        } catch (err) {
          classifyError(err, stats);
        }

        // 4. PING every pingIntervalMs
        const now = performance.now();
        if (now - lastPingMs >= cfg.pingIntervalMs) {
          lastPingMs = now;
          try {
            stats.opsAttempted++;
            const t0 = performance.now();
            const pong = await client.ping();
            stats.latenciesMs.push(performance.now() - t0);
            if (pong !== "PONG") {
              stats.readbackMismatches++;
              stats.opsErrors++;
            } else {
              stats.opsSucceeded++;
            }
          } catch (err) {
            classifyError(err, stats);
          }
        }

        const elapsed = performance.now() - cycleStart;
        const waitMs = Math.max(50, cfg.opIntervalMs - elapsed);
        if (performance.now() + waitMs < stageEndMs) await sleep(waitMs);
        else break;
      }
    })());
  }

  await Promise.all(workers);
  stopping = true;
  clearInterval(probeTimer);
  const actualSec = Math.max(0.1, (performance.now() - stageStartMs) / 1000);

  for (const w of clients) {
    try { w.client.close(); } catch {}
  }

  const lat = percentiles(stats.latenciesMs);
  const summary = {
    stage: stats.stage,
    targetClients: stats.targetClients,
    durationSec: Number(actualSec.toFixed(1)),
    connected: stats.connected,
    connectFailures: stats.connectFailures,
    unexpectedDisconnects: stats.unexpectedDisconnects,
    reconnects: stats.reconnects,
    opsAttempted: stats.opsAttempted,
    opsSucceeded: stats.opsSucceeded,
    opsErrors: stats.opsErrors,
    throughputOpsSec: Number((stats.opsSucceeded / actualSec).toFixed(2)),
    latencyMs: lat,
    timeouts: stats.timeouts,
    http429: stats.http429,
    err5xx: stats.err5xx,
    readbackMismatches: stats.readbackMismatches,
    restartsDetected: stats.restartsDetected,
    hubReadinessDrops: stats.hubProbes.filter((p) => !p.ready).length
  };

  console.log(
    "  Result: ops=" + summary.opsSucceeded + "/" + summary.opsAttempted +
    " (" + summary.throughputOpsSec + " ops/s) | p50=" + lat.p50 + "ms p95=" + lat.p95 + "ms p99=" + lat.p99 + "ms" +
    " | err=" + summary.opsErrors + " (timeout=" + summary.timeouts + ", 429=" + summary.http429 + ", 5xx=" + summary.err5xx + ", mismatch=" + summary.readbackMismatches + ")" +
    " | disc=" + summary.unexpectedDisconnects + " reconn=" + summary.reconnects + " hubRestarts=" + summary.restartsDetected
  );
  return summary;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  const baseUrl = String(process.env.REDRELAY_URL || "https://redrelay.onrender.com").replace(/\/+$/, "");
  const db = Number(process.env.REDRELAY_DB !== undefined ? process.env.REDRELAY_DB : 31);
  const nodeId = String(process.env.REDRELAY_NODE_ID || "").trim();
  const tokensFile = path.resolve(process.env.REDRELAY_TOKENS_FILE || ".loadtest-tokens.json");

  if (!Number.isInteger(db) || db < 0 || db > 31) throw new Error("REDRELAY_DB must be integer 0..31");
  const maxClients = Math.max(...cfg.stages);
  const tokens = loadTokenEntries(tokensFile);
  if (tokens.length < maxClients) {
    throw new Error("Need at least " + maxClients + " distinct tokens in " + tokensFile + ", found " + tokens.length);
  }

  const runId = "r" + Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
  console.log("=== RedRelay Independent Multi-Client Load Test ===");
  console.log("Target:", baseUrl, "| DB:", db, "| Node:", nodeId || "(token default)", "| RunId:", runId);
  console.log("Stages:", cfg.stages.join(", "), "| Tokens loaded:", tokens.length);

  const stageResults = [];
  for (let idx = 0; idx < cfg.stages.length; idx++) {
    const isFinal = idx === cfg.stages.length - 1;
    const dur = isFinal ? cfg.finalStageSeconds : cfg.stageSeconds;
    const res = await runStage({
      stageNum: idx + 1,
      clientCount: cfg.stages[idx],
      durationSec: dur,
      baseUrl,
      db,
      nodeId,
      tokens,
      runId,
      cfg
    });
    stageResults.push(res);
  }

  const totalMismatches = stageResults.reduce((s, r) => s + r.readbackMismatches, 0);
  const totalConnectFails = stageResults.reduce((s, r) => s + r.connectFailures, 0);
  const totalRestarts = stageResults.reduce((s, r) => s + r.restartsDetected, 0);
  const totalReadinessDrops = stageResults.reduce((s, r) => s + r.hubReadinessDrops, 0);
  const passed = totalMismatches === 0 && totalConnectFails === 0 && totalRestarts === 0 && totalReadinessDrops === 0;

  const report = {
    runId,
    completedAt: new Date().toISOString(),
    target: { baseUrl, db, nodeId: nodeId || null },
    passed,
    stages: stageResults
  };

  const reportPath = cfg.outFile || ("loadtest-report-" + runId + ".json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log("\n=== LOAD TEST " + (passed ? "PASSED" : "FAILED") + " | Report saved to " + reportPath + " ===");
  process.exit(passed ? 0 : 1);
}

main().catch((err) => {
  console.error("[FATAL]", err && err.message ? err.message : err);
  process.exit(1);
});
