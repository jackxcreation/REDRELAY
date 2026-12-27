package com.redrelay.android.core

import com.google.gson.Gson
import com.google.gson.GsonBuilder
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.net.URI
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.InvalidKeyException
import java.security.KeyStore
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class TelemetryPrivacyConfig(
    var deviceInfo: Boolean = true,
    var battery: Boolean = true,
    var network: Boolean = true,
    var networkDetails: Boolean = false,
    var gps: Boolean = false
)

data class OffsiteBackupConfig(
    var enabled: Boolean = false,
    var endpoint: String = "",
    var bucket: String = "",
    var region: String = "auto",
    var prefix: String = "redrelay-backups/",
    var accessKeyId: String = "",
    var secretAccessKey: String = ""
)

data class RedRelayConfig(
    var hubUrl: String = ConfigManager.DEFAULT_HUB_URL,
    var deviceId: String = "",
    var deviceName: String = "",
    var linked: Boolean = false,
    var nodeId: String? = null,
    var nodeSecret: String? = null,
    var ownerUsername: String? = null,
    var wsUrl: String? = null,
    var redisPort: Int = 6379,
    var redisPassword: String = "",
    var redisMaxMemory: String = "384mb",
    var redisEvictionPolicy: String = "noeviction",
    var aofEnabled: Boolean = true,
    var maxPipelineSize: Int = 100,
    var maxResponseBytes: Int = 4 * 1024 * 1024,
    var powerOverride: String = "auto",
    var thermalEcoOn: Int = 39,
    var thermalEcoOff: Int = 36,
    var thermalThrottleOn: Int = 43,
    var thermalThrottleOff: Int = 39,
    var thermalHardCutoffC: Int = 46,
    var telemetryIntervalMs: Long = 60_000L,
    var gpsIntervalMs: Long = 60_000L,
    var backupIntervalMin: Int = 60,
    var backupRetentionCount: Int = 10,
    var backupEncrypt: Boolean = true,
    var backupKeyId: String = "bk_v1",
    var backupKey: String = "",
    var backupKeyRing: MutableMap<String, String> = mutableMapOf(),
    var fencingEpoch: Int = 1,
    var writeFenced: Boolean = false,
    var agentAclPassword: String = "",
    var runtimeAclPassword: String = "",
    var redisBackend: String = "auto",
    var redisUseUnixSocket: Boolean = true,
    var isCluster: Boolean = false,
    var configuredDbCount: Int = 32,
    var telemetry: TelemetryPrivacyConfig = TelemetryPrivacyConfig(),
    var offsiteBackup: OffsiteBackupConfig = OffsiteBackupConfig(),
    var auditLogWrites: Boolean = true,
    var auditLogReads: Boolean = false,
    var autoStartOnBoot: Boolean = true,
    var edgeDesiredRunning: Boolean = false,
    var operatingMode: String = ConfigManager.MODE_EDGE_AND_CONTROLLER,
    var themeMode: String = "dark",
    var lastBootNotice: String = "",
    var createdAt: String = "",
    var updatedAt: String = ""
)

enum class VaultFailureReason {
    KEYSTORE_UNAVAILABLE,
    KEY_INVALIDATED_OR_MISSING,
    CIPHER_FAILURE,
    CORRUPT_CIPHERTEXT,
    CORRUPT_CONFIG
}

class SecretVaultException(
    val reason: VaultFailureReason,
    message: String,
    cause: Throwable? = null
) : IllegalStateException(message, cause)

internal interface SecretCipherEngine {
    fun seal(plain: String): String
    fun unseal(sealedValue: String): String
}

internal class AndroidKeystoreCipherEngine : SecretCipherEngine {
    private val keystoreProvider = "AndroidKeyStore"
    private val keyAlias = "RedRelayMasterConfigKey_v1"

    private fun getKey(createIfMissing: Boolean): SecretKey {
        val ks = try {
            KeyStore.getInstance(keystoreProvider).apply { load(null) }
        } catch (t: Throwable) {
            throw SecretVaultException(
                VaultFailureReason.KEYSTORE_UNAVAILABLE,
                "Android Keystore is unavailable on this device.",
                t
            )
        }
        val existing = try {
            ks.getKey(keyAlias, null) as? SecretKey
        } catch (t: KeyPermanentlyInvalidatedException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key was permanently invalidated.",
                t
            )
        } catch (t: UnrecoverableKeyException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key cannot be recovered.",
                t
            )
        } catch (t: Throwable) {
            throw SecretVaultException(
                VaultFailureReason.KEYSTORE_UNAVAILABLE,
                "Failed to access Android Keystore master key.",
                t
            )
        }
        if (existing != null) return existing
        if (!createIfMissing) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key is missing; previously sealed secrets cannot be decrypted."
            )
        }
        return try {
            val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, keystoreProvider)
            kg.init(
                KeyGenParameterSpec.Builder(
                    keyAlias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build()
            )
            kg.generateKey()
        } catch (t: Throwable) {
            throw SecretVaultException(
                VaultFailureReason.KEYSTORE_UNAVAILABLE,
                "Failed to generate Android Keystore master key.",
                t
            )
        }
    }

    override fun seal(plain: String): String {
        val key = getKey(createIfMissing = true)
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val enc = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(1 + iv.size + enc.size)
            combined[0] = iv.size.toByte()
            System.arraycopy(iv, 0, combined, 1, iv.size)
            System.arraycopy(enc, 0, combined, 1 + iv.size, enc.size)
            KeystoreSecretVault.SEALED_PREFIX + Base64.getEncoder().encodeToString(combined)
        } catch (e: SecretVaultException) {
            throw e
        } catch (t: KeyPermanentlyInvalidatedException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key was invalidated during encryption.",
                t
            )
        } catch (t: InvalidKeyException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key is no longer valid for encryption.",
                t
            )
        } catch (t: Throwable) {
            throw SecretVaultException(
                VaultFailureReason.CIPHER_FAILURE,
                "Failed to seal secret with Android Keystore.",
                t
            )
        }
    }

    override fun unseal(sealedValue: String): String {
        val payload = sealedValue.removePrefix(KeystoreSecretVault.SEALED_PREFIX).trim()
        val raw = try {
            Base64.getDecoder().decode(payload)
        } catch (t: IllegalArgumentException) {
            throw SecretVaultException(
                VaultFailureReason.CORRUPT_CIPHERTEXT,
                "Sealed payload contains invalid encoding.",
                t
            )
        }
        if (raw.isEmpty()) {
            throw SecretVaultException(VaultFailureReason.CORRUPT_CIPHERTEXT, "Sealed payload is empty.")
        }
        val ivLen = raw[0].toInt() and 0xFF
        if (ivLen !in 12..32 || raw.size < 1 + ivLen + 16) {
            throw SecretVaultException(
                VaultFailureReason.CORRUPT_CIPHERTEXT,
                "Sealed payload header or authentication tag is malformed."
            )
        }
        val key = getKey(createIfMissing = false)
        val iv = raw.copyOfRange(1, 1 + ivLen)
        val enc = raw.copyOfRange(1 + ivLen, raw.size)
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            String(cipher.doFinal(enc), Charsets.UTF_8)
        } catch (t: AEADBadTagException) {
            throw SecretVaultException(
                VaultFailureReason.CORRUPT_CIPHERTEXT,
                "Sealed secret failed GCM tag verification or does not match active Keystore key.",
                t
            )
        } catch (t: KeyPermanentlyInvalidatedException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key was invalidated.",
                t
            )
        } catch (t: InvalidKeyException) {
            throw SecretVaultException(
                VaultFailureReason.KEY_INVALIDATED_OR_MISSING,
                "Android Keystore master key is invalid for decryption.",
                t
            )
        } catch (e: SecretVaultException) {
            throw e
        } catch (t: Throwable) {
            throw SecretVaultException(
                VaultFailureReason.CIPHER_FAILURE,
                "Failed to unseal protected secret.",
                t
            )
        }
    }
}

/**
 * Fail-closed AndroidKeyStore envelope for sealing sensitive config secrets and cookies at rest.
 * Never falls back to plaintext writes on key loss or cipher failure.
 */
object KeystoreSecretVault {
    internal const val SEALED_PREFIX = "KS1:"

    @Volatile
    internal var cipherEngine: SecretCipherEngine = AndroidKeystoreCipherEngine()

    internal fun setCipherEngineForTests(engine: SecretCipherEngine) {
        cipherEngine = engine
    }

    internal fun resetCipherEngineForTests() {
        cipherEngine = AndroidKeystoreCipherEngine()
    }

    fun isSealed(stored: String?): Boolean = !stored.isNullOrEmpty() && stored.startsWith(SEALED_PREFIX)

    private fun validateSealedEnvelope(sealedValue: String) {
        val payload = sealedValue.removePrefix(SEALED_PREFIX).trim()
        val raw = try {
            Base64.getDecoder().decode(payload)
        } catch (t: IllegalArgumentException) {
            throw SecretVaultException(
                VaultFailureReason.CORRUPT_CIPHERTEXT,
                "Sealed payload contains invalid base64.",
                t
            )
        }
        val ivLen = if (raw.isNotEmpty()) raw[0].toInt() and 0xFF else 0
        if (ivLen !in 12..32 || raw.size < 1 + ivLen + 16) {
            throw SecretVaultException(
                VaultFailureReason.CORRUPT_CIPHERTEXT,
                "Sealed envelope is truncated or malformed."
            )
        }
    }

    @Throws(SecretVaultException::class)
    fun seal(plain: String?): String? {
        if (plain.isNullOrEmpty()) return plain
        if (plain.startsWith(SEALED_PREFIX)) {
            validateSealedEnvelope(plain)
            return plain
        }
        return cipherEngine.seal(plain)
    }

    @Throws(SecretVaultException::class)
    fun unseal(stored: String?): String? {
        if (stored.isNullOrEmpty() || !stored.startsWith(SEALED_PREFIX)) return stored
        return cipherEngine.unseal(stored)
    }
}

class ConfigManager internal constructor(
    private val context: Context?,
    val appDir: File,
    private val ramMbProvider: () -> Int,
    private val defaultNameProvider: () -> String
) {
    constructor(context: Context) : this(
        context = context,
        appDir = File(context.filesDir, "redrelay"),
        ramMbProvider = { readTotalRamMb(context) },
        defaultNameProvider = { readDefaultDeviceName() }
    )

    companion object {
        internal fun forTests(appDir: File): ConfigManager = ConfigManager(
            context = null,
            appDir = appDir,
            ramMbProvider = { 4096 },
            defaultNameProvider = { "Test Android" }
        )

        private fun readTotalRamMb(context: Context): Int {
            return try {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                val mi = ActivityManager.MemoryInfo()
                am?.getMemoryInfo(mi)
                (mi.totalMem / (1024L * 1024L)).toInt().coerceAtLeast(512)
            } catch (_: Exception) {
                4096
            }
        }

        private fun readDefaultDeviceName(): String {
            val brand = Build.MANUFACTURER?.trim().orEmpty().replaceFirstChar { it.uppercase() }
            val model = Build.MODEL?.trim().orEmpty().ifBlank { "Android" }
            val combined = if (model.lowercase().contains(brand.lowercase())) model else "$brand $model"
            return combined.trim().take(48)
        }
        const val DEFAULT_HUB_URL = "https://redrelay.onrender.com"
        const val AGENT_VERSION = "4.0.0-android"
        const val MODE_EDGE_AND_CONTROLLER = "edge_and_controller"
        const val MODE_CONTROLLER_ONLY = "controller_only"

        val VALID_EVICTION_POLICIES = setOf(
            "noeviction", "allkeys-lru", "volatile-lru",
            "allkeys-lfu", "volatile-lfu", "volatile-ttl", "allkeys-random"
        )
        val VALID_POWER_MODES = setOf("auto", "performance", "charging_eco", "thermal_throttle")

        private val RNG = SecureRandom()
        fun randomHex(bytes: Int): String {
            val buf = ByteArray(bytes)
            RNG.nextBytes(buf)
            return buf.joinToString("") { "%02x".format(it) }
        }

        fun validateHubUrl(rawUrl: String): String {
            val trimmed = rawUrl.trim()
            val uri = try {
                URI(trimmed)
            } catch (_: Exception) {
                throw IllegalArgumentException("Invalid hubUrl format. Must be a valid HTTPS URL.")
            }
            val scheme = uri.scheme?.lowercase() ?: ""
            val host = uri.host?.lowercase() ?: ""
            if (host.isBlank()) throw IllegalArgumentException("Invalid hubUrl host.")
            // Reject credential/query/fragment smuggling: a hub URL is an
            // origin (+ optional base path), never a carrier for secrets.
            if (!uri.rawUserInfo.isNullOrBlank()) throw IllegalArgumentException("hubUrl must not contain user info.")
            if (!uri.rawQuery.isNullOrBlank() || !uri.rawFragment.isNullOrBlank()) {
                throw IllegalArgumentException("hubUrl must not contain a query string or fragment.")
            }
            if (uri.port != -1 && uri.port !in 1..65535) throw IllegalArgumentException("Invalid hubUrl port.")
            val isLocal = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "10.0.2.2"
            if (scheme != "https" && !(scheme == "http" && isLocal)) {
                throw IllegalArgumentException("Production hubUrl must use https:// (only localhost allows http://).")
            }
            val hostPart = if (host.contains(':')) "[$host]" else host
            val portPart = if (uri.port != -1) ":${uri.port}" else ""
            val pathPart = (uri.rawPath ?: "").trimEnd('/')
            return "$scheme://$hostPart$portPart$pathPart"
        }
    }

    private val gson: Gson = GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create()
    private val lock = Any()

    // Short-TTL snapshot for non-critical hot paths (API base URL, status
    // touches, telemetry poll). load() stays authoritative and fail-closed:
    // it always re-reads disk and re-unseals, so Keystore invalidation is
    // still detected immediately there. loadCached() returns a deep copy,
    // so callers can never mutate the snapshot.
    @Volatile private var cachedSnapshot: RedRelayConfig? = null
    @Volatile private var cachedSnapshotAtMs: Long = 0L

    private fun deepCopy(cfg: RedRelayConfig): RedRelayConfig =
        gson.fromJson(gson.toJson(cfg), RedRelayConfig::class.java)

    private fun refreshSnapshot(cfg: RedRelayConfig) {
        cachedSnapshot = deepCopy(cfg)
        cachedSnapshotAtMs = System.currentTimeMillis()
    }

    /** Cached config for hot paths; at most [maxAgeMs] stale. Throws like [load] on vault failure. */
    @Throws(SecretVaultException::class)
    fun loadCached(maxAgeMs: Long = 1_000L): RedRelayConfig {
        val hit = cachedSnapshot
        if (hit != null && System.currentTimeMillis() - cachedSnapshotAtMs < maxAgeMs) {
            return deepCopy(hit)
        }
        return load()
    }

    val dataDir: File = File(appDir, "redis-data")
    val backupDir: File = File(appDir, "backups")
    val logDir: File = File(appDir, "logs")
    val configFile: File = File(appDir, "config.json")
    val configLegacyBackupFile: File = File(appDir, "config.json.legacy.bak")
    val configCorruptBackupFile: File = File(appDir, "config.json.corrupt")
    val usageFile: File = File(appDir, "data-usage.json")
    val backupHistoryFile: File = File(appDir, "backup-history.json")
    val restoreStateFile: File = File(appDir, "restore-state.json")
    val redisConfFile: File = File(appDir, "redis.conf")
    val redisSockFile: File = File(appDir, "redis.sock")
    val redisPidFile: File = File(appDir, "redis.pid")
    val auditLogFile: File = File(logDir, "audit.log")
    val redisLogFile: File = File(logDir, "redis.log")
    val kotlinStoreFile: File = File(dataDir, "kotlin-engine.json")

    @Volatile
    var lastVaultError: String? = null
        private set

    @Volatile
    var migratedFromLegacyPlaintext: Boolean = false
        private set

    fun ensureDirs() {
        appDir.mkdirs()
        dataDir.mkdirs()
        backupDir.mkdirs()
        logDir.mkdirs()
    }

    fun getTotalRamMb(): Int = ramMbProvider()

    fun defaultDeviceName(): String = defaultNameProvider()

    private fun unsealSecrets(cfg: RedRelayConfig): RedRelayConfig {
        cfg.nodeSecret = KeystoreSecretVault.unseal(cfg.nodeSecret)
        cfg.redisPassword = KeystoreSecretVault.unseal(cfg.redisPassword).orEmpty()
        cfg.agentAclPassword = KeystoreSecretVault.unseal(cfg.agentAclPassword).orEmpty()
        cfg.runtimeAclPassword = KeystoreSecretVault.unseal(cfg.runtimeAclPassword).orEmpty()
        cfg.backupKey = KeystoreSecretVault.unseal(cfg.backupKey).orEmpty()
        cfg.offsiteBackup.secretAccessKey = KeystoreSecretVault.unseal(cfg.offsiteBackup.secretAccessKey).orEmpty()
        val unsealedRing = mutableMapOf<String, String>()
        for ((k, v) in cfg.backupKeyRing) {
            unsealedRing[k] = KeystoreSecretVault.unseal(v).orEmpty()
        }
        cfg.backupKeyRing = unsealedRing
        return cfg
    }

    private fun hasLegacyPlaintextSecrets(cfg: RedRelayConfig): Boolean {
        fun isUnsealedNonBlank(v: String?): Boolean = !v.isNullOrBlank() && !KeystoreSecretVault.isSealed(v)
        if (isUnsealedNonBlank(cfg.nodeSecret)) return true
        if (isUnsealedNonBlank(cfg.redisPassword)) return true
        if (isUnsealedNonBlank(cfg.agentAclPassword)) return true
        if (isUnsealedNonBlank(cfg.runtimeAclPassword)) return true
        if (isUnsealedNonBlank(cfg.backupKey)) return true
        if (isUnsealedNonBlank(cfg.offsiteBackup.secretAccessKey)) return true
        return cfg.backupKeyRing.values.any { isUnsealedNonBlank(it) }
    }

    private fun sealCopyForDisk(cfg: RedRelayConfig): RedRelayConfig {
        val copy = gson.fromJson(gson.toJson(cfg), RedRelayConfig::class.java)
        copy.nodeSecret = KeystoreSecretVault.seal(copy.nodeSecret)
        copy.redisPassword = KeystoreSecretVault.seal(copy.redisPassword).orEmpty()
        copy.agentAclPassword = KeystoreSecretVault.seal(copy.agentAclPassword).orEmpty()
        copy.runtimeAclPassword = KeystoreSecretVault.seal(copy.runtimeAclPassword).orEmpty()
        copy.backupKey = KeystoreSecretVault.seal(copy.backupKey).orEmpty()
        copy.offsiteBackup.secretAccessKey = KeystoreSecretVault.seal(copy.offsiteBackup.secretAccessKey).orEmpty()
        val sealedRing = mutableMapOf<String, String>()
        for ((k, v) in copy.backupKeyRing) {
            sealedRing[k] = KeystoreSecretVault.seal(v).orEmpty()
        }
        copy.backupKeyRing = sealedRing
        return copy
    }

    private fun verifySealedCopyMatchesPlaintext(expectedPlain: RedRelayConfig, sealedCopy: RedRelayConfig) {
        fun assertMatch(plainVal: String?, sealedVal: String?) {
            if (!plainVal.isNullOrEmpty() && !KeystoreSecretVault.isSealed(sealedVal)) {
                throw SecretVaultException(
                    VaultFailureReason.CIPHER_FAILURE,
                    "Sealed configuration verification failed: sensitive field was not encrypted."
                )
            }
            val roundTrip = KeystoreSecretVault.unseal(sealedVal)
            if (roundTrip.orEmpty() != plainVal.orEmpty()) {
                throw SecretVaultException(
                    VaultFailureReason.CIPHER_FAILURE,
                    "Sealed configuration verification failed: decrypted value mismatch."
                )
            }
        }
        assertMatch(expectedPlain.nodeSecret, sealedCopy.nodeSecret)
        assertMatch(expectedPlain.redisPassword, sealedCopy.redisPassword)
        assertMatch(expectedPlain.agentAclPassword, sealedCopy.agentAclPassword)
        assertMatch(expectedPlain.runtimeAclPassword, sealedCopy.runtimeAclPassword)
        assertMatch(expectedPlain.backupKey, sealedCopy.backupKey)
        assertMatch(expectedPlain.offsiteBackup.secretAccessKey, sealedCopy.offsiteBackup.secretAccessKey)
        for ((k, plainVal) in expectedPlain.backupKeyRing) {
            assertMatch(plainVal, sealedCopy.backupKeyRing[k])
        }
    }

    private fun readAndVerifyDiskRoundTrip(expectedPlain: RedRelayConfig) {
        val raw = configFile.readText(Charsets.UTF_8)
        val diskCfg = gson.fromJson(raw, RedRelayConfig::class.java)
            ?: throw SecretVaultException(
                VaultFailureReason.CORRUPT_CONFIG,
                "Migrated configuration file could not be re-read cleanly."
            )
        verifySealedCopyMatchesPlaintext(expectedPlain, diskCfg)
    }

    @Throws(SecretVaultException::class)
    fun load(): RedRelayConfig = synchronized(lock) {
        ensureDirs()
        // Recover interrupted legacy migration if primary config vanished while backup remained
        if (!configFile.exists() && configLegacyBackupFile.exists()) {
            return@synchronized loadAndMigrateFile(configLegacyBackupFile, isRecoveryFromBackup = true)
        }
        if (configFile.exists()) {
            val loaded = loadAndMigrateFile(configFile, isRecoveryFromBackup = false)
            refreshSnapshot(loaded)
            return@synchronized loaded
        }
        val fresh = buildFreshConfig()
        saveInternal(fresh)
        lastVaultError = null
        refreshSnapshot(fresh)
        fresh
    }

    private fun loadAndMigrateFile(sourceFile: File, isRecoveryFromBackup: Boolean): RedRelayConfig {
        val rawText = try {
            sourceFile.readText(Charsets.UTF_8)
        } catch (t: Exception) {
            lastVaultError = "Unable to read RedRelay configuration file."
            throw SecretVaultException(VaultFailureReason.CORRUPT_CONFIG, lastVaultError!!, t)
        }
        val loaded = try {
            gson.fromJson(rawText, RedRelayConfig::class.java)
        } catch (t: Exception) {
            preserveCorruptSnapshot(rawText)
            lastVaultError = "Stored configuration JSON is corrupted and was preserved without overwriting."
            throw SecretVaultException(VaultFailureReason.CORRUPT_CONFIG, lastVaultError!!, t)
        }
        if (loaded == null || loaded.deviceId.isBlank()) {
            preserveCorruptSnapshot(rawText)
            lastVaultError = "Stored configuration is missing device identity and was preserved without overwriting."
            throw SecretVaultException(VaultFailureReason.CORRUPT_CONFIG, lastVaultError!!)
        }

        val hadLegacyPlaintext = hasLegacyPlaintextSecrets(loaded)
        val unsealed = try {
            unsealSecrets(loaded)
        } catch (e: SecretVaultException) {
            lastVaultError = e.message
            throw e
        }

        val defaultsChanged = applyDefaults(unsealed)
        if (hadLegacyPlaintext || defaultsChanged || isRecoveryFromBackup) {
            try {
                if (hadLegacyPlaintext && !isRecoveryFromBackup) {
                    writeTextAtomicRestricted(configLegacyBackupFile, rawText)
                }
                val sealedCopy = saveInternalReturningSealed(unsealed)
                verifySealedCopyMatchesPlaintext(unsealed, sealedCopy)
                readAndVerifyDiskRoundTrip(unsealed)
                if (configLegacyBackupFile.exists()) {
                    configLegacyBackupFile.delete()
                }
                if (hadLegacyPlaintext) {
                    migratedFromLegacyPlaintext = true
                }
            } catch (e: SecretVaultException) {
                lastVaultError = e.message
                throw e
            }
        }
        lastVaultError = null
        return unsealed
    }

    private fun preserveCorruptSnapshot(rawText: String) {
        try {
            if (!configCorruptBackupFile.exists()) {
                writeTextAtomicRestricted(configCorruptBackupFile, rawText)
            }
        } catch (_: Exception) {
        }
    }

    private fun buildFreshConfig(): RedRelayConfig {
        val profile = context?.let { DeviceTierProfiler.profile(it) }
            ?: DeviceTierProfiler.computeProfile(
                totalRamMb = getTotalRamMb().toLong(),
                freeStorageMb = 4096L,
                cpuCores = Runtime.getRuntime().availableProcessors(),
                isLowRamDevice = false
            )
        val smartMaxMem = profile.redisMaxMemorySpec
        val keyId = "bk_v1"
        val bKey = randomHex(32)
        val nowIso = java.time.Instant.now().toString()
        return RedRelayConfig(
            hubUrl = DEFAULT_HUB_URL,
            deviceId = "dev_${randomHex(16)}",
            deviceName = defaultDeviceName(),
            redisMaxMemory = smartMaxMem,
            configuredDbCount = profile.maxDatabases,
            telemetryIntervalMs = profile.telemetryIntervalMs,
            redisPassword = randomHex(24),
            backupKeyId = keyId,
            backupKey = bKey,
            backupKeyRing = mutableMapOf(keyId to bKey),
            agentAclPassword = randomHex(24),
            runtimeAclPassword = randomHex(24),
            createdAt = nowIso,
            updatedAt = nowIso
        )
    }

    /**
     * Explicit user-triggered recovery ONLY when existing config is permanently corrupted
     * or Keystore key was permanently invalidated. Never called automatically on load failures.
     */
    @Throws(SecretVaultException::class)
    fun quarantineCorruptConfigAndReset(): RedRelayConfig = synchronized(lock) {
        ensureDirs()
        if (configFile.exists()) {
            val backupTarget = File(appDir, "config.json.quarantine.${System.currentTimeMillis()}")
            configFile.copyTo(backupTarget, overwrite = true)
            configFile.delete()
        }
        if (configLegacyBackupFile.exists()) {
            configLegacyBackupFile.delete()
        }
        val fresh = buildFreshConfig()
        saveInternal(fresh)
        lastVaultError = null
        refreshSnapshot(fresh)
        fresh
    }

    private fun applyDefaults(cfg: RedRelayConfig): Boolean {
        var dirty = false
        if (cfg.hubUrl.isBlank()) {
            cfg.hubUrl = DEFAULT_HUB_URL
            dirty = true
        }
        if (cfg.agentAclPassword.isBlank()) {
            cfg.agentAclPassword = randomHex(24)
            dirty = true
        }
        if (cfg.runtimeAclPassword.isBlank()) {
            cfg.runtimeAclPassword = randomHex(24)
            dirty = true
        }
        if (cfg.redisPassword.isBlank()) {
            cfg.redisPassword = randomHex(24)
            dirty = true
        }
        if (cfg.backupKey.isBlank()) {
            cfg.backupKey = randomHex(32)
            dirty = true
        }
        if (cfg.backupKeyId.isBlank()) {
            cfg.backupKeyId = "bk_v1"
            dirty = true
        }
        if (!cfg.backupKeyRing.containsKey(cfg.backupKeyId)) {
            cfg.backupKeyRing[cfg.backupKeyId] = cfg.backupKey
            dirty = true
        }
        if (cfg.fencingEpoch < 1) {
            cfg.fencingEpoch = 1
            dirty = true
        }
        if (cfg.maxPipelineSize !in 10..500) {
            cfg.maxPipelineSize = 100
            dirty = true
        }
        if (cfg.maxResponseBytes < 262_144 || cfg.maxResponseBytes > 6 * 1024 * 1024) {
            cfg.maxResponseBytes = 4 * 1024 * 1024
            dirty = true
        }
        if (cfg.configuredDbCount !in 1..32) {
            cfg.configuredDbCount = 32
            dirty = true
        }
        if (cfg.operatingMode != MODE_CONTROLLER_ONLY && cfg.operatingMode != MODE_EDGE_AND_CONTROLLER) {
            cfg.operatingMode = MODE_EDGE_AND_CONTROLLER
            dirty = true
        }
        return dirty
    }

    @Throws(SecretVaultException::class)
    fun save(cfg: RedRelayConfig): RedRelayConfig = synchronized(lock) {
        val saved = saveInternal(cfg)
        refreshSnapshot(saved)
        saved
    }

    private fun saveInternal(cfg: RedRelayConfig): RedRelayConfig {
        saveInternalReturningSealed(cfg)
        return cfg
    }

    private fun saveInternalReturningSealed(cfg: RedRelayConfig): RedRelayConfig {
        ensureDirs()
        val prevUpdatedAt = cfg.updatedAt
        cfg.updatedAt = java.time.Instant.now().toString()
        return try {
            val sealed = sealCopyForDisk(cfg)
            verifySealedCopyMatchesPlaintext(cfg, sealed)
            writeJsonAtomic(configFile, sealed)
            lastVaultError = null
            sealed
        } catch (e: SecretVaultException) {
            cfg.updatedAt = prevUpdatedAt
            lastVaultError = e.message
            throw e
        }
    }

    fun writeJsonAtomic(target: File, data: Any) {
        writeTextAtomicRestricted(target, gson.toJson(data))
    }

    /** Atomic write with owner-only (0600-style) permissions, for files holding secrets. */
    fun writeTextAtomicRestricted(target: File, text: String) {
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp.${System.nanoTime()}")
        try {
            tmp.writeText(text, Charsets.UTF_8)
            tmp.setReadable(false, false)
            tmp.setReadable(true, true)
            tmp.setWritable(false, false)
            tmp.setWritable(true, true)
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING
                )
            }
        } finally {
            if (tmp.exists()) tmp.delete()
        }
    }

    fun <T> readJsonSafe(file: File, clazz: Class<T>): T? {
        return try {
            if (file.exists()) gson.fromJson(file.readText(Charsets.UTF_8), clazz) else null
        } catch (_: Exception) {
            null
        }
    }
}
