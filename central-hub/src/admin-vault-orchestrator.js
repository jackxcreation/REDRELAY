"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const mongoose = require("mongoose");
const {
  User, Session, Node, ApiToken, DatabaseRecord, SystemConfig, AuditLog, ErrorLog,
  PairingSession, Alert, NodeSnapshot, BridgeState, BridgeDeadLetter, GithubWorkflowRun,
  SponsorTip, SupportTicket, PlatformSetting, AdminVaultSession
} = require("./models");
const { recordAuditLog, recordErrorLog } = require("./db-logger");
const {
  sha256, hmacTokenHash, randomHex, safeEqual, hashPasswordAsync, verifyPasswordAsync,
  parseCookies, isPrivateOrReservedIp
} = require("./utils/crypto");
const { sendAdminOpsAlert, getBridgeConfig, sendUserTelegramAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert, sendUserEmailAlert, getEmailBridgeStatus } = require("./utils/email-bridge");
const { primaryHubLease } = require("./hub-lease");
const { runAtlasStorageGuard, sendDailyAdminDigest, getPlatformGuardStatus } = require("./platform-guard");
const { deactivateBridge } = require("./bridge-buffer");
const {
  activeNodes, hotCache, clientSocketsByNodeId, listClientConnections,
  disconnectClientConnection, revokeTokenSessions, revokeNodeClientSessions,
  invalidateAuthCache, sendToNode, disconnectNode, broadcastToOwner,
  broadcastNoticeToNodeClients, getNodeFailoverRoute, getActiveNodeForOwner, resolveEffectiveNodeId, getLatencyStats
} = require("./relay");


function resolveLiveNodeRecord(nodeDoc) {
  if (!nodeDoc) return { live: null, online: false, effectiveNodeId: "", redis: null, telemetry: null };
  const ownerId = nodeDoc.ownerId ? String(nodeDoc.ownerId) : "";
  const isVirtual = String(nodeDoc.runtimeType || "").toLowerCase() === "github" || Boolean(getNodeFailoverRoute(nodeDoc.nodeId));
  let live = isVirtual && ownerId ? getActiveNodeForOwner(nodeDoc.nodeId, ownerId) : activeNodes.get(nodeDoc.nodeId);
  if ((!live || !live.ws || live.ws.readyState !== 1) && ownerId) {
    live = getActiveNodeForOwner(nodeDoc.nodeId, ownerId);
  }
  const online = Boolean(live && live.ws && live.ws.readyState === 1);
  const effectiveNodeId = ownerId ? resolveEffectiveNodeId(nodeDoc.nodeId, ownerId) : nodeDoc.nodeId;
  const redis = (online && live.lastRedis) ? live.lastRedis : (nodeDoc.lastRedisSummary || nodeDoc.lastRedis || null);
  const telemetry = (online && live.lastTelemetry) ? live.lastTelemetry : (nodeDoc.lastTelemetry || null);
  return { live: online ? live : null, online, effectiveNodeId, redis, telemetry };
}

function countNodeWsClients(nodeId, effectiveNodeId) {
  const seen = new Set();
  for (const id of [nodeId, effectiveNodeId]) {
    const s = id ? clientSocketsByNodeId.get(id) : null;
    if (s) for (const ws of s) seen.add(ws);
  }
  return seen.size;
}

function tokenizeAdminCli(str) {
  const out = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || ""))) !== null) {
    out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

const VAULT_COOKIE_NAME = "rr_adm_vlt";
const VAULT_TTL_MS = 30 * 60 * 1000;
const VAULT_MAX_ABS_MS = 2 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 120 * 1000;
const OTP_TTL_MS = 3 * 60 * 1000;
const ADMIN_ASSETS_DIR = path.join(__dirname, "admin-assets");

const pendingChallenges = new Map();
const vaultFailBuckets = new Map();

let cachedPlatformSettings = {
  announcement: { active: false, level: "info", message: "", link: "", linkText: "", dismissible: true, updatedAt: null },
  maintenanceMode: false,
  maintenanceMessage: "RedRelay Central Hub is undergoing scheduled maintenance. Please check back shortly.",
  signupsDisabled: false,
  requireByoMongoForSnapshots: false,
  hubSnapshotCapMb: 2,
  requireEmailVerification: false,
  maxNodesPerUser: 20,
  maxTokensPerUser: 60,
  bannedIps: []
};
let cachedBannedIpSet = new Set();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pendingChallenges.entries()) if (now > v.expiresAtMs) pendingChallenges.delete(k);
  for (const [k, v] of vaultFailBuckets.entries()) if (now > v.resetAtMs) vaultFailBuckets.delete(k);
}, 30000).unref();

function getSuperAdminAllowlist() {
  const rawUsers = String(
    process.env.SUPER_ADMIN_USERNAMES ||
    process.env.SUPPORT_ADMIN_USERNAMES ||
    process.env.ADMIN_USERNAMES ||
    process.env.FOUNDER_USERNAME ||
    "jack09"
  );
  const rawEmails = String(process.env.SUPER_ADMIN_EMAILS || process.env.SUPPORT_ADMIN_EMAILS || process.env.ADMIN_EMAILS || "");
  return {
    usernames: new Set(rawUsers.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)),
    emails: new Set(rawEmails.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
  };
}

function isSuperAdminUser(userDoc) {
  if (!userDoc || userDoc.suspended) return false;
  if (String(userDoc.role || "").toLowerCase() === "admin") return true;
  const { usernames, emails } = getSuperAdminAllowlist();
  const u = String(userDoc.username || "").trim().toLowerCase();
  const e = String(userDoc.email || "").trim().toLowerCase();
  return Boolean((u && usernames.has(u)) || (e && emails.has(e)));
}

function isLoopbackIp(ip) {
  const clean = String(ip || "").trim().replace(/^::ffff:/i, "");
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
}

function isGlobalIpBanned(ip) {
  const clean = String(ip || "").trim().replace(/^::ffff:/i, "");
  if (!clean || isLoopbackIp(clean)) return false;
  return cachedBannedIpSet.has(clean);
}

function getPlatformSettings() {
  return cachedPlatformSettings;
}

async function loadPlatformSettingsOnStartup() {
  try {
    if (mongoose.connection.readyState !== 1) return cachedPlatformSettings;
    const doc = await PlatformSetting.findOne({ key: "platform_global" }).lean();
    if (doc && doc.value && typeof doc.value === "object") {
      const v = doc.value;
      cachedPlatformSettings = Object.assign({}, cachedPlatformSettings, {
        announcement: Object.assign({}, cachedPlatformSettings.announcement, v.announcement || {}),
        maintenanceMode: Boolean(v.maintenanceMode),
        maintenanceMessage: String(v.maintenanceMessage || cachedPlatformSettings.maintenanceMessage).slice(0, 300),
        signupsDisabled: Boolean(v.signupsDisabled),
        requireByoMongoForSnapshots: Boolean(v.requireByoMongoForSnapshots),
        hubSnapshotCapMb: Math.max(0.5, Math.min(16, Number(v.hubSnapshotCapMb || 2))),
        requireEmailVerification: Boolean(v.requireEmailVerification),
        maxNodesPerUser: Math.max(1, Math.min(500, Number(v.maxNodesPerUser || 20))),
        maxTokensPerUser: Math.max(1, Math.min(1000, Number(v.maxTokensPerUser || 60))),
        bannedIps: Array.isArray(v.bannedIps) ? v.bannedIps.filter((x) => x && x.ip) : []
      });
      cachedBannedIpSet = new Set(cachedPlatformSettings.bannedIps.map((x) => String(x.ip).trim().replace(/^::ffff:/i, "")));
    }
  } catch (err) {
    console.warn("[AdminVault] Failed to load platform settings:", err.message);
  }
  return cachedPlatformSettings;
}

async function savePlatformSettings(nextVal, actor) {
  cachedPlatformSettings = nextVal;
  cachedBannedIpSet = new Set((nextVal.bannedIps || []).map((x) => String(x.ip).trim().replace(/^::ffff:/i, "")));
  await PlatformSetting.findOneAndUpdate(
    { key: "platform_global" },
    { $set: { value: nextVal, updatedBy: String(actor || "admin") } },
    { upsert: true, returnDocument: "after" }
  );
}

async function getVaultConfig() {
  const doc = await PlatformSetting.findOne({ key: "admin_vault_config" }).lean().catch(() => null);
  return (doc && doc.value && typeof doc.value === "object") ? doc.value : { require2fa: false, passphraseSalt: "", passphraseHash: "", rotatedAt: null };
}

function setVaultCookie(req, res, rawToken, maxAgeSec) {
  const secure = process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
  const parts = [
    VAULT_COOKIE_NAME + "=" + encodeURIComponent(rawToken),
    "Path=/api/_sys/v",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=" + Math.max(0, Math.floor(maxAgeSec))
  ];
  if (secure) parts.push("Secure");
  const existing = res.getHeader("Set-Cookie");
  if (!existing) res.setHeader("Set-Cookie", parts.join("; "));
  else if (Array.isArray(existing)) res.setHeader("Set-Cookie", existing.concat([parts.join("; ")]));
  else res.setHeader("Set-Cookie", [existing, parts.join("; ")]);
}

function stealthNotFound(res) {
  res.setHeader("Cache-Control", "no-store, private");
  return res.status(404).type("text/plain").send("Not Found");
}

function hashUa(req) {
  return sha256(String((req && req.headers && req.headers["user-agent"]) || "unknown").slice(0, 240));
}

function checkVaultBruteForce(key) {
  const now = Date.now();
  const e = vaultFailBuckets.get(key);
  if (!e || now > e.resetAtMs) return { locked: false, count: 0, retrySec: 0 };
  return { locked: e.count >= 5, count: e.count, retrySec: Math.ceil((e.resetAtMs - now) / 1000) };
}

function recordVaultFailure(key, actor, ip, reason) {
  const now = Date.now();
  let e = vaultFailBuckets.get(key);
  if (!e || now > e.resetAtMs) {
    e = { count: 1, resetAtMs: now + 15 * 60 * 1000 };
    vaultFailBuckets.set(key, e);
  } else {
    e.count++;
  }
  if (e.count >= 3) {
    const alertPayload = {
      code: "SECURITY_ADMIN_VAULT_FAIL",
      severity: "critical",
      title: "Admin Vault Verification Failure Detected",
      actor: actor || "unknown",
      message: "Repeated failed Admin Vault unlock attempts (" + e.count + "/5). Reason: " + reason,
      fields: { IP: ip, Attempts: String(e.count) + "/5", Reason: reason },
      tab: "logs"
    };
    sendAdminOpsAlert(alertPayload).catch(() => {});
    sendAdminEmailAlert(alertPayload).catch(() => {});
  }
  return e.count;
}

async function revokeVaultCookieForRequest(req, res) {
  try {
    const cookies = parseCookies(req);
    const raw = cookies[VAULT_COOKIE_NAME];
    if (raw) {
      await AdminVaultSession.deleteOne({ tokenHash: hmacTokenHash(raw) }).catch(() => {});
    }
  } catch {}
  if (res) setVaultCookie(req, res, "", 0);
}

async function resolveElevatedVault(req, resolveSessionUser) {
  const base = await resolveSessionUser(req);
  if (!base || !base.user || !isSuperAdminUser(base.user)) return null;
  const cookies = parseCookies(req);
  const raw = cookies[VAULT_COOKIE_NAME];
  if (!raw) return null;
  const tokenHash = hmacTokenHash(raw);
  const vs = await AdminVaultSession.findOne({
    tokenHash,
    userId: base.user._id,
    mainSessionId: base.sessionId,
    expiresAt: { $gt: new Date() }
  }).lean();
  if (!vs) return null;
  if (vs.uaHash && vs.uaHash !== hashUa(req)) return null;
  if (vs.absoluteExpiresAt && new Date(vs.absoluteExpiresAt).getTime() <= Date.now()) return null;
  const nextExp = new Date(Math.min(Date.now() + VAULT_TTL_MS, new Date(vs.absoluteExpiresAt || Date.now() + VAULT_TTL_MS).getTime()));
  AdminVaultSession.updateOne({ _id: vs._id }, { $set: { lastActiveAt: new Date(), expiresAt: nextExp } }).catch(() => {});
  return { user: base.user, sessionId: base.sessionId, vault: vs, nextExpiresAt: nextExp };
}

function cleanStr(v, max) {
  return String(v ?? "").replace(/[\u0000-\u001F]/g, "").trim().slice(0, max);
}

function safeCsvCell(v) {
  let s = String(v ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function attachAdminVaultRoutes(app, deps) {
  const { resolveSessionUser, extractClientIp, hitRateLimit, rateBuckets, hubReadiness, HUB_VERSION } = deps;

  // 1. STEALTH TRAP: Standard /admin URLs ALWAYS return 404 Not Found (Zero Enumeration!)
  const STEALTH_TRAP_PATHS = [
    "/admin", "/admin/*", "/administrator", "/administrator/*",
    "/superadmin", "/superadmin/*", "/wp-admin", "/wp-admin/*",
    "/console/admin", "/panel/admin", "/root-admin", "/secret-admin"
  ];
  app.all(STEALTH_TRAP_PATHS, (req, res) => {
    const ip = extractClientIp(req);
    if (!hitRateLimit("adm_probe_log:" + ip, 3, 10 * 60 * 1000)) {
      recordErrorLog({
        source: "auth", statusCode: 404, code: "ADMIN_PROBE",
        message: "Stealth trap triggered on " + req.originalUrl + " from " + ip,
        path: req.originalUrl, method: req.method, ip
      });
    }
    return stealthNotFound(res);
  });

  // Middleware: Strictly requires elevated cryptographic Vault session, else returns STEALTH 404!
  async function requireAdminVault(req, res, next) {
    try {
      res.setHeader("Cache-Control", "no-store, private");
      const elevated = await resolveElevatedVault(req, resolveSessionUser);
      if (!elevated) return stealthNotFound(res);
      if (req.method !== "GET" && req.method !== "HEAD") {
        if (req.headers["x-requested-with"] !== "RedRelayUI") return stealthNotFound(res);
        const providedNonce = String(req.headers["x-admin-nonce"] || "").trim();
        if (!providedNonce || !safeEqual(providedNonce, elevated.vault.csrfNonce)) {
          return res.status(403).json({ ok: false, error: "Invalid admin vault nonce. Refresh vault session." });
        }
      }
      req.user = elevated.user;
      req.sessionId = elevated.sessionId;
      req.adminVault = elevated.vault;
      req.adminVaultExpiresAt = elevated.nextExpiresAt;
      next();
    } catch {
      return stealthNotFound(res);
    }
  }

  // 2. PUBLIC NON-SENSITIVE ANNOUNCEMENT & MAINTENANCE STATUS
  app.get("/api/public/announcement", (_req, res) => {
    const ps = getPlatformSettings();
    const ann = ps.announcement && ps.announcement.active && ps.announcement.message
      ? { active: true, level: ps.announcement.level || "info", message: ps.announcement.message, link: ps.announcement.link || "", linkText: ps.announcement.linkText || "Learn more", dismissible: ps.announcement.dismissible !== false, updatedAt: ps.announcement.updatedAt }
      : null;
    res.json({ ok: true, announcement: ann, maintenance: { active: Boolean(ps.maintenanceMode), message: ps.maintenanceMessage || "" } });
  });

  // 3. SECRET KNOCK ENDPOINT (Returns 404 for ANY non-founder user — 100% invisible!)
  app.post("/api/_sys/v/knock", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, private");
      if (req.headers["x-requested-with"] !== "RedRelayUI") return stealthNotFound(res);
      const base = await resolveSessionUser(req);
      if (!base || !base.user || !isSuperAdminUser(base.user)) return stealthNotFound(res);
      const ip = extractClientIp(req);
      if (hitRateLimit("adm_knock:" + ip, 20, 5 * 60 * 1000)) return stealthNotFound(res);

      const elevated = await resolveElevatedVault(req, resolveSessionUser);
      if (elevated) {
        return res.json({
          ok: true,
          alreadyUnlocked: true,
          csrfNonce: elevated.vault.csrfNonce,
          expiresAt: elevated.nextExpiresAt.toISOString(),
          ttlSec: Math.max(0, Math.floor((elevated.nextExpiresAt.getTime() - Date.now()) / 1000))
        });
      }

      const envSecret = String(process.env.ADMIN_VAULT_SECRET || "").trim();
      const vCfg = await getVaultConfig();
      const hasDbPass = Boolean(vCfg.passphraseHash && vCfg.passphraseSalt);
      const setupRequired = !envSecret && !hasDbPass;
      const tgCfg = getBridgeConfig();
      const emSt = getEmailBridgeStatus();
      const otpAvailable = Boolean((tgCfg.serverUrl && tgCfg.secret) || (emSt && emSt.configured));
      const otpRequired = otpAvailable && (String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true" || Boolean(vCfg.require2fa));

      const challengeId = "ch_" + randomHex(20);
      if (pendingChallenges.size >= 500) {
        const oldest = pendingChallenges.keys().next().value;
        if (oldest) pendingChallenges.delete(oldest);
      }
      pendingChallenges.set(challengeId, {
        userId: String(base.user._id),
        sessionId: String(base.sessionId),
        ip,
        uaHash: hashUa(req),
        otpHash: "",
        otpExpiresAtMs: 0,
        otpRequested: false,
        expiresAtMs: Date.now() + CHALLENGE_TTL_MS
      });

      return res.json({
        ok: true,
        alreadyUnlocked: false,
        challengeId,
        username: base.user.username,
        setupRequired,
        envLocked: Boolean(envSecret),
        otpAvailable,
        otpRequired
      });
    } catch {
      return stealthNotFound(res);
    }
  });

  // 4. DISPATCH 6-DIGIT 2FA OTP TO TELEGRAM + EMAIL
  app.post("/api/_sys/v/otp", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, private");
      if (req.headers["x-requested-with"] !== "RedRelayUI") return stealthNotFound(res);
      const base = await resolveSessionUser(req);
      if (!base || !base.user || !isSuperAdminUser(base.user)) return stealthNotFound(res);
      const ip = extractClientIp(req);
      if (hitRateLimit("adm_otp:" + String(base.user._id), 4, 10 * 60 * 1000)) {
        return res.status(429).json({ ok: false, error: "Too many OTP requests. Wait a few minutes." });
      }
      const challengeId = String((req.body && req.body.challengeId) || "").trim();
      const ch = pendingChallenges.get(challengeId);
      if (!ch || Date.now() > ch.expiresAtMs || ch.userId !== String(base.user._id) || ch.sessionId !== String(base.sessionId) || ch.uaHash !== hashUa(req)) {
        return res.status(400).json({ ok: false, error: "Challenge expired. Re-trigger secret knock." });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      ch.otpHash = sha256("rr_adm_otp:" + challengeId + ":" + otp);
      ch.otpExpiresAtMs = Date.now() + OTP_TTL_MS;
      ch.otpRequested = true;
      ch.expiresAtMs = Math.max(ch.expiresAtMs, ch.otpExpiresAtMs);

      const payload = {
        code: "SECURITY_ADMIN_VAULT_OTP",
        severity: "warn",
        title: "RedRelay Super Admin Vault 2FA Code",
        actor: base.user.username,
        message: "One-time Vault verification code: " + otp + " (valid for 3 minutes). Ignore if not requested by you.",
        fields: { OTP: otp, User: base.user.username, IP: ip, Expires: "3 minutes" },
        tab: "logs"
      };
      await Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]);
      return res.json({ ok: true, message: "6-digit Vault OTP sent to your configured Founder Telegram / Email." });
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Failed to dispatch OTP: " + err.message });
    }
  });

  // 5. MULTI-FACTOR VAULT UNLOCK
  app.post("/api/_sys/v/unlock", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-store, private");
      if (req.headers["x-requested-with"] !== "RedRelayUI") return stealthNotFound(res);
      const base = await resolveSessionUser(req);
      if (!base || !base.user || !isSuperAdminUser(base.user)) return stealthNotFound(res);
      const ip = extractClientIp(req);
      const bfKey = "vbf:" + String(base.user._id) + ":" + ip;
      const bf = checkVaultBruteForce(bfKey);
      if (bf.locked) {
        return res.status(429).json({ ok: false, error: "Vault temporarily locked due to failed attempts. Retry in " + bf.retrySec + "s." });
      }

      const body = req.body || {};
      const challengeId = String(body.challengeId || "").trim();
      const accountPassword = String(body.accountPassword || "");
      const vaultSecret = String(body.vaultSecret || "");
      const otpCode = String(body.otpCode || "").trim();

      const ch = pendingChallenges.get(challengeId);
      if (!ch || Date.now() > ch.expiresAtMs || ch.userId !== String(base.user._id) || ch.sessionId !== String(base.sessionId) || ch.uaHash !== hashUa(req)) {
        return res.status(400).json({ ok: false, error: "Verification challenge expired. Trigger secret knock again." });
      }

      // Layer 1: Account password verification
      const passOk = await verifyPasswordAsync(accountPassword, base.user.passwordSalt, base.user.passwordHash);
      if (!passOk) {
        recordVaultFailure(bfKey, base.user.username, ip, "Invalid account password");
        return res.status(401).json({ ok: false, error: "Account password verification failed." });
      }

      // Layer 2: Master Vault Passphrase verification or First-Time Setup
      const envSecret = String(process.env.ADMIN_VAULT_SECRET || "").trim();
      const vCfg = await getVaultConfig();
      const hasDbPass = Boolean(vCfg.passphraseHash && vCfg.passphraseSalt);
      let vaultOk = false;
      if (envSecret) {
        vaultOk = Boolean(vaultSecret) && safeEqual(sha256(vaultSecret), sha256(envSecret));
      } else if (hasDbPass) {
        vaultOk = Boolean(vaultSecret) && await verifyPasswordAsync(vaultSecret, vCfg.passphraseSalt, vCfg.passphraseHash);
      } else {
        if (vaultSecret.length < 12) {
          return res.status(400).json({ ok: false, error: "First-time Master Vault Passphrase must be at least 12 characters." });
        }
        const hashed = await hashPasswordAsync(vaultSecret);
        const nextCfg = Object.assign({}, vCfg, { passphraseSalt: hashed.salt, passphraseHash: hashed.hash, rotatedAt: new Date().toISOString() });
        await PlatformSetting.findOneAndUpdate({ key: "admin_vault_config" }, { $set: { value: nextCfg, updatedBy: base.user.username } }, { upsert: true });
        vaultOk = true;
      }
      if (!vaultOk) {
        recordVaultFailure(bfKey, base.user.username, ip, "Invalid Vault Passphrase");
        return res.status(401).json({ ok: false, error: "Master Vault Passphrase verification failed." });
      }

      // Layer 3: 2FA OTP verification (if required or requested)
      const tgCfg = getBridgeConfig();
      const emSt = getEmailBridgeStatus();
      const otpAvailable = Boolean((tgCfg.serverUrl && tgCfg.secret) || (emSt && emSt.configured));
      const otpRequired = otpAvailable && (String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true" || Boolean(vCfg.require2fa));
      if (otpRequired || ch.otpRequested) {
        if (!ch.otpHash || Date.now() > ch.otpExpiresAtMs) {
          return res.status(401).json({ ok: false, error: "2FA OTP required or expired. Request a fresh 6-digit OTP." });
        }
        const expectedHash = sha256("rr_adm_otp:" + challengeId + ":" + otpCode);
        if (!otpCode || !safeEqual(expectedHash, ch.otpHash)) {
          recordVaultFailure(bfKey, base.user.username, ip, "Invalid 2FA OTP");
          return res.status(401).json({ ok: false, error: "Invalid 6-digit 2FA OTP." });
        }
      }

      pendingChallenges.delete(challengeId);
      vaultFailBuckets.delete(bfKey);

      const rawVaultTok = randomHex(32);
      const csrfNonce = randomHex(24);
      const nowMs = Date.now();
      const expiresAt = new Date(nowMs + VAULT_TTL_MS);
      const absoluteExpiresAt = new Date(nowMs + VAULT_MAX_ABS_MS);

      await AdminVaultSession.create({
        tokenHash: hmacTokenHash(rawVaultTok),
        userId: base.user._id,
        username: base.user.username,
        mainSessionId: base.sessionId,
        csrfNonce,
        ip,
        uaHash: hashUa(req),
        userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 140),
        lastActiveAt: new Date(nowMs),
        expiresAt,
        absoluteExpiresAt
      });

      setVaultCookie(req, res, rawVaultTok, Math.floor(VAULT_TTL_MS / 1000));
      recordAuditLog({
        ownerId: base.user._id, category: "AUTH", action: "admin_vault_unlocked", level: "warn",
        actor: base.user.username, ip, correlationId: req.correlationId,
        message: "Super Admin Vault unlocked via verified multi-factor gate from " + ip
      });
      sendAdminOpsAlert({
        code: "SECURITY_ADMIN_VAULT_OPEN", severity: "info",
        title: "Super Admin Vault Unlocked", actor: base.user.username,
        message: "Verified founder unlocked the Super Admin Command Center.",
        fields: { User: base.user.username, IP: ip, Expires: "30m sliding" }
      }).catch(() => {});

      return res.json({
        ok: true,
        csrfNonce,
        expiresAt: expiresAt.toISOString(),
        ttlSec: Math.floor(VAULT_TTL_MS / 1000)
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Vault verification error" });
    }
  });

  // 6. LOCK / PANIC LOCK VAULT
  app.post("/api/_sys/v/lock", requireAdminVault, async (req, res) => {
    await revokeVaultCookieForRequest(req, res);
    recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "admin_vault_locked", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Admin Vault locked manually" });
    res.json({ ok: true, locked: true });
  });

  app.post("/api/_sys/v/panic-lock", requireAdminVault, async (req, res) => {
    const del = await AdminVaultSession.deleteMany({});
    setVaultCookie(req, res, "", 0);
    recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "admin_vault_panic_lock", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Panic Lock cleared " + (del.deletedCount || 0) + " admin vault sessions" });
    res.json({ ok: true, cleared: del.deletedCount || 0 });
  });

  // 7. AUTHENTICATED DYNAMIC ADMIN UI DELIVERY (Never in public/ — 404 if unverified!)
  app.get("/api/_sys/v/ui.css", requireAdminVault, (_req, res) => {
    const fp = path.join(ADMIN_ASSETS_DIR, "vault-ui.css");
    if (!fs.existsSync(fp)) return stealthNotFound(res);
    res.setHeader("Content-Type", "text/css; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, private");
    return res.send(fs.readFileSync(fp, "utf8"));
  });

  app.get("/api/_sys/v/ui.js", requireAdminVault, (_req, res) => {
    const fp = path.join(ADMIN_ASSETS_DIR, "vault-ui.js");
    if (!fs.existsSync(fp)) return stealthNotFound(res);
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, private");
    return res.send(fs.readFileSync(fp, "utf8"));
  });

  // ==========================================================================
  // 8. MODULE 1: EXECUTIVE OVERVIEW & LIVE PLATFORM PULSE
  // ==========================================================================
  app.get("/api/_sys/v/overview", requireAdminVault, async (req, res) => {
    try {
      const now = new Date();
      const h24 = new Date(Date.now() - 24 * 3600 * 1000);
      const d7 = new Date(Date.now() - 7 * 24 * 3600 * 1000);

      const [
        totalUsers, adminUsers, suspendedUsers, verifiedUsers, newUsers24h, newUsers7d,
        allNodes, activeSessions, totalTokens, pausedTokens,
        openTickets, urgentTickets, pendingTips, verifiedTipsDocs,
        errors24h, unresolvedErrors, openAlerts, criticalAlerts,
        activeBridges, dlqCount, ghRuns24h, snapshotCount, vaultSessions
      ] = await Promise.all([
        User.countDocuments({}),
        User.countDocuments({ role: "admin" }),
        User.countDocuments({ suspended: true }),
        User.countDocuments({ emailVerified: true }),
        User.countDocuments({ createdAt: { $gte: h24 } }),
        User.countDocuments({ createdAt: { $gte: d7 } }),
        Node.find({ revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId ownerId runtimeType maintenance").lean(),
        Session.countDocuments({ status: { $ne: "revoked" }, expiresAt: { $gt: now } }),
        ApiToken.countDocuments({ revoked: false }),
        ApiToken.countDocuments({ revoked: false, paused: true }),
        SupportTicket.countDocuments({ status: { $in: ["open", "in_progress"] } }),
        SupportTicket.countDocuments({ status: { $in: ["open", "in_progress"] }, priority: "urgent" }),
        SponsorTip.countDocuments({ status: "pending" }),
        SponsorTip.find({ status: "verified" }).select("amount currency").lean(),
        ErrorLog.countDocuments({ timestamp: { $gte: h24 } }),
        ErrorLog.countDocuments({ resolved: false }),
        Alert.countDocuments({ status: { $ne: "resolved" } }),
        Alert.countDocuments({ status: { $ne: "resolved" }, severity: "critical" }),
        BridgeState.countDocuments({ status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } }),
        BridgeDeadLetter.countDocuments({}),
        GithubWorkflowRun.countDocuments({ startedAt: { $gte: h24 } }),
        NodeSnapshot.countDocuments({}),
        AdminVaultSession.countDocuments({ expiresAt: { $gt: now } })
      ]);

      const byRuntime = { termux: 0, pc: 0, render: 0, github: 0 };
      let onlineNodesCount = 0;
      let maintNodes = 0;
      for (const n of allNodes) {
        const rt = String(n.runtimeType || "termux").toLowerCase();
        if (rt === "github") byRuntime.github++;
        else if (rt === "render") byRuntime.render++;
        else if (rt === "pc" || rt === "desktop") byRuntime.pc++;
        else byRuntime.termux++;
        if (n.maintenance) maintNodes++;
        if (resolveLiveNodeRecord(n).online) onlineNodesCount++;
      }

      let totalWsClients = 0;
      for (const s of clientSocketsByNodeId.values()) totalWsClients += s.size;

      let totalTipInr = 0;
      for (const t of verifiedTipsDocs) if (String(t.currency || "INR").toUpperCase() === "INR") totalTipInr += Number(t.amount || 0);

      let dbStats = null;
      try {
        if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
          const st = await mongoose.connection.db.stats();
          dbStats = { collections: st.collections || 0, objects: st.objects || 0, dataSize: st.dataSize || 0, storageSize: st.storageSize || 0, indexSize: st.indexSize || 0, quotaBytes: 512 * 1024 * 1024 };
        }
      } catch {}

      const mem = process.memoryUsage();
      const lease = primaryHubLease.getStatus();
      const ps = getPlatformSettings();
      const tgCfg = getBridgeConfig();
      const emSt = getEmailBridgeStatus();

      res.json({
        ok: true,
        vault: { expiresAt: req.adminVaultExpiresAt.toISOString(), ttlSec: Math.max(0, Math.floor((req.adminVaultExpiresAt.getTime() - Date.now()) / 1000)), activeVaultSessions: vaultSessions },
        kpis: {
          users: { total: totalUsers, admins: adminUsers, suspended: suspendedUsers, verified: verifiedUsers, new24h: newUsers24h, new7d: newUsers7d },
          nodes: { total: allNodes.length, online: onlineNodesCount, rawLiveUplinks: activeNodes.size, maintenance: maintNodes, byRuntime },
          sessions: { browserActive: activeSessions, wsClientsLive: totalWsClients },
          tokens: { total: totalTokens, paused: pausedTokens },
          support: { open: openTickets, urgent: urgentTickets },
          sponsor: { pending: pendingTips, verifiedCount: verifiedTipsDocs.length, verifiedInr: totalTipInr },
          health: { errors24h, unresolvedErrors, openAlerts, criticalAlerts },
          ops: { activeBridges, dlqCount, ghRuns24h, snapshotCount }
        },
        runtime: {
          version: HUB_VERSION,
          nodeVersion: process.version,
          platform: os.platform() + " / " + os.arch(),
          uptimeSec: Math.floor(process.uptime()),
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
          lease,
          hubReadiness,
          hotCache: { bytes: hotCache.totalBytes || 0, nodes: hotCache.nodes ? hotCache.nodes.size : 0, stats: hotCache.stats || {} },
          rateBuckets: rateBuckets ? rateBuckets.size : 0,
          bannedIpsCount: (ps.bannedIps || []).length,
          maintenanceMode: Boolean(ps.maintenanceMode),
          signupsDisabled: Boolean(ps.signupsDisabled),
          announcementActive: Boolean(ps.announcement && ps.announcement.active)
        },
        dbStats,
        envHealth: {
          MONGODB_URI: Boolean(process.env.MONGODB_URI),
          HUB_ENCRYPTION_KEY: Boolean(process.env.HUB_ENCRYPTION_KEY),
          HUB_TOKEN_PEPPER: Boolean(process.env.HUB_TOKEN_PEPPER),
          ADMIN_VAULT_SECRET: Boolean(process.env.ADMIN_VAULT_SECRET),
          GITHUB_OAUTH: Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
          TELEGRAM_BRIDGE: Boolean(tgCfg.serverUrl && tgCfg.secret),
          EMAIL_BRIDGE: Boolean(emSt && emSt.configured),
          SPONSOR_UPI_ID: Boolean(process.env.SPONSOR_UPI_ID),
          METRICS_TOKEN: Boolean(process.env.METRICS_TOKEN)
        }
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 9. MODULE 2: USER & ACCOUNT MANAGEMENT
  // ==========================================================================
  app.get("/api/_sys/v/users", requireAdminVault, async (req, res) => {
    try {
      const q = cleanStr(req.query.q || "", 80).toLowerCase();
      const filter = cleanStr(req.query.filter || "all", 24);
      const query = {};
      if (q) {
        const escRe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        query.$or = [{ username: new RegExp(escRe, "i") }, { email: new RegExp(escRe, "i") }, { lastLoginIp: new RegExp(escRe, "i") }];
      }
      if (filter === "admin") query.role = "admin";
      else if (filter === "suspended") query.suspended = true;
      else if (filter === "verified") query.emailVerified = true;

      const users = await User.find(query)
        .select("username email role emailVerified suspended suspendedReason suspendedAt loginCount lastLoginAt lastLoginIp githubAuth.connected githubAuth.username createdAt")
        .sort({ createdAt: -1 }).limit(150).lean();

      const ids = users.map((u) => u._id);
      const [nodeAgg, tokAgg, sessAgg] = await Promise.all([
        Node.aggregate([{ $match: { ownerId: { $in: ids }, revoked: false, isEphemeralSlot: { $ne: true } } }, { $group: { _id: "$ownerId", count: { $sum: 1 } } }]),
        ApiToken.aggregate([{ $match: { ownerId: { $in: ids }, revoked: false } }, { $group: { _id: "$ownerId", count: { $sum: 1 } } }]),
        Session.aggregate([{ $match: { userId: { $in: ids }, status: { $ne: "revoked" }, expiresAt: { $gt: new Date() } } }, { $group: { _id: "$userId", count: { $sum: 1 } } }])
      ]);
      const nMap = new Map(nodeAgg.map((x) => [String(x._id), x.count]));
      const tMap = new Map(tokAgg.map((x) => [String(x._id), x.count]));
      const sMap = new Map(sessAgg.map((x) => [String(x._id), x.count]));

      res.json({
        ok: true,
        users: users.map((u) => {
          const id = String(u._id);
          return {
            id, username: u.username, email: u.email, role: u.role || "user",
            isFounder: isSuperAdminUser(u),
            emailVerified: Boolean(u.emailVerified),
            suspended: Boolean(u.suspended),
            suspendedReason: u.suspendedReason || "",
            loginCount: Number(u.loginCount || 0),
            lastLoginAt: u.lastLoginAt, lastLoginIp: u.lastLoginIp || "",
            githubConnected: Boolean(u.githubAuth && u.githubAuth.connected),
            githubUsername: (u.githubAuth && u.githubAuth.username) || "",
            nodesCount: nMap.get(id) || 0,
            tokensCount: tMap.get(id) || 0,
            activeSessions: sMap.get(id) || 0,
            createdAt: u.createdAt
          };
        })
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.get("/api/_sys/v/users/:userId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const user = await User.findById(req.params.userId).select("-passwordHash -passwordSalt -githubIntegration.tokenEnc -githubIntegration.bridgeMongoUriEnc").lean();
      if (!user) return res.status(404).json({ ok: false, error: "User not found" });
      const [nodes, tokens, sessions, audits, recentErrors, openAlerts, tickets] = await Promise.all([
        Node.find({ ownerId: user._id, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId ownerId nodeName runtimeType status maintenance lastSeenAt lastRedisSummary configSnapshot").lean(),
        ApiToken.find({ ownerId: user._id, revoked: false }).select("tokenPrefix name nodeId role allowedDbs usageCount paused createdAt").lean(),
        Session.find({ userId: user._id, status: { $ne: "revoked" }, expiresAt: { $gt: new Date() } }).select("ip userAgent createdAt lastActiveAt expiresAt").sort({ createdAt: -1 }).lean(),
        AuditLog.find({ ownerId: user._id }).sort({ timestamp: -1 }).limit(25).lean(),
        ErrorLog.find({ ownerId: user._id }).sort({ timestamp: -1 }).limit(15).lean(),
        Alert.find({ ownerId: user._id, status: { $ne: "resolved" } }).sort({ createdAt: -1 }).limit(20).lean(),
        SupportTicket.find({ ownerId: user._id }).select("ticketCode subject category status priority createdAt").sort({ updatedAt: -1 }).limit(10).lean()
      ]);
      res.json({
        ok: true,
        user: { id: String(user._id), username: user.username, email: user.email, role: user.role, emailVerified: Boolean(user.emailVerified), suspended: Boolean(user.suspended), suspendedReason: user.suspendedReason || "", loginCount: user.loginCount || 0, lastLoginAt: user.lastLoginAt, lastLoginIp: user.lastLoginIp || "", createdAt: user.createdAt },
        nodes: nodes.map((n) => {
          const st = resolveLiveNodeRecord(n);
          return {
            nodeId: n.nodeId, nodeName: n.nodeName, runtimeType: n.runtimeType || "termux",
            online: st.online, effectiveNodeId: st.effectiveNodeId, maintenance: Boolean(n.maintenance),
            wsClients: countNodeWsClients(n.nodeId, st.effectiveNodeId),
            totalKeys: Number((st.redis && st.redis.totalKeys) || 0),
            usedMemBytes: Number((st.redis && st.redis.usedMemoryBytes) || 0),
            maxMemory: (st.redis && st.redis.maxMemoryHuman) || (n.configSnapshot && n.configSnapshot.maxmemory) || "--",
            policy: (st.redis && st.redis.maxMemoryPolicy) || (n.configSnapshot && n.configSnapshot.policy) || "--",
            lastSeenAt: n.lastSeenAt
          };
        }),
        wsClients: (() => {
          const list = [];
          const uid = String(user._id);
          for (const [nid, set] of clientSocketsByNodeId.entries()) {
            for (const ws of set) {
              const m = ws && ws.tokenMeta;
              if (!m || String(m.ownerId) !== uid) continue;
              list.push({
                connId: m.connId || "", nodeId: nid, ownerId: uid,
                appName: m.app || "sdk", tokenName: (m.principal && m.principal.name) || m.name || "token",
                role: (m.principal && m.principal.role) || m.role || "readwrite", db: m.db || 0,
                ip: m.ip || "", reqCount: m.reqCount || 0, errorCount: m.errorCount || 0,
                lastCmd: m.lastCmd || "", lastWsPingMs: m.lastWsPingMs, connectedAt: m.connectedAt || null
              });
            }
          }
          return list;
        })(),
        tokens, sessions: sessions.map((s) => ({ id: String(s._id), ip: s.ip, ua: s.userAgent, createdAt: s.createdAt, lastActiveAt: s.lastActiveAt })),
        byoMongo: { connected: Boolean(user.userStorage && user.userStorage.enabled && user.userStorage.mongoUriEnc), hint: (user.userStorage && user.userStorage.mongoHint) || "" },
        recentErrors: recentErrors.map((e) => ({ code: e.code, statusCode: e.statusCode, source: e.source, path: e.path, message: e.message, timestamp: e.timestamp })),
        openAlerts: openAlerts.map((al) => ({ id: String(al._id), nodeId: al.nodeId, code: al.code, severity: al.severity, title: al.title || al.code, message: al.message, status: al.status || "open", createdAt: al.createdAt })),
        tickets,
        audits: audits.map((a) => ({ category: a.category, action: a.action, level: a.level, ip: a.ip, message: a.message, timestamp: a.timestamp }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/users/:userId/action", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const target = await User.findById(req.params.userId);
      if (!target) return res.status(404).json({ ok: false, error: "User not found" });
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);
      const isSelf = String(target._id) === String(req.user._id);

      if (action === "suspend") {
        if (isSelf) return res.status(400).json({ ok: false, error: "Cannot suspend your own founder account." });
        const reason = cleanStr((req.body && req.body.reason) || "Suspended by administrator", 200);
        target.suspended = true; target.suspendedReason = reason; target.suspendedAt = new Date();
        await target.save();
        await Session.deleteMany({ userId: target._id });
        await AdminVaultSession.deleteMany({ userId: target._id });
        const uNodes = await Node.find({ ownerId: target._id, revoked: false }).select("nodeId").lean();
        for (const n of uNodes) {
          revokeNodeClientSessions(n.nodeId, "Account suspended");
          disconnectNode(n.nodeId, 4003, "Account suspended");
        }
        invalidateAuthCache();
        recordAuditLog({ ownerId: target._id, category: "AUTH", action: "admin_suspend_user", level: "warn", actor: req.user.username, ip, message: "Suspended @" + target.username + ": " + reason });
        return res.json({ ok: true, message: "User @" + target.username + " suspended & all live sessions killed." });
      }
      if (action === "unsuspend") {
        target.suspended = false; target.suspendedReason = ""; target.suspendedAt = null;
        await target.save();
        recordAuditLog({ ownerId: target._id, category: "AUTH", action: "admin_unsuspend_user", level: "info", actor: req.user.username, ip, message: "Unsuspended @" + target.username });
        return res.json({ ok: true, message: "User @" + target.username + " unsuspended." });
      }
      if (action === "set_role") {
        const nextRole = cleanStr((req.body && req.body.role) || "", 16);
        if (!["user", "admin"].includes(nextRole)) return res.status(400).json({ ok: false, error: "Role must be user or admin" });
        if (isSelf && nextRole !== "admin") return res.status(400).json({ ok: false, error: "Cannot demote yourself." });
        target.role = nextRole; await target.save();
        recordAuditLog({ ownerId: target._id, category: "AUTH", action: "admin_set_role", level: "warn", actor: req.user.username, ip, message: "Changed @" + target.username + " role to " + nextRole });
        return res.json({ ok: true, role: nextRole, message: "Role updated to " + nextRole });
      }
      if (action === "toggle_verified") {
        target.emailVerified = !Boolean(target.emailVerified);
        target.emailVerifiedAt = target.emailVerified ? new Date() : null;
        await target.save();
        return res.json({ ok: true, emailVerified: target.emailVerified, message: "Email verified set to " + target.emailVerified });
      }
      if (action === "force_logout") {
        const del = await Session.deleteMany({ userId: target._id });
        await AdminVaultSession.deleteMany({ userId: target._id });
        recordAuditLog({ ownerId: target._id, category: "SESSION", action: "admin_force_logout", level: "warn", actor: req.user.username, ip, message: "Revoked " + (del.deletedCount || 0) + " sessions for @" + target.username });
        return res.json({ ok: true, revoked: del.deletedCount || 0, message: "Revoked " + (del.deletedCount || 0) + " active session(s)." });
      }
      if (action === "reset_password") {
        const tempPass = "RR-" + randomHex(6) + "!" + crypto.randomInt(100, 999);
        const { salt, hash } = await hashPasswordAsync(tempPass);
        target.passwordSalt = salt; target.passwordHash = hash; target.passwordUpdatedAt = new Date();
        await target.save();
        await Session.deleteMany({ userId: target._id });
        recordAuditLog({ ownerId: target._id, category: "PASSWORD", action: "admin_reset_password", level: "warn", actor: req.user.username, ip, message: "Temporary password reset issued for @" + target.username });
        return res.json({ ok: true, tempPassword: tempPass, message: "Temporary password generated (shown once) & old sessions revoked." });
      }
      if (action === "delete_user") {
        if (isSelf) return res.status(400).json({ ok: false, error: "Cannot delete your own account." });
        const confirmUsername = cleanStr((req.body && req.body.confirmUsername) || "", 60).toLowerCase();
        if (confirmUsername !== target.username) return res.status(400).json({ ok: false, error: "Type exact username to confirm cascade delete." });
        const uNodes = await Node.find({ ownerId: target._id }).select("nodeId").lean();
        for (const n of uNodes) { revokeNodeClientSessions(n.nodeId, "Account deleted"); disconnectNode(n.nodeId, 4003, "Account deleted"); }
        await Promise.all([
          Session.deleteMany({ userId: target._id }),
          AdminVaultSession.deleteMany({ userId: target._id }),
          Node.deleteMany({ ownerId: target._id }),
          ApiToken.deleteMany({ ownerId: target._id }),
          DatabaseRecord.deleteMany({ ownerId: target._id }),
          SystemConfig.deleteMany({ ownerId: target._id }),
          Alert.deleteMany({ ownerId: target._id }),
          NodeSnapshot.deleteMany({ ownerId: target._id }),
          User.deleteOne({ _id: target._id })
        ]);
        invalidateAuthCache();
        recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "admin_delete_user", level: "warn", actor: req.user.username, ip, message: "Cascade deleted user @" + target.username });
        return res.json({ ok: true, deleted: true, message: "User @" + target.username + " & all linked data permanently removed." });
      }
      return res.status(400).json({ ok: false, error: "Unknown user action" });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 10. MODULE 3: GLOBAL FLEET & LIVE NODES CONTROL
  // ==========================================================================
  app.get("/api/_sys/v/nodes", requireAdminVault, async (req, res) => {
    try {
      const q = { revoked: false, isEphemeralSlot: { $ne: true } };
      if (req.query.userId && mongoose.Types.ObjectId.isValid(String(req.query.userId))) q.ownerId = req.query.userId;
      const nodes = await Node.find(q).sort({ updatedAt: -1 }).limit(200).lean();
      const ownerIds = Array.from(new Set(nodes.map((n) => String(n.ownerId))));
      const owners = await User.find({ _id: { $in: ownerIds } }).select("username email").lean();
      const ownerMap = new Map(owners.map((o) => [String(o._id), o.username]));

      res.json({
        ok: true,
        nodes: nodes.map((n) => {
          const st = resolveLiveNodeRecord(n);
          const wsClients = countNodeWsClients(n.nodeId, st.effectiveNodeId);
          const route = getNodeFailoverRoute(n.nodeId);
          const lat = getLatencyStats ? getLatencyStats(st.effectiveNodeId || n.nodeId) : null;
          return {
            nodeId: n.nodeId, nodeName: n.nodeName, ownerId: String(n.ownerId), ownerUsername: ownerMap.get(String(n.ownerId)) || "unknown",
            runtimeType: n.runtimeType || "termux", online: st.online, effectiveNodeId: st.effectiveNodeId,
            maintenance: Boolean(n.maintenance),
            agentVersion: (st.live && st.live.agentVersion) || n.agentVersion || "--",
            wsClients,
            totalKeys: Number((st.redis && st.redis.totalKeys) || 0),
            usedMemBytes: Number((st.redis && st.redis.usedMemoryBytes) || 0),
            maxMemory: (st.redis && st.redis.maxMemoryHuman) || (n.configSnapshot && n.configSnapshot.maxmemory) || "--",
            policy: (st.redis && st.redis.maxMemoryPolicy) || (n.configSnapshot && n.configSnapshot.policy) || "--",
            opsPerSec: Number((st.redis && st.redis.opsPerSec) || 0),
            rttP95Ms: lat && lat.hub_agent_rtt_ms ? lat.hub_agent_rtt_ms.p95 : null,
            failoverTarget: route ? route.targetNodeId : (st.effectiveNodeId !== n.nodeId ? st.effectiveNodeId : null),
            lastSeenAt: (st.live && st.live.lastHeartbeatAt) || n.lastSeenAt || n.updatedAt
          };
        })
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/nodes/:nodeId/action", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId });
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);
      const effId = resolveEffectiveNodeId(nodeDoc.nodeId, nodeDoc.ownerId);

      if (action === "ping") {
        const t0 = Date.now();
        const out = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "redis_cmd", db: 0, cmd: ["PING"], role: "admin", sourceTag: "ADMIN_PING" }, 6000);
        const rttMs = Date.now() - t0;
        return res.json({ ok: true, pong: out && out.result === "PONG", rttMs, effectiveNodeId: effId, message: "PONG from " + nodeDoc.nodeName + " in " + rttMs + "ms" });
      }
      if (action === "disconnect") {
        disconnectNode(effId, 4000, "Disconnected by Founder Admin");
        if (effId !== nodeDoc.nodeId) disconnectNode(nodeDoc.nodeId, 4000, "Disconnected by Founder Admin");
        recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_disconnect_node", level: "warn", actor: req.user.username, ip, message: "Force disconnected node " + nodeDoc.nodeId + (effId !== nodeDoc.nodeId ? (" (slot " + effId + ")") : "") });
        return res.json({ ok: true, message: "Disconnected live uplink for " + nodeDoc.nodeName });
      }
      if (action === "toggle_maintenance") {
        nodeDoc.maintenance = !Boolean(nodeDoc.maintenance);
        await nodeDoc.save();
        return res.json({ ok: true, maintenance: nodeDoc.maintenance, message: "Maintenance " + (nodeDoc.maintenance ? "ENABLED" : "DISABLED") + " on " + nodeDoc.nodeName });
      }
      if (action === "kill_clients") {
        let killed = revokeNodeClientSessions(nodeDoc.nodeId, "Closed by administrator");
        if (effId !== nodeDoc.nodeId) killed += revokeNodeClientSessions(effId, "Closed by administrator");
        return res.json({ ok: true, killed, message: "Closed " + killed + " live SDK socket(s) on " + nodeDoc.nodeName });
      }
      if (action === "broadcast") {
        const msg = cleanStr((req.body && req.body.message) || "", 240);
        if (!msg) return res.status(400).json({ ok: false, error: "Message required" });
        let sent = broadcastNoticeToNodeClients(nodeDoc.nodeId, nodeDoc.ownerId, msg);
        if (effId !== nodeDoc.nodeId) sent += broadcastNoticeToNodeClients(effId, nodeDoc.ownerId, msg);
        return res.json({ ok: true, sent, message: "Sent live hub_notice to " + sent + " SDK client(s)." });
      }
      if (action === "bgsave") {
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "bgsave", payload: {} }, 15000);
        recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_bgsave", level: "info", actor: req.user.username, ip, message: "Triggered BGSAVE on " + nodeDoc.nodeId });
        return res.json({ ok: true, message: "BGSAVE snapshot triggered on " + nodeDoc.nodeName });
      }
      if (action === "slowlog_reset") {
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "slowlog_reset", payload: {} }, 8000);
        return res.json({ ok: true, message: "Slowlog cleared on " + nodeDoc.nodeName });
      }
      if (action === "config_set") {
        const maxmemory = cleanStr((req.body && req.body.maxmemory) || "", 24).toLowerCase();
        const policy = cleanStr((req.body && req.body.policy) || "", 32);
        const payload = {};
        if (maxmemory) payload.maxmemory = maxmemory;
        if (policy) payload.policy = policy;
        if (!Object.keys(payload).length) return res.status(400).json({ ok: false, error: "Provide maxmemory or policy" });
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "config_set", payload }, 10000);
        if (payload.maxmemory) nodeDoc.set("configSnapshot.maxmemory", payload.maxmemory);
        if (payload.policy) nodeDoc.set("configSnapshot.policy", payload.policy);
        await nodeDoc.save();
        recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "CONFIG", action: "admin_redis_config", level: "warn", actor: req.user.username, ip, message: "Admin updated Redis config: " + JSON.stringify(payload) });
        return res.json({ ok: true, message: "Applied live Redis config (" + JSON.stringify(payload) + ") on " + nodeDoc.nodeName });
      }
      if (action === "resolve_alerts") {
        const upd = await Alert.updateMany({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, status: { $ne: "resolved" } }, { $set: { status: "resolved", resolvedAt: new Date() } });
        broadcastToOwner(String(nodeDoc.ownerId), "alert", { nodeId: nodeDoc.nodeId, status: "resolved", resolvedByAdmin: true }, nodeDoc.nodeId);
        return res.json({ ok: true, resolved: upd.modifiedCount || 0, message: "Resolved " + (upd.modifiedCount || 0) + " open alert(s) on " + nodeDoc.nodeName });
      }
      if (action === "revoke") {
        nodeDoc.revoked = true; nodeDoc.status = "offline"; await nodeDoc.save();
        revokeNodeClientSessions(nodeDoc.nodeId, "Node revoked by admin");
        disconnectNode(effId, 4003, "Node revoked by admin");
        if (effId !== nodeDoc.nodeId) disconnectNode(nodeDoc.nodeId, 4003, "Node revoked by admin");
        invalidateAuthCache();
        recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_revoke_node", level: "warn", actor: req.user.username, ip, message: "Permanently revoked node " + nodeDoc.nodeId });
        return res.json({ ok: true, message: "Node " + nodeDoc.nodeName + " permanently revoked." });
      }
      return res.status(400).json({ ok: false, error: "Unknown node action" });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  
  // 10B. ADMIN NODE WORKBENCH: LIVE CLI, KEY INSPECT / EDIT / DELETE & USER ALERT PUSH
  app.post("/api/_sys/v/nodes/:nodeId/cli", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const rawCmd = String((req.body && req.body.command) || "").trim();
      const tokens = tokenizeAdminCli(rawCmd);
      if (!tokens.length) return res.status(400).json({ ok: false, error: "Enter a Redis command (e.g. PING, INFO memory, GET key)" });
      const t0 = Date.now();
      const out = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, {
        type: "redis_cmd", db, cmd: tokens, role: "admin", isConsoleCli: true, sourceTag: "ADMIN_VAULT:" + req.user.username
      }, 10000);
      const ms = Number((out && out.ms) || (Date.now() - t0));
      recordAuditLog({
        ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "CLI", action: "admin_support_cli",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Admin CLI DB " + db + "> " + tokens[0].toUpperCase() + (tokens[1] ? (" " + String(tokens[1]).slice(0, 48)) : "") + " (" + ms + "ms)"
      });
      res.json({ ok: true, result: out ? out.result : null, ms, timings: (out && out.timings) || null });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/nodes/:nodeId/keys/scan", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const pattern = cleanStr((req.body && req.body.pattern) || "*", 120) || "*";
      const cursor = cleanStr((req.body && req.body.cursor) || "0", 32) || "0";
      const count = Math.max(10, Math.min(200, Number((req.body && req.body.count) || 50)));
      const data = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "keys_scan", payload: { db, pattern, cursor, count } }, 12000);
      res.json({ ok: true, db, pattern, data: data || {} });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/nodes/:nodeId/keys/get", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const key = String((req.body && req.body.key) || "");
      if (!key) return res.status(400).json({ ok: false, error: "Key name required" });
      const data = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "key_get", payload: { db, key } }, 10000);
      res.json({ ok: true, data });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/nodes/:nodeId/keys/set", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const key = String((req.body && req.body.key) || "").trim();
      const type = cleanStr((req.body && req.body.type) || "string", 16);
      const ttl = req.body && req.body.ttl !== undefined && req.body.ttl !== "" ? Number(req.body.ttl) : -1;
      const value = req.body ? req.body.value : "";
      if (!key) return res.status(400).json({ ok: false, error: "Key name required" });
      const data = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "key_set", payload: { db, key, type, ttl, value } }, 10000);
      recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DB", action: "admin_key_edit", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Admin edited key DB " + db + " -> " + key.slice(0, 64) });
      res.json({ ok: true, data, message: "Saved key '" + key + "' in DB " + db });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/nodes/:nodeId/keys/delete", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const key = String((req.body && req.body.key) || "").trim();
      if (!key) return res.status(400).json({ ok: false, error: "Key name required" });
      await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "key_delete", payload: { db, key } }, 10000);
      recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DB", action: "admin_key_delete", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Admin deleted key DB " + db + " -> " + key.slice(0, 64) });
      res.json({ ok: true, message: "Deleted key '" + key + "' from DB " + db });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/users/:userId/send-alert", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const targetUser = await User.findById(req.params.userId).lean();
      if (!targetUser) return res.status(404).json({ ok: false, error: "User not found" });

      const b = req.body || {};
      const title = cleanStr(b.title || "Support Resolution Update", 120);
      const message = cleanStr(b.message || "", 600);
      const severity = ["info", "warn", "critical"].includes(String(b.severity || "info")) ? String(b.severity) : "info";
      const code = cleanStr(b.code || "ADMIN_SUPPORT_NOTICE", 40).toUpperCase().replace(/[^A-Z0-9_]/g, "_") || "ADMIN_SUPPORT_NOTICE";
      if (!message) return res.status(400).json({ ok: false, error: "Alert message is required" });

      let nodeId = cleanStr(b.nodeId || "", 64);
      if (!nodeId) {
        const firstNode = await Node.findOne({ ownerId: targetUser._id, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId").lean();
        nodeId = (firstNode && firstNode.nodeId) || "account";
      }

      const alertDoc = await Alert.create({
        ownerId: targetUser._id,
        nodeId,
        code,
        severity,
        title,
        message: message + " (Sent by RedRelay Support @" + req.user.username + ")",
        status: "open",
        occurrences: 1,
        firstSeenAt: new Date(),
        lastSeenAt: new Date()
      });

      broadcastToOwner(String(targetUser._id), "alert", {
        id: String(alertDoc._id),
        nodeId: alertDoc.nodeId,
        code: alertDoc.code,
        severity: alertDoc.severity,
        title: alertDoc.title,
        message: alertDoc.message,
        status: alertDoc.status,
        createdAt: alertDoc.createdAt
      });

      let tgSent = false, emSent = false;
      if (b.sendTelegram) {
        const tr = await sendUserTelegramAlert(targetUser._id, { code, severity, title, message, nodeId }).catch(() => ({ ok: false }));
        tgSent = Boolean(tr && tr.ok);
      }
      if (b.sendEmail) {
        const er = await sendUserEmailAlert(targetUser._id, { code, severity, title, message, nodeId }, { ignoreEnabled: true }).catch(() => ({ ok: false }));
        emSent = Boolean(er && er.ok);
      }

      recordAuditLog({
        ownerId: targetUser._id, nodeId, category: "SYSTEM", action: "admin_user_alert_sent",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Sent Alert Center notice to @" + targetUser.username + ": " + title
      });

      res.json({
        ok: true,
        alertId: String(alertDoc._id),
        channels: { alertCenter: true, sseLive: true, telegram: tgSent, email: emSent },
        message: "Alert delivered to @" + targetUser.username + "'s Alert Center!" + (tgSent ? " (+Telegram)" : "") + (emSent ? " (+Email)" : "")
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/alerts/:alertId/resolve", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.alertId)) return res.status(400).json({ ok: false, error: "Invalid alert ID" });
      const al = await Alert.findByIdAndUpdate(req.params.alertId, { $set: { status: "resolved", resolvedAt: new Date() } }, { new: true }).lean();
      if (!al) return res.status(404).json({ ok: false, error: "Alert not found" });
      broadcastToOwner(String(al.ownerId), "alert", { id: String(al._id), nodeId: al.nodeId, status: "resolved" }, al.nodeId);
      res.json({ ok: true, message: "Alert marked resolved." });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // 11. MODULE 4: LIVE SESSIONS & SDK WEBSOCKET CONNECTIONS
  // ==========================================================================
  app.get("/api/_sys/v/connections", requireAdminVault, async (req, res) => {
    try {
      const filterUserId = (req.query.userId && mongoose.Types.ObjectId.isValid(String(req.query.userId))) ? String(req.query.userId) : "";
      const sessQuery = { status: { $ne: "revoked" }, expiresAt: { $gt: new Date() } };
      if (filterUserId) sessQuery.userId = filterUserId;
      const sessions = await Session.find(sessQuery).sort({ lastActiveAt: -1 }).limit(120).lean();

      const rawWs = [];
      const uIdSet = new Set(sessions.map((s) => String(s.userId)));
      for (const [nid, set] of clientSocketsByNodeId.entries()) {
        for (const ws of set) {
          const m = ws && ws.tokenMeta;
          if (!m) continue;
          const oid = String(m.ownerId || "");
          if (filterUserId && oid !== filterUserId) continue;
          if (oid && mongoose.Types.ObjectId.isValid(oid)) uIdSet.add(oid);
          rawWs.push({ nid, m });
        }
      }

      const [users, allUsersShort] = await Promise.all([
        User.find({ _id: { $in: Array.from(uIdSet) } }).select("username role").lean(),
        User.find({}).select("username role").sort({ username: 1 }).limit(200).lean()
      ]);
      const uMap = new Map(users.map((u) => [String(u._id), u]));

      const wsClients = rawWs.map(({ nid, m }) => {
        const oid = String(m.ownerId || "");
        const u = uMap.get(oid);
        return {
          connId: m.connId || "",
          clientId: m.connId || "",
          nodeId: nid,
          ownerId: oid,
          ownerUsername: u ? u.username : "unknown",
          appName: m.app || "sdk",
          sdkVersion: m.sdkVersion || "custom",
          tokenName: (m.principal && m.principal.name) || m.name || "token",
          role: (m.principal && m.principal.role) || m.role || "readwrite",
          db: Number(m.db || 0),
          ip: m.ip || "",
          reqCount: Number(m.reqCount || 0),
          errorCount: Number(m.errorCount || 0),
          lastCmd: m.lastCmd || "",
          lastWsPingMs: m.lastWsPingMs ?? null,
          connectedAt: m.connectedAt || null
        };
      });

      res.json({
        ok: true,
        usersList: allUsersShort.map((u) => ({ id: String(u._id), username: u.username, role: u.role || "user" })),
        sessions: sessions.map((s) => {
          const u = uMap.get(String(s.userId));
          return {
            id: String(s._id), userId: String(s.userId), username: u ? u.username : "unknown", role: u ? u.role : "user",
            ip: s.ip || "unknown", ua: s.userAgent || "Browser", createdAt: s.createdAt, lastActiveAt: s.lastActiveAt,
            current: String(s._id) === String(req.sessionId)
          };
        }),
        wsClients
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/sessions/:sessionId/revoke", requireAdminVault, async (req, res) => {
    try {
      if (req.params.sessionId === "all_non_admin") {
        const admins = await User.find({ role: "admin" }).select("_id").lean();
        const keepIds = admins.map((a) => a._id).concat([req.user._id]);
        const del = await Session.deleteMany({ userId: { $nin: keepIds } });
        return res.json({ ok: true, revoked: del.deletedCount || 0, message: "Revoked " + (del.deletedCount || 0) + " non-admin sessions." });
      }
      if (!mongoose.Types.ObjectId.isValid(req.params.sessionId)) return res.status(400).json({ ok: false, error: "Invalid session ID" });
      if (String(req.params.sessionId) === String(req.sessionId)) return res.status(400).json({ ok: false, error: "Cannot revoke your own active session." });
      await Session.deleteOne({ _id: req.params.sessionId });
      await AdminVaultSession.deleteMany({ mainSessionId: req.params.sessionId });
      res.json({ ok: true, message: "Session revoked." });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/ws-clients/kick", requireAdminVault, (req, res) => {
    const b = req.body || {};
    const connId = cleanStr(b.connId || b.clientId || "", 64);
    const ownerId = cleanStr(b.ownerId || "", 64);
    if (!connId || !ownerId) return res.status(400).json({ ok: false, error: "connId & ownerId required" });
    const kicked = disconnectClientConnection(connId, ownerId, "Kicked by administrator");
    res.json({ ok: true, kicked, message: kicked ? "SDK WebSocket disconnected." : "Connection already closed." });
  });

  // ==========================================================================
  // 12. MODULE 5: GLOBAL API TOKENS & GLOBAL IP FIREWALL
  // ==========================================================================
  app.get("/api/_sys/v/tokens", requireAdminVault, async (req, res) => {
    try {
      const q = cleanStr(req.query.q || "", 60).toLowerCase();
      const query = { revoked: false };
      if (q) {
        const escRe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        query.$or = [{ name: new RegExp(escRe, "i") }, { tokenPrefix: new RegExp(escRe, "i") }, { nodeId: new RegExp(escRe, "i") }];
      }
      const tokens = await ApiToken.find(query).sort({ createdAt: -1 }).limit(150).lean();
      const uIds = Array.from(new Set(tokens.map((t) => String(t.ownerId))));
      const users = await User.find({ _id: { $in: uIds } }).select("username").lean();
      const uMap = new Map(users.map((u) => [String(u._id), u.username]));
      res.json({
        ok: true,
        tokens: tokens.map((t) => ({
          id: String(t._id), tokenPrefix: t.tokenPrefix, name: t.name, ownerUsername: uMap.get(String(t.ownerId)) || "unknown",
          nodeId: t.nodeId, role: t.role, allowedDbs: t.allowedDbs || [0], keyPrefix: t.keyPrefix || "",
          usageCount: Number(t.usageCount || 0), paused: Boolean(t.paused), rateLimitPerMin: t.rateLimitPerMin || 3000,
          expiresAt: t.expiresAt, createdAt: t.createdAt
        }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/tokens/:tokenId/action", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tokenId)) return res.status(400).json({ ok: false, error: "Invalid token ID" });
      const tk = await ApiToken.findById(req.params.tokenId);
      if (!tk) return res.status(404).json({ ok: false, error: "Token not found" });
      const action = cleanStr((req.body && req.body.action) || "", 24);
      if (action === "pause" || action === "resume") {
        tk.paused = action === "pause"; await tk.save();
        if (tk.paused) revokeTokenSessions(tk.tokenHash, "Token paused by administrator");
        invalidateAuthCache();
        return res.json({ ok: true, paused: tk.paused, message: "Token " + (tk.paused ? "paused" : "resumed") });
      }
      if (action === "revoke") {
        tk.revoked = true; await tk.save();
        revokeTokenSessions(tk.tokenHash, "Token revoked by administrator");
        invalidateAuthCache();
        recordAuditLog({ ownerId: tk.ownerId, nodeId: tk.nodeId, category: "TOKEN", action: "admin_revoke_token", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Revoked token " + tk.tokenPrefix + " (" + tk.name + ")" });
        return res.json({ ok: true, revoked: true, message: "Token revoked & live sockets closed." });
      }
      return res.status(400).json({ ok: false, error: "Unknown token action" });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.get("/api/_sys/v/security", requireAdminVault, async (req, res) => {
    try {
      const ps = getPlatformSettings();
      const probes = await ErrorLog.find({ code: { $in: ["ADMIN_PROBE", "AUTH_INVALID_CRED", "WS_NODE_MISMATCH", "WS_FIREWALL_BLOCKED"] } }).sort({ timestamp: -1 }).limit(40).lean();
      res.json({
        ok: true,
        yourIp: extractClientIp(req),
        bannedIps: ps.bannedIps || [],
        rateBucketsCount: rateBuckets ? rateBuckets.size : 0,
        recentEvents: probes.map((e) => ({ code: e.code, statusCode: e.statusCode, ip: e.ip, path: e.path, message: e.message, timestamp: e.timestamp }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/security/ip-ban", requireAdminVault, async (req, res) => {
    try {
      const targetIp = cleanStr((req.body && req.body.ip) || "", 64).replace(/^::ffff:/i, "");
      const reason = cleanStr((req.body && req.body.reason) || "Banned by administrator", 160);
      const myIp = extractClientIp(req).replace(/^::ffff:/i, "");
      if (!targetIp || !/^[0-9a-fA-F:.]{3,45}$/.test(targetIp)) return res.status(400).json({ ok: false, error: "Valid IPv4/IPv6 address required" });
      if (isLoopbackIp(targetIp) || targetIp === myIp) return res.status(400).json({ ok: false, error: "Cannot ban loopback or your own active IP." });
      const ps = Object.assign({}, getPlatformSettings());
      const list = (ps.bannedIps || []).filter((x) => x.ip !== targetIp);
      list.unshift({ ip: targetIp, reason, addedBy: req.user.username, addedAt: new Date().toISOString() });
      ps.bannedIps = list.slice(0, 500);
      await savePlatformSettings(ps, req.user.username);
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "admin_ip_ban", level: "warn", actor: req.user.username, ip: myIp, message: "Globally banned IP " + targetIp + " (" + reason + ")" });
      res.json({ ok: true, bannedIps: ps.bannedIps, message: "Banned IP " + targetIp });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.delete("/api/_sys/v/security/ip-ban", requireAdminVault, async (req, res) => {
    try {
      const targetIp = cleanStr((req.body && req.body.ip) || (req.query && req.query.ip) || "", 64).replace(/^::ffff:/i, "");
      const ps = Object.assign({}, getPlatformSettings());
      ps.bannedIps = (ps.bannedIps || []).filter((x) => x.ip !== targetIp);
      await savePlatformSettings(ps, req.user.username);
      res.json({ ok: true, bannedIps: ps.bannedIps, message: "Unbanned IP " + targetIp });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/security/clear-limits", requireAdminVault, (req, res) => {
    const prev = rateBuckets ? rateBuckets.size : 0;
    if (rateBuckets) rateBuckets.clear();
    invalidateAuthCache();
    res.json({ ok: true, cleared: prev, message: "Cleared " + prev + " rate-limit buckets & invalidated auth cache." });
  });

  // ==========================================================================
  // 13. MODULE 6: BRIDGES, GITHUB RUNNERS, DLQ & SNAPSHOTS
  // ==========================================================================
  app.get("/api/_sys/v/ops", requireAdminVault, async (_req, res) => {
    try {
      const [bridges, dlqs, ghRuns, snaps] = await Promise.all([
        BridgeState.find({}).sort({ updatedAt: -1 }).limit(40).lean(),
        BridgeDeadLetter.find({}).sort({ failedAt: -1 }).limit(50).lean(),
        GithubWorkflowRun.find({}).sort({ startedAt: -1 }).limit(40).lean(),
        NodeSnapshot.aggregate([{ $group: { _id: null, count: { $sum: 1 }, totalBytes: { $sum: "$byteSize" }, totalKeys: { $sum: "$keyCount" } } }])
      ]);
      res.json({
        ok: true,
        bridges,
        dlqs,
        ghRuns,
        snapshotsSummary: (snaps && snaps[0]) || { count: 0, totalBytes: 0, totalKeys: 0 }
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/ops/action", requireAdminVault, async (req, res) => {
    try {
      const action = cleanStr((req.body && req.body.action) || "", 40);
      if (action === "deactivate_bridge") {
        const lid = cleanStr((req.body && req.body.logicalNodeId) || "", 80);
        if (!lid) return res.status(400).json({ ok: false, error: "logicalNodeId required" });
        deactivateBridge(lid);
        await BridgeState.updateMany({ logicalNodeId: lid, status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } }, { $set: { status: "aborted" } });
        return res.json({ ok: true, message: "Deactivated bridge for " + lid });
      }
      if (action === "purge_dlq") {
        const del = await BridgeDeadLetter.deleteMany({});
        return res.json({ ok: true, deleted: del.deletedCount || 0, message: "Purged " + (del.deletedCount || 0) + " DLQ records." });
      }
      if (action === "prune_snapshots") {
        const activeNodeIds = (await Node.find({ revoked: false }).select("nodeId").lean()).map((n) => n.nodeId);
        const del = await NodeSnapshot.deleteMany({ logicalNodeId: { $nin: activeNodeIds } });
        return res.json({ ok: true, deleted: del.deletedCount || 0, message: "Pruned " + (del.deletedCount || 0) + " orphaned snapshots." });
      }
      if (action === "flush_hotcache") {
        if (hotCache.nodes) hotCache.nodes.clear();
        hotCache.totalBytes = 0;
        return res.json({ ok: true, message: "Flushed Hub HotCache (RAM freed)." });
      }
      if (action === "invalidate_auth_cache") {
        invalidateAuthCache();
        return res.json({ ok: true, message: "Gateway auth cache invalidated." });
      }
      return res.status(400).json({ ok: false, error: "Unknown ops action" });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 14. MODULE 7: SUPPORT TICKETS & SPONSOR TIPS
  // ==========================================================================
  app.get("/api/_sys/v/tickets", requireAdminVault, async (req, res) => {
    try {
      const status = cleanStr(req.query.status || "all", 24);
      const q = status !== "all" ? { status } : {};
      const rows = await SupportTicket.find(q).select("-attachments.dataBase64").sort({ updatedAt: -1 }).limit(80).lean();
      res.json({ ok: true, tickets: rows.map((t) => ({ id: String(t._id), ticketCode: t.ticketCode, username: t.username, email: t.email, category: t.category, priority: t.priority, status: t.status, subject: t.subject, message: t.message, repliesCount: (t.replies || []).length, replies: t.replies || [], createdAt: t.createdAt, updatedAt: t.updatedAt })) });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/tickets/:ticketId/reply", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const t = await SupportTicket.findById(req.params.ticketId);
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      const body = cleanStr((req.body && req.body.message) || "", 2000);
      const nextStatus = cleanStr((req.body && req.body.status) || "replied", 24);
      if (!body) return res.status(400).json({ ok: false, error: "Reply message required" });
      t.replies = Array.isArray(t.replies) ? t.replies : [];
      t.replies.push({ author: req.user.username, role: "admin", message: body, channel: "hub", createdAt: new Date() });
      if (["open", "in_progress", "replied", "resolved", "closed"].includes(nextStatus)) t.status = nextStatus;
      await t.save();
      broadcastToOwner(String(t.ownerId), "support_reply", { ticketCode: t.ticketCode, subject: t.subject, status: t.status });
      sendUserTelegramAlert(t.ownerId, { code: "SUPPORT_REPLY", severity: "info", title: "Reply on Ticket " + t.ticketCode, message: body.slice(0, 300) }).catch(() => {});
      sendUserEmailAlert(t.ownerId, { code: "SUPPORT_REPLY", severity: "info", title: "Reply on Ticket " + t.ticketCode, message: body.slice(0, 500) }).catch(() => {});
      res.json({ ok: true, status: t.status, message: "Reply sent to @" + t.username });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.delete("/api/_sys/v/tickets/:ticketId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      await SupportTicket.deleteOne({ _id: req.params.ticketId });
      res.json({ ok: true, deleted: true });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.get("/api/_sys/v/tips", requireAdminVault, async (_req, res) => {
    try {
      const rows = await SponsorTip.find({}).sort({ createdAt: -1 }).limit(120).lean();
      res.json({ ok: true, tips: rows.map((t) => ({ id: String(t._id), tipCode: t.tipCode, channel: t.channel, amount: t.amount, currency: t.currency, utr: t.utr, supporterName: t.supporterName, username: t.username, note: t.note, status: t.status, createdAt: t.createdAt })) });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/tips/:tipId/status", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
      const status = cleanStr((req.body && req.body.status) || "", 20);
      if (!["pending", "verified", "rejected"].includes(status)) return res.status(400).json({ ok: false, error: "Invalid status" });
      await SponsorTip.updateOne({ _id: req.params.tipId }, { $set: { status } });
      res.json({ ok: true, status });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.delete("/api/_sys/v/tips/:tipId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
      await SponsorTip.deleteOne({ _id: req.params.tipId });
      res.json({ ok: true, deleted: true });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 15. MODULE 8: GLOBAL AUDIT LOGS, ERROR TRACKER & ALERTS
  // ==========================================================================
  app.get("/api/_sys/v/logs", requireAdminVault, async (req, res) => {
    try {
      const kind = cleanStr(req.query.kind || "audit", 20);
      const q = cleanStr(req.query.q || "", 80);
      const escRe = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;

      if (kind === "errors") {
        const filter = escRe ? { $or: [{ code: escRe }, { message: escRe }, { ip: escRe }, { path: escRe }] } : {};
        const rows = await ErrorLog.find(filter).sort({ timestamp: -1 }).limit(120).lean();
        return res.json({ ok: true, items: rows.map((e) => ({ id: String(e._id), source: e.source, statusCode: e.statusCode, code: e.code, message: e.message, path: e.path, method: e.method, ip: e.ip, resolved: Boolean(e.resolved), stack: (e.stack || "").slice(0, 1200), timestamp: e.timestamp })) });
      }
      if (kind === "alerts") {
        const rows = await Alert.find({}).sort({ createdAt: -1 }).limit(100).lean();
        const oIds = Array.from(new Set(rows.map((a) => String(a.ownerId))));
        const us = await User.find({ _id: { $in: oIds } }).select("username").lean();
        const uMap = new Map(us.map((u) => [String(u._id), u.username]));
        return res.json({ ok: true, items: rows.map((a) => ({ id: String(a._id), ownerId: String(a.ownerId), ownerUsername: uMap.get(String(a.ownerId)) || "unknown", nodeId: a.nodeId, code: a.code, title: a.title || a.code, severity: a.severity, status: a.status || "open", message: a.message, resolved: a.status === "resolved", createdAt: a.createdAt })) });
      }
      const filter = escRe ? { $or: [{ actor: escRe }, { action: escRe }, { message: escRe }, { ip: escRe }, { category: escRe }] } : {};
      const rows = await AuditLog.find(filter).sort({ timestamp: -1 }).limit(150).lean();
      return res.json({ ok: true, items: rows.map((a) => ({ id: String(a._id), category: a.category, action: a.action, level: a.level, actor: a.actor, ip: a.ip, nodeId: a.nodeId, message: a.message, timestamp: a.timestamp })) });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/logs/resolve-errors", requireAdminVault, async (req, res) => {
    try {
      const del = Boolean(req.body && req.body.purge);
      if (del) {
        const r = await ErrorLog.deleteMany({});
        return res.json({ ok: true, count: r.deletedCount || 0, message: "Purged " + (r.deletedCount || 0) + " error logs." });
      }
      const r = await ErrorLog.updateMany({ resolved: false }, { $set: { resolved: true } });
      return res.json({ ok: true, count: r.modifiedCount || 0, message: "Marked " + (r.modifiedCount || 0) + " errors resolved." });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 16. MODULE 9: PLATFORM BROADCAST, MAINTENANCE & POLICY FLAGS
  // ==========================================================================
  app.get("/api/_sys/v/platform", requireAdminVault, (_req, res) => {
    res.json({ ok: true, settings: getPlatformSettings() });
  });

  app.post("/api/_sys/v/platform", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const cur = getPlatformSettings();
      const annIn = b.announcement || {};
      const next = Object.assign({}, cur, {
        announcement: {
          active: Boolean(annIn.active),
          level: ["info", "warn", "critical", "success"].includes(annIn.level) ? annIn.level : "info",
          message: cleanStr(annIn.message || "", 320),
          link: cleanStr(annIn.link || "", 300),
          linkText: cleanStr(annIn.linkText || "Learn more", 40),
          dismissible: annIn.dismissible !== false,
          updatedAt: new Date().toISOString()
        },
        maintenanceMode: Boolean(b.maintenanceMode),
        maintenanceMessage: cleanStr(b.maintenanceMessage || cur.maintenanceMessage, 300),
        signupsDisabled: Boolean(b.signupsDisabled),
        requireByoMongoForSnapshots: Boolean(b.requireByoMongoForSnapshots),
        hubSnapshotCapMb: Math.max(0.5, Math.min(16, Number(b.hubSnapshotCapMb || 2))),
        requireEmailVerification: Boolean(b.requireEmailVerification),
        maxNodesPerUser: Math.max(1, Math.min(500, Number(b.maxNodesPerUser || 20))),
        maxTokensPerUser: Math.max(1, Math.min(1000, Number(b.maxTokensPerUser || 60)))
      });
      await savePlatformSettings(next, req.user.username);
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "admin_update_platform", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Updated global platform settings (maint=" + next.maintenanceMode + ", signupsOff=" + next.signupsDisabled + ", banner=" + next.announcement.active + ")" });
      res.json({ ok: true, settings: next, message: "Platform settings saved & applied live!" });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  // ==========================================================================
  // 17. MODULE 10: VAULT SECURITY, 2FA & DB MAINTENANCE
  // ==========================================================================
  app.get("/api/_sys/v/vault-config", requireAdminVault, async (req, res) => {
    try {
      const vCfg = await getVaultConfig();
      const sessions = await AdminVaultSession.find({ expiresAt: { $gt: new Date() } }).sort({ lastActiveAt: -1 }).lean();
      const collections = await Promise.all([
        ["Users", User.countDocuments({})],
        ["Sessions", Session.countDocuments({})],
        ["Nodes", Node.countDocuments({})],
        ["ApiTokens", ApiToken.countDocuments({})],
        ["AuditLogs", AuditLog.countDocuments({})],
        ["ErrorLogs", ErrorLog.countDocuments({})],
        ["NodeSnapshots", NodeSnapshot.countDocuments({})],
        ["PairingSessions", PairingSession.countDocuments({})],
        ["SupportTickets", SupportTicket.countDocuments({})],
        ["SponsorTips", SponsorTip.countDocuments({})]
      ].map(async ([name, p]) => ({ name, count: await p })));
      res.json({
        ok: true,
        envLocked: Boolean(String(process.env.ADMIN_VAULT_SECRET || "").trim()),
        require2fa: Boolean(vCfg.require2fa || String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true"),
        rotatedAt: vCfg.rotatedAt || null,
        vaultSessions: sessions.map((s) => ({ id: String(s._id), username: s.username, ip: s.ip, ua: s.userAgent, lastActiveAt: s.lastActiveAt, expiresAt: s.expiresAt, current: String(s._id) === String(req.adminVault._id) })),
        collections
      });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/vault-config", requireAdminVault, async (req, res) => {
    try {
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);

      if (action === "toggle_2fa") {
        const vCfg = await getVaultConfig();
        const next = Object.assign({}, vCfg, { require2fa: Boolean(req.body.require2fa) });
        await PlatformSetting.findOneAndUpdate({ key: "admin_vault_config" }, { $set: { value: next, updatedBy: req.user.username } }, { upsert: true });
        return res.json({ ok: true, require2fa: next.require2fa, message: "Mandatory 2FA OTP " + (next.require2fa ? "ENABLED" : "DISABLED") });
      }
      if (action === "rotate_passphrase") {
        if (String(process.env.ADMIN_VAULT_SECRET || "").trim()) {
          return res.status(400).json({ ok: false, error: "Vault passphrase is locked via ADMIN_VAULT_SECRET env variable. Update it in Render Environment." });
        }
        const curPass = String(req.body.currentPassword || "");
        const newSecret = String(req.body.newVaultSecret || "");
        if (newSecret.length < 12) return res.status(400).json({ ok: false, error: "New passphrase must be at least 12 characters." });
        const uDoc = await User.findById(req.user._id).lean();
        const ok = uDoc && await verifyPasswordAsync(curPass, uDoc.passwordSalt, uDoc.passwordHash);
        if (!ok) return res.status(401).json({ ok: false, error: "Account password incorrect." });
        const hashed = await hashPasswordAsync(newSecret);
        const vCfg = await getVaultConfig();
        const next = Object.assign({}, vCfg, { passphraseSalt: hashed.salt, passphraseHash: hashed.hash, rotatedAt: new Date().toISOString() });
        await PlatformSetting.findOneAndUpdate({ key: "admin_vault_config" }, { $set: { value: next, updatedBy: req.user.username } }, { upsert: true });
        await AdminVaultSession.deleteMany({ _id: { $ne: req.adminVault._id } });
        recordAuditLog({ ownerId: req.user._id, category: "PASSWORD", action: "admin_vault_passphrase_rotated", level: "warn", actor: req.user.username, ip, message: "Rotated Master Admin Vault Passphrase" });
        return res.json({ ok: true, message: "Vault Passphrase rotated & other vault sessions invalidated!" });
      }
      if (action === "test_bridges") {
        const payload = { code: "ADMIN_BRIDGE_TEST", severity: "info", title: "RedRelay Admin Vault Bridge Ping", actor: req.user.username, message: "Test notification triggered from Super Admin Command Center.", fields: { IP: ip } };
        const [tg, em] = await Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]);
        return res.json({ ok: true, message: "Dispatched test alerts -> Telegram: " + tg.status + " | Email: " + em.status });
      }
      if (action === "db_cleanup") {
        const now = new Date();
        const [sDel, pDel, eDel] = await Promise.all([
          Session.deleteMany({ $or: [{ expiresAt: { $lte: now } }, { status: "revoked" }] }),
          PairingSession.deleteMany({ expiresAt: { $lte: now } }),
          ErrorLog.deleteMany({ resolved: true })
        ]);
        const total = (sDel.deletedCount || 0) + (pDel.deletedCount || 0) + (eDel.deletedCount || 0);
        return res.json({ ok: true, deleted: total, message: "Cleaned " + total + " stale records (sessions=" + (sDel.deletedCount || 0) + ", pairings=" + (pDel.deletedCount || 0) + ", resolvedErrors=" + (eDel.deletedCount || 0) + ")." });
      }
      return res.status(400).json({ ok: false, error: "Unknown vault config action" });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });
  app.get("/api/_sys/v/guard/status", requireAdminVault, (_req, res) => {
    res.json({ ok: true, guard: getPlatformGuardStatus() });
  });
  app.post("/api/_sys/v/guard/run", requireAdminVault, async (req, res) => {
    try {
      const out = await runAtlasStorageGuard({ force: true, aggressive: Boolean(req.body && req.body.aggressive), actor: req.user.username });
      res.json({ ok: true, result: out, message: "Atlas Auto-Guard cleaned " + (out.totalCleaned || 0) + " stale record(s). Usage: " + (out.after ? out.after.pct + "%" : "N/A") });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });
  app.post("/api/_sys/v/digest/send", requireAdminVault, async (req, res) => {
    try {
      const out = await sendDailyAdminDigest({ force: true, actor: req.user.username });
      res.json({ ok: true, result: out, message: "Daily Morning Digest dispatched (TG=" + out.telegram + " | Email=" + out.email + ")." });
    } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
  });

}

module.exports = {
  VAULT_COOKIE_NAME,
  isSuperAdminUser,
  isGlobalIpBanned,
  getPlatformSettings,
  loadPlatformSettingsOnStartup,
  revokeVaultCookieForRequest,
  attachAdminVaultRoutes
};
