package com.redrelay.android

import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.core.SecretCipherEngine
import com.redrelay.android.redis.EmbeddedRedisServer
import com.redrelay.android.redis.RespClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

class BackgroundAndRedisLifecycleTest {

    private val testKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val testEngine = object : SecretCipherEngine {
        override fun seal(plain: String): String {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, testKey) }
            val iv = c.iv
            val enc = c.doFinal(plain.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(1 + iv.size + enc.size)
            combined[0] = iv.size.toByte()
            System.arraycopy(iv, 0, combined, 1, iv.size)
            System.arraycopy(enc, 0, combined, 1 + iv.size, enc.size)
            return KeystoreSecretVault.SEALED_PREFIX + Base64.getEncoder().encodeToString(combined)
        }

        override fun unseal(sealedValue: String): String {
            val raw = Base64.getDecoder().decode(sealedValue.removePrefix(KeystoreSecretVault.SEALED_PREFIX).trim())
            val ivLen = raw[0].toInt() and 0xFF
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.DECRYPT_MODE, testKey, GCMParameterSpec(128, raw.copyOfRange(1, 1 + ivLen)))
            }
            return String(c.doFinal(raw.copyOfRange(1 + ivLen, raw.size)), Charsets.UTF_8)
        }
    }

    private lateinit var tempDir: File

    @Before
    fun setUp() {
        KeystoreSecretVault.setCipherEngineForTests(testEngine)
        tempDir = kotlin.io.path.createTempDirectory("rr_bg_test_").toFile()
    }

    @After
    fun tearDown() {
        KeystoreSecretVault.resetCipherEngineForTests()
        tempDir.deleteRecursively()
    }

    @Test
    fun controllerOnlyModePersistsAcrossReloads() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        val cfg = cfgMgr.load()
        assertEquals(ConfigManager.MODE_EDGE_AND_CONTROLLER, cfg.operatingMode)

        cfg.operatingMode = ConfigManager.MODE_CONTROLLER_ONLY
        cfgMgr.save(cfg)

        val reloaded = cfgMgr.load()
        assertEquals(ConfigManager.MODE_CONTROLLER_ONLY, reloaded.operatingMode)
    }

    @Test
    fun edgeDesiredRunningDefaultsFalseAndPersistsForWatchdogRecovery() {
        val cfgMgr = ConfigManager.forTests(tempDir)
        val initial = cfgMgr.load()
        assertFalse(initial.edgeDesiredRunning)

        initial.edgeDesiredRunning = true
        cfgMgr.save(initial)

        val recovered = cfgMgr.load()
        assertTrue(recovered.edgeDesiredRunning)

        recovered.edgeDesiredRunning = false
        cfgMgr.save(recovered)

        val stopped = cfgMgr.load()
        assertFalse(stopped.edgeDesiredRunning)
    }

    @Test
    fun embeddedRedisStopClosesSocketsFlushesSnapshotAndRestartRestoresData() {
        val port = ServerSocket(0).use { it.localPort }
        val storeFile = File(tempDir, "kotlin-engine.json")
        val cfg = RedRelayConfig(redisPort = port, redisPassword = "engine_password_123", writeFenced = false)
        val server = EmbeddedRedisServer(storeFile) { cfg }

        server.start(port)
        assertTrue(server.isRunning)

        val client = RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0)
        assertEquals("OK", client.call("SET", "persist_key", "rc1_value"))

        // Stop closes client socket + server socket + persists snapshot cleanly
        server.stop()
        assertFalse(server.isRunning)
        assertTrue("Snapshot must be written on stop", storeFile.exists())

        var clientCallFailedAfterStop = false
        try {
            client.call("PING")
        } catch (_: Exception) {
            clientCallFailedAfterStop = true
        }
        assertTrue("Client socket must be closed when server stops", clientCallFailedAfterStop)
        try { client.close() } catch (_: Exception) {}

        // Restarting on a new port restores persisted keys cleanly
        val port2 = ServerSocket(0).use { it.localPort }
        val cfg2 = cfg.copy(redisPort = port2)
        val server2 = EmbeddedRedisServer(storeFile) { cfg2 }
        server2.start(port2)
        try {
            RespClient(host = "127.0.0.1", port = port2, password = cfg2.redisPassword, db = 0).use { cli2 ->
                assertEquals("PONG", cli2.call("PING"))
                assertEquals("rc1_value", cli2.call("GET", "persist_key"))
            }
        } finally {
            server2.stop()
        }
    }
}
