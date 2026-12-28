"use strict";

/**
 * Generates docs/conformance/rrm1-vectors.json directly from redrelay-sdk's
 * authoritative mesh-crypto.js and webrtc-transport.js implementations.
 *
 * Run: node scripts/generate-rrm1-vectors.js
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const meshCrypto = require("../redrelay-sdk/src/mesh-crypto");
const webrtcTransport = require("../redrelay-sdk/src/webrtc-transport");

function buildVectors() {
  const clientPrivHex = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
  const nodePrivHex = "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40";
  const hubPrivHex = "4142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60";

  const clientPub = meshCrypto.x25519PublicKeyFromPrivate(clientPrivHex);
  const nodePub = meshCrypto.x25519PublicKeyFromPrivate(nodePrivHex);
  const clientPubHex = clientPub.toString("hex");
  const nodePubHex = nodePub.toString("hex");

  const routeId = "00112233445566778899aabbccddeeff";
  const sessionId = "ms_conformance_01";
  const sharedSecret = meshCrypto.computeX25519SharedSecret(clientPrivHex, nodePub);
  const salt = crypto.createHash("sha256").update(routeId + ":" + sessionId, "utf8").digest();
  const keys = meshCrypto.deriveSessionKeys({ sharedSecret, routeId, sessionId });

  const clientConfirmTagHex = meshCrypto.computeHandshakeConfirmTag({
    confirmKey: keys.confirmKey,
    routeId,
    sessionId,
    clientEphemeralPubKey: clientPubHex,
    targetNodePubKey: nodePubHex,
    role: "client"
  });
  const nodeReadyTagHex = meshCrypto.computeHandshakeConfirmTag({
    confirmKey: keys.confirmKey,
    routeId,
    sessionId,
    clientEphemeralPubKey: clientPubHex,
    targetNodePubKey: nodePubHex,
    role: "node"
  });

  // Hub Ed25519 keypair from deterministic 32-byte seed
  const hubPrivKeyObj = meshCrypto.loadEd25519PrivateKey(hubPrivHex);
  const hubPubKeyObj = crypto.createPublicKey(hubPrivKeyObj);
  const hubPubSpki = hubPubKeyObj.export({ type: "spki", format: "der" });
  const hubPubHex = hubPubSpki.subarray(hubPubSpki.length - 32).toString("hex");
  const hubPubPem = hubPubKeyObj.export({ type: "spki", format: "pem" }).toString("utf8");

  const nowSec = 1750000000;
  const signedGrant = meshCrypto.signRelaySessionGrant({
    jti: "mg_conformance_0001",
    sessionId,
    routeId,
    clientEphemeralPubKey: clientPubHex,
    targetNodePubKey: nodePubHex,
    db: 2,
    allowedDbs: [0, 2],
    permissions: "readwrite",
    keyPrefix: "app:",
    rateLimitPerMin: 3000,
    relayId: "rly_eu_central",
    relayPolicy: "auto",
    epoch: 1,
    iat: nowSec,
    exp: nowSec + 30,
    clientDtlsFingerprint: "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
    targetDtlsFingerprint: "11:22:33:44:55:66:77:88:99:00:aa:bb:cc:dd:ee:ff:11:22:33:44:55:66:77:88:99:00:aa:bb:cc:dd:ee:ff"
  }, hubPrivHex, { nowSec, ttlSec: 30 });

  // WebRTC signal envelope canonical signature vector
  const sdp = [
    "v=0",
    "o=- 123456789 2 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=fingerprint:sha-256 11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel"
  ].join("\r\n");
  const normalizedFp = meshCrypto.extractDtlsFingerprintFromSdp(sdp);
  const sdpSha256 = crypto.createHash("sha256").update(sdp, "utf8").digest("hex");
  const signalEnvelope = {
    type: "webrtc_answer",
    sessionId,
    routeId,
    from: "node",
    dtlsFingerprint: normalizedFp,
    sdpSha256,
    iat: nowSec,
    exp: nowSec + meshCrypto.WEBRTC_SIGNAL_TTL_SEC
  };
  const signalCanonical = meshCrypto.canonicalJson(signalEnvelope);
  const signalSigningInput = Buffer.from(meshCrypto.WEBRTC_SIGNAL_DOMAIN_PREFIX + signalCanonical, "utf8");
  const signalSig = crypto.sign(null, signalSigningInput, hubPrivKeyObj).toString("base64url");

  // AES-256-GCM frames & padding buckets
  const epoch = 1;
  const seqNo = 1n;
  const plaintextUtf8 = '{"cmd":["SET","conformance:key","hello-world"],"id":"req_1"}';
  const plaintextBuf = Buffer.from(plaintextUtf8, "utf8");
  const paddedBuf = meshCrypto.padPayload(plaintextBuf, { deterministicZeroPad: true });
  const dataNonce = meshCrypto.buildNonce(meshCrypto.DIR_C2N, epoch, seqNo);
  const dataAad = meshCrypto.buildAad(routeId, meshCrypto.DIR_C2N, seqNo);
  const dataFrame = meshCrypto.encryptFrame({
    key: keys.c2nKey,
    routeId,
    direction: meshCrypto.DIR_C2N,
    epoch,
    seqNo,
    plaintext: plaintextBuf,
    flags: meshCrypto.FLAG_DATA,
    deterministicZeroPad: true
  });

  const hsKey = meshCrypto.hkdfSha256(
    sharedSecret,
    crypto.createHash("sha256").update(routeId + ":handshake", "utf8").digest(),
    Buffer.from("redrelay-mesh-v1:handshake", "utf8"),
    32
  );
  const hsPlaintext = '{"type":"mesh_handshake","sessionId":"ms_conformance_01"}';
  const hsNonce = meshCrypto.buildNonce(meshCrypto.DIR_C2N, epoch, 1n);
  const hsAad = meshCrypto.buildAad(routeId, meshCrypto.DIR_C2N, 1n, clientPubHex);
  const hsFrame = meshCrypto.encryptFrame({
    key: hsKey,
    routeId,
    direction: meshCrypto.DIR_C2N,
    epoch,
    seqNo: 1n,
    plaintext: Buffer.from(hsPlaintext, "utf8"),
    flags: meshCrypto.FLAG_HANDSHAKE,
    clientEphemeralPubKey: clientPubHex,
    deterministicZeroPad: true
  });

  const bucketCases = [0, 10, 252, 253, 1020, 1021, 4092, 4093, 16380, 16381, 20000].map((rawLen) => ({
    rawPayloadLen: rawLen,
    paddedBucketBytes: meshCrypto.selectPaddingBucket(4 + rawLen)
  }));

  // 14 KB WebRTC SCTP chunking / reassembly vectors
  const smallRaw = Buffer.alloc(64);
  for (let i = 0; i < smallRaw.length; i++) smallRaw[i] = (i * 7 + 3) & 0xff;
  const smallPackets = webrtcTransport.encodeChunkedFrames(smallRaw, 0x01020304);

  const largeRaw = Buffer.alloc(30000);
  for (let i = 0; i < largeRaw.length; i++) largeRaw[i] = (i * 13 + 5) & 0xff;
  const largeMsgId = 0x1a2b3c4d;
  const largePackets = webrtcTransport.encodeChunkedFrames(largeRaw, largeMsgId);

  return {
    version: "1.0.0",
    protocol: "RRM1",
    generatedFrom: "redrelay-sdk/src/mesh-crypto.js",
    x25519Hkdf: {
      clientPrivHex,
      clientPubHex,
      nodePrivHex,
      nodePubHex,
      lowOrderZeroPubHex: "00".repeat(32),
      routeId,
      sessionId,
      sharedSecretHex: sharedSecret.toString("hex"),
      saltHex: salt.toString("hex"),
      c2nKeyHex: keys.c2nKey.toString("hex"),
      n2cKeyHex: keys.n2cKey.toString("hex"),
      confirmKeyHex: keys.confirmKey.toString("hex"),
      clientConfirmTagHex,
      nodeReadyTagHex
    },
    ed25519Grant: {
      hubPrivHex,
      hubPubHex,
      hubPubPem,
      nowSec,
      domainPrefix: meshCrypto.GRANT_DOMAIN_PREFIX,
      grant: signedGrant.grant,
      grantCanonical: signedGrant.canonical,
      signingInputHex: Buffer.from(meshCrypto.GRANT_DOMAIN_PREFIX + signedGrant.canonical, "utf8").toString("hex"),
      grantSignatureB64u: signedGrant.signature
    },
    webrtcSignalEnvelope: {
      domainPrefix: meshCrypto.WEBRTC_SIGNAL_DOMAIN_PREFIX,
      sdp,
      expectedFingerprint: normalizedFp,
      sdpSha256,
      nowSec,
      envelope: signalEnvelope,
      canonical: signalCanonical,
      signingInputHex: signalSigningInput.toString("hex"),
      signatureB64u: signalSig
    },
    aesGcmFrame: {
      routeId,
      epoch,
      directionC2N: meshCrypto.DIR_C2N,
      directionN2C: meshCrypto.DIR_N2C,
      seqNo: 1,
      c2nKeyHex: keys.c2nKey.toString("hex"),
      nonceHex: dataNonce.toString("hex"),
      aadHex: dataAad.toString("hex"),
      plaintextUtf8,
      plaintextHex: plaintextBuf.toString("hex"),
      paddedHex: paddedBuf.toString("hex"),
      frameHex: dataFrame.toString("hex"),
      handshake: {
        handshakeKeyHex: hsKey.toString("hex"),
        clientEphemeralPubHex: clientPubHex,
        nonceHex: hsNonce.toString("hex"),
        aadHex: hsAad.toString("hex"),
        plaintextUtf8: hsPlaintext,
        frameHex: hsFrame.toString("hex")
      },
      bucketCases
    },
    webrtcChunking: {
      channelLabel: webrtcTransport.DATA_CHANNEL_LABEL,
      maxSctpMessageBytes: webrtcTransport.MAX_SCTP_MESSAGE_BYTES,
      chunkHeaderBytes: webrtcTransport.CHUNK_HEADER_BYTES,
      maxChunkPayloadBytes: webrtcTransport.MAX_CHUNK_PAYLOAD_BYTES,
      smallRawHex: smallRaw.toString("hex"),
      smallPacketsHex: smallPackets.map((p) => p.toString("hex")),
      largeMsgId,
      largeRawSha256Hex: crypto.createHash("sha256").update(largeRaw).digest("hex"),
      largeRawLen: largeRaw.length,
      largePacketsHex: largePackets.map((p) => p.toString("hex"))
    }
  };
}

if (require.main === module) {
  const outPath = path.join(__dirname, "..", "docs", "conformance", "rrm1-vectors.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const vectors = buildVectors();
  fs.writeFileSync(outPath, JSON.stringify(vectors, null, 2) + "\n", "utf8");
  console.log("Wrote " + outPath + " (" + fs.statSync(outPath).size + " bytes)");
}

module.exports = { buildVectors };
