"use strict";

const crypto = require("crypto");

let ephemeralDevKey = null;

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

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const derived = crypto.scryptSync(String(password), String(salt), 64).toString("hex");
  return safeEqual(derived, expectedHash);
}

function deriveAesKey(rawSecret) {
  return crypto.createHash("sha256").update(String(rawSecret)).digest();
}

function assertEncryptionConfig() {
  const isProd = process.env.NODE_ENV === "production";
  const key = String(process.env.HUB_ENCRYPTION_KEY || "").trim();
  if (isProd) {
    if (!key || key.length < 32) {
      throw new Error("FATAL: Dedicated HUB_ENCRYPTION_KEY (>=32 chars) is mandatory in production! Never reuse MONGODB_URI.");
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

// HMAC-SHA256 with dedicated pepper (protects stored token/master hashes against offline rainbow/brute-force)
function getTokenPepper() {
  const explicit = String(process.env.HUB_TOKEN_PEPPER || "").trim();
  if (explicit) return explicit;
  const encKey = String(process.env.HUB_ENCRYPTION_KEY || "").trim();
  if (encKey) return "rr-token-pepper:" + encKey;
  assertEncryptionConfig();
  return ephemeralDevKey;
}

function hmacTokenHash(rawToken) {
  return "h2:" + crypto.createHmac("sha256", getTokenPepper()).update(String(rawToken || "")).digest("hex");
}

function getCandidateTokenHashes(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return [];
  // Returns both new HMAC-peppered hash and legacy unsalted sha256 for seamless upgrade compatibility
  return [hmacTokenHash(clean), sha256(clean)];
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

// FIXED: Non-spoofable IP extraction — trusts Express req.ip (with trust proxy=1) or right-most proxy hop on raw WS upgrades!
function extractClientIp(req) {
  if (req && typeof req.ip === "string" && req.ip) {
    return req.ip.replace(/^::ffff:/, "").trim();
  }
  const cfIp = req && req.headers && req.headers["cf-connecting-ip"];
  if (cfIp) return String(cfIp).trim();
  const xff = req && req.headers && req.headers["x-forwarded-for"];
  if (xff) {
    // Take the rightmost entry added by the trusted reverse proxy (Render/Cloudflare), NOT spoofable leftmost entry!
    const parts = String(xff).split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].replace(/^::ffff:/, "");
  }
  const sock = req && req.socket && req.socket.remoteAddress;
  return String(sock || "unknown").replace(/^::ffff:/, "").trim();
}

module.exports = {
  sha256,
  hmacTokenHash,
  getCandidateTokenHashes,
  randomHex,
  safeEqual,
  hashPassword,
  verifyPassword,
  assertEncryptionConfig,
  encryptSecret,
  decryptSecret,
  generatePairCode,
  getBaseUrl,
  parseCookies,
  extractClientIp
};
