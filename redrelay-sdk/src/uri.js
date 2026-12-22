"use strict";

const DEFAULT_CENTRAL_HUB_URL = "https://redrelay.onrender.com";

function isLocalHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

/**
 * Parses a single unified RedRelay connection URI:
 *   redrelay://<token_or_password>@redrelay.onrender.com/<db>?node=<nodeId>&app=<appName>&consistency=strong
 * Also supports redrelays://, https://, http://, and default:<token>@ formats.
 */
function parseRedRelayUri(rawUri, opts) {
  const options = opts || {};
  const raw = String(rawUri || "").trim();
  if (!raw) throw new Error("RedRelay URI cannot be empty");

  let normalized = raw;
  let forceSecure = null;
  if (/^redrelays:\/\//i.test(raw)) {
    normalized = "https://" + raw.slice("redrelays://".length);
    forceSecure = true;
  } else if (/^redrelay:\/\//i.test(raw)) {
    normalized = "https://" + raw.slice("redrelay://".length);
  } else if (!/^https?:\/\//i.test(raw) && !/^wss?:\/\//i.test(raw)) {
    throw new Error("Invalid RedRelay URI scheme. Expected redrelay://... (e.g. redrelay://<token>@redrelay.onrender.com/0)");
  } else if (/^wss:\/\//i.test(raw)) {
    normalized = "https://" + raw.slice("wss://".length);
    forceSecure = true;
  } else if (/^ws:\/\//i.test(raw)) {
    normalized = "http://" + raw.slice("ws://".length);
    forceSecure = false;
  }

  let u;
  try { u = new URL(normalized); }
  catch { throw new Error("Malformed RedRelay connection URI"); }

  // Support both redrelay://<token>@host/0 AND redrelay://default:<token>@host/0
  const rawUser = decodeURIComponent(u.username || "");
  const rawPass = decodeURIComponent(u.password || "");
  const token = rawPass ? rawPass : rawUser;

  const scheme = forceSecure === true
    ? "https:"
    : forceSecure === false
      ? "http:"
      : (/^http:/i.test(raw) || isLocalHost(u.hostname))
        ? "http:"
        : "https:";

  if (scheme === "http:" && !isLocalHost(u.hostname) && !options.allowInsecure && process.env.REDRELAY_ALLOW_INSECURE_HTTP !== "1") {
    throw new Error("Plaintext http:// or ws:// is blocked for remote hosts. Use redrelay:// or https:// (or pass { allowInsecure: true } for testing).");
  }
  const baseUrl = scheme + "//" + u.host;

  // Extract DB index from pathname (/0, /db/2, /v1/nd_xxx/db/3)
  let db = 0;
  let nodeId = u.searchParams.get("node") || u.searchParams.get("nodeId") || null;
  const p = u.pathname.replace(/\/+$/, "");
  const v1Match = p.match(/^\/v1\/([a-zA-Z0-9_-]+)\/db\/(\d+)$/);
  const dbPathMatch = p.match(/^\/db\/(\d+)$/);
  const numPathMatch = p.match(/^\/(\d+)$/);

  if (v1Match) {
    if (!nodeId) nodeId = v1Match[1];
    db = Number(v1Match[2]);
  } else if (dbPathMatch) {
    db = Number(dbPathMatch[1]);
  } else if (numPathMatch) {
    db = Number(numPathMatch[1]);
  } else if (u.searchParams.has("db")) {
    db = Number(u.searchParams.get("db"));
  }

  if (!Number.isInteger(db) || db < 0 || db > 31) {
    throw new Error("RedRelay URI DB index must be an integer between 0 and 31");
  }

  const out = { url: baseUrl, db };
  if (token) out.token = token;
  if (nodeId) out.nodeId = String(nodeId).trim();
  if (u.searchParams.get("app")) out.app = String(u.searchParams.get("app")).trim();
  if (u.searchParams.get("consistency")) out.consistency = String(u.searchParams.get("consistency")).toLowerCase() === "fast" ? "fast" : "strong";
  if (u.searchParams.has("autoPipeline")) out.autoPipeline = u.searchParams.get("autoPipeline") === "true" || u.searchParams.get("autoPipeline") === "1";
  if (u.searchParams.has("timeoutMs")) {
    const t = Number(u.searchParams.get("timeoutMs"));
    if (Number.isFinite(t) && t >= 200) out.timeoutMs = t;
  }
  return out;
}

function buildRedRelayUri({ baseUrl, token, db, nodeId, app, consistency }) {
  let host = "redrelay.onrender.com";
  try {
    host = new URL(baseUrl || DEFAULT_CENTRAL_HUB_URL).host;
  } catch {}
  const dbNum = Number.isInteger(Number(db)) ? Math.max(0, Math.min(31, Number(db))) : 0;
  const params = new URLSearchParams();
  if (nodeId) params.set("node", String(nodeId));
  if (app) params.set("app", String(app).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24));
  if (consistency === "fast") params.set("consistency", "fast");
  const qs = params.toString();
  return "redrelay://" + encodeURIComponent(String(token || "")) + "@" + host + "/" + dbNum + (qs ? ("?" + qs) : "");
}

function maskRedRelayUri(rawUri) {
  const s = String(rawUri || "");
  return s.replace(/^(redrelays?:\/\/)([^:@/]+(?::[^@/]+)?)(@)/i, (_, p1, creds, p3) => {
    const clean = creds.includes(":") ? creds.split(":")[1] : creds;
    return p1 + clean.slice(0, 10) + "••••" + p3;
  });
}

module.exports = { DEFAULT_CENTRAL_HUB_URL, parseRedRelayUri, buildRedRelayUri, maskRedRelayUri };


