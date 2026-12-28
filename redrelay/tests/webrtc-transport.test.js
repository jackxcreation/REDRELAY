"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
const Module = require("module");
const localNm = path.resolve(__dirname, "..", "node_modules");
if (!String(process.env.NODE_PATH || "").includes(localNm)) {
  process.env.NODE_PATH = process.env.NODE_PATH ? (localNm + path.delimiter + process.env.NODE_PATH) : localNm;
  Module._initPaths();
}

const meshCrypto = require("../src/mesh-crypto");
const { MeshTunnelClient } = require("../src/mesh-tunnel-client");
const {
  WebRtcTransportAdapter,
  encodeChunkedFrames,
  ChunkReassembler,
  MAX_SCTP_MESSAGE_BYTES
} = require("../src/webrtc-transport");
const { MeshClient } = require("../../redrelay-sdk/src/mesh-client");

test("14KB SCTP chunking round-trips >60KB frames including out-of-order delivery", () => {
  const big = crypto.randomBytes(65536);
  const packets = encodeChunkedFrames(big, 42);
  assert.ok(packets.length >= 5);
  for (const p of packets) {
    assert.ok(p.length <= MAX_SCTP_MESSAGE_BYTES, "Chunk exceeded 14KB SCTP limit: " + p.length);
  }
  const r = new ChunkReassembler();
  // Deliver out-of-order
  const shuffled = packets.slice().reverse();
  let assembled = null;
  for (const p of shuffled) {
    const out = r.push(p);
    if (out) assembled = out;
  }
  assert.deepEqual(assembled, big);
});

test("Real werift <-> werift WebRTC DataChannel runs RRM1 SET/GET and 250-key chunked pipeline()", async () => {
  const hubKeys = meshCrypto.generateEd25519KeyPair();
  const store = new Map();
  const execSingle = (cmd) => {
    const op = String(cmd[0]).toUpperCase();
    if (op === "SET") { store.set(String(cmd[1]), String(cmd[2])); return "OK"; }
    if (op === "GET") return store.has(String(cmd[1])) ? store.get(String(cmd[1])) : null;
    return "OK";
  };
  const redisMgr = {
    async execCommand(_db, cmd) { return { result: execSingle(cmd), ms: 0.1 }; },
    async execPipeline(_db, cmds) {
      return { results: cmds.map(execSingle), succeeded: cmds.length, failed: 0, ms: 0.5 };
    }
  };

  let nodeTunnel;
  let sdkClient;
  const routeId = meshCrypto.generateRouteId();
  const sessionId = "ms_rtc_e2e_1";

  nodeTunnel = new MeshTunnelClient({ nodeId: "nd_rtc_1", nodeSecret: "sec" }, redisMgr, {
    hubPublicKey: hubKeys.publicKeyPem,
    signingSecret: "sec",
    onControlEvent: (ev) => {
      if (ev.type === "webrtc_answer" || ev.type === "webrtc_ice") {
        // Hub signaling stamps & signs DTLS fingerprint envelope for answer
        if (ev.type === "webrtc_answer") {
          const sdp = ev.sdp;
          const fp = meshCrypto.extractDtlsFingerprintFromSdp(sdp);
          const env = {
            type: "webrtc_answer", sessionId, routeId, from: "node",
            dtlsFingerprint: fp,
            sdpSha256: crypto.createHash("sha256").update(sdp, "utf8").digest("hex"),
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 15
          };
          const sig = crypto.sign(null, Buffer.from(meshCrypto.WEBRTC_SIGNAL_DOMAIN_PREFIX + meshCrypto.canonicalJson(env), "utf8"), hubKeys.privateKey).toString("base64url");
          sdkClient.handleWebRtcSignal({ ...ev, envelope: env, envelopeSignature: sig });
        } else {
          sdkClient.handleWebRtcSignal(ev);
        }
      }
    }
  });

  sdkClient = new MeshClient({
    hubPublicKey: hubKeys.publicKeyPem,
    relayPolicy: "auto",
    silent: true,
    sendSignal: (sig) => {
      if (sig.type === "webrtc_offer") {
        const sdp = sig.sdp;
        const fp = meshCrypto.extractDtlsFingerprintFromSdp(sdp);
        const env = {
          type: "webrtc_offer", sessionId, routeId, from: "client",
          dtlsFingerprint: fp,
          sdpSha256: crypto.createHash("sha256").update(sdp, "utf8").digest("hex"),
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 15
        };
        const sigStr = crypto.sign(null, Buffer.from(meshCrypto.WEBRTC_SIGNAL_DOMAIN_PREFIX + meshCrypto.canonicalJson(env), "utf8"), hubKeys.privateKey).toString("base64url");
        nodeTunnel.handleWebRtcSignal({ ...sig, sessionId, routeId, dtlsFingerprint: fp, envelope: env, envelopeSignature: sigStr, stunUrls: [] }).catch(() => {});
      } else if (sig.type === "webrtc_ice") {
        nodeTunnel.handleWebRtcSignal({ ...sig, sessionId, routeId }).catch(() => {});
      }
    }
  });

  try {
    const signed = meshCrypto.signRelaySessionGrant({
      sessionId, routeId,
      clientEphemeralPubKey: sdkClient.keyPair.publicKeyHex,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      db: 0, allowedDbs: [0], permissions: "readwrite", relayId: "p2p_webrtc", relayPolicy: "auto", epoch: 1
    }, hubKeys.privateKey);

    const conn = await sdkClient.connectWithPlan({
      sessionId, routeId, epoch: 1,
      hubPublicKeyPem: hubKeys.publicKeyPem,
      targetNodePubKey: nodeTunnel.getPublicKeyHex(),
      grant: signed.grant, signature: signed.signature,
      tiers: [
        { tier: 2, mode: "p2p_webrtc", stunServers: [], iceTimeoutMs: 4000 },
        { tier: 4, mode: "hub_fallback" }
      ]
    });

    assert.equal(conn.tier, 2);
    assert.equal(sdkClient.activeTransportTier, "TIER2_WEBRTC_P2P");

    assert.equal((await sdkClient.sendCommand(["SET", "rtc:hello", "world"])).result, "OK");
    assert.equal((await sdkClient.sendCommand(["GET", "rtc:hello"])).result, "world");

    // 250-key pipeline (> 14KB encrypted frame -> exercises real SCTP chunking + reassembly!)
    const bigPipe = [];
    for (let i = 0; i < 250; i++) {
      bigPipe.push(["SET", "bulk:key:" + String(i).padStart(4, "0"), "value_payload_padding_" + "X".repeat(60) + "_" + i]);
    }
    const pipeOut = await sdkClient.sendPipeline(bigPipe, { timeoutMs: 5000 });
    assert.equal(pipeOut.results.length, 250);
    assert.equal(pipeOut.results.every((r) => r === "OK"), true);
    assert.equal(store.get("bulk:key:0249"), "value_payload_padding_" + "X".repeat(60) + "_249");
  } finally {
    sdkClient.close();
    nodeTunnel.revokeAll("test_done");
  }
});

test("DTLS fingerprint mismatch / tampered SDP is strictly rejected", async () => {
  const hubKeys = meshCrypto.generateEd25519KeyPair();
  const realFp = "aa:" .repeat(31) + "aa";
  const fakeFp = "bb:".repeat(31) + "bb";
  const fakeSdp = "v=0\r\na=fingerprint:sha-256 " + fakeFp.toUpperCase() + "\r\n";

  const adapter = new WebRtcTransportAdapter({
    hubPublicKey: hubKeys.publicKeyPem,
    sessionId: "ms_dtls_tamper",
    expectedRemoteFingerprint: realFp
  });

  try {
    await assert.rejects(
      () => adapter.acceptOffer({ sdp: fakeSdp }),
      (err) => err.code === "MITM_DTLS_MISMATCH"
    );
  } finally {
    adapter.close("done");
  }
});
