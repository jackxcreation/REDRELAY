"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("v110: redrelay-sdk/edge is explicitly exported and never imports ws", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  assert.ok(pkg.exports && pkg.exports["./edge"], "package.json must export ./edge");
  assert.equal(pkg.exports["./edge"].default, "./src/edge.js");
  assert.equal(pkg.exports["./edge"].types, "./types/edge.d.ts");
  assert.ok(fs.existsSync(path.join(__dirname, "..", "types", "edge.d.ts")), "types/edge.d.ts must exist");

  const edgeSrc = fs.readFileSync(path.join(__dirname, "..", "src", "edge.js"), "utf8");
  const uriSrc = fs.readFileSync(path.join(__dirname, "..", "src", "uri.js"), "utf8");
  assert.equal(/require\s*\(\s*["']ws["']\s*\)/.test(edgeSrc), false, "edge.js must not require ws");
  assert.equal(/require\s*\(\s*["']ws["']\s*\)/.test(uriSrc), false, "uri.js must not require ws");
  assert.equal(/require\s*\(\s*["']\.\/client["']\s*\)/.test(edgeSrc), false, "edge.js must not require Node WS client");
});
