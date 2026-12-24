"use strict";

// v111 security attack audit regressions. Owner-authorized local tests only.
process.env.HUB_ENCRYPTION_KEY = process.env.HUB_ENCRYPTION_KEY || "test-encryption-key-at-least-32-chars-long";
process.env.HUB_TOKEN_PEPPER = process.env.HUB_TOKEN_PEPPER || "test-token-pepper-at-least-32-chars-long-x";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");

const {
  isPrivateOrReservedIp, assertSafeMongoUri, assertSafeWebhookUrl,
  encryptSecret, decryptSecret, isLegacyCiphertext,
  signStatePayload, verifyStatePayload, getBaseUrl, extractClientIp,
  getCandidateTokenHashes, hmacTokenHash, sha256
} = require("../src/utils/crypto");
const relay = require("../src/relay");
const { sanitizeAnnouncementLink } = require("../src/admin-vault-orchestrator");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const fakeLookup = async () => [{ address: "8.8.8.8", family: 4 }];

test("SSRF: IPv6 mapped/NAT64/link-local/doc ranges are private", () => {
  for (const ip of [
    "::ffff:7f00:1", "0:0:0:0:0:ffff:127.0.0.1", "::ffff:169.254.169.254",
    "fe80::1", "fe81::1", "febf::1", "fd00:ec2::254", "fc00::1",
    "64:ff9b::a9fe:a9fe", "2001:db8::1", "2002:7f00:1::", "::1", "::",
    "192.0.0.1", "198.18.0.1", "100.64.0.1", "169.254.169.254", "10.0.0.5"
  ]) assert.equal(isPrivateOrReservedIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateOrReservedIp(ip), false, ip);
  }
});

test("SSRF: webhook IPv6 literals parsed, mapped loopback blocked, public allowed", async () => {
  await assert.rejects(() => assertSafeWebhookUrl("https://[::ffff:7f00:1]/x"), /private|reserved/i);
  await assert.rejects(() => assertSafeWebhookUrl("https://[fe80::1]/x"), /private|reserved/i);
  assert.equal(await assertSafeWebhookUrl("https://[2606:4700:4700::1111]/x"), "https://[2606:4700:4700::1111]/x");
});

test("SSRF: Mongo URI proxy/file/insecure options blocked, safe options allowed", async () => {
  for (const uri of [
    "mongodb://8.8.8.8/db?proxyHost=169.254.169.254&proxyPort=80",
    "mongodb://8.8.8.8/db?tlsCAFile=/etc/passwd",
    "mongodb://8.8.8.8/db?tlsInsecure=true",
    "mongodb://8.8.8.8/db?serverSelectionTimeoutMS=999999999",
    "mongodb://[::ffff:7f00:1]/db"
  ]) await assert.rejects(() => assertSafeMongoUri(uri, fakeLookup), undefined, uri);
  assert.ok(await assertSafeMongoUri("mongodb://8.8.8.8/db?retryWrites=true&w=majority", fakeLookup));
  assert.ok(await assertSafeMongoUri("mongodb://[2606:4700:4700::1111]:27017/db", fakeLookup));
});

test("Crypto: v2 HKDF+AAD round-trip, cross-field transplant fails, legacy still reads", () => {
  const enc = encryptSecret("s3cret", "github-token");
  assert.ok(enc.includes(":v2:"));
  assert.equal(decryptSecret(enc, "github-token"), "s3cret");
  assert.equal(decryptSecret(enc, "mongo-uri"), null);
  const tampered = enc.slice(0, -2) + (enc.endsWith("00") ? "ff" : "00");
  assert.equal(decryptSecret(tampered, "github-token"), null);
  // Legacy v1-format ciphertext (raw SHA256 key, no AAD) must keep decrypting.
  const key = nodeCrypto.createHash("sha256").update(process.env.HUB_ENCRYPTION_KEY).digest();
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update("old-secret", "utf8"), cipher.final()]);
  const legacy = "v1:" + iv.toString("hex") + ":" + cipher.getAuthTag().toString("hex") + ":" + body.toString("hex");
  assert.equal(isLegacyCiphertext(legacy), true);
  assert.equal(decryptSecret(legacy, "github-token"), "old-secret");
});

test("OAuth state: signed payload verifies, tamper/unsigned rejected", () => {
  const signed = signStatePayload({ nonce: "n1", mode: "workflow", disclaimerAccepted: true });
  assert.equal(verifyStatePayload(signed).disclaimerAccepted, true);
  assert.equal(verifyStatePayload(signed + "x"), null);
  const unsigned = Buffer.from(JSON.stringify({ nonce: "n1", mode: "auth" })).toString("base64url");
  assert.equal(verifyStatePayload(unsigned), null);
});

test("Host/XFF: invalid host not reflected, TRUSTED_PROXY_HOPS=0 ignores XFF", () => {
  const prevAllowed = process.env.ALLOWED_HOSTS;
  const prevHops = process.env.TRUSTED_PROXY_HOPS;
  const prevBase = process.env.PUBLIC_BASE_URL;
  delete process.env.PUBLIC_BASE_URL;
  process.env.ALLOWED_HOSTS = "hub.example.com";
  assert.equal(getBaseUrl({ headers: { host: "evil.example", "x-forwarded-proto": "https" } }), "https://hub.example.com");
  assert.equal(getBaseUrl({ headers: { host: "hub.example.com", "x-forwarded-proto": "javascript" } }), "http://hub.example.com");
  process.env.TRUSTED_PROXY_HOPS = "0";
  assert.equal(
    extractClientIp({ headers: { "x-forwarded-for": "1.2.3.4" }, socket: { remoteAddress: "203.0.113.9" } }),
    "203.0.113.9"
  );
  if (prevAllowed === undefined) delete process.env.ALLOWED_HOSTS; else process.env.ALLOWED_HOSTS = prevAllowed;
  if (prevHops === undefined) delete process.env.TRUSTED_PROXY_HOPS; else process.env.TRUSTED_PROXY_HOPS = prevHops;
  if (prevBase !== undefined) process.env.PUBLIC_BASE_URL = prevBase;
});

test("Rate limit: pipeline cost accounting is all-or-nothing", () => {
  const key = "v111-cost-" + Date.now();
  // capacity for 3000/min = max(250, 500) = 500
  assert.equal(relay.checkTokenRateLimit(key, 3000, null, 500), true);
  assert.equal(relay.checkTokenRateLimit(key, 3000, null, 1), false);
  const key2 = "v111-cost2-" + Date.now();
  assert.equal(relay.checkTokenRateLimit(key2, 3000, null, 501), false);
  assert.equal(relay.checkTokenRateLimit(key2, 3000, null, 500), true);
});

test("Readonly: mutating commands blocked hub-side, reads allowed", () => {
  const ro = { isAdmin: false, role: "readonly" };
  for (const cmd of [["SET", "k", "v"], ["ZUNIONSTORE", "d", "1", "k"], ["SORT", "k", "STORE", "d"], ["PFMERGE", "d", "k"], ["GEOADD", "g", "1", "2", "m"], ["XTRIM", "s", "MAXLEN", "0"]]) {
    assert.equal(relay.isReadonlyForbidden(ro, cmd), true, cmd[0]);
  }
  for (const cmd of [["GET", "k"], ["SORT", "k"], ["ZRANGE", "k", "0", "9"]]) {
    assert.equal(relay.isReadonlyForbidden(ro, cmd), false, cmd[0]);
  }
  assert.equal(relay.isReadonlyForbidden({ isAdmin: false, role: "readwrite" }, ["SET", "k", "v"]), false);
});

test("IP allowlist: IPv6 CIDR + mapped IPv4", () => {
  assert.equal(relay.isIpAllowedForToken("2001:db8::5", ["2001:db8::/32"]), true);
  assert.equal(relay.isIpAllowedForToken("2001:db9::5", ["2001:db8::/32"]), false);
  assert.equal(relay.isIpAllowedForToken("::ffff:1.2.3.4", ["1.2.3.0/24"]), true);
  assert.equal(relay.isIpAllowedForToken("1.2.3.4", ["1.2.3.4/33"]), false);
});

test("Legacy token hashes: candidates include h2 + legacy sha256 for migration", () => {
  const raw = "rr_test_token_value";
  const candidates = getCandidateTokenHashes(raw);
  assert.ok(candidates.includes(hmacTokenHash(raw)));
  assert.ok(candidates.includes(sha256(raw)));
});

test("Announcement link scheme allowlist", () => {
  assert.equal(sanitizeAnnouncementLink("javascript:alert(1)"), "");
  assert.equal(sanitizeAnnouncementLink("data:text/html;base64,x"), "");
  assert.equal(sanitizeAnnouncementLink("//evil.example/x"), "");
  assert.equal(sanitizeAnnouncementLink("/console"), "/console");
  assert.ok(sanitizeAnnouncementLink("https://example.com/x").startsWith("https://example.com/"));
});

test("Static: revoked GitHub node cannot self-unrevoke", () => {
  const src = read("src/relay.js");
  assert.ok(!src.includes("revoked: false, deviceId"), "self-unrevoke update must be gone");
  assert.ok(src.includes("const blockedByRevoke = Boolean(nodeDoc && nodeDoc.revoked);"));
});

test("Static: OAuth disclaimer + verified-email + username-link guards", () => {
  const src = read("src/github-orchestrator.js");
  assert.ok(src.includes("disclaimer_required"));
  assert.ok(src.includes("Risk disclaimer must be accepted"));
  assert.ok(!src.includes("fallbackEmail"), "unverified profile email must not be used");
  assert.ok(src.includes("storedId === ghId"));
  assert.ok(src.includes("verifyStatePayload"));
});

test("Static: reset OTP atomic claim + per-account login bucket + proto strip", () => {
  const src = read("src/server.js");
  assert.ok(src.includes('"passwordReset.attempts": { $lt: 5 }'));
  assert.ok(src.includes("login_acct:"));
  assert.ok(src.includes('"__proto__"'));
  assert.ok(src.includes("redactErrorMessage"));
  assert.ok(src.includes("gatewayCost"));
});

test("Static: IDOR owner scoping present on registry/support/github/logs", () => {
  const registry = read("src/db-registry-orchestrator.js");
  assert.ok(/ownerId/.test(registry));
  const support = read("src/support-orchestrator.js");
  assert.ok(support.includes("isSupportAdmin") && support.includes("ownerId"));
  const github = read("src/github-orchestrator.js");
  assert.ok(github.includes("ownerId: req.user._id") || github.includes("ownerId: sess.user._id"));
});
