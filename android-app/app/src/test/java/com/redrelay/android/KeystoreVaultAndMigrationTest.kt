package com.redrelay.android

import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretCipherEngine
import com.redrelay.android.core.SecretVaultException
import com.redrelay.android.core.VaultFailureReason
import com.redrelay.android.network.PersistentHubCookieJar
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class KeystoreVaultAndMigrationTest {

    private class InMemoryGcmCipherEngine(
        var key: SecretKey? = generateKey(),
        var forceUnavailableOnSeal: Boolean = false,
        var forceCipherErrorOnSeal: Boolean = false,
        var forceInvalidatedKeyOnUnseal: Boolean = false
    ) : SecretCipherEngine {

        companion object {
            fun generateKey(): SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        }

        override fun seal(plain: String): String {
            if (forceUnavailableOnSeal) {
                throw SecretVaultException(VaultFailureReason.KEYSTORE_UNAVAILABLE, "Simulated Keystore unavailable")
            }
            if (forceCipherErrorOnSeal) {
                throw SecretVaultException(VaultFailureReason.CIPHER_FAILURE, "Simulated Cipher failure")
            }
            val k = key ?: throw SecretVaultException(VaultFailureReason.KEYSTORE_UNAVAILABLE, "No Keystore key")
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, k)
            val iv = cipher.iv
            val enc = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(1 + iv.size + enc.size)
            combined[0] = iv.size.toByte()
            System.arraycopy(iv, 0, combined, 1, iv.size)
            System.arraycopy(enc, 0, combined, 1 + iv.size, enc.size)
            return KeystoreSecretVault.SEALED_PREFIX + Base64.getEncoder().encodeToString(combined)
        }

        override fun unseal(sealedValue: String): String {
            if (forceInvalidatedKeyOnUnseal) {
                throw SecretVaultException(VaultFailureReason.KEY_INVALIDATED_OR_MISSING, "Simulated key invalidated")
            }
            val k = key ?: throw SecretVaultException(VaultFailureReason.KEY_INVALIDATED_OR_MISSING, "Key missing")
            val raw = try {
                Base64.getDecoder().decode(sealedValue.removePrefix(KeystoreSecretVault.SEALED_PREFIX).trim())
            } catch (t: IllegalArgumentException) {
                throw SecretVaultException(VaultFailureReason.CORRUPT_CIPHERTEXT, "Bad base64", t)
            }
            val ivLen = if (raw.isNotEmpty()) raw[0].toInt() and 0xFF else 0
            if (ivLen !in 12..32 || raw.size < 1 + ivLen + 16) {
                throw SecretVaultException(VaultFailureReason.CORRUPT_CIPHERTEXT, "Malformed envelope")
            }
            val iv = raw.copyOfRange(1, 1 + ivLen)
            val enc = raw.copyOfRange(1 + ivLen, raw.size)
            return try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, k, GCMParameterSpec(128, iv))
                String(cipher.doFinal(enc), Charsets.UTF_8)
            } catch (t: AEADBadTagException) {
                throw SecretVaultException(VaultFailureReason.CORRUPT_CIPHERTEXT, "Bad GCM tag", t)
            }
        }
    }

    private lateinit var tempDir: File
    private lateinit var engine: InMemoryGcmCipherEngine

    @Before
    fun setup() {
        tempDir = kotlin.io.path.createTempDirectory("rr_vault_test_").toFile()
        engine = InMemoryGcmCipherEngine()
        KeystoreSecretVault.setCipherEngineForTests(engine)
    }

    @After
    fun teardown() {
        KeystoreSecretVault.resetCipherEngineForTests()
        tempDir.deleteRecursively()
    }

    @Test
    fun sealAndUnsealRoundTripWorks() {
        val sealed1 = KeystoreSecretVault.seal("super_secret_token_value")
        val sealed2 = KeystoreSecretVault.seal("super_secret_token_value")
        assertNotNull(sealed1)
        assertTrue(KeystoreSecretVault.isSealed(sealed1))
        assertFalse(sealed1 == sealed2)
        assertEquals("super_secret_token_value", KeystoreSecretVault.unseal(sealed1))
        assertEquals("super_secret_token_value", KeystoreSecretVault.unseal(sealed2))
    }

    @Test
    fun emptyAndNullValuesHandledSafely() {
        assertEquals(null, KeystoreSecretVault.seal(null))
        assertEquals("", KeystoreSecretVault.seal(""))
        assertEquals(null, KeystoreSecretVault.unseal(null))
        assertEquals("", KeystoreSecretVault.unseal(""))
    }

    @Test
    fun corruptCiphertextRejectedFailClosed() {
        val sealed = KeystoreSecretVault.seal("secret_123")!!
        val raw = Base64.getDecoder().decode(sealed.removePrefix("KS1:"))
        raw[raw.lastIndex] = (raw.last().toInt() xor 0xFF).toByte()
        val tampered = "KS1:" + Base64.getEncoder().encodeToString(raw)

        for (bad in listOf(tampered, "KS1:not_valid_base64!!!", "KS1:" + Base64.getEncoder().encodeToString(byteArrayOf(12, 1, 2)))) {
            var reason: VaultFailureReason? = null
            try {
                KeystoreSecretVault.unseal(bad)
            } catch (e: SecretVaultException) {
                reason = e.reason
            }
            assertEquals("Expected CORRUPT_CIPHERTEXT for $bad", VaultFailureReason.CORRUPT_CIPHERTEXT, reason)
        }
    }

    @Test
    fun legacyPlaintextMigratedAtomicallyAndVerified() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        cfgMgr.ensureDirs()
        val legacyJson = """
            {
              "hubUrl": "https://redrelay.onrender.com",
              "deviceId": "dev_legacy_001",
              "deviceName": "Legacy Phone",
              "linked": true,
              "nodeId": "nd_legacy",
              "nodeSecret": "legacy_node_secret_abc",
              "redisPassword": "legacy_redis_pw_xyz",
              "agentAclPassword": "legacy_agent_pw",
              "runtimeAclPassword": "legacy_runtime_pw",
              "backupKeyId": "bk_v1",
              "backupKey": "legacy_backup_key_999",
              "backupKeyRing": { "bk_v1": "legacy_backup_key_999" },
              "offsiteBackup": {
                "enabled": true,
                "secretAccessKey": "legacy_s3_secret_key"
              }
            }
        """.trimIndent()
        cfgMgr.configFile.writeText(legacyJson, Charsets.UTF_8)

        val loaded = cfgMgr.load()
        assertTrue(cfgMgr.migratedFromLegacyPlaintext)
        assertEquals("legacy_node_secret_abc", loaded.nodeSecret)
        assertEquals("legacy_redis_pw_xyz", loaded.redisPassword)
        assertEquals("legacy_backup_key_999", loaded.backupKey)
        assertEquals("legacy_s3_secret_key", loaded.offsiteBackup.secretAccessKey)

        // Disk JSON must no longer contain plaintext secrets and must all carry KS1:
        val diskText = cfgMgr.configFile.readText(Charsets.UTF_8)
        assertFalse(diskText.contains("legacy_node_secret_abc"))
        assertFalse(diskText.contains("legacy_redis_pw_xyz"))
        assertFalse(diskText.contains("legacy_backup_key_999"))
        assertFalse(diskText.contains("legacy_s3_secret_key"))
        assertTrue(diskText.contains("KS1:"))
        assertFalse("Verified legacy backup should be removed after confirmation", cfgMgr.configLegacyBackupFile.exists())
    }

    @Test
    fun keystoreUnavailablePreservesOriginalConfigAndNeverWritesPlaintext() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        val initial = cfgMgr.load()
        initial.nodeSecret = "sealed_secret_v1"
        cfgMgr.save(initial)
        val priorDisk = cfgMgr.configFile.readText(Charsets.UTF_8)
        assertTrue(priorDisk.contains("KS1:"))

        engine.forceUnavailableOnSeal = true
        initial.nodeSecret = "new_secret_that_must_fail_closed"
        var reason: VaultFailureReason? = null
        try {
            cfgMgr.save(initial)
        } catch (e: SecretVaultException) {
            reason = e.reason
        }
        assertEquals(VaultFailureReason.KEYSTORE_UNAVAILABLE, reason)
        assertEquals("Previous valid sealed config must remain untouched", priorDisk, cfgMgr.configFile.readText(Charsets.UTF_8))
        assertFalse(cfgMgr.configFile.readText(Charsets.UTF_8).contains("new_secret_that_must_fail_closed"))
    }

    @Test
    fun keyUnavailableDuringLegacyMigrationPreservesOriginalFile() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        cfgMgr.ensureDirs()
        val legacyJson = """{"deviceId":"dev_01","nodeSecret":"plain_sec","redisPassword":"pw1","agentAclPassword":"pw2","runtimeAclPassword":"pw3","backupKey":"bk1"}"""
        cfgMgr.configFile.writeText(legacyJson, Charsets.UTF_8)

        engine.forceCipherErrorOnSeal = true
        var thrown: SecretVaultException? = null
        try {
            cfgMgr.load()
        } catch (e: SecretVaultException) {
            thrown = e
        }
        assertNotNull(thrown)
        assertEquals(legacyJson, cfgMgr.configFile.readText(Charsets.UTF_8))
    }

    @Test
    fun keyInvalidationDetectedAndPreservesDiskUntilExplicitReset() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        val cfg = cfgMgr.load()
        cfg.nodeSecret = "my_secret"
        cfgMgr.save(cfg)
        val sealedSnapshot = cfgMgr.configFile.readText(Charsets.UTF_8)

        // Simulate OS permanently invalidating the Keystore key
        engine.forceInvalidatedKeyOnUnseal = true
        var thrown: SecretVaultException? = null
        try {
            cfgMgr.load()
        } catch (e: SecretVaultException) {
            thrown = e
        }
        assertEquals(VaultFailureReason.KEY_INVALIDATED_OR_MISSING, thrown?.reason)
        assertEquals(sealedSnapshot, cfgMgr.configFile.readText(Charsets.UTF_8))

        // Explicit recovery resets with a valid engine and quarantines old config
        engine.forceInvalidatedKeyOnUnseal = false
        val resetCfg = cfgMgr.quarantineCorruptConfigAndReset()
        assertNotNull(resetCfg.deviceId)
        val quarantined = cfgMgr.appDir.listFiles()?.any { it.name.startsWith("config.json.quarantine.") } == true
        assertTrue(quarantined)
    }

    @Test
    fun corruptConfigFilePreservedAndQuarantinedWithoutSilentOverwrite() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        cfgMgr.ensureDirs()
        val corrupt = "{ corrupted json 12345"
        cfgMgr.configFile.writeText(corrupt, Charsets.UTF_8)

        var thrown: SecretVaultException? = null
        try {
            cfgMgr.load()
        } catch (e: SecretVaultException) {
            thrown = e
        }
        assertEquals(VaultFailureReason.CORRUPT_CONFIG, thrown?.reason)
        assertEquals(corrupt, cfgMgr.configFile.readText(Charsets.UTF_8))
        assertEquals(corrupt, cfgMgr.configCorruptBackupFile.readText(Charsets.UTF_8))
    }

    @Test
    fun cookieJarPersistsSealedAndClearsOnLogoutAndFailsClosed() {
        val cookieFile = File(tempDir, "hub_session.dat")
        val jar1 = PersistentHubCookieJar(cookieFile)
        val url = "https://redrelay.onrender.com/api/auth/login".toHttpUrl()
        val cookie = Cookie.Builder()
            .name("rr_sid")
            .value("session_secret_cookie_xyz")
            .domain("redrelay.onrender.com")
            .path("/")
            .expiresAt(System.currentTimeMillis() + 3_600_000L)
            .secure()
            .httpOnly()
            .build()

        jar1.saveFromResponse(url, mutableListOf(cookie))
        assertTrue(cookieFile.exists())
        val diskPayload = cookieFile.readText(Charsets.UTF_8)
        assertTrue(KeystoreSecretVault.isSealed(diskPayload))
        assertFalse(diskPayload.contains("session_secret_cookie_xyz"))

        // Reload in new jar instance
        val jar2 = PersistentHubCookieJar(cookieFile)
        val loadedCookies = jar2.loadForRequest(url)
        assertEquals(1, loadedCookies.size)
        assertEquals("session_secret_cookie_xyz", loadedCookies[0].value)

        // If encryption fails during update, previous sealed file remains intact and no plaintext is written
        engine.forceCipherErrorOnSeal = true
        val newCookie = Cookie.Builder()
            .name("rr_sid")
            .value("plaintext_cookie_must_never_reach_disk")
            .domain("redrelay.onrender.com")
            .path("/")
            .expiresAt(System.currentTimeMillis() + 7_200_000L)
            .secure()
            .httpOnly()
            .build()
        jar2.saveFromResponse(url, mutableListOf(newCookie))
        assertEquals(diskPayload, cookieFile.readText(Charsets.UTF_8))
        assertFalse(cookieFile.readText(Charsets.UTF_8).contains("plaintext_cookie_must_never_reach_disk"))
        assertNotNull(jar2.lastStorageError)

        // Strict persist helper throws explicit SecretVaultException
        var threwStrict = false
        try {
            jar2.persistNowStrict()
        } catch (_: SecretVaultException) {
            threwStrict = true
        }
        assertTrue(threwStrict)

        // Clear on logout removes both file and in-memory cache
        engine.forceCipherErrorOnSeal = false
        jar2.clearAll()
        assertFalse(cookieFile.exists())
        assertTrue(jar2.loadForRequest(url).isEmpty())
    }
}
