<div align="center">

# ⚡ `redrelay` — Autonomous Edge Redis Agent & CLI (`v3.2.2`)

### Turn Any Android Phone (Termux), PC/VPS, Render Container, or GitHub Runner Into a 24×7 Private Redis 7/8 Cloud Node — With Zero Open Ports

[![npm version](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&logo=npm)](https://www.npmjs.com/package/redrelay)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Targets](https://img.shields.io/badge/Targets-Termux%20%7C%20Win%20%7C%20Mac%20%7C%20Linux%20%7C%20Render%20%7C%20GH-f59e0b?style=for-the-badge)](#smart-cross-platform-auto-detection)
[![Zero Ports](https://img.shields.io/badge/Inbound%20Ports-0%20(Outbound%20TLS%20WSS)-10b981?style=for-the-badge)](https://redrelay.onrender.com)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#license)

[**🌐 Live Cloud Console**](https://redrelay.onrender.com/console) · [**🔌 Node.js Client SDK (`redrelay-sdk`)**](https://www.npmjs.com/package/redrelay-sdk) · [**📦 GitHub Monorepo**](https://github.com/jackxcreation/REDRELAY)

</div>

---

## 🌟 What is `redrelay`?

`redrelay` is the **autonomous edge daemon and CLI** for the **RedRelay Edge Redis Cloud Platform (`v3.9.5`)**. It installs, configures, hardens, and supervises a local **Redis 7/8** server on hardware you already own and connects it outbound over **TLS 1.3 WebSockets (`port 443`)** to the RedRelay Central Hub — requiring **zero router port forwarding, zero static IPs, and zero inbound ports**.

It works seamlessly behind **Jio / Airtel / Vi 4G & 5G CGNAT**, home Wi-Fi routers, and strict corporate/college firewalls.

```bash
npm install -g redrelay@latest
```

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

### ☁️ Option 3: Custom / Self-Hosted Hub
```bash
redrelay setup --hub https://your-private-hub.onrender.com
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
* **Edge Uplink Guardrails:** Blocks unbounded negative ranges (`LRANGE k 0 -1`, `ZRANGE k 0 -1`), caps `MGET`/`DEL` at `100` keys and `SCAN COUNT` at `500`, and disables blocking/Lua commands (`BLPOP`, `EVAL`) for thermal & uplink stability.
* **Data-Safe Defaults:** Runs Redis with `appendonly yes` (`appendfsync everysec`) and `maxmemory-policy noeviction`.

---

## 💾 Streaming AES-256-GCM (`RRB3`) Backups & S3/R2 DR

* **Constant-RAM Streaming Encryption:** Triggers `BGSAVE` with real `INFO persistence` polling and streams directly through **AES-256-GCM (`RRB3`)** with authenticated `keyId` AAD.
* **Post-Write SHA-256 Verification:** Verifies archive integrity immediately after writing.
* **True AOF-Aware Restore:** Cleanly rebuilds `appendonlydir` on restore with crash-safe rollback.
* **Offsite S3 / Cloudflare R2 Disaster Recovery:** Supports encrypted offsite uploads so you can restore your entire 32-DB Redis instance to brand-new hardware in 1 click.

---

## 💻 Complete CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--force] [--hub <url>]` | Auto-setup for Termux or PC + Chrome pairing (`--force` bypasses F-Droid check) |
| `redrelay start \| stop \| restart` | Control the detached 24×7 supervised background daemon |
| `redrelay status \| stats` | Daemon PID, WSS uplink status, ACL health & live hardware/Redis telemetry |
| `redrelay link \| unlink` | Re-pair device or remotely revoke Hub credentials, tokens & OS autostart |
| `redrelay backup create` | Trigger an immediate AES-256-GCM (`RRB3`) encrypted & SHA-256 verified backup |
| `redrelay backup list` | List all local & offsite backups with timestamps, sizes, and verification status |
| `redrelay backup verify <id>` | Re-verify AES-256-GCM tag and SHA-256 checksum of a backup archive |
| `redrelay backup restore <id>` | Perform a true AOF-aware restore with crash-safe rollback |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log tailer (Windows, macOS, Linux, Termux) |
| `redrelay bench [ops]` | Local Redis baseline throughput & p95 latency benchmark |
| `redrelay doctor [--net]` | Full diagnostics + 10-probe Hub RTT, jitter, packet-loss & Survival Score check |
| `redrelay config show` | Display active daemon, Redis, thermal, privacy, and backup configuration |
| `redrelay config set <key> <value>` | Update `redisMaxMemory`, `redisEvictionPolicy`, `redisBackend`, `gps`, `backupIntervalMin`, etc. |
| `redrelay update` | Upgrade `redrelay` globally to `@latest` and restart cleanly |

---

## 🛠️ Troubleshooting & Pro Tips

* **Android 12+ Phantom Process Killer:** Run once over ADB to prevent Android from killing Termux:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **CI/CD Installs:** Set `REDRELAY_SKIP_POSTINSTALL=1` or `CI=true` to skip interactive postinstall setup.
* **Connect Your Backend:** Once online, copy your `REDRELAY_URI` from [redrelay.onrender.com/console](https://redrelay.onrender.com/console) and install [`redrelay-sdk`](https://www.npmjs.com/package/redrelay-sdk).

---

## 📄 License

Copyright © 2026 **Chandan Tripathy (RedRelay / `@jackxcreation`)** — All Rights Reserved. Proprietary Use-Only License. Built in India 🇮🇳.