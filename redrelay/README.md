<div align="center">

# ⚡ redrelay

### Turn Any Android Phone, PC, or Cloud Container Into a 24×7 Cloud-Accessible Redis Node

**Zero Port-Forwarding · Auto-Adaptive (Android Termux · Windows/macOS/Linux · Render · GitHub Cloud) · Automatic Failover · One-Line `REDRELAY_URI` · Cloud Console V5**

[![npm version](https://img.shields.io/npm/v/redrelay?style=for-the-badge&color=00e599&label=redrelay)](https://www.npmjs.com/package/redrelay)
[![Version](https://img.shields.io/badge/Release-v3.2.0-f43f5e?style=for-the-badge)](package.json)
[![SDK version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&label=redrelay-sdk)](https://www.npmjs.com/package/redrelay-sdk)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Runtimes-Termux%20%7C%20PC%20%7C%20Render%20%7C%20GitHub-f59e0b?style=for-the-badge)](#one-package-four-environments)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#license)

[**Live Cloud Console**](https://redrelay.onrender.com/login) · [**Quickstart**](#quickstart--pick-your-runtime) · [**Auto-Failover**](#zero-downtime-auto-failover--instant-migration) · [**Connect Apps**](#connect-your-apps-in-one-env-line) · [**CLI Reference**](#cli-reference) · [**Backups**](#encrypted-local-backups--restore) · [**Troubleshooting**](#troubleshooting--24x7-pro-tips)

</div>

---

## Why `redrelay`?

Managed cloud Redis gets expensive fast. Self-hosting it yourself usually means fighting router port-forwarding, CGNAT, dynamic IPs, crashed daemons, and panicking the moment your home Wi-Fi drops or your phone battery dies.

**`redrelay` v3.2.0** solves all of that with one package. Drop it onto an old **Android phone (Termux)**, a **Windows / macOS / Linux PC**, a **Render Web Service**, or a **GitHub Actions cloud runner**—it automatically detects where it's running, configures Redis safely for that environment, and opens a persistent outbound TLS tunnel to the **RedRelay Central Hub (`https://redrelay.onrender.com`)**.

No open router ports. No static IP required. Full access to **32 isolated Redis databases (`DB 0–31`)** from anywhere in the world—with automatic failover if a device ever goes offline.

```bash
npm install -g redrelay && redrelay start
```

---

## What's New in v3.2.0

* **Auto-Adaptive Cloud Runtimes (Render + GitHub):** Beyond Android Termux and PCs, `redrelay` now detects **Render** and **GitHub Actions** automatically—handling container memory limits, health endpoints, and headless zero-browser pairing out of the box.
* **Automatic Failover & Instant Device Migration:** If your primary phone loses internet, runs out of recharge, or shuts down, the Central Hub automatically shifts your traffic, DB names, and mirrored keys to an online standby node—**without changing a single `.env` file in your backend apps**.
* **1-Click GitHub Cloud Runners & Emergency Backup:** Connect a dedicated GitHub account in Cloud Console V5 to launch cloud Redis runners on demand, rotate them seamlessly with zero dropped connections, or keep them ready as an automatic emergency backup when your edge device drops offline.
* **Service-Scoped Cloud Credentials:** Generate isolated, revocable, zero-downtime rotatable keys per cloud deployment instead of sharing one global secret.
* **Cloud Console V5:** Dedicated `/login` & `/signup`, Obsidian Dark & Light themes, Live Topology view, Connection Doctor, Request Latency Waterfall, Data Browser, Web CLI, and real-time MongoDB audit & error logs.

---

## One Package, Four Environments

Install the exact same package anywhere—`redrelay` inspects its host and adapts automatically:

| Capability | 📱 Android Termux | 💻 Windows / macOS / Linux PC | ☁️ Render Cloud | 🐙 GitHub Cloud Runner |
| :--- | :--- | :--- | :--- | :--- |
| **Pairing Flow** | 1-click browser approval | 1-click browser approval | Zero-browser (`REDRELAY_CLOUD_KEY`) | 1-click launch from Cloud Console |
| **Redis Setup** | Auto-installed via `pkg` on local Unix socket | Auto-picks Native → WSL2 → Docker | Auto rootless Redis + container RAM cap | Auto native Redis on runner VM |
| **Keep-Alive & Startup** | `Termux:Boot` + wake-lock + supervisor | Silent OS startup (VBS / LaunchAgent / systemd) | Built-in health endpoint + Hub 5-min ping-pong | Managed runtime budget + seamless handoff |
| **Safety & Guards** | Smart thermal scaling & `46°C` write cutoff | Full performance + crash-loop protection | OOM-safe memory cap + honest durability status | Pre-exit snapshot sync + clean shutdown |
| **Telemetry** | Battery, temp, CPU/GPU, 4G/5G/Wi-Fi, opt-in GPS | CPU, RAM, disk, GPU, AC/battery, network | Container RAM, CPU, IP, health & ping-pong | Runner RAM, CPU, countdown & live logs |

---

## Quickstart — Pick Your Runtime

### 1. Android Phone (F-Droid Termux) or PC (Windows / macOS / Linux)

```bash
npm install -g redrelay && redrelay start
```

1. Setup detects your OS, prepares local Redis, configures background auto-start, and opens `https://redrelay.onrender.com/pair?code=RR-XXXX-XXXX`.
2. Sign in (or create a free account), check your device specs in the popup, and click **Add & Connect**.
3. Confirm everything is live:
   ```bash
   redrelay status
   redrelay doctor --net
   ```

> **Note:** Even if your npm/pnpm config blocks `postinstall` scripts, running `redrelay start` right after install completes the full setup automatically.

---

### 2. Render Cloud (Zero-Browser Deploy)

1. Open **Cloud Console V5 → + Link → Render Cloud** and click **Create Scoped Key** to copy your `REDRELAY_CLOUD_KEY`.
2. Create a Web Service on Render with:
   * **Build Command:** `npm install redrelay`
   * **Start Command:** `npx redrelay start`
   * **Environment Variable:** `REDRELAY_CLOUD_KEY=rrc_...`
3. Deploy. Your node pairs automatically, exposes its health & ping-pong route, caps memory safely for the container, and stays awake via the Hub's 5-minute keep-alive check.

---

### 3. GitHub Cloud Runner (1-Click from Console)

1. Open **Cloud Console V5 → Devices & Telemetry → GitHub Actions Cloud Orchestrator**.
2. Connect a **new/dedicated GitHub account** (recommended for experimental cloud runners).
3. Click **Launch GitHub Redis**—or toggle **Use GitHub as Emergency Backup** so a cloud runner spins up automatically only when your primary device goes down.

---

## Zero-Downtime Auto-Failover & Instant Migration

Self-hosted hardware shouldn't mean fragile apps. RedRelay treats your linked devices as a resilient fleet:

* **Encrypted Key Mirroring:** Periodically mirrors your active databases (encrypted) to the Hub, and triggers an automatic pre-emptive capture if a phone's battery drops critically low or overheats.
* **Zero-`.env`-Change Failover:** When your primary phone or server goes offline, the Hub restores your mirrored keys and DB names onto your healthiest online standby node and routes all existing `REDRELAY_URI` tokens there automatically.
* **Zero-Error Changeover Buffer:** Optionally attach your own separate MongoDB URI in GitHub Settings to absorb live reads, writes, and deletes during runner transitions or emergency cold-starts—then flush every change back into Redis the moment the new node connects.
* **Split-Brain-Safe Failback:** When your original phone comes back online days later, the Hub won't serve stale data—one click on **Safe Failback** syncs all fresh keys from the standby back to your phone before switching traffic home.

---

## Connect Your Apps in One `.env` Line

No more juggling five separate Redis environment variables. Generate a scoped token in **Cloud Console V5 → Connections & Access → REDRELAY_URI & API Tokens** and paste one line into your backend's `.env`:

```env
REDRELAY_URI=redrelay://jrt_your_token@redrelay.onrender.com/0?node=nd_xxxx&app=my_backend
```

### Node.js (`redrelay-sdk` — `ioredis`-compatible)

```bash
npm install redrelay-sdk
```

```js
const { RedRelayIORedis } = require("redrelay-sdk");

const redis = new RedRelayIORedis(); // Automatically reads process.env.REDRELAY_URI

await redis.set("user:101", JSON.stringify({ name: "Chandan", plan: "pro" }), "EX", 3600);
const user = JSON.parse(await redis.get("user:101"));

const tx = await redis.multi().incr("orders:today").setex("lock:101", 30, "1").exec();
```

### Direct HTTP / cURL (Python, Go, Rust, Edge Workers)

```bash
curl -X POST "[https://redrelay.onrender.com/db/0](https://redrelay.onrender.com/db/0)" \
  -H "Authorization: Bearer YOUR_JRT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '["SET", "hello", "from-redrelay", "EX", "3600"]'
```

---

## Mobile Thermal & Edge Protection

Running Redis 24×7 on a smartphone requires respecting thermals and battery health. `redrelay` dynamically scales concurrency and background load without interrupting reads:

| Mode | Trigger Condition (Default) | Behavior |
| :--- | :--- | :--- |
| **`performance`** | Normal temperature & unplugged | Full read/write throughput |
| **`charging_eco`** | Charging or `>= 39°C` (recovers `< 36°C`) | Reduced background CPU to keep battery cool |
| **`thermal_throttle`** | `>= 43°C` (recovers `< 39°C`) | Tighter queue limits to cool the SoC |
| **Hard Safety Cutoff** | `>= 46°C` *(always enforced)* | Writes paused safely (`503`); reads stay online |

---

## Encrypted Local Backups & Restore

Create, verify, and restore encrypted, checksummed Redis snapshots locally with minimal RAM overhead:

```bash
redrelay backup create          # Triggers snapshot, encrypts & verifies integrity
redrelay backup list            # Lists retained backups, sizes & verification status
redrelay backup verify          # Re-verifies backup integrity on disk
redrelay backup restore <id>    # Safely restores snapshot with automatic rollback copy
```

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `redrelay setup [--hub <url>] [--force]` | Guided setup, Redis backend detection, OS auto-start & pairing |
| `redrelay start \| stop \| restart` | Control the supervised 24×7 background daemon (foreground in cloud modes) |
| `redrelay status \| stats` | Daemon status, WSS uplink health & live hardware/Redis telemetry |
| `redrelay link \| unlink` | Re-pair device or remotely revoke Hub node, tokens & OS autostart |
| `redrelay backup [create\|list\|verify\|restore <id>]` | Manage encrypted & verified local Redis backups |
| `redrelay logs [agent\|redis\|audit]` | Native cross-platform live log stream (Windows, macOS, Linux & Termux) |
| `redrelay bench [ops]` | Run local Redis throughput & p95 latency benchmark |
| `redrelay doctor [--net]` | Full system check + 10-probe Hub RTT, jitter & packet-loss test |
| `redrelay config show \| set <key> <value>` | View config (secrets masked) or apply validated updates |
| `redrelay update` | Upgrade global `redrelay` to `@latest` and restart cleanly |

---

## Configuration & Privacy Controls

Privacy is opt-in by default—**GPS location and Wi-Fi SSID/IP are OFF** unless you explicitly enable them. All config changes are validated before saving:

```bash
redrelay config show
redrelay config set redisMaxMemory 512mb
redrelay config set redisEvictionPolicy allkeys-lru
redrelay config set gps true
redrelay restart
```

| Config Key | Default | Description |
| :--- | :--- | :--- |
| `hubUrl` | `https://redrelay.onrender.com` | Central Hub URL (`https://` enforced outside localhost) |
| `deviceName` | Auto-detected | Display name shown in Cloud Console V5 |
| `redisMaxMemory` | Auto by RAM | Local Redis memory cap (e.g. `256mb`, `512mb`, `1gb`) |
| `redisEvictionPolicy` | `noeviction` | Eviction strategy (`noeviction`, `allkeys-lru`, `volatile-ttl`, etc.) |
| `redisBackend` | `auto` | Force `native`, `docker`, `wsl`, or `external` Redis backend |
| `aofEnabled` | `true` | Enables append-only durability (`everysec`) |
| `powerOverride` | `auto` | `auto`, `performance`, `charging_eco`, or `thermal_throttle` |
| `backupIntervalMin` | `60` | Scheduled local encrypted backup interval (`5–1440` mins) |
| `backupRetentionCount` | `10` | Number of local backups retained (`1–50`) |
| `deviceInfo` / `battery` / `network` | `true` | Telemetry visibility toggles |
| `networkDetails` / `gps` | **`false`** | Opt-in Wi-Fi SSID/IP & GPS location toggles |

### Cloud & Automation Environment Variables

| Variable | Purpose |
| :--- | :--- |
| `REDRELAY_CLOUD_KEY` | Service-scoped key for zero-browser Render & GitHub auto-pairing |
| `REDRELAY_HUB_URL` | Point agent to a self-hosted Central Hub instance |
| `REDRELAY_MAX_MEMORY` | Override auto-detected Redis memory cap in cloud containers |
| `REDRELAY_MAX_RUNTIME_MIN` | Planned runtime window for ephemeral cloud runners (max `345`) |
| `REDRELAY_SKIP_POSTINSTALL=1` | Skip auto-setup during install (also skipped when `CI=true`) |
| `REDRELAY_ALLOW_NON_FDROID=1` | Bypass official F-Droid Termux verification on Android |

---

## Security Built In

* **Zero Open Inbound Ports:** All communication flows through authenticated outbound TLS WebSockets.
* **Scoped Least-Privilege Access:** Lock backend tokens to specific databases (`0–31`), key prefixes, read-only or read-write roles, and per-minute rate limits—with instant revocation from the Console.
* **Safe Local Isolation:** Local Redis binds only to loopback/Unix socket with auto-generated credentials kept strictly out of process arguments, and slowlog entries are redacted before leaving your device.
* **Multi-Tenant Guardrails:** Dangerous admin, blocking, and unbounded full-scan commands are blocked at the gateway to protect edge and cloud nodes from accidental overload.

---

## Troubleshooting & 24×7 Pro Tips

* **Android — "Non-F-Droid Termux Detected":** Play Store and GitHub Termux builds use different signing keys than F-Droid's `Termux:API` and `Termux:Boot`. RedRelay automatically saves the official F-Droid APK to `Downloads/redrelay-apks/`. Uninstall the old build, install the F-Droid APK, and run:
  ```bash
  pkg update -y && pkg install -y nodejs && npm install -g redrelay && redrelay start
  ```
* **Android 12+ Background Stability:** Disable Android's Phantom Process Killer once over ADB for rock-solid 24×7 uptime:
  ```bash
  adb shell device_config put activity_manager max_phantom_processes 2147483647
  ```
* **Termux `CANNOT LINK EXECUTABLE "node"` Error:** Upgrade Termux core libraries so `openssl` and `libc++` match Node.js:
  ```bash
  apt upgrade -y -o Dpkg::Options::="--force-confold"
  ```
* **Windows PC Redis:** Automatically picks up native `redis-server.exe` / `memurai.exe`, **WSL2**, or **Docker Desktop** with zero manual config.
* **Render Free Disk Warning:** Render Free containers use ephemeral disks (files reset on restart). Enable **Auto-Failover / Sync Keys to Hub** in Cloud Console V5 so your keys survive restarts and redeploys cleanly.

---

## License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.