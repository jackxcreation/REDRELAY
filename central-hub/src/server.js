"use strict";

require("dotenv").config();
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const zlib = require("zlib");
const path = require("path");
const { performance } = require("perf_hooks");
const express = require("express");
const mongoose = require("mongoose");
const { SponsorTip, User, Session, Node, DatabaseRecord, ApiToken, SystemConfig, AuditLog, ErrorLog, PairingSession, Alert, CloudCredential, NodeSnapshot, GithubWorkflowRun, HubInstanceLease, IdempotencyRecord, MobileAppDevice, ExternalBackupTarget } = require("./models");
const { buildConnectionUri, maskConnectionUri, recordAuditLog, recordErrorLog, saveSystemConfig, syncDatabaseRecord } = require("./db-logger");
const {
  sha256, hmacTokenHash, getCandidateTokenHashes, randomHex, safeEqual, hashPasswordAsync, verifyPasswordAsync,
  verifyDummyPasswordAsync, hasSufficientEntropy, maskSecretHint, assertSafeWebhookUrl,
  assertEncryptionConfig, encryptSecret, decryptSecret, generatePairCode,
  getBaseUrl, parseCookies, extractClientIp
} = require("./utils/crypto");
const { IdempotencyManager } = require("./utils/idempotency");
const { normalizeDeviceFingerprint, findNodeForAutoReclaim } = require("./utils/device-fingerprint");
const { mergeAlertConfig, dispatchUserIntegrations, markAlertResolvedCooldown } = require("./alerts");
const { sendAdminOpsAlert, sendUserTelegramAlert, getBridgeConfig } = require("./utils/telegram-bridge");
const { sendEmailAlert, sendAdminEmailAlert, sendEmailVerificationCode, isEmailBridgeConfigured } = require("./utils/email-bridge");
const { mergeFailoverConfig, inspectStandbyCandidates, selectBestStandbyNode, captureNodeSnapshot, restoreSnapshotToTarget, streamDirectNodeToNodeCopy, wipeNodeAllDbs, getFailbackSoakState, migrateOrFailoverNode, failbackNode, initFailoverEngine, stopFailoverEngine } = require("./failover");
const { attachGithubRoutes, initGithubOrchestrator, stopGithubOrchestrator, ensureCanonicalGithubNode, consolidateLegacyGithubNodes, autoAttachLiveGithubRunnerIfNeeded } = require("./github-orchestrator");
const { attachRenderRoutes } = require("./render-orchestrator");
const { attachLogsRoutes } = require("./logs-orchestrator");
const { attachReliabilityRoutes } = require("./reliability-orchestrator");
const { attachCliRoutes } = require("./cli-orchestrator");
const { attachBrowserRoutes } = require("./browser-orchestrator");
const { attachTokensRoutes } = require("./tokens-orchestrator");
const { attachDbAppsRoutes, rehydrateIpFirewallsOnStartup } = require("./db-apps-orchestrator");
const { attachDbRegistryRoutes, initDbRegistryScheduler, stopDbRegistryScheduler, getSharedService: getDbRegistryService } = require("./db-registry-orchestrator");
const { attachFleetRoutes } = require("./fleet-orchestrator");
const { attachPerfRoutes } = require("./perf-orchestrator");
const { attachOverviewRoutes } = require("./overview-orchestrator");
const { attachProfileRoutes } = require("./profile-orchestrator");
const { attachSupportRoutes, isSupportAdmin } = require("./support-orchestrator");
const { publishToScope, handlePubSubInfoCommand } = require("./pubsub-broker");
const { initPlatformGuard, stopPlatformGuard } = require("./platform-guard");
const { attachUserStorageRoutes } = require("./user-storage");
const { attachTelegramBotRoutes } = require("./telegram-bot-orchestrator");
const { ddosShieldMiddleware } = require("./ddos-shield");
const { detectNodeClientOrigin, loadMobileGlobalPolicyOnStartup, initMobileAppWs, attachMobileAppRoutes } = require("./mobile-app-orchestrator");
const { attachLabRoutes, initLabBridge, stopLabBridge, bridgeState: labBridgeState } = require("./lab-orchestrator");
const { createPublicLabTelemetryService } = require("./public-lab-telemetry");
const { attachAdminVaultRoutes, isSuperAdminUser, isGlobalIpBanned, getPlatformSettings, loadPlatformSettingsOnStartup, revokeVaultCookieForRequest, effectiveQuotas, effectiveQuotaLimit, IMPERSONATION_COOKIE_NAME, resolveImpersonation, setImpersonationCookie, isMutationAllowedUnderImpersonation, isSensitiveGetUnderImpersonation, impersonationStatusPayload } = require("./admin-vault-orchestrator");
const runtimeConfig = require("./runtime-config");
const { isFounderEligible, attachAdminCommandCenterRoutes } = require("./admin-command-center");
const { attachMeshRoutes } = require("./relay-registry");
const { attachFederationRoutes } = require("./federation");
const { attachExternalBackupRoutes } = require("./backup-orchestrator");
const { attachAdminAppControlRoutes, compareSemver } = require("./admin-app-control");
const { rehydrateBridgesOnStartup, hasDegradedBridges, activateBridge, flushBridgeToTargetNode, isBridging } = require("./bridge-buffer");
const { primaryHubLease } = require("./hub-lease");
const {
  activeNodes, directPeerService, relayRegistry, federationManager, syncBackupConfigToOwnerNodes, listClientConnections, disconnectClientConnection,
  resolveGatewayBearer, revokeTokenSessions, revokeNodeClientSessions,
  invalidateAuthCache, checkTokenRateLimit, checkKeyPrefixScope, isIpAllowedForToken, evaluateNodeIpFirewall,
  issueWsTicket, getLatencyStats, clearNodeAlertMetrics, gracefulShutdownRelay, getPublicHubTelemetry,
  isGatewayIpBlocked, recordGatewayAuthFail, checkCommandRangeSafety, executeCommandWithConsistency, renderPrometheusMetrics,
  attachWebSockets, sendToNode, disconnectNode, registerOwnerSse, setNodeFailoverRoute, getNodeFailoverRoute, repointClientSocketsInPlace, broadcastToOwner, listLogicalNodesRoutedTo, isExplicitNodeAuthorizedForPrincipal, getActiveNodeForOwner, resolveEffectiveNodeId, setRelayBootReady, isRelayBootReady, stopCloudPingLoop, registerLifecycleHooks, sendAgentControlFrame,
  validateRenderKeepAliveUrl, registerCloudKeepAlive, unregisterCloudKeepAlive, pingRenderNodeNow, getCloudPingState,
  MAX_GATEWAY_PIPELINE_COMMANDS, parseStrictDbIndex, clampGatewayTimeoutMs, validateAgentSettingsPatch, isValidRedisCommandArray, isReadonlyForbidden
} = require("./relay");

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "";
const COOKIE_NAME = "rr_sid";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HUB_VERSION = "3.4.0";

let isShuttingDown = false;
let activationInProgress = false;
const hubReadiness = {
  primaryActivated: false,
  bridgeRehydrated: false,
  failoverInitialized: false,
  githubInitialized: false,
  lastActivationError: null
};

const app = express();
app.set("trust proxy", 1);
app.use(ddosShieldMiddleware);
const { attachMetricsRoutes } = require("./metrics");
attachMetricsRoutes(app, { requireAuth, isSponsorAdminUser, renderPrometheusMetrics });
const largeJsonBody = express.json({ limit: "6mb" });
app.use((req, res, next) => (req.path.endsWith("/db-import") || req.path === "/api/support/tickets") ? largeJsonBody(req, res, next) : express.json({ limit: "256kb" })(req, res, next));
// Prototype-pollution guard: strip __proto__/constructor/prototype keys from
// every JSON body (depth/node capped so the walk itself cannot be abused).
let publicLabTelemetry = null;
app.use((req, res, next) => {
  const strip = (v, depth, budget) => {
    if (!v || typeof v !== "object" || depth > 12 || budget.n-- <= 0) return;
    if (Array.isArray(v)) { for (const item of v) strip(item, depth + 1, budget); return; }
    for (const k of Object.keys(v)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") { delete v[k]; continue; }
      strip(v[k], depth + 1, budget);
    }
  };
  if (req.body && typeof req.body === "object") strip(req.body, 0, { n: 20000 });
  next();
});
const adminCmdCenter = attachAdminCommandCenterRoutes(app, {
  User, Node, ApiToken, AuditLog, SystemConfig,
  resolveSessionUser,
  activeNodes, directPeerService, relayRegistry,
  listClientConnections, disconnectClientConnection, disconnectNode,
  revokeTokenSessions, recordAuditLog, extractClientIp
});

// --- Phase 2B: gzip for static assets + API JSON/text (no new deps) --------
// Buffered response wrapper with hard exclusions: SSE (text/event-stream)
// streams pass through untouched the moment their content type is known,
// Range requests are never intercepted, bodies <=1KB stay identity, already
// encoded / no-transform / non-compressible types stay identity, and
// buffering is capped (oversize responses flush raw and stream the rest).
// When gzipping, Content-Length is dropped, Vary: Accept-Encoding is set and
// a strong ETag is weakened (the gzipped bytes are not byte-identical).
const GZIP_MIN_BYTES = 1024;
const GZIP_BUFFER_CAP_BYTES = 4 * 1024 * 1024;
const GZIP_COMPRESSIBLE_TYPES = new Set([
  "application/json", "application/javascript", "application/x-javascript",
  "application/xml", "image/svg+xml"
]);

function acceptsGzip(headerValue) {
  if (!headerValue) return false;
  return String(headerValue).split(",").some((part) => {
    const seg = part.trim().toLowerCase().split(";");
    if (seg[0] !== "gzip" && seg[0] !== "*") return false;
    const q = seg.slice(1).map((s) => s.trim()).find((s) => s.startsWith("q="));
    return !q || Number(q.slice(2)) > 0;
  });
}

function shouldGzip(opts) {
  const o = opts || {};
  if (!acceptsGzip(o.acceptEncoding)) return false;
  if (o.range) return false;
  const method = String(o.method || "GET").toUpperCase();
  if (method === "HEAD") return false;
  const status = Number(o.statusCode || 200);
  if (status < 200 || status === 204 || status === 304) return false;
  if (o.contentEncoding) return false;
  if (/\bno-transform\b/i.test(String(o.cacheControl || ""))) return false;
  const type = String(o.contentType || "").split(";")[0].trim().toLowerCase();
  if (!type || type === "text/event-stream") return false;
  if (!type.startsWith("text/") && !GZIP_COMPRESSIBLE_TYPES.has(type)) return false;
  return Number(o.size || 0) > GZIP_MIN_BYTES;
}

function gzipMiddleware(req, res, next) {
  if (!acceptsGzip(req.headers["accept-encoding"]) || req.headers.range || req.method === "HEAD") return next();
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const origWriteHead = res.writeHead.bind(res);
  const origFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;
  let chunks = [];
  let buffered = 0;
  let passthrough = false;
  let headDeferred = false;

  function isEventStream() {
    return String(res.getHeader("Content-Type") || "").toLowerCase().startsWith("text/event-stream");
  }
  // Node's implicit-header path calls res.writeHead() internally, which is
  // our deferred override -- so terminal writes must flush the head through
  // the ORIGINAL writeHead first, or the body would go out headerless.
  function ensureHead() {
    headDeferred = false;
    if (!res.headersSent) origWriteHead(res.statusCode);
  }
  function flushRaw() {
    ensureHead();
    for (const c of chunks) origWrite(c);
    chunks = []; buffered = 0;
  }
  function goPassthrough() {
    if (passthrough) return;
    passthrough = true;
    flushRaw();
  }

  res.writeHead = function (statusCode, headers) {
    res.statusCode = statusCode;
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    }
    if (isEventStream()) { goPassthrough(); return res; }
    headDeferred = true;
    return res;
  };
  if (origFlushHeaders) {
    res.flushHeaders = function () { goPassthrough(); return origFlushHeaders(); };
  }
  res.write = function (chunk, encoding, cb) {
    if (passthrough) return origWrite(chunk, encoding, cb);
    if (isEventStream()) { goPassthrough(); return origWrite(chunk, encoding, cb); }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
    chunks.push(buf); buffered += buf.length;
    if (buffered > GZIP_BUFFER_CAP_BYTES) goPassthrough();
    const done = typeof encoding === "function" ? encoding : cb;
    if (typeof done === "function") process.nextTick(done);
    return true;
  };
  res.end = function (chunk, encoding, cb) {
    const done = typeof chunk === "function" ? chunk : (typeof encoding === "function" ? encoding : cb);
    if (passthrough) return origEnd(chunk, encoding, cb);
    if (chunk && typeof chunk !== "function") {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
      chunks.push(buf); buffered += buf.length;
    }
    const body = Buffer.concat(chunks);
    chunks = []; buffered = 0;
    const decide = shouldGzip({
      acceptEncoding: req.headers["accept-encoding"],
      range: req.headers.range,
      method: req.method,
      statusCode: res.statusCode,
      contentType: res.getHeader("Content-Type"),
      contentEncoding: res.getHeader("Content-Encoding"),
      cacheControl: res.getHeader("Cache-Control"),
      size: body.length
    });
    if (!decide) {
      ensureHead();
      return origEnd(body.length ? body : undefined, done);
    }
    zlib.gzip(body, { level: 6 }, (err, gz) => {
      if (err || !gz || gz.length >= body.length) {
        ensureHead();
        return origEnd(body, done);
      }
      res.removeHeader("Content-Length");
      res.setHeader("Content-Encoding", "gzip");
      const vary = String(res.getHeader("Vary") || "");
      if (!/(^|,)\s*accept-encoding\s*(,|$)/i.test(vary)) {
        res.setHeader("Vary", vary ? vary + ", Accept-Encoding" : "Accept-Encoding");
      }
      const etag = res.getHeader("ETag");
      if (etag && !String(etag).startsWith("W/")) res.setHeader("ETag", "W/" + etag);
      ensureHead();
      return origEnd(gz, done);
    });
    return res;
  };
  next();
}
app.use(gzipMiddleware);

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' wss: https:; frame-ancestors 'none'; base-uri 'self'");
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  const cid = String(req.headers["x-correlation-id"] || ("cid_" + randomHex(6))).slice(0, 64);
  req.correlationId = cid;
  res.setHeader("X-Correlation-Id", cid);
  const tReqStart = performance.now();
  res.on("finish", () => {
    if (!publicLabTelemetry) return;
    try {
      const reqLen = Number(req.headers["content-length"] || 0) || 0;
      const resLen = Number(res.getHeader("content-length") || 0) || 0;
      publicLabTelemetry.recordHttpRequest(req.path, res.statusCode, performance.now() - tReqStart, reqLen, resLen);
    } catch {}
  });
  const reqIp = extractClientIp(req);
  if (isGlobalIpBanned(reqIp) && !req.path.startsWith("/health")) {
    return res.status(403).json({ ok: false, error: "Access denied by platform firewall." });
  }
  const platCfg = getPlatformSettings();
  if (platCfg && platCfg.maintenanceMode && req.path.startsWith("/api/") && !req.path.startsWith("/api/public/") && !req.path.startsWith("/api/auth/") && !req.path.startsWith("/api/_sys/v/")) {
    resolveSessionUser(req).then((r) => {
      if (r && r.user && isSuperAdminUser(r.user)) return next();
      return res.status(503).json({ ok: false, error: platCfg.maintenanceMessage || "Platform maintenance in progress." });
    }).catch(() => res.status(503).json({ ok: false, error: platCfg.maintenanceMessage || "Platform maintenance in progress." }));
    return;
  }
  next();
});

// --- Phase 2B: view-only impersonation guard -------------------------------
// Runs only when the rr_imp cookie is present on an /api/ request. The cookie
// is honored ONLY alongside the founder's own rr_sid session (record bound to
// founderId); expired/foreign cookies are cleared and the request proceeds as
// the founder. While active: mutations are rejected (except stop), sensitive
// GETs are rejected, and every vault route except stop/status stealth-404s --
// impersonation can never be used to reach the vault. resolveSessionUser()
// stays founder-only, so vault auth itself is never impersonated.
app.use(async (req, res, next) => {
  try {
    if (!req.path.startsWith("/api/")) return next();
    const cookies = parseCookies(req);
    if (!cookies[IMPERSONATION_COOKIE_NAME]) return next();
    const base = await resolveSessionUser(req).catch(() => null);
    if (!base || !base.user) {
      setImpersonationCookie(req, res, "", 0);
      return next();
    }
    const imp = await resolveImpersonation(req, base.user).catch(() => null);
    if (!imp || !imp.record) {
      setImpersonationCookie(req, res, "", 0);
      return next();
    }
    req.impersonation = impersonationStatusPayload(imp.record);
    req.impersonationRecord = imp.record;
    req.founderUser = base.user;
    req.founderSessionId = base.sessionId;
    req.impersonationTarget = imp.target;
    if (req.path.startsWith("/api/_sys/v/")) {
      const allowed = (req.method === "POST" && req.path === "/api/_sys/v/impersonate/stop")
        || (req.method === "GET" && req.path === "/api/_sys/v/impersonate/status");
      if (!allowed) {
        res.setHeader("Cache-Control", "no-store, private");
        return res.status(404).type("text/plain").send("Not Found");
      }
      return next();
    }
    if (!isMutationAllowedUnderImpersonation(req.method, req.path)) {
      return res.status(403).json({ ok: false, code: "IMPERSONATION_READ_ONLY", error: "Read-only impersonation: changes are disabled while viewing as @" + imp.record.targetUsername + ". Stop impersonation to make changes." });
    }
    if ((req.method === "GET" || req.method === "HEAD") && isSensitiveGetUnderImpersonation(req.path)) {
      return res.status(403).json({ ok: false, code: "IMPERSONATION_SENSITIVE_GET", error: "This endpoint is disabled during view-only impersonation." });
    }
    return next();
  } catch {
    return next();
  }
});

const rateBuckets = new Map();
const MAX_RATE_BUCKETS = 50000;
function hitRateLimit(bucketKey, maxHits, windowMs) {
  const now = Date.now();
  let e = rateBuckets.get(bucketKey);
  if (!e || now > e.resetAt) {
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      const oldest = rateBuckets.keys().next().value;
      if (oldest !== undefined) rateBuckets.delete(oldest);
    }
    e = { count: 1, resetAt: now + windowMs };
    rateBuckets.set(bucketKey, e);
    return false;
  }
  e.count++; return e.count > maxHits;
}

function peekRateLimit(bucketKey, maxHits) {
  const e = rateBuckets.get(bucketKey);
  if (!e || Date.now() > e.resetAt) return false;
  return e.count >= maxHits;
}
function recordRateHit(bucketKey, windowMs) { return hitRateLimit(bucketKey, Number.MAX_SAFE_INTEGER, windowMs); }
function otpHash(scope, userId, extra, code) {
  return hmacTokenHash(scope + ":" + String(userId) + (extra ? ":" + extra : "") + ":" + code);
}
function otpMatches(scope, userId, extra, code, stored) {
  if (safeEqual(otpHash(scope, userId, extra, code), String(stored || ""))) return true;
  // Legacy unsalted format, accepted only until the code is consumed/expired.
  const legacy = sha256(scope + ":" + String(userId) + (extra ? ":" + extra : "") + ":" + code);
  return safeEqual(legacy, String(stored || ""));
}
function redactErrorMessage(msg) {
  return String(msg || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\b(mongodb(?:\+srv)?|redis|rediss|postgres|mysql):\/\/[^\s"']+/gi, "$1://<redacted>")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, "$1 <redacted>")
    .replace(/\b(rr_[a-z]+_|rrs_|rrk_|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]+/g, "<redacted>")
    .replace(/(?:[A-Za-z]:\\|\/(?:home|Users|var|etc|opt|usr|tmp)\/)[^\s"']*/g, "<path>")
    .slice(0, 240);
}

const idempotencyMgr = new IdempotencyManager(30000, 10000, { Model: IdempotencyRecord });
setInterval(() => {
  idempotencyMgr.cleanup();
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) if (now > v.resetAt) rateBuckets.delete(k);
}, 15000).unref();

function safeError(res, err, fallbackMsg, reqCtx) {
  const code = (err && err.statusCode) || 500;
  const req = reqCtx || (res && res.req) || null;
  const msg = (err && err.message) || fallbackMsg || "Request failed";
  recordErrorLog({
    ownerId: req && req.user ? req.user._id : (req && req.principal ? req.principal.ownerId : null),
    nodeId: req && req.nodeDoc ? req.nodeDoc.nodeId : (req && req.principal ? req.principal.nodeId : (req && req.params ? req.params.nodeId : null)),
    correlationId: req ? req.correlationId : "",
    source: req && req.path && (req.path.startsWith("/db/") || req.path.startsWith("/v1/")) ? "gateway" : "hub",
    statusCode: code,
    code: (err && err.code) || ("HTTP_" + code),
    message: msg,
    path: req ? req.originalUrl : "",
    method: req ? req.method : "",
    ip: req ? extractClientIp(req) : "",
    stack: code >= 500 && err && err.stack ? err.stack : ""
  });
  if (code >= 500) {
    console.error("[Hub 5xx]", code, err && err.message ? err.message : err);
    const isOperationalGatewayErr = (code === 502 || code === 503 || code === 504) && err && typeof err.message === "string" && err.message.length > 0 && err.message.length <= 240;
    return res.status(code).json({ ok: false, code: (err && err.code) || ("HTTP_" + code), error: isOperationalGatewayErr ? redactErrorMessage(err.message) : (fallbackMsg || "Internal server error") });
  }
  return res.status(code).json({ ok: false, error: msg });
}

function setSessionCookie(req, res, rawToken, maxAgeSec) {
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const forceInsecure = String(process.env.COOKIE_SECURE || "").toLowerCase() === "false";
  const secure = !forceInsecure && (process.env.COOKIE_SECURE === "true" || req.secure || xfProto === "https");
  const parts = [COOKIE_NAME + "=" + encodeURIComponent(rawToken), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + maxAgeSec];
  if (secure) parts.push("Secure");
  const cookieStr = parts.join("; ");
  const prev = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : null;
  if (!prev) res.setHeader("Set-Cookie", cookieStr);
  else if (Array.isArray(prev)) res.setHeader("Set-Cookie", prev.concat([cookieStr]));
  else res.setHeader("Set-Cookie", [String(prev), cookieStr]);
}

async function resolveSessionUser(req) {
  const cookies = parseCookies(req);
  const raw = cookies[COOKIE_NAME];
  if (!raw) return null;
  const sess = await Session.findOne({ tokenHash: { $in: getCandidateTokenHashes(raw) }, status: { $ne: "revoked" }, expiresAt: { $gt: new Date() } }).lean();
  if (!sess) return null;
  if (sess.tokenHash === sha256(raw)) {
    Session.updateOne({ _id: sess._id, tokenHash: sess.tokenHash }, { $set: { tokenHash: hmacTokenHash(raw) } }).catch(() => {});
  }
  const user = await User.findById(sess.userId).lean();
  if (user && user.suspended) return null;
  if (user && (!sess.lastActiveAt || Date.now() - new Date(sess.lastActiveAt).getTime() > 60000)) {
    Session.updateOne({ _id: sess._id }, { $set: { lastActiveAt: new Date() } }).catch(() => {});
  }
  return user ? { user, sessionId: sess._id } : null;
}

async function requireAuth(req, res, next) {
  try {
    const resolved = await resolveSessionUser(req);
    if (!resolved) return res.status(401).json({ ok: false, error: "Session expired. Please login." });
    if (req.method !== "GET" && req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    // View-only impersonation (guard already rejected mutations/sensitive
    // GETs): act as the target for reads, rate-limited on the founder so the
    // target's own bucket is untouched. Session id stays the founder's.
    if (req.impersonation && req.impersonationTarget && req.founderUser
      && String(resolved.user._id) === String(req.founderUser._id)) {
      if (hitRateLimit("api_impersonation:" + String(resolved.user._id), 180, 60000)) return res.status(429).json({ ok: false, error: "Too many dashboard requests. Please slow down." });
      req.user = req.impersonationTarget;
      req.sessionId = resolved.sessionId;
      return next();
    }
    if (hitRateLimit("api_user:" + String(resolved.user._id), 180, 60000)) return res.status(429).json({ ok: false, error: "Too many dashboard requests. Please slow down." });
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


// --- Phase 2A quota enforcement -------------------------------------------
// Effective limit = per-user override (User.quotas, set in the Vault) else the
// global platform setting. Only NEW creation is blocked; users already over a
// lowered limit keep everything they have. Node usage excludes revoked and
// ephemeral GitHub runner slots; token usage counts non-revoked tokens.
async function quotaBlock(user, kind) {
  const field = kind === "nodes" ? "maxNodes" : "maxTokens";
  const limit = effectiveQuotaLimit(user, getPlatformSettings(), field);
  const usage = kind === "nodes"
    ? await Node.countDocuments({ ownerId: user._id, revoked: false, isEphemeralSlot: { $ne: true } })
    : await ApiToken.countDocuments({ ownerId: user._id, revoked: false });
  return usage >= limit ? { kind, limit, usage } : null;
}

function quotaExceeded(res, block) {
  const label = block.kind === "nodes" ? "Node" : "Token";
  return res.status(403).json({
    ok: false,
    code: block.kind === "nodes" ? "NODE_QUOTA_EXCEEDED" : "TOKEN_QUOTA_EXCEEDED",
    error: label + " quota reached (" + block.usage + "/" + block.limit + "). Delete an existing " + block.kind.slice(0, -1) + " or ask the admin to raise your quota.",
    quota: { kind: block.kind, limit: block.limit, usage: block.usage }
  });
}

// rateLimitPerMin override is a per-token ceiling applied at creation.
function clampTokenRateForUser(user, requested) {
  const wanted = Math.max(10, Math.min(60000, Number(requested || 3000) || 3000));
  const ceiling = effectiveQuotas(user, getPlatformSettings()).overrides.rateLimitPerMin;
  return ceiling !== null ? Math.min(wanted, ceiling) : wanted;
}

// 1. LIVENESS, READINESS & HONEST HEALTH
app.get("/health/live", (req, res) => {
  res.status(200).json({ ok: true, alive: true, shuttingDown: isShuttingDown, service: "redrelay-central-hub", version: HUB_VERSION, uptimeSec: Math.floor(process.uptime()) });
});

app.get("/health/ready", (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const leaseStatus = primaryHubLease.getStatus();
  const bootReady = isRelayBootReady();
  const bridgeDegraded = hasDegradedBridges();
  const depsOk = Boolean(hubReadiness.primaryActivated && hubReadiness.bridgeRehydrated && hubReadiness.failoverInitialized && hubReadiness.githubInitialized);
  const ready = dbReady && !isShuttingDown && leaseStatus.valid && bootReady && !bridgeDegraded && depsOk;
  const status = ready
    ? "ready"
    : (isShuttingDown ? "shutting_down" : (!dbReady ? "degraded_db_unavailable" : (!leaseStatus.valid ? "degraded_lease_unavailable" : (bridgeDegraded ? "degraded_bridge_storage" : (!depsOk ? "degraded_activation_incomplete" : "booting")))));
  res.status(ready ? 200 : 503).json({
    ok: ready, ready, status,
    dependencies: {
      mongodb: dbReady ? "connected" : "disconnected",
      leaseHeld: leaseStatus.valid,
      leaseEpoch: leaseStatus.leaseEpoch,
      bootReady,
      bridgeDegraded,
      ...hubReadiness
    },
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

let warnedEmptySponsorAdminAllowlist = false;
function isSponsorAdminUser(userDoc) {
  if (!userDoc) return false;
  if (String(userDoc.role || "").toLowerCase() === "admin") return true;
  // No hardcoded founder fallback: unset/empty env => empty allowlist.
  let raw = "";
  for (const name of ["SUPPORT_ADMIN_USERNAMES", "ADMIN_USERNAMES", "FOUNDER_USERNAME"]) {
    const v = String(process.env[name] || "").trim();
    if (v) { raw = v; break; }
  }
  const allow = new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!allow.size && !warnedEmptySponsorAdminAllowlist) {
    warnedEmptySponsorAdminAllowlist = true;
    console.warn("[Hub] SUPPORT_ADMIN_USERNAMES/ADMIN_USERNAMES/FOUNDER_USERNAME are unset or empty -- sponsor-admin username allowlist is EMPTY (role:admin still applies).");
  }
  return allow.has(String(userDoc.username || "").trim().toLowerCase());
}

// v10.8 (round 010): pure + top-level so it is testable without
// importing the whole server. Sponsor URLs are public, so embedded
// credentials (https://user:pass@host) are rejected outright instead
// of being surfaced on /api/public/sponsor.
function cleanSponsorHttpsUrl(raw) {
  const s = String(raw || "").trim().slice(0, 300);
  if (!s || /your[-_]?handle|example\.com|placeholder/i.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.username || u.password) return "";
    return u.protocol === "https:" ? u.toString() : "";
  } catch { return ""; }
}

app.get("/api/public/sponsor", (_req, res) => {
  const isTrue = (v, defVal) => {
    const s = String(v === undefined || v === "" ? (defVal ? "true" : "false") : v).trim().toLowerCase();
    return s === "true" || s === "1" || s === "yes";
  };
  const cleanHttps = cleanSponsorHttpsUrl;

  const masterEnabled = isTrue(process.env.SPONSOR_ENABLED, true);

  // India UPI toggle + handle
  const rawUpi = String(process.env.SPONSOR_UPI_ID || "").trim().slice(0, 80);
  const upiId = (/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/.test(rawUpi) && !/^yourname@/i.test(rawUpi)) ? rawUpi : "";
  const upiEnabled = masterEnabled && isTrue(process.env.SPONSOR_UPI_ENABLED, Boolean(upiId)) && Boolean(upiId);

  // PayPal toggle + handle (accepts handle or full paypal.me URL)
  const rawPp = String(process.env.SPONSOR_PAYPAL_HANDLE || process.env.SPONSOR_PAYPAL_URL || "").trim().slice(0, 200);
  let ppHandle = "";
  let ppUrl = "";
  if (rawPp && !/your[-_]?handle|example\.com|placeholder/i.test(rawPp)) {
    if (/^https?:\/\//i.test(rawPp)) {
      ppUrl = cleanHttps(rawPp);
      const pm = ppUrl.match(/paypal\.me\/([^/?#]+)/i);
      if (pm) ppHandle = pm[1];
    } else {
      ppHandle = rawPp.replace(/^@+/, "").replace(/[^a-zA-Z0-9._-]/g, "");
      if (ppHandle) ppUrl = "https://paypal.me/" + encodeURIComponent(ppHandle);
    }
  }
  const paypalEnabled = masterEnabled && isTrue(process.env.SPONSOR_PAYPAL_ENABLED, Boolean(ppUrl)) && Boolean(ppUrl);

  // Buy Me a Coffee toggle + URL/handle
  const rawBmc = String(process.env.SPONSOR_BMC_URL || process.env.SPONSOR_BMC_HANDLE || "").trim().slice(0, 260);
  let bmcUrl = "";
  if (rawBmc && !/your[-_]?handle|example\.com|placeholder/i.test(rawBmc)) {
    if (/^https?:\/\//i.test(rawBmc)) bmcUrl = cleanHttps(rawBmc);
    else {
      const bh = rawBmc.replace(/^@+/, "").replace(/[^a-zA-Z0-9._-]/g, "");
      if (bh) bmcUrl = "https://buymeacoffee.com/" + encodeURIComponent(bh);
    }
  }
  const bmcEnabled = masterEnabled && isTrue(process.env.SPONSOR_BMC_ENABLED, Boolean(bmcUrl)) && Boolean(bmcUrl);

  res.json({
    ok: true,
    sponsor: {
      enabled: masterEnabled,
      headline: String(process.env.SPONSOR_HEADLINE || "Buy the creator a coffee").trim().slice(0, 90),
      note: String(process.env.SPONSOR_NOTE || "Built out of necessity by @jackxcreation in Odisha, India. RedRelay has no paywalls—voluntary tips help keep the relay servers online.").trim().slice(0, 260),
      upi: { enabled: upiEnabled, id: upiEnabled ? upiId : "", name: String(process.env.SPONSOR_UPI_NAME || "Chandan Tripathy").trim().slice(0, 60) },
      paypal: { enabled: paypalEnabled, handle: paypalEnabled ? ppHandle : "", url: paypalEnabled ? ppUrl : "" },
      bmc: { enabled: bmcEnabled, url: bmcEnabled ? bmcUrl : "" },
      ghSponsorsUrl: masterEnabled ? cleanHttps(process.env.SPONSOR_GH_URL || "") : "",
      kofiUrl: masterEnabled ? cleanHttps(process.env.SPONSOR_KOFI_URL || "") : "",
      repoUrl: "https://github.com/jackxcreation/REDRELAY"
    }
  });
});

app.post("/api/public/sponsor/utr", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    const ip = extractClientIp(req);
    if (hitRateLimit("sponsor_utr:" + ip, 12, 60 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many submissions recently. Please try again later." });
    }
    const b = req.body || {};
    const amount = Math.round(Number(b.amount || 0));
    if (!Number.isFinite(amount) || amount < 1 || amount > 100000) {
      return res.status(400).json({ ok: false, error: "Invalid tip amount (₹1 – ₹1,00,000)." });
    }
    const utr = String(b.utr || "").trim().slice(0, 36);
    if (utr && !/^[a-zA-Z0-9._-]{6,36}$/.test(utr)) {
      return res.status(400).json({ ok: false, error: "UTR / Reference ID must be 6–36 alphanumeric characters." });
    }
    const supporterName = String(b.supporterName || "").trim().slice(0, 60);
    const note = String(b.note || "").trim().slice(0, 180);
    if (!utr && !supporterName && !note) {
      return res.json({ ok: true, skipped: true });
    }
    const sessInfo = await resolveSessionUser(req).catch(() => null);
    const tipCode = "TIP-" + randomHex(3).toUpperCase();
    const doc = await SponsorTip.create({
      tipCode,
      channel: "upi",
      amount,
      currency: "INR",
      utr,
      supporterName,
      note,
      ownerId: (sessInfo && sessInfo.user && sessInfo.user._id) || null,
      username: (sessInfo && sessInfo.user && sessInfo.user.username) || "",
      ipHash: sha256("rr_tip_ip:" + ip).slice(0, 16),
      status: "pending"
    });

    const tipAlert = {
      code: "SPONSOR_TIP_UTR",
      severity: "info",
      title: "New Coffee Tip (" + tipCode + " · ₹" + amount + ")",
      actor: supporterName || (sessInfo && sessInfo.user && sessInfo.user.username) || "supporter",
      message: (utr ? ("UTR: " + utr + " — ") : "") + (note || "Verify this UPI transfer in your bank/UPI app."),
      fields: { Amount: "INR " + amount, UTR: utr || "Not provided", Name: supporterName || "Anon" },
      tab: "overview"
    };
    sendAdminOpsAlert(tipAlert).catch(() => {});
    try {
      const emBridge = require("./utils/email-bridge");
      if (typeof emBridge.sendAdminEmailAlert === "function") emBridge.sendAdminEmailAlert(tipAlert).catch(() => {});
    } catch {}

    res.json({ ok: true, tipCode: doc.tipCode });
  } catch (err) { safeError(res, err, "Failed to save tip reference"); }
});

app.get("/api/admin/sponsor/tips", requireAuth, async (req, res) => {
  try {
    if (!isSponsorAdminUser(req.user)) return res.status(403).json({ ok: false, error: "Admin access required" });
    const rows = await SponsorTip.find({}).sort({ createdAt: -1 }).limit(100).lean();
    res.json({
      ok: true,
      tips: rows.map((t) => ({
        id: String(t._id), tipCode: t.tipCode, channel: t.channel, amount: t.amount, currency: t.currency,
        utr: t.utr, supporterName: t.supporterName, note: t.note, username: t.username, status: t.status, createdAt: t.createdAt
      }))
    });
  } catch (err) { safeError(res, err, "Failed to load sponsor tips"); }
});

app.post("/api/admin/sponsor/tips/:tipId/status", requireAuth, async (req, res) => {
  try {
    if (!isSponsorAdminUser(req.user)) return res.status(403).json({ ok: false, error: "Admin access required" });
    if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
    const status = String((req.body && req.body.status) || "").trim();
    if (!["pending", "verified", "rejected"].includes(status)) return res.status(400).json({ ok: false, error: "Invalid status" });
    await SponsorTip.updateOne({ _id: req.params.tipId }, { $set: { status } });
    res.json({ ok: true, status });
  } catch (err) { safeError(res, err, "Failed to update tip status"); }
});

app.delete("/api/admin/sponsor/tips/:tipId", requireAuth, async (req, res) => {
  try {
    if (!isSponsorAdminUser(req.user)) return res.status(403).json({ ok: false, error: "Admin access required" });
    if (!mongoose.Types.ObjectId.isValid(req.params.tipId)) return res.status(400).json({ ok: false, error: "Invalid tip ID" });
    await SponsorTip.deleteOne({ _id: req.params.tipId });
    res.json({ ok: true, deleted: true });
  } catch (err) { safeError(res, err, "Failed to delete tip"); }
});

app.get("/api/admin/sponsor/tips/export.csv", requireAuth, async (req, res) => {
  try {
    if (!isSponsorAdminUser(req.user)) return res.status(403).json({ ok: false, error: "Admin access required" });
    const rows = await SponsorTip.find({}).sort({ createdAt: -1 }).limit(500).lean();
    const safeCsv = (v) => {
      let s = String(v ?? "").replace(/\r?\n/g, " ");
      if (/^[ \t]*[=+\-@]/.test(s)) s = "'" + s;
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const header = "TipCode,Channel,Amount,Currency,UTR,Supporter,Note,Status,CreatedAt";
    const lines = rows.map((t) => [t.tipCode, t.channel, t.amount, t.currency, t.utr, t.supporterName || t.username, t.note, t.status, t.createdAt ? new Date(t.createdAt).toISOString() : ""].map(safeCsv).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="redrelay-sponsor-tips.csv"');
    res.send([header].concat(lines).join("\n"));
  } catch (err) { safeError(res, err, "Failed to export sponsor tips CSV"); }
});

app.get("/api/public/sponsor/supporters", async (_req, res) => {
  try {
    const rows = await SponsorTip.find({ status: "verified" })
      .select("supporterName username note createdAt")
      .sort({ createdAt: -1 })
      .limit(24)
      .lean()
      .catch(() => []);
    res.json({
      ok: true,
      supporters: rows.map((r) => ({
        name: String(r.supporterName || (r.username ? ("@" + r.username) : "Anonymous Supporter")).slice(0, 48),
        note: String(r.note || "").slice(0, 140),
        date: r.createdAt
      }))
    });
  } catch (err) { safeError(res, err, "Failed to load supporters"); }
});

app.get("/api/public/status", (_req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const healthy = dbReady && !isShuttingDown;
  res.status(healthy ? 200 : 503).json({
    ok: healthy,
    status: healthy ? "operational" : "degraded",
    dbConnected: dbReady,
    uptimeSec: Math.floor(process.uptime()),
    version: HUB_VERSION,
    timestamp: new Date().toISOString()
  });
});

// Public Ed25519 JWKS endpoint for SDK Direct Peer JWT verification.
app.get(["/.well-known/jwks.json", "/api/public/direct-peer/jwks"], (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  const info = directPeerService.getPublicKeyInfo();
  const jwks = directPeerService.getJwks();
  res.json({
    enabled: info.enabled,
    issuer: info.issuer,
    audience: info.audience,
    keys: jwks.keys
  });
});


app.get("/metrics", (req, res) => {
  const metricsTok = String(process.env.METRICS_TOKEN || "").trim();
  const auth = req.headers.authorization || "";
  const rawProvided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!metricsTok || !rawProvided || !safeEqual(rawProvided, metricsTok)) {
    return res.status(401).type("text/plain").send("Unauthorized (METRICS_TOKEN Bearer required)\n");
  }
  res.status(200).type("text/plain; version=0.0.4").send(renderPrometheusMetrics());
});

// 2. AUTH & SESSIONS
app.get("/api/auth/providers", (req, res) => {
  res.json({
    ok: true,
    github: Boolean(String(process.env.GITHUB_CLIENT_ID || "").trim() && String(process.env.GITHUB_CLIENT_SECRET || "").trim())
  });
});

app.get("/api/auth/me", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  try {
    const r = await resolveSessionUser(req);
    if (!r) return res.json({ ok: true, authenticated: false, user: null });
    // During view-only impersonation the console renders as the target; the
    // impersonation block lets the UI show the read-only banner + stop button.
    const impersonating = Boolean(req.impersonation && req.impersonationTarget && req.founderUser
      && String(r.user._id) === String(req.founderUser._id));
    const effectiveUser = impersonating ? req.impersonationTarget : r.user;
    const pm = (effectiveUser.profileMeta && typeof effectiveUser.profileMeta === "object") ? effectiveUser.profileMeta : {};
    const pr = (effectiveUser.preferences && typeof effectiveUser.preferences === "object") ? effectiveUser.preferences : {};
    const ga = (effectiveUser.githubAuth && typeof effectiveUser.githubAuth === "object") ? effectiveUser.githubAuth : {};
    res.json({ ok: true, authenticated: true, impersonation: impersonating ? req.impersonation : { active: false }, user: { id: String(effectiveUser._id), username: effectiveUser.username, email: effectiveUser.email, isAdmin: impersonating ? false : isSupportAdmin(effectiveUser), ...(impersonating ? {} : (isFounderEligible(effectiveUser) ? { isFounderEligible: true } : {})), githubAuth: { connected: Boolean(ga.connected), username: ga.username || "", avatarUrl: ga.avatarUrl || "" }, profileMeta: { displayName: pm.displayName || "", avatarStyle: pm.avatarStyle || "crimson", avatarEmblem: pm.avatarEmblem || "initials" }, preferences: { theme: pr.theme || "dark", accent: pr.accent || "coral", glassFx: pr.glassFx || "full" } } });
  } catch (err) { safeError(res, err); }
});

const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "system", "support", "help", "redrelay",
  "founder", "staff", "moderator", "mod", "official", "security", "billing",
  "api", "console", "dashboard", "login", "signup", "logout", "pair", "health", "null", "undefined",
  "jack09"
]);
const usernameCheckCache = new Map(); // username -> { available, expMs }

app.get("/api/auth/check-username", async (req, res) => {
  try {
    if (hitRateLimit("uname_chk:" + extractClientIp(req), 60, 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Slow down — too many availability checks." });
    }
    const username = String(req.query.username || "").trim().toLowerCase();
    if (!/^[a-z0-9_-]{3,24}$/.test(username)) {
      return res.json({ ok: true, username, available: false, reason: "invalid", message: "Use 3–24 chars (a-z, 0-9, _ or -).", suggestions: [] });
    }
    if (RESERVED_USERNAMES.has(username)) {
      return res.json({ ok: true, username, available: false, reason: "reserved", message: "This username is reserved.", suggestions: [] });
    }

    const now = Date.now();
    const cached = usernameCheckCache.get(username);
    if (cached && cached.expMs > now && cached.available) {
      return res.json({ ok: true, username, available: true, reason: "available", cached: true, suggestions: [] });
    }

    const exists = Boolean(await User.exists({ username }));
    if (usernameCheckCache.size > 1000) usernameCheckCache.clear();
    usernameCheckCache.set(username, { available: !exists, expMs: now + 5000 });

    if (!exists) {
      return res.json({ ok: true, username, available: true, reason: "available", suggestions: [] });
    }

    // Build 3 instant verified suggestions in 1 indexed $in query
    const base = username.slice(0, 18);
    const suffixes = ["_dev", "_io", "_hq", "_" + ((now % 89) + 10), String((now % 899) + 100), "_01"];
    const pool = suffixes
      .map((sf) => (base + sf).slice(0, 24))
      .filter((c) => /^[a-z0-9_-]{3,24}$/.test(c) && !RESERVED_USERNAMES.has(c));
    const takenDocs = await User.find({ username: { $in: pool } }).select("username").lean().catch(() => []);
    const takenSet = new Set(takenDocs.map((d) => d.username));
    const suggestions = pool.filter((c) => !takenSet.has(c)).slice(0, 3);

    return res.json({ ok: true, username, available: false, reason: "taken", message: "@" + username + " is already taken.", suggestions });
  } catch (err) { safeError(res, err, "Username check failed"); }
});

app.post("/api/auth/signup", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    if (hitRateLimit("signup:" + extractClientIp(req), 10, 15 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many signup attempts." });
    const username = String(req.body.username || "").trim().toLowerCase(), email = String(req.body.email || "").trim().toLowerCase(), password = String(req.body.password || "");
    if (!/^[a-z0-9_-]{3,24}$/.test(username)) return res.status(400).json({ ok: false, error: "Username must be 3-24 chars (a-z, 0-9, _, -)." });
    if (RESERVED_USERNAMES.has(username)) return res.status(400).json({ ok: false, error: "This username is reserved. Please choose another." });
    if (getPlatformSettings().signupsDisabled) return res.status(403).json({ ok: false, error: "New account registrations are temporarily paused." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: "Valid email required." });
    if (password.length < 8 || password.length > 128) return res.status(400).json({ ok: false, error: "Password must be 8-128 characters." });
    if (await User.findOne({ $or: [{ username }, { email }] }).lean()) return res.status(409).json({ ok: false, error: "Username or email already registered." });
    usernameCheckCache.delete(username);
    const { salt, hash } = await hashPasswordAsync(password);
    const ip = extractClientIp(req);
    const user = await User.create({ username, email, passwordSalt: salt, passwordHash: hash, loginCount: 1, lastLoginAt: new Date(), lastLoginIp: ip, passwordUpdatedAt: new Date(), legalAcceptedAt: new Date(), legalVersion: "2026-12" });
    const rawTok = randomHex(32);
    await Session.create({ tokenHash: hmacTokenHash(rawTok), userId: user._id, ip, userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 120), status: "active", lastActiveAt: new Date(), expiresAt: new Date(Date.now() + SESSION_TTL_MS) });
    recordAuditLog({ ownerId: user._id, category: "AUTH", action: "user_signup", level: "info", actor: user.username, ip, correlationId: req.correlationId, message: "New user account registered (" + user.email + ")" });
    const signupAlertPayload = { code: "USER_SIGNUP", severity: "info", title: "New RedRelay Account Registered", actor: user.username, message: "New user signed up via Email (" + user.email + ").", fields: { Method: "Email", IP: ip }, tab: "logs" };
    sendAdminOpsAlert(signupAlertPayload).catch(() => {});
    sendAdminEmailAlert(signupAlertPayload).catch(() => {});
    if (isEmailBridgeConfigured() && user.email) {
      const suOtp = String(crypto.randomInt(100000, 1000000));
      const suExp = new Date(Date.now() + 10 * 60 * 1000);
      User.updateOne({ _id: user._id }, { $set: { emailVerification: { pendingEmail: user.email, codeHash: otpHash("rr_email_otp", user._id, user.email, suOtp), expiresAt: suExp.toISOString(), sentAt: new Date().toISOString(), attempts: 0 } } }).catch(() => {});
      sendEmailVerificationCode({ toEmail: user.email, username: user.username, code: suOtp, expiresMinutes: 10 }).catch(() => {});
    }
    setSessionCookie(req, res, rawTok, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ ok: true, user: { id: String(user._id), username: user.username, email: user.email } });
  } catch (err) { safeError(res, err, "Signup failed"); }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    const ip = extractClientIp(req);
    if (hitRateLimit("login:" + ip, 8, 5 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many login attempts. Wait 5 minutes." });
    const identifier = String(req.body.identifier || "").trim().toLowerCase().slice(0, 254), password = String(req.body.password || "");
    // Per-account failure bucket (failure-only, so a victim is not locked
    // out by successful logins): distributed credential stuffing against
    // one account no longer bypasses the IP limit.
    const acctKey = "login_acct:" + sha256(identifier).slice(0, 32);
    if (peekRateLimit(acctKey, 20)) return res.status(429).json({ ok: false, error: "Too many failed login attempts for this account. Wait 15 minutes." });
    const user = identifier ? await User.findOne({ $or: [{ email: identifier }, { username: identifier }] }).lean() : null;
    const passOk = password.length <= 1024 && user ? await verifyPasswordAsync(password, user.passwordSalt, user.passwordHash) : await verifyDummyPasswordAsync(password.slice(0, 1024));
    if (!user || !passOk) {
      recordRateHit(acctKey, 15 * 60 * 1000);
      recordAuditLog({ ownerId: user ? user._id : null, category: "AUTH", action: "login_failed", level: "warn", actor: identifier, ip, correlationId: req.correlationId, message: "Failed login attempt for " + identifier });
      recordErrorLog({ ownerId: user ? user._id : null, correlationId: req.correlationId, source: "auth", statusCode: 401, code: "AUTH_INVALID_CRED", message: "Invalid login credentials for " + identifier, path: req.originalUrl, method: req.method, ip });
      return res.status(401).json({ ok: false, error: "Invalid credentials." });
    }
    if (user.suspended) return res.status(403).json({ ok: false, error: "Account suspended. Contact support." });
    const rawTok = randomHex(32);
    await Promise.all([
      Session.create({ tokenHash: hmacTokenHash(rawTok), userId: user._id, ip, userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 120), status: "active", lastActiveAt: new Date(), expiresAt: new Date(Date.now() + SESSION_TTL_MS) }),
      User.updateOne({ _id: user._id }, { $set: Object.assign({ lastLoginAt: new Date(), lastLoginIp: ip }, req.body && req.body.acceptedTerms ? { legalAcceptedAt: new Date(), legalVersion: "2026-12" } : {}), $inc: { loginCount: 1 } })
    ]);
    recordAuditLog({ ownerId: user._id, category: "SESSION", action: "user_login", level: "info", actor: user.username, ip, correlationId: req.correlationId, message: "User signed in from " + ip });
    setSessionCookie(req, res, rawTok, Math.floor(SESSION_TTL_MS / 1000));
    res.json({ ok: true, user: { id: String(user._id), username: user.username, email: user.email } });
  } catch (err) { safeError(res, err, "Login failed"); }
});

app.post("/api/auth/logout", async (req, res) => {
  try {
    const c = parseCookies(req);
    if (c[COOKIE_NAME]) await Session.deleteMany({ tokenHash: { $in: getCandidateTokenHashes(c[COOKIE_NAME]) } }).catch(() => {});
    setSessionCookie(req, res, "", 0);
    await revokeVaultCookieForRequest(req, res);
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
    else if (typeof req.body.sessionId === "string" && /^[0-9a-f]{24}$/i.test(req.body.sessionId) && req.body.sessionId !== String(req.sessionId)) {
      await Session.deleteOne({ _id: req.body.sessionId, userId: req.user._id });
    }
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  try {
    if (hitRateLimit("pw_change:" + String(req.user._id), 10, 15 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many password change attempts. Wait 15 minutes." });
    const curPw = String(req.body.currentPassword || ""), newPw = String(req.body.newPassword || "");
    if (newPw.length < 8 || newPw.length > 128) return res.status(400).json({ ok: false, error: "New password must be 8-128 characters." });
    if (!(await verifyPasswordAsync(curPw, req.user.passwordSalt, req.user.passwordHash))) return res.status(401).json({ ok: false, error: "Current password is incorrect." });
    const { salt, hash } = await hashPasswordAsync(newPw);
    await User.updateOne({ _id: req.user._id }, { $set: { passwordSalt: salt, passwordHash: hash, passwordUpdatedAt: new Date() } });
    await Session.deleteMany({ userId: req.user._id, _id: { $ne: req.sessionId } });
    recordAuditLog({ ownerId: req.user._id, category: "PASSWORD", action: "account_password_changed", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Account password updated & other sessions revoked" });
    dispatchUserIntegrations(req.user._id, { code: "SECURITY_PASSWORD_CHANGED", severity: "warn", title: "Account Password Changed", actor: req.user.username, message: "Your RedRelay account password was updated and all other browser sessions were logged out.", fields: { IP: extractClientIp(req) }, tab: "settings" }).catch(() => {});
    res.json({ ok: true, message: "Account password updated & other sessions logged out!" });
  } catch (err) { safeError(res, err); }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    const ip = extractClientIp(req);
    if (hitRateLimit("pw_forgot:" + ip, 5, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many password reset requests. Wait 15 minutes." });
    }
    const identifier = String((req.body && req.body.identifier) || "").trim().toLowerCase().slice(0, 254);
    if (!identifier) return res.status(400).json({ ok: false, error: "Enter your username or email address." });
    const acctLimited = hitRateLimit("pw_forgot_acct:" + sha256(identifier).slice(0, 32), 5, 60 * 60 * 1000);

    const genericMsg = "If an account matches that username or email, a 6-digit password reset code has been sent (valid for 10 minutes).";
    if (acctLimited) return res.json({ ok: true, message: genericMsg });
    const user = await User.findOne({ $or: [{ email: identifier }, { username: identifier }] }).lean();
    if (!user || user.suspended) {
      return res.json({ ok: true, message: genericMsg });
    }

    const prev = (user.passwordReset && typeof user.passwordReset === "object") ? user.passwordReset : {};
    if (prev.sentAt && Date.now() - new Date(prev.sentAt).getTime() < 60 * 1000) {
      return res.json({ ok: true, message: genericMsg });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const codeHash = otpHash("rr_pw_reset", user._id, "", otp);
    await User.updateOne(
      { _id: user._id },
      { $set: { passwordReset: { codeHash, expiresAt, sentAt: new Date().toISOString(), attempts: 0, ip } } }
    );

    const tasks = [];
    if (isEmailBridgeConfigured() && user.email) {
      tasks.push(sendEmailAlert({
        channel: "password_reset",
        severity: "warn",
        code: "SECURITY_PASSWORD_RESET_OTP",
        to: user.email,
        actor: user.username,
        title: "RedRelay Password Reset Code",
        subject: "[RedRelay] Your 6-digit password reset code: " + otp,
        message: "Use the 6-digit verification code below to reset your RedRelay account password. This code expires in 10 minutes. If you did not request this, you can safely ignore this email.",
        fields: { ResetCode: otp, Username: "@" + user.username, ExpiresIn: "10 minutes", RequestedFromIP: ip }
      }).catch(() => {}));
    }
    if (user.integrations && user.integrations.telegram && user.integrations.telegram.connected) {
      tasks.push(sendUserTelegramAlert(user._id, {
        code: "SECURITY_PASSWORD_RESET_OTP",
        severity: "warn",
        title: "Password Reset OTP Requested",
        actor: user.username,
        message: "Your 6-digit RedRelay password reset code is: " + otp + " (valid for 10 minutes).",
        fields: { OTP: otp, IP: ip }
      }).catch(() => {}));
    }
    await Promise.allSettled(tasks);
    recordAuditLog({ ownerId: user._id, category: "PASSWORD", action: "password_reset_requested", level: "info", actor: user.username, ip, correlationId: req.correlationId, message: "Password reset 6-digit OTP issued" });
    return res.json({ ok: true, message: genericMsg });
  } catch (err) { safeError(res, err, "Password reset request failed"); }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    if (req.headers["x-requested-with"] !== "RedRelayUI") return res.status(403).json({ ok: false, error: "CSRF header missing" });
    const ip = extractClientIp(req);
    if (hitRateLimit("pw_reset_apply:" + ip, 10, 15 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many reset attempts. Wait 15 minutes." });
    }
    const identifier = String((req.body && req.body.identifier) || "").trim().toLowerCase();
    const code = String((req.body && req.body.code) || "").trim();
    const newPassword = String((req.body && req.body.newPassword) || "");
    if (!identifier || !/^\d{6}$/.test(code)) return res.status(400).json({ ok: false, error: "Valid username/email and 6-digit code are required." });
    if (newPassword.length < 8 || newPassword.length > 128) return res.status(400).json({ ok: false, error: "New password must be 8-128 characters." });

    const user = await User.findOne({ $or: [{ email: identifier }, { username: identifier }] }).lean();
    const pr = user && user.passwordReset && typeof user.passwordReset === "object" ? user.passwordReset : null;
    if (!user || user.suspended || !pr || !pr.codeHash || !pr.expiresAt) {
      return res.status(400).json({ ok: false, error: "Invalid or expired reset code." });
    }
    if (Date.now() > new Date(pr.expiresAt).getTime() || Number(pr.attempts || 0) >= 5) {
      await User.updateOne({ _id: user._id }, { $set: { passwordReset: {} } }).catch(() => {});
      return res.status(400).json({ ok: false, error: "Reset code expired or exceeded attempts. Please request a new code." });
    }

    // Atomic attempt claim: parallel guesses cannot all pass the <5 check,
    // and the code is consumed atomically before the password changes so
    // it cannot be replayed by a concurrent request.
    const claimed = await User.findOneAndUpdate(
      { _id: user._id, "passwordReset.codeHash": pr.codeHash, "passwordReset.attempts": { $lt: 5 } },
      { $inc: { "passwordReset.attempts": 1 } }, { new: true }
    ).lean();
    if (!claimed) return res.status(400).json({ ok: false, error: "Reset code expired or exceeded attempts. Please request a new code." });
    if (!otpMatches("rr_pw_reset", user._id, "", code, pr.codeHash)) {
      return res.status(400).json({ ok: false, error: "Invalid 6-digit reset code." });
    }
    const consumed = await User.updateOne(
      { _id: user._id, "passwordReset.codeHash": pr.codeHash },
      { $set: { passwordReset: {} } }
    );
    if (!consumed || consumed.modifiedCount !== 1) {
      return res.status(400).json({ ok: false, error: "Invalid or expired reset code." });
    }
    const { salt, hash } = await hashPasswordAsync(newPassword);
    await Promise.all([
      User.updateOne({ _id: user._id }, { $set: { passwordSalt: salt, passwordHash: hash, passwordUpdatedAt: new Date() } }),
      Session.deleteMany({ userId: user._id })
    ]);
    recordAuditLog({ ownerId: user._id, category: "PASSWORD", action: "password_reset_completed", level: "warn", actor: user.username, ip, correlationId: req.correlationId, message: "Password reset completed via 6-digit OTP; all sessions revoked" });
    dispatchUserIntegrations(user._id, { code: "SECURITY_PASSWORD_RESET", severity: "warn", title: "Account Password Reset Completed", actor: user.username, message: "Your RedRelay password was reset via 6-digit OTP and all active browser sessions were signed out.", fields: { IP: ip }, tab: "settings" }).catch(() => {});
    return res.json({ ok: true, message: "Password reset successful! You can now sign in with your new password." });
  } catch (err) { safeError(res, err, "Password reset failed"); }
});

app.post("/api/auth/delete-account", requireAuth, async (req, res) => {
  try {
    const ip = extractClientIp(req);
    const confirmUsername = String((req.body && req.body.confirmUsername) || "").trim().toLowerCase();
    const password = String((req.body && req.body.password) || "");
    if (isSupportAdmin(req.user)) {
      return res.status(403).json({ ok: false, error: "Founder/Admin account self-deletion is protected to prevent platform lockout." });
    }
    if (!confirmUsername || confirmUsername !== req.user.username) {
      return res.status(400).json({ ok: false, error: "Type your exact username to confirm permanent account deletion." });
    }
    const passOk = await verifyPasswordAsync(password, req.user.passwordSalt, req.user.passwordHash);
    if (!passOk) {
      return res.status(401).json({ ok: false, error: "Current password is incorrect." });
    }

    const uid = req.user._id;
    const uname = req.user.username;
    const uNodes = await Node.find({ ownerId: uid }).select("nodeId").lean();
    for (const n of uNodes) {
      revokeNodeClientSessions(n.nodeId, "Account deleted by owner");
      disconnectNode(n.nodeId, 4003, "Account deleted by owner");
    }
    const modelsAll = require("./models");
    const delJobs = [
      Session.deleteMany({ userId: uid }),
      Node.deleteMany({ ownerId: uid }),
      ApiToken.deleteMany({ ownerId: uid }),
      DatabaseRecord.deleteMany({ ownerId: uid }),
      SystemConfig.deleteMany({ ownerId: uid }),
      Alert.deleteMany({ ownerId: uid }),
      NodeSnapshot.deleteMany({ ownerId: uid }),
      GithubWorkflowRun.deleteMany({ ownerId: uid }),
      User.deleteOne({ _id: uid })
    ];
    if (modelsAll.NodeSnapshotChunk) delJobs.push(modelsAll.NodeSnapshotChunk.deleteMany({ ownerId: uid }));
    if (modelsAll.NodeSnapshotManifest) delJobs.push(modelsAll.NodeSnapshotManifest.deleteMany({ ownerId: uid }));
    if (modelsAll.AdminVaultSession) delJobs.push(modelsAll.AdminVaultSession.deleteMany({ userId: uid }));
    if (modelsAll.DbRegistry) delJobs.push(modelsAll.DbRegistry.deleteMany({ ownerId: uid }));
    if (modelsAll.DbSwitchSchedule) delJobs.push(modelsAll.DbSwitchSchedule.deleteMany({ ownerId: uid }));
    await Promise.all(delJobs);
    invalidateAuthCache();
    setSessionCookie(req, res, "", 0);
    recordAuditLog({ category: "AUTH", action: "user_self_deleted", level: "warn", actor: uname, ip, correlationId: req.correlationId, message: "User @" + uname + " permanently self-deleted account and all linked hub data" });
    return res.json({ ok: true, deleted: true, message: "Account permanently deleted." });
  } catch (err) { safeError(res, err, "Account deletion failed"); }
});

const SUPPORTED_LANGUAGES = Object.freeze(["en", "hi", "es", "fr", "de", "pt", "ar", "ja", "ko", "zh", "ru", "id", "tr", "sw"]);

function isValidTimeZone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return false;
  if (tz.trim().toLowerCase() === "auto") return true;
  if (tz.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

function sanitizeUserPreferences(raw, existing) {
  const base = Object.assign({
    defaultConsistency: "strong",
    theme: "dark",
    accent: "coral",
    glassFx: "full",
    cardTilt: true,
    pointerSpotlight: true,
    buttonRipple: true,
    tabAnimations: true,
    compactDensity: false,
    autoStreamSse: true,
    showOnboarding: true,
    language: "en",
    timezone: "auto"
  }, existing && typeof existing === "object" ? existing : {});
  const src = (raw && typeof raw === "object") ? raw : {};
  if (src.defaultConsistency === "strong" || src.defaultConsistency === "eventual") base.defaultConsistency = src.defaultConsistency;
  if (src.theme === "dark" || src.theme === "light") base.theme = src.theme;
  if (["coral", "cyan", "emerald", "violet", "amber"].includes(src.accent)) base.accent = src.accent;
  if (src.glassFx === "full" || src.glassFx === "lite") base.glassFx = src.glassFx;
  if (typeof src.language === "string") {
    const lang = src.language.trim().toLowerCase().split("-")[0];
    if (SUPPORTED_LANGUAGES.includes(lang)) base.language = lang;
  }
  if (typeof src.timezone === "string" && isValidTimeZone(src.timezone)) {
    const tz = src.timezone.trim();
    base.timezone = tz.toLowerCase() === "auto" ? "auto" : tz;
  }
  for (const bk of ["cardTilt", "pointerSpotlight", "buttonRipple", "tabAnimations", "compactDensity", "autoStreamSse", "showOnboarding"]) {
    if (typeof src[bk] === "boolean") base[bk] = src[bk];
  }
  return base;
}

app.get("/api/user/preferences", requireAuth, async (req, res) => {
  try {
    const u = await User.findById(req.user._id).select("username email loginCount lastLoginAt createdAt preferences").lean();
    res.json({
      ok: true,
      preferences: sanitizeUserPreferences({}, u && u.preferences),
      account: u ? { username: u.username, email: u.email, loginCount: u.loginCount || 1, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt } : null
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/user/preferences", requireAuth, async (req, res) => {
  try {
    const u = await User.findById(req.user._id).select("preferences").lean();
    const merged = sanitizeUserPreferences(req.body || {}, u && u.preferences);
    await User.updateOne({ _id: req.user._id }, { $set: { preferences: merged } });
    recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "user_preferences_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Updated workspace preferences (theme=" + merged.theme + ", accent=" + merged.accent + ", fx=" + merged.glassFx + ", lang=" + merged.language + ", tz=" + merged.timezone + ")" });
    res.json({ ok: true, preferences: merged });
  } catch (err) { safeError(res, err); }
});

app.patch("/api/auth/preferences", requireAuth, async (req, res) => {
  try {
    const u = await User.findById(req.user._id).select("preferences").lean();
    const merged = sanitizeUserPreferences(req.body || {}, u && u.preferences);
    await User.updateOne({ _id: req.user._id }, { $set: { preferences: merged } });
    recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "user_preferences_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Updated auth preferences (lang=" + merged.language + ", tz=" + merged.timezone + ")" });
    res.json({ ok: true, preferences: merged });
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
    const deviceFingerprint = normalizeDeviceFingerprint(req.body.deviceFingerprint);
    const pairingId = "pair_" + randomHex(12), pairCode = generatePairCode(), pollSecret = randomHex(24);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const safeProfile = req.body.profile && typeof req.body.profile === "object" && Buffer.byteLength(JSON.stringify(req.body.profile), "utf8") <= 8192 ? req.body.profile : {};
    const safeTel = req.body.initialTelemetry && typeof req.body.initialTelemetry === "object" && Buffer.byteLength(JSON.stringify(req.body.initialTelemetry), "utf8") <= 16384 ? req.body.initialTelemetry : null;
    await PairingSession.create({ pairingId, pairCode, pollSecretHash: hmacTokenHash(pollSecret), deviceId, deviceFingerprint, deviceName, profile: safeProfile, initialTelemetry: safeTel, status: "pending", expiresAt });
    const base = getBaseUrl(req);
    res.json({ ok: true, pairingId, pairCode, pollSecret, verifyUrl: base + "/pair?code=" + encodeURIComponent(pairCode), expiresAt });
  } catch (err) { safeError(res, err, "Failed to initialize pairing"); }
});

app.get("/api/pair/poll/:pairingId", async (req, res) => {
  try {
    if (hitRateLimit("pair_poll:" + extractClientIp(req) + ":" + String(req.params.pairingId).slice(0, 40), 120, 10 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many pairing polls." });
    }
    const secret = String(req.headers["x-poll-secret"] || req.query.secret || ""), now = new Date();
    const consumed = await PairingSession.findOneAndUpdate(
      { pairingId: req.params.pairingId, pollSecretHash: { $in: getCandidateTokenHashes(secret) }, status: "approved", approvedNodeSecretEnc: { $ne: null }, expiresAt: { $gt: now } },
      { $set: { approvedNodeSecretEnc: null } }, { returnDocument: "before" }
    ).lean();
    if (consumed && consumed.approvedNodeSecretEnc) {
      const plainSecret = decryptSecret(consumed.approvedNodeSecretEnc, "pair-node-secret");
      if (!plainSecret) return res.status(500).json({ ok: false, error: "Secret decryption failed" });
      return res.json({ ok: true, status: "approved", reclaimed: Boolean(consumed.approvedReclaimed), nodeId: consumed.approvedNodeId, nodeName: consumed.approvedNodeName, ownerUsername: consumed.approvedOwnerUsername, nodeSecret: plainSecret, wsUrl: getBaseUrl(req).replace(/^http/i, "ws") + "/_agent/uplink" });
    }
    const sess = await PairingSession.findOne({ pairingId: req.params.pairingId }).lean();
    if (!sess || sess.expiresAt <= now) return res.json({ ok: true, status: "expired" });
    if (!getCandidateTokenHashes(secret).some((h) => safeEqual(h, sess.pollSecretHash))) return res.status(403).json({ ok: false, error: "Invalid poll secret" });
    return res.json({ ok: true, status: sess.status === "approved" ? "expired" : sess.status });
  } catch (err) { safeError(res, err); }
});

app.get("/api/pair/details/:pairCode", requireAuth, async (req, res) => {
  try {
    if (hitRateLimit("pair_code:" + String(req.user._id), 30, 10 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many pairing code attempts." });
    const code = String(req.params.pairCode || "").trim().toUpperCase();
    const sess = await PairingSession.findOne({ pairCode: code, expiresAt: { $gt: new Date() } }).lean();
    if (!sess) return res.status(404).json({ ok: false, error: "Pairing code expired or invalid." });
    res.json({ ok: true, pairCode: sess.pairCode, status: sess.status, deviceId: sess.deviceId, deviceName: sess.deviceName, profile: sess.profile, initialTelemetry: sess.initialTelemetry });
  } catch (err) { safeError(res, err); }
});

app.post("/api/pair/approve", requireAuth, async (req, res) => {
  if (hitRateLimit("pair_code:" + String(req.user._id), 30, 10 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many pairing code attempts." });
  const code = String(req.body.pairCode || "").trim().toUpperCase(), customName = String(req.body.nodeName || "").trim().slice(0, 48), customRedisPass = String(req.body.redisPassword || "").trim();
  let reserved = null;
  try {
    reserved = await PairingSession.findOneAndUpdate({ pairCode: code, status: "pending", expiresAt: { $gt: new Date() } }, { $set: { status: "approving" } }, { returnDocument: "after" });
    if (!reserved) {
      const existing = await PairingSession.findOne({ pairCode: code, expiresAt: { $gt: new Date() } }).lean();
      return res.status(existing ? 409 : 404).json({ ok: false, error: existing ? ("Pairing request is already " + existing.status + ".") : "Pairing request expired or invalid." });
    }

    const nodeName = customName || reserved.deviceName || "Android Node";
    const rawNodeSecret = "rrs_" + randomHex(28), nodeSecretHash = hmacTokenHash(rawNodeSecret);
    const effectiveFp = normalizeDeviceFingerprint(req.body.deviceFingerprint || reserved.deviceFingerprint);
    const lookupRes = await findNodeForAutoReclaim({ NodeModel: Node, ownerId: req.user._id, deviceId: reserved.deviceId, deviceFingerprint: effectiveFp });
    let node = lookupRes.node, reclaimed = lookupRes.reclaimed, generatedMasterPass = null, oldMasterHash = node ? node.masterPasswordHash : null;

    if (!node || node.revoked) {
      const block = await quotaBlock(req.user, "nodes");
      if (block) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return quotaExceeded(res, block); }
    }

    if (customRedisPass) {
      if (hitRateLimit("secret_set:" + String(req.user._id), 10, 5 * 60 * 1000)) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return res.status(429).json({ ok: false, error: "Too many secret updates. Wait 5 minutes." }); }
      if (!hasSufficientEntropy(customRedisPass, 24, 8)) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return res.status(400).json({ ok: false, error: "Custom REDIS_PASSWORD must be >= 24 high-entropy chars (or leave blank to auto-generate)." }); }
      if (await isHashAlreadyTaken(hmacTokenHash(customRedisPass), node ? node.nodeId : null)) { await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }); return res.status(400).json({ ok: false, error: "Secret rejected by security policy. Leave blank to auto-generate a cryptographic secret." }); }
      generatedMasterPass = customRedisPass;
    }

    if (node) {
      disconnectNode(node.nodeId, 4410, reclaimed ? "Device reclaimed on reinstall" : "Device re-paired");
      node.deviceId = reserved.deviceId;
      if (effectiveFp) node.deviceFingerprint = effectiveFp;
      node.nodeName = nodeName; node.nodeSecretHash = nodeSecretHash; node.revoked = false; node.profile = reserved.profile || node.profile;
      node.lastSeenAt = new Date();
      if (reserved.initialTelemetry) node.lastTelemetry = reserved.initialTelemetry;
      if (generatedMasterPass) { node.masterPasswordHash = hmacTokenHash(generatedMasterPass); node.masterPasswordHint = maskSecretHint(generatedMasterPass); }
      else if (!node.masterPasswordHash) { generatedMasterPass = randomHex(24); node.masterPasswordHash = hmacTokenHash(generatedMasterPass); node.masterPasswordHint = maskSecretHint(generatedMasterPass); }
      await node.save();
      if (generatedMasterPass && oldMasterHash && oldMasterHash !== node.masterPasswordHash) revokeTokenSessions(oldMasterHash, "Master password rotated during re-pair");
    } else {
      const mp = generatedMasterPass || randomHex(24); generatedMasterPass = mp;
      node = await Node.create({ nodeId: "nd_" + randomHex(8), ownerId: req.user._id, deviceId: reserved.deviceId, deviceFingerprint: effectiveFp, nodeName, nodeSecretHash, masterPasswordHash: hmacTokenHash(mp), masterPasswordHint: maskSecretHint(mp), profile: reserved.profile || {}, lastTelemetry: reserved.initialTelemetry || null, status: "offline" });
    }

    reserved.status = "approved"; reserved.approvedNodeId = node.nodeId; reserved.approvedNodeName = node.nodeName;
    reserved.approvedOwnerUsername = req.user.username; reserved.approvedNodeSecretEnc = encryptSecret(rawNodeSecret, "pair-node-secret");
    reserved.approvedReclaimed = Boolean(reclaimed);
    await reserved.save(); invalidateAuthCache();
    syncDatabaseRecord({ ownerId: req.user._id, nodeId: node.nodeId, dbIndex: 0, name: "Default Primary", desc: "Main Redis database", color: "#00e599" });
    recordAuditLog({ ownerId: req.user._id, nodeId: node.nodeId, category: "DEVICE", action: reclaimed ? "device_reclaimed" : "device_paired", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: (reclaimed ? "Edge node auto-reclaimed via fingerprint: " : "Edge node approved & linked: ") + node.nodeName + " (" + node.nodeId + ")" });
    const pairAlert = { nodeId: node.nodeId, nodeName: node.nodeName, code: "DEVICE_PAIRED", severity: "info", title: "New Edge Node Linked", actor: req.user.username, message: "Edge node " + node.nodeName + " (" + node.nodeId + ") was approved and linked to your workspace.", fields: { IP: extractClientIp(req) }, tab: "devices" };
    dispatchUserIntegrations(req.user._id, pairAlert).catch(() => {});
    sendAdminOpsAlert(pairAlert).catch(() => {});
    sendAdminEmailAlert(pairAlert).catch(() => {});
    const connUri = generatedMasterPass ? buildConnectionUri({ baseUrl: getBaseUrl(req), secret: generatedMasterPass, db: 0, nodeId: node.nodeId, app: "admin" }) : null;
    res.json({ ok: true, reclaimed: Boolean(reclaimed), nodeId: node.nodeId, nodeName: node.nodeName, redisPassword: generatedMasterPass, connectionUri: connUri, envLine: connUri ? ("REDRELAY_URI=" + connUri) : null });
  } catch (err) {
    if (reserved && reserved.status === "approving") await PairingSession.updateOne({ _id: reserved._id, status: "approving" }, { $set: { status: "pending" } }).catch(() => {});
    safeError(res, err, "Failed to approve device");
  }
});

app.post("/api/pair/defer", requireAuth, async (req, res) => {
  try { await PairingSession.updateOne({ pairCode: String(req.body.pairCode || "").trim().toUpperCase(), status: "pending" }, { $set: { status: "deferred" } }); res.json({ ok: true }); }
  catch (err) { safeError(res, err); }
});

app.post("/api/pair/reject", requireAuth, async (req, res) => {
  try {
    await PairingSession.updateOne(
      { pairCode: String(req.body.pairCode || "").trim().toUpperCase(), status: { $in: ["pending", "approving"] } },
      { $set: { status: "rejected" } }
    );
    res.json({ ok: true, status: "rejected" });
  } catch (err) { safeError(res, err); }
});

app.post("/api/agent/unlink", async (req, res) => {
  try {
    const nodeId = String(req.headers["x-node-id"] || "").trim(), nodeSecret = String(req.headers["x-node-secret"] || "").trim(), deviceId = String(req.headers["x-device-id"] || "").trim();
    if (!nodeId || !nodeSecret || !deviceId) return res.status(401).json({ ok: false, error: "Unauthorized" });
    const nodeDoc = await Node.findOne({ nodeId }).lean();
    if (!nodeDoc || nodeDoc.deviceId !== deviceId || !getCandidateTokenHashes(nodeSecret).some((h) => safeEqual(h, nodeDoc.nodeSecretHash))) return res.status(401).json({ ok: false, error: "Invalid node credentials" });
    unregisterCloudKeepAlive(nodeId); disconnectNode(nodeId, 4401, "Unlinked by device CLI"); revokeNodeClientSessions(nodeId, "Node unlinked");
    // DB Registry: DB entities + tokens survive node deletion (DBs become
    // unassigned; same URI works again once assigned to another node).
    await getDbRegistryService().onNodeDeleted(nodeDoc.ownerId, nodeId, "agent").catch(() => {});
    await Promise.all([Node.deleteOne({ nodeId }), DatabaseRecord.deleteMany({ nodeId }), SystemConfig.deleteMany({ nodeId }), Alert.deleteMany({ nodeId })]);
    recordAuditLog({ ownerId: nodeDoc.ownerId, nodeId, category: "DEVICE", action: "device_unlinked_cli", level: "warn", actor: "agent", ip: extractClientIp(req), message: "Edge node unlinked from CLI (" + nodeId + ")" });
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

// 3B. RENDER CLOUD HEADLESS AUTO-PAIRING & KEEP-ALIVE ENDPOINTS
app.get("/api/cloud/key", requireAuth, async (req, res) => {
  try {
    const u = await User.findById(req.user._id).lean();
    res.json({
      ok: true,
      hasKey: Boolean(u && u.cloudBootstrapKeyHash),
      hint: (u && u.cloudBootstrapKeyHint) || "",
      hubUrl: getBaseUrl(req)
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/cloud/key", requireAuth, async (req, res) => {
  try {
    const rawKey = "rrk_" + randomHex(24);
    const hash = hmacTokenHash(rawKey);
    const hint = maskSecretHint(rawKey);
    await User.updateOne({ _id: req.user._id }, { $set: { cloudBootstrapKeyHash: hash, cloudBootstrapKeyHint: hint } });
    recordAuditLog({
      ownerId: req.user._id, category: "TOKEN", action: "cloud_key_generated",
      level: "info", actor: req.user.username, ip: extractClientIp(req),
      correlationId: req.correlationId, message: "Generated/rotated Render REDRELAY_CLOUD_KEY (" + hint + ")"
    });
    res.json({
      ok: true,
      cloudKey: rawKey,
      hint,
      envLine: "REDRELAY_CLOUD_KEY=" + rawKey,
      hubUrl: getBaseUrl(req)
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/cloud/bootstrap", async (req, res) => {
  try {
    const ip = extractClientIp(req);
    if (hitRateLimit("cloud_boot:" + ip, 20, 10 * 60 * 1000)) {
      return res.status(429).json({ ok: false, error: "Too many cloud bootstrap attempts." });
    }
    const cloudKey = String(req.body.cloudKey || "").trim();
    const provider = String(req.body.provider || "render").trim().toLowerCase();
    const serviceId = String(req.body.serviceId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
    if (!cloudKey || cloudKey.length < 20) return res.status(401).json({ ok: false, error: "Valid REDRELAY_CLOUD_KEY required" });
    if (provider !== "render" && provider !== "github") return res.status(400).json({ ok: false, error: "Unsupported cloud provider: " + provider });
    if (!serviceId || serviceId.length < 4) return res.status(400).json({ ok: false, error: "Valid Render serviceId required" });

    const candidates = getCandidateTokenHashes(cloudKey);
    let user = null, scopedCred = null;
    scopedCred = await CloudCredential.findOne({ status: { $in: ["active", "rotating"] }, $or: [{ secretHash: { $in: candidates } }, { pendingSecretHash: { $in: candidates } }] });
    if (scopedCred) {
      if (scopedCred.expiresAt && scopedCred.expiresAt <= new Date()) return res.status(401).json({ ok: false, error: "Scoped cloud credential has expired" });
      if (scopedCred.provider && scopedCred.provider !== provider) return res.status(403).json({ ok: false, error: "Credential not authorized for provider: " + provider });
      if (scopedCred.allowedServiceId && scopedCred.allowedServiceId !== serviceId) return res.status(403).json({ ok: false, error: "Credential is locked to a different serviceId" });
      // Commit 2-phase rotation atomically once agent authenticates with the new pending credential
      if (scopedCred.pendingSecretHash && candidates.includes(scopedCred.pendingSecretHash)) {
        scopedCred.secretHash = scopedCred.pendingSecretHash;
        scopedCred.secretHint = scopedCred.pendingSecretHint || scopedCred.secretHint;
        scopedCred.pendingSecretHash = null; scopedCred.pendingSecretHint = "";
        scopedCred.generation = (scopedCred.generation || 1) + 1; scopedCred.status = "active";
      }
      if (provider === "github") {
        const redeemed = await CloudCredential.findOneAndUpdate(
          { _id: scopedCred._id, status: { $in: ["active", "rotating"] } },
          { $set: { status: "revoked", allowedServiceId: scopedCred.allowedServiceId || serviceId, lastUsedAt: new Date() } },
          { returnDocument: "after" }
        );
        if (!redeemed) {
          return res.status(401).json({ ok: false, error: "Single-use GitHub bootstrap credential already redeemed" });
        }
        scopedCred = redeemed;
      } else {
        if (!scopedCred.allowedServiceId) scopedCred.allowedServiceId = serviceId;
        scopedCred.lastUsedAt = new Date();
        await scopedCred.save();
      }
      user = await User.findById(scopedCred.ownerId).lean();
    } else {
      user = await User.findOne({ cloudBootstrapKeyHash: { $in: candidates } }).lean();
    }
    if (!user) return res.status(401).json({ ok: false, error: "Invalid or revoked REDRELAY_CLOUD_KEY" });
    if (user.suspended) return res.status(403).json({ ok: false, error: "Account suspended" });

    const deviceId = (provider === "github" ? "gh_" : "render_") + serviceId;
    const nodeName = String(req.body.serviceName || ((provider === "github" ? "GH-" : "Render-") + serviceId.slice(-6))).trim().slice(0, 48);
    const safeProfile = req.body.profile && typeof req.body.profile === "object" && Buffer.byteLength(JSON.stringify(req.body.profile), "utf8") <= 12288 ? req.body.profile : {};
    const safeTel = req.body.initialTelemetry && typeof req.body.initialTelemetry === "object" && Buffer.byteLength(JSON.stringify(req.body.initialTelemetry), "utf8") <= 24576 ? req.body.initialTelemetry : null;

    let safeKeepAliveUrl = "";
    if (req.body.keepAliveUrl) {
      try { safeKeepAliveUrl = await validateRenderKeepAliveUrl(req.body.keepAliveUrl); } catch {}
    }

    const cloudMeta = {
      provider,
      repo: String(req.body.repo || "").slice(0, 100),
      workflow: String(req.body.workflow || "").slice(0, 80),
      runId: String(req.body.runId || "").slice(0, 48),
      runUrl: String(req.body.runUrl || "").slice(0, 220),
      slotId: String(req.body.slotId || "").slice(0, 24),
      maxRuntimeMin: Number(req.body.maxRuntimeMin || 0),
      endsAt: req.body.endsAt || null,
      serviceId,
      serviceName: nodeName,
      region: String(req.body.region || "cloud").slice(0, 32),
      externalUrl: String(req.body.externalUrl || "").slice(0, 200),
      keepAliveUrl: safeKeepAliveUrl,
      ip: String(req.body.ip || ip).slice(0, 64),
      pingIntervalMs: 300000
    };

    const rawNodeSecret = "rrs_" + randomHex(28);
    const nodeSecretHash = hmacTokenHash(rawNodeSecret);
    let node = null;
    let workflowRunId = null;

    if (provider === "github") {
      // Ephemeral GitHub workflow run -> unique workflowRunId + internal runner node under ONE permanent GitHub Cloud node!
      const canon = await ensureCanonicalGithubNode(user._id, { repo: cloudMeta.repo });
      const pendingWf = await GithubWorkflowRun.findOne({ ownerId: user._id, status: { $in: ["dispatching", "dispatched", "queued", "running"] }, $or: [{ runnerNodeId: "" }, { runnerNodeId: null }, { runnerNodeId: { $exists: false } }] }).sort({ startedAt: -1 });
      workflowRunId = pendingWf ? pendingWf.workflowRunId : ("wf_" + randomHex(4));
      cloudMeta.workflowRunId = workflowRunId;
      cloudMeta.canonicalNodeId = canon.nodeId;
      const mp = randomHex(24);
      node = await Node.create({
        nodeId: "nd_ghr_" + randomHex(6),
        ownerId: user._id,
        deviceId,
        nodeName: "GH Run " + workflowRunId,
        nodeSecretHash,
        masterPasswordHash: hmacTokenHash(mp),
        masterPasswordHint: maskSecretHint(mp),
        runtimeType: "github",
        isEphemeralSlot: true,
        durabilityClass: "hub_mirrored",
        cloudMeta,
        profile: Object.assign({}, safeProfile, { platformType: "github" }),
        lastTelemetry: safeTel,
        status: "offline"
      });
      if (pendingWf) {
        pendingWf.runnerNodeId = node.nodeId;
        pendingWf.githubRunId = cloudMeta.runId || "";
        pendingWf.runUrl = cloudMeta.runUrl || "";
        pendingWf.repo = cloudMeta.repo || pendingWf.repo;
        pendingWf.workflow = cloudMeta.workflow || pendingWf.workflow;
        pendingWf.slotId = cloudMeta.slotId || pendingWf.slotId;
        pendingWf.plannedEndsAt = cloudMeta.endsAt ? new Date(cloudMeta.endsAt) : pendingWf.plannedEndsAt;
        pendingWf.ip = cloudMeta.ip || ip;
        await pendingWf.save().catch(() => {});
      } else {
        await GithubWorkflowRun.create({
          workflowRunId,
          ownerId: user._id,
          canonicalNodeId: canon.nodeId,
          runnerNodeId: node.nodeId,
          githubRunId: cloudMeta.runId || "",
          runUrl: cloudMeta.runUrl || "",
          repo: cloudMeta.repo || "",
          workflow: cloudMeta.workflow || nodeName,
          slotId: cloudMeta.slotId || "a",
          reason: "self_bootstrap",
          status: "dispatching",
          startedAt: new Date(),
          plannedEndsAt: cloudMeta.endsAt ? new Date(cloudMeta.endsAt) : null,
          ip: cloudMeta.ip || ip
        }).catch(() => {});
      }
    } else {
      node = await Node.findOne({ ownerId: user._id, deviceId });
      if (!node || node.revoked) {
        const block = await quotaBlock(user, "nodes");
        if (block) return quotaExceeded(res, block);
      }
      if (node) {
        disconnectNode(node.nodeId, 1000, "Render container restarted");
        if (!node.nodeName || node.nodeName.startsWith("Render-")) node.nodeName = nodeName;
        node.nodeSecretHash = nodeSecretHash;
        node.runtimeType = provider;
        node.revoked = false;
        const prevCm = node.cloudMeta || {};
        const mergedCm = Object.assign({}, prevCm, cloudMeta);
        if (prevCm.keepAliveUrl && !safeKeepAliveUrl) mergedCm.keepAliveUrl = prevCm.keepAliveUrl;
        if (prevCm.pingIntervalMs) mergedCm.pingIntervalMs = prevCm.pingIntervalMs;
        if (typeof prevCm.keepAlivePaused === "boolean") mergedCm.keepAlivePaused = prevCm.keepAlivePaused;
        if (prevCm.deployHookUrlEnc) mergedCm.deployHookUrlEnc = prevCm.deployHookUrlEnc;
        if (prevCm.deployHookHint) mergedCm.deployHookHint = prevCm.deployHookHint;
        if (prevCm.lastPingAt) {
          mergedCm.lastPingAt = prevCm.lastPingAt;
          mergedCm.lastPingMs = prevCm.lastPingMs;
          mergedCm.lastPingOk = prevCm.lastPingOk;
          mergedCm.pingCount = prevCm.pingCount;
        }
        node.cloudMeta = mergedCm;
        node.profile = Object.assign({}, node.profile || {}, safeProfile, { platformType: provider });
        if (safeTel) node.lastTelemetry = safeTel;
        if (!node.masterPasswordHash) {
          const mp = randomHex(24);
          node.masterPasswordHash = hmacTokenHash(mp);
          node.masterPasswordHint = maskSecretHint(mp);
        }
        await node.save();
      } else {
        const mp = randomHex(24);
        node = await Node.create({
          nodeId: "nd_" + randomHex(8),
          ownerId: user._id,
          deviceId,
          nodeName,
          nodeSecretHash,
          masterPasswordHash: hmacTokenHash(mp),
          masterPasswordHint: maskSecretHint(mp),
          runtimeType: provider,
          cloudMeta,
          profile: Object.assign({}, safeProfile, { platformType: provider }),
          lastTelemetry: safeTel,
          status: "offline"
        });
      }
    }

    if (scopedCred && scopedCred.boundNodeId !== node.nodeId) {
      CloudCredential.updateOne({ _id: scopedCred._id }, { $set: { boundNodeId: node.nodeId } }).catch(() => {});
    }
    if (!node.durabilityClass || node.durabilityClass === "persistent_disk") {
      const dur = (safeProfile && safeProfile.durabilityClass) || "ephemeral";
      Node.updateOne({ nodeId: node.nodeId }, { $set: { durabilityClass: dur } }).catch(() => {});
    }
    const effKeepAliveUrl = (node.cloudMeta && node.cloudMeta.keepAliveUrl) || safeKeepAliveUrl;
    if (effKeepAliveUrl) {
      registerCloudKeepAlive(node.nodeId, user._id, effKeepAliveUrl, "render", {
        intervalMs: node.cloudMeta && node.cloudMeta.pingIntervalMs,
        paused: Boolean(node.cloudMeta && node.cloudMeta.keepAlivePaused)
      });
    }

    syncDatabaseRecord({ ownerId: user._id, nodeId: node.nodeId, dbIndex: 0, name: "Default Primary", desc: "Render Cloud Redis DB", color: "#38bdf8" });
    recordAuditLog({
      ownerId: user._id, nodeId: node.nodeId, category: "DEVICE", action: "render_auto_paired",
      level: "info", actor: user.username, ip, correlationId: req.correlationId,
      message: "Render cloud node auto-paired: " + node.nodeName + " (" + serviceId + ")"
    });

    res.json({
      ok: true,
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      ownerUsername: user.username,
      nodeSecret: rawNodeSecret,
      wsUrl: getBaseUrl(req).replace(/^http/i, "ws") + "/_agent/uplink",
      keepAliveRegistered: Boolean(safeKeepAliveUrl),
      keepAliveIntervalMs: 300000
    });
  } catch (err) { safeError(res, err, "Cloud bootstrap failed"); }
});

app.post("/api/nodes/:nodeId/cloud-ping", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const cm = req.nodeDoc.cloudMeta || {};
    if (!getCloudPingState(req.nodeDoc.nodeId) && cm.keepAliveUrl) {
      const safeUrl = await validateRenderKeepAliveUrl(cm.keepAliveUrl);
      if (safeUrl) registerCloudKeepAlive(req.nodeDoc.nodeId, req.user._id, safeUrl, cm.provider || "render");
    }
    const result = await pingRenderNodeNow(req.nodeDoc.nodeId, req.user._id);
    res.json({ ok: true, ping: result });
  } catch (err) { safeError(res, err); }
});


app.get("/api/nodes", requireAuth, async (req, res) => {
  try {
    await consolidateLegacyGithubNodes(req.user._id).catch(() => {});
    await autoAttachLiveGithubRunnerIfNeeded(req.user._id).catch(() => {});
    const docs = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean();
    const base = getBaseUrl(req);
    const openAlertCounts = await Alert.aggregate([{ $match: { ownerId: req.user._id, status: "open" } }, { $group: { _id: "$nodeId", count: { $sum: 1 } } }]).catch(() => []);
    const alertMap = new Map(openAlertCounts.map((x) => [x._id, x.count]));
    const latestApkVer = String(runtimeConfig.get("androidLatestVersion") || HUB_VERSION);
    const list = docs.map((n) => {
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const isOnline = Boolean(live && String(live.ownerId) === String(req.user._id) && live.ws.readyState === 1);
      const livePing = getCloudPingState(n.nodeId);
      const effNodeId = n.runtimeType === "github" ? resolveEffectiveNodeId(n.nodeId, req.user._id) : n.nodeId;
      const effRuntime = (isOnline && live.runtimeType) || n.runtimeType || (n.profile && n.profile.platformType) || "termux";
      const effOrigin = (effRuntime === "android_app") ? "android_app" : detectNodeClientOrigin(n);
      const effAppVer = (isOnline && live.appVersion) || n.appVersion || ((effOrigin === "android_app") ? ((isOnline && live.agentVersion) || n.agentVersion) : "");
      const effMeta = (isOnline && live.deviceMeta) || n.deviceMeta || null;
      return {
        nodeId: n.nodeId, nodeName: n.nodeName, deviceId: n.deviceId, online: isOnline,
        runtimeType: effRuntime,
        clientOrigin: effOrigin,
        appVersion: effAppVer,
        appVersionCode: (isOnline && live.appVersionCode) || n.appVersionCode || 0,
        outdatedApk: effOrigin === "android_app" && Boolean(effAppVer) && compareSemver(effAppVer, latestApkVer) < 0,
        deviceMeta: effMeta,
        activeWorkflowRunId: (n.cloudMeta && n.cloudMeta.activeWorkflowRunId) || null,
        cloudMeta: n.cloudMeta ? Object.assign({}, n.cloudMeta, livePing ? { livePing } : {}) : null,
        group: n.group || "default", tags: Array.isArray(n.tags) ? n.tags : [], maintenance: Boolean(n.maintenance),
        agentVersion: (isOnline && live.agentVersion) || n.agentVersion || "unknown",
        lastHeartbeatAt: (isOnline && live.lastHeartbeatAt) || n.lastSeenAt,
        alertConfig: mergeAlertConfig(n.alertConfig), openAlerts: alertMap.get(n.nodeId) || 0,
        activeAppConnections: listClientConnections(n.nodeId, req.user._id).length,
        masterPasswordHint: n.masterPasswordHint || "Not set",
        dbMeta: n.dbMeta || { "0": { name: "Default Primary", desc: "Main Redis database", color: "#00e599" } },
        profile: n.profile || {}, telemetry: (isOnline && live.lastTelemetry) ? live.lastTelemetry : n.lastTelemetry,
        redis: (isOnline && live.lastRedis) ? live.lastRedis : n.lastRedisSummary,
        latency: getLatencyStats(effNodeId), lastSeenAt: n.lastSeenAt, createdAt: n.createdAt,
        durabilityClass: n.durabilityClass || (n.runtimeType === "render" ? "ephemeral" : "persistent_disk"),
        failover: Object.assign(mergeFailoverConfig(n.failover), { activeRoute: getNodeFailoverRoute(n.nodeId) }),
        httpBase: base, wsBase: base.replace(/^http/i, "ws")
      };
    });
    res.json({ ok: true, hubReady: mongoose.connection.readyState === 1, hubVersion: HUB_VERSION, nodes: list });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/performance", requireAuth, loadOwnedNode, (req, res) => {
  const live = req.nodeDoc.runtimeType === "github" ? getActiveNodeForOwner(req.nodeDoc.nodeId, req.user._id) : activeNodes.get(req.nodeDoc.nodeId);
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

app.get("/api/apps/connections", requireAuth, async (req, res) => {
  try {
    const filterNodeId = String(req.query.nodeId || "").trim();
    const q = { ownerId: req.user._id, revoked: false };
    if (filterNodeId) q.nodeId = filterNodeId;
    const nodes = await Node.find(q).select("nodeId").lean();
    const connections = [];
    for (const n of nodes) {
      connections.push(...listClientConnections(n.nodeId, req.user._id));
    }
    res.json({ ok: true, connections });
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
    res.json({ ok: true, alertConfig: mergeAlertConfig(req.nodeDoc.alertConfig), alerts: alerts.map((a) => ({ id: String(a._id), code: a.code, severity: a.severity, title: a.title, message: a.message, status: a.status, occurrences: a.occurrences, firstSeenAt: a.firstSeenAt, lastSeenAt: a.lastSeenAt })) });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alerts/:alertId/ack", requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.alertId)) return res.status(400).json({ ok: false, error: "Invalid alert ID" });
    await Alert.updateOne({ _id: req.params.alertId, ownerId: req.user._id }, { $set: { status: "acknowledged", acknowledgedAt: new Date() } });
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alerts/:alertId/resolve", requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.alertId)) return res.status(400).json({ ok: false, error: "Invalid alert ID" });
    const resolvedDoc = await Alert.findOneAndUpdate(
      { _id: req.params.alertId, ownerId: req.user._id },
      { $set: { status: "resolved", resolvedAt: new Date() } },
      { returnDocument: "after" }
    ).lean();
    if (resolvedDoc) {
      markAlertResolvedCooldown(resolvedDoc.nodeId, resolvedDoc.code);
      if (resolvedDoc.code === "HIGH_ERROR_RATE" || resolvedDoc.code === "HIGH_LATENCY") {
        clearNodeAlertMetrics(resolvedDoc.nodeId);
      }
    }
    res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/alert-config", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const merged = mergeAlertConfig(req.body);
    if (merged.webhookUrl) { merged.webhookUrl = await assertSafeWebhookUrl(merged.webhookUrl); }
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { alertConfig: merged } });
    const live = activeNodes.get(req.nodeDoc.nodeId); if (live) live.alertConfig = merged;
    const routedLive = getActiveNodeForOwner(req.nodeDoc.nodeId, req.user._id);
    if (routedLive && routedLive !== live) routedLive.alertConfig = merged;
    saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_alerts", config: merged, updatedBy: req.user.username });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "alert_config_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated alert thresholds" });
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
  try {
    const restore = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "backup_restore", payload: { backupId: req.body.backupId, confirm: req.body.confirm } }, 25000);
    dispatchUserIntegrations(req.user._id, { nodeId: req.nodeDoc.nodeId, nodeName: req.nodeDoc.nodeName, code: "BACKUP_RESTORE", severity: "warn", title: "Redis Backup Restored", actor: req.user.username, message: "Snapshot " + String(req.body.backupId || "latest") + " was restored on " + req.nodeDoc.nodeName + ".", tab: "backups" }).catch(() => {});
    res.json({ ok: true, restore });
  } catch (err) { safeError(res, err); }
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
    saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_fleet", config: patch, updatedBy: req.user.username });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "fleet_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated fleet group/tags/maintenance", meta: patch });
    res.json({ ok: true, ...patch });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/privacy", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const cleanPrivacy = {};
    for (const k of ["deviceInfo", "battery", "network", "networkDetails", "gps"]) {
      if (typeof req.body[k] === "boolean") cleanPrivacy[k] = req.body[k];
    }
    const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "telemetry_privacy", payload: cleanPrivacy }, 8000);
    if (cleanPrivacy.gps === false) await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $unset: { "lastTelemetry.gps": "" } }).catch(() => {});
    saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_privacy", config: cleanPrivacy, updatedBy: req.user.username });
    Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { "configSnapshot.privacy": cleanPrivacy } }).catch(() => {});
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "privacy_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated device telemetry privacy settings", meta: cleanPrivacy });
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
  const unsub = registerOwnerSse(req.user._id, res, req.nodeDoc.nodeId);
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
    if (hitRateLimit("secret_set:" + String(req.user._id), 10, 5 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many secret updates. Wait 5 minutes." });
    const customPass = String(req.body.password || "").trim(), rawPass = customPass || randomHex(24);
    if (customPass && !hasSufficientEntropy(customPass, 24, 8)) return res.status(400).json({ ok: false, error: "Custom REDIS_PASSWORD must be >= 24 high-entropy chars (or leave blank to auto-generate)." });
    const hash = hmacTokenHash(rawPass);
    if (await isHashAlreadyTaken(hash, req.nodeDoc.nodeId)) return res.status(400).json({ ok: false, error: "Secret rejected by security policy. Leave blank to auto-generate a cryptographic secret." });
    const oldHash = req.nodeDoc.masterPasswordHash, hint = maskSecretHint(rawPass);
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { masterPasswordHash: hash, masterPasswordHint: hint } });
    if (oldHash) revokeTokenSessions(oldHash, "Master REDIS_PASSWORD rotated");
    invalidateAuthCache();
    const connectionUri = buildConnectionUri({ baseUrl: getBaseUrl(req), secret: rawPass, db: 0, nodeId: req.nodeDoc.nodeId, app: "admin" });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "PASSWORD", action: "master_redis_password_rotated", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Master REDIS_PASSWORD set/rotated (" + hint + ")" });
    res.json({ ok: true, redisPassword: rawPass, hint, connectionUri, envLine: "REDRELAY_URI=" + connectionUri });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/dbs", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    if (req.body.createToken) { const block = await quotaBlock(req.user, "tokens"); if (block) return quotaExceeded(res, block); }
    const db = Number(req.body.db); if (isNaN(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
    const name = String(req.body.name || ("Database #" + db)).trim().slice(0, 40), desc = String(req.body.desc || "").trim().slice(0, 140), color = /^#[0-9a-fA-F]{6}$/.test(req.body.color || "") ? req.body.color : "#00e599";
    const nextMeta = Object.assign({}, req.nodeDoc.dbMeta || {}); nextMeta[String(db)] = { name, desc, color, updatedAt: new Date().toISOString() };
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { dbMeta: nextMeta } });
    syncDatabaseRecord({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, dbIndex: db, name, desc, color });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "db_configured", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Configured DB " + db + " (" + name + ")" });

    let createdRawToken = null, connectionUri = null;
    if (req.body.createToken) {
      const projName = String(req.body.projectName || name.toLowerCase().replace(/[^a-z0-9_-]/g, "_")).slice(0, 36) || ("db" + db + "_app");
      const role = req.body.role === "readonly" ? "readonly" : "readwrite", customTok = String(req.body.customToken || "").trim(), rawToken = customTok || ("jrt_" + randomHex(20));
      if (customTok) {
        if (hitRateLimit("secret_set:" + String(req.user._id), 10, 5 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many secret updates. Wait 5 minutes." });
        if (!hasSufficientEntropy(customTok, 20, 8)) return res.status(400).json({ ok: false, error: "Custom token must be >= 20 high-entropy chars (or leave blank to auto-generate)." });
      }
      const hash = hmacTokenHash(rawToken); if (await isHashAlreadyTaken(hash, null)) return res.status(400).json({ ok: false, error: "Secret rejected by security policy. Leave blank to auto-generate a fresh random token." });
      connectionUri = buildConnectionUri({ baseUrl: getBaseUrl(req), secret: rawToken, db, nodeId: req.nodeDoc.nodeId, app: projName });
      await ApiToken.create({
        tokenHash: hash, tokenPrefix: maskSecretHint(rawToken), uriHint: maskConnectionUri(connectionUri), defaultDb: db,
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, name: projName, allowedDbs: [db], role,
        keyPrefix: String(req.body.keyPrefix || "").trim().slice(0, 40),
        rateLimitPerMin: clampTokenRateForUser(req.user, req.body.rateLimitPerMin)
      });
      createdRawToken = rawToken;
      recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_created", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Generated single REDRELAY_URI token for " + projName + " (DB " + db + ")" });
    }
    res.json({ ok: true, db, dbMeta: nextMeta, rawToken: createdRawToken, connectionUri, envLine: connectionUri ? ("REDRELAY_URI=" + connectionUri) : null });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/nodes/:nodeId", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    unregisterCloudKeepAlive(req.nodeDoc.nodeId); disconnectNode(req.nodeDoc.nodeId, 4401, "Unlinked by owner"); revokeNodeClientSessions(req.nodeDoc.nodeId, "Node unlinked");
    // DB Registry: DB entities + tokens survive node deletion (DBs become
    // unassigned; same URI works again once assigned to another node).
    await getDbRegistryService().onNodeDeleted(req.user._id, req.nodeDoc.nodeId, req.user.username).catch(() => {});
    await Promise.all([Node.deleteOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }), DatabaseRecord.deleteMany({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }), SystemConfig.deleteMany({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }), Alert.deleteMany({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id })]);
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DEVICE", action: "device_unlinked_ui", level: "warn", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Edge node unlinked & revoked from dashboard: " + req.nodeDoc.nodeName });
    dispatchUserIntegrations(req.user._id, { nodeId: req.nodeDoc.nodeId, nodeName: req.nodeDoc.nodeName, code: "DEVICE_UNLINKED", severity: "warn", title: "Edge Node Unlinked & Revoked", actor: req.user.username, message: "Node " + req.nodeDoc.nodeName + " was unlinked. Its DBs stay in the DB registry as unassigned (names/URIs unchanged) - assign them to another node to resume.", fields: { IP: extractClientIp(req) }, tab: "devices" }).catch(() => {});
    invalidateAuthCache(); res.json({ ok: true });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/admin", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const op = String(req.body.op || "").trim(); if (!op) return res.status(400).json({ ok: false, error: "op required" });
    const timeout = (op === "benchmark" || op === "db_export" || op === "db_import" || op === "backup_create" || op === "snapshot_export" || op === "snapshot_restore") ? 30000 : 12000;
    const data = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", correlationId: req.correlationId, op, payload: req.body.payload || {} }, timeout);
    if (op === "config_set") {
      const rawCfg = req.body.payload && typeof req.body.payload === "object" ? req.body.payload : {};
      const safeCfg = {};
      for (const k of ["maxmemory", "policy", "appendonly", "hz"]) {
        if (rawCfg[k] !== undefined) safeCfg[k] = String(rawCfg[k]);
      }
      saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_redis", config: safeCfg, updatedBy: req.user.username });
      Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { "configSnapshot.maxmemory": safeCfg.maxmemory, "configSnapshot.policy": safeCfg.policy } }).catch(() => {});
      recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "redis_config_set", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated Redis config: " + JSON.stringify(safeCfg) });
    } else if (op === "power_override") {
      saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_power", config: req.body.payload || {}, updatedBy: req.user.username });
      Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { "configSnapshot.powerOverride": (req.body.payload || {}).override } }).catch(() => {});
      recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "power_override_set", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated thermal/power mode -> " + ((req.body.payload || {}).override || "auto") });
    } else if (op === "db_flush") {
      syncDatabaseRecord({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, dbIndex: Number((req.body.payload || {}).db || 0), keyCount: 0, expiringCount: 0 });
      recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "db_flushed", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Flushed all keys in DB " + ((req.body.payload || {}).db || 0) });
    }
    res.json({ ok: true, data });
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
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CLI", action: "web_cli_cmd", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "DB " + db + "> " + tokens[0].toUpperCase() + (tokens[1] && !["AUTH", "CONFIG"].includes(tokens[0].toUpperCase()) ? (" " + String(tokens[1]).slice(0, 48)) : "") + " (" + out.ms + "ms)" });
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
    const base = getBaseUrl(req);
    res.json({
      ok: true,
      tokens: toks.map((t) => ({
        id: String(t._id), name: t.name, tokenPrefix: t.tokenPrefix,
        uriHint: t.uriHint || maskConnectionUri(buildConnectionUri({ baseUrl: base, secret: t.tokenPrefix.replace(/•/g, ""), db: t.defaultDb || (t.allowedDbs && t.allowedDbs[0]) || 0, nodeId: t.nodeId, app: t.name })),
        defaultDb: t.defaultDb || (t.allowedDbs && t.allowedDbs[0]) || 0,
        allowedDbs: t.allowedDbs, role: t.role, keyPrefix: t.keyPrefix || "",
        rateLimitPerMin: t.rateLimitPerMin || 3000, usageCount: t.usageCount || 0,
        lastUsedAt: t.lastUsedAt, createdAt: t.createdAt, updatedAt: t.updatedAt
      }))
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().replace(/[^a-zA-Z0-9 _-]/g, "").slice(0, 36);
    if (!name) return res.status(400).json({ ok: false, error: "Token name required" });
    { const block = await quotaBlock(req.user, "tokens"); if (block) return quotaExceeded(res, block); }
    const dbsRaw = Array.isArray(req.body.dbs) ? req.body.dbs : String(req.body.dbs || "0").split(",");
    const allowedDbs = Array.from(new Set(dbsRaw.map(Number).filter((n) => !isNaN(n) && n >= 0 && n <= 31)));
    const finalDbs = allowedDbs.length ? allowedDbs : [0];
    const defaultDb = finalDbs[0];
    const role = req.body.role === "readonly" ? "readonly" : "readwrite", customToken = String(req.body.customToken || "").trim(), rawToken = customToken || ("jrt_" + randomHex(20));
    if (customToken) {
      if (hitRateLimit("secret_set:" + String(req.user._id), 10, 5 * 60 * 1000)) return res.status(429).json({ ok: false, error: "Too many secret updates. Wait 5 minutes." });
      if (!hasSufficientEntropy(customToken, 20, 8)) return res.status(400).json({ ok: false, error: "Custom token must be >= 20 high-entropy chars (or leave blank to auto-generate)." });
    }
    const hash = hmacTokenHash(rawToken); if (await isHashAlreadyTaken(hash, null)) return res.status(400).json({ ok: false, error: "Secret rejected by security policy. Leave blank to auto-generate a fresh random token." });
    const connectionUri = buildConnectionUri({ baseUrl: getBaseUrl(req), secret: rawToken, db: defaultDb, nodeId: req.nodeDoc.nodeId, app: name });
    const uriHint = maskConnectionUri(connectionUri);
    const created = await ApiToken.create({
      tokenHash: hash, tokenPrefix: maskSecretHint(rawToken), uriHint, defaultDb,
      ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, name, allowedDbs: finalDbs, role,
      keyPrefix: String(req.body.keyPrefix || "").trim().slice(0, 40),
      relayPolicy: ["auto", "official_only", "strict_two_hop"].includes(req.body.relayPolicy) ? req.body.relayPolicy : "auto",
      allowedContinents: Array.isArray(req.body.allowedContinents) ? req.body.allowedContinents.map((x) => String(x || "").trim().toUpperCase()).filter((x) => ["AF", "AS", "EU", "NA", "SA", "OC"].includes(x)) : [],
      allowedCountries: Array.isArray(req.body.allowedCountries) ? req.body.allowedCountries.map((x) => String(x || "").trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x)).slice(0, 64) : [],
      rateLimitPerMin: clampTokenRateForUser(req.user, req.body.rateLimitPerMin)
    });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_created", level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId, message: "Created unified REDRELAY_URI token '" + name + "' for DBs [" + finalDbs.join(",") + "]" });
    res.json({
      ok: true, rawToken, connectionUri, envLine: "REDRELAY_URI=" + connectionUri,
      token: { id: String(created._id), name: created.name, tokenPrefix: created.tokenPrefix, uriHint, defaultDb, allowedDbs: created.allowedDbs, role: created.role, keyPrefix: created.keyPrefix, relayPolicy: created.relayPolicy, allowedContinents: created.allowedContinents, allowedCountries: created.allowedCountries, rateLimitPerMin: created.rateLimitPerMin }
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens/:tokenId/rotate", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOne({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id });
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    const oldHash = tok.tokenHash, rawToken = "jrt_" + randomHex(20);
    const defaultDb = tok.defaultDb || (tok.allowedDbs && tok.allowedDbs[0]) || 0;
    const connectionUri = buildConnectionUri({ baseUrl: getBaseUrl(req), secret: rawToken, db: defaultDb, nodeId: req.nodeDoc.nodeId, app: tok.name });
    tok.tokenHash = hmacTokenHash(rawToken); tok.tokenPrefix = maskSecretHint(rawToken); tok.uriHint = maskConnectionUri(connectionUri); await tok.save();
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_rotated", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Rotated REDRELAY_URI token '" + tok.name + "'" });
    res.json({ ok: true, rawToken, connectionUri, envLine: "REDRELAY_URI=" + connectionUri, tokenPrefix: tok.tokenPrefix, closedSockets: revokeTokenSessions(oldHash, "Token rotated") });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/tokens/:tokenId/toggle-role", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOne({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id });
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    tok.role = tok.role === "readonly" ? "readwrite" : "readonly"; await tok.save();
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_role_changed", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Changed role of '" + tok.name + "' to " + tok.role });
    res.json({ ok: true, role: tok.role, closedSockets: revokeTokenSessions(tok.tokenHash, "Token role changed", 4408) });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/nodes/:nodeId/tokens/:tokenId", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const tok = await ApiToken.findOneAndDelete({ _id: req.params.tokenId, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }).lean();
    if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });
    recordAuditLog({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_revoked", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Revoked & deleted token '" + tok.name + "'" });
    const tid = String(tok._id);
    const closedSockets = revokeTokenSessions(tok.tokenHash, "Token revoked");
    for (const rep of directPeerService.findReportedSessionsByTokenId(tid)) {
      directPeerService.removeReportedSession(rep.nodeId, tid, { byToken: true });
      const rec = activeNodes.get(rep.nodeId);
      if (rec) sendToNode(rec.nodeId, req.user._id, { type: "direct_peer_revoke", tokenId: tid, reason: "Token revoked" }).catch(() => {});
    }
    res.json({ ok: true, closedSockets });
  } catch (err) { safeError(res, err); }
});

// 4B. MONGODB PERSISTENT RECORDS, ACTIVITY LOGS, ERROR TRACKER & CONFIG APIs
app.get("/api/db-overview", requireAuth, async (req, res) => {
  try {
    const uid = req.user._id;
    const [activeSessions, nodes, databases, tokens, configs, auditLogs, errorLogs, openAlerts] = await Promise.all([
      Session.countDocuments({ userId: uid, expiresAt: { $gt: new Date() } }),
      Node.countDocuments({ ownerId: uid, revoked: false }),
      DatabaseRecord.countDocuments({ ownerId: uid }),
      ApiToken.countDocuments({ ownerId: uid, revoked: false }),
      SystemConfig.countDocuments({ ownerId: uid }),
      AuditLog.countDocuments({ ownerId: uid }),
      ErrorLog.countDocuments({ ownerId: uid }),
      Alert.countDocuments({ ownerId: uid, status: "open" })
    ]);
    res.json({
      ok: true,
      dbConnected: mongoose.connection.readyState === 1,
      counts: { activeSessions, nodes, databases, tokens, configs, auditLogs, errorLogs, openAlerts },
      user: {
        username: req.user.username, email: req.user.email,
        loginCount: req.user.loginCount || 0, lastLoginAt: req.user.lastLoginAt || null,
        passwordUpdatedAt: req.user.passwordUpdatedAt || req.user.createdAt, createdAt: req.user.createdAt
      }
    });
  } catch (err) { safeError(res, err); }
});

app.get("/api/logs/db", requireAuth, async (req, res) => {
  try {
    const q = { ownerId: req.user._id };
    if (req.query.nodeId) q.nodeId = String(req.query.nodeId);
    if (req.query.category && req.query.category !== "ALL") q.category = String(req.query.category).toUpperCase();
    if (req.query.level && req.query.level !== "ALL") q.level = String(req.query.level).toLowerCase();
    const limit = Math.max(10, Math.min(200, Number(req.query.limit || 80)));
    const search = String(req.query.q || "").trim().slice(0, 80);
    if (search) {
      const escRe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escRe, "i");
      q.$or = [{ message: re }, { action: re }, { category: re }, { actor: re }, { ip: re }];
    }
    const rows = await AuditLog.find(q).sort({ timestamp: -1 }).limit(limit).lean();
    res.json({ ok: true, count: rows.length, logs: rows });
  } catch (err) { safeError(res, err); }
});

app.get("/api/errors", requireAuth, async (req, res) => {
  try {
    const q = { ownerId: req.user._id };
    if (req.query.nodeId) q.nodeId = String(req.query.nodeId);
    if (req.query.source && req.query.source !== "ALL") q.source = String(req.query.source).toLowerCase();
    const limit = Math.max(10, Math.min(200, Number(req.query.limit || 80)));
    const errors = await ErrorLog.find(q).sort({ timestamp: -1 }).limit(limit).lean();
    res.json({ ok: true, count: errors.length, errors });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/errors", requireAuth, async (req, res) => {
  try {
    const del = await ErrorLog.deleteMany({ ownerId: req.user._id });
    recordAuditLog({ ownerId: req.user._id, category: "SYSTEM", action: "errors_cleared", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Cleared " + (del.deletedCount || 0) + " stored error logs" });
    res.json({ ok: true, deleted: del.deletedCount || 0 });
  } catch (err) { safeError(res, err); }
});


// 4C. SERVICE-SCOPED CLOUD CREDENTIALS (LEVEL 2 — 2-PHASE ROTATION & EMERGENCY REVOKE)
app.get("/api/cloud/credentials", requireAuth, async (req, res) => {
  try {
    const list = await CloudCredential.find({ ownerId: req.user._id, status: { $ne: "revoked" } }).sort({ createdAt: -1 }).lean();
    res.json({
      ok: true,
      credentials: list.map((c) => ({
        credId: c.credId, provider: c.provider, serviceName: c.serviceName,
        allowedServiceId: c.allowedServiceId || "", boundNodeId: c.boundNodeId || null,
        secretHint: c.secretHint, generation: c.generation || 1, status: c.status,
        expiresAt: c.expiresAt, lastUsedAt: c.lastUsedAt, createdAt: c.createdAt
      }))
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/cloud/credentials", requireAuth, async (req, res) => {
  try {
    const provider = ["render", "docker", "github", "vps", "cloud"].includes(req.body.provider) ? req.body.provider : "render";
    const serviceName = String(req.body.serviceName || "render-redis-node").trim().slice(0, 48);
    const allowedServiceId = String(req.body.allowedServiceId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
    const ttlDays = Number(req.body.ttlDays || 0);
    const expiresAt = ttlDays > 0 ? new Date(Date.now() + Math.min(365, ttlDays) * 86400000) : null;
    const rawKey = "rrc_" + randomHex(24);
    const created = await CloudCredential.create({
      credId: "cc_" + randomHex(8),
      ownerId: req.user._id,
      provider,
      serviceName,
      allowedServiceId,
      secretHash: hmacTokenHash(rawKey),
      secretHint: maskSecretHint(rawKey),
      generation: 1,
      status: "active",
      expiresAt
    });
    recordAuditLog({
      ownerId: req.user._id, category: "TOKEN", action: "scoped_cloud_cred_created",
      level: "info", actor: req.user.username, ip: extractClientIp(req),
      message: "Created service-scoped " + provider + " credential for " + serviceName + " (" + created.secretHint + ")"
    });
    res.json({
      ok: true,
      credId: created.credId,
      cloudKey: rawKey,
      envLine: "REDRELAY_CLOUD_KEY=" + rawKey,
      secretHint: created.secretHint,
      provider,
      serviceName,
      allowedServiceId,
      expiresAt
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/cloud/credentials/:credId/rotate", requireAuth, async (req, res) => {
  try {
    const cred = await CloudCredential.findOne({ credId: req.params.credId, ownerId: req.user._id, status: { $ne: "revoked" } });
    if (!cred) return res.status(404).json({ ok: false, error: "Cloud credential not found" });
    const rawKey = "rrc_" + randomHex(24);
    cred.pendingSecretHash = hmacTokenHash(rawKey);
    cred.pendingSecretHint = maskSecretHint(rawKey);
    cred.status = "rotating";
    await cred.save();
    recordAuditLog({
      ownerId: req.user._id, nodeId: cred.boundNodeId, category: "TOKEN", action: "scoped_cloud_cred_rotation_started",
      level: "warn", actor: req.user.username, ip: extractClientIp(req),
      message: "Started 2-phase rotation for " + cred.serviceName + " (old key remains valid until agent restarts with new key)"
    });
    res.json({ ok: true, credId: cred.credId, cloudKey: rawKey, envLine: "REDRELAY_CLOUD_KEY=" + rawKey, status: "rotating" });
  } catch (err) { safeError(res, err); }
});

app.delete("/api/cloud/credentials/:credId", requireAuth, async (req, res) => {
  try {
    const cred = await CloudCredential.findOneAndUpdate(
      { credId: req.params.credId, ownerId: req.user._id },
      { $set: { status: "revoked", pendingSecretHash: null } },
      { returnDocument: "after" }
    ).lean();
    if (!cred) return res.status(404).json({ ok: false, error: "Cloud credential not found" });
    if (cred.boundNodeId) disconnectNode(cred.boundNodeId, 4401, "Cloud credential revoked");
    recordAuditLog({
      ownerId: req.user._id, nodeId: cred.boundNodeId, category: "TOKEN", action: "scoped_cloud_cred_revoked",
      level: "warn", actor: req.user.username, ip: extractClientIp(req),
      message: "Emergency-revoked cloud credential " + cred.credId + " (" + cred.serviceName + ")"
    });
    res.json({ ok: true, revoked: true });
  } catch (err) { safeError(res, err); }
});

// 4D. AUTOMATIC FAILOVER, ENCRYPTED SNAPSHOT MIRROR & INSTANT DEVICE MIGRATION
app.get("/api/nodes/:nodeId/failover", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const snaps = await NodeSnapshot.find({ logicalNodeId: req.nodeDoc.nodeId, ownerId: req.user._id })
      .select("dbIndex keyCount byteSize capturedAt sourceNodeId dbMeta")
      .sort({ dbIndex: 1 }).lean();
    const otherNodes = await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true }, nodeId: { $ne: req.nodeDoc.nodeId } }).lean();
    const standbys = otherNodes.map((n) => {
      const stLive = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      return {
      nodeId: n.nodeId,
      nodeName: n.nodeName,
      runtimeType: n.runtimeType || (n.profile && n.profile.platformType) || "termux",
      online: Boolean(stLive && stLive.ws && stLive.ws.readyState === 1),
      maintenance: Boolean(n.maintenance)
      };
    });
    const best = await selectBestStandbyNode(req.user._id, req.nodeDoc.nodeId, (req.nodeDoc.failover && req.nodeDoc.failover.preferredBackupNodeIds) || []);
    res.json({
      ok: true,
      nodeId: req.nodeDoc.nodeId,
      durabilityClass: req.nodeDoc.durabilityClass || (req.nodeDoc.runtimeType === "render" ? "ephemeral" : "persistent_disk"),
      failover: mergeFailoverConfig(req.nodeDoc.failover),
      activeRoute: getNodeFailoverRoute(req.nodeDoc.nodeId),
      recommendedStandby: best ? { nodeId: best.nodeId, nodeName: best.nodeName } : null,
      standbys,
      snapshots: snaps
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/failover/config", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const next = mergeFailoverConfig(Object.assign({}, req.nodeDoc.failover || {}, req.body || {}));
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { failover: next } });
    recordAuditLog({
      ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "failover_config_updated",
      level: "info", actor: req.user.username, ip: extractClientIp(req),
      message: "Updated failover settings (enabled=" + next.enabled + ", delay=" + next.autoFailoverAfterSec + "s, snapshot=" + next.snapshotIntervalMin + "m)"
    });
    res.json({ ok: true, failover: next });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/sync-snapshot", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const out = await captureNodeSnapshot(req.nodeDoc.nodeId, req.user._id, {
      actor: req.user.username,
      ip: extractClientIp(req)
    });
    res.json({ ok: true, snapshot: out });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/failover/switch", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const out = await migrateOrFailoverNode({
      logicalNodeId: req.nodeDoc.nodeId,
      targetNodeId: req.body.targetNodeId ? String(req.body.targetNodeId).trim() : null,
      ownerId: req.user._id,
      reason: String(req.body.reason || "manual_switch").slice(0, 80),
      migrateTokensPermanently: Boolean(req.body.migrateTokensPermanently),
      forceUnsafeOverride: Boolean(req.body.forceUnsafeOverride),
      confirmOverride: req.body.confirmOverride ? String(req.body.confirmOverride) : "",
      actor: req.user.username,
      ip: extractClientIp(req)
    });
    res.json({ ok: true, migration: out });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/failover/failback", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const out = await failbackNode({
      logicalNodeId: req.nodeDoc.nodeId,
      ownerId: req.user._id,
      syncBackData: req.body.syncBackData !== false,
      actor: req.user.username,
      ip: extractClientIp(req)
    });
    res.json({ ok: true, failback: out });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/switch-candidates", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    await autoAttachLiveGithubRunnerIfNeeded(req.user._id).catch(() => {});
    const srcLive = getActiveNodeForOwner(req.nodeDoc.nodeId, req.user._id);
    const srcRed = (srcLive && srcLive.lastRedis) ? srcLive.lastRedis : (req.nodeDoc.lastRedisSummary || {});
    const requiredBytes = Math.max(0, Number(srcRed.usedMemoryBytes || 0));
    const fCfg = mergeFailoverConfig(req.nodeDoc.failover);
    const list = await inspectStandbyCandidates(req.user._id, req.nodeDoc.nodeId, fCfg.preferredBackupNodeIds, requiredBytes);
    res.json({
      ok: true,
      sourceNodeId: req.nodeDoc.nodeId,
      sourceUsedMb: Number((requiredBytes / 1048576).toFixed(2)),
      soakState: getFailbackSoakState(req.nodeDoc.nodeId),
      candidates: list.map((c) => ({
        nodeId: c.nodeId, nodeName: c.nodeName, runtimeType: c.runtimeType,
        online: c.online, eligible: c.eligible, hasEnoughSpace: c.hasEnoughSpace,
        recommended: c.recommended, score: c.score,
        totalKeys: c.totalKeys, usedRedisMb: c.usedRedisMb, maxRedisMb: c.maxRedisMb,
        freeRedisMb: c.freeRedisMb, redisMemPct: c.redisMemPct, ewmaRttMs: c.ewmaRttMs
      }))
    });
  } catch (err) { safeError(res, err, "Failed to inspect switch candidates"); }
});

app.post("/api/nodes/:nodeId/seamless-transfer", requireAuth, loadOwnedNode, async (req, res) => {
  const sourceNodeId = req.nodeDoc.nodeId;
  const ownerId = req.user._id;
  const ownerIdStr = String(ownerId);
  let targetNodeId = String((req.body && req.body.targetNodeId) || "").trim();
  const autoSelect = !targetNodeId || targetNodeId.toLowerCase() === "auto" || Boolean(req.body && req.body.autoSelectTarget);
  const transferData = req.body && req.body.transferData !== false;
  const transferTokens = req.body && req.body.transferTokens !== false;
  const transferDbMeta = req.body && req.body.transferDbMeta !== false;
  const wipeSourceAfterSwitch = Boolean(req.body && req.body.wipeSourceAfterSwitch);
  const disconnectSourceAfterSwitch = Boolean(req.body && req.body.disconnectSourceAfterSwitch);

  let bridgeActivatedBySwitch = false;
  let cutoverDone = false;
  let sourceLiveForRollback = null;
  try {
    await autoAttachLiveGithubRunnerIfNeeded(ownerId).catch(() => {});
    const sourceLive = getActiveNodeForOwner(sourceNodeId, ownerId);
    sourceLiveForRollback = sourceLive;
    const srcRed = (sourceLive && sourceLive.lastRedis) ? sourceLive.lastRedis : (req.nodeDoc.lastRedisSummary || {});
    const requiredBytes = Math.max(0, Number(srcRed.usedMemoryBytes || 0));

    let targetDoc = null;
    if (autoSelect) {
      const fCfg = mergeFailoverConfig(req.nodeDoc.failover);
      targetDoc = await selectBestStandbyNode(ownerId, sourceNodeId, fCfg.preferredBackupNodeIds, { requiredBytes });
      if (!targetDoc) {
        return res.status(503).json({ ok: false, error: "No healthy online node with enough free Redis space is available for auto switch." });
      }
      targetNodeId = targetDoc.nodeId;
    } else {
      if (targetNodeId === sourceNodeId) {
        return res.status(400).json({ ok: false, error: "Select a different target node to switch into." });
      }
      targetDoc = await Node.findOne({ nodeId: targetNodeId, ownerId, revoked: false, isEphemeralSlot: { $ne: true } }).lean();
      if (!targetDoc) return res.status(404).json({ ok: false, error: "Target node not found." });
    }

    const targetDirectOnly = targetDoc.runtimeType !== "github";
    const targetLive = getActiveNodeForOwner(targetNodeId, ownerId, targetDirectOnly);
    if (!targetLive || !targetLive.ws || targetLive.ws.readyState !== 1) {
      return res.status(503).json({ ok: false, error: "Target node '" + targetDoc.nodeName + "' is currently offline. Bring it online first." });
    }

    const pingOut = await sendToNode(targetLive.nodeId, ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "SEAMLESS_SWITCH_VERIFY" }, 5000);
    if (!pingOut || pingOut.result !== "PONG") {
      return res.status(503).json({ ok: false, error: "Target node Redis did not respond to PING." });
    }

    // Step 1: Activate instant zero-drop memory bridge on source node during cutover
    if (!isBridging(sourceNodeId)) {
      await activateBridge({
        logicalNodeId: sourceNodeId,
        ownerId: ownerIdStr,
        encryptedUri: null,
        policy: "memory_only",
        reason: "seamless_switch_to_" + targetNodeId,
        seedFromSnapshot: false
      }).then(() => { bridgeActivatedBySwitch = true; }).catch(() => {});
    }

    // Step 2 & 3: Direct RAM-to-RAM transfer when both online (milliseconds, 0 MB Atlas bloat!), else snapshot restore
    let capturedKeys = 0;
    let usedDirectRam = false;
    let rest = { dbsRestored: 0, keysRestored: 0, failedKeys: 0, restoredDbMeta: {}, snapshotCount: 0 };
    if (transferData) {
      if (sourceLive && sourceLive.ws && sourceLive.ws.readyState === 1 && sourceLive.nodeId !== targetLive.nodeId) {
        try {
          rest = await streamDirectNodeToNodeCopy(sourceLive.nodeId, targetLive.nodeId, ownerId, { dbMeta: req.nodeDoc.dbMeta, allowWhenFenced: true });
          capturedKeys = Number(rest.keysRestored || 0);
          usedDirectRam = true;
        } catch {
          const cap = await captureNodeSnapshot(sourceNodeId, ownerId, { sourceNodeId: sourceLive.nodeId, silent: true }).catch(() => null);
          if (cap) capturedKeys = Number(cap.totalKeys || 0);
          rest = await restoreSnapshotToTarget(sourceNodeId, targetLive.nodeId, ownerId, { strict: false, cleanTargetDb: false })
            .catch(() => ({ dbsRestored: 0, keysRestored: 0, failedKeys: 0, restoredDbMeta: {}, snapshotCount: 0 }));
        }
      } else {
        rest = await restoreSnapshotToTarget(sourceNodeId, targetLive.nodeId, ownerId, { strict: false, cleanTargetDb: false })
          .catch(() => ({ dbsRestored: 0, keysRestored: 0, failedKeys: 0, restoredDbMeta: {}, snapshotCount: 0 }));
      }

      // Mirror NodeSnapshot records to targetNodeId so future rotations/failovers retain all data
      const srcSnaps = await NodeSnapshot.find({ logicalNodeId: sourceNodeId, ownerId }).lean().catch(() => []);
      for (const sn of srcSnaps) {
        await NodeSnapshot.findOneAndUpdate(
          { logicalNodeId: targetNodeId, dbIndex: sn.dbIndex },
          { $set: { ownerId, sourceNodeId: targetLive.nodeId, dbMeta: sn.dbMeta, keyCount: sn.keyCount, byteSize: sn.byteSize, encryptedRecords: sn.encryptedRecords, capturedAt: new Date() } },
          { upsert: true }
        ).catch(() => {});
      }
    }

    // Step 4: Merge DB metadata (names, descriptions, colors) to target node
    if (transferDbMeta) {
      const mergedMeta = Object.assign({}, targetDoc.dbMeta || {});
      const srcMeta = Object.assign({}, req.nodeDoc.dbMeta || {}, rest.restoredDbMeta || {});
      for (const [k, v] of Object.entries(srcMeta)) {
        if (v && v.name && (!mergedMeta[k] || mergedMeta[k].name === ("Database #" + k) || mergedMeta[k].name === "Default Primary")) {
          mergedMeta[k] = v;
        }
      }
      await Node.updateOne({ nodeId: targetNodeId, ownerId }, { $set: { dbMeta: mergedMeta } }).catch(() => {});
      for (const [dbKey, metaObj] of Object.entries(mergedMeta)) {
        syncDatabaseRecord({ ownerId, nodeId: targetNodeId, dbIndex: Number(dbKey), name: metaObj.name, desc: metaObj.desc, color: metaObj.color });
      }
    }

    // Step 5: Transfer ALL secret jrt_ tokens / REDRELAY_URIs without revoking or dropping apps
    let tokensTransferred = 0;
    if (transferTokens) {
      const srcTokens = await ApiToken.find({ ownerId, nodeId: sourceNodeId, revoked: false }).lean();
      for (const tk of srcTokens) {
        await ApiToken.updateOne(
          { _id: tk._id },
          { $set: { nodeId: targetNodeId }, $addToSet: { migratedFromNodeIds: sourceNodeId } }
        );
        tokensTransferred++;
      }
    }

    // Step 6: Atomic cutover inside Bridge barrier - ZERO dropped client connections!
    let liveSocketsRepointed = 0;
    const isSourceGithub = req.nodeDoc.runtimeType === "github";
    const performCutover = async () => {
      // Prevent routing loop if target was previously routed to source
      const revRoute = getNodeFailoverRoute(targetNodeId);
      if (revRoute && revRoute.targetNodeId === sourceNodeId) {
        setNodeFailoverRoute(targetNodeId, null, ownerId);
        await Node.updateOne({ nodeId: targetNodeId, ownerId, "failover.activeTargetNodeId": sourceNodeId }, { $set: { "failover.activeTargetNodeId": null } }).catch(() => {});
      }

      // Re-route any other logical nodes that were pointing to sourceNodeId -> targetNodeId
      const dependentNodes = typeof listLogicalNodesRoutedTo === "function"
        ? listLogicalNodesRoutedTo(sourceNodeId, ownerId).filter((id) => id !== sourceNodeId && id !== targetNodeId)
        : [];
      for (const depId of dependentNodes) {
        setNodeFailoverRoute(depId, targetNodeId, ownerId, "seamless_1click_switch_cascade");
        await Node.updateOne({ nodeId: depId, ownerId }, { $set: { "failover.activeTargetNodeId": targetNodeId } }).catch(() => {});
      }

      // CRITICAL: Never overwrite GitHub canonical node's internal runner route (nd_gh_ -> nd_ghr_)!
      // Scoped jrt_ tokens + migratedFromNodeIds + in-place socket repoint handle 100% of traffic cleanly.
      if (!isSourceGithub) {
        await Node.updateOne(
          { nodeId: sourceNodeId, ownerId },
          {
            $set: {
              "failover.activeTargetNodeId": targetNodeId,
              "failover.lastFailoverAt": new Date().toISOString(),
              "failover.lastFailoverReason": "seamless_1click_switch"
            }
          }
        );
        setNodeFailoverRoute(sourceNodeId, targetNodeId, ownerId, "seamless_1click_switch");
      }

      liveSocketsRepointed = repointClientSocketsInPlace(sourceNodeId, targetNodeId, ownerId);
      if (sourceLive && sourceLive.nodeId && sourceLive.nodeId !== sourceNodeId) {
        liveSocketsRepointed += repointClientSocketsInPlace(sourceLive.nodeId, targetNodeId, ownerId);
      }
      cutoverDone = true;
      invalidateAuthCache();
    };

    let flushedKeys = 0;
    if (isBridging(sourceNodeId)) {
      const fl = await flushBridgeToTargetNode(sourceNodeId, targetLive.nodeId, ownerId, { onBeforeDeactivate: performCutover });
      flushedKeys = Number((fl && fl.flushedKeys) || 0);
    } else {
      await performCutover();
    }

    const totalKeysMoved = Math.max(capturedKeys, Number(rest.keysRestored || 0)) + flushedKeys;
    recordAuditLog({
      ownerId, nodeId: targetNodeId, category: "DEVICE", action: "seamless_node_switch",
      level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId,
      message: "Zero-downtime switch: " + req.nodeDoc.nodeName + " -> " + targetDoc.nodeName + " (" + totalKeysMoved + " keys, " + tokensTransferred + " tokens, " + liveSocketsRepointed + " live sockets kept alive)"
    });
    broadcastToOwner(ownerIdStr, "failover_event", {
      mode: "seamless_switch_complete",
      logicalNodeId: sourceNodeId,
      targetNodeId,
      targetNodeName: targetDoc.nodeName,
      keysRestored: totalKeysMoved,
      tokensTransferred,
      liveSocketsRepointed,
      message: "Switched " + req.nodeDoc.nodeName + " -> " + targetDoc.nodeName + " with ZERO dropped connections!"
    });

    // Step 7 (Optional): Cleanly wipe old keys & gracefully disconnect source node so user can power off phone safely
    let sourceWipedDbs = 0;
    let sourceDisconnected = false;
    if (wipeSourceAfterSwitch && sourceLive && sourceLive.ws && sourceLive.ws.readyState === 1 && sourceLive.nodeId !== targetLive.nodeId) {
      const wRes = await wipeNodeAllDbs(sourceLive.nodeId, ownerId, { dbMeta: req.nodeDoc.dbMeta }).catch(() => ({ wipedDbs: 0 }));
      sourceWipedDbs = Number((wRes && wRes.wipedDbs) || 0);
    }
    if (disconnectSourceAfterSwitch && sourceLive && sourceLive.ws && sourceLive.ws.readyState === 1 && sourceLive.nodeId !== targetLive.nodeId && !isSourceGithub) {
      await sendToNode(sourceLive.nodeId, ownerId, { type: "control", _directNode: true, action: "graceful_disconnect" }, 3500).catch(() => {});
      disconnectNode(sourceLive.nodeId, 1000, "Graceful disconnect after Live Switch");
      sourceDisconnected = true;
    }

    res.json({
      ok: true,
      autoSelected: autoSelect,
      directRamCopy: usedDirectRam,
      sourceNodeId,
      sourceNodeName: req.nodeDoc.nodeName,
      targetNodeId,
      targetNodeName: targetDoc.nodeName,
      dbsTransferred: Number(rest.dbsRestored || 0),
      keysTransferred: totalKeysMoved,
      tokensTransferred,
      liveSocketsRepointed,
      sourceWipedDbs,
      sourceDisconnected,
      droppedConnections: 0
    });
  } catch (err) {
    if (bridgeActivatedBySwitch && !cutoverDone && isBridging(sourceNodeId) && sourceLiveForRollback && sourceLiveForRollback.nodeId) {
      await flushBridgeToTargetNode(sourceNodeId, sourceLiveForRollback.nodeId, ownerId).catch(() => {});
    }
    safeError(res, err, "Seamless node transfer failed");
  }
});

app.post("/api/nodes/:nodeId/doctor", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const n = req.nodeDoc;
    const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
    const online = Boolean(live && live.ws && live.ws.readyState === 1);
    const checks = [];
    const fixes = [];

    const dbReady = mongoose.connection.readyState === 1;
    checks.push({ id: "hub_db", label: "Hub & MongoDB Atlas", ok: dbReady, detail: dbReady ? "Connected & Ready" : "MongoDB Disconnected" });
    if (!dbReady) fixes.push("Check MONGODB_URI and Atlas IP allowlist in Render settings.");

    checks.push({ id: "uplink", label: "Edge Node WSS Uplink", ok: online && live.healthy, detail: online ? (live.healthy ? ("Connected (EWMA " + (live.ewmaRttMs ? live.ewmaRttMs.toFixed(1) + "ms" : "warming") + ")") : "Connected but missing heartbeats") : "Offline" });
    if (!online) fixes.push("Open Termux or your PC terminal and run: redrelay status && redrelay start");

    let livePingMs = null;
    if (online) {
      const t0 = performance.now();
      try {
        const pingOut = await sendToNode(n.nodeId, req.user._id, { type: "redis_cmd", db: 0, cmd: ["PING"], role: "admin", sourceTag: "DOCTOR" }, 4000);
        livePingMs = Number((performance.now() - t0).toFixed(2));
        checks.push({ id: "redis_ping", label: "End-to-End Redis PING", ok: pingOut.result === "PONG", detail: "PONG in " + livePingMs + "ms (local Redis: " + ((pingOut.timings && pingOut.timings.redis_ms) ?? "?") + "ms)" });
      } catch (e) {
        checks.push({ id: "redis_ping", label: "End-to-End Redis PING", ok: false, detail: e.message });
        fixes.push("Local Redis may be stopped. Click 'Restart Redis' in Devices or run: redrelay restart");
      }
    }

    const hw = (online && live.lastTelemetry) || n.lastTelemetry || {};
    const red = (online && live.lastRedis) || n.lastRedisSummary || {};
    const bat = hw.battery || {}, tmp = hw.temperature || {};
    const tempVal = tmp.highestReliableC !== undefined ? tmp.highestReliableC : tmp.batteryC;
    const tempOk = tempVal === null || tempVal === undefined || tempVal < 43;
    checks.push({ id: "thermal", label: "Thermal & Power Safety", ok: tempOk, detail: (tempVal != null ? tempVal + "°C" : "Normal") + (bat.percentage != null ? (" · Battery " + bat.percentage + "%" + (bat.charging ? " ⚡" : "")) : " · AC Power") });
    if (!tempOk) fixes.push("Device is running hot (" + tempVal + "°C). Improve airflow or reduce load.");

    const durClass = n.durabilityClass || (n.runtimeType === "render" ? "ephemeral" : "persistent_disk");
    const aofOk = durClass === "ephemeral" ? false : (red.aofEnabled !== false);
    const durLabel = durClass === "ephemeral" ? "EPHEMERAL DISK (Data lost on restart — click Sync Keys to Hub!)" : durClass === "hub_mirrored" ? "Hub Encrypted Mirror Active" : (aofOk ? "Persistent Disk + AOF everysec ON" : "AOF OFF (RDB only)");
    checks.push({ id: "durability", label: "Storage & Durability Class", ok: aofOk, detail: durLabel });
    if (!aofOk) fixes.push("Enable AOF durability via: redrelay config set aofEnabled true && redrelay restart");

    const tokCount = await ApiToken.countDocuments({ nodeId: n.nodeId, ownerId: req.user._id, revoked: false });
    checks.push({ id: "tokens", label: "Scoped REDRELAY_URI Tokens", ok: tokCount > 0, detail: tokCount + " active token(s)" });
    if (tokCount === 0) fixes.push("Generate a scoped REDRELAY_URI in Tokens & Apps to connect your backend.");

    const score = Math.round((checks.filter((c) => c.ok).length / Math.max(1, checks.length)) * 100);
    res.json({ ok: true, score, online, livePingMs, checks, fixes, latency: getLatencyStats(n.nodeId) });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/configs", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const configs = await SystemConfig.find({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId }).sort({ updatedAt: -1 }).lean();
    res.json({ ok: true, configs });
  } catch (err) { safeError(res, err); }
});

app.get("/api/nodes/:nodeId/settings", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const n = req.nodeDoc;
    const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
    const online = Boolean(live && live.ws && live.ws.readyState === 1);
    let liveSynced = false;
    let settings = Object.assign({
      redisMaxMemory: (n.configSnapshot && n.configSnapshot.maxmemory) || "384mb",
      redisEvictionPolicy: (n.configSnapshot && n.configSnapshot.policy) || "noeviction",
      aofEnabled: n.configSnapshot && n.configSnapshot.aofEnabled !== undefined ? Boolean(n.configSnapshot.aofEnabled) : true,
      maxPipelineSize: Number((n.configSnapshot && n.configSnapshot.maxPipelineSize) || 100),
      maxResponseBytes: Number((n.configSnapshot && n.configSnapshot.maxResponseBytes) || 4194304),
      redisUseUnixSocket: Boolean(n.configSnapshot && n.configSnapshot.redisUseUnixSocket),
      auditLogWrites: n.configSnapshot && n.configSnapshot.auditLogWrites !== undefined ? Boolean(n.configSnapshot.auditLogWrites) : true,
      auditLogReads: Boolean(n.configSnapshot && n.configSnapshot.auditLogReads),
      powerOverride: (n.configSnapshot && n.configSnapshot.powerOverride) || "auto",
      thermalEcoOn: Number((n.configSnapshot && n.configSnapshot.thermalEcoOn) || 39),
      thermalThrottleOn: Number((n.configSnapshot && n.configSnapshot.thermalThrottleOn) || 43),
      thermalHardCutoffC: Number((n.configSnapshot && n.configSnapshot.thermalHardCutoffC) || 46),
      telemetryIntervalMs: Number((n.configSnapshot && n.configSnapshot.telemetryIntervalMs) || 15000),
      gpsIntervalMs: Number((n.configSnapshot && n.configSnapshot.gpsIntervalMs) || 60000),
      backupIntervalMin: Number((n.configSnapshot && n.configSnapshot.backupIntervalMin) || 60),
      backupRetentionCount: Number((n.configSnapshot && n.configSnapshot.backupRetentionCount) || 10),
      backupEncrypt: n.configSnapshot && n.configSnapshot.backupEncrypt !== undefined ? Boolean(n.configSnapshot.backupEncrypt) : true,
      backupKeyId: (n.configSnapshot && n.configSnapshot.backupKeyId) || "bk_v1",
      telemetry: (n.configSnapshot && n.configSnapshot.privacy) || { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false },
      offsiteBackup: (n.configSnapshot && n.configSnapshot.offsiteBackup) || { enabled: false, endpoint: "", bucket: "", region: "auto", prefix: "redrelay-backups/", accessKeyId: "", hasSecret: false }
    });
    if (online) {
      try {
        const resp = await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "agent_config_get" }, 6000);
        if (resp && resp.settings) {
          settings = Object.assign(settings, resp.settings);
          liveSynced = true;
        }
      } catch {}
    }
    res.json({
      ok: true,
      online,
      liveSynced,
      settings,
      node: {
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        group: n.group || "default",
        tags: n.tags || [],
        maintenance: Boolean(n.maintenance),
        masterPasswordHint: n.masterPasswordHint || "Not set",
        runtimeType: n.runtimeType || "termux",
        agentVersion: n.agentVersion || "3.2.7",
        alertConfig: mergeAlertConfig(n.alertConfig)
      }
    });
  } catch (err) { safeError(res, err); }
});

app.post("/api/nodes/:nodeId/settings", requireAuth, loadOwnedNode, async (req, res) => {
  try {
    const raw = (req.body && typeof req.body === "object") ? req.body : {};
    // Fail fast on invalid patches (agent parity) instead of a wasted
    // Hub -> Agent round-trip; throws 400, handled by safeError below.
    const patch = validateAgentSettingsPatch(raw);
    const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", correlationId: req.correlationId, op: "agent_config_update", payload: patch }, 12000);
    const safeSettings = (out && out.settings) ? out.settings : {};
    // Persist safe redacted snapshot in MongoDB (NEVER log or persist raw offsiteBackup.secretAccessKey!)
    const safeSnapshot = Object.assign({}, req.nodeDoc.configSnapshot || {}, safeSettings, {
      maxmemory: safeSettings.redisMaxMemory || (req.nodeDoc.configSnapshot && req.nodeDoc.configSnapshot.maxmemory),
      policy: safeSettings.redisEvictionPolicy || (req.nodeDoc.configSnapshot && req.nodeDoc.configSnapshot.policy)
    });
    await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { configSnapshot: safeSnapshot } }).catch(() => {});
    saveSystemConfig({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_settings", config: safeSettings, updatedBy: req.user.username });
    recordAuditLog({
      ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "node_settings_updated",
      level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId,
      message: "Updated node settings (" + ((out && Array.isArray(out.appliedFields) ? out.appliedFields.join(", ") : "live")) + ")"
    });
    res.json({ ok: true, ...out });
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
    const fwCheck = evaluateNodeIpFirewall(req.params.nodeId || principal.nodeId, ip);
    if (!fwCheck.allowed) {
      recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, correlationId: req.correlationId, source: "gateway", statusCode: 403, code: "NODE_FIREWALL_BLOCKED", message: "Blocked HTTP gateway from IP " + ip + " (" + fwCheck.reason + ")", path: req.path, method: req.method, ip });
      return res.status(403).json({ ok: false, error: "Blocked by node IP Firewall (" + fwCheck.reason + ")" });
    }
    if (!principal.isAdmin && !isIpAllowedForToken(ip, principal.allowedIps)) {
      recordErrorLog({ ownerId: principal.ownerId, nodeId: principal.nodeId, correlationId: req.correlationId, source: "gateway", statusCode: 403, code: "IP_NOT_ALLOWLISTED", message: "Blocked gateway request from IP " + ip + " (not in token allowlist)", path: req.path, method: req.method, ip });
      return res.status(403).json({ ok: false, error: "Client IP is not permitted by this token's IP allowlist" });
    }
    const gatewayCost = /\/(pipeline|batch)$/.test(req.path) && Array.isArray(req.body)
      ? Math.max(1, Math.min(req.body.length, MAX_GATEWAY_PIPELINE_COMMANDS)) : 1;
    if (!checkTokenRateLimit(principal.cacheKey, principal.rateLimitPerMin, null, gatewayCost)) return res.status(429).json({ ok: false, error: "Token rate limit exceeded" });
    if (req.params.nodeId && !isExplicitNodeAuthorizedForPrincipal(req.params.nodeId, principal)) {
      return res.status(403).json({ ok: false, error: "Token does not match target node" });
    }
    req.principal = principal; next();
  } catch (err) { safeError(res, err, "Gateway authentication failed"); }
}

app.post("/api/v1/ws-ticket", authenticateGateway, (req, res) => res.json({ ok: true, ticket: issueWsTicket(req.principal), expiresInSec: 30 }));

async function handleSingleCmd(req, res) {
  const db = parseStrictDbIndex(req.params.db);
  if (db === null) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
  if (!req.principal.isAdmin && !req.principal.allowedDbs.includes(db)) return res.status(403).json({ ok: false, error: "DB " + db + " not allowed" });
  if (!Array.isArray(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: 'Send JSON array like ["SET","key","val"]' });
  // v10.5 (round 007) + v10.6 (round 008): shared isValidRedisCommandArray
  // gate before ANY branching (PUBLISH/PUBSUB included) so nested
  // objects/arrays or a blank/numeric command head never reach
  // publishToScope unvalidated. Same helper as HTTP pipeline + WS paths.
  if (!isValidRedisCommandArray(req.body)) return res.status(400).json({ ok: false, error: "Command must be a non-empty array of plain strings or finite numbers" });
  const cmdHead = String(req.body[0]).trim().toUpperCase();
  if (cmdHead === "PUBLISH" || cmdHead === "PUBSUB") {
    try {
      const t0 = performance.now();
      const result = cmdHead === "PUBLISH"
        ? (() => { if (req.body.length < 3) throw Object.assign(new Error("PUBLISH requires channel and message"), { statusCode: 400 }); return publishToScope(req.principal.ownerId, req.principal.nodeId, req.principal, req.body[1], req.body[2]); })()
        : handlePubSubInfoCommand(req.principal.ownerId, req.principal.nodeId, req.principal, req.body.slice(1));
      const ms = Number((performance.now() - t0).toFixed(2));
      return res.json({ ok: true, correlationId: req.correlationId, result, cached: false, ms, timings: { hub_processing_ms: ms, hub_agent_rtt_ms: 0, redis_ms: 0 } });
    } catch (err) { return safeError(res, err); }
  }
  if (isReadonlyForbidden(req.principal, req.body)) return res.status(403).json({ ok: false, error: "Readonly token cannot run mutating commands" });
  if (!checkKeyPrefixScope(req.principal, req.body)) return res.status(403).json({ ok: false, error: "Command violates token keyPrefix policy" });
  const appTag = String(req.headers["x-app-name"] || req.principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "http";
  const timeoutMs = clampGatewayTimeoutMs(req.headers["x-timeout-ms"], 4000, 500, 15000);
  const idemRaw = req.headers["x-idempotency-key"];
  try {
    const runWork = async () => {
      const rng = checkCommandRangeSafety(req.body); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 });
      const consistency = String(req.headers["x-redrelay-consistency"] || "strong").toLowerCase();
      const out = await executeCommandWithConsistency(req.principal.nodeId, req.principal.ownerId, { type: "redis_cmd", correlationId: req.correlationId, db, cmd: req.body, role: req.principal.role, sourceTag: "HTTP:" + appTag + "@" + extractClientIp(req) }, { consistency, timeoutMs });
      return { ok: true, correlationId: out.correlationId, result: out.result, cached: Boolean(out.cached), ms: out.ms, timings: out.timings };
    };
    res.json(idemRaw ? await idempotencyMgr.run(req.principal.nodeId + ":" + String(req.principal.cacheKey || "").slice(0, 16) + ":db" + db + ":" + String(idemRaw).slice(0, 80), req.body, runWork) : await runWork());
  } catch (err) { safeError(res, err); }
}

async function handlePipelineCmd(req, res) {
  const db = parseStrictDbIndex(req.params.db);
  if (db === null) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
  if (!req.principal.isAdmin && !req.principal.allowedDbs.includes(db)) return res.status(403).json({ ok: false, error: "DB " + db + " not allowed" });
  if (!Array.isArray(req.body) || !req.body.length) return res.status(400).json({ ok: false, error: "Empty pipeline" });
  if (req.body.length > MAX_GATEWAY_PIPELINE_COMMANDS) return res.status(400).json({ ok: false, error: "Pipeline exceeds max " + MAX_GATEWAY_PIPELINE_COMMANDS + " commands" });
  for (const item of req.body) if (!isValidRedisCommandArray(item)) return res.status(400).json({ ok: false, error: "Pipeline commands must be non-empty arrays of plain strings or finite numbers" });
  for (const item of req.body) if (isReadonlyForbidden(req.principal, item)) return res.status(403).json({ ok: false, error: "Readonly token cannot run mutating commands" });
  for (const item of req.body) if (!checkKeyPrefixScope(req.principal, item)) return res.status(403).json({ ok: false, error: "Pipeline key violates token keyPrefix policy" });
  const appTag = String(req.headers["x-app-name"] || req.principal.name).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "http";
  const timeoutMs = clampGatewayTimeoutMs(req.headers["x-timeout-ms"], 8000, 1000, 30000);
  const atomic = req.headers["x-redis-atomic"] === "true", idemRaw = req.headers["x-idempotency-key"];
  try {
    const runWork = async () => {
      for (const item of req.body) { const rng = checkCommandRangeSafety(item); if (!rng.ok) throw Object.assign(new Error(rng.error), { statusCode: 400 }); }
      const out = await executeCommandWithConsistency(req.principal.nodeId, req.principal.ownerId, { type: "redis_pipeline", correlationId: req.correlationId, db, commands: req.body, atomic, role: req.principal.role, sourceTag: "PIPE:" + appTag + "@" + extractClientIp(req) }, { consistency: "strong", timeoutMs });
      return { ok: true, correlationId: out.correlationId, results: out.results, succeeded: out.succeeded, failed: out.failed, partialFailure: out.partialFailure, ms: out.ms, timings: out.timings };
    };
    res.json(idemRaw ? await idempotencyMgr.run(req.principal.nodeId + ":" + String(req.principal.cacheKey || "").slice(0, 16) + ":pipe" + db + ":" + String(idemRaw).slice(0, 80), req.body, runWork) : await runWork());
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


// Phase 2A: quota gate for token-creation routes owned by orchestrators
// (create-advanced / quick-provision / quick-uri). Server-owned token routes
// above enforce inline and never reach here.
const ORCHESTRATOR_TOKEN_CREATE_PATHS = [
  /^\/api\/nodes\/[^/]+\/tokens\/create-advanced$/,
  /^\/api\/nodes\/[^/]+\/dbs\/\d+\/quick-provision$/,
  /^\/api\/overview\/quick-uri$/
];
app.use(async (req, res, next) => {
  try {
    if (req.method !== "POST" || !ORCHESTRATOR_TOKEN_CREATE_PATHS.some((re) => re.test(req.path))) return next();
    const resolved = await resolveSessionUser(req).catch(() => null);
    if (!resolved || !resolved.user) return next();
    const block = await quotaBlock(resolved.user, "tokens");
    if (block) return quotaExceeded(res, block);
    if (req.body && typeof req.body === "object" && req.body.rateLimitPerMin !== undefined) {
      req.body.rateLimitPerMin = clampTokenRateForUser(resolved.user, req.body.rateLimitPerMin);
    }
    return next();
  } catch (err) { return safeError(res, err, "Quota check failed"); }
});

attachGithubRoutes(app, { requireAuth, loadOwnedNode, resolveSessionUser, safeError, getBaseUrl, extractClientIp, setSessionCookie, SESSION_TTL_MS, sanitizeNextPath, hitRateLimit });
attachRenderRoutes(app, { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp });
attachLogsRoutes(app, { requireAuth, safeError, extractClientIp });
attachReliabilityRoutes(app, { requireAuth, loadOwnedNode, safeError, extractClientIp });
attachCliRoutes(app, { requireAuth, loadOwnedNode, safeError, extractClientIp });
attachBrowserRoutes(app, { requireAuth, loadOwnedNode, safeError, extractClientIp });
attachTokensRoutes(app, { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp, isHashAlreadyTaken });
attachMeshRoutes(app, { relayRegistry, resolveGatewayBearer, resolveSessionUser, requireAuth, activeNodes, getActiveNodeForOwner });
attachFederationRoutes(app, { federation: federationManager, requireAdminVault: adminCmdCenter.requireVaultAuth, getBaseUrl, pushAudit: adminCmdCenter.pushAdminAudit });
attachDbAppsRoutes(app, { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp });
attachDbRegistryRoutes(app, { requireAuth, safeError, getBaseUrl, extractClientIp, hitRateLimit });
attachFleetRoutes(app, { requireAuth, loadOwnedNode, safeError, extractClientIp });
attachPerfRoutes(app, { requireAuth, loadOwnedNode, safeError, extractClientIp });
attachOverviewRoutes(app, { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp });
attachProfileRoutes(app, { requireAuth, safeError, getBaseUrl, extractClientIp });
attachSupportRoutes(app, { requireAuth, safeError, getBaseUrl, extractClientIp, hitRateLimit });
attachUserStorageRoutes(app, { requireAuth, safeError, extractClientIp, onBackupConfigUpdated: (ownerId) => syncBackupConfigToOwnerNodes(ownerId) });
const externalBackupService = attachExternalBackupRoutes(app, { requireAuth, safeError, extractClientIp, getBaseUrl, sendToNode, activeNodes });
attachAdminVaultRoutes(app, { resolveSessionUser, extractClientIp, hitRateLimit, rateBuckets, hubReadiness, HUB_VERSION });
attachTelegramBotRoutes(app, { extractClientIp, hitRateLimit, safeError, migrateOrFailoverNode, inspectStandbyCandidates });
const adminAppControlService = attachAdminAppControlRoutes(app, {
  requireVaultAuth: adminCmdCenter.requireVaultAuth,
  pushAdminAudit: adminCmdCenter.pushAdminAudit,
  activeNodes,
  disconnectNode,
  sendAgentControlFrame,
  MobileAppDevice,
  Node,
  SystemConfig
});
registerLifecycleHooks({
  onAgentHelloBlockCheck: (_rec, helloMsg) => {
    const devId = helloMsg && helloMsg.deviceId;
    if (devId && adminAppControlService.isDeviceBlocked(devId)) {
      return { blocked: true, reason: "Device blocked by administrator" };
    }
    return { blocked: false };
  }
});
attachMobileAppRoutes(app, { requireAuth, getBaseUrl, safeError });
attachLabRoutes(app, { requireAuth, resolveSessionUser, isSupportAdmin, safeError });
publicLabTelemetry = createPublicLabTelemetryService({
  mongoose,
  User,
  Node,
  ExternalBackupTarget,
  getPublicHubTelemetry,
  getRelayTelemetryStats: () => relayRegistry.getPublicTelemetryStats(),
  getFederationStatus: () => federationManager.getFederationStatus(),
  getLabBridgeState: () => labBridgeState,
  getRuntimeConfig: () => runtimeConfig,
  isShuttingDownFn: () => isShuttingDown,
  extractClientIp,
  hubVersion: HUB_VERSION
});
publicLabTelemetry.attachRoutes(app);

// Inbound 1-Click Official RedRelay Telegram Bot Link Webhook (called by Telegram Server)
app.post("/api/webhooks/telegram-link", async (req, res) => {
  try {
    const expected = getBridgeConfig().secret;
    const incoming = String(req.headers["x-redrelay-secret"] || req.headers["x-api-key"] || "").trim();
    if (!expected || !incoming || !safeEqual(incoming, expected)) {
      return res.status(403).json({ ok: false, error: "Unauthorized Telegram bridge webhook" });
    }
    const { ownerId, chatId, telegramUsername, telegramFirstName, botUsername } = req.body || {};
    if (!ownerId || !chatId) return res.status(400).json({ ok: false, error: "ownerId & chatId required" });
    const userDoc = await User.findById(ownerId);
    if (!userDoc) return res.status(404).json({ ok: false, error: "User not found" });

    const curInteg = Object.assign({}, userDoc.integrations || {});
    const prevTg = curInteg.telegram || {};
    curInteg.telegram = {
      connected: true,
      mode: "official",
      enabled: true,
      blockedByUser: false,
      chatId: String(chatId).trim(),
      telegramUsername: String(telegramUsername || "").trim().replace(/^@/, ""),
      telegramFirstName: String(telegramFirstName || "").trim().slice(0, 60),
      botUsername: String(botUsername || "").trim().replace(/^@/, ""),
      botTokenEnc: prevTg.botTokenEnc || null,
      tokenHint: "Official Bot",
      events: prevTg.events || { critical: true, nodeOffline: true, failover: true, backup: false, security: true },
      interactiveCommands: prevTg.interactiveCommands || { enabled: true, allowFailover: true, allowPanicRevoke: false },
      updatedAt: new Date().toISOString(),
      lastTestAt: new Date().toISOString(),
      lastTestOk: true
    };
    userDoc.integrations = curInteg;
    userDoc.markModified("integrations");
    await userDoc.save();

    recordAuditLog({
      ownerId: userDoc._id, category: "CONFIG", action: "telegram_official_linked",
      level: "info", actor: userDoc.username, ip: extractClientIp(req),
      message: "Linked Official RedRelay Telegram Bot to chat " + String(chatId) + (telegramUsername ? (" (@" + telegramUsername + ")") : "")
    });
    res.json({ ok: true, linked: true, username: userDoc.username });
  } catch (err) { safeError(res, err, "Telegram link webhook failed"); }
});

// Real-Time Security Threat Shield Telemetry (Owner-Scoped)
const threatShieldCache = new Map();
app.get("/api/security/threats", requireAuth, async (req, res) => {
  try {
    const uid = req.user._id;
    const cacheKey = String(uid);
    const cached = threatShieldCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 30000 && req.query.fresh !== "1") {
      return res.json(cached.payload);
    }
    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (body && body.ok) {
        if (threatShieldCache.size > 5000) threatShieldCache.clear();
        threatShieldCache.set(cacheKey, { at: Date.now(), payload: body });
      }
      return origJson(body);
    };
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const soon7d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const [blocked24h, rateLimited24h, critAlerts, sessionsCnt, expiringToks, pausedToks, fwConfigs, recentThreats] = await Promise.all([
      ErrorLog.countDocuments({ ownerId: uid, statusCode: { $in: [401, 403] }, timestamp: { $gte: since24h } }).catch(() => 0),
      ErrorLog.countDocuments({ ownerId: uid, statusCode: 429, timestamp: { $gte: since24h } }).catch(() => 0),
      Alert.countDocuments({ ownerId: uid, status: "open", severity: "critical" }).catch(() => 0),
      Session.countDocuments({ userId: uid, expiresAt: { $gt: new Date() } }).catch(() => 0),
      ApiToken.countDocuments({ ownerId: uid, revoked: false, expiresAt: { $ne: null, $lte: soon7d } }).catch(() => 0),
      ApiToken.countDocuments({ ownerId: uid, revoked: false, paused: true }).catch(() => 0),
      SystemConfig.find({ ownerId: uid, scope: "node_ip_firewall" }).lean().catch(() => []),
      ErrorLog.find({ ownerId: uid, statusCode: { $in: [401, 403, 429] }, timestamp: { $gte: since24h } }).sort({ timestamp: -1 }).limit(8).select("source statusCode code ip path message timestamp").lean().catch(() => [])
    ]);
    let firewallRules = 0;
    for (const f of fwConfigs) {
      const c = (f && f.config) || {};
      firewallRules += (Array.isArray(c.blocklist) ? c.blocklist.length : 0) + (Array.isArray(c.allowlist) ? c.allowlist.length : 0);
    }
    const threatScore = (critAlerts * 35) + (blocked24h * 4) + (rateLimited24h * 3) + (expiringToks * 5);
    const level = (critAlerts > 0 || blocked24h >= 15 || threatScore >= 50) ? "HIGH" : (blocked24h >= 3 || rateLimited24h >= 5 || expiringToks > 0) ? "ELEVATED" : "SAFE";
    res.json({
      ok: true,
      level,
      threatScore: Math.min(100, threatScore),
      metrics: { blocked24h, rateLimited24h, critAlerts, activeSessions: sessionsCnt, expiringToks, pausedToks, firewallRules },
      recentThreats
    });
  } catch (err) { safeError(res, err, "Failed to load security threat shield"); }
});

// Pre-Publish Cross-Platform Readiness & Flow Verification Endpoint
app.get("/api/release/verify", requireAuth, async (req, res) => {
  try {
    const uid = req.user._id;
    const [userDoc, nodes] = await Promise.all([
      User.findById(uid).select("username email githubIntegration.connected integrations.telegram.connected integrations.webhook.connected").lean(),
      Node.find({ ownerId: uid, revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId nodeName runtimeType status lastSeenAt").lean()
    ]);
    const platforms = { termux: 0, pc: 0, render: 0, github: 0 };
    let onlineCount = 0;
    for (const n of nodes) {
      const rt = String(n.runtimeType || "termux").toLowerCase();
      const k = rt === "github" ? "github" : rt === "render" ? "render" : (rt === "pc" || rt === "desktop") ? "pc" : "termux";
      platforms[k] = (platforms[k] || 0) + 1;
      const live = activeNodes.get(n.nodeId);
      if (live && live.ws && live.ws.readyState === 1) onlineCount++;
    }
    res.json({
      ok: true,
      version: "5.5.0-rc1",
      dbConnected: mongoose.connection.readyState === 1,
      nodesTotal: nodes.length,
      nodesOnline: onlineCount,
      platforms,
      integrations: {
        github: Boolean(userDoc && userDoc.githubIntegration && userDoc.githubIntegration.connected),
        telegram: Boolean(userDoc && userDoc.integrations && userDoc.integrations.telegram && userDoc.integrations.telegram.connected),
        webhook: Boolean(userDoc && userDoc.integrations && userDoc.integrations.webhook && userDoc.integrations.webhook.connected)
      }
    });
  } catch (err) { safeError(res, err, "Release verification failed"); }
});

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const PUBLIC_V2_DIR = path.join(__dirname, "..", "public-v2");

function sanitizeNextPath(raw) {
  if (typeof raw !== "string") return "/console";
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/console";
  if (/[\r\n\0]/.test(trimmed)) return "/console";
  try {
    const parsed = new URL(trimmed, "http://redrelay.local");
    if (parsed.origin !== "http://redrelay.local") return "/console";
    const hasV2 = fs.existsSync(path.join(PUBLIC_V2_DIR, "index.html"));
    const allowed = hasV2 ? ["/", "/console", "/console-v2", "/dashboard", "/pair"] : ["/", "/console", "/dashboard", "/pair"];
    if (!allowed.includes(parsed.pathname)) return "/console";
    return parsed.pathname + parsed.search;
  } catch {
    return "/console";
  }
}

async function resolveSessionUserSafe(req) {
  if (mongoose.connection.readyState !== 1) return { dbReady: false, session: null };
  try {
    const session = await resolveSessionUser(req);
    return { dbReady: true, session };
  } catch {
    return { dbReady: false, session: null };
  }
}

app.use(express.static(PUBLIC_DIR, {
  index: false,
  etag: true,
  setHeaders(res, filePath) {
    const normalized = String(filePath || "").replace(/\\/g, "/");
    if (normalized.includes("/assets/") || normalized.endsWith("/favicon.svg")) {
      res.setHeader("Cache-Control", "public, max-age=604800");
    } else if (/\.html$/i.test(normalized)) {
      res.setHeader("Cache-Control", "no-cache");
    } else if (/\.(?:js|css)$/i.test(normalized)) {
      res.setHeader("Cache-Control", "public, max-age=300");
    }
  }
}));

app.get("/login", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  const { dbReady, session } = await resolveSessionUserSafe(req);
  if (dbReady && session) {
    return res.redirect(302, sanitizeNextPath(req.query.next));
  }
  return res.sendFile(path.join(PUBLIC_DIR, "login.html"));
});

app.get("/signup", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  const { dbReady, session } = await resolveSessionUserSafe(req);
  if (dbReady && session) {
    return res.redirect(302, sanitizeNextPath(req.query.next));
  }
  return res.sendFile(path.join(PUBLIC_DIR, "signup.html"));
});

app.get("/free-redis-hosting", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "free-redis-hosting.html")));
app.get("/redis-alternative", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "redis-alternative.html")));
app.get("/termux-redis-server", (req, res) => res.sendFile(path.join(PUBLIC_DIR, "termux-redis-server.html")));
app.get("/support", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "support.html")));
app.get("/status", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "status.html")));
app.get("/lab", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "lab.html")));
app.get("/privacy", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "privacy.html")));
app.get("/terms", (_req, res) => res.sendFile(path.join(PUBLIC_DIR, "terms.html")));
app.get("/privacy-policy", (_req, res) => res.redirect(301, "/privacy"));
app.get("/terms-and-conditions", (_req, res) => res.redirect(301, "/terms"));
app.get("/", (req, res) => {
  if (req.query && typeof req.query.code === "string" && req.query.code.trim()) {
    return res.redirect(302, "/pair?code=" + encodeURIComponent(req.query.code.trim()));
  }
  return res.sendFile(path.join(PUBLIC_DIR, "landing.html"));
});

if (fs.existsSync(path.join(PUBLIC_V2_DIR, "index.html"))) {
  app.use("/v2-assets", express.static(PUBLIC_V2_DIR, {
    index: false,
    etag: true,
    setHeaders(res, filePath) {
      const normalized = String(filePath || "").replace(/\\/g, "/");
      if (normalized.includes("/assets/") || normalized.endsWith("/favicon.svg")) {
        res.setHeader("Cache-Control", "public, max-age=604800");
      } else if (/\.html$/i.test(normalized)) {
        res.setHeader("Cache-Control", "no-cache");
      } else if (/\.(?:js|css)$/i.test(normalized)) {
        res.setHeader("Cache-Control", "no-cache");
      }
    }
  }));
}

app.get("/console-v2", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  const { dbReady, session } = await resolveSessionUserSafe(req);
  if (dbReady && !session) {
    return res.redirect(302, "/login?next=%2Fconsole-v2");
  }
  const v2Index = path.join(PUBLIC_V2_DIR, "index.html");
  if (!fs.existsSync(v2Index)) {
    return res.redirect(302, "/console");
  }
  return res.sendFile(v2Index);
});

app.get(["/pair", "/dashboard", "/console"], async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private");
  const { dbReady, session } = await resolveSessionUserSafe(req);
  if (dbReady && !session) {
    const targetNext = req.originalUrl ? sanitizeNextPath(req.originalUrl) : "";
    const qs = targetNext && targetNext !== "/console" ? ("?next=" + encodeURIComponent(targetNext)) : "";
    return res.redirect(302, "/login" + qs);
  }
  return res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

const server = http.createServer(app);
server.keepAliveTimeout = 60000;
server.headersTimeout = 15000;
server.requestTimeout = 15000;
server.maxHeadersCount = 60;
server.on("connection", (sock) => { try { sock.setNoDelay(true); } catch {} });
attachWebSockets(server);
initMobileAppWs({ resolveSessionUser });
initLabBridge();

async function gracefulShutdown(sig) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log("[Hub] Received " + sig + " — draining connections...");
  server.close(() => {});
  stopPlatformGuard();
  stopDbRegistryScheduler();
  stopLabBridge();
  if (typeof publicLabTelemetry !== "undefined" && publicLabTelemetry) publicLabTelemetry.stop();
  federationManager.shutdown();
  await gracefulShutdownRelay();
  await primaryHubLease.release().catch(() => {});
  await mongoose.disconnect().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("uncaughtException", (err) => {
  console.error("[Hub UncaughtException]", err && err.stack ? err.stack : err);
  try { recordErrorLog({ source: "hub", statusCode: 500, code: "UNCAUGHT_EXCEPTION", message: (err && err.message) || String(err), stack: err && err.stack ? err.stack : "" }); } catch {}
  // Process state is unknown after an uncaught exception: drain and exit
  // nonzero so the platform restarts a clean instance instead of serving
  // from corrupted state indefinitely.
  const force = setTimeout(() => process.exit(1), 5000);
  if (typeof force.unref === "function") force.unref();
  gracefulShutdown("uncaughtException").then(() => process.exit(1)).catch(() => process.exit(1));
});
process.on("unhandledRejection", (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  console.error("[Hub UnhandledRejection]", msg);
  recordErrorLog({ source: "hub", statusCode: 500, code: "UNHANDLED_REJECTION", message: msg, stack: reason && reason.stack ? reason.stack : "" });
});

async function start() {
  setRelayBootReady(false);
  console.log("[Hub] Booting RedRelay Central Cloud Hub v" + HUB_VERSION + " (Node " + process.version + ", PORT=" + PORT + ")...");
  assertEncryptionConfig();
  if (Number(process.env.WEB_CONCURRENCY || 1) > 1) console.warn("[WARN] Central Hub uses process-local WS routing; deploy 1 instance.");
  if (!MONGODB_URI) { console.error("[FATAL] MONGODB_URI required!"); process.exit(1); }
  const resetReadiness = (errMsg) => {
    hubReadiness.primaryActivated = false;
    hubReadiness.bridgeRehydrated = false;
    hubReadiness.failoverInitialized = false;
    hubReadiness.githubInitialized = false;
    hubReadiness.lastActivationError = errMsg || null;
  };

  const activateAsPrimaryHub = async () => {
    if (activationInProgress) return;
    activationInProgress = true;
    resetReadiness(null);
    setRelayBootReady(false);
    try {
      await Node.updateMany({ status: "online" }, { $set: { status: "offline" } }).catch(() => {});
      const renderNodes = await Node.find({ runtimeType: "render", revoked: false }).lean().catch(() => []);
      for (const rn of renderNodes) {
        if (rn.cloudMeta && rn.cloudMeta.keepAliveUrl) {
          validateRenderKeepAliveUrl(rn.cloudMeta.keepAliveUrl).then((u) => { if (u) registerCloudKeepAlive(rn.nodeId, rn.ownerId, u, "render", { intervalMs: rn.cloudMeta.pingIntervalMs, paused: Boolean(rn.cloudMeta.keepAlivePaused) }); }).catch(() => {});
        }
      }
      // Fail-closed: NEVER swallow rehydrateBridgesOnStartup() errors and report ready!
      await rehydrateBridgesOnStartup(async (ownerId) => {
        const u = await User.findById(ownerId).select("githubIntegration.bridgeMongoUriEnc").lean().catch(() => null);
        return (u && u.githubIntegration && u.githubIntegration.bridgeMongoUriEnc) || null;
      });
      hubReadiness.bridgeRehydrated = true;
      await initFailoverEngine();
      hubReadiness.failoverInitialized = true;
      initDbRegistryScheduler();
      await rehydrateIpFirewallsOnStartup().catch(() => {});
      await loadPlatformSettingsOnStartup().catch(() => {});
      await loadMobileGlobalPolicyOnStartup().catch(() => {});
      await adminAppControlService.loadBlockedDevicesFromDb().catch(() => {});
      await relayRegistry.loadFromDb().catch(() => {});
      await federationManager.initIdentity().catch(() => {});
      if (runtimeConfig.get("federationEnabled")) {
        federationManager.syncPeersFromDirectory().catch(() => {});
      } else {
        federationManager.maybePrintStartupBanner();
      }
      await initGithubOrchestrator();
      hubReadiness.githubInitialized = true;
      externalBackupService.initScheduler({ sendToNodeFn: sendToNode, activeNodesMap: activeNodes });
      initPlatformGuard();
      hubReadiness.primaryActivated = true;
      setRelayBootReady(true);
      console.log("[Hub] Activated as authoritative Primary Hub (leaseEpoch=" + primaryHubLease.leaseEpoch + ").");
    } catch (actErr) {
      resetReadiness(actErr && actErr.message ? actErr.message : String(actErr));
      setRelayBootReady(false);
      stopFailoverEngine();
      stopGithubOrchestrator();
      stopCloudPingLoop();
      stopPlatformGuard();
      externalBackupService.stopScheduler();
      throw actErr;
    } finally {
      activationInProgress = false;
    }
  };

  primaryHubLease.onLeaseLost = (reason) => {
    console.error("[Hub FAIL-STOP] Lost primary_hub lease (" + reason + ") — stopping background loops & closing active uplinks!");
    resetReadiness(reason);
    setRelayBootReady(false);
    stopFailoverEngine();
    stopDbRegistryScheduler();
  stopLabBridge();
    stopGithubOrchestrator();
    stopCloudPingLoop();
      stopPlatformGuard();
    externalBackupService.stopScheduler();
    for (const [nid] of activeNodes.entries()) {
      disconnectNode(nid, 1001, "Hub lease lost");
    }
    if (!isShuttingDown && mongoose.connection.readyState === 1) {
      primaryHubLease.startAcquireRetryLoop(activateAsPrimaryHub, 3000);
    }
  };

  mongoose.connection.on("disconnected", () => {
    console.warn("[Hub] MongoDB disconnected — revoking local lease & returning 503.");
    primaryHubLease.handleMongoDisconnect();
    setRelayBootReady(false);
  });
  mongoose.connection.on("reconnected", () => {
    console.log("[Hub] MongoDB reconnected — scheduling primary_hub lease reacquisition...");
    if (!isShuttingDown && !primaryHubLease.isValid()) {
      primaryHubLease.startAcquireRetryLoop(activateAsPrimaryHub, 2000);
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "0.0.0.0", () => {
      server.removeListener("error", reject);
      console.log("[Hub] Listening on 0.0.0.0:" + PORT + " — connecting to MongoDB Atlas...");
      resolve();
    });
  });

  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  console.log("[Hub] MongoDB Atlas connected.");
  await runtimeConfig.loadFromDb(SystemConfig);

  const leaseRes = await primaryHubLease.acquire();
  if (!leaseRes.acquired) {
    console.warn("[WARN] Failed to acquire primary_hub lease (" + leaseRes.reason + ") — keeping 503 standby & retrying every 3s.");
    primaryHubLease.startAcquireRetryLoop(activateAsPrimaryHub, 3000);
  } else {
    primaryHubLease.startRenewalLoop();
    try {
      await activateAsPrimaryHub();
    } catch (bootActErr) {
      console.error("[WARN] Primary activation failed (" + bootActErr.message + ") — releasing lease & retrying every 3s.");
      await primaryHubLease.release().catch(() => {});
      primaryHubLease.startAcquireRetryLoop(activateAsPrimaryHub, 3000);
    }
  }
  console.log("[Hub] RedRelay Central Cloud Hub v" + HUB_VERSION + " boot complete (leaseHeld=" + leaseRes.acquired + ", leaseEpoch=" + leaseRes.leaseEpoch + ") on port " + PORT);
}

if (require.main === module) start().catch((err) => { console.error("[Hub Fatal]", err.message); process.exit(1); });
module.exports = { app, server, start, publicLabTelemetry, sanitizeNextPath, sanitizeUserPreferences, shouldGzip, acceptsGzip, parseStrictDbIndex, validateAgentSettingsPatch, clampGatewayTimeoutMs, MAX_GATEWAY_PIPELINE_COMMANDS, cleanSponsorHttpsUrl };
