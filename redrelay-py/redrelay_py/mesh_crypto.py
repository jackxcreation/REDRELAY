"""RedRelay Zero-Trust Mesh Cryptography Module (RRM1) for Python.

Byte-for-byte compatible with central-hub/src/mesh-crypto.js,
redrelay-sdk/src/mesh-crypto.js, and MeshCrypto.kt.

Uses OpenSSL bindings from ``cryptography`` when installed, with a compact
standard-library fallback so pure-Python conformance tests also pass cleanly.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import struct
from dataclasses import dataclass
from typing import Any, Dict, Optional, Sequence, Tuple, Union

try:
    from cryptography.hazmat.primitives import serialization as _crypto_ser  # type: ignore
    from cryptography.hazmat.primitives.asymmetric import ed25519 as _crypto_ed  # type: ignore
    from cryptography.hazmat.primitives.asymmetric import x25519 as _crypto_x  # type: ignore
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM as _CryptoAESGCM  # type: ignore
    HAS_CRYPTOGRAPHY = True
except Exception:  # pragma: no cover - fallback active when cryptography wheel absent
    HAS_CRYPTOGRAPHY = False

MAGIC = b"RRM1"
VERSION = 0x01

FLAG_DATA = 0x01
FLAG_HANDSHAKE = 0x02
FLAG_KEY_CONFIRM = 0x03
FLAG_CLOSE = 0x04

DIR_C2N = 0x01
DIR_N2C = 0x02

HEADER_BYTES = 50
X25519_KEY_BYTES = 32
ROUTE_ID_BYTES = 16
TAG_BYTES = 16
NONCE_BYTES = 12

PADDING_BUCKETS = (256, 1024, 4096, 16384)
LARGE_FRAME_STEP = 4096
MAX_FRAME_PLAINTEXT_BYTES = 2 * 1024 * 1024
MAX_WIRE_FRAME_BYTES = HEADER_BYTES + X25519_KEY_BYTES + MAX_FRAME_PLAINTEXT_BYTES + LARGE_FRAME_STEP

GRANT_DOMAIN_PREFIX = b"REDRELAY-MESH-GRANT-V1\n"
WEBRTC_SIGNAL_DOMAIN_PREFIX = b"REDRELAY-WEBRTC-SIGNAL-V1\n"
WEBRTC_SIGNAL_TTL_SEC = 15
DEFAULT_GRANT_ISSUER = "redrelay-hub"
DEFAULT_GRANT_AUDIENCE = "redrelay-mesh"
DEFAULT_GRANT_TTL_SEC = 30
MAX_GRANT_TTL_SEC = 30

ZERO_32 = b"\x00" * 32


class MeshCryptoError(RuntimeError):
    def __init__(self, message: str, code: str = "MESH_CRYPTO_ERROR") -> None:
        super().__init__(message)
        self.code = code


# ---------------------------------------------------------------------------
# Compact RFC 7748 / RFC 8032 / NIST SP 800-38D pure-Python fallback
# (Used ONLY when the ``cryptography`` package is not installed.)
# ---------------------------------------------------------------------------
_P25519 = (1 << 255) - 19
_A24 = 121665


def _x25519_cswap(swap: int, x2: int, x3: int) -> Tuple[int, int]:
    dummy = swap * (x2 ^ x3)
    return x2 ^ dummy, x3 ^ dummy


def _x25519_scalarmult(k_bytes: bytes, u_bytes: bytes) -> bytes:
    k_list = list(k_bytes)
    k_list[0] &= 248
    k_list[31] = (k_list[31] & 127) | 64
    k = int.from_bytes(bytes(k_list), "little")
    u_list = list(u_bytes)
    u_list[31] &= 127
    u = int.from_bytes(bytes(u_list), "little") % _P25519

    x1 = u
    x2, z2 = 1, 0
    x3, z3 = u, 1
    swap = 0
    for t in range(254, -1, -1):
        kt = (k >> t) & 1
        swap ^= kt
        x2, x3 = _x25519_cswap(swap, x2, x3)
        z2, z3 = _x25519_cswap(swap, z2, z3)
        swap = kt

        a = (x2 + z2) % _P25519
        aa = (a * a) % _P25519
        b = (x2 - z2) % _P25519
        bb = (b * b) % _P25519
        e = (aa - bb) % _P25519
        c = (x3 + z3) % _P25519
        d = (x3 - z3) % _P25519
        da = (d * a) % _P25519
        cb = (c * b) % _P25519
        x3 = pow((da + cb) % _P25519, 2, _P25519)
        z3 = (x1 * pow((da - cb) % _P25519, 2, _P25519)) % _P25519
        x2 = (aa * bb) % _P25519
        z2 = (e * (aa + _A24 * e)) % _P25519

    x2, _ = _x25519_cswap(swap, x2, x3)
    z2, _ = _x25519_cswap(swap, z2, z3)
    res = (x2 * pow(z2, _P25519 - 2, _P25519)) % _P25519
    return res.to_bytes(32, "little")


_ED_Q = _P25519
_ED_L = 2**252 + 27742317777372353535851937790883648493
_ED_D = (-121665 * pow(121666, _ED_Q - 2, _ED_Q)) % _ED_Q
_ED_I = pow(2, (_ED_Q - 1) // 4, _ED_Q)


def _ed_xrecover(y: int) -> int:
    xx = (y * y - 1) * pow((_ED_D * y * y + 1) % _ED_Q, _ED_Q - 2, _ED_Q)
    x = pow(xx, (_ED_Q + 3) // 8, _ED_Q)
    if (x * x - xx) % _ED_Q != 0:
        x = (x * _ED_I) % _ED_Q
    if x % 2 != 0:
        x = _ED_Q - x
    return x


_ED_BY = (4 * pow(5, _ED_Q - 2, _ED_Q)) % _ED_Q
_ED_BX = _ed_xrecover(_ED_BY)
_ED_B = (_ED_BX % _ED_Q, _ED_BY % _ED_Q, 1, (_ED_BX * _ED_BY) % _ED_Q)


def _ed_point_add(p: Tuple[int, int, int, int], q: Tuple[int, int, int, int]) -> Tuple[int, int, int, int]:
    a = ((p[1] - p[0]) * (q[1] - q[0])) % _ED_Q
    b = ((p[1] + p[0]) * (q[1] + q[0])) % _ED_Q
    c = (2 * p[3] * q[3] * _ED_D) % _ED_Q
    d = (2 * p[2] * q[2]) % _ED_Q
    e = (b - a) % _ED_Q
    f = (d - c) % _ED_Q
    g = (d + c) % _ED_Q
    h = (b + a) % _ED_Q
    return ((e * f) % _ED_Q, (g * h) % _ED_Q, (f * g) % _ED_Q, (e * h) % _ED_Q)


def _ed_scalarmult(p: Tuple[int, int, int, int], e: int) -> Tuple[int, int, int, int]:
    q = (0, 1, 1, 0)
    cur = p
    while e > 0:
        if e & 1:
            q = _ed_point_add(q, cur)
        cur = _ed_point_add(cur, cur)
        e >>= 1
    return q


def _ed_encode_point(p: Tuple[int, int, int, int]) -> bytes:
    zi = pow(p[2], _ED_Q - 2, _ED_Q)
    x = (p[0] * zi) % _ED_Q
    y = (p[1] * zi) % _ED_Q
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _ed_decode_point(s: bytes) -> Optional[Tuple[int, int, int, int]]:
    if len(s) != 32:
        return None
    unclamped = int.from_bytes(s, "little")
    y = unclamped & ((1 << 255) - 1)
    if y >= _ED_Q:
        return None
    sign = (unclamped >> 255) & 1
    u = (y * y - 1) % _ED_Q
    v = (_ED_D * y * y + 1) % _ED_Q
    # Compute sqrt(u/v) via v^3 * u * (u * v^7)^((q-5)/8) mod q
    v3 = pow(v, 3, _ED_Q)
    v7 = pow(v, 7, _ED_Q)
    x = (u * v3 * pow((u * v7) % _ED_Q, (_ED_Q - 5) // 8, _ED_Q)) % _ED_Q
    if (v * x * x) % _ED_Q != u:
        x = (x * _ED_I) % _ED_Q
        if (v * x * x) % _ED_Q != u:
            return None
    if x == 0 and sign == 1:
        return None
    if (x & 1) != sign:
        x = _ED_Q - x
    return (x, y, 1, (x * y) % _ED_Q)


def _ed_verify_pure(pub_bytes: bytes, msg: bytes, sig: bytes) -> bool:
    if len(pub_bytes) != 32 or len(sig) != 64:
        return False
    a_pt = _ed_decode_point(pub_bytes)
    r_pt = _ed_decode_point(sig[:32])
    s_int = int.from_bytes(sig[32:], "little")
    if a_pt is None or r_pt is None or s_int >= _ED_L:
        return False
    h = int.from_bytes(hashlib.sha512(sig[:32] + pub_bytes + msg).digest(), "little") % _ED_L
    left = _ed_scalarmult(_ED_B, s_int)
    right = _ed_point_add(r_pt, _ed_scalarmult(a_pt, h))
    return _ed_encode_point(left) == _ed_encode_point(right)


def _ed_sign_pure(priv_seed: bytes, msg: bytes) -> bytes:
    h = hashlib.sha512(priv_seed).digest()
    a_bytes = bytearray(h[:32])
    a_bytes[0] &= 248
    a_bytes[31] = (a_bytes[31] & 63) | 64
    a = int.from_bytes(a_bytes, "little")
    pub = _ed_encode_point(_ed_scalarmult(_ED_B, a))
    r = int.from_bytes(hashlib.sha512(h[32:] + msg).digest(), "little") % _ED_L
    r_bytes = _ed_encode_point(_ed_scalarmult(_ED_B, r))
    k = int.from_bytes(hashlib.sha512(r_bytes + pub + msg).digest(), "little") % _ED_L
    s = (r + k * a) % _ED_L
    return r_bytes + s.to_bytes(32, "little")


# Pure-Python AES-256 + GCM fallback (FIPS 197 + NIST SP 800-38D)
_AES_SBOX = (
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
)
_AES_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40)


def _xtime(a: int) -> int:
    return ((a << 1) ^ 0x1B) & 0xFF if (a & 0x80) else (a << 1)


def _aes256_key_expansion(key: bytes) -> list[list[int]]:
    w = [list(key[i * 4 : i * 4 + 4]) for i in range(8)]
    for i in range(8, 60):
        t = list(w[i - 1])
        if i % 8 == 0:
            t = [_AES_SBOX[t[1]] ^ _AES_RCON[i // 8 - 1], _AES_SBOX[t[2]], _AES_SBOX[t[3]], _AES_SBOX[t[0]]]
        elif i % 8 == 4:
            t = [_AES_SBOX[x] for x in t]
        w.append([w[i - 8][j] ^ t[j] for j in range(4)])
    return [sum(w[r * 4 : r * 4 + 4], []) for r in range(15)]


def _aes256_encrypt_block(rk: list[list[int]], block: bytes) -> bytes:
    s = [block[i] ^ rk[0][i] for i in range(16)]
    for rnd in range(1, 15):
        s = [_AES_SBOX[b] for b in s]
        # ShiftRows (column-major state)
        s = [
            s[0], s[5], s[10], s[15],
            s[4], s[9], s[14], s[3],
            s[8], s[13], s[2], s[7],
            s[12], s[1], s[6], s[11],
        ]
        if rnd < 14:
            ns = []
            for c in range(4):
                a0, a1, a2, a3 = s[c * 4 : c * 4 + 4]
                t = a0 ^ a1 ^ a2 ^ a3
                ns.extend([
                    a0 ^ t ^ _xtime(a0 ^ a1),
                    a1 ^ t ^ _xtime(a1 ^ a2),
                    a2 ^ t ^ _xtime(a2 ^ a3),
                    a3 ^ t ^ _xtime(a3 ^ a0),
                ])
            s = ns
        rk_r = rk[rnd]
        s = [s[i] ^ rk_r[i] for i in range(16)]
    return bytes(s)


def _gf_mult(x: int, y: int) -> int:
    z = 0
    v = y
    for i in range(127, -1, -1):
        if (x >> i) & 1:
            z ^= v
        lsb = v & 1
        v >>= 1
        if lsb:
            v ^= 0xE1 << 120
    return z


def _ghash(h_int: int, aad: bytes, ct: bytes) -> bytes:
    y = 0
    for block_src in (aad, ct):
        for off in range(0, len(block_src), 16):
            blk = block_src[off : off + 16]
            if len(blk) < 16:
                blk = blk + b"\x00" * (16 - len(blk))
            y = _gf_mult(y ^ int.from_bytes(blk, "big"), h_int)
    len_blk = struct.pack(">QQ", len(aad) * 8, len(ct) * 8)
    y = _gf_mult(y ^ int.from_bytes(len_blk, "big"), h_int)
    return y.to_bytes(16, "big")


def _gcm_ctr(rk: list[list[int]], j0: bytes, data: bytes) -> bytes:
    out = bytearray(len(data))
    ctr_prefix = j0[:12]
    ctr = int.from_bytes(j0[12:], "big")
    for off in range(0, len(data), 16):
        ctr = (ctr + 1) & 0xFFFFFFFF
        ks = _aes256_encrypt_block(rk, ctr_prefix + ctr.to_bytes(4, "big"))
        chunk = data[off : off + 16]
        for i in range(len(chunk)):
            out[off + i] = chunk[i] ^ ks[i]
    return bytes(out)


def _aes_gcm_encrypt_pure(key: bytes, nonce: bytes, pt: bytes, aad: bytes) -> Tuple[bytes, bytes]:
    rk = _aes256_key_expansion(key)
    h_int = int.from_bytes(_aes256_encrypt_block(rk, b"\x00" * 16), "big")
    j0 = nonce + b"\x00\x00\x00\x01"
    ct = _gcm_ctr(rk, j0, pt)
    s = _ghash(h_int, aad, ct)
    t0 = _aes256_encrypt_block(rk, j0)
    tag = bytes(a ^ b for a, b in zip(s, t0))
    return ct, tag


def _aes_gcm_decrypt_pure(key: bytes, nonce: bytes, ct: bytes, tag: bytes, aad: bytes) -> bytes:
    rk = _aes256_key_expansion(key)
    h_int = int.from_bytes(_aes256_encrypt_block(rk, b"\x00" * 16), "big")
    j0 = nonce + b"\x00\x00\x00\x01"
    s = _ghash(h_int, aad, ct)
    t0 = _aes256_encrypt_block(rk, j0)
    expected_tag = bytes(a ^ b for a, b in zip(s, t0))
    if not hmac.compare_digest(expected_tag, tag):
        raise MeshCryptoError("AES-256-GCM authentication failed (tampered or forged frame)", code="GCM_AUTH_FAIL")
    return _gcm_ctr(rk, j0, ct)


# ---------------------------------------------------------------------------
# Helpers & Key Operations
# ---------------------------------------------------------------------------
def direction_to_byte(direction: Union[int, str]) -> int:
    if direction in (DIR_C2N, "c2n", "client->node"):
        return DIR_C2N
    if direction in (DIR_N2C, "n2c", "node->client"):
        return DIR_N2C
    raise ValueError(f"Invalid mesh direction: {direction!r}")


def direction_to_label(direction: Union[int, str]) -> str:
    return "c2n" if direction_to_byte(direction) == DIR_C2N else "n2c"


def canonicalize_value(val: Any) -> Any:
    if val is None or isinstance(val, (bool, int, float, str)):
        return val
    if isinstance(val, (list, tuple)):
        return [canonicalize_value(x) for x in val]
    if isinstance(val, dict):
        return {str(k): canonicalize_value(val[k]) for k in sorted(val.keys()) if val[k] is not None}
    return val


def canonical_json(obj: Any) -> str:
    return json.dumps(canonicalize_value(obj), separators=(",", ":"), ensure_ascii=False)


def decode_raw32(val: Union[bytes, bytearray, str], label: str = "key") -> bytes:
    if isinstance(val, (bytes, bytearray)):
        if len(val) != 32:
            raise ValueError(f"{label} must be 32 bytes")
        return bytes(val)
    s = str(val or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{64}", s):
        return bytes.fromhex(s)
    for padded in (s + "=" * ((4 - len(s) % 4) % 4), s):
        try:
            b = base64.urlsafe_b64decode(padded.encode("ascii"))
            if len(b) == 32:
                return b
        except Exception:
            pass
    raise ValueError(f"{label} must be a 32-byte key (hex or base64url)")


def normalize_route_id_bytes(route_id: Union[bytes, bytearray, str]) -> bytes:
    if isinstance(route_id, (bytes, bytearray)):
        if len(route_id) != ROUTE_ID_BYTES:
            raise ValueError("routeId must be 16 bytes")
        return bytes(route_id)
    s = str(route_id or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]{32}", s):
        raise ValueError("routeId must be 32 lowercase hex chars (16 bytes)")
    return bytes.fromhex(s)


def generate_x25519_keypair() -> Tuple[bytes, bytes]:
    if HAS_CRYPTOGRAPHY:
        priv = _crypto_x.X25519PrivateKey.generate()
        raw_priv = priv.private_bytes(
            encoding=_crypto_ser.Encoding.Raw,
            format=_crypto_ser.PrivateFormat.Raw,
            encryption_algorithm=_crypto_ser.NoEncryption(),
        )
        raw_pub = priv.public_key().public_bytes(
            encoding=_crypto_ser.Encoding.Raw,
            format=_crypto_ser.PublicFormat.Raw,
        )
        return raw_priv, raw_pub
    raw_priv = os.urandom(32)
    return raw_priv, x25519_public_from_private(raw_priv)


def x25519_public_from_private(raw_priv_input: Union[bytes, str]) -> bytes:
    raw_priv = decode_raw32(raw_priv_input, "x25519 privateKey")
    if HAS_CRYPTOGRAPHY:
        priv = _crypto_x.X25519PrivateKey.from_private_bytes(raw_priv)
        return priv.public_key().public_bytes(
            encoding=_crypto_ser.Encoding.Raw,
            format=_crypto_ser.PublicFormat.Raw,
        )
    return _x25519_scalarmult(raw_priv, (9).to_bytes(32, "little"))


def compute_x25519_shared_secret(raw_priv_input: Union[bytes, str], raw_peer_pub_input: Union[bytes, str]) -> bytes:
    raw_priv = decode_raw32(raw_priv_input, "x25519 privateKey")
    raw_peer_pub = decode_raw32(raw_peer_pub_input, "x25519 peerPublicKey")
    if HAS_CRYPTOGRAPHY:
        try:
            priv = _crypto_x.X25519PrivateKey.from_private_bytes(raw_priv)
            peer = _crypto_x.X25519PublicKey.from_public_bytes(raw_peer_pub)
            secret = priv.exchange(peer)
        except ValueError as exc:
            raise MeshCryptoError("Invalid X25519 shared secret (all-zero low-order point rejected)", code="ALL_ZERO_SECRET") from exc
    else:
        secret = _x25519_scalarmult(raw_priv, raw_peer_pub)
    if len(secret) != 32 or hmac.compare_digest(secret, ZERO_32):
        raise MeshCryptoError("Invalid X25519 shared secret (all-zero low-order point rejected)", code="ALL_ZERO_SECRET")
    return secret


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    prk = hmac.new(salt or b"\x00" * 32, ikm, hashlib.sha256).digest()
    t = b""
    okm = bytearray()
    counter = 1
    while len(okm) < length:
        t = hmac.new(prk, t + info + bytes((counter,)), hashlib.sha256).digest()
        okm.extend(t)
        counter += 1
    return bytes(okm[:length])


def derive_session_keys(shared_secret: Union[bytes, str], route_id: Union[bytes, str], session_id: str) -> Dict[str, Any]:
    ss = decode_raw32(shared_secret, "sharedSecret")
    if hmac.compare_digest(ss, ZERO_32):
        raise MeshCryptoError("All-zero shared secret rejected", code="ALL_ZERO_SECRET")
    route_hex = normalize_route_id_bytes(route_id).hex()
    sid = str(session_id or "").strip()
    if not sid:
        raise ValueError("sessionId is required for key derivation")
    salt = hashlib.sha256(f"{route_hex}:{sid}".encode("utf-8")).digest()
    return {
        "routeId": route_hex,
        "sessionId": sid,
        "salt": salt,
        "c2nKey": hkdf_sha256(ss, salt, b"redrelay-mesh-v1:client->node", 32),
        "n2cKey": hkdf_sha256(ss, salt, b"redrelay-mesh-v1:node->client", 32),
        "confirmKey": hkdf_sha256(ss, salt, b"redrelay-mesh-v1:key-confirm", 32),
    }


def compute_handshake_confirm_tag(
    *,
    confirm_key: Union[bytes, str],
    route_id: Union[bytes, str],
    session_id: str,
    client_ephemeral_pub_key: Union[bytes, str],
    target_node_pub_key: Union[bytes, str],
    role: str,
) -> str:
    ck = decode_raw32(confirm_key, "confirmKey")
    route_hex = normalize_route_id_bytes(route_id).hex()
    c_hex = decode_raw32(client_ephemeral_pub_key, "clientEphemeralPubKey").hex()
    n_hex = decode_raw32(target_node_pub_key, "targetNodePubKey").hex()
    label = "client-confirm" if role == "client" else "node-ready"
    msg = f"{label}:{route_hex}:{session_id}:{c_hex}:{n_hex}".encode("utf-8")
    return hmac.new(ck, msg, hashlib.sha256).hexdigest()


def verify_handshake_confirm_tag(expected_hex: str, **params: Any) -> bool:
    if not isinstance(expected_hex, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", expected_hex):
        return False
    actual = compute_handshake_confirm_tag(**params)
    return hmac.compare_digest(actual.lower(), expected_hex.lower())


def load_ed25519_public_key_raw(key_input: Union[bytes, str]) -> Optional[bytes]:
    if isinstance(key_input, (bytes, bytearray)):
        return bytes(key_input) if len(key_input) == 32 else None
    s = str(key_input or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{64}", s):
        return bytes.fromhex(s)
    if "-----BEGIN" in s:
        pem = s.replace("\\n", "\n")
        if HAS_CRYPTOGRAPHY:
            pub = _crypto_ser.load_pem_public_key(pem.encode("utf-8"))
            if isinstance(pub, _crypto_ed.Ed25519PublicKey):
                return pub.public_bytes(_crypto_ser.Encoding.Raw, _crypto_ser.PublicFormat.Raw)
            return None
        lines = [ln.strip() for ln in pem.splitlines() if ln.strip() and not ln.strip().startswith("-----")]
        der = base64.b64decode("".join(lines))
        if len(der) >= 32:
            return der[-32:]
    return None


def verify_ed25519_signature(pub_key_input: Union[bytes, str], message: bytes, signature_b64u: str) -> bool:
    pub_raw = load_ed25519_public_key_raw(pub_key_input)
    if not pub_raw or not isinstance(signature_b64u, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", signature_b64u):
        return False
    try:
        sig = base64.urlsafe_b64decode(signature_b64u + "=" * ((4 - len(signature_b64u) % 4) % 4))
    except Exception:
        return False
    if len(sig) != 64:
        return False
    if HAS_CRYPTOGRAPHY:
        try:
            pub = _crypto_ed.Ed25519PublicKey.from_public_bytes(pub_raw)
            pub.verify(sig, message)
            return True
        except Exception:
            return False
    return _ed_verify_pure(pub_raw, message, sig)


def normalize_dtls_fingerprint(raw: Optional[str]) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    cleaned = re.sub(r"^sha-256\s+", "", raw.strip(), flags=re.IGNORECASE).lower()
    if not re.fullmatch(r"(?:[0-9a-f]{2}:){31}[0-9a-f]{2}", cleaned):
        return ""
    return cleaned


def extract_dtls_fingerprint_from_sdp(sdp: Optional[str]) -> str:
    if not isinstance(sdp, str) or not sdp:
        return ""
    m = re.search(r"^a=fingerprint:sha-256\s+([0-9a-fA-F:]{95})\s*$", sdp, flags=re.MULTILINE)
    return normalize_dtls_fingerprint(m.group(1)) if m else ""


def verify_relay_session_grant(
    grant: Dict[str, Any],
    signature_b64u: str,
    public_key_input: Union[bytes, str],
    *,
    issuer: str = DEFAULT_GRANT_ISSUER,
    audience: str = DEFAULT_GRANT_AUDIENCE,
    expected_route_id: Optional[str] = None,
    expected_client_pub_key: Optional[Union[bytes, str]] = None,
    expected_node_pub_key: Optional[Union[bytes, str]] = None,
    now_sec: Optional[int] = None,
    clock_skew_sec: int = 5,
) -> Tuple[bool, str, str]:
    if not isinstance(grant, dict):
        return False, "GRANT_INVALID", "Grant must be an object"
    if not load_ed25519_public_key_raw(public_key_input):
        return False, "NO_HUB_KEY", "No valid Ed25519 Hub public key configured"
    signing_input = GRANT_DOMAIN_PREFIX + canonical_json(grant).encode("utf-8")
    if not verify_ed25519_signature(public_key_input, signing_input, signature_b64u):
        return False, "MITM_BAD_SIGNATURE", "RelaySessionGrant Ed25519 signature verification failed"
    if issuer and grant.get("iss") != issuer:
        return False, "BAD_ISSUER", "Invalid grant issuer"
    if audience and grant.get("aud") != audience:
        return False, "BAD_AUDIENCE", "Invalid grant audience"
    if not grant.get("sessionId") or not grant.get("routeId") or not grant.get("clientEphemeralPubKey") or not grant.get("targetNodePubKey"):
        return False, "MISSING_BINDING", "Grant missing required cryptographic binding fields"
    import time
    cur_sec = int(now_sec if now_sec is not None else time.time())
    iat = grant.get("iat")
    exp = grant.get("exp")
    if not isinstance(iat, (int, float)) or not isinstance(exp, (int, float)):
        return False, "BAD_TIMESTAMPS", "Grant missing valid iat/exp"
    if cur_sec >= exp + max(0, clock_skew_sec):
        return False, "GRANT_EXPIRED", "RelaySessionGrant expired"
    if iat > cur_sec + max(0, clock_skew_sec):
        return False, "GRANT_NOT_YET_VALID", "RelaySessionGrant not yet valid"
    if exp - iat > MAX_GRANT_TTL_SEC + 5:
        return False, "GRANT_TTL_TOO_LONG", "RelaySessionGrant TTL exceeds maximum allowed 30s"
    if expected_route_id and str(grant["routeId"]).lower() != expected_route_id.lower():
        return False, "MITM_ROUTE_MISMATCH", "Grant routeId mismatch"
    if expected_client_pub_key:
        exp_c = decode_raw32(expected_client_pub_key, "expectedClientPubKey").hex()
        if str(grant["clientEphemeralPubKey"]).lower() != exp_c:
            return False, "MITM_CLIENT_KEY_SWAP", "Client ephemeral public key mismatch (MITM blocked)"
    if expected_node_pub_key:
        exp_n = decode_raw32(expected_node_pub_key, "expectedNodePubKey").hex()
        if str(grant["targetNodePubKey"]).lower() != exp_n:
            return False, "MITM_NODE_KEY_SWAP", "Target node public key mismatch (MITM blocked)"
    return True, "OK", ""


def verify_webrtc_signal_envelope(
    envelope: Dict[str, Any],
    signature_b64u: str,
    public_key_input: Union[bytes, str],
    *,
    expected_session_id: Optional[str] = None,
    sdp: Optional[str] = None,
    expected_fingerprint: Optional[str] = None,
    now_sec: Optional[int] = None,
    clock_skew_sec: int = 2,
) -> Tuple[bool, str, str]:
    if not isinstance(envelope, dict):
        return False, "ENVELOPE_INVALID", "Missing signaling envelope"
    signing_input = WEBRTC_SIGNAL_DOMAIN_PREFIX + canonical_json(envelope).encode("utf-8")
    if not verify_ed25519_signature(public_key_input, signing_input, signature_b64u):
        return False, "MITM_BAD_SIGNAL_SIG", "WebRTC signaling envelope signature failed"
    import time
    cur_sec = int(now_sec if now_sec is not None else time.time())
    exp = envelope.get("exp")
    if not isinstance(exp, (int, float)) or cur_sec > exp + max(0, clock_skew_sec):
        return False, "SIGNAL_EXPIRED", "WebRTC signaling envelope expired"
    if expected_session_id and envelope.get("sessionId") != str(expected_session_id):
        return False, "SESSION_MISMATCH", "Session mismatch"
    if sdp:
        sdp_hash = hashlib.sha256(sdp.encode("utf-8")).hexdigest()
        if envelope.get("sdpSha256") and str(envelope["sdpSha256"]).lower() != sdp_hash:
            return False, "MITM_SDP_TAMPERED", "SDP hash mismatch"
        sdp_fp = extract_dtls_fingerprint_from_sdp(sdp)
        env_fp = str(envelope.get("dtlsFingerprint") or "")
        if env_fp and sdp_fp and env_fp.replace(":", "").lower() != sdp_fp.replace(":", "").lower():
            return False, "MITM_DTLS_MISMATCH", "SDP DTLS fingerprint mismatch"
    if expected_fingerprint:
        exp_fp = normalize_dtls_fingerprint(expected_fingerprint)
        env_fp = str(envelope.get("dtlsFingerprint") or "")
        if not exp_fp or not env_fp or exp_fp.replace(":", "") != env_fp.replace(":", "").lower():
            return False, "MITM_DTLS_MISMATCH", "DTLS fingerprint mismatch"
    return True, "OK", ""


def select_padding_bucket(total_len: int) -> int:
    for b in PADDING_BUCKETS:
        if total_len <= b:
            return b
    return ((total_len + LARGE_FRAME_STEP - 1) // LARGE_FRAME_STEP) * LARGE_FRAME_STEP


def pad_payload(raw_payload: Union[bytes, bytearray, str], *, deterministic_zero_pad: bool = False) -> bytes:
    payload = raw_payload.encode("utf-8") if isinstance(raw_payload, str) else bytes(raw_payload)
    if len(payload) > MAX_FRAME_PLAINTEXT_BYTES:
        raise MeshCryptoError("Mesh plaintext exceeds max frame size", code="FRAME_TOO_LARGE")
    min_len = 4 + len(payload)
    bucket_size = select_padding_bucket(min_len)
    pad_len = bucket_size - min_len
    pad_bytes = (b"\x00" * pad_len) if deterministic_zero_pad else os.urandom(pad_len)
    return struct.pack(">I", len(payload)) + payload + pad_bytes


def unpad_payload(padded: bytes) -> bytes:
    if len(padded) < 4:
        raise MeshCryptoError("Truncated padded mesh payload", code="BAD_PADDING")
    length = struct.unpack(">I", padded[:4])[0]
    if length > MAX_FRAME_PLAINTEXT_BYTES or 4 + length > len(padded):
        raise MeshCryptoError(f"Invalid padded mesh payload length: {length}", code="BAD_PADDING")
    return bytes(padded[4 : 4 + length])


def build_nonce(direction: Union[int, str], epoch: int, seq_no: int) -> bytes:
    dir_byte = direction_to_byte(direction)
    if not isinstance(epoch, int) or epoch < 0 or epoch > 0xFFFFFF:
        raise ValueError("epoch must be integer in 0..16777215")
    if not isinstance(seq_no, int) or seq_no <= 0 or seq_no > 0xFFFFFFFFFFFFFFFF:
        raise ValueError("seqNo must be a positive uint64")
    return bytes([dir_byte, (epoch >> 16) & 0xFF, (epoch >> 8) & 0xFF, epoch & 0xFF]) + struct.pack(">Q", seq_no)


def build_aad(
    route_id: Union[bytes, str],
    direction: Union[int, str],
    seq_no: int,
    client_ephemeral_pub_key_hex: Optional[str] = None,
) -> bytes:
    route_hex = normalize_route_id_bytes(route_id).hex()
    base = f"RRM1|{route_hex}|{direction_to_label(direction)}|{int(seq_no)}"
    if client_ephemeral_pub_key_hex:
        base = f"{base}|{client_ephemeral_pub_key_hex.lower()}"
    return base.encode("utf-8")


@dataclass
class FrameHeader:
    version: int
    flags: int
    route_id: str
    dir_byte: int
    direction: str
    epoch: int
    seq_no: int
    tag: bytes
    client_ephemeral_pub_key: Optional[str]
    ciphertext: bytes


def parse_frame_header(frame: bytes) -> FrameHeader:
    if len(frame) < HEADER_BYTES:
        raise MeshCryptoError(f"Frame too short ({len(frame)} bytes)", code="BAD_FRAME")
    if frame[:4] != MAGIC:
        raise MeshCryptoError("Invalid mesh frame magic", code="BAD_MAGIC")
    version = frame[4]
    if version != VERSION:
        raise MeshCryptoError(f"Unsupported mesh frame version: {version}", code="BAD_VERSION")
    flags = frame[5]
    if flags < FLAG_DATA or flags > FLAG_CLOSE:
        raise MeshCryptoError(f"Invalid mesh frame flags: {flags}", code="BAD_FLAGS")
    route_id = frame[6:22].hex()
    dir_byte = frame[22]
    if dir_byte not in (DIR_C2N, DIR_N2C):
        raise MeshCryptoError(f"Invalid mesh frame direction byte: {dir_byte}", code="BAD_DIRECTION")
    epoch = (frame[23] << 16) | (frame[24] << 8) | frame[25]
    seq_no = struct.unpack(">Q", frame[26:34])[0]
    tag = bytes(frame[34:50])
    client_ephemeral_pub_key = None
    ct_offset = HEADER_BYTES
    if flags == FLAG_HANDSHAKE:
        if len(frame) < HEADER_BYTES + X25519_KEY_BYTES + PADDING_BUCKETS[0]:
            raise MeshCryptoError("Handshake frame truncated", code="TRUNCATED_HANDSHAKE")
        client_ephemeral_pub_key = frame[HEADER_BYTES : HEADER_BYTES + X25519_KEY_BYTES].hex()
        ct_offset = HEADER_BYTES + X25519_KEY_BYTES
    ct = bytes(frame[ct_offset:])
    if not ct:
        raise MeshCryptoError("Empty mesh frame ciphertext", code="EMPTY_CIPHERTEXT")
    return FrameHeader(
        version=version,
        flags=flags,
        route_id=route_id,
        dir_byte=dir_byte,
        direction="c2n" if dir_byte == DIR_C2N else "n2c",
        epoch=epoch,
        seq_no=seq_no,
        tag=tag,
        client_ephemeral_pub_key=client_ephemeral_pub_key,
        ciphertext=ct,
    )


def encrypt_frame(
    *,
    key: Union[bytes, str],
    route_id: Union[bytes, str],
    direction: Union[int, str],
    epoch: int = 1,
    seq_no: int,
    plaintext: Union[bytes, bytearray, str],
    flags: int = FLAG_DATA,
    client_ephemeral_pub_key: Optional[Union[bytes, str]] = None,
    deterministic_zero_pad: bool = False,
) -> bytes:
    key_buf = decode_raw32(key, "AES-256-GCM key")
    route_buf = normalize_route_id_bytes(route_id)
    dir_byte = direction_to_byte(direction)
    ep = int(epoch)
    seq = int(seq_no)
    client_pub_buf = b""
    client_pub_hex = None
    if flags == FLAG_HANDSHAKE:
        if not client_ephemeral_pub_key:
            raise ValueError("client_ephemeral_pub_key required for FLAG_HANDSHAKE")
        client_pub_buf = decode_raw32(client_ephemeral_pub_key, "clientEphemeralPubKey")
        client_pub_hex = client_pub_buf.hex()

    nonce = build_nonce(dir_byte, ep, seq)
    aad = build_aad(route_buf, dir_byte, seq, client_pub_hex)
    padded = pad_payload(plaintext, deterministic_zero_pad=deterministic_zero_pad)

    if HAS_CRYPTOGRAPHY:
        ct_plus_tag = _CryptoAESGCM(key_buf).encrypt(nonce, padded, aad)
        ct, tag = ct_plus_tag[:-TAG_BYTES], ct_plus_tag[-TAG_BYTES:]
    else:
        ct, tag = _aes_gcm_encrypt_pure(key_buf, nonce, padded, aad)

    header = bytearray(HEADER_BYTES)
    header[0:4] = MAGIC
    header[4] = VERSION
    header[5] = flags
    header[6:22] = route_buf
    header[22] = dir_byte
    header[23] = (ep >> 16) & 0xFF
    header[24] = (ep >> 8) & 0xFF
    header[25] = ep & 0xFF
    header[26:34] = struct.pack(">Q", seq)
    header[34:50] = tag
    return bytes(header) + client_pub_buf + ct


def decrypt_frame(
    *,
    key: Union[bytes, str],
    frame: bytes,
    expected_route_id: Optional[str] = None,
    expected_direction: Optional[Union[int, str]] = None,
    expected_epoch: Optional[int] = None,
    last_accepted_seq_no: Optional[int] = None,
) -> Tuple[FrameHeader, bytes]:
    key_buf = decode_raw32(key, "AES-256-GCM key")
    hdr = parse_frame_header(frame)
    if expected_route_id and hdr.route_id.lower() != expected_route_id.lower():
        raise MeshCryptoError("Route ID mismatch", code="ROUTE_MISMATCH")
    if expected_direction is not None and hdr.dir_byte != direction_to_byte(expected_direction):
        raise MeshCryptoError("Direction mismatch", code="DIRECTION_MISMATCH")
    if expected_epoch is not None and hdr.epoch != int(expected_epoch):
        raise MeshCryptoError("Epoch mismatch", code="EPOCH_MISMATCH")
    if last_accepted_seq_no is not None and hdr.seq_no <= int(last_accepted_seq_no):
        raise MeshCryptoError(
            f"Replay/reorder detected: seqNo={hdr.seq_no} <= lastAccepted={last_accepted_seq_no}",
            code="REPLAY_DETECTED",
        )
    nonce = build_nonce(hdr.dir_byte, hdr.epoch, hdr.seq_no)
    aad = build_aad(hdr.route_id, hdr.dir_byte, hdr.seq_no, hdr.client_ephemeral_pub_key)
    try:
        if HAS_CRYPTOGRAPHY:
            padded = _CryptoAESGCM(key_buf).decrypt(nonce, hdr.ciphertext + hdr.tag, aad)
        else:
            padded = _aes_gcm_decrypt_pure(key_buf, nonce, hdr.ciphertext, hdr.tag, aad)
    except MeshCryptoError:
        raise
    except Exception as exc:
        raise MeshCryptoError("AES-256-GCM authentication failed (tampered or forged frame)", code="GCM_AUTH_FAIL") from exc
    return hdr, unpad_payload(padded)


class MeshSession:
    def __init__(
        self,
        *,
        role: str,
        route_id: str,
        session_id: str,
        shared_secret: bytes,
        epoch: int = 1,
        deterministic_zero_pad: bool = False,
    ) -> None:
        if role not in ("client", "node"):
            raise ValueError("MeshSession role must be 'client' or 'node'")
        self.role = role
        self.route_id = normalize_route_id_bytes(route_id).hex()
        self.session_id = str(session_id)
        self.epoch = max(1, min(0xFFFFFF, int(epoch)))
        self.deterministic_zero_pad = deterministic_zero_pad
        derived = derive_session_keys(shared_secret, self.route_id, self.session_id)
        self.c2n_key: bytes = derived["c2nKey"]
        self.n2c_key: bytes = derived["n2cKey"]
        self.confirm_key: bytes = derived["confirmKey"]
        self.send_dir = DIR_C2N if role == "client" else DIR_N2C
        self.recv_dir = DIR_N2C if role == "client" else DIR_C2N
        self.send_key = self.c2n_key if role == "client" else self.n2c_key
        self.recv_key = self.n2c_key if role == "client" else self.c2n_key
        self.send_seq_no = 0
        self.last_accepted_seq_no = 0
        self.closed = False

    def encrypt_json(self, obj: Any, *, flags: int = FLAG_DATA, client_ephemeral_pub_key: Optional[bytes] = None) -> bytes:
        if self.closed:
            raise MeshCryptoError("MeshSession is closed", code="SESSION_CLOSED")
        self.send_seq_no += 1
        raw = json.dumps(obj, separators=(",", ":")).encode("utf-8")
        return encrypt_frame(
            key=self.send_key,
            route_id=self.route_id,
            direction=self.send_dir,
            epoch=self.epoch,
            seq_no=self.send_seq_no,
            plaintext=raw,
            flags=flags,
            client_ephemeral_pub_key=client_ephemeral_pub_key,
            deterministic_zero_pad=self.deterministic_zero_pad,
        )

    def decrypt_frame(self, frame: bytes) -> Tuple[FrameHeader, bytes]:
        if self.closed:
            raise MeshCryptoError("MeshSession is closed", code="SESSION_CLOSED")
        hdr, pt = decrypt_frame(
            key=self.recv_key,
            frame=frame,
            expected_route_id=self.route_id,
            expected_direction=self.recv_dir,
            expected_epoch=self.epoch,
            last_accepted_seq_no=self.last_accepted_seq_no,
        )
        self.last_accepted_seq_no = hdr.seq_no
        return hdr, pt

    def decrypt_json(self, frame: bytes) -> Tuple[FrameHeader, Any]:
        hdr, pt = self.decrypt_frame(frame)
        return hdr, json.loads(pt.decode("utf-8"))

    def close(self) -> None:
        self.closed = True
        self.c2n_key = b"\x00" * 32
        self.n2c_key = b"\x00" * 32
        self.confirm_key = b"\x00" * 32
        self.send_key = b"\x00" * 32
        self.recv_key = b"\x00" * 32
