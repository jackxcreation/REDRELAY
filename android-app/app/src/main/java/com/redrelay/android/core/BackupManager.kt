package com.redrelay.android.core

import com.google.gson.Gson
import com.google.gson.GsonBuilder
import org.bouncycastle.crypto.generators.SCrypt
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

data class BackupEntry(
    val id: String,
    val fileName: String,
    val format: String = "RRB3",
    val encrypted: Boolean = true,
    val keyId: String? = null,
    val rawSizeBytes: Long = 0,
    val storedSizeBytes: Long = 0,
    val sha256: String = "",
    val trigger: String = "manual",
    val createdAt: String = "",
    val offsiteUploaded: Boolean = false,
    val offsiteKey: String? = null
)

data class BackupHistory(
    val backups: MutableList<BackupEntry> = mutableListOf(),
    val failures: MutableList<Map<String, String>> = mutableListOf(),
    var lastSuccessAt: String? = null,
    var lastFailureAt: String? = null,
    var lastRestore: Map<String, String>? = null
)

class BackupManager(
    private val configManager: ConfigManager,
    private val auditLogger: AuditLogger
) {
    companion object {
        private val MAGIC_V1 = "RRBK".toByteArray(Charsets.US_ASCII)
        private val MAGIC_V2 = "RRB2".toByteArray(Charsets.US_ASCII)
        private val MAGIC_V3 = "RRB3".toByteArray(Charsets.US_ASCII)
        private const val FORMAT_V3: Byte = 0x03
        private val RNG = SecureRandom()
    }

    private val gson: Gson = GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create()
    private val inFlightFlag = AtomicBoolean(false)
    val inFlight: Boolean
        get() = inFlightFlag.get()

    fun readHistory(): BackupHistory {
        return configManager.readJsonSafe(configManager.backupHistoryFile, BackupHistory::class.java)
            ?: BackupHistory()
    }

    private fun saveHistory(hist: BackupHistory) {
        if (hist.backups.size > 50) {
            hist.backups.subList(50, hist.backups.size).clear()
        }
        if (hist.failures.size > 30) {
            hist.failures.subList(30, hist.failures.size).clear()
        }
        configManager.writeJsonAtomic(configManager.backupHistoryFile, hist)
    }

    data class RestoreJournal(
        var phase: String = "",
        var backupId: String = "",
        var preRestoreCopyPath: String? = null,
        var targetLivePath: String? = null,
        var updatedAt: String = ""
    )

    fun recoverInterruptedRestore(): Boolean {
        val st = configManager.readJsonSafe(configManager.restoreStateFile, RestoreJournal::class.java)
            ?: return false
        if (st.phase.isBlank() || st.phase == "committed" || st.phase == "rolled_back") {
            configManager.restoreStateFile.delete()
            return false
        }
        auditLogger.write("[BACKUP_CRASH_RECOVERY] Interrupted restore phase=${st.phase} id=${st.backupId} — rolling back")
        val preFile = st.preRestoreCopyPath?.let { File(it) }
        val liveFile = st.targetLivePath?.let { File(it) }
        if (preFile != null && preFile.exists() && liveFile != null) {
            preFile.copyTo(liveFile, overwrite = true)
            preFile.delete()
        }
        configManager.restoreStateFile.delete()
        return true
    }

    private fun deriveScryptKey(secret: String, salt: ByteArray): ByteArray {
        // Matches Node.js crypto.scrypt default parameters: N=16384, r=8, p=1, dkLen=32
        return SCrypt.generate(secret.toByteArray(Charsets.UTF_8), salt, 16384, 8, 1, 32)
    }

    fun sha256File(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { inp ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val read = inp.read(buf)
                if (read <= 0) break
                md.update(buf, 0, read)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun validateSnapshotHeader(file: File): Boolean {
        if (!file.exists() || file.length() < 5) return false
        val head = ByteArray(9)
        FileInputStream(file).use { it.read(head) }
        val sig = String(head.copyOfRange(0, 5), Charsets.US_ASCII)
        return sig == "REDIS" || String(head.copyOfRange(0, 4), Charsets.US_ASCII) == "RRDB"
    }

    /**
     * Encrypts a snapshot file using streaming AES-256-GCM in RedRelay's RRB3 format:
     * MAGIC("RRB3") + VER(0x03) + KEY_ID_LEN(1) + KEY_ID + SALT(16) + IV(12) + META_LEN(2 BE) + META_JSON + CIPHERTEXT + AUTHTAG(16)
     */
    fun encryptRrb3(srcFile: File, destFile: File, cfg: RedRelayConfig): Triple<String, Long, String> {
        val salt = ByteArray(16).also { RNG.nextBytes(it) }
        val iv = ByteArray(12).also { RNG.nextBytes(it) }
        val keyId = cfg.backupKeyId.ifBlank { "bk_v1" }.take(64)
        val keyIdBytes = keyId.toByteArray(Charsets.UTF_8)
        val secret = cfg.backupKey.ifBlank { cfg.redisPassword }
        require(secret.isNotBlank()) { "Backup encryption key unavailable" }

        val rawSize = srcFile.length()
        val nowIso = Instant.now().toString()
        val metaJson = gson.toJson(
            mapOf(
                "format" to "rdb",
                "keyId" to keyId,
                "rawSizeBytes" to rawSize,
                "createdAt" to nowIso
            )
        ).toByteArray(Charsets.UTF_8)

        val headerOut = ByteArrayOutputStream()
        headerOut.write(MAGIC_V3)
        headerOut.write(FORMAT_V3.toInt())
        headerOut.write(keyIdBytes.size)
        headerOut.write(keyIdBytes)
        headerOut.write(salt)
        headerOut.write(iv)
        val lenBuf = ByteBuffer.allocate(2).order(ByteOrder.BIG_ENDIAN).putShort(metaJson.size.toShort()).array()
        headerOut.write(lenBuf)
        headerOut.write(metaJson)
        val headerBytes = headerOut.toByteArray()

        val keyBytes = deriveScryptKey(secret, salt)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
        cipher.updateAAD(headerBytes)

        val sha = MessageDigest.getInstance("SHA-256")
        FileOutputStream(destFile).use { out ->
            out.write(headerBytes)
            FileInputStream(srcFile).use { inp ->
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val read = inp.read(buf)
                    if (read <= 0) break
                    sha.update(buf, 0, read)
                    val enc = cipher.update(buf, 0, read)
                    if (enc != null && enc.isNotEmpty()) out.write(enc)
                }
            }
            val finalBytes = cipher.doFinal() // includes 16-byte GCM auth tag
            if (finalBytes.isNotEmpty()) out.write(finalBytes)
        }

        val shaHex = sha.digest().joinToString("") { "%02x".format(it) }
        return Triple(shaHex, destFile.length(), keyId)
    }

    private fun candidateSecrets(cfg: RedRelayConfig, preferredKeyId: String?): List<String> {
        val list = mutableListOf<String>()
        fun addUnique(s: String?) {
            val v = s?.trim().orEmpty()
            if (v.isNotEmpty() && v !in list) list.add(v)
        }
        if (!preferredKeyId.isNullOrBlank()) addUnique(cfg.backupKeyRing[preferredKeyId])
        addUnique(cfg.backupKey)
        cfg.backupKeyRing.values.forEach { addUnique(it) }
        addUnique(cfg.redisPassword)
        return list
    }

    fun decryptBackup(encFile: File, outFile: File?, cfg: RedRelayConfig): Triple<String, Long, Boolean> {
        require(encFile.exists() && encFile.length() >= 48) { "Encrypted backup file is truncated or missing" }
        val magic = ByteArray(4)
        RandomAccessFile(encFile, "r").use { it.readFully(magic) }

        val embeddedKeyId = if (magic.contentEquals(MAGIC_V3)) {
            RandomAccessFile(encFile, "r").use { raf ->
                raf.seek(5)
                val len = raf.readUnsignedByte()
                if (len in 1..64) {
                    val idB = ByteArray(len)
                    raf.readFully(idB)
                    String(idB, Charsets.UTF_8)
                } else null
            }
        } else null

        var lastErr: Exception? = null
        for (secret in candidateSecrets(cfg, embeddedKeyId)) {
            try {
                return decryptWithSecret(encFile, outFile, secret, magic)
            } catch (e: Exception) {
                lastErr = e
                outFile?.delete()
            }
        }
        throw lastErr ?: IllegalStateException("Failed to decrypt backup with configured key ring")
    }

    private fun decryptWithSecret(
        encFile: File,
        outFile: File?,
        secret: String,
        magic: ByteArray
    ): Triple<String, Long, Boolean> {
        if (magic.contentEquals(MAGIC_V1)) {
            val all = encFile.readBytes()
            require(all.size >= 80) { "Legacy v1 backup truncated" }
            val salt = all.copyOfRange(4, 20)
            val iv = all.copyOfRange(20, 32)
            val tag = all.copyOfRange(32, 48)
            val expectedSha = all.copyOfRange(48, 80)
            val cipherTextWithTag = all.copyOfRange(80, all.size) + tag
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(deriveScryptKey(secret, salt), "AES"), GCMParameterSpec(128, iv))
            val plain = cipher.doFinal(cipherTextWithTag)
            val actualSha = MessageDigest.getInstance("SHA-256").digest(plain)
            require(MessageDigest.isEqual(expectedSha, actualSha)) { "Decrypted backup SHA-256 mismatch" }
            outFile?.writeBytes(plain)
            val headerOk = plain.size >= 5 && (String(plain.copyOfRange(0, 5), Charsets.US_ASCII) == "REDIS" || String(plain.copyOfRange(0, 4), Charsets.US_ASCII) == "RRDB")
            return Triple(actualSha.joinToString("") { "%02x".format(it) }, plain.size.toLong(), headerOk)
        }

        val totalLen = encFile.length()
        val headerLen: Long
        val salt: ByteArray
        val iv: ByteArray
        val aad: ByteArray?

        RandomAccessFile(encFile, "r").use { raf ->
            when {
                magic.contentEquals(MAGIC_V3) -> {
                    val fixed = ByteArray(6)
                    raf.readFully(fixed)
                    require(fixed[4] == FORMAT_V3) { "Unsupported RRB3 version byte" }
                    val keyIdLen = fixed[5].toInt() and 0xFF
                    require(keyIdLen in 1..64) { "Corrupt RRB3 keyId length" }
                    val keyIdBuf = ByteArray(keyIdLen)
                    raf.readFully(keyIdBuf)
                    val saltIvLen = ByteArray(30)
                    raf.readFully(saltIvLen)
                    salt = saltIvLen.copyOfRange(0, 16)
                    iv = saltIvLen.copyOfRange(16, 28)
                    val metaLen = ByteBuffer.wrap(saltIvLen, 28, 2).order(ByteOrder.BIG_ENDIAN).short.toInt() and 0xFFFF
                    require(metaLen <= 4096 && 6L + keyIdLen + 30L + metaLen + 16L <= totalLen) { "Corrupt RRB3 metadata" }
                    val metaBuf = ByteArray(metaLen)
                    if (metaLen > 0) raf.readFully(metaBuf)
                    headerLen = 6L + keyIdLen + 30L + metaLen
                    aad = fixed + keyIdBuf + saltIvLen + metaBuf
                }
                magic.contentEquals(MAGIC_V2) -> {
                    val h = ByteArray(32)
                    raf.readFully(h)
                    salt = h.copyOfRange(4, 20)
                    iv = h.copyOfRange(20, 32)
                    headerLen = 32L
                    aad = null
                }
                else -> throw IllegalArgumentException("Invalid backup magic header")
            }
        }

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(deriveScryptKey(secret, salt), "AES"), GCMParameterSpec(128, iv))
        if (aad != null) cipher.updateAAD(aad)

        val sha = MessageDigest.getInstance("SHA-256")
        var rawSize = 0L
        val firstBytes = ByteArrayOutputStream(9)

        val outStream = if (outFile != null) FileOutputStream(outFile) else null
        try {
            FileInputStream(encFile).use { inp ->
                var toSkip = headerLen
                while (toSkip > 0) {
                    val skipped = inp.skip(toSkip)
                    if (skipped <= 0) break
                    toSkip -= skipped
                }
                val buf = ByteArray(16 * 1024)
                while (true) {
                    val read = inp.read(buf)
                    if (read <= 0) break
                    val dec = cipher.update(buf, 0, read)
                    if (dec != null && dec.isNotEmpty()) {
                        rawSize += dec.size
                        sha.update(dec)
                        if (firstBytes.size() < 9) {
                            firstBytes.write(dec, 0, minOf(dec.size, 9 - firstBytes.size()))
                        }
                        outStream?.write(dec)
                    }
                }
            }
            val finalPlain = cipher.doFinal()
            if (finalPlain.isNotEmpty()) {
                rawSize += finalPlain.size
                sha.update(finalPlain)
                if (firstBytes.size() < 9) {
                    firstBytes.write(finalPlain, 0, minOf(finalPlain.size, 9 - firstBytes.size()))
                }
                outStream?.write(finalPlain)
            }
        } finally {
            outStream?.close()
        }

        val head = firstBytes.toByteArray()
        val headerOk = head.size >= 5 && (String(head.copyOfRange(0, 5), Charsets.US_ASCII) == "REDIS" || String(head.copyOfRange(0, 4), Charsets.US_ASCII) == "RRDB")
        val shaHex = sha.digest().joinToString("") { "%02x".format(it) }
        return Triple(shaHex, rawSize, headerOk)
    }

    suspend fun createBackup(
        trigger: String = "manual",
        encryptOverride: Boolean? = null,
        snapshotGenerator: suspend (File) -> Unit
    ): BackupEntry {
        check(inFlightFlag.compareAndSet(false, true)) { "Another backup or restore is already in progress" }
        val id = "bkp_${System.currentTimeMillis()}_${ConfigManager.randomHex(3)}"
        var tmpSnap: File? = null
        var hist: BackupHistory? = null

        try {
            val cfg = configManager.load()
            val loadedHist = readHistory()
            hist = loadedHist
            val nowIso = Instant.now().toString()
            val encrypt = encryptOverride ?: cfg.backupEncrypt
            val snapFile = File(configManager.backupDir, "$id.raw.tmp")
            tmpSnap = snapFile

            configManager.ensureDirs()
            snapshotGenerator(snapFile)
            require(snapFile.exists() && snapFile.length() > 0) { "Snapshot file was not created" }

            val rawSize = snapFile.length()
            val fileName = if (encrypt) "$id.rrb3" else "$id.rdb"
            val destFile = File(configManager.backupDir, fileName)

            val (sha256, storedSize, keyId) = if (encrypt) {
                encryptRrb3(snapFile, destFile, cfg)
            } else {
                snapFile.copyTo(destFile, overwrite = true)
                Triple(sha256File(destFile), destFile.length(), null)
            }
            snapFile.delete()

            var offsiteUploaded = false
            var offsiteKey: String? = null
            if (cfg.offsiteBackup.enabled && cfg.offsiteBackup.endpoint.isNotBlank() && cfg.offsiteBackup.bucket.isNotBlank()) {
                try {
                    offsiteKey = OffsiteS3Backup.upload(cfg.offsiteBackup, destFile, fileName)
                    offsiteUploaded = true
                    auditLogger.write("[OFFSITE_BKP] Uploaded $fileName -> s3://${cfg.offsiteBackup.bucket}/$offsiteKey")
                } catch (e: Exception) {
                    auditLogger.write("[OFFSITE_BKP_WARN] Upload failed for $fileName: ${e.message}")
                }
            }

            val entry = BackupEntry(
                id = id,
                fileName = fileName,
                format = if (encrypt) "RRB3" else "RAW",
                encrypted = encrypt,
                keyId = keyId,
                rawSizeBytes = rawSize,
                storedSizeBytes = storedSize,
                sha256 = sha256,
                trigger = trigger,
                createdAt = nowIso,
                offsiteUploaded = offsiteUploaded,
                offsiteKey = offsiteKey
            )
            loadedHist.backups.add(0, entry)
            loadedHist.lastSuccessAt = nowIso

            // Prune beyond retention
            val keep = cfg.backupRetentionCount.coerceIn(1, 50)
            while (loadedHist.backups.size > keep) {
                val removed = loadedHist.backups.removeAt(loadedHist.backups.lastIndex)
                File(configManager.backupDir, removed.fileName).delete()
            }
            saveHistory(loadedHist)
            auditLogger.write("[BACKUP_OK] $id ($fileName, ${storedSize}B, sha=${sha256.take(12)})")
            return entry
        } catch (e: Exception) {
            tmpSnap?.delete()
            hist?.let { h ->
                h.lastFailureAt = Instant.now().toString()
                h.failures.add(0, mapOf("id" to id, "at" to h.lastFailureAt!!, "error" to (e.message ?: "unknown")))
                runCatching { saveHistory(h) }
            }
            auditLogger.write("[BACKUP_FAIL] $id: ${e.message}")
            throw e
        } finally {
            inFlightFlag.set(false)
        }
    }

    fun verifyBackup(backupId: String): Map<String, Any?> {
        val cfg = configManager.load()
        val hist = readHistory()
        val entry = hist.backups.firstOrNull { it.id == backupId }
            ?: throw GuardException("Backup not found: $backupId", 404)
        val file = File(configManager.backupDir, entry.fileName)
        if (!file.exists()) throw GuardException("Backup file missing on disk: ${entry.fileName}", 404)

        val (sha, rawSize, headerOk) = if (entry.encrypted) {
            decryptBackup(file, null, cfg)
        } else {
            Triple(sha256File(file), file.length(), validateSnapshotHeader(file))
        }
        val shaMatch = entry.sha256.isBlank() || sha.equals(entry.sha256, ignoreCase = true)
        return mapOf(
            "ok" to (shaMatch && headerOk),
            "backupId" to entry.id,
            "fileName" to entry.fileName,
            "encrypted" to entry.encrypted,
            "shaMatch" to shaMatch,
            "headerOk" to headerOk,
            "rawSizeBytes" to rawSize
        )
    }

    suspend fun restoreBackup(
        backupId: String,
        restoreExecutor: suspend (File) -> Unit
    ): Map<String, Any?> {
        check(inFlightFlag.compareAndSet(false, true)) { "Another backup or restore is already in progress" }
        var stagedFile: File? = null
        var preCopy: File? = null
        var liveTarget: File? = null
        var journalWritten = false
        try {
            val cfg = configManager.load()
            val hist = readHistory()
            val entry = hist.backups.firstOrNull { it.id == backupId }
                ?: throw GuardException("Backup not found: $backupId", 404)
            val encFile = File(configManager.backupDir, entry.fileName)
            if (!encFile.exists()) throw GuardException("Backup file missing: ${entry.fileName}", 404)

            val staged = File(configManager.backupDir, "$backupId.restore.tmp")
            val pre = File(configManager.backupDir, "$backupId.pre-restore.bak")
            val target = if (File(configManager.dataDir, "dump.rdb").exists()) {
                File(configManager.dataDir, "dump.rdb")
            } else {
                configManager.kotlinStoreFile
            }
            stagedFile = staged
            preCopy = pre
            liveTarget = target

            if (target.exists()) target.copyTo(pre, overwrite = true)
            configManager.writeJsonAtomic(
                configManager.restoreStateFile,
                RestoreJournal(
                    phase = "restoring",
                    backupId = backupId,
                    preRestoreCopyPath = if (pre.exists()) pre.absolutePath else null,
                    targetLivePath = target.absolutePath,
                    updatedAt = Instant.now().toString()
                )
            )
            journalWritten = true
            val (sha, rawSize, headerOk) = if (entry.encrypted) {
                decryptBackup(encFile, staged, cfg)
            } else {
                encFile.copyTo(staged, overwrite = true)
                Triple(sha256File(staged), staged.length(), validateSnapshotHeader(staged))
            }
            require(headerOk) { "Decrypted snapshot has invalid header" }
            if (entry.sha256.isNotBlank()) {
                require(sha.equals(entry.sha256, ignoreCase = true)) { "Backup SHA-256 verification failed" }
            }
            restoreExecutor(staged)
            configManager.restoreStateFile.delete()
            pre.delete()
            hist.lastRestore = mapOf("backupId" to backupId, "at" to Instant.now().toString())
            saveHistory(hist)
            auditLogger.write("[BACKUP_RESTORE_OK] Restored $backupId (${rawSize}B)")
            return mapOf("restored" to true, "backupId" to backupId, "rawSizeBytes" to rawSize)
        } catch (e: Exception) {
            val pre = preCopy
            val target = liveTarget
            if (pre != null && pre.exists() && target != null) {
                runCatching { pre.copyTo(target, overwrite = true) }
                pre.delete()
            }
            if (journalWritten) runCatching { configManager.restoreStateFile.delete() }
            throw e
        } finally {
            stagedFile?.delete()
            inFlightFlag.set(false)
        }
    }

    fun getStatus(): Map<String, Any?> {
        val hist = readHistory()
        val cfg = configManager.load()
        return mapOf(
            "enabled" to true,
            "encrypt" to cfg.backupEncrypt,
            "keyId" to cfg.backupKeyId,
            "intervalMin" to cfg.backupIntervalMin,
            "retentionCount" to cfg.backupRetentionCount,
            "lastSuccessAt" to hist.lastSuccessAt,
            "lastFailureAt" to hist.lastFailureAt,
            "lastRestore" to hist.lastRestore,
            "backups" to hist.backups
        )
    }
}
