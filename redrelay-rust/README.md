# RedRelay Rust SDK - BETA

> **BETA (`0.1.0-beta`):** this SDK is new and not yet published to
> crates.io. APIs may change before `1.0`. It mirrors the wire
> protocol of the Python SDK (`redrelay-py`) exactly.

A small synchronous Rust client for Redis through the RedRelay
Central Hub. No async runtime required.

Direct dependencies are only [`ureq`](https://crates.io/crates/ureq)
(with its `json` and `tls` features) and
[`serde_json`](https://crates.io/crates/serde_json). `ureq` brings
its own transitive dependencies for HTTP/TLS.

## Quickstart

Add the crate by path (it is not on crates.io yet):

```toml
[dependencies]
redrelay = { path = "redrelay-rust" }
serde_json = "1.0"
```

Set your URI and run commands:

```text
REDRELAY_URI=redrelay://<token>@redrelay.onrender.com/0
```

```rust
use redrelay::Client;
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::from_env()?; // reads REDRELAY_URI

    println!("{:?}", client.ping()?);
    client.set("hello", "world")?;
    println!("{:?}", client.get("hello")?);
    println!("{:?}", client.incr("counter")?);

    // Any Redis command via the raw escape hatch:
    println!("{:?}", client.cmd(&[json!("TYPE"), json!("hello")])?);

    // Several commands in one request:
    let results = client.pipeline(&[
        vec![json!("SET"), json!("a"), json!("1")],
        vec![json!("GET"), json!("a")],
    ])?;
    println!("{:?}", results);

    Ok(())
}
```

Or construct the client explicitly:

```rust
use redrelay::Client;
use std::time::Duration;

let client = Client::new("redrelay://<token>@redrelay.onrender.com/0?app=my-app")?
    .timeout(Duration::from_secs(5));

// Bare token against the default hub (https://redrelay.onrender.com), DB 0:
let client = Client::with_token("<token>")?;
# Ok::<(), redrelay::Error>(())
```

Run the bundled example:

```text
REDRELAY_URI=redrelay://<token>@redrelay.onrender.com/0 cargo run --example basic
cargo run --example compat   # offline compat stub, no network calls
cargo test                   # offline URI tests, no network calls
```

## URI format

```text
redrelay://<token>@<host>/<db 0-31>?node=&app=&consistency=strong|fast
```

- `redrelay://` and `redrelays://` normalize to `https://`.
- Plain `http://` is blocked for remote hosts; it is allowed for
  `localhost` / `127.0.0.1` / `[::1]`, or anywhere with
  `?insecure=1` (not recommended - the token travels in clear text).
- DB path forms: empty (DB 0), `/<db>`, `/db/<db>`,
  `/v1/<node>/db/<db>`. `db` must be `0..=31`; anything else is an
  error, never a silent DB 0.
- `node` selects a specific node, `app` sets the `X-App-Name`
  header (default `rust`, truncated to 24 characters), and
  `consistency` is `strong` (default) or `fast`.
- Default hub: `https://redrelay.onrender.com`.
- `mask_redrelay_uri(uri)` returns a log-safe URI with the token
  masked. The client's `Debug` output never prints the token.

## API

| Method | Description |
|---|---|
| `Client::new(uri)` | Client from a `redrelay://` URI |
| `Client::from_env()` | Client from the `REDRELAY_URI` env var |
| `Client::with_token(token)` | Bare token, default hub, DB 0 |
| `client.timeout(duration)` / `set_timeout(..)` | Request timeout, clamped to 0.5s-30s |
| `client.cmd(&[Value])` | Run one raw Redis command |
| `client.cmd_with(&[Value], &CmdOptions)` | Raw command + consistency / idempotency-key override |
| `client.pipeline(&[Vec<Value>])` | Several commands, one request, non-atomic |
| `client.multi(&[Vec<Value>])` | Atomic pipeline (`X-Redis-Atomic: true`) |
| `client.pipeline_with(cmds, atomic, &CmdOptions)` | Pipeline with explicit options |

Helpers mirroring the Python SDK:

`ping`, `get`, `set`, `set_with_options` (`EX`/`PX`/`NX`/`XX`),
`del` (alias `delete`), `exists`, `expire`, `ttl`, `incr`,
`incrby`, `decr`, `mget`, `mset`, `hset`, `hget`, `hgetall`
(flat reply folded into a JSON object), `lpush`, `rpush`,
`lrange`, `sadd`, `smembers`, `zadd`, `zrange`, `publish`.

Integer-returning helpers return `i64`; value-returning helpers
return `serde_json::Value`.

## Wire protocol

Identical to `redrelay-py`:

- `POST {base}/db/{db}`, or `{base}/v1/{node}/db/{db}` when a node
  is selected; pipelines post to the same path plus `/pipeline`.
- Body is a JSON array of command arguments; a pipeline body is an
  array of arrays.
- Headers: `Authorization: Bearer <token>`,
  `Content-Type: application/json`,
  `User-Agent: redrelay-rust/0.1.0-beta`, `X-App-Name`,
  `X-RedRelay-Consistency`, `X-Timeout-Ms`; pipelines also send
  `X-Redis-Atomic: true|false`, and `X-Idempotency-Key` is sent
  when an idempotency key is provided.
- Success: `{ "ok": true, "result": ... }` (single command) or
  `{ "ok": true, "results": [...] }` (pipeline).
- Failure: `{ "error": "...", "code": "..." }`, returned as the
  typed `redrelay::Error { status, code, message }`. Local
  validation errors use `status: 0`; network failures use
  `status: 503`, `code: "NETWORK_ERROR"`.
- **No blind retry:** if a connection fails, the command may
  already have reached the hub, so the SDK reports the error
  instead of replaying the request. Retry explicitly in your code
  (ideally with an idempotency key) when it is safe to do so.

## Compatibility

There is no `redis`-crate compatibility layer yet (no
`ConnectionLike` / `Commands` trait implementation; this SDK is
synchronous HTTP, not RESP). See `examples/compat.rs` for the
call mapping to use in the meantime.

## License

Licensed under the **Apache License, Version 2.0** (see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE)).
You may use, copy, modify, and distribute this SDK under the terms
of the Apache License, Version 2.0, provided you keep the required
copyright, license, and NOTICE attributions.
