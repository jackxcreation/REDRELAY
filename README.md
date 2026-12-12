<div align="center">

# ⚡ REDRELAY

### Turn Any Android Phone or PC Into a 24×7 Cloud-Accessible Edge Redis Node

**One-Line `.env` `REDRELAY_URI` · Auto-Adaptive (Android Termux + Windows/macOS/Linux) · Outbound TLS WebSocket Relay · Full MongoDB Atlas Persistence · `ioredis`-Style SDK**

[![redrelay npm](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay)](https://www.npmjs.com/package/redrelay)
[![redrelay-sdk npm](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk)](https://www.npmjs.com/package/redrelay-sdk)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Platforms-Termux%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS-f59e0b?style=for-the-badge)](#smart-cross-platform-engine)
[![License: MIT](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#-license)

[**Live Cloud Console**](https://redrelay.onrender.com) · [**Quickstart**](#-60-second-zero-config-quickstart) · [**Architecture**](#-architecture) · [**Single .env URI**](#-connect-apps-with-one-env-line) · [**Security & Backups**](#-security-durability--edge-guardrails) · [**CLI**](#-cli-reference) · [**Self-Host Hub**](#-self-hosting-the-central-hub)

</div>

---

## Why RedRelay?

Self-hosting Redis normally forces you to pay for cloud RAM, expose home router ports, or maintain brittle tunnel URLs that die on reboot.

**RedRelay v3.0.0** gives you a zero-port-forwarding edge Redis platform across three tightly integrated packages. Install `redrelay` on an idle **Android phone (Termux)** or **Windows / macOS / Linux PC**, approve the node once in the popup on **[redrelay.onrender.com](https://redrelay.onrender.com)**, copy **one `REDRELAY_URI`**, and connect any backend over persistent TLS WebSockets or HTTP across **32 isolated databases (`DB 0–31`)**.

```bash
npm install -g redrelay
```

---

## 📦 Monorepo Packages

| Package | Directory | Purpose |
| :--- | :--- | :--- |
| **`redrelay`** | [`./redrelay`](./redrelay) | Auto-adaptive CLI & 24×7 supervised edge agent for Android Termux and Windows/macOS/Linux PCs |
| **`redrelay-sdk`** | [`./redrelay-sdk`](./redrelay-sdk) | Zero-config persistent WebSocket, Auto-Pipeline & `ioredis`-compatible Node.js client (`1` runtime dep: `ws`) |
| **`redrelay-central-hub`** | [`./central-hub`](./central-hub) | Multi-tenant Render Cloud Hub, Reverse WS Relay, Mobile-First Console UI & MongoDB Atlas persistence |

---

## 🏗 Architecture

```text
┌──────────────────────────────────┐      HTTPS / Persistent WSS      ┌─────────────────────────────────────────┐
│     Your Backend Apps / APIs     │ ───────────────────────────────► │       RedRelay Central Cloud Hub        │
│   redrelay-sdk · ioredis-style   │   Single REDRELAY_URI (DB 0–31)  │       [https://redrelay.onrender.com](https://redrelay.onrender.com)     │
│        HTTP · Pipeline · cURL    │ ◄─────────────────────────────── │  Auth · Hot Cache · Doctor · Alerts UI  │
└──────────────────────────────────┘                                  └──────────────┬────────────▲─────────────┘
                                                                                     │            │
                                                                       MongoDB Atlas │            │ Outbound TLS WSS
                                                                    (10 collections: │            │ Reverse Uplink
                                                                     Users, Sessions,│            │ (Zero open ports,
                                                                     Tokens, Logs,   │            │  NAT / CGNAT safe)
                                                                     Errors, Configs)▼            │
                                       ┌──────────────────────────────────────────────────────────┴───────────────────┐
                                       │                           RedRelay Edge Agent (v3.0)                         │
                                       ├───────────────────────────────────────┬──────────────────────────────────────┤
                                       │        📱 Android Termux Mode         │   💻 Windows / macOS / Linux Mode    │
                                       │  • Official F-Droid Build Verifier    │  • Auto Backend: Native / WSL / Doc  │
                                       │  • Local Redis over Unix Socket       │  • Silent OS Startup (VBS/plist/sys) │
                                       │  • Thermal & Battery Safety Guards    │  • Cross-Platform Hardware Telemetry │
                                       │  • Streaming AES-256-GCM AOF Backups  │  • Streaming AES-256-GCM AOF Backups │
                                       └───────────────────────────────────────┴──────────────────────────────────────┘
```

---

## ✨ What's New in v3.0.0

* **Full Security Audit Hardening:** Strict primitive argument validation (blocks nested-array `keyPrefix` bypasses), delimiter-safe prefixes, unbounded `-1` range blocking + `SCAN COUNT`/`MGET` caps, SSRF-protected HMAC-signed alert webhooks, decoupled `HUB_TOKEN_PEPPER` rotation ring, non-blocking async `scrypt`, `/metrics` Bearer lock, 24+ char high-entropy secret policy, and redacted `SLOWLOG` entries so Redis data never lands in Atlas.
* **Zero-Crash Relay & True AOF-Aware Streaming Backups:** Synchronous WebSocket lifecycle listeners + process-level crash guards, streaming AES-256-GCM backups (constant low RAM), real `INFO persistence` BGSAVE polling, and true AOF-aware RDB restore (`appendonlydir` clean rebuild).
* **Mobile-First Cloud Console Overhaul:** Streamlined 6-group navigation with contextual sub-tabs, `100dvh` responsive layout + 44px touch targets, **First-Run Onboarding Checklist**, **One-Click Connection Doctor**, **Live Request Latency Waterfall**, honest Hub cold-start banner, and `requestAnimationFrame`-throttled SSE updates.

---

## 🚀 60-Second Zero-Config Quickstart

1. **Install globally on your phone (F-Droid Termux) or PC:**
   ```bash
   npm install -g redrelay
   ```
   *Auto-setup runs immediately on global install, sets up local Redis & OS startup, and opens your browser.*
2. **Approve in the Cloud Console popup:**
   Chrome opens `https://redrelay.onrender.com/pair?code=RR-XXXX-XXXX`. Sign in or create a free account, review the hardware card, and click **✅ Add & Connect**.
3. **Generate your single `REDRELAY_URI`:**
   Go to **🔑 URIs, DBs & Apps → + Create Token** → click **📋 Copy `.env` Line**.
4. **Verify health & network latency:**
   Run **⚡ Run Doctor** in the Overview tab, or from your terminal:
   ```bash
   redrelay status
   redrelay doctor --net
   ```

---

## ⚡ Connect Apps With ONE `.env` Line

No more juggling `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`, and `REDRELAY_URL`. Paste **one line** into `.env`:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_backend
```

Install **`redrelay-sdk`** and connect with zero config arguments:

```bash
npm install redrelay-sdk
```

```js
const { RedRelayIORedis } = require("redrelay-sdk");

// Automatically reads process.env.REDRELAY_URI (token + DB + Hub + Node ID included!)
const redis = new RedRelayIORedis();

await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
const user = JSON.parse(await redis.get("user:101"));

// Array args, hashes, pipelines & atomic transactions work out of the box
const batch = await redis.mget(["user:101", "user:102"]);
const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
```

* **Sub-5ms Hot-Cache Reads:** Append `&consistency=fast&autoPipeline=true` to your `REDRELAY_URI` (or pass `{ consistency: "fast" }` on `RedRelayClient.get()`) to serve read-heavy keys from the Hub's bounded, write-invalidated LRU cache.
* **Direct HTTP / cURL Gateway (Python, Go, Rust, Edge Workers):**
  ```bash
  curl -X POST "[https://redrelay.onrender.com/db/0](https://redrelay.onrender.com/db/0)" \
    -H "Authorization: Bearer YOUR_JRT_TOKEN" \
    -H "Content-Type: application/json" \
    -d '["SET", "hello", "redrelay", "EX", "3600"]'
  ```

> See [`redrelay-sdk/README.md`](./redrelay-sdk/README.md) for the complete SDK API, options table, and E2E benchmark guide.

---

## 🧠 Smart Cross-Platform Engine

| Capability | 📱 Android Termux (Phone Mode) | 💻 Windows / macOS / Linux (PC Mode) |
| :--- | :--- | :--- |
| **Environment Check** | Verifies official **F-Droid Termux** (`TERMUX_APK_RELEASE=F_DROID`); blocks mismatched Play Store/GitHub builds & downloads official F-Droid APK | Auto-detects Windows, macOS, or Linux OS, CPU model, cores, RAM, GPU & active network interface |
| **Local Redis Backend** | Installs `redis`, `termux-api`, `curl`, `procps`, `iproute2` via `pkg`; connects via Unix Domain Socket (`~/.redrelay/redis.sock`) | Auto-selects **Native** (`redis-server` / `valkey-server` / `memurai`) → **WSL2** → **Docker (`redis:7-alpine` with mounted `redis.conf`)** |
| **Companion Apps & Startup** | Auto-detects & downloads missing F-Droid `Termux:API` & `Termux:Boot` APKs, opens permission screens, writes `~/.termux/boot/01-redrelay.sh` | **Windows:** Silent `Startup/RedRelay.vbs` · **macOS:** `LaunchAgent` plist · **Linux:** `systemd --user` unit |
| **Live Telemetry** | Battery %, charging, temp (°C), CPU/GPU, carrier/5G/Wi-Fi speed, daily data usage, opt-in GPS (OFF by default) | CPU usage & clock, RAM, disk, GPU name, AC/laptop battery, live network throughput |

---

## 🎛 Mobile-First Cloud Console

The Console at **`https://redrelay.onrender.com`** organizes full multi-node operations into **6 clean navigation groups**:

1. **⚡ Overview & Live** — Live Ops/sec & Memory charts, **One-Click Connection Doctor** with health score, **Live Request Latency Waterfall** (`Hub · Network · Agent · Redis`), E2E RTT Probe, and redacted Slowlog.
2. **🔍 Data & Web CLI** — Visual Data Browser (String/Hash/List/Set/ZSet editor, TTL, rename, clone, bulk delete) + Interactive Web CLI with autocomplete & atomic `MULTI/EXEC` batch runner.
3. **🔑 URIs, DBs & Apps** — Manage DBs `0–31`, generate/rotate scoped `REDRELAY_URI` tokens, run DB memory/prefix analysis, JSON export/import, and monitor or disconnect live SDK applications.
4. **🛡️ Reliability & Logs** — Configurable auto-resolving Alert Center with SSRF-safe signed webhooks, Encrypted Local Backup & Restore manager, and **MongoDB Activity Logs + Error Tracker + Live SSE Stream**.
5. **📱 Devices & Telemetry** — Multi-device fleet switcher (groups, tags, maintenance mode, remote Redis restart) and deep live hardware telemetry.
6. **⚙️ Settings & Security** — Live Redis `maxmemory`/eviction policy, thermal power mode, device privacy toggles, Master `REDRELAY_URI` rotation, and active Cloud login session management.

---

## 🗄 Full MongoDB Atlas Persistence

| Collection | Stored Data |
| :--- | :--- |
| **`users`** | Accounts, async salted `scrypt` password hashes, `loginCount`, `lastLoginAt`, `lastLoginIp`, `passwordUpdatedAt` |
| **`sessions`** | Active browser sessions, IP, User-Agent, `lastActiveAt`, TTL auto-expiry & revocation |
| **`nodes`** | Linked Android/PC nodes, hardware profile, `configSnapshot`, connect/disconnect timestamps, `connectionCount` |
| **`databaserecords`** | Normalized DB `0–31` metadata (`name`, `desc`, `color`), live `keyCount`, `expiringCount`, `lastSyncedAt` |
| **`apitokens`** | Peppered HMAC-SHA256 token hashes, masked `uriHint`, `defaultDb`, `allowedDbs`, `role`, `keyPrefix`, batched `usageCount` |
| **`systemconfigs`** | Per-node Redis, power, privacy, fleet & alert configurations with `updatedBy` & timestamps |
| **`auditlogs`** | 90-day indexed activity trail (`AUTH`, `SESSION`, `PASSWORD`, `TOKEN`, `DB`, `DEVICE`, `CONFIG`, `CLI`, `SYSTEM`) |
| **`errorlogs`** | 30-day persisted error tracker (`hub`, `gateway`, `agent`, `ws`, `auth`, `db`) with HTTP status, path & correlation ID |
| **`pairingsessions`** & **`alerts`** | Time-bound device approval workflows & auto-resolving threshold alert history |

---

## 🛡 Security, Durability & Edge Guardrails

* **Zero Inbound Ports:** Edge devices initiate outbound TLS (`wss://`) uplinks—no router port forwarding or public IP exposure.
* **Hardened Multi-Tenant Isolation:** Strict primitive argument checks (`string`/`number` only), delimiter-enforced `keyPrefix` policies, per-token DB allowlists (`0–31`), `readonly`/`readwrite` roles, token-bucket rate limits, and instant WS revocation.
* **Edge Uplink Guardrails:** Unbounded negative ranges (`LRANGE k 0 -1`, `ZRANGE k 0 -1`) are blocked (paginate with `<= 1,000` elements); `MGET`/`DEL` cap at `100` keys; `SCAN COUNT` caps at `500`. Blocking commands (`BLPOP`), Pub/Sub, and Lua (`EVAL`) are intentionally disabled on edge nodes for thermal & uplink safety.
* **Data-Safe Defaults & Streaming Backups:** Local Redis runs `appendonly yes` (`appendfsync everysec`) and `maxmemory-policy noeviction`. Scheduled/on-demand backups stream through **AES-256-GCM** with post-write **SHA-256** verification and true AOF-aware restore.
* **Android Thermal Protection:** Scales concurrency and Redis `hz` across `performance` → `charging_eco` (`39°C`) → `thermal_throttle` (`43°C`), pausing writes at `46°C`.

---

## 💻 CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--force]` | Auto-setup for Android Termux or PC + browser approval (`--force` bypasses F-Droid check) |
| `redrelay start \| stop \| restart` | Control the detached 24×7 supervised background daemon |
| `redrelay status \| stats` | Daemon status, WSS uplink state & live hardware/Redis telemetry |
| `redrelay link \| unlink` | Re-pair device or remotely revoke Hub credentials, tokens & OS autostart |
| `redrelay backup [create\|list\|verify\|restore <id>]` | Streaming AES-256-GCM encrypted & SHA-256 verified local backups |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log stream (Windows, macOS, Linux, Termux) |
| `redrelay bench [ops]` | Local Redis baseline throughput & p95 latency benchmark |
| `redrelay doctor [--net]` | Full diagnostics + 10-probe Hub RTT, jitter & packet-loss check |
| `redrelay config show \| set <key> <value>` | Manage `redisMaxMemory`, `redisEvictionPolicy`, `redisBackend`, `gps`, `backupIntervalMin`, etc. |
| `redrelay update` | Upgrade `redrelay` globally to `@latest` and restart cleanly |

---

## ☁️ Self-Hosting the Central Hub

Want to run your own private instance instead of `https://redrelay.onrender.com`? Deploy `./central-hub` to Render (using [`central-hub/render.yaml`](./central-hub/render.yaml)) or any Node.js `>=20` host:

```bash
cd central-hub
npm ci
cp .env.example .env   # Fill MONGODB_URI, HUB_ENCRYPTION_KEY, HUB_TOKEN_PEPPER, METRICS_TOKEN
npm start
```

Then point any edge device to your private Hub:

```bash
redrelay setup --hub [https://your-private-hub.onrender.com](https://your-private-hub.onrender.com)
```

### Run Full Automated Test Suites (51 Tests)

```bash
(cd redrelay && npm test)
(cd central-hub && npm test)
(cd redrelay-sdk && npm test)
```

---

## 🛠 Troubleshooting & Pro Tips

* **Android — "Non-F-Droid Termux Detected":** Play Store and GitHub builds use different signing keys than F-Droid's `Termux:API` and `Termux:Boot`. RedRelay saves the official F-Droid APK to `Downloads/redrelay-apks/com.termux-fdroid.apk`. Uninstall the old build, install the F-Droid APK, and re-run `npm install -g redrelay`.
* **Android 12+ Background Stability:** Disable Android's Phantom Process Killer once over ADB for 24×7 uptime:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **Windows PC Redis Options:** RedRelay auto-detects native `redis-server.exe` / `memurai.exe`, **WSL2** (`wsl sudo apt install -y redis-server`), or **Docker Desktop** (automatically launches `redis:7-alpine` with a mounted `redis-docker.conf`).
* **Skip Auto-Setup in CI/CD:** Set `REDRELAY_SKIP_POSTINSTALL=1` or `CI=true`.

---

## 📄 License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.