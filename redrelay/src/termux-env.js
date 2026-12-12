"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { APP_DIR, isTermuxEnv, safeExec } = require("./config");

const FDROID_API_BASE = "https://f-droid.org/api/v1/packages/";
const FDROID_REPO_BASE = "https://f-droid.org/repo/";
const FDROID_PAGE_BASE = "https://f-droid.org/en/packages/";

function parseTermuxInfoRelease(rawText) {
  const txt = String(rawText || "");
  const m1 = txt.match(/TERMUX_APK_RELEASE\s*=\s*([A-Z0-9_]+)/i);
  if (m1) return m1[1].toUpperCase();
  const m2 = txt.match(/Termux APK release:\s*([A-Z0-9_ -]+)/i);
  if (m2) return m2[1].trim().toUpperCase().replace(/[\s-]+/g, "_");
  return "";
}

/**
 * Verifies whether Termux is the official F-Droid build or Play Store / GitHub / Legacy build.
 */
function detectTermuxSource(opts) {
  const o = opts || {};
  const env = o.env || process.env;
  const termuxDetected = o.isTermux !== undefined ? Boolean(o.isTermux) : isTermuxEnv();
  if (!termuxDetected) {
    return {
      isTermux: false,
      isFdroid: false,
      source: "NON_TERMUX",
      label: "Non-Termux OS",
      version: null,
      rawRelease: null
    };
  }

  const version = String(env.TERMUX_VERSION || "").trim() || null;
  let rawRelease = String(env.TERMUX_APK_RELEASE || "").trim().toUpperCase();

  if (!rawRelease) {
    const runInfo = typeof o.runTermuxInfo === "function"
      ? o.runTermuxInfo
      : () => safeExec("termux-info", 3000);
    try {
      rawRelease = parseTermuxInfoRelease(runInfo());
    } catch {}
  }

  if (rawRelease === "F_DROID" || rawRelease === "FDROID") {
    return {
      isTermux: true,
      isFdroid: true,
      source: "F_DROID",
      label: "F-Droid Official",
      version,
      rawRelease
    };
  }

  if (rawRelease.includes("PLAY") || (version && version.toLowerCase().includes("googleplay"))) {
    return {
      isTermux: true,
      isFdroid: false,
      source: "GOOGLE_PLAY_STORE",
      label: "Google Play Store",
      version,
      rawRelease: rawRelease || "GOOGLE_PLAY_STORE"
    };
  }

  if (rawRelease.includes("GITHUB")) {
    return {
      isTermux: true,
      isFdroid: false,
      source: "GITHUB",
      label: "GitHub Build",
      version,
      rawRelease
    };
  }

  // Legacy Play Store Termux (<= 0.101) never exported TERMUX_APK_RELEASE
  if (!rawRelease && version) {
    const parts = version.split(".").map(Number);
    if (parts[0] === 0 && Number.isFinite(parts[1]) && parts[1] < 118) {
      return {
        isTermux: true,
        isFdroid: false,
        source: "GOOGLE_PLAY_STORE_LEGACY",
        label: "Legacy Google Play Store (v" + version + ")",
        version,
        rawRelease: null
      };
    }
  }

  return {
    isTermux: true,
    isFdroid: false,
    source: "UNKNOWN",
    label: rawRelease || "Unknown / Unverified Build",
    version,
    rawRelease: rawRelease || null
  };
}

/**
 * Resolves the latest official F-Droid APK download URL for com.termux / com.termux.api / com.termux.boot.
 */
async function resolveFdroidApkInfo(pkgName, fetchFn) {
  const f = fetchFn || fetch;
  const pageUrl = FDROID_PAGE_BASE + encodeURIComponent(pkgName) + "/";
  try {
    const resp = await f(FDROID_API_BASE + encodeURIComponent(pkgName), {
      headers: { "User-Agent": "RedRelay-Installer/2.5" },
      signal: AbortSignal.timeout(12000)
    });
    if (resp && resp.ok) {
      const data = await resp.json();
      const verCode = Number(
        data.suggestedVersionCode ||
        (Array.isArray(data.packages) && data.packages[0] && data.packages[0].versionCode) ||
        0
      );
      if (verCode > 0) {
        return {
          pkgName,
          versionCode: verCode,
          apkUrl: FDROID_REPO_BASE + pkgName + "_" + verCode + ".apk",
          pageUrl
        };
      }
    }
  } catch {}
  return { pkgName, versionCode: null, apkUrl: null, pageUrl };
}

function getApkSaveDir() {
  const dlDir = path.join(os.homedir(), "storage", "downloads", "redrelay-apks");
  const parentDl = path.join(os.homedir(), "storage", "downloads");
  try {
    if (fs.existsSync(parentDl)) {
      fs.mkdirSync(dlDir, { recursive: true });
      return dlDir;
    }
  } catch {}
  const fallback = path.join(APP_DIR, "apks");
  fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

function triggerApkInstallerOrBrowser(localApkPath, fallbackUrl, openBrowserFn) {
  // 1. Prefer `termux-open` (uses Android content:// FileProvider, avoids FileUriExposedException)
  if (localApkPath && fs.existsSync(localApkPath)) {
    const hasOpen = Boolean(safeExec("command -v termux-open", 1500));
    if (hasOpen) {
      const r = spawnSync("termux-open", ["--content-type", "application/vnd.android.package-archive", localApkPath], {
        stdio: "ignore",
        timeout: 6000
      });
      if (r.status === 0) return { method: "termux-open", ok: true };
    }
  }

  // 2. Fallback: open direct F-Droid APK/page URL in Chrome so Android handles download + Install popup natively
  if (fallbackUrl && typeof openBrowserFn === "function") {
    const ok = openBrowserFn(fallbackUrl);
    return { method: "browser", ok: Boolean(ok) };
  }
  return { method: "manual", ok: false };
}

async function downloadFdroidApk(pkgName, opts) {
  const o = opts || {};
  const fetchFn = o.fetchFn || fetch;
  const info = await resolveFdroidApkInfo(pkgName, fetchFn);
  const saveDir = o.saveDir || getApkSaveDir();
  const filePath = path.join(saveDir, pkgName + "-fdroid.apk");

  if (info.apkUrl) {
    try {
      const resp = await fetchFn(info.apkUrl, {
        headers: { "User-Agent": "RedRelay-Installer/2.5" },
        signal: AbortSignal.timeout(60000)
      });
      if (resp && resp.ok) {
        const buf = Buffer.from(await resp.arrayBuffer());
        // Verify APK ZIP magic header ("PK") and sane size (> 50KB)
        if (buf.length > 50 * 1024 && buf[0] === 0x50 && buf[1] === 0x4b) {
          const tmp = filePath + ".tmp";
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, filePath);
          return { ...info, downloaded: true, filePath, sizeBytes: buf.length };
        }
      }
    } catch {}
  }

  return { ...info, downloaded: false, filePath: null, sizeBytes: 0 };
}

/**
 * Checks whether a Termux companion APK (com.termux.api / com.termux.boot) is installed on Android.
 */
function checkCompanionAppInstalled(pkgName, opts) {
  const o = opts || {};
  const execFn = o.execFn || safeExec;
  const spawnFn = o.spawnFn || spawnSync;

  // Method 1: pm path <pkg> (fast & exact when Android allows package visibility)
  const pmOut = execFn("pm path " + pkgName, 2000);
  if (pmOut && pmOut.includes("package:")) {
    return { installed: true, method: "pm_path" };
  }

  // Method 2: cmd package list packages
  const cmdOut = execFn("cmd package list packages " + pkgName, 2000);
  if (cmdOut && cmdOut.includes("package:" + pkgName)) {
    return { installed: true, method: "cmd_package" };
  }

  // Method 3: Functional probe for Termux:API
  if (pkgName === "com.termux.api") {
    const bat = execFn("termux-battery-status", 2500);
    if (bat && bat.trim().startsWith("{")) {
      return { installed: true, method: "termux_api_probe" };
    }
    return { installed: false, method: "termux_api_probe" };
  }

  // Method 4: Launch / resolve probe for Termux:Boot
  if (pkgName === "com.termux.boot") {
    const res = spawnFn("am", ["start", "-n", "com.termux.boot/.BootActivity"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const combined = String((res.stdout || "") + " " + (res.stderr || ""));
    if (res.status === 0 && !/Error:|does not exist|Unable to resolve/i.test(combined)) {
      return { installed: true, method: "am_boot_activity" };
    }
    const res2 = spawnFn("am", ["start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-p", "com.termux.boot"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"]
    });
    const comb2 = String((res2.stdout || "") + " " + (res2.stderr || ""));
    if (res2.status === 0 && !/Error:|does not exist|Unable to resolve/i.test(comb2)) {
      return { installed: true, method: "am_launcher_probe" };
    }
    return { installed: false, method: "am_probe" };
  }

  return { installed: false, method: "unknown" };
}

function launchTermuxBootOnce() {
  if (!isTermuxEnv()) return false;
  const r1 = spawnSync("am", ["start", "-n", "com.termux.boot/.BootActivity"], { stdio: "ignore", timeout: 3500 });
  if (r1.status === 0) return true;
  const r2 = spawnSync("am", ["start", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", "-p", "com.termux.boot"], { stdio: "ignore", timeout: 3500 });
  return r2.status === 0;
}

function openPackagePermissionSettings(pkgName) {
  if (!isTermuxEnv()) return false;
  const r1 = spawnSync("am", [
    "start", "-a", "android.settings.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS", "-d", "package:" + pkgName
  ], { stdio: "ignore", timeout: 3500 });
  if (pkgName === "com.termux.api") {
    spawnSync("am", [
      "start", "-a", "android.settings.APPLICATION_DETAILS_SETTINGS", "-d", "package:com.termux.api"
    ], { stdio: "ignore", timeout: 3500 });
  }
  return r1.status === 0;
}

function formatNonFdroidBanner(info, dl) {
  const R = "\x1b[31m", Y = "\x1b[33m", G = "\x1b[32m", C = "\x1b[36m", B = "\x1b[1m", N = "\x1b[0m";
  const lines = [
    "",
    R + B + "################################################################" + N,
    R + B + "#                                                              #" + N,
    R + B + "#     !!! STOP: NON-FDROID TERMUX DETECTED !!!                 #" + N,
    R + B + "#     REDRELAY REQUIRES OFFICIAL F-DROID TERMUX                #" + N,
    R + B + "#                                                              #" + N,
    R + B + "################################################################" + N,
    "",
    Y + B + "  Detected Termux Build : " + R + info.label + " (" + info.source + ")" + N,
    Y + "  Detected Version      : " + (info.version || "Unknown") + N,
    Y + "  Why Blocked?          : Play Store / GitHub Termux keys conflict with" + N,
    Y + "                          F-Droid Termux:API & Termux:Boot add-ons." + N,
    "",
    G + B + "  OFFICIAL F-DROID TERMUX APK READY:" + N,
    (dl && dl.downloaded && dl.filePath)
      ? (C + "  Saved APK File : " + dl.filePath + N)
      : (C + "  Download URL   : " + ((dl && (dl.apkUrl || dl.pageUrl)) || (FDROID_PAGE_BASE + "com.termux/")) + N),
    "",
    B + "  DO THESE 4 STEPS NOW:" + N,
    "  1. Android signature mismatch ki wajah se purana Termux UNINSTALL karo",
    "     (Downloads folder mein saved backups safe rahenge).",
    "  2. Downloads/redrelay-apks/com.termux-fdroid.apk par tap karke INSTALL karo.",
    "  3. Naya F-Droid Termux kholo aur ye command chalao:",
    G + "     pkg update -y && pkg install -y nodejs && npm install -g redrelay" + N,
    "  4. (Advanced override: agar phir bhi isi build pe chalana ho -> redrelay setup --force)",
    "",
    R + B + "################################################################" + N,
    ""
  ];
  return lines.join("\n");
}

module.exports = {
  FDROID_API_BASE,
  FDROID_REPO_BASE,
  FDROID_PAGE_BASE,
  parseTermuxInfoRelease,
  detectTermuxSource,
  resolveFdroidApkInfo,
  getApkSaveDir,
  downloadFdroidApk,
  triggerApkInstallerOrBrowser,
  checkCompanionAppInstalled,
  launchTermuxBootOnce,
  openPackagePermissionSettings,
  formatNonFdroidBanner
};
