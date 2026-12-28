"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { detectPlatform, detectRedisBackend, findNativeRedisBinary, installPortableWindowsRedis } = require("./platform");
const { performance } = require("perf_hooks");
const Redis = require("ioredis");
const {
  DATA_DIR, REDIS_LOG_FILE, REDIS_PID_FILE, REDIS_CONF_FILE, REDIS_SOCK_FILE, VALID_EVICTION_POLICIES,
  ensureDirs, saveConfig, verifyProcessIdentity
} = require("./config");
const {
  isCommandAllowed, areAllArgsPrimitives, isWriteOrDelete, DELETE_CMDS, runWithGuard, logCommandAudit, writeAudit
} = require("./security");
const { BackupManager } = require("./backup-manager");

const MAX_COLLECTION_PREVIEW = 500;
const MAX_PIPELINE_PAYLOAD_BYTES = 2 * 1024 * 1024;
const VALID_KEY_TYPES = new Set(["string", "hash", "list", "set", "zset"]);
const DEFAULT_EXPORT_MAX_KEYS = 200;
const DEFAULT_EXPORT_MAX_KEY_BYTES = 256 * 1024;
const DEFAULT_EXPORT_MAX_TOTAL_BYTES = 2 * 1024 * 1024;

class RedisManager {
  constructor(cfg, customClientFactory, customAdminClientFactory) {
    this.cfg = cfg;
    this.proc = null;
    this.clients = new Map();
    this.adminClients = new Map();
    this.aclUserActive = false;
    this.fencingDegraded = false;
    this._detectedRedisMajor = null;
    this.activeSnapshotExports = 0;
    this.customClientFactory = typeof customClientFactory === "function" ? customClientFactory : null;
    this.customAdminClientFactory = typeof customAdminClientFactory === "function" ? customAdminClientFactory : null;
    this.backupMgr = new BackupManager(cfg, this);
    this.backupWorker = null;
    this.commandFreq = new Map();
    this.stats = { totalCommands: 0, pipelines: 0, writes: 0, reads: 0, deletes: 0, errors: 0, totalRedisMs: 0 };
  }

  setBackupWorker(worker) {
    this.backupWorker = worker || null;
  }

  // Fire-and-forget async hook for BYO-MongoDB BackupWorker (0ms client RTT impact).
  _notifyBackupAfterWrite(dbNum, cmdUpper, args) {
    const bw = this.backupWorker;
    if (!bw || typeof bw.isEnabled !== "function" || !bw.isEnabled()) return;
    try {
      const cu = String(cmdUpper || "").toUpperCase();
      if (cu === "FLUSHDB") {
        bw.markFlushDb(dbNum);
        return;
      }
      if (cu === "DEL" || cu === "UNLINK") {
        for (const k of (args || [])) bw.markDeleted(dbNum, String(k));
        return;
      }
      if ((cu === "RENAME" || cu === "RENAMENX") && Array.isArray(args) && args.length >= 2) {
        bw.markDeleted(dbNum, String(args[0]));
        bw.markDirty(dbNum, String(args[1]));
        return;
      }
      if (cu === "COPY" && Array.isArray(args) && args.length >= 2) {
        bw.markDirty(dbNum, String(args[1]));
        return;
      }
      if (cu === "GETDEL" && Array.isArray(args) && args.length >= 1) {
        bw.markDeleted(dbNum, String(args[0]));
        return;
      }
      if (isWriteOrDelete(cu)) {
        const keys = this.extractRedisKeyArgs(cu, args);
        for (const k of keys) {
          if (k) bw.markDirty(dbNum, k);
        }
      }
    } catch {}
  }

  recordCommandFreq(cmdUpper) {
    this.commandFreq.set(cmdUpper, (this.commandFreq.get(cmdUpper) || 0) + 1);
    if (this.commandFreq.size > 100) this.commandFreq.delete(this.commandFreq.keys().next().value);
  }

  validateDb(db) {
    const isCluster = Boolean(this.cfg && this.cfg.isCluster);
    const rawCount = isCluster ? 1 : Number((this.cfg && this.cfg.configuredDbCount) || 32);
    const maxDb = Math.max(0, Math.min(31, (Number.isFinite(rawCount) && rawCount >= 1 ? Math.floor(rawCount) : 32) - 1));
    const dbNum = Number(db === undefined || db === null ? 0 : db);
    if (!Number.isInteger(dbNum) || dbNum < 0 || dbNum > maxDb) {
      throw Object.assign(new Error("DB must be an integer between 0 and " + maxDb + (isCluster ? " (Redis Cluster supports DB 0 only)" : "")), { statusCode: 400 });
    }
    return dbNum;
  }

  getFencingState() {
    const epoch = Number.isInteger(this.cfg && this.cfg.fencingEpoch) && this.cfg.fencingEpoch >= 1 ? this.cfg.fencingEpoch : 1;
    const writeFenced = Boolean(this.cfg && this.cfg.writeFenced);
    return { epoch, writeFenced };
  }

  persistFencingConfig() {
    if (typeof this.cfg._saveConfigFn === "function") {
      this.cfg._saveConfigFn(this.cfg);
      return;
    }
    if (this.customClientFactory && !this.cfg._forceSaveConfig) return;
    saveConfig(this.cfg);
  }

  _ensureAclPasswords() {
    let dirty = false;
    if (!this.cfg.agentAclPassword) { this.cfg.agentAclPassword = crypto.randomBytes(24).toString("hex"); dirty = true; }
    if (!this.cfg.runtimeAclPassword) { this.cfg.runtimeAclPassword = crypto.randomBytes(24).toString("hex"); dirty = true; }
    if (dirty) { try { this.persistFencingConfig(); } catch {} }
  }

  _extractAclCommandsStr(aclGetUserRes) {
    if (!aclGetUserRes) return "";
    if (Array.isArray(aclGetUserRes)) {
      for (let i = 0; i < aclGetUserRes.length - 1; i += 2) {
        if (String(aclGetUserRes[i]).toLowerCase() === "commands") return String(aclGetUserRes[i + 1] || "");
      }
    } else if (typeof aclGetUserRes === "object" && aclGetUserRes.commands !== undefined) {
      return String(aclGetUserRes.commands);
    }
    return "";
  }

  _assertAclReadbackMatches(userLabel, aclGetUserRes, fenced) {
    const cmds = this._extractAclCommandsStr(aclGetUserRes);
    if (!cmds) {
      throw Object.assign(new Error("REDIS_ACL_READBACK_FAILED: missing commands field for ACL user '" + userLabel + "'"), { statusCode: 500, code: "REDIS_ACL_READBACK_FAILED" });
    }
    if (fenced) {
      const hasDenyWrite = /(^|\s)-@write(\s|$)/.test(cmds) || (!/(^|\s)\+@all(\s|$)/.test(cmds) && !/(^|\s)\+@write(\s|$)/.test(cmds));
      if (!hasDenyWrite) {
        throw Object.assign(new Error("REDIS_ACL_READBACK_FAILED: ACL user '" + userLabel + "' still allows writes when fenced (" + cmds + ")"), { statusCode: 500, code: "REDIS_ACL_READBACK_FAILED" });
      }
    } else {
      const hasWrite = /(^|\s)(\+@all|\+@write)(\s|$)/.test(cmds) && !/(^|\s)-@write(\s|$)/.test(cmds);
      if (!hasWrite) {
        throw Object.assign(new Error("REDIS_ACL_READBACK_FAILED: ACL user '" + userLabel + "' write permission missing after unfence (" + cmds + ")"), { statusCode: 500, code: "REDIS_ACL_READBACK_FAILED" });
      }
    }
  }

  _resetPool(pool) {
    for (const c of pool.values()) {
      try { if (c && typeof c.disconnect === "function") c.disconnect(); } catch {}
    }
    pool.clear();
  }

  closeClients() {
    this._resetPool(this.clients);
    this._resetPool(this.adminClients);
  }

  async attachToRunningServer() {
    this._ensureAclPasswords();
    if (this.customClientFactory || this.customAdminClientFactory) return this.aclUserActive;
    this.aclUserActive = true;
    this._resetPool(this.adminClients);
    try {
      const adminConn = this.getAdminClient(0);
      const who = await Promise.race([
        adminConn.call("ACL", "WHOAMI"),
        new Promise((_, rej) => setTimeout(() => rej(new Error("acl whoami timeout")), 2500))
      ]);
      if (String(who || "") === "rr_admin") {
        this._resetPool(this.clients);
        return true;
      }
    } catch {}
    this.aclUserActive = false;
    this._resetPool(this.adminClients);
    this._resetPool(this.clients);
    return false;
  }

  // v3.8 P0: Lockout-free Redis 6+ ACL provisioning:
  // 1. If Redis is already running with `rr_admin` (agent restart), authenticate directly as `rr_admin` first.
  // 2. Otherwise bootstrap `rr_admin` on the initial `default` connection, THEN switch to a fresh verified `rr_admin` connection (`ACL WHOAMI === "rr_admin"`).
  // 3. ONLY via the verified `rr_admin` connection, restrict `rr_runtime` and `default` and read back `ACL GETUSER`!
  detectRedisMajorVersion(binaryPath) {
    if (!binaryPath) return null;
    try {
      const r = spawnSync(binaryPath, ["--version"], {
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      const out = String((r && r.stdout) || "") + "\n" + String((r && r.stderr) || "");
      const m = out.match(/\bv=(\d+)\./);
      if (m) return Number(m[1]);
    } catch {}
    return null;
  }

  _isLegacyNoAclError(err) {
    const msg = String((err && err.message) || err || "");
    return /unknown command\s+['`"]?ACL['`"]?/i.test(msg);
  }

  async provisionAclUsers() {
    this._ensureAclPasswords();
    const fenced = Boolean(this.cfg && this.cfg.writeFenced);
    const adminPw = String(this.cfg.agentAclPassword);
    const runtimePw = String(this.cfg.runtimeAclPassword);
    const defaultPw = String(this.cfg.redisPassword || "");
    const isMock = Boolean(this.customClientFactory || this.customAdminClientFactory);

    if (!isMock && this._detectedRedisMajor !== null && this._detectedRedisMajor < 6) {
      this.aclUserActive = false;
      this._resetPool(this.adminClients);
      this._resetPool(this.clients);
      return { provisioned: false, aclUserActive: false, legacyNoAcl: true, fenced };
    }

    const prevAclActive = this.aclUserActive;
    let adminConn = null;

    try {
      if (!isMock) {
        // Attempt direct `rr_admin` auth first (covers agent restart while Redis remained running with restricted `default`!)
        this.aclUserActive = true;
        this._resetPool(this.adminClients);
        const existingAdmin = this.getAdminClient(0);
        let who = null;
        try {
          who = await existingAdmin.call("ACL", "WHOAMI");
        } catch (whoErr) {
          if (this._isLegacyNoAclError(whoErr)) {
            this._detectedRedisMajor = 5;
            this.aclUserActive = false;
            this._resetPool(this.adminClients);
            this._resetPool(this.clients);
            writeAudit("[REDIS_ACL] Redis < 6.0 detected (no ACL support) — running with requirepass auth.");
            return { provisioned: false, aclUserActive: false, legacyNoAcl: true, fenced };
          }
        }
        if (String(who || "") === "rr_admin") {
          adminConn = existingAdmin;
        } else {
          // Fresh Redis instance: bootstrap `rr_admin` via initial `default` connection, then switch to fresh `rr_admin`!
          this.aclUserActive = false;
          this._resetPool(this.adminClients);
          const bootConn = this.getAdminClient(0);
          if (!bootConn || typeof bootConn.call !== "function") {
            throw Object.assign(new Error("REDIS_ACL_PROVISION_FAILED: Redis bootstrap client unavailable"), { statusCode: 500, code: "REDIS_ACL_PROVISION_FAILED" });
          }
          try {
            await bootConn.call("ACL", "SETUSER", "rr_admin", "reset", "on", ">" + adminPw, "~*", "&*", "+@all");
          } catch (setErr) {
            if (this._isLegacyNoAclError(setErr)) {
              this._detectedRedisMajor = 5;
              this.aclUserActive = false;
              this._resetPool(this.adminClients);
              this._resetPool(this.clients);
              writeAudit("[REDIS_ACL] Redis < 6.0 detected (no ACL support) — running with requirepass auth.");
              return { provisioned: false, aclUserActive: false, legacyNoAcl: true, fenced };
            }
            throw setErr;
          }
          this.aclUserActive = true;
          this._resetPool(this.adminClients);
          adminConn = this.getAdminClient(0);
          const verifiedWho = await adminConn.call("ACL", "WHOAMI");
          if (String(verifiedWho || "") !== "rr_admin") {
            throw Object.assign(new Error("REDIS_ACL_PROVISION_FAILED: expected rr_admin identity, got " + String(verifiedWho)), { statusCode: 500, code: "REDIS_ACL_PROVISION_FAILED" });
          }
        }
      } else {
        // Injectable mock factories: create rr_admin on initial client, switch aclUserActive=true, then re-fetch fresh admin client!
        const bootConn = this.getAdminClient(0);
        if (!bootConn || typeof bootConn.call !== "function") {
          throw Object.assign(new Error("REDIS_ACL_PROVISION_FAILED: Redis admin client unavailable"), { statusCode: 500, code: "REDIS_ACL_PROVISION_FAILED" });
        }
        await bootConn.call("ACL", "SETUSER", "rr_admin", "reset", "on", ">" + adminPw, "~*", "&*", "+@all");
        this.aclUserActive = true;
        this._resetPool(this.adminClients);
        adminConn = this.getAdminClient(0);
        if (!adminConn || typeof adminConn.call !== "function") {
          throw Object.assign(new Error("REDIS_ACL_PROVISION_FAILED: Redis rr_admin client unavailable after switch"), { statusCode: 500, code: "REDIS_ACL_PROVISION_FAILED" });
        }
        if (typeof adminConn.call === "function" && this.customAdminClientFactory) {
          const who = await adminConn.call("ACL", "WHOAMI").catch(() => null);
          if (who && String(who) !== "OK" && String(who) !== "rr_admin") {
            throw Object.assign(new Error("REDIS_ACL_PROVISION_FAILED: unexpected admin identity " + String(who)), { statusCode: 500, code: "REDIS_ACL_PROVISION_FAILED" });
          }
        }
      }

      // Now strictly on the verified `rr_admin` connection: configure `rr_runtime` & restrict `default`!
      const rtArgs = ["SETUSER", "rr_runtime", "reset", "on", ">" + runtimePw, "~*", "&*", "+@all", "-@admin", "-@dangerous", "+info", "+scan", "+dbsize", "+memory", "+time"];
      if (fenced) rtArgs.push("-@write");
      await adminConn.call("ACL", ...rtArgs);

      const defArgs = ["SETUSER", "default", "reset", "on"];
      if (defaultPw) defArgs.push(">" + defaultPw);
      else defArgs.push("nopass");
      defArgs.push("~*", "&*", "+@read", "+ping", "+select", "+auth", "+hello", "+echo", "+quit");
      if (fenced) defArgs.push("-@write");
      else defArgs.push("+@write");
      await adminConn.call("ACL", ...defArgs);

      // Verify actual Redis server-side ACL state via ACL GETUSER readback on `rr_admin`!
      const rtRead = await adminConn.call("ACL", "GETUSER", "rr_runtime");
      const defRead = await adminConn.call("ACL", "GETUSER", "default");
      this._assertAclReadbackMatches("rr_runtime", rtRead, fenced);
      this._assertAclReadbackMatches("default", defRead, fenced);

      // Reset runtime client pool so all runtime traffic authenticates as `rr_runtime`
      if (!this.customClientFactory) {
        this._resetPool(this.clients);
      }
      return { provisioned: true, aclUserActive: true, fenced };
    } catch (err) {
      this.aclUserActive = prevAclActive;
      throw err;
    }
  }

  // v3.8 P0 Real Redis ACL Server-Side Fencing:
  // Provisions & switches to fresh `rr_admin` FIRST (never reuses stale pre-provision client!),
  // then enforces `-@write` / `+@write` on BOTH `rr_runtime` and `default` + `ACL GETUSER` readback + `CLIENT KILL` + config persist!
  async applyServerSideFencing(fenced) {
    this._ensureAclPasswords();
    if (!this.aclUserActive) {
      await this.provisionAclUsers();
    }
    const r = this.getAdminClient(0);
    if (!r || typeof r.call !== "function") {
      throw Object.assign(new Error("REDIS_SERVER_FENCE_FAILED: Redis admin client unavailable"), { statusCode: 500, code: "REDIS_SERVER_FENCE_FAILED" });
    }
    const permToken = fenced ? "-@write" : "+@write";
    await r.call("ACL", "SETUSER", "rr_runtime", permToken);
    await r.call("ACL", "SETUSER", "default", permToken);

    // Verify actual server-side ACL state via readback BEFORE acknowledging!
    const rtRead = await r.call("ACL", "GETUSER", "rr_runtime");
    const defRead = await r.call("ACL", "GETUSER", "default");
    this._assertAclReadbackMatches("rr_runtime", rtRead, fenced);
    this._assertAclReadbackMatches("default", defRead, fenced);

    if (fenced) {
      // Sever existing normal runtime/default TCP connections so no cached connection bypasses fencing
      await r.call("CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes");
    }

    // Persist fencing state into redis.conf (fail-closed!)
    if (!this.customClientFactory || this.cfg._forceSaveConfig) {
      try {
        this.writeRedisConfigFile();
      } catch (confErr) {
        throw Object.assign(
          new Error("REDIS_CONF_PERSIST_FAILED: " + (confErr && confErr.message ? confErr.message : String(confErr))),
          { statusCode: 500, code: "REDIS_CONF_PERSIST_FAILED" }
        );
      }
    }
    this.fencingDegraded = false;
    return { applied: true, aclApplied: true, serverFenced: Boolean(fenced) };
  }

  setFencingEpoch(nextEpochRaw, fenced) {
    const nextEpoch = Number(nextEpochRaw);
    if (!Number.isInteger(nextEpoch) || nextEpoch < 1) {
      throw Object.assign(new Error("Invalid fencing epoch"), { statusCode: 400 });
    }
    const prevState = this.getFencingState();
    if (nextEpoch < prevState.epoch) {
      throw Object.assign(new Error("STALE_EPOCH: cannot downgrade epoch " + prevState.epoch + " -> " + nextEpoch), { statusCode: 409, code: "STALE_EPOCH" });
    }
    const nextFenced = typeof fenced === "boolean" ? fenced : prevState.writeFenced;
    this.cfg.fencingEpoch = nextEpoch;
    this.cfg.writeFenced = nextFenced;
    try {
      this.persistFencingConfig();
    } catch (persistErr) {
      this.cfg.fencingEpoch = prevState.epoch;
      this.cfg.writeFenced = prevState.writeFenced;
      throw Object.assign(new Error("EPOCH_PERSIST_FAILED: " + (persistErr && persistErr.message ? persistErr.message : String(persistErr))), { statusCode: 500, code: "EPOCH_PERSIST_FAILED" });
    }
    writeAudit("[EPOCH] epoch=" + this.cfg.fencingEpoch + " writeFenced=" + Boolean(this.cfg.writeFenced));
    return this.getFencingState();
  }

  async setFencingEpochEnforced(nextEpochRaw, fenced) {
    const st = this.setFencingEpoch(nextEpochRaw, fenced);
    if (typeof fenced === "boolean") {
      try {
        const res = await this.applyServerSideFencing(st.writeFenced);
        return { ...st, serverFenced: res.serverFenced, aclApplied: res.aclApplied };
      } catch (fenceErr) {
        // Fail-closed degraded state: NEVER revert to writable state if server fencing failed!
        this.fencingDegraded = true;
        this.cfg.writeFenced = true;
        try { this.persistFencingConfig(); } catch {}
        throw Object.assign(
          new Error("REDIS_SERVER_FENCE_FAILED: " + (fenceErr && fenceErr.message ? fenceErr.message : String(fenceErr))),
          { statusCode: 500, code: (fenceErr && fenceErr.code) || "REDIS_SERVER_FENCE_FAILED", fencingDegraded: true }
        );
      }
    }
    return { ...st, serverFenced: Boolean(st.writeFenced && this.aclUserActive), aclApplied: Boolean(this.aclUserActive) };
  }

  extractRedisKeyArgs(cmdUpper, args) {
    if (!Array.isArray(args) || !args.length) return [];
    const cu = String(cmdUpper || "").toUpperCase();
    if (cu === "MSET" || cu === "MSETNX") {
      const out = [];
      for (let i = 0; i < args.length; i += 2) out.push(String(args[i] || ""));
      return out;
    }
    if (cu === "DEL" || cu === "UNLINK" || cu === "EXISTS" || cu === "MGET" || cu === "TOUCH") {
      return args.map((x) => String(x || ""));
    }
    if (cu === "RENAME" || cu === "RENAMENX" || cu === "COPY" || cu === "SMOVE") {
      return args.slice(0, 2).map((x) => String(x || ""));
    }
    if (cu === "PING" || cu === "ECHO" || cu === "INFO" || cu === "TIME" || cu === "DBSIZE" || cu === "SCAN") {
      return [];
    }
    return [String(args[0] || "")];
  }

  // P1-04: Validate ONLY actual Redis key positions so legitimate string values containing "__rr_bop:" are never falsely blocked!
  assertNotReservedInternalKey(cmdUpper, args) {
    const keyArgs = Array.isArray(cmdUpper) ? cmdUpper : this.extractRedisKeyArgs(cmdUpper, args);
    for (const k of keyArgs) {
      const s = String(k || "");
      if (s.startsWith("__rr_bop:") || s.startsWith("__rr_internal:")) {
        throw Object.assign(new Error("Key namespace '__rr_bop:' / '__rr_internal:' is reserved for RedRelay internal durability"), { statusCode: 403, code: "RESERVED_KEY_NAMESPACE" });
      }
    }
  }

  assertWriteEpochAllowed(opts, opLabel) {
    const o = opts || {};
    const cur = this.getFencingState();
    const hasIncomingEpoch = o.epoch !== undefined && o.epoch !== null;
    if (hasIncomingEpoch) {
      const inc = Number(o.epoch);
      if (!Number.isInteger(inc) || inc < cur.epoch) {
        throw Object.assign(
          new Error("STALE_EPOCH: rejected write '" + opLabel + "' (request epoch=" + o.epoch + " < node epoch=" + cur.epoch + ")"),
          { statusCode: 409, code: "STALE_EPOCH" }
        );
      }
      if (inc > cur.epoch) {
        const prevEp = this.cfg.fencingEpoch;
        this.cfg.fencingEpoch = inc;
        try {
          this.persistFencingConfig();
        } catch (persistErr) {
          this.cfg.fencingEpoch = prevEp;
          throw Object.assign(new Error("EPOCH_PERSIST_FAILED: " + persistErr.message), { statusCode: 500, code: "EPOCH_PERSIST_FAILED" });
        }
      }
    } else if (o.requireEpoch === true || this.cfg.requireWriteEpoch === true) {
      throw Object.assign(
        new Error("EPOCH_REQUIRED: missing authoritative epoch for write '" + opLabel + "'"),
        { statusCode: 409, code: "EPOCH_REQUIRED" }
      );
    }
    if ((this.cfg.writeFenced === true || this.fencingDegraded === true) && !o.allowWhenFenced) {
      throw Object.assign(
        new Error("NODE_FENCED: node is fenced as stale primary (epoch=" + this.cfg.fencingEpoch + ", degraded=" + Boolean(this.fencingDegraded) + "); write '" + opLabel + "' rejected"),
        { statusCode: 409, code: "NODE_FENCED" }
      );
    }
  }

  async isLocalPingOk() {
    try {
      const r = this.getClient(0);
      const res = await Promise.race([
        r.ping(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("ping timeout")), 2000))
      ]);
      return res === "PONG";
    } catch { return false; }
  }

  stopOwnedRedisByPidFile() {
    try {
      if (!fs.existsSync(REDIS_PID_FILE)) return false;
      const pid = Number(fs.readFileSync(REDIS_PID_FILE, "utf8").trim());
      if (verifyProcessIdentity(pid, ["redis-server", DATA_DIR, String(this.cfg.redisPort || 6379)])) {
        try { process.kill(pid, "SIGTERM"); } catch {}
        return true;
      }
      fs.unlinkSync(REDIS_PID_FILE);
    } catch {}
    return false;
  }

  buildRedisConfigText() {
    const aofOn = this.cfg.aofEnabled !== false;
    const useSock = Boolean(this.cfg.redisUseUnixSocket && process.platform !== "win32");
    const supportsRedis6 = this._detectedRedisMajor === null || this._detectedRedisMajor === undefined || this._detectedRedisMajor >= 6;
    const lines = [
      "# Auto-generated by RedRelay v2.3.0 (chmod 0600 — keeps requirepass out of process argv)",
      "bind 127.0.0.1",
      "port " + (useSock ? 0 : Number(this.cfg.redisPort || 6379)),
      'requirepass "' + String(this.cfg.redisPassword || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"',
      "databases 32",
      'dir "' + DATA_DIR.replace(/\\/g, "/") + '"',
      // When AOF is enabled, disable periodic RDB fork stalls (`save ""`); scheduled backups trigger BGSAVE explicitly
      aofOn ? 'save ""' : "save 120 1\nsave 300 10",
      "stop-writes-on-bgsave-error yes",
      "appendonly " + (aofOn ? "yes" : "no"),
      "appendfsync everysec",
      "no-appendfsync-on-rewrite yes",
      "aof-use-rdb-preamble yes"
    ];
    if (supportsRedis6) {
      lines.push("lazyfree-lazy-user-del yes");
    }
    lines.push(
      "lazyfree-lazy-eviction yes",
      "latency-monitor-threshold 20",
      "hz 5",
      "dynamic-hz yes",
      "maxmemory " + (this.cfg.redisMaxMemory || "384mb"),
      "maxmemory-policy " + (this.cfg.redisEvictionPolicy || "noeviction"),
      "tcp-keepalive 30",
      "loglevel warning",
      "daemonize no"
    );
    const escAclPw = (s) => String(s || "").replace(/\s+/g, "");
    const fencedFlag = Boolean(this.cfg && this.cfg.writeFenced);
    if (supportsRedis6 && this.cfg && this.cfg.agentAclPassword) {
      lines.push("user rr_admin on >" + escAclPw(this.cfg.agentAclPassword) + " ~* &* +@all");
    }
    if (supportsRedis6 && this.cfg && this.cfg.runtimeAclPassword) {
      lines.push("user rr_runtime on >" + escAclPw(this.cfg.runtimeAclPassword) + " ~* &* +@all -@admin -@dangerous +info +scan +dbsize +memory +time" + (fencedFlag ? " -@write" : ""));
    }
    if (supportsRedis6 && this.cfg && (this.cfg.agentAclPassword || this.cfg.runtimeAclPassword)) {
      const defPassPart = this.cfg.redisPassword ? (">" + escAclPw(this.cfg.redisPassword)) : "nopass";
      lines.push("user default on " + defPassPart + " ~* &* -@all +@read +ping +select +auth +hello +echo +quit " + (fencedFlag ? "-@write" : "+@write"));
    }
    if (useSock) {
      lines.push('unixsocket "' + REDIS_SOCK_FILE.replace(/\\/g, "/") + '"');
      lines.push("unixsocketperm 700");
    }
    return lines.join("\n") + "\n";
  }

  writeRedisConfigFile(targetPath) {
    ensureDirs();
    const outPath = targetPath || REDIS_CONF_FILE;
    if (this.cfg.redisUseUnixSocket && process.platform !== "win32") {
      try { fs.unlinkSync(REDIS_SOCK_FILE); } catch {}
    }
    fs.writeFileSync(outPath, this.buildRedisConfigText(), { encoding: "utf8", mode: 0o600 });
    try { fs.chmodSync(outPath, 0o600); } catch {}
    return outPath;
  }

  resolveBackend() {
    if (this.cfg.redisBinaryPath && fs.existsSync(this.cfg.redisBinaryPath)) return { type: "native", binary: this.cfg.redisBinaryPath };
    const pref = String(this.cfg.redisBackend || "auto").toLowerCase();
    if (pref === "external") return { type: "external", binary: null };
    const detected = detectRedisBackend();
    if (pref === "auto") return detected;
    return { type: pref, binary: pref === "native" ? (detected.binary || "redis-server") : pref };
  }

  async startServer() {
    ensureDirs();
    if (await this.isLocalPingOk()) {
      const pref = String((this.cfg && this.cfg.redisBackend) || "auto").toLowerCase();
      let ownedByPid = false;
      try {
        const pid = Number(fs.readFileSync(REDIS_PID_FILE, "utf8").trim());
        if (pid > 1) { process.kill(pid, 0); ownedByPid = true; }
      } catch {}
      if (pref === "external" || !ownedByPid) {
        this.activeBackend = "external";
        this._ownsRedisProcess = false;
      } else {
        this._ownsRedisProcess = true;
      }
      await this.provisionAclUsers();
      return true;
    }
    this.stopOwnedRedisByPidFile();
    await new Promise((r) => setTimeout(r, 250));

    const plat = detectPlatform();
    const pref = String(this.cfg.redisBackend || "auto").toLowerCase();
    const backend = this.resolveBackend();

    // On Windows with auto/native backend selection, prefer zero-admin portable Redis over WSL/Docker
    if (plat.osFamily === "windows" && (pref === "auto" || pref === "native") && !(this.cfg.redisBinaryPath && fs.existsSync(this.cfg.redisBinaryPath))) {
      const existingNative = findNativeRedisBinary({ platformInfo: plat });
      if (existingNative) {
        backend.type = "native";
        backend.binary = existingNative;
      } else {
        const portableRes = await installPortableWindowsRedis({
          onLog: (msg) => writeAudit("[WIN_PORTABLE_REDIS] " + msg)
        });
        if (portableRes.ok && portableRes.binary) {
          backend.type = "native";
          backend.binary = portableRes.binary;
        } else {
          writeAudit("[WIN_PORTABLE_REDIS_FAIL] " + (portableRes.error || "download failed"));
        }
      }
    }

    this.activeBackend = backend.type;

    if (backend.type === "external") {
      throw new Error("redisBackend=external configured, but no Redis responded on 127.0.0.1:" + (this.cfg.redisPort || 6379));
    }

    if (backend.type === "missing") {
      if (plat.isTermux) {
        try {
          const nonIntEnv = { ...process.env, DEBIAN_FRONTEND: "noninteractive" };
          spawnSync("pkg", ["update", "-y"], { stdio: "ignore", env: nonIntEnv, timeout: 60000 });
          spawnSync("pkg", ["install", "-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold", "openssl", "redis"], { stdio: "inherit", env: nonIntEnv, timeout: 180000 });
          const retried = this.resolveBackend();
          if (retried && retried.type !== "missing") {
            backend.type = retried.type;
            backend.binary = retried.binary;
            this.activeBackend = retried.type;
          }
        } catch {}
      }
    }

    // Auto-heal Termux OpenSSL/Redis shared-library ABI mismatch (e.g. libssl.so.4 not found) before spawning!
    if (backend.type === "native") {
      if (plat.isTermux) {
        try {
          const probe = spawnSync(backend.binary || "redis-server", ["--version"], { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "pipe"] });
          const out = String((probe && probe.stdout) || "") + "\n" + String((probe && probe.stderr) || "");
          if (!probe || probe.status !== 0 || /CANNOT LINK EXECUTABLE|libssl\.so|libcrypto\.so/i.test(out)) {
            writeAudit("[REDIS_AUTO_HEAL] Detected Termux Redis/OpenSSL mismatch — upgrading openssl & redis...");
            const nonIntEnv = { ...process.env, DEBIAN_FRONTEND: "noninteractive" };
            spawnSync("pkg", ["update", "-y"], { stdio: "ignore", env: nonIntEnv, timeout: 60000 });
            spawnSync("pkg", ["upgrade", "-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"], { stdio: "ignore", env: nonIntEnv, timeout: 180000 });
            spawnSync("pkg", ["install", "-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold", "openssl", "redis"], { stdio: "ignore", env: nonIntEnv, timeout: 180000 });
          }
        } catch {}
      }
      this._detectedRedisMajor = this.detectRedisMajorVersion(backend.binary || "redis-server");
    }

    if (backend.type === "missing") {
      const hint = plat.osFamily === "windows"
        ? "Portable Windows Redis auto-download failed. Retry when online, or use Docker Desktop / WSL2 Ubuntu with redis-server (or optional: winget install -e --id Redis.Redis)"
        : plat.osFamily === "macos"
          ? "Install Redis on macOS via: brew install redis"
          : plat.isTermux
            ? "Install Redis on Termux via: pkg install -y redis"
            : "Install Redis on Linux via: sudo apt install -y redis-server (or Docker)";
      throw new Error("No local Redis backend found on " + plat.osLabel + ". " + hint);
    }

    const logFd = fs.openSync(REDIS_LOG_FILE, "a");
    const confPath = this.writeRedisConfigFile();

    if (backend.type === "docker") {
      const port = Number(this.cfg.redisPort || 6379);
      try { spawnSync("docker", ["rm", "-f", "redrelay-redis"], { stdio: "ignore", timeout: 5000 }); } catch {}
      const dockerConfPath = path.join(DATA_DIR, "redis-docker.conf");
      const dockerConfText = this.buildRedisConfigText()
        .replace(/^bind\s+.*$/m, "bind 0.0.0.0")
        .replace(/^port\s+.*$/m, "port 6379")
        .replace(/^dir\s+.*$/m, 'dir "/data"')
        .replace(/^unixsocket.*$/gm, "");
      fs.writeFileSync(dockerConfPath, dockerConfText, { encoding: "utf8", mode: 0o600 });
      const dArgs = [
        "run", "-d", "--name", "redrelay-redis", "--restart", "unless-stopped",
        "-p", "127.0.0.1:" + port + ":6379",
        "-v", DATA_DIR + ":/data",
        "redis:7-alpine",
        "redis-server", "/data/redis-docker.conf"
      ];
      const r = spawnSync("docker", dArgs, { stdio: ["ignore", logFd, logFd], timeout: 30000 });
      try { fs.closeSync(logFd); } catch {}
      if (r.status !== 0) throw new Error("Docker redis:7-alpine failed to start. Check " + REDIS_LOG_FILE);
    } else if (backend.type === "wsl") {
      const wslConf = confPath.replace(/^([A-Za-z]):\\/, (_, d) => "/mnt/" + d.toLowerCase() + "/").replace(/\\/g, "/");
      this.proc = spawn("wsl", ["-e", "redis-server", wslConf], { stdio: ["ignore", logFd, logFd] });
      try { fs.closeSync(logFd); } catch {}
      if (this.proc.pid) fs.writeFileSync(REDIS_PID_FILE, String(this.proc.pid), { mode: 0o600 });
      this.proc.on("exit", () => { this.proc = null; try { fs.unlinkSync(REDIS_PID_FILE); } catch {} });
    } else {
      // Native redis-server / valkey-server / memurai.exe — config file keeps requirepass out of argv!
      this.proc = spawn(backend.binary || "redis-server", [confPath], { stdio: ["ignore", logFd, logFd], windowsHide: true });
      try { fs.closeSync(logFd); } catch {}
      if (this.proc.pid) fs.writeFileSync(REDIS_PID_FILE, String(this.proc.pid), { mode: 0o600 });
      this.proc.on("exit", () => { this.proc = null; try { fs.unlinkSync(REDIS_PID_FILE); } catch {} });
    }

    // Reset stale pre-boot clients (e.g. TCP fallback cached before unixsocket existed)
    for (const c of this.clients.values()) { try { c.disconnect(); } catch {} }
    this.clients.clear();

    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 300));
      if (this.cfg.redisUseUnixSocket && process.platform !== "win32" && fs.existsSync(REDIS_SOCK_FILE)) {
        for (const c of this.clients.values()) { try { c.disconnect(); } catch {} }
        this.clients.clear();
      }
      if (await this.isLocalPingOk()) {
        await this.provisionAclUsers();
        return true;
      }
    }
    let logTail = ""; try { logTail = fs.readFileSync(REDIS_LOG_FILE, "utf8").trim().split(/\r?\n/).slice(-5).join(" | "); } catch {}
    throw new Error("Local Redis (" + backend.type + ") failed to start. Check " + REDIS_LOG_FILE + (logTail ? (" :: " + logTail) : ""));
  }

  async stopServer() {
    const isExternal = this.activeBackend === "external" || String((this.cfg && this.cfg.redisBackend) || "").toLowerCase() === "external";
    const ownsProcess = !isExternal && (this._ownsRedisProcess === true || Boolean(this.proc) || this.activeBackend === "docker" || fs.existsSync(REDIS_PID_FILE));

    if (ownsProcess) {
      try {
        await Promise.race([this.getAdminClient(0).call("SHUTDOWN", "SAVE"), new Promise((r) => setTimeout(r, 3000))]).catch(() => {});
      } catch {}
    }
    for (const c of this.clients.values()) { try { c.disconnect(); } catch {} }
    this.clients.clear();
    for (const c of this.adminClients.values()) { try { c.disconnect(); } catch {} }
    this.adminClients.clear();
    if (!ownsProcess) return;
    if (this.activeBackend === "docker") { try { spawnSync("docker", ["stop", "redrelay-redis"], { stdio: "ignore", timeout: 5000 }); } catch {} }
    if (this.proc) { try { this.proc.kill("SIGTERM"); } catch {} this.proc = null; }
    else this.stopOwnedRedisByPidFile();
    this._ownsRedisProcess = false;
    try { fs.unlinkSync(REDIS_PID_FILE); } catch {}
  }

  _buildConnOpts(db, isAdmin) {
    const useSock = Boolean(this.cfg.redisUseUnixSocket && process.platform !== "win32" && fs.existsSync(REDIS_SOCK_FILE));
    const auth = {};
    if (isAdmin && this.aclUserActive && this.cfg.agentAclPassword) {
      auth.username = "rr_admin";
      auth.password = this.cfg.agentAclPassword;
    } else if (!isAdmin && this.aclUserActive && this.cfg.runtimeAclPassword) {
      auth.username = "rr_runtime";
      auth.password = this.cfg.runtimeAclPassword;
    } else {
      auth.password = this.cfg.redisPassword;
    }
    return useSock
      ? Object.assign({ path: REDIS_SOCK_FILE, db, enableAutoPipelining: !isAdmin, enableReadyCheck: false, connectTimeout: 4000, commandTimeout: 5000, maxRetriesPerRequest: 2, retryStrategy(times) { return Math.min(times * 50, 500); } }, auth)
      : Object.assign({ host: "127.0.0.1", port: this.cfg.redisPort || 6379, db, noDelay: true, enableAutoPipelining: !isAdmin, enableReadyCheck: false, keepAlive: 15000, connectTimeout: 4000, commandTimeout: 5000, maxRetriesPerRequest: 2, retryStrategy(times) { return Math.min(times * 50, 500); } }, auth);
  }

  // Restricted runtime client (authenticates as `rr_runtime` once ACLs are provisioned)
  _evictClient(db, isAdmin) {
    const map = isAdmin ? this.adminClients : this.clients;
    const prev = map.get(db);
    if (prev) {
      map.delete(db);
      try { if (typeof prev.disconnect === "function") prev.disconnect(); } catch {}
    }
  }

  _isTransientLocalRedisErr(err) {
    const m = String((err && err.message) || "");
    const n = String((err && err.name) || "");
    return n === "MaxRetriesPerRequestError" || /max retries per request|Connection is closed|ECONNRESET|EPIPE|ECONNREFUSED|Command timed out|Stream isn't writeable/i.test(m);
  }

  getClient(db) {
    const idx = this.validateDb(db);
    let c = this.clients.get(idx);
    if (c && c.status === "end") { this.clients.delete(idx); c = null; }
    if (!c) {
      if (this.customClientFactory) c = this.customClientFactory(idx);
      else {
        c = new Redis(this._buildConnOpts(idx, false));
        c.on("error", () => {});
      }
      this.clients.set(idx, c);
    }
    return c;
  }

  // Privileged internal management client (authenticates as `rr_admin`; NEVER exposed to app traffic)
  getAdminClient(db) {
    const idx = this.validateDb(db);
    let c = this.adminClients.get(idx);
    if (c && c.status === "end") { this.adminClients.delete(idx); c = null; }
    if (!c) {
      if (this.customAdminClientFactory) c = this.customAdminClientFactory(idx);
      else if (this.customClientFactory) c = this.customClientFactory(idx);
      else {
        c = new Redis(this._buildConnOpts(idx, true));
        c.on("error", () => {});
      }
      this.adminClients.set(idx, c);
    }
    return c;
  }

  async setHz(hz) { try { await this.getAdminClient(0).call("CONFIG", "SET", "hz", String(hz)); } catch {} }

  parseInfo(raw) {
    const out = {};
    for (const line of String(raw || "").split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const idx = line.indexOf(":");
      if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return out;
  }

  async execCommand(db, cmdArr, role, sourceTag, isConsoleCli, opts) {
    const tAgent0 = performance.now();
    const o = opts || {};
    if (!areAllArgsPrimitives(cmdArr)) throw Object.assign(new Error("Command arguments must be plain strings or finite numbers"), { statusCode: 400 });
    const dbNum = this.validateDb(db);
    const cmdUpper = String(cmdArr[0]).toUpperCase();
    const args = cmdArr.slice(1);
    if (!isCommandAllowed(cmdUpper, role || "readwrite", Boolean(isConsoleCli))) {
      throw Object.assign(new Error("Command '" + cmdUpper + "' is not allowed"), { statusCode: 403 });
    }

    this.assertNotReservedInternalKey(cmdUpper, args);
    const isWrite = isWriteOrDelete(cmdUpper);
    if (isWrite) this.assertWriteEpochAllowed(o, cmdUpper);
    this.stats.totalCommands++;
    this.recordCommandFreq(cmdUpper);
    let redisMs = null, queueWaitMs = 0;
    const cidNote = o.correlationId ? (" cid=" + String(o.correlationId).slice(0, 16)) : "";

    try {
      const res = await runWithGuard(async () => {
        // Re-verify epoch/fence AFTER dequeuing to catch in-flight writes raced with set_epoch!
        if (isWrite) this.assertWriteEpochAllowed(o, cmdUpper);
        const tRed0 = performance.now();
        queueWaitMs = Number((tRed0 - tAgent0).toFixed(2));
        const useCliDiagAdmin = Boolean(isConsoleCli) && (cmdUpper === "LASTSAVE" || (cmdUpper === "SLOWLOG" && ["GET", "LEN"].includes(String(args[0] || "").toUpperCase())));
        const getExecCli = () => (useCliDiagAdmin ? this.getAdminClient(dbNum) : this.getClient(dbNum));
        let val;
        try {
          val = await getExecCli().call(cmdUpper, ...args);
        } catch (localErr) {
          if (this._isTransientLocalRedisErr(localErr)) {
            this._evictClient(dbNum, useCliDiagAdmin);
            if (!isWrite && !(o.signal && o.signal.aborted)) {
              val = await getExecCli().call(cmdUpper, ...args);
            } else {
              throw Object.assign(new Error("Local Redis transient connection reset (" + localErr.message + ")"), { statusCode: 503, code: "LOCAL_REDIS_RESET" });
            }
          } else {
            throw localErr;
          }
        }
        redisMs = Number((performance.now() - tRed0).toFixed(2));
        return val;
      }, { isWrite, signal: o.signal, deadlineMs: o.deadlineMs, onState: o.onState });

      const agentMs = Number((performance.now() - tAgent0).toFixed(2));
      this.stats.totalRedisMs += (redisMs || 0);
      if (DELETE_CMDS.has(cmdUpper)) this.stats.deletes++;
      else if (isWrite) this.stats.writes++;
      else this.stats.reads++;
      if (isWrite) this._notifyBackupAfterWrite(dbNum, cmdUpper, args);

      logCommandAudit(this.cfg, (sourceTag || "hub") + cidNote, dbNum, cmdUpper, args, res, redisMs, null);
      return { result: res, ms: redisMs, timings: { redis_ms: redisMs, agent_queue_wait_ms: queueWaitMs, agent_processing_ms: agentMs } };
    } catch (err) {
      const agentMs = Number((performance.now() - tAgent0).toFixed(2));
      this.stats.errors++;
      logCommandAudit(this.cfg, (sourceTag || "hub") + cidNote, dbNum, cmdUpper, args, null, agentMs, err);
      throw err;
    }
  }

  async execPipeline(db, commands, role, sourceTag, isConsoleCli, opts) {
    const tAgent0 = performance.now();
    const o = opts || {};
    const dbNum = this.validateDb(db);
    const maxSize = Number(this.cfg.maxPipelineSize || 100);

    if (!Array.isArray(commands) || commands.length === 0) throw Object.assign(new Error("Pipeline array required"), { statusCode: 400 });
    if (commands.length > maxSize) throw Object.assign(new Error("Max " + maxSize + " commands per pipeline"), { statusCode: 400 });
    if (Buffer.byteLength(JSON.stringify(commands), "utf8") > MAX_PIPELINE_PAYLOAD_BYTES) {
      throw Object.assign(new Error("Pipeline payload exceeds 2MB limit"), { statusCode: 413 });
    }

    let hasWrite = false;
    const normalized = [];
    for (const item of commands) {
      if (!areAllArgsPrimitives(item)) throw Object.assign(new Error("Pipeline entry must contain only plain strings or numbers"), { statusCode: 400 });
      const cu = String(item[0]).toUpperCase();
      if (!isCommandAllowed(cu, role || "readwrite", Boolean(isConsoleCli))) {
        throw Object.assign(new Error("Command '" + cu + "' is not allowed"), { statusCode: 403 });
      }
      this.assertNotReservedInternalKey(cu, item.slice(1));
      if (isWriteOrDelete(cu)) hasWrite = true;
      normalized.push([cu, item.slice(1)]);
      this.recordCommandFreq(cu);
    }

    if (hasWrite) this.assertWriteEpochAllowed(o, "PIPELINE");
    this.stats.pipelines++;
    this.stats.totalCommands += normalized.length;
    let redisMs = null, queueWaitMs = 0;

    const raw = await runWithGuard(async () => {
      if (hasWrite) this.assertWriteEpochAllowed(o, "PIPELINE");
      const tRed0 = performance.now();
      queueWaitMs = Number((tRed0 - tAgent0).toFixed(2));
      const client = this.getClient(dbNum);
      const batch = o.atomic ? client.multi() : client.pipeline();
      for (const pair of normalized) batch.call(pair[0], ...pair[1]);
      const out = await batch.exec();
      redisMs = Number((performance.now() - tRed0).toFixed(2));
      return out;
    }, { isWrite: hasWrite, signal: o.signal, deadlineMs: o.deadlineMs, onState: o.onState });

    const agentMs = Number((performance.now() - tAgent0).toFixed(2));
    this.stats.totalRedisMs += (redisMs || 0);

    let succeeded = 0, failed = 0;
    const results = (raw || []).map(([err, val], idx) => {
      const cu = normalized[idx][0], args = normalized[idx][1];
      if (err) {
        failed++; this.stats.errors++;
        logCommandAudit(this.cfg, sourceTag || "pipe", dbNum, cu, args, null, redisMs, err);
        return { ok: false, error: err.message };
      }
      succeeded++;
      if (DELETE_CMDS.has(cu)) this.stats.deletes++;
      else if (isWriteOrDelete(cu)) this.stats.writes++;
      else this.stats.reads++;
      if (isWriteOrDelete(cu)) this._notifyBackupAfterWrite(dbNum, cu, args);
      logCommandAudit(this.cfg, sourceTag || "pipe", dbNum, cu, args, val, redisMs, null);
      return val;
    });

    return {
      results, succeeded, failed, partialFailure: failed > 0 && succeeded > 0, ms: redisMs,
      timings: { redis_ms: redisMs, agent_queue_wait_ms: queueWaitMs, agent_processing_ms: agentMs }
    };
  }

  async getRedisSummary() {
    const r = this.getAdminClient(0);
    const [infoRaw, slowRaw] = await Promise.all([
      r.info().catch(() => ""),
      r.call("SLOWLOG", "GET", "10").catch(() => [])
    ]);
    const info = this.parseInfo(infoRaw);
    const hits = Number(info.keyspace_hits || 0), misses = Number(info.keyspace_misses || 0);
    const hitRate = hits + misses > 0 ? Number(((hits / (hits + misses)) * 100).toFixed(1)) : 100;
    const usedMem = Number(info.used_memory || 0), maxMem = Number(info.maxmemory || 0);

    const alerts = [];
    if (maxMem > 0 && (usedMem / maxMem) >= 0.85) alerts.push({ level: "warn", code: "REDIS_MEM_HIGH", message: "Redis memory at " + Math.round((usedMem / maxMem) * 100) + "%" });
    if (info.rdb_last_bgsave_status && info.rdb_last_bgsave_status !== "ok") alerts.push({ level: "critical", code: "RDB_BGSAVE_FAIL", message: "Last RDB BGSAVE status: " + info.rdb_last_bgsave_status });
    if (info.aof_enabled === "1" && info.aof_last_write_status && info.aof_last_write_status !== "ok") alerts.push({ level: "critical", code: "AOF_WRITE_FAIL", message: "Last AOF write status: " + info.aof_last_write_status });

    const isCluster = info.cluster_enabled === "1";
    let clusterMasterCount = 1;
    let configuredDbCount = isCluster ? 1 : 32;
    if (isCluster) {
      try {
        const nodesRaw = await r.call("CLUSTER", "NODES");
        const masters = String(nodesRaw || "").split(/\r?\n/).filter((l) => /\bmaster\b/.test(l) && !/\bfail\b/.test(l));
        if (masters.length >= 1) clusterMasterCount = masters.length;
      } catch {}
    } else {
      try {
        const cfgDb = await r.call("CONFIG", "GET", "databases");
        const parsedCount = Array.isArray(cfgDb) && cfgDb.length >= 2 ? Number(cfgDb[1]) : 32;
        if (Number.isInteger(parsedCount) && parsedCount >= 1 && parsedCount <= 128) configuredDbCount = parsedCount;
      } catch {}
    }
    this.cfg.isCluster = isCluster;
    this.cfg.configuredDbCount = configuredDbCount;

    const dbs = [];
    let totalKeys = 0, activeDbCount = 0;
    for (let i = 0; i < configuredDbCount; i++) {
      const ks = info["db" + i] || "";
      const km = ks.match(/keys=(\d+)/), em = ks.match(/expires=(\d+)/);
      const keys = km ? Number(km[1]) : 0, expires = em ? Number(em[1]) : 0;
      if (keys > 0) { activeDbCount++; totalKeys += keys; }
      dbs.push({ db: i, keys, expires });
    }

    const rdbPath = path.join(DATA_DIR, "dump.rdb");
    let rdb = { exists: false, sizeBytes: 0, updatedAt: null };
    try { if (fs.existsSync(rdbPath)) { const st = fs.statSync(rdbPath); rdb = { exists: true, sizeBytes: st.size, updatedAt: st.mtime.toISOString() }; } } catch {}

    const topCommands = Array.from(this.commandFreq.entries()).map(([command, count]) => ({ command, count })).sort((a, b) => b.count - a.count).slice(0, 12);
    const bkpHist = this.backupMgr.readHistory();

    return {
      version: info.redis_version || "?",
      aofEnabled: info.aof_enabled === "1",
      latestForkUsec: Number(info.latest_fork_usec || 0),
      backend: this.activeBackend || "native",
      transport: (this.cfg.redisUseUnixSocket && process.platform !== "win32" && fs.existsSync(REDIS_SOCK_FILE)) ? "unix_socket" : "tcp_loopback",
      rdbLastBgsaveStatus: info.rdb_last_bgsave_status || "unknown",
      aofLastWriteStatus: info.aof_last_write_status || "unknown",
      alerts, usedMemoryHuman: info.used_memory_human || "0B", usedMemoryBytes: usedMem,
      peakMemoryHuman: info.used_memory_peak_human || "0B", maxMemoryHuman: info.maxmemory_human || this.cfg.redisMaxMemory,
      maxMemoryBytes: maxMem, maxMemoryPolicy: info.maxmemory_policy || this.cfg.redisEvictionPolicy,
      memFragRatio: info.mem_fragmentation_ratio || "1.0", opsPerSec: Number(info.instantaneous_ops_per_sec || 0),
      connectedClients: Number(info.connected_clients || 0), evictedKeys: Number(info.evicted_keys || 0),
      expiredKeys: Number(info.expired_keys || 0), uptimeSec: Number(info.uptime_in_seconds || 0),
      hitRate, hits, misses, totalKeys, activeDbCount, configuredDbCount, isCluster, clusterMasterCount,
      rdbChangesSinceLastSave: Number(info.rdb_changes_since_last_save || 0),
      totalCommandsProcessed: Number(info.total_commands_processed || 0),
      runId: info.run_id || "",
      epoch: this.getFencingState().epoch, writeFenced: this.getFencingState().writeFenced, dbs, rdb, topCommands,
      backupSummary: { count: bkpHist.backups.length, lastSuccessAt: bkpHist.lastSuccessAt, lastFailureAt: bkpHist.lastFailureAt },
      stats: { ...this.stats, avgExecMs: this.stats.totalCommands > 0 ? Number((this.stats.totalRedisMs / this.stats.totalCommands).toFixed(2)) : 0 },
      slowlog: Array.isArray(slowRaw) ? slowRaw.map((s) => ({ id: s[0], ts: s[1], durationUs: s[2], cmd: Array.isArray(s[3]) && s[3].length ? (String(s[3][0]).toUpperCase() + " <" + Math.max(0, s[3].length - 1) + " arg(s) redacted>") : "REDACTED" })) : []
    };
  }

  validateImportRecord(rec) {
    if (!rec || typeof rec !== "object") return "Record must be an object";
    if (!rec.key || typeof rec.key !== "string" || !rec.key.trim()) return "Missing valid string key";
    const t = String(rec.type || "string").toLowerCase();
    if (!VALID_KEY_TYPES.has(t)) return "Unsupported type: " + t;
    if (t === "hash" && (!rec.value || typeof rec.value !== "object" || Array.isArray(rec.value))) return "Hash value must be an object";
    if ((t === "list" || t === "set" || t === "zset") && !Array.isArray(rec.value)) return t + " value must be an array";
    return null;
  }

  async handleAdminOp(op, payload, opts) {
    const p = payload || {};
    const o = opts || {};
    const db = this.validateDb(p.db || 0);
    const writeOps = new Set(["key_set", "key_delete", "key_rename", "key_ttl", "db_flush", "bgsave", "config_set", "slowlog_reset", "db_import", "bridge_replay_op", "backup_create", "backup_restore", "snapshot_restore"]);
    if (writeOps.has(op)) this.assertWriteEpochAllowed(o, "admin:" + op);

    return runWithGuard(async () => {
      if (writeOps.has(op)) {
        if (this.activeSnapshotExports > 0) {
          throw Object.assign(new Error("SNAPSHOT_QUIESCE_ACTIVE: refusing admin mutation '" + op + "' while snapshot export is in progress"), { statusCode: 409, code: "SNAPSHOT_QUIESCE_ACTIVE" });
        }
        this.assertWriteEpochAllowed(o, "admin:" + op);
      }
      // v3.7 P0: Internal privileged ops (`db_import`, `bridge_replay_op`, `config_set`, `bgsave`, `slowlog_reset`, `overview`)
      // execute via the dedicated `rr_admin` ACL connection — ZERO global temporary unfencing!
      const privilegedOps = new Set(["overview", "db_flush", "db_import", "bridge_replay_op", "bgsave", "config_set", "slowlog_reset", "backup_create", "backup_restore", "snapshot_restore"]);
      const r = privilegedOps.has(op) ? this.getAdminClient(db) : this.getClient(db);
      if (op === "overview") return this.getRedisSummary();
      if (op === "backup_list") return this.backupMgr.getStatus();
      if (op === "backup_create") return this.backupMgr.createBackup({ trigger: p.trigger || "manual", encrypt: p.encrypt });
      if (op === "backup_verify") return this.backupMgr.verifyBackup(p.backupId);
      if (op === "backup_restore") {
        if (p.confirm !== "RESTORE") throw Object.assign(new Error('Confirmation "RESTORE" required'), { statusCode: 400 });
        return this.backupMgr.restoreBackup(String(p.backupId || ""));
      }
      if (op === "keys_scan") {
        const pattern = String(p.pattern || "*").trim() || "*";
        let cursor = String(p.cursor || "0");
        const count = Math.min(200, Number(p.count || 60));
        const typeFilter = String(p.type || "all").toLowerCase();
        const dbsize = await r.dbsize();
        const collected = [], seen = new Set();
        for (let pass = 0; pass < 15 && collected.length < count; pass++) {
          if (o.signal && o.signal.aborted) throw Object.assign(new Error("Scan cancelled"), { statusCode: 499 });
          const [nc, batch] = await r.scan(cursor, "MATCH", pattern, "COUNT", 100);
          cursor = nc;
          for (const k of batch) { if (!seen.has(k)) { seen.add(k); collected.push(k); } }
          if (cursor === "0") break;
        }
        const items = [];
        if (collected.length) {
          const pipe = r.pipeline();
          for (const k of collected) { pipe.type(k); pipe.ttl(k); pipe.call("MEMORY", "USAGE", k); }
          const out = await pipe.exec();
          for (let i = 0; i < collected.length; i++) {
            const t = (out[i * 3] && out[i * 3][1]) || "unknown";
            if (typeFilter !== "all" && t !== typeFilter) continue;
            items.push({ key: collected[i], type: t, ttl: out[i * 3 + 1] ? out[i * 3 + 1][1] : -1, memBytes: Number((out[i * 3 + 2] && out[i * 3 + 2][1]) || 0) });
          }
        }
        return { db, dbsize, nextCursor: cursor, items };
      }
      if (op === "key_get") {
        const key = String(p.key || "");
        const type = await r.type(key);
        if (type === "none") throw Object.assign(new Error("Key not found"), { statusCode: 404 });
        const [ttl, memBytes, encoding] = await Promise.all([r.ttl(key), r.call("MEMORY", "USAGE", key).catch(() => 0), r.call("OBJECT", "ENCODING", key).catch(() => "unknown")]);
        let value = null, length = 0, truncated = false;
        if (type === "string") { value = await r.get(key); length = Buffer.byteLength(value || "", "utf8"); }
        else if (type === "hash") {
          length = await r.hlen(key);
          if (length <= MAX_COLLECTION_PREVIEW) value = await r.hgetall(key);
          else { const [, rp] = await r.hscan(key, "0", "COUNT", MAX_COLLECTION_PREVIEW); value = {}; for (let i = 0; i < rp.length; i += 2) value[rp[i]] = rp[i + 1]; truncated = true; }
        } else if (type === "list") { length = await r.llen(key); value = await r.lrange(key, 0, MAX_COLLECTION_PREVIEW - 1); truncated = length > MAX_COLLECTION_PREVIEW; }
        else if (type === "set") {
          length = await r.scard(key);
          if (length <= MAX_COLLECTION_PREVIEW) value = await r.smembers(key);
          else { const [, m] = await r.sscan(key, "0", "COUNT", MAX_COLLECTION_PREVIEW); value = m.slice(0, MAX_COLLECTION_PREVIEW); truncated = true; }
        } else if (type === "zset") {
          length = await r.zcard(key);
          const raw = await r.zrange(key, 0, MAX_COLLECTION_PREVIEW - 1, "WITHSCORES");
          value = []; for (let i = 0; i < raw.length; i += 2) value.push({ member: raw[i], score: Number(raw[i + 1]) });
          truncated = length > MAX_COLLECTION_PREVIEW;
        } else value = "(Unsupported preview type: " + type + ")";
        return { db, key, type, ttl, memBytes: Number(memBytes || 0), encoding, length, truncated, value };
      }
      if (op === "key_set") {
        const key = String(p.key || "").trim(), type = String(p.type || "string").toLowerCase();
        const ttl = p.ttl !== undefined && p.ttl !== "" && p.ttl !== null ? Number(p.ttl) : -1;
        if (!key) throw Object.assign(new Error("Key required"), { statusCode: 400 });
        if (!VALID_KEY_TYPES.has(type)) throw Object.assign(new Error("Unsupported key type '" + type + "'"), { statusCode: 400 });
        const tx = r.multi();
        if (type === "string") {
          const val = typeof p.value === "string" ? p.value : JSON.stringify(p.value !== undefined ? p.value : "");
          if (ttl > 0) tx.set(key, val, "EX", ttl); else tx.set(key, val);
        } else if (type === "hash") {
          const obj = typeof p.value === "string" ? JSON.parse(p.value) : p.value;
          if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Object.assign(new Error("Hash value must be a JSON object"), { statusCode: 400 });
          tx.del(key); if (Object.keys(obj).length) tx.hset(key, obj); if (ttl > 0) tx.expire(key, ttl);
        } else if (type === "list") {
          const arr = typeof p.value === "string" ? JSON.parse(p.value) : p.value;
          if (!Array.isArray(arr)) throw Object.assign(new Error("List value must be a JSON array"), { statusCode: 400 });
          tx.del(key); if (arr.length) tx.rpush(key, ...arr.map(String)); if (ttl > 0) tx.expire(key, ttl);
        } else if (type === "set") {
          const arr = typeof p.value === "string" ? JSON.parse(p.value) : p.value;
          if (!Array.isArray(arr)) throw Object.assign(new Error("Set value must be a JSON array"), { statusCode: 400 });
          tx.del(key); if (arr.length) tx.sadd(key, ...arr.map(String)); if (ttl > 0) tx.expire(key, ttl);
        } else if (type === "zset") {
          const arr = typeof p.value === "string" ? JSON.parse(p.value) : p.value;
          if (!Array.isArray(arr)) throw Object.assign(new Error("ZSet value must be a JSON array"), { statusCode: 400 });
          tx.del(key);
          if (arr.length) { const flat = []; for (const it of arr) flat.push(Number(it.score || 0), String(it.member !== undefined ? it.member : it)); tx.zadd(key, ...flat); }
          if (ttl > 0) tx.expire(key, ttl);
        }
        const txRes = await tx.exec();
        const txErr = txRes && txRes.find(([e]) => e);
        if (txErr) throw txErr[0];
        writeAudit("[ADMIN_SET] DB:" + db + " | " + type.toUpperCase() + " " + key);
        return { saved: true };
      }
      if (op === "key_delete") {
        const keys = (Array.isArray(p.keys) ? p.keys : [p.key]).filter(Boolean);
        if (!keys.length) throw Object.assign(new Error("Key(s) required"), { statusCode: 400 });
        const removed = await r.unlink(...keys);
        writeAudit("[ADMIN_DEL] DB:" + db + " | count=" + removed);
        return { removed };
      }
      if (op === "key_rename") { await r.rename(String(p.oldKey), String(p.newKey)); writeAudit("[ADMIN_RENAME] DB:" + db + " | " + p.oldKey + " -> " + p.newKey); return { newKey: String(p.newKey) }; }
      if (op === "key_ttl") { const ttl = Number(p.ttl); if (ttl > 0) await r.expire(String(p.key), ttl); else await r.persist(String(p.key)); writeAudit("[ADMIN_TTL] DB:" + db + " | key=" + p.key + " | ttl=" + (ttl > 0 ? ttl : -1)); return { ttl: ttl > 0 ? ttl : -1 }; }
      if (op === "db_flush") { if (p.confirm !== "FLUSH") throw Object.assign(new Error("Confirmation required"), { statusCode: 400 }); await r.flushdb(); writeAudit("[ADMIN_FLUSH] DB:" + db); return { flushed: true, db }; }
      if (op === "db_analyze" || op === "db_insights") {
        const dbsize = await r.dbsize();
        let cursor = "0"; const sampled = [];
        for (let i = 0; i < 15 && sampled.length < 400; i++) { const [nc, b] = await r.scan(cursor, "COUNT", 100); sampled.push(...b); cursor = nc; if (cursor === "0") break; }
        const uniq = Array.from(new Set(sampled)).slice(0, 400);
        const byType = {}, byPrefix = {}, topKeys = [];
        const ttlBuckets = { persistent: 0, under5m: 0, under1h: 0, under24h: 0, over24h: 0 };
        let totalBytes = 0, expiring = 0;
        if (uniq.length) {
          const pipe = r.pipeline();
          for (const k of uniq) { pipe.type(k); pipe.ttl(k); pipe.call("MEMORY", "USAGE", k); }
          const res = await pipe.exec();
          for (let i = 0; i < uniq.length; i++) {
            const k = uniq[i], t = (res[i * 3] && res[i * 3][1]) || "unknown", ttl = res[i * 3 + 1] ? res[i * 3 + 1][1] : -1, mem = Number((res[i * 3 + 2] && res[i * 3 + 2][1]) || 0);
            byType[t] = (byType[t] || 0) + 1;
            if (ttl < 0) ttlBuckets.persistent++; else { expiring++; if (ttl < 300) ttlBuckets.under5m++; else if (ttl < 3600) ttlBuckets.under1h++; else if (ttl < 86400) ttlBuckets.under24h++; else ttlBuckets.over24h++; }
            totalBytes += mem;
            const pfx = k.includes(":") ? k.split(":")[0] + ":*" : "(no prefix)";
            if (!byPrefix[pfx]) byPrefix[pfx] = { prefix: pfx, count: 0, bytes: 0 };
            byPrefix[pfx].count++; byPrefix[pfx].bytes += mem;
            topKeys.push({ key: k, type: t, ttl, bytes: mem });
          }
        }
        topKeys.sort((a, b) => b.bytes - a.bytes);
        return {
          db, dbsize, sampled: uniq.length, totalSampledBytes: totalBytes, expiringCount: expiring, persistentCount: uniq.length - expiring,
          ttlBuckets, byType, prefixes: Object.values(byPrefix).sort((a, b) => b.bytes - a.bytes).slice(0, 15), topKeys: topKeys.slice(0, 15),
          topCommands: Array.from(this.commandFreq.entries()).map(([command, count]) => ({ command, count })).sort((a, b) => b.count - a.count).slice(0, 12)
        };
      }
      if (op === "db_export") {
        this.activeSnapshotExports++;
        try {
        let cursor = String(p.cursor || "0");
        const maxKeys = Math.max(1, Math.min(1000, Number(p.maxKeys || DEFAULT_EXPORT_MAX_KEYS)));
        const maxKeyBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Number(p.maxKeyBytes || DEFAULT_EXPORT_MAX_KEY_BYTES)));
        const maxTotalBytes = Math.max(4096, Math.min(3 * 1024 * 1024, Number(p.maxTotalBytes || DEFAULT_EXPORT_MAX_TOTAL_BYTES)));
        const records = [], skippedKeys = []; let totalBytes = 0, stopReason = null;
        const seenInPage = new Set();
        for (let pass = 0; pass < 30 && records.length < maxKeys; pass++) {
          if (o.signal && o.signal.aborted) throw Object.assign(new Error("Export cancelled"), { statusCode: 499 });
          const [nc, batch] = await r.scan(cursor, "COUNT", Math.min(100, maxKeys - records.length));
          cursor = nc;
          const uniqueBatch = batch.filter((k) => { if (seenInPage.has(k)) return false; seenInPage.add(k); return true; });
          if (uniqueBatch.length) {
            const mp = r.pipeline(); for (const k of uniqueBatch) { mp.type(k); mp.pttl(k); mp.call("MEMORY", "USAGE", k); }
            const mr = await mp.exec(); const eligible = [];
            for (let i = 0; i < uniqueBatch.length; i++) {
              const k = uniqueBatch[i], t = mr[i * 3] && mr[i * 3][1], pttl = mr[i * 3 + 1] ? Number(mr[i * 3 + 1][1]) : -1, mem = Number((mr[i * 3 + 2] && mr[i * 3 + 2][1]) || 0);
              if (t === "none" || pttl === -2) continue;
              if (!VALID_KEY_TYPES.has(t)) { skippedKeys.push({ key: k, type: t || "unknown", bytes: mem, reason: "unsupported_type" }); continue; }
              if (mem > maxKeyBytes) { skippedKeys.push({ key: k, type: t, bytes: mem, reason: "exceeds_maxKeyBytes" }); continue; }
              const ttl = pttl > 0 ? Math.max(1, Math.ceil(pttl / 1000)) : -1;
              eligible.push({ key: k, type: t, ttl, pttl, mem });
            }
            if (eligible.length) {
              const vp = r.pipeline();
              for (const it of eligible) {
                if (it.type === "string") vp.get(it.key); else if (it.type === "hash") vp.hgetall(it.key);
                else if (it.type === "list") vp.lrange(it.key, 0, -1); else if (it.type === "set") vp.smembers(it.key);
                else if (it.type === "zset") vp.zrange(it.key, 0, -1, "WITHSCORES");
              }
              const vr = await vp.exec();
              for (let i = 0; i < eligible.length; i++) {
                const it = eligible[i], [err, rv] = vr[i] || [null, null];
                if (err || rv === null || rv === undefined) continue;
                let val = rv;
                if (it.type === "zset" && Array.isArray(rv)) { val = []; for (let j = 0; j < rv.length; j += 2) val.push({ member: rv[j], score: Number(rv[j + 1]) }); }
                const recObj = { key: it.key, type: it.type, ttl: it.ttl, pttl: it.pttl, value: val };
                const recBytes = Buffer.byteLength(JSON.stringify(recObj), "utf8");
                if (recBytes > maxKeyBytes) { skippedKeys.push({ key: it.key, type: it.type, bytes: recBytes, reason: "serialized_exceeds_maxKeyBytes" }); continue; }
                if (totalBytes + recBytes > maxTotalBytes) { stopReason = "maxTotalBytes_reached"; break; }
                totalBytes += recBytes; records.push(recObj);
                if (records.length >= maxKeys) { stopReason = "maxKeys_reached"; break; }
              }
            }
          }
          if (cursor === "0" || stopReason) break;
        }
        writeAudit("[ADMIN_EXPORT] DB:" + db + " | exported=" + records.length + " | skipped=" + skippedKeys.length);
        return { db, nextCursor: cursor, hasMore: cursor !== "0", stopReason, count: records.length, totalBytes, skippedCount: skippedKeys.length, skippedKeys: skippedKeys.slice(0, 100), records };
        } finally {
          this.activeSnapshotExports = Math.max(0, this.activeSnapshotExports - 1);
        }
      }
      if (op === "db_import") {
        const operationId = String(p.operationId || ("imp_" + crypto.randomBytes(6).toString("hex")));
        const recs = Array.isArray(p.records) ? p.records.slice(0, 2000) : [];
        if (p.flushBeforeImport === true) {
          await r.flushdb();
        }
        if (!recs.length && p.flushBeforeImport !== true) throw Object.assign(new Error("No records provided"), { statusCode: 400 });
        let imported = 0; const failed = [];
        for (let off = 0; off < recs.length; off += 50) {
          if (o.signal && o.signal.aborted) throw Object.assign(new Error("Import cancelled at offset " + off), { statusCode: 499 });
          const chunk = recs.slice(off, off + 50), pipe = r.pipeline(), tracking = []; let cmdCursor = 0;
          for (const rec of chunk) {
            const schemaErr = this.validateImportRecord(rec);
            if (schemaErr) { failed.push({ key: (rec && rec.key) ? String(rec.key) : "(invalid)", error: schemaErr }); continue; }
            const t = String(rec.type || "string").toLowerCase();
            const pttl = rec.pttl !== undefined ? Number(rec.pttl) : -1;
            const ttl = Number(rec.ttl !== undefined ? rec.ttl : -1);
            const startIdx = cmdCursor;
            const applyExpiry = () => {
              if (pttl > 0) { pipe.pexpire(rec.key, Math.round(pttl)); cmdCursor += 1; }
              else if (ttl > 0) { pipe.expire(rec.key, Math.round(ttl)); cmdCursor += 1; }
            };
            if (t === "string") {
              const v = typeof rec.value === "string" ? rec.value : JSON.stringify(rec.value !== undefined ? rec.value : "");
              if (pttl > 0) pipe.set(rec.key, v, "PX", Math.round(pttl));
              else if (ttl > 0) pipe.set(rec.key, v, "EX", Math.round(ttl));
              else pipe.set(rec.key, v);
              cmdCursor += 1;
            }
            else if (t === "hash") { pipe.del(rec.key); cmdCursor += 1; if (Object.keys(rec.value).length) { pipe.hset(rec.key, rec.value); cmdCursor += 1; } applyExpiry(); }
            else if (t === "list") { pipe.del(rec.key); cmdCursor += 1; if (rec.value.length) { pipe.rpush(rec.key, ...rec.value.map(String)); cmdCursor += 1; } applyExpiry(); }
            else if (t === "set") { pipe.del(rec.key); cmdCursor += 1; if (rec.value.length) { pipe.sadd(rec.key, ...rec.value.map(String)); cmdCursor += 1; } applyExpiry(); }
            else if (t === "zset") { pipe.del(rec.key); cmdCursor += 1; const flat = []; for (const it of rec.value) flat.push(Number(it.score || 0), String(it.member !== undefined ? it.member : it)); if (flat.length) { pipe.zadd(rec.key, ...flat); cmdCursor += 1; } applyExpiry(); }
            tracking.push({ key: rec.key, startIdx, endIdx: cmdCursor });
          }
          if (!tracking.length) continue;
          const execRes = await pipe.exec();
          for (const item of tracking) {
            let recError = null;
            for (let idx = item.startIdx; idx < item.endIdx; idx++) {
              const tuple = execRes && execRes[idx];
              if (!tuple) { recError = "Missing pipeline response"; break; }
              if (tuple[0]) { recError = tuple[0].message || String(tuple[0]); break; }
            }
            if (recError) failed.push({ key: item.key, error: recError }); else imported++;
          }
        }
        writeAudit("[ADMIN_IMPORT] op=" + operationId + " | DB:" + db + " | ok=" + imported + " | failed=" + failed.length);
        return { operationId, total: recs.length, imported, failedCount: failed.length, partial: failed.length > 0 && imported > 0, allSucceeded: failed.length === 0, failed: failed.slice(0, 100) };
      }
      if (op === "snapshot_export") {
        const dbCap = Math.max(1, Math.min(32, Number(this.cfg.configuredDbCount || 16)));
        const maxTotalBytes = Math.max(4096, Math.min(3 * 1024 * 1024, Number(p.maxTotalBytes || DEFAULT_EXPORT_MAX_TOTAL_BYTES)));
        const maxKeys = Math.max(1, Math.min(2000, Number(p.maxKeys || 1000)));
        const allRecords = [];
        let totalBytes = 0;
        let truncated = false;
        for (let d = 0; d < dbCap; d++) {
          if (allRecords.length >= maxKeys || totalBytes >= maxTotalBytes) { truncated = true; break; }
          const dbClient = this.getClient(d);
          const sz = await dbClient.dbsize().catch(() => 0);
          if (!sz) continue;
          const exp = await this.handleAdminOp("db_export", {
            db: d,
            maxKeys: maxKeys - allRecords.length,
            maxTotalBytes: Math.max(4096, maxTotalBytes - totalBytes)
          }, opts);
          for (const rec of (exp.records || [])) {
            allRecords.push({ db: d, key: rec.key, type: rec.type, ttl: rec.ttl, pttl: rec.pttl, value: rec.value });
          }
          totalBytes += Number(exp.totalBytes || 0);
          if (exp.hasMore) truncated = true;
        }
        const sha256 = crypto.createHash("sha256").update(JSON.stringify(allRecords), "utf8").digest("hex");
        writeAudit("[SNAPSHOT_EXPORT] keys=" + allRecords.length + " bytes=" + totalBytes + " truncated=" + truncated);
        return {
          format: "rr-snap-v1",
          nodeId: this.cfg.nodeId || "",
          createdAt: new Date().toISOString(),
          count: allRecords.length,
          totalBytes,
          truncated,
          sha256,
          records: allRecords
        };
      }
      if (op === "snapshot_restore") {
        if (p.confirm !== "RESTORE") throw Object.assign(new Error('Confirmation "RESTORE" required'), { statusCode: 400 });
        const recs = Array.isArray(p.records) ? p.records.slice(0, 5000) : [];
        if (p.sha256) {
          const actual = crypto.createHash("sha256").update(JSON.stringify(recs), "utf8").digest("hex");
          if (actual !== String(p.sha256).trim().toLowerCase()) {
            throw Object.assign(new Error("Snapshot SHA-256 verification failed"), { statusCode: 400, code: "SNAPSHOT_SHA_MISMATCH" });
          }
        }
        const byDb = new Map();
        for (const rec of recs) {
          const d = this.validateDb(rec && rec.db !== undefined ? rec.db : 0);
          if (!byDb.has(d)) byDb.set(d, []);
          byDb.get(d).push(rec);
        }
        if (p.flushBeforeImport === true) {
          await this.getAdminClient(0).flushall();
        }
        let imported = 0;
        const failed = [];
        for (const [d, dbRecs] of byDb.entries()) {
          const res = await this.handleAdminOp("db_import", { db: d, records: dbRecs, flushBeforeImport: false }, opts);
          imported += Number(res.imported || 0);
          for (const f of (res.failed || [])) failed.push({ db: d, ...f });
        }
        writeAudit("[SNAPSHOT_RESTORE] ok=" + imported + " failed=" + failed.length);
        return { restored: true, total: recs.length, imported, failedCount: failed.length, failed: failed.slice(0, 100) };
      }
      if (op === "benchmark") {
        const ops = Math.max(20, Math.min(500, Number(p.ops || 100))), opType = String(p.opType || "PING").toUpperCase();
        const lats = [], tStart = performance.now();
        for (let i = 0; i < ops; i++) {
          const t0 = performance.now();
          if (opType === "SETGET") { const k = "__redrelay_bench_" + (i % 10); await r.set(k, "v_" + i, "EX", 10); await r.get(k); }
          else await r.ping();
          lats.push(performance.now() - t0);
        }
        const totalMs = performance.now() - tStart; lats.sort((a, b) => a - b);
        const pct = (q) => Number((lats[Math.min(lats.length - 1, Math.floor(lats.length * q))] || 0).toFixed(2));
        return { db, opType, ops, scope: "local_phone_redis_only", totalMs: Number(totalMs.toFixed(1)), opsPerSec: Math.round((ops * (opType === "SETGET" ? 2 : 1)) / (totalMs / 1000)), avgMs: Number((lats.reduce((a, b) => a + b, 0) / lats.length).toFixed(2)), p50Ms: pct(0.50), p95Ms: pct(0.95), p99Ms: pct(0.99) };
      }
      if (op === "bgsave") { await this.getAdminClient(0).bgsave(); writeAudit("[ADMIN_BGSAVE] Local RDB snapshot triggered"); return { saved: true, scope: "local_rdb_snapshot", message: "Local Redis RDB snapshot triggered (BGSAVE)" }; }
      if (op === "config_set") {
        if (p.maxmemory) { const mm = String(p.maxmemory).trim().toLowerCase(); if (!/^\d+(mb|gb|m|g|kb|k)$/.test(mm)) throw Object.assign(new Error("Invalid maxmemory format"), { statusCode: 400 }); await this.getAdminClient(0).call("CONFIG", "SET", "maxmemory", mm); this.cfg.redisMaxMemory = mm; }
        if (p.policy) { const pol = String(p.policy).trim(); if (!VALID_EVICTION_POLICIES.has(pol)) throw Object.assign(new Error("Invalid eviction policy"), { statusCode: 400 }); await this.getAdminClient(0).call("CONFIG", "SET", "maxmemory-policy", pol); this.cfg.redisEvictionPolicy = pol; }
        saveConfig(this.cfg); writeAudit("[ADMIN_CFG] maxmemory=" + this.cfg.redisMaxMemory + " policy=" + this.cfg.redisEvictionPolicy); return { updated: true };
      }
      if (op === "bridge_replay_op") {
        // Atomic OOM-safe & error-safe Lua dedup replay (pre-reserves marker BEFORE mutation, cleans up on command error!)
        const opId = String(p.opId || "").trim();
        const cmdArr = Array.isArray(p.cmd) ? p.cmd : [];
        if (!opId || !cmdArr.length) throw Object.assign(new Error("opId and cmd required for bridge_replay_op"), { statusCode: 400 });
        if (!areAllArgsPrimitives(cmdArr)) throw Object.assign(new Error("Invalid bridge replay args"), { statusCode: 400 });
        const cu = String(cmdArr[0]).toUpperCase();
        const REPLAY_SAFE_CMDS = new Set(["SET", "SETEX", "PSETEX", "SETNX", "MSET", "DEL", "UNLINK", "INCR", "INCRBY", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "PERSIST", "HSET", "HMSET", "HDEL"]);
        if (!REPLAY_SAFE_CMDS.has(cu)) {
          throw Object.assign(new Error("Command '" + cu + "' is not eligible for automatic idempotent bridge replay"), { statusCode: 422, code: "NON_IDEMPOTENT_REPLAY_UNSUPPORTED" });
        }
        this.assertNotReservedInternalKey(cu, cmdArr.slice(1));

        // Redis Cluster multi-key safety: reject multi-key cross-slot replay & hash-tag single-key marker to same slot!
        const isCluster = Boolean(this.cfg && this.cfg.isCluster);
        if (isCluster && (cu === "MSET" || ((cu === "DEL" || cu === "UNLINK") && cmdArr.length > 2))) {
          throw Object.assign(new Error("Multi-key command '" + cu + "' cannot be atomically deduplicated across Redis Cluster slots"), { statusCode: 422, code: "CLUSTER_MULTIKEY_REPLAY_UNSUPPORTED" });
        }
        const primaryKey = String(cmdArr[1] || "");
        const markerKey = isCluster && primaryKey ? ("__rr_bop:{" + primaryKey + "}:" + opId) : ("__rr_bop:" + opId);
        const markerTtlSec = Math.max(60, Math.min(30 * 86400, Number(p.markerTtlSec || 7 * 86400)));
        const nowMs = Date.now();
        const expAtMs = p.expiresAt ? new Date(p.expiresAt).getTime() : null;
        if (expAtMs !== null && Number.isFinite(expAtMs) && expAtMs <= nowMs && (cu === "SET" || cu === "SETEX" || cu === "PSETEX" || cu === "SETNX")) {
          const already = await r.set(markerKey, "expired", "EX", markerTtlSec, "NX");
          return { opId, applied: true, duplicateSkipped: already !== "OK", expiredSkipped: true, result: null };
        }
        if (typeof r.eval !== "function") {
          throw Object.assign(new Error("Target Redis client does not support atomic Lua EVAL required for duplicate-safe bridge replay"), { statusCode: 503, code: "ATOMIC_DEDUP_UNAVAILABLE" });
        }
        let replayCmd = cu;
        let args = cmdArr.slice(1).map(String);
        if (expAtMs !== null && Number.isFinite(expAtMs) && expAtMs > nowMs) {
          const remMs = Math.max(100, Math.round(expAtMs - nowMs));
          if (cu === "SETEX" || cu === "PSETEX") {
            replayCmd = "PSETEX";
            args = [String(cmdArr[1]), String(remMs), String(cmdArr[3] ?? "")];
          } else if (cu === "SET" && cmdArr.length >= 5) {
            const cleaned = [String(cmdArr[1]), String(cmdArr[2] ?? "")];
            for (let i = 3; i < cmdArr.length; i++) {
              const opt = String(cmdArr[i]).toUpperCase();
              if (opt === "EX" || opt === "PX") { i++; continue; }
              cleaned.push(String(cmdArr[i]));
            }
            cleaned.push("PX", String(remMs));
            args = cleaned;
          }
        }
        const luaScript = [
          "if redis.call('EXISTS', KEYS[1]) == 1 then return {1, 'DUPLICATE'} end",
          "redis.call('SET', KEYS[1], 'pending', 'EX', ARGV[1])",
          "local ok, res = pcall(redis.call, unpack(ARGV, 2))",
          "if not ok then",
          "  redis.call('DEL', KEYS[1])",
          "  return redis.error_reply(type(res) == 'table' and res.err or tostring(res))",
          "end",
          "redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])",
          "return {0, res}"
        ].join("\n");
        const out = await r.eval(luaScript, 1, markerKey, String(markerTtlSec), replayCmd, ...args);
        const isDup = Array.isArray(out) && Number(out[0]) === 1;
        return { opId, applied: true, duplicateSkipped: isDup, result: isDup ? null : (Array.isArray(out) ? out[1] : out) };
      }
      if (op === "slowlog_reset") { await this.getAdminClient(0).call("SLOWLOG", "RESET"); writeAudit("[ADMIN_SLOWLOG_RESET] Slowlog cleared"); return { reset: true }; }
      throw Object.assign(new Error("Unknown admin op: " + op), { statusCode: 400 });
    }, { isWrite: writeOps.has(op), signal: o.signal, deadlineMs: o.deadlineMs, onState: o.onState });
  }
}

module.exports = { RedisManager };
