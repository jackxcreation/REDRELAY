"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { WebSocketServer } = require("ws");
const { RedRelayClient, RedRelayIORedis } = require("../src/index");

function startMockRelay() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/v1/ws-ticket") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, ticket: "rrt_mock_ticket_123" }));
      }
      res.writeHead(404); res.end();
    });
    const wss = new WebSocketServer({ server });
    let connections = 0, lastSdkTag = null, pipelineFrames = 0, ignorePings = false, failNextGetOnce = false;
    wss.on("connection", (ws, req) => {
      connections++;
      lastSdkTag = new URL(req.url, "http://127.0.0.1").searchParams.get("sdk");
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8"));
        if (msg.type === "ping") { if (!ignorePings) ws.send(JSON.stringify({ id: msg.id, ok: true, type: "pong" })); return; }
        if (msg.cmd && msg.cmd[0] === "SLOW_TIMEOUT") return;
        if (msg.cmd && msg.cmd[0] === "DROP_SOCKET") { ws.close(1012, "Restart"); return; }
        if (failNextGetOnce && msg.cmd && msg.cmd[0] === "GET") { failNextGetOnce = false; ws.close(1012, "Transient drop"); return; }

        const timings = { redis_ms: 0.4, agent_queue_wait_ms: 0.1, agent_processing_ms: 0.9, hub_processing_ms: 0.3, hub_agent_rtt_ms: 12.1 };
        if (msg.pipeline) {
          pipelineFrames++;
          return ws.send(JSON.stringify({ id: msg.id, correlationId: msg.correlationId, ok: true, results: msg.pipeline.map((c) => "P:" + c[0] + ":" + (c[1] || "")), succeeded: msg.pipeline.length, failed: 0, partialFailure: false, timings }));
        }
        const op = msg.cmd[0];
        let result = "OK";
        if (op === "PING") result = "PONG";
        else if (op === "GET") result = "VAL:" + msg.cmd[1];
        else if (op === "MGET") result = msg.cmd.slice(1).map((k) => "VAL:" + k);
        else if (["DEL", "EXPIRE", "EXISTS", "INCR", "HSET", "LPUSH"].includes(op)) result = 1;
        else if (op === "TTL") result = 60;
        else if (op === "HGETALL") result = { a: "1" };
        ws.send(JSON.stringify({ id: msg.id, correlationId: msg.correlationId, ok: true, cached: msg.consistency === "fast", result, timings }));
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({
      url: "http://127.0.0.1:" + server.address().port,
      getConnections: () => connections,
      getLastSdkTag: () => lastSdkTag,
      getPipelineFrames: () => pipelineFrames,
      setIgnorePings: (v) => { ignorePings = v; },
      armFailNextGetOnce: () => { failNextGetOnce = true; },
      close: () => new Promise((r) => { wss.close(); server.close(r); })
    }));
  });
}

test("v2.3: SDK never records fake 0ms latency on disconnected failures", async () => {
  const dc = new RedRelayClient({ url: "http://127.0.0.1:1", token: "jrt_test", retryReads: false });
  await assert.rejects(() => dc.get("k1"), /disconnected/);
  const m = dc.getLatencyMetrics();
  assert.equal(m.disconnectedCount, 1);
  assert.equal(m.measured, false);
  assert.equal(m.e2e_rtt_ms, null);
});

test("v2.3: Client supports auto-pipelining, safe read retry, pong watchdog, fast mode & ioredis adapter", async () => {
  const mock = await startMockRelay();
  const client = new RedRelayClient({ url: mock.url, token: "jrt_mock_token", db: 0, timeoutMs: 400, autoPipeline: true });
  try {
    await client.connect();
    assert.equal(mock.getLastSdkTag(), "redrelay-sdk/" + require("../package.json").version);

    // Same-tick commands automatically batch into 1 pipeline frame!
    const beforePipes = mock.getPipelineFrames();
    const [r1, r2, r3] = await Promise.all([client.get("a"), client.get("b"), client.get("c")]);
    assert.equal(mock.getPipelineFrames(), beforePipes + 1, "Same-tick commands must batch into 1 pipeline frame");
    assert.equal(r1, "P:GET:a"); assert.equal(r2, "P:GET:b"); assert.equal(r3, "P:GET:c");

    // Fast consistency mode
    const fastOut = await client.cmd(["GET", "hotKey"], { consistency: "fast" });
    assert.equal(fastOut.cached, true);
    assert.equal(client.getLatencyMetrics().fastCacheHits, 1);

    // Safe 1-time read auto-retry on transient socket drop
    const direct = new RedRelayClient({ url: mock.url, token: "jrt_mock_token", db: 0, retryReads: true });
    await direct.connect();
    mock.armFailNextGetOnce();
    const retriedVal = await direct.get("retry_key");
    assert.equal(retriedVal, "VAL:retry_key");
    assert.equal(direct.getLatencyMetrics().retriedReads, 1);
    direct.close();

    // Pong watchdog detects half-open socket & terminates/reconnects
    const watchdogClient = new RedRelayClient({ url: mock.url, token: "jrt_mock_token", db: 0, pingIntervalMs: 80 });
    await watchdogClient.connect();
    const connBefore = mock.getConnections();
    mock.setIgnorePings(true);
    await new Promise((r) => setTimeout(r, 320));
    mock.setIgnorePings(false);
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(mock.getConnections() > connBefore, "Pong watchdog should terminate dead socket and reconnect");
    watchdogClient.close();

    // Drop-in ioredis adapter
    const redis = new RedRelayIORedis({ url: mock.url, token: "jrt_mock_token", db: 0 });
    assert.equal(await redis.set("u:1", "jack", "EX", 60), "OK");
    assert.equal(await redis.get("u:1"), "VAL:u:1");
    assert.deepEqual(await redis.hgetall("u:1"), { a: "1" });
    const pipeTuples = await redis.pipeline().set("p1", "1").get("p1").exec();
    assert.equal(pipeTuples.length, 2);
    assert.equal(pipeTuples[0][0], null);
    await redis.quit();
  } finally {
    client.close();
    await mock.close();
  }
});

test("v2.4: RedRelayClient defaults to central hub https://redrelay.onrender.com when url omitted", () => {
  const prev = process.env.REDRELAY_URL;
  delete process.env.REDRELAY_URL;
  try {
    const c = new RedRelayClient({ token: "jrt_default_test" });
    assert.equal(c.baseUrl, "https://redrelay.onrender.com");
  } finally {
    if (prev !== undefined) process.env.REDRELAY_URL = prev;
  }
});
