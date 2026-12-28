"use strict";

const crypto = require("crypto");
const meshCrypto = require("./mesh-crypto");

/**
 * RedRelay WebRTC DataChannel Transport (werift, pure JS/TS — zero node-gyp)
 * - Reliable ordered binary RTCDataChannel ("rrm1")
 * - Anti-MITM DTLS SHA-256 fingerprint verification against Hub-signed envelope/grant
 * - 14 KB SCTP chunking & safe reassembly (supports huge pipeline() batches)
 * - Strict 1500ms ICE/DTLS connect timeout with guaranteed teardown (zero timer/socket leaks)
 */

const DATA_CHANNEL_LABEL = "rrm1";
const CHUNK_MARKER_SINGLE = 0x00;
const CHUNK_MARKER_MULTI = 0x01;
const CHUNK_HEADER_BYTES = 9; // 1 marker + 4 msgId + 2 chunkIdx + 2 totalChunks
const MAX_SCTP_MESSAGE_BYTES = 14 * 1024; // 14336 bytes
const MAX_CHUNK_PAYLOAD_BYTES = MAX_SCTP_MESSAGE_BYTES - CHUNK_HEADER_BYTES;
const MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_ASSEMBLIES = 64;
const ASSEMBLY_TTL_MS = 5000;
const DEFAULT_CONNECT_TIMEOUT_MS = 1500;
const DEFAULT_STUN_URLS = Object.freeze([
  "stun:stun.cloudflare.com:3478",
  "stun:stun.l.google.com:19302"
]);

function loadWerift(customLib) {
  if (customLib) return customLib;
  try {
    return require("werift");
  } catch {
    return null;
  }
}

let _nextMsgId = crypto.randomBytes(4).readUInt32BE(0);

function encodeChunkedFrames(rawFrame, msgIdOverride) {
  const buf = Buffer.isBuffer(rawFrame) ? rawFrame : Buffer.from(rawFrame);
  if (buf.length + 1 <= MAX_SCTP_MESSAGE_BYTES) {
    const out = Buffer.allocUnsafe(1 + buf.length);
    out[0] = CHUNK_MARKER_SINGLE;
    buf.copy(out, 1);
    return [out];
  }
  const totalChunks = Math.ceil(buf.length / MAX_CHUNK_PAYLOAD_BYTES);
  if (totalChunks > 65535) {
    throw new Error("Frame too large for WebRTC chunking (" + buf.length + " bytes)");
  }
  const msgId = msgIdOverride !== undefined ? (msgIdOverride >>> 0) : ((_nextMsgId = (_nextMsgId + 1) >>> 0));
  const chunks = [];
  for (let i = 0; i < totalChunks; i++) {
    const start = i * MAX_CHUNK_PAYLOAD_BYTES;
    const end = Math.min(buf.length, start + MAX_CHUNK_PAYLOAD_BYTES);
    const pkt = Buffer.allocUnsafe(CHUNK_HEADER_BYTES + (end - start));
    pkt[0] = CHUNK_MARKER_MULTI;
    pkt.writeUInt32BE(msgId, 1);
    pkt.writeUInt16BE(i, 5);
    pkt.writeUInt16BE(totalChunks, 7);
    buf.copy(pkt, CHUNK_HEADER_BYTES, start, end);
    chunks.push(pkt);
  }
  return chunks;
}

class ChunkReassembler {
  constructor() {
    this.pending = new Map(); // msgId -> { total, received, size, parts, createdAt }
  }

  _prune(nowMs) {
    for (const [id, entry] of Array.from(this.pending.entries())) {
      if (nowMs - entry.createdAt > ASSEMBLY_TTL_MS) {
        this.pending.delete(id);
      }
    }
    while (this.pending.size >= MAX_PENDING_ASSEMBLIES) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }

  push(rawPacket, nowMs = Date.now()) {
    const buf = Buffer.isBuffer(rawPacket)
      ? rawPacket
      : (rawPacket instanceof ArrayBuffer ? Buffer.from(rawPacket) : Buffer.from(rawPacket));
    if (!buf.length) return null;
    const marker = buf[0];
    if (marker === CHUNK_MARKER_SINGLE) {
      return Buffer.from(buf.subarray(1));
    }
    if (marker !== CHUNK_MARKER_MULTI || buf.length < CHUNK_HEADER_BYTES) {
      throw new Error("Invalid WebRTC chunk header");
    }
    const msgId = buf.readUInt32BE(1);
    const chunkIdx = buf.readUInt16BE(5);
    const totalChunks = buf.readUInt16BE(7);
    if (totalChunks < 2 || chunkIdx >= totalChunks) {
      throw new Error("Malformed WebRTC chunk indices");
    }
    const payload = buf.subarray(CHUNK_HEADER_BYTES);
    let entry = this.pending.get(msgId);
    if (!entry) {
      this._prune(nowMs);
      entry = { total: totalChunks, received: 0, size: 0, parts: new Array(totalChunks), createdAt: nowMs };
      this.pending.set(msgId, entry);
    } else if (entry.total !== totalChunks) {
      this.pending.delete(msgId);
      throw new Error("Inconsistent totalChunks for msgId=" + msgId);
    }
    if (!entry.parts[chunkIdx]) {
      entry.size += payload.length;
      if (entry.size > MAX_REASSEMBLED_BYTES) {
        this.pending.delete(msgId);
        throw new Error("Reassembled WebRTC frame exceeds max size");
      }
      entry.parts[chunkIdx] = Buffer.from(payload);
      entry.received++;
    }
    if (entry.received === entry.total) {
      this.pending.delete(msgId);
      return Buffer.concat(entry.parts);
    }
    return null;
  }

  clear() {
    this.pending.clear();
  }
}

function buildIceServers(stunUrls) {
  const list = Array.isArray(stunUrls) && stunUrls.length ? stunUrls : DEFAULT_STUN_URLS;
  return list.map((u) => (typeof u === "string" ? { urls: u } : u));
}

function normalizeCandidateForWerift(cand) {
  if (!cand) return null;
  if (typeof cand === "string") return { candidate: cand, sdpMid: "0", sdpMLineIndex: 0 };
  if (typeof cand === "object" && cand.candidate) {
    return {
      candidate: cand.candidate,
      sdpMid: cand.sdpMid !== undefined ? cand.sdpMid : "0",
      sdpMLineIndex: cand.sdpMLineIndex !== undefined ? cand.sdpMLineIndex : 0
    };
  }
  return null;
}

class WebRtcTransportAdapter {
  constructor(opts) {
    const o = opts || {};
    this.werift = loadWerift(o.werift);
    this.stunUrls = o.stunUrls || DEFAULT_STUN_URLS;
    this.connectTimeoutMs = Math.max(200, Math.min(10000, Number(o.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS)));
    this.hubPublicKey = o.hubPublicKey || null;
    this.expectedSessionId = o.sessionId || "";
    this.expectedRemoteFingerprint = meshCrypto.normalizeDtlsFingerprint(o.expectedRemoteFingerprint || "");
    this.onSignal = typeof o.onSignal === "function" ? o.onSignal : () => {};
    this.onFrame = typeof o.onFrame === "function" ? o.onFrame : () => {};
    this.onClose = typeof o.onClose === "function" ? o.onClose : () => {};

    this.pc = null;
    this.dc = null;
    this.reassembler = new ChunkReassembler();
    this.localDtlsFingerprint = "";
    this.remoteDtlsFingerprint = "";
    this.closed = false;
    this.opened = false;
    this._connectTimer = null;
    this._openResolve = null;
    this._openReject = null;
  }

  static isAvailable(customLib) {
    return Boolean(loadWerift(customLib));
  }

  _ensurePc() {
    if (!this.werift) {
      throw Object.assign(new Error("werift is not installed"), { code: "WEBRTC_UNAVAILABLE" });
    }
    if (this.pc) return this.pc;
    const pc = new this.werift.RTCPeerConnection({
      iceServers: buildIceServers(this.stunUrls)
    });
    this.pc = pc;

    if (pc.onIceCandidate && typeof pc.onIceCandidate.subscribe === "function") {
      pc.onIceCandidate.subscribe((cand) => {
        if (this.closed || !cand) return;
        const payload = {
          candidate: cand.candidate || String(cand),
          sdpMid: cand.sdpMid !== undefined ? cand.sdpMid : "0",
          sdpMLineIndex: cand.sdpMLineIndex !== undefined ? cand.sdpMLineIndex : 0
        };
        this.onSignal({ type: "webrtc_ice", sessionId: this.expectedSessionId, candidate: payload });
      });
    }

    if (pc.connectionStateChange && typeof pc.connectionStateChange.subscribe === "function") {
      pc.connectionStateChange.subscribe((state) => {
        if (state === "failed" || state === "closed" || state === "disconnected") {
          if (!this.opened && this._openReject) {
            const rej = this._openReject;
            this.close("ice_" + state);
            rej(new Error("WebRTC connection " + state));
          } else if (this.opened && state !== "disconnected") {
            this.close("ice_" + state);
          }
        }
      });
    }

    return pc;
  }

  _attachChannel(dc) {
    this.dc = dc;
    const markOpen = () => {
      if (this.closed || this.opened) return;
      this.opened = true;
      this._clearTimer();
      if (this._openResolve) {
        const res = this._openResolve;
        this._openResolve = null;
        this._openReject = null;
        res(this);
      }
    };
    if (dc.readyState === "open") markOpen();
    if (dc.stateChanged && typeof dc.stateChanged.subscribe === "function") {
      dc.stateChanged.subscribe((state) => {
        if (state === "open") markOpen();
        else if (state === "closed" || state === "closing") this.close("dc_" + state);
      });
    }
    if (dc.onMessage && typeof dc.onMessage.subscribe === "function") {
      dc.onMessage.subscribe((raw) => {
        if (this.closed) return;
        try {
          const full = this.reassembler.push(raw);
          if (full) this.onFrame(full);
        } catch {
          this.close("chunk_error");
        }
      });
    }
  }

  _verifyRemoteSdpAndFingerprint(sdp, envelope, envelopeSignature) {
    const sdpFp = meshCrypto.extractDtlsFingerprintFromSdp(sdp);
    if (!sdpFp) {
      throw Object.assign(new Error("Remote SDP missing SHA-256 DTLS fingerprint"), { code: "MITM_MISSING_DTLS" });
    }
    if (this.expectedRemoteFingerprint && sdpFp !== this.expectedRemoteFingerprint) {
      throw Object.assign(new Error("Remote SDP DTLS fingerprint mismatch against Hub-signed grant (MITM blocked)"), { code: "MITM_DTLS_MISMATCH" });
    }
    if (this.hubPublicKey && envelope && envelopeSignature) {
      const check = meshCrypto.verifyWebRtcSignalEnvelope(envelope, envelopeSignature, this.hubPublicKey, {
        expectedSessionId: this.expectedSessionId || undefined,
        sdp,
        expectedFingerprint: this.expectedRemoteFingerprint || undefined
      });
      if (!check.ok) {
        throw Object.assign(new Error(check.error || "WebRTC signaling envelope rejected"), { code: check.code || "MITM_DTLS_MISMATCH" });
      }
    }
    this.remoteDtlsFingerprint = sdpFp;
    return sdpFp;
  }

  _startTimeout(timeoutMs) {
    this._clearTimer();
    this._connectTimer = setTimeout(() => {
      if (!this.opened && !this.closed) {
        const rej = this._openReject;
        this.close("webrtc_connect_timeout");
        if (rej) rej(Object.assign(new Error("WebRTC ICE/DTLS connect timeout after " + timeoutMs + "ms"), { code: "WEBRTC_TIMEOUT" }));
      }
    }, timeoutMs);
    if (typeof this._connectTimer.unref === "function") this._connectTimer.unref();
  }

  _clearTimer() {
    if (this._connectTimer) {
      clearTimeout(this._connectTimer);
      this._connectTimer = null;
    }
  }

  async createOffer() {
    const pc = this._ensurePc();
    const dc = pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
    this._attachChannel(dc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.localDtlsFingerprint = meshCrypto.extractDtlsFingerprintFromSdp(pc.localDescription.sdp);
    return {
      type: "webrtc_offer",
      sessionId: this.expectedSessionId,
      sdp: pc.localDescription.sdp,
      dtlsFingerprint: this.localDtlsFingerprint
    };
  }

  async acceptOffer(offerMsg) {
    if (this.closed) throw new Error("WebRTC transport is closed");
    this._verifyRemoteSdpAndFingerprint(offerMsg.sdp, offerMsg.envelope, offerMsg.envelopeSignature);

    const pc = this._ensurePc();
    if (pc.onDataChannel && typeof pc.onDataChannel.subscribe === "function") {
      pc.onDataChannel.subscribe((dc) => {
        if (dc && dc.label === DATA_CHANNEL_LABEL) {
          this._attachChannel(dc);
        }
      });
    }
    await pc.setRemoteDescription({ type: "offer", sdp: offerMsg.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.localDtlsFingerprint = meshCrypto.extractDtlsFingerprintFromSdp(pc.localDescription.sdp);
    const answerFrame = {
      type: "webrtc_answer",
      sessionId: this.expectedSessionId,
      sdp: pc.localDescription.sdp,
      dtlsFingerprint: this.localDtlsFingerprint
    };
    this.onSignal(answerFrame);
    return answerFrame;
  }

  async applyAnswer(answerMsg) {
    if (this.closed || !this.pc) throw new Error("WebRTC PeerConnection not initialized");
    this._verifyRemoteSdpAndFingerprint(answerMsg.sdp, answerMsg.envelope, answerMsg.envelopeSignature);
    await this.pc.setRemoteDescription({ type: "answer", sdp: answerMsg.sdp });
  }

  async addIceCandidate(candidateObj) {
    if (this.closed || !this.pc) return;
    const norm = normalizeCandidateForWerift(candidateObj);
    if (!norm) return;
    try { await this.pc.addIceCandidate(norm); } catch {}
  }

  waitForOpen(timeoutMs) {
    if (this.opened) return Promise.resolve(this);
    if (this.closed) return Promise.reject(new Error("WebRTC transport closed"));
    const ms = Math.max(200, Math.min(10000, Number(timeoutMs || this.connectTimeoutMs)));
    return new Promise((resolve, reject) => {
      this._openResolve = resolve;
      this._openReject = reject;
      this._startTimeout(ms);
    });
  }

  sendFrame(rawFrame) {
    if (this.closed || !this.dc || this.dc.readyState !== "open") {
      throw Object.assign(new Error("WebRTC DataChannel is not open"), { transient: true });
    }
    const packets = encodeChunkedFrames(rawFrame);
    for (const pkt of packets) {
      this.dc.send(pkt);
    }
    return packets.length;
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this._clearTimer();
    this._openResolve = null;
    this._openReject = null;
    this.reassembler.clear();
    if (this.dc) {
      try { this.dc.close(); } catch {}
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
    try { this.onClose(reason || "closed"); } catch {}
  }
}

module.exports = {
  DATA_CHANNEL_LABEL,
  CHUNK_MARKER_SINGLE,
  CHUNK_MARKER_MULTI,
  CHUNK_HEADER_BYTES,
  MAX_SCTP_MESSAGE_BYTES,
  MAX_CHUNK_PAYLOAD_BYTES,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_STUN_URLS,
  encodeChunkedFrames,
  ChunkReassembler,
  WebRtcTransportAdapter
};
