package com.redrelay.android.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class BackupDocument(
    val ownerId: String,
    val logicalNodeId: String,
    val db: Int,
    val key: String,
    val dumpBase64: String,
    val pttlMs: Long,
    val expireAtMs: Long?,
    val updatedAtMs: Long
)

sealed class BackupBulkOp {
    data class Upsert(val document: BackupDocument) : BackupBulkOp()
    data class Delete(val ownerId: String, val logicalNodeId: String, val db: Int, val key: String) : BackupBulkOp()
    data class DeleteDb(val ownerId: String, val logicalNodeId: String, val db: Int) : BackupBulkOp()
}

data class BackupFlushResult(
    val flushed: Boolean,
    val skipped: Boolean = false,
    val reason: String? = null,
    val ops: Int = 0,
    val upserts: Int = 0,
    val deletes: Int = 0,
    val circuitState: String? = null
)

data class BackupRestoreResult(
    val ok: Boolean,
    val skipped: Boolean = false,
    val reason: String? = null,
    val restoredKeys: Int = 0,
    val skippedExpired: Int = 0,
    val failedKeys: Int = 0,
    val dbs: List<Int> = emptyList(),
    val circuitState: String? = null
)

/**
 * Android-safe pluggable storage adapter (avoids desktop-only javax.naming / JNDI crashes
 * from standard desktop MongoDB Java drivers and allows full offline JVM unit testing).
 */
interface BackupStorageAdapter {
    suspend fun bulkWrite(ops: List<BackupBulkOp>)
    suspend fun find(ownerId: String, logicalNodeId: String, dbs: List<Int>?): List<BackupDocument>
    fun close() {}
}

/**
 * Bridge into EmbeddedRedisServer / RedisManager for DUMP, PTTL, and RESTORE.
 */
interface RedisDumpRestoreBridge {
    suspend fun dumpKey(db: Int, key: String): Pair<ByteArray?, Long>
    suspend fun restoreKey(db: Int, key: String, ttlMs: Long, dumpBytes: ByteArray): Boolean
}

class BackupWorker(
    private val scope: CoroutineScope,
    private val redisBridge: RedisDumpRestoreBridge,
    private val auditLogger: AuditLogger? = null,
    private val adapterFactory: suspend (uri: String) -> BackupStorageAdapter = { uri ->
        MongoBackupStorageAdapter(uri)
    },
    private val flushIntervalMs: Long = DEFAULT_FLUSH_INTERVAL_MS,
    private val batchSize: Int = DEFAULT_BATCH_SIZE,
    private val failureThreshold: Int = DEFAULT_FAILURE_THRESHOLD,
    private val circuitCooldownMs: Long = DEFAULT_CIRCUIT_COOLDOWN_MS,
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    companion object {
        const val DEFAULT_FLUSH_INTERVAL_MS = 5_000L
        const val DEFAULT_BATCH_SIZE = 100
        const val DEFAULT_FAILURE_THRESHOLD = 3
        const val DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000L
        const val MAX_PENDING_KEYS = 10_000
    }

    @Volatile private var backupEnabled: Boolean = false
    @Volatile private var backupProvider: String = "none"
    @Volatile private var byoMongoUri: String? = null
    @Volatile private var tursoUrl: String? = null
    @Volatile private var tursoAuthToken: String? = null
    @Volatile private var ownerId: String = ""
    @Volatile private var logicalNodeId: String = ""

    @Volatile private var adapter: BackupStorageAdapter? = null
    @Volatile private var connectedKey: String? = null

    private val queueLock = Any()
    private val dirtyKeys = LinkedHashMap<String, Pair<Int, String>>()
    private val deletedKeys = LinkedHashMap<String, Pair<Int, String>>()
    private val flushedDbs = LinkedHashSet<Int>()

    private var flushTimerJob: Job? = null
    private val flushInFlight = AtomicBoolean(false)
    private val immediateScheduled = AtomicBoolean(false)

    // Circuit breaker state (threshold 3, 30s cooldown) so unreachable MongoDB never blocks Redis or drains battery.
    private val circuitLock = Any()
    @Volatile var circuitState: String = "closed"
        private set
    @Volatile private var consecutiveFailures: Int = 0
    @Volatile private var openUntilMs: Long = 0L
    @Volatile private var lastError: String = ""

    val markedDirtyCount = AtomicLong(0)
    val markedDeletedCount = AtomicLong(0)
    val flushCount = AtomicLong(0)
    val bulkWriteCalls = AtomicLong(0)
    val upsertedOps = AtomicLong(0)
    val deletedOps = AtomicLong(0)
    val restoredKeysTotal = AtomicLong(0)
    val circuitDrops = AtomicLong(0)
    val errorsCount = AtomicLong(0)

    fun isEnabled(): Boolean {
        if (!backupEnabled) return false
        return if (backupProvider == "turso") {
            !tursoUrl.isNullOrBlank() && !tursoAuthToken.isNullOrBlank()
        } else {
            backupProvider == "mongodb" && !byoMongoUri.isNullOrBlank()
        }
    }

    fun getProvider(): String = backupProvider

    fun getPendingDirtyCount(): Int = synchronized(queueLock) { dirtyKeys.size }
    fun getPendingDeletedCount(): Int = synchronized(queueLock) { deletedKeys.size }

    private fun keyId(db: Int, key: String): String = "$db\u0000$key"

    fun applyConfig(
        enabled: Boolean,
        uri: String?,
        owner: String? = null,
        nodeId: String? = null,
        provider: String? = null,
        tursoEndpointUrl: String? = null,
        tursoToken: String? = null
    ): Boolean {
        if (!owner.isNullOrBlank()) ownerId = owner
        if (!nodeId.isNullOrBlank()) logicalNodeId = nodeId

        val cleanMongoUri = uri?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTursoUrl = tursoEndpointUrl?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTursoToken = tursoToken?.trim()?.takeIf { it.isNotEmpty() }
        val rawProvider = provider?.trim()?.lowercase().orEmpty()
        val resolvedProvider = when {
            rawProvider in setOf("none", "mongodb", "turso") -> rawProvider
            cleanTursoUrl != null && cleanTursoToken != null -> "turso"
            cleanMongoUri != null -> "mongodb"
            else -> "none"
        }

        val hasValidCreds = when (resolvedProvider) {
            "turso" -> cleanTursoUrl != null && cleanTursoToken != null
            "mongodb" -> cleanMongoUri != null
            else -> false
        }

        if (!enabled || !hasValidCreds) {
            backupEnabled = false
            backupProvider = "none"
            byoMongoUri = null
            tursoUrl = null
            tursoAuthToken = null
            synchronized(queueLock) {
                dirtyKeys.clear()
                deletedKeys.clear()
                flushedDbs.clear()
            }
            stopTimer()
            closeAdapter()
            return false
        }

        val nextKey = if (resolvedProvider == "turso") "turso|$cleanTursoUrl|$cleanTursoToken" else "mongodb|$cleanMongoUri"
        val changed = connectedKey != null && connectedKey != nextKey
        backupEnabled = true
        backupProvider = resolvedProvider
        if (resolvedProvider == "turso") {
            byoMongoUri = null
            tursoUrl = cleanTursoUrl
            tursoAuthToken = cleanTursoToken
        } else {
            byoMongoUri = cleanMongoUri
            tursoUrl = null
            tursoAuthToken = null
        }
        if (changed) {
            closeAdapter()
            resetCircuit()
        }
        startTimer()
        // Never log credentials (byoMongoUri / tursoAuthToken)!
        auditLogger?.write("[BACKUP_WORKER] BYO async backup enabled (provider=$resolvedProvider node=${logicalNodeId.ifBlank { "android" }})")
        return true
    }

    private fun startTimer() {
        if (flushTimerJob?.isActive == true) return
        flushTimerJob = scope.launch(Dispatchers.IO) {
            while (isActive && isEnabled()) {
                delay(flushIntervalMs.coerceAtLeast(50L))
                if (isEnabled()) runCatching { flush() }
            }
        }
    }

    private fun stopTimer() {
        flushTimerJob?.cancel()
        flushTimerJob = null
    }

    private fun closeAdapter() {
        val prev = adapter
        adapter = null
        connectedKey = null
        if (prev != null) runCatching { prev.close() }
    }

    private fun isCircuitOpen(): Boolean = synchronized(circuitLock) {
        if (circuitState == "open") {
            if (clockMs() >= openUntilMs) {
                circuitState = "half_open"
                false
            } else {
                true
            }
        } else {
            false
        }
    }

    private fun recordSuccess() = synchronized(circuitLock) {
        consecutiveFailures = 0
        circuitState = "closed"
        openUntilMs = 0L
        lastError = ""
    }

    private fun recordFailure(err: Throwable) = synchronized(circuitLock) {
        errorsCount.incrementAndGet()
        consecutiveFailures++
        lastError = (err.message ?: err.javaClass.simpleName).take(160)
        if (consecutiveFailures >= failureThreshold) {
            circuitState = "open"
            openUntilMs = clockMs() + circuitCooldownMs
            adapter = null
        }
    }

    private fun resetCircuit() = synchronized(circuitLock) {
        consecutiveFailures = 0
        circuitState = "closed"
        openUntilMs = 0L
        lastError = ""
    }

    private suspend fun getAdapter(): BackupStorageAdapter? {
        if (!backupEnabled) return null
        val curKey = when (backupProvider) {
            "turso" -> {
                val u = tursoUrl ?: return null
                val t = tursoAuthToken ?: return null
                "turso|$u|$t"
            }
            "mongodb" -> {
                val u = byoMongoUri ?: return null
                "mongodb|$u"
            }
            else -> return null
        }
        val cur = adapter
        if (cur != null && connectedKey == curKey) return cur
        val created: BackupStorageAdapter = if (backupProvider == "turso") {
            TursoBackupStorageAdapter(tursoUrl!!, tursoAuthToken!!)
        } else {
            adapterFactory(byoMongoUri!!)
        }
        adapter = created
        connectedKey = curKey
        return created
    }

    fun markDirty(db: Int, key: String) {
        if (!isEnabled()) return
        if (key.isEmpty() || key.startsWith("__rr_bop:") || key.startsWith("__rr_internal:")) return
        val id = keyId(db, key)
        val shouldFlushNow = synchronized(queueLock) {
            deletedKeys.remove(id)
            if (!dirtyKeys.containsKey(id) && dirtyKeys.size >= MAX_PENDING_KEYS) {
                val oldest = dirtyKeys.keys.firstOrNull()
                if (oldest != null) dirtyKeys.remove(oldest)
            }
            dirtyKeys[id] = db to key
            dirtyKeys.size >= batchSize
        }
        markedDirtyCount.incrementAndGet()
        if (shouldFlushNow && immediateScheduled.compareAndSet(false, true)) {
            scope.launch(Dispatchers.IO) {
                try {
                    flush()
                } finally {
                    immediateScheduled.set(false)
                }
            }
        }
    }

    fun markDeleted(db: Int, key: String) {
        if (!isEnabled()) return
        if (key.isEmpty() || key.startsWith("__rr_bop:") || key.startsWith("__rr_internal:")) return
        val id = keyId(db, key)
        synchronized(queueLock) {
            dirtyKeys.remove(id)
            if (!deletedKeys.containsKey(id) && deletedKeys.size >= MAX_PENDING_KEYS) {
                val oldest = deletedKeys.keys.firstOrNull()
                if (oldest != null) deletedKeys.remove(oldest)
            }
            deletedKeys[id] = db to key
        }
        markedDeletedCount.incrementAndGet()
    }

    fun markFlushDb(db: Int) {
        if (!isEnabled()) return
        synchronized(queueLock) {
            dirtyKeys.entries.removeIf { it.value.first == db }
            deletedKeys.entries.removeIf { it.value.first == db }
            flushedDbs.add(db)
        }
    }

    suspend fun flush(): BackupFlushResult {
        if (!isEnabled()) return BackupFlushResult(flushed = false, skipped = true, reason = "disabled")
        if (!flushInFlight.compareAndSet(false, true)) {
            return BackupFlushResult(flushed = false, skipped = true, reason = "in_flight")
        }
        val dirtyBatch: List<Pair<Int, String>>
        val deletedBatch: List<Pair<Int, String>>
        val flushedBatch: List<Int>
        synchronized(queueLock) {
            if (dirtyKeys.isEmpty() && deletedKeys.isEmpty() && flushedDbs.isEmpty()) {
                flushInFlight.set(false)
                return BackupFlushResult(flushed = false, skipped = true, reason = "empty")
            }
            if (isCircuitOpen()) {
                circuitDrops.incrementAndGet()
                flushInFlight.set(false)
                return BackupFlushResult(flushed = false, skipped = true, reason = "circuit_open", circuitState = circuitState)
            }
            dirtyBatch = dirtyKeys.values.toList()
            deletedBatch = deletedKeys.values.toList()
            flushedBatch = flushedDbs.toList()
            dirtyKeys.clear()
            deletedKeys.clear()
            flushedDbs.clear()
        }

        return try {
            val target = getAdapter() ?: return BackupFlushResult(flushed = false, skipped = true, reason = "no_adapter")
            val ops = ArrayList<BackupBulkOp>(dirtyBatch.size + deletedBatch.size + flushedBatch.size)
            var upserts = 0
            var deletes = 0
            val now = clockMs()

            for (dbNum in flushedBatch) {
                ops.add(BackupBulkOp.DeleteDb(ownerId, logicalNodeId, dbNum))
                deletes++
            }
            for ((dbNum, key) in deletedBatch) {
                ops.add(BackupBulkOp.Delete(ownerId, logicalNodeId, dbNum, key))
                deletes++
            }
            for ((dbNum, key) in dirtyBatch) {
                val (dumpBytes, pttl) = try {
                    redisBridge.dumpKey(dbNum, key)
                } catch (_: Exception) {
                    continue
                }
                if (dumpBytes == null) {
                    ops.add(BackupBulkOp.Delete(ownerId, logicalNodeId, dbNum, key))
                    deletes++
                    continue
                }
                val safePttl = if (pttl > 0L) pttl else 0L
                val expireAtMs = if (safePttl > 0L) now + safePttl else null
                val doc = BackupDocument(
                    ownerId = ownerId,
                    logicalNodeId = logicalNodeId,
                    db = dbNum,
                    key = key,
                    dumpBase64 = Base64.getEncoder().encodeToString(dumpBytes),
                    pttlMs = safePttl,
                    expireAtMs = expireAtMs,
                    updatedAtMs = now
                )
                ops.add(BackupBulkOp.Upsert(doc))
                upserts++
            }

            if (ops.isEmpty()) {
                return BackupFlushResult(flushed = true, ops = 0, upserts = 0, deletes = 0)
            }

            target.bulkWrite(ops)
            recordSuccess()
            flushCount.incrementAndGet()
            bulkWriteCalls.incrementAndGet()
            upsertedOps.addAndGet(upserts.toLong())
            deletedOps.addAndGet(deletes.toLong())
            BackupFlushResult(flushed = true, ops = ops.size, upserts = upserts, deletes = deletes, circuitState = circuitState)
        } catch (err: Throwable) {
            recordFailure(err)
            // Bounded requeue so transient errors don't silently drop recent dirty keys.
            synchronized(queueLock) {
                for (item in dirtyBatch) {
                    val id = keyId(item.first, item.second)
                    if (!dirtyKeys.containsKey(id) && !deletedKeys.containsKey(id) && dirtyKeys.size < MAX_PENDING_KEYS) {
                        dirtyKeys[id] = item
                    }
                }
                for (item in deletedBatch) {
                    val id = keyId(item.first, item.second)
                    if (!deletedKeys.containsKey(id) && !dirtyKeys.containsKey(id) && deletedKeys.size < MAX_PENDING_KEYS) {
                        deletedKeys[id] = item
                    }
                }
            }
            BackupFlushResult(flushed = false, reason = lastError, circuitState = circuitState)
        } finally {
            flushInFlight.set(false)
        }
    }

    suspend fun restoreFromBackup(
        requestedOwnerId: String? = null,
        requestedLogicalNodeId: String? = null,
        dbs: List<Int>? = null
    ): BackupRestoreResult {
        if (!isEnabled()) {
            return BackupRestoreResult(ok = false, skipped = true, reason = "backup_disabled")
        }
        if (isCircuitOpen()) {
            circuitDrops.incrementAndGet()
            return BackupRestoreResult(ok = false, skipped = true, reason = "circuit_open", circuitState = circuitState)
        }

        val effOwner = requestedOwnerId?.takeIf { it.isNotBlank() } ?: ownerId
        val effNode = requestedLogicalNodeId?.takeIf { it.isNotBlank() } ?: logicalNodeId
        val cleanDbs = dbs?.filter { it in 0..31 }?.takeIf { it.isNotEmpty() }

        return try {
            val target = getAdapter() ?: return BackupRestoreResult(ok = false, reason = "no_adapter")
            val docs = target.find(effOwner, effNode, cleanDbs)
            val now = clockMs()
            var restored = 0
            var skippedExpired = 0
            var failed = 0
            val touchedDbs = LinkedHashSet<Int>()

            for (doc in docs) {
                val ttlMs = when {
                    doc.expireAtMs != null -> {
                        val rem = doc.expireAtMs - now
                        if (rem <= 0L) {
                            skippedExpired++
                            continue
                        }
                        rem.coerceAtLeast(1L)
                    }
                    doc.pttlMs > 0L -> doc.pttlMs
                    else -> 0L
                }
                val bytes = try {
                    Base64.getDecoder().decode(doc.dumpBase64)
                } catch (_: Exception) {
                    failed++
                    continue
                }
                val ok = try {
                    redisBridge.restoreKey(doc.db, doc.key, ttlMs, bytes)
                } catch (_: Exception) {
                    false
                }
                if (ok) {
                    restored++
                    touchedDbs.add(doc.db)
                } else {
                    failed++
                }
            }
            recordSuccess()
            restoredKeysTotal.addAndGet(restored.toLong())
            BackupRestoreResult(
                ok = true,
                restoredKeys = restored,
                skippedExpired = skippedExpired,
                failedKeys = failed,
                dbs = touchedDbs.toList().sorted(),
                circuitState = circuitState
            )
        } catch (err: Throwable) {
            recordFailure(err)
            BackupRestoreResult(ok = false, reason = lastError, circuitState = circuitState)
        }
    }

    fun getStats(): Map<String, Any?> = mapOf(
        "enabled" to isEnabled(),
        "pendingDirty" to getPendingDirtyCount(),
        "pendingDeleted" to getPendingDeletedCount(),
        "circuitState" to circuitState,
        "consecutiveFailures" to consecutiveFailures,
        "markedDirty" to markedDirtyCount.get(),
        "markedDeleted" to markedDeletedCount.get(),
        "flushCount" to flushCount.get(),
        "bulkWriteCalls" to bulkWriteCalls.get(),
        "upsertedOps" to upsertedOps.get(),
        "deletedOps" to deletedOps.get(),
        "restoredKeys" to restoredKeysTotal.get(),
        "circuitDrops" to circuitDrops.get(),
        "errors" to errorsCount.get()
    )

    fun stop() {
        stopTimer()
        closeAdapter()
    }
}
