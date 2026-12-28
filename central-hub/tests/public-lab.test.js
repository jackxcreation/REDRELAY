"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const express = require("express");

const { createPublicLabTelemetryService } = require("../src/public-lab-telemetry");
const { createRelayRegistry } = require("../src/relay-registry");

const PUB_DIR = path.join(__dirname, "..", "public");

test("Public /lab HTML, CSS, and JS enforce strict CSP and include Mission Control assets", () => {
  const html = fs.readFileSync(path.join(PUB_DIR, "lab.html"), "utf8");
  const labJs = fs.readFileSync(path.join(PUB_DIR, "redrelay-lab.js"), "utf8");
  const liveJs = fs.readFileSync(path.join(PUB_DIR, "lab-live.js"), "utf8");
  const liveCss = fs.readFileSync(path.join(PUB_DIR, "lab-live.css"), "utf8");

  assert.ok(html.includes('src="/redrelay-lab.js"'));
  assert.ok(html.includes('href="/redrelay-lab.css"'));
  assert.ok(labJs.includes('/lab-live.js'));
  assert.ok(html.includes('href="/lab-live.css"'));

  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html), "Inline script forbidden by CSP");
  assert.ok(!/\son[a-z]+\s*=/i.test(html), "Inline event handler forbidden by CSP");
  assert.ok(!/eval\s*\(|new\s+Function/i.test(liveJs), "Unsafe eval forbidden by CSP");
  assert.ok(!/https?:\/\/(cdn\.|unpkg\.|cdnjs\.|fonts\.googleapis)/i.test(html + liveJs + liveCss), "External CDNs forbidden");
  assert.match(liveJs, /EventSource\(["']\/api\/public\/lab\/stream["']\)/);
  assert.match(liveJs, /\/api\/public\/lab\/snapshot/);
});

test("Zero-Leak Public Telemetry snapshot, strict PII scrubbing, and SSE per-IP cap", async () => {
  const SENSITIVE_VALUES = [
    "secret_owner@example.com",
    "alice_secret_user",
    "usr_99887766",
    "nd_secret_node_99",
    "192.168.88.77",
    "10.99.88.1",
    "mongodb+srv://admin:supersecret@cluster0.example.net/prod",
    "eyJhbGciOiJFZERTQSJ9.secretpayload.sig",
    "rr_tok_deadbeef123456",
    "ADMIN_VAULT_TOP_SECRET_999",
    "dev_serial_pixel_001"
  ];

  // Mock relay registry with sensitive owner/relay metadata inside internal state
  const registry = createRelayRegistry({ persistToDb: false });
  registry.registerRelay({
    relayId: "relay_nd_secret_node_99",
    name: "alice_secret_user-relay",
    type: "community",
    approved: true,
    state: "ACTIVE",
    ownerId: "usr_99887766",
    deviceId: "dev_serial_pixel_001",
    region: "eu-central",
    regionCode: "eu-central",
    continent: "EU",
    country: "DE",
    endpoints: { wss: "wss://192.168.88.77:8443/relay" },
    capacity: 25
  });
  registry.handleHeartbeat("relay_nd_secret_node_99", { rttAvgMs: 22.4, trustScore: 99, activeTunnels: 4 });

  // Seed mock hub telemetry with sensitive values NOT returned in allowlist
  const fakeMongoose = {
    connection: {
      readyState: 1,
      db: { admin: () => ({ ping: async () => ({ ok: 1 }) }) }
    }
  };
  const fakeModel = (n) => ({ countDocuments: async () => n });

  const telemetry = createPublicLabTelemetryService({
    mongoose: fakeMongoose,
    User: fakeModel(42),
    Node: fakeModel(17),
    ExternalBackupTarget: fakeModel(9),
    getPublicHubTelemetry: () => ({
      onlineNodesCount: 3,
      healthyNodesCount: 3,
      activeWsClients: 6,
      activeDirectPeers: 2,
      onlineUsersCount: 5,
      platforms: { androidApk: 2, cli: 1, termux: 0, docker: 0, cloud: 0 },
      totalOps: 1540,
      okOps: 1538,
      errorOps: 2,
      rateLimit429: 1,
      bytesIn: 128000,
      bytesOut: 256000,
      avgPayloadBytes: 312,
      payloadBuckets: { b256: 400, b1k: 220, b4k: 45, b16kPlus: 4 },
      latency: { count: 50, avg: 8.4, p50: 6.1, p95: 19.2, p99: 28.5, max: 35.0 },
      wsControlFrames: 980,
      rrm1Frames: 1200,
      hotCacheHits: 310
    }),
    getRelayTelemetryStats: () => registry.getPublicTelemetryStats(),
    getFederationStatus: () => ({
      mode: "federated",
      federationEnabled: true,
      unlockedRegionsCount: 3,
      unlockedRelaysCount: 5,
      contributedTunnels: 4,
      hubId: "ADMIN_VAULT_TOP_SECRET_999" // must never appear!
    }),
    getLabBridgeState: () => ({
      configured: true,
      wsConnected: true,
      transport: "wss",
      running: false,
      baseUrl: "https://internal-secret-10.99.88.1.example.com",
      lastStatus: {
        latestRun: {
          status: "PASS",
          totals: { passed: 72, failed: 0, skipped: 0 },
          durationMs: 4120,
          completedAt: "2026-12-29T00:00:00.000Z",
          modules: {
            compatibility: { counts: { pass: 20, fail: 0, skipped: 0 }, durationMs: 800 },
            chaos: { counts: { pass: 12, fail: 0, skipped: 0 }, durationMs: 1100 }
          }
        }
      }
    }),
    extractClientIp: (req) => String(req.headers["x-test-ip"] || "10.0.0.55")
  });

  const app = express();
  app.get("/lab", (_req, res) => res.sendFile(path.join(PUB_DIR, "lab.html")));
  telemetry.attachRoutes(app);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. /lab page serves 200 OK
    const labRes = await fetch(`${baseUrl}/lab`);
    assert.equal(labRes.status, 200);
    const labBody = await labRes.text();
    assert.ok(labBody.includes("Mission Control"));

    // Record simulated HTTP traffic across subsystems
    telemetry.recordHttpRequest("/api/mesh/route", 200, 14.5, 512, 1024);
    telemetry.recordHttpRequest("/api/federation/peers", 200, 18.2, 128, 768);
    telemetry.recordHttpRequest("/api/backups/run", 200, 42.0, 256, 512);
    telemetry.recordHttpRequest("/api/auth/login", 200, 11.1, 256, 256);

    // 2. /api/public/lab/snapshot returns full sanitized schema + Cache-Control header
    const snapRes = await fetch(`${baseUrl}/api/public/lab/snapshot`);
    assert.equal(snapRes.status, 200);
    assert.match(snapRes.headers.get("cache-control") || "", /public,\s*max-age=2/);
    const snapText = await snapRes.text();
    const snap = JSON.parse(snapText);

    assert.equal(snap.ok, true);
    assert.equal(snap.version, "3.4.0");
    assert.ok(snap.health && snap.health.score >= 85 && snap.health.score <= 100);
    assert.equal(snap.health.status, "Operational");
    assert.equal(snap.activeUsers.online, 5);
    assert.equal(snap.activeUsers.totalRegistered, 42);
    assert.equal(snap.connections.platforms.androidApk, 2);
    assert.equal(snap.meshTiers.length, 4);
    assert.deepEqual(snap.meshTiers.map((t) => t.key), ["TIER1_LAN", "TIER2_WEBRTC_P2P", "TIER3_REGIONAL_RELAY", "TIER4_HUB_WSS"]);
    assert.equal(snap.apiHealth.length, 6);
    assert.ok(snap.apiHealth.every((a) => Array.isArray(a.sparkline) && a.sparkline.length === 30));
    assert.ok(Array.isArray(snap.tests.probes) && snap.tests.probes.some((p) => p.id === "probe_rrm1_crypto" && p.status === "PASS"));
    assert.ok(Array.isArray(snap.tests.suites) && snap.tests.suites.length >= 6);
    assert.equal(snap.servers.relayClusters.length, 1);
    assert.equal(snap.servers.relayClusters[0].regionCode, "eu-central");
    assert.equal(snap.servers.relayClusters[0].relayId, undefined);
    assert.equal(snap.servers.relayClusters[0].name, undefined);

    // Zero-leak assertion on snapshot body
    for (const secret of SENSITIVE_VALUES) {
      assert.equal(snapText.includes(secret), false, `Snapshot leaked sensitive string: ${secret}`);
    }

    // 3. SSE /api/public/lab/stream emits valid events + zero leak + per-IP cap = 3
    const openStream = () => new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/public/lab/stream`, { headers: { "x-test-ip": "203.0.113.9" } }, (res) => {
        resolve({ req, res });
      });
      req.on("error", reject);
    });

    const c1 = await openStream();
    assert.equal(c1.res.statusCode, 200);
    assert.match(c1.res.headers["content-type"] || "", /text\/event-stream/);

    const firstChunk = await new Promise((resolve) => {
      let buf = "";
      c1.res.on("data", (d) => {
        buf += d.toString("utf8");
        if (buf.includes("\n\n")) resolve(buf);
      });
    });
    assert.ok(firstChunk.includes("event: telemetry\n"));
    assert.ok(firstChunk.includes("data: {"));
    for (const secret of SENSITIVE_VALUES) {
      assert.equal(firstChunk.includes(secret), false, `SSE leaked sensitive string: ${secret}`);
    }

    const c2 = await openStream();
    const c3 = await openStream();
    assert.equal(c2.res.statusCode, 200);
    assert.equal(c3.res.statusCode, 200);

    // 4th concurrent SSE stream from same IP MUST be rejected with 429
    const c4 = await openStream();
    assert.equal(c4.res.statusCode, 429);
    c4.res.resume();

    c1.req.destroy();
    c2.req.destroy();
    c3.req.destroy();
    await new Promise((r) => setTimeout(r, 40));

    // After disconnect cleanup, new stream succeeds again
    const c5 = await openStream();
    assert.equal(c5.res.statusCode, 200);
    c5.req.destroy();
  } finally {
    telemetry.stop();
    await new Promise((resolve) => server.close(resolve));
  }
});
