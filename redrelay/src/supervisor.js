"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  PID_FILE,
  AGENT_LOG_FILE,
  ensureDirs,
  acquireDaemonLock,
  releaseDaemonLock
} = require("./config");

const MAX_CRASHES = 5;
const CRASH_WINDOW_MS = 5 * 60 * 1000;

class DaemonSupervisor {
  constructor(opts) {
    const o = opts || {};
    this.maxCrashes = Number(o.maxCrashes || MAX_CRASHES);
    this.windowMs = Number(o.windowMs || CRASH_WINDOW_MS);
    this.crashTimes = [];
    this.stopping = false;
    this.child = null;
    this.respawnTimer = null;
  }

  recordExit(code, signal, nowMs) {
    const now = nowMs || Date.now();
    if (this.stopping || code === 0 || signal === "SIGTERM") {
      return { shouldRespawn: false, delayMs: 0, crashesInWindow: this.crashTimes.length };
    }
    while (this.crashTimes.length && now - this.crashTimes[0] > this.windowMs) {
      this.crashTimes.shift();
    }
    this.crashTimes.push(now);
    if (this.crashTimes.length > this.maxCrashes) {
      return { shouldRespawn: false, delayMs: 0, crashesInWindow: this.crashTimes.length, exhausted: true };
    }
    const delayMs = Math.min(30000, 1500 * Math.pow(2, this.crashTimes.length - 1));
    return { shouldRespawn: true, delayMs, crashesInWindow: this.crashTimes.length };
  }
}

if (require.main === module || process.argv[2] === "_supervisor") {
  ensureDirs();
  if (!acquireDaemonLock()) {
    console.error("[Supervisor] Another RedRelay supervisor/daemon holds the lock. Exiting.");
    process.exit(1);
  }
  fs.writeFileSync(PID_FILE, String(process.pid), { mode: 0o600 });

  const sup = new DaemonSupervisor();
  const binPath = path.join(__dirname, "..", "bin", "redrelay.js");

  const logLine = (msg) => {
    try { fs.appendFileSync(AGENT_LOG_FILE, "[" + new Date().toISOString() + "] " + msg + "\n"); } catch {}
  };

  const spawnWorker = () => {
    if (sup.stopping) return;
    const logFd = fs.openSync(AGENT_LOG_FILE, "a");
    const child = spawn(process.execPath, [binPath, "_daemon"], {
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...process.env, REDRELAY_SUPERVISED: "1" }
    });
    try { fs.closeSync(logFd); } catch {}
    sup.child = child;
    logLine("[SUPERVISOR] Spawned daemon worker PID=" + child.pid);

    child.on("exit", (code, signal) => {
      sup.child = null;
      const decision = sup.recordExit(code, signal);
      if (sup.stopping) {
        cleanupAndExit(0);
        return;
      }
      if (!decision.shouldRespawn) {
        logLine("[SUPERVISOR] Worker exited (code=" + code + ", sig=" + signal + ", crashes=" + decision.crashesInWindow + "). Not respawning.");
        cleanupAndExit(decision.exhausted ? 1 : (code || 0));
        return;
      }
      logLine("[SUPERVISOR] Worker crashed (code=" + code + ", sig=" + signal + "). Respawning in " + decision.delayMs + "ms (crash " + decision.crashesInWindow + "/" + sup.maxCrashes + ")");
      sup.respawnTimer = setTimeout(spawnWorker, decision.delayMs);
    });
  };

  const cleanupAndExit = (exitCode) => {
    clearTimeout(sup.respawnTimer);
    try { fs.unlinkSync(PID_FILE); } catch {}
    releaseDaemonLock();
    process.exit(exitCode || 0);
  };

  const handleStop = (sig) => {
    if (sup.stopping) return;
    sup.stopping = true;
    clearTimeout(sup.respawnTimer);
    logLine("[SUPERVISOR] Received " + sig + " — stopping daemon worker...");
    if (sup.child) {
      try { sup.child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        if (sup.child) { try { sup.child.kill("SIGKILL"); } catch {} }
        cleanupAndExit(0);
      }, 6000).unref();
    } else {
      cleanupAndExit(0);
    }
  };

  process.on("SIGTERM", () => handleStop("SIGTERM"));
  process.on("SIGINT", () => handleStop("SIGINT"));
  process.on("SIGHUP", () => { if (sup.child) { try { sup.child.kill("SIGHUP"); } catch {} } });

  spawnWorker();
}

module.exports = { DaemonSupervisor };


