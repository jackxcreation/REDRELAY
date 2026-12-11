"use strict";

const { Alert } = require("./models");

const DEFAULT_ALERT_CONFIG = {
  latencyP95Ms: 120, errorRatePct: 5, cpuPct: 85, memoryPct: 85,
  tempC: 44, batteryLowPct: 15, queueDepth: 64, webhookUrl: ""
};

function mergeAlertConfig(raw) {
  const src = (raw && typeof raw === "object") ? raw : {};
  return {
    latencyP95Ms: Math.max(10, Math.min(10000, Number(src.latencyP95Ms || DEFAULT_ALERT_CONFIG.latencyP95Ms))),
    errorRatePct: Math.max(0.5, Math.min(100, Number(src.errorRatePct || DEFAULT_ALERT_CONFIG.errorRatePct))),
    cpuPct: Math.max(20, Math.min(100, Number(src.cpuPct || DEFAULT_ALERT_CONFIG.cpuPct))),
    memoryPct: Math.max(20, Math.min(100, Number(src.memoryPct || DEFAULT_ALERT_CONFIG.memoryPct))),
    tempC: Math.max(30, Math.min(60, Number(src.tempC || DEFAULT_ALERT_CONFIG.tempC))),
    batteryLowPct: Math.max(5, Math.min(50, Number(src.batteryLowPct || DEFAULT_ALERT_CONFIG.batteryLowPct))),
    queueDepth: Math.max(5, Math.min(256, Number(src.queueDepth || DEFAULT_ALERT_CONFIG.queueDepth))),
    webhookUrl: typeof src.webhookUrl === "string" ? src.webhookUrl.trim().slice(0, 300) : ""
  };
}

function evaluateAlertConditions({ telemetry, redis, latency, pendingQueueDepth, reconnectsIn5m, alertConfig }) {
  const cfg = mergeAlertConfig(alertConfig);
  const triggered = [];

  if (telemetry) {
    const cpu = telemetry.cpu || {}, mem = telemetry.memory || {}, tmp = telemetry.temperature || {}, bat = telemetry.battery || {}, sto = telemetry.storage || {};
    if (typeof cpu.usagePct === "number" && cpu.usagePct >= cfg.cpuPct) {
      triggered.push({ code: "HIGH_CPU", severity: "warn", title: "High Phone CPU", message: "CPU at " + cpu.usagePct + "% (limit " + cfg.cpuPct + "%)" });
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

  if (latency && latency.totalRequests >= 5) {
    if (latency.hub_agent_rtt_ms && latency.hub_agent_rtt_ms.p95 >= cfg.latencyP95Ms) {
      triggered.push({ code: "HIGH_LATENCY", severity: "warn", title: "High Hub-Agent P95 RTT", message: "P95 RTT " + latency.hub_agent_rtt_ms.p95 + "ms (limit " + cfg.latencyP95Ms + "ms)" });
    }
    if (latency.errorRatePct >= cfg.errorRatePct) {
      triggered.push({ code: "HIGH_ERROR_RATE", severity: "critical", title: "High Error Rate", message: "Error rate " + latency.errorRatePct + "% (limit " + cfg.errorRatePct + "%)" });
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
  if (!webhookUrl || !/^https:\/\/.+/i.test(webhookUrl)) return false;
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "RedRelay-Alert-Engine/2.2" },
      body: JSON.stringify({ event: "redrelay_alert", nodeId: alertObj.nodeId, code: alertObj.code, severity: alertObj.severity, title: alertObj.title, message: alertObj.message, at: new Date().toISOString() }),
      signal: AbortSignal.timeout(5000)
    });
    return res.ok;
  } catch { return false; }
}

async function raiseOrUpdateAlert(ownerId, nodeId, alertSpec, webhookUrl, onBroadcast) {
  try {
    const existing = await Alert.findOne({ ownerId, nodeId, code: alertSpec.code, status: { $in: ["open", "acknowledged"] } });
    if (existing) {
      existing.occurrences += 1; existing.message = alertSpec.message; existing.severity = alertSpec.severity; existing.lastSeenAt = new Date();
      await existing.save(); return existing;
    }
    const created = await Alert.create({ ownerId, nodeId, code: alertSpec.code, severity: alertSpec.severity || "warn", title: alertSpec.title, message: alertSpec.message, status: "open" });
    if (webhookUrl) {
      dispatchWebhook(webhookUrl, created).then((ok) => { if (ok) Alert.updateOne({ _id: created._id }, { $set: { webhookDispatched: true } }).catch(() => {}); }).catch(() => {});
    }
    if (typeof onBroadcast === "function") onBroadcast(created);
    return created;
  } catch { return null; }
}

module.exports = { DEFAULT_ALERT_CONFIG, mergeAlertConfig, evaluateAlertConditions, raiseOrUpdateAlert };
