# ⚡ `redrelay-central-hub` — Control Plane, Relay Registry & Federation Hub (`v3.4.0`)

[![Version](https://img.shields.io/badge/version-v3.4.0-8b5cf6?style=for-the-badge)](./package.json)
[![Node](https://img.shields.io/badge/node-%3E%3D20-00e599?style=for-the-badge&logo=nodedotjs)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

The **Control Plane & Guaranteed Fallback Relay** for the RedRelay `v3.4.0` Zero-Trust Multi-Region Edge Redis Mesh.

## Key Capabilities
- **Zero-Trust `RRM1` Grant Minting & Signaling:** Issues short-lived (30 s) `Ed25519`-signed `RelaySessionGrant` envelopes (`REDRELAY-MESH-GRANT-V1\n`) and hardened WSS-only WebRTC signaling (`webrtc_offer`, `webrtc_answer`, `webrtc_ice` with `REDRELAY-WEBRTC-SIGNAL-V1\n` DTLS fingerprint lock and 15 s TTL).
- **Geo/RTT Relay Registry (`POST /api/mesh/route`):** Ranks Regional Relays across continents (`AF`, `AS`, `EU`, `NA`, `SA`, `OC`), enforces token geo-fencing (`allowedContinents`, `allowedCountries`) and `relayPolicy` (`auto`, `official_only`, `strict_two_hop`), returns Top-3 `ACTIVE` candidates, and auto-quarantines relays on `relay_integrity_violation`.
- **Global Hub Federation (`src/federation.js`):** Persistent `Ed25519` Hub Identity, opt-in `GET /api/federation/status`, `POST /api/federation/join`, `POST /api/federation/leave`, and `GET /api/federation/peers` with zero user/data sharing.
- **Multi-Provider External Cloud Backups (`src/backup-orchestrator.js`):** AES-256-GCM encrypted backup targets across **Supabase** (1-Click OAuth2 + PKCE + Management SQL API + Manual Postgres URI/Service Key), **Turso** (libSQL HTTP pipeline), and **MongoDB Atlas**, with 1 Default Primary + priority Secondary failover and mirror replication.
- **14-Language Web Console & Founder Admin Vault:** CSP-safe i18n (`public/locales/*.json`, full Arabic RTL), automatic local timezone/locale formatting, RAM-only Founder Admin Vault auth, and live MongoDB `runtimeConfig` (`webrtcP2pEnabled`, `webrtcStunUrls`, `communityRelaysEnabled`, `federationEnabled`, `targetAgentNpmVersion`, `minAndroidApkVersion`).

## Quick Start

```bash
cd central-hub
npm ci
# Copy ../.env.example -> .env and configure MONGODB_URI, HUB_ENCRYPTION_KEY, HUB_TOKEN_PEPPER, FOUNDER_USERNAME
# Optional Supabase OAuth2 PKCE backup env vars:
#   SUPABASE_OAUTH_CLIENT_ID=...
#   SUPABASE_OAUTH_CLIENT_SECRET=...
#   SUPABASE_OAUTH_REDIRECT_URI=https://your-hub.example/api/backups/oauth/supabase/callback
npm start
```

## Verification

```bash
npm test
```

See the root [`README.md`](../README.md) and [`llms.txt`](../llms.txt) for full platform details.
