"use strict";

const { Node, CloudCredential, AuditLog } = require("./models");
const { encryptSecret, decryptSecret, maskSecretHint, assertSafeWebhookUrl } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { mergeFailoverConfig, captureNodeSnapshot } = require("./failover");
const {
  activeNodes, sendToNode, getLatencyStats, listClientConnections, getNodeFailoverRoute,
  validateRenderKeepAliveUrl, registerCloudKeepAlive, pingRenderNodeNow,
  getCloudPingState, setCloudKeepAliveOptions, clampCloudPingIntervalMs
} = require("./relay");

async function validateRenderDeployHookUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  let u;
  try { u = new URL(trimmed); }
  catch { throw Object.assign(new Error("Invalid Render Deploy Hook URL"), { statusCode: 400 }); }
  if (u.protocol !== "https:") {
    throw Object.assign(new Error("Render Deploy Hook URL must use https://"), { statusCode: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("Render Deploy Hook URL cannot contain embedded credentials"), { statusCode: 400 });
  }
  const host = u.hostname.toLowerCase();
  if (host !== "api.render.com") {
    throw Object.assign(new Error("Render Deploy Hook URL must target api.render.com"), { statusCode: 400 });
  }
  if (!u.pathname.startsWith("/deploy/srv-")) {
    throw Object.assign(new Error("Render Deploy Hook URL path must start with /deploy/srv-"), { statusCode: 400 });
  }
  if (!u.searchParams.get("key")) {
    throw Object.assign(new Error("Render Deploy Hook URL must include ?key=..."), { statusCode: 400 });
  }
  return assertSafeWebhookUrl(trimmed);
}

function sanitizeServiceSlug(raw) {
  const s = String(raw || "redrelay-render-redis").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return (s || "redrelay-render-redis").slice(0, 48);
}

function sanitizeRegion(raw) {
  const allowed = ["singapore", "oregon", "ohio", "frankfurt", "virginia"];
  const r = String(raw || "singapore").trim().toLowerCase();
  return allowed.includes(r) ? r : "singapore";
}

function sanitizeRenderMemory(raw) {
  const s = String(raw || "220mb").trim().toLowerCase();
  return /^\d+(mb|gb|m|g)$/.test(s) ? s : "220mb";
}

function parseMemToMb(raw) {
  const m = String(raw || "").trim().toLowerCase().match(/^(\d+)(mb|gb|m|g)$/);
  if (!m) return null;
  const val = Number(m[1]);
  return (m[2] === "gb" || m[2] === "g") ? val * 1024 : val;
}

function buildRenderBlueprint({ hubUrl, serviceName, region, maxMemory, agentVersion }) {
  const slug = sanitizeServiceSlug(serviceName);
  const reg = sanitizeRegion(region);
  const mem = sanitizeRenderMemory(maxMemory);
  const pkgVer = String(agentVersion || process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.2").replace(/[^0-9a-zA-Z.-]/g, "");
  const cleanHub = String(hubUrl || process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com").replace(/\/+$/, "");

  const renderYaml = [
    "services:",
    "  - type: web",
    "    name: " + slug,
    "    runtime: node",
    "    region: " + reg,
    "    plan: free",
    "    buildCommand: npm install redrelay@" + pkgVer,
    "    startCommand: npx redrelay start",
    "    healthCheckPath: /health",
    "    envVars:",
    "      - key: REDRELAY_HUB_URL",
    "        value: " + cleanHub,
    "      - key: REDRELAY_CLOUD_KEY",
    "        sync: false",
    "      - key: REDRELAY_NODE_NAME",
    "        value: " + slug,
    "      - key: REDRELAY_MAX_MEMORY",
    "        value: " + mem
  ].join("\n") + "\n";

  const dockerfile = [
    "FROM node:20-bookworm-slim",
    "RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends redis-server ca-certificates \\",
    " && rm -rf /var/lib/apt/lists/*",
    "WORKDIR /app",
    "RUN npm install --no-audit --no-fund redrelay@" + pkgVer,
    "ENV NODE_ENV=production",
    "ENV REDRELAY_HUB_URL=" + cleanHub,
    "ENV REDRELAY_NODE_NAME=" + slug,
    "ENV REDRELAY_MAX_MEMORY=" + mem,
    "EXPOSE 10000",
    'CMD ["npx", "redrelay", "start"]'
  ].join("\n") + "\n";

  const packageJson = JSON.stringify({
    name: slug,
    version: "1.0.0",
    private: true,
    scripts: {
      start: "npx redrelay start"
    },
    dependencies: {
      redrelay: "^" + pkgVer
    },
    engines: {
      node: ">=20.0.0"
    }
  }, null, 2) + "\n";

  const envVars = [
    { key: "REDRELAY_CLOUD_KEY", value: "<PASTE_SCOPED_RRC_KEY_FROM_CREDENTIALS_TAB>", required: true, note: "Service-scoped Render bootstrap key (auto-pairs without Chrome)" },
    { key: "REDRELAY_HUB_URL", value: cleanHub, required: true, note: "Your RedRelay Central Hub URL" },
    { key: "REDRELAY_NODE_NAME", value: slug, required: false, note: "Friendly label shown in Console & Failover cards" },
    { key: "REDRELAY_MAX_MEMORY", value: mem, required: false, note: "Safe cap for 512MB Render Free Tier (~45% RAM headroom)" }
  ];

  return {
    serviceName: slug,
    region: reg,
    maxMemory: mem,
    agentVersion: pkgVer,
    hubUrl: cleanHub,
    nativeBuildCmd: "npm install redrelay@" + pkgVer,
    nativeStartCmd: "npx redrelay start",
    healthCheckPath: "/health",
    keepAlivePath: "/_redrelay/ping",
    renderYaml,
    dockerfile,
    packageJson,
    envVars
  };
}

function attachRenderRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp } = deps;

  // 1. Aggregated Render Fleet Overview, Live Ping Histories, Scoped Credentials & Eligible Failover Primaries
  app.get("/api/render/overview", requireAuth, async (req, res) => {
    try {
      const [allNodes, creds, recentLogs] = await Promise.all([
        Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean(),
        CloudCredential.find({ ownerId: req.user._id, provider: "render", status: { $ne: "revoked" } }).sort({ createdAt: -1 }).lean(),
        AuditLog.find({
          ownerId: req.user._id,
          action: { $in: ["render_auto_paired", "render_keepalive_updated", "render_deploy_hook_saved", "render_redeploy_triggered", "render_memory_tuned", "render_failover_attached", "scoped_cloud_cred_created", "scoped_cloud_cred_rotation_started", "scoped_cloud_cred_revoked"] }
        }).sort({ timestamp: -1 }).limit(20).lean().catch(() => [])
      ]);

      const renderDocs = allNodes.filter((n) => n.runtimeType === "render" || (n.profile && n.profile.platformType === "render"));
      const nonRenderDocs = allNodes.filter((n) => n.runtimeType !== "render" && n.runtimeType !== "github");

      let totalOnline = 0;
      let totalKeys = 0;
      let totalRamUsedMb = 0;
      let totalRamMaxMb = 0;
      let oomRiskCount = 0;
      let pingMsAcc = 0;
      let pingMsCnt = 0;
      let failoverAttachedCount = 0;

      const nodes = renderDocs.map((n) => {
        const live = activeNodes.get(n.nodeId);
        const online = Boolean(live && String(live.ownerId) === String(req.user._id) && live.ws && live.ws.readyState === 1);
        if (online) totalOnline++;

        const tel = (online && live.lastTelemetry) ? live.lastTelemetry : (n.lastTelemetry || {});
        const red = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || {});
        const mem = tel.memory || {};
        const cpu = tel.cpu || {};
        const prof = n.profile || {};
        const cm = n.cloudMeta || {};

        const maxMb = Number(mem.totalMb || prof.totalRamMb || 512);
        const usedMb = Number(mem.usedMb || 0);
        const ramPct = mem.usedPct != null ? Number(mem.usedPct) : Math.min(100, Math.round((usedMb / Math.max(1, maxMb)) * 100));
        const oomRisk = Boolean(mem.oomRisk || ramPct >= 85);

        totalRamUsedMb += usedMb;
        totalRamMaxMb += maxMb;
        if (oomRisk) oomRiskCount++;
        totalKeys += Number(red.totalKeys || 0);

        const livePing = getCloudPingState(n.nodeId);
        const lastPingMs = livePing && livePing.lastPingMs != null ? livePing.lastPingMs : (cm.lastPingMs != null ? cm.lastPingMs : null);
        if (lastPingMs != null) { pingMsAcc += Number(lastPingMs); pingMsCnt++; }

        const standbyFor = nonRenderDocs
          .filter((pn) => pn.failover && pn.failover.standbyNodeId === n.nodeId)
          .map((pn) => ({ nodeId: pn.nodeId, nodeName: pn.nodeName, enabled: Boolean(pn.failover.enabled), activeTargetNodeId: pn.failover.activeTargetNodeId || null }));
        if (standbyFor.length) failoverAttachedCount += standbyFor.length;

        const servingFailoverFor = nonRenderDocs
          .filter((pn) => (getNodeFailoverRoute(pn.nodeId) === n.nodeId) || (pn.failover && pn.failover.activeTargetNodeId === n.nodeId))
          .map((pn) => ({ nodeId: pn.nodeId, nodeName: pn.nodeName }));

        return {
          nodeId: n.nodeId,
          nodeName: n.nodeName,
          deviceId: n.deviceId,
          online,
          agentVersion: (online && live.agentVersion) || n.agentVersion || "unknown",
          durabilityClass: n.durabilityClass || "ephemeral",
          region: cm.region || prof.region || "cloud",
          serviceId: cm.serviceId || prof.serviceId || n.deviceId,
          serviceName: cm.serviceName || n.nodeName,
          externalUrl: cm.externalUrl || prof.externalUrl || "",
          keepAliveUrl: (livePing && livePing.keepAliveUrl) || cm.keepAliveUrl || "",
          pingIntervalMs: (livePing && livePing.intervalMs) || cm.pingIntervalMs || 300000,
          keepAlivePaused: Boolean((livePing && livePing.paused) || cm.keepAlivePaused),
          hasDeployHook: Boolean(cm.deployHookUrlEnc),
          deployHookHint: cm.deployHookHint || "",
          ip: cm.ip || (tel.network && tel.network.ipAddress) || prof.publicIp || "",
          uptimeSec: Number(tel.uptimeSec || 0),
          lastSeenAt: n.lastSeenAt,
          createdAt: n.createdAt,
          memory: { usedMb, totalMb: maxMb, usedPct: ramPct, nodeRssMb: Number(mem.nodeRssMb || 0), oomRisk, isContainerLimit: Boolean(mem.isContainerLimit) },
          cpu: { cores: cpu.cores || prof.cpuCores || 1, usagePct: cpu.usagePct ?? null, load1m: cpu.load1m ?? null },
          redis: {
            totalKeys: Number(red.totalKeys || 0),
            usedMemoryHuman: red.usedMemoryHuman || "--",
            maxMemoryHuman: red.maxMemoryHuman || "--",
            maxMemoryPolicy: red.maxMemoryPolicy || "noeviction",
            opsPerSec: Number(red.opsPerSec || 0),
            hitRate: red.hitRate != null ? red.hitRate : 100
          },
          dbMeta: n.dbMeta || { "0": { name: "Default Primary", color: "#38bdf8" } },
          ping: livePing || {
            active: Boolean(cm.keepAliveUrl) && !cm.keepAlivePaused,
            paused: Boolean(cm.keepAlivePaused),
            intervalMs: cm.pingIntervalMs || 300000,
            keepAliveUrl: cm.keepAliveUrl || "",
            lastPingAt: cm.lastPingAt || null,
            lastPingMs: cm.lastPingMs ?? null,
            lastPingOk: cm.lastPingOk ?? null,
            pingCount: Number(cm.pingCount || 0),
            uptimePct: cm.pingUptimePct != null ? Number(cm.pingUptimePct) : 100,
            history: []
          },
          latency: getLatencyStats(n.nodeId),
          activeAppConnections: listClientConnections(n.nodeId, req.user._id).length,
          standbyFor,
          servingFailoverFor
        };
      });

      const primaryCandidates = nonRenderDocs.map((pn) => {
        const live = activeNodes.get(pn.nodeId);
        const fc = mergeFailoverConfig(pn.failover);
        return {
          nodeId: pn.nodeId,
          nodeName: pn.nodeName,
          runtimeType: pn.runtimeType || "termux",
          online: Boolean(live && live.ws && live.ws.readyState === 1),
          failoverEnabled: fc.enabled,
          standbyNodeId: fc.standbyNodeId || "",
          activeTargetNodeId: fc.activeTargetNodeId || null
        };
      });

      const pinnedAgentVersion = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.2").replace(/[^0-9a-zA-Z.-]/g, "");
      res.json({
        ok: true,
        hubUrl: getBaseUrl(req),
        pinnedAgentVersion,
        nodes,
        primaryCandidates,
        credentials: creds.map((c) => ({
          credId: c.credId,
          provider: c.provider,
          serviceName: c.serviceName,
          allowedServiceId: c.allowedServiceId || "",
          boundNodeId: c.boundNodeId || null,
          secretHint: c.secretHint,
          generation: c.generation || 1,
          status: c.status,
          expiresAt: c.expiresAt,
          lastUsedAt: c.lastUsedAt,
          createdAt: c.createdAt
        })),
        recentLogs,
        stats: {
          totalNodes: nodes.length,
          onlineNodes: totalOnline,
          offlineNodes: Math.max(0, nodes.length - totalOnline),
          totalKeys,
          totalRamUsedMb,
          totalRamMaxMb,
          oomRiskCount,
          avgPingMs: pingMsCnt ? Number((pingMsAcc / pingMsCnt).toFixed(1)) : null,
          activeCredentials: creds.length,
          failoverAttachedCount
        }
      });
    } catch (err) { safeError(res, err, "Failed to load Render Cloud overview"); }
  });

  // 2. Configure Per-Node Keep-Alive URL, Custom Interval (2-14 min) & Pause/Resume
  app.post("/api/render/nodes/:nodeId/keepalive", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      if (n.runtimeType !== "render") return res.status(400).json({ ok: false, error: "Target node is not a Render Cloud service" });

      const prevCm = n.cloudMeta || {};
      let nextUrl = prevCm.keepAliveUrl || "";
      if (typeof req.body.keepAliveUrl === "string" && req.body.keepAliveUrl.trim()) {
        nextUrl = await validateRenderKeepAliveUrl(req.body.keepAliveUrl.trim());
      }
      const nextIntervalMs = req.body.intervalMin !== undefined
        ? clampCloudPingIntervalMs(Number(req.body.intervalMin) * 60 * 1000)
        : clampCloudPingIntervalMs(prevCm.pingIntervalMs || 300000);
      const nextPaused = typeof req.body.paused === "boolean" ? req.body.paused : Boolean(prevCm.keepAlivePaused);

      await Node.updateOne(
        { nodeId: n.nodeId, ownerId: req.user._id },
        {
          $set: {
            "cloudMeta.keepAliveUrl": nextUrl,
            "cloudMeta.pingIntervalMs": nextIntervalMs,
            "cloudMeta.keepAlivePaused": nextPaused
          }
        }
      );

      let liveState = null;
      if (nextUrl) {
        registerCloudKeepAlive(n.nodeId, req.user._id, nextUrl, "render", { intervalMs: nextIntervalMs, paused: nextPaused });
        liveState = setCloudKeepAliveOptions(n.nodeId, { keepAliveUrl: nextUrl, intervalMs: nextIntervalMs, paused: nextPaused });
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: n.nodeId, category: "CONFIG", action: "render_keepalive_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated Render keep-alive (" + Math.round(nextIntervalMs / 60000) + "m, paused=" + nextPaused + ") for " + n.nodeName
      });
      res.json({ ok: true, nodeId: n.nodeId, keepAliveUrl: nextUrl, intervalMs: nextIntervalMs, paused: nextPaused, ping: liveState });
    } catch (err) { safeError(res, err, "Failed to update Render keep-alive settings"); }
  });

  // 3. Instant Ping-Pong Trigger (returns pong payload + updated sparkline history)
  app.post("/api/render/nodes/:nodeId/ping-now", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      const cm = n.cloudMeta || {};
      if (!getCloudPingState(n.nodeId) && cm.keepAliveUrl) {
        const safeUrl = await validateRenderKeepAliveUrl(cm.keepAliveUrl);
        if (safeUrl) registerCloudKeepAlive(n.nodeId, req.user._id, safeUrl, "render", { intervalMs: cm.pingIntervalMs, paused: Boolean(cm.keepAlivePaused) });
      }
      const result = await pingRenderNodeNow(n.nodeId, req.user._id);
      res.json({ ok: true, nodeId: n.nodeId, ping: result });
    } catch (err) { safeError(res, err, "Render ping failed"); }
  });

  // 4. Save or Clear Encrypted Render Deploy Hook URL (https://api.render.com/deploy/srv-...)
  app.post("/api/render/nodes/:nodeId/deploy-hook", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      if (n.runtimeType !== "render") return res.status(400).json({ ok: false, error: "Target node is not a Render Cloud service" });

      if (req.body && req.body.clear === true) {
        await Node.updateOne({ nodeId: n.nodeId, ownerId: req.user._id }, { $set: { "cloudMeta.deployHookUrlEnc": null, "cloudMeta.deployHookHint": "" } });
        recordAuditLog({ ownerId: req.user._id, nodeId: n.nodeId, category: "CONFIG", action: "render_deploy_hook_saved", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Cleared Render Deploy Hook for " + n.nodeName });
        return res.json({ ok: true, hasDeployHook: false, deployHookHint: "" });
      }

      const safeHook = await validateRenderDeployHookUrl(req.body && req.body.deployHookUrl);
      if (!safeHook) return res.status(400).json({ ok: false, error: "Valid Render Deploy Hook URL required" });
      const u = new URL(safeHook);
      const hint = "https://api.render.com" + u.pathname + "?key=" + maskSecretHint(u.searchParams.get("key") || "");

      await Node.updateOne(
        { nodeId: n.nodeId, ownerId: req.user._id },
        { $set: { "cloudMeta.deployHookUrlEnc": encryptSecret(safeHook), "cloudMeta.deployHookHint": hint } }
      );
      recordAuditLog({ ownerId: req.user._id, nodeId: n.nodeId, category: "CONFIG", action: "render_deploy_hook_saved", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Saved encrypted Render Deploy Hook for " + n.nodeName });
      res.json({ ok: true, hasDeployHook: true, deployHookHint: hint });
    } catch (err) { safeError(res, err, "Failed to save Render Deploy Hook"); }
  });

  // 5. Trigger Render Zero-Touch Redeploy via Stored Encrypted Deploy Hook
  app.post("/api/render/nodes/:nodeId/redeploy", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      if (n.runtimeType !== "render") return res.status(400).json({ ok: false, error: "Target node is not a Render Cloud service" });
      const enc = n.cloudMeta && n.cloudMeta.deployHookUrlEnc;
      if (!enc) return res.status(400).json({ ok: false, error: "No Render Deploy Hook configured for this node. Save it first in Container Tuning." });

      const hookUrl = await validateRenderDeployHookUrl(decryptSecret(enc));
      const hookRes = await fetch(hookUrl, {
        method: "POST",
        redirect: "error",
        headers: { "User-Agent": "RedRelay-Hub-Redeploy/4.3", "Accept": "application/json" },
        signal: AbortSignal.timeout(12000)
      });
      const txt = (await hookRes.text().catch(() => "")).slice(0, 1024);
      let body = null; try { body = JSON.parse(txt); } catch {}
      if (!hookRes.ok) {
        return res.status(502).json({ ok: false, error: "Render Deploy Hook returned HTTP " + hookRes.status });
      }
      recordAuditLog({
        ownerId: req.user._id, nodeId: n.nodeId, category: "DEVICE", action: "render_redeploy_triggered",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Triggered Render container redeploy for " + n.nodeName
      });
      res.json({ ok: true, statusCode: hookRes.status, deploy: body || { triggered: true }, message: "Render redeploy triggered!" });
    } catch (err) { safeError(res, err, "Failed to trigger Render redeploy"); }
  });

  // 6. 1-Click Attach Render Node as HA Standby for Any Owned Phone/PC Node
  app.post("/api/render/nodes/:nodeId/failover-attach", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const renderNode = req.nodeDoc;
      if (renderNode.runtimeType !== "render") return res.status(400).json({ ok: false, error: "Standby node must be a Render Cloud service" });

      const primaryNodeId = String((req.body && req.body.primaryNodeId) || "").trim();
      if (!primaryNodeId || primaryNodeId === renderNode.nodeId) {
        return res.status(400).json({ ok: false, error: "Select a valid primary Phone or PC node" });
      }
      const primaryDoc = await Node.findOne({ nodeId: primaryNodeId, ownerId: req.user._id, revoked: false });
      if (!primaryDoc) return res.status(404).json({ ok: false, error: "Primary node not found" });

      const detach = Boolean(req.body && req.body.detach);
      const nextCfg = mergeFailoverConfig(Object.assign({}, primaryDoc.failover || {}, {
        enabled: !detach,
        standbyNodeId: detach ? "" : renderNode.nodeId,
        syncIntervalSec: Number((req.body && req.body.syncIntervalSec) || (primaryDoc.failover && primaryDoc.failover.syncIntervalSec) || 60),
        offlineGraceSec: Number((req.body && req.body.offlineGraceSec) || (primaryDoc.failover && primaryDoc.failover.offlineGraceSec) || 35)
      }));

      await Node.updateOne({ _id: primaryDoc._id }, { $set: { failover: nextCfg } });
      let snapshotSynced = null;
      if (!detach && req.body && req.body.syncNow !== false) {
        try { snapshotSynced = await captureNodeSnapshot(primaryDoc.nodeId, req.user._id, { silent: true }); } catch {}
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: primaryDoc.nodeId, category: "CONFIG", action: "render_failover_attached",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: detach
          ? ("Detached Render standby " + renderNode.nodeName + " from " + primaryDoc.nodeName)
          : ("Attached Render node " + renderNode.nodeName + " as HA Standby for " + primaryDoc.nodeName)
      });
      res.json({ ok: true, primaryNodeId: primaryDoc.nodeId, standbyNodeId: nextCfg.standbyNodeId, enabled: nextCfg.enabled, snapshotSynced });
    } catch (err) { safeError(res, err, "Failed to update HA failover standby"); }
  });

  // 7. Live Container-Safe Redis Memory & Eviction Tuner (guards against 512MB OOM killer!)
  app.post("/api/render/nodes/:nodeId/memory-tune", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      if (n.runtimeType !== "render") return res.status(400).json({ ok: false, error: "Target node is not a Render Cloud service" });

      const rawMem = sanitizeRenderMemory(req.body && req.body.maxmemory);
      const reqMb = parseMemToMb(rawMem);
      const live = activeNodes.get(n.nodeId);
      const tel = (live && live.lastTelemetry) || n.lastTelemetry || {};
      const containerMb = Number((tel.memory && tel.memory.totalMb) || (n.profile && n.profile.totalRamMb) || 512);
      const maxSafeMb = Math.max(96, Math.floor(containerMb * 0.72));
      if (!reqMb || reqMb < 32 || reqMb > maxSafeMb) {
        return res.status(400).json({
          ok: false,
          error: "Unsafe maxmemory (" + rawMem + ") for " + containerMb + "MB Render container. Choose between 32mb and " + maxSafeMb + "mb to avoid OOM crashes."
        });
      }

      const allowedPolicies = ["noeviction", "allkeys-lru", "volatile-lru", "allkeys-lfu", "volatile-lfu", "volatile-ttl", "allkeys-random"];
      const policy = allowedPolicies.includes(req.body && req.body.policy) ? req.body.policy : "allkeys-lru";

      const out = await sendToNode(n.nodeId, req.user._id, {
        type: "admin_op",
        op: "config_set",
        payload: { maxmemory: rawMem, policy }
      }, 10000);

      recordAuditLog({
        ownerId: req.user._id, nodeId: n.nodeId, category: "CONFIG", action: "render_memory_tuned",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Tuned Render Redis memory to " + rawMem + " (" + policy + ") on " + n.nodeName
      });
      res.json({ ok: true, maxmemory: rawMem, policy, containerMb, maxSafeMb, data: out });
    } catch (err) { safeError(res, err, "Failed to tune Render Redis memory"); }
  });

  // 8. Live Render Blueprint Generator (render.yaml, Dockerfile, package.json & Env Vars)
  app.get("/api/render/blueprint", requireAuth, (req, res) => {
    try {
      const bp = buildRenderBlueprint({
        hubUrl: getBaseUrl(req),
        serviceName: req.query.serviceName,
        region: req.query.region,
        maxMemory: req.query.maxMemory
      });
      res.json({ ok: true, blueprint: bp });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  validateRenderDeployHookUrl,
  sanitizeServiceSlug,
  sanitizeRegion,
  sanitizeRenderMemory,
  buildRenderBlueprint,
  attachRenderRoutes
};
