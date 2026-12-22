"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { recordNodeMetric, getLatencyStats, resetMetricsForTest, trackClientSocket, listClientConnections, disconnectClientConnection } = require("../src/relay");
const { evaluateAlertConditions } = require("../src/alerts");

test("Latency metrics never record fake 0ms samples on disconnected or backpressure failures", () => {
  resetMetricsForTest("nd_lat_test");
  recordNodeMetric("nd_lat_test", { ok: false, failureKind: "disconnected", opType: "GET" });
  recordNodeMetric("nd_lat_test", { ok: false, failureKind: "disconnected", opType: "SET" });
  recordNodeMetric("nd_lat_test", { ok: false, failureKind: "backpressure", opType: "GET" });

  const s0 = getLatencyStats("nd_lat_test");
  assert.equal(s0.totalRequests, 3);
  assert.equal(s0.disconnectedCount, 2);
  assert.equal(s0.backpressureCount, 1);
  assert.equal(s0.measured, false);
  assert.equal(s0.hub_agent_rtt_ms, null);

  recordNodeMetric("nd_lat_test", { ok: true, opType: "GET", hubProcessingMs: 0.4, hubAgentRttMs: 42.5, redisMs: 0.3, agentMs: 0.9 });
  recordNodeMetric("nd_lat_test", { ok: true, opType: "SET", hubProcessingMs: 0.5, hubAgentRttMs: 55.0, redisMs: 0.5, agentMs: 1.1 });
  recordNodeMetric("nd_lat_test", { ok: false, failureKind: "timeout", opType: "GET", hubProcessingMs: 0.4, hubAgentRttMs: 3500 });

  const s1 = getLatencyStats("nd_lat_test");
  assert.equal(s1.totalRequests, 6);
  assert.equal(s1.successCount, 2);
  assert.equal(s1.timeoutCount, 1);
  assert.equal(s1.sampleCount, 3);
  assert.equal(s1.hub_agent_rtt_ms.p50, 55);
  assert.equal(s1.hub_agent_rtt_ms.max, 3500);
  assert.equal(s1.byOp.GET.count, 2);
  assert.equal(s1.byOp.SET.p50, 55);
});

test("Application connections registry enforces owner isolation & clean disconnect", () => {
  let closed = false;
  const fakeWs = {
    readyState: 1,
    tokenMeta: {
      connId: "conn_abc123", tokenHash: "tokhash_app1", tokenPrefix: "jrt_1234••••", ownerId: "owner_1", nodeId: "nd_app_test",
      name: "ecom_app", role: "readwrite", db: 0, app: "render-store", sdkVersion: "redrelay-sdk/2.2.0", ip: "10.0.0.5",
      connectedAt: new Date().toISOString(), connectedAtMs: Date.now() - 5000, lastActivityAt: new Date().toISOString(),
      reqCount: 40, getCount: 25, setCount: 15, errorCount: 1, recentRtts: [35, 42, 48, 61], inFlight: 0,
      principal: { isAdmin: false, allowedDbs: [0, 1] }
    },
    send() {}, close() { closed = true; }
  };
  trackClientSocket(fakeWs, "tokhash_app1", "nd_app_test");
  assert.equal(listClientConnections("nd_app_test", "owner_1").length, 1);
  assert.equal(listClientConnections("nd_app_test", "other_owner").length, 0);
  assert.equal(disconnectClientConnection("conn_abc123", "other_owner"), false);
  assert.equal(disconnectClientConnection("conn_abc123", "owner_1"), true);
  assert.equal(closed, true);
});

test("Alert evaluator triggers configured latency, error, thermal, battery, memory & persistence alerts", () => {
  const alerts = evaluateAlertConditions({
    telemetry: { cpu: { usagePct: 92 }, memory: { usedPct: 88 }, temperature: { highestReliableC: 47 }, battery: { percentage: 12, charging: false }, storage: { usedPct: 91 } },
    redis: { usedMemoryBytes: 370 * 1024 * 1024, maxMemoryBytes: 384 * 1024 * 1024, usedMemoryHuman: "370M", maxMemoryHuman: "384M", rdbLastBgsaveStatus: "err", aofEnabled: true, aofLastWriteStatus: "ok" },
    latency: { totalRequests: 20, errorRatePct: 10, hub_agent_rtt_ms: { p95: 180 } },
    pendingQueueDepth: 80, reconnectsIn5m: 5,
    alertConfig: { latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85, tempC: 44, batteryLowPct: 15, queueDepth: 64 }
  });
  const codes = new Set(alerts.map((a) => a.code));
  for (const expected of ["HIGH_CPU", "HIGH_MEMORY", "HIGH_TEMP", "LOW_BATTERY", "DISK_FULL", "REDIS_MEM_HIGH", "PERSISTENCE_FAIL", "HIGH_LATENCY", "HIGH_ERROR_RATE", "QUEUE_CONGESTION", "RECONNECT_SPIKE"]) {
    assert.ok(codes.has(expected), "Expected alert code " + expected);
  }
});


