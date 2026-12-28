"use strict";

const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { MobileAppDevice, Node, User, Session, Alert, PlatformSetting } = require("./models");
const runtimeConfig = require("./runtime-config");
const { randomHex, extractClientIp } = require("./utils/crypto");
const { checkWsUpgradeShield, recordStrikeAndCheckBan } = require("./ddos-shield");
const {
  activeNodes,
  getLatencyStats,
  resolveEffectiveNodeId,
  setAppWsUpgradeHandler,
  setAppWsShutdownHandler,
  registerOwnerBroadcastListener,
  sendWsJsonWithTelemetry
} = require("./relay");

const MAX_APP_WS_PER_USER = Math.max(2, Number(process.env.MAX_APP_WS_PER_USER || 5));
const MAX_APP_WS_PER_IP = Math.max(4, Number(process.env.MAX_APP_WS_PER_IP || 20));
const MAX_APP_WS_GLOBAL = Math.max(100, Number(process.env.MAX_APP_WS_GLOBAL || 5000));
const MAX_APP_WS_BUFFERED = 256 * 1024;
const MAX_APP_WS_PAYLOAD = 32 * 1024;

// Strictly tenant-isolated in-memory socket registries
const appSocketsByOwnerId = new Map();     // ownerId -> Set<ws>
const appSocketsByDeviceKey = new Map();   // ownerId:deviceId -> ws
const appSocketsByIp = new Map();          // ip -> Set<ws>
let totalAppSockets = 0;

let cachedMobileGlobalPolicy = {
  apkUrl: String(process.env.ANDROID_APK_URL || "https://github.com/jackxcreation/REDRELAY/releases/latest").trim(),
  latestVersion: String(process.env.ANDROID_LATEST_VERSION || "3.2.7").trim(),
  minVersion: String(process.env.ANDROID_MIN_VERSION || "1.0.0").trim(),
  forceUpdate: false,
  releaseNotes: "120fps Live WebSocket Sync, DDoS Shield & Remote App Control",
  apkDownloadsCount: 0,
  globalLock: false,
  globalLockTitle: "App Temporarily Locked",
  globalLockReason: "RedRelay mobile access is temporarily paused by administrator.",
  maintenance: {
    enabled: false,
    mode: "banner", // banner | block
    title: "Scheduled Maintenance",
    message: "RedRelay Central Hub is undergoing scheduled maintenance.",
    startsAt: null,
    endsAt: null
  },
  features: {
    disableLocalEdge: false,
    disableRemoteCli: false,
    disableDbSwitch: false,
    readOnlyMode: false
  },
  updatedAt: null,
  updatedBy: "system"
};

function cleanStr(v, max) {
  return String(v ?? "").replace(/[\u0000-\u001F]/g, "").trim().slice(0, max);
}

function detectNodeClientOrigin(nodeDoc) {
  if (!nodeDoc) return "unknown";
  const explicit = String(nodeDoc.clientOrigin || "").trim().toLowerCase();
  if (["android_app", "termux_cli", "pc_cli", "render_cloud", "github_runner"].includes(explicit)) return explicit;
  const rt = String(nodeDoc.runtimeType || "").toLowerCase();
  const prof = (nodeDoc.profile && typeof nodeDoc.profile === "object") ? nodeDoc.profile : {};
  const cs = String(prof.clientSource || prof.origin || "").toLowerCase();
  const pkg = String(prof.appPackage || "").toLowerCase();
  const osLbl = String(prof.osLabel || "").toLowerCase();
  const av = String(nodeDoc.agentVersion || "").toLowerCase();
  if (
    rt === "android_app" ||
    cs === "android_app" ||
    pkg === "com.redrelay.android" ||
    String(prof.platformType || "").toLowerCase() === "android_native" ||
    av.includes("android") ||
    (osLbl.includes("android") && !osLbl.includes("termux") && (prof.appVersion || prof.sdkInt))
  ) {
    return "android_app";
  }
  if (rt === "github") return "github_runner";
  if (rt === "render") return "render_cloud";
  if (rt === "pc" || rt === "desktop" || String(prof.platformType || "").toLowerCase() === "pc") return "pc_cli";
  if (rt === "termux" || osLbl.includes("termux")) return "termux_cli";
  return "unknown";
}

function getBlockedVersionsList() {
  return String(runtimeConfig.get("blockedAppVersions") || "")
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 64);
}

function isAppVersionBlocked(appVersion) {
  const clean = String(appVersion || "").trim();
  if (!clean) return false;
  return getBlockedVersionsList().includes(clean);
}

function getLiveAppLimits() {
  return {
    maxPerUser: Math.max(1, Number(runtimeConfig.get("maxAppWsPerUser") || 5)),
    maxPerIp: Math.max(2, Number(runtimeConfig.get("maxAppWsPerIp") || 20)),
    maxGlobal: Math.max(50, Number(runtimeConfig.get("maxAppWsGlobal") || 5000))
  };
}

function getMobileGlobalPolicy() {
  return Object.assign({}, cachedMobileGlobalPolicy, {
    apkUrl: String(runtimeConfig.get("androidApkUrl") || cachedMobileGlobalPolicy.apkUrl || "").trim(),
    latestVersion: String(runtimeConfig.get("androidLatestVersion") || cachedMobileGlobalPolicy.latestVersion || "3.4.0").trim(),
    minVersion: String(runtimeConfig.get("androidMinVersion") || cachedMobileGlobalPolicy.minVersion || "1.0.0").trim(),
    forceUpdate: Boolean(runtimeConfig.get("androidForceUpdate")),
    releaseNotes: String(runtimeConfig.get("androidReleaseNotes") || cachedMobileGlobalPolicy.releaseNotes || ""),
    autoTuneEnabled: runtimeConfig.get("androidAutoTuneEnabled") !== false,
    blockedVersions: getBlockedVersionsList(),
    maintenance: Object.assign({}, cachedMobileGlobalPolicy.maintenance, {
      enabled: Boolean(runtimeConfig.get("androidMaintenanceMode")) || Boolean(cachedMobileGlobalPolicy.maintenance && cachedMobileGlobalPolicy.maintenance.enabled),
      message: String(runtimeConfig.get("androidMaintenanceMessage") || (cachedMobileGlobalPolicy.maintenance && cachedMobileGlobalPolicy.maintenance.message) || "Maintenance in progress.")
    })
  });
}

async function loadMobileGlobalPolicyOnStartup() {
  try {
    const doc = await PlatformSetting.findOne({ key: "mobile_app_global_policy" }).lean();
    if (doc && doc.value && typeof doc.value === "object") {
      const v = doc.value;
      cachedMobileGlobalPolicy = Object.assign({}, cachedMobileGlobalPolicy, v, {
        maintenance: Object.assign({}, cachedMobileGlobalPolicy.maintenance, v.maintenance || {}),
        features: Object.assign({}, cachedMobileGlobalPolicy.features, v.features || {})
      });
    }
  } catch {}
  return cachedMobileGlobalPolicy;
}

async function saveMobileGlobalPolicy(nextVal, actor) {
  cachedMobileGlobalPolicy = Object.assign({}, cachedMobileGlobalPolicy, nextVal, {
    updatedAt: new Date().toISOString(),
    updatedBy: String(actor || "admin")
  });
  await PlatformSetting.findOneAndUpdate(
    { key: "mobile_app_global_policy" },
    { $set: { value: cachedMobileGlobalPolicy, updatedBy: String(actor || "admin") } },
    { upsert: true, returnDocument: "after" }
  );
  broadcastPolicyToAllApps();
  return cachedMobileGlobalPolicy;
}

function buildEffectivePolicyForDevice(devDoc) {
  const gp = getMobileGlobalPolicy();
  const d = devDoc || {};
  const devMaint = (d.maintenance && typeof d.maintenance === "object") ? d.maintenance : {};
  const devFeat = (d.features && typeof d.features === "object") ? d.features : {};

  const useDevMaint = Boolean(devMaint.enabled);
  const maintSrc = useDevMaint ? devMaint : (gp.maintenance || {});

  return {
    banned: Boolean(d.banned),
    banReason: d.banReason || "",
    locked: Boolean(d.locked || gp.globalLock),
    lockTitle: d.locked ? (d.lockTitle || "App Locked by Administrator") : (gp.globalLockTitle || "App Temporarily Locked"),
    lockReason: d.locked ? (d.lockReason || "Contact RedRelay Support to unlock this device.") : (gp.globalLockReason || "Paused by administrator."),
    lockUntil: d.locked ? (d.lockUntil || null) : null,
    maintenance: {
      enabled: Boolean(maintSrc.enabled),
      mode: maintSrc.mode === "block" ? "block" : "banner",
      title: maintSrc.title || "Scheduled Maintenance",
      message: maintSrc.message || "Maintenance in progress.",
      startsAt: maintSrc.startsAt || null,
      endsAt: maintSrc.endsAt || null
    },
    update: {
      latestVersion: gp.latestVersion || "3.4.0",
      minVersion: gp.minVersion || "1.0.0",
      forceUpdate: Boolean(gp.forceUpdate),
      apkUrl: gp.apkUrl || "https://github.com/jackxcreation/REDRELAY/releases/latest",
      releaseNotes: gp.releaseNotes || ""
    },
    autoTune: {
      enabled: gp.autoTuneEnabled !== false,
      maxLanOverride: Number(runtimeConfig.get("androidMaxLanOverride") || 0),
      maxWebRtcOverride: Number(runtimeConfig.get("androidMaxWebRtcOverride") || 0),
      maxRelayOverride: Number(runtimeConfig.get("androidMaxRelayOverride") || 0),
      maxInFlightOverride: Number(runtimeConfig.get("androidMaxInFlightOverride") || 0)
    },
    features: {
      disableLocalEdge: Boolean(gp.features.disableLocalEdge || devFeat.disableLocalEdge),
      disableRemoteCli: Boolean(gp.features.disableRemoteCli || devFeat.disableRemoteCli),
      disableDbSwitch: Boolean(gp.features.disableDbSwitch || devFeat.disableDbSwitch),
      readOnlyMode: Boolean(gp.features.readOnlyMode || devFeat.readOnlyMode)
    },
    serverTimeMs: Date.now()
  };
}

function safeSendAppJson(ws, obj) {
  if (!ws || ws.readyState !== 1) return false;
  if (ws.bufferedAmount > MAX_APP_WS_BUFFERED) return false; // Anti slow-reader OOM guard
  try {
    return sendWsJsonWithTelemetry(ws, ws.appMeta, obj);
  } catch {
    return false;
  }
}

function sendToOwnerAppSockets(ownerId, frame) {
  const set = appSocketsByOwnerId.get(String(ownerId));
  if (!set || !set.size) return 0;
  let sent = 0;
  for (const ws of set) {
    if (safeSendAppJson(ws, frame)) sent++;
  }
  return sent;
}

function sendToDeviceSocket(ownerId, deviceId, frame) {
  const ws = appSocketsByDeviceKey.get(String(ownerId) + ":" + String(deviceId));
  if (!ws) return false;
  return safeSendAppJson(ws, frame);
}

function sendToDeviceIdAnyOwner(deviceId, frame) {
  let sent = 0;
  const suffix = ":" + String(deviceId);
  for (const [k, ws] of appSocketsByDeviceKey.entries()) {
    if (k.endsWith(suffix) && safeSendAppJson(ws, frame)) sent++;
  }
  return sent;
}

function broadcastToAllAppSockets(frame) {
  let sent = 0;
  for (const set of appSocketsByOwnerId.values()) {
    for (const ws of set) {
      if (safeSendAppJson(ws, frame)) sent++;
    }
  }
  return sent;
}

async function broadcastPolicyToAllApps() {
  for (const [key, ws] of appSocketsByDeviceKey.entries()) {
    const meta = ws && ws.appMeta;
    if (!meta) continue;
    try {
      const doc = await MobileAppDevice.findOne({ ownerId: meta.ownerId, deviceId: meta.deviceId }).lean();
      safeSendAppJson(ws, { type: "policy_update", policy: buildEffectivePolicyForDevice(doc) });
    } catch {}
  }
}

async function pushPolicyToDevice(ownerId, deviceId) {
  const doc = await MobileAppDevice.findOne({ ownerId, deviceId }).lean().catch(() => null);
  const policy = buildEffectivePolicyForDevice(doc);
  return sendToDeviceSocket(ownerId, deviceId, { type: "policy_update", policy });
}

function forceLogoutUserApps(ownerId, reason) {
  const set = appSocketsByOwnerId.get(String(ownerId));
  if (!set || !set.size) return 0;
  let count = 0;
  for (const ws of Array.from(set)) {
    safeSendAppJson(ws, { type: "admin_command", command: "force_logout", reason: reason || "Signed out by administrator", ts: new Date().toISOString() });
    try { ws.close(4401, "Force logout"); } catch {}
    count++;
  }
  return count;
}

function forceLogoutDevice(ownerId, deviceId, reason) {
  const ws = appSocketsByDeviceKey.get(String(ownerId) + ":" + String(deviceId));
  if (!ws) return false;
  safeSendAppJson(ws, { type: "admin_command", command: "force_logout", reason: reason || "Signed out by administrator", ts: new Date().toISOString() });
  try { ws.close(4401, "Force logout"); } catch {}
  return true;
}

function untrackAppSocket(ws) {
  if (!ws || !ws.appMeta || ws.appMeta._untracked) return;
  ws.appMeta._untracked = true;
  totalAppSockets = Math.max(0, totalAppSockets - 1);
  const { ownerId, deviceId, ip } = ws.appMeta;
  const oSet = appSocketsByOwnerId.get(ownerId);
  if (oSet) { oSet.delete(ws); if (!oSet.size) appSocketsByOwnerId.delete(ownerId); }
  const dKey = ownerId + ":" + deviceId;
  if (appSocketsByDeviceKey.get(dKey) === ws) appSocketsByDeviceKey.delete(dKey);
  const ipSet = appSocketsByIp.get(ip);
  if (ipSet) { ipSet.delete(ws); if (!ipSet.size) appSocketsByIp.delete(ip); }
  MobileAppDevice.updateOne({ ownerId, deviceId }, { $set: { wsConnected: false, lastSeenAt: new Date() } }).catch(() => {});
}

async function buildInitialAppSnapshot(ownerId) {
  try {
    const docs = await Node.find({ ownerId, revoked: false, isEphemeralSlot: { $ne: true } })
      .select("nodeId nodeName runtimeType clientOrigin maintenance agentVersion lastSeenAt lastRedisSummary lastTelemetry profile group tags")
      .sort({ createdAt: -1 }).limit(50).lean();
    const openCounts = await Alert.aggregate([
      { $match: { ownerId, status: "open" } },
      { $group: { _id: "$nodeId", count: { $sum: 1 } } }
    ]).catch(() => []);
    const aMap = new Map(openCounts.map((x) => [x._id, x.count]));
    const nodes = docs.map((n) => {
      const effId = n.runtimeType === "github" ? resolveEffectiveNodeId(n.nodeId, ownerId) : n.nodeId;
      const live = activeNodes.get(effId);
      const online = Boolean(live && String(live.ownerId) === String(ownerId) && live.ws && live.ws.readyState === 1);
      const red = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || {});
      const lat = getLatencyStats(effId);
      return {
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        runtimeType: n.runtimeType || "termux",
        clientOrigin: detectNodeClientOrigin(n),
        online,
        maintenance: Boolean(n.maintenance),
        group: n.group || "default",
        openAlerts: aMap.get(n.nodeId) || 0,
        usedMemHuman: red.usedMemoryHuman || "0B",
        maxMemHuman: red.maxMemoryHuman || "--",
        totalKeys: Number(red.totalKeys || 0),
        opsPerSec: Number(red.opsPerSec || 0),
        hitRate: Number(red.hitRate != null ? red.hitRate : 100),
        ewmaRttMs: lat && lat.ewmaRttMs != null ? lat.ewmaRttMs : null,
        lastHeartbeatAt: (online && live.lastHeartbeatAt) || n.lastSeenAt || null
      };
    });
    return { nodes, serverTime: new Date().toISOString() };
  } catch {
    return { nodes: [], serverTime: new Date().toISOString() };
  }
}

function getAppWsStats() {
  return {
    totalAppSockets,
    uniqueOwnersOnline: appSocketsByOwnerId.size,
    uniqueIpsOnline: appSocketsByIp.size
  };
}

function listOnlineAppDeviceKeys() {
  return new Set(appSocketsByDeviceKey.keys());
}

function initMobileAppWs({ resolveSessionUser }) {
  const appWss = new WebSocketServer({ noServer: true, maxPayload: MAX_APP_WS_PAYLOAD, perMessageDeflate: false });

  // Strict per-owner fanout from relay.js -> /ws/app sockets (ZERO cross-tenant leakage!)
  registerOwnerBroadcastListener((ownerId, eventName, payload, filterNodeId) => {
    const set = appSocketsByOwnerId.get(String(ownerId));
    if (!set || !set.size) return;
    const now = Date.now();
    for (const ws of set) {
      const m = ws.appMeta;
      if (!m || ws.readyState !== 1) continue;
      // Throttle noisy telemetry frames to max 1 per 1.5s per socket to preserve phone battery & 120fps UI
      if (eventName === "telemetry") {
        if (m.selectedNodeId && filterNodeId && m.selectedNodeId !== filterNodeId) continue;
        if (now - (m.lastTelPushMs || 0) < 1500) continue;
        m.lastTelPushMs = now;
      }
      safeSendAppJson(ws, { type: eventName, nodeId: filterNodeId || (payload && payload.nodeId) || null, data: payload, ts: now });
    }
  });

  setAppWsUpgradeHandler(async (req, socket, head, urlObj) => {
    let closed = false;
    socket.on("error", () => { closed = true; try { socket.destroy(); } catch {} });
    socket.on("close", () => { closed = true; });
    const fail = (statusLine) => {
      if (closed || socket.destroyed) return;
      try { socket.write("HTTP/1.1 " + statusLine + "\r\n\r\n"); socket.destroy(); } catch {}
    };

    const limits = getLiveAppLimits();
    const shield = checkWsUpgradeShield(req);
    if (!shield.ok) return fail(shield.statusLine);
    if (totalAppSockets >= limits.maxGlobal) return fail("503 Service Unavailable");

    const ip = shield.ip;
    const ipSet = appSocketsByIp.get(ip);
    if (ipSet && ipSet.size >= limits.maxPerIp) return fail("429 Too Many Requests");

    try {
      const resolved = await resolveSessionUser(req);
      if (closed || socket.destroyed) return;
      if (!resolved || !resolved.user || resolved.user.suspended) {
        recordStrikeAndCheckBan(ip, "Unauthorized /ws/app handshake flood");
        return fail("401 Unauthorized");
      }

      const ownerId = String(resolved.user._id);
      const username = resolved.user.username;
      const deviceId = cleanStr(req.headers["x-app-device-id"] || urlObj.searchParams.get("deviceId") || ("app_" + String(resolved.sessionId).slice(-10)), 80);
      const deviceModel = cleanStr(req.headers["x-app-model"] || urlObj.searchParams.get("model") || "Android Device", 80);
      const osVersion = cleanStr(req.headers["x-app-os"] || urlObj.searchParams.get("os") || "Android", 40);
      const appVersion = cleanStr(req.headers["x-app-version"] || urlObj.searchParams.get("appVersion") || "3.4.0", 32);
      const operatingMode = cleanStr(req.headers["x-app-mode"] || urlObj.searchParams.get("mode") || "edge_and_controller", 32);
      const platform = cleanStr(req.headers["x-app-platform"] || "android_app", 24);

      if (isAppVersionBlocked(appVersion)) {
        return fail("403 Forbidden");
      }

      const ownerSet = appSocketsByOwnerId.get(ownerId);
      const dKey = ownerId + ":" + deviceId;
      if (ownerSet && ownerSet.size >= limits.maxPerUser && !appSocketsByDeviceKey.has(dKey)) {
        return fail("429 Too Many Requests");
      }

      const devDoc = await MobileAppDevice.findOneAndUpdate(
        { ownerId: resolved.user._id, deviceId },
        {
          $set: {
            username,
            deviceModel,
            osVersion,
            appVersion,
            operatingMode,
            platform,
            lastIp: ip,
            wsConnected: true,
            lastSeenAt: new Date(),
            lastConnectedAt: new Date()
          },
          $inc: { connectionCount: 1 }
        },
        { upsert: true, new: true }
      ).lean();

      appWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {});
        const prev = appSocketsByDeviceKey.get(dKey);
        if (prev && prev !== ws) {
          try { prev.close(1000, "Replaced by newer app connection"); } catch {}
          untrackAppSocket(prev);
        }

        ws.appMeta = {
          connId: "appws_" + randomHex(6),
          ownerId,
          username,
          sessionId: String(resolved.sessionId),
          deviceId,
          deviceModel,
          appVersion,
          operatingMode,
          ip,
          selectedNodeId: null,
          connectedAtMs: Date.now(),
          lastPongMs: Date.now(),
          lastTelPushMs: 0,
          frameWindow: { start: Date.now(), count: 0, bad: 0 },
          _untracked: false
        };

        totalAppSockets++;
        if (!appSocketsByOwnerId.has(ownerId)) appSocketsByOwnerId.set(ownerId, new Set());
        appSocketsByOwnerId.get(ownerId).add(ws);
        appSocketsByDeviceKey.set(dKey, ws);
        if (!appSocketsByIp.has(ip)) appSocketsByIp.set(ip, new Set());
        appSocketsByIp.get(ip).add(ws);

        appWss.emit("connection", ws, devDoc);
      });
    } catch {
      return fail("500 Internal Server Error");
    }
  });

  appWss.on("connection", (ws, devDoc) => {
    try { if (ws._socket && typeof ws._socket.setNoDelay === "function") ws._socket.setNoDelay(true); } catch {}
    const meta = ws.appMeta;
    const policy = buildEffectivePolicyForDevice(devDoc);

    safeSendAppJson(ws, {
      type: "app_hello",
      connId: meta.connId,
      ownerId: meta.ownerId,
      username: meta.username,
      deviceId: meta.deviceId,
      policy,
      serverTimeMs: Date.now()
    });

    // Deliver any queued pending admin alerts stored while device was offline
    if (devDoc && Array.isArray(devDoc.pendingAlerts) && devDoc.pendingAlerts.length) {
      for (const al of devDoc.pendingAlerts.slice(-5)) {
        safeSendAppJson(ws, { type: "app_alert", alert: al });
      }
      MobileAppDevice.updateOne({ _id: devDoc._id }, { $set: { pendingAlerts: [] } }).catch(() => {});
    }

    // Send immediate initial fleet snapshot over WS so app has zero extra boot wait
    buildInitialAppSnapshot(meta.ownerId).then((snap) => {
      safeSendAppJson(ws, { type: "snapshot_sync", data: snap });
    }).catch(() => {});

    ws.on("pong", () => { meta.lastPongMs = Date.now(); });
    ws.on("close", () => untrackAppSocket(ws));

    ws.on("message", (raw) => {
      const now = Date.now();
      meta.lastPongMs = now;
      if (now - meta.frameWindow.start >= 10000) meta.frameWindow = { start: now, count: 0, bad: 0 };
      meta.frameWindow.count++;
      if (meta.frameWindow.count > 30) {
        recordStrikeAndCheckBan(meta.ip, "/ws/app frame flood");
        try { ws.close(4429, "Frame rate limit exceeded"); } catch {}
        return;
      }

      let msg;
      try { msg = JSON.parse(raw.toString("utf8")); } catch {
        meta.frameWindow.bad++;
        if (meta.frameWindow.bad >= 3) {
          recordStrikeAndCheckBan(meta.ip, "/ws/app malformed JSON spam");
          try { ws.terminate(); } catch {}
        }
        return;
      }
      const type = String((msg && msg.type) || "");
      if (type === "ping") {
        safeSendAppJson(ws, { type: "pong", ts: msg.ts || now, serverTimeMs: now });
        return;
      }
      if (type === "select_node") {
        meta.selectedNodeId = msg.nodeId ? cleanStr(msg.nodeId, 80) : null;
        return;
      }
      if (type === "state_report") {
        const patch = { lastSeenAt: new Date() };
        if (msg.appVersion) patch.appVersion = cleanStr(msg.appVersion, 32);
        if (msg.operatingMode) patch.operatingMode = cleanStr(msg.operatingMode, 32);
        if (typeof msg.edgeRunning === "boolean") patch.edgeRunning = msg.edgeRunning;
        if (msg.batteryPct != null) patch.batteryPct = Number(msg.batteryPct);
        if (msg.linkedNodeId) patch.linkedNodeId = cleanStr(msg.linkedNodeId, 64);
        MobileAppDevice.updateOne({ ownerId: meta.ownerId, deviceId: meta.deviceId }, { $set: patch }).catch(() => {});
        return;
      }
      if (type === "request_sync") {
        buildInitialAppSnapshot(meta.ownerId).then((snap) => {
          safeSendAppJson(ws, { type: "snapshot_sync", data: snap });
        }).catch(() => {});
      }
    });
  });

  setAppWsShutdownHandler(() => {
    for (const set of appSocketsByOwnerId.values()) {
      for (const ws of set) {
        try { ws.close(1001, "Hub restarting"); } catch {}
      }
    }
    appSocketsByOwnerId.clear();
    appSocketsByDeviceKey.clear();
    appSocketsByIp.clear();
    totalAppSockets = 0;
  });

  // 20s ping sweep + zombie cleanup
  setInterval(() => {
    const now = Date.now();
    for (const set of appSocketsByOwnerId.values()) {
      for (const ws of Array.from(set)) {
        const m = ws.appMeta;
        if (!m || now - m.lastPongMs > 60000) {
          try { ws.terminate(); } catch {}
          untrackAppSocket(ws);
          continue;
        }
        try { ws.ping(); } catch {}
      }
    }
  }, 20000).unref();
}

function attachMobileAppRoutes(app, deps) {
  const { requireAuth, getBaseUrl, safeError } = deps;

  // Public APK download & live runtime version metadata (zero restart needed)
  const handleAppVersionMeta = (req, res) => {
    const gp = getMobileGlobalPolicy();
    const localApk = path.join(__dirname, "..", "public", "downloads", "redrelay-latest.apk");
    const hasLocalApk = fs.existsSync(localApk);
    const base = getBaseUrl(req);
    res.json({
      ok: true,
      latestVersion: gp.latestVersion,
      minVersion: gp.minVersion,
      forceUpdate: Boolean(gp.forceUpdate),
      releaseNotes: gp.releaseNotes,
      maintenanceMode: Boolean(gp.maintenance && gp.maintenance.enabled),
      maintenanceMessage: (gp.maintenance && gp.maintenance.message) || "",
      autoTuneEnabled: gp.autoTuneEnabled !== false,
      blockedVersions: getBlockedVersionsList(),
      downloadUrl: base + "/download/android",
      directApkUrl: hasLocalApk ? (base + "/download/android") : gp.apkUrl,
      hostedLocally: hasLocalApk,
      downloadsCount: Number(gp.apkDownloadsCount || 0)
    });
  };
  app.get("/api/public/app-release", handleAppVersionMeta);
  app.get("/api/app/version", handleAppVersionMeta);

  // Direct APK Download endpoint (serves local APK or redirects to sanitized GitHub Release APK URL)
  app.get("/download/android", (req, res) => {
    const gp = getMobileGlobalPolicy();
    cachedMobileGlobalPolicy.apkDownloadsCount = Number(gp.apkDownloadsCount || 0) + 1;
    PlatformSetting.findOneAndUpdate(
      { key: "mobile_app_global_policy" },
      { $set: { value: cachedMobileGlobalPolicy, updatedBy: "download" } },
      { upsert: true }
    ).catch(() => {});

    const localApk = path.join(__dirname, "..", "public", "downloads", "redrelay-latest.apk");
    if (fs.existsSync(localApk)) {
      res.setHeader("Content-Disposition", 'attachment; filename="RedRelay-' + (gp.latestVersion || "latest") + '.apk"');
      res.setHeader("Content-Type", "application/vnd.android.package-archive");
      return res.sendFile(localApk);
    }
    const fallbackApk = "https://github.com/jackxcreation/REDRELAY/releases/download/v3.2.7/RedRelay-v3.2.7.apk";
    let rawUrl = String(gp.apkUrl || "").trim();
    try { rawUrl = decodeURIComponent(rawUrl); } catch {}
    rawUrl = rawUrl.replace(/^[\^%]+/, "");
    let target = fallbackApk;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
        target = parsed.toString();
      }
    } catch {}
    return res.redirect(302, target);
  });

  // Fallback HTTP policy poll (only needed when WS is temporarily offline)
  app.get("/api/app/policy", requireAuth, async (req, res) => {
    try {
      const deviceId = cleanStr(req.headers["x-app-device-id"] || req.query.deviceId || "", 80);
      const devDoc = deviceId ? await MobileAppDevice.findOne({ ownerId: req.user._id, deviceId }).lean() : null;
      res.json({ ok: true, policy: buildEffectivePolicyForDevice(devDoc) });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  detectNodeClientOrigin,
  getMobileGlobalPolicy,
  getBlockedVersionsList,
  isAppVersionBlocked,
  getLiveAppLimits,
  loadMobileGlobalPolicyOnStartup,
  saveMobileGlobalPolicy,
  buildEffectivePolicyForDevice,
  sendToOwnerAppSockets,
  sendToDeviceSocket,
  sendToDeviceIdAnyOwner,
  broadcastToAllAppSockets,
  broadcastPolicyToAllApps,
  pushPolicyToDevice,
  forceLogoutUserApps,
  forceLogoutDevice,
  getAppWsStats,
  listOnlineAppDeviceKeys,
  initMobileAppWs,
  attachMobileAppRoutes
};
