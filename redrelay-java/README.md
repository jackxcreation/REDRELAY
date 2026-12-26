# RedRelay Java SDK (BETA)

Java client for **RedRelay** — a Redis-compatible hub you can reach over HTTPS
from anywhere, including a phone/Termux node or a free-tier cloud node.

- **Version:** `0.1.0-beta` — BETA, API may change before 1.0
- **Java:** 11 or newer
- **Dependencies:** none. Standard library only (`java.net.http` + a small
  internal JSON reader/writer). No Jackson/Gson/OkHttp to audit or shade.
- **Coordinates:** `io.github.jackxcreation:redrelay:0.1.0-beta`
  (build from source for now; not yet published to Maven Central)

## Quickstart

Set your connection URI (never hard-code the token in source):

```bash
export REDRELAY_URI="redrelay://<token>@redrelay.onrender.com/0?app=myapp"
```

```java
import com.redrelay.RedRelay;
import java.util.List;

try (RedRelay r = RedRelay.fromEnv()) {
    System.out.println(r.ping());          // PONG
    r.set("hello", "world");
    System.out.println(r.get("hello"));    // world
    System.out.println(r.incr("counter"));

    List<Object> results = r.pipeline(
            new Object[]{"SET", "greeting", "namaste"},
            new Object[]{"GET", "greeting"});
    System.out.println(results);
}
```

Or construct directly: `new RedRelay("redrelay://<token>@<host>/<db>")`.

Build from source:

```bash
mvn package          # or: gradle jar
# no build tool? plain javac works too:
javac -d out $(find src/main/java -name '*.java')
```

Run the bundled checks (plain assertions, no JUnit):

```bash
javac -d out $(find src -name '*.java') && java -cp out com.redrelay.UriTest
```

See `examples/Example.java` for a runnable example.

## Connection URI

```
redrelay://<token>@<host>[:port]/<db 0-31>?node=&app=&consistency=strong|fast
```

| Part | Meaning |
| --- | --- |
| `<token>` | Your RedRelay token (sent as `Authorization: Bearer <token>`) |
| `<host>` | Hub host. Empty (or `default`) = `redrelay.onrender.com` |
| `<db>` | Logical database index, 0–31 (default 0) |
| `node` | Optional node id; routes to `/v1/<node>/db/<db>` instead of `/db/<db>` |
| `app` | App name sent as `X-App-Name` (default `redrelay-java`) |
| `consistency` | `strong` (default) or `fast` |
| `timeout_ms` | Optional per-request timeout (default 10000) |
| `insecure=1` | Allow plain HTTP to a remote host (dev only) |

HTTPS is enforced for remote hosts. Plain HTTP is allowed only for
`localhost` / `127.0.0.1` / `::1`, unless you explicitly set `insecure=1`.
The token is never printed: `Uri.toString()` / `Uri.masked()` show `***`.

## API

Core:

```java
Object       r.cmd(Object... args)                       // any Redis command
Object       r.cmdIdempotent(String key, Object... args) // + X-Idempotency-Key
List<Object> r.pipeline(Object[]... commands)            // one round-trip
List<Object> r.pipeline(List<? extends List<?>> commands)
List<Object> r.multi(Object[]... commands)               // atomic (X-Redis-Atomic: 1)
List<Object> r.multi(List<? extends List<?>> commands)
RedRelay     r.setTimeout(long ms) / setTimeout(Duration)
void         r.close()                                   // AutoCloseable
```

Helpers (mirroring redrelay-py): `ping`, `get`, `set` (optional `EX` seconds),
`del`, `exists`, `expire`, `ttl`, `incr`, `incrBy`, `decr`, `mget`, `mset`
(map or key/value pairs), `hset` (field or map), `hget`, `hgetAll`, `lpush`,
`rpush`, `lrange`, `sadd`, `smembers`, `zadd`, `zrange` (optional
`WITHSCORES`), `publish`. Anything else goes through `cmd(...)`.

Results are plain Java values: `String`, `Long`, `Double`, `Boolean`,
`List<Object>`, `Map<String,Object>`, or `null`.

## Errors and retries

Hub/HTTP/transport failures throw `RedRelayException` with `getStatus()`
(HTTP status, 0 for network failures) and `getCode()` (hub error code when
provided). The SDK performs **no blind retries** — a write that may already
have been applied is never silently re-sent. If your operation is safe to
retry, retry it yourself, ideally with `cmdIdempotent(...)` /
`multiIdempotent(...)` so the hub can deduplicate.

## Wire protocol

Same as redrelay-py: `POST {base}/db/{db}` (or `{base}/v1/{node}/db/{db}`),
pipelines to `.../pipeline`. Body is a JSON array (pipeline: array of
arrays). Headers: `Authorization: Bearer`, `Content-Type: application/json`,
`User-Agent: redrelay-java/0.1.0-beta`, `X-App-Name`,
`X-RedRelay-Consistency`, `X-Timeout-Ms`, `X-Redis-Atomic`, and optional
`X-Idempotency-Key`. Responses are `{ok, result}` / `{ok, results}`; errors
are `{error, code}`.

## Compatibility

This SDK speaks the RedRelay HTTP protocol directly; it is **not** a drop-in
Jedis/Lettuce replacement and does not implement the RESP socket protocol or
their interfaces. Command names and semantics follow Redis, so porting is
mostly mechanical (`jedis.set(k, v)` → `r.set(k, v)`, pipelines →
`r.pipeline(...)`). See `compat/README.md` for the mapping notes and what a
future Jedis/Lettuce-style adapter would need. Blocking commands, pub/sub
subscriptions, and transactions beyond atomic `multi(...)` are not part of
this beta; `publish` is supported, subscribing is not.

## License

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
RedRelay is a product of Chandan Tripathy (`jackxcreation`).
Support: https://buymeacoffee.com/jackxcreation
