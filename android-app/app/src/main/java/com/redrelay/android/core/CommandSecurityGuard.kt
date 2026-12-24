package com.redrelay.android.core

import kotlinx.coroutines.sync.Semaphore
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class GuardException(
    message: String,
    val statusCode: Int = 500,
    val errCode: String? = null
) : RuntimeException(message)

object CommandSecurityGuard {

    val READ_CMDS = setOf(
        "GET", "MGET", "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN",
        "LRANGE", "LLEN", "LINDEX", "SMEMBERS", "SISMEMBER", "SCARD",
        "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE",
        "EXISTS", "TTL", "PTTL", "TYPE", "STRLEN", "SCAN", "HSCAN", "SSCAN", "ZSCAN", "PUBSUB",
        "PING", "DBSIZE", "ECHO"
    )

    val WRITE_CMDS = setOf(
        "SET", "SETEX", "PSETEX", "SETNX", "MSET", "MSETNX", "HSET", "HMSET", "HSETNX",
        "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PERSIST",
        "LPUSH", "RPUSH", "LSET", "LTRIM", "SADD", "ZADD", "ZINCRBY", "APPEND", "RENAME", "RENAMENX",
        "GETSET", "GETDEL", "SETRANGE", "COPY", "HINCRBY", "HINCRBYFLOAT", "PFADD", "XADD",
        "PUBLISH", "LMOVE", "BLMOVE"
    )

    val DELETE_CMDS = setOf(
        "DEL", "UNLINK", "HDEL", "LPOP", "RPOP", "BLPOP", "BRPOP", "LREM", "SREM", "SPOP",
        "ZREM", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "XDEL"
    )

    val DENIED_CMDS = setOf(
        "FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "EVAL", "EVALSHA", "SCRIPT",
        "DEBUG", "CLIENT", "ACL", "SLAVEOF", "REPLICAOF", "SAVE", "BGSAVE",
        "BGREWRITEAOF", "MIGRATE", "MODULE", "RESTORE", "SWAPDB", "KEYS"
    )

    val CLI_EXTRA_ALLOWED = setOf(
        "INFO", "SLOWLOG", "TIME", "MEMORY", "OBJECT", "RANDOMKEY", "LASTSAVE"
    )

    private val RESERVED_KEY_PREFIXES = listOf("__rr_bop:")

    fun isCommandAllowed(cmdUpper: String, role: String = "readwrite", isConsoleCli: Boolean = false): Boolean {
        if (isConsoleCli && cmdUpper in CLI_EXTRA_ALLOWED) return true
        if (cmdUpper in DENIED_CMDS) return false
        if (cmdUpper in READ_CMDS) return true
        if (role.equals("readonly", ignoreCase = true)) return false
        return cmdUpper in WRITE_CMDS || cmdUpper in DELETE_CMDS
    }

    fun isWriteOrDelete(cmdUpper: String): Boolean =
        cmdUpper in WRITE_CMDS || cmdUpper in DELETE_CMDS

    // Commands whose every argument is a key, and pair-commands whose first
    // two arguments are keys. Checking only args[0] let MSET/COPY/RENAME/
    // DEL write or delete reserved internal keys via a later position.
    private val ALL_ARGS_ARE_KEYS = setOf(
        "DEL", "UNLINK", "MGET", "EXISTS", "TOUCH", "WATCH"
    )
    private val FIRST_TWO_ARGS_ARE_KEYS = setOf(
        "COPY", "RENAME", "RENAMENX", "LMOVE", "BLMOVE"
    )

    fun assertNotReservedInternalKey(cmdUpper: String, args: List<String>) {
        if (args.isEmpty()) return
        val keyArgs: List<String> = when {
            cmdUpper in ALL_ARGS_ARE_KEYS -> args
            cmdUpper in FIRST_TWO_ARGS_ARE_KEYS -> args.take(2)
            // MSET/MSETNX: key value key value ...
            cmdUpper == "MSET" || cmdUpper == "MSETNX" ->
                args.filterIndexed { idx, _ -> idx % 2 == 0 }
            else -> listOf(args[0])
        }
        for (key in keyArgs) {
            if (RESERVED_KEY_PREFIXES.any { key.startsWith(it) }) {
                throw GuardException("Access to reserved internal key '$key' via $cmdUpper is forbidden", 403, "RESERVED_KEY")
            }
        }
    }

    // Bounded concurrency + independent thermal safety cutoff (mirrors security.js)
    @Volatile var mode: String = "performance"
    @Volatile var tempC: Double? = null
    @Volatile var overrideMode: String = "auto"
    @Volatile var hardThermalCutoffC: Int = 46
    @Volatile var maxQueueDepth: Int = 128

    val maxConcurrentOps = 64
    private val concurrencySemaphore = Semaphore(maxConcurrentOps)
    val activeOps = AtomicInteger(0)
    val queuedOps = AtomicInteger(0)
    val rejected429 = AtomicLong(0)
    val cancelledOps = AtomicLong(0)

    fun updateGuardPolicy(newMode: String, newTempC: Double?, newOverride: String, newHardCutoffC: Int) {
        mode = newMode
        tempC = newTempC
        overrideMode = newOverride.ifBlank { "auto" }
        if (newHardCutoffC > 30) hardThermalCutoffC = newHardCutoffC
        maxQueueDepth = when (newMode) {
            "thermal_throttle" -> 32
            "charging_eco" -> 64
            else -> 128
        }
    }

    suspend fun <T> runWithGuard(isWrite: Boolean, block: suspend () -> T): T {
        val currentTemp = tempC
        if (isWrite && currentTemp != null && currentTemp >= hardThermalCutoffC) {
            rejected429.incrementAndGet()
            throw GuardException(
                "Device thermal safety cutoff active (${currentTemp}C >= ${hardThermalCutoffC}C). Writes paused.",
                503,
                "THERMAL_CUTOFF"
            )
        }
        val q = queuedOps.incrementAndGet()
        if (q > maxQueueDepth) {
            queuedOps.decrementAndGet()
            rejected429.incrementAndGet()
            throw GuardException("Agent queue full ($q/$maxQueueDepth). Retry shortly.", 429, "QUEUE_FULL")
        }
        var acquired = false
        try {
            concurrencySemaphore.acquire()
            acquired = true
            queuedOps.decrementAndGet()
            activeOps.incrementAndGet()
            try {
                // Re-check thermal cutoff after acquiring slot
                val tAfter = tempC
                if (isWrite && tAfter != null && tAfter >= hardThermalCutoffC) {
                    throw GuardException(
                        "Device thermal safety cutoff active (${tAfter}C >= ${hardThermalCutoffC}C). Writes paused.",
                        503,
                        "THERMAL_CUTOFF"
                    )
                }
                return block()
            } finally {
                activeOps.decrementAndGet()
                concurrencySemaphore.release()
            }
        } catch (t: Throwable) {
            // A cancelled waiter never acquired the semaphore, so its
            // queuedOps increment must be returned here; leaking it
            // eventually trips the queue-full 429 for every command.
            if (!acquired) queuedOps.decrementAndGet()
            if (t is kotlinx.coroutines.CancellationException) {
                cancelledOps.incrementAndGet()
            }
            throw t
        }
    }
}
