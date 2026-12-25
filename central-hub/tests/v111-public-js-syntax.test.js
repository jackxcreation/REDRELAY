"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

test("v111: every JS file in central-hub/public parses cleanly without SyntaxError", () => {
  const pubDir = path.join(__dirname, "..", "public");
  const jsFiles = fs.readdirSync(pubDir).filter((f) => f.endsWith(".js"));
  assert.ok(jsFiles.length >= 10, "expected public JS files");
  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(pubDir, file), "utf8");
    assert.doesNotThrow(() => new vm.Script(src, { filename: file }), "SyntaxError in public/" + file);
  }
});
