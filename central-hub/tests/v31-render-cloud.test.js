"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { validateRenderKeepAliveUrl, registerCloudKeepAlive, unregisterCloudKeepAlive, getCloudPingState } = require("../src/relay");
const { User, Node } = require("../src/models");

test("models expose cloudBootstrapKeyHash on User and runtimeType/cloudMeta on Node", () => {
  assert.ok(User.schema.path("cloudBootstrapKeyHash"));
  assert.ok(Node.schema.path("runtimeType"));
  assert.ok(Node.schema.path("cloudMeta"));
});

test("validateRenderKeepAliveUrl enforces HTTPS, port 443, no creds, exact path & *.onrender.com in production", async () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(() => validateRenderKeepAliveUrl("http://127.0.0.1:10000/_redrelay/ping"), /https:\/\//i);
    await assert.rejects(() => validateRenderKeepAliveUrl("https://evil.example.com/_redrelay/ping"), /onrender\.com/i);
    await assert.rejects(() => validateRenderKeepAliveUrl("https://demo.onrender.com:8443/_redrelay/ping"), /port 443/i);
    await assert.rejects(() => validateRenderKeepAliveUrl("https://user:pass@demo.onrender.com/_redrelay/ping"), /credentials/i);
    await assert.rejects(() => validateRenderKeepAliveUrl("https://demo.onrender.com/other?x=1"), /\/_redrelay\/ping/i);
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test("registerCloudKeepAlive tracks and cleans up 5-min ping state", () => {
  registerCloudKeepAlive("nd_test_render", "owner_1", "https://demo-node.onrender.com/_redrelay/ping", "render");
  const st = getCloudPingState("nd_test_render");
  assert.equal(st.active, true);
  assert.equal(st.intervalMs, 300000);
  assert.equal(st.keepAliveUrl, "https://demo-node.onrender.com/_redrelay/ping");
  unregisterCloudKeepAlive("nd_test_render");
  assert.equal(getCloudPingState("nd_test_render"), null);
});
