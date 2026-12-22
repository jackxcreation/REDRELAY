#!/usr/bin/env node
"use strict";

const os = require("os");
const crypto = require("crypto");
const { performance } = require("perf_hooks");
const { RedRelayClient } = require("./src/client");

const URL = process.env.REDRELAY_URL || "https://redrelay.onrender.com";
const TOKEN = process.env.REDRELAY_TOKEN;
const DB = Number(process.env.REDRELAY_DB || 0);
const FULL_MODE = process.argv.includes("--full");
const RUN_ID = "rr_bench_" + crypto.randomBytes(4).toString("hex");
const createdKeys = new Set();

if (!TOKEN) { console.error("Usage: REDRELAY_TOKEN=<token> [REDRELAY_URL=https://redrelay.onrender.com] node benchmark.js [--full]"); process.exit(1); }

const C = FULL_MODE
  ? { warmup: 50, seq: 300, payload10k: 100, pipe: 150, multi: 100, c5: 100, c10: 150, c25: 200, c50: 250 }
  : { warmup: 10, seq: 40, payload10k: 20, pipe: 25, multi: 20, c5: 30, c10: 40, c25: 50, c50: 50 };

function bKey(s) { const k = RUN_ID + ":" + s; createdKeys.add(k); return k; }

function summarize(name, st) {
  const vals = st.latencies.slice().sort((a, b) => a - b);
  const pct = (q) => vals.length ? Number((vals[Math.min(vals.length - 1, Math.floor(vals.length * q))] || 0).toFixed(2)) : null;
  const max = vals.length ? vals[vals.length - 1] : null;
  const opsSec = st.wallMs > 0 ? Math.round(st.ok / (st.wallMs / 1000)) : 0;
  const qAvg = st.queueWaits.length ? Number((st.queueWaits.reduce((a, b) => a + b, 0) / st.queueWaits.length).toFixed(2)) : 0;
  console.log("  " + name.padEnd(26) + " | P50:" + String((pct(0.50) ?? "-") + "ms").padStart(8) + " | P95:" + String((pct(0.95) ?? "-") + "ms").padStart(8) + " | P99:" + String((pct(0.99) ?? "-") + "ms").padStart(8) + " | Max:" + String((max ?? "-") + "ms").padStart(8) + " | " + String(opsSec + " op/s").padStart(9) + " | OK:" + st.ok + " Fail:" + st.err + " TO:" + st.timeouts + " Q:" + qAvg + "ms");
}

async function runScenario(label, count, concurrency, fn) {
  const st = { latencies: [], queueWaits: [], ok: 0, err: 0, timeouts: 0, wallMs: 0 };
  const tWall0 = performance.now(); let idx = 0;
  const worker = async () => {
    while (idx < count) {
      const i = idx++, t0 = performance.now();
      try {
        const res = await fn(i); st.ok++;
        st.latencies.push(Number((performance.now() - t0).toFixed(2)));
        if (res && res.timings && typeof res.timings.agent_queue_wait_ms === "number") st.queueWaits.push(res.timings.agent_queue_wait_ms);
      } catch (e) {
        st.err++;
        if (e && (e.statusCode === 504 || /timed out/i.test(e.message))) { st.timeouts++; st.latencies.push(Number((performance.now() - t0).toFixed(2))); }
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  st.wallMs = performance.now() - tWall0;
  summarize(label, st);
}

async function main() {
  console.log("\n=== REDRELAY v3.0.0 — REAL REMOTE E2E BENCHMARK (" + (FULL_MODE ? "FULL" : "QUICK") + ") ===");
  console.log("  Machine: " + os.hostname() + " (" + os.platform() + "/" + os.arch() + ", Node " + process.version + ") | Hub: " + URL + " (DB " + DB + ")");
  console.log("  Region: " + (process.env.RENDER_REGION || "not-set") + " | Phone Net: " + (process.env.PHONE_NETWORK || "not-set") + " | Model: " + (process.env.PHONE_MODEL || "not-set") + "\n");

  const client = new RedRelayClient({ url: URL, token: TOKEN, db: DB, app: "e2e-bench", timeoutMs: 5000 });
  await client.connect();
  for (let i = 0; i < C.warmup; i++) await client.ping();
  const p100 = "a".repeat(100), p1k = "b".repeat(1024), p10k = "c".repeat(10 * 1024);

  try {
    await runScenario("PING (1-conc)", C.seq, 1, () => client.cmd(["PING"]));
    await runScenario("SET 100B", C.seq, 1, (i) => client.cmd(["SET", bKey("s100:" + (i % 20)), p100, "EX", "120"]));
    await runScenario("GET 100B", C.seq, 1, (i) => client.cmd(["GET", bKey("s100:" + (i % 20))]));
    await runScenario("SET 1KB", C.seq, 1, (i) => client.cmd(["SET", bKey("s1k:" + (i % 20)), p1k, "EX", "120"]));
    await runScenario("GET 1KB", C.seq, 1, (i) => client.cmd(["GET", bKey("s1k:" + (i % 20))]));
    await runScenario("GET+SET 1KB", C.seq, 1, async (i) => { const k = bKey("gs:" + (i % 10)); await client.cmd(["SET", k, p1k, "EX", "120"]); return client.cmd(["GET", k]); });
    await runScenario("SET 10KB", C.payload10k, 1, (i) => client.cmd(["SET", bKey("s10k:" + (i % 10)), p10k, "EX", "120"]));
    await runScenario("GET 10KB", C.payload10k, 1, (i) => client.cmd(["GET", bKey("s10k:" + (i % 10))]));
    await runScenario("MSET 5 keys", C.pipe, 1, (i) => client.cmd(["MSET", bKey("m1"), "v" + i, bKey("m2"), "v" + i, bKey("m3"), "v" + i, bKey("m4"), "v" + i, bKey("m5"), "v" + i]));
    await runScenario("MGET 5 keys", C.pipe, 1, () => client.cmd(["MGET", bKey("m1"), bKey("m2"), bKey("m3"), bKey("m4"), bKey("m5")]));
    await runScenario("DEL key", C.pipe, 1, (i) => client.cmd(["DEL", bKey("del:" + i)]));
    await runScenario("Pipeline 10 cmds", C.pipe, 1, (i) => client.pipeline([["SET", bKey("p:" + (i % 10)), "v", "EX", "60"], ["GET", bKey("p:" + (i % 10))], ["PING"], ["PING"], ["PING"], ["PING"], ["PING"], ["PING"], ["PING"], ["PING"]]));
    await runScenario("MULTI/EXEC (3 cmds)", C.multi, 1, (i) => client.multi([["SET", bKey("tx:" + (i % 5)), "v" + i, "EX", "60"], ["INCR", bKey("txcnt")], ["GET", bKey("txcnt")]]));
    await runScenario("GET 1KB (5-conc)", C.c5, 5, (i) => client.cmd(["GET", bKey("s1k:" + (i % 20))]));
    await runScenario("GET 1KB (10-conc)", C.c10, 10, (i) => client.cmd(["GET", bKey("s1k:" + (i % 20))]));
    await runScenario("GET 1KB (25-conc)", C.c25, 25, (i) => client.cmd(["GET", bKey("s1k:" + (i % 20))]));
    await runScenario("GET 1KB (50-conc)", C.c50, 50, (i) => client.cmd(["GET", bKey("s1k:" + (i % 20))]));
    console.log("\n  SDK Multi-Stage Breakdown:", JSON.stringify(client.getLatencyMetrics(), null, 2));
  } finally {
    const keys = Array.from(createdKeys);
    for (let off = 0; off < keys.length; off += 50) await client.del(...keys.slice(off, off + 50)).catch(() => {});
    client.close();
  }
}
main().catch((e) => { console.error(e.message); process.exit(1); });


