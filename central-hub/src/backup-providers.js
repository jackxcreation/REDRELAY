"use strict";

const crypto = require("crypto");
const net = require("net");
const tls = require("tls");
const zlib = require("zlib");
const mongoose = require("mongoose");
const runtimeConfig = require("./runtime-config");
const {
  encryptSecret,
  decryptSecret,
  signStatePayload,
  verifyStatePayload,
  assertSafeMongoUri,
  assertSafeWebhookUrl
} = require("./utils/crypto");
const { normalizeAndValidateTursoUrl } = require("./user-storage");

const MAX_CHUNK_B64_CHARS = 400 * 1024;
const RETENTION_LIMIT = 50;
const SUPABASE_API_BASE = "https://api.supabase.com";
const ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const REF_RE = /^[a-z0-9-]{4,64}$/i;

function getSupabaseOauthConfig(redirectOverride) {
  const clientId = String(runtimeConfig.get("supabaseOauthClientId") || process.env.SUPABASE_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = String(process.env.SUPABASE_OAUTH_CLIENT_SECRET || "").trim();
  const redirectUri = String(
    redirectOverride
    || runtimeConfig.get("supabaseOauthRedirectUri")
    || process.env.SUPABASE_OAUTH_REDIRECT_URI
    || "https://redrelay.onrender.com/api/backups/oauth/supabase/callback"
  ).trim();
  return {
    clientId,
    clientSecret,
    redirectUri,
    configured: Boolean(clientId && clientSecret)
  };
}

function sanitizeProviderError(err) {
  const raw = err && err.message ? String(err.message) : String(err || "Backup provider error");
  return raw
    .replace(/(postgresql|postgres|mongodb(?:\+srv)?|https?):\/\/[^:\s@]+:[^@\s]+@/gi, "$1://***:***@")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/((?:token|secret|password|apikey|key|refresh_token|access_token)=)[^&\s"']+/gi, "$1***")
    .replace(/sbp_[A-Za-z0-9_-]{12,}/g, "sbp_***")
    .replace(/eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{8,}/g, "jwt_***")
    .slice(0, 380);
}

function encryptTargetCredentials(userId, credsObj) {
  return encryptSecret(JSON.stringify(credsObj || {}), "ext-backup:" + String(userId));
}

function decryptTargetCredentials(userId, encryptedCredentials) {
  const plain = decryptSecret(encryptedCredentials, "ext-backup:" + String(userId));
  if (!plain) throw new Error("Failed to decrypt backup credentials");
  return JSON.parse(plain);
}

function maskUrlHost(raw) {
  try {
    const s = /^libsql:\/\//i.test(raw) ? "https://" + raw.slice(9) : raw;
    const u = new URL(s);
    const db = (u.pathname || "").replace(/^\/+/, "");
    return u.host + (db ? ("/" + db.slice(0, 32)) : "");
  } catch {
    return "configured-endpoint";
  }
}

function escapeSqlLiteral(val) {
  const s = String(val ?? "");
  if (s.includes("\0")) throw new Error("Invalid NUL byte in SQL literal");
  return "'" + s.replace(/'/g, "''") + "'";
}

function assertValidSnapshotId(id) {
  const s = String(id || "").trim();
  if (!ID_RE.test(s)) throw Object.assign(new Error("Invalid snapshot id"), { statusCode: 400 });
  return s;
}

function compressSnapshotRecord(snapshotObj) {
  const canonical = JSON.stringify(snapshotObj);
  const sha256 = crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
  const gz = zlib.gzipSync(Buffer.from(canonical, "utf8"));
  const payloadB64 = gz.toString("base64");
  return {
    sha256,
    sizeBytes: gz.length,
    rawBytes: Buffer.byteLength(canonical, "utf8"),
    payloadB64
  };
}

function decompressAndVerifySnapshot(payloadB64, expectedSha256) {
  if (!payloadB64 || typeof payloadB64 !== "string") {
    throw new Error("Missing snapshot payload");
  }
  const gzBuf = Buffer.from(payloadB64, "base64");
  const rawJson = zlib.gunzipSync(gzBuf).toString("utf8");
  const actualSha = crypto.createHash("sha256").update(rawJson, "utf8").digest("hex");
  if (expectedSha256 && actualSha !== String(expectedSha256).trim().toLowerCase()) {
    throw new Error("Snapshot SHA-256 checksum verification failed");
  }
  const parsed = JSON.parse(rawJson);
  return { snapshot: parsed, sha256: actualSha, rawBytes: Buffer.byteLength(rawJson, "utf8") };
}

function splitBase64Chunks(b64) {
  if (b64.length <= MAX_CHUNK_B64_CHARS) return null;
  const chunks = [];
  for (let i = 0; i < b64.length; i += MAX_CHUNK_B64_CHARS) {
    chunks.push(b64.slice(i, i + MAX_CHUNK_B64_CHARS));
  }
  return chunks;
}

// ============================================================================
// SUPABASE OAUTH2 + PKCE ("Each member, for themselves" + "Let them choose")
// ============================================================================
function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function buildSupabaseAuthorizeUrl({ userId, platform = "web", clientId, redirectUri }) {
  const cfg = getSupabaseOauthConfig(redirectUri);
  const cid = String(clientId || cfg.clientId || "").trim();
  if (!cid) {
    throw Object.assign(new Error("SUPABASE_OAUTH_CLIENT_ID is not configured on this Hub"), { statusCode: 503 });
  }
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const nonce = crypto.randomBytes(12).toString("hex");
  const state = signStatePayload({
    kind: "supa_oauth",
    userId: String(userId),
    platform: platform === "android" ? "android" : "web",
    nonce,
    cvEnc: encryptSecret(codeVerifier, "supa-pkce:" + String(userId)),
    exp: Date.now() + 10 * 60 * 1000
  });
  const url = new URL(SUPABASE_API_BASE + "/v1/oauth/authorize");
  url.searchParams.set("client_id", cid);
  url.searchParams.set("redirect_uri", redirectUri || cfg.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return { authorizeUrl: url.toString(), state, codeChallenge, codeVerifier };
}

function verifySupabaseOAuthState(rawState) {
  const parsed = verifyStatePayload(rawState);
  if (!parsed || parsed.kind !== "supa_oauth") return null;
  if (!parsed.exp || Date.now() > Number(parsed.exp)) return null;
  const codeVerifier = decryptSecret(parsed.cvEnc, "supa-pkce:" + String(parsed.userId || ""));
  if (!codeVerifier) return null;
  return {
    userId: String(parsed.userId),
    platform: parsed.platform === "android" ? "android" : "web",
    nonce: String(parsed.nonce || ""),
    codeVerifier,
    exp: Number(parsed.exp)
  };
}

async function exchangeSupabaseOAuthCode({ code, codeVerifier, clientId, clientSecret, redirectUri, fetchFn = fetch }) {
  const cfg = getSupabaseOauthConfig(redirectUri);
  const cid = String(clientId || cfg.clientId || "").trim();
  const csec = String(clientSecret || cfg.clientSecret || "").trim();
  const ruri = String(redirectUri || cfg.redirectUri).trim();
  if (!cid || !csec) {
    throw Object.assign(new Error("Supabase OAuth client credentials are missing"), { statusCode: 503 });
  }
  const basic = Buffer.from(cid + ":" + csec, "utf8").toString("base64");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: String(code || "").trim(),
    redirect_uri: ruri,
    code_verifier: String(codeVerifier || "").trim()
  });
  const res = await fetchFn(SUPABASE_API_BASE + "/v1/oauth/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + basic,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: body.toString(),
    signal: AbortSignal.timeout(12000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(sanitizeProviderError(data.error_description || data.error || data.message || ("HTTP " + res.status)));
  }
  const expiresIn = Math.max(60, Number(data.expires_in || 3600));
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || ""),
    expiresAt: Date.now() + expiresIn * 1000,
    tokenType: String(data.token_type || "Bearer")
  };
}

async function refreshSupabaseOAuthToken({ refreshToken, clientId, clientSecret, fetchFn = fetch }) {
  const cfg = getSupabaseOauthConfig();
  const cid = String(clientId || cfg.clientId || "").trim();
  const csec = String(clientSecret || cfg.clientSecret || "").trim();
  if (!cid || !csec || !refreshToken) {
    throw new Error("Cannot refresh Supabase OAuth token: missing refresh credentials");
  }
  const basic = Buffer.from(cid + ":" + csec, "utf8").toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: String(refreshToken)
  });
  const res = await fetchFn(SUPABASE_API_BASE + "/v1/oauth/token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + basic,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json"
    },
    body: body.toString(),
    signal: AbortSignal.timeout(12000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(sanitizeProviderError(data.error_description || data.error || ("Refresh failed HTTP " + res.status)));
  }
  const expiresIn = Math.max(60, Number(data.expires_in || 3600));
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token || refreshToken),
    expiresAt: Date.now() + expiresIn * 1000
  };
}

async function listSupabaseProjectsAndOrgs({ accessToken, fetchFn = fetch }) {
  const hdrs = { Authorization: "Bearer " + accessToken, Accept: "application/json" };
  const [orgRes, projRes] = await Promise.all([
    fetchFn(SUPABASE_API_BASE + "/v1/organizations", { headers: hdrs, signal: AbortSignal.timeout(10000) }),
    fetchFn(SUPABASE_API_BASE + "/v1/projects", { headers: hdrs, signal: AbortSignal.timeout(10000) })
  ]);
  const orgsRaw = orgRes.ok ? await orgRes.json().catch(() => []) : [];
  const projsRaw = await projRes.json().catch(() => []);
  if (!projRes.ok || !Array.isArray(projsRaw)) {
    throw new Error("Failed to list Supabase projects (HTTP " + projRes.status + ")");
  }
  const orgMap = new Map((Array.isArray(orgsRaw) ? orgsRaw : []).map((o) => [String(o.id), String(o.name || o.id)]));
  const projects = projsRaw
    .filter((p) => p && (p.id || p.ref))
    .map((p) => {
      const ref = String(p.ref || p.id);
      const orgId = String(p.organization_id || "");
      return {
        projectRef: ref,
        name: String(p.name || ref),
        region: String(p.region || ""),
        organizationId: orgId,
        organizationName: orgMap.get(orgId) || orgId || "Organization",
        status: String(p.status || "")
      };
    });
  return { organizations: Array.from(orgMap.entries()).map(([id, name]) => ({ id, name })), projects };
}

// ============================================================================
// MINIMAL ZERO-DEPENDENCY POSTGRESQL WIRE CLIENT (FOR MANUAL POSTGRESQL:// URI)
// Supports SSL negotiation + Cleartext / MD5 / SCRAM-SHA-256 + Simple Query
// ============================================================================
function buildPgPacket(typeChar, payloadBuf) {
  const len = 4 + payloadBuf.length;
  const out = Buffer.allocUnsafe(typeChar ? (1 + len) : len);
  let off = 0;
  if (typeChar) { out[0] = typeChar.charCodeAt(0); off = 1; }
  out.writeInt32BE(len, off);
  payloadBuf.copy(out, off + 4);
  return out;
}

function parsePgErrorFields(buf) {
  const fields = {};
  let i = 0;
  while (i < buf.length && buf[i] !== 0) {
    const code = String.fromCharCode(buf[i++]);
    const nul = buf.indexOf(0, i);
    if (nul < 0) break;
    fields[code] = buf.slice(i, nul).toString("utf8");
    i = nul + 1;
  }
  return fields.M || "PostgreSQL query failed";
}

async function pgWireExecute(rawUri, sql, lookupFn) {
  // Prefer optional pg package if user installed it, else built-in pure-Node wire client
  let u;
  try { u = new URL(rawUri); } catch { throw Object.assign(new Error("Invalid PostgreSQL URI"), { statusCode: 400 }); }
  if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") {
    throw Object.assign(new Error("URI must start with postgresql:// or postgres://"), { statusCode: 400 });
  }
  await assertSafeWebhookUrl("https://" + u.host, lookupFn);
  const host = u.hostname;
  const port = Number(u.port || 5432);
  const user = decodeURIComponent(u.username || "postgres");
  const password = decodeURIComponent(u.password || "");
  const database = decodeURIComponent((u.pathname || "/postgres").replace(/^\/+/, "") || "postgres");
  const sslMode = String(u.searchParams.get("sslmode") || "require").toLowerCase();

  let pgLib = null;
  try { pgLib = require("pg"); } catch {}
  if (pgLib && pgLib.Client) {
    const client = new pgLib.Client({
      connectionString: rawUri,
      connectionTimeoutMillis: 8000,
      statement_timeout: 15000,
      ssl: sslMode === "disable" ? false : { rejectUnauthorized: sslMode === "verify-full" }
    });
    await client.connect();
    try {
      const r = await client.query(sql);
      return Array.isArray(r.rows) ? r.rows : [];
    } finally {
      await client.end().catch(() => {});
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, rows) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      if (err) reject(new Error(sanitizeProviderError(err)));
      else resolve(rows || []);
    };
    const timer = setTimeout(() => done(new Error("PostgreSQL connection timed out")), 10000);

    let sock = net.connect({ host, port });
    sock.setNoDelay(true);
    let buf = Buffer.alloc(0);
    let phase = sslMode === "disable" ? "startup" : "ssl_wait";
    let colNames = [];
    let rows = [];
    let scramState = null;

    const sendStartup = () => {
      const params = Buffer.from(`user\0${user}\0database\0${database}\0\0`, "utf8");
      const startup = Buffer.allocUnsafe(8 + params.length);
      startup.writeInt32BE(8 + params.length, 0);
      startup.writeInt32BE(196608, 4); // protocol 3.0
      params.copy(startup, 8);
      sock.write(startup);
    };

    const sendPassword = (pwStr) => {
      const b = Buffer.from(pwStr + "\0", "utf8");
      sock.write(buildPgPacket("p", b));
    };

    const onSocketData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (phase === "ssl_wait") {
        if (buf.length < 1) return;
        const reply = buf[0];
        buf = buf.slice(1);
        if (reply === 0x53) { // 'S'
          phase = "startup";
          const rawSock = sock;
          rawSock.removeAllListeners("data");
          rawSock.removeAllListeners("error");
          const tlsSock = tls.connect({
            socket: rawSock,
            servername: net.isIP(host) ? undefined : host,
            rejectUnauthorized: sslMode === "verify-full"
          }, () => sendStartup());
          sock = tlsSock;
          sock.on("data", onSocketData);
          sock.on("error", (e) => done(e));
          sock.on("close", () => done(new Error("PostgreSQL socket closed")));
          return;
        }
        if (sslMode === "require" || sslMode === "verify-ca" || sslMode === "verify-full") {
          return done(new Error("PostgreSQL server does not support TLS"));
        }
        phase = "startup";
        sendStartup();
      }

      while (buf.length >= 5) {
        const msgType = String.fromCharCode(buf[0]);
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) break;
        const payload = buf.slice(5, 1 + msgLen);
        buf = buf.slice(1 + msgLen);

        if (msgType === "E") {
          return done(new Error(parsePgErrorFields(payload)));
        }
        if (msgType === "R") {
          const authCode = payload.readInt32BE(0);
          if (authCode === 0) continue; // AuthOK
          if (authCode === 3) sendPassword(password);
          else if (authCode === 5) {
            const salt = payload.slice(4, 8);
            const h1 = crypto.createHash("md5").update(password + user, "utf8").digest("hex");
            const h2 = crypto.createHash("md5").update(Buffer.concat([Buffer.from(h1, "utf8"), salt])).digest("hex");
            sendPassword("md5" + h2);
          } else if (authCode === 10) {
            // SASL SCRAM-SHA-256 initial
            const cNonce = crypto.randomBytes(18).toString("base64");
            const bare = `n=,r=${cNonce}`;
            scramState = { cNonce, bare };
            const mech = "SCRAM-SHA-256\0";
            const initBytes = Buffer.from("n,," + bare, "utf8");
            const out = Buffer.allocUnsafe(mech.length + 4 + initBytes.length);
            out.write(mech, 0, "utf8");
            out.writeInt32BE(initBytes.length, mech.length);
            initBytes.copy(out, mech.length + 4);
            sock.write(buildPgPacket("p", out));
          } else if (authCode === 11 && scramState) {
            const srvFirst = payload.slice(4).toString("utf8");
            const kv = Object.fromEntries(srvFirst.split(",").map((p) => [p.slice(0, 1), p.slice(2)]));
            const sNonce = kv.r;
            const saltBuf = Buffer.from(kv.s || "", "base64");
            const iter = Number(kv.i || 4096);
            if (!sNonce || !sNonce.startsWith(scramState.cNonce)) return done(new Error("Invalid SCRAM nonce"));
            const saltedPw = crypto.pbkdf2Sync(password, saltBuf, iter, 32, "sha256");
            const clientKey = crypto.createHmac("sha256", saltedPw).update("Client Key").digest();
            const storedKey = crypto.createHash("sha256").update(clientKey).digest();
            const withoutProof = `c=biws,r=${sNonce}`;
            const authMsg = `${scramState.bare},${srvFirst},${withoutProof}`;
            const clientSig = crypto.createHmac("sha256", storedKey).update(authMsg).digest();
            const proof = Buffer.allocUnsafe(clientKey.length);
            for (let i = 0; i < clientKey.length; i++) proof[i] = clientKey[i] ^ clientSig[i];
            const finalMsg = `${withoutProof},p=${proof.toString("base64")}`;
            sock.write(buildPgPacket("p", Buffer.from(finalMsg, "utf8")));
          } else if (authCode === 12) {
            continue; // SASLFinal
          } else {
            return done(new Error("Unsupported PostgreSQL auth method: " + authCode));
          }
        } else if (msgType === "T") {
          const nCols = payload.readInt16BE(0);
          let off = 2;
          colNames = [];
          for (let c = 0; c < nCols; c++) {
            const nul = payload.indexOf(0, off);
            colNames.push(payload.slice(off, nul).toString("utf8"));
            off = nul + 1 + 18;
          }
        } else if (msgType === "D") {
          const nCols = payload.readInt16BE(0);
          let off = 2;
          const row = {};
          for (let c = 0; c < nCols; c++) {
            const valLen = payload.readInt32BE(off); off += 4;
            if (valLen < 0) row[colNames[c] || ("c" + c)] = null;
            else { row[colNames[c] || ("c" + c)] = payload.slice(off, off + valLen).toString("utf8"); off += valLen; }
          }
          rows.push(row);
        } else if (msgType === "Z") {
          if (phase !== "queried") {
            phase = "queried";
            sock.write(buildPgPacket("Q", Buffer.from(sql + "\0", "utf8")));
          } else {
            sock.write(buildPgPacket("X", Buffer.alloc(0)));
            return done(null, rows);
          }
        }
      }
    };

    sock.on("data", onSocketData);
    sock.on("error", (e) => done(e));
    sock.on("close", () => done(new Error("PostgreSQL connection closed unexpectedly")));
    sock.once("connect", () => {
      if (sslMode === "disable") sendStartup();
      else {
        const sslReq = Buffer.allocUnsafe(8);
        sslReq.writeInt32BE(8, 0);
        sslReq.writeInt32BE(80877103, 4);
        sock.write(sslReq);
      }
    });
  });
}

// ============================================================================
// UNIFIED PROVIDER ADAPTERS: SUPABASE / TURSO / MONGODB ATLAS
// ============================================================================
async function runSupabaseMgmtSql(creds, sql, { fetchFn = fetch, onCredentialsRefreshed } = {}) {
  const ref = String(creds.projectRef || "").trim();
  if (!REF_RE.test(ref)) throw new Error("Invalid Supabase projectRef");

  let activeCreds = { ...creds };
  if (activeCreds.refreshToken && activeCreds.expiresAt && Date.now() >= Number(activeCreds.expiresAt) - 60_000) {
    const refreshed = await refreshSupabaseOAuthToken({ refreshToken: activeCreds.refreshToken, fetchFn });
    activeCreds = { ...activeCreds, ...refreshed };
    if (typeof onCredentialsRefreshed === "function") await onCredentialsRefreshed(activeCreds);
  }

  const execQuery = async (bearer) => {
    const res = await fetchFn(`${SUPABASE_API_BASE}/v1/projects/${encodeURIComponent(ref)}/database/query`, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + bearer,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ query: sql }),
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : []; } catch { parsed = { message: text }; }
    return { res, parsed };
  };

  let { res, parsed } = await execQuery(activeCreds.accessToken);
  if (res.status === 401 && activeCreds.refreshToken) {
    const refreshed = await refreshSupabaseOAuthToken({ refreshToken: activeCreds.refreshToken, fetchFn });
    activeCreds = { ...activeCreds, ...refreshed };
    if (typeof onCredentialsRefreshed === "function") await onCredentialsRefreshed(activeCreds);
    ({ res, parsed } = await execQuery(activeCreds.accessToken));
  }
  if (!res.ok) {
    throw new Error(sanitizeProviderError((parsed && (parsed.message || parsed.error)) || ("Supabase SQL HTTP " + res.status)));
  }
  return Array.isArray(parsed) ? parsed : [];
}

const PG_DDL_SQL = `
CREATE TABLE IF NOT EXISTS redrelay_backups (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sha256 TEXT NOT NULL,
  size_bytes INT NOT NULL,
  payload_b64 TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS redrelay_backup_chunks (
  snapshot_id TEXT NOT NULL REFERENCES redrelay_backups(id) ON DELETE CASCADE,
  chunk_idx INT NOT NULL,
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, chunk_idx)
);
`.trim();

function createSupabaseAdapter(target, creds, deps = {}) {
  const fetchFn = deps.fetchFn || fetch;
  const authMode = String(target.authMode || creds.authMode || "oauth");

  const runPgSql = async (sql) => {
    if (authMode === "oauth") {
      return runSupabaseMgmtSql(creds, sql, {
        fetchFn,
        onCredentialsRefreshed: deps.onCredentialsRefreshed
      });
    }
    if (authMode === "uri" && creds.postgresUri) {
      return (deps.pgQueryFn || pgWireExecute)(creds.postgresUri, sql, deps.lookupFn);
    }
    throw new Error("Unsupported SQL execution mode for Supabase target");
  };

  // REST adapter for manual Supabase URL + Service Role Key
  const restCall = async (method, pathAndQuery, body, extraHeaders = {}) => {
    const base = String(creds.supabaseUrl || "").replace(/\/+$/, "");
    await assertSafeWebhookUrl(base, deps.lookupFn);
    const res = await fetchFn(base + "/rest/v1" + pathAndQuery, {
      method,
      headers: Object.assign({
        apikey: creds.serviceRoleKey,
        Authorization: "Bearer " + creds.serviceRoleKey,
        "Content-Type": "application/json",
        Accept: "application/json"
      }, extraHeaders),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    if (!res.ok) {
      const msg = (json && (json.message || json.error || json.hint)) || ("Supabase REST HTTP " + res.status);
      if (res.status === 404 || /relation .*redrelay_backups.* does not exist/i.test(msg)) {
        throw new Error("Table redrelay_backups not found in Supabase. Run the setup SQL in Supabase SQL Editor or connect via 1-Click Supabase OAuth / Postgres URI.");
      }
      throw new Error(sanitizeProviderError(msg));
    }
    return json;
  };

  return {
    async testConnection() {
      const t0 = Date.now();
      if (authMode === "token") {
        await restCall("GET", "/redrelay_backups?select=id&limit=1");
        return { ok: true, latencyMs: Date.now() - t0, detail: "Supabase REST verified" };
      }
      await runPgSql(PG_DDL_SQL + "\nSELECT 1 AS ok;");
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        detail: authMode === "oauth" ? "Supabase Management SQL verified" : "PostgreSQL TLS verified"
      };
    },

    async writeSnapshot({ id, nodeId, createdAt, snapshot }) {
      const sid = assertValidSnapshotId(id);
      const { sha256, sizeBytes, payloadB64 } = compressSnapshotRecord(snapshot);
      const chunks = splitBase64Chunks(payloadB64);

      if (authMode === "token") {
        await restCall("POST", "/redrelay_backups?on_conflict=id", {
          id: sid,
          node_id: String(nodeId || ""),
          created_at: String(createdAt || new Date().toISOString()),
          sha256,
          size_bytes: sizeBytes,
          payload_b64: chunks ? "__CHUNKED__" : payloadB64
        }, { Prefer: "resolution=merge-duplicates,return=minimal" });
        if (chunks) {
          for (let i = 0; i < chunks.length; i++) {
            await restCall("POST", "/redrelay_backup_chunks?on_conflict=snapshot_id,chunk_idx", {
              snapshot_id: sid, chunk_idx: i, data_b64: chunks[i]
            }, { Prefer: "resolution=merge-duplicates,return=minimal" });
          }
        }
        return { id: sid, sha256, sizeBytes };
      }

      const stmts = [
        PG_DDL_SQL,
        `DELETE FROM redrelay_backup_chunks WHERE snapshot_id = ${escapeSqlLiteral(sid)};`,
        `INSERT INTO redrelay_backups (id, node_id, created_at, sha256, size_bytes, payload_b64) VALUES (` +
          `${escapeSqlLiteral(sid)}, ${escapeSqlLiteral(nodeId)}, ${escapeSqlLiteral(createdAt)}::timestamptz, ` +
          `${escapeSqlLiteral(sha256)}, ${Math.round(sizeBytes)}, ${escapeSqlLiteral(chunks ? "__CHUNKED__" : payloadB64)}) ` +
          `ON CONFLICT (id) DO UPDATE SET node_id=EXCLUDED.node_id, created_at=EXCLUDED.created_at, sha256=EXCLUDED.sha256, size_bytes=EXCLUDED.size_bytes, payload_b64=EXCLUDED.payload_b64;`
      ];
      if (chunks) {
        for (let i = 0; i < chunks.length; i++) {
          stmts.push(`INSERT INTO redrelay_backup_chunks (snapshot_id, chunk_idx, data_b64) VALUES (${escapeSqlLiteral(sid)}, ${i}, ${escapeSqlLiteral(chunks[i])});`);
        }
      }
      stmts.push(`DELETE FROM redrelay_backups WHERE id IN (SELECT id FROM redrelay_backups ORDER BY created_at DESC OFFSET ${RETENTION_LIMIT});`);
      await runPgSql(stmts.join("\n"));
      return { id: sid, sha256, sizeBytes };
    },

    async listSnapshots(limit = 20) {
      const cap = Math.max(1, Math.min(50, Number(limit) || 20));
      if (authMode === "token") {
        const rows = await restCall("GET", `/redrelay_backups?select=id,node_id,created_at,sha256,size_bytes&order=created_at.desc&limit=${cap}`);
        return (Array.isArray(rows) ? rows : []).map((r) => ({
          id: r.id, nodeId: r.node_id, createdAt: r.created_at, sha256: r.sha256, sizeBytes: Number(r.size_bytes || 0)
        }));
      }
      await runPgSql(PG_DDL_SQL);
      const rows = await runPgSql(`SELECT id, node_id, created_at, sha256, size_bytes FROM redrelay_backups ORDER BY created_at DESC LIMIT ${cap};`);
      return rows.map((r) => ({
        id: r.id, nodeId: r.node_id, createdAt: r.created_at, sha256: r.sha256, sizeBytes: Number(r.size_bytes || 0)
      }));
    },

    async readSnapshot(id) {
      const sid = assertValidSnapshotId(id);
      if (authMode === "token") {
        const rows = await restCall("GET", `/redrelay_backups?id=eq.${encodeURIComponent(sid)}&select=id,node_id,created_at,sha256,size_bytes,payload_b64&limit=1`);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return null;
        let b64 = row.payload_b64;
        if (b64 === "__CHUNKED__") {
          const ch = await restCall("GET", `/redrelay_backup_chunks?snapshot_id=eq.${encodeURIComponent(sid)}&select=chunk_idx,data_b64&order=chunk_idx.asc`);
          b64 = (Array.isArray(ch) ? ch : []).map((c) => c.data_b64).join("");
        }
        return { id: row.id, nodeId: row.node_id, createdAt: row.created_at, ...decompressAndVerifySnapshot(b64, row.sha256) };
      }
      const rows = await runPgSql(`SELECT id, node_id, created_at, sha256, size_bytes, payload_b64 FROM redrelay_backups WHERE id = ${escapeSqlLiteral(sid)} LIMIT 1;`);
      const row = rows[0];
      if (!row) return null;
      let b64 = row.payload_b64;
      if (b64 === "__CHUNKED__") {
        const ch = await runPgSql(`SELECT chunk_idx, data_b64 FROM redrelay_backup_chunks WHERE snapshot_id = ${escapeSqlLiteral(sid)} ORDER BY chunk_idx ASC;`);
        b64 = ch.map((c) => c.data_b64).join("");
      }
      return { id: row.id, nodeId: row.node_id, createdAt: row.created_at, ...decompressAndVerifySnapshot(b64, row.sha256) };
    }
  };
}

// ============================================================================
// TURSO ADAPTER (libSQL HTTP /v2/pipeline)
// ============================================================================
function createTursoAdapter(_target, creds, deps = {}) {
  const fetchFn = deps.fetchFn || fetch;
  let normalizedUrl = String(creds.tursoUrl || "");

  const execPipeline = async (statements) => {
    const norm = await normalizeAndValidateTursoUrl(normalizedUrl, deps.lookupFn);
    normalizedUrl = norm.tursoUrl;
    const requests = statements.map((st) => ({
      type: "execute",
      stmt: typeof st === "string"
        ? { sql: st }
        : {
          sql: st.sql,
          args: (st.args || []).map((a) =>
            typeof a === "number" ? { type: "integer", value: String(Math.round(a)) } : { type: "text", value: String(a ?? "") }
          )
        }
    }));
    requests.push({ type: "close" });

    const res = await fetchFn(normalizedUrl + "/v2/pipeline", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + String(creds.tursoAuthToken || ""),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ requests }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(sanitizeProviderError(data.error || ("Turso HTTP " + res.status)));
    }
    const results = Array.isArray(data.results) ? data.results : [];
    for (const item of results) {
      if (item && item.type === "error") {
        throw new Error(sanitizeProviderError((item.error && item.error.message) || "Turso SQL error"));
      }
    }
    return results.map((item) => {
      const r = item && item.response && item.response.result;
      if (!r || !Array.isArray(r.cols) || !Array.isArray(r.rows)) return [];
      const cols = r.cols.map((c) => c.name);
      return r.rows.map((vals) => {
        const obj = {};
        cols.forEach((cn, idx) => {
          const cell = vals[idx];
          obj[cn] = cell && cell.type === "null" ? null : (cell ? cell.value : null);
        });
        return obj;
      });
    });
  };

  const DDL = [
    "CREATE TABLE IF NOT EXISTS redrelay_backups (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, created_at TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, payload_b64 TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS redrelay_backup_chunks (snapshot_id TEXT NOT NULL, chunk_idx INTEGER NOT NULL, data_b64 TEXT NOT NULL, PRIMARY KEY (snapshot_id, chunk_idx))"
  ];

  return {
    async testConnection() {
      const t0 = Date.now();
      await execPipeline([...DDL, "SELECT 1 AS ok"]);
      return { ok: true, latencyMs: Date.now() - t0, detail: "Turso libSQL pipeline verified" };
    },
    async writeSnapshot({ id, nodeId, createdAt, snapshot }) {
      const sid = assertValidSnapshotId(id);
      const { sha256, sizeBytes, payloadB64 } = compressSnapshotRecord(snapshot);
      const chunks = splitBase64Chunks(payloadB64);
      const stmts = [
        ...DDL,
        { sql: "DELETE FROM redrelay_backup_chunks WHERE snapshot_id = ?", args: [sid] },
        {
          sql: "INSERT OR REPLACE INTO redrelay_backups (id, node_id, created_at, sha256, size_bytes, payload_b64) VALUES (?, ?, ?, ?, ?, ?)",
          args: [sid, String(nodeId || ""), String(createdAt), sha256, sizeBytes, chunks ? "__CHUNKED__" : payloadB64]
        }
      ];
      if (chunks) {
        for (let i = 0; i < chunks.length; i++) {
          stmts.push({ sql: "INSERT INTO redrelay_backup_chunks (snapshot_id, chunk_idx, data_b64) VALUES (?, ?, ?)", args: [sid, i, chunks[i]] });
        }
      }
      stmts.push({ sql: "DELETE FROM redrelay_backups WHERE id NOT IN (SELECT id FROM redrelay_backups ORDER BY created_at DESC LIMIT ?)", args: [RETENTION_LIMIT] });
      await execPipeline(stmts);
      return { id: sid, sha256, sizeBytes };
    },
    async listSnapshots(limit = 20) {
      const cap = Math.max(1, Math.min(50, Number(limit) || 20));
      const res = await execPipeline([
        ...DDL,
        { sql: "SELECT id, node_id, created_at, sha256, size_bytes FROM redrelay_backups ORDER BY created_at DESC LIMIT ?", args: [cap] }
      ]);
      const rows = res[res.length - 1] || [];
      return rows.map((r) => ({
        id: r.id, nodeId: r.node_id, createdAt: r.created_at, sha256: r.sha256, sizeBytes: Number(r.size_bytes || 0)
      }));
    },
    async readSnapshot(id) {
      const sid = assertValidSnapshotId(id);
      const res = await execPipeline([{ sql: "SELECT id, node_id, created_at, sha256, size_bytes, payload_b64 FROM redrelay_backups WHERE id = ? LIMIT 1", args: [sid] }]);
      const row = (res[0] || [])[0];
      if (!row) return null;
      let b64 = row.payload_b64;
      if (b64 === "__CHUNKED__") {
        const chRes = await execPipeline([{ sql: "SELECT chunk_idx, data_b64 FROM redrelay_backup_chunks WHERE snapshot_id = ? ORDER BY chunk_idx ASC", args: [sid] }]);
        b64 = (chRes[0] || []).map((c) => c.data_b64).join("");
      }
      return { id: row.id, nodeId: row.node_id, createdAt: row.created_at, ...decompressAndVerifySnapshot(b64, row.sha256) };
    }
  };
}

// ============================================================================
// MONGODB ATLAS ADAPTER (Isolated short-lived TLS client)
// ============================================================================
function createMongoBackupAdapter(_target, creds, deps = {}) {
  const withClient = async (fn) => {
    const cleanUri = await assertSafeMongoUri(String(creds.mongoUri || "").trim(), deps.lookupFn, deps.srvLookupFn);
    const conn = deps.mongoConnFactory
      ? await deps.mongoConnFactory(cleanUri)
      : await mongoose.createConnection(cleanUri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 2 }).asPromise();
    try {
      return await fn(conn.db.collection("redrelay_backups"), conn);
    } finally {
      await conn.close().catch(() => {});
    }
  };

  return {
    async testConnection() {
      const t0 = Date.now();
      await withClient(async (_col, conn) => {
        await conn.db.admin().ping();
      });
      return { ok: true, latencyMs: Date.now() - t0, detail: "MongoDB Atlas TLS ping verified" };
    },
    async writeSnapshot({ id, nodeId, createdAt, snapshot }) {
      const sid = assertValidSnapshotId(id);
      const { sha256, sizeBytes, payloadB64 } = compressSnapshotRecord(snapshot);
      await withClient(async (col) => {
        await col.updateOne(
          { id: sid },
          { $set: { id: sid, node_id: String(nodeId || ""), created_at: String(createdAt), sha256, size_bytes: sizeBytes, payload_b64: payloadB64 } },
          { upsert: true }
        );
        const overflow = await col.find({}, { projection: { _id: 1 } }).sort({ created_at: -1 }).skip(RETENTION_LIMIT).toArray();
        if (overflow.length) {
          await col.deleteMany({ _id: { $in: overflow.map((d) => d._id) } });
        }
      });
      return { id: sid, sha256, sizeBytes };
    },
    async listSnapshots(limit = 20) {
      const cap = Math.max(1, Math.min(50, Number(limit) || 20));
      return withClient(async (col) => {
        const docs = await col.find({}, { projection: { id: 1, node_id: 1, created_at: 1, sha256: 1, size_bytes: 1 } })
          .sort({ created_at: -1 }).limit(cap).toArray();
        return docs.map((d) => ({
          id: d.id, nodeId: d.node_id, createdAt: d.created_at, sha256: d.sha256, sizeBytes: Number(d.size_bytes || 0)
        }));
      });
    },
    async readSnapshot(id) {
      const sid = assertValidSnapshotId(id);
      return withClient(async (col) => {
        const doc = await col.findOne({ id: sid });
        if (!doc) return null;
        return { id: doc.id, nodeId: doc.node_id, createdAt: doc.created_at, ...decompressAndVerifySnapshot(doc.payload_b64, doc.sha256) };
      });
    }
  };
}

function createBackupProviderAdapter(target, userId, deps = {}) {
  const creds = decryptTargetCredentials(userId, target.encryptedCredentials);
  const wrap = {
    ...target,
    authMode: target.authMode || creds.authMode
  };
  if (wrap.provider === "supabase") return createSupabaseAdapter(wrap, creds, deps);
  if (wrap.provider === "turso") return createTursoAdapter(wrap, creds, deps);
  if (wrap.provider === "mongodb") return createMongoBackupAdapter(wrap, creds, deps);
  throw Object.assign(new Error("Unsupported backup provider: " + wrap.provider), { statusCode: 400 });
}

async function validateAndPrepareTargetCredentials(input, deps = {}) {
  const provider = String(input.provider || "").trim().toLowerCase();
  if (!["supabase", "turso", "mongodb"].includes(provider)) {
    throw Object.assign(new Error("provider must be supabase, turso, or mongodb"), { statusCode: 400 });
  }

  if (provider === "mongodb") {
    const rawUri = String(input.mongoUri || input.uri || "").trim();
    const cleanUri = await assertSafeMongoUri(rawUri, deps.lookupFn, deps.srvLookupFn);
    return {
      provider: "mongodb",
      authMode: "uri",
      displaySummary: maskUrlHost(cleanUri),
      credentials: { mongoUri: cleanUri }
    };
  }

  if (provider === "turso") {
    const rawUrl = String(input.tursoUrl || input.url || "").trim();
    const token = String(input.tursoAuthToken || input.authToken || input.token || "").trim();
    if (!token || token.length < 8) {
      throw Object.assign(new Error("Turso auth token is required"), { statusCode: 400 });
    }
    const norm = await normalizeAndValidateTursoUrl(rawUrl, deps.lookupFn);
    return {
      provider: "turso",
      authMode: "token",
      displaySummary: norm.maskedHost,
      credentials: { tursoUrl: norm.tursoUrl, tursoAuthToken: token }
    };
  }

  // Supabase manual modes (Postgres URI OR Supabase Project URL + Service Role Key)
  const pgUri = String(input.postgresUri || "").trim();
  if (pgUri) {
    let u;
    try { u = new URL(pgUri); } catch { throw Object.assign(new Error("Invalid PostgreSQL URI"), { statusCode: 400 }); }
    if (u.protocol !== "postgresql:" && u.protocol !== "postgres:") {
      throw Object.assign(new Error("Supabase Postgres URI must start with postgresql:// or postgres://"), { statusCode: 400 });
    }
    await assertSafeWebhookUrl("https://" + u.host, deps.lookupFn);
    return {
      provider: "supabase",
      authMode: "uri",
      displaySummary: "pg://" + maskUrlHost(pgUri),
      credentials: { authMode: "uri", postgresUri: pgUri }
    };
  }

  const supaUrl = String(input.supabaseUrl || "").trim().replace(/\/+$/, "");
  const serviceRoleKey = String(input.serviceRoleKey || "").trim();
  if (!supaUrl || !serviceRoleKey) {
    throw Object.assign(new Error("Provide Supabase Postgres URI, Supabase Project URL + Service Role Key, or connect via OAuth"), { statusCode: 400 });
  }
  await assertSafeWebhookUrl(supaUrl, deps.lookupFn);
  return {
    provider: "supabase",
    authMode: "token",
    displaySummary: maskUrlHost(supaUrl),
    credentials: { authMode: "token", supabaseUrl: supaUrl, serviceRoleKey }
  };
}

module.exports = {
  getSupabaseOauthConfig,
  sanitizeProviderError,
  encryptTargetCredentials,
  decryptTargetCredentials,
  maskUrlHost,
  escapeSqlLiteral,
  assertValidSnapshotId,
  compressSnapshotRecord,
  decompressAndVerifySnapshot,
  generatePkcePair,
  buildSupabaseAuthorizeUrl,
  verifySupabaseOAuthState,
  exchangeSupabaseOAuthCode,
  refreshSupabaseOAuthToken,
  listSupabaseProjectsAndOrgs,
  pgWireExecute,
  createBackupProviderAdapter,
  validateAndPrepareTargetCredentials
};
