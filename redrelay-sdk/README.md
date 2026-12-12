<div align="center">

# ⚡ redrelay-sdk

### Ultra-Low-Latency Persistent WebSocket & `ioredis`-Compatible Client for RedRelay

**One-Line `.env` `REDRELAY_URI` · Zero Config Boilerplate · Auto-Pipelining · `<5ms` Hot-Cache Reads · Built-In TypeScript Types**

[![npm version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=00e599&label=redrelay-sdk)](https://www.npmjs.com/package/redrelay-sdk)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-38bdf8?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Types%20Included-a78bfa?style=for-the-badge&logo=typescript&logoColor=white)](types/index.d.ts)
[![Dependencies](https://img.shields.io/badge/Runtime%20Deps-1%20(ws)-f59e0b?style=for-the-badge)](package.json)
[![License: MIT](https://img.shields.io/badge/License-Proprietary%20(Use%20Only)-ff3b5c?style=for-the-badge)](LICENSE)

[**Cloud Console**](https://redrelay.onrender.com) · [**30-Second Quickstart**](#-30-second-quickstart) · [**Unified URI**](#-single-env-redrelay_uri-format) · [**API Reference**](#-api-reference) · [**Production Patterns**](#-production-patterns) · [**Benchmark**](#-real-e2e-benchmark)

</div>

---

## Why `redrelay-sdk`?

Connecting cloud backends (Render, Vercel, Railway, VPS, or local servers) to your self-hosted **RedRelay** Android Termux or PC Redis nodes should feel just like talking to local Redis—without managing 5 separate `.env` variables or opening firewall ports.

* **Zero `.env` Clutter:** Pack your token, Hub host, DB index (`0–31`), Node ID, and tuning flags into **one single `REDRELAY_URI`**.
* **Persistent Multiplexed WebSocket:** Eliminates per-request TLS handshake overhead with automatic jittered reconnection, heartbeat watchdogs, and Hub graceful-drain handling.
* **Microtask Auto-Pipelining:** Concurrent same-tick commands can automatically batch into a single round-trip frame (`autoPipeline: true`).
* **Sub-5ms Opt-In Hot Cache (`consistency: "fast"`):** Serve read-heavy `GET` keys straight from the Central Hub's bounded, write-invalidated LRU cache.
* **Drop-In `ioredis`-Style Ergonomics:** Supports standard `get`, `set`, `setex`, `mget` (including array args), `hset`/`hgetall`, `pipeline()`, `multi()`, and `EventEmitter` events—plus a low-level `RedRelayClient` with per-command `AbortSignal`, idempotency keys, and stage-by-stage latency telemetry.

---

## 🚀 30-Second Quickstart

### 1. Install

```bash
npm install redrelay-sdk
```

### 2. Add ONE Line to `.env`

Generate a scoped token in the [**RedRelay Cloud Console**](https://redrelay.onrender.com) (**URIs, DBs & Apps → + Create Token**) and click **Copy `.env` Line**:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_api
```

### 3. Connect With Zero Config Arguments

Create one shared singleton module (e.g. `config/redis.js`) so your entire backend reuses a single warm WebSocket connection:

```js
// config/redis.js
const { RedRelayIORedis } = require("redrelay-sdk");

// Automatically reads process.env.REDRELAY_URI (token + DB + Hub + Node ID included!)
const redis = new RedRelayIORedis();

module.exports = redis;
```

Use it anywhere in your routes or services:

```js
const redis = require("./config/redis");

await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
const user = JSON.parse(await redis.get("user:101"));

// Array arguments work just like ioredis
const values = await redis.mget(["user:101", "user:102"]);

// Hash objects
await redis.hset("cart:101", { item: "USB-C Cable", qty: "2" });
const cart = await redis.hgetall("cart:101");
```

---

## 🔗 Single `.env` `REDRELAY_URI` Format

```text
redrelay://<token>@<hub_host>/<db>?node=<nodeId>&app=<name>&consistency=strong&autoPipeline=true&timeoutMs=3000
```

| Component / Query Param | Default | Description |
| :--- | :--- | :--- |
| `<token>` | *(required)* | Scoped `jrt_...` token (or `default:<token>` format) generated in the Cloud Console |
| `<hub_host>` | `redrelay.onrender.com` | Unified RedRelay Central Hub host |
| `/<db>` | `0` | Target Redis logical database (`0`–`31`) |
| `node` | *(auto)* | Target edge node ID (`nd_...`) for explicit `/v1/:nodeId/db/:db` routing |
| `app` | `app` | Display label shown live in the Console's **Connected Apps** tab |
| `consistency` | `strong` | `"strong"` (always hits edge Redis) or `"fast"` (opt-in Hub `<5ms` hot cache on `GET`) |
| `autoPipeline` | `false` | Set `true` to coalesce concurrent same-tick commands into 1 WebSocket pipeline frame |
| `timeoutMs` | `3000` | Default per-command timeout in milliseconds (min `200`) |

> **TLS-First Security:** Remote `http://` and `ws://` URIs are rejected by default to prevent accidental credential leaks. Plaintext is only permitted for `localhost` / `127.0.0.1` / `::1` (or with `{ allowInsecure: true }` in local tests).

---

## 🛠 API Reference

`redrelay-sdk` ships two complementary clients—pick the one that fits your codebase:

### 1. `RedRelayIORedis` (High-Level `ioredis`-Style Adapter)

Extends Node's `EventEmitter` (`connect`, `ready`, `error`, `close`) and auto-connects lazily on your first command.

```js
const { RedRelayIORedis } = require("redrelay-sdk");

// Option A: Zero-config (reads process.env.REDRELAY_URI)
const redis = new RedRelayIORedis();

// Option B: Pass URI string + optional runtime overrides
const redis = new RedRelayIORedis(process.env.REDRELAY_URI, {
  autoPipeline: true,
  consistency: "fast"
});

// Option C: Explicit options object (url defaults to [https://redrelay.onrender.com](https://redrelay.onrender.com))
const redis = new RedRelayIORedis({
  token: process.env.REDRELAY_TOKEN,
  db: 1,
  app: "checkout-service"
});
```

#### Pipelines & Atomic Transactions (`MULTI / EXEC`)

Returns standard `ioredis`-style `[err, result]` tuples:

```js
// Non-atomic pipeline (1 round-trip)
const pipeRes = await redis.pipeline()
  .incr("visits:home")
  .setex("banner:promo", 300, "FLAT20")
  .get("user:101")
  .exec();
// -> [[null, 42], [null, "OK"], [null, "..."]]

// Atomic transaction (MULTI / EXEC)
const txRes = await redis.multi()
  .set("order:501", "paid", "EX", 86400)
  .incrby("revenue:today", 499)
  .exec();
```

---

### 2. `RedRelayClient` (Full-Control Client With Per-Call Options & Telemetry)

Use `RedRelayClient` when you need per-request `consistency`, `idempotencyKey`, `AbortSignal` cancellation, short-lived WebSocket tickets, or detailed latency breakdowns.

```js
const { RedRelayClient } = require("redrelay-sdk");

const client = new RedRelayClient(process.env.REDRELAY_URI);
await client.connect(); // or await client.connectWithTicket()

// 1. Sub-5ms Hot Cache Read (Hub RAM LRU, auto-invalidated on writes)
const cachedProduct = await client.get("product:sku_42", { consistency: "fast" });

// 2. Idempotent Write (safe against network retries; blocks double execution)
const res = await client.cmd(["INCRBY", "wallet:user_9", "100"], {
  idempotencyKey: "order_9912_credit",
  correlationId: "req_trace_4821",
  timeoutMs: 4000
});
console.log(res.result, res.timings);

// 3. Abortable Request (cancels queued work on the edge node too)
const ctrl = new AbortController();
setTimeout(() => ctrl.abort(), 1200);
await client.get("heavy:report", { signal: ctrl.signal });
```

### 3. URI Utility Exports

```js
const { parseRedRelayUri, buildRedRelayUri, maskRedRelayUri } = require("redrelay-sdk");

const parsed = parseRedRelayUri(process.env.REDRELAY_URI);
const safeForLogs = maskRedRelayUri(process.env.REDRELAY_URI);
// -> "redrelay://jrt_a9f3e8••••@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_api"
```

---

## 🎯 Production Patterns

### Built-In Stage-By-Stage Latency Telemetry

Every command records real End-to-End, Hub, Network, Agent, and Local Redis timings—no fake `0ms` samples on disconnects:

```js
const stats = redis.getLatencyMetrics();
console.log(stats);
/*
{
  connected: true,
  totalRequests: 120,
  successCount: 120,
  fastCacheHits: 44,
  retriedReads: 1,
  e2e_rtt_ms: { avg: 48.2, p50: 41.5, p95: 89.0, p99: 112.4, max: 134.1 },
  redis_ms:   { avg: 0.42, p50: 0.35, p95: 0.88 }
}
*/
```

### Smart Reconnection & Auth Error Handling
* **Automatic Backoff & Drain Support:** Reconnects cleanly on transient network drops and honors Hub `{ type: "reconnect", afterMs }` deploy drain hints to prevent reconnect storms.
* **No Infinite Auth Loops:** Immediately stops reconnecting on permanent `401` / `403` / `4401` / `4410` revocation errors so your backend never trips IP rate limits, while smoothly reconnecting on non-fatal `4408` role/admin refreshes.
* **Safe Read-Only Retry:** Enabled by default (`retryReads: true`)—performs at most 1 automatic retry strictly for safe read-only commands (`GET`, `MGET`, `HGET`, `PING`, etc.), never for writes.

### Graceful Shutdown (Express / Render / Docker)

```js
process.on("SIGTERM", async () => {
  await redis.quit();
  process.exit(0);
});
```

---

## 📋 Command Support & Edge Guardrails

| Category | Supported Methods |
| :--- | :--- |
| **Strings & Keys** | `ping`, `get`, `getdel`, `set`, `setex`, `psetex`, `setnx`, `mget`, `mset`, `del`, `unlink`, `exists`, `expire`, `ttl`, `pttl`, `persist`, `incr`, `incrby`, `decr` |
| **Hashes** | `hget`, `hmget`, `hset` (field/value or object), `hgetall`, `hincrby`, `hincrbyfloat`, `hlen`, `hdel` |
| **Lists** | `lpush`, `rpush`, `lpop`, `rpop`, `llen`, `lrange` |
| **Sets & Sorted Sets** | `sadd`, `srem`, `scard`, `sismember`, `smembers`, `zadd`, `zrem`, `zcard`, `zscore`, `zrange` |
| **Batching & Raw** | `pipeline()`, `multi()`, `call(cmd, ...args)` |

> **Edge Safety Guardrails (Intentional):**
> * **Pagination Required:** Unbounded negative ranges like `LRANGE key 0 -1` or `ZRANGE key 0 -1` are blocked at the gateway to protect mobile/edge uplinks—use explicit bounds (`<= 1,000` elements per call, e.g. `lrange("feed", 0, 99)`). Multi-key calls (`MGET`/`DEL`) cap at `100` keys per call, and `SCAN COUNT` caps at `500`.
> * **Disabled Edge Features:** Blocking commands (`BLPOP`/`BRPOP`), Redis Pub/Sub, and Lua scripts (`EVAL`/`EVALSHA`) are intentionally disabled on edge nodes for thermal and uplink stability (libraries like BullMQ or Socket.IO Redis adapter are not supported).

---

## 📊 Real E2E Benchmark

Measure true end-to-end performance from your machine or cloud server (`App → Render Hub → Edge Agent → Local Redis → App`) using the bundled benchmark script:

```bash
# Quick E2E benchmark (warm WS GET/SET, Auto-Pipeline & Fast Cache comparison)
REDRELAY_URI="redrelay://jrt_your_token@redrelay.onrender.com/0" npx --package=redrelay-sdk node node_modules/redrelay-sdk/benchmark.js

# Or inside the redrelay-sdk folder:
REDRELAY_URI="redrelay://jrt_your_token@redrelay.onrender.com/0" npm run bench
```

Add `--full` for extended concurrency stress testing.

---

## ⚙️ All Client Options (`RedRelayClientOptions`)

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `uri` | `string` | `process.env.REDRELAY_URI` | Unified `redrelay://` connection URI |
| `url` | `string` | `https://redrelay.onrender.com` | Central Hub URL (optional when using `uri` or default Hub) |
| `token` | `string` | — | Scoped `jrt_...` token (optional when embedded in `uri`) |
| `nodeId` | `string` | — | Explicit node routing ID (`nd_...`) |
| `db` | `number` | `0` | Redis DB index (`0`–`31`) |
| `app` | `string` | `"app"` | Application name displayed in the Cloud Console |
| `consistency` | `"strong" \| "fast"` | `"strong"` | Default read consistency mode |
| `autoPipeline` | `boolean` | `false` | Coalesce same-tick commands into a single WS pipeline |
| `retryReads` | `boolean` | `true` | Single safe retry for transient read-only failures |
| `useTicketAuth` | `boolean` | `false` | Exchange Bearer token for a 30s single-use WS ticket before upgrade |
| `timeoutMs` | `number` | `3000` | Default command timeout (ms) |
| `maxPending` | `number` | `64` | Max concurrent in-flight requests per socket |
| `pingIntervalMs` | `number` | `10000` | Client WebSocket keepalive interval (ms) |

---

## 📄 License

Copyright © 2026 Chandan Tripathy ([RedRelay](https://github.com/jackxcreation/REDRELAY)) — All Rights Reserved. Personal/internal use only; modification & resale prohibited.