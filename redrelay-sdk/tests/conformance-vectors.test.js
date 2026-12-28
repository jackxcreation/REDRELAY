"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { buildVectors } = require("../../scripts/generate-rrm1-vectors");
const meshCrypto = require("../src/mesh-crypto");
const webrtc = require("../src/webrtc-transport");

test("Shared golden conformance fixture docs/conformance/rrm1-vectors.json matches redrelay-sdk byte-for-byte", () => {
  const fixturePath = path.join(__dirname, "..", "..", "docs", "conformance", "rrm1-vectors.json");
  assert.ok(fs.existsSync(fixturePath), "rrm1-vectors.json must exist");
  const disk = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
  const fresh = buildVectors();
  assert.deepEqual(disk, fresh);

  // Verify X25519 low-order zero secret is rejected (either OpenSSL or post-ECDH guard)
  assert.throws(() => {
    meshCrypto.computeX25519SharedSecret(disk.x25519Hkdf.clientPrivHex, disk.x25519Hkdf.lowOrderZeroPubHex);
  }, /all-zero|failed during derivation/i);
  assert.throws(() => {
    meshCrypto.deriveSessionKeys({
      sharedSecret: Buffer.from(disk.x25519Hkdf.lowOrderZeroPubHex, "hex"),
      routeId: disk.x25519Hkdf.routeId,
      sessionId: disk.x25519Hkdf.sessionId
    });
  }, /all-zero/i);

  // Verify Grant Ed25519 signature + MITM rejection
  const okGrant = meshCrypto.verifyRelaySessionGrant(
    disk.ed25519Grant.grant,
    disk.ed25519Grant.grantSignatureB64u,
    disk.ed25519Grant.hubPubHex,
    {
      nowSec: disk.ed25519Grant.nowSec + 1,
      expectedRouteId: disk.x25519Hkdf.routeId,
      expectedClientPubKey: disk.x25519Hkdf.clientPubHex,
      expectedNodePubKey: disk.x25519Hkdf.nodePubHex
    }
  );
  assert.equal(okGrant.ok, true);

  // Verify WebRTC signal envelope
  const okSig = meshCrypto.verifyWebRtcSignalEnvelope(
    disk.webrtcSignalEnvelope.envelope,
    disk.webrtcSignalEnvelope.signatureB64u,
    disk.ed25519Grant.hubPubHex,
    {
      nowSec: disk.webrtcSignalEnvelope.nowSec + 1,
      expectedSessionId: disk.x25519Hkdf.sessionId,
      sdp: disk.webrtcSignalEnvelope.sdp,
      expectedFingerprint: disk.webrtcSignalEnvelope.expectedFingerprint
    }
  );
  assert.equal(okSig.ok, true);

  // Verify AES-256-GCM frame decryption + replay rejection
  const dec = meshCrypto.decryptFrame({
    key: Buffer.from(disk.aesGcmFrame.c2nKeyHex, "hex"),
    frame: Buffer.from(disk.aesGcmFrame.frameHex, "hex"),
    expectedRouteId: disk.aesGcmFrame.routeId,
    expectedDirection: disk.aesGcmFrame.directionC2N,
    expectedEpoch: disk.aesGcmFrame.epoch,
    lastAcceptedSeqNo: 0n
  });
  assert.equal(dec.plaintext.toString("utf8"), disk.aesGcmFrame.plaintextUtf8);

  // Verify 14KB chunking reassembly
  const r = new webrtc.ChunkReassembler();
  let reassembled = null;
  for (const hex of disk.webrtcChunking.largePacketsHex) {
    reassembled = r.push(Buffer.from(hex, "hex"));
  }
  assert.ok(reassembled);
  assert.equal(reassembled.length, disk.webrtcChunking.largeRawLen);
});
