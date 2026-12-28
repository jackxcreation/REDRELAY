"use strict";

const crypto = require("crypto");
const { SystemConfig } = require("./models");
const runtimeConfig = require("./runtime-config");
const meshCrypto = require("./mesh-crypto");

/**
 * RedRelay Global Federation & Reciprocal Peering Protocol
 *
 * - Persistent Ed25519 Hub Identity (persisted in MongoDB SystemConfig).
 * - Default opt-in = false (standalone until admin joins Global Federation).
 * - Reciprocal access: contributing an ACTIVE regional blind relay unlocks
 *   E2EE peer relays across remote regions worldwide.
 * - Strict zero-trust isolation: federated traffic ALWAYS runs over RRM1 E2EE
 *   with opaque routeIds; federated hubs never share users, emails, tokens, or plaintext keys.
 * - Integrity violations automatically quarantine the offending federated peer hub.
 */

const FEDERATION_IDENTITY_SCOPE = "federation_identity";
const GLOBAL_OWNER = "global";
const GLOBAL_NODE = "global";
const DEFAULT_FEDERATION_DIRECTORY_URL = "https://redrelay.onrender.com";
const CHALLENGE_TTL_MS = 60_000;
const PEER_STALE_MS = 180_000;
const PEER_SYNC_INTERVAL_MS = 45_000;

function isDbConnected() {
  return Boolean(SystemConfig && SystemConfig.db && SystemConfig.db.readyState === 1);
}

function canonicalJson(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalJson).join(",") + "]";
  const keys = Object.keys(obj).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

function deriveHubId(pubKeyHex) {
  const digest = crypto.createHash("sha256").update(String(pubKeyHex || ""), "utf8").digest("hex");
  return "hub_" + digest.slice(0, 16);
}

function isValidEndpointUrl(raw, allowLocal) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "wss:" && !(allowLocal && u.protocol === "ws:")) return false;
    if (!allowLocal && /^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i.test(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function signEd25519Payload(payloadObj, privateKey) {
  const msg = Buffer.from(canonicalJson(payloadObj), "utf8");
  return crypto.sign(null, msg, privateKey).toString("base64url");
}

function verifyEd25519Payload(payloadObj, signatureB64u, publicKeyOrHex) {
  try {
    const pubKey = meshCrypto.loadEd25519PublicKey(publicKeyOrHex);
    if (!pubKey || !signatureB64u) return false;
    const msg = Buffer.from(canonicalJson(payloadObj), "utf8");
    const sig = Buffer.from(String(signatureB64u), "base64url");
    return crypto.verify(null, msg, pubKey, sig);
  } catch {
    return false;
  }
}

function createFederationManager(options) {
  const o = options || {};
  const relayRegistry = o.relayRegistry;
  const persistToDb = o.persistToDb !== false;
  const allowLocalEndpoints = Boolean(o.allowLocalEndpoints);
  const fetchImpl = typeof o.fetch === "function" ? o.fetch : globalThis.fetch;
  const nowFn = typeof o.nowFn === "function" ? o.nowFn : () => Date.now();
  const auditFn = typeof o.onAudit === "function" ? o.onAudit : () => {};

  let identity = o.identity || null; // { hubId, publicKey, privateKey, publicKeyPem, publicKeyHex, privateKeyPem }
  const directoryChallenges = new Map(); // nonce -> { nonce, expMs }
  const directoryPeers = new Map();      // hubId -> peerRecord
  let syncTimer = null;
  let lastSyncError = null;
  let lastSyncedAt = null;
  let directoryMode = Boolean(o.actAsDirectory);

  function ensureIdentity() {
    if (identity) return identity;
    const kp = meshCrypto.generateEd25519KeyPair();
    const privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString("utf8");
    const hubId = deriveHubId(kp.publicKeyRawHex);
    identity = {
      hubId,
      publicKey: kp.publicKey,
      privateKey: kp.privateKey,
      publicKeyPem: kp.publicKeyPem,
      publicKeyHex: kp.publicKeyRawHex,
      privateKeyPem
    };
    return identity;
  }

  async function initIdentity() {
    if (persistToDb && isDbConnected()) {
      try {
        const doc = await SystemConfig.findOne({
          ownerId: GLOBAL_OWNER,
          nodeId: GLOBAL_NODE,
          scope: FEDERATION_IDENTITY_SCOPE
        }).lean();
        if (doc && doc.config && doc.config.privateKeyPem && doc.config.publicKeyHex) {
          const priv = meshCrypto.loadEd25519PrivateKey(doc.config.privateKeyPem);
          const pub = meshCrypto.loadEd25519PublicKey(doc.config.publicKeyPem || doc.config.publicKeyHex);
          if (priv && pub) {
            identity = {
              hubId: doc.config.hubId || deriveHubId(doc.config.publicKeyHex),
              publicKey: pub,
              privateKey: priv,
              publicKeyPem: doc.config.publicKeyPem,
              publicKeyHex: doc.config.publicKeyHex,
              privateKeyPem: doc.config.privateKeyPem
            };
            return identity;
          }
        }
        const id = ensureIdentity();
        await SystemConfig.findOneAndUpdate(
          { ownerId: GLOBAL_OWNER, nodeId: GLOBAL_NODE, scope: FEDERATION_IDENTITY_SCOPE },
          {
            $set: {
              config: {
                hubId: id.hubId,
                publicKeyPem: id.publicKeyPem,
                publicKeyHex: id.publicKeyHex,
                privateKeyPem: id.privateKeyPem,
                createdAt: new Date(nowFn()).toISOString()
              },
              updatedBy: "federation"
            }
          },
          { upsert: true }
        );
        return id;
      } catch {
        return ensureIdentity();
      }
    }
    return ensureIdentity();
  }

  // =========================================================================
  // Federation Directory Server Actions (receives registrations from peer hubs)
  // =========================================================================
  function issueChallenge() {
    const id = ensureIdentity();
    const now = nowFn();
    for (const [k, v] of directoryChallenges.entries()) {
      if (v.expMs <= now) directoryChallenges.delete(k);
    }
    const nonce = "fch_" + crypto.randomBytes(16).toString("hex");
    const expMs = now + CHALLENGE_TTL_MS;
    directoryChallenges.set(nonce, { nonce, expMs });
    return {
      ok: true,
      nonce,
      exp: Math.floor(expMs / 1000),
      directoryHubId: id.hubId,
      directoryPubKeyHex: id.publicKeyHex
    };
  }

  function registerDirectoryPeer(body) {
    directoryMode = true;
    const b = (body && typeof body === "object") ? body : {};
    const hubId = String(b.hubId || "").trim();
    const hubPubKeyHex = String(b.hubPubKeyHex || b.hubPubKey || "").trim().toLowerCase();
    const regionCode = String(b.regionCode || "global").trim().toLowerCase().slice(0, 32);
    const continent = String(b.continent || "").trim().toUpperCase().slice(0, 8);
    const country = String(b.country || "").trim().toLowerCase().slice(0, 4);
    const relayEndpoint = String(b.relayEndpoint || "").trim();
    const nonce = String(b.nonce || "").trim();
    const ts = Number(b.ts || 0);
    const sig = String(b.signature || "").trim();

    if (!hubId || !/^[a-f0-9]{64}$/.test(hubPubKeyHex)) {
      throw Object.assign(new Error("Invalid hubId or Ed25519 hubPubKeyHex"), { statusCode: 400, code: "FEDERATION_BAD_IDENTITY" });
    }
    if (deriveHubId(hubPubKeyHex) !== hubId) {
      throw Object.assign(new Error("hubId does not match Ed25519 public key"), { statusCode: 403, code: "FEDERATION_KEY_MISMATCH" });
    }
    if (!isValidEndpointUrl(relayEndpoint, allowLocalEndpoints)) {
      throw Object.assign(new Error("Valid WSS relayEndpoint required for federation registration"), { statusCode: 400, code: "FEDERATION_BAD_ENDPOINT" });
    }
    const ch = directoryChallenges.get(nonce);
    if (!ch || ch.expMs < nowFn()) {
      throw Object.assign(new Error("Missing, expired, or already-used federation challenge nonce"), { statusCode: 403, code: "FEDERATION_BAD_CHALLENGE" });
    }
    const signedPayload = {
      action: "register",
      hubId,
      hubPubKeyHex,
      regionCode,
      continent,
      country,
      relayEndpoint,
      nonce,
      ts
    };
    if (!verifyEd25519Payload(signedPayload, sig, hubPubKeyHex)) {
      throw Object.assign(new Error("Ed25519 challenge-response signature invalid"), { statusCode: 403, code: "FEDERATION_BAD_SIGNATURE" });
    }
    // Consume challenge single-use only after verification succeeds or fails consistently
    directoryChallenges.delete(nonce);

    const existing = directoryPeers.get(hubId);
    if (existing && (existing.quarantined || existing.state === "QUARANTINED")) {
      throw Object.assign(new Error("Peer hub is permanently quarantined by Federation Directory"), { statusCode: 403, code: "FEDERATION_QUARANTINED" });
    }

    const relayId = "fed_" + hubId;
    const peerRec = {
      hubId,
      hubPubKeyHex,
      relayId,
      regionCode: regionCode || "global",
      continent,
      country,
      relayEndpoint,
      state: "ACTIVE",
      peeringHealthScore: existing ? existing.peeringHealthScore : 100,
      trustScore: existing ? existing.trustScore : 100,
      rttAvgMs: typeof b.rttAvgMs === "number" ? b.rttAvgMs : (existing ? existing.rttAvgMs : 35),
      capacity: Math.max(10, Math.min(2000, Number(b.capacity || 100))),
      activeTunnels: Math.max(0, Number(b.activeTunnels || 0)),
      quarantined: false,
      quarantineReason: "",
      joinedAt: existing ? existing.joinedAt : new Date(nowFn()).toISOString(),
      lastHeartbeatAt: new Date(nowFn()).toISOString(),
      lastHeartbeatMs: nowFn()
    };
    directoryPeers.set(hubId, peerRec);

    if (relayRegistry) {
      relayRegistry.registerRelay({
        relayId,
        name: "Federated Peer (" + peerRec.regionCode + ")",
        type: "official",
        approved: true,
        state: "ACTIVE",
        region: peerRec.regionCode,
        regionCode: peerRec.regionCode,
        continent: peerRec.continent,
        country: peerRec.country,
        endpoints: { wss: peerRec.relayEndpoint },
        capacity: peerRec.capacity,
        rttAvgMs: peerRec.rttAvgMs,
        trustScore: peerRec.trustScore,
        federated: true,
        federatedHubId: hubId,
        peeringHealthScore: peerRec.peeringHealthScore,
        publicKey: peerRec.hubPubKeyHex
      });
    }
    auditFn({ action: "federation_peer_joined", hubId, regionCode: peerRec.regionCode, continent: peerRec.continent });
    return peerRec;
  }

  function heartbeatDirectoryPeer(body) {
    const b = (body && typeof body === "object") ? body : {};
    const hubId = String(b.hubId || "").trim();
    const rec = directoryPeers.get(hubId);
    if (!rec) throw Object.assign(new Error("Unknown federated peer hub"), { statusCode: 404, code: "FEDERATION_UNKNOWN_PEER" });
    if (rec.quarantined) throw Object.assign(new Error("Peer hub quarantined"), { statusCode: 403, code: "FEDERATION_QUARANTINED" });
    const signedPayload = {
      action: "heartbeat",
      hubId,
      state: String(b.state || "ACTIVE"),
      activeTunnels: Number(b.activeTunnels || 0),
      dropRatePct: Number(b.dropRatePct || 0),
      rttAvgMs: Number(b.rttAvgMs || rec.rttAvgMs || 35),
      ts: Number(b.ts || 0)
    };
    if (!verifyEd25519Payload(signedPayload, b.signature, rec.hubPubKeyHex)) {
      throw Object.assign(new Error("Invalid heartbeat signature"), { statusCode: 403, code: "FEDERATION_BAD_SIGNATURE" });
    }
    if (Math.abs(nowFn() - signedPayload.ts) > 120_000) {
      throw Object.assign(new Error("Stale heartbeat timestamp"), { statusCode: 403, code: "FEDERATION_STALE_TS" });
    }
    rec.state = ["ACTIVE", "DRAINING", "COOLDOWN"].includes(signedPayload.state) ? signedPayload.state : "ACTIVE";
    rec.activeTunnels = Math.max(0, signedPayload.activeTunnels);
    rec.rttAvgMs = Math.max(1, signedPayload.rttAvgMs);
    const dropPct = Math.max(0, Math.min(100, signedPayload.dropRatePct));
    rec.peeringHealthScore = Math.max(0, Math.round(100 - dropPct * 4));
    rec.lastHeartbeatAt = new Date(nowFn()).toISOString();
    rec.lastHeartbeatMs = nowFn();

    if (dropPct >= Number(runtimeConfig.get("meshDropSpikePct") || 35)) {
      return quarantineDirectoryPeer(hubId, "federation_drop_spike:" + dropPct + "%");
    }
    if (relayRegistry && relayRegistry._relaysById.has(rec.relayId)) {
      const rl = relayRegistry._relaysById.get(rec.relayId);
      rl.state = rec.state;
      rl.rttAvgMs = rec.rttAvgMs;
      rl.activeTunnels = rec.activeTunnels;
      rl.peeringHealthScore = rec.peeringHealthScore;
      rl.lastHeartbeatAt = rec.lastHeartbeatAt;
    }
    return rec;
  }

  function unregisterDirectoryPeer(body) {
    const b = (body && typeof body === "object") ? body : {};
    const hubId = String(b.hubId || "").trim();
    const rec = directoryPeers.get(hubId);
    if (!rec) return { ok: true, removed: false };
    const signedPayload = { action: "unregister", hubId, ts: Number(b.ts || 0) };
    if (!verifyEd25519Payload(signedPayload, b.signature, rec.hubPubKeyHex)) {
      throw Object.assign(new Error("Invalid unregister signature"), { statusCode: 403, code: "FEDERATION_BAD_SIGNATURE" });
    }
    directoryPeers.delete(hubId);
    if (relayRegistry && relayRegistry._relaysById.has(rec.relayId)) {
      relayRegistry.handleDrain(rec.relayId, "federation_peer_left");
      relayRegistry._relaysById.delete(rec.relayId);
    }
    auditFn({ action: "federation_peer_left", hubId });
    return { ok: true, removed: true };
  }

  function quarantineDirectoryPeer(targetHubId, reason) {
    const rec = directoryPeers.get(String(targetHubId || "").trim());
    if (!rec) return null;
    rec.quarantined = true;
    rec.state = "QUARANTINED";
    rec.trustScore = 0;
    rec.peeringHealthScore = 0;
    rec.quarantineReason = String(reason || "integrity_violation").slice(0, 160);
    if (relayRegistry && relayRegistry._relaysById.has(rec.relayId)) {
      relayRegistry.quarantineRelay(rec.relayId, rec.quarantineReason, "federation_guard");
    }
    auditFn({ action: "federation_peer_quarantined", level: "error", hubId: rec.hubId, reason: rec.quarantineReason });
    return rec;
  }

  function recordDirectoryViolation(body) {
    const b = (body && typeof body === "object") ? body : {};
    const reporterHubId = String(b.reporterHubId || "").trim();
    const reporterPubKeyHex = String(b.reporterPubKeyHex || "").trim().toLowerCase();
    const targetHubId = String(b.targetHubId || "").trim();
    const reason = String(b.reason || "GCM_AUTH_FAIL").slice(0, 96);
    const ts = Number(b.ts || 0);

    if (!reporterHubId || !targetHubId || !/^[a-f0-9]{64}$/.test(reporterPubKeyHex)) {
      throw Object.assign(new Error("Invalid violation report fields"), { statusCode: 400 });
    }
    if (deriveHubId(reporterPubKeyHex) !== reporterHubId) {
      throw Object.assign(new Error("Reporter hubId mismatch"), { statusCode: 403 });
    }
    const signedPayload = { action: "violation", reporterHubId, targetHubId, reason, ts };
    if (!verifyEd25519Payload(signedPayload, b.signature, reporterPubKeyHex)) {
      throw Object.assign(new Error("Invalid reporter Ed25519 signature"), { statusCode: 403, code: "FEDERATION_BAD_SIGNATURE" });
    }
    const q = quarantineDirectoryPeer(targetHubId, reason);
    return { ok: true, quarantined: Boolean(q), targetHubId, reason };
  }

  function getDirectoryPeersSnapshot({ requesterHubId } = {}) {
    const id = ensureIdentity();
    const now = nowFn();

    // Enforce reciprocal access if requesterHubId identifies itself
    let unlocked = true;
    if (requesterHubId) {
      const me = directoryPeers.get(String(requesterHubId));
      if (me && (me.quarantined || me.state === "QUARANTINED")) {
        throw Object.assign(new Error("Hub quarantined from Federation Directory"), { statusCode: 403, code: "FEDERATION_QUARANTINED" });
      }
      if (me && (me.state !== "ACTIVE" || me.peeringHealthScore < 40)) {
        unlocked = false;
      }
    }

    const peers = [];
    if (unlocked) {
      for (const p of directoryPeers.values()) {
        if (p.quarantined || p.state !== "ACTIVE") continue;
        if (requesterHubId && p.hubId === requesterHubId) continue;
        if ((now - p.lastHeartbeatMs) > PEER_STALE_MS) continue;
        peers.push({
          hubId: p.hubId,
          hubPubKeyHex: p.hubPubKeyHex,
          relayId: p.relayId,
          regionCode: p.regionCode,
          continent: p.continent,
          country: p.country,
          relayEndpoint: p.relayEndpoint,
          state: p.state,
          peeringHealthScore: p.peeringHealthScore,
          trustScore: p.trustScore,
          rttAvgMs: p.rttAvgMs,
          capacity: p.capacity,
          activeTunnels: p.activeTunnels
        });
      }
    }

    const issuedAt = Math.floor(now / 1000);
    const exp = issuedAt + 60;
    const envelope = { directoryHubId: id.hubId, unlocked, issuedAt, exp, peers };
    const signature = signEd25519Payload(envelope, id.privateKey);
    return {
      ok: true,
      directoryHubId: id.hubId,
      directoryPubKeyHex: id.publicKeyHex,
      unlocked,
      issuedAt,
      exp,
      peers,
      signature
    };
  }

  // =========================================================================
  // Self-Hosted Hub Federation Client Actions
  // =========================================================================
  function _getDirectoryUrl(overrideUrl) {
    const raw = String(overrideUrl || runtimeConfig.get("federationDirectoryUrl") || DEFAULT_FEDERATION_DIRECTORY_URL).trim();
    return raw.replace(/\/+$/, "");
  }

  function _ingestSignedPeerSnapshot(snapshot, expectedDirPubKeyHex) {
    if (!snapshot || !Array.isArray(snapshot.peers)) return { ok: false, error: "Invalid snapshot" };
    const pub = expectedDirPubKeyHex || snapshot.directoryPubKeyHex;
    const envelope = {
      directoryHubId: snapshot.directoryHubId,
      unlocked: Boolean(snapshot.unlocked),
      issuedAt: Number(snapshot.issuedAt),
      exp: Number(snapshot.exp),
      peers: snapshot.peers
    };
    if (!verifyEd25519Payload(envelope, snapshot.signature, pub)) {
      throw Object.assign(new Error("Federation directory peer list Ed25519 signature invalid"), { statusCode: 403, code: "FEDERATION_BAD_DIRECTORY_SIG" });
    }
    const nowSec = Math.floor(nowFn() / 1000);
    if (envelope.exp < nowSec) {
      throw Object.assign(new Error("Federation directory peer list expired"), { statusCode: 403, code: "FEDERATION_EXPIRED_PEERS" });
    }
    if (!relayRegistry) return { ok: true, count: snapshot.peers.length };

    const myId = ensureIdentity().hubId;
    const seenRelayIds = new Set();
    for (const p of snapshot.peers) {
      if (!p || p.hubId === myId) continue;
      if (p.state !== "ACTIVE") continue;
      const rid = p.relayId || ("fed_" + p.hubId);
      seenRelayIds.add(rid);
      relayRegistry.registerRelay({
        relayId: rid,
        name: "Federated (" + (p.regionCode || "global") + ")",
        type: "official",
        approved: true,
        state: "ACTIVE",
        region: p.regionCode || "global",
        regionCode: p.regionCode || "global",
        continent: p.continent || "",
        country: p.country || "",
        endpoints: { wss: p.relayEndpoint },
        capacity: p.capacity || 100,
        rttAvgMs: p.rttAvgMs,
        trustScore: p.trustScore || 100,
        federated: true,
        federatedHubId: p.hubId,
        peeringHealthScore: p.peeringHealthScore || 100,
        publicKey: p.hubPubKeyHex || ""
      });
    }
    // Drain & remove federated peer relays no longer active/present in directory snapshot
    for (const [rid, rec] of Array.from(relayRegistry._relaysById.entries())) {
      if (rec.federated && !seenRelayIds.has(rid)) {
        relayRegistry.handleDrain(rid, "federation_peer_pruned");
        relayRegistry._relaysById.delete(rid);
      }
    }
    lastSyncedAt = new Date(nowFn()).toISOString();
    lastSyncError = null;
    return { ok: true, count: seenRelayIds.size, unlocked: envelope.unlocked };
  }

  async function syncPeersFromDirectory(overrideUrl) {
    if (!runtimeConfig.get("federationEnabled")) return { ok: false, skipped: true };
    const id = ensureIdentity();
    const dirUrl = _getDirectoryUrl(overrideUrl);

    // Send heartbeat if already registered
    try {
      const myTunnels = relayRegistry
        ? Array.from(relayRegistry._relaysById.values()).filter((r) => !r.federated && r.relayState === "ACTIVE").reduce((a, r) => a + Number(r.activeTunnels || 0), 0)
        : 0;
      const hbPayload = {
        action: "heartbeat",
        hubId: id.hubId,
        state: "ACTIVE",
        activeTunnels: myTunnels,
        dropRatePct: 0,
        rttAvgMs: 25,
        ts: nowFn()
      };
      const hbSig = signEd25519Payload(hbPayload, id.privateKey);
      await fetchImpl(dirUrl + "/api/federation/directory/heartbeat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...hbPayload, signature: hbSig })
      }).catch(() => {});
    } catch {}

    const res = await fetchImpl(dirUrl + "/api/federation/peers?hubId=" + encodeURIComponent(id.hubId));
    const snap = await res.json().catch(() => ({}));
    if (!res.ok || !snap.ok) {
      lastSyncError = snap.error || ("HTTP " + res.status);
      throw Object.assign(new Error(lastSyncError), { statusCode: res.status || 502 });
    }
    return _ingestSignedPeerSnapshot(snap);
  }

  async function joinFederation(opts) {
    const inp = opts || {};
    const id = await initIdentity();
    const dirUrl = _getDirectoryUrl(inp.directoryUrl);
    const regionCode = String(inp.regionCode || runtimeConfig.get("federationRegionCode") || "global").trim().toLowerCase().slice(0, 32);
    const continent = String(inp.continent || runtimeConfig.get("federationContinent") || "").trim().toUpperCase().slice(0, 8);
    const country = String(inp.country || "").trim().toLowerCase().slice(0, 4);
    const fallbackRelayUrl = (inp.baseUrl ? String(inp.baseUrl).replace(/^http/i, "ws").replace(/\/+$/, "") + "/_relay" : "");
    const relayEndpoint = String(inp.relayEndpoint || runtimeConfig.get("federationRelayWssUrl") || fallbackRelayUrl).trim();
    const persistCfg = inp.persist !== false && isDbConnected();

    if (!isValidEndpointUrl(relayEndpoint, allowLocalEndpoints)) {
      throw Object.assign(new Error("Valid WSS relayEndpoint required to join Global Federation"), { statusCode: 400 });
    }

    // 1. Challenge from Federation Directory
    const chRes = await fetchImpl(dirUrl + "/api/federation/challenge", { method: "POST" });
    const ch = await chRes.json().catch(() => ({}));
    if (!chRes.ok || !ch.ok || !ch.nonce) {
      throw Object.assign(new Error(ch.error || "Federation challenge request failed"), { statusCode: chRes.status || 502 });
    }

    // 2. Sign registration with persistent Ed25519 Hub Identity
    const regPayload = {
      action: "register",
      hubId: id.hubId,
      hubPubKeyHex: id.publicKeyHex,
      regionCode,
      continent,
      country,
      relayEndpoint,
      nonce: ch.nonce,
      ts: nowFn()
    };
    const signature = signEd25519Payload(regPayload, id.privateKey);
    const regRes = await fetchImpl(dirUrl + "/api/federation/directory/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...regPayload, signature, capacity: inp.capacity || 100, rttAvgMs: inp.rttAvgMs || 25 })
    });
    const regData = await regRes.json().catch(() => ({}));
    if (!regRes.ok || !regData.ok) {
      throw Object.assign(new Error(regData.error || "Federation registration rejected"), { statusCode: regRes.status || 403 });
    }

    await runtimeConfig.set("federationDirectoryUrl", dirUrl, { persist: persistCfg, actor: inp.actor || "admin" });
    await runtimeConfig.set("federationRegionCode", regionCode, { persist: persistCfg, actor: inp.actor || "admin" });
    if (continent) await runtimeConfig.set("federationContinent", continent, { persist: persistCfg, actor: inp.actor || "admin" });
    await runtimeConfig.set("federationRelayWssUrl", relayEndpoint, { persist: persistCfg, actor: inp.actor || "admin" });
    await runtimeConfig.set("federationEnabled", true, { persist: persistCfg, actor: inp.actor || "admin" });

    const syncRes = await syncPeersFromDirectory(dirUrl).catch((e) => ({ ok: false, error: e.message }));
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = setInterval(() => {
      syncPeersFromDirectory().catch(() => {});
    }, PEER_SYNC_INTERVAL_MS);
    if (typeof syncTimer.unref === "function") syncTimer.unref();

    auditFn({ action: "federation_joined", actor: inp.actor || "admin", directoryUrl: dirUrl, regionCode });
    return {
      ok: true,
      mode: "federated",
      hubId: id.hubId,
      directoryUrl: dirUrl,
      regionCode,
      continent,
      sync: syncRes,
      status: getFederationStatus()
    };
  }

  async function leaveFederation(opts) {
    const inp = opts || {};
    const id = ensureIdentity();
    const dirUrl = _getDirectoryUrl(inp.directoryUrl);
    const persistCfg = inp.persist !== false && isDbConnected();

    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }

    const unregPayload = { action: "unregister", hubId: id.hubId, ts: nowFn() };
    const signature = signEd25519Payload(unregPayload, id.privateKey);
    try {
      await fetchImpl(dirUrl + "/api/federation/directory/unregister", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...unregPayload, signature })
      });
    } catch {}

    await runtimeConfig.set("federationEnabled", false, { persist: persistCfg, actor: inp.actor || "admin" });
    if (relayRegistry) {
      for (const [rid, rec] of Array.from(relayRegistry._relaysById.entries())) {
        if (rec.federated) {
          relayRegistry.handleDrain(rid, "federation_left");
          relayRegistry._relaysById.delete(rid);
        }
      }
    }
    auditFn({ action: "federation_left", actor: inp.actor || "admin" });
    return { ok: true, mode: "standalone", status: getFederationStatus() };
  }

  async function reportPeerViolation(targetHubId, reason) {
    if (!targetHubId) return null;
    const id = ensureIdentity();
    const dirUrl = _getDirectoryUrl();
    if (directoryMode && directoryPeers.has(targetHubId)) {
      quarantineDirectoryPeer(targetHubId, reason);
    }
    const payload = {
      action: "violation",
      reporterHubId: id.hubId,
      targetHubId,
      reason: String(reason || "GCM_AUTH_FAIL").slice(0, 96),
      ts: nowFn()
    };
    const signature = signEd25519Payload(payload, id.privateKey);
    try {
      const r = await fetchImpl(dirUrl + "/api/federation/directory/violation", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, reporterPubKeyHex: id.publicKeyHex, signature })
      });
      return r.json().catch(() => null);
    } catch {
      return null;
    }
  }

  function getFederationStatus() {
    const id = ensureIdentity();
    const enabled = Boolean(runtimeConfig.get("federationEnabled"));
    const regionCode = String(runtimeConfig.get("federationRegionCode") || "global");
    const continent = String(runtimeConfig.get("federationContinent") || "");
    const directoryUrl = _getDirectoryUrl();

    const allRelays = relayRegistry ? relayRegistry.listRelays() : [];
    const localRelays = allRelays.filter((r) => !r.federated);
    const federatedRelays = allRelays.filter((r) => r.federated && r.relayState === "ACTIVE");
    const contributedTunnels = localRelays.reduce((sum, r) => sum + Number(r.activeTunnels || 0), 0);
    const unlockedRegions = Array.from(new Set(federatedRelays.map((r) => r.regionCode || r.region).filter(Boolean))).sort();

    return {
      ok: true,
      mode: enabled ? "federated" : "standalone",
      federationEnabled: enabled,
      hubId: id.hubId,
      hubPubKeyHex: id.publicKeyHex,
      directoryUrl,
      regionCode,
      continent,
      contributedTunnels,
      localActiveRelays: localRelays.filter((r) => r.relayState === "ACTIVE").length,
      unlockedRegionsCount: unlockedRegions.length,
      unlockedRelaysCount: federatedRelays.length,
      unlockedRegions,
      peers: federatedRelays,
      directoryPeerCount: directoryPeers.size,
      lastSyncedAt,
      lastSyncError
    };
  }

  function maybePrintStartupBanner(logger = console.log) {
    if (String(process.env.FEDERATION_BANNER || "").toLowerCase() === "false") return false;
    if (runtimeConfig.get("federationEnabled")) return false;
    logger("[Federation] Mode: STANDALONE — single-hub regional routing only.");
    logger("[Federation] Contribute your regional relay to unlock reciprocal E2EE relays across remote regions worldwide.");
    logger("[Federation] Opt-in 1-click via Admin Vault -> Relays tab, or run: redrelay federation join");
    return true;
  }

  function shutdown() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  return {
    initIdentity,
    ensureIdentity,
    issueChallenge,
    registerDirectoryPeer,
    heartbeatDirectoryPeer,
    unregisterDirectoryPeer,
    quarantineDirectoryPeer,
    recordDirectoryViolation,
    getDirectoryPeersSnapshot,
    syncPeersFromDirectory,
    joinFederation,
    leaveFederation,
    reportPeerViolation,
    getFederationStatus,
    maybePrintStartupBanner,
    shutdown,
    _directoryPeers: directoryPeers,
    _ingestSignedPeerSnapshot
  };
}

function attachFederationRoutes(app, deps) {
  const { federation, requireAdminVault, getBaseUrl, pushAudit } = deps;

  app.get("/api/federation/status", (_req, res) => {
    res.json(federation.getFederationStatus());
  });

  app.get("/api/federation/peers", (req, res) => {
    try {
      const snap = federation.getDirectoryPeersSnapshot({ requesterHubId: req.query.hubId ? String(req.query.hubId) : "" });
      res.json(snap);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_ERROR", error: err.message });
    }
  });

  app.post("/api/federation/challenge", (_req, res) => {
    res.json(federation.issueChallenge());
  });

  app.post("/api/federation/directory/register", (req, res) => {
    try {
      const peer = federation.registerDirectoryPeer(req.body);
      res.json({ ok: true, peer });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_REGISTER_FAILED", error: err.message });
    }
  });

  app.post("/api/federation/directory/heartbeat", (req, res) => {
    try {
      const peer = federation.heartbeatDirectoryPeer(req.body);
      res.json({ ok: true, peer });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_HEARTBEAT_FAILED", error: err.message });
    }
  });

  app.post("/api/federation/directory/unregister", (req, res) => {
    try {
      res.json(federation.unregisterDirectoryPeer(req.body));
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_UNREGISTER_FAILED", error: err.message });
    }
  });

  app.post("/api/federation/directory/violation", (req, res) => {
    try {
      res.json(federation.recordDirectoryViolation(req.body));
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/federation/join", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const out = await federation.joinFederation({
        directoryUrl: b.directoryUrl,
        regionCode: b.regionCode,
        continent: b.continent,
        country: b.country,
        relayEndpoint: b.relayEndpoint,
        baseUrl: typeof getBaseUrl === "function" ? getBaseUrl(req) : "",
        actor: (req.user && req.user.username) || "admin"
      });
      if (pushAudit) pushAudit({ action: "federation_joined", actor: (req.user && req.user.username) || "admin", message: "Joined Global Federation at " + out.directoryUrl });
      res.json(out);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_JOIN_FAILED", error: err.message });
    }
  });

  app.post("/api/federation/leave", requireAdminVault, async (req, res) => {
    try {
      const b = req.body || {};
      const out = await federation.leaveFederation({
        directoryUrl: b.directoryUrl,
        actor: (req.user && req.user.username) || "admin"
      });
      if (pushAudit) pushAudit({ action: "federation_left", actor: (req.user && req.user.username) || "admin", message: "Left Global Federation" });
      res.json(out);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code || "FEDERATION_LEAVE_FAILED", error: err.message });
    }
  });
}

module.exports = {
  DEFAULT_FEDERATION_DIRECTORY_URL,
  FEDERATION_IDENTITY_SCOPE,
  deriveHubId,
  canonicalJson,
  signEd25519Payload,
  verifyEd25519Payload,
  createFederationManager,
  attachFederationRoutes
};
