"""Async 4-Tier Zero-Trust Mesh Client for Python (redrelay-py).

Connects in strict waterfall order:
  1. TIER1_LAN            — 250ms parallel race across advertised lanEndpoints
  2. TIER2_WEBRTC_P2P     — P2P IPv6 (Happy Eyeballs) / WebRTC DataChannel (1500ms timeout)
  3. TIER3_REGIONAL_RELAY — 300ms parallel RTT probe race across Top-3 relays
  4. TIER4_HUB_WSS        — Guaranteed Main Hub WSS fallback
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import socket
import time
import urllib.error
import urllib.request
import uuid
from typing import Any, Awaitable, Callable, Dict, List, Optional, Sequence, Tuple

from . import mesh_crypto
from .webrtc_transport import WebRtcTransportAdapter

try:
    import websockets  # type: ignore
    HAS_WEBSOCKETS = True
except Exception:
    websockets = None
    HAS_WEBSOCKETS = False

TIER1_LAN_TIMEOUT_MS = 250
TIER2_WEBRTC_TIMEOUT_MS = 1500
TIER3_RTT_RACE_TIMEOUT_MS = 300
HAPPY_EYEBALLS_STAGGER_MS = 150

_log = logging.getLogger("redrelay")


async def happy_eyeballs_race(
    ipv6_attempt: Optional[Callable[[], Awaitable[Any]]],
    ipv4_attempt: Optional[Callable[[], Awaitable[Any]]],
    *,
    stagger_ms: int = HAPPY_EYEBALLS_STAGGER_MS,
    timeout_ms: int = 1500,
) -> Tuple[Any, str]:
    """RFC 8305 Happy Eyeballs race with configurable IPv6->IPv4 stagger."""
    if ipv6_attempt is None and ipv4_attempt is None:
        raise ValueError("Happy Eyeballs requires at least one attempt")

    async def _run_family(fn: Callable[[], Awaitable[Any]], family: str) -> Tuple[Any, str]:
        return await fn(), family

    if ipv6_attempt is None:
        return await asyncio.wait_for(_run_family(ipv4_attempt, "ipv4"), timeout=timeout_ms / 1000.0)  # type: ignore[arg-type]
    if ipv4_attempt is None:
        return await asyncio.wait_for(_run_family(ipv6_attempt, "ipv6"), timeout=timeout_ms / 1000.0)

    v6_fast_fail = asyncio.Event()

    async def _delayed_v4() -> Tuple[Any, str]:
        try:
            await asyncio.wait_for(v6_fast_fail.wait(), timeout=max(0, stagger_ms) / 1000.0)
        except asyncio.TimeoutError:
            pass
        return await ipv4_attempt(), "ipv4"  # type: ignore[misc]

    async def _tracked_v6() -> Tuple[Any, str]:
        try:
            return await ipv6_attempt(), "ipv6"  # type: ignore[misc]
        except Exception:
            v6_fast_fail.set()
            raise

    t_v6 = asyncio.create_task(_tracked_v6())
    t_v4 = asyncio.create_task(_delayed_v4())
    pending = {t_v6, t_v4}
    last_exc: Optional[BaseException] = None
    deadline = time.monotonic() + max(0.05, timeout_ms / 1000.0)

    try:
        while pending:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise asyncio.TimeoutError(f"Happy Eyeballs timeout after {timeout_ms}ms")
            done, pending = await asyncio.wait(pending, timeout=rem, return_when=asyncio.FIRST_COMPLETED)
            if not done:
                raise asyncio.TimeoutError(f"Happy Eyeballs timeout after {timeout_ms}ms")
            for task in done:
                exc = task.exception()
                if exc is None:
                    res = task.result()
                    for p in pending:
                        p.cancel()
                    return res
                last_exc = exc
        raise last_exc or RuntimeError("Happy Eyeballs: all address families failed")
    finally:
        for p in pending:
            p.cancel()


class AsyncMeshClient:
    def __init__(
        self,
        *,
        base_url: str,
        token: str,
        node_id: Optional[str] = None,
        db: int = 0,
        relay_policy: str = "auto",
        region: str = "",
        country: str = "",
        state: str = "",
        continent: str = "",
        lan_ip: str = "",
        ipv6: str = "",
        bootstrap_hub_urls: Optional[Sequence[str]] = None,
        hub_public_key: Optional[str] = None,
        probe_relay_fn: Optional[Callable[[Dict[str, Any], int], Awaitable[float]]] = None,
        rtt_race_timeout_ms: int = TIER3_RTT_RACE_TIMEOUT_MS,
        send_signal: Optional[Callable[[Dict[str, Any]], Any]] = None,
        logger: Optional[Callable[[str], None]] = None,
        silent: bool = False,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        merged_urls = [self.base_url, *(bootstrap_hub_urls or [])]
        self.bootstrap_hub_urls: List[str] = []
        for u in merged_urls:
            clean = str(u or "").strip().rstrip("/")
            if clean and clean not in self.bootstrap_hub_urls:
                self.bootstrap_hub_urls.append(clean)
        self._hub_url_index = 0
        self.token = token
        self.node_id = node_id or ""
        self.db = int(db)
        self.relay_policy = relay_policy if relay_policy in ("auto", "official_only", "strict_two_hop") else "auto"
        self.region = region
        self.country = country
        self.state = state
        self.continent = continent
        self.lan_ip = lan_ip
        self.ipv6 = ipv6
        self.hub_public_key = hub_public_key
        self.probe_relay_fn = probe_relay_fn
        self.rtt_race_timeout_ms = max(50, min(2000, int(rtt_race_timeout_ms)))
        self.send_signal = send_signal
        self.silent = silent
        self.logger = logger or (lambda msg: print(msg) if not self.silent else _log.info(msg))

        priv, pub = mesh_crypto.generate_x25519_keypair()
        self.priv_key: bytes = priv
        self.pub_key: bytes = pub
        self.pub_key_hex: str = pub.hex()

        self.ws: Any = None
        self._recv_task: Optional[asyncio.Task[Any]] = None
        self.webrtc: Optional[WebRtcTransportAdapter] = None
        self.session: Optional[mesh_crypto.MeshSession] = None
        self.session_id: Optional[str] = None
        self.route_id: Optional[str] = None
        self.epoch = 1
        self.active_tier = 4
        self.active_transport_tier = "TIER4_HUB_WSS"
        self.active_mode = "hub_fallback"
        self.active_relay_id = "hub"
        self.target_node_pub_key: Optional[str] = None
        self.pending: Dict[str, Dict[str, Any]] = {}
        self.migrating = False
        self.closed = False

    def _log_transport(self, tier_label: str, elapsed_ms: float) -> None:
        self.active_transport_tier = tier_label
        try:
            self.logger(f"[RedRelay] Transport: {tier_label} ({max(0, round(elapsed_ms))}ms)")
        except Exception:
            pass

    def _sync_http_post(self, url: str, body: bytes) -> Tuple[int, Dict[str, Any]]:
        req = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.token}",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return int(resp.status), json.loads(raw or "{}")
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", errors="replace") if hasattr(err, "read") else "{}"
            try:
                return int(err.code), json.loads(raw or "{}")
            except Exception:
                return int(err.code), {"ok": False, "error": raw}

    async def request_route_plan(self, rtt_probes: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
        urls = self.bootstrap_hub_urls or [self.base_url]
        payload = {
            "nodeId": self.node_id or None,
            "db": self.db,
            "clientEphemeralPubKey": self.pub_key_hex,
            "clientRegion": self.region,
            "clientCountry": self.country,
            "clientState": self.state,
            "clientContinent": self.continent or None,
            "clientLanIp": self.lan_ip,
            "clientIpv6": self.ipv6,
            "rttProbes": rtt_probes or [],
            "relayPolicy": self.relay_policy,
        }
        body = json.dumps({k: v for k, v in payload.items() if v is not None}).encode("utf-8")
        last_err: Optional[Exception] = None
        for i in range(len(urls)):
            idx = (self._hub_url_index + i) % len(urls)
            target = urls[idx]
            try:
                status, data = await asyncio.to_thread(self._sync_http_post, f"{target}/api/mesh/route", body)
                if 200 <= status < 300 and data.get("ok"):
                    self._hub_url_index = idx
                    self.base_url = target
                    return data
                err = RuntimeError(str(data.get("error") or f"POST /api/mesh/route failed (HTTP {status})"))
                if 400 <= status < 500:
                    raise err
                last_err = err
            except RuntimeError as exc:
                if "HTTP 4" in str(exc):
                    raise
                last_err = exc
            except Exception as exc:
                last_err = exc
        raise last_err or RuntimeError("All bootstrap_hub_urls failed")

    async def _race_candidate_relays(
        self, candidates: List[Dict[str, Any]], timeout_ms: Optional[int] = None
    ) -> List[Dict[str, Any]]:
        pool = [c for c in candidates if isinstance(c, dict) and (c.get("endpoints") or {}).get("wss")][:3]
        if len(pool) <= 1:
            return pool
        ms = timeout_ms or self.rtt_race_timeout_ms

        async def _probe(relay: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[float]]:
            t0 = time.monotonic()
            try:
                if self.probe_relay_fn is not None:
                    rtt = await asyncio.wait_for(self.probe_relay_fn(relay, ms), timeout=ms / 1000.0)
                    return relay, float(rtt)
                if not HAS_WEBSOCKETS:
                    return relay, None
                wss_url = str(relay["endpoints"]["wss"])
                sep = "&" if "?" in wss_url else "?"
                ws = await asyncio.wait_for(
                    websockets.connect(f"{wss_url}{sep}probe=1", compression=None),  # type: ignore[union-attr]
                    timeout=ms / 1000.0,
                )
                await ws.close()
                return relay, (time.monotonic() - t0) * 1000.0
            except Exception:
                return relay, None

        results = await asyncio.gather(*(_probe(r) for r in pool))
        reachable = sorted([x for x in results if x[1] is not None], key=lambda x: x[1])  # type: ignore[arg-type]
        unreachable = [x[0] for x in results if x[1] is None]
        return [x[0] for x in reachable] + unreachable

    async def _open_encrypted_socket(
        self,
        endpoint: str,
        route_id: str,
        relay_id: str,
        epoch: int,
        grant: Dict[str, Any],
        signature: str,
        timeout_ms: int = 2500,
    ) -> Any:
        if not HAS_WEBSOCKETS:
            raise RuntimeError("websockets package not installed")
        sep = "&" if "?" in endpoint else "?"
        ws_url = f"{endpoint}{sep}routeId={route_id}&side=a"
        ws = await asyncio.wait_for(
            websockets.connect(ws_url, compression=None, max_size=mesh_crypto.MAX_WIRE_FRAME_BYTES),  # type: ignore[union-attr]
            timeout=max(0.05, timeout_ms / 1000.0),
        )
        # Enable TCP_NODELAY if raw socket is exposed
        try:
            sock = ws.transport.get_extra_info("socket")
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass

        assert self.target_node_pub_key is not None
        shared_secret = mesh_crypto.compute_x25519_shared_secret(self.priv_key, self.target_node_pub_key)
        next_session = mesh_crypto.MeshSession(
            role="client",
            route_id=route_id,
            session_id=str(grant["sessionId"]),
            shared_secret=shared_secret,
            epoch=epoch,
        )

        hs_salt = hashlib.sha256(f"{route_id}:handshake".encode("utf-8")).digest()
        hs_key = mesh_crypto.hkdf_sha256(shared_secret, hs_salt, b"redrelay-mesh-v1:handshake", 32)
        hs_plain = json.dumps({"type": "mesh_handshake", "grant": grant, "signature": signature}, separators=(",", ":")).encode("utf-8")
        hs_frame = mesh_crypto.encrypt_frame(
            key=hs_key,
            route_id=route_id,
            direction=mesh_crypto.DIR_C2N,
            epoch=epoch,
            seq_no=1,
            plaintext=hs_plain,
            flags=mesh_crypto.FLAG_HANDSHAKE,
            client_ephemeral_pub_key=self.pub_key,
        )
        next_session.send_seq_no = 1
        await ws.send(hs_frame)

        raw_ack = await asyncio.wait_for(ws.recv(), timeout=max(0.05, timeout_ms / 1000.0))
        if not isinstance(raw_ack, (bytes, bytearray)):
            await ws.close()
            raise RuntimeError("Relay sent non-binary handshake ack")
        hdr, ack = next_session.decrypt_json(bytes(raw_ack))
        if hdr.flags != mesh_crypto.FLAG_KEY_CONFIRM or not isinstance(ack, dict) or ack.get("type") != "mesh_handshake_ack":
            await ws.close()
            raise RuntimeError("Invalid handshake ack frame")
        ok_tag = mesh_crypto.verify_handshake_confirm_tag(
            str(ack.get("confirmTag") or ""),
            confirm_key=next_session.confirm_key,
            route_id=route_id,
            session_id=str(grant["sessionId"]),
            client_ephemeral_pub_key=self.pub_key_hex,
            target_node_pub_key=self.target_node_pub_key,
            role="node",
        )
        if not ok_tag:
            await ws.close()
            raise mesh_crypto.MeshCryptoError("Handshake confirmation tag failed (MITM blocked)", code="MITM_CONFIRM_TAG")

        self.ws = ws
        self.session = next_session
        self.route_id = route_id
        self.epoch = epoch
        self.active_relay_id = relay_id
        if self._recv_task and not self._recv_task.done():
            self._recv_task.cancel()
        self._recv_task = asyncio.create_task(self._recv_loop(ws, next_session))
        return ws

    async def _recv_loop(self, ws: Any, sess: mesh_crypto.MeshSession) -> None:
        try:
            async for raw in ws:
                if not isinstance(raw, (bytes, bytearray)):
                    break
                try:
                    _, payload = sess.decrypt_json(bytes(raw))
                except Exception:
                    break
                self._handle_decrypted_response(payload)
        except asyncio.CancelledError:
            return
        except Exception:
            pass

    def _handle_decrypted_response(self, msg: Any) -> None:
        if not isinstance(msg, dict) or not msg.get("id"):
            return
        ent = self.pending.pop(str(msg["id"]), None)
        if not ent:
            return
        fut: asyncio.Future[Any] = ent["future"]
        if fut.done():
            return
        if msg.get("ok"):
            fut.set_result(msg)
        else:
            fut.set_exception(RuntimeError(str(msg.get("error") or "Mesh command error")))

    async def _race_lan_endpoints(self, tier_cfg: Dict[str, Any], route_id: str, epoch: int, grant: Dict[str, Any], sig: str) -> Any:
        eps = [
            e["endpoint"] if isinstance(e, dict) else str(e)
            for e in (tier_cfg.get("lanEndpoints") or [])
            if (isinstance(e, dict) and e.get("endpoint")) or isinstance(e, str)
        ]
        if not eps and tier_cfg.get("endpoint"):
            eps = [str(tier_cfg["endpoint"])]
        if not eps:
            raise RuntimeError("No LAN endpoints advertised")
        timeout_ms = max(50, min(1000, int(tier_cfg.get("connectTimeoutMs") or TIER1_LAN_TIMEOUT_MS)))
        tasks = [
            asyncio.create_task(self._open_encrypted_socket(ep, route_id, "lan_direct", epoch, grant, sig, timeout_ms))
            for ep in eps
        ]
        done, pend = await asyncio.wait(tasks, timeout=timeout_ms / 1000.0, return_when=asyncio.FIRST_COMPLETED)
        winner = None
        for t in done:
            if t.exception() is None and winner is None:
                winner = t.result()
        for t in pend:
            t.cancel()
        if winner is None:
            raise RuntimeError("LAN direct race failed")
        return winner

    async def handle_webrtc_signal(self, msg: Dict[str, Any]) -> None:
        if not self.webrtc or not msg:
            return
        if msg.get("type") == "webrtc_answer":
            await self.webrtc.apply_answer(msg)
        elif msg.get("type") == "webrtc_ice":
            await self.webrtc.add_ice_candidate(msg.get("candidate"))

    async def _open_webrtc_datachannel(self, tier_cfg: Dict[str, Any], route_id: str, epoch: int, grant: Dict[str, Any], sig: str) -> Any:
        if not self.send_signal or not WebRtcTransportAdapter.is_available():
            raise RuntimeError("WebRTC unavailable; falling back")
        timeout_ms = max(200, min(10000, int(tier_cfg.get("iceTimeoutMs") or TIER2_WEBRTC_TIMEOUT_MS)))
        assert self.target_node_pub_key is not None
        shared_secret = mesh_crypto.compute_x25519_shared_secret(self.priv_key, self.target_node_pub_key)
        next_session = mesh_crypto.MeshSession(
            role="client", route_id=route_id, session_id=str(grant["sessionId"]), shared_secret=shared_secret, epoch=epoch
        )
        hs_future: asyncio.Future[WebRtcTransportAdapter] = asyncio.get_running_loop().create_future()

        def on_frame(buf: bytes) -> None:
            hdr, payload = next_session.decrypt_json(buf)
            if not hs_future.done() and hdr.flags == mesh_crypto.FLAG_KEY_CONFIRM and payload.get("type") == "mesh_handshake_ack":
                ok_tag = mesh_crypto.verify_handshake_confirm_tag(
                    str(payload.get("confirmTag") or ""),
                    confirm_key=next_session.confirm_key,
                    route_id=route_id,
                    session_id=str(grant["sessionId"]),
                    client_ephemeral_pub_key=self.pub_key_hex,
                    target_node_pub_key=self.target_node_pub_key,
                    role="node",
                )
                if ok_tag:
                    hs_future.set_result(adapter)
                else:
                    hs_future.set_exception(RuntimeError("WebRTC RRM1 confirmTag mismatch"))
                return
            self._handle_decrypted_response(payload)

        adapter = WebRtcTransportAdapter(
            stun_urls=tier_cfg.get("stunServers") or (),
            connect_timeout_ms=timeout_ms,
            hub_public_key=self.hub_public_key,
            session_id=str(grant["sessionId"]),
            expected_remote_fingerprint=str(grant.get("targetDtlsFingerprint") or ""),
            on_signal=self.send_signal,
            on_frame=on_frame,
        )
        self.webrtc = adapter
        try:
            offer = await adapter.create_offer()
            self.send_signal({**offer, "nodeId": self.node_id or None, "routeId": route_id, "epoch": epoch})
            await adapter.wait_for_open(timeout_ms)
            hs_salt = hashlib.sha256(f"{route_id}:handshake".encode("utf-8")).digest()
            hs_key = mesh_crypto.hkdf_sha256(shared_secret, hs_salt, b"redrelay-mesh-v1:handshake", 32)
            hs_plain = json.dumps({"type": "mesh_handshake", "grant": grant, "signature": sig}, separators=(",", ":")).encode("utf-8")
            hs_frame = mesh_crypto.encrypt_frame(
                key=hs_key, route_id=route_id, direction=mesh_crypto.DIR_C2N, epoch=epoch, seq_no=1,
                plaintext=hs_plain, flags=mesh_crypto.FLAG_HANDSHAKE, client_ephemeral_pub_key=self.pub_key,
            )
            next_session.send_seq_no = 1
            adapter.send_frame(hs_frame)
            await asyncio.wait_for(hs_future, timeout=min(1.0, timeout_ms / 1000.0))
            self.session = next_session
            self.route_id = route_id
            self.epoch = epoch
            self.active_relay_id = "p2p_webrtc"
            return adapter
        except Exception:
            if self.webrtc is adapter:
                self.webrtc = None
            await adapter.close("fallback")
            next_session.close()
            raise

    async def connect_with_plan(self, plan: Dict[str, Any]) -> Dict[str, Any]:
        t0 = time.monotonic()
        hub_pub = self.hub_public_key or plan.get("hubPublicKeyPem") or plan.get("hubPublicKeyHex")
        target_node_pub = str(plan.get("targetNodePubKey") or "")
        ok, code, err = mesh_crypto.verify_relay_session_grant(
            plan.get("grant") or {},
            str(plan.get("signature") or ""),
            hub_pub or "",
            expected_route_id=plan.get("routeId"),
            expected_client_pub_key=self.pub_key_hex,
            expected_node_pub_key=target_node_pub,
        )
        if not ok:
            raise mesh_crypto.MeshCryptoError(f"Mesh MITM/grant verification failed: {err}", code=code)

        self.hub_public_key = hub_pub
        self.session_id = str(plan["sessionId"])
        self.route_id = str(plan["routeId"])
        self.epoch = int(plan.get("epoch") or 1)
        self.target_node_pub_key = target_node_pub
        if plan.get("nodeId") and not self.node_id:
            self.node_id = str(plan["nodeId"])

        for t in plan.get("tiers") or []:
            mode = t.get("mode")
            if mode == "lan_direct":
                try:
                    await self._race_lan_endpoints(t, self.route_id, self.epoch, plan["grant"], plan["signature"])
                    self.active_tier, self.active_mode, self.active_relay_id = 1, "lan_direct", "lan_direct"
                    self._log_transport("TIER1_LAN", (time.monotonic() - t0) * 1000.0)
                    return {"mode": "lan_direct", "tier": 1, "activeTransportTier": "TIER1_LAN"}
                except Exception:
                    pass
            elif mode == "p2p_ipv6" and t.get("endpoint"):
                try:
                    await self._open_encrypted_socket(t["endpoint"], self.route_id, "p2p_ipv6", self.epoch, plan["grant"], plan["signature"], 1500)
                    self.active_tier, self.active_mode, self.active_relay_id = 2, "p2p_ipv6", "p2p_ipv6"
                    self._log_transport("TIER2_WEBRTC_P2P", (time.monotonic() - t0) * 1000.0)
                    return {"mode": "p2p_ipv6", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}
                except Exception:
                    pass
            elif mode == "p2p_webrtc":
                try:
                    await self._open_webrtc_datachannel(t, self.route_id, self.epoch, plan["grant"], plan["signature"])
                    self.active_tier, self.active_mode, self.active_relay_id = 2, "p2p_webrtc", "p2p_webrtc"
                    self._log_transport("TIER2_WEBRTC_P2P", (time.monotonic() - t0) * 1000.0)
                    return {"mode": "p2p_webrtc", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}
                except Exception:
                    pass
            elif mode == "regional_relay":
                pool = list(t.get("candidates") or [])
                if not pool and t.get("relay"):
                    pool = [t["relay"], *(t.get("backups") or [])]
                ordered = await self._race_candidate_relays(pool, self.rtt_race_timeout_ms)
                for cand in ordered:
                    wss_ep = (cand.get("endpoints") or {}).get("wss")
                    if not wss_ep:
                        continue
                    try:
                        await self._open_encrypted_socket(wss_ep, self.route_id, cand["relayId"], self.epoch, plan["grant"], plan["signature"])
                        self.active_tier, self.active_mode, self.active_relay_id = 3, "regional_relay", cand["relayId"]
                        self._log_transport("TIER3_REGIONAL_RELAY", (time.monotonic() - t0) * 1000.0)
                        return {"mode": "regional_relay", "tier": 3, "relayId": cand["relayId"], "activeTransportTier": "TIER3_REGIONAL_RELAY"}
                    except Exception:
                        pass
            elif mode == "strict_two_hop" and t.get("entryRelay"):
                entry = t["entryRelay"]
                wss_ep = (entry.get("endpoints") or {}).get("wss")
                if wss_ep:
                    try:
                        await self._open_encrypted_socket(wss_ep, t["entryRouteId"], entry["relayId"], self.epoch, plan["grant"], plan["signature"])
                        self.active_tier, self.active_mode, self.active_relay_id = 3, "strict_two_hop", entry["relayId"]
                        self._log_transport("TIER3_REGIONAL_RELAY", (time.monotonic() - t0) * 1000.0)
                        return {"mode": "strict_two_hop", "tier": 3, "entryRelayId": entry["relayId"], "activeTransportTier": "TIER3_REGIONAL_RELAY"}
                    except Exception:
                        pass
            elif mode == "hub_fallback":
                break

        self.active_tier, self.active_mode, self.active_relay_id = 4, "hub_fallback", "hub"
        self._log_transport("TIER4_HUB_WSS", (time.monotonic() - t0) * 1000.0)
        return {"mode": "hub_fallback", "tier": 4, "activeTransportTier": "TIER4_HUB_WSS"}

    def is_active(self) -> bool:
        rtc_ok = bool(self.webrtc and self.webrtc.opened and not self.webrtc.closed)
        ws_ok = bool(self.ws and not getattr(self.ws, "closed", False))
        return bool((rtc_ok or ws_ok) and self.session and not self.session.closed)

    async def _send_raw_frame(self, frame: bytes) -> None:
        if self.webrtc and self.webrtc.opened and not self.webrtc.closed:
            self.webrtc.send_frame(frame)
            return
        if self.ws is not None:
            await self.ws.send(frame)
            return
        raise RuntimeError("No active mesh transport")

    async def send_command(self, cmd: Sequence[Any], *, db: Optional[int] = None, timeout_ms: int = 5000) -> Dict[str, Any]:
        return await self._send_payload({"cmd": list(cmd), "db": self.db if db is None else db}, timeout_ms=timeout_ms)

    async def send_pipeline(
        self, commands: Sequence[Sequence[Any]], *, atomic: bool = False, db: Optional[int] = None, timeout_ms: int = 8000
    ) -> Dict[str, Any]:
        if len(commands) > 500:
            raise ValueError("Mesh pipeline batch exceeds max 500 commands")
        return await self._send_payload(
            {"pipeline": [list(c) for c in commands], "atomic": bool(atomic), "db": self.db if db is None else db},
            timeout_ms=timeout_ms,
        )

    async def _send_payload(self, payload: Dict[str, Any], *, timeout_ms: int = 5000) -> Dict[str, Any]:
        req_id = str(uuid.uuid4())
        wire_obj = {**payload, "id": req_id, "correlationId": f"cid_{req_id[:12]}"}
        fut: asyncio.Future[Dict[str, Any]] = asyncio.get_running_loop().create_future()
        self.pending[req_id] = {"wire_obj": wire_obj, "future": fut}
        if self.is_active() and not self.migrating:
            assert self.session is not None
            frame = self.session.encrypt_json(wire_obj)
            await self._send_raw_frame(frame)
        try:
            return await asyncio.wait_for(fut, timeout=timeout_ms / 1000.0)
        except Exception:
            self.pending.pop(req_id, None)
            raise

    async def migrate_to(self, migrate_frame: Dict[str, Any]) -> Dict[str, Any]:
        t0 = time.monotonic()
        self.migrating = True
        old_ws, old_rtc, old_sess = self.ws, self.webrtc, self.session

        if migrate_frame.get("tier") == 4 or not migrate_frame.get("relayEndpoint"):
            self.ws, self.webrtc, self.session = None, None, None
            self.active_tier, self.active_mode, self.active_transport_tier, self.active_relay_id = 4, "hub_fallback", "TIER4_HUB_WSS", "hub"
            self.migrating = False
            if old_sess:
                old_sess.close()
            if old_rtc:
                await old_rtc.close("migrated_to_hub")
            if old_ws:
                try:
                    await old_ws.close()
                except Exception:
                    pass
            return {"tier": 4, "mode": "hub_fallback", "elapsedMs": round((time.monotonic() - t0) * 1000.0)}

        new_route_id = str(migrate_frame.get("newRouteId") or migrate_frame.get("routeId"))
        new_relay_id = str(migrate_frame["relayId"])
        new_endpoint = str(migrate_frame["relayEndpoint"])
        new_epoch = int(migrate_frame.get("epoch") or (self.epoch + 1))

        ok, code, err = mesh_crypto.verify_relay_session_grant(
            migrate_frame["grant"],
            migrate_frame["signature"],
            self.hub_public_key or "",
            expected_route_id=new_route_id,
            expected_client_pub_key=self.pub_key_hex,
            expected_node_pub_key=self.target_node_pub_key,
        )
        if not ok:
            self.migrating = False
            raise mesh_crypto.MeshCryptoError(f"Migration grant rejected: {err}", code=code)

        await self._open_encrypted_socket(
            new_endpoint, new_route_id, new_relay_id, new_epoch, migrate_frame["grant"], migrate_frame["signature"],
            timeout_ms=min(450, int(migrate_frame.get("deadlineMs") or 450)),
        )
        self.webrtc = None
        self.active_tier, self.active_mode, self.active_transport_tier, self.active_relay_id = 3, "regional_relay", "TIER3_REGIONAL_RELAY", new_relay_id
        self.migrating = False

        replayed = 0
        for ent in list(self.pending.values()):
            if self.is_active() and self.session:
                frame = self.session.encrypt_json(ent["wire_obj"])
                await self._send_raw_frame(frame)
                replayed += 1

        if old_sess:
            old_sess.close()
        if old_rtc:
            await old_rtc.close("migrated")
        if old_ws and old_ws is not self.ws:
            try:
                await old_ws.close()
            except Exception:
                pass
        return {"tier": 3, "relayId": new_relay_id, "elapsedMs": round((time.monotonic() - t0) * 1000.0), "replayed": replayed}

    async def close(self) -> None:
        self.closed = True
        for ent in list(self.pending.values()):
            fut = ent.get("future")
            if fut and not fut.done():
                fut.cancel()
        self.pending.clear()
        if self._recv_task and not self._recv_task.done():
            self._recv_task.cancel()
        if self.session:
            self.session.close()
            self.session = None
        if self.webrtc:
            await self.webrtc.close("client_closed")
            self.webrtc = None
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
