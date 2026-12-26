#!/usr/bin/env node
/**
 * RedRelay Live Pre-Launch Production Smoke Script
 * Zero dependencies — uses Node 20+ built-in fetch().
 *
 * Env vars:
 *   HUB_URL       Base URL to test (default: https://redrelay.onrender.com)
 *   REDRELAY_URI  Optional connection URI for live E2E HTTP gateway round-trip:
 *                 redrelay://<token>@redrelay.onrender.com/<db>?node=<nodeId>
 *   TIMEOUT_MS    Per-request timeout in ms (default: 15000)
 */

const HUB_URL = String(process.env.HUB_URL || "https://redrelay.onrender.com").replace(/\/+$/, "");
const REDRELAY_URI = String(process.env.REDRELAY_URI || "").trim();
const TIMEOUT_MS = Math.max(1000, Math.min(60000, Number(process.env.TIMEOUT_MS || 15000)));
const SMOKE_KEY = `${String(process.env.REDRELAY_KEY_PREFIX || "").trim()}__rr_prelaunch_smoke`;

const PUBLIC_PAGES = [
  "/",
  "/login",
  "/signup",
  "/console",
  "/status",
  "/support",
  "/privacy",
  "/terms",
  "/free-redis-hosting",
  "/redis-alternative",
  "/termux-redis-server"
];

const results = [];

function record(category, check, ok, ms, detail = "") {
  results.push({ category, check, status: ok ? "PASS" : "FAIL", ms: Math.round(ms), detail });
}

async function fetchWithTimeout(url, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  const start = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, redirect: "follow" });
    const ms = performance.now() - start;
    return { res, ms };
  } finally {
    clearTimeout(timer);
  }
}

function extractTitle(html) {
  const m = String(html || "").match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, " ").trim() : "";
}

function parseRedRelayUri(rawUri) {
  let normalized = String(rawUri || "").trim();
  if (/^redrelays:\/\//i.test(normalized)) {
    normalized = "https://" + normalized.slice("redrelays://".length);
  } else if (/^redrelay:\/\//i.test(normalized)) {
    normalized = "https://" + normalized.slice("redrelay://".length);
  } else if (/^wss:\/\//i.test(normalized)) {
    normalized = "https://" + normalized.slice("wss://".length);
  } else if (/^ws:\/\//i.test(normalized)) {
    normalized = "http://" + normalized.slice("ws://".length);
  } else if (!/^https?:\/\//i.test(normalized)) {
    throw new Error("Unsupported REDRELAY_URI scheme");
  }
  const u = new URL(normalized);
  const rawUser = decodeURIComponent(u.username || "");
  const rawPass = decodeURIComponent(u.password || "");
  const token = rawPass || rawUser;
  if (!token) throw new Error("REDRELAY_URI missing token");

  const isLocal = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname.toLowerCase());
  const scheme = /^http:/i.test(rawUri) || (isLocal && !/^redrelays:|^wss:|^https:/i.test(rawUri)) ? "http:" : "https:";
  const baseUrl = scheme + "//" + u.host;

  let db = 0;
  let nodeId = u.searchParams.get("node") || u.searchParams.get("nodeId") || null;
  const p = u.pathname.replace(/\/+$/, "");
  const v1Match = p.match(/^\/v1\/([a-zA-Z0-9_-]+)\/db\/(\d+)$/);
  const dbMatch = p.match(/^\/db\/(\d+)$/);
  const numMatch = p.match(/^\/(\d+)$/);
  if (v1Match) {
    if (!nodeId) nodeId = v1Match[1];
    db = Number(v1Match[2]);
  } else if (dbMatch) {
    db = Number(dbMatch[1]);
  } else if (numMatch) {
    db = Number(numMatch[1]);
  } else if (u.searchParams.has("db")) {
    db = Number(u.searchParams.get("db"));
  }
  if (!Number.isInteger(db) || db < 0 || db > 31) {
    throw new Error("REDRELAY_URI db must be integer 0..31");
  }
  const prefix = nodeId ? `/v1/${encodeURIComponent(nodeId)}/db/${db}` : `/db/${db}`;
  return { baseUrl, token, db, nodeId, endpoint: `${baseUrl}${prefix}` };
}

function isDbReady(json) {
  if (!json || typeof json !== "object") return false;
  if (json.ok === false || json.ready === false) return false;
  if (json.mongo === "disconnected" || json.db === "disconnected") return false;
  if (json.database && typeof json.database === "object" && json.database.ready === false) return false;
  if (json.checks && typeof json.checks === "object") {
    if (json.checks.db === false || json.checks.mongo === false || json.checks.mongodb === false) return false;
    if (typeof json.checks.db === "string" && /down|fail|error|disconnect/i.test(json.checks.db)) return false;
    if (typeof json.checks.mongo === "string" && /down|fail|error|disconnect/i.test(json.checks.mongo)) return false;
  }
  return json.ok === true || json.ready === true || json.status === "ok" || json.status === "ready";
}

function isHealthOk(json) {
  return Boolean(json && typeof json === "object" && json.ok === true && json.status === "healthy");
}

async function checkHealth() {
  for (const path of ["/health", "/health/ready"]) {
    const start = performance.now();
    try {
      const { res, ms } = await fetchWithTimeout(`${HUB_URL}${path}`);
      const text = await res.text();
      let json = null;
      let validJson = false;
      try { json = JSON.parse(text); validJson = true; } catch {}
      const stateOk = path === "/health/ready" ? isDbReady(json) : isHealthOk(json);
      const ok = res.status === 200 && validJson && stateOk;
      const detail = ok
        ? `HTTP 200${json && json.status ? ` status=${json.status}` : ""}${path === "/health/ready" ? " db=ready" : " healthy=true"}`
        : `HTTP ${res.status} json=${validJson}${path === "/health/ready" ? ` dbReady=${stateOk}` : ` healthy=${stateOk}`} body=${text.slice(0, 80)}`;
      record("Health", `GET ${path}`, ok, ms, detail);
    } catch (err) {
      record("Health", `GET ${path}`, false, performance.now() - start, err.message);
    }
  }
}

async function checkPublicApis() {
  for (const path of ["/api/public/status", "/api/public/announcement"]) {
    const start = performance.now();
    try {
      const { res, ms } = await fetchWithTimeout(`${HUB_URL}${path}`);
      const text = await res.text();
      let validJson = false;
      try { JSON.parse(text); validJson = true; } catch {}
      const ok = res.status === 200 && validJson;
      record("API", `GET ${path}`, ok, ms, ok ? "HTTP 200 valid JSON" : `HTTP ${res.status} json=${validJson}`);
    } catch (err) {
      record("API", `GET ${path}`, false, performance.now() - start, err.message);
    }
  }
}

async function checkPublicPagesAndHeaders() {
  let rootHeaders = null;
  for (const path of PUBLIC_PAGES) {
    const start = performance.now();
    try {
      const { res, ms } = await fetchWithTimeout(`${HUB_URL}${path}`);
      if (path === "/") rootHeaders = res.headers;
      const html = await res.text();
      const title = extractTitle(html);
      const has5xx = res.status >= 500;
      const ok = res.status === 200 && !has5xx && title.length > 0;
      const detail = ok
        ? `HTTP 200 "${title.slice(0, 48)}"`
        : `HTTP ${res.status}${title ? ` "${title.slice(0, 40)}"` : " (missing <title>)"}`;
      record("Pages", `GET ${path}`, ok, ms, detail);
    } catch (err) {
      record("Pages", `GET ${path}`, false, performance.now() - start, err.message);
    }
  }

  if (rootHeaders) {
    const xcto = rootHeaders.get("x-content-type-options") || "";
    const xfo = rootHeaders.get("x-frame-options") || "";
    const csp = rootHeaders.get("content-security-policy") || "";
    const hasNosniff = /nosniff/i.test(xcto);
    const hasFrameGuard = Boolean(xfo) || /frame-ancestors/i.test(csp);
    record("Security", "X-Content-Type-Options", hasNosniff, 0, xcto || "(missing)");
    record("Security", "X-Frame-Options / CSP", hasFrameGuard, 0, [
      xfo ? `XFO=${xfo}` : "",
      csp ? `CSP=present(${csp.length}B)` : ""
    ].filter(Boolean).join(" ") || "(missing)");
  } else {
    record("Security", "Security headers", false, 0, "Root page fetch failed");
  }
}

async function gatewayCmd(cfg, cmdArray) {
  const { res, ms } = await fetchWithTimeout(cfg.endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
      "X-App-Name": "prelaunch-smoke",
      "X-RedRelay-Consistency": "strong",
      "X-Timeout-Ms": String(Math.min(15000, TIMEOUT_MS))
    },
    body: JSON.stringify(cmdArray)
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status} non-JSON` }));
  return { res, ms, data };
}

async function checkGatewayE2E() {
  if (!REDRELAY_URI) {
    console.log("\n[INFO] REDRELAY_URI not set — skipping live E2E gateway PING/SET/GET/DEL check.");
    return;
  }
  let cfg;
  try {
    cfg = parseRedRelayUri(REDRELAY_URI);
  } catch (err) {
    record("E2E", "Parse REDRELAY_URI", false, 0, err.message);
    return;
  }

  const steps = [
    { name: "PING", cmd: ["PING"], verify: (r) => r === "PONG" },
    { name: `SET ${SMOKE_KEY} ok EX 30`, cmd: ["SET", SMOKE_KEY, "ok", "EX", "30"], verify: (r) => r === "OK" },
    { name: `GET ${SMOKE_KEY}`, cmd: ["GET", SMOKE_KEY], verify: (r) => r === "ok" },
    { name: `DEL ${SMOKE_KEY}`, cmd: ["DEL", SMOKE_KEY], verify: (r) => Number(r) === 1 }
  ];

  for (const step of steps) {
    const start = performance.now();
    try {
      const { res, ms, data } = await gatewayCmd(cfg, step.cmd);
      const ok = res.ok && data.ok && step.verify(data.result);
      const detail = ok
        ? `result=${JSON.stringify(data.result)} rtt=${Math.round(ms)}ms`
        : `HTTP ${res.status} error=${data.error || JSON.stringify(data.result)}`;
      record("E2E", step.name, ok, ms, detail);
    } catch (err) {
      record("E2E", step.name, false, performance.now() - start, err.message);
    }
  }
}

function printTable() {
  const rows = results.map((r) => ({
    Category: r.category,
    Check: r.check,
    Status: r.status,
    "Latency (ms)": r.ms,
    Detail: r.detail
  }));
  const widths = {
    Category: Math.max(8, ...rows.map((r) => r.Category.length)),
    Check: Math.max(5, ...rows.map((r) => r.Check.length)),
    Status: 6,
    Latency: 12
  };
  const sep = `+-${"-".repeat(widths.Category)}-+-${"-".repeat(widths.Check)}-+-${"-".repeat(widths.Status)}-+-${"-".repeat(widths.Latency)}-+`;
  console.log(`\nRedRelay Pre-Launch Smoke Report — ${HUB_URL}`);
  console.log(sep);
  console.log(
    `| ${"Category".padEnd(widths.Category)} | ${"Check".padEnd(widths.Check)} | ${"Status".padEnd(widths.Status)} | ${"Latency (ms)".padStart(widths.Latency)} | Detail`
  );
  console.log(sep);
  for (const r of results) {
    console.log(
      `| ${r.category.padEnd(widths.Category)} | ${r.check.padEnd(widths.Check)} | ${r.status.padEnd(widths.Status)} | ${String(r.ms).padStart(widths.Latency)} | ${r.detail}`
    );
  }
  console.log(sep);

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed} passed, ${failed} failed (${results.length} total checks).`);
  if (failed > 0) process.exitCode = 1;
}

async function main() {
  await checkHealth();
  await checkPublicApis();
  await checkPublicPagesAndHeaders();
  await checkGatewayE2E();
  printTable();
}

main().catch((err) => {
  console.error("Fatal smoke test error:", err);
  process.exitCode = 1;
});
