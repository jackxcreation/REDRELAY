use futures_util::{SinkExt, StreamExt};
use redrelay::mesh_crypto::{
    compute_handshake_confirm_tag, compute_x25519_shared_secret, decrypt_frame,
    derive_session_keys, encrypt_frame, extract_dtls_fingerprint_from_sdp,
    generate_x25519_keypair, hkdf_sha256, parse_frame_header, select_padding_bucket,
    verify_relay_session_grant, verify_webrtc_signal_envelope, x25519_public_from_private,
    canonical_json, MeshSession, DIR_C2N, FLAG_DATA, FLAG_HANDSHAKE, FLAG_KEY_CONFIRM,
    GRANT_DOMAIN_PREFIX,
};
use redrelay::mesh_client::{MeshClient, MeshConfig, TIER3_RTT_RACE_TIMEOUT_MS};
use redrelay::webrtc_transport::{encode_chunked_frames, ChunkReassembler};
use redrelay::{AsyncClient, AsyncClientOptions, Client};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener as TokioTcpListener;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::tungstenite::protocol::Message;

fn load_vectors() -> Value {
    let candidates = [
        PathBuf::from("docs/conformance/rrm1-vectors.json"),
        PathBuf::from("../docs/conformance/rrm1-vectors.json"),
    ];
    for p in candidates {
        if let Ok(raw) = std::fs::read_to_string(&p) {
            return serde_json::from_str(&raw).expect("valid rrm1-vectors.json");
        }
    }
    panic!("Cannot locate docs/conformance/rrm1-vectors.json");
}

fn decode32(hex_str: &str) -> [u8; 32] {
    hex::decode(hex_str).unwrap().try_into().unwrap()
}

#[test]
fn conformance_x25519_hkdf_and_zero_point() {
    let vec = load_vectors();
    let xk = &vec["x25519Hkdf"];

    let c_priv = decode32(xk["clientPrivHex"].as_str().unwrap());
    let c_pub = x25519_public_from_private(&c_priv);
    assert_eq!(hex::encode(c_pub), xk["clientPubHex"].as_str().unwrap());

    let n_priv = decode32(xk["nodePrivHex"].as_str().unwrap());
    let n_pub = x25519_public_from_private(&n_priv);
    assert_eq!(hex::encode(n_pub), xk["nodePubHex"].as_str().unwrap());

    let shared = compute_x25519_shared_secret(&c_priv, &n_pub).unwrap();
    assert_eq!(hex::encode(shared), xk["sharedSecretHex"].as_str().unwrap());

    let route_id = xk["routeId"].as_str().unwrap();
    let session_id = xk["sessionId"].as_str().unwrap();
    let sk = derive_session_keys(&shared, route_id, session_id).unwrap();
    assert_eq!(hex::encode(sk.c2n_key), xk["c2nKeyHex"].as_str().unwrap());
    assert_eq!(hex::encode(sk.n2c_key), xk["n2cKeyHex"].as_str().unwrap());
    assert_eq!(
        hex::encode(sk.confirm_key),
        xk["confirmKeyHex"].as_str().unwrap()
    );

    let c_tag = compute_handshake_confirm_tag(
        &sk.confirm_key,
        route_id,
        session_id,
        xk["clientPubHex"].as_str().unwrap(),
        xk["nodePubHex"].as_str().unwrap(),
        "client",
    )
    .unwrap();
    assert_eq!(c_tag, xk["clientConfirmTagHex"].as_str().unwrap());

    let n_tag = compute_handshake_confirm_tag(
        &sk.confirm_key,
        route_id,
        session_id,
        xk["clientPubHex"].as_str().unwrap(),
        xk["nodePubHex"].as_str().unwrap(),
        "node",
    )
    .unwrap();
    assert_eq!(n_tag, xk["nodeReadyTagHex"].as_str().unwrap());

    let zero_peer = decode32(xk["lowOrderZeroPubHex"].as_str().unwrap());
    let zero_res = compute_x25519_shared_secret(&c_priv, &zero_peer);
    assert!(zero_res.is_err());
    assert_eq!(zero_res.unwrap_err().code, "ALL_ZERO_SECRET");
}

#[test]
fn conformance_ed25519_grant_and_webrtc_signal() {
    let vec = load_vectors();
    let eg = &vec["ed25519Grant"];
    let grant = &eg["grant"];
    assert_eq!(canonical_json(grant), eg["grantCanonical"].as_str().unwrap());

    let now_sec = eg["nowSec"].as_i64().unwrap();
    for key_field in ["hubPubHex", "hubPubPem"] {
        let res = verify_relay_session_grant(
            grant,
            eg["grantSignatureB64u"].as_str().unwrap(),
            eg[key_field].as_str().unwrap(),
            grant["routeId"].as_str(),
            grant["clientEphemeralPubKey"].as_str(),
            grant["targetNodePubKey"].as_str(),
            Some(now_sec),
        );
        assert!(res.ok, "{}: {}", key_field, res.error);
    }

    let swap = verify_relay_session_grant(
        grant,
        eg["grantSignatureB64u"].as_str().unwrap(),
        eg["hubPubHex"].as_str().unwrap(),
        grant["routeId"].as_str(),
        Some(&"ff".repeat(32)),
        grant["targetNodePubKey"].as_str(),
        Some(now_sec),
    );
    assert!(!swap.ok);
    assert_eq!(swap.code, "MITM_CLIENT_KEY_SWAP");

    let ws_vec = &vec["webrtcSignalEnvelope"];
    let ws_env = &ws_vec["envelope"];
    let ws_now = ws_vec["nowSec"].as_i64().unwrap();
    let wr_ok = verify_webrtc_signal_envelope(
        ws_env,
        ws_vec["signatureB64u"].as_str().unwrap(),
        eg["hubPubHex"].as_str().unwrap(),
        ws_env["sessionId"].as_str(),
        ws_vec["sdp"].as_str(),
        ws_vec["expectedFingerprint"].as_str(),
        Some(ws_now),
    );
    assert!(wr_ok.ok, "{}", wr_ok.error);
    assert_eq!(
        extract_dtls_fingerprint_from_sdp(ws_vec["sdp"].as_str().unwrap()),
        ws_vec["expectedFingerprint"].as_str().unwrap()
    );

    let bad_fp = format!("{}00", "00:".repeat(31));
    let wr_bad = verify_webrtc_signal_envelope(
        ws_env,
        ws_vec["signatureB64u"].as_str().unwrap(),
        eg["hubPubHex"].as_str().unwrap(),
        ws_env["sessionId"].as_str(),
        ws_vec["sdp"].as_str(),
        Some(&bad_fp),
        Some(ws_now),
    );
    assert!(!wr_bad.ok);
    assert_eq!(wr_bad.code, "MITM_DTLS_MISMATCH");
}

#[test]
fn conformance_aes_gcm_and_webrtc_chunking() {
    let vec = load_vectors();
    let af = &vec["aesGcmFrame"];
    let key = decode32(af["c2nKeyHex"].as_str().unwrap());
    let route_id = af["routeId"].as_str().unwrap();
    let epoch = af["epoch"].as_u64().unwrap() as u32;
    let seq_no = af["seqNo"].as_u64().unwrap();
    let pt = af["plaintextUtf8"].as_str().unwrap().as_bytes();

    for bc in af["bucketCases"].as_array().unwrap() {
        let raw_len = bc["rawPayloadLen"].as_u64().unwrap() as usize;
        let exp = bc["paddedBucketBytes"].as_u64().unwrap() as usize;
        assert_eq!(select_padding_bucket(4 + raw_len), exp);
    }

    let frame = encrypt_frame(&key, route_id, DIR_C2N, epoch, seq_no, pt, FLAG_DATA, None, true).unwrap();
    assert_eq!(hex::encode(&frame), af["frameHex"].as_str().unwrap());

    let (_, dec) = decrypt_frame(&key, &frame, Some(route_id), Some(DIR_C2N), Some(epoch), 0).unwrap();
    assert_eq!(dec, pt);

    let mut tampered = frame.clone();
    let last = tampered.len() - 1;
    tampered[last] ^= 0x01;
    assert_eq!(
        decrypt_frame(&key, &tampered, Some(route_id), Some(DIR_C2N), Some(epoch), 0)
            .unwrap_err()
            .code,
        "GCM_AUTH_FAIL"
    );

    assert_eq!(
        decrypt_frame(&key, &frame, Some(route_id), Some(DIR_C2N), Some(epoch), seq_no)
            .unwrap_err()
            .code,
        "REPLAY_DETECTED"
    );

    let hs_vec = &af["handshake"];
    let hs_key = decode32(hs_vec["handshakeKeyHex"].as_str().unwrap());
    let hs_cpub = decode32(hs_vec["clientEphemeralPubHex"].as_str().unwrap());
    let hs_frame = encrypt_frame(
        &hs_key,
        route_id,
        DIR_C2N,
        epoch,
        1,
        hs_vec["plaintextUtf8"].as_str().unwrap().as_bytes(),
        FLAG_HANDSHAKE,
        Some(&hs_cpub),
        true,
    )
    .unwrap();
    assert_eq!(hex::encode(&hs_frame), hs_vec["frameHex"].as_str().unwrap());

    let wc = &vec["webrtcChunking"];
    let small_raw = hex::decode(wc["smallRawHex"].as_str().unwrap()).unwrap();
    let small_pkts = encode_chunked_frames(&small_raw, None).unwrap();
    assert_eq!(small_pkts.len(), 1);
    assert_eq!(
        hex::encode(&small_pkts[0]),
        wc["smallPacketsHex"].as_array().unwrap()[0].as_str().unwrap()
    );

    let exp_large = wc["largePacketsHex"].as_array().unwrap();
    let mut re = ChunkReassembler::new();
    assert!(re
        .push(&hex::decode(exp_large[2].as_str().unwrap()).unwrap())
        .unwrap()
        .is_none());
    assert!(re
        .push(&hex::decode(exp_large[0].as_str().unwrap()).unwrap())
        .unwrap()
        .is_none());
    let full = re
        .push(&hex::decode(exp_large[1].as_str().unwrap()).unwrap())
        .unwrap()
        .expect("complete");
    assert_eq!(
        hex::encode(Sha256::digest(&full)),
        wc["largeRawSha256Hex"].as_str().unwrap()
    );
    let mid = wc["largeMsgId"].as_u64().unwrap() as u32;
    let re_enc = encode_chunked_frames(&full, Some(mid)).unwrap();
    assert_eq!(re_enc.len(), exp_large.len());
    for (got, want) in re_enc.iter().zip(exp_large.iter()) {
        assert_eq!(hex::encode(got), want.as_str().unwrap());
    }
}

fn read_full_http_request(stream: &mut std::net::TcpStream) -> String {
    let mut raw = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_len: usize = 0;
    loop {
        let Ok(n) = stream.read(&mut tmp) else {
            break;
        };
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&tmp[..n]);
        if header_end.is_none() {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                let end = pos + 4;
                header_end = Some(end);
                let hdrs = String::from_utf8_lossy(&raw[..end]);
                for line in hdrs.lines() {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
            }
        }
        if let Some(end) = header_end {
            if raw.len() >= end + content_len {
                break;
            }
        }
    }
    String::from_utf8_lossy(&raw).to_string()
}

#[test]
fn rate_limit_429_backoff_and_backpressure_sync() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_srv = Arc::clone(&hits);

    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let mut stream = stream;
            let req = read_full_http_request(&mut stream);
            let count = hits_srv.fetch_add(1, Ordering::SeqCst) + 1;
            let (status, body) = if req.contains("RATE_TEST") && count == 1 {
                ("429 Too Many Requests", r#"{"ok":false,"error":"Token rate limit exceeded","code":"RATE_LIMIT"}"#)
            } else if req.contains("BACKPRESSURE_TEST") {
                ("429 Too Many Requests", r#"{"ok":false,"error":"Node backpressure queue full","code":"BACKPRESSURE"}"#)
            } else if req.contains("DBSIZE") {
                ("200 OK", r#"{"ok":true,"result":9}"#)
            } else {
                ("200 OK", r#"{"ok":true,"result":"OK"}"#)
            };
            let resp = format!(
                "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status,
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });

    let c = Client::new(&format!("http://tok123@{}/0?insecure=1", addr))
        .unwrap()
        .rate_limit_backoff(50, 80);
    assert_eq!(c.active_transport_tier(), "TIER4_HUB_HTTPS");
    assert_eq!(c.cmd(&[json!("RATE_TEST")]).unwrap(), json!("OK"));
    assert_eq!(hits.load(Ordering::SeqCst), 2);

    hits.store(0, Ordering::SeqCst);
    let bp = c.cmd(&[json!("BACKPRESSURE_TEST")]);
    assert!(bp.is_err());
    assert_eq!(bp.unwrap_err().status, 429);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(c.dbsize().unwrap(), 9);
}

#[tokio::test]
async fn async_happy_eyeballs_rtt_race_and_mesh_e2e() {
    let winner = MeshClient::happy_eyeballs_race(
        Some(|| async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            Ok::<_, &str>("v6")
        }),
        Some(|| async { Ok::<_, &str>("v4") }),
        Duration::from_millis(50),
        Duration::from_millis(1000),
    )
    .await
    .unwrap();
    assert_eq!(winner, "v4");

    let mc = MeshClient::new(MeshConfig {
        base_url: "https://hub.example".to_string(),
        bootstrap_hub_urls: vec![],
        token: "tok".to_string(),
        node_id: Some("n1".to_string()),
        db: 0,
        relay_policy: "auto".to_string(),
        region: String::new(),
        country: String::new(),
        continent: String::new(),
        silent: true,
        probe_relay_fn: Some(Arc::new(|cand, _| {
            Box::pin(async move {
                match cand["relayId"].as_str().unwrap_or("") {
                    "r1" => Ok(Duration::from_millis(140)),
                    "r2" => Ok(Duration::from_millis(12)),
                    _ => Ok(Duration::from_millis(80)),
                }
            })
        })),
        webrtc_factory: None,
    });

    let ranked = mc
        .race_candidate_relays(
            &[
                json!({"relayId": "r1", "endpoints": {"wss": "wss://r1.example"}}),
                json!({"relayId": "r2", "endpoints": {"wss": "wss://r2.example"}}),
                json!({"relayId": "r3", "endpoints": {"wss": "wss://r3.example"}}),
            ],
            TIER3_RTT_RACE_TIMEOUT_MS,
        )
        .await;
    assert_eq!(ranked[0]["relayId"], json!("r2"));

    use ed25519_dalek::{Signer, SigningKey};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    let seed = [7u8; 32];
    let sk = SigningKey::from_bytes(&seed);
    let hub_pub_hex = hex::encode(sk.verifying_key().to_bytes());
    let node_kp = generate_x25519_keypair();
    let session_id = "sess-rust-e2e";
    let route_1 = "aa".repeat(16);
    let route_2 = "bb".repeat(16);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() as i64;

    let make_grant = |rid: &str| {
        let g = json!({
            "iss": "redrelay-hub",
            "aud": "redrelay-mesh",
            "sessionId": session_id,
            "routeId": rid,
            "clientEphemeralPubKey": mc.public_key_hex(),
            "targetNodePubKey": node_kp.public_key_hex,
            "db": 0,
            "permissions": ["READ", "WRITE"],
            "keyPrefix": "",
            "iat": now - 1,
            "exp": now + 25,
        });
        let input = format!("{}{}", GRANT_DOMAIN_PREFIX, canonical_json(&g));
        let sig = sk.sign(input.as_bytes());
        (g, URL_SAFE_NO_PAD.encode(sig.to_bytes()))
    };

    let spawn_relay = |n_priv: [u8; 32], n_pub_hex: String, sid: &'static str| async move {
        let listener = TokioTcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let n_pub_hex = n_pub_hex.clone();
                tokio::spawn(async move {
                    let Ok(ws) = accept_async(stream).await else { return; };
                    let (mut write, mut read) = ws.split();
                    let mut sess: Option<MeshSession> = None;
                    while let Some(Ok(Message::Binary(frame))) = read.next().await {
                        let hdr = parse_frame_header(&frame).unwrap();
                        if hdr.flags == FLAG_HANDSHAKE {
                            let cpub = decode32(hdr.client_ephemeral_pub_key.as_ref().unwrap());
                            let shared = compute_x25519_shared_secret(&n_priv, &cpub).unwrap();
                            let salt: [u8; 32] = Sha256::digest(format!("{}:handshake", hdr.route_id).as_bytes()).into();
                            let hs_key: [u8; 32] = hkdf_sha256(&shared, &salt, b"redrelay-mesh-v1:handshake", 32).try_into().unwrap();
                            decrypt_frame(&hs_key, &frame, Some(&hdr.route_id), Some(DIR_C2N), Some(hdr.epoch), 0).unwrap();
                            let s = MeshSession::new("node", &hdr.route_id, sid, &shared, hdr.epoch).unwrap();
                            s.set_last_accepted_seq_no(1);
                            let tag = compute_handshake_confirm_tag(&s.confirm_key(), &hdr.route_id, sid, hdr.client_ephemeral_pub_key.as_ref().unwrap(), &n_pub_hex, "node").unwrap();
                            let ack = s.encrypt_json(&json!({"type": "mesh_handshake_ack", "confirmTag": tag}), FLAG_KEY_CONFIRM, None).unwrap();
                            let _ = write.send(Message::Binary(ack)).await;
                            sess = Some(s);
                        } else if let Some(ref s) = sess {
                            let (_, pt) = s.decrypt_frame(&frame).unwrap();
                            let req: Value = serde_json::from_slice(&pt).unwrap();
                            let resp = if req.get("pipeline").is_some() {
                                s.encrypt_json(&json!({"id": req["id"], "ok": true, "results": ["OK", 1]}), FLAG_DATA, None).unwrap()
                            } else {
                                s.encrypt_json(&json!({"id": req["id"], "ok": true, "result": "PONG"}), FLAG_DATA, None).unwrap()
                            };
                            let _ = write.send(Message::Binary(resp)).await;
                        }
                    }
                });
            }
        });
        format!("ws://{}/relay", addr)
    };

    let ep1 = spawn_relay(node_kp.private_key, node_kp.public_key_hex.clone(), session_id).await;
    let ep2 = spawn_relay(node_kp.private_key, node_kp.public_key_hex.clone(), session_id).await;

    let (g1, sig1) = make_grant(&route_1);
    let plan = json!({
        "sessionId": session_id,
        "routeId": route_1,
        "epoch": 1,
        "hubPublicKeyHex": hub_pub_hex,
        "targetNodePubKey": node_kp.public_key_hex,
        "grant": g1,
        "signature": sig1,
        "tiers": [{"mode": "regional_relay", "candidates": [{"relayId": "r1", "endpoints": {"wss": ep1}}]}]
    });

    let c_res = mc.connect_with_plan(&plan).await.unwrap();
    assert_eq!(c_res["tier"], json!(3));
    assert_eq!(mc.active_transport_tier(), "TIER3_REGIONAL_RELAY");
    assert_eq!(mc.send_command(&[json!("PING")], 2000).await.unwrap()["result"], json!("PONG"));
    assert_eq!(mc.send_pipeline(&[vec![json!("SET"), json!("k"), json!("v")], vec![json!("INCR"), json!("n")]], false, 2000).await.unwrap()["results"], json!(["OK", 1]));

    let (g2, sig2) = make_grant(&route_2);
    let m_res = mc.migrate_to(&json!({
        "tier": 3,
        "newRouteId": route_2,
        "relayId": "r2",
        "relayEndpoint": ep2,
        "epoch": 2,
        "grant": g2,
        "signature": sig2,
        "deadlineMs": 450,
    })).await.unwrap();
    assert_eq!(m_res["relayId"], json!("r2"));
    assert_eq!(mc.send_command(&[json!("PING")], 2000).await.unwrap()["result"], json!("PONG"));

    let _ac = AsyncClient::new("redrelay://tok@127.0.0.1:9999/0?insecure=1", AsyncClientOptions::default()).unwrap();
    assert_eq!(_ac.active_transport_tier(), "TIER4_HUB_HTTPS");
    mc.close().await;
}
