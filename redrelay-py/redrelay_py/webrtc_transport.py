"""WebRTC DataChannel Transport (14 KB SCTP chunking + anti-MITM DTLS lock) for Python.

Uses optional ``aiortc`` when installed (``pip install redrelay-py[webrtc]``),
or falls back cleanly to Tier-3 Regional Relay / Tier-4 Hub WSS when absent.
"""
from __future__ import annotations

import asyncio
import os
import struct
import time
from typing import Any, Callable, Dict, List, Optional, Sequence

from . import mesh_crypto

try:
    import aiortc  # type: ignore
    HAS_AIORTC = True
except Exception:
    aiortc = None
    HAS_AIORTC = False

DATA_CHANNEL_LABEL = "rrm1"
CHUNK_MARKER_SINGLE = 0x00
CHUNK_MARKER_MULTI = 0x01
CHUNK_HEADER_BYTES = 9
MAX_SCTP_MESSAGE_BYTES = 14 * 1024
MAX_CHUNK_PAYLOAD_BYTES = MAX_SCTP_MESSAGE_BYTES - CHUNK_HEADER_BYTES
MAX_REASSEMBLED_BYTES = 4 * 1024 * 1024
MAX_PENDING_ASSEMBLIES = 64
ASSEMBLY_TTL_SEC = 5.0
DEFAULT_CONNECT_TIMEOUT_MS = 1500
DEFAULT_STUN_URLS = (
    "stun:stun.cloudflare.com:3478",
    "stun:global.stun.twilio.com:3478",
    "stun:stun.l.google.com:19302",
)

_next_msg_id = int.from_bytes(os.urandom(4), "big")


class WebRtcError(RuntimeError):
    def __init__(self, message: str, code: str = "WEBRTC_ERROR") -> None:
        super().__init__(message)
        self.code = code


def encode_chunked_frames(raw_frame: bytes, msg_id_override: Optional[int] = None) -> List[bytes]:
    global _next_msg_id
    buf = bytes(raw_frame)
    if len(buf) + 1 <= MAX_SCTP_MESSAGE_BYTES:
        return [bytes((CHUNK_MARKER_SINGLE,)) + buf]
    total_chunks = (len(buf) + MAX_CHUNK_PAYLOAD_BYTES - 1) // MAX_CHUNK_PAYLOAD_BYTES
    if total_chunks > 65535:
        raise ValueError("Frame too large for WebRTC chunking")
    if msg_id_override is not None:
        msg_id = int(msg_id_override) & 0xFFFFFFFF
    else:
        _next_msg_id = (_next_msg_id + 1) & 0xFFFFFFFF
        msg_id = _next_msg_id
    packets: List[bytes] = []
    for i in range(total_chunks):
        start = i * MAX_CHUNK_PAYLOAD_BYTES
        end = min(len(buf), start + MAX_CHUNK_PAYLOAD_BYTES)
        hdr = struct.pack(">BIHH", CHUNK_MARKER_MULTI, msg_id, i, total_chunks)
        packets.append(hdr + buf[start:end])
    return packets


class ChunkReassembler:
    def __init__(self) -> None:
        self._pending: Dict[int, Dict[str, Any]] = {}

    def _prune(self, now_s: float) -> None:
        expired = [mid for mid, ent in self._pending.items() if now_s - ent["created_at"] > ASSEMBLY_TTL_SEC]
        for mid in expired:
            del self._pending[mid]
        while len(self._pending) >= MAX_PENDING_ASSEMBLIES:
            oldest = next(iter(self._pending))
            del self._pending[oldest]

    def push(self, raw_packet: bytes, now_s: Optional[float] = None) -> Optional[bytes]:
        buf = bytes(raw_packet)
        if not buf:
            return None
        if buf[0] == CHUNK_MARKER_SINGLE:
            return buf[1:]
        if buf[0] != CHUNK_MARKER_MULTI or len(buf) < CHUNK_HEADER_BYTES:
            raise ValueError("Invalid WebRTC chunk header")
        _, msg_id, chunk_idx, total_chunks = struct.unpack(">BIHH", buf[:CHUNK_HEADER_BYTES])
        if total_chunks < 2 or chunk_idx >= total_chunks:
            raise ValueError("Malformed WebRTC chunk indices")
        payload = buf[CHUNK_HEADER_BYTES:]
        t = now_s if now_s is not None else time.monotonic()
        ent = self._pending.get(msg_id)
        if ent is None:
            self._prune(t)
            ent = {"total": total_chunks, "received": 0, "size": 0, "parts": [None] * total_chunks, "created_at": t}
            self._pending[msg_id] = ent
        elif ent["total"] != total_chunks:
            del self._pending[msg_id]
            raise ValueError("Inconsistent totalChunks")
        if ent["parts"][chunk_idx] is None:
            ent["size"] += len(payload)
            if ent["size"] > MAX_REASSEMBLED_BYTES:
                del self._pending[msg_id]
                raise ValueError("Reassembled WebRTC frame exceeds max size")
            ent["parts"][chunk_idx] = payload
            ent["received"] += 1
        if ent["received"] == ent["total"]:
            del self._pending[msg_id]
            return b"".join(ent["parts"])
        return None

    def clear(self) -> None:
        self._pending.clear()


class WebRtcTransportAdapter:
    """Async WebRTC DataChannel transport wrapping optional aiortc."""

    def __init__(
        self,
        *,
        stun_urls: Sequence[str] = DEFAULT_STUN_URLS,
        connect_timeout_ms: int = DEFAULT_CONNECT_TIMEOUT_MS,
        hub_public_key: Optional[str] = None,
        session_id: str = "",
        expected_remote_fingerprint: str = "",
        on_signal: Optional[Callable[[Dict[str, Any]], Any]] = None,
        on_frame: Optional[Callable[[bytes], Any]] = None,
        on_close: Optional[Callable[[str], Any]] = None,
    ) -> None:
        self.stun_urls = list(stun_urls or DEFAULT_STUN_URLS)
        self.connect_timeout_ms = max(200, min(10000, int(connect_timeout_ms)))
        self.hub_public_key = hub_public_key
        self.expected_session_id = session_id
        self.expected_remote_fingerprint = mesh_crypto.normalize_dtls_fingerprint(expected_remote_fingerprint)
        self.on_signal = on_signal or (lambda _s: None)
        self.on_frame = on_frame or (lambda _b: None)
        self.on_close = on_close or (lambda _r: None)
        self.reassembler = ChunkReassembler()
        self.pc: Any = None
        self.dc: Any = None
        self.opened = False
        self.closed = False
        self.local_dtls_fingerprint = ""
        self.remote_dtls_fingerprint = ""
        self._open_future: Optional[asyncio.Future[Any]] = None

    @staticmethod
    def is_available() -> bool:
        return HAS_AIORTC

    def _verify_remote_sdp(self, sdp: str, envelope: Optional[Dict[str, Any]], envelope_sig: Optional[str]) -> str:
        sdp_fp = mesh_crypto.extract_dtls_fingerprint_from_sdp(sdp)
        if not sdp_fp:
            raise WebRtcError("Remote SDP missing SHA-256 DTLS fingerprint", code="MITM_MISSING_DTLS")
        if self.expected_remote_fingerprint and sdp_fp != self.expected_remote_fingerprint:
            raise WebRtcError("Remote SDP DTLS fingerprint mismatch (MITM blocked)", code="MITM_DTLS_MISMATCH")
        if self.hub_public_key and envelope and envelope_sig:
            ok, code, err = mesh_crypto.verify_webrtc_signal_envelope(
                envelope,
                envelope_sig,
                self.hub_public_key,
                expected_session_id=self.expected_session_id or None,
                sdp=sdp,
                expected_fingerprint=self.expected_remote_fingerprint or None,
            )
            if not ok:
                raise WebRtcError(err or "WebRTC signaling envelope rejected", code=code)
        self.remote_dtls_fingerprint = sdp_fp
        return sdp_fp

    async def create_offer(self) -> Dict[str, Any]:
        if not HAS_AIORTC:
            raise WebRtcError("aiortc is not installed; falling back to Tier 3/4", code="WEBRTC_UNAVAILABLE")
        cfg = aiortc.RTCConfiguration([aiortc.RTCIceServer(urls=u) for u in self.stun_urls])
        self.pc = aiortc.RTCPeerConnection(cfg)
        self._open_future = asyncio.get_running_loop().create_future()
        dc = self.pc.createDataChannel(DATA_CHANNEL_LABEL, ordered=True)
        self.dc = dc

        @dc.on("open")
        def _on_open() -> None:
            self.opened = True
            if self._open_future and not self._open_future.done():
                self._open_future.set_result(self)

        @dc.on("message")
        def _on_message(raw: Any) -> None:
            if self.closed:
                return
            data = raw.encode("utf-8") if isinstance(raw, str) else bytes(raw)
            full = self.reassembler.push(data)
            if full is not None:
                self.on_frame(full)

        @dc.on("close")
        def _on_dc_close() -> None:
            asyncio.ensure_future(self.close("dc_closed"))

        offer = await self.pc.createOffer()
        await self.pc.setLocalDescription(offer)
        local_sdp = self.pc.localDescription.sdp
        self.local_dtls_fingerprint = mesh_crypto.extract_dtls_fingerprint_from_sdp(local_sdp)
        return {
            "type": "webrtc_offer",
            "sessionId": self.expected_session_id,
            "sdp": local_sdp,
            "dtlsFingerprint": self.local_dtls_fingerprint,
        }

    async def apply_answer(self, answer_msg: Dict[str, Any]) -> None:
        if self.closed or not self.pc:
            raise WebRtcError("WebRTC PeerConnection not initialized")
        sdp = str(answer_msg.get("sdp") or "")
        self._verify_remote_sdp(sdp, answer_msg.get("envelope"), answer_msg.get("envelopeSignature"))
        await self.pc.setRemoteDescription(aiortc.RTCSessionDescription(sdp=sdp, type="answer"))

    async def add_ice_candidate(self, cand: Any) -> None:
        if self.closed or not self.pc or not cand:
            return
        try:
            await self.pc.addIceCandidate(cand)
        except Exception:
            pass

    async def wait_for_open(self, timeout_ms: Optional[int] = None) -> "WebRtcTransportAdapter":
        if self.opened:
            return self
        if self.closed or not self._open_future:
            raise WebRtcError("WebRTC transport closed", code="WEBRTC_CLOSED")
        ms = max(200, min(10000, int(timeout_ms or self.connect_timeout_ms)))
        try:
            await asyncio.wait_for(asyncio.shield(self._open_future), timeout=ms / 1000.0)
            return self
        except asyncio.TimeoutError as exc:
            await self.close("webrtc_connect_timeout")
            raise WebRtcError(f"WebRTC ICE/DTLS connect timeout after {ms}ms", code="WEBRTC_TIMEOUT") from exc

    def send_frame(self, raw_frame: bytes) -> int:
        if self.closed or not self.dc or getattr(self.dc, "readyState", "") != "open":
            raise WebRtcError("WebRTC DataChannel is not open", code="WEBRTC_NOT_OPEN")
        packets = encode_chunked_frames(raw_frame)
        for pkt in packets:
            self.dc.send(pkt)
        return len(packets)

    async def close(self, reason: str = "closed") -> None:
        if self.closed:
            return
        self.closed = True
        self.reassembler.clear()
        if self._open_future and not self._open_future.done():
            self._open_future.cancel()
        if self.pc is not None:
            try:
                await self.pc.close()
            except Exception:
                pass
            self.pc = None
        self.dc = None
        try:
            self.on_close(reason)
        except Exception:
            pass
