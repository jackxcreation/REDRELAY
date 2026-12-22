<div align="center">

# ðŸ”Œ `redrelay-sdk` â€” Node.js, Real-Time Pub/Sub & Edge Client (`v3.1.0`)

### Zero-Config Persistent TLS WebSocket, Real-Time Pub/Sub, `ioredis` Drop-In & Cloudflare/Vercel Edge Client â€” Powered by a Single `REDRELAY_URI`

[![npm version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Dependencies](https://img.shields.io/badge/Runtime%20Deps-1%20(ws)-00e599?style=for-the-badge)](https://www.npmjs.com/package/redrelay-sdk)
[![TypeScript](https://img.shields.io/badge/TypeScript-Full%20Types-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Edge Ready](https://img.shields.io/badge/Edge-Workers%20%7C%20Vercel%20%7C%20Deno%20%7C%20Bun-f59e0b?style=for-the-badge)](#-cloudflare-workers--vercel-edge-redrelayedgeclient)
[![License](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](#license)

[**ðŸŒ Cloud Console**](https://redrelay.onrender.com/console) Â· [**âš¡ Edge Agent CLI (`redrelay`)**](https://www.npmjs.com/package/redrelay) Â· [**ðŸ Python SDK (`redrelay-py`)**](https://github.com/jackxcreation/REDRELAY/tree/main/redrelay-py) Â· [**ðŸ“¦ GitHub Monorepo**](https://github.com/jackxcreation/REDRELAY)

</div>

---

## ðŸŒŸ Why `redrelay-sdk`?

Replace your existing Redis client in **30 seconds**. `redrelay-sdk` connects your Node.js, TypeScript, or Edge backend to your private **RedRelay Edge Redis Cloud** (running on Android Termux, PC/VPS, Render Cloud, or GitHub Actions Blue-Green Standby) over persistent, auto-pipelined **TLS 1.3 WebSockets** or pure **`fetch()`** using **one environment variable: `REDRELAY_URI`**.

* **1 Runtime Dependency:** Only `ws` for Node.js â€” ultra-lightweight and fast to install.
* **Drop-In `ioredis` API:** Use `RedRelayIORedis` with `get`, `set`, `del`, `mget`, `hset`, `hgetall`, `lpush`, `zadd`, `expire`, `pipeline()`, and `multi().exec()`.
* **Real-Time Redis Pub/Sub (`v3.1.0`):** Full `publish`, `subscribe`, `unsubscribe`, `psubscribe`, `punsubscribe`, `message`/`pmessage` events, and **automatic re-subscribe on reconnect** â€” seamlessly preserved during 1-Click Live Switch.
* **Zero-Dependency Edge Client (`v3.1.0`):** `RedRelayEdgeClient` runs on pure Web `fetch()` for **Cloudflare Workers, Vercel Edge, Deno, and Bun**.
* **Failover-Transparent:** When Central Hub fails over your primary node to a standby node, `redrelay-sdk` automatically reconnects and resumes traffic with **zero `.env` changes**.

---

## ðŸš€ Installation

```bash
npm install redrelay-sdk@latest
```

---

## âš¡ 30-Second Quickstart

### 1. Add ONE line to your `.env` file
Copy your scoped `REDRELAY_URI` from [**redrelay.onrender.com/console**](https://redrelay.onrender.com/console) â†’ **ðŸ”‘ URIs, DBs & Apps**:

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

  // Array args & Hashes
  const batch = await redis.mget(["user:101", "user:102"]);
  await redis.hset("session:42", { role: "admin", edge: "true" });

  // Atomic Transactions (MULTI/EXEC) & Pipelines
  const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
  console.log("Transaction result:", tx);
}

main();
```

---

## ðŸ“¡ Real-Time Redis Pub/Sub (`v3.1.0`)

Subscribe to exact channels or Redis glob patterns (`orders:*`) over persistent WSS. Active subscriptions automatically re-subscribe after any network reconnect and migrate cleanly during 1-Click Live Switch:

```js
const { RedRelayIORedis } = require("redrelay-sdk");

const sub = new RedRelayIORedis();
const pub = new RedRelayIORedis();

sub.on("message", (channel, message) => {
  console.log("[LIVE]", channel, message);
});

sub.on("pmessage", (pattern, channel, message) => {
  console.log("[PATTERN]", pattern, channel, message);
});

await sub.subscribe("chat:general");
await sub.psubscribe("orders:*");

// Publish from Node.js, Python (redrelay-py), Edge, or cURL
await pub.publish("chat:general", JSON.stringify({ user: "jack", text: "Hello live!" }));
await pub.publish("orders:new", "order_987");

// Unsubscribe when done
await sub.unsubscribe("chat:general");
await sub.punsubscribe("orders:*");
```

---

## ðŸŒ Cloudflare Workers / Vercel Edge (`RedRelayEdgeClient`)

`RedRelayEdgeClient` uses only standard Web `fetch()` (no Node.js `ws` or `net` sockets), making it ideal for edge runtimes:

```js
import { RedRelayEdgeClient } from "redrelay-sdk";

export default {
  async fetch(request, env) {
    const redis = new RedRelayEdgeClient(env.REDRELAY_URI);

    const hits = await redis.incr("edge:hits");
    await redis.set("edge:last_seen", new Date().toISOString(), 3600);

    // Cross-publish from Edge HTTP to live Node.js WSS subscribers!
    await redis.publish("edge:events", `Hit #${hits}`);

    return Response.json({ ok: true, hits });
  }
};
```

### TypeScript Usage
```ts
import { RedRelayIORedis, RedRelayClient, RedRelayEdgeClient } from "redrelay-sdk";

const redis = new RedRelayIORedis(process.env.REDRELAY_URI);
await redis.set("feature:dark_mode", "enabled", "EX", 86400);
const val: string | null = await redis.get("feature:dark_mode");
```

---

## ðŸ” Anatomy of `REDRELAY_URI`

```text
redrelay://jrt_9f8a2c...scoped@redrelay.onrender.com/0?node=nd_e629eb&app=ecom_api&consistency=fast&autoPipeline=true
   â”‚              â”‚                      â”‚           â”‚       â”‚            â”‚               â”‚                 â”‚
 Scheme     Scoped HMAC Token        Central Hub    DB 0   Target Node   App Tag     Hot-Cache Mode   Auto-Pipeline
(TLS Only)  (DB & Prefix Bound)       Gateway      (0-31)  Identifier   Telemetry   (<5ms reads)      Batching
```

| URI Component | Description |
| :--- | :--- |
| **`redrelay://`** | Enforces **TLS 1.3 HTTPS/WSS** for all remote hosts (plaintext is blocked by default). |
| **`jrt_...`** | Scoped HMAC-SHA256 token bound to specific logical DBs (`0â€“31`), `readonly`/`readwrite` role, and optional `keyPrefix`. |
| **`/0`** | Target logical Redis database (`0` to `31`). |
| **`node=nd_...`** | Target Edge Node ID. Automatically routes to promoted standby nodes during Auto-Failover. |
| **`app=...`** | Application name tag displayed in Central Hub live telemetry & latency waterfalls. |
| **`consistency=fast`** | *(Optional)* Enables **Sub-5ms Hot-Cache Reads** from the Hub's bounded, write-invalidated LRU cache. |
| **`autoPipeline=true`** | *(Default: on)* Automatically batches concurrent commands issued in the same tick. Set `autoPipeline=false` in the URI (or `autoPipeline: false` in options) to opt out. |

---

## âš¡ Sub-5ms Hot-Cache Reads (`RedRelayClient`)

```js
const { RedRelayClient } = require("redrelay-sdk");

const client = new RedRelayClient(process.env.REDRELAY_URI);
const config = await client.get("app:config", { consistency: "fast" });
```

---

## ðŸ›¡ï¸ Production-Grade Reliability & Safety Features

* **Auto-Pipelining:** Coalesces concurrent commands into multiplexed pipeline frames to minimize RTT overhead.
* **Idempotent Write Safety & `ambiguousOutcome` Handling:** Attaches idempotency keys to write operations; flags `err.ambiguousOutcome = true` if a write's outcome cannot be confirmed before a disconnect.
* **Smart Backpressure & HTTP `429 Retry-After`:** Honors Central Hub rate-limit headers (`Retry-After`) and retries safe reads with exponential backoff + jitter.
* **WebSocket Pong Watchdogs & Auto-Reconnect:** Detects half-open connections, reconnects transparently, and automatically re-subscribes active Pub/Sub channels & patterns.
* **Full TypeScript Declarations:** Ships with complete `.d.ts` definitions for `RedRelayIORedis`, `RedRelayClient`, `RedRelayEdgeClient`, Pub/Sub events, and pipeline builders.

---

## ðŸ§ª Running Tests

```bash
npm test
```

---

## ðŸ“„ License

Copyright Â© 2026 **Chandan Tripathy (RedRelay / `@jackxcreation`)** â€” All Rights Reserved. Proprietary Use-Only License. Built in India ðŸ‡®ðŸ‡³.

