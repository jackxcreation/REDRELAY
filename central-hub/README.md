<div align="center">

# ☁️ RedRelay Central Cloud Hub

### Multi-Tenant Reverse WebSocket Router, Auto-Failover Engine, Cloud Orchestrator & Cloud Console V5

**Zero-Port-Forwarding Relay · Automatic Failover & Key Mirroring · GitHub Runner Orchestration · Render Cloud Support · Cloud Console V5 · MongoDB Atlas Persistence**

[![Version](https://img.shields.io/badge/Version-3.2.0-00e599?style=for-the-badge)](package.json)
[![Console UI](https://img.shields.io/badge/Console%20UI-V5-f43f5e?style=for-the-badge)](public/index.html)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-38bdf8?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-Atlas%20%2F%20Mongoose%209-a78bfa?style=for-the-badge&logo=mongodb&logoColor=white)](src/models.js)
[![Render](https://img.shields.io/badge/Deploy-Render%20Blueprint-f59e0b?style=for-the-badge)](render.yaml)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](LICENSE)

[**Live Console**](https://redrelay.onrender.com) · [**What's New**](#-whats-new-in-v320) · [**Failover & Orchestrator**](#-auto-failover-key-mirroring--github-orchestrator) · [**Cloud Console V5**](#-cloud-console-v5-frontend) · [**Environment Variables**](#-environment-variables) · [**API & WSS Reference**](#-api--websocket-endpoints) · [**Security**](#-security-hardening) · [**Deploy**](#-local-development--render-deployment)

</div>

---

## Overview

`redrelay-central-hub` is the central control plane, reverse WebSocket router, and fleet reliability engine powering **RedRelay**. It connects backend applications (`redrelay-sdk`, HTTP, or cURL) to self-hosted Redis nodes running on **Android Termux**, **Windows / macOS / Linux PCs**, **Render Cloud**, and **GitHub Cloud Runners**—without exposing any inbound ports on your devices.

From a single Node.js service backed by MongoDB Atlas, the Hub handles:

* **Reverse WebSocket Routing:** Bridges client applications over HTTPS and persistent WebSockets to outbound node uplinks with priority queuing, fail-fast circuit breaking, and optional fast-read caching.
* **Automatic Failover & Encrypted Key Mirroring:** Periodically mirrors active databases into encrypted Hub snapshots and automatically shifts traffic, database labels, and keys to a healthy standby node if a primary device goes offline—without changing your app's `.env`.
* **GitHub & Render Cloud Orchestration:** Issues service-scoped cloud credentials, launches and rotates GitHub cloud runners seamlessly, buffers live operations during transitions via an optional separate MongoDB bridge, and keeps Render cloud nodes alive with periodic keep-alive checks.
* **Cloud Console V5:** A zero-CDN, responsive web console with dedicated `/login` and `/signup` pages, Dark & Light themes, Live Topology view, Connection Doctor, Request Latency Waterfall, Data Browser, Web CLI, Backup/Restore, and MongoDB audit & error explorers.

---

## ✨ What's New in v3.2.0

* **Zero-`.env`-Change Auto-Failover & Safe Failback:** When a primary phone or server drops offline (or hits critical low battery/heat), the Hub restores mirrored keys and database labels onto an online standby node and routes existing `REDRELAY_URI` tokens there automatically. Once the primary node recovers, **Safe Failback** syncs fresh keys back before switching traffic home to prevent split-brain.
* **GitHub Cloud Orchestrator & Blue-Green Rotation:** Connect a dedicated GitHub account (via OAuth or Personal Access Token) to spin up cloud Redis runners with 1 click, vary each run's CI verification steps and runtime window, and overlap new runners before retiring old ones.
* **Optional Separate MongoDB Changeover Buffer:** Configure a dedicated MongoDB URI in GitHub settings to absorb reads, writes, and deletes during runner transitions or emergency cold-starts with zero errors, then flush changes back into Redis once the runner comes online.
* **Service-Scoped Cloud Credentials:** Create per-service cloud enrollment keys with optional service lock, expiration, two-phase rotation, and instant emergency revocation.
* **Render Server Insights & Keep-Alive Monitor:** Dedicated Render server telemetry (container memory, CPU/OS, public IP, health status, and 5-minute ping-pong latency + manual ping trigger).

---

## 🔀 Auto-Failover, Key Mirroring & GitHub Orchestrator

### How Resilience Works When a Device Drops

1. **Continuous & Pre-Emptive Snapshots:** Active databases are mirrored as encrypted snapshots to MongoDB, including an automatic pre-emptive capture when a phone's battery drops to `<= 10%` while discharging or reaches critical temperature.
2. **Standby Selection & Hydration:** If the primary node stays offline past its failover window, the Hub picks the healthiest online standby node (or your preferred backup node), restores the mirrored keys and database metadata, and routes traffic transparently.
3. **Optional Emergency GitHub Backup:** When enabled in GitHub settings and no other standby is online, the Hub activates the changeover buffer immediately and dispatches a fresh GitHub runner to take over.
4. **Safe Failback:** When your original node returns online, you can sync newer keys from the standby back to the primary node in one click.

### GitHub Account Safety Guidance

* **Use a New / Dedicated GitHub Account Only:** Do not connect your primary personal or work GitHub account. Automated cloud runners on free accounts are experimental and may trigger GitHub restrictions or shadow-bans.
* **Two Connection Options:** Connect via GitHub OAuth (after configuring OAuth app credentials on the Hub) or paste a Personal Access Token (`repo` and `workflow` scopes).

---

## 🎨 Cloud Console V5 (Frontend)

The Central Hub includes a zero-CDN Vanilla HTML/CSS/JS control center designed for smooth operation across mobile (`320px`) and desktop (`1920px+`) viewports under a strict `'self'` Content Security Policy.

### Dedicated Authentication & Safe Routing
* **Standalone `/login` & `/signup` Pages:** Direct URL and refresh support, split-screen showcase, password visibility toggles, inline validation, loading states, and a live password strength meter on signup.
* **Smart Redirects & Open-Redirect Protection:** Unauthenticated visits to `/`, `/console`, `/dashboard`, or `/pair?code=...` redirect cleanly to `/login` with safe `next` path validation.

### 6-Group Navigation & Workspace Layout

| Sidebar Group | Views & Capabilities |
| :--- | :--- |
| **Overview** | Overview & Live Monitor (KPIs, Live Topology Hero, Latency Waterfall, Connection Doctor, Benchmark) · Performance Center (RTT percentiles & probes) |
| **Nodes & Fleet** | Devices & Telemetry (Termux, PC, Render & GitHub views, Auto-Failover & Migration controls, GitHub Orchestrator & Bridge settings, fleet tags, remote Redis restart & safe disconnect) |
| **Data Workspace** | Data Browser (32 DBs, key search/type filters, JSON editor, TTL/rename/clone/bulk actions) · Web CLI (autocomplete, history & `MULTI/EXEC` pipelines) |
| **Connections & Access** | Databases (`0–31`) · `REDRELAY_URI` & Scoped API Tokens Directory (role toggle, rotate, revoke, one-time reveal) · Connected Applications |
| **Reliability** | Alert Center & Thresholds · Encrypted Backup & Restore · MongoDB Activity Logs, Error Tracker & Live SSE Stream |
| **Security & Settings** | Redis Memory/Eviction Config, Privacy Controls, Account Password & Active Login Sessions |

### Interactive UX & Accessibility
* **Dark & Light Themes:** Obsidian Dark default with coral-red (`#f43f5e`) accents and a Light mode toggle persisted via UI-only `localStorage` preferences.
* **Productivity & Safety:** Shareable `/console?tab=...` navigation, collapsible desktop sidebar, mobile drawer, Notification Center popover, `Ctrl+K` Command Palette, 6-step Onboarding Checklist, HiDPI Bezier charts, 4-step Guided Tour, custom confirmation dialogs (with typed-word confirmation for destructive actions), and `prefers-reduced-motion` support.

---

## 🏗 Architecture & Modules

```text
central-hub/
├── public/
│   ├── index.html               # Cloud Console V5 SPA shell (views, modals, SSE & Web CLI)
│   ├── login.html               # Dedicated standalone /login page
│   ├── signup.html              # Dedicated standalone /signup page
│   ├── redrelay-v5.css          # V5 Dark & Light design system
│   ├── redrelay-v5.js           # V5 navigation, notifications, Ctrl+K, charts, Render/GitHub & failover UI
│   └── redrelay-auth-v5.js      # Dedicated /login & /signup controller
├── src/
│   ├── server.js                # Express REST API, auth/sessions, pairing, cloud bootstrap, doctor & static routes
│   ├── relay.js                 # Agent/Client WebSocketServer, priority lanes, byte budgets, hot cache, keep-alive & SSE
│   ├── failover.js              # Encrypted snapshot mirror, standby selection, auto-failover, migration & safe failback
│   ├── github-orchestrator.js   # GitHub OAuth/PAT, dynamic workflow commits, secret push & Blue-Green rotation
│   ├── bridge-buffer.js         # Dedicated separate MongoDB changeover buffer & delta flush engine
│   ├── models.js                # Mongoose schemas & TTL indexes
│   ├── db-logger.js             # Non-blocking MongoDB audit, error, config, DB sync & REDRELAY_URI helpers
│   ├── alerts.js                # Threshold alert evaluator, auto-resolve & signed webhooks
│   └── utils/
│       ├── crypto.js            # Async scrypt, AES-256-GCM key ring, token pepper ring & SSRF DNS guard
│       ├── hot-cache.js         # Bounded LRU read cache with write-generation & TTL guards
│       └── idempotency.js       # 30s request deduplication & conflict/ambiguous-outcome guard
├── tests/                       # Automated unit test suite
├── render.yaml                  # Render Blueprint configuration
└── .env.example                 # Environment variable template
```

### Supported Deployment Model
* **Single-Instance WS Router (`WEB_CONCURRENCY=1`):** Active WebSocket connections, rate buckets, hot cache, idempotency entries, and SSE subscribers run in a single Node.js process while durable state is stored in MongoDB Atlas.
* **Graceful Shutdown & Drain:** On `SIGTERM` or `SIGINT`, `/health/ready` returns `503`, connected clients and agents receive jittered reconnect hints, sockets drain cleanly, and MongoDB disconnects before exit.

---

## ⚙️ Environment Variables

Copy `.env.example` to `.env` for local development or configure these in **Render Dashboard → Environment**:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | HTTP & WebSocket listen port (injected automatically on Render) |
| `NODE_ENV` | **Yes** | `production` | Enables strict production encryption checks, origin allowlist & HSTS |
| `MONGODB_URI` | **Yes** | — | Primary MongoDB Atlas connection string (`mongodb+srv://...`) |
| `PUBLIC_BASE_URL` | **Yes** | *(from req)* | Canonical Hub URL (`https://redrelay.onrender.com`) |
| `ALLOWED_ORIGINS` | **Yes** | — | Comma-separated allowed browser/WS origins (`https://redrelay.onrender.com`) |
| `COOKIE_SECURE` | **Yes** | `true` | Forces `Secure` flag on session cookies |
| `HUB_ENCRYPTION_KEY` | **Yes** | — | 64-char hex AES-256-GCM encryption key (`>= 32` chars required in production) |
| `HUB_ENCRYPTION_KEY_ID` | **Yes** | `v1` | Active encryption key version tag |
| `HUB_ENCRYPTION_PREV_KEYS` | No | `""` | Comma-separated prior keys (`v1:oldKey`) for seamless decryption during rotation |
| `HUB_TOKEN_PEPPER` | **Yes** | — | Dedicated HMAC pepper for hashing tokens & cloud keys |
| `HUB_TOKEN_PREV_PEPPERS` | No | `""` | Comma-separated prior peppers kept active during pepper rotation |
| `METRICS_TOKEN` | **Yes** | — | Bearer secret required for `GET /metrics` |
| `MAX_WS_PER_TOKEN` | No | `20` | Max concurrent SDK WebSocket connections per token |
| `HUB_WEBHOOK_SIGNING_KEY` | No | *(pepper)* | Optional dedicated HMAC signing key for alert webhooks |
| `GITHUB_CLIENT_ID` | No | `""` | GitHub OAuth App Client ID (for 1-click browser GitHub connection) |
| `GITHUB_CLIENT_SECRET` | No | `""` | GitHub OAuth App Client Secret |
| `TRUST_CLOUDFLARE` | No | `false` | Set `true` only behind Cloudflare to read `CF-Connecting-IP` |
| `TRUSTED_PROXY_HOPS` | No | `1` | Trusted reverse-proxy hop count for raw WebSocket upgrade IPs |

---

## 🗄 MongoDB Persistence

Durable collections are stored in your primary MongoDB Atlas database (with automatic TTL retention on high-volume log/session/alert collections):

| Collection | Retention | Purpose |
| :--- | :--- | :--- |
| **`users`** | Permanent | Accounts, salted `scrypt` hashes, login metadata, GitHub integration settings & preferences |
| **`sessions`** | 7 days (TTL) | Browser sessions, IP, User-Agent, activity & expiry |
| **`nodes`** | Permanent | Linked edge/cloud nodes, profiles, durability class, failover rules, telemetry & Redis summaries |
| **`nodesnapshots`** | Permanent | Encrypted per-database key mirrors & DB metadata for failover and restoration |
| **`cloudcredentials`** | Permanent | Service-scoped cloud bootstrap keys, provider/service bindings, rotation state & status |
| **`databaserecords`** | Permanent | Database `0–31` labels, colors & synced key counts |
| **`apitokens`** | Permanent | Peppered HMAC token hashes, URI hints, allowed DBs, roles, key prefixes & batched usage |
| **`systemconfigs`** | Permanent | Saved Redis, power, privacy, fleet & alert configurations |
| **`auditlogs`** | 90 days (TTL) | Indexed account, token, database, device, config, backup & CLI audit trail |
| **`errorlogs`** | 30 days (TTL) | Persisted hub, gateway, agent, WebSocket & auth error records |
| **`pairingsessions`** | 10 min (TTL) | Short-lived pairing codes (`RR-XXXX-XXXX`) & encrypted secret handoff |
| **`alerts`** | 30 days (TTL) | Deduplicated, throttled & auto-resolving threshold alerts |

*(Note: When using the optional **Separate Bridge MongoDB** feature, changeover key buffering uses your own configured MongoDB URI and its `redrelay_bridge_kv` collection so your primary Hub database stays isolated.)*

---

## 🔌 API & WebSocket Endpoints

### Pages & Auth Routing
* `GET /login` — Dedicated sign-in page (`public/login.html`)
* `GET /signup` — Dedicated registration page (`public/signup.html`)
* `GET /`, `/console`, `/dashboard` — Cloud Console V5 (`public/index.html`)
* `GET /pair?code=RR-XXXX-XXXX` — Device pairing approval flow

### Health & Metrics
* `GET /health/live` — Process liveness check
* `GET /health/ready` — Readiness check (`503` if MongoDB is disconnected or Hub is draining)
* `GET /health` — Combined status summary
* `GET /metrics` — Prometheus metrics (`Authorization: Bearer <METRICS_TOKEN>`)

### Auth, Sessions & GitHub Integration
* `GET /api/auth/me` · `POST /api/auth/signup` · `POST /api/auth/login` · `POST /api/auth/logout`
* `GET /api/auth/sessions` · `POST /api/auth/sessions/revoke` · `POST /api/auth/change-password`
* `GET /api/github/status` · `GET /api/github/oauth/start` · `GET /api/github/oauth/callback` · `POST /api/github/connect-pat` · `POST /api/github/disconnect` · `POST /api/github/settings` · `POST /api/github/launch` · `POST /api/github/rotate`

### Pairing, Cloud Bootstrap & Uplink
* `POST /api/pair/init` · `GET /api/pair/poll/:pairingId` · `GET /api/pair/details/:pairCode` · `POST /api/pair/approve` · `POST /api/pair/defer` · `POST /api/pair/reject` · `POST /api/agent/unlink`
* `GET|POST /api/cloud/key` · `GET|POST /api/cloud/credentials` · `POST /api/cloud/credentials/:credId/rotate` · `DELETE /api/cloud/credentials/:credId` · `POST /api/cloud/bootstrap`
* `WSS /_agent/uplink` — Outbound node WebSocket uplink

### Node Management, Failover, Logs & Data Gateway
* **Nodes & Diagnostics:** `GET /api/nodes` · `GET /api/nodes/:nodeId/stream` (SSE) · `POST /api/nodes/:nodeId/doctor` · `GET /api/nodes/:nodeId/performance` · `POST /api/nodes/:nodeId/e2e-probe` · `POST /api/nodes/:nodeId/cloud-ping`
* **Failover & Mirroring:** `GET /api/nodes/:nodeId/failover` · `POST /api/nodes/:nodeId/failover/config` · `POST /api/nodes/:nodeId/sync-snapshot` · `POST /api/nodes/:nodeId/failover/switch` · `POST /api/nodes/:nodeId/failover/failback` · `GET /api/nodes/:nodeId/bridge-status`
* **DBs, Tokens & CLI:** `POST /api/nodes/:nodeId/dbs` · `GET|POST /api/nodes/:nodeId/tokens` · `POST /api/nodes/:nodeId/tokens/:tokenId/{rotate,toggle-role}` · `DELETE /api/nodes/:nodeId/tokens/:tokenId` · `POST /api/nodes/:nodeId/master-password` · `POST /api/nodes/:nodeId/{admin,cli,cli/pipeline,key-clone,db-import}`
* **Fleet, Alerts & Backups:** `GET /api/nodes/:nodeId/connections` · `POST /api/nodes/:nodeId/connections/:connId/disconnect` · `GET /api/nodes/:nodeId/alerts` · `POST /api/nodes/:nodeId/alerts/:alertId/{ack,resolve}` · `POST /api/nodes/:nodeId/alert-config` · `GET /api/nodes/:nodeId/backups` · `POST /api/nodes/:nodeId/backups/{create,verify,restore}` · `POST /api/nodes/:nodeId/{fleet,privacy,rename}` · `DELETE /api/nodes/:nodeId{/telemetry}`
* **MongoDB Records:** `GET /api/db-overview` · `GET /api/logs/db` · `GET /api/errors` · `DELETE /api/errors` · `GET /api/nodes/:nodeId/configs`
* **Data Gateway:** `POST /api/v1/ws-ticket` · `POST /db/:db` · `POST /db/:db/pipeline` · `POST /v1/:nodeId/db/:db` · `POST /v1/:nodeId/db/:db/pipeline` · `WSS /db/:db` · `WSS /v1/:nodeId/db/:db`

---

## 🛡 Security Hardening

* **Cookie & Session Security:** Sessions use `HttpOnly`, `SameSite=Lax`, `Secure` cookies; state-changing UI requests require `X-Requested-With: RedRelayUI`; sensitive tokens and credentials are never stored in `localStorage`.
* **Scoped Tenant Isolation:** API tokens enforce allowed databases (`0–31`), delimiter-safe `keyPrefix` checks, `readonly`/`readwrite` roles, per-minute rate limits, and immediate WebSocket session revocation.
* **Command & Payload Guardrails:** Rejects non-primitive arguments, blocks dangerous admin/scripting/blocking/unbounded-range commands at the gateway, enforces per-node and global byte/request queue budgets, and caps JSON bodies (`256kb` default, `5mb` on `/db-import`).
* **SSRF & Secret Protection:** Validates webhook and keep-alive URLs with strict host/port/scheme/DNS checks and disables redirects; signs alert webhooks with HMAC-SHA256; hashes passwords with async `scrypt` and tokens with peppered HMAC-SHA256.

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

Generate random hex secrets anytime:

```bash
node -p "require('crypto').randomBytes(32).toString('hex')"
```

### Deploy on Render

1. Connect the repository to Render using [`render.yaml`](./render.yaml) (Root Directory: `central-hub`, Build Command: `npm ci`, Start Command: `npm start`, Health Check Path: `/health/live`).
2. Configure `MONGODB_URI`, `PUBLIC_BASE_URL`, `ALLOWED_ORIGINS`, `HUB_ENCRYPTION_KEY`, `HUB_TOKEN_PEPPER`, and `METRICS_TOKEN` in Render's **Environment** tab (plus `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` if using GitHub OAuth).
3. Verify readiness:
   ```bash
   curl [https://redrelay.onrender.com/health/ready](https://redrelay.onrender.com/health/ready)
   ```

---

## 🧪 Automated Test Suite

Run the unit test suite:

```bash
npm ci && npm test
```

---

## 📄 License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.