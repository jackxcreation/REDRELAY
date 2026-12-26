#!/usr/bin/env node
"use strict";
/*
 * RedRelay local seed — LOCAL DEV ONLY.
 * Creates a demo marker document + sample keys in the LOCAL Mongo/Redis.
 * Refuses any non-local Mongo URI. Idempotent: safe to run twice.
 * Uses central-hub's mongoose if installed; otherwise prints guidance.
 * Usage: node dev/seed/seed-local.js
 */
const path = require("path");

const uri = process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/redrelay_local_dev";
const localHosts = ["127.0.0.1", "localhost", "mongo", "::1"];
let host = "";
try { host = new URL(uri).hostname; } catch { /* handled below */ }
if (!localHosts.includes(host)) {
  console.error(`REFUSING: MONGODB_URI host "${host}" is not local. Seed is local-dev only.`);
  process.exit(1);
}

async function main() {
  let mongoose;
  try {
    mongoose = require(path.join(__dirname, "..", "..", "central-hub", "node_modules", "mongoose"));
  } catch {
    console.log("mongoose not installed yet. Run: cd central-hub && npm install");
    console.log("Then re-run: node dev/seed/seed-local.js");
    console.log("Demo login to create in the UI: username localdev (founder, local only).");
    return;
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
  const col = mongoose.connection.collection("local_dev_seed");
  await col.updateOne(
    { _id: "demo" },
    { $set: { _id: "demo", demoUser: "localdev", note: "LOCAL DEV ONLY seed marker",
              sampleKeys: { "demo:hello": "redrelay", "demo:counter": "42" },
              seededAt: new Date() } },
    { upsert: true }
  );
  console.log("Seeded local demo marker (idempotent).");
  console.log("Demo founder username: localdev (sign up in UI at http://localhost:3000).");
  console.log("Sample keys are documented in dev/examples/ - run an example to SET/GET them.");
  await mongoose.disconnect();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
