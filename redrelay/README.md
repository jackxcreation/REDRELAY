<div align="center">

# ⚡ redrelay

### Turn Any Android Phone (Termux) or PC Into a 24×7 Cloud-Accessible Edge Redis Node

**Zero Port-Forwarding · Auto-Adaptive (Android Termux + Windows/macOS/Linux) · Outbound TLS WebSocket Uplink · Streaming AES-256-GCM AOF Backups**

[![npm version](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay)](https://www.npmjs.com/package/redrelay)
[![SDK version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk)](https://www.npmjs.com/package/redrelay-sdk)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Platforms-Termux%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS-f59e0b?style=for-the-badge)](#smart-cross-platform-engine)
[![License: MIT](https://img.shields.io/badge/License-MIT-ff3b5c?style=for-the-badge)](#license)

[**Live Cloud Console**](https://redrelay.onrender.com) · [**Quickstart**](#60-second-zero-config-quickstart) · [**Cross-Platform Engine**](#smart-cross-platform-engine) · [**CLI Reference**](#cli-reference) · [**Config Keys**](#configuration--privacy-controls) · [**Backups**](#streaming-encrypted-backups--aof-restore) · [**Troubleshooting**](#troubleshooting--24x7-pro-tips)

</div>

---

## Why `redrelay`?

Self-hosting Redis usually means exposing router ports, fighting dynamic IPs, or paying monthly for managed cloud RAM.

**`redrelay` v3.0.0** turns an idle **Android smartphone (F-Droid Termux)** or **Windows / macOS / Linux PC** into a managed, supervised 24×7 Redis edge node with **32 logical databases (`DB 0–31`)**. The agent connects *outbound* over TLS (`wss://`) to the unified **RedRelay Central Hub (`https://redrelay.onrender.com`)**, so it works behind home Wi-Fi, 4G/5G CGNAT, and corporate firewalls with zero open ports.

```bash
npm install -g redrelay
```

> **Zero-Config Auto-Setup:** Immediately after global install, `redrelay` detects whether it is running on **Android Termux** or a **Desktop/Server PC**, configures your local Redis engine and OS background startup, opens your browser for 1-click approval, saves credentials with `chmod 0600`, and launches a supervised background daemon.

---

## 60-Second Zero-Config Quickstart

1. **Install globally (Android Termux or PC):**
   ```bash
   npm install -g redrelay
   ```
2. **Approve in your browser:**
   Setup automatically opens `https://redrelay.onrender.com/pair?code=RR-XXXX-XXXX`. Sign in or create a free account, verify your device specs in the popup, and click **Add & Connect**.
3. **Verify live status & network RTT:**
   ```bash
   redrelay status
   redrelay stats
   redrelay doctor --net
   ```
4. **Connect your backend app in 1 `.env` line:**
   Generate a scoped token in the Cloud Console (**URIs, DBs & Apps → + Create Token**), paste `REDRELAY_URI=...` into `.env`, and connect via [`redrelay-sdk`](https://www.npmjs.com/package/redrelay-sdk).

---

## How the Edge Agent Works

```text
┌──────────────────────────────────────────────────────────────────────┐
│                   RedRelay Central Cloud Hub                         │
│                  [https://redrelay.onrender.com](https://redrelay.onrender.com)                       │
│        (App Gateway · Dashboard UI · Alerts · MongoDB Logs)          │
└──────────────────────────────────▲───────────────────────────────────┘
                                   │ Outbound TLS WSS (/_agent/uplink)
                                   │ 8s heartbeat · 16s failover · zero open ports
┌──────────────────────────────────┴───────────────────────────────────┐
│                    redrelay Supervised Daemon                        │
│  ┌────────────────────┐  ┌─────────────────────┐  ┌───────────────┐  │
│  │  DaemonSupervisor  │  │   Security & Guard  │  │   Telemetry   │  │
│  │ Bounded auto-spawn │  │ Thermal cutoff 46°C │  │ Privacy-first │  │
│  │ & exclusive lock   │  │ Primitive arg check │  │ GPS OFF def.  │  │
│  └─────────┬──────────┘  └──────────┬──────────┘  └───────┬───────┘  │
│            └────────────────────────┼─────────────────────┘          │
│                                     ▼                                │
│                  Local Redis Engine (32 DBs · AOF everysec)          │
│     📱 Termux: Unix Socket (~/.redrelay/redis.sock)                  │
│     💻 PC: Native / WSL2 / Docker (127.0.0.1:6379, mounted conf)     │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Smart Cross-Platform Engine

`redrelay` inspects the host OS at install time and runtime, adapting its entire lifecycle automatically:

| Capability | Android Termux (Phone Mode) | Windows / macOS / Linux (PC Mode) |
| :--- | :--- | :--- |
| **Environment Verification** | Verifies official **F-Droid Termux** (`TERMUX_APK_RELEASE=F_DROID`); blocks signature-mismatched Play Store/GitHub builds and downloads the official F-Droid APK to `Downloads/redrelay-apks/` | Auto-detects Windows, macOS, or Linux OS, CPU model, cores, RAM, GPU, and active network interface |
| **Redis Backend** | Auto-installs `redis`, `termux-api`, `curl`, `procps`, `iproute2` via `pkg`; uses low-overhead Unix Domain Socket (`~/.redrelay/redis.sock`) | Auto-selects **Native** (`redis-server` / `valkey-server` / `memurai.exe`) → **WSL2** → **Docker (`redis:7-alpine` with mounted `redis-docker.conf`)**, or auto-installs via `winget` / `brew` / `apt` |
| **Companion Apps & Startup** | Auto-detects & downloads missing F-Droid `Termux:API` & `Termux:Boot` APKs, opens Install & Battery/Permission screens, writes `~/.termux/boot/01-redrelay.sh` + `termux-wake-lock` | **Windows:** Silent `Startup/RedRelay.vbs` (no console window) · **macOS:** `LaunchAgent` plist · **Linux:** `systemd --user` unit |
| **Hardware Telemetry** | Battery %, charging, battery/CPU temp (°C), CPU/GPU load, carrier/5G/Wi-Fi speed, IST daily data usage, opt-in GPS | CPU usage & clock, RAM, disk usage, GPU name, AC/laptop battery status, live interface throughput |
| **Thermal Protection** | Auto-scales concurrency & Redis `hz` across `performance` → `charging_eco` (`39°C`) → `thermal_throttle` (`43°C`) → hard write pause (`46°C`) | Runs in full performance mode with optional manual `powerOverride` |

---

## What's New in v3.0.0

* **True AOF-Aware Streaming Backups:** Replaced full-file `readFileSync` buffering with constant-RAM streaming **AES-256-GCM** encryption + async `scrypt`. `BGSAVE` polls `INFO persistence`, every backup runs a real post-write checksum check, and `restore` cleanly removes stale `appendonlydir` before loading `dump.rdb` and rebuilding AOF live.
* **Faster Mobile Failover & Fleet Safety:** Tightened agent heartbeat to `8s` (2 misses = `16s` dead-socket detection on 4G/5G/Wi-Fi handovers), added a `15s` stability window before resetting backoff, honored Hub `{ type: "reconnect", afterMs }` drain hints, and restricted local secret wiping strictly to explicit `4410`/revoked closes.
* **Defense-In-Depth Agent Hardening:** Enforces strict primitive command arguments (`areAllArgsPrimitives`) before `ioredis` execution, redacts `SLOWLOG` key/value arguments before telemetry leaves the device, mounts `redis-docker.conf` instead of passing `--requirepass` in Docker `argv`, guards `auditStream` against disk-full crashes, and fixes stale PID lock checks on Windows/macOS.

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--hub <url>] [--force] [--no-clear]` | Run guided setup, Redis backend detection, OS auto-start & browser pairing (`--force` overrides the F-Droid check on Android) |
| `redrelay start` | Start the detached 24×7 supervised background daemon (runs setup first if unlinked) |
| `redrelay stop` | Gracefully save local Redis (`SHUTDOWN SAVE`), stop daemon, release lock & wake-lock |
| `redrelay restart` | Cleanly stop and relaunch the supervised background daemon |
| `redrelay status` | Show daemon PID, Hub URL, linked node ID, WSS uplink state, durability & power mode |
| `redrelay stats` | Print live device hardware telemetry (battery, temp, CPU, RAM, network) & local Redis stats |
| `redrelay link [--hub <url>]` | Re-pair device with the Cloud Hub via browser approval popup |
| `redrelay unlink` | Remotely revoke Hub node + all tokens, remove PC autostart & wipe local credentials |
| `redrelay backup [create\|list\|verify\|restore <id>]` | Manage local streaming AES-256-GCM encrypted & SHA-256 verified backups |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log stream (works on Windows, macOS, Linux & Termux; `Ctrl+C` safe) |
| `redrelay bench [ops]` | Run local Redis baseline benchmark (`SET + GET` throughput & p95 latency) |
| `redrelay doctor [--net]` | Full environment diagnostic (F-Droid, add-ons, Redis backend, boot, Hub readiness) + 10-probe RTT/jitter/loss test |
| `redrelay config show \| set <key> <value>` | View current config (secrets redacted) or apply validated config updates |
| `redrelay update` | Upgrade global `redrelay` to `@latest` and restart the daemon automatically |

---

## Configuration & Privacy Controls

All settings are strictly validated before saving to `~/.redrelay/config.json`. Run `redrelay restart` after changing Redis or uplink settings.

```bash
redrelay config show
redrelay config set redisMaxMemory 512mb
redrelay config set redisEvictionPolicy allkeys-lru
redrelay config set redisBackend docker
redrelay config set gps true
redrelay restart
```

| Config Key | Allowed Values / Range | Default | Description |
| :--- | :--- | :--- | :--- |
| `hubUrl` | Valid `https://` URL (`http://` on localhost only) | `https://redrelay.onrender.com` | Central Hub endpoint |
| `deviceName` | 2–48 chars | Auto-detected | Display name shown during pairing |
| `redisMaxMemory` | `\d+(kb\|mb\|gb)` (e.g. `256mb`, `512mb`, `1gb`) | Auto by RAM (`256mb`–`512mb`) | Local Redis `maxmemory` cap |
| `redisEvictionPolicy` | `noeviction`, `allkeys-lru`, `volatile-lru`, `allkeys-lfu`, `volatile-lfu`, `volatile-ttl`, `allkeys-random` | `noeviction` | Eviction policy (`noeviction` protects durable data) |
| `redisBackend` | `auto`, `native`, `docker`, `wsl`, `external` | `auto` | Local Redis runtime engine (PC & Termux) |
| `aofEnabled` | `true` \| `false` | `true` | Enables Redis AOF durability (`appendfsync everysec`) |
| `redisUseUnixSocket` | `true` \| `false` | `true` (Termux) / `false` (PC) | Connects to local Redis via `~/.redrelay/redis.sock` |
| `powerOverride` | `auto`, `performance`, `charging_eco`, `thermal_throttle` | `auto` | Thermal concurrency & Redis `hz` guard profile |
| `backupIntervalMin` | `5`–`1440` | `60` | Scheduled local encrypted backup interval (minutes) |
| `backupRetentionCount` | `1`–`50` | `10` | Maximum local backups kept before rotating oldest |
| `backupEncrypt` | `true` \| `false` | `true` | Encrypts local RDB backups with streaming AES-256-GCM |
| `telemetryIntervalMs` | `5000`–`300000` | `15000` | Hardware & Redis telemetry push interval |
| `gpsIntervalMs` | `30000`–`3600000` | `60000` | GPS polling interval when `gps` is enabled |
| `maxPipelineSize` | `10`–`500` | `100` | Max commands allowed in a single pipeline batch |
| `deviceInfo` / `battery` / `network` | `true` \| `false` | `true` | Privacy toggles for device specs, battery & carrier speed |
| `networkDetails` / `gps` | `true` \| `false` | **`false`** | Opt-in privacy toggles for Wi-Fi SSID/IP & GPS location |

---

## Streaming Encrypted Backups & AOF Restore

Backups run locally on the edge device without stalling live Redis traffic:

```bash
redrelay backup create            # Runs BGSAVE, streams AES-256-GCM encryption & verifies SHA-256
redrelay backup list              # Lists retained local backups with sizes & verification state
redrelay backup verify            # Re-verifies latest (or specific) backup integrity
redrelay backup restore <id>      # Stops Redis, clears stale AOF, restores RDB & rebuilds AOF live
```

* Up to 2 automatic `.pre-restore.*` safety copies are kept in `~/.redrelay/redis-data/` so failed restores roll back cleanly.
* **Note:** Backups are stored locally on the device (`~/.redrelay/backups/`). For off-device disaster recovery, periodically copy `~/.redrelay/backups/` (or export JSON from the Cloud Console) to external storage.

---

## Local File Layout & Security

All agent state lives under `~/.redrelay/` with `chmod 0700` directories and `chmod 0600` secret files:

```text
~/.redrelay/
├── config.json          # Linked node credentials, Redis password & settings (0600)
├── redis.conf           # Generated Redis config — keeps requirepass out of process argv (0600)
├── redis.sock           # Local Unix Domain Socket on Android Termux (0700)
├── daemon.pid / .lock   # Exclusive supervisor PID & stale-lock guard
├── runtime.json         # Live uplink, power mode & concurrency guard snapshot
├── backup-history.json  # Backup SHA-256 manifest, verification & restore history
├── redis-data/          # Local dump.rdb & appendonlydir/
├── backups/             # Streaming AES-256-GCM encrypted RDB snapshots (*.rdb.enc)
└── logs/                # agent.log, redis.log & rotated 5MB audit.log
```

* **Zero Secrets in Process List:** Both native `redis-server` and PC Docker (`redis-docker.conf`) load `requirepass` from `0600` config files rather than command-line flags.
* **Redacted Slowlog & Privacy Defaults:** Slowlog telemetry strips key/value arguments before leaving the phone/PC; GPS and Wi-Fi SSID/IP reporting are disabled by default.

---

## Connect Your Apps (`redrelay-sdk`)

Once your device is online, copy your single **`REDRELAY_URI`** from the Cloud Console into your backend project's `.env`:

```env
REDRELAY_URI=redrelay://jrt_your_token@redrelay.onrender.com/0?node=nd_xxxx&app=my_backend
```

```bash
npm install redrelay-sdk
```

```js
const { RedRelayIORedis } = require("redrelay-sdk");

const redis = new RedRelayIORedis(); // Auto-reads process.env.REDRELAY_URI
await redis.set("hello", "from-edge-redis", "EX", 3600);
console.log(await redis.get("hello"));
```

---

## Environment Variables & CI/CD

| Variable | Effect |
| :--- | :--- |
| `REDRELAY_HUB_URL` | Override default Central Hub URL (`https://redrelay.onrender.com`) |
| `REDRELAY_SKIP_POSTINSTALL=1` | Skip automatic interactive setup during `npm install -g redrelay` (also skipped when `CI=true`) |
| `REDRELAY_ALLOW_NON_FDROID=1` | Bypass the official F-Droid Termux enforcement check on Android |
| `REDRELAY_ALLOW_INSECURE_HTTP=1` | Permit non-localhost `http://` Hub URLs for private LAN testing only |

---

## Troubleshooting & 24×7 Pro Tips

* **Android — "Non-F-Droid Termux Detected":** Play Store and GitHub builds use incompatible signing keys with F-Droid's `Termux:API` and `Termux:Boot`. RedRelay saves the official F-Droid APK to `Downloads/redrelay-apks/com.termux-fdroid.apk`. Uninstall the old Termux build, install the F-Droid APK, and re-run `npm install -g redrelay`.
* **Android 12+ Background Stability:** Disable Android's Phantom Process Killer once over ADB so Termux stays alive 24×7:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **Termux `CANNOT LINK EXECUTABLE "node"` Error:** Run a full package upgrade so `libc++` and `openssl` match Node.js:
  ```bash
  apt upgrade -y -o Dpkg::Options::="--force-confold"
  ```
* **Windows PC Redis Backend:** RedRelay automatically detects native `redis-server.exe` / `memurai.exe`, **WSL2** (`wsl sudo apt install -y redis-server`), or **Docker Desktop** (automatically launches `redis:7-alpine`).

---

## License

MIT © 2026 [RedRelay](https://github.com/jackxcreation/REDRELAY)