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

const { MeshClient, meshCrypto } = require("../src/index");
const { EdgeRelay } = require("../../redrelay/src/edge-relay");
const { MeshTunnelClient } = require("../../redrelay/src/mesh-tunnel-client");

test("SDK MeshClient sends pipeline() in a SINGLE encrypted padded binary frame", async () => {
  const hubKeys = meshCrypto.generateEd25519KeyPair();
  const relay = new EdgeRelay({ relayId: "rly_sdk_test", port: 0, host: "127.0.0.1" });
  const rStats = await relay.start();

  const forwardedToNodeSizes = [];
  const origAttach = relay._attachSocket.bind(relay);
  relay._attachSocket = function (ws, routeId, sideHint, hopToken) {
    if (sideHint === "a") {
      ws.on("message", (buf, isBin) => { if (isBin) forwardedToNodeSizes.push(buf.length); });
    }
    return origAttach(ws, routeId, sideHint, hopToken);
  };

  const redisMgr = {
    async execCommand(_db, cmd) { return { result: "OK:" + cmd[0], ms: 0.1 }; },
    async execPipeline(_db, cmds) {
      return { results: cmds.map((c, i) => "R" + i + ":" + c[0]), succeeded: cmds.length, failed: 0, ms: 0.2 };
    }
  };

  const nodeTunnel = new MeshTunnelClient({ nodeId: "nd_sdk_1", nodeSecret: "s" }, redisMgr, {
    hubPublicKey: hubKeys.publicKeyPem,
    signingSecret: "s"
  });
  const sdk = new MeshClient({ hubPublicKey: hubKeys.publicKeyPem, relayPolicy: "auto" });

  try {
    const routeId = meshCrypto.generateRouteId();
    const sessionId = "ms_sdk_pipe_1";
    const signed = meshCrypto.signRelaySessionGrant({
      sessionId, routeId,
      clientEphemeralPubKey: sdk.keyPair.publicKeyHex,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      db: 0, allowedDbs: [0], permissions: "readwrite", relayId: "rly_sdk_test", relayPolicy: "auto", epoch: 1
    }, hubKeys.privateKey);

    nodeTunnel.connectRoute({
      routeId, logicalRouteId: routeId, relayId: "rly_sdk_test",
      relayEndpoint: rStats.endpoint, epoch: 1, sessionId
    });

    await sdk.connectWithPlan({
      sessionId, routeId, epoch: 1,
      hubPublicKeyPem: hubKeys.publicKeyPem,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      grant: signed.grant, signature: signed.signature,
      tiers: [{ tier: 3, mode: "regional_relay", relay: { relayId: "rly_sdk_test", endpoints: { wss: rStats.endpoint } } }]
    });

    const framesBefore = forwardedToNodeSizes.length;
    const pipeOut = await sdk.sendPipeline([
      ["SET", "a", "1"],
      ["SET", "b", "2"],
      ["SET", "c", "3"],
      ["GET", "a"],
      ["GET", "b"]
    ]);
    assert.equal(pipeOut.results.length, 5);
    assert.equal(forwardedToNodeSizes.length - framesBefore, 1, "Entire pipeline MUST fit in 1 encrypted frame!");
  } finally {
    sdk.close();
    nodeTunnel.revokeAll("done");
    await relay.stop();
  }
});
