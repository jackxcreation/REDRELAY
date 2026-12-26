"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayClient, RedRelayEdgeClient, RedRelayIORedis } = require("../src");

test("v9.2 Audit P1: RedRelayEdgeClient enforces client-side AbortController timeout on cmd & pipeline", async () => {
  const slowFetch = (_url, init) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => {
      reject(new Error("slowFetch keep-alive expired before AbortController fired"));
    }, 5000);
    const onAbort = () => {
      clearTimeout(keepAlive);
      reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    if (init?.signal?.aborted) return onAbort();
    init?.signal?.addEventListener("abort", onAbort, { once: true });
  });

  const edge = new RedRelayEdgeClient({
    uri: "redrelay://jrt_edge_timeout_test_123@redrelay.onrender.com/0?node=nd_t1",
    timeoutMs: 150,
    fetch: slowFetch
  });

  await assert.rejects(
    () => edge.get("slow:key", { timeoutMs: 120 }),
    (err) => err && err.code === "ETIMEDOUT" && err.statusCode === 504
  );
  await assert.rejects(
    () => edge.pipeline([["PING"]], { timeoutMs: 120 }),
    (err) => err && err.code === "ETIMEDOUT" && err.statusCode === 504
  );
});

test("v9.2 Audit P1/P2: RedRelayIORedis does not throw unhandled 'error' event when no error listener is attached", async () => {
  const client = new RedRelayClient(
    "redrelay://jrt_io_err_test_123456@redrelay.onrender.com/0?node=nd_t1",
    { autoReconnect: false }
  );
  client.connect = async () => {
    throw new Error("Simulated Hub unreachable");
  };
  const io = new RedRelayIORedis(client);
  const seen = [];
  const onErr = (e) => seen.push(e.message);

  try {
    // No io.on("error", ...) attached -> must reject cleanly without crashing EventEmitter
    await assert.rejects(() => io.ping(), /Simulated Hub unreachable/);

    // When listener IS attached -> it still receives the error event
    io.on("error", onErr);
    await assert.rejects(() => io.ping(), /Simulated Hub unreachable/);
    assert.deepEqual(seen, ["Simulated Hub unreachable"]);
  } finally {
    io.removeListener("error", onErr);
    if (typeof io.disconnect === "function") {
      io.disconnect();
    } else if (typeof io.quit === "function") {
      await io.quit().catch(() => {});
    }
    client.close();
  }
});