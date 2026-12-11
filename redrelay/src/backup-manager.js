"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { DATA_DIR, BACKUP_DIR, BACKUP_HISTORY_FILE, readJsonSafe, writeJsonAtomic } = require("./config");
const { writeAudit } = require("./security");

const MAGIC_ENC = Buffer.from("RRBK");

class BackupManager {
  constructor(cfg, redisMgr, customDirs) {
    this.cfg = cfg;
    this.redisMgr = redisMgr;
    this.dataDir = (customDirs && customDirs.dataDir) || DATA_DIR;
    this.backupDir = (customDirs && customDirs.backupDir) || BACKUP_DIR;
    this.historyFile = (customDirs && customDirs.historyFile) || BACKUP_HISTORY_FILE;
    this.inFlight = false;
  }

  ensurePaths() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
  }

  readHistory() {
    const h = readJsonSafe(this.historyFile, null);
    if (h && Array.isArray(h.backups)) return h;
    return { backups: [], failures: [], lastSuccessAt: null, lastFailureAt: null, lastRestore: null };
  }

  saveHistory(hist) {
    hist.backups = (hist.backups || []).slice(0, 50);
    hist.failures = (hist.failures || []).slice(0, 30);
    writeJsonAtomic(this.historyFile, hist, 0o600);
  }

  deriveKey(salt) {
    const secret = String(this.cfg.backupKey || this.cfg.redisPassword || "");
    if (!secret) throw new Error("Backup encryption key unavailable");
    return crypto.scryptSync(secret, salt, 32);
  }

  encryptBuffer(plainBuf) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = this.deriveKey(salt);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    const sha = crypto.createHash("sha256").update(plainBuf).digest();
    return Buffer.concat([MAGIC_ENC, salt, iv, tag, sha, enc]);
  }

  decryptBuffer(packedBuf) {
    if (!Buffer.isBuffer(packedBuf) || packedBuf.length < 80) throw new Error("Encrypted backup file is truncated or corrupt");
    if (!packedBuf.subarray(0, 4).equals(MAGIC_ENC)) throw new Error("Invalid encrypted backup magic header");
    const salt = packedBuf.subarray(4, 20), iv = packedBuf.subarray(20, 32), tag = packedBuf.subarray(32, 48);
    const expectedSha = packedBuf.subarray(48, 80), enc = packedBuf.subarray(80);
    const key = this.deriveKey(salt);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    const actualSha = crypto.createHash("sha256").update(plain).digest();
    if (!crypto.timingSafeEqual(expectedSha, actualSha)) throw new Error("Decrypted backup SHA-256 checksum mismatch");
    return plain;
  }

  validateRdbHeader(buf) {
    return Buffer.isBuffer(buf) && buf.length >= 9 && buf.subarray(0, 5).toString("ascii") === "REDIS";
  }

  async createBackup(opts) {
    if (this.inFlight) throw Object.assign(new Error("A backup operation is already running"), { statusCode: 409 });
    this.inFlight = true;
    this.ensurePaths();

    const options = opts || {};
    const trigger = String(options.trigger || "manual");
    const encrypt = options.encrypt !== undefined ? Boolean(options.encrypt) : (this.cfg.backupEncrypt !== false);
    const hist = this.readHistory();

    try {
      if (this.redisMgr && !options.skipBgsave) {
        const r = this.redisMgr.getClient(0);
        const prevSave = String(await r.call("LASTSAVE").catch(() => "0"));
        await r.bgsave();
        for (let i = 0; i < 20; i++) {
          await new Promise((res) => setTimeout(res, 250));
          const curSave = String(await r.call("LASTSAVE").catch(() => prevSave));
          if (curSave !== prevSave) break;
        }
      }

      const rdbPath = path.join(this.dataDir, "dump.rdb");
      if (!fs.existsSync(rdbPath)) throw new Error("Local dump.rdb not found at " + rdbPath);

      const plainBuf = fs.readFileSync(rdbPath);
      if (!this.validateRdbHeader(plainBuf)) throw new Error("dump.rdb failed REDIS header validation");

      const sha256 = crypto.createHash("sha256").update(plainBuf).digest("hex");
      const id = "bkp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
      const fileName = id + (encrypt ? ".rdb.enc" : ".rdb");
      const destPath = path.join(this.backupDir, fileName);

      const outputBuf = encrypt ? this.encryptBuffer(plainBuf) : plainBuf;
      const tmpPath = destPath + ".tmp";
      fs.writeFileSync(tmpPath, outputBuf, { mode: 0o600 });
      fs.renameSync(tmpPath, destPath);

      const entry = {
        id, fileName, trigger, storageType: "local_device_storage", encrypted: encrypt,
        rawSizeBytes: plainBuf.length, storedSizeBytes: outputBuf.length, sha256,
        verified: true, verifiedAt: new Date().toISOString(), createdAt: new Date().toISOString()
      };

      hist.backups.unshift(entry);
      hist.lastSuccessAt = entry.createdAt;
      this.applyRetention(hist);
      this.saveHistory(hist);
      writeAudit("[BACKUP_OK] id=" + id + " | trigger=" + trigger + " | enc=" + encrypt + " | bytes=" + outputBuf.length);
      return entry;
    } catch (err) {
      const failRec = { trigger, error: err && err.message ? err.message : String(err), at: new Date().toISOString() };
      hist.failures.unshift(failRec);
      hist.lastFailureAt = failRec.at;
      this.saveHistory(hist);
      writeAudit("[BACKUP_FAIL] trigger=" + trigger + " | err=" + failRec.error);
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  applyRetention(hist) {
    const keep = Math.max(1, Number(this.cfg.backupRetentionCount || 10));
    while (hist.backups.length > keep) {
      const removed = hist.backups.pop();
      if (removed && removed.fileName) { try { fs.unlinkSync(path.join(this.backupDir, removed.fileName)); } catch {} }
    }
  }

  verifyBackup(backupId) {
    const hist = this.readHistory();
    const target = backupId ? hist.backups.find((b) => b.id === backupId) : hist.backups[0];
    if (!target) throw Object.assign(new Error("Backup not found"), { statusCode: 404 });
    const fullPath = path.join(this.backupDir, target.fileName);
    if (!fs.existsSync(fullPath)) {
      target.verified = false;
      this.saveHistory(hist);
      throw Object.assign(new Error("Backup file missing on disk: " + target.fileName), { statusCode: 404 });
    }
    const rawDisk = fs.readFileSync(fullPath);
    const plain = target.encrypted ? this.decryptBuffer(rawDisk) : rawDisk;
    const sha256 = crypto.createHash("sha256").update(plain).digest("hex");
    const headerOk = this.validateRdbHeader(plain);
    const checksumOk = sha256 === target.sha256;
    target.verified = Boolean(headerOk && checksumOk);
    target.verifiedAt = new Date().toISOString();
    this.saveHistory(hist);
    if (!target.verified) throw Object.assign(new Error("Backup integrity check failed"), { statusCode: 422 });
    writeAudit("[BACKUP_VERIFY_OK] id=" + target.id);
    return { id: target.id, verified: true, headerOk, checksumOk, sha256, rawSizeBytes: plain.length, verifiedAt: target.verifiedAt };
  }

  async restoreBackup(backupId, opts) {
    const options = opts || {};
    const hist = this.readHistory();
    const target = hist.backups.find((b) => b.id === backupId);
    if (!target) throw Object.assign(new Error("Backup ID not found"), { statusCode: 404 });
    const fullPath = path.join(this.backupDir, target.fileName);
    if (!fs.existsSync(fullPath)) throw Object.assign(new Error("Backup file missing on disk"), { statusCode: 404 });

    const rawDisk = fs.readFileSync(fullPath);
    const plain = target.encrypted ? this.decryptBuffer(rawDisk) : rawDisk;
    const sha256 = crypto.createHash("sha256").update(plain).digest("hex");
    if (!this.validateRdbHeader(plain) || sha256 !== target.sha256) {
      throw Object.assign(new Error("Refusing restore: backup failed integrity verification"), { statusCode: 422 });
    }

    this.ensurePaths();
    const liveRdb = path.join(this.dataDir, "dump.rdb");
    const preRestoreCopy = path.join(this.dataDir, "dump.rdb.pre-restore." + Date.now());
    const manageRedis = Boolean(this.redisMgr && !options.skipRedisRestart);
    if (manageRedis) await this.redisMgr.stopServer().catch(() => {});

    try {
      if (fs.existsSync(liveRdb)) fs.copyFileSync(liveRdb, preRestoreCopy);
      const tmpRdb = liveRdb + ".restoring";
      fs.writeFileSync(tmpRdb, plain, { mode: 0o600 });
      fs.renameSync(tmpRdb, liveRdb);
      if (manageRedis) await this.redisMgr.startServer();

      hist.lastRestore = {
        backupId: target.id, status: "restored",
        preRestoreSnapshot: fs.existsSync(preRestoreCopy) ? path.basename(preRestoreCopy) : null,
        at: new Date().toISOString()
      };
      this.saveHistory(hist);
      writeAudit("[BACKUP_RESTORE_OK] id=" + target.id);
      return hist.lastRestore;
    } catch (err) {
      if (fs.existsSync(preRestoreCopy)) { try { fs.copyFileSync(preRestoreCopy, liveRdb); } catch {} }
      hist.lastRestore = { backupId: target.id, status: "failed", error: err.message, at: new Date().toISOString() };
      this.saveHistory(hist);
      writeAudit("[BACKUP_RESTORE_FAIL] id=" + target.id + " | err=" + err.message);
      throw err;
    }
  }

  getStatus() {
    const hist = this.readHistory();
    return {
      storageType: "local_device_storage",
      note: "Local checksummed RDB snapshots stored on device (not remote cloud replication).",
      backupDir: this.backupDir,
      retentionCount: Number(this.cfg.backupRetentionCount || 10),
      intervalMin: Number(this.cfg.backupIntervalMin || 60),
      encryptEnabled: this.cfg.backupEncrypt !== false,
      lastSuccessAt: hist.lastSuccessAt, lastFailureAt: hist.lastFailureAt, lastRestore: hist.lastRestore,
      count: hist.backups.length, backups: hist.backups, failures: hist.failures
    };
  }
}

module.exports = { BackupManager };
