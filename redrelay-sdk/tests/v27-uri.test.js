"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  RedRelayClient,
  RedRelayIORedis,
  parseRedRelayUri,
  buildRedRelayUri,
  maskRedRelayUri
} = require("../src");

test("v2.7: parseRedRelayUri parses single unified redrelay:// URI with token, db, node, app & options", () => {
  const uri = "redrelay://jrt_abc123secret@redrelay.onrender.com/4?node=nd_9988&app=ecom_api&consistency=fast&autoPipeline=true";
  const parsed = parseRedRelayUri(uri);
  assert.equal(parsed.url, "https://redrelay.onrender.com");
  assert.equal(parsed.token, "jrt_abc123secret");
  assert.equal(parsed.db, 4);
  assert.equal(parsed.nodeId, "nd_9988");
  assert.equal(parsed.app, "ecom_api");
  assert.equal(parsed.consistency, "fast");
  assert.equal(parsed.autoPipeline, true);

  // Also supports user:password@ style and localhost http://
  const local = parseRedRelayUri("redrelay://default:myMasterPass123@localhost:3000/2");
  assert.equal(local.url, "http://localhost:3000");
  assert.equal(local.token, "myMasterPass123");
  assert.equal(local.db, 2);

  // Build & mask round-trip
  const built = buildRedRelayUri({ baseUrl: "https://redrelay.onrender.com", token: "jrt_secret_987654", db: 3, nodeId: "nd_test", app: "shop" });
  assert.equal(built, "redrelay://jrt_secret_987654@redrelay.onrender.com/3?node=nd_test&app=shop");
  assert.equal(maskRedRelayUri(built), "redrelay://jrt_secret••••@redrelay.onrender.com/3?node=nd_test&app=shop");
});

test("v2.7: RedRelayIORedis & RedRelayClient work with single string URI or zero-arg process.env.REDRELAY_URI", () => {
  const uri = "redrelay://jrt_env_only_token@redrelay.onrender.com/5?node=nd_abc123&app=store";
  const c1 = new RedRelayClient(uri);
  assert.equal(c1.token, "jrt_env_only_token");
  assert.equal(c1.db, 5);
  assert.equal(c1.nodeId, "nd_abc123");
  assert.ok(c1.getWsUrl().includes("/v1/nd_abc123/db/5"));

  const prev = process.env.REDRELAY_URI;
  process.env.REDRELAY_URI = uri;
  try {
    const r = new RedRelayIORedis();
    assert.equal(r.client.token, "jrt_env_only_token");
    assert.equal(r.client.db, 5);
    assert.equal(r.client.app, "store");
  } finally {
    if (prev !== undefined) process.env.REDRELAY_URI = prev;
    else delete process.env.REDRELAY_URI;
  }
});


