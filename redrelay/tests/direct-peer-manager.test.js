"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  DirectPeerManager,
  validateDirectAcceptUrl,
  isPrivateOrReservedIp
} = require("../src/direct-peer-manager");
const {
  validatePeerCommand,
  validatePeerPipeline,
  createPeerRateLimiter
} = require("../src/security");

describe("DirectPeerManager SSRF protection (Gate 3)", () => {
  const blockedIps = [
    "127.0.0.1", "127.255.0.1", "0.0.0.0",
    "10.0.0.1", "172.16.0.1", "172.31.255.254",
    "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "100.127.255.254",
    "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "192.0.2.1", "198.51.100.1", "203.0.113.1",
    "::1", "::", "fc00::1", "fd12:3456::1",
    "fe80::1", "ff02::1", "2001:db8::1",
    "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1", "64:ff9b::127.0.0.1",
    "2002:7f00:0001::", "2002:c0a8:0101::"
  ];

  it("blocks every private, loopback, link-local, CGNAT, multicast, and reserved IPv4/IPv6 address", () => {
    for (const ip of blockedIps) {
      assert.equal(isPrivateOrReservedIp(ip), true, "Expected blocked IP: " + ip);
    }
    assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
    assert.equal(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946"), false);
  });

  it("rejects non-wss schemes, non-443 ports, wrong paths, queries, creds, literal IPs, and private DNS answers", async () => {
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    await assert.rejects(() => validateDirectAcceptUrl("ws://app.example.org/redrelay-peer", publicLookup), /wss:\/\//);
    await assert.rejects(() => validateDirectAcceptUrl("https://app.example.org/redrelay-peer", publicLookup), /wss:\/\//);
    await assert.rejects(() => validateDirectAcceptUrl("wss://app.example.org:8443/redrelay-peer", publicLookup), /443/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://app.example.org/other", publicLookup), /\/redrelay-peer/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://app.example.org/redrelay-peer?token=abc", publicLookup), /query/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://user:pass@app.example.org/redrelay-peer", publicLookup), /credentials/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://127.0.0.1/redrelay-peer", publicLookup), /public DNS/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://[::1]/redrelay-peer", publicLookup), /public DNS/);
    await assert.rejects(() => validateDirectAcceptUrl("wss://localhost/redrelay-peer", publicLookup), /public DNS/);

    // Dual-stack where one record is private/IPv6 loopback must reject the whole target!
    await assert.rejects(() => validateDirectAcceptUrl("wss://evil.example.org/redrelay-peer", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::1", family: 6 }
    ]), /blocked private\/reserved/);

    await assert.rejects(() => validateDirectAcceptUrl("wss://rebind.example.org/redrelay-peer", async () => [
      { address: "169.254.169.254", family: 4 }
    ]), /blocked private\/reserved/);

    // Valid public hostname resolves & pins cleanly
    const ok = await validateDirectAcceptUrl("wss://my-app.onrender.com/redrelay-peer", publicLookup);
    assert.equal(ok.hostname, "my-app.onrender.com");
    assert.equal(ok.port, 443);
    assert.equal(ok.path, "/redrelay-peer");
    assert.equal(ok.pinnedIp, "93.184.216.34");
  });

  it("blocks connectPeer when SSRF check fails (never opens socket)", async () => {
    const mgr = new DirectPeerManager({}, {}, {
      lookupFn: async () => [{ address: "10.20.30.40", family: 4 }]
    });
    const fakeJwt = "a.b.c";
    await assert.rejects(() => mgr.connectPeer({
      peerSessionId: "dps_ssrf",
      acceptUrl: "wss://internal.example.org/redrelay-peer",
      jwt: fakeJwt,
      grant: { peerSessionId: "dps_ssrf", allowedDbs: [0], role: "readwrite" }
    }), /blocked private\/reserved/);
    assert.equal(mgr.getActivePeerCount(), 0);
    assert.equal(mgr.getAggregatedStats().connectionsFailed, 1);
  });
});

describe("Per-peer security validation & rate limiting (Gate 5)", () => {
  it("enforces allowedDbs, role, keyPrefix (single, multi-key, MSET, SCAN), and reserved keys", () => {
    const ctx = {
      allowedDbs: [0, 2],
      role: "readwrite",
      keyPrefix: "tenant1:"
    };

    assert.equal(validatePeerCommand(ctx, 0, ["GET", "tenant1:user:1"]).ok, true);
    assert.equal(validatePeerCommand(ctx, 2, ["MGET", "tenant1:a", "tenant1:b"]).ok, true);
    assert.equal(validatePeerCommand(ctx, 0, ["MSET", "tenant1:a", "1", "tenant1:b", "2"]).ok, true);
    assert.equal(validatePeerCommand(ctx, 0, ["SCAN", "0", "MATCH", "tenant1:*", "COUNT", "50"]).ok, true);

    // Wrong DB
    assert.equal(validatePeerCommand(ctx, 1, ["GET", "tenant1:a"]).code, 403);
    // Prefix escape
    assert.equal(validatePeerCommand(ctx, 0, ["GET", "tenant10:a"]).code, 403);
    assert.equal(validatePeerCommand(ctx, 0, ["MGET", "tenant1:a", "tenant2:b"]).code, 403);
    assert.equal(validatePeerCommand(ctx, 0, ["MSET", "tenant1:a", "1", "evil:b", "2"]).code, 403);
    assert.equal(validatePeerCommand(ctx, 0, ["SCAN", "0", "MATCH", "*"]).code, 403);
    assert.equal(validatePeerCommand(ctx, 0, ["SCAN", "0"]).code, 403);
    // Reserved internal keys
    assert.equal(validatePeerCommand({ allowedDbs: [0], role: "readwrite", keyPrefix: "" }, 0, ["SET", "__rr_bop:1", "x"]).code, 403);
    // Unbounded SCAN COUNT & LRANGE
    assert.equal(validatePeerCommand(ctx, 0, ["SCAN", "0", "MATCH", "tenant1:*", "COUNT", "5000"]).code, 400);
    assert.equal(validatePeerCommand(ctx, 0, ["LRANGE", "tenant1:list", "0", "-1"]).code, 400);
    // Denied command
    assert.equal(validatePeerCommand(ctx, 0, ["FLUSHALL"]).code, 403);

    // Readonly peer
    const ro = { allowedDbs: [0], role: "readonly", keyPrefix: "ro:" };
    assert.equal(validatePeerCommand(ro, 0, ["GET", "ro:k"]).ok, true);
    assert.equal(validatePeerCommand(ro, 0, ["SET", "ro:k", "v"]).code, 403);
    assert.equal(validatePeerPipeline(ro, 0, [["GET", "ro:k"], ["DEL", "ro:k"]]).code, 403);
  });

  it("enforces token-bucket rate limiter per peer", () => {
    const limiter = createPeerRateLimiter(60); // capacity = 200
    assert.equal(limiter.allow(200), true);
    assert.equal(limiter.allow(1), false);
  });
});
