<div align="center">

# 🔌 `redrelay-sdk` — Drop-In `ioredis` Client for RedRelay (`v3.0.1`)

### Zero-Config Persistent TLS WebSocket, Auto-Pipeline & `ioredis`-Compatible Node.js Client — Powered by a Single `REDRELAY_URI`

[![npm version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Dependencies](https://img.shields.io/badge/Runtime%20Deps-1%20(ws)-00e599?style=for-the-badge)](https://www.npmjs.com/package/redrelay-sdk)
[![TypeScript](https://img.shields.io/badge/TypeScript-Full%20Types-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#license)

[**🌐 Cloud Console**](https://redrelay.onrender.com/console) · [**⚡ Edge Agent CLI (`redrelay`)**](https://www.npmjs.com/package/redrelay) · [**📦 GitHub Monorepo**](https://github.com/jackxcreation/REDRELAY)

</div>

---

## 🌟 Why `redrelay-sdk`?

Replace your existing Redis client in **30 seconds**. `redrelay-sdk` connects your Node.js / TypeScript backend to your private **RedRelay Edge Redis Cloud** (running on Android Termux, PC/VPS, Render Cloud, or GitHub Actions Blue-Green Standby) over a persistent, auto-pipelined **TLS 1.3 WebSocket** using **one environment variable: `REDRELAY_URI`**.

* **1 Runtime Dependency:** Only `ws` — ultra-lightweight and fast to install.
* **Drop-In `ioredis` API:** Use `RedRelayIORedis` with your existing `get`, `set`, `del`, `mget`, `hset`, `hgetall`, `lpush`, `zadd`, `expire`, `pipeline()`, and `multi().exec()` calls.
* **Failover-Transparent:** When Central Hub fails over your primary node to a standby node, `redrelay-sdk` automatically reconnects and resumes traffic with **zero `.env` changes**.

---

## 🚀 Installation

```bash
npm install redrelay-sdk@latest
```

---

## ⚡ 30-Second Quickstart

### 1. Add ONE line to your `.env` file
Copy your scoped `REDRELAY_URI` from **[redrelay.onrender.com/console](https://redrelay.onrender.com/console)** → **🔑 URIs, DBs & Apps**:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_backend
```

### 2. Connect with `RedRelayIORedis` (Drop-In `ioredis` Replacement)

```js
const { RedRelayIORedis } = require("redrelay-sdk");

// Automatically reads process.env.REDRELAY_URI (token + DB + Hub + Node ID included!)
const redis = new RedRelayIORedis();

async function main() {
  // Strings & TTL
  await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
  const user = JSON.parse(await redis.get("user:101"));
  console.log("Loaded from Edge Redis:", user);

  // Array args & Hashes
  const batch = await redis.mget(["user:101", "user:102"]);
  await redis.hset("session:42", { role: "admin", edge: "true" });
  const session = await redis.hgetall("session:42");

  // Atomic Transactions (MULTI/EXEC) & Pipelines
  const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
  console.log("Transaction result:", tx);
}

main();
```

### TypeScript Usage
```ts
import { RedRelayIORedis, RedRelayClient } from "redrelay-sdk";

const redis = new RedRelayIORedis(process.env.REDRELAY_URI);
await redis.set("feature:dark_mode", "enabled", "EX", 86400);
const val: string | null = await redis.get("feature:dark_mode");
```

---

## 🔍 Anatomy of `REDRELAY_URI`

```text
redrelay://jrt_9f8a2c...scoped@redrelay.onrender.com/0?node=nd_e629eb&app=ecom_api&consistency=fast&autoPipeline=true
   │              │                      │           │       │            │               │                 │
 Scheme     Scoped HMAC Token        Central Hub    DB 0   Target Node   App Tag     Hot-Cache Mode   Auto-Pipeline
(TLS Only)  (DB & Prefix Bound)       Gateway      (0-31)  Identifier   Telemetry   (<5ms reads)      Batching
```

| URI Component | Description |
| :--- | :--- |
| **`redrelay://`** | Enforces **TLS 1.3 HTTPS/WSS** for all remote hosts (plaintext is blocked by default). |
| **`jrt_...`** | Scoped HMAC-SHA256 token bound to specific logical DBs (`0–31`), `readonly`/`readwrite` role, and optional `keyPrefix`. |
| **`/0`** | Target logical Redis database (`0` to `31`). |
| **`node=nd_...`** | Target Edge Node ID. Automatically routes to promoted standby nodes during Auto-Failover. |
| **`app=...`** | Application name tag displayed in Central Hub live telemetry & latency waterfalls. |
| **`consistency=fast`** | *(Optional)* Enables **Sub-5ms Hot-Cache Reads** from the Hub's bounded, write-invalidated LRU cache. |
| **`autoPipeline=true`** | *(Optional)* Automatically batches concurrent commands issued in the same tick to minimize WebSocket round-trips. |

---

## ⚡ Sub-5ms Hot-Cache Reads (`RedRelayClient`)

For read-heavy workloads (feature flags, sessions, product catalogs), use `consistency: "fast"` via URI or `RedRelayClient`:

```js
const { RedRelayClient } = require("redrelay-sdk");

const client = new RedRelayClient(process.env.REDRELAY_URI);

// Served in < 5ms from Central Hub's write-invalidated LRU cache
const config = await client.get("app:config", { consistency: "fast" });
```

---

## 🛡️ Production-Grade Reliability & Safety Features

* **Auto-Pipelining:** Automatically coalesces concurrent commands into multiplexed pipeline frames, drastically reducing RTT overhead over mobile/edge uplinks.
* **Idempotent Write Safety & `ambiguousOutcome` Handling:** Attaches idempotency keys to write operations so network drops or failover handovers don't cause silent duplicate mutations. If a write's outcome cannot be confirmed before a disconnect, the error clearly flags `err.ambiguousOutcome = true` so your application can handle it safely.
* **Smart Backpressure & HTTP `429 Retry-After`:** Automatically honors Central Hub rate-limit headers (`Retry-After`) and retries safe read operations with exponential backoff + jitter.
* **WebSocket Pong Watchdogs & Auto-Reconnect:** Detects half-open TCP/WSS connections via ping/pong watchdogs and transparently reconnects without crashing your process.
* **Edge Guardrail Awareness:** Respects RedRelay's edge safety limits (use paginated ranges `<= 1,000` elements instead of unbounded `-1`, keep `MGET`/`DEL` batches `<= 100` keys, and `SCAN COUNT <= 500`).
* **Full TypeScript Declarations:** Ships with complete `.d.ts` definitions for `RedRelayIORedis`, `RedRelayClient`, pipeline builders, and error types.

---

## 🌐 Direct HTTP / cURL Gateway (Non-Node.js Backends)

Using Python, Go, Rust, PHP, or Edge Workers? Call the Central Hub HTTP Gateway directly with your `jrt_` token:

```bash
curl -X POST "https://redrelay.onrender.com/db/0" \
  -H "Authorization: Bearer YOUR_JRT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '["SET", "hello", "redrelay", "EX", "3600"]'
```

---

## 📄 License

Copyright © 2026 **Chandan Tripathy (RedRelay / `@jackxcreation`)** — All Rights Reserved. Proprietary Use-Only License. Built in India 🇮🇳.