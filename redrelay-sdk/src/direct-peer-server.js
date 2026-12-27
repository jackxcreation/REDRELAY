"use strict";

const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const DIRECT_PEER_PATH = "/redrelay-peer";
const DEFAULT_ISSUER = "redrelay-hub";
const DEFAULT_AUDIENCE = "redrelay-peer";
const DEFAULT_CLOCK_SKEW_SEC = 5;
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_CONSUMED_JTIS = 50000;

function normalizePublicKey(keyInput) {
  if (!keyInput) return null;
  try {
    let keyObj = null;
    if (keyInput instanceof crypto.KeyObject) {
      keyObj = keyInput;
    } else if (typeof keyInput === "string") {
      const pem = keyInput.trim().replace(/\\n/g, "\n");
      if (!pem) return null;
      keyObj = crypto.createPublicKey({ key: pem, format: "pem" });
    } else if (typeof keyInput === "object" && keyInput.kty === "OKP" && keyInput.crv === "Ed25519" && keyInput.x) {
      keyObj = crypto.createPublicKey({ key: keyInput, format: "jwk" });
    }
    if (!keyObj || keyObj.type !== "public" || keyObj.asymmetricKeyType !== "ed25519") return null;
    return keyObj;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(segment) {
  if (typeof segment !== "string" || !segment || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function verifyPeerGrantJwt(rawToken, opts) {
  const o = opts || {};
  const token = String(rawToken || "").trim();
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "Malformed JWT" };
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64 || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return { ok: false, error: "Malformed JWT encoding" };
  }

  const header = decodeBase64UrlJson(headerB64);
  if (!header) return { ok: false, error: "Invalid JWT header" };
  // Strictly enforce EdDSA (Ed25519) — reject none, HS256, RS256, etc.
  if (header.alg !== "EdDSA") return { ok: false, error: "Unsupported JWT alg (EdDSA required)" };
  if (header.typ !== undefined && String(header.typ).toUpperCase() !== "JWT") {
    return { ok: false, error: "Invalid JWT typ" };
  }

  const keysByKid = o.keysByKid instanceof Map ? o.keysByKid : new Map();
  let keyObj = null;
  if (header.kid !== undefined && header.kid !== null && String(header.kid) !== "") {
    const kid = String(header.kid);
    if (keysByKid.size > 0) {
      keyObj = keysByKid.get(kid) || null;
      if (!keyObj) return { ok: false, error: "Unknown JWT kid: " + kid };
    } else if (o.defaultPublicKey) {
      keyObj = normalizePublicKey(o.defaultPublicKey);
    }
  } else if (o.defaultPublicKey) {
    keyObj = normalizePublicKey(o.defaultPublicKey);
  } else if (keysByKid.size === 1) {
    keyObj = keysByKid.values().next().value;
  }

  if (!keyObj || keyObj.asymmetricKeyType !== "ed25519") {
    return { ok: false, error: "No Ed25519 verification key available" };
  }

  let sigBuf;
  try {
    sigBuf = Buffer.from(sigB64, "base64url");
  } catch {
    return { ok: false, error: "Invalid JWT signature encoding" };
  }
  if (sigBuf.length !== 64) {
    return { ok: false, error: "Invalid Ed25519 signature length" };
  }

  const signingInput = Buffer.from(headerB64 + "." + payloadB64, "utf8");
  let verified = false;
  try {
    verified = crypto.verify(null, signingInput, keyObj, sigBuf);
  } catch {
    verified = false;
  }
  if (!verified) return { ok: false, error: "Invalid JWT signature" };

  const claims = decodeBase64UrlJson(payloadB64);
  if (!claims) return { ok: false, error: "Invalid JWT payload" };

  const expectedIssuer = o.issuer !== undefined ? String(o.issuer) : DEFAULT_ISSUER;
  const expectedAudience = o.audience !== undefined ? String(o.audience) : DEFAULT_AUDIENCE;
  const clockSkewSec = Math.max(0, Number(o.clockSkewSec !== undefined ? o.clockSkewSec : DEFAULT_CLOCK_SKEW_SEC));
  const nowSec = o.nowSec !== undefined ? Number(o.nowSec) : Math.floor(Date.now() / 1000);

  if (expectedIssuer && claims.iss !== expectedIssuer) {
    return { ok: false, error: "Invalid JWT issuer" };
  }
  if (expectedAudience) {
    const audOk = Array.isArray(claims.aud)
      ? claims.aud.includes(expectedAudience)
      : claims.aud === expectedAudience;
    if (!audOk) return { ok: false, error: "Invalid JWT audience" };
  }
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    return { ok: false, error: "JWT missing numeric exp" };
  }
  if (nowSec >= claims.exp + clockSkewSec) {
    return { ok: false, error: "JWT expired" };
  }
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
      return { ok: false, error: "Invalid JWT nbf" };
    }
    if (nowSec + clockSkewSec < claims.nbf) {
      return { ok: false, error: "JWT not yet valid (nbf)" };
    }
  }
  if (claims.iat !== undefined) {
    if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
      return { ok: false, error: "Invalid JWT iat" };
    }
    if (claims.iat > nowSec + clockSkewSec) {
      return { ok: false, error: "JWT issued in the future" };
    }
  }
  if (typeof claims.jti !== "string" || !claims.jti.trim()) {
    return { ok: false, error: "JWT missing jti" };
  }
  if (typeof claims.peerSessionId !== "string" || !claims.peerSessionId.trim()) {
    return { ok: false, error: "JWT missing peerSessionId" };
  }
  if (!Array.isArray(claims.allowedDbs) || !claims.allowedDbs.length || !claims.allowedDbs.every((d) => Number.isInteger(d) && d >= 0 && d <= 31)) {
    return { ok: false, error: "JWT has invalid allowedDbs" };
  }

  return { ok: true, header, claims };
}

class RedRelayPeerServer {
  constructor(opts) {
    const o = opts || {};
    this.path = DIRECT_PEER_PATH;
    this.issuer = o.issuer !== undefined ? String(o.issuer) : DEFAULT_ISSUER;
    this.audience = o.audience !== undefined ? String(o.audience) : DEFAULT_AUDIENCE;
    this.clockSkewSec = o.clockSkewSec !== undefined ? Math.max(0, Number(o.clockSkewSec)) : DEFAULT_CLOCK_SKEW_SEC;
    this.nowFn = typeof o.nowFn === "function" ? o.nowFn : () => Date.now();
    this.keysByKid = new Map();
    this.defaultPublicKey = null;
    this._pinnedConfig = Boolean(o.publicKey || o.jwks);

    if (o.publicKey) {
      const k = normalizePublicKey(o.publicKey);
      if (!k) throw new Error("RedRelayPeerServer: publicKey must be a valid Ed25519 PEM, JWK, or KeyObject");
      this.defaultPublicKey = k;
      if (o.kid) this.keysByKid.set(String(o.kid), k);
    }
    if (o.jwks) {
      this.setJwks(o.jwks);
    }

    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });
    this.consumedJtis = new Map(); // jti -> expSec
    this.peers = new Map(); // peerSessionId -> { ws, claims, ready, readyMsg, connectedAt }
    this.readyWaiters = new Map(); // peerSessionId -> Set<{ resolve, reject, timer }>
    this._server = null;
    this._upgradeHandler = null;
    this._listeners = new Map();
    this.stats = {
      accepted: 0,
      rejected: 0,
      replaysRejected: 0,
      queryTokenRejected: 0,
      activePeers: 0
    };

    this._cleanupTimer = setInterval(() => this._evictExpiredJtis(), 60000);
    if (typeof this._cleanupTimer.unref === "function") this._cleanupTimer.unref();

    if (o.server) this.attach(o.server);
  }

  setPublicKey(kid, keyInput) {
    const keyObj = normalizePublicKey(keyInput);
    if (!keyObj) throw new Error("RedRelayPeerServer: invalid Ed25519 public key");
    if (kid) this.keysByKid.set(String(kid), keyObj);
    if (!this.defaultPublicKey) this.defaultPublicKey = keyObj;
    return this;
  }

  setJwks(jwks) {
    const list = Array.isArray(jwks) ? jwks : (jwks && Array.isArray(jwks.keys) ? jwks.keys : []);
    for (const jwk of list) {
      if (!jwk || jwk.kty !== "OKP" || jwk.crv !== "Ed25519") continue;
      const keyObj = normalizePublicKey(jwk);
      if (keyObj && jwk.kid) {
        this.keysByKid.set(String(jwk.kid), keyObj);
      }
    }
    return this;
  }

  on(event, fn) {
    if (typeof fn !== "function") return this;
    const k = String(event || "");
    if (!this._listeners.has(k)) this._listeners.set(k, new Set());
    this._listeners.get(k).add(fn);
    return this;
  }

  off(event, fn) {
    const set = this._listeners.get(String(event || ""));
    if (set) set.delete(fn);
    return this;
  }

  _emit(event, ...args) {
    const set = this._listeners.get(String(event || ""));
    if (!set || !set.size) return;
    for (const fn of set) {
      try { fn(...args); } catch {}
    }
  }

  _evictExpiredJtis() {
    const nowSec = Math.floor(this.nowFn() / 1000);
    for (const [jti, expSec] of this.consumedJtis.entries()) {
      if (nowSec >= expSec + this.clockSkewSec) this.consumedJtis.delete(jti);
    }
    while (this.consumedJtis.size > MAX_CONSUMED_JTIS) {
      const oldest = this.consumedJtis.keys().next().value;
      if (oldest === undefined) break;
      this.consumedJtis.delete(oldest);
    }
  }

  _consumeJti(jti, expSec) {
    this._evictExpiredJtis();
    if (this.consumedJtis.has(jti)) return false;
    this.consumedJtis.set(jti, expSec);
    return true;
  }

  _rejectUpgrade(socket, statusLine, reason) {
    this.stats.rejected++;
    this._emit("rejected", { statusLine, reason });
    try {
      socket.write("HTTP/1.1 " + statusLine + "\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n" + (reason || statusLine));
      socket.destroy();
    } catch {}
  }

  attach(httpServer) {
    if (!httpServer || typeof httpServer.on !== "function") {
      throw new Error("RedRelayPeerServer.attach(): valid http.Server required");
    }
    if (this._server === httpServer) return this;
    this.detach();
    this._server = httpServer;

    this._upgradeHandler = (req, socket, head) => {
      let urlObj;
      try { urlObj = new URL(req.url || "/", "http://127.0.0.1"); } catch { return; }
      if (urlObj.pathname !== this.path) return; // Leave non-RedRelay upgrades untouched!

      socket.on("error", () => { try { socket.destroy(); } catch {} });

      // Never accept JWTs in URL query parameters.
      if (urlObj.searchParams.has("token") || urlObj.searchParams.has("jwt") || urlObj.searchParams.has("auth") || urlObj.searchParams.has("bearer")) {
        this.stats.queryTokenRejected++;
        return this._rejectUpgrade(socket, "401 Unauthorized", "JWT in URL query params is forbidden");
      }

      const authHeader = String(req.headers.authorization || "");
      if (!authHeader.startsWith("Bearer ")) {
        return this._rejectUpgrade(socket, "401 Unauthorized", "Missing Authorization Bearer JWT");
      }
      const rawJwt = authHeader.slice(7).trim();
      const nowSec = Math.floor(this.nowFn() / 1000);
      const verified = verifyPeerGrantJwt(rawJwt, {
        keysByKid: this.keysByKid,
        defaultPublicKey: this.defaultPublicKey,
        issuer: this.issuer,
        audience: this.audience,
        clockSkewSec: this.clockSkewSec,
        nowSec
      });
      if (!verified.ok) {
        return this._rejectUpgrade(socket, "401 Unauthorized", verified.error);
      }
      if (!this._consumeJti(verified.claims.jti, verified.claims.exp)) {
        this.stats.replaysRejected++;
        return this._rejectUpgrade(socket, "401 Unauthorized", "JWT replay detected (jti already consumed)");
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
        this._registerPeerSocket(ws, verified.claims);
      });
    };

    httpServer.on("upgrade", this._upgradeHandler);
    return this;
  }

  _registerPeerSocket(ws, claims) {
    const sid = claims.peerSessionId;
    const prev = this.peers.get(sid);
    if (prev && prev.ws && prev.ws !== ws) {
      try { prev.ws.close(1000, "Replaced by newer peer socket"); } catch {}
    }

    const peer = {
      peerSessionId: sid,
      ws,
      claims,
      ready: false,
      readyMsg: null,
      connectedAt: Date.now()
    };
    this.peers.set(sid, peer);
    this.stats.accepted++;
    this.stats.activePeers = this.peers.size;

    const onEarlyMessage = (raw) => {
      if (peer.ready) return;
      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
      if (msg && msg.type === "direct_peer_ready" && msg.peerSessionId === sid) {
        peer.ready = true;
        peer.readyMsg = msg;
        ws.removeListener("message", onEarlyMessage);
        this._resolveReadyWaiters(sid, peer);
        this._emit("peer_ready", peer);
      }
    };
    ws.on("message", onEarlyMessage);

    ws.on("close", () => {
      if (this.peers.get(sid) === peer) {
        this.peers.delete(sid);
        this.stats.activePeers = this.peers.size;
      }
      this._rejectReadyWaiters(sid, new Error("Direct peer socket closed before ready ACK"));
      this._emit("peer_close", peer);
    });

    this._emit("peer_connection", peer);
  }

  _resolveReadyWaiters(sid, peer) {
    const set = this.readyWaiters.get(sid);
    if (!set) return;
    this.readyWaiters.delete(sid);
    for (const w of set) {
      clearTimeout(w.timer);
      w.resolve(peer);
    }
  }

  _rejectReadyWaiters(sid, err) {
    const set = this.readyWaiters.get(sid);
    if (!set) return;
    this.readyWaiters.delete(sid);
    for (const w of set) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  getPeer(peerSessionId) {
    return this.peers.get(String(peerSessionId || "")) || null;
  }

  waitForReady(peerSessionId, timeoutMs) {
    const sid = String(peerSessionId || "");
    const existing = this.peers.get(sid);
    if (existing && existing.ready && existing.ws && existing.ws.readyState === 1) {
      return Promise.resolve(existing);
    }
    const waitMs = Math.max(50, Number(timeoutMs || 3000));
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const set = this.readyWaiters.get(sid);
          if (set) {
            set.delete(entry);
            if (!set.size) this.readyWaiters.delete(sid);
          }
          reject(Object.assign(new Error("Direct peer ready ACK timed out after " + waitMs + "ms"), { code: "DIRECT_HANDSHAKE_TIMEOUT" }));
        }, waitMs)
      };
      if (typeof entry.timer.unref === "function") entry.timer.unref();
      if (!this.readyWaiters.has(sid)) this.readyWaiters.set(sid, new Set());
      this.readyWaiters.get(sid).add(entry);
    });
  }

  detach() {
    if (this._server && this._upgradeHandler) {
      try { this._server.removeListener("upgrade", this._upgradeHandler); } catch {}
    }
    this._server = null;
    this._upgradeHandler = null;
    return this;
  }

  close() {
    this.detach();
    clearInterval(this._cleanupTimer);
    for (const sid of Array.from(this.readyWaiters.keys())) {
      this._rejectReadyWaiters(sid, new Error("RedRelayPeerServer closed"));
    }
    for (const peer of Array.from(this.peers.values())) {
      try { peer.ws.close(1001, "Server closing"); } catch {}
    }
    this.peers.clear();
    this.stats.activePeers = 0;
    try { this.wss.close(); } catch {}
  }
}

module.exports = {
  RedRelayPeerServer,
  verifyPeerGrantJwt,
  normalizePublicKey,
  DIRECT_PEER_PATH,
  DEFAULT_ISSUER,
  DEFAULT_AUDIENCE
};
