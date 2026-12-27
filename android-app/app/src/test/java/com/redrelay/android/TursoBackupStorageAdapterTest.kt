package com.redrelay.android.core

import com.google.gson.Gson
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress

class TursoBackupStorageAdapterTest {

    private val gson = Gson()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    @Test
    fun normalizesLibsqlUrlAndBlocksInvalidOrSsrfTargets() = runBlocking {
        assertEquals("https://demo-org.turso.io", TursoBackupStorageAdapter.normalizeUrl("libsql://demo-org.turso.io/"))
        assertEquals("https://demo-org.turso.io", TursoBackupStorageAdapter.normalizeUrl("https://demo-org.turso.io"))

        val badUrls = listOf(
            "http://demo-org.turso.io",
            "https://evil.example.org",
            "https://user:pass@demo-org.turso.io",
            "https://demo-org.turso.io?a=1"
        )
        for (u in badUrls) {
            try {
                TursoBackupStorageAdapter.normalizeUrl(u)
                fail("Expected URL rejection: $u")
            } catch (_: IllegalArgumentException) {}
        }

        val blockedIps = listOf("127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "fe80::1")
        for (ip in blockedIps) {
            val adapter = TursoBackupStorageAdapter(
                rawTursoUrl = "https://demo-org.turso.io",
                authToken = "tok_test",
                allowLocalTestMode = false,
                dnsResolver = { arrayOf(InetAddress.getByName(ip)) }
            )
            try {
                adapter.bulkWrite(listOf(BackupBulkOp.Delete("u1", "nd1", 0, "k1")))
                fail("Expected SSRF rejection for IP: $ip")
            } catch (e: SecurityException) {
                assertTrue(e.message!!.contains("blocked private/reserved"))
            }
        }
    }

    @Test
    fun batchesUpsertsAndDeletesIntoSinglePipelineAndParsesRestoreRows() = runBlocking {
        val capturedUrls = mutableListOf<String>()
        val capturedAuth = mutableListOf<String>()
        val capturedBodies = mutableListOf<String>()

        val interceptor = Interceptor { chain ->
            val req = chain.request()
            capturedUrls.add(req.url.toString())
            capturedAuth.add(req.header("Authorization").orEmpty())
            val buf = Buffer()
            req.body?.writeTo(buf)
            val bodyStr = buf.readUtf8()
            capturedBodies.add(bodyStr)

            val parsed = gson.fromJson(bodyStr, Map::class.java)
            val reqList = parsed["requests"] as List<*>
            val isSelect = reqList.any {
                val r = it as? Map<*, *>
                val stmt = r?.get("stmt") as? Map<*, *>
                stmt?.get("sql")?.toString()?.startsWith("SELECT") == true
            }

            val respJson = if (isSelect) {
                gson.toJson(
                    mapOf(
                        "results" to listOf(
                            mapOf(
                                "type" to "ok",
                                "response" to mapOf(
                                    "type" to "execute",
                                    "result" to mapOf(
                                        "cols" to listOf(
                                            mapOf("name" to "db"),
                                            mapOf("name" to "key"),
                                            mapOf("name" to "dump_b64"),
                                            mapOf("name" to "expire_at"),
                                            mapOf("name" to "updated_at")
                                        ),
                                        "rows" to listOf(
                                            listOf(
                                                mapOf("type" to "integer", "value" to "0"),
                                                mapOf("type" to "text", "value" to "k1"),
                                                mapOf("type" to "text", "value" to "UlJEMTphYmM="),
                                                mapOf("type" to "integer", "value" to "1900000000000"),
                                                mapOf("type" to "integer", "value" to "1700000000000")
                                            ),
                                            listOf(
                                                mapOf("type" to "integer", "value" to "1"),
                                                mapOf("type" to "text", "value" to "k2"),
                                                mapOf("type" to "text", "value" to "UlJEMTpheXo="),
                                                mapOf("type" to "null"),
                                                mapOf("type" to "integer", "value" to "1700000000001")
                                            )
                                        )
                                    )
                                )
                            ),
                            mapOf("type" to "ok", "response" to mapOf("type" to "close"))
                        )
                    )
                )
            } else {
                gson.toJson(
                    mapOf(
                        "results" to reqList.map { mapOf("type" to "ok", "response" to mapOf("type" to "execute")) }
                    )
                )
            }

            Response.Builder()
                .request(req)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .body(respJson.toResponseBody(jsonMedia))
                .build()
        }

        val fakeClient = OkHttpClient.Builder().addInterceptor(interceptor).build()
        val adapter = TursoBackupStorageAdapter(
            rawTursoUrl = "libsql://redrelay-app-org.turso.io",
            authToken = "tok_secret_android",
            allowLocalTestMode = false,
            dnsResolver = { arrayOf(InetAddress.getByName("93.184.216.34")) },
            httpClientOverride = fakeClient
        )

        // Single /v2/pipeline call must carry CREATE TABLE + 2 upserts + 1 delete + 1 deleteDb + close
        adapter.bulkWrite(
            listOf(
                BackupBulkOp.Upsert(BackupDocument("u1", "nd1", 0, "k1", "UlJEMTphYmM=", 5000L, 1900000000000L, 1700000000000L)),
                BackupBulkOp.Upsert(BackupDocument("u1", "nd1", 1, "k2", "UlJEMTpheXo=", 0L, null, 1700000000001L)),
                BackupBulkOp.Delete("u1", "nd1", 0, "k_del"),
                BackupBulkOp.DeleteDb("u1", "nd1", 2)
            )
        )
        assertEquals(1, capturedUrls.size)
        assertEquals("https://redrelay-app-org.turso.io/v2/pipeline", capturedUrls[0])
        assertEquals("Bearer tok_secret_android", capturedAuth[0])
        val firstPayload = gson.fromJson(capturedBodies[0], Map::class.java)
        val firstReqs = firstPayload["requests"] as List<*>
        assertEquals(6, firstReqs.size) // CREATE + 4 ops + close

        // Subsequent find() skips CREATE TABLE since tableReady=true
        val docs = adapter.find("u1", "nd1", listOf(0, 1))
        assertEquals(2, capturedUrls.size)
        assertEquals(2, docs.size)
        assertEquals(0, docs[0].db)
        assertEquals("k1", docs[0].key)
        assertEquals("UlJEMTphYmM=", docs[0].dumpBase64)
        assertEquals(1900000000000L, docs[0].expireAtMs)
        assertEquals(1, docs[1].db)
        assertEquals("k2", docs[1].key)
        assertNull(docs[1].expireAtMs)
        val secondPayload = gson.fromJson(capturedBodies[1], Map::class.java)
        assertEquals(2, (secondPayload["requests"] as List<*>).size) // SELECT + close
    }
}
