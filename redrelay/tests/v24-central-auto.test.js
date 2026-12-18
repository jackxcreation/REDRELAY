"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { DEFAULT_HUB_URL, AGENT_VERSION } = require("../src/config");
const { shouldAutoRunSetup } = require("../scripts/postinstall");

test("v2.6: Unified Central Hub default URL is https://redrelay.onrender.com", () => {
  assert.equal(AGENT_VERSION, require("../package.json").version);
  if (!process.env.REDRELAY_HUB_URL) {
    assert.equal(DEFAULT_HUB_URL, "https://redrelay.onrender.com");
  }
});

test("v2.6: postinstall auto-setup runs on BOTH Termux and PC global installs, skips CI / dev repo", () => {
  assert.equal(shouldAutoRunSetup({ CI: "true", TERMUX_VERSION: "0.118" }, () => true, "android").run, false);
  assert.equal(shouldAutoRunSetup({ REDRELAY_SKIP_POSTINSTALL: "1" }, () => false, "win32").run, false);
  // Local dev repo (has tests/ dir & not global) -> skip
  assert.equal(shouldAutoRunSetup({}, () => true, "win32").run, false);
  // Global PC install on Windows -> auto-runs in PC mode!
  const winGlobal = shouldAutoRunSetup({ npm_config_global: "true" }, () => false, "win32");
  assert.equal(winGlobal.run, true);
  assert.equal(winGlobal.mode, "pc");
  assert.equal(winGlobal.osFamily, "windows");
  // Global Termux install on Android -> auto-runs in Termux mode!
  const termuxGlobal = shouldAutoRunSetup({ TERMUX_VERSION: "0.118", npm_config_global: "true" }, () => true, "android");
  assert.equal(termuxGlobal.run, true);
  assert.equal(termuxGlobal.mode, "termux");
  assert.equal(termuxGlobal.osFamily, "android");
});
