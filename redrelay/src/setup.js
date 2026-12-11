"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const {
  BOOT_DIR, BOOT_SCRIPT, AGENT_LOG_FILE, ensureDirs, isTermuxEnv,
  safeExec, initDeviceProfileAsync, loadConfig, saveConfig, isDaemonRunning
} = require("./config");
const { collectTelemetry } = require("./telemetry");

const C = { g: "\x1b[32m", y: "\x1b[33m", r: "\x1b[31m", c: "\x1b[36m", m: "\x1b[35m", b: "\x1b[1m", n: "\x1b[0m" };
const logStep = (s, t, m) => console.log(C.c + "[" + s + "/" + t + "]" + C.n + " " + C.b + m + C.n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasBin = (name) => Boolean(safeExec("command -v " + name, 1500));

async function installTermuxDeps() {
  if (!isTermuxEnv()) {
    console.log(C.y + "  -> Non-Termux OS detected; skipping pkg install." + C.n);
    return;
  }
  const required = [
    ["redis-server", "redis"],
    ["termux-battery-status", "termux-api"],
    ["curl", "curl"],
    ["pkill", "procps"],
    ["ip", "iproute2"]
  ];
  const missing = required.filter(([bin]) => !hasBin(bin)).map(([, pkg]) => pkg);
  if (!missing.length) {
    console.log(C.g + "  OK: All Termux system packages already installed." + C.n);
    return;
  }
  console.log(C.y + "  Installing missing packages: " + missing.join(", ") + "..." + C.n);
  spawnSync("pkg", ["update", "-y"], { stdio: "ignore" });
  for (const pkg of missing) spawnSync("pkg", ["install", "-y", pkg], { stdio: "inherit" });
  console.log(C.g + "  OK: System packages ready." + C.n);
}

async function requestAndroidPermissions() {
  if (!isTermuxEnv()) return;
  if (hasBin("termux-setup-storage")) {
    spawnSync("termux-setup-storage", [], { stdio: "ignore", timeout: 5000 });
    await sleep(1500);
  }
  const res = spawnSync("am", [
    "start", "-a", "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", "-d", "package:com.termux"
  ], { stdio: "ignore", timeout: 4000 });
  if (res.status !== 0) {
    spawnSync("am", ["start", "-a", "android.settings.IGNORE_BATTERY_OPTIMIZATION_SETTINGS"], { stdio: "ignore", timeout: 4000 });
  }
  await sleep(1200);
  console.log(C.g + "  OK: Storage & Battery Unrestricted prompts triggered." + C.n);
}

function setupTermuxBoot() {
  if (!isTermuxEnv()) return;
  fs.mkdirSync(BOOT_DIR, { recursive: true });
  const redrelayBin = safeExec("command -v redrelay", 1500) || (process.env.PREFIX + "/bin/redrelay");
  const script = [
    "#!/data/data/com.termux/files/usr/bin/bash",
    "termux-wake-lock || true",
    "for i in 1 2 3 4 5 6 7 8 9 10 11 12; do",
    "  if curl -sf --connect-timeout 3 --max-time 5 https://connectivitycheck.gstatic.com/generate_204 >/dev/null 2>&1; then break; fi",
    "  sleep 5",
    "done",
    "exec \"" + redrelayBin + "\" start >> \"" + AGENT_LOG_FILE + "\" 2>&1"
  ].join("\n") + "\n";
  fs.writeFileSync(BOOT_SCRIPT, script, { mode: 0o755 });
  console.log(C.g + "  OK: Termux:Boot script saved at " + BOOT_SCRIPT + C.n);
}

function openUrlInChrome(url) {
  if (isTermuxEnv()) {
    const chrome = spawnSync("am", [
      "start", "-n", "com.android.chrome/com.google.android.apps.chrome.Main", "-a", "android.intent.action.VIEW", "-d", url
    ], { stdio: "ignore", timeout: 4000 });
    if (chrome.status === 0) return true;
    if (hasBin("termux-open-url") && spawnSync("termux-open-url", [url], { stdio: "ignore", timeout: 4000 }).status === 0) return true;
    return spawnSync("am", ["start", "-a", "android.intent.action.VIEW", "-d", url], { stdio: "ignore", timeout: 4000 }).status === 0;
  }
  if (process.platform === "win32") { spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref(); return true; }
  if (process.platform === "darwin") { spawn("open", [url], { detached: true, stdio: "ignore" }).unref(); return true; }
  spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  return true;
}

async function runBrowserPairing(cfg) {
  const hub = cfg.hubUrl.replace(/\/+$/, "");
  const profile = await initDeviceProfileAsync(false);
  const hwSnap = await collectTelemetry({ cfg, force: false }).catch(() => null);

  console.log(C.c + "  -> Contacting RedRelay Hub: " + hub + C.n);

  let initRes;
  try {
    const resp = await fetch(hub + "/api/pair/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deviceId: cfg.deviceId,
        deviceName: cfg.deviceName || profile.deviceName,
        profile,
        initialTelemetry: hwSnap
      })
    });
    initRes = await resp.json();
    if (!resp.ok || !initRes.ok) throw new Error(initRes.error || ("HTTP " + resp.status));
  } catch (err) {
    console.log(C.y + "  Hub unreachable right now (" + err.message + ")." + C.n);
    console.log(C.y + "  Configure Hub: redrelay config set hubUrl https://your-hub.onrender.com && redrelay link" + C.n);
    return { status: "hub_offline" };
  }

  const verifyUrl = initRes.verifyUrl || (hub + "/pair?code=" + encodeURIComponent(initRes.pairCode));
  console.log("\n" + C.m + "========================================================" + C.n);
  console.log(C.b + "  Device Name  : " + C.g + profile.deviceName + C.n);
  console.log(C.b + "  Pairing Code : " + C.y + initRes.pairCode + C.n);
  console.log(C.b + "  Approve URL  : " + C.c + verifyUrl + C.n);
  console.log(C.m + "========================================================" + C.n);
  console.log("  Opening Chrome to Login / Signup & Approve this phone...\n");
  openUrlInChrome(verifyUrl);

  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(2500);
    try {
      const pollUrl = hub + "/api/pair/poll/" + encodeURIComponent(initRes.pairingId) + "?secret=" + encodeURIComponent(initRes.pollSecret);
      const r = await fetch(pollUrl);
      const d = await r.json();
      if (!r.ok || !d.ok) continue;

      if (d.status === "approved" && d.nodeId && d.nodeSecret) {
        cfg.linked = true;
        cfg.nodeId = d.nodeId;
        cfg.nodeSecret = d.nodeSecret;
        cfg.ownerUsername = d.ownerUsername || "user";
        cfg.deviceName = d.nodeName || cfg.deviceName;
        cfg.wsUrl = d.wsUrl || null;
        saveConfig(cfg);
        console.log(C.g + "  APPROVED! Linked to @" + cfg.ownerUsername + " (Node: " + cfg.nodeId + ")" + C.n);
        return { status: "approved" };
      }
      if (d.status === "deferred") {
        console.log(C.y + "  Deferred ('Add Later'). Run 'redrelay link' whenever ready." + C.n);
        return { status: "deferred" };
      }
      if (d.status === "expired" || d.status === "rejected") {
        console.log(C.r + "  Pairing " + d.status + ". Run 'redrelay link' to retry." + C.n);
        return { status: d.status };
      }
    } catch {}
  }
  console.log(C.y + "  Pairing timed out. Run 'redrelay link' to retry." + C.n);
  return { status: "timeout" };
}

function launchDetachedDaemon() {
  ensureDirs();
  const runningPid = isDaemonRunning();
  if (runningPid) return runningPid;

  const binPath = path.join(__dirname, "..", "bin", "redrelay.js");
  const logFd = fs.openSync(AGENT_LOG_FILE, "a");
  const child = spawn(process.execPath, [binPath, "_supervisor"], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env }
  });
  child.unref();
  return child.pid;
}

async function runFullSetup(opts) {
  const options = opts || {};
  ensureDirs();
  const cfg = loadConfig();
  if (options.hubUrl) {
    cfg.hubUrl = String(options.hubUrl).replace(/\/+$/, "");
    cfg.wsUrl = null;
    saveConfig(cfg);
  }

  console.log("\n" + C.g + C.b + "=== REDRELAY v2.3 EDGE NODE SETUP ===" + C.n + "\n");
  logStep(1, 5, "Checking & installing required Termux packages...");
  await installTermuxDeps();
  logStep(2, 5, "Requesting Android Storage & Battery Unrestricted permissions...");
  await requestAndroidPermissions();
  logStep(3, 5, "Configuring Termux:Boot auto-start...");
  setupTermuxBoot();
  logStep(4, 5, "Linking device securely to RedRelay Cloud Hub...");
  let pairResult = { status: "already_linked" };
  if (!cfg.linked || options.forceRelink) pairResult = await runBrowserPairing(cfg);
  else console.log(C.g + "  OK: Already linked as " + cfg.nodeId + " (@" + cfg.ownerUsername + ")." + C.n);

  logStep(5, 5, "Starting detached background daemon...");
  if (cfg.linked) {
    const pid = launchDetachedDaemon();
    await sleep(2000);
    console.log(C.g + "\n  RedRelay v2.3 is LIVE in background (PID: " + pid + ")!" + C.n);
    console.log(C.c + "  Note: Default Redis policy is 'noeviction' with AOF everysec for data safety." + C.n);
    console.log(C.c + "  GPS telemetry is OFF by default (enable via: redrelay config set gps true).\n" + C.n);
    if (process.stdout.isTTY && !options.noClear) {
      await sleep(1200);
      process.stdout.write("\x1Bc");
      console.log(C.g + "RedRelay v2.3 running in background." + C.n + " Commands: redrelay status | stats | logs | stop");
    }
  } else if (pairResult.status !== "deferred") {
    console.log(C.y + "\n  Setup ready! Finish linking anytime with: redrelay link\n" + C.n);
  }
}

module.exports = { runFullSetup, runBrowserPairing, launchDetachedDaemon, setupTermuxBoot, requestAndroidPermissions };
