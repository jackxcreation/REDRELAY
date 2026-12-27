"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  detectPlatform,
  detectRedisBackend,
  findNativeRedisBinary,
  getWindowsPortableRedisBinary,
  installPortableWindowsRedis,
  setupPcAutostart
} = require("../src/platform");
const { ensurePcRedisEngine } = require("../src/setup");
const { RedisManager } = require("../src/redis-manager");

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

test("Windows zero-admin portable Redis: detects ~/.redrelay/bin/redis/redis-server.exe, downloads/extracts/cleans zip, and prefers portable over WSL/Docker", async () => {
  const fakeHome = path.join(os.tmpdir(), "rr-fake-home");
  const portableBin = getWindowsPortableRedisBinary({ homedir: fakeHome });
  assert.equal(portableBin, path.join(fakeHome, ".redrelay", "bin", "redis", "redis-server.exe"));

  const detectedPortable = findNativeRedisBinary({
    platform: "win32",
    homedir: fakeHome,
    hasCommand: () => false,
    existsSync: (p) => p === portableBin
  });
  assert.equal(detectedPortable, portableBin);

  // Mock portable download + Expand-Archive + zip cleanup
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-portable-"));
  const targetDir = path.join(tmpDir, "redis");
  const extractedBin = path.join(targetDir, "redis-server.exe");
  let extractedFromZip = null;
  let spawnedCmd = null;
  let spawnedArgs = null;

  const dlRes = await installPortableWindowsRedis({
    targetDir,
    url: "https://example.invalid/Redis-x64-5.0.14.1.zip",
    fetchFn: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.alloc(120 * 1024, 0x50).buffer
    }),
    spawnSync: (cmd, args) => {
      spawnedCmd = cmd;
      spawnedArgs = args;
      const m = String(args[args.length - 1]).match(/-LiteralPath '([^']+)'/);
      if (m) extractedFromZip = m[1];
      fs.writeFileSync(extractedBin, "MZ");
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(dlRes.ok, true);
  assert.equal(dlRes.downloaded, true);
  assert.equal(dlRes.binary, extractedBin);
  assert.equal(spawnedCmd, "powershell");
  assert.ok(spawnedArgs.some((a) => String(a).includes("Expand-Archive")));
  assert.ok(extractedFromZip && !fs.existsSync(extractedFromZip), "Temp zip must be removed after extraction");

  // ensurePcRedisEngine prefers portable over Docker/WSL, and falls back only when download fails
  const winPlat = { mode: "pc", isPc: true, isTermux: false, osFamily: "windows", osLabel: "Windows PC" };
  const cfg = { redisBackend: "auto", redisUseUnixSocket: true };
  let fallbackChecked = false;
  const okRes = await ensurePcRedisEngine(winPlat, cfg, {
    findNativeRedisBinary: () => null,
    installPortableWindowsRedis: async () => ({ ok: true, binary: extractedBin }),
    detectRedisBackend: () => { fallbackChecked = true; return { type: "docker", binary: "docker" }; },
    saveConfig: () => {}
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.backend.type, "native");
  assert.equal(okRes.backend.binary, extractedBin);
  assert.equal(cfg.redisBackend, "native");
  assert.equal(cfg.redisUseUnixSocket, false);
  assert.equal(fallbackChecked, false);

  const fbRes = await ensurePcRedisEngine(winPlat, cfg, {
    findNativeRedisBinary: () => null,
    installPortableWindowsRedis: async () => ({ ok: false, error: "offline" }),
    detectRedisBackend: () => { fallbackChecked = true; return { type: "wsl", binary: "wsl" }; },
    saveConfig: () => {}
  });
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.backend.type, "wsl");
  assert.equal(cfg.redisBackend, "wsl");
  assert.equal(fallbackChecked, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Redis 5.x compatibility: buildRedisConfigText omits Redis 6+ ACL & lazyfree-lazy-user-del directives when major version < 6", () => {
  const cfg = {
    redisPassword: "pw_test",
    redisPort: 6379,
    redisMaxMemory: "256mb",
    redisEvictionPolicy: "noeviction",
    aofEnabled: true,
    agentAclPassword: "acl_admin_pw",
    runtimeAclPassword: "acl_rt_pw"
  };
  const rm5 = new RedisManager(cfg);
  rm5._detectedRedisMajor = 5;
  const conf5 = rm5.buildRedisConfigText();
  assert.equal(conf5.includes("user rr_admin"), false);
  assert.equal(conf5.includes("user rr_runtime"), false);
  assert.equal(conf5.includes("user default"), false);
  assert.equal(conf5.includes("lazyfree-lazy-user-del"), false);
  assert.equal(conf5.includes('requirepass "pw_test"'), true);

  const rm7 = new RedisManager(cfg);
  rm7._detectedRedisMajor = 7;
  const conf7 = rm7.buildRedisConfigText();
  assert.equal(conf7.includes("user rr_admin"), true);
  assert.equal(conf7.includes("user rr_runtime"), true);
  assert.equal(conf7.includes("lazyfree-lazy-user-del yes"), true);
});
