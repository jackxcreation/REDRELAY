"use strict";
/** Shared SDK-suite driver: same corpus, same differential comparison. */
const fs = require("fs");
const path = require("path");
const { RespClient } = require("../runner/lib/resp");
const { runCorpus, printSummary } = require("../runner/lib/engine");

const HELPER = {
  PING: "ping", GET: "get", SET: "set", DEL: "del", INCR: "incr",
  DECR: "decr", EXPIRE: "expire", TTL: "ttl", HGET: "hget", HSET: "hset",
  HGETALL: "hgetall", PUBLISH: "publish", SUBSCRIBE: "subscribe",
  UNSUBSCRIBE: "unsubscribe", PSUBSCRIBE: "psubscribe",
  PUNSUBSCRIBE: "punsubscribe", EXISTS: "exists", MGET: "mget",
  MSET: "mset", LPUSH: "lpush", RPUSH: "rpush", LRANGE: "lrange",
  SADD: "sadd", SMEMBERS: "smembers", ZADD: "zadd", ZRANGE: "zrange",
};

function helperReport(client) {
  const missing = [];
  for (const [command, name] of Object.entries(HELPER)) {
    if (typeof client[name] !== "function") missing.push(command + " (" + name + ")");
  }
  return missing;
}

async function runSdkSuite(label, client, execRelay) {
  const redis = new RespClient(process.env.REDIS_URL);
  await redis.connect();
  try {
    const report = await runCorpus({
      execRedis: (args) => redis.call(args),
      execRelay, label,
    });
    report.helperMissing = helperReport(client);
    const out = path.join(__dirname, "..", "results", label + ".json");
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2) + "\n", "utf8");
    printSummary(report);
    if (report.helperMissing.length) {
      console.log("helper missing (raw cmd used): " + report.helperMissing.join(", "));
    }
    console.log("report: " + out);
    process.exit(report.summary.fail ? 1 : 0);
  } finally {
    redis.close();
    if (client && typeof client.close === "function") client.close();
  }
}

module.exports = { runSdkSuite };
