"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const http = require("http");

const {
  encryptTargetCredentials,
  decryptTargetCredentials,
  sanitizeProviderError,
  buildSupabaseAuthorizeUrl,
  verifySupabaseOAuthState,
  createBackupProviderAdapter,
  compressSnapshotRecord,
  decompressAndVerifySnapshot
} = require("../src/backup-providers");
const { createExternalBackupService, attachExternalBackupRoutes, sanitizeTargetView } = require("../src/backup-orchestrator");

test("External backups: AES-256-GCM encryption at rest, cross-user AAD rejection, and zero secret leak", () => {
  const secretToken = "sbp_super_secret_token_987654321";
  const packed = encryptTargetCredentials("user_a", { tursoAuthToken: secretToken, postgresUri: "postgresql://u:secretpass@db.example.com:5432/postgres" });
  assert.ok(packed.includes(":v2:"));
  assert.ok(!packed.includes(secretToken));
  assert.ok(!packed.includes("secretpass"));

  const decrypted = decryptTargetCredentials("user_a", packed);
  assert.equal(decrypted.tursoAuthToken, secretToken);
  assert.throws(() => decryptTargetCredentials("user_b", packed), /Failed to decrypt/);

  const sanitized = sanitizeTargetView({
    id: "bkt_1",
    userId: "user_a",
    name: "Primary",
    provider: "turso",
    authMode: "token",
    isDefault: true,
    encryptedCredentials: packed,
    displaySummary: "mydb-org.turso.io"
  });
  assert.equal(sanitized.encryptedCredentials, undefined);
  assert.ok(!JSON.stringify(sanitized).includes(secretToken));

  const errTxt = sanitizeProviderError(new Error("connect fail postgresql://admin:mySecretPw@db.supabase.co:5432/postgres Bearer eyJabc.def.ghi"));
  assert.ok(!errTxt.includes("mySecretPw"));
  assert.ok(!errTxt.includes("eyJabc"));
});

test("Supabase OAuth2 + PKCE state, code exchange, Management SQL API, and automatic token refresh", async () => {
  process.env.SUPABASE_OAUTH_CLIENT_ID = "supa_cid_test";
  process.env.SUPABASE_OAUTH_CLIENT_SECRET = "supa_csec_test";
  process.env.SUPABASE_OAUTH_REDIRECT_URI = "https://hub.example.com/api/backups/oauth/supabase/callback";

  const authInfo = buildSupabaseAuthorizeUrl({ userId: "usr_123", platform: "android" });
  const parsedUrl = new URL(authInfo.authorizeUrl);
  assert.equal(parsedUrl.origin + parsedUrl.pathname, "https://api.supabase.com/v1/oauth/authorize");
  assert.equal(parsedUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(parsedUrl.searchParams.get("code_challenge"), authInfo.codeChallenge);

  const verified = verifySupabaseOAuthState(authInfo.state);
  assert.equal(verified.userId, "usr_123");
  assert.equal(verified.platform, "android");
  assert.equal(verified.codeVerifier, authInfo.codeVerifier);
  assert.equal(verifySupabaseOAuthState(authInfo.state + "x"), null);

  // Mock fetch for Management SQL + automatic OAuth token refresh
  const calls = [];
  let refreshedSaved = null;
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body });
    if (String(url).includes("/v1/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ access_token: "fresh_acc_tok", refresh_token: "fresh_ref_tok", expires_in: 3600 })
      };
    }
    if (String(url).includes("/v1/projects/projref123/database/query")) {
      const sql = JSON.parse(opts.body).query;
      assert.equal(opts.headers.Authorization, "Bearer fresh_acc_tok");
      if (/SELECT id, node_id, created_at, sha256, size_bytes, payload_b64/i.test(sql)) {
        const snap = compressSnapshotRecord({ format: "rr-snap-v1", id: "snap_1", records: [{ db: 0, key: "k1", type: "string", ttl: -1, pttl: -1, value: "v1" }] });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify([{
            id: "snap_1",
            node_id: "nd_1",
            created_at: "2026-12-29T00:00:00.000Z",
            sha256: snap.sha256,
            size_bytes: snap.sizeBytes,
            payload_b64: snap.payloadB64
          }])
        };
      }
      return { ok: true, status: 200, text: async () => "[]" };
    }
    throw new Error("Unexpected URL: " + url);
  };

  const target = {
    id: "bkt_supa_1",
    provider: "supabase",
    authMode: "oauth",
    encryptedCredentials: encryptTargetCredentials("usr_123", {
      authMode: "oauth",
      projectRef: "projref123",
      accessToken: "expired_tok",
      refreshToken: "old_ref_tok",
      expiresAt: Date.now() - 5000 // already expired -> triggers automatic refresh!
    })
  };

  const adapter = createBackupProviderAdapter(target, "usr_123", {
    fetchFn: mockFetch,
    onCredentialsRefreshed: async (c) => { refreshedSaved = c; }
  });

  const testRes = await adapter.testConnection();
  assert.equal(testRes.ok, true);
  assert.ok(refreshedSaved && refreshedSaved.accessToken === "fresh_acc_tok");
  assert.ok(calls.some((c) => c.url.endsWith("/v1/oauth/token")));

  const written = await adapter.writeSnapshot({
    id: "snap_1",
    nodeId: "nd_1",
    createdAt: "2026-12-29T00:00:00.000Z",
    snapshot: { format: "rr-snap-v1", id: "snap_1", records: [{ db: 0, key: "k1", type: "string", ttl: -1, pttl: -1, value: "v1" }] }
  });
  assert.ok(written.sha256 && written.sizeBytes > 0);

  const loaded = await adapter.readSnapshot("snap_1");
  assert.equal(loaded.snapshot.records[0].value, "v1");
});

test("Multi-target Default management, Mirroring, and automatic Primary -> Secondary failover", async () => {
  const inMemoryStorage = new Map();
  let failPrimaryWrites = false;
  let restoredToNode = null;

  const svc = createExternalBackupService({
    forceMemoryStore: true,
    lookupFn: async () => [{ address: "151.101.1.69", family: 4 }],
    srvLookupFn: async () => [{ name: "shard0.mongodb.net", port: 27017, priority: 0, weight: 0 }],
    resolveNodeFn: async (uid, nid) => ({ nodeId: nid || "nd_edge_1", nodeName: "Edge One", ownerId: uid }),
    adapterFactory: (target) => {
      if (!inMemoryStorage.has(target.id)) inMemoryStorage.set(target.id, new Map());
      const bucket = inMemoryStorage.get(target.id);
      return {
        async testConnection() { return { ok: true, latencyMs: 12, detail: target.provider + " ok" }; },
        async writeSnapshot({ id, nodeId, createdAt, snapshot }) {
          if (target.id === primaryId && failPrimaryWrites) {
            throw new Error("Primary unreachable: postgresql://u:secret@db.internal:5432/db");
          }
          const pack = compressSnapshotRecord(snapshot);
          bucket.set(id, { id, nodeId, createdAt, ...pack });
          return { id, sha256: pack.sha256, sizeBytes: pack.sizeBytes };
        },
        async listSnapshots() {
          return Array.from(bucket.values()).map((x) => ({ id: x.id, nodeId: x.nodeId, createdAt: x.createdAt, sha256: x.sha256, sizeBytes: x.sizeBytes }));
        },
        async readSnapshot(id) {
          const item = bucket.get(id);
          if (!item) return null;
          return { id: item.id, nodeId: item.nodeId, createdAt: item.createdAt, ...decompressAndVerifySnapshot(item.payloadB64, item.sha256) };
        }
      };
    }
  });

  const t1 = await svc.createTarget("u1", { provider: "supabase", name: "Supa Primary", supabaseUrl: "https://abc.supabase.co", serviceRoleKey: "srk_test_123456" });
  const t2 = await svc.createTarget("u1", { provider: "turso", name: "Turso Backup", tursoUrl: "libsql://edge-org.turso.io", tursoAuthToken: "turso_tok_12345678", priority: 20 });
  const t3 = await svc.createTarget("u1", { provider: "mongodb", name: "Atlas Backup", mongoUri: "mongodb+srv://usr:pw@cluster0.mongodb.net/rr", priority: 30 });

  assert.equal(t1.isDefault, true);
  assert.equal(t2.isDefault, false);
  assert.equal(t3.isDefault, false);

  let primaryId = t1.id;

  // Enable mirroring on Primary and run backup
  await svc.store.updateOne(t1.id, "u1", { mirrorAllBackups: true });
  const sampleRecords = [{ db: 0, key: "session:1", type: "string", ttl: -1, pttl: -1, value: "hello" }];
  const sampleSha = crypto.createHash("sha256").update(JSON.stringify(sampleRecords), "utf8").digest("hex");

  const run1 = await svc.runBackup({
    userId: "u1",
    nodeId: "nd_edge_1",
    sendToNodeFn: async () => ({ count: 1, sha256: sampleSha, records: sampleRecords }),
    activeNodesMap: new Map([["nd_edge_1", {}]])
  });
  assert.equal(run1.failoverUsed, false);
  assert.equal(run1.results.filter((r) => r.ok).length, 3); // Primary + 2 Mirrored Secondaries!

  // Simulate Primary failure -> automatic Secondary failover!
  failPrimaryWrites = true;
  await svc.store.updateOne(t1.id, "u1", { mirrorAllBackups: false });
  const run2 = await svc.runBackup({
    userId: "u1",
    nodeId: "nd_edge_1",
    sendToNodeFn: async () => ({ count: 1, sha256: sampleSha, records: sampleRecords }),
    activeNodesMap: new Map([["nd_edge_1", {}]])
  });
  assert.equal(run2.failoverUsed, true);
  assert.equal(run2.targetUsed, t2.id);
  assert.ok(!String(run2.primaryError).includes("secret"));

  // Snapshot listing & SHA-256 verified restore
  const snapList = await svc.listSnapshots("u1", 20);
  assert.ok(snapList.snapshots.some((s) => s.id === run2.snapshotId));

  const resRestore = await svc.restoreSnapshot({
    userId: "u1",
    snapshotId: run2.snapshotId,
    targetId: t2.id,
    nodeId: "nd_edge_1",
    confirm: "RESTORE",
    sendToNodeFn: async (_nid, _uid, frame) => {
      restoredToNode = frame;
      return { restored: true, imported: frame.payload.records.length };
    },
    activeNodesMap: new Map([["nd_edge_1", {}]])
  });
  assert.equal(resRestore.restored, true);
  assert.equal(resRestore.imported, 1);
  assert.equal(restoredToNode.op, "snapshot_restore");
  assert.equal(restoredToNode.payload.sha256, sampleSha);

  // Deleting current default automatically promotes next enabled target
  await svc.deleteTarget("u1", t1.id);
  const afterDel = await svc.store.listByUser("u1");
  assert.equal(afterDel.filter((x) => x.isDefault).length, 1);
  assert.equal(afterDel.find((x) => x.isDefault).id, t2.id);

  // Promote t3 atomically
  await svc.store.setDefaultAtomic(t3.id, "u1");
  const afterPromote = await svc.store.listByUser("u1");
  assert.equal(afterPromote.find((x) => x.id === t3.id).isDefault, true);
  assert.equal(afterPromote.find((x) => x.id === t2.id).isDefault, false);
});

test("Backup REST API & SHA-256 tamper rejection", async () => {
  const { payloadB64 } = compressSnapshotRecord({ id: "s1", records: [{ key: "a", value: "1" }] });
  assert.throws(() => decompressAndVerifySnapshot(payloadB64, "0".repeat(64)), /checksum verification failed/);

  const app = express();
  app.use(express.json());
  const svc = createExternalBackupService({
    forceMemoryStore: true,
    lookupFn: async () => [{ address: "151.101.1.69", family: 4 }]
  });
  attachExternalBackupRoutes(app, {
    service: svc,
    requireAuth: (req, _res, next) => { req.user = { _id: "u_http", username: "tester" }; next(); },
    safeError: (res, err) => res.status(err.statusCode || 500).json({ ok: false, error: err.message }),
    extractClientIp: () => "127.0.0.1",
    getBaseUrl: () => "http://127.0.0.1",
    sendToNode: async () => ({ count: 0, records: [], sha256: crypto.createHash("sha256").update("[]").digest("hex") }),
    activeNodes: new Map()
  });

  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = srv.address().port;
    const createRes = await fetch(`http://127.0.0.1:${port}/api/backups/targets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "turso", name: "Edge Turso", tursoUrl: "libsql://demo-org.turso.io", tursoAuthToken: "tok_demo_123456" })
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 201);
    assert.equal(created.target.isDefault, true);
    assert.equal(created.target.encryptedCredentials, undefined);

    const listRes = await fetch(`http://127.0.0.1:${port}/api/backups/targets`);
    const listData = await listRes.json();
    assert.equal(listData.targets.length, 1);
    assert.equal(listData.targets[0].displaySummary, "demo-org.turso.io");
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
