"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const WebSocket = require("ws");

const mc = require("../src/mesh-crypto");
const { EdgeRelay } = require("../src/edge-relay");

// Shared golden test vectors verified identically in android-app/.../MeshCryptoTest.kt
const VECTOR = {
  cPrivHex: "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
  nPrivHex: "2122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f40",
  cPubHex: "07a37cbc142093c8b755dc1b10e86cb426374ad16aa853ed0bdfc0b2b86d1c7c",
  nPubHex: "5869aff450549732cbaaed5e5df9b30a6da31cb0e5742bad5ad4a1a768f1a67b",
  ssHex: "a84dc7c3c8f058b1b2dc4cd1e9b5dc0a7987f88b6a9564cde3391fc421159e77",
  c2nKeyHex: "64c5e27c0d84a231da146194e654a1a0ba86093404f626bc716005ab7412e384",
  n2cKeyHex: "0ae10e2d46a26f96687ed176e6b908d749ee72b40a0f1a73cc7669a1dc916554",
  confirmKeyHex: "e0eefff39c48395f822083a6c307c4185f3af2990c351af232610688ac9ed3d3",
  hubSeedHex: "a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebfc0",
  hubPubHex: "0b47823e71095dd59be78ac271c576ef389f87b64561ab07cf9a4ebcd02d2041",
  grantSig: "ZJqNb2-7aLSD-8wAZn6k-EGtLOoYsot-8GU21LX75YZq1vnDA3xStUkpx7wN8fIhtSsJSOYFvtJwCm2XYbT9Aw",
  confirmTag: "49e166cf96dba195771c3214ec00a6de15f0a1ae589b9a0319f4f87dc009f43f",
  routeId: "00112233445566778899aabbccddeeff",
  sessionId: "ms_vector_test_01",
  frameHex: "52524d31010100112233445566778899aabbccddeeff010000010000000000000001f97be5763c4f21d6c0d19f1beb3b40f8dad41b8c5757353b6f07099c030e64d62a7a217af65e3f4a43a12e01df05ba0ec7d2ec60105f0f1a663bdd8b91e18636215f242751fcd7b5fdff4db7dc32419b0c1a0d9217965360396ceccc455fd6506890afbdd0513b95e71277e3b8af3c1a5949891a3098ae43b8651dfa7caa7a88f99b828588c08744e3cf2d3d0a354da45bbc4834567385059b980067f15c44eee33a10818b0c5a2ed49bbab26370518defb285fafbb9b7ae3429a8932e73dfe93a9d111df3b50d6d85289659e34afbc138ea830645b08e562aa95c0a268becf0570614d1346e30b4d208c35b023d0594e5974f0b80a4aa06625d6673317f5ea951eafa3aa46bf8407069b4d957cc3c87"
};

test("mesh-crypto golden vectors match byte-for-byte (cross-compatible with MeshCrypto.kt)", () => {
  const cPub = mc.x25519PublicKeyFromPrivate(VECTOR.cPrivHex);
  const nPub = mc.x25519PublicKeyFromPrivate(VECTOR.nPrivHex);
  assert.equal(cPub.toString("hex"), VECTOR.cPubHex);
  assert.equal(nPub.toString("hex"), VECTOR.nPubHex);

  const ss1 = mc.computeX25519SharedSecret(VECTOR.cPrivHex, VECTOR.nPubHex);
  const ss2 = mc.computeX25519SharedSecret(VECTOR.nPrivHex, VECTOR.cPubHex);
  assert.equal(ss1.toString("hex"), VECTOR.ssHex);
  assert.equal(ss2.toString("hex"), VECTOR.ssHex);

  const keys = mc.deriveSessionKeys({ sharedSecret: ss1, routeId: VECTOR.routeId, sessionId: VECTOR.sessionId });
  assert.equal(keys.c2nKey.toString("hex"), VECTOR.c2nKeyHex);
  assert.equal(keys.n2cKey.toString("hex"), VECTOR.n2cKeyHex);
  assert.equal(keys.confirmKey.toString("hex"), VECTOR.confirmKeyHex);

  const hubPriv = mc.loadEd25519PrivateKey(Buffer.from(VECTOR.hubSeedHex, "hex"));
  const signed = mc.signRelaySessionGrant({
    jti: "mg_vec_01", sessionId: VECTOR.sessionId, routeId: VECTOR.routeId,
    clientEphemeralPubKey: VECTOR.cPubHex, targetNodePubKey: VECTOR.nPubHex,
    db: 2, allowedDbs: [0, 2], permissions: "readwrite", keyPrefix: "app:",
    rateLimitPerMin: 1200, relayId: "rly_odisha_1", relayPolicy: "auto", epoch: 1,
    iat: 1700000000, exp: 1700000030
  }, hubPriv, { nowSec: 1700000000 });
  assert.equal(signed.signature, VECTOR.grantSig);

  const v = mc.verifyRelaySessionGrant(signed.grant, VECTOR.grantSig, VECTOR.hubPubHex, {
    expectedRouteId: VECTOR.routeId, expectedClientPubKey: VECTOR.cPubHex, expectedNodePubKey: VECTOR.nPubHex, nowSec: 1700000010
  });
  assert.equal(v.ok, true);

  const encFrame = mc.encryptFrame({
    key: keys.c2nKey, routeId: VECTOR.routeId, direction: mc.DIR_C2N, epoch: 1, seqNo: 1n,
    plaintext: Buffer.from('{"cmd":["SET","vector:k","hello_mesh"]}', "utf8"),
    flags: mc.FLAG_DATA, deterministicZeroPad: true
  });
  assert.equal(encFrame.toString("hex"), VECTOR.frameHex);

  const dec = mc.decryptFrame({
    key: keys.c2nKey, frame: Buffer.from(VECTOR.frameHex, "hex"),
    expectedRouteId: VECTOR.routeId, expectedDirection: mc.DIR_C2N, expectedEpoch: 1, lastAcceptedSeqNo: 0n
  });
  assert.equal(dec.plaintext.toString("utf8"), '{"cmd":["SET","vector:k","hello_mesh"]}');

  assert.equal(mc.computeHandshakeConfirmTag({
    confirmKey: keys.confirmKey, routeId: VECTOR.routeId, sessionId: VECTOR.sessionId,
    clientEphemeralPubKey: VECTOR.cPubHex, targetNodePubKey: VECTOR.nPubHex, role: "node"
  }), VECTOR.confirmTag);
});

test("mesh-crypto padding buckets, AAD tampering, and strict monotonic replay protection", () => {
  assert.equal(mc.selectPaddingBucket(20), 256);
  assert.equal(mc.selectPaddingBucket(300), 1024);
  assert.equal(mc.selectPaddingBucket(2000), 4096);
  assert.equal(mc.selectPaddingBucket(9000), 16384);
  assert.equal(mc.selectPaddingBucket(20000), 20480);

  const cKp = mc.generateX25519KeyPair();
  const nKp = mc.generateX25519KeyPair();
  const ss = mc.computeX25519SharedSecret(cKp.privateKey, nKp.publicKey);
  const routeId = mc.generateRouteId();
  const client = new mc.MeshSession({ role: "client", routeId, sessionId: "s1", sharedSecret: ss });
  const node = new mc.MeshSession({ role: "node", routeId, sessionId: "s1", sharedSecret: ss });

  const f1 = client.encryptJson({ cmd: ["GET", "a"] });
  const f2 = client.encryptJson({ cmd: ["SET", "b", "c"] });
  assert.equal(f1.length, mc.HEADER_BYTES + 256);

  assert.deepEqual(node.decryptJson(f1).payload, { cmd: ["GET", "a"] });
  assert.throws(() => node.decryptJson(f1), { code: "REPLAY_DETECTED" });
  const flipped = Buffer.from(f2);
  flipped[52] ^= 0x80;
  assert.throws(() => node.decryptJson(flipped), { code: "GCM_AUTH_FAIL" });
  // Ensure watermark did NOT advance on failed decryption!
  assert.deepEqual(node.decryptJson(f2).payload, { cmd: ["SET", "b", "c"] });
  // Re-order / replay older seqNo fails
  assert.throws(() => node.decryptJson(f1), { code: "REPLAY_DETECTED" });
});

test("EdgeRelay stateless blind forwarding, frame-size cap, and strict_two_hop Entry->Exit pipe", async () => {
  const entry = new EdgeRelay({ relayId: "r_entry", port: 0, host: "127.0.0.1", maxFrameBytes: 2048 });
  const exit = new EdgeRelay({ relayId: "r_exit", port: 0, host: "127.0.0.1", maxFrameBytes: 2048 });
  const sEntry = await entry.start();
  const sExit = await exit.start();

  const entryRoute = mc.generateRouteId();
  const exitRoute = mc.generateRouteId();
  const hopToken = "ht_" + crypto.randomBytes(6).toString("hex");

  exit.registerRoute(exitRoute, { hopRole: "exit", hopToken });
  entry.registerRoute(entryRoute, { hopRole: "entry", exitRouteId: exitRoute, exitEndpoint: sExit.endpoint, hopToken });

  const nodeWs = new WebSocket(sExit.endpoint + "?routeId=" + exitRoute + "&side=b", { perMessageDeflate: false });
  const clientWs = new WebSocket(sEntry.endpoint + "?routeId=" + entryRoute + "&side=a", { perMessageDeflate: false });

  try {
    await Promise.all([
      new Promise((r) => nodeWs.once("open", r)),
      new Promise((r) => clientWs.once("open", r))
    ]);
    await new Promise((r) => setTimeout(r, 80));

    const payload = crypto.randomBytes(256);
    const receivedByNode = await new Promise((resolve) => {
      nodeWs.once("message", (d) => resolve(Buffer.from(d)));
      clientWs.send(payload, { binary: true });
    });
    assert.deepEqual(receivedByNode, payload);

    // Oversize frame (>2048B) is rejected by relay cap
    const closedPromise = new Promise((resolve) => clientWs.once("close", (code) => resolve(code)));
    clientWs.send(crypto.randomBytes(4096), { binary: true });
    const closeCode = await closedPromise;
    assert.ok(closeCode === 1009 || closeCode === 1006);
  } finally {
    try { clientWs.terminate(); } catch {}
    try { nodeWs.terminate(); } catch {}
    await entry.stop();
    await exit.stop();
  }
});
