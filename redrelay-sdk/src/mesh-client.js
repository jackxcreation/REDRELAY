"use strict";

const crypto = require("crypto");
const WebSocket = require("ws");
const meshCrypto = require("./mesh-crypto");
const { WebRtcTransportAdapter } = require("./webrtc-transport");

/**
 * SDK Zero-Trust Mesh Tunnel Client (4-Tier Automatic Waterfall)
 *   1. TIER1_LAN            — Race advertised LAN/hotspot endpoints (250ms timeout, no deflate, TCP_NODELAY)
 *   2. TIER2_WEBRTC_P2P     — Real WebRTC DataChannel UDP hole punching (1500ms timeout, DTLS fingerprint lock, 14KB chunking)
 *   3. TIER3_REGIONAL_RELAY — Nearest ACTIVE E2EE Regional Relay (respects relayPolicy)
 *   4. TIER4_HUB_WSS        — Guaranteed Main Hub WSS fallback
 */

const TIER1_LAN_TIMEOUT_MS = 250;
const TIER2_WEBRTC_TIMEOUT_MS = 1500;
const TIER3_RTT_RACE_TIMEOUT_MS = 300;
const HAPPY_EYEBALLS_STAGGER_MS = 150;

/**
 * RFC 8305 Happy Eyeballs race: attempts IPv6 first, then staggers IPv4 by
 * `staggerMs` (default 150ms) so IPv4-only carriers never stall waiting for IPv6 timeouts.
 */
function happyEyeballsRace({ ipv6Attempt, ipv4Attempt, staggerMs = HAPPY_EYEBALLS_STAGGER_MS, timeoutMs = 1500 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = 0;
    const errors = [];
    let staggerTimer = null;
    let overallTimer = null;

    const finishOk = (val, family) => {
      if (settled) return;
      settled = true;
      if (staggerTimer) clearTimeout(staggerTimer);
      if (overallTimer) clearTimeout(overallTimer);
      resolve({ result: val, family });
    };
    const finishFail = (err) => {
      errors.push(err);
      remaining--;
      if (!settled && remaining <= 0) {
        settled = true;
        if (staggerTimer) clearTimeout(staggerTimer);
        if (overallTimer) clearTimeout(overallTimer);
        reject(errors[errors.length - 1] || new Error("Happy Eyeballs: all address families failed"));
      }
    };

    const hasV6 = typeof ipv6Attempt === "function";
    const hasV4 = typeof ipv4Attempt === "function";
    if (!hasV6 && !hasV4) return reject(new Error("Happy Eyeballs: no attempts provided"));

    overallTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (staggerTimer) clearTimeout(staggerTimer);
        reject(new Error("Happy Eyeballs timeout after " + timeoutMs + "ms"));
      }
    }, Math.max(50, timeoutMs));
    if (typeof overallTimer.unref === "function") overallTimer.unref();

    const startV4 = () => {
      if (settled || !hasV4) return;
      Promise.resolve().then(() => ipv4Attempt()).then(
        (val) => finishOk(val, "ipv4"),
        (err) => finishFail(err)
      );
    };

    if (hasV6) remaining++;
    if (hasV4) remaining++;

    if (hasV6) {
      Promise.resolve().then(() => ipv6Attempt()).then(
        (val) => finishOk(val, "ipv6"),
        (err) => {
          finishFail(err);
          // Immediate IPv4 fallback on fast IPv6 rejection!
          if (!settled && hasV4 && staggerTimer) {
            clearTimeout(staggerTimer);
            staggerTimer = null;
            startV4();
          }
        }
      );
      if (hasV4) {
        staggerTimer = setTimeout(() => {
          staggerTimer = null;
          startV4();
        }, Math.max(0, staggerMs));
        if (typeof staggerTimer.unref === "function") staggerTimer.unref();
      }
    } else {
      startV4();
    }
  });
}

class MeshClient {
  constructor(opts) {
    const o = opts || {};
    this.baseUrl = String(o.baseUrl || "").replace(/\/+$/, "");
    const rawBootstrap = Array.isArray(o.bootstrapHubUrls) ? o.bootstrapHubUrls : [];
    this.bootstrapHubUrls = Array.from(new Set(
      [this.baseUrl, ...rawBootstrap]
        .map((u) => String(u || "").trim().replace(/\/+$/, ""))
        .filter(Boolean)
    ));
    this._hubUrlIndex = 0;
    this.token = o.token || "";
    this.nodeId = o.nodeId || "";
    this.db = Number.isInteger(Number(o.db)) ? Number(o.db) : 0;
    this.relayPolicy = ["auto", "official_only", "strict_two_hop"].includes(o.relayPolicy) ? o.relayPolicy : "auto";
    this.region = String(o.region || "");
    this.country = String(o.country || "");
    this.state = String(o.state || "");
    this.continent = String(o.continent || "");
    this.lanIp = String(o.lanIp || "");
    this.ipv6 = String(o.ipv6 || "");
    this.hubPublicKey = o.hubPublicKey || null;
    this.werift = o.werift || null;
    this.silent = Boolean(o.silent);
    this.logger = typeof o.logger === "function" ? o.logger : (msg) => { if (!this.silent) console.log(msg); };
    this.fetchImpl = typeof o.fetch === "function" ? o.fetch : globalThis.fetch;
    this.probeRelayFn = typeof o.probeRelayFn === "function" ? o.probeRelayFn : null;
    this.rttRaceTimeoutMs = Math.max(50, Math.min(2000, Number(o.rttRaceTimeoutMs || TIER3_RTT_RACE_TIMEOUT_MS)));
    this.sendSignal = typeof o.sendSignal === "function" ? o.sendSignal : null;
    this.onFallback = typeof o.onFallback === "function" ? o.onFallback : () => {};
    this.onMigrated = typeof o.onMigrated === "function" ? o.onMigrated : () => {};

    this.keyPair = o.keyPair || meshCrypto.generateX25519KeyPair();
    this.ws = null;
    this.webrtc = null;
    this.session = null;
    this.sessionId = null;
    this.routeId = null;
    this.epoch = 1;
    this.activeTier = 4;
    this.activeTransportTier = "TIER4_HUB_WSS";
    this.activeMode = "hub_fallback";
    this.activeRelayId = "hub";
    this.grant = null;
    this.signature = null;
    this.targetNodePubKey = null;
    this.pending = new Map();
    this.migrating = false;
    this.closed = false;
  }

  _logTransport(tierLabel, elapsedMs) {
    this.activeTransportTier = tierLabel;
    try {
      this.logger("[RedRelay] Transport: " + tierLabel + " (" + Math.max(0, Math.round(elapsedMs)) + "ms)");
    } catch {}
  }

  async requestRoutePlan(rttProbes) {
    const urls = this.bootstrapHubUrls.length ? this.bootstrapHubUrls : [this.baseUrl];
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      const idx = (this._hubUrlIndex + i) % urls.length;
      const targetBase = urls[idx];
      try {
        const res = await this.fetchImpl(targetBase + "/api/mesh/route", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + this.token
          },
          body: JSON.stringify({
            nodeId: this.nodeId || undefined,
            db: this.db,
            clientEphemeralPubKey: this.keyPair.publicKeyHex,
            clientRegion: this.region,
            clientCountry: this.country,
            clientState: this.state,
            clientContinent: this.continent || undefined,
            clientLanIp: this.lanIp,
            clientIpv6: this.ipv6,
            rttProbes: rttProbes || [],
            relayPolicy: this.relayPolicy
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          const err = Object.assign(new Error(data.error || ("POST /api/mesh/route failed (HTTP " + res.status + ")")), { statusCode: res.status });
          if (res.status >= 400 && res.status < 500) throw err; // Do not rotate hub on auth/4xx errors
          lastErr = err;
          continue;
        }
        this._hubUrlIndex = idx;
        this.baseUrl = targetBase;
        return data;
      } catch (err) {
        if (err && err.statusCode >= 400 && err.statusCode < 500) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error("All bootstrapHubUrls failed");
  }

  /**
   * 300ms parallel probe race across the top 3 candidate relays.
   * Returns candidates ordered by measured real-world RTT (lowest first).
   */
  async _raceCandidateRelays(candidates, timeoutMs = this.rttRaceTimeoutMs) {
    const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.endpoints && c.endpoints.wss).slice(0, 3);
    if (list.length <= 1) return list;

    const probeOne = (relay) => new Promise((resolve) => {
      const t0 = Date.now();
      let done = false;
      const finish = (rttMs) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ relay, rttMs });
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      if (this.probeRelayFn) {
        Promise.resolve()
          .then(() => this.probeRelayFn(relay, timeoutMs))
          .then((ms) => finish(typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? ms : (Date.now() - t0)))
          .catch(() => finish(null));
        return;
      }

      // Lightweight TCP/WS upgrade RTT probe (closes immediately after open)
      let probeWs;
      try {
        probeWs = new WebSocket(relay.endpoints.wss + (relay.endpoints.wss.includes("?") ? "&" : "?") + "probe=1", {
          perMessageDeflate: false,
          handshakeTimeout: timeoutMs
        });
        probeWs.on("open", () => {
          const rtt = Date.now() - t0;
          try { probeWs.terminate(); } catch {}
          finish(rtt);
        });
        probeWs.on("unexpected-response", () => {
          // HTTP response received (e.g. 400 missing routeId) — still measures real RTT!
          const rtt = Date.now() - t0;
          try { probeWs.terminate(); } catch {}
          finish(rtt);
        });
        probeWs.on("error", () => finish(null));
      } catch {
        finish(null);
      }
    });

    const results = await Promise.all(list.map(probeOne));
    const reachable = results.filter((r) => r.rttMs !== null).sort((a, b) => a.rttMs - b.rttMs);
    if (!reachable.length) return list;
    const unreachable = results.filter((r) => r.rttMs === null).map((r) => r.relay);
    return [...reachable.map((r) => r.relay), ...unreachable];
  }

  async handleWebRtcSignal(msg) {
    if (!this.webrtc || !msg) return;
    if (msg.type === "webrtc_answer") {
      try {
        await this.webrtc.applyAnswer(msg);
      } catch (err) {
        this.webrtc.close("answer_rejected:" + ((err && err.code) || "mitm"));
      }
    } else if (msg.type === "webrtc_ice") {
      await this.webrtc.addIceCandidate(msg.candidate);
    }
  }

  async _raceLanEndpoints(tierCfg, routeId, epoch, grant, signature) {
    const rawList = Array.isArray(tierCfg.lanEndpoints) && tierCfg.lanEndpoints.length
      ? tierCfg.lanEndpoints.map((e) => (typeof e === "string" ? e : e.endpoint)).filter(Boolean)
      : (tierCfg.endpoint ? [tierCfg.endpoint] : []);
    if (!rawList.length) throw new Error("No LAN endpoints advertised");

    const timeoutMs = Math.max(50, Math.min(1000, Number(tierCfg.connectTimeoutMs || TIER1_LAN_TIMEOUT_MS)));
    const attempts = [];
    let won = false;
    const controllers = [];

    const promises = rawList.map((ep) => {
      const state = { ws: null };
      controllers.push(state);
      return this._openEncryptedRelaySocket(ep, routeId, "lan_direct", epoch, grant, signature, timeoutMs, {
        onSocketCreated: (ws) => { state.ws = ws; if (won) { try { ws.terminate(); } catch {} } }
      }).then((res) => {
        if (!won) {
          won = true;
          for (const c of controllers) {
            if (c !== state && c.ws) { try { c.ws.terminate(); } catch {} }
          }
          return { ws: res, endpoint: ep };
        }
        try { res.terminate(); } catch {}
        throw new Error("lost_lan_race");
      });
    });
    attempts.push(...promises);
    return Promise.any(attempts);
  }

  async _openWebRtcDataChannel(tierCfg, routeId, epoch, grant, signature) {
    if (!this.sendSignal) throw new Error("No WebRTC signaling channel configured");
    if (!WebRtcTransportAdapter.isAvailable(this.werift)) throw new Error("werift unavailable");

    const timeoutMs = Math.max(200, Math.min(10000, Number(tierCfg.iceTimeoutMs || TIER2_WEBRTC_TIMEOUT_MS)));
    const sharedSecret = meshCrypto.computeX25519SharedSecret(this.keyPair.privateKey, this.targetNodePubKey);
    const nextSession = new meshCrypto.MeshSession({
      role: "client",
      routeId,
      sessionId: grant.sessionId,
      sharedSecret,
      epoch
    });

    let settled = false;
    let hsResolve = null;
    let hsReject = null;
    let hsTimer = null;

    const adapter = new WebRtcTransportAdapter({
      werift: this.werift,
      stunUrls: tierCfg.stunServers,
      connectTimeoutMs: timeoutMs,
      hubPublicKey: this.hubPublicKey,
      sessionId: grant.sessionId,
      expectedRemoteFingerprint: grant.targetDtlsFingerprint || "",
      onSignal: (sig) => {
        if (this.closed) return;
        try { this.sendSignal({ ...sig, nodeId: this.nodeId || undefined, routeId }); } catch {}
      },
      onFrame: (buf) => {
        let dec;
        try {
          dec = nextSession.decryptJson(buf);
        } catch (err) {
          if (!settled && hsReject) {
            settled = true;
            clearTimeout(hsTimer);
            hsReject(err);
          }
          adapter.close(err.code || "gcm_fail");
          return;
        }
        if (!settled && dec.header.flags === meshCrypto.FLAG_KEY_CONFIRM && dec.payload && dec.payload.type === "mesh_handshake_ack") {
          const okTag = meshCrypto.verifyHandshakeConfirmTag({
            confirmKey: nextSession.confirmKey,
            routeId,
            sessionId: grant.sessionId,
            clientEphemeralPubKey: this.keyPair.publicKeyHex,
            targetNodePubKey: this.targetNodePubKey,
            role: "node"
          }, dec.payload.confirmTag);
          if (!okTag) {
            settled = true;
            clearTimeout(hsTimer);
            adapter.close("confirm_tag_mismatch");
            hsReject(new Error("WebRTC RRM1 handshake confirmation tag mismatch"));
            return;
          }
          settled = true;
          clearTimeout(hsTimer);
          this.webrtc = adapter;
          this.session = nextSession;
          this.routeId = routeId;
          this.epoch = epoch;
          this.activeRelayId = "p2p_webrtc";
          hsResolve(adapter);
          return;
        }
        this._handleDecryptedResponse(dec.payload);
      },
      onClose: () => {
        if (!settled && hsReject) {
          settled = true;
          clearTimeout(hsTimer);
          hsReject(new Error("WebRTC closed before handshake"));
        }
        if (this.webrtc === adapter && !this.migrating) {
          this.webrtc = null;
          this.activeMode = "hub_fallback";
          this.activeTier = 4;
          this.activeTransportTier = "TIER4_HUB_WSS";
          this.onFallback("webrtc_closed");
        }
      }
    });

    this.webrtc = adapter;
    try {
      const offer = await adapter.createOffer();
      this.sendSignal({ ...offer, nodeId: this.nodeId || undefined, routeId, epoch, stunUrls: tierCfg.stunServers });
      await adapter.waitForOpen(timeoutMs);

      const handshakeDone = new Promise((resolve, reject) => {
        hsResolve = resolve;
        hsReject = reject;
        hsTimer = setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error("WebRTC RRM1 handshake timeout"));
          }
        }, Math.min(1000, timeoutMs));
        if (typeof hsTimer.unref === "function") hsTimer.unref();
      });

      const hsSalt = crypto.createHash("sha256").update(routeId + ":handshake", "utf8").digest();
      const hsKey = meshCrypto.hkdfSha256(sharedSecret, hsSalt, Buffer.from("redrelay-mesh-v1:handshake", "utf8"), 32);
      const hsPlain = Buffer.from(JSON.stringify({ type: "mesh_handshake", grant, signature }), "utf8");
      const hsFrame = meshCrypto.encryptFrame({
        key: hsKey,
        routeId,
        direction: meshCrypto.DIR_C2N,
        epoch,
        seqNo: 1n,
        plaintext: hsPlain,
        flags: meshCrypto.FLAG_HANDSHAKE,
        clientEphemeralPubKey: this.keyPair.publicKey
      });
      nextSession.sendSeqNo = 1n;
      adapter.sendFrame(hsFrame);
      return await handshakeDone;
    } catch (err) {
      if (hsTimer) clearTimeout(hsTimer);
      if (this.webrtc === adapter) this.webrtc = null;
      adapter.close("fallback");
      try { nextSession.close(); } catch {}
      throw err;
    }
  }

  async connectWithPlan(plan) {
    const tStart = Date.now();
    const hubPub = this.hubPublicKey || plan.hubPublicKeyPem || plan.hubPublicKeyHex;
    const targetNodePub = plan.targetNodePubKey;
    const verify = meshCrypto.verifyRelaySessionGrant(plan.grant, plan.signature, hubPub, {
      expectedRouteId: plan.routeId,
      expectedClientPubKey: this.keyPair.publicKeyHex,
      expectedNodePubKey: targetNodePub
    });
    if (!verify.ok) {
      throw Object.assign(new Error("Mesh MITM/grant verification failed: " + verify.error), { code: verify.code });
    }

    this.hubPublicKey = hubPub;
    this.sessionId = plan.sessionId;
    this.routeId = plan.routeId;
    this.epoch = plan.epoch || 1;
    this.grant = plan.grant;
    this.signature = plan.signature;
    this.targetNodePubKey = targetNodePub;
    if (plan.nodeId && !this.nodeId) this.nodeId = plan.nodeId;

    const tiers = Array.isArray(plan.tiers) ? plan.tiers : [];
    for (const t of tiers) {
      if (t.mode === "lan_direct") {
        try {
          await this._raceLanEndpoints(t, plan.routeId, plan.epoch || 1, plan.grant, plan.signature);
          this.activeTier = 1;
          this.activeMode = "lan_direct";
          this.activeRelayId = "lan_direct";
          this._logTransport("TIER1_LAN", Date.now() - tStart);
          return { mode: "lan_direct", tier: 1, activeTransportTier: "TIER1_LAN" };
        } catch {}
      }
      if (t.mode === "p2p_ipv6" && t.endpoint) {
        try {
          await this._openEncryptedRelaySocket(t.endpoint, plan.routeId, "p2p_ipv6", plan.epoch || 1, plan.grant, plan.signature, 1500);
          this.activeTier = 2;
          this.activeMode = "p2p_ipv6";
          this.activeRelayId = "p2p_ipv6";
          this._logTransport("TIER2_WEBRTC_P2P", Date.now() - tStart);
          return { mode: "p2p_ipv6", tier: 2, activeTransportTier: "TIER2_WEBRTC_P2P" };
        } catch {}
      }
      if (t.mode === "p2p_webrtc") {
        try {
          await this._openWebRtcDataChannel(t, plan.routeId, plan.epoch || 1, plan.grant, plan.signature);
          this.activeTier = 2;
          this.activeMode = "p2p_webrtc";
          this.activeRelayId = "p2p_webrtc";
          this._logTransport("TIER2_WEBRTC_P2P", Date.now() - tStart);
          return { mode: "p2p_webrtc", tier: 2, activeTransportTier: "TIER2_WEBRTC_P2P" };
        } catch {}
      }
      if (t.mode === "regional_relay") {
        const pool = Array.isArray(t.candidates) && t.candidates.length
          ? t.candidates
          : (t.relay ? [t.relay, ...(Array.isArray(t.backups) ? t.backups : [])] : []);
        const ordered = await this._raceCandidateRelays(pool, this.rttRaceTimeoutMs);
        for (const cand of ordered) {
          if (!cand || !cand.endpoints || !cand.endpoints.wss) continue;
          try {
            await this._openEncryptedRelaySocket(cand.endpoints.wss, plan.routeId, cand.relayId, plan.epoch || 1, plan.grant, plan.signature);
            this.activeTier = 3;
            this.activeMode = "regional_relay";
            this.activeRelayId = cand.relayId;
            this._logTransport("TIER3_REGIONAL_RELAY", Date.now() - tStart);
            return { mode: "regional_relay", tier: 3, relayId: cand.relayId, activeTransportTier: "TIER3_REGIONAL_RELAY" };
          } catch {}
        }
      }
      if (t.mode === "strict_two_hop" && t.entryRelay && t.entryRelay.endpoints && t.entryRelay.endpoints.wss) {
        try {
          await this._openEncryptedRelaySocket(t.entryRelay.endpoints.wss, t.entryRouteId, t.entryRelay.relayId, plan.epoch || 1, plan.grant, plan.signature);
          this.activeTier = 3;
          this.activeMode = "strict_two_hop";
          this.activeRelayId = t.entryRelay.relayId;
          this._logTransport("TIER3_REGIONAL_RELAY", Date.now() - tStart);
          return { mode: "strict_two_hop", tier: 3, entryRelayId: t.entryRelay.relayId, exitRelayId: t.exitRelay && t.exitRelay.relayId, activeTransportTier: "TIER3_REGIONAL_RELAY" };
        } catch {}
      }
      if (t.mode === "hub_fallback") {
        this.activeTier = 4;
        this.activeMode = "hub_fallback";
        this.activeRelayId = "hub";
        this._logTransport("TIER4_HUB_WSS", Date.now() - tStart);
        return { mode: "hub_fallback", tier: 4, activeTransportTier: "TIER4_HUB_WSS" };
      }
    }
    this.activeTier = 4;
    this.activeMode = "hub_fallback";
    this.activeRelayId = "hub";
    this._logTransport("TIER4_HUB_WSS", Date.now() - tStart);
    return { mode: "hub_fallback", tier: 4, activeTransportTier: "TIER4_HUB_WSS" };
  }

  _openEncryptedRelaySocket(endpoint, routeId, relayId, epoch, grant, signature, timeoutMs = 2500, hooks = null) {
    return new Promise((resolve, reject) => {
      const sep = endpoint.includes("?") ? "&" : "?";
      const wsUrl = endpoint + sep + "routeId=" + encodeURIComponent(routeId) + "&side=a";
      const ws = new WebSocket(wsUrl, {
        perMessageDeflate: false,
        handshakeTimeout: Math.max(50, timeoutMs),
        maxPayload: meshCrypto.MAX_WIRE_FRAME_BYTES
      });
      if (hooks && typeof hooks.onSocketCreated === "function") hooks.onSocketCreated(ws);

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.terminate(); } catch {}
          reject(new Error("Mesh handshake timeout on " + relayId));
        }
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const sharedSecret = meshCrypto.computeX25519SharedSecret(this.keyPair.privateKey, this.targetNodePubKey);
      const nextSession = new meshCrypto.MeshSession({
        role: "client",
        routeId,
        sessionId: grant.sessionId,
        sharedSecret,
        epoch
      });

      ws.on("open", () => {
        try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
        const hsSalt = crypto.createHash("sha256").update(routeId + ":handshake", "utf8").digest();
        const hsKey = meshCrypto.hkdfSha256(sharedSecret, hsSalt, Buffer.from("redrelay-mesh-v1:handshake", "utf8"), 32);
        const hsPlain = Buffer.from(JSON.stringify({ type: "mesh_handshake", grant, signature }), "utf8");
        const hsFrame = meshCrypto.encryptFrame({
          key: hsKey,
          routeId,
          direction: meshCrypto.DIR_C2N,
          epoch,
          seqNo: 1n,
          plaintext: hsPlain,
          flags: meshCrypto.FLAG_HANDSHAKE,
          clientEphemeralPubKey: this.keyPair.publicKey
        });
        nextSession.sendSeqNo = 1n;
        ws.send(hsFrame, { binary: true });
      });

      ws.on("message", (raw, isBinary) => {
        if (!isBinary) {
          if (!settled) { settled = true; clearTimeout(timer); reject(new Error("Relay sent non-binary frame")); }
          try { ws.close(4403, "invalid_frame"); } catch {}
          return;
        }
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        let dec;
        try {
          dec = nextSession.decryptJson(buf);
        } catch (err) {
          if (!settled) { settled = true; clearTimeout(timer); reject(err); }
          try { ws.close(4403, err.code || "gcm_fail"); } catch {}
          return;
        }

        if (!settled && dec.header.flags === meshCrypto.FLAG_KEY_CONFIRM && dec.payload && dec.payload.type === "mesh_handshake_ack") {
          const okTag = meshCrypto.verifyHandshakeConfirmTag({
            confirmKey: nextSession.confirmKey,
            routeId,
            sessionId: grant.sessionId,
            clientEphemeralPubKey: this.keyPair.publicKeyHex,
            targetNodePubKey: this.targetNodePubKey,
            role: "node"
          }, dec.payload.confirmTag);
          if (!okTag) {
            settled = true;
            clearTimeout(timer);
            try { ws.close(4403, "confirm_tag_mismatch"); } catch {}
            return reject(new Error("Handshake confirmation tag failed (potential MITM)"));
          }
          settled = true;
          clearTimeout(timer);
          this.ws = ws;
          this.session = nextSession;
          this.routeId = routeId;
          this.epoch = epoch;
          this.activeRelayId = relayId;
          resolve(ws);
          return;
        }

        this._handleDecryptedResponse(dec.payload);
      });

      ws.on("close", () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error("Mesh socket closed before handshake")); }
        if (this.ws === ws && !this.migrating) {
          this.ws = null;
          this.activeMode = "hub_fallback";
          this.activeTier = 4;
          this.activeTransportTier = "TIER4_HUB_WSS";
          this.onFallback("mesh_socket_closed");
        }
      });
      ws.on("error", (err) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
    });
  }

  _handleDecryptedResponse(msg) {
    if (!msg || !msg.id) return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg);
    else entry.reject(Object.assign(new Error(msg.error || "Mesh command error"), { statusCode: msg.code || 500 }));
  }

  _sendRawFrame(frame) {
    if (this.webrtc && this.webrtc.opened && !this.webrtc.closed) {
      this.webrtc.sendFrame(frame);
      return true;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(frame, { binary: true });
      return true;
    }
    throw new Error("No active mesh transport");
  }

  isActive() {
    const webrtcOk = Boolean(this.webrtc && this.webrtc.opened && !this.webrtc.closed);
    const wsOk = Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
    return Boolean((webrtcOk || wsOk) && this.session && !this.session.closed);
  }

  sendCommand(cmd, opts) {
    return this._sendPayload({ cmd, db: (opts && opts.db !== undefined) ? opts.db : this.db }, opts);
  }

  sendPipeline(commands, opts) {
    const o = opts || {};
    return this._sendPayload({ pipeline: commands, atomic: Boolean(o.atomic), db: o.db !== undefined ? o.db : this.db }, opts);
  }

  _sendPayload(payloadObj, opts) {
    const o = opts || {};
    const id = crypto.randomUUID();
    const timeoutMs = Number(o.timeoutMs || 5000);
    const wireObj = { ...payloadObj, id, correlationId: o.correlationId || ("cid_" + id.slice(0, 12)) };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error("Mesh request timed out after " + timeoutMs + "ms"), { statusCode: 504 }));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      const entry = { wireObj, resolve, reject, timer, sent: false };
      this.pending.set(id, entry);

      if (this.isActive() && !this.migrating) {
        try {
          const frame = this.session.encryptJson(wireObj);
          this._sendRawFrame(frame);
          entry.sent = true;
        } catch (err) {
          if (!this.migrating) {
            this.pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        }
      }
    });
  }

  async migrateTo(migrateFrame) {
    const t0 = Date.now();
    this.migrating = true;
    const oldWs = this.ws;
    const oldRtc = this.webrtc;
    const oldSession = this.session;

    if (migrateFrame.tier === 4 || !migrateFrame.relayEndpoint) {
      this.ws = null;
      this.webrtc = null;
      this.session = null;
      this.activeTier = 4;
      this.activeMode = "hub_fallback";
      this.activeTransportTier = "TIER4_HUB_WSS";
      this.activeRelayId = "hub";
      this.migrating = false;
      if (oldSession) { try { oldSession.close(); } catch {} }
      if (oldRtc) { try { oldRtc.close("migrated_to_hub"); } catch {} }
      if (oldWs) { try { oldWs.close(1000, "migrated_to_hub"); } catch {} }
      this.onFallback(migrateFrame.reason || "migrated_to_hub");
      this.onMigrated({ elapsedMs: Date.now() - t0, tier: 4, mode: "hub_fallback", replayCount: this.pending.size });
      return { tier: 4, mode: "hub_fallback", elapsedMs: Date.now() - t0 };
    }

    const grant = migrateFrame.grant;
    const sig = migrateFrame.signature;
    const newRouteId = migrateFrame.newRouteId || migrateFrame.routeId;
    const newRelayId = migrateFrame.relayId;
    const newEndpoint = migrateFrame.relayEndpoint;
    const newEpoch = Number(migrateFrame.epoch || (this.epoch + 1));

    const verify = meshCrypto.verifyRelaySessionGrant(grant, sig, this.hubPublicKey, {
      expectedRouteId: newRouteId,
      expectedClientPubKey: this.keyPair.publicKeyHex,
      expectedNodePubKey: this.targetNodePubKey
    });
    if (!verify.ok) {
      this.migrating = false;
      throw new Error("Migration grant rejected: " + verify.error);
    }

    try {
      await this._openEncryptedRelaySocket(newEndpoint, newRouteId, newRelayId, newEpoch, grant, sig, Math.min(450, migrateFrame.deadlineMs || 450));
      this.webrtc = null;
      this.activeTier = 3;
      this.activeMode = migrateFrame.mode || "regional_relay";
      this.activeTransportTier = "TIER3_REGIONAL_RELAY";
      this.activeRelayId = newRelayId;
      this.migrating = false;

      let replayed = 0;
      for (const entry of this.pending.values()) {
        if (this.isActive()) {
          try {
            const frame = this.session.encryptJson(entry.wireObj);
            this._sendRawFrame(frame);
            entry.sent = true;
            replayed++;
          } catch {}
        }
      }

      if (oldSession) { try { oldSession.close(); } catch {} }
      if (oldRtc) { try { oldRtc.close("migrated"); } catch {} }
      if (oldWs && oldWs !== this.ws) { try { oldWs.close(1000, "migrated"); } catch {} }
      const elapsedMs = Date.now() - t0;
      this.onMigrated({ elapsedMs, tier: 3, relayId: newRelayId, replayed });
      return { tier: 3, relayId: newRelayId, elapsedMs, replayed };
    } catch (err) {
      this.migrating = false;
      this.activeTier = 4;
      this.activeMode = "hub_fallback";
      this.activeTransportTier = "TIER4_HUB_WSS";
      this.onFallback("migration_failed:" + err.message);
      return { tier: 4, mode: "hub_fallback", error: err.message };
    }
  }

  close() {
    this.closed = true;
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MeshClient closed"));
    }
    this.pending.clear();
    if (this.session) { try { this.session.close(); } catch {} this.session = null; }
    if (this.webrtc) { try { this.webrtc.close("client_closed"); } catch {} this.webrtc = null; }
    if (this.ws) { try { this.ws.close(1000, "client_closed"); } catch {} this.ws = null; }
  }
}

module.exports = { MeshClient, happyEyeballsRace, TIER1_LAN_TIMEOUT_MS, TIER2_WEBRTC_TIMEOUT_MS, TIER3_RTT_RACE_TIMEOUT_MS, HAPPY_EYEBALLS_STAGGER_MS };
