# RedRelay v2.2.0 — Hardened Android Termux Edge Redis Agent

Turn your Android phone (Termux) into a 24x7 self-hosted Redis node connected to your permanent RedRelay Central Hub via an outbound reverse WebSocket uplink (no ngrok, no Cloudflare Quick Tunnel, no exposed device ports).

## Install & Setup

```bash
npm install -g redrelay
redrelay setup --hub https://your-hub.onrender.com
```

## Durability & Verified Local Backups
- Defaults: AOF `everysec` + RDB preamble, `maxmemory-policy noeviction` (prevents silent key eviction).
- Verified checksummed + AES-256-GCM encrypted local backups (`local_device_storage`, NOT remote cloud replication):
  - `redrelay backup create | list | verify [id] | restore <id>`

## Privacy Controls (GPS OFF by default)
`redrelay config set gps|deviceInfo|battery|network|networkDetails true|false`

## Tests
`npm ci && npm test` (optional live local Redis: `RUN_LIVE_REDIS_TESTS=1 npm test`)
