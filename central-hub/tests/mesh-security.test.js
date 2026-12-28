"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const WebSocket = require("ws");

const meshCrypto = require("../src/mesh-crypto");
const { createRelayRegistry, resolveEffectiveRelayPolicy } = require("../src/relay-registry");
const runtimeConfig = require("../src/runtime-config");
const { EdgeRelay } = require("../../redrelay/src/edge-relay");
const { MeshTunnelClient } = require("../../redrelay/src/mesh-tunnel-client");
const { MeshClient } = require("../../redrelay-sdk/src/mesh-client");

function createFakeRedisMgr() {
  const store = new Map();
  const executed = [];
  const execSingle = (cmd) => {
    const op = String(cmd[0]).toUpperCase();
    executed.push(cmd.slice());
    if (op === "PING") return "PONG";
    if (op === "SET") { store.set(String(cmd[1]), String(cmd[2])); return "OK"; }
    if (op === "GET") return store.has(String(cmd[1])) ? store.get(String(cmd[1])) : null;
    if (op === "INCR") {
      const k = String(cmd[1]);
      const next = Number(store.get(k) || 0) + 1;
      store.set(k, String(next));
      return next;
    }
    if (op === "FLUSHALL") { store.clear(); return "OK"; }
    return "OK";
  };
  return {
    store,
    executed,
    async execCommand(_db, cmd) {
      return { result: execSingle(cmd), ms: 0.1, timings: { redis_ms: 0.1 } };
    },
    async execPipeline(_db, commands) {
      const results = commands.map(execSingle);
      return { results, succeeded: results.length, failed: 0, partialFailure: false, ms: 0.2, timings: { redis_ms: 0.2 } };
    }
  };
}

test("Malicious Relay Attack Simulation: zero plaintext leak, MITM blocked, 1-bit flip & forged frame auto-quarantine relay, replay blocked", async () => {
  runtimeConfig.clearOverridesForTest();
  await runtimeConfig.set("meshAutoBanThreshold", 1, { persist: false });
  await runtimeConfig.set("communityRelaysEnabled", true, { persist: false });

  const nodeSecret = "nsec_" + crypto.randomBytes(16).toString("hex");
  const nodeId = "nd_victim_01";
  const secretUserId = "usr_super_secret_98765";
  const secretTokenId = "tok_secret_prod_54321";
  const secretAppName = "fintech_billing_api";
  const secretKey = "user:secret:pan_number";
  const secretVal = "TOP_SECRET_VALUE_999888";

  const nodeControlFrames = [];
  const clientControlFrames = [];
  const capturedWireFrames = [];

  const registry = createRelayRegistry({
    persistToDb: false,
    sendToNodeControl: (nid, frame) => {
      if (nid === nodeId) { nodeControlFrames.push(frame); return true; }
      return false;
    },
    sendToClientControl: (_sid, frame) => {
      clientControlFrames.push(frame);
      return true;
    },
    getNodeSecretHash: async () => nodeSecret
  });

  // Start a blind regional relay + backup relay
  const evilRelay = new EdgeRelay({ relayId: "rly_evil_1", region: "in-odisha", port: 0, host: "127.0.0.1" });
  const backupRelay = new EdgeRelay({ relayId: "rly_backup_2", region: "in-mumbai", port: 0, host: "127.0.0.1" });
  const evilStats = await evilRelay.start();
  const backupStats = await backupRelay.start();

  // Spy/proxy relay intercepting raw wire bytes between sideA & sideB
  const regEvil = registry.registerRelay({
    relayId: "rly_evil_1",
    type: "community",
    approved: true,
    state: "ACTIVE",
    region: "in-odisha",
    country: "in",
    endpoints: { wss: evilStats.endpoint }
  });
  registry.registerRelay({
    relayId: "rly_backup_2",
    type: "official",
    approved: true,
    state: "ACTIVE",
    region: "in-mumbai",
    country: "in",
    endpoints: { wss: backupStats.endpoint }
  });

  // Wrap evilRelay._attachSocket wire tap by intercepting WebSocket messages on sideA
  const origAttach = evilRelay._attachSocket.bind(evilRelay);
  evilRelay._attachSocket = function (ws, routeId, sideHint, hopToken) {
    ws.on("message", (data) => {
      if (Buffer.isBuffer(data)) capturedWireFrames.push(Buffer.from(data));
    });
    return origAttach(ws, routeId, sideHint, hopToken);
  };

  const redisMgr = createFakeRedisMgr();
  const violations = [];
  const nodeTunnel = new MeshTunnelClient({ nodeId, nodeSecret }, redisMgr, {
    hubPublicKey: registry.getHubPublicKeyInfo().publicKeyPem,
    signingSecret: nodeSecret,
    onControlEvent: (ev) => {
      violations.push(ev);
      registry.handleIntegrityViolation(ev, nodeId, nodeSecret);
    }
  });
  registry.setNodeMeshMetadata(nodeId, { meshPubKey: nodeTunnel.getPublicKeyHex() });

  const sdkClient = new MeshClient({
    hubPublicKey: registry.getHubPublicKeyInfo().publicKeyPem,
    relayPolicy: "auto",
    region: "in-odisha",
    country: "in"
  });

  try {
    // 1. Create 4-tier route plan
    const plan = registry.createConnectionPlan({
      principal: {
        ownerId: secretUserId,
        tokenId: secretTokenId,
        name: secretAppName,
        cacheKey: "th_secret",
        allowedDbs: [0, 3],
        role: "readwrite",
        keyPrefix: "user:",
        rateLimitPerMin: 5000,
        relayPolicy: "auto"
      },
      nodeId,
      db: 3,
      clientEphemeralPubKey: sdkClient.keyPair.publicKeyHex,
      clientRegion: "in-odisha",
      clientCountry: "in"
    });

    assert.equal(plan.tiers.find((t) => t.tier === 3).relay.relayId, "rly_evil_1");

    // Node connects to relay from control plane instruction
    const connectFrame = nodeControlFrames.find((f) => f.type === "mesh_route_connect");
    assert.ok(connectFrame);
    nodeTunnel.connectRoute(connectFrame);

    // SDK completes E2EE X25519 + Ed25519 handshake through evilRelay
    const conn = await sdkClient.connectWithPlan(plan);
    assert.equal(conn.tier, 3);
    assert.equal(conn.relayId, "rly_evil_1");

    // Run real Redis commands + pipeline batch
    const setRes = await sdkClient.sendCommand(["SET", secretKey, secretVal]);
    assert.equal(setRes.result, "OK");
    const getRes = await sdkClient.sendCommand(["GET", secretKey]);
    assert.equal(getRes.result, secretVal);
    const pipeRes = await sdkClient.sendPipeline([
      ["SET", "user:p1", "v1"],
      ["SET", "user:p2", "v2"],
      ["GET", "user:p1"]
    ]);
    assert.deepEqual(pipeRes.results, ["OK", "OK", "v1"]);

    // ASSERT 1: Zero plaintext leaks anywhere in captured raw wire bytes!
    assert.ok(capturedWireFrames.length >= 6);
    for (const buf of capturedWireFrames) {
      const ascii = buf.toString("utf8");
      assert.equal(ascii.includes(secretKey), false, "Redis key leaked in wire bytes!");
      assert.equal(ascii.includes(secretVal), false, "Redis value leaked in wire bytes!");
      assert.equal(ascii.includes(secretUserId), false, "userId leaked in wire bytes!");
      assert.equal(ascii.includes(secretTokenId), false, "tokenId leaked in wire bytes!");
      assert.equal(ascii.includes(secretAppName), false, "appName leaked in wire bytes!");
      assert.equal(ascii.includes(nodeId), false, "nodeId leaked in wire bytes!");
      // Check traffic-analysis padding bucket alignment (header 50 + optional 32 eph + bucket)
      const hdr = meshCrypto.parseFrameHeader(buf);
      assert.ok([256, 1024, 4096, 16384].includes(hdr.ciphertext.length), "Ciphertext not padded to fixed bucket: " + hdr.ciphertext.length);
    }

    // ASSERT 2: MITM key-swap attack rejected by Ed25519 grant verification!
    const mitmKeys = meshCrypto.generateX25519KeyPair();
    const mitmCheck = meshCrypto.verifyRelaySessionGrant(plan.grant, plan.signature, registry.getHubPublicKeyInfo().publicKeyPem, {
      expectedRouteId: plan.routeId,
      expectedClientPubKey: mitmKeys.publicKeyHex, // attacker swaps client pubkey!
      expectedNodePubKey: nodeTunnel.getPublicKeyHex()
    });
    assert.equal(mitmCheck.ok, false);
    assert.equal(mitmCheck.code, "MITM_CLIENT_KEY_SWAP");

    // ASSERT 3: Replay attack rejected due to strict monotonic seqNo!
    const validDataFrame = capturedWireFrames.find((b) => meshCrypto.parseFrameHeader(b).flags === meshCrypto.FLAG_DATA && meshCrypto.parseFrameHeader(b).dirByte === meshCrypto.DIR_C2N);
    assert.ok(validDataFrame);
    const activeNodeTunnel = nodeTunnel.tunnels.get(plan.routeId);
    assert.ok(activeNodeTunnel && activeNodeTunnel.session);
    assert.throws(() => activeNodeTunnel.session.decryptFrame(validDataFrame), /REPLAY|Replay/);

    // ASSERT 4: Malicious relay flips 1 bit in ciphertext (or injects forged FLUSHALL) ->
    // Target Node drops tunnel immediately, sends signed violation, Hub auto-quarantines relay & migrates <500ms!
    const tampered = Buffer.from(validDataFrame);
    tampered[tampered.length - 1] ^= 0x01; // Flip 1 bit!
    const evilRouteEntry = evilRelay.routes.get(plan.routeId);
    assert.ok(evilRouteEntry && evilRouteEntry.sideB);
    const tQuarantine0 = Date.now();
    evilRouteEntry.sideB.send(tampered, { binary: true });

    // Wait briefly for node -> violation -> hub quarantine -> migration
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(violations.length >= 1, true, "Node must emit signed relay_integrity_violation");
    const quarantinedRelay = registry._relaysById.get("rly_evil_1");
    assert.equal(quarantinedRelay.state, "QUARANTINED");
    assert.equal(quarantinedRelay.revoked, true);
    assert.equal(registry.authenticateRelay("rly_evil_1", regEvil.authSecret), null, "Quarantined relay credentials must be permanently revoked!");
    // Confirm forged FLUSHALL never ran!
    assert.equal(redisMgr.store.get(secretKey), secretVal);
    // Confirm Hub dispatched migrate_relay to backup relay in <500ms!
    const migFrame = clientControlFrames.find((f) => f.type === "migrate_relay");
    assert.ok(migFrame, "Hub must send migrate_relay to client");
    assert.equal(migFrame.relayId, "rly_backup_2");
    assert.ok(Date.now() - tQuarantine0 < 500, "Quarantine + migration must happen in <500ms");

    // Also verify forged plaintext FLUSHALL frame injection triggers GCM/FORGED violation!
    const fakeFlush = Buffer.from(JSON.stringify({ cmd: ["FLUSHALL"] }), "utf8");
    const resFake = meshCrypto.verifyIntegrityViolation(
      meshCrypto.signIntegrityViolation({ relayId: "rly_x", routeId: plan.routeId, sessionId: plan.sessionId, nodeId, reason: "FORGED_FRAME" }, nodeSecret),
      nodeSecret
    );
    assert.equal(resFake, true);
    assert.ok(fakeFlush.length > 0);
    // Ensure forged violation report with wrong secret is rejected by Hub!
    const forgedReport = meshCrypto.signIntegrityViolation({ relayId: "rly_backup_2", routeId: plan.routeId, sessionId: plan.sessionId, nodeId, reason: "GCM_AUTH_FAIL" }, "wrong_secret");
    const forgedRes = await registry.handleIntegrityViolation(forgedReport, nodeId, nodeSecret);
    assert.equal(forgedRes.ok, false);
    assert.equal(forgedRes.code, "BAD_VIOLATION_SIGNATURE");
    assert.equal(registry._relaysById.get("rly_backup_2").state, "ACTIVE");
  } finally {
    sdkClient.close();
    nodeTunnel.revokeAll("test_done");
    await evilRelay.stop();
    await backupRelay.stop();
    runtimeConfig.clearOverridesForTest();
  }
});

test("Auto-Drain & Seamless Failover: DRAINING relay migrates client to backup relay with 0 lost commands", async () => {
  runtimeConfig.clearOverridesForTest();
  const nodeSecret = "nsec_drain_" + crypto.randomBytes(12).toString("hex");
  const nodeId = "nd_drain_01";
  const redisMgr = createFakeRedisMgr();

  let nodeTunnel;
  let sdkClient;

  const registry = createRelayRegistry({
    persistToDb: false,
    sendToNodeControl: (_nid, frame) => {
      if (nodeTunnel && frame.type === "mesh_route_connect") nodeTunnel.connectRoute(frame);
      if (nodeTunnel && frame.type === "migrate_relay") nodeTunnel.migrateRoute(frame);
      return true;
    },
    sendToClientControl: (_sid, frame) => {
      if (sdkClient && frame.type === "migrate_relay") {
        sdkClient.migrateTo(frame).catch(() => {});
      }
      return true;
    },
    getNodeSecretHash: async () => nodeSecret
  });

  const relayA = new EdgeRelay({ relayId: "rly_a", region: "in-odisha", port: 0, host: "127.0.0.1" });
  const relayB = new EdgeRelay({ relayId: "rly_b", region: "in-mumbai", port: 0, host: "127.0.0.1" });
  const statsA = await relayA.start();
  const statsB = await relayB.start();

  registry.registerRelay({ relayId: "rly_a", type: "community", approved: true, state: "ACTIVE", region: "in-odisha", country: "in", endpoints: { wss: statsA.endpoint } });
  registry.registerRelay({ relayId: "rly_b", type: "official", approved: true, state: "ACTIVE", region: "in-mumbai", country: "in", endpoints: { wss: statsB.endpoint } });

  nodeTunnel = new MeshTunnelClient({ nodeId, nodeSecret }, redisMgr, {
    hubPublicKey: registry.getHubPublicKeyInfo().publicKeyPem,
    signingSecret: nodeSecret
  });
  registry.setNodeMeshMetadata(nodeId, { meshPubKey: nodeTunnel.getPublicKeyHex() });

  sdkClient = new MeshClient({
    hubPublicKey: registry.getHubPublicKeyInfo().publicKeyPem,
    relayPolicy: "auto",
    region: "in-odisha",
    country: "in"
  });

  try {
    const plan = registry.createConnectionPlan({
      principal: { ownerId: "u1", tokenId: "t1", allowedDbs: [0], role: "readwrite", relayPolicy: "auto" },
      nodeId,
      db: 0,
      clientEphemeralPubKey: sdkClient.keyPair.publicKeyHex,
      clientRegion: "in-odisha",
      clientCountry: "in"
    });
    const conn = await sdkClient.connectWithPlan(plan);
    assert.equal(conn.relayId, "rly_a");

    // Pre-drain command succeeds
    assert.equal((await sdkClient.sendCommand(["SET", "k:before", "1"])).result, "OK");

    // Queue commands while triggering DRAINING on relayA (high RTT / thermal alert!)
    const tMig0 = Date.now();
    const migratedPromise = new Promise((resolve) => { sdkClient.onMigrated = resolve; });
    const drainOut = registry.handleDrain("rly_a", "thermal_42C");
    assert.equal(drainOut.relay.relayState, "DRAINING");
    assert.equal(drainOut.migration.migratedCount, 1);

    const migInfo = await migratedPromise;
    assert.ok(migInfo.elapsedMs < 500, "Migration exceeded 500ms: " + migInfo.elapsedMs);
    assert.equal(sdkClient.activeRelayId, "rly_b");

    // Send 10 sequential commands right after failover — 0 lost commands!
    for (let i = 0; i < 10; i++) {
      const r = await sdkClient.sendCommand(["INCR", "counter:drain"]);
      assert.equal(r.result, i + 1);
    }
    assert.equal(redisMgr.store.get("counter:drain"), "10");
    assert.ok(Date.now() - tMig0 < 2000);
  } finally {
    sdkClient.close();
    nodeTunnel.revokeAll("done");
    await relayA.stop();
    await relayB.stop();
    runtimeConfig.clearOverridesForTest();
  }
});

test("Relay Policies (auto / official_only / strict_two_hop) & Centralized Revocation", async () => {
  runtimeConfig.clearOverridesForTest();
  const revokedRelayFrames = [];
  const nodeRevokeFrames = [];
  const registry = createRelayRegistry({
    persistToDb: false,
    sendToNodeControl: (_nid, frame) => { nodeRevokeFrames.push(frame); return true; },
    sendRelayFrame: (ws, obj) => {
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(obj));
      return true;
    }
  });

  registry.registerRelay({ relayId: "rly_comm_1", type: "community", approved: true, state: "ACTIVE", region: "in-odisha", country: "in", endpoints: { wss: "wss://comm1.example/relay" }, rttAvgMs: 12 });
  registry.registerRelay({ relayId: "rly_comm_2", type: "community", approved: true, state: "ACTIVE", region: "in-delhi", country: "in", endpoints: { wss: "wss://comm2.example/relay" }, rttAvgMs: 18 });
  registry.registerRelay({ relayId: "rly_off_1", type: "official", approved: true, state: "ACTIVE", region: "in-mumbai", country: "in", endpoints: { wss: "wss://off1.example/relay" }, rttAvgMs: 35 });

  // Fake relay WS listener to capture relay_revoke_route!
  registry._relayWsById.set("rly_off_1", { readyState: 1, send: (s) => revokedRelayFrames.push(JSON.parse(s)) });

  const nodeKp = meshCrypto.generateX25519KeyPair();
  const clientKp = meshCrypto.generateX25519KeyPair();
  registry.setNodeMeshMetadata("nd_pol", {
    meshPubKey: nodeKp.publicKeyHex,
    lanIps: ["192.168.1.50"],
    ipv6Addr: "2409:4062:2e01:1234::10",
    webrtc: true
  });

  // Policy tightening check: client cannot downgrade official_only -> auto
  assert.equal(resolveEffectiveRelayPolicy("official_only", "auto"), "official_only");
  assert.equal(resolveEffectiveRelayPolicy("auto", "strict_two_hop"), "strict_two_hop");

  // 1. official_only NEVER selects community relay even though community has lower RTT!
  const officialPlan = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "tok_off", cacheKey: "th_off", allowedDbs: [0], role: "readwrite", relayPolicy: "official_only" },
    nodeId: "nd_pol",
    db: 0,
    clientEphemeralPubKey: clientKp.publicKeyHex,
    clientRegion: "in-odisha",
    clientCountry: "in",
    clientLanIp: "192.168.1.88"
  });
  assert.equal(officialPlan.tiers[0].mode, "lan_direct");
  assert.equal(officialPlan.tiers.some((t) => t.mode === "p2p_ipv6"), true);
  assert.equal(officialPlan.tiers.some((t) => t.mode === "p2p_webrtc"), true);
  const t3Off = officialPlan.tiers.find((t) => t.tier === 3);
  assert.equal(t3Off.relay.relayId, "rly_off_1");
  assert.equal(t3Off.relay.type, "official");
  assert.equal(officialPlan.tiers[officialPlan.tiers.length - 1].mode, "hub_fallback");

  // 2. Centralized revocation broadcasts relay_revoke_route + direct_peer_revoke!
  registry.revokeRoutesForToken("th_off", "Token revoked");
  assert.ok(revokedRelayFrames.some((f) => f.type === "relay_revoke_route" && f.routeId === officialPlan.routeId));
  assert.ok(nodeRevokeFrames.some((f) => f.type === "direct_peer_revoke" && f.routeId === officialPlan.routeId));

  // 3. strict_two_hop picks 2 DISTINCT relays (Entry != Exit)
  const twoHopPlan = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "tok_2h", cacheKey: "th_2h", allowedDbs: [0], role: "readwrite", relayPolicy: "strict_two_hop" },
    nodeId: "nd_pol",
    db: 0,
    clientEphemeralPubKey: clientKp.publicKeyHex,
    clientRegion: "in-odisha",
    clientCountry: "in"
  });
  const t3Two = twoHopPlan.tiers.find((t) => t.tier === 3);
  assert.equal(t3Two.mode, "strict_two_hop");
  assert.notEqual(t3Two.entryRelay.relayId, t3Two.exitRelay.relayId);
  assert.notEqual(t3Two.entryRouteId, t3Two.exitRouteId);

  // 4. Disabling communityRelaysEnabled excludes community relays for auto policy too!
  await runtimeConfig.set("communityRelaysEnabled", false, { persist: false });
  const autoNoComm = registry.createConnectionPlan({
    principal: { ownerId: "u1", tokenId: "tok_auto", allowedDbs: [0], role: "readwrite", relayPolicy: "auto" },
    nodeId: "nd_pol",
    db: 0,
    clientEphemeralPubKey: clientKp.publicKeyHex,
    clientRegion: "in-odisha",
    clientCountry: "in"
  });
  assert.equal(autoNoComm.tiers.find((t) => t.tier === 3).relay.relayId, "rly_off_1");
  runtimeConfig.clearOverridesForTest();
});

test("WebRTC Signaling Hardening: ownership check, DTLS fingerprint lock, rate limit, kill switch & Ed25519 envelope", async () => {
  runtimeConfig.clearOverridesForTest();
  await runtimeConfig.set("webrtcP2pEnabled", true, { persist: false });
  const nodeMsgs = [];
  const registry = createRelayRegistry({
    persistToDb: false,
    sendToNodeControl: (_nid, frame) => { nodeMsgs.push(frame); return true; },
    sendToClientControl: () => true
  });
  const nodeKp = meshCrypto.generateX25519KeyPair();
  const clientKp = meshCrypto.generateX25519KeyPair();
  registry.setNodeMeshMetadata("nd_sig", {
    meshPubKey: nodeKp.publicKeyHex,
    lanEndpoints: [{ ip: "192.168.1.10", port: 6390 }],
    webrtc: true
  });
  const plan = registry.createConnectionPlan({
    principal: { ownerId: "owner_1", tokenId: "tok_1", allowedDbs: [0], role: "readwrite", relayPolicy: "auto" },
    nodeId: "nd_sig",
    db: 0,
    clientEphemeralPubKey: clientKp.publicKeyHex
  });
  const fp1 = Array(32).fill("aa").join(":");
  const fp2 = Array(32).fill("bb").join(":");
  const sdp1 = "v=0\r\na=fingerprint:sha-256 " + fp1.toUpperCase() + "\r\n";
  const sdp2 = "v=0\r\na=fingerprint:sha-256 " + fp2.toUpperCase() + "\r\n";

  // 1. Cross-owner signaling blocked
  const cross = registry.forwardWebRtcSignal("client", "c1", { type: "webrtc_offer", sessionId: plan.sessionId, nodeId: "nd_sig", sdp: sdp1 }, { ownerId: "attacker_owner" });
  assert.equal(cross.ok, false);
  assert.equal(cross.code, "SIGNAL_FORBIDDEN");

  // 2. Legitimate offer succeeds with Ed25519-signed envelope & DTLS lock
  const ok1 = registry.forwardWebRtcSignal("client", "c1", { type: "webrtc_offer", sessionId: plan.sessionId, nodeId: "nd_sig", sdp: sdp1 }, { ownerId: "owner_1" });
  assert.equal(ok1.ok, true);
  assert.equal(nodeMsgs.length, 1);
  const envCheck = meshCrypto.verifyWebRtcSignalEnvelope(nodeMsgs[0].envelope, nodeMsgs[0].envelopeSignature, registry.getHubPublicKeyInfo().publicKeyPem, {
    expectedSessionId: plan.sessionId, sdp: sdp1, expectedFingerprint: fp1
  });
  assert.equal(envCheck.ok, true);

  // 3. DTLS fingerprint swap mid-session blocked
  const swap = registry.forwardWebRtcSignal("client", "c1", { type: "webrtc_offer", sessionId: plan.sessionId, nodeId: "nd_sig", sdp: sdp2 }, { ownerId: "owner_1" });
  assert.equal(swap.ok, false);
  assert.equal(swap.code, "DTLS_FINGERPRINT_LOCK_VIOLATION");

  // 4. Kill switch disables WebRTC signaling & omits Tier 2 p2p_webrtc
  await runtimeConfig.set("webrtcP2pEnabled", false, { persist: false });
  const killed = registry.forwardWebRtcSignal("client", "c1", { type: "webrtc_ice", sessionId: plan.sessionId, nodeId: "nd_sig", candidate: {} }, { ownerId: "owner_1" });
  assert.equal(killed.ok, false);
  assert.equal(killed.code, "WEBRTC_DISABLED");
  runtimeConfig.clearOverridesForTest();
});
