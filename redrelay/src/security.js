"use strict";

const fs = require("fs");
const { AUDIT_LOG_FILE, ensureDirs, formatIstTimestamp } = require("./config");

const READ_CMDS = new Set([
  "GET", "MGET", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN",
  "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SISMEMBER", "SCARD",
  "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE",
  "EXISTS", "TTL", "PTTL", "TYPE", "STRLEN", "SCAN", "HSCAN", "SSCAN", "ZSCAN",
  "PING", "DBSIZE", "ECHO"
]);

const WRITE_CMDS = new Set([
  "SET", "SETEX", "PSETEX", "SETNX", "MSET", "MSETNX", "HSET", "HMSET", "HSETNX",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PERSIST",
  "LPUSH", "RPUSH", "LSET", "LTRIM", "SADD", "ZADD", "ZINCRBY", "APPEND", "RENAME", "RENAMENX",
  "GETSET", "GETDEL", "SETRANGE", "COPY", "HINCRBY", "HINCRBYFLOAT", "PFADD", "XADD"
]);

const DELETE_CMDS = new Set([
  "DEL", "UNLINK", "HDEL", "LPOP", "RPOP", "LREM", "SREM", "SPOP",
  "ZREM", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "XDEL"
]);

const DENIED_CMDS = new Set([
  "FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "EVAL", "EVALSHA", "SCRIPT",
  "DEBUG", "CLIENT", "ACL", "SLAVEOF", "REPLICAOF", "SAVE", "BGSAVE",
  "BGREWRITEAOF", "MIGRATE", "MODULE", "RESTORE", "SWAPDB", "KEYS"
]);

const CLI_EXTRA_ALLOWED = new Set([
  "INFO", "SLOWLOG", "TIME", "MEMORY", "OBJECT", "RANDOMKEY", "LASTSAVE"
]);

function isCommandAllowed(cmdUpper, role, isConsoleCli) {
  if (isConsoleCli && CLI_EXTRA_ALLOWED.has(cmdUpper)) return true;
  if (DENIED_CMDS.has(cmdUpper)) return false;
  if (READ_CMDS.has(cmdUpper)) return true;
  if (role === "readonly") return false;
  return WRITE_CMDS.has(cmdUpper) || DELETE_CMDS.has(cmdUpper);
}

function areAllArgsPrimitives(cmdArr) {
  if (!Array.isArray(cmdArr) || !cmdArr.length) return false;
  for (let i = 0; i < cmdArr.length; i++) {
    const t = typeof cmdArr[i];
    if (t !== "string" && t !== "number") return false;
    if (t === "number" && !Number.isFinite(cmdArr[i])) return false;
  }
  return true;
}

function isWriteOrDelete(cmdUpper) {
  return WRITE_CMDS.has(cmdUpper) || DELETE_CMDS.has(cmdUpper);
}

// Asynchronous non-blocking audit logger
const MAX_AUDIT_BYTES = 5 * 1024 * 1024;
const MAX_RING = 300;
const recentAuditRing = [];
let auditStream = null;
let auditBytes = 0;
let auditListener = null;
let auditPushWinStart = 0;
let auditPushCount = 0;

function initAudit(onLine) {
  ensureDirs();
  auditListener = typeof onLine === "function" ? onLine : null;
  try {
    if (fs.existsSync(AUDIT_LOG_FILE)) {
      auditBytes = fs.statSync(AUDIT_LOG_FILE).size;
      const lines = fs.readFileSync(AUDIT_LOG_FILE, "utf8").trim().split(/\r?\n/).filter(Boolean);
      for (const l of lines.slice(-80)) recentAuditRing.push(l);
    }
  } catch {}
  auditStream = fs.createWriteStream(AUDIT_LOG_FILE, { flags: "a" });
  auditStream.on("error", () => { try { auditStream.destroy(); } catch {} auditStream = null; });
}

function writeAudit(line) {
  setImmediate(() => {
    recentAuditRing.push(line);
    if (recentAuditRing.length > MAX_RING) recentAuditRing.shift();
    if (auditListener) {
      const now = Date.now();
      if (now - auditPushWinStart > 1000) { auditPushWinStart = now; auditPushCount = 0; }
      if (auditPushCount < 15) { auditPushCount++; try { auditListener(line); } catch {} }
    }
    const bytes = Buffer.byteLength(line + "\n", "utf8");
    auditBytes += bytes;
    if (auditBytes > MAX_AUDIT_BYTES && auditStream) {
      try {
        auditStream.end();
        if (fs.existsSync(AUDIT_LOG_FILE)) fs.renameSync(AUDIT_LOG_FILE, AUDIT_LOG_FILE + ".prev");
        auditStream = fs.createWriteStream(AUDIT_LOG_FILE, { flags: "a" });
        auditStream.on("error", () => { try { auditStream.destroy(); } catch {} auditStream = null; });
        auditBytes = bytes;
      } catch {}
    }
    if (auditStream && !auditStream.destroyed) {
      try { auditStream.write(line + "\n"); } catch {}
    }
  });
}

function logCommandAudit(cfg, sourceTag, db, cmdUpper, args, result, durationMs, err) {
  const ts = formatIstTimestamp();
  const key = args && args[0] !== undefined ? String(args[0]).slice(0, 80) : "-";
  if (err) {
    writeAudit("[" + ts + "] ERROR    | src=" + sourceTag + " | DB:" + db + " | " + cmdUpper + " " + key + " | " + durationMs + "ms | " + err.message);
    return;
  }
  if (DELETE_CMDS.has(cmdUpper)) {
    if (cfg.auditLogWrites !== false) {
      writeAudit("[" + ts + "] DELETE   | src=" + sourceTag + " | DB:" + db + " | " + cmdUpper + " " + key + " | " + durationMs + "ms");
    }
    return;
  }
  if (WRITE_CMDS.has(cmdUpper)) {
    if (cfg.auditLogWrites !== false) {
      const sz = args && args[1] !== undefined ? Buffer.byteLength(String(args[1]), "utf8") : 0;
      writeAudit("[" + ts + "] WRITE_IN | src=" + sourceTag + " | DB:" + db + " | " + cmdUpper + " " + key + " | " + sz + "B | " + durationMs + "ms");
    }
    return;
  }
  if (cfg.auditLogReads === true && cmdUpper !== "PING") {
    const hit = result !== null && result !== undefined ? "HIT" : "MISS";
    writeAudit("[" + ts + "] READ_OUT | src=" + sourceTag + " | DB:" + db + " | " + cmdUpper + " " + key + " | " + hit + " | " + durationMs + "ms");
  }
}

function getAuditRing() {
  return recentAuditRing.slice().reverse();
}

function clearAuditRing() {
  recentAuditRing.length = 0;
}

// ============================================================================
// P0-1 FIXED: Strict Slot-Reserving Bounded Concurrency + Independent Thermal Guard
// ============================================================================
const guardState = {
  mode: "performance",
  maxConcurrentOps: 64,
  maxQueueDepth: 128,
  activeOps: 0,
  queuedOps: 0,
  rejected429: 0,
  cancelledOps: 0,
  tempC: null,
  override: "auto",
  // Independent hard safety cutoff: NEVER bypassed by manual performance override!
  hardThermalCutoffC: 46
};

const waitQueue = [];
const MAX_QUEUE_SIZE = 128;

function updateGuardPolicy(mode, tempC, override, hardCutoffC) {
  guardState.mode = mode;
  guardState.tempC = tempC;
  guardState.override = override || "auto";
  if (typeof hardCutoffC === "number" && hardCutoffC > 30) {
    guardState.hardThermalCutoffC = hardCutoffC;
  }
  // Redis is single-threaded: keep pipelined concurrency healthy (64) and bound queue depth under thermal pressure
  guardState.maxConcurrentOps = 64;
  guardState.maxQueueDepth =
    mode === "thermal_throttle" ? 32 :
    mode === "charging_eco" ? 64 : MAX_QUEUE_SIZE;
  drainQueue();
}

function setMaxConcurrentOpsForTest(limit) {
  guardState.maxConcurrentOps = Math.max(1, Number(limit || 1));
  drainQueue();
}

function resetGuardForTest() {
  while (waitQueue.length) {
    const e = waitQueue.shift();
    if (e && !e.settled) {
      e.settled = true;
      if (e.timer) clearTimeout(e.timer);
      e.reject(Object.assign(new Error("Guard reset"), { statusCode: 503 }));
    }
  }
  guardState.activeOps = 0;
  guardState.queuedOps = 0;
  guardState.rejected429 = 0;
  guardState.cancelledOps = 0;
  guardState.tempC = null;
  guardState.override = "auto";
  guardState.mode = "performance";
  guardState.maxConcurrentOps = 64;
  guardState.maxQueueDepth = 128;
  guardState.hardThermalCutoffC = 46;
}

function detachWaiter(entry) {
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
}

function drainQueue() {
  // CRITICAL P0-1 FIX: Reserve slot by incrementing activeOps synchronously BEFORE calling entry.resolve()!
  while (waitQueue.length > 0 && guardState.activeOps < guardState.maxConcurrentOps) {
    const entry = waitQueue.shift();
    if (!entry || entry.settled) continue;

    detachWaiter(entry);
    guardState.queuedOps = Math.max(0, guardState.queuedOps - 1);

    // Reject expired or aborted entries without wasting a slot
    if (entry.signal && entry.signal.aborted) {
      entry.settled = true;
      guardState.cancelledOps++;
      entry.reject(Object.assign(new Error("Request cancelled while queued"), { statusCode: 499 }));
      continue;
    }
    if (entry.deadlineMs && Date.now() >= entry.deadlineMs) {
      entry.settled = true;
      guardState.cancelledOps++;
      entry.reject(Object.assign(new Error("Request deadline exceeded in queue"), { statusCode: 504 }));
      continue;
    }

    // Reserve concurrency slot synchronously right here!
    guardState.activeOps++;
    entry.settled = true;
    entry.resolve(true);
  }
}

async function runWithGuard(fn, optionsOrIsWrite) {
  const opts = typeof optionsOrIsWrite === "boolean"
    ? { isWrite: optionsOrIsWrite }
    : (optionsOrIsWrite || {});

  const isWrite = Boolean(opts.isWrite);
  const signal = opts.signal || null;
  const deadlineMs = opts.deadlineMs ? Number(opts.deadlineMs) : null;
  const onState = typeof opts.onState === "function" ? opts.onState : null;

  if (signal && signal.aborted) {
    guardState.cancelledOps++;
    throw Object.assign(new Error("Request cancelled before execution"), { statusCode: 499 });
  }

  // Enforce deadline EVEN when queue has free capacity!
  if (deadlineMs && Date.now() >= deadlineMs) {
    guardState.cancelledOps++;
    throw Object.assign(new Error("Request deadline already exceeded"), { statusCode: 504 });
  }

  // Independent hard thermal safety cutoff: NEVER bypassed by manual performance override!
  if (guardState.tempC !== null && isWrite && guardState.tempC >= guardState.hardThermalCutoffC) {
    guardState.rejected429++;
    throw Object.assign(
      new Error("Hard thermal safety cutoff (>=" + guardState.hardThermalCutoffC + "C): writes paused to protect device"),
      { statusCode: 503 }
    );
  }

  let slotAcquired = false;

  if (guardState.activeOps < guardState.maxConcurrentOps) {
    // Acquire slot immediately and synchronously
    guardState.activeOps++;
    slotAcquired = true;
  } else {
    if (waitQueue.length >= (guardState.maxQueueDepth || MAX_QUEUE_SIZE)) {
      guardState.rejected429++;
      throw Object.assign(new Error("Node busy: concurrency queue full"), { statusCode: 429 });
    }
    if (onState) onState("queued");

    slotAcquired = await new Promise((resolve, reject) => {
      const entry = { resolve, reject, settled: false, timer: null, signal, onAbort: null, deadlineMs };

      const failWait = (err) => {
        if (entry.settled) return;
        entry.settled = true;
        detachWaiter(entry);
        const idx = waitQueue.indexOf(entry);
        if (idx >= 0) {
          waitQueue.splice(idx, 1);
          guardState.queuedOps = Math.max(0, guardState.queuedOps - 1);
        }
        guardState.cancelledOps++;
        reject(err);
      };

      if (signal) {
        entry.onAbort = () => failWait(Object.assign(new Error("Request cancelled while queued"), { statusCode: 499 }));
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      if (deadlineMs) {
        const remaining = deadlineMs - Date.now();
        if (remaining <= 0) {
          return failWait(Object.assign(new Error("Request deadline exceeded in queue"), { statusCode: 504 }));
        }
        entry.timer = setTimeout(() => {
          failWait(Object.assign(new Error("Request deadline exceeded in queue"), { statusCode: 504 }));
        }, remaining);
      }

      guardState.queuedOps++;
      waitQueue.push(entry);
    });
  }

  try {
    // Re-verify abort/deadline after slot reservation before starting Redis execution
    if (signal && signal.aborted) {
      guardState.cancelledOps++;
      throw Object.assign(new Error("Request cancelled before Redis execution"), { statusCode: 499 });
    }
    if (deadlineMs && Date.now() >= deadlineMs) {
      guardState.cancelledOps++;
      throw Object.assign(new Error("Request deadline exceeded before execution"), { statusCode: 504 });
    }
    if (onState) onState("executing");
    const result = await fn();
    if (onState) onState("committed");
    return result;
  } finally {
    if (slotAcquired) {
      guardState.activeOps = Math.max(0, guardState.activeOps - 1);
      drainQueue();
    }
  }
}

// ============================================================================
// Per-Peer Direct Transport Validation (DB, keyPrefix incl. multi-key & SCAN,
// command safety, and token-bucket rate limiting)
// ============================================================================
const PEER_ZERO_KEY_CMDS = new Set(["PING", "ECHO", "DBSIZE", "TIME"]);
const PEER_ALL_ARGS_ARE_KEYS = new Set(["MGET", "DEL", "UNLINK", "EXISTS", "TOUCH", "WATCH", "SDIFF", "SINTER", "SUNION"]);
const PEER_ALTERNATING_KV_CMDS = new Set(["MSET", "MSETNX"]);
const PEER_TWO_KEY_CMDS = new Set(["RENAME", "RENAMENX", "COPY", "SMOVE", "LMOVE", "RPOPLPUSH"]);
const PEER_SINGLE_KEY_CMDS = new Set([
  "GET", "GETDEL", "GETEX", "SET", "SETEX", "PSETEX", "SETNX", "GETSET", "SETRANGE", "SETBIT", "APPEND", "STRLEN",
  "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT", "PERSIST", "TTL", "PTTL", "TYPE",
  "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN", "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT", "HSCAN",
  "LPUSH", "RPUSH", "LPOP", "RPOP", "LRANGE", "LLEN", "LINDEX", "LSET", "LTRIM", "LREM",
  "SADD", "SREM", "SPOP", "SMEMBERS", "SISMEMBER", "SCARD", "SSCAN",
  "ZADD", "ZREM", "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "ZSCAN",
  "PFADD", "XADD", "XDEL"
]);

const MAX_PEER_RANGE_ELEMENTS = 1000;
const MAX_PEER_MULTI_KEYS = 100;
const MAX_PEER_SCAN_COUNT = 500;

function isValidRedisCommandArray(cmdArr) {
  return areAllArgsPrimitives(cmdArr)
    && typeof cmdArr[0] === "string"
    && cmdArr[0].trim().length > 0;
}

function keyMatchesPrefixStrict(keyRaw, prefixRaw) {
  if (typeof keyRaw !== "string" && typeof keyRaw !== "number") return false;
  const key = String(keyRaw);
  const prefix = String(prefixRaw || "");
  if (!prefix) return true;
  if (/[:_\-/]$/.test(prefix)) return key.startsWith(prefix);
  if (key === prefix) return true;
  if (!key.startsWith(prefix)) return false;
  return /[:_\-/]/.test(key.charAt(prefix.length));
}

function extractCommandKeys(cmdArr) {
  if (!isValidRedisCommandArray(cmdArr) || cmdArr.length < 2) return [];
  const cu = String(cmdArr[0]).trim().toUpperCase();
  if (PEER_ALL_ARGS_ARE_KEYS.has(cu)) return cmdArr.slice(1).map(String);
  if (PEER_ALTERNATING_KV_CMDS.has(cu)) {
    const out = [];
    for (let i = 1; i < cmdArr.length; i += 2) out.push(String(cmdArr[i]));
    return out;
  }
  if (PEER_TWO_KEY_CMDS.has(cu)) {
    return cmdArr.length >= 3 ? [String(cmdArr[1]), String(cmdArr[2])] : [String(cmdArr[1])];
  }
  if (cu === "BITOP") return cmdArr.slice(2).map(String);
  if (PEER_SINGLE_KEY_CMDS.has(cu)) return [String(cmdArr[1])];
  return [];
}

function checkScanPrefixScope(cmdArr, prefix) {
  let matchPattern = null;
  for (let i = 2; i < cmdArr.length; i++) {
    if (String(cmdArr[i]).toUpperCase() === "MATCH" && i + 1 < cmdArr.length) {
      matchPattern = String(cmdArr[i + 1]);
      break;
    }
  }
  if (!matchPattern || !keyMatchesPrefixStrict(matchPattern, prefix)) return false;
  return !/[*?\[\]\\]/.test(matchPattern.slice(0, prefix.length));
}

function checkPeerKeyPrefix(keyPrefix, cmdArr) {
  if (!isValidRedisCommandArray(cmdArr)) return false;
  const prefix = String(keyPrefix || "");
  if (!prefix) return true;
  const cu = String(cmdArr[0]).trim().toUpperCase();
  if (PEER_ZERO_KEY_CMDS.has(cu)) return true;
  if (cu === "SCAN") return checkScanPrefixScope(cmdArr, prefix);
  if (PEER_ALL_ARGS_ARE_KEYS.has(cu)) {
    if (cmdArr.length < 2) return false;
    for (let i = 1; i < cmdArr.length; i++) {
      if (!keyMatchesPrefixStrict(cmdArr[i], prefix)) return false;
    }
    return true;
  }
  if (PEER_ALTERNATING_KV_CMDS.has(cu)) {
    if (cmdArr.length < 3 || (cmdArr.length - 1) % 2 !== 0) return false;
    for (let i = 1; i < cmdArr.length; i += 2) {
      if (!keyMatchesPrefixStrict(cmdArr[i], prefix)) return false;
    }
    return true;
  }
  if (PEER_TWO_KEY_CMDS.has(cu)) {
    return cmdArr.length >= 3 && keyMatchesPrefixStrict(cmdArr[1], prefix) && keyMatchesPrefixStrict(cmdArr[2], prefix);
  }
  if (PEER_SINGLE_KEY_CMDS.has(cu)) {
    return cmdArr.length >= 2 && keyMatchesPrefixStrict(cmdArr[1], prefix);
  }
  return false;
}

function checkPeerRangeSafety(cmdArr) {
  const cu = String(cmdArr[0]).trim().toUpperCase();
  if ((cu === "LRANGE" || cu === "ZRANGE" || cu === "ZREVRANGE") && cmdArr.length >= 4) {
    const start = Number(cmdArr[2]), stop = Number(cmdArr[3]);
    if (!Number.isFinite(start) || !Number.isFinite(stop)) return { ok: false, code: 400, error: cu + " start/stop must be numeric" };
    if ((start >= 0 && stop < 0) || (start < 0 && stop >= 0)) return { ok: false, code: 400, error: cu + " unbounded negative range is blocked" };
    if ((stop - start + 1) > MAX_PEER_RANGE_ELEMENTS) return { ok: false, code: 400, error: cu + " range exceeds max " + MAX_PEER_RANGE_ELEMENTS };
  }
  if (PEER_ALL_ARGS_ARE_KEYS.has(cu) && (cmdArr.length - 1) > MAX_PEER_MULTI_KEYS) {
    return { ok: false, code: 400, error: cu + " exceeds max " + MAX_PEER_MULTI_KEYS + " keys" };
  }
  if (cu === "SCAN" || cu === "HSCAN" || cu === "SSCAN" || cu === "ZSCAN") {
    for (let i = 2; i < cmdArr.length - 1; i++) {
      if (String(cmdArr[i]).toUpperCase() === "COUNT") {
        const cnt = Number(cmdArr[i + 1]);
        if (!Number.isFinite(cnt) || cnt < 1 || cnt > MAX_PEER_SCAN_COUNT) {
          return { ok: false, code: 400, error: cu + " COUNT must be between 1 and " + MAX_PEER_SCAN_COUNT };
        }
      }
    }
  }
  if (cu === "ZRANGEBYSCORE") {
    let limitCount = null;
    for (let i = 4; i < cmdArr.length - 2; i++) {
      if (String(cmdArr[i]).toUpperCase() === "LIMIT") { limitCount = Number(cmdArr[i + 2]); break; }
    }
    if (limitCount === null || !Number.isFinite(limitCount) || limitCount < 0 || limitCount > MAX_PEER_RANGE_ELEMENTS) {
      return { ok: false, code: 400, error: "ZRANGEBYSCORE requires LIMIT offset count (max " + MAX_PEER_RANGE_ELEMENTS + ")" };
    }
  }
  return { ok: true };
}

function createPeerRateLimiter(rateLimitPerMin) {
  const rate = Math.max(60, Number(rateLimitPerMin || 3000));
  const refillPerMs = rate / 60000;
  const capacity = Math.max(200, Math.min(2000, Math.ceil(rate / 6)));
  let tokens = capacity;
  let lastRefillMs = Date.now();

  return {
    rateLimitPerMin: rate,
    capacity,
    allow(cost) {
      const charge = Math.max(1, Math.min(10000, Math.floor(Number(cost) || 1)));
      const now = Date.now();
      const elapsed = Math.max(0, now - lastRefillMs);
      tokens = Math.min(capacity, tokens + elapsed * refillPerMs);
      lastRefillMs = now;
      if (tokens >= charge) {
        tokens -= charge;
        return true;
      }
      return false;
    },
    getRemaining() {
      const now = Date.now();
      return Math.min(capacity, tokens + Math.max(0, now - lastRefillMs) * refillPerMs);
    }
  };
}

function validatePeerDb(peerCtx, dbRaw) {
  const allowed = Array.isArray(peerCtx && peerCtx.allowedDbs) ? peerCtx.allowedDbs : [];
  if (dbRaw === undefined || dbRaw === null) {
    return allowed.length ? { ok: true, db: allowed[0] } : { ok: false, code: 403, error: "No allowed DBs in peer grant" };
  }
  if (typeof dbRaw === "boolean" || (typeof dbRaw === "string" && !/^\d+$/.test(dbRaw.trim()))) {
    return { ok: false, code: 400, error: "db must be an integer between 0 and 31" };
  }
  const dbNum = Number(dbRaw);
  if (!Number.isInteger(dbNum) || dbNum < 0 || dbNum > 31) {
    return { ok: false, code: 400, error: "db must be an integer between 0 and 31" };
  }
  if (!allowed.includes(dbNum)) {
    return { ok: false, code: 403, error: "Peer session is not allowed to access DB " + dbNum };
  }
  return { ok: true, db: dbNum };
}

function validatePeerCommand(peerCtx, dbRaw, cmdArr) {
  const dbCheck = validatePeerDb(peerCtx, dbRaw);
  if (!dbCheck.ok) return dbCheck;
  if (!isValidRedisCommandArray(cmdArr)) {
    return { ok: false, code: 400, error: "Command must be a non-empty array of plain strings or finite numbers" };
  }
  const cmdUpper = String(cmdArr[0]).trim().toUpperCase();
  const role = peerCtx && peerCtx.role === "readonly" ? "readonly" : "readwrite";
  if (!isCommandAllowed(cmdUpper, role, false)) {
    return { ok: false, code: 403, error: "Command '" + cmdUpper + "' is not allowed for peer role '" + role + "'" };
  }
  const keys = extractCommandKeys(cmdArr);
  for (const k of keys) {
    if (k.startsWith("__rr_bop:") || k.startsWith("__rr_internal:")) {
      return { ok: false, code: 403, error: "Key prefix '__rr_bop:' / '__rr_internal:' is reserved" };
    }
  }
  if (!checkPeerKeyPrefix(peerCtx && peerCtx.keyPrefix, cmdArr)) {
    return { ok: false, code: 403, error: "Command violates peer keyPrefix policy" };
  }
  const rangeCheck = checkPeerRangeSafety(cmdArr);
  if (!rangeCheck.ok) return rangeCheck;
  return { ok: true, db: dbCheck.db, cmdUpper };
}

function validatePeerPipeline(peerCtx, dbRaw, commands, maxPipelineSize) {
  const dbCheck = validatePeerDb(peerCtx, dbRaw);
  if (!dbCheck.ok) return dbCheck;
  const maxSize = Math.max(1, Number(maxPipelineSize || 100));
  if (!Array.isArray(commands) || !commands.length) {
    return { ok: false, code: 400, error: "Pipeline array required" };
  }
  if (commands.length > maxSize) {
    return { ok: false, code: 400, error: "Pipeline exceeds max " + maxSize + " commands" };
  }
  for (const item of commands) {
    const check = validatePeerCommand(peerCtx, dbCheck.db, item);
    if (!check.ok) return check;
  }
  return { ok: true, db: dbCheck.db, count: commands.length };
}

module.exports = {
  READ_CMDS,
  WRITE_CMDS,
  DELETE_CMDS,
  DENIED_CMDS,
  isCommandAllowed,
  areAllArgsPrimitives,
  isValidRedisCommandArray,
  isWriteOrDelete,
  keyMatchesPrefixStrict,
  extractCommandKeys,
  checkScanPrefixScope,
  checkPeerKeyPrefix,
  checkPeerRangeSafety,
  createPeerRateLimiter,
  validatePeerDb,
  validatePeerCommand,
  validatePeerPipeline,
  initAudit,
  writeAudit,
  logCommandAudit,
  getAuditRing,
  clearAuditRing,
  guardState,
  updateGuardPolicy,
  setMaxConcurrentOpsForTest,
  resetGuardForTest,
  runWithGuard
};
