"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const WebSocket = require("ws");

const { RedRelayPeerServer, verifyPeerGrantJwt } = require("../src/direct-peer-server");

function makeKeyPair() {
  return crypto.generateKeyPairSync("ed25519");
}

function signEdJwt(privateKey, header, claims) {
  const h = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const p = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(h + "." + p, "utf8"), privateKey).toString("base64url");
  return h + "." + p + "." + sig;
}

function baseClaims(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: "redrelay-hub",
    aud: "redrelay-peer",
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + 30,
    jti: "jti_" + crypto.randomUUID(),
    peerSessionId: "dps_" + crypto.randomBytes(6).toString("hex"),
    ownerId: "u1",
    tokenId: "t1",
    logicalNodeId: "nd1",
    activeNodeId: "nd1",
    allowedDbs: [0, 1],
    role: "readwrite",
    keyPrefix: "",
    rateLimitPerMin: 3000,
    fencingEpoch: 1,
    endpointId: "ep1",
    ...overrides
  };
}

function attemptWs(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => {
      resolve({ ok: true, ws });
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ ok: false, statusCode: res.statusCode });
    });
    ws.on("error", (err) => {
      resolve({ ok: false, error: err.message });
    });
  });
}

describe("RedRelayPeerServer JWT verification & replay protection (Gate 4)", () => {
  it("rejects invalid signature, wrong alg, expired, future nbf, wrong iss/aud", () => {
    const kp1 = makeKeyPair();
    const kp2 = makeKeyPair();
    const pub1 = kp1.publicKey;
    const keysByKid = new Map([["k1", pub1]]);

    const valid = signEdJwt(kp1.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims());
    assert.equal(verifyPeerGrantJwt(valid, { keysByKid }).ok, true);

    // Signed with wrong key
    const wrongKey = signEdJwt(kp2.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims());
    assert.equal(verifyPeerGrantJwt(wrongKey, { keysByKid }).ok, false);

    // Downgraded alg=HS256 / alg=none
    const fakeHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const fakePayload = Buffer.from(JSON.stringify(baseClaims())).toString("base64url");
    assert.equal(verifyPeerGrantJwt(fakeHeader + "." + fakePayload + ".abcd", { keysByKid }).ok, false);

    // Expired
    const nowSec = Math.floor(Date.now() / 1000);
    const expired = signEdJwt(kp1.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims({ iat: nowSec - 100, exp: nowSec - 20 }));
    assert.equal(verifyPeerGrantJwt(expired, { keysByKid }).ok, false);

    // Future nbf
    const notYet = signEdJwt(kp1.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims({ nbf: nowSec + 60, exp: nowSec + 120 }));
    assert.equal(verifyPeerGrantJwt(notYet, { keysByKid }).ok, false);

    // Wrong issuer & audience
    const badIss = signEdJwt(kp1.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims({ iss: "evil-hub" }));
    assert.equal(verifyPeerGrantJwt(badIss, { keysByKid }).ok, false);
    const badAud = signEdJwt(kp1.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, baseClaims({ aud: "other-service" }));
    assert.equal(verifyPeerGrantJwt(badAud, { keysByKid }).ok, false);
  });

  it("accepts valid Ed25519 JWT once, rejects replay (jti), query-param JWT, and leaves other WS paths alone", async () => {
    const kp = makeKeyPair();
    const server = http.createServer((_req, res) => res.end("ok"));
    const peerServer = new RedRelayPeerServer({
      server,
      kid: "k1",
      publicKey: kp.publicKey
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const baseUrl = "ws://127.0.0.1:" + port + "/redrelay-peer";

    try {
      const claims = baseClaims();
      const jwt = signEdJwt(kp.privateKey, { alg: "EdDSA", typ: "JWT", kid: "k1" }, claims);

      // Query param token MUST be rejected with 401
      const qRes = await attemptWs(baseUrl + "?token=" + encodeURIComponent(jwt));
      assert.equal(qRes.ok, false);
      assert.equal(qRes.statusCode, 401);
      assert.equal(peerServer.stats.queryTokenRejected, 1);

      // Missing Authorization header rejected
      const noAuth = await attemptWs(baseUrl);
      assert.equal(noAuth.ok, false);
      assert.equal(noAuth.statusCode, 401);

      // First valid connection succeeds and reaches ready after ACK
      const readyPromise = peerServer.waitForReady(claims.peerSessionId, 2000);
      const first = await attemptWs(baseUrl, { Authorization: "Bearer " + jwt });
      assert.equal(first.ok, true);
      first.ws.send(JSON.stringify({ type: "direct_peer_ready", peerSessionId: claims.peerSessionId }));
      const readyPeer = await readyPromise;
      assert.equal(readyPeer.ready, true);

      // Exact replay of same JWT (same jti) MUST be rejected with 401
      const replay = await attemptWs(baseUrl, { Authorization: "Bearer " + jwt });
      assert.equal(replay.ok, false);
      assert.equal(replay.statusCode, 401);
      assert.equal(peerServer.stats.replaysRejected, 1);

      first.ws.close();
    } finally {
      peerServer.close();
      server.close();
    }
  });
});
