"use strict";

const crypto = require("crypto");

/**
 * RedRelay Zero-Trust Mesh Cryptography Module (RRM1)
 * - Ephemeral X25519 ECDH key exchange (RFC 7748, raw 32-byte keys)
 * - Ed25519 RelaySessionGrant signing & verification (anti-MITM binding)
 * - HKDF-SHA256 directional key derivation (client->node, node->client, confirm)
 * - AES-256-GCM authenticated encryption with deterministic 12-byte nonce
 *   (1-byte direction + 3-byte epoch + 8-byte strict monotonic seqNo)
 * - AAD binds routeId + direction + seqNo (+ clientEphemeralPubKey on handshake)
 * - Fixed traffic-analysis padding buckets: 256B / 1KB / 4KB / 16KB (+4KB steps)
 * - Strict monotonic anti-replay enforcement (seqNo > lastAcceptedSeqNo)
 * - Zero plaintext metadata in binary wire frame headers
 */

const MAGIC = Buffer.from("RRM1", "ascii");
const VERSION = 0x01;

const FLAG_DATA = 0x01;
const FLAG_HANDSHAKE = 0x02;
const FLAG_KEY_CONFIRM = 0x03;
const FLAG_CLOSE = 0x04;

const DIR_C2N = 0x01;
const DIR_N2C = 0x02;

const HEADER_BYTES = 50; // 4 magic + 1 ver + 1 flags + 16 routeId + 1 dir + 3 epoch + 8 seqNo + 16 tag
const X25519_KEY_BYTES = 32;
const ROUTE_ID_BYTES = 16;
const TAG_BYTES = 16;
const NONCE_BYTES = 12;

const PADDING_BUCKETS = Object.freeze([256, 1024, 4096, 16384]);
const LARGE_FRAME_STEP = 4096;
const MAX_FRAME_PLAINTEXT_BYTES = 2 * 1024 * 1024;
const MAX_WIRE_FRAME_BYTES = HEADER_BYTES + X25519_KEY_BYTES + MAX_FRAME_PLAINTEXT_BYTES + LARGE_FRAME_STEP;

const GRANT_DOMAIN_PREFIX = "REDRELAY-MESH-GRANT-V1\n";
const WEBRTC_SIGNAL_DOMAIN_PREFIX = "REDRELAY-WEBRTC-SIGNAL-V1\n";
const VIOLATION_DOMAIN_PREFIX = "REDRELAY-INTEGRITY-VIOLATION-V1\n";
const WEBRTC_SIGNAL_TTL_SEC = 15;
const DEFAULT_GRANT_ISSUER = "redrelay-hub";
const DEFAULT_GRANT_AUDIENCE = "redrelay-mesh";
const DEFAULT_GRANT_TTL_SEC = 30;
const MAX_GRANT_TTL_SEC = 30;

// ASN.1 DER prefixes for raw 32-byte X25519 and Ed25519 keys
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const ZERO_32 = Buffer.alloc(32, 0);

function directionToByte(dir) {
  if (dir === DIR_C2N || dir === "c2n" || dir === "client->node") return DIR_C2N;
  if (dir === DIR_N2C || dir === "n2c" || dir === "node->client") return DIR_N2C;
  throw new Error("Invalid mesh direction: " + String(dir));
}

function directionToLabel(dir) {
  return directionToByte(dir) === DIR_C2N ? "c2n" : "n2c";
}

function canonicalizeValue(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  if (typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = canonicalizeValue(val[k]);
    }
    return out;
  }
  return val;
}

function canonicalJson(obj) {
  return JSON.stringify(canonicalizeValue(obj));
}

function safeEqualBytes(a, b) {
  const ab = Buffer.isBuffer(a) ? a : Buffer.from(a);
  const bb = Buffer.isBuffer(b) ? b : Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ah = a.trim().toLowerCase();
  const bh = b.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(ah) || !/^[0-9a-f]+$/.test(bh)) return false;
  if (ah.length !== bh.length) return false;
  return safeEqualBytes(Buffer.from(ah, "hex"), Buffer.from(bh, "hex"));
}

function generateRouteId() {
  return crypto.randomBytes(ROUTE_ID_BYTES).toString("hex");
}

function normalizeRouteIdBuf(routeId) {
  if (Buffer.isBuffer(routeId)) {
    if (routeId.length !== ROUTE_ID_BYTES) throw new Error("routeId must be 16 bytes");
    return routeId;
  }
  const s = String(routeId || "").trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(s)) throw new Error("routeId must be 32 lowercase hex chars (16 bytes)");
  return Buffer.from(s, "hex");
}

function decodeRaw32(input, label) {
  if (Buffer.isBuffer(input)) {
    if (input.length !== 32) throw new Error((label || "key") + " must be 32 bytes");
    return input;
  }
  const s = String(input || "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, "hex");
  try {
    const b = Buffer.from(s, "base64url");
    if (b.length === 32) return b;
  } catch {}
  try {
    const b2 = Buffer.from(s, "base64");
    if (b2.length === 32) return b2;
  } catch {}
  throw new Error((label || "key") + " must be a 32-byte key (hex or base64url)");
}

// ============================================================================
// X25519 Ephemeral Key Exchange
// ============================================================================

function generateX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const rawPub = spki.subarray(spki.length - 32);
  const rawPriv = pkcs8.subarray(pkcs8.length - 32);
  return {
    publicKey: Buffer.from(rawPub),
    privateKey: Buffer.from(rawPriv),
    publicKeyHex: rawPub.toString("hex"),
    privateKeyHex: rawPriv.toString("hex")
  };
}

function x25519PublicKeyFromPrivate(rawPrivInput) {
  const rawPriv = decodeRaw32(rawPrivInput, "x25519 privateKey");
  const privObj = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, rawPriv]),
    format: "der",
    type: "pkcs8"
  });
  const pubObj = crypto.createPublicKey(privObj);
  const spki = pubObj.export({ type: "spki", format: "der" });
  return Buffer.from(spki.subarray(spki.length - 32));
}

function computeX25519SharedSecret(rawPrivInput, rawPeerPubInput) {
  const rawPriv = decodeRaw32(rawPrivInput, "x25519 privateKey");
  const rawPeerPub = decodeRaw32(rawPeerPubInput, "x25519 peerPublicKey");
  const privObj = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, rawPriv]),
    format: "der",
    type: "pkcs8"
  });
  const pubObj = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, rawPeerPub]),
    format: "der",
    type: "spki"
  });
  const secret = crypto.diffieHellman({ privateKey: privObj, publicKey: pubObj });
  if (secret.length !== 32 || safeEqualBytes(secret, ZERO_32)) {
    throw new Error("Invalid X25519 shared secret (all-zero low-order point rejected)");
  }
  return secret;
}

// ============================================================================
// HKDF-SHA256 Directional Session Key Derivation
// ============================================================================

function hkdfSha256(ikm, salt, info, len) {
  const out = crypto.hkdfSync("sha256", ikm, salt, info, len || 32);
  return Buffer.from(out);
}

function deriveSessionKeys({ sharedSecret, routeId, sessionId }) {
  const ss = decodeRaw32(sharedSecret, "sharedSecret");
  if (safeEqualBytes(ss, ZERO_32)) throw new Error("All-zero shared secret rejected");
  const routeHex = normalizeRouteIdBuf(routeId).toString("hex");
  const sid = String(sessionId || "").trim();
  if (!sid) throw new Error("sessionId is required for key derivation");

  const salt = crypto.createHash("sha256").update(routeHex + ":" + sid, "utf8").digest();
  const c2nKey = hkdfSha256(ss, salt, Buffer.from("redrelay-mesh-v1:client->node", "utf8"), 32);
  const n2cKey = hkdfSha256(ss, salt, Buffer.from("redrelay-mesh-v1:node->client", "utf8"), 32);
  const confirmKey = hkdfSha256(ss, salt, Buffer.from("redrelay-mesh-v1:key-confirm", "utf8"), 32);

  return {
    routeId: routeHex,
    sessionId: sid,
    c2nKey,
    n2cKey,
    confirmKey
  };
}

function computeHandshakeConfirmTag({ confirmKey, routeId, sessionId, clientEphemeralPubKey, targetNodePubKey, role }) {
  const ck = decodeRaw32(confirmKey, "confirmKey");
  const routeHex = normalizeRouteIdBuf(routeId).toString("hex");
  const cPubHex = decodeRaw32(clientEphemeralPubKey, "clientEphemeralPubKey").toString("hex");
  const nPubHex = decodeRaw32(targetNodePubKey, "targetNodePubKey").toString("hex");
  const label = role === "client" ? "client-confirm" : "node-ready";
  const msg = label + ":" + routeHex + ":" + String(sessionId) + ":" + cPubHex + ":" + nPubHex;
  return crypto.createHmac("sha256", ck).update(msg, "utf8").digest("hex");
}

function verifyHandshakeConfirmTag(params, expectedHex) {
  if (typeof expectedHex !== "string" || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const computed = computeHandshakeConfirmTag(params);
  return safeEqualHex(computed, expectedHex);
}

// ============================================================================
// Ed25519 RelaySessionGrant Signing & Verification (Anti-MITM Binding)
// ============================================================================

function generateEd25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    publicKey,
    privateKey,
    publicKeyPem,
    privateKeyPem,
    publicKeyRawHex: spki.subarray(spki.length - 32).toString("hex"),
    privateKeyRawHex: pkcs8.subarray(pkcs8.length - 32).toString("hex")
  };
}

function loadEd25519PublicKey(keyInput) {
  if (!keyInput) return null;
  if (keyInput instanceof crypto.KeyObject) {
    return keyInput.asymmetricKeyType === "ed25519" ? keyInput : null;
  }
  if (Buffer.isBuffer(keyInput) && keyInput.length === 32) {
    return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, keyInput]), format: "der", type: "spki" });
  }
  if (typeof keyInput === "string") {
    const s = keyInput.trim();
    if (s.includes("-----BEGIN")) {
      const k = crypto.createPublicKey({ key: s.replace(/\\n/g, "\n"), format: "pem" });
      return k.asymmetricKeyType === "ed25519" ? k : null;
    }
    if (/^[0-9a-fA-F]{64}$/.test(s)) {
      return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(s, "hex")]), format: "der", type: "spki" });
    }
  }
  if (typeof keyInput === "object" && keyInput.kty === "OKP" && keyInput.crv === "Ed25519" && keyInput.x) {
    return crypto.createPublicKey({ key: keyInput, format: "jwk" });
  }
  return null;
}

function loadEd25519PrivateKey(keyInput) {
  if (!keyInput) return null;
  if (keyInput instanceof crypto.KeyObject) {
    return keyInput.asymmetricKeyType === "ed25519" ? keyInput : null;
  }
  if (Buffer.isBuffer(keyInput) && keyInput.length === 32) {
    return crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, keyInput]), format: "der", type: "pkcs8" });
  }
  if (typeof keyInput === "string") {
    const s = keyInput.trim();
    if (s.includes("-----BEGIN")) {
      const k = crypto.createPrivateKey({ key: s.replace(/\\n/g, "\n"), format: "pem" });
      return k.asymmetricKeyType === "ed25519" ? k : null;
    }
    if (/^[0-9a-fA-F]{64}$/.test(s)) {
      return crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(s, "hex")]), format: "der", type: "pkcs8" });
    }
  }
  return null;
}

function signRelaySessionGrant(claimsInput, privateKeyInput, opts) {
  const privKey = loadEd25519PrivateKey(privateKeyInput);
  if (!privKey) throw new Error("Valid Ed25519 private key required to sign RelaySessionGrant");
  const o = opts || {};
  const nowSec = o.nowSec !== undefined ? Math.floor(Number(o.nowSec)) : Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(5, Math.min(MAX_GRANT_TTL_SEC, Math.floor(Number(o.ttlSec || DEFAULT_GRANT_TTL_SEC))));

  const routeId = normalizeRouteIdBuf(claimsInput.routeId).toString("hex");
  const clientEphemeralPubKey = decodeRaw32(claimsInput.clientEphemeralPubKey, "clientEphemeralPubKey").toString("hex");
  const targetNodePubKey = decodeRaw32(claimsInput.targetNodePubKey, "targetNodePubKey").toString("hex");
  const db = Number(claimsInput.db ?? 0);
  if (!Number.isInteger(db) || db < 0 || db > 31) throw new Error("grant.db must be an integer 0..31");

  const allowedDbs = Array.isArray(claimsInput.allowedDbs) && claimsInput.allowedDbs.length
    ? Array.from(new Set(claimsInput.allowedDbs.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 31))).sort((a, b) => a - b)
    : [db];
  const permissions = claimsInput.permissions === "readonly" ? "readonly" : "readwrite";
  const relayPolicy = ["auto", "official_only", "strict_two_hop"].includes(claimsInput.relayPolicy) ? claimsInput.relayPolicy : "auto";

  const grant = {
    iss: String(o.issuer || DEFAULT_GRANT_ISSUER),
    aud: String(o.audience || DEFAULT_GRANT_AUDIENCE),
    jti: String(claimsInput.jti || ("mg_" + crypto.randomBytes(12).toString("hex"))),
    sessionId: String(claimsInput.sessionId || "").trim(),
    routeId,
    clientEphemeralPubKey,
    targetNodePubKey,
    db,
    allowedDbs,
    permissions,
    keyPrefix: String(claimsInput.keyPrefix || ""),
    rateLimitPerMin: Math.max(60, Math.floor(Number(claimsInput.rateLimitPerMin || 3000))),
    relayId: String(claimsInput.relayId || "hub"),
    relayPolicy,
    epoch: Math.max(1, Math.min(0xffffff, Math.floor(Number(claimsInput.epoch || 1)))),
    iat: claimsInput.iat !== undefined ? Math.floor(Number(claimsInput.iat)) : nowSec,
    exp: claimsInput.exp !== undefined ? Math.floor(Number(claimsInput.exp)) : (nowSec + ttlSec)
  };
  if (!grant.sessionId) throw new Error("grant.sessionId is required");
  if (claimsInput.exitRelayId) grant.exitRelayId = String(claimsInput.exitRelayId);
  if (claimsInput.exitRouteId) grant.exitRouteId = normalizeRouteIdBuf(claimsInput.exitRouteId).toString("hex");
  if (claimsInput.clientDtlsFingerprint) {
    const cfp = normalizeDtlsFingerprint(claimsInput.clientDtlsFingerprint);
    if (cfp) grant.clientDtlsFingerprint = cfp;
  }
  if (claimsInput.targetDtlsFingerprint) {
    const nfp = normalizeDtlsFingerprint(claimsInput.targetDtlsFingerprint);
    if (nfp) grant.targetDtlsFingerprint = nfp;
  }

  const signingInput = Buffer.from(GRANT_DOMAIN_PREFIX + canonicalJson(grant), "utf8");
  const sig = crypto.sign(null, signingInput, privKey);
  return {
    grant,
    signature: sig.toString("base64url"),
    canonical: canonicalJson(grant),
    expiresAt: new Date(grant.exp * 1000).toISOString()
  };
}

function verifyRelaySessionGrant(grant, signatureB64Url, publicKeyInput, opts) {
  const o = opts || {};
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) {
    return { ok: false, code: "GRANT_INVALID", error: "Grant must be an object" };
  }
  const pubKey = loadEd25519PublicKey(publicKeyInput);
  if (!pubKey) return { ok: false, code: "NO_HUB_KEY", error: "No valid Ed25519 Hub public key configured" };

  if (typeof signatureB64Url !== "string" || !/^[A-Za-z0-9_-]+$/.test(signatureB64Url)) {
    return { ok: false, code: "SIG_MALFORMED", error: "Malformed Ed25519 grant signature" };
  }
  const sigBuf = Buffer.from(signatureB64Url, "base64url");
  if (sigBuf.length !== 64) {
    return { ok: false, code: "SIG_LENGTH", error: "Invalid Ed25519 signature length" };
  }

  let verified = false;
  try {
    const signingInput = Buffer.from(GRANT_DOMAIN_PREFIX + canonicalJson(grant), "utf8");
    verified = crypto.verify(null, signingInput, pubKey, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) {
    return { ok: false, code: "MITM_BAD_SIGNATURE", error: "RelaySessionGrant Ed25519 signature verification failed" };
  }

  const expectedIss = o.issuer !== undefined ? String(o.issuer) : DEFAULT_GRANT_ISSUER;
  const expectedAud = o.audience !== undefined ? String(o.audience) : DEFAULT_GRANT_AUDIENCE;
  if (expectedIss && grant.iss !== expectedIss) return { ok: false, code: "BAD_ISSUER", error: "Invalid grant issuer" };
  if (expectedAud && grant.aud !== expectedAud) return { ok: false, code: "BAD_AUDIENCE", error: "Invalid grant audience" };

  if (!grant.sessionId || !grant.routeId || !grant.clientEphemeralPubKey || !grant.targetNodePubKey) {
    return { ok: false, code: "MISSING_BINDING", error: "Grant missing required cryptographic binding fields" };
  }

  const nowSec = o.nowSec !== undefined ? Number(o.nowSec) : Math.floor(Date.now() / 1000);
  const skewSec = o.clockSkewSec !== undefined ? Math.max(0, Number(o.clockSkewSec)) : 5;
  if (typeof grant.exp !== "number" || !Number.isFinite(grant.exp) || typeof grant.iat !== "number" || !Number.isFinite(grant.iat)) {
    return { ok: false, code: "BAD_TIMESTAMPS", error: "Grant missing valid iat/exp" };
  }
  if (nowSec >= grant.exp + skewSec) return { ok: false, code: "GRANT_EXPIRED", error: "RelaySessionGrant expired" };
  if (grant.iat > nowSec + skewSec) return { ok: false, code: "GRANT_NOT_YET_VALID", error: "RelaySessionGrant not yet valid" };
  if (grant.exp - grant.iat > MAX_GRANT_TTL_SEC + 5) {
    return { ok: false, code: "GRANT_TTL_TOO_LONG", error: "RelaySessionGrant TTL exceeds maximum allowed 30s" };
  }

  if (o.expectedRouteId && !safeEqualHex(grant.routeId, o.expectedRouteId)) {
    return { ok: false, code: "MITM_ROUTE_MISMATCH", error: "Grant routeId does not match tunnel routeId" };
  }
  if (o.expectedClientPubKey) {
    const expHex = decodeRaw32(o.expectedClientPubKey, "expectedClientPubKey").toString("hex");
    if (!safeEqualHex(grant.clientEphemeralPubKey, expHex)) {
      return { ok: false, code: "MITM_CLIENT_KEY_SWAP", error: "Client ephemeral public key does not match Hub-signed grant (MITM blocked)" };
    }
  }
  if (o.expectedNodePubKey) {
    const expHex = decodeRaw32(o.expectedNodePubKey, "expectedNodePubKey").toString("hex");
    if (!safeEqualHex(grant.targetNodePubKey, expHex)) {
      return { ok: false, code: "MITM_NODE_KEY_SWAP", error: "Target node public key does not match Hub-signed grant (MITM blocked)" };
    }
  }
  if (o.usedJtis && grant.jti) {
    if (o.usedJtis.has(grant.jti)) {
      return { ok: false, code: "REPLAY_JTI", error: "RelaySessionGrant jti already consumed" };
    }
    o.usedJtis.add(grant.jti);
    if (o.usedJtis.size > 50000) {
      const oldest = o.usedJtis.values().next().value;
      if (oldest !== undefined) o.usedJtis.delete(oldest);
    }
  }

  return { ok: true, grant };
}

// ============================================================================
// Traffic-Analysis Padding (256B / 1KB / 4KB / 16KB + 4KB increments)
// ============================================================================

function selectPaddingBucket(totalLen) {
  for (const b of PADDING_BUCKETS) {
    if (totalLen <= b) return b;
  }
  return Math.ceil(totalLen / LARGE_FRAME_STEP) * LARGE_FRAME_STEP;
}

function padPayload(rawPayload, opts) {
  const payload = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(String(rawPayload), "utf8");
  if (payload.length > MAX_FRAME_PLAINTEXT_BYTES) {
    throw new Error("Mesh plaintext exceeds max frame size (" + MAX_FRAME_PLAINTEXT_BYTES + " bytes)");
  }
  const minLen = 4 + payload.length;
  const bucketSize = selectPaddingBucket(minLen);
  const out = Buffer.allocUnsafe(bucketSize);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  const padLen = bucketSize - minLen;
  if (padLen > 0) {
    if (opts && opts.deterministicZeroPad) {
      out.fill(0, minLen, bucketSize);
    } else {
      crypto.randomFillSync(out, minLen, padLen);
    }
  }
  return out;
}

function unpadPayload(paddedBuf) {
  const buf = Buffer.isBuffer(paddedBuf) ? paddedBuf : Buffer.from(paddedBuf);
  if (buf.length < 4) throw new Error("Truncated padded mesh payload");
  const len = buf.readUInt32BE(0);
  if (len > MAX_FRAME_PLAINTEXT_BYTES || 4 + len > buf.length) {
    throw new Error("Invalid padded mesh payload length: " + len);
  }
  return Buffer.from(buf.subarray(4, 4 + len));
}

// ============================================================================
// Deterministic 12-byte Nonce, AAD, AES-256-GCM Binary Wire Framing
// ============================================================================

function buildNonce(direction, epoch, seqNo) {
  const dirByte = directionToByte(direction);
  const ep = Math.floor(Number(epoch));
  if (!Number.isInteger(ep) || ep < 0 || ep > 0xffffff) {
    throw new Error("epoch must be integer in 0..16777215");
  }
  const seqBig = typeof seqNo === "bigint" ? seqNo : BigInt(seqNo);
  if (seqBig <= 0n || seqBig > 0xffffffffffffffffn) {
    throw new Error("seqNo must be a positive uint64");
  }
  const nonce = Buffer.allocUnsafe(NONCE_BYTES);
  nonce[0] = dirByte;
  nonce[1] = (ep >>> 16) & 0xff;
  nonce[2] = (ep >>> 8) & 0xff;
  nonce[3] = ep & 0xff;
  nonce.writeBigUInt64BE(seqBig, 4);
  return nonce;
}

function buildAad(routeId, direction, seqNo, clientEphemeralPubKeyHex) {
  const routeHex = normalizeRouteIdBuf(routeId).toString("hex");
  const dirLabel = directionToLabel(direction);
  const seqStr = (typeof seqNo === "bigint" ? seqNo : BigInt(seqNo)).toString(10);
  const base = "RRM1|" + routeHex + "|" + dirLabel + "|" + seqStr;
  if (clientEphemeralPubKeyHex) {
    return Buffer.from(base + "|" + String(clientEphemeralPubKeyHex).toLowerCase(), "utf8");
  }
  return Buffer.from(base, "utf8");
}

function parseFrameHeader(frameBuf) {
  const buf = Buffer.isBuffer(frameBuf) ? frameBuf : Buffer.from(frameBuf);
  if (buf.length < HEADER_BYTES) {
    throw new Error("Frame too short (" + buf.length + " bytes)");
  }
  if (!safeEqualBytes(buf.subarray(0, 4), MAGIC)) {
    throw new Error("Invalid mesh frame magic (forged/non-RRM1 frame)");
  }
  const version = buf[4];
  if (version !== VERSION) {
    throw new Error("Unsupported mesh frame version: " + version);
  }
  const flags = buf[5];
  if (flags < FLAG_DATA || flags > FLAG_CLOSE) {
    throw new Error("Invalid mesh frame flags: " + flags);
  }
  const routeIdBuf = buf.subarray(6, 22);
  const routeId = routeIdBuf.toString("hex");
  const dirByte = buf[22];
  if (dirByte !== DIR_C2N && dirByte !== DIR_N2C) {
    throw new Error("Invalid mesh frame direction byte: " + dirByte);
  }
  const epoch = (buf[23] << 16) | (buf[24] << 8) | buf[25];
  const seqNo = buf.readBigUInt64BE(26);
  const tag = buf.subarray(34, 50);

  let clientEphemeralPubKey = null;
  let ciphertextOffset = HEADER_BYTES;
  if (flags === FLAG_HANDSHAKE) {
    if (buf.length < HEADER_BYTES + X25519_KEY_BYTES + PADDING_BUCKETS[0]) {
      throw new Error("Handshake frame truncated");
    }
    clientEphemeralPubKey = buf.subarray(HEADER_BYTES, HEADER_BYTES + X25519_KEY_BYTES).toString("hex");
    ciphertextOffset = HEADER_BYTES + X25519_KEY_BYTES;
  }
  const ciphertext = buf.subarray(ciphertextOffset);
  if (ciphertext.length === 0) {
    throw new Error("Empty mesh frame ciphertext");
  }

  return {
    version,
    flags,
    routeId,
    dirByte,
    direction: dirByte === DIR_C2N ? "c2n" : "n2c",
    epoch,
    seqNo,
    tag,
    clientEphemeralPubKey,
    ciphertext
  };
}

function peekRouteId(frameBuf) {
  const buf = Buffer.isBuffer(frameBuf) ? frameBuf : Buffer.from(frameBuf);
  if (buf.length < HEADER_BYTES) return null;
  if (buf[0] !== MAGIC[0] || buf[1] !== MAGIC[1] || buf[2] !== MAGIC[2] || buf[3] !== MAGIC[3]) return null;
  if (buf[4] !== VERSION) return null;
  return buf.subarray(6, 22).toString("hex");
}

function encryptFrame({ key, routeId, direction, epoch, seqNo, plaintext, flags, clientEphemeralPubKey, deterministicZeroPad }) {
  const keyBuf = decodeRaw32(key, "AES-256-GCM key");
  const routeBuf = normalizeRouteIdBuf(routeId);
  const routeHex = routeBuf.toString("hex");
  const dirByte = directionToByte(direction);
  const ep = epoch !== undefined ? Math.floor(Number(epoch)) : 1;
  const seqBig = typeof seqNo === "bigint" ? seqNo : BigInt(seqNo);
  const flagByte = flags !== undefined ? flags : FLAG_DATA;

  let clientPubBuf = null;
  let clientPubHex = null;
  if (flagByte === FLAG_HANDSHAKE) {
    if (!clientEphemeralPubKey) throw new Error("clientEphemeralPubKey required for FLAG_HANDSHAKE frame");
    clientPubBuf = decodeRaw32(clientEphemeralPubKey, "clientEphemeralPubKey");
    clientPubHex = clientPubBuf.toString("hex");
  }

  const nonce = buildNonce(dirByte, ep, seqBig);
  const aad = buildAad(routeHex, dirByte, seqBig, clientPubHex);
  const padded = padPayload(plaintext, { deterministicZeroPad: Boolean(deterministicZeroPad) });

  const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(padded), cipher.final()]);
  const tag = cipher.getAuthTag();

  const header = Buffer.allocUnsafe(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header[4] = VERSION;
  header[5] = flagByte;
  routeBuf.copy(header, 6);
  header[22] = dirByte;
  header[23] = (ep >>> 16) & 0xff;
  header[24] = (ep >>> 8) & 0xff;
  header[25] = ep & 0xff;
  header.writeBigUInt64BE(seqBig, 26);
  tag.copy(header, 34);

  return clientPubBuf ? Buffer.concat([header, clientPubBuf, ct]) : Buffer.concat([header, ct]);
}

function decryptFrame({ key, frame, expectedRouteId, expectedDirection, expectedEpoch, lastAcceptedSeqNo }) {
  const keyBuf = decodeRaw32(key, "AES-256-GCM key");
  const hdr = parseFrameHeader(frame);

  if (expectedRouteId && !safeEqualHex(hdr.routeId, expectedRouteId)) {
    throw Object.assign(new Error("Route ID mismatch in mesh frame"), { code: "ROUTE_MISMATCH" });
  }
  if (expectedDirection !== undefined && hdr.dirByte !== directionToByte(expectedDirection)) {
    throw Object.assign(new Error("Direction mismatch in mesh frame"), { code: "DIRECTION_MISMATCH" });
  }
  if (expectedEpoch !== undefined && hdr.epoch !== Math.floor(Number(expectedEpoch))) {
    throw Object.assign(new Error("Epoch mismatch in mesh frame"), { code: "EPOCH_MISMATCH" });
  }
  if (lastAcceptedSeqNo !== undefined && lastAcceptedSeqNo !== null) {
    const prev = typeof lastAcceptedSeqNo === "bigint" ? lastAcceptedSeqNo : BigInt(lastAcceptedSeqNo);
    if (hdr.seqNo <= prev) {
      throw Object.assign(new Error("Replay/reorder detected: seqNo=" + hdr.seqNo.toString() + " <= lastAccepted=" + prev.toString()), { code: "REPLAY_DETECTED" });
    }
  }

  const nonce = buildNonce(hdr.dirByte, hdr.epoch, hdr.seqNo);
  const aad = buildAad(hdr.routeId, hdr.dirByte, hdr.seqNo, hdr.clientEphemeralPubKey);

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(hdr.tag);
    const padded = Buffer.concat([decipher.update(hdr.ciphertext), decipher.final()]);
    const plaintext = unpadPayload(padded);
    return { header: hdr, plaintext };
  } catch (err) {
    throw Object.assign(new Error("AES-256-GCM authentication failed (tampered or forged frame)"), {
      code: "GCM_AUTH_FAIL",
      cause: err
    });
  }
}

// ============================================================================
// Stateful MeshSession Wrapper (strict monotonic send & recv counters)
// ============================================================================

class MeshSession {
  constructor({ role, routeId, sessionId, sharedSecret, epoch = 1, keys = null, deterministicZeroPad = false }) {
    if (role !== "client" && role !== "node") throw new Error("MeshSession role must be 'client' or 'node'");
    this.role = role;
    this.routeId = normalizeRouteIdBuf(routeId).toString("hex");
    this.sessionId = String(sessionId);
    this.epoch = Math.max(1, Math.min(0xffffff, Math.floor(Number(epoch || 1))));
    this.deterministicZeroPad = Boolean(deterministicZeroPad);

    const derived = keys || deriveSessionKeys({ sharedSecret, routeId: this.routeId, sessionId: this.sessionId });
    this.c2nKey = derived.c2nKey;
    this.n2cKey = derived.n2cKey;
    this.confirmKey = derived.confirmKey;

    this.sendDir = role === "client" ? DIR_C2N : DIR_N2C;
    this.recvDir = role === "client" ? DIR_N2C : DIR_C2N;
    this.sendKey = role === "client" ? this.c2nKey : this.n2cKey;
    this.recvKey = role === "client" ? this.n2cKey : this.c2nKey;

    this.sendSeqNo = 0n;
    this.lastAcceptedSeqNo = 0n;
    this.closed = false;
  }

  encryptJson(obj, opts) {
    if (this.closed) throw new Error("MeshSession is closed");
    this.sendSeqNo += 1n;
    const o = opts || {};
    const buf = Buffer.from(JSON.stringify(obj), "utf8");
    return encryptFrame({
      key: this.sendKey,
      routeId: this.routeId,
      direction: this.sendDir,
      epoch: this.epoch,
      seqNo: this.sendSeqNo,
      plaintext: buf,
      flags: o.flags !== undefined ? o.flags : FLAG_DATA,
      clientEphemeralPubKey: o.clientEphemeralPubKey,
      deterministicZeroPad: o.deterministicZeroPad !== undefined ? o.deterministicZeroPad : this.deterministicZeroPad
    });
  }

  encryptRaw(buf, opts) {
    if (this.closed) throw new Error("MeshSession is closed");
    this.sendSeqNo += 1n;
    const o = opts || {};
    return encryptFrame({
      key: this.sendKey,
      routeId: this.routeId,
      direction: this.sendDir,
      epoch: this.epoch,
      seqNo: this.sendSeqNo,
      plaintext: buf,
      flags: o.flags !== undefined ? o.flags : FLAG_DATA,
      clientEphemeralPubKey: o.clientEphemeralPubKey,
      deterministicZeroPad: o.deterministicZeroPad !== undefined ? o.deterministicZeroPad : this.deterministicZeroPad
    });
  }

  decryptFrame(frame) {
    if (this.closed) throw Object.assign(new Error("MeshSession is closed"), { code: "SESSION_CLOSED" });
    const out = decryptFrame({
      key: this.recvKey,
      frame,
      expectedRouteId: this.routeId,
      expectedDirection: this.recvDir,
      expectedEpoch: this.epoch,
      lastAcceptedSeqNo: this.lastAcceptedSeqNo
    });
    // Only advance watermark AFTER authenticated decryption succeeds!
    this.lastAcceptedSeqNo = out.header.seqNo;
    return out;
  }

  decryptJson(frame) {
    const out = this.decryptFrame(frame);
    let parsed;
    try {
      parsed = JSON.parse(out.plaintext.toString("utf8"));
    } catch {
      throw Object.assign(new Error("Decrypted mesh frame contains invalid JSON"), { code: "BAD_JSON" });
    }
    return { header: out.header, payload: parsed };
  }

  close() {
    this.closed = true;
    this.c2nKey.fill(0);
    this.n2cKey.fill(0);
    this.confirmKey.fill(0);
  }
}

// ============================================================================
// Signed Integrity Violation Report (Node -> Main Hub Control Plane)
// ============================================================================

function signIntegrityViolation(report, secretOrEd25519PrivKey) {
  const payload = {
    type: "relay_integrity_violation",
    relayId: String(report.relayId || ""),
    routeId: String(report.routeId || ""),
    sessionId: String(report.sessionId || ""),
    nodeId: String(report.nodeId || ""),
    reason: String(report.reason || "GCM_AUTH_FAIL").slice(0, 64),
    detail: String(report.detail || "").slice(0, 200),
    seqNo: report.seqNo !== undefined && report.seqNo !== null ? String(report.seqNo) : "",
    ts: Number(report.ts || Date.now())
  };
  const signingBytes = Buffer.from(VIOLATION_DOMAIN_PREFIX + canonicalJson(payload), "utf8");
  const edPriv = loadEd25519PrivateKey(secretOrEd25519PrivKey);
  if (edPriv) {
    return {
      ...payload,
      sigAlg: "ed25519",
      signature: crypto.sign(null, signingBytes, edPriv).toString("base64url")
    };
  }
  const secretStr = String(secretOrEd25519PrivKey || "");
  if (!secretStr) throw new Error("Signing secret or Ed25519 key required for integrity violation report");
  return {
    ...payload,
    sigAlg: "hmac-sha256",
    signature: crypto.createHmac("sha256", secretStr).update(signingBytes).digest("hex")
  };
}

function verifyIntegrityViolation(report, secretOrEd25519PubKey) {
  if (!report || typeof report !== "object" || report.type !== "relay_integrity_violation") return false;
  if (typeof report.signature !== "string" || !report.signature) return false;
  const payload = {
    type: "relay_integrity_violation",
    relayId: String(report.relayId || ""),
    routeId: String(report.routeId || ""),
    sessionId: String(report.sessionId || ""),
    nodeId: String(report.nodeId || ""),
    reason: String(report.reason || "GCM_AUTH_FAIL").slice(0, 64),
    detail: String(report.detail || "").slice(0, 200),
    seqNo: report.seqNo !== undefined && report.seqNo !== null ? String(report.seqNo) : "",
    ts: Number(report.ts || 0)
  };
  const signingBytes = Buffer.from(VIOLATION_DOMAIN_PREFIX + canonicalJson(payload), "utf8");
  if (report.sigAlg === "ed25519") {
    const pub = loadEd25519PublicKey(secretOrEd25519PubKey);
    if (!pub) return false;
    try {
      const sigBuf = Buffer.from(report.signature, "base64url");
      if (sigBuf.length !== 64) return false;
      return crypto.verify(null, signingBytes, pub, sigBuf);
    } catch {
      return false;
    }
  }
  if (report.sigAlg === "hmac-sha256") {
    const secretStr = String(secretOrEd25519PubKey || "");
    if (!secretStr) return false;
    const expected = crypto.createHmac("sha256", secretStr).update(signingBytes).digest("hex");
    return safeEqualHex(expected, report.signature);
  }
  return false;
}

function normalizeDtlsFingerprint(raw) {
  if (!raw || typeof raw !== "string") return "";
  const cleaned = raw.trim().replace(/^sha-256\s+/i, "").toLowerCase();
  if (!/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/.test(cleaned)) return "";
  return cleaned;
}

function extractDtlsFingerprintFromSdp(sdp) {
  if (!sdp || typeof sdp !== "string") return "";
  const m = sdp.match(/^a=fingerprint:sha-256\s+([0-9a-fA-F:]{95})\s*$/m);
  return m ? normalizeDtlsFingerprint(m[1]) : "";
}

function signWebRtcSignalEnvelope(input, privateKeyInput, opts) {
  const privKey = loadEd25519PrivateKey(privateKeyInput);
  if (!privKey) throw new Error("Valid Ed25519 private key required to sign WebRTC signaling envelope");
  const o = opts || {};
  const nowSec = o.nowSec !== undefined ? Math.floor(Number(o.nowSec)) : Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(5, Math.min(WEBRTC_SIGNAL_TTL_SEC, Math.floor(Number(o.ttlSec || WEBRTC_SIGNAL_TTL_SEC))));
  const sdpStr = typeof input.sdp === "string" ? input.sdp : "";
  const sdpSha256 = sdpStr ? crypto.createHash("sha256").update(sdpStr, "utf8").digest("hex") : "";
  const dtlsFingerprint = normalizeDtlsFingerprint(input.dtlsFingerprint || extractDtlsFingerprintFromSdp(sdpStr));
  const envelope = {
    type: String(input.type || ""),
    sessionId: String(input.sessionId || ""),
    routeId: String(input.routeId || ""),
    from: String(input.from || ""),
    dtlsFingerprint,
    sdpSha256,
    iat: nowSec,
    exp: nowSec + ttlSec
  };
  const signingBytes = Buffer.from(WEBRTC_SIGNAL_DOMAIN_PREFIX + canonicalJson(envelope), "utf8");
  const signature = crypto.sign(null, signingBytes, privKey).toString("base64url");
  return { envelope, signature };
}

function verifyWebRtcSignalEnvelope(envelope, signatureB64Url, publicKeyInput, opts) {
  const o = opts || {};
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return { ok: false, code: "ENVELOPE_INVALID", error: "Missing signaling envelope" };
  }
  const pubKey = loadEd25519PublicKey(publicKeyInput);
  if (!pubKey) return { ok: false, code: "NO_HUB_KEY", error: "No Ed25519 Hub public key" };
  if (typeof signatureB64Url !== "string" || !/^[A-Za-z0-9_-]+$/.test(signatureB64Url)) {
    return { ok: false, code: "SIG_MALFORMED", error: "Malformed signaling signature" };
  }
  const sigBuf = Buffer.from(signatureB64Url, "base64url");
  if (sigBuf.length !== 64) return { ok: false, code: "SIG_LENGTH", error: "Invalid signaling signature length" };
  let valid = false;
  try {
    const signingBytes = Buffer.from(WEBRTC_SIGNAL_DOMAIN_PREFIX + canonicalJson(envelope), "utf8");
    valid = crypto.verify(null, signingBytes, pubKey, sigBuf);
  } catch { valid = false; }
  if (!valid) return { ok: false, code: "MITM_BAD_SIGNAL_SIG", error: "WebRTC signaling envelope signature failed" };

  const nowSec = o.nowSec !== undefined ? Number(o.nowSec) : Math.floor(Date.now() / 1000);
  const skew = o.clockSkewSec !== undefined ? Math.max(0, Number(o.clockSkewSec)) : 2;
  if (typeof envelope.exp !== "number" || nowSec > envelope.exp + skew) {
    return { ok: false, code: "SIGNAL_EXPIRED", error: "WebRTC signaling envelope expired (>15s TTL)" };
  }
  if (o.expectedSessionId && envelope.sessionId !== String(o.expectedSessionId)) {
    return { ok: false, code: "SESSION_MISMATCH", error: "WebRTC signaling sessionId mismatch" };
  }
  if (o.sdp !== undefined && typeof o.sdp === "string" && o.sdp.length > 0) {
    const sdpHash = crypto.createHash("sha256").update(o.sdp, "utf8").digest("hex");
    if (envelope.sdpSha256 && !safeEqualHex(envelope.sdpSha256, sdpHash)) {
      return { ok: false, code: "MITM_SDP_TAMPERED", error: "SDP payload hash does not match Hub-signed envelope" };
    }
    const sdpFp = extractDtlsFingerprintFromSdp(o.sdp);
    if (envelope.dtlsFingerprint && sdpFp && !safeEqualHex(envelope.dtlsFingerprint.replace(/:/g, ""), sdpFp.replace(/:/g, ""))) {
      return { ok: false, code: "MITM_DTLS_MISMATCH", error: "SDP DTLS fingerprint does not match Hub-signed envelope" };
    }
  }
  if (o.expectedFingerprint) {
    const expFp = normalizeDtlsFingerprint(o.expectedFingerprint);
    if (!expFp || !envelope.dtlsFingerprint || !safeEqualHex(expFp.replace(/:/g, ""), envelope.dtlsFingerprint.replace(/:/g, ""))) {
      return { ok: false, code: "MITM_DTLS_MISMATCH", error: "DTLS fingerprint does not match expected Hub-locked fingerprint" };
    }
  }
  return { ok: true, envelope };
}

module.exports = {
  MAGIC,
  VERSION,
  FLAG_DATA,
  FLAG_HANDSHAKE,
  FLAG_KEY_CONFIRM,
  FLAG_CLOSE,
  DIR_C2N,
  DIR_N2C,
  HEADER_BYTES,
  X25519_KEY_BYTES,
  ROUTE_ID_BYTES,
  TAG_BYTES,
  NONCE_BYTES,
  PADDING_BUCKETS,
  LARGE_FRAME_STEP,
  MAX_FRAME_PLAINTEXT_BYTES,
  MAX_WIRE_FRAME_BYTES,
  GRANT_DOMAIN_PREFIX,
  WEBRTC_SIGNAL_DOMAIN_PREFIX,
  WEBRTC_SIGNAL_TTL_SEC,
  DEFAULT_GRANT_ISSUER,
  DEFAULT_GRANT_AUDIENCE,
  DEFAULT_GRANT_TTL_SEC,
  MAX_GRANT_TTL_SEC,
  canonicalJson,
  safeEqualBytes,
  safeEqualHex,
  generateRouteId,
  decodeRaw32,
  generateX25519KeyPair,
  x25519PublicKeyFromPrivate,
  computeX25519SharedSecret,
  hkdfSha256,
  deriveSessionKeys,
  computeHandshakeConfirmTag,
  verifyHandshakeConfirmTag,
  generateEd25519KeyPair,
  loadEd25519PublicKey,
  loadEd25519PrivateKey,
  signRelaySessionGrant,
  verifyRelaySessionGrant,
  normalizeDtlsFingerprint,
  extractDtlsFingerprintFromSdp,
  signWebRtcSignalEnvelope,
  verifyWebRtcSignalEnvelope,
  selectPaddingBucket,
  padPayload,
  unpadPayload,
  buildNonce,
  buildAad,
  parseFrameHeader,
  peekRouteId,
  encryptFrame,
  decryptFrame,
  MeshSession,
  signIntegrityViolation,
  verifyIntegrityViolation
};
