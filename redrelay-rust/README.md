# 🦀 `redrelay-rust` — Sync & Async Tokio SDK for RedRelay (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay-v3.4.0-dea584?style=for-the-badge&logo=rust)](./Cargo.toml)
[![Conformance](https://img.shields.io/badge/RRM1-Golden%20Vectors-00e599?style=for-the-badge)](../docs/conformance/rrm1-vectors.json)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Rust SDK for RedRelay `v3.4.0` providing both synchronous (`Client`) and `tokio` async (`AsyncClient` + `MeshClient`) APIs with Zero-Trust `RRM1` E2EE, `tokio-tungstenite` (`TCP_NODELAY`, no compression), and an optional `webrtc` Cargo feature flag.

## Install (`v3.4.0`)

```toml
[dependencies]
redrelay = "3.4.0"
# Optional WebRTC feature flag:
# redrelay = { version = "3.4.0", features = ["webrtc"] }
```

## Quick Start

```rust
use redrelay::{Client, SetOptions};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::from_env()?;
    client.set_with_options("hello", "world", SetOptions { ex: Some(60), ..Default::default() })?;
    println!("{:?} ({})", client.get("hello")?, client.active_transport_tier());
    Ok(())
}
```

## Features (`v3.4.0`)
- **`RRM1` E2EE (`src/mesh_crypto.rs`):** `x25519-dalek` v2 (with `was_contributory()` all-zero check), `ed25519-dalek` v2 (`REDRELAY-MESH-GRANT-V1\n` & `REDRELAY-WEBRTC-SIGNAL-V1\n`), `hkdf`/`hmac`/`sha2`, `aes-gcm` with `c2n`/`n2c` AAD labels and fixed padding buckets.
- **4-Tier Waterfall (`src/mesh_client.rs`):** `TIER1_LAN` (`250 ms`), `TIER2_WEBRTC_P2P` (`1500 ms` timeout, trait fallback when optional `webrtc` feature is disabled), `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 RTT race), `TIER4_HUB_WSS`.
- **Full Command & Resilience Parity:** Happy Eyeballs (`150 ms` stagger), `bootstrap_hub_urls`, `< 500 ms` `migrate_to`, single-frame encrypted `send_pipeline` (up to 500 cmds), `429` jittered backoff (never retrying backpressure 429s), and full Redis command helpers on both `Client` and `AsyncClient`.

## Verification

```bash
cargo test --verbose
```

See root [`README.md`](../README.md) and [`docs/conformance/rrm1-vectors.json`](../docs/conformance/rrm1-vectors.json).
