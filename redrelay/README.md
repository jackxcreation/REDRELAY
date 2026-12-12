<div align="center">

# ⚡ redrelay

### Turn Any Android Phone (Termux) or PC Into a 24×7 Cloud-Accessible Edge Redis Node

**Zero Port-Forwarding · Auto-Adaptive (Android Termux + Windows/macOS/Linux) · Outbound TLS WSS Uplink · Streaming AES-256-GCM AOF Backups · Cloud Console V5**

[![npm version](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay)](https://www.npmjs.com/package/redrelay)
[![Version](https://img.shields.io/badge/Release-v3.0.1-f43f5e?style=for-the-badge)](package.json)
[![SDK version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk)](https://www.npmjs.com/package/redrelay-sdk)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Platforms-Termux%20%7C%20Windows%20%7C%20Linux%20%7C%20macOS-f59e0b?style=for-the-badge)](#smart-cross-platform-engine)
[![License: MIT](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#license)

[**Cloud Console V5**](https://redrelay.onrender.com/login) · [**Quickstart**](#60-second-zero-config-quickstart) · [**Architecture**](#how-the-edge-agent-works) · [**Cross-Platform Engine**](#smart-cross-platform-engine) · [**Thermal & Concurrency Guard**](#thermal--concurrency-protection) · [**CLI Reference**](#cli-reference) · [**Config Keys**](#configuration--privacy-controls) · [**Backups**](#streaming-encrypted-backups--aof-restore) · [**Troubleshooting**](#troubleshooting--24x7-pro-tips)

</div>

---

## Why `redrelay`?

Self-hosting Redis usually means opening router ports, fighting CGNAT/dynamic IPs, babysitting crashed processes, or paying monthly for managed cloud RAM.

**`redrelay` v3.0.1** turns any idle **Android smartphone (F-Droid Termux)** or **Windows / macOS / Linux PC** into a supervised, production-hardened 24×7 Redis edge node with **32 logical databases (`DB 0–31`)**. The agent connects *outbound* over TLS (`wss://`) to the **RedRelay Central Hub (`https://redrelay.onrender.com`)**, so it operates seamlessly behind home Wi-Fi, 4G/5G CGNAT, and corporate firewalls with **zero open inbound ports**.

```bash
npm install -g redrelay && redrelay start
```

> **Zero-Friction Install (Works Even If npm Blocks `postinstall`):** Newer npm/pnpm environments may restrict lifecycle scripts by default. Running `npm install -g redrelay && redrelay start` handles everything automatically—detecting Android Termux vs. PC, auto-installing local `redis` on Termux if missing, configuring OS auto-start, opening your browser for 1-click pairing, saving credentials with `chmod 0600`, and launching the supervised background daemon. To allow automatic postinstall setup directly during install, use `npm install -g --allow-scripts=redrelay redrelay`.

---

## 60-Second Zero-Config Quickstart

1. **Install & launch (Android Termux or PC):**
   ```bash
   npm install -g redrelay && redrelay start
   ```
2. **Approve your device in Cloud Console V5:**
   Setup automatically opens `https://redrelay.onrender.com/pair?code=RR-XXXX-XXXX`. Sign in at `/login` (or create a free account at `/signup`), verify your device hardware specs in the approval modal, and click **Add & Connect**.
3. **Verify live WSS uplink, telemetry & network RTT:**
   ```bash
   redrelay status
   redrelay stats
   redrelay doctor --net
   ```
4. **Connect your backend app in 1 `.env` line:**
   Open **Cloud Console V5 → Connections & Access → REDRELAY_URI & API Tokens → + New API Token**, copy your scoped `REDRELAY_URI=...` into `.env`, and connect via [`redrelay-sdk`](https://www.npmjs.com/package/redrelay-sdk).

---

## How the Edge Agent Works

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                      RedRelay Central Cloud Hub                           │
│                       [https://redrelay.onrender.com](https://redrelay.onrender.com)                       │
│   Cloud Console V5 (/login, /signup, /console) · Gateway · Alerts · Logs  │
└────────────────────────────────────▲──────────────────────────────────────┘
                                     │ Outbound TLS WSS (/_agent/uplink)
                                     │ 8s heartbeat · 16s failover · zero open ports
┌────────────────────────────────────┴──────────────────────────────────────┐
│                      redrelay Supervised Daemon                           │
│  ┌─────────────────────┐  ┌─────────────────────┐  ┌───────────────────┐  │
│  │  DaemonSupervisor   │  │  Security & Guard   │  │     Telemetry     │  │
│  │ Bounded auto-spawn  │  │ Thermal cutoff 46°C │  │ Privacy-first     │  │
│  │ Exclusive PID lock  │  │ Primitive arg check │  │ GPS OFF by def.   │  │
│  └──────────┬──────────┘  └──────────┬──────────┘  └─────────┬─────────┘  │
│             └────────────────────────┼───────────────────────┘            │
│                                      ▼                                    │
│                   Local Redis Engine (32 DBs · AOF everysec)              │
│      📱 Termux: Unix Domain Socket (~/.redrelay/redis.sock, auto-pkg)     │
│      💻 PC: Native / WSL2 / Docker (127.0.0.1:6379, mounted conf)         │
└───────────────────────────────────────────────────────────────────────────┘
```

### Core Lifecycle Guarantees
- **Supervised Process Recovery (`DaemonSupervisor`):** Runs the worker under a lightweight supervisor with exclusive PID lockfiles (`~/.redrelay/daemon.lock`) and exponential backoff respawn (`max 5 crashes / 5m`) to prevent runaway crash loops.
- **Fast Mobile Network Failover:** `8s` WebSocket heartbeat detects dropped 4G/5G/Wi-Fi handovers within `16s`, enforces a `15s` stability window before resetting reconnect backoff, honors Hub `{ type: "reconnect", afterMs }` drain hints, and only wipes local secrets on explicit `4410`/revoked closes.
- **Zero-Exposure Local Engine:** Local `redis-server` binds strictly to `~/.redrelay/redis.sock` (Termux) or `127.0.0.1` (PC) with a generated 48-char hex `requirepass` stored inside a `0600` config file—never exposed in process `argv`.

---

## What's New in v3.0.1 & v3.0.0

### v3.0.1 — Termux Zero-Friction Stability Patch
- **Supervisor Boot Fix:** Fixed `src/supervisor.js` execution guard when spawned through `bin/redrelay.js _supervisor`, ensuring `redrelay start` launches and persists cleanly in the background on Android Termux and PCs.
- **Unix Socket Client-Cache Race Fix:** Cleared pre-boot cached TCP clients in `src/redis-manager.js` before polling a newly spawned `redis-server` on `redis.sock`, eliminating false startup timeouts (`Local Redis failed to start`).
- **Automatic Termux Redis Recovery:** If `postinstall` was skipped by npm script policies and `redis-server` is missing on Termux, `redrelay start` automatically runs `pkg install -y redis` and boots immediately.
- **Legacy Hub URL Migration:** Automatically migrates legacy placeholder Hub URLs in `~/.redrelay/config.json` to `https://redrelay.onrender.com`.

### v3.0.0 — Security, Streaming Backup & Hardening Release
- **Streaming AES-256-GCM Backups (`RRB2`) & AOF-Aware Restore:** Replaced full-file `readFileSync` buffering with constant-RAM streaming encryption + async `scrypt` (preserving backward compatibility with legacy `RRBK` v1 backups). `BGSAVE` polls `INFO persistence`, every snapshot undergoes post-write SHA-256 verification, and `restore` clears stale `appendonlydir` before loading `dump.rdb` and rebuilding AOF live.
- **Defense-in-Depth Agent Hardening:** Strict primitive command argument validation (`areAllArgsPrimitives`) before `ioredis` execution, automatic `SLOWLOG` key/value redaction prior to telemetry push, mounted `redis-docker.conf` (no `--requirepass` in Docker `argv`), disk-full-safe `auditStream` handling, and cross-platform PID identity verification on Windows/macOS.

---

## Smart Cross-Platform Engine

`redrelay` inspects the host OS at setup and runtime, adapting its Redis backend, startup persistence, and telemetry collectors automatically:

| Capability | Android Termux (Phone Mode) | Windows / macOS / Linux (PC Mode) |
| :--- | :--- | :--- |
| **Environment Verification** | Verifies official **F-Droid Termux** (`TERMUX_APK_RELEASE=F_DROID`); blocks signature-mismatched Play Store/GitHub builds and downloads the official F-Droid APK to `Downloads/redrelay-apks/` | Auto-detects Windows, macOS, or Linux OS, CPU model, cores, RAM, GPU, and active network interface |
| **Redis Backend** | Auto-installs `redis`, `termux-api`, `curl`, `procps`, `iproute2` via `pkg` (with runtime auto-install fallback on `redrelay start`); uses low-overhead Unix Domain Socket (`~/.redrelay/redis.sock`) | Auto-selects **Native** (`redis-server` / `valkey-server` / `memurai.exe`) → **WSL2** → **Docker (`redis:7-alpine` with mounted `redis-docker.conf`)**, or auto-installs via `winget` / `brew` / `apt` |
| **Companion Apps & Startup** | Auto-detects & downloads missing F-Droid `Termux:API` & `Termux:Boot` APKs, opens Install & Battery/Permission screens, writes `~/.termux/boot/01-redrelay.sh` + `termux-wake-lock` | **Windows:** Silent `Startup/RedRelay.vbs` (zero console window) · **macOS:** `LaunchAgent` plist · **Linux:** `systemd --user` unit |
| **Hardware Telemetry** | Battery %, charging, battery/CPU temp (°C), CPU/GPU load, carrier/5G/Wi-Fi speed, IST daily data usage, opt-in GPS | CPU usage & clock, RAM, disk usage, GPU name, AC/laptop battery status, live interface throughput |
| **Thermal Protection** | Dynamic concurrency & Redis `hz` scaling across `performance` → `charging_eco` → `thermal_throttle` → hard write cutoff (`46°C`) | Full performance mode with optional `powerOverride` |

---

## Thermal & Concurrency Protection

Designed to keep mobile hardware safe during 24×7 operation without sacrificing pipelined Redis speed:

| Mode | Trigger Condition (Default) | Redis `hz` | Max Queue Depth | Write Behavior |
| :--- | :--- | :---: | :---: | :--- |
| **`performance`** | Normal temperature & unplugged | `6` | `128` | Full read/write (`64` concurrent ops) |
| **`charging_eco`** | Charging or `>= 39°C` (recovers `< 36°C`) | `3` | `64` | Full read/write, reduced background CPU |
| **`thermal_throttle`** | `>= 43°C` (recovers `< 39°C`) | `2` | `32` | Bounded queue depth to cool SoC |
| **Hard Safety Cutoff** | `>= 46°C` *(cannot be bypassed by `powerOverride`)* | `2` | `32` | **Writes paused (`HTTP 503`)**, reads remain available |

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--hub <url>] [--force] [--no-clear]` | Run guided setup, Redis backend detection, OS auto-start & browser pairing (`--force` overrides the F-Droid check on Android) |
| `redrelay start` | Start the detached 24×7 supervised background daemon (auto-runs setup if unlinked; auto-installs `redis` on Termux if missing) |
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

All settings are strictly validated before atomic persistence (`chmod 0600`) to `~/.redrelay/config.json`. Run `redrelay restart` after changing Redis or uplink settings.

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

Backups run locally on the edge device using constant-RAM streaming encryption without stalling live Redis traffic:

```bash
redrelay backup create            # Runs BGSAVE, streams AES-256-GCM encryption & verifies SHA-256
redrelay backup list              # Lists retained local backups with sizes & verification state
redrelay backup verify            # Re-verifies latest (or specific) backup integrity
redrelay backup restore <id>      # Stops Redis, clears stale AOF, restores RDB & rebuilds AOF live
```

- **Safe Rollback Copies:** Up to 2 automatic `.pre-restore.*` snapshots are retained in `~/.redrelay/redis-data/` so failed restores roll back cleanly.
- **Off-Device Disaster Recovery:** Backups live locally under `~/.redrelay/backups/`. Periodically copy `~/.redrelay/backups/` (or use **Data Browser → Export JSON** in Cloud Console V5) to external storage for off-device recovery.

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

- **Zero Secrets in Process List:** Both native `redis-server` and PC Docker (`redis-docker.conf`) read `requirepass` from `0600` files instead of CLI flags.
- **Command Allowlist & Frame Caps:** Dangerous admin commands (`FLUSHALL`, `CONFIG`, `EVAL`, `MODULE`, `DEBUG`, `KEYS`) are blocked by default; uplink responses are capped at `4 MB` (`HTTP 413`) to prevent WebSocket `1009` disconnects.
- **Redacted Slowlog & Privacy Defaults:** Slowlog telemetry strips key/value arguments before leaving the device; GPS and Wi-Fi SSID/IP reporting are disabled by default.

---

## Connect Your Apps (`redrelay-sdk`)

Once your device is **LIVE WSS**, copy your single **`REDRELAY_URI`** from **Cloud Console V5 → Connections & Access → REDRELAY_URI & API Tokens** into your backend project's `.env`:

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

- **npm `allowScripts` Skipped Auto-Setup During Install:** No action needed—simply run `redrelay start` (or `redrelay setup`) right after install, or install with `npm install -g --allow-scripts=redrelay redrelay`.
- **Android — "Non-F-Droid Termux Detected":** Play Store and GitHub builds use incompatible signing keys with F-Droid's `Termux:API` and `Termux:Boot`. RedRelay downloads the official F-Droid APK to `Downloads/redrelay-apks/com.termux-fdroid.apk`. Uninstall the old Termux build, install the F-Droid APK, and run `pkg update -y && pkg install -y nodejs && npm install -g redrelay && redrelay start`.
- **Android 12+ Background Stability:** Disable Android's Phantom Process Killer once over ADB so Termux stays alive 24×7:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
- **Termux `CANNOT LINK EXECUTABLE "node"` Error:** Run a full package upgrade so `libc++` and `openssl` match Node.js:
  ```bash
  apt upgrade -y -o Dpkg::Options::="--force-confold"
  ```
- **Windows PC Redis Backend:** RedRelay automatically detects native `redis-server.exe` / `memurai.exe`, **WSL2** (`wsl sudo apt install -y redis-server`), or **Docker Desktop** (automatically launches `redis:7-alpine`).

---

## License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.