# RedRelay Go SDK (BETA)

Go client for [RedRelay](https://redrelay.onrender.com) — Redis-style
commands over HTTPS, same wire protocol as `redrelay-py`. Standard
library only, Go 1.21+.

> **BETA / publish-only honesty:** this SDK is version `0.1.0-beta`. It
> has not been published to pkg.go.dev or any module proxy yet, and the
> API may still change before 1.0. Install it from git/source (below),
> not from a registry. Nothing here claims a published release.

## Install (from git / source)

Once the repository is public:

```bash
go get github.com/jackxcreation/redrelay-go@latest
```

From a local checkout (works today, before any publish):

```bash
# in your project's go.mod
replace github.com/jackxcreation/redrelay-go => ../redrelay-go
```

```go
import redrelay "github.com/jackxcreation/redrelay-go"
```

## Quickstart

```go
package main

import (
	"context"
	"fmt"
	"log"
	"time"

	redrelay "github.com/jackxcreation/redrelay-go"
)

func main() {
	// Reads REDRELAY_URI, e.g.
	// redrelay://<token>@redrelay.onrender.com/0?app=myapp
	client, err := redrelay.NewFromEnv(redrelay.WithTimeout(10 * time.Second))
	if err != nil {
		log.Fatal(err)
	}
	defer client.Close()

	ctx := context.Background()
	fmt.Println(client.Ping(ctx)) // PONG <nil>

	client.Set(ctx, "hello", "world", redrelay.WithEX(60))
	value, _ := client.Get(ctx, "hello")
	fmt.Println(value) // world

	results, _ := client.Pipeline(ctx, [][]any{
		{"INCR", "counter"},
		{"HGETALL", "user:1"},
	})
	fmt.Println(results)
}
```

Run the bundled example:

```bash
REDRELAY_URI='redrelay://<token>@redrelay.onrender.com/0?app=go-example' go run ./examples
```

## URI format

```
redrelay://<token>@<host>/<db 0-31>?node=<nodeId>&app=<name>&consistency=strong|fast
```

- `redrelays://` is the same with TLS forced. `http://` / `https://`
  with the token in userinfo are also accepted.
- Remote hubs always use HTTPS. Plain HTTP is used only for localhost
  (e.g. a Termux node), or for a remote hub with an explicit
  `insecure=1` opt-in.
- Empty host means the default hub `https://redrelay.onrender.com`;
  empty path means DB 0. DB must be 0-31.
- `node=` routes to `/v1/{node}/db/{db}` instead of `/db/{db}`.
- `app=` is sent as `X-App-Name`; `consistency=` as
  `X-RedRelay-Consistency`; `timeout_ms=` sets the per-request timeout.
- `New("")` and `NewFromEnv()` read `REDRELAY_URI`.
- `redrelay.MaskURI(uri)` replaces the token with `***` for logging.

## Behaviour worth knowing

- **No blind retries.** Each call is exactly one POST. If the request
  fails in transport, the outcome is unknown (the hub may have applied
  it), so the error is returned instead of resending. Use
  `CmdWithIdempotencyKey` / `PipelineWithIdempotencyKey` when a retry
  by your own code must be safe.
- Hub errors (`HTTP >= 400` or `ok:false`) come back as
  `*redrelay.Error` with `StatusCode`, `Code`, `Message` — inspect
  with `errors.As`.
- Results mirror hub JSON: `int64`, `float64`, `string`, `bool`,
  `[]any`, `map[string]any`, or `nil` for a missing key.
- Pipeline per-command failures are returned in place as maps with
  `error`/`code` keys; the batch itself only errors on transport or
  envelope failure.
- `Close()` is a no-op (no dedicated connection); it exists so
  `defer client.Close()` reads like other Redis clients.

## API

| Method | Redis | Returns |
| --- | --- | --- |
| `New(uri, opts...)` / `NewFromEnv(opts...)` | — | `*Client, error` |
| `Cmd(ctx, args...)` | any | `any, error` |
| `CmdWithIdempotencyKey(ctx, key, args...)` | any | `any, error` |
| `Pipeline(ctx, cmds)` | pipeline, atomic=false | `[]any, error` |
| `Multi(ctx, cmds)` | pipeline, atomic=true | `[]any, error` |
| `Ping(ctx)` | `PING` | `string, error` |
| `Get(ctx, key)` | `GET` | `any, error` (nil if missing) |
| `Set(ctx, key, value, WithEX/WithPX/WithNX/WithXX)` | `SET` | `any, error` |
| `Del(ctx, keys...)` / `Exists(ctx, keys...)` | `DEL` / `EXISTS` | `int64, error` |
| `Expire(ctx, key, seconds)` / `TTL(ctx, key)` | `EXPIRE` / `TTL` | `bool` / `int64, error` |
| `Incr` / `IncrBy` / `Decr` / `DecrBy(ctx, key[, delta])` | `INCR` family | `int64, error` |
| `MGet(ctx, keys...)` / `MSet(ctx, map)` | `MGET` / `MSET` | `[]any` / `any, error` |
| `HSet(ctx, key, field, value)` / `HSetMap(ctx, key, map)` | `HSET` | `int64, error` |
| `HGet(ctx, key, field)` / `HGetAll(ctx, key)` | `HGET` / `HGETALL` | `any` / `map[string]any, error` |
| `LPush` / `RPush(ctx, key, values...)` | `LPUSH` / `RPUSH` | `int64, error` |
| `LRange(ctx, key, start, stop)` | `LRANGE` | `[]any, error` |
| `SAdd(ctx, key, members...)` / `SMembers(ctx, key)` | `SADD` / `SMEMBERS` | `int64` / `[]any, error` |
| `ZAdd(ctx, key, score, member)` / `ZAddMembers(ctx, key, ...)` | `ZADD` | `int64, error` |
| `ZRange(ctx, key, start, stop)` / `ZRangeWithScores(...)` | `ZRANGE` | `[]any, error` |
| `Publish(ctx, channel, message)` | `PUBLISH` | `int64, error` |
| `ParseURI(uri)` / `MaskURI(uri)` | — | `*Config, error` / `string` |
| `Close()` / `CloseContext(ctx)` | — | `error` (no-op) |

Options: `WithTimeout(d)`, `WithHTTPClient(h)`, `WithAppName(name)`,
`WithConsistency("strong"|"fast")`, `WithIdempotencyKey(key)`
(client-wide; per-call keys preferred).

Anything not wrapped is one `Cmd` away, e.g.
`client.Cmd(ctx, "XADD", "stream", "*", "field", "value")`.

## Tests

Offline only (URI parse/mask/validation + a local `httptest` hub for
the wire format). No network, no real token:

```bash
go vet ./...
go test ./...
```

`compat/` is a beta stub: it reads a corpus path argument but does not
execute cases yet.

## License

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
See [LICENSE](LICENSE).
