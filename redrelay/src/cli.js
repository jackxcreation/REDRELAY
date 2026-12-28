"use strict";

const fs = require("fs");
const { spawn, spawnSync } = require("child_process");
const {
  PID_FILE, RUNTIME_FILE, AUDIT_LOG_FILE, AGENT_LOG_FILE, REDIS_LOG_FILE,
  BOOT_SCRIPT, AGENT_VERSION, isTermuxEnv, readJsonSafe, loadConfig,
  saveConfig, validateConfigPatch, isDaemonRunning
} = require("./config");
const { collectTelemetry } = require("./telemetry");
const { RedisManager } = require("./redis-manager");
const { runFullSetup, runBrowserPairing, launchDetachedDaemon, ensurePcRedisEngine } = require("./setup");
const { detectTermuxSource, checkCompanionAppInstalled } = require("./termux-env");
const { detectPlatform, detectRedisBackend, getPcStartupPath, removePcAutostart } = require("./platform");
const renderPlatform = require("./platforms/render");
const githubPlatform = require("./platforms/github");
const { EdgeRelay } = require("./edge-relay");

const C = { g: "\x1b[32m", y: "\x1b[33m", r: "\x1b[31m", c: "\x1b[36m", m: "\x1b[35m", b: "\x1b[1m", n: "\x1b[0m" };
const fmtBytes = (b) => { const n = Number(b || 0); return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(2) + " MB" : (n / 1073741824).toFixed(2) + " GB"; };

function stopDaemon() {
  const pid = isDaemonRunning();
  if (!pid) { console.log(C.y + "RedRelay daemon is not running." + C.n); return; }
  console.log(C.c + "Stopping RedRelay daemon (PID: " + pid + ")..." + C.n);
  try { process.kill(pid, "SIGTERM"); } catch {}
  for (let i = 0; i < 20; i++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); if (!isDaemonRunning()) break; }
  if (isDaemonRunning()) {
    try { process.kill(pid, "SIGKILL"); } catch {}
    for (let i = 0; i < 8; i++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); if (!isDaemonRunning()) break; }
  }
  if (isDaemonRunning()) {
    console.log(C.r + "RedRelay daemon (PID: " + pid + ") did not stop; PID file kept." + C.n);
    process.exitCode = 1;
    return;
  }
  try { fs.unlinkSync(PID_FILE); } catch {}
  console.log(C.g + "RedRelay stopped cleanly." + C.n);
}

async function unlinkDevice() {
  const cfg = loadConfig(); stopDaemon();
  if (cfg.linked && cfg.nodeId && cfg.nodeSecret && cfg.hubUrl) {
    try {
      const r = await fetch(cfg.hubUrl.replace(/\/+$/, "") + "/api/agent/unlink", {
        method: "POST", headers: { "x-node-id": cfg.nodeId, "x-node-secret": cfg.nodeSecret, "x-device-id": cfg.deviceId }, signal: AbortSignal.timeout(8000)
      });
      console.log(r.ok ? (C.g + "Hub-side node, active WebSockets & all project API tokens revoked!" + C.n) : (C.y + "Hub returned HTTP " + r.status + C.n));
    } catch (err) { console.log(C.y + "Could not reach Hub (" + err.message + "). Revoke from Dashboard if needed." + C.n); }
  }
  if (!isTermuxEnv()) removePcAutostart();
  cfg.linked = false; cfg.nodeId = null; cfg.nodeSecret = null; cfg.ownerUsername = null; cfg.wsUrl = null; saveConfig(cfg);
  console.log(C.g + "Local credentials wiped cleanly." + C.n);
}

async function handleBackupCli(args) {
  const sub = args[0] || "create";
  // Validate BEFORE touching config/Redis: an unknown subcommand used to
  // fall through and silently create a backup.
  if (!["create", "list", "verify", "restore"].includes(sub)) {
    console.log(C.r + "Usage: redrelay backup [create|list|verify <backupId>|restore <backupId>]" + C.n);
    process.exitCode = 1;
    return;
  }
  if ((sub === "verify" || sub === "restore") && !args[1]) {
    console.log(C.r + "Usage: redrelay backup " + sub + " <backupId>" + C.n);
    process.exitCode = 1;
    return;
  }
  if ((sub === "create" || sub === "list") && args[1] !== undefined) {
    console.log(C.r + "Usage: redrelay backup " + sub + " (no extra arguments)" + C.n);
    process.exitCode = 1;
    return;
  }
  const rm = new RedisManager(loadConfig());
  try {
    if (sub === "list") {
      const st = rm.backupMgr.getStatus();
      console.log("\nLocal Verified Backups (" + st.count + "/" + st.retentionCount + " retained | dir: " + st.backupDir + "):");
      if (!st.backups.length) console.log("  (None yet. Run: redrelay backup create)");
      for (const b of st.backups) console.log("  - " + b.id + " | " + fmtBytes(b.storedSizeBytes) + " | enc=" + b.encrypted + " | verified=" + b.verified + " | " + b.createdAt);
      console.log(""); return;
    }
    if (sub === "verify") {
      const res = await rm.backupMgr.verifyBackup(args[1]);
      console.log(C.g + "Backup verified OK: " + res.id + " (" + fmtBytes(res.rawSizeBytes) + ", sha256=" + res.sha256.slice(0, 12) + "...)" + C.n); return;
    }
    if (sub === "restore") {
      await rm.attachToRunningServer();
      const res = await rm.backupMgr.restoreBackup(args[1]);
      console.log(C.g + "Backup restored cleanly: " + res.backupId + " (pre-restore copy: " + (res.preRestoreSnapshot || "none") + ")" + C.n); return;
    }
    await rm.attachToRunningServer();
    const entry = await rm.backupMgr.createBackup({ trigger: "cli" });
    console.log(C.g + "Local verified backup created: " + entry.id + " (" + fmtBytes(entry.storedSizeBytes) + ")" + C.n);
  } finally { rm.closeClients(); }
}

async function showStatus() {
  const cfg = loadConfig(), pid = isDaemonRunning(), rt = readJsonSafe(RUNTIME_FILE, null), priv = cfg.telemetry || {};
  const plat = detectPlatform();
  const rb = detectRedisBackend({ platformInfo: plat });
  console.log("\n" + C.c + "================ REDRELAY NODE STATUS (v" + AGENT_VERSION + ") ================" + C.n);
  console.log("  Daemon     : " + (pid ? C.g + "RUNNING (PID " + pid + ")" + C.n : C.r + "STOPPED" + C.n));
  console.log("  Redis      : " + (rb.type !== "missing" ? C.g + rb.type.toUpperCase() + (rb.binary ? (" (" + rb.binary + ")") : "") + C.n : C.y + "MISSING (run: redrelay setup)" + C.n));
  console.log("  Hub URL    : " + C.c + cfg.hubUrl + C.n);
  console.log("  Linked     : " + (cfg.linked ? C.g + "YES (" + cfg.nodeId + " | @" + cfg.ownerUsername + ")" + C.n : C.y + "NO (run: redrelay link)" + C.n));
  console.log("  Durability : AOF=" + (cfg.aofEnabled !== false ? "everysec" : "OFF") + " | Policy=" + cfg.redisEvictionPolicy + " | BackupEvery=" + cfg.backupIntervalMin + "m");
  console.log("  Privacy    : deviceInfo=" + Boolean(priv.deviceInfo) + " | battery=" + Boolean(priv.battery) + " | network=" + Boolean(priv.network) + " | gps=" + Boolean(priv.gps));
  if (rt && rt.uplink) {
    console.log("  WSS Uplink : " + (rt.uplink.connected ? C.g + "CONNECTED" + C.n : C.r + "OFFLINE (" + (rt.uplink.lastError || "reconnecting") + ")" + C.n));
    console.log("  Power Mode : " + C.m + String(rt.powerMode || "performance").toUpperCase() + C.n + " | Active: " + (rt.guard ? rt.guard.activeOps + "/" + rt.guard.maxConcurrentOps : "0") + " | Cutoff: " + (rt.guard ? rt.guard.hardThermalCutoffC + "C" : "46C"));
  }
  console.log(C.c + "=================================================================" + C.n + "\n");
}

async function showStats() {
  const cfg = loadConfig();
  await collectTelemetry({ cfg, force: true });
  await new Promise((r) => setTimeout(r, 600));
  const hw = await collectTelemetry({ cfg, force: true, forceGps: Boolean(cfg.telemetry && cfg.telemetry.gps) });
  const rm = new RedisManager(cfg);
  let redis = null;
  try {
    await rm.attachToRunningServer();
    if (await rm.isLocalPingOk()) redis = await rm.getRedisSummary();
  } finally {
    rm.closeClients();
  }
  console.log("\n" + C.m + "================= REDRELAY LIVE TELEMETRY =================" + C.n);
  console.log("  Device      : " + C.b + (hw.device.deviceName || "Hidden") + C.n);
  console.log("  Battery     : " + (hw.battery.redacted ? "Hidden" : ((hw.battery.percentage ?? "N/A") + "% | " + (hw.battery.charging ? "CHARGING" : "BATTERY"))));
  console.log("  Temperature : Battery " + (hw.temperature.batteryC ?? "N/A") + "C | CPU " + (hw.temperature.cpuC ?? "N/A") + "C");
  console.log("  CPU / RAM   : " + (hw.cpu.usagePct ?? "N/A") + "% | RAM " + hw.memory.usedMb + "/" + hw.memory.totalMb + "MB (" + hw.memory.usedPct + "%)");
  console.log("  Network     : " + (hw.network.redacted ? "Hidden" : (hw.network.operator + " (" + hw.network.transport + ") ↓" + fmtBytes(hw.network.speed.downloadBps) + "/s ↑" + fmtBytes(hw.network.speed.uploadBps) + "/s")));
  console.log("  GPS         : " + (!hw.gps.enabled ? "OFF (opt-in)" : (hw.gps.available ? hw.gps.latitude + ", " + hw.gps.longitude : "Unavailable")));
  console.log("  Redis Local : " + (redis ? (C.g + "ONLINE" + C.n + " | AOF=" + (redis.aofEnabled ? "ON" : "OFF") + " | RAM " + redis.usedMemoryHuman + "/" + redis.maxMemoryHuman + " | Keys " + redis.totalKeys) : (C.r + "OFFLINE" + C.n)));
  console.log(C.m + "===========================================================" + C.n + "\n");
}

async function runDoctor(args) {
  const netDiag = Array.isArray(args) && args.includes("--net");
  const cfg = loadConfig();
  const check = (ok, label, detail) => console.log("  " + (ok ? C.g + "[PASS]" : C.y + "[WARN]") + C.n + " " + label + (detail ? " — " + detail : ""));
  console.log("\n" + C.c + "=== RedRelay System Doctor (v" + AGENT_VERSION + ") ===" + C.n);
  const plat = detectPlatform();
  check(true, "Runtime Mode", plat.isTermux ? "PHONE (Android Termux)" : ("PC (" + plat.osLabel + ")"));
  if (plat.isTermux) {
    const tSrc = detectTermuxSource();
    check(tSrc.isFdroid, "Official F-Droid Termux", tSrc.isFdroid ? "Verified (F_DROID)" : (tSrc.label + " — switch to F-Droid!"));
    check(checkCompanionAppInstalled("com.termux.api").installed, "Termux:API Companion App");
    check(checkCompanionAppInstalled("com.termux.boot").installed, "Termux:Boot Companion App");
    check(fs.existsSync(BOOT_SCRIPT), "Termux:Boot script");
  } else {
    const pcBoot = getPcStartupPath(plat);
    check(Boolean(pcBoot && fs.existsSync(pcBoot)), "PC Startup Auto-Start", pcBoot || "N/A");
  }
  const rb = detectRedisBackend({ platformInfo: plat });
  check(rb.type !== "missing", "Local Redis Backend", rb.type !== "missing" ? (rb.type.toUpperCase() + (rb.binary ? (" (" + rb.binary + ")") : "")) : "Not found — run: redrelay setup");
  check(cfg.aofEnabled !== false, "AOF Durability (everysec)");
  check(cfg.linked, "Cloud Hub Pairing", cfg.linked ? cfg.nodeId : "Not linked");
  check(Boolean(isDaemonRunning()), "Background Daemon", isDaemonRunning() ? ("PID " + isDaemonRunning()) : "Stopped");
  let hubReady = false;
  try { hubReady = (await fetch(cfg.hubUrl + "/health/ready", { signal: AbortSignal.timeout(5000) })).ok; } catch {}
  check(hubReady, "Hub Readiness (TLS + DB)", cfg.hubUrl + "/health/ready");
  if (isTermuxEnv()) {
    console.log("  " + C.c + "[INFO]" + C.n + " Android 12+ tip: disable Phantom Process Killer (adb shell device_config put activity_manager max_phantom_processes 2147483647) & keep 5GHz Wi-Fi.");
  }
  if (netDiag) {
    console.log("\n  " + C.c + "Running 10-probe network RTT, jitter & packet-loss test -> " + cfg.hubUrl + "/health/live ..." + C.n);
    const { performance } = require("perf_hooks");
    const rtts = []; let lost = 0;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      try {
        const r = await fetch(cfg.hubUrl + "/health/live", { signal: AbortSignal.timeout(4000) });
        if (r.ok) rtts.push(Number((performance.now() - t0).toFixed(2))); else lost++;
      } catch { lost++; }
    }
    if (rtts.length) {
      const avg = Number((rtts.reduce((a, b) => a + b, 0) / rtts.length).toFixed(2));
      const sorted = rtts.slice().sort((a, b) => a - b);
      let jitterSum = 0;
      for (let i = 1; i < rtts.length; i++) jitterSum += Math.abs(rtts[i] - rtts[i - 1]);
      const jitter = rtts.length > 1 ? Number((jitterSum / (rtts.length - 1)).toFixed(2)) : 0;
      console.log("  " + C.g + "[NET]" + C.n + " Min=" + sorted[0] + "ms | Avg=" + avg + "ms | P95=" + sorted[Math.floor(sorted.length * 0.95)] + "ms | Jitter=" + jitter + "ms | Loss=" + (lost * 10) + "%");
    } else {
      console.log("  " + C.r + "[NET]" + C.n + " 100% packet loss (Hub unreachable)");
    }
  }
  console.log("");
}

function tailLogs(which) {
  const map = { audit: AUDIT_LOG_FILE, agent: AGENT_LOG_FILE, daemon: AGENT_LOG_FILE, redis: REDIS_LOG_FILE };
  const target = map[which || "agent"] || AGENT_LOG_FILE;
  if (!fs.existsSync(target)) fs.writeFileSync(target, "");
  console.log(C.y + "Streaming " + (which || "agent") + " logs (Ctrl+C exits log view only)...\n" + C.n);

  // Pure Node.js cross-platform log tailer (works natively on Windows, macOS, Linux & Termux!)
  let pos = 0;
  try {
    const initial = fs.readFileSync(target, "utf8");
    pos = Buffer.byteLength(initial, "utf8");
    const lastLines = initial.split(/\r?\n/).slice(-40).join("\n");
    if (lastLines) process.stdout.write(lastLines + "\n");
  } catch {}

  const watcher = fs.watchFile(target, { interval: 500 }, (curr) => {
    if (curr.size < pos) pos = 0;
    if (curr.size > pos) {
      const stream = fs.createReadStream(target, { start: pos, end: curr.size - 1, encoding: "utf8" });
      stream.on("data", (chunk) => process.stdout.write(chunk));
      pos = curr.size;
    }
  });
  process.on("SIGINT", () => { try { fs.unwatchFile(target); } catch {} process.exit(0); });
  return watcher;
}

function redactConfigForDisplay(cfg) {
  const out = { ...(cfg || {}) };
  for (const secretKey of ["nodeSecret", "redisPassword", "agentAclPassword", "runtimeAclPassword", "backupKey"]) {
    if (out[secretKey]) out[secretKey] = "***hidden***";
  }
  if (out.backupKeyRing && typeof out.backupKeyRing === "object") {
    const maskedRing = {};
    for (const k of Object.keys(out.backupKeyRing)) maskedRing[k] = "***hidden***";
    out.backupKeyRing = maskedRing;
  }
  for (const nestedKey of ["offsiteBackup", "s3"]) {
    if (out[nestedKey] && typeof out[nestedKey] === "object") {
      out[nestedKey] = { ...out[nestedKey] };
      if (out[nestedKey].secretAccessKey) out[nestedKey].secretAccessKey = "***hidden***";
    }
  }
  return out;
}

function handleConfig(args) {
  const sub = args[0] || "show";
  if (sub !== "show" && sub !== "set") {
    console.log("Usage: redrelay config show | redrelay config set <key> <value>");
    process.exitCode = 1;
    return;
  }
  if (sub === "set" && (!args[1] || args[2] === undefined || args.length > 3)) {
    console.log("Usage: redrelay config set <key> <value>");
    process.exitCode = 1;
    return;
  }
  const cfg = loadConfig();
  if (sub === "show") { console.log(JSON.stringify(redactConfigForDisplay(cfg), null, 2)); return; }
  if (sub === "set") {
    let validated;
    try { validated = validateConfigPatch(args[1], args[2]); }
    catch (err) { console.log(C.r + err.message + C.n); process.exitCode = 1; return; }
    const key = args[1];
    if (["gps", "deviceInfo", "battery", "network", "networkDetails"].includes(key)) {
      if (!cfg.telemetry) cfg.telemetry = { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false };
      cfg.telemetry[key] = validated;
    } else { cfg[key] = validated; if (key === "hubUrl") cfg.wsUrl = null; }
    saveConfig(cfg);
    console.log(C.g + "Updated " + key + " = " + validated + ". Run: redrelay restart" + C.n);
    return;
  }
}

async function handleFederationCli(args, hubArg) {
  const cfg = loadConfig();
  const getArg = (flag, def) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] !== undefined ? args[idx + 1] : def;
  };
  const hubUrl = (hubArg || getArg("--hub", cfg.hubUrl || "")).replace(/\/+$/, "");
  if (!hubUrl) {
    console.log(C.r + "Hub URL required. Pass --hub <url> or run: redrelay setup" + C.n);
    process.exitCode = 1;
    return;
  }
  const sub = args[0] || "status";
  if (!["status", "join", "leave"].includes(sub)) {
    console.log(C.r + "Usage: redrelay federation [status|join|leave] [--hub <url>] [--vault-token <token>] [--directory <url>] [--region <code>] [--endpoint <wss>]" + C.n);
    process.exitCode = 1;
    return;
  }
  if (sub === "status") {
    const res = await fetch(hubUrl + "/api/federation/status", { signal: AbortSignal.timeout(8000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      console.log(C.r + "Failed to read federation status: " + (data.error || "HTTP " + res.status) + C.n);
      process.exitCode = 1;
      return;
    }
    console.log("\n" + C.c + "=== REDRELAY GLOBAL MESH FEDERATION ===" + C.n);
    console.log("  Hub URL            : " + hubUrl);
    console.log("  Mode               : " + (data.mode === "federated" ? C.g + "FEDERATED" + C.n : C.y + "STANDALONE" + C.n));
    console.log("  Hub ID             : " + (data.hubId || "--"));
    console.log("  Region / Continent : " + (data.regionCode || "global") + (data.continent ? " (" + data.continent + ")" : ""));
    console.log("  Directory          : " + (data.directoryUrl || "--"));
    console.log("  Contributed Tunnels: " + Number(data.contributedTunnels || 0) + " (" + Number(data.localActiveRelays || 0) + " active local relay)");
    console.log("  Unlocked Regions   : " + Number(data.unlockedRegionsCount || 0) + (Array.isArray(data.unlockedRegions) && data.unlockedRegions.length ? " [" + data.unlockedRegions.join(", ") + "]" : ""));
    if (data.mode !== "federated") {
      console.log("  " + C.y + "Tip:" + C.n + " Contribute a regional relay -> unlock E2EE relays worldwide: redrelay federation join --vault-token <token>");
    }
    console.log("");
    return;
  }

  let vaultToken = getArg("--vault-token", process.env.REDRELAY_VAULT_TOKEN || "");
  if (!vaultToken) {
    console.log(C.y + "Admin Vault token required. Pass --vault-token <x-admin-vault-token> (or unlock Admin Vault in /console-v2 -> Founder Vault) or set REDRELAY_VAULT_TOKEN." + C.n);
    process.exitCode = 1;
    return;
  }

  const endpoint = sub === "join" ? "/api/federation/join" : "/api/federation/leave";
  const body = sub === "join" ? {
    directoryUrl: getArg("--directory", undefined),
    regionCode: getArg("--region", undefined),
    continent: getArg("--continent", undefined),
    relayEndpoint: getArg("--endpoint", undefined)
  } : { directoryUrl: getArg("--directory", undefined) };

  const res = await fetch(hubUrl + endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Admin-Vault-Token": vaultToken,
      "X-Requested-With": "RedRelayCLI"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.log(C.r + "Federation " + sub + " failed: " + (data.error || "HTTP " + res.status) + C.n);
    process.exitCode = 1;
    return;
  }
  console.log(C.g + "Federation " + sub + " succeeded -> mode=" + data.mode + " (hubId=" + (data.hubId || (data.status && data.status.hubId) || "") + ")" + C.n);
}

function printHelp() {
  console.log("\n" + C.g + C.b + "RedRelay CLI v" + AGENT_VERSION + C.n + " — Hardened Termux 24x7 Edge Redis Node\n");
  console.log("  redrelay setup [--hub <url>]        Guided setup, permissions, boot & Chrome Hub pairing");
  console.log("  redrelay start | stop | restart     Control detached 24x7 background daemon");
  console.log("  redrelay status | stats             Daemon status & live hardware/Redis telemetry");
  console.log("  redrelay link | unlink              Pair device or remotely revoke Hub credentials");
  console.log("  redrelay backup [create|list|verify|restore <id>]  Verified local encrypted backups");
  console.log("  redrelay logs [agent|redis|audit]   Stream live logs (Ctrl+C safe)");
  console.log("  redrelay bench [ops]                Local phone Redis baseline benchmark");
  console.log("  redrelay doctor [--net]             Diagnose Termux, Redis, Boot & Hub RTT/jitter/loss");
  console.log("  redrelay relay start [opts]         Start stateless zero-trust blind regional relay");
  console.log("  redrelay federation [status|join|leave]  Manage Global Mesh Federation peering");
  console.log("  redrelay config [show|set]          Validated config & privacy toggles\n");
}

async function runCli(argv) {
  const cmd = argv[0] || "help", rest = argv.slice(1);
  const hubIdx = rest.indexOf("--hub"), hubArg = hubIdx >= 0 ? rest[hubIdx + 1] : null;
  if (hubIdx >= 0 && !hubArg) { console.log(C.r + "Usage: --hub <url>" + C.n); process.exitCode = 1; return; }
  switch (cmd) {
    case "setup": if (githubPlatform.isGithubEnv()) { console.log("GitHub Actions detected — run: npx redrelay start"); return; } if (renderPlatform.isRenderEnv()) return renderPlatform.prepareBuild(); return runFullSetup({ hubUrl: hubArg ? validateConfigPatch("hubUrl", hubArg) : null, noClear: rest.includes("--no-clear"), forceNonFdroid: rest.includes("--force") });
    case "start": {
      if (githubPlatform.isGithubEnv()) return githubPlatform.runStart({ hubUrl: hubArg ? validateConfigPatch("hubUrl", hubArg) : null });
      if (renderPlatform.isRenderEnv()) return renderPlatform.runStart({ hubUrl: hubArg ? validateConfigPatch("hubUrl", hubArg) : null });
      const cfg = loadConfig();
      if (!cfg.linked) return runFullSetup({ hubUrl: hubArg ? validateConfigPatch("hubUrl", hubArg) : null });
      const plat = detectPlatform();
      if (plat.osFamily === "windows" && ["auto", "native"].includes(String(cfg.redisBackend || "auto").toLowerCase())) {
        const redisReady = await ensurePcRedisEngine(plat, cfg);
        if (!redisReady.ok) {
          process.exitCode = 1;
          return;
        }
      }
      console.log(C.g + "Started (PID: " + launchDetachedDaemon() + ")." + C.n);
      return;
    }
    case "stop": return stopDaemon();
    case "restart": stopDaemon(); console.log(C.g + "Restarted (PID: " + launchDetachedDaemon() + ")." + C.n); return;
    case "status": return showStatus();
    case "stats": return showStats();
    case "link": { const cfg = loadConfig(); if (hubArg) { cfg.hubUrl = validateConfigPatch("hubUrl", hubArg); cfg.wsUrl = null; saveConfig(cfg); } const r = await runBrowserPairing(cfg); if (r.status === "approved") { stopDaemon(); console.log(C.g + "Connected (PID: " + launchDetachedDaemon() + ")!" + C.n); } return; }
    case "unlink": return unlinkDevice();
    case "logs": {
      const which = rest[0] || "agent";
      if (!["agent", "daemon", "audit", "redis"].includes(which)) {
        console.log(C.r + "Usage: redrelay logs [agent|redis|audit]" + C.n);
        process.exitCode = 1;
        return;
      }
      return tailLogs(which);
    }
    case "backup": return handleBackupCli(rest);
    case "bench": {
      const ops = rest[0] === undefined ? 150 : (/^\d+$/.test(rest[0]) ? Number(rest[0]) : NaN);
      if (!Number.isInteger(ops) || ops < 20 || ops > 500) {
        console.log(C.r + "Usage: redrelay bench [ops 20-500]" + C.n);
        process.exitCode = 1;
        return;
      }
      const rm = new RedisManager(loadConfig()); try { await rm.attachToRunningServer(); const r = await rm.handleAdminOp("benchmark", { db: 0, opType: "SETGET", ops }); console.log(C.g + "Local Phone Redis (" + r.ops + " SET+GET): " + r.opsPerSec + " ops/s | p95 " + r.p95Ms + "ms" + C.n); } finally { rm.closeClients(); } return; }
    case "doctor": return runDoctor(rest);
    case "relay": {
      const sub = rest[0] || "start";
      if (sub !== "start") {
        console.log(C.r + "Usage: redrelay relay start [--port 6395] [--host ::] [--region in-odisha] [--hub <url>] [--relay-id <id>] [--relay-secret <s>] [--cap-mb 5000] [--max-tunnels 100]" + C.n);
        process.exitCode = 1;
        return;
      }
      const getArg = (flag, def) => {
        const idx = rest.indexOf(flag);
        return idx >= 0 && rest[idx + 1] !== undefined ? rest[idx + 1] : def;
      };
      const cfg = loadConfig();
      const relay = new EdgeRelay({
        host: getArg("--host", "::"),
        port: Number(getArg("--port", "6395")),
        region: getArg("--region", "global"),
        hubUrl: hubArg || getArg("--hub", cfg.hubUrl || ""),
        relayId: getArg("--relay-id", process.env.REDRELAY_RELAY_ID || ""),
        relaySecret: getArg("--relay-secret", process.env.REDRELAY_RELAY_SECRET || ""),
        dailyDataCapMb: Number(getArg("--cap-mb", "5000")),
        maxTunnels: Number(getArg("--max-tunnels", "100")),
        tlsCertPath: getArg("--tls-cert", null),
        tlsKeyPath: getArg("--tls-key", null)
      });
      const stats = await relay.start();
      console.log(C.g + "RedRelay Blind Edge Relay listening: " + stats.endpoint + " (region=" + stats.region + ", zero-logging=ON)" + C.n);
      if (relay.hubUrl) {
        try {
          const fsRes = await fetch(relay.hubUrl + "/api/federation/status", { signal: AbortSignal.timeout(2500) });
          const fsData = await fsRes.json().catch(() => null);
          if (fsData && fsData.ok && fsData.mode === "standalone") {
            console.log(C.y + "[Tip]" + C.n + " Hub is STANDALONE. Run `redrelay federation join` (or enable in Admin Vault -> Relays) to contribute this relay and unlock remote global regions.");
          }
        } catch {}
      }
      await new Promise((resolve) => {
        const onSig = () => relay.stop().finally(resolve);
        process.once("SIGINT", onSig);
        process.once("SIGTERM", onSig);
      });
      return;
    }
    case "federation": return handleFederationCli(rest, hubArg);
    case "config": return handleConfig(rest);
    case "update": { const res = spawnSync("npm", ["install", "-g", "redrelay@latest"], { stdio: "inherit", env: { ...process.env, REDRELAY_SKIP_POSTINSTALL: "1" } }); if (res.status === 0 && isDaemonRunning()) { stopDaemon(); console.log(C.g + "Updated & restarted (PID: " + launchDetachedDaemon() + ")!" + C.n); } return; }
    default: return printHelp();
  }
}

module.exports = { runCli, redactConfigForDisplay, handleBackupCli, handleConfig };


