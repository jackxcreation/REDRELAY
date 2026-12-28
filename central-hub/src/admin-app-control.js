"use strict";

const mongoose = require("mongoose");
const runtimeConfig = require("./runtime-config");
const {
  getBlockedVersionsList,
  isAppVersionBlocked,
  saveMobileGlobalPolicy,
  broadcastPolicyToAllApps,
  broadcastToAllAppSockets,
  getAppWsStats
} = require("./mobile-app-orchestrator");

const BLOCKED_DEVICES_SCOPE = "app_control_blocked_devices";

function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/[^0-9.]/g, "").split(".").map((n) => Number(n) || 0);
  const pb = String(b || "0.0.0").replace(/[^0-9.]/g, "").split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

const APP_CONFIG_KEYS = [
  "androidApkUrl",
  "androidLatestVersion",
  "androidMinVersion",
  "androidForceUpdate",
  "androidReleaseNotes",
  "androidMaintenanceMode",
  "androidMaintenanceMessage",
  "maxAppWsPerUser",
  "maxAppWsPerIp",
  "maxAppWsGlobal",
  "androidAutoTuneEnabled",
  "androidMaxLanOverride",
  "androidMaxWebRtcOverride",
  "androidMaxRelayOverride",
  "androidMaxInFlightOverride",
  "blockedAppVersions"
];

function createAppControlService(deps = {}) {
  const blockedDeviceIds = new Set();
  const SystemConfig = deps.SystemConfig;
  const Node = deps.Node;
  const MobileAppDevice = deps.MobileAppDevice;
  const activeNodes = deps.activeNodes;
  const sendAgentControlFrame = deps.sendAgentControlFrame;
  const disconnectNode = deps.disconnectNode;
  const pushAdminAudit = typeof deps.pushAdminAudit === "function" ? deps.pushAdminAudit : () => {};

  async function loadBlockedDevicesFromDb() {
    if (!SystemConfig || mongoose.connection.readyState !== 1) return blockedDeviceIds;
    try {
      const doc = await SystemConfig.findOne({ ownerId: "global", nodeId: "global", scope: BLOCKED_DEVICES_SCOPE }).lean();
      const arr = doc && doc.config && Array.isArray(doc.config.deviceIds) ? doc.config.deviceIds : [];
      blockedDeviceIds.clear();
      for (const id of arr) {
        const clean = String(id || "").trim();
        if (clean) blockedDeviceIds.add(clean);
      }
    } catch {}
    return blockedDeviceIds;
  }

  async function persistBlockedDevices() {
    if (!SystemConfig || mongoose.connection.readyState !== 1) return;
    await SystemConfig.updateOne(
      { ownerId: "global", nodeId: "global", scope: BLOCKED_DEVICES_SCOPE },
      { $set: { config: { deviceIds: Array.from(blockedDeviceIds) }, updatedAt: new Date() } },
      { upsert: true }
    ).catch(() => {});
  }

  function isDeviceBlocked(deviceId) {
    const id = String(deviceId || "").trim();
    return Boolean(id && blockedDeviceIds.has(id));
  }

  function buildAppConfigSnapshot() {
    const out = {};
    for (const k of APP_CONFIG_KEYS) {
      out[k] = runtimeConfig.get(k);
    }
    out.blockedVersionsList = getBlockedVersionsList();
    return out;
  }

  function buildAppConfigPushPayload() {
    return {
      type: "app_config_update",
      androidAutoTuneEnabled: runtimeConfig.get("androidAutoTuneEnabled") !== false,
      androidMaxLanOverride: Number(runtimeConfig.get("androidMaxLanOverride") || 0),
      androidMaxWebRtcOverride: Number(runtimeConfig.get("androidMaxWebRtcOverride") || 0),
      androidMaxRelayOverride: Number(runtimeConfig.get("androidMaxRelayOverride") || 0),
      androidMaxInFlightOverride: Number(runtimeConfig.get("androidMaxInFlightOverride") || 0),
      androidLatestVersion: String(runtimeConfig.get("androidLatestVersion") || "3.4.0"),
      androidMinVersion: String(runtimeConfig.get("androidMinVersion") || "1.0.0"),
      androidForceUpdate: Boolean(runtimeConfig.get("androidForceUpdate")),
      androidMaintenanceMode: Boolean(runtimeConfig.get("androidMaintenanceMode")),
      androidMaintenanceMessage: String(runtimeConfig.get("androidMaintenanceMessage") || "")
    };
  }

  function broadcastAppConfigToConnectedNodes() {
    if (!activeNodes || typeof sendAgentControlFrame !== "function") return 0;
    const frame = buildAppConfigPushPayload();
    let count = 0;
    for (const rec of activeNodes.values()) {
      if (!rec || !rec.ws || rec.ws.readyState !== 1) continue;
      if (isAndroidNodeRecord(rec)) {
        if (sendAgentControlFrame(rec, frame)) count++;
      }
    }
    return count;
  }

  function isAndroidNodeRecord(rec) {
    if (!rec) return false;
    const rt = String(rec.runtimeType || "").toLowerCase();
    return rt === "android_app" || rt === "android" || Boolean(rec.appVersion && rec.deviceMeta && rec.deviceMeta.androidApi);
  }

  async function listConnectedAndKnownAndroidDevices() {
    const latestVer = String(runtimeConfig.get("androidLatestVersion") || "3.4.0");
    const minVer = String(runtimeConfig.get("androidMinVersion") || "1.0.0");
    const byNode = new Map();

    // Load persisted Android nodes if DB is online
    if (Node && mongoose.connection.readyState === 1) {
      const dbNodes = await Node.find({
        $or: [{ runtimeType: "android_app" }, { clientOrigin: "android_app" }]
      }).sort({ updatedAt: -1 }).limit(150).lean().catch(() => []);
      for (const n of dbNodes) {
        const dm = n.deviceMeta && typeof n.deviceMeta === "object" ? n.deviceMeta : {};
        const appVer = n.appVersion || dm.appVersion || n.agentVersion || "3.4.0";
        byNode.set(n.nodeId, {
          nodeId: n.nodeId,
          deviceId: n.deviceId,
          ownerId: String(n.ownerId || ""),
          nodeName: n.nodeName || n.deviceId,
          online: false,
          runtimeType: n.runtimeType || "android_app",
          appVersion,
          appVersionCode: n.appVersionCode || dm.appVersionCode || 0,
          deviceModel: dm.deviceModel || (n.profile && n.profile.deviceName) || "Android Device",
          ramGb: dm.ramGb || null,
          cpuCores: dm.cpuCores || null,
          androidApi: dm.androidApi || null,
          capabilityTier: dm.capabilityTier || null,
          computedLimits: dm.computedLimits || null,
          activeLanPeers: Number(dm.activeLanPeers || 0),
          activeWebRtcPeers: Number(dm.activeWebRtcPeers || 0),
          activeRelayTunnels: Number(dm.activeRelayTunnels || 0),
          batteryPct: dm.batteryPct ?? null,
          isCharging: Boolean(dm.isCharging),
          thermalState: dm.thermalState || "normal",
          outdatedApk: compareSemver(appVer, latestVer) < 0,
          belowMinApk: compareSemver(appVer, minVer) < 0,
          blockedVersion: isAppVersionBlocked(appVer),
          deviceBlocked: isDeviceBlocked(n.deviceId),
          lastHeartbeatAt: n.lastSeenAt || null
        });
      }
    }

    // Merge live active WS records (live data always takes precedence)
    if (activeNodes) {
      for (const rec of activeNodes.values()) {
        if (!rec || !isAndroidNodeRecord(rec)) continue;
        const dm = rec.deviceMeta && typeof rec.deviceMeta === "object" ? rec.deviceMeta : {};
        const appVer = rec.appVersion || dm.appVersion || rec.agentVersion || "3.4.0";
        const devId = rec.deviceId || dm.deviceId || rec.nodeId;
        const prev = byNode.get(rec.nodeId) || {};
        byNode.set(rec.nodeId, {
          ...prev,
          nodeId: rec.nodeId,
          deviceId: devId,
          ownerId: String(rec.ownerId || prev.ownerId || ""),
          nodeName: prev.nodeName || dm.deviceModel || rec.nodeId,
          online: Boolean(rec.ws && rec.ws.readyState === 1),
          runtimeType: "android_app",
          appVersion: appVer,
          appVersionCode: rec.appVersionCode || dm.appVersionCode || 0,
          deviceModel: dm.deviceModel || prev.deviceModel || "Android Device",
          ramGb: dm.ramGb ?? prev.ramGb ?? null,
          cpuCores: dm.cpuCores ?? prev.cpuCores ?? null,
          androidApi: dm.androidApi ?? prev.androidApi ?? null,
          capabilityTier: dm.capabilityTier || prev.capabilityTier || "mid",
          computedLimits: dm.computedLimits || prev.computedLimits || null,
          activeLanPeers: Number(dm.activeLanPeers ?? prev.activeLanPeers ?? 0),
          activeWebRtcPeers: Number(dm.activeWebRtcPeers ?? prev.activeWebRtcPeers ?? 0),
          activeRelayTunnels: Number(dm.activeRelayTunnels ?? prev.activeRelayTunnels ?? 0),
          batteryPct: dm.batteryPct ?? prev.batteryPct ?? null,
          isCharging: Boolean(dm.isCharging),
          thermalState: dm.thermalState || prev.thermalState || "none",
          outdatedApk: compareSemver(appVer, latestVer) < 0,
          belowMinApk: compareSemver(appVer, minVer) < 0,
          blockedVersion: isAppVersionBlocked(appVer),
          deviceBlocked: isDeviceBlocked(devId),
          lastHeartbeatAt: rec.lastHeartbeatAt || prev.lastHeartbeatAt || null
        });
      }
    }

    return Array.from(byNode.values()).sort((a, b) => Number(b.online) - Number(a.online));
  }

  async function updateAppControlConfig(patch, actor = "admin", { persist = true } = {}) {
    const b = patch || {};
    const changed = [];
    for (const k of APP_CONFIG_KEYS) {
      let val = b[k];
      if (val === undefined) continue;
      if (k === "blockedAppVersions" && Array.isArray(val)) {
        val = val.map((x) => String(x || "").trim()).filter(Boolean).join(", ");
      }
      await runtimeConfig.set(k, val, { actor, persist });
      changed.push(k);
    }

    // Keep PlatformSetting mobile_app_global_policy aligned for backward compat & /ws/app policy sync
    await saveMobileGlobalPolicy({
      apkUrl: String(runtimeConfig.get("androidApkUrl") || ""),
      latestVersion: String(runtimeConfig.get("androidLatestVersion") || "3.4.0"),
      minVersion: String(runtimeConfig.get("androidMinVersion") || "1.0.0"),
      forceUpdate: Boolean(runtimeConfig.get("androidForceUpdate")),
      releaseNotes: String(runtimeConfig.get("androidReleaseNotes") || ""),
      maintenance: {
        enabled: Boolean(runtimeConfig.get("androidMaintenanceMode")),
        mode: Boolean(runtimeConfig.get("androidMaintenanceMode")) ? "block" : "banner",
        title: "Scheduled Maintenance",
        message: String(runtimeConfig.get("androidMaintenanceMessage") || "")
      }
    }, actor).catch(() => {});

    const pushedNodes = broadcastAppConfigToConnectedNodes();
    broadcastPolicyToAllApps().catch(() => {});
    pushAdminAudit({
      action: "app_control_config_updated",
      level: "info",
      actor,
      message: "Updated App Control keys: " + (changed.join(", ") || "none") + " (pushed to " + pushedNodes + " node(s))"
    });

    return { ok: true, changed, pushedNodes, config: buildAppConfigSnapshot() };
  }

  async function executeDeviceAction(nodeId, action, payload = {}, actor = "admin") {
    const cleanId = String(nodeId || "").trim();
    const act = String(action || "").trim().toLowerCase();
    const rec = activeNodes ? activeNodes.get(cleanId) : null;
    const dbNode = (!rec && Node && mongoose.connection.readyState === 1)
      ? await Node.findOne({ nodeId: cleanId }).lean().catch(() => null)
      : null;
    const deviceId = String((payload && payload.deviceId) || (rec && rec.deviceId) || (dbNode && dbNode.deviceId) || cleanId).trim();

    if (act === "push_update_prompt") {
      if (!rec) throw Object.assign(new Error("Android node is offline"), { statusCode: 404 });
      const sent = sendAgentControlFrame(rec, {
        type: "push_update_prompt",
        latestVersion: String(runtimeConfig.get("androidLatestVersion") || "3.4.0"),
        apkUrl: String(runtimeConfig.get("androidApkUrl") || ""),
        forceUpdate: Boolean(runtimeConfig.get("androidForceUpdate")),
        releaseNotes: String(runtimeConfig.get("androidReleaseNotes") || "")
      });
      pushAdminAudit({ action: "app_push_update_prompt", level: "info", actor, message: `Sent update prompt to ${cleanId}` });
      return { ok: true, action: act, delivered: Boolean(sent) };
    }

    if (act === "reload_config") {
      if (!rec) throw Object.assign(new Error("Android node is offline"), { statusCode: 404 });
      const sent = sendAgentControlFrame(rec, buildAppConfigPushPayload());
      pushAdminAudit({ action: "app_reload_config", level: "info", actor, message: `Synced dynamic limits to ${cleanId}` });
      return { ok: true, action: act, delivered: Boolean(sent) };
    }

    if (act === "toggle_relay_mode") {
      if (!rec) throw Object.assign(new Error("Android node is offline"), { statusCode: 404 });
      const enabled = Boolean(payload && payload.enabled);
      const sent = sendAgentControlFrame(rec, { type: "toggle_relay_mode", enabled });
      pushAdminAudit({ action: "app_toggle_relay", level: "info", actor, message: `Toggled relay mode (${enabled}) on ${cleanId}` });
      return { ok: true, action: act, enabled, delivered: Boolean(sent) };
    }

    if (act === "reconnect") {
      if (!rec) throw Object.assign(new Error("Android node is offline"), { statusCode: 404 });
      sendAgentControlFrame(rec, { type: "reconnect", afterMs: 1200 });
      if (typeof disconnectNode === "function") disconnectNode(cleanId, 1000, "Admin requested reconnect");
      pushAdminAudit({ action: "app_reconnect", level: "info", actor, message: `Reconnected ${cleanId}` });
      return { ok: true, action: act };
    }

    if (act === "kick" || act === "disconnect") {
      if (typeof disconnectNode === "function") disconnectNode(cleanId, 4408, "Disconnected by Founder App Control");
      pushAdminAudit({ action: "app_kick_device", level: "warn", actor, message: `Kicked Android node ${cleanId}` });
      return { ok: true, action: act };
    }

    if (act === "block_device") {
      blockedDeviceIds.add(deviceId);
      await persistBlockedDevices();
      if (MobileAppDevice && mongoose.connection.readyState === 1) {
        await MobileAppDevice.updateMany({ deviceId }, { $set: { banned: true, banReason: String((payload && payload.reason) || "Blocked by administrator") } }).catch(() => {});
      }
      if (typeof disconnectNode === "function") disconnectNode(cleanId, 4403, "Device blocked by administrator");
      pushAdminAudit({ action: "app_block_device", level: "error", actor, message: `Blocked device ${deviceId} (node ${cleanId})` });
      return { ok: true, action: act, deviceId, blocked: true };
    }

    if (act === "unblock_device") {
      blockedDeviceIds.delete(deviceId);
      await persistBlockedDevices();
      if (MobileAppDevice && mongoose.connection.readyState === 1) {
        await MobileAppDevice.updateMany({ deviceId }, { $set: { banned: false, banReason: "" } }).catch(() => {});
      }
      pushAdminAudit({ action: "app_unblock_device", level: "info", actor, message: `Unblocked device ${deviceId}` });
      return { ok: true, action: act, deviceId, blocked: false };
    }

    throw Object.assign(new Error("Unsupported app-control device action: " + act), { statusCode: 400 });
  }

  function broadcastNotice(message, actor = "admin") {
    const clean = String(message || "").trim().slice(0, 320);
    if (!clean) throw Object.assign(new Error("Broadcast message is required"), { statusCode: 400 });
    let nodeCount = 0;
    if (activeNodes && typeof sendAgentControlFrame === "function") {
      for (const rec of activeNodes.values()) {
        if (rec && rec.ws && rec.ws.readyState === 1 && isAndroidNodeRecord(rec)) {
          if (sendAgentControlFrame(rec, { type: "admin_notice", message: clean, ts: new Date().toISOString() })) nodeCount++;
        }
      }
    }
    const appWsCount = broadcastToAllAppSockets({ type: "admin_notice", message: clean, ts: new Date().toISOString() });
    pushAdminAudit({ action: "app_broadcast_notice", level: "info", actor, message: `Broadcasted notice to ${nodeCount} node(s) / ${appWsCount} app socket(s): ${clean}` });
    return { ok: true, deliveredNodes: nodeCount, deliveredAppWs: appWsCount };
  }

  return {
    loadBlockedDevicesFromDb,
    isDeviceBlocked,
    buildAppConfigSnapshot,
    listConnectedAndKnownAndroidDevices,
    updateAppControlConfig,
    executeDeviceAction,
    broadcastNotice,
    blockedDeviceIds
  };
}

function attachAdminAppControlRoutes(app, deps) {
  const { requireVaultAuth } = deps;
  const service = deps.service || createAppControlService(deps);

  app.get("/api/admin/app-control", requireVaultAuth, async (_req, res) => {
    try {
      const devices = await service.listConnectedAndKnownAndroidDevices();
      res.json({
        ok: true,
        config: service.buildAppConfigSnapshot(),
        blockedDevices: Array.from(service.blockedDeviceIds),
        activeAppWsStats: getAppWsStats(),
        devices
      });
    } catch (err) {
      res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  app.patch("/api/admin/app-control/config", requireVaultAuth, async (req, res) => {
    try {
      const actor = (req.user && req.user.username) || "founder";
      const out = await service.updateAppControlConfig(req.body || {}, actor);
      res.json(out);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/admin/app-control/devices/:nodeId/action", requireVaultAuth, async (req, res) => {
    try {
      const actor = (req.user && req.user.username) || "founder";
      const out = await service.executeDeviceAction(req.params.nodeId, req.body && req.body.action, req.body || {}, actor);
      res.json(out);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  app.post("/api/admin/app-control/broadcast", requireVaultAuth, (req, res) => {
    try {
      const actor = (req.user && req.user.username) || "founder";
      const out = service.broadcastNotice(req.body && req.body.message, actor);
      res.json(out);
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: err.message });
    }
  });

  return service;
}

module.exports = {
  APP_CONFIG_KEYS,
  compareSemver,
  createAppControlService,
  attachAdminAppControlRoutes
};
