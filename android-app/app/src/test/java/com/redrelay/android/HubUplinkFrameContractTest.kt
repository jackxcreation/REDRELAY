package com.redrelay.android

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.network.HubFrameContract
import com.redrelay.android.network.UplinkHealthContract
import com.redrelay.android.redis.EmbeddedRedisServer
import com.redrelay.android.redis.RespClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pins the hub <-> Android-agent frame contract against the exact frame
 * central-hub/src/relay.js sendToNode emits and the response envelope
 * its pending-request resolver accepts (same contract as the working
 * Node agent in redrelay/src/uplink.js), plus the hot-path regression:
 * a console PING must not trigger a sealed-config load per command.
 */
class HubUplinkFrameContractTest {

    private val gson = Gson()
    private val mapType = object : TypeToken<Map<String, Any?>>() {}.type

    private fun parse(json: String): Map<String, Any?> = gson.fromJson(json, mapType)

    @Test
    fun hubRedisCmdPingFrameParsesFieldByField() {
        // Byte-for-byte shape of relay.js: {...messageObj, epoch, reqId,
        // correlationId, timeoutMs} for a web-console DB_PING (5000ms).
        val frame = parse(
            """{"type":"redis_cmd","correlationId":"cid_0123456789abcdef","db":0,""" +
                """"cmd":["PING"],"role":"readonly","isConsoleCli":true,""" +
                """"sourceTag":"DB_PING","epoch":1,"reqId":"req_0123456789abcdef","timeoutMs":5000}"""
        )
        assertEquals("redis_cmd", frame["type"])
        assertTrue(HubFrameContract.isKnownType(frame["type"]?.toString()))
        assertEquals("req_0123456789abcdef", HubFrameContract.reqIdOf(frame))
        assertEquals("cid_0123456789abcdef", HubFrameContract.correlationIdOf(frame))
        assertEquals(listOf("PING"), HubFrameContract.cmdOf(frame))
        assertEquals(0, (frame["db"] as Number).toInt())
        assertEquals(5000L, (frame["timeoutMs"] as Number).toLong())
        // PING must pass the guard for every console role.
        assertTrue(CommandSecurityGuard.isCommandAllowed("PING", "readonly", true))
        assertTrue(CommandSecurityGuard.isCommandAllowed("PING", "admin", true))
        assertTrue(CommandSecurityGuard.isCommandAllowed("PING", "readwrite", false))
    }

    @Test
    fun responseFrameMatchesHubPendingResolverEnvelope() {
        val data = mapOf(
            "result" to "PONG",
            "ms" to 0.42,
            "timings" to mapOf(
                "redis_ms" to 0.42,
                "agent_queue_wait_ms" to 0.1,
                "agent_processing_ms" to 0.5
            )
        )
        val wire = parse(
            gson.toJson(
                HubFrameContract.responseFrame("req_0123456789abcdef", "cid_0123456789abcdef", data)
            )
        )
        // relay.js agent message handler: msg.type === "response" && msg.reqId,
        // then msg.ok -> resolve({...msg.data, correlationId, timings}).
        assertEquals("response", wire["type"])
        assertEquals("req_0123456789abcdef", wire["reqId"])
        assertEquals("cid_0123456789abcdef", wire["correlationId"])
        assertEquals(true, wire["ok"])
        @Suppress("UNCHECKED_CAST")
        val wireData = wire["data"] as Map<String, Any?>
        assertEquals("PONG", wireData["result"])
    }

    @Test
    fun errorFrameMatchesHubPendingResolverEnvelope() {
        val wire = parse(
            gson.toJson(
                HubFrameContract.errorFrame(
                    "req_0123456789abcdef", "cid_0123456789abcdef",
                    400, null, "Unsupported hub frame type: bogus"
                )
            )
        )
        assertEquals("response", wire["type"])
        assertEquals("req_0123456789abcdef", wire["reqId"])
        assertEquals(false, wire["ok"])
        assertEquals(400, (wire["code"] as Number).toInt())
        assertEquals("Unsupported hub frame type: bogus", wire["error"])
        assertFalse(HubFrameContract.isKnownType("bogus"))
        assertFalse(HubFrameContract.isKnownType(null))
    }

    @Test
    fun effectiveTimeoutLeavesMarginBeforeHubDeadline() {
        assertEquals(4600L, HubFrameContract.effectiveTimeoutMs(5000L))
        assertEquals(9600L, HubFrameContract.effectiveTimeoutMs(10_000L))
        assertEquals(500L, HubFrameContract.effectiveTimeoutMs(500L))
        assertEquals(800L, HubFrameContract.effectiveTimeoutMs(800L))
    }

    @Test
    fun embeddedPingDoesNotLoadConfigPerCommand() {
        val port = ServerSocket(0).use { it.localPort }
        val cfg = RedRelayConfig(
            redisPort = port,
            redisPassword = "test_secret_password",
            agentAclPassword = "test_agent_password",
            runtimeAclPassword = "test_runtime_password",
            writeFenced = false
        )
        val configLoads = AtomicInteger(0)
        val tmpStore = File.createTempFile("rr_ping_contract_", ".json").apply { delete() }
        val server = EmbeddedRedisServer(tmpStore) {
            configLoads.incrementAndGet()
            cfg
        }
        server.start(port)
        try {
            RespClient(host = "127.0.0.1", port = port, password = cfg.redisPassword, db = 0).use { client ->
                assertEquals("PONG", client.call("PING"))
                val afterFirstPing = configLoads.get()
                repeat(20) {
                    assertEquals("PONG", client.call("PING"))
                }
                assertEquals(
                    "read-only PING must not reload sealed config per command",
                    afterFirstPing, configLoads.get()
                )
                // Writes still see config (fence check) but through the
                // short-TTL cache, not one load per command.
                assertEquals("OK", client.call("SET", "ping_contract_key", "v"))
                val afterFirstWrite = configLoads.get()
                repeat(20) {
                    assertEquals("OK", client.call("SET", "ping_contract_key", "v"))
                }
                assertEquals(
                    "writes within the cache TTL must not reload config per command",
                    afterFirstWrite, configLoads.get()
                )
                assertEquals("v", client.call("GET", "ping_contract_key"))
            }
        } finally {
            server.stop()
            tmpStore.delete()
        }
    }

    @Test
    fun idleConnectedWebSocketIsNeverZombieKilledWhenHeartbeatSucceeds() {
        val now = 1_700_000_000_000L
        val lastInbound = now - 193_000L // > 180s without inbound commands from idle Hub
        assertFalse(
            "Idle healthy socket with working outbound heartbeat must not trigger [UPLINK_ZOMBIE]",
            UplinkHealthContract.shouldTriggerZombieReset(
                connected = true,
                lastInboundFrameMs = lastInbound,
                lastOutboundOkMs = now - 10_000L,
                heartbeatSentOk = true,
                nowMs = now
            )
        )
        assertTrue(
            "Socket with >180s inbound silence AND failed outbound heartbeat must reset",
            UplinkHealthContract.shouldTriggerZombieReset(
                connected = true,
                lastInboundFrameMs = lastInbound,
                lastOutboundOkMs = now - 193_000L,
                heartbeatSentOk = false,
                nowMs = now
            )
        )
        assertFalse(
            "Disconnected socket does not emit zombie reset",
            UplinkHealthContract.shouldTriggerZombieReset(
                connected = false,
                lastInboundFrameMs = lastInbound,
                lastOutboundOkMs = 0L,
                heartbeatSentOk = false,
                nowMs = now
            )
        )
    }

    @Test
    fun eightSimultaneousPersistentClientsNeverStarve() {
        val port = ServerSocket(0).use { it.localPort }
        val cfg = RedRelayConfig(
            redisPort = port,
            redisPassword = "test_secret_password",
            agentAclPassword = "test_agent_password",
            runtimeAclPassword = "test_runtime_password",
            writeFenced = false
        )
        val tmpStore = File.createTempFile("rr_8client_concurrency_", ".json").apply { delete() }
        val server = EmbeddedRedisServer(tmpStore) { cfg }
        server.start(port)

        val clients = (0 until 8).map { db ->
            RespClient(
                host = "127.0.0.1",
                port = port,
                password = cfg.redisPassword,
                db = db,
                readTimeoutMs = 2000
            )
        }
        try {
            val startGate = CountDownLatch(1)
            val doneLatch = CountDownLatch(clients.size)
            val pongs = ConcurrentHashMap<Int, String>()
            val dbSizes = ConcurrentHashMap<Int, Long>()
            val errors = ConcurrentHashMap<Int, Throwable>()

            val threads = clients.mapIndexed { idx, client ->
                Thread({
                    try {
                        startGate.await(5, TimeUnit.SECONDS)
                        val pingReply = client.call("PING")?.toString().orEmpty()
                        val sizeReply = (client.call("DBSIZE") as? Number)?.toLong() ?: -1L
                        pongs[idx] = pingReply
                        dbSizes[idx] = sizeReply
                    } catch (t: Throwable) {
                        errors[idx] = t
                    } finally {
                        doneLatch.countDown()
                    }
                }, "rr-concurrency-client-$idx").apply { start() }
            }

            startGate.countDown()
            assertTrue(
                "All 8 persistent RespClient connections must complete PING+DBSIZE without stalling",
                doneLatch.await(5, TimeUnit.SECONDS)
            )
            threads.forEach { it.join(1000) }

            assertTrue("Unexpected client errors: $errors", errors.isEmpty())
            assertEquals("Expected replies from all 8 DB connections", 8, pongs.size)
            for (db in 0 until 8) {
                assertEquals("DB $db PING reply", "PONG", pongs[db])
                assertEquals("DB $db DBSIZE reply", 0L, dbSizes[db])
            }
        } finally {
            clients.forEach { runCatching { it.close() } }
            server.stop()
            tmpStore.delete()
        }
    }

    @Test
    fun `parseJsonObject handles live Hub frames without Void cast error`() {
        val adminRaw = """{"type":"admin_op","op":"audit_list","reqId":"req_abc123","correlationId":"cid_1","timeoutMs":12000,"payload":{}}"""
        val parsed = HubFrameContract.parseJsonObject(gson, adminRaw)
        assertTrue(parsed != null)
        assertEquals("admin_op", parsed!!["type"])
        assertEquals("audit_list", parsed["op"])
        assertEquals("req_abc123", HubFrameContract.reqIdOf(parsed))
        val pingRaw = """{"type":"redis_cmd","db":0,"cmd":["PING"],"reqId":"req_p1","timeoutMs":10000}"""
        val pingParsed = HubFrameContract.parseJsonObject(gson, pingRaw)
        assertEquals(listOf("PING"), HubFrameContract.cmdOf(pingParsed!!))
    }
}
