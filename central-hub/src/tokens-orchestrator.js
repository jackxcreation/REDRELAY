"use strict";

const net = require("net");
const mongoose = require("mongoose");
const { Node, ApiToken, AuditLog } = require("./models");
const { hmacTokenHash, getCandidateTokenHashes, randomHex, hasSufficientEntropy, maskSecretHint } = require("./utils/crypto");
const { buildConnectionUri, maskConnectionUri, recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const {
  activeNodes, sendToNode, listClientConnections, revokeTokenSessions,
  invalidateAuthCache, checkKeyPrefixScope, isIpAllowedForToken, getActiveNodeForOwner
} = require("./relay");

const TOKEN_PRESETS = {
  ecom_backend: {
    label: "E-Commerce Backend",
    desc: "Scoped to DB 0 with ecom: prefix, 90-day expiry & 3000 req/min",
    role: "readwrite",
    allowedDbs: [0],
    keyPrefix: "ecom:",
    rateLimitPerMin: 3000,
    expiresInDays: 90,
    tags: ["prod", "ecom"]
  },
  analytics_ro: {
    label: "Analytics Read-Only",
    desc: "Strict read-only observer across DB 0 & 1 with 30-day expiry",
    role: "readonly",
    allowedDbs: [0, 1],
    keyPrefix: "",
    rateLimitPerMin: 1200,
    expiresInDays: 30,
    tags: ["readonly", "analytics"]
  },
  cache_worker: {
    label: "High-Throughput Cache",
    desc: "Dedicated DB 1 cache namespace with 6000 req/min burst",
    role: "readwrite",
    allowedDbs: [1],
    keyPrefix: "cache:",
    rateLimitPerMin: 6000,
    expiresInDays: 180,
    tags: ["cache", "fast"]
  },
  ci_ephemeral: {
    label: "Short-Lived CI / Staging",
    desc: "7-day temporary token isolated to DB 2 with stage: prefix",
    role: "readwrite",
    allowedDbs: [2],
    keyPrefix: "stage:",
    rateLimitPerMin: 600,
    expiresInDays: 7,
    tags: ["staging", "ci"]
  }
};

function sanitizeAllowedIps(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(/[\n,]+/);
  const out = [];
  for (const item of arr) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    if (clean.includes("/")) {
      const [ipPart, maskStr] = clean.split("/");
      const bits = Number(maskStr);
      if (net.isIP(ipPart) === 4 && Number.isInteger(bits) && bits >= 8 && bits <= 32) {
        out.push(ipPart + "/" + bits);
      } else {
        throw Object.assign(new Error("Invalid CIDR rule: " + clean + " (use IPv4 CIDR like 203.0.113.0/24)"), { statusCode: 400 });
      }
    } else if (net.isIP(clean)) {
      out.push(clean);
    } else {
      throw Object.assign(new Error("Invalid IP address in allowlist: " + clean), { statusCode: 400 });
    }
    if (out.length >= 20) break;
  }
  return Array.from(new Set(out));
}

function sanitizeTags(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(",");
  return Array.from(new Set(arr.map((t) => String(t || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 20)).filter(Boolean))).slice(0, 6);
}

const VALID_GEO_CONTINENTS = new Set(["AF", "AS", "EU", "NA", "SA", "OC"]);
function sanitizeAllowedContinents(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  return Array.from(new Set(arr.map((c) => String(c || "").trim().toUpperCase()).filter((c) => VALID_GEO_CONTINENTS.has(c))));
}
function sanitizeAllowedCountries(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  return Array.from(new Set(arr.map((c) => String(c || "").trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))).slice(0, 64);
}

function computeTokenSecurityScore(tokens) {
  if (!Array.isArray(tokens) || !tokens.length) {
    return { score: 100, grade: "A+", checks: [{ ok: true, label: "Zero exposed tokens", detail: "Create least-privilege jrt_ tokens when ready" }] };
  }
  let pts = 0;
  const maxPts = tokens.length * 4;
  let scopedDbCnt = 0, prefixCnt = 0, expCnt = 0, ipCnt = 0, expiredCnt = 0;
  const now = Date.now();

  for (const t of tokens) {
    const dbs = Array.isArray(t.allowedDbs) ? t.allowedDbs : [];
    if (dbs.length > 0 && dbs.length <= 2) { pts += 1; scopedDbCnt++; }
    if (t.keyPrefix && String(t.keyPrefix).trim()) { pts += 1; prefixCnt++; }
    if (t.expiresAt) {
      if (new Date(t.expiresAt).getTime() <= now) expiredCnt++;
      else { pts += 1; expCnt++; }
    }
    if ((Array.isArray(t.allowedIps) && t.allowedIps.length > 0) || t.role === "readonly") { pts += 1; ipCnt++; }
  }

  const rawScore = Math.round(40 + (pts / Math.max(1, maxPts)) * 60) - (expiredCnt * 5);
  const score = Math.max(25, Math.min(100, rawScore));
  const grade = score >= 90 ? "A+" : score >= 80 ? "A" : score >= 68 ? "B" : score >= 52 ? "C" : "D";
  return {
    score,
    grade,
    checks: [
      { ok: scopedDbCnt === tokens.length, label: "Least-Privilege DB Scope (<=2 DBs)", detail: scopedDbCnt + " / " + tokens.length + " tokens" },
      { ok: prefixCnt > 0, label: "Key-Prefix Namespace Isolation", detail: prefixCnt + " / " + tokens.length + " tokens" },
      { ok: expCnt > 0 && expiredCnt === 0, label: "Active Expiry / Rotation Policy", detail: expCnt + " expiring · " + expiredCnt + " expired" },
      { ok: ipCnt > 0, label: "IP Allowlist or Read-Only Hardening", detail: ipCnt + " / " + tokens.length + " hardened" }
    ]
  };
}

function parseRedRelayUriSafe(rawUri) {
  const s = String(rawUri || "").trim();
  const clean = s.startsWith("REDRELAY_URI=") ? s.slice("REDRELAY_URI=".length).trim() : s;
  let u;
  try { u = new URL(clean); }
  catch { throw Object.assign(new Error("Invalid REDRELAY_URI format (expected redrelay://token@host/db?node=...)"), { statusCode: 400 }); }
  if (u.protocol !== "redrelay:" && u.protocol !== "redrelays:") {
    throw Object.assign(new Error("Protocol must be redrelay:// or redrelays://"), { statusCode: 400 });
  }
  const token = decodeURIComponent(u.username || "");
  if (!token) throw Object.assign(new Error("Missing token before @ in REDRELAY_URI"), { statusCode: 400 });
  const dbPath = (u.pathname || "/0").replace(/^\/+/, "");
  const db = dbPath === "" ? 0 : Number(dbPath);
  if (!Number.isInteger(db) || db < 0 || db > 31) throw Object.assign(new Error("DB index in URI must be 0..31"), { statusCode: 400 });
  return {
    protocol: u.protocol,
    host: u.host,
    token,
    tokenHint: maskSecretHint(token),
    db,
    nodeId: u.searchParams.get("node") || "",
    app: u.searchParams.get("app") || "",
    consistency: u.searchParams.get("consistency") || "strong",
    mode: u.searchParams.get("mode") || "auto",
    maskedUri: maskConnectionUri(clean)
  };
}

function formatTokenDoc(t, baseUrl, activeConns) {
  const defaultDb = t.defaultDb != null ? t.defaultDb : ((t.allowedDbs && t.allowedDbs[0]) || 0);
  const now = Date.now();
  const expMs = t.expiresAt ? new Date(t.expiresAt).getTime() : null;
  const expired = Boolean(expMs && expMs <= now);
  const expiringSoon = Boolean(expMs && !expired && (expMs - now) <= 7 * 24 * 60 * 60 * 1000);
  const status = t.paused ? "paused" : expired ? "expired" : expiringSoon ? "expiring_soon" : "active";
  const activeWs = (activeConns || []).filter((c) => c.tokenName === t.name || c.tokenPrefix === t.tokenPrefix).length;

  return {
    id: String(t._id),
    name: t.name,
    tokenPrefix: t.tokenPrefix,
    uriHint: t.uriHint || maskConnectionUri(buildConnectionUri({ baseUrl, secret: t.tokenPrefix.replace(/•/g, ""), db: defaultDb, nodeId: t.nodeId, app: t.name })),
    defaultDb,
    allowedDbs: Array.isArray(t.allowedDbs) ? t.allowedDbs : [0],
    role: t.role || "readwrite",
    keyPrefix: t.keyPrefix || "",
    rateLimitPerMin: t.rateLimitPerMin || 3000,
    relayPolicy: ["auto", "official_only", "strict_two_hop"].includes(t.relayPolicy) ? t.relayPolicy : "auto",
    allowedContinents: Array.isArray(t.allowedContinents) ? t.allowedContinents : [],
    allowedCountries: Array.isArray(t.allowedCountries) ? t.allowedCountries : [],
    usageCount: t.usageCount || 0,
    paused: Boolean(t.paused),
    expiresAt: t.expiresAt || null,
    allowedIps: Array.isArray(t.allowedIps) ? t.allowedIps : [],
    description: t.description || "",
    tags: Array.isArray(t.tags) ? t.tags : [],
    rotatedCount: Number(t.rotatedCount || 0),
    lastRotatedAt: t.lastRotatedAt || null,
    lastIp: t.lastIp || "",
    lastUsedAt: t.lastUsedAt || null,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    status,
    activeWs
  };
}

function attachTokensRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp, isHashAlreadyTaken } = deps;

  app.get("/api/nodes/:nodeId/tokens/overview", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      const baseUrl = getBaseUrl(req);
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);

      const [tokDocs, auditLogs] = await Promise.all([
        ApiToken.find({ nodeId: n.nodeId, ownerId: req.user._id, revoked: false }).sort({ createdAt: -1 }).lean(),
        AuditLog.find({ ownerId: req.user._id, nodeId: n.nodeId, category: { $in: ["TOKEN", "DB", "PASSWORD"] } }).sort({ timestamp: -1 }).limit(25).lean().catch(() => [])
      ]);

      const activeConns = listClientConnections(n.nodeId, req.user._id);
      const tokens = tokDocs.map((t) => formatTokenDoc(t, baseUrl, activeConns));
      const hygiene = computeTokenSecurityScore(tokens);

      let redisSummary = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || null);
      if (online && req.query.live === "1") {
        try { redisSummary = await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "overview" }, 6000); } catch {}
      }
      const rawDbs = (redisSummary && Array.isArray(redisSummary.dbs))
        ? redisSummary.dbs
        : Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0 }));
      const dbMeta = n.dbMeta || {};
      const dbs = rawDbs.map((d) => {
        const m = dbMeta[String(d.db)] || null;
        const linkedTokens = tokens.filter((t) => t.allowedDbs.includes(d.db));
        return {
          db: d.db,
          keys: Number(d.keys || 0),
          expires: Number(d.expires || 0),
          name: m ? m.name : (d.db === 0 ? "Default Primary" : ("Database #" + d.db)),
          desc: m ? (m.desc || "") : "",
          color: m ? (m.color || "#38bdf8") : (d.db === 0 ? "#00e599" : "#38bdf8"),
          configured: Boolean(m) || Number(d.keys || 0) > 0 || linkedTokens.length > 0 || d.db === 0,
          tokenCount: linkedTokens.length,
          tokens: linkedTokens.map((t) => ({ id: t.id, name: t.name, role: t.role, status: t.status, keyPrefix: t.keyPrefix }))
        };
      });

      const totalHits = tokens.reduce((acc, t) => acc + Number(t.usageCount || 0), 0);
      res.json({
        ok: true,
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        online,
        httpBase: baseUrl,
        wsBase: baseUrl.replace(/^http/i, "ws"),
        masterPasswordHint: n.masterPasswordHint || "Not set",
        presets: TOKEN_PRESETS,
        hygiene,
        tokens,
        dbs,
        auditLogs,
        stats: {
          totalTokens: tokens.length,
          activeTokens: tokens.filter((t) => t.status === "active" || t.status === "expiring_soon").length,
          pausedTokens: tokens.filter((t) => t.status === "paused").length,
          expiringSoonTokens: tokens.filter((t) => t.status === "expiring_soon").length,
          expiredTokens: tokens.filter((t) => t.status === "expired").length,
          readOnlyTokens: tokens.filter((t) => t.role === "readonly").length,
          ipLockedTokens: tokens.filter((t) => t.allowedIps.length > 0).length,
          totalHits,
          activeWsClients: activeConns.length,
          configuredDbs: dbs.filter((d) => d.configured).length,
          totalKeys: dbs.reduce((acc, d) => acc + d.keys, 0)
        }
      });
    } catch (err) { safeError(res, err, "Failed to load Tokens & DBs overview"); }
  });

  app.post("/api/nodes/:nodeId/tokens/create-advanced", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const name = String(b.name || "").trim().replace(/[^a-zA-Z0-9 _-]/g, "").slice(0, 36);
      if (!name) return res.status(400).json({ ok: false, error: "Token name is required" });

      const dbsRaw = Array.isArray(b.allowedDbs) ? b.allowedDbs : String(b.dbs || "0").split(",");
      const allowedDbs = Array.from(new Set(dbsRaw.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 31))).sort((a, z) => a - z);
      const finalDbs = allowedDbs.length ? allowedDbs : [0];
      const defaultDb = finalDbs.includes(Number(b.defaultDb)) ? Number(b.defaultDb) : finalDbs[0];
      const role = b.role === "readonly" ? "readonly" : "readwrite";
      const keyPrefix = String(b.keyPrefix || "").trim().slice(0, 40);
      const relayPolicy = ["auto", "official_only", "strict_two_hop"].includes(b.relayPolicy) ? b.relayPolicy : "auto";
      const allowedContinents = sanitizeAllowedContinents(b.allowedContinents);
      const allowedCountries = sanitizeAllowedCountries(b.allowedCountries);
      const rateLimitPerMin = Math.max(10, Math.min(60000, Math.round(Number(b.rateLimitPerMin || 3000))));
      const expiresInDays = Math.max(0, Math.min(3650, Number(b.expiresInDays || 0)));
      const expiresAt = expiresInDays > 0 ? new Date(Date.now() + expiresInDays * 86400000) : null;
      const allowedIps = sanitizeAllowedIps(b.allowedIps);
      const description = String(b.description || "").trim().slice(0, 140);
      const tags = sanitizeTags(b.tags);

      const customToken = String(b.customToken || "").trim();
      const rawToken = customToken || ("jrt_" + randomHex(20));
      if (customToken && !hasSufficientEntropy(customToken, 20, 8)) {
        return res.status(400).json({ ok: false, error: "Custom token must be >= 20 high-entropy chars (or leave blank to auto-generate)." });
      }
      const hash = hmacTokenHash(rawToken);
      if (typeof isHashAlreadyTaken === "function" && await isHashAlreadyTaken(hash, null)) {
        return res.status(400).json({ ok: false, error: "Secret rejected by security policy. Leave blank to auto-generate a fresh random token." });
      }

      const baseUrl = getBaseUrl(req);
      const connectionUri = buildConnectionUri({ baseUrl, secret: rawToken, db: defaultDb, nodeId: req.nodeDoc.nodeId, app: name });
      const uriHint = maskConnectionUri(connectionUri);

      const created = await ApiToken.create({
        tokenHash: hash,
        tokenPrefix: maskSecretHint(rawToken),
        uriHint,
        defaultDb,
        ownerId: req.user._id,
        nodeId: req.nodeDoc.nodeId,
        name,
        allowedDbs: finalDbs,
        role,
        keyPrefix,
        relayPolicy,
        allowedContinents,
        allowedCountries,
        rateLimitPerMin,
        expiresAt,
        allowedIps,
        description,
        tags,
        paused: false
      });

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_created_advanced",
        level: "info", actor: req.user.username, ip: extractClientIp(req), correlationId: req.correlationId,
        message: "Created scoped token '" + name + "' (" + role + ", DBs [" + finalDbs.join(",") + "]" + (keyPrefix ? ", prefix " + keyPrefix : "") + (allowedIps.length ? ", " + allowedIps.length + " IP rule(s)" : "") + ")"
      });

      res.json({
        ok: true,
        rawToken,
        connectionUri,
        envLine: "REDRELAY_URI=" + connectionUri,
        token: formatTokenDoc(created.toObject(), baseUrl, [])
      });
    } catch (err) { safeError(res, err, "Failed to create scoped token"); }
  });

  app.patch("/api/nodes/:nodeId/tokens/:tokenId", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const tid = String(req.params.tokenId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(tid)) return res.status(400).json({ ok: false, error: "Invalid token ID" });
      const tok = await ApiToken.findOne({ _id: tid, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id, revoked: false });
      if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });

      const b = req.body || {};
      if (typeof b.name === "string" && b.name.trim()) tok.name = b.name.trim().replace(/[^a-zA-Z0-9 _-]/g, "").slice(0, 36);
      if (b.allowedDbs !== undefined) {
        const dbsRaw = Array.isArray(b.allowedDbs) ? b.allowedDbs : String(b.allowedDbs).split(",");
        const nextDbs = Array.from(new Set(dbsRaw.map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 31))).sort((a, z) => a - z);
        if (nextDbs.length) {
          tok.allowedDbs = nextDbs;
          if (!nextDbs.includes(tok.defaultDb)) tok.defaultDb = nextDbs[0];
        }
      }
      if (b.defaultDb !== undefined && tok.allowedDbs.includes(Number(b.defaultDb))) tok.defaultDb = Number(b.defaultDb);
      if (b.role === "readonly" || b.role === "readwrite") tok.role = b.role;
      if (typeof b.keyPrefix === "string") tok.keyPrefix = b.keyPrefix.trim().slice(0, 40);
      if (["auto", "official_only", "strict_two_hop"].includes(b.relayPolicy)) tok.relayPolicy = b.relayPolicy;
      if (b.allowedContinents !== undefined) tok.allowedContinents = sanitizeAllowedContinents(b.allowedContinents);
      if (b.allowedCountries !== undefined) tok.allowedCountries = sanitizeAllowedCountries(b.allowedCountries);
      if (b.rateLimitPerMin !== undefined) tok.rateLimitPerMin = Math.max(10, Math.min(60000, Math.round(Number(b.rateLimitPerMin || 3000))));
      if (b.allowedIps !== undefined) tok.allowedIps = sanitizeAllowedIps(b.allowedIps);
      if (typeof b.description === "string") tok.description = b.description.trim().slice(0, 140);
      if (b.tags !== undefined) tok.tags = sanitizeTags(b.tags);
      if (b.expiresInDays !== undefined) {
        const d = Number(b.expiresInDays);
        tok.expiresAt = d > 0 ? new Date(Date.now() + Math.min(3650, d) * 86400000) : null;
      }

      await tok.save();
      invalidateAuthCache(tok.tokenHash);
      const closedSockets = revokeTokenSessions(tok.tokenHash, "Token policy updated", 4408);

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "token_policy_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated policy for token '" + tok.name + "' (role=" + tok.role + ", DBs=[" + tok.allowedDbs.join(",") + "], rate=" + tok.rateLimitPerMin + "/m)"
      });
      res.json({ ok: true, token: formatTokenDoc(tok.toObject(), getBaseUrl(req), []), closedSockets });
    } catch (err) { safeError(res, err, "Failed to update token policy"); }
  });

  app.post("/api/nodes/:nodeId/tokens/:tokenId/pause", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const tid = String(req.params.tokenId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(tid)) return res.status(400).json({ ok: false, error: "Invalid token ID" });
      const tok = await ApiToken.findOne({ _id: tid, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id, revoked: false });
      if (!tok) return res.status(404).json({ ok: false, error: "Token not found" });

      tok.paused = typeof (req.body && req.body.paused) === "boolean" ? req.body.paused : !tok.paused;
      await tok.save();
      invalidateAuthCache(tok.tokenHash);
      const closedSockets = tok.paused ? revokeTokenSessions(tok.tokenHash, "Token frozen by owner") : 0;

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: tok.paused ? "token_frozen" : "token_unfrozen",
        level: tok.paused ? "warn" : "info", actor: req.user.username, ip: extractClientIp(req),
        message: (tok.paused ? "Frozen" : "Resumed") + " API token '" + tok.name + "'"
      });
      res.json({ ok: true, paused: tok.paused, closedSockets, token: formatTokenDoc(tok.toObject(), getBaseUrl(req), []) });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/nodes/:nodeId/tokens/bulk-revoke", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const filter = { nodeId: req.nodeDoc.nodeId, ownerId: req.user._id, revoked: false };
      if (!b.revokeAll) {
        const ids = Array.isArray(b.tokenIds) ? b.tokenIds.filter((id) => mongoose.Types.ObjectId.isValid(String(id))) : [];
        if (!ids.length) return res.status(400).json({ ok: false, error: "Select at least 1 token to revoke" });
        filter._id = { $in: ids };
      }

      const targets = await ApiToken.find(filter).select("_id tokenHash name").lean();
      if (!targets.length) return res.json({ ok: true, revokedCount: 0, closedSockets: 0 });

      await ApiToken.deleteMany({ _id: { $in: targets.map((x) => x._id) } });
      let closedSockets = 0;
      for (const t of targets) {
        closedSockets += revokeTokenSessions(t.tokenHash, "Emergency bulk revoke");
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "TOKEN", action: "tokens_bulk_revoked",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Revoked " + targets.length + " token(s) on " + req.nodeDoc.nodeName + " (closed " + closedSockets + " sockets)"
      });
      res.json({ ok: true, revokedCount: targets.length, closedSockets });
    } catch (err) { safeError(res, err, "Bulk revoke failed"); }
  });

  app.post("/api/nodes/:nodeId/tokens/verify-uri", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const parsed = parseRedRelayUriSafe(req.body && req.body.uri);
      const candidates = getCandidateTokenHashes(parsed.token);
      const tokDoc = await ApiToken.findOne({ tokenHash: { $in: candidates }, ownerId: req.user._id, revoked: false }).lean();

      const checks = [];
      checks.push({ ok: parsed.protocol === "redrelay:" || parsed.protocol === "redrelays:", label: "TLS URI Scheme", detail: parsed.protocol + "//" + parsed.host });
      if (!tokDoc) {
        checks.push({ ok: false, label: "Token Registry Match", detail: "Token not found or revoked in your account" });
        return res.json({ ok: true, valid: false, parsed: { ...parsed, token: undefined }, checks });
      }

      const nodeMatch = tokDoc.nodeId === req.nodeDoc.nodeId || (Array.isArray(tokDoc.migratedFromNodeIds) && tokDoc.migratedFromNodeIds.includes(req.nodeDoc.nodeId));
      const dbOk = Array.isArray(tokDoc.allowedDbs) && tokDoc.allowedDbs.includes(parsed.db);
      const notPaused = !tokDoc.paused;
      const notExpired = !tokDoc.expiresAt || new Date(tokDoc.expiresAt).getTime() > Date.now();
      const clientIp = extractClientIp(req);
      const ipOk = isIpAllowedForToken(clientIp, tokDoc.allowedIps);

      checks.push({ ok: true, label: "Token Matched", detail: tokDoc.name + " (" + tokDoc.role + ")" });
      checks.push({ ok: nodeMatch, label: "Target Node Scope", detail: nodeMatch ? ("Matches " + req.nodeDoc.nodeName) : ("Token belongs to " + tokDoc.nodeId) });
      checks.push({ ok: dbOk, label: "DB " + parsed.db + " Authorization", detail: dbOk ? ("Allowed in [" + tokDoc.allowedDbs.join(",") + "]") : ("Blocked — allowed [" + tokDoc.allowedDbs.join(",") + "]") });
      checks.push({ ok: notPaused && notExpired, label: "Active Lifecycle", detail: !notPaused ? "FROZEN / PAUSED" : (!notExpired ? "EXPIRED" : "Active") });
      checks.push({ ok: ipOk, label: "IP Allowlist Check (" + clientIp + ")", detail: ipOk ? (tokDoc.allowedIps && tokDoc.allowedIps.length ? "Matched allowlist" : "Open (no IP lock)") : "Current IP blocked by allowlist" });

      let pingMs = null;
      if (req.body && req.body.livePing && nodeMatch && dbOk && notPaused && notExpired) {
        try {
          const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db: parsed.db, cmd: ["PING"], role: tokDoc.role, sourceTag: "URI_TEST" }, 5000);
          pingMs = out.ms;
          checks.push({ ok: true, label: "Live Edge Redis PING", detail: String(out.result || "PONG") + " in " + out.ms + "ms" });
        } catch (pe) {
          checks.push({ ok: false, label: "Live Edge Redis PING", detail: pe.message || "Node offline" });
        }
      }

      const valid = checks.every((c) => c.ok);
      res.json({ ok: true, valid, parsed: { ...parsed, token: undefined }, tokenName: tokDoc.name, pingMs, checks });
    } catch (err) { safeError(res, err, "URI verification failed"); }
  });

  app.post("/api/nodes/:nodeId/tokens/test-prefix", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const tid = String(b.tokenId || "").trim();
      const rawCmd = String(b.command || "").trim();
      if (!rawCmd) return res.status(400).json({ ok: false, error: "Enter a Redis command to test (e.g. SET ecom:cart:1 ok)" });
      const tokens = [];
      const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
      let m;
      while ((m = re.exec(rawCmd)) !== null) tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
      if (!tokens.length) return res.status(400).json({ ok: false, error: "Empty command" });

      let principal = { isAdmin: false, role: "readwrite", keyPrefix: String(b.keyPrefix || "").trim() };
      let tokName = "Custom Rule";
      if (tid && mongoose.Types.ObjectId.isValid(tid)) {
        const doc = await ApiToken.findOne({ _id: tid, nodeId: req.nodeDoc.nodeId, ownerId: req.user._id, revoked: false }).lean();
        if (!doc) return res.status(404).json({ ok: false, error: "Token not found" });
        principal = { isAdmin: false, role: doc.role, keyPrefix: doc.keyPrefix || "" };
        tokName = doc.name;
      }

      const cmdUpper = tokens[0].toUpperCase();
      const writeSet = new Set(["SET", "SETEX", "SETNX", "MSET", "HSET", "HMSET", "INCR", "INCRBY", "DECR", "EXPIRE", "PERSIST", "LPUSH", "RPUSH", "SADD", "ZADD", "DEL", "UNLINK", "HDEL", "SREM", "ZREM", "RENAME"]);
      const roleBlocked = principal.role === "readonly" && writeSet.has(cmdUpper);
      const prefixAllowed = checkKeyPrefixScope(principal, tokens);
      const allowed = !roleBlocked && prefixAllowed;
      const reason = roleBlocked
        ? ("Blocked by READONLY role — mutation command " + cmdUpper + " is rejected.")
        : (!prefixAllowed
          ? ("Blocked by keyPrefix policy ('" + principal.keyPrefix + "') — key must stay inside this prefix namespace.")
          : ("Allowed under token '" + tokName + "' (" + principal.role + (principal.keyPrefix ? (", prefix=" + principal.keyPrefix) : ", unrestricted keys") + ")."));

      res.json({ ok: true, allowed, roleBlocked, prefixAllowed, tokenName: tokName, command: rawCmd, reason });
    } catch (err) { safeError(res, err, "Policy simulation failed"); }
  });

  app.post("/api/nodes/:nodeId/dbs/:db/reset-meta", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Number(req.params.db);
      if (!Number.isInteger(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
      const nextMeta = Object.assign({}, req.nodeDoc.dbMeta || {});
      delete nextMeta[String(db)];
      await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { dbMeta: nextMeta } });
      syncDatabaseRecord({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, dbIndex: db, name: db === 0 ? "Default Primary" : ("Database #" + db), desc: "", color: "#38bdf8" });
      res.json({ ok: true, db, dbMeta: nextMeta });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  TOKEN_PRESETS,
  sanitizeAllowedIps,
  sanitizeTags,
  computeTokenSecurityScore,
  parseRedRelayUriSafe,
  attachTokensRoutes
};


