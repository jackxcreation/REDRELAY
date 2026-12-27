<div align="center">

# ⚡ `redrelay` — Autonomous Edge Redis Agent & CLI (`v3.3.0`)

### Turn Any Android Phone (Termux), PC/VPS, or Render Container Into a Private Redis 7/8 Cloud Node — With Zero Open Ports

[![npm version](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&logo=npm)](https://www.npmjs.com/package/redrelay)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/Hub%20Platform-v8.3%20Hardened-8b5cf6?style=for-the-badge)](https://redrelay.onrender.com)
[![Targets](https://img.shields.io/badge/Targets-Termux%20%7C%20Win%20%7C%20Mac%20%7C%20Linux%20%7C%20Render-f59e0b?style=for-the-badge)](#smart-cross-platform-auto-detection)
[![Zero Ports](https://img.shields.io/badge/Inbound%20Ports-0%20(Outbound%20TLS%20WSS)-10b981?style=for-the-badge)](https://redrelay.onrender.com)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](#license)

[**🌐 Live Cloud Console**](https://redrelay.onrender.com/console) · [**🔌 Node.js & Edge SDK (`redrelay-sdk`)**](https://www.npmjs.com/package/redrelay-sdk) · [**🐍 Python SDK (`redrelay-py`)**](https://github.com/jackxcreation/REDRELAY/tree/main/redrelay-py) · [**📦 GitHub Monorepo**](https://github.com/jackxcreation/REDRELAY)

</div>

---

## 🌟 What is `redrelay`?

`redrelay` is the **autonomous edge daemon and CLI** for the **RedRelay Edge Redis Cloud Platform (`v8.3`)**. It installs, configures, hardens, and supervises a local **Redis 7/8** server on hardware you already own and connects it outbound over **TLS 1.3 WebSockets (`port 443`)** to the RedRelay Central Hub — requiring **zero router port forwarding, zero static IPs, and zero inbound ports**.

It works seamlessly behind **Jio / Airtel / Vi 4G & 5G CGNAT**, home Wi-Fi routers, and strict corporate/college firewalls. Once linked, your apps can connect from **Node.js (`redrelay-sdk`)**, **Python (`redrelay-py`)**, **Cloudflare Workers / Vercel Edge (`RedRelayEdgeClient`)**, or **cURL** using a single `REDRELAY_URI` — with **Real-Time Pub/Sub**, **Personal BYO MongoDB snapshots**, and **zero-`.env`-change 1-Click Live Switch & Auto-Failover**.

```bash
npm install -g redrelay@latest
```

---

## ✨ What's New in `v3.3.0`

* **⚡ Smart Hybrid Direct Peer Transport (`DirectPeerManager`):** Accepts Hub-issued `direct_peer_connect` grants to open outbound `wss://` peer pipes straight to your hosted backend's `/redrelay-peer` listener (eliminating the Hub hop for hot traffic). Sends Ed25519 JWT strictly in `Authorization: Bearer <jwt>`, enforces strict IPv4/IPv6 SSRF protection with socket IP pinning & preserved TLS SNI, enforces per-node peer caps (default 8 / hard cap 16 PC, default 4 / hard cap 8 Termux), binds per-peer `allowedDbs` / `role` / `keyPrefix` / `rateLimitPerMin` / `fencingEpoch`, and streams aggregated `direct_peer_stats` every 8s.
* **🗄️ Zero-Impact BYO-MongoDB & Turso Cloud Backup (`BackupWorker`):** Receives encrypted-at-rest config via `backup_config_sync` (`backupProvider: "none" | "mongodb" | "turso"`). Tracks mutated/deleted keys asynchronously after Redis returns `OK`, coalesces rapid writes, flushes every 3s (or 100 dirty keys) via MongoDB `bulkWrite()` or Turso LibSQL HTTP `/v2/pipeline` (`INSERT ... ON CONFLICT DO UPDATE`), includes a circuit breaker (3 failures, 30s cooldown), and supports exact-type + TTL recovery via `restoreFromBackup()` (`DUMP` + `PTTL` → `RESTORE ... REPLACE`).
* **🔐 Stable Device Fingerprinting (`getDeviceFingerprint` / `computeFingerprint`):** Computes a deterministic 64-char lowercase hex `sha256("redrelay-fp-v1:" + platform + ":" + rawId)` from Windows `MachineGuid` (fallback PowerShell/WMIC), Linux `/etc/machine-id` (or `/var/lib/dbus/machine-id`), macOS `IOPlatformUUID`, or a persisted Termux UUID in `~/.redrelay-device-id`. Sent during pairing and `agent_hello` so reinstalling `redrelay` automatically reclaims your existing node with zero duplicates (raw hardware IDs are never logged or transmitted).
* **📡 Real-Time Redis Pub/Sub Support (Hub-Brokered):** Connected apps can now run `PUBLISH`, `SUBSCRIBE`, `UNSUBSCRIBE`, `PSUBSCRIBE`, `PUNSUBSCRIBE`, and `PUBSUB` over WSS & HTTP without adding blocking load to your phone/PC Redis process — and active subscriptions survive 1-Click Live Switch & Failover.
* **🗄️ Personal BYO MongoDB Snapshot Storage:** Link your own free MongoDB Atlas URI in Console **Settings** so your node's encrypted cloud failover snapshots and changeover bridge OpLogs store directly in your own database (up to **64 MB** per snapshot, **0 bytes** on shared Hub Atlas).
* **🌐 Multi-Language Client Ecosystem:** Pair your node once and query it from **Node.js** (`RedRelayIORedis` / `RedRelayClient`), **Python 3.9+** (`redrelay-py`, zero dependencies), **Cloudflare Workers / Vercel Edge** (`RedRelayEdgeClient`), or direct HTTP/cURL.
* **🛡️ Physical Redis 7/8 ACL Split-Brain Fencing & RRB3 Backups:** Hardened `rr_admin` + `rr_runtime` ACL isolation, `-@write` split-brain fencing, streaming constant-RAM `AES-256-GCM` (`RRB3`) backups with SHA-256 verification, and 1-click Offsite S3 / Cloudflare R2 Disaster Recovery.
* **☁️ Render Cloud Node (No Spare Phone Needed):** Deploy this package as a Render web service and it auto-detects the Render environment, auto-pairs with the Hub using a scoped `REDRELAY_CLOUD_KEY` (no browser pairing), binds `$PORT` with a `/_redrelay/ping` health/keep-alive endpoint, sizes Redis memory to the container, and self-heals Redis with a watchdog — see Option 3 below.
* **🗂️ 32 Logical Databases (`0`–`31`):** Each node serves logical DB indexes `0`–`31`, so multiple apps/projects can stay isolated on one node (DB index is validated per command/pipeline).
* **📱 Native Android App (In Testing):** A native Android app (Edge Node + Controller) is in testing; the supported Android path today is Termux (Option 1). The app is not a replacement for the Termux setup yet.

---

## 🚀 Step-by-Step Setup Guides

### 📱 Option 1: Android Phone (F-Droid Termux — Free 24×7 Node)

> **Important:** Install **Termux**, **Termux:API**, and **Termux:Boot** from **F-Droid only** (Google Play Store & GitHub builds have mismatched signing keys). Set Android Battery optimization to **Unrestricted** for Termux.

```bash
# 1. Update Termux and install Node.js LTS
pkg update -y && pkg upgrade -y && pkg install -y nodejs-lts

# 2. Install RedRelay globally (runs Termux Auto-Heal, configures Redis ACLs & opens Chrome pairing)
npm install -g redrelay@latest

# 3. Fallback setup (only if npm skipped postinstall)
redrelay setup

# 4. Verify daemon health & 10-probe network RTT
redrelay status && redrelay doctor --net
```

#### Example Termux Auto-Heal Output
```text
~ $ npm install -g redrelay@latest
[1/6] Verifying Official F-Droid Termux... OK: Verified F-Droid Termux (v0.118.3)
[2/6] Checking OpenSSL & Redis ABI...      OK: Auto-synced openssl + redis-server
[3/6] Hardening Redis 7/8 ACLs...          OK: Configured rr_admin + rr_runtime
[4/6] Writing ~/.termux/boot/01-redrelay.sh & acquiring 24x7 wake-lock
[5/6] Opening Chrome -> Tap Add & Connect
[6/6] APPROVED! Linked as nd_e629eb (@jack09)

~ $ redrelay status
Daemon     : RUNNING (PID 24885)
WSS Uplink : CONNECTED (TLS 1.3 · 14.9ms RTT)
Redis IPC  : READY (~/.redrelay/redis.sock)
```

### 💻 Option 2: Windows / macOS / Linux PC or VPS
```bash
npm install -g redrelay@latest
redrelay setup
redrelay status && redrelay doctor --net
```

### ☁️ Option 3: Render Cloud Node (No Spare Phone / PC Needed)

For users without a spare phone or always-on PC, run the node itself on Render:

1. In the Hub Console, go to **+ Link Device → Render Cloud** and generate a scoped **`REDRELAY_CLOUD_KEY`**.
2. Create a Render **Web Service** (Node) that installs this package, and set `REDRELAY_CLOUD_KEY` in its Environment Variables. Keep the key secret — never commit it to a repo.
3. Build step runs `redrelay setup` (auto-detects Render and prepares the Redis binary non-interactively); Start Command is:
   ```bash
   npx redrelay start
   ```
4. On start it binds `$PORT` immediately, exposes `GET /_redrelay/ping` (health/keep-alive; the Hub pings it periodically), auto-pairs with the Hub using the cloud key (no Chrome/manual approval), starts local Redis over a Unix socket with container-sized `maxmemory`, and connects the outbound WSS uplink. A watchdog restarts Redis if it stops responding, and shutdown is graceful on `SIGTERM`/`SIGINT`.

> **Storage honesty:** without a Render persistent disk the container filesystem is ephemeral — local data can be lost on redeploy/restart. Attach a persistent disk (or set `REDRELAY_DATA_DIR` to a persistent path) and/or keep BYO MongoDB snapshots / S3-R2 backups enabled for durability. Free-tier services may also sleep or be limited by Render's own plan rules; the keep-alive ping reduces, but does not remove, platform limits. Optional overrides: `REDRELAY_MAX_MEMORY` (e.g. `256mb`), `REDRELAY_NODE_NAME`, `REDRELAY_HUB_URL` (custom Hub).

### 🏠 Option 4: Custom / Self-Hosted Hub
```bash
redrelay setup --hub https://your-private-hub.onrender.com
```

---

## 🔌 Connect Any App After Setup (Node.js · Python · Edge)

Once your node is linked, copy your single **`REDRELAY_URI`** from [**redrelay.onrender.com/console**](https://redrelay.onrender.com/console):

* **Node.js (`redrelay-sdk` — Drop-in `ioredis` + Real-Time Pub/Sub):**
  ```js
  const { RedRelayIORedis } = require("redrelay-sdk");
  const redis = new RedRelayIORedis(); // reads process.env.REDRELAY_URI
  await redis.set("hello", "from-my-phone", "EX", 3600);
  await redis.publish("chat:general", "Node is live!");
  ```
* **Python (`redrelay-py` — Zero-Dependency, Python 3.9+):**
  ```python
  from redrelay_py import RedRelay
  r = RedRelay()  # reads REDRELAY_URI
  print(r.ping())
  ```
* **Cloudflare Workers / Vercel Edge (`RedRelayEdgeClient`):**
  ```js
  import { RedRelayEdgeClient } from "redrelay-sdk";
  const redis = new RedRelayEdgeClient(env.REDRELAY_URI);
  await redis.incr("edge:hits");
  ```

---

## 🧠 Smart Cross-Platform Auto-Detection

| Feature | 📱 Android Termux Mode | 💻 Windows / macOS / Linux Mode |
| :--- | :--- | :--- |
| **Environment & Auto-Heal** | Verifies `TERMUX_APK_RELEASE=F_DROID` (`v0.118.3+`), downloads official F-Droid APKs if mismatched, auto-repairs OpenSSL/Redis `libssl.so` ABI mismatches | Detects OS, CPU model, cores, RAM, GPU, and active network interface automatically |
| **Redis 7/8 Engine** | Installs `redis`, `termux-api`, `curl`, `procps`, `iproute2`; connects over **Unix Domain Socket** (`~/.redrelay/redis.sock`) | Auto-selects **Native** (`redis-server` / `valkey-server` / `memurai`) → **WSL2** → **Docker (`redis:7-alpine` with mounted `redis.conf`)** |
| **24×7 Autostart** | Writes `~/.termux/boot/01-redrelay.sh` + holds `termux-wake-lock` | **Windows:** Silent `Startup/RedRelay.vbs` · **macOS:** `LaunchAgent` plist · **Linux:** `systemd --user` unit |
| **Hardware Telemetry** | Battery %, charging state, battery °C, carrier/5G/Wi-Fi speed, daily data usage, opt-in GPS (OFF by default) | CPU usage & clock, RAM, disk, GPU name, AC/laptop battery, live network throughput |

---

## 🛡️ Security, ACL Isolation & Edge Guardrails

* **Real Redis 7/8 ACL Isolation:** Automatically configures distinct `rr_admin` (daemon management, backups, fencing) and `rr_runtime` (app queries) ACL users.
* **Physical Split-Brain Fencing Support:** Responds to Central Hub failover fencing by locking `-@write` on `rr_runtime` and `default`, confirming via `ACL GETUSER` readback, and killing stale runtime connections via `CLIENT KILL`.
* **Battery-Aware Thermal Guard (Android):** Prioritizes real mobile battery temperature (ignoring harmless 53°C 5G SoC spikes). Progressively scales concurrency and Redis `hz` across `performance` → `charging_eco` (`39°C`) → `thermal_throttle` (`43°C`), and pauses writes at `46°C` to protect hardware.
* **Edge Uplink Guardrails:** Blocks unbounded negative ranges (`LRANGE k 0 -1`, `ZRANGE k 0 -1`), caps `MGET`/`DEL` at `100` keys and `SCAN COUNT` at `500`, and disables blocking/Lua commands (`BLPOP`, `EVAL`) on the edge agent for thermal & uplink stability (real-time Pub/Sub is handled safely at the Central Hub broker).
* **Data-Safe Defaults:** Runs Redis with `appendonly yes` (`appendfsync everysec`) and `maxmemory-policy noeviction`.

---

## 💾 Streaming AES-256-GCM (`RRB3`) Backups & S3/R2 DR

* **Constant-RAM Streaming Encryption:** Triggers `BGSAVE` with real `INFO persistence` polling and streams directly through **AES-256-GCM (`RRB3`)** with authenticated `keyId` AAD.
* **Post-Write SHA-256 Verification:** Verifies archive integrity immediately after writing.
* **True AOF-Aware Restore:** Cleanly rebuilds `appendonlydir` on restore with crash-safe rollback.
* **Offsite S3 / Cloudflare R2 Disaster Recovery & BYO MongoDB Snapshots:** Supports encrypted S3/R2 uploads for full hardware DR and works seamlessly with user-owned BYO MongoDB cloud snapshots for instant failover.

---

## 💻 Complete CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay` / `redrelay help` | Print CLI help (also shown for an unknown command) |
| `redrelay setup [--hub <url>] [--force] [--no-clear]` | Auto-setup for Termux or PC + Chrome pairing (`--force` bypasses the F-Droid check, `--no-clear` keeps terminal scrollback); on Render it runs non-interactive build preparation instead |
| `redrelay start [--hub <url>]` | Start the detached supervised background daemon (runs guided setup first if the device is not linked yet); on Render it runs the foreground cloud node (`$PORT` + `/_redrelay/ping` + `REDRELAY_CLOUD_KEY` auto-pairing) |
| `redrelay stop` | Stop the daemon cleanly (SIGTERM, then SIGKILL only if it does not exit) |
| `redrelay restart` | Stop and relaunch the supervised daemon |
| `redrelay status` | Daemon PID, Hub URL, linked node, durability, privacy toggles, WSS uplink & power mode |
| `redrelay stats` | Live hardware telemetry (device, battery, temperature, CPU/RAM, network, GPS if enabled) + local Redis summary |
| `redrelay link [--hub <url>]` | Re-pair this device with the Hub via browser pairing, then restart the daemon |
| `redrelay unlink` | Remotely revoke Hub credentials/tokens, remove OS autostart & wipe local credentials |
| `redrelay backup` / `redrelay backup create` | Trigger an immediate AES-256-GCM (`RRB3`) encrypted & SHA-256 verified backup |
| `redrelay backup list` | List local backups with timestamps, sizes, encryption and verification status |
| `redrelay backup verify <id>` | Re-verify AES-256-GCM tag and SHA-256 checksum of a backup archive |
| `redrelay backup restore <id>` | Perform a true AOF-aware restore with crash-safe rollback |
| `redrelay logs [agent\|daemon\|redis\|audit]` | Native cross-platform live log tailer (Windows, macOS, Linux, Termux); default `agent`, `daemon` is an alias for `agent`, Ctrl+C exits the log view only |
| `redrelay bench [ops]` | Local Redis SET+GET baseline throughput & p95 latency benchmark (`ops` 1–10000, default `150`) |
| `redrelay doctor [--net]` | Full diagnostics (runtime mode, Termux source & companion apps or PC autostart, Redis backend, AOF, pairing, daemon, Hub readiness) + optional 10-probe Hub RTT, jitter & packet-loss check |
| `redrelay config show` | Display the full active configuration as JSON (secrets are masked as `***hidden***`) |
| `redrelay config set <key> <value>` | Update one validated config key (see table below); run `redrelay restart` to apply |
| `redrelay update` | Upgrade `redrelay` globally to `@latest`; restarts the daemon if it was running |

### ⚙️ Config Keys (`redrelay config set <key> <value>`)

Only these keys are editable — unknown or non-editable keys are rejected, and every value is strictly validated:

| Key | Allowed values | Notes |
| :--- | :--- | :--- |
| `hubUrl` | HTTPS URL | Plain HTTP is allowed only for `localhost` (or with `REDRELAY_ALLOW_INSECURE_HTTP=1`); embedded credentials are rejected |
| `deviceName` | string, 2–48 chars | Display name of this node |
| `redisMaxMemory` | e.g. `256mb`, `512mb`, `1gb` | Smart default by device RAM (`256mb` / `384mb` / `512mb`) |
| `redisEvictionPolicy` | `noeviction`, `allkeys-lru`, `volatile-lru`, `allkeys-lfu`, `volatile-lfu`, `volatile-ttl`, `allkeys-random` | Default `noeviction` (data-safe) |
| `redisBackend` | `auto`, `native`, `docker`, `wsl`, `external` | Default `auto` |
| `powerOverride` | `auto`, `performance`, `charging_eco`, `thermal_throttle` | Default `auto` (thermal-aware) |
| `telemetryIntervalMs` | `5000`–`300000` | Default `60000` |
| `gpsIntervalMs` | `30000`–`3600000` | Default `60000`; GPS itself is opt-in (`gps` below) |
| `maxPipelineSize` | `10`–`500` | Default `100` |
| `backupIntervalMin` | `5`–`1440` | Default `60` |
| `backupRetentionCount` | `1`–`50` | Default `10` |
| `thermalHardCutoffC` | `36`–`85` | Default `46` — writes pause at this battery temperature |
| `maxResponseBytes` | `262144`–`6291456` | Default `4194304` (4 MB) |
| `gps`, `deviceInfo`, `battery`, `network`, `networkDetails` | `true` / `false` | Telemetry privacy toggles (defaults: `gps=false`, `networkDetails=false`, others `true`) |
| `aofEnabled`, `backupEncrypt`, `redisUseUnixSocket` | `true` / `false` | Durability, backup encryption & Unix-socket transport toggles |

### 🌍 Environment Variables

| Variable | Effect |
| :--- | :--- |
| `REDRELAY_HUB_URL` | Default Hub URL for a fresh config (overridden by `redrelay setup --hub <url>` / `config set hubUrl`) |
| `REDRELAY_ALLOW_INSECURE_HTTP=1` | Allow a non-localhost `http://` Hub URL (development only) |
| `REDRELAY_SKIP_POSTINSTALL=1` | Skip interactive auto-setup after `npm install -g` (CI/CD) |
| `REDRELAY_FORCE_POSTINSTALL=1` | Run postinstall auto-setup even on a non-global install |
| `CI=true` | Skip postinstall auto-setup (same as `REDRELAY_SKIP_POSTINSTALL=1`) |
| `REDRELAY_CLOUD_KEY` | Scoped cloud-node key (Render Option 3) — auto-pairs the node with the Hub; generate in Hub Console, keep secret, never commit |
| `REDRELAY_MAX_MEMORY` | Cloud-node Redis `maxmemory` override (e.g. `256mb`, `1gb`); otherwise sized from container RAM |
| `REDRELAY_NODE_NAME` | Cloud-node display name override (max 48 chars) |
| `REDRELAY_DATA_DIR` | Cloud-node data directory — point it at a persistent disk path for durability on Render |

> Auto-setup on install runs **only for global installs** (`npm install -g redrelay`) — a local/project dependency install never triggers setup or pairing.

### 🧩 Programmatic API (Advanced)

The CLI above is the primary interface, but the package also exports its building blocks for embedding and tooling:

```js
const {
  AGENT_VERSION,        // string — agent version, e.g. "3.3.0"
  config,               // loadConfig / saveConfig / validateConfigPatch / validateHubUrl /
                        // getDeviceProfile / initDeviceProfileAsync / isTermuxEnv /
                        // isDaemonRunning / acquireDaemonLock / releaseDaemonLock + path constants
  security,             // isCommandAllowed / isWriteOrDelete / runWithGuard (thermal & concurrency guard) /
                        // initAudit / writeAudit / logCommandAudit / getAuditRing / updateGuardPolicy
  telemetry,            // collectTelemetry / getThermalSnapshot / recordAgentTraffic / persistUsage
  platform,             // detectPlatform / detectRedisBackend / findNativeRedisBinary /
                        // setupPcAutostart / removePcAutostart / getPcStartupPath
  termuxEnv,            // detectTermuxSource / checkCompanionAppInstalled / resolveFdroidApkInfo /
                        // downloadFdroidApk / launchTermuxBootOnce
  BackupManager,        // new BackupManager(cfg, redisMgr) — createBackup / verifyBackup /
                        // restoreBackup / getStatus
  BackupWorker,         // BYO-MongoDB & Turso batched async dirty-key backup + restoreFromBackup()
  DirectPeerManager,    // Outbound Direct WSS peer manager (SSRF-pinned, per-peer ACL/rate-limit)
  validateDirectAcceptUrl,
  isPrivateOrReservedIp,
  getDeviceFingerprint, // Stable 64-char SHA-256 device fingerprint (never exposes raw hardware ID)
  computeFingerprint,   // Pure sha256("redrelay-fp-v1:" + platform + ":" + rawId) helper
  RedisManager,         // new RedisManager(cfg) — local Redis lifecycle, ACL provisioning,
                        // guarded command execution, fencing, snapshots (rm.backupMgr)
  HubUplink             // new HubUplink(cfg, redisMgr, onStateChange) — start() / stop() / getStatus()
} = require("redrelay");

const cfg = config.loadConfig();
const hw = await telemetry.collectTelemetry({ cfg });
console.log(AGENT_VERSION, hw.battery.percentage, hw.temperature.batteryC);
```

> These internals follow the agent's own config file (`~/.redrelay/config.json`, mode `0600`) and safety guardrails. Prefer the CLI and the Hub console for normal operation; treat the programmatic surface as advanced/internal and pin an exact version if you build on it.

---

## 🛠️ Troubleshooting & Pro Tips

* **Android 12+ Phantom Process Killer:** Run once over ADB to prevent Android from killing Termux:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **CI/CD Installs:** Set `REDRELAY_SKIP_POSTINSTALL=1` or `CI=true` to skip interactive postinstall setup.
* **⚠️ GitHub Actions Is NOT a Supported 24×7 Server:** Do not run RedRelay as a long-running Redis server on GitHub Actions/runners. That use can violate GitHub's terms and risks your GitHub account being restricted or banned. Supported always-on paths are an Android phone (Termux), a PC/VPS, or a Render cloud node (Option 3).
* **Privacy & Terms:** Review our DPDP-aligned [Privacy Policy](https://redrelay.onrender.com/privacy) and [Terms & Conditions](https://redrelay.onrender.com/terms).

---

## 📄 License

Copyright © 2026 **Chandan Tripathy (RedRelay / `@jackxcreation`)**. Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). Built in India 🇮🇳.
