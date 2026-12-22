"use strict";

const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");

let ephemeralDevKey = null;
let ephemeralDevPepper = null;

function sha256(str) {
  return crypto.createHash("sha256").update(String(str || "")).digest("hex");
}

function randomHex(bytes) {
  return crypto.randomBytes(bytes || 24).toString("hex");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Synchronous helpers kept for unit tests / CLI scripts
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const derived = crypto.scryptSync(String(password), String(salt), 64).toString("hex");
  return safeEqual(derived, expectedHash);
}

// Non-blocking async scrypt for Hub HTTP login/signup/password-change (never blocks WS event loop!)
function hashPasswordAsync(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString("hex");
    crypto.scrypt(String(password), salt, 64, (err, derivedKey) => {
      if (err) return reject(err);
      resolve({ salt, hash: derivedKey.toString("hex") });
    });
  });
}

function verifyPasswordAsync(password, salt, expectedHash) {
  return new Promise((resolve) => {
    crypto.scrypt(String(password), String(salt), 64, (err, derivedKey) => {
      if (err) return resolve(false);
      resolve(safeEqual(derivedKey.toString("hex"), String(expectedHash || "")));
    });
  });
}

// Constant-time dummy scrypt to equalize timing on unknown usernames during login
const DUMMY_SALT = "00112233445566778899aabbccddeeff";
const DUMMY_HASH = "0".repeat(128);
function verifyDummyPasswordAsync(password) {
  return verifyPasswordAsync(String(password || "dummy"), DUMMY_SALT, DUMMY_HASH).then(() => false);
}

function hasSufficientEntropy(secret, minLen, minUnique) {
  const s = String(secret || "");
  if (s.length < (minLen || 20)) return false;
  const uniq = new Set(s.split("")).size;
  return uniq >= (minUnique || 8);
}

function maskSecretHint(rawSecret) {
  const s = String(rawSecret || "");
  if (s.length < 16) return "••••";
  return "••••" + s.slice(-4);
}

function deriveAesKey(rawSecret) {
  return crypto.createHash("sha256").update(String(rawSecret)).digest();
}

function assertEncryptionConfig() {
  const isProd = process.env.NODE_ENV === "production";
  const key = String(process.env.HUB_ENCRYPTION_KEY || "").trim();
  const pepper = String(process.env.HUB_TOKEN_PEPPER || "").trim();
  if (isProd) {
    if (!key || key.length < 32) {
      throw new Error("FATAL: Dedicated HUB_ENCRYPTION_KEY (>=32 chars) is mandatory in production! Never reuse MONGODB_URI.");
    }
    if (!pepper) {
      console.warn("[WARN] HUB_TOKEN_PEPPER not explicitly set; set a dedicated HUB_TOKEN_PEPPER (>=32 chars) so encryption key rotation never affects token hashes.");
    }
    return true;
  }
  if (!key && !ephemeralDevKey) {
    ephemeralDevKey = crypto.randomBytes(32);
    console.warn("[WARN] HUB_ENCRYPTION_KEY not set in non-production mode; using ephemeral in-memory dev key.");
  }
  return true;
}

function getKeyRing() {
  assertEncryptionConfig();
  const activeId = String(process.env.HUB_ENCRYPTION_KEY_ID || "v1").replace(/[^a-zA-Z0-9_-]/g, "") || "v1";
  const activeRaw = String(process.env.HUB_ENCRYPTION_KEY || "").trim();
  const activeKey = activeRaw ? deriveAesKey(activeRaw) : ephemeralDevKey;

  const keys = new Map();
  keys.set(activeId, activeKey);

  const prevRaw = String(process.env.HUB_ENCRYPTION_PREV_KEYS || "").trim();
  if (prevRaw) {
    for (const pair of prevRaw.split(",")) {
      const idx = pair.indexOf(":");
      if (idx > 0) {
        const kid = pair.slice(0, idx).trim();
        const ksec = pair.slice(idx + 1).trim();
        if (kid && ksec) keys.set(kid, deriveAesKey(ksec));
      }
    }
  }
  return { activeId, activeKey, keys };
}

// Decoupled Token Pepper Ring: HUB_TOKEN_PEPPER is independent of HUB_ENCRYPTION_KEY
// Supports HUB_TOKEN_PREV_PEPPERS (comma-separated) for zero-downtime pepper rotation!
function getTokenPepperRing() {
  const explicit = String(process.env.HUB_TOKEN_PEPPER || "").trim();
  const prevPeppers = String(process.env.HUB_TOKEN_PREV_PEPPERS || "")
    .split(",").map((s) => s.trim()).filter(Boolean);

  let active = explicit;
  if (!active) {
    const encKey = String(process.env.HUB_ENCRYPTION_KEY || "").trim();
    if (encKey) {
      active = "rr-token-pepper:" + encKey;
    } else {
      assertEncryptionConfig();
      if (!ephemeralDevPepper) ephemeralDevPepper = ephemeralDevKey || crypto.randomBytes(32);
      active = ephemeralDevPepper;
    }
  }

  // Also include prev encryption keys derived peppers as fallback candidates during migration
  const fallbackDerived = [];
  const prevEncRaw = String(process.env.HUB_ENCRYPTION_PREV_KEYS || "").trim();
  if (prevEncRaw) {
    for (const pair of prevEncRaw.split(",")) {
      const idx = pair.indexOf(":");
      if (idx > 0) {
        const ksec = pair.slice(idx + 1).trim();
        if (ksec) fallbackDerived.push("rr-token-pepper:" + ksec);
      }
    }
  }
  return { active, all: [active, ...prevPeppers, ...fallbackDerived] };
}

function hmacTokenHash(rawToken, pepperOverride) {
  const pepper = pepperOverride !== undefined ? pepperOverride : getTokenPepperRing().active;
  return "h2:" + crypto.createHmac("sha256", pepper).update(String(rawToken || "")).digest("hex");
}

function getCandidateTokenHashes(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return [];
  const ring = getTokenPepperRing();
  const set = new Set();
  for (const p of ring.all) set.add(hmacTokenHash(clean, p));
  if (process.env.ALLOW_LEGACY_SHA256_TOKENS !== "false") {
    set.add(sha256(clean));
  }
  return Array.from(set);
}

function encryptSecret(plainText) {
  const { activeId, activeKey } = getKeyRing();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", activeKey, iv);
  const enc = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return activeId + ":" + iv.toString("hex") + ":" + tag.toString("hex") + ":" + enc.toString("hex");
}

function decryptSecret(packed) {
  const parts = String(packed || "").split(":");
  if (parts.length !== 4) return null;
  const [kid, ivHex, tagHex, encHex] = parts;
  const { keys } = getKeyRing();
  const keyBuf = keys.get(kid);
  if (!keyBuf) return null;
  try {
    const iv = Buffer.from(ivHex, "hex");
    const tag = Buffer.from(tagHex, "hex");
    const enc = Buffer.from(encHex, "hex");
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
  } catch { return null; }
}

function generatePairCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = (n) => {
    let out = "";
    const buf = crypto.randomBytes(n);
    for (let i = 0; i < n; i++) out += chars[buf[i] % chars.length];
    return out;
  };
  return "RR-" + pick(4) + "-" + pick(4);
}

function getBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  const proto = (req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || ("localhost:" + (process.env.PORT || 3000));
  return proto + "://" + host;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

// Safe client IP extraction:
// - Uses Express req.ip (bound to trust proxy=1) on HTTP routes
// - Never trusts spoofable cf-connecting-ip unless TRUST_CLOUDFLARE=true
// - Uses single trusted proxy hop on raw WS upgrades
function extractClientIp(req) {
  if (req && typeof req.ip === "string" && req.ip) {
    return req.ip.replace(/^::ffff:/, "").trim();
  }
  if (process.env.TRUST_CLOUDFLARE === "true") {
    const cfIp = req && req.headers && req.headers["cf-connecting-ip"];
    if (cfIp) return String(cfIp).trim();
  }
  const xff = req && req.headers && req.headers["x-forwarded-for"];
  if (xff) {
    const parts = String(xff).split(",").map((s) => s.trim()).filter(Boolean);
    const hops = Math.max(1, Number(process.env.TRUSTED_PROXY_HOPS || 1));
    const idx = Math.max(0, parts.length - hops);
    if (parts[idx]) return parts[idx].replace(/^::ffff:/, "");
  }
  const sock = req && req.socket && req.socket.remoteAddress;
  return String(sock || "unknown").replace(/^::ffff:/, "").trim();
}

// SSRF Protection: blocks private, loopback, link-local, metadata, and CGNAT IP addresses
function isPrivateOrReservedIp(ipRaw) {
  const ip = String(ipRaw || "").replace(/^::ffff:/i, "").trim();
  const kind = net.isIP(ip);
  if (kind === 4) {
    const p = ip.split(".").map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true; // AWS/GCP/Render metadata & link-local
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] >= 224) return true; // Multicast / reserved
    return false;
  }
  if (kind === 6) {
    const low = ip.toLowerCase();
    if (low === "::1" || low === "::" || low.startsWith("fc") || low.startsWith("fd") || low.startsWith("fe80:") || low.startsWith("ff")) {
      return true;
    }
    return false;
  }
  return true;
}

async function assertSafeWebhookUrl(rawUrl, lookupFn) {
  let u;
  try { u = new URL(String(rawUrl || "").trim()); }
  catch { throw Object.assign(new Error("Invalid webhook URL"), { statusCode: 400 }); }
  if (u.protocol !== "https:") {
    throw Object.assign(new Error("Webhook URL must use https://"), { statusCode: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("Webhook URL cannot contain embedded credentials"), { statusCode: 400 });
  }
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    throw Object.assign(new Error("Webhook URL cannot target internal/localhost domains"), { statusCode: 400 });
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw Object.assign(new Error("Webhook URL cannot target private or reserved IP ranges"), { statusCode: 400 });
    }
    return u.toString();
  }
  const doLookup = lookupFn || ((h) => dns.lookup(h, { all: true }));
  let records;
  try { records = await doLookup(host); }
  catch { throw Object.assign(new Error("Webhook hostname could not be resolved"), { statusCode: 400 }); }
  if (!Array.isArray(records) || !records.length) {
    throw Object.assign(new Error("Webhook hostname returned no DNS records"), { statusCode: 400 });
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw Object.assign(new Error("Webhook hostname resolves to a blocked private/internal IP"), { statusCode: 400 });
    }
  }
  return u.toString();
}

// SSRF Protection for user-supplied Bridge MongoDB URIs (blocks localhost, RFC1918, link-local, metadata & SRV bypasses)
async function assertSafeMongoUri(rawUri, lookupFn, srvLookupFn) {
  const uri = String(rawUri || "").trim();
  const isSrv = /^mongodb\+srv:\/\//i.test(uri);
  const isStd = /^mongodb:\/\//i.test(uri);
  if (!isSrv && !isStd) {
    throw Object.assign(new Error("Bridge URI must start with mongodb:// or mongodb+srv://"), { statusCode: 400 });
  }
  const rest = uri.replace(/^mongodb(\+srv)?:\/\//i, "");
  const authorityPart = rest.split("/")[0].split("?")[0];
  const hostListRaw = authorityPart.includes("@") ? authorityPart.slice(authorityPart.lastIndexOf("@") + 1) : authorityPart;
  const hostEntries = hostListRaw.split(",").map((h) => h.trim()).filter(Boolean);
  if (!hostEntries.length) {
    throw Object.assign(new Error("Bridge MongoDB URI missing hostname"), { statusCode: 400 });
  }
  const doLookup = lookupFn || ((h) => dns.lookup(h, { all: true }));
  const doSrv = srvLookupFn || ((h) => dns.resolveSrv("_mongodb._tcp." + h));

  const validateHost = async (hostRaw) => {
    const host = String(hostRaw || "").replace(/^\[|\]$/g, "").replace(/:\d+$/, "").toLowerCase().trim();
    if (!host) throw Object.assign(new Error("Invalid MongoDB hostname"), { statusCode: 400 });
    if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
      throw Object.assign(new Error("Bridge MongoDB URI cannot target internal/localhost domains"), { statusCode: 400 });
    }
    if (net.isIP(host)) {
      if (isPrivateOrReservedIp(host)) {
        throw Object.assign(new Error("Bridge MongoDB URI cannot target private or reserved IP ranges"), { statusCode: 400 });
      }
      return;
    }
    let recs;
    try { recs = await doLookup(host); }
    catch { throw Object.assign(new Error("Bridge MongoDB hostname could not be resolved: " + host), { statusCode: 400 }); }
    if (!Array.isArray(recs) || !recs.length) {
      throw Object.assign(new Error("Bridge MongoDB hostname returned no DNS records"), { statusCode: 400 });
    }
    for (const rec of recs) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw Object.assign(new Error("Bridge MongoDB hostname resolves to a blocked private/internal IP"), { statusCode: 400 });
      }
    }
  };

  for (const entry of hostEntries) {
    const hostOnly = entry.replace(/^\[|\]$/g, "").replace(/:\d+$/, "").toLowerCase().trim();
    if (isSrv) {
      if (hostOnly === "localhost" || hostOnly.endsWith(".local") || hostOnly.endsWith(".internal") || hostOnly.endsWith(".localhost")) {
        throw Object.assign(new Error("Bridge MongoDB URI cannot target internal/localhost domains"), { statusCode: 400 });
      }
      if (net.isIP(hostOnly)) {
        throw Object.assign(new Error("mongodb+srv:// requires a DNS hostname, not an IP address"), { statusCode: 400 });
      }
      let srvRecs;
      try { srvRecs = await doSrv(hostOnly); }
      catch { throw Object.assign(new Error("Bridge MongoDB SRV records could not be resolved"), { statusCode: 400 }); }
      if (!Array.isArray(srvRecs) || !srvRecs.length) {
        throw Object.assign(new Error("Bridge MongoDB SRV lookup returned no targets"), { statusCode: 400 });
      }
      for (const s of srvRecs) {
        await validateHost(s.name);
      }
    } else {
      await validateHost(entry);
    }
  }
  return uri;
}

function signWebhookPayload(bodyStr) {
  const key = String(process.env.HUB_WEBHOOK_SIGNING_KEY || getTokenPepperRing().active);
  return "sha256=" + crypto.createHmac("sha256", key).update(String(bodyStr || "")).digest("hex");
}

module.exports = {
  sha256,
  hmacTokenHash,
  getCandidateTokenHashes,
  getTokenPepperRing,
  randomHex,
  safeEqual,
  hashPassword,
  verifyPassword,
  hashPasswordAsync,
  verifyPasswordAsync,
  verifyDummyPasswordAsync,
  hasSufficientEntropy,
  maskSecretHint,
  assertEncryptionConfig,
  encryptSecret,
  decryptSecret,
  generatePairCode,
  getBaseUrl,
  parseCookies,
  extractClientIp,
  isPrivateOrReservedIp,
  assertSafeWebhookUrl,
  assertSafeMongoUri,
  signWebhookPayload
};


