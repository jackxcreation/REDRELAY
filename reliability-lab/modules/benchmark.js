"use strict";

const path = require("path");
const { performance } = require("perf_hooks");
const { REPO_ROOT } = require("../lib/env");
const { EphemeralRedis, LocalGatewayHarness } = require("../lib/harness");
const { RespClient } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));
const { RedRelayClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "client"));
const { RedRelayEdgeClient } = require(path.join(REPO_ROOT, "redrelay-sdk", "src", "edge"));

function computeStats(samples) {
  const s = samples.slice().sort((a, b) => a - b);
  if (!s.length) return { p50: 0, p95: 0, p99: 0, mean: 0, max: 0 };
  const pct = (q) => Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] || 0).toFixed(3));
  const mean = Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(3));
  return { p50: pct(0.50), p95: pct(0.95), p99: pct(0.99), mean, max: Number(s[s.length - 1].toFixed(3)) };
}

async function measureWorkload({ name, ops, concurrency, warmup, execOp }) {
  for (let i = 0; i < warmup; i++) { try { await execOp(i); } catch {} }
  const samples = [];
  let errors = 0;
  let nextIdx = 0;
  const tStart = performance.now();

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= ops) break;
      const t0 = performance.now();
      try {
        await execOp(idx);
        samples.push(performance.now() - t0);
      } catch {
        errors++;
      }
    }
  });
  await Promise.all(workers);
  const totalMs = Math.max(1, performance.now() - tStart);
  return {
    name,
    opsRequested: ops,
    succeeded: samples.length,
    errors,
    concurrency,
    totalDurationMs: Number(totalMs.toFixed(2)),
    opsPerSec: Number(((samples.length / totalMs) * 1000).toFixed(1)),
    latencyMs: computeStats(samples),
    memoryRssMb: Number((process.memoryUsage().rss / 1048576).toFixed(1))
  };
}

async function runBenchmarks(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const ops = Math.max(50, Math.min(2000, Number(opts.ops || 250)));
  const concurrency = Math.max(1, Math.min(32, Number(opts.concurrency || 8)));
  const payloadBytes = Math.max(16, Math.min(4096, Number(opts.payloadBytes || 128)));
  const warmup = Math.min(30, Math.floor(ops / 5));
  const payload = "x".repeat(payloadBytes);

  const workloads = [];
  const cases = [];
  let eph = null;
  let resp = null;
  let gw = null;

  try {
    if (EphemeralRedis.isAvailable()) {
      eph = new EphemeralRedis();
      const rInfo = await eph.start();
      resp = new RespClient(rInfo.url);
      await resp.connect();

      const directSet = await measureWorkload({
        name: "direct_redis_SET_" + payloadBytes + "B",
        ops, concurrency: 1, warmup,
        execOp: (i) => resp.call(["SET", "bench:d:" + (i % 50), payload])
      });
      const directGet = await measureWorkload({
        name: "direct_redis_GET_" + payloadBytes + "B",
        ops, concurrency: 1, warmup,
        execOp: (i) => resp.call(["GET", "bench:d:" + (i % 50)])
      });
      workloads.push(directSet, directGet);
      cases.push({ id: "direct_redis_baseline", status: directSet.errors === 0 && directGet.errors === 0 ? "PASS" : "FAIL", detail: `SET=${directSet.opsPerSec} ops/s (p95=${directSet.latencyMs.p95}ms), GET=${directGet.opsPerSec} ops/s (p95=${directGet.latencyMs.p95}ms)` });
    } else {
      cases.push({ id: "direct_redis_baseline", status: "SKIPPED", detail: "redis-server not on PATH; direct Redis baseline runs in Render Lab Docker container" });
    }

    gw = new LocalGatewayHarness({ respClient: resp });
    const gwInfo = await gw.start();

    // RedRelay WS SDK
    const wsClient = new RedRelayClient({ url: gwInfo.url, token: gwInfo.token, db: 0, allowInsecure: true });
    try {
      const tc0 = performance.now();
      await wsClient.cmd(["PING"]);
      const connectSetupMs = Number((performance.now() - tc0).toFixed(2));
      const wsMixed = await measureWorkload({
        name: "redrelay_ws_mixed_" + payloadBytes + "B",
        ops, concurrency, warmup,
        execOp: (i) => i % 2 === 0
          ? wsClient.cmd(["SET", "bench:w:" + (i % 50), payload])
          : wsClient.cmd(["GET", "bench:w:" + (i % 50)])
      });
      wsMixed.connectSetupMs = connectSetupMs;
      workloads.push(wsMixed);
      cases.push({ id: "redrelay_ws_benchmark", status: wsMixed.errors === 0 ? "PASS" : "FAIL", detail: `connect=${connectSetupMs}ms, ${wsMixed.opsPerSec} ops/s (p50=${wsMixed.latencyMs.p50}ms p95=${wsMixed.latencyMs.p95}ms p99=${wsMixed.latencyMs.p99}ms)` });
    } finally {
      wsClient.close();
    }

    // RedRelay Edge HTTP SDK
    const edgeClient = new RedRelayEdgeClient({ url: gwInfo.url, token: gwInfo.token, db: 0, allowInsecure: true });
    const httpMixed = await measureWorkload({
      name: "redrelay_http_mixed_" + payloadBytes + "B",
      ops: Math.min(ops, 150), concurrency: Math.min(concurrency, 4), warmup: 10,
      execOp: (i) => i % 2 === 0
        ? edgeClient.cmd(["SET", "bench:h:" + (i % 50), payload])
        : edgeClient.cmd(["GET", "bench:h:" + (i % 50)])
    });
    workloads.push(httpMixed);
    cases.push({ id: "redrelay_http_benchmark", status: httpMixed.errors === 0 ? "PASS" : "FAIL", detail: `${httpMixed.opsPerSec} ops/s (p50=${httpMixed.latencyMs.p50}ms p95=${httpMixed.latencyMs.p95}ms p99=${httpMixed.latencyMs.p99}ms)` });
  } finally {
    if (gw) await gw.stop();
    if (resp) resp.close();
    if (eph) await eph.stopAndClean();
  }

  emit({ module: "benchmarks", message: "Benchmarks complete (" + workloads.length + " workloads)" });
  return {
    module: "benchmarks",
    status: cases.some((c) => c.status === "FAIL") ? "FAIL" : "PASS",
    durationMs: Math.round(performance.now() - t0),
    note: `ops=${ops} concurrency=${concurrency} payloadBytes=${payloadBytes} (loopback harness)`,
    config: { ops, concurrency, payloadBytes, warmup },
    workloads,
    cases
  };
}

module.exports = { runBenchmarks };
