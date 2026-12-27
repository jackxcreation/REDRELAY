<div align="center">

# RedRelay Central Hub

### Multi-tenant reverse WebSocket relay, DB Registry, Pub/Sub broker and control plane for self-hosted Redis nodes

**Package version: `3.0.0`** (source of truth: [`package.json`](package.json))  
Node.js >= 20 - Express - `ws` - MongoDB / Mongoose 9 - Render (Singapore, single instance)

[Live hub](https://redrelay.onrender.com) - [Console](https://redrelay.onrender.com/console) - [Deploy](#deploy-on-render) - [Environment variables](#environment-variables) - [Android app](#android-app) - [License](#license)

</div>

---

## Read this first: status and honesty notes

- **Version:** the npm/package version of this hub is **`3.0.0`**, exactly as declared in `package.json`. Earlier revisions of this README called the hub "v8.3"; that was an internal platform-generation label also visible in test file names (`v80`...`v112`), **not** the package version. This README now uses `3.0.0` and does not invent a release number.
- **Open source under Apache-2.0.** RedRelay is licensed under the Apache License, Version 2.0 (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). Copyright and `NOTICE` attribution must be preserved, and under Section 6 no trademark rights to the "RedRelay" name or logos are granted.
- **GitHub Actions is NOT a supported Redis host.** Do not run a long-lived Redis node on GitHub Actions runners: it violates the spirit of GitHub's Actions terms for this use and accounts have been banned for it. Older copy promoted GitHub runners as a 24x7 free host; that claim is removed. Legacy GitHub-orchestration code still exists in this codebase (`src/github-orchestrator.js`, console GitHub panel) for migration/CI/backup-export style workflows, but it is **not** a supported way to host a live node, and this README does not document it as one. Supported node hosts are: Android (Termux or the Android app), a PC/server you control, and Render via Render Connect.
- **Single instance by design.** The hub keeps live agent/client sockets, Pub/Sub subscriptions and routing state in memory, coordinated by a MongoDB hub lease. `render.yaml` pins `numInstances: 1` and `WEB_CONCURRENCY=1`. Do not scale it horizontally as-is.
- **Latency is physics.** A client -> hub (Singapore) -> home/phone node path is two WAN legs; strong-consistency commands cannot reliably be under ~100 ms from India. Co-locating the node (e.g. a Render node in Singapore) or using the hub's fast-read cache where appropriate is the honest way to cut latency.

---

## Overview

`redrelay-central-hub` is the central control plane for **RedRelay**. Redis itself runs on nodes you own - an Android phone (Termux or the native app), a Windows/macOS/Linux PC, or a Render service. Each node dials **out** to the hub over a persistent WebSocket uplink, so no inbound port, port-forwarding or public IP is needed on the node. Applications then talk to the hub over HTTPS/WSS with a scoped `jrt_` token, and the hub routes commands to the right node and logical DB (0-31).

```text
Your app (SDK / HTTP / WSS, jrt_ token)
        |
        v
Central Hub  (this service: auth, tokens, DB Registry, Pub/Sub,
              snapshots/bridge/failover, console, admin vault)
        |  outbound WebSocket uplink from each node (no inbound ports)
        +--> Android phone node   (Termux agent or native app)
        +--> PC / server node     (redrelay agent)
        +--> Render cloud node    (provisioned by Render Connect, beta)

Hub state (users, nodes, DB registry, tokens, snapshots metadata,
audit, settings) is stored in MongoDB Atlas.
```

Related packages (separate folders/repos, documented in their own READMEs): the `redrelay` node agent/CLI, `redrelay-sdk` (Node), and `redrelay-py` (Python).

---

## Features actually in this codebase

### Smart Hybrid Direct Peer Routing & JWKS

- Ed25519 (EdDSA) keypair loading (`src/direct-peer.js`) with `kid` support. If signing keys are omitted or invalid, Direct Mode disables cleanly while Hub Relay remains 100% active.
- Public JWKS endpoints: `GET /.well-known/jwks.json` and `GET /api/public/direct-peer/jwks`.
- Mints short-lived (30s) one-time JWT peer grants (`jti`, `peerSessionId`, `ownerId`, `tokenId`, `logicalNodeId`, `activeNodeId`, `allowedDbs`, `role`, `keyPrefix`, `rateLimitPerMin`, `fencingEpoch`, `endpointId`) and enforces strict SSRF protection on `directAcceptUrl` (`wss://`, port `443`, `/redrelay-peer`, public DNS only).
- DNS TXT domain-ownership checks are gated behind `DIRECT_PEER_REQUIRE_DNS_TXT` (`false` by default for `*.onrender.com` / Vercel / Railway staging; set `true` for production custom domains).
- Automatically disables and invalidates Hub hot-cache for any logical DB with an active Direct peer, guards slow clients via `ws.bufferedAmount` backpressure checks, and records periodic `direct_peer_stats` telemetry.

### BYO-MongoDB & Turso Cloud Backup + Direct-Aware Failover

- Users can choose `"none"`, `"mongodb"`, or `"turso"` via `GET/POST /api/storage/backup-config` (Web Console & Android Settings).
- `byoMongoUri` and `tursoAuthToken` are encrypted at rest with AES-256-GCM + AAD (`HUB_ENCRYPTION_KEY`) and **never** returned in API responses or logs (only `{ ok, backupEnabled, backupProvider, maskedHost }`).
- `tursoUrl` (`https://*.turso.io` or `libsql://*.turso.io`, normalized to `https://`) and `byoMongoUri` are validated with strict SSRF checks.
- Over the authenticated Hub-to-Edge WSS channel, `backup_config_sync` pushes decrypted config **only** to that owner's authenticated Edge Nodes.
- **Direct-Aware Failover (`src/failover.js`):** When a Primary fails and a Standby is promoted, the Hub revokes old Primary Direct Peer sessions (`direct_peer_revoke`), triggers `backup_restore` when BYO backup is enabled, and issues fresh Ed25519 grants (`direct_peer_connect`) bound to the new `fencingEpoch`.

### Owner-Scoped Device Fingerprinting & Auto-Reclaim

- `NodeSchema` stores `deviceFingerprint` (64-char hex SHA-256) with a partial compound index `{ ownerId: 1, deviceFingerprint: 1 }`.
- Pairing (`/api/pair/init`, `/api/pair/approve`, `/api/pair/poll/:pairingId`) and `agent_hello` support auto-reclaim matching **strictly both** `{ ownerId, deviceFingerprint }` (never `deviceFingerprint` alone, preventing cross-account hijacking on resold devices). Reinstalls reuse the existing `nodeId`, rotate `nodeSecretHash`, and return `{ reclaimed: true }`.

### Gateway and routing

- Reverse WebSocket agent uplink (`WSS /_agent/uplink`) plus HTTP and WebSocket data gateways: `POST /db/:db`, `POST /db/:db/pipeline`, `POST /db/:db/batch`, the same under `/v1/:nodeId/db/:db`, and WSS equivalents after `POST /api/v1/ws-ticket`.
- Scoped `jrt_` API tokens: DB allowlist (0-31), delimiter-safe key-prefix lock, read-only/read-write role, per-token rate limit (req/min), optional IP/CIDR allowlist, pause/rotate/revoke, bulk revoke, and a single `REDRELAY_URI` connection string per token. Token hashes are HMAC-peppered (`HUB_TOKEN_PEPPER`).
- Priority queuing, fail-fast behaviour when a node is offline, idempotency support for retried writes, and an optional write-invalidated hot-cache for fast reads (`src/utils/hot-cache.js`).
- DDoS/abuse shield with strike/ban handling on HTTP and WebSocket upgrades (`src/ddos-shield.js`), strict CSP (`script-src 'self'`), zero third-party JS/CSS CDNs in the console.

### DB Registry, live switch and scheduled switch

- A database is its own MongoDB-backed entity (`DbRegistry`), independent of any node. It has a name and a logical index (Redis DB number 0-31) and is *assigned* to a node; several DBs may share a logical index on different nodes, never two on the same node.
- **URL stability:** existing token URIs keep working after a switch. Gateway routing resolves the registry row at request time, so the same URI, token and DB number land on the new node. Deleting a node unassigns its DBs - the DB rows and tokens survive and can be reassigned.
- **Live switch (transfer):** preflight first runs real `PING`/`SET`/`GET`/overwrite/`DEL` probes on the target, and the transfer re-runs preflight server-side; any failure moves nothing. Keys are copied with paged export/import (first pass unfenced, then a brief write-fence for the final reconciling pass and flip). During the fence, gateway commands for that DB return `503 DB_SWITCH_IN_PROGRESS` and must be retried - they are never silently dropped or applied to the old node after the flip. The target slot is flushed before import; source keys are left in place as a rollback copy.
- **Scheduled switch:** one-time scheduled transfers (`DbSwitchSchedule`, `/api/dbs/schedules`) executed by the hub scheduler with the same preflight rules.
- Endpoints: `GET/POST /api/dbs`, `POST /api/dbs/assign`, `POST /api/dbs/transfer`, `POST /api/dbs/transfer/preflight`, `GET/POST/DELETE /api/dbs/schedules`.

### Render Connect (beta) - no spare phone needed

- In the console Render tab, a user pastes their own Render API key; the hub validates it against the Render API, lets them pick a workspace, then creates and configures a dedicated RedRelay node service on Render (Singapore by default; other Render regions and free/starter plans are selectable), installs the pinned `redrelay` agent version, and auto-pairs it as a cloud node using a scoped single-use cloud key.
- The user's Render API key is stored AES-256-GCM encrypted, is only ever sent to `api.render.com` as a Bearer header, is never returned to the frontend, and is never injected into the created service's environment. Disconnecting deletes the service (best effort), revokes the node and erases the stored key.
- Status: **beta**. The provisioning flow is implemented and covered by hub tests, but you should verify the first live service creation in your own Render account and watch its first deploy/logs. A free Render service can sleep/cold-start; that is a Render plan property, not something the hub can hide.
- Endpoints: `GET /api/render/connect/status`, `POST /api/render/connect/{validate,provision,disconnect,wake}`, plus Render node actions (redeploy, keepalive, memory-tune, deploy hook, failover-attach) under `/api/render/nodes/:nodeId/*`.

### Real-time Pub/Sub

- Multi-tenant broker (`src/pubsub-broker.js`): `PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, `PUBSUB CHANNELS/NUMSUB/NUMPAT` over WSS, with HTTP-to-WSS cross-publish (an HTTP `PUBLISH` fans out to matching WSS subscribers).
- Tenant isolation by `(ownerId, nodeId)`, key-prefix rules applied to channels and glob patterns, read-only tokens cannot publish, and subscriptions are migrated in place during a live switch/failover so subscribers are not dropped.

### Snapshots, bridge and failover

- Encrypted per-DB snapshots (manifest + chunks) mirrored to MongoDB, with capture/verify/restore from the console and pre-emptive capture on low battery/overheat signals from phone nodes.
- Durable OpLog bridge (`src/bridge-buffer.js`): writes during a changeover are buffered in MongoDB and replayed to the new primary, with a dead-letter queue for ops that cannot be applied.
- Failover (`src/failover.js`): health-based switch to a standby with split-brain fencing (Redis ACL write-fence + client kill + monotonic fencing epochs) and safe failback. The app's `REDRELAY_URI` does not change.
- **BYO MongoDB:** a user can attach their own MongoDB Atlas URI (SSRF-validated, ping-tested, AES-256-GCM encrypted) so their snapshots/bridge data live in their own database instead of the shared hub Atlas. The founder can require BYO storage for snapshots (`REQUIRE_BYO_MONGO_FOR_SNAPSHOTS`). An Atlas storage guard (`src/platform-guard.js`) prunes expired/orphaned data at configurable thresholds and can send a daily founder digest.

### Web console

Zero-CDN console at `/console` (`public/index.html` + `public/redrelay-*.js`). Main tabs:

| Tab | What it covers |
| --- | --- |
| Overview | Command center: node health, memory, throughput/latency, quick ping/KV/URI, doctor checks |
| Data & Web CLI | Key browser (scan/search/edit/TTL/bulk ops, bookmarks, diff, export) and a web Redis CLI with pipeline/batch and snippets |
| URIs, DBs & Apps | DB Registry (create/assign/live-switch/schedule), `jrt_` tokens and URIs, connected SDK/WS apps |
| Reliability & Logs | Alerts and thresholds/webhooks, activity/error/DB logs, analytics, perf (RTT, slowlog, hot-cache), backups/snapshots |
| Devices & Telemetry | Node fleet: link/pair nodes, telemetry, fleet bulk actions, Render tab (incl. Render Connect), mobile-app devices |
| Settings & Security | Node Redis settings (maxmemory/eviction), profile and quotas/export, BYO MongoDB, integrations (Telegram/email/webhook), sessions, support tickets, guide/recipes |

Public pages: landing (`/`), `/login`, `/signup`, `/privacy`, `/terms`, `/status`, `/support`, plus SEO/info pages. Auth includes email/username signup and login, GitHub OAuth login (optional, needs `GITHUB_CLIENT_ID/SECRET`), 6-digit OTP forgot-password via email/Telegram bridges, session list/revoke, legal-consent recording, and permanent account self-delete.

### Quotas, announcements, audit

- **Quotas:** global defaults of 20 nodes and 60 API tokens per user, adjustable platform-wide and per user from the admin vault (per-user overrides; lowering the rate ceiling clamps existing token rates). Per-token rate limits and snapshot size caps (`MAX_HUB_SNAPSHOT_BYTES_PER_USER`, `MAX_BYO_SNAPSHOT_BYTES`) also apply. Users see their usage under Profile -> Quotas & Export.
- **Announcements:** founder-managed global console banner with level, message, optional link, dismissible flag and optional start/expiry schedule (`GET /api/public/announcement`). Maintenance mode, signups toggle and feature flags live in the same platform settings.
- **Audit:** security/operations audit log (`AuditLog`) written across auth, tokens, nodes, DB switches, vault actions and more; searchable/filterable in the vault with server-side CSV export (`GET /api/_sys/v/audit`, `GET /api/_sys/v/audit/export.csv`). Error logs are persisted separately with resolve/purge tooling.
- Alerts (threshold rules, acknowledge/mute/simulate, signed webhooks), support tickets with founder replies, and optional sponsor/tip handling are built in.

### Stealth admin vault (founder only)

- There is no public admin URL: `/admin*` and similar paths return a plain `404 Not Found` and log an `ADMIN_PROBE`. Vault UI assets live in `src/admin-assets/`, outside `public/`, and are only served after unlock.
- Trigger: **7 rapid clicks on the sidebar REDRELAY logo** (also `Ctrl+Shift+Alt+A`, or `::rr-vault` in `Ctrl+K`), and only for accounts on the founder allowlist (see `FOUNDER_USERNAME` below - there is **no hardcoded default**).
- Unlock is multi-factor: account password + master vault passphrase (`ADMIN_VAULT_SECRET` or DB-configured) + optional/mandatory 6-digit Telegram/email 2FA OTP (`ADMIN_REQUIRE_2FA`), with brute-force lockout and intrusion alerts. The vault session is an `HttpOnly`, `SameSite=Strict` cookie bound to user + main session + user-agent hash, with sliding/absolute expiry, Lock Vault and Panic Lock All.
- Vault modules cover: platform overview, users (suspend, sessions, quotas, diagnostic report), nodes and remote node actions/CLI/keys, tokens, snapshots backup/restore center, bridge board, connections/WS clients, security (IP bans, clear rate limits, DDoS shield), feature flags, announcements and platform settings, audit search/export, support tickets, sponsor tips, mobile-app policy/broadcasts, guard/digest controls, and GitHub reconcile for the legacy integration.
- **View-only impersonation:** the founder can open the console exactly as a normal user sees it for 15 minutes. It is read-only server-side (state-changing requests are blocked, sensitive exports/session pages disabled, vault data routes stay stealth-404 while impersonating, and a banner with Stop Impersonation is shown). Founder-allowlisted, admin-role and suspended users cannot be impersonated. Start/stop are audited.

### Integrations

- Telegram bridge + interactive bot (alerts, OTP, digest, account linking) and email bridge (OTP, alerts) - both optional and configured by env vars below.
- Mobile-app control plane (`src/mobile-app-orchestrator.js`): Android app device registry, live policy (force-update, global lock, maintenance, feature toggles), broadcast alerts and per-device actions over an app WebSocket channel.

---

## Architecture

```text
central-hub/
|-- public/                  Console SPA, landing/auth/legal/status/support pages,
|                            redrelay-*.js/.css modules (zero external CDNs)
|-- src/
|   |-- server.js            Express app: auth, pairing, gateway, routing, pages
|   |-- relay.js             Agent/client WSS router, hot-cache, Pub/Sub wiring, SSE
|   |-- db-registry-orchestrator.js  DB Registry, live switch, scheduled switch
|   |-- render-connect.js    Render API client for Render Connect provisioning
|   |-- render-orchestrator.js       Render tab + Render Connect routes
|   |-- pubsub-broker.js     Multi-tenant Pub/Sub broker
|   |-- failover.js          Snapshot mirror, ACL fencing, failover/failback
|   |-- bridge-buffer.js     Durable OpLog changeover bridge + DLQ
|   |-- user-storage.js      Per-user BYO MongoDB pool (SSRF-safe)
|   |-- platform-guard.js    Atlas storage guard + daily founder digest
|   |-- admin-vault-orchestrator.js  Stealth vault API, quotas, flags, audit,
|   |                                announcements, impersonation, backup center
|   |-- admin-assets/        Vault UI (vault-ui.js/css) - never in public/
|   |-- admin-command-policy.js      Allowlist policy for vault remote commands
|   |-- mobile-app-orchestrator.js   Android app devices, policy, broadcasts
|   |-- fleet-orchestrator.js / overview-orchestrator.js / perf-orchestrator.js
|   |-- browser-orchestrator.js / cli-orchestrator.js / db-apps-orchestrator.js
|   |-- tokens-orchestrator.js / profile-orchestrator.js / logs-orchestrator.js
|   |-- reliability-orchestrator.js / support-orchestrator.js
|   |-- telegram-bot-orchestrator.js  Interactive Telegram bot
|   |-- github-orchestrator.js        LEGACY GitHub integration (see status notes)
|   |-- alerts.js            Threshold alerts + signed webhooks
|   |-- ddos-shield.js       Abuse shield / IP bans
|   |-- hub-lease.js         Single-primary hub lease (MongoDB CAS)
|   |-- node-status-resolver.js      Effective node status resolution
|   |-- models.js            Mongoose schemas (29 models) + TTL indexes
|   |-- db-logger.js         Audit/error logging, URI helpers
|   `-- utils/               crypto, hot-cache, idempotency,
|                            telegram-bridge, email-bridge
|-- tests/                   Node test-runner suites (see Tests)
|-- render.yaml              Render Blueprint (Singapore, 1 instance)
|-- package.json             redrelay-central-hub 3.0.0, Node >= 20
|-- LICENSE                  Apache License 2.0
`-- NOTICE                   Original project attribution & trademark notice
```

MongoDB collections (Mongoose models): `users`, `sessions`, `nodes`, `dbregistries`, `dbswitchschedules`, `apitokens`, `databaserecords`, `nodesnapshots` (+ chunks/manifests), `bridgestates`/`bridgeoplogs`/`bridgedeadletters`/`bridgeappliedops`, `auditlogs`, `errorlogs`, `alerts`, `pairingsessions`, `cloudcredentials`, `platformsettings`, `systemconfigs`, `adminvaultsessions`, `hubinstanceleases`, `idempotencyrecords`, `distributedlocks`, `mobileappdevices`, `supporttickets`, `sponsortips`, and `githubworkflowruns` (legacy).

---

## Android app

- Package: **`com.redrelay.android`**, app version **4.0.0** (Kotlin/Jetpack Compose). This is a separate Android project; it is not built from this folder.
- Two roles in one app: **Edge Node** (runs an embedded Redis-compatible engine on the phone and uplinks to this hub, including Pub/Sub and blocking pops `BLPOP`/`BRPOP`) and **Controller** (remote control/monitoring of your nodes through the hub's mobile-app channel).
- Status: **testing**. Treat it as a test build, not a store-stable release; expect rough edges and verify PING/SET/GET and reconnect behaviour on your own device after every rebuild.
- Honest platform limit: on **Android 15+**, a `dataSync` foreground service has a runtime quota; when the quota is exhausted Android stops the service and the local node disconnects (observed on a real device: local node stopped, uplink reconnecting, quota banner shown, despite all permissions granted). Battery optimization/OEM background killers can also stop the node. A phone node is great for development and light use; for anything that must stay up, prefer a PC/server node or a Render cloud node, and use snapshots/failover so a phone disappearing does not lose data.
- Hub-side app policy (latest/min version, force update, global lock, maintenance) is controlled from the admin vault; defaults can be set with `ANDROID_APK_URL`, `ANDROID_LATEST_VERSION`, `ANDROID_MIN_VERSION`.

---

## Environment variables

Set these in the Render dashboard (Environment tab) for production, or in a local `.env` file for development (this folder does not ship an `.env.example`; create `.env` yourself and never commit it). Never put real secret values in this README, in git, or in chat.

### Required in production

| Variable | Notes |
| --- | --- |
| `MONGODB_URI` | MongoDB Atlas connection string. In `render.yaml` it is `sync: false`, so you must enter it in the Render dashboard. |
| `PUBLIC_BASE_URL` | Canonical hub URL, e.g. `https://redrelay.onrender.com`. `render.yaml` sets this; change it if you use a custom domain. |
| `ALLOWED_ORIGINS` | Comma-separated allowed browser/WS origins. `render.yaml` sets it to the hub URL; add your console/custom-domain origins. |
| `HUB_ENCRYPTION_KEY` | AES-256-GCM key for secrets at rest (>= 32 chars; 64-char hex recommended). `render.yaml` generates it. Rotating it without `HUB_ENCRYPTION_PREV_KEYS` makes previously encrypted values unreadable. |
| `HUB_TOKEN_PEPPER` | HMAC pepper for token/cloud-key hashing. `render.yaml` generates it. |
| `METRICS_TOKEN` | Bearer secret for `GET /metrics`. `render.yaml` generates it. |
| `FOUNDER_USERNAME` | **Must be set on deploy.** Your founder account username (comma-separated for several). There is **no hardcoded default**: if neither this nor `SUPER_ADMIN_USERNAMES` (or the email equivalents) is set, the founder allowlist is empty, the hub logs a warning, and **nobody can open the admin vault**. `render.yaml` does not set it - add it manually in the Render dashboard before first use. |
| `ADMIN_VAULT_SECRET` | Master vault passphrase (16+ chars). Strongly recommended; if unset it must be configured through the vault setup flow. |

### Set by `render.yaml` (review before deploy)

`NODE_ENV=production`, `WEB_CONCURRENCY=1`, `TRUSTED_PROXY_HOPS=1`, `COOKIE_SECURE=true`, `HUB_ENCRYPTION_KEY_ID=v1`, `REDRELAY_AGENT_NPM_VERSION=3.2.8` (agent version Render Connect installs), `PUBLIC_BASE_URL`, `ALLOWED_ORIGINS`, and generated values for `HUB_ENCRYPTION_KEY`, `HUB_TOKEN_PEPPER`, `HUB_WEBHOOK_SIGNING_KEY`, `METRICS_TOKEN`. Region is `singapore`, plan `starter`, `numInstances: 1`, health check `/health/ready`, build `npm ci`, start `npm start`.

### Optional

| Variable(s) | Purpose |
| --- | --- |
| `PORT` | Listen port (default 3000; Render injects its own). |
| `SUPER_ADMIN_USERNAMES` / `SUPER_ADMIN_EMAILS` | Founder allowlist alternatives/additions to `FOUNDER_USERNAME`. |
| `ADMIN_USERNAMES` / `ADMIN_EMAILS`, `SUPPORT_ADMIN_USERNAMES` / `SUPPORT_ADMIN_EMAILS` | Support/sponsor admin allowlists (fall back to `FOUNDER_USERNAME`; empty means only `role=admin` applies). |
| `ADMIN_REQUIRE_2FA` | `true` requires a 6-digit Telegram/email OTP on every vault unlock. |
| `HUB_ENCRYPTION_PREV_KEYS`, `HUB_TOKEN_PREV_PEPPERS`, `ALLOW_LEGACY_SHA256_TOKENS` | Key/pepper rotation and legacy token-hash migration. Keep legacy hashes off unless migrating. |
| `REQUIRE_BYO_MONGO_FOR_SNAPSHOTS` | `true` forces users to link BYO MongoDB for snapshots. |
| `DIRECT_PEER_KEY_ID` | Key ID (`kid`) for Ed25519 Direct Peer JWT signing (default `rr-ed25519-1`). |
| `DIRECT_PEER_PRIVATE_KEY` / `DIRECT_PEER_PUBLIC_KEY` | Ed25519 PKCS#8 private & SPKI public PEM keys for Direct Mode grants. Leave blank to cleanly disable Direct Mode. |
| `DIRECT_PEER_ISSUER` / `DIRECT_PEER_AUDIENCE` | JWT `iss`/`aud` claims (defaults `redrelay-hub` / `redrelay-peer`). |
| `DIRECT_PEER_REQUIRE_DNS_TXT` | `false` (default) for `*.onrender.com`/Vercel/Railway staging; `true` enforces DNS TXT domain verification for production custom domains. |
| `ATLAS_QUOTA_MB` / `ATLAS_WARN_PCT` / `ATLAS_CRIT_PCT` | Atlas storage-guard thresholds (defaults 512 / 75 / 85). |
| `ADMIN_DIGEST_ENABLED` / `ADMIN_DIGEST_HOUR_IST` | Daily founder digest on/off and IST hour (default on, 9). |
| `TELEGRAM_SERVER_URL`, `REDRELAY_TG_BRIDGE_SECRET` (or `TELEGRAM_BRIDGE_SECRET`), `REDRELAY_OFFICIAL_TG_BOT` | Telegram bridge/bot for OTP, alerts, digest. |
| `EMAIL_BRIDGE_ENABLED`, `EMAIL_SERVER_URL`, `REDRELAY_EMAIL_BRIDGE_SECRET` (or `EMAIL_BRIDGE_SECRET`), `EMAIL_ADMIN_TO`, `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` | Email bridge for OTP and founder alerts. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | GitHub OAuth (login and the legacy GitHub integration). Not needed for supported node hosting. |
| `ANDROID_APK_URL` / `ANDROID_LATEST_VERSION` / `ANDROID_MIN_VERSION` | Android app release policy defaults. |
| `MAX_HUB_SNAPSHOT_BYTES_PER_USER`, `MAX_BYO_SNAPSHOT_BYTES`, `MAX_BRIDGE_BYTES`, `MAX_BRIDGE_KEYS`, `MAX_BRIDGE_OPS` | Snapshot/bridge size caps. |
| `MAX_PUBSUB_MSG_BYTES`, `MAX_PUBSUB_SUBS_PER_SOCKET`, `MAX_PUBSUB_PATTERNS_PER_SOCKET` | Pub/Sub limits. |
| `MAX_APP_WS_PER_USER`, `MAX_APP_WS_PER_IP`, `MAX_APP_WS_GLOBAL` | Mobile-app WebSocket connection caps. |
| `ALLOWED_HOSTS`, `TRUST_CLOUDFLARE`, `DDOS_UNDER_ATTACK`, `DDOS_ENFORCE_LOOPBACK` | Host allowlist / proxy trust / shield tuning. |
| `SPONSOR_*` | Optional sponsor/support page configuration (UPI/Buy Me a Coffee/Ko-fi/PayPal/GitHub links). |
| `REDRELAY_RENDER_NODE_REPO` / `REDRELAY_RENDER_NODE_BRANCH` | Repo/branch Render Connect provisions from (defaults to the official repo, `main`). |

Generate a strong secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## Deploy on Render

1. Create the service from [`render.yaml`](render.yaml) (Blueprint), or manually with: Root Directory `central-hub`, Runtime Node, Region **Singapore**, Build Command `npm ci`, Start Command `npm start`, Health Check Path `/health/ready`, Instances **1**.
2. In the Render dashboard Environment tab, set at minimum: `MONGODB_URI` and **`FOUNDER_USERNAME`** (your founder username - without it the admin vault is unreachable), plus `ADMIN_VAULT_SECRET`. Confirm `PUBLIC_BASE_URL` and `ALLOWED_ORIGINS` match your real hub URL/custom domain.
3. Deploy, then verify:

   ```bash
   curl https://redrelay.onrender.com/health/ready
   ```

4. Sign up with the founder username, link a node (Termux/PC agent, Android app, or Render Connect), create a DB/token in the console, and test `PING`/`SET`/`GET` through the gateway before pointing real traffic at it.
5. Keep exactly one instance. If you move regions or domains, update `PUBLIC_BASE_URL`/`ALLOWED_ORIGINS` and re-test node uplinks, cookies and WebSocket tickets.

Notes: the hub is designed to run within a small memory budget (the production deployment targets a 512 MB-class instance); avoid raising in-memory caps without watching RSS. A free-tier service that sleeps will cold-start (tens of seconds) and drop live sockets until nodes reconnect - use an always-on plan for anything real.

## Local development

```bash
cd central-hub
npm ci
# create .env with at least MONGODB_URI, HUB_ENCRYPTION_KEY,
# HUB_TOKEN_PEPPER, METRICS_TOKEN, FOUNDER_USERNAME,
# PUBLIC_BASE_URL=http://localhost:3000, ALLOWED_ORIGINS=http://localhost:3000
npm run dev    # node --watch src/server.js
# or: npm start
```

Use a throwaway MongoDB database for local work. Do not point a local hub at the production database, and never commit `.env` or any local env/secret file.

---

## API summary

This is a map, not a full reference; request/response shapes live in the orchestrator modules named above.

- **Pages/health:** `GET /`, `/console`, `/login`, `/signup`, `/privacy`, `/terms`, `/status`, `/support`, `GET /health/live`, `GET /health/ready`, `GET /api/public/announcement`, `GET /api/public/status`, `GET /metrics` (Bearer `METRICS_TOKEN`).
- **Auth:** `POST /api/auth/{signup,login,logout,change-password,forgot-password,reset-password,delete-account}`, `GET /api/auth/me`, `GET /api/auth/sessions`, `POST /api/auth/sessions/revoke`, GitHub OAuth start/callback.
- **Data gateway:** `POST /db/:db[/pipeline|/batch]`, `POST /v1/:nodeId/db/:db[/pipeline|/batch]`, `POST /api/v1/ws-ticket`, WSS `/db/:db` and `/v1/:nodeId/db/:db` (incl. Pub/Sub), agent uplink WSS `/_agent/uplink`.
- **DB Registry:** `GET/POST /api/dbs`, `POST /api/dbs/{assign,transfer,transfer/preflight}`, `GET/POST/DELETE /api/dbs/schedules`.
- **Nodes/fleet:** `GET /api/nodes`, pairing (`/api/pair/*`), per-node settings/telemetry/perf/backups/failover/browser/CLI/apps/alerts under `/api/nodes/:nodeId/*`, fleet actions under `/api/fleet/*`.
- **Tokens:** per-node token CRUD/pause/rotate under `/api/nodes/:nodeId/tokens/*`.
- **Render:** `GET /api/render/overview`, `GET /api/render/connect/status`, `POST /api/render/connect/{validate,provision,disconnect,wake}`, `POST /api/render/nodes/:nodeId/*` actions.
- **Storage:** `GET/POST/DELETE /api/storage/byo-mongo`, `POST /api/storage/byo-mongo/test`.
- **Profile/support:** `GET /api/profile/overview`, `GET /api/profile/export`, integrations under `/api/profile/integrations/*`, tickets under `/api/support/tickets/*`.
- **Admin vault:** `/api/_sys/v/*` only with a verified founder vault session + nonce; otherwise stealth `404`. Includes users/quotas, nodes, tokens, snapshots, bridge board, flags, platform/announcements, audit + CSV export, impersonate/stop/status, mobile-app policy/broadcast, guard/digest, panic lock.

---

## Security notes

- Secrets at rest (BYO Mongo URIs, Render API keys, cloud credentials, integration secrets) are AES-256-GCM encrypted with `HUB_ENCRYPTION_KEY`; API tokens are stored only as peppered HMAC hashes. Plaintext secrets are never returned to the frontend after save.
- Sessions use `HttpOnly` cookies (`Secure` in production via `COOKIE_SECURE=true`); state-changing console routes require the `X-Requested-With: RedRelayUI` CSRF header; the vault cookie is `SameSite=Strict` with a CSRF nonce. Sensitive tokens are not kept in `localStorage`.
- Gateway authorization is scoped per token (DB, key prefix, role, rate, IP allowlist) and revocation disconnects live WebSocket clients.
- The founder allowlist fails closed: no `FOUNDER_USERNAME`/`SUPER_ADMIN_USERNAMES` configured means an empty allowlist and no vault access for anyone - set it deliberately, and keep `ADMIN_REQUIRE_2FA=true` for production.
- Report security issues privately to the author instead of opening a public issue with exploit details.

---

## Tests

Test suites live in `tests/` (66 `*.test.js` files covering, among other areas, security/vault, DB Registry live switch, Render Connect, Pub/Sub, failover/bridge, BYO Mongo, auth/legal, console and gateway parity):

```bash
npm test
# equivalent to: node --test tests/*.test.js
```

Some suites need a test MongoDB (`RUN_LIVE_MONGO_TESTS`) and are skipped without it. This README intentionally does not claim a passing-test count: run the suite on your machine and read the actual result before deploying.

---

## License

Copyright (c) 2026 **Chandan Tripathy** (RedRelay / `jackxcreation`).

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). Copyright and `NOTICE` attribution must be preserved in distributions and derivative works. Under Section 6, no trademark rights to the "RedRelay" name or logos are granted. The software is provided "AS IS", without warranty of any kind.

Support development: https://buymeacoffee.com/jackxcreation
