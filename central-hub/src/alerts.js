"use strict";

const { Alert, User } = require("./models");
const { assertSafeWebhookUrl, signWebhookPayload, decryptSecret } = require("./utils/crypto");
const { sendUserTelegramAlert, sendAdminOpsAlert } = require("./utils/telegram-bridge");
const { sendUserEmailAlert, sendAdminEmailAlert } = require("./utils/email-bridge");

const DEFAULT_ALERT_CONFIG = {
  latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85,
  tempC: 44, batteryLowPct: 15, queueDepth: 64, webhookUrl: "",
  mutedUntil: null, autoResolveEnabled: true, presetName: "balanced"
};

const ALERT_PRESETS = {
  balanced: { label: "Balanced Default", latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85, tempC: 44, batteryLowPct: 15, queueDepth: 64 },
  strict: { label: "Strict Production", latencyP95Ms: 60, errorRatePct: 1.5, cpuPct: 75, memoryPct: 78, tempC: 41, batteryLowPct: 25, queueDepth: 32 },
  battery_saver: { label: "Termux Battery Guard", latencyP95Ms: 180, errorRatePct: 5, cpuPct: 80, memoryPct: 82, tempC: 40, batteryLowPct: 25, queueDepth: 48 },
  cloud_ha: { label: "Cloud HA (Render/GH)", latencyP95Ms: 90, errorRatePct: 2, cpuPct: 85, memoryPct: 80, tempC: 55, batteryLowPct: 10, queueDepth: 96 }
};

function mergeAlertConfig(raw) {
  const src = (raw && typeof raw === "object") ? raw : {};
  let mutedUntil = null;
  if (src.mutedUntil) {
    const dt = new Date(src.mutedUntil);
    if (Number.isFinite(dt.getTime()) && dt.getTime() > Date.now()) mutedUntil = dt.toISOString();
  }
  const presetName = typeof src.presetName === "string" && ["balanced", "strict", "battery_saver", "cloud_ha", "custom"].includes(src.presetName.trim())
    ? src.presetName.trim()
    : "balanced";
  return {
    latencyP95Ms: Math.max(10, Math.min(10000, Number(src.latencyP95Ms || DEFAULT_ALERT_CONFIG.latencyP95Ms))),
    errorRatePct: Math.max(0.5, Math.min(100, Number(src.errorRatePct || DEFAULT_ALERT_CONFIG.errorRatePct))),
    cpuPct: Math.max(20, Math.min(100, Number(src.cpuPct || DEFAULT_ALERT_CONFIG.cpuPct))),
    memoryPct: Math.max(20, Math.min(100, Number(src.memoryPct || DEFAULT_ALERT_CONFIG.memoryPct))),
    tempC: Math.max(30, Math.min(60, Number(src.tempC || DEFAULT_ALERT_CONFIG.tempC))),
    batteryLowPct: Math.max(5, Math.min(50, Number(src.batteryLowPct || DEFAULT_ALERT_CONFIG.batteryLowPct))),
    queueDepth: Math.max(5, Math.min(256, Number(src.queueDepth || DEFAULT_ALERT_CONFIG.queueDepth))),
    webhookUrl: typeof src.webhookUrl === "string" ? src.webhookUrl.trim().slice(0, 300) : "",
    mutedUntil,
    autoResolveEnabled: src.autoResolveEnabled !== false,
    presetName
  };
}

function evaluateAlertConditions({ telemetry, redis, latency, pendingQueueDepth, reconnectsIn5m, alertConfig }) {
  const cfg = mergeAlertConfig(alertConfig);
  const triggered = [];

  if (telemetry) {
    const cpu = telemetry.cpu || {}, mem = telemetry.memory || {}, tmp = telemetry.temperature || {}, bat = telemetry.battery || {}, sto = telemetry.storage || {};
    if (typeof cpu.usagePct === "number" && cpu.usagePct >= cfg.cpuPct) {
      triggered.push({ code: "HIGH_CPU", severity: "warn", title: "High Device CPU", message: "CPU at " + cpu.usagePct + "% (limit " + cfg.cpuPct + "%)" });
    }
    if (typeof mem.usedPct === "number" && mem.usedPct >= cfg.memoryPct) {
      triggered.push({ code: "HIGH_MEMORY", severity: "warn", title: "High System RAM", message: "RAM at " + mem.usedPct + "% (limit " + cfg.memoryPct + "%)" });
    }
    const maxT = tmp.highestReliableC !== undefined ? tmp.highestReliableC : tmp.batteryC;
    if (typeof maxT === "number" && maxT >= cfg.tempC) {
      triggered.push({ code: "HIGH_TEMP", severity: maxT >= 46 ? "critical" : "warn", title: "High Device Temp", message: "Device temp at " + maxT + "C (limit " + cfg.tempC + "C)" });
    }
    if (!bat.redacted && typeof bat.percentage === "number" && !bat.charging && bat.percentage <= cfg.batteryLowPct) {
      triggered.push({ code: "LOW_BATTERY", severity: "warn", title: "Low Battery", message: "Battery at " + bat.percentage + "% (discharging)" });
    }
    if (typeof sto.usedPct === "number" && sto.usedPct >= 90) {
      triggered.push({ code: "DISK_FULL", severity: "critical", title: "Low Storage Space", message: "Device storage at " + sto.usedPct + "%" });
    }
  }

  if (redis) {
    if (redis.maxMemoryBytes > 0 && (redis.usedMemoryBytes / redis.maxMemoryBytes) * 100 >= cfg.memoryPct) {
      const pct = Math.round((redis.usedMemoryBytes / redis.maxMemoryBytes) * 100);
      triggered.push({ code: "REDIS_MEM_HIGH", severity: pct >= 95 ? "critical" : "warn", title: "Redis Memory Pressure", message: "Redis at " + pct + "% (" + redis.usedMemoryHuman + "/" + redis.maxMemoryHuman + ")" });
    }
    if (redis.rdbLastBgsaveStatus && redis.rdbLastBgsaveStatus !== "ok" && redis.rdbLastBgsaveStatus !== "unknown") {
      triggered.push({ code: "PERSISTENCE_FAIL", severity: "critical", title: "RDB Persistence Error", message: "RDB status: " + redis.rdbLastBgsaveStatus });
    }
    if (redis.aofEnabled && redis.aofLastWriteStatus && redis.aofLastWriteStatus !== "ok" && redis.aofLastWriteStatus !== "unknown") {
      triggered.push({ code: "PERSISTENCE_FAIL", severity: "critical", title: "AOF Persistence Error", message: "AOF status: " + redis.aofLastWriteStatus });
    }
    if (redis.backupSummary && redis.backupSummary.lastFailureAt && (!redis.backupSummary.lastSuccessAt || redis.backupSummary.lastFailureAt > redis.backupSummary.lastSuccessAt)) {
      triggered.push({ code: "BACKUP_FAIL", severity: "warn", title: "Backup Failed", message: "Most recent backup failed at " + redis.backupSummary.lastFailureAt });
    }
  }

  // Use rolling windowed error rate (falls back to errorRatePct if older metrics object)
  if (latency && latency.totalRequests >= 10) {
    const winErr = typeof latency.windowErrorRatePct === "number" ? latency.windowErrorRatePct : latency.errorRatePct;
    if (latency.hub_agent_rtt_ms && latency.hub_agent_rtt_ms.p95 >= cfg.latencyP95Ms) {
      triggered.push({ code: "HIGH_LATENCY", severity: "warn", title: "High Hub-Agent P95 RTT", message: "P95 RTT " + latency.hub_agent_rtt_ms.p95 + "ms (limit " + cfg.latencyP95Ms + "ms)" });
    }
    if (winErr >= cfg.errorRatePct) {
      triggered.push({ code: "HIGH_ERROR_RATE", severity: "critical", title: "High Error Rate", message: "Recent error rate " + winErr + "% (limit " + cfg.errorRatePct + "%)" });
    }
  }

  if (typeof pendingQueueDepth === "number" && pendingQueueDepth >= cfg.queueDepth) {
    triggered.push({ code: "QUEUE_CONGESTION", severity: "warn", title: "Queue Congestion", message: pendingQueueDepth + " pending requests queued" });
  }
  if (typeof reconnectsIn5m === "number" && reconnectsIn5m >= 4) {
    triggered.push({ code: "RECONNECT_SPIKE", severity: "warn", title: "Reconnect Spike", message: reconnectsIn5m + " agent reconnects in 5m" });
  }
  return triggered;
}

async function dispatchWebhook(webhookUrl, alertObj) {
  if (!webhookUrl) return false;
  try {
    const safeUrl = await assertSafeWebhookUrl(webhookUrl);
    const body = JSON.stringify({
      event: "redrelay_alert", nodeId: alertObj.nodeId, code: alertObj.code,
      severity: alertObj.severity, title: alertObj.title, message: alertObj.message,
      at: new Date().toISOString()
    });
    const res = await fetch(safeUrl, {
      method: "POST",
      redirect: "error", // Never follow redirects to internal metadata/private IPs!
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "RedRelay-Alert-Engine/3.0",
        "X-RedRelay-Signature": signWebhookPayload(body)
      },
      body,
      signal: AbortSignal.timeout(5000)
    });
    return res.ok;
  } catch { return false; }
}

function shouldSendForEventFilter(events, alertObj) {
  const ev = (events && typeof events === "object") ? events : {};
  const code = String((alertObj && alertObj.code) || "").toUpperCase();
  const sev = String((alertObj && alertObj.severity) || "warn").toLowerCase();
  if (code === "NODE_OFFLINE") return ev.nodeOffline !== false;
  if (code.startsWith("FAILOVER") || code.startsWith("FAILBACK")) return ev.failover !== false;
  if (code.startsWith("BACKUP")) return Boolean(ev.backup);
  if (code.startsWith("SECURITY") || code.startsWith("AUTH") || code.startsWith("TOKEN")) return ev.security !== false;
  if (sev === "critical") return ev.critical !== false;
  return ev.critical !== false;
}

async function dispatchUserIntegrations(ownerId, alertObj) {
  if (!ownerId || !alertObj) return { telegram: false, webhook: false, email: false };
  const out = { telegram: false, webhook: false, email: false };
  try {
    const userDoc = await User.findById(ownerId).select("username email emailVerified integrations").lean();
    const integ = userDoc && userDoc.integrations;
    if (!integ || typeof integ !== "object") return out;

    const em = integ.email;
    if (em && em.enabled === true && userDoc.emailVerified && shouldSendForEventFilter(em.events, alertObj)) {
      const emRes = await sendUserEmailAlert(userDoc, {
        code: alertObj.code || "SYSTEM_ALERT",
        severity: alertObj.severity || "warn",
        title: alertObj.title || alertObj.code || "RedRelay Alert",
        message: alertObj.message || "",
        nodeId: alertObj.nodeId || "fleet",
        nodeName: alertObj.nodeName || undefined,
        incidentId: alertObj._id ? ("INC-" + String(alertObj._id).slice(-6).toUpperCase()) : undefined,
        fields: alertObj.fields || undefined,
        tab: alertObj.tab || "alerts"
      });
      out.email = Boolean(emRes && emRes.ok);
    }

    const tg = integ.telegram;
    const tgHasCreds = Boolean(tg && tg.connected && tg.enabled !== false && tg.chatId && (tg.mode === "official" || tg.botTokenEnc));
    if (tgHasCreds && shouldSendForEventFilter(tg.events, alertObj)) {
      const tgRes = await sendUserTelegramAlert(userDoc, {
        code: alertObj.code || "SYSTEM_ALERT",
        severity: alertObj.severity || "warn",
        title: alertObj.title || alertObj.code || "RedRelay Alert",
        message: alertObj.message || "",
        nodeId: alertObj.nodeId || "fleet",
        nodeName: alertObj.nodeName || undefined,
        incidentId: alertObj._id ? ("INC-" + String(alertObj._id).slice(-6).toUpperCase()) : undefined,
        fields: alertObj.fields || undefined,
        tab: alertObj.tab || "alerts"
      });
      out.telegram = Boolean(tgRes && tgRes.ok);
    }

    const wh = integ.webhook;
    if (wh && wh.connected && wh.enabled !== false && wh.urlEnc && shouldSendForEventFilter(wh.events, alertObj)) {
      const rawUrl = decryptSecret(wh.urlEnc, "webhook-url");
      if (rawUrl) {
        try {
          const safeUrl = await assertSafeWebhookUrl(rawUrl);
          const msgLine = "[" + String(alertObj.severity || "warn").toUpperCase() + "] " + String(alertObj.title || alertObj.code) + " (" + String(alertObj.nodeId || "fleet") + "): " + String(alertObj.message || "");
          const payloadObj = wh.provider === "discord"
            ? { content: msgLine }
            : wh.provider === "slack"
              ? { text: msgLine }
              : { event: "redrelay_alert", nodeId: alertObj.nodeId, code: alertObj.code, severity: alertObj.severity, title: alertObj.title, message: alertObj.message, at: new Date().toISOString() };
          const body = JSON.stringify(payloadObj);
          const resp = await fetch(safeUrl, {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json", "User-Agent": "RedRelay-Alert-Engine/3.0", "X-RedRelay-Signature": signWebhookPayload(body) },
            body,
            signal: AbortSignal.timeout(5000)
          });
          out.webhook = Boolean(resp && resp.ok);
        } catch {}
      }
    }
  } catch {}
  return out;
}

// Throttle alert DB writes per (nodeId:code) to max 1 update per 60s to prevent Mongo write storms
const alertWriteThrottle = new Map();
// Prevent resolved alerts from immediately re-firing & spamming Telegram/UI (default 15m cooldown)
const resolvedAlertCooldown = new Map();
const MANUAL_RESOLVE_COOLDOWN_MS = 15 * 60 * 1000;

function markAlertResolvedCooldown(nodeId, code, durationMs) {
  if (!nodeId) return;
  const until = Date.now() + Math.max(60000, Number(durationMs || MANUAL_RESOLVE_COOLDOWN_MS));
  if (code) resolvedAlertCooldown.set(String(nodeId) + ":" + String(code), until);
  else resolvedAlertCooldown.set(String(nodeId) + ":*", until);
  if (resolvedAlertCooldown.size > 4000) {
    const now = Date.now();
    for (const [k, exp] of resolvedAlertCooldown.entries()) { if (exp <= now) resolvedAlertCooldown.delete(k); }
  }
}

function isAlertInResolveCooldown(nodeId, code) {
  const now = Date.now();
  const exact = resolvedAlertCooldown.get(String(nodeId) + ":" + String(code)) || 0;
  const wild = resolvedAlertCooldown.get(String(nodeId) + ":*") || 0;
  return Math.max(exact, wild) > now;
}

async function raiseOrUpdateAlert(ownerId, nodeId, alertSpec, webhookUrl, onBroadcast, alertConfig) {
  try {
    const now = Date.now();
    if (alertConfig && alertConfig.mutedUntil) {
      const mTs = new Date(alertConfig.mutedUntil).getTime();
      if (Number.isFinite(mTs) && mTs > now) return null;
    }
    if (isAlertInResolveCooldown(nodeId, alertSpec.code)) return null;
    const tKey = nodeId + ":" + alertSpec.code;
    const lastWrite = alertWriteThrottle.get(tKey) || 0;
    if (now - lastWrite < 60000) return null;
    alertWriteThrottle.set(tKey, now);

    const existing = await Alert.findOneAndUpdate(
      { ownerId, nodeId, code: alertSpec.code, status: { $in: ["open", "acknowledged"] } },
      { $inc: { occurrences: 1 }, $set: { message: alertSpec.message, severity: alertSpec.severity || "warn", lastSeenAt: new Date() } },
      { returnDocument: "after" }
    );
    if (existing) return existing;

    const created = await Alert.create({
      ownerId, nodeId, code: alertSpec.code, severity: alertSpec.severity || "warn",
      title: alertSpec.title, message: alertSpec.message, status: "open"
    });
    if (webhookUrl) {
      dispatchWebhook(webhookUrl, created).catch(() => {});
    }
    dispatchUserIntegrations(ownerId, created).catch(() => {});
    if (typeof onBroadcast === "function") onBroadcast(created);
    return created;
  } catch { return null; }
}

// Auto-resolve open alerts when their condition is no longer present in telemetry!
async function autoResolveClearedAlerts(ownerId, nodeId, activeCodes) {
  try {
    const activeSet = Array.from(new Set(activeCodes || []));
    const resolvableCodes = ["HIGH_CPU", "HIGH_MEMORY", "HIGH_TEMP", "LOW_BATTERY", "DISK_FULL", "REDIS_MEM_HIGH", "HIGH_LATENCY", "HIGH_ERROR_RATE", "QUEUE_CONGESTION", "NODE_OFFLINE"];
    const toClear = resolvableCodes.filter((c) => !activeSet.includes(c));
    if (!toClear.length) return 0;
    const clearedDocs = await Alert.find({ ownerId, nodeId, code: { $in: toClear }, status: "open" }).select("code severity title").lean().catch(() => []);
    const res = await Alert.updateMany(
      { ownerId, nodeId, code: { $in: toClear }, status: "open" },
      { $set: { status: "resolved", resolvedAt: new Date() } }
    );
    if ((res.modifiedCount || 0) > 0 && clearedDocs.length) {
      const hadOffline = clearedDocs.some((a) => a.code === "NODE_OFFLINE");
      const hadCrit = clearedDocs.some((a) => a.severity === "critical");
      if (hadOffline || hadCrit) {
        dispatchUserIntegrations(ownerId, {
          nodeId,
          code: hadOffline ? "NODE_ONLINE_RECOVERED" : "INCIDENT_RESOLVED",
          severity: "resolved",
          title: hadOffline ? "Edge Node Back Online" : "Incident Auto-Resolved",
          message: "Cleared " + clearedDocs.map((a) => a.code).join(", ") + " on node " + nodeId + ".",
          tab: "overview"
        }).catch(() => {});
      }
    }
    return res.modifiedCount || 0;
  } catch { return 0; }
}

module.exports = { DEFAULT_ALERT_CONFIG, ALERT_PRESETS, mergeAlertConfig, evaluateAlertConditions, raiseOrUpdateAlert, autoResolveClearedAlerts, markAlertResolvedCooldown, isAlertInResolveCooldown, dispatchWebhook, dispatchUserIntegrations, shouldSendForEventFilter };
