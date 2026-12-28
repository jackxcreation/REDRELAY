"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("http");

const runtimeConfig = require("../src/runtime-config");
const { createAppControlService, attachAdminAppControlRoutes } = require("../src/admin-app-control");
const { isAppVersionBlocked, getMobileGlobalPolicy, getBlockedVersionsList } = require("../src/mobile-app-orchestrator");

describe("Admin App Control & Live Mobile Config", () => {
  beforeEach(() => {
    runtimeConfig.clearOverridesForTest();
  });

  afterEach(() => {
    runtimeConfig.clearOverridesForTest();
  });

  it("reads and updates mobile app config live via runtimeConfig without .env edits, pushing app_config_update to Android nodes", async () => {
    const sentFrames = [];
    const kicked = [];
    const activeNodes = new Map([
      ["nd_apk_1", {
        nodeId: "nd_apk_1",
        ownerId: "u1",
        deviceId: "dev_pixel_9",
        runtimeType: "android_app",
        appVersion: "3.3.0",
        appVersionCode: 30300,
        agentVersion: "3.3.0",
        ws: { readyState: 1 },
        deviceMeta: {
          deviceModel: "Pixel 9 Pro",
          androidApi: 35,
          ramGb: 12,
          cpuCores: 8,
          capabilityTier: "high",
          computedLimits: { maxLanPeers: 160, maxWebRtcPeers: 32, maxRelayTunnels: 48, maxInFlightCommands: 1024 },
          activeLanPeers: 12,
          activeWebRtcPeers: 3,
          activeRelayTunnels: 2,
          batteryPct: 88,
          isCharging: true,
          thermalState: "none"
        }
      }],
      ["nd_cli_1", {
        nodeId: "nd_cli_1",
        ownerId: "u1",
        deviceId: "dev_vps_1",
        runtimeType: "pc",
        agentVersion: "3.4.0",
        ws: { readyState: 1 }
      }]
    ]);

    const app = express();
    app.use(express.json());
    const svc = createAppControlService({
      activeNodes,
      sendAgentControlFrame: (rec, frame) => { sentFrames.push({ nodeId: rec.nodeId, frame }); return true; },
      disconnectNode: (nid, code, reason) => kicked.push({ nid, code, reason })
    });
    attachAdminAppControlRoutes(app, {
      requireVaultAuth: (req, _res, next) => { req.user = { _id: "u_founder", username: "founder" }; next(); },
      service: svc
    });

    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = srv.address().port;

      // 1. Live GET /api/admin/app-control exposes android_apk nodes + deviceMeta + outdatedApk flag
      const getRes = await fetch(`http://127.0.0.1:${port}/api/admin/app-control`);
      const data = await getRes.json();
      assert.equal(getRes.status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.devices.length, 1); // only android_apk node
      assert.equal(data.devices[0].nodeId, "nd_apk_1");
      assert.equal(data.devices[0].appVersion, "3.3.0");
      assert.equal(data.devices[0].outdatedApk, true); // < 3.4.0 default latest!
      assert.equal(data.devices[0].capabilityTier, "high");
      assert.equal(data.devices[0].computedLimits.maxLanPeers, 160);

      // 2. Live PATCH /api/admin/app-control/config updates version, blocked versions, autoTune & broadcasts app_config_update
      const patchRes = await fetch(`http://127.0.0.1:${port}/api/admin/app-control/config`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          androidLatestVersion: "3.5.0",
          androidForceUpdate: true,
          androidMaxLanOverride: 120,
          blockedAppVersions: ["3.0.1", "3.1.0"],
          maxAppWsPerUser: 9
        })
      });
      const patchJson = await patchRes.json();
      assert.equal(patchRes.status, 200);
      assert.equal(patchJson.pushedNodes, 1);
      assert.equal(getMobileGlobalPolicy().latestVersion, "3.5.0");
      assert.equal(getMobileGlobalPolicy().forceUpdate, true);
      assert.deepEqual(getBlockedVersionsList(), ["3.0.1", "3.1.0"]);
      assert.equal(isAppVersionBlocked("3.1.0"), true);
      assert.equal(isAppVersionBlocked("3.4.0"), false);
      assert.equal(runtimeConfig.get("maxAppWsPerUser"), 9);
      assert.equal(sentFrames.some((f) => f.nodeId === "nd_apk_1" && f.frame.type === "app_config_update" && f.frame.androidMaxLanOverride === 120), true);
      // Desktop CLI node must not receive Android app_config_update
      assert.equal(sentFrames.some((f) => f.nodeId === "nd_cli_1"), false);

      // 3. Remote actions: reload_config, kick, block_device, unblock_device
      await fetch(`http://127.0.0.1:${port}/api/admin/app-control/devices/nd_apk_1/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reload_config" })
      });
      assert.ok(sentFrames.length >= 2);

      await fetch(`http://127.0.0.1:${port}/api/admin/app-control/devices/nd_apk_1/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "block_device" })
      });
      assert.equal(svc.isDeviceBlocked("dev_pixel_9"), true);
      assert.equal(kicked.some((k) => k.nid === "nd_apk_1" && k.code === 4403), true);

      await fetch(`http://127.0.0.1:${port}/api/admin/app-control/devices/nd_apk_1/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unblock_device", deviceId: "dev_pixel_9" })
      });
      assert.equal(svc.isDeviceBlocked("dev_pixel_9"), false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});
