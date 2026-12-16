#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { detectPlatform } = require("../src/platform");
const { isRenderEnv, prepareBuild } = require("../src/platforms/render");

function shouldAutoRunSetup(env, fsCheck, platformOverride) {
  const e = env || process.env;
  const exists = fsCheck || fs.existsSync;
  if (e.REDRELAY_SKIP_POSTINSTALL === "1" || e.CI === "true") {
    return { run: false, mode: null, reason: "skipped_by_env" };
  }

  // Avoid auto-running interactive setup during local source development `npm ci` inside repo (where tests/ exists)
  const isLocalDevRepo = exists(path.join(__dirname, "..", "tests")) && e.npm_config_global !== "true";
  if (isLocalDevRepo) {
    return { run: false, mode: null, reason: "local_dev_repo" };
  }

  if (isRenderEnv(e)) {
    return { run: true, mode: "render", osFamily: "linux", reason: "render_cloud_build" };
  }

  const plat = detectPlatform({ env: e, platform: platformOverride || process.platform, existsSync: exists });
  return {
    run: true,
    mode: plat.mode, // "termux" or "pc"
    osFamily: plat.osFamily,
    reason: plat.isTermux ? "termux_global_install" : "pc_global_install"
  };
}

if (require.main === module) {
  const binPath = path.join(__dirname, "..", "bin", "redrelay.js");
  try { fs.chmodSync(binPath, 0o755); } catch {}

  const decision = shouldAutoRunSetup(process.env, fs.existsSync, process.platform);
  if (!decision.run) {
    process.exit(0);
  }

  if (decision.mode === "render") {
    prepareBuild()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error("\n[RedRelay Render Build Warning]", err && err.message ? err.message : err);
        process.exit(0);
      });
  } else {
    const { runFullSetup } = require("../src/setup");
    runFullSetup({ fromPostinstall: true, noClear: true })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("\n[RedRelay Auto-Setup Warning]", err && err.message ? err.message : err);
      console.error("You can re-run setup anytime with: redrelay setup\n");
      process.exit(0);
    });
  }
}

module.exports = { shouldAutoRunSetup };
