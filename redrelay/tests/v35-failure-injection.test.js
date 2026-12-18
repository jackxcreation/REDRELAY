"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { RedisManager } = require("../src/redis-manager");
const { BackupManager } = require("../src/backup-manager");
const { uploadEncryptedBackupToS3, verifyRemoteBackup, downloadRemoteBackup } = require("../src/offsite-backup");

test("FI-1: Server-side Redis ACL fencing restricts rr_runtime & default with -@write + CLIENT KILL, rejects failed epoch persistence & blocks reserved __rr_bop: keys", async () => {
  const calls = [];
  const aclUsers = { rr_runtime: "+@all -@admin", default: "+@read +@write" };
  const fakeRedis = {
    async call(cmd, ...args) {
      calls.push([cmd, ...args]);
      if (cmd === "ACL" && args[0] === "SETUSER") {
        const u = args[1];
        if (args.includes("-@write")) aclUsers[u] = "+@read -@write";
        else if (args.includes("+@write") || args.includes("+@all")) aclUsers[u] = "+@read +@write";
        return "OK";
      }
      if (cmd === "ACL" && args[0] === "GETUSER") {
        return ["flags", ["on"], "commands", aclUsers[args[1]] || ""];
      }
      if (cmd === "GET") return "ok_read";
      return "OK";
    },
    async eval() { return [0, "OK"]; }
  };

  // 1. Failed epoch persistence MUST throw EPOCH_PERSIST_FAILED and roll back in-memory epoch!
  const failingCfg = {
    redisPassword: "pw_test_1234567890",
    fencingEpoch: 3,
    writeFenced: false,
    _saveConfigFn() { throw new Error("ENOSPC: no space left on device"); }
  };
  const rmFail = new RedisManager(failingCfg, () => fakeRedis);
  await assert.rejects(() => rmFail.setFencingEpochEnforced(4, true), (e) => e.code === "EPOCH_PERSIST_FAILED");
  assert.equal(rmFail.getFencingState().epoch, 3);
  assert.equal(rmFail.getFencingState().writeFenced, false);

  // 2. Successful setFencingEpochEnforced(4, true) MUST enforce ACL -@write on rr_runtime & default + ACL GETUSER readback + CLIENT KILL!
  let persistedEpoch = 3;
  const okCfg = {
    redisPassword: "pw_test_1234567890",
    fencingEpoch: 3,
    writeFenced: false,
    _saveConfigFn(c) { persistedEpoch = c.fencingEpoch; }
  };
  const rm = new RedisManager(okCfg, () => fakeRedis);
  const st = await rm.setFencingEpochEnforced(4, true);
  assert.equal(st.epoch, 4);
  assert.equal(st.writeFenced, true);
  assert.equal(st.serverFenced, true);
  assert.equal(st.aclApplied, true);
  assert.equal(persistedEpoch, 4);
  assert.ok(calls.some((c) => c[0] === "ACL" && c[1] === "SETUSER" && c[2] === "rr_runtime" && c.includes("-@write")));
  assert.ok(calls.some((c) => c[0] === "ACL" && c[1] === "SETUSER" && c[2] === "default" && c.includes("-@write")));
  assert.ok(calls.some((c) => c[0] === "CLIENT" && c[1] === "KILL"));
  assert.ok(rm.buildRedisConfigText().includes("user rr_runtime on") && rm.buildRedisConfigText().includes("-@write"));

  // 3. Direct user write touching reserved __rr_bop: namespace MUST be blocked with 403!
  await rm.setFencingEpochEnforced(5, false);
  await assert.rejects(
    () => rm.execCommand(0, ["DEL", "__rr_bop:op_123"], "readwrite", "test", false, { epoch: 5 }),
    (e) => e.statusCode === 403 && e.code === "RESERVED_KEY_NAMESPACE"
  );

  // 4. Multi-key bridge_replay_op on Redis Cluster MUST fail explicitly with 422 CLUSTER_MULTIKEY_REPLAY_UNSUPPORTED!
  okCfg.isCluster = true;
  await assert.rejects(
    () => rm.handleAdminOp("bridge_replay_op", { opId: "bop_c1", db: 0, cmd: ["MSET", "k1", "v1", "k2", "v2"] }, { epoch: 5 }),
    (e) => e.statusCode === 422 && e.code === "CLUSTER_MULTIKEY_REPLAY_UNSUPPORTED"
  );
});

test("FI-9 & Offsite: AOF rebuild failure rolls back RDB+AOF & restarts Redis; Offsite S3 streaming upload, verify, remote restore & failure-safe local retention", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v35-bkp-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(path.join(dataDir, "appendonlydir"), { recursive: true });

  const liveRdb = Buffer.from("REDIS0011_LIVE_PRIMARY_DATA_V35");
  const liveAof = "AOF_RECORDS_MUST_SURVIVE_REBUILD_FAIL";
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), liveRdb);
  fs.writeFileSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb"), liveAof);

  // Mock S3 object store (PUT / HEAD / GET / DELETE)
  const s3Objects = new Map();
  let failNextPut = false;
  const mockS3Fetch = async (url, init) => {
    const m = String((init && init.method) || "GET").toUpperCase();
    assert.ok(init && init.headers && init.headers.Authorization && init.headers.Authorization.startsWith("AWS4-HMAC-SHA256 "));
    if (m === "PUT") {
      if (failNextPut) return { ok: false, status: 503 };
      const chunks = [];
      for await (const ch of init.body) chunks.push(Buffer.from(ch));
      const buf = Buffer.concat(chunks);
      s3Objects.set(url, { buf, sha: init.headers["x-amz-meta-sha256"] });
      return { ok: true, status: 200, headers: new Map([["etag", '"etag-1"']]) };
    }
    if (m === "HEAD") {
      const obj = s3Objects.get(url);
      if (!obj) return { ok: false, status: 404 };
      return { ok: true, status: 200, headers: new Map([["content-length", String(obj.buf.length)], ["x-amz-meta-sha256", obj.sha]]) };
    }
    if (m === "GET") {
      const obj = s3Objects.get(url);
      if (!obj) return { ok: false, status: 404 };
      return { ok: true, status: 200, arrayBuffer: async () => obj.buf };
    }
    if (m === "DELETE") { s3Objects.delete(url); return { ok: true, status: 204 }; }
    return { ok: false, status: 400 };
  };

  let startCalls = 0;
  const fakeRedisMgrAofFail = {
    async stopServer() {},
    async startServer() { startCalls++; return true; },
    writeRedisConfigFile() {},
    getClient() {
      return {
        ping: async () => "PONG",
        call: async () => "OK",
        info: async () => "aof_enabled:1\naof_rewrite_in_progress:0\naof_last_bgrewrite_status:err\n"
      };
    }
  };

  const cfg = {
    redisPassword: "pw1",
    backupKeyId: "bk_v1",
    backupKey: "secret_key_v35_0123456789abcdef0123456789",
    backupKeyRing: { bk_v1: "secret_key_v35_0123456789abcdef0123456789" },
    aofEnabled: true,
    backupEncrypt: true,
    backupRetentionCount: 1,
    offsiteBackup: {
      enabled: true,
      endpoint: "https://s3.mock.example.com",
      bucket: "redrelay-dr",
      region: "auto",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      maxRetries: 1
    }
  };

  const bm = new BackupManager(cfg, fakeRedisMgrAofFail, { dataDir, backupDir, historyFile: histFile });

  // 1. Offsite upload succeeds + verified via HEAD
  const b1 = await bm.createBackup({ trigger: "test_offsite", skipBgsave: true, fetchFn: mockS3Fetch });
  assert.equal(b1.verified, true);
  assert.equal(b1.remote.uploaded, true);
  assert.equal(b1.remote.verified, true);
  assert.equal(b1.storageType, "local_and_offsite_s3");

  // 2. FI-9: Force AOF rebuild failure -> restore MUST fail, roll back BOTH dump.rdb + AOF, and restart Redis!
  const newerRdb = Buffer.from("REDIS0011_NEWER_LIVE_BEFORE_FAILED_RESTORE");
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), newerRdb);
  await assert.rejects(() => bm.restoreBackup(b1.id), /aof_last_bgrewrite_status:err/);
  assert.equal(startCalls, 2); // 1st start for restore, 2nd start for rollback!
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), newerRdb);
  assert.equal(fs.readFileSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb"), "utf8"), liveAof);

  // 3. Delete local backup file -> restoreFromRemoteBackup pulls from S3, verifies SHA-256 + RRB3 AAD, and restores!
  fs.unlinkSync(path.join(backupDir, b1.fileName));
  assert.equal(fs.existsSync(path.join(backupDir, b1.fileName)), false);
  const remRest = await bm.restoreFromRemoteBackup(b1.id, { skipRedisRestart: true, fetchFn: mockS3Fetch });
  assert.equal(remRest.status, "restored");
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), liveRdb);

  // 4. Offsite upload failure MUST preserve local verified backup cleanly!
  failNextPut = true;
  const b2 = await bm.createBackup({ trigger: "test_offsite_fail", skipBgsave: true, fetchFn: mockS3Fetch });
  assert.equal(b2.verified, true);
  assert.equal(b2.remote.uploaded, false);
  assert.equal(fs.existsSync(path.join(backupDir, b2.fileName)), true);

  // 5. Key metadata export exposes keyId + fingerprint without leaking raw secret!
  const keyMeta = bm.exportRecoveryKeyMetadata();
  assert.equal(keyMeta.activeKeyId, "bk_v1");
  assert.equal(JSON.stringify(keyMeta).includes(cfg.backupKey), false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Live disposable redis-server test (auto-runs if redis-server is installed, skips cleanly otherwise)
const hasRedisBin = spawnSync(process.platform === "win32" ? "where" : "which", ["redis-server"], { stdio: "ignore" }).status === 0;
test("LIVE REDIS FI: real Redis 7 enforces ACL rr_runtime/default NOPERM fencing, rr_admin isolation, agent restart & atomic Lua dedup", { skip: !hasRedisBin && "redis-server binary not installed on PATH" }, async () => {
  const Redis = require("ioredis");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v39-liveredis-"));
  const port = 16399;
  const pw = "live_test_pw_987654321";
  const conf = path.join(tmpDir, "redis.conf");
  fs.writeFileSync(conf, `bind 127.0.0.1\nport ${port}\nrequirepass ${pw}\ndir ${tmpDir.replace(/\\/g, "/")}\nappendonly no\nsave ""\n`);
  const proc = require("child_process").spawn("redis-server", [conf], { stdio: "ignore" });
  const probe = new Redis({ host: "127.0.0.1", port, password: pw, lazyConnect: true });
  let rm = null;
  let rmRestarted = null;
  try {
    for (let i = 0; i < 25; i++) {
      try { await probe.connect(); if (await probe.ping() === "PONG") break; } catch { await new Promise((r) => setTimeout(r, 150)); }
    }
    // Use REAL production RedisManager connection pools (NO custom mock factory!)
    rm = new RedisManager({ redisPassword: pw, redisPort: port, redisUseUnixSocket: false, fencingEpoch: 1, writeFenced: false, _saveConfigFn() {} });
    await rm.provisionAclUsers();
    assert.equal(rm.aclUserActive, true);
    assert.equal(await rm.getAdminClient(0).call("ACL", "WHOAMI"), "rr_admin");
    assert.equal(await rm.getClient(0).call("ACL", "WHOAMI"), "rr_runtime");

    // 1. Atomic Lua bridge_replay_op executes INCR once across duplicate opId!
    const r1 = await rm.handleAdminOp("bridge_replay_op", { opId: "live_op_1", db: 0, cmd: ["INCR", "live_ctr"] }, { epoch: 1 });
    const r2 = await rm.handleAdminOp("bridge_replay_op", { opId: "live_op_1", db: 0, cmd: ["INCR", "live_ctr"] }, { epoch: 1 });
    assert.equal(r1.duplicateSkipped, false);
    assert.equal(r2.duplicateSkipped, true);
    assert.equal(await rm.getClient(0).get("live_ctr"), "1");

    // 2. Fence primary -> BOTH direct default TCP client AND rr_runtime client MUST be rejected by Redis 7 ACL with NOPERM!
    const fSt = await rm.setFencingEpochEnforced(2, true);
    assert.equal(fSt.serverFenced, true);
    const rogueDefault = new Redis({ host: "127.0.0.1", port, password: pw, enableReadyCheck: false, maxRetriesPerRequest: 1 });
    const rogueRuntime = new Redis({ host: "127.0.0.1", port, username: "rr_runtime", password: rm.cfg.runtimeAclPassword, enableReadyCheck: false, maxRetriesPerRequest: 1 });
    try {
      await assert.rejects(() => rogueDefault.set("rogue_key", "bad"), /NOPERM/i);
      await assert.rejects(() => rogueRuntime.set("rogue_key2", "bad"), /NOPERM/i);
      assert.equal(await rogueDefault.get("rogue_key"), null);
    } finally { rogueDefault.disconnect(); rogueRuntime.disconnect(); }

    // 3. Privileged rr_admin bridge_replay_op MUST still succeed while fenced WITHOUT unfencing runtime/default!
    const r3 = await rm.handleAdminOp("bridge_replay_op", { opId: "bop_live_fenced", db: 0, cmd: ["SET", "admin_ok", "1"] }, { epoch: 2, allowWhenFenced: true });
    assert.equal(r3.applied, true);
    assert.equal(await rm.getAdminClient(0).get("admin_ok"), "1");

    // 4. Simulate agent restart while Redis stays running (default already restricted, no @admin):
    //    New RedisManager with same persisted ACL passwords MUST re-provision via rr_admin cleanly without self-lockout!
    rmRestarted = new RedisManager({ ...rm.cfg, _saveConfigFn() {} });
    await rmRestarted.provisionAclUsers();
    assert.equal(rmRestarted.aclUserActive, true);
    assert.equal(await rmRestarted.getAdminClient(0).call("ACL", "WHOAMI"), "rr_admin");

    // 5. Unfence via restarted agent -> rr_runtime writes work again!
    const ufSt = await rmRestarted.setFencingEpochEnforced(3, false);
    assert.equal(ufSt.writeFenced, false);
    const okWrite = await rmRestarted.execCommand(0, ["SET", "after_unfence", "yes"], "readwrite", "live", false, { epoch: 3 });
    assert.equal(okWrite.result, "OK");

    // 6. P0-1 & P0-2 Live Verification:
    //    rr_runtime MUST be rejected with NOPERM on BGSAVE & CONFIG, while fresh CLI RedisManager
    //    using attachToRunningServer() + BackupManager.createBackup() MUST succeed via rr_admin!
    await assert.rejects(() => rmRestarted.getClient(0).call("BGSAVE"), /NOPERM/i);
    await assert.rejects(() => rmRestarted.getClient(0).call("CONFIG", "GET", "appendonly"), /NOPERM/i);
    const cliRm = new RedisManager({ ...rmRestarted.cfg, _saveConfigFn() {} });
    try {
      const attached = await cliRm.attachToRunningServer();
      assert.equal(attached, true);
      assert.equal(cliRm.aclUserActive, true);
      const summary = await cliRm.getRedisSummary();
      assert.ok(summary.usedMemoryBytes > 0);
      const liveBkpMgr = new BackupManager(
        { ...rmRestarted.cfg, backupKeyId: "bk_v1", backupKey: "a".repeat(64), backupKeyRing: { bk_v1: "a".repeat(64) }, backupEncrypt: true, aofEnabled: false },
        cliRm,
        { dataDir: tmpDir, backupDir: path.join(tmpDir, "live-bkps"), historyFile: path.join(tmpDir, "live-bkp-hist.json") }
      );
      const liveBkp = await liveBkpMgr.createBackup({ trigger: "live_ci", encrypt: true });
      assert.equal(liveBkp.verified, true);
      // Verify db_flush & Web CLI SLOWLOG GET / LASTSAVE succeed via rr_admin without NOPERM!
      const slowRes = await cliRm.execCommand(0, ["SLOWLOG", "GET", "5"], "readwrite", "cli", true, { epoch: 3 });
      assert.ok(Array.isArray(slowRes.result));
      const lsRes = await cliRm.execCommand(0, ["LASTSAVE"], "readwrite", "cli", true, { epoch: 3 });
      assert.ok(Number(lsRes.result) > 0);
      const flRes = await cliRm.handleAdminOp("db_flush", { db: 1, confirm: "FLUSH" }, { epoch: 3 });
      assert.equal(flRes.flushed, true);
    } finally {
      cliRm.closeClients();
    }
  } finally {
    probe.disconnect();
    if (rm) {
      for (const cl of rm.clients.values()) { try { cl.disconnect(); } catch {} }
      for (const cl of rm.adminClients.values()) { try { cl.disconnect(); } catch {} }
    }
    if (rmRestarted) {
      for (const cl of rmRestarted.clients.values()) { try { cl.disconnect(); } catch {} }
      for (const cl of rmRestarted.adminClients.values()) { try { cl.disconnect(); } catch {} }
    }
    try { proc.kill("SIGTERM"); } catch {}
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
