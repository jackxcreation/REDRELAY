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
  const rawKeys = new Map();
  keys.set(activeId, activeKey);
  rawKeys.set(activeId, activeRaw || ephemeralDevKey);

  const prevRaw = String(process.env.HUB_ENCRYPTION_PREV_KEYS || "").trim();
  if (prevRaw) {
    for (const pair of prevRaw.split(",")) {
      const idx = pair.indexOf(":");
      if (idx > 0) {
        const kid = pair.slice(0, idx).trim();
        const ksec = pair.slice(idx + 1).trim();
        if (kid && ksec) { keys.set(kid, deriveAesKey(ksec)); rawKeys.set(kid, ksec); }
      }
    }
  }
  return { activeId, activeKey, keys, rawKeys };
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

// v2 ciphertext: HKDF-SHA256 per-message salt + AES-256-GCM with AAD bound
// to version, key id and caller context (field purpose), so a ciphertext
// transplanted to another field/user record fails authentication.
// Format: <kid>:v2:<saltHex>:<ivHex>:<tagHex>:<encHex> (kid prefix kept)
// Legacy format kid:iv:tag:enc (raw SHA256 key, no AAD) still decrypts so
// existing stored secrets keep working; new writes are always v2.
function secretAad(kid, context) {
  return Buffer.from("redrelay-secret-v2:" + kid + ":" + String(context || "general").slice(0, 80), "utf8");
}
function deriveV2Key(rawSecret, salt) {
  return Buffer.from(crypto.hkdfSync("sha256", rawSecret, salt, Buffer.from("redrelay-secret-v2", "utf8"), 32));
}
function encryptSecret(plainText, context) {
  const { activeId, rawKeys } = getKeyRing();
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = deriveV2Key(rawKeys.get(activeId), salt);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(secretAad(activeId, context));
  const enc = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return activeId + ":v2:" + salt.toString("hex") + ":" + iv.toString("hex") + ":" + tag.toString("hex") + ":" + enc.toString("hex");
}

function decryptSecret(packed, context) {
  const parts = String(packed || "").split(":");
  try {
    if (parts[1] === "v2") {
      if (parts.length !== 6) return null;
      const [kid, , saltHex, ivHex, tagHex, encHex] = parts;
      const { rawKeys } = getKeyRing();
      if (!rawKeys.has(kid)) return null;
      const key = deriveV2Key(rawKeys.get(kid), Buffer.from(saltHex, "hex"));
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
      decipher.setAAD(secretAad(kid, context));
      decipher.setAuthTag(Buffer.from(tagHex, "hex"));
      return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
    }
    if (parts.length !== 4) return null;
    const [kid, ivHex, tagHex, encHex] = parts;
    const { keys } = getKeyRing();
    const keyBuf = keys.get(kid);
    if (!keyBuf) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(encHex, "hex")), decipher.final()]).toString("utf8");
  } catch { return null; }
}

function isLegacyCiphertext(packed) {
  const parts = String(packed || "").split(":");
  return parts.length === 4;
}
function isLegacyTokenHash(hash) {
  return /^[0-9a-f]{64}$/i.test(String(hash || ""));
}

// HMAC-signed opaque state (OAuth state cookie): payload cannot be tampered
// with (mode/intent/next/disclaimer) without the hub pepper.
function signStatePayload(payloadObj) {
  const body = Buffer.from(JSON.stringify(payloadObj || {}), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getTokenPepperRing().active).update("rr-state-v1." + body).digest("base64url");
  return body + "." + sig;
}
function verifyStatePayload(raw) {
  const str = String(raw || "");
  const dot = str.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = str.slice(0, dot), sig = str.slice(dot + 1);
  for (const pepper of getTokenPepperRing().all) {
    const expected = crypto.createHmac("sha256", pepper).update("rr-state-v1." + body).digest("base64url");
    if (safeEqual(sig, expected)) {
      try {
        const obj = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
        return obj && typeof obj === "object" ? obj : null;
      } catch { return null; }
    }
  }
  return null;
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
  const headers = (req && req.headers) || {};
  let proto = String(headers["x-forwarded-proto"] || "http").split(",")[0].trim().toLowerCase();
  if (proto !== "http" && proto !== "https") proto = "http";
  let host = String(headers["x-forwarded-host"] || headers.host || "").split(",")[0].trim().toLowerCase();
  // Host-header hardening: only a syntactically valid host[:port] is ever
  // reflected into connection URIs / OAuth redirect URIs. When ALLOWED_HOSTS
  // is configured, anything else falls back to the first allowed host.
  const hostOk = /^[a-z0-9.-]+(?::\d{1,5})?$/.test(host) || /^\[[0-9a-f:]+\](?::\d{1,5})?$/.test(host);
  const allowed = String(process.env.ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (!hostOk) host = "";
  if (allowed.length && host && !allowed.includes(host)) host = allowed[0];
  if (!host) host = allowed[0] || ("localhost:" + (process.env.PORT || 3000));
  return proto + "://" + host;
}

function parseCookies(req) {
  const out = Object.create(null);
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

// Safe client IP extraction:
// - Uses Express req.ip (bound to trust proxy=1) on HTTP routes
// - Never trusts spoofable cf-connecting-ip unless TRUST_CLOUDFLARE=true
// - Raw WS upgrades: XFF is trusted for exactly TRUSTED_PROXY_HOPS hops
//   (default 1 = Render proxy appends the real client IP). Set
//   TRUSTED_PROXY_HOPS=0 on direct/self-hosted deploys to ignore XFF
//   entirely, otherwise any client can spoof its IP past allowlists.
function extractClientIp(req) {
  const clean = (v) => {
    const ip = String(v || "").replace(/^::ffff:/i, "").trim();
    return net.isIP(ip) ? ip : "";
  };
  if (req && typeof req.ip === "string" && req.ip) {
    const ip = clean(req.ip);
    if (ip) return ip;
  }
  if (process.env.TRUST_CLOUDFLARE === "true") {
    const cfIp = clean(req && req.headers && req.headers["cf-connecting-ip"]);
    if (cfIp) return cfIp;
  }
  const hopsRaw = process.env.TRUSTED_PROXY_HOPS;
  const hops = hopsRaw === undefined || hopsRaw === "" ? 1 : Math.max(0, Math.min(10, Number(hopsRaw) || 0));
  const xff = req && req.headers && req.headers["x-forwarded-for"];
  if (xff && hops > 0) {
    const parts = String(xff).split(",").map((x) => x.trim()).filter(Boolean);
    const idx = Math.max(0, parts.length - hops);
    const ip = clean(parts[idx]);
    if (ip) return ip;
  }
  const sock = clean(req && req.socket && req.socket.remoteAddress);
  return sock || "unknown";
}

// SSRF Protection: blocks private, loopback, link-local, metadata, and CGNAT IP addresses
function expandIpv6(ip) {
  let s = String(ip || "").toLowerCase().trim().replace(/^\[|\]$/g, "");
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // Embedded dotted IPv4 tail (::ffff:127.0.0.1)
  const v4tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    if (net.isIP(v4tail[1]) !== 4) return null;
    const o = v4tail[1].split(".").map(Number);
    const hi = ((o[0] << 8) | o[1]).toString(16), lo = ((o[2] << 8) | o[3]).toString(16);
    s = s.slice(0, s.length - v4tail[1].length) + hi + ":" + lo;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part) => part === "" ? [] : part.split(":").map((g) => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return NaN;
    return parseInt(g, 16);
  });
  let groups;
  if (halves.length === 2) {
    const left = parse(halves[0]), right = parse(halves[1]);
    if (left.length + right.length > 7) return null;
    groups = left.concat(new Array(8 - left.length - right.length).fill(0), right);
  } else {
    groups = parse(s);
    if (groups.length !== 8) return null;
  }
  if (groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function isPrivateIpv4Octets(p) {
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true; // link-local / cloud metadata
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
  if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true; // 192.0.0.0/24 special
  if (p[0] === 192 && p[1] === 0 && p[2] === 2) return true; // TEST-NET-1
  if (p[0] === 192 && p[1] === 88 && p[2] === 99) return true; // 6to4 relay (deprecated)
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true; // benchmarking
  if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true; // TEST-NET-2
  if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true; // TEST-NET-3
  if (p[0] >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isPrivateOrReservedIp(ipRaw) {
  const ip = String(ipRaw || "").trim().replace(/^\[|\]$/g, "");
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4Octets(ip.split(".").map(Number));
  if (kind === 6) {
    const g = expandIpv6(ip);
    if (!g) return true;
    const embeddedV4 = () => isPrivateIpv4Octets([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]);
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-translated ::ffff:0:a.b.c.d
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || (g[4] === 0xffff && g[5] === 0))) return embeddedV4();
    if (g.slice(0, 6).every((x) => x === 0)) return embeddedV4(); // ::a.b.c.d compatible
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast
    if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    if (g[0] === 0x2001 && g[1] === 0x0002) return true; // benchmarking
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
    // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48 embed an IPv4 target
    if (g[0] === 0x0064 && g[1] === 0xff9b) return embeddedV4();
    // 6to4 2002::/16 embeds IPv4 in groups 1-2
    if (g[0] === 0x2002) return isPrivateIpv4Octets([g[1] >> 8, g[1] & 255, g[2] >> 8, g[2] & 255]);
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
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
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
  if (uri.includes("#")) {
    throw Object.assign(new Error("Bridge MongoDB URI cannot contain a fragment"), { statusCode: 400 });
  }
  // Query-option allowlist: driver options such as proxyHost/proxyPort
  // (SSRF through a proxy), tlsCAFile/tlsCertificateKeyFile (local file
  // read), tlsInsecure (MITM) or srvServiceName must never be settable
  // through a user-supplied bridge URI.
  const qIdx = uri.indexOf("?");
  if (qIdx >= 0) {
    const ALLOWED_MONGO_OPTS = new Set([
      "replicaset", "authsource", "authmechanism", "authmechanismproperties",
      "tls", "ssl", "retrywrites", "retryreads", "w", "wtimeoutms", "journal",
      "readpreference", "readpreferencetags", "readconcernlevel", "appname",
      "compressors", "zlibcompressionlevel", "maxpoolsize", "minpoolsize",
      "maxidletimems", "connecttimeoutms", "sockettimeoutms",
      "serverselectiontimeoutms", "heartbeatfrequencyms", "localthresholdms",
      "directconnection", "loadbalanced", "family"
    ]);
    const params = new URLSearchParams(uri.slice(qIdx + 1));
    for (const [k, v] of params.entries()) {
      const key = k.toLowerCase();
      if (!ALLOWED_MONGO_OPTS.has(key)) {
        throw Object.assign(new Error("Bridge MongoDB URI option not allowed: " + k), { statusCode: 400 });
      }
      if (/timeoutms$|maxpoolsize|minpoolsize|heartbeatfrequencyms|localthresholdms/.test(key)) {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 120000) {
          throw Object.assign(new Error("Bridge MongoDB URI option out of range: " + k), { statusCode: 400 });
        }
      }
      if (v.length > 256) {
        throw Object.assign(new Error("Bridge MongoDB URI option value too long: " + k), { statusCode: 400 });
      }
    }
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

  const parseHostPort = (entry) => {
    const e = String(entry || "").trim();
    if (e.startsWith("[")) {
      const close = e.indexOf("]");
      if (close < 0) return { host: "", port: null };
      const restPart = e.slice(close + 1);
      const port = restPart.startsWith(":") ? restPart.slice(1) : (restPart === "" ? null : "invalid");
      return { host: e.slice(1, close).toLowerCase(), port };
    }
    const idx = e.lastIndexOf(":");
    if (idx > 0 && /^\d+$/.test(e.slice(idx + 1))) return { host: e.slice(0, idx).toLowerCase(), port: e.slice(idx + 1) };
    return { host: e.toLowerCase(), port: null };
  };
  const validateHost = async (hostRaw) => {
    const parsed = parseHostPort(hostRaw);
    const host = parsed.host.trim();
    if (parsed.port !== null && (!/^\d+$/.test(parsed.port) || Number(parsed.port) < 1 || Number(parsed.port) > 65535)) {
      throw Object.assign(new Error("Invalid MongoDB port"), { statusCode: 400 });
    }
    if (host.includes("%")) {
      throw Object.assign(new Error("Bridge MongoDB URI hostname cannot be percent-encoded"), { statusCode: 400 });
    }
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
    const hostOnly = parseHostPort(entry).host.trim();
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
  isLegacyCiphertext,
  isLegacyTokenHash,
  signStatePayload,
  verifyStatePayload,
  expandIpv6,
  generatePairCode,
  getBaseUrl,
  parseCookies,
  extractClientIp,
  isPrivateOrReservedIp,
  assertSafeWebhookUrl,
  assertSafeMongoUri,
  signWebhookPayload
};


