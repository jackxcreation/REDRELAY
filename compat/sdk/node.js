"use strict";
/**
 * Node SDK suite — redrelay-sdk RedRelayClient (WebSocket).
 * Env: REDIS_URL, REDRELAY_URI (or REDRELAY_URL + REDRELAY_TOKEN)
 * Run: node compat/sdk/node.js
 */
const { RedRelayClient } = require("../../redrelay-sdk/src/client");
const { runSdkSuite } = require("./common");

const client = process.env.REDRELAY_URI
  ? new RedRelayClient(process.env.REDRELAY_URI)
  : new RedRelayClient({
      url: process.env.REDRELAY_URL, token: process.env.REDRELAY_TOKEN,
      db: Number(process.env.REDRELAY_DB || 0),
    });

// RedRelayClient.cmd resolves with the envelope; unwrap .result here.
runSdkSuite("sdk-node", client, async (args) => {
  const res = await client.cmd(args.map(String));
  return res && typeof res === "object" && "result" in res ? res.result : res;
}).catch((err) => { console.error("sdk-node error:", err.message); process.exit(2); });
