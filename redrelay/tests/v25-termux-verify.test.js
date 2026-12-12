"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  detectTermuxSource,
  resolveFdroidApkInfo,
  checkCompanionAppInstalled,
  formatNonFdroidBanner
} = require("../src/termux-env");

test("v2.5: detectTermuxSource accurately distinguishes F-Droid, Play Store, GitHub & Legacy builds", () => {
  // F-Droid official
  const fd = detectTermuxSource({ isTermux: true, env: { TERMUX_APK_RELEASE: "F_DROID", TERMUX_VERSION: "0.118.1" } });
  assert.equal(fd.isFdroid, true);
  assert.equal(fd.source, "F_DROID");

  // Play Store build via TERMUX_APK_RELEASE
  const ps = detectTermuxSource({ isTermux: true, env: { TERMUX_APK_RELEASE: "GOOGLE_PLAY_STORE", TERMUX_VERSION: "googleplay.2025.01.18" } });
  assert.equal(ps.isFdroid, false);
  assert.equal(ps.source, "GOOGLE_PLAY_STORE");

  // Play Store build detected via googleplay version string even if TERMUX_APK_RELEASE missing
  const ps2 = detectTermuxSource({ isTermux: true, env: { TERMUX_VERSION: "googleplay.2025.01.18" }, runTermuxInfo: () => "" });
  assert.equal(ps2.isFdroid, false);
  assert.equal(ps2.source, "GOOGLE_PLAY_STORE");

  // Legacy Play Store v0.101
  const leg = detectTermuxSource({ isTermux: true, env: { TERMUX_VERSION: "0.101" }, runTermuxInfo: () => "" });
  assert.equal(leg.isFdroid, false);
  assert.equal(leg.source, "GOOGLE_PLAY_STORE_LEGACY");

  // GitHub release build
  const gh = detectTermuxSource({ isTermux: true, env: { TERMUX_APK_RELEASE: "GITHUB", TERMUX_VERSION: "0.119.0-beta.1" } });
  assert.equal(gh.isFdroid, false);
  assert.equal(gh.source, "GITHUB");

  // Fallback via termux-info output
  const ti = detectTermuxSource({ isTermux: true, env: { TERMUX_VERSION: "0.118.1" }, runTermuxInfo: () => "Termux APK release: F_DROID\n" });
  assert.equal(ti.isFdroid, true);
  assert.equal(ti.source, "F_DROID");

  // Non-Termux OS
  const win = detectTermuxSource({ isTermux: false, env: {} });
  assert.equal(win.isTermux, false);
  assert.equal(win.source, "NON_TERMUX");
});

test("v2.5: resolveFdroidApkInfo parses F-Droid API suggestedVersionCode and builds direct APK URL", async () => {
  const mockFetch = async () => ({
    ok: true,
    async json() { return { packageName: "com.termux.api", suggestedVersionCode: 51 }; }
  });
  const res = await resolveFdroidApkInfo("com.termux.api", mockFetch);
  assert.equal(res.versionCode, 51);
  assert.equal(res.apkUrl, "https://f-droid.org/repo/com.termux.api_51.apk");
  assert.equal(res.pageUrl, "https://f-droid.org/en/packages/com.termux.api/");

  // Graceful fallback on network failure
  const failRes = await resolveFdroidApkInfo("com.termux.boot", async () => { throw new Error("offline"); });
  assert.equal(failRes.apkUrl, null);
  assert.equal(failRes.pageUrl, "https://f-droid.org/en/packages/com.termux.boot/");
});

test("v2.5: checkCompanionAppInstalled detects installed vs missing add-ons & banner renders clearly", () => {
  const apiYes = checkCompanionAppInstalled("com.termux.api", {
    execFn: (cmd) => cmd.includes("termux-battery-status") ? '{"percentage":85}' : "",
    spawnFn: () => ({ status: 1 })
  });
  assert.equal(apiYes.installed, true);

  const apiNo = checkCompanionAppInstalled("com.termux.api", {
    execFn: () => "",
    spawnFn: () => ({ status: 1 })
  });
  assert.equal(apiNo.installed, false);

  const bootYes = checkCompanionAppInstalled("com.termux.boot", {
    execFn: (cmd) => cmd.startsWith("pm path") ? "package:/data/app/com.termux.boot/base.apk" : "",
    spawnFn: () => ({ status: 1 })
  });
  assert.equal(bootYes.installed, true);

  const banner = formatNonFdroidBanner(
    { label: "Google Play Store", source: "GOOGLE_PLAY_STORE", version: "0.101" },
    { downloaded: true, filePath: "/storage/emulated/0/Download/redrelay-apks/com.termux-fdroid.apk" }
  );
  assert.match(banner, /NON-FDROID TERMUX DETECTED/);
  assert.match(banner, /com\.termux-fdroid\.apk/);
});
