"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const models = require("../src/models");
const { buildConnectionUri, maskConnectionUri } = require("../src/db-logger");

test("v2.7: All MongoDB persistence models exist with timestamps & indexes", () => {
  for (const name of ["User", "Session", "Node", "DatabaseRecord", "ApiToken", "SystemConfig", "AuditLog", "ErrorLog", "PairingSession", "Alert"]) {
    assert.ok(models[name], "Expected Mongoose model: " + name);
  }
  assert.ok(models.User.schema.path("lastLoginAt"));
  assert.ok(models.User.schema.path("passwordUpdatedAt"));
  assert.ok(models.Session.schema.path("lastActiveAt"));
  assert.ok(models.ApiToken.schema.path("uriHint"));
  assert.ok(models.ApiToken.schema.path("usageCount"));
  assert.ok(models.DatabaseRecord.schema.path("dbIndex"));
  assert.ok(models.SystemConfig.schema.path("scope"));
  assert.ok(models.AuditLog.schema.path("category"));
  assert.ok(models.ErrorLog.schema.path("statusCode"));
});

test("v2.7: Unified REDRELAY_URI builder & masker generate single-line .env URIs safely", () => {
  const uri = buildConnectionUri({
    baseUrl: "https://redrelay.onrender.com",
    secret: "jrt_1234567890abcdef",
    db: 2,
    nodeId: "nd_node01",
    app: "ecom backend"
  });
  assert.equal(uri, "redrelay://jrt_1234567890abcdef@redrelay.onrender.com/2?node=nd_node01&app=ecom_backend");
  const masked = maskConnectionUri(uri);
  assert.equal(masked, "redrelay://••••cdef@redrelay.onrender.com/2?node=nd_node01&app=ecom_backend");
  assert.ok(!masked.includes("123456"), "Masked URI must never expose secret prefix");
});


