"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RedisManager } = require("../src/redis-manager");
const { BackupManager } = require("../src/backup-manager");
const { buildSigV4Headers } = require("../src/offsite-backup");

test("PHASE 2: RedisManager enforces authoritative monotonic epoch fencing across writes, pipelines & admin ops", async () => {
  const executed = [];
  const dedup = new Set();
  const fakeRedis = {
    async call(cmd, ...args) {
      executed.push([cmd, ...args]);
      if (cmd === "GET") return "val";
      if (cmd === "PING") return "PONG";
      return "OK";
    },
    pipeline() {
      const q = [];
      return {
        call(c, ...a) { q.push([c, ...a]); return this; },
        async exec() { return q.map((x) => { executed.push(x); return [null, "OK"]; }); }
      };
    },
    multi() { return this.pipeline(); },
    async eval(_script, _nKeys, markerKey, _ttl, cmd, ...args) {
      if (dedup.has(markerKey)) return [1, "DUPLICATE"];
      dedup.add(markerKey);
      executed.push([cmd, ...args]);
      return [0, cmd === "INCR" ? 1 : "OK"];
    }
  };

  const cfg = { redisPassword: "test_pw_1234567890", fencingEpoch: 5, writeFenced: false, configuredDbCount: 32 };
  const rm = new RedisManager(cfg, () => fakeRedis);

  await assert.rejects(
    () => rm.execCommand(0, ["SET", "k", "v"], "readwrite", "test", false, { epoch: 4 }),
    (err) => err.statusCode === 409 && err.code === "STALE_EPOCH"
  );
  assert.equal(executed.length, 0);

  const okRes = await rm.execCommand(0, ["SET", "k", "v"], "readwrite", "test", false, { epoch: 5 });
  assert.equal(okRes.result, "OK");

  assert.throws(() => rm.setFencingEpoch(4, false), (err) => err.code === "STALE_EPOCH");

  rm.setFencingEpoch(6, true);
  await assert.rejects(
    () => rm.execCommand(0, ["SET", "k2", "v2"], "readwrite", "test", false, { epoch: 6 }),
    (err) => err.code === "NODE_FENCED"
  );
  await assert.rejects(
    () => rm.execPipeline(0, [["SET", "k3", "v3"]], "readwrite", "test", false, { epoch: 6 }),
    (err) => err.code === "NODE_FENCED"
  );
  await assert.rejects(
    () => rm.handleAdminOp("key_set", { db: 0, key: "k4", type: "string", value: "v4" }, { epoch: 6 }),
    (err) => err.code === "NODE_FENCED"
  );

  const getRes = await rm.execCommand(0, ["GET", "k"], "readonly", "test", false, { epoch: 6 });
  assert.equal(getRes.result, "val");

  const beforeLen = executed.length;
  const r1 = await rm.handleAdminOp("bridge_replay_op", { opId: "bop_dup_1", db: 0, cmd: ["INCR", "orders"] }, { epoch: 6, allowWhenFenced: true });
  const r2 = await rm.handleAdminOp("bridge_replay_op", { opId: "bop_dup_1", db: 0, cmd: ["INCR", "orders"] }, { epoch: 6, allowWhenFenced: true });
  assert.equal(r1.applied, true);
  assert.equal(r1.duplicateSkipped, false);
  assert.equal(r2.applied, true);
  assert.equal(r2.duplicateSkipped, true);
  assert.equal(executed.filter((c) => c[0] === "INCR").length, 1);
});

test("PHASE 4: RRB3 embeds authenticated keyId via GCM AAD, detects header tampering & recovers interrupted restore", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v34-rrb3-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(path.join(dataDir, "appendonlydir"), { recursive: true });
  const rdb = Buffer.from("REDIS0011_RRB3_TEST_PAYLOAD_999");
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), rdb);

  const cfg = {
    redisPassword: "pw1",
    backupKeyId: "bk_v2",
    backupKey: "k2_secret_0123456789abcdef0123456789abcdef",
    backupKeyRing: { bk_v2: "k2_secret_0123456789abcdef0123456789abcdef" },
    aofEnabled: true,
    backupEncrypt: true,
    backupRetentionCount: 5
  };

  const bm = new BackupManager(cfg, null, { dataDir, backupDir, historyFile: histFile });
  const entry = await bm.createBackup({ trigger: "test", skipBgsave: true });
  assert.equal(entry.formatVersion, "RRB3");
  assert.equal(entry.keyId, "bk_v2");
  assert.equal(entry.verified, true);

  const encPath = path.join(backupDir, entry.fileName);
  const rawEnc = fs.readFileSync(encPath);
  rawEnc[7] ^= 0x01;
  fs.writeFileSync(encPath, rawEnc);
  await assert.rejects(() => bm.verifyBackup(entry.id));

  const stageDir = path.join(dataDir, ".pre-restore-aof.1234");
  fs.mkdirSync(path.join(stageDir, "appendonlydir"), { recursive: true });
  fs.writeFileSync(path.join(stageDir, "appendonlydir", "appendonly.aof.1.base.rdb"), "CRASH_SAFE_AOF");
  const preRdb = path.join(dataDir, "dump.rdb.pre-restore.1234");
  fs.writeFileSync(preRdb, rdb);
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), Buffer.from("CORRUPT_PARTIAL"));
  bm.writeRestoreState({ phase: "files_swapped", backupId: entry.id, preRestoreCopy: preRdb, preRestoreAofStage: stageDir, wasAofEnabled: true });

  const rec = await bm.recoverInterruptedRestore();
  assert.equal(rec.recovered, true);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), rdb);
  assert.equal(fs.readFileSync(path.join(stageDir, "..", "appendonlydir", "appendonly.aof.1.base.rdb"), "utf8"), "CRASH_SAFE_AOF");

  const sigHeaders = buildSigV4Headers({
    method: "PUT",
    url: "https://s3.example.com/bucket/backup.rdb.enc",
    region: "auto",
    accessKeyId: "AKIAEXAMPLE",
    secretAccessKey: "SECRETEXAMPLE",
    bodyHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  });
  assert.ok(sigHeaders.Authorization.startsWith("AWS4-HMAC-SHA256 "));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
