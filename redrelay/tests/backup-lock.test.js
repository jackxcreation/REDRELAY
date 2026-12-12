"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { BackupManager } = require("../src/backup-manager");
const { acquireDaemonLock, releaseDaemonLock } = require("../src/config");

test("BackupManager creates encrypted checksummed local backup, verifies integrity, enforces retention & restores safely", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rr-bkp-test-"));
  const dataDir = path.join(tmpRoot, "data");
  const backupDir = path.join(tmpRoot, "backups");
  const historyFile = path.join(tmpRoot, "backup-history.json");
  fs.mkdirSync(dataDir, { recursive: true });

  const sampleRdb = Buffer.concat([Buffer.from("REDIS0011"), Buffer.from("sample-key-value-payload-123456")]);
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), sampleRdb);

  const cfg = { redisPassword: "test_backup_secret_key_12345", backupRetentionCount: 2, backupEncrypt: true };
  const mgr = new BackupManager(cfg, null, { dataDir, backupDir, historyFile });

  const b1 = await mgr.createBackup({ trigger: "test", skipBgsave: true });
  assert.equal(b1.storageType, "local_device_storage");
  assert.equal(b1.encrypted, true);
  assert.equal(b1.verified, true);
  assert.equal((await mgr.verifyBackup(b1.id)).verified, true);

  await new Promise((r) => setTimeout(r, 10));
  const b2 = await mgr.createBackup({ trigger: "test", skipBgsave: true });
  await new Promise((r) => setTimeout(r, 10));
  const b3 = await mgr.createBackup({ trigger: "test", skipBgsave: true });
  assert.equal(mgr.getStatus().count, 2);
  assert.ok(!fs.existsSync(path.join(backupDir, b1.fileName)));

  fs.writeFileSync(path.join(dataDir, "dump.rdb"), Buffer.from("REDIS0011_modified_data"));
  const rest = await mgr.restoreBackup(b2.id, { skipRedisRestart: true });
  assert.equal(rest.status, "restored");
  assert.ok(rest.preRestoreSnapshot);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), sampleRdb);

  const b3Path = path.join(backupDir, b3.fileName);
  const corrupt = fs.readFileSync(b3Path);
  corrupt[corrupt.length - 1] ^= 0xff;
  fs.writeFileSync(b3Path, corrupt);
  await assert.rejects(() => mgr.verifyBackup(b3.id));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("Exclusive daemon lockfile prevents duplicate ownership and reclaims stale locks", () => {
  const tmpLock = path.join(os.tmpdir(), "rr-lock-test-" + Date.now() + ".lock");
  assert.equal(acquireDaemonLock(tmpLock), true);
  fs.writeFileSync(tmpLock, JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
  releaseDaemonLock(tmpLock);
  assert.equal(fs.existsSync(tmpLock), true);
  fs.writeFileSync(tmpLock, JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));
  assert.equal(acquireDaemonLock(tmpLock), true);
  releaseDaemonLock(tmpLock);
  assert.equal(fs.existsSync(tmpLock), false);
});
