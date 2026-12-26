"use strict";
/**
 * Edge SDK suite — redrelay-sdk RedRelayEdgeClient (fetch/HTTP).
 * Env: REDIS_URL, REDRELAY_URI (or REDRELAY_URL + REDRELAY_TOKEN)
 * Run: node compat/sdk/edge.js
 */
const { RedRelayEdgeClient } = require("../../redrelay-sdk/src/edge");
const { runSdkSuite } = require("./common");

const client = process.env.REDRELAY_URI
  ? new RedRelayEdgeClient(process.env.REDRELAY_URI)
  : new RedRelayEdgeClient({
      url: process.env.REDRELAY_URL, token: process.env.REDRELAY_TOKEN,
      db: Number(process.env.REDRELAY_DB || 0),
    });

runSdkSuite("sdk-edge", client, (args) => client.cmd(args.map(String)))
  .catch((err) => { console.error("sdk-edge error:", err.message); process.exit(2); });
