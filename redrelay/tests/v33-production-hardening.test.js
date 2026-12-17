"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { shouldAutoRunSetup } = require("../scripts/postinstall");
const { BackupManager } = require("../src/backup-manager");

test("BUG-006: postinstall NEVER runs interactive setup on local non-global consumer install (even without tests/ dir)", () => {
  const localPublished = shouldAutoRunSetup({}, () => false, "win32");
  assert.equal(localPublished.run, false);
  assert.equal(localPublished.reason, "local_dependency_install");

  const localLinux = shouldAutoRunSetup({}, () => false, "linux");
  assert.equal(localLinux.run, false);

  const renderBuild = shouldAutoRunSetup({ RENDER: "true" }, () => false, "linux");
  assert.equal(renderBuild.run, true);
  assert.equal(renderBuild.mode, "render");
});

test("BUG-004: BackupManager restore rolls back BOTH dump.rdb AND appendonlydir and restarts Redis on boot failure", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v33-rollback-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(path.join(dataDir, "appendonlydir"), { recursive: true });

  const oldRdb = Buffer.from("REDIS0011_ORIGINAL_LIVE_RDB");
  const oldAofContent = "ORIGINAL_AOF_JOURNAL_BYTES_MUST_SURVIVE";
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), oldRdb);
  fs.writeFileSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb"), oldAofContent);

  const cfg = {
    redisPassword: "initial_redis_pw_12345",
    backupKeyId: "bk_v1",
    backupKey: "stable_dedicated_backup_key_abcdef0123456789",
    backupKeyRing: { bk_v1: "stable_dedicated_backup_key_abcdef0123456789" },
    aofEnabled: true,
    backupEncrypt: true,
    backupRetentionCount: 5
  };

  let startCalls = 0;
  let stopCalls = 0;
  const fakeRedisMgr = {
    async stopServer() { stopCalls++; },
    async startServer() {
      startCalls++;
      if (startCalls === 1) throw new Error("Simulated Redis startup failure during restore");
      return true;
    },
    writeRedisConfigFile() {},
    getClient() { return { ping: async () => "PONG", call: async () => "OK", info: async () => "aof_enabled:1\naof_rewrite_in_progress:0\n" }; }
  };

  const bm = new BackupManager(cfg, fakeRedisMgr, { dataDir, backupDir, historyFile: histFile });
  const bkp = await bm.createBackup({ trigger: "test", skipBgsave: true });
  assert.equal(bkp.verified, true);

  // Rotate redisPassword -> dedicated backupKey must STILL decrypt & verify!
  cfg.redisPassword = "completely_different_rotated_password_99999";
  const verAfterRotate = await bm.verifyBackup(bkp.id);
  assert.equal(verAfterRotate.verified, true);

  // Overwrite live dump.rdb so we can verify rollback restores original live dump.rdb + AOF
  const newerLiveRdb = Buffer.from("REDIS0011_NEWER_LIVE_RDB_DATA");
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), newerLiveRdb);

  await assert.rejects(() => bm.restoreBackup(bkp.id), /Simulated Redis startup failure/);

  assert.equal(startCalls, 2);
  assert.ok(stopCalls >= 2);
  assert.equal(fs.existsSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb")), true);
  assert.equal(fs.readFileSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb"), "utf8"), oldAofContent);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), newerLiveRdb);
  assert.equal(cfg.aofEnabled, true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
