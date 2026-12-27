"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");

const { encryptSecret, decryptSecret } = require("../src/utils/crypto");
const { normalizeAndValidateTursoUrl, attachUserStorageRoutes } = require("../src/user-storage");
const { User } = require("../src/models");
const { activeNodes, syncBackupConfigToOwnerNodes } = require("../src/relay");

describe("Turso BYO-Backup Provider (Central Hub)", () => {
  it("normalizes libsql:// to https:// and enforces strict *.turso.io SSRF validation", async () => {
    const pubLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const ok = await normalizeAndValidateTursoUrl("libsql://my-app-org.turso.io/", pubLookup);
    assert.equal(ok.tursoUrl, "https://my-app-org.turso.io");
    assert.equal(ok.maskedHost, "my-app-org.turso.io");

    const okHttps = await normalizeAndValidateTursoUrl("https://db-two-org.turso.io", pubLookup);
    assert.equal(okHttps.tursoUrl, "https://db-two-org.turso.io");

    await assert.rejects(() => normalizeAndValidateTursoUrl("http://my-app.turso.io", pubLookup), /https/);
    await assert.rejects(() => normalizeAndValidateTursoUrl("https://evil.example.org", pubLookup), /turso\.io/);
    await assert.rejects(() => normalizeAndValidateTursoUrl("https://user:pass@my-app.turso.io", pubLookup), /credentials/);
    await assert.rejects(() => normalizeAndValidateTursoUrl("https://my-app.turso.io?x=1", pubLookup), /query/);
    await assert.rejects(
      () => normalizeAndValidateTursoUrl("https://my-app.turso.io", async () => [{ address: "127.0.0.1", family: 4 }]),
      /private\/internal/
    );
    await assert.rejects(
      () => normalizeAndValidateTursoUrl("https://my-app.turso.io", async () => [{ address: "100.64.0.1", family: 4 }]),
      /private\/internal/
    );
    await assert.rejects(
      () => normalizeAndValidateTursoUrl("https://my-app.turso.io", async () => [{ address: "169.254.169.254", family: 4 }]),
      /private\/internal/
    );
  });

  it("encrypts tursoAuthToken with AES-256-GCM AAD, never leaks plaintext, and syncs backup_config_sync", async () => {
    const origFindById = User.findById;
    const origUpdateOne = User.updateOne;
    let storedUser = {
      _id: "507f1f77bcf86cd799439022",
      username: "turso_user",
      userStorage: { enabled: false, backupEnabled: false, backupProvider: "none", tursoUrl: "", tursoAuthTokenEnc: null, maskedHost: "" }
    };
    const syncCalls = [];

    User.findById = () => ({ select: () => ({ lean: async () => structuredClone(storedUser) }) });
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
      extractClientIp: () => "93.184.216.34",
      tursoLookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
      onBackupConfigUpdated: (ownerId) => syncCalls.push(ownerId)
    });

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const base = "http://127.0.0.1:" + server.address().port;

    const ownerFrames = [];
    const otherFrames = [];
    activeNodes.set("nd_turso_a", { nodeId: "nd_turso_a", ownerId: "owner_T", ws: { readyState: 1, send(f) { ownerFrames.push(JSON.parse(f)); } } });
    activeNodes.set("nd_turso_b", { nodeId: "nd_turso_b", ownerId: "owner_OTHER", ws: { readyState: 1, send(f) { otherFrames.push(JSON.parse(f)); } } });

    try {
      const rawToken = "eyJhbGciOiJFZERTQSJ9.super-secret-turso-token.sig";
      const postRes = await fetch(base + "/api/storage/backup-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          backupEnabled: true,
          backupProvider: "turso",
          tursoUrl: "libsql://redrelay-demo-org.turso.io",
          tursoAuthToken: rawToken
        })
      });
      const postBody = await postRes.text();
      assert.equal(postRes.status, 200);
      assert.equal(postBody.includes(rawToken), false);
      assert.equal(postBody.includes("super-secret-turso-token"), false);
      const postJson = JSON.parse(postBody);
      assert.equal(postJson.ok, true);
      assert.equal(postJson.backupEnabled, true);
      assert.equal(postJson.backupProvider, "turso");
      assert.equal(postJson.maskedHost, "redrelay-demo-org.turso.io");
      assert.equal(syncCalls.length, 1);

      // Verify AES-256-GCM encryption + AAD isolation
      const enc = storedUser.userStorage.tursoAuthTokenEnc;
      assert.ok(enc.includes(":v2:"));
      assert.equal(enc.includes("super-secret-turso-token"), false);
      assert.equal(decryptSecret(enc, "turso-token"), rawToken);
      assert.equal(decryptSecret(enc, "mongo-uri"), null);

      const getRes = await fetch(base + "/api/storage/backup-config");
      const getBody = await getRes.text();
      assert.equal(getRes.status, 200);
      assert.equal(getBody.includes(rawToken), false);
      const getJson = JSON.parse(getBody);
      assert.equal(getJson.backupEnabled, true);
      assert.equal(getJson.backupProvider, "turso");
      assert.equal(getJson.maskedHost, "redrelay-demo-org.turso.io");

      // Verify backup_config_sync sends decrypted Turso creds ONLY to owner's node
      const sent = await syncBackupConfigToOwnerNodes("owner_T", {
        backupEnabled: true,
        backupProvider: "turso",
        tursoUrl: "https://redrelay-demo-org.turso.io",
        tursoAuthToken: rawToken
      });
      assert.equal(sent, 1);
      assert.equal(ownerFrames.length, 1);
      assert.equal(ownerFrames[0].type, "backup_config_sync");
      assert.equal(ownerFrames[0].backupProvider, "turso");
      assert.equal(ownerFrames[0].tursoUrl, "https://redrelay-demo-org.turso.io");
      assert.equal(ownerFrames[0].tursoAuthToken, rawToken);
      assert.equal(ownerFrames[0].byoMongoUri, null);
      assert.equal(otherFrames.length, 0);
    } finally {
      activeNodes.delete("nd_turso_a");
      activeNodes.delete("nd_turso_b");
      User.findById = origFindById;
      User.updateOne = origUpdateOne;
      server.close();
    }
  });
});
