"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { isRenderEnv, computeSafeRenderRedisMaxMemory, getRenderMetadata } = require("../src/platforms/render");
const { shouldAutoRunSetup } = require("../scripts/postinstall");

test("isRenderEnv detects Render env without triggering on normal PC/Termux", () => {
  assert.equal(isRenderEnv({ RENDER: "true", RENDER_SERVICE_ID: "srv-abc123" }), true);
  assert.equal(isRenderEnv({ RENDER_SERVICE_ID: "srv-xyz999" }), true);
  assert.equal(isRenderEnv({}), false);
  assert.equal(isRenderEnv({ TERMUX_VERSION: "0.118.0" }), false);
});

test("computeSafeRenderRedisMaxMemory caps 512MB Render container safely", () => {
  assert.equal(computeSafeRenderRedisMaxMemory({ totalMb: 512 }, {}), "230mb");
  assert.equal(computeSafeRenderRedisMaxMemory({ totalMb: 2048 }, {}), "921mb");
  assert.equal(computeSafeRenderRedisMaxMemory({ totalMb: 512 }, { REDRELAY_MAX_MEMORY: "180mb" }), "180mb");
});

test("getRenderMetadata produces deterministic deviceId & /_redrelay/ping URL", () => {
  const m = getRenderMetadata({
    RENDER: "true",
    RENDER_SERVICE_ID: "srv-123456",
    RENDER_SERVICE_NAME: "my-redis-node",
    RENDER_EXTERNAL_URL: "https://my-redis-node.onrender.com/",
    RENDER_REGION: "singapore",
    PORT: "10000"
  });
  assert.equal(m.deviceId, "render_srv-123456");
  assert.equal(m.keepAliveUrl, "https://my-redis-node.onrender.com/_redrelay/ping");
  assert.equal(m.port, 10000);
});

test("postinstall detects render mode cleanly when RENDER=true", () => {
  const d = shouldAutoRunSetup({ RENDER: "true", npm_config_global: "true" }, () => false, "linux");
  assert.equal(d.run, true);
  assert.equal(d.mode, "render");
});
