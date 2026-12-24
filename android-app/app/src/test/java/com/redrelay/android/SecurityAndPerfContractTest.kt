package com.redrelay.android

import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.GuardException
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretCipherEngine
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.network.HubUplinkClient
import com.redrelay.android.network.PersistentHubCookieJar
import com.redrelay.android.ui.navigation.parseRedRelayDeepLinkString
import okhttp3.Cookie
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

class SecurityAndPerfContractTest {

    // JVM stand-in for the AndroidKeyStore cipher (same envelope format).
    private class InMemoryGcmCipherEngine : SecretCipherEngine {
        private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        override fun seal(plain: String): String {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val enc = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(1 + iv.size + enc.size)
            combined[0] = iv.size.toByte()
            System.arraycopy(iv, 0, combined, 1, iv.size)
            System.arraycopy(enc, 0, combined, 1 + iv.size, enc.size)
            return KeystoreSecretVault.SEALED_PREFIX + Base64.getEncoder().encodeToString(combined)
        }
        override fun unseal(sealedValue: String): String {
            val raw = Base64.getDecoder().decode(
                sealedValue.removePrefix(KeystoreSecretVault.SEALED_PREFIX).trim()
            )
            val ivLen = raw[0].toInt() and 0xFF
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE, key,
                GCMParameterSpec(128, raw.copyOfRange(1, 1 + ivLen))
            )
            return String(cipher.doFinal(raw.copyOfRange(1 + ivLen, raw.size)), Charsets.UTF_8)
        }
    }

    @Before fun setUp() {
        KeystoreSecretVault.setCipherEngineForTests(InMemoryGcmCipherEngine())
    }

    @After fun tearDown() {
        KeystoreSecretVault.resetCipherEngineForTests()
    }

    @Test
    fun deepLinkRejectsOversizedAndMalformedIdsAndCodes() {
        assertNull(parseRedRelayDeepLinkString("redrelay://fleet/" + "a".repeat(200))?.nodeId)
        assertNull(parseRedRelayDeepLinkString("redrelay://fleet/node%20id")?.nodeId)
        assertNull(parseRedRelayDeepLinkString("redrelay://pair?code=ab")?.pairCode)
        assertNull(parseRedRelayDeepLinkString("redrelay://pair?code=" + "1".repeat(64))?.pairCode)
        assertNull(parseRedRelayDeepLinkString("redrelay://user@fleet/node_1"))
        assertEquals("839201", parseRedRelayDeepLinkString("redrelay://pair?code=839201")?.pairCode)
        assertEquals("node_abc-1.2", parseRedRelayDeepLinkString("redrelay://fleet/node_abc-1.2")?.nodeId)
    }

    @Test
    fun hubUrlRejectsUserInfoQueryFragmentAndBadPort() {
        for (bad in listOf(
            "https://user:pass@redrelay.onrender.com",
            "https://redrelay.onrender.com?token=abc",
            "https://redrelay.onrender.com#frag",
            "https://redrelay.onrender.com:99999"
        )) {
            try {
                ConfigManager.validateHubUrl(bad)
                fail("Expected rejection: $bad")
            } catch (_: IllegalArgumentException) {
            }
        }
        assertEquals(
            "https://redrelay.onrender.com",
            ConfigManager.validateHubUrl("https://redrelay.onrender.com/")
        )
    }

    @Test
    fun wsEndpointNeverDowngradesOrChangesPort() {
        val hub = "https://redrelay.onrender.com"
        // Cleartext downgrade attempt -> derived wss endpoint instead.
        assertEquals(
            "wss://redrelay.onrender.com/_agent/uplink",
            HubUplinkClient.resolveWsEndpoint(hub, "ws://redrelay.onrender.com/_agent/uplink")
        )
        // Different port on same host -> not trusted.
        assertEquals(
            "wss://redrelay.onrender.com/_agent/uplink",
            HubUplinkClient.resolveWsEndpoint(hub, "wss://redrelay.onrender.com:8443/_agent/uplink")
        )
        // Different host -> not trusted.
        assertEquals(
            "wss://redrelay.onrender.com/_agent/uplink",
            HubUplinkClient.resolveWsEndpoint(hub, "wss://evil.example.com/_agent/uplink")
        )
        // Exact wss endpoint honoured.
        assertEquals(
            "wss://redrelay.onrender.com/_agent/uplink",
            HubUplinkClient.resolveWsEndpoint(hub, "wss://redrelay.onrender.com/_agent/uplink")
        )
        // Loopback dev ws honoured.
        assertEquals(
            "ws://127.0.0.1:3000/_agent/uplink",
            HubUplinkClient.resolveWsEndpoint("http://127.0.0.1:3000", "ws://127.0.0.1:3000/_agent/uplink")
        )
    }

    @Test
    fun reservedKeyGuardChecksEveryKeyPosition() {
        for ((cmd, args) in listOf(
            "DEL" to listOf("ok", "__rr_bop:op1"),
            "MSET" to listOf("ok", "v", "__rr_bop:op1", "v"),
            "COPY" to listOf("ok", "__rr_bop:op1"),
            "RENAME" to listOf("ok", "__rr_bop:op1"),
            "MGET" to listOf("ok", "__rr_bop:op1")
        )) {
            try {
                CommandSecurityGuard.assertNotReservedInternalKey(cmd, args)
                fail("Expected RESERVED_KEY for $cmd $args")
            } catch (e: GuardException) {
                assertEquals("RESERVED_KEY", e.errCode)
            }
        }
        // A value that merely looks like the prefix is not a key.
        CommandSecurityGuard.assertNotReservedInternalKey("SET", listOf("k", "__rr_bop:notakey"))
        CommandSecurityGuard.assertNotReservedInternalKey("MSET", listOf("k", "__rr_bop:notakey"))
    }

    @Test
    fun hostOnlySessionCookieNeverSentToSubdomain() {
        val dir = Files.createTempDirectory("rr_cookie_test").toFile()
        try {
            val jar = PersistentHubCookieJar(File(dir, "hub_session.dat"))
            val url = "https://hub.example.com/api/auth/login".toHttpUrl()
            val cookie = Cookie.Builder()
                .name("rr_sid")
                .value("session_secret")
                .hostOnlyDomain("hub.example.com")
                .path("/")
                .expiresAt(System.currentTimeMillis() + 3_600_000L)
                .secure()
                .httpOnly()
                .build()
            jar.saveFromResponse(url, listOf(cookie))
            assertEquals(1, jar.loadForRequest(url).size)
            assertTrue(
                jar.loadForRequest("https://evil.hub.example.com/".toHttpUrl()).isEmpty()
            )
            assertTrue(
                jar.loadForRequest("https://example.com/".toHttpUrl()).isEmpty()
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun auditLogRedactsSensitiveCommandArgsAndClearTruncatesFile() {
        val dir = Files.createTempDirectory("rr_audit_test").toFile()
        try {
            val file = File(dir, "audit.log")
            val logger = AuditLogger(file)
            val cfg = RedRelayConfig(auditLogWrites = true, auditLogReads = true)
            logger.logCommand(cfg, "test", 0, "AUTH", listOf("hunter2secret"), null, 1.0, RuntimeException("denied"))
            logger.logCommand(cfg, "test", 0, "SET", listOf("mykey", "value"), "OK", 1.0, null)
            val ring = logger.getRing().joinToString("\n")
            assertFalse(ring.contains("hunter2secret"))
            assertTrue(ring.contains("<redacted>"))
            assertTrue(ring.contains("mykey"))
            logger.clear()
            assertEquals("", file.readText(Charsets.UTF_8))
            assertTrue(logger.getRing().isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun loadCachedReturnsCopyAndReflectsSave() {
        val dir = Files.createTempDirectory("rr_cfg_cache_test").toFile()
        try {
            val mgr = ConfigManager.forTests(dir)
            val initial = mgr.load()
            val cached = mgr.loadCached()
            assertEquals(initial.deviceId, cached.deviceId)
            cached.deviceName = "mutated-copy"
            assertFalse(mgr.loadCached().deviceName == "mutated-copy")
            val toSave = mgr.load()
            toSave.deviceName = "saved-name"
            mgr.save(toSave)
            assertEquals("saved-name", mgr.loadCached().deviceName)
        } finally {
            dir.deleteRecursively()
        }
    }
}
