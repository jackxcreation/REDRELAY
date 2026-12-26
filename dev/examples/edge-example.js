"use strict";
/*
 * RedRelay Edge SDK example — LOCAL DEV ONLY (fetch-based client).
 * REDRELAY_URI='redrelay://<your-local-token>@localhost:3000/0' node dev/examples/edge-example.js
 * Never paste a production URI here.
 */
const { RedRelayEdgeClient } = require("../../redrelay-sdk/src/index.js");

async function main() {
  if (!process.env.REDRELAY_URI) {
    console.log("Set REDRELAY_URI to your LOCAL hub URI first (see header).");
    return;
  }
  const client = new RedRelayEdgeClient(process.env.REDRELAY_URI);
  const run = client.cmd ? client.cmd.bind(client) : client.command.bind(client);
  console.log("PING ->", await run(["PING"]));
  console.log("SET  ->", await run(["SET", "demo:hello", "redrelay"]));
  console.log("GET  ->", await run(["GET", "demo:hello"]));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
