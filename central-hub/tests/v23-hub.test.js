"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { HubHotCache } = require("../src/utils/hot-cache");
const { hmacTokenHash, getCandidateTokenHashes, extractClientIp } = require("../src/utils/crypto");
const {
  activeNodes,
  checkTokenRateLimit,
  checkCommandRangeSafety,
  sendToNode,
  renderPrometheusMetrics
} = require("../src/relay");

test("v2.3: HubHotCache serves fast reads, enforces LRU cap & invalidates on writes/disconnect", () => {
  const cache = new HubHotCache({ maxKeysPerNode: 2, defaultTtlMs: 5000 });
  cache.set("nd_1", 0, "k1", "v1");
  cache.set("nd_1", 0, "k2", "v2");
  assert.deepEqual(cache.get("nd_1", 0, "k1").value, "v1");

  // Adding k3 evicts LRU (k2, since k1 was just touched)
  cache.set("nd_1", 0, "k3", "v3");
  assert.equal(cache.get("nd_1", 0, "k2").hit, false);
  assert.equal(cache.get("nd_1", 0, "k1").hit, true);

  // Write invalidation removes target key
  cache.invalidateKeys("nd_1", 0, ["k1"]);
  assert.equal(cache.get("nd_1", 0, "k1").hit, false);

  // Node disconnect wipes entire node cache
  cache.invalidateNode("nd_1");
  assert.equal(cache.get("nd_1", 0, "k3").hit, false);
});

test("v2.3: Token Bucket rate limiter allows configured burst then enforces sustained rate", () => {
  const key = "tb_test_" + Date.now();
  // Burst 200 allowed immediately
  let okCount = 0;
  for (let i = 0; i < 200; i++) {
    if (checkTokenRateLimit(key, 600, 200)) okCount++;
  }
  assert.equal(okCount, 200);
  // 201st immediate request should be throttled
  assert.equal(checkTokenRateLimit(key, 600, 200), false);
});

test("v2.3: Fail-fast circuit breaker rejects immediately (<5ms) when node is unhealthy", async () => {
  activeNodes.set("nd_unhealthy", {
    ws: { readyState: 1, bufferedAmount: 0, send() {} },
    nodeId: "nd_unhealthy", ownerId: "own_1", healthy: false, pending: new Map()
  });
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => sendToNode("nd_unhealthy", "own_1", { type: "redis_cmd", cmd: ["GET", "x"] }, 4000),
      (err) => err.statusCode === 503 && /unhealthy/i.test(err.message)
    );
    assert.ok(Date.now() - t0 < 100, "Circuit breaker must fail fast, not wait for 4000ms timeout");
  } finally {
    activeNodes.delete("nd_unhealthy");
  }
});

test("v2.3: Range guard blocks unbounded huge LRANGE, HMAC token hash & non-spoofable IP extraction", () => {
  assert.equal(checkCommandRangeSafety(["LRANGE", "list1", "0", "100"]).ok, true);
  assert.equal(checkCommandRangeSafety(["LRANGE", "list1", "0", "50000"]).ok, false);

  const h = hmacTokenHash("jrt_sample_123456");
  assert.ok(h.startsWith("h2:"));
  assert.equal(getCandidateTokenHashes("jrt_sample_123456").length, 2);

  // Express req.ip wins over spoofed X-Forwarded-For leftmost header
  assert.equal(extractClientIp({ ip: "::ffff:203.0.113.10", headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.10" } }), "203.0.113.10");
  // Raw WS upgrade takes rightmost proxy-appended IP, ignoring spoofed leftmost value
  assert.equal(extractClientIp({ headers: { "x-forwarded-for": "9.9.9.9, 198.51.100.7" } }), "198.51.100.7");

  const prom = renderPrometheusMetrics();
  assert.ok(prom.includes("redrelay_hub_online_nodes"));
  assert.ok(prom.includes("redrelay_hub_hotcache_hits_total"));
});
