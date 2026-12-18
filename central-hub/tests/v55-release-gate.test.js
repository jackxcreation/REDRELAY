"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("v5.5 Pre-Publish Gate: Termux flow diagnostics, release verify route & FX assets", () => {
  const uplink = fs.readFileSync(path.join(__dirname, "../../redrelay/src/uplink.js"), "utf8");
  assert.ok(uplink.includes("getFlowDiagnostics()"), "uplink.js must expose getFlowDiagnostics()");

  const server = fs.readFileSync(path.join(__dirname, "../src/server.js"), "utf8");
  assert.ok(server.includes('"/api/release/verify"'), "server.js must expose /api/release/verify");

  const idx = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
  assert.ok(idx.includes("/redrelay-v55-fx.css") && idx.includes("/redrelay-v55-fx.js"));

  const svg = fs.readFileSync(path.join(__dirname, "../public/assets/termux-flow-mesh.svg"), "utf8");
  assert.ok(svg.includes("<svg") && svg.includes("</svg>"));
});
