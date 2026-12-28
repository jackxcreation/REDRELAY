package com.redrelay.android.redis

import android.content.Context
import com.google.gson.Gson
import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.BackupManager
import com.redrelay.android.core.BackupWorker
import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.DeviceTierProfiler
import com.redrelay.android.core.GuardException
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.core.RedisDumpRestoreBridge
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

private val KEYS_REGEX = Regex("keys=(\\d+)")
private val EXPIRES_REGEX = Regex("expires=(\\d+)")

class RedisManager(
    private val context: Context,
    private val configManager: ConfigManager,
    private val auditLogger: AuditLogger,
    val backupManager: BackupManager,
    private val deviceProfile: AdaptiveNodeProfile? = null
) {
    private val gson = Gson()
    private var nativeProc: Process? = null
    private val embeddedServer = EmbeddedRedisServer(configManager.kotlinStoreFile) { configManager.loadCached(maxAgeMs = 15_000L) }
    @Volatile var backupWorker: BackupWorker? = null
        private set

    fun attachBackupWorker(worker: BackupWorker?) {
        backupWorker = worker
    }

    // Fire-and-forget async notification for BYO-MongoDB BackupWorker (0ms client RTT impact).
    private fun notifyBackupAfterWrite(dbNum: Int, cmdUpper: String, args: List<String>) {
        val bw = backupWorker ?: return
        if (!bw.isEnabled()) return
        try {
            when (cmdUpper) {
                "FLUSHDB" -> bw.markFlushDb(dbNum)
                "DEL", "UNLINK" -> args.forEach { bw.markDeleted(dbNum, it) }
                "GETDEL" -> args.firstOrNull()?.let { bw.markDeleted(dbNum, it) }
                "RENAME", "RENAMENX" -> if (args.size >= 2) {
                    bw.markDeleted(dbNum, args[0])
                    bw.markDirty(dbNum, args[1])
                }
                "COPY" -> if (args.size >= 2) bw.markDirty(dbNum, args[1])
                "MSET", "MSETNX" -> args.filterIndexed { idx, _ -> idx % 2 == 0 }.forEach { bw.markDirty(dbNum, it) }
                else -> if (CommandSecurityGuard.isWriteOrDelete(cmdUpper)) {
                    args.firstOrNull()?.let { bw.markDirty(dbNum, it) }
                }
            }
        } catch (_: Exception) {}
    }

    fun createDumpRestoreBridge(): RedisDumpRestoreBridge = object : RedisDumpRestoreBridge {
        override suspend fun dumpKey(db: Int, key: String): Pair<ByteArray?, Long> = withContext(Dispatchers.IO) {
            val client = getAdminClient(db.coerceIn(0, 31))
            val dumpRaw = client.call("DUMP", key)
            val pttl = (client.call("PTTL", key) as? Number)?.toLong() ?: -1L
            val bytes = when (dumpRaw) {
                is ByteArray -> dumpRaw
                is String -> dumpRaw.toByteArray(Charsets.UTF_8)
                else -> null
            }
            bytes to pttl
        }

        override suspend fun restoreKey(db: Int, key: String, ttlMs: Long, dumpBytes: ByteArray): Boolean = withContext(Dispatchers.IO) {
            val client = getAdminClient(db.coerceIn(0, 31))
            val payload = String(dumpBytes, Charsets.UTF_8)
            val res = client.call("RESTORE", key, ttlMs.coerceAtLeast(0L).toString(), payload, "REPLACE")
            res != null
        }
    }

    private val runtimePool = ConcurrentHashMap<Int, RespClient>()
    private val adminPool = ConcurrentHashMap<Int, RespClient>()

    // Per-command config snapshot (500ms TTL, same pattern as the embedded
    // engine and HubUplink). execCommand/execPipeline used to call
    // configManager.load() 1-3x per command (file read + ~7 Keystore
    // unseals under a synchronized lock), serializing concurrent frames.
    // Fencing/provisioning/start/stop invalidate immediately, so a fence
    // flip made through this manager never waits for the TTL.
    @Volatile private var cachedCfg: RedRelayConfig? = null
    @Volatile private var cachedCfgAtMs: Long = 0L

    private fun configSnapshot(): RedRelayConfig {
        val hit = cachedCfg
        if (hit != null && System.currentTimeMillis() - cachedCfgAtMs < 2_000L) return hit
        val fresh = configManager.loadCached(maxAgeMs = 15_000L)
        cachedCfg = fresh
        cachedCfgAtMs = System.currentTimeMillis()
        return fresh
    }

    private fun invalidateConfigSnapshot() {
        cachedCfg = null
        cachedCfgAtMs = 0L
    }

    @Volatile var activeBackend: String = "stopped"
        private set
    @Volatile var activeTransport: String = "none"
        private set
    @Volatile var aclActive: Boolean = false
        private set

    private val activeSnapshotExports = AtomicInteger(0)
    private val commandFreq = ConcurrentHashMap<String, Int>()
    val totalCommands = AtomicLong(0)
    val pipelinesCount = AtomicLong(0)
    val writesCount = AtomicLong(0)
    val readsCount = AtomicLong(0)
    val deletesCount = AtomicLong(0)
    val errorsCount = AtomicLong(0)
    private val totalRedisMsTimes100 = AtomicLong(0)

    private fun clampMemorySpecToMb(rawSpec: String, maxAllowedMb: Int): String {
        val m = Regex("^(\\d+)(kb|k|mb|m|gb|g)$", RegexOption.IGNORE_CASE).matchEntire(rawSpec.trim())
            ?: return "${maxAllowedMb}mb"
        val value = m.groupValues[1].toLongOrNull() ?: return "${maxAllowedMb}mb"
        val unit = m.groupValues[2].lowercase()
        val mb = when (unit) {
            "gb", "g" -> value * 1024L
            "mb", "m" -> value
            "kb", "k" -> (value / 1024L).coerceAtLeast(1L)
            else -> maxAllowedMb.toLong()
        }
        return if (mb > maxAllowedMb || mb <= 0L) "${maxAllowedMb}mb" else rawSpec.trim().lowercase()
    }

    fun findNativeRedisBinary(): File? {
        val nativeDir = File(context.applicationInfo.nativeLibraryDir)
        val candidate = File(nativeDir, "libredis-server.so")
        if (!candidate.exists() || !candidate.canExecute()) return null
        // Probe --version so broken ABI/linker binaries don't crash startup
        return try {
            val pb = ProcessBuilder(candidate.absolutePath, "--version")
            pb.environment()["LD_LIBRARY_PATH"] = nativeDir.absolutePath
            val p = pb.start()
            val ok = p.waitFor(3, TimeUnit.SECONDS) && p.exitValue() == 0
            if (ok) candidate else null
        } catch (_: Exception) {
            null
        }
    }

    fun writeRedisConfig(cfg: RedRelayConfig): File {
        configManager.ensureDirs()
        val useSock = cfg.redisUseUnixSocket
        if (useSock && configManager.redisSockFile.exists()) {
            configManager.redisSockFile.delete()
        }
        val escPw = { s: String -> s.replace(Regex("\\s+"), "") }
        val profile = deviceProfile ?: runCatching { DeviceTierProfiler.profile(context) }.getOrNull()
        val effectiveDbs = profile?.let { cfg.configuredDbCount.coerceIn(1, it.maxDatabases) } ?: cfg.configuredDbCount.coerceIn(1, 32)
        val effectiveMaxMem = profile?.let { clampMemorySpecToMb(cfg.redisMaxMemory, it.redisMaxMemoryMb) } ?: cfg.redisMaxMemory
        val lines = mutableListOf(
            "bind 127.0.0.1",
            "port ${cfg.redisPort}",
            "protected-mode yes",
            "requirepass \"${cfg.redisPassword.replace("\\", "\\\\").replace("\"", "\\\"")}\"",
            "databases $effectiveDbs",
            "dir \"${configManager.dataDir.absolutePath}\"",
            if (cfg.aofEnabled) "save \"\"" else "save 120 1\nsave 300 10",
            "stop-writes-on-bgsave-error yes",
            "appendonly ${if (cfg.aofEnabled) "yes" else "no"}",
            "appendfsync everysec",
            "no-appendfsync-on-rewrite yes",
            "aof-use-rdb-preamble yes",
            "lazyfree-lazy-user-del yes",
            "lazyfree-lazy-eviction yes",
            "hz 5",
            "dynamic-hz yes",
            "maxmemory $effectiveMaxMem",
            "maxmemory-policy ${cfg.redisEvictionPolicy}",
            "tcp-keepalive 30",
            "loglevel warning",
            "daemonize no"
        )
        val fencedFlag = cfg.writeFenced
        if (cfg.agentAclPassword.isNotBlank()) {
            lines.add("user rr_admin on >${escPw(cfg.agentAclPassword)} ~* &* +@all")
        }
        if (cfg.runtimeAclPassword.isNotBlank()) {
            lines.add("user rr_runtime on >${escPw(cfg.runtimeAclPassword)} ~* &* +@all -@admin -@dangerous +info +scan +dbsize +memory +time${if (fencedFlag) " -@write" else ""}")
        }
        val defPassPart = if (cfg.redisPassword.isNotBlank()) ">${escPw(cfg.redisPassword)}" else "nopass"
        lines.add("user default on $defPassPart ~* &* -@all +@read +ping +select +auth +hello +echo +quit ${if (fencedFlag) "-@write" else "+@write"}")
        if (useSock) {
            lines.add("unixsocket \"${configManager.redisSockFile.absolutePath}\"")
            lines.add("unixsocketperm 700")
        }
        // redis.conf carries plaintext requirepass/ACL passwords for the
        // native binary: owner-only permissions, atomic replace.
        configManager.writeTextAtomicRestricted(
            configManager.redisConfFile,
            lines.joinToString("\n") + "\n"
        )
        return configManager.redisConfFile
    }

    suspend fun startServer(): Boolean = withContext(Dispatchers.IO) {
        invalidateConfigSnapshot()
        configManager.ensureDirs()
        backupManager.recoverInterruptedRestore()
        val cfg = configManager.load()
        val activeProfile = deviceProfile ?: runCatching { DeviceTierProfiler.profile(context) }.getOrNull()
        if (activeProfile != null) {
            val clampedDbs = cfg.configuredDbCount.coerceIn(1, activeProfile.maxDatabases)
            val clampedMem = clampMemorySpecToMb(cfg.redisMaxMemory, activeProfile.redisMaxMemoryMb)
            if (clampedDbs != cfg.configuredDbCount || clampedMem != cfg.redisMaxMemory) {
                cfg.configuredDbCount = clampedDbs
                cfg.redisMaxMemory = clampedMem
                runCatching { configManager.save(cfg) }
                invalidateConfigSnapshot()
                auditLogger.write(
                    "[DEVICE_TIER] Clamped local Redis for ${activeProfile.tier.name}: " +
                        "maxmemory=$clampedMem maxDbs=$clampedDbs"
                )
            }
        }

        if (isLocalPingOk()) {
            if (activeBackend == "stopped") activeBackend = "external"
            return@withContext true
        }

        val nativeBin = findNativeRedisBinary()
        try {
            if (nativeBin != null && cfg.redisBackend != "kotlin") {
                val conf = writeRedisConfig(cfg)
                val pb = ProcessBuilder(nativeBin.absolutePath, conf.absolutePath)
                    .directory(configManager.appDir)
                    .redirectErrorStream(true)
                pb.environment()["LD_LIBRARY_PATH"] = context.applicationInfo.nativeLibraryDir
                val proc = pb.start()
                nativeProc = proc
                activeBackend = "native_c"

                Thread {
                    try {
                        proc.inputStream.bufferedReader().useLines { seq ->
                            seq.forEach { line ->
                                if (configManager.redisLogFile.length() > 2 * 1024 * 1024) configManager.redisLogFile.writeText("")
                                configManager.redisLogFile.appendText("$line\n")
                            }
                        }
                    } catch (_: Exception) {}
                }.apply { isDaemon = true; start() }

                for (i in 0 until 20) {
                    delay(250)
                    if (isLocalPingOk()) {
                        activeTransport = if (cfg.redisUseUnixSocket && configManager.redisSockFile.exists()) "unix_socket" else "tcp_loopback"
                        provisionAclUsers()
                        auditLogger.write("[REDIS_BOOT] Native libredis-server.so started ($activeTransport)")
                        return@withContext true
                    }
                }
                auditLogger.write("[REDIS_WARN] Native binary did not respond in time; falling back to Embedded Kotlin Engine")
                try { proc.destroyForcibly() } catch (_: Exception) {}
                nativeProc = null
            }

            embeddedServer.start(cfg.redisPort)
            activeBackend = "kotlin_embedded"
            activeTransport = "tcp_loopback"
            aclActive = true
            if (!isLocalPingOk()) {
                embeddedServer.stop()
                activeBackend = "stopped"
                activeTransport = "none"
                auditLogger.write("[REDIS_ERROR] Embedded Redis Engine started but failed local PING health check")
                return@withContext false
            }
            auditLogger.write("[REDIS_BOOT] Pure Kotlin RESP2 Redis Engine active on 127.0.0.1:${cfg.redisPort}")
            true
        } catch (t: Exception) {
            runCatching { embeddedServer.stop() }
            activeBackend = "stopped"
            activeTransport = "none"
            auditLogger.write("[REDIS_ERROR] Failed to start Redis engine: ${t.message}")
            false
        }
    }

    suspend fun stopServer() = withContext(Dispatchers.IO) {
        invalidateConfigSnapshot()
        try {
            if (isLocalPingOk()) {
                try { getAdminClient(0).call("SHUTDOWN", "SAVE") } catch (_: Exception) {}
            }
        } catch (_: Exception) {}
        closePools()
        nativeProc?.let {
            try { it.destroy() } catch (_: Exception) {}
            nativeProc = null
        }
        embeddedServer.stop()
        activeBackend = "stopped"
        activeTransport = "none"
    }

    private fun closePools() {
        runtimePool.values.forEach { runCatching { it.close() } }
        runtimePool.clear()
        adminPool.values.forEach { runCatching { it.close() } }
        adminPool.clear()
    }

    fun getClient(db: Int): RespClient {
        val idx = db.coerceIn(0, 31)
        // computeIfAbsent: Kotlin getOrPut on ConcurrentHashMap is not
        // atomic and could leak a duplicate socket under concurrency.
        return runtimePool.computeIfAbsent(idx) { buildClient(it, isAdmin = false) }
    }

    fun getAdminClient(db: Int): RespClient {
        val idx = db.coerceIn(0, 31)
        return adminPool.computeIfAbsent(idx) { buildClient(it, isAdmin = true) }
    }

    private fun buildClient(db: Int, isAdmin: Boolean): RespClient {
        val cfg = configManager.loadCached(maxAgeMs = 15_000L)
        val useSock = activeBackend == "native_c" && cfg.redisUseUnixSocket && configManager.redisSockFile.exists()
        val user = if (aclActive) (if (isAdmin) "rr_admin" else "rr_runtime") else null
        val pass = when {
            aclActive && isAdmin -> cfg.agentAclPassword
            aclActive && !isAdmin -> cfg.runtimeAclPassword
            else -> cfg.redisPassword
        }
        return RespClient(
            host = "127.0.0.1",
            port = cfg.redisPort,
            unixSocketPath = if (useSock) configManager.redisSockFile.absolutePath else null,
            username = user,
            password = pass,
            db = db,
            readTimeoutMs = if (isAdmin) 20_000 else 10_000
        )
    }

    fun isLocalPingOk(): Boolean {
        return try {
            val pong = getAdminClient(0).call("PING")?.toString()
            pong == "PONG"
        } catch (_: Exception) {
            adminPool.remove(0)?.let { runCatching { it.close() } }
            false
        }
    }

    fun setHz(hz: Int) {
        try { getAdminClient(0).call("CONFIG", "SET", "hz", hz.toString()) } catch (_: Exception) {}
    }

    fun provisionAclUsers() {
        val cfg = configManager.load()
        if (activeBackend == "kotlin_embedded") {
            embeddedServer.syncAclFromConfig()
            aclActive = true
            return
        }
        try {
            val c = getAdminClient(0)
            val fenced = cfg.writeFenced
            if (cfg.agentAclPassword.isNotBlank()) {
                c.call("ACL", "SETUSER", "rr_admin", "on", ">${cfg.agentAclPassword}", "~*", "&*", "+@all")
            }
            if (cfg.runtimeAclPassword.isNotBlank()) {
                val args = mutableListOf("ACL", "SETUSER", "rr_runtime", "on", ">${cfg.runtimeAclPassword}", "~*", "&*", "+@all", "-@admin", "-@dangerous", "+info", "+scan", "+dbsize", "+memory", "+time")
                if (fenced) args.add("-@write")
                c.callList(args)
            }
            aclActive = true
            closePools()
        } catch (_: Exception) {
            aclActive = false
        }
    }

    fun setFencingEpochEnforced(epoch: Int?, fenced: Boolean?): Map<String, Any?> {
        val cfg = configManager.load()
        if (epoch != null && epoch > cfg.fencingEpoch) cfg.fencingEpoch = epoch
        if (fenced != null) cfg.writeFenced = fenced
        configManager.save(cfg)
        invalidateConfigSnapshot()
        provisionAclUsers()
        auditLogger.write("[FENCING] epoch=${cfg.fencingEpoch}, writeFenced=${cfg.writeFenced}")
        return mapOf("epoch" to cfg.fencingEpoch, "writeFenced" to cfg.writeFenced)
    }

    private fun assertWriteAllowed(
        cfg: RedRelayConfig,
        reqEpoch: Int?,
        requireEpoch: Boolean,
        allowWhenFenced: Boolean,
        opLabel: String
    ) {
        if (cfg.writeFenced && !allowWhenFenced) {
            throw GuardException("FENCED_READONLY: write '$opLabel' rejected while node is fenced (epoch=${cfg.fencingEpoch})", 409, "FENCED_READONLY")
        }
        if (requireEpoch && (reqEpoch == null || reqEpoch < cfg.fencingEpoch)) {
            throw GuardException("STALE_EPOCH: request epoch ($reqEpoch) < node epoch (${cfg.fencingEpoch})", 409, "STALE_EPOCH")
        }
    }

    suspend fun execCommand(
        db: Int,
        cmdList: List<String>,
        role: String = "readwrite",
        sourceTag: String = "hub",
        isConsoleCli: Boolean = false,
        reqEpoch: Int? = null,
        requireEpoch: Boolean = false,
        allowWhenFenced: Boolean = false
    ): Map<String, Any?> = withContext(Dispatchers.IO) {
        val t0 = System.nanoTime()
        if (cmdList.isEmpty()) throw GuardException("Empty command", 400)
        val dbNum = db.coerceIn(0, 31)
        val cu = cmdList[0].uppercase()
        val args = cmdList.drop(1)
        if (!CommandSecurityGuard.isCommandAllowed(cu, role, isConsoleCli)) {
            throw GuardException("Command '$cu' is not allowed", 403)
        }
        CommandSecurityGuard.assertNotReservedInternalKey(cu, args)
        val isWrite = CommandSecurityGuard.isWriteOrDelete(cu)
        val cfg = configSnapshot()
        if (isWrite) assertWriteAllowed(cfg, reqEpoch, requireEpoch, allowWhenFenced, cu)

        totalCommands.incrementAndGet()
        commandFreq.merge(cu, 1) { a, b -> a + b }

        var redisMs = 0.0
        var queueWaitMs = 0.0
        try {
            val result = CommandSecurityGuard.runWithGuard(isWrite) {
                if (isWrite) assertWriteAllowed(cfg, reqEpoch, requireEpoch, allowWhenFenced, cu)
                val tRed0 = System.nanoTime()
                queueWaitMs = (tRed0 - t0) / 1_000_000.0
                if (activeBackend == "stopped") {
                    startServer()
                }
                val useCliAdmin = isConsoleCli && (cu == "LASTSAVE" || (cu == "SLOWLOG" && args.firstOrNull()?.uppercase() in setOf("GET", "LEN")))
                val fullCmd = listOf(cu) + args
                val pool = if (useCliAdmin) adminPool else runtimePool
                val client = if (useCliAdmin) getAdminClient(dbNum) else getClient(dbNum)
                val res = try {
                    client.callList(fullCmd)
                } catch (e: RedisProtocolException) {
                    throw GuardException(e.message ?: "Redis error", 400)
                } catch (ce: kotlinx.coroutines.CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    pool.remove(dbNum, client)
                    runCatching { client.close() }
                    startServer()
                    val retryClient = if (useCliAdmin) getAdminClient(dbNum) else getClient(dbNum)
                    try {
                        retryClient.callList(fullCmd)
                    } catch (e2: RedisProtocolException) {
                        throw GuardException(e2.message ?: "Redis error", 400)
                    }
                }
                redisMs = (System.nanoTime() - tRed0) / 1_000_000.0
                res
            }
            val agentMs = (System.nanoTime() - t0) / 1_000_000.0
            totalRedisMsTimes100.addAndGet((redisMs * 100).toLong())
            when {
                cu in CommandSecurityGuard.DELETE_CMDS -> deletesCount.incrementAndGet()
                isWrite -> writesCount.incrementAndGet()
                else -> readsCount.incrementAndGet()
            }
            if (isWrite) notifyBackupAfterWrite(dbNum, cu, args)
            auditLogger.logCommand(cfg, sourceTag, dbNum, cu, args, result, redisMs, null)
            mapOf(
                "result" to result,
                "ms" to redisMs,
                "timings" to mapOf(
                    "redis_ms" to redisMs,
                    "agent_queue_wait_ms" to queueWaitMs,
                    "agent_processing_ms" to agentMs
                )
            )
        } catch (e: Throwable) {
            val agentMs = (System.nanoTime() - t0) / 1_000_000.0
            errorsCount.incrementAndGet()
            auditLogger.logCommand(cfg, sourceTag, dbNum, cu, args, null, agentMs, e)
            throw e
        }
    }

    suspend fun execPipeline(
        db: Int,
        commands: List<List<String>>,
        role: String = "readwrite",
        sourceTag: String = "pipe",
        isConsoleCli: Boolean = false,
        atomic: Boolean = false,
        reqEpoch: Int? = null,
        requireEpoch: Boolean = false,
        allowWhenFenced: Boolean = false
    ): Map<String, Any?> = withContext(Dispatchers.IO) {
        val t0 = System.nanoTime()
        val cfg = configSnapshot()
        val dbNum = db.coerceIn(0, 31)
        if (commands.isEmpty()) throw GuardException("Pipeline array required", 400)
        if (commands.size > cfg.maxPipelineSize) throw GuardException("Max ${cfg.maxPipelineSize} commands per pipeline", 400)

        var hasWrite = false
        val normalized = commands.map { item ->
            if (item.isEmpty()) throw GuardException("Empty pipeline item", 400)
            val cu = item[0].uppercase()
            if (!CommandSecurityGuard.isCommandAllowed(cu, role, isConsoleCli)) {
                throw GuardException("Command '$cu' is not allowed", 403)
            }
            CommandSecurityGuard.assertNotReservedInternalKey(cu, item.drop(1))
            if (CommandSecurityGuard.isWriteOrDelete(cu)) hasWrite = true
            commandFreq.merge(cu, 1) { a, b -> a + b }
            listOf(cu) + item.drop(1)
        }
        if (hasWrite) assertWriteAllowed(cfg, reqEpoch, requireEpoch, allowWhenFenced, "PIPELINE")
        pipelinesCount.incrementAndGet()
        totalCommands.addAndGet(normalized.size.toLong())

        var redisMs = 0.0
        var queueWaitMs = 0.0
        val raw = CommandSecurityGuard.runWithGuard(hasWrite) {
            if (hasWrite) assertWriteAllowed(cfg, reqEpoch, requireEpoch, allowWhenFenced, "PIPELINE")
            val tRed0 = System.nanoTime()
            queueWaitMs = (tRed0 - t0) / 1_000_000.0
            if (activeBackend == "stopped") {
                startServer()
            }
            val client = getClient(dbNum)
            val out = try {
                client.pipeline(normalized, atomic)
            } catch (e: RedisProtocolException) {
                throw GuardException(e.message ?: "Redis error", 400)
            } catch (ce: kotlinx.coroutines.CancellationException) {
                throw ce
            } catch (_: Exception) {
                runtimePool.remove(dbNum, client)
                runCatching { client.close() }
                startServer()
                val retryClient = getClient(dbNum)
                try {
                    retryClient.pipeline(normalized, atomic)
                } catch (e2: RedisProtocolException) {
                    throw GuardException(e2.message ?: "Redis error", 400)
                }
            }
            redisMs = (System.nanoTime() - tRed0) / 1_000_000.0
            out
        }
        val agentMs = (System.nanoTime() - t0) / 1_000_000.0
        totalRedisMsTimes100.addAndGet((redisMs * 100).toLong())

        var succeeded = 0
        var failed = 0
        val results = raw.mapIndexed { idx, res ->
            val cu = normalized[idx][0]
            val args = normalized[idx].drop(1)
            if (res.isFailure) {
                failed++
                errorsCount.incrementAndGet()
                val err = res.exceptionOrNull()!!
                auditLogger.logCommand(cfg, sourceTag, dbNum, cu, args, null, redisMs, err)
                mapOf("ok" to false, "error" to (err.message ?: "error"))
            } else {
                succeeded++
                if (cu in CommandSecurityGuard.DELETE_CMDS) deletesCount.incrementAndGet()
                else if (CommandSecurityGuard.isWriteOrDelete(cu)) writesCount.incrementAndGet()
                else readsCount.incrementAndGet()
                if (CommandSecurityGuard.isWriteOrDelete(cu)) notifyBackupAfterWrite(dbNum, cu, args)
                val v = res.getOrNull()
                auditLogger.logCommand(cfg, sourceTag, dbNum, cu, args, v, redisMs, null)
                v
            }
        }
        mapOf(
            "results" to results,
            "succeeded" to succeeded,
            "failed" to failed,
            "partialFailure" to (failed > 0 && succeeded > 0),
            "ms" to redisMs,
            "timings" to mapOf(
                "redis_ms" to redisMs,
                "agent_queue_wait_ms" to queueWaitMs,
                "agent_processing_ms" to agentMs
            )
        )
    }

    fun getRedisSummary(): Map<String, Any?> {
        val cfg = configSnapshot()
        val admin = getAdminClient(0)
        val infoRaw = try { admin.call("INFO")?.toString().orEmpty() } catch (_: Exception) { "" }
        val slowRaw = try { (admin.call("SLOWLOG", "GET", "10") as? List<*>) ?: emptyList<Any?>() } catch (_: Exception) { emptyList<Any?>() }
        val info = parseInfo(infoRaw)
        val hits = info["keyspace_hits"]?.toLongOrNull() ?: 0L
        val misses = info["keyspace_misses"]?.toLongOrNull() ?: 0L
        val hitRate = if (hits + misses > 0) ((hits * 1000.0) / (hits + misses)).toLong() / 10.0 else 100.0

        val dbs = mutableListOf<Map<String, Any>>()
        var totalKeys = 0L
        var activeDbCount = 0
        for (i in 0 until cfg.configuredDbCount) {
            val ks = info["db$i"].orEmpty()
            val keys = KEYS_REGEX.find(ks)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
            val expires = EXPIRES_REGEX.find(ks)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
            if (keys > 0) { activeDbCount++; totalKeys += keys }
            dbs.add(mapOf("db" to i, "keys" to keys, "expires" to expires))
        }

        val topCommands = commandFreq.entries
            .sortedByDescending { it.value }
            .take(12)
            .map { mapOf("command" to it.key, "count" to it.value) }
        val bkpHist = backupManager.readHistory()
        val totalCmds = totalCommands.get()

        val slowMapped = slowRaw.mapNotNull { row ->
            val arr = row as? List<*> ?: return@mapNotNull null
            val cmdArr = arr.getOrNull(3) as? List<*>
            val cmdLabel = if (!cmdArr.isNullOrEmpty()) {
                "${cmdArr[0].toString().uppercase()} <${maxOf(0, cmdArr.size - 1)} arg(s) redacted>"
            } else "REDACTED"
            mapOf(
                "id" to (arr.getOrNull(0) ?: 0),
                "ts" to (arr.getOrNull(1) ?: 0),
                "durationUs" to (arr.getOrNull(2) ?: 0),
                "cmd" to cmdLabel
            )
        }

        return mapOf(
            "version" to (info["redis_version"] ?: "7.2-kotlin"),
            "aofEnabled" to (info["aof_enabled"] == "1" || cfg.aofEnabled),
            "backend" to activeBackend,
            "transport" to activeTransport,
            "alerts" to emptyList<Any>(),
            "usedMemoryHuman" to (info["used_memory_human"] ?: "0B"),
            "usedMemoryBytes" to (info["used_memory"]?.toLongOrNull() ?: 0L),
            "peakMemoryHuman" to (info["used_memory_peak_human"] ?: "0B"),
            "maxMemoryHuman" to (info["maxmemory_human"] ?: cfg.redisMaxMemory),
            "maxMemoryBytes" to (info["maxmemory"]?.toLongOrNull() ?: 0L),
            "maxMemoryPolicy" to (info["maxmemory_policy"] ?: cfg.redisEvictionPolicy),
            "memFragRatio" to (info["mem_fragmentation_ratio"] ?: "1.0"),
            "opsPerSec" to (info["instantaneous_ops_per_sec"]?.toLongOrNull() ?: 0L),
            "connectedClients" to (info["connected_clients"]?.toLongOrNull() ?: 1L),
            "evictedKeys" to (info["evicted_keys"]?.toLongOrNull() ?: 0L),
            "expiredKeys" to (info["expired_keys"]?.toLongOrNull() ?: 0L),
            "uptimeSec" to (info["uptime_in_seconds"]?.toLongOrNull() ?: 0L),
            "hitRate" to hitRate,
            "hits" to hits,
            "misses" to misses,
            "totalKeys" to totalKeys,
            "activeDbCount" to activeDbCount,
            "configuredDbCount" to cfg.configuredDbCount,
            "isCluster" to false,
            "epoch" to cfg.fencingEpoch,
            "writeFenced" to cfg.writeFenced,
            "dbs" to dbs,
            "topCommands" to topCommands,
            "backupSummary" to mapOf(
                "count" to bkpHist.backups.size,
                "lastSuccessAt" to bkpHist.lastSuccessAt,
                "lastFailureAt" to bkpHist.lastFailureAt
            ),
            "stats" to mapOf(
                "totalCommands" to totalCmds,
                "pipelines" to pipelinesCount.get(),
                "writes" to writesCount.get(),
                "reads" to readsCount.get(),
                "deletes" to deletesCount.get(),
                "errors" to errorsCount.get(),
                "avgExecMs" to if (totalCmds > 0) (totalRedisMsTimes100.get().toDouble() / (totalCmds * 100.0)) else 0.0
            ),
            "slowlog" to slowMapped
        )
    }

    @Suppress("UNCHECKED_CAST")
    suspend fun handleAdminOp(
        op: String,
        payload: Map<String, Any?>,
        reqEpoch: Int? = null,
        requireEpoch: Boolean = false,
        allowWhenFenced: Boolean = false
    ): Any? = withContext(Dispatchers.IO) {
        val db = (payload["db"] as? Number)?.toInt()?.coerceIn(0, 31) ?: 0
        val writeOps = setOf(
            "key_set", "key_delete", "key_rename", "key_ttl", "db_flush",
            "bgsave", "config_set", "slowlog_reset", "db_import", "bridge_replay_op",
            "backup_create", "backup_restore", "snapshot_restore"
        )
        val isWriteOp = op in writeOps
        if (isWriteOp) {
            if (activeSnapshotExports.get() > 0) {
                throw GuardException("SNAPSHOT_QUIESCE_ACTIVE: refusing '$op' while snapshot export is in progress", 409, "SNAPSHOT_QUIESCE_ACTIVE")
            }
            assertWriteAllowed(configSnapshot(), reqEpoch, requireEpoch, allowWhenFenced, "admin:$op")
        }

        val privilegedOps = setOf(
            "overview", "db_flush", "db_import", "bridge_replay_op",
            "bgsave", "config_set", "slowlog_reset", "backup_create", "backup_restore", "snapshot_restore"
        )
        val readRetryOps = setOf(
            "overview", "keys_scan", "key_get", "db_export", "db_analyze", "db_insights", "snapshot_export"
        )
        val isPrivileged = op in privilegedOps
        val canAutoRetry = op in readRetryOps

        CommandSecurityGuard.runWithGuard(isWriteOp) {
            suspend fun execOnce(): Any? {
                if (canAutoRetry && activeBackend == "stopped") {
                    startServer()
                }
                val r = if (isPrivileged) getAdminClient(db) else getClient(db)
                return when (op) {
                "overview" -> getRedisSummary()
                "backup_list" -> backupManager.getStatus()
                "backup_create" -> backupManager.createBackup(
                    trigger = payload["trigger"]?.toString() ?: "manual",
                    encryptOverride = payload["encrypt"] as? Boolean
                ) { target ->
                    if (activeBackend == "kotlin_embedded") {
                        embeddedServer.saveSnapshotToDisk(target)
                    } else {
                        r.call("BGSAVE")
                        delay(400)
                        val rdb = File(configManager.dataDir, "dump.rdb")
                        require(rdb.exists()) { "dump.rdb not found after BGSAVE" }
                        rdb.copyTo(target, overwrite = true)
                    }
                }
                "backup_verify" -> backupManager.verifyBackup(payload["backupId"]?.toString().orEmpty())
                "backup_restore" -> {
                    if (payload["confirm"]?.toString() != "RESTORE") {
                        throw GuardException("Confirmation \"RESTORE\" required", 400)
                    }
                    backupManager.restoreBackup(payload["backupId"]?.toString().orEmpty()) { staged ->
                        if (activeBackend == "kotlin_embedded") {
                            embeddedServer.loadSnapshotFromDisk(staged)
                            embeddedServer.saveSnapshotToDisk(configManager.kotlinStoreFile)
                        } else {
                            stopServer()
                            val liveRdb = File(configManager.dataDir, "dump.rdb")
                            staged.copyTo(liveRdb, overwrite = true)
                            startServer()
                        }
                    }
                }
                "keys_scan" -> {
                    val pattern = payload["pattern"]?.toString()?.ifBlank { "*" } ?: "*"
                    val count = ((payload["count"] as? Number)?.toInt() ?: 60).coerceIn(1, 200)
                    val typeFilter = payload["type"]?.toString()?.lowercase() ?: "all"
                    val dbsize = (r.call("DBSIZE") as? Number)?.toLong() ?: 0L
                    var cursor = payload["cursor"]?.toString() ?: "0"
                    val collected = linkedSetOf<String>()
                    for (pass in 0 until 15) {
                        if (collected.size >= count) break
                        val scanRes = r.call("SCAN", cursor, "MATCH", pattern, "COUNT", "100") as? List<*> ?: break
                        cursor = scanRes.getOrNull(0)?.toString() ?: "0"
                        (scanRes.getOrNull(1) as? List<*>)?.forEach { it?.toString()?.let(collected::add) }
                        if (cursor == "0") break
                    }
                    val items = collected.mapNotNull { k ->
                        val t = r.call("TYPE", k)?.toString() ?: "unknown"
                        if (typeFilter != "all" && t != typeFilter) return@mapNotNull null
                        val ttl = (r.call("TTL", k) as? Number)?.toLong() ?: -1L
                        val mem = (r.call("MEMORY", "USAGE", k) as? Number)?.toLong() ?: 0L
                        mapOf("key" to k, "type" to t, "ttl" to ttl, "memBytes" to mem)
                    }
                    mapOf("db" to db, "dbsize" to dbsize, "nextCursor" to cursor, "items" to items)
                }
                "key_get" -> {
                    val key = payload["key"]?.toString().orEmpty()
                    val t = r.call("TYPE", key)?.toString() ?: "none"
                    if (t == "none") throw GuardException("Key not found", 404)
                    val ttl = (r.call("TTL", key) as? Number)?.toLong() ?: -1L
                    val mem = (r.call("MEMORY", "USAGE", key) as? Number)?.toLong() ?: 0L
                    val enc = r.call("OBJECT", "ENCODING", key)?.toString() ?: "unknown"
                    var length = 0
                    val value: Any? = when (t) {
                        "string" -> {
                            val s = r.call("GET", key)?.toString().orEmpty()
                            length = s.toByteArray(Charsets.UTF_8).size
                            s
                        }
                        "hash" -> {
                            val raw = (r.call("HGETALL", key) as? List<*>) ?: emptyList<Any?>()
                            val m = linkedMapOf<String, String>()
                            for (i in 0 until raw.size - 1 step 2) m[raw[i].toString()] = raw[i + 1]?.toString().orEmpty()
                            length = m.size
                            m
                        }
                        "list" -> {
                            val l = (r.call("LRANGE", key, "0", "499") as? List<*>) ?: emptyList<Any?>()
                            length = (r.call("LLEN", key) as? Number)?.toInt() ?: l.size
                            l
                        }
                        "set" -> {
                            val s = (r.call("SMEMBERS", key) as? List<*>) ?: emptyList<Any?>()
                            length = s.size
                            s
                        }
                        "zset" -> {
                            val raw = (r.call("ZRANGE", key, "0", "499", "WITHSCORES") as? List<*>) ?: emptyList<Any?>()
                            val list = mutableListOf<Map<String, Any>>()
                            for (i in 0 until raw.size - 1 step 2) {
                                list.add(mapOf("member" to raw[i].toString(), "score" to (raw[i + 1]?.toString()?.toDoubleOrNull() ?: 0.0)))
                            }
                            length = (r.call("ZCARD", key) as? Number)?.toInt() ?: list.size
                            list
                        }
                        else -> null
                    }
                    mapOf("db" to db, "key" to key, "type" to t, "ttl" to ttl, "memBytes" to mem, "encoding" to enc, "length" to length, "truncated" to false, "value" to value)
                }
                "key_set" -> {
                    val key = payload["key"]?.toString()?.trim().orEmpty()
                    val type = payload["type"]?.toString()?.lowercase() ?: "string"
                    val ttl = (payload["ttl"] as? Number)?.toLong() ?: -1L
                    if (key.isEmpty()) throw GuardException("Key required", 400)
                    val cmds = mutableListOf<List<String>>()
                    when (type) {
                        "string" -> {
                            val v = payload["value"]?.let { if (it is String) it else gson.toJson(it) } ?: ""
                            if (ttl > 0) cmds.add(listOf("SET", key, v, "EX", ttl.toString()))
                            else cmds.add(listOf("SET", key, v))
                        }
                        "hash" -> {
                            val raw = payload["value"]
                            val obj: Map<String, Any?> = if (raw is String) gson.fromJson(raw, Map::class.java) as? Map<String, Any?> ?: emptyMap()
                            else (raw as? Map<String, Any?>) ?: emptyMap()
                            cmds.add(listOf("DEL", key))
                            if (obj.isNotEmpty()) {
                                val hCmd = mutableListOf("HSET", key)
                                obj.forEach { (k, v) -> hCmd.add(k); hCmd.add(v?.toString() ?: "") }
                                cmds.add(hCmd)
                            }
                            if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                        }
                        "list", "set" -> {
                            val raw = payload["value"]
                            val arr: List<Any?> = if (raw is String) gson.fromJson(raw, List::class.java) as? List<Any?> ?: emptyList()
                            else (raw as? List<Any?>) ?: emptyList()
                            cmds.add(listOf("DEL", key))
                            if (arr.isNotEmpty()) {
                                cmds.add(listOf(if (type == "list") "RPUSH" else "SADD", key) + arr.map { it?.toString() ?: "" })
                            }
                            if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                        }
                        "zset" -> {
                            val raw = payload["value"]
                            val arr: List<Any?> = if (raw is String) gson.fromJson(raw, List::class.java) as? List<Any?> ?: emptyList()
                            else (raw as? List<Any?>) ?: emptyList()
                            cmds.add(listOf("DEL", key))
                            if (arr.isNotEmpty()) {
                                val zCmd = mutableListOf("ZADD", key)
                                arr.forEach { item ->
                                    if (item is Map<*, *>) {
                                        zCmd.add((item["score"] as? Number)?.toString() ?: "0")
                                        zCmd.add(item["member"]?.toString() ?: "")
                                    } else {
                                        zCmd.add("0")
                                        zCmd.add(item?.toString() ?: "")
                                    }
                                }
                                cmds.add(zCmd)
                            }
                            if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                        }
                        else -> throw GuardException("Unsupported key type '$type'", 400)
                    }
                    r.pipeline(cmds, atomic = true)
                    auditLogger.write("[ADMIN_SET] DB:$db | ${type.uppercase()} $key")
                    mapOf("saved" to true)
                }
                "key_delete" -> {
                    val keys = (payload["keys"] as? List<*>)?.mapNotNull { it?.toString() }
                        ?: listOfNotNull(payload["key"]?.toString())
                    if (keys.isEmpty()) throw GuardException("Key(s) required", 400)
                    val removed = (r.callList(listOf("UNLINK") + keys) as? Number)?.toLong() ?: 0L
                    auditLogger.write("[ADMIN_DEL] DB:$db | count=$removed")
                    mapOf("removed" to removed)
                }
                "key_rename" -> {
                    val oldK = payload["oldKey"]?.toString().orEmpty()
                    val newK = payload["newKey"]?.toString().orEmpty()
                    r.call("RENAME", oldK, newK)
                    mapOf("newKey" to newK)
                }
                "key_ttl" -> {
                    val k = payload["key"]?.toString().orEmpty()
                    val ttl = (payload["ttl"] as? Number)?.toLong() ?: -1L
                    if (ttl > 0) r.call("EXPIRE", k, ttl.toString()) else r.call("PERSIST", k)
                    mapOf("ttl" to if (ttl > 0) ttl else -1L)
                }
                "db_flush" -> {
                    if (payload["confirm"]?.toString() != "FLUSH") throw GuardException("Confirmation required", 400)
                    r.call("FLUSHDB")
                    auditLogger.write("[ADMIN_FLUSH] DB:$db")
                    mapOf("flushed" to true, "db" to db)
                }
                "db_analyze", "db_insights" -> {
                    val dbsize = (r.call("DBSIZE") as? Number)?.toLong() ?: 0L
                    var cursor = "0"
                    val sampled = linkedSetOf<String>()
                    for (i in 0 until 15) {
                        if (sampled.size >= 400) break
                        val res = r.call("SCAN", cursor, "COUNT", "100") as? List<*> ?: break
                        cursor = res.getOrNull(0)?.toString() ?: "0"
                        (res.getOrNull(1) as? List<*>)?.forEach { it?.toString()?.let(sampled::add) }
                        if (cursor == "0") break
                    }
                    val uniq = sampled.take(400)
                    val byType = mutableMapOf<String, Int>()
                    val byPrefix = mutableMapOf<String, MutableMap<String, Any>>()
                    val ttlBuckets = mutableMapOf("persistent" to 0, "under5m" to 0, "under1h" to 0, "under24h" to 0, "over24h" to 0)
                    val topKeys = mutableListOf<Map<String, Any>>()
                    var totalBytes = 0L
                    var expiring = 0
                    if (uniq.isNotEmpty()) {
                        val pipeCmds = uniq.flatMap { k ->
                            listOf(listOf("TYPE", k), listOf("TTL", k), listOf("MEMORY", "USAGE", k))
                        }
                        val out = r.pipeline(pipeCmds, atomic = false)
                        uniq.forEachIndexed { idx, k ->
                            val t = out[idx * 3].getOrNull()?.toString() ?: "unknown"
                            val ttl = (out[idx * 3 + 1].getOrNull() as? Number)?.toLong() ?: -1L
                            val mem = (out[idx * 3 + 2].getOrNull() as? Number)?.toLong() ?: 0L
                            byType[t] = (byType[t] ?: 0) + 1
                            if (ttl < 0) {
                                ttlBuckets["persistent"] = ttlBuckets["persistent"]!! + 1
                            } else {
                                expiring++
                                val bk = when {
                                    ttl < 300 -> "under5m"
                                    ttl < 3600 -> "under1h"
                                    ttl < 86400 -> "under24h"
                                    else -> "over24h"
                                }
                                ttlBuckets[bk] = ttlBuckets[bk]!! + 1
                            }
                            totalBytes += mem
                            val pfx = if (k.contains(':')) "${k.substringBefore(':')}:*" else "(no prefix)"
                            val pMap = byPrefix.getOrPut(pfx) { mutableMapOf("prefix" to pfx, "count" to 0, "bytes" to 0L) }
                            pMap["count"] = (pMap["count"] as Int) + 1
                            pMap["bytes"] = (pMap["bytes"] as Long) + mem
                            topKeys.add(mapOf("key" to k, "type" to t, "ttl" to ttl, "bytes" to mem))
                        }
                    }
                    topKeys.sortByDescending { it["bytes"] as Long }
                    val prefixes = byPrefix.values.sortedByDescending { it["bytes"] as Long }.take(15)
                    val topCmds = commandFreq.entries.sortedByDescending { it.value }.take(12).map { mapOf("command" to it.key, "count" to it.value) }
                    mapOf(
                        "db" to db, "dbsize" to dbsize, "sampled" to uniq.size, "totalSampledBytes" to totalBytes,
                        "expiringCount" to expiring, "persistentCount" to (uniq.size - expiring),
                        "ttlBuckets" to ttlBuckets, "byType" to byType, "prefixes" to prefixes,
                        "topKeys" to topKeys.take(15), "topCommands" to topCmds
                    )
                }
                "db_export" -> {
                    activeSnapshotExports.incrementAndGet()
                    try {
                        var cursor = payload["cursor"]?.toString() ?: "0"
                        val maxKeys = ((payload["maxKeys"] as? Number)?.toInt() ?: 200).coerceIn(1, 1000)
                        val maxKeyBytes = ((payload["maxKeyBytes"] as? Number)?.toInt() ?: (256 * 1024)).coerceIn(1024, 2 * 1024 * 1024)
                        val maxTotalBytes = ((payload["maxTotalBytes"] as? Number)?.toInt() ?: (2 * 1024 * 1024)).coerceIn(4096, 3 * 1024 * 1024)
                        val records = mutableListOf<Map<String, Any?>>()
                        val skippedKeys = mutableListOf<Map<String, Any?>>()
                        val seen = hashSetOf<String>()
                        var totalBytes = 0
                        var stopReason: String? = null
                        val validTypes = setOf("string", "hash", "list", "set", "zset")

                        for (pass in 0 until 30) {
                            if (records.size >= maxKeys) break
                            val scanRes = r.call("SCAN", cursor, "COUNT", minOf(100, maxKeys - records.size).toString()) as? List<*> ?: break
                            cursor = scanRes.getOrNull(0)?.toString() ?: "0"
                            val batch = (scanRes.getOrNull(1) as? List<*>)?.mapNotNull { it?.toString() }?.filter { seen.add(it) }.orEmpty()
                            for (k in batch) {
                                val t = r.call("TYPE", k)?.toString() ?: "none"
                                val pttl = (r.call("PTTL", k) as? Number)?.toLong() ?: -1L
                                val mem = (r.call("MEMORY", "USAGE", k) as? Number)?.toLong() ?: 0L
                                if (t == "none" || pttl == -2L) continue
                                if (t !in validTypes) {
                                    skippedKeys.add(mapOf("key" to k, "type" to t, "bytes" to mem, "reason" to "unsupported_type"))
                                    continue
                                }
                                if (mem > maxKeyBytes) {
                                    skippedKeys.add(mapOf("key" to k, "type" to t, "bytes" to mem, "reason" to "exceeds_maxKeyBytes"))
                                    continue
                                }
                                val valObj: Any? = when (t) {
                                    "string" -> r.call("GET", k)
                                    "hash" -> {
                                        val raw = (r.call("HGETALL", k) as? List<*>) ?: emptyList<Any?>()
                                        val m = linkedMapOf<String, String>()
                                        for (i in 0 until raw.size - 1 step 2) m[raw[i].toString()] = raw[i + 1]?.toString().orEmpty()
                                        m
                                    }
                                    "list" -> r.call("LRANGE", k, "0", "-1")
                                    "set" -> r.call("SMEMBERS", k)
                                    "zset" -> {
                                        val raw = (r.call("ZRANGE", k, "0", "-1", "WITHSCORES") as? List<*>) ?: emptyList<Any?>()
                                        val list = mutableListOf<Map<String, Any>>()
                                        for (i in 0 until raw.size - 1 step 2) {
                                            list.add(mapOf("member" to raw[i].toString(), "score" to (raw[i + 1]?.toString()?.toDoubleOrNull() ?: 0.0)))
                                        }
                                        list
                                    }
                                    else -> null
                                }
                                val ttl = if (pttl > 0) maxOf(1L, (pttl + 999L) / 1000L) else -1L
                                val rec = mapOf("key" to k, "type" to t, "ttl" to ttl, "pttl" to pttl, "value" to valObj)
                                val recBytes = gson.toJson(rec).toByteArray(Charsets.UTF_8).size
                                if (recBytes > maxKeyBytes) {
                                    skippedKeys.add(mapOf("key" to k, "type" to t, "bytes" to recBytes, "reason" to "serialized_exceeds_maxKeyBytes"))
                                    continue
                                }
                                if (totalBytes + recBytes > maxTotalBytes) {
                                    stopReason = "maxTotalBytes_reached"
                                    break
                                }
                                totalBytes += recBytes
                                records.add(rec)
                                if (records.size >= maxKeys) {
                                    stopReason = "maxKeys_reached"
                                    break
                                }
                            }
                            if (cursor == "0" || stopReason != null) break
                        }
                        auditLogger.write("[ADMIN_EXPORT] DB:$db | exported=${records.size} | skipped=${skippedKeys.size}")
                        mapOf(
                            "db" to db, "nextCursor" to cursor, "hasMore" to (cursor != "0"),
                            "stopReason" to stopReason, "count" to records.size, "totalBytes" to totalBytes,
                            "skippedCount" to skippedKeys.size, "skippedKeys" to skippedKeys.take(100), "records" to records
                        )
                    } finally {
                        activeSnapshotExports.decrementAndGet()
                    }
                }
                "db_import" -> {
                    val operationId = payload["operationId"]?.toString()?.ifBlank { null } ?: "imp_${ConfigManager.randomHex(6)}"
                    val recs = (payload["records"] as? List<*>)?.take(2000) ?: emptyList<Any?>()
                    if (payload["flushBeforeImport"] == true) r.call("FLUSHDB")
                    if (recs.isEmpty() && payload["flushBeforeImport"] != true) throw GuardException("No records provided", 400)
                    var imported = 0
                    val failed = mutableListOf<Map<String, String>>()
                    for (recRaw in recs) {
                        val rec = recRaw as? Map<String, Any?>
                        val key = rec?.get("key")?.toString()?.trim().orEmpty()
                        val type = rec?.get("type")?.toString()?.lowercase() ?: "string"
                        if (key.isEmpty()) {
                            failed.add(mapOf("key" to "(invalid)", "error" to "Missing string key"))
                            continue
                        }
                        val pttl = (rec?.get("pttl") as? Number)?.toLong() ?: -1L
                        val ttl = (rec?.get("ttl") as? Number)?.toLong() ?: -1L
                        try {
                            val cmds = mutableListOf<List<String>>()
                            when (type) {
                                "string" -> {
                                    val v = rec?.get("value")?.let { if (it is String) it else gson.toJson(it) } ?: ""
                                    when {
                                        pttl > 0 -> cmds.add(listOf("SET", key, v, "PX", pttl.toString()))
                                        ttl > 0 -> cmds.add(listOf("SET", key, v, "EX", ttl.toString()))
                                        else -> cmds.add(listOf("SET", key, v))
                                    }
                                }
                                "hash" -> {
                                    val h = rec?.get("value") as? Map<*, *> ?: throw IllegalArgumentException("Hash must be object")
                                    cmds.add(listOf("DEL", key))
                                    if (h.isNotEmpty()) {
                                        val hc = mutableListOf("HSET", key)
                                        h.forEach { (fk, fv) -> hc.add(fk.toString()); hc.add(fv?.toString() ?: "") }
                                        cmds.add(hc)
                                    }
                                    if (pttl > 0) cmds.add(listOf("PEXPIRE", key, pttl.toString()))
                                    else if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                                }
                                "list", "set" -> {
                                    val arr = rec?.get("value") as? List<*> ?: throw IllegalArgumentException("$type must be array")
                                    cmds.add(listOf("DEL", key))
                                    if (arr.isNotEmpty()) cmds.add(listOf(if (type == "list") "RPUSH" else "SADD", key) + arr.map { it?.toString() ?: "" })
                                    if (pttl > 0) cmds.add(listOf("PEXPIRE", key, pttl.toString()))
                                    else if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                                }
                                "zset" -> {
                                    val arr = rec?.get("value") as? List<*> ?: throw IllegalArgumentException("ZSet must be array")
                                    cmds.add(listOf("DEL", key))
                                    if (arr.isNotEmpty()) {
                                        val zc = mutableListOf("ZADD", key)
                                        arr.forEach { it ->
                                            if (it is Map<*, *>) {
                                                zc.add((it["score"] as? Number)?.toString() ?: "0")
                                                zc.add(it["member"]?.toString() ?: "")
                                            } else {
                                                zc.add("0"); zc.add(it?.toString() ?: "")
                                            }
                                        }
                                        cmds.add(zc)
                                    }
                                    if (pttl > 0) cmds.add(listOf("PEXPIRE", key, pttl.toString()))
                                    else if (ttl > 0) cmds.add(listOf("EXPIRE", key, ttl.toString()))
                                }
                                else -> throw IllegalArgumentException("Unsupported type $type")
                            }
                            val res = r.pipeline(cmds, atomic = false)
                            val firstErr = res.firstOrNull { it.isFailure }?.exceptionOrNull()
                            if (firstErr != null) throw firstErr
                            imported++
                        } catch (e: Exception) {
                            failed.add(mapOf("key" to key, "error" to (e.message ?: "import error")))
                        }
                    }
                    auditLogger.write("[ADMIN_IMPORT] op=$operationId | DB:$db | ok=$imported | failed=${failed.size}")
                    mapOf(
                        "operationId" to operationId, "total" to recs.size, "imported" to imported,
                        "failedCount" to failed.size, "partial" to (failed.isNotEmpty() && imported > 0),
                        "allSucceeded" to failed.isEmpty(), "failed" to failed.take(100)
                    )
                }
                "snapshot_export" -> {
                    val dbCap = ((payload["configuredDbCount"] as? Number)?.toInt() ?: 16).coerceIn(1, 32)
                    val maxTotalBytes = ((payload["maxTotalBytes"] as? Number)?.toInt() ?: (2 * 1024 * 1024)).coerceIn(4096, 3 * 1024 * 1024)
                    val maxKeys = ((payload["maxKeys"] as? Number)?.toInt() ?: 1000).coerceIn(1, 2000)
                    val allRecords = mutableListOf<Map<String, Any?>>()
                    var totalBytes = 0
                    var truncated = false
                    for (d in 0 until dbCap) {
                        if (allRecords.size >= maxKeys || totalBytes >= maxTotalBytes) {
                            truncated = true
                            break
                        }
                        val sz = (getClient(d).call("DBSIZE") as? Number)?.toLong() ?: 0L
                        if (sz <= 0L) continue
                        @Suppress("UNCHECKED_CAST")
                        val exp = handleAdminOp(
                            "db_export",
                            mapOf(
                                "db" to d,
                                "maxKeys" to (maxKeys - allRecords.size),
                                "maxTotalBytes" to maxOf(4096, maxTotalBytes - totalBytes)
                            ),
                            reqEpoch, requireEpoch, allowWhenFenced
                        ) as? Map<String, Any?> ?: emptyMap()
                        @Suppress("UNCHECKED_CAST")
                        val recs = (exp["records"] as? List<Map<String, Any?>>).orEmpty()
                        for (rec in recs) {
                            val rawVal = if (rec["type"] == "zset" && rec["value"] is List<*>) {
                                (rec["value"] as List<*>).map { item ->
                                    val m = item as? Map<*, *>
                                    val sc = (m?.get("score") as? Number)?.toDouble() ?: 0.0
                                    val normScore: Number = if (sc % 1.0 == 0.0) sc.toLong() else sc
                                    linkedMapOf<String, Any?>("member" to m?.get("member"), "score" to normScore)
                                }
                            } else {
                                rec["value"]
                            }
                            allRecords.add(
                                linkedMapOf(
                                    "db" to d,
                                    "key" to rec["key"],
                                    "type" to rec["type"],
                                    "ttl" to rec["ttl"],
                                    "pttl" to rec["pttl"],
                                    "value" to rawVal
                                )
                            )
                        }
                        totalBytes += (exp["totalBytes"] as? Number)?.toInt() ?: 0
                        if (exp["hasMore"] == true) truncated = true
                    }
                    val canonicalJson = gson.toJson(allRecords)
                    val digest = java.security.MessageDigest.getInstance("SHA-256")
                        .digest(canonicalJson.toByteArray(Charsets.UTF_8))
                        .joinToString("") { "%02x".format(it) }
                    auditLogger.write("[SNAPSHOT_EXPORT] keys=${allRecords.size} bytes=$totalBytes truncated=$truncated")
                    mapOf(
                        "format" to "rr-snap-v1",
                        "nodeId" to configSnapshot().nodeId,
                        "createdAt" to Instant.now().toString(),
                        "count" to allRecords.size,
                        "totalBytes" to totalBytes,
                        "truncated" to truncated,
                        "sha256" to digest,
                        "records" to allRecords
                    )
                }
                "snapshot_restore" -> {
                    if (payload["confirm"]?.toString() != "RESTORE") {
                        throw GuardException("Confirmation \"RESTORE\" required", 400)
                    }
                    @Suppress("UNCHECKED_CAST")
                    val recs = (payload["records"] as? List<Map<String, Any?>>)?.take(5000).orEmpty()
                    val expectedSha = payload["sha256"]?.toString()?.trim()?.lowercase()
                    if (!expectedSha.isNullOrBlank()) {
                        val normRecs = recs.map { rec ->
                            val d = (rec["db"] as? Number)?.toInt()?.coerceIn(0, 31) ?: 0
                            val ttl = (rec["ttl"] as? Number)?.toLong() ?: -1L
                            val pttl = (rec["pttl"] as? Number)?.toLong() ?: -1L
                            val rawVal = if (rec["type"] == "zset" && rec["value"] is List<*>) {
                                (rec["value"] as List<*>).map { item ->
                                    val m = item as? Map<*, *>
                                    val sc = (m?.get("score") as? Number)?.toDouble() ?: 0.0
                                    val normScore: Number = if (sc % 1.0 == 0.0) sc.toLong() else sc
                                    linkedMapOf<String, Any?>("member" to m?.get("member"), "score" to normScore)
                                }
                            } else {
                                rec["value"]
                            }
                            linkedMapOf<String, Any?>(
                                "db" to d,
                                "key" to rec["key"],
                                "type" to rec["type"],
                                "ttl" to ttl,
                                "pttl" to pttl,
                                "value" to rawVal
                            )
                        }
                        val actual = java.security.MessageDigest.getInstance("SHA-256")
                            .digest(gson.toJson(normRecs).toByteArray(Charsets.UTF_8))
                            .joinToString("") { "%02x".format(it) }
                        if (actual != expectedSha) {
                            throw GuardException("Snapshot SHA-256 verification failed", 400, "SNAPSHOT_SHA_MISMATCH")
                        }
                    }
                    if (payload["flushBeforeImport"] == true) {
                        getAdminClient(0).call("FLUSHALL")
                    }
                    val byDb = linkedMapOf<Int, MutableList<Map<String, Any?>>>()
                    for (rec in recs) {
                        val d = (rec["db"] as? Number)?.toInt()?.coerceIn(0, 31) ?: 0
                        byDb.getOrPut(d) { mutableListOf() }.add(rec)
                    }
                    var imported = 0
                    val failed = mutableListOf<Map<String, Any?>>()
                    for ((d, dbRecs) in byDb) {
                        @Suppress("UNCHECKED_CAST")
                        val res = handleAdminOp(
                            "db_import",
                            mapOf("db" to d, "records" to dbRecs, "flushBeforeImport" to false),
                            reqEpoch, requireEpoch, allowWhenFenced
                        ) as? Map<String, Any?> ?: emptyMap()
                        imported += (res["imported"] as? Number)?.toInt() ?: 0
                        @Suppress("UNCHECKED_CAST")
                        val fList = (res["failed"] as? List<Map<String, Any?>>).orEmpty()
                        fList.forEach { f -> failed.add(f + ("db" to d)) }
                    }
                    auditLogger.write("[SNAPSHOT_RESTORE] ok=$imported failed=${failed.size}")
                    mapOf(
                        "restored" to true,
                        "total" to recs.size,
                        "imported" to imported,
                        "failedCount" to failed.size,
                        "failed" to failed.take(100)
                    )
                }
                "bridge_replay_op" -> {
                    val opId = payload["opId"]?.toString()?.trim().orEmpty()
                    val cmdArr = (payload["cmd"] as? List<*>)?.map { it?.toString() ?: "" } ?: emptyList()
                    if (opId.isEmpty() || cmdArr.isEmpty()) throw GuardException("opId and cmd required for bridge_replay_op", 400)
                    val cu = cmdArr[0].uppercase()
                    val replaySafe = setOf("SET", "SETEX", "PSETEX", "SETNX", "MSET", "DEL", "UNLINK", "INCR", "INCRBY", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "PERSIST", "HSET", "HMSET", "HDEL")
                    if (cu !in replaySafe) throw GuardException("Command '$cu' not eligible for idempotent bridge replay", 422, "NON_IDEMPOTENT_REPLAY_UNSUPPORTED")
                    CommandSecurityGuard.assertNotReservedInternalKey(cu, cmdArr.drop(1))

                    val markerKey = "__rr_bop:$opId"
                    val markerTtlSec = ((payload["markerTtlSec"] as? Number)?.toLong() ?: (7L * 86400L)).coerceIn(60L, 30L * 86400L)
                    val nowMs = System.currentTimeMillis()
                    val expAtMs = payload["expiresAt"]?.toString()?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
                    if (expAtMs != null && expAtMs <= nowMs && cu in setOf("SET", "SETEX", "PSETEX", "SETNX")) {
                        val already = r.call("SET", markerKey, "expired", "EX", markerTtlSec.toString(), "NX")?.toString()
                        return mapOf("opId" to opId, "applied" to true, "duplicateSkipped" to (already != "OK"), "expiredSkipped" to true, "result" to null)
                    }
                    var replayCmd = cu
                    var replayArgs = cmdArr.drop(1)
                    if (expAtMs != null && expAtMs > nowMs) {
                        val remMs = maxOf(100L, expAtMs - nowMs)
                        if (cu == "SETEX" || cu == "PSETEX") {
                            replayCmd = "PSETEX"
                            replayArgs = listOf(cmdArr.getOrNull(1).orEmpty(), remMs.toString(), cmdArr.getOrNull(3).orEmpty())
                        } else if (cu == "SET" && cmdArr.size >= 5) {
                            val cleaned = mutableListOf(cmdArr[1], cmdArr[2])
                            var i = 3
                            while (i < cmdArr.size) {
                                val opt = cmdArr[i].uppercase()
                                if (opt == "EX" || opt == "PX") { i += 2; continue }
                                cleaned.add(cmdArr[i]); i++
                            }
                            cleaned.add("PX"); cleaned.add(remMs.toString())
                            replayArgs = cleaned
                        }
                    }

                    if (activeBackend == "kotlin_embedded") {
                        val (isDup, out) = embeddedServer.atomicDedupReplay(db, markerKey, markerTtlSec, listOf(replayCmd) + replayArgs)
                        mapOf("opId" to opId, "applied" to true, "duplicateSkipped" to isDup, "result" to if (isDup) null else out)
                    } else {
                        val luaScript = listOf(
                            "if redis.call('EXISTS', KEYS[1]) == 1 then return {1, 'DUPLICATE'} end",
                            "redis.call('SET', KEYS[1], 'pending', 'EX', ARGV[1])",
                            "local ok, res = pcall(redis.call, unpack(ARGV, 2))",
                            "if not ok then",
                            "  redis.call('DEL', KEYS[1])",
                            "  return redis.error_reply(type(res) == 'table' and res.err or tostring(res))",
                            "end",
                            "redis.call('SET', KEYS[1], '1', 'EX', ARGV[1])",
                            "return {0, res}"
                        ).joinToString("\n")
                        val evalRes = r.callList(listOf("EVAL", luaScript, "1", markerKey, markerTtlSec.toString(), replayCmd) + replayArgs) as? List<*>
                        val isDup = (evalRes?.getOrNull(0) as? Number)?.toInt() == 1
                        mapOf("opId" to opId, "applied" to true, "duplicateSkipped" to isDup, "result" to if (isDup) null else evalRes?.getOrNull(1))
                    }
                }
                "bgsave" -> {
                    r.call("BGSAVE")
                    mapOf("saved" to true, "scope" to "local_rdb_snapshot")
                }
                "config_set" -> {
                    val cfg = configManager.load()
                    payload["maxmemory"]?.toString()?.trim()?.lowercase()?.let { mm ->
                        if (!Regex("^\\d+(mb|gb|m|g|kb|k)$").matches(mm)) throw GuardException("Invalid maxmemory format", 400)
                        r.call("CONFIG", "SET", "maxmemory", mm)
                        cfg.redisMaxMemory = mm
                    }
                    payload["policy"]?.toString()?.trim()?.let { pol ->
                        if (pol !in ConfigManager.VALID_EVICTION_POLICIES) throw GuardException("Invalid eviction policy", 400)
                        r.call("CONFIG", "SET", "maxmemory-policy", pol)
                        cfg.redisEvictionPolicy = pol
                    }
                    configManager.save(cfg)
                    auditLogger.write("[ADMIN_CFG] maxmemory=${cfg.redisMaxMemory} policy=${cfg.redisEvictionPolicy}")
                    mapOf("updated" to true)
                }
                "slowlog_reset" -> {
                    r.call("SLOWLOG", "RESET")
                    auditLogger.write("[ADMIN_SLOWLOG_RESET] Slowlog cleared")
                    mapOf("reset" to true)
                }
                "benchmark" -> {
                    val ops = ((payload["ops"] as? Number)?.toInt() ?: 100).coerceIn(20, 500)
                    val opType = payload["opType"]?.toString()?.uppercase() ?: "PING"
                    val lats = ArrayList<Double>(ops)
                    val startNs = System.nanoTime()
                    for (i in 0 until ops) {
                        val t0 = System.nanoTime()
                        if (opType == "SETGET") {
                            val k = "__redrelay_bench_${i % 10}"
                            r.call("SETEX", k, "10", "v_$i")
                            r.call("GET", k)
                        } else {
                            r.call("PING")
                        }
                        lats.add((System.nanoTime() - t0) / 1_000_000.0)
                    }
                    val totalMs = (System.nanoTime() - startNs) / 1_000_000.0
                    lats.sort()
                    val pct = { q: Double -> lats[(lats.size * q).toInt().coerceIn(0, lats.lastIndex)] }
                    mapOf(
                        "db" to db, "opType" to opType, "ops" to ops, "scope" to "local_phone_redis_only",
                        "totalMs" to totalMs, "opsPerSec" to ((ops * if (opType == "SETGET") 2 else 1) / (totalMs / 1000.0)).toInt(),
                        "avgMs" to lats.average(), "p50Ms" to pct(0.50), "p95Ms" to pct(0.95), "p99Ms" to pct(0.99)
                    )
                }
                else -> throw GuardException("Unsupported admin op: $op", 400)
                }
            }
            if (!canAutoRetry) {
                execOnce()
            } else {
                val pool = if (isPrivileged) adminPool else runtimePool
                val poolDb = if (op == "overview") 0 else db
                val prevClient = pool[poolDb]
                try {
                    execOnce()
                } catch (e: RedisProtocolException) {
                    throw e
                } catch (ge: GuardException) {
                    throw ge
                } catch (ce: kotlinx.coroutines.CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    val stale = pool.remove(poolDb) ?: prevClient
                    if (stale != null) runCatching { stale.close() }
                    startServer()
                    execOnce()
                }
            }
        }
    }

    private fun parseInfo(raw: String): Map<String, String> {
        val map = HashMap<String, String>()
        for (line in raw.split("\r\n", "\n")) {
            if (line.isEmpty() || line.startsWith("#")) continue
            val idx = line.indexOf(':')
            if (idx > 0) map[line.substring(0, idx)] = line.substring(idx + 1)
        }
        return map
    }
}
