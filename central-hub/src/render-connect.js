"use strict";

// Render Connect: hub-side client for the Render public API.
// The user's Render API key is only ever sent to api.render.com as a Bearer
// header. It is never placed in service env vars, never returned to the
// frontend, and never logged here.

const RENDER_API_BASE = "https://api.render.com/v1";
const RENDER_REGIONS = ["singapore", "oregon", "ohio", "frankfurt", "virginia"];
const RENDER_PLANS = ["free", "starter"];
const DEFAULT_NODE_REPO = "https://github.com/jackxcreation/REDRELAY";

function sanitizeRegion(raw) {
  const r = String(raw || "singapore").trim().toLowerCase();
  return RENDER_REGIONS.includes(r) ? r : "singapore";
}

function sanitizePlan(raw) {
  const p = String(raw || "free").trim().toLowerCase();
  return RENDER_PLANS.includes(p) ? p : "free";
}

function sanitizeServiceSlug(raw) {
  const s = String(raw || "redrelay-cloud-node").trim().toLowerCase()
    .replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  return (s || "redrelay-cloud-node").slice(0, 48);
}

function isPlausibleRenderApiKey(raw) {
  const k = String(raw || "").trim();
  // Render keys are opaque bearer tokens; reject obvious junk / whitespace /
  // header-injection attempts without hard-coding a prefix Render may change.
  return k.length >= 16 && k.length <= 256 && /^[A-Za-z0-9._\-+/=]+$/.test(k);
}

function isValidOwnerId(raw) {
  return /^(tea|own)-[A-Za-z0-9_-]{4,64}$/.test(String(raw || "").trim());
}

function isValidServiceId(raw) {
  return /^srv-[A-Za-z0-9_-]{4,64}$/.test(String(raw || "").trim());
}

// Build the POST /v1/services body. Shape verified against Render API docs:
// type/name/ownerId/repo/branch/autoDeployTrigger/envVars at top level,
// runtime/plan/region/envSpecificDetails/healthCheckPath in serviceDetails.
function buildCreateServicePayload(opts) {
  const o = opts || {};
  const slug = sanitizeServiceSlug(o.serviceName);
  const pkgVer = String(o.agentVersion || "3.2.4").replace(/[^0-9a-zA-Z.-]/g, "") || "3.2.4";
  const hubUrl = String(o.hubUrl || "https://redrelay.onrender.com").replace(/\/+$/, "");
  const repo = String(o.repo || DEFAULT_NODE_REPO).trim();
  return {
    type: "web_service",
    name: slug,
    ownerId: String(o.ownerId || "").trim(),
    repo,
    branch: String(o.branch || "main").trim() || "main",
    autoDeployTrigger: "off",
    envVars: [
      { key: "NODE_VERSION", value: "20" },
      { key: "REDRELAY_HUB_URL", value: hubUrl },
      { key: "REDRELAY_CLOUD_KEY", value: String(o.cloudKey || "") },
      { key: "REDRELAY_NODE_NAME", value: slug },
      { key: "REDRELAY_MAX_MEMORY", value: String(o.maxMemory || "220mb") }
    ],
    serviceDetails: {
      runtime: "node",
      plan: sanitizePlan(o.plan),
      region: sanitizeRegion(o.region),
      envSpecificDetails: {
        buildCommand: "npm install --no-audit --no-fund redrelay@" + pkgVer,
        startCommand: "npx redrelay start"
      },
      healthCheckPath: "/health"
    }
  };
}

function normalizeOwners(body) {
  const list = Array.isArray(body) ? body : [];
  return list.map((entry) => {
    const owner = (entry && entry.owner) || entry || {};
    return {
      id: String(owner.id || ""),
      name: String(owner.name || owner.email || owner.id || "Workspace"),
      email: String(owner.email || ""),
      type: String(owner.type || "")
    };
  }).filter((o) => isValidOwnerId(o.id));
}

function normalizeService(body) {
  const svc = (body && body.service) || body || {};
  const details = svc.serviceDetails || {};
  return {
    id: String(svc.id || ""),
    name: String(svc.name || ""),
    type: String(svc.type || ""),
    suspended: String(svc.suspended || "not_suspended"),
    url: String(details.url || ""),
    region: String(details.region || ""),
    plan: String(details.plan || ""),
    deployId: String((body && body.deployId) || "")
  };
}

function renderApiError(status, body) {
  let msg = "";
  if (body && typeof body === "object") msg = String(body.message || body.error || "");
  if (status === 401 || status === 403) {
    return Object.assign(new Error("Render API key rejected (HTTP " + status + "). Check the key and that it has Services read & write permission for this workspace."), { statusCode: 400 });
  }
  if (status === 429) {
    return Object.assign(new Error("Render API rate limit hit. Wait a minute and try again."), { statusCode: 429 });
  }
  const err = new Error("Render API error (HTTP " + status + ")" + (msg ? ": " + msg.slice(0, 300) : ""));
  err.statusCode = status >= 400 && status < 500 ? 400 : 502;
  return err;
}

// fetchImpl injectable for tests. Never logs the key or request headers.
async function renderApi(fetchImpl, apiKey, method, apiPath, body) {
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(RENDER_API_BASE + apiPath, {
    method,
    redirect: "error",
    headers: {
      "Authorization": "Bearer " + String(apiKey || "").trim(),
      "Accept": "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      "User-Agent": "RedRelay-Hub-RenderConnect/1.0"
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000)
  });
  const text = await res.text().catch(() => "");
  let parsed = null;
  if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
  if (!res.ok) throw renderApiError(res.status, parsed);
  return parsed;
}

module.exports = {
  RENDER_API_BASE,
  RENDER_REGIONS,
  RENDER_PLANS,
  DEFAULT_NODE_REPO,
  sanitizeRegion,
  sanitizePlan,
  sanitizeServiceSlug,
  isPlausibleRenderApiKey,
  isValidOwnerId,
  isValidServiceId,
  buildCreateServicePayload,
  normalizeOwners,
  normalizeService,
  renderApiError,
  renderApi
};
