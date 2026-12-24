"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedRelayEdgeClient } = require("../src/edge");

function fakeFetch(result, calls) {
  return async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const payload = url.endsWith("/pipeline")
      ? { ok: true, results: result }
      : { ok: true, result };
    return { ok: true, status: 200, json: async () => payload };
  };
}

test("v102: allowInsecure is honoured for uri/url and REDRELAY_URI parsing", () => {
  const edge = new RedRelayEdgeClient({
    uri: "http://jrt_tok@remote-host.com/0",
    allowInsecure: true,
    fetch: async () => { throw new Error("not called"); }
  });
  assert.equal(edge.baseUrl, "http://remote-host.com");
  assert.equal(edge.db, 0);

  assert.throws(
    () => new RedRelayEdgeClient({ uri: "http://jrt_tok@remote-host.com/0" }),
    /Plaintext http/
  );

  const saved = process.env.REDRELAY_URI;
  try {
    process.env.REDRELAY_URI = "http://jrt_tok@remote-host.com/3";
    const fromEnv = new RedRelayEdgeClient({ allowInsecure: true, fetch: async () => {} });
    assert.equal(fromEnv.baseUrl, "http://remote-host.com");
    assert.equal(fromEnv.db, 3);
    assert.throws(() => new RedRelayEdgeClient({ fetch: async () => {} }), /Plaintext http/);
  } finally {
    if (saved === undefined) delete process.env.REDRELAY_URI;
    else process.env.REDRELAY_URI = saved;
  }
});

test("v102: db index is validated as an integer in 0..31", () => {
  for (const db of [-1, 32, 99, NaN, 1.5, "abc", "", true]) {
    assert.throws(
      () => new RedRelayEdgeClient({ token: "jrt_tok", db, fetch: async () => {} }),
      RangeError,
      "db=" + String(db)
    );
  }
  for (const [db, expected] of [[0, 0], [31, 31], ["2", 2], [undefined, 0]]) {
    const edge = new RedRelayEdgeClient({ token: "jrt_tok", db, fetch: async () => {} });
    assert.equal(edge.db, expected);
  }
});

test("v102: pipeline forwards consistency and idempotency headers like cmd", async () => {
  const calls = [];
  const edge = new RedRelayEdgeClient({
    token: "jrt_tok",
    consistency: "strong",
    fetch: fakeFetch(["PONG", "OK"], calls)
  });
  const out = await edge.pipeline([["PING"], ["SET", "k", "v"]], {
    consistency: "fast",
    idempotencyKey: "pipe-1"
  });
  assert.deepEqual(out, ["PONG", "OK"]);
  assert.ok(calls[0].url.endsWith("/db/0/pipeline"));
  assert.equal(calls[0].headers["X-RedRelay-Consistency"], "fast");
  assert.equal(calls[0].headers["X-Idempotency-Key"], "pipe-1");
  assert.equal(calls[0].headers["X-Redis-Atomic"], "false");

  await edge.multi([["PING"]], { idempotencyKey: "multi-1" });
  assert.equal(calls[1].headers["X-RedRelay-Consistency"], "strong");
  assert.equal(calls[1].headers["X-Idempotency-Key"], "multi-1");
  assert.equal(calls[1].headers["X-Redis-Atomic"], "true");

  await edge.pipeline([["PING"]]);
  assert.equal(calls[2].headers["X-RedRelay-Consistency"], "strong");
  assert.equal(calls[2].headers["X-Idempotency-Key"], undefined);
});

test("v102: del accepts an optional trailing opts object", async () => {
  const calls = [];
  const edge = new RedRelayEdgeClient({ token: "jrt_tok", fetch: fakeFetch(2, calls) });

  assert.equal(await edge.del("k1", "k2"), 2);
  assert.deepEqual(calls[0].body, ["DEL", "k1", "k2"]);
  assert.equal(calls[0].headers["X-Idempotency-Key"], undefined);

  assert.equal(await edge.del("k1", "k2", { consistency: "fast", idempotencyKey: "del-1" }), 2);
  assert.deepEqual(calls[1].body, ["DEL", "k1", "k2"]);
  assert.equal(calls[1].headers["X-RedRelay-Consistency"], "fast");
  assert.equal(calls[1].headers["X-Idempotency-Key"], "del-1");

  assert.equal(await edge.del("only", { idempotencyKey: "del-2" }), 2);
  assert.deepEqual(calls[2].body, ["DEL", "only"]);
  assert.equal(calls[2].headers["X-Idempotency-Key"], "del-2");
});

test("v102: hgetall normalizes flat arrays and passes objects/null through", async () => {
  const cases = [
    [["f1", "v1", "f2", "v2"], { f1: "v1", f2: "v2" }],
    [[], {}],
    [{ f1: "v1" }, { f1: "v1" }],
    [null, null]
  ];
  for (const [wire, expected] of cases) {
    const calls = [];
    const edge = new RedRelayEdgeClient({ token: "jrt_tok", fetch: fakeFetch(wire, calls) });
    assert.deepEqual(await edge.hgetall("hash"), expected);
    assert.deepEqual(calls[0].body, ["HGETALL", "hash"]);
  }
});
