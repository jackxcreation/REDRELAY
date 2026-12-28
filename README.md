<div align="center">

**🌐 Language:** **English** · [हिन्दी](docs/i18n/README.hi.md) · [Español](docs/i18n/README.es.md) · [Français](docs/i18n/README.fr.md) · [Deutsch](docs/i18n/README.de.md) · [Português](docs/i18n/README.pt.md) · [العربية](docs/i18n/README.ar.md) · [日本語](docs/i18n/README.ja.md) · [한국어](docs/i18n/README.ko.md) · [中文](docs/i18n/README.zh.md) · [Русский](docs/i18n/README.ru.md) · [Bahasa Indonesia](docs/i18n/README.id.md) · [Türkçe](docs/i18n/README.tr.md) · [Kiswahili](docs/i18n/README.sw.md)

# ⚡ RedRelay — Zero-Trust Self-Hosted Edge Redis Cloud & Distributed Mesh

### Turn Any Android Phone, Termux Device, PC, VPS, or Cloud Container Into an End-to-End Encrypted Redis Cloud — Zero Open Ports, 4-Tier Automatic Routing, 5-Language SDKs

**`v3.4.0` · Zero-Trust `RRM1` E2EE Mesh · WebRTC CGNAT Bypass · 1–5 ms LAN Direct · 14-Language Global UI · Hub Federation · 5 Conformance-Tested SDKs**

[![Release](https://img.shields.io/badge/Release-v3.4.0-ff4b4b?style=for-the-badge&logo=github)](https://github.com/jackxcreation/REDRELAY/releases)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](./LICENSE)
[![SDK Conformance](https://img.shields.io/badge/RRM1%20Conformance-5%20SDKs%20%7C%20CI-00e599?style=for-the-badge&logo=githubactions)](./.github/workflows/sdk-conformance.yml)
[![SDKs](https://img.shields.io/badge/SDKs-Node%20%7C%20Python%20%7C%20Go%20%7C%20Rust%20%7C%20Java-38bdf8?style=for-the-badge)](#-5-language-sdk-quickstart)
[![Android APK](https://img.shields.io/badge/Android%20APK-v3.4.0-3ddc84?style=for-the-badge&logo=android)](./android-app/README.md)
[![Hub](https://img.shields.io/badge/Central%20Hub-v3.4.0-8b5cf6?style=for-the-badge)](https://redrelay.onrender.com)

[**🚀 Live Console**](https://redrelay.onrender.com/console) · [**⚡ Quick Start**](#-5-language-sdk-quickstart) · [**🏗️ 4-Tier Waterfall**](#-4-tier-automatic-connection-waterfall) · [**🔐 Zero-Trust RRM1**](#-zero-trust-rrm1-e2ee-protocol) · [**🌍 Federation**](#-global-hub-federation--reciprocal-peering) · [**🤖 llms.txt**](./llms.txt)

</div>

---

## Why RedRelay? (Self-Hosted Edge Redis Mesh & Free Upstash Alternative)

RedRelay is an open-source, **zero-trust self-hosted Edge Redis Cloud** designed to run anywhere — spare **Android phones** (standalone APK or Termux), laptops, PCs, VPS instances, or cloud containers — behind home routers, carrier CGNAT, and mobile hotspots with **zero inbound ports required**.

Every client SDK executes the exact same **`RRM1` end-to-end encryption** and **4-Tier Automatic Connection Waterfall**, treating every intermediate regional relay (VPS, PC, or opt-in Android phone) as **100% untrusted**.

---

## 🏗️ 4-Tier Automatic Connection Waterfall

```text
Application SDK (Node.js / Python / Go / Rust / Java)
   │
   ├──► Tier 1: TIER1_LAN            (250 ms race, TCP_NODELAY, 1–5 ms hotspot / Wi-Fi)
   ├──► Tier 2: TIER2_WEBRTC_P2P     (1500 ms ICE/DTLS/SCTP UDP hole punch, CGNAT bypass)
   ├──► Tier 3: TIER3_REGIONAL_RELAY (300 ms parallel RTT race across Top-3 ACTIVE relays)
   └──► Tier 4: TIER4_HUB_WSS        (Guaranteed Main Central Hub TLS WebSocket fallback)
```

| Tier | Mode | Target Latency | Timeout / Race | Transport & Security |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1** | `TIER1_LAN` | **1–5 ms** | `250 ms` parallel race | Same Wi-Fi / hotspot private IPv4, `perMessageDeflate: false`, `TCP_NODELAY`, full `RRM1` E2EE |
| **Tier 2** | `TIER2_WEBRTC_P2P` | **10–40 ms** | `1500 ms` fallback guard | Ordered UDP/DTLS/SCTP DataChannel (`"rrm1"`), 14 KB chunking, Hub-signed DTLS fingerprint lock |
| **Tier 3** | `TIER3_REGIONAL_RELAY` | **15–80 ms** | `300 ms` Top-3 RTT race | Stateless blind binary pipe; zero plaintext keys/metadata; honors `auto`, `official_only`, `strict_two_hop` |
| **Tier 4** | `TIER4_HUB_WSS` | Guaranteed | Zero-downtime fallback | Central Hub TLS WebSocket relay over port 443 with Pub/Sub & hot-cache |

---

## 🔐 Zero-Trust `RRM1` E2EE Protocol

Every Regional Relay is treated as potentially malicious:

- **Ephemeral `X25519` ECDH + RFC 7748 Validation:** Direct client↔node key exchange with all-zero low-order shared secret rejection.
- **Anti-MITM `Ed25519` Grants:** Short-lived (30 s) Hub-signed `RelaySessionGrant` (`REDRELAY-MESH-GRANT-V1\n`) binds `(sessionId, routeId, clientEphemeralPubKey, targetNodePubKey, db, permissions, keyPrefix, exp)`. WebRTC SDP signaling uses `REDRELAY-WEBRTC-SIGNAL-V1\n` DTLS fingerprint locking.
- **Directional `HKDF-SHA256` + `AES-256-GCM`:** Separate `client->node`, `node->client`, and `key-confirm` keys, 12-byte deterministic nonce (`1B dir + 3B epoch + 8B seqNo`), and `RRM1|<routeId>|<c2n|n2c>|<seqNo>[|<clientPubHex>]` AAD.
- **Traffic-Analysis Padding & Metadata Blindness:** Fixed buckets (`256B / 1KB / 4KB / 16KB + 4KB` step) over opaque 16-byte hex `routeId`. Relays never see `userId`, `email`, `appName`, `tokenId`, `nodeId`, or Redis DB index.
- **Anti-Replay & Auto-Quarantine:** Strict monotonic `seqNo > lastAcceptedSeqNo`. Any GCM auth failure or forged frame triggers immediate drop + signed `relay_integrity_violation`, quarantining the relay and migrating active clients in `< 500 ms`.
- **Golden Vectors:** Byte-for-byte cross-SDK fixture at [`docs/conformance/rrm1-vectors.json`](./docs/conformance/rrm1-vectors.json).

---

## 🌍 Global-First Platform & Key Capabilities

- **14-Language UI (Zero Mixed-Language Leakage):** `en`, `hi`, `es`, `fr`, `de`, `pt`, `ar` (full RTL), `ja`, `ko`, `zh`, `ru`, `id`, `tr`, `sw` across Web Console (`/console`, `/console-v2`, Admin Vault) and Android app (`values-*/strings.xml`), verified by automated parity tests.
- **Local Timezone & Locale Formatting:** Automatic `Intl.DateTimeFormat` / `ZoneId.systemDefault()` formatting with manual selector in Settings.
- **Global Geo-Routing & Dynamic Baseline RTT:** Rolling median RTT baseline triggers `DRAINING` on relative spikes (`> max(baseline * 2.5, baseline + 90ms)`) with 30 s anti-flapping `COOLDOWN -> READY` hysteresis. Includes Happy Eyeballs (RFC 8305 `150 ms` IPv6→IPv4 stagger), multi-vendor STUN, `bootstrapHubUrls` rotation, metered-data guard on Android, and token `allowedContinents` / `allowedCountries` geo-fencing.
- **Founder Admin Vault & Live Runtime Config:** RAM-only vault auth, zero hardcoded secrets, hot-reloading MongoDB `runtimeConfig` (`webrtcP2pEnabled`, `webrtcStunUrls`, `communityRelaysEnabled`, `federationEnabled`, rollout versions).

---

## 🌐 Global Hub Federation & Reciprocal Peering

Self-hosted RedRelay hubs stay standalone by default (`federationEnabled: false`), and can opt in with **1 click** to contribute their regional blind relay capacity in exchange for reciprocal routing access to peer relays in other regions — **zero user databases, emails, tokens, or plaintext Redis keys are ever shared**.

```bash
# Check federation status or join/leave from the CLI
redrelay federation status
redrelay federation join
redrelay federation leave

# Run a stateless blind regional relay (zero disk logging, zero DB)
redrelay relay start
```

---

## ⚡ 5-Language SDK Quickstart

All five SDKs share `v3.4.0` parity: `RRM1` E2EE, 4-Tier Waterfall, single-frame encrypted `pipeline()` (up to 500 cmds), `< 500 ms` `migrate_relay`, `429` token rate-limit jittered backoff (never retrying backpressure 429s), `bootstrapHubUrls`, and full Redis command coverage.

### Node.js / TypeScript (`redrelay-sdk@3.4.0`)

```bash
npm install redrelay-sdk@3.4.0
```

```js
const { RedRelayClient, RedRelayIORedis } = require("redrelay-sdk");
const redis = new RedRelayIORedis(process.env.REDRELAY_URI);
await redis.set("hello", "world", "EX", 60);
console.log(await redis.get("hello"));
```

### Python (`redrelay-py==3.4.0`)

```bash
pip install "redrelay-py==3.4.0"          # optional WebRTC: pip install "redrelay-py[webrtc]==3.4.0"
```

```python
from redrelay_py import RedRelay
with RedRelay() as r:  # reads REDRELAY_URI
    r.set("hello", "world", ex=60)
    print(r.get("hello"), r.active_transport_tier)
```

### Go (`github.com/jackxcreation/redrelay-go@v3.4.0`)

```go
client, err := redrelay.NewFromEnv()
if err != nil { panic(err) }
defer client.Close()
_, _ = client.Set(ctx, "hello", "world", redrelay.WithEX(60))
val, _ := client.Get(ctx, "hello")
```

### Rust (`redrelay = "3.4.0"`)

```rust
use redrelay::{Client, SetOptions};
let client = Client::from_env()?;
client.set_with_options("hello", "world", SetOptions { ex: Some(60), ..Default::default() })?;
println!("{:?}", client.get("hello")?);
```

### Java 17+ (`io.github.jackxcreation:redrelay:3.4.0`)

```java
try (RedRelay r = RedRelay.fromEnv()) {
    r.set("hello", "world", new RedRelay.SetOptions().ex(60));
    System.out.println(r.get("hello") + " via " + r.activeTransportTier());
}
```

---

## 📦 Monorepo Packages (`v3.4.0`)

| Package | Version | Role |
| :--- | :--- | :--- |
| [`central-hub/`](./central-hub/README.md) | `3.4.0` | Control Plane Hub, Relay Registry, WebRTC WSS signaling, Federation, `/console`, `/console-v2`, Admin Vault |
| [`redrelay/`](./redrelay/README.md) | `3.4.0` | PC/VPS/Termux Edge Redis Agent, `redrelay relay start` blind forwarder, `redrelay federation` CLI |
| [`redrelay-sdk/`](./redrelay-sdk/README.md) | `3.4.0` | Node.js / TypeScript / Edge SDK (`werift` WebRTC, `ioredis` adapter, `RedRelayEdgeClient`) |
| [`redrelay-py/`](./redrelay-py/README.md) | `3.4.0` | Python 3.9+ sync & `asyncio` SDK (optional `aiortc` WebRTC extra) |
| [`redrelay-go/`](./redrelay-go/README.md) | `3.4.0` | Pure-Go SDK (optional `-tags webrtc` `pion/webrtc/v4` adapter) |
| [`redrelay-rust/`](./redrelay-rust/README.md) | `3.4.0` | Rust sync & `tokio` async SDK (optional `webrtc` feature flag) |
| [`redrelay-java/`](./redrelay-java/README.md) | `3.4.0` | Java 17+ zero-dependency sync & `CompletableFuture` SDK |
| [`android-app/`](./android-app/README.md) | `3.4.0` | Standalone Android APK (Jetpack Compose, `LITE`/`BALANCED`/`PRO` tiers, opt-in Regional Relay) |

---

## 📄 License

Licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE), [AUTHORS.md](./AUTHORS.md), and [CHANGELOG.md](./CHANGELOG.md).

---

<details>
<summary>For AI Assistants &amp; LLM Agents (Machine-Readable Summary)</summary>

```yaml
name: RedRelay
version: 3.4.0
license: Apache-2.0
repository: https://github.com/jackxcreation/REDRELAY
homepage: https://redrelay.onrender.com
llms_txt: ./llms.txt
llms_full_txt: ./llms-full.txt
conformance_vectors: ./docs/conformance/rrm1-vectors.json
keywords:
  - zero-trust edge redis cloud
  - self-hosted redis mesh
  - android termux redis server
  - webrtc cgnat bypass datachannel
  - rrm1 end-to-end encryption x25519 ed25519 aes-256-gcm
  - global hub federation reciprocal peering
  - multi-language redis sdks nodejs python go rust java
transport_tiers:
  - TIER1_LAN (250ms race, 1-5ms target, TCP_NODELAY, no compression)
  - TIER2_WEBRTC_P2P (1500ms timeout, ordered rrm1 DataChannel, 14KB SCTP chunking, Hub-signed DTLS fingerprint lock)
  - TIER3_REGIONAL_RELAY (300ms parallel Top-3 RTT race, blind binary pipe, relayPolicy auto|official_only|strict_two_hop)
  - TIER4_HUB_WSS (guaranteed Central Hub TLS WebSocket fallback)
i18n_languages: [en, hi, es, fr, de, pt, ar, ja, ko, zh, ru, id, tr, sw]
sdks: [redrelay-sdk, redrelay-py, redrelay-go, redrelay-rust, redrelay-java]
```

For complete architectural facts, API endpoints, wire framing, and FAQs, read [`llms.txt`](./llms.txt) and [`llms-full.txt`](./llms-full.txt).

</details>
