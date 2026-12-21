<div align="center">

# ⚡ REDRELAY (`v3.9.5` Production Hardened)

### Turn Any Android Phone, PC, Render Cloud Container, or GitHub Actions Runner Into a 24×7 Private Edge Redis Cloud — With Zero Open Ports

**One-Line `.env` `REDRELAY_URI` · 4 Edge & Cloud Targets (Termux + PC + Render + GitHub Blue-Green) · Physical Redis 7/8 ACL Split-Brain Fencing · AES-256-GCM (RRB3) + S3/R2 DR · Durable MongoDB OpLog Failover · Drop-In `ioredis` SDK**

[![Live Platform](https://img.shields.io/badge/Live%20Console-redrelay.onrender.com-ff4b4b?style=for-the-badge&logo=redis&logoColor=white)](https://redrelay.onrender.com)
[![redrelay npm](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay%20CLI&logo=npm)](https://www.npmjs.com/package/redrelay)
[![redrelay-sdk npm](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Platform](https://img.shields.io/badge/Platform-v3.9.5%20Hardened-8b5cf6?style=for-the-badge)](https://redrelay.onrender.com)
[![CI Gate](https://img.shields.io/badge/CI%20Gate-125%2B%20Live%20Redis%207%20%26%20Mongo%207-f59e0b?style=for-the-badge)](#-automated-verification--ci-gate-125-live-tests)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Targets-Termux%20%7C%20Win%2FMac%2FLinux%20%7C%20Render%20%7C%20GH%20Actions-10b981?style=for-the-badge)](#-smart-cross-platform--multi-cloud-engine)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#-license)

[**🚀 Live Cloud Console**](https://redrelay.onrender.com/console) · [**⚡ 60s Quickstart**](#-60-second-zero-config-quickstart) · [**🏗️ Deep Architecture**](#-deep-architecture--request-lifecycle) · [**🔌 Single `.env` URI**](#-connect-apps-with-one-env-line-redrelay_uri) · [**🛡️ Security & ACL Fencing**](#-zero-trust-security-acl-split-brain-fencing--edge-guardrails) · [**🔄 Auto-Failover & OpLog**](#-high-availability-auto-failover--durable-mongodb-oplog-bridge) · [**💾 RRB3 Backups & S3/R2 DR**](#-streaming-aes-256-gcm-rrb3-backups--offsite-s3--r2-dr) · [**💻 Full CLI Reference**](#-complete-cli-reference) · [**🇮🇳 Origin Story**](#-origin-story-who-built-it-why--roadmap)

</div>

---

## 🌟 Why RedRelay?

Self-hosting Redis in the real world normally hits four brutal walls:
1. **Expensive Cloud RAM:** Managed Redis providers charge monthly fees for even 256MB–1GB of RAM, and free tiers aggressively sleep, evict keys, or cap connections.
2. **ISP CGNAT & Firewalls:** Indian 4G/5G networks (Jio, Airtel, Vi), home Wi-Fi routers, and college/office networks sit behind Carrier-Grade NAT (CGNAT). You cannot open inbound TCP port `6379` or get a static public IP.
3. **Brittle Reverse Tunnels:** Free tunnel URLs (`ngrok`, `cloudflared`, etc.) change on reboot, drop silently when Android kills background processes, lack Redis-aware security, and offer zero failover if your phone battery dies.
4. **Configuration Sprawl:** Managing separate `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`, TLS certificates, and backup cron jobs across multiple apps is error-prone.

**RedRelay (`v3.9.5`)** solves all four problems with a **Zero-Port Edge Redis Cloud Platform** built in 100% Node.js across three tightly integrated packages. Install `redrelay` on an idle **Android phone (F-Droid Termux)**, a **Windows / macOS / Linux PC or VPS**, a **Render Cloud container**, or a **GitHub Actions Blue-Green standby runner**. Approve the node once in the browser popup on **[redrelay.onrender.com](https://redrelay.onrender.com)**, copy **one `REDRELAY_URI`**, and connect any backend over persistent TLS 1.3 WebSockets or HTTP across **32 isolated logical databases (`DB 0–31`)** — complete with **physical Redis 7/8 ACL split-brain fencing**, **AES-256-GCM (RRB3) + S3/R2 disaster recovery**, and **zero-`.env`-change automatic cloud failover**.

```bash
npm install -g redrelay@latest
```

---

## 📊 Platform Specifications & Benchmarks

| Metric | Specification |
| :--- | :--- |
| **Inbound Router Ports Required** | **`0`** — 100% Outbound TLS 1.3 WebSocket (`port 443`), full Jio/Airtel 4G/5G CGNAT & firewall bypass |
| **Logical Databases per Node** | **`32`** Isolated Redis DBs (`DB 0` – `DB 31`) with per-token DB allowlists & delimiter-safe Key-Prefix Guard |
| **Supported Node Targets** | **4 Targets:** Android Termux (F-Droid), Windows/macOS/Linux PC/VPS, Render Cloud (5m Keep-Alive), GitHub Actions (Blue-Green Standby) |
| **Typical End-to-End Latency** | **~16.4ms** (`Hub 0.8ms · Net 14.9ms · Agent 0.4ms · Redis 0.3ms`) & **< 5ms** with Hub Hot-Cache Reads |
| **Backup & Disaster Recovery** | Streaming **`AES-256-GCM` (RRB3)** with `keyId` AAD, post-write **SHA-256** verification, AOF-aware restore & **Offsite S3 / Cloudflare R2 DR** |
| **Split-Brain Protection** | Physical **Redis 7/8 ACL `-@write` fencing** on `rr_runtime` + `default`, `ACL GETUSER` readback, `CLIENT KILL`, monotonic fencing epochs |
| **Automated CI Verification** | **125+ Live CI Gate Tests** executed against real Redis 7 + MongoDB 7 instances (zero mocked DBs) |
| **SDK Runtime Footprint** | `redrelay-sdk` has only **`1`** runtime dependency (`ws`), full TypeScript types, and 30-second `ioredis` drop-in compatibility |

---

## 📦 Monorepo & Ecosystem Packages

| Package | Version | Directory / Link | Role & Core Capabilities |
| :--- | :--- | :--- | :--- |
| **`redrelay`** | `v3.2.2` | [`./redrelay`](./redrelay) · [npm](https://www.npmjs.com/package/redrelay) | Auto-adaptive CLI & 24×7 supervised edge daemon for Android Termux, Windows/macOS/Linux PCs, Render Cloud & GitHub Actions. Auto-heals Termux OpenSSL/Redis ABI mismatches, enforces `rr_admin`/`rr_runtime` ACLs, holds wake-lock, runs battery-aware thermal guard, streams RRB3 backups, and uploads to S3/R2. |
| **`redrelay-sdk`** | `v3.0.1` | [`./redrelay-sdk`](./redrelay-sdk) · [npm](https://www.npmjs.com/package/redrelay-sdk) | Zero-config persistent WebSocket, Auto-Pipeline & `ioredis`-compatible Node.js client (`RedRelayIORedis` + `RedRelayClient`). Reads `process.env.REDRELAY_URI`, supports idempotent write safety, `ambiguousOutcome` handling, HTTP `429 Retry-After`, sub-5ms Hot-Cache reads, and TypeScript declarations. |
| **`redrelay-central-hub`** | `v3.0.0` (`v3.9.5`) | [`./central-hub`](./central-hub) · [Console](https://redrelay.onrender.com/console) | Multi-tenant cloud control plane, Reverse TLS WSS Relay, **Liquid Glass Console**, MongoDB Atlas persistence (10+ collections), Single-Primary Hub Lease, Auto-Failover orchestrator, Blue-Green GitHub runner controller, and Durable MongoDB OpLog Bridge. |

---

## 🏗️ Deep Architecture & Request Lifecycle

RedRelay flips the traditional client-to-server TCP model. Instead of your backend trying to reach a blocked port on your phone or home PC, your **Edge Agent dials OUT** to the **Central Hub** over standard TLS 1.3 Port `443` and maintains a multiplexed, heartbeat-monitored reverse WebSocket uplink.

```text
┌───────────────────────────────────────────┐    TLS 1.3 HTTPS / WSS     ┌──────────────────────────────────────────────────┐
│          Your Backend Apps / APIs         │ ─────────────────────────► │        RedRelay Central Hub (v3.9.5)             │
│   redrelay-sdk (RedRelayIORedis / Client) │  Single REDRELAY_URI       │        https://redrelay.onrender.com             │
│     Auto-Pipeline · HTTP/cURL · Edge      │ ◄───────────────────────── │  • jrt_ HMAC Auth · DB (0-31) & Prefix Guard     │
│     Idempotency · 429 Retry-After         │    4-Stage Latency JSON    │  • Bounded LRU Hot-Cache (<5ms fast reads)       │
└───────────────────────────────────────────┘                            │  • Single-Primary Hub Lease & Rate Limiter       │
                                                                         │  • Auto-Failover & ACL Split-Brain Fencer      │
                                                                         │  • Liquid Glass Console · Doctor · SSE Charts  │
                                                                         └──────────────────┬──────────────────▲────────────┘
                                                                                            │                  │
                                                                              MongoDB Atlas │                  │ Outbound TLS 1.3 WSS
                                                                            (Users, Nodes,  │                  │ Multiplexed Uplink
                                                                             Tokens, DBs,   │                  │ (0 Inbound Ports,
                                                                             Audit/Errors,  │                  │  Jio/Airtel CGNAT)
                                                                             Durable OpLog) ▼                  │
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

### ⚡ 4-Stage Request Lifecycle & Latency Waterfall
Every single command routed through RedRelay is timed across **4 distinct stages** and streamed live to the Console's **Request Latency Waterfall**:
1. **Stage 1 — Hub Gateway (`~0.8ms`):** Validates the scoped `jrt_` HMAC-SHA256 token (using decoupled `HUB_TOKEN_PEPPER` rotation ring), verifies DB (`0–31`) allowlist, `readonly`/`readwrite` role, delimiter-safe `keyPrefix`, primitive argument types, token-bucket rate limit, and idempotency key. If `consistency=fast` is enabled and the key is warm in the write-invalidated LRU cache, it returns immediately in `< 5ms`.
2. **Stage 2 — Network Transit (`~14.9ms`):** Dispatches the multiplexed command frame over the warm outbound TLS 1.3 WebSocket uplink to your active primary node (or seamlessly to the promoted standby node during failover).
3. **Stage 3 — Edge Agent (`~0.4ms`):** Checks battery thermal guardrails, concurrency limits, and edge safety rules (blocking unbounded `-1` ranges, capping `MGET`/`DEL` at 100 keys and `SCAN COUNT` at 500), then forwards the command over local **Unix Domain Socket IPC** (`~/.redrelay/redis.sock`) or loopback.
4. **Stage 4 — Local Redis 7/8 (`~0.3ms`):** Executes under the restricted `rr_runtime` Redis ACL user (never `default` or `rr_admin`) and returns the result with exact microsecond/millisecond timings.

---

## ✨ What's New in `v3.9.5` (Evolution from `v3.0.0` → `v3.9.5`)

Building on the `v3.0.0` security audit and mobile-first overhaul, **`v3.9.5` Production Hardened** introduces enterprise-grade cloud durability:

* **🛡️ Physical Redis 7/8 ACL Split-Brain Fencing:** Before promoting any standby node (Render Cloud, PC, or GitHub Actions), Central Hub enforces server-side Redis ACL `-@write` on both `rr_runtime` and `default`, verifies the lock via `ACL GETUSER` readback, executes `CLIENT KILL` on stale runtime connections, and persists monotonic fencing epochs in MongoDB.
* **🔄 Multi-Cloud Auto-Failover & Durable MongoDB OpLog Bridge:** Automatic primary offline detection, verified snapshot restoration to standby nodes, and mutation replay via the Durable MongoDB OpLog Bridge — **with zero `.env` changes required in your backend apps**.
* **⚡ GitHub Actions Blue-Green Standby Runners & Render Cloud 5m Keep-Alive:** Run zero-cost cloud standbys on GitHub Actions (with seamless Blue-Green handover before runner time limits) or Render Cloud containers with built-in 5-minute keep-alive heartbeats.
* **💾 RRB3 Streaming AES-256-GCM Backups + Offsite S3 / Cloudflare R2 DR:** Upgraded backup format (`RRB3`) with authenticated `keyId` AAD, streaming constant-RAM encryption, SHA-256 verification, crash-safe AOF rollback, and 1-click disaster recovery from S3 / Cloudflare R2 to brand-new hardware.
* **🩺 Termux Auto-Heal (`v0.118.3+`):** Automatically verifies official F-Droid Termux, detects and repairs OpenSSL/Redis `libssl.so` ABI mismatches (`auto-synced openssl + redis-server`), writes `~/.termux/boot/01-redrelay.sh`, holds wake-lock 24×7, and opens Chrome pairing via `termux-open-url`.
* **🌡️ Battery-Aware Thermal Guard:** Prioritizes real mobile battery temperature (ignoring harmless 53°C 5G SoC spikes) while enforcing progressive throttling and a hard write safety cutoff if the battery itself overheats.
* **🖥️ Liquid Glass Console & Hardened CSP:** Upgraded UI with strict self-only CSP (Zero external CDNs), HttpOnly cookies, CSRF protection, Single-Primary Hub Lease, Visual Data Browser across all 32 DBs, cross-DB key cloning, prefix memory analyzer, and live atomic `MULTI/EXEC` Web CLI.
* **✅ 125+ Live CI Gate Tests:** Expanded from 51 tests to **125+ automated tests** running against real Redis 7 and MongoDB 7 instances.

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
# 1. Install globally (auto-detects Native Redis / Valkey / Memurai → WSL2 → Docker)
npm install -g redrelay@latest

# 2. Run setup if postinstall was skipped
redrelay setup

# 3. Verify health & network latency
redrelay status && redrelay doctor --net
```

### ☁️ Option 3: Render Cloud & ⚡ GitHub Actions Blue-Green Standby
1. Open the **[RedRelay Central Hub Console](https://redrelay.onrender.com/console)**.
2. Navigate to **📱 Devices & Telemetry → + Add Cloud / Standby Node**.
3. Choose **Render Cloud** (for 5-minute keep-alive cloud container) or **GitHub Actions** (for automated Blue-Green failover runners) and follow the 1-click token/workflow wizard.

### 🔗 Final Step: Approve & Copy Your `REDRELAY_URI`
1. Chrome opens `https://redrelay.onrender.com/pair?code=RR-XXXX-XXXX`.
2. Sign in or create a free account, inspect the hardware card, and tap **✅ Add & Connect**.
3. Go to **🔑 URIs, DBs & Apps → + Create Token** → select DBs (`0–31`), role (`readwrite`/`readonly`), and optional `keyPrefix` → click **📋 Copy `.env` Line**.

---

## 🔌 Connect Apps With ONE `.env` Line (`REDRELAY_URI`)

Stop juggling `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`, and TLS flags. Paste **one line** into your `.env`:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_backend
```

### 🔍 Anatomy of `REDRELAY_URI`
```text
redrelay://jrt_9f8a2c...scoped@redrelay.onrender.com/0?node=nd_e629eb&app=ecom_api&consistency=fast
   │              │                      │           │       │            │               │
 Scheme     Scoped HMAC Token        Central Hub    DB 0   Target Node   App Tag    Optional Fast
(TLS Only)  (DB & Prefix Bound)       Gateway      (0-31)  Identifier   Telemetry   Hot-Cache Mode
```
* **`redrelay://`** — Automatically enforces **TLS 1.3 HTTPS/WSS** for all remote hosts (plaintext is blocked).
* **`jrt_...`** — Scoped HMAC token bound to specific logical DBs (`0–31`), `readonly`/`readwrite` role, and optional `keyPrefix`.
* **`/0`** — Target logical Redis database (`0` to `31`).
* **`node=nd_...`** — Target Edge Node ID. During Auto-Failover, Central Hub transparently routes this Node ID to your promoted standby — **zero `.env` changes required**.

### Drop-In Node.js (`redrelay-sdk`) Example
```bash
npm install redrelay-sdk@latest
```

```js
const { RedRelayIORedis } = require("redrelay-sdk");

// Automatically reads process.env.REDRELAY_URI (token + DB + Hub + Node ID included!)
const redis = new RedRelayIORedis();

// Strings, JSON & TTL
await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
const user = JSON.parse(await redis.get("user:101"));

// Array args, Hashes, Lists, Sorted Sets, Pipelines & Atomic Transactions
const batch = await redis.mget(["user:101", "user:102"]);
await redis.hset("session:42", { role: "admin", edge: "true" });
const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
```

### ⚡ Sub-5ms Hot-Cache Reads & Direct HTTP / cURL Gateway
* **Sub-5ms Hot-Cache Reads:** Append `&consistency=fast&autoPipeline=true` to your `REDRELAY_URI` (or pass `{ consistency: "fast" }` on `RedRelayClient.get()`) to serve read-heavy keys from the Hub's bounded, write-invalidated LRU cache.
* **Direct HTTP / cURL Gateway (Python, Go, Rust, Cloudflare Workers, Deno):**
  ```bash
  curl -X POST "https://redrelay.onrender.com/db/0" \
    -H "Authorization: Bearer YOUR_JRT_TOKEN" \
    -H "Content-Type: application/json" \
    -d '["SET", "hello", "redrelay", "EX", "3600"]'
  ```

> See [`redrelay-sdk-npm-README.md`](./redrelay-sdk-npm-README.md) for the complete SDK API, idempotency & `ambiguousOutcome` handling, `429 Retry-After`, TypeScript types, and benchmark guide.

---

## 🧠 Smart Cross-Platform & Multi-Cloud Engine

| Capability | 📱 Android Termux (Phone Mode) | 💻 Windows / macOS / Linux (PC Mode) | ☁️ Render Cloud & ⚡ GitHub Actions |
| :--- | :--- | :--- | :--- |
| **Environment & Auto-Heal** | Verifies official **F-Droid Termux** (`v0.118.3+`, `TERMUX_APK_RELEASE=F_DROID`); blocks mismatched Play Store/GitHub builds; auto-fixes OpenSSL/Redis `libssl.so` ABI mismatches | Auto-detects Windows, macOS, or Linux OS, CPU model, cores, RAM, GPU & active network interface | Zero-touch container/runner provisioning via Console token & GitHub workflow template |
| **Local Redis 7/8 Backend** | Installs `redis`, `termux-api`, `curl`, `procps`, `iproute2` via `pkg`; connects via Unix Domain Socket (`~/.redrelay/redis.sock`) with `rr_admin` / `rr_runtime` ACLs | Auto-selects **Native** (`redis-server` / `valkey-server` / `memurai`) → **WSL2** → **Docker (`redis:7-alpine` with mounted `redis.conf`)** | Ephemeral/persistent local Redis 7/8 hydrated from verified RRB3 snapshot + MongoDB OpLog replay |
| **Companion Apps & Startup** | Auto-detects & downloads missing F-Droid `Termux:API` & `Termux:Boot` APKs, opens permission screens, writes `~/.termux/boot/01-redrelay.sh`, holds 24×7 wake-lock | **Windows:** Silent `Startup/RedRelay.vbs` · **macOS:** `LaunchAgent` plist · **Linux:** `systemd --user` unit | **Render:** 5-minute keep-alive loop · **GitHub:** Automated Blue-Green runner handover before timeout |
| **Telemetry & Protection** | Battery-aware thermal guard (battery °C priority over 5G SoC), charging %, carrier/5G/Wi-Fi speed, daily data usage, opt-in GPS (OFF by default) | CPU usage & clock, RAM, disk, GPU name, AC/laptop battery, live network throughput | Container RAM/CPU metrics, standby readiness score, failover epoch & OpLog lag |

---

## 🔄 High Availability, Auto-Failover & Durable MongoDB OpLog Bridge

What happens if your Android phone's battery dies, your home Wi-Fi drops, or your PC restarts?

1. **Instant Disconnect Detection:** Central Hub's Single-Primary Lease detects the primary node's WebSocket drop via missed heartbeats.
2. **Physical Split-Brain Fencing:** Before promoting any standby, Central Hub fences the old primary using Redis 7/8 ACL `-@write` on `rr_runtime` and `default`, verifies via `ACL GETUSER` readback, runs `CLIENT KILL`, and increments the monotonic fencing epoch in MongoDB.
3. **Snapshot + OpLog Hydration:** The standby node (Render Cloud, secondary PC, or GitHub Actions Blue-Green runner) restores the latest verified **AES-256-GCM (RRB3)** snapshot and replays any recent write mutations from the **Durable MongoDB OpLog Bridge** to minimize RPO.
4. **Zero-`.env`-Change Traffic Cutover:** Central Hub seamlessly switches routing for your existing `node=nd_...` ID to the promoted standby. Your backend apps keep running without restarting or editing `.env`.
5. **Safe Failback:** When your primary phone or PC comes back online, it cannot accept stale writes because of the fencing epoch until it cleanly syncs back.

---

## 💾 Streaming AES-256-GCM (RRB3) Backups & Offsite S3 / R2 DR

RedRelay treats edge data durability seriously:
* **Data-Safe Redis Defaults:** Local Redis runs with `appendonly yes` (`appendfsync everysec`) and `maxmemory-policy noeviction` so data is never silently evicted.
* **Streaming Constant-RAM Encryption (`RRB3`):** Scheduled or on-demand backups trigger real `BGSAVE` with `INFO persistence` polling, then stream the RDB file directly through **AES-256-GCM** with authenticated `keyId` AAD (Additional Authenticated Data) — keeping RAM usage flat even on budget Android phones.
* **Post-Write SHA-256 Verification:** Every backup archive is checksum-verified immediately after creation.
* **True AOF-Aware Restore & Crash-Safe Rollback:** Restoring a backup cleanly rebuilds `appendonlydir` so Redis 7/8 loads the exact RDB state without stale AOF replay conflicts, with automatic rollback if restore fails.
* **Offsite S3 / Cloudflare R2 Disaster Recovery:** Configure any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, Backblaze B2) in the Console to automatically upload encrypted `RRB3` archives and restore them to **brand-new hardware** in 1 click if your original phone/PC is lost or broken.

---

## 🛡️ Zero-Trust Security, ACL Split-Brain Fencing & Edge Guardrails

* **Zero Inbound Ports:** Edge devices initiate outbound TLS 1.3 (`wss://`) uplinks — zero router port forwarding, zero exposed home IP.
* **Strict Redis 7/8 ACL Separation:** Local Redis enforces distinct `rr_admin` (for agent maintenance/backups/fencing) and `rr_runtime` (for application traffic) ACL identities. Application commands can never execute `FLUSHALL`, `CONFIG`, `DEBUG`, or `SHUTDOWN`.
* **Hardened Multi-Tenant Isolation:**
  * Strict primitive argument validation (`string`/`number` only — blocks nested-array `keyPrefix` bypasses).
  * Delimiter-safe `keyPrefix` enforcement, per-token DB allowlists (`0–31`), `readonly`/`readwrite` roles, token-bucket rate limits, and instant WebSocket revocation.
  * Decoupled `HUB_TOKEN_PEPPER` rotation ring for HMAC-SHA256 token hashing + non-blocking async `scrypt` password hashing.
  * 24+ character high-entropy secret policy, `/metrics` Bearer token lock, and redacted `SLOWLOG` entries so your actual Redis values never land in MongoDB Atlas.
* **Edge Uplink Guardrails:** Unbounded negative ranges (`LRANGE k 0 -1`, `ZRANGE k 0 -1`) are blocked (paginate with `<= 1,000` elements); `MGET`/`DEL` cap at `100` keys; `SCAN COUNT` caps at `500`. Blocking commands (`BLPOP`), Pub/Sub, and Lua (`EVAL`) are intentionally disabled on edge nodes for thermal & uplink safety.
* **Battery-Aware Android Thermal Protection:** Prioritizes real battery temperature (ignoring harmless 53°C 5G SoC spikes), scaling concurrency and Redis `hz` across `performance` → `charging_eco` (`39°C`) → `thermal_throttle` (`43°C`), and enforcing a hard write safety cutoff at `46°C`.
* **Hardened Web Console & Webhooks:** Strict self-only CSP (Zero external CDNs), HttpOnly session cookies, CSRF protection, and SSRF-protected HMAC-signed alert webhooks.

---

## 🖥️ Liquid Glass Cloud Console (6 Navigation Groups)

The Mobile-First **Liquid Glass Console** at **`https://redrelay.onrender.com/console`** (`100dvh` responsive layout, 44px touch targets, `requestAnimationFrame`-throttled SSE updates, First-Run Onboarding Checklist, and honest Hub cold-start banner) organizes operations into **6 clean groups**:

1. **⚡ Overview & Live** — Live Ops/sec & Memory neon charts, **One-Click Connection Doctor** with Survival Score, **4-Stage Request Latency Waterfall** (`Hub · Network · Agent · Redis`), E2E RTT Probe, and redacted Slowlog.
2. **🔍 Data & Web CLI** — Visual Data Browser across all 32 DBs (String/JSON/Hash/List/Set/ZSet pretty-editor, TTL editor, rename, cross-DB key cloning, bulk delete) + Interactive Web CLI with autocomplete & atomic `MULTI/EXEC` batch runner.
3. **🔑 URIs, DBs & Apps** — Manage DBs `0–31`, generate/rotate scoped `REDRELAY_URI` tokens, run DB memory/prefix analyzer, JSON export/import, and monitor or disconnect live SDK applications.
4. **🛡️ Reliability & Logs** — Configurable auto-resolving Alert Center with SSRF-safe signed webhooks, Encrypted `RRB3` Backup & S3/R2 DR Restore manager, and **MongoDB Activity Logs + Error Tracker + Live SSE Stream**.
5. **📱 Devices & Telemetry** — Multi-device fleet switcher (Android, PC, Render, GitHub Blue-Green), groups, tags, maintenance mode, Auto-Failover & ACL Fencing controls, remote Redis restart, and deep live hardware telemetry.
6. **⚙️ Settings & Security** — Live Redis `maxmemory`/eviction policy, thermal power mode, device privacy toggles (GPS opt-in), Master `REDRELAY_URI` rotation, and active Cloud login session management.

---

## 🗄️ Full MongoDB Atlas Persistence

| Collection | Stored Data & Purpose |
| :--- | :--- |
| **`users`** | Accounts, async salted `scrypt` password hashes, `loginCount`, `lastLoginAt`, `lastLoginIp`, `passwordUpdatedAt` |
| **`sessions`** | Active browser sessions, IP, User-Agent, `lastActiveAt`, TTL auto-expiry & instant revocation |
| **`nodes`** | Linked Android/PC/Render/GH nodes, hardware profile, `configSnapshot`, monotonic fencing epoch, connect/disconnect timestamps, `connectionCount` |
| **`databaserecords`** | Normalized DB `0–31` metadata (`name`, `desc`, `color`), live `keyCount`, `expiringCount`, `lastSyncedAt` |
| **`apitokens`** | Peppered HMAC-SHA256 token hashes, masked `uriHint`, `defaultDb`, `allowedDbs`, `role`, `keyPrefix`, batched `usageCount` |
| **`systemconfigs`** | Per-node Redis, power, thermal, privacy, S3/R2 DR, failover, fleet & alert configurations with `updatedBy` & timestamps |
| **`auditlogs`** | 90-day indexed activity trail (`AUTH`, `SESSION`, `PASSWORD`, `TOKEN`, `DB`, `DEVICE`, `CONFIG`, `CLI`, `FAILOVER`, `SYSTEM`) |
| **`errorlogs`** | 30-day persisted error tracker (`hub`, `gateway`, `agent`, `ws`, `auth`, `db`) with HTTP status, path & correlation ID |
| **`oplogs`** | Durable MongoDB OpLog Bridge buffer for zero-data-loss write replay during standby failover promotion |
| **`pairingsessions` & `alerts`** | Time-bound device approval workflows, Single-Primary Hub Lease & auto-resolving threshold alert history |

---

## 💻 Complete CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--force] [--hub <url>]` | Auto-setup for Android Termux (with OpenSSL/Redis ABI Auto-Heal) or PC + browser approval (`--force` bypasses F-Droid check) |
| `redrelay start \| stop \| restart` | Control the detached 24×7 supervised background daemon |
| `redrelay status \| stats` | Daemon PID, WSS uplink state, ACL status & live hardware/Redis telemetry |
| `redrelay link \| unlink` | Re-pair device or remotely revoke Hub credentials, tokens & OS autostart |
| `redrelay backup [create\|list\|verify\|restore <id>]` | Streaming AES-256-GCM (`RRB3`) encrypted, SHA-256 verified local & S3/R2 backups |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log stream (Windows, macOS, Linux, Termux) |
| `redrelay bench [ops]` | Local Redis baseline throughput & p95 latency benchmark |
| `redrelay doctor [--net]` | Full diagnostics + 10-probe Hub RTT, jitter, packet-loss & Survival Score check |
| `redrelay config show \| set <key> <value>` | Manage `redisMaxMemory`, `redisEvictionPolicy`, `redisBackend`, `gps`, `backupIntervalMin`, S3/R2 keys, etc. |
| `redrelay update` | Upgrade `redrelay` globally to `@latest` and restart cleanly without losing data |

---

## ☁️ Self-Hosting the Central Hub & Automated Verification

### Self-Host Central Hub
Deploy `./central-hub` to Render (using [`central-hub/render.yaml`](./central-hub/render.yaml)) or any Node.js `>=20` host:

```bash
cd central-hub
npm ci
cp .env.example .env   # Fill MONGODB_URI, HUB_ENCRYPTION_KEY, HUB_TOKEN_PEPPER, METRICS_TOKEN
npm start
```

Point any edge device to your private Hub:
```bash
redrelay setup --hub https://your-private-hub.onrender.com
```

### ✅ Automated Verification & CI Gate (125+ Live Tests)
RedRelay's CI Gate runs **125+ automated tests** against **real Redis 7 and MongoDB 7 instances** covering ACL split-brain fencing, RRB3 encryption/restore, OpLog failover, token isolation, rate limiting, and SDK auto-pipelining:

```bash
(cd redrelay && npm test)
(cd central-hub && npm test)
(cd redrelay-sdk && npm test)
```

---

## 🛠️ Troubleshooting & Pro Tips

* **Android — "Non-F-Droid Termux Detected":** Play Store and GitHub builds use different signing keys than F-Droid's `Termux:API` and `Termux:Boot`. RedRelay saves the official F-Droid APK to `Downloads/redrelay-apks/com.termux-fdroid.apk`. Uninstall the old build, install the F-Droid APK, and re-run `npm install -g redrelay@latest`.
* **Android 12+ Background Stability:** Disable Android's Phantom Process Killer once over ADB for rock-solid 24×7 uptime:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **Windows PC Redis Options:** RedRelay auto-detects native `redis-server.exe` / `memurai.exe`, **WSL2** (`wsl sudo apt install -y redis-server`), or **Docker Desktop** (automatically launches `redis:7-alpine` with a mounted `redis-docker.conf`).
* **Skip Auto-Setup in CI/CD:** Set `REDRELAY_SKIP_POSTINSTALL=1` or `CI=true`.

---

## 🇮🇳 Origin Story: Who Built It, Why & Roadmap

### 👤 Creator & Architect
**Chandan Tripathy** ([`@jackxcreation`](https://redrelay.onrender.com/)) — *Odisha, India · Built in 2026*

### 💡 Why RedRelay Was Built
Why pay monthly cloud Redis bills or fight ISP CGNAT restrictions when developers already own Android phones and PCs capable of serving thousands of ops/sec? RedRelay was engineered to solve a real-world developer problem: **running durable, low-latency Redis databases on Android Termux and personal hardware behind Indian 4G/5G CGNAT networks** — with zero open ports, enterprise security, and automatic cloud failover.

### 🗺️ Evolution Timeline
* **`v1` (Early 2026) — Foundation:** Termux Reverse-Tunnel Redis Prototype solving Jio/Airtel CGNAT via outbound WebSockets.
* **`v2` (Mid 2026) — Central Hub & SDK:** Multi-tenant MongoDB Hub, 32 logical DBs, scoped `jrt_` tokens, Visual Data Browser, Web CLI, and `redrelay-sdk`.
* **`v3.0` (Late 2026) — Cross-Platform & Security Audit:** Windows/macOS/Linux PC support, full security audit hardening, streaming AES-256-GCM backups, and Mobile-First Console.
* **`v3.9.5` (December 2026) — Production Hardened:** Physical Redis 7/8 ACL split-brain fencing, Render 5m keep-alive, GitHub Actions Blue-Green standby, Durable MongoDB OpLog Bridge, RRB3 + S3/R2 DR, Termux Auto-Heal, Liquid Glass UI, and 125+ live CI gate tests.

---

## 📄 License

Copyright © 2026 **Chandan Tripathy ([RedRelay / `@jackxcreation`](https://github.com/jackxcreation/REDRELAY))** — All Rights Reserved.  
*Proprietary Use-Only License · Personal/internal use only; modification & resale prohibited. Crafted in Odisha, India 🇮🇳*