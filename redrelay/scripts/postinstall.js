#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

if (process.env.REDRELAY_SKIP_POSTINSTALL === "1" || process.env.CI === "true") process.exit(0);

const binPath = path.join(__dirname, "..", "bin", "redrelay.js");
try { fs.chmodSync(binPath, 0o755); } catch {}

const isTermux = Boolean(
  process.env.TERMUX_VERSION ||
  (process.env.PREFIX && process.env.PREFIX.includes("com.termux")) ||
  fs.existsSync("/data/data/com.termux/files/usr")
);

if (isTermux) {
  console.log("\n========================================================");
  console.log("  RedRelay v2.3.0 installed on Termux!");
  console.log("  Run explicit guided setup now:  redrelay setup");
  console.log("========================================================\n");
} else {
  console.log("\n[RedRelay v2.3.0] Installed on non-Termux OS.");
  console.log("[RedRelay] On Android Termux, run: redrelay setup\n");
}
