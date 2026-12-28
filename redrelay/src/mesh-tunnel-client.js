"use strict";

const http = require("http");
const WebSocket = require("ws");
const { WebSocketServer } = require("ws");
const meshCrypto = require("./mesh-crypto");
const { WebRtcTransportAdapter } = require("./webrtc-transport");
const { validatePeerCommand, validatePeerPipeline, createPeerRateLimiter, writeAudit } = require("./security");

/**
 * Target Edge Node Zero-Trust Mesh Tunnel Client
 * - Holds node's X25519 keypair (advertises public key in agent_hello)
 * - Dials Regional Relay blind pipe (perMessageDeflate: false, TCP_NODELAY: true)
 * - Performs X25519 ECDH + Hub Ed25519 RelaySessionGrant anti-MITM verification
 * - Encrypts/decrypts EVERY command, pipeline() batch, and response with AES-256-GCM
 * - Strictly enforces seqNo > lastAcceptedSeqNo (anti-replay & anti-reorder)
 * - On ANY GCM auth failure, forged frame, MITM attempt, or replay:
 *   immediately drops tunnel & emits signed relay_integrity_violation report!
 * - Supports seamless <500ms migration on Hub migrate_relay control frame
 */

class MeshTunnelClient {
  constructor(cfg, redisMgr, opts) {
    const o = opts || {};
    this.cfg = cfg || {};
    this.redisMgr = redisMgr;
    this.hubPublicKey = o.hubPublicKey || null;
    this.signingSecret = o.signingSecret || this.cfg.nodeSecret || "";
    this.onControlEvent = typeof o.onControlEvent === "function" ? o.onControlEvent : () => {};
    this.keyPair = o.keyPair || meshCrypto.generateX25519KeyPair();
    this.usedJtis = new Set();
    this.tunnels = new Map(); // logicalRouteId -> tunnelEntry
    this.sessionToRoute = new Map(); // sessionId -> logicalRouteId
    this.webrtcPeers = new Map(); // sessionId -> WebRtcTransportAdapter
    this.lanServer = null;
    this.lanWss = null;
    this.lanPort = null;
  }

  startLanServer(opts) {
    if (this.lanServer) return Promise.resolve({ port: this.lanPort });
    const o = opts || {};
    const host = o.host || "0.0.0.0";
    const port = Number(o.port !== undefined ? o.port : 6390);
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        res.writeHead(req.url === "/health" ? 200 : 404);
        res.end();
      });
      server.on("connection", (sock) => { try { sock.setNoDelay(true); } catch {} });
      const wss = new WebSocketServer({ noServer: true, maxPayload: meshCrypto.MAX_WIRE_FRAME_BYTES, perMessageDeflate: false });
      server.on("upgrade", (req, socket, head) => {
        socket.on("error", () => {});
        let u; try { u = new URL(req.url || "/", "http://127.0.0.1"); } catch { socket.destroy(); return; }
        if (u.pathname !== "/mesh") { socket.destroy(); return; }
        const routeId = String(u.searchParams.get("routeId") || "").trim().toLowerCase();
        if (!/^[0-9a-f]{32}$/.test(routeId)) { socket.destroy(); return; }
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on("error", () => {});
          try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
          const entry = {
            ws,
            dialRouteId: routeId,
            logicalRouteId: routeId,
            relayId: "lan_direct",
            relayEndpoint: "lan",
            epoch: 1,
            sessionId: "",
            grant: null,
            session: null,
            limiter: null,
            closed: false,
            sendRaw: (buf) => { if (ws.readyState === WebSocket.OPEN) ws.send(buf, { binary: true }); }
          };
          this.tunnels.set(routeId, entry);
          ws.on("message", (raw, isBinary) => {
            if (entry.closed) return;
            if (!isBinary) { this._dropTunnel(routeId, "forged_frame"); return; }
            this._handleBinaryFrame(entry, Buffer.isBuffer(raw) ? raw : Buffer.from(raw)).catch(() => {});
          });
          ws.on("close", () => {
            if (this.tunnels.get(routeId) === entry) {
              entry.closed = true;
              this.tunnels.delete(routeId);
              if (entry.session) { try { entry.session.close(); } catch {} }
            }
          });
        });
      });
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        const addr = server.address();
        this.lanServer = server;
        this.lanWss = wss;
        this.lanPort = addr && typeof addr === "object" ? addr.port : port;
        resolve({ port: this.lanPort, host });
      });
    });
  }

  async stopLanServer() {
    if (this.lanWss) { try { this.lanWss.close(); } catch {} this.lanWss = null; }
    if (this.lanServer) {
      await new Promise((r) => { try { this.lanServer.close(() => r()); } catch { r(); } });
      this.lanServer = null;
      this.lanPort = null;
    }
  }

  async handleWebRtcSignal(msg, opts) {
    if (!msg || !msg.sessionId) return null;
    const sid = String(msg.sessionId);
    const o = opts || {};
    if (msg.type === "webrtc_offer") {
      if (this.webrtcPeers.has(sid)) {
        try { this.webrtcPeers.get(sid).close("replaced"); } catch {}
        this.webrtcPeers.delete(sid);
      }
      const routeId = String(msg.routeId || "").trim().toLowerCase();
      let entry = null;
      const adapter = new WebRtcTransportAdapter({
        werift: o.werift,
        stunUrls: o.stunUrls || msg.stunUrls,
        hubPublicKey: this.hubPublicKey || msg.hubPublicKeyHex,
        sessionId: sid,
        expectedRemoteFingerprint: msg.dtlsFingerprint || "",
        onSignal: (sig) => {
          try { this.onControlEvent({ ...sig, nodeId: String(this.cfg.nodeId || "") }); } catch {}
        },
        onFrame: (buf) => {
          if (!entry || entry.closed) return;
          this._handleBinaryFrame(entry, buf).catch(() => {});
        },
        onClose: () => {
          this.webrtcPeers.delete(sid);
          if (entry) this._dropTunnel(entry.logicalRouteId, "webrtc_closed");
        }
      });
      entry = {
        ws: null,
        dialRouteId: routeId,
        logicalRouteId: routeId,
        relayId: "p2p_webrtc",
        relayEndpoint: "webrtc",
        epoch: Math.max(1, Number(msg.epoch || 1)),
        sessionId: sid,
        grant: null,
        session: null,
        limiter: null,
        closed: false,
        sendRaw: (buf) => adapter.sendFrame(buf),
        closeTransport: (reason) => adapter.close(reason)
      };
      this.webrtcPeers.set(sid, adapter);
      if (routeId) this.tunnels.set(routeId, entry);
      this.sessionToRoute.set(sid, routeId);
      const answer = await adapter.acceptOffer(msg);
      return { adapter, answer };
    }
    if (msg.type === "webrtc_ice") {
      const adapter = this.webrtcPeers.get(sid);
      if (adapter) await adapter.addIceCandidate(msg.candidate);
      return adapter || null;
    }
    return null;
  }

  getPublicKeyHex() {
    return this.keyPair.publicKeyHex;
  }

  setHubPublicKey(pubKey) {
    this.hubPublicKey = pubKey;
  }

  _reportViolation(entry, reason, detail, seqNo) {
    const baseReport = {
      type: "relay_integrity_violation",
      relayId: entry.relayId,
      routeId: entry.logicalRouteId,
      sessionId: entry.sessionId || "",
      nodeId: String(this.cfg.nodeId || ""),
      reason: String(reason || "GCM_AUTH_FAIL"),
      detail: String(detail || "").slice(0, 200),
      seqNo: seqNo !== undefined && seqNo !== null ? String(seqNo) : "",
      ts: Date.now()
    };
    const signed = this.signingSecret
      ? meshCrypto.signIntegrityViolation(baseReport, this.signingSecret)
      : baseReport;
    try { this.onControlEvent(signed); } catch {}
    return signed;
  }

  _dropTunnel(logicalRouteId, reason) {
    const entry = this.tunnels.get(logicalRouteId);
    if (!entry) return;
    entry.closed = true;
    this.tunnels.delete(logicalRouteId);
    if (entry.sessionId && this.sessionToRoute.get(entry.sessionId) === logicalRouteId) {
      this.sessionToRoute.delete(entry.sessionId);
    }
    if (entry.session) {
      try { entry.session.close(); } catch {}
    }
    if (entry.closeTransport) {
      try { entry.closeTransport(reason); } catch {}
    }
    if (entry.ws) {
      try { entry.ws.close(4403, String(reason || "tunnel_dropped").slice(0, 100)); } catch {}
    }
  }

  revokeRoute(routeIdOrSessionId, reason) {
    const byRoute = this.tunnels.get(routeIdOrSessionId);
    if (byRoute) {
      this._dropTunnel(byRoute.logicalRouteId, reason);
      return true;
    }
    const rid = this.sessionToRoute.get(routeIdOrSessionId);
    if (rid) {
      this._dropTunnel(rid, reason);
      return true;
    }
    return false;
  }

  revokeAll(reason) {
    for (const rid of Array.from(this.tunnels.keys())) {
      this._dropTunnel(rid, reason || "shutdown");
    }
    for (const [sid, adapter] of Array.from(this.webrtcPeers.entries())) {
      try { adapter.close(reason || "shutdown"); } catch {}
      this.webrtcPeers.delete(sid);
    }
  }

  connectRoute(frame) {
    const dialRouteId = String(frame.routeId || "").trim().toLowerCase();
    const logicalRouteId = String(frame.logicalRouteId || frame.newRouteId || dialRouteId).trim().toLowerCase();
    const relayId = String(frame.relayId || "hub");
    const relayEndpoint = String(frame.relayEndpoint || "").trim();
    const epoch = Math.max(1, Number(frame.epoch || 1));
    const hopToken = frame.hopToken || "";

    if (!relayEndpoint || !dialRouteId) return null;

    // Tear down any previous route for same logicalRouteId
    if (this.tunnels.has(logicalRouteId)) {
      this._dropTunnel(logicalRouteId, "replaced");
    }

    const sep = relayEndpoint.includes("?") ? "&" : "?";
    const wsUrl = relayEndpoint + sep + "routeId=" + encodeURIComponent(dialRouteId) +
      "&side=b" + (hopToken ? ("&hopToken=" + encodeURIComponent(hopToken)) : "");

    const ws = new WebSocket(wsUrl, {
      perMessageDeflate: false,
      handshakeTimeout: 5000,
      maxPayload: meshCrypto.MAX_WIRE_FRAME_BYTES
    });

    const entry = {
      ws,
      dialRouteId,
      logicalRouteId,
      relayId,
      relayEndpoint,
      epoch,
      sessionId: frame.sessionId || "",
      grant: null,
      session: null,
      limiter: null,
      closed: false
    };
    this.tunnels.set(logicalRouteId, entry);
    if (entry.sessionId) this.sessionToRoute.set(entry.sessionId, logicalRouteId);

    ws.on("open", () => {
      try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
    });

    ws.on("message", (raw, isBinary) => {
      if (entry.closed) return;
      if (!isBinary) {
        this._reportViolation(entry, "FORGED_NON_BINARY_FRAME", "Relay sent non-binary text frame");
        this._dropTunnel(logicalRouteId, "forged_frame");
        return;
      }
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      this._handleBinaryFrame(entry, buf).catch(() => {});
    });

    ws.on("close", () => {
      if (this.tunnels.get(logicalRouteId) === entry) {
        entry.closed = true;
        this.tunnels.delete(logicalRouteId);
        if (entry.session) { try { entry.session.close(); } catch {} }
      }
    });
    ws.on("error", () => {});
    return entry;
  }

  migrateRoute(frame) {
    const oldRouteId = String(frame.oldRouteId || "").trim().toLowerCase();
    const newEntry = this.connectRoute({
      ...frame,
      routeId: frame.exitRouteId || frame.newRouteId || frame.routeId,
      logicalRouteId: frame.newRouteId || frame.logicalRouteId || frame.routeId
    });
    if (oldRouteId && oldRouteId !== (newEntry && newEntry.logicalRouteId)) {
      this._dropTunnel(oldRouteId, "migrated");
    }
    return newEntry;
  }

  async _handleBinaryFrame(entry, frameBuf) {
    let hdr;
    try {
      hdr = meshCrypto.parseFrameHeader(frameBuf);
    } catch (err) {
      this._reportViolation(entry, "FORGED_FRAME", err.message);
      this._dropTunnel(entry.logicalRouteId, "forged_frame");
      return;
    }

    // 1. Handshake (first frame on tunnel)
    if (!entry.session) {
      if (hdr.flags !== meshCrypto.FLAG_HANDSHAKE || !hdr.clientEphemeralPubKey) {
        this._reportViolation(entry, "FORGED_FRAME", "Expected encrypted FLAG_HANDSHAKE frame first", hdr.seqNo);
        this._dropTunnel(entry.logicalRouteId, "bad_handshake");
        return;
      }
      if (!this.hubPublicKey) {
        this._dropTunnel(entry.logicalRouteId, "no_hub_pubkey");
        return;
      }

      let sharedSecret;
      try {
        sharedSecret = meshCrypto.computeX25519SharedSecret(this.keyPair.privateKey, hdr.clientEphemeralPubKey);
      } catch (err) {
        this._reportViolation(entry, "MITM_INVALID_PUBKEY", err.message, hdr.seqNo);
        this._dropTunnel(entry.logicalRouteId, "invalid_pubkey");
        return;
      }

      // Decrypt handshake using provisional session derived with routeId + sessionId?
      // Peek sessionId only inside authenticated ciphertext after trying grant's sessionId:
      // Actually use routeId-scoped handshake key derived with sessionId="handshake" or carry sessionId inside outer?
      // We derive session keys using (sharedSecret, routeId, sessionId). So Client sends sessionId in header? NO — metadata blindness!
      // Instead we use sessionId = routeId during the handshake frame ONLY, OR derive keys using routeId + "handshake" -> then switch to (routeId, sessionId) — wait!
      // Let's keep it exact and simple: Client derives MeshSession with sessionId = grant.sessionId; Wait, how does Node know grant.sessionId before decrypting?
      // So the Node decrypts the FLAG_HANDSHAKE frame using the exact same helper: handshakeKey = HKDF(sharedSecret, SHA256(routeId + ":handshake"), "redrelay-mesh-v1:handshake").
      // Then once decrypted, Node parses { grant, signature }, verifies Ed25519 over grant, and switches to MeshSession(routeId, grant.sessionId, sharedSecret)!
      const hsSalt = require("crypto").createHash("sha256").update(entry.logicalRouteId + ":handshake", "utf8").digest();
      const hsKey = meshCrypto.hkdfSha256(sharedSecret, hsSalt, Buffer.from("redrelay-mesh-v1:handshake", "utf8"), 32);

      let hsDec;
      try {
        hsDec = meshCrypto.decryptFrame({
          key: hsKey,
          frame: frameBuf,
          expectedRouteId: entry.logicalRouteId,
          expectedDirection: meshCrypto.DIR_C2N,
          expectedEpoch: entry.epoch,
          lastAcceptedSeqNo: 0n
        });
      } catch (err) {
        this._reportViolation(entry, err.code || "GCM_AUTH_FAIL", err.message, hdr.seqNo);
        this._dropTunnel(entry.logicalRouteId, "handshake_gcm_fail");
        return;
      }

      let hsMsg;
      try { hsMsg = JSON.parse(hsDec.plaintext.toString("utf8")); }
      catch {
        this._reportViolation(entry, "FORGED_FRAME", "Invalid JSON inside handshake", hdr.seqNo);
        this._dropTunnel(entry.logicalRouteId, "bad_handshake_json");
        return;
      }

      const grantCheck = meshCrypto.verifyRelaySessionGrant(hsMsg.grant, hsMsg.signature, this.hubPublicKey, {
        expectedRouteId: entry.logicalRouteId,
        expectedClientPubKey: hdr.clientEphemeralPubKey,
        expectedNodePubKey: this.keyPair.publicKeyHex,
        usedJtis: this.usedJtis
      });
      if (!grantCheck.ok) {
        this._reportViolation(entry, grantCheck.code || "MITM_BAD_SIGNATURE", grantCheck.error, hdr.seqNo);
        this._dropTunnel(entry.logicalRouteId, "grant_rejected");
        return;
      }

      const grant = grantCheck.grant;
      entry.sessionId = grant.sessionId;
      entry.grant = grant;
      entry.limiter = createPeerRateLimiter(grant.rateLimitPerMin || 3000);
      entry.session = new meshCrypto.MeshSession({
        role: "node",
        routeId: entry.logicalRouteId,
        sessionId: grant.sessionId,
        sharedSecret,
        epoch: entry.epoch
      });
      // Advance monotonic watermark past handshake seqNo=1
      entry.session.lastAcceptedSeqNo = hsDec.header.seqNo;
      this.sessionToRoute.set(grant.sessionId, entry.logicalRouteId);

      const confirmTag = meshCrypto.computeHandshakeConfirmTag({
        confirmKey: entry.session.confirmKey,
        routeId: entry.logicalRouteId,
        sessionId: grant.sessionId,
        clientEphemeralPubKey: grant.clientEphemeralPubKey,
        targetNodePubKey: this.keyPair.publicKeyHex,
        role: "node"
      });

      const ackFrame = entry.session.encryptJson({
        type: "mesh_handshake_ack",
        ok: true,
        confirmTag,
        epoch: entry.epoch
      }, { flags: meshCrypto.FLAG_KEY_CONFIRM });
      if (entry.sendRaw) entry.sendRaw(ackFrame);
      else if (entry.ws && entry.ws.readyState === WebSocket.OPEN) entry.ws.send(ackFrame, { binary: true });
      writeAudit("[MESH_OK] Tunnel verified route=" + entry.logicalRouteId.slice(0, 8) + " relay=" + entry.relayId);
      return;
    }

    // 2. Encrypted Data Frames (strict GCM + AAD + monotonic seqNo)
    let dec;
    try {
      dec = entry.session.decryptJson(frameBuf);
    } catch (err) {
      const code = err.code || "GCM_AUTH_FAIL";
      this._reportViolation(entry, code, err.message, hdr.seqNo);
      this._dropTunnel(entry.logicalRouteId, code);
      return;
    }

    const msg = dec.payload;
    if (!msg || typeof msg !== "object") return;

    const grant = entry.grant;
    const allowedDbs = Array.isArray(grant.allowedDbs) ? grant.allowedDbs : [grant.db];
    const reqDb = msg.db !== undefined ? Number(msg.db) : grant.db;
    const ctx = {
      allowedDbs,
      role: grant.permissions === "readonly" ? "readonly" : "readwrite",
      keyPrefix: grant.keyPrefix || "",
      limiter: entry.limiter
    };

    const sendEncryptedResp = (respObj) => {
      if (entry.closed) return;
      try {
        const outFrame = entry.session.encryptJson({ ...respObj, transport: entry.relayId === "lan_direct" ? "lan_direct" : (entry.relayId === "p2p_webrtc" ? "webrtc" : "mesh") });
        if (entry.sendRaw) entry.sendRaw(outFrame);
        else if (entry.ws && entry.ws.readyState === WebSocket.OPEN) entry.ws.send(outFrame, { binary: true });
      } catch {}
    };

    if (msg.type === "ping") {
      sendEncryptedResp({ id: msg.id, ok: true, type: "pong", ts: Date.now() });
      return;
    }

    if (Array.isArray(msg.pipeline)) {
      const chk = validatePeerPipeline(ctx, reqDb, msg.pipeline, 500);
      if (!chk.ok) {
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: false, code: chk.code || 403, error: chk.error });
        return;
      }
      try {
        const out = await this.redisMgr.execPipeline(reqDb, msg.pipeline, ctx.role, "MESH:" + entry.relayId, false, Boolean(msg.atomic));
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: true, db: reqDb, ...out });
      } catch (err) {
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: false, code: err.statusCode || 500, error: err.message });
      }
      return;
    }

    if (Array.isArray(msg.cmd)) {
      const chk = validatePeerCommand(ctx, reqDb, msg.cmd);
      if (!chk.ok) {
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: false, code: chk.code || 403, error: chk.error });
        return;
      }
      try {
        const out = await this.redisMgr.execCommand(reqDb, msg.cmd, ctx.role, "MESH:" + entry.relayId, false);
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: true, db: reqDb, ...out });
      } catch (err) {
        sendEncryptedResp({ id: msg.id, correlationId: msg.correlationId, ok: false, code: err.statusCode || 500, error: err.message });
      }
    }
  }
}

module.exports = { MeshTunnelClient };
