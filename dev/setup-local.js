#!/usr/bin/env node
"use strict";
/*
 * RedRelay local dev setup (Node path, no Docker).
 * LOCAL DEV ONLY: writes fake local values, installs nothing,
 * never touches env.js or an existing .env, never contacts production.
 * Usage: node dev/setup-local.js
 */
const fs = require("fs");
const net = require("net");
const path = require("path");

const root = path.resolve(__dirname, "..");
const templatePath = path.join(__dirname, "env.local-dev.example");
const outPath = path.join(root, "central-hub", ".env.local-dev");

function checkPort(host, port, label) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok) => { sock.destroy(); resolve({ label, host, port, ok }); };
    sock.setTimeout(1500);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

async function main() {
  console.log("RedRelay local dev setup (LOCAL DEV ONLY, fake values)\n");
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`Node ${process.versions.node} ${major >= 20 ? "OK" : "TOO OLD - need Node >= 20"}`);

  const [mongo, redis] = await Promise.all([
    checkPort("127.0.0.1", 27017, "MongoDB"),
    checkPort("127.0.0.1", 6379, "Redis"),
  ]);
  for (const r of [mongo, redis]) {
    console.log(`${r.label} 127.0.0.1:${r.port} ${r.ok ? "reachable" : "NOT reachable"}`);
  }
  if (!mongo.ok) {
    console.log("  MongoDB options (free): Docker path (docker compose up),");
    console.log("  MongoDB Community Server, or MongoDB Atlas free cluster.");
    console.log("  If you use Atlas, put YOUR OWN test URI in .env.local-dev.");
  }
  if (!redis.ok) {
    console.log("  Redis options (free): Docker path, Termux (pkg install redis),");
    console.log("  WSL2 redis-server, or Memurai on Windows.");
  }

  if (fs.existsSync(outPath)) {
    console.log(`\n${outPath} already exists - left untouched.`);
  } else {
    fs.copyFileSync(templatePath, outPath);
    console.log(`\nWrote ${outPath} (fake local values).`);
    console.log("Existing env.js / .env were NOT touched.");
  }

  console.log("\nNext steps:");
  console.log("  cd central-hub");
  console.log("  npm install");
  console.log("  # load local env (PowerShell):");
  console.log("  Get-Content .env.local-dev | ForEach-Object { if ($_ -match '^([^#=]+)=(.*)$') { Set-Item \"env:$($matches[1])\" $matches[2] } }");
  console.log("  # load local env (bash):  set -a; . ./.env.local-dev; set +a");
  console.log("  npm run dev        # http://localhost:3000");
  console.log("\nSeed demo data (optional): node dev/seed/seed-local.js");
  console.log("Examples: dev/examples/  |  Compat lab: compat/README.md");
}

main().catch((e) => { console.error(e); process.exit(1); });
