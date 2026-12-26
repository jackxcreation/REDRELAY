"use strict";
/*
 * RedRelay Node SDK example — LOCAL DEV ONLY.
 * 1) Start local hub (docker compose up OR node dev/setup-local.js + npm run dev)
 * 2) Sign up at http://localhost:3000, create a DB, copy its REDRELAY_URI
 * 3) REDRELAY_URI='redrelay://<your-local-token>@localhost:3000/0' node dev/examples/node-example.js
 * Never paste a production URI here.
 */
const { RedRelayIORedis } = require("../../redrelay-sdk/src/index.js");

async function main() {
  if (!process.env.REDRELAY_URI) {
    console.log("Set REDRELAY_URI to your LOCAL hub URI first (see header).");
    return;
  }
  const redis = new RedRelayIORedis(process.env.REDRELAY_URI);
  console.log("PING ->", await redis.ping());
  await redis.set("demo:hello", "redrelay");
  console.log("GET demo:hello ->", await redis.get("demo:hello"));
  if (redis.quit) await redis.quit();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
