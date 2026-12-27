"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

function detectPlatform(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const plat = o.platform || process.platform;
  const exists = o.existsSync || fs.existsSync;

  const isTermux = Boolean(
    env.TERMUX_VERSION ||
    (env.PREFIX && String(env.PREFIX).includes("com.termux")) ||
    (plat === "android" && exists("/data/data/com.termux/files/usr"))
  );

  if (isTermux) {
    return {
      mode: "termux",
      isTermux: true,
      isPc: false,
      osFamily: "android",
      osLabel: "Android Termux",
      supportsUnixSocket: true
    };
  }

  if (plat === "win32") {
    return {
      mode: "pc",
      isTermux: false,
      isPc: true,
      osFamily: "windows",
      osLabel: "Windows PC (" + os.release() + ")",
      supportsUnixSocket: false
    };
  }

  if (plat === "darwin") {
    return {
      mode: "pc",
      isTermux: false,
      isPc: true,
      osFamily: "macos",
      osLabel: "macOS (" + os.release() + ")",
      supportsUnixSocket: true
    };
  }

  return {
    mode: "pc",
    isTermux: false,
    isPc: true,
    osFamily: "linux",
    osLabel: "Linux PC (" + os.release() + ")",
    supportsUnixSocket: true
  };
}

function hasCommand(binName, opts) {
  const o = opts || {};
  const plat = o.platform || process.platform;
  const sp = o.spawnSync || spawnSync;
  try {
    if (plat === "win32") {
      const r = sp("where", [binName], { stdio: "ignore", timeout: 2500 });
      return r.status === 0;
    }
    const r = sp("sh", ["-c", "command -v " + binName], { stdio: "ignore", timeout: 2500 });
    return r.status === 0;
  } catch {
    return false;
  }
}

const WINDOWS_PORTABLE_REDIS_URL = "https://github.com/tporadowski/redis/releases/download/v5.0.14.1/Redis-x64-5.0.14.1.zip";

function getWindowsPortableRedisDir(opts) {
  const o = opts || {};
  const home = o.homedir || os.homedir();
  return o.targetDir || path.join(home, ".redrelay", "bin", "redis");
}

function getWindowsPortableRedisBinary(opts) {
  return path.join(getWindowsPortableRedisDir(opts), "redis-server.exe");
}

function findNativeRedisBinary(opts) {
  const o = opts || {};
  const plat = o.platform || process.platform;
  const exists = o.existsSync || fs.existsSync;
  const hasCmd = o.hasCommand || ((b) => hasCommand(b, o));

  const candidates = plat === "win32"
    ? ["redis-server.exe", "memurai.exe", "redis-server"]
    : ["redis-server", "valkey-server"];

  for (const bin of candidates) {
    if (hasCmd(bin)) return bin;
  }

  if (plat === "win32") {
    const commonPaths = [
      getWindowsPortableRedisBinary(o),
      path.join(o.homedir || os.homedir(), ".redrelay", "bin", "redis-server.exe"),
      "C:\\Program Files\\Redis\\redis-server.exe",
      "C:\\Program Files\\Memurai\\memurai.exe",
      "C:\\ProgramData\\chocolatey\\bin\\redis-server.exe"
    ];
    for (const p of commonPaths) {
      if (exists(p)) return p;
    }
  }
  return null;
}

async function installPortableWindowsRedis(opts) {
  const o = opts || {};
  const targetDir = getWindowsPortableRedisDir(o);
  const targetBin = path.join(targetDir, "redis-server.exe");
  const exists = o.existsSync || fs.existsSync;
  const sp = o.spawnSync || spawnSync;
  const fetchFn = o.fetchFn || globalThis.fetch;
  const url = o.url || WINDOWS_PORTABLE_REDIS_URL;
  const timeoutMs = Number(o.timeoutMs || 90000);
  const log = typeof o.onLog === "function" ? o.onLog : () => {};

  if (exists(targetBin)) {
    return { ok: true, binary: targetBin, dir: targetDir, downloaded: false };
  }
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "Node.js built-in fetch is unavailable (Node >= 20 required)" };
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const zipPath = path.join(os.tmpdir(), "redrelay-redis-win-" + process.pid + "-" + Date.now() + ".zip");

  try {
    log("Downloading portable Windows Redis from " + url + " ...");
    const resp = await fetchFn(url, {
      redirect: "follow",
      signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined
    });
    if (!resp || !resp.ok) {
      throw new Error("HTTP " + (resp ? resp.status : "error") + " downloading portable Windows Redis");
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100 * 1024) {
      throw new Error("Downloaded archive is unexpectedly small (" + buf.length + " bytes)");
    }
    fs.writeFileSync(zipPath, buf);

    log("Extracting portable Windows Redis to " + targetDir + " ...");
    const escPs = (p) => String(p).replace(/'/g, "''");
    const psCmd = "Expand-Archive -LiteralPath '" + escPs(zipPath) + "' -DestinationPath '" + escPs(targetDir) + "' -Force";
    const ex = sp("powershell", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCmd], {
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    if (!ex || ex.error || ex.status !== 0) {
      const detail = String((ex && ex.stderr) || (ex && ex.stdout) || (ex && ex.error && ex.error.message) || ("exit " + (ex ? ex.status : "?"))).trim();
      throw new Error("Expand-Archive failed: " + detail);
    }

    // Handle archives that wrap contents inside a single top-level directory
    if (!exists(targetBin) && fs.existsSync(targetDir)) {
      const entries = fs.readdirSync(targetDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const subDir = path.join(targetDir, entry.name);
        const nestedBin = path.join(subDir, "redis-server.exe");
        if (exists(nestedBin)) {
          for (const item of fs.readdirSync(subDir)) {
            const dest = path.join(targetDir, item);
            if (!fs.existsSync(dest)) fs.renameSync(path.join(subDir, item), dest);
          }
          break;
        }
      }
    }

    if (!exists(targetBin)) {
      throw new Error("redis-server.exe not found after extracting archive to " + targetDir);
    }

    return { ok: true, binary: targetBin, dir: targetDir, downloaded: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
  }
}

function isDockerDaemonRunning(opts) {
  const o = opts || {};
  const sp = o.spawnSync || spawnSync;
  const hasCmd = o.hasCommand || ((b) => hasCommand(b, o));
  if (!hasCmd("docker")) return false;
  try {
    const r = sp("docker", ["info"], { stdio: "ignore", timeout: 3500 });
    return r.status === 0;
  } catch {
    return false;
  }
}

function hasWslRedis(opts) {
  const o = opts || {};
  const plat = o.platform || process.platform;
  if (plat !== "win32") return false;
  const sp = o.spawnSync || spawnSync;
  const hasCmd = o.hasCommand || ((b) => hasCommand(b, o));
  if (!hasCmd("wsl")) return false;
  try {
    const r = sp("wsl", ["-e", "sh", "-c", "command -v redis-server"], { stdio: "ignore", timeout: 3500 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Automatically selects the best local Redis backend for the current OS (Termux, Windows, macOS, Linux).
 */
function detectRedisBackend(opts) {
  const o = opts || {};
  const info = o.platformInfo || detectPlatform(o);

  const nativeBin = findNativeRedisBinary(o);
  if (nativeBin) {
    return { type: "native", binary: nativeBin, osFamily: info.osFamily };
  }

  if (info.isPc) {
    if (info.osFamily === "windows" && hasWslRedis(o)) {
      return { type: "wsl", binary: "wsl", osFamily: "windows" };
    }
    if (isDockerDaemonRunning(o)) {
      return { type: "docker", binary: "docker", osFamily: info.osFamily };
    }
  }

  return { type: "missing", binary: null, osFamily: info.osFamily };
}

function getPcStartupPath(platformInfo) {
  const info = platformInfo || detectPlatform();
  const home = os.homedir();
  if (info.osFamily === "windows") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "RedRelay.vbs");
  }
  if (info.osFamily === "macos") {
    return path.join(home, "Library", "LaunchAgents", "com.redrelay.agent.plist");
  }
  if (info.osFamily === "linux") {
    return path.join(home, ".config", "systemd", "user", "redrelay.service");
  }
  return null;
}

function setupPcAutostart(binJsPath, logFilePath, opts) {
  const o = opts || {};
  const info = o.platformInfo || detectPlatform(o);
  const target = o.targetPath || getPcStartupPath(info);
  if (!target) return { configured: false, path: null };

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const nodeExec = process.execPath;

  if (info.osFamily === "windows") {
    // Silent background VBS launcher (zero black cmd popup on Windows login!)
    const cmdLine = '"' + nodeExec.replace(/"/g, '""') + '" "' + binJsPath.replace(/"/g, '""') + '" start';
    const vbs = [
      "' Auto-generated by RedRelay v2.6.0 — starts background daemon silently on Windows login",
      'Set WshShell = CreateObject("WScript.Shell")',
      'WshShell.Run "' + cmdLine.replace(/"/g, '""') + '", 0, False'
    ].join("\r\n") + "\r\n";
    fs.writeFileSync(target, vbs, "utf8");
    return { configured: true, type: "windows_startup_vbs", path: target };
  }

  if (info.osFamily === "macos") {
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      '  <key>Label</key><string>com.redrelay.agent</string>',
      '  <key>ProgramArguments</key><array>',
      '    <string>' + nodeExec + '</string>',
      '    <string>' + binJsPath + '</string>',
      '    <string>_supervisor</string>',
      '  </array>',
      '  <key>RunAtLoad</key><true/>',
      '  <key>KeepAlive</key><true/>',
      '  <key>StandardOutPath</key><string>' + logFilePath + '</string>',
      '  <key>StandardErrorPath</key><string>' + logFilePath + '</string>',
      '</dict></plist>'
    ].join("\n") + "\n";
    fs.writeFileSync(target, plist, "utf8");
    return { configured: true, type: "macos_launchagent", path: target };
  }

  // Linux user systemd unit
  const unit = [
    "[Unit]",
    "Description=RedRelay Edge Redis Agent",
    "After=network-online.target",
    "",
    "[Service]",
    'ExecStart="' + nodeExec + '" "' + binJsPath + '" _supervisor',
    "Restart=always",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target"
  ].join("\n") + "\n";
  fs.writeFileSync(target, unit, "utf8");
  try {
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore", timeout: 3000 });
    spawnSync("systemctl", ["--user", "enable", "redrelay.service"], { stdio: "ignore", timeout: 3000 });
  } catch {}
  return { configured: true, type: "linux_systemd_user", path: target };
}

function removePcAutostart(opts) {
  const target = getPcStartupPath((opts && opts.platformInfo) || detectPlatform(opts));
  if (!target) return false;
  try {
    if (fs.existsSync(target)) { fs.unlinkSync(target); return true; }
  } catch {}
  return false;
}

module.exports = {
  detectPlatform,
  hasCommand,
  WINDOWS_PORTABLE_REDIS_URL,
  getWindowsPortableRedisDir,
  getWindowsPortableRedisBinary,
  findNativeRedisBinary,
  installPortableWindowsRedis,
  isDockerDaemonRunning,
  hasWslRedis,
  detectRedisBackend,
  getPcStartupPath,
  setupPcAutostart,
  removePcAutostart
};


