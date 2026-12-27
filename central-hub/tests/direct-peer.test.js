"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
  createDirectPeerService,
  loadDirectPeerKeysFromEnv,
  validateAcceptUrl,
  verifyDnsTxtOwnership
} = require("../src/direct-peer");
const { sendWsJsonWithTelemetry, hotCache, directPeerService, getLatencyStats, renderPrometheusMetrics } = require("../src/relay");
const { DirectPeerEndpoint, DirectPeerSession } = require("../src/models");

function genEd25519Env(kid = "test-kid-1") {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicKey,
    env: {
      DIRECT_PEER_KEY_ID: kid,
      DIRECT_PEER_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8"),
      DIRECT_PEER_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString("utf8"),
      DIRECT_PEER_ISSUER: "redrelay-hub",
      DIRECT_PEER_AUDIENCE: "redrelay-peer"
    }
  };
}

describe("Central Hub direct-peer service", () => {
  it("cleanly disables Direct Mode when Ed25519 key is missing or invalid", () => {
    const missing = loadDirectPeerKeysFromEnv({});
    assert.equal(missing.enabled, false);
    assert.match(missing.reason, /not configured/i);

    const bad = loadDirectPeerKeysFromEnv({ DIRECT_PEER_PRIVATE_KEY: "not-a-pem" });
    assert.equal(bad.enabled, false);

    // Mismatched public/private keypair must disable cleanly
    const a = crypto.generateKeyPairSync("ed25519");
    const b = crypto.generateKeyPairSync("ed25519");
    const mismatch = loadDirectPeerKeysFromEnv({
      DIRECT_PEER_PRIVATE_KEY: a.privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8"),
      DIRECT_PEER_PUBLIC_KEY: b.publicKey.export({ type: "spki", format: "pem" }).toString("utf8")
    });
    assert.equal(mismatch.enabled, false);
    assert.match(mismatch.reason, /does not match/i);
  });

  it("mints 30s Ed25519 JWT grants and exposes valid JWKS", () => {
    const { env, publicKey } = genEd25519Env("rr-k1");
    const svc = createDirectPeerService({ env, persistToDb: false });
    assert.equal(svc.isEnabled(), true);

    const jwks = svc.getJwks();
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0].kty, "OKP");
    assert.equal(jwks.keys[0].crv, "Ed25519");
    assert.equal(jwks.keys[0].kid, "rr-k1");

    const grant = svc.mintPeerGrantJwt({
      peerSessionId: "dps_abc",
      ownerId: "user_1",
      tokenId: "tok_1",
      logicalNodeId: "nd_logical",
      activeNodeId: "nd_active",
      allowedDbs: [0, 2],
      role: "readonly",
      keyPrefix: "app:",
      rateLimitPerMin: 600,
      fencingEpoch: 3,
      endpointId: "ep_1"
    }, 999); // Should be capped at 30s

    const parts = grant.token.split(".");
    assert.equal(parts.length, 3);
    const ok = crypto.verify(
      null,
      Buffer.from(parts[0] + "." + parts[1], "utf8"),
      publicKey,
      Buffer.from(parts[2], "base64url")
    );
    assert.equal(ok, true);
    assert.equal(grant.claims.exp - grant.claims.iat, 30);
    assert.equal(grant.claims.peerSessionId, "dps_abc");
    assert.deepEqual(grant.claims.allowedDbs, [0, 2]);
    assert.equal(grant.claims.role, "readonly");
    assert.equal(grant.claims.keyPrefix, "app:");
    assert.equal(grant.claims.fencingEpoch, 3);
    assert.ok(grant.claims.jti);
  });

  it("gates DNS TXT verification behind DIRECT_PEER_REQUIRE_DNS_TXT", async () => {
    const { env } = genEd25519Env("rr-dns");
    const pubLookup = async () => [{ address: "34.120.10.20", family: 4 }];

    // Default false: staging *.onrender.com works without TXT
    const stagingSvc = createDirectPeerService({
      env: { ...env, DIRECT_PEER_REQUIRE_DNS_TXT: "false" },
      persistToDb: false,
      lookupFn: pubLookup
    });
    assert.equal(stagingSvc.isDnsTxtRequired(), false);
    const ep = await stagingSvc.registerEndpoint({
      ownerId: "owner_1",
      tokenId: "tok_1",
      directAcceptUrl: "wss://myapp.onrender.com/redrelay-peer"
    });
    assert.equal(ep.status, "verified");
    assert.equal(ep.dnsTxtRequired, false);

    // Production true: fails without matching TXT, succeeds with matching TXT
    let txtMap = new Map();
    const prodSvc = createDirectPeerService({
      env: { ...env, DIRECT_PEER_REQUIRE_DNS_TXT: "true" },
      persistToDb: false,
      lookupFn: pubLookup,
      resolveTxtFn: async (name) => {
        if (!txtMap.has(name)) throw new Error("ENOTFOUND");
        return [[txtMap.get(name)]];
      }
    });
    assert.equal(prodSvc.isDnsTxtRequired(), true);
    let capturedErr = null;
    try {
      await prodSvc.registerEndpoint({
        ownerId: "owner_2",
        tokenId: "tok_2",
        directAcceptUrl: "wss://api.example.org/redrelay-peer"
      });
    } catch (err) {
      capturedErr = err;
    }
    assert.ok(capturedErr);
    assert.equal(capturedErr.code, "DIRECT_DNS_TXT_REQUIRED");
    assert.equal(capturedErr.dnsTxtRecord, "_redrelay-direct.api.example.org");

    txtMap.set(capturedErr.dnsTxtRecord, capturedErr.dnsTxtToken);
    const verifiedEp = await prodSvc.registerEndpoint({
      ownerId: "owner_2",
      tokenId: "tok_2",
      directAcceptUrl: "wss://api.example.org/redrelay-peer"
    });
    assert.equal(verifiedEp.dnsTxtVerified, true);
    assert.equal(verifiedEp.status, "verified");
  });

  it("validates acceptUrl strictly against SSRF destinations", async () => {
    await assert.rejects(
      () => validateAcceptUrl("http://api.example.org/redrelay-peer"),
      /wss:\/\//
    );
    await assert.rejects(
      () => validateAcceptUrl("wss://127.0.0.1/redrelay-peer"),
      /public DNS/
    );
    await assert.rejects(
      () => validateAcceptUrl("wss://api.example.org:8443/redrelay-peer"),
      /443/
    );
    await assert.rejects(
      () => validateAcceptUrl("wss://api.example.org/wrong"),
      /\/redrelay-peer/
    );
    await assert.rejects(
      () => validateAcceptUrl("wss://api.example.org/redrelay-peer", {
        lookupFn: async () => [{ address: "169.254.169.254", family: 4 }]
      }),
      /private\/reserved/
    );
  });

  it("auto-invalidates hot cache on direct peer activation and deactivation", async () => {
    const { env } = genEd25519Env("rr-hc");
    const invalidated = [];
    const svc = createDirectPeerService({
      env,
      persistToDb: false,
      allowNonPublicForTest: true,
      onHotCacheInvalidateDb: (nodeId, db, reason) => {
        invalidated.push({ nodeId, db, reason });
        hotCache.invalidateDb(nodeId, db);
      }
    });

    hotCache.set("nd_hc_test", 1, "k1", "stale_val");
    assert.equal(hotCache.get("nd_hc_test", 1, "k1").hit, true);

    const ep = await svc.registerEndpoint({
      ownerId: "owner_hc",
      tokenId: "tok_hc",
      directAcceptUrl: "wss://app.example.org/redrelay-peer"
    });
    const { session } = await svc.createPeerSession({
      endpoint: ep,
      principal: { ownerId: "owner_hc", tokenId: "tok_hc", allowedDbs: [1], role: "readwrite" },
      logicalNodeId: "nd_hc_test",
      activeNodeId: "nd_hc_test",
      fencingEpoch: 1,
      defaultDb: 1
    });

    assert.equal(svc.isDbDirectActive("nd_hc_test", 1), true);
    assert.equal(svc.isDbDirectActive("nd_hc_test", 0), false);
    assert.equal(hotCache.get("nd_hc_test", 1, "k1").hit, false);
    assert.ok(invalidated.some((e) => e.nodeId === "nd_hc_test" && e.db === 1 && e.reason === "direct_peer_activated"));

    svc.revokeSession(session.peerSessionId, "done");
    assert.equal(svc.isDbDirectActive("nd_hc_test", 1), false);
    assert.ok(invalidated.some((e) => e.nodeId === "nd_hc_test" && e.db === 1 && e.reason === "direct_peer_deactivated"));
  });

  it("enforces client outbound backpressure guard in sendWsJsonWithTelemetry", () => {
    let sent = 0;
    let closedCode = null;
    const meta = { bytesOut: 0 };
    const slowWs = {
      readyState: 1,
      bufferedAmount: 3 * 1024 * 1024, // > 2MB high-water mark
      send() { sent++; },
      close(code) { closedCode = code; }
    };
    const ok = sendWsJsonWithTelemetry(slowWs, meta, { id: "1", ok: true });
    assert.equal(ok, false);
    assert.equal(sent, 0);
    assert.equal(meta.bytesOut, 0);
    assert.equal(meta.backpressureDrops, 1);
    assert.equal(closedCode, null);

    // Extreme overflow (> 8MB) closes the slow client socket
    slowWs.bufferedAmount = 9 * 1024 * 1024;
    assert.equal(sendWsJsonWithTelemetry(slowWs, meta, { id: "2", ok: true }), false);
    assert.equal(closedCode, 1013);
  });

  it("records aggregated direct_peer_stats and exposes them in latency & prometheus telemetry", () => {
    const snap = directPeerService.recordDirectPeerStats("nd_stats_gate6", "owner_6", {
      activePeers: 2,
      maxPeers: 8,
      directOps: 150,
      directReadOps: 100,
      directWriteOps: 50,
      directErrors: 1,
      bytesIn: 4096,
      bytesOut: 8192,
      redisUsedMemoryBytes: 1048576,
      redisMaxMemoryBytes: 4194304,
      redisMemUsedPct: 25,
      cpuUsagePct: 12.5,
      ts: Date.now()
    });
    assert.equal(snap.directOps, 150);
    assert.equal(snap.redisMemUsedPct, 25);

    const lat = getLatencyStats("nd_stats_gate6");
    assert.equal(lat.directPeers.latestStats.directOps, 150);
    assert.equal(lat.directPeers.latestStats.activePeers, 2);

    const prom = renderPrometheusMetrics();
    assert.ok(DirectPeerEndpoint.schema.paths.endpointId);
    assert.ok(DirectPeerSession.schema.paths.jti);
    assert.equal(typeof prom, "string");
  });
});
