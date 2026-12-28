"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const http = require("http");
const express = require("express");

const runtimeConfig = require("../src/runtime-config");
const meshCrypto = require("../src/mesh-crypto");
const { createRelayRegistry } = require("../src/relay-registry");
const {
  createFederationManager,
  attachFederationRoutes,
  signEd25519Payload
} = require("../src/federation");
const { EdgeRelay } = require("../../redrelay/src/edge-relay");
const { MeshTunnelClient } = require("../../redrelay/src/mesh-tunnel-client");
const { MeshClient } = require("../../redrelay-sdk/src/mesh-client");

function createFakeRedisMgr() {
  const store = new Map();
  const execSingle = (cmd) => {
    const op = String(cmd[0]).toUpperCase();
    if (op === "PING") return "PONG";
    if (op === "SET") { store.set(String(cmd[1]), String(cmd[2])); return "OK"; }
    if (op === "GET") return store.has(String(cmd[1])) ? store.get(String(cmd[1])) : null;
    return "OK";
  };
  return {
    store,
    async execCommand(_db, cmd) { return { result: execSingle(cmd), ms: 0.1, timings: { redis_ms: 0.1 } }; },
    async execPipeline(_db, commands) {
      const results = commands.map(execSingle);
      return { results, succeeded: results.length, failed: 0, partialFailure: false, ms: 0.2, timings: { redis_ms: 0.2 } };
    }
  };
}

test("Global Federation: Hub A (eu-central) joins Directory on Hub B (ap-south), unlocks RRM1 E2EE routing, rejects forgeries & auto-quarantines", async () => {
  runtimeConfig.clearOverridesForTest();

  // Start Hub B's blind relay (ap-south) + Hub A's blind relay (eu-central)
  const relayB = new EdgeRelay({ relayId: "rly_hub_b", region: "ap-south", port: 0, host: "127.0.0.1" });
  const relayA = new EdgeRelay({ relayId: "rly_hub_a", region: "eu-central", port: 0, host: "127.0.0.1" });
  const statsB = await relayB.start();
  const statsA = await relayA.start();

  // Intercept wire traffic on Hub B's relay to prove zero plaintext metadata leak
  const capturedWireFrames = [];
  const origAttachB = relayB._attachSocket.bind(relayB);
  relayB._attachSocket = function (ws, routeId, sideHint, hopToken) {
    ws.on("message", (d) => {
      if (Buffer.isBuffer(d)) capturedWireFrames.push(Buffer.from(d));
    });
    return origAttachB(ws, routeId, sideHint, hopToken);
  };

  // Hub B (ap-south) acts as Federation Directory
  const regB = createRelayRegistry({ persistToDb: false });
  const fedB = createFederationManager({ relayRegistry: regB, persistToDb: false, allowLocalEndpoints: true, actAsDirectory: true });
  await fedB.initIdentity();

  // Register Hub B itself in its directory as an ACTIVE ap-south peer
  const chB = fedB.issueChallenge();
  const idB = fedB.ensureIdentity();
  const selfRegPayload = {
    action: "register",
    hubId: idB.hubId,
    hubPubKeyHex: idB.publicKeyHex,
    regionCode: "ap-south",
    continent: "AS",
    country: "in",
    relayEndpoint: statsB.endpoint,
    nonce: chB.nonce,
    ts: Date.now()
  };
  fedB.registerDirectoryPeer({
    ...selfRegPayload,
    signature: signEd25519Payload(selfRegPayload, idB.privateKey)
  });

  // Expose Hub B Directory HTTP routes
  const appB = express();
  appB.use(express.json());
  attachFederationRoutes(appB, {
    federation: fedB,
    requireAdminVault: (_req, _res, next) => next()
  });
  const srvB = await new Promise((resolve) => {
    const s = http.createServer(appB);
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const dirUrl = "http://127.0.0.1:" + srvB.address().port;

  // Hub A (eu-central) self-hosted instance
  const nodeControlFrames = [];
  const regA = createRelayRegistry({
    persistToDb: false,
    sendToNodeControl: (_nid, frame) => { nodeControlFrames.push(frame); return true; },
    getNodeSecretHash: async () => "sec_fed_node"
  });
  const fedA = createFederationManager({ relayRegistry: regA, persistToDb: false, allowLocalEndpoints: true });
  await fedA.initIdentity();

  // Verify standalone defaults + banner behavior
  assert.equal(fedA.getFederationStatus().mode, "standalone");
  const bannerLines = [];
  assert.equal(fedA.maybePrintStartupBanner((l) => bannerLines.push(l)), true);
  assert.equal(bannerLines.length, 3);
  process.env.FEDERATION_BANNER = "false";
  assert.equal(fedA.maybePrintStartupBanner(() => {}), false);
  delete process.env.FEDERATION_BANNER;

  let sdkClient;
  let nodeTunnel;
  try {
    // 1. Hub A joins Federation Directory on Hub B using Ed25519 challenge-response
    const joinRes = await fedA.joinFederation({
      directoryUrl: dirUrl,
      regionCode: "eu-central",
      continent: "EU",
      country: "de",
      relayEndpoint: statsA.endpoint,
      persist: false,
      actor: "founder"
    });
    assert.equal(joinRes.ok, true);
    assert.equal(joinRes.mode, "federated");
    assert.equal(fedA.getFederationStatus().mode, "federated");
    assert.ok(fedA.getFederationStatus().unlockedRegions.includes("ap-south"), "Hub A must unlock Hub B ap-south peer region");

    // 2. Forged registration (tampered region / bad signature) rejected by Directory
    const chFake = fedB.issueChallenge();
    const attackerKp = meshCrypto.generateEd25519KeyPair();
    assert.throws(() => {
      fedB.registerDirectoryPeer({
        action: "register",
        hubId: "hub_forged_mismatch",
        hubPubKeyHex: attackerKp.publicKeyRawHex,
        regionCode: "us-east",
        continent: "NA",
        country: "us",
        relayEndpoint: "wss://attacker.example/_relay",
        nonce: chFake.nonce,
        ts: Date.now(),
        signature: "invalid_sig"
      });
    }, /does not match|invalid/i);

    const chTamper = fedB.issueChallenge();
    const goodPayload = {
      action: "register",
      hubId: fedB.ensureIdentity().hubId,
      hubPubKeyHex: attackerKp.publicKeyRawHex, // mismatch
      regionCode: "us-east",
      continent: "NA",
      country: "us",
      relayEndpoint: "wss://evil.example/_relay",
      nonce: chTamper.nonce,
      ts: Date.now()
    };
    assert.throws(() => {
      fedB.registerDirectoryPeer({
        ...goodPayload,
        signature: signEd25519Payload(goodPayload, attackerKp.privateKey)
      });
    });

    // Tampered peer snapshot rejected
    const validSnap = fedB.getDirectoryPeersSnapshot({ requesterHubId: fedA.ensureIdentity().hubId });
    assert.throws(() => {
      fedA._ingestSignedPeerSnapshot({ ...validSnap, signature: "tampered_sig" });
    }, /signature invalid/i);

    // 3. End-to-end RRM1 encrypted routing across federated Hub B relay (zero plaintext leak!)
    const nodeSecret = "nsec_fed_" + crypto.randomBytes(8).toString("hex");
    const redisMgr = createFakeRedisMgr();
    nodeTunnel = new MeshTunnelClient({ nodeId: "nd_fed_ap", nodeSecret }, redisMgr, {
      hubPublicKey: regA.getHubPublicKeyInfo().publicKeyPem,
      signingSecret: nodeSecret
    });
    regA.setNodeMeshMetadata("nd_fed_ap", { meshPubKey: nodeTunnel.getPublicKeyHex() });

    sdkClient = new MeshClient({
      hubPublicKey: regA.getHubPublicKeyInfo().publicKeyPem,
      relayPolicy: "auto",
      region: "ap-south",
      continent: "AS",
      country: "in",
      silent: true
    });

    const secretUserId = "usr_fed_secret_001";
    const secretTokenId = "tok_fed_secret_999";
    const secretKey = "federation:secret:key";
    const secretVal = "ZERO_TRUST_FED_VAL_42";

    const plan = regA.createConnectionPlan({
      principal: {
        ownerId: secretUserId,
        tokenId: secretTokenId,
        name: "fed_app",
        cacheKey: "th_fed",
        allowedDbs: [0],
        role: "readwrite",
        keyPrefix: "federation:",
        relayPolicy: "auto"
      },
      nodeId: "nd_fed_ap",
      db: 0,
      clientEphemeralPubKey: sdkClient.keyPair.publicKeyHex,
      clientRegion: "ap-south",
      clientContinent: "AS",
      clientCountry: "in"
    });
    const tier3 = plan.tiers.find((t) => t.tier === 3);
    assert.ok(tier3 && tier3.relay.federated === true, "Must route via federated peer relay in ap-south");
    assert.equal(tier3.relay.relayId, "fed_" + idB.hubId);

    const connectFrame = nodeControlFrames.find((f) => f.type === "mesh_route_connect");
    assert.ok(connectFrame);
    nodeTunnel.connectRoute(connectFrame);

    const conn = await sdkClient.connectWithPlan(plan);
    assert.equal(conn.tier, 3);
    assert.equal((await sdkClient.sendCommand(["SET", secretKey, secretVal])).result, "OK");
    assert.equal((await sdkClient.sendCommand(["GET", secretKey])).result, secretVal);

    assert.ok(capturedWireFrames.length >= 4);
    for (const buf of capturedWireFrames) {
      const s = buf.toString("utf8");
      assert.equal(s.includes(secretKey), false, "Plaintext key leaked through federated relay!");
      assert.equal(s.includes(secretVal), false, "Plaintext value leaked through federated relay!");
      assert.equal(s.includes(secretUserId), false, "userId leaked through federated relay!");
      assert.equal(s.includes(secretTokenId), false, "tokenId leaked through federated relay!");
    }

    // 4. Integrity violation auto-quarantines offending peer hub & excludes from future peers snapshot
    const idA = fedA.ensureIdentity();
    const violPayload = {
      action: "violation",
      reporterHubId: idA.hubId,
      targetHubId: idB.hubId,
      reason: "GCM_AUTH_FAIL",
      ts: Date.now()
    };
    const vRes = fedB.recordDirectoryViolation({
      ...violPayload,
      reporterPubKeyHex: idA.publicKeyHex,
      signature: signEd25519Payload(violPayload, idA.privateKey)
    });
    assert.equal(vRes.quarantined, true);
    assert.equal(fedB._directoryPeers.get(idB.hubId).state, "QUARANTINED");
    assert.equal(fedB._directoryPeers.get(idB.hubId).peeringHealthScore, 0);

    const snapAfter = fedB.getDirectoryPeersSnapshot({ requesterHubId: idA.hubId });
    assert.equal(snapAfter.peers.some((p) => p.hubId === idB.hubId), false, "Quarantined peer must be excluded from directory peers");

    // 5. Clean leave restores standalone mode
    const left = await fedA.leaveFederation({ directoryUrl: dirUrl, persist: false, actor: "founder" });
    assert.equal(left.mode, "standalone");
    assert.equal(fedA.getFederationStatus().federated, undefined);
    assert.equal(fedA.getFederationStatus().mode, "standalone");
  } finally {
    if (sdkClient) sdkClient.close();
    if (nodeTunnel) nodeTunnel.revokeAll("test_done");
    fedA.shutdown();
    fedB.shutdown();
    await new Promise((r) => srvB.close(r));
    await relayA.stop();
    await relayB.stop();
    runtimeConfig.clearOverridesForTest();
  }
});
