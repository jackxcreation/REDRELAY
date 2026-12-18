"use strict";

const { performance } = require("perf_hooks");
const { SystemConfig, AuditLog } = require("./models");
const { randomHex } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { sendToNode } = require("./relay");

const CLI_COMMAND_CATALOG = [
  // Diagnostics & Server Info (Console CLI allowed)
  { cmd: "PING", group: "DIAG", risk: "safe", syntax: "PING [message]", complexity: "O(1)", desc: "Test live round-trip connection to Redis" },
  { cmd: "DBSIZE", group: "DIAG", risk: "safe", syntax: "DBSIZE", complexity: "O(1)", desc: "Return total key count in the active DB" },
  { cmd: "INFO", group: "DIAG", risk: "safe", syntax: "INFO [memory|stats|server|clients|keyspace|persistence]", complexity: "O(1)", desc: "Inspect structured Redis server telemetry" },
  { cmd: "SLOWLOG", group: "DIAG", risk: "safe", syntax: "SLOWLOG GET [count] | SLOWLOG LEN", complexity: "O(N)", desc: "Read slow execution log via rr_admin" },
  { cmd: "LASTSAVE", group: "DIAG", risk: "safe", syntax: "LASTSAVE", complexity: "O(1)", desc: "UNIX timestamp of last successful RDB save" },
  { cmd: "TIME", group: "DIAG", risk: "safe", syntax: "TIME", complexity: "O(1)", desc: "Current Redis server UNIX time & microseconds" },
  { cmd: "MEMORY", group: "DIAG", risk: "safe", syntax: "MEMORY USAGE key | MEMORY STATS", complexity: "O(1)", desc: "Inspect key or allocator memory footprint" },
  { cmd: "OBJECT", group: "DIAG", risk: "safe", syntax: "OBJECT ENCODING key | OBJECT IDLETIME key", complexity: "O(1)", desc: "Inspect internal Redis object encoding" },
  { cmd: "RANDOMKEY", group: "DIAG", risk: "safe", syntax: "RANDOMKEY", complexity: "O(1)", desc: "Pick a random key from the active database" },
  { cmd: "ECHO", group: "DIAG", risk: "safe", syntax: "ECHO message", complexity: "O(1)", desc: "Echo the given string back from Redis" },

  // Strings & Counters
  { cmd: "GET", group: "STRING", risk: "safe", syntax: "GET key", complexity: "O(1)", desc: "Get string value of a key" },
  { cmd: "MGET", group: "STRING", risk: "safe", syntax: "MGET key [key ...]", complexity: "O(N)", desc: "Batch read up to 100 string keys" },
  { cmd: "SET", group: "STRING", risk: "write", syntax: "SET key value [EX sec | PX ms] [NX | XX]", complexity: "O(1)", desc: "Set string value with optional TTL & guard" },
  { cmd: "SETEX", group: "STRING", risk: "write", syntax: "SETEX key seconds value", complexity: "O(1)", desc: "Set value and expiration in seconds" },
  { cmd: "SETNX", group: "STRING", risk: "write", syntax: "SETNX key value", complexity: "O(1)", desc: "Set value only if key does not exist" },
  { cmd: "MSET", group: "STRING", risk: "write", syntax: "MSET key val [key val ...]", complexity: "O(N)", desc: "Atomically set multiple string keys" },
  { cmd: "INCR", group: "STRING", risk: "write", syntax: "INCR key", complexity: "O(1)", desc: "Atomically increment integer key by 1" },
  { cmd: "INCRBY", group: "STRING", risk: "write", syntax: "INCRBY key increment", complexity: "O(1)", desc: "Increment integer key by given amount" },
  { cmd: "DECR", group: "STRING", risk: "write", syntax: "DECR key", complexity: "O(1)", desc: "Atomically decrement integer key by 1" },
  { cmd: "DECRBY", group: "STRING", risk: "write", syntax: "DECRBY key decrement", complexity: "O(1)", desc: "Decrement integer key by given amount" },
  { cmd: "APPEND", group: "STRING", risk: "write", syntax: "APPEND key value", complexity: "O(1)", desc: "Append string to an existing key" },
  { cmd: "STRLEN", group: "STRING", risk: "safe", syntax: "STRLEN key", complexity: "O(1)", desc: "Get byte length of string value" },
  { cmd: "GETDEL", group: "STRING", risk: "destructive", syntax: "GETDEL key", complexity: "O(1)", desc: "Get value of key and delete it atomically" },

  // Keys & TTL
  { cmd: "SCAN", group: "KEY", risk: "safe", syntax: "SCAN cursor [MATCH pattern] [COUNT n]", complexity: "O(1)", desc: "Non-blocking incremental keyspace scan" },
  { cmd: "EXISTS", group: "KEY", risk: "safe", syntax: "EXISTS key [key ...]", complexity: "O(N)", desc: "Check if one or more keys exist" },
  { cmd: "TYPE", group: "KEY", risk: "safe", syntax: "TYPE key", complexity: "O(1)", desc: "Return data structure type of key" },
  { cmd: "TTL", group: "KEY", risk: "safe", syntax: "TTL key", complexity: "O(1)", desc: "Remaining time-to-live in seconds" },
  { cmd: "PTTL", group: "KEY", risk: "safe", syntax: "PTTL key", complexity: "O(1)", desc: "Remaining time-to-live in milliseconds" },
  { cmd: "EXPIRE", group: "KEY", risk: "write", syntax: "EXPIRE key seconds", complexity: "O(1)", desc: "Set key expiration timeout in seconds" },
  { cmd: "PERSIST", group: "KEY", risk: "write", syntax: "PERSIST key", complexity: "O(1)", desc: "Remove expiration and make key permanent" },
  { cmd: "RENAME", group: "KEY", risk: "write", syntax: "RENAME oldkey newkey", complexity: "O(1)", desc: "Rename a key (overwrites destination)" },
  { cmd: "RENAMENX", group: "KEY", risk: "write", syntax: "RENAMENX oldkey newkey", complexity: "O(1)", desc: "Rename key only if newkey does not exist" },
  { cmd: "COPY", group: "KEY", risk: "write", syntax: "COPY source destination [DB index] [REPLACE]", complexity: "O(N)", desc: "Duplicate key within or across DBs" },
  { cmd: "DEL", group: "KEY", risk: "destructive", syntax: "DEL key [key ...]", complexity: "O(N)", desc: "Synchronously delete one or more keys" },
  { cmd: "UNLINK", group: "KEY", risk: "destructive", syntax: "UNLINK key [key ...]", complexity: "O(1)", desc: "Non-blocking background delete of keys" },

  // Hashes
  { cmd: "HSET", group: "HASH", risk: "write", syntax: "HSET key field value [field value ...]", complexity: "O(1)", desc: "Set one or more fields inside a hash" },
  { cmd: "HGET", group: "HASH", risk: "safe", syntax: "HGET key field", complexity: "O(1)", desc: "Read a single field from a hash" },
  { cmd: "HMGET", group: "HASH", risk: "safe", syntax: "HMGET key field [field ...]", complexity: "O(N)", desc: "Read multiple fields from a hash" },
  { cmd: "HGETALL", group: "HASH", risk: "safe", syntax: "HGETALL key", complexity: "O(N)", desc: "Return all fields and values of a hash" },
  { cmd: "HKEYS", group: "HASH", risk: "safe", syntax: "HKEYS key", complexity: "O(N)", desc: "List all field names in a hash" },
  { cmd: "HVALS", group: "HASH", risk: "safe", syntax: "HVALS key", complexity: "O(N)", desc: "List all values in a hash" },
  { cmd: "HLEN", group: "HASH", risk: "safe", syntax: "HLEN key", complexity: "O(1)", desc: "Count number of fields in a hash" },
  { cmd: "HEXISTS", group: "HASH", risk: "safe", syntax: "HEXISTS key field", complexity: "O(1)", desc: "Check if field exists in hash" },
  { cmd: "HINCRBY", group: "HASH", risk: "write", syntax: "HINCRBY key field increment", complexity: "O(1)", desc: "Increment integer field in a hash" },
  { cmd: "HDEL", group: "HASH", risk: "destructive", syntax: "HDEL key field [field ...]", complexity: "O(N)", desc: "Remove fields from a hash" },
  { cmd: "HSCAN", group: "HASH", risk: "safe", syntax: "HSCAN key cursor [MATCH pat] [COUNT n]", complexity: "O(1)", desc: "Incrementally iterate hash fields" },

  // Lists
  { cmd: "LPUSH", group: "LIST", risk: "write", syntax: "LPUSH key elem [elem ...]", complexity: "O(1)", desc: "Prepend elements to a list" },
  { cmd: "RPUSH", group: "LIST", risk: "write", syntax: "RPUSH key elem [elem ...]", complexity: "O(1)", desc: "Append elements to a list" },
  { cmd: "LPOP", group: "LIST", risk: "destructive", syntax: "LPOP key [count]", complexity: "O(1)", desc: "Remove and return first element(s)" },
  { cmd: "RPOP", group: "LIST", risk: "destructive", syntax: "RPOP key [count]", complexity: "O(1)", desc: "Remove and return last element(s)" },
  { cmd: "LRANGE", group: "LIST", risk: "safe", syntax: "LRANGE key start stop", complexity: "O(S+N)", desc: "Read slice of elements (bounded safely)" },
  { cmd: "LLEN", group: "LIST", risk: "safe", syntax: "LLEN key", complexity: "O(1)", desc: "Get length of a list" },
  { cmd: "LINDEX", group: "LIST", risk: "safe", syntax: "LINDEX key index", complexity: "O(N)", desc: "Read element at specific index" },
  { cmd: "LTRIM", group: "LIST", risk: "destructive", syntax: "LTRIM key start stop", complexity: "O(N)", desc: "Trim list to the specified range" },

  // Sets
  { cmd: "SADD", group: "SET", risk: "write", syntax: "SADD key member [member ...]", complexity: "O(1)", desc: "Add unique members to a set" },
  { cmd: "SMEMBERS", group: "SET", risk: "safe", syntax: "SMEMBERS key", complexity: "O(N)", desc: "Return all members of a set" },
  { cmd: "SISMEMBER", group: "SET", risk: "safe", syntax: "SISMEMBER key member", complexity: "O(1)", desc: "Check if member belongs to set" },
  { cmd: "SCARD", group: "SET", risk: "safe", syntax: "SCARD key", complexity: "O(1)", desc: "Count members in a set" },
  { cmd: "SREM", group: "SET", risk: "destructive", syntax: "SREM key member [member ...]", complexity: "O(N)", desc: "Remove members from a set" },
  { cmd: "SPOP", group: "SET", risk: "destructive", syntax: "SPOP key [count]", complexity: "O(1)", desc: "Pop random member(s) from a set" },

  // Sorted Sets & Streams
  { cmd: "ZADD", group: "ZSET", risk: "write", syntax: "ZADD key score member [score member ...]", complexity: "O(log N)", desc: "Add or update scored members in sorted set" },
  { cmd: "ZRANGE", group: "ZSET", risk: "safe", syntax: "ZRANGE key start stop [WITHSCORES]", complexity: "O(log N+M)", desc: "Return sorted set members by rank" },
  { cmd: "ZREVRANGE", group: "ZSET", risk: "safe", syntax: "ZREVRANGE key start stop [WITHSCORES]", complexity: "O(log N+M)", desc: "Return top scored members descending" },
  { cmd: "ZSCORE", group: "ZSET", risk: "safe", syntax: "ZSCORE key member", complexity: "O(1)", desc: "Get score of member in sorted set" },
  { cmd: "ZRANK", group: "ZSET", risk: "safe", syntax: "ZRANK key member", complexity: "O(log N)", desc: "Get 0-based rank of member" },
  { cmd: "ZCARD", group: "ZSET", risk: "safe", syntax: "ZCARD key", complexity: "O(1)", desc: "Count elements in sorted set" },
  { cmd: "ZINCRBY", group: "ZSET", risk: "write", syntax: "ZINCRBY key increment member", complexity: "O(log N)", desc: "Increment member score in sorted set" },
  { cmd: "ZREM", group: "ZSET", risk: "destructive", syntax: "ZREM key member [member ...]", complexity: "O(M log N)", desc: "Remove members from sorted set" },
  { cmd: "XADD", group: "STREAM", risk: "write", syntax: "XADD key * field value [field value ...]", complexity: "O(1)", desc: "Append entry to a Redis Stream" },
  { cmd: "PFADD", group: "HLL", risk: "write", syntax: "PFADD key elem [elem ...]", complexity: "O(1)", desc: "Add elements to HyperLogLog sketch" }
];

const BLOCKED_CLI_CMDS = [
  "FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "EVAL", "EVALSHA",
  "SCRIPT", "DEBUG", "CLIENT", "ACL", "SLAVEOF", "REPLICAOF",
  "SAVE", "BGSAVE", "BGREWRITEAOF", "MIGRATE", "MODULE", "RESTORE", "SWAPDB", "KEYS"
];

const BUILTIN_MACROS = [
  {
    id: "builtin_health",
    name: "Quick Health & Keyspace Check",
    mode: "pipeline",
    atomic: false,
    db: 0,
    builtin: true,
    tags: ["diag", "read"],
    code: "PING\nDBSIZE\nLASTSAVE\nTIME\nSLOWLOG LEN"
  },
  {
    id: "builtin_memory",
    name: "Memory & Persistence Snapshot",
    mode: "single",
    atomic: false,
    db: 0,
    builtin: true,
    tags: ["memory", "diag"],
    code: "INFO memory"
  },
  {
    id: "builtin_scan",
    name: "Safe Keyspace Sample (25 keys)",
    mode: "single",
    atomic: false,
    db: 0,
    builtin: true,
    tags: ["scan", "read"],
    code: "SCAN 0 MATCH * COUNT 25"
  },
  {
    id: "builtin_atomic_demo",
    name: "Atomic MULTI/EXEC Counter Demo",
    mode: "pipeline",
    atomic: true,
    db: 0,
    builtin: true,
    tags: ["atomic", "write"],
    code: 'SET rr:cli:demo "ready" EX 120\nINCR rr:cli:hits\nEXPIRE rr:cli:hits 120\nGET rr:cli:demo\nGET rr:cli:hits'
  },
  {
    id: "builtin_slowlog",
    name: "Inspect Top 10 Slow Commands",
    mode: "single",
    atomic: false,
    db: 0,
    builtin: true,
    tags: ["perf", "diag"],
    code: "SLOWLOG GET 10"
  }
];

function tokenizeCliSafe(rawCmd) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(rawCmd || ""))) !== null) {
    tokens.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] !== undefined ? m[2] : m[3]);
  }
  return tokens;
}

function classifyCliCommand(cmdUpper) {
  const up = String(cmdUpper || "").trim().toUpperCase();
  if (!up) return { cmd: "", allowed: false, risk: "unknown", group: "UNKNOWN" };
  if (BLOCKED_CLI_CMDS.includes(up)) return { cmd: up, allowed: false, risk: "blocked", group: "BLOCKED" };
  const found = CLI_COMMAND_CATALOG.find((x) => x.cmd === up);
  if (found) return { cmd: up, allowed: true, risk: found.risk, group: found.group, syntax: found.syntax };
  return { cmd: up, allowed: true, risk: "write", group: "OTHER" };
}

function computeLatencyPercentiles(samples) {
  const sorted = (samples || []).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!sorted.length) return { count: 0, min: 0, avg: 0, p50: 0, p95: 0, max: 0 };
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
  const avg = Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2));
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    avg,
    p50: Number(pick(0.5).toFixed(2)),
    p95: Number(pick(0.95).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

function sanitizeSnippetInput(raw) {
  const b = (raw && typeof raw === "object") ? raw : {};
  const name = String(b.name || "").trim().slice(0, 60);
  const code = String(b.code || "").trim().slice(0, 4000);
  const mode = b.mode === "pipeline" ? "pipeline" : "single";
  const atomic = Boolean(b.atomic);
  const db = Math.max(0, Math.min(31, Number.isFinite(Number(b.db)) ? Math.round(Number(b.db)) : 0));
  const rawTags = Array.isArray(b.tags) ? b.tags : String(b.tags || "").split(",");
  const tags = Array.from(new Set(rawTags.map((t) => String(t).trim().toLowerCase().replace(/[^a-z0-9_-]/g, "")).filter(Boolean))).slice(0, 5);
  return { name, code, mode, atomic, db, tags };
}

function attachCliRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, extractClientIp } = deps;

  // 1. Full Allowed Command Catalog + Blocked Guardrail List
  app.get("/api/cli/catalog", requireAuth, (_req, res) => {
    res.json({
      ok: true,
      commands: CLI_COMMAND_CATALOG,
      blocked: BLOCKED_CLI_CMDS
    });
  });

  // 2. Enhanced CLI Execution with Optional Real Server-Side Read-Only Safe Guard + Full Stage Timings
  app.post("/api/nodes/:nodeId/cli/exec", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Math.max(0, Math.min(31, Number(req.body && req.body.db ? req.body.db : 0)));
      const readOnlyGuard = Boolean(req.body && req.body.readOnlyGuard);
      const rawCommand = String((req.body && req.body.command) || "").trim();
      const tokens = tokenizeCliSafe(rawCommand);
      if (!tokens.length) return res.status(400).json({ ok: false, error: "Empty command" });

      const meta = classifyCliCommand(tokens[0]);
      if (meta.risk === "blocked") {
        return res.status(403).json({ ok: false, error: "Command " + meta.cmd + " is blocked by RedRelay security policy (use Console UI controls instead)." });
      }
      if (readOnlyGuard && meta.risk !== "safe") {
        return res.status(403).json({ ok: false, error: "Safe Read-Only Mode blocked write/delete command: " + meta.cmd + ". Toggle Safe Mode off to execute mutations." });
      }

      const t0 = performance.now();
      const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "redis_cmd",
        correlationId: req.correlationId,
        db,
        cmd: tokens,
        role: readOnlyGuard ? "readonly" : "admin",
        isConsoleCli: true,
        sourceTag: "CONSOLE:" + req.user.username
      }, 10000);
      const totalMs = Number((performance.now() - t0).toFixed(2));
      const payloadBytes = Buffer.byteLength(typeof out.result === "string" ? out.result : JSON.stringify(out.result ?? null), "utf8");

      recordAuditLog({
        ownerId: req.user._id,
        nodeId: req.nodeDoc.nodeId,
        category: "CLI",
        action: "web_cli_cmd",
        level: meta.risk === "destructive" ? "warn" : "info",
        actor: req.user.username,
        ip: extractClientIp(req),
        correlationId: req.correlationId,
        message: "DB " + db + "> " + meta.cmd + (tokens[1] && !["AUTH", "CONFIG"].includes(meta.cmd) ? (" " + String(tokens[1]).slice(0, 48)) : "") + " (" + (out.ms || totalMs) + "ms)"
      });

      res.json({
        ok: true,
        db,
        command: rawCommand,
        cmdUpper: meta.cmd,
        risk: meta.risk,
        result: out.result,
        resultType: Array.isArray(out.result) ? "array" : (out.result === null ? "null" : typeof out.result),
        payloadBytes,
        ms: out.ms != null ? out.ms : totalMs,
        totalMs,
        timings: out.timings || null,
        readOnlyGuard
      });
    } catch (err) { safeError(res, err); }
  });

  // 3. Query Latency Micro-Benchmark (Runs a safe command 1..25 times & returns real P50/P95/Max + sparkline)
  app.post("/api/nodes/:nodeId/cli/bench", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Math.max(0, Math.min(31, Number(req.body && req.body.db ? req.body.db : 0)));
      const iterations = Math.max(1, Math.min(25, Math.round(Number((req.body && req.body.iterations) || 10))));
      const readOnlyGuard = req.body && typeof req.body.readOnlyGuard === "boolean" ? req.body.readOnlyGuard : true;
      const rawCommand = String((req.body && req.body.command) || "PING").trim();
      const tokens = tokenizeCliSafe(rawCommand);
      if (!tokens.length) return res.status(400).json({ ok: false, error: "Command required for benchmark" });

      const meta = classifyCliCommand(tokens[0]);
      if (meta.risk === "blocked") {
        return res.status(403).json({ ok: false, error: "Command " + meta.cmd + " is blocked by security policy" });
      }
      if (readOnlyGuard && meta.risk !== "safe") {
        return res.status(403).json({ ok: false, error: "Benchmark Safe Mode only allows read/diagnostic commands (disable Safe Mode to bench writes)." });
      }

      const rtts = [];
      const redisTimes = [];
      let failed = 0;
      let lastResult = null;

      for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        try {
          const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
            type: "redis_cmd",
            correlationId: req.correlationId,
            db,
            cmd: tokens,
            role: readOnlyGuard ? "readonly" : "admin",
            isConsoleCli: true,
            sourceTag: "CLI_BENCH:" + req.user.username
          }, 6000);
          rtts.push(Number((performance.now() - t0).toFixed(2)));
          if (out.timings && typeof out.timings.redis_ms === "number") redisTimes.push(out.timings.redis_ms);
          lastResult = out.result;
        } catch {
          failed++;
        }
      }

      res.json({
        ok: true,
        db,
        command: rawCommand,
        iterations,
        succeeded: rtts.length,
        failed,
        rtt: computeLatencyPercentiles(rtts),
        redis: computeLatencyPercentiles(redisTimes),
        samples: rtts,
        lastResult
      });
    } catch (err) { safeError(res, err, "CLI query benchmark failed"); }
  });

  // 4. Recent Cloud Command History (from MongoDB AuditLog)
  app.get("/api/nodes/:nodeId/cli/history", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const rows = await AuditLog.find({
        ownerId: req.user._id,
        nodeId: req.nodeDoc.nodeId,
        category: "CLI"
      }).sort({ timestamp: -1 }).limit(40).select("action level message timestamp correlationId").lean().catch(() => []);
      res.json({
        ok: true,
        history: rows.map((r) => ({
          id: String(r._id),
          action: r.action,
          level: r.level || "info",
          message: r.message,
          correlationId: r.correlationId || "",
          timestamp: r.timestamp
        }))
      });
    } catch (err) { safeError(res, err); }
  });

  // 5. Cloud-Synced Saved CLI Macros / Snippets (Built-in + User-Saved in MongoDB SystemConfig)
  app.get("/api/cli/snippets", requireAuth, async (req, res) => {
    try {
      const doc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: null, scope: "cli_snippets" }).lean().catch(() => null);
      const saved = (doc && doc.config && Array.isArray(doc.config.items)) ? doc.config.items : [];
      res.json({ ok: true, builtins: BUILTIN_MACROS, saved });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/cli/snippets", requireAuth, async (req, res) => {
    try {
      const clean = sanitizeSnippetInput(req.body);
      if (!clean.name) return res.status(400).json({ ok: false, error: "Macro name is required" });
      if (!clean.code) return res.status(400).json({ ok: false, error: "Command or pipeline script is required" });

      const doc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: null, scope: "cli_snippets" }).lean().catch(() => null);
      const prev = (doc && doc.config && Array.isArray(doc.config.items)) ? doc.config.items.slice() : [];
      if (prev.length >= 40) return res.status(400).json({ ok: false, error: "Maximum 40 saved macros reached. Delete an older macro first." });

      const item = {
        id: "mac_" + randomHex(6),
        ...clean,
        createdAt: new Date().toISOString()
      };
      prev.unshift(item);

      await SystemConfig.findOneAndUpdate(
        { ownerId: req.user._id, nodeId: null, scope: "cli_snippets" },
        { $set: { config: { items: prev }, updatedBy: req.user.username } },
        { upsert: true, returnDocument: "after" }
      );
      res.json({ ok: true, snippet: item, count: prev.length });
    } catch (err) { safeError(res, err, "Failed to save CLI macro"); }
  });

  app.delete("/api/cli/snippets/:snippetId", requireAuth, async (req, res) => {
    try {
      const sid = String(req.params.snippetId || "").trim();
      const doc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: null, scope: "cli_snippets" }).lean().catch(() => null);
      const prev = (doc && doc.config && Array.isArray(doc.config.items)) ? doc.config.items : [];
      const next = prev.filter((x) => x.id !== sid);
      if (next.length === prev.length) return res.status(404).json({ ok: false, error: "Saved macro not found" });

      await SystemConfig.findOneAndUpdate(
        { ownerId: req.user._id, nodeId: null, scope: "cli_snippets" },
        { $set: { config: { items: next }, updatedBy: req.user.username } },
        { upsert: true, returnDocument: "after" }
      );
      res.json({ ok: true, deleted: sid, count: next.length });
    } catch (err) { safeError(res, err); }
  });
}

module.exports = {
  CLI_COMMAND_CATALOG,
  BLOCKED_CLI_CMDS,
  BUILTIN_MACROS,
  tokenizeCliSafe,
  classifyCliCommand,
  computeLatencyPercentiles,
  sanitizeSnippetInput,
  attachCliRoutes
};
