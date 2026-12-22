"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

test("v9.3 SDK: WebSocket client disables Nagle algorithm (TCP_NODELAY)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/client.js"), "utf8");
  assert.ok(src.includes("ws._socket.setNoDelay(true)"));
});
