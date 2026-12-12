"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { BackupManager } = require("../src/backup-manager");
const { areAllArgsPrimitives } = require("../src/security");

test("v3.0 P0-3: Streaming AES-256-GCM backup + AOF-aware restore removes appendonlydir before loading RDB", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v30-bkp-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "appendonlydir"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "appendonlydir", "appendonly.aof.1.base.rdb"), "OLD_AOF_DATA");

  const validRdb = Buffer.from("REDIS0011\xfa\tredis-ver\x057.2.0\xff" + "A".repeat(128));
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), validRdb);

  const cfg = { redisPassword: "super_strong_test_backup_secret_key", aofEnabled: true, backupEncrypt: true, backupRetentionCount: 5 };
  const bm = new BackupManager(cfg, null, { dataDir, backupDir, historyFile: histFile });

  const entry = await bm.createBackup({ trigger: "test", skipBgsave: true });
  assert.equal(entry.verified, true);
  assert.equal(entry.encrypted, true);

  // Overwrite live dump.rdb with different bytes, then restore
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), Buffer.from("REDIS0011CORRUPTED_LIVE_CONTENT"));
  const res = await bm.restoreBackup(entry.id, { skipRedisRestart: true });
  assert.equal(res.status, "restored");
  // Old appendonlydir MUST be removed so Redis loads dump.rdb!
  assert.equal(fs.existsSync(path.join(dataDir, "appendonlydir")), false);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "dump.rdb")), validRdb);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("v3.0 P0-1: Agent areAllArgsPrimitives rejects nested arrays/objects", () => {
  assert.equal(areAllArgsPrimitives(["MGET", "a", "b"]), true);
  assert.equal(areAllArgsPrimitives(["MGET", ["a", "b"]]), false);
  assert.equal(areAllArgsPrimitives(["SET", "k", null]), false);
  assert.equal(areAllArgsPrimitives(["SET", "k", { x: 1 }]), false);
});
