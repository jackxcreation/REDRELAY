# RedRelay Compatibility Lab

Automated differential testing of RedRelay against **real Redis 7 and 8**:
the same command sequence runs on both sides and replies are compared
(shape-normalized: int vs numeric string, HGETALL object vs flat array,
unordered sets sorted, TTL with tolerance, errors by prefix).

RedRelay's engine is a real `redis-server` behind a command gate, so the lab
tests the **gate + gateway + SDKs**: which commands are allowed, which are
honestly blocked, and whether reply types survive the JSON layer.

## Layout

| Path | What |
|---|---|
| `corpus/commands.js` | Canonical corpus: 87 supported + 5 Pub/Sub special + 35 blocked commands, each with setup + test vectors (happy, WRONGTYPE, wrong-args, edge) |
| `runner/run.js` | Differential runner (zero dependencies; built-in RESP client) |
| `runner/lib/` | RESP client, RedRelay HTTP client, normalization, engine |
| `sdk/node.js` | Node SDK suite (`RedRelayClient`, WebSocket) |
| `sdk/edge.js` | Edge SDK suite (`RedRelayEdgeClient`, fetch) |
| `sdk/python.py` | Python SDK suite (`redrelay-py`, zero pip installs) |
| `report/generate.js` | Results JSON -> `COMPATIBILITY.md` matrix + HTML page |
| `results/` | Generated report JSON (created on run) |
| `../.github/workflows/compat.yml` | CI: Redis 7 + 8 matrix on push/PR |

## Run locally

1. Start a real Redis (any one):
   - Docker: `docker run --rm -p 6379:6379 redis:7-alpine` (or `redis:8-alpine`)
   - Termux: `pkg install redis && redis-server`
   - Linux: `sudo apt install redis-server`
2. Point the lab at your hub/node (use a test DB/token, never production data —
   the lab only writes keys prefixed `compat:<runid>:`):

   ```sh
   export REDIS_URL=redis://127.0.0.1:6379
   export REDRELAY_URI='redrelay://<token>@<hub-host>/0'
   node compat/runner/run.js --label redis7 --out compat/results/redis7.json
   node compat/sdk/node.js
   node compat/sdk/edge.js
   python3 compat/sdk/python.py
   node compat/report/generate.js
   ```

   Windows PowerShell: `$env:REDIS_URL="redis://127.0.0.1:6379"` etc.
3. No hub handy? Corpus + baseline still work:
   `node compat/runner/run.js --validate`
   `node compat/runner/run.js --redis-only`

## Reading results

- **pass** — reply matches real Redis.
- **blocked** — gate rejected a not-supported command. Expected, honest,
  never fails CI.
- **skip** — Pub/Sub subscribe family (transport-specific; SDK suites cover it).
- **fail** — unexpected: supported command mismatch, or a blocked command
  suddenly succeeding. Exit code 1; CI goes red. Fix the gate/SDK or update
  the corpus entry — never silence it.

## CI

`.github/workflows/compat.yml` runs on push/PR touching the packages:
Redis 7 and 8 service containers, corpus validation, differential run,
SDK suites, matrix generation, report artifact upload. Minutes-long CI
testing only — it never hosts a server.

Full differential in CI needs the `COMPAT_REDRELAY_URI` repository secret
(a test hub/node/token). Without it, CI records the real-Redis baseline,
builds the matrix, and prints a loud warning instead of pretending to pass.

## License

RedRelay is open-source software licensed under the **Apache License 2.0** (see root `LICENSE` and `NOTICE`).
See `CONTRIBUTING-compat.md` for how test contributions work.
