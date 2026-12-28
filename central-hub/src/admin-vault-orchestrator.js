"use strict";

const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs");
const path = require("path");
const os = require("os");
const mongoose = require("mongoose");
const {
  User, Session, Node, ApiToken, DatabaseRecord, SystemConfig, AuditLog, ErrorLog,
  PairingSession, Alert, NodeSnapshot, NodeSnapshotManifest, BridgeState, BridgeDeadLetter, GithubWorkflowRun,
  SponsorTip, SupportTicket, PlatformSetting, AdminVaultSession, MobileAppDevice
} = require("./models");
const { getDdosShieldStatus, setUnderAttackMode, unbanTempIp, clearAllTempBans } = require("./ddos-shield");
const {
  getMobileGlobalPolicy, saveMobileGlobalPolicy, pushPolicyToDevice,
  sendToDeviceSocket, broadcastToAllAppSockets, forceLogoutDevice, forceLogoutUserApps,
  getAppWsStats, listOnlineAppDeviceKeys
} = require("./mobile-app-orchestrator");
const { recordAuditLog, recordErrorLog } = require("./db-logger");
const {
  sha256, hmacTokenHash, randomHex, safeEqual, hashPasswordAsync, verifyPasswordAsync,
  parseCookies
} = require("./utils/crypto");
const { sendAdminOpsAlert, getBridgeConfig, sendUserTelegramAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert, sendUserEmailAlert, getEmailBridgeStatus } = require("./utils/email-bridge");
const { primaryHubLease } = require("./hub-lease");
const { runAtlasStorageGuard, sendDailyAdminDigest, getPlatformGuardStatus } = require("./platform-guard");
const { deactivateBridge, listBridgeStatuses } = require("./bridge-buffer");
const {
  activeNodes, hotCache, clientSocketsByNodeId, relayRegistry,
  disconnectClientConnection, revokeTokenSessions, revokeNodeClientSessions,
  invalidateAuthCache, sendToNode, disconnectNode, broadcastToOwner,
  broadcastNoticeToNodeClients, getNodeFailoverRoute, resolveEffectiveNodeId
} = require("./relay");
const {
  resolveNodeStatus,
  recordRedisProbeResult,
  getGithubSyncStatus
} = require("./node-status-resolver");
const {
  tokenizeAdminCli,
  evaluateAdminCommandPolicy,
  validateConfigPatch
} = require("./admin-command-policy");
const { attachAdminMeshRelayRoutes } = require("./relay-registry");

const adminEventBus = new EventEmitter();
adminEventBus.setMaxListeners(50);

function emitAdminEvent(kind, payload) {
  try {
    adminEventBus.emit("vault_event", {
      kind: String(kind || "update"),
      ts: new Date().toISOString(),
      payload: payload || {}
    });
  } catch {}
}

function countNodeWsClients(nodeId, effectiveNodeId) {
  const seen = new Set();
  for (const id of [nodeId, effectiveNodeId]) {
    const s = id ? clientSocketsByNodeId.get(id) : null;
    if (s) for (const ws of s) seen.add(ws);
  }
  return seen.size;
}

const VAULT_COOKIE_NAME = "rr_adm_vlt";
const VAULT_TTL_MS = 30 * 60 * 1000;
const VAULT_MAX_ABS_MS = 2 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 120 * 1000;
const OTP_TTL_MS = 3 * 60 * 1000;
const ADMIN_ASSETS_DIR = path.join(__dirname, "admin-assets");

// Vault UI assets (vault-ui.js ~114KB, vault-ui.css) are auth-gated and were
// previously read from disk on every request. Cache them in memory keyed by
// absolute path; a cheap fs.statSync per request (vs readFileSync of the full
// file) detects edits via mtime+size so dev iteration / deploys that replace
// the file are picked up without a restart, while unchanged assets are served
// from RAM and can answer If-None-Match with 304.
const vaultAssetCache = new Map();

function computeVaultAssetEtag(content) {
  return '"' + crypto.createHash("sha256").update(content).digest("hex") + '"';
}

// Weak comparison per RFC 9110 for If-None-Match: "*" matches any current
// representation; "W/" prefixes are ignored; the header may list several tags.
function ifNoneMatchMatches(headerValue, etag) {
  if (!headerValue || !etag) return false;
  const stripWeak = (tag) => String(tag).trim().replace(/^W\//i, "");
  const target = stripWeak(etag);
  return String(headerValue).split(",").some((candidate) => {
    const c = stripWeak(candidate);
    return c === "*" || c === target;
  });
}

function loadVaultAsset(filename, assetsDir) {
  if (path.basename(filename) !== filename) throw new Error("Invalid vault asset name");
  const fp = path.join(assetsDir || ADMIN_ASSETS_DIR, filename);
  const stat = fs.statSync(fp);
  if (!stat.isFile()) {
    const err = new Error("Vault asset is not a file: " + filename);
    err.code = "ENOENT";
    throw err;
  }
  const cached = vaultAssetCache.get(fp);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const content = fs.readFileSync(fp);
  const entry = { content, etag: computeVaultAssetEtag(content), mtimeMs: stat.mtimeMs, size: stat.size };
  vaultAssetCache.set(fp, entry);
  return entry;
}

const pendingChallenges = new Map();
const vaultFailBuckets = new Map();

let cachedPlatformSettings = {
  announcement: { active: false, level: "info", message: "", link: "", linkText: "", dismissible: true, updatedAt: null, startsAt: null, expiresAt: null },
  flagMeta: {},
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

// PHASE 2.1: Founder Super Admin eligibility MUST come strictly from explicit server-side env allowlists.
// A user with role: "admin" (Support Admin) does NOT automatically qualify as Founder Super Admin.
let warnedEmptySuperAdminAllowlist = false;
function getSuperAdminAllowlist() {
  // No hardcoded founder fallback: if no env allowlist is configured the
  // allowlist is empty (nobody qualifies) and we warn once instead of
  // silently trusting a baked-in username.
  const pickEnv = (...names) => {
    for (const n of names) {
      const v = String(process.env[n] || "").trim();
      if (v) return v;
    }
    return "";
  };
  const rawUsers = pickEnv("SUPER_ADMIN_USERNAMES", "FOUNDER_USERNAME");
  const rawEmails = pickEnv("SUPER_ADMIN_EMAILS", "FOUNDER_EMAIL");
  const usernames = new Set(rawUsers.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const emails = new Set(rawEmails.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!usernames.size && !emails.size && !warnedEmptySuperAdminAllowlist) {
    warnedEmptySuperAdminAllowlist = true;
    console.warn("[AdminVault] SUPER_ADMIN_USERNAMES/FOUNDER_USERNAME (and email equivalents) are unset or empty -- founder super-admin allowlist is EMPTY; nobody can access the vault until env is configured.");
  }
  return { usernames, emails };
}

function isSuperAdminUser(userDoc) {
  if (!userDoc || userDoc.suspended) return false;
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
        announcement: Object.assign({}, cachedPlatformSettings.announcement, v.announcement || {}, {
          startsAt: normalizeIsoOrNull(v.announcement && v.announcement.startsAt),
          expiresAt: normalizeIsoOrNull(v.announcement && v.announcement.expiresAt)
        }),
        flagMeta: sanitizeFlagMeta(v.flagMeta),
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


// ---------------------------------------------------------------------------
// Phase 2A: feature flags, per-user quotas, audit search/export, announcement
// schedule. Flags are a VIEW+CONTROL layer over the existing platform-setting
// fields (single source of truth stays those fields, so every existing gate
// keeps working unchanged); only flagMeta {changedBy, changedAt} is new state.
// NOTE: requireEmailVerification is deliberately NOT a flag: it is not
// enforced anywhere today, and wiring it at login would lock out unverified
// users because the verify-code flow itself requires an authenticated session
// (and the email bridge may be unconfigured). It stays a stored setting only.
// ---------------------------------------------------------------------------
const FLAG_REGISTRY = [
  { key: "maintenance_mode", label: "Maintenance mode", field: "maintenanceMode", default: false,
    description: "Blocks /api/* (except public/auth/vault) with 503 for non-founder users." },
  { key: "signups_disabled", label: "Signups disabled", field: "signupsDisabled", default: false,
    description: "Blocks new account registration at POST /api/auth/signup." },
  { key: "require_byo_snapshots", label: "Require BYO Mongo for snapshots", field: "requireByoMongoForSnapshots", default: false,
    description: "Snapshot writes require the user's own MongoDB storage (user-storage policy)." },
  { key: "announcement_enabled", label: "Announcement enabled", field: "announcement.active", default: false,
    description: "Master toggle for the public announcement banner (also needs a message and an open schedule window)." }
];

function findFlagDef(key) {
  return FLAG_REGISTRY.find((f) => f.key === String(key || "")) || null;
}

function getFlagValue(settings, def) {
  const ps = settings || {};
  if (def.field === "announcement.active") return Boolean(ps.announcement && ps.announcement.active);
  return Boolean(ps[def.field]);
}

// Returns a NEW settings object with the flag applied, or null for unknown keys.
function applyFlagValue(settings, key, value) {
  const def = findFlagDef(key);
  if (!def) return null;
  const cur = settings || {};
  const next = Object.assign({}, cur);
  if (def.field === "announcement.active") {
    next.announcement = Object.assign({}, cur.announcement || {}, { active: Boolean(value), updatedAt: new Date().toISOString() });
  } else {
    next[def.field] = Boolean(value);
  }
  return next;
}

function listFlags(settings) {
  const ps = settings || {};
  const meta = (ps.flagMeta && typeof ps.flagMeta === "object") ? ps.flagMeta : {};
  return FLAG_REGISTRY.map((def) => ({
    key: def.key,
    label: def.label,
    description: def.description,
    value: getFlagValue(ps, def),
    default: def.default,
    changedBy: (meta[def.key] && meta[def.key].changedBy) || null,
    changedAt: (meta[def.key] && meta[def.key].changedAt) || null
  }));
}

function sanitizeFlagMeta(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const def of FLAG_REGISTRY) {
    const m = raw[def.key];
    if (m && typeof m === "object") {
      out[def.key] = {
        changedBy: m.changedBy ? String(m.changedBy).slice(0, 64) : null,
        changedAt: normalizeIsoOrNull(m.changedAt)
      };
    }
  }
  return out;
}

function normalizeIsoOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Announcement is visible only when active, has a message, and now is inside
// the optional [startsAt, expiresAt) window. Null bounds = unbounded
// (preserves pre-schedule behavior exactly).
// Only http(s) or same-site relative announcement links may reach the
// public banner (blocks javascript:/data:/vbscript: href injection).
function sanitizeAnnouncementLink(raw) {
  const t = String(raw || "").trim().slice(0, 300);
  if (!t) return "";
  if (t.startsWith("/") && !t.startsWith("//") && !/[\s"'<>]/.test(t)) return t;
  try {
    const u = new URL(t);
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString().slice(0, 300);
  } catch {}
  return "";
}

function isAnnouncementVisible(ann, nowMs) {
  if (!ann || !ann.active || !ann.message) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const starts = ann.startsAt ? new Date(ann.startsAt).getTime() : null;
  const expires = ann.expiresAt ? new Date(ann.expiresAt).getTime() : null;
  if (starts !== null && Number.isFinite(starts) && now < starts) return false;
  if (expires !== null && Number.isFinite(expires) && now >= expires) return false;
  return true;
}

// Validate startsAt/expiresAt from a platform-save body. Undefined = keep the
// current value (older UIs that don't send the fields must not wipe a
// schedule); null/"" clears. Returns { startsAt, expiresAt } or { error }.
function parseAnnouncementWindow(annIn, curAnn) {
  const src = annIn || {};
  const cur = curAnn || {};
  const pick = (name) => {
    if (src[name] === undefined) return { value: normalizeIsoOrNull(cur[name]) };
    if (src[name] === null || src[name] === "") return { value: null };
    const iso = normalizeIsoOrNull(src[name]);
    return iso ? { value: iso } : { error: "announcement." + name + " must be a valid ISO date or null" };
  };
  const s = pick("startsAt");
  if (s.error) return s;
  const e = pick("expiresAt");
  if (e.error) return e;
  if (s.value && e.value && new Date(e.value).getTime() <= new Date(s.value).getTime()) {
    return { error: "announcement.expiresAt must be after announcement.startsAt" };
  }
  return { startsAt: s.value, expiresAt: e.value };
}

// --- Per-user quotas -------------------------------------------------------
const QUOTA_BOUNDS = {
  maxNodes: { min: 0, max: 500 },
  maxTokens: { min: 0, max: 1000 },
  rateLimitPerMin: { min: 10, max: 100000 }
};
const DEFAULT_TOKEN_RATE_PER_MIN = 3000;

function validQuotaOverride(v, field) {
  const b = QUOTA_BOUNDS[field];
  return (Number.isInteger(v) && v >= b.min && v <= b.max) ? v : null;
}

// Pure validator for POST quotas. Each present key must be an integer in
// bounds, or null to clear the override. Unknown keys / empty body rejected.
function validateQuotaInput(body) {
  const b = (body && typeof body === "object" && !Array.isArray(body)) ? body : null;
  if (!b) return { ok: false, error: "Quota body must be an object" };
  const keys = Object.keys(b);
  if (!keys.length) return { ok: false, error: "Provide at least one of: maxNodes, maxTokens, rateLimitPerMin" };
  const patch = {};
  for (const k of keys) {
    if (!QUOTA_BOUNDS[k]) return { ok: false, error: "Unknown quota field: " + k };
    const v = b[k];
    if (v === null) { patch[k] = null; continue; }
    const bounds = QUOTA_BOUNDS[k];
    if (!Number.isInteger(v) || v < bounds.min || v > bounds.max) {
      return { ok: false, error: k + " must be an integer " + bounds.min + ".." + bounds.max + " or null to clear" };
    }
    patch[k] = v;
  }
  return { ok: true, patch };
}

function effectiveQuotas(user, settings) {
  const ps = settings || {};
  const raw = (user && user.quotas && typeof user.quotas === "object") ? user.quotas : {};
  const overrides = {
    maxNodes: validQuotaOverride(raw.maxNodes, "maxNodes"),
    maxTokens: validQuotaOverride(raw.maxTokens, "maxTokens"),
    rateLimitPerMin: validQuotaOverride(raw.rateLimitPerMin, "rateLimitPerMin")
  };
  const globalDefaults = {
    maxNodes: Math.max(1, Math.min(500, Number(ps.maxNodesPerUser || 20))),
    maxTokens: Math.max(1, Math.min(1000, Number(ps.maxTokensPerUser || 60))),
    rateLimitPerMin: DEFAULT_TOKEN_RATE_PER_MIN
  };
  return {
    overrides,
    globalDefaults,
    effective: {
      maxNodes: overrides.maxNodes !== null ? overrides.maxNodes : globalDefaults.maxNodes,
      maxTokens: overrides.maxTokens !== null ? overrides.maxTokens : globalDefaults.maxTokens,
      // rateLimitPerMin override is a per-token CEILING (see quota save route).
      rateLimitPerMin: overrides.rateLimitPerMin !== null ? overrides.rateLimitPerMin : globalDefaults.rateLimitPerMin
    }
  };
}

// Effective creation limit for "maxNodes" | "maxTokens" (used by server.js).
function effectiveQuotaLimit(user, settings, field) {
  return effectiveQuotas(user, settings).effective[field];
}

// --- Audit search / export -------------------------------------------------
const AUDIT_CATEGORIES = ["AUTH", "SESSION", "PASSWORD", "DB", "TOKEN", "DEVICE", "CONFIG", "CLI", "BACKUP", "SYSTEM"];

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildAuditFilter(query) {
  const q = query || {};
  const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001F]/g, "").trim().slice(0, max);
  const filter = {};
  const actor = clean(q.actor, 80);
  const action = clean(q.action, 80);
  const category = clean(q.category, 24).toUpperCase();
  const text = clean(q.q, 80);
  if (actor) filter.actor = new RegExp(escapeRegExp(actor), "i");
  if (action) filter.action = new RegExp(escapeRegExp(action), "i");
  if (category && category !== "ALL") {
    if (!AUDIT_CATEGORIES.includes(category)) return { ok: false, error: "Unknown audit category: " + category };
    filter.category = category;
  }
  if (text) {
    const re = new RegExp(escapeRegExp(text), "i");
    filter.$or = [{ actor: re }, { action: re }, { message: re }, { ip: re }, { category: re }, { nodeId: re }];
  }
  const fromRaw = clean(q.from, 40);
  const toRaw = clean(q.to, 40);
  if (fromRaw || toRaw) {
    const ts = {};
    if (fromRaw) {
      const d = new Date(fromRaw);
      if (!Number.isFinite(d.getTime())) return { ok: false, error: "from must be a valid ISO date" };
      ts.$gte = d;
    }
    if (toRaw) {
      const d = new Date(toRaw);
      if (!Number.isFinite(d.getTime())) return { ok: false, error: "to must be a valid ISO date" };
      ts.$lte = d;
    }
    if (ts.$gte && ts.$lte && ts.$lte.getTime() < ts.$gte.getTime()) return { ok: false, error: "to must be on/after from" };
    filter.timestamp = ts;
  }
  const page = Math.max(1, parseInt(String(q.page || "1"), 10) || 1);
  const limit = Math.max(1, Math.min(200, parseInt(String(q.limit || "40"), 10) || 40));
  return { ok: true, filter, page, limit, skip: (page - 1) * limit };
}

// CSV cell: formula-injection guard (leading = + - @ after optional spaces)
// plus standard quoting. Every cell is emitted as text.
function auditCsvEscape(value) {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[ \t]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
  if (/[",\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function buildAuditCsv(rows) {
  const header = ["timestamp", "category", "action", "level", "actor", "ip", "nodeId", "ownerId", "correlationId", "message"];
  const lines = [header.join(",")];
  for (const a of rows || []) {
    lines.push([
      a.timestamp ? new Date(a.timestamp).toISOString() : "",
      a.category || "", a.action || "", a.level || "", a.actor || "", a.ip || "",
      a.nodeId || "", a.ownerId ? String(a.ownerId) : "", a.correlationId || "", a.message || ""
    ].map(auditCsvEscape).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

async function getVaultConfig() {
  const doc = await PlatformSetting.findOne({ key: "admin_vault_config" }).lean().catch(() => null);
  return (doc && doc.value && typeof doc.value === "object") ? doc.value : { require2fa: false, passphraseSalt: "", passphraseHash: "", rotatedAt: null };
}

function setVaultCookie(req, res, rawToken, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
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
    if (raw) await AdminVaultSession.deleteOne({ tokenHash: hmacTokenHash(raw) }).catch(() => {});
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

function parsePagination(req, defaultLimit, maxLimit) {
  const page = Math.max(1, parseInt(String((req.query && req.query.page) || "1"), 10) || 1);
  const limit = Math.max(5, Math.min(maxLimit || 100, parseInt(String((req.query && req.query.limit) || defaultLimit || 30), 10) || (defaultLimit || 30)));
  return { page, limit, skip: (page - 1) * limit };
}

function serializeVaultTicketSummary(t) {
  const atts = Array.isArray(t.attachments) ? t.attachments : [];
  const msgs = Array.isArray(t.messages) ? t.messages : [];
  return {
    id: String(t._id),
    ticketCode: t.ticketCode,
    ownerId: String(t.ownerId),
    username: t.username,
    email: t.email || "",
    category: t.category || "support",
    priority: t.priority || "normal",
    status: t.status || "open",
    subject: t.subject || "",
    preview: String(t.message || "").slice(0, 140),
    attachmentCount: atts.length,
    messageCount: msgs.length,
    unreadByUser: Boolean(t.unreadByUser),
    unreadByAdmin: Boolean(t.unreadByAdmin),
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt || t.updatedAt || t.createdAt
  };
}

function serializeVaultTicketDetail(t) {
  const atts = Array.isArray(t.attachments) ? t.attachments : [];
  const msgs = Array.isArray(t.messages) ? t.messages : [];
  return {
    id: String(t._id),
    ticketCode: t.ticketCode,
    ownerId: String(t.ownerId),
    username: t.username,
    email: t.email || "",
    category: t.category || "support",
    priority: t.priority || "normal",
    status: t.status || "open",
    subject: t.subject || "",
    message: t.message || "",
    contactHandle: t.contactHandle || {},
    context: t.context || {},
    attachments: atts.map((a) => ({
      attId: a.attId,
      filename: a.filename,
      mimeType: a.mimeType,
      kind: a.kind || "image",
      sizeBytes: Number(a.sizeBytes || 0),
      url: "/api/_sys/v/tickets/" + encodeURIComponent(String(t._id)) + "/attachments/" + encodeURIComponent(String(a.attId))
    })),
    messages: msgs.map((m) => ({
      msgId: m.msgId,
      senderRole: m.senderRole,
      senderName: m.senderName,
      text: m.text,
      deliveryChannels: Array.isArray(m.deliveryChannels) ? m.deliveryChannels : ["hub"],
      createdAt: m.createdAt
    })),
    unreadByUser: Boolean(t.unreadByUser),
    unreadByAdmin: Boolean(t.unreadByAdmin),
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt || t.updatedAt || t.createdAt
  };
}

function serializeWorkflowRunCanonical(g) {
  return {
    id: g._id ? String(g._id) : "",
    workflowRunId: g.workflowRunId || "",
    githubRunId: g.githubRunId || "",
    canonicalNodeId: g.canonicalNodeId || "",
    runnerNodeId: g.runnerNodeId || "",
    runUrl: g.runUrl || "",
    repo: g.repo || "",
    workflow: g.workflow || "",
    slotId: g.slotId || "a",
    status: g.status || "unknown",
    conclusion: g.conclusion || "",
    lastKeysCount: Number(g.lastKeysCount || 0),
    errorMessage: g.errorMessage || "",
    startedAt: g.startedAt || null,
    endedAt: g.endedAt || null,
    plannedEndsAt: g.plannedEndsAt || null
  };
}

function recordAdminAudit(req, opts) {
  const o = opts || {};
  recordAuditLog({
    ownerId: o.ownerId || (req.user && req.user._id) || null,
    nodeId: o.nodeId || null,
    category: o.category || "SYSTEM",
    action: o.action || "admin_action",
    level: o.level || (o.success === false ? "error" : "warn"),
    actor: (req.user && req.user.username) || "founder",
    ip: o.ip || "",
    correlationId: req.correlationId || ("adm_" + randomHex(6)),
    message: String(o.message || o.action || "Admin operation").slice(0, 320),
    meta: {
      adminUserId: req.user ? String(req.user._id) : null,
      targetUserId: o.targetUserId ? String(o.targetUserId) : null,
      targetNodeId: o.nodeId || null,
      before: o.before !== undefined ? o.before : null,
      after: o.after !== undefined ? o.after : null,
      success: o.success !== false,
      errorCategory: o.errorCategory || null
    }
  });
}

// ---------------------------------------------------------------------------
// Phase 2B: view-only impersonation + backup/restore center.
//
// Impersonation security model:
// - The rr_imp cookie is ONLY a lookup key into this in-memory map; the raw
//   token is never stored (sha256 hash is the map key) and the record is
//   bound to the founder's own account: server.js requires a valid founder
//   rr_sid session whose user id matches record.founderId before honoring it,
//   so a stolen rr_imp alone authenticates nobody and founder logout /
//   session revocation kills impersonation immediately.
// - resolveSessionUser() is deliberately NOT impersonation-aware: the vault
//   (requireAdminVault/knock) always resolves the real founder session, so
//   impersonation can never unlock or use the vault as the target. On top of
//   that, server.js's guard stealth-404s every vault route while impersonating
//   except impersonate/stop + impersonate/status.
// - Targets: existing, non-suspended, role !== "admin", not on the founder
//   allowlist, not the founder themself. 15-minute hard expiry, one active
//   record per founder (starting a new one revokes the old), map capped.
// - While active, every non-GET/HEAD/OPTIONS request is rejected (except
//   stop) and sensitive GETs (exports, session list, OAuth linking,
//   attachment downloads, admin surfaces) are rejected; see
//   IMPERSONATION_BLOCKED_GET_PATTERNS. Raw secrets are never returned by
//   the remaining GETs (tokens/cloud keys/BYO mongo are hint-only).
// ---------------------------------------------------------------------------
const IMPERSONATION_COOKIE_NAME = "rr_imp";
const IMPERSONATION_TTL_MS = 15 * 60 * 1000;
const IMPERSONATION_MAX_RECORDS = 100;
const impersonationRecords = new Map(); // sha256(rawToken) -> record

const IMPERSONATION_BLOCKED_GET_PATTERNS = [
  /^\/api\/profile\/export$/,
  /^\/api\/auth\/sessions$/,
  /^\/api\/admin\//,
  /^\/api\/support\/admin\//,
  /^\/api\/auth\/github\/start$/,
  /^\/api\/github\/oauth\//,
  /^\/api\/pair\/details\//,
  /\/attachments\/[^/]+$/,
  /\/export(\.csv)?$/
];

function validateImpersonationTarget(founder, target) {
  if (!founder || !founder._id) return { ok: false, status: 403, error: "Founder session required." };
  if (!target || !target._id) return { ok: false, status: 404, error: "Target user not found." };
  if (String(target._id) === String(founder._id)) return { ok: false, status: 400, error: "Cannot impersonate yourself." };
  if (target.suspended) return { ok: false, status: 400, error: "Target user is suspended; unsuspend first if you need to inspect their console." };
  if (String(target.role || "user").toLowerCase() === "admin") return { ok: false, status: 403, error: "Cannot impersonate an admin-role user." };
  if (isSuperAdminUser(target)) return { ok: false, status: 403, error: "Cannot impersonate a founder-allowlisted user." };
  return { ok: true };
}

function createImpersonationRecord(opts) {
  const o = opts || {};
  const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : Date.now();
  const rawToken = o.rawToken || crypto.randomBytes(32).toString("hex");
  const record = {
    founderId: String(o.founder && o.founder._id),
    founderUsername: String((o.founder && o.founder.username) || ""),
    targetUserId: String(o.target && o.target._id),
    targetUsername: String((o.target && o.target.username) || ""),
    ip: String(o.ip || ""),
    createdAtMs: nowMs,
    expiresAtMs: nowMs + IMPERSONATION_TTL_MS
  };
  return { rawToken, tokenHash: sha256(rawToken), record };
}

function isImpersonationRecordActive(record, nowMs) {
  return Boolean(record && Number.isFinite(record.expiresAtMs) && record.expiresAtMs > (Number.isFinite(nowMs) ? nowMs : Date.now()));
}

function sweepImpersonations(nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let removed = 0;
  for (const [k, v] of impersonationRecords.entries()) {
    if (!isImpersonationRecordActive(v, now)) { impersonationRecords.delete(k); removed++; }
  }
  return removed;
}

function storeImpersonation(created) {
  sweepImpersonations();
  // One active impersonation per founder: revoke any previous record.
  for (const [k, v] of impersonationRecords.entries()) {
    if (v.founderId === created.record.founderId) impersonationRecords.delete(k);
  }
  while (impersonationRecords.size >= IMPERSONATION_MAX_RECORDS) {
    const oldest = impersonationRecords.keys().next().value;
    if (oldest === undefined) break;
    impersonationRecords.delete(oldest);
  }
  impersonationRecords.set(created.tokenHash, created.record);
  return created.record;
}

function lookupImpersonation(rawToken, nowMs) {
  if (!rawToken || typeof rawToken !== "string") return null;
  const key = sha256(rawToken);
  const record = impersonationRecords.get(key);
  if (!record) return null;
  if (!isImpersonationRecordActive(record, nowMs)) { impersonationRecords.delete(key); return null; }
  return record;
}

function removeImpersonation(rawToken) {
  if (!rawToken || typeof rawToken !== "string") return null;
  const key = sha256(rawToken);
  const record = impersonationRecords.get(key) || null;
  if (record) impersonationRecords.delete(key);
  return record;
}

function isMutationAllowedUnderImpersonation(method, reqPath) {
  const m = String(method || "GET").toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
  return m === "POST" && String(reqPath || "") === "/api/_sys/v/impersonate/stop";
}

function isSensitiveGetUnderImpersonation(reqPath) {
  const p = String(reqPath || "");
  return IMPERSONATION_BLOCKED_GET_PATTERNS.some((re) => re.test(p));
}

function setImpersonationCookie(req, res, rawToken, maxAgeSec) {
  const secure = process.env.NODE_ENV === "production" || process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
  const parts = [
    IMPERSONATION_COOKIE_NAME + "=" + encodeURIComponent(rawToken || ""),
    "Path=/",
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

// Resolve the rr_imp cookie against an already-authenticated base (founder)
// session. Returns null (no cookie), { invalid: true } (cookie present but
// expired/foreign/target gone -- caller clears it and proceeds as founder),
// or { record, target }.
async function resolveImpersonation(req, baseUser) {
  const cookies = parseCookies(req);
  const raw = cookies[IMPERSONATION_COOKIE_NAME];
  if (!raw) return null;
  const record = lookupImpersonation(raw);
  if (!record || !baseUser || String(baseUser._id) !== record.founderId) return { invalid: true };
  const target = await User.findById(record.targetUserId).lean().catch(() => null);
  if (!target || target.suspended || String(target.role || "user").toLowerCase() === "admin" || isSuperAdminUser(target)) {
    removeImpersonation(raw);
    return { invalid: true };
  }
  return { record, target };
}

function impersonationStatusPayload(record) {
  if (!record) return { active: false };
  return {
    active: true,
    founderUsername: record.founderUsername,
    targetUserId: record.targetUserId,
    targetUsername: record.targetUsername,
    expiresAt: new Date(record.expiresAtMs).toISOString()
  };
}

setInterval(() => sweepImpersonations(), 60000).unref();

// --- Backup/restore center shaping + guards (pure, unit-tested) ------------
// Manifest is the source of truth for a generation; the per-DB NodeSnapshot
// aggregate only enriches key/byte counts. encryptedRecords/chunk data are
// never included. NOTE retention reality (failover.js capture): only the
// latest verified generation's data is kept per node; older manifests (max
// 5) remain as history with dataRetained=false once their chunks are pruned.
function shapeSnapshotGeneration(manifest, agg, ownerUsername, lastCompleteGenerationId) {
  const m = manifest || {};
  const a = agg || null;
  const coverage = Array.isArray(m.databaseCoverage) && m.databaseCoverage.length
    ? m.databaseCoverage.slice()
    : (a && Array.isArray(a.dbIndexes) ? a.dbIndexes.slice() : []);
  return {
    generationId: m.generationId || "",
    logicalNodeId: m.logicalNodeId || "",
    sourceNodeId: m.sourceNodeId || "",
    ownerId: m.ownerId ? String(m.ownerId) : "",
    ownerUsername: ownerUsername || null,
    state: m.state || "unknown",
    complete: m.state === "complete_verified_snapshot" || m.state === "verified_empty_snapshot",
    isLatestComplete: Boolean(lastCompleteGenerationId && m.generationId === lastCompleteGenerationId),
    dataRetained: Boolean(a && a.dbCount > 0),
    keyCount: a ? Number(a.keyCount || 0) : Number(m.totalRecordCount || 0),
    byteSize: a ? Number(a.byteSize || 0) : Number(m.totalBytes || 0),
    dbCoverage: coverage,
    dbCount: a ? Number(a.dbCount || 0) : coverage.length,
    expectedChunkCount: Number(m.expectedChunkCount || 0),
    storedChunkCount: Number(m.storedChunkCount || 0),
    skippedRecords: Number(m.skippedRecords || 0),
    consistencyMode: m.consistencyMode || "",
    concurrentMutationsDetected: Boolean(m.concurrentMutationsDetected),
    aggregateSha256: m.aggregateSha256 || "",
    capturedAt: m.completedAt || m.startedAt || null,
    startedAt: m.startedAt || null,
    completedAt: m.completedAt || null
  };
}

function validateRestoreRequest(body) {
  const b = body || {};
  const logicalNodeId = cleanStr(b.logicalNodeId || "", 80);
  if (!logicalNodeId) return { ok: false, status: 400, error: "logicalNodeId required" };
  if (b.confirm !== "RESTORE") return { ok: false, status: 400, error: "Typed confirmation required: body.confirm must be exactly \"RESTORE\"." };
  return {
    ok: true,
    logicalNodeId,
    targetNodeId: cleanStr(b.targetNodeId || "", 80) || null,
    generationId: cleanStr(b.generationId || "", 80) || null,
    force: b.force === true,
    cleanTargetDb: b.cleanTargetDb !== false,
    allowConcurrent: b.allowConcurrent === true
  };
}

function attachAdminVaultRoutes(app, deps) {
  const { resolveSessionUser, extractClientIp, hitRateLimit, rateBuckets, hubReadiness, HUB_VERSION } = deps;

  // Lazy getter to avoid circular require with github-orchestrator
  function getGithubReconciler() {
    try { return require("./github-orchestrator").reconcileGithubWorkflowRunsForOwner; } catch { return null; }
  }

  // Lazy getters: failover/user-storage (transitively) reference this module,
  // so requiring them at load time would create a cycle.
  function getFailover() {
    try { return require("./failover"); } catch { return null; }
  }
  function getSnapshotStorageResolver() {
    try { return require("./user-storage").resolveSnapshotStorageForOwner; } catch { return null; }
  }

  // 1. STEALTH TRAP: Standard /admin URLs ALWAYS return 404 Not Found (Zero Enumeration)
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

  // Middleware: Strictly requires elevated Founder Vault session + CSRF nonce + mutation rate limit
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
        if (hitRateLimit("adm_mut:" + String(elevated.user._id), 80, 60 * 1000)) {
          return res.status(429).json({ ok: false, error: "Admin operation rate limit exceeded. Wait a moment." });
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
    const ann = isAnnouncementVisible(ps.announcement)
      ? { active: true, level: ps.announcement.level || "info", message: ps.announcement.message, link: sanitizeAnnouncementLink(ps.announcement.link || ""), linkText: ps.announcement.linkText || "Learn more", dismissible: ps.announcement.dismissible !== false, updatedAt: ps.announcement.updatedAt, startsAt: ps.announcement.startsAt || null, expiresAt: ps.announcement.expiresAt || null }
      : null;
    res.json({ ok: true, announcement: ann, maintenance: { active: Boolean(ps.maintenanceMode), message: ps.maintenanceMessage || "" } });
  });

  // 3. SECRET KNOCK ENDPOINT (Returns stealth 404 for ANY non-allowlisted user)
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
      const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
      const otpRequired = isProd || (otpAvailable && (String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true" || Boolean(vCfg.require2fa)));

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
      const [tg, em] = await Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]);
      const tgOk = tg.status === "fulfilled" && tg.value && tg.value.ok;
      const emOk = em.status === "fulfilled" && em.value && em.value.ok;
      if (!tgOk && !emOk) {
        return res.status(503).json({ ok: false, error: "OTP delivery failed on both Telegram and Email bridges. Verify bridge configuration." });
      }
      return res.json({
        ok: true,
        delivery: { telegram: Boolean(tgOk), email: Boolean(emOk) },
        message: "6-digit Vault OTP sent (" + [tgOk ? "Telegram" : "", emOk ? "Email" : ""].filter(Boolean).join(" + ") + ")."
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: "Failed to dispatch OTP: " + err.message });
    }
  });

  // 5. MULTI-FACTOR VAULT UNLOCK (Mandatory MFA in NODE_ENV=production)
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

      const passOk = await verifyPasswordAsync(accountPassword, base.user.passwordSalt, base.user.passwordHash);
      if (!passOk) {
        recordVaultFailure(bfKey, base.user.username, ip, "Invalid account password");
        return res.status(401).json({ ok: false, error: "Account password verification failed." });
      }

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

      const tgCfg = getBridgeConfig();
      const emSt = getEmailBridgeStatus();
      const otpAvailable = Boolean((tgCfg.serverUrl && tgCfg.secret) || (emSt && emSt.configured));
      const isProd = String(process.env.NODE_ENV || "").toLowerCase() === "production";
      const otpRequired = isProd || (otpAvailable && (String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true" || Boolean(vCfg.require2fa)));

      if (isProd && !otpAvailable) {
        return res.status(503).json({ ok: false, error: "Production Vault unlock requires an active Telegram or Email 2FA bridge." });
      }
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
        fields: { User: base.user.username, IP: ip, Expires: "30m sliding / 2h max" }
      }).catch(() => {});

      return res.json({
        ok: true,
        csrfNonce,
        expiresAt: expiresAt.toISOString(),
        ttlSec: Math.floor(VAULT_TTL_MS / 1000)
      });
    } catch {
      return res.status(500).json({ ok: false, error: "Vault verification error" });
    }
  });

  // 6. LOCK, INDIVIDUAL VAULT SESSION REVOKE & PANIC LOCK
  app.post("/api/_sys/v/lock", requireAdminVault, async (req, res) => {
    await revokeVaultCookieForRequest(req, res);
    recordAdminAudit(req, { category: "AUTH", action: "admin_vault_locked", level: "info", ip: extractClientIp(req), message: "Admin Vault locked manually" });
    res.json({ ok: true, locked: true });
  });

  app.post("/api/_sys/v/vault-sessions/:sessionId/revoke", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.sessionId)) return res.status(400).json({ ok: false, error: "Invalid vault session ID" });
      if (String(req.params.sessionId) === String(req.adminVault._id)) {
        return res.status(400).json({ ok: false, error: "Use Lock Vault to close your current elevated session." });
      }
      const del = await AdminVaultSession.deleteOne({ _id: req.params.sessionId });
      recordAdminAudit(req, { category: "SESSION", action: "admin_vault_session_revoked", ip: extractClientIp(req), message: "Revoked elevated Vault session " + req.params.sessionId });
      emitAdminEvent("vault_session_update", { revoked: req.params.sessionId });
      res.json({ ok: true, revoked: del.deletedCount || 0, message: "Elevated Vault session revoked." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/panic-lock", requireAdminVault, async (req, res) => {
    const del = await AdminVaultSession.deleteMany({});
    setVaultCookie(req, res, "", 0);
    recordAdminAudit(req, { category: "AUTH", action: "admin_vault_panic_lock", ip: extractClientIp(req), message: "Panic Lock cleared " + (del.deletedCount || 0) + " admin vault sessions" });
    res.json({ ok: true, cleared: del.deletedCount || 0 });
  });

  // 7. AUTHENTICATED DYNAMIC ADMIN UI DELIVERY & LIVE SSE STREAM (Phase 4)
  // requireAdminVault runs first (stealth 404 without an elevated session);
  // only then may the private, revalidate-always cache headers below replace
  // the middleware's no-store. Assets are never public/shared-cacheable.
  function serveVaultAsset(req, res, filename, contentType) {
    let asset;
    try {
      asset = loadVaultAsset(filename);
    } catch {
      // Missing/unreadable asset: stealth 404, same as the old existsSync
      // miss (previously a read error after existsSync fell through to the
      // Express error handler; now it cannot crash or leak a stack page).
      return stealthNotFound(res);
    }
    res.setHeader("ETag", asset.etag);
    res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    if (ifNoneMatchMatches(req.headers["if-none-match"], asset.etag)) {
      return res.status(304).end();
    }
    res.setHeader("Content-Type", contentType);
    return res.send(asset.content);
  }

  app.get("/api/_sys/v/ui.css", requireAdminVault, (req, res) => {
    return serveVaultAsset(req, res, "vault-ui.css", "text/css; charset=utf-8");
  });

  app.get("/api/_sys/v/ui.js", requireAdminVault, (req, res) => {
    return serveVaultAsset(req, res, "vault-ui.js", "application/javascript; charset=utf-8");
  });

  app.get("/api/_sys/v/stream", requireAdminVault, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    const writeEv = (name, data) => {
      try { res.write("event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n"); } catch {}
    };
    writeEv("hello", { serverTime: new Date().toISOString(), vaultExpiresAt: req.adminVaultExpiresAt.toISOString() });

    const onEv = (ev) => writeEv("vault_event", ev);
    adminEventBus.on("vault_event", onEv);
    const hb = setInterval(() => {
      try { res.write(": ping " + Date.now() + "\n\n"); } catch {}
    }, 25000);
    if (hb.unref) hb.unref();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(hb);
      adminEventBus.removeListener("vault_event", onEv);
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  });

  // 8. MODULE 1: EXECUTIVE OVERVIEW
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
        Node.find({ revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId ownerId runtimeType maintenance lastSeenAt lastRedisSummary configSnapshot").lean(),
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
      let connectedNodesCount = 0;
      let staleNodesCount = 0;
      let githubOnlineCount = 0;
      let githubStaleCount = 0;
      let maintNodes = 0;
      for (const n of allNodes) {
        const rt = String(n.runtimeType || "termux").toLowerCase();
        if (rt === "github") byRuntime.github++;
        else if (rt === "render") byRuntime.render++;
        else if (rt === "pc" || rt === "desktop") byRuntime.pc++;
        else byRuntime.termux++;
        if (n.maintenance) maintNodes++;
        const st = resolveNodeStatus(n, n.ownerId);
        if (st.runtimeConnectionState.state === "connected") {
          connectedNodesCount++;
          if (rt === "github") githubOnlineCount++;
        } else if (st.runtimeConnectionState.state === "stale") {
          staleNodesCount++;
          if (rt === "github") githubStaleCount++;
        }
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
        observedAt: new Date().toISOString(),
        vault: { expiresAt: req.adminVaultExpiresAt.toISOString(), ttlSec: Math.max(0, Math.floor((req.adminVaultExpiresAt.getTime() - Date.now()) / 1000)), activeVaultSessions: vaultSessions },
        kpis: {
          users: { total: totalUsers, admins: adminUsers, suspended: suspendedUsers, verified: verifiedUsers, new24h: newUsers24h, new7d: newUsers7d },
          nodes: { total: allNodes.length, online: connectedNodesCount, stale: staleNodesCount, rawLiveUplinks: activeNodes.size, maintenance: maintNodes, byRuntime },
          sessions: { browserActive: activeSessions, wsClientsLive: totalWsClients },
          tokens: { total: totalTokens, paused: pausedTokens },
          support: { open: openTickets, urgent: urgentTickets },
          sponsor: { pending: pendingTips, verifiedCount: verifiedTipsDocs.length, verifiedInr: totalTipInr },
          health: { errors24h, unresolvedErrors, openAlerts, criticalAlerts },
          ops: { activeBridges, dlqCount, ghRuns24h, snapshotCount }
        },
        // Bridge/runner board summary derived ONLY from data already fetched
        // above (DB counts + allNodes loop + in-memory relay maps): no extra
        // queries. Per-bridge pendingCount/pendingBytes and per-runner
        // status breakdown live on GET /api/_sys/v/ops (bridges[]/ghRuns[]).
        bridgeBoard: {
          activeBridges,
          dlqCount,
          ghRuns24h,
          githubNodes: { total: byRuntime.github, online: githubOnlineCount, stale: githubStaleCount },
          live: { rawLiveUplinks: activeNodes.size, wsClientsLive: totalWsClients },
          liveBridges: listBridgeStatuses(100)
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
        guard: getPlatformGuardStatus(),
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
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 9. MODULE 2: USERS & 10-TAB PER-USER DIAGNOSTIC WORKSPACE (Phase 6)
  app.get("/api/_sys/v/users", requireAdminVault, async (req, res) => {
    try {
      const q = cleanStr(req.query.q || "", 80).toLowerCase();
      const filter = cleanStr(req.query.filter || "all", 24);
      const { page, limit, skip } = parsePagination(req, 30, 100);
      const query = {};
      if (q) {
        const escRe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        query.$or = [{ username: new RegExp(escRe, "i") }, { email: new RegExp(escRe, "i") }, { lastLoginIp: new RegExp(escRe, "i") }];
      }
      if (filter === "admin") query.role = "admin";
      else if (filter === "suspended") query.suspended = true;
      else if (filter === "verified") query.emailVerified = true;

      const [total, users] = await Promise.all([
        User.countDocuments(query),
        User.find(query)
          .select("username email role emailVerified suspended suspendedReason suspendedAt loginCount lastLoginAt lastLoginIp githubAuth.connected githubAuth.username createdAt")
          .sort({ createdAt: -1 }).skip(skip).limit(limit).lean()
      ]);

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
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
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
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  async function buildUserDiagnosticsPayload(userId) {
    const user = await User.findById(userId)
      .select("-passwordHash -passwordSalt -passwordReset -emailVerification -cloudBootstrapKeyHash -githubIntegration.tokenEnc -githubIntegration.bridgeMongoUriEnc -userStorage.mongoUriEnc -integrations.telegram.botTokenEnc -integrations.webhook.urlEnc")
      .lean();
    if (!user) return null;

    const uid = String(user._id);
    const [nodes, tokens, sessions, audits, recentErrors, allAlerts, tickets, ghRuns, snapAgg, latestSnap] = await Promise.all([
      Node.find({ ownerId: user._id, revoked: false, isEphemeralSlot: { $ne: true } })
        .select("nodeId ownerId nodeName runtimeType status maintenance agentVersion lastSeenAt lastDisconnectedAt lastDisconnectReason lastRedisSummary configSnapshot")
        .lean(),
      ApiToken.find({ ownerId: user._id, revoked: false })
        .select("tokenPrefix name nodeId role allowedDbs keyPrefix usageCount paused rateLimitPerMin createdAt")
        .sort({ createdAt: -1 }).lean(),
      Session.find({ userId: user._id, status: { $ne: "revoked" }, expiresAt: { $gt: new Date() } })
        .select("ip userAgent createdAt lastActiveAt expiresAt")
        .sort({ lastActiveAt: -1 }).lean(),
      AuditLog.find({ ownerId: user._id }).sort({ timestamp: -1 }).limit(30).lean(),
      ErrorLog.find({ ownerId: user._id }).select("-stack").sort({ timestamp: -1 }).limit(25).lean(),
      Alert.find({ ownerId: user._id }).sort({ createdAt: -1 }).limit(30).lean(),
      SupportTicket.find({ ownerId: user._id }).select("-attachments.data").sort({ lastActivityAt: -1 }).limit(25).lean(),
      GithubWorkflowRun.find({ ownerId: user._id }).sort({ startedAt: -1 }).limit(20).lean(),
      NodeSnapshot.aggregate([{ $match: { ownerId: user._id } }, { $group: { _id: null, count: { $sum: 1 }, totalBytes: { $sum: "$byteSize" }, totalKeys: { $sum: "$keyCount" } } }]),
      NodeSnapshot.findOne({ ownerId: user._id }).select("logicalNodeId byteSize keyCount createdAt updatedAt").sort({ updatedAt: -1 }).lean()
    ]);

    const latestRunByCanonical = new Map();
    for (const r of ghRuns) {
      if (r.canonicalNodeId && !latestRunByCanonical.has(r.canonicalNodeId)) latestRunByCanonical.set(r.canonicalNodeId, r);
    }

    const resolvedNodes = nodes.map((n) => {
      const latestRun = latestRunByCanonical.get(n.nodeId) || (n.runtimeType === "github" ? (ghRuns[0] || null) : null);
      const st = resolveNodeStatus(n, user._id, { latestWorkflowRun: latestRun });
      return {
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        runtimeType: n.runtimeType || "termux",
        maintenance: Boolean(n.maintenance),
        online: st.runtimeConnectionState.state === "connected",
        wsClients: countNodeWsClients(n.nodeId, st.effectiveNodeId),
        status: st,
        totalKeys: st.redisHealth.totalKeys,
        usedMemBytes: st.redisHealth.usedMemoryBytes,
        maxMemory: st.redisHealth.maxMemoryHuman || "--",
        policy: st.redisHealth.maxMemoryPolicy || "--",
        lastSeenAt: st.heartbeatAt
      };
    });

    const wsClients = [];
    for (const [nid, set] of clientSocketsByNodeId.entries()) {
      for (const ws of set) {
        const m = ws && ws.tokenMeta;
        if (!m || String(m.ownerId) !== uid) continue;
        wsClients.push({
          connId: m.connId || "",
          nodeId: nid,
          ownerId: uid,
          appName: m.app || "sdk",
          tokenName: (m.principal && m.principal.name) || m.name || "token",
          tokenPrefix: (m.principal && m.principal.tokenPrefix) || "",
          role: (m.principal && m.principal.role) || m.role || "readwrite",
          db: Number(m.db || 0),
          ip: m.ip || "",
          reqCount: Number(m.reqCount || 0),
          errorCount: Number(m.errorCount || 0),
          lastCmd: m.lastCmd || "",
          lastWsPingMs: m.lastWsPingMs ?? null,
          connectedAt: m.connectedAt || null
        });
      }
    }

    const gh = user.githubIntegration || {};
    const ghSync = getGithubSyncStatus(uid);
    const integ = user.integrations || {};
    const storageInfo = user.userStorage || {};
    const snapSummary = (snapAgg && snapAgg[0]) || { count: 0, totalBytes: 0, totalKeys: 0 };

    return {
      observedAt: new Date().toISOString(),
      user: {
        id: uid,
        username: user.username,
        email: user.email,
        role: user.role || "user",
        isFounder: isSuperAdminUser(user),
        emailVerified: Boolean(user.emailVerified),
        suspended: Boolean(user.suspended),
        suspendedReason: user.suspendedReason || "",
        loginCount: Number(user.loginCount || 0),
        lastLoginAt: user.lastLoginAt || null,
        lastLoginIp: user.lastLoginIp || "",
        createdAt: user.createdAt,
        integrationsSummary: {
          githubAuth: Boolean(user.githubAuth && user.githubAuth.connected),
          githubRunner: Boolean(gh.connected),
          telegram: Boolean(integ.telegram && integ.telegram.connected),
          emailAlerts: Boolean(integ.email && integ.email.enabled),
          webhook: Boolean(integ.webhook && integ.webhook.connected),
          byoMongo: Boolean(storageInfo.enabled && storageInfo.mongoHint)
        }
      },
      nodes: resolvedNodes,
      wsClients,
      tokens: tokens.map((t) => ({
        id: String(t._id), tokenPrefix: t.tokenPrefix, name: t.name, nodeId: t.nodeId,
        role: t.role, allowedDbs: t.allowedDbs || [0], keyPrefix: t.keyPrefix || "",
        usageCount: Number(t.usageCount || 0), paused: Boolean(t.paused), createdAt: t.createdAt
      })),
      sessions: sessions.map((s) => ({
        id: String(s._id), ip: s.ip || "unknown", ua: s.userAgent || "Browser",
        createdAt: s.createdAt, lastActiveAt: s.lastActiveAt, expiresAt: s.expiresAt
      })),
      github: {
        connected: Boolean(gh.connected),
        username: gh.username || "",
        repoOwner: gh.repoOwner || "",
        repoName: gh.repoName || "",
        activeSlot: gh.activeSlot || "a",
        paused: Boolean(gh.paused),
        rotationCount: Number(gh.rotationCount || 0),
        lastLaunchedAt: gh.lastLaunchedAt || null,
        sync: ghSync,
        runs: ghRuns.map(serializeWorkflowRunCanonical)
      },
      storage: {
        byoMongo: {
          connected: Boolean(storageInfo.enabled && storageInfo.mongoHint),
          hint: storageInfo.mongoHint || "",
          verifiedAt: storageInfo.verifiedAt || null,
          useForSnapshots: storageInfo.useForSnapshots !== false,
          useForBridge: storageInfo.useForBridge !== false
        },
        snapshots: {
          count: snapSummary.count || 0,
          totalBytes: snapSummary.totalBytes || 0,
          totalKeys: snapSummary.totalKeys || 0,
          latest: latestSnap ? { nodeId: latestSnap.logicalNodeId, byteSize: latestSnap.byteSize, keyCount: latestSnap.keyCount, updatedAt: latestSnap.updatedAt } : null
        }
      },
      openAlerts: allAlerts.filter((a) => a.status !== "resolved").map((al) => ({ id: String(al._id), nodeId: al.nodeId, code: al.code, severity: al.severity, title: al.title || al.code, message: al.message, status: al.status || "open", createdAt: al.createdAt })),
      resolvedAlerts: allAlerts.filter((a) => a.status === "resolved").slice(0, 15).map((al) => ({ id: String(al._id), nodeId: al.nodeId, code: al.code, severity: al.severity, title: al.title || al.code, message: al.message, status: "resolved", resolvedAt: al.resolvedAt, createdAt: al.createdAt })),
      recentErrors: recentErrors.map((e) => ({ id: String(e._id), nodeId: e.nodeId || "", code: e.code, statusCode: e.statusCode, source: e.source, path: e.path, method: e.method, message: e.message, timestamp: e.timestamp })),
      tickets: tickets.map(serializeVaultTicketSummary),
      audits: audits.map((a) => ({ category: a.category, action: a.action, level: a.level, ip: a.ip, nodeId: a.nodeId, message: a.message, timestamp: a.timestamp }))
    };
  }

  app.get("/api/_sys/v/users/:userId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const payload = await buildUserDiagnosticsPayload(req.params.userId);
      if (!payload) return res.status(404).json({ ok: false, error: "User not found" });
      res.json(Object.assign({ ok: true }, payload));
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // Tab J: Read-Only Redacted Diagnostic Report Export (zero secrets, tokens, passwords, OTPs, URIs)
  app.get("/api/_sys/v/users/:userId/diagnostic-report", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const payload = await buildUserDiagnosticsPayload(req.params.userId);
      if (!payload) return res.status(404).json({ ok: false, error: "User not found" });

      const report = {
        reportType: "redrelay_redacted_support_diagnostic",
        generatedAt: new Date().toISOString(),
        generatedBy: req.user.username,
        accountRef: {
          userId: payload.user.id,
          username: payload.user.username,
          role: payload.user.role,
          emailVerified: payload.user.emailVerified,
          suspended: payload.user.suspended,
          integrationsSummary: payload.user.integrationsSummary
        },
        nodes: payload.nodes.map((n) => ({
          nodeId: n.nodeId,
          nodeName: n.nodeName,
          runtimeType: n.runtimeType,
          maintenance: n.maintenance,
          wsClients: n.wsClients,
          runtimeConnectionState: n.status.runtimeConnectionState,
          githubWorkflowState: n.status.githubWorkflowState,
          redisHealth: n.status.redisHealth,
          statusSource: n.status.statusSource,
          isStale: n.status.isStale
        })),
        sdkConnectionsSummary: {
          totalLive: payload.wsClients.length,
          apps: payload.wsClients.map((c) => ({ appName: c.appName, nodeId: c.nodeId, db: c.db, role: c.role, reqCount: c.reqCount, errorCount: c.errorCount, lastCmd: c.lastCmd }))
        },
        githubReconciliation: {
          connected: payload.github.connected,
          repo: payload.github.repoOwner && payload.github.repoName ? (payload.github.repoOwner + "/" + payload.github.repoName) : "",
          sync: payload.github.sync,
          recentRuns: payload.github.runs.slice(0, 8)
        },
        storageSummary: {
          byoConnected: payload.storage.byoMongo.connected,
          byoHint: payload.storage.byoMongo.hint,
          snapshots: payload.storage.snapshots
        },
        recentAlerts: payload.openAlerts.slice(0, 12),
        recentErrors: payload.recentErrors.slice(0, 12),
        ticketRefs: payload.tickets.slice(0, 10).map((t) => ({ ticketCode: t.ticketCode, status: t.status, priority: t.priority, subject: t.subject }))
      };

      const safeUser = String(payload.user.username || "user").replace(/[^a-z0-9_-]/gi, "_");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="redrelay-diagnostic-' + safeUser + "-" + Date.now() + '.json"');
      res.send(JSON.stringify(report, null, 2));
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/users/:userId/action", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const target = await User.findById(req.params.userId);
      if (!target) return res.status(404).json({ ok: false, error: "User not found" });
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);
      const isSelf = String(target._id) === String(req.user._id);
      const isTargetFounder = isSuperAdminUser(target);

      if (action === "suspend") {
        if (isSelf || isTargetFounder) return res.status(403).json({ ok: false, error: "Founder accounts cannot be suspended." });
        const reason = cleanStr((req.body && req.body.reason) || "Suspended by administrator", 200);
        const before = { suspended: Boolean(target.suspended) };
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
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "AUTH", action: "admin_suspend_user", ip, before, after: { suspended: true, reason }, message: "Suspended @" + target.username + ": " + reason });
        emitAdminEvent("user_update", { userId: String(target._id), action: "suspend" });
        return res.json({ ok: true, message: "User @" + target.username + " suspended & all live sessions killed." });
      }
      if (action === "unsuspend") {
        const before = { suspended: Boolean(target.suspended) };
        target.suspended = false; target.suspendedReason = ""; target.suspendedAt = null;
        await target.save();
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "AUTH", action: "admin_unsuspend_user", level: "info", ip, before, after: { suspended: false }, message: "Unsuspended @" + target.username });
        emitAdminEvent("user_update", { userId: String(target._id), action: "unsuspend" });
        return res.json({ ok: true, message: "User @" + target.username + " unsuspended." });
      }
      if (action === "set_role") {
        const nextRole = cleanStr((req.body && req.body.role) || "", 16);
        if (!["user", "admin"].includes(nextRole)) return res.status(400).json({ ok: false, error: "Role must be user or admin" });
        if ((isSelf || isTargetFounder) && nextRole !== "admin") return res.status(403).json({ ok: false, error: "Founder account cannot be demoted." });
        const before = { role: target.role };
        target.role = nextRole; await target.save();
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "AUTH", action: "admin_set_role", ip, before, after: { role: nextRole }, message: "Changed @" + target.username + " support role to " + nextRole + " (does not grant Founder Vault access)" });
        emitAdminEvent("user_update", { userId: String(target._id), action: "set_role" });
        return res.json({ ok: true, role: nextRole, message: "Support role updated to " + nextRole + " (Founder Vault remains allowlist-only)." });
      }
      if (action === "toggle_verified") {
        const before = { emailVerified: Boolean(target.emailVerified) };
        target.emailVerified = !Boolean(target.emailVerified);
        target.emailVerifiedAt = target.emailVerified ? new Date() : null;
        await target.save();
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "AUTH", action: "admin_toggle_verified", level: "info", ip, before, after: { emailVerified: target.emailVerified }, message: "Set emailVerified=" + target.emailVerified + " for @" + target.username });
        return res.json({ ok: true, emailVerified: target.emailVerified, message: "Email verified set to " + target.emailVerified });
      }
      if (action === "force_logout") {
        const del = await Session.deleteMany({ userId: target._id });
        await AdminVaultSession.deleteMany({ userId: target._id });
        forceLogoutUserApps(target._id, "Forced logout by administrator");
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "SESSION", action: "admin_force_logout", ip, after: { revokedSessions: del.deletedCount || 0 }, message: "Revoked " + (del.deletedCount || 0) + " sessions for @" + target.username });
        emitAdminEvent("session_update", { userId: String(target._id) });
        return res.json({ ok: true, revoked: del.deletedCount || 0, message: "Revoked " + (del.deletedCount || 0) + " active session(s)." });
      }
      if (action === "reset_password") {
        const tempPass = "RR-" + randomHex(6) + "!" + crypto.randomInt(100, 999);
        const { salt, hash } = await hashPasswordAsync(tempPass);
        target.passwordSalt = salt; target.passwordHash = hash; target.passwordUpdatedAt = new Date();
        await target.save();
        await Session.deleteMany({ userId: target._id });
        await AdminVaultSession.deleteMany({ userId: target._id });
        recordAdminAudit(req, { ownerId: target._id, targetUserId: target._id, category: "PASSWORD", action: "admin_reset_password", ip, message: "Temporary password issued & sessions revoked for @" + target.username });
        return res.json({ ok: true, tempPassword: tempPass, message: "Temporary password generated (shown once) & old sessions revoked." });
      }
      if (action === "delete_user") {
        if (isSelf || isTargetFounder) return res.status(403).json({ ok: false, error: "Founder accounts cannot be deleted." });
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
        recordAdminAudit(req, { ownerId: req.user._id, targetUserId: target._id, category: "AUTH", action: "admin_delete_user", ip, message: "Cascade deleted user @" + target.username });
        emitAdminEvent("user_update", { userId: String(target._id), action: "delete" });
        return res.json({ ok: true, deleted: true, message: "User @" + target.username + " & all linked data permanently removed." });
      }
      return res.status(400).json({ ok: false, error: "Unknown user action" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 10. MODULE 3: GLOBAL FLEET & SAFE NODE REPAIR WORKBENCH (Phases 3 & 7)
  app.get("/api/_sys/v/nodes", requireAdminVault, async (req, res) => {
    try {
      const q = { revoked: false, isEphemeralSlot: { $ne: true } };
      if (req.query.userId && mongoose.Types.ObjectId.isValid(String(req.query.userId))) q.ownerId = req.query.userId;
      const nodes = await Node.find(q).sort({ updatedAt: -1 }).limit(200).lean();
      const ownerIds = Array.from(new Set(nodes.map((n) => String(n.ownerId))));
      const ghNodeIds = nodes.filter((n) => n.runtimeType === "github").map((n) => n.nodeId);

      const [owners, recentGhRuns] = await Promise.all([
        User.find({ _id: { $in: ownerIds } }).select("username email").lean(),
        ghNodeIds.length
          ? GithubWorkflowRun.find({ canonicalNodeId: { $in: ghNodeIds } }).sort({ startedAt: -1 }).limit(60).lean()
          : Promise.resolve([])
      ]);
      const ownerMap = new Map(owners.map((o) => [String(o._id), o.username]));
      const latestRunMap = new Map();
      for (const r of recentGhRuns) {
        if (!latestRunMap.has(r.canonicalNodeId)) latestRunMap.set(r.canonicalNodeId, r);
      }

      res.json({
        ok: true,
        observedAt: new Date().toISOString(),
        nodes: nodes.map((n) => {
          const st = resolveNodeStatus(n, n.ownerId, { latestWorkflowRun: latestRunMap.get(n.nodeId) || null });
          return {
            nodeId: n.nodeId,
            nodeName: n.nodeName,
            ownerId: String(n.ownerId),
            ownerUsername: ownerMap.get(String(n.ownerId)) || "unknown",
            runtimeType: n.runtimeType || "termux",
            online: st.runtimeConnectionState.state === "connected",
            maintenance: Boolean(n.maintenance),
            wsClients: countNodeWsClients(n.nodeId, st.effectiveNodeId),
            status: st,
            totalKeys: st.redisHealth.totalKeys,
            usedMemBytes: st.redisHealth.usedMemoryBytes,
            opsPerSec: st.redisHealth.opsPerSec,
            rttP95Ms: st.redisHealth.rttP95Ms,
            failoverTarget: st.failoverTarget,
            lastSeenAt: st.heartbeatAt
          };
        })
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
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
        try {
          const out = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "redis_cmd", db: 0, cmd: ["PING"], role: "admin", sourceTag: "ADMIN_PING" }, 6000);
          const rttMs = Date.now() - t0;
          const okPong = Boolean(out && out.result === "PONG");
          recordRedisProbeResult(nodeDoc.nodeId, { ok: okPong, latencyMs: rttMs, error: okPong ? null : "Unexpected PING reply", source: "admin_ping" });
          emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId, pingOk: okPong, rttMs });
          return res.json({ ok: true, pong: okPong, rttMs, effectiveNodeId: effId, message: "PONG from " + nodeDoc.nodeName + " in " + rttMs + "ms" });
        } catch (pingErr) {
          const rttMs = Date.now() - t0;
          recordRedisProbeResult(nodeDoc.nodeId, { ok: false, latencyMs: rttMs, error: pingErr.message, source: "admin_ping" });
          emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId, pingOk: false });
          return res.status(pingErr.statusCode || 503).json({ ok: false, error: pingErr.message });
        }
      }
      if (action === "disconnect") {
        disconnectNode(effId, 4000, "Disconnected by Founder Admin");
        if (effId !== nodeDoc.nodeId) disconnectNode(nodeDoc.nodeId, 4000, "Disconnected by Founder Admin");
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_disconnect_node", ip, message: "Force disconnected node " + nodeDoc.nodeId });
        emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId, disconnected: true });
        return res.json({ ok: true, message: "Disconnected live uplink for " + nodeDoc.nodeName });
      }
      if (action === "toggle_maintenance") {
        const before = { maintenance: Boolean(nodeDoc.maintenance) };
        nodeDoc.maintenance = !Boolean(nodeDoc.maintenance);
        await nodeDoc.save();
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_toggle_maintenance", ip, before, after: { maintenance: nodeDoc.maintenance }, message: "Maintenance " + (nodeDoc.maintenance ? "ENABLED" : "DISABLED") + " on " + nodeDoc.nodeName });
        emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId, maintenance: nodeDoc.maintenance });
        return res.json({ ok: true, maintenance: nodeDoc.maintenance, message: "Maintenance " + (nodeDoc.maintenance ? "ENABLED" : "DISABLED") + " on " + nodeDoc.nodeName });
      }
      if (action === "kill_clients") {
        let killed = revokeNodeClientSessions(nodeDoc.nodeId, "Closed by administrator");
        if (effId !== nodeDoc.nodeId) killed += revokeNodeClientSessions(effId, "Closed by administrator");
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_kill_clients", ip, after: { killed }, message: "Closed " + killed + " live SDK socket(s) on " + nodeDoc.nodeName });
        emitAdminEvent("session_update", { nodeId: nodeDoc.nodeId });
        return res.json({ ok: true, killed, message: "Closed " + killed + " live SDK socket(s) on " + nodeDoc.nodeName });
      }
      if (action === "broadcast") {
        const msg = cleanStr((req.body && req.body.message) || "", 240);
        if (!msg) return res.status(400).json({ ok: false, error: "Message required" });
        let sent = broadcastNoticeToNodeClients(nodeDoc.nodeId, nodeDoc.ownerId, msg);
        if (effId !== nodeDoc.nodeId) sent += broadcastNoticeToNodeClients(effId, nodeDoc.ownerId, msg);
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_broadcast_notice", level: "info", ip, after: { sent }, message: "Broadcast notice to " + sent + " SDK client(s)" });
        return res.json({ ok: true, sent, message: "Sent live hub_notice to " + sent + " SDK client(s)." });
      }
      if (action === "bgsave") {
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "bgsave", payload: {} }, 15000);
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "BACKUP", action: "admin_bgsave", level: "info", ip, message: "Triggered BGSAVE on " + nodeDoc.nodeId });
        return res.json({ ok: true, message: "BGSAVE snapshot triggered on " + nodeDoc.nodeName });
      }
      if (action === "slowlog_reset") {
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "slowlog_reset", payload: {} }, 8000);
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "CONFIG", action: "admin_slowlog_reset", level: "info", ip, message: "Cleared Redis slowlog on " + nodeDoc.nodeId });
        return res.json({ ok: true, message: "Slowlog cleared on " + nodeDoc.nodeName });
      }
      if (action === "config_set") {
        const v = validateConfigPatch(req.body || {});
        if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
        const before = { maxmemory: (nodeDoc.configSnapshot && nodeDoc.configSnapshot.maxmemory) || null, policy: (nodeDoc.configSnapshot && nodeDoc.configSnapshot.policy) || null };
        await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "config_set", payload: v.patch }, 10000);
        if (v.patch.maxmemory) nodeDoc.set("configSnapshot.maxmemory", v.patch.maxmemory);
        if (v.patch.policy) nodeDoc.set("configSnapshot.policy", v.patch.policy);
        await nodeDoc.save();
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "CONFIG", action: "admin_redis_config", ip, before, after: v.patch, message: "Applied live Redis config: " + JSON.stringify(v.patch) });
        emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId });
        return res.json({ ok: true, patch: v.patch, message: "Applied live Redis config (" + JSON.stringify(v.patch) + ") on " + nodeDoc.nodeName });
      }
      if (action === "resolve_alerts") {
        const upd = await Alert.updateMany({ ownerId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, status: { $ne: "resolved" } }, { $set: { status: "resolved", resolvedAt: new Date() } });
        broadcastToOwner(String(nodeDoc.ownerId), "alert", { nodeId: nodeDoc.nodeId, status: "resolved", resolvedByAdmin: true }, nodeDoc.nodeId);
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "SYSTEM", action: "admin_resolve_node_alerts", level: "info", ip, after: { resolved: upd.modifiedCount || 0 }, message: "Resolved " + (upd.modifiedCount || 0) + " alert(s) on " + nodeDoc.nodeName });
        emitAdminEvent("alert_update", { nodeId: nodeDoc.nodeId });
        return res.json({ ok: true, resolved: upd.modifiedCount || 0, message: "Resolved " + (upd.modifiedCount || 0) + " open alert(s) on " + nodeDoc.nodeName });
      }
      if (action === "revoke") {
        if (String((req.body && req.body.confirmPhrase) || "").trim() !== nodeDoc.nodeId && !req.body.confirmed) {
          return res.status(409).json({ ok: false, error: "Revoking a node requires explicit confirmation." });
        }
        nodeDoc.revoked = true; nodeDoc.status = "offline"; await nodeDoc.save();
        revokeNodeClientSessions(nodeDoc.nodeId, "Node revoked by admin");
        disconnectNode(effId, 4003, "Node revoked by admin");
        if (effId !== nodeDoc.nodeId) disconnectNode(nodeDoc.nodeId, 4003, "Node revoked by admin");
        invalidateAuthCache();
        recordAdminAudit(req, { ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId, category: "DEVICE", action: "admin_revoke_node", ip, before: { revoked: false }, after: { revoked: true }, message: "Permanently revoked node " + nodeDoc.nodeId });
        emitAdminEvent("node_status", { nodeId: nodeDoc.nodeId, revoked: true });
        return res.json({ ok: true, message: "Node " + nodeDoc.nodeName + " permanently revoked." });
      }
      return res.status(400).json({ ok: false, error: "Unknown node action" });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  // 10B. ADMIN NODE WORKBENCH: POLICY-ENFORCED CLI & SAFE KEY OPERATIONS
  app.post("/api/_sys/v/nodes/:nodeId/cli", requireAdminVault, async (req, res) => {
    try {
      const nodeDoc = await Node.findOne({ nodeId: req.params.nodeId }).lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const rawCmd = String((req.body && req.body.command) || "").trim();
      const tokens = tokenizeAdminCli(rawCmd);
      const policy = evaluateAdminCommandPolicy(tokens, {
        confirmDestructive: Boolean(req.body && req.body.confirmDestructive),
        confirmPhrase: (req.body && req.body.confirmPhrase) || ""
      });
      if (!policy.allowed) {
        return res.status(policy.statusCode || 403).json({
          ok: false,
          error: policy.reason,
          policyCategory: policy.category,
          requiresConfirmation: Boolean(policy.requiresConfirmation),
          requiresStepUp: Boolean(policy.requiresStepUp)
        });
      }

      const t0 = Date.now();
      try {
        const out = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, {
          type: "redis_cmd", db, cmd: tokens, role: "admin", isConsoleCli: true, sourceTag: "ADMIN_VAULT:" + req.user.username
        }, 10000);
        const ms = Number((out && out.ms) || (Date.now() - t0));
        if (policy.cmd === "PING") {
          recordRedisProbeResult(nodeDoc.nodeId, { ok: out && out.result === "PONG", latencyMs: ms, source: "admin_cli" });
        }
        recordAdminAudit(req, {
          ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId,
          category: "CLI", action: "admin_support_cli", level: policy.category === "read_only_safe" ? "info" : "warn",
          ip: extractClientIp(req),
          after: { db, cmd: policy.cmd, category: policy.category, ms },
          message: "Admin CLI (" + policy.category + ") DB " + db + "> " + policy.cmd + (tokens[1] ? (" " + String(tokens[1]).slice(0, 48)) : "") + " (" + ms + "ms)"
        });
        res.json({ ok: true, category: policy.category, result: out ? out.result : null, ms, timings: (out && out.timings) || null });
      } catch (execErr) {
        if (policy.cmd === "PING") recordRedisProbeResult(nodeDoc.nodeId, { ok: false, latencyMs: Date.now() - t0, error: execErr.message, source: "admin_cli" });
        recordAdminAudit(req, {
          ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId,
          category: "CLI", action: "admin_support_cli", success: false, errorCategory: "exec_error",
          ip: extractClientIp(req), message: "Admin CLI failed DB " + db + "> " + policy.cmd + ": " + execErr.message
        });
        res.status(execErr.statusCode || 502).json({ ok: false, error: execErr.message });
      }
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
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
      if (!["string", "hash", "list", "set", "zset"].includes(type)) return res.status(400).json({ ok: false, error: "Invalid Redis key type" });
      const ttl = req.body && req.body.ttl !== undefined && req.body.ttl !== "" ? Number(req.body.ttl) : -1;
      const value = req.body ? req.body.value : "";
      if (!key) return res.status(400).json({ ok: false, error: "Key name required" });
      const valBytes = Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value ?? ""), "utf8");
      if (valBytes > 256 * 1024) return res.status(413).json({ ok: false, error: "Key value exceeds 256 KB safety cap." });

      const data = await sendToNode(nodeDoc.nodeId, nodeDoc.ownerId, { type: "admin_op", op: "key_set", payload: { db, key, type, ttl, value } }, 10000);
      recordAdminAudit(req, {
        ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId,
        category: "DB", action: "admin_key_edit", ip: extractClientIp(req),
        after: { db, key: key.slice(0, 64), type, ttl, bytes: valBytes },
        message: "Admin saved key DB " + db + " -> " + key.slice(0, 64) + " (" + type + ", " + valBytes + " B)"
      });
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
      recordAdminAudit(req, {
        ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: nodeDoc.nodeId,
        category: "DB", action: "admin_key_delete", ip: extractClientIp(req),
        after: { db, key: key.slice(0, 64), deleted: true },
        message: "Admin deleted key DB " + db + " -> " + key.slice(0, 64)
      });
      res.json({ ok: true, message: "Deleted key '" + key + "' from DB " + db });
    } catch (err) { res.status(err.statusCode || 500).json({ ok: false, error: err.message }); }
  });

  // Push Resolution Alert directly to User's Alert Center (DB + Live SSE + Optional TG/Email)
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
        ownerId: targetUser._id, nodeId, code, severity, title,
        message: message + " (Sent by RedRelay Support @" + req.user.username + ")",
        status: "open", occurrences: 1, firstSeenAt: new Date(), lastSeenAt: new Date()
      });

      broadcastToOwner(String(targetUser._id), "alert", {
        id: String(alertDoc._id), nodeId: alertDoc.nodeId, code: alertDoc.code,
        severity: alertDoc.severity, title: alertDoc.title, message: alertDoc.message,
        status: alertDoc.status, createdAt: alertDoc.createdAt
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

      recordAdminAudit(req, {
        ownerId: targetUser._id, targetUserId: targetUser._id, nodeId,
        category: "SYSTEM", action: "admin_user_alert_sent", level: "info", ip: extractClientIp(req),
        after: { alertId: String(alertDoc._id), severity, telegram: tgSent, email: emSent },
        message: "Sent Alert Center notice to @" + targetUser.username + ": " + title
      });
      emitAdminEvent("alert_update", { userId: String(targetUser._id) });

      res.json({
        ok: true,
        alertId: String(alertDoc._id),
        delivery: { hub: true, telegram: tgSent, email: emSent },
        message: "Alert delivered to @" + targetUser.username + "'s Alert Center (Hub: OK" + (b.sendTelegram ? (", TG: " + (tgSent ? "OK" : "Skipped/Fail")) : "") + (b.sendEmail ? (", Email: " + (emSent ? "OK" : "Skipped/Fail")) : "") + ")"
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/alerts/:alertId/resolve", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.alertId)) return res.status(400).json({ ok: false, error: "Invalid alert ID" });
      const al = await Alert.findByIdAndUpdate(req.params.alertId, { $set: { status: "resolved", resolvedAt: new Date() } }, { new: true }).lean();
      if (!al) return res.status(404).json({ ok: false, error: "Alert not found" });
      broadcastToOwner(String(al.ownerId), "alert", { id: String(al._id), nodeId: al.nodeId, status: "resolved" }, al.nodeId);
      recordAdminAudit(req, { ownerId: al.ownerId, targetUserId: al.ownerId, nodeId: al.nodeId, category: "SYSTEM", action: "admin_resolve_alert", level: "info", ip: extractClientIp(req), message: "Resolved alert " + al.code });
      emitAdminEvent("alert_update", { alertId: String(al._id) });
      res.json({ ok: true, message: "Alert marked resolved." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 11. MODULE 4: LIVE SESSIONS & SDK WEBSOCKET CONNECTIONS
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
          nodeId: nid,
          ownerId: oid,
          ownerUsername: u ? u.username : "unknown",
          appName: m.app || "sdk",
          sdkVersion: m.sdkVersion || "custom",
          tokenName: (m.principal && m.principal.name) || m.name || "token",
          tokenPrefix: (m.principal && m.principal.tokenPrefix) || "",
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
        observedAt: new Date().toISOString(),
        usersList: allUsersShort.map((u) => ({ id: String(u._id), username: u.username, role: u.role || "user" })),
        sessions: sessions.map((s) => {
          const u = uMap.get(String(s.userId));
          return {
            id: String(s._id), userId: String(s.userId), username: u ? u.username : "unknown", role: u ? u.role : "user",
            ip: s.ip || "unknown", ua: s.userAgent || "Browser", createdAt: s.createdAt, lastActiveAt: s.lastActiveAt,
            expiresAt: s.expiresAt, current: String(s._id) === String(req.sessionId)
          };
        }),
        wsClients
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/sessions/:sessionId/revoke", requireAdminVault, async (req, res) => {
    try {
      const ip = extractClientIp(req);
      if (req.params.sessionId === "all_non_admin") {
        const admins = await User.find({ role: "admin" }).select("_id").lean();
        const keepIds = admins.map((a) => a._id).concat([req.user._id]);
        const del = await Session.deleteMany({ userId: { $nin: keepIds } });
        recordAdminAudit(req, { category: "SESSION", action: "admin_revoke_non_admin_sessions", ip, after: { revoked: del.deletedCount || 0 }, message: "Revoked " + (del.deletedCount || 0) + " non-admin sessions" });
        emitAdminEvent("session_update", { allNonAdmin: true });
        return res.json({ ok: true, revoked: del.deletedCount || 0, message: "Revoked " + (del.deletedCount || 0) + " non-admin sessions." });
      }
      if (!mongoose.Types.ObjectId.isValid(req.params.sessionId)) return res.status(400).json({ ok: false, error: "Invalid session ID" });
      if (String(req.params.sessionId) === String(req.sessionId)) return res.status(400).json({ ok: false, error: "Cannot revoke your own active session." });
      const sessDoc = await Session.findByIdAndDelete(req.params.sessionId).lean();
      await AdminVaultSession.deleteMany({ mainSessionId: req.params.sessionId });
      recordAdminAudit(req, { ownerId: sessDoc ? sessDoc.userId : req.user._id, targetUserId: sessDoc ? sessDoc.userId : null, category: "SESSION", action: "admin_revoke_session", ip, message: "Revoked browser session " + req.params.sessionId });
      emitAdminEvent("session_update", { sessionId: req.params.sessionId });
      res.json({ ok: true, message: "Session revoked." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/ws-clients/kick", requireAdminVault, (req, res) => {
    const b = req.body || {};
    const connId = cleanStr(b.connId || b.clientId || "", 64);
    const ownerId = cleanStr(b.ownerId || "", 64);
    if (!connId || !ownerId) return res.status(400).json({ ok: false, error: "connId & ownerId required" });
    const kicked = disconnectClientConnection(connId, ownerId, "Kicked by administrator");
    recordAdminAudit(req, { ownerId, targetUserId: ownerId, category: "SESSION", action: "admin_kick_ws_client", ip: extractClientIp(req), after: { connId, kicked }, message: "Kicked SDK WS client " + connId });
    emitAdminEvent("session_update", { connId, kicked });
    res.json({ ok: true, kicked, message: kicked ? "SDK WebSocket disconnected." : "Connection already closed." });
  });

  // 12. MODULE 5: GLOBAL API TOKENS & IP FIREWALL (Paginated + Searchable)
  app.get("/api/_sys/v/tokens", requireAdminVault, async (req, res) => {
    try {
      const q = cleanStr(req.query.q || "", 60).toLowerCase();
      const { page, limit, skip } = parsePagination(req, 30, 100);
      const query = { revoked: false };
      if (q) {
        const escRe = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        query.$or = [{ name: new RegExp(escRe, "i") }, { tokenPrefix: new RegExp(escRe, "i") }, { nodeId: new RegExp(escRe, "i") }];
      }
      const [total, tokens] = await Promise.all([
        ApiToken.countDocuments(query),
        ApiToken.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean()
      ]);
      const uIds = Array.from(new Set(tokens.map((t) => String(t.ownerId))));
      const users = await User.find({ _id: { $in: uIds } }).select("username").lean();
      const uMap = new Map(users.map((u) => [String(u._id), u.username]));
      res.json({
        ok: true,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
        tokens: tokens.map((t) => ({
          id: String(t._id), tokenPrefix: t.tokenPrefix, name: t.name, ownerUsername: uMap.get(String(t.ownerId)) || "unknown",
          nodeId: t.nodeId, role: t.role, allowedDbs: t.allowedDbs || [0], keyPrefix: t.keyPrefix || "",
          usageCount: Number(t.usageCount || 0), paused: Boolean(t.paused), rateLimitPerMin: t.rateLimitPerMin || 3000,
          expiresAt: t.expiresAt, createdAt: t.createdAt
        }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/tokens/:tokenId/action", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tokenId)) return res.status(400).json({ ok: false, error: "Invalid token ID" });
      const tk = await ApiToken.findById(req.params.tokenId);
      if (!tk) return res.status(404).json({ ok: false, error: "Token not found" });
      const action = cleanStr((req.body && req.body.action) || "", 24);
      const ip = extractClientIp(req);
      if (action === "pause" || action === "resume") {
        const before = { paused: Boolean(tk.paused) };
        tk.paused = action === "pause"; await tk.save();
        if (tk.paused) revokeTokenSessions(tk.tokenHash, "Token paused by administrator");
        invalidateAuthCache();
        recordAdminAudit(req, { ownerId: tk.ownerId, targetUserId: tk.ownerId, nodeId: tk.nodeId, category: "TOKEN", action: "admin_token_" + action, ip, before, after: { paused: tk.paused }, message: "Token " + tk.tokenPrefix + " " + (tk.paused ? "paused" : "resumed") });
        emitAdminEvent("token_update", { tokenId: String(tk._id), paused: tk.paused });
        return res.json({ ok: true, paused: tk.paused, message: "Token " + (tk.paused ? "paused" : "resumed") });
      }
      if (action === "revoke") {
        tk.revoked = true; await tk.save();
        revokeTokenSessions(tk.tokenHash, "Token revoked by administrator");
        invalidateAuthCache();
        recordAdminAudit(req, { ownerId: tk.ownerId, targetUserId: tk.ownerId, nodeId: tk.nodeId, category: "TOKEN", action: "admin_revoke_token", ip, before: { revoked: false }, after: { revoked: true }, message: "Revoked token " + tk.tokenPrefix + " (" + tk.name + ")" });
        emitAdminEvent("token_update", { tokenId: String(tk._id), revoked: true });
        return res.json({ ok: true, revoked: true, message: "Token revoked & live sockets closed." });
      }
      return res.status(400).json({ ok: false, error: "Unknown token action" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/security", requireAdminVault, async (req, res) => {
    try {
      const ps = getPlatformSettings();
      const probes = await ErrorLog.find({ code: { $in: ["ADMIN_PROBE", "AUTH_INVALID_CRED", "WS_NODE_MISMATCH", "WS_FIREWALL_BLOCKED"] } }).select("-stack").sort({ timestamp: -1 }).limit(40).lean();
      res.json({
        ok: true,
        yourIp: extractClientIp(req),
        bannedIps: ps.bannedIps || [],
        rateBucketsCount: rateBuckets ? rateBuckets.size : 0,
        recentEvents: probes.map((e) => ({ code: e.code, statusCode: e.statusCode, ip: e.ip, path: e.path, message: e.message, timestamp: e.timestamp }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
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
      recordAdminAudit(req, { category: "CONFIG", action: "admin_ip_ban", ip: myIp, after: { ip: targetIp, reason }, message: "Globally banned IP " + targetIp + " (" + reason + ")" });
      res.json({ ok: true, bannedIps: ps.bannedIps, message: "Banned IP " + targetIp });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.delete("/api/_sys/v/security/ip-ban", requireAdminVault, async (req, res) => {
    try {
      const targetIp = cleanStr((req.body && req.body.ip) || (req.query && req.query.ip) || "", 64).replace(/^::ffff:/i, "");
      const ps = Object.assign({}, getPlatformSettings());
      ps.bannedIps = (ps.bannedIps || []).filter((x) => x.ip !== targetIp);
      await savePlatformSettings(ps, req.user.username);
      recordAdminAudit(req, { category: "CONFIG", action: "admin_ip_unban", level: "info", ip: extractClientIp(req), after: { unbannedIp: targetIp }, message: "Unbanned IP " + targetIp });
      res.json({ ok: true, bannedIps: ps.bannedIps, message: "Unbanned IP " + targetIp });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/security/clear-limits", requireAdminVault, (req, res) => {
    const prev = rateBuckets ? rateBuckets.size : 0;
    if (rateBuckets) rateBuckets.clear();
    invalidateAuthCache();
    recordAdminAudit(req, { category: "CONFIG", action: "admin_clear_limits", level: "info", ip: extractClientIp(req), after: { cleared: prev }, message: "Cleared " + prev + " rate-limit buckets" });
    res.json({ ok: true, cleared: prev, message: "Cleared " + prev + " rate-limit buckets & invalidated auth cache." });
  });

  // 13. MODULE 6: BRIDGES, GITHUB RUNNERS (CANONICAL FIELDS) & DLQ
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
        observedAt: new Date().toISOString(),
        bridges,
        dlqs,
        ghRuns: ghRuns.map(serializeWorkflowRunCanonical),
        snapshotsSummary: (snaps && snaps[0]) || { count: 0, totalBytes: 0, totalKeys: 0 }
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/github/reconcile", requireAdminVault, async (req, res) => {
    try {
      const reconcileFn = getGithubReconciler();
      if (!reconcileFn) return res.status(503).json({ ok: false, error: "GitHub reconciler unavailable" });
      const targetUserId = (req.body && req.body.userId && mongoose.Types.ObjectId.isValid(String(req.body.userId))) ? String(req.body.userId) : String(req.user._id);
      const out = await reconcileFn(targetUserId);
      recordAdminAudit(req, { ownerId: targetUserId, targetUserId, category: "SYSTEM", action: "admin_github_reconcile", level: "info", ip: extractClientIp(req), after: out, message: "Reconciled GitHub workflows (checked=" + out.checked + ", updated=" + out.updated + ")" });
      emitAdminEvent("github_reconciled", { userId: targetUserId, updated: out.updated });
      res.json({ ok: true, result: out, message: "GitHub reconciled: checked " + out.checked + " run(s), updated " + out.updated + "." });
    } catch (err) { res.status(err.statusCode || 502).json({ ok: false, error: err.message }); }
  });

  app.post("/api/_sys/v/ops/action", requireAdminVault, async (req, res) => {
    try {
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);
      if (action === "deactivate_bridge") {
        const lid = cleanStr((req.body && req.body.logicalNodeId) || "", 80);
        if (!lid) return res.status(400).json({ ok: false, error: "logicalNodeId required" });
        deactivateBridge(lid);
        await BridgeState.updateMany({ logicalNodeId: lid, status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } }, { $set: { status: "aborted" } });
        recordAdminAudit(req, { nodeId: lid, category: "SYSTEM", action: "admin_deactivate_bridge", ip, message: "Deactivated bridge for " + lid });
        emitAdminEvent("ops_update", { action });
        return res.json({ ok: true, message: "Deactivated bridge for " + lid });
      }
      if (action === "purge_dlq") {
        const del = await BridgeDeadLetter.deleteMany({});
        recordAdminAudit(req, { category: "SYSTEM", action: "admin_purge_dlq", ip, after: { deleted: del.deletedCount || 0 }, message: "Purged " + (del.deletedCount || 0) + " DLQ records" });
        emitAdminEvent("ops_update", { action });
        return res.json({ ok: true, deleted: del.deletedCount || 0, message: "Purged " + (del.deletedCount || 0) + " DLQ records." });
      }
      if (action === "prune_snapshots") {
        const activeNodeIds = (await Node.find({ revoked: false }).select("nodeId").lean()).map((n) => n.nodeId);
        const del = await NodeSnapshot.deleteMany({ logicalNodeId: { $nin: activeNodeIds } });
        recordAdminAudit(req, { category: "BACKUP", action: "admin_prune_snapshots", ip, after: { deleted: del.deletedCount || 0 }, message: "Pruned " + (del.deletedCount || 0) + " orphaned snapshots" });
        emitAdminEvent("ops_update", { action });
        return res.json({ ok: true, deleted: del.deletedCount || 0, message: "Pruned " + (del.deletedCount || 0) + " orphaned snapshots." });
      }
      if (action === "flush_hotcache") {
        if (hotCache.nodes) hotCache.nodes.clear();
        hotCache.totalBytes = 0;
        recordAdminAudit(req, { category: "SYSTEM", action: "admin_flush_hotcache", level: "info", ip, message: "Flushed Hub HotCache" });
        return res.json({ ok: true, message: "Flushed Hub HotCache (RAM freed)." });
      }
      if (action === "invalidate_auth_cache") {
        invalidateAuthCache();
        recordAdminAudit(req, { category: "AUTH", action: "admin_invalidate_auth_cache", level: "info", ip, message: "Invalidated gateway auth cache" });
        return res.json({ ok: true, message: "Gateway auth cache invalidated." });
      }
      return res.status(400).json({ ok: false, error: "Unknown ops action" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 14. MODULE 7: CANONICAL SUPPORT TICKETS, ATTACHMENTS & SPONSOR TIPS (Phase 5)
  app.get("/api/_sys/v/tickets", requireAdminVault, async (req, res) => {
    try {
      const status = cleanStr(req.query.status || "all", 24);
      const priority = cleanStr(req.query.priority || "all", 24);
      const unreadOnly = String(req.query.unread || "") === "1";
      const qStr = cleanStr(req.query.q || "", 80);
      const { page, limit, skip } = parsePagination(req, 25, 100);

      const q = {};
      if (status !== "all" && ["open", "in_progress", "replied", "resolved", "closed"].includes(status)) q.status = status;
      if (priority !== "all" && ["low", "normal", "high", "urgent"].includes(priority)) q.priority = priority;
      if (unreadOnly) q.unreadByAdmin = true;
      if (qStr) {
        const escRe = new RegExp(qStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        q.$or = [{ ticketCode: escRe }, { username: escRe }, { email: escRe }, { subject: escRe }];
      }

      // CRITICAL P0-2 FIX: Exclude binary Buffer `attachments.data` (not dataBase64!)
      const [total, rows] = await Promise.all([
        SupportTicket.countDocuments(q),
        SupportTicket.find(q).select("-attachments.data").sort({ lastActivityAt: -1, updatedAt: -1 }).skip(skip).limit(limit).lean()
      ]);

      res.json({
        ok: true,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
        tickets: rows.map(serializeVaultTicketSummary)
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/tickets/:ticketId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const t = await SupportTicket.findById(req.params.ticketId).select("-attachments.data").lean();
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      if (t.unreadByAdmin) {
        SupportTicket.updateOne({ _id: t._id }, { $set: { unreadByAdmin: false } }).catch(() => {});
        t.unreadByAdmin = false;
      }
      res.json({ ok: true, ticket: serializeVaultTicketDetail(t) });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/tickets/:ticketId/attachments/:attId", requireAdminVault, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      const attId = cleanStr(req.params.attId || "", 64);
      if (!mongoose.Types.ObjectId.isValid(id) || !attId) return res.status(400).json({ ok: false, error: "Invalid attachment request" });
      const t = await SupportTicket.findById(id).select("ownerId attachments").lean();
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      const att = (t.attachments || []).find((a) => a.attId === attId);
      if (!att || !att.data) return res.status(404).json({ ok: false, error: "Attachment not found" });

      const rawBuf = Buffer.isBuffer(att.data) ? att.data : (att.data.buffer ? Buffer.from(att.data.buffer) : Buffer.from(att.data));
      // Never trust the stored MIME: only allowlisted types render inline,
      // everything else downloads as octet-stream under a CSP sandbox.
      const VAULT_INLINE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "video/mp4", "video/webm", "application/pdf"]);
      const mime = String(att.mimeType || "").trim().toLowerCase().split(";")[0].trim();
      const inlineOk = VAULT_INLINE_MIMES.has(mime) && (att.kind === "image" || att.kind === "video" || mime === "application/pdf");
      res.setHeader("Content-Type", inlineOk ? mime : "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("Cache-Control", "no-store, private");
      const disp = inlineOk ? "inline" : "attachment";
      res.setHeader("Content-Disposition", disp + '; filename="' + String(att.filename || "attachment").replace(/[^a-zA-Z0-9._-]/g, "_") + '"');
      res.send(rawBuf);
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/tickets/:ticketId/reply", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const t = await SupportTicket.findById(req.params.ticketId).select("-attachments.data");
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });

      const b = req.body || {};
      const text = cleanStr(b.text || b.message || "", 4000);
      const nextStatus = cleanStr(b.nextStatus || b.status || "", 24);
      if (!text) return res.status(400).json({ ok: false, error: "Reply message cannot be empty." });

      const deliveryChannels = ["hub"];
      let tgOk = false, emOk = false;
      if (b.sendTelegram !== false && b.sendTelegram) {
        const tgRes = await sendUserTelegramAlert(t.ownerId, {
          code: "SUPPORT_REPLY", severity: "info",
          title: "Reply on " + t.ticketCode + ": " + t.subject,
          actor: req.user.username, message: text.slice(0, 600),
          fields: { Ticket: t.ticketCode, From: "@" + req.user.username }, tab: "support"
        }, { ignoreEnabled: true }).catch(() => ({ ok: false }));
        if (tgRes && tgRes.ok) { tgOk = true; deliveryChannels.push("telegram"); }
      }
      if (b.sendEmail) {
        const emRes = await sendUserEmailAlert(t.ownerId, {
          code: "SUPPORT_REPLY", severity: "info",
          title: "Reply on " + t.ticketCode + ": " + t.subject,
          actor: req.user.username, message: text.slice(0, 1000),
          fields: { Ticket: t.ticketCode, From: "@" + req.user.username }, tab: "support"
        }, { ignoreEnabled: true, ignoreVerified: true }).catch(() => ({ ok: false }));
        if (emRes && emRes.ok) { emOk = true; deliveryChannels.push("email"); }
      }

      const prevStatus = t.status;
      const msgObj = {
        msgId: "msg_" + crypto.randomBytes(6).toString("hex"),
        senderRole: "admin",
        senderName: req.user.username || "founder",
        text,
        deliveryChannels,
        createdAt: new Date()
      };
      t.messages = Array.isArray(t.messages) ? t.messages : [];
      t.messages.push(msgObj);
      t.unreadByUser = true;
      t.unreadByAdmin = false;
      t.lastActivityAt = new Date();
      if (["open", "in_progress", "replied", "resolved", "closed"].includes(nextStatus)) t.status = nextStatus;
      else if (t.status === "open" || t.status === "in_progress") t.status = "replied";
      await t.save();

      broadcastToOwner(String(t.ownerId), "support_reply", {
        ticketId: String(t._id), ticketCode: t.ticketCode, subject: t.subject,
        status: t.status, from: req.user.username, preview: text.slice(0, 140)
      });
      recordAdminAudit(req, {
        ownerId: t.ownerId, targetUserId: t.ownerId, category: "SYSTEM", action: "admin_ticket_reply", level: "info",
        ip: extractClientIp(req), before: { status: prevStatus }, after: { status: t.status, msgId: msgObj.msgId, deliveryChannels },
        message: "Replied to ticket " + t.ticketCode + " (@" + t.username + ")"
      });
      emitAdminEvent("ticket_update", { ticketId: String(t._id), status: t.status });

      res.json({
        ok: true,
        status: t.status,
        msgId: msgObj.msgId,
        delivery: { hub: true, telegram: tgOk, email: emOk },
        message: "Reply saved to conversation (Hub: OK" + (b.sendTelegram ? (", TG: " + (tgOk ? "OK" : "Skipped")) : "") + (b.sendEmail ? (", Email: " + (emOk ? "OK" : "Skipped")) : "") + ")"
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/tickets/:ticketId/status", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const status = cleanStr((req.body && req.body.status) || "", 24);
      if (!["open", "in_progress", "replied", "resolved", "closed"].includes(status)) return res.status(400).json({ ok: false, error: "Invalid ticket status" });
      const t = await SupportTicket.findById(req.params.ticketId).select("-attachments.data");
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      const prevStatus = t.status;
      t.status = status;
      t.lastActivityAt = new Date();
      t.unreadByAdmin = false;
      await t.save();
      recordAdminAudit(req, { ownerId: t.ownerId, targetUserId: t.ownerId, category: "SYSTEM", action: "admin_ticket_status", level: "info", ip: extractClientIp(req), before: { status: prevStatus }, after: { status }, message: "Updated ticket " + t.ticketCode + " status -> " + status });
      emitAdminEvent("ticket_update", { ticketId: String(t._id), status });
      res.json({ ok: true, status, message: "Ticket " + t.ticketCode + " marked " + status + "." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.delete("/api/_sys/v/tickets/:ticketId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.ticketId)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const t = await SupportTicket.findByIdAndDelete(req.params.ticketId).select("ticketCode ownerId username").lean();
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      recordAdminAudit(req, { ownerId: t.ownerId, targetUserId: t.ownerId, category: "SYSTEM", action: "admin_ticket_delete", ip: extractClientIp(req), message: "Deleted ticket " + t.ticketCode });
      emitAdminEvent("ticket_update", { ticketId: req.params.ticketId, deleted: true });
      res.json({ ok: true, deleted: true });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/tips", requireAdminVault, async (_req, res) => {
    try {
      const rows = await SponsorTip.find({}).sort({ createdAt: -1 }).limit(120).lean();
      res.json({ ok: true, tips: rows.map((t) => ({ id: String(t._id), tipCode: t.tipCode, channel: t.channel, amount: t.amount, currency: t.currency, utr: t.utr, supporterName: t.supporterName, username: t.username, note: t.note, status: t.status, createdAt: t.createdAt })) });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/tips/:tipId/status", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
      const status = cleanStr((req.body && req.body.status) || "", 20);
      if (!["pending", "verified", "rejected"].includes(status)) return res.status(400).json({ ok: false, error: "Invalid status" });
      await SponsorTip.updateOne({ _id: req.params.tipId }, { $set: { status } });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_tip_status", level: "info", ip: extractClientIp(req), after: { tipId: req.params.tipId, status }, message: "Sponsor tip " + req.params.tipId + " -> " + status });
      res.json({ ok: true, status });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.delete("/api/_sys/v/tips/:tipId", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
      await SponsorTip.deleteOne({ _id: req.params.tipId });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_tip_delete", ip: extractClientIp(req), message: "Deleted sponsor tip " + req.params.tipId });
      res.json({ ok: true, deleted: true });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 15. MODULE 8: GLOBAL AUDIT LOGS, ERROR TRACKER & ALERTS (Paginated, Filtered, Stack-Redacted)
  app.get("/api/_sys/v/logs", requireAdminVault, async (req, res) => {
    try {
      const kind = cleanStr(req.query.kind || "audit", 20);
      const q = cleanStr(req.query.q || "", 80);
      const cat = cleanStr(req.query.category || "", 24);
      const { page, limit, skip } = parsePagination(req, 40, 120);
      const escRe = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;

      if (kind === "errors") {
        const filter = escRe ? { $or: [{ code: escRe }, { message: escRe }, { ip: escRe }, { path: escRe }] } : {};
        const [total, rows] = await Promise.all([
          ErrorLog.countDocuments(filter),
          ErrorLog.find(filter).select("-stack").sort({ timestamp: -1 }).skip(skip).limit(limit).lean()
        ]);
        return res.json({
          ok: true,
          pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
          items: rows.map((e) => ({ id: String(e._id), source: e.source, statusCode: e.statusCode, code: e.code, message: e.message, path: e.path, method: e.method, ip: e.ip, resolved: Boolean(e.resolved), timestamp: e.timestamp }))
        });
      }
      if (kind === "alerts") {
        const filter = escRe ? { $or: [{ code: escRe }, { title: escRe }, { message: escRe }, { nodeId: escRe }] } : {};
        const [total, rows] = await Promise.all([
          Alert.countDocuments(filter),
          Alert.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean()
        ]);
        const oIds = Array.from(new Set(rows.map((a) => String(a.ownerId))));
        const us = await User.find({ _id: { $in: oIds } }).select("username").lean();
        const uMap = new Map(us.map((u) => [String(u._id), u.username]));
        return res.json({
          ok: true,
          pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
          items: rows.map((a) => ({ id: String(a._id), ownerId: String(a.ownerId), ownerUsername: uMap.get(String(a.ownerId)) || "unknown", nodeId: a.nodeId, code: a.code, title: a.title || a.code, severity: a.severity, status: a.status || "open", message: a.message, resolved: a.status === "resolved", createdAt: a.createdAt }))
        });
      }
      const filter = {};
      if (cat && cat !== "ALL") filter.category = cat;
      if (escRe) filter.$or = [{ actor: escRe }, { action: escRe }, { message: escRe }, { ip: escRe }, { category: escRe }];
      const [total, rows] = await Promise.all([
        AuditLog.countDocuments(filter),
        AuditLog.find(filter).sort({ timestamp: -1 }).skip(skip).limit(limit).lean()
      ]);
      return res.json({
        ok: true,
        pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
        items: rows.map((a) => ({ id: String(a._id), category: a.category, action: a.action, level: a.level, actor: a.actor, ip: a.ip, nodeId: a.nodeId, message: a.message, meta: a.meta || null, timestamp: a.timestamp }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/logs/resolve-errors", requireAdminVault, async (req, res) => {
    try {
      const del = Boolean(req.body && req.body.purge);
      const ip = extractClientIp(req);
      if (del) {
        const r = await ErrorLog.deleteMany({});
        recordAdminAudit(req, { category: "SYSTEM", action: "admin_purge_errors", ip, after: { count: r.deletedCount || 0 }, message: "Purged " + (r.deletedCount || 0) + " error logs" });
        return res.json({ ok: true, count: r.deletedCount || 0, message: "Purged " + (r.deletedCount || 0) + " error logs." });
      }
      const r = await ErrorLog.updateMany({ resolved: false }, { $set: { resolved: true } });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_resolve_errors", level: "info", ip, after: { count: r.modifiedCount || 0 }, message: "Marked " + (r.modifiedCount || 0) + " errors resolved" });
      return res.json({ ok: true, count: r.modifiedCount || 0, message: "Marked " + (r.modifiedCount || 0) + " errors resolved." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 16. MODULE 9: PLATFORM BROADCAST & POLICY
  app.get("/api/_sys/v/platform", requireAdminVault, (_req, res) => {
    res.json({ ok: true, settings: getPlatformSettings() });
  });

  app.post("/api/_sys/v/platform", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const cur = getPlatformSettings();
      const annIn = b.announcement || {};
      const annWindow = parseAnnouncementWindow(annIn, cur.announcement);
      if (annWindow.error) return res.status(400).json({ ok: false, error: annWindow.error });
      const next = Object.assign({}, cur, {
        announcement: {
          active: Boolean(annIn.active),
          level: ["info", "warn", "critical", "success"].includes(annIn.level) ? annIn.level : "info",
          message: cleanStr(annIn.message || "", 320),
          link: sanitizeAnnouncementLink(annIn.link || ""),
          linkText: cleanStr(annIn.linkText || "Learn more", 40),
          dismissible: annIn.dismissible !== false,
          updatedAt: new Date().toISOString(),
          startsAt: annWindow.startsAt,
          expiresAt: annWindow.expiresAt
        },
        maintenanceMode: Boolean(b.maintenanceMode),
        maintenanceMessage: cleanStr(b.maintenanceMessage || cur.maintenanceMessage, 300),
        signupsDisabled: Boolean(b.signupsDisabled),
        requireByoMongoForSnapshots: Boolean(b.requireByoMongoForSnapshots),
        hubSnapshotCapMb: Math.max(0.5, Math.min(16, Number(b.hubSnapshotCapMb || 2))),
        requireEmailVerification: Boolean(b.requireEmailVerification),
        maxNodesPerUser: Math.max(1, Math.min(500, Number(b.maxNodesPerUser || cur.maxNodesPerUser || 20))),
        maxTokensPerUser: Math.max(1, Math.min(1000, Number(b.maxTokensPerUser || cur.maxTokensPerUser || 60)))
      });
      await savePlatformSettings(next, req.user.username);
      recordAdminAudit(req, {
        category: "CONFIG", action: "admin_update_platform", ip: extractClientIp(req),
        before: { maintenanceMode: cur.maintenanceMode, signupsDisabled: cur.signupsDisabled, requireByo: cur.requireByoMongoForSnapshots },
        after: { maintenanceMode: next.maintenanceMode, signupsDisabled: next.signupsDisabled, requireByo: next.requireByoMongoForSnapshots, maxNodesPerUser: next.maxNodesPerUser, maxTokensPerUser: next.maxTokensPerUser },
        message: "Updated global platform settings (maint=" + next.maintenanceMode + ", signupsOff=" + next.signupsDisabled + ")"
      });
      emitAdminEvent("platform_update", { maintenanceMode: next.maintenanceMode });
      res.json({ ok: true, settings: next, message: "Platform settings saved & applied live!" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });


  // 16B. PHASE 2A: FEATURE FLAGS (view/control over existing settings fields)
  app.get("/api/_sys/v/flags", requireAdminVault, (_req, res) => {
    res.json({ ok: true, flags: listFlags(getPlatformSettings()) });
  });

  app.post("/api/_sys/v/flags/:key", requireAdminVault, async (req, res) => {
    try {
      const def = findFlagDef(req.params.key);
      if (!def) return res.status(404).json({ ok: false, error: "Unknown feature flag: " + String(req.params.key).slice(0, 64) });
      const value = req.body ? req.body.value : undefined;
      if (typeof value !== "boolean") return res.status(400).json({ ok: false, error: "value must be a boolean" });
      const cur = getPlatformSettings();
      const before = getFlagValue(cur, def);
      const next = applyFlagValue(cur, def.key, value);
      next.flagMeta = Object.assign({}, cur.flagMeta || {}, {
        [def.key]: { changedBy: req.user.username, changedAt: new Date().toISOString() }
      });
      await savePlatformSettings(next, req.user.username);
      recordAdminAudit(req, {
        category: "CONFIG", action: "admin_flag_toggle", ip: extractClientIp(req),
        before: { flag: def.key, value: before }, after: { flag: def.key, value },
        message: "Feature flag " + def.key + ": " + before + " -> " + value
      });
      emitAdminEvent("flag_update", { key: def.key, value });
      res.json({ ok: true, flags: listFlags(next), message: "Flag " + def.key + " -> " + value });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 16C. PHASE 2A: PER-USER QUOTA EDITOR (enforcement lives in server.js
  // creation routes; existing over-limit resources are never touched).
  async function quotaPayload(userDoc) {
    const [nodes, tokens] = await Promise.all([
      Node.countDocuments({ ownerId: userDoc._id, revoked: false, isEphemeralSlot: { $ne: true } }),
      ApiToken.countDocuments({ ownerId: userDoc._id, revoked: false })
    ]);
    const q = effectiveQuotas(userDoc, getPlatformSettings());
    return {
      userId: String(userDoc._id), username: userDoc.username,
      overrides: q.overrides, globalDefaults: q.globalDefaults, effective: q.effective,
      usage: { nodes, tokens },
      rateLimitSemantics: "rateLimitPerMin override is a per-token ceiling: existing tokens above it are clamped on save, new tokens are capped at creation. Clearing it does not restore prior per-token rates."
    };
  }

  app.get("/api/_sys/v/users/:userId/quotas", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const target = await User.findById(req.params.userId).select("username quotas").lean();
      if (!target) return res.status(404).json({ ok: false, error: "User not found" });
      res.json(Object.assign({ ok: true }, await quotaPayload(target)));
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/users/:userId/quotas", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.userId)) return res.status(400).json({ ok: false, error: "Invalid user ID" });
      const v = validateQuotaInput(req.body || {});
      if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
      const target = await User.findById(req.params.userId);
      if (!target) return res.status(404).json({ ok: false, error: "User not found" });
      const before = effectiveQuotas(target, getPlatformSettings()).overrides;
      const nextQuotas = Object.assign({}, (target.quotas && typeof target.quotas === "object") ? target.quotas : {});
      for (const [k, val] of Object.entries(v.patch)) {
        if (val === null) delete nextQuotas[k];
        else nextQuotas[k] = val;
      }
      target.quotas = nextQuotas;
      target.markModified("quotas");
      await target.save();
      // Rate ceiling: clamp existing tokens above the new ceiling. Relay reads
      // ApiToken.rateLimitPerMin per auth (cached principal), so invalidate.
      let clampedTokens = 0;
      if (typeof v.patch.rateLimitPerMin === "number") {
        const r = await ApiToken.updateMany(
          { ownerId: target._id, revoked: false, rateLimitPerMin: { $gt: v.patch.rateLimitPerMin } },
          { $set: { rateLimitPerMin: v.patch.rateLimitPerMin } }
        );
        clampedTokens = r.modifiedCount || 0;
        if (clampedTokens) invalidateAuthCache();
      }
      const after = effectiveQuotas(target, getPlatformSettings()).overrides;
      recordAdminAudit(req, {
        ownerId: target._id, targetUserId: target._id, category: "CONFIG", action: "admin_set_user_quotas",
        ip: extractClientIp(req), before, after: Object.assign({}, after, { clampedTokens }),
        message: "Updated quotas for @" + target.username + ": " + JSON.stringify(after) + (clampedTokens ? " (clamped " + clampedTokens + " token rate(s))" : "")
      });
      emitAdminEvent("quota_update", { userId: String(target._id) });
      res.json(Object.assign({ ok: true, clampedTokens, message: "Quotas saved for @" + target.username }, await quotaPayload(target)));
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 16D. PHASE 2A: AUDIT SEARCH + CSV EXPORT (existing /logs route unchanged)
  app.get("/api/_sys/v/audit", requireAdminVault, async (req, res) => {
    try {
      const built = buildAuditFilter(req.query || {});
      if (!built.ok) return res.status(400).json({ ok: false, error: built.error });
      const [total, rows] = await Promise.all([
        AuditLog.countDocuments(built.filter),
        AuditLog.find(built.filter).sort({ timestamp: -1 }).skip(built.skip).limit(built.limit).lean()
      ]);
      res.json({
        ok: true,
        pagination: { page: built.page, limit: built.limit, total, pages: Math.max(1, Math.ceil(total / built.limit)) },
        items: rows.map((a) => ({
          id: String(a._id), ownerId: a.ownerId ? String(a.ownerId) : null, nodeId: a.nodeId || null,
          category: a.category, action: a.action, level: a.level, actor: a.actor, ip: a.ip,
          correlationId: a.correlationId || "", message: a.message, meta: a.meta || null, timestamp: a.timestamp
        }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/audit/export.csv", requireAdminVault, async (req, res) => {
    try {
      const built = buildAuditFilter(req.query || {});
      if (!built.ok) return res.status(400).json({ ok: false, error: built.error });
      const rows = await AuditLog.find(built.filter)
        .select("timestamp category action level actor ip nodeId ownerId correlationId message")
        .sort({ timestamp: -1 }).limit(5000).lean();
      recordAdminAudit(req, {
        category: "SYSTEM", action: "admin_audit_export", level: "info", ip: extractClientIp(req),
        after: { rows: rows.length, actor: cleanStr(req.query.actor || "", 80), action: cleanStr(req.query.action || "", 80), category: cleanStr(req.query.category || "", 24), from: cleanStr(req.query.from || "", 40), to: cleanStr(req.query.to || "", 40), q: cleanStr(req.query.q || "", 80) },
        message: "Exported " + rows.length + " audit log row(s) as CSV"
      });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="redrelay-audit-' + Date.now() + '.csv"');
      res.send(buildAuditCsv(rows));
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 16E. PHASE 2A: LIVE BRIDGE BOARD (in-memory only, no DB queries)
  app.get("/api/_sys/v/bridge-board", requireAdminVault, (_req, res) => {
    const liveBridges = listBridgeStatuses(100);
    res.json({ ok: true, observedAt: new Date().toISOString(), count: liveBridges.length, liveBridges });
  });

  // 17. MODULE 10: VAULT SECURITY, 2FA, DB MAINTENANCE & ATLAS GUARD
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
        productionMfaEnforced: String(process.env.NODE_ENV || "").toLowerCase() === "production",
        require2fa: Boolean(vCfg.require2fa || String(process.env.ADMIN_REQUIRE_2FA || "").toLowerCase() === "true" || String(process.env.NODE_ENV || "").toLowerCase() === "production"),
        rotatedAt: vCfg.rotatedAt || null,
        vaultSessions: sessions.map((s) => ({ id: String(s._id), username: s.username, ip: s.ip, ua: s.userAgent, lastActiveAt: s.lastActiveAt, expiresAt: s.expiresAt, current: String(s._id) === String(req.adminVault._id) })),
        collections
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/vault-config", requireAdminVault, async (req, res) => {
    try {
      const action = cleanStr((req.body && req.body.action) || "", 40);
      const ip = extractClientIp(req);

      if (action === "toggle_2fa") {
        if (String(process.env.NODE_ENV || "").toLowerCase() === "production" && !req.body.require2fa) {
          return res.status(400).json({ ok: false, error: "Mandatory 2FA cannot be disabled in production mode." });
        }
        const vCfg = await getVaultConfig();
        const next = Object.assign({}, vCfg, { require2fa: Boolean(req.body.require2fa) });
        await PlatformSetting.findOneAndUpdate({ key: "admin_vault_config" }, { $set: { value: next, updatedBy: req.user.username } }, { upsert: true });
        recordAdminAudit(req, { category: "CONFIG", action: "admin_toggle_vault_2fa", ip, before: { require2fa: Boolean(vCfg.require2fa) }, after: { require2fa: next.require2fa }, message: "Vault 2FA -> " + next.require2fa });
        return res.json({ ok: true, require2fa: next.require2fa, message: "Mandatory 2FA OTP " + (next.require2fa ? "ENABLED" : "DISABLED") });
      }
      if (action === "rotate_passphrase") {
        if (String(process.env.ADMIN_VAULT_SECRET || "").trim()) {
          return res.status(400).json({ ok: false, error: "Vault passphrase is locked via ADMIN_VAULT_SECRET env variable." });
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
        recordAdminAudit(req, { category: "PASSWORD", action: "admin_vault_passphrase_rotated", ip, message: "Rotated Master Admin Vault Passphrase & revoked other Vault sessions" });
        return res.json({ ok: true, message: "Vault Passphrase rotated & other vault sessions invalidated!" });
      }
      if (action === "test_bridges") {
        const payload = { code: "ADMIN_BRIDGE_TEST", severity: "info", title: "RedRelay Admin Vault Bridge Ping", actor: req.user.username, message: "Test notification triggered from Super Admin Command Center.", fields: { IP: ip } };
        const [tg, em] = await Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]);
        const tgOk = tg.status === "fulfilled" && tg.value && tg.value.ok;
        const emOk = em.status === "fulfilled" && em.value && em.value.ok;
        return res.json({ ok: true, delivery: { telegram: Boolean(tgOk), email: Boolean(emOk) }, message: "Bridge test -> Telegram: " + (tgOk ? "OK" : "FAIL/OFF") + " | Email: " + (emOk ? "OK" : "FAIL/OFF") });
      }
      if (action === "db_cleanup") {
        const now = new Date();
        const [sDel, pDel, eDel] = await Promise.all([
          Session.deleteMany({ $or: [{ expiresAt: { $lte: now } }, { status: "revoked" }] }),
          PairingSession.deleteMany({ expiresAt: { $lte: now } }),
          ErrorLog.deleteMany({ resolved: true })
        ]);
        const total = (sDel.deletedCount || 0) + (pDel.deletedCount || 0) + (eDel.deletedCount || 0);
        recordAdminAudit(req, { category: "SYSTEM", action: "admin_db_cleanup", level: "info", ip, after: { total }, message: "Cleaned " + total + " stale DB records" });
        return res.json({ ok: true, deleted: total, message: "Cleaned " + total + " stale records (sessions=" + (sDel.deletedCount || 0) + ", pairings=" + (pDel.deletedCount || 0) + ", resolvedErrors=" + (eDel.deletedCount || 0) + ")." });
      }
      return res.status(400).json({ ok: false, error: "Unknown vault config action" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 17. MODULE 10: VIEW-ONLY IMPERSONATION (Phase 2B)
  // Start is vault-gated (elevated session + CSRF nonce via requireAdminVault).
  // While impersonating, server.js's guard blocks every other vault route, so
  // a second start (chaining) is impossible until stop.
  app.post("/api/_sys/v/impersonate", requireAdminVault, async (req, res) => {
    try {
      const userId = cleanStr((req.body && req.body.userId) || "", 40);
      if (!mongoose.Types.ObjectId.isValid(userId)) return res.status(400).json({ ok: false, error: "Valid userId required" });
      const target = await User.findById(userId).lean();
      const verdict = validateImpersonationTarget(req.user, target);
      if (!verdict.ok) return res.status(verdict.status).json({ ok: false, error: verdict.error });
      const ip = extractClientIp(req);
      const created = createImpersonationRecord({ founder: req.user, target, ip });
      storeImpersonation(created);
      setImpersonationCookie(req, res, created.rawToken, Math.floor(IMPERSONATION_TTL_MS / 1000));
      recordAdminAudit(req, {
        ownerId: target._id, targetUserId: target._id, category: "AUTH", action: "admin_impersonation_started", ip,
        after: { targetUsername: target.username, expiresAt: new Date(created.record.expiresAtMs).toISOString(), readOnly: true },
        message: "View-only impersonation started for @" + target.username + " (15m, read-only)"
      });
      emitAdminEvent("impersonation_started", { targetUserId: String(target._id) });
      res.json({
        ok: true,
        target: { id: String(target._id), username: target.username },
        expiresAt: new Date(created.record.expiresAtMs).toISOString(),
        readOnly: true
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // Stop/status accept EITHER the elevated vault session OR a valid
  // impersonation cookie bound to the founder's base session (so the founder
  // can always exit even if the vault session expired mid-impersonation).
  // Anything else gets the stealth 404. The impersonation path still requires
  // the CSRF header; the cookie itself is SameSite=Strict.
  async function resolveImpersonationCaller(req) {
    const base = await resolveSessionUser(req).catch(() => null);
    if (!base || !base.user) return null;
    const imp = await resolveImpersonation(req, base.user).catch(() => null);
    if (imp && imp.record) return { founder: base.user, record: imp.record, via: "impersonation" };
    return null;
  }

  app.get("/api/_sys/v/impersonate/status", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    const caller = await resolveImpersonationCaller(req);
    if (caller) return res.json({ ok: true, impersonation: impersonationStatusPayload(caller.record) });
    // No active impersonation: only reveal that to an elevated vault session.
    const elevated = await resolveElevatedVault(req, resolveSessionUser).catch(() => null);
    if (!elevated) return stealthNotFound(res);
    return res.json({ ok: true, impersonation: { active: false } });
  });

  app.post("/api/_sys/v/impersonate/stop", async (req, res) => {
    res.setHeader("Cache-Control", "no-store, private");
    try {
      const caller = await resolveImpersonationCaller(req);
      if (caller) {
        if (req.headers["x-requested-with"] !== "RedRelayUI") return stealthNotFound(res);
        const raw = parseCookies(req)[IMPERSONATION_COOKIE_NAME];
        removeImpersonation(raw);
        setImpersonationCookie(req, res, "", 0);
        req.user = caller.founder;
        recordAdminAudit(req, {
          ownerId: caller.record.targetUserId, targetUserId: caller.record.targetUserId, category: "AUTH",
          action: "admin_impersonation_stopped", level: "info", ip: extractClientIp(req),
          after: { targetUsername: caller.record.targetUsername, via: "impersonation_cookie" },
          message: "View-only impersonation stopped for @" + caller.record.targetUsername
        });
        emitAdminEvent("impersonation_stopped", { targetUserId: caller.record.targetUserId });
        return res.json({ ok: true, stopped: true, impersonation: { active: false } });
      }
      // Fall back to full vault gating (elevated session + nonce + rate limit).
      return requireAdminVault(req, res, async () => {
        const raw = parseCookies(req)[IMPERSONATION_COOKIE_NAME];
        const removed = raw ? removeImpersonation(raw) : null;
        // Also revoke any record belonging to this founder (cookie may be gone).
        for (const [k, v] of impersonationRecords.entries()) {
          if (v.founderId === String(req.user._id)) impersonationRecords.delete(k);
        }
        setImpersonationCookie(req, res, "", 0);
        if (removed) {
          recordAdminAudit(req, {
            ownerId: removed.targetUserId, targetUserId: removed.targetUserId, category: "AUTH",
            action: "admin_impersonation_stopped", level: "info", ip: extractClientIp(req),
            after: { targetUsername: removed.targetUsername, via: "vault" },
            message: "View-only impersonation stopped for @" + removed.targetUsername
          });
          emitAdminEvent("impersonation_stopped", { targetUserId: removed.targetUserId });
        }
        return res.json({ ok: true, stopped: Boolean(removed), impersonation: { active: false } });
      });
    } catch (err) { return res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  // 18. MODULE 11: BACKUP / RESTORE CENTER (Phase 2B)
  // Metadata only -- decrypted snapshot records are NEVER exported through
  // the vault. Generation choice is real (restoreSnapshotToTarget accepts
  // opts.generationId) but retention keeps data only for the latest verified
  // generation per node, so older generations report dataRetained=false and
  // restoring one is refused honestly instead of faking success.
  async function resolveVaultSnapshotModels(ownerId) {
    const resolver = getSnapshotStorageResolver();
    if (ownerId && resolver) {
      const storage = await resolver(ownerId, { writeOp: false });
      return { SnapModel: storage.SnapModel, ManifestModel: storage.ManifestModel, isByo: Boolean(storage.isByo) };
    }
    return { SnapModel: NodeSnapshot, ManifestModel: NodeSnapshotManifest, isByo: false };
  }

  app.get("/api/_sys/v/snapshots", requireAdminVault, async (req, res) => {
    try {
      const ownerId = cleanStr(req.query.ownerId || "", 40);
      const logicalNodeId = cleanStr(req.query.logicalNodeId || "", 80);
      if (ownerId && !mongoose.Types.ObjectId.isValid(ownerId)) return res.status(400).json({ ok: false, error: "Invalid ownerId" });
      const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
      const limit = Math.max(1, Math.min(50, parseInt(String(req.query.limit || "25"), 10) || 25));
      const { SnapModel, ManifestModel, isByo } = await resolveVaultSnapshotModels(ownerId || null);
      const filter = {};
      if (ownerId) filter.ownerId = ownerId;
      if (logicalNodeId) filter.logicalNodeId = logicalNodeId;
      const [total, manifests] = await Promise.all([
        ManifestModel.countDocuments(filter),
        ManifestModel.find(filter).sort({ startedAt: -1 }).skip((page - 1) * limit).limit(limit).lean()
      ]);
      const genIds = manifests.map((m) => m.generationId).filter(Boolean);
      const aggRows = genIds.length ? await SnapModel.aggregate([
        { $match: { generationId: { $in: genIds } } },
        { $group: { _id: "$generationId", keyCount: { $sum: "$keyCount" }, byteSize: { $sum: "$byteSize" }, dbCount: { $sum: 1 }, dbIndexes: { $addToSet: "$dbIndex" } } }
      ]).catch(() => []) : [];
      const aggByGen = new Map(aggRows.map((r) => [r._id, r]));
      const ownerIds = [...new Set(manifests.map((m) => String(m.ownerId)))];
      const owners = ownerIds.length ? await User.find({ _id: { $in: ownerIds } }).select("username").lean().catch(() => []) : [];
      const nameById = new Map(owners.map((u) => [String(u._id), u.username]));
      const nodeIds = [...new Set(manifests.map((m) => m.logicalNodeId))];
      const nodeDocs = nodeIds.length ? await Node.find({ nodeId: { $in: nodeIds } }).select("nodeId failover.lastCompleteGenerationId").lean().catch(() => []) : [];
      const lastGenByNode = new Map(nodeDocs.map((n) => [n.nodeId, n.failover && n.failover.lastCompleteGenerationId]));
      res.json({
        ok: true,
        page, limit, total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        storageScope: ownerId ? (isByo ? "owner_byo_mongo" : "hub") : "hub",
        storageNote: ownerId ? null : "Hub-stored generations only; pass ownerId to include an owner's BYO-Mongo generations.",
        snapshots: manifests.map((m) => shapeSnapshotGeneration(m, aggByGen.get(m.generationId), nameById.get(String(m.ownerId)), lastGenByNode.get(m.logicalNodeId)))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.get("/api/_sys/v/snapshots/export", requireAdminVault, async (req, res) => {
    try {
      const ownerId = cleanStr(req.query.ownerId || "", 40);
      const logicalNodeId = cleanStr(req.query.logicalNodeId || "", 80);
      const generationId = cleanStr(req.query.generationId || "", 80);
      if (!logicalNodeId || !generationId) return res.status(400).json({ ok: false, error: "logicalNodeId and generationId required" });
      if (ownerId && !mongoose.Types.ObjectId.isValid(ownerId)) return res.status(400).json({ ok: false, error: "Invalid ownerId" });
      const nodeDoc = await Node.findOne({ nodeId: logicalNodeId }).select("ownerId failover.lastCompleteGenerationId").lean();
      const effectiveOwnerId = ownerId || (nodeDoc ? String(nodeDoc.ownerId) : null);
      if (!effectiveOwnerId) return res.status(404).json({ ok: false, error: "Node not found" });
      const { SnapModel, ManifestModel } = await resolveVaultSnapshotModels(effectiveOwnerId);
      const manifest = await ManifestModel.findOne({ generationId, logicalNodeId, ownerId: effectiveOwnerId }).lean();
      if (!manifest) return res.status(404).json({ ok: false, error: "Snapshot generation not found" });
      const aggRows = await SnapModel.aggregate([
        { $match: { generationId, logicalNodeId, ownerId: manifest.ownerId } },
        { $group: { _id: "$generationId", keyCount: { $sum: "$keyCount" }, byteSize: { $sum: "$byteSize" }, dbCount: { $sum: 1 }, dbIndexes: { $addToSet: "$dbIndex" } } }
      ]).catch(() => []);
      const owner = await User.findById(effectiveOwnerId).select("username").lean().catch(() => null);
      const shaped = shapeSnapshotGeneration(manifest, aggRows[0], owner && owner.username, nodeDoc && nodeDoc.failover && nodeDoc.failover.lastCompleteGenerationId);
      recordAdminAudit(req, {
        ownerId: effectiveOwnerId, targetUserId: effectiveOwnerId, nodeId: logicalNodeId, category: "BACKUP",
        action: "admin_snapshot_metadata_exported", level: "info", ip: extractClientIp(req),
        after: { generationId }, message: "Exported snapshot metadata (no data) for " + logicalNodeId + " gen " + generationId
      });
      res.setHeader("Content-Disposition", "attachment; filename=\"snapshot-metadata-" + generationId + ".json\"");
      res.json({ ok: true, exportedAt: new Date().toISOString(), metadataOnly: true, snapshot: shaped });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/snapshots/capture", requireAdminVault, async (req, res) => {
    try {
      const logicalNodeId = cleanStr((req.body && req.body.logicalNodeId) || "", 80);
      if (!logicalNodeId) return res.status(400).json({ ok: false, error: "logicalNodeId required" });
      const nodeDoc = await Node.findOne({ nodeId: logicalNodeId, revoked: false }).select("nodeId nodeName ownerId").lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const failover = getFailover();
      if (!failover || typeof failover.captureNodeSnapshot !== "function") return res.status(503).json({ ok: false, error: "Snapshot engine unavailable" });
      const ip = extractClientIp(req);
      const out = await failover.captureNodeSnapshot(logicalNodeId, nodeDoc.ownerId, { actor: req.user.username, ip });
      if (out && out.skipped) return res.status(409).json({ ok: false, error: "Snapshot already running for this node.", result: out });
      recordAdminAudit(req, {
        ownerId: nodeDoc.ownerId, targetUserId: nodeDoc.ownerId, nodeId: logicalNodeId, category: "BACKUP",
        action: "admin_snapshot_captured", level: out && out.complete ? "info" : "warn", ip,
        after: { generationId: out && out.generationId, state: out && out.state, totalKeys: out && out.totalKeys, complete: Boolean(out && out.complete) },
        message: "Vault snapshot capture on " + (nodeDoc.nodeName || logicalNodeId) + ": " + (out && out.state) + " (" + (out && out.totalKeys) + " keys)"
      });
      emitAdminEvent("snapshot_captured", { logicalNodeId, generationId: out && out.generationId });
      res.json({ ok: true, result: out });
    } catch (err) {
      recordAdminAudit(req, { category: "BACKUP", action: "admin_snapshot_capture_failed", ip: extractClientIp(req), success: false, errorCategory: err.code || null, message: "Vault snapshot capture failed: " + err.message });
      res.status(err.statusCode || 502).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  app.post("/api/_sys/v/snapshots/restore", requireAdminVault, async (req, res) => {
    const ip = extractClientIp(req);
    try {
      const v = validateRestoreRequest(req.body);
      if (!v.ok) return res.status(v.status).json({ ok: false, error: v.error });
      const nodeDoc = await Node.findOne({ nodeId: v.logicalNodeId, revoked: false }).select("nodeId nodeName ownerId failover.lastCompleteGenerationId").lean();
      if (!nodeDoc) return res.status(404).json({ ok: false, error: "Node not found" });
      const ownerId = nodeDoc.ownerId;
      const targetNodeId = v.targetNodeId || v.logicalNodeId;
      const targetDoc = targetNodeId === v.logicalNodeId
        ? nodeDoc
        : await Node.findOne({ nodeId: targetNodeId, revoked: false }).select("nodeId nodeName ownerId").lean();
      if (!targetDoc) return res.status(404).json({ ok: false, error: "Target node not found" });
      if (String(targetDoc.ownerId) !== String(ownerId)) return res.status(403).json({ ok: false, error: "Target node belongs to a different owner; cross-owner restore is refused." });
      const effTargetId = resolveEffectiveNodeId(targetNodeId, ownerId) || targetNodeId;
      const liveTarget = activeNodes.get(effTargetId);
      if (!liveTarget || !liveTarget.ws || liveTarget.ws.readyState !== 1) {
        return res.status(503).json({ ok: false, error: "Target node is offline; restore needs a live target." });
      }
      const generationId = v.generationId || (nodeDoc.failover && nodeDoc.failover.lastCompleteGenerationId) || null;
      if (!generationId) return res.status(409).json({ ok: false, error: "No complete snapshot generation exists for this node yet." });
      // Honest retention check: older manifests survive after their data is
      // pruned; refuse instead of letting restore report missing_snapshot.
      const { SnapModel } = await resolveVaultSnapshotModels(String(ownerId));
      const retainedDbs = await SnapModel.countDocuments({ logicalNodeId: v.logicalNodeId, ownerId, generationId }).catch(() => 0);
      if (!retainedDbs) {
        return res.status(409).json({ ok: false, error: "Generation " + generationId + " data is no longer retained (only the latest verified generation is kept per node).", generationId });
      }
      const failover = getFailover();
      if (!failover || typeof failover.restoreSnapshotToTarget !== "function") return res.status(503).json({ ok: false, error: "Snapshot engine unavailable" });

      // Pre-restore safety capture of the TARGET's current state. Same-node
      // rollback is the exception: capturing would replace (and prune) the
      // very generation being restored, so it requires explicit force.
      let safetyCapture = null;
      if (targetNodeId === v.logicalNodeId) {
        safetyCapture = { skipped: true, reason: "same_node_capture_would_replace_restore_generation" };
        if (!v.force) {
          return res.status(409).json({
            ok: false,
            error: "Same-node restore has no safety snapshot: capturing current state would overwrite the generation being restored (only one generation's data is retained). Re-send with force:true to acknowledge.",
            safetyCapture
          });
        }
      } else {
        try {
          const cap = await failover.captureNodeSnapshot(targetNodeId, ownerId, { actor: req.user.username, ip });
          safetyCapture = cap && cap.skipped
            ? { ok: false, skipped: true, reason: cap.reason || "snapshot_already_running" }
            : { ok: Boolean(cap && cap.complete), generationId: cap && cap.generationId, state: cap && cap.state, totalKeys: cap && cap.totalKeys };
        } catch (capErr) {
          safetyCapture = { ok: false, error: capErr.message };
        }
        if (!safetyCapture.ok && !v.force) {
          return res.status(409).json({
            ok: false,
            error: "Pre-restore safety capture of the target did not complete; re-send with force:true to restore without a safety snapshot.",
            safetyCapture
          });
        }
      }

      recordAdminAudit(req, {
        ownerId, targetUserId: ownerId, nodeId: v.logicalNodeId, category: "BACKUP",
        action: "admin_snapshot_restore_started", ip,
        after: { generationId, targetNodeId, cleanTargetDb: v.cleanTargetDb, force: v.force, allowConcurrent: v.allowConcurrent, safetyCapture },
        message: "Vault restore started: " + v.logicalNodeId + " gen " + generationId + " -> " + targetNodeId
      });
      const out = await failover.restoreSnapshotToTarget(v.logicalNodeId, effTargetId, ownerId, {
        strict: true,
        generationId,
        cleanTargetDb: v.cleanTargetDb,
        allowConcurrentSnapshot: v.allowConcurrent
      });
      if (!out || out.snapshotState === "missing_snapshot" || !out.snapshotCount) {
        recordAdminAudit(req, { ownerId, targetUserId: ownerId, nodeId: v.logicalNodeId, category: "BACKUP", action: "admin_snapshot_restore_failed", ip, success: false, message: "Vault restore found no snapshot data for gen " + generationId });
        return res.status(409).json({ ok: false, error: "Snapshot data missing for generation " + generationId + ".", safetyCapture, result: out });
      }
      recordAdminAudit(req, {
        ownerId, targetUserId: ownerId, nodeId: v.logicalNodeId, category: "BACKUP",
        action: "admin_snapshot_restored", level: "warn", ip,
        after: { generationId: out.generationId, targetNodeId, keysRestored: out.keysRestored, failedKeys: out.failedKeys, dbsRestored: out.dbsRestored, safetyCapture },
        message: "Vault restore complete: " + out.keysRestored + " keys into " + targetNodeId + " (failed=" + out.failedKeys + ")"
      });
      emitAdminEvent("snapshot_restored", { logicalNodeId: v.logicalNodeId, targetNodeId, generationId: out.generationId });
      res.json({ ok: true, safetyCapture, result: out });
    } catch (err) {
      recordAdminAudit(req, { category: "BACKUP", action: "admin_snapshot_restore_failed", ip, success: false, errorCategory: err.code || err.snapshotState || null, message: "Vault restore failed: " + err.message });
      res.status(err.statusCode || 502).json({ ok: false, error: err.message, code: err.code || null, snapshotState: err.snapshotState || null });
    }
  });

  app.get("/api/_sys/v/guard/status", requireAdminVault, (_req, res) => {
    res.json({ ok: true, guard: getPlatformGuardStatus() });
  });
  app.post("/api/_sys/v/guard/run", requireAdminVault, async (req, res) => {
    try {
      const out = await runAtlasStorageGuard({ force: true, aggressive: Boolean(req.body && req.body.aggressive), actor: req.user.username });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_atlas_guard_run", level: "info", ip: extractClientIp(req), after: { cleaned: out.totalCleaned || 0 }, message: "Atlas Auto-Guard cleaned " + (out.totalCleaned || 0) + " records" });
      res.json({ ok: true, result: out, message: "Atlas Auto-Guard cleaned " + (out.totalCleaned || 0) + " stale record(s). Usage: " + (out.after ? out.after.pct + "%" : "N/A") });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });
  // 19. MODULE 12: MOBILE APPS REMOTE CONTROL & DDOS SHIELD
  app.get("/api/_sys/v/mobile-apps", requireAdminVault, async (req, res) => {
    try {
      const qStr = cleanStr(req.query.q || "", 80);
      const filter = cleanStr(req.query.filter || "all", 24);
      const query = {};
      if (filter === "online") query.wsConnected = true;
      else if (filter === "locked") query.locked = true;
      else if (filter === "banned") query.banned = true;
      if (qStr) {
        const re = new RegExp(qStr.replace(/[.*+?^$()|[\]\\]/g, "\\$&"), "i");
        query.$or = [{ username: re }, { deviceModel: re }, { deviceId: re }, { lastIp: re }, { appVersion: re }];
      }
      const onlineKeys = listOnlineAppDeviceKeys();
      const rows = await MobileAppDevice.find(query).sort({ wsConnected: -1, lastSeenAt: -1 }).limit(200).lean();
      res.json({
        ok: true,
        observedAt: new Date().toISOString(),
        wsStats: getAppWsStats(),
        globalPolicy: getMobileGlobalPolicy(),
        ddosShield: getDdosShieldStatus(),
        apps: rows.map((d) => ({
          id: String(d._id),
          ownerId: String(d.ownerId),
          username: d.username || "unknown",
          deviceId: d.deviceId,
          deviceModel: d.deviceModel || "Android Device",
          osVersion: d.osVersion || "Android",
          appVersion: d.appVersion || "3.2.7",
          operatingMode: d.operatingMode || "edge_and_controller",
          linkedNodeId: d.linkedNodeId || null,
          edgeRunning: Boolean(d.edgeRunning),
          batteryPct: d.batteryPct,
          lastIp: d.lastIp || "",
          online: onlineKeys.has(String(d.ownerId) + ":" + d.deviceId),
          connectionCount: Number(d.connectionCount || 0),
          lastSeenAt: d.lastSeenAt,
          locked: Boolean(d.locked),
          lockTitle: d.lockTitle || "",
          lockReason: d.lockReason || "",
          lockUntil: d.lockUntil || null,
          banned: Boolean(d.banned),
          banReason: d.banReason || "",
          maintenance: d.maintenance || { enabled: false },
          features: d.features || {}
        }))
      });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/mobile-apps/global-policy", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const cur = getMobileGlobalPolicy();
      const mIn = b.maintenance || {};
      const fIn = b.features || {};
      const next = Object.assign({}, cur, {
        apkUrl: b.apkUrl !== undefined ? cleanStr(b.apkUrl, 300) : cur.apkUrl,
        latestVersion: b.latestVersion !== undefined ? cleanStr(b.latestVersion, 32) : cur.latestVersion,
        minVersion: b.minVersion !== undefined ? cleanStr(b.minVersion, 32) : cur.minVersion,
        forceUpdate: b.forceUpdate !== undefined ? Boolean(b.forceUpdate) : cur.forceUpdate,
        releaseNotes: b.releaseNotes !== undefined ? cleanStr(b.releaseNotes, 300) : cur.releaseNotes,
        globalLock: b.globalLock !== undefined ? Boolean(b.globalLock) : cur.globalLock,
        globalLockTitle: b.globalLockTitle !== undefined ? cleanStr(b.globalLockTitle, 80) : cur.globalLockTitle,
        globalLockReason: b.globalLockReason !== undefined ? cleanStr(b.globalLockReason, 240) : cur.globalLockReason,
        maintenance: {
          enabled: mIn.enabled !== undefined ? Boolean(mIn.enabled) : Boolean(cur.maintenance && cur.maintenance.enabled),
          mode: mIn.mode === "block" ? "block" : "banner",
          title: cleanStr(mIn.title !== undefined ? mIn.title : (cur.maintenance && cur.maintenance.title) || "Scheduled Maintenance", 80),
          message: cleanStr(mIn.message !== undefined ? mIn.message : (cur.maintenance && cur.maintenance.message) || "", 260),
          startsAt: mIn.startsAt !== undefined ? normalizeIsoOrNull(mIn.startsAt) : (cur.maintenance && cur.maintenance.startsAt) || null,
          endsAt: mIn.endsAt !== undefined ? normalizeIsoOrNull(mIn.endsAt) : (cur.maintenance && cur.maintenance.endsAt) || null
        },
        features: {
          disableLocalEdge: fIn.disableLocalEdge !== undefined ? Boolean(fIn.disableLocalEdge) : Boolean(cur.features && cur.features.disableLocalEdge),
          disableRemoteCli: fIn.disableRemoteCli !== undefined ? Boolean(fIn.disableRemoteCli) : Boolean(cur.features && cur.features.disableRemoteCli),
          disableDbSwitch: fIn.disableDbSwitch !== undefined ? Boolean(fIn.disableDbSwitch) : Boolean(cur.features && cur.features.disableDbSwitch),
          readOnlyMode: fIn.readOnlyMode !== undefined ? Boolean(fIn.readOnlyMode) : Boolean(cur.features && cur.features.readOnlyMode)
        }
      });
      const saved = await saveMobileGlobalPolicy(next, req.user.username);
      recordAdminAudit(req, { category: "CONFIG", action: "admin_mobile_global_policy", ip: extractClientIp(req), after: { globalLock: saved.globalLock, forceUpdate: saved.forceUpdate, maint: saved.maintenance.enabled }, message: "Updated global mobile app policy & pushed live over /ws/app" });
      emitAdminEvent("mobile_apps_update", { global: true });
      res.json({ ok: true, globalPolicy: saved, message: "Global mobile app policy saved & pushed live to all connected apps!" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/mobile-apps/broadcast-alert", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const title = cleanStr(b.title || "RedRelay Announcement", 100);
      const message = cleanStr(b.message || "", 500);
      const severity = ["info", "warn", "critical"].includes(String(b.severity || "info")) ? String(b.severity) : "info";
      if (!message) return res.status(400).json({ ok: false, error: "Message is required" });
      const alertObj = { id: "adm_" + randomHex(6), title, message, severity, sentBy: req.user.username, ts: new Date().toISOString() };
      const sent = broadcastToAllAppSockets({ type: "app_alert", alert: alertObj });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_mobile_broadcast_alert", level: "info", ip: extractClientIp(req), after: { sent, severity }, message: "Broadcast mobile alert to " + sent + " live app(s): " + title });
      res.json({ ok: true, sent, message: "Pushed instant alert to " + sent + " online Android app(s)!" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/mobile-apps/:appDocId/action", requireAdminVault, async (req, res) => {
    try {
      if (!mongoose.Types.ObjectId.isValid(req.params.appDocId)) return res.status(400).json({ ok: false, error: "Invalid app device ID" });
      const dev = await MobileAppDevice.findById(req.params.appDocId);
      if (!dev) return res.status(404).json({ ok: false, error: "Registered mobile app not found" });
      const b = req.body || {};
      const action = cleanStr(b.action || "", 40);
      const ip = extractClientIp(req);
      const oid = String(dev.ownerId);

      if (action === "lock" || action === "unlock") {
        dev.locked = action === "lock";
        dev.lockTitle = dev.locked ? cleanStr(b.title || "App Locked by Administrator", 80) : "";
        dev.lockReason = dev.locked ? cleanStr(b.reason || "Temporarily locked by RedRelay admin.", 240) : "";
        dev.lockUntil = dev.locked && b.minutes ? new Date(Date.now() + Math.max(1, Number(b.minutes)) * 60000) : null;
        await dev.save();
        await pushPolicyToDevice(oid, dev.deviceId);
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "DEVICE", action: "admin_app_" + action, ip, message: (dev.locked ? "Locked" : "Unlocked") + " Android app " + dev.deviceModel + " (@" + dev.username + ")" });
        emitAdminEvent("mobile_apps_update", { deviceId: dev.deviceId });
        return res.json({ ok: true, message: (dev.locked ? "Locked " : "Unlocked ") + dev.deviceModel + " live!" });
      }
      if (action === "schedule_maintenance" || action === "clear_maintenance") {
        dev.maintenance = action === "schedule_maintenance"
          ? {
              enabled: true,
              mode: b.mode === "block" ? "block" : "banner",
              title: cleanStr(b.title || "Scheduled Maintenance", 80),
              message: cleanStr(b.message || "Maintenance window scheduled for your device.", 260),
              startsAt: normalizeIsoOrNull(b.startsAt),
              endsAt: normalizeIsoOrNull(b.endsAt)
            }
          : { enabled: false, mode: "banner", title: "", message: "", startsAt: null, endsAt: null };
        dev.markModified("maintenance");
        await dev.save();
        await pushPolicyToDevice(oid, dev.deviceId);
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "DEVICE", action: "admin_app_" + action, ip, message: action + " on " + dev.deviceModel + " (@" + dev.username + ")" });
        emitAdminEvent("mobile_apps_update", { deviceId: dev.deviceId });
        return res.json({ ok: true, message: "Maintenance policy updated & pushed live to " + dev.deviceModel });
      }
      if (action === "force_logout") {
        await Session.deleteMany({ userId: dev.ownerId });
        const pushed = forceLogoutDevice(oid, dev.deviceId, cleanStr(b.reason || "Forced logout by administrator", 160));
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "SESSION", action: "admin_app_force_logout", ip, message: "Forced logout on " + dev.deviceModel + " (@" + dev.username + ")" });
        emitAdminEvent("mobile_apps_update", { deviceId: dev.deviceId });
        return res.json({ ok: true, pushed, message: "Revoked session & pushed force-logout to " + dev.deviceModel });
      }
      if (action === "send_alert") {
        const title = cleanStr(b.title || "Admin Alert", 100);
        const message = cleanStr(b.message || "", 500);
        const severity = ["info", "warn", "critical"].includes(String(b.severity || "info")) ? String(b.severity) : "info";
        if (!message) return res.status(400).json({ ok: false, error: "Alert message required" });
        const al = { id: "adm_" + randomHex(6), title, message, severity, sentBy: req.user.username, ts: new Date().toISOString() };
        const liveSent = sendToDeviceSocket(oid, dev.deviceId, { type: "app_alert", alert: al });
        if (!liveSent) {
          dev.pendingAlerts = (Array.isArray(dev.pendingAlerts) ? dev.pendingAlerts : []).slice(-4).concat([al]);
          dev.markModified("pendingAlerts");
          await dev.save();
        }
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "SYSTEM", action: "admin_app_send_alert", level: "info", ip, message: "Sent mobile alert to " + dev.deviceModel + ": " + title });
        return res.json({ ok: true, liveSent, message: liveSent ? ("Delivered instant alert to " + dev.deviceModel) : ("Device offline — queued alert for next app open") });
      }
      if (["stop_edge", "start_edge", "restart_edge", "clear_cache", "force_reconnect", "sync_now"].includes(action)) {
        const liveSent = sendToDeviceSocket(oid, dev.deviceId, { type: "admin_command", command: action, ts: new Date().toISOString() });
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "DEVICE", action: "admin_app_cmd_" + action, level: "info", ip, message: "Dispatched " + action + " to " + dev.deviceModel });
        return res.json({ ok: true, liveSent, message: liveSent ? ("Command '" + action + "' executed on " + dev.deviceModel) : "Device is currently offline" });
      }
      if (action === "set_features") {
        dev.features = {
          disableLocalEdge: Boolean(b.disableLocalEdge),
          disableRemoteCli: Boolean(b.disableRemoteCli),
          disableDbSwitch: Boolean(b.disableDbSwitch),
          readOnlyMode: Boolean(b.readOnlyMode)
        };
        dev.markModified("features");
        await dev.save();
        await pushPolicyToDevice(oid, dev.deviceId);
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "CONFIG", action: "admin_app_features", ip, after: dev.features, message: "Updated feature kill-switches for " + dev.deviceModel });
        return res.json({ ok: true, message: "Feature kill-switches pushed live to " + dev.deviceModel });
      }
      if (action === "ban_device" || action === "unban_device") {
        dev.banned = action === "ban_device";
        dev.banReason = dev.banned ? cleanStr(b.reason || "Device banned by administrator", 200) : "";
        await dev.save();
        await pushPolicyToDevice(oid, dev.deviceId);
        if (dev.banned) forceLogoutDevice(oid, dev.deviceId, dev.banReason);
        recordAdminAudit(req, { ownerId: dev.ownerId, targetUserId: dev.ownerId, category: "DEVICE", action: "admin_app_" + action, ip, message: (dev.banned ? "Banned" : "Unbanned") + " device " + dev.deviceId });
        emitAdminEvent("mobile_apps_update", { deviceId: dev.deviceId });
        return res.json({ ok: true, message: (dev.banned ? "Banned " : "Unbanned ") + dev.deviceModel });
      }
      if (action === "delete_device") {
        forceLogoutDevice(oid, dev.deviceId, "Device removed by admin");
        await MobileAppDevice.deleteOne({ _id: dev._id });
        emitAdminEvent("mobile_apps_update", { deleted: dev.deviceId });
        return res.json({ ok: true, deleted: true, message: "Removed device record " + dev.deviceModel });
      }
      return res.status(400).json({ ok: false, error: "Unknown mobile app action" });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });

  app.post("/api/_sys/v/ddos-shield", requireAdminVault, (req, res) => {
    const b = req.body || {};
    const action = cleanStr(b.action || "", 32);
    if (action === "toggle_under_attack") {
      const next = setUnderAttackMode(Boolean(b.enabled));
      recordAdminAudit(req, { category: "CONFIG", action: "admin_ddos_under_attack", ip: extractClientIp(req), after: { underAttackMode: next }, message: "DDoS Under-Attack Mode -> " + next });
      return res.json({ ok: true, ddosShield: getDdosShieldStatus(), message: "Under-Attack Mode " + (next ? "ENABLED (4x strict burst defense)" : "DISABLED") });
    }
    if (action === "unban_ip") {
      const ok = unbanTempIp(b.ip || "");
      return res.json({ ok: true, ddosShield: getDdosShieldStatus(), message: ok ? ("Unbanned temp IP " + b.ip) : "IP was not in temp-ban table" });
    }
    if (action === "clear_temp_bans") {
      const cleared = clearAllTempBans();
      return res.json({ ok: true, ddosShield: getDdosShieldStatus(), message: "Cleared " + cleared + " temporary flood ban(s)." });
    }
    return res.status(400).json({ ok: false, error: "Unknown DDoS shield action" });
  });

  attachAdminMeshRelayRoutes(app, "/api/_sys/v", requireAdminVault, relayRegistry, (ev) => {
    emitAdminEvent("mesh_relays_update", ev);
  });

  app.post("/api/_sys/v/digest/send", requireAdminVault, async (req, res) => {
    try {
      const out = await sendDailyAdminDigest({ force: true, actor: req.user.username });
      recordAdminAudit(req, { category: "SYSTEM", action: "admin_digest_sent", level: "info", ip: extractClientIp(req), after: out, message: "Dispatched daily morning digest" });
      res.json({ ok: true, result: out, message: "Daily Morning Digest dispatched (TG=" + out.telegram + " | Email=" + out.email + ")." });
    } catch (err) { res.status(500).json({ ok: false, error: "Internal server error" }); }
  });
}

module.exports = {
  VAULT_COOKIE_NAME,
  isSuperAdminUser,
  isGlobalIpBanned,
  getPlatformSettings,
  loadPlatformSettingsOnStartup,
  revokeVaultCookieForRequest,
  attachAdminVaultRoutes,
  emitAdminEvent,
  computeVaultAssetEtag,
  ifNoneMatchMatches,
  loadVaultAsset,
  FLAG_REGISTRY,
  findFlagDef,
  getFlagValue,
  applyFlagValue,
  listFlags,
  sanitizeFlagMeta,
  isAnnouncementVisible,
  sanitizeAnnouncementLink,
  parseAnnouncementWindow,
  QUOTA_BOUNDS,
  validateQuotaInput,
  effectiveQuotas,
  effectiveQuotaLimit,
  buildAuditFilter,
  auditCsvEscape,
  buildAuditCsv,
  IMPERSONATION_COOKIE_NAME,
  IMPERSONATION_TTL_MS,
  IMPERSONATION_BLOCKED_GET_PATTERNS,
  validateImpersonationTarget,
  createImpersonationRecord,
  isImpersonationRecordActive,
  storeImpersonation,
  lookupImpersonation,
  removeImpersonation,
  sweepImpersonations,
  isMutationAllowedUnderImpersonation,
  isSensitiveGetUnderImpersonation,
  setImpersonationCookie,
  resolveImpersonation,
  impersonationStatusPayload,
  shapeSnapshotGeneration,
  validateRestoreRequest
};


