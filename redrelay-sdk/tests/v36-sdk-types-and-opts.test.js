"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { RedRelayClient } = require("../src/client");

test("v3.6 P1-02: index.d.ts declares retryIdempotentWrites & allowInsecure, and convenience methods forward ExecOptions", async () => {
  const dts = fs.readFileSync(path.join(__dirname, "..", "types", "index.d.ts"), "utf8");
  assert.ok(dts.includes("retryIdempotentWrites?: boolean;"));
  assert.ok(dts.includes("allowInsecure?: boolean;"));

  const client = new RedRelayClient({ url: "http://127.0.0.1:9", token: "jrt_test_token_123456", db: 0 });
  const seenOpts = [];
  client._sendFrame = async (_p, opts) => { seenOpts.push(opts); return { result: 1 }; };
  await client.incr("hits", { idempotencyKey: "k_incr_1", retryIdempotentWrites: true });
  assert.equal(seenOpts[0].idempotencyKey, "k_incr_1");
  assert.equal(seenOpts[0].retryIdempotentWrites, true);
  client.close();
});
