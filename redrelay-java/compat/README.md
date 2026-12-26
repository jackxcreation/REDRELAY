# Compatibility notes (stub)

The RedRelay Java SDK is a native client for the RedRelay HTTP protocol.
It is **not** a drop-in replacement for Jedis or Lettuce:

- No RESP socket protocol, no Jedis/Lettuce interfaces, no connection pool API.
- One client = one hub URI (token, db, optional node, consistency mode).
- Commands are request/response over HTTPS; there is no subscribe/blocking
  command support in this beta (`publish` works, subscribing does not).

## Mechanical mapping

| Jedis / Lettuce style | RedRelay Java |
| --- | --- |
| `new Jedis(host, port)` | `new RedRelay(uri)` / `RedRelay.fromEnv()` |
| `jedis.set(k, v)` / `get(k)` | `r.set(k, v)` / `r.get(k)` |
| `jedis.incr(k)` | `r.incr(k)` |
| `Pipeline p = jedis.pipelined(); p...; p.sync()` | `r.pipeline(new Object[]{...}, ...)` |
| `Transaction t = jedis.multi(); ...; t.exec()` | `r.multi(new Object[]{...}, ...)` (atomic header) |
| `jedis.hset / hgetAll` | `r.hset / r.hgetAll` |
| anything else | `r.cmd("COMMAND", args...)` |

Result types differ: Jedis returns typed `String`/`Long`/`Set`/`Map` per
command; this SDK returns plain `Object` values (`String`, `Long`, `Double`,
`Boolean`, `List`, `Map`, `null`) from `cmd`, with typed returns only on the
common helpers.

## Future adapter (not in this beta)

A Jedis-shaped adapter would need, at minimum: a `Jedis`-like facade class
delegating to `RedRelay`, typed result conversion per command, a pipeline
builder that queues commands, and clear errors for unsupported features
(pub/sub, blocking pops, Lua, cluster slots). Until then, use the native API
above — it is intentionally small and dependency-free.
