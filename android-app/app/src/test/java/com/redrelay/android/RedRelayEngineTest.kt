package com.redrelay.android

import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.GuardException
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.redis.EmbeddedRedisServer
import com.redrelay.android.redis.RespClient
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket

class RedRelayEngineTest {

    @Test
    fun securityGuardBlocksDangerousCommandsReadonlyAndThermalCutoff() {
        assertTrue(CommandSecurityGuard.isCommandAllowed("GET", "readonly", false))
        assertFalse(CommandSecurityGuard.isCommandAllowed("SET", "readonly", false))
        assertTrue(CommandSecurityGuard.isCommandAllowed("SET", "readwrite", false))
        assertFalse(CommandSecurityGuard.isCommandAllowed("FLUSHALL", "readwrite", true))
        assertFalse(CommandSecurityGuard.isCommandAllowed("EVAL", "readwrite", false))
        assertTrue(CommandSecurityGuard.isCommandAllowed("INFO", "readonly", true))

        // Thermal cutoff test: >= 46C blocks writes, allows reads
        CommandSecurityGuard.updateGuardPolicy("thermal_throttle", 47.0, "performance", 46)
        var blocked = false
        try {
            runBlocking {
                CommandSecurityGuard.runWithGuard(isWrite = true) { "should_not_run" }
            }
        } catch (e: GuardException) {
            blocked = e.errCode == "THERMAL_CUTOFF" && e.statusCode == 503
        } finally {
            CommandSecurityGuard.updateGuardPolicy("performance", null, "auto", 46)
        }
        assertTrue("Expected THERMAL_CUTOFF 503 when temp >= 46C", blocked)

        // URL validation rejects remote http://
        assertEquals("https://redrelay.onrender.com", ConfigManager.validateHubUrl("https://redrelay.onrender.com/"))
        assertEquals("http://127.0.0.1:3000", ConfigManager.validateHubUrl("http://127.0.0.1:3000/"))
        var badUrlRejected = false
        try {
            ConfigManager.validateHubUrl("http://evil.example.com")
        } catch (_: IllegalArgumentException) {
            badUrlRejected = true
        }
        assertTrue("Remote HTTP URL must be rejected", badUrlRejected)
    }

    @Test
    fun embeddedRedisSupportsAllTypesAtomicReplayAndFencing() {
        val port = ServerSocket(0).use { it.localPort }
        val tmpStore = File.createTempFile("rr_test_", ".json").apply { deleteOnExit() }
        val cfg = RedRelayConfig(redisPort = port, redisPassword = "test_secret_password", writeFenced = false)
        val server = EmbeddedRedisServer(tmpStore) { cfg }
        server.start(port)

        try {
            RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { cli ->
                assertEquals("PONG", cli.call("PING"))
                assertEquals("OK", cli.call("SET", "k1", "v1"))
                assertEquals("v1", cli.call("GET", "k1"))
                assertEquals(1L, cli.call("COPY", "k1", "k1_copy"))
                assertEquals("v1", cli.call("GET", "k1_copy"))
                assertEquals(1L, cli.call("INCR", "counter"))
                assertEquals(2L, cli.call("INCR", "counter"))

                cli.call("HSET", "user:1", "name", "Chandan")
                assertEquals("Chandan", cli.call("HGET", "user:1", "name"))

                cli.call("RPUSH", "jobs", "j1", "j2")
                assertEquals("j1", cli.call("LPOP", "jobs"))

                cli.call("SADD", "tags", "redis", "kotlin")
                assertEquals(1L, cli.call("SISMEMBER", "tags", "kotlin"))
                assertEquals(1L, cli.call("PFADD", "hll:1", "a", "b"))

                cli.call("ZADD", "scores", "10", "alice", "20", "bob")
                assertEquals(listOf("bob", "alice"), cli.call("ZREVRANGE", "scores", "0", "-1"))
                assertEquals(1L, cli.call("ZRANK", "scores", "bob"))

                val streamId = cli.call("XADD", "events", "*", "ev", "boot")?.toString()
                assertNotNull(streamId)

                // Pipeline test
                val pipeOut = cli.pipeline(
                    listOf(listOf("SET", "p1", "100"), listOf("GET", "p1")),
                    atomic = true
                )
                assertEquals(2, pipeOut.size)
                assertEquals("100", pipeOut[1].getOrNull())

                // Atomic dedup replay test
                val (dup1, res1) = server.atomicDedupReplay(0, "__rr_bop:op1", 60, listOf("SET", "bkey", "ok"))
                assertFalse(dup1)
                assertEquals("OK", res1)
                val (dup2, _) = server.atomicDedupReplay(0, "__rr_bop:op1", 60, listOf("SET", "bkey", "changed"))
                assertTrue(dup2)
                assertEquals("ok", cli.call("GET", "bkey"))

                // Snapshot persistence test
                server.saveSnapshotToDisk(tmpStore)
                assertTrue(tmpStore.exists() && tmpStore.readText().startsWith("RRDB0001"))
                // snapshot round-trip reload restores keys without Void cast error
                val server2 = EmbeddedRedisServer(tmpStore) { cfg }
                server2.loadSnapshotFromDisk(tmpStore)
                val tmpStore2 = File.createTempFile("rr_engine_reload_", ".json").apply { deleteOnExit() }
                server2.saveSnapshotToDisk(tmpStore2)
                val reloadedJson = tmpStore2.readText()
                assertTrue("Expected reloaded snapshot to contain key k1", reloadedJson.contains("\"k1\""))
                assertTrue("Expected reloaded snapshot to contain value v1", reloadedJson.contains("\"v1\""))

                // Write fencing enforcement test
                cfg.writeFenced = true
                server.syncAclFromConfig()
                var fencedBlocked = false
                try {
                    cli.call("SET", "k2", "blocked")
                } catch (e: Exception) {
                    fencedBlocked = e.message?.contains("NOPERM") == true
                }
                assertTrue("Expected NOPERM when writeFenced=true", fencedBlocked)

                // Reads still allowed while fenced
                assertEquals("v1", cli.call("GET", "k1"))
                assertNull(cli.call("GET", "missing_key"))
            }
        } finally {
            server.stop()
        }
    }
}
