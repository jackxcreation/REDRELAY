//! Async 4-tier Zero-Trust RRM1 MeshClient (LAN -> WebRTC/IPv6 -> Regional Relay RTT Race -> Hub WSS).

use crate::mesh_crypto::{
    compute_x25519_shared_secret, decode_hex32, encrypt_frame, generate_x25519_keypair,
    hkdf_sha256, verify_handshake_confirm_tag, verify_relay_session_grant, MeshCryptoError,
    MeshSession, X25519Keypair, DIR_C2N, FLAG_DATA, FLAG_HANDSHAKE, FLAG_KEY_CONFIRM,
};
use crate::webrtc_transport::{WebRtcPeer, WebRtcPeerFactory};
use crate::Error;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, Mutex as TokioMutex};
use tokio::time::timeout;
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::protocol::Message;

fn append_ws_query(endpoint: &str, query: &str) -> String {
    let base = match endpoint.find("://") {
        Some(scheme_end) => {
            let after_scheme = &endpoint[scheme_end + 3..];
            if !after_scheme.contains('/') {
                if let Some(q_idx) = after_scheme.find('?') {
                    let split_at = scheme_end + 3 + q_idx;
                    format!("{}/{}", &endpoint[..split_at], &endpoint[split_at..])
                } else {
                    format!("{}/", endpoint)
                }
            } else {
                endpoint.to_string()
            }
        }
        None => endpoint.to_string(),
    };
    let sep = if base.contains('?') { '&' } else { '?' };
    format!("{}{}{}", base, sep, query)
}

pub const TIER1_LAN_TIMEOUT_MS: u64 = 250;
pub const TIER2_WEBRTC_TIMEOUT_MS: u64 = 1500;
pub const TIER3_RTT_RACE_TIMEOUT_MS: u64 = 300;
pub const HAPPY_EYEBALLS_STAGGER_MS: u64 = 150;
pub const MAX_MESH_PIPELINE_CMDS: usize = 500;

pub type ProbeRelayFn = Arc<
    dyn Fn(Value, Duration) -> Pin<Box<dyn Future<Output = std::result::Result<Duration, String>> + Send>>
        + Send
        + Sync,
>;

#[derive(Clone)]
pub struct MeshConfig {
    pub base_url: String,
    pub bootstrap_hub_urls: Vec<String>,
    pub token: String,
    pub node_id: Option<String>,
    pub db: u8,
    pub relay_policy: String,
    pub region: String,
    pub country: String,
    pub continent: String,
    pub silent: bool,
    pub probe_relay_fn: Option<ProbeRelayFn>,
    pub webrtc_factory: Option<WebRtcPeerFactory>,
}

struct PendingReq {
    wire_obj: Value,
    tx: oneshot::Sender<std::result::Result<Value, Error>>,
}

struct ActiveTransport {
    ws_tx: Option<mpsc::UnboundedSender<Vec<u8>>>,
    webrtc: Option<Arc<dyn WebRtcPeer>>,
    session: Option<Arc<MeshSession>>,
    active_tier: u8,
    active_mode: String,
    active_transport_tier: String,
    active_relay_id: String,
    hub_public_key: String,
    session_id: String,
    route_id: String,
    epoch: u32,
    target_node_pub_key: String,
    ws_open: bool,
}

pub struct MeshClient {
    config: MeshConfig,
    bootstrap_hub_urls: Vec<String>,
    hub_index: StdMutex<usize>,
    keypair: X25519Keypair,
    pending: Arc<StdMutex<HashMap<String, PendingReq>>>,
    state: Arc<TokioMutex<ActiveTransport>>,
    migrating: AtomicBool,
    closed: AtomicBool,
    next_seq: AtomicU64,
    tier_cache: Arc<StdMutex<String>>,
}

impl MeshClient {
    pub fn new(config: MeshConfig) -> Arc<Self> {
        let mut urls = Vec::new();
        let base = config.base_url.trim_end_matches('/').to_string();
        if !base.is_empty() {
            urls.push(base.clone());
        }
        for u in &config.bootstrap_hub_urls {
            let clean = u.trim().trim_end_matches('/').to_string();
            if !clean.is_empty() && !urls.contains(&clean) {
                urls.push(clean);
            }
        }
        if urls.is_empty() {
            urls.push(crate::DEFAULT_HUB_URL.to_string());
        }
        let kp = generate_x25519_keypair();
        Arc::new(Self {
            bootstrap_hub_urls: urls,
            config,
            hub_index: StdMutex::new(0),
            keypair: kp,
            pending: Arc::new(StdMutex::new(HashMap::new())),
            state: Arc::new(TokioMutex::new(ActiveTransport {
                ws_tx: None,
                webrtc: None,
                session: None,
                active_tier: 4,
                active_mode: "hub_fallback".to_string(),
                active_transport_tier: "TIER4_HUB_WSS".to_string(),
                active_relay_id: "hub".to_string(),
                hub_public_key: String::new(),
                session_id: String::new(),
                route_id: String::new(),
                epoch: 1,
                target_node_pub_key: String::new(),
                ws_open: false,
            })),
            migrating: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            next_seq: AtomicU64::new(1),
            tier_cache: Arc::new(StdMutex::new("TIER4_HUB_WSS".to_string())),
        })
    }

    pub fn active_transport_tier(&self) -> String {
        self.tier_cache.lock().unwrap().clone()
    }

    pub fn public_key_hex(&self) -> &str {
        &self.keypair.public_key_hex
    }

    /// RFC 8305 Happy Eyeballs race: try IPv6 first, start IPv4 after stagger_ms (default 150ms).
    pub async fn happy_eyeballs_race<T, E, F6, Fut6, F4, Fut4>(
        ipv6_fn: Option<F6>,
        ipv4_fn: Option<F4>,
        stagger: Duration,
        overall_timeout: Duration,
    ) -> std::result::Result<T, String>
    where
        T: Send + 'static,
        E: std::fmt::Display + Send + 'static,
        F6: FnOnce() -> Fut6 + Send + 'static,
        Fut6: Future<Output = std::result::Result<T, E>> + Send + 'static,
        F4: FnOnce() -> Fut4 + Send + 'static,
        Fut4: Future<Output = std::result::Result<T, E>> + Send + 'static,
    {
        match (ipv6_fn, ipv4_fn) {
            (None, None) => Err("Happy Eyeballs requires at least one attempt".to_string()),
            (Some(f6), None) => timeout(overall_timeout, f6())
                .await
                .map_err(|_| "Happy Eyeballs timeout".to_string())?
                .map_err(|e| e.to_string()),
            (None, Some(f4)) => timeout(overall_timeout, f4())
                .await
                .map_err(|_| "Happy Eyeballs timeout".to_string())?
                .map_err(|e| e.to_string()),
            (Some(f6), Some(f4)) => {
                let (tx, mut rx) = mpsc::channel::<std::result::Result<T, String>>(2);
                let (fail6_tx, fail6_rx) = oneshot::channel::<()>();

                let tx6 = tx.clone();
                tokio::spawn(async move {
                    match f6().await {
                        Ok(v) => {
                            let _ = tx6.send(Ok(v)).await;
                        }
                        Err(e) => {
                            let _ = fail6_tx.send(());
                            let _ = tx6.send(Err(e.to_string())).await;
                        }
                    }
                });

                let tx4 = tx.clone();
                tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::time::sleep(stagger) => {}
                        _ = fail6_rx => {}
                    }
                    match f4().await {
                        Ok(v) => {
                            let _ = tx4.send(Ok(v)).await;
                        }
                        Err(e) => {
                            let _ = tx4.send(Err(e.to_string())).await;
                        }
                    }
                });

                let deadline = Instant::now() + overall_timeout;
                let mut last_err = "Happy Eyeballs failed".to_string();
                for _ in 0..2 {
                    let rem = deadline.saturating_duration_since(Instant::now());
                    if rem.is_zero() {
                        return Err("Happy Eyeballs timeout".to_string());
                    }
                    match timeout(rem, rx.recv()).await {
                        Ok(Some(Ok(v))) => return Ok(v),
                        Ok(Some(Err(e))) => last_err = e,
                        Ok(None) => break,
                        Err(_) => return Err("Happy Eyeballs timeout".to_string()),
                    }
                }
                Err(last_err)
            }
        }
    }

    pub async fn request_route_plan(&self, rtt_probes: Value) -> crate::Result<Value> {
        let mut body = json!({
            "db": self.config.db,
            "clientEphemeralPubKey": self.keypair.public_key_hex,
            "clientRegion": self.config.region,
            "clientCountry": self.config.country,
            "relayPolicy": self.config.relay_policy,
            "rttProbes": rtt_probes,
        });
        if let Some(nid) = &self.config.node_id {
            if !nid.is_empty() {
                body["nodeId"] = json!(nid);
            }
        }
        if !self.config.continent.is_empty() {
            body["clientContinent"] = json!(self.config.continent);
        }

        let start_idx = *self.hub_index.lock().unwrap();
        let urls = self.bootstrap_hub_urls.clone();
        let token = self.config.token.clone();

        tokio::task::spawn_blocking(move || {
            let agent = ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(5))
                .build();
            let mut last_err: Option<Error> = None;
            for i in 0..urls.len() {
                let idx = (start_idx + i) % urls.len();
                let url = format!("{}/api/mesh/route", urls[idx]);
                match agent
                    .post(&url)
                    .set("Content-Type", "application/json")
                    .set("Authorization", &format!("Bearer {}", token))
                    .send_json(body.clone())
                {
                    Ok(resp) => {
                        let status = resp.status();
                        let val: Value = resp.into_json().map_err(|_| Error {
                            status,
                            code: "BAD_RESPONSE".to_string(),
                            message: "Non-JSON route plan".to_string(),
                        })?;
                        if val.get("ok").and_then(Value::as_bool) == Some(true) {
                            return Ok((idx, val));
                        }
                        last_err = Some(Error {
                            status,
                            code: val
                                .get("code")
                                .and_then(Value::as_str)
                                .unwrap_or("MESH_ROUTE_FAILED")
                                .to_string(),
                            message: val
                                .get("error")
                                .and_then(Value::as_str)
                                .unwrap_or("Mesh route failed")
                                .to_string(),
                        });
                    }
                    Err(ureq::Error::Status(status, resp)) => {
                        let msg = resp.into_string().unwrap_or_else(|_| format!("HTTP {}", status));
                        let err = Error {
                            status,
                            code: format!("HTTP_{}", status),
                            message: msg,
                        };
                        if (400..500).contains(&status) {
                            return Err(err);
                        }
                        last_err = Some(err);
                    }
                    Err(ureq::Error::Transport(t)) => {
                        last_err = Some(Error {
                            status: 503,
                            code: "NETWORK".to_string(),
                            message: t.to_string(),
                        });
                    }
                }
            }
            Err(last_err.unwrap_or(Error {
                status: 503,
                code: "NETWORK".to_string(),
                message: "All bootstrapHubUrls failed".to_string(),
            }))
        })
        .await
        .map_err(|e| Error {
            status: 500,
            code: "JOIN_ERROR".to_string(),
            message: e.to_string(),
        })?
        .map(|(idx, val)| {
            *self.hub_index.lock().unwrap() = idx;
            val
        })
    }

    pub async fn race_candidate_relays(
        &self,
        candidates: &[Value],
        race_timeout_ms: u64,
    ) -> Vec<Value> {
        let dur = Duration::from_millis(if race_timeout_ms == 0 {
            TIER3_RTT_RACE_TIMEOUT_MS
        } else {
            race_timeout_ms
        });
        let pool: Vec<Value> = candidates
            .iter()
            .filter(|c| {
                c.get("endpoints")
                    .and_then(|e| e.get("wss"))
                    .and_then(Value::as_str)
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
            })
            .take(3)
            .cloned()
            .collect();
        if pool.len() <= 1 {
            return pool;
        }

        let mut handles = Vec::with_capacity(pool.len());
        for cand in pool {
            let probe_fn = self.config.probe_relay_fn.clone();
            handles.push(tokio::spawn(async move {
                let rtt = if let Some(pfn) = probe_fn {
                    match timeout(dur, pfn(cand.clone(), dur)).await {
                        Ok(Ok(ms)) => Some(ms),
                        _ => None,
                    }
                } else {
                    let wss = cand["endpoints"]["wss"].as_str().unwrap_or("");
                    let probe_url = append_ws_query(wss, "probe=1");
                    let t0 = Instant::now();
                    match timeout(dur, connect_async_with_config(probe_url.as_str(), None, true)).await {
                        Ok(Ok((mut ws, _))) => {
                            let _ = ws.close(None).await;
                            Some(t0.elapsed())
                        }
                        _ => None,
                    }
                };
                (cand, rtt)
            }));
        }

        let mut reachable: Vec<(Value, Duration)> = Vec::new();
        let mut unreachable: Vec<Value> = Vec::new();
        for h in handles {
            if let Ok((c, rtt)) = h.await {
                match rtt {
                    Some(d) => reachable.push((c, d)),
                    None => unreachable.push(c),
                }
            }
        }
        reachable.sort_by_key(|x| x.1);
        let mut ordered: Vec<Value> = reachable.into_iter().map(|x| x.0).collect();
        ordered.extend(unreachable);
        ordered
    }

    pub async fn connect_with_plan(self: &Arc<Self>, plan: &Value) -> crate::Result<Value> {
        let t0 = Instant::now();
        let existing_pub = { self.state.lock().await.hub_public_key.clone() };
        let hub_pub = plan
            .get("hubPublicKeyPem")
            .or_else(|| plan.get("hubPublicKeyHex"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or(existing_pub);

        let node_pub = plan
            .get("targetNodePubKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let grant = plan.get("grant").cloned().unwrap_or(Value::Null);
        let sig = plan
            .get("signature")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let route_id = plan
            .get("routeId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let session_id = plan
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let epoch = plan.get("epoch").and_then(Value::as_u64).unwrap_or(1) as u32;

        let check = verify_relay_session_grant(
            &grant,
            &sig,
            &hub_pub,
            Some(&route_id),
            Some(&self.keypair.public_key_hex),
            Some(&node_pub),
            None,
        );
        if !check.ok {
            return Err(Error {
                status: 403,
                code: check.code,
                message: check.error,
            });
        }

        {
            let mut st = self.state.lock().await;
            st.hub_public_key = hub_pub;
            st.session_id = session_id.clone();
            st.route_id = route_id.clone();
            st.epoch = epoch;
            st.target_node_pub_key = node_pub.clone();
        }

        if let Some(tiers) = plan.get("tiers").and_then(Value::as_array) {
            for tier in tiers {
                let mode = tier.get("mode").and_then(Value::as_str).unwrap_or("");
                if mode == "lan_direct" {
                    if let Some(lan_eps) = tier.get("lanEndpoints").and_then(Value::as_array) {
                        if self
                            .race_lan_endpoints(lan_eps, &route_id, epoch, &grant, &sig, &node_pub)
                            .await
                            .is_ok()
                        {
                            self.set_tier("TIER1_LAN", 1, "lan_direct", "lan_direct", t0.elapsed())
                                .await;
                            return Ok(json!({"mode": "lan_direct", "tier": 1, "activeTransportTier": "TIER1_LAN"}));
                        }
                    }
                } else if mode == "p2p_ipv6" {
                    if let Some(ep) = tier.get("endpoint").and_then(Value::as_str) {
                        if self
                            .open_encrypted_socket(
                                ep,
                                &route_id,
                                "p2p_ipv6",
                                epoch,
                                &grant,
                                &sig,
                                &node_pub,
                                Duration::from_millis(TIER2_WEBRTC_TIMEOUT_MS),
                            )
                            .await
                            .is_ok()
                        {
                            self.set_tier("TIER2_WEBRTC_P2P", 2, "p2p_ipv6", "p2p_ipv6", t0.elapsed())
                                .await;
                            return Ok(json!({"mode": "p2p_ipv6", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}));
                        }
                    }
                } else if mode == "p2p_webrtc" || mode == "webrtc_p2p" {
                    if self
                        .open_webrtc_datachannel(tier, &route_id, epoch, &grant, &sig, &node_pub)
                        .await
                        .is_ok()
                    {
                        self.set_tier("TIER2_WEBRTC_P2P", 2, "p2p_webrtc", "p2p_webrtc", t0.elapsed())
                            .await;
                        return Ok(json!({"mode": "p2p_webrtc", "tier": 2, "activeTransportTier": "TIER2_WEBRTC_P2P"}));
                    }
                } else if mode == "regional_relay" {
                    let mut pool: Vec<Value> = tier
                        .get("candidates")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    if pool.is_empty() {
                        if let Some(rel) = tier.get("relay") {
                            pool.push(rel.clone());
                        }
                    }
                    let ranked = self
                        .race_candidate_relays(&pool, TIER3_RTT_RACE_TIMEOUT_MS)
                        .await;
                    for cand in ranked {
                        let Some(wss) = cand
                            .get("endpoints")
                            .and_then(|e| e.get("wss"))
                            .and_then(Value::as_str)
                        else {
                            continue;
                        };
                        let rid = cand
                            .get("relayId")
                            .and_then(Value::as_str)
                            .unwrap_or("relay");
                        if self
                            .open_encrypted_socket(
                                wss,
                                &route_id,
                                rid,
                                epoch,
                                &grant,
                                &sig,
                                &node_pub,
                                Duration::from_millis(2500),
                            )
                            .await
                            .is_ok()
                        {
                            self.set_tier(
                                "TIER3_REGIONAL_RELAY",
                                3,
                                "regional_relay",
                                rid,
                                t0.elapsed(),
                            )
                            .await;
                            return Ok(json!({"mode": "regional_relay", "tier": 3, "relayId": rid, "activeTransportTier": "TIER3_REGIONAL_RELAY"}));
                        }
                    }
                } else if mode == "strict_two_hop" {
                    if let (Some(entry), Some(entry_route)) = (
                        tier.get("entryRelay"),
                        tier.get("entryRouteId").and_then(Value::as_str),
                    ) {
                        if let Some(wss) = entry
                            .get("endpoints")
                            .and_then(|e| e.get("wss"))
                            .and_then(Value::as_str)
                        {
                            let rid = entry
                                .get("relayId")
                                .and_then(Value::as_str)
                                .unwrap_or("entry");
                            if self
                                .open_encrypted_socket(
                                    wss,
                                    entry_route,
                                    rid,
                                    epoch,
                                    &grant,
                                    &sig,
                                    &node_pub,
                                    Duration::from_millis(2500),
                                )
                                .await
                                .is_ok()
                            {
                                self.set_tier(
                                    "TIER3_REGIONAL_RELAY",
                                    3,
                                    "strict_two_hop",
                                    rid,
                                    t0.elapsed(),
                                )
                                .await;
                                return Ok(json!({"mode": "strict_two_hop", "tier": 3, "entryRelayId": rid, "activeTransportTier": "TIER3_REGIONAL_RELAY"}));
                            }
                        }
                    }
                }
            }
        }

        self.set_tier("TIER4_HUB_WSS", 4, "hub_fallback", "hub", t0.elapsed())
            .await;
        Ok(json!({"mode": "hub_fallback", "tier": 4, "activeTransportTier": "TIER4_HUB_WSS"}))
    }

    async fn set_tier(&self, label: &str, tier: u8, mode: &str, relay_id: &str, elapsed: Duration) {
        {
            let mut st = self.state.lock().await;
            st.active_transport_tier = label.to_string();
            st.active_tier = tier;
            st.active_mode = mode.to_string();
            st.active_relay_id = relay_id.to_string();
        }
        *self.tier_cache.lock().unwrap() = label.to_string();
        if !self.config.silent {
            println!("[RedRelay] Transport: {} ({}ms)", label, elapsed.as_millis());
        }
    }

    async fn race_lan_endpoints(
        self: &Arc<Self>,
        lan_eps: &[Value],
        route_id: &str,
        epoch: u32,
        grant: &Value,
        sig: &str,
        node_pub_hex: &str,
    ) -> std::result::Result<(), String> {
        let dur = Duration::from_millis(TIER1_LAN_TIMEOUT_MS);
        for ep in lan_eps {
            let Some(url) = ep.get("endpoint").and_then(Value::as_str) else {
                continue;
            };
            if self
                .open_encrypted_socket(url, route_id, "lan_direct", epoch, grant, sig, node_pub_hex, dur)
                .await
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("No LAN endpoint reachable".to_string())
    }

    async fn open_webrtc_datachannel(
        self: &Arc<Self>,
        tier: &Value,
        route_id: &str,
        epoch: u32,
        grant: &Value,
        sig: &str,
        node_pub_hex: &str,
    ) -> std::result::Result<(), String> {
        let factory = self
            .config
            .webrtc_factory
            .as_ref()
            .ok_or_else(|| "No WebRTC factory installed".to_string())?;
        let peer = factory()?;
        let stun_urls: Vec<String> = tier
            .get("stunUrls")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let sid = grant.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let dur = Duration::from_millis(TIER2_WEBRTC_TIMEOUT_MS);
        if timeout(dur, peer.create_offer(&stun_urls, sid))
            .await
            .map_err(|_| "WebRTC offer timeout".to_string())??
            .is_null()
        {
            peer.close();
            return Err("Invalid WebRTC offer".to_string());
        }
        timeout(dur, peer.wait_for_open(dur))
            .await
            .map_err(|_| "WebRTC open timeout".to_string())??;

        let node_pub = decode_hex32(node_pub_hex, "targetNodePubKey").map_err(|e| e.to_string())?;
        let shared = compute_x25519_shared_secret(&self.keypair.private_key, &node_pub)
            .map_err(|e| e.to_string())?;
        let next_sess = Arc::new(
            MeshSession::new("client", route_id, sid, &shared, epoch).map_err(|e| e.to_string())?,
        );
        let (hs_tx, hs_rx) = oneshot::channel::<std::result::Result<(), MeshCryptoError>>();
        let hs_slot = Arc::new(StdMutex::new(Some(hs_tx)));

        let me = Arc::clone(self);
        let sess_cb = Arc::clone(&next_sess);
        let r_cb = route_id.to_string();
        let s_cb = sid.to_string();
        let n_cb = node_pub_hex.to_string();
        peer.set_on_frame(Arc::new(move |frame| {
            Self::handle_inbound_frame(
                &me,
                &frame,
                &sess_cb,
                &r_cb,
                &s_cb,
                &n_cb,
                &hs_slot,
            );
        }));

        let hs_salt: [u8; 32] = Sha256::digest(format!("{}:handshake", route_id).as_bytes()).into();
        let hs_key: [u8; 32] = hkdf_sha256(&shared, &hs_salt, b"redrelay-mesh-v1:handshake", 32)
            .try_into()
            .unwrap();
        let hs_plain = json!({"type": "mesh_handshake", "grant": grant, "signature": sig});
        let hs_frame = encrypt_frame(
            &hs_key,
            route_id,
            DIR_C2N,
            epoch,
            1,
            hs_plain.to_string().as_bytes(),
            FLAG_HANDSHAKE,
            Some(&self.keypair.public_key),
            false,
        )
        .map_err(|e| e.to_string())?;
        next_sess.set_send_seq_no(1);
        peer.send_frame(&hs_frame).await?;
        match timeout(dur, hs_rx).await {
            Ok(Ok(Ok(()))) => {
                let mut st = self.state.lock().await;
                st.webrtc = Some(peer);
                st.session = Some(next_sess);
                Ok(())
            }
            _ => {
                peer.close();
                Err("WebRTC RRM1 handshake failed".to_string())
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn open_encrypted_socket(
        self: &Arc<Self>,
        endpoint: &str,
        route_id: &str,
        relay_id: &str,
        epoch: u32,
        grant: &Value,
        sig: &str,
        node_pub_hex: &str,
        conn_timeout: Duration,
    ) -> std::result::Result<(), String> {
        let node_pub = decode_hex32(node_pub_hex, "targetNodePubKey").map_err(|e| e.to_string())?;
        let shared = compute_x25519_shared_secret(&self.keypair.private_key, &node_pub)
            .map_err(|e| e.to_string())?;
        let sid = grant.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let next_sess = Arc::new(
            MeshSession::new("client", route_id, sid, &shared, epoch).map_err(|e| e.to_string())?,
        );

        let ws_url = append_ws_query(endpoint, &format!("routeId={}&side=a", route_id));
        let (ws_stream, _) = timeout(conn_timeout, connect_async_with_config(ws_url.as_str(), None, true))
            .await
            .map_err(|_| "WebSocket connect timeout".to_string())?
            .map_err(|e| e.to_string())?;

        let (mut write, mut read) = ws_stream.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if write.send(Message::Binary(frame)).await.is_err() {
                    break;
                }
            }
            let _ = write.close().await;
        });

        let (hs_tx, hs_rx) = oneshot::channel::<std::result::Result<(), MeshCryptoError>>();
        let hs_slot = Arc::new(StdMutex::new(Some(hs_tx)));
        let me = Arc::clone(self);
        let sess_r = Arc::clone(&next_sess);
        let r_str = route_id.to_string();
        let s_str = sid.to_string();
        let n_str = node_pub_hex.to_string();
        let hs_slot_r = Arc::clone(&hs_slot);

        tokio::spawn(async move {
            while let Some(msg_res) = read.next().await {
                match msg_res {
                    Ok(Message::Binary(data)) => {
                        Self::handle_inbound_frame(
                            &me,
                            &data,
                            &sess_r,
                            &r_str,
                            &s_str,
                            &n_str,
                            &hs_slot_r,
                        );
                    }
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
            if let Some(tx) = hs_slot_r.lock().unwrap().take() {
                let _ = tx.send(Err(MeshCryptoError::new(
                    "SOCKET_CLOSED",
                    "WebSocket closed before handshake ack",
                )));
            }
        });

        let hs_salt: [u8; 32] = Sha256::digest(format!("{}:handshake", route_id).as_bytes()).into();
        let hs_key: [u8; 32] = hkdf_sha256(&shared, &hs_salt, b"redrelay-mesh-v1:handshake", 32)
            .try_into()
            .unwrap();
        let hs_plain = json!({"type": "mesh_handshake", "grant": grant, "signature": sig});
        let hs_frame = encrypt_frame(
            &hs_key,
            route_id,
            DIR_C2N,
            epoch,
            1,
            hs_plain.to_string().as_bytes(),
            FLAG_HANDSHAKE,
            Some(&self.keypair.public_key),
            false,
        )
        .map_err(|e| e.to_string())?;
        next_sess.set_send_seq_no(1);
        out_tx
            .send(hs_frame)
            .map_err(|_| "WebSocket writer closed".to_string())?;

        match timeout(conn_timeout, hs_rx).await {
            Ok(Ok(Ok(()))) => {
                let mut st = self.state.lock().await;
                st.ws_tx = Some(out_tx);
                st.session = Some(next_sess);
                st.route_id = route_id.to_string();
                st.epoch = epoch;
                st.active_relay_id = relay_id.to_string();
                st.ws_open = true;
                Ok(())
            }
            Ok(Ok(Err(e))) => Err(e.to_string()),
            _ => Err("Handshake confirm timeout".to_string()),
        }
    }

    fn handle_inbound_frame(
        me: &Arc<Self>,
        frame: &[u8],
        sess: &Arc<MeshSession>,
        route_id: &str,
        session_id: &str,
        node_pub_hex: &str,
        hs_slot: &Arc<StdMutex<Option<oneshot::Sender<std::result::Result<(), MeshCryptoError>>>>>,
    ) {
        let Ok((hdr, pt)) = sess.decrypt_frame(frame) else {
            if let Some(tx) = hs_slot.lock().unwrap().take() {
                let _ = tx.send(Err(MeshCryptoError::new(
                    "GCM_AUTH_FAIL",
                    "Handshake decrypt failed",
                )));
            }
            return;
        };
        let Ok(payload) = serde_json::from_slice::<Value>(&pt) else {
            return;
        };
        let msg_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
        if hdr.flags == FLAG_KEY_CONFIRM && msg_type == "mesh_handshake_ack" {
            let tag = payload
                .get("confirmTag")
                .and_then(Value::as_str)
                .unwrap_or("");
            let ok = verify_handshake_confirm_tag(
                tag,
                &sess.confirm_key(),
                route_id,
                session_id,
                &me.keypair.public_key_hex,
                node_pub_hex,
                "node",
            );
            if let Some(tx) = hs_slot.lock().unwrap().take() {
                if ok {
                    let _ = tx.send(Ok(()));
                } else {
                    let _ = tx.send(Err(MeshCryptoError::new(
                        "MITM_CONFIRM_TAG",
                        "Handshake confirmTag mismatch",
                    )));
                }
            }
            return;
        }
        if msg_type == "migrate_relay" {
            let me2 = Arc::clone(me);
            let pl = payload.clone();
            tokio::spawn(async move {
                let _ = me2.migrate_to(&pl).await;
            });
            return;
        }
        if let Some(id) = payload.get("id").and_then(Value::as_str) {
            if let Some(req) = me.pending.lock().unwrap().remove(id) {
                if payload.get("ok").and_then(Value::as_bool) == Some(true) {
                    let _ = req.tx.send(Ok(payload));
                } else {
                    let _ = req.tx.send(Err(Error {
                        status: 500,
                        code: payload
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("MESH_CMD_ERROR")
                            .to_string(),
                        message: payload
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("Mesh command failed")
                            .to_string(),
                    }));
                }
            }
        }
    }

    pub async fn is_active(&self) -> bool {
        let st = self.state.lock().await;
        let rtc_ok = st.webrtc.as_ref().map(|r| r.is_open()).unwrap_or(false);
        let ws_ok = st.ws_open && st.ws_tx.is_some();
        let sess_ok = st.session.as_ref().map(|s| !s.is_closed()).unwrap_or(false);
        (rtc_ok || ws_ok) && sess_ok
    }

    pub async fn send_command(&self, cmd: &[Value], timeout_ms: u64) -> crate::Result<Value> {
        self.send_payload(json!({"cmd": cmd, "db": self.config.db}), timeout_ms)
            .await
    }

    pub async fn send_pipeline(
        &self,
        commands: &[Vec<Value>],
        atomic: bool,
        timeout_ms: u64,
    ) -> crate::Result<Value> {
        if commands.len() > MAX_MESH_PIPELINE_CMDS {
            return Err(Error {
                status: 400,
                code: "PIPELINE_TOO_LARGE".to_string(),
                message: format!("Mesh pipeline exceeds max {} commands", MAX_MESH_PIPELINE_CMDS),
            });
        }
        self.send_payload(
            json!({"pipeline": commands, "atomic": atomic, "db": self.config.db}),
            timeout_ms,
        )
        .await
    }

    async fn send_payload(&self, mut body: Value, timeout_ms: u64) -> crate::Result<Value> {
        let id = format!("rs-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        body["id"] = json!(id);
        body["correlationId"] = json!(format!("cid_{}", id));

        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(
            id.clone(),
            PendingReq {
                wire_obj: body.clone(),
                tx,
            },
        );

        if !self.migrating.load(Ordering::Relaxed) {
            let (sess_opt, rtc_opt, ws_opt) = {
                let st = self.state.lock().await;
                (st.session.clone(), st.webrtc.clone(), st.ws_tx.clone())
            };
            if let Some(sess) = sess_opt {
                let frame = sess
                    .encrypt_json(&body, FLAG_DATA, None)
                    .map_err(|e| Error {
                        status: 500,
                        code: e.code,
                        message: e.message,
                    })?;
                if let Some(rtc) = rtc_opt {
                    if rtc.is_open() {
                        rtc.send_frame(&frame).await.map_err(|e| Error {
                            status: 503,
                            code: "WEBRTC_SEND_ERR".to_string(),
                            message: e,
                        })?;
                    } else if let Some(ws_tx) = ws_opt {
                        let _ = ws_tx.send(frame);
                    }
                } else if let Some(ws_tx) = ws_opt {
                    let _ = ws_tx.send(frame);
                }
            }
        }

        match timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(Error {
                status: 503,
                code: "CLOSED".to_string(),
                message: "Mesh tunnel closed".to_string(),
            }),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(Error {
                    status: 504,
                    code: "TIMEOUT".to_string(),
                    message: "Mesh request timeout".to_string(),
                })
            }
        }
    }

    pub async fn migrate_to(self: &Arc<Self>, migrate_frame: &Value) -> crate::Result<Value> {
        let t0 = Instant::now();
        self.migrating.store(true, Ordering::SeqCst);

        let (old_sess, old_rtc, old_epoch, hub_pub, node_pub) = {
            let mut st = self.state.lock().await;
            (
                st.session.clone(),
                st.webrtc.take(),
                st.epoch,
                st.hub_public_key.clone(),
                st.target_node_pub_key.clone(),
            )
        };

        let target_tier = migrate_frame.get("tier").and_then(Value::as_u64).unwrap_or(3);
        let relay_ep = migrate_frame
            .get("relayEndpoint")
            .and_then(Value::as_str)
            .unwrap_or("");
        if target_tier == 4 || relay_ep.is_empty() {
            {
                let mut st = self.state.lock().await;
                st.ws_tx = None;
                st.ws_open = false;
                st.session = None;
            }
            self.set_tier("TIER4_HUB_WSS", 4, "hub_fallback", "hub", t0.elapsed())
                .await;
            self.migrating.store(false, Ordering::SeqCst);
            if let Some(s) = old_sess {
                s.close();
            }
            if let Some(r) = old_rtc {
                r.close();
            }
            return Ok(json!({"tier": 4, "mode": "hub_fallback"}));
        }

        let new_route_id = migrate_frame
            .get("newRouteId")
            .or_else(|| migrate_frame.get("routeId"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let new_relay_id = migrate_frame
            .get("relayId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let new_epoch = migrate_frame
            .get("epoch")
            .and_then(Value::as_u64)
            .unwrap_or((old_epoch + 1) as u64) as u32;
        let grant = migrate_frame.get("grant").cloned().unwrap_or(Value::Null);
        let sig = migrate_frame
            .get("signature")
            .and_then(Value::as_str)
            .unwrap_or("");

        let check = verify_relay_session_grant(
            &grant,
            sig,
            &hub_pub,
            Some(new_route_id),
            Some(&self.keypair.public_key_hex),
            Some(&node_pub),
            None,
        );
        if !check.ok {
            self.migrating.store(false, Ordering::SeqCst);
            return Err(Error {
                status: 403,
                code: check.code,
                message: check.error,
            });
        }

        let deadline = migrate_frame
            .get("deadlineMs")
            .and_then(Value::as_u64)
            .unwrap_or(450)
            .min(450);
        if let Err(err) = self
            .open_encrypted_socket(
                relay_ep,
                new_route_id,
                new_relay_id,
                new_epoch,
                &grant,
                sig,
                &node_pub,
                Duration::from_millis(deadline),
            )
            .await
        {
            self.migrating.store(false, Ordering::SeqCst);
            return Err(Error {
                status: 503,
                code: "MIGRATE_FAILED".to_string(),
                message: err,
            });
        }

        self.set_tier(
            "TIER3_REGIONAL_RELAY",
            3,
            "regional_relay",
            new_relay_id,
            t0.elapsed(),
        )
        .await;
        self.migrating.store(false, Ordering::SeqCst);

        let wires: Vec<Value> = {
            let map = self.pending.lock().unwrap();
            map.values().map(|r| r.wire_obj.clone()).collect()
        };
        let mut replayed = 0usize;
        {
            let st = self.state.lock().await;
            if let (Some(sess), Some(ws_tx)) = (&st.session, &st.ws_tx) {
                for w in wires {
                    if let Ok(frame) = sess.encrypt_json(&w, FLAG_DATA, None) {
                        if ws_tx.send(frame).is_ok() {
                            replayed += 1;
                        }
                    }
                }
            }
        }
        if let Some(s) = old_sess {
            s.close();
        }
        if let Some(r) = old_rtc {
            r.close();
        }
        Ok(json!({
            "tier": 3,
            "relayId": new_relay_id,
            "elapsedMs": t0.elapsed().as_millis() as u64,
            "replayed": replayed,
        }))
    }

    pub async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        {
            let mut st = self.state.lock().await;
            if let Some(s) = st.session.take() {
                s.close();
            }
            if let Some(r) = st.webrtc.take() {
                r.close();
            }
            st.ws_tx = None;
            st.ws_open = false;
        }
        let mut pending = self.pending.lock().unwrap();
        pending.clear();
    }
}
