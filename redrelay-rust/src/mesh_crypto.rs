//! Zero-Trust RRM1 cryptographic primitives matching Node.js, Python, Go, and Java SDKs.

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{
    engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD},
    Engine as _,
};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};

pub const MAGIC: &[u8; 4] = b"RRM1";
pub const VERSION: u8 = 1;
pub const FLAG_DATA: u8 = 0x01;
pub const FLAG_HANDSHAKE: u8 = 0x02;
pub const FLAG_KEY_CONFIRM: u8 = 0x03;
pub const FLAG_CLOSE: u8 = 0x04;
pub const DIR_C2N: u8 = 0x01;
pub const DIR_N2C: u8 = 0x02;
pub const HEADER_BYTES: usize = 50;
pub const TAG_BYTES: usize = 16;
pub const ROUTE_ID_BYTES: usize = 16;
pub const X25519_KEY_BYTES: usize = 32;
pub const PADDING_BUCKETS: [usize; 4] = [256, 1024, 4096, 16384];
pub const LARGE_FRAME_STEP: usize = 4096;
pub const MAX_FRAME_PLAINTEXT_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WIRE_FRAME_BYTES: usize = HEADER_BYTES + X25519_KEY_BYTES + MAX_FRAME_PLAINTEXT_BYTES + LARGE_FRAME_STEP;
pub const DEFAULT_GRANT_ISSUER: &str = "redrelay-hub";
pub const DEFAULT_GRANT_AUDIENCE: &str = "redrelay-mesh";
pub const MAX_GRANT_TTL_SEC: i64 = 30;
pub const GRANT_DOMAIN_PREFIX: &str = "REDRELAY-MESH-GRANT-V1\n";
pub const WEBRTC_SIGNAL_DOMAIN_PREFIX: &str = "REDRELAY-WEBRTC-SIGNAL-V1\n";

const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
const ZERO_32: [u8; 32] = [0u8; 32];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeshCryptoError {
    pub code: String,
    pub message: String,
}

impl MeshCryptoError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

impl fmt::Display for MeshCryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "redrelay-mesh [{}]: {}", self.code, self.message)
    }
}

impl std::error::Error for MeshCryptoError {}

pub type Result<T> = std::result::Result<T, MeshCryptoError>;

#[derive(Debug, Clone)]
pub struct X25519Keypair {
    pub private_key: [u8; 32],
    pub public_key: [u8; 32],
    pub public_key_hex: String,
}

#[derive(Debug, Clone)]
pub struct SessionKeys {
    pub route_id: String,
    pub session_id: String,
    pub salt: [u8; 32],
    pub c2n_key: [u8; 32],
    pub n2c_key: [u8; 32],
    pub confirm_key: [u8; 32],
}

#[derive(Debug, Clone)]
pub struct FrameHeader {
    pub version: u8,
    pub flags: u8,
    pub route_id: String,
    pub direction: u8,
    pub epoch: u32,
    pub seq_no: u64,
    pub tag: [u8; 16],
    pub client_ephemeral_pub_key: Option<String>,
    pub ciphertext: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct GrantVerifyResult {
    pub ok: bool,
    pub code: String,
    pub error: String,
}

impl GrantVerifyResult {
    fn ok() -> Self {
        Self {
            ok: true,
            code: "OK".to_string(),
            error: String::new(),
        }
    }
    fn err(code: &str, msg: &str) -> Self {
        Self {
            ok: false,
            code: code.to_string(),
            error: msg.to_string(),
        }
    }
}

pub fn decode_hex32(hex_str: &str, label: &str) -> Result<[u8; 32]> {
    let clean = hex_str.trim();
    if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(MeshCryptoError::new(
            "INVALID_KEY",
            format!("{} must be 64 hex characters", label),
        ));
    }
    let bytes = hex::decode(clean)
        .map_err(|e| MeshCryptoError::new("INVALID_KEY", format!("{}: {}", label, e)))?;
    bytes
        .try_into()
        .map_err(|_| MeshCryptoError::new("INVALID_KEY", format!("{} must be 32 bytes", label)))
}

pub fn normalize_route_id(route_id: &str) -> Result<[u8; 16]> {
    let clean = route_id.trim();
    if clean.len() != 32 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(MeshCryptoError::new(
            "INVALID_ROUTE_ID",
            "routeId must be 32 hex chars (16 bytes)",
        ));
    }
    let bytes = hex::decode(clean)
        .map_err(|e| MeshCryptoError::new("INVALID_ROUTE_ID", e.to_string()))?;
    bytes
        .try_into()
        .map_err(|_| MeshCryptoError::new("INVALID_ROUTE_ID", "routeId must be 16 bytes"))
}

pub fn generate_x25519_keypair() -> X25519Keypair {
    let mut priv_bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut priv_bytes);
    let pub_bytes = x25519_public_from_private(&priv_bytes);
    let public_key_hex = hex::encode(pub_bytes);
    X25519Keypair {
        private_key: priv_bytes,
        public_key: pub_bytes,
        public_key_hex,
    }
}

pub fn x25519_public_from_private(priv_bytes: &[u8; 32]) -> [u8; 32] {
    let secret = X25519StaticSecret::from(*priv_bytes);
    let pub_key = X25519PublicKey::from(&secret);
    pub_key.to_bytes()
}

pub fn compute_x25519_shared_secret(
    priv_bytes: &[u8; 32],
    peer_pub_bytes: &[u8; 32],
) -> Result<[u8; 32]> {
    let secret = X25519StaticSecret::from(*priv_bytes);
    let peer = X25519PublicKey::from(*peer_pub_bytes);
    let shared = secret.diffie_hellman(&peer);
    let bytes = shared.to_bytes();
    if !shared.was_contributory() || constant_time_eq(&bytes, &ZERO_32) {
        return Err(MeshCryptoError::new(
            "ALL_ZERO_SECRET",
            "All-zero X25519 shared secret rejected",
        ));
    }
    Ok(bytes)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn hkdf_sha256(ikm: &[u8], salt: &[u8], info: &[u8], out_len: usize) -> Vec<u8> {
    let eff_salt = if salt.is_empty() { &ZERO_32[..] } else { salt };
    let hk = Hkdf::<Sha256>::new(Some(eff_salt), ikm);
    let mut okm = vec![0u8; out_len];
    hk.expand(info, &mut okm).expect("HKDF output length valid");
    okm
}

pub fn derive_session_keys(
    shared_secret: &[u8; 32],
    route_id: &str,
    session_id: &str,
) -> Result<SessionKeys> {
    if constant_time_eq(shared_secret, &ZERO_32) {
        return Err(MeshCryptoError::new(
            "ALL_ZERO_SECRET",
            "All-zero shared secret rejected",
        ));
    }
    let route_bytes = normalize_route_id(route_id)?;
    let route_hex = hex::encode(route_bytes);
    let sid = session_id.trim();
    if sid.is_empty() {
        return Err(MeshCryptoError::new(
            "INVALID_SESSION",
            "sessionId is required",
        ));
    }
    let salt_input = format!("{}:{}", route_hex, sid);
    let salt: [u8; 32] = Sha256::digest(salt_input.as_bytes()).into();
    let c2n: [u8; 32] = hkdf_sha256(shared_secret, &salt, b"redrelay-mesh-v1:client->node", 32)
        .try_into()
        .unwrap();
    let n2c: [u8; 32] = hkdf_sha256(shared_secret, &salt, b"redrelay-mesh-v1:node->client", 32)
        .try_into()
        .unwrap();
    let confirm: [u8; 32] = hkdf_sha256(shared_secret, &salt, b"redrelay-mesh-v1:key-confirm", 32)
        .try_into()
        .unwrap();
    Ok(SessionKeys {
        route_id: route_hex,
        session_id: sid.to_string(),
        salt,
        c2n_key: c2n,
        n2c_key: n2c,
        confirm_key: confirm,
    })
}

pub fn compute_handshake_confirm_tag(
    confirm_key: &[u8; 32],
    route_id: &str,
    session_id: &str,
    client_pub_hex: &str,
    node_pub_hex: &str,
    role: &str,
) -> Result<String> {
    let route_hex = hex::encode(normalize_route_id(route_id)?);
    let c_hex = hex::encode(decode_hex32(client_pub_hex, "clientEphemeralPubKey")?);
    let n_hex = hex::encode(decode_hex32(node_pub_hex, "targetNodePubKey")?);
    let label = if role == "client" {
        "client-confirm"
    } else {
        "node-ready"
    };
    let msg = format!("{}:{}:{}:{}:{}", label, route_hex, session_id, c_hex, n_hex);
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(confirm_key).expect("HMAC key");
    mac.update(msg.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

pub fn verify_handshake_confirm_tag(
    expected_hex: &str,
    confirm_key: &[u8; 32],
    route_id: &str,
    session_id: &str,
    client_pub_hex: &str,
    node_pub_hex: &str,
    role: &str,
) -> bool {
    let trimmed = expected_hex.trim().to_ascii_lowercase();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }
    match compute_handshake_confirm_tag(
        confirm_key,
        route_id,
        session_id,
        client_pub_hex,
        node_pub_hex,
        role,
    ) {
        Ok(actual) => constant_time_eq(actual.to_ascii_lowercase().as_bytes(), trimmed.as_bytes()),
        Err(_) => false,
    }
}

pub fn canonicalize_value(val: &Value) -> Value {
    match val {
        Value::Array(items) => Value::Array(items.iter().map(canonicalize_value).collect()),
        Value::Object(obj) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in obj {
                sorted.insert(k.clone(), canonicalize_value(v));
            }
            let mut out = Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn canonical_json(val: &Value) -> String {
    serde_json::to_string(&canonicalize_value(val)).unwrap_or_default()
}

pub fn load_ed25519_verifying_key(key_input: &str) -> Option<VerifyingKey> {
    let clean = key_input.trim();
    if clean.is_empty() {
        return None;
    }
    if clean.len() == 64 && clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        let raw = hex::decode(clean).ok()?;
        let arr: [u8; 32] = raw.try_into().ok()?;
        return VerifyingKey::from_bytes(&arr).ok();
    }
    if clean.contains("-----BEGIN") {
        let normalized = clean.replace("\\n", "\n");
        let b64: String = normalized
            .lines()
            .map(str::trim)
            .filter(|ln| !ln.is_empty() && !ln.starts_with("-----"))
            .collect();
        let der = B64_STD.decode(b64).ok()?;
        if der.len() == 44 && der.starts_with(&ED25519_SPKI_PREFIX) {
            let arr: [u8; 32] = der[12..].try_into().ok()?;
            return VerifyingKey::from_bytes(&arr).ok();
        }
    }
    None
}

pub fn verify_ed25519_signature(
    hub_public_key: &str,
    message: &[u8],
    sig_b64u: &str,
) -> bool {
    let Some(vk) = load_ed25519_verifying_key(hub_public_key) else {
        return false;
    };
    if sig_b64u.is_empty()
        || !sig_b64u
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return false;
    }
    let Ok(sig_bytes) = URL_SAFE_NO_PAD.decode(sig_b64u) else {
        return false;
    };
    let Ok(sig) = Signature::from_slice(&sig_bytes) else {
        return false;
    };
    vk.verify(message, &sig).is_ok()
}

pub fn verify_relay_session_grant(
    grant: &Value,
    sig_b64u: &str,
    hub_public_key: &str,
    expected_route_id: Option<&str>,
    expected_client_pub_hex: Option<&str>,
    expected_node_pub_hex: Option<&str>,
    now_sec_override: Option<i64>,
) -> GrantVerifyResult {
    let Some(obj) = grant.as_object() else {
        return GrantVerifyResult::err("GRANT_INVALID", "Grant missing");
    };
    if load_ed25519_verifying_key(hub_public_key).is_none() {
        return GrantVerifyResult::err("NO_HUB_KEY", "Invalid Ed25519 Hub public key");
    }
    let signing_input = format!("{}{}", GRANT_DOMAIN_PREFIX, canonical_json(grant));
    if !verify_ed25519_signature(hub_public_key, signing_input.as_bytes(), sig_b64u) {
        return GrantVerifyResult::err(
            "MITM_BAD_SIGNATURE",
            "RelaySessionGrant Ed25519 signature invalid",
        );
    }
    if obj.get("iss").and_then(Value::as_str) != Some(DEFAULT_GRANT_ISSUER) {
        return GrantVerifyResult::err("BAD_ISSUER", "Invalid issuer");
    }
    if obj.get("aud").and_then(Value::as_str) != Some(DEFAULT_GRANT_AUDIENCE) {
        return GrantVerifyResult::err("BAD_AUDIENCE", "Invalid audience");
    }
    let now_sec = now_sec_override.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    });
    let (Some(iat), Some(exp)) = (
        obj.get("iat").and_then(Value::as_i64),
        obj.get("exp").and_then(Value::as_i64),
    ) else {
        return GrantVerifyResult::err("BAD_TIMESTAMPS", "Missing timestamps");
    };
    if now_sec >= exp + 5 {
        return GrantVerifyResult::err("GRANT_EXPIRED", "Grant expired");
    }
    if iat > now_sec + 5 {
        return GrantVerifyResult::err("GRANT_NOT_YET_VALID", "Grant not yet valid");
    }
    if exp - iat > MAX_GRANT_TTL_SEC + 5 {
        return GrantVerifyResult::err("GRANT_TTL_TOO_LONG", "Grant TTL too long");
    }
    if let Some(exp_rid) = expected_route_id {
        let got = obj.get("routeId").and_then(Value::as_str).unwrap_or("");
        if !got.eq_ignore_ascii_case(exp_rid) {
            return GrantVerifyResult::err("MITM_ROUTE_MISMATCH", "RouteId mismatch");
        }
    }
    if let Some(exp_c) = expected_client_pub_hex {
        let Ok(raw) = decode_hex32(exp_c, "expectedClientPubKey") else {
            return GrantVerifyResult::err("MITM_CLIENT_KEY_SWAP", "Invalid client key");
        };
        let got = obj
            .get("clientEphemeralPubKey")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !got.eq_ignore_ascii_case(&hex::encode(raw)) {
            return GrantVerifyResult::err(
                "MITM_CLIENT_KEY_SWAP",
                "Client pubkey mismatch (MITM blocked)",
            );
        }
    }
    if let Some(exp_n) = expected_node_pub_hex {
        let Ok(raw) = decode_hex32(exp_n, "expectedNodePubKey") else {
            return GrantVerifyResult::err("MITM_NODE_KEY_SWAP", "Invalid node key");
        };
        let got = obj
            .get("targetNodePubKey")
            .and_then(Value::as_str)
            .unwrap_or("");
        if !got.eq_ignore_ascii_case(&hex::encode(raw)) {
            return GrantVerifyResult::err(
                "MITM_NODE_KEY_SWAP",
                "Node pubkey mismatch (MITM blocked)",
            );
        }
    }
    GrantVerifyResult::ok()
}

pub fn normalize_dtls_fingerprint(raw: &str) -> String {
    let trimmed = raw.trim();
    let rest = if trimmed.len() >= 8 && trimmed[..7].eq_ignore_ascii_case("sha-256") {
        trimmed[7..].trim()
    } else {
        trimmed
    };
    let lower = rest.to_ascii_lowercase();
    let parts: Vec<&str> = lower.split(':').collect();
    if parts.len() != 32
        || !parts
            .iter()
            .all(|p| p.len() == 2 && p.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return String::new();
    }
    lower
}

pub fn extract_dtls_fingerprint_from_sdp(sdp: &str) -> String {
    for raw_line in sdp.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if let Some(rest) = line.strip_prefix("a=fingerprint:") {
            let norm = normalize_dtls_fingerprint(rest);
            if !norm.is_empty() {
                return norm;
            }
        }
    }
    String::new()
}

pub fn verify_webrtc_signal_envelope(
    envelope: &Value,
    sig_b64u: &str,
    hub_public_key: &str,
    expected_session_id: Option<&str>,
    sdp: Option<&str>,
    expected_fingerprint: Option<&str>,
    now_sec_override: Option<i64>,
) -> GrantVerifyResult {
    let Some(obj) = envelope.as_object() else {
        return GrantVerifyResult::err("ENVELOPE_INVALID", "Missing signaling envelope");
    };
    if load_ed25519_verifying_key(hub_public_key).is_none() {
        return GrantVerifyResult::err("NO_HUB_KEY", "Invalid Hub Ed25519 key");
    }
    let signing_input = format!("{}{}", WEBRTC_SIGNAL_DOMAIN_PREFIX, canonical_json(envelope));
    if !verify_ed25519_signature(hub_public_key, signing_input.as_bytes(), sig_b64u) {
        return GrantVerifyResult::err(
            "MITM_BAD_SIGNAL_SIG",
            "WebRTC signaling envelope signature failed",
        );
    }
    let now_sec = now_sec_override.unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    });
    let Some(exp) = obj.get("exp").and_then(Value::as_i64) else {
        return GrantVerifyResult::err("SIGNAL_EXPIRED", "Missing exp");
    };
    if now_sec > exp + 2 {
        return GrantVerifyResult::err("SIGNAL_EXPIRED", "WebRTC signaling envelope expired");
    }
    if let Some(exp_sid) = expected_session_id {
        if obj.get("sessionId").and_then(Value::as_str) != Some(exp_sid) {
            return GrantVerifyResult::err("SESSION_MISMATCH", "Session mismatch");
        }
    }
    let env_fp = obj
        .get("dtlsFingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    if let Some(sdp_str) = sdp {
        if !sdp_str.is_empty() {
            let sdp_hash = hex::encode(Sha256::digest(sdp_str.as_bytes()));
            if let Some(env_hash) = obj.get("sdpSha256").and_then(Value::as_str) {
                if !sdp_hash.eq_ignore_ascii_case(env_hash) {
                    return GrantVerifyResult::err("MITM_SDP_TAMPERED", "SDP hash mismatch");
                }
            }
            let sdp_fp = extract_dtls_fingerprint_from_sdp(sdp_str);
            if !env_fp.is_empty()
                && !sdp_fp.is_empty()
                && !env_fp.replace(':', "").eq_ignore_ascii_case(&sdp_fp.replace(':', ""))
            {
                return GrantVerifyResult::err(
                    "MITM_DTLS_MISMATCH",
                    "SDP DTLS fingerprint mismatch",
                );
            }
        }
    }
    if let Some(exp_fp_raw) = expected_fingerprint {
        if !exp_fp_raw.is_empty() {
            let exp_fp = normalize_dtls_fingerprint(exp_fp_raw);
            if exp_fp.is_empty()
                || env_fp.is_empty()
                || !exp_fp
                    .replace(':', "")
                    .eq_ignore_ascii_case(&env_fp.replace(':', ""))
            {
                return GrantVerifyResult::err("MITM_DTLS_MISMATCH", "DTLS fingerprint mismatch");
            }
        }
    }
    GrantVerifyResult::ok()
}

pub fn select_padding_bucket(total_len: usize) -> usize {
    for &b in &PADDING_BUCKETS {
        if total_len <= b {
            return b;
        }
    }
    ((total_len + LARGE_FRAME_STEP - 1) / LARGE_FRAME_STEP) * LARGE_FRAME_STEP
}

pub fn pad_payload(payload: &[u8], deterministic_zero_pad: bool) -> Result<Vec<u8>> {
    if payload.len() > MAX_FRAME_PLAINTEXT_BYTES {
        return Err(MeshCryptoError::new(
            "PAYLOAD_TOO_LARGE",
            "Payload exceeds 1MB",
        ));
    }
    let min_len = 4 + payload.len();
    let bucket = select_padding_bucket(min_len);
    let mut out = vec![0u8; bucket];
    out[0..4].copy_from_slice(&(payload.len() as u32).to_be_bytes());
    out[4..min_len].copy_from_slice(payload);
    if !deterministic_zero_pad && bucket > min_len {
        rand::thread_rng().fill_bytes(&mut out[min_len..]);
    }
    Ok(out)
}

pub fn unpad_payload(padded: &[u8]) -> Result<Vec<u8>> {
    if padded.len() < 4 {
        return Err(MeshCryptoError::new("UNPAD_FAIL", "Truncated padded payload"));
    }
    let len = u32::from_be_bytes(padded[0..4].try_into().unwrap()) as usize;
    if len > MAX_FRAME_PLAINTEXT_BYTES || 4 + len > padded.len() {
        return Err(MeshCryptoError::new(
            "UNPAD_FAIL",
            format!("Invalid padded payload length: {}", len),
        ));
    }
    Ok(padded[4..4 + len].to_vec())
}

pub fn build_nonce(dir_byte: u8, epoch: u32, seq_no: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[0] = dir_byte;
    nonce[1] = ((epoch >> 16) & 0xFF) as u8;
    nonce[2] = ((epoch >> 8) & 0xFF) as u8;
    nonce[3] = (epoch & 0xFF) as u8;
    nonce[4..12].copy_from_slice(&seq_no.to_be_bytes());
    nonce
}

pub fn direction_label(dir_byte: u8) -> &'static str {
    if dir_byte == DIR_C2N {
        "c2n"
    } else {
        "n2c"
    }
}

pub fn build_aad(
    route_hex: &str,
    dir_byte: u8,
    seq_no: u64,
    client_pub_hex: Option<&str>,
) -> Vec<u8> {
    let dir_label = direction_label(dir_byte);
    match client_pub_hex {
        Some(c) if !c.is_empty() => format!(
            "RRM1|{}|{}|{}|{}",
            route_hex,
            dir_label,
            seq_no,
            c.to_ascii_lowercase()
        )
        .into_bytes(),
        _ => format!("RRM1|{}|{}|{}", route_hex, dir_label, seq_no).into_bytes(),
    }
}

pub fn parse_frame_header(frame: &[u8]) -> Result<FrameHeader> {
    if frame.len() < HEADER_BYTES + PADDING_BUCKETS[0] {
        return Err(MeshCryptoError::new("INVALID_FRAME", "RRM1 frame too short"));
    }
    if &frame[0..4] != MAGIC {
        return Err(MeshCryptoError::new("INVALID_FRAME", "Invalid RRM1 magic"));
    }
    let version = frame[4];
    if version != VERSION {
        return Err(MeshCryptoError::new(
            "INVALID_FRAME",
            format!("Unsupported RRM1 version {}", version),
        ));
    }
    let flags = frame[5];
    if !(FLAG_DATA..=FLAG_CLOSE).contains(&flags) {
        return Err(MeshCryptoError::new("INVALID_FRAME", "Invalid RRM1 flags"));
    }
    let direction = frame[22];
    if direction != DIR_C2N && direction != DIR_N2C {
        return Err(MeshCryptoError::new(
            "INVALID_FRAME",
            "Invalid RRM1 direction",
        ));
    }
    let epoch = ((frame[23] as u32) << 16) | ((frame[24] as u32) << 8) | (frame[25] as u32);
    let seq_no = u64::from_be_bytes(frame[26..34].try_into().unwrap());
    let tag: [u8; 16] = frame[34..50].try_into().unwrap();
    let (client_ephemeral_pub_key, ct_off) = if flags == FLAG_HANDSHAKE {
        if frame.len() < HEADER_BYTES + X25519_KEY_BYTES + PADDING_BUCKETS[0] {
            return Err(MeshCryptoError::new(
                "INVALID_FRAME",
                "Handshake RRM1 frame truncated",
            ));
        }
        (
            Some(hex::encode(&frame[HEADER_BYTES..HEADER_BYTES + X25519_KEY_BYTES])),
            HEADER_BYTES + X25519_KEY_BYTES,
        )
    } else {
        (None, HEADER_BYTES)
    };
    Ok(FrameHeader {
        version,
        flags,
        route_id: hex::encode(&frame[6..22]),
        direction,
        epoch,
        seq_no,
        tag,
        client_ephemeral_pub_key,
        ciphertext: frame[ct_off..].to_vec(),
    })
}

pub fn encrypt_frame(
    key: &[u8; 32],
    route_id: &str,
    dir_byte: u8,
    epoch: u32,
    seq_no: u64,
    plaintext: &[u8],
    flags: u8,
    client_ephemeral_pub: Option<&[u8; 32]>,
    deterministic_zero_pad: bool,
) -> Result<Vec<u8>> {
    let route_bytes = normalize_route_id(route_id)?;
    let route_hex = hex::encode(route_bytes);
    let cpub_hex = if flags == FLAG_HANDSHAKE {
        let cp = client_ephemeral_pub.ok_or_else(|| {
            MeshCryptoError::new(
                "INVALID_HANDSHAKE",
                "clientEphemeralPubKey required for FLAG_HANDSHAKE",
            )
        })?;
        Some(hex::encode(cp))
    } else {
        None
    };

    let padded = pad_payload(plaintext, deterministic_zero_pad)?;
    let nonce_bytes = build_nonce(dir_byte, epoch, seq_no);
    let aad = build_aad(&route_hex, dir_byte, seq_no, cpub_hex.as_deref());
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| MeshCryptoError::new("ENCRYPT_FAIL", e.to_string()))?;
    let sealed = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &padded,
                aad: &aad,
            },
        )
        .map_err(|e| MeshCryptoError::new("ENCRYPT_FAIL", e.to_string()))?;
    let ct_len = sealed.len() - TAG_BYTES;
    let cpub_len = if flags == FLAG_HANDSHAKE { 32 } else { 0 };
    let mut out = vec![0u8; HEADER_BYTES + cpub_len + ct_len];
    out[0..4].copy_from_slice(MAGIC);
    out[4] = VERSION;
    out[5] = flags;
    out[6..22].copy_from_slice(&route_bytes);
    out[22] = dir_byte;
    out[23] = ((epoch >> 16) & 0xFF) as u8;
    out[24] = ((epoch >> 8) & 0xFF) as u8;
    out[25] = (epoch & 0xFF) as u8;
    out[26..34].copy_from_slice(&seq_no.to_be_bytes());
    out[34..50].copy_from_slice(&sealed[ct_len..]);
    if let (true, Some(cp)) = (flags == FLAG_HANDSHAKE, client_ephemeral_pub) {
        out[HEADER_BYTES..HEADER_BYTES + 32].copy_from_slice(cp);
    }
    out[HEADER_BYTES + cpub_len..].copy_from_slice(&sealed[..ct_len]);
    Ok(out)
}

pub fn decrypt_frame(
    key: &[u8; 32],
    frame: &[u8],
    expected_route_id: Option<&str>,
    expected_dir: Option<u8>,
    expected_epoch: Option<u32>,
    last_accepted_seq_no: u64,
) -> Result<(FrameHeader, Vec<u8>)> {
    let hdr = parse_frame_header(frame)?;
    if let Some(exp_rid) = expected_route_id {
        if !hdr.route_id.eq_ignore_ascii_case(exp_rid) {
            return Err(MeshCryptoError::new("ROUTE_MISMATCH", "Route ID mismatch"));
        }
    }
    if let Some(exp_dir) = expected_dir {
        if hdr.direction != exp_dir {
            return Err(MeshCryptoError::new(
                "DIRECTION_MISMATCH",
                "Direction mismatch",
            ));
        }
    }
    if let Some(exp_ep) = expected_epoch {
        if hdr.epoch != exp_ep {
            return Err(MeshCryptoError::new("EPOCH_MISMATCH", "Epoch mismatch"));
        }
    }
    if hdr.seq_no <= last_accepted_seq_no {
        return Err(MeshCryptoError::new(
            "REPLAY_DETECTED",
            "Replay/reorder detected",
        ));
    }
    let nonce_bytes = build_nonce(hdr.direction, hdr.epoch, hdr.seq_no);
    let aad = build_aad(
        &hdr.route_id,
        hdr.direction,
        hdr.seq_no,
        hdr.client_ephemeral_pub_key.as_deref(),
    );
    let mut ct_plus_tag = Vec::with_capacity(hdr.ciphertext.len() + TAG_BYTES);
    ct_plus_tag.extend_from_slice(&hdr.ciphertext);
    ct_plus_tag.extend_from_slice(&hdr.tag);
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|e| MeshCryptoError::new("GCM_AUTH_FAIL", e.to_string()))?;
    let padded = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct_plus_tag,
                aad: &aad,
            },
        )
        .map_err(|_| {
            MeshCryptoError::new("GCM_AUTH_FAIL", "AES-256-GCM authentication failed")
        })?;
    let pt = unpad_payload(&padded)?;
    Ok((hdr, pt))
}

struct SessionState {
    send_seq_no: u64,
    last_accepted_seq_no: u64,
    c2n_key: [u8; 32],
    n2c_key: [u8; 32],
    confirm_key: [u8; 32],
    closed: bool,
}

pub struct MeshSession {
    pub role: String,
    pub route_id: String,
    pub session_id: String,
    pub epoch: u32,
    pub send_dir: u8,
    pub recv_dir: u8,
    state: Mutex<SessionState>,
}

impl MeshSession {
    pub fn new(
        role: &str,
        route_id: &str,
        session_id: &str,
        shared_secret: &[u8; 32],
        epoch: u32,
    ) -> Result<Self> {
        if role != "client" && role != "node" {
            return Err(MeshCryptoError::new(
                "INVALID_ROLE",
                "role must be client or node",
            ));
        }
        let clamped_epoch = epoch.clamp(1, 0x00FF_FFFF);
        let keys = derive_session_keys(shared_secret, route_id, session_id)?;
        let (send_dir, recv_dir) = if role == "client" {
            (DIR_C2N, DIR_N2C)
        } else {
            (DIR_N2C, DIR_C2N)
        };
        Ok(Self {
            role: role.to_string(),
            route_id: keys.route_id,
            session_id: keys.session_id,
            epoch: clamped_epoch,
            send_dir,
            recv_dir,
            state: Mutex::new(SessionState {
                send_seq_no: 0,
                last_accepted_seq_no: 0,
                c2n_key: keys.c2n_key,
                n2c_key: keys.n2c_key,
                confirm_key: keys.confirm_key,
                closed: false,
            }),
        })
    }

    pub fn confirm_key(&self) -> [u8; 32] {
        self.state.lock().unwrap().confirm_key
    }

    pub fn set_send_seq_no(&self, seq: u64) {
        self.state.lock().unwrap().send_seq_no = seq;
    }

    pub fn set_last_accepted_seq_no(&self, seq: u64) {
        self.state.lock().unwrap().last_accepted_seq_no = seq;
    }

    pub fn is_closed(&self) -> bool {
        self.state.lock().unwrap().closed
    }

    pub fn encrypt_json(
        &self,
        obj: &Value,
        flags: u8,
        client_pub: Option<&[u8; 32]>,
    ) -> Result<Vec<u8>> {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return Err(MeshCryptoError::new(
                "SESSION_CLOSED",
                "MeshSession is closed",
            ));
        }
        st.send_seq_no += 1;
        let key = if self.role == "client" {
            st.c2n_key
        } else {
            st.n2c_key
        };
        let pt = serde_json::to_vec(obj)
            .map_err(|e| MeshCryptoError::new("JSON_ERROR", e.to_string()))?;
        encrypt_frame(
            &key,
            &self.route_id,
            self.send_dir,
            self.epoch,
            st.send_seq_no,
            &pt,
            flags,
            client_pub,
            false,
        )
    }

    pub fn decrypt_frame(&self, frame: &[u8]) -> Result<(FrameHeader, Vec<u8>)> {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return Err(MeshCryptoError::new(
                "SESSION_CLOSED",
                "MeshSession is closed",
            ));
        }
        let key = if self.role == "client" {
            st.n2c_key
        } else {
            st.c2n_key
        };
        let (hdr, pt) = decrypt_frame(
            &key,
            frame,
            Some(&self.route_id),
            Some(self.recv_dir),
            Some(self.epoch),
            st.last_accepted_seq_no,
        )?;
        st.last_accepted_seq_no = hdr.seq_no;
        Ok((hdr, pt))
    }

    pub fn close(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        st.c2n_key.fill(0);
        st.n2c_key.fill(0);
        st.confirm_key.fill(0);
    }
}
