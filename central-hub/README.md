<div align="center">

# ☁️ RedRelay Central Cloud Hub

### Multi-Tenant Reverse WebSocket Router, Unified `REDRELAY_URI` Control Plane, Cloud Console V5 & MongoDB Persistence Engine

**Zero-Port-Forwarding Relay · Cloud Console V5 (Dark & Light) · Dedicated `/login` & `/signup` · 10 MongoDB Collections · `<5ms` Hot Cache · SSRF-Safe Alerts · Prometheus `/metrics`**

[![Version](https://img.shields.io/badge/Version-3.0.0-00e599?style=for-the-badge)](package.json)
[![Console UI](https://img.shields.io/badge/Console%20UI-V5-f43f5e?style=for-the-badge)](public/index.html)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-38bdf8?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![MongoDB](https://img.shields.io/badge/MongoDB-Atlas%20%2F%20Mongoose%209-a78bfa?style=for-the-badge&logo=mongodb&logoColor=white)](src/models.js)
[![Render](https://img.shields.io/badge/Deploy-Render%20Blueprint-f59e0b?style=for-the-badge)](render.yaml)
[![License: MIT](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](LICENSE)

[**Live Console**](https://redrelay.onrender.com) · [**Cloud Console V5**](#-cloud-console-v5-frontend) · [**Architecture**](#-architecture--modules) · [**Environment Variables**](#-environment-variables) · [**MongoDB Schema**](#-mongodb-persistence-10-collections) · [**API & WSS Reference**](#-api--websocket-endpoints) · [**Security**](#-security-hardening) · [**Deploy**](#-local-development--render-deployment)

</div>

---

## Overview

`redrelay-central-hub` is the central control plane and reverse WebSocket relay powering **RedRelay**. It bridges cloud backend applications (`redrelay-sdk`, HTTP, or cURL) to self-hosted edge Redis nodes running on **Android Termux** or **Windows / macOS / Linux PCs**—without exposing any inbound home/device ports.

It serves four core responsibilities from a single hardened Node.js service:
1. **Reverse WebSocket Relay (`WSS /_agent/uplink` ↔ `WSS/HTTPS /db/:db`):** Multiplexes client Redis commands and atomic pipelines over persistent outbound agent uplinks with priority lanes, fail-fast circuit breaking, and an optional `<5ms` Hub hot cache.
2. **Unified `REDRELAY_URI` & Multi-Tenant Auth:** Issues scoped `jrt_` tokens packed into single-line `redrelay://` `.env` URIs with per-DB allowlists (`0–31`), delimiter-enforced key prefixes, roles, and instant WebSocket revocation.
3. **Full MongoDB Atlas Persistence:** Durably indexes users, login sessions, linked edge nodes, DB metadata, tokens, system configs, 90-day activity logs, 30-day error logs, pairing workflows, and auto-resolving alerts.
4. **Cloud Console V5 (`public/`):** Zero-framework, GPU-accelerated Vanilla HTML/CSS/JS control center with dedicated `/login` & `/signup` pages, Obsidian Dark & Porcelain Light themes, a 6-group collapsible sidebar, Notification Center, keyboard-driven `Ctrl+K` Command Palette, Live Topology Hero, HiDPI Bezier charts, Connection Doctor, Data Browser, Web CLI, Backup/Restore, and MongoDB Log & Error Explorers.

---

## 🎨 Cloud Console V5 (Frontend)

The Central Hub ships with a self-contained, zero-CDN Vanilla JS frontend engineered for 60 FPS responsiveness from `320px` mobile screens to `1920px+` widescreen displays—fully compliant with the Hub's strict `'self'` Content Security Policy.

### Dedicated Authentication & Safe Routing
- **Standalone URLs:** Separate `/login` (`public/login.html`) and `/signup` (`public/signup.html`) pages with direct-link and browser-refresh support, split-screen product showcase, show/hide password toggles, inline validation, button loading states, and a live 4-bar password strength meter on signup.
- **Auth-Aware Redirects:** Unauthenticated visits to `/`, `/console`, `/dashboard`, or `/pair?code=...` redirect to `/login?next=...`, while authenticated users opening `/login` or `/signup` redirect automatically to `/console` (or the validated destination).
- **Open-Redirect Protection:** All `next` parameters pass through `sanitizeNextPath()` on both server and client, blocking external URLs, protocol-relative paths (`//evil.com`), and non-whitelisted routes while preserving `/pair?code=...` device pairing flows.

### 6-Group Collapsible Navigation & Workspace Layout
| Sidebar Group | Views & Capabilities |
| :--- | :--- |
| **Overview** | Overview & Live Monitor (KPIs, Live Topology Hero, Latency Waterfall, Connection Doctor, Benchmark) · Performance Center (E2E Probe & RTT percentiles) |
| **Nodes & Fleet** | Devices & Hardware Telemetry (CPU, RAM, battery, thermal, network, opt-in GPS, fleet tags, remote Redis restart & safe disconnect) |
| **Data Workspace** | Visual Data Browser (32 DBs, key search/type filters, JSON editor, TTL/rename/clone/bulk actions) · Interactive Web CLI (autocomplete, history & atomic `MULTI/EXEC` pipelines) |
| **Connections & Access** | Databases (`0–31`) · Dedicated `REDRELAY_URI` & Scoped API Tokens Directory (role toggle, rotate, delete, one-time reveal) · Connected Applications (live SDK/WS clients) |
| **Reliability** | Alert Center & Thresholds · Encrypted Backup & Restore (streaming AES-256-GCM RDB snapshots) · Activity & Error Logs (MongoDB audit, error tracker & live SSE stream) |
| **Security & Settings** | Direct-anchor cards for Redis Configuration, Privacy Controls, Account Security, and Active Login Sessions |

### Interactive UX, Motion & Accessibility
- **Dark & Light Themes:** Refined Obsidian Dark default with RedRelay coral-red (`#f43f5e`) brand accents and a crisp Porcelain Light mode toggle persisted safely via UI-only `localStorage` preferences.
- **Header & Navigation Utilities:** Live breadcrumbs, shareable `/console?tab=...` URL history (browser back/forward support), desktop sidebar collapse/expand, mobile slide-out drawer with backdrop, Notification Center popover (live alert counts + inline Ack/Resolve), and User Profile menu.
- **Upgraded Notifications & Dialogs:** Stacked animated Toast notifications (`success`, `error`, `warning`, `info`, `loading`) with countdown bars and manual dismiss, plus keyboard-accessible custom Confirmation modals with typed-word confirmation for destructive actions (zero native `window.alert`/`confirm`/`prompt`).
- **Command Palette & Guided Onboarding:** Keyboard-navigable `Ctrl+K` Command Palette (jump to tabs, switch active nodes, trigger quick actions), a 6-step First-Time Onboarding Checklist, smart actionable empty states, HiDPI smooth Bezier charts, a 4-step Interactive Guided Tour, and full `prefers-reduced-motion` support.

---

## 🏗 Architecture & Modules

```text
central-hub/
├── public/
│   ├── index.html               # Cloud Console V5 SPA shell (all 11 views, modals, SSE & Web CLI logic)
│   ├── login.html               # Dedicated standalone /login page (split showcase + password toggle)
│   ├── signup.html              # Dedicated standalone /signup page (live password strength meter)
│   ├── redrelay-v5.css          # V5 Obsidian Dark & Light design system (GPU animations, 320px–1920px)
│   ├── redrelay-v5.js           # V5 sidebar, Notification Center, Ctrl+K palette, Bezier charts & tour
│   └── redrelay-auth-v5.js      # Dedicated /login & /signup controller (CSRF header + safe redirects)
├── src/
│   ├── server.js                # Express REST API, auth/sessions, /login & /signup routes, pairing & doctor
│   ├── relay.js                 # Agent/Client WebSocketServer, priority lanes, circuit breaker, SSE & /metrics
│   ├── models.js                # 10 indexed Mongoose schemas with TTL policies
│   ├── db-logger.js             # Non-blocking MongoDB audit, error, config, DB sync & REDRELAY_URI helpers
│   ├── alerts.js                # Rolling error-rate & telemetry alert engine, auto-resolve & signed webhooks
│   └── utils/
│       ├── crypto.js            # Async scrypt, AES-256-GCM key ring, decoupled token pepper & SSRF DNS guard
│       ├── hot-cache.js         # Bounded LRU read cache (1,000 keys/node, 16 MB global) with write-gen guard
│       └── idempotency.js       # 30s request deduplication + 409 conflict & 504/502 ambiguous tombstone guard
├── tests/                       # 19 automated unit tests (security, metrics/alerts, hot-cache, MongoDB, v3.0, V5 UI/auth)
├── render.yaml                  # Ready-to-deploy Render Blueprint
└── .env.example                 # Complete environment variable template
```

### Supported Deployment Model
- **Single-Instance WS Router (`WEB_CONCURRENCY=1`):** Active agent/client sockets, rate buckets, hot cache, idempotency tombstones, and SSE subscriber registries live in process memory for minimal routing overhead, while all durable state lives in MongoDB Atlas.
- **Graceful Shutdown & Drain:** On `SIGTERM` / `SIGINT`, `/health/ready` flips to `503`, connected agents and SDKs receive jittered `{ type: "reconnect", afterMs }` hints to prevent reconnect storms, sockets drain cleanly, and Mongoose disconnects before exit.

---

## ⚙️ Environment Variables

Copy `.env.example` to `.env` locally or configure these in the **Render Dashboard → Environment** tab:

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `3000` | HTTP & WebSocket listen port (Render injects automatically) |
| `NODE_ENV` | **Yes** | `production` | Enables strict production encryption checks, origin allowlist & HSTS |
| `MONGODB_URI` | **Yes** | — | MongoDB Atlas connection string (`mongodb+srv://...`) |
| `PUBLIC_BASE_URL` | **Yes** | *(from req)* | Canonical Hub URL (`https://redrelay.onrender.com`) used in pairing links & `REDRELAY_URI` |
| `ALLOWED_ORIGINS` | **Yes** | — | Comma-separated allowed browser/WS origins (`https://redrelay.onrender.com`) |
| `COOKIE_SECURE` | **Yes** | `true` | Forces `Secure` flag on `rr_sid` HttpOnly session cookies |
| `HUB_ENCRYPTION_KEY` | **Yes** | — | 64-char hex AES-256-GCM master key (mandatory `>=32` chars in production) |
| `HUB_ENCRYPTION_KEY_ID` | **Yes** | `v1` | Active encryption key version tag for zero-downtime key rotation |
| `HUB_ENCRYPTION_PREV_KEYS` | No | `""` | Previous encryption keys (`v1:oldKey,v2:olderKey`) for seamless decryption during rotation |
| `HUB_TOKEN_PEPPER` | **Yes** | — | Dedicated 64-char hex HMAC pepper for token & master password hashing (decoupled from encryption key) |
| `HUB_TOKEN_PREV_PEPPERS` | No | `""` | Comma-separated prior peppers kept active during zero-downtime pepper rotation |
| `METRICS_TOKEN` | **Yes** | — | Bearer secret required to scrape Prometheus `GET /metrics` |
| `MAX_WS_PER_TOKEN` | No | `20` | Maximum simultaneous SDK WebSocket connections allowed per token |
| `HUB_WEBHOOK_SIGNING_KEY` | No | *(pepper)* | Optional dedicated HMAC key for `X-RedRelay-Signature` alert webhook headers |
| `TRUST_CLOUDFLARE` | No | `false` | Set `true` only if Hub sits behind Cloudflare to read `CF-Connecting-IP` |
| `TRUSTED_PROXY_HOPS` | No | `1` | Number of trusted reverse-proxy hops when resolving raw WebSocket upgrade IPs |

---

## 🗄 MongoDB Persistence (10 Collections)

All operational metadata, audit trails, and errors are persisted in MongoDB Atlas with automatic TTL expiry on high-volume collections:

| Collection | TTL / Retention | Purpose |
| :--- | :--- | :--- |
| **`users`** | Permanent | Accounts, async salted `scrypt` hashes, `loginCount`, `lastLoginAt`, `lastLoginIp`, `passwordUpdatedAt` |
| **`sessions`** | 7 days (TTL) | Active dashboard sessions, IP, browser User-Agent, `lastActiveAt` |
| **`nodes`** | Permanent | Linked Android/PC edge nodes, device profile, `configSnapshot`, connection timestamps & cached telemetry |
| **`databaserecords`** | Permanent | Normalized DB `0–31` labels (`name`, `desc`, `color`), live `keyCount` & `expiringCount` |
| **`apitokens`** | Permanent | Peppered HMAC-SHA256 token hashes, masked `uriHint`, `allowedDbs`, `role`, `keyPrefix`, batched `usageCount` |
| **`systemconfigs`** | Permanent | Per-node saved Redis config, thermal power override, privacy toggles, fleet & alert thresholds |
| **`auditlogs`** | 90 days (TTL) | Indexed activity log (`AUTH`, `SESSION`, `PASSWORD`, `TOKEN`, `DB`, `DEVICE`, `CONFIG`, `CLI`, `SYSTEM`) |
| **`errorlogs`** | 30 days (TTL) | Persisted error tracker (`hub`, `gateway`, `agent`, `ws`, `auth`, `db`) with HTTP code, path & correlation ID |
| **`pairingsessions`** | 10 min (TTL) | Ephemeral device pairing codes (`RR-XXXX-XXXX`) & AES-256-GCM encrypted one-time secret handoff |
| **`alerts`** | 30 days (TTL) | Throttled, deduplicated & auto-resolving threshold alerts (`HIGH_CPU`, `HIGH_TEMP`, `HIGH_LATENCY`, `NODE_OFFLINE`, etc.) |

---

## 🔌 API & WebSocket Endpoints

### Frontend Pages & Auth Routing
| Route | Behavior |
| :--- | :--- |
| `GET /login` | Serves `public/login.html` (redirects authenticated users to `/console` or safe `?next=`) |
| `GET /signup` | Serves `public/signup.html` (redirects authenticated users to `/console` or safe `?next=`) |
| `GET /`, `/console`, `/dashboard` | Serves Cloud Console V5 (`public/index.html`); redirects unauthenticated users to `/login` |
| `GET /pair?code=RR-XXXX-XXXX` | Preserves pairing code through `/login?next=/pair?code=...` and opens the Device Approval modal after sign-in |

### Health & Observability
| Endpoint | Auth | Description |
| :--- | :--- | :--- |
| `GET /health/live` | Public | Process liveness probe (`200` while alive, reports version & uptime) |
| `GET /health/ready` | Public | Dependency readiness probe (`503` when MongoDB is disconnected or Hub is draining) |
| `GET /health` | Public | Combined health summary (`healthy` / `degraded`, online node count) |
| `GET /metrics` | `Bearer METRICS_TOKEN` | Prometheus `0.0.4` metrics (online nodes, client connections, hot-cache stats, per-node RTT percentiles) |

### Authentication & Sessions (CSRF `X-Requested-With: RedRelayUI` + `HttpOnly` Cookie)
- `GET /api/auth/me` · `POST /api/auth/signup` · `POST /api/auth/login` · `POST /api/auth/logout`
- `GET /api/auth/sessions` · `POST /api/auth/sessions/revoke` · `POST /api/auth/change-password`

### Device Pairing & Agent Uplink
- `POST /api/pair/init` · `GET /api/pair/poll/:pairingId` · `GET /api/pair/details/:pairCode`
- `POST /api/pair/approve` · `POST /api/pair/defer` · `POST /api/pair/reject` · `POST /api/agent/unlink`
- `WSS /_agent/uplink` — Persistent outbound agent tunnel authenticated via `x-node-id`, `x-node-secret`, and `x-device-id`

### Node Control Plane & MongoDB Explorers (Owner-Isolated)
- **Live & Diagnostics:** `GET /api/nodes` · `GET /api/nodes/:nodeId/stream` (per-node SSE) · `POST /api/nodes/:nodeId/doctor` · `GET /api/nodes/:nodeId/performance` · `POST /api/nodes/:nodeId/e2e-probe`
- **Databases, Tokens & CLI:** `POST /api/nodes/:nodeId/dbs` · `GET|POST /api/nodes/:nodeId/tokens` · `POST /api/nodes/:nodeId/tokens/:tokenId/{rotate,toggle-role}` · `DELETE /api/nodes/:nodeId/tokens/:tokenId` · `POST /api/nodes/:nodeId/master-password` · `POST /api/nodes/:nodeId/{admin,cli,cli/pipeline,key-clone,db-import}`
- **Fleet, Alerts & Backups:** `GET /api/nodes/:nodeId/connections` · `POST /api/nodes/:nodeId/connections/:connId/disconnect` · `GET /api/nodes/:nodeId/alerts` · `POST /api/nodes/:nodeId/alerts/:alertId/{ack,resolve}` · `POST /api/nodes/:nodeId/alert-config` · `GET /api/nodes/:nodeId/backups` · `POST /api/nodes/:nodeId/backups/{create,verify,restore}` · `POST /api/nodes/:nodeId/{fleet,privacy,rename}` · `DELETE /api/nodes/:nodeId{/telemetry}`
- **MongoDB Records:** `GET /api/db-overview` · `GET /api/logs/db` · `GET /api/errors` · `DELETE /api/errors` · `GET /api/nodes/:nodeId/configs`

### Drop-In Redis Data Gateway (`Bearer jrt_...` or WS Ticket)
- **HTTP Single Command:** `POST /db/:db` · `POST /v1/:nodeId/db/:db` (headers: `X-RedRelay-Consistency: fast|strong`, `X-Idempotency-Key`, `X-Timeout-Ms`)
- **HTTP Pipeline / Batch:** `POST /db/:db/pipeline` · `POST /v1/:nodeId/db/:db/pipeline` (optional `X-Redis-Atomic: true` for `MULTI/EXEC`)
- **WebSocket Ticket & Multiplexed Tunnel:** `POST /api/v1/ws-ticket` · `WSS /db/:db` · `WSS /v1/:nodeId/db/:db`

---

## 🛡 Security Hardening

- **Zero Client-Side Credential Storage:** Session tokens live strictly in `HttpOnly`, `SameSite=Lax`, `Secure` cookies; passwords and API secrets are never written to `localStorage` or exposed in URLs. Sensitive tokens are shown only via the authorized one-time reveal modal.
- **Open-Redirect & XSS Defenses:** Login/signup redirect targets are sanitized via `sanitizeNextPath()`; all dynamic UI rendering escapes user/node data (`esc()`), and zero third-party CDNs are loaded under the strict `'self'` CSP.
- **Strict Command & Scope Isolation:** Rejects nested arrays/objects in Redis commands (`areAllArgsPrimitives`); enforces delimiter-safe `keyPrefix` boundaries (`app1` cannot match `app10:x`); blocks unbounded negative ranges (`LRANGE k 0 -1`), `MGET`/`DEL` `> 100` keys, and `SCAN COUNT > 500`.
- **Non-Blocking Auth & Anti-Oracle Policy:** All password hashing/verification runs asynchronously via `crypto.scrypt` with constant-time dummy verification on unknown usernames. Custom secrets require high entropy (`>= 24` chars for master passwords, `>= 20` chars for tokens), strict rate limits, neutral error messages, and `••••xxxx` last-4-only hints.
- **SSRF-Safe Signed Webhooks:** Alert webhooks validate `https://`, resolve DNS to block loopback/private/CGNAT/metadata IPs (`127.0.0.1`, `169.254.169.254`, `10.0.0.0/8`, `192.168.0.0/16`, IPv6 `fc00::/7`), disable redirects (`redirect: "error"`), and sign payloads with `X-RedRelay-Signature: sha256=...`.
- **HTTP Security Headers & Body Limits:** Sets `Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `256kb` default JSON body limit (`5mb` only on `/db-import`).
- **Crash & Flood Resilience:** Global `uncaughtException`/`unhandledRejection` handlers persist errors to MongoDB; WebSocket `upgrade` and `connection` handlers attach error/close listeners synchronously before any async DB call; per-node relay queues enforce `256` max pending with `32` slots reserved for fast-lane reads/writes.

---

## 🚀 Local Development & Render Deployment

### Local Setup

```bash
cd central-hub
npm ci
cp .env.example .env
# Edit .env with your MONGODB_URI and generated 64-hex secrets
npm run dev
```

Open `http://localhost:3000/login` (or `/signup` for a new account).

Generate fresh cryptographic secrets anytime with Node.js:

```bash
node -p "require('crypto').randomBytes(32).toString('hex')"
```

### Deploy on Render

1. Connect your GitHub repository to Render using [`render.yaml`](./render.yaml) (Root Directory: `central-hub`, Build Command: `npm ci`, Start Command: `npm start`, Health Check Path: `/health/live`).
2. Set `MONGODB_URI`, `PUBLIC_BASE_URL`, `ALLOWED_ORIGINS`, `HUB_ENCRYPTION_KEY`, `HUB_TOKEN_PEPPER`, and `METRICS_TOKEN` in Render's **Environment** tab.
3. Verify deployment:
   ```bash
   curl [https://redrelay.onrender.com/health/ready](https://redrelay.onrender.com/health/ready)
   ```

### Zero-Downtime Secret Rotation
- **Encryption Key:** Move old key into `HUB_ENCRYPTION_PREV_KEYS="v1:<old_key>"`, set `HUB_ENCRYPTION_KEY_ID="v2"`, and put the new key in `HUB_ENCRYPTION_KEY`.
- **Token Pepper:** Append old pepper to `HUB_TOKEN_PREV_PEPPERS="<old_pepper>"` and set the new pepper in `HUB_TOKEN_PEPPER`. Existing tokens remain valid seamlessly.

---

## 🧪 Automated Test Suite (19 Tests)

Run all unit tests (zero external DB or network required):

```bash
npm ci && npm test
```

Covers:
- `tests/v5-ui-auth-routes.test.js` — `sanitizeNextPath` open-redirect blocking, dedicated `/login` & `/signup` assets, CSRF/no-`localStorage`-secret invariants, zero native browser dialogs, and preserved console DOM IDs
- `tests/v30-audit-hardening.test.js` — Nested-array bypasses, delimiter prefix bounds, `-1` range guard, async `scrypt`, entropy & pepper decoupling, SSRF webhook blocking, hot-cache write generations, and `504` idempotency tombstones
- `tests/v27-mongodb-uri.test.js` — All 10 Mongoose schemas & unified `REDRELAY_URI` builder/masker
- `tests/v23-hub.test.js` — LRU hot-cache eviction, token-bucket bursts, fail-fast circuit breaker & Prometheus output
- `tests/security.test.js` — Multi-key prefix checks, live WS token revocation & versioned AES-GCM rotation
- `tests/metrics-alerts.test.js` — Real RTT percentiles, owner-isolated connection registry & alert thresholds

---

## 📄 License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.