"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const http = require("node:http");

const { encryptSecret, decryptSecret } = require("../src/utils/crypto");
const { extractMaskedMongoHost, maskMongoUriHint, attachUserStorageRoutes } = require("../src/user-storage");
const { User } = require("../src/models");
const {
  activeNodes,
  directPeerService,
  sendBackupConfigSyncToRecord,
  syncBackupConfigToOwnerNodes,
  rotateDirectPeersForFailover
} = require("../src/relay");

function genEd25519Env() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return {
    DIRECT_PEER_KEY_ID: "p2-k1",
    DIRECT_PEER_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8"),
    DIRECT_PEER_PUBLIC_KEY: publicKey.export({ type: "spki", format: "pem" }).toString("utf8"),
    DIRECT_PEER_ISSUER: "redrelay-hub",
    DIRECT_PEER_AUDIENCE: "redrelay-peer"
  };
}

describe("Phase 2: BYO-MongoDB encryption, zero-leak API, sync & Direct-Aware Failover", () => {
  it("encrypts and decrypts byoMongoUri with AES-256-GCM + AAD and masks host cleanly", () => {
    const secretUri = "mongodb+srv://alice:SuperSecretPass99@cluster0.example.mongodb.net/redrelay?retryWrites=true";
    const enc = encryptSecret(secretUri, "mongo-uri");
    assert.ok(enc.includes(":v2:"));
    assert.equal(enc.includes("SuperSecretPass99"), false);
    assert.equal(decryptSecret(enc, "mongo-uri"), secretUri);
    // Wrong AAD context fails authentication
    assert.equal(decryptSecret(enc, "wrong-context"), null);

    const maskedHost = extractMaskedMongoHost(secretUri);
    assert.equal(maskedHost, "cluster0.example.mongodb.net");
    assert.equal(maskedHost.includes("alice"), false);
    assert.equal(maskedHost.includes("SuperSecretPass99"), false);

    const hint = maskMongoUriHint(secretUri);
    assert.equal(hint, "mongodb+srv://cluster0.example.mongodb.net/redrelay");
    assert.equal(hint.includes("SuperSecretPass99"), false);
  });

  it("API routes /api/storage/backup-config never return plaintext byoMongoUri", async () => {
    const origFindById = User.findById;
    const origUpdateOne = User.updateOne;
    let storedUser = {
      _id: "507f1f77bcf86cd799439011",
      username: "alice",
      userStorage: { enabled: false, backupEnabled: false, mongoUriEnc: null, mongoHint: "", maskedHost: "" }
    };
    const syncNotifications = [];

    User.findById = () => ({
      select: () => ({
        lean: async () => structuredClone(storedUser)
      })
    });
    User.updateOne = async (_q, upd) => {
      const s = (upd && upd.$set) || {};
      for (const [k, v] of Object.entries(s)) {
        if (k.startsWith("userStorage.")) storedUser.userStorage[k.slice(12)] = v;
      }
      return { modifiedCount: 1 };
    };

    const app = express();
    app.use(express.json());
    attachUserStorageRoutes(app, {
      requireAuth: (req, _res, next) => { req.user = storedUser; next(); },
      safeError: (res, err) => res.status(err.statusCode || 500).json({ ok: false, error: err.message }),
      extractClientIp: () => "203.0.113.10",
      onBackupConfigUpdated: (ownerId) => syncNotifications.push(ownerId)
    });

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = "http://127.0.0.1:" + server.address().port;

    try {
      const rawUri = "mongodb://bob:TopSecretPwd@93.184.216.34:27017/redrelay";
      const postRes = await fetch(base + "/api/storage/backup-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backupEnabled: true, byoMongoUri: rawUri })
      });
      const postBody = await postRes.text();
      assert.equal(postRes.status, 200);
      assert.equal(postBody.includes("TopSecretPwd"), false);
      assert.equal(postBody.includes("bob:"), false);
      assert.equal(postBody.includes(rawUri), false);
      const postJson = JSON.parse(postBody);
      assert.equal(postJson.ok, true);
      assert.equal(postJson.backupEnabled, true);
      assert.equal(postJson.maskedHost, "93.184.216.34:27017");
      assert.equal(syncNotifications.length, 1);

      // Verify stored value is encrypted at rest and decrypts cleanly
      assert.ok(storedUser.userStorage.mongoUriEnc.includes(":v2:"));
      assert.equal(decryptSecret(storedUser.userStorage.mongoUriEnc, "mongo-uri"), rawUri);

      const getRes = await fetch(base + "/api/storage/backup-config");
      const getBody = await getRes.text();
      assert.equal(getRes.status, 200);
      assert.equal(getBody.includes("TopSecretPwd"), false);
      const getJson = JSON.parse(getBody);
      assert.equal(getJson.backupEnabled, true);
      assert.equal(getJson.maskedHost, "93.184.216.34:27017");

      // Disable cleanly
      const offRes = await fetch(base + "/api/storage/backup-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ backupEnabled: false })
      });
      const offJson = await offRes.json();
      assert.equal(offJson.backupEnabled, false);
      assert.equal(syncNotifications.length, 2);
    } finally {
      User.findById = origFindById;
      User.updateOne = origUpdateOne;
      server.close();
    }
  });

  it("sends backup_config_sync strictly to that owner's authenticated Edge Nodes", async () => {
    const ownerAFrames = [];
    const ownerBFrames = [];
    const mkRec = (nodeId, ownerId, sink) => ({
      nodeId,
      ownerId,
      ws: { readyState: 1, send(frame) { sink.push(JSON.parse(frame)); } }
    });

    activeNodes.set("nd_p2_a", mkRec("nd_p2_a", "owner_A", ownerAFrames));
    activeNodes.set("nd_p2_b", mkRec("nd_p2_b", "owner_B", ownerBFrames));

    try {
      const sentCount = await syncBackupConfigToOwnerNodes("owner_A", {
        backupEnabled: true,
        byoMongoUri: "mongodb://user:pass@203.0.113.9:27017/mydb"
      });
      assert.equal(sentCount, 1);
      assert.equal(ownerAFrames.length, 1);
      assert.equal(ownerAFrames[0].type, "backup_config_sync");
      assert.equal(ownerAFrames[0].backupEnabled, true);
      assert.equal(ownerAFrames[0].byoMongoUri, "mongodb://user:pass@203.0.113.9:27017/mydb");
      // Owner B MUST receive ZERO frames from Owner A's sync!
      assert.equal(ownerBFrames.length, 0);

      // Direct single-node helper sends disabled cleanly when off
      sendBackupConfigSyncToRecord(activeNodes.get("nd_p2_a"), { backupEnabled: false, byoMongoUri: null }, "nd_p2_a");
      assert.equal(ownerAFrames[1].backupEnabled, false);
      assert.equal(ownerAFrames[1].byoMongoUri, null);
    } finally {
      activeNodes.delete("nd_p2_a");
      activeNodes.delete("nd_p2_b");
    }
  });

  it("revokes old Primary Direct Peer sessions and re-issues fresh grants with new fencingEpoch to promoted Standby", async () => {
    const prevEnabled = directPeerService.isEnabled();
    const env = genEd25519Env();
    directPeerService.reloadKeysFromEnv(env);

    const oldFrames = [];
    const newFrames = [];
    activeNodes.set("nd_old_pri", {
      nodeId: "nd_old_pri",
      ownerId: "owner_fo",
      ws: { readyState: 1, send(f) { oldFrames.push(JSON.parse(f)); } }
    });
    activeNodes.set("nd_new_std", {
      nodeId: "nd_new_std",
      ownerId: "owner_fo",
      ws: { readyState: 1, send(f) { newFrames.push(JSON.parse(f)); } }
    });

    try {
      // Seed verified endpoint in-memory for offline test
      const ep = {
        endpointId: "ep_fo_1",
        ownerId: "owner_fo",
        acceptUrl: "wss://api.example.org/redrelay-peer"
      };
      directPeerService._endpointsById.set(ep.endpointId, ep);

      const { session: oldSess } = await directPeerService.createPeerSession({
        endpoint: ep,
        principal: {
          ownerId: "owner_fo",
          tokenId: "tok_fo",
          cacheKey: "h_fo",
          allowedDbs: [0, 2],
          role: "readwrite",
          keyPrefix: "app:",
          rateLimitPerMin: 1200
        },
        logicalNodeId: "nd_logical_fo",
        activeNodeId: "nd_old_pri",
        fencingEpoch: 4,
        defaultDb: 0
      });

      const res = await rotateDirectPeersForFailover({
        logicalNodeId: "nd_logical_fo",
        oldActiveNodeId: "nd_old_pri",
        newActiveNodeId: "nd_new_std",
        ownerId: "owner_fo",
        fencingEpoch: 5,
        reason: "Primary failed"
      });

      assert.equal(res.revokedCount, 1);
      assert.equal(res.reissuedCount, 1);

      // Old Primary received direct_peer_revoke
      assert.equal(oldFrames.length, 1);
      assert.equal(oldFrames[0].type, "direct_peer_revoke");
      assert.equal(oldFrames[0].peerSessionId, oldSess.peerSessionId);

      // Promoted Standby received fresh direct_peer_connect with new fencingEpoch=5 and fresh jti/JWT!
      assert.equal(newFrames.length, 1);
      assert.equal(newFrames[0].type, "direct_peer_connect");
      assert.notEqual(newFrames[0].peerSessionId, oldSess.peerSessionId);
      assert.equal(newFrames[0].grant.activeNodeId, "nd_new_std");
      assert.equal(newFrames[0].grant.logicalNodeId, "nd_logical_fo");
      assert.equal(newFrames[0].grant.fencingEpoch, 5);
      assert.deepEqual(newFrames[0].grant.allowedDbs, [0, 2]);
      assert.equal(newFrames[0].grant.keyPrefix, "app:");
      assert.equal(newFrames[0].grant.rateLimitPerMin, 1200);
      assert.equal(typeof newFrames[0].jwt, "string");

      // Verify Ed25519 JWT payload carries fencingEpoch=5
      const payload = JSON.parse(Buffer.from(newFrames[0].jwt.split(".")[1], "base64url").toString("utf8"));
      assert.equal(payload.fencingEpoch, 5);
      assert.equal(payload.activeNodeId, "nd_new_std");
    } finally {
      activeNodes.delete("nd_old_pri");
      activeNodes.delete("nd_new_std");
      directPeerService.revokeSessionsForNode("nd_logical_fo", "test cleanup");
      if (!prevEnabled) directPeerService.reloadKeysFromEnv({});
    }
  });
});
