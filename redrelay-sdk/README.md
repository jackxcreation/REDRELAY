# redrelay-sdk v2.3.0

Ultra-low-latency persistent WebSocket, Auto-Pipeline & `ioredis`-compatible SDK for RedRelay Cloud Hub.

## Quick Start (Drop-In `ioredis` Adapter)

```js
const { RedRelayIORedis } = require("redrelay-sdk");
const redis = new RedRelayIORedis({
  url: process.env.REDRELAY_URL,
  token: process.env.REDRELAY_TOKEN,
  db: 0,
  autoPipeline: true,     // Batches same-tick commands into 1 WS frame
  consistency: "strong"   // Or "fast" for <5ms Hub hot-cache reads
});

await redis.set("user:1", "jack", "EX", 3600);
const val = await redis.get("user:1");
const results = await redis.pipeline().incr("hits").get("hits").exec();
```

## Features in v2.3.0
- Half-open socket Pong Watchdog + safe 1-time auto-retry for read-only commands.
- Client-side same-tick `autoPipeline: true` batching.
- Opt-in `consistency: "fast"` (<5ms Hub LRU read cache) + WS `idempotencyKey`.
- Unified `maxPending: 64` matching Hub limits, TypeScript types (`types/index.d.ts`), and full remote E2E `benchmark.js`.
