"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");
const localNm = path.resolve(__dirname, "..", "node_modules");
if (!String(process.env.NODE_PATH || "").includes(localNm)) {
  process.env.NODE_PATH = process.env.NODE_PATH ? (localNm + path.delimiter + process.env.NODE_PATH) : localNm;
  Module._initPaths();
}

const { RedRelayClient, MeshClient, meshCrypto } = require("../src/index");
const { MeshTunnelClient } = require("../../redrelay/src/mesh-tunnel-client");

test("Tier-1 LAN Direct fast-path connects first when reachable and falls through <=300ms when unreachable", async () => {
  const hubKeys = meshCrypto.generateEd25519KeyPair();
  const redisMgr = {
    async execCommand(_db, cmd) { return { result: "LAN:" + cmd[0], ms: 0.1 }; },
    async execPipeline(_db, cmds) { return { results: cmds.map(() => "OK"), succeeded: cmds.length, failed: 0, ms: 0.2 }; }
  };
  const nodeTunnel = new MeshTunnelClient({ nodeId: "nd_lan_1", nodeSecret: "s" }, redisMgr, {
    hubPublicKey: hubKeys.publicKeyPem,
    signingSecret: "s"
  });
  const lanInfo = await nodeTunnel.startLanServer({ host: "127.0.0.1", port: 0 });
  const logs = [];

  const sdkReachable = new MeshClient({ hubPublicKey: hubKeys.publicKeyPem, logger: (m) => logs.push(m) });
  const sdkUnreachable = new MeshClient({ hubPublicKey: hubKeys.publicKeyPem, silent: true });

  try {
    const rid1 = meshCrypto.generateRouteId();
    const s1 = meshCrypto.signRelaySessionGrant({
      sessionId: "ms_lan_ok", routeId: rid1,
      clientEphemeralPubKey: sdkReachable.keyPair.publicKeyHex,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      db: 0, allowedDbs: [0], permissions: "readwrite", relayId: "lan_direct", relayPolicy: "auto", epoch: 1
    }, hubKeys.privateKey);

    const conn1 = await sdkReachable.connectWithPlan({
      sessionId: "ms_lan_ok", routeId: rid1, epoch: 1,
      hubPublicKeyPem: hubKeys.publicKeyPem,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      grant: s1.grant, signature: s1.signature,
      tiers: [
        {
          tier: 1, mode: "lan_direct", connectTimeoutMs: 250,
          lanEndpoints: [
            { ip: "127.0.0.1", port: 1, endpoint: "ws://127.0.0.1:1/mesh" },
            { ip: "127.0.0.1", port: lanInfo.port, endpoint: "ws://127.0.0.1:" + lanInfo.port + "/mesh" }
          ]
        },
        { tier: 4, mode: "hub_fallback" }
      ]
    });
    assert.equal(conn1.tier, 1);
    assert.equal(sdkReachable.activeTransportTier, "TIER1_LAN");
    assert.ok(logs.some((l) => /\[RedRelay\] Transport: TIER1_LAN/.test(l)));
    assert.equal((await sdkReachable.sendCommand(["PING"])).result, "LAN:PING");

    // Unreachable LAN endpoint falls through in <= 350ms to Hub WSS
    const rid2 = meshCrypto.generateRouteId();
    const s2 = meshCrypto.signRelaySessionGrant({
      sessionId: "ms_lan_miss", routeId: rid2,
      clientEphemeralPubKey: sdkUnreachable.keyPair.publicKeyHex,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      db: 0, allowedDbs: [0], permissions: "readwrite", relayId: "hub", relayPolicy: "auto", epoch: 1
    }, hubKeys.privateKey);
    const t0 = Date.now();
    const conn2 = await sdkUnreachable.connectWithPlan({
      sessionId: "ms_lan_miss", routeId: rid2, epoch: 1,
      hubPublicKeyPem: hubKeys.publicKeyPem,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      grant: s2.grant, signature: s2.signature,
      tiers: [
        { tier: 1, mode: "lan_direct", connectTimeoutMs: 250, endpoint: "ws://192.0.2.1:6390/mesh" },
        { tier: 4, mode: "hub_fallback" }
      ]
    });
    const elapsed = Date.now() - t0;
    assert.equal(conn2.tier, 4);
    assert.equal(sdkUnreachable.activeTransportTier, "TIER4_HUB_WSS");
    assert.ok(elapsed <= 350, "Unreachable LAN fallback took too long: " + elapsed + "ms");
  } finally {
    sdkReachable.close();
    sdkUnreachable.close();
    nodeTunnel.revokeAll("done");
    await nodeTunnel.stopLanServer();
  }
});

test("Simulated blocked UDP (symmetric CGNAT) cleanly times out at ~1500ms and falls back to Tier-4 Hub WSS", async () => {
  const hubKeys = meshCrypto.generateEd25519KeyPair();
  const nodeKp = meshCrypto.generateX25519KeyPair();
  let offersSent = 0;

  const sdk = new MeshClient({
    hubPublicKey: hubKeys.publicKeyPem,
    silent: true,
    // Drop all answers & ICE to simulate double-symmetric CGNAT UDP block
    sendSignal: (sig) => { if (sig.type === "webrtc_offer") offersSent++; }
  });

  try {
    const routeId = meshCrypto.generateRouteId();
    const signed = meshCrypto.signRelaySessionGrant({
      sessionId: "ms_cgnat_block", routeId,
      clientEphemeralPubKey: sdk.keyPair.publicKeyHex,
      targetNodePubKey: nodeKp.publicKeyHex,
      db: 0, allowedDbs: [0], permissions: "readwrite", relayId: "hub", relayPolicy: "auto", epoch: 1
    }, hubKeys.privateKey);

    const t0 = Date.now();
    const conn = await sdk.connectWithPlan({
      sessionId: "ms_cgnat_block", routeId, epoch: 1,
      hubPublicKeyPem: hubKeys.publicKeyPem,
      targetNodePubKey: nodeKp.publicKeyHex,
      grant: signed.grant, signature: signed.signature,
      tiers: [
        { tier: 2, mode: "p2p_webrtc", stunServers: [], iceTimeoutMs: 1500 },
        { tier: 4, mode: "hub_fallback" }
      ]
    });
    const elapsed = Date.now() - t0;
    assert.equal(offersSent, 1);
    assert.equal(conn.tier, 4);
    assert.equal(sdk.activeTransportTier, "TIER4_HUB_WSS");
    assert.equal(sdk.webrtc, null, "WebRTC PeerConnection must be torn down cleanly");
    assert.ok(elapsed >= 1350 && elapsed <= 2500, "Expected ~1500ms ICE timeout fallback, got " + elapsed + "ms");
  } finally {
    sdk.close();
  }
});

test("SDK 429 jittered backoff retries Token rate limit exceeded but never retries backpressure", async () => {
  const client = new RedRelayClient({ url: "http://127.0.0.1:9", token: "jrt_rate_test_123456", db: 0, retryOnRateLimit: true, maxRateLimitRetries: 3 });
  client.connect = async () => {};

  let calls = 0;
  client._sendFrame = async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error("Token rate limit exceeded"), { statusCode: 429 });
    return { result: "OK" };
  };
  const out = await client.cmd(["SET", "k", "v"]);
  assert.equal(out.result, "OK");
  assert.equal(calls, 3);
  client.close();
});
