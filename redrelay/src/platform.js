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
      path.join(os.homedir(), ".redrelay", "bin", "redis-server.exe"),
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
  findNativeRedisBinary,
  isDockerDaemonRunning,
  hasWslRedis,
  detectRedisBackend,
  getPcStartupPath,
  setupPcAutostart,
  removePcAutostart
};


