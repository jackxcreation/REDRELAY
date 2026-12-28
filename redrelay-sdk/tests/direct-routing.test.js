"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");
const Module = require("node:module");
const localNm = path.resolve(__dirname, "..", "node_modules");
if (!String(process.env.NODE_PATH || "").includes(localNm)) {
  process.env.NODE_PATH = process.env.NODE_PATH ? (localNm + path.delimiter + process.env.NODE_PATH) : localNm;
  Module._initPaths();
}
const WebSocket = require("ws");
const { WebSocketServer } = require("ws");

const { RedRelayClient, RedRelayPeerServer } = require("../src/index");
const { DirectPeerManager } = require("../../redrelay/src/direct-peer-manager");

function createFakeRedisMgr() {
  const store = new Map(); // db -> Map<k, v>
  const sourceTags = [];
  const getDb = (db) => {
    const idx = Number(db || 0);
    if (!store.has(idx)) store.set(idx, new Map());
    return store.get(idx);
  };
  return {
    sourceTags,
    store,
    async execCommand(db, cmdArr, _role, sourceTag) {
      sourceTags.push({ db, cmd: cmdArr[0], sourceTag });
      const d = getDb(db);
      const cu = String(cmdArr[0]).toUpperCase();
      if (cu === "SET") { d.set(String(cmdArr[1]), String(cmdArr[2])); return { result: "OK", ms: 0.2, timings: { redis_ms: 0.2 } }; }
      if (cu === "GET") { return { result: d.get(String(cmdArr[1])) ?? null, ms: 0.1, timings: { redis_ms: 0.1 } }; }
      if (cu === "PING") { return { result: "PONG", ms: 0.1, timings: { redis_ms: 0.1 } }; }
      return { result: null, ms: 0.1, timings: { redis_ms: 0.1 } };
    },
    async execPipeline(db, cmds, _role, sourceTag) {
      const results = [];
      for (const c of cmds) {
        const out = await this.execCommand(db, c, _role, sourceTag);
        results.push(out.result);
      }
      return { results, succeeded: results.length, failed: 0, partialFailure: false, ms: 0.3, timings: { redis_ms: 0.3 } };
    },
    async getRedisSummary() {
      return { usedMemoryBytes: 512000, maxMemoryBytes: 2048000, cpu: { usagePct: 7.5 } };
    }
  };
}

function b64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

// Self-contained Ed25519 grant/JWKS issuer so redrelay-sdk tests never depend
// on central-hub (or mongoose) when CI runs inside redrelay-sdk/.
function createTestDirectGrantIssuer() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const kid = "hub-k1";
  const issuer = "redrelay-hub";
  const audience = "redrelay-peer";
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const publicKeyJwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" };

  return {
    getPublicKeyInfo() {
      return { kid, issuer, audience, publicKeyPem, publicKeyJwk };
    },
    issue({ ownerId, tokenId, directAcceptUrl, allowedDbs, role, keyPrefix, rateLimitPerMin, logicalNodeId, activeNodeId, fencingEpoch }) {
      const nowSec = Math.floor(Date.now() / 1000);
      const endpointId = "ep_" + crypto.randomBytes(8).toString("hex");
      const peerSessionId = "dps_" + crypto.randomBytes(10).toString("hex");
      const claims = {
        iss: issuer,
        aud: audience,
        iat: nowSec,
        nbf: nowSec,
        exp: nowSec + 30,
        jti: crypto.randomBytes(16).toString("hex"),
        peerSessionId,
        ownerId: String(ownerId),
        tokenId: String(tokenId),
        logicalNodeId: String(logicalNodeId),
        activeNodeId: String(activeNodeId),
        allowedDbs,
        role,
        keyPrefix: keyPrefix || "",
        rateLimitPerMin: rateLimitPerMin || 3000,
        fencingEpoch: Number(fencingEpoch || 1),
        endpointId
      };
      const header = { alg: "EdDSA", typ: "JWT", kid };
      const signingInput = b64url(JSON.stringify(header)) + "." + b64url(JSON.stringify(claims));
      const sig = crypto.sign(null, Buffer.from(signingInput, "utf8"), privateKey);
      const token = signingInput + "." + b64url(sig);
      const expiresAt = new Date((nowSec + 30) * 1000).toISOString();

      return {
        endpoint: { endpointId, acceptUrl: directAcceptUrl },
        session: { peerSessionId, allowedDbs, role, keyPrefix: keyPrefix || "", rateLimitPerMin: claims.rateLimitPerMin },
        grant: { token, expiresAt, claims },
        connectFrame: {
          type: "direct_peer_connect",
          peerSessionId,
          endpointId,
          acceptUrl: directAcceptUrl,
          jwt: token,
          kid,
          expiresAt,
          grant: {
            peerSessionId,
            ownerId: claims.ownerId,
            tokenId: claims.tokenId,
            logicalNodeId: claims.logicalNodeId,
            activeNodeId: claims.activeNodeId,
            allowedDbs,
            role,
            keyPrefix: keyPrefix || "",
            rateLimitPerMin: claims.rateLimitPerMin,
            fencingEpoch: claims.fencingEpoch,
            endpointId
          }
        }
      };
    }
  };
}

describe("Smart Hybrid Routing E2E (Gates 1, 2, 5, 6)", () => {
  it("Gate 1 & 5 & 6: Direct WSS succeeds E2E, multiplexes DBs with independent keyPrefix enforcement, and emits direct_peer_stats", async () => {
    const grantIssuer = createTestDirectGrantIssuer();
    const fakeRedis = createFakeRedisMgr();

    // User backend HTTP server with RedRelayPeerServer attached
    const appServer = http.createServer((_req, res) => res.end("app ok"));
    const peerServer = new RedRelayPeerServer({ server: appServer });
    await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
    const appPort = appServer.address().port;

    // Edge DirectPeerManager using test-only loopback WS factory (keeps SSRF validator 100% strict!)
    const peerEvents = [];
    const peerMgr = new DirectPeerManager({ nodeId: "nd_e2e" }, fakeRedis, {
      onPeerEvent: (ev) => peerEvents.push(ev),
      _wsFactory: async (_url, ctx) => {
        return new WebSocket("ws://127.0.0.1:" + appPort + "/redrelay-peer", {
          headers: { Authorization: "Bearer " + ctx.jwt }
        });
      }
    });

    // Minimal Hub WS mock server speaking the exact Phase 1 protocol
    const hubServer = http.createServer();
    const hubWss = new WebSocketServer({ server: hubServer });
    await new Promise((r) => hubServer.listen(0, "127.0.0.1", r));
    const hubPort = hubServer.address().port;

    const hubFallbackCommands = [];
    hubWss.on("connection", (ws) => {
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "direct_peer_register") {
          const { endpoint: ep, session, grant, connectFrame } = grantIssuer.issue({
            ownerId: "u1",
            tokenId: "t1",
            directAcceptUrl: msg.directAcceptUrl,
            allowedDbs: [0, 1],
            role: "readwrite",
            keyPrefix: "app:",
            rateLimitPerMin: 3000,
            logicalNodeId: "nd_e2e",
            activeNodeId: "nd_e2e",
            fencingEpoch: 2
          });
          const pub = grantIssuer.getPublicKeyInfo();
          ws.send(JSON.stringify({
            id: msg.id, ok: true, type: "direct_peer_registered", enabled: true,
            endpointId: ep.endpointId, peerSessionId: session.peerSessionId,
            kid: pub.kid, publicKeyPem: pub.publicKeyPem, publicKeyJwk: pub.publicKeyJwk,
            issuer: pub.issuer, audience: pub.audience, expiresAt: grant.expiresAt,
            allowedDbs: session.allowedDbs, role: session.role, keyPrefix: session.keyPrefix
          }));
          // Dispatch direct_peer_connect to Edge Node!
          await peerMgr.connectPeer(connectFrame);
          return;
        }
        if (msg.type === "direct_peer_unregister") return;
        hubFallbackCommands.push(msg);
        ws.send(JSON.stringify({ id: msg.id, ok: true, result: "HUB_FALLBACK", db: msg.db }));
      });
    });

    const client = new RedRelayClient({
      url: "http://127.0.0.1:" + hubPort,
      token: "jrt_test_token",
      allowInsecure: true,
      db: 0,
      autoPipeline: false,
      directAcceptUrl: "wss://app.example.org/redrelay-peer",
      directPeerServer: peerServer,
      directHandshakeTimeoutMs: 3000
    });

    try {
      await client.connect();
      assert.equal(client.getTransportMode(), "direct");

      // Gate 5: Multiplexed DB 0 and DB 1 over ONE direct connection
      const set0 = await client.cmd(["SET", "app:k0", "db0val"], { db: 0 });
      const set1 = await client.cmd(["SET", "app:k1", "db1val"], { db: 1 });
      assert.equal(set0.transport, "direct");
      assert.equal(set1.transport, "direct");
      assert.equal((await client.cmd(["GET", "app:k0"], { db: 0 })).result, "db0val");
      assert.equal((await client.cmd(["GET", "app:k1"], { db: 1 })).result, "db1val");
      assert.equal((await client.cmd(["GET", "app:k0"], { db: 1 })).result, null);
      assert.equal(hubFallbackCommands.length, 0);

      // Verify sourceTag is direct_peer:<peerSessionId>
      assert.ok(fakeRedis.sourceTags.every((t) => t.sourceTag.startsWith("direct_peer:dps_")));

      // Disallowed DB and keyPrefix violation rejected on direct pipe
      await assert.rejects(() => client.cmd(["GET", "app:secret"], { db: 2 }), /not allowed to access DB 2/);
      await assert.rejects(() => client.cmd(["GET", "other:secret"], { db: 0 }), /keyPrefix/);

      // Gate 6: Aggregated direct_peer_stats contains ops, bytes, errors, activePeers, Redis RAM/CPU
      const statsFrame = await peerMgr.buildStatsFrame();
      assert.equal(statsFrame.type, "direct_peer_stats");
      assert.equal(statsFrame.activePeers, 1);
      assert.equal(statsFrame.directOps, 5);
      assert.equal(statsFrame.directErrors, 2);
      assert.ok(statsFrame.bytesIn > 0);
      assert.ok(statsFrame.bytesOut > 0);
      assert.equal(statsFrame.redisUsedMemoryBytes, 512000);
      assert.equal(statsFrame.redisMemUsedPct, 25);
      assert.equal(statsFrame.cpuUsagePct, 7.5);
    } finally {
      client.close();
      peerMgr.revokeAll("test end");
      peerServer.close();
      appServer.close();
      hubWss.close();
      hubServer.close();
    }
  });

  it("Gate 2: 3-second handshake timeout cleanly falls back to Hub Relay without crashing", async () => {
    const appServer = http.createServer((_req, res) => res.end("ok"));
    const peerServer = new RedRelayPeerServer({ server: appServer });
    await new Promise((r) => appServer.listen(0, "127.0.0.1", r));

    const hubServer = http.createServer();
    const hubWss = new WebSocketServer({ server: hubServer });
    await new Promise((r) => hubServer.listen(0, "127.0.0.1", r));
    const hubPort = hubServer.address().port;

    hubWss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "direct_peer_register") {
          // Return success but NEVER connect the Edge Node -> triggers 3s timeout!
          ws.send(JSON.stringify({
            id: msg.id, ok: true, type: "direct_peer_registered", enabled: true,
            peerSessionId: "dps_never_connects",
            allowedDbs: [0, 1], role: "readwrite"
          }));
          return;
        }
        if (msg.type === "direct_peer_unregister") return;
        ws.send(JSON.stringify({ id: msg.id, ok: true, result: "VIA_HUB:" + (msg.db ?? 0), db: msg.db }));
      });
    });

    const fallbacks = [];
    const client = new RedRelayClient({
      url: "http://127.0.0.1:" + hubPort,
      token: "jrt_timeout_test",
      allowInsecure: true,
      directAcceptUrl: "wss://app.example.org/redrelay-peer",
      directPeerServer: peerServer
      // Intentionally omit directHandshakeTimeoutMs to test default 3000ms!
    });
    client.on("direct_fallback", (ev) => fallbacks.push(ev));

    try {
      const t0 = Date.now();
      await client.connect();
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 2900 && elapsed < 5000, "Expected ~3s fallback timeout, got " + elapsed + "ms");
      assert.equal(client.getTransportMode(), "hub");
      assert.equal(fallbacks.length, 1);

      // Commands seamlessly flow over Hub Relay with per-frame db!
      assert.equal((await client.cmd(["GET", "k0"], { db: 0 })).result, "VIA_HUB:0");
      assert.equal((await client.cmd(["GET", "k1"], { db: 1 })).result, "VIA_HUB:1");
    } finally {
      client.close();
      peerServer.close();
      appServer.close();
      hubWss.close();
      hubServer.close();
    }
  });
});
