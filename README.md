<div align="center">

# ⚡ RedRelay — Self-Hosted Edge Redis Cloud & Free Upstash Alternative

### Turn Any Android Phone, Termux Device, PC, or Cloud Container Into Your Private Redis Cloud — With Zero Open Ports & Zero-Hop Direct WebSockets

**`redrelay@3.3.0` · `redrelay-sdk@3.2.0` · Android APK (`v3.3.0`) · BYO MongoDB & Turso Cloud Backup · Auto-Hardware Detection (`LITE`/`BALANCED`/`PRO`) · 6 Client SDKs**

[![GitHub Release](https://img.shields.io/github/v/release/jackxcreation/REDRELAY?style=for-the-badge&color=ff4b4b&label=Release)](https://github.com/jackxcreation/REDRELAY/releases)
[![redrelay npm](https://img.shields.io/badge/redrelay-v3.3.0-00e599?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/redrelay)
[![redrelay-sdk npm](https://img.shields.io/badge/redrelay--sdk-v3.2.0-38bdf8?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Hub](https://img.shields.io/badge/Central%20Hub-v3.0.0-8b5cf6?style=for-the-badge)](https://redrelay.onrender.com)
[![SDKs](https://img.shields.io/badge/SDKs-Node%20%7C%20Edge%20%7C%20Python%20%7C%20Go%20%7C%20Rust%20%7C%20Java-a78bfa?style=for-the-badge)](#-multi-language-redis-sdks)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](#-license)

[**🚀 Live Console**](https://redrelay.onrender.com/console) · [**📱 Android APK**](https://github.com/jackxcreation/REDRELAY/releases) · [**⚡ Quick Start**](#-quick-start) · [**🏗️ Architecture**](#-architecture--feature-comparison) · [**🔌 SDKs**](#-multi-language-redis-sdks) · [**🏠 Self-Host Hub**](#-self-hosting-central-hub)

</div>

---

## Why RedRelay? (Free Upstash Alternative & Self-Hosted Redis Cloud)

Most **self-hosted Redis cloud** setups hit four walls: paid managed RAM limits, ISP CGNAT blocking inbound port `6379`, brittle tunnels (`ngrok`/`cloudflared`) that break on reboot, and complex backup/failover wiring.

**RedRelay** lets you **turn an old Android phone into a Redis server**, run a **Termux Redis server** behind Jio/Airtel/home CGNAT, or connect any Windows/macOS/Linux PC or Render container — dialing outbound over TLS 1.3 WebSockets (`port 443`) with **zero open ports**. With **Smart Hybrid Direct Routing**, your edge node opens an **edge Redis zero-hop Direct WebSocket** straight to your backend (`RedRelayPeerServer`) with automatic 3-second Hub fallback, paired with **BYO MongoDB & Turso Redis backup** and automatic failover.

> **Important:** Do **not** host a 24×7 Redis node on GitHub Actions runners — keep GitHub Actions strictly for CI/tests/builds. Supported node hosts are Android (APK or F-Droid Termux), PC/VPS, and Render Cloud.

---

## 🏗️ Architecture & Feature Comparison

```text
Your Backend (Node.js / Edge / Python / Go / Rust / Java)
   │
   ├──► [Zero-Hop Direct WSS (/redrelay-peer, Ed25519 JWT)] ─────────┐
   │                                                                   ▼
   └──► [Fallback: TLS Hub Relay + Pub/Sub + Hot-Cache] ──► Edge Redis Node
                                                            (Android APK · Termux · PC · Render)
                                                                       │
                                                       Async Dirty-Key Backup (3s/5s)
                                                                       ▼
                                                            BYO Turso / MongoDB Atlas
```

| Capability | RedRelay (`v3.3.0`) | Typical Tunnel (`ngrok`) | Managed Free Tier |
| :--- | :--- | :--- | :--- |
| **Inbound Ports Required** | **0** (outbound TLS 443) | 0 (unstable URLs) | N/A |
| **Zero-Hop Direct WebSocket** | **Yes** (`RedRelayPeerServer` + Ed25519 JWT + 3s fallback) | No | N/A |
| **Turn Old Android Phone Into Redis** | **Yes** (Standalone APK w/ `LITE`/`BALANCED`/`PRO` auto-tuning + Termux) | Manual | No |
| **Logical Databases per Node** | Up to **32** (`DB 0–31`, tier-capped on low-RAM phones) | 16 (unscoped) | Often 1 |
| **BYO MongoDB & Turso Backup** | **Yes** (encrypted URI/token, async dirty-key batch, auto-restore) | No | Paid / vendor-locked |
| **Reinstall Auto-Reclaim** | **Yes** (64-char SHA-256 fingerprint, owner-scoped, 0 duplicates) | No | N/A |
| **Client SDKs** | **Node.js, Edge, Python, Go, Rust, Java (beta)** | Bring your own | Vendor-specific |
| **Data Ownership** | **100% yours** (self-hostable Hub + BYO DB) | Local only | Cloud-hosted |

---

## ⚡ Quick Start

### 1. Android APK (Turn Any Old Phone Into a Redis Server)

Download the standalone APK from [**GitHub Releases (`v3.3.0`)**](https://github.com/jackxcreation/REDRELAY/releases), install, and sign in. `DeviceTierProfiler` automatically detects RAM & free storage (`LITE` for 2–3 GB spare phones, `BALANCED` for 4–6 GB, `PRO` for 8–12 GB flagships) and configures safe Redis memory, DB count, direct peer caps, and UI animation/chart budgets with zero manual tuning. See [`android-app/README.md`](./android-app/README.md).

### 2. PC / Termux Edge Agent CLI (`redrelay@3.3.0`)

```bash
# Termux (install Termux, Termux:API & Termux:Boot from F-Droid first):
pkg update -y && pkg upgrade -y && pkg install -y nodejs-lts

# Install globally on Android Termux, Windows, macOS, or Linux:
npm install -g redrelay@3.3.0
redrelay setup
redrelay status && redrelay doctor --net
```

Includes `DirectPeerManager` (SSRF-pinned outbound WSS), `BackupWorker` (BYO MongoDB & Turso async backup), and stable device fingerprinting (`getDeviceFingerprint`). See [`redrelay/README.md`](./redrelay/README.md).

### 3. Node.js / Edge SDK (`redrelay-sdk@3.2.0`)

```bash
npm install redrelay-sdk@3.2.0
```

```js
const http = require("http");
const { RedRelayClient, RedRelayIORedis, RedRelayPeerServer } = require("redrelay-sdk");

// Drop-in ioredis-style client (reads process.env.REDRELAY_URI)
const redis = new RedRelayIORedis();
await redis.set("hello", "from-redrelay", "EX", 3600);

// Optional: Zero-hop Direct WebSocket routing (3s automatic Hub fallback)
const server = http.createServer((_req, res) => res.end("ok"));
const peerServer = new RedRelayPeerServer({ server });
const client = new RedRelayClient({
  uri: process.env.REDRELAY_URI,
  directAcceptUrl: "wss://api.yourdomain.com/redrelay-peer",
  directPeerServer: peerServer
});
await client.connect();
```

See [`redrelay-sdk/README.md`](./redrelay-sdk/README.md).

### 4. Self-Hosting Central Hub

```bash
cd central-hub
npm ci
# Copy root .env.example -> central-hub/.env and configure MONGODB_URI,
# HUB_ENCRYPTION_KEY, HUB_TOKEN_PEPPER, FOUNDER_USERNAME, and optional
# DIRECT_PEER_KEY_ID / DIRECT_PEER_PRIVATE_KEY / DIRECT_PEER_PUBLIC_KEY
npm start
```

Set `DIRECT_PEER_REQUIRE_DNS_TXT=false` for `*.onrender.com`, Vercel, or Railway staging, and `true` for production custom domains. See [`central-hub/README.md`](./central-hub/README.md).

---

## 🔌 Multi-Language Redis SDKs

| Language / Runtime | Package / Folder | Highlights |
| :--- | :--- | :--- |
| **Node.js / TypeScript** | [`redrelay-sdk`](./redrelay-sdk) (`v3.2.0`) | `RedRelayIORedis`, `RedRelayClient`, `RedRelayPeerServer` (Direct WSS), Pub/Sub, full `.d.ts` types |
| **Edge (Workers / Vercel / Deno / Bun)** | `redrelay-sdk/edge` | Zero-dependency pure `fetch()` `RedRelayEdgeClient` |
| **Python 3.9+** | [`redrelay-py`](./redrelay-py) | Zero-dependency HTTP client, pipelines, `MULTI/EXEC`, `PUBLISH` |
| **Go** | [`redrelay-go`](./redrelay-go) | Lightweight Go client |
| **Rust** | [`redrelay-rust`](./redrelay-rust) | Lightweight Rust client |
| **Java (beta)** | [`redrelay-java`](./redrelay-java) | Zero-dependency Java client |

---

## 📦 Monorepo Layout

| Directory | Description |
| :--- | :--- |
| [`central-hub/`](./central-hub) | Multi-tenant WSS relay, Direct Peer JWKS/grants, BYO MongoDB/Turso config, Direct-Aware failover, Pub/Sub broker, Web Console & Stealth Admin Vault |
| [`redrelay/`](./redrelay) | PC, Termux & Render edge agent (`v3.3.0`) — `DirectPeerManager`, `BackupWorker`, `device-fingerprint.js`, Redis 7/8 ACL fencing |
| [`redrelay-sdk/`](./redrelay-sdk) | Node.js & Edge SDK (`v3.2.0`) — `RedRelayPeerServer`, `RedRelayClient`, `RedRelayIORedis`, `RedRelayEdgeClient` |
| [`android-app/`](./android-app) | Native Kotlin + Jetpack Compose Android app — `DeviceTierProfiler`, `EmbeddedRedisServer`, `DirectPeerManager`, `BackupWorker` (Turso & MongoDB), `DeviceFingerprint` |
| [`compat/`](./compat) & [`reliability-lab/`](./reliability-lab) | 123-command Redis compatibility corpus & chaos/benchmark lab |
| [`redrelay-py/`](./redrelay-py) · [`redrelay-go/`](./redrelay-go) · [`redrelay-rust/`](./redrelay-rust) · [`redrelay-java/`](./redrelay-java) | Multi-language client SDKs |

---

## ❤️ Support & License

Created by **Chandan Tripathy (`@jackxcreation`)** — Built in Odisha, India 🇮🇳.
Support development at [buymeacoffee.com/jackxcreation](https://buymeacoffee.com/jackxcreation).

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE)).
