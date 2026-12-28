"use strict";

const crypto = require("crypto");
const os = require("os");
const runtimeConfig = require("./runtime-config");
const { attachAdminMeshRelayRoutes } = require("./relay-registry");

/**
 * Tamper-Proof Founder Admin Vault & 6-Module Command Center (/api/admin/*).
 * Zero secrets live in client/APK code. Every /api/admin/* call strictly requires
 * BOTH a valid Founder user session AND a valid short-lived X-Vault-Token (or
 * HttpOnly rr_adm_vtoken cookie) bound to userId.
 */

const VAULT_TOKEN_COOKIE = "rr_adm_vtoken";
const DEFAULT_VAULT_TTL_MS = 20 * 60 * 1000;
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

function parseCsvEnv(...names) {
  const out = new Set();
  for (const n of names) {
    const raw = String(process.env[n] || "").trim();
    if (!raw) continue;
    for (const part of raw.split(",")) {
      const clean = part.trim().toLowerCase();
      if (clean) out.add(clean);
    }
  }
  return out;
}

function isFounderEligible(userDoc) {
  if (!userDoc || userDoc.suspended) return false;
  const emails = parseCsvEnv("FOUNDER_ADMIN_EMAILS", "SUPER_ADMIN_EMAILS", "FOUNDER_EMAIL");
  const usernames = parseCsvEnv("FOUNDER_USERNAME", "SUPER_ADMIN_USERNAMES");
  if (!emails.size && !usernames.size) return false;
  const e = String(userDoc.email || "").trim().toLowerCase();
  const u = String(userDoc.username || "").trim().toLowerCase();
  return Boolean((e && emails.has(e)) || (u && usernames.has(u)));
}

function timingSafeStrEqual(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (!ab.length || ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function parseCookiesSimple(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function createVaultTokenStore(ttlMs = DEFAULT_VAULT_TTL_MS) {
  const tokens = new Map(); // tokenHash -> { tokenId, userId, username, createdAtMs, expiresAtMs, deviceLabel }
  const lockouts = new Map(); // key -> { failures, lockedUntilMs }

  function hashToken(raw) {
    return crypto.createHash("sha256").update(String(raw || ""), "utf8").digest("hex");
  }

  function isLockedOut(lockKey, nowMs = Date.now()) {
    const rec = lockouts.get(lockKey);
    if (!rec) return { locked: false, remainingMs: 0, failures: 0 };
    if (rec.lockedUntilMs && nowMs < rec.lockedUntilMs) {
      return { locked: true, remainingMs: rec.lockedUntilMs - nowMs, failures: rec.failures };
    }
    if (rec.lockedUntilMs && nowMs >= rec.lockedUntilMs) {
      lockouts.delete(lockKey);
      return { locked: false, remainingMs: 0, failures: 0 };
    }
    return { locked: false, remainingMs: 0, failures: rec.failures };
  }

  function recordFailure(lockKey, nowMs = Date.now()) {
    const cur = lockouts.get(lockKey) || { failures: 0, lockedUntilMs: 0 };
    const failures = cur.failures + 1;
    const lockedUntilMs = failures >= LOCKOUT_THRESHOLD ? nowMs + LOCKOUT_MS : 0;
    lockouts.set(lockKey, { failures, lockedUntilMs });
    return { failures, locked: lockedUntilMs > 0, lockedUntilMs };
  }

  function clearFailures(lockKey) {
    lockouts.delete(lockKey);
  }

  function issue({ userId, username, deviceLabel, nowMs = Date.now() }) {
    const rawToken = "rrv_" + crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(rawToken);
    const tokenId = "vt_" + crypto.randomBytes(6).toString("hex");
    const rec = {
      tokenId,
      userId: String(userId),
      username: String(username || ""),
      deviceLabel: String(deviceLabel || "client").slice(0, 80),
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs
    };
    tokens.set(tokenHash, rec);
    return { rawToken, ...rec };
  }

  function verify(rawToken, userId, nowMs = Date.now()) {
    if (!rawToken || !userId) return null;
    const tokenHash = hashToken(rawToken);
    const rec = tokens.get(tokenHash);
    if (!rec) return null;
    if (nowMs >= rec.expiresAtMs) {
      tokens.delete(tokenHash);
      return null;
    }
    if (rec.userId !== String(userId)) return null;
    return rec;
  }

  function revoke(rawToken) {
    if (!rawToken) return false;
    return tokens.delete(hashToken(rawToken));
  }

  function revokeAllForUser(userId) {
    let count = 0;
    for (const [k, v] of Array.from(tokens.entries())) {
      if (v.userId === String(userId)) { tokens.delete(k); count++; }
    }
    return count;
  }

  function listActive(nowMs = Date.now()) {
    const out = [];
    for (const [k, v] of Array.from(tokens.entries())) {
      if (nowMs >= v.expiresAtMs) { tokens.delete(k); continue; }
      out.push({ tokenId: v.tokenId, userId: v.userId, username: v.username, deviceLabel: v.deviceLabel, createdAt: new Date(v.createdAtMs).toISOString(), expiresAt: new Date(v.expiresAtMs).toISOString() });
    }
    return out;
  }

  return { isLockedOut, recordFailure, clearFailures, issue, verify, revoke, revokeAllForUser, listActive };
}

function attachAdminCommandCenterRoutes(app, deps) {
  const {
    User, Node, ApiToken, AuditLog, SystemConfig,
    resolveSessionUser,
    activeNodes, directPeerService, relayRegistry,
    listClientConnections, disconnectClientConnection, disconnectNode,
    revokeTokenSessions, recordAuditLog, extractClientIp
  } = deps;

  const vaultStore = deps.vaultStore || createVaultTokenStore();
  const auditRing = [];

  function pushAdminAudit(entry) {
    const row = {
      id: "adm_" + crypto.randomBytes(6).toString("hex"),
      timestamp: new Date().toISOString(),
      ...entry
    };
    auditRing.unshift(row);
    if (auditRing.length > 200) auditRing.length = 200;
    if (typeof recordAuditLog === "function") {
      try {
        recordAuditLog({
          category: "ADMIN_VAULT",
          action: row.action || "admin_action",
          level: row.level || "info",
          actor: row.actor || "founder",
          ip: row.ip || "",
          message: row.message || (row.key ? (row.key + ": " + JSON.stringify(row.oldValue) + " -> " + JSON.stringify(row.newValue)) : row.action)
        });
      } catch {}
    }
    return row;
  }

  runtimeConfig.init({
    SystemConfigModel: SystemConfig,
    onAudit: (ev) => pushAdminAudit({
      action: ev.action,
      level: "info",
      actor: ev.actor,
      key: ev.key,
      oldValue: ev.oldValue,
      newValue: ev.newValue,
      message: "Config " + ev.key + ": " + JSON.stringify(ev.oldValue) + " -> " + JSON.stringify(ev.newValue)
    })
  });

  function extractVaultToken(req) {
    const hdr = String(req.headers["x-vault-token"] || "").trim();
    if (hdr) return hdr;
    const cookies = parseCookiesSimple(req.headers.cookie);
    return String(cookies[VAULT_TOKEN_COOKIE] || "").trim();
  }

  async function requireVaultAuth(req, res, next) {
    try {
      res.setHeader("Cache-Control", "no-store, private");
      const session = await resolveSessionUser(req);
      if (!session || !session.user) {
        return res.status(401).json({ ok: false, error: "Authentication required" });
      }
      if (!isFounderEligible(session.user)) {
        return res.status(403).json({ ok: false, error: "Founder access required" });
      }
      const rawToken = extractVaultToken(req);
      const verified = vaultStore.verify(rawToken, session.user._id);
      if (!verified) {
        return res.status(401).json({ ok: false, error: "Admin vault locked or expired" });
      }
      req.user = session.user;
      req.adminVaultToken = rawToken;
      req.adminVaultSession = verified;
      return next();
    } catch {
      return res.status(401).json({ ok: false, error: "Vault authorization failed" });
    }
  }

  // --- Unlock / Lock ---
  app.post("/api/admin/vault/unlock", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    const ip = typeof extractClientIp === "function" ? extractClientIp(req) : "";
    try {
      const session = await resolveSessionUser(req);
      if (!session || !session.user) return res.status(401).json({ ok: false, error: "Authentication required" });
      if (!isFounderEligible(session.user)) {
        pushAdminAudit({ action: "vault_unlock_denied", level: "warn", actor: session.user.username || session.user.email, ip, message: "Non-founder attempted vault unlock" });
        return res.status(403).json({ ok: false, error: "Founder access required" });
      }

      const lockKey = "vlt:" + String(session.user._id);
      const lockState = vaultStore.isLockedOut(lockKey);
      if (lockState.locked) {
        const mins = Math.ceil(lockState.remainingMs / 60000);
        return res.status(429).json({ ok: false, error: "Vault temporarily locked after failed attempts. Retry in " + mins + "m.", lockedUntilMs: Date.now() + lockState.remainingMs });
      }

      const expectedSecret = String(process.env.ADMIN_VAULT_SECRET || "").trim();
      const providedSecret = String((req.body && req.body.vaultSecret) || "").trim();
      if (!expectedSecret) {
        return res.status(503).json({ ok: false, error: "ADMIN_VAULT_SECRET is not configured on server" });
      }
      if (!timingSafeStrEqual(providedSecret, expectedSecret)) {
        const fail = vaultStore.recordFailure(lockKey);
        pushAdminAudit({
          action: fail.locked ? "vault_lockout" : "vault_unlock_failed",
          level: fail.locked ? "error" : "warn",
          actor: session.user.username || session.user.email,
          ip,
          message: fail.locked ? "Vault locked for 15m after 5 failed attempts" : ("Invalid vault secret (attempt " + fail.failures + "/" + LOCKOUT_THRESHOLD + ")")
        });
        return res.status(fail.locked ? 429 : 403).json({
          ok: false,
          error: fail.locked ? "Vault locked for 15 minutes after 5 failed attempts." : "Invalid vault secret",
          attemptsRemaining: Math.max(0, LOCKOUT_THRESHOLD - fail.failures)
        });
      }

      vaultStore.clearFailures(lockKey);
      const issued = vaultStore.issue({
        userId: session.user._id,
        username: session.user.username || session.user.email,
        deviceLabel: String((req.body && req.body.deviceLabel) || req.headers["user-agent"] || "client").slice(0, 64)
      });

      const cookieOpts = [
        VAULT_TOKEN_COOKIE + "=" + encodeURIComponent(issued.rawToken),
        "HttpOnly", "SameSite=Strict", "Path=/api/admin",
        "Max-Age=" + Math.floor(DEFAULT_VAULT_TTL_MS / 1000)
      ];
      if (process.env.COOKIE_SECURE === "true" || process.env.NODE_ENV === "production") cookieOpts.push("Secure");
      res.setHeader("Set-Cookie", cookieOpts.join("; "));

      pushAdminAudit({ action: "vault_unlocked", level: "info", actor: session.user.username || session.user.email, ip, message: "Founder admin vault unlocked" });
      return res.json({
        ok: true,
        vaultToken: issued.rawToken,
        tokenId: issued.tokenId,
        expiresAt: new Date(issued.expiresAtMs).toISOString(),
        expiresAtMs: issued.expiresAtMs
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: (err && err.message) || "Unlock failed" });
    }
  });

  app.post("/api/admin/vault/lock", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    const raw = extractVaultToken(req);
    vaultStore.revoke(raw);
    res.setHeader("Set-Cookie", VAULT_TOKEN_COOKIE + "=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0");
    pushAdminAudit({ action: "vault_locked", level: "info", actor: (req.user && req.user.username) || "founder", ip: typeof extractClientIp === "function" ? extractClientIp(req) : "", message: "Founder admin vault locked" });
    res.json({ ok: true });
  });

  // --- Module 1: Command Center (Overview + Panic) ---
  app.get("/api/admin/overview", requireVaultAuth, async (_req, res) => {
    const mem = process.memoryUsage();
    let totalWssHub = 0;
    let totalWssDirect = 0;
    let globalOpsPerSec = 0;
    const onlineNodes = activeNodes ? activeNodes.size : 0;
    if (activeNodes) {
      for (const rec of activeNodes.values()) {
        if (!rec) continue;
        const conns = typeof listClientConnections === "function" ? listClientConnections(rec.nodeId, rec.ownerId) : [];
        for (const c of conns) {
          if (c.transport === "direct") totalWssDirect++;
          else totalWssHub++;
        }
        if (rec.lastTelemetry && rec.lastTelemetry.redis && rec.lastTelemetry.redis.opsPerSec) {
          globalOpsPerSec += Number(rec.lastTelemetry.redis.opsPerSec || 0);
        }
      }
    }
    res.json({
      ok: true,
      hub: {
        uptimeSec: Math.floor(process.uptime()),
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        totalSysMemBytes: os.totalmem(),
        nodeVersion: process.version
      },
      metrics: {
        onlineNodes,
        totalWssHub,
        totalWssDirect,
        totalWss: totalWssHub + totalWssDirect,
        globalOpsPerSec
      },
      switches: {
        maintenanceMode: Boolean(runtimeConfig.get("maintenanceMode")),
        maintenanceMessage: String(runtimeConfig.get("maintenanceMessage") || ""),
        signupEnabled: Boolean(runtimeConfig.get("signupEnabled")),
        directPeerEnabled: Boolean(runtimeConfig.get("directPeerEnabled"))
      },
      activeVaultSessions: vaultStore.listActive().length
    });
  });

  app.post("/api/admin/panic", requireVaultAuth, async (req, res) => {
    const actor = req.user.username || req.user.email;
    await runtimeConfig.set("maintenanceMode", true, { actor });
    let kickedApps = 0;
    if (activeNodes) {
      for (const rec of activeNodes.values()) {
        const conns = typeof listClientConnections === "function" ? listClientConnections(rec.nodeId, rec.ownerId) : [];
        for (const c of conns) {
          if (typeof disconnectClientConnection === "function" && disconnectClientConnection(c.connId, rec.ownerId, "Emergency panic lock")) {
            kickedApps++;
          }
        }
      }
    }
    if (relayRegistry && typeof relayRegistry.revokeAllRoutes === "function") {
      relayRegistry.revokeAllRoutes("Emergency panic lock");
    }
    pushAdminAudit({ action: "panic_lock", level: "error", actor, ip: typeof extractClientIp === "function" ? extractClientIp(req) : "", message: "Panic lock activated; kicked " + kickedApps + " app session(s)" });
    res.json({ ok: true, maintenanceMode: true, kickedApps });
  });

  // --- Module 2: Runtime Engine & Limits ---
  app.get("/api/admin/runtime-config", requireVaultAuth, (_req, res) => {
    res.json({ ok: true, configs: runtimeConfig.getAll() });
  });

  app.patch("/api/admin/runtime-config/:key", requireVaultAuth, async (req, res) => {
    try {
      const updated = await runtimeConfig.set(req.params.key, req.body && req.body.value, {
        actor: req.user.username || req.user.email
      });
      res.json({ ok: true, updated, configs: runtimeConfig.getAll() });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/admin/runtime-config/:key/reset", requireVaultAuth, async (req, res) => {
    try {
      const updated = await runtimeConfig.reset(req.params.key, {
        actor: req.user.username || req.user.email
      });
      res.json({ ok: true, updated, configs: runtimeConfig.getAll() });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  // --- Module 3: Users, Quotas & Firewall ---
  app.get("/api/admin/users", requireVaultAuth, async (req, res) => {
    try {
      const q = String(req.query.q || "").trim().toLowerCase();
      const rows = await User.find({}).select("username email role suspended quotas createdAt").limit(200).lean();
      const filtered = q
        ? rows.filter((u) => (String(u.username || "") + " " + String(u.email || "")).toLowerCase().includes(q))
        : rows;
      res.json({
        ok: true,
        users: filtered.map((u) => ({
          id: String(u._id),
          username: u.username,
          email: u.email,
          role: u.role || "user",
          suspended: Boolean(u.suspended),
          quotas: u.quotas || {},
          createdAt: u.createdAt
        }))
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.patch("/api/admin/users/:userId/quotas", requireVaultAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const bounds = { maxNodes: [1, 500], maxTokens: [1, 2000], maxWsPerToken: [1, 2000], rateLimitPerMin: [10, 200000] };
      const patch = {};
      for (const [k, [min, max]] of Object.entries(bounds)) {
        if (b[k] === undefined) continue;
        if (b[k] === null || b[k] === "") { patch["quotas." + k] = null; continue; }
        const n = Math.round(Number(b[k]));
        if (!Number.isFinite(n) || n < min || n > max) return res.status(400).json({ ok: false, error: k + " must be " + min + ".." + max });
        patch["quotas." + k] = n;
      }
      const u = await User.findByIdAndUpdate(req.params.userId, { $set: patch }, { returnDocument: "after" }).select("username quotas").lean();
      if (!u) return res.status(404).json({ ok: false, error: "User not found" });
      pushAdminAudit({ action: "user_quotas_updated", level: "info", actor: req.user.username, message: "Updated quotas for " + u.username + ": " + JSON.stringify(patch) });
      res.json({ ok: true, quotas: u.quotas || {} });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/admin/users/:userId/suspend", requireVaultAuth, async (req, res) => {
    try {
      const suspended = Boolean(req.body && req.body.suspended);
      const u = await User.findByIdAndUpdate(req.params.userId, { $set: { suspended } }, { returnDocument: "after" }).select("username suspended").lean();
      if (!u) return res.status(404).json({ ok: false, error: "User not found" });
      pushAdminAudit({ action: suspended ? "user_suspended" : "user_unsuspended", level: "warn", actor: req.user.username, message: (suspended ? "Suspended " : "Unsuspended ") + u.username });
      res.json({ ok: true, suspended: u.suspended });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/admin/users/:userId/revoke-all", requireVaultAuth, async (req, res) => {
    try {
      const toks = await ApiToken.find({ ownerId: req.params.userId }).select("tokenHash").lean();
      let closed = 0;
      for (const t of toks) {
        if (typeof revokeTokenSessions === "function") closed += revokeTokenSessions(t.tokenHash, "Revoked by Founder Admin");
      }
      pushAdminAudit({ action: "user_tokens_revoked", level: "warn", actor: req.user.username, message: "Revoked sessions for userId=" + req.params.userId + " (" + closed + " sockets)" });
      res.json({ ok: true, closedSockets: closed });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // --- Module 4: Live Fleet & Kill Switch ---
  app.get("/api/admin/fleet", requireVaultAuth, (_req, res) => {
    const nodes = [];
    const connections = [];
    if (activeNodes) {
      for (const rec of activeNodes.values()) {
        if (!rec) continue;
        nodes.push({
          nodeId: rec.nodeId,
          ownerId: String(rec.ownerId || ""),
          agentVersion: rec.agentVersion || "",
          runtimeType: rec.runtimeType || "",
          appVersion: rec.appVersion || "",
          deviceMeta: rec.deviceMeta || null,
          connectedAt: rec.connectedAt || null
        });
        const conns = typeof listClientConnections === "function" ? listClientConnections(rec.nodeId, rec.ownerId) : [];
        for (const c of conns) connections.push({ ...c, ownerId: String(rec.ownerId || "") });
      }
    }
    res.json({ ok: true, nodes, connections });
  });

  app.post("/api/admin/fleet/kick-session", requireVaultAuth, (req, res) => {
    const connId = String((req.body && req.body.connId) || "").trim();
    const ownerId = String((req.body && req.body.ownerId) || "").trim();
    if (!connId || !ownerId) return res.status(400).json({ ok: false, error: "connId and ownerId required" });
    const ok = typeof disconnectClientConnection === "function" && disconnectClientConnection(connId, ownerId, "Kicked by Founder Admin");
    if (!ok) return res.status(404).json({ ok: false, error: "Session not found" });
    pushAdminAudit({ action: "admin_kick_session", level: "warn", actor: req.user.username, message: "Kicked session " + connId });
    res.json({ ok: true });
  });

  app.post("/api/admin/fleet/disconnect-node", requireVaultAuth, (req, res) => {
    const nodeId = String((req.body && req.body.nodeId) || "").trim();
    if (!nodeId) return res.status(400).json({ ok: false, error: "nodeId required" });
    if (typeof disconnectNode === "function") disconnectNode(nodeId, 4408, "Disconnected by Founder Admin");
    pushAdminAudit({ action: "admin_disconnect_node", level: "warn", actor: req.user.username, message: "Disconnected node " + nodeId });
    res.json({ ok: true });
  });

  // --- Module 5: Broadcasts & Rollouts ---
  app.post("/api/admin/broadcasts", requireVaultAuth, async (req, res) => {
    const b = req.body || {};
    if (b.targetAgentNpmVersion !== undefined) await runtimeConfig.set("targetAgentNpmVersion", b.targetAgentNpmVersion, { actor: req.user.username });
    if (b.minAndroidApkVersion !== undefined) await runtimeConfig.set("minAndroidApkVersion", b.minAndroidApkVersion, { actor: req.user.username });
    if (b.forceUpdateBanner !== undefined) await runtimeConfig.set("forceUpdateBanner", Boolean(b.forceUpdateBanner), { actor: req.user.username });
    if (b.maintenanceMode !== undefined) await runtimeConfig.set("maintenanceMode", Boolean(b.maintenanceMode), { actor: req.user.username });
    if (b.maintenanceMessage !== undefined) await runtimeConfig.set("maintenanceMessage", String(b.maintenanceMessage || ""), { actor: req.user.username });
    res.json({ ok: true, configs: runtimeConfig.getAll() });
  });

  // --- Module 6: Security & Audit Trail ---
  app.get("/api/admin/audit", requireVaultAuth, async (_req, res) => {
    let dbLogs = [];
    if (AuditLog && AuditLog.db && AuditLog.db.readyState === 1) {
      try {
        dbLogs = await AuditLog.find({ category: "ADMIN_VAULT" }).sort({ createdAt: -1 }).limit(60).lean();
      } catch {}
    }
    res.json({
      ok: true,
      recentEvents: auditRing.slice(0, 80),
      dbLogs,
      activeVaultSessions: vaultStore.listActive()
    });
  });

  if (relayRegistry) {
    attachAdminMeshRelayRoutes(app, "/api/admin", requireVaultAuth, relayRegistry, pushAdminAudit);
  }

  return { vaultStore, requireVaultAuth, pushAdminAudit };
}

module.exports = {
  VAULT_TOKEN_COOKIE,
  DEFAULT_VAULT_TTL_MS,
  LOCKOUT_THRESHOLD,
  LOCKOUT_MS,
  isFounderEligible,
  createVaultTokenStore,
  attachAdminCommandCenterRoutes
};
