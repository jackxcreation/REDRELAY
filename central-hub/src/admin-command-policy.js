"use strict";

const READ_ONLY_SAFE = new Set([
  "PING", "ECHO", "DBSIZE", "INFO", "TIME", "LASTSAVE", "SCAN", "SSCAN", "HSCAN", "ZSCAN",
  "TYPE", "TTL", "PTTL", "EXISTS", "GET", "MGET", "STRLEN", "HGET", "HGETALL", "HKEYS",
  "HLEN", "HEXISTS", "LLEN", "LRANGE", "LINDEX", "SMEMBERS", "SCARD", "SISMEMBER",
  "ZRANGE", "ZREVRANGE", "ZCARD", "ZSCORE", "ZRANK", "SLOWLOG", "MEMORY", "CLIENT"
]);

const CONTROLLED_MUTATION = new Set([
  "SET", "SETEX", "PSETEX", "SETNX", "INCR", "INCRBY", "DECR", "DECRBY",
  "EXPIRE", "PEXPIRE", "PERSIST", "HSET", "HDEL", "LPUSH", "RPUSH", "LPOP", "RPOP", "LTRIM",
  "SADD", "SREM", "ZADD", "ZREM", "ZINCRBY"
]);

const RESTRICTED_DESTRUCTIVE = new Set([
  "DEL", "UNLINK", "RENAME", "RENAMENX", "FLUSHDB"
]);

const UNSUPPORTED_BLOCKED = new Set([
  "FLUSHALL", "SHUTDOWN", "CONFIG", "ACL", "DEBUG", "MODULE", "SCRIPT", "EVAL", "EVALSHA",
  "FCALL", "FUNCTION", "SLAVEOF", "REPLICAOF", "MIGRATE", "RESTORE", "SAVE", "BGREWRITEAOF",
  "BGSAVE", "KEYS", "MONITOR", "SUBSCRIBE", "PSUBSCRIBE", "BLPOP", "BRPOP", "BRPOPLPUSH",
  "BLMOVE", "CLUSTER", "FAILOVER", "SWAPDB", "AUTH"
]);

const ALLOWED_EVICTION_POLICIES = new Set([
  "noeviction", "allkeys-lru", "volatile-lru", "allkeys-lfu", "volatile-lfu", "volatile-ttl", "allkeys-random"
]);

function tokenizeAdminCli(str) {
  const out = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(str || ""))) !== null) {
    out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  return out;
}

function evaluateAdminCommandPolicy(tokens, opts) {
  const o = opts || {};
  if (!Array.isArray(tokens) || !tokens.length) {
    return { allowed: false, category: "unsupported_blocked", statusCode: 400, reason: "Command is empty." };
  }
  const cmd = String(tokens[0] || "").toUpperCase().trim();
  const sub = String(tokens[1] || "").toUpperCase().trim();

  if (UNSUPPORTED_BLOCKED.has(cmd)) {
    const hint = cmd === "KEYS"
      ? " Use SCAN 0 MATCH <pattern> COUNT 50 instead."
      : (cmd === "BGSAVE" ? " Use the Repair -> Trigger BGSAVE action instead." : "");
    return {
      allowed: false,
      category: "unsupported_blocked",
      cmd,
      statusCode: 403,
      reason: "Command '" + cmd + "' is blocked by server-side Admin Command Policy." + hint
    };
  }

  if (cmd === "CLIENT" && !["LIST", "ID", "INFO"].includes(sub)) {
    return { allowed: false, category: "unsupported_blocked", cmd, statusCode: 403, reason: "Only read-only CLIENT LIST/ID/INFO subcommands are permitted in CLI." };
  }
  if (cmd === "SLOWLOG" && !["GET", "LEN"].includes(sub)) {
    return { allowed: false, category: "unsupported_blocked", cmd, statusCode: 403, reason: "Use Repair -> Clear Slowlog for SLOWLOG RESET." };
  }
  if (cmd === "MEMORY" && !["USAGE", "STATS", "DOCTOR"].includes(sub)) {
    return { allowed: false, category: "unsupported_blocked", cmd, statusCode: 403, reason: "Only MEMORY USAGE/STATS/DOCTOR are permitted in CLI." };
  }

  if ((cmd === "LRANGE" || cmd === "ZRANGE" || cmd === "ZREVRANGE") && tokens.length >= 4) {
    const start = Number(tokens[2]);
    const stop = Number(tokens[3]);
    if (stop < 0 || (Number.isFinite(start) && Number.isFinite(stop) && (stop - start) > 200)) {
      return { allowed: false, category: "unsupported_blocked", cmd, statusCode: 400, reason: "Range must be bounded (non-negative stop, max 200 items per query)." };
    }
  }

  if (READ_ONLY_SAFE.has(cmd)) {
    return { allowed: true, category: "read_only_safe", cmd, requiresConfirmation: false, requiresStepUp: false };
  }
  if (CONTROLLED_MUTATION.has(cmd)) {
    return { allowed: true, category: "controlled_mutation", cmd, requiresConfirmation: false, requiresStepUp: false };
  }
  if (RESTRICTED_DESTRUCTIVE.has(cmd)) {
    const needsStepUp = cmd === "FLUSHDB";
    if (!o.confirmDestructive) {
      return {
        allowed: false,
        category: "restricted_destructive",
        cmd,
        statusCode: 409,
        requiresConfirmation: true,
        requiresStepUp: needsStepUp,
        reason: "Destructive command '" + cmd + "' requires explicit confirmation."
      };
    }
    if (needsStepUp && String(o.confirmPhrase || "").trim() !== "FLUSHDB") {
      return {
        allowed: false,
        category: "restricted_destructive",
        cmd,
        statusCode: 409,
        requiresConfirmation: true,
        requiresStepUp: true,
        reason: "FLUSHDB requires confirmPhrase='FLUSHDB'."
      };
    }
    return { allowed: true, category: "restricted_destructive", cmd, requiresConfirmation: true, requiresStepUp: needsStepUp };
  }

  return { allowed: false, category: "unsupported_blocked", cmd, statusCode: 403, reason: "Command '" + cmd + "' is not in the approved Admin Command Policy." };
}

function validateConfigPatch(input) {
  const src = input || {};
  const patch = {};
  if (src.maxmemory !== undefined && String(src.maxmemory).trim() !== "") {
    const mm = String(src.maxmemory).trim().toLowerCase();
    if (!/^\d+(mb|gb|m|g|kb|k)$/.test(mm)) {
      return { ok: false, error: "Invalid maxmemory format (expected e.g. 256mb, 512mb, 1gb)." };
    }
    patch.maxmemory = mm;
  }
  if (src.policy !== undefined && String(src.policy).trim() !== "") {
    const pol = String(src.policy).trim();
    if (!ALLOWED_EVICTION_POLICIES.has(pol)) {
      return { ok: false, error: "Invalid eviction policy. Allowed: " + Array.from(ALLOWED_EVICTION_POLICIES).join(", ") };
    }
    patch.policy = pol;
  }
  if (!Object.keys(patch).length) return { ok: false, error: "Provide at least maxmemory or policy." };
  return { ok: true, patch };
}

module.exports = {
  READ_ONLY_SAFE,
  CONTROLLED_MUTATION,
  RESTRICTED_DESTRUCTIVE,
  UNSUPPORTED_BLOCKED,
  ALLOWED_EVICTION_POLICIES,
  tokenizeAdminCli,
  evaluateAdminCommandPolicy,
  validateConfigPatch
};
