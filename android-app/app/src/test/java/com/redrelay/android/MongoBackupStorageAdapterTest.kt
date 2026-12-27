package com.redrelay.android.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean

class MongoBackupStorageAdapterTest {

    @Test
    fun parsesStandardAndSrvUrisAndMasksCredentials() {
        val std = MongoUriParser.parse(
            "mongodb://alice:p%40ss%3Aw0rd@db1.example.org:27018,db2.example.org/mydb?tls=true&authSource=admin&replicaSet=rs0"
        )
        assertFalse(std.isSrv)
        assertEquals("alice", std.username)
        assertEquals("p@ss:w0rd", std.password)
        assertEquals(2, std.hosts.size)
        assertEquals("db1.example.org", std.hosts[0].host)
        assertEquals(27018, std.hosts[0].port)
        assertEquals(27017, std.hosts[1].port)
        assertEquals("mydb", std.database)
        assertEquals("admin", std.authSource)
        assertTrue(std.tls)
        assertEquals("rs0", std.replicaSet)
        assertEquals("db1.example.org:27018", std.maskedHost())
        assertEquals("mongodb://db1.example.org:27018/mydb", MongoUriParser.maskUri("mongodb://alice:secret@db1.example.org:27018/mydb"))

        val srv = MongoUriParser.parse("mongodb+srv://bob:SuperSecret@cluster0.abcde.mongodb.net/prod?retryWrites=true")
        assertTrue(srv.isSrv)
        assertTrue(srv.tls)
        assertEquals("bob", srv.username)
        assertEquals("SuperSecret", srv.password)
        assertEquals("prod", srv.database)
        assertEquals("cluster0.abcde.mongodb.net", srv.maskedHost())
        assertFalse(MongoUriParser.maskUri("mongodb+srv://bob:SuperSecret@cluster0.abcde.mongodb.net/prod").contains("SuperSecret"))

        // SRV hijack check
        assertTrue(DohMongoResolver.isAllowedSrvTarget("cluster0.abcde.mongodb.net", "shard-00.abcde.mongodb.net"))
        assertFalse(DohMongoResolver.isAllowedSrvTarget("cluster0.abcde.mongodb.net", "evil.attacker.com"))

        // Reject invalid schemes & fragments
        try { MongoUriParser.parse("http://example.com/db"); fail("Expected failure") } catch (_: IllegalArgumentException) {}
        try { MongoUriParser.parse("mongodb://example.com/db#frag"); fail("Expected failure") } catch (_: IllegalArgumentException) {}
        try { MongoUriParser.parse("mongodb+srv://a.example.org:27017/db"); fail("Expected failure") } catch (_: IllegalArgumentException) {}
    }

    @Test
    fun ssrfBlocksPrivateLoopbackCgnatAndIpv6MongoTargetsByDefault() = runBlocking {
        val blockedIps = listOf(
            "127.0.0.1", "10.0.0.5", "172.16.10.1", "192.168.1.5",
            "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"
        )
        for (ip in blockedIps) {
            val adapter = MongoBackupStorageAdapter(
                rawUri = "mongodb://internal.example.org:27017/redrelay",
                allowLocalTestMode = false,
                dnsResolver = { arrayOf(InetAddress.getByName(ip)) }
            )
            try {
                adapter.bulkWrite(
                    listOf(
                        BackupBulkOp.Upsert(
                            BackupDocument("u1", "nd1", 0, "k1", Base64.getEncoder().encodeToString("v".toByteArray()), 0L, null, 1L)
                        )
                    )
                )
                fail("Expected SSRF rejection for MongoDB IP: $ip")
            } catch (e: SecurityException) {
                assertTrue(e.message!!.contains("blocked private/reserved"))
            } finally {
                adapter.close()
            }
        }
    }

    @Test
    fun bsonCodecRoundTripsAllSupportedTypes() {
        val bin = byteArrayOf(0x00, 0x01, 0x7F, 0x80.toByte(), 0xFF.toByte())
        val input = linkedMapOf<String, Any?>(
            "str" to "hello-redrelay",
            "i32" to 42,
            "i64" to 9_000_000_000L,
            "dbl" to 3.14159,
            "boolT" to true,
            "boolF" to false,
            "nil" to null,
            "bin" to bin,
            "date" to BsonDate(1_700_000_123_456L),
            "sub" to linkedMapOf("nested" to "ok"),
            "arr" to listOf(0, 1, 2)
        )
        val encoded = BsonCodec.encodeDocument(input)
        val (decoded, nextOffset) = BsonCodec.decodeDocument(encoded, 0)
        assertEquals(encoded.size, nextOffset)
        assertEquals("hello-redrelay", decoded["str"])
        assertEquals(42, decoded["i32"])
        assertEquals(9_000_000_000L, decoded["i64"])
        assertEquals(3.14159, decoded["dbl"] as Double, 0.00001)
        assertEquals(true, decoded["boolT"])
        assertEquals(false, decoded["boolF"])
        assertNull(decoded["nil"])
        assertArrayEquals(bin, decoded["bin"] as ByteArray)
        assertEquals(BsonDate(1_700_000_123_456L), decoded["date"])
        assertEquals("ok", (decoded["sub"] as Map<*, *>)["nested"])
        assertEquals(listOf(0, 1, 2), decoded["arr"])
    }

    @Test
    fun opMsgLoopbackServerHandlesBatchedUpsertDeleteAndFind() = runBlocking {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val running = AtomicBoolean(true)
        val storedDocs = linkedMapOf<String, LinkedHashMap<String, Any?>>()
        val receivedCommands = mutableListOf<String>()

        val mockThread = Thread {
            while (running.get()) {
                val sock = try { server.accept() } catch (_: Exception) { break }
                try {
                    val inp = BufferedInputStream(sock.getInputStream())
                    val out = BufferedOutputStream(sock.getOutputStream())
                    while (running.get()) {
                        val cmd = try { MongoWireCodec.readOpMsgResponse(inp) } catch (_: Exception) { break }
                        val resp: Map<String, Any?> = when {
                            cmd.containsKey("hello") -> {
                                receivedCommands.add("hello")
                                linkedMapOf("ok" to 1.0, "isWritablePrimary" to true)
                            }
                            cmd.containsKey("update") -> {
                                receivedCommands.add("update")
                                val updates = cmd["updates"] as List<*>
                                for (uRaw in updates) {
                                    val u = uRaw as Map<*, *>
                                    val q = u["q"] as Map<*, *>
                                    val setDoc = (u["u"] as Map<*, *>)["\$set"] as Map<*, *>
                                    val k = "${q["ownerId"]}|${q["logicalNodeId"]}|${q["db"]}|${q["key"]}"
                                    val copy = LinkedHashMap<String, Any?>()
                                    for ((sk, sv) in setDoc) copy[sk.toString()] = sv
                                    storedDocs[k] = copy
                                }
                                linkedMapOf("ok" to 1.0, "n" to updates.size)
                            }
                            cmd.containsKey("delete") -> {
                                receivedCommands.add("delete")
                                val deletes = cmd["deletes"] as List<*>
                                for (dRaw in deletes) {
                                    val d = dRaw as Map<*, *>
                                    val q = d["q"] as Map<*, *>
                                    val limit = (d["limit"] as? Number)?.toInt() ?: 1
                                    if (limit == 0) {
                                        storedDocs.entries.removeIf {
                                            it.value["ownerId"] == q["ownerId"] &&
                                                it.value["logicalNodeId"] == q["logicalNodeId"] &&
                                                it.value["db"] == q["db"]
                                        }
                                    } else {
                                        storedDocs.remove("${q["ownerId"]}|${q["logicalNodeId"]}|${q["db"]}|${q["key"]}")
                                    }
                                }
                                linkedMapOf("ok" to 1.0, "n" to deletes.size)
                            }
                            cmd.containsKey("find") -> {
                                receivedCommands.add("find")
                                val f = cmd["filter"] as Map<*, *>
                                val dbsFilter = (f["db"] as? Map<*, *>)?.get("\$in") as? List<*>
                                val matched = storedDocs.values.filter {
                                    it["ownerId"] == f["ownerId"] &&
                                        it["logicalNodeId"] == f["logicalNodeId"] &&
                                        (dbsFilter == null || dbsFilter.contains(it["db"]))
                                }
                                linkedMapOf(
                                    "ok" to 1.0,
                                    "cursor" to linkedMapOf("id" to 0L, "firstBatch" to matched)
                                )
                            }
                            else -> linkedMapOf("ok" to 0.0, "errmsg" to "unknown command")
                        }
                        out.write(MongoWireCodec.encodeOpMsg(1, resp))
                        out.flush()
                    }
                } finally {
                    runCatching { sock.close() }
                }
            }
        }.apply { isDaemon = true; start() }

        val adapter = MongoBackupStorageAdapter(
            rawUri = "mongodb://127.0.0.1:$port/redrelay",
            allowLocalTestMode = true
        )
        try {
            val payload1 = Base64.getEncoder().encodeToString("RRD1:abc".toByteArray(Charsets.UTF_8))
            val payload2 = Base64.getEncoder().encodeToString("RRD1:xyz".toByteArray(Charsets.UTF_8))
            val futureExp = System.currentTimeMillis() + 60_000L

            // Batched upsert + delete
            adapter.bulkWrite(
                listOf(
                    BackupBulkOp.Upsert(BackupDocument("u1", "nd1", 0, "k1", payload1, 60_000L, futureExp, 100L)),
                    BackupBulkOp.Upsert(BackupDocument("u1", "nd1", 1, "k2", payload2, 0L, null, 200L)),
                    BackupBulkOp.Upsert(BackupDocument("u1", "nd1", 0, "k_del", payload1, 0L, null, 300L)),
                    BackupBulkOp.Delete("u1", "nd1", 0, "k_del")
                )
            )

            // Find back DB 0 and 1
            val found = adapter.find("u1", "nd1", listOf(0, 1))
            assertEquals(2, found.size)
            val k1 = found.first { it.key == "k1" }
            assertEquals(0, k1.db)
            assertEquals(payload1, k1.dumpBase64)
            assertEquals(futureExp, k1.expireAtMs)
            val k2 = found.first { it.key == "k2" }
            assertEquals(1, k2.db)
            assertEquals(payload2, k2.dumpBase64)
            assertNull(k2.expireAtMs)

            // Flush DB 1
            adapter.bulkWrite(listOf(BackupBulkOp.DeleteDb("u1", "nd1", 1)))
            val afterFlush = adapter.find("u1", "nd1", listOf(0, 1))
            assertEquals(1, afterFlush.size)
            assertEquals("k1", afterFlush[0].key)

            assertTrue(receivedCommands.containsAll(listOf("hello", "update", "delete", "find")))
        } finally {
            running.set(false)
            adapter.close()
            server.close()
            mockThread.join(1000)
        }
    }

    @Test
    fun scramSha256EscapesUsernameAndRejectsTamperedNonce() {
        assertEquals("a=3Db=2Cc", ScramSha256.escapeUsername("a=b,c"))
        val nonce = ScramSha256.generateClientNonce()
        val (bare, full) = ScramSha256.clientFirstMessage("user,1=x", nonce)
        assertEquals("n,,$bare", full)
        assertTrue(bare.startsWith("n=user=2C1=3Dx,r="))

        try {
            ScramSha256.computeClientFinal(
                password = "secret",
                clientFirstBare = bare,
                clientNonce = nonce,
                serverFirstMsg = "r=WRONG_PREFIX_NONCE,s=AAAA,i=4096"
            )
            fail("Expected nonce mismatch failure")
        } catch (e: Exception) {
            assertTrue(e.message!!.contains("nonce"))
        }
    }

    @Test
    fun backupWorkerDefaultAdapterUsesMongoBackupStorageAdapterAndTripsCircuitBreakerGracefully() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val bridge = object : RedisDumpRestoreBridge {
                override suspend fun dumpKey(db: Int, key: String) = "RRD1:test".toByteArray() to -1L
                override suspend fun restoreKey(db: Int, key: String, ttlMs: Long, dumpBytes: ByteArray) = true
            }
            val worker = BackupWorker(
                scope = scope,
                redisBridge = bridge,
                flushIntervalMs = 60_000L,
                failureThreshold = 3,
                circuitCooldownMs = 30_000L
            )
            // Using loopback IP without allowLocalTestMode -> SSRF rejects and trips circuit breaker cleanly!
            worker.applyConfig(true, "mongodb://127.0.0.1:27017/redrelay", "u1", "nd_default")
            worker.markDirty(0, "k1")
            assertFalse(worker.flush().flushed)
            assertFalse(worker.flush().flushed)
            assertFalse(worker.flush().flushed)
            assertEquals("open", worker.circuitState)
            worker.stop()
        } finally {
            scope.cancel()
        }
    }
}
