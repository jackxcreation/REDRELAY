"use strict";

const fs = require("fs");
const { execSync } = require("child_process");
const {
  PID_FILE, RUNTIME_FILE, loadConfig, initDeviceProfileAsync,
  writeJsonAtomic, ensureDirs, acquireDaemonLock, releaseDaemonLock
} = require("./config");
const { initAudit, updateGuardPolicy, guardState, writeAudit } = require("./security");
const { getThermalSnapshot, persistUsage, collectTelemetry } = require("./telemetry");
const { RedisManager } = require("./redis-manager");
const { HubUplink } = require("./uplink");

const IS_SUPERVISED = process.env.REDRELAY_SUPERVISED === "1";
let cfg = null;
let redisMgr = null;
if (require.main === module || process.argv[2] === "_daemon") {
  ensureDirs();
  if (!IS_SUPERVISED) {
    if (!acquireDaemonLock()) {
      console.error("[Daemon] Another RedRelay daemon instance holds the lock. Exiting.");
      process.exit(1);
    }
    fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });
  }
  try { execSync("termux-wake-lock", { stdio: "ignore", timeout: 2000 }); } catch {}
  cfg = loadConfig();
  redisMgr = new RedisManager(cfg);
}
const startedAtIso = new Date().toISOString();
let uplink = null, currentPowerMode = "performance", shuttingDown = false;
let watchdogTimer = null, backupTimer = null;

const MAX_REDIS_RESTARTS = 5, RESTART_WINDOW_MS = 10 * 60 * 1000;
const redisRestartTimestamps = [];
let redisDegraded = false;
let lastRestartStatus = { countInWindow: 0, degraded: false, lastRestartAt: null, lastError: null };

function saveRuntimeSnapshot(extra) {
  writeJsonAtomic(RUNTIME_FILE, Object.assign({
    pid: process.pid, startedAt: startedAtIso, uptimeSec: Math.floor(process.uptime()),
    powerMode: currentPowerMode, redisRestartStatus: lastRestartStatus,
    guard: {
      activeOps: guardState.activeOps, queuedOps: guardState.queuedOps, maxConcurrentOps: guardState.maxConcurrentOps,
      rejected429: guardState.rejected429, cancelledOps: guardState.cancelledOps, tempC: guardState.tempC, hardThermalCutoffC: guardState.hardThermalCutoffC
    },
    uplink: uplink ? uplink.getStatus() : { connected: false },
    updatedAt: new Date().toISOString()
  }, extra || {}), 0o600);
}

async function evaluateThermalPolicy() {
  const snap = await getThermalSnapshot(false);
  const temp = snap.temperature.highestReliableC, charging = snap.battery.charging;
  let target = currentPowerMode;
  if (cfg.powerOverride && cfg.powerOverride !== "auto") target = cfg.powerOverride;
  else if (temp !== null) {
    if (temp >= (cfg.thermalThrottleOn || 43)) target = "thermal_throttle";
    else if (currentPowerMode === "thermal_throttle" && temp > (cfg.thermalThrottleOff || 39)) target = "thermal_throttle";
    else if (charging || temp >= (cfg.thermalEcoOn || 39)) target = "charging_eco";
    else if (currentPowerMode === "charging_eco" && temp > (cfg.thermalEcoOff || 36)) target = "charging_eco";
    else target = "performance";
  } else target = charging ? "charging_eco" : "performance";

  if (target !== currentPowerMode) {
    currentPowerMode = target;
    await redisMgr.setHz(target === "thermal_throttle" ? 2 : target === "charging_eco" ? 3 : 6);
    writeAudit("[THERMAL] Mode -> " + target.toUpperCase() + " (maxTemp=" + temp + "C, charging=" + charging + ")");
  }
  updateGuardPolicy(target, temp, cfg.powerOverride || "auto", cfg.thermalHardCutoffC || 46);
}

async function attemptBoundedRedisRestart() {
  const now = Date.now();
  while (redisRestartTimestamps.length && now - redisRestartTimestamps[0] > RESTART_WINDOW_MS) redisRestartTimestamps.shift();
  if (redisRestartTimestamps.length >= MAX_REDIS_RESTARTS) {
    if (!redisDegraded) {
      redisDegraded = true;
      writeAudit("[WATCHDOG_DEGRADED] Redis exceeded " + MAX_REDIS_RESTARTS + " restarts in 10m; pausing auto-restart.");
    }
    lastRestartStatus = { countInWindow: redisRestartTimestamps.length, degraded: true, lastRestartAt: lastRestartStatus.lastRestartAt, lastError: "Bounded restart limit reached" };
    return false;
  }
  redisRestartTimestamps.push(now);
  redisDegraded = false;
  lastRestartStatus = { countInWindow: redisRestartTimestamps.length, degraded: false, lastRestartAt: new Date(now).toISOString(), lastError: null };
  writeAudit("[WATCHDOG] Local Redis unresponsive — restart attempt " + redisRestartTimestamps.length + "/" + MAX_REDIS_RESTARTS);
  try { await redisMgr.startServer(); return true; }
  catch (err) { lastRestartStatus.lastError = err.message; writeAudit("[WATCHDOG_FAIL] " + err.message); return false; }
}

async function shutdown(exitCode, reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(watchdogTimer); clearInterval(backupTimer);
  writeAudit("[DAEMON] Graceful shutdown (" + (reason || "SIGTERM") + ")...");
  persistUsage(true);
  if (uplink) uplink.stop();
  await redisMgr.stopServer().catch(() => {});
  try { execSync("termux-wake-unlock", { stdio: "ignore", timeout: 2000 }); } catch {}
  try { fs.unlinkSync(RUNTIME_FILE); } catch {}
  if (!IS_SUPERVISED) {
    try { fs.unlinkSync(PID_FILE); } catch {}
    releaseDaemonLock();
  }
  process.exit(exitCode || 0);
}

process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
process.on("SIGINT", () => shutdown(0, "SIGINT"));
process.on("SIGHUP", () => {
  try { cfg = loadConfig(); redisMgr.cfg = cfg; if (uplink) uplink.cfg = cfg; writeAudit("[DAEMON] Reloaded config on SIGHUP"); } catch {}
});
let uncaughtCount = 0;
process.on("uncaughtException", (err) => {
  uncaughtCount++;
  console.error("[Daemon Uncaught #" + uncaughtCount + "]", err && err.stack ? err.stack : err);
  writeAudit("[DAEMON_ERR] " + (err && err.message ? err.message : String(err)));
  if (uncaughtCount >= 5) shutdown(1, "repeated_uncaught_exceptions");
});
process.on("unhandledRejection", (err) => { console.error("[Daemon UnhandledRejection]", err); });

async function verifyStartupRestoreRecovery(backupMgr) {
  const rec = await backupMgr.recoverInterruptedRestore();
  if (rec && rec.rollbackFailed === true) {
    const msg = "RESTORE_RECOVERY_FAILED: interrupted backup restore rollback failed (" + (Array.isArray(rec.errors) ? rec.errors.join("; ") : "unknown") + ") — refusing to start Redis/Hub uplink until manual recovery";
    writeAudit("[RESTORE_RECOVERY_FATAL] " + msg);
    throw Object.assign(new Error(msg), { code: "RESTORE_RECOVERY_FAILED", rollbackFailed: true });
  }
  return rec;
}

async function main() {
  initAudit((line) => { if (uplink) uplink.pushAuditLine(line); });
  await initDeviceProfileAsync(false);
  // v3.8 P1: Fail closed on interrupted restore rollback failure — NEVER start Redis/Hub uplink on corrupt recovery state!
  await verifyStartupRestoreRecovery(redisMgr.backupMgr);
  await redisMgr.startServer();
  uplink = new HubUplink(cfg, redisMgr, () => saveRuntimeSnapshot());
  uplink.start();

  await evaluateThermalPolicy();
  saveRuntimeSnapshot({ lastHardware: await collectTelemetry({ cfg, force: false }).catch(() => null) });

  let watchdogRunning = false;
  watchdogTimer = setInterval(async () => {
    if (watchdogRunning || shuttingDown) return;
    watchdogRunning = true;
    try {
      if (!(await redisMgr.isLocalPingOk())) await attemptBoundedRedisRestart();
      else if (redisDegraded) { redisDegraded = false; lastRestartStatus.degraded = false; writeAudit("[WATCHDOG] Redis recovered healthy."); }
      await evaluateThermalPolicy();
      const summary = await redisMgr.getRedisSummary().catch(() => null);
      if (summary && summary.alerts && summary.alerts.length) {
        for (const a of summary.alerts) writeAudit("[ALERT] " + a.code + ": " + a.message);
      }
      persistUsage(false);
      saveRuntimeSnapshot();
    } catch {} finally { watchdogRunning = false; }
  }, 15000);

  const bkpMs = Math.max(5, Number(cfg.backupIntervalMin || 60)) * 60 * 1000;
  backupTimer = setInterval(() => {
    if (!shuttingDown) redisMgr.backupMgr.createBackup({ trigger: "scheduled" }).catch(() => {});
  }, bkpMs);
  backupTimer.unref();
}

if (require.main === module || process.argv[2] === "_daemon") {
  main().catch((err) => { console.error("[Daemon Boot Fatal]", err && err.message ? err.message : err); shutdown(1, "boot_fatal"); });
}

module.exports = { verifyStartupRestoreRecovery };


