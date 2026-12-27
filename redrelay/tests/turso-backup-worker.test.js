"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { BackupWorker, normalizeAndValidateTursoUrl } = require("../src/backup-worker");
const { RedisManager } = require("../src/redis-manager");

function createMockRedis() {
  const data = new Map();
  const getMap = (db) => {
    const idx = Number(db || 0);
    if (!data.has(idx)) data.set(idx, new Map());
    return data.get(idx);
  };
  const mkClient = (db) => ({
    status: "ready",
    disconnect() {},
    async callBuffer(cmd, ...args) { return this.call(cmd, ...args); },
    async call(cmd, ...args) {
      const cu = String(cmd).toUpperCase();
      const m = getMap(db);
      if (cu === "SET") {
        let exp = null;
        if (String(args[2] || "").toUpperCase() === "EX") exp = Date.now() + Number(args[3]) * 1000;
        m.set(String(args[0]), { value: String(args[1]), exp });
        return "OK";
      }
      if (cu === "DEL") { return m.delete(String(args[0])) ? 1 : 0; }
      if (cu === "PTTL") {
        const e = m.get(String(args[0]));
        if (!e) return -2;
        return e.exp ? Math.max(1, e.exp - Date.now()) : -1;
      }
      if (cu === "DUMP") {
        const e = m.get(String(args[0]));
        return e ? Buffer.from(JSON.stringify({ v: e.value }), "utf8") : null;
      }
      if (cu === "RESTORE") {
        const ttlMs = Number(args[1]);
        const parsed = JSON.parse(Buffer.from(args[2]).toString("utf8"));
        m.set(String(args[0]), { value: parsed.v, exp: ttlMs > 0 ? Date.now() + ttlMs : null });
        return "OK";
      }
      return "OK";
    }
  });
  return { getMap, mkClient };
}

describe("BackupWorker Turso /v2/pipeline provider (redrelay)", () => {
  it("validates tursoUrl strictly against SSRF destinations", async () => {
    const pub = async () => [{ address: "93.184.216.34", family: 4 }];
    assert.equal(await normalizeAndValidateTursoUrl("libsql://demo-org.turso.io", pub), "https://demo-org.turso.io");
    await assert.rejects(() => normalizeAndValidateTursoUrl("http://demo-org.turso.io", pub), /https/);
    await assert.rejects(() => normalizeAndValidateTursoUrl("https://evil.example.org", pub), /turso\.io/);
    await assert.rejects(
      () => normalizeAndValidateTursoUrl("https://demo-org.turso.io", async () => [{ address: "10.0.0.1", family: 4 }]),
      /blocked private/
    );
  });

  it("coalesces 50 rapid writes into ONE /v2/pipeline HTTP POST and restores via SELECT + RESTORE", async () => {
    const srcRedis = createMockRedis();
    const dstRedis = createMockRedis();
    const srcMgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, srcRedis.mkClient, srcRedis.mkClient);
    const dstMgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, dstRedis.mkClient, dstRedis.mkClient);

    const fetchCalls = [];
    const table = new Map(); // "owner|node|db|key" -> row

    const mockFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      fetchCalls.push({ url, headers: init.headers, body });
      const results = [];
      for (const r of body.requests) {
        if (r.type === "close") { results.push({ type: "ok", response: { type: "close" } }); continue; }
        const sql = r.stmt.sql;
        const args = (r.stmt.args || []).map((a) => (a.type === "null" ? null : (a.type === "integer" ? Number(a.value) : a.value)));
        if (sql.startsWith("CREATE TABLE")) {
          results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [] } } });
        } else if (sql.startsWith("INSERT INTO redrelay_backups")) {
          const [owner_id, logical_node_id, db, key, dump_b64, expire_at, updated_at] = args;
          table.set(`${owner_id}|${logical_node_id}|${db}|${key}`, { owner_id, logical_node_id, db, key, dump_b64, expire_at, updated_at });
          results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: 1 } } });
        } else if (sql.startsWith("DELETE FROM redrelay_backups")) {
          const [owner_id, logical_node_id, db, key] = args;
          table.delete(`${owner_id}|${logical_node_id}|${db}|${key}`);
          results.push({ type: "ok", response: { type: "execute", result: { cols: [], rows: [], affected_row_count: 1 } } });
        } else if (sql.startsWith("SELECT db, key, dump_b64, expire_at")) {
          const [owner_id, logical_node_id] = args;
          const rows = [];
          for (const row of table.values()) {
            if (row.owner_id === owner_id && row.logical_node_id === logical_node_id) {
              rows.push([
                { type: "integer", value: String(row.db) },
                { type: "text", value: row.key },
                { type: "text", value: row.dump_b64 },
                row.expire_at === null ? { type: "null" } : { type: "integer", value: String(row.expire_at) }
              ]);
            }
          }
          results.push({
            type: "ok",
            response: {
              type: "execute",
              result: {
                cols: [{ name: "db" }, { name: "key" }, { name: "dump_b64" }, { name: "expire_at" }],
                rows
              }
            }
          });
        }
      }
      return { ok: true, status: 200, async json() { return { results }; } };
    };

    const worker = new BackupWorker({ nodeId: "nd_t1" }, srcMgr, {
      ownerId: "u1",
      logicalNodeId: "nd_t1",
      flushIntervalMs: 60000,
      fetchImpl: mockFetch,
      tursoLookupFn: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    srcMgr.setBackupWorker(worker);
    worker.applyConfig({
      backupEnabled: true,
      backupProvider: "turso",
      tursoUrl: "libsql://my-db-org.turso.io",
      tursoAuthToken: "tok_secret_123",
      ownerId: "u1",
      logicalNodeId: "nd_t1"
    });

    try {
      for (let i = 1; i <= 50; i++) {
        await srcMgr.execCommand(0, ["SET", "hot:k", "val" + i, "EX", "120"], "readwrite", "hub", false);
      }
      await srcMgr.execCommand(0, ["SET", "tmp:del", "bye"], "readwrite", "hub", false);
      await srcMgr.execCommand(0, ["DEL", "tmp:del"], "readwrite", "hub", false);

      const res = await worker.flush();
      assert.equal(res.flushed, true);
      assert.equal(res.provider, "turso");
      assert.equal(res.upserts, 1);
      assert.equal(res.deletes, 1);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].url, "https://my-db-org.turso.io/v2/pipeline");
      assert.equal(fetchCalls[0].headers.Authorization, "Bearer tok_secret_123");

      // Inject expired row to verify restore skips it
      table.set("u1|nd_t1|0|expired", {
        owner_id: "u1", logical_node_id: "nd_t1", db: 0, key: "expired",
        dump_b64: Buffer.from(JSON.stringify({ v: "old" })).toString("base64"),
        expire_at: Date.now() - 5000, updated_at: Date.now() - 10000
      });

      const dstWorker = new BackupWorker({ nodeId: "nd_t2" }, dstMgr, {
        ownerId: "u1",
        logicalNodeId: "nd_t1",
        flushIntervalMs: 60000,
        fetchImpl: mockFetch,
        tursoLookupFn: async () => [{ address: "93.184.216.34", family: 4 }]
      });
      dstWorker.applyConfig({
        backupEnabled: true,
        backupProvider: "turso",
        tursoUrl: "https://my-db-org.turso.io",
        tursoAuthToken: "tok_secret_123",
        ownerId: "u1",
        logicalNodeId: "nd_t1"
      });

      const restored = await dstWorker.restoreFromBackup({ ownerId: "u1", logicalNodeId: "nd_t1" });
      assert.equal(restored.ok, true);
      assert.equal(restored.restoredKeys, 1);
      assert.equal(restored.skippedExpired, 1);
      assert.equal(dstRedis.getMap(0).get("hot:k").value, "val50");
      assert.equal(dstRedis.getMap(0).has("expired"), false);
      await dstWorker.stop();
    } finally {
      await worker.stop();
    }
  });

  it("trips circuit breaker cleanly on Turso HTTP/SQL errors without blocking Redis writes", async () => {
    const redis = createMockRedis();
    const mgr = new RedisManager({ redisPort: 6379, maxPipelineSize: 100 }, redis.mkClient, redis.mkClient);
    let calls = 0;
    const worker = new BackupWorker({ nodeId: "nd_tcb" }, mgr, {
      ownerId: "u1",
      logicalNodeId: "nd_tcb",
      flushIntervalMs: 60000,
      failureThreshold: 3,
      fetchImpl: async () => {
        calls++;
        return { ok: false, status: 503, async json() { return {}; } };
      },
      tursoLookupFn: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    mgr.setBackupWorker(worker);
    worker.applyConfig({
      backupEnabled: true,
      backupProvider: "turso",
      tursoUrl: "https://down-org.turso.io",
      tursoAuthToken: "tok_1",
      ownerId: "u1",
      logicalNodeId: "nd_tcb"
    });

    try {
      await mgr.execCommand(0, ["SET", "k", "ok"], "readwrite", "hub", false);
      assert.equal((await worker.flush()).flushed, false);
      assert.equal((await worker.flush()).flushed, false);
      assert.equal((await worker.flush()).flushed, false);
      assert.equal(worker.circuit.state, "open");
      assert.equal(calls, 3);
      assert.equal((await worker.flush()).reason, "circuit_open");
      assert.equal(calls, 3);
      assert.equal((await mgr.execCommand(0, ["SET", "k2", "still-ok"], "readwrite", "hub", false)).result, "OK");
    } finally {
      await worker.stop();
    }
  });
});
