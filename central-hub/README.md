<div align="center">

# ☁️ RedRelay Central Cloud Hub (`v8.3`)

### Multi-Tenant Reverse WebSocket Router, Real-Time Pub/Sub Broker, Auto-Failover Engine, BYO MongoDB Storage & Stealth Zero-Trust Admin Vault

**Zero-Port-Forwarding Relay · Real-Time WSS/HTTP Pub/Sub · Personal BYO MongoDB Storage · Atlas 512 MB Auto-Guard · Physical ACL Split-Brain Fencing · Liquid Glass Console · Stealth MFA Admin Vault**

[![Version](https://img.shields.io/badge/Hub%20Platform-v8.3%20Hardened-00e599?style=for-the-badge)](package.json)
[![Console UI](https://img.shields.io/badge/Console%20UI-Liquid%20Glass-f43f5e?style=for-the-badge)](public/index.html)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-38bdf8?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-Atlas%20%2F%20Mongoose%209-a78bfa?style=for-the-badge&logo=mongodb&logoColor=white)](src/models.js)
[![Tests](https://img.shields.io/badge/Automated%20Tests-111%2B%20Passing-10b981?style=for-the-badge)](#-automated-test-suite)
[![Render](https://img.shields.io/badge/Deploy-Render%20Blueprint-f59e0b?style=for-the-badge)](render.yaml)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](LICENSE)

[**Live Console**](https://redrelay.onrender.com/console) · [**What's New (`v8.0`–`v8.3`)**](#-whats-new-in-v80--v83) · [**Pub/Sub & Failover**](#-real-time-pubsub-auto-failover--byo-mongodb) · [**Architecture**](#-architecture--modules) · [**Environment Variables**](#-environment-variables) · [**API & WSS Reference**](#-api--websocket-endpoints) · [**Security & Stealth Vault**](#-security-hardening--stealth-admin-vault) · [**Deploy**](#-local-development--render-deployment)

</div>

---

## Overview

`redrelay-central-hub` is the central control plane, reverse WebSocket router, real-time Pub/Sub broker, and fleet reliability engine powering **RedRelay**. It connects backend applications (`redrelay-sdk`, `redrelay-py`, `RedRelayEdgeClient`, HTTP, or cURL) to self-hosted Redis nodes running on **Android Termux**, **Windows / macOS / Linux PCs**, **Render Cloud**, and **GitHub Cloud Runners**—without exposing any inbound ports on your devices.

From a single Node.js service backed by MongoDB Atlas, the Hub handles:

* **Reverse WebSocket Routing & Hot-Cache:** Bridges client applications over HTTPS and persistent TLS 1.3 WebSockets to outbound node uplinks with priority queuing, fail-fast circuit breaking, and optional sub-5ms write-invalidated fast-read caching.
* **Real-Time Multi-Tenant Pub/Sub Broker:** Handles `PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, and `PUBSUB CHANNELS/NUMSUB/NUMPAT` over WSS with HTTP-to-WSS cross-publish and zero-drop subscription migration during 1-Click Live Switch.
* **Personal BYO MongoDB Storage & Atlas 512 MB Auto-Guard:** Lets users attach their own free MongoDB Atlas URI (SSRF-validated + AES-256-GCM encrypted) so cloud snapshots and failover bridges use **0 bytes** on the shared Hub Atlas, backed by an automated 15-minute storage guard and Daily 9:00 AM IST Morning Founder Digest.
* **Automatic Failover & Physical ACL Split-Brain Fencing:** Mirrors active databases into encrypted snapshots, fences stale primaries via Redis 7/8 ACL `-@write` + `CLIENT KILL` + monotonic epochs, buffers changeover writes via a Durable MongoDB OpLog Bridge, and switches traffic without changing your app's `.env`.
* **Liquid Glass Console & Self-Service Auth:** Zero-CDN responsive web console under strict `script-src 'self'` CSP, standalone `/login`, `/signup`, `/privacy`, `/terms`, `/status`, and `/support` pages, 6-digit Email/Telegram OTP Forgot Password, Permanent Account Self-Delete, and an isolated Stealth Zero-Trust Super Admin Vault.

---

## ✨ What's New in `v8.0` – `v8.3`

* **📡 Real-Time Multi-Tenant Redis Pub/Sub (`v8.3`):** Full `PUBLISH`, `SUBSCRIBE`, `PSUBSCRIBE`, `UNSUBSCRIBE`, `PUNSUBSCRIBE`, and `PUBSUB` over WSS & HTTP (`src/pubsub-broker.js`). Enforces `(ownerId, nodeId)` isolation, delimiter-safe `keyPrefix` channel/glob rules, `readonly` publish blocking, and in-place subscription migration during 1-Click Live Switch. Includes an in-Console **Starter Recipes** drawer (`public/redrelay-recipes.js`) for Node Pub/Sub, Express Rate Limiting, Python (`redrelay-py`), and Cloudflare/Vercel Edge.
* **🔐 DPDP Legal Compliance, OTP Forgot Password & Self-Delete (`v8.2`):** Upgraded `/privacy` and `/terms` pages with sticky TOC and Quick Summary modal, legal acceptance checkboxes on `/login` & `/signup` (recorded with `legalAcceptedAt` & `legalVersion`), 6-digit Email/Telegram OTP **Forgot Password** (`/api/auth/forgot-password` & `/api/auth/reset-password`), and **Permanent Account Self-Delete** (`/api/auth/delete-account`).
* **🗄️ Personal BYO MongoDB Storage + Atlas 512 MB Auto-Guard (`v8.1`):** Users can test and connect their own free MongoDB Atlas URI in **Settings → Personal MongoDB Storage** (`/api/storage/byo-mongo`), routing all snapshots (`NodeSnapshot`, `NodeSnapshotChunk`, `NodeSnapshotManifest`) and bridge OpLog to their own DB (up to 64 MB cap). Includes a background **Atlas 512 MB Auto-Guard** (75% standard / 85% aggressive cleanup) and **Daily 9:00 AM IST Morning Digest** (`src/platform-guard.js`).
* **🕵️ Stealth Zero-Trust Super Admin Command Center (`v8.0`):** Direct `/admin*` URLs return plain `404 Not Found` (logging `ADMIN_PROBE`). Admin UI assets (`src/admin-assets/`) live strictly outside `public/` and load only after a secret knock + multi-factor Vault unlock (Account Password + `ADMIN_VAULT_SECRET` + optional/mandatory 6-digit Telegram/Email 2FA OTP) bound to an `HttpOnly`, `SameSite=Strict` cookie and CSRF nonce.

---

## 🔀 Real-Time Pub/Sub, Auto-Failover & BYO MongoDB

### Real-Time Pub/Sub Architecture
* **WSS Subscribers:** Connected SDK clients subscribe to exact channels or Redis glob patterns (`orders:*`) and receive `pubsub_message` / `pubsub_pmessage` push frames in real time.
* **HTTP-to-WSS Cross-Publish:** Clients using `redrelay-py`, `RedRelayEdgeClient`, or cURL can `POST ["PUBLISH", "channel", "payload"]` to `/db/:db` or `/v1/:nodeId/db/:db` and fan out immediately to all matching WSS subscribers.
* **Live Switch Safe:** When `repointClientSocketsInPlace` shifts a node to a standby or cloud runner, `repointNodeSubscriptions()` migrates all active channel and pattern subscriptions atomically.

### Personal BYO MongoDB & Atlas Protection
* **User-Owned Snapshot Storage:** In **Settings**, users paste their own `mongodb+srv://...` URI. The Hub validates it with SSRF DNS checks (`assertSafeMongoUri`), pings it, and encrypts it with AES-256-GCM.
* **Optional BYO-Only Policy:** Founders can toggle **Require User BYO MongoDB for Cloud Snapshots** inside the Stealth Admin Vault (**9. Broadcast & Policy**) or via `REQUIRE_BYO_MONGO_FOR_SNAPSHOTS=true` so shared Hub storage is never consumed by user snapshots.
* **Atlas 512 MB Auto-Guard:** Runs every 15 minutes on the primary Hub lease, pruning expired sessions, pairings, resolved errors, and orphaned snapshots at `75%` (and old non-5xx errors + expired DLQ at `85%`) with Telegram/Email alerts.

### Auto-Failover & GitHub Orchestrator
1. **Continuous & Pre-Emptive Snapshots:** Mirrors active DBs into encrypted snapshots (including pre-emptive capture when phone battery drops to `<= 10%` or overheats).
2. **Physical Split-Brain Fencing:** Enforces Redis 7/8 ACL `-@write` on `rr_runtime` + `default`, verifies via `ACL GETUSER`, runs `CLIENT KILL`, and increments monotonic fencing epochs.
3. **Standby Hydration & Durable OpLog Bridge:** Restores verified snapshots onto the healthiest standby (PC, Render, or GitHub Actions Blue-Green runner) and replays buffered writes with zero `.env` changes.

---

## 🏗 Architecture & Modules

```text
central-hub/
├── public/
│   ├── index.html                  # Liquid Glass Cloud Console SPA shell
│   ├── landing.html                # Public flagship landing page (GET /)
│   ├── login.html & signup.html    # Standalone auth pages with legal consent & OTP reset
│   ├── privacy.html & terms.html   # DPDP-aligned Privacy Policy & Terms of Use
│   ├── status.html & support.html  # Public status & creator support/UPI pages
│   ├── redrelay-legal.css          # Zero-CDN Liquid Glass legal styling
│   ├── redrelay-auth-legal.js      # Forgot Password OTP modal & Quick Legal Summary modal
│   ├── redrelay-account-self.js    # Permanent Account Self-Delete & sidebar legal links
│   ├── redrelay-byo-mongo.js       # Settings UI card for Personal BYO MongoDB Storage
│   ├── redrelay-recipes.js         # Starter Recipes drawer (Pub/Sub, Rate Limit, Python, Edge)
│   └── redrelay-console-ext.js     # Announcement banner & stealth founder knock listener
├── src/
│   ├── server.js                   # Express REST API, auth/OTP/self-delete, pairing, gateway & routing
│   ├── relay.js                    # Agent/Client WSS router, Hot-Cache, Pub/Sub wiring, keep-alive & SSE
│   ├── pubsub-broker.js            # Multi-tenant Redis Pub/Sub broker (glob match, prefix guard, repoint)
│   ├── user-storage.js             # SSRF-safe per-user BYO MongoDB connection pool & /api/storage routes
│   ├── platform-guard.js           # Atlas 512 MB Auto-Guard & Daily 9:00 AM IST Morning Founder Digest
│   ├── admin-vault-orchestrator.js # Stealth 404 trap, MFA Vault, 10-module Admin API & Support Inspector
│   ├── admin-assets/               # Isolated Admin Vault UI (vault-ui.js, vault-ui.css — NEVER in public/)
│   ├── failover.js                 # Encrypted snapshot mirror (BYO-aware), ACL fencing & safe failback
│   ├── github-orchestrator.js      # GitHub OAuth/PAT, dynamic workflow commits & Blue-Green rotation
│   ├── bridge-buffer.js            # Durable MongoDB OpLog changeover buffer & delta flush engine
│   ├── hub-lease.js                # Single-Primary Hub Lease CAS coordinator
│   ├── models.js                   # Mongoose schemas & TTL indexes
│   ├── db-logger.js                # Non-blocking audit, error, config, DB sync & REDRELAY_URI helpers
│   ├── alerts.js                   # Threshold alert evaluator, auto-resolve & signed webhooks
│   └── utils/                      # crypto.js, hot-cache.js, idempotency.js, telegram-bridge.js, email-bridge.js
├── tests/                          # 111+ automated gate tests (v2.3 through v8.3)
├── render.yaml                     # Render Blueprint configuration
└── .env.example                    # Environment variable template
```

---

## ⚙️ Environment Variables

Copy `.env.example` to `.env` for local development or configure these in **Render Dashboard → Environment**:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | HTTP & WebSocket listen port (auto-injected on Render) |
| `NODE_ENV` | **Yes** | `production` | Enables strict production encryption checks, origin allowlist & HSTS |
| `MONGODB_URI` | **Yes** | — | Primary MongoDB Atlas connection string (`mongodb+srv://...`) |
| `PUBLIC_BASE_URL` | **Yes** | *(from req)* | Canonical Hub URL (`https://redrelay.onrender.com`) |
| `ALLOWED_ORIGINS` | **Yes** | — | Comma-separated allowed browser/WS origins |
| `COOKIE_SECURE` | **Yes** | `true` | Forces `Secure` flag on session & admin vault cookies |
| `HUB_ENCRYPTION_KEY` | **Yes** | — | 64-char hex AES-256-GCM key (`>= 32` chars required in production) |
| `HUB_TOKEN_PEPPER` | **Yes** | — | Dedicated HMAC pepper for hashing API tokens & cloud keys |
| `METRICS_TOKEN` | **Yes** | — | Bearer secret required for `GET /metrics` |
| `SUPER_ADMIN_USERNAMES` | Rec. | `jack09` | Comma-separated founder usernames allowed to knock on the Stealth Admin Vault |
| `SUPER_ADMIN_EMAILS` | No | `""` | Optional backup founder email allowlist |
| `ADMIN_VAULT_SECRET` | Rec. | *(DB setup)* | Master Vault Passphrase (16+ chars); locks passphrase via env when set |
| `ADMIN_REQUIRE_2FA` | No | `false` | Set `true` to require 6-digit Telegram/Email OTP on every Admin Vault unlock |
| `ATLAS_QUOTA_MB` / `ATLAS_WARN_PCT` / `ATLAS_CRIT_PCT` | No | `512` / `75` / `85` | Atlas 512 MB Auto-Guard thresholds |
| `ADMIN_DIGEST_ENABLED` / `ADMIN_DIGEST_HOUR_IST` | No | `true` / `9` | Daily Morning Founder Digest schedule (IST) |
| `REQUIRE_BYO_MONGO_FOR_SNAPSHOTS` | No | `false` | Set `true` to require users to link personal BYO MongoDB for snapshots |
| `TELEGRAM_SERVER_URL` / `REDRELAY_TG_BRIDGE_SECRET` | No | `""` | Optional Telegram bridge for 2FA OTP, intrusion alerts & daily digest |
| `EMAIL_BRIDGE_ENABLED` / `EMAIL_SERVER_URL` / `REDRELAY_EMAIL_BRIDGE_SECRET` / `EMAIL_ADMIN_TO` | No | `""` | Optional Email bridge for Forgot Password OTP, 2FA OTP & founder alerts |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | No | `""` | GitHub OAuth App credentials for 1-click browser GitHub connection |

---

## 🗄 MongoDB Persistence

| Collection | Retention | Purpose |
| :--- | :--- | :--- |
| **`users`** | Permanent | Accounts, async `scrypt` hashes, `suspended` state, `legalAcceptedAt`, `passwordReset` OTP hash, `userStorage` (BYO MongoDB URI enc), GitHub integration & preferences |
| **`sessions`** | 7 days (TTL) | Active browser sessions, IP, User-Agent, activity & revocation |
| **`nodes`** | Permanent | Linked Termux/PC/Render/GH nodes, hardware profiles, monotonic fencing epoch, failover rules & telemetry |
| **`nodesnapshots` / `chunks` / `manifests`** | 7 days (TTL) | Encrypted per-DB key mirrors (stored in user's own BYO MongoDB when linked) |
| **`bridgestates` / `bridgeoplogs` / `bridgedeadletters`** | Operational | Durable MongoDB OpLog Bridge state, replayable mutations & DLQ |
| **`platformsettings` & `adminvaultsessions`** | Permanent / 30m TTL | Global announcement banner, maintenance mode, IP banlist, BYO snapshot policy, digest state & elevated Admin Vault sessions |
| **`apitokens` & `databaserecords`** | Permanent | Peppered HMAC token hashes, DB `0–31` labels, IP allowlists, roles, key prefixes & usage counters |
| **`auditlogs` & `errorlogs`** | 90d / 7d (TTL) | Security audit trail & persisted Hub/Gateway/Agent error tracker |
| **`supporttickets` & `sponsortips`** | 60d / Permanent | Support inbox with founder replies & voluntary UPI tip verification |
| **`hubinstanceleases` / `pairingsessions` / `alerts`** | Short / 30d TTL | Single-Primary Hub Lease CAS lock, pairing codes & auto-resolving alerts |

---

## 🔌 API & WebSocket Endpoints

### Public Pages & Auth
* **Pages:** `GET /` (Landing) · `/console` · `/login` · `/signup` · `/privacy` (`/privacy-policy`) · `/terms` (`/terms-and-conditions`) · `/status` · `/support` · `/pair?code=...`
* **Auth & Self-Service:** `GET /api/auth/me` · `POST /api/auth/{signup,login,logout,change-password,forgot-password,reset-password,delete-account}` · `GET /api/auth/sessions` · `POST /api/auth/sessions/revoke`
* **Public Status:** `GET /health/live` · `GET /health/ready` · `GET /api/public/announcement` · `GET /metrics` (`Bearer METRICS_TOKEN`)

### Personal BYO MongoDB Storage
* `GET /api/storage/byo-mongo` — Current user's BYO MongoDB status & snapshot policy
* `POST /api/storage/byo-mongo/test` — SSRF-safe live ping & stats test
* `POST /api/storage/byo-mongo` — Save encrypted BYO MongoDB URI (for snapshots & bridge)
* `DELETE /api/storage/byo-mongo` — Close pooled connection & erase saved URI

### Data Gateway & Real-Time Pub/Sub
* **HTTP Gateway:** `POST /db/:db` · `POST /db/:db/pipeline` · `POST /v1/:nodeId/db/:db` · `POST /v1/:nodeId/db/:db/pipeline` *(supports `PUBLISH` and `PUBSUB` with live WSS fanout)*
* **WebSocket Gateway:** `POST /api/v1/ws-ticket` · `WSS /db/:db` · `WSS /v1/:nodeId/db/:db` *(supports `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, `PUBLISH`, `PUBSUB`)*
* **Agent Uplink:** `WSS /_agent/uplink`

### Stealth Admin Vault (`/api/_sys/v/*`)
* Direct `/admin*`, `/administrator*`, `/superadmin*`, `/wp-admin*` paths always return **`404 Not Found`** and log `ADMIN_PROBE`.
* All `/api/_sys/v/*` endpoints (including dynamic UI delivery `/ui.js` & `/ui.css`) return stealth **`404 Not Found`** unless backed by a verified founder `rr_adm_vlt` cookie + `X-Admin-Nonce` header.

---

## 🛡 Security Hardening & Stealth Admin Vault

* **Strict CSP & Zero External CDNs:** Enforces `script-src 'self'` with zero inline scripts, zero inline event handlers, and zero third-party JS/CSS CDNs across all public pages and the Console.
* **Cookie & Session Isolation:** `HttpOnly`, `SameSite=Lax` auth cookies; `X-Requested-With: RedRelayUI` CSRF header on state-changing routes; sensitive tokens/secrets never touch `localStorage`.
* **Scoped Multi-Tenant Gateway:** Enforces DB (`0–31`) allowlists, delimiter-safe `keyPrefix` (for both Redis keys and Pub/Sub channels/patterns), IP/CIDR allowlists, token-bucket rate limits, and instant WebSocket revocation.
* **Stealth Zero-Trust Admin Vault:**
  * Triggered only by founder allowlist via 7 rapid clicks on the sidebar `REDRELAY` logo, `Ctrl+Shift+Alt+A`, or `::rr-vault` in `Ctrl+K`.
  * Multi-factor gate: Account Password + Master Vault Passphrase (`ADMIN_VAULT_SECRET`) + 6-digit Telegram/Email 2FA OTP, with 5-attempt brute-force lockout and 3-attempt critical intrusion alerts.
  * 30-minute sliding / 2-hour absolute `HttpOnly`, `SameSite=Strict` cookie bound to `userId` + `mainSessionId` + `User-Agent` hash, with 1-click **Lock Vault** and **Panic Lock All**.

---

## 🚀 Local Development & Render Deployment

### Local Setup

```bash
cd central-hub
npm ci
cp .env.example .env
# Add MONGODB_URI and generate strong secrets in .env
npm run dev
```

Generate strong secrets anytime:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Deploy on Render

1. Connect the repository to Render using [`render.yaml`](./render.yaml) (Root Directory: `central-hub`, Build Command: `npm ci`, Start Command: `npm start`, Health Check Path: `/health/ready`).
2. Configure `MONGODB_URI`, `PUBLIC_BASE_URL`, `ALLOWED_ORIGINS`, `HUB_ENCRYPTION_KEY`, `HUB_TOKEN_PEPPER`, `METRICS_TOKEN`, `SUPER_ADMIN_USERNAMES`, and `ADMIN_VAULT_SECRET` in Render's **Environment** tab.
3. Verify readiness:
   ```bash
   curl https://redrelay.onrender.com/health/ready
   ```

---

## 🧪 Automated Test Suite

Run all 111+ automated gate tests (covering failover, ACL fencing, CSP, Stealth Admin Vault, BYO MongoDB, Legal/OTP Auth, and Real-Time Pub/Sub):

```bash
node --test --test-concurrency=2 tests/*.test.js
```

---

## 📄 License

Copyright © 2026 **Chandan Tripathy ([RedRelay / `@jackxcreation`](https://github.com/jackxcreation/REDRELAY))** — All Rights Reserved.  
*Proprietary Use-Only License · Personal/internal use only; modification & resale prohibited.*

