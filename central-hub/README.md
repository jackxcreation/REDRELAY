# RedRelay Central Cloud Hub v2.2.0

Hardened single-instance WebSocket router, multi-tenant Cloud Hub, and Infrastructure Control Panel.

## Deployment Model
- **Supported Model:** Single-instance WS router (`WEB_CONCURRENCY=1`). Live WS routing maps (`activeNodes`, `ownerSseStreams`, `clientSocketsBy*`, `nodeMetricsMap`) are process-local; durable metadata (`users`, `sessions`, `nodes`, `apiTokens`, `pairingSessions`, `alerts`) lives in MongoDB Atlas.
- **Health Endpoints:**
  - `GET /health/live` — Process liveness (200 while alive)
  - `GET /health/ready` — Dependency readiness (503 when MongoDB is disconnected or shutting down)
  - `GET /health` — Combined health (503 `degraded` when MongoDB is disconnected)

## Tests
`npm ci && npm test`
