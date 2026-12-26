# RedRelay Local Dev Environment

Run the full RedRelay stack on your own machine — **local only, fake keys,
zero contact with production.** Pick one path.

## Path A: Docker (one command)

```bash
git clone <repo> && cd REDRELAY
docker compose up --build
```

Open http://localhost:3000 — hub + MongoDB 7 + Redis 7 are running with
healthchecks. First run downloads images once; after that it starts in
seconds. Stop with `Ctrl+C`, wipe data with `docker compose down -v`.

Optional Redis 8 (compatibility testing): `docker compose --profile redis8 up redis8`
(Redis 8 on port 6380).

## Path B: Node (no Docker)

```bash
node dev/setup-local.js     # checks Node/Mongo/Redis, writes central-hub/.env.local-dev
cd central-hub
npm install
# load local env, then:
npm run dev                 # http://localhost:3000
```

You need local MongoDB and Redis (setup script prints free options:
Atlas free tier, Termux Redis, WSL2, Memurai). It installs nothing and
never touches your existing `env.js` / `.env`.

## First steps (both paths)

1. Open http://localhost:3000 and sign up with username **`localdev`**
   (founder of your local hub only).
2. Optional seed: `node dev/seed/seed-local.js` (local-only, idempotent).
3. Create a database in the console, copy its `REDRELAY_URI`.
4. Run an SDK example against your local hub:
   - Node: `REDRELAY_URI='redrelay://<local-token>@localhost:3000/0' node dev/examples/node-example.js`
   - Edge: `dev/examples/edge-example.js`
   - Python: `dev/examples/python-example.py`
5. Run the compatibility lab: see `compat/README.md`.
6. Make your change, run tests, open a pull request.

## Safety

- Every value in `docker-compose.yml` and `dev/env.local-dev.example` is a
  **fake local-only value**. Never reuse them anywhere real.
- This stack binds to `127.0.0.1` only and never calls the production hub.
- Never paste a production `REDRELAY_URI` or real secret into local files.

## License

RedRelay is open-source software licensed under the **Apache License 2.0** (see root `LICENSE` and `NOTICE`).
Contributions (tests, fixes, docs) are welcome; ownership stays with the
project owner. See the root `LICENSE`.
