"use strict";

const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");
const { isPrivateOrReservedIp, randomHex } = require("./utils/crypto");
const { DirectPeerEndpoint, DirectPeerSession } = require("./models");
const runtimeConfig = require("./runtime-config");

const DEFAULT_ISSUER = "redrelay-hub";
const DEFAULT_AUDIENCE = "redrelay-peer";
const DEFAULT_GRANT_TTL_SEC = 30;
const MAX_GRANT_TTL_SEC = 30;
const DIRECT_PEER_PATH = "/redrelay-peer";
const DIRECT_PEER_PORT = 443;
const DNS_TXT_PREFIX = "_redrelay-direct.";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function base64UrlEncodeJson(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function normalizePemEnv(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.includes("-----BEGIN")) return s.replace(/\\n/g, "\n");
  try {
    const decoded = Buffer.from(s, "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) return decoded;
  } catch {}
  return s.replace(/\\n/g, "\n");
}

function isTruthyEnv(val) {
  const s = String(val === undefined || val === null ? "" : val).trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

function parseEd25519PrivateKey(rawPem) {
  const pem = normalizePemEnv(rawPem);
  if (!pem) return null;
  try {
    const keyObj = crypto.createPrivateKey({ key: pem, format: "pem" });
    if (keyObj.asymmetricKeyType !== "ed25519") return null;
    return keyObj;
  } catch {
    return null;
  }
}

function parseEd25519PublicKey(rawPem, privateKeyObj) {
  const pem = normalizePemEnv(rawPem);
  if (pem) {
    try {
      const keyObj = crypto.createPublicKey({ key: pem, format: "pem" });
      if (keyObj.asymmetricKeyType !== "ed25519") return null;
      return keyObj;
    } catch {
      return null;
    }
  }
  if (privateKeyObj) {
    try {
      const derived = crypto.createPublicKey(privateKeyObj);
      if (derived.asymmetricKeyType === "ed25519") return derived;
    } catch {}
  }
  return null;
}

function publicKeyToJwk(publicKeyObj, kid) {
  if (!publicKeyObj || publicKeyObj.asymmetricKeyType !== "ed25519") return null;
  const jwk = publicKeyObj.export({ format: "jwk" });
  return {
    kty: "OKP",
    crv: "Ed25519",
    alg: "EdDSA",
    use: "sig",
    kid: String(kid || "rr-ed25519-1"),
    x: jwk.x
  };
}

function loadDirectPeerKeysFromEnv(envObj) {
  const env = envObj || process.env;
  const kid = String(env.DIRECT_PEER_KEY_ID || "rr-ed25519-1").trim().replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64) || "rr-ed25519-1";
  const issuer = String(env.DIRECT_PEER_ISSUER || DEFAULT_ISSUER).trim() || DEFAULT_ISSUER;
  const audience = String(env.DIRECT_PEER_AUDIENCE || DEFAULT_AUDIENCE).trim() || DEFAULT_AUDIENCE;
  const rawPriv = env.DIRECT_PEER_PRIVATE_KEY || env.DIRECT_PEER_ED25519_PRIVATE_KEY || "";
  const rawPub = env.DIRECT_PEER_PUBLIC_KEY || env.DIRECT_PEER_ED25519_PUBLIC_KEY || "";

  const privateKey = parseEd25519PrivateKey(rawPriv);
  if (!privateKey) {
    return {
      enabled: false,
      reason: rawPriv ? "Invalid DIRECT_PEER_PRIVATE_KEY (must be Ed25519 PEM)" : "DIRECT_PEER_PRIVATE_KEY not configured",
      kid,
      issuer,
      audience,
      privateKey: null,
      publicKey: null,
      publicKeyPem: "",
      publicKeyJwk: null
    };
  }
  const publicKey = parseEd25519PublicKey(rawPub, privateKey);
  if (!publicKey) {
    return {
      enabled: false,
      reason: "Invalid DIRECT_PEER_PUBLIC_KEY (must be Ed25519 PEM matching private key)",
      kid,
      issuer,
      audience,
      privateKey: null,
      publicKey: null,
      publicKeyPem: "",
      publicKeyJwk: null
    };
  }

  // Verify the provided public key matches the private key!
  if (rawPub) {
    try {
      const probe = Buffer.from("redrelay-direct-key-check");
      const sig = crypto.sign(null, probe, privateKey);
      if (!crypto.verify(null, probe, publicKey, sig)) {
        return {
          enabled: false,
          reason: "DIRECT_PEER_PUBLIC_KEY does not match DIRECT_PEER_PRIVATE_KEY",
          kid,
          issuer,
          audience,
          privateKey: null,
          publicKey: null,
          publicKeyPem: "",
          publicKeyJwk: null
        };
      }
    } catch {
      return {
        enabled: false,
        reason: "Ed25519 keypair self-check failed",
        kid,
        issuer,
        audience,
        privateKey: null,
        publicKey: null,
        publicKeyPem: "",
        publicKeyJwk: null
      };
    }
  }

  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const publicKeyJwk = publicKeyToJwk(publicKey, kid);
  return {
    enabled: true,
    reason: "",
    kid,
    issuer,
    audience,
    privateKey,
    publicKey,
    publicKeyPem,
    publicKeyJwk
  };
}

function isDbConnectedForModel(Model) {
  return Boolean(Model && Model.db && Model.db.readyState === 1);
}

function isBlockedHostname(host) {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (net.isIP(h)) return true;
  if (!h.includes(".") || h.length > 253) return true;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h)) return true;
  return false;
}

async function validateAcceptUrl(rawUrl, opts) {
  const o = opts || {};
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) throw Object.assign(new Error("directAcceptUrl is required"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  let u;
  try { u = new URL(trimmed); } catch {
    throw Object.assign(new Error("Invalid directAcceptUrl"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  if (u.protocol !== "wss:") {
    throw Object.assign(new Error("directAcceptUrl must use wss://"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("directAcceptUrl must not contain embedded credentials"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  if (u.port && u.port !== String(DIRECT_PEER_PORT)) {
    throw Object.assign(new Error("directAcceptUrl must use port 443"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  if (u.pathname !== DIRECT_PEER_PATH) {
    throw Object.assign(new Error("directAcceptUrl path must be exactly " + DIRECT_PEER_PATH), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  if (u.search || u.hash) {
    throw Object.assign(new Error("directAcceptUrl must not contain query parameters or fragments"), { statusCode: 400, code: "DIRECT_INVALID_URL" });
  }
  const hostname = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!o.allowNonPublicForTest) {
    if (isBlockedHostname(hostname)) {
      throw Object.assign(new Error("directAcceptUrl hostname must be a public DNS hostname"), { statusCode: 400, code: "DIRECT_SSRF_BLOCKED" });
    }
    const lookupFn = o.lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
    let records;
    try { records = await lookupFn(hostname); } catch {
      throw Object.assign(new Error("directAcceptUrl hostname could not be resolved"), { statusCode: 400, code: "DIRECT_DNS_FAIL" });
    }
    if (!Array.isArray(records) || !records.length) {
      throw Object.assign(new Error("directAcceptUrl hostname resolved to no addresses"), { statusCode: 400, code: "DIRECT_DNS_FAIL" });
    }
    for (const rec of records) {
      if (!rec || isPrivateOrReservedIp(rec.address)) {
        throw Object.assign(new Error("directAcceptUrl resolves to a blocked private/reserved IP"), { statusCode: 400, code: "DIRECT_SSRF_BLOCKED" });
      }
    }
  }
  const canonicalUrl = "wss://" + hostname + DIRECT_PEER_PATH;
  return { hostname, acceptUrl: canonicalUrl, port: DIRECT_PEER_PORT, path: DIRECT_PEER_PATH };
}

async function verifyDnsTxtOwnership(hostname, expectedToken, opts) {
  const o = opts || {};
  const resolveTxtFn = o.resolveTxtFn || ((name) => dns.resolveTxt(name));
  const recordName = DNS_TXT_PREFIX + hostname;
  try {
    const records = await resolveTxtFn(recordName);
    const flat = (records || []).map((chunks) => Array.isArray(chunks) ? chunks.join("") : String(chunks || ""));
    const matched = flat.some((val) => val.trim() === String(expectedToken || "").trim());
    return { verified: matched, recordName, error: matched ? "" : ("TXT record " + recordName + " did not match verification token") };
  } catch (err) {
    return { verified: false, recordName, error: (err && err.message) || "DNS TXT lookup failed" };
  }
}

function normalizeAllowedDbs(allowedDbs, fallbackDb) {
  if (Array.isArray(allowedDbs) && allowedDbs.length) {
    const out = [];
    for (const d of allowedDbs) {
      const n = Number(d);
      if (Number.isInteger(n) && n >= 0 && n <= 31 && !out.includes(n)) out.push(n);
    }
    if (out.length) return out.sort((a, b) => a - b);
  }
  if (allowedDbs === null) {
    const all = [];
    for (let i = 0; i < 32; i++) all.push(i);
    return all;
  }
  const fb = Number(fallbackDb);
  return [Number.isInteger(fb) && fb >= 0 && fb <= 31 ? fb : 0];
}

function createDirectPeerService(options) {
  const o = options || {};
  const env = o.env || process.env;
  let keyState = loadDirectPeerKeysFromEnv(env);
  const requireDnsTxt = o.requireDnsTxt !== undefined ? Boolean(o.requireDnsTxt) : isTruthyEnv(env.DIRECT_PEER_REQUIRE_DNS_TXT);
  const persistToDb = o.persistToDb !== false;
  const allowNonPublicForTest = Boolean(o.allowNonPublicForTest);
  const lookupFn = o.lookupFn || null;
  const resolveTxtFn = o.resolveTxtFn || null;
  const onHotCacheInvalidateDb = typeof o.onHotCacheInvalidateDb === "function" ? o.onHotCacheInvalidateDb : null;

  const endpointsById = new Map();
  const endpointsByOwnerHost = new Map();
  const sessionsById = new Map();
  const activeSessionsByNodeDb = new Map(); // "nodeId:db" -> Set<peerSessionId>
  const directStatsByNode = new Map(); // nodeId -> latest stats snapshot
  const reportedSessionsByNode = new Map(); // nodeId -> { ownerId, sessions: [...], updatedAt }
  const expectedDnsTokens = new Map(); // "ownerId:hostname" -> token

  function reloadKeysFromEnv(nextEnv) {
    keyState = loadDirectPeerKeysFromEnv(nextEnv || process.env);
    return getPublicKeyInfo();
  }

  function isEnabled() {
    if (runtimeConfig.get("directPeerEnabled") === false) return false;
    return Boolean(keyState && keyState.enabled && keyState.privateKey && keyState.publicKey);
  }

  function getDisabledReason() {
    return keyState ? keyState.reason : "Direct Mode disabled";
  }

  function isDnsTxtRequired() {
    return Boolean(requireDnsTxt);
  }

  function getPublicKeyInfo() {
    if (!isEnabled()) {
      return { enabled: false, reason: getDisabledReason(), kid: keyState.kid, issuer: keyState.issuer, audience: keyState.audience, publicKeyPem: null, publicKeyJwk: null };
    }
    return {
      enabled: true,
      kid: keyState.kid,
      issuer: keyState.issuer,
      audience: keyState.audience,
      publicKeyPem: keyState.publicKeyPem,
      publicKeyJwk: keyState.publicKeyJwk
    };
  }

  function getJwks() {
    if (!isEnabled() || !keyState.publicKeyJwk) return { keys: [] };
    return { keys: [keyState.publicKeyJwk] };
  }

  function _dbKey(nodeId, db) {
    return String(nodeId) + ":" + String(db);
  }

  function _addActiveDbMapping(session) {
    if (!session) return;
    const nodeIds = new Set([session.activeNodeId, session.logicalNodeId].filter(Boolean));
    for (const nid of nodeIds) {
      for (const db of session.allowedDbs) {
        const k = _dbKey(nid, db);
        let set = activeSessionsByNodeDb.get(k);
        const wasEmpty = !set || set.size === 0;
        if (!set) { set = new Set(); activeSessionsByNodeDb.set(k, set); }
        set.add(session.peerSessionId);
        if (wasEmpty && onHotCacheInvalidateDb) {
          try { onHotCacheInvalidateDb(nid, db, "direct_peer_activated"); } catch {}
        }
      }
    }
  }

  function _removeActiveDbMapping(session) {
    if (!session) return;
    const nodeIds = new Set([session.activeNodeId, session.logicalNodeId].filter(Boolean));
    for (const nid of nodeIds) {
      for (const db of session.allowedDbs) {
        const k = _dbKey(nid, db);
        const set = activeSessionsByNodeDb.get(k);
        if (!set) continue;
        set.delete(session.peerSessionId);
        if (!set.size) {
          activeSessionsByNodeDb.delete(k);
          if (onHotCacheInvalidateDb) {
            try { onHotCacheInvalidateDb(nid, db, "direct_peer_deactivated"); } catch {}
          }
        }
      }
    }
  }

  function isDbDirectActive(nodeId, db) {
    if (!nodeId) return false;
    const set = activeSessionsByNodeDb.get(_dbKey(nodeId, Number(db || 0)));
    return Boolean(set && set.size > 0);
  }

  function getActiveDirectDbs(nodeId) {
    const prefix = String(nodeId) + ":";
    const out = [];
    for (const [k, set] of activeSessionsByNodeDb.entries()) {
      if (k.startsWith(prefix) && set && set.size > 0) {
        const db = Number(k.slice(prefix.length));
        if (Number.isInteger(db)) out.push(db);
      }
    }
    return out.sort((a, b) => a - b);
  }

  function mintPeerGrantJwt(claimsInput, ttlSec) {
    if (!isEnabled()) {
      throw Object.assign(new Error("Direct Mode is disabled: " + getDisabledReason()), { statusCode: 503, code: "DIRECT_MODE_DISABLED" });
    }
    const c = claimsInput || {};
    const nowSec = Math.floor((o.nowFn ? o.nowFn() : Date.now()) / 1000);
    const boundedTtl = Math.max(5, Math.min(MAX_GRANT_TTL_SEC, Math.floor(Number(ttlSec || DEFAULT_GRANT_TTL_SEC))));
    const jti = String(c.jti || ("jti_" + randomHex(16)));
    const payload = {
      iss: keyState.issuer,
      aud: keyState.audience,
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + boundedTtl,
      jti,
      peerSessionId: String(c.peerSessionId),
      ownerId: String(c.ownerId),
      tokenId: String(c.tokenId || ""),
      logicalNodeId: String(c.logicalNodeId),
      activeNodeId: String(c.activeNodeId),
      allowedDbs: normalizeAllowedDbs(c.allowedDbs, 0),
      role: c.role === "readonly" ? "readonly" : "readwrite",
      keyPrefix: String(c.keyPrefix || ""),
      rateLimitPerMin: Math.max(60, Number(c.rateLimitPerMin || 3000)),
      fencingEpoch: Math.max(1, Number(c.fencingEpoch || 1)),
      endpointId: String(c.endpointId)
    };
    const header = { alg: "EdDSA", typ: "JWT", kid: keyState.kid };
    const headerB64 = base64UrlEncodeJson(header);
    const payloadB64 = base64UrlEncodeJson(payload);
    const signingInput = headerB64 + "." + payloadB64;
    const sig = crypto.sign(null, Buffer.from(signingInput, "utf8"), keyState.privateKey);
    return {
      token: signingInput + "." + sig.toString("base64url"),
      header,
      claims: payload,
      expiresAt: new Date(payload.exp * 1000).toISOString()
    };
  }

  async function registerEndpoint({ ownerId, tokenId, directAcceptUrl }) {
    if (!isEnabled()) {
      throw Object.assign(new Error("Direct Mode is disabled: " + getDisabledReason()), { statusCode: 503, code: "DIRECT_MODE_DISABLED" });
    }
    const parsed = await validateAcceptUrl(directAcceptUrl, { allowNonPublicForTest, lookupFn });
    const ownerStr = String(ownerId);
    const ownerHostKey = ownerStr + ":" + parsed.hostname;
    let dnsTxtToken = expectedDnsTokens.get(ownerHostKey) || ("redrelay-verify=" + crypto.createHash("sha256").update(ownerStr + ":" + parsed.hostname).digest("hex").slice(0, 32));
    expectedDnsTokens.set(ownerHostKey, dnsTxtToken);

    let existing = endpointsByOwnerHost.get(ownerHostKey) || null;
    if (!existing && persistToDb && isDbConnectedForModel(DirectPeerEndpoint)) {
      try {
        existing = await DirectPeerEndpoint.findOne({ ownerId, hostname: parsed.hostname }).lean();
      } catch {}
    }

    const endpointId = existing ? existing.endpointId : ("ep_" + randomHex(8));
    if (existing && existing.dnsTxtToken) dnsTxtToken = existing.dnsTxtToken;

    let dnsTxtVerified = false;
    let lastError = "";
    let status = "verified";

    const effectiveRequireDnsTxt = o.requireDnsTxt !== undefined
      ? Boolean(o.requireDnsTxt)
      : Boolean(requireDnsTxt || runtimeConfig.get("directPeerRequireDnsTxt"));
    if (effectiveRequireDnsTxt) {
      const check = await verifyDnsTxtOwnership(parsed.hostname, dnsTxtToken, { resolveTxtFn });
      dnsTxtVerified = check.verified;
      lastError = check.error;
      status = dnsTxtVerified ? "verified" : "pending";
      if (!dnsTxtVerified) {
        const err = Object.assign(new Error("DNS TXT verification required: add TXT " + check.recordName + " = " + dnsTxtToken), {
          statusCode: 403,
          code: "DIRECT_DNS_TXT_REQUIRED",
          dnsTxtRecord: check.recordName,
          dnsTxtToken
        });
        const pendingDoc = {
          endpointId, ownerId: ownerStr, tokenId: String(tokenId || ""),
          hostname: parsed.hostname, acceptUrl: parsed.acceptUrl,
          port: parsed.port, path: parsed.path,
          dnsTxtRequired: true, dnsTxtVerified: false, dnsTxtToken,
          dnsTxtVerifiedAt: null, status: "pending",
          lastRegisteredAt: new Date(), lastError,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        };
        endpointsById.set(endpointId, pendingDoc);
        endpointsByOwnerHost.set(ownerHostKey, pendingDoc);
        if (persistToDb && isDbConnectedForModel(DirectPeerEndpoint)) {
          DirectPeerEndpoint.updateOne({ endpointId }, { $set: pendingDoc }, { upsert: true }).catch(() => {});
        }
        throw err;
      }
    }

    const doc = {
      endpointId,
      ownerId: ownerStr,
      tokenId: String(tokenId || ""),
      hostname: parsed.hostname,
      acceptUrl: parsed.acceptUrl,
      port: parsed.port,
      path: parsed.path,
      dnsTxtRequired: requireDnsTxt,
      dnsTxtVerified,
      dnsTxtToken,
      dnsTxtVerifiedAt: dnsTxtVerified ? new Date() : null,
      status,
      lastRegisteredAt: new Date(),
      lastError,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    };
    endpointsById.set(endpointId, doc);
    endpointsByOwnerHost.set(ownerHostKey, doc);

    if (persistToDb && isDbConnectedForModel(DirectPeerEndpoint)) {
      await DirectPeerEndpoint.updateOne({ endpointId }, { $set: doc }, { upsert: true }).catch(() => {});
    }
    return doc;
  }

  async function createPeerSession({ endpoint, principal, logicalNodeId, activeNodeId, fencingEpoch, defaultDb }) {
    const peerSessionId = "dps_" + randomHex(10);
    const allowedDbs = normalizeAllowedDbs(principal && principal.allowedDbs, defaultDb);
    const role = (principal && principal.role === "readonly") ? "readonly" : "readwrite";
    const keyPrefix = (principal && !principal.isAdmin && principal.keyPrefix) ? String(principal.keyPrefix) : "";
    const rateLimitPerMin = Math.max(60, Number((principal && principal.rateLimitPerMin) || 3000));
    const epoch = Math.max(1, Number(fencingEpoch || 1));

    const grant = mintPeerGrantJwt({
      peerSessionId,
      ownerId: principal.ownerId,
      tokenId: principal.tokenId || (principal.isAdmin ? "master_admin" : ""),
      logicalNodeId,
      activeNodeId,
      allowedDbs,
      role,
      keyPrefix,
      rateLimitPerMin,
      fencingEpoch: epoch,
      endpointId: endpoint.endpointId
    });

    const session = {
      peerSessionId,
      jti: grant.claims.jti,
      ownerId: String(principal.ownerId),
      tokenId: String(principal.tokenId || (principal.isAdmin ? "master_admin" : "")),
      tokenHash: String((principal && principal.cacheKey) || ""),
      logicalNodeId: String(logicalNodeId),
      activeNodeId: String(activeNodeId),
      endpointId: endpoint.endpointId,
      acceptUrl: endpoint.acceptUrl,
      allowedDbs,
      role,
      keyPrefix,
      rateLimitPerMin,
      fencingEpoch: epoch,
      status: "issued",
      issuedAt: new Date(),
      connectedAt: null,
      closedAt: null,
      revokedAt: null,
      revokeReason: "",
      expiresAt: new Date(Date.now() + SESSION_TTL_MS)
    };

    sessionsById.set(peerSessionId, session);
    // Reserve DB hot-cache bypass BEFORE sending direct_peer_connect so no stale
    // cache entry survives the transition to Direct Mode!
    _addActiveDbMapping(session);

    if (persistToDb && isDbConnectedForModel(DirectPeerSession)) {
      const dbDoc = { ...session };
      delete dbDoc.tokenHash;
      await DirectPeerSession.create(dbDoc).catch(() => {});
    }

    const connectFrame = {
      type: "direct_peer_connect",
      peerSessionId,
      endpointId: endpoint.endpointId,
      acceptUrl: endpoint.acceptUrl,
      jwt: grant.token,
      kid: keyState.kid,
      expiresAt: grant.expiresAt,
      grant: {
        peerSessionId,
        ownerId: session.ownerId,
        tokenId: session.tokenId,
        logicalNodeId: session.logicalNodeId,
        activeNodeId: session.activeNodeId,
        allowedDbs: session.allowedDbs,
        role: session.role,
        keyPrefix: session.keyPrefix,
        rateLimitPerMin: session.rateLimitPerMin,
        fencingEpoch: session.fencingEpoch,
        endpointId: session.endpointId
      }
    };

    return { session, grant, connectFrame };
  }

  function updateSessionStatus(peerSessionId, status, extra) {
    const s = sessionsById.get(peerSessionId);
    if (!s) return null;
    if (s.status === "revoked") return s;
    const allowed = new Set(["issued", "connecting", "active", "closed", "expired", "revoked"]);
    if (!allowed.has(status)) return s;
    s.status = status;
    if (status === "active") {
      s.connectedAt = new Date();
      _addActiveDbMapping(s);
    } else if (status === "closed" || status === "expired" || status === "revoked") {
      s.closedAt = new Date();
      if (status === "revoked") {
        s.revokedAt = new Date();
        s.revokeReason = (extra && extra.reason) ? String(extra.reason).slice(0, 120) : "revoked";
      }
      _removeActiveDbMapping(s);
    }
    if (persistToDb && isDbConnectedForModel(DirectPeerSession)) {
      const patch = { status: s.status };
      if (s.connectedAt) patch.connectedAt = s.connectedAt;
      if (s.closedAt) patch.closedAt = s.closedAt;
      if (s.revokedAt) patch.revokedAt = s.revokedAt;
      if (s.revokeReason) patch.revokeReason = s.revokeReason;
      DirectPeerSession.updateOne({ peerSessionId }, { $set: patch }).catch(() => {});
    }
    return s;
  }

  function revokeSession(peerSessionId, reason) {
    const s = sessionsById.get(peerSessionId);
    if (!s) return null;
    s.status = "revoked";
    s.revokedAt = new Date();
    s.closedAt = new Date();
    s.revokeReason = String(reason || "Revoked").slice(0, 120);
    _removeActiveDbMapping(s);
    if (persistToDb && isDbConnectedForModel(DirectPeerSession)) {
      DirectPeerSession.updateOne(
        { peerSessionId },
        { $set: { status: "revoked", revokedAt: s.revokedAt, closedAt: s.closedAt, revokeReason: s.revokeReason } }
      ).catch(() => {});
    }
    return {
      session: s,
      revokeFrame: {
        type: "direct_peer_revoke",
        peerSessionId: s.peerSessionId,
        reason: s.revokeReason
      }
    };
  }

  function revokeSessionsMatching(predicate, reason) {
    const out = [];
    for (const [id, s] of Array.from(sessionsById.entries())) {
      if (s.status === "revoked" || s.status === "closed" || s.status === "expired") continue;
      if (predicate(s)) {
        const res = revokeSession(id, reason);
        if (res) out.push(res);
      }
    }
    return out;
  }

  function revokeSessionsForToken(tokenHashesOrId, reason) {
    const targets = tokenHashesOrId instanceof Set
      ? tokenHashesOrId
      : new Set(Array.isArray(tokenHashesOrId) ? tokenHashesOrId : [tokenHashesOrId]);
    return revokeSessionsMatching((s) => targets.has(s.tokenHash) || targets.has(s.tokenId), reason || "Token revoked");
  }

  function revokeSessionsForNode(nodeId, reason) {
    return revokeSessionsMatching((s) => s.activeNodeId === nodeId || s.logicalNodeId === nodeId, reason || "Node revoked/offline");
  }

  function recordDirectPeerSessions(nodeId, ownerId, rawSessions) {
    if (!nodeId || !ownerId) return [];
    const list = Array.isArray(rawSessions) ? rawSessions : [];
    const now = Date.now();
    const cleaned = [];
    for (const item of list.slice(0, 64)) {
      if (!item || typeof item !== "object") continue;
      const sessionId = String(item.sessionId || item.peerSessionId || "").trim().slice(0, 128);
      if (!sessionId) continue;
      const allowedDbs = Array.isArray(item.allowedDbs)
        ? item.allowedDbs.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 31)
        : [];
      const connectedAtMs = Number(item.connectedAt) || now;
      const lastActivityMs = Number(item.lastActivityAt) || connectedAtMs;
      const remoteHost = String(item.remoteHost || "").trim().slice(0, 253);
      const appName = String(item.appName || remoteHost || sessionId).trim().slice(0, 80);
      cleaned.push({
        sessionId,
        peerSessionId: sessionId,
        ownerId: String(ownerId),
        nodeId: String(nodeId),
        appName,
        tokenId: String(item.tokenId || "").trim().slice(0, 80),
        remoteHost,
        connectedAt: connectedAtMs,
        connectedAtIso: new Date(connectedAtMs).toISOString(),
        lastActivityAt: lastActivityMs,
        lastActivityAtIso: new Date(lastActivityMs).toISOString(),
        commandsCount: Math.max(0, Math.floor(Number(item.commandsCount) || 0)),
        allowedDbs,
        role: item.role === "readonly" ? "readonly" : "readwrite",
        bytesIn: Math.max(0, Math.floor(Number(item.bytesIn) || 0)),
        bytesOut: Math.max(0, Math.floor(Number(item.bytesOut) || 0))
      });
    }
    reportedSessionsByNode.set(String(nodeId), {
      ownerId: String(ownerId),
      sessions: cleaned,
      updatedAt: now
    });
    return cleaned;
  }

  function clearReportedSessionsForNode(nodeId) {
    reportedSessionsByNode.delete(String(nodeId || ""));
  }

  function removeReportedSession(nodeId, idOrToken, opts) {
    const rec = reportedSessionsByNode.get(String(nodeId || ""));
    if (!rec) return 0;
    const target = String(idOrToken || "");
    const byToken = Boolean(opts && opts.byToken);
    const before = rec.sessions.length;
    rec.sessions = rec.sessions.filter((s) => (byToken ? s.tokenId !== target : s.sessionId !== target));
    return before - rec.sessions.length;
  }

  function findReportedSessionById(sessionId, ownerId) {
    const target = String(sessionId || "");
    if (!target) return null;
    for (const [nodeId, rec] of reportedSessionsByNode.entries()) {
      if (ownerId && String(rec.ownerId) !== String(ownerId)) continue;
      const found = rec.sessions.find((s) => s.sessionId === target);
      if (found) return { nodeId, ownerId: rec.ownerId, session: found };
    }
    return null;
  }

  function findReportedSessionsByTokenId(tokenId) {
    const target = String(tokenId || "");
    if (!target) return [];
    const out = [];
    for (const [nodeId, rec] of reportedSessionsByNode.entries()) {
      for (const s of rec.sessions) {
        if (s.tokenId === target) {
          out.push({ nodeId, ownerId: rec.ownerId, session: s });
        }
      }
    }
    return out;
  }

  function listDirectSessionsForNode(nodeId, ownerId) {
    const rec = reportedSessionsByNode.get(String(nodeId || ""));
    if (!rec || String(rec.ownerId) !== String(ownerId)) return [];
    const now = Date.now();
    return rec.sessions.map((s) => ({
      connId: s.sessionId,
      peerSessionId: s.sessionId,
      transport: "direct",
      nodeId: String(nodeId),
      app: s.appName,
      appName: s.appName,
      sdkVersion: "direct-wss",
      routedViaFailover: false,
      tokenId: s.tokenId,
      tokenName: s.tokenId || "direct-grant",
      tokenPrefix: "",
      role: s.role,
      db: s.allowedDbs.length ? s.allowedDbs[0] : 0,
      allowedDbs: s.allowedDbs.length ? s.allowedDbs : "ALL",
      ip: s.remoteHost || "direct-peer",
      remoteHost: s.remoteHost || "",
      connectedAt: s.connectedAtIso,
      uptimeSec: Math.max(0, Math.floor((now - s.connectedAt) / 1000)),
      lastActivityAt: s.lastActivityAtIso,
      reqCount: s.commandsCount,
      commandsCount: s.commandsCount,
      getCount: 0,
      setCount: 0,
      errorCount: 0,
      errorRatePct: 0,
      p50Ms: null,
      p95Ms: null,
      inFlight: 0,
      ipClass: "public",
      wsPingMs: null,
      avgWsPingMs: null,
      pingCount: 0,
      lastPingAt: null,
      pingHistory: [],
      bytesIn: s.bytesIn,
      bytesOut: s.bytesOut,
      lastCmd: ""
    }));
  }

  function recordDirectPeerStats(nodeId, ownerId, rawStats) {
    if (!nodeId || !rawStats || typeof rawStats !== "object") return null;
    const toNum = (v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    const toNullableNum = (v) => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const snap = {
      nodeId: String(nodeId),
      ownerId: String(ownerId || ""),
      activePeers: Math.floor(toNum(rawStats.activePeers)),
      maxPeers: Math.floor(toNum(rawStats.maxPeers)),
      directOps: Math.floor(toNum(rawStats.directOps)),
      directReadOps: Math.floor(toNum(rawStats.directReadOps)),
      directWriteOps: Math.floor(toNum(rawStats.directWriteOps)),
      directErrors: Math.floor(toNum(rawStats.directErrors)),
      rejectedAuth: Math.floor(toNum(rawStats.rejectedAuth)),
      rejectedRateLimit: Math.floor(toNum(rawStats.rejectedRateLimit)),
      bytesIn: Math.floor(toNum(rawStats.bytesIn)),
      bytesOut: Math.floor(toNum(rawStats.bytesOut)),
      redisUsedMemoryBytes: toNullableNum(rawStats.redisUsedMemoryBytes ?? (rawStats.redis && rawStats.redis.usedMemoryBytes)),
      redisMaxMemoryBytes: toNullableNum(rawStats.redisMaxMemoryBytes ?? (rawStats.redis && rawStats.redis.maxMemoryBytes)),
      redisMemUsedPct: toNullableNum(rawStats.redisMemUsedPct ?? (rawStats.redis && rawStats.redis.memUsedPct)),
      redisCpuSys: toNullableNum(rawStats.redisCpuSys ?? (rawStats.redis && rawStats.redis.usedCpuSys)),
      redisCpuUser: toNullableNum(rawStats.redisCpuUser ?? (rawStats.redis && rawStats.redis.usedCpuUser)),
      cpuUsagePct: toNullableNum(rawStats.cpuUsagePct),
      reportedAt: new Date(Number(rawStats.ts) || Date.now()).toISOString(),
      receivedAt: new Date().toISOString()
    };
    directStatsByNode.set(String(nodeId), snap);
    return snap;
  }

  function getDirectPeerStats(nodeId) {
    const snap = directStatsByNode.get(String(nodeId)) || null;
    const activeDbs = getActiveDirectDbs(nodeId);
    const activeSessions = [];
    for (const s of sessionsById.values()) {
      if ((s.activeNodeId === nodeId || s.logicalNodeId === nodeId) && (s.status === "issued" || s.status === "connecting" || s.status === "active")) {
        activeSessions.push({
          peerSessionId: s.peerSessionId,
          endpointId: s.endpointId,
          allowedDbs: s.allowedDbs,
          role: s.role,
          status: s.status,
          issuedAt: s.issuedAt
        });
      }
    }
    return {
      enabled: isEnabled(),
      activeDirectDbs: activeDbs,
      activeSessionCount: activeSessions.length,
      activeSessions,
      latestStats: snap
    };
  }

  function cleanupExpired() {
    const now = Date.now();
    for (const [id, s] of Array.from(sessionsById.entries())) {
      if (s.expiresAt && now > new Date(s.expiresAt).getTime()) {
        _removeActiveDbMapping(s);
        sessionsById.delete(id);
      } else if ((s.status === "closed" || s.status === "revoked") && s.closedAt && (now - new Date(s.closedAt).getTime()) > 300000) {
        sessionsById.delete(id);
      }
    }
  }

  function getEndpointById(endpointId) {
    return endpointsById.get(String(endpointId || "")) || null;
  }

  function getActiveSessionsForNode(nodeId) {
    const out = [];
    for (const s of sessionsById.values()) {
      if ((s.activeNodeId === nodeId || s.logicalNodeId === nodeId) && (s.status === "issued" || s.status === "connecting" || s.status === "active")) {
        out.push(s);
      }
    }
    return out;
  }

  return {
    isEnabled,
    getDisabledReason,
    isDnsTxtRequired,
    reloadKeysFromEnv,
    getPublicKeyInfo,
    getJwks,
    mintPeerGrantJwt,
    registerEndpoint,
    createPeerSession,
    updateSessionStatus,
    revokeSession,
    revokeSessionsForToken,
    revokeSessionsForNode,
    getEndpointById,
    getActiveSessionsForNode,
    isDbDirectActive,
    getActiveDirectDbs,
    recordDirectPeerStats,
    getDirectPeerStats,
    recordDirectPeerSessions,
    clearReportedSessionsForNode,
    removeReportedSession,
    findReportedSessionById,
    findReportedSessionsByTokenId,
    listDirectSessionsForNode,
    cleanupExpired,
    _sessionsById: sessionsById,
    _endpointsById: endpointsById,
    _directStatsByNode: directStatsByNode,
    _reportedSessionsByNode: reportedSessionsByNode
  };
}

module.exports = {
  DEFAULT_ISSUER,
  DEFAULT_AUDIENCE,
  DEFAULT_GRANT_TTL_SEC,
  MAX_GRANT_TTL_SEC,
  DIRECT_PEER_PATH,
  DIRECT_PEER_PORT,
  DNS_TXT_PREFIX,
  loadDirectPeerKeysFromEnv,
  validateAcceptUrl,
  verifyDnsTxtOwnership,
  normalizeAllowedDbs,
  createDirectPeerService
};
