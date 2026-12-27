"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const FP_PREFIX = "redrelay-fp-v1";
const FALLBACK_ID_FILENAME = ".redrelay-device-id";

let _cachedFingerprint = null;

/**
 * Compute a deterministic 64-char lowercase hex SHA-256 device fingerprint.
 * Never transmit or log the raw OS/hardware identifier.
 */
function computeFingerprint(platform, rawId) {
  const p = String(platform || "unknown").trim().toLowerCase();
  const id = String(rawId || "").trim();
  if (!id) throw new Error("rawId is required to compute device fingerprint");
  return crypto
    .createHash("sha256")
    .update(`${FP_PREFIX}:${p}:${id}`, "utf8")
    .digest("hex");
}

function defaultExec(cmd, args, timeoutMs = 4000) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"]
  }).trim();
}

function isTermux(env = process.env) {
  return Boolean(
    env.TERMUX_VERSION ||
    (env.PREFIX && String(env.PREFIX).includes("com.termux"))
  );
}

function readWindowsMachineId(execFn) {
  // 1. Registry MachineGuid (fast, reliable across npm reinstalls)
  try {
    const out = execFn("reg", [
      "query",
      "HKLM\\SOFTWARE\\Microsoft\\Cryptography",
      "/v",
      "MachineGuid"
    ]);
    const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (match && match[1].trim()) return match[1].trim();
  } catch {}

  // 2. PowerShell Win32_ComputerSystemProduct UUID
  try {
    const out = execFn("powershell", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance -ClassName Win32_ComputerSystemProduct).UUID"
    ]);
    const line = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (line && line !== "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF") return line;
  } catch {}

  // 3. Legacy wmic fallback
  try {
    const out = execFn("wmic", ["csproduct", "get", "uuid"]);
    const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const val = lines.find((l) => l.toLowerCase() !== "uuid");
    if (val && val !== "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF") return val;
  } catch {}

  return "";
}

function readLinuxMachineId(readFileFn) {
  const candidates = ["/etc/machine-id", "/var/lib/dbus/machine-id"];
  for (const file of candidates) {
    try {
      const content = readFileFn(file).trim();
      if (content && content.length >= 8) return content;
    } catch {}
  }
  return "";
}

function readMacMachineId(execFn) {
  try {
    const out = execFn("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]);
    const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
    if (match && match[1].trim()) return match[1].trim();
  } catch {}
  return "";
}

function readOrCreateFallbackId({ homeDir, fsImpl, arch, platform }) {
  const dir = homeDir || os.homedir();
  const f = fsImpl || fs;
  const idFile = path.join(dir, FALLBACK_ID_FILENAME);
  let persisted = "";

  try {
    persisted = String(f.readFileSync(idFile, "utf8")).trim();
  } catch {}

  if (!persisted || persisted.length < 16) {
    persisted = crypto.randomUUID();
    try {
      f.mkdirSync(dir, { recursive: true });
      f.writeFileSync(idFile, persisted + "\n", { mode: 0o600 });
    } catch {}
  }

  return `${platform}:${arch}:${persisted}`;
}

/**
 * Read a stable OS/hardware identifier (kept strictly in-memory for hashing).
 * Returns { platformLabel, rawId }.
 */
function readRawMachineId(opts) {
  const o = opts || {};
  const plat = o.platform || process.platform;
  const arch = o.arch || os.arch();
  const env = o.env || process.env;
  const execFn = o.exec || defaultExec;
  const f = o.fs || fs;
  const readFileFn = o.readFile || ((p) => f.readFileSync(p, "utf8"));
  const homeDir = o.homeDir || os.homedir();

  if (plat === "linux" && isTermux(env)) {
    const rawId = readOrCreateFallbackId({ homeDir, fsImpl: f, arch, platform: "termux" });
    return { platformLabel: "termux", rawId };
  }

  if (plat === "win32") {
    const id = readWindowsMachineId(execFn);
    if (id) return { platformLabel: "win32", rawId: id };
  } else if (plat === "linux") {
    const id = readLinuxMachineId(readFileFn);
    if (id) return { platformLabel: "linux", rawId: id };
  } else if (plat === "darwin") {
    const id = readMacMachineId(execFn);
    if (id) return { platformLabel: "darwin", rawId: id };
  }

  const rawId = readOrCreateFallbackId({ homeDir, fsImpl: f, arch, platform: plat });
  return { platformLabel: plat, rawId };
}

/**
 * Return the stable 64-char hex SHA-256 device fingerprint for this machine.
 * Cached in-memory unless opts are passed (for isolated tests / forced refresh).
 */
function getDeviceFingerprint(opts) {
  const useCache = !opts || opts.useCache === true;
  if (useCache && _cachedFingerprint) return _cachedFingerprint;

  const { platformLabel, rawId } = readRawMachineId(opts);
  const fp = computeFingerprint(platformLabel, rawId);
  if (useCache) _cachedFingerprint = fp;
  return fp;
}

function resetDeviceFingerprintCache() {
  _cachedFingerprint = null;
}

module.exports = {
  FP_PREFIX,
  FALLBACK_ID_FILENAME,
  computeFingerprint,
  readRawMachineId,
  getDeviceFingerprint,
  resetDeviceFingerprintCache
};
