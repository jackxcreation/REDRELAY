package com.redrelay.android.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupWorkerTest {

    private class FakeRedisBridge : RedisDumpRestoreBridge {
        val store = linkedMapOf<Pair<Int, String>, Pair<String, Long>>()

        override suspend fun dumpKey(db: Int, key: String): Pair<ByteArray?, Long> {
            val entry = store[db to key] ?: return null to -2L
            return entry.first.toByteArray(Charsets.UTF_8) to entry.second
        }

        override suspend fun restoreKey(db: Int, key: String, ttlMs: Long, dumpBytes: ByteArray): Boolean {
            store[db to key] = String(dumpBytes, Charsets.UTF_8) to (if (ttlMs > 0L) ttlMs else -1L)
            return true
        }
    }

    private class FakeStorageAdapter : BackupStorageAdapter {
        val docs = linkedMapOf<String, BackupDocument>()
        val bulkCalls = mutableListOf<List<BackupBulkOp>>()

        private fun k(owner: String, node: String, db: Int, key: String) = "$owner|$node|$db|$key"

        override suspend fun bulkWrite(ops: List<BackupBulkOp>) {
            bulkCalls.add(ops)
            for (op in ops) {
                when (op) {
                    is BackupBulkOp.Upsert -> {
                        val d = op.document
                        docs[k(d.ownerId, d.logicalNodeId, d.db, d.key)] = d
                    }
                    is BackupBulkOp.Delete -> docs.remove(k(op.ownerId, op.logicalNodeId, op.db, op.key))
                    is BackupBulkOp.DeleteDb -> docs.entries.removeIf {
                        it.value.ownerId == op.ownerId && it.value.logicalNodeId == op.logicalNodeId && it.value.db == op.db
                    }
                }
            }
        }

        override suspend fun find(ownerId: String, logicalNodeId: String, dbs: List<Int>?): List<BackupDocument> {
            return docs.values.filter {
                it.ownerId == ownerId && it.logicalNodeId == logicalNodeId && (dbs == null || it.db in dbs)
            }
        }
    }

    @Test
    fun coalesces50RapidWritesIntoOneBulkWriteAndRoundTripsRestore() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            var now = 1_700_000_000_000L
            val srcBridge = FakeRedisBridge()
            val dstBridge = FakeRedisBridge()
            val adapter = FakeStorageAdapter()

            val worker = BackupWorker(
                scope = scope,
                redisBridge = srcBridge,
                adapterFactory = { adapter },
                flushIntervalMs = 60_000L,
                batchSize = 100,
                clockMs = { now }
            )

            // Disabled: zero-overhead no-op
            worker.markDirty(0, "ignored")
            assertEquals(0, worker.getPendingDirtyCount())

            worker.applyConfig(enabled = true, uri = "mongodb://mock/test", owner = "u1", nodeId = "nd_android")

            for (i in 1..50) {
                srcBridge.store[0 to "hot:counter"] = "v$i" to 60_000L
                worker.markDirty(0, "hot:counter")
            }
            assertEquals(1, worker.getPendingDirtyCount())

            val flushed = worker.flush()
            assertTrue(flushed.flushed)
            assertEquals(1, flushed.ops)
            assertEquals(1, flushed.upserts)
            assertEquals(1, adapter.bulkCalls.size)
            assertEquals(1, adapter.bulkCalls[0].size)

            // Add an expired doc to verify restore skips it
            adapter.docs["u1|nd_android|0|expired"] = BackupDocument(
                ownerId = "u1",
                logicalNodeId = "nd_android",
                db = 0,
                key = "expired",
                dumpBase64 = java.util.Base64.getEncoder().encodeToString("old".toByteArray()),
                pttlMs = 100L,
                expireAtMs = now - 5_000L,
                updatedAtMs = now - 10_000L
            )

            now += 10_000L
            val dstWorker = BackupWorker(
                scope = scope,
                redisBridge = dstBridge,
                adapterFactory = { adapter },
                flushIntervalMs = 60_000L,
                clockMs = { now }
            )
            dstWorker.applyConfig(enabled = true, uri = "mongodb://mock/test", owner = "u1", nodeId = "nd_android")
            val restored = dstWorker.restoreFromBackup("u1", "nd_android", listOf(0))
            assertTrue(restored.ok)
            assertEquals(1, restored.restoredKeys)
            assertEquals(1, restored.skippedExpired)
            assertEquals("v50", dstBridge.store[0 to "hot:counter"]?.first)
            assertEquals(50_000L, dstBridge.store[0 to "hot:counter"]?.second)
            assertFalse(dstBridge.store.containsKey(0 to "expired"))

            worker.stop()
            dstWorker.stop()
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun circuitBreakerOpensAfter3FailuresAndDropsGracefullyDuringCooldown() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            var now = 1_700_000_000_000L
            var attempts = 0
            val bridge = FakeRedisBridge()
            bridge.store[0 to "k1"] = "val" to -1L

            val worker = BackupWorker(
                scope = scope,
                redisBridge = bridge,
                adapterFactory = {
                    attempts++
                    throw RuntimeException("MongoDB unreachable")
                },
                flushIntervalMs = 60_000L,
                failureThreshold = 3,
                circuitCooldownMs = 30_000L,
                clockMs = { now }
            )
            worker.applyConfig(enabled = true, uri = "mongodb://down/test", owner = "u1", nodeId = "nd_cb")
            worker.markDirty(0, "k1")

            assertFalse(worker.flush().flushed)
            assertEquals("closed", worker.circuitState)
            assertFalse(worker.flush().flushed)
            assertEquals("closed", worker.circuitState)
            assertFalse(worker.flush().flushed)
            assertEquals("open", worker.circuitState)
            assertEquals(3, attempts)

            // During cooldown, flush skips immediately without touching MongoDB
            val dropped = worker.flush()
            assertTrue(dropped.skipped)
            assertEquals("circuit_open", dropped.reason)
            assertEquals(3, attempts)
            assertEquals(1L, worker.circuitDrops.get())

            // After cooldown elapses, circuit transitions to half_open and retries once
            now += 31_000L
            worker.flush()
            assertEquals(4, attempts)
            assertEquals("open", worker.circuitState)

            worker.stop()
        } finally {
            scope.cancel()
        }
    }
}
