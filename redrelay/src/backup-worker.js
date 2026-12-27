"use strict";

const dns = require("dns").promises;
const net = require("net");
const { isPrivateOrReservedIp } = require("./direct-peer-manager");
const { writeAudit } = require("./security");

const DEFAULT_FLUSH_INTERVAL_MS = 3000;
const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30000;
const MAX_PENDING_DIRTY_KEYS = 10000;
const DEFAULT_COLLECTION_NAME = "redrelay_kv_backups";
const TURSO_CREATE_TABLE_SQL = "CREATE TABLE IF NOT EXISTS redrelay_backups (owner_id TEXT NOT NULL, logical_node_id TEXT NOT NULL, db INTEGER NOT NULL, key TEXT NOT NULL, dump_b64 TEXT NOT NULL, expire_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY (owner_id, logical_node_id, db, key))";
const TURSO_UPSERT_SQL = "INSERT INTO redrelay_backups (owner_id, logical_node_id, db, key, dump_b64, expire_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(owner_id, logical_node_id, db, key) DO UPDATE SET dump_b64=excluded.dump_b64, expire_at=excluded.expire_at, updated_at=excluded.updated_at";
const TURSO_DELETE_KEY_SQL = "DELETE FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ? AND db = ? AND key = ?";
const TURSO_DELETE_DB_SQL = "DELETE FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ? AND db = ?";

async function normalizeAndValidateTursoUrl(rawUrl, lookupFn, allowLocalTestMode) {
  let s = String(rawUrl || "").trim();
  if (!s) throw new Error("Missing tursoUrl");
  if (/^libsql:\/\//i.test(s)) s = "https://" + s.slice(9);
  let u;
  try { u = new URL(s); } catch { throw new Error("Invalid tursoUrl"); }
  if (u.protocol !== "https:" && !(allowLocalTestMode && u.protocol === "http:")) {
    throw new Error("tursoUrl must use https:// or libsql://");
  }
  if (u.username || u.password) throw new Error("tursoUrl must not contain embedded credentials");
  if (u.search || u.hash) throw new Error("tursoUrl must not contain query parameters or fragments");
  const host = u.hostname.toLowerCase();
  if (!allowLocalTestMode) {
    if (net.isIP(host) || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || !host.endsWith(".turso.io") || host.length <= 9) {
      throw new Error("tursoUrl must use a public *.turso.io hostname");
    }
    const doLookup = lookupFn || ((h) => dns.lookup(h, { all: true, verbatim: true }));
    const records = await doLookup(host);
    if (!Array.isArray(records) || !records.length) throw new Error("tursoUrl hostname resolved to no addresses");
    for (const r of records) {
      if (!r || isPrivateOrReservedIp(r.address)) throw new Error("tursoUrl resolves to blocked private/reserved IP");
    }
  }
  return (u.protocol + "//" + u.host).replace(/\/+$/, "");
}

function libsqlArg(val) {
  if (val === null || val === undefined) return { type: "null" };
  if (typeof val === "number" && Number.isFinite(val)) return { type: "integer", value: String(Math.trunc(val)) };
  return { type: "text", value: String(val) };
}

function parseLibsqlCell(cell) {
  if (!cell || cell.type === "null") return null;
  if (cell.type === "integer") return Number(cell.value);
  if (cell.type === "float") return Number(cell.value);
  return cell.value !== undefined ? String(cell.value) : null;
}

function keyId(db, key) {
  return String(Number(db || 0)) + "\u0000" + String(key);
}

function toDumpBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw && typeof raw === "object") {
    // Handle MongoDB BSON Binary objects
    if (Buffer.isBuffer(raw.buffer)) return raw.buffer;
    if (raw.buffer instanceof Uint8Array) return Buffer.from(raw.buffer);
    if (raw.$binary && raw.$binary.base64) return Buffer.from(raw.$binary.base64, "base64");
  }
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  if (typeof raw === "string") return Buffer.from(raw, "binary");
  return null;
}

class BackupWorker {
  constructor(cfg, redisMgr, opts) {
    const o = opts || {};
    this.cfg = cfg || {};
    this.redisMgr = redisMgr;

    this.backupEnabled = false;
    this.backupProvider = "none"; // "none" | "mongodb" | "turso"
    this.byoMongoUri = null;
    this.tursoUrl = null;
    this.tursoAuthToken = null;
    this._tursoTableReady = false;
    this._tursoValidatedUrl = null;
    this.ownerId = String(o.ownerId || this.cfg.ownerId || "");
    this.logicalNodeId = String(o.logicalNodeId || this.cfg.logicalNodeId || this.cfg.nodeId || "");
    this.collectionName = String(o.collectionName || DEFAULT_COLLECTION_NAME);

    this.flushIntervalMs = Math.max(50, Number(o.flushIntervalMs || DEFAULT_FLUSH_INTERVAL_MS));
    this.batchSize = Math.max(1, Number(o.batchSize || DEFAULT_BATCH_SIZE));
    this.failureThreshold = Math.max(1, Number(o.failureThreshold || DEFAULT_FAILURE_THRESHOLD));
    this.circuitCooldownMs = Math.max(500, Number(o.circuitCooldownMs || DEFAULT_CIRCUIT_COOLDOWN_MS));

    // Injectable adapters/fetch for offline unit tests.
    this._mongoFactory = typeof o.mongoFactory === "function" ? o.mongoFactory : null;
    this._fetchImpl = typeof o.fetchImpl === "function" ? o.fetchImpl : (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    this._tursoLookupFn = typeof o.tursoLookupFn === "function" ? o.tursoLookupFn : null;
    this._allowLocalTursoForTest = Boolean(o.allowLocalTursoForTest);
    this._mongoClient = null;
    this._collection = null;
    this._connectedUri = null;

    // Coalescing mutation queues.
    this.dirtyKeys = new Map();   // "db\0key" -> { db, key }
    this.deletedKeys = new Map(); // "db\0key" -> { db, key }
    this.flushedDbs = new Set();  // Set<number>

    this._flushTimer = null;
    this._flushInFlight = false;
    this._immediateScheduled = false;

    // Circuit breaker state so slow/unreachable BYO-MongoDB NEVER blocks or fails Redis commands.
    this.circuit = {
      state: "closed", // "closed" | "open" | "half_open"
      consecutiveFailures: 0,
      openUntilMs: 0,
      lastError: ""
    };

    this.stats = {
      markedDirty: 0,
      markedDeleted: 0,
      flushCount: 0,
      bulkWriteCalls: 0,
      upsertedOps: 0,
      deletedOps: 0,
      restoredKeys: 0,
      restoreSkippedExpired: 0,
      restoreFailedKeys: 0,
      circuitDrops: 0,
      errors: 0,
      lastFlushAt: null,
      lastRestoreAt: null
    };
  }

  isEnabled() {
    if (!this.backupEnabled) return false;
    if (this.backupProvider === "turso") return Boolean(this.tursoUrl && this.tursoAuthToken);
    return Boolean(this.backupProvider === "mongodb" && this.byoMongoUri);
  }

  _startTimer() {
    if (this._flushTimer) return;
    this._flushTimer = setInterval(() => {
      this.flush().catch(() => {});
    }, this.flushIntervalMs);
    if (typeof this._flushTimer.unref === "function") this._flushTimer.unref();
  }

  _stopTimer() {
    if (this._flushTimer) {
      clearInterval(this._flushTimer);
      this._flushTimer = null;
    }
  }

  async _closeMongo() {
    const cli = this._mongoClient;
    this._mongoClient = null;
    this._collection = null;
    this._connectedUri = null;
    if (cli && typeof cli.close === "function") {
      try { await cli.close(); } catch {}
    }
  }

  applyConfig(msg) {
    const m = msg && typeof msg === "object" ? msg : {};
    if (m.ownerId) this.ownerId = String(m.ownerId);
    if (m.logicalNodeId) this.logicalNodeId = String(m.logicalNodeId);
    const rawProvider = String(m.backupProvider || "").trim().toLowerCase();
    const hasTurso = Boolean(m.tursoUrl && String(m.tursoUrl).trim() && m.tursoAuthToken && String(m.tursoAuthToken).trim());
    const hasMongo = Boolean(m.byoMongoUri && String(m.byoMongoUri).trim());
    const provider = rawProvider || (hasTurso ? "turso" : (hasMongo ? "mongodb" : "none"));

    if (!m.backupEnabled || provider === "none" || (provider === "turso" && !hasTurso) || (provider === "mongodb" && !hasMongo)) {
      this.backupEnabled = false;
      this.backupProvider = "none";
      this.byoMongoUri = null;
      this.tursoUrl = null;
      this.tursoAuthToken = null;
      this._tursoTableReady = false;
      this._tursoValidatedUrl = null;
      this.dirtyKeys.clear();
      this.deletedKeys.clear();
      this.flushedDbs.clear();
      this._stopTimer();
      this._closeMongo().catch(() => {});
      return { backupEnabled: false, backupProvider: "none" };
    }

    if (provider === "turso") {
      const nextUrl = String(m.tursoUrl).trim();
      const nextToken = String(m.tursoAuthToken).trim();
      const changed = this.tursoUrl !== nextUrl || this.tursoAuthToken !== nextToken || this.backupProvider !== "turso";
      this.backupEnabled = true;
      this.backupProvider = "turso";
      this.byoMongoUri = null;
      this.tursoUrl = nextUrl;
      this.tursoAuthToken = nextToken;
      if (changed) {
        this._tursoTableReady = false;
        this._tursoValidatedUrl = null;
        this._closeMongo().catch(() => {});
        this._resetCircuit();
      }
      this._startTimer();
      // Never log tursoAuthToken!
      writeAudit("[BACKUP_WORKER] Turso async backup enabled (node=" + (this.logicalNodeId || "local") + ")");
      return { backupEnabled: true, backupProvider: "turso" };
    }

    const prevProvider = this.backupProvider;
    const nextUri = String(m.byoMongoUri).trim();
    const uriChanged = this._connectedUri && this._connectedUri !== nextUri;
    this.backupEnabled = true;
    this.backupProvider = "mongodb";
    this.tursoUrl = null;
    this.tursoAuthToken = null;
    this._tursoTableReady = false;
    this._tursoValidatedUrl = null;
    this.byoMongoUri = nextUri;
    if (uriChanged || prevProvider !== "mongodb") {
      this._closeMongo().catch(() => {});
      this._resetCircuit();
    }
    this._startTimer();
    // Never log byoMongoUri!
    writeAudit("[BACKUP_WORKER] BYO-MongoDB async backup enabled (node=" + (this.logicalNodeId || "local") + ")");
    return { backupEnabled: true, backupProvider: "mongodb" };
  }

  async _executeTursoPipeline(stmts) {
    if (!this._fetchImpl) throw new Error("fetch() is not available for Turso HTTP pipeline");
    if (!this._tursoValidatedUrl) {
      this._tursoValidatedUrl = await normalizeAndValidateTursoUrl(
        this.tursoUrl,
        this._tursoLookupFn,
        this._allowLocalTursoForTest
      );
    }
    const requests = [];
    if (!this._tursoTableReady) {
      requests.push({ type: "execute", stmt: { sql: TURSO_CREATE_TABLE_SQL } });
    }
    for (const s of stmts) {
      requests.push({ type: "execute", stmt: s });
    }
    requests.push({ type: "close" });

    const res = await this._fetchImpl(this._tursoValidatedUrl + "/v2/pipeline", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + this.tursoAuthToken,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ requests }),
      signal: typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(5000) : undefined
    });
    if (!res || !res.ok) {
      const code = res ? res.status : 0;
      throw new Error("Turso HTTP pipeline failed (HTTP " + code + ")");
    }
    const json = await res.json();
    const results = (json && Array.isArray(json.results)) ? json.results : [];
    for (const r of results) {
      if (r && r.type === "error") {
        throw new Error("Turso SQL error: " + ((r.error && r.error.message) || "pipeline error"));
      }
    }
    this._tursoTableReady = true;
    return results;
  }

  _isCircuitOpen() {
    if (this.circuit.state === "open") {
      if (Date.now() >= this.circuit.openUntilMs) {
        this.circuit.state = "half_open";
        return false;
      }
      return true;
    }
    return false;
  }

  _recordSuccess() {
    this.circuit.consecutiveFailures = 0;
    this.circuit.state = "closed";
    this.circuit.openUntilMs = 0;
    this.circuit.lastError = "";
  }

  _recordFailure(err) {
    this.stats.errors++;
    this.circuit.consecutiveFailures++;
    this.circuit.lastError = (err && err.message) ? String(err.message).slice(0, 160) : "Mongo backup failure";
    if (this.circuit.consecutiveFailures >= this.failureThreshold) {
      this.circuit.state = "open";
      this.circuit.openUntilMs = Date.now() + this.circuitCooldownMs;
      this._collection = null;
    }
  }

  _resetCircuit() {
    this.circuit.state = "closed";
    this.circuit.consecutiveFailures = 0;
    this.circuit.openUntilMs = 0;
    this.circuit.lastError = "";
  }

  async _getCollection() {
    if (!this.isEnabled()) return null;
    if (this._collection && this._connectedUri === this.byoMongoUri) return this._collection;

    if (this._mongoFactory) {
      const res = await this._mongoFactory(this.byoMongoUri, this.collectionName);
      if (res && typeof res.bulkWrite === "function") {
        this._mongoClient = res.client || null;
        this._collection = res;
      } else if (res && res.collection && typeof res.collection.bulkWrite === "function") {
        this._mongoClient = res.client || null;
        this._collection = res.collection;
      } else {
        throw new Error("Invalid mongoFactory return value (collection.bulkWrite required)");
      }
      this._connectedUri = this.byoMongoUri;
      return this._collection;
    }

    // Lazy require mongodb driver only when BYO-MongoDB backup is actually enabled.
    let mongodb;
    try {
      mongodb = require("mongodb");
    } catch {
      throw new Error("Optional 'mongodb' package is not installed; install it to enable Edge BYO-MongoDB backup");
    }
    const client = new mongodb.MongoClient(this.byoMongoUri, {
      serverSelectionTimeoutMS: 3000,
      connectTimeoutMS: 3000,
      socketTimeoutMS: 5000,
      maxPoolSize: 2
    });
    await client.connect();
    const db = client.db();
    this._mongoClient = client;
    this._collection = db.collection(this.collectionName);
    this._connectedUri = this.byoMongoUri;
    return this._collection;
  }

  _getRedisClient(db) {
    if (!this.redisMgr) return null;
    if (typeof this.redisMgr.getAdminClient === "function") {
      try { return this.redisMgr.getAdminClient(db); } catch {}
    }
    if (typeof this.redisMgr.getClient === "function") {
      try { return this.redisMgr.getClient(db); } catch {}
    }
    return null;
  }

  markDirty(db, key) {
    if (!this.isEnabled() || key === undefined || key === null) return;
    const dbNum = Number(db || 0);
    const keyStr = String(key);
    if (!keyStr || keyStr.startsWith("__rr_bop:") || keyStr.startsWith("__rr_internal:")) return;
    const id = keyId(dbNum, keyStr);
    this.deletedKeys.delete(id);
    if (!this.dirtyKeys.has(id) && this.dirtyKeys.size >= MAX_PENDING_DIRTY_KEYS) {
      const oldest = this.dirtyKeys.keys().next().value;
      if (oldest !== undefined) this.dirtyKeys.delete(oldest);
    }
    this.dirtyKeys.set(id, { db: dbNum, key: keyStr });
    this.stats.markedDirty++;
    if (this.dirtyKeys.size >= this.batchSize && !this._immediateScheduled) {
      this._immediateScheduled = true;
      setImmediate(() => {
        this._immediateScheduled = false;
        this.flush().catch(() => {});
      });
    }
  }

  markDeleted(db, key) {
    if (!this.isEnabled() || key === undefined || key === null) return;
    const dbNum = Number(db || 0);
    const keyStr = String(key);
    if (!keyStr || keyStr.startsWith("__rr_bop:") || keyStr.startsWith("__rr_internal:")) return;
    const id = keyId(dbNum, keyStr);
    this.dirtyKeys.delete(id);
    if (!this.deletedKeys.has(id) && this.deletedKeys.size >= MAX_PENDING_DIRTY_KEYS) {
      const oldest = this.deletedKeys.keys().next().value;
      if (oldest !== undefined) this.deletedKeys.delete(oldest);
    }
    this.deletedKeys.set(id, { db: dbNum, key: keyStr });
    this.stats.markedDeleted++;
  }

  markFlushDb(db) {
    if (!this.isEnabled()) return;
    const dbNum = Number(db || 0);
    for (const [id, item] of Array.from(this.dirtyKeys.entries())) {
      if (item.db === dbNum) this.dirtyKeys.delete(id);
    }
    for (const [id, item] of Array.from(this.deletedKeys.entries())) {
      if (item.db === dbNum) this.deletedKeys.delete(id);
    }
    this.flushedDbs.add(dbNum);
  }

  async flush() {
    if (!this.isEnabled() || this._flushInFlight) return { skipped: true, reason: this.isEnabled() ? "in_flight" : "disabled" };
    if (this.dirtyKeys.size === 0 && this.deletedKeys.size === 0 && this.flushedDbs.size === 0) {
      return { skipped: true, reason: "empty" };
    }
    if (this._isCircuitOpen()) {
      this.stats.circuitDrops++;
      return { skipped: true, reason: "circuit_open" };
    }

    // Drain snapshots atomically so concurrent writes during flush land in the next batch.
    const dirtyBatch = Array.from(this.dirtyKeys.values());
    const deletedBatch = Array.from(this.deletedKeys.values());
    const flushedBatch = Array.from(this.flushedDbs.values());
    this.dirtyKeys.clear();
    this.deletedKeys.clear();
    this.flushedDbs.clear();

    this._flushInFlight = true;
    try {
      const ownerId = this.ownerId;
      const logicalNodeId = this.logicalNodeId;
      const now = Date.now();

      if (this.backupProvider === "turso") {
        const stmts = [];
        let upserts = 0;
        let deletes = 0;

        for (const dbNum of flushedBatch) {
          stmts.push({ sql: TURSO_DELETE_DB_SQL, args: [libsqlArg(ownerId), libsqlArg(logicalNodeId), libsqlArg(dbNum)] });
          deletes++;
        }
        for (const item of deletedBatch) {
          stmts.push({ sql: TURSO_DELETE_KEY_SQL, args: [libsqlArg(ownerId), libsqlArg(logicalNodeId), libsqlArg(item.db), libsqlArg(item.key)] });
          deletes++;
        }
        for (const item of dirtyBatch) {
          const cli = this._getRedisClient(item.db);
          if (!cli) continue;
          let dumpRaw;
          let pttlRaw;
          try {
            dumpRaw = typeof cli.callBuffer === "function"
              ? await cli.callBuffer("DUMP", item.key)
              : await cli.call("DUMP", item.key);
            pttlRaw = await cli.call("PTTL", item.key);
          } catch { continue; }
          const dumpBuffer = toDumpBuffer(dumpRaw);
          if (!dumpBuffer) {
            stmts.push({ sql: TURSO_DELETE_KEY_SQL, args: [libsqlArg(ownerId), libsqlArg(logicalNodeId), libsqlArg(item.db), libsqlArg(item.key)] });
            deletes++;
            continue;
          }
          const pttl = Number(pttlRaw);
          const expireAtMs = Number.isFinite(pttl) && pttl > 0 ? (now + pttl) : null;
          stmts.push({
            sql: TURSO_UPSERT_SQL,
            args: [
              libsqlArg(ownerId),
              libsqlArg(logicalNodeId),
              libsqlArg(item.db),
              libsqlArg(item.key),
              libsqlArg(dumpBuffer.toString("base64")),
              libsqlArg(expireAtMs),
              libsqlArg(now)
            ]
          });
          upserts++;
        }
        if (!stmts.length) return { flushed: true, ops: 0, upserts: 0, deletes: 0 };
        await this._executeTursoPipeline(stmts);
        this._recordSuccess();
        this.stats.flushCount++;
        this.stats.bulkWriteCalls++;
        this.stats.upsertedOps += upserts;
        this.stats.deletedOps += deletes;
        this.stats.lastFlushAt = new Date().toISOString();
        return { flushed: true, provider: "turso", ops: stmts.length, upserts, deletes };
      }

      const collection = await this._getCollection();
      if (!collection) return { skipped: true, reason: "no_collection" };

      const ops = [];
      let upserts = 0;
      let deletes = 0;

      for (const dbNum of flushedBatch) {
        ops.push({ deleteMany: { filter: { ownerId, logicalNodeId, db: dbNum } } });
        deletes++;
      }

      for (const item of deletedBatch) {
        ops.push({ deleteOne: { filter: { ownerId, logicalNodeId, db: item.db, key: item.key } } });
        deletes++;
      }

      for (const item of dirtyBatch) {
        const cli = this._getRedisClient(item.db);
        if (!cli) continue;
        let dumpRaw;
        let pttlRaw;
        try {
          dumpRaw = typeof cli.callBuffer === "function"
            ? await cli.callBuffer("DUMP", item.key)
            : await cli.call("DUMP", item.key);
          pttlRaw = await cli.call("PTTL", item.key);
        } catch {
          continue;
        }
        const dumpBuffer = toDumpBuffer(dumpRaw);
        if (!dumpBuffer) {
          // Key vanished/expired before flush — remove stale backup document.
          ops.push({ deleteOne: { filter: { ownerId, logicalNodeId, db: item.db, key: item.key } } });
          deletes++;
          continue;
        }
        const pttl = Number(pttlRaw);
        const expireAt = Number.isFinite(pttl) && pttl > 0 ? new Date(now + pttl) : null;
        ops.push({
          updateOne: {
            filter: { ownerId, logicalNodeId, db: item.db, key: item.key },
            update: {
              $set: {
                ownerId,
                logicalNodeId,
                db: item.db,
                key: item.key,
                dumpBuffer,
                pttlMs: Number.isFinite(pttl) && pttl > 0 ? pttl : 0,
                expireAt,
                updatedAt: new Date(now)
              }
            },
            upsert: true
          }
        });
        upserts++;
      }

      if (!ops.length) {
        return { flushed: true, ops: 0, upserts: 0, deletes: 0 };
      }

      await collection.bulkWrite(ops, { ordered: false });
      this._recordSuccess();
      this.stats.flushCount++;
      this.stats.bulkWriteCalls++;
      this.stats.upsertedOps += upserts;
      this.stats.deletedOps += deletes;
      this.stats.lastFlushAt = new Date().toISOString();
      return { flushed: true, ops: ops.length, upserts, deletes };
    } catch (err) {
      this._recordFailure(err);
      // Best-effort re-queue bounded subset so transient glitches don't lose recent writes.
      for (const item of dirtyBatch) {
        const id = keyId(item.db, item.key);
        if (!this.dirtyKeys.has(id) && !this.deletedKeys.has(id) && this.dirtyKeys.size < MAX_PENDING_DIRTY_KEYS) {
          this.dirtyKeys.set(id, item);
        }
      }
      for (const item of deletedBatch) {
        const id = keyId(item.db, item.key);
        if (!this.deletedKeys.has(id) && !this.dirtyKeys.has(id) && this.deletedKeys.size < MAX_PENDING_DIRTY_KEYS) {
          this.deletedKeys.set(id, item);
        }
      }
      return { flushed: false, error: this.circuit.lastError, circuitState: this.circuit.state };
    } finally {
      this._flushInFlight = false;
    }
  }

  async restoreFromBackup(opts) {
    const o = opts || {};
    if (!this.isEnabled()) {
      return { ok: false, skipped: true, reason: "backup_disabled", restoredKeys: 0, skippedExpired: 0, failedKeys: 0 };
    }
    if (this._isCircuitOpen()) {
      this.stats.circuitDrops++;
      return { ok: false, skipped: true, reason: "circuit_open", restoredKeys: 0, skippedExpired: 0, failedKeys: 0 };
    }

    const ownerId = String(o.ownerId || this.ownerId);
    const logicalNodeId = String(o.logicalNodeId || this.logicalNodeId);
    const filter = { ownerId, logicalNodeId };
    if (Array.isArray(o.dbs) && o.dbs.length) {
      filter.db = { $in: o.dbs.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 31) };
    }

    try {
      let docs = [];
      if (this.backupProvider === "turso") {
        let sql = "SELECT db, key, dump_b64, expire_at FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ?";
        const args = [libsqlArg(ownerId), libsqlArg(logicalNodeId)];
        if (Array.isArray(o.dbs) && o.dbs.length) {
          const validDbs = o.dbs.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 31);
          if (validDbs.length) {
            sql += " AND db IN (" + validDbs.map(() => "?").join(", ") + ")";
            for (const d of validDbs) args.push(libsqlArg(d));
          }
        }
        const results = await this._executeTursoPipeline([{ sql, args }]);
        const selectRes = results.find((r) => r && r.type === "ok" && r.response && r.response.type === "execute" && r.response.result && Array.isArray(r.response.result.cols) && r.response.result.cols.length > 0);
        if (selectRes) {
          const { cols, rows } = selectRes.response.result;
          const colNames = cols.map((c) => c.name);
          docs = (rows || []).map((row) => {
            const obj = {};
            colNames.forEach((name, idx) => { obj[name] = parseLibsqlCell(row[idx]); });
            return {
              db: Number(obj.db || 0),
              key: obj.key,
              dumpBuffer: obj.dump_b64 ? Buffer.from(String(obj.dump_b64), "base64") : null,
              expireAt: obj.expire_at ? new Date(Number(obj.expire_at)) : null
            };
          });
        }
      } else {
        const collection = await this._getCollection();
        if (!collection) return { ok: false, reason: "no_collection", restoredKeys: 0, skippedExpired: 0, failedKeys: 0 };
        const cursorOrArr = await collection.find(filter);
        docs = (cursorOrArr && typeof cursorOrArr.toArray === "function")
          ? await cursorOrArr.toArray()
          : (Array.isArray(cursorOrArr) ? cursorOrArr : []);
      }

      let restoredKeys = 0;
      let skippedExpired = 0;
      let failedKeys = 0;
      const dbsTouched = new Set();
      const now = Date.now();

      for (const doc of docs) {
        if (!doc || doc.key === undefined || doc.key === null) continue;
        const dbNum = Number(doc.db || 0);
        const dumpBuf = toDumpBuffer(doc.dumpBuffer);
        if (!dumpBuf) { failedKeys++; continue; }

        let ttlMs = 0;
        if (doc.expireAt) {
          const expMs = new Date(doc.expireAt).getTime();
          if (Number.isFinite(expMs)) {
            const remaining = expMs - now;
            if (remaining <= 0) {
              skippedExpired++;
              continue;
            }
            ttlMs = Math.max(1, Math.round(remaining));
          }
        } else if (Number.isFinite(Number(doc.pttlMs)) && Number(doc.pttlMs) > 0) {
          ttlMs = Math.max(1, Math.round(Number(doc.pttlMs)));
        }

        const cli = this._getRedisClient(dbNum);
        if (!cli) { failedKeys++; continue; }
        try {
          await cli.call("RESTORE", String(doc.key), String(ttlMs), dumpBuf, "REPLACE");
          restoredKeys++;
          dbsTouched.add(dbNum);
        } catch {
          failedKeys++;
        }
      }

      this._recordSuccess();
      this.stats.restoredKeys += restoredKeys;
      this.stats.restoreSkippedExpired += skippedExpired;
      this.stats.restoreFailedKeys += failedKeys;
      this.stats.lastRestoreAt = new Date().toISOString();
      return {
        ok: true,
        restoredKeys,
        skippedExpired,
        failedKeys,
        dbs: Array.from(dbsTouched).sort((a, b) => a - b)
      };
    } catch (err) {
      this._recordFailure(err);
      return {
        ok: false,
        error: this.circuit.lastError,
        circuitState: this.circuit.state,
        restoredKeys: 0,
        skippedExpired: 0,
        failedKeys: 0
      };
    }
  }

  getStats() {
    return {
      enabled: this.isEnabled(),
      provider: this.backupProvider,
      pendingDirty: this.dirtyKeys.size,
      pendingDeleted: this.deletedKeys.size,
      pendingFlushedDbs: this.flushedDbs.size,
      circuit: { ...this.circuit },
      ...this.stats
    };
  }

  async stop() {
    this._stopTimer();
    await this._closeMongo();
  }
}

module.exports = { BackupWorker, normalizeAndValidateTursoUrl, DEFAULT_FLUSH_INTERVAL_MS, DEFAULT_BATCH_SIZE, DEFAULT_COLLECTION_NAME };
