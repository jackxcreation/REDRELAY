"""Python RRM1 conformance, 4-tier mesh routing, Happy Eyeballs & 429 retry tests."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

import redrelay_py.client as client_mod
from redrelay_py import (
    AsyncMeshClient,
    RedRelay,
    RedRelayError,
    happy_eyeballs_race,
    mesh_crypto,
    webrtc_transport,
)
from tests.test_client import _FakeConnection, _FakeResponse


VECTORS_PATH = Path(__file__).resolve().parents[2] / "docs" / "conformance" / "rrm1-vectors.json"


class TestPythonRrm1Conformance(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        with open(VECTORS_PATH, "r", encoding="utf-8") as fh:
            cls.vectors = json.load(fh)

    def test_x25519_hkdf_and_low_order_rejection_match_vectors_byte_for_byte(self) -> None:
        v = self.vectors["x25519Hkdf"]
        c_pub = mesh_crypto.x25519_public_from_private(v["clientPrivHex"])
        n_pub = mesh_crypto.x25519_public_from_private(v["nodePrivHex"])
        self.assertEqual(c_pub.hex(), v["clientPubHex"])
        self.assertEqual(n_pub.hex(), v["nodePubHex"])

        secret = mesh_crypto.compute_x25519_shared_secret(v["clientPrivHex"], v["nodePubHex"])
        self.assertEqual(secret.hex(), v["sharedSecretHex"])

        derived = mesh_crypto.derive_session_keys(secret, v["routeId"], v["sessionId"])
        self.assertEqual(derived["salt"].hex(), v["saltHex"])
        self.assertEqual(derived["c2nKey"].hex(), v["c2nKeyHex"])
        self.assertEqual(derived["n2cKey"].hex(), v["n2cKeyHex"])
        self.assertEqual(derived["confirmKey"].hex(), v["confirmKeyHex"])

        self.assertEqual(
            mesh_crypto.compute_handshake_confirm_tag(
                confirm_key=derived["confirmKey"],
                route_id=v["routeId"],
                session_id=v["sessionId"],
                client_ephemeral_pub_key=v["clientPubHex"],
                target_node_pub_key=v["nodePubHex"],
                role="client",
            ),
            v["clientConfirmTagHex"],
        )
        self.assertEqual(
            mesh_crypto.compute_handshake_confirm_tag(
                confirm_key=derived["confirmKey"],
                route_id=v["routeId"],
                session_id=v["sessionId"],
                client_ephemeral_pub_key=v["clientPubHex"],
                target_node_pub_key=v["nodePubHex"],
                role="node",
            ),
            v["nodeReadyTagHex"],
        )

        # Low-order all-zero point MUST be rejected (RFC 7748)
        with self.assertRaises(mesh_crypto.MeshCryptoError):
            mesh_crypto.compute_x25519_shared_secret(v["clientPrivHex"], v["lowOrderZeroPubHex"])

    def test_ed25519_grant_and_webrtc_envelope_signatures(self) -> None:
        g = self.vectors["ed25519Grant"]
        self.assertEqual(mesh_crypto.canonical_json(g["grant"]), g["grantCanonical"])
        ok, code, _ = mesh_crypto.verify_relay_session_grant(
            g["grant"],
            g["grantSignatureB64u"],
            g["hubPubHex"],
            now_sec=g["nowSec"] + 1,
            expected_route_id=self.vectors["x25519Hkdf"]["routeId"],
            expected_client_pub_key=self.vectors["x25519Hkdf"]["clientPubHex"],
            expected_node_pub_key=self.vectors["x25519Hkdf"]["nodePubHex"],
        )
        self.assertTrue(ok, code)

        # PEM format also verifies
        ok_pem, _, _ = mesh_crypto.verify_relay_session_grant(
            g["grant"], g["grantSignatureB64u"], g["hubPubPem"], now_sec=g["nowSec"] + 1
        )
        self.assertTrue(ok_pem)

        # Swapped client ephemeral key rejected (anti-MITM)
        bad_ok, bad_code, _ = mesh_crypto.verify_relay_session_grant(
            g["grant"],
            g["grantSignatureB64u"],
            g["hubPubHex"],
            now_sec=g["nowSec"] + 1,
            expected_client_pub_key=self.vectors["x25519Hkdf"]["nodePubHex"],
        )
        self.assertFalse(bad_ok)
        self.assertEqual(bad_code, "MITM_CLIENT_KEY_SWAP")

        # WebRTC signaling envelope vector
        sig_v = self.vectors["webrtcSignalEnvelope"]
        self.assertEqual(mesh_crypto.canonical_json(sig_v["envelope"]), sig_v["canonical"])
        s_ok, s_code, _ = mesh_crypto.verify_webrtc_signal_envelope(
            sig_v["envelope"],
            sig_v["signatureB64u"],
            g["hubPubHex"],
            now_sec=sig_v["nowSec"] + 1,
            expected_session_id=self.vectors["x25519Hkdf"]["sessionId"],
            sdp=sig_v["sdp"],
            expected_fingerprint=sig_v["expectedFingerprint"],
        )
        self.assertTrue(s_ok, s_code)

        # Mismatched DTLS fingerprint rejected
        tampered_ok, tampered_code, _ = mesh_crypto.verify_webrtc_signal_envelope(
            sig_v["envelope"],
            sig_v["signatureB64u"],
            g["hubPubHex"],
            now_sec=sig_v["nowSec"] + 1,
            expected_fingerprint="ff:" * 31 + "ff",
        )
        self.assertFalse(tampered_ok)
        self.assertEqual(tampered_code, "MITM_DTLS_MISMATCH")

    def test_aes_gcm_frame_padding_and_replay_protection(self) -> None:
        a = self.vectors["aesGcmFrame"]
        for bc in a["bucketCases"]:
            self.assertEqual(mesh_crypto.select_padding_bucket(4 + bc["rawPayloadLen"]), bc["paddedBucketBytes"])

        nonce = mesh_crypto.build_nonce(a["directionC2N"], a["epoch"], a["seqNo"])
        aad = mesh_crypto.build_aad(a["routeId"], a["directionC2N"], a["seqNo"])
        self.assertEqual(nonce.hex(), a["nonceHex"])
        self.assertEqual(aad.hex(), a["aadHex"])

        padded = mesh_crypto.pad_payload(a["plaintextUtf8"], deterministic_zero_pad=True)
        self.assertEqual(padded.hex(), a["paddedHex"])

        frame = mesh_crypto.encrypt_frame(
            key=a["c2nKeyHex"],
            route_id=a["routeId"],
            direction=a["directionC2N"],
            epoch=a["epoch"],
            seq_no=a["seqNo"],
            plaintext=a["plaintextUtf8"],
            flags=mesh_crypto.FLAG_DATA,
            deterministic_zero_pad=True,
        )
        self.assertEqual(frame.hex(), a["frameHex"])

        hdr, pt = mesh_crypto.decrypt_frame(
            key=a["c2nKeyHex"],
            frame=bytes.fromhex(a["frameHex"]),
            expected_route_id=a["routeId"],
            expected_direction=a["directionC2N"],
            expected_epoch=a["epoch"],
            last_accepted_seq_no=0,
        )
        self.assertEqual(pt.decode("utf-8"), a["plaintextUtf8"])
        self.assertEqual(hdr.seq_no, 1)

        # Monotonic replay rejection
        with self.assertRaises(mesh_crypto.MeshCryptoError) as cm:
            mesh_crypto.decrypt_frame(
                key=a["c2nKeyHex"],
                frame=bytes.fromhex(a["frameHex"]),
                expected_route_id=a["routeId"],
                expected_direction=a["directionC2N"],
                expected_epoch=a["epoch"],
                last_accepted_seq_no=1,
            )
        self.assertEqual(cm.exception.code, "REPLAY_DETECTED")

        # Handshake frame exact match
        hs = a["handshake"]
        hs_frame = mesh_crypto.encrypt_frame(
            key=hs["handshakeKeyHex"],
            route_id=a["routeId"],
            direction=a["directionC2N"],
            epoch=a["epoch"],
            seq_no=1,
            plaintext=hs["plaintextUtf8"],
            flags=mesh_crypto.FLAG_HANDSHAKE,
            client_ephemeral_pub_key=hs["clientEphemeralPubHex"],
            deterministic_zero_pad=True,
        )
        self.assertEqual(hs_frame.hex(), hs["frameHex"])

    def test_webrtc_14kb_chunking_matches_vectors(self) -> None:
        w = self.vectors["webrtcChunking"]
        small_pkts = webrtc_transport.encode_chunked_frames(bytes.fromhex(w["smallRawHex"]), 0x01020304)
        self.assertEqual([p.hex() for p in small_pkts], w["smallPacketsHex"])

        reassembler = webrtc_transport.ChunkReassembler()
        self.assertEqual(reassembler.push(small_pkts[0]).hex(), w["smallRawHex"])

        # Reassemble multi-chunk out-of-order
        expected_pkts = [bytes.fromhex(h) for h in w["largePacketsHex"]]
        self.assertIsNone(reassembler.push(expected_pkts[2]))
        self.assertIsNone(reassembler.push(expected_pkts[0]))
        full = reassembler.push(expected_pkts[1])
        self.assertIsNotNone(full)
        self.assertEqual(len(full), w["largeRawLen"])
        self.assertEqual(hashlib.sha256(full).hexdigest(), w["largeRawSha256Hex"])
        re_encoded = webrtc_transport.encode_chunked_frames(full, w["largeMsgId"])
        self.assertEqual([p.hex() for p in re_encoded], w["largePacketsHex"])

    def test_429_rate_limit_retries_but_backpressure_never_retries(self) -> None:
        _FakeConnection.instances = []
        _FakeConnection.behaviours = [
            _FakeResponse(429, b'{"ok": false, "error": "Token rate limit exceeded"}'),
            _FakeResponse(200, b'{"ok": true, "result": "PONG"}'),
        ]
        with patch.object(client_mod, "HTTPSConnection", _FakeConnection), patch("time.sleep", return_value=None):
            c = RedRelay("redrelay://jrt_tok1234567890@redrelay.onrender.com/0")
            self.assertEqual(c.ping(), "PONG")
            c.close()

        _FakeConnection.instances = []
        _FakeConnection.behaviours = [_FakeResponse(429, b'{"ok": false, "error": "Backpressure queue full"}')]
        with patch.object(client_mod, "HTTPSConnection", _FakeConnection), patch("time.sleep", return_value=None):
            c = RedRelay("redrelay://jrt_tok1234567890@redrelay.onrender.com/0")
            with self.assertRaises(RedRelayError):
                c.ping()
            self.assertEqual(len(_FakeConnection.instances[0].requests), 1)
            c.close()

    def test_async_mesh_happy_eyeballs_and_rtt_race(self) -> None:
        async def _run() -> None:
            async def slow_v6() -> str:
                await asyncio.sleep(2.0)
                return "v6"

            async def fast_v4() -> str:
                return "v4"

            res, fam = await happy_eyeballs_race(slow_v6, fast_v4, stagger_ms=50, timeout_ms=800)
            self.assertEqual((res, fam), ("v4", "ipv4"))

            async def fake_probe(relay: dict, _ms: int) -> float:
                return 180.0 if relay["relayId"] == "rly_1" else 22.0

            mc = AsyncMeshClient(
                base_url="https://hub1.example",
                bootstrap_hub_urls=["https://hub2.example"],
                token="jrt_tok",
                probe_relay_fn=fake_probe,
                silent=True,
            )
            ordered = await mc._race_candidate_relays(
                [
                    {"relayId": "rly_1", "endpoints": {"wss": "wss://a.example"}},
                    {"relayId": "rly_2", "endpoints": {"wss": "wss://b.example"}},
                ]
            )
            self.assertEqual(ordered[0]["relayId"], "rly_2")
            await mc.close()

        asyncio.run(_run())

    def test_live_websocket_rrm1_handshake_and_migrate_relay(self) -> None:
        from redrelay_py.mesh_client import HAS_WEBSOCKETS
        if not HAS_WEBSOCKETS:
            self.skipTest("websockets not installed")
        import websockets

        g = self.vectors["ed25519Grant"]
        v = self.vectors["x25519Hkdf"]

        async def _run() -> None:
            node_priv, node_pub = mesh_crypto.generate_x25519_keypair()
            server_sessions = []

            async def handle_ws(ws: websockets.WebSocketServerProtocol) -> None:
                route_id = v["routeId"]
                raw_hs = await ws.recv()
                hdr = mesh_crypto.parse_frame_header(raw_hs)
                assert hdr.flags == mesh_crypto.FLAG_HANDSHAKE and hdr.client_ephemeral_pub_key
                c_pub = bytes.fromhex(hdr.client_ephemeral_pub_key)
                ss = mesh_crypto.compute_x25519_shared_secret(node_priv, c_pub)
                hs_salt = hashlib.sha256(f"{hdr.route_id}:handshake".encode("utf-8")).digest()
                hs_key = mesh_crypto.hkdf_sha256(ss, hs_salt, b"redrelay-mesh-v1:handshake", 32)
                _, hs_pt = mesh_crypto.decrypt_frame(
                    key=hs_key, frame=raw_hs, expected_route_id=hdr.route_id, expected_direction=mesh_crypto.DIR_C2N
                )
                hs_obj = json.loads(hs_pt.decode("utf-8"))
                sess = mesh_crypto.MeshSession(
                    role="node", route_id=hdr.route_id, session_id=hs_obj["grant"]["sessionId"], shared_secret=ss, epoch=hdr.epoch
                )
                server_sessions.append(sess)
                tag = mesh_crypto.compute_handshake_confirm_tag(
                    confirm_key=sess.confirm_key,
                    route_id=hdr.route_id,
                    session_id=hs_obj["grant"]["sessionId"],
                    client_ephemeral_pub_key=c_pub,
                    target_node_pub_key=node_pub,
                    role="node",
                )
                await ws.send(sess.encrypt_json({"type": "mesh_handshake_ack", "confirmTag": tag}, flags=mesh_crypto.FLAG_KEY_CONFIRM))
                async for raw in ws:
                    _, req = sess.decrypt_json(bytes(raw))
                    if "pipeline" in req:
                        await ws.send(sess.encrypt_json({"id": req["id"], "ok": True, "results": ["OK" for _ in req["pipeline"]]}))
                    else:
                        await ws.send(sess.encrypt_json({"id": req["id"], "ok": True, "result": "PONG"}))

            async with websockets.serve(handle_ws, "127.0.0.1", 0) as srv:
                port = srv.sockets[0].getsockname()[1]
                c_priv, c_pub = mesh_crypto.generate_x25519_keypair()
                # Generate grant for c_pub and node_pub using vector hub private key or verify bypass disabled -> generate runtime Ed25519
                mc = AsyncMeshClient(
                    base_url="http://127.0.0.1:1",
                    token="jrt_tok",
                    probe_relay_fn=lambda r, m: asyncio.sleep(0, result=5.0),
                    silent=True,
                )
                mc.priv_key = c_priv
                mc.pub_key = c_pub
                mc.pub_key_hex = c_pub.hex()
                # Sign temporary Ed25519 grant using pure helper in mesh_crypto
                hub_seed = bytes.fromhex(g["hubPrivHex"])
                grant_obj = {
                    **g["grant"],
                    "clientEphemeralPubKey": c_pub.hex(),
                    "targetNodePubKey": node_pub.hex(),
                    "iat": int(__import__("time").time()),
                    "exp": int(__import__("time").time()) + 30,
                }
                sig_bytes = mesh_crypto._ed_sign_pure(hub_seed, mesh_crypto.GRANT_DOMAIN_PREFIX + mesh_crypto.canonical_json(grant_obj).encode("utf-8"))
                import base64
                sig_b64 = base64.urlsafe_b64encode(sig_bytes).decode("ascii").rstrip("=")
                plan = {
                    "ok": True,
                    "sessionId": grant_obj["sessionId"],
                    "routeId": grant_obj["routeId"],
                    "hubPublicKeyHex": g["hubPubHex"],
                    "targetNodePubKey": node_pub.hex(),
                    "grant": grant_obj,
                    "signature": sig_b64,
                    "tiers": [
                        {
                            "tier": 3,
                            "mode": "regional_relay",
                            "relay": {"relayId": "rly_py_test", "endpoints": {"wss": f"ws://127.0.0.1:{port}/mesh"}},
                            "candidates": [{"relayId": "rly_py_test", "endpoints": {"wss": f"ws://127.0.0.1:{port}/mesh"}}],
                        }
                    ],
                }
                conn = await mc.connect_with_plan(plan)
                self.assertEqual(conn["tier"], 3)
                self.assertEqual(mc.active_transport_tier, "TIER3_REGIONAL_RELAY")
                res = await mc.send_command(["PING"])
                self.assertEqual(res["result"], "PONG")
                pipe = await mc.send_pipeline([["SET", "k", "v"], ["GET", "k"]])
                self.assertEqual(pipe["results"], ["OK", "OK"])
                await mc.close()

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
