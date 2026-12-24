package com.redrelay.android

import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.KeystoreSecretVault
import com.redrelay.android.core.SecretCipherEngine
import com.redrelay.android.network.CentralHubApiClient
import com.redrelay.android.network.DbRegistryContract
import com.redrelay.android.network.HubApiException
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

/**
 * Pins the DB Registry + Live Switch + Scheduled Switch wire contract:
 * exact paths, exact body keys, explicit JSON null for unassign, force=1
 * delete, preflight {ok:false, tests} not throwing, runAt UTC <-> IST, and
 * the hub CSRF header (X-Requested-With: RedRelayUI) on every mutation.
 */
class DbRegistryContractTest {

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
    private lateinit var server: HttpServer
    private lateinit var client: CentralHubApiClient

    private data class Captured(val method: String, val path: String, val body: String, val csrfHeader: String?)
    private val captured = mutableListOf<Captured>()

    @Before
    fun setUp() {
        KeystoreSecretVault.setCipherEngineForTests(testEngine)
        tempDir = kotlin.io.path.createTempDirectory("rr_db_test_").toFile()
        val cfgMgr = ConfigManager.forTests(tempDir)
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/dbs") { ex ->
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            captured.add(Captured(ex.requestMethod, ex.requestURI.toString(), body, ex.requestHeaders.getFirst("X-Requested-With")))
            val path = ex.requestURI.path
            val json = when {
                ex.requestMethod == "GET" && path == "/api/dbs" ->
                    """{"ok":true,"dbs":[{"id":"db1","name":"ecom_sessions","logicalIndex":6,"assignedNodeId":"node_a","assignedNodeName":"Phone A","status":"active","url":"rediss://hub.example/db/ecom_sessions","keyCount":1234,"createdAt":"2026-12-23T10:00:00.000Z","updatedAt":"2026-12-23T11:00:00.000Z"},{"id":"db2","name":"cache","logicalIndex":10,"assignedNodeId":null,"assignedNodeName":null,"status":"unassigned","url":"rediss://hub.example/db/cache","keyCount":null}],"nodes":[{"id":"node_a","name":"Phone A","online":true,"type":"android"},{"id":"node_b","name":"Render B","online":false,"type":"render"}]}"""
                ex.requestMethod == "POST" && path == "/api/dbs" ->
                    """{"ok":true,"db":{"id":"db3","name":"orders","logicalIndex":18,"assignedNodeId":null,"status":"unassigned","url":"rediss://hub.example/db/orders","keyCount":0}}"""
                ex.requestMethod == "POST" && path == "/api/dbs/assign" ->
                    """{"ok":true,"assigned":["db1","db2"]}"""
                ex.requestMethod == "POST" && path == "/api/dbs/transfer/preflight" ->
                    """{"ok":false,"tests":[{"name":"ping","ok":true,"detail":"PONG","ms":12},{"name":"write","ok":false,"detail":"READONLY","ms":30}]}"""
                ex.requestMethod == "POST" && path == "/api/dbs/transfer" ->
                    """{"ok":false,"error":"Target node went offline"}"""
                ex.requestMethod == "GET" && path == "/api/dbs/schedules" ->
                    """{"ok":true,"schedules":[{"id":"sch1","dbIds":["db1"],"dbNames":["ecom_sessions"],"fromNodeId":"node_a","toNodeId":"node_b","runAt":"2026-12-24T10:00:00.000Z","status":"pending","result":null,"error":null,"createdAt":"2026-12-23T10:00:00.000Z"}]}"""
                ex.requestMethod == "POST" && path == "/api/dbs/schedules" ->
                    """{"ok":true,"schedule":{"id":"sch2","dbIds":["db1","db2"],"dbNames":["ecom_sessions","cache"],"fromNodeId":null,"toNodeId":"node_b","runAt":"2026-12-24T10:00:00.000Z","status":"pending"}}"""
                else -> """{"ok":true}"""
            }
            val bytes = json.toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        client = CentralHubApiClient(cfgMgr, baseUrlOverride = "http://127.0.0.1:${server.address.port}")
    }

    @After
    fun tearDown() {
        server.stop(0)
        KeystoreSecretVault.resetCipherEngineForTests()
        tempDir.deleteRecursively()
    }

    @Test
    fun registryParsesDbsNodesNullAssignmentAndKeyCount() = runBlocking {
        val snap = client.getDbRegistry()
        assertEquals(2, snap.dbs.size)
        assertEquals(6, snap.dbs[0].logicalIndex)
        assertEquals("node_a", snap.dbs[0].assignedNodeId)
        assertEquals(1234L, snap.dbs[0].keyCount)
        assertNull(snap.dbs[1].assignedNodeId)
        assertNull(snap.dbs[1].keyCount)
        assertEquals("rediss://hub.example/db/cache", snap.dbs[1].url)
        assertEquals(2, snap.nodes.size)
        assertTrue(snap.nodes[0].online)
        assertFalse(snap.nodes[1].online)
        assertEquals("GET", captured.last().method)
        assertEquals("/api/dbs", captured.last().path)
    }

    @Test
    fun createAssignUnassignAndForceDeleteSendExactContractShapes() = runBlocking {
        val created = client.createDb("orders", 18)
        assertEquals("db3", created?.id)
        assertEquals(18, created?.logicalIndex)
        assertEquals("""{"name":"orders","logicalIndex":18}""", captured.last().body)

        client.createDb("no_index")
        assertEquals("""{"name":"no_index"}""", captured.last().body)

        val assigned = client.assignDbs(listOf("db1", "db2"), "node_b")
        assertEquals(listOf("db1", "db2"), assigned)
        assertEquals("/api/dbs/assign", captured.last().path)
        assertEquals("""{"dbIds":["db1","db2"],"nodeId":"node_b"}""", captured.last().body)

        // Unassign must send explicit JSON null, not drop the key.
        client.assignDbs(listOf("db1"), null)
        assertEquals("""{"dbIds":["db1"],"nodeId":null}""", captured.last().body)

        client.deleteDb("db1", force = true)
        assertEquals("DELETE", captured.last().method)
        assertEquals("/api/dbs/db1?force=1", captured.last().path)

        client.deleteDb("db2")
        assertEquals("/api/dbs/db2", captured.last().path)
    }

    @Test
    fun preflightFailureReturnsTestsInsteadOfThrowingAndTransferErrorThrows() = runBlocking {
        val result = client.preflightDbTransfer(listOf("db1"), "node_b")
        assertFalse(result.ok)
        assertEquals(2, result.tests.size)
        assertTrue(result.tests[0].ok)
        assertEquals(12L, result.tests[0].ms)
        assertFalse(result.tests[1].ok)
        assertEquals("READONLY", result.tests[1].detail)
        assertEquals("/api/dbs/transfer/preflight", captured.last().path)
        assertEquals("""{"dbIds":["db1"],"toNodeId":"node_b"}""", captured.last().body)

        var caught: HubApiException? = null
        try {
            client.transferDbs(listOf("db1"), "node_b")
        } catch (e: HubApiException) {
            caught = e
        }
        assertEquals("Target node went offline", caught?.message)
        assertEquals("/api/dbs/transfer", captured.last().path)
    }

    @Test
    fun schedulesParseCreateAndCancelUseContractShapes() = runBlocking {
        val schedules = client.getDbSchedules()
        assertEquals(1, schedules.size)
        assertEquals(listOf("ecom_sessions"), schedules[0].dbNames)
        assertEquals("pending", schedules[0].status)
        assertEquals("/api/dbs/schedules", captured.last().path)

        val created = client.createDbSchedule(
            dbIds = listOf("db1", "db2"),
            fromNodeId = null,
            toNodeId = "node_b",
            runAtIsoUtc = "2026-12-24T10:00:00.000Z"
        )
        assertEquals("sch2", created?.id)
        assertNull(created?.fromNodeId)
        assertEquals(
            """{"dbIds":["db1","db2"],"fromNodeId":null,"toNodeId":"node_b","runAt":"2026-12-24T10:00:00.000Z"}""",
            captured.last().body
        )

        client.deleteDbSchedule("sch1")
        assertEquals("DELETE", captured.last().method)
        assertEquals("/api/dbs/schedules/sch1", captured.last().path)
    }

    @Test
    fun everyDbRegistryMutationSendsCsrfHeader() = runBlocking {
        // Hub requireAuth rejects cookie-auth mutations without this header.
        client.createDb("orders", 18)
        client.assignDbs(listOf("db1"), "node_b")
        client.preflightDbTransfer(listOf("db1"), "node_b")
        try {
            client.transferDbs(listOf("db1"), "node_b")
        } catch (_: HubApiException) {
            // Fake hub returns ok:false here; the request was still captured.
        }
        client.createDbSchedule(listOf("db1"), null, "node_b", "2026-12-24T10:00:00.000Z")
        client.deleteDb("db1", force = true)
        client.deleteDbSchedule("sch1")

        assertEquals(
            listOf(
                "POST /api/dbs",
                "POST /api/dbs/assign",
                "POST /api/dbs/transfer/preflight",
                "POST /api/dbs/transfer",
                "POST /api/dbs/schedules",
                "DELETE /api/dbs/db1?force=1",
                "DELETE /api/dbs/schedules/sch1"
            ),
            captured.map { "${it.method} ${it.path}" }
        )
        captured.forEach { req ->
            assertEquals(
                "Missing CSRF header on ${req.method} ${req.path}",
                "RedRelayUI",
                req.csrfHeader
            )
        }
    }

    @Test
    fun parserNeverReadsFailedTestAsPassAndHandlesObjectIdLists() {
        val lying = DbRegistryContract.parsePreflight(
            mapOf(
                "ok" to true,
                "tests" to listOf(mapOf("name" to "read", "ok" to false, "detail" to "timeout", "ms" to 5.0))
            )
        )
        assertFalse(lying.ok)
        assertEquals(
            listOf("db1", "db2"),
            DbRegistryContract.parseIdList(listOf(mapOf("id" to "db1"), "db2", 42.0))
        )
        assertEquals(emptyList<String>(), DbRegistryContract.parseIdList(null))
    }

    @Test
    fun scheduleTimeConvertsIstToUtcIsoAndBack() {
        val ist = ZoneId.of("Asia/Kolkata")
        val epochMs = LocalDateTime.of(2026, 12, 24, 15, 30).atZone(ist).toInstant().toEpochMilli()
        assertEquals("2026-12-24T10:00:00.000Z", DbRegistryContract.epochMsToIsoUtc(epochMs))
        val shown = DbRegistryContract.formatLocalTime("2026-12-24T10:00:00.000Z", ist)
        assertTrue(shown, shown.contains("24 Dec 2026"))
        assertTrue(shown, shown.contains("3:30"))
        assertEquals(epochMs, DbRegistryContract.isoToEpochMs("2026-12-24T10:00:00.000Z"))
        assertNull(DbRegistryContract.isoToEpochMs("not-a-date"))
    }
}
