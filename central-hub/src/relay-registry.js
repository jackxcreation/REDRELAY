"use strict";

const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { RegionalRelay } = require("./models");
const { hmacTokenHash, safeEqual, randomHex, isPrivateOrReservedIp } = require("./utils/crypto");
const runtimeConfig = require("./runtime-config");
const meshCrypto = require("./mesh-crypto");

/**
 * RedRelay Control Plane: Multi-Region Edge Relay Registry & Geo/RTT Router
 * - MongoDB-backed + hot in-memory maps
 * - Strict zero-trust metadata blindness (relays ONLY ever receive opaque routeId)
 * - 4-Tier Ranked Connection Plan: LAN -> P2P (IPv6/WebRTC) -> Regional Relay -> Hub Fallback
 * - Real-time lifecycle: relay_heartbeat, relay_drain, relay_ready, relay_integrity_violation
 * - Auto-quarantine & permanent credential revocation on integrity violation or drop spikes
 * - <500ms seamless migration of active sessions to next healthiest relay or Main Hub
 * - Centralized revocation: kick/token-revoke/panic broadcasts relay_revoke_route + direct_peer_revoke
 */

const VALID_RELAY_STATES = new Set(["ACTIVE", "DRAINING", "COOLDOWN", "QUARANTINED"]);
const VALID_RELAY_POLICIES = new Set(["auto", "official_only", "strict_two_hop"]);
const VALID_CONTINENTS = new Set(["AF", "AS", "EU", "NA", "SA", "OC"]);
const DEFAULT_STUN_SERVERS = Object.freeze([
  "stun:stun.cloudflare.com:3478",
  "stun:global.stun.twilio.com:3478",
  "stun:stun.l.google.com:19302"
]);
const WEBRTC_SIGNAL_RATE_LIMIT = 30;
const WEBRTC_SIGNAL_WINDOW_MS = 15000;
const BASELINE_SAMPLE_WINDOW = 5;
const RTT_DRAIN_SUSTAIN_MS = 3000;
const MAX_JITTER_MS = 60;
const MAX_PACKET_LOSS_PCT = 3;

const COUNTRY_TO_CONTINENT = Object.freeze({
  US: "NA", CA: "NA", MX: "NA",
  BR: "SA", AR: "SA", CL: "SA", CO: "SA", PE: "SA", UY: "SA", EC: "SA",
  GB: "EU", DE: "EU", FR: "EU", NL: "EU", ES: "EU", IT: "EU", PL: "EU", SE: "EU", NO: "EU", FI: "EU", IE: "EU", CH: "EU", AT: "EU", BE: "EU", PT: "EU", RO: "EU", TR: "EU", UA: "EU", RU: "EU",
  ZA: "AF", NG: "AF", KE: "AF", EG: "AF", MA: "AF", GH: "AF", ET: "AF", TZ: "AF", SN: "AF", TN: "AF",
  IN: "AS", SG: "AS", JP: "AS", KR: "AS", CN: "AS", ID: "AS", MY: "AS", TH: "AS", VN: "AS", PH: "AS", PK: "AS", BD: "AS", AE: "AS", SA: "AS", IL: "AS", TW: "AS", HK: "AS",
  AU: "OC", NZ: "OC"
});

const REGION_CENTROIDS = Object.freeze({
  "us-east": [39.0, -77.5], "us-west": [37.7, -122.4], "na-east": [40.7, -74.0], "na-west": [34.0, -118.2],
  "sa-east": [-23.5, -46.6], "sa-west": [-33.4, -70.6],
  "eu-central": [50.1, 8.7], "eu-west": [53.3, -6.3], "eu-north": [59.3, 18.1], "eu-south": [40.4, -3.7],
  "af-south": [-26.2, 28.0], "af-west": [6.5, 3.4], "af-east": [-1.3, 36.8], "af-north": [30.0, 31.2],
  "me-central": [25.2, 55.3],
  "ap-south": [19.1, 72.9], "ap-southeast": [1.3, 103.8], "ap-northeast": [35.7, 139.7], "ap-east": [22.3, 114.2],
  "in-odisha": [20.3, 85.8], "in-mumbai": [19.1, 72.9], "in-delhi": [28.6, 77.2], "sg": [1.3, 103.8],
  "oc-east": [-33.9, 151.2], "global": [20.0, 0.0]
});

const CONTINENT_TO_DEFAULT_REGION = Object.freeze({
  NA: "us-east", SA: "sa-east", EU: "eu-central", AF: "af-south", AS: "ap-southeast", OC: "oc-east"
});

function normalizeContinent(val, countryCode) {
  const c = String(val || "").trim().toUpperCase();
  if (VALID_CONTINENTS.has(c)) return c;
  const cc = String(countryCode || "").trim().toUpperCase();
  return COUNTRY_TO_CONTINENT[cc] || "";
}

function normalizeCountryList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(/[\s,]+/);
  return Array.from(new Set(
    arr.map((x) => String(x || "").trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x))
  )).slice(0, 64);
}

function normalizeContinentList(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(/[\s,]+/);
  return Array.from(new Set(
    arr.map((x) => String(x || "").trim().toUpperCase()).filter((x) => VALID_CONTINENTS.has(x))
  ));
}

function computeMedian(nums) {
  const clean = nums.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : Number(((clean[mid - 1] + clean[mid]) / 2).toFixed(2));
}

function resolveRegionCoords(regionCode, lat, lon, continent) {
  const la = Number(lat);
  const lo = Number(lon);
  if (lat !== null && lat !== undefined && lon !== null && lon !== undefined && Number.isFinite(la) && Number.isFinite(lo) && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
    // Coarsely rounded (~11km) — never precise GPS
    return { lat: Math.round(la * 10) / 10, lon: Math.round(lo * 10) / 10 };
  }
  const rc = sanitizeRelayRegion(regionCode, "");
  if (rc && REGION_CENTROIDS[rc]) return { lat: REGION_CENTROIDS[rc][0], lon: REGION_CENTROIDS[rc][1] };
  const defR = continent && CONTINENT_TO_DEFAULT_REGION[continent];
  if (defR && REGION_CENTROIDS[defR]) return { lat: REGION_CENTROIDS[defR][0], lon: REGION_CENTROIDS[defR][1] };
  return { lat: null, lon: null };
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if ([lat1, lon1, lat2, lon2].some((v) => typeof v !== "number" || !Number.isFinite(v))) return null;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function extractGeoFromHeaders(headers) {
  const h = (headers && typeof headers === "object") ? headers : {};
  const pick = (k) => String(h[k] || h[k.toLowerCase()] || "").trim();
  const rawCountry = (pick("cf-ipcountry") || pick("x-vercel-ip-country") || pick("x-geo-country") || pick("x-country-code")).toUpperCase();
  const country = /^[A-Z]{2}$/.test(rawCountry) && rawCountry !== "XX" ? rawCountry : "";
  const continent = normalizeContinent(pick("cf-ipcontinent") || pick("x-geo-continent"), country);
  const rawRegion = pick("x-geo-region") || pick("x-vercel-ip-country-region") || "";
  const regionCode = sanitizeRelayRegion(rawRegion || (continent ? CONTINENT_TO_DEFAULT_REGION[continent] : "global"), "global");
  const rawLat = pick("cf-iplatitude") || pick("x-vercel-ip-latitude") || pick("x-geo-lat");
  const rawLon = pick("cf-iplongitude") || pick("x-vercel-ip-longitude") || pick("x-geo-lon");
  const coords = resolveRegionCoords(regionCode, rawLat === "" ? null : Number(rawLat), rawLon === "" ? null : Number(rawLon), continent);
  return { country, continent, regionCode, lat: coords.lat, lon: coords.lon };
}

function getWebRtcStunUrls() {
  const raw = String(runtimeConfig.get("webrtcStunUrls") || "").trim();
  if (!raw) return DEFAULT_STUN_SERVERS.slice();
  const parsed = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^stuns?:[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(s))
    .slice(0, 8);
  return parsed.length ? parsed : DEFAULT_STUN_SERVERS.slice();
}

function sanitizeLanEndpoints(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const ip = String(item.ip || "").trim().replace(/^::ffff:/i, "");
    const port = Math.floor(Number(item.port || 6390));
    if (!ip || ip.startsWith("127.") || ip.startsWith("169.254.") || ip.includes(":")) continue;
    if (!isPrivateOrReservedIp(ip)) continue;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
    if (!out.some((x) => x.ip === ip && x.port === port)) {
      out.push({ ip, port });
    }
  }
  return out;
}
const RELAY_STALE_HEARTBEAT_MS = 45000;
const POLICY_STRICTNESS = Object.freeze({
  auto: 0,
  official_only: 1,
  strict_two_hop: 2
});

function isDbConnectedForModel(Model) {
  return Boolean(Model && Model.db && Model.db.readyState === 1);
}

function normalizePolicy(raw) {
  const s = String(raw || "auto").trim().toLowerCase();
  return VALID_RELAY_POLICIES.has(s) ? s : "auto";
}

function resolveEffectiveRelayPolicy(tokenPolicy, requestedPolicy) {
  const tp = normalizePolicy(tokenPolicy);
  if (!requestedPolicy) return tp;
  const rp = normalizePolicy(requestedPolicy);
  // Client may tighten policy, never weaken the token's policy!
  return POLICY_STRICTNESS[rp] >= POLICY_STRICTNESS[tp] ? rp : tp;
}

function samePrivateSubnet24(ipA, ipB) {
  if (!ipA || !ipB) return false;
  const a = String(ipA).trim().replace(/^::ffff:/i, "");
  const b = String(ipB).trim().replace(/^::ffff:/i, "");
  if (!isPrivateOrReservedIp(a) || !isPrivateOrReservedIp(b)) return false;
  const pa = a.split(".");
  const pb = b.split(".");
  if (pa.length !== 4 || pb.length !== 4) return false;
  return pa[0] === pb[0] && pa[1] === pb[1] && pa[2] === pb[2];
}

function isPublicIpv6(addr) {
  if (!addr) return false;
  const clean = String(addr).trim().replace(/^\[|\]$/g, "");
  if (!clean.includes(":")) return false;
  return !isPrivateOrReservedIp(clean);
}

function sanitizeRelayEndpoints(raw) {
  const e = (raw && typeof raw === "object") ? raw : {};
  const wss = typeof e.wss === "string" ? e.wss.trim().slice(0, 260) : "";
  const ipv6 = typeof e.ipv6 === "string" ? e.ipv6.trim().slice(0, 128) : "";
  const lan = typeof e.lan === "string" ? e.lan.trim().slice(0, 128) : "";
  const webrtc = Boolean(e.webrtc);
  return { wss, ipv6, lan, webrtc };
}

function sanitizeRelayRegion(val, fallback) {
  return String(val || fallback || "global")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32) || (fallback || "global");
}

function loadMeshSigningKeys(envObj) {
  const env = envObj || process.env;
  const rawPriv = env.MESH_ED25519_PRIVATE_KEY || env.DIRECT_PEER_PRIVATE_KEY || "";
  const rawPub = env.MESH_ED25519_PUBLIC_KEY || env.DIRECT_PEER_PUBLIC_KEY || "";
  if (rawPriv) {
    try {
      const priv = meshCrypto.loadEd25519PrivateKey(rawPriv);
      if (priv) {
        const derivedPub = crypto.createPublicKey(priv);
        const pub = rawPub ? (meshCrypto.loadEd25519PublicKey(rawPub) || derivedPub) : derivedPub;
        const spki = pub.export({ type: "spki", format: "der" });
        return {
          privateKey: priv,
          publicKey: pub,
          publicKeyPem: pub.export({ type: "spki", format: "pem" }).toString("utf8"),
          publicKeyRawHex: spki.subarray(spki.length - 32).toString("hex"),
          ephemeral: false
        };
      }
    } catch {}
  }
  const gen = meshCrypto.generateEd25519KeyPair();
  return {
    privateKey: gen.privateKey,
    publicKey: gen.publicKey,
    publicKeyPem: gen.publicKeyPem,
    publicKeyRawHex: gen.publicKeyRawHex,
    ephemeral: true
  };
}

function createRelayRegistry(options) {
  const o = options || {};
  const persistToDb = o.persistToDb !== false;
  const env = o.env || process.env;
  const nowFn = typeof o.nowFn === "function" ? o.nowFn : () => Date.now();
  const auditFn = typeof o.onAudit === "function" ? o.onAudit : () => {};

  let keyPair = o.signingKeys || loadMeshSigningKeys(env);
  let onSendToNode = typeof o.sendToNodeControl === "function" ? o.sendToNodeControl : () => false;
  let onSendToClient = typeof o.sendToClientControl === "function" ? o.sendToClientControl : () => false;
  let onGetNodeRecord = typeof o.getNodeRecord === "function" ? o.getNodeRecord : () => null;
  let onGetNodeSecretHash = typeof o.getNodeSecretHash === "function" ? o.getNodeSecretHash : async () => null;
  let onSendRelayFrame = typeof o.sendRelayFrame === "function" ? o.sendRelayFrame : () => false;
  let verifyNodeViolationFn = typeof o.verifyNodeViolation === "function" ? o.verifyNodeViolation : null;
  let onRelayQuarantined = typeof o.onRelayQuarantined === "function" ? o.onRelayQuarantined : () => {};

  const relaysById = new Map();       // relayId -> relayDoc (hot cache)
  const relayWsById = new Map();      // relayId -> WebSocket
  const routesById = new Map();       // routeId -> routeRecord
  const violationsLog = [];           // recent integrity violations (max 200)
  const nodeMeshPubKeys = new Map();  // nodeId -> raw 32-byte X25519 pubkey hex
  const nodeEndpoints = new Map();    // nodeId -> { lanIps: [], lanEndpoints: [{ip,port}], ipv6Addr: "", webrtc: bool }
  const relayHeartbeatHistory = new Map(); // relayId -> [dropRatePct...]
  const relayRttSamples = new Map();       // relayId -> [first/rolling RTT samples]
  const relayDegradedSince = new Map();    // relayId -> timestamp ms when RTT exceeded dynamic threshold
  const webrtcSignalRateBuckets = new Map(); // sessionId -> { startMs, count }
  const webrtcLockedFingerprints = new Map(); // sessionId -> { clientFp, nodeFp }
  const publicStats = {
    plansCreated: 0,
    tierCounts: { tier1Lan: 0, tier2WebRtc: 0, tier3Regional: 0, tier4Hub: 0 },
    webrtcSignalsTotal: 0,
    webrtcSignalsDelivered: 0,
    webrtcSignalsRejected: 0
  };
  let relayWss = null;

  function configureHooks(hooks) {
    const h = hooks || {};
    if (typeof h.sendToNodeControl === "function") onSendToNode = h.sendToNodeControl;
    if (typeof h.sendToClientControl === "function") onSendToClient = h.sendToClientControl;
    if (typeof h.getNodeRecord === "function") onGetNodeRecord = h.getNodeRecord;
    if (typeof h.getNodeSecretHash === "function") onGetNodeSecretHash = h.getNodeSecretHash;
    if (typeof h.sendRelayFrame === "function") onSendRelayFrame = h.sendRelayFrame;
    if (typeof h.verifyNodeViolation === "function") verifyNodeViolationFn = h.verifyNodeViolation;
    if (typeof h.onRelayQuarantined === "function") onRelayQuarantined = h.onRelayQuarantined;
    if (h.signingKeys) keyPair = h.signingKeys;
  }

  function getHubPublicKeyInfo() {
    return {
      publicKeyPem: keyPair.publicKeyPem,
      publicKeyHex: keyPair.publicKeyRawHex,
      issuer: meshCrypto.DEFAULT_GRANT_ISSUER,
      audience: meshCrypto.DEFAULT_GRANT_AUDIENCE,
      maxTtlSec: meshCrypto.MAX_GRANT_TTL_SEC,
      ephemeral: Boolean(keyPair.ephemeral)
    };
  }

  function setNodeMeshMetadata(nodeId, { meshPubKey, lanIps, lanEndpoints, ipv6Addr, webrtc } = {}) {
    const nid = String(nodeId || "").trim();
    if (!nid) return;
    if (meshPubKey) {
      try {
        const raw = meshCrypto.decodeRaw32(meshPubKey, "meshPubKey");
        nodeMeshPubKeys.set(nid, raw.toString("hex"));
      } catch {}
    }
    const existing = nodeEndpoints.get(nid) || { lanIps: [], lanEndpoints: [], ipv6Addr: "", webrtc: false };
    if (Array.isArray(lanIps)) {
      existing.lanIps = lanIps.map((x) => String(x || "").trim()).filter((ip) => ip && !ip.startsWith("127.") && !ip.startsWith("169.254.") && isPrivateOrReservedIp(ip)).slice(0, 8);
    }
    if (Array.isArray(lanEndpoints)) {
      existing.lanEndpoints = sanitizeLanEndpoints(lanEndpoints);
      for (const ep of existing.lanEndpoints) {
        if (!existing.lanIps.includes(ep.ip)) existing.lanIps.push(ep.ip);
      }
    }
    if (typeof ipv6Addr === "string") {
      existing.ipv6Addr = isPublicIpv6(ipv6Addr) ? ipv6Addr.trim().replace(/^\[|\]$/g, "") : "";
    }
    if (typeof webrtc === "boolean") {
      existing.webrtc = webrtc;
    }
    nodeEndpoints.set(nid, existing);
  }

  function getNodeMeshPubKey(nodeId) {
    return nodeMeshPubKeys.get(String(nodeId || "")) || null;
  }

  function getNodeEndpoints(nodeId) {
    return nodeEndpoints.get(String(nodeId || "")) || { lanIps: [], ipv6Addr: "", webrtc: false };
  }

  function sanitizePublicRelayView(r) {
    if (!r) return null;
    return {
      relayId: r.relayId,
      name: r.name || r.relayId,
      type: r.type,
      region: r.region,
      regionCode: r.regionCode || r.region,
      continent: r.continent || normalizeContinent("", r.country),
      country: r.country || "",
      state: r.geoState || "",
      lat: typeof r.lat === "number" ? r.lat : null,
      lon: typeof r.lon === "number" ? r.lon : null,
      relayState: r.state,
      endpoints: r.endpoints || { wss: "", ipv6: "", webrtc: false, lan: "" },
      approved: Boolean(r.approved),
      revoked: Boolean(r.revoked),
      capacity: r.capacity,
      activeTunnels: r.activeTunnels,
      trustScore: r.trustScore,
      violationCount: r.violationCount || 0,
      dropRatePct: r.dropRatePct || 0,
      rttAvgMs: r.rttAvgMs !== undefined ? r.rttAvgMs : null,
      baselineRttMs: r.baselineRttMs !== undefined ? r.baselineRttMs : null,
      jitterMs: r.jitterMs || 0,
      natType: r.natType || "UNKNOWN",
      platform: r.platform || "unknown",
      lastHeartbeatAt: r.lastHeartbeatAt || null,
      quarantinedAt: r.quarantinedAt || null,
      quarantineReason: r.quarantineReason || "",
      dailyBytesRelayed: r.dailyBytesRelayed || 0,
      dailyDataCapMb: r.dailyDataCapMb || 500,
      federated: Boolean(r.federated),
      federatedHubId: r.federatedHubId || "",
      peeringHealthScore: typeof r.peeringHealthScore === "number" ? r.peeringHealthScore : 100,
      online: Boolean(relayWsById.has(r.relayId) && relayWsById.get(r.relayId).readyState === 1)
    };
  }

  function _toDbDoc(r) {
    return {
      relayId: r.relayId,
      name: r.name || "",
      type: r.type,
      ownerId: r.ownerId || null,
      deviceId: r.deviceId || "",
      region: r.region,
      regionCode: r.regionCode || r.region,
      continent: r.continent || "",
      country: r.country || "",
      geoState: r.geoState || "",
      lat: typeof r.lat === "number" ? r.lat : null,
      lon: typeof r.lon === "number" ? r.lon : null,
      state: r.state,
      endpoints: r.endpoints,
      approved: Boolean(r.approved),
      revoked: Boolean(r.revoked),
      revokedAt: r.revokedAt || null,
      capacity: r.capacity,
      activeTunnels: r.activeTunnels,
      trustScore: r.trustScore,
      violationCount: r.violationCount || 0,
      dropRatePct: r.dropRatePct || 0,
      rttAvgMs: r.rttAvgMs,
      baselineRttMs: r.baselineRttMs !== undefined ? r.baselineRttMs : null,
      jitterMs: r.jitterMs || 0,
      natType: r.natType || "UNKNOWN",
      platform: r.platform || "unknown",
      authSecretHash: r.authSecretHash || "",
      publicKey: r.publicKey || "",
      lastHeartbeatAt: r.lastHeartbeatAt ? new Date(r.lastHeartbeatAt) : null,
      quarantinedAt: r.quarantinedAt ? new Date(r.quarantinedAt) : null,
      quarantineReason: r.quarantineReason || "",
      dailyBytesRelayed: r.dailyBytesRelayed || 0,
      dailyDataCapMb: r.dailyDataCapMb || 500
    };
  }

  function _persistRelay(r) {
    if (!persistToDb || !isDbConnectedForModel(RegionalRelay)) return;
    RegionalRelay.updateOne({ relayId: r.relayId }, { $set: _toDbDoc(r) }, { upsert: true }).catch(() => {});
  }

  async function loadFromDb() {
    if (!persistToDb || !isDbConnectedForModel(RegionalRelay)) return 0;
    try {
      const docs = await RegionalRelay.find({}).lean();
      for (const d of docs) {
        const country = sanitizeRelayRegion(d.country, "");
        const region = sanitizeRelayRegion(d.region, "global");
        const regionCode = sanitizeRelayRegion(d.regionCode || region, "global");
        const continent = normalizeContinent(d.continent, country);
        const coords = resolveRegionCoords(regionCode, d.lat, d.lon, continent);
        const rec = {
          relayId: d.relayId,
          name: d.name || "",
          type: d.type === "official" ? "official" : "community",
          ownerId: d.ownerId ? String(d.ownerId) : null,
          deviceId: d.deviceId || "",
          region,
          regionCode,
          continent,
          country,
          geoState: sanitizeRelayRegion(d.geoState, ""),
          lat: coords.lat,
          lon: coords.lon,
          endpoints: sanitizeRelayEndpoints(d.endpoints),
          state: VALID_RELAY_STATES.has(d.state) ? d.state : "COOLDOWN",
          approved: Boolean(d.approved),
          revoked: Boolean(d.revoked),
          revokedAt: d.revokedAt ? new Date(d.revokedAt).toISOString() : null,
          capacity: Math.max(1, Number(d.capacity || 50)),
          activeTunnels: 0,
          trustScore: Math.max(0, Math.min(100, Number(d.trustScore ?? 100))),
          violationCount: Math.max(0, Number(d.violationCount || 0)),
          dropRatePct: Math.max(0, Number(d.dropRatePct || 0)),
          rttAvgMs: typeof d.rttAvgMs === "number" ? d.rttAvgMs : null,
          baselineRttMs: typeof d.baselineRttMs === "number" ? d.baselineRttMs : null,
          jitterMs: typeof d.jitterMs === "number" ? d.jitterMs : 0,
          natType: d.natType || "UNKNOWN",
          platform: d.platform || "unknown",
          authSecretHash: d.authSecretHash || "",
          publicKey: d.publicKey || "",
          lastHeartbeatAt: d.lastHeartbeatAt ? new Date(d.lastHeartbeatAt).toISOString() : null,
          quarantinedAt: d.quarantinedAt ? new Date(d.quarantinedAt).toISOString() : null,
          quarantineReason: d.quarantineReason || "",
          dailyBytesRelayed: Number(d.dailyBytesRelayed || 0),
          dailyDataCapMb: Number(d.dailyDataCapMb || 500)
        };
        relaysById.set(rec.relayId, rec);
      }
      return docs.length;
    } catch {
      return 0;
    }
  }

  function registerRelay(input) {
    const inp = input || {};
    const type = inp.type === "official" ? "official" : "community";
    const relayId = String(inp.relayId || ("rly_" + randomHex(8))).trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
    if (!relayId) throw Object.assign(new Error("Invalid relayId"), { statusCode: 400 });

    const rawSecret = String(inp.authSecret || ("rrl_" + randomHex(24))).trim();
    const authSecretHash = hmacTokenHash(rawSecret);
    const approved = inp.approved !== undefined ? Boolean(inp.approved) : (type === "official");
    const initState = inp.state && VALID_RELAY_STATES.has(inp.state)
      ? inp.state
      : (approved ? "ACTIVE" : "COOLDOWN");

    const country = sanitizeRelayRegion(inp.country, "");
    const region = sanitizeRelayRegion(inp.region || inp.regionCode, "global");
    const regionCode = sanitizeRelayRegion(inp.regionCode || region, "global");
    const continent = normalizeContinent(inp.continent, country);
    const coords = resolveRegionCoords(regionCode, inp.lat, inp.lon, continent);

    const rec = {
      relayId,
      name: String(inp.name || relayId).trim().slice(0, 64),
      type,
      ownerId: inp.ownerId ? String(inp.ownerId) : null,
      deviceId: String(inp.deviceId || "").trim().slice(0, 80),
      region,
      regionCode,
      continent,
      country,
      geoState: sanitizeRelayRegion(inp.stateName || inp.geoState, ""),
      lat: coords.lat,
      lon: coords.lon,
      endpoints: sanitizeRelayEndpoints(inp.endpoints),
      state: initState,
      approved,
      revoked: false,
      revokedAt: null,
      capacity: Math.max(1, Math.min(5000, Math.floor(Number(inp.capacity || (type === "official" ? 200 : 25))))),
      activeTunnels: 0,
      trustScore: Math.max(0, Math.min(100, Number(inp.trustScore ?? 100))),
      violationCount: 0,
      dropRatePct: 0,
      rttAvgMs: typeof inp.rttAvgMs === "number" ? inp.rttAvgMs : null,
      baselineRttMs: typeof inp.baselineRttMs === "number" ? inp.baselineRttMs : (typeof inp.rttAvgMs === "number" ? inp.rttAvgMs : null),
      jitterMs: 0,
      natType: String(inp.natType || (type === "official" ? "PUBLIC_SERVER" : "UNKNOWN")).toUpperCase().slice(0, 32),
      platform: ["vps", "pc", "android", "cloud"].includes(inp.platform) ? inp.platform : "unknown",
      authSecretHash,
      publicKey: String(inp.publicKey || "").trim().slice(0, 200),
      lastHeartbeatAt: new Date(nowFn()).toISOString(),
      quarantinedAt: null,
      quarantineReason: "",
      dailyBytesRelayed: 0,
      dailyDataCapMb: Math.max(10, Math.min(100000, Math.floor(Number(inp.dailyDataCapMb || 500)))),
      federated: Boolean(inp.federated),
      federatedHubId: String(inp.federatedHubId || "").trim().slice(0, 64),
      peeringHealthScore: typeof inp.peeringHealthScore === "number" ? Math.max(0, Math.min(100, inp.peeringHealthScore)) : 100
    };
    relaysById.set(relayId, rec);
    _persistRelay(rec);
    auditFn({ action: "relay_registered", relayId, type, region: rec.region, approved });
    return { relay: sanitizePublicRelayView(rec), authSecret: rawSecret };
  }

  function authenticateRelay(relayId, rawSecret) {
    const rec = relaysById.get(String(relayId || "").trim());
    if (!rec) return null;
    if (rec.revoked || rec.state === "QUARANTINED") return null;
    if (!rec.authSecretHash || !rawSecret) return null;
    const candidateHash = hmacTokenHash(String(rawSecret).trim());
    if (!safeEqual(candidateHash, rec.authSecretHash)) return null;
    return rec;
  }

  function _sendToRelay(relayId, frameObj) {
    const ws = relayWsById.get(String(relayId || ""));
    if (!ws || ws.readyState !== 1) return false;
    return Boolean(onSendRelayFrame(ws, frameObj));
  }

  function _recomputeRelayTunnelCounts() {
    for (const r of relaysById.values()) r.activeTunnels = 0;
    for (const rt of routesById.values()) {
      if (rt.status !== "active") continue;
      if (rt.relayId && rt.relayId !== "hub") {
        const r = relaysById.get(rt.relayId);
        if (r) r.activeTunnels++;
      }
      if (rt.exitRelayId && rt.exitRelayId !== "hub") {
        const r2 = relaysById.get(rt.exitRelayId);
        if (r2) r2.activeTunnels++;
      }
    }
  }

  function approveRelay(relayId, actor) {
    const rec = relaysById.get(String(relayId || ""));
    if (!rec) return null;
    if (rec.revoked && rec.quarantineReason !== "admin_quarantine") {
      throw Object.assign(new Error("Revoked/quarantined relay cannot be re-approved without new registration"), { statusCode: 409 });
    }
    rec.revoked = false;
    rec.revokedAt = null;
    rec.quarantinedAt = null;
    rec.quarantineReason = "";
    rec.approved = true;
    rec.trustScore = Math.max(50, Number(rec.trustScore || 0));
    if (rec.state === "COOLDOWN" || rec.state === "QUARANTINED") rec.state = "ACTIVE";
    _persistRelay(rec);
    auditFn({ action: "relay_approved", actor: actor || "admin", relayId: rec.relayId });
    return sanitizePublicRelayView(rec);
  }

  function _isRelayEligible(rec, opts) {
    if (!rec) return false;
    if (rec.revoked || rec.state !== "ACTIVE") return false;
    if (!rec.approved) return false;
    if (rec.activeTunnels >= rec.capacity) return false;
    if (rec.trustScore < 20) return false;
    const communityOn = runtimeConfig.get("communityRelaysEnabled") !== false;
    if (rec.type === "community" && !communityOn) return false;
    if (opts && opts.officialOnly && rec.type !== "official") return false;
    if (opts && opts.excludeIds && opts.excludeIds.has(rec.relayId)) return false;
    if (opts && opts.requireFreshHeartbeat !== false && rec.lastHeartbeatAt) {
      const age = nowFn() - new Date(rec.lastHeartbeatAt).getTime();
      if (age > RELAY_STALE_HEARTBEAT_MS) return false;
    }
    // Strict token geo-fencing compliance check
    const allowedConts = opts && Array.isArray(opts.allowedContinents) && opts.allowedContinents.length ? opts.allowedContinents : null;
    const allowedCtrs = opts && Array.isArray(opts.allowedCountries) && opts.allowedCountries.length ? opts.allowedCountries : null;
    if (allowedConts || allowedCtrs) {
      const rCont = normalizeContinent(rec.continent, rec.country);
      const rCtry = String(rec.country || "").trim().toUpperCase();
      const matchCont = allowedConts ? (rCont && allowedConts.includes(rCont)) : false;
      const matchCtry = allowedCtrs ? (rCtry && allowedCtrs.includes(rCtry)) : false;
      if (allowedConts && allowedCtrs) {
        if (!matchCont && !matchCtry) return false;
      } else if (allowedConts && !matchCont) {
        return false;
      } else if (allowedCtrs && !matchCtry) {
        return false;
      }
    }
    return true;
  }

  function _scoreRelay(rec, clientRegion, clientCountry, clientState, clientContinent, clientLat, clientLon, probeMap) {
    let score = 0;
    const cr = sanitizeRelayRegion(clientRegion, "");
    const cc = sanitizeRelayRegion(clientCountry, "");
    const cs = sanitizeRelayRegion(clientState, "");
    const cCont = normalizeContinent(clientContinent, clientCountry);
    const rCont = normalizeContinent(rec.continent, rec.country);

    // Explicit client RTT probe takes top precedence; relay's own hub RTT is only a gentle tie-breaker
    // so clients in higher-RTT regions (e.g. Africa 180ms-to-hub) still get ranked local relays first
    // before the SDK runs its 300ms client-side parallel RTT race across the top 3 candidates.
    if (probeMap.has(rec.relayId)) {
      score += Math.min(500, probeMap.get(rec.relayId));
    } else if (typeof rec.rttAvgMs === "number" && Number.isFinite(rec.rttAvgMs) && rec.rttAvgMs >= 0) {
      score += Math.min(120, rec.rttAvgMs * 0.25);
    } else {
      score += 60;
    }
    // Geo affinity bonus (region -> state -> country -> continent -> coarse Haversine distance)
    if (cr && (rec.region === cr || rec.regionCode === cr)) score -= 180;
    else if (cs && rec.geoState && rec.geoState === cs) score -= 130;
    else if (cc && rec.country && rec.country === cc) score -= 100;
    else if (cCont && rCont && cCont === rCont) score -= 60;

    const distKm = haversineKm(clientLat, clientLon, rec.lat, rec.lon);
    if (distKm !== null) {
      score += Math.min(180, distKm / 80); // gentle distance tie-breaker across continents
    }

    // Slight preference for official relays on ties
    if (rec.type === "official") score -= 15;
    // Load penalty & trust bonus
    const loadRatio = rec.activeTunnels / Math.max(1, rec.capacity);
    score += loadRatio * 80;
    score -= (rec.trustScore - 50) * 0.4;
    return score;
  }

  function selectBestRelays({ clientRegion, clientCountry, clientState, clientContinent, clientLat, clientLon, rttProbes, relayPolicy, allowedContinents, allowedCountries, excludeIds, requireFreshHeartbeat }) {
    const policy = normalizePolicy(relayPolicy);
    const normAllowedConts = normalizeContinentList(allowedContinents);
    const normAllowedCtrs = normalizeCountryList(allowedCountries);
    const probeMap = new Map();
    if (Array.isArray(rttProbes)) {
      for (const p of rttProbes) {
        if (p && p.relayId && typeof p.rttMs === "number" && Number.isFinite(p.rttMs) && p.rttMs >= 0) {
          probeMap.set(String(p.relayId), p.rttMs);
        }
      }
    } else if (rttProbes && typeof rttProbes === "object") {
      for (const [rid, ms] of Object.entries(rttProbes)) {
        const n = Number(ms);
        if (Number.isFinite(n) && n >= 0) probeMap.set(String(rid), n);
      }
    }

    const candidates = [];
    for (const rec of relaysById.values()) {
      if (_isRelayEligible(rec, {
        officialOnly: policy === "official_only",
        allowedContinents: normAllowedConts,
        allowedCountries: normAllowedCtrs,
        excludeIds,
        requireFreshHeartbeat
      })) {
        const distKm = haversineKm(clientLat, clientLon, rec.lat, rec.lon);
        candidates.push({
          relay: rec,
          score: _scoreRelay(rec, clientRegion, clientCountry, clientState, clientContinent, clientLat, clientLon, probeMap),
          rttMs: probeMap.has(rec.relayId) ? probeMap.get(rec.relayId) : rec.rttAvgMs,
          distanceKm: distKm,
          sameContinent: Boolean(normalizeContinent(clientContinent, clientCountry) && normalizeContinent(rec.continent, rec.country) === normalizeContinent(clientContinent, clientCountry))
        });
      }
    }
    candidates.sort((a, b) => a.score - b.score);
    return candidates;
  }

  function _registerRouteOnRelay(route) {
    if (route.relayPolicy === "strict_two_hop" && route.relayId !== "hub" && route.exitRelayId) {
      // Blind hop registration: relays ONLY see opaque routeIds and hop endpoint — zero userId/tokenId/nodeId/db!
      const exitRec = relaysById.get(route.exitRelayId);
      _sendToRelay(route.exitRelayId, {
        type: "relay_register_route",
        routeId: route.exitRouteId,
        hopRole: "exit",
        hopToken: route.hopToken
      });
      _sendToRelay(route.relayId, {
        type: "relay_register_route",
        routeId: route.routeId,
        hopRole: "entry",
        exitRouteId: route.exitRouteId,
        exitEndpoint: exitRec ? exitRec.endpoints.wss : "",
        hopToken: route.hopToken
      });
      return;
    }
    if (route.relayId && route.relayId !== "hub") {
      _sendToRelay(route.relayId, {
        type: "relay_register_route",
        routeId: route.routeId,
        hopRole: "direct"
      });
    }
  }

  function createConnectionPlan({
    principal,
    nodeId,
    db,
    clientEphemeralPubKey,
    targetNodePubKey,
    clientRegion,
    clientCountry,
    clientState,
    clientContinent,
    clientLat,
    clientLon,
    clientLanIp,
    clientIpv6,
    clientDtlsFingerprint,
    targetDtlsFingerprint,
    rttProbes,
    requestedPolicy
  }) {
    const startMs = nowFn();
    const resolvedDb = Number.isInteger(Number(db)) ? Number(db) : 0;
    if (resolvedDb < 0 || resolvedDb > 31) {
      throw Object.assign(new Error("db must be an integer 0..31"), { statusCode: 400 });
    }
    if (principal && !principal.isAdmin && Array.isArray(principal.allowedDbs) && !principal.allowedDbs.includes(resolvedDb)) {
      throw Object.assign(new Error("Token is not allowed to access DB " + resolvedDb), { statusCode: 403 });
    }
    const cPubHex = meshCrypto.decodeRaw32(clientEphemeralPubKey, "clientEphemeralPubKey").toString("hex");
    const effectiveNodePub = targetNodePubKey || getNodeMeshPubKey(nodeId);
    if (!effectiveNodePub) {
      throw Object.assign(new Error("Target edge node has not published a mesh X25519 public key"), {
        statusCode: 503,
        code: "NODE_MESH_KEY_MISSING"
      });
    }
    const nPubHex = meshCrypto.decodeRaw32(effectiveNodePub, "targetNodePubKey").toString("hex");
    const relayPolicy = resolveEffectiveRelayPolicy(principal && principal.relayPolicy, requestedPolicy);
    const allowedContinents = normalizeContinentList(principal && principal.allowedContinents);
    const allowedCountries = normalizeCountryList(principal && principal.allowedCountries);
    const geoFenceActive = allowedContinents.length > 0 || allowedCountries.length > 0;
    const effContinent = normalizeContinent(clientContinent, clientCountry);
    const effCoords = resolveRegionCoords(clientRegion, clientLat, clientLon, effContinent);

    const sessionId = "ms_" + randomHex(10);
    const routeId = meshCrypto.generateRouteId();
    const nodeEp = getNodeEndpoints(nodeId);
    const rankedRelays = selectBestRelays({
      clientRegion,
      clientCountry,
      clientState,
      clientContinent: effContinent,
      clientLat: effCoords.lat,
      clientLon: effCoords.lon,
      rttProbes,
      relayPolicy,
      allowedContinents,
      allowedCountries
    });
    const top3Candidates = rankedRelays.slice(0, 3);
    const crossContinentFallback = Boolean(effContinent && top3Candidates.length > 0 && !top3Candidates.some((c) => c.sameContinent));

    const tiers = [];

    // Tier 1: Same Wi-Fi / Hotspot / LAN Direct (1-5ms target)
    const advertisedLan = Array.isArray(nodeEp.lanEndpoints) && nodeEp.lanEndpoints.length
      ? nodeEp.lanEndpoints.slice()
      : (Array.isArray(nodeEp.lanIps) ? nodeEp.lanIps.map((ip) => ({ ip, port: 6390 })) : []);
    if (advertisedLan.length) {
      advertisedLan.sort((a, b) => {
        const am = clientLanIp && samePrivateSubnet24(clientLanIp, a.ip) ? 0 : 1;
        const bm = clientLanIp && samePrivateSubnet24(clientLanIp, b.ip) ? 0 : 1;
        return am - bm;
      });
      const primaryLan = advertisedLan[0];
      tiers.push({
        tier: 1,
        mode: "lan_direct",
        endpoint: "ws://" + primaryLan.ip + ":" + primaryLan.port + "/mesh",
        ip: primaryLan.ip,
        port: primaryLan.port,
        lanEndpoints: advertisedLan.map((ep) => ({
          ip: ep.ip,
          port: ep.port,
          endpoint: "ws://" + ep.ip + ":" + ep.port + "/mesh"
        })),
        connectTimeoutMs: 250,
        perMessageDeflate: false,
        tcpNoDelay: true,
        e2ee: true
      });
    }

    // Tier 2: Direct P2P over Internet / CGNAT Bypass (IPv6 / WebRTC ICE/STUN)
    if (isPublicIpv6(nodeEp.ipv6Addr) && (!clientIpv6 || isPublicIpv6(clientIpv6))) {
      tiers.push({
        tier: 2,
        mode: "p2p_ipv6",
        endpoint: "wss://[" + nodeEp.ipv6Addr + "]:6391/mesh",
        ipv6: nodeEp.ipv6Addr,
        perMessageDeflate: false,
        tcpNoDelay: true,
        e2ee: true
      });
    }
    if (nodeEp.webrtc && runtimeConfig.get("webrtcP2pEnabled") !== false) {
      tiers.push({
        tier: 2,
        mode: "p2p_webrtc",
        signaling: "hub_control_plane",
        stunServers: getWebRtcStunUrls(),
        signalingTtlSec: meshCrypto.WEBRTC_SIGNAL_TTL_SEC,
        iceTimeoutMs: 1500,
        e2ee: true
      });
    }

    // Tier 3: Nearest ACTIVE E2EE Regional Relay (respecting relayPolicy)
    let chosenRelayId = "hub";
    let chosenExitRelayId = null;
    let chosenExitRouteId = null;
    let hopToken = null;

    if (relayPolicy === "strict_two_hop") {
      if (rankedRelays.length >= 2) {
        const entry = rankedRelays[0].relay;
        const exit = rankedRelays.find((c) => c.relay.relayId !== entry.relayId)?.relay;
        if (entry && exit) {
          chosenRelayId = entry.relayId;
          chosenExitRelayId = exit.relayId;
          chosenExitRouteId = meshCrypto.generateRouteId();
          hopToken = "ht_" + randomHex(12);
          tiers.push({
            tier: 3,
            mode: "strict_two_hop",
            entryRelay: sanitizePublicRelayView(entry),
            exitRelay: sanitizePublicRelayView(exit),
            entryRouteId: routeId,
            exitRouteId: chosenExitRouteId,
            hopToken,
            estimatedRttMs: rankedRelays[0].rttMs,
            perMessageDeflate: false,
            tcpNoDelay: true,
            e2ee: true
          });
        }
      }
    } else if (rankedRelays.length >= 1) {
      const top = rankedRelays[0];
      chosenRelayId = top.relay.relayId;
      tiers.push({
        tier: 3,
        mode: "regional_relay",
        relay: sanitizePublicRelayView(top.relay),
        candidates: top3Candidates.map((c) => sanitizePublicRelayView(c.relay)),
        backups: rankedRelays.slice(1, 3).map((c) => sanitizePublicRelayView(c.relay)),
        crossContinentFallback,
        routeId,
        estimatedRttMs: top.rttMs,
        perMessageDeflate: false,
        tcpNoDelay: true,
        e2ee: true
      });
    } else if (geoFenceActive) {
      tiers.push({
        tier: 3,
        mode: "geo_fence_no_match",
        candidates: [],
        geoFenceBlocked: true,
        allowedContinents,
        allowedCountries,
        e2ee: true
      });
    }

    // Tier 4: Guaranteed Main Central Hub Fallback (zero downtime)
    tiers.push({
      tier: 4,
      mode: "hub_fallback",
      relayId: "hub",
      perMessageDeflate: false,
      tcpNoDelay: true,
      e2ee: true
    });

    const epoch = 1;
    const nowSec = Math.floor(startMs / 1000);
    const signed = meshCrypto.signRelaySessionGrant({
      sessionId,
      routeId,
      clientEphemeralPubKey: cPubHex,
      targetNodePubKey: nPubHex,
      db: resolvedDb,
      allowedDbs: principal && Array.isArray(principal.allowedDbs) ? principal.allowedDbs : [resolvedDb],
      permissions: (principal && principal.role === "readonly") ? "readonly" : "readwrite",
      keyPrefix: (principal && !principal.isAdmin && principal.keyPrefix) ? String(principal.keyPrefix) : "",
      rateLimitPerMin: (principal && principal.rateLimitPerMin) || 3000,
      relayId: chosenRelayId,
      relayPolicy,
      epoch,
      exitRelayId: chosenExitRelayId || undefined,
      exitRouteId: chosenExitRouteId || undefined,
      clientDtlsFingerprint: clientDtlsFingerprint || undefined,
      targetDtlsFingerprint: targetDtlsFingerprint || undefined
    }, keyPair.privateKey, { nowSec, ttlSec: meshCrypto.DEFAULT_GRANT_TTL_SEC });

    const routeRecord = {
      routeId,
      sessionId,
      ownerId: String((principal && principal.ownerId) || ""),
      tokenId: String((principal && principal.tokenId) || ""),
      tokenHash: String((principal && principal.cacheKey) || ""),
      nodeId: String(nodeId),
      relayId: chosenRelayId,
      exitRelayId: chosenExitRelayId,
      exitRouteId: chosenExitRouteId,
      hopToken,
      relayPolicy,
      allowedContinents,
      allowedCountries,
      db: resolvedDb,
      clientRegion: sanitizeRelayRegion(clientRegion, ""),
      clientCountry: sanitizeRelayRegion(clientCountry, ""),
      clientState: sanitizeRelayRegion(clientState, ""),
      clientContinent: effContinent,
      clientLat: effCoords.lat,
      clientLon: effCoords.lon,
      clientEphemeralPubKey: cPubHex,
      targetNodePubKey: nPubHex,
      clientDtlsFingerprint: meshCrypto.normalizeDtlsFingerprint(clientDtlsFingerprint || ""),
      targetDtlsFingerprint: meshCrypto.normalizeDtlsFingerprint(targetDtlsFingerprint || ""),
      epoch,
      status: "active",
      createdAt: new Date(startMs).toISOString(),
      migratedCount: 0,
      lastMigratedAt: null
    };
    routesById.set(routeId, routeRecord);
    publicStats.plansCreated++;
    if (tiers.some((t) => t.tier === 1)) publicStats.tierCounts.tier1Lan++;
    if (tiers.some((t) => t.tier === 2)) publicStats.tierCounts.tier2WebRtc++;
    if (chosenRelayId && chosenRelayId !== "hub") publicStats.tierCounts.tier3Regional++;
    else publicStats.tierCounts.tier4Hub++;
    _recomputeRelayTunnelCounts();

    // Register blind routeId ONLY (zero user/token/node/db metadata!) on selected relay(s)
    _registerRouteOnRelay(routeRecord);

    // Notify target node over Control Plane uplink to prepare blind tunnel
    const selectedRelay = chosenRelayId !== "hub" ? relaysById.get(chosenRelayId) : null;
    const exitRelay = chosenExitRelayId ? relaysById.get(chosenExitRelayId) : null;
    if (selectedRelay) {
      onSendToNode(routeRecord.nodeId, {
        type: "mesh_route_connect",
        routeId: routeRecord.exitRouteId || routeRecord.routeId,
        logicalRouteId: routeRecord.routeId,
        relayId: exitRelay ? exitRelay.relayId : selectedRelay.relayId,
        relayEndpoint: exitRelay ? exitRelay.endpoints.wss : selectedRelay.endpoints.wss,
        epoch: routeRecord.epoch,
        hopRole: exitRelay ? "exit" : "direct",
        hopToken: hopToken || undefined
      });
    }

    return {
      ok: true,
      sessionId,
      routeId,
      nodeId: routeRecord.nodeId,
      relayPolicy,
      detectedRegion: sanitizeRelayRegion(clientRegion || (top3Candidates[0] && top3Candidates[0].relay.regionCode) || (effContinent ? CONTINENT_TO_DEFAULT_REGION[effContinent] : "global"), "global"),
      detectedContinent: effContinent || (top3Candidates[0] && top3Candidates[0].relay.continent) || "",
      detectedCountry: String(clientCountry || "").toUpperCase(),
      nearestRelayRttMs: top3Candidates[0] ? top3Candidates[0].rttMs : null,
      crossContinentFallback,
      geoFenceActive,
      geoFenceBlocked: Boolean(geoFenceActive && rankedRelays.length === 0),
      epoch,
      hubPublicKeyPem: keyPair.publicKeyPem,
      hubPublicKeyHex: keyPair.publicKeyRawHex,
      targetNodePubKey: nPubHex,
      grant: signed.grant,
      signature: signed.signature,
      expiresAt: signed.expiresAt,
      tiers
    };
  }

  function revokeRoute(routeId, reason) {
    const rt = routesById.get(String(routeId || ""));
    if (!rt) return null;
    rt.status = "revoked";
    rt.revokedAt = new Date(nowFn()).toISOString();
    rt.revokeReason = String(reason || "revoked").slice(0, 120);
    routesById.delete(rt.routeId);
    _recomputeRelayTunnelCounts();

    // Broadcast instant revoke to active Regional Relay(s) AND Target Node!
    if (rt.relayId && rt.relayId !== "hub") {
      _sendToRelay(rt.relayId, { type: "relay_revoke_route", routeId: rt.routeId, reason: rt.revokeReason });
    }
    if (rt.exitRelayId && rt.exitRelayId !== "hub") {
      _sendToRelay(rt.exitRelayId, { type: "relay_revoke_route", routeId: rt.exitRouteId || rt.routeId, reason: rt.revokeReason });
    }
    onSendToNode(rt.nodeId, {
      type: "direct_peer_revoke",
      peerSessionId: rt.sessionId,
      routeId: rt.routeId,
      reason: rt.revokeReason
    });
    onSendToClient(rt.sessionId, {
      type: "mesh_route_revoked",
      routeId: rt.routeId,
      sessionId: rt.sessionId,
      reason: rt.revokeReason
    });
    return rt;
  }

  function revokeRoutesMatching(predicate, reason) {
    const revoked = [];
    for (const rt of Array.from(routesById.values())) {
      if (predicate(rt)) {
        const res = revokeRoute(rt.routeId, reason);
        if (res) revoked.push(res);
      }
    }
    return revoked;
  }

  function revokeRoutesForToken(tokenHashesOrId, reason) {
    const targets = tokenHashesOrId instanceof Set
      ? tokenHashesOrId
      : new Set(Array.isArray(tokenHashesOrId) ? tokenHashesOrId.map(String) : [String(tokenHashesOrId)]);
    return revokeRoutesMatching((rt) => targets.has(rt.tokenHash) || targets.has(rt.tokenId), reason || "Token revoked");
  }

  function revokeRoutesForNode(nodeId, reason) {
    const target = String(nodeId || "");
    return revokeRoutesMatching((rt) => rt.nodeId === target, reason || "Node revoked/offline");
  }

  function revokeAllRoutes(reason) {
    return revokeRoutesMatching(() => true, reason || "Emergency panic lock");
  }

  function migrateRoutesFromRelay(failedRelayId, reason) {
    const t0 = nowFn();
    const exclude = new Set([String(failedRelayId)]);
    const affected = Array.from(routesById.values()).filter(
      (rt) => rt.status === "active" && (rt.relayId === failedRelayId || rt.exitRelayId === failedRelayId)
    );
    const migrations = [];

    for (const rt of affected) {
      const oldRouteId = rt.routeId;
      const oldExitRouteId = rt.exitRouteId;
      const oldRelayId = rt.relayId;
      const oldExitRelayId = rt.exitRelayId;

      // Revoke old routeId on both old relay(s)
      if (oldRelayId && oldRelayId !== "hub") {
        _sendToRelay(oldRelayId, { type: "relay_revoke_route", routeId: oldRouteId, reason: reason || "migrated" });
      }
      if (oldExitRelayId && oldExitRelayId !== "hub") {
        _sendToRelay(oldExitRelayId, { type: "relay_revoke_route", routeId: oldExitRouteId || oldRouteId, reason: reason || "migrated" });
      }

      const candidates = selectBestRelays({
        clientRegion: rt.clientRegion,
        clientCountry: rt.clientCountry,
        clientState: rt.clientState,
        clientContinent: rt.clientContinent,
        clientLat: rt.clientLat,
        clientLon: rt.clientLon,
        relayPolicy: rt.relayPolicy,
        allowedContinents: rt.allowedContinents,
        allowedCountries: rt.allowedCountries,
        excludeIds: exclude
      });

      const nextEpoch = rt.epoch + 1;
      const newRouteId = meshCrypto.generateRouteId();
      let targetTier = 4;
      let targetRelay = null;
      let targetExitRelay = null;
      let newExitRouteId = null;
      let newHopToken = null;

      if (rt.relayPolicy === "strict_two_hop" && candidates.length >= 2) {
        targetTier = 3;
        targetRelay = candidates[0].relay;
        targetExitRelay = candidates[1].relay;
        newExitRouteId = meshCrypto.generateRouteId();
        newHopToken = "ht_" + randomHex(12);
      } else if (rt.relayPolicy !== "strict_two_hop" && candidates.length >= 1) {
        targetTier = 3;
        targetRelay = candidates[0].relay;
      }

      // Replace route entry atomically under new opaque routeId
      routesById.delete(oldRouteId);
      rt.routeId = newRouteId;
      rt.relayId = targetRelay ? targetRelay.relayId : "hub";
      rt.exitRelayId = targetExitRelay ? targetExitRelay.relayId : null;
      rt.exitRouteId = newExitRouteId;
      rt.hopToken = newHopToken;
      rt.epoch = nextEpoch;
      rt.migratedCount++;
      rt.lastMigratedAt = new Date(nowFn()).toISOString();
      routesById.set(newRouteId, rt);

      if (targetRelay) _registerRouteOnRelay(rt);

      const grantRes = meshCrypto.signRelaySessionGrant({
        sessionId: rt.sessionId,
        routeId: newRouteId,
        clientEphemeralPubKey: rt.clientEphemeralPubKey,
        targetNodePubKey: rt.targetNodePubKey,
        db: rt.db,
        permissions: "readwrite",
        relayId: rt.relayId,
        relayPolicy: rt.relayPolicy,
        epoch: nextEpoch,
        exitRelayId: rt.exitRelayId || undefined,
        exitRouteId: rt.exitRouteId || undefined
      }, keyPair.privateKey, { nowSec: Math.floor(nowFn() / 1000), ttlSec: meshCrypto.DEFAULT_GRANT_TTL_SEC });

      const migrateFrameBase = {
        type: "migrate_relay",
        reason: String(reason || "relay_draining"),
        sessionId: rt.sessionId,
        oldRouteId,
        newRouteId,
        epoch: nextEpoch,
        tier: targetTier,
        mode: targetTier === 4 ? "hub_fallback" : (targetExitRelay ? "strict_two_hop" : "regional_relay"),
        relayId: rt.relayId,
        relayEndpoint: targetRelay ? targetRelay.endpoints.wss : "",
        exitRelayId: targetExitRelay ? targetExitRelay.relayId : null,
        exitRelayEndpoint: targetExitRelay ? targetExitRelay.endpoints.wss : "",
        exitRouteId: newExitRouteId,
        hopToken: newHopToken,
        grant: grantRes.grant,
        signature: grantRes.signature,
        deadlineMs: 500
      };

      // Notify Target Node (using exitRouteId if 2-hop) and Client SDK simultaneously!
      onSendToNode(rt.nodeId, {
        ...migrateFrameBase,
        routeId: newExitRouteId || newRouteId,
        relayId: targetExitRelay ? targetExitRelay.relayId : rt.relayId,
        relayEndpoint: targetExitRelay ? targetExitRelay.endpoints.wss : (targetRelay ? targetRelay.endpoints.wss : "")
      });
      onSendToClient(rt.sessionId, migrateFrameBase);

      migrations.push({
        sessionId: rt.sessionId,
        oldRouteId,
        newRouteId,
        fromRelayId: failedRelayId,
        toRelayId: rt.relayId,
        toTier: targetTier
      });
    }

    _recomputeRelayTunnelCounts();
    return {
      migratedCount: migrations.length,
      elapsedMs: nowFn() - t0,
      migrations
    };
  }

  function quarantineRelay(relayId, reason, actor) {
    const rec = relaysById.get(String(relayId || ""));
    if (!rec) return null;
    const wasQuarantined = rec.state === "QUARANTINED" && rec.revoked;
    rec.state = "QUARANTINED";
    rec.revoked = true;
    rec.approved = false;
    rec.revokedAt = new Date(nowFn()).toISOString();
    rec.quarantinedAt = rec.revokedAt;
    rec.quarantineReason = String(reason || "integrity_violation").slice(0, 160);
    // Preserve authSecretHash only for reversible manual admin quarantines; security bans wipe credentials permanently.
    if (rec.quarantineReason !== "admin_quarantine") rec.authSecretHash = "";
    rec.trustScore = 0;

    // Notify & disconnect relay socket immediately
    _sendToRelay(rec.relayId, { type: "relay_quarantined", reason: rec.quarantineReason });
    const ws = relayWsById.get(rec.relayId);
    if (ws) {
      try { ws.close(4410, "Relay quarantined & credentials revoked"); } catch {}
      relayWsById.delete(rec.relayId);
    }

    // Migrate ALL active sessions away in < 500ms!
    const migration = migrateRoutesFromRelay(rec.relayId, "relay_quarantined:" + rec.quarantineReason);
    _persistRelay(rec);
    try { onRelayQuarantined({ relay: sanitizePublicRelayView(rec), reason: rec.quarantineReason, actor: actor || "auto_guard" }); } catch {}
    if (!wasQuarantined) {
      auditFn({
        action: "relay_quarantined",
        level: "error",
        actor: actor || "auto_guard",
        relayId: rec.relayId,
        reason: rec.quarantineReason,
        migratedCount: migration.migratedCount,
        elapsedMs: migration.elapsedMs
      });
    }
    return { relay: sanitizePublicRelayView(rec), migration };
  }

  function handleDrain(relayId, reason) {
    const rec = relaysById.get(String(relayId || ""));
    if (!rec || rec.revoked || rec.state === "QUARANTINED") return null;
    rec.state = "DRAINING";
    const migration = migrateRoutesFromRelay(rec.relayId, reason || "relay_drain");
    _persistRelay(rec);
    auditFn({ action: "relay_draining", relayId: rec.relayId, reason: reason || "self_drain", migratedCount: migration.migratedCount });
    return { relay: sanitizePublicRelayView(rec), migration };
  }

  function handleReady(relayId) {
    const rec = relaysById.get(String(relayId || ""));
    if (!rec || rec.revoked || rec.state === "QUARANTINED") return null;
    if (!rec.approved) return sanitizePublicRelayView(rec);
    rec.state = "ACTIVE";
    rec.lastHeartbeatAt = new Date(nowFn()).toISOString();
    _persistRelay(rec);
    auditFn({ action: "relay_ready", relayId: rec.relayId });
    return sanitizePublicRelayView(rec);
  }

  function handleHeartbeat(relayId, msg) {
    const rec = relaysById.get(String(relayId || ""));
    if (!rec || rec.revoked || rec.state === "QUARANTINED") return { ok: false, error: "Relay revoked or quarantined" };
    const m = msg || {};
    const nowMs = nowFn();
    rec.lastHeartbeatAt = new Date(nowMs).toISOString();
    if (typeof m.rttAvgMs === "number" && Number.isFinite(m.rttAvgMs) && m.rttAvgMs >= 0) {
      rec.rttAvgMs = m.rttAvgMs;
      const samples = relayRttSamples.get(rec.relayId) || [];
      if (samples.length < BASELINE_SAMPLE_WINDOW) {
        samples.push(m.rttAvgMs);
        relayRttSamples.set(rec.relayId, samples);
        rec.baselineRttMs = computeMedian(samples);
      } else if (typeof rec.baselineRttMs !== "number") {
        rec.baselineRttMs = computeMedian(samples);
      }
      // Rolling dynamic degradation check (relative to node's own baseline RTT!)
      if (samples.length >= BASELINE_SAMPLE_WINDOW && rec.state === "ACTIVE" && typeof rec.baselineRttMs === "number") {
        const drainThresholdMs = Math.max(rec.baselineRttMs * 2.5, rec.baselineRttMs + 90);
        if (m.rttAvgMs > drainThresholdMs) {
          const since = relayDegradedSince.get(rec.relayId) || nowMs;
          relayDegradedSince.set(rec.relayId, since);
          if ((nowMs - since) >= RTT_DRAIN_SUSTAIN_MS) {
            relayDegradedSince.delete(rec.relayId);
            return { ok: true, ...handleDrain(rec.relayId, "relative_rtt_spike:" + m.rttAvgMs + "ms_vs_baseline_" + rec.baselineRttMs + "ms") };
          }
        } else {
          relayDegradedSince.delete(rec.relayId);
        }
      }
    }
    if (typeof m.jitterMs === "number" && Number.isFinite(m.jitterMs) && m.jitterMs >= 0) {
      rec.jitterMs = m.jitterMs;
      if (m.jitterMs > MAX_JITTER_MS && rec.state === "ACTIVE") {
        return { ok: true, ...handleDrain(rec.relayId, "high_jitter:" + m.jitterMs + "ms") };
      }
    }
    if (typeof m.packetLossPct === "number" && Number.isFinite(m.packetLossPct) && m.packetLossPct >= 0) {
      rec.dropRatePct = Math.min(100, m.packetLossPct);
      if (m.packetLossPct > MAX_PACKET_LOSS_PCT && rec.state === "ACTIVE") {
        return { ok: true, ...handleDrain(rec.relayId, "packet_loss:" + m.packetLossPct + "%") };
      }
    }
    if (typeof m.dropRatePct === "number" && Number.isFinite(m.dropRatePct) && m.dropRatePct >= 0) {
      rec.dropRatePct = Math.min(100, m.dropRatePct);
      const hist = relayHeartbeatHistory.get(rec.relayId) || [];
      hist.push(rec.dropRatePct);
      if (hist.length > 5) hist.shift();
      relayHeartbeatHistory.set(rec.relayId, hist);
      const dropSpikePct = Number(runtimeConfig.get("meshDropSpikePct") || 35);
      // Auto-quarantine on suspicious sustained drop spikes (>= 3 consecutive samples > threshold)
      if (hist.length >= 3 && hist.slice(-3).every((v) => v >= dropSpikePct)) {
        const q = quarantineRelay(rec.relayId, "suspicious_drop_spike:" + rec.dropRatePct + "%", "auto_guard");
        return { ok: false, quarantined: true, ...q };
      }
    }
    if (typeof m.dailyBytesRelayed === "number" && Number.isFinite(m.dailyBytesRelayed) && m.dailyBytesRelayed >= 0) {
      rec.dailyBytesRelayed = Math.floor(m.dailyBytesRelayed);
    }
    if (m.endpoints) rec.endpoints = sanitizeRelayEndpoints({ ...rec.endpoints, ...m.endpoints });
    if (m.natType) rec.natType = String(m.natType).toUpperCase().slice(0, 32);
    if (m.state && ["ACTIVE", "DRAINING", "COOLDOWN"].includes(m.state)) {
      if (m.state === "DRAINING" && rec.state !== "DRAINING") {
        return { ok: true, ...handleDrain(rec.relayId, m.reason || "heartbeat_drain") };
      }
      rec.state = (m.state === "ACTIVE" && !rec.approved) ? "COOLDOWN" : m.state;
    }
    _persistRelay(rec);
    return { ok: true, relay: sanitizePublicRelayView(rec) };
  }

  async function handleIntegrityViolation(report, authenticatedNodeId, nodeSecretForVerify) {
    if (!report || typeof report !== "object") return { ok: false, error: "Invalid violation report" };
    const nodeId = String(authenticatedNodeId || report.nodeId || "").trim();
    const relayId = String(report.relayId || "").trim();
    if (!relayId || relayId === "hub") return { ok: false, error: "Missing target relayId" };

    // Verify cryptographic signature proving report genuinely originated from the Target Node
    let sigValid = false;
    if (verifyNodeViolationFn) {
      sigValid = Boolean(await verifyNodeViolationFn(report, nodeId));
    } else if (nodeSecretForVerify) {
      sigValid = meshCrypto.verifyIntegrityViolation(report, nodeSecretForVerify);
    } else {
      const secretHash = await onGetNodeSecretHash(nodeId);
      if (secretHash) {
        sigValid = meshCrypto.verifyIntegrityViolation(report, secretHash);
      }
    }
    if (!sigValid) {
      return { ok: false, code: "BAD_VIOLATION_SIGNATURE", error: "Integrity violation signature verification failed" };
    }

    const rec = relaysById.get(relayId);
    const entry = {
      ts: new Date(nowFn()).toISOString(),
      relayId,
      routeId: String(report.routeId || ""),
      sessionId: String(report.sessionId || ""),
      nodeId,
      reason: String(report.reason || "GCM_AUTH_FAIL").slice(0, 64),
      detail: String(report.detail || "").slice(0, 200)
    };
    violationsLog.unshift(entry);
    if (violationsLog.length > 200) violationsLog.length = 200;

    if (!rec) return { ok: true, recorded: true, quarantined: false, reason: "Unknown relayId" };

    rec.violationCount = (rec.violationCount || 0) + 1;
    rec.trustScore = Math.max(0, rec.trustScore - 50);

    const threshold = Math.max(1, Number(runtimeConfig.get("meshAutoBanThreshold") || 1));
    if (rec.violationCount >= threshold || rec.state !== "QUARANTINED") {
      if (rec.violationCount >= threshold) {
        const res = quarantineRelay(relayId, entry.reason + " (node=" + nodeId + ")", "auto_guard");
        return { ok: true, recorded: true, quarantined: true, ...res };
      }
    }
    _persistRelay(rec);
    return { ok: true, recorded: true, quarantined: false, relay: sanitizePublicRelayView(rec) };
  }

  function _findRouteBySessionId(sessionId) {
    const sid = String(sessionId || "");
    if (!sid) return null;
    for (const rt of routesById.values()) {
      if (rt.sessionId === sid && rt.status === "active") return rt;
    }
    return null;
  }

  function forwardWebRtcSignal(fromKind, fromId, msg, authCtx) {
    publicStats.webrtcSignalsTotal++;
    const finishSignal = (out) => {
      if (out && out.ok) publicStats.webrtcSignalsDelivered++;
      else publicStats.webrtcSignalsRejected++;
      return out;
    };
    if (runtimeConfig.get("webrtcP2pEnabled") === false) {
      return finishSignal({ ok: false, code: "WEBRTC_DISABLED", error: "WebRTC P2P is disabled by runtime config" });
    }
    if (!msg || typeof msg !== "object") return finishSignal({ ok: false, code: "INVALID_SIGNAL" });
    const sigType = String(msg.type || "");
    if (!["webrtc_offer", "webrtc_answer", "webrtc_ice"].includes(sigType)) {
      return finishSignal({ ok: false, code: "UNKNOWN_SIGNAL_TYPE" });
    }
    const targetSessionId = String(msg.sessionId || "").trim();
    const targetNodeId = String(msg.nodeId || "").trim();
    if (!targetSessionId) return finishSignal({ ok: false, code: "MISSING_SESSION_ID" });

    // Strict session ownership verification against active mesh route
    const rt = _findRouteBySessionId(targetSessionId);
    if (!rt) return finishSignal({ ok: false, code: "UNKNOWN_SESSION", error: "No active mesh session for signaling" });
    if (fromKind === "client") {
      if (authCtx && authCtx.ownerId && rt.ownerId && String(authCtx.ownerId) !== String(rt.ownerId)) {
        return finishSignal({ ok: false, code: "SIGNAL_FORBIDDEN", error: "Cross-owner WebRTC signaling blocked" });
      }
      if (targetNodeId && targetNodeId !== rt.nodeId) {
        return finishSignal({ ok: false, code: "SIGNAL_NODE_MISMATCH", error: "Signaling target node mismatch" });
      }
    } else if (fromKind === "node") {
      if (String(fromId || "") !== rt.nodeId) {
        return finishSignal({ ok: false, code: "SIGNAL_FORBIDDEN", error: "Cross-node WebRTC signaling blocked" });
      }
    } else {
      return finishSignal({ ok: false, code: "SIGNAL_FORBIDDEN" });
    }

    // 15s signaling TTL check
    const nowMs = nowFn();
    const nowSec = Math.floor(nowMs / 1000);
    if (typeof msg.ts === "number" && Number.isFinite(msg.ts) && (nowMs - msg.ts) > meshCrypto.WEBRTC_SIGNAL_TTL_SEC * 1000) {
      return finishSignal({ ok: false, code: "SIGNAL_EXPIRED", error: "WebRTC signal exceeded 15s TTL" });
    }

    // Sliding-window rate limit (30 signals / 15s / session)
    let bucket = webrtcSignalRateBuckets.get(targetSessionId);
    if (!bucket || (nowMs - bucket.startMs) >= WEBRTC_SIGNAL_WINDOW_MS) {
      bucket = { startMs: nowMs, count: 1 };
      webrtcSignalRateBuckets.set(targetSessionId, bucket);
    } else {
      bucket.count++;
      if (bucket.count > WEBRTC_SIGNAL_RATE_LIMIT) {
        return finishSignal({ ok: false, code: "SIGNAL_RATE_LIMITED", error: "WebRTC signaling rate limit exceeded" });
      }
    }

    // Anti-MITM DTLS fingerprint lock per peer inside this session
    const sdpStr = typeof msg.sdp === "string" ? msg.sdp : "";
    const fp = meshCrypto.normalizeDtlsFingerprint(msg.dtlsFingerprint || meshCrypto.extractDtlsFingerprintFromSdp(sdpStr));
    if (sigType === "webrtc_offer" || sigType === "webrtc_answer") {
      if (!fp) return finishSignal({ ok: false, code: "MISSING_DTLS_FINGERPRINT", error: "Offer/answer must include SHA-256 DTLS fingerprint" });
      const locked = webrtcLockedFingerprints.get(targetSessionId) || {
        clientFp: rt.clientDtlsFingerprint || "",
        nodeFp: rt.targetDtlsFingerprint || ""
      };
      if (fromKind === "client") {
        if (locked.clientFp && locked.clientFp !== fp) {
          return finishSignal({ ok: false, code: "DTLS_FINGERPRINT_LOCK_VIOLATION", error: "Client DTLS fingerprint changed mid-session (MITM blocked)" });
        }
        locked.clientFp = fp;
      } else {
        if (locked.nodeFp && locked.nodeFp !== fp) {
          return finishSignal({ ok: false, code: "DTLS_FINGERPRINT_LOCK_VIOLATION", error: "Node DTLS fingerprint changed mid-session (MITM blocked)" });
        }
        locked.nodeFp = fp;
      }
      webrtcLockedFingerprints.set(targetSessionId, locked);
    }

    const signed = meshCrypto.signWebRtcSignalEnvelope({
      type: sigType,
      sessionId: rt.sessionId,
      routeId: rt.routeId,
      from: fromKind,
      sdp: sdpStr,
      dtlsFingerprint: fp
    }, keyPair.privateKey, { nowSec, ttlSec: meshCrypto.WEBRTC_SIGNAL_TTL_SEC });

    const frame = {
      type: sigType,
      sessionId: rt.sessionId,
      routeId: rt.routeId,
      nodeId: rt.nodeId,
      sdp: sdpStr || undefined,
      candidate: msg.candidate,
      dtlsFingerprint: fp || undefined,
      from: fromKind,
      ts: nowMs,
      expiresAt: signed.envelope.exp * 1000,
      envelope: signed.envelope,
      envelopeSignature: signed.signature,
      hubPublicKeyHex: keyPair.publicKeyRawHex
    };
    const delivered = fromKind === "client"
      ? onSendToNode(rt.nodeId, frame)
      : onSendToClient(rt.sessionId, frame);
    return finishSignal({ ok: Boolean(delivered), delivered: Boolean(delivered), envelope: signed.envelope, envelopeSignature: signed.signature });
  }

  function listRelays(filter) {
    const f = filter || {};
    const out = [];
    for (const r of relaysById.values()) {
      if (f.region && r.region !== sanitizeRelayRegion(f.region, "")) continue;
      if (f.type && r.type !== f.type) continue;
      if (f.state && r.state !== f.state) continue;
      out.push(sanitizePublicRelayView(r));
    }
    out.sort((a, b) => (a.region + ":" + a.relayId).localeCompare(b.region + ":" + b.relayId));
    return out;
  }

  function getRegistrySummary() {
    const list = listRelays();
    const byRegion = {};
    let activeCount = 0;
    let drainingCount = 0;
    let quarantinedCount = 0;
    let totalActiveTunnels = 0;
    for (const r of list) {
      if (!byRegion[r.region]) byRegion[r.region] = [];
      byRegion[r.region].push(r);
      if (r.relayState === "ACTIVE") activeCount++;
      else if (r.relayState === "DRAINING") drainingCount++;
      else if (r.relayState === "QUARANTINED") quarantinedCount++;
      totalActiveTunnels += r.activeTunnels;
    }
    return {
      communityRelaysEnabled: runtimeConfig.get("communityRelaysEnabled") !== false,
      totalRelays: list.length,
      activeCount,
      drainingCount,
      quarantinedCount,
      totalActiveTunnels,
      activeRoutes: routesById.size,
      byRegion,
      relays: list,
      recentViolations: violationsLog.slice(0, 50)
    };
  }

  /**
   * Strict zero-leak public telemetry summary for /lab Mission Control.
   * Strips relayId, relay name, endpoints, ownerId, deviceId, and any route PII.
   */
  function getPublicTelemetryStats() {
    const clusterMap = new Map();
    let activeCount = 0;
    let drainingCount = 0;
    let cooldownCount = 0;
    let quarantinedCount = 0;
    let federatedCount = 0;
    let totalActiveTunnels = 0;

    for (const r of relaysById.values()) {
      const state = String(r.state || "COOLDOWN");
      if (state === "ACTIVE") activeCount++;
      else if (state === "DRAINING") drainingCount++;
      else if (state === "QUARANTINED") quarantinedCount++;
      else cooldownCount++;
      if (r.federated) federatedCount++;
      const tunnels = Number(r.activeTunnels || 0);
      totalActiveTunnels += tunnels;

      const regionCode = String(r.regionCode || r.region || "global").slice(0, 24);
      const continent = String(r.continent || normalizeContinent("", r.country) || "GL").slice(0, 8);
      const relayType = r.federated ? "federated" : (r.type === "official" ? "official" : "community");
      const key = continent + "|" + regionCode + "|" + relayType + "|" + state;
      let c = clusterMap.get(key);
      if (!c) {
        c = {
          regionCode,
          continent,
          country: String(r.country || "").toUpperCase().slice(0, 4),
          type: relayType,
          state,
          relayCount: 0,
          onlineCount: 0,
          activeTunnels: 0,
          capacityTotal: 0,
          rttSum: 0,
          rttCount: 0,
          trustSum: 0
        };
        clusterMap.set(key, c);
      }
      c.relayCount++;
      if (relayWsById.has(r.relayId) && relayWsById.get(r.relayId).readyState === 1) c.onlineCount++;
      c.activeTunnels += tunnels;
      c.capacityTotal += Number(r.capacity || 0);
      if (typeof r.rttAvgMs === "number" && Number.isFinite(r.rttAvgMs)) {
        c.rttSum += r.rttAvgMs;
        c.rttCount++;
      }
      c.trustSum += Number(r.trustScore !== undefined ? r.trustScore : 100);
    }

    const clusters = Array.from(clusterMap.values()).map((c) => ({
      regionCode: c.regionCode,
      continent: c.continent,
      country: c.country,
      type: c.type,
      state: c.state,
      relayCount: c.relayCount,
      onlineCount: c.onlineCount,
      activeTunnels: c.activeTunnels,
      capacityTotal: c.capacityTotal,
      avgRttMs: c.rttCount > 0 ? Number((c.rttSum / c.rttCount).toFixed(1)) : null,
      trustScoreAvg: c.relayCount > 0 ? Math.round(c.trustSum / c.relayCount) : 100
    }));

    let activeTier1 = 0;
    let activeTier2 = 0;
    let activeTier3 = 0;
    let activeTier4 = 0;
    for (const rt of routesById.values()) {
      if (rt.status !== "active") continue;
      if (rt.clientDtlsFingerprint || rt.targetDtlsFingerprint) activeTier2++;
      if (rt.relayId && rt.relayId !== "hub") activeTier3++;
      else activeTier4++;
      const ep = nodeEndpoints.get(rt.nodeId);
      if (ep && ((ep.lanEndpoints && ep.lanEndpoints.length) || (ep.lanIps && ep.lanIps.length))) activeTier1++;
    }

    return {
      totalRelays: relaysById.size,
      activeCount,
      drainingCount,
      cooldownCount,
      quarantinedCount,
      federatedCount,
      totalActiveTunnels,
      activeRoutes: routesById.size,
      signingKeyReady: Boolean(keyPair && keyPair.publicKeyRawHex),
      webrtcP2pEnabled: runtimeConfig.get("webrtcP2pEnabled") !== false,
      communityRelaysEnabled: runtimeConfig.get("communityRelaysEnabled") !== false,
      violationsCount: violationsLog.length,
      plansCreated: publicStats.plansCreated,
      webrtcSignalsTotal: publicStats.webrtcSignalsTotal,
      webrtcSignalsDelivered: publicStats.webrtcSignalsDelivered,
      webrtcSignalsRejected: publicStats.webrtcSignalsRejected,
      activeTierRoutes: {
        tier1Lan: activeTier1,
        tier2WebRtc: activeTier2,
        tier3Regional: activeTier3,
        tier4Hub: activeTier4
      },
      historicalTierPlans: { ...publicStats.tierCounts },
      clusters
    };
  }

  // =========================================================================
  // Control Plane WebSocket endpoint for Regional Relays: /_relay/uplink
  // =========================================================================
  function handleRelayWsUpgrade(req, socket, head) {
    if (!relayWss) {
      relayWss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024, perMessageDeflate: false });
      relayWss.on("connection", (ws) => {
        try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
        const relayId = ws.relayId;
        const prev = relayWsById.get(relayId);
        if (prev && prev !== ws) { try { prev.close(1000, "Replaced"); } catch {} }
        relayWsById.set(relayId, ws);

        const rec = relaysById.get(relayId);
        if (rec && !rec.revoked && rec.state !== "QUARANTINED") {
          rec.lastHeartbeatAt = new Date(nowFn()).toISOString();
        }

        ws.on("message", (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
          if (!msg || typeof msg !== "object") return;
          if (msg.type === "relay_heartbeat") {
            const out = handleHeartbeat(relayId, msg);
            onSendRelayFrame(ws, { type: "relay_heartbeat_ack", ok: out.ok, state: out.relay ? out.relay.relayState : "QUARANTINED", ts: nowFn() });
          } else if (msg.type === "relay_drain") {
            handleDrain(relayId, msg.reason || "relay_drain");
          } else if (msg.type === "relay_ready") {
            handleReady(relayId);
          }
        });

        ws.on("close", () => {
          if (relayWsById.get(relayId) === ws) {
            relayWsById.delete(relayId);
            const r = relaysById.get(relayId);
            if (r && r.state === "ACTIVE") {
              handleDrain(relayId, "relay_socket_disconnected");
            }
          }
        });
        ws.on("error", () => {});
      });
    }

    const relayId = String(req.headers["x-relay-id"] || "").trim();
    const relaySecret = String(req.headers["x-relay-secret"] || "").trim();
    const rec = authenticateRelay(relayId, relaySecret);
    if (!rec) {
      try { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); } catch {}
      return;
    }
    relayWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => {});
      ws.relayId = rec.relayId;
      relayWss.emit("connection", ws, req);
    });
  }

  function shutdownRelaySockets() {
    for (const [, ws] of relayWsById.entries()) {
      try { ws.close(1001, "Hub shutting down"); } catch {}
    }
    relayWsById.clear();
  }

  return {
    configureHooks,
    loadFromDb,
    getHubPublicKeyInfo,
    setNodeMeshMetadata,
    getNodeMeshPubKey,
    getNodeEndpoints,
    registerRelay,
    authenticateRelay,
    approveRelay,
    selectBestRelays,
    createConnectionPlan,
    revokeRoute,
    revokeRoutesForToken,
    revokeRoutesForNode,
    revokeAllRoutes,
    migrateRoutesFromRelay,
    quarantineRelay,
    handleDrain,
    handleReady,
    handleHeartbeat,
    handleIntegrityViolation,
    forwardWebRtcSignal,
    getWebRtcStunUrls,
    listRelays,
    getRegistrySummary,
    getPublicTelemetryStats,
    handleRelayWsUpgrade,
    shutdownRelaySockets,
    _relaysById: relaysById,
    _routesById: routesById,
    _relayWsById: relayWsById,
    _violationsLog: violationsLog,
    _signingKeys: keyPair
  };
}

function attachMeshRoutes(app, deps) {
  const { relayRegistry, resolveGatewayBearer, resolveSessionUser, requireAuth, activeNodes, getActiveNodeForOwner } = deps;

  app.get("/api/mesh/region", (req, res) => {
    const geo = extractGeoFromHeaders(req.headers);
    const ranked = relayRegistry.selectBestRelays({
      clientRegion: req.query.region || geo.regionCode || "",
      clientCountry: req.query.country || geo.country || "",
      clientContinent: req.query.continent || geo.continent || "",
      clientLat: geo.lat,
      clientLon: geo.lon,
      relayPolicy: "auto",
      requireFreshHeartbeat: false
    });
    const nearest = ranked[0] ? {
      relayId: ranked[0].relay.relayId,
      region: ranked[0].relay.regionCode || ranked[0].relay.region,
      continent: ranked[0].relay.continent || "",
      rttMs: ranked[0].rttMs,
      distanceKm: ranked[0].distanceKm
    } : null;
    res.json({
      ok: true,
      detectedRegion: (req.query.region || geo.regionCode || (nearest && nearest.region) || "global").toLowerCase(),
      detectedContinent: (req.query.continent || geo.continent || (nearest && nearest.continent) || "").toUpperCase(),
      detectedCountry: (req.query.country || geo.country || "").toUpperCase(),
      nearestRelay: nearest,
      activeRelayCount: ranked.length
    });
  });

  app.get("/api/mesh/public-key", (_req, res) => {
    res.json({ ok: true, ...relayRegistry.getHubPublicKeyInfo() });
  });

  app.post("/api/mesh/route", async (req, res) => {
    try {
      const authHdr = String(req.headers.authorization || "");
      const rawToken = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
      let principal = rawToken ? await resolveGatewayBearer(rawToken) : null;
      if (!principal && typeof resolveSessionUser === "function") {
        const sess = await resolveSessionUser(req);
        if (sess && sess.user) {
          principal = {
            isAdmin: true,
            ownerId: String(sess.user._id),
            nodeId: String((req.body && req.body.nodeId) || ""),
            allowedDbs: null,
            role: "readwrite",
            keyPrefix: "",
            rateLimitPerMin: 10000,
            relayPolicy: "auto"
          };
        }
      }
      if (!principal) return res.status(401).json({ ok: false, error: "Authentication required" });

      const b = req.body || {};
      const requestedNodeId = String(b.nodeId || principal.nodeId || "").trim();
      if (!requestedNodeId) return res.status(400).json({ ok: false, error: "nodeId is required" });
      if (!principal.isAdmin && principal.nodeId && requestedNodeId !== principal.nodeId && !(Array.isArray(principal.migratedFromNodeIds) && principal.migratedFromNodeIds.includes(requestedNodeId))) {
        return res.status(403).json({ ok: false, error: "Token not authorized for node " + requestedNodeId });
      }
      const liveRec = typeof getActiveNodeForOwner === "function"
        ? getActiveNodeForOwner(requestedNodeId, principal.ownerId)
        : (activeNodes ? activeNodes.get(requestedNodeId) : null);
      const effectiveNodeId = liveRec ? liveRec.nodeId : requestedNodeId;

      const geo = extractGeoFromHeaders(req.headers);
      const plan = relayRegistry.createConnectionPlan({
        principal,
        nodeId: effectiveNodeId,
        db: b.db !== undefined ? Number(b.db) : 0,
        clientEphemeralPubKey: b.clientEphemeralPubKey,
        targetNodePubKey: relayRegistry.getNodeMeshPubKey(effectiveNodeId) || b.targetNodePubKey,
        clientRegion: b.clientRegion || b.region || geo.regionCode || "",
        clientCountry: b.clientCountry || b.country || geo.country || "",
        clientState: b.clientState || b.state || "",
        clientContinent: b.clientContinent || b.continent || geo.continent || "",
        clientLat: b.clientLat !== undefined ? Number(b.clientLat) : geo.lat,
        clientLon: b.clientLon !== undefined ? Number(b.clientLon) : geo.lon,
        clientLanIp: b.clientLanIp || "",
        clientIpv6: b.clientIpv6 || "",
        clientDtlsFingerprint: b.clientDtlsFingerprint || "",
        targetDtlsFingerprint: b.targetDtlsFingerprint || "",
        rttProbes: b.rttProbes || [],
        requestedPolicy: b.relayPolicy
      });
      res.json(plan);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "MESH_ROUTE_FAILED", error: err.message });
    }
  });

  // Opt-in registration endpoint for Android / VPS / PC community relays
  app.post("/api/mesh/relays/register", requireAuth, (req, res) => {
    try {
      const b = req.body || {};
      const out = relayRegistry.registerRelay({
        relayId: b.relayId,
        name: b.name || (req.user.username + "-relay"),
        type: "community",
        approved: false,
        state: "COOLDOWN",
        ownerId: req.user._id,
        deviceId: b.deviceId || "",
        region: b.region || "global",
        regionCode: b.regionCode || b.region || "global",
        continent: b.continent || "",
        country: b.country || "",
        geoState: b.state || "",
        lat: b.lat,
        lon: b.lon,
        endpoints: b.endpoints || {},
        capacity: Math.min(50, Math.max(1, Number(b.capacity || 20))),
        natType: b.natType || "UNKNOWN",
        platform: b.platform || "android",
        publicKey: b.publicKey || "",
        dailyDataCapMb: Math.min(5000, Math.max(50, Number(b.dailyDataCapMb || 500)))
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/mesh/relays/public", (_req, res) => {
    const summary = relayRegistry.getRegistrySummary();
    res.json({
      ok: true,
      communityRelaysEnabled: summary.communityRelaysEnabled,
      activeCount: summary.activeCount,
      relays: summary.relays.filter((r) => r.relayState === "ACTIVE" && r.approved).map((r) => ({
        relayId: r.relayId,
        type: r.type,
        region: r.region,
        regionCode: r.regionCode,
        continent: r.continent,
        country: r.country,
        rttAvgMs: r.rttAvgMs,
        baselineRttMs: r.baselineRttMs,
        trustScore: r.trustScore,
        wss: r.endpoints ? r.endpoints.wss : ""
      }))
    });
  });
}

function attachAdminMeshRelayRoutes(app, prefix, authMiddleware, relayRegistry, pushAudit) {
  const base = prefix.replace(/\/+$/, "");

  app.get(base + "/mesh/relays", authMiddleware, (_req, res) => {
    res.json({ ok: true, ...relayRegistry.getRegistrySummary() });
  });

  app.post(base + "/mesh/relays/register", authMiddleware, (req, res) => {
    try {
      const b = req.body || {};
      const out = relayRegistry.registerRelay({
        relayId: b.relayId,
        name: b.name,
        type: b.type === "official" ? "official" : "community",
        approved: b.approved !== undefined ? Boolean(b.approved) : true,
        state: b.state || "ACTIVE",
        region: b.region || "global",
        regionCode: b.regionCode || b.region || "global",
        continent: b.continent || "",
        country: b.country || "",
        geoState: b.stateName || b.geoState || "",
        lat: b.lat,
        lon: b.lon,
        endpoints: b.endpoints || {},
        capacity: b.capacity || 100,
        natType: b.natType || "PUBLIC_SERVER",
        platform: b.platform || "vps",
        publicKey: b.publicKey || ""
      });
      if (pushAudit) pushAudit({ action: "mesh_relay_registered", actor: (req.user && req.user.username) || "admin", message: "Registered relay " + out.relay.relayId + " (" + out.relay.type + ", " + out.relay.region + ")" });
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post(base + "/mesh/relays/:relayId/approve", authMiddleware, (req, res) => {
    try {
      const relay = relayRegistry.approveRelay(req.params.relayId, req.user && req.user.username);
      if (!relay) return res.status(404).json({ ok: false, error: "Relay not found" });
      if (pushAudit) pushAudit({ action: "mesh_relay_approved", actor: (req.user && req.user.username) || "admin", message: "Approved relay " + relay.relayId });
      res.json({ ok: true, relay });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post(base + "/mesh/relays/:relayId/drain", authMiddleware, (req, res) => {
    const out = relayRegistry.handleDrain(req.params.relayId, (req.body && req.body.reason) || "admin_force_drain");
    if (!out) return res.status(404).json({ ok: false, error: "Relay not found or already quarantined" });
    if (pushAudit) pushAudit({ action: "mesh_relay_drained", actor: (req.user && req.user.username) || "admin", message: "Force-drained relay " + req.params.relayId + " (migrated " + out.migration.migratedCount + ")" });
    res.json({ ok: true, ...out });
  });

  app.post(base + "/mesh/relays/:relayId/quarantine", authMiddleware, (req, res) => {
    const out = relayRegistry.quarantineRelay(req.params.relayId, (req.body && req.body.reason) || "admin_quarantine", req.user && req.user.username);
    if (!out) return res.status(404).json({ ok: false, error: "Relay not found" });
    if (pushAudit) pushAudit({ action: "mesh_relay_quarantined", level: "error", actor: (req.user && req.user.username) || "admin", message: "Quarantined & banned relay " + req.params.relayId });
    res.json({ ok: true, ...out });
  });

  app.post(base + "/mesh/community-toggle", authMiddleware, async (req, res) => {
    try {
      const enabled = Boolean(req.body && req.body.enabled);
      await runtimeConfig.set("communityRelaysEnabled", enabled, { actor: (req.user && req.user.username) || "admin" });
      if (pushAudit) pushAudit({ action: "mesh_community_toggle", actor: (req.user && req.user.username) || "admin", message: "communityRelaysEnabled -> " + enabled });
      res.json({ ok: true, communityRelaysEnabled: enabled });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });
}

module.exports = {
  VALID_RELAY_STATES,
  VALID_RELAY_POLICIES,
  VALID_CONTINENTS,
  DEFAULT_STUN_SERVERS,
  extractGeoFromHeaders,
  normalizeContinent,
  normalizeContinentList,
  normalizeCountryList,
  computeMedian,
  haversineKm,
  resolveEffectiveRelayPolicy,
  samePrivateSubnet24,
  isPublicIpv6,
  loadMeshSigningKeys,
  createRelayRegistry,
  attachMeshRoutes,
  attachAdminMeshRelayRoutes
};
