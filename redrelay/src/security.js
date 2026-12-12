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

module.exports = {
  READ_CMDS,
  WRITE_CMDS,
  DELETE_CMDS,
  DENIED_CMDS,
  isCommandAllowed,
  areAllArgsPrimitives,
  isWriteOrDelete,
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
