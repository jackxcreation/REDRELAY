"use strict";

require("dotenv").config();
const http = require("http");
const path = require("path");
const { performance } = require("perf_hooks");
const express = require("express");
const mongoose = require("mongoose");
const { User, Session, Node, ApiToken, PairingSession, Alert } = require("./models");
const {
  sha256, hmacTokenHash, randomHex, safeEqual, hashPassword, verifyPassword,
  assertEncryptionConfig, encryptSecret, decryptSecret, generatePairCode,
  getBaseUrl, parseCookies, extractClientIp
} = require("./utils/crypto");
const { IdempotencyManager } = require("./utils/idempotency");
const { mergeAlertConfig } = require("./alerts");
const {
  activeNodes, listClientConnections, disconnectClientConnection,
  resolveGatewayBearer, revokeTokenSessions, revokeNodeClientSessions,
  invalidateAuthCache, checkTokenRateLimit, checkKeyPrefixScope,
  issueWsTicket, getLatencyStats, gracefulShutdownRelay,
  isGatewayIpBlocked, recordGatewayAuthFail, checkCommandRangeSafety, executeCommandWithConsistency, renderPrometheusMetrics,
  attachWebSockets, sendToNode, disconnectNode, registerOwnerSse
} = require("./relay");

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "";
const COOKIE_NAME = "rr_sid";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HUB_VERSION = "2.3.0";

let isShuttingDown = false;

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "5mb" }));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  const cid = String(req.headers["x-correlation-id"] || ("cid_" + randomHex(6))).slice(0, 64);
  req.correlationId = cid;
  res.setHeader("X-Correlation-Id", cid);
  next();
});

const rateBuckets = new Map();
function hitRateLimit(bucketKey, maxHits, windowMs) {
  const now = Date.now();
  let e = rateBuckets.get(bucketKey);
  if (!e || now > e.resetAt) { e = { count: 1, resetAt: now + windowMs }; rateBuckets.set(bucketKey, e); return false; }
  e.count++; return e.count > maxHits;
}

const idempotencyMgr = new IdempotencyManager(30000);
setInterval(() => {
  idempotencyMgr.cleanup();
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) if (now > v.resetAt) rateBuckets.delete(k);
}, 15000).unref();

function safeError(res, err, fallbackMsg) {
  const code = (err && err.statusCode) || 500;
  if (code >= 500) {
    console.error("[Hub 5xx]", err && err.message ? err.message : err);
    return res.status(code).json({ ok: false, error: fallbackMsg || "Internal server error" });
  }
  return res.status(code).json({ ok: false, error: (err && err.message) || "Request failed" });
}

function setSessionCookie(req, res, rawToken, maxAgeSec) {
  const secure = process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
  const parts = [COOKIE_NAME + "=" + encodeURIComponent(rawToken), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + maxAgeSec];
  if (secure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

async function resolveSessionUser(req) {
  const cookies = parseCookies(req);
  const raw = cookies[COOKIE_NAME];
  if (!raw) return null;
  const sess = await Session.findOne({ tokenHash: sha256(raw), expiresAt: { $gt: new Date() } }).lean();
  if (!sess) return null;
  const user = await User.findById(sess.userId).lean();
  return user ? { user, sessionId: sess._id } : null;
}

async function requireAuth(req, res, next) {
  try {
    const resolved = await resolveSessionUser(req);
    if (!resolved) return res.status(401).json({ ok: false, error: "Session expired. Please login." });
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    req.user = resolved.user; req.sessionId = resolved.sessionId;
    next();
  } catch (err) { safeError(res, err, "Authentication service error"); }
}

function tokenizeCli(rawCmd) {
  const tokens = [], re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m; while ((m = re.exec(rawCmd)) !== null) tokens.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] !== undefined ? m[2] : m[3]);
  return tokens;
}

async function isHashAlreadyTaken(hash, excludeNodeId) {
  if (await ApiToken.findOne({ tokenHash: hash }).lean()) return true;
  const q = { masterPasswordHash: hash };
  if (excludeNodeId) q.nodeId = { $ne: excludeNodeId };
  return Boolean(await Node.findOne(q).lean());
}

// 1. LIVENESS, READINESS & HONEST HEALTH
app.get("/health/live", (req, res) => {
  res.status(200).json({ ok: true, alive: true, shuttingDown: isShuttingDown, service: "redrelay-central-hub", version: HUB_VERSION, uptimeSec: Math.floor(process.uptime()) });
});

app.get("/health/ready", (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const ready = dbReady && !isShuttingDown;
  res.status(ready ? 200 : 503).json({
    ok: ready, ready, status: ready ? "ready" : (isShuttingDown ? "shutting_down" : "degraded_db_unavailable"),
    dependencies: { mongodb: dbReady ? "connected" : "disconnected" },
    onlineNodes: activeNodes.size, deploymentModel: "single-instance-ws-router"
  });
});

app.get("/health", (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const healthy = dbReady && !isShuttingDown;
  res.status(healthy ? 200 : 503).json({
    ok: healthy, status: healthy ? "healthy" : "degraded",
    service: "redrelay-central-hub", version: HUB_VERSION,
    dbConnected: dbReady, onlineNodes: activeNodes.size, uptimeSec: Math.floor(process.uptime())
  });
});


app.get("/metrics", async (req, res) => {
  const metricsTok = String(process.env.METRICS_TOKEN || "").trim();
  const auth = req.headers.authorization || "";
  const tokenOk = metricsTok && auth === ("Bearer " + metricsTok);
  const sessOk = !tokenOk ? Boolean(await resolveSessionUser(req).catch(() => null)) : false;
  if (!tokenOk && !sessOk) return res.status(401).type("text/plain").send("Unauthorized\n");
  res.status(200).type("text/plain; version=0.0.4").send(renderPrometheusMetrics());
});

// 2. AUTH & SESSIONS
app.get("/api/auth/me", async (req, res) => {
  try {
    const r = await resolveSessionUser(req);
    if (!r) return res.json({ ok: true, authenticated: false, user: null });
    res.json({ ok: true, authenticated: true, user: { id: String(r.user._id), username: r.user.username, email: r.user.email } });
  } catch (err) { safeError(res, err); }
});

app.post("/api/auth/signup", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    if (hitRateLimit("signup:" + extractClientIp(req), 10, 15 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many signup attempts." });
    const username = String(req.body.username || "").trim().toLowerCase(), email = String(req.body.email || "").trim().toLowerCase(), password = String(req.body.password || "");
    if (!/^[a-z0-9_-]{3,24}$/.test(username)) return res.status(400).json({ ok: false, error: "Username must be 3-24 chars (a-z, 0-9, _, -)." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: "Valid email required." });
    if (password.length < 8) return res.status(400).json({ ok: false, error: "Password must be at least 8 characters." });
    if (await User.findOne({ $or: [{ username }, { email }] }).lean()) return res.status(409).json({ ok: false, error: "Username or email already registered." });
    const { salt, hash } = hashPassword(password);
    const user = await User.create({ username, email, passwordSalt: salt, passwordHash: hash });
    const rawTok = randomHex(32);
    await Session.create({ tokenHash: sha256(rawTok), userId: user._id, ip: extractClientIp(req), userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 120), expiresAt: new Date(Date.now() + SESSION_TTL_MS) });
    setSessionCookie(req, res, rawTok, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ ok: true, user: { id: String(user._id), username: user.username, email: user.email } });
  } catch (err) { safeError(res, err, "Signup failed"); }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    const ip = extractClientIp(req);
    if (hitRateLimit("login:" + ip, 8, 5 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many login attempts. Wait 5 minutes." });
    const identifier = String(req.body.identifier || "").trim().toLowerCase(), password = String(req.body.password || "");
    const user = await User.findOne({ $or: [{ email: identifier }, { username: identifier }] }).lean();
    if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) return res.status(401).json({ ok: false, error: "Invalid credentials." });
    const rawTok = randomHex(32);
    await Session.create({ tokenHash: sha256(rawTok), userId: user._id, ip, userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 120), expiresAt: new Date(Date.now() + SESSION_TTL_MS) });
    setSessionCookie(req, res, rawTok, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ ok: true, user: { id: String(user._id), username: user.username, email: user.email } });
  } catch (err) { safeError(res, err, "Login failed"); }
});

app.post("/api/auth/logout", async (req, res) => {
  try {
    const c = parseCookies(req);
    if (c[COOKIE_NAME]) await Session.deleteOne({ tokenHash: sha256(c[COOKIE_NAME]) }).catch(() => {});
    setSessionCookie(req, res, "", 0);
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.get("/api/auth/sessions", requireAuth, async (req, res) => {
  try {
    const list = await Session.find({ userId: req.user._id, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).lean();
    res.json({ ok: true, sessions: list.map((s) => ({ id: String(s._id), ip: s.ip || "unknown", ua: s.userAgent || "Browser", createdAt: s.createdAt, current: String(s._id) === String(req.sessionId) })) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/auth/sessions/revoke", requireAuth, async (req, res) => {
  try {
    if (req.body.allOthers) await Session.deleteMany({ userId: req.user._id, _id: { $ne: req.sessionId } });
    else if (req.body.sessionId && String(req.body.sessionId) !== String(req.sessionId)) await Session.deleteOne({ _id: req.body.sessionId, userId: req.user._id });
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  try {
    const curPw = String(req.body.currentPassword || ""), newPw = String(req.body.newPassword || "");
    if (newPw.length < 8) return res.status(400).json({ ok: false, error: "New password must be at least 8 characters." });
    if (!verifyPassword(curPw, req.user.passwordSalt, req.user.passwordHash)) return res.status(401).json({ ok: false, error: "Current password is incorrect." });
    const { salt, hash } = hashPassword(newPw);
    await User.updateOne({ _id: req.user._id }, { $set: { passwordSalt: salt, passwordHash: hash } });
    await Session.deleteMany({ userId: req.user._id, _id: { $ne: req.sessionId } });
    res.json({ ok: true, message: "Account password updated & other sessions logged out!" });
  } catch (err) { safeError(res, err); }
});

// 3. PAIRING & REMOTE UNLINK
app.post("/api/pair/init", async (req, res) => {
  try {
    const ip = extractClientIp(req), deviceId = String(req.body.deviceId || "").trim();
    if (!deviceId || deviceId.length < 8) return res.status(400).json({ ok: false, error: "Valid deviceId required" });
    if (hitRateLimit("pair_ip:" + ip, 12, 10 * 60 * 1000) || hitRateLimit("pair_dev:" + deviceId, 6, 10 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many pairing requests." });
    }
    const deviceName = String(req.body.deviceName || "Android Phone").trim().slice(0, 50);
    const pairingId = "pair_" + randomHex(12), pairCode = generatePairCode(), pollSecret = randomHex(24);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await PairingSession.create({ pairingId, pairCode, pollSecretHash: sha256(pollSecret), deviceId, deviceName, profile: req.body.profile || {}, initialTelemetry: req.body.initialTelemetry || null, status: "pending", expiresAt });
    const base = getBaseUrl(req);
    res.json({ ok: true, pairingId, pairCode, pollSecret, verifyUrl: base + "/pair?code=" + encodeURIComponent(pairCode), expiresAt });
  } catch (err) { safeError(res, err, "Failed to initialize pairing"); }
});

app.get("/api/pair/poll/:pairingId", async (req, res) => {
  try {
    const secret = String(req.query.secret || ""), secretHash = sha256(secret), now = new Date();
    const consumed = await PairingSession.findOneAndUpdate(
      { pairingId: req.params.pairingId, pollSecretHash: secretHash, status: "approved", approvedNodeSecretEnc: { $ne: null }, expiresAt: { $gt: now } },
      { $set: { approvedNodeSecretEnc: null } }, { returnDocument: "before" }
    ).lean();
    if (consumed && consumed.approvedNodeSecretEnc) {
      const plainSecret = decryptSecret(consumed.approvedNodeSecretEnc);
      if (!plainSecret) return res.status(500).json({ ok: false, error: "Secret decryption failed" });
      return res.json({ ok: true, status: "approved", nodeId: consumed.approvedNodeId, nodeName: consumed.approvedNodeName, ownerUsername: consumed.approvedOwnerUsername, nodeSecret: plainSecret, wsUrl: getBaseUrl(req).replace(/^http/i, "ws") + "/_agent/uplink" });
    }
    const sess = await PairingSession.findOne({ pairingId: req.params.pairingId }).lean();
    if (!sess || sess.expiresAt <= now) return res.json({ ok: true, status: "expired" });
    if (!safeEqual(secretHash, sess.pollSecretHash)) return res.status(403).json({ ok: false, error: "Invalid poll secret" });
    return res.json({ ok: true, status: sess.status === "approved" ? "expired" : sess.status });
  } catch (err) { safeError(res, err); }
});

app.get("/api/pair/details/:pairCode", requireAuth, async (req, res) => {
  try {
    const code = String(req.params.pairCode || "").trim().toUpperCase();
    const sess = await PairingSession.findOne({ pairCode: code, expiresAt: { $gt: new Date() } }).lean();
    if (!sess) return res.status(404).json({ ok: false, error: "Pairing code expired or invalid." });
    res.json({ ok: true, pairCode: sess.pairCode, status: sess.status, deviceId: sess.deviceId, deviceName: sess.deviceName, profile: sess.profile, initialTelemetry: sess.initialTelemetry });
  } catch (err) { safeError(res, err); }
});

app.post("/api/pair/approve", requireAuth, async (req, res) => {
  const code = String(req.body.pairCode || "").trim().toUpperCase(), customName = String(req.body.nodeName || "").trim().slice(0, 48), customRedisPass = String(req.body.redisPassword || "").trim();
  let reserved = null;
  try {
    reserved = await PairingSession.findOneAndUpdate({ pairCode: code, status: "pending", expiresAt: { $gt: new Date() } }, { $set: { status: "approving" } }, { returnDocument: "after" });
    if (!reserved) {
      const existing = await PairingSession.findOne({ pairCode: code, expiresAt: { $gt: new Date() } }).lean();
      return res.status(existing ? 409 : 404).json({ ok: false, error: existing ? ("Pairing request is already " + existing.status + ".") : "Pairing request expired or invalid." });
    }

    const nodeName = customName || reserved.deviceName || "Android Node";
    const rawNodeSecret = "rrs_" + randomHex(28), nodeSecretHash = sha256(rawNodeSecret);
    let node = await Node.findOne({ ownerId: req.user._id, deviceId: reserved.deviceId }), generatedMasterPass = null, oldMasterHash = node ? node.masterPasswordHash : null;

    if (customRedisPass) {
      if (customRedisPass.length < 8) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return res.status(400).json({ ok: false, error: "REDIS_PASSWORD must be at least 8 characters." }); }
      if (await isHashAlreadyTaken(hmacTokenHash(customRedisPass), node ? node.nodeId : null)) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return res.status(400).json({ ok: false, error: "Unable to set custom secret; please choose a longer random value." }); }
      generatedMasterPass = customRedisPass;
    }

    if (node) {
      disconnectNode(node.nodeId, 4401, "Device re-paired");
      node.nodeName = nodeName; node.nodeSecretHash = nodeSecretHash; node.revoked = false; node.profile = reserved.profile || node.profile;
      if (reserved.initialTelemetry) node.lastTelemetry = reserved.initialTelemetry;
      if (generatedMasterPass) { node.masterPasswordHash = hmacTokenHash(generatedMasterPass); node.masterPasswordHint = generatedMasterPass.slice(0, 6) + "••••"; }
      else if (!node.masterPasswordHash) { generatedMasterPass = randomHex(20); node.masterPasswordHash = hmacTokenHash(generatedMasterPass); node.masterPasswordHint = generatedMasterPass.slice(0, 6) + "••••"; }
      await node.save();
      if (generatedMasterPass && oldMasterHash && oldMasterHash !== node.masterPasswordHash) revokeTokenSessions(oldMasterHash, "Master password rotated during re-pair");
    } else {
      const mp = generatedMasterPass || randomHex(20); generatedMasterPass = mp;
      node = await Node.create({ nodeId: "nd_" + randomHex(8), ownerId: req.user._id, deviceId: reserved.deviceId, nodeName, nodeSecretHash, masterPasswordHash: hmacTokenHash(mp), masterPasswordHint: mp.slice(0, 6) + "••••", profile: reserved.profile || {}, lastTelemetry: reserved.initialTelemetry || null, status: "offline" });
    }

    reserved.status = "approved"; reserved.approvedNodeId = node.nodeId; reserved.approvedNodeName = node.nodeName;
    reserved.approvedOwnerUsername = req.user.username; reserved.approvedNodeSecretEnc = encryptSecret(rawNodeSecret);
    await reserved.save(); invalidateAuthCache();
    res.json({ ok: true, nodeId: node.nodeId, nodeName: node.nodeName, redisPassword: generatedMasterPass });
  } catch (err) {
    if (reserved && reserved.status === "approving") await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }).catch(() => {});
    safeError(res, err, "Failed to approve device");
  }
});

app.post("/api/pair/defer", requireAuth, async (req, res) => {
  try { await PairingSession.updateOne({ pairCode: String(req.body.pairCode || "").trim().toUpperCase(), status: "pending" }, { $set: { status: "deferred" } }); res.json({ ok: true }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/agent/unlink", async (req, res) => {
  try {
    const nodeId = String(req.headers["x-node-id"] || "").trim(), nodeSecret = String(req.headers["x-node-secret"] || "").trim(), deviceId = String(req.headers["x-device-id"] || "").trim();
    if (!nodeId || !nodeSecret || !deviceId) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const nodeDoc = await Node.findOne({ nodeId }).lean();
    if (!nodeDoc || nodeDoc.deviceId !== deviceId || !safeEqual(sha256(nodeSecret), nodeDoc.nodeSecretHash)) return res.status(401).json({ ok: false, error: "Invalid node credentials" });
    disconnectNode(nodeId, 4401, "Unlinked by device CLI"); revokeNodeClientSessions(nodeId, "Node unlinked");
    await Promise.all([Node.deleteOne({ nodeId }), ApiToken.deleteMany({ nodeId }), Alert.deleteMany({ nodeId })]);
    invalidateAuthCache(); res.json({ ok: true, unlinked: true });
  } catch (err) { safeError(res, err); }
});

// 4. OWNER-ISOLATED NODE, FLEET, LATENCY, CONNECTIONS, ALERTS & BACKUP APIS
async function loadOwnedNode(req, res, next) {
  try {
    const node = await Node.findOne({ nodeId: req.params.nodeId, ownerId: req.user._id, revoked: false }).lean();
    if (!node) return res.status(404).json({ ok: false, error: "Node not found" });
    req.nodeDoc = node; next();
  } catch (err) { safeError(res, err); }
}

app.get("/api/nodes", requireAuth, async (req, res) => {
  try {
    const docs = await Node.find({ ownerId: req.user._id, revoked: false }).sort({ createdAt: -1 }).lean();
    const base = getBaseUrl(req);
    const openAlertCounts = await Alert.aggregate([{ $match: { ownerId: req.user._id, status: "open" } }, { $group: { _id: "$nodeId", count: { $sum: 1 } } }]).catch(() => []);
    const alertMap = new Map(openAlertCounts.map((x) => [x._id, x.count]));
    const list = docs.map((n) => {
      const live = activeNodes.get(n.nodeId);
      const isOnline = Boolean(live && String(live.ownerId) === String(req.user._id) && live.ws.readyState === 1);
      return {
        nodeId: n.nodeId, nodeName: n.nodeName, deviceId: n.deviceId, online: isOnline,
        group: n.group || "default", tags: Array.isArray(n.tags) ? n.tags : [], maintenance: Boolean(n.maintenance),
        agentVersion: (isOnline && live.agentVersion) || n.agentVersion || "unknown",
        lastHeartbeatAt: (isOnline && live.lastHeartbeatAt) || n.lastSeenAt,
        alertConfig: mergeAlertConfig(n.alertConfig), openAlerts: alertMap.get(n.nodeId) || 0,
        activeAppConnections: listClientConnections(n.nodeId, req.user._id).length,
        masterPasswordHint: n.masterPasswordHint || "Not set",
        dbMeta: n.dbMeta || { "0": { name: "Default Primary", desc: "Main Redis database", color: "#00e599" } },
        profile: n.profile || {}, telemetry: (isOnline && live.lastTelemetry) ? live.lastTelemetry : n.lastTelemetry,
        redis: (isOnline && live.lastRedis) ? live.lastRedis : n.lastRedisSummary,
        latency: getLatencyStats(n.nodeId), lastSeenAt: n.lastSeenAt, createdAt: n.createdAt,
        httpBase: base, wsBase: base.replace(/^http/i, "ws")
      };
    });
    res.json({ ok: true, hubReady: mongoose.connection.readyState === 1, hubVersion: HUB_VERSION, nodes: list });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/performance", requireAuth, loadOwnedNode, (req, res) => {
  const live = activeNodes.get(req.nodeDoc.nodeId);
  res.json({ ok: true, nodeId: req.nodeDoc.nodeId, online: Boolean(live && live.ws && live.ws.readyState === 1), connectionState: live ? "warm_persistent_wss" : "offline", connectedAt: live ? live.connectedAt : null, latency: getLatencyStats(req.nodeDoc.nodeId) });
});

app.post("/api/nodes/:nodeId/e2e-probe", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const samples = Math.max(5, Math.min(50, Number(req.body.samples || 20))), db = Math.max(0, Math.min(31, Number(req.body.db || 0)));
    const rtts = [], redisTimes = []; let failed = 0;
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      try {
        const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["SET", "__rr_probe:" + (i % 5), "p_" + i, "EX", "30"], role: "admin", sourceTag: "HUB_PROBE" }, 4000);
        rtts.push(Number((performance.now() - t0).toFixed(2)));
        if (out.timings && typeof out.timings.redis_ms === "number") redisTimes.push(out.timings.redis_ms);
      } catch { failed++; }
    }
    rtts.sort((a, b) => a - b); redisTimes.sort((a, b) => a - b);
    const pct = (a, q) => a.length ? Number((a[Math.min(a.length - 1, Math.floor(a.length * q))] || 0).toFixed(2)) : null;
    const avg = (a) => a.length ? Number((a.reduce((x, y) => x + y, 0) / a.length).toFixed(2)) : null;
    res.json({
      ok: true, scope: "hub_to_phone_remote_rtt",
      note: "Measures Render Hub -> Termux Agent -> Local Redis -> Hub RTT (for full app-to-Hub + Hub-to-Phone E2E, run redrelay-sdk/benchmark.js).",
      samplesRequested: samples, succeeded: rtts.length, failed,
      hub_agent_rtt_ms: rtts.length ? { avg: avg(rtts), p50: pct(rtts, 0.5), p95: pct(rtts, 0.95), p99: pct(rtts, 0.99), max: rtts[rtts.length - 1] } : null,
      redis_ms: redisTimes.length ? { avg: avg(redisTimes), p50: pct(redisTimes, 0.5), p95: pct(redisTimes, 0.95) } : null
    });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/connections", requireAuth, loadOwnedNode, (req, res) => {
  res.json({ ok: true, connections: listClientConnections(req.nodeDoc.nodeId, req.user._id) });
});

app.post("/api/nodes/:nodeId/connections/:connId/disconnect", requireAuth, loadOwnedNode, (req, res) => {
  if (!disconnectClientConnection(req.params.connId, req.user._id, "Disconnected via Hub Dashboard")) return res.status(404).json({ ok: false, error: "Connection not found" });
  res.json({ ok: true });
});

app.get("/api/nodes/:nodeId/alerts", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const alerts = await Alert.find({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId }).sort({ lastSeenAt: -1 }).limit(80).lean();
    res.json({ ok: true, alertConfig: mergeAlertConfig(req.nodeDoc.alertConfig), alerts: alerts.map((a) => ({ id: String(a._id), code: a.code, severity: a.severity, title: a.title, message: a.message, status: a.status, occurrences: a.occurrences, webhookDispatched: a.webhookDispatched, firstSeenAt: a.firstSeenAt, lastSeenAt: a.lastSeenAt })) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alerts/:alertId/ack", requireAuth, loadOwnedNode, async (req, res) => {
  try { await Alert.updateOne({ _id: req.params.alertId, ownerId: req.user._id, nodeId: req.nodeDoc.nodeId }, { $set: { status: "acknowledged", acknowledgedAt: new Date() } }); res.json({ ok: true }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alerts/:alertId/resolve", requireAuth, loadOwnedNode, async (req, res) => {
  try { await Alert.updateOne({ _id: req.params.alertId, ownerId: req.user._id, nodeId: req.nodeDoc.nodeId }, { $set: { status: "resolved", resolvedAt: new Date() } }); res.json({ ok: true }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alert-config", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const merged = mergeAlertConfig(req.body);
    if (merged.webhookUrl && !/^https:\/\/.+/i.test(merged.webhookUrl)) return res.status(400).json({ ok: false, error: "Webhook URL must use https://" });
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { alertConfig: merged } });
    const live = activeNodes.get(req.nodeDoc.nodeId); if (live) live.alertConfig = merged;
    res.json({ ok: true, alertConfig: merged });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/backups", requireAuth, loadOwnedNode, async (req, res) => {
  try { res.json({ ok: true, ...(await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "backup_list" }, 10000)) }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/backups/create", requireAuth, loadOwnedNode, async (req, res) => {
  try { res.json({ ok: true, backup: await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "backup_create", payload: { trigger: "dashboard", encrypt: req.body.encrypt } }, 25000) }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/backups/verify", requireAuth, loadOwnedNode, async (req, res) => {
  try { res.json({ ok: true, verification: await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "backup_verify", payload: { backupId: req.body.backupId } }, 15000) }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/backups/restore", requireAuth, loadOwnedNode, async (req, res) => {
  try { res.json({ ok: true, restore: await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "backup_restore", payload: { backupId: req.body.backupId, confirm: req.body.confirm } }, 25000) }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/fleet", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    if (req.body.action === "disconnect") {
      await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "control", action: "graceful_disconnect" }, 5000).catch(() => {});
      disconnectNode(req.nodeDoc.nodeId, 1000, "Safe disconnect requested");
      return res.json({ ok: true, message: "Phone uplink safely disconnected." });
    }
    if (req.body.action === "restart_redis") {
      await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "control", action: "restart_redis" }, 15000);
      return res.json({ ok: true, message: "Local Redis restarted on phone." });
    }
    const patch = {};
    if (typeof req.body.group === "string") patch.group = req.body.group.trim().slice(0, 32) || "default";
    if (req.body.tags !== undefined) {
      const arr = Array.isArray(req.body.tags) ? req.body.tags : String(req.body.tags).split(",");
      patch.tags = Array.from(new Set(arr.map((t) => String(t).trim().slice(0, 24)).filter(Boolean))).slice(0, 10);
    }
    if (typeof req.body.maintenance === "boolean") patch.maintenance = req.body.maintenance;
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: patch });
    res.json({ ok: true, ...patch });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/privacy", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "telemetry_privacy", payload: req.body || {} }, 8000);
    if (req.body.gps === false) await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $unset: { "lastTelemetry.gps": "" } }).catch(() => {});
    res.json({ ok: true, ...out });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/nodes/:nodeId/telemetry", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { lastTelemetry: null } });
    const live = activeNodes.get(req.nodeDoc.nodeId); if (live) live.lastTelemetry = null;
    res.json({ ok: true, message: "Stored telemetry and GPS history cleared." });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/stream", requireAuth, loadOwnedNode, (req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
  res.write("event: hello\ndata: {\"ok\":true}\n\n");
  const unsub = registerOwnerSse(req.user._id, res);
  const hb = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 20000);
  req.on("close", () => { clearInterval(hb); unsub(); });
});

app.post("/api/nodes/:nodeId/rename", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const nodeName = String(req.body.nodeName || "").trim().slice(0, 48);
    if (!nodeName) return res.status(400).json({ ok: false, error: "Node name required" });
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { nodeName } });
    res.json({ ok: true, nodeName });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/master-password", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const customPass = String(req.body.password || "").trim(), rawPass = customPass || randomHex(20);
    if (rawPass.length < 8) return res.status(400).json({ ok: false, error: "REDIS_PASSWORD must be at least 8 characters." });
    if (customPass && customPass.length < 16) return res.status(400).json({ ok: false, error: "Custom REDIS_PASSWORD must be at least 16 characters (or leave blank to auto-generate)." });
    const hash = hmacTokenHash(rawPass);
    if (await isHashAlreadyTaken(hash, req.nodeDoc.nodeId)) return res.status(400).json({ ok: false, error: "Unable to save custom secret; please generate a random secret." });
    const oldHash = req.nodeDoc.masterPasswordHash, hint = rawPass.slice(0, 6) + "••••";
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { masterPasswordHash: hash, masterPasswordHint: hint } });
    if (oldHash) revokeTokenSessions(oldHash, "Master REDIS_PASSWORD rotated");
    invalidateAuthCache(); res.json({ ok: true, redisPassword: rawPass, hint });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/dbs", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const db = Number(req.body.db); if (isNaN(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
    const name = String(req.body.name || ("Database #" + db)).trim().slice(0, 40), desc = String(req.body.desc || "").trim().slice(0, 140), color = /^#[0-9a-fA-F]{6}$/.test(req.body.color || "") ? req.body.color : "#00e599";
    const nextMeta = Object.assign({}, req.nodeDoc.dbMeta || {}); nextMeta[String(db)] = { name, desc, color, updatedAt: new Date().toISOString() };
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { dbMeta: nextMeta } });
    let createdRawToken = null;
    if (req.body.createToken) {
      const projName = String(req.body.projectName || name.toLowerCase().replace(/[^a-z0-9_-]/g, "_")).slice(0, 36) || ("db" + db + "_app");
      const role = req.body.role === "readonly" ? "readonly" : "readwrite", customTok = String(req.body.customToken || "").trim(), rawToken = customTok || ("jrt_" + randomHex(20));
      if (rawToken.length < 12) return res.status(400).json({ ok: false, error: "Custom token must be at least 12 characters." });
      const hash = hmacTokenHash(rawToken); if (await isHashAlreadyTaken(hash, null)) return res.status(400).json({ ok: false, error: "Unable to register custom token; please generate a fresh random token." });
      await ApiToken.create({ tokenHash: hash, tokenPrefix: rawToken.slice(0, 12) + "••••", ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, name: projName, allowedDbs: [db], role, keyPrefix: String(req.body.keyPrefix || "").trim().slice(0, 40), rateLimitPerMin: Math.max(10, Math.min(60000, Number(req.body.rateLimitPerMin || 3000))) });
      createdRawToken = rawToken;
    }
    res.json({ ok: true, db, dbMeta: nextMeta, rawToken: createdRawToken });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/nodes/:nodeId", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    disconnectNode(req.nodeDoc.nodeId, 4401, "Unlinked by owner"); revokeNodeClientSessions(req.nodeDoc.nodeId, "Node unlinked");
    await Promise.all([Node.deleteOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }), ApiToken.deleteMany({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }), Alert.deleteMany({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id })]);
    invalidateAuthCache(); res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/admin", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const op = String(req.body.op || "").trim(); if (!op) return res.status(400).json({ ok: false, error: "op required" });
    const timeout = (op === "benchmark" || op === "db_export" || op === "db_import" || op === "backup_create") ? 30000 : 12000;
    res.json({ ok: true, data: await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", correlationId: req.correlationId, op, payload: req.body.payload || {} }, timeout) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/key-clone", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const fromDb = Math.max(0, Math.min(31, Number(req.body.fromDb || 0))), toDb = Math.max(0, Math.min(31, Number(req.body.toDb || 0))), key = String(req.body.key || ""), newKey = String(req.body.newKey || key).trim();
    if (!key || !newKey) return res.status(400).json({ ok: false, error: "Key & destination required" });
    const src = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db: fromDb, key } }, 10000);
    await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_set", payload: { db: toDb, key: newKey, type: src.type, ttl: src.ttl, value: src.value } }, 10000);
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/db-import", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const db = Math.max(0, Math.min(31, Number(req.body.db || 0))), records = Array.isArray(req.body.records) ? req.body.records : [];
    if (!records.length) return res.status(400).json({ ok: false, error: "No records array found" });
    res.json({ ok: true, ...(await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "db_import", payload: { db, records: records.slice(0, 1000), operationId: req.body.operationId } }, 30000)) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/cli", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const db = Math.max(0, Math.min(31, Number(req.body.db || 0))), tokens = tokenizeCli(String(req.body.command || "").trim());
    if (!tokens.length) return res.status(400).json({ ok: false, error: "Empty command" });
    const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", correlationId: req.correlationId, db, cmd: tokens, role: "admin", isConsoleCli: true, sourceTag: "CONSOLE:" + req.user.username }, 8000);
    res.json({ ok: true, result: out.result, ms: out.ms, timings: out.timings });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/cli/pipeline", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const db = Math.max(0, Math.min(31, Number(req.body.db || 0))), lines = String(req.body.script || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (!lines.length || lines.length > 100) return res.status(400).json({ ok: false, error: "Enter 1-100 command lines" });
    const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_pipeline", correlationId: req.correlationId, db, commands: lines.map(tokenizeCli).filter((t) => t.length), atomic: Boolean(req.body.atomic), role: "admin", isConsoleCli: true, sourceTag: "PIPE:" + req.user.username }, 15000);
    res.json({ ok: true, results: (out.results || []).map((val, idx) => ({ cmd: lines[idx] || "", ok: !(val && typeof val === "object" && val.error), result: (val && typeof val === "object" && val.error) ? val.error : val })), succeeded: out.succeeded, failed: out.failed, atomic: Boolean(req.body.atomic), ms: out.ms, timings: out.timings });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/tokens", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const toks = await ApiToken.find({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id, revoked: false }).sort({ createdAt: -1 }).lean();
    res.json({ ok: true, tokens: toks.map((t) => ({ id: String(t._id), name: t.name, tokenPrefix: t.tokenPrefix, allowedDbs: t.allowedDbs, role: t.role, keyPrefix: t.keyPrefix || "", rateLimitPerMin: t.rateLimitPerMin || 600, lastUsedAt: t.lastUsedAt, createdAt: t.createdAt })) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().replace(/[^a-zA-Z0-9 _-]/g, "").slice(0, 36);
    if (!name) return res.status(400).json({ ok: false, error: "Token name required" });
    const dbsRaw = Array.isArray(req.body.dbs) ? req.body.dbs : String(req.body.dbs || "0").split(",");
    const allowedDbs = Array.from(new Set(dbsRaw.map(Number).filter((n) => !isNaN(n) && n >= 0 && n <= 31)));
    const role = req.body.role === "readonly" ? "readonly" : "readwrite", customToken = String(req.body.customToken || "").trim(), rawToken = customToken || ("jrt_" + randomHex(20));
    if (rawToken.length < 12) return res.status(400).json({ ok: false, error: "Token must be at least 12 characters." });
    const hash = hmacTokenHash(rawToken); if (await isHashAlreadyTaken(hash, null)) return res.status(400).json({ ok: false, error: "Unable to register custom token; please generate a fresh random token." });
    const created = await ApiToken.create({ tokenHash: hash, tokenPrefix: rawToken.slice(0, 12) + "••••", ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, name, allowedDbs: allowedDbs.length ? allowedDbs : [0], role, keyPrefix: String(req.body.keyPrefix || "").trim().slice(0, 40), rateLimitPerMin: Math.max(10, Math.min(60000, Number(req.body.rateLimitPerMin || 3000))) });
    res.json({ ok: true, rawToken, token: { id: String(created._id), name: created.name, tokenPrefix: created.tokenPrefix, allowedDbs: created.allowedDbs, role: created.role, keyPrefix: created.keyPrefix, rateLimitPerMin: created.rateLimitPerMin } });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens/:tokenId/rotate", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOne({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id });
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    const oldHash = tok.tokenHash, rawToken = "jrt_" + randomHex(20);
    tok.tokenHash = hmacTokenHash(rawToken); tok.tokenPrefix = rawToken.slice(0, 12) + "••••"; await tok.save();
    res.json({ ok: true, rawToken, tokenPrefix: tok.tokenPrefix, closedSockets: revokeTokenSessions(oldHash, "Token rotated") });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens/:tokenId/toggle-role", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOne({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id });
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    tok.role = tok.role === "readonly" ? "readwrite" : "readonly"; await tok.save();
    res.json({ ok: true, role: tok.role, closedSockets: revokeTokenSessions(tok.tokenHash, "Token role changed") });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/nodes/:nodeId/tokens/:tokenId", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOneAndDelete({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }).lean();
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    res.json({ ok: true, closedSockets: revokeTokenSessions(tok.tokenHash, "Token revoked") });
  } catch (err) { safeError(res, err); }
});

// 5. DROP-IN GATEWAY
async function authenticateGateway(req, res, next) {
  try {
    const ip = extractClientIp(req);
    if (isGatewayIpBlocked(ip)) return res.status(429).json({ ok: false, error: "Too many failed auth attempts" });
    const auth = req.headers.authorization || "";
    if (!auth.startsWith("Bearer ")) { recordGatewayAuthFail(ip); return res.status(401).json({ ok: false, error: "Unauthorized" }); }
    const principal = await resolveGatewayBearer(auth.slice(7));
    if (!principal) { recordGatewayAuthFail(ip); return res.status(401).json({ ok: false, error: "Unauthorized" }); }
    if (!checkTokenRateLimit(principal.cacheKey, principal.rateLimitPerMin)) return res.status(429).json({ ok: false, error: "Token rate limit exceeded" });
    if (req.params.nodeId && principal.nodeId !== req.params.nodeId) return res.status(403).json({ ok: false, error: "Token does not match target node" });
    req.principal = principal; next();
  } catch (err) { safeError(res, err, "Gateway authentication failed"); }
}

app.post("/api/v1/ws-ticket", authenticateGateway, (req, res) => res.json({ ok: true, ticket: issueWsTicket(req.principal), expiresInSec: 30 }));

async function handleSingleCmd(req, res) {
  const db = Number(req.params.db);
  if (isNaN(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
  if (!req.principal.isAdmin && !req.principal.allowedDbs.includes(db)) return res.status(403).json({ ok: false, error: "DB " + db + " not allowed" });
  if (!Array.isArray(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: 'Send JSON array like ["SET","key","val"]' });
  if (!checkKeyPrefixScope(req.principal, req.body)) return res.status(403).json({ ok: false, error: "Command violates token keyPrefix policy" });
  const appTag = String(req.headers["x-app-name"] || req.principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "http";
  const timeoutMs = Math.min(15000, Math.max(500, Number(req.headers["x-timeout-ms"] || 4000)));
  const idemRaw = req.headers["x-idempotency-key"];
  try {
    const runWork = async () => {
      const rng = checkCommandRangeSafety(req.body); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });
      const consistency = String(req.headers["x-redrelay-consistency"] || "strong").toLowerCase();
      const out = await executeCommandWithConsistency(req.principal.nodeId, req.principal.ownerId, { type: "redis_cmd", correlationId: req.correlationId, db, cmd: req.body, role: req.principal.role, sourceTag: "HTTP:" + appTag + "@" + extractClientIp(req) }, { consistency, timeoutMs });
      return { ok: true, correlationId: out.correlationId, result: out.result, cached: Boolean(out.cached), ms: out.ms, timings: out.timings };
    };
    res.json(idemRaw ? await idempotencyMgr.run(req.principal.nodeId + ":" + req.principal.name + ":db" + db + ":" + String(idemRaw).slice(0, 80), req.body, runWork) : await runWork());
  } catch (err) { safeError(res, err); }
}

async function handlePipelineCmd(req, res) {
  const db = Number(req.params.db);
  if (isNaN(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
  if (!req.principal.isAdmin && !req.principal.allowedDbs.includes(db)) return res.status(403).json({ ok: false, error: "DB " + db + " not allowed" });
  if (!Array.isArray(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: "Empty pipeline" });
  for (const item of req.body) if (!checkKeyPrefixScope(req.principal, item)) return res.status(403).json({ ok: false, error: "Pipeline key violates token keyPrefix policy" });
  const appTag = String(req.headers["x-app-name"] || req.principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "http";
  const timeoutMs = Math.min(30000, Math.max(1000, Number(req.headers["x-timeout-ms"] || 8000)));
  const atomic = req.headers["x-redis-atomic"] === "true", idemRaw = req.headers["x-idempotency-key"];
  try {
    const runWork = async () => {
      for (const item of req.body) { const rng = checkCommandRangeSafety(item); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 }); }
      const out = await executeCommandWithConsistency(req.principal.nodeId, req.principal.ownerId, { type: "redis_pipeline", correlationId: req.correlationId, db, commands: req.body, atomic, role: req.principal.role, sourceTag: "PIPE:" + appTag + "@" + extractClientIp(req) }, { consistency: "strong", timeoutMs });
      return { ok: true, correlationId: out.correlationId, results: out.results, succeeded: out.succeeded, failed: out.failed, partialFailure: out.partialFailure, ms: out.ms, timings: out.timings };
    };
    res.json(idemRaw ? await idempotencyMgr.run(req.principal.nodeId + ":" + req.principal.name + ":pipe" + db + ":" + String(idemRaw).slice(0, 80), req.body, runWork) : await runWork());
  } catch (err) { safeError(res, err); }
}

app.post("/db/:db", authenticateGateway, handleSingleCmd);
app.post("/db/:db/pipeline", authenticateGateway, handlePipelineCmd);
app.post("/db/:db/batch", authenticateGateway, handlePipelineCmd);
app.post("/v1/:nodeId/db/:db", authenticateGateway, handleSingleCmd);
app.post("/v1/:nodeId/db/:db/pipeline", authenticateGateway, handlePipelineCmd);
app.post("/v1/:nodeId/db/:db/batch", authenticateGateway, handlePipelineCmd);

app.get("/admin/status", authenticateGateway, async (req, res) => {
  if (!req.principal.isAdmin) return res.status(403).json({ ok: false, error: "Admin only" });
  const rec = activeNodes.get(req.principal.nodeId);
  res.json({ ok: true, version: HUB_VERSION, nodeId: req.principal.nodeId, online: Boolean(rec && rec.ws && rec.ws.readyState === 1), latency: getLatencyStats(req.principal.nodeId), telemetry: rec ? rec.lastTelemetry : null, redis: rec ? rec.lastRedis : null });
});

app.get("/audit", authenticateGateway, async (req, res) => {
  if (!req.principal.isAdmin) return res.status(403).json({ ok: false, error: "Admin only" });
  try { const out = await sendToNode(req.principal.nodeId, req.principal.ownerId, { type: "admin_op", op: "audit_list" }, 8000); res.json({ ok: true, count: (out.logs || []).length, logs: out.logs || [] }); }
  catch (err) { safeError(res, err); }
});

const PUBLIC_DIR = path.join(__dirname, "..", "public");
app.use(express.static(PUBLIC_DIR));
app.get(["/", "/pair", "/dashboard", "/console"], (req, res) => res.sendFile(path.join(PUBLIC_DIR, "index.html")));

const server = http.createServer(app);
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
attachWebSockets(server);

async function gracefulShutdown(sig) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log("[Hub] Received " + sig + " — draining connections...");
  server.close(() => {});
  await gracefulShutdownRelay();
  await mongoose.disconnect().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

async function start() {
  assertEncryptionConfig();
  if (Number(process.env.WEB_CONCURRENCY || 1) > 1) console.warn("[WARN] Central Hub uses process-local WS routing; deploy 1 instance.");
  if (!MONGODB_URI) { console.error("[FATAL] MONGODB_URI required!"); process.exit(1); }
  mongoose.connection.on("disconnected", () => console.warn("[Hub] MongoDB disconnected — /health/ready returning 503."));
  mongoose.connection.on("reconnected", () => console.log("[Hub] MongoDB reconnected."));
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  console.log("[Hub] MongoDB Atlas connected.");
  await Node.updateMany({ status: "online" }, { $set: { status: "offline" } }).catch(() => {});
  server.listen(PORT, "0.0.0.0", () => console.log("[Hub] RedRelay Central Cloud Hub v" + HUB_VERSION + " live on port " + PORT));
}

if (require.main === module) start().catch((err) => { console.error("[Hub Fatal]", err.message); process.exit(1); });
module.exports = { app, server, start };
