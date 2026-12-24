"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const rc = require("../src/render-connect");

test("api key plausibility rejects junk and header injection", () => {
  assert.equal(rc.isPlausibleRenderApiKey("rnd_abc123XYZ_4567890"), true);
  assert.equal(rc.isPlausibleRenderApiKey("short"), false);
  assert.equal(rc.isPlausibleRenderApiKey("key with spaces 123456"), false);
  assert.equal(rc.isPlausibleRenderApiKey("key\r\nInjected: 1"), false);
  assert.equal(rc.isPlausibleRenderApiKey(""), false);
});

test("owner/service id validation", () => {
  assert.equal(rc.isValidOwnerId("tea-abc123"), true);
  assert.equal(rc.isValidOwnerId("own-abc123"), true);
  assert.equal(rc.isValidOwnerId("srv-abc123"), false);
  assert.equal(rc.isValidServiceId("srv-abc123"), true);
  assert.equal(rc.isValidServiceId("tea-abc123"), false);
});

test("create payload: free singapore web_service, cloud key env, no render api key", () => {
  const p = rc.buildCreateServicePayload({
    ownerId: "tea-abc123", serviceName: "My Node!!", region: "singapore", plan: "free",
    hubUrl: "https://redrelay.onrender.com/", cloudKey: "rrc_secret", agentVersion: "3.2.4"
  });
  assert.equal(p.type, "web_service");
  assert.equal(p.name, "my-node");
  assert.equal(p.ownerId, "tea-abc123");
  assert.equal(p.autoDeployTrigger, "off");
  assert.equal(p.serviceDetails.runtime, "node");
  assert.equal(p.serviceDetails.plan, "free");
  assert.equal(p.serviceDetails.region, "singapore");
  assert.equal(p.serviceDetails.healthCheckPath, "/health");
  assert.match(p.serviceDetails.envSpecificDetails.buildCommand, /redrelay@3\.2\.4/);
  assert.equal(p.serviceDetails.envSpecificDetails.startCommand, "npx redrelay start");
  const env = Object.fromEntries(p.envVars.map((e) => [e.key, e.value]));
  assert.equal(env.REDRELAY_CLOUD_KEY, "rrc_secret");
  assert.equal(env.REDRELAY_HUB_URL, "https://redrelay.onrender.com");
  assert.ok(!JSON.stringify(p).includes("RENDER_API_KEY"));
});

test("bad region/plan fall back to singapore/free", () => {
  const p = rc.buildCreateServicePayload({ ownerId: "tea-x1234", region: "moon", plan: "pro_ultra", cloudKey: "rrc_x" });
  assert.equal(p.serviceDetails.region, "singapore");
  assert.equal(p.serviceDetails.plan, "free");
});

test("normalizeOwners handles cursor-wrapped list", () => {
  const owners = rc.normalizeOwners([
    { owner: { id: "tea-aaa111", name: "Jack WS", email: "a@b.c", type: "team" }, cursor: "x" },
    { owner: { id: "bad", name: "Nope" } }
  ]);
  assert.equal(owners.length, 1);
  assert.equal(owners[0].name, "Jack WS");
});

test("normalizeService extracts id/url/deployId", () => {
  const s = rc.normalizeService({ service: { id: "srv-xyz789", name: "n", suspended: "not_suspended", serviceDetails: { url: "https://n.onrender.com", region: "singapore", plan: "free" } }, deployId: "dep-1" });
  assert.equal(s.id, "srv-xyz789");
  assert.equal(s.url, "https://n.onrender.com");
  assert.equal(s.deployId, "dep-1");
});

test("renderApi sends bearer header, maps 401 to friendly 400", async () => {
  let seen = null;
  const okFetch = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, status: 200, text: async () => JSON.stringify([{ owner: { id: "tea-aaa111", name: "WS" } }]) };
  };
  const body = await rc.renderApi(okFetch, "rnd_testkey123456", "GET", "/owners?limit=20");
  assert.equal(seen.url, "https://api.render.com/v1/owners?limit=20");
  assert.equal(seen.opts.headers.Authorization, "Bearer rnd_testkey123456");
  assert.equal(rc.normalizeOwners(body).length, 1);

  const badFetch = async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ message: "unauthorized" }) });
  await assert.rejects(() => rc.renderApi(badFetch, "rnd_badkey1234567", "GET", "/owners"),
    (e) => e.statusCode === 400 && /rejected/.test(e.message));
});

test("orchestrator wires connect routes without leaking key to frontend", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "render-orchestrator.js"), "utf8");
  for (const route of ["/api/render/connect/status", "/api/render/connect/validate",
    "/api/render/connect/provision", "/api/render/connect/wake", "/api/render/connect/disconnect"]) {
    assert.ok(src.includes(route), "missing route " + route);
  }
  assert.ok(src.includes("encryptSecret(apiKey,"), "key must be encrypted at rest");
  assert.ok(!/res\.json\([^)]*apiKeyEnc/.test(src), "encrypted key must not be returned");
  assert.ok(src.includes("render_connect_provisioned"), "audit log expected");
});

test("frontend connect pane controls exist and call real routes", () => {
  const fe = fs.readFileSync(path.join(__dirname, "..", "public", "redrelay-render.js"), "utf8");
  for (const id of ["rrRenApiKeyIn", "rrRenConnectValidateBtn", "rrRenConnectProvisionBtn",
    "rrRenConnectWakeBtn", "rrRenConnectDisconnectBtn", "rrRenWorkspaceSel"]) {
    assert.ok(fe.includes(id), "missing control " + id);
  }
  for (const route of ["/api/render/connect/validate", "/api/render/connect/provision",
    "/api/render/connect/wake", "/api/render/connect/disconnect", "/api/render/connect/status"]) {
    assert.ok(fe.includes(route), "frontend missing call " + route);
  }
});
