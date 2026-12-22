<div align="center">

# ⚡ REDRELAY (`v8.3` Production Hardened)

### Turn Any Android Phone, PC, Render Cloud Container, or GitHub Actions Runner Into a 24×7 Private Edge Redis Cloud — With Zero Open Ports

**One-Line `.env` `REDRELAY_URI` · Real-Time WSS/HTTP Pub/Sub · Node.js + Python (`redrelay-py`) + Edge/Workers SDKs · Personal BYO MongoDB Storage · Physical Redis 7/8 ACL Split-Brain Fencing · AES-256-GCM (RRB3) + S3/R2 DR · Stealth Zero-Trust Admin Vault**

[![Live Platform](https://img.shields.io/badge/Live%20Console-redrelay.onrender.com-ff4b4b?style=for-the-badge&logo=redis&logoColor=white)](https://redrelay.onrender.com)
[![redrelay npm](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay%20CLI&logo=npm)](https://www.npmjs.com/package/redrelay)
[![redrelay-sdk npm](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Platform](https://img.shields.io/badge/Platform-v8.3%20Hardened-8b5cf6?style=for-the-badge)](https://redrelay.onrender.com)
[![CI Gate](https://img.shields.io/badge/CI%20Gate-130%2B%20Automated%20Tests-f59e0b?style=for-the-badge)](#-automated-verification--ci-gate-130-tests)
[![Node & Python](https://img.shields.io/badge/SDKs-Node%20%7C%20Python%20%7C%20Edge-a78bfa?style=for-the-badge)](#-connect-apps-with-one-env-line-redrelay_uri)
[![Platforms](https://img.shields.io/badge/Targets-Termux%20%7C%20Win%2FMac%2FLinux%20%7C%20Render%20%7C%20GH%20Actions-10b981?style=for-the-badge)](#-smart-cross-platform--multi-cloud-engine)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#-license)

[**🚀 Live Cloud Console**](https://redrelay.onrender.com/console) · [**⚡ 60s Quickstart**](#-60-second-zero-config-quickstart) · [**📡 Real-Time Pub/Sub**](#-real-time-redis-pubsub-over-wss--http) · [**🔌 Node, Python & Edge SDKs**](#-connect-apps-with-one-env-line-redrelay_uri) · [**🗄️ BYO MongoDB**](#-personal-byo-mongodb-storage--atlas-512-mb-auto-guard) · [**🛡️ Security & Stealth Vault**](#-zero-trust-security-acl-fencing--stealth-admin-vault) · [**🔄 Auto-Failover**](#-high-availability-auto-failover--durable-mongodb-oplog-bridge) · [**💻 CLI Reference**](#-complete-cli-reference) · [**🇮🇳 Origin Story**](#-origin-story-who-built-it-why--roadmap)

</div>

---

## 🌟 Why RedRelay?

Self-hosting Redis in the real world normally hits four brutal walls:
1. **Expensive Cloud RAM:** Managed Redis providers charge monthly fees for even 256MB–1GB of RAM, and free tiers aggressively sleep, evict keys, or cap connections.
2. **ISP CGNAT & Firewalls:** Indian 4G/5G networks (Jio, Airtel, Vi), home Wi-Fi routers, and college/office networks sit behind Carrier-Grade NAT (CGNAT). You cannot open inbound TCP port `6379` or get a static public IP.
3. **Brittle Reverse Tunnels:** Free tunnel URLs (`ngrok`, `cloudflared`, etc.) change on reboot, drop silently when Android kills background processes, lack Redis-aware security, and offer zero failover if your phone battery dies.
4. **Configuration Sprawl:** Managing separate `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`, TLS certificates, and backup cron jobs across multiple apps is error-prone.

**RedRelay (`v8.3`)** solves all four problems with a **Zero-Port Edge Redis Cloud Platform**. Install `redrelay` on an idle **Android phone (F-Droid Termux)**, a **Windows / macOS / Linux PC or VPS**, a **Render Cloud container**, or a **GitHub Actions Blue-Green standby runner**. Approve the node once on **[redrelay.onrender.com](https://redrelay.onrender.com)**, copy **one `REDRELAY_URI`**, and connect **Node.js, Python, Cloudflare Workers, Vercel Edge, or cURL** over persistent TLS 1.3 WebSockets or HTTP across **32 isolated logical databases (`DB 0–31`)** — complete with **real-time Pub/Sub**, **Personal BYO MongoDB snapshot storage**, **physical Redis 7/8 ACL split-brain fencing**, **AES-256-GCM (RRB3) + S3/R2 disaster recovery**, and **zero-`.env`-change automatic cloud failover**.

```bash
npm install -g redrelay@latest
```

---

## 📊 Platform Specifications & Benchmarks

| Metric | Specification |
| :--- | :--- |
| **Inbound Router Ports Required** | **`0`** — 100% Outbound TLS 1.3 WebSocket (`port 443`), full Jio/Airtel 4G/5G CGNAT & firewall bypass |
| **Logical Databases per Node** | **`32`** Isolated Redis DBs (`DB 0` – `DB 31`) with per-token DB allowlists & delimiter-safe Key-Prefix Guard |
| **Real-Time Messaging** | Multi-tenant **Redis Pub/Sub** (`PUBLISH`, `SUBSCRIBE`, `PSUBSCRIBE`, `PUBSUB`) over WSS + HTTP cross-publish, Live-Switch safe |
| **Official Client SDKs** | **Node.js (`redrelay-sdk`)** (`ioredis` drop-in + WSS Pub/Sub), **Edge/Workers (`RedRelayEdgeClient`)**, **Python (`redrelay-py`)** (zero-dependency) |
| **Supported Node Targets** | **4 Targets:** Android Termux (F-Droid), Windows/macOS/Linux PC/VPS, Render Cloud (5m Keep-Alive), GitHub Actions (Blue-Green Standby) |
| **Snapshot & Bridge Storage** | **Personal BYO MongoDB Atlas** (AES-256-GCM encrypted URI, up to 64 MB snapshots, 0 KB on shared Hub) + **Atlas 512 MB Auto-Guard** |
| **Typical End-to-End Latency** | **~16.4ms** (`Hub 0.8ms · Net 14.9ms · Agent 0.4ms · Redis 0.3ms`) & **< 5ms** with Hub Hot-Cache Reads |
| **Backup & Disaster Recovery** | Streaming **`AES-256-GCM` (RRB3)** with `keyId` AAD, post-write **SHA-256** verification, AOF-aware restore & **Offsite S3 / Cloudflare R2 DR** |
| **Split-Brain Protection** | Physical **Redis 7/8 ACL `-@write` fencing** on `rr_runtime` + `default`, `ACL GETUSER` readback, `CLIENT KILL`, monotonic fencing epochs |
| **Automated CI Verification** | **130+ Automated Gate Tests** across Central Hub (111+), Node SDK (15), Python SDK (3), and CLI Agent |

---

## 📦 Monorepo & Ecosystem Packages

| Package | Version | Directory / Link | Role & Core Capabilities |
| :--- | :--- | :--- | :--- |
| **`redrelay`** | `v3.2.2` | [`./redrelay`](./redrelay) · [npm](https://www.npmjs.com/package/redrelay) | Auto-adaptive CLI & 24×7 supervised edge daemon for Android Termux, Windows/macOS/Linux PCs, Render Cloud & GitHub Actions. Auto-heals Termux OpenSSL/Redis ABI mismatches, enforces `rr_admin`/`rr_runtime` ACLs, holds wake-lock, runs battery-aware thermal guard, streams RRB3 backups, and uploads to S3/R2. |
| **`redrelay-sdk`** | `v3.1.0` | [`./redrelay-sdk`](./redrelay-sdk) · [npm](https://www.npmjs.com/package/redrelay-sdk) | Zero-config persistent WebSocket, Auto-Pipeline, Real-Time **Pub/Sub** (with auto-resubscribe), `ioredis`-compatible Node.js client (`RedRelayIORedis` + `RedRelayClient`), and zero-dependency **`RedRelayEdgeClient`** for Cloudflare Workers / Vercel Edge / Deno / Bun. |
| **`redrelay-py`** | `v1.0.0` | [`./redrelay-py`](./redrelay-py) | Zero-dependency Python 3.9+ SDK (`RedRelay`). Automatically reads `REDRELAY_URI` from environment; supports Strings, Hashes, Lists, Sets, ZSets, Pipelines, `MULTI/EXEC`, and HTTP `PUBLISH` to live WSS subscribers. |
| **`redrelay-central-hub`** | `v8.3` | [`./central-hub`](./central-hub) · [Console](https://redrelay.onrender.com/console) | Multi-tenant cloud control plane, Reverse TLS WSS Relay, Multi-Tenant Pub/Sub Broker, **Liquid Glass Console**, Personal BYO MongoDB Storage, Atlas 512 MB Auto-Guard, Daily IST Founder Digest, OTP Forgot Password, Account Self-Delete, DPDP Legal Pages, and Stealth Zero-Trust Admin Vault. |

---

## ✨ What's New in `v8.0` – `v8.3`

* **📡 Real-Time Redis Pub/Sub over WSS & HTTP (`v8.3`):** Full `PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, and `PUBSUB CHANNELS/NUMSUB/NUMPAT` with strict `(ownerId, nodeId)` isolation, `keyPrefix` channel/glob guard, `readonly` publish blocking, HTTP-to-WSS fanout, and **zero-drop subscription migration** during 1-Click Live Switch.
* **🐍 Zero-Dependency Python SDK (`redrelay-py`) & ⚡ `RedRelayEdgeClient` (`v8.3`):** Native Python 3.9+ client (FastAPI, Django, Telegram/WhatsApp bots, AI agents) and pure-`fetch()` Edge client (Cloudflare Workers, Vercel Edge, Deno, Bun) — plus an in-Console **Starter Recipes** drawer.
* **🗄️ Personal BYO MongoDB Storage + Atlas 512 MB Auto-Guard (`v8.1`):** Users can link their own free MongoDB Atlas URI in **Settings** (SSRF-validated + AES-256-GCM encrypted) so cloud snapshots and failover bridges use **0 bytes** on the shared Hub Atlas. Includes automated 15-minute Atlas storage pruning (75% standard / 85% aggressive) and a **Daily 9:00 AM IST Morning Founder Digest** via Telegram/Email.
* **🔐 Self-Service Auth & DPDP Legal Compliance (`v8.2`):** Upgraded `/privacy` and `/terms` pages with in-page Quick Summary modal and mandatory consent checkboxes on `/login` & `/signup`, **6-Digit Email/Telegram OTP Forgot Password**, and **1-Click Permanent Account Self-Delete**.
* **🕵️ Stealth Zero-Trust Super Admin Command Center (`v8.0`):** Standard `/admin*` paths return stealth `404 Not Found` (with probe logging), admin UI assets live strictly outside `public/`, and founder access requires a secret knock + multi-factor Vault unlock (account password + Master Vault Passphrase + 6-digit Telegram/Email 2FA OTP) with a 10-module control plane and Read-Only Support User Inspector.

---

## 🏗️ Deep Architecture & Request Lifecycle

RedRelay flips the traditional client-to-server TCP model. Instead of your backend trying to reach a blocked port on your phone or home PC, your **Edge Agent dials OUT** to the **Central Hub** over standard TLS 1.3 Port `443` and maintains a multiplexed, heartbeat-monitored reverse WebSocket uplink.

```text
┌───────────────────────────────────────────┐    TLS 1.3 HTTPS / WSS     ┌──────────────────────────────────────────────────┐
│          Your Backend Apps / APIs         │ ─────────────────────────► │        RedRelay Central Hub (v8.3)               │
│   Node (redrelay-sdk) · Python · Edge     │  Single REDRELAY_URI       │        https://redrelay.onrender.com             │
│   Pub/Sub · Auto-Pipeline · HTTP/cURL     │ ◄───────────────────────── │  • jrt_ HMAC Auth · DB (0-31) & Prefix Guard     │
│   Idempotency · 429 Retry-After           │    4-Stage Latency JSON    │  • Real-Time Multi-Tenant Pub/Sub Broker         │
└───────────────────────────────────────────┘                            │  • Bounded LRU Hot-Cache (<5ms fast reads)       │
                                                                         │  • BYO MongoDB Pool + Atlas 512MB Auto-Guard     │
                                                                         │  • Auto-Failover & ACL Split-Brain Fencer        │
                                                                         │  • Liquid Glass Console · Stealth Admin Vault    │
                                                                         └──────────────────┬──────────────────▲────────────┘
                                                                                            │                  │
                                                                              MongoDB Atlas │                  │ Outbound TLS 1.3 WSS
                                                                           (Hub Metadata +  │                  │ Multiplexed Uplink
                                                                            User BYO Atlas  │                  │ (0 Inbound Ports,
                                                                            for Snapshots)  ▼                  │  Jio/Airtel CGNAT)
                                                                         ┌─────────────────────────────────────┴────────────┐
                                                                         │           RedRelay Edge Agent Daemon             │
                                                                         ├────────────────────────┬─────────────────────────┤
                                                                         │ 📱 Android Termux Mode │ 💻 PC / Render / GH     │
                                                                         │ • F-Droid Verifier     │ • Native / WSL2 / Docker│
                                                                         │ • OpenSSL/Redis Heal   │ • Silent OS Autostart   │
                                                                         │ • Wake-Lock 24x7       │ • Render 5m Keep-Alive  │
                                                                         │ • Battery Thermal Guard│ • GH Blue-Green Standby │
                                                                         └───────────┬────────────┴────────────┬────────────┘
                                                                                     │ Unix Socket IPC         │
                                                                                     ▼                         ▼
                                                                         ┌──────────────────────────────────────────────────┐
                                                                         │         Local Redis 7 / 8 Server                 │
                                                                         │ • rr_admin & rr_runtime ACL Isolation            │
                                                                         │ • AOF everysec Durable + noeviction Default      │
                                                                         │ • Streaming AES-256-GCM (RRB3) + S3/R2 DR        │
                                                                         └──────────────────────────────────────────────────┘
```

---

## 🚀 60-Second Zero-Config Quickstart

### 📱 Option 1: Android Phone (F-Droid Termux — Free 24×7 Edge Node)
> **Critical Requirement:** Install **Termux**, **Termux:API**, and **Termux:Boot** from **F-Droid only** (never Google Play Store — signing keys mismatch). In Android Settings → Apps → Termux → Battery, set to **Unrestricted**.

```bash
# 1. Update Termux packages and install Node.js LTS
pkg update -y && pkg upgrade -y && pkg install -y nodejs-lts

# 2. Install RedRelay globally (Auto-Heals OpenSSL/Redis ABI, writes boot script & opens Chrome pairing)
npm install -g redrelay@latest

# 3. Fallback setup (only if npm skipped postinstall)
redrelay setup

# 4. Verify daemon health, WSS uplink, and 10-probe network RTT
redrelay status && redrelay doctor --net
```

### 💻 Option 2: Windows / macOS / Linux PC or VPS
```bash
npm install -g redrelay@latest
redrelay setup
redrelay status && redrelay doctor --net
```

### ☁️ Option 3: Render Cloud & ⚡ GitHub Actions Blue-Green Standby
1. Open the **[RedRelay Central Hub Console](https://redrelay.onrender.com/console)**.
2. Navigate to **📱 Devices & Telemetry → + Add Cloud / Standby Node**.
3. Choose **Render Cloud** (for 5-minute keep-alive cloud container) or **GitHub Actions** (for automated Blue-Green failover runners) and follow the 1-click wizard.

---

## 🔌 Connect Apps With ONE `.env` Line (`REDRELAY_URI`)

Paste **one line** into your `.env`:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_backend
```

### 1. Node.js (`redrelay-sdk` — Drop-In `ioredis` + Auto-Pipeline)
```bash
npm install redrelay-sdk@latest
```

```js
const { RedRelayIORedis } = require("redrelay-sdk");

const redis = new RedRelayIORedis(); // Automatically reads process.env.REDRELAY_URI
await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
const user = JSON.parse(await redis.get("user:101"));

// Atomic MULTI/EXEC transactions
const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
```

### 2. Python (`redrelay-py` — Zero-Dependency, Python 3.9+)
```bash
pip install ./redrelay-py
```

```python
from redrelay_py import RedRelay

r = RedRelay()  # Automatically reads REDRELAY_URI from env
r.set("bot:session:101", "active", ex=1800)
print(r.get("bot:session:101"))
r.publish("chat:general", "Hello from Python!")  # Pushes live to WSS subscribers
```

### 3. Cloudflare Workers / Vercel Edge (`RedRelayEdgeClient` — Pure `fetch()`)
```js
import { RedRelayEdgeClient } from "redrelay-sdk";

export default {
  async fetch(req, env) {
    const redis = new RedRelayEdgeClient(env.REDRELAY_URI);
    const hits = await redis.incr("edge:hits");
    return Response.json({ ok: true, hits });
  }
};
```

### 4. Direct HTTP / cURL Gateway
```bash
curl -X POST "https://redrelay.onrender.com/db/0" \
  -H "Authorization: Bearer YOUR_JRT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '["SET", "hello", "redrelay", "EX", "3600"]'
```

---

## 📡 Real-Time Redis Pub/Sub over WSS & HTTP

RedRelay includes a multi-tenant, Live-Switch-safe Pub/Sub broker built directly into the Central Hub:
* **Commands Supported:** `PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, and `PUBSUB CHANNELS / NUMSUB / NUMPAT`.
* **Security & Isolation:** Strict `(ownerId, nodeId)` scoping, delimiter-safe `keyPrefix` channel/pattern enforcement, and `readonly` token publish protection.
* **Cross-Protocol Fanout:** Publish from **Python**, **Cloudflare Workers**, or **cURL** over HTTP and deliver instantly to all connected **Node.js WSS** subscribers.
* **Auto-Resubscribe & Live Switch Safe:** Reconnecting SDK clients automatically re-subscribe to tracked channels/patterns, and 1-Click Live Switch migrates active subscriptions in-place with zero dropped listeners.

```js
const { RedRelayIORedis } = require("redrelay-sdk");
const sub = new RedRelayIORedis();
const pub = new RedRelayIORedis();

sub.on("message", (channel, msg) => console.log("[LIVE]", channel, msg));
sub.on("pmessage", (pattern, channel, msg) => console.log("[GLOB]", pattern, channel, msg));

await sub.subscribe("chat:general");
await sub.psubscribe("orders:*");
await pub.publish("chat:general", JSON.stringify({ user: "jack", text: "Hello live!" }));
```

---

## 🗄️ Personal BYO MongoDB Storage & Atlas 512 MB Auto-Guard

Because RedRelay is free for personal and internal use and users host Redis on their own hardware, Central Hub protects shared storage with two layers:
* **Personal BYO MongoDB (Settings → Personal MongoDB Storage):** Users can paste their own free MongoDB Atlas URI (`mongodb+srv://...`), test the connection, and save it (SSRF-validated + AES-256-GCM encrypted). All cloud snapshots (`NodeSnapshot`, `NodeSnapshotChunk`, `NodeSnapshotManifest`) and failover bridge OpLogs are written directly to the user's own MongoDB (lifting snapshot limits up to **64 MB** while using **0 bytes** on the shared Hub).
* **Atlas 512 MB Auto-Guard & Daily IST Digest:** Runs every 15 minutes on the primary Hub lease — automatically prunes expired sessions, pairings, resolved errors, and orphaned snapshots at **75%** usage (and aggressive cleanup at **85%**) with Telegram/Email alerts, plus a **Daily 9:00 AM IST Morning Founder Digest**.

---

## 🧠 Smart Cross-Platform & Multi-Cloud Engine

| Capability | 📱 Android Termux (Phone Mode) | 💻 Windows / macOS / Linux (PC Mode) | ☁️ Render Cloud & ⚡ GitHub Actions |
| :--- | :--- | :--- | :--- |
| **Environment & Auto-Heal** | Verifies official **F-Droid Termux** (`v0.118.3+`); auto-fixes OpenSSL/Redis `libssl.so` ABI mismatches | Auto-detects Windows, macOS, or Linux OS, CPU, RAM, GPU & network | Zero-touch container/runner provisioning via Console wizard |
| **Local Redis 7/8 Backend** | Installs `redis`, `termux-api` via `pkg`; Unix Domain Socket IPC + `rr_admin` / `rr_runtime` ACLs | Auto-selects **Native** (`redis-server` / `valkey` / `memurai`) → **WSL2** → **Docker** | Local Redis 7/8 hydrated from verified RRB3 snapshot + OpLog replay |
| **Startup & Keep-Alive** | Writes `~/.termux/boot/01-redrelay.sh`, holds 24×7 wake-lock | **Windows:** Silent VBS · **macOS:** LaunchAgent · **Linux:** `systemd --user` | **Render:** 5m keep-alive · **GitHub:** Automated Blue-Green handover |
| **Telemetry & Protection** | Battery-aware thermal guard (battery °C priority over 5G SoC), opt-in GPS (OFF by default) | CPU, RAM, disk, GPU, AC/battery, live network throughput | Container RAM/CPU, standby readiness, failover epoch & OpLog lag |

---

## 🔄 High Availability, Auto-Failover & Durable MongoDB OpLog Bridge

1. **Instant Disconnect Detection:** Single-Primary Hub Lease detects primary node drops via missed heartbeats.
2. **Physical Split-Brain Fencing:** Enforces Redis 7/8 ACL `-@write` on `rr_runtime` and `default`, verifies via `ACL GETUSER` readback, runs `CLIENT KILL`, and increments the monotonic fencing epoch in MongoDB.
3. **Snapshot + OpLog Hydration:** Promoted standby restores the latest verified **AES-256-GCM (RRB3)** snapshot and replays recent write mutations from the **Durable MongoDB OpLog Bridge**.
4. **Zero-`.env`-Change Cutover:** Central Hub transparently routes your existing `node=nd_...` ID (and active Pub/Sub subscriptions) to the standby — zero app restarts required.

---

## 💾 Streaming AES-256-GCM (RRB3) Backups & Offsite S3 / R2 DR

* **Data-Safe Defaults:** Local Redis runs with `appendonly yes` (`appendfsync everysec`) and `maxmemory-policy noeviction`.
* **Streaming Constant-RAM Encryption (`RRB3`):** Real `BGSAVE` + streaming **AES-256-GCM** with authenticated `keyId` AAD and immediate **SHA-256** verification.
* **True AOF-Aware Restore & S3/R2 DR:** Cleanly rebuilds `appendonlydir` on restore with crash-safe rollback, and supports 1-click disaster recovery from AWS S3, Cloudflare R2, MinIO, or Backblaze B2 onto brand-new hardware.

---

## 🛡️ Zero-Trust Security, ACL Fencing & Stealth Admin Vault

* **Zero Inbound Ports & Redis ACL Isolation:** Outbound TLS 1.3 (`wss://`) uplinks; distinct `rr_admin` and `rr_runtime` Redis ACL users.
* **Multi-Tenant Gateway Guardrails:** Primitive argument validation, delimiter-safe `keyPrefix`, DB (`0–31`) allowlists, token-bucket rate limits, IP/CIDR allowlists, decoupled `HUB_TOKEN_PEPPER`, async `scrypt` password hashing, and strict self-only CSP (`script-src 'self'`, zero external CDNs).
* **Self-Service Account & Legal Compliance:** DPDP-aligned `/privacy` and `/terms` pages, login/signup legal consent tracking, 6-digit Email/Telegram OTP **Forgot Password**, JSON data export, and **Permanent Account Self-Delete**.
* **Stealth Zero-Trust Super Admin Vault:** `/admin*` URLs return stealth `404 Not Found` (with probe logging), admin UI assets are isolated outside `public/`, and founder unlock requires a secret knock + multi-factor Vault gate (account password + `ADMIN_VAULT_SECRET` + 6-digit Telegram/Email 2FA OTP) bound to an `HttpOnly`, `SameSite=Strict` cookie and CSRF nonce.

---

## 💻 Complete CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--force] [--hub <url>]` | Auto-setup for Android Termux (with OpenSSL/Redis ABI Auto-Heal) or PC + browser approval |
| `redrelay start \| stop \| restart` | Control the detached 24×7 supervised background daemon |
| `redrelay status \| stats` | Daemon PID, WSS uplink state, ACL status & live hardware/Redis telemetry |
| `redrelay link \| unlink` | Re-pair device or remotely revoke Hub credentials, tokens & OS autostart |
| `redrelay backup [create\|list\|verify\|restore <id>]` | Streaming AES-256-GCM (`RRB3`) encrypted, SHA-256 verified local & S3/R2 backups |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log stream (Windows, macOS, Linux, Termux) |
| `redrelay bench [ops]` | Local Redis baseline throughput & p95 latency benchmark |
| `redrelay doctor [--net]` | Full diagnostics + 10-probe Hub RTT, jitter, packet-loss & Survival Score check |
| `redrelay config show \| set <key> <value>` | Manage Redis memory/eviction, backend, GPS, backup intervals, and S3/R2 DR keys |
| `redrelay update` | Upgrade `redrelay` globally to `@latest` and restart cleanly without losing data |

---

## ☁️ Self-Hosting Central Hub & Automated Verification

### Self-Host Central Hub
Deploy `./central-hub` to Render (using [`central-hub/render.yaml`](./central-hub/render.yaml)) or any Node.js `>=20` host:

```bash
cd central-hub
npm ci
cp .env.example .env   # Fill MONGODB_URI, HUB_ENCRYPTION_KEY, HUB_TOKEN_PEPPER, ADMIN_VAULT_SECRET, METRICS_TOKEN
npm start
```

### ✅ Automated Verification & CI Gate (130+ Tests)
```bash
node --test --test-concurrency=2 central-hub/tests/*.test.js
npm --prefix redrelay-sdk test
python -m unittest discover -s redrelay-py/tests -t redrelay-py -v
npm --prefix redrelay test
```

---

## 🇮🇳 Origin Story: Who Built It, Why & Roadmap

### 👤 Creator & Architect
**Chandan Tripathy** ([`@jackxcreation`](https://redrelay.onrender.com/)) — *Odisha, India · Built in 2026*

### 🗺️ Evolution Timeline
* **`v1` – `v2` (Early–Mid 2026):** Termux Reverse-Tunnel Redis prototype → Multi-tenant MongoDB Central Hub, 32 logical DBs, scoped `jrt_` tokens, Visual Data Browser, Web CLI, and `redrelay-sdk`.
* **`v3.0` – `v3.9.5` (Late 2026):** Cross-platform PC support, physical Redis 7/8 ACL split-brain fencing, Render 5m keep-alive, GitHub Actions Blue-Green standby, Durable MongoDB OpLog Bridge, RRB3 + S3/R2 DR, and Liquid Glass UI.
* **`v8.0` – `v8.3` (December 2026):** Stealth Zero-Trust Super Admin Vault, Personal BYO MongoDB Storage + Atlas 512 MB Auto-Guard + Daily IST Digest, DPDP Privacy/Terms + OTP Forgot Password + Account Self-Delete, Real-Time Multi-Tenant WSS/HTTP Pub/Sub, `RedRelayEdgeClient`, and zero-dependency Python SDK (`redrelay-py`).

---

## 📄 License

Copyright © 2026 **Chandan Tripathy ([RedRelay / `@jackxcreation`](https://github.com/jackxcreation/REDRELAY))** — All Rights Reserved.  
*Proprietary Use-Only License · Personal/internal use only; modification & resale prohibited. Crafted in Odisha, India 🇮🇳*

