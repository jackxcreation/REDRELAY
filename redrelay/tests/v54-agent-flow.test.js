"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("v5.4 Agent Flow Verification: power_override auto reset, telemetry push & github_retire ACK", () => {
  const uplinkSrc = fs.readFileSync(path.join(__dirname, "../src/uplink.js"), "utf8");
  const ghSrc = fs.readFileSync(path.join(__dirname, "../src/platforms/github.js"), "utf8");

  assert.ok(uplinkSrc.includes('updateGuardPolicy(mode === "auto" ? "performance" : mode'), "power_override must reset guard when returning to auto");
  assert.ok(uplinkSrc.includes('msg.action === "github_retire"'), "base uplink must cleanly acknowledge github_retire");
  assert.ok(ghSrc.includes('data: { retiring: true }'), "github.js must send response ACK on github_retire before exit");
});
