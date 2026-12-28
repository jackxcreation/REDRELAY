# 🔌 `redrelay-sdk` — Node.js, TypeScript, Edge & `RRM1` Mesh Client (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay--sdk-v3.4.0-38bdf8?style=for-the-badge&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Conformance](https://img.shields.io/badge/RRM1-Golden%20Vectors-00e599?style=for-the-badge)](../docs/conformance/rrm1-vectors.json)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Ultra-low-latency Zero-Trust `RRM1` mesh, 4-Tier Waterfall, WebRTC DataChannel, Pub/Sub, `ioredis`-compatible, and Cloudflare/Vercel Edge client SDK for RedRelay `v3.4.0`.

## Install (`v3.4.0`)

```bash
npm install redrelay-sdk@3.4.0
```

## Quick Start

```js
const { RedRelayClient, RedRelayIORedis } = require("redrelay-sdk");

// Drop-in ioredis-compatible client (reads process.env.REDRELAY_URI)
const redis = new RedRelayIORedis();
await redis.set("hello", "world", "EX", 60);
console.log(await redis.get("hello"));

// Explicit mesh client with 4-tier routing & bootstrapHubUrls
const client = new RedRelayClient({ uri: process.env.REDRELAY_URI });
await client.connect();
console.log("Active tier:", client.activeTransportTier);
```

## Highlights (`v3.4.0`)
- **4-Tier Automatic Waterfall:** `TIER1_LAN` (`250 ms` race) → `TIER2_WEBRTC_P2P` (`1500 ms` `werift` fallback guard, `14 KB` chunking) → `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 RTT race) → `TIER4_HUB_WSS`.
- **Zero-Trust `RRM1` E2EE:** Ephemeral `X25519` + `Ed25519` grant & DTLS lock + `HKDF-SHA256` + `AES-256-GCM` padded frames + single-frame encrypted `pipeline()` (up to 500 commands).
- **Resilience:** Happy Eyeballs (RFC 8305 `150 ms` stagger), `bootstrapHubUrls` rotation, `< 500 ms` `migrate_relay`, and opt-in `429` jittered backoff (never retrying backpressure 429s).
- **Edge Export (`redrelay-sdk/edge`):** Zero-dependency Web `fetch()` client for Cloudflare Workers, Vercel Edge, Deno, and Bun.

## Verification

```bash
npm test
```

See [`docs/conformance/rrm1-vectors.json`](../docs/conformance/rrm1-vectors.json) and root [`README.md`](../README.md).
