"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  detectPlatform,
  detectRedisBackend,
  setupPcAutostart
} = require("../src/platform");

test("v2.6: detectPlatform cleanly differentiates Termux Phone vs Windows/macOS/Linux PC", () => {
  const termux = detectPlatform({ env: { TERMUX_VERSION: "0.118.1" }, platform: "android", existsSync: () => true });
  assert.equal(termux.mode, "termux");
  assert.equal(termux.isTermux, true);
  assert.equal(termux.isPc, false);
  assert.equal(termux.supportsUnixSocket, true);

  const win = detectPlatform({ env: {}, platform: "win32", existsSync: () => false });
  assert.equal(win.mode, "pc");
  assert.equal(win.isPc, true);
  assert.equal(win.osFamily, "windows");
  assert.equal(win.supportsUnixSocket, false);

  const mac = detectPlatform({ env: {}, platform: "darwin", existsSync: () => false });
  assert.equal(mac.mode, "pc");
  assert.equal(mac.osFamily, "macos");

  const lin = detectPlatform({ env: {}, platform: "linux", existsSync: () => false });
  assert.equal(lin.mode, "pc");
  assert.equal(lin.osFamily, "linux");
});

test("v2.6: detectRedisBackend picks native -> WSL -> Docker fallback automatically on PC", () => {
  const winPlat = { mode: "pc", isPc: true, isTermux: false, osFamily: "windows" };

  // 1. Native Windows redis-server.exe
  const rNative = detectRedisBackend({
    platformInfo: winPlat, platform: "win32",
    hasCommand: (b) => b === "redis-server.exe",
    existsSync: () => false, spawnSync: () => ({ status: 1 })
  });
  assert.equal(rNative.type, "native");
  assert.equal(rNative.binary, "redis-server.exe");

  // 2. WSL fallback when native missing
  const rWsl = detectRedisBackend({
    platformInfo: winPlat, platform: "win32",
    hasCommand: (b) => b === "wsl",
    existsSync: () => false,
    spawnSync: (cmd) => ({ status: cmd === "wsl" ? 0 : 1 })
  });
  assert.equal(rWsl.type, "wsl");

  // 3. Docker Desktop fallback when native & WSL missing
  const rDocker = detectRedisBackend({
    platformInfo: winPlat, platform: "win32",
    hasCommand: (b) => b === "docker",
    existsSync: () => false,
    spawnSync: (cmd) => ({ status: cmd === "docker" ? 0 : 1 })
  });
  assert.equal(rDocker.type, "docker");

  // 4. Clean missing result when none installed
  const rNone = detectRedisBackend({
    platformInfo: winPlat, platform: "win32",
    hasCommand: () => false, existsSync: () => false, spawnSync: () => ({ status: 1 })
  });
  assert.equal(rNone.type, "missing");
});

test("v2.6: setupPcAutostart generates valid Windows silent VBS, macOS plist & Linux systemd unit", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-pc-boot-"));

  // Windows VBS
  const vbsPath = path.join(tmpDir, "RedRelay.vbs");
  const w = setupPcAutostart("C:\\redrelay\\bin\\redrelay.js", "C:\\redrelay\\agent.log", {
    platformInfo: { osFamily: "windows" }, targetPath: vbsPath
  });
  assert.equal(w.configured, true);
  assert.equal(w.type, "windows_startup_vbs");
  assert.match(fs.readFileSync(vbsPath, "utf8"), /WScript\.Shell/);

  // macOS LaunchAgent plist
  const plistPath = path.join(tmpDir, "com.redrelay.agent.plist");
  const m = setupPcAutostart("/usr/local/bin/redrelay.js", "/tmp/agent.log", {
    platformInfo: { osFamily: "macos" }, targetPath: plistPath
  });
  assert.equal(m.configured, true);
  assert.equal(m.type, "macos_launchagent");
  assert.match(fs.readFileSync(plistPath, "utf8"), /com\.redrelay\.agent/);

  // Linux systemd service
  const svcPath = path.join(tmpDir, "redrelay.service");
  const l = setupPcAutostart("/usr/local/bin/redrelay.js", "/tmp/agent.log", {
    platformInfo: { osFamily: "linux" }, targetPath: svcPath
  });
  assert.equal(l.configured, true);
  assert.equal(l.type, "linux_systemd_user");
  assert.match(fs.readFileSync(svcPath, "utf8"), /_supervisor/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
