"use strict";

const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const {
  BOOT_DIR, BOOT_SCRIPT, AGENT_LOG_FILE, DEFAULT_HUB_URL, ensureDirs, isTermuxEnv,
  safeExec, initDeviceProfileAsync, loadConfig, saveConfig, isDaemonRunning
} = require("./config");
const { collectTelemetry } = require("./telemetry");
const {
  detectPlatform,
  hasCommand,
  findNativeRedisBinary,
  installPortableWindowsRedis,
  detectRedisBackend,
  setupPcAutostart
} = require("./platform");
const {
  detectTermuxSource,
  downloadFdroidApk,
  triggerApkInstallerOrBrowser,
  checkCompanionAppInstalled,
  launchTermuxBootOnce,
  openPackagePermissionSettings,
  formatNonFdroidBanner
} = require("./termux-env");
const { getDeviceFingerprint } = require("./device-fingerprint");

const C = { g: "\x1b[32m", y: "\x1b[33m", r: "\x1b[31m", c: "\x1b[36m", m: "\x1b[35m", b: "\x1b[1m", n: "\x1b[0m" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasBin = (name) => hasCommand(name);

let ttyFd = null;
function openTtyIfNeeded(fromPostinstall) {
  if (!fromPostinstall || process.stdout.isTTY) return;
  try {
    ttyFd = fs.openSync(process.platform === "win32" ? "CONOUT$" : "/dev/tty", "w");
  } catch { ttyFd = null; }
}
function closeTty() {
  if (ttyFd !== null) { try { fs.closeSync(ttyFd); } catch {} ttyFd = null; }
}
function say(msg) {
  const line = String(msg) + "\n";
  if (ttyFd !== null) {
    try { fs.writeSync(ttyFd, line); return; } catch {}
  }
  process.stdout.write(line);
}
const logStep = (s, t, m) => say(C.c + "[" + s + "/" + t + "]" + C.n + " " + C.b + m + C.n);

function runTermuxLauncher(cmd, args, spawnFn) {
  const sp = spawnFn || spawnSync;
  try {
    const r = sp(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    if (!r || r.error || r.status !== 0) return false;
    const out = String((r.stdout || "") + "\n" + (r.stderr || ""));
    if (/error:|exception|unable to resolve|permission denial|activity not started|not found|failed/i.test(out)) return false;
    return true;
  } catch {
    return false;
  }
}

function openUrlInBrowser(url, opts) {
  const o = opts || {};
  const sp = o.spawnFn || spawnSync;
  const checkBin = o.hasBinFn || hasBin;
  const termuxMode = o.isTermux !== undefined ? Boolean(o.isTermux) : isTermuxEnv();
  if (termuxMode) {
    // Also copy link to Android clipboard when termux-clipboard-set is present (helpful fallback if OEM blocks intents)
    if (checkBin("termux-clipboard-set")) {
      try { sp("termux-clipboard-set", [], { input: String(url), stdio: ["pipe", "ignore", "ignore"], timeout: 2000 }); } catch {}
    }
    // 1. Official Termux intent bridge (works reliably across Android 10-17!)
    if (checkBin("termux-open-url") && runTermuxLauncher("termux-open-url", [url], sp)) return true;
    if (checkBin("termux-open") && runTermuxLauncher("termux-open", [url], sp)) return true;
    // 2. Generic Android VIEW intent (works with any default browser)
    if (runTermuxLauncher("am", ["start", "--user", "0", "-a", "android.intent.action.VIEW", "-c", "android.intent.category.BROWSABLE", "-d", url], sp)) return true;
    // 3. Explicit Chrome fallback
    if (runTermuxLauncher("am", ["start", "--user", "0", "-n", "com.android.chrome/com.google.android.apps.chrome.Main", "-a", "android.intent.action.VIEW", "-d", url], sp)) return true;
    return runTermuxLauncher("am", ["start", "-a", "android.intent.action.VIEW", "-d", url], sp);
  }
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    return true;
  }
  if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    return true;
  }
  spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  return true;
}

function checkBinaryRunnable(bin, args, spawnFn) {
  const sp = spawnFn || spawnSync;
  try {
    const r = sp(bin, args || ["--version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
    const combined = String((r && r.stdout) || "") + "\n" + String((r && r.stderr) || "");
    const linkerBroken = /CANNOT LINK EXECUTABLE|library .* not found|libssl\.so|libcrypto\.so|symbol lookup error/i.test(combined);
    if (!r || r.error || r.status !== 0 || linkerBroken) {
      return {
        ok: false,
        linkerBroken,
        output: combined.trim() || (r && r.error ? r.error.message : ("exit " + (r ? r.status : "?")))
      };
    }
    return { ok: true, linkerBroken: false, output: combined.trim().split(/\r?\n/)[0] || "" };
  } catch (err) {
    return { ok: false, linkerBroken: false, output: err && err.message ? err.message : String(err) };
  }
}

// ==============================================================================
// ANDROID TERMUX SETUP STEPS
// ==============================================================================
async function verifyFdroidTermux(options) {
  const info = detectTermuxSource();
  if (info.isFdroid) {
    say(C.g + "  OK: Verified Official F-Droid Termux (v" + (info.version || "?") + ")." + C.n);
    return { ok: true, info };
  }
  if (options.forceNonFdroid || process.env.REDRELAY_ALLOW_NON_FDROID === "1") {
    say(C.y + "  WARN: Non-F-Droid Termux (" + info.label + ") detected, continuing because --force was set." + C.n);
    return { ok: true, forced: true, info };
  }
  if (hasBin("termux-setup-storage")) {
    spawnSync("termux-setup-storage", [], { stdio: "ignore", timeout: 4000 });
    await sleep(1000);
  }
  say(C.r + C.b + "  ALERT: Non-F-Droid Termux detected (" + info.label + ")!" + C.n);
  say(C.c + "  -> Downloading Official F-Droid Termux APK now..." + C.n);
  const dl = await downloadFdroidApk("com.termux");
  say(formatNonFdroidBanner(info, dl));
  triggerApkInstallerOrBrowser(dl.filePath, dl.apkUrl || dl.pageUrl, openUrlInBrowser);
  return { ok: false, info, download: dl };
}

async function installTermuxDeps(opts) {
  const o = opts || {};
  const sp = o.spawnFn || spawnSync;
  const checkBin = o.hasBinFn || hasBin;
  const outStdio = ttyFd !== null ? ["ignore", ttyFd, ttyFd] : "inherit";
  const nonIntEnv = { ...process.env, DEBIAN_FRONTEND: "noninteractive" };
  const dpkgOpts = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"];
  const required = [
    ["redis-server", "redis", ["--version"]],
    ["openssl", "openssl", ["version"]],
    ["termux-battery-status", "termux-api", null],
    ["curl", "curl", ["--version"]],
    ["pkill", "procps", null],
    ["ip", "iproute2", null]
  ];

  const missing = [];
  const broken = [];
  let hasAbiMismatch = false;
  for (const [bin, pkg, probeArgs] of required) {
    if (!checkBin(bin)) {
      missing.push(pkg);
      continue;
    }
    if (probeArgs) {
      const probe = checkBinaryRunnable(bin, probeArgs, sp);
      if (!probe.ok) {
        broken.push({ bin, pkg, reason: probe.output });
        if (probe.linkerBroken) hasAbiMismatch = true;
      }
    }
  }

  // Check if core packages (openssl, redis, termux-api) have outdated versions available
  let upgradableCore = [];
  try {
    sp("pkg", ["update", "-y"], { stdio: "ignore", env: nonIntEnv, timeout: 60000 });
    const up = sp("apt", ["list", "--upgradable"], { encoding: "utf8", env: nonIntEnv, timeout: 15000, stdio: ["ignore", "pipe", "ignore"] });
    const upText = String((up && up.stdout) || "");
    for (const corePkg of ["openssl", "redis", "termux-api", "curl"]) {
      if (new RegExp("^" + corePkg + "/", "m").test(upText)) upgradableCore.push(corePkg);
    }
  } catch {}

  if (!missing.length && !broken.length && !upgradableCore.length) {
    const rVer = checkBinaryRunnable("redis-server", ["--version"], sp);
    say(C.g + "  OK: All Termux CLI packages installed & up-to-date" + (rVer.ok && rVer.output ? (" (" + rVer.output.split(" ").slice(0, 3).join(" ") + ")") : "") + "." + C.n);
    return { status: "ok", installed: [], upgraded: [], healedAbi: false };
  }

  if (hasAbiMismatch) {
    say(C.y + "  AUTO-HEAL: Detected shared-library/OpenSSL ABI mismatch (" + broken.map((b) => b.bin).join(", ") + ") — upgrading Termux packages automatically..." + C.n);
    sp("pkg", ["upgrade", "-y", ...dpkgOpts], { stdio: outStdio, env: nonIntEnv, timeout: 240000 });
  } else if (upgradableCore.length) {
    say(C.c + "  AUTO-UPDATE: Upgrading older Termux packages: " + upgradableCore.join(", ") + "..." + C.n);
    sp("pkg", ["upgrade", "-y", ...dpkgOpts], { stdio: outStdio, env: nonIntEnv, timeout: 240000 });
  }

  const toInstall = Array.from(new Set([...missing, ...broken.map((b) => b.pkg), ...upgradableCore]));
  if (toInstall.length) {
    say(C.y + "  Installing/syncing Termux packages: " + toInstall.join(", ") + "..." + C.n);
    sp("pkg", ["install", "-y", ...dpkgOpts, ...toInstall], { stdio: outStdio, env: nonIntEnv, timeout: 240000 });
  }

  // Final verification of redis-server binary; reinstall openssl + redis if still broken
  let finalRedis = checkBinaryRunnable("redis-server", ["--version"], sp);
  if (!finalRedis.ok) {
    say(C.y + "  AUTO-HEAL: Reinstalling openssl & redis to resolve linker mismatch..." + C.n);
    sp("pkg", ["reinstall", "-y", ...dpkgOpts, "openssl", "redis"], { stdio: outStdio, env: nonIntEnv, timeout: 240000 });
    finalRedis = checkBinaryRunnable("redis-server", ["--version"], sp);
  }

  if (finalRedis.ok) {
    say(C.g + "  OK: Termux CLI packages & Redis verified (" + finalRedis.output.split(" ").slice(0, 3).join(" ") + ")." + C.n);
  } else {
    say(C.r + "  WARN: redis-server still failed verification: " + finalRedis.output + C.n);
  }
  return { status: finalRedis.ok ? "ok" : "warn", installed: missing, upgraded: upgradableCore, healedAbi: hasAbiMismatch };
}

async function ensureCompanionAppsAndPermissions() {
  if (hasBin("termux-setup-storage")) {
    spawnSync("termux-setup-storage", [], { stdio: "ignore", timeout: 5000 });
    await sleep(1200);
  }
  openPackagePermissionSettings("com.termux");
  await sleep(900);

  const companions = [
    { pkg: "com.termux.api", label: "Termux:API", purpose: "Battery, Thermal, Network & GPS telemetry" },
    { pkg: "com.termux.boot", label: "Termux:Boot", purpose: "24x7 Auto-Start after phone reboot" }
  ];

  for (const app of companions) {
    if (checkCompanionAppInstalled(app.pkg).installed) {
      say(C.g + "  OK: " + app.label + " companion app is installed." + C.n);
    } else {
      say(C.y + "  MISSING: " + app.label + " (" + app.purpose + ") not found!" + C.n);
      say(C.c + "  -> Downloading official F-Droid " + app.label + " APK..." + C.n);
      const dl = await downloadFdroidApk(app.pkg);
      say(dl.downloaded && dl.filePath
        ? (C.g + "  -> Saved: " + dl.filePath + " — Opening Android Installer (tap INSTALL)..." + C.n)
        : (C.c + "  -> Opening F-Droid download page in Chrome (tap Download & Install)..." + C.n));
      triggerApkInstallerOrBrowser(dl.filePath, dl.apkUrl || dl.pageUrl, openUrlInBrowser);

      let installedNow = false;
      for (let i = 0; i < 10; i++) {
        await sleep(3500);
        if (checkCompanionAppInstalled(app.pkg).installed) {
          installedNow = true;
          say(C.g + "  OK: " + app.label + " installation detected!" + C.n);
          break;
        }
      }
      if (!installedNow) {
        say(C.y + "  NOTE: Finish tapping Install on " + app.label + " (" + (dl.filePath || dl.pageUrl) + "), then run 'redrelay doctor'." + C.n);
      }
    }
  }

  if (checkCompanionAppInstalled("com.termux.boot").installed) {
    launchTermuxBootOnce();
    openPackagePermissionSettings("com.termux.boot");
    await sleep(800);
    say(C.g + "  OK: Termux:Boot initialized & Battery Unrestricted requested." + C.n);
  }
  if (checkCompanionAppInstalled("com.termux.api").installed) {
    openPackagePermissionSettings("com.termux.api");
    await sleep(800);
    say(C.g + "  OK: Termux:API Permissions & Battery settings opened (tap Allow)." + C.n);
  }
}

function setupTermuxBoot() {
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
  say(C.g + "  OK: Termux:Boot script saved at " + BOOT_SCRIPT + C.n);
}

// ==============================================================================
// PC (WINDOWS / LINUX / MACOS) SETUP STEPS
// ==============================================================================
async function ensurePcRedisEngine(plat, cfg, opts) {
  const o = opts || {};
  const detectNativeFn = o.findNativeRedisBinary || findNativeRedisBinary;
  const installWinPortableFn = o.installPortableWindowsRedis || installPortableWindowsRedis;
  const detectBackendFn = o.detectRedisBackend || detectRedisBackend;
  const saveCfgFn = o.saveConfig || saveConfig;

  if (plat.osFamily === "windows") {
    const existingNative = detectNativeFn({ platformInfo: plat });
    if (existingNative) {
      const backend = { type: "native", binary: existingNative, osFamily: "windows" };
      cfg.redisBackend = "native";
      cfg.redisUseUnixSocket = false;
      saveCfgFn(cfg);
      say(C.g + "  OK: Local Redis backend ready -> NATIVE (" + existingNative + ")" + C.n);
      return { ok: true, backend };
    }

    say(C.c + "  No native redis-server.exe found in PATH or ~/.redrelay/bin/redis/ — auto-installing portable Windows Redis (zero-admin)..." + C.n);
    const portable = await installWinPortableFn({
      onLog: (msg) => say(C.c + "  -> " + msg + C.n)
    });
    if (portable && portable.ok && portable.binary) {
      const backend = { type: "native", binary: portable.binary, osFamily: "windows" };
      cfg.redisBackend = "native";
      cfg.redisUseUnixSocket = false;
      saveCfgFn(cfg);
      say(C.g + "  OK: Portable Windows Redis installed -> " + portable.binary + C.n);
      return { ok: true, backend };
    }

    say(C.y + "  WARN: Portable Windows Redis download failed (" + ((portable && portable.error) || "unknown error") + "). Checking Docker/WSL fallbacks..." + C.n);
    const fallback = detectBackendFn({ platformInfo: plat });
    if (fallback.type !== "missing") {
      cfg.redisBackend = fallback.type;
      cfg.redisUseUnixSocket = false;
      saveCfgFn(cfg);
      say(C.g + "  OK: Local Redis fallback ready -> " + fallback.type.toUpperCase() + (fallback.binary ? (" (" + fallback.binary + ")") : "") + C.n);
      return { ok: true, backend: fallback };
    }

    say("\n" + C.y + C.b + "  [PC REDIS REQUIRED]" + C.n + " Portable download failed and no Docker/WSL Redis fallback was found.");
    say("  Choose ANY ONE option on Windows, then run " + C.g + "redrelay start" + C.n + ":");
    say("    Option A (Retry portable): Check internet access and re-run " + C.g + "redrelay setup" + C.n);
    say("    Option B (Docker Desktop): Start Docker Desktop — RedRelay auto-runs redis:7-alpine.");
    say("    Option C (WSL2 Ubuntu)   : wsl sudo apt update && wsl sudo apt install -y redis-server");
    say("    Option D (Manual Winget) : winget install -e --id Redis.Redis (may require Admin/UAC)\n");
    return { ok: false, backend: fallback };
  }

  let backend = detectBackendFn({ platformInfo: plat });
  if (backend.type !== "missing") {
    cfg.redisBackend = backend.type;
    cfg.redisUseUnixSocket = false;
    saveCfgFn(cfg);
    say(C.g + "  OK: Local Redis backend ready -> " + backend.type.toUpperCase() + (backend.binary ? (" (" + backend.binary + ")") : "") + C.n);
    return { ok: true, backend };
  }

  say(C.y + "  No local Redis engine detected on " + plat.osLabel + ". Attempting automatic setup..." + C.n);

  if (plat.osFamily === "macos" && hasBin("brew")) {
    say(C.c + "  -> Installing Redis via Homebrew (brew install redis)..." + C.n);
    spawnSync("brew", ["install", "redis"], { stdio: "inherit" });
    backend = detectBackendFn({ platformInfo: plat });
  } else if (plat.osFamily === "linux") {
    const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
    if (isRoot && hasBin("apt-get")) {
      say(C.c + "  -> Installing redis-server via apt-get..." + C.n);
      spawnSync("apt-get", ["update", "-y"], { stdio: "ignore" });
      spawnSync("apt-get", ["install", "-y", "redis-server"], { stdio: "inherit" });
      backend = detectBackendFn({ platformInfo: plat });
    }
  }

  if (backend.type !== "missing") {
    cfg.redisBackend = backend.type;
    cfg.redisUseUnixSocket = false;
    saveCfgFn(cfg);
    say(C.g + "  OK: Redis backend installed -> " + backend.type.toUpperCase() + C.n);
    return { ok: true, backend };
  }

  say("\n" + C.y + C.b + "  [PC REDIS REQUIRED]" + C.n + " Automatic install could not finish without admin/Docker.");
  if (plat.osFamily === "macos") {
    say("  Run: " + C.g + "brew install redis" + C.n + " (or start Docker Desktop), then run " + C.g + "redrelay start" + C.n + "\n");
  } else {
    say("  Run: " + C.g + "sudo apt install -y redis-server" + C.n + " (or start Docker), then run " + C.g + "redrelay start" + C.n + "\n");
  }
  return { ok: false, backend };
}

function configurePcBoot(plat) {
  const binPath = path.join(__dirname, "..", "bin", "redrelay.js");
  try {
    const res = setupPcAutostart(binPath, AGENT_LOG_FILE, { platformInfo: plat });
    if (res.configured) {
      say(C.g + "  OK: PC Auto-Start configured (" + res.type + ") -> " + res.path + C.n);
    }
  } catch (err) {
    say(C.y + "  WARN: Could not write PC autostart entry (" + err.message + "). You can start manually with: redrelay start" + C.n);
  }
}

// ==============================================================================
// SHARED CENTRAL HUB PAIRING & SUPERVISED DAEMON LAUNCH
// ==============================================================================
async function initPairingWithRetry(hub, bodyObj) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const resp = await fetch(hub + "/api/pair/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(20000)
      });
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok) return data;
      lastErr = new Error(data.error || ("HTTP " + resp.status));
    } catch (err) {
      lastErr = err;
    }
    if (attempt < 4) {
      say(C.y + "  Central Hub waking up (attempt " + attempt + "/4)... retrying in 4s" + C.n);
      await sleep(4000);
    }
  }
  throw lastErr || new Error("Hub unreachable");
}

async function runBrowserPairing(cfg) {
  const hub = (cfg.hubUrl || DEFAULT_HUB_URL).replace(/\/+$/, "");
  const profile = await initDeviceProfileAsync(false);
  const hwSnap = await collectTelemetry({ cfg, force: false }).catch(() => null);

  say(C.c + "  -> Connecting to RedRelay Central Hub: " + hub + C.n);

  let initRes;
  try {
    initRes = await initPairingWithRetry(hub, {
      deviceId: cfg.deviceId,
      deviceFingerprint: getDeviceFingerprint(),
      deviceName: cfg.deviceName || profile.deviceName,
      profile,
      initialTelemetry: hwSnap
    });
  } catch (err) {
    say(C.y + "  Central Hub unreachable right now (" + err.message + ")." + C.n);
    say(C.y + "  Retry linking anytime with: redrelay link" + C.n);
    return { status: "hub_offline" };
  }

  const verifyUrl = initRes.verifyUrl || (hub + "/pair?code=" + encodeURIComponent(initRes.pairCode));
  say("\n" + C.m + "========================================================" + C.n);
  say(C.b + "  Central Hub  : " + C.g + hub + C.n);
  say(C.b + "  Device Name  : " + C.g + (cfg.deviceName || profile.deviceName) + C.n);
  say(C.b + "  Platform     : " + C.c + (profile.platformType === "pc" ? ("PC (" + profile.osLabel + ")") : ("Android " + (profile.androidVersion || ""))) + C.n);
  say(C.b + "  Pairing Code : " + C.y + initRes.pairCode + C.n);
  say(C.b + "  Approve URL  : " + C.c + verifyUrl + C.n);
  say(C.m + "========================================================" + C.n);
  say("  Opening browser — Login/Register & click 'Add & Connect'...\n");
  openUrlInBrowser(verifyUrl);

  const deadline = Date.now() + 5 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    try {
      const pollUrl = hub + "/api/pair/poll/" + encodeURIComponent(initRes.pairingId);
      const r = await fetch(pollUrl, { headers: { "x-poll-secret": initRes.pollSecret }, signal: AbortSignal.timeout(10000) });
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
        say(C.g + "  APPROVED! Credentials saved & linked to @" + cfg.ownerUsername + " (Node: " + cfg.nodeId + ")" + C.n);
        return { status: "approved" };
      }
      if (d.status === "deferred") {
        say(C.y + "  Deferred ('Later'). Run 'redrelay link' whenever ready." + C.n);
        return { status: "deferred" };
      }
      if (d.status === "rejected" || d.status === "expired") {
        say(C.r + "  Pairing " + d.status + ". Run 'redrelay link' to retry." + C.n);
        return { status: d.status };
      }
    } catch {}
  }
  say(C.y + "  Pairing timed out. Run 'redrelay link' to retry." + C.n);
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
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env }
  });
  try { fs.closeSync(logFd); } catch {}
  child.unref();
  return child.pid;
}

async function runFullSetup(opts) {
  const options = opts || {};
  openTtyIfNeeded(Boolean(options.fromPostinstall));
  try {
    ensureDirs();
    const plat = detectPlatform();
    const cfg = loadConfig();
    if (options.hubUrl) {
      cfg.hubUrl = String(options.hubUrl).replace(/\/+$/, "");
      cfg.wsUrl = null;
      saveConfig(cfg);
    }

    if (plat.isTermux) {
      say("\n" + C.g + C.b + "=== REDRELAY ANDROID TERMUX AUTO SETUP ===" + C.n);
      say(C.c + "  Mode: PHONE (Android Termux) | Central Hub: " + cfg.hubUrl + C.n + "\n");

      logStep(1, 6, "Verifying Official F-Droid Termux build...");
      const verifyRes = await verifyFdroidTermux(options);
      if (!verifyRes.ok) return { status: "wrong_termux_build", info: verifyRes.info };

      logStep(2, 6, "Checking & installing required Termux CLI packages...");
      await installTermuxDeps();

      logStep(3, 6, "Verifying Termux:API & Termux:Boot apps + Android permissions...");
      await ensureCompanionAppsAndPermissions();

      logStep(4, 6, "Configuring Termux:Boot auto-start script...");
      setupTermuxBoot();

      logStep(5, 6, "Auto-authenticating with RedRelay Central Hub...");
      let pairResult = { status: "already_linked" };
      if (!cfg.linked || options.forceRelink) pairResult = await runBrowserPairing(cfg);
      else say(C.g + "  OK: Already linked as " + cfg.nodeId + " (@" + cfg.ownerUsername + ")." + C.n);

      logStep(6, 6, "Starting detached background supervisor & connecting WSS...");
      if (cfg.linked) {
        const pid = launchDetachedDaemon();
        let alive = false;
        for (let i = 0; i < 6; i++) {
          await sleep(1000);
          if (isDaemonRunning()) { alive = true; if (i >= 2) break; }
        }
        if (alive) {
          say(C.g + "\n  RedRelay Phone Node is LIVE & RUNNING (PID: " + (isDaemonRunning() || pid) + ")!" + C.n);
        } else {
          say(C.y + "\n  Supervisor launched (PID: " + pid + ") — check 'redrelay status' or 'redrelay logs' if still starting." + C.n);
        }
        say(C.c + "  Dashboard : " + cfg.hubUrl + C.n);
        say(C.c + "  Commands  : redrelay status | stats | backup | doctor --net | stop\n" + C.n);
      } else if (pairResult.status !== "deferred" && pairResult.status !== "rejected") {
        say(C.y + "\n  Setup ready! Finish linking anytime with: redrelay link\n" + C.n);
      }
      return { status: "ok", mode: "termux", pairResult };
    }

    // ==================== PC MODE (WINDOWS / LINUX / MACOS) ====================
    say("\n" + C.g + C.b + "=== REDRELAY DESKTOP / SERVER PC AUTO SETUP ===" + C.n);
    say(C.c + "  Mode: PC (" + plat.osLabel + ") | Central Hub: " + cfg.hubUrl + C.n + "\n");

    logStep(1, 4, "Detecting / configuring local Redis engine for " + plat.osLabel + "...");
    const redisReady = await ensurePcRedisEngine(plat, cfg);

    logStep(2, 4, "Configuring OS background auto-start...");
    configurePcBoot(plat);

    logStep(3, 4, "Auto-authenticating PC with RedRelay Central Hub...");
    let pairResult = { status: "already_linked" };
    if (!cfg.linked || options.forceRelink) pairResult = await runBrowserPairing(cfg);
    else say(C.g + "  OK: Already linked as " + cfg.nodeId + " (@" + cfg.ownerUsername + ")." + C.n);

    logStep(4, 4, "Starting local Redis & detached background PC supervisor (connecting WSS)...");
    if (cfg.linked && redisReady.ok) {
      const pid = launchDetachedDaemon();
      let alive = false;
      for (let i = 0; i < 10; i++) {
        await sleep(1000);
        if (isDaemonRunning()) { alive = true; if (i >= 2) break; }
      }
      if (alive) {
        say(C.g + "\n  RedRelay PC Node is LIVE & RUNNING (PID: " + (isDaemonRunning() || pid) + ")!" + C.n);
      } else {
        say(C.y + "\n  Supervisor launched (PID: " + pid + ") — check 'redrelay status' or 'redrelay logs' if still starting." + C.n);
      }
      say(C.c + "  Dashboard : " + cfg.hubUrl + C.n);
      say(C.c + "  Commands  : redrelay status | stats | logs | doctor --net | stop\n" + C.n);
    } else if (cfg.linked && !redisReady.ok) {
      say(C.y + "\n  PC is linked to @" + cfg.ownerUsername + "! Resolve the Redis option above, then run: redrelay start\n" + C.n);
    } else if (pairResult.status !== "deferred" && pairResult.status !== "rejected") {
      say(C.y + "\n  PC setup ready! Finish linking anytime with: redrelay link\n" + C.n);
    }
    return { status: "ok", mode: "pc", redisReady: redisReady.ok, pairResult };
  } finally {
    closeTty();
  }
}

module.exports = {
  runFullSetup,
  runBrowserPairing,
  launchDetachedDaemon,
  setupTermuxBoot,
  verifyFdroidTermux,
  installTermuxDeps,
  openUrlInBrowser,
  checkBinaryRunnable,
  ensureCompanionAppsAndPermissions,
  ensurePcRedisEngine
};


