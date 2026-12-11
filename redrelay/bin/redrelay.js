#!/usr/bin/env node
"use strict";

const arg = process.argv[2] || "";

if (arg === "_supervisor") {
  require("../src/supervisor");
} else if (arg === "_daemon") {
  require("../src/daemon");
} else {
  const { runCli } = require("../src/cli");
  runCli(process.argv.slice(2)).catch((err) => {
    console.error("\x1b[31m[RedRelay Error]\x1b[0m", err && err.message ? err.message : err);
    process.exit(1);
  });
}
