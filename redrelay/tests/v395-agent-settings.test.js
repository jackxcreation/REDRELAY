"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { HubUplink } = require("../src/uplink");

test("v3.9.5: HubUplink.getSafeConfigSnapshot redacts secrets & applyConfigPatch updates Redis AOF/memory/thermal/S3 safely", async () => {
  const configCalls = [];
  let confWritten = false;
  const mockRedisMgr = {
    getAdminClient() {
      return {
        call: async (...args) => { configCalls.push(args); return "OK"; }
      };
    },
    writeRedisConfigFile() { confWritten = true; }
  };
  const cfg = {
    hubUrl: "https://redrelay.onrender.com",
    nodeId: "nd_test_set",
    nodeSecret: "rrs_top_secret",
    redisPassword: "pw_top_secret",
    agentAclPassword: "acl_admin_secret",
    redisMaxMemory: "384mb",
    redisEvictionPolicy: "noeviction",
    aofEnabled: true,
    powerOverride: "auto",
    thermalHardCutoffC: 46,
    telemetryIntervalMs: 15000,
    backupIntervalMin: 60,
    backupRetentionCount: 10,
    backupEncrypt: true,
    offsiteBackup: { enabled: true, endpoint: "https://r2.example.com", bucket: "b1", region: "auto", accessKeyId: "AK1", secretAccessKey: "super_secret_s3_key" }
  };
  const uplink = new HubUplink(cfg, mockRedisMgr);

  const snap = uplink.getSafeConfigSnapshot();
  const snapStr = JSON.stringify(snap);
  for (const leak of ["rrs_top_secret", "pw_top_secret", "acl_admin_secret", "super_secret_s3_key"]) {
    assert.equal(snapStr.includes(leak), false, "Snapshot leaked secret: " + leak);
  }
  assert.equal(snap.offsiteBackup.hasSecret, true);

  const res = await uplink.applyConfigPatch({
    redisMaxMemory: "512mb",
    redisEvictionPolicy: "allkeys-lru",
    aofEnabled: false,
    maxPipelineSize: 200,
    auditLogReads: true,
    thermalHardCutoffC: 58,
    telemetryIntervalMs: 10000,
    backupIntervalMin: 30,
    backupRetentionCount: 15,
    offsiteBackup: { enabled: true, endpoint: "https://r2.example.com", bucket: "b2", region: "auto", accessKeyId: "AK2", secretAccessKey: "" }
  });

  assert.equal(res.updated, true);
  assert.equal(confWritten, true);
  assert.ok(configCalls.some((c) => c[0] === "CONFIG" && c[2] === "maxmemory" && c[3] === "512mb"));
  assert.ok(configCalls.some((c) => c[0] === "CONFIG" && c[2] === "maxmemory-policy" && c[3] === "allkeys-lru"));
  assert.ok(configCalls.some((c) => c[0] === "CONFIG" && c[2] === "appendonly" && c[3] === "no"));
  assert.equal(cfg.thermalHardCutoffC, 58);
  assert.equal(cfg.maxPipelineSize, 200);
  assert.equal(cfg.auditLogReads, true);
  // Blank secret in update MUST preserve previously stored secret!
  assert.equal(cfg.offsiteBackup.secretAccessKey, "super_secret_s3_key");
  assert.equal(cfg.offsiteBackup.bucket, "b2");
  // Reject non-HTTPS S3 endpoint
  await assert.rejects(() => uplink.applyConfigPatch({ offsiteBackup: { endpoint: "http://insecure.example.com" } }), /https/i);
});
