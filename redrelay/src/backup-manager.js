"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { DATA_DIR, BACKUP_DIR, BACKUP_HISTORY_FILE, readJsonSafe, writeJsonAtomic } = require("./config");
const { writeAudit } = require("./security");
const { uploadEncryptedBackupToS3, listRemoteBackups, verifyRemoteBackup, downloadRemoteBackup, deleteRemoteBackup } = require("./offsite-backup");

// v3 streaming encrypted header (authenticated via GCM AAD):
// MAGIC(4="RRB3") + VER(1=0x03) + KEY_ID_LEN(1) + KEY_ID(N) + SALT(16) + IV(12) + META_LEN(2 BE) + META_JSON(M) + CIPHERTEXT + AUTHTAG(16)
// Preserves full backward-compatible decryption for v2 ("RRB2") and legacy v1 ("RRBK") backups!
const MAGIC_V1 = Buffer.from("RRBK");
const MAGIC_V2 = Buffer.from("RRB2");
const MAGIC_V3 = Buffer.from("RRB3");
const FORMAT_V3 = 0x03;

class BackupManager {
  constructor(cfg, redisMgr, customDirs) {
    this.cfg = cfg;
    this.redisMgr = redisMgr;
    this.dataDir = (customDirs && customDirs.dataDir) || DATA_DIR;
    this.backupDir = (customDirs && customDirs.backupDir) || BACKUP_DIR;
    this.historyFile = (customDirs && customDirs.historyFile) || BACKUP_HISTORY_FILE;
    this.restoreStateFile = path.join(path.dirname(this.historyFile), "restore-state.json");
    this.inFlight = false;
  }

  writeRestoreState(stateObj) {
    // P0-10 Fail-Closed: NEVER silently swallow restore journal write errors!
    writeJsonAtomic(this.restoreStateFile, { ...stateObj, updatedAt: new Date().toISOString() }, 0o600);
  }

  clearRestoreState() {
    try { if (fs.existsSync(this.restoreStateFile)) fs.unlinkSync(this.restoreStateFile); } catch {}
  }

  async recoverInterruptedRestore() {
    const st = readJsonSafe(this.restoreStateFile, null);
    if (!st || !st.phase || st.phase === "committed" || st.phase === "rolled_back") return { recovered: false };
    const liveRdb = path.join(this.dataDir, "dump.rdb");
    const aofDir = path.join(this.dataDir, "appendonlydir");
    const aofFile = path.join(this.dataDir, "appendonly.aof");
    const errors = [];
    writeAudit("[BACKUP_CRASH_RECOVERY] Found interrupted restore phase=" + st.phase + " id=" + st.backupId + " — rolling back...");
    if (st.preRestoreCopy && fs.existsSync(st.preRestoreCopy)) {
      try { fs.copyFileSync(st.preRestoreCopy, liveRdb); } catch (e) { errors.push("rdb_restore:" + e.message); }
    }
    if (st.preRestoreAofStage && fs.existsSync(st.preRestoreAofStage)) {
      const stagedDir = path.join(st.preRestoreAofStage, "appendonlydir");
      const stagedFile = path.join(st.preRestoreAofStage, "appendonly.aof");
      if (fs.existsSync(stagedDir)) {
        try { fs.rmSync(aofDir, { recursive: true, force: true }); fs.renameSync(stagedDir, aofDir); } catch (e) { errors.push("aof_dir_restore:" + e.message); }
      }
      if (fs.existsSync(stagedFile)) {
        try { if (fs.existsSync(aofFile)) fs.unlinkSync(aofFile); fs.renameSync(stagedFile, aofFile); } catch (e) { errors.push("aof_file_restore:" + e.message); }
      }
      if (!errors.length) {
        try { fs.rmSync(st.preRestoreAofStage, { recursive: true, force: true }); } catch {}
      }
    }
    if (typeof st.wasAofEnabled === "boolean") this.cfg.aofEnabled = st.wasAofEnabled;
    if (this.redisMgr) {
      try { this.redisMgr.writeRedisConfigFile(); } catch (e) { errors.push("conf_write:" + e.message); }
      try {
        await this.redisMgr.startServer();
        const c = typeof this.redisMgr.getAdminClient === "function" ? this.redisMgr.getAdminClient(0) : (typeof this.redisMgr.getClient === "function" ? this.redisMgr.getClient(0) : null);
        if (c && typeof c.ping === "function") {
          const pong = await c.ping();
          if (pong !== "PONG") errors.push("redis_ping:unexpected_" + String(pong));
        }
      } catch (e) { errors.push("redis_start:" + e.message); }
    }
    if (errors.length) {
      try { this.writeRestoreState({ ...st, phase: "rollback_failed", errors }); } catch {}
      return { recovered: false, rollbackFailed: true, errors, backupId: st.backupId, fromPhase: st.phase };
    }
    try { this.writeRestoreState({ ...st, phase: "rolled_back" }); } catch {}
    this.clearRestoreState();
    return { recovered: true, rolledBackBackupId: st.backupId, fromPhase: st.phase };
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

  getCandidateSecrets(preferredKeyId) {
    const out = [];
    const pushUniq = (s) => { const v = String(s || "").trim(); if (v && !out.includes(v)) out.push(v); };
    const ring = (this.cfg && this.cfg.backupKeyRing && typeof this.cfg.backupKeyRing === "object") ? this.cfg.backupKeyRing : null;
    if (preferredKeyId && ring && ring[preferredKeyId]) pushUniq(ring[preferredKeyId]);
    pushUniq(this.cfg && this.cfg.backupKey);
    if (ring) { for (const v of Object.values(ring)) pushUniq(v); }
    pushUniq(this.cfg && this.cfg.redisPassword);
    return out;
  }

  deriveKeyAsync(salt, secretOverride) {
    return new Promise((resolve, reject) => {
      const secret = String(secretOverride || (this.cfg && (this.cfg.backupKey || this.cfg.redisPassword)) || "");
      if (!secret) return reject(new Error("Backup encryption key unavailable"));
      crypto.scrypt(secret, salt, 32, (err, key) => (err ? reject(err) : resolve(key)));
    });
  }

  deriveKeySync(salt, secretOverride) {
    const secret = String(secretOverride || (this.cfg && (this.cfg.backupKey || this.cfg.redisPassword)) || "");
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

  // Non-blocking streaming AES-256-GCM encryption using RRB3 authenticated header (keyId + metadata bound via AAD!)
  async encryptFileStreaming(srcPath, destPath, meta) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const keyId = String((meta && meta.keyId) || (this.cfg && this.cfg.backupKeyId) || "bk_v1").slice(0, 64);
    const keyIdBuf = Buffer.from(keyId, "utf8");
    const secret = String((meta && meta.secret) || (this.cfg && this.cfg.backupKey) || (this.cfg && this.cfg.redisPassword) || "");
    const key = await this.deriveKeyAsync(salt, secret);
    const metaJsonBuf = Buffer.from(JSON.stringify({
      format: "rdb",
      keyId,
      rawSizeBytes: Number((meta && meta.rawSizeBytes) || 0),
      createdAt: (meta && meta.createdAt) || new Date().toISOString()
    }), "utf8");
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(metaJsonBuf.length, 0);
    const headerBuf = Buffer.concat([MAGIC_V3, Buffer.from([FORMAT_V3, keyIdBuf.length]), keyIdBuf, salt, iv, lenBuf, metaJsonBuf]);

    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(headerBuf);
    const shaHash = crypto.createHash("sha256");

    const out = fs.createWriteStream(destPath, { mode: 0o600 });
    out.write(headerBuf);

    await new Promise((resolve, reject) => {
      const inp = fs.createReadStream(srcPath);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { inp.destroy(); } catch {}
        try { out.destroy(); } catch {}
        reject(err);
      };
      inp.on("error", fail);
      cipher.on("error", fail);
      out.on("error", fail);
      inp.on("data", (chunk) => {
        try {
          shaHash.update(chunk);
          const encChunk = cipher.update(chunk);
          if (encChunk.length && !out.write(encChunk)) {
            inp.pause();
            out.once("drain", () => inp.resume());
          }
        } catch (e) { fail(e); }
      });
      inp.on("end", () => {
        if (settled) return;
        try {
          const finalBuf = cipher.final();
          if (finalBuf.length) out.write(finalBuf);
          const tag = cipher.getAuthTag();
          out.end(tag, () => { if (!settled) { settled = true; resolve(); } });
        } catch (e) { fail(e); }
      });
    });

    const st = await fs.promises.stat(destPath);
    return { sha256: shaHash.digest("hex"), storedSizeBytes: st.size };
  }

  async peekEmbeddedKeyId(encPath) {
    try {
      const fh = await fs.promises.open(encPath, "r");
      try {
        const prefix = Buffer.alloc(6);
        const { bytesRead } = await fh.read(prefix, 0, 6, 0);
        if (bytesRead >= 6 && prefix.subarray(0, 4).equals(MAGIC_V3) && prefix[4] === FORMAT_V3) {
          const idLen = prefix[5];
          if (idLen > 0 && idLen <= 64) {
            const idBuf = Buffer.alloc(idLen);
            await fh.read(idBuf, 0, idLen, 6);
            return idBuf.toString("utf8");
          }
        }
      } finally { await fh.close(); }
    } catch {}
    return null;
  }

  // Streaming decryption supporting v3 ("RRB3" w/ AAD), v2 ("RRB2") and legacy v1 ("RRBK") across rotated backupKeyRing
  async decryptFileToPath(encPath, outPath, preferredKeyId) {
    const embeddedKeyId = await this.peekEmbeddedKeyId(encPath);
    const candidates = this.getCandidateSecrets(embeddedKeyId || preferredKeyId);
    if (!candidates.length) throw new Error("Backup encryption key unavailable");
    let lastErr = null;
    for (const secret of candidates) {
      try {
        return await this._decryptFileWithSecret(encPath, outPath, secret);
      } catch (err) {
        lastErr = err;
        if (outPath) { try { fs.unlinkSync(outPath); } catch {} }
      }
    }
    throw lastErr || new Error("Failed to decrypt backup with configured backup key ring");
  }

  async _decryptFileWithSecret(encPath, outPath, secret) {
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
      const key = await this.deriveKeyAsync(salt, secret);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(enc), decipher.final()]);
      const actualSha = crypto.createHash("sha256").update(plain).digest();
      if (!crypto.timingSafeEqual(expectedSha, actualSha)) throw new Error("Decrypted backup SHA-256 mismatch");
      if (outPath) await fs.promises.writeFile(outPath, plain, { mode: 0o600 });
      return { sha256: actualSha.toString("hex"), rawSizeBytes: plain.length, headerOk: this.validateRdbHeader(plain) };
    }

    let headerLen = 32;
    let salt, iv, aadBuf = null, formatVersion = "RRB2", embeddedMeta = null, embeddedKeyId = null;

    const fh2 = await fs.promises.open(encPath, "r");
    const tagBuf = Buffer.alloc(16);
    try {
      if (magic.equals(MAGIC_V3)) {
        formatVersion = "RRB3";
        const fixed = Buffer.alloc(6);
        await fh2.read(fixed, 0, 6, 0);
        if (fixed[4] !== FORMAT_V3) throw new Error("Unsupported RRB3 version byte");
        const keyIdLen = fixed[5];
        if (keyIdLen < 1 || keyIdLen > 64) throw new Error("Corrupt RRB3 keyId length");
        const keyIdBuf = Buffer.alloc(keyIdLen);
        await fh2.read(keyIdBuf, 0, keyIdLen, 6);
        embeddedKeyId = keyIdBuf.toString("utf8");
        const saltIvLen = Buffer.alloc(30);
        await fh2.read(saltIvLen, 0, 30, 6 + keyIdLen);
        salt = saltIvLen.subarray(0, 16);
        iv = saltIvLen.subarray(16, 28);
        const metaLen = saltIvLen.readUInt16BE(28);
        if (metaLen > 4096 || 6 + keyIdLen + 30 + metaLen + 16 > st.size) {
          throw new Error("Corrupt RRB3 metadata length");
        }
        const metaBuf = Buffer.alloc(metaLen);
        if (metaLen > 0) await fh2.read(metaBuf, 0, metaLen, 6 + keyIdLen + 30);
        headerLen = 6 + keyIdLen + 30 + metaLen;
        aadBuf = Buffer.concat([fixed, keyIdBuf, saltIvLen, metaBuf]);
        if (metaLen > 0) { try { embeddedMeta = JSON.parse(metaBuf.toString("utf8")); } catch { throw new Error("Corrupt RRB3 metadata JSON"); } }
      } else if (magic.equals(MAGIC_V2)) {
        const headerBuf = Buffer.alloc(32);
        await fh2.read(headerBuf, 0, 32, 0);
        salt = headerBuf.subarray(4, 20);
        iv = headerBuf.subarray(20, 32);
      } else {
        throw new Error("Invalid encrypted backup magic header");
      }
      await fh2.read(tagBuf, 0, 16, st.size - 16);
    } finally {
      await fh2.close();
    }

    const key = await this.deriveKeyAsync(salt, secret);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    if (aadBuf) decipher.setAAD(aadBuf);
    decipher.setAuthTag(tagBuf);

    const shaHash = crypto.createHash("sha256");
    let rawSizeBytes = 0;
    let firstBytes = Buffer.alloc(0);

    const encEnd = st.size - 17;
    const outStream = outPath ? fs.createWriteStream(outPath, { mode: 0o600 }) : null;

    await new Promise((resolve, reject) => {
      const inp = fs.createReadStream(encPath, { start: headerLen, end: encEnd });
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        try { inp.destroy(); } catch {}
        if (outStream) { try { outStream.destroy(); } catch {} }
        reject(e);
      };
      inp.on("error", fail);
      decipher.on("error", fail);
      if (outStream) outStream.on("error", fail);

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
        } catch (e) { fail(e); }
      });
      inp.on("end", () => {
        if (settled) return;
        try {
          const fin = decipher.final();
          if (fin.length) {
            rawSizeBytes += fin.length;
            shaHash.update(fin);
            if (firstBytes.length < 9) firstBytes = Buffer.concat([firstBytes, fin]).subarray(0, 9);
          }
          if (outStream) {
            if (fin.length) outStream.write(fin);
            outStream.end(() => { if (!settled) { settled = true; resolve(); } });
          } else { settled = true; resolve(); }
        } catch (e) { fail(e); }
      });
    });

    return { sha256: shaHash.digest("hex"), rawSizeBytes, headerOk: this.validateRdbHeader(firstBytes), formatVersion, keyId: embeddedKeyId, meta: embeddedMeta };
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
    if (this.inFlight) throw Object.assign(new Error("A backup operation is already running"), { statusCode: 409, code: "BACKUP_LOCK_BUSY" });
    this.inFlight = true;

    const options = opts || {};
    const trigger = String(options.trigger || "manual");
    const encrypt = options.encrypt !== undefined ? Boolean(options.encrypt) : (this.cfg.backupEncrypt !== false);
    let hist = null;
    let tmpPath = null;

    try {
      this.ensurePaths();
      hist = this.readHistory();
      if (this.redisMgr && !options.skipBgsave) {
        const r = typeof this.redisMgr.getAdminClient === "function" ? this.redisMgr.getAdminClient(0) : this.redisMgr.getClient(0);
        await this.waitForBgsaveDone(r);
      }

      const rdbPath = path.join(this.dataDir, "dump.rdb");
      if (!fs.existsSync(rdbPath)) throw new Error("Local dump.rdb not found at " + rdbPath);
      if (!(await this.validateRdbHeaderFile(rdbPath))) throw new Error("dump.rdb failed REDIS header validation");

      const rdbStat = await fs.promises.stat(rdbPath);
      const id = "bkp_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex");
      const fileName = id + (encrypt ? ".rdb.enc" : ".rdb");
      const destPath = path.join(this.backupDir, fileName);
      tmpPath = destPath + ".tmp";

      let sha256, storedSizeBytes;
      if (encrypt) {
        const res = await this.encryptFileStreaming(rdbPath, tmpPath, {
          keyId: this.cfg.backupKeyId || "bk_v1",
          rawSizeBytes: rdbStat.size,
          createdAt: new Date().toISOString()
        });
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
        formatVersion: encrypt ? "RRB3" : "RAW_RDB",
        keyId: encrypt ? (this.cfg.backupKeyId || "bk_v1") : null,
        rawSizeBytes: rdbStat.size, storedSizeBytes, sha256,
        verified: false, verifiedAt: null, createdAt: new Date().toISOString()
      };

      hist.backups.unshift(entry);
      this.saveHistory(hist);

      // Run a REAL post-write verification pass instead of hardcoding verified: true!
      const ver = await this.verifyBackup(id);
      const refreshed = this.readHistory();
      refreshed.lastSuccessAt = entry.createdAt;

      // Optional Off-Device Encrypted S3-compatible upload + remote HEAD verification (NEVER deletes local copy on failure!)
      const offsiteCfg = this.cfg && this.cfg.offsiteBackup;
      if (offsiteCfg && offsiteCfg.enabled && encrypt) {
        const remoteKey = ((offsiteCfg.prefix || "redrelay-backups").replace(/^\/+|\/+$/g, "")) + "/" + fileName;
        const targetRec = refreshed.backups.find((b) => b.id === id);
        try {
          const up = await uploadEncryptedBackupToS3({ filePath: destPath, key: remoteKey, config: offsiteCfg, fetchFn: options.fetchFn });
          await verifyRemoteBackup({ key: remoteKey, expectedSha256: up.sha256, expectedBytes: up.bytes, config: offsiteCfg, fetchFn: options.fetchFn });
          const remoteMeta = { uploaded: true, verified: true, bucket: offsiteCfg.bucket, key: remoteKey, encSha256: up.sha256, bytes: up.bytes, uploadedAt: new Date().toISOString() };
          if (targetRec) { targetRec.remote = remoteMeta; targetRec.storageType = "local_and_offsite_s3"; }
          entry.remote = remoteMeta;
          entry.storageType = "local_and_offsite_s3";
          writeAudit("[OFFSITE_BACKUP_OK] id=" + id + " | bucket=" + offsiteCfg.bucket + " | key=" + remoteKey);
        } catch (offErr) {
          const errMsg = offErr && offErr.message ? offErr.message : String(offErr);
          const remoteFail = { uploaded: false, verified: false, error: errMsg, failedAt: new Date().toISOString() };
          if (targetRec) targetRec.remote = remoteFail;
          entry.remote = remoteFail;
          refreshed.failures.unshift({ trigger: "offsite_upload:" + id, error: errMsg, at: remoteFail.failedAt });
          writeAudit("[OFFSITE_BACKUP_FAIL] id=" + id + " | localPreserved=true | err=" + errMsg);
        }
      }

      await this.applyRetention(refreshed, options.fetchFn);
      this.saveHistory(refreshed);
      entry.verified = ver.verified;
      entry.verifiedAt = ver.verifiedAt;
      writeAudit("[BACKUP_OK] id=" + id + " | trigger=" + trigger + " | enc=" + encrypt + " | bytes=" + storedSizeBytes);
      return entry;
    } catch (err) {
      if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch {} }
      const failRec = { trigger, error: err && err.message ? err.message : String(err), at: new Date().toISOString() };
      if (hist) {
        hist.failures.unshift(failRec);
        hist.lastFailureAt = failRec.at;
        try { this.saveHistory(hist); } catch {}
      }
      writeAudit("[BACKUP_FAIL] trigger=" + trigger + " | err=" + failRec.error);
      throw err;
    } finally {
      this.inFlight = false;
    }
  }

  async applyRetention(hist, fetchFn) {
    const keep = Math.max(1, Number(this.cfg.backupRetentionCount || 10));
    const offsiteCfg = this.cfg && this.cfg.offsiteBackup;
    const activeRestore = readJsonSafe(this.restoreStateFile, null);
    const protectedId = activeRestore && activeRestore.backupId ? String(activeRestore.backupId) : null;
    let idx = hist.backups.length - 1;
    while (hist.backups.length > keep && idx >= 1) {
      const cand = hist.backups[idx];
      if (protectedId && cand && cand.id === protectedId) { idx--; continue; }
      const otherVerifiedLocals = hist.backups.filter((b, i) => i !== idx && b && b.verified).length;
      const otherVerifiedRemotes = hist.backups.filter((b, i) => i !== idx && b && b.remote && b.remote.verified).length;
      if (cand && cand.verified && otherVerifiedLocals < 1) { idx--; continue; }
      if (offsiteCfg && offsiteCfg.enabled && cand && cand.remote && cand.remote.verified && otherVerifiedRemotes < 1) { idx--; continue; }

      // Verify remote deletion succeeds BEFORE removing metadata entry when pruneRemote is enabled!
      if (offsiteCfg && offsiteCfg.enabled && offsiteCfg.pruneRemote && cand && cand.remote && cand.remote.key && otherVerifiedRemotes >= 1) {
        try {
          await deleteRemoteBackup({ key: cand.remote.key, config: offsiteCfg, fetchFn });
        } catch {
          idx--;
          continue;
        }
      }
      hist.backups.splice(idx, 1);
      idx--;
      if (cand && cand.fileName) { try { fs.unlinkSync(path.join(this.backupDir, cand.fileName)); } catch {} }
    }
  }

  // v3.7 P0/P1: Hold shared lock across verify + download + decrypt + history + _restoreBackupLocked (zero deadlock!)
  async restoreFromRemoteKey(remoteKey, opts) {
    if (this.inFlight) throw Object.assign(new Error("Another backup or restore operation is already in progress"), { statusCode: 409, code: "BACKUP_LOCK_BUSY" });
    this.inFlight = true;
    try {
      const options = opts || {};
      const offsiteCfg = options.offsiteConfig || (this.cfg && this.cfg.offsiteBackup);
      if (!offsiteCfg || !offsiteCfg.endpoint || !offsiteCfg.bucket) {
        throw Object.assign(new Error("Off-device S3 backup configuration required to restore from remote key"), { statusCode: 400 });
      }
      this.ensurePaths();
      const fileName = path.basename(String(remoteKey || ""));
      if (!fileName) throw Object.assign(new Error("Invalid remote backup key"), { statusCode: 400 });
      const localDest = path.join(this.backupDir, fileName);
      const meta = await verifyRemoteBackup({ key: remoteKey, config: offsiteCfg, fetchFn: options.fetchFn });
      await downloadRemoteBackup({
        key: remoteKey,
        destPath: localDest,
        expectedSha256: meta.sha256 || null,
        config: offsiteCfg,
        fetchFn: options.fetchFn
      });
      const encrypted = fileName.endsWith(".enc");
      const dec = encrypted
        ? await this.decryptFileToPath(localDest, null, options.keyId || null)
        : { sha256: await this.hashFileSha256(localDest), rawSizeBytes: (await fs.promises.stat(localDest)).size, headerOk: await this.validateRdbHeaderFile(localDest), formatVersion: "RAW_RDB", keyId: null };
      if (!dec.headerOk) throw Object.assign(new Error("Remote backup failed REDIS RDB header validation"), { statusCode: 422 });
      const hist = this.readHistory();
      const id = fileName.replace(/\.rdb(\.enc)?$/, "");
      if (!hist.backups.some((b) => b.id === id)) {
        hist.backups.unshift({
          id, fileName, trigger: "remote_dr_import", storageType: "local_and_offsite_s3",
          encrypted, formatVersion: dec.formatVersion || (encrypted ? "RRB3" : "RAW_RDB"), keyId: dec.keyId || null,
          rawSizeBytes: dec.rawSizeBytes, storedSizeBytes: (await fs.promises.stat(localDest)).size,
          sha256: dec.sha256, verified: true, verifiedAt: new Date().toISOString(),
          remote: { uploaded: true, verified: true, bucket: offsiteCfg.bucket, key: remoteKey, encSha256: meta.sha256 || "" },
          createdAt: new Date().toISOString()
        });
        this.saveHistory(hist);
      }
      return await this._restoreBackupLocked(id, options);
    } finally {
      this.inFlight = false;
    }
  }

  exportRecoveryKeyMetadata() {
    const ring = (this.cfg && this.cfg.backupKeyRing && typeof this.cfg.backupKeyRing === "object") ? this.cfg.backupKeyRing : {};
    const keyIds = Object.keys(ring);
    const fingerprint = crypto.createHash("sha256").update(keyIds.sort().map((k) => k + ":" + crypto.createHash("sha256").update(String(ring[k])).digest("hex").slice(0, 12)).join("|")).digest("hex");
    return { activeKeyId: (this.cfg && this.cfg.backupKeyId) || "bk_v1", keyCount: keyIds.length, keyIds, fingerprintSha256: fingerprint };
  }

  async restoreFromRemoteBackup(backupId, opts) {
    if (this.inFlight) throw Object.assign(new Error("Another backup or restore operation is already in progress"), { statusCode: 409, code: "BACKUP_LOCK_BUSY" });
    this.inFlight = true;
    try {
      const options = opts || {};
      const offsiteCfg = options.offsiteConfig || (this.cfg && this.cfg.offsiteBackup);
      if (!offsiteCfg || !offsiteCfg.endpoint || !offsiteCfg.bucket) {
        throw Object.assign(new Error("Off-device S3 backup configuration required to restore from remote"), { statusCode: 400 });
      }
      const hist = this.readHistory();
      const target = hist.backups.find((b) => b.id === backupId);
      if (!target || !target.remote || !target.remote.key) {
        throw Object.assign(new Error("No remote backup metadata found for backupId " + backupId), { statusCode: 404 });
      }
      this.ensurePaths();
      const localDest = path.join(this.backupDir, target.fileName);
      await downloadRemoteBackup({
        key: target.remote.key,
        destPath: localDest,
        expectedSha256: target.remote.encSha256 || null,
        config: offsiteCfg,
        fetchFn: options.fetchFn
      });
      return await this._restoreBackupLocked(backupId, options);
    } finally {
      this.inFlight = false;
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
      const dec = await this.decryptFileToPath(fullPath, null, target.keyId);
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
    if (this.inFlight) throw Object.assign(new Error("Another backup or restore operation is already in progress"), { statusCode: 409, code: "BACKUP_LOCK_BUSY" });
    this.inFlight = true;
    try {
      return await this._restoreBackupLocked(backupId, opts);
    } finally {
      this.inFlight = false;
    }
  }

  async _restoreBackupLocked(backupId, opts) {
    const options = opts || {};
    const hist = this.readHistory();
    const target = hist.backups.find((b) => b.id === backupId);
    if (!target) throw Object.assign(new Error("Backup ID not found"), { statusCode: 404 });
    const fullPath = path.join(this.backupDir, target.fileName);
    if (!fs.existsSync(fullPath)) throw Object.assign(new Error("Backup file missing on disk"), { statusCode: 404 });

    this.ensurePaths();
    const liveRdb = path.join(this.dataDir, "dump.rdb");
    const tmpRdb = liveRdb + ".restoring";
    const restoreTs = Date.now();
    const preRestoreCopy = path.join(this.dataDir, "dump.rdb.pre-restore." + restoreTs);
    const preRestoreAofStage = path.join(this.dataDir, ".pre-restore-aof." + restoreTs);
    const aofDir = path.join(this.dataDir, "appendonlydir");
    const aofFile = path.join(this.dataDir, "appendonly.aof");

    // 1. Decrypt/copy & verify integrity into staging file BEFORE touching live Redis!
    let checkRes;
    if (target.encrypted) {
      checkRes = await this.decryptFileToPath(fullPath, tmpRdb, target.keyId);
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
    this.writeRestoreState({ phase: "staging_verified", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled });
    if (manageRedis) {
      await this.redisMgr.stopServer();
      if (typeof this.redisMgr.isLocalPingOk === "function" && await this.redisMgr.isLocalPingOk()) {
        try { fs.unlinkSync(tmpRdb); } catch {}
        this.clearRestoreState();
        throw Object.assign(new Error("REDIS_STOP_FAILED: local Redis is still running after stopServer(); refusing unsafe file swap"), { statusCode: 500, code: "REDIS_STOP_FAILED" });
      }
    }
    this.writeRestoreState({ phase: "redis_stopped", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled });

    let movedAofDir = false;
    let movedAofFile = false;
    try {
      if (fs.existsSync(liveRdb)) await fs.promises.copyFile(liveRdb, preRestoreCopy);

      // Preserve existing AOF files safely into staging directory (NEVER permanently delete before verified boot!)
      if (fs.existsSync(aofDir) || fs.existsSync(aofFile)) {
        fs.mkdirSync(preRestoreAofStage, { recursive: true, mode: 0o700 });
        if (fs.existsSync(aofDir)) {
          fs.renameSync(aofDir, path.join(preRestoreAofStage, "appendonlydir"));
          movedAofDir = true;
        }
        if (fs.existsSync(aofFile)) {
          fs.renameSync(aofFile, path.join(preRestoreAofStage, "appendonly.aof"));
          movedAofFile = true;
        }
      }

      await fs.promises.rename(tmpRdb, liveRdb);
      this.writeRestoreState({ phase: "files_swapped", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled });
      this.prunePreRestoreCopies();

      let aofVerified = false;
      if (manageRedis) {
        this.cfg.aofEnabled = false;
        await this.redisMgr.startServer();
        this.writeRestoreState({ phase: "redis_started", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled });
        const c = typeof this.redisMgr.getAdminClient === "function" ? this.redisMgr.getAdminClient(0) : this.redisMgr.getClient(0);
        const pong = await c.ping();
        if (pong !== "PONG") throw new Error("Restored Redis failed post-boot PING verification");

        if (wasAofEnabled) {
          this.writeRestoreState({ phase: "aof_rebuilding", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled });
          await c.call("CONFIG", "SET", "appendonly", "yes");
          const aofDeadline = Date.now() + 30000;
          while (Date.now() < aofDeadline) {
            await new Promise((r) => setTimeout(r, 250));
            const raw = await c.info("persistence").catch(() => "");
            const enabled = /aof_enabled:1/.test(raw);
            const rewriting = /aof_rewrite_in_progress:1/.test(raw);
            if (/aof_last_bgrewrite_status:err/i.test(raw)) {
              throw new Error("Redis AOF rebuild failed after restore (aof_last_bgrewrite_status:err)");
            }
            if (enabled && !rewriting) { aofVerified = true; break; }
          }
          if (!aofVerified) throw new Error("Redis AOF rebuild did not complete within 30s");
          this.cfg.aofEnabled = true;
          this.redisMgr.writeRedisConfigFile();
        }
      }

      this.writeRestoreState({ phase: "committed", backupId: target.id, wasAofEnabled });
      hist.lastRestore = {
        backupId: target.id, status: "restored", aofRebuilt: Boolean(manageRedis && wasAofEnabled && aofVerified),
        preRestoreSnapshot: fs.existsSync(preRestoreCopy) ? path.basename(preRestoreCopy) : null,
        at: new Date().toISOString()
      };
      this.saveHistory(hist);
      // Durable commit succeeded — post-commit cleanup must never roll back committed data
      try { this.clearRestoreState(); } catch (cleanErr) { try { writeAudit("[BACKUP_CLEANUP_WARNING] " + cleanErr.message); } catch {} }
      if (fs.existsSync(preRestoreAofStage)) {
        try { fs.rmSync(preRestoreAofStage, { recursive: true, force: true }); }
        catch (cleanErr) { try { writeAudit("[BACKUP_CLEANUP_WARNING] " + cleanErr.message); } catch {} }
      }
      try {
        writeAudit("[BACKUP_RESTORE_OK] id=" + target.id + " | aofRebuilt=" + Boolean(manageRedis && wasAofEnabled && aofVerified));
      } catch {}
      return hist.lastRestore;
    } catch (err) {
      const rollbackErrors = [];
      this.cfg.aofEnabled = wasAofEnabled;
      if (manageRedis) {
        try { await this.redisMgr.stopServer(); } catch (e) { rollbackErrors.push("stop:" + e.message); }
      }
      try { if (fs.existsSync(tmpRdb)) fs.unlinkSync(tmpRdb); } catch {}
      if (fs.existsSync(preRestoreCopy)) {
        try { fs.copyFileSync(preRestoreCopy, liveRdb); } catch (e) { rollbackErrors.push("rdb:" + e.message); }
      }
      if (movedAofDir && fs.existsSync(path.join(preRestoreAofStage, "appendonlydir"))) {
        try { fs.rmSync(aofDir, { recursive: true, force: true }); fs.renameSync(path.join(preRestoreAofStage, "appendonlydir"), aofDir); } catch (e) { rollbackErrors.push("aofDir:" + e.message); }
      }
      if (movedAofFile && fs.existsSync(path.join(preRestoreAofStage, "appendonly.aof"))) {
        try { if (fs.existsSync(aofFile)) fs.unlinkSync(aofFile); fs.renameSync(path.join(preRestoreAofStage, "appendonly.aof"), aofFile); } catch (e) { rollbackErrors.push("aofFile:" + e.message); }
      }
      if (!rollbackErrors.length && fs.existsSync(preRestoreAofStage)) {
        try { fs.rmSync(preRestoreAofStage, { recursive: true, force: true }); } catch {}
      }
      if (manageRedis) {
        try { this.redisMgr.writeRedisConfigFile(); } catch (e) { rollbackErrors.push("conf:" + e.message); }
        try {
          await this.redisMgr.startServer();
          const rc = typeof this.redisMgr.getAdminClient === "function" ? this.redisMgr.getAdminClient(0) : (typeof this.redisMgr.getClient === "function" ? this.redisMgr.getClient(0) : null);
          if (rc && typeof rc.ping === "function") {
            const rpong = await rc.ping();
            if (rpong !== "PONG") rollbackErrors.push("ping:unexpected_" + String(rpong));
          }
        } catch (e) { rollbackErrors.push("start:" + e.message); }
      }
      const rollbackOk = rollbackErrors.length === 0;
      if (rollbackOk) {
        try { this.writeRestoreState({ phase: "rolled_back", backupId: target.id, error: err.message }); } catch {}
        this.clearRestoreState();
      } else {
        try { this.writeRestoreState({ phase: "rollback_failed", backupId: target.id, preRestoreCopy, preRestoreAofStage, wasAofEnabled, error: err.message, rollbackErrors }); } catch {}
        err.rollbackFailed = true;
        err.rollbackErrors = rollbackErrors;
      }
      hist.lastRestore = {
        backupId: target.id,
        status: rollbackOk ? "failed_rolled_back" : "rollback_failed",
        error: err.message,
        rollbackErrors: rollbackOk ? undefined : rollbackErrors,
        at: new Date().toISOString()
      };
      try { this.saveHistory(hist); } catch {}
      writeAudit("[BACKUP_RESTORE_FAIL] id=" + target.id + " | rolledBack=" + rollbackOk + " | err=" + err.message);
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


