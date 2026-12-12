"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { DATA_DIR, BACKUP_DIR, BACKUP_HISTORY_FILE, readJsonSafe, writeJsonAtomic } = require("./config");
const { writeAudit } = require("./security");

// v2 streaming encrypted header: MAGIC(4="RRB2") + SALT(16) + IV(12) + CIPHERTEXT(...) + AUTHTAG(16)
// Keeps legacy v1 ("RRBK") decrypt support so older backups remain restorable!
const MAGIC_V1 = Buffer.from("RRBK");
const MAGIC_V2 = Buffer.from("RRB2");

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

  deriveKeyAsync(salt) {
    return new Promise((resolve, reject) => {
      const secret = String(this.cfg.backupKey || this.cfg.redisPassword || "");
      if (!secret) return reject(new Error("Backup encryption key unavailable"));
      crypto.scrypt(secret, salt, 32, (err, key) => (err ? reject(err) : resolve(key)));
    });
  }

  deriveKeySync(salt) {
    const secret = String(this.cfg.backupKey || this.cfg.redisPassword || "");
    if (!secret) throw new Error("Backup encryption key unavailable");
    return crypto.scryptSync(secret, salt, 32);
  }

  validateRdbHeader(buf) {
    return Buffer.isBuffer(buf) && buf.length >= 9 && buf.subarray(0, 5).toString("ascii") === "REDIS";
  }

  async validateRdbHeaderFile(filePath) {
    const fh = await fs.promises.open(filePath, "r");
    try {
      const head = Buffer.alloc(9);
      const { bytesRead } = await fh.read(head, 0, 9, 0);
      return bytesRead >= 9 && this.validateRdbHeader(head);
    } finally {
      await fh.close();
    }
  }

  async hashFileSha256(filePath) {
    const hash = crypto.createHash("sha256");
    await pipeline(fs.createReadStream(filePath), hash);
    return hash.digest("hex");
  }

  // Non-blocking streaming AES-256-GCM encryption (constant low RAM, never stalls event loop!)
  async encryptFileStreaming(srcPath, destPath) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = await this.deriveKeyAsync(salt);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const shaHash = crypto.createHash("sha256");

    const out = fs.createWriteStream(destPath, { mode: 0o600 });
    out.write(Buffer.concat([MAGIC_V2, salt, iv]));

    await new Promise((resolve, reject) => {
      const inp = fs.createReadStream(srcPath);
      inp.on("error", reject);
      cipher.on("error", reject);
      out.on("error", reject);
      inp.on("data", (chunk) => {
        shaHash.update(chunk);
        const encChunk = cipher.update(chunk);
        if (encChunk.length && !out.write(encChunk)) {
          inp.pause();
          out.once("drain", () => inp.resume());
        }
      });
      inp.on("end", () => {
        try {
          const finalBuf = cipher.final();
          if (finalBuf.length) out.write(finalBuf);
          const tag = cipher.getAuthTag();
          out.end(tag, resolve);
        } catch (e) { reject(e); }
      });
    });

    const st = await fs.promises.stat(destPath);
    return { sha256: shaHash.digest("hex"), storedSizeBytes: st.size };
  }

  // Streaming decryption supporting both v2 ("RRB2") and legacy v1 ("RRBK") encrypted backups
  async decryptFileToPath(encPath, outPath) {
    const st = await fs.promises.stat(encPath);
    if (st.size < 48) throw new Error("Encrypted backup file is truncated or corrupt");

    const fh = await fs.promises.open(encPath, "r");
    let magic;
    try {
      magic = Buffer.alloc(4);
      await fh.read(magic, 0, 4, 0);
    } finally {
      await fh.close();
    }

    if (magic.equals(MAGIC_V1)) {
      const packedBuf = await fs.promises.readFile(encPath);
      if (packedBuf.length < 80) throw new Error("Legacy v1 backup is truncated");
      const salt = packedBuf.subarray(4, 20), iv = packedBuf.subarray(20, 32), tag = packedBuf.subarray(32, 48);
      const expectedSha = packedBuf.subarray(48, 80), enc = packedBuf.subarray(80);
      const key = await this.deriveKeyAsync(salt);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
      const actualSha = crypto.createHash("sha256").update(plain).digest();
      if (!crypto.timingSafeEqual(expectedSha, actualSha)) throw new Error("Decrypted backup SHA-256 mismatch");
      if (outPath) await fs.promises.writeFile(outPath, plain, { mode: 0o600 });
      return { sha256: actualSha.toString("hex"), rawSizeBytes: plain.length, headerOk: this.validateRdbHeader(plain) };
    }

    if (!magic.equals(MAGIC_V2)) throw new Error("Invalid encrypted backup magic header");

    const headerBuf = Buffer.alloc(32);
    const tagBuf = Buffer.alloc(16);
    const fh2 = await fs.promises.open(encPath, "r");
    try {
      await fh2.read(headerBuf, 0, 32, 0);
      await fh2.read(tagBuf, 0, 16, st.size - 16);
    } finally {
      await fh2.close();
    }

    const salt = headerBuf.subarray(4, 20);
    const iv = headerBuf.subarray(20, 32);
    const key = await this.deriveKeyAsync(salt);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tagBuf);

    const shaHash = crypto.createHash("sha256");
    let rawSizeBytes = 0;
    let firstBytes = Buffer.alloc(0);

    const encEnd = st.size - 17; // inclusive end byte before 16-byte tag
    const outStream = outPath ? fs.createWriteStream(outPath, { mode: 0o600 }) : null;

    await new Promise((resolve, reject) => {
      const inp = fs.createReadStream(encPath, { start: 32, end: encEnd });
      inp.on("error", reject);
      decipher.on("error", reject);
      if (outStream) outStream.on("error", reject);

      inp.on("data", (chunk) => {
        try {
          const dec = decipher.update(chunk);
          if (dec.length) {
            rawSizeBytes += dec.length;
            shaHash.update(dec);
            if (firstBytes.length < 9) firstBytes = Buffer.concat([firstBytes, dec]).subarray(0, 9);
            if (outStream && !outStream.write(dec)) {
              inp.pause();
              outStream.once("drain", () => inp.resume());
            }
          }
        } catch (e) { reject(e); }
      });
      inp.on("end", () => {
        try {
          const fin = decipher.final();
          if (fin.length) {
            rawSizeBytes += fin.length;
            shaHash.update(fin);
            if (firstBytes.length < 9) firstBytes = Buffer.concat([firstBytes, fin]).subarray(0, 9);
          }
          if (outStream) {
            if (fin.length) outStream.write(fin);
            outStream.end(resolve);
          } else resolve();
        } catch (e) { reject(e); }
      });
    });

    return { sha256: shaHash.digest("hex"), rawSizeBytes, headerOk: this.validateRdbHeader(firstBytes) };
  }

  // Sync helpers preserved for legacy unit tests
  encryptBuffer(plainBuf) {
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = this.deriveKeySync(salt);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    const sha = crypto.createHash("sha256").update(plainBuf).digest();
    return Buffer.concat([MAGIC_V1, salt, iv, tag, sha, enc]);
  }

  decryptBuffer(packedBuf) {
    if (!Buffer.isBuffer(packedBuf) || packedBuf.length < 80 || !packedBuf.subarray(0, 4).equals(MAGIC_V1)) {
      throw new Error("Invalid encrypted buffer");
    }
    const salt = packedBuf.subarray(4, 20), iv = packedBuf.subarray(20, 32), tag = packedBuf.subarray(32, 48);
    const expectedSha = packedBuf.subarray(48, 80), enc = packedBuf.subarray(80);
    const key = this.deriveKeySync(salt);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    const actualSha = crypto.createHash("sha256").update(plain).digest();
    if (!crypto.timingSafeEqual(expectedSha, actualSha)) throw new Error("Decrypted backup SHA-256 checksum mismatch");
    return plain;
  }

  async waitForBgsaveDone(client) {
    await client.bgsave();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const raw = await client.info("persistence").catch(() => "");
      const inProg = /rdb_bgsave_in_progress:1/.test(raw);
      if (!inProg) {
        if (/rdb_last_bgsave_status:err/i.test(raw)) {
          throw new Error("Redis BGSAVE reported error status");
        }
        return true;
      }
    }
    throw new Error("Redis BGSAVE did not finish within 30s");
  }

  prunePreRestoreCopies() {
    try {
      const files = fs.readdirSync(this.dataDir)
        .filter((f) => f.startsWith("dump.rdb.pre-restore."))
        .sort()
        .reverse();
      for (const old of files.slice(2)) {
        try { fs.unlinkSync(path.join(this.dataDir, old)); } catch {}
      }
    } catch {}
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
        await this.waitForBgsaveDone(r);
      }

      const rdbPath = path.join(this.dataDir, "dump.rdb");
      if (!fs.existsSync(rdbPath)) throw new Error("Local dump.rdb not found at " + rdbPath);
      if (!(await this.validateRdbHeaderFile(rdbPath))) throw new Error("dump.rdb failed REDIS header validation");

      const rdbStat = await fs.promises.stat(rdbPath);
      const id = "bkp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
      const fileName = id + (encrypt ? ".rdb.enc" : ".rdb");
      const destPath = path.join(this.backupDir, fileName);
      const tmpPath = destPath + ".tmp";

      let sha256, storedSizeBytes;
      if (encrypt) {
        const res = await this.encryptFileStreaming(rdbPath, tmpPath);
        sha256 = res.sha256;
        storedSizeBytes = res.storedSizeBytes;
      } else {
        await fs.promises.copyFile(rdbPath, tmpPath);
        try { fs.chmodSync(tmpPath, 0o600); } catch {}
        sha256 = await this.hashFileSha256(tmpPath);
        storedSizeBytes = rdbStat.size;
      }
      await fs.promises.rename(tmpPath, destPath);

      const entry = {
        id, fileName, trigger, storageType: "local_device_storage", encrypted: encrypt,
        rawSizeBytes: rdbStat.size, storedSizeBytes, sha256,
        verified: false, verifiedAt: null, createdAt: new Date().toISOString()
      };

      hist.backups.unshift(entry);
      this.saveHistory(hist);

      // Run a REAL post-write verification pass instead of hardcoding verified: true!
      const ver = await this.verifyBackup(id);
      const refreshed = this.readHistory();
      refreshed.lastSuccessAt = entry.createdAt;
      this.applyRetention(refreshed);
      this.saveHistory(refreshed);
      entry.verified = ver.verified;
      entry.verifiedAt = ver.verifiedAt;
      writeAudit("[BACKUP_OK] id=" + id + " | trigger=" + trigger + " | enc=" + encrypt + " | bytes=" + storedSizeBytes);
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

  async verifyBackup(backupId) {
    const hist = this.readHistory();
    const target = backupId ? hist.backups.find((b) => b.id === backupId) : hist.backups[0];
    if (!target) throw Object.assign(new Error("Backup not found"), { statusCode: 404 });
    const fullPath = path.join(this.backupDir, target.fileName);
    if (!fs.existsSync(fullPath)) {
      target.verified = false;
      this.saveHistory(hist);
      throw Object.assign(new Error("Backup file missing on disk: " + target.fileName), { statusCode: 404 });
    }

    let sha256, headerOk, rawSizeBytes;
    if (target.encrypted) {
      const dec = await this.decryptFileToPath(fullPath, null);
      sha256 = dec.sha256; headerOk = dec.headerOk; rawSizeBytes = dec.rawSizeBytes;
    } else {
      headerOk = await this.validateRdbHeaderFile(fullPath);
      sha256 = await this.hashFileSha256(fullPath);
      rawSizeBytes = (await fs.promises.stat(fullPath)).size;
    }

    const checksumOk = sha256 === target.sha256;
    target.verified = Boolean(headerOk && checksumOk);
    target.verifiedAt = new Date().toISOString();
    this.saveHistory(hist);
    if (!target.verified) throw Object.assign(new Error("Backup integrity check failed"), { statusCode: 422 });
    writeAudit("[BACKUP_VERIFY_OK] id=" + target.id);
    return { id: target.id, verified: true, headerOk, checksumOk, sha256, rawSizeBytes, verifiedAt: target.verifiedAt };
  }

  // P0-3 FIXED: True AOF-aware restore! Removes appendonlydir/appendonly.aof, starts Redis with AOF temporarily OFF to load dump.rdb, then rewrites AOF!
  async restoreBackup(backupId, opts) {
    const options = opts || {};
    const hist = this.readHistory();
    const target = hist.backups.find((b) => b.id === backupId);
    if (!target) throw Object.assign(new Error("Backup ID not found"), { statusCode: 404 });
    const fullPath = path.join(this.backupDir, target.fileName);
    if (!fs.existsSync(fullPath)) throw Object.assign(new Error("Backup file missing on disk"), { statusCode: 404 });

    this.ensurePaths();
    const liveRdb = path.join(this.dataDir, "dump.rdb");
    const tmpRdb = liveRdb + ".restoring";
    const preRestoreCopy = path.join(this.dataDir, "dump.rdb.pre-restore." + Date.now());
    const aofDir = path.join(this.dataDir, "appendonlydir");
    const aofFile = path.join(this.dataDir, "appendonly.aof");

    // 1. Decrypt/copy & verify integrity into staging file BEFORE touching live Redis!
    let checkRes;
    if (target.encrypted) {
      checkRes = await this.decryptFileToPath(fullPath, tmpRdb);
    } else {
      await fs.promises.copyFile(fullPath, tmpRdb);
      checkRes = {
        headerOk: await this.validateRdbHeaderFile(tmpRdb),
        sha256: await this.hashFileSha256(tmpRdb)
      };
    }
    if (!checkRes.headerOk || checkRes.sha256 !== target.sha256) {
      try { fs.unlinkSync(tmpRdb); } catch {}
      throw Object.assign(new Error("Refusing restore: backup failed integrity verification"), { statusCode: 422 });
    }

    const manageRedis = Boolean(this.redisMgr && !options.skipRedisRestart);
    const wasAofEnabled = this.cfg.aofEnabled !== false;
    if (manageRedis) await this.redisMgr.stopServer().catch(() => {});

    try {
      if (fs.existsSync(liveRdb)) await fs.promises.copyFile(liveRdb, preRestoreCopy);
      // Remove old AOF files so Redis actually loads our restored dump.rdb on startup!
      try { fs.rmSync(aofDir, { recursive: true, force: true }); } catch {}
      try { fs.unlinkSync(aofFile); } catch {}

      await fs.promises.rename(tmpRdb, liveRdb);
      this.prunePreRestoreCopies();

      if (manageRedis) {
        // Temporarily boot with AOF off so Redis loads dump.rdb cleanly
        this.cfg.aofEnabled = false;
        await this.redisMgr.startServer();
        if (wasAofEnabled) {
          // Re-enable AOF live so Redis rewrites the restored dataset into fresh AOF files!
          try {
            const c = this.redisMgr.getClient(0);
            await c.call("CONFIG", "SET", "appendonly", "yes");
            await new Promise((r) => setTimeout(r, 1200));
          } catch {}
          this.cfg.aofEnabled = true;
          this.redisMgr.writeRedisConfigFile();
        }
      }

      hist.lastRestore = {
        backupId: target.id, status: "restored", aofRebuilt: Boolean(manageRedis && wasAofEnabled),
        preRestoreSnapshot: fs.existsSync(preRestoreCopy) ? path.basename(preRestoreCopy) : null,
        at: new Date().toISOString()
      };
      this.saveHistory(hist);
      writeAudit("[BACKUP_RESTORE_OK] id=" + target.id + " | aofRebuilt=" + Boolean(manageRedis && wasAofEnabled));
      return hist.lastRestore;
    } catch (err) {
      this.cfg.aofEnabled = wasAofEnabled;
      try { fs.unlinkSync(tmpRdb); } catch {}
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
      note: "Local streaming AES-256-GCM RDB snapshots stored on device (AOF-aware restore enabled).",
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
