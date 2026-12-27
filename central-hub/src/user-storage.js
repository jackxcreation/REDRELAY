"use strict";

const mongoose = require("mongoose");
const { User, NodeSnapshot, NodeSnapshotChunk, NodeSnapshotManifest } = require("./models");
const { encryptSecret, decryptSecret, assertSafeMongoUri, assertSafeWebhookUrl } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");

const BYO_CONN_IDLE_MS = 10 * 60 * 1000;
const MAX_BYO_SNAPSHOT_BYTES = Math.max(8 * 1024 * 1024, Number(process.env.MAX_BYO_SNAPSHOT_BYTES || (64 * 1024 * 1024)));
const DEFAULT_HUB_FALLBACK_BYTES = Math.max(512 * 1024, Number(process.env.MAX_HUB_SNAPSHOT_BYTES_PER_USER || (2 * 1024 * 1024)));

const byoConnPool = new Map(); // ownerIdStr -> { plainUri, conn, models, lastUsedAt }

setInterval(() => {
  const now = Date.now();
  for (const [k, entry] of byoConnPool.entries()) {
    if (now - entry.lastUsedAt > BYO_CONN_IDLE_MS) {
      byoConnPool.delete(k);
      try { entry.conn.close().catch(() => {}); } catch {}
    }
  }
}, 60000).unref();

function getAdminVaultMod() {
  try { return require("./admin-vault-orchestrator"); } catch { return null; }
}

function isFounderOrAdminUser(userDoc) {
  if (!userDoc || userDoc.suspended) return false;
  const av = getAdminVaultMod();
  if (av && typeof av.isSuperAdminUser === "function") return av.isSuperAdminUser(userDoc);
  if (String(userDoc.role || "").toLowerCase() === "admin") return true;
  const raw = String(process.env.SUPER_ADMIN_USERNAMES || process.env.SUPPORT_ADMIN_USERNAMES || process.env.ADMIN_USERNAMES || process.env.FOUNDER_USERNAME || "");
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).includes(String(userDoc.username || "").trim().toLowerCase());
}

function getSnapshotPolicy() {
  const av = getAdminVaultMod();
  const ps = av && typeof av.getPlatformSettings === "function" ? av.getPlatformSettings() : null;
  const envReq = String(process.env.REQUIRE_BYO_MONGO_FOR_SNAPSHOTS || "false").toLowerCase() === "true";
  const requireByoMongoForSnapshots = Boolean(envReq || (ps && ps.requireByoMongoForSnapshots));
  const hubFallbackMb = Math.max(0.5, Math.min(16, Number((ps && ps.hubSnapshotCapMb) || (DEFAULT_HUB_FALLBACK_BYTES / (1024 * 1024)))));
  return {
    requireByoMongoForSnapshots,
    hubFallbackBytes: Math.round(hubFallbackMb * 1024 * 1024),
    byoMaxBytes: MAX_BYO_SNAPSHOT_BYTES
  };
}

function maskMongoUriHint(rawUri) {
  try {
    const u = new URL(rawUri);
    const dbName = (u.pathname || "").replace(/^\/+/, "") || "redrelay";
    return u.protocol + "//" + u.host + "/" + dbName;
  } catch {
    return "mongodb+srv://*** (configured)";
  }
}

function extractMaskedMongoHost(rawUri) {
  try {
    const u = new URL(rawUri);
    return u.host || "";
  } catch {
    return "";
  }
}

async function normalizeAndValidateTursoUrl(rawUrl, lookupFn) {
  let s = String(rawUrl || "").trim();
  if (!s) throw Object.assign(new Error("tursoUrl is required"), { statusCode: 400 });
  if (/^libsql:\/\//i.test(s)) {
    s = "https://" + s.slice(9);
  }
  let u;
  try { u = new URL(s); } catch {
    throw Object.assign(new Error("Invalid tursoUrl"), { statusCode: 400 });
  }
  if (u.protocol !== "https:") {
    throw Object.assign(new Error("tursoUrl must use https:// or libsql://"), { statusCode: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("tursoUrl must not contain embedded credentials"), { statusCode: 400 });
  }
  if (u.search || u.hash) {
    throw Object.assign(new Error("tursoUrl must not contain query parameters or fragments"), { statusCode: 400 });
  }
  const host = u.hostname.toLowerCase();
  if (!host.endsWith(".turso.io") || host.length <= 9 || host.startsWith(".")) {
    throw Object.assign(new Error("tursoUrl must use a valid *.turso.io hostname"), { statusCode: 400 });
  }
  const normalized = ("https://" + u.host).replace(/\/+$/, "");
  await assertSafeWebhookUrl(normalized, lookupFn);
  return { tursoUrl: normalized, maskedHost: u.host.toLowerCase() };
}

function inferBackupProvider(st) {
  if (!st || typeof st !== "object") return "none";
  const raw = String(st.backupProvider || "").trim().toLowerCase();
  if (raw === "turso" || raw === "mongodb" || raw === "none") {
    if (raw === "none" && st.backupEnabled && st.mongoUriEnc) return "mongodb";
    return raw;
  }
  return st.mongoUriEnc ? "mongodb" : "none";
}

async function resolveOwnerBackupConfig(ownerId) {
  const disabled = {
    backupEnabled: false,
    backupProvider: "none",
    byoMongoUri: null,
    tursoUrl: null,
    tursoAuthToken: null,
    maskedHost: ""
  };
  if (!ownerId || mongoose.connection.readyState !== 1 || !mongoose.Types.ObjectId.isValid(String(ownerId))) {
    return disabled;
  }
  const u = await User.findById(ownerId).select("userStorage").lean().catch(() => null);
  const st = (u && u.userStorage && typeof u.userStorage === "object") ? u.userStorage : {};
  const provider = inferBackupProvider(st);
  if (!st.backupEnabled || st.enabled === false || provider === "none") {
    return {
      ...disabled,
      backupProvider: provider,
      maskedHost: st.maskedHost || extractMaskedMongoHost(st.tursoUrl || st.mongoHint || "")
    };
  }
  if (provider === "turso") {
    if (!st.tursoUrl || !st.tursoAuthTokenEnc) return disabled;
    const plainToken = decryptSecret(st.tursoAuthTokenEnc, "turso-token");
    if (!plainToken) return disabled;
    return {
      backupEnabled: true,
      backupProvider: "turso",
      byoMongoUri: null,
      tursoUrl: String(st.tursoUrl),
      tursoAuthToken: plainToken,
      maskedHost: st.maskedHost || extractMaskedMongoHost(st.tursoUrl)
    };
  }
  if (!st.mongoUriEnc) return disabled;
  const plainUri = decryptSecret(st.mongoUriEnc, "mongo-uri");
  if (!plainUri) return disabled;
  return {
    backupEnabled: true,
    backupProvider: "mongodb",
    byoMongoUri: plainUri,
    tursoUrl: null,
    tursoAuthToken: null,
    maskedHost: st.maskedHost || extractMaskedMongoHost(plainUri)
  };
}

async function testByoMongoConnection(rawUri, lookupFn, srvLookupFn) {
  const cleanUri = await assertSafeMongoUri(String(rawUri || "").trim(), lookupFn, srvLookupFn);
  const conn = await mongoose.createConnection(cleanUri, { serverSelectionTimeoutMS: 7000, maxPoolSize: 2 }).asPromise();
  try {
    await conn.db.admin().ping();
    let stats = null;
    try {
      const st = await conn.db.stats();
      stats = { dbName: conn.name || "default", collections: st.collections || 0, storageBytes: (st.storageSize || 0) + (st.indexSize || 0) };
    } catch {}
    return { ok: true, dbName: conn.name || "default", hint: maskMongoUriHint(cleanUri), stats };
  } finally {
    await conn.close().catch(() => {});
  }
}

async function getOrCreateByoModels(ownerIdStr, plainUri) {
  const existing = byoConnPool.get(ownerIdStr);
  if (existing && existing.plainUri === plainUri && existing.conn.readyState === 1) {
    existing.lastUsedAt = Date.now();
    return existing.models;
  }
  if (existing) {
    byoConnPool.delete(ownerIdStr);
    try { await existing.conn.close(); } catch {}
  }
  await assertSafeMongoUri(plainUri);
  const conn = await mongoose.createConnection(plainUri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 4 }).asPromise();
  const models = {
    SnapModel: conn.models.NodeSnapshot || conn.model("NodeSnapshot", NodeSnapshot.schema, "redrelay_user_snapshots"),
    ChunkModel: conn.models.NodeSnapshotChunk || conn.model("NodeSnapshotChunk", NodeSnapshotChunk.schema, "redrelay_user_snapshot_chunks"),
    ManifestModel: conn.models.NodeSnapshotManifest || conn.model("NodeSnapshotManifest", NodeSnapshotManifest.schema, "redrelay_user_snapshot_manifests")
  };
  byoConnPool.set(ownerIdStr, { plainUri, conn, models, lastUsedAt: Date.now() });
  return models;
}

async function closeByoConnection(ownerId) {
  const key = String(ownerId || "");
  const entry = byoConnPool.get(key);
  if (!entry) return;
  byoConnPool.delete(key);
  try { await entry.conn.close(); } catch {}
}

async function resolveSnapshotStorageForOwner(ownerId, opts) {
  const o = opts || {};
  const policy = getSnapshotPolicy();
  const fallback = {
    SnapModel: NodeSnapshot,
    ChunkModel: NodeSnapshotChunk,
    ManifestModel: NodeSnapshotManifest,
    isByo: false,
    snapshotByteLimit: policy.hubFallbackBytes
  };

  // Keep unit tests & disconnected-DB mocks 100% intact
  if (!ownerId || mongoose.connection.readyState !== 1 || !mongoose.Types.ObjectId.isValid(String(ownerId))) {
    return fallback;
  }

  const userDoc = await User.findById(ownerId).select("username role suspended userStorage githubIntegration.bridgeMongoUriEnc githubIntegration.bridgeEnabled").lean().catch(() => null);
  if (!userDoc) return fallback;

  const st = (userDoc.userStorage && typeof userDoc.userStorage === "object") ? userDoc.userStorage : {};
  const gh = (userDoc.githubIntegration && typeof userDoc.githubIntegration === "object") ? userDoc.githubIntegration : {};

  let encUri = null;
  if (st.enabled !== false && st.useForSnapshots !== false && st.mongoUriEnc) {
    encUri = st.mongoUriEnc;
  } else if (gh.bridgeEnabled && gh.bridgeMongoUriEnc) {
    encUri = gh.bridgeMongoUriEnc;
  }

  if (encUri) {
    const plainUri = decryptSecret(encUri, "mongo-uri");
    if (plainUri) {
      const models = await getOrCreateByoModels(String(ownerId), plainUri);
      return Object.assign({}, models, { isByo: true, snapshotByteLimit: policy.byoMaxBytes });
    }
  }

  // User has NOT configured BYO MongoDB: enforce BYO-only policy if enabled (founder/admin bypasses)
  if (o.writeOp && policy.requireByoMongoForSnapshots && !isFounderOrAdminUser(userDoc)) {
    throw Object.assign(
      new Error("BYO_MONGO_REQUIRED: Connect your own free MongoDB Atlas URI in Settings -> Personal MongoDB Storage (BYO) to store cloud snapshots without filling shared Hub storage."),
      { statusCode: 403, code: "BYO_MONGO_REQUIRED" }
    );
  }
  return fallback;
}

function attachUserStorageRoutes(app, deps) {
  const { requireAuth, safeError, extractClientIp, onBackupConfigUpdated, tursoLookupFn } = deps;
  const notifyBackupSync = (ownerId) => {
    if (typeof onBackupConfigUpdated === "function") {
      Promise.resolve().then(() => onBackupConfigUpdated(String(ownerId))).catch(() => {});
    }
  };

  app.get("/api/storage/backup-config", requireAuth, async (req, res) => {
    try {
      const u = await User.findById(req.user._id).select("userStorage").lean();
      const st = (u && u.userStorage && typeof u.userStorage === "object") ? u.userStorage : {};
      const provider = inferBackupProvider(st);
      const active = Boolean(
        st.backupEnabled &&
        st.enabled !== false &&
        ((provider === "turso" && st.tursoUrl && st.tursoAuthTokenEnc) || (provider === "mongodb" && st.mongoUriEnc))
      );
      res.json({
        ok: true,
        backupEnabled: active,
        backupProvider: provider,
        maskedHost: st.maskedHost || (st.tursoUrl ? extractMaskedMongoHost(st.tursoUrl) : (st.mongoHint ? extractMaskedMongoHost(st.mongoHint) : ""))
      });
    } catch (err) { safeError(res, err, "Failed to load backup configuration"); }
  });

  app.post("/api/storage/backup-config", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const wantEnabled = Boolean(b.backupEnabled);
      const u = await User.findById(req.user._id).select("userStorage").lean();
      const prev = (u && u.userStorage && typeof u.userStorage === "object") ? u.userStorage : {};

      const rawProvider = b.backupProvider !== undefined ? String(b.backupProvider || "").trim().toLowerCase() : "";
      const hasTursoInput = typeof b.tursoUrl === "string" && b.tursoUrl.trim().length > 0;
      const hasMongoInput = typeof b.byoMongoUri === "string" && b.byoMongoUri.trim().length > 0;
      const provider = rawProvider || (hasTursoInput ? "turso" : (hasMongoInput ? "mongodb" : (inferBackupProvider(prev) !== "none" ? inferBackupProvider(prev) : "mongodb")));

      if (!["none", "mongodb", "turso"].includes(provider)) {
        return res.status(400).json({ ok: false, error: "Invalid backupProvider (allowed: none, mongodb, turso)." });
      }

      if (!wantEnabled || provider === "none") {
        const nextProvider = provider === "none" ? "none" : provider;
        await User.updateOne({ _id: req.user._id }, { $set: { "userStorage.backupEnabled": false, "userStorage.backupProvider": nextProvider } });
        notifyBackupSync(req.user._id);
        recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "byo_backup_disabled", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Disabled BYO async backup (provider=" + nextProvider + ")" });
        return res.json({ ok: true, backupEnabled: false, backupProvider: nextProvider, maskedHost: prev.maskedHost || "" });
      }

      if (provider === "turso") {
        const rawTursoUrl = typeof b.tursoUrl === "string" ? b.tursoUrl.trim() : "";
        const rawTursoToken = typeof b.tursoAuthToken === "string" ? b.tursoAuthToken.trim() : "";
        let nextTursoUrl = prev.tursoUrl || "";
        let nextMaskedHost = prev.maskedHost || "";
        let nextTokenEnc = prev.tursoAuthTokenEnc || null;

        if (rawTursoUrl) {
          const valid = await normalizeAndValidateTursoUrl(rawTursoUrl, tursoLookupFn);
          nextTursoUrl = valid.tursoUrl;
          nextMaskedHost = valid.maskedHost;
        } else if (!nextTursoUrl) {
          return res.status(400).json({ ok: false, error: "tursoUrl is required to enable Turso backup." });
        }

        if (rawTursoToken) {
          nextTokenEnc = encryptSecret(rawTursoToken, "turso-token");
        } else if (!nextTokenEnc) {
          return res.status(400).json({ ok: false, error: "tursoAuthToken is required to enable Turso backup." });
        }

        await User.updateOne(
          { _id: req.user._id },
          {
            $set: {
              "userStorage.enabled": true,
              "userStorage.backupEnabled": true,
              "userStorage.backupProvider": "turso",
              "userStorage.tursoUrl": nextTursoUrl,
              "userStorage.tursoAuthTokenEnc": nextTokenEnc,
              "userStorage.maskedHost": nextMaskedHost,
              "userStorage.verifiedAt": new Date().toISOString()
            }
          }
        );
        notifyBackupSync(req.user._id);
        recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "byo_turso_backup_enabled", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Enabled Turso async backup (" + nextMaskedHost + ")" });
        // NEVER return plaintext tursoAuthToken in API response!
        return res.json({ ok: true, backupEnabled: true, backupProvider: "turso", maskedHost: nextMaskedHost });
      }

      const rawUri = typeof b.byoMongoUri === "string" ? b.byoMongoUri.trim() : "";
      let nextEnc = prev.mongoUriEnc || null;
      let nextHint = prev.mongoHint || "";
      let nextMaskedHost = prev.maskedHost || "";
      let verifiedAt = prev.verifiedAt || null;

      if (rawUri) {
        const cleanUri = await assertSafeMongoUri(rawUri);
        nextEnc = encryptSecret(cleanUri, "mongo-uri");
        nextHint = maskMongoUriHint(cleanUri);
        nextMaskedHost = extractMaskedMongoHost(cleanUri);
        verifiedAt = new Date().toISOString();
        await closeByoConnection(req.user._id);
      } else if (!nextEnc) {
        return res.status(400).json({ ok: false, error: "byoMongoUri is required to enable BYO-MongoDB backup." });
      }

      await User.updateOne(
        { _id: req.user._id },
        {
          $set: {
            "userStorage.enabled": true,
            "userStorage.backupEnabled": true,
            "userStorage.backupProvider": "mongodb",
            "userStorage.mongoUriEnc": nextEnc,
            "userStorage.mongoHint": nextHint,
            "userStorage.maskedHost": nextMaskedHost,
            "userStorage.verifiedAt": verifiedAt
          }
        }
      );
      notifyBackupSync(req.user._id);
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "byo_backup_enabled", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Enabled BYO-MongoDB async backup (" + nextMaskedHost + ")" });
      // NEVER return plaintext byoMongoUri in API response!
      res.json({ ok: true, backupEnabled: true, backupProvider: "mongodb", maskedHost: nextMaskedHost });
    } catch (err) { safeError(res, err, "Failed to update backup configuration"); }
  });

  app.get("/api/storage/byo-mongo", requireAuth, async (req, res) => {
    try {
      const u = await User.findById(req.user._id).select("userStorage githubIntegration.bridgeMongoHint githubIntegration.bridgeEnabled").lean();
      const st = (u && u.userStorage && typeof u.userStorage === "object") ? u.userStorage : {};
      const policy = getSnapshotPolicy();
      res.json({
        ok: true,
        storage: {
          connected: Boolean(st.mongoUriEnc && st.enabled !== false),
          hint: st.mongoHint || "",
          useForSnapshots: st.useForSnapshots !== false,
          useForBridge: st.useForBridge !== false,
          verifiedAt: st.verifiedAt || null
        },
        policy: {
          requireByoMongoForSnapshots: policy.requireByoMongoForSnapshots,
          hubFallbackMb: Number((policy.hubFallbackBytes / (1024 * 1024)).toFixed(1)),
          byoMaxMb: Math.round(policy.byoMaxBytes / (1024 * 1024))
        }
      });
    } catch (err) { safeError(res, err, "Failed to load BYO MongoDB status"); }
  });

  app.post("/api/storage/byo-mongo/test", requireAuth, async (req, res) => {
    try {
      let rawUri = String((req.body && req.body.mongoUri) || "").trim();
      if (!rawUri) {
        const u = await User.findById(req.user._id).select("userStorage.mongoUriEnc").lean();
        if (u && u.userStorage && u.userStorage.mongoUriEnc) rawUri = decryptSecret(u.userStorage.mongoUriEnc, "mongo-uri") || "";
      }
      if (!rawUri) return res.status(400).json({ ok: false, error: "Paste your MongoDB Atlas URI (mongodb+srv://...) to test." });
      const out = await testByoMongoConnection(rawUri);
      res.json({ ok: true, dbName: out.dbName, hint: out.hint, stats: out.stats, message: "Connected successfully to your MongoDB (" + out.dbName + ")!" });
    } catch (err) { safeError(res, err, "MongoDB connection test failed"); }
  });

  app.post("/api/storage/byo-mongo", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const rawUri = String(b.mongoUri || "").trim();
      const useForSnapshots = b.useForSnapshots !== false;
      const useForBridge = b.useForBridge !== false;
      const u = await User.findById(req.user._id).select("userStorage").lean();
      const prev = (u && u.userStorage && typeof u.userStorage === "object") ? u.userStorage : {};

      let nextEnc = prev.mongoUriEnc || null;
      let nextHint = prev.mongoHint || "";
      let verifiedAt = prev.verifiedAt || null;

      if (rawUri) {
        const tested = await testByoMongoConnection(rawUri);
        nextEnc = encryptSecret(rawUri, "mongo-uri");
        nextHint = tested.hint;
        verifiedAt = new Date().toISOString();
        await closeByoConnection(req.user._id);
      } else if (!nextEnc) {
        return res.status(400).json({ ok: false, error: "Paste a valid MongoDB Atlas URI (mongodb+srv://...)." });
      }

      const updateDoc = {
        "userStorage.enabled": true,
        "userStorage.backupEnabled": b.backupEnabled !== undefined ? Boolean(b.backupEnabled) : true,
        "userStorage.mongoUriEnc": nextEnc,
        "userStorage.mongoHint": nextHint,
        "userStorage.maskedHost": extractMaskedMongoHost(nextHint),
        "userStorage.useForSnapshots": useForSnapshots,
        "userStorage.useForBridge": useForBridge,
        "userStorage.verifiedAt": verifiedAt
      };
      if (useForBridge) {
        updateDoc["githubIntegration.bridgeEnabled"] = true;
        updateDoc["githubIntegration.bridgePolicy"] = "persistent_mongodb";
        updateDoc["githubIntegration.bridgeMongoUriEnc"] = nextEnc;
        updateDoc["githubIntegration.bridgeMongoHint"] = nextHint + " (BYO synced)";
      }
      await User.updateOne({ _id: req.user._id }, { $set: updateDoc });
      notifyBackupSync(req.user._id);
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "byo_mongo_saved", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Connected personal BYO MongoDB (" + nextHint + ") for snapshots=" + useForSnapshots + ", bridge=" + useForBridge });
      res.json({ ok: true, hint: nextHint, verifiedAt, message: "Personal MongoDB connected! Your snapshots & failover data now store in your own Atlas DB." });
    } catch (err) { safeError(res, err, "Failed to save BYO MongoDB URI"); }
  });

  app.delete("/api/storage/byo-mongo", requireAuth, async (req, res) => {
    try {
      await closeByoConnection(req.user._id);
      await User.updateOne({ _id: req.user._id }, { $set: { "userStorage.enabled": false, "userStorage.backupEnabled": false, "userStorage.mongoUriEnc": null, "userStorage.mongoHint": "", "userStorage.maskedHost": "", "userStorage.verifiedAt": null } });
      notifyBackupSync(req.user._id);
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "byo_mongo_removed", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Disconnected personal BYO MongoDB storage" });
      res.json({ ok: true, message: "Personal MongoDB disconnected." });
    } catch (err) { safeError(res, err, "Failed to disconnect BYO MongoDB"); }
  });
}

module.exports = {
  getSnapshotPolicy,
  maskMongoUriHint,
  extractMaskedMongoHost,
  normalizeAndValidateTursoUrl,
  inferBackupProvider,
  resolveOwnerBackupConfig,
  testByoMongoConnection,
  resolveSnapshotStorageForOwner,
  closeByoConnection,
  attachUserStorageRoutes
};


