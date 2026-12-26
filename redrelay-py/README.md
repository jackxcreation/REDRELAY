# redrelay-py

Zero-dependency Python SDK for **RedRelay Edge Redis Cloud** - version **1.0.3**.

`redrelay-py` is a synchronous Python client that talks to the RedRelay Central
Hub over HTTPS. It uses only the Python standard library (no `requests`, no
`redis-py`, nothing to install besides this package), so it drops cleanly into
FastAPI, Django, Flask, Telegram/WhatsApp bots, AI agents, cron jobs and plain
scripts.

- Python **3.9+**
- **Zero dependencies** - standard library only
- Reads `REDRELAY_URI` from the environment automatically
- Persistent keep-alive connection, reused across calls
- Strings, hashes, lists, sets, sorted sets, pipelines and atomic `MULTI`
- HTTP `PUBLISH` to live Pub/Sub subscribers
- Strict URI and DB-index validation before any request is sent

> RedRelay is open-source software licensed under the **Apache License 2.0**. See [License](#license).

## Install

```bash
pip install redrelay-py
```

Pin the exact version if you want reproducible installs:

```bash
pip install redrelay-py==1.0.3
```

From a local checkout of the RedRelay monorepo:

```bash
pip install ./redrelay-py
```

## Quickstart

Set your connection URI (from the RedRelay console) in the environment:

```bash
# Linux / macOS / Termux
export REDRELAY_URI="redrelay://jrt_your_token@redrelay.onrender.com/0"
```

```powershell
# Windows PowerShell
$env:REDRELAY_URI = "redrelay://jrt_your_token@redrelay.onrender.com/0"
```

Then:

```python
from redrelay_py import RedRelay

r = RedRelay()  # Automatically reads REDRELAY_URI from env
print(r.ping())  # PONG
r.set("user:1", "jack", ex=3600)
print(r.get("user:1"))  # jack
r.publish("chat:room1", "Hello from Python!")
r.close()
```

Or use it as a context manager so the connection is closed for you:

```python
from redrelay_py import RedRelay

with RedRelay() as r:
    r.set("session:42", "active", ex=900)
    print(r.get("session:42"))
# connection closed here; calling r.ping() later reconnects automatically
```

## Connecting

### Constructor

```python
RedRelay(
    uri=None,            # "redrelay://token@host/db?..." (or pass via url=)
    *,
    url=None,            # hub URL, or a redrelay:// URI
    token=None,          # "jrt_..." token, if not inside the URI
    db=None,             # DB index 0-31
    node_id=None,        # target a specific node
    app=None,            # app name sent to the hub (default "python", max 24 chars)
    consistency=None,    # "strong" (default) or "fast"
    timeout=5.0,         # seconds, clamped to 0.5-30
    allow_insecure=False # allow plain http:// to a remote hub (not recommended)
)
```

All of these work:

```python
from redrelay_py import RedRelay

# 1. From the REDRELAY_URI environment variable
r = RedRelay()

# 2. URI passed directly
r = RedRelay("redrelay://jrt_your_token@redrelay.onrender.com/2?node=nd_abc123&app=mybot")

# 3. Token only - uses the default hub (https://redrelay.onrender.com)
r = RedRelay(token="jrt_your_token")

# 4. Token + explicit hub / DB / node
r = RedRelay(token="jrt_your_token", url="https://redrelay.onrender.com",
             db=2, node_id="nd_abc123", app="mybot", consistency="fast", timeout=3.0)
```

Resolution rules:

- If no URI and no `token=` are given, `REDRELAY_URI` is read from the
  environment. If there is still no token, `ValueError` is raised immediately -
  the client never starts half-configured.
- An explicit `token=`, `db=`, `node_id=`, `app=` or `consistency=` argument
  overrides the matching value parsed from the URI.
- The hub URL comes from `url=`, then the URI host, then the `REDRELAY_URL`
  environment variable, then the default `https://redrelay.onrender.com`.
- `timeout` is clamped to between 0.5 and 30 seconds.
- Useful attributes after construction: `r.base_url`, `r.db`, `r.node_id`,
  `r.app`, `r.consistency`, `r.timeout`.

### URI format

```
redrelay://<token>@<hub-host>/<db>?node=<node_id>&app=<app>&consistency=<strong|fast>
```

Examples:

```
redrelay://jrt_your_token@redrelay.onrender.com/0
redrelay://jrt_your_token@redrelay.onrender.com/3?node=nd_abc123&app=bot&consistency=fast
redrelays://jrt_your_token@redrelay.onrender.com/db/2
redrelay://jrt_your_token@redrelay.onrender.com/v1/nd_abc123/db/3
https://jrt_your_token@redrelay.onrender.com/0
```

- `redrelay://` and `redrelays://` are both treated as HTTPS.
- The DB path may be empty (DB 0), `/<db>`, `/db/<db>` or `/v1/<node>/db/<db>`.
  DB indexes are **0-31** and are validated strictly: `/-1`, `/abc`, `/32`
  or `/1.5` raise `ValueError` instead of silently falling back to DB 0.
  The same 0-31 check applies to the `db=` constructor argument (booleans
  and non-integers are rejected too).
- Query parameters: `node`, `app`, `consistency` (`strong` or `fast`; anything
  else falls back to `strong`).
- Plain `http://` to a remote host is **blocked** so your token is never sent
  in clear text. `http://localhost` / `127.0.0.1` / `[::1]` are allowed for
  local development. For a remote plain-HTTP hub you must opt in explicitly
  with `allow_insecure=True` (or `?insecure=1` in the URI) - only do this on a
  network you fully trust.

### URI helpers

```python
from redrelay_py import parse_redrelay_uri, mask_redrelay_uri, DEFAULT_CENTRAL_HUB_URL, __version__

info = parse_redrelay_uri("redrelay://jrt_secret1234567890@redrelay.onrender.com/3?node=nd_abc123&app=bot&consistency=fast")
# {"url": "https://redrelay.onrender.com", "token": "jrt_secret1234567890",
#  "db": 3, "node_id": "nd_abc123", "app": "bot", "consistency": "fast"}

print(mask_redrelay_uri("redrelay://jrt_secret1234567890@redrelay.onrender.com/3?node=nd_abc123"))
# redrelay://jrt_secr...7890@redrelay.onrender.com/3?node=nd_abc123  (safe for logs)

print(DEFAULT_CENTRAL_HUB_URL)  # https://redrelay.onrender.com
print(__version__)              # 1.0.3
```

`mask_redrelay_uri()` never raises - an unparseable URI returns
`"redrelay://***"`, so it is safe to use in log lines.

## Commands

Every helper below is a thin, typed wrapper over one Redis command. Keys and
values are converted with `str()`, so numbers work as values.

### Strings and keys

```python
r.ping()                              # "PONG"
r.set("user:1", "jack")               # "OK"
r.set("user:1", "jack", ex=3600)      # expire in 3600 seconds
r.set("user:1", "jack", px=5000)      # expire in 5000 milliseconds
r.set("lock:job", "1", ex=30, nx=True)  # only if not exists -> "OK" or None
r.set("user:1", "jack2", xx=True)     # only if exists -> "OK" or None
r.get("user:1")                       # "jack" or None
r.mset({"a": "1", "b": "2"})         # "OK"
r.mget("a", "b", "missing")           # ["1", "2", None]
r.exists("a", "b")                    # 2 (count of existing keys)
r.delete("a", "b")                    # 2 (count of deleted keys)
r.expire("user:1", 600)               # 1 if the timeout was set, else 0
r.ttl("user:1")                       # seconds left, -1 = no expiry, -2 = no key
r.incr("counter")                     # new value (int)
r.incrby("counter", 10)               # new value (int)
r.decr("counter")                     # new value (int)
```

`set()` validates locally and raises `ValueError` before any request if:
`nx` and `xx` are both set, `ex` and `px` are both set, or `ex`/`px` is not
a positive integer.

### Hashes

```python
r.hset("user:1", "name", "jack")   # 1 if the field is new, 0 if updated
r.hget("user:1", "name")           # "jack" or None
r.hgetall("user:1")                 # {"name": "jack", ...} as a dict
```

`hgetall()` always normalizes the hub reply to a plain `dict` (an empty hash
returns `{}`; a missing key may return `None`).

### Lists

```python
r.lpush("queue", "job3", "job2")  # new length; job2 ends up at the head
r.rpush("queue", "job4")          # new length
r.lrange("queue", 0, -1)           # whole list, head to tail
r.lrange("queue", 0, 9)            # first 10 items
```

### Sets

```python
r.sadd("tags", "redis", "python", "edge")  # number of members added
r.smembers("tags")                          # list of members
```

### Sorted sets

```python
r.zadd("leaderboard", 950.5, "jack")  # note the order: key, score, member
r.zadd("leaderboard", 870, "riya")
r.zrange("leaderboard", 0, -1)                 # members, low to high score
r.zrange("leaderboard", 0, -1, withscores=True)  # flat [member, score, ...] list
```

### Pub/Sub publish

```python
receivers = r.publish("chat:room1", "Hello from Python!")
print(receivers)  # number of subscribers that received the message
```

This client publishes over HTTPS; subscribers connect to the hub over
WebSocket (for example with `redrelay-sdk` in Node.js) and receive the
message in real time. This Python package does not subscribe - it is a
request/response client.

### Any other command: `cmd()`

Anything without a dedicated helper goes through `cmd()` with the raw Redis
command as a list:

```python
r.cmd(["SET", "k", "v", "EX", 60])
r.cmd(["LPOP", "queue"])
r.cmd(["HINCRBY", "user:1", "visits", 1])
r.cmd(["SCAN", 0, "MATCH", "user:*", "COUNT", 100])

# Per-call overrides:
r.cmd(["GET", "k"], consistency="fast")
r.cmd(["INCR", "payments"], idempotency_key="order-1234")
```

`consistency="fast"` asks the hub for the fast read path for that one call;
`idempotency_key` lets the hub deduplicate a retried write.

### Pipelines and atomic MULTI

Send many commands in one round trip:

```python
results = r.pipeline([
    ["SET", "a", "1"],
    ["INCR", "counter"],
    ["GET", "a"],
])
# ["OK", 1, "1"] - one result per command, in order

# Atomic: all commands run together or not at all (MULTI/EXEC semantics)
results = r.multi([
    ["INCR", "balance:jack"],
    ["DECR", "balance:riya"],
])

# pipeline() also accepts atomic=True, plus the same per-call overrides:
r.pipeline([["PING"]], atomic=False, consistency="fast", idempotency_key="batch-7")
```

## Connection behaviour

- **Persistent keep-alive:** the HTTPS connection is created lazily on the
  first request and reused for every following call, so you do not pay a TLS
  handshake per command. If the hub closes the connection, the next call
  reconnects automatically.
- **Thread-safe:** calls on one client are serialized with a lock, so a
  single `RedRelay` instance can be shared across threads (for example a
  thread pool in a web app). For parallel throughput, create one client per
  thread/worker instead.
- **No blind retries:** if the connection drops mid-request, the command may
  already have reached the hub, so the client does **not** silently resend
  it. It raises `RedRelayError` with `code="NETWORK_ERROR"` and
  `status_code=503`, drops the dead connection, and the *next* call
  reconnects. Use `idempotency_key` on writes you plan to retry yourself.
- **`close()`** closes the persistent connection; the client stays usable and
  reconnects on the next call. The context-manager form (`with RedRelay()
  as r:`) closes it on exit.
- The API is **synchronous/blocking**. In async frameworks (FastAPI async
  endpoints, aiogram, etc.) call it from a thread pool
  (`asyncio.to_thread(...)` / `run_in_threadpool`) so you do not block the
  event loop.

## Error handling

Two exception types:

- `ValueError` - local validation, raised **before** any network request:
  missing token, DB index outside 0-31, insecure remote `http://`, bad URI
  path, `set()` option conflicts, or empty arguments to
  `delete()` / `exists()` / `mget()` / `mset()` / `lpush()` / `rpush()` /
  `sadd()` (each requires at least one key/value/member).
- `RedRelayError` (a `RuntimeError`) - hub and transport failures. It carries
  `.status_code` (HTTP status) and `.code` (machine-readable string):

```python
from redrelay_py import RedRelay, RedRelayError

r = RedRelay()
try:
    r.set("user:1", "jack")
except RedRelayError as e:
    print(e)              # human-readable message from the hub
    print(e.status_code)  # e.g. 403, 502, 503
    print(e.code)         # e.g. "FORBIDDEN", "HTTP_502", "NETWORK_ERROR"
```

Error codes you may see:

| Situation | `status_code` | `code` |
| --- | --- | --- |
| Hub returned an error body | hub's HTTP status | hub's error code (e.g. `FORBIDDEN`) |
| Hub error without a code | hub's HTTP status | `HTTP_<status>` (e.g. `HTTP_502`) |
| Connection failed / dropped | `503` | `NETWORK_ERROR` |
| Hub reply was not a JSON object | reply's HTTP status | `INVALID_RESPONSE` |
| Hub replied `ok: false` | reply's HTTP status | hub's code, else `REDRELAY_ERROR` |

## API reference

```python
from redrelay_py import (
    RedRelay,                  # the client
    RedRelayError,             # hub/transport exception (.status_code, .code)
    parse_redrelay_uri,        # URI -> {url, token, db, node_id, app, consistency}
    mask_redrelay_uri,         # URI -> log-safe masked URI (never raises)
    DEFAULT_CENTRAL_HUB_URL,   # "https://redrelay.onrender.com"
    __version__,               # "1.0.3"
)
```

Client methods:

| Method | Returns |
| --- | --- |
| `ping()` | `"PONG"` |
| `get(key)` | value or `None` |
| `set(key, value, ex=None, px=None, nx=False, xx=False)` | `"OK"` or `None` if NX/XX blocked it |
| `delete(*keys)` | count deleted |
| `exists(*keys)` | count existing |
| `expire(key, seconds)` | `1` or `0` |
| `ttl(key)` | seconds, `-1` no expiry, `-2` no key |
| `incr(key)` / `incrby(key, amount)` / `decr(key)` | new value |
| `mget(*keys)` | list of values / `None` |
| `mset(mapping)` | `"OK"` |
| `hset(key, field, value)` | `1` new field, `0` updated |
| `hget(key, field)` | value or `None` |
| `hgetall(key)` | `dict` (or `None` for a missing key) |
| `lpush(key, *values)` / `rpush(key, *values)` | new length |
| `lrange(key, start, stop)` | list |
| `sadd(key, *members)` | members added |
| `smembers(key)` | list |
| `zadd(key, score, member)` | members added |
| `zrange(key, start, stop, withscores=False)` | list |
| `publish(channel, message)` | receivers count |
| `cmd(command, *, consistency=None, idempotency_key=None)` | raw result |
| `pipeline(commands, *, atomic=False, consistency=None, idempotency_key=None)` | list of results |
| `multi(commands, *, consistency=None, idempotency_key=None)` | list of results (atomic) |
| `close()` | `None` - next call reconnects |

## Links

- Console / hub: https://redrelay.onrender.com
- Repository: https://github.com/jackxcreation/REDRELAY
- Issues: https://github.com/jackxcreation/REDRELAY/issues
- Support the project: https://buymeacoffee.com/jackxcreation

## License

Copyright (c) 2026 **Chandan Tripathy** (RedRelay / `@jackxcreation`). Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
