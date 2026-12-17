"use strict";

const fs = require("fs");
const net = require("net");
const dns = require("dns");
const https = require("https");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

// Strict RFC 3986 percent-encoding required by AWS Signature Version 4 (encodes ! ' ( ) *)
function encodeRfc3986(str) {
  return encodeURIComponent(String(str)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function isBlockedIpv4(ip4) {
  const p = String(ip4 || "").split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
  if (p[0] === 169 && p[1] === 254) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  if (p[0] === 192 && p[1] === 168) return true;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
  if (p[0] >= 224) return true; // multicast / reserved
  return false;
}

function extractMappedIpv4FromIpv6(ip6) {
  const h = String(ip6 || "").toLowerCase().trim();
  // Dotted IPv4-mapped IPv6: ::ffff:a.b.c.d (or 0:0:0:0:0:ffff:a.b.c.d)
  const mDot = h.match(/(?:^::ffff:|^0+:0+:0+:0+:0+:ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mDot) return mDot[1];
  // Hex IPv4-mapped IPv6: ::ffff:xxxx:yyyy
  const mHex = h.match(/(?:^::ffff:|^0+:0+:0+:0+:0+:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mHex) {
    const hi = parseInt(mHex[1], 16);
    const lo = parseInt(mHex[2], 16);
    return ((hi >> 8) & 255) + "." + (hi & 255) + "." + ((lo >> 8) & 255) + "." + (lo & 255);
  }
  return null;
}

function isBlockedS3Host(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase().trim();
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) return isBlockedIpv4(h);
  if (ipVer === 6) {
    if (h === "::1" || h === "::" || /^fe[89ab][0-9a-f]:/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h)) return true;
    const mapped4 = extractMappedIpv4FromIpv6(h);
    if (mapped4) return isBlockedIpv4(mapped4);
  }
  return false;
}

function assertSafeS3Endpoint(endpoint) {
  if (!/^https:\/\//i.test(String(endpoint || ""))) {
    throw new Error("Off-device backup endpoint must use https://");
  }
  let u;
  try { u = new URL(endpoint); } catch { throw new Error("Invalid off-device backup endpoint URL"); }
  if (u.username || u.password) throw new Error("Off-device backup endpoint must not embed credentials");
  if (isBlockedS3Host(u.hostname)) {
    throw new Error("Off-device backup endpoint cannot target localhost, private, or link-local metadata hosts");
  }
  return u;
}

// v3.8 P1: Strict fail-closed DNS validation + returns pinned safe IP on URL object to prevent TOCTOU DNS rebinding!
async function assertSafeS3EndpointResolved(endpoint, lookupFn) {
  const u = assertSafeS3Endpoint(endpoint);
  const cleanHost = u.hostname.replace(/^\[|\]$/g, "");
  const ipVer = net.isIP(cleanHost);
  if (ipVer) {
    u.resolvedAddress = cleanHost;
    u.resolvedFamily = ipVer;
    return u;
  }
  const doLookup = lookupFn || dns.promises.lookup;
  let records = [];
  try {
    const res = await doLookup(cleanHost, { all: true });
    records = Array.isArray(res) ? res : (res ? [res] : []);
  } catch (err) {
    throw new Error("DNS resolution failed for off-device backup endpoint: " + (err && err.message ? err.message : String(err)));
  }
  if (!records.length) {
    throw new Error("DNS resolution returned no addresses for off-device backup endpoint");
  }
  let firstSafe = null;
  for (const rec of records) {
    const addr = rec && rec.address ? rec.address : String(rec || "");
    if (!addr || isBlockedS3Host(addr)) {
      throw new Error("Off-device backup endpoint DNS resolved to blocked private/metadata IP: " + addr);
    }
    if (!firstSafe) {
      firstSafe = { address: addr, family: (rec && rec.family) || net.isIP(addr) || 4 };
    }
  }
  u.resolvedAddress = firstSafe.address;
  u.resolvedFamily = firstSafe.family;
  return u;
}

// Pinned-IP HTTPS transport: connects directly to the exact DNS-validated IP (eliminates DNS rebinding TOCTOU race) & blocks 3xx redirects!
function pinnedHttpsRequest(urlStr, opts, resolvedUrl) {
  const u = new URL(urlStr);
  const pinnedAddr = resolvedUrl && resolvedUrl.resolvedAddress;
  const pinnedFamily = (resolvedUrl && resolvedUrl.resolvedFamily) || 4;
  return new Promise((resolve, reject) => {
    const reqOpts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: opts.method || "GET",
      headers: opts.headers || {},
      servername: u.hostname,
      timeout: opts.timeoutMs || 30000
    };
    if (pinnedAddr) {
      reqOpts.lookup = (_host, _o, cb) => cb(null, pinnedAddr, pinnedFamily);
    }
    const req = https.request(reqOpts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.resume();
        return reject(new Error("Off-device backup endpoint redirect blocked (HTTP " + res.statusCode + ")"));
      }
      const chunks = [];
      let streamed = false;
      const headersWrapper = {
        get(name) { return res.headers[String(name || "").toLowerCase()] || null; }
      };
      const resp = {
        ok: res.statusCode >= 200 && res.statusCode < 300,
        status: res.statusCode,
        headers: headersWrapper,
        _nodeStream: res,
        async text() {
          if (streamed) return "";
          streamed = true;
          for await (const ch of res) chunks.push(ch);
          return Buffer.concat(chunks).toString("utf8");
        },
        async arrayBuffer() {
          if (streamed) return new ArrayBuffer(0);
          streamed = true;
          for await (const ch of res) chunks.push(ch);
          const b = Buffer.concat(chunks);
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        }
      };
      resolve(resp);
    });
    req.on("timeout", () => { req.destroy(new Error("Off-device backup HTTPS request timed out")); });
    req.on("error", reject);
    if (opts.bodyStream) {
      opts.bodyStream.on("error", (e) => req.destroy(e));
      opts.bodyStream.pipe(req);
    } else {
      req.end();
    }
  });
}

async function performSafeS3Request(urlStr, opts, cfg, fetchFn) {
  if (fetchFn) {
    if (cfg && cfg.lookupFn) await assertSafeS3EndpointResolved(cfg.endpoint, cfg.lookupFn);
    const fOpts = { method: opts.method, headers: opts.headers, redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs || 30000) };
    if (opts.bodyStream) { fOpts.body = opts.bodyStream; fOpts.duplex = "half"; }
    return fetchFn(urlStr, fOpts);
  }
  const resolved = await assertSafeS3EndpointResolved(cfg.endpoint, cfg.lookupFn);
  return pinnedHttpsRequest(urlStr, opts, resolved);
}

async function streamSha256File(filePath) {
  const hash = crypto.createHash("sha256");
  let bytes = 0;
  const rs = fs.createReadStream(filePath);
  rs.on("data", (chunk) => { bytes += chunk.length; });
  await pipeline(rs, hash);
  return { sha256: hash.digest("hex"), bytes };
}

function buildObjectUrl(cfg, key) {
  if (!cfg || !cfg.endpoint || !cfg.bucket) {
    throw new Error("Offsite S3 configuration missing endpoint or bucket");
  }
  assertSafeS3Endpoint(cfg.endpoint);
  const base = cfg.endpoint.replace(/\/+$/, "") + "/" + encodeRfc3986(cfg.bucket);
  if (!key) return base;
  return base + "/" + String(key).split("/").map(encodeRfc3986).join("/");
}

function buildSigV4Headers({ method, url, region, service, accessKeyId, secretAccessKey, bodyHash, contentType, extraHeaders, nowDate }) {
  const u = new URL(url);
  const dt = nowDate || new Date();
  const amzDate = dt.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const svc = service || "s3";
  const reg = region || "auto";

  const headers = Object.assign({
    host: u.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": bodyHash
  }, extraHeaders || {});
  if (contentType) headers["content-type"] = contentType;

  const sortedKeys = Object.keys(headers).map((k) => k.toLowerCase()).sort();
  const norm = {};
  for (const [k, v] of Object.entries(headers)) norm[k.toLowerCase()] = String(v).trim().replace(/\s+/g, " ");
  const canonicalHeaders = sortedKeys.map((k) => k + ":" + norm[k] + "\n").join("");
  const signedHeaders = sortedKeys.join(";");
  const canonicalUri = (u.pathname || "/").split("/").map((seg) => encodeRfc3986(decodeURIComponent(seg))).join("/");
  const canonicalQuery = Array.from(u.searchParams.entries())
    .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
    .map(([k, v]) => encodeRfc3986(k) + "=" + encodeRfc3986(v))
    .join("&");

  const canonicalReq = [method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, bodyHash].join("\n");
  const scope = [dateStamp, reg, svc, "aws4_request"].join("/");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalReq)].join("\n");

  const kDate = hmac("AWS4" + secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, reg);
  const kService = hmac(kRegion, svc);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "host") out[k] = v;
  }
  out.Authorization = "AWS4-HMAC-SHA256 Credential=" + accessKeyId + "/" + scope + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  return out;
}

async function uploadEncryptedBackupToS3({ filePath, key, config, fetchFn }) {
  const cfg = config || {};
  if (!cfg.endpoint || !cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey) {
    throw new Error("S3-compatible off-device backup configuration incomplete (endpoint, bucket, accessKeyId, secretAccessKey required)");
  }
  const url = buildObjectUrl(cfg, key);
  const { sha256: bodyHash, bytes } = await streamSha256File(filePath);

  const maxAttempts = Math.max(1, Math.min(5, Number(cfg.maxRetries || 3)));
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const bodyStream = fs.createReadStream(filePath);
    bodyStream.on("error", () => {});
    const closeBodyStream = () => new Promise((resolve) => {
      if (bodyStream.closed) return resolve();
      const done = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(done, 250);
      bodyStream.once("close", done);
      if (!bodyStream.destroyed) { try { bodyStream.destroy(); } catch { done(); } }
    });
    try {
      const headers = buildSigV4Headers({
        method: "PUT",
        url,
        region: cfg.region || "auto",
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
        bodyHash,
        contentType: "application/octet-stream",
        extraHeaders: {
          "content-length": String(bytes),
          "x-amz-meta-sha256": bodyHash
        }
      });
      const res = await performSafeS3Request(url, { method: "PUT", headers, bodyStream, timeoutMs: 60000 }, cfg, fetchFn);
      if (!res.ok) throw new Error("Off-device upload failed: HTTP " + res.status);
      return { ok: true, key, bucket: cfg.bucket, sha256: bodyHash, bytes, etag: res.headers && res.headers.get ? res.headers.get("etag") : null, attempts: attempt };
    } catch (err) {
      await closeBodyStream();
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, Math.min(5000, 400 * Math.pow(2, attempt - 1))));
      }
    }
  }
  throw lastErr || new Error("Off-device backup upload failed");
}

async function listRemoteBackups({ prefix, config, fetchFn }) {
  const cfg = config || {};
  const baseUrl = buildObjectUrl(cfg, "");
  const pref = String(prefix || cfg.prefix || "redrelay-backups").replace(/^\/+/, "");
  const url = baseUrl + "?list-type=2&prefix=" + encodeRfc3986(pref);
  const headers = buildSigV4Headers({
    method: "GET",
    url,
    region: cfg.region || "auto",
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bodyHash: sha256Hex("")
  });
  const res = await performSafeS3Request(url, { method: "GET", headers, timeoutMs: 20000 }, cfg, fetchFn);
  if (!res.ok) throw new Error("Remote backup list failed: HTTP " + res.status);
  const xml = await res.text();
  const items = [];
  const blockRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const b = m[1];
    const km = b.match(/<Key>([^<]+)<\/Key>/);
    const sm = b.match(/<Size>(\d+)<\/Size>/);
    const lm = b.match(/<LastModified>([^<]+)<\/LastModified>/);
    if (km) items.push({ key: km[1], bytes: sm ? Number(sm[1]) : 0, lastModified: lm ? lm[1] : null });
  }
  items.sort((a, b) => String(b.lastModified || "").localeCompare(String(a.lastModified || "")));
  return items;
}

async function verifyRemoteBackup({ key, expectedSha256, expectedBytes, config, fetchFn }) {
  const cfg = config || {};
  const url = buildObjectUrl(cfg, key);
  const emptyHash = sha256Hex("");
  const headers = buildSigV4Headers({
    method: "HEAD",
    url,
    region: cfg.region || "auto",
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bodyHash: emptyHash
  });
  const res = await performSafeS3Request(url, { method: "HEAD", headers, timeoutMs: 15000 }, cfg, fetchFn);
  if (!res.ok) throw new Error("Remote backup HEAD verification failed: HTTP " + res.status);
  const getHdr = (name) => (res.headers && typeof res.headers.get === "function" ? res.headers.get(name) : (res.headers && res.headers[name.toLowerCase()]));
  const remoteLen = Number(getHdr("content-length") || 0);
  const remoteSha = String(getHdr("x-amz-meta-sha256") || "").trim().toLowerCase();
  if (expectedBytes && remoteLen && remoteLen !== Number(expectedBytes)) {
    throw new Error("Remote backup size mismatch: expected " + expectedBytes + " got " + remoteLen);
  }
  if (expectedSha256 && remoteSha && remoteSha !== String(expectedSha256).toLowerCase()) {
    throw new Error("Remote backup SHA-256 metadata mismatch");
  }
  return { verified: true, key, bytes: remoteLen || expectedBytes || 0, sha256: remoteSha || expectedSha256 || "" };
}

async function downloadRemoteBackup({ key, destPath, expectedSha256, config, fetchFn }) {
  const cfg = config || {};
  const url = buildObjectUrl(cfg, key);
  const emptyHash = sha256Hex("");
  const headers = buildSigV4Headers({
    method: "GET",
    url,
    region: cfg.region || "auto",
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bodyHash: emptyHash
  });
  const res = await performSafeS3Request(url, { method: "GET", headers, timeoutMs: 60000 }, cfg, fetchFn);
  if (!res.ok) throw new Error("Remote backup download failed: HTTP " + res.status);

  const tmpPath = destPath + ".dl.tmp";
  try {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    if (res._nodeStream) {
      const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
      try {
        for await (const chunk of res._nodeStream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          hash.update(buf);
          if (!ws.write(buf)) await new Promise((r) => ws.once("drain", r));
        }
        await new Promise((r, j) => ws.end((e) => (e ? j(e) : r())));
      } catch (e) { try { ws.destroy(); } catch {} throw e; }
    } else if (res.body && typeof res.body.getReader === "function") {
      const ws = fs.createWriteStream(tmpPath, { mode: 0o600 });
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          bytes += buf.length;
          hash.update(buf);
          if (!ws.write(buf)) await new Promise((r) => ws.once("drain", r));
        }
        await new Promise((r, j) => ws.end((e) => (e ? j(e) : r())));
      } catch (e) { try { ws.destroy(); } catch {} throw e; }
    } else {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      bytes = buf.length;
      hash.update(buf);
      await fs.promises.writeFile(tmpPath, buf, { mode: 0o600 });
    }
    const actualSha = hash.digest("hex");
    if (expectedSha256 && actualSha !== String(expectedSha256).toLowerCase()) {
      throw new Error("Downloaded remote backup SHA-256 mismatch (expected " + expectedSha256 + ", got " + actualSha + ")");
    }
    await fs.promises.rename(tmpPath, destPath);
    return { ok: true, destPath, bytes, sha256: actualSha };
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

async function deleteRemoteBackup({ key, config, fetchFn }) {
  const cfg = config || {};
  const url = buildObjectUrl(cfg, key);
  const headers = buildSigV4Headers({
    method: "DELETE",
    url,
    region: cfg.region || "auto",
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    bodyHash: sha256Hex("")
  });
  const res = await performSafeS3Request(url, { method: "DELETE", headers, timeoutMs: 15000 }, cfg, fetchFn);
  if (!res.ok && res.status !== 404) throw new Error("Remote backup delete failed: HTTP " + res.status);
  return { deleted: true, key };
}

module.exports = {
  encodeRfc3986,
  isBlockedS3Host,
  assertSafeS3Endpoint,
  assertSafeS3EndpointResolved,
  streamSha256File,
  buildSigV4Headers,
  uploadEncryptedBackupToS3,
  listRemoteBackups,
  verifyRemoteBackup,
  downloadRemoteBackup,
  deleteRemoteBackup
};
