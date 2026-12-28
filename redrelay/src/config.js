"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { exec, execSync } = require("child_process");
const { detectPlatform } = require("./platform");

const HOME = os.homedir();
const APP_DIR = path.join(HOME, ".redrelay");
const DATA_DIR = path.join(APP_DIR, "redis-data");
const BACKUP_DIR = path.join(APP_DIR, "backups");
const LOG_DIR = path.join(APP_DIR, "logs");
const CONFIG_FILE = path.join(APP_DIR, "config.json");
const USAGE_FILE = path.join(APP_DIR, "data-usage.json");
const RUNTIME_FILE = path.join(APP_DIR, "runtime.json");
const BACKUP_HISTORY_FILE = path.join(APP_DIR, "backup-history.json");
const PID_FILE = path.join(APP_DIR, "daemon.pid");
const LOCK_FILE = path.join(APP_DIR, "daemon.lock");
const REDIS_PID_FILE = path.join(APP_DIR, "redis.pid");
const REDIS_CONF_FILE = path.join(APP_DIR, "redis.conf");
const REDIS_SOCK_FILE = path.join(APP_DIR, "redis.sock");
const AUDIT_LOG_FILE = path.join(LOG_DIR, "audit.log");
const AGENT_LOG_FILE = path.join(LOG_DIR, "agent.log");
const REDIS_LOG_FILE = path.join(LOG_DIR, "redis.log");
const BOOT_DIR = path.join(HOME, ".termux", "boot");
const BOOT_SCRIPT = path.join(BOOT_DIR, "01-redrelay.sh");

const DEFAULT_HUB_URL = process.env.REDRELAY_HUB_URL || "https://redrelay.onrender.com";
const AGENT_VERSION = require("../package.json").version;

const VALID_EVICTION_POLICIES = new Set([
  "noeviction", "allkeys-lru", "volatile-lru", "allkeys-lfu", "volatile-lfu", "volatile-ttl", "allkeys-random"
]);
const VALID_POWER_MODES = new Set(["auto", "performance", "charging_eco", "thermal_throttle"]);

function ensureDirs() {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
}

function isTermuxEnv() {
  return Boolean(
    process.env.TERMUX_VERSION ||
    (process.env.PREFIX && process.env.PREFIX.includes("com.termux")) ||
    fs.existsSync("/data/data/com.termux/files/usr")
  );
}

function safeExec(cmd, timeoutMs) {
  try {
    return execSync(cmd, { encoding: "utf8", timeout: timeoutMs || 2500, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return ""; }
}

function safeExecAsync(cmd, timeoutMs) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs || 2500, maxBuffer: 256 * 1024 }, (err, stdout) => {
      if (err) return resolve("");
      resolve(String(stdout || "").trim());
    });
  });
}

function getProp(name) { return safeExec("getprop " + name, 1500); }
async function getPropAsync(name) { return safeExecAsync("getprop " + name, 1500); }

let cachedProfile = null;
function buildProfileFromValues(vals) {
  const platInfo = detectPlatform();
  const cpus = os.cpus() || [];
  const cpuModel = (cpus[0] && cpus[0].model) ? String(cpus[0].model).trim() : os.arch();
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const cpuCores = cpus.length || 1;

  if (platInfo.isPc) {
    const host = os.hostname() || "Desktop-PC";
    const osName = platInfo.osFamily === "windows" ? "Windows" : platInfo.osFamily === "macos" ? "macOS" : "Linux";
    return {
      platformType: "pc",
      osFamily: platInfo.osFamily,
      osLabel: osName + " " + os.release(),
      deviceName: (host + " (" + osName + " PC)").slice(0, 48),
      brand: osName + " PC",
      model: host,
      androidVersion: null,
      sdkInt: null,
      soc: cpuModel.slice(0, 64),
      arch: process.arch,
      cpuCores,
      totalRamMb,
      nodeVersion: process.version,
      agentVersion: AGENT_VERSION,
      termuxVersion: null
    };
  }

  const brand = vals.brand || "Android";
  const model = vals.model || os.hostname();
  const marketName = vals.marketName || "";
  const androidVersion = vals.androidVersion || os.release();
  const sdkInt = vals.sdkInt || "";
  const soc = vals.soc || os.arch();
  const cleanBrand = brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : "Android";
  const displayName = marketName || (model.toLowerCase().includes(brand.toLowerCase()) ? model : cleanBrand + " " + model);

  return {
    platformType: "termux",
    osFamily: "android",
    osLabel: "Android " + (androidVersion || "?"),
    deviceName: displayName.trim().slice(0, 48),
    brand: cleanBrand,
    model: model || "Unknown",
    androidVersion: androidVersion || "Unknown",
    sdkInt: sdkInt ? Number(sdkInt) : null,
    soc: soc || os.arch(),
    arch: process.arch,
    cpuCores,
    totalRamMb,
    nodeVersion: process.version,
    agentVersion: AGENT_VERSION,
    termuxVersion: process.env.TERMUX_VERSION || null
  };
}

async function initDeviceProfileAsync(forceRefresh) {
  if (cachedProfile && !forceRefresh) return cachedProfile;
  if (!isTermuxEnv()) { cachedProfile = buildProfileFromValues({}); return cachedProfile; }
  const [brand, mfg, model, marketName, oplusName, androidVersion, sdkInt, socModel, boardPlat, hw] = await Promise.all([
    getPropAsync("ro.product.brand"), getPropAsync("ro.product.manufacturer"), getPropAsync("ro.product.model"),
    getPropAsync("ro.product.marketname"), getPropAsync("ro.vendor.oplus.market.name"),
    getPropAsync("ro.build.version.release"), getPropAsync("ro.build.version.sdk"),
    getPropAsync("ro.soc.model"), getPropAsync("ro.board.platform"), getPropAsync("ro.hardware")
  ]);
  cachedProfile = buildProfileFromValues({
    brand: brand || mfg, model, marketName: marketName || oplusName,
    androidVersion, sdkInt, soc: socModel || boardPlat || hw
  });
  return cachedProfile;
}

function getDeviceProfile(forceRefresh) {
  if (cachedProfile && !forceRefresh) return cachedProfile;
  if (!isTermuxEnv()) { cachedProfile = buildProfileFromValues({}); return cachedProfile; }
  cachedProfile = buildProfileFromValues({
    brand: getProp("ro.product.brand") || getProp("ro.product.manufacturer"),
    model: getProp("ro.product.model"),
    marketName: getProp("ro.product.marketname") || getProp("ro.vendor.oplus.market.name"),
    androidVersion: getProp("ro.build.version.release"),
    sdkInt: getProp("ro.build.version.sdk"),
    soc: getProp("ro.soc.model") || getProp("ro.board.platform") || getProp("ro.hardware")
  });
  return cachedProfile;
}

function validateHubUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Invalid hubUrl format. Must be a valid HTTPS URL.");
  }
  let u;
  try { u = new URL(rawUrl.trim()); }
  catch { throw new Error("Invalid hubUrl format. Must be a valid HTTPS URL."); }
  if (!u.hostname) throw new Error("Invalid hubUrl format. Must be a valid HTTPS URL.");
  if (u.username || u.password) {
    throw new Error("hubUrl must not contain embedded credentials.");
  }
  // Node keeps IPv6 brackets in hostname ("[::1]"); strip them before comparing.
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const allowInsecure = process.env.REDRELAY_ALLOW_INSECURE_HTTP === "1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (isLocal || allowInsecure))) {
    throw new Error("Insecure hubUrl blocked! Production hubUrl must use https:// (only localhost allows http://).");
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

function parseBoolStrict(rawValue, fieldName) {
  if (typeof rawValue === "boolean") return rawValue;
  if (typeof rawValue !== "string" && typeof rawValue !== "number") {
    throw new Error(fieldName + " must be true or false.");
  }
  const s = String(rawValue).trim().toLowerCase();
  if (s === "true" || s === "1") return true;
  if (s === "false" || s === "0") return false;
  throw new Error(fieldName + " must be true or false.");
}

// Strict integer for config values: rejects booleans (Number(true) === 1),
 // empty strings (Number("") === 0), null/arrays/objects, NaN and fractions.
function parseStrictInt(rawValue, fieldName, min, max) {
  let n;
  if (typeof rawValue === "number") n = rawValue;
  else if (typeof rawValue === "string" && /^[+-]?\d+$/.test(rawValue.trim())) n = Number(rawValue.trim());
  else throw new Error(fieldName + " must be an integer between " + min + " and " + max + ".");
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(fieldName + " must be an integer between " + min + " and " + max + ".");
  }
  return n;
}

function validateConfigPatch(key, rawValue) {
  if (key === "hubUrl") return validateHubUrl(rawValue);
  if (key === "deviceName") {
    if (typeof rawValue !== "string") throw new Error("deviceName must be a string.");
    const clean = rawValue.trim().slice(0, 48);
    if (clean.length < 2) throw new Error("deviceName must be at least 2 characters.");
    return clean;
  }
  if (key === "redisMaxMemory") {
    if (typeof rawValue !== "string") throw new Error("redisMaxMemory must be a string.");
    const clean = rawValue.trim().toLowerCase();
    if (!/^\d+(mb|gb|m|g|kb|k)$/.test(clean)) throw new Error("redisMaxMemory must match format like 256mb, 384mb, 512mb, 1gb.");
    return clean;
  }
  if (key === "redisEvictionPolicy") {
    if (typeof rawValue !== "string") throw new Error("redisEvictionPolicy must be a string.");
    const clean = rawValue.trim();
    if (!VALID_EVICTION_POLICIES.has(clean)) throw new Error("Invalid eviction policy. Allowed: " + Array.from(VALID_EVICTION_POLICIES).join(", "));
    return clean;
  }
  if (key === "redisBackend") {
    if (typeof rawValue !== "string") throw new Error("redisBackend must be a string.");
    const clean = rawValue.trim().toLowerCase();
    if (!["auto", "native", "docker", "wsl", "external"].includes(clean)) {
      throw new Error("redisBackend must be auto, native, docker, wsl, or external.");
    }
    return clean;
  }
  if (key === "powerOverride") {
    if (typeof rawValue !== "string") throw new Error("powerOverride must be a string.");
    const clean = rawValue.trim();
    if (!VALID_POWER_MODES.has(clean)) throw new Error("Invalid powerOverride. Allowed: " + Array.from(VALID_POWER_MODES).join(", "));
    return clean;
  }
  if (key === "telemetryIntervalMs") return parseStrictInt(rawValue, "telemetryIntervalMs", 5000, 300000);
  if (key === "gpsIntervalMs") return parseStrictInt(rawValue, "gpsIntervalMs", 30000, 3600000);
  if (key === "maxPipelineSize") return parseStrictInt(rawValue, "maxPipelineSize", 10, 500);
  if (key === "backupIntervalMin") return parseStrictInt(rawValue, "backupIntervalMin", 5, 1440);
  if (key === "backupRetentionCount") return parseStrictInt(rawValue, "backupRetentionCount", 1, 50);
  if (key === "thermalHardCutoffC") return parseStrictInt(rawValue, "thermalHardCutoffC", 36, 85);
  if (key === "maxResponseBytes") return parseStrictInt(rawValue, "maxResponseBytes", 262144, 6 * 1024 * 1024);
  if (["gps", "deviceInfo", "battery", "network", "networkDetails", "aofEnabled", "backupEncrypt", "redisUseUnixSocket"].includes(key)) {
    return parseBoolStrict(rawValue, key);
  }
  throw new Error("Unknown or non-editable config key: " + key);
}

function readJsonSafe(filePath, fallback) {
  try { if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, data, mode) {
  ensureDirs();
  const tmp = filePath + ".tmp." + process.pid + "." + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf8", mode: mode || 0o600 });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      break;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY") && attempt < 4) {
        const end = Date.now() + 25;
        while (Date.now() < end) {}
        continue;
      }
      if (err.code === "EPERM" || err.code === "EBUSY") {
        fs.copyFileSync(tmp, filePath);
        try { fs.unlinkSync(tmp); } catch {}
        break;
      }
      throw err;
    }
  }
  try { fs.chmodSync(filePath, mode || 0o600); } catch {}
}

function migrateConfig(cfg) {
  let dirty = false;
  // Auto-migrate legacy hub URL to unified central hub
  if (!cfg.hubUrl || cfg.hubUrl === "https://redrelay-hub.onrender.com" || cfg.hubUrl === "https://redrelay-hub.onrender.com/" || cfg.hubUrl === "https://tumhara-hub.onrender.com" || cfg.hubUrl === "https://tumhara-hub.onrender.com/") {
    cfg.hubUrl = validateHubUrl(DEFAULT_HUB_URL);
    cfg.wsUrl = null;
    dirty = true;
  }
  if (!cfg.telemetry || typeof cfg.telemetry !== "object") {
    cfg.telemetry = { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false };
    dirty = true;
  }
  if (cfg.telemetry.deviceInfo === undefined) { cfg.telemetry.deviceInfo = true; dirty = true; }
  if (cfg.telemetry.battery === undefined) { cfg.telemetry.battery = true; dirty = true; }
  if (cfg.telemetry.network === undefined) { cfg.telemetry.network = true; dirty = true; }
  if (cfg.telemetry.networkDetails === undefined) { cfg.telemetry.networkDetails = false; dirty = true; }
  if (cfg.telemetry.gps === undefined) { cfg.telemetry.gps = false; dirty = true; }
  if (cfg.aofEnabled === undefined) { cfg.aofEnabled = true; dirty = true; }
  if (!cfg.maxPipelineSize) { cfg.maxPipelineSize = 100; dirty = true; }
  if (!cfg.telemetryIntervalMs || cfg.telemetryIntervalMs < 5000) { cfg.telemetryIntervalMs = 60000; dirty = true; }
  if (!cfg.thermalHardCutoffC) { cfg.thermalHardCutoffC = 46; dirty = true; }
  if (!cfg.backupIntervalMin) { cfg.backupIntervalMin = 60; dirty = true; }
  if (!cfg.backupRetentionCount) { cfg.backupRetentionCount = 10; dirty = true; }
  if (cfg.backupEncrypt === undefined) { cfg.backupEncrypt = true; dirty = true; }
  if (!Number.isInteger(cfg.fencingEpoch) || cfg.fencingEpoch < 1) { cfg.fencingEpoch = 1; dirty = true; }
  if (typeof cfg.writeFenced !== "boolean") { cfg.writeFenced = false; dirty = true; }
  if (!cfg.agentAclPassword) { cfg.agentAclPassword = crypto.randomBytes(24).toString("hex"); dirty = true; }
  if (!cfg.runtimeAclPassword) { cfg.runtimeAclPassword = crypto.randomBytes(24).toString("hex"); dirty = true; }
  if (!cfg.backupKey) {
    cfg.backupKey = crypto.randomBytes(32).toString("hex");
    cfg.backupKeyId = cfg.backupKeyId || "bk_v1";
    dirty = true;
  }
  if (!cfg.backupKeyRing || typeof cfg.backupKeyRing !== "object") {
    cfg.backupKeyId = cfg.backupKeyId || "bk_v1";
    cfg.backupKeyRing = { [cfg.backupKeyId]: cfg.backupKey };
    dirty = true;
  } else if (cfg.backupKeyId && !cfg.backupKeyRing[cfg.backupKeyId]) {
    cfg.backupKeyRing[cfg.backupKeyId] = cfg.backupKey;
    dirty = true;
  }
  if (cfg.redisUseUnixSocket === undefined) { cfg.redisUseUnixSocket = isTermuxEnv(); dirty = true; }
  if (!cfg.maxResponseBytes) { cfg.maxResponseBytes = 4 * 1024 * 1024; dirty = true; }
  if (!cfg.redisBackend) { cfg.redisBackend = "auto"; dirty = true; }
  if (cfg.wsUrl && cfg.hubUrl) {
    try {
      const h = new URL(cfg.hubUrl), w = new URL(cfg.wsUrl);
      if (h.host !== w.host) { cfg.wsUrl = null; dirty = true; }
    } catch { cfg.wsUrl = null; dirty = true; }
  }
  if (dirty) writeJsonAtomic(CONFIG_FILE, cfg, 0o600);
  return cfg;
}

function loadConfig() {
  ensureDirs();
  const existing = readJsonSafe(CONFIG_FILE, null);
  if (existing && existing.deviceId) return migrateConfig(existing);
  const profile = getDeviceProfile();
  const totalMb = profile.totalRamMb || 4096;
  const smartMaxMem = totalMb >= 8000 ? "512mb" : totalMb >= 5500 ? "384mb" : "256mb";
  const fresh = {
    hubUrl: validateHubUrl(DEFAULT_HUB_URL),
    deviceId: "dev_" + crypto.randomBytes(16).toString("hex"),
    deviceName: profile.deviceName,
    linked: false, nodeId: null, nodeSecret: null, ownerUsername: null, wsUrl: null,
    redisPort: 6379, redisPassword: crypto.randomBytes(24).toString("hex"),
    redisMaxMemory: smartMaxMem, redisEvictionPolicy: "noeviction", aofEnabled: true,
    maxPipelineSize: 100, powerOverride: "auto",
    thermalEcoOn: 39, thermalEcoOff: 36, thermalThrottleOn: 43, thermalThrottleOff: 39, thermalHardCutoffC: 46,
    telemetryIntervalMs: 60000, gpsIntervalMs: 60000,
    backupIntervalMin: 60, backupRetentionCount: 10, backupEncrypt: true,
    backupKeyId: "bk_v1", backupKey: crypto.randomBytes(32).toString("hex"),
    fencingEpoch: 1, writeFenced: false,
    agentAclPassword: crypto.randomBytes(24).toString("hex"),
    runtimeAclPassword: crypto.randomBytes(24).toString("hex"),
    redisBackend: "auto", redisUseUnixSocket: isTermuxEnv(), maxResponseBytes: 4 * 1024 * 1024,
    telemetry: { deviceInfo: true, battery: true, network: true, networkDetails: false, gps: false },
    auditLogWrites: true, auditLogReads: false, createdAt: new Date().toISOString()
  };
  fresh.backupKeyRing = { [fresh.backupKeyId]: fresh.backupKey };
  writeJsonAtomic(CONFIG_FILE, fresh, 0o600);
  return fresh;
}

function saveConfig(cfg) {
  cfg.updatedAt = new Date().toISOString();
  writeJsonAtomic(CONFIG_FILE, cfg, 0o600);
  return cfg;
}

function getIstDateKey() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function formatIstTimestamp() {
  const iso = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString();
  return iso.slice(0, 10) + " " + iso.slice(11, 23) + " IST";
}

function verifyProcessIdentity(pid, matchSubstrings) {
  if (!pid || !Number.isInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); } catch { return false; }
  const cmdlinePath = "/proc/" + pid + "/cmdline";
  try {
    if (fs.existsSync(cmdlinePath)) {
      const cmd = fs.readFileSync(cmdlinePath, "utf8").replace(/\0/g, " ");
      if (cmd && Array.isArray(matchSubstrings) && matchSubstrings.length) {
        return matchSubstrings.some((sub) => cmd.includes(sub));
      }
      return Boolean(cmd);
    }
  } catch {}
  // On Windows/macOS (no /proc), verify process image name instead of blindly returning true
  if (process.platform === "win32") {
    const out = safeExec('tasklist /FI "PID eq ' + pid + '" /FO CSV /NH', 2000);
    return Boolean(out && /node\.exe|redis-server\.exe|memurai\.exe/i.test(out));
  }
  if (process.platform === "darwin") {
    const out = safeExec("ps -p " + pid + " -o command=", 2000);
    if (!out) return false;
    return Array.isArray(matchSubstrings) && matchSubstrings.length
      ? matchSubstrings.some((sub) => out.includes(sub))
      : true;
  }
  return false;
}

function isDaemonRunning() {
  try {
    if (!fs.existsSync(PID_FILE)) return false;
    const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
    return verifyProcessIdentity(pid, ["redrelay", "_supervisor", "_daemon"]) ? pid : false;
  } catch { return false; }
}

function acquireDaemonLock(lockPath) {
  const target = lockPath || LOCK_FILE;
  ensureDirs();
  const payload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  try {
    const fd = fs.openSync(target, "wx", 0o600);
    fs.writeSync(fd, payload);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const existing = readJsonSafe(target, null);
    const oldPid = existing && Number(existing.pid);
    if (oldPid && oldPid !== process.pid && verifyProcessIdentity(oldPid, ["redrelay", "_supervisor", "_daemon"])) return false;
    try { fs.unlinkSync(target); } catch {}
    try {
      const fd = fs.openSync(target, "wx", 0o600);
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      return true;
    } catch { return false; }
  }
}

function releaseDaemonLock(lockPath) {
  const target = lockPath || LOCK_FILE;
  try {
    const existing = readJsonSafe(target, null);
    if (!existing || Number(existing.pid) === process.pid) fs.unlinkSync(target);
  } catch {}
}

module.exports = {
  APP_DIR, DATA_DIR, BACKUP_DIR, LOG_DIR, CONFIG_FILE, USAGE_FILE, RUNTIME_FILE,
  BACKUP_HISTORY_FILE, PID_FILE, LOCK_FILE, REDIS_PID_FILE, REDIS_CONF_FILE, REDIS_SOCK_FILE, AUDIT_LOG_FILE,
  AGENT_LOG_FILE, REDIS_LOG_FILE, BOOT_DIR, BOOT_SCRIPT, DEFAULT_HUB_URL,
  AGENT_VERSION, VALID_EVICTION_POLICIES, VALID_POWER_MODES, ensureDirs,
  isTermuxEnv, safeExec, safeExecAsync, getProp, getPropAsync,
  initDeviceProfileAsync, getDeviceProfile, validateHubUrl, validateConfigPatch, parseStrictInt,
  readJsonSafe, writeJsonAtomic, loadConfig, saveConfig, getIstDateKey,
  formatIstTimestamp, verifyProcessIdentity, isDaemonRunning,
  acquireDaemonLock, releaseDaemonLock
};


