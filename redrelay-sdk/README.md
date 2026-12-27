<div align="center">

# 🔌 `redrelay-sdk` — Node.js, Direct WSS, Pub/Sub & Edge Client (`v3.2.0`)

### Persistent TLS WebSocket, Real-Time Pub/Sub, `ioredis`-Compatible API & Cloudflare/Vercel Edge Client — Powered by a Single `REDRELAY_URI`

[![npm version](https://img.shields.io/npm/v/redrelay-sdk?style=for-the-badge&color=38bdf8&logo=npm)](https://www.npmjs.com/package/redrelay-sdk)
[![Dependencies](https://img.shields.io/badge/Runtime%20Deps-1%20(ws)-00e599?style=for-the-badge)](https://www.npmjs.com/package/redrelay-sdk)
[![TypeScript](https://img.shields.io/badge/TypeScript-Full%20Types-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-a78bfa?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![Edge Ready](https://img.shields.io/badge/Edge-Workers%20%7C%20Vercel%20%7C%20Deno%20%7C%20Bun-f59e0b?style=for-the-badge)](#-cloudflare-workers--vercel-edge-redrelayedgeclient)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](#-license)

[**🌐 Cloud Console**](https://redrelay.onrender.com/console) · [**⚡ Edge Agent CLI (`redrelay`)**](https://www.npmjs.com/package/redrelay) · [**🐍 Python SDK (`redrelay-py`)**](https://github.com/jackxcreation/REDRELAY/tree/main/redrelay-py) · [**📦 GitHub Monorepo**](https://github.com/jackxcreation/REDRELAY)

</div>

> **Version note:** This README documents source version **`v3.2.0`** (the `version` in this package's `package.json`). The npm badge above shows the latest version actually published to npm, which may lag the source version until the next publish.

---

## 🌟 Why `redrelay-sdk`?

Connect your Node.js, TypeScript, or Edge backend to your private **RedRelay Edge Redis Cloud** — your Redis node running on Android Termux, a PC/VPS, or Render Cloud — over a persistent, auto-pipelined **TLS WebSocket (`wss://`)** or pure **`fetch()`**, using **one environment variable: `REDRELAY_URI`**. No inbound ports need to be opened on your device.

> ⚠️ **Do not run a 24×7 Redis node on GitHub Actions.** GitHub Actions is a CI service, not a hosting platform; long-running nodes there violate its terms and accounts have been banned for it. Run your node on Termux/a spare phone, a PC/VPS, or Render instead.

* **⚡ Smart Hybrid Direct Routing (`RedRelayPeerServer`, `v3.2.0`):** Attach `/redrelay-peer` to your existing Node.js `http.Server` so your Edge Node connects **directly** over authenticated `wss://` using short-lived (30s) Ed25519 JWT grants (one-time `jti` replay protection, multiplexed per-command `db` framing) — with automatic **3-second fallback** to the Hub Relay if direct connect fails or drops.
* **1 Runtime Dependency:** Only `ws` for the Node.js WebSocket client — lightweight and fast to install. The Edge client has **zero** dependencies (pure Web `fetch()`).
* **`ioredis`-Compatible API:** Use `RedRelayIORedis` with familiar methods — strings, hashes, lists, sets, sorted sets, `pipeline()`, and `multi().exec()` (full table below). It covers the common command surface, not 100% of `ioredis` (no Cluster mode); `call()` is the escape hatch for anything else the Hub allows.
* **Real-Time Redis Pub/Sub (since `v3.1.0`):** `publish`, `subscribe`, `unsubscribe`, `psubscribe`, `punsubscribe`, `message`/`pmessage` events, and **automatic re-subscribe on reconnect**.
* **Zero-Dependency Edge Client (since `v3.1.0`):** `RedRelayEdgeClient` runs on pure Web `fetch()` for **Cloudflare Workers, Vercel Edge, Deno, and Bun**.
* **Failover-Friendly:** When the Central Hub promotes a standby node, the SDK reconnects automatically and re-subscribes your Pub/Sub channels — no `.env` change needed. (In-flight writes at the exact moment of a disconnect can still be ambiguous; see [error semantics](#-reliability-retries--error-semantics).)

---

## 🚀 Installation

```bash
npm install redrelay-sdk@latest
```

Requires **Node.js >= 20** for the WebSocket client. The package is CommonJS; named ESM imports work through Node/bundler interop, and the Edge entry point is bundler-friendly for Workers/Vercel.

**Package entry points** (from `package.json` `exports`):

| Import | What you get |
| :--- | :--- |
| `redrelay-sdk` | Everything: `RedRelayClient`, `RedRelayIORedis`, `RedRelayEdgeClient`, `RedRelayPeerServer`, `SDK_VERSION`, `DEFAULT_CENTRAL_HUB_URL`, `parseRedRelayUri`, `buildRedRelayUri`, `maskRedRelayUri` |
| `redrelay-sdk/edge` | `RedRelayEdgeClient` only (no `ws` pulled in — use this on Edge runtimes) |
| `redrelay-sdk/package.json` | Package metadata |

---

## ⚡ 30-Second Quickstart

### 1. Add ONE line to your `.env` file

Copy your scoped `REDRELAY_URI` from [**redrelay.onrender.com/console**](https://redrelay.onrender.com/console) → **🔑 URIs, DBs & Apps**:

```env
REDRELAY_URI=redrelay://jrt_a9f3e8...41bc@redrelay.onrender.com/0?node=nd_84a1f0&app=ecom_backend
```

### 2. Connect with `RedRelayIORedis` (`ioredis`-Style API)

`RedRelayIORedis` connects lazily on the first command and reads `process.env.REDRELAY_URI` automatically when no argument is passed:

```js
const { RedRelayIORedis } = require("redrelay-sdk");

// Automatically reads process.env.REDRELAY_URI (token + DB + Hub + Node ID included!)
const redis = new RedRelayIORedis();

async function main() {
  // Strings & TTL
  await redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);
  const user = JSON.parse(await redis.get("user:101"));

  // Array args & Hashes (hgetall returns an object, like ioredis)
  const batch = await redis.mget(["user:101", "user:102"]);
  await redis.hset("session:42", { role: "admin", edge: "true" });
  const session = await redis.hgetall("session:42"); // { role: "admin", edge: "true" }

  // Pipeline (non-atomic) — exec() returns ioredis-style [error, result] pairs
  const pipeResults = await redis.pipeline()
    .set("cart:9", "3", "EX", 600)
    .incr("visits:today")
    .get("cart:9")
    .exec();
  // [[null, "OK"], [null, 42], [null, "3"]]

  // Atomic transaction (MULTI/EXEC)
  const tx = await redis.multi().incr("orders:today").setex("lock:9", 30, "1").exec();
  console.log("Transaction result:", tx);

  await redis.quit(); // or redis.disconnect()
}

main();
```

### Constructor forms

All three clients accept a URI string, an options object, or nothing (falling back to `process.env.REDRELAY_URI`):

```js
const { RedRelayIORedis, RedRelayClient, RedRelayEdgeClient } = require("redrelay-sdk");

const a = new RedRelayIORedis();                                   // env REDRELAY_URI
const b = new RedRelayIORedis(process.env.REDRELAY_URI);           // URI string
const c = new RedRelayIORedis({ uri: process.env.REDRELAY_URI, app: "ecom_api" });
const d = new RedRelayIORedis({ token: "jrt_...", nodeId: "nd_84a1f0", db: 0, app: "ecom_api" });
const e = new RedRelayIORedis(process.env.REDRELAY_URI, { timeoutMs: 5000 }); // URI + extra options

// Wrap an existing low-level client (share one WebSocket):
const client = new RedRelayClient(process.env.REDRELAY_URI);
const f = new RedRelayIORedis(client);
console.log(f.client === client); // true
```

> **Important difference:** `RedRelayIORedis` auto-connects on first use. The low-level `RedRelayClient` does **not** — call `await client.connect()` first, or commands reject with `RedRelayClient is disconnected`.

---

## 🧩 `RedRelayIORedis` Command Reference

Every method returns a Promise. Array arguments are flattened (`redis.del(["a", "b"])` and `redis.del("a", "b")` both work); `null`/`undefined` arguments become `""` instead of shifting positions.

| Group | Methods |
| :--- | :--- |
| Connection | `ping()`, `quit()` → `"OK"`, `disconnect()`, `getLatencyMetrics()`, `.client` (underlying `RedRelayClient`) |
| Strings | `get`, `getdel`, `set(key, val, ...extra)` (e.g. `"EX", 3600`, `"NX"`), `setex`, `psetex`, `setnx`, `mget`, `mset(obj)` or `mset(k1, v1, k2, v2)` |
| Keys / TTL | `del`, `unlink`, `exists`, `expire`, `ttl`, `pttl`, `persist` |
| Counters | `incr`, `incrby`, `decr` |
| Hashes | `hget`, `hmget`, `hset(key, {field: val})` or `hset(key, field, val)`, `hincrby`, `hincrbyfloat`, `hgetall` (→ object), `hlen`, `hdel` |
| Lists | `lpush`, `rpush`, `lpop`, `rpop`, `llen`, `lrange` |
| Sets | `sadd`, `srem`, `scard`, `sismember`, `smembers` |
| Sorted sets | `zadd(key, score, member, ...)`, `zrem`, `zcard`, `zscore`, `zrange(key, start, stop, ...rest)` (e.g. `"WITHSCORES"`) |
| Pub/Sub | `publish`, `subscribe`, `unsubscribe`, `psubscribe`, `punsubscribe` |
| Batching | `pipeline()`, `multi()` — chainable builders, `.exec()` to run |
| Escape hatch | `call(cmd, ...args)` — send any command the Hub permits |

```js
// call() for anything without a dedicated helper:
const members = await redis.call("ZREVRANGE", "leaderboard", 0, 9, "WITHSCORES");
const type = await redis.call("TYPE", "user:101");
```

### Pipeline / Multi builder

`pipeline()` (non-atomic) and `multi()` (atomic MULTI/EXEC) return a chainable builder with: `call`, `get`, `set`, `setex`, `del`, `unlink`, `incr`, `incrby`, `decr`, `expire`, `hget`, `hset(key, field, val)`, `hincrby`, `ttl`, `pttl`, `persist`, `exists`, `type`, `mget`, `hdel`, `hgetall`, `hlen`, `lpush`, `rpush`, `lrange`, `llen`, `sadd`, `srem`, `smembers`, `scard`, `zadd`, `zrange`, `zrem`, `zcard`.

```js
const results = await redis.pipeline()
  .call("ZREVRANGE", "leaderboard", 0, 4)   // generic command inside a pipeline
  .hgetall("session:42")                    // converted to an object in the results
  .exec();
// [[null, [...members]], [null, { role: "admin", edge: "true" }]]
```

Notes: `exec()` drains the builder queue (calling it twice never re-sends commands; an empty builder resolves to `[]`), and per-command failures come back as `[Error, null]` pairs instead of rejecting the whole batch.

### Events

`RedRelayIORedis` is an `EventEmitter` (`on` / `once` / `off` / `removeListener`):

```js
redis.on("connect", () => console.log("connected"));
redis.on("ready", () => console.log("ready"));
redis.on("close", () => console.log("closed"));
redis.on("error", (err) => console.error("connect error", err));
redis.on("notice", (n) => console.log("Hub notice:", n.message));       // { nodeId, message, ts }
redis.on("revoked", (r) => console.warn("token revoked:", r.reason));
redis.on("disconnected", (d) => console.warn("disconnected by Hub:", d.reason));
redis.on("message", (channel, message) => { /* Pub/Sub */ });
redis.on("pmessage", (pattern, channel, message) => { /* pattern Pub/Sub */ });
```

---

## 📡 Real-Time Redis Pub/Sub (since `v3.1.0`)

Subscribe to exact channels or Redis glob patterns (`orders:*`) over the persistent WSS connection. Active subscriptions automatically re-subscribe after any network reconnect. Use a **separate client instance** for subscribing vs publishing, as with regular Redis clients:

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

await sub.subscribe("chat:general");       // -> { channels: [...], count: n }
await sub.psubscribe("orders:*");          // -> { patterns: [...], count: n }

// Publish from Node.js, Python (redrelay-py), Edge, or cURL
await pub.publish("chat:general", JSON.stringify({ user: "jack", text: "Hello live!" }));
await pub.publish("orders:new", "order_987");   // matches the orders:* pattern above

// Unsubscribe specific channels/patterns, or call with no arguments to drop all of them
await sub.unsubscribe("chat:general");
await sub.punsubscribe("orders:*");
// await sub.unsubscribe();   // all channels
// await sub.punsubscribe();  // all patterns
```

The same `publish` / `subscribe` / `unsubscribe` / `psubscribe` / `punsubscribe` methods exist on the low-level `RedRelayClient`, which additionally emits a generic `pubsub` event (`{ channel, message, ts }` or `{ pattern, channel, message, ts }`) plus `notice`, `revoked`, and `disconnected` events via `client.on(...)` / `client.off(...)`. The most recent Hub notice is also kept on `client.lastNotice`.

> The Edge client can **publish** over HTTP but cannot subscribe — subscriptions need the persistent WebSocket client.

---

## 🔧 Low-Level `RedRelayClient` (WebSocket)

For full control — per-command timeouts, `AbortSignal` cancellation, correlation IDs, idempotency keys, consistency mode, raw result envelopes, and latency metrics:

```js
const { RedRelayClient } = require("redrelay-sdk");

const client = new RedRelayClient(process.env.REDRELAY_URI);
await client.connect();              // required — this client does not auto-connect

await client.set("app:config", "v2", 3600);        // set(key, val, exSec)
const val = await client.get("app:config");
await client.mset({ "a:1": "x", "a:2": "y" });     // object form
const many = await client.mget("a:1", "a:2");
await client.del("a:1", "a:2");
console.log(await client.ping(), await client.incr("hits"), await client.ttl("app:config"));
```

Helpers: `ping`, `get`, `set(key, val, exSec?)`, `del`, `mget`, `mset(obj)`, `expire`, `ttl`, `incr`, `decr`, `exists`, `publish`, `subscribe`, `unsubscribe`, `psubscribe`, `punsubscribe`. Each returns just the Redis result. Variadic helpers (`del`, `mget`, `exists`, subscribe family) accept a trailing options object.

### `cmd()` / `pipeline()` / `multi()` — raw envelopes

```js
// cmd() resolves to an envelope, not just the result:
const res = await client.cmd(["GET", "app:config"]);
console.log(res.result, res.cached, res.correlationId, res.timings);
// timings: { sdk_serialize_ms, e2e_rtt_ms, hub_processing_ms, hub_agent_rtt_ms,
//            agent_queue_wait_ms, agent_processing_ms, redis_ms }

// pipeline() = non-atomic batch, multi() = atomic MULTI/EXEC.
// Both take an array of command arrays and resolve to an envelope with .results:
const pipe = await client.pipeline([["SET", "k1", "v1"], ["GET", "k1"], ["INCR", "hits"]]);
console.log(pipe.results); // ["OK", "v1", 43]

const tx = await client.multi([["INCR", "orders:today"], ["SET", "lock:9", "1", "EX", "30"]]);
console.log(tx.results, tx.succeeded, tx.failed, tx.partialFailure);
```

### Per-command options (`ExecOptions`)

`cmd`, `pipeline`, `multi`, and the helpers accept either a timeout number or an options object:

```js
await client.cmd(["GET", "app:config"], 5000);                       // timeoutMs shorthand
await client.get("app:config", { consistency: "fast" });             // hot-cache read (see below)
await client.cmd(["SET", "order:987", "created"], {
  timeoutMs: 5000,
  correlationId: "checkout-987",          // echoed back on result/errors for tracing
  idempotencyKey: "order-987-create",     // Hub dedupes replays of this write
  retryIdempotentWrites: true             // allow ONE automatic retry if the connection drops
});

// AbortSignal cancellation (best-effort cancel to the Hub — NOT a rollback;
// a write may already have committed):
const ac = new AbortController();
const p = client.cmd(["GET", "slow:key"], { signal: ac.signal });
ac.abort(); // p rejects with statusCode 499
```

### Fast-consistency (hot-cache) reads

With `consistency: "fast"` — per command, per client, or `consistency=fast` in the URI — reads may be served from the Hub's bounded, write-invalidated hot cache instead of round-tripping to your node. That can be much faster, but it is a cache: latency and freshness depend on the Hub and your node, so don't treat any specific millisecond figure as guaranteed. Default consistency is `"strong"` (always read from the node).

```js
const client = new RedRelayClient({ uri: process.env.REDRELAY_URI, consistency: "fast" });
await client.connect();
const config = await client.get("app:config");                        // fast (client default)
const fresh = await client.get("app:config", { consistency: "strong" }); // force node read
```

### Ticket authentication

Instead of sending the long-lived token in the WebSocket handshake header, the client can exchange it for a short-lived WS ticket (`POST /api/v1/ws-ticket`) and connect with that:

```js
const client = new RedRelayClient({ uri: process.env.REDRELAY_URI, useTicketAuth: true });
await client.connect();              // fetches a ticket first, then connects

// Or manually:
const ticket = await client.fetchWsTicket();
await client.connectWithTicket();
```

### Latency metrics

```js
const m = client.getLatencyMetrics();   // also: redis.getLatencyMetrics() on RedRelayIORedis
console.log(m.connectionState, m.connect_ms, m.cold_start_ms);
console.log(m.totalRequests, m.successCount, m.errorCount, m.errorRatePct);
console.log(m.e2e_rtt_ms);              // { count, avg, p50, p95, p99, max } or null
console.log(m.hub_processing_ms, m.hub_agent_rtt_ms, m.redis_ms, m.byOp);
console.log(m.retriedReads, m.retriedWrites, m.fastCacheHits, m.reconnectCount);

client.resetMetrics();                  // zero all counters/samples
client.close();                         // stop reconnects, reject pending, close socket
```

Metrics also track `timeoutCount`, `disconnectedCount`, `backpressureCount`, `cancelledCount`, `timeoutRatePct`, `warm_e2e_rtt_ms`, `sdk_serialize_ms`, `agent_queue_wait_ms`, and `agent_processing_ms`.

---

## ⚙️ Client Options

`RedRelayClient` / `RedRelayIORedis` options (all optional if `REDRELAY_URI` is set):

| Option | Default | Description |
| :--- | :--- | :--- |
| `uri` | env `REDRELAY_URI` | Full `redrelay://...` connection URI |
| `url` | from URI, else env `REDRELAY_URL`, else `https://redrelay.onrender.com` | Hub base URL (or a `redrelay://` URI) |
| `token` | from URI | Scoped `jrt_...` token |
| `nodeId` | from URI | Target Edge Node ID |
| `useTicketAuth` | `false` | Exchange the token for a short-lived WS ticket before connecting |
| `db` | from URI, else `0` | Logical DB, integer **0–31** (anything else throws `RangeError`) |
| `app` | `"app"` | App tag for Hub telemetry (sanitized to `[a-zA-Z0-9_-]`, max 24 chars) |
| `timeoutMs` | `3000` | Default per-command timeout (`pipeline`/`multi` default to `8000`) |
| `maxPending` | `64` | Max in-flight requests; beyond this, commands reject with `429` backpressure |
| `maxBufferedBytes` | `2 MiB` | Max WebSocket send-buffer bytes before `429` backpressure |
| `consistency` | `"strong"` | `"fast"` enables hot-cache reads by default |
| `retryReads` | `true` | One automatic retry (after reconnect) for safe read-only commands on transient disconnects |
| `autoPipeline` | `true` | Batch same-tick commands into one pipeline frame (see below) |
| `allowInsecure` | `false` | Allow plaintext `http://`/`ws://` to remote hosts (testing only) |
| `pingIntervalMs` | `10000` | Heartbeat interval; 2 missed pongs = socket terminated and reconnected |

### Auto-pipelining

On by default: commands issued in the same tick are coalesced into a single pipeline frame (microtask batching, up to 50 commands per frame, grouped by timeout + consistency), cutting round-trips for parallel calls like `Promise.all([redis.get(a), redis.get(b), redis.get(c)])`. A lone command is sent as-is. Auto-pipelining is automatically bypassed for Pub/Sub control commands, `consistency: "fast"` reads, commands with an `idempotencyKey`, and commands with an `AbortSignal`. Opt out with `autoPipeline: false` in options or `autoPipeline=false` in the URI.

### Environment variables

| Variable | Used by | Description |
| :--- | :--- | :--- |
| `REDRELAY_URI` | all clients | Zero-config connection URI fallback |
| `REDRELAY_URL` | `RedRelayClient` | Hub base URL fallback when no URI/URL is given |
| `REDRELAY_ALLOW_INSECURE_HTTP=1` | URI parsing | Allow plaintext `http://`/`ws://` to remote hosts (testing only) |

---

## 🌐 Cloudflare Workers / Vercel Edge (`RedRelayEdgeClient`)

`RedRelayEdgeClient` uses only standard Web `fetch()` (no Node.js `ws` or `net` sockets), making it ideal for edge runtimes. Import it from `redrelay-sdk/edge` so no Node-only code is bundled:

```js
import { RedRelayEdgeClient } from "redrelay-sdk/edge";

export default {
  async fetch(request, env) {
    const redis = new RedRelayEdgeClient(env.REDRELAY_URI);

    const hits = await redis.incr("edge:hits");
    await redis.set("edge:last_seen", new Date().toISOString(), 3600); // set(key, val, exSec)

    // Cross-publish from Edge HTTP to live Node.js WSS subscribers!
    await redis.publish("edge:events", `Hit #${hits}`);

    return Response.json({ ok: true, hits });
  }
};
```

Edge helpers: `ping`, `get`, `set(key, val, exSec?)`, `del`, `incr`, `decr`, `expire`, `ttl`, `hget`, `hset(key, field, val)`, `hgetall` (→ object), `publish`. Everything else goes through `cmd()` / `pipeline()` / `multi()`:

```js
const redis = new RedRelayEdgeClient({ uri: env.REDRELAY_URI, app: "edge_api", timeoutMs: 4000 });

const val = await redis.cmd(["ZREVRANGE", "leaderboard", "0", "9"]);   // any command, raw result
const results = await redis.pipeline([["SET", "k1", "v1"], ["GET", "k1"]]); // -> results array
const tx = await redis.multi([["INCR", "orders:today"], ["GET", "orders:today"]]); // atomic
const alsoAtomic = await redis.pipeline([["INCR", "x"]], { atomic: true });

// Per-call options: timeoutMs, signal, consistency, idempotencyKey
await redis.set("order:987", "created", { idempotencyKey: "order-987-create" });
await redis.get("app:config", { consistency: "fast" });
```

Edge client notes:

* Constructor accepts a URI string, `{ uri }`, or `{ token, nodeId, db, app, ... }`; falls back to `process.env.REDRELAY_URI` where `process` exists. A token is required. `db` must be an integer 0–31.
* `app` defaults to `"edge"` (sanitized, max 24 chars); `consistency` defaults to `"strong"`.
* Default timeout `4000` ms, clamped to 500–15000 ms at construction; per-call `timeoutMs` is clamped to 100–30000 ms. Timeouts reject with `statusCode: 504`, `code: "ETIMEDOUT"`. Other failures reject with the Hub's error message and `statusCode`.
* Inject a custom fetch implementation with `{ fetch: myFetch }` (useful for testing or non-standard runtimes). Throws at construction if no global `fetch()` is available.
* No subscribe support (HTTP request/response only) — `publish` works and reaches WSS subscribers.

---

## 🔍 Anatomy of `REDRELAY_URI`

```text
redrelay://jrt_9f8a2c...scoped@redrelay.onrender.com/0?node=nd_e629eb&app=ecom_api&consistency=fast&autoPipeline=true
   │              │                      │           │       │            │               │                 │
 Scheme     Scoped Token           Central Hub    DB 0   Target Node   App Tag     Hot-Cache Mode   Auto-Pipeline
(TLS)       (DB & Prefix Bound)      Gateway      (0-31)  Identifier   Telemetry                     Batching
```

| URI Component | Description |
| :--- | :--- |
| **`redrelay://`** | TLS connection (`https://`/`wss://`) to the Hub. Also accepted: `redrelays://`, `https://`, `http://`, `wss://`, `ws://`. Plaintext `http://`/`ws://` to a **remote** host is blocked unless `allowInsecure: true` (or `REDRELAY_ALLOW_INSECURE_HTTP=1`); `localhost`/`127.0.0.1`/`::1` are always allowed for local Hub testing. |
| **`jrt_...`** | Scoped token bound to specific logical DBs (`0–31`), a `readonly`/`readwrite` role, and an optional key prefix. The `default:<token>@` form (username `default`, token as password) is also accepted. |
| **`/0`** | Target logical Redis database (`0` to `31`; out-of-range throws). Also accepted: `/db/2`, `/v1/<nodeId>/db/3`, or `?db=2`. |
| **`node=nd_...`** | Target Edge Node ID (`nodeId=` also accepted). |
| **`app=...`** | Application name tag shown in Central Hub telemetry. |
| **`consistency=fast`** | *(Optional)* Hot-cache reads by default. Anything else means `strong`. |
| **`autoPipeline=true`** | *(Default: on)* Same-tick command batching. `true`/`1` = on, anything else = off. |
| **`timeoutMs=5000`** | *(Optional)* Default command timeout; values below `200` are ignored. |

### URI helper functions

```js
const {
  parseRedRelayUri, buildRedRelayUri, maskRedRelayUri,
  SDK_VERSION, DEFAULT_CENTRAL_HUB_URL
} = require("redrelay-sdk");

console.log(SDK_VERSION);              // e.g. "3.1.1" (from package.json)
console.log(DEFAULT_CENTRAL_HUB_URL);  // "https://redrelay.onrender.com"

parseRedRelayUri("redrelay://jrt_abc123@redrelay.onrender.com/2?node=nd_e629eb&app=ecom_api&consistency=fast");
// { url: "https://redrelay.onrender.com", db: 2, token: "jrt_abc123",
//   nodeId: "nd_e629eb", app: "ecom_api", consistency: "fast" }

buildRedRelayUri({ token: "jrt_abc123", db: 2, nodeId: "nd_e629eb", app: "ecom_api", consistency: "fast" });
// "redrelay://jrt_abc123@redrelay.onrender.com/2?node=nd_e629eb&app=ecom_api&consistency=fast"
// (db is clamped to 0-31, app is sanitized; baseUrl option overrides the Hub host)

maskRedRelayUri(process.env.REDRELAY_URI);
// "redrelay://jrt_a9f3e8••••@redrelay.onrender.com/0?node=..." — safe-ish for logs,
// but it still shows the first 10 characters of the token, so treat logs accordingly.
```

`parseRedRelayUri(uri, { allowInsecure: true })` accepts the same plaintext override as the clients, and throws on empty/malformed URIs, unknown schemes, and out-of-range DB indexes.

---

## 🛡️ Reliability, Retries & Error Semantics

* **Auto-reconnect:** Exponential backoff starting at 350 ms, doubling up to 10 s, plus up to 200 ms jitter. Hub `reconnect` hints and handshake `429 Retry-After` headers are honored for the reconnect delay. Auth failures (`401`/`403`, or close codes `4401`/`4410` for revoked tokens) are fatal — the client stops reconnecting instead of hammering the Hub. TCP `NoDelay` is enabled; the handshake timeout is 20 s.
* **Heartbeat watchdog:** A ping is sent every `pingIntervalMs` (default 10 s); after 2 missed pongs the half-open socket is terminated and reconnected. Pub/Sub subscriptions are re-issued automatically on every reconnect.
* **Safe-read retries:** With `retryReads` on (default), a read-only command (`GET`, `MGET`, `PING`, `TTL`, `PTTL`, `EXISTS`, `TYPE`, `STRLEN`, `HGET`, `HMGET`, `HGETALL`, `HKEYS`, `HLEN`, `LRANGE`, `LLEN`, `SMEMBERS`, `SCARD`, `ZRANGE`, `ZCARD`) that fails on a transient disconnect is retried **once** after reconnecting. Auto-pipelined batches of all-safe-reads get the same treatment.
* **Writes are not blindly retried:** A write is only retried if you pass both `idempotencyKey` and `retryIdempotentWrites: true`, so the Hub can dedupe the replay. The SDK does **not** attach idempotency keys automatically — you supply them.
* **No retry on:** `429` backpressure, `409` conflicts, stale-epoch (`STALE_EPOCH`) or fenced-node (`NODE_FENCED`) errors, and ambiguous outcomes.
* **Ambiguous outcomes:** If a command times out (or the Hub returns `504`), the error has `ambiguousOutcome: true` — the write may or may not have committed on Redis. Check before retrying non-idempotent writes. Cancellation via `AbortSignal` sends a best-effort cancel to the Hub; it is not a transaction rollback.
* **Backpressure:** Commands reject immediately with `statusCode: 429` when `maxPending` (default 64) in-flight requests or `maxBufferedBytes` (default 2 MiB) of send buffer is exceeded, instead of queueing unboundedly.
* **Error properties:** Rejected errors carry `statusCode`, `code` (Hub error code when provided), `correlationId`, and where relevant `transient`, `staleEpoch`, `fenced`, `ambiguousOutcome`, or `retryAfterMs` (handshake rate limiting).

```js
try {
  await client.cmd(["INCR", "orders:today"], { timeoutMs: 3000 });
} catch (err) {
  if (err.ambiguousOutcome) {
    // Timed out — the INCR may already have applied. Verify before retrying.
  } else if (err.statusCode === 429) {
    // Backpressure — slow down / reduce concurrency.
  } else if (err.staleEpoch || err.fenced) {
    // Node was fenced or a newer epoch exists — do not retry blindly.
  }
}
```

---

## ⚡ Smart Hybrid Routing — Direct Mode (Phase 1)

Hosted Node.js backends can optionally accept an **outbound TLS WebSocket (`wss://`)** directly from your Edge Node (PC / Termux) to bypass the Hub on the data plane while keeping the Hub as the control plane for auth, revocation, hot-cache coordination, and telemetry.

If you do **not** pass `directAcceptUrl`, the SDK behaves 100% identically to previous versions and routes everything over the Hub Relay.

### Setup

```js
const http = require("http");
const { RedRelayClient, RedRelayPeerServer } = require("redrelay-sdk");

const server = http.createServer(app); // Your existing Express/Fastify/Node server

// Attaches /redrelay-peer WSS upgrade handler without touching your other routes.
// Ed25519 public key can be pinned here (or loaded from Hub JWKS / registration response).
const peerServer = new RedRelayPeerServer({ server });

const client = new RedRelayClient({
  uri: process.env.REDRELAY_URI,
  directAcceptUrl: "wss://your-app.onrender.com/redrelay-peer",
  directPeerServer: peerServer,
  directHandshakeTimeoutMs: 3000 // default: 3s
});

client.on("direct_ready", (info) => {
  console.log("Direct Mode active:", info.peerSessionId, "DBs:", info.allowedDbs);
});

client.on("direct_fallback", (ev) => {
  console.warn("Falling back to Hub Relay:", ev.reason);
});

await client.connect();
console.log("Transport:", client.getTransportMode()); // "direct" or "hub"

// Multiplex multiple authorized DBs over one Direct WSS pipe (or Hub WS fallback):
await client.set("session:1", "ok", { db: 0 });
await client.set("cache:1", "warm", { db: 1 });
```

### Security & Fallback Guarantees

- **Strict Ed25519 (EdDSA) JWT grants:** Short-lived (30s) one-time tokens sent strictly in the `Authorization: Bearer <jwt>` header (never in URL query params). Replayed `jti` values, invalid signatures, wrong `iss`/`aud`, expired tokens, and non-`EdDSA` algorithms are rejected with `401`.
- **Authenticated Ready ACK:** Data traffic switches to Direct Mode only after the WSS upgrade succeeds **and** the Edge Node sends a protocol-level `direct_peer_ready` ACK.
- **Automatic 3-Second Fallback:** If Direct Mode is disabled on the Hub, DNS/TLS fails, the handshake exceeds `directHandshakeTimeoutMs` (default 3000 ms), or the direct socket drops, the client seamlessly falls back to the Hub Relay without crashing.
- **Strict SSRF Protection on Edge Nodes:** Outbound peer dials allow only `wss://`, port `443`, fixed path `/redrelay-peer`, and public DNS hostnames — rejecting loopback, RFC1918, link-local, CGNAT, multicast, and reserved IPv4/IPv6 addresses with socket IP pinning and preserved TLS SNI.
- **Hub Hot-Cache Consistency:** While at least 1 Direct peer is active for a logical DB, the Hub automatically disables and invalidates hot-cache entries for that DB so `consistency: "fast"` reads never serve stale data.

---

## 🟦 TypeScript Usage

Type declarations ship in `types/` (`types/index.d.ts`, `types/edge.d.ts`) covering all three client classes, `RedRelayClientOptions`, `ExecOptions`, `ParsedRedRelayUri`, `RedRelayHubNotice`, and the URI helper functions:

```ts
import { RedRelayIORedis, RedRelayClient, RedRelayEdgeClient } from "redrelay-sdk";
import type { RedRelayClientOptions, ExecOptions } from "redrelay-sdk";

const redis = new RedRelayIORedis(process.env.REDRELAY_URI);
await redis.set("feature:dark_mode", "enabled", "EX", 86400);
const val: string | null = await redis.get("feature:dark_mode");

const opts: RedRelayClientOptions = { uri: process.env.REDRELAY_URI, consistency: "fast" };
const client = new RedRelayClient(opts);
await client.connect();
const execOpts: ExecOptions = { timeoutMs: 5000, idempotencyKey: "order-987-create" };
await client.cmd(["SET", "order:987", "created"], execOpts);
```

Notes: `pipeline()`/`multi()` builders are typed as `any`, and the `SDK_VERSION` / `DEFAULT_CENTRAL_HUB_URL` constants are runtime exports without dedicated type declarations.

---

## 🧪 Tests & Benchmark

```bash
npm test        # node --test tests/*.test.js
npm run bench   # real end-to-end latency benchmark against your Hub + node
```

The benchmark (also shipped in the published package as `benchmark.js`) needs a token and writes temporary `rr_bench_*` keys, cleaning them up afterwards:

```bash
REDRELAY_TOKEN=jrt_... REDRELAY_DB=0 node benchmark.js          # quick mode
REDRELAY_TOKEN=jrt_... node benchmark.js --full                # longer, higher concurrency
# Optional: REDRELAY_URL=https://redrelay.onrender.com (default)
```

It reports P50/P95/P99/max latency and ops/sec for PING, SET/GET at 100 B–10 KB, MSET/MGET, pipelines, MULTI/EXEC, and 5–50 concurrent GETs, plus the SDK's multi-stage timing breakdown (`getLatencyMetrics()`).

---

## ❤️ Support

RedRelay is free to use. If it saves you a Redis bill, you can support development at [buymeacoffee.com/jackxcreation](https://buymeacoffee.com/jackxcreation).

---

## 📄 License

Copyright © 2026 **Chandan Tripathy (RedRelay / `@jackxcreation`)**. Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)). Built in India 🇮🇳.
