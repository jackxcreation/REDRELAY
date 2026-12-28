"use strict";

/**
 * Centralized Live Runtime Config Engine (DB Override -> process.env -> Default)
 * Allows instant hot-reloading of operational knobs without redeploying Hub.
 */

const CONFIG_SCOPE = "runtime_config";
const GLOBAL_OWNER = "global";
const GLOBAL_NODE = "global";

const SCHEMA = [
  // Connections & Backpressure
  { key: "maxWsPerToken", group: "connections", label: "Max WS per Token", type: "int", env: "MAX_WS_PER_TOKEN", defaultValue: 20, min: 1, max: 2000 },
  { key: "maxWsPerOwner", group: "connections", label: "Max WS per Owner", type: "int", env: "MAX_WS_PER_OWNER", defaultValue: 500, min: 1, max: 5000 },
  { key: "maxPendingPerNode", group: "connections", label: "Max Pending per Node", type: "int", env: "MAX_PENDING_PER_NODE", defaultValue: 200, min: 20, max: 5000 },
  { key: "commandTimeoutMs", group: "connections", label: "Command Timeout (ms)", type: "int", env: "COMMAND_TIMEOUT_MS", defaultValue: 8000, min: 1000, max: 60000 },

  // Bridge & Transfer Limits
  { key: "maxBridgeKeys", group: "bridge", label: "Max Bridge Keys", type: "int", env: "MAX_BRIDGE_KEYS", defaultValue: 10000, min: 100, max: 500000 },
  { key: "maxBridgeOps", group: "bridge", label: "Max Bridge Ops", type: "int", env: "MAX_BRIDGE_OPS", defaultValue: 20000, min: 100, max: 500000 },
  { key: "maxBridgeBytes", group: "bridge", label: "Max Bridge Bytes", type: "int", env: "MAX_BRIDGE_BYTES", defaultValue: 25 * 1024 * 1024, min: 1024 * 1024, max: 512 * 1024 * 1024 },
  { key: "maxBridgeQueueAgeMs", group: "bridge", label: "Max Bridge Queue Age (ms)", type: "int", env: "MAX_BRIDGE_QUEUE_AGE_MS", defaultValue: 15 * 60 * 1000, min: 10000, max: 86400000 },
  { key: "bridgeMarkerTtlSec", group: "bridge", label: "Bridge Marker TTL (sec)", type: "int", env: "BRIDGE_MARKER_TTL_SEC", defaultValue: 7 * 86400, min: 60, max: 2592000 },

  // Rate Limits & Platform Switches
  { key: "defaultTokenRateLimitPerMin", group: "rates", label: "Default Token Rate (/min)", type: "int", env: "DEFAULT_TOKEN_RATE_LIMIT_PER_MIN", defaultValue: 3000, min: 10, max: 60000 },
  { key: "maxTokenRateLimitCeiling", group: "rates", label: "Max Token Rate Ceiling (/min)", type: "int", env: "MAX_TOKEN_RATE_LIMIT_CEILING", defaultValue: 60000, min: 60, max: 200000 },
  { key: "directPeerEnabled", group: "switches", label: "Direct Peer Mode Enabled", type: "bool", env: "DIRECT_PEER_ENABLED", defaultValue: true },
  { key: "directPeerRequireDnsTxt", group: "switches", label: "Direct Peer Require DNS TXT", type: "bool", env: "DIRECT_PEER_REQUIRE_DNS_TXT", defaultValue: false },
  { key: "communityRelaysEnabled", group: "switches", label: "Community Regional Relays Enabled", type: "bool", env: "COMMUNITY_RELAYS_ENABLED", defaultValue: true },
  { key: "federationEnabled", group: "switches", label: "Global Mesh Federation Enabled", type: "bool", env: "FEDERATION_ENABLED", defaultValue: false },
  { key: "federationDirectoryUrl", group: "switches", label: "Federation Directory URL", type: "string", env: "FEDERATION_DIRECTORY_URL", defaultValue: "https://redrelay.onrender.com", maxLen: 260 },
  { key: "federationRegionCode", group: "switches", label: "Hub Federation Region Code", type: "string", env: "FEDERATION_REGION", defaultValue: "global", maxLen: 32 },
  { key: "federationContinent", group: "switches", label: "Hub Federation Continent", type: "string", env: "FEDERATION_CONTINENT", defaultValue: "", maxLen: 8 },
  { key: "federationRelayWssUrl", group: "switches", label: "Hub Contributed Relay WSS URL", type: "string", env: "FEDERATION_RELAY_WSS_URL", defaultValue: "", maxLen: 260 },
  { key: "webrtcP2pEnabled", group: "switches", label: "WebRTC P2P DataChannel Enabled", type: "bool", env: "WEBRTC_P2P_ENABLED", defaultValue: true },
  { key: "webrtcStunUrls", group: "switches", label: "WebRTC STUN Server URLs (CSV)", type: "string", env: "WEBRTC_STUN_URLS", defaultValue: "stun:stun.cloudflare.com:3478,stun:global.stun.twilio.com:3478,stun:stun.l.google.com:19302", maxLen: 500 },
  { key: "meshAutoBanThreshold", group: "switches", label: "Mesh Relay Auto-Ban Violation Threshold", type: "int", env: "MESH_AUTO_BAN_THRESHOLD", defaultValue: 1, min: 1, max: 10 },
  { key: "meshDropSpikePct", group: "switches", label: "Mesh Relay Drop Spike Quarantine (%)", type: "int", env: "MESH_DROP_SPIKE_PCT", defaultValue: 35, min: 10, max: 95 },
  { key: "signupEnabled", group: "switches", label: "Public Signups Enabled", type: "bool", env: "SIGNUP_ENABLED", defaultValue: true },
  { key: "maintenanceMode", group: "switches", label: "Maintenance Mode", type: "bool", env: "MAINTENANCE_MODE", defaultValue: false },
  { key: "maintenanceMessage", group: "switches", label: "Maintenance Banner Message", type: "string", env: "MAINTENANCE_MESSAGE", defaultValue: "", maxLen: 280 },

  // Version & Rollout Controls
  { key: "targetAgentNpmVersion", group: "rollout", label: "Target Agent npm Version", type: "string", env: "REDRELAY_AGENT_NPM_VERSION", defaultValue: "3.4.0", maxLen: 32 },
  { key: "minAndroidApkVersion", group: "rollout", label: "Min Android APK Version", type: "string", env: "ANDROID_MIN_VERSION", defaultValue: "3.4.0", maxLen: 32 },
  { key: "forceUpdateBanner", group: "rollout", label: "Force Update Banner", type: "bool", env: "FORCE_UPDATE_BANNER", defaultValue: false },

  // External Backup OAuth Config (public client ID & redirect URI only; secret stays server env only)
  { key: "supabaseOauthClientId", group: "switches", label: "Supabase OAuth Client ID", type: "string", env: "SUPABASE_OAUTH_CLIENT_ID", defaultValue: "", maxLen: 160 },
  { key: "supabaseOauthRedirectUri", group: "switches", label: "Supabase OAuth Redirect URI", type: "string", env: "SUPABASE_OAUTH_REDIRECT_URI", defaultValue: "https://redrelay.onrender.com/api/backups/oauth/supabase/callback", maxLen: 260 },

  // Live Mobile App Control & Device Capability Auto-Tuning (managed via Admin Vault)
  { key: "androidApkUrl", group: "mobile_app", label: "Android APK Download URL", type: "string", env: "ANDROID_APK_URL", defaultValue: "https://github.com/jackxcreation/REDRELAY/releases/latest", maxLen: 320 },
  { key: "androidLatestVersion", group: "mobile_app", label: "Android Latest Version", type: "string", env: "ANDROID_LATEST_VERSION", defaultValue: "3.4.0", maxLen: 32 },
  { key: "androidMinVersion", group: "mobile_app", label: "Android Min Supported Version", type: "string", env: "ANDROID_MIN_SUPPORTED_VERSION", defaultValue: "1.0.0", maxLen: 32 },
  { key: "androidForceUpdate", group: "mobile_app", label: "Android Force Update", type: "bool", env: "ANDROID_FORCE_UPDATE", defaultValue: false },
  { key: "androidReleaseNotes", group: "mobile_app", label: "Android Release Notes", type: "string", env: "ANDROID_RELEASE_NOTES", defaultValue: "Zero-Trust RRM1 Mesh, Auto-Tuned Limits & Multi-DB Backups", maxLen: 500 },
  { key: "androidMaintenanceMode", group: "mobile_app", label: "Android App Maintenance Mode", type: "bool", env: "ANDROID_MAINTENANCE_MODE", defaultValue: false },
  { key: "androidMaintenanceMessage", group: "mobile_app", label: "Android Maintenance Message", type: "string", env: "ANDROID_MAINTENANCE_MESSAGE", defaultValue: "RedRelay Central Hub is undergoing scheduled maintenance.", maxLen: 280 },
  { key: "maxAppWsPerUser", group: "mobile_app", label: "Max App WS per User", type: "int", env: "MAX_APP_WS_PER_USER", defaultValue: 5, min: 1, max: 100 },
  { key: "maxAppWsPerIp", group: "mobile_app", label: "Max App WS per IP", type: "int", env: "MAX_APP_WS_PER_IP", defaultValue: 20, min: 2, max: 500 },
  { key: "maxAppWsGlobal", group: "mobile_app", label: "Max App WS Global", type: "int", env: "MAX_APP_WS_GLOBAL", defaultValue: 5000, min: 50, max: 100000 },
  { key: "androidAutoTuneEnabled", group: "mobile_app", label: "Android Device Auto-Tune Enabled", type: "bool", env: "ANDROID_AUTO_TUNE_ENABLED", defaultValue: true },
  { key: "androidMaxLanOverride", group: "mobile_app", label: "Android LAN Peer Override (0=Auto)", type: "int", env: "ANDROID_MAX_LAN_OVERRIDE", defaultValue: 0, min: 0, max: 200 },
  { key: "androidMaxWebRtcOverride", group: "mobile_app", label: "Android WebRTC Peer Override (0=Auto)", type: "int", env: "ANDROID_MAX_WEBRTC_OVERRIDE", defaultValue: 0, min: 0, max: 48 },
  { key: "androidMaxRelayOverride", group: "mobile_app", label: "Android Relay Tunnel Override (0=Auto)", type: "int", env: "ANDROID_MAX_RELAY_OVERRIDE", defaultValue: 0, min: 0, max: 64 },
  { key: "androidMaxInFlightOverride", group: "mobile_app", label: "Android In-Flight Override (0=Auto)", type: "int", env: "ANDROID_MAX_INFLIGHT_OVERRIDE", defaultValue: 0, min: 0, max: 1536 },
  { key: "blockedAppVersions", group: "mobile_app", label: "Blocked Android APK Versions (CSV)", type: "string", env: "BLOCKED_APP_VERSIONS", defaultValue: "", maxLen: 400 }
];

const SCHEMA_MAP = new Map(SCHEMA.map((d) => [d.key, d]));

const dbOverrides = new Map(); // key -> validated value
let _systemConfigModel = null;
let _auditHook = null;

function parseValue(def, raw) {
  if (def.type === "int") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw Object.assign(new Error(def.key + " must be a finite number"), { statusCode: 400 });
    const rounded = Math.round(n);
    if (rounded < def.min || rounded > def.max) {
      throw Object.assign(new Error(def.key + " must be between " + def.min + " and " + def.max), { statusCode: 400 });
    }
    return rounded;
  }
  if (def.type === "bool") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true" || raw === "1" || raw === 1) return true;
    if (raw === "false" || raw === "0" || raw === 0) return false;
    throw Object.assign(new Error(def.key + " must be a boolean"), { statusCode: 400 });
  }
  const s = String(raw ?? "").trim().slice(0, def.maxLen || 280);
  return s;
}

function readEnvValue(def) {
  const raw = process.env[def.env];
  if (raw === undefined || raw === null || String(raw).trim() === "") return { present: false, value: undefined };
  try {
    return { present: true, value: parseValue(def, raw) };
  } catch {
    return { present: false, value: undefined };
  }
}

function resolve(key) {
  const def = SCHEMA_MAP.get(key);
  if (!def) return { value: undefined, source: "unknown", envValue: undefined, defaultValue: undefined };
  const envInfo = readEnvValue(def);
  if (dbOverrides.has(key)) {
    return { value: dbOverrides.get(key), source: "db", envValue: envInfo.present ? envInfo.value : null, defaultValue: def.defaultValue };
  }
  if (envInfo.present) {
    return { value: envInfo.value, source: "env", envValue: envInfo.value, defaultValue: def.defaultValue };
  }
  return { value: def.defaultValue, source: "default", envValue: null, defaultValue: def.defaultValue };
}

function get(key) {
  return resolve(key).value;
}

function getAll() {
  return SCHEMA.map((def) => {
    const r = resolve(def.key);
    return {
      key: def.key,
      group: def.group,
      label: def.label,
      type: def.type,
      env: def.env,
      min: def.min !== undefined ? def.min : null,
      max: def.max !== undefined ? def.max : null,
      maxLen: def.maxLen !== undefined ? def.maxLen : null,
      value: r.value,
      source: r.source,
      envValue: r.envValue,
      defaultValue: r.defaultValue
    };
  });
}

function init({ SystemConfigModel, onAudit } = {}) {
  if (SystemConfigModel) _systemConfigModel = SystemConfigModel;
  if (typeof onAudit === "function") _auditHook = onAudit;
}

async function persistOverrides() {
  if (!_systemConfigModel) return;
  const obj = {};
  for (const [k, v] of dbOverrides.entries()) obj[k] = v;
  try {
    await _systemConfigModel.findOneAndUpdate(
      { ownerId: GLOBAL_OWNER, nodeId: GLOBAL_NODE, scope: CONFIG_SCOPE },
      { $set: { config: obj, updatedAt: new Date() } },
      { upsert: true, returnDocument: "after" }
    );
  } catch (err) {
    console.warn("[RuntimeConfig] persist warning:", err && err.message);
  }
}

async function loadFromDb(modelOverride) {
  const model = modelOverride || _systemConfigModel;
  if (!model) return 0;
  try {
    const doc = await model.findOne({ ownerId: GLOBAL_OWNER, nodeId: GLOBAL_NODE, scope: CONFIG_SCOPE }).lean();
    const cfg = doc && doc.config && typeof doc.config === "object" ? doc.config : {};
    let loaded = 0;
    for (const [k, v] of Object.entries(cfg)) {
      const def = SCHEMA_MAP.get(k);
      if (!def) continue;
      try {
        dbOverrides.set(k, parseValue(def, v));
        loaded++;
      } catch {}
    }
    return loaded;
  } catch {
    return 0;
  }
}

async function set(key, rawValue, opts) {
  const def = SCHEMA_MAP.get(key);
  if (!def) throw Object.assign(new Error("Unknown runtime config key: " + key), { statusCode: 404 });
  const o = opts || {};
  const oldValue = get(key);
  const newValue = parseValue(def, rawValue);
  dbOverrides.set(key, newValue);
  if (o.persist !== false) await persistOverrides();
  const entry = {
    key,
    oldValue,
    newValue,
    source: "db",
    actor: String(o.actor || "system"),
    timestamp: new Date().toISOString()
  };
  if (_auditHook) {
    try { _auditHook({ action: "runtime_config_updated", ...entry }); } catch {}
  }
  return entry;
}

async function reset(key, opts) {
  const def = SCHEMA_MAP.get(key);
  if (!def) throw Object.assign(new Error("Unknown runtime config key: " + key), { statusCode: 404 });
  const o = opts || {};
  const oldValue = get(key);
  dbOverrides.delete(key);
  if (o.persist !== false) await persistOverrides();
  const next = resolve(key);
  const entry = {
    key,
    oldValue,
    newValue: next.value,
    source: next.source,
    actor: String(o.actor || "system"),
    timestamp: new Date().toISOString()
  };
  if (_auditHook) {
    try { _auditHook({ action: "runtime_config_reset", ...entry }); } catch {}
  }
  return entry;
}

function clearOverridesForTest() {
  dbOverrides.clear();
}

module.exports = {
  SCHEMA,
  CONFIG_SCOPE,
  init,
  loadFromDb,
  get,
  resolve,
  getAll,
  set,
  reset,
  clearOverridesForTest
};
