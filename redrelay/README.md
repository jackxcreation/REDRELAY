# ⚡ `redrelay` — Autonomous Edge Redis Agent, Blind Relay & CLI (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay-v3.4.0-00e599?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/redrelay)
[![Node](https://img.shields.io/badge/node-%3E%3D20-38bdf8?style=for-the-badge&logo=nodedotjs)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Self-hosted Edge Redis daemon, stateless blind regional relay (`redrelay relay start`), and federation CLI (`redrelay federation`) for **Android Termux, Windows, macOS, Linux VPS, and Render**.

## Install (`v3.4.0`)

```bash
npm install -g redrelay@3.4.0
```

## CLI Commands

```bash
# Set up & run an Edge Redis node behind CGNAT (zero open ports)
redrelay setup
redrelay status
redrelay doctor --net

# Run a stateless zero-DB blind Regional Relay (zero disk logging, TCP_NODELAY)
redrelay relay start

# Manage Global Hub Federation peering
redrelay federation status
redrelay federation join
redrelay federation leave
```

## Highlights (`v3.4.0`)
- **Zero-Trust `RRM1` Data Plane (`src/mesh-crypto.js`):** Verifies Hub-signed `Ed25519` grants, enforces monotonic `seqNo` anti-replay, reports signed `relay_integrity_violation` events, and migrates active tunnels in `< 500 ms`.
- **WebRTC DataChannel (`werift`):** Pure-JS/TS ordered `"rrm1"` DataChannel with `14 KB` SCTP chunking and Hub-signed DTLS fingerprint lock (zero native C++ build failures).
- **Stateless Blind Forwarder (`src/edge-relay.js`):** Holds only `routeId -> [socketA, socketB]` in memory with per-route bandwidth & frame-size caps, `perMessageDeflate: false`, and `TCP_NODELAY: true`.
- **Redis 7/8 ACL Fencing & Encrypted Backups:** Dual `rr_runtime` / `rr_admin` ACL isolation, `RRB3` AES-256-GCM backups, and BYO MongoDB / Turso / S3 offsite backup.

## Verification

```bash
npm test
```

See the root [`README.md`](../README.md) and [`llms.txt`](../llms.txt).
