package com.redrelay.android.redis

import com.google.gson.Gson
import com.redrelay.android.core.RedRelayConfig
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Pure Kotlin RESP2 Redis-Compatible Engine listening on 127.0.0.1:<port>.
 * Automatically used if native `libredis-server.so` is not bundled in jniLibs,
 * providing 32 DBs, TTLs, Strings/Hashes/Lists/Sets/ZSets/Streams/HLL, Transactions,
 * Pub/Sub (SUBSCRIBE/PSUBSCRIBE/PUBLISH/PUBSUB), blocking list pops
 * (BLPOP/BRPOP/BLMOVE/LMOVE), ACL fencing, Slowlog, and atomic bridge dedup
 * replay with persistent disk snapshots.
 *
 * Locking: [dataLock] guards all DB state and doubles as the wait/notify
 * monitor for blocking pops. [pubsubLock] guards the subscription registry
 * only; message frames are written to subscriber sockets after releasing it
 * (serialized per connection by ClientConn's write lock), so a slow
 * subscriber can never stall the engine. The only lock nesting is
 * dataLock -> pubsubLock (INFO) and writeLock -> pubsubLock (subscribe acks);
 * publishers never hold pubsubLock while taking a write lock.
 */
class EmbeddedRedisServer(
    private val storeFile: File,
    private val getConfig: () -> RedRelayConfig
) {
    private sealed class ValueEntry {
        abstract var expiresAtMs: Long
        class Str(var value: String, override var expiresAtMs: Long = -1L) : ValueEntry()
        class Hash(val map: LinkedHashMap<String, String> = LinkedHashMap(), override var expiresAtMs: Long = -1L) : ValueEntry()
        class ListVal(val list: MutableList<String> = mutableListOf(), override var expiresAtMs: Long = -1L) : ValueEntry()
        class SetVal(val set: LinkedHashSet<String> = LinkedHashSet(), override var expiresAtMs: Long = -1L) : ValueEntry()
        class ZSetVal(val map: LinkedHashMap<String, Double> = LinkedHashMap(), override var expiresAtMs: Long = -1L) : ValueEntry()
        class StreamVal(val entries: MutableList<Pair<String, LinkedHashMap<String, String>>> = mutableListOf(), var seq: Long = 0L, override var expiresAtMs: Long = -1L) : ValueEntry()
    }

    private data class PersistEntry(
        val type: String,
        val expiresAtMs: Long,
        val str: String? = null,
        val hash: Map<String, String>? = null,
        val list: List<String>? = null,
        val set: List<String>? = null,
        val zset: Map<String, Double>? = null
    )

    private data class SlowLogItem(val id: Long, val tsSec: Long, val durationUs: Long, val cmd: List<String>)

    private val dbs = Array(32) { ConcurrentHashMap<String, ValueEntry>() }
    private val dataLock = Any()
    private val gson = Gson()
    private val running = AtomicBoolean(false)
    @Volatile var onWriteHook: ((db: Int, cmdUpper: String, args: List<String>) -> Unit)? = null
    private var serverSocket: ServerSocket? = null
    private val activeClientSockets = ConcurrentHashMap.newKeySet<Socket>()
    private var acceptThread: Thread? = null
    // Bounded: an unbounded cached pool let any local app exhaust threads
    // by opening loopback connections. SynchronousQueue ensures persistent
    // RespClient sockets never starve behind the 4 core threads.
    private val executor = java.util.concurrent.ThreadPoolExecutor(
        4, 64, 60L, TimeUnit.SECONDS,
        java.util.concurrent.SynchronousQueue(),
        java.util.concurrent.ThreadPoolExecutor.AbortPolicy()
    )
    private var sweeper: ScheduledExecutorService? = null

    private val startedAtMs = System.currentTimeMillis()
    private val totalCommandsProcessed = AtomicLong(0)
    private val opsBucketsSec = LongArray(4)
    private val opsBucketsCount = IntArray(4)
    private val opsLock = Any()

    private fun recordOpSample() {
        val sec = System.currentTimeMillis() / 1000L
        val slot = (sec and 3L).toInt()
        synchronized(opsLock) {
            if (opsBucketsSec[slot] != sec) {
                opsBucketsSec[slot] = sec
                opsBucketsCount[slot] = 1
            } else {
                opsBucketsCount[slot]++
            }
        }
    }

    private fun computeInstantOpsPerSec(): Long {
        val nowSec = System.currentTimeMillis() / 1000L
        var sum = 0L
        synchronized(opsLock) {
            for (i in 0 until 4) {
                val age = nowSec - opsBucketsSec[i]
                if (age in 0L..2L) sum += opsBucketsCount[i]
            }
        }
        return if (sum == 0L) 0L else ((sum + 2L) / 3L).coerceAtLeast(1L)
    }
    private val keyspaceHits = AtomicLong(0)
    private val keyspaceMisses = AtomicLong(0)
    private val expiredKeysCount = AtomicLong(0)
    private val slowlogId = AtomicLong(0)
    private val slowlog = ArrayDeque<SlowLogItem>(32)
    private val aclUsers = ConcurrentHashMap<String, Pair<String, Boolean>>()
    private val runtimeConfigOverrides = ConcurrentHashMap<String, String>()

    // Pub/Sub registry, guarded by pubsubLock. ClientConn.channels/patterns
    // are only touched under pubsubLock too.
    private val pubsubLock = Any()
    private val channelSubscribers = HashMap<String, LinkedHashSet<ClientConn>>()
    private val patternSubscribers = HashMap<String, LinkedHashSet<ClientConn>>()

    // Blocking-pop waiters, guarded by dataLock (also their wait monitor).
    // Queue order is arrival order; a waiter may only pop a key when no
    // earlier waiter is waiting on that same (db, key) - FIFO per key.
    private class BlockWaiter(val dbIdx: Int, val keys: List<String>)
    private val blockWaiters = ArrayDeque<BlockWaiter>()

    private val subscribeFamily = setOf("SUBSCRIBE", "UNSUBSCRIBE", "PSUBSCRIBE", "PUNSUBSCRIBE")
    private val subscribedAllowed = subscribeFamily + setOf("PING", "QUIT", "RESET")

    val isRunning: Boolean get() = running.get()

    fun start(port: Int) {
        if (running.get()) return
        loadSnapshotFromDisk(storeFile)
        syncAclFromConfig()
        val ss = ServerSocket(port, 64, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        running.set(true)

        sweeper = Executors.newSingleThreadScheduledExecutor().apply {
            scheduleWithFixedDelay({
                try {
                    val now = System.currentTimeMillis()
                    synchronized(dataLock) {
                        for (m in dbs) {
                            val it = m.entries.iterator()
                            while (it.hasNext()) {
                                val e = it.next()
                                if (e.value.expiresAtMs in 1..now) {
                                    it.remove()
                                    expiredKeysCount.incrementAndGet()
                                }
                            }
                        }
                    }
                } catch (_: Exception) {}
            }, 30, 30, TimeUnit.SECONDS)
        }

        acceptThread = Thread({
            while (running.get()) {
                try {
                    val sock = ss.accept()
                    sock.tcpNoDelay = true
                    sock.keepAlive = true
                    if (activeClientSockets.size >= 64) {
                        runCatching { sock.close() }
                        continue
                    }
                    activeClientSockets.add(sock)
                    try {
                        executor.execute {
                            try {
                                handleClient(sock)
                            } finally {
                                activeClientSockets.remove(sock)
                            }
                        }
                    } catch (_: java.util.concurrent.RejectedExecutionException) {
                        activeClientSockets.remove(sock)
                        runCatching { sock.close() }
                    }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }, "rr-embedded-redis-accept").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        if (!running.getAndSet(false)) return
        try { sweeper?.shutdownNow() } catch (_: Exception) {}
        sweeper = null
        // Release BLPOP/BRPOP/BLMOVE waiters (they re-check running and
        // return nil) and drop all subscriptions before closing sockets.
        synchronized(dataLock) { (dataLock as Object).notifyAll() }
        synchronized(pubsubLock) {
            channelSubscribers.clear()
            patternSubscribers.clear()
        }
        try { saveSnapshotToDisk(storeFile) } catch (_: Exception) {}
        for (sock in activeClientSockets) {
            try { sock.close() } catch (_: Exception) {}
        }
        activeClientSockets.clear()
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
        acceptThread = null
    }

    // Short-TTL config snapshot for the command hot path. getConfig()
    // is configManager.load(): file read + 6 AndroidKeystore unseals
    // under a synchronized lock. Calling it per command (PING included)
    // serialized concurrent console frames past the hub deadline.
    // syncAclFromConfig() force-refreshes, so fencing/ACL changes made
    // through provisionAclUsers/setFencingEpochEnforced apply at once;
    // other config edits apply within the TTL.
    @Volatile private var cachedCfg: RedRelayConfig? = null
    @Volatile private var cachedCfgAtMs: Long = 0L

    private fun configCached(): RedRelayConfig {
        val now = System.currentTimeMillis()
        val hit = cachedCfg
        if (hit != null && now - cachedCfgAtMs < 500L) return hit
        val fresh = getConfig()
        cachedCfg = fresh
        cachedCfgAtMs = now
        return fresh
    }

    fun syncAclFromConfig() {
        val cfg = getConfig()
        cachedCfg = cfg
        cachedCfgAtMs = System.currentTimeMillis()
        aclUsers["default"] = cfg.redisPassword to !cfg.writeFenced
        if (cfg.agentAclPassword.isNotBlank()) {
            aclUsers["rr_admin"] = cfg.agentAclPassword to true
        }
        if (cfg.runtimeAclPassword.isNotBlank()) {
            aclUsers["rr_runtime"] = cfg.runtimeAclPassword to !cfg.writeFenced
        }
    }

    fun saveSnapshotToDisk(target: File) {
        val dump = LinkedHashMap<String, Map<String, PersistEntry>>()
        synchronized(dataLock) {
            val now = System.currentTimeMillis()
            for (idx in 0 until 32) {
                val map = dbs[idx]
                if (map.isEmpty()) continue
                val dbDump = LinkedHashMap<String, PersistEntry>()
                for ((k, v) in map) {
                    if (v.expiresAtMs in 1..now) continue
                    when (v) {
                        is ValueEntry.Str -> dbDump[k] = PersistEntry("string", v.expiresAtMs, str = v.value)
                        is ValueEntry.Hash -> dbDump[k] = PersistEntry("hash", v.expiresAtMs, hash = LinkedHashMap(v.map))
                        is ValueEntry.ListVal -> dbDump[k] = PersistEntry("list", v.expiresAtMs, list = v.list.toList())
                        is ValueEntry.SetVal -> dbDump[k] = PersistEntry("set", v.expiresAtMs, set = v.set.toList())
                        is ValueEntry.ZSetVal -> dbDump[k] = PersistEntry("zset", v.expiresAtMs, zset = LinkedHashMap(v.map))
                        is ValueEntry.StreamVal -> Unit
                    }
                }
                if (dbDump.isNotEmpty()) dump[idx.toString()] = dbDump
            }
        }
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp")
        val jsonBytes = gson.toJson(dump).toByteArray(Charsets.UTF_8)
        tmp.writeBytes("RRDB0001\n".toByteArray(Charsets.US_ASCII) + jsonBytes)
        // Live dataset at rest: owner-only permissions (app sandbox + 0600).
        runCatching {
            tmp.setReadable(false, false); tmp.setReadable(true, true)
            tmp.setWritable(false, false); tmp.setWritable(true, true)
        }
        if (!tmp.renameTo(target)) {
            target.writeBytes(tmp.readBytes())
            tmp.delete()
        }
    }

    fun loadSnapshotFromDisk(src: File) {
        if (!src.exists() || src.length() < 10) return
        try {
            val raw = src.readText(Charsets.UTF_8)
            val json = if (raw.startsWith("RRDB")) raw.substringAfter('\n') else raw
            val rootRaw = gson.fromJson(json, Map::class.java) ?: return
            val now = System.currentTimeMillis()
            synchronized(dataLock) {
                dbs.forEach { it.clear() }
                for ((dbKeyAny, entriesAny) in rootRaw) {
                    val idx = dbKeyAny?.toString()?.toIntOrNull() ?: continue
                    if (idx !in 0..31) continue
                    val entriesMap = entriesAny as? Map<*, *> ?: continue
                    for ((kAny, pAny) in entriesMap) {
                        val k = kAny?.toString() ?: continue
                        val p = gson.fromJson(gson.toJsonTree(pAny), PersistEntry::class.java) ?: continue
                        if (p.expiresAtMs in 1..now) continue
                        val ve: ValueEntry = when (p.type) {
                            "string" -> ValueEntry.Str(p.str ?: "", p.expiresAtMs)
                            "hash" -> ValueEntry.Hash(LinkedHashMap(p.hash ?: emptyMap()), p.expiresAtMs)
                            "list" -> ValueEntry.ListVal((p.list ?: emptyList()).toMutableList(), p.expiresAtMs)
                            "set" -> ValueEntry.SetVal(LinkedHashSet(p.set ?: emptyList()), p.expiresAtMs)
                            "zset" -> ValueEntry.ZSetVal(LinkedHashMap(p.zset ?: emptyMap()), p.expiresAtMs)
                            else -> continue
                        }
                        dbs[idx][k] = ve
                    }
                }
            }
        } catch (_: Exception) {}
    }

    /**
     * One client connection. Push frames (Pub/Sub messages) are written by
     * publisher threads while replies are written by this connection's own
     * thread, so every frame goes through [writeLock] to keep RESP frames
     * from interleaving on the socket.
     */
    private inner class ClientConn(private val out: BufferedOutputStream) {
        private val writeLock = Any()

        // Guarded by pubsubLock.
        val channels = LinkedHashSet<String>()
        val patterns = LinkedHashSet<String>()

        @Volatile var closed = false

        fun subscriptionCount(): Int = synchronized(pubsubLock) { channels.size + patterns.size }
        fun isSubscribed(): Boolean = subscriptionCount() > 0

        /** Serialized frame write; false when the socket is dead. */
        fun writeReply(v: Any?): Boolean = synchronized(writeLock) {
            if (closed) return false
            try {
                writeAny(out, v)
                out.flush()
                true
            } catch (_: Exception) {
                closed = true
                false
            }
        }

        fun writeSimpleReply(msg: String): Boolean = writeReply(SimpleReply(msg))
        fun writeErrorReply(msg: String): Boolean = writeReply(ErrReply(msg))

        /**
         * Runs [block] holding the write lock. Subscribe/unsubscribe use
         * this so a message published to a just-added channel cannot
         * overtake its subscribe ack frame on the wire.
         */
        fun <T> withWriteLock(block: () -> T): T = synchronized(writeLock, block)
    }

    private fun handleClient(sock: Socket) {
        sock.use { s ->
            val inp = BufferedInputStream(s.getInputStream(), 16 * 1024)
            val out = BufferedOutputStream(s.getOutputStream(), 16 * 1024)
            val conn = ClientConn(out)
            var dbIdx = 0
            var authedUser: String? = if (configCached().redisPassword.isBlank()) "default" else null
            var authFailures = 0
            var inMulti = false
            val multiQueue = mutableListOf<List<String>>()

            try {
                while (running.get()) {
                    val cmd = try {
                        readCommand(inp) ?: break
                    } catch (_: EOFException) {
                        break
                    } catch (_: Exception) {
                        break
                    }
                    if (cmd.isEmpty()) continue
                    val cu = cmd[0].uppercase()

                    if (cu == "QUIT") {
                        conn.writeSimpleReply("OK")
                        break
                    }

                    // Subscribed mode (Redis semantics): only the subscribe
                    // family, PING, QUIT and RESET may be issued.
                    if (conn.isSubscribed() && cu !in subscribedAllowed) {
                        conn.writeErrorReply(
                            "ERR Can't execute '${cu.lowercase()}': only (P|S)SUBSCRIBE / " +
                                "(P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context"
                        )
                        continue
                    }

                    if (cu == "AUTH") {
                        val cfg = configCached()
                        val user = if (cmd.size >= 3) cmd[1] else "default"
                        val pass = if (cmd.size >= 3) cmd[2] else cmd.getOrNull(1).orEmpty()
                        val expected = when (user) {
                            "rr_admin" -> cfg.agentAclPassword
                            "rr_runtime" -> cfg.runtimeAclPassword
                            "default" -> cfg.redisPassword
                            else -> aclUsers[user]?.first
                        }
                        // Constant-time compare; empty expected only matches
                        // when no password is configured at all.
                        val passOk = expected != null && (
                            expected.isEmpty() || java.security.MessageDigest.isEqual(
                                expected.toByteArray(Charsets.UTF_8),
                                pass.toByteArray(Charsets.UTF_8)
                            )
                        )
                        if (passOk) {
                            authFailures = 0
                            authedUser = user
                            conn.writeSimpleReply("OK")
                        } else {
                            authFailures++
                            conn.writeErrorReply("WRONGPASS invalid username-password pair")
                            // Slow + cap guessing from other local apps.
                            Thread.sleep(250L)
                            if (authFailures >= 10) break
                        }
                        continue
                    }

                    if (cu == "RESET") {
                        // Like a fresh connection: subscriptions, MULTI, DB
                        // selection and AUTH are all cleared.
                        unsubscribeAll(conn)
                        inMulti = false
                        multiQueue.clear()
                        dbIdx = 0
                        authedUser = if (configCached().redisPassword.isBlank()) "default" else null
                        conn.writeSimpleReply("RESET")
                        continue
                    }

                    if (authedUser == null) {
                        conn.writeErrorReply("NOAUTH Authentication required.")
                        continue
                    }

                    if (cu == "PING" && conn.isSubscribed()) {
                        conn.writeReply(listOf("pong", cmd.getOrNull(1) ?: ""))
                        continue
                    }

                    if (cu in subscribeFamily) {
                        if (inMulti) {
                            conn.writeErrorReply("ERR $cu inside MULTI is not allowed")
                            continue
                        }
                        totalCommandsProcessed.incrementAndGet()
                        if (!handleSubscribeFamily(conn, cu, cmd.drop(1))) break
                        continue
                    }

                    if (cu == "MULTI") {
                        inMulti = true
                        multiQueue.clear()
                        conn.writeSimpleReply("OK")
                        continue
                    }
                    if (cu == "DISCARD") {
                        inMulti = false
                        multiQueue.clear()
                        conn.writeSimpleReply("OK")
                        continue
                    }
                    if (cu == "EXEC") {
                        if (!inMulti) {
                            conn.writeErrorReply("ERR EXEC without MULTI")
                            continue
                        }
                        inMulti = false
                        val results = mutableListOf<Any?>()
                        for (queued in multiQueue) {
                            results.add(executeCommandTimed(dbIdx, authedUser ?: "default", queued) { dbIdx = it })
                        }
                        multiQueue.clear()
                        if (!conn.writeReply(results)) break
                        continue
                    }
                    if (inMulti) {
                        // BLPOP/BRPOP/BLMOVE queued here run non-blocking at
                        // EXEC time, matching Redis transaction semantics.
                        multiQueue.add(cmd)
                        conn.writeSimpleReply("QUEUED")
                        continue
                    }

                    if (cu == "BLPOP" || cu == "BRPOP" || cu == "BLMOVE") {
                        // Blocking forms live at the connection layer: they
                        // wait on dataLock (releasing it) and must never run
                        // inside executeCommand's synchronized block.
                        val cfg = getConfig()
                        if (cfg.writeFenced && authedUser != "rr_admin") {
                            conn.writeErrorReply("NOPERM No permissions to execute '$cu' while node is write-fenced")
                            continue
                        }
                        totalCommandsProcessed.incrementAndGet()
                        val res = handleBlocking(dbIdx, cu, cmd.drop(1))
                        if (!conn.writeReply(res)) break
                        continue
                    }

                    val res = executeCommandTimed(dbIdx, authedUser ?: "default", cmd) { dbIdx = it }
                    if (!conn.writeReply(res)) break
                }
            } finally {
                conn.closed = true
                unsubscribeAll(conn)
            }
        }
    }

    // ------------------------------------------------------------------
    // Pub/Sub
    // ------------------------------------------------------------------

    /**
     * SUBSCRIBE/PSUBSCRIBE/UNSUBSCRIBE/PUNSUBSCRIBE. Returns false when the
     * socket died mid-ack so the caller closes the connection.
     */
    private fun handleSubscribeFamily(conn: ClientConn, cu: String, args: List<String>): Boolean {
        val isPattern = cu.startsWith("P")
        val isSubscribe = cu.endsWith("SUBSCRIBE") && !cu.contains("UNSUBSCRIBE")
        val verb = cu.lowercase()
        if (isSubscribe && args.isEmpty()) {
            return conn.writeErrorReply("ERR wrong number of arguments for '$verb' command")
        }
        // Hold the write lock across registry update + ack frames so a
        // concurrent PUBLISH cannot deliver a message ahead of its ack.
        return conn.withWriteLock {
            if (isSubscribe) {
                for (name in args) {
                    val total = synchronized(pubsubLock) {
                        if (isPattern) {
                            conn.patterns.add(name)
                            patternSubscribers.getOrPut(name) { LinkedHashSet() }.add(conn)
                        } else {
                            conn.channels.add(name)
                            channelSubscribers.getOrPut(name) { LinkedHashSet() }.add(conn)
                        }
                        conn.channels.size + conn.patterns.size
                    }
                    if (!conn.writeReply(listOf(verb, name, total.toLong()))) return@withWriteLock false
                }
            } else {
                val names: List<String?> = synchronized(pubsubLock) {
                    when {
                        args.isNotEmpty() -> args
                        isPattern -> if (conn.patterns.isEmpty()) listOf(null) else conn.patterns.toList()
                        else -> if (conn.channels.isEmpty()) listOf(null) else conn.channels.toList()
                    }
                }
                for (name in names) {
                    val total = synchronized(pubsubLock) {
                        if (name != null) {
                            if (isPattern) {
                                conn.patterns.remove(name)
                                patternSubscribers[name]?.let {
                                    it.remove(conn)
                                    if (it.isEmpty()) patternSubscribers.remove(name)
                                }
                            } else {
                                conn.channels.remove(name)
                                channelSubscribers[name]?.let {
                                    it.remove(conn)
                                    if (it.isEmpty()) channelSubscribers.remove(name)
                                }
                            }
                        }
                        conn.channels.size + conn.patterns.size
                    }
                    if (!conn.writeReply(listOf(verb, name, total.toLong()))) return@withWriteLock false
                }
            }
            true
        }
    }

    /** Removes every subscription of [conn]; safe to call repeatedly. */
    private fun unsubscribeAll(conn: ClientConn) {
        synchronized(pubsubLock) {
            for (ch in conn.channels) {
                channelSubscribers[ch]?.let {
                    it.remove(conn)
                    if (it.isEmpty()) channelSubscribers.remove(ch)
                }
            }
            for (pat in conn.patterns) {
                patternSubscribers[pat]?.let {
                    it.remove(conn)
                    if (it.isEmpty()) patternSubscribers.remove(pat)
                }
            }
            conn.channels.clear()
            conn.patterns.clear()
        }
    }

    /**
     * Delivers [message] to direct channel subscribers and to pattern
     * subscribers whose glob matches [channel] (a client in both gets both
     * frames, as in Redis). Targets are snapshotted under pubsubLock and
     * written outside it, so a stalled subscriber only blocks this
     * publisher thread, never the engine. Returns the number of frames
     * actually delivered.
     */
    private fun publishMessage(channel: String, message: String): Long {
        val targets = mutableListOf<Pair<ClientConn, List<Any?>>>()
        synchronized(pubsubLock) {
            channelSubscribers[channel]?.forEach {
                targets.add(it to listOf("message", channel, message))
            }
            for ((pattern, conns) in patternSubscribers) {
                if (globMatch(pattern, channel)) {
                    conns.forEach { targets.add(it to listOf("pmessage", pattern, channel, message)) }
                }
            }
        }
        var delivered = 0L
        for ((conn, frame) in targets) {
            if (conn.writeReply(frame)) {
                delivered++
            } else {
                // Dead socket: drop its subscriptions now instead of
                // waiting for its own thread to notice the disconnect.
                unsubscribeAll(conn)
            }
        }
        return delivered
    }

    private fun handlePubSub(args: List<String>): Any? {
        return when (args.firstOrNull()?.uppercase()) {
            "CHANNELS" -> {
                if (args.size > 2) return ErrReply("ERR wrong number of arguments for 'pubsub|channels' command")
                val pattern = args.getOrNull(1)
                synchronized(pubsubLock) {
                    channelSubscribers.keys
                        .filter { pattern == null || globMatch(pattern, it) }
                        .sorted()
                }
            }
            "NUMSUB" -> synchronized(pubsubLock) {
                args.drop(1).flatMap { ch ->
                    listOf<Any?>(ch, (channelSubscribers[ch]?.size ?: 0).toLong())
                }
            }
            "NUMPAT" -> synchronized(pubsubLock) {
                patternSubscribers.values.sumOf { it.size }.toLong()
            }
            "HELP" -> listOf(
                "PUBSUB <subcommand> [<arg> ...]",
                "CHANNELS [pattern] - list active channels",
                "NUMSUB [channel ...] - subscriber count per channel",
                "NUMPAT - total pattern subscriptions"
            )
            else -> ErrReply(
                "ERR Unknown PUBSUB subcommand or wrong number of arguments for " +
                    "'${args.firstOrNull()?.lowercase() ?: ""}'. Try PUBSUB HELP."
            )
        }
    }

    /**
     * Redis glob matching: `*`, `?`, `[abc]`, `[^abc]`, `[a-z]` and `\`
     * escaping the next character. An unterminated `[` is a literal.
     */
    private fun globMatch(pattern: String, value: String): Boolean {
        val memo = HashMap<Pair<Int, Int>, Boolean>()
        fun match(p: Int, v: Int): Boolean {
            memo[p to v]?.let { return it }
            val result = when {
                p == pattern.length -> v == value.length
                pattern[p] == '*' -> {
                    var pp = p
                    while (pp < pattern.length && pattern[pp] == '*') pp++
                    pp == pattern.length || (v..value.length).any { match(pp, it) }
                }
                v == value.length -> false
                pattern[p] == '?' -> match(p + 1, v + 1)
                pattern[p] == '\\' && p + 1 < pattern.length ->
                    pattern[p + 1] == value[v] && match(p + 2, v + 1)
                pattern[p] == '[' -> {
                    var i = p + 1
                    var negate = false
                    if (i < pattern.length && pattern[i] == '^') {
                        negate = true
                        i++
                    }
                    var matched = false
                    var first = true
                    while (i < pattern.length && (pattern[i] != ']' || first)) {
                        first = false
                        if (i + 2 < pattern.length && pattern[i + 1] == '-' && pattern[i + 2] != ']') {
                            if (value[v] in pattern[i]..pattern[i + 2]) matched = true
                            i += 3
                        } else {
                            if (pattern[i] == value[v]) matched = true
                            i++
                        }
                    }
                    if (i >= pattern.length) {
                        value[v] == '[' && match(p + 1, v + 1)
                    } else {
                        (matched != negate) && match(i + 1, v + 1)
                    }
                }
                else -> pattern[p] == value[v] && match(p + 1, v + 1)
            }
            memo[p to v] = result
            return result
        }
        return match(0, 0)
    }

    // ------------------------------------------------------------------
    // Blocking list pops (BLPOP/BRPOP/BLMOVE) and LMOVE
    // ------------------------------------------------------------------

    private fun parseSide(s: String): Boolean? = when (s.uppercase()) {
        "LEFT" -> true
        "RIGHT" -> false
        else -> null
    }

    private fun parseTimeoutSec(s: String): Double? {
        val d = s.toDoubleOrNull() ?: return null
        return if (d.isNaN() || d.isInfinite()) null else d
    }

    /** Entry point for blocking commands from a client connection. */
    private fun handleBlocking(dbIdx: Int, cu: String, args: List<String>): Any? {
        if (cu == "BLMOVE") {
            if (args.size != 5) return ErrReply("ERR wrong number of arguments for 'blmove' command")
            val fromLeft = parseSide(args[2]) ?: return ErrReply("ERR syntax error")
            val toLeft = parseSide(args[3]) ?: return ErrReply("ERR syntax error")
            val timeoutSec = parseTimeoutSec(args[4])
                ?: return ErrReply("ERR timeout is not a float or out of range")
            if (timeoutSec < 0) return ErrReply("ERR timeout is negative")
            return blockingMove(dbIdx, args[0], args[1], fromLeft, toLeft, timeoutSec)
        }
        if (args.size < 2) return ErrReply("ERR wrong number of arguments for '${cu.lowercase()}' command")
        val timeoutSec = parseTimeoutSec(args.last())
            ?: return ErrReply("ERR timeout is not a float or out of range")
        if (timeoutSec < 0) return ErrReply("ERR timeout is negative")
        return blockingPop(dbIdx, args.dropLast(1), cu == "BLPOP", timeoutSec)
    }

    /**
     * True when a waiter queued ahead of [waiter] (or any waiter, when
     * [waiter] is null = a non-blocking arrival joining the tail) is
     * already waiting on ([dbIdx], [key]). Caller must hold dataLock.
     */
    private fun earlierWaiterOnLocked(waiter: BlockWaiter?, dbIdx: Int, key: String): Boolean {
        for (w in blockWaiters) {
            if (w === waiter) return false
            if (w.dbIdx == dbIdx && key in w.keys) return true
        }
        return false
    }

    /**
     * One pop attempt across [keys] in order. Returns listOf(key, value),
     * an ErrReply for WRONGTYPE (first existing non-list key reached), or
     * null when nothing can be popped right now. Caller must hold dataLock.
     */
    private fun tryPopForWaiterLocked(
        waiter: BlockWaiter?,
        dbIdx: Int,
        keys: List<String>,
        fromLeft: Boolean
    ): Any? {
        val map = dbs[dbIdx]
        for (key in keys) {
            val e = getLiveEntry(map, key) ?: continue
            if (e !is ValueEntry.ListVal) {
                return ErrReply("WRONGTYPE Operation against a key holding the wrong kind of value")
            }
            if (e.list.isEmpty()) continue
            if (earlierWaiterOnLocked(waiter, dbIdx, key)) continue
            val v = if (fromLeft) e.list.removeAt(0) else e.list.removeAt(e.list.lastIndex)
            return listOf(key, v)
        }
        return null
    }

    private fun blockingPop(dbIdx: Int, keys: List<String>, fromLeft: Boolean, timeoutSec: Double): Any? {
        val deadlineMs = if (timeoutSec == 0.0) {
            Long.MAX_VALUE
        } else {
            System.currentTimeMillis() + (timeoutSec * 1000.0).toLong().coerceAtLeast(1L)
        }
        val waiter = BlockWaiter(dbIdx, keys)
        synchronized(dataLock) {
            blockWaiters.addLast(waiter)
            try {
                while (true) {
                    val res = tryPopForWaiterLocked(waiter, dbIdx, keys, fromLeft)
                    if (res != null) return res
                    if (!running.get()) return NilArrayReply
                    val remainingMs = deadlineMs - System.currentTimeMillis()
                    if (remainingMs <= 0L) return NilArrayReply
                    try {
                        // wait() releases dataLock, so other clients keep
                        // running; pushes notifyAll() on dataLock. The 1s
                        // slice bounds how long a stopped server can leave
                        // this thread parked.
                        (dataLock as Object).wait(remainingMs.coerceAtMost(1000L))
                    } catch (_: InterruptedException) {
                        return NilArrayReply
                    }
                }
            } finally {
                blockWaiters.remove(waiter)
                // If this waiter was head-of-line for a key that still has
                // elements (or it just timed out), let the next waiter try.
                (dataLock as Object).notifyAll()
            }
        }
    }

    /** Sentinel: source list empty (or FIFO-blocked), keep waiting. */
    private object WaitSentinel

    /**
     * One LMOVE/BLMOVE attempt. Returns the moved element, an ErrReply, or
     * [WaitSentinel]. A null [waiter] is plain LMOVE and does not queue
     * behind blocking waiters. Caller must hold dataLock.
     */
    private fun tryMoveLocked(
        waiter: BlockWaiter?,
        dbIdx: Int,
        src: String,
        dst: String,
        fromLeft: Boolean,
        toLeft: Boolean
    ): Any? {
        val map = dbs[dbIdx]
        val srcEntry = getLiveEntry(map, src) ?: return WaitSentinel
        if (srcEntry !is ValueEntry.ListVal) {
            return ErrReply("WRONGTYPE Operation against a key holding the wrong kind of value")
        }
        if (srcEntry.list.isEmpty()) return WaitSentinel
        val dstEntry = if (src == dst) srcEntry else getLiveEntry(map, dst)
        if (dstEntry != null && dstEntry !is ValueEntry.ListVal) {
            return ErrReply("WRONGTYPE Operation against a key holding the wrong kind of value")
        }
        if (waiter != null && earlierWaiterOnLocked(waiter, dbIdx, src)) return WaitSentinel
        val v = if (fromLeft) srcEntry.list.removeAt(0) else srcEntry.list.removeAt(srcEntry.list.lastIndex)
        val dstList = (dstEntry as? ValueEntry.ListVal)
            ?: ValueEntry.ListVal().also { map[dst] = it }
        if (toLeft) dstList.list.add(0, v) else dstList.list.add(v)
        // The destination push can satisfy BLPOP/BRPOP/BLMOVE waiters.
        (dataLock as Object).notifyAll()
        return v
    }

    private fun blockingMove(
        dbIdx: Int,
        src: String,
        dst: String,
        fromLeft: Boolean,
        toLeft: Boolean,
        timeoutSec: Double
    ): Any? {
        val deadlineMs = if (timeoutSec == 0.0) {
            Long.MAX_VALUE
        } else {
            System.currentTimeMillis() + (timeoutSec * 1000.0).toLong().coerceAtLeast(1L)
        }
        val waiter = BlockWaiter(dbIdx, listOf(src))
        synchronized(dataLock) {
            blockWaiters.addLast(waiter)
            try {
                while (true) {
                    val res = tryMoveLocked(waiter, dbIdx, src, dst, fromLeft, toLeft)
                    if (res !== WaitSentinel) return res
                    if (!running.get()) return null
                    val remainingMs = deadlineMs - System.currentTimeMillis()
                    if (remainingMs <= 0L) return null
                    try {
                        (dataLock as Object).wait(remainingMs.coerceAtMost(1000L))
                    } catch (_: InterruptedException) {
                        return null
                    }
                }
            } finally {
                blockWaiters.remove(waiter)
                (dataLock as Object).notifyAll()
            }
        }
    }

    private class ErrReply(val msg: String)
    private class SimpleReply(val msg: String)

    /** RESP nil array (*-1), e.g. a BLPOP/BRPOP timeout. */
    private object NilArrayReply

    private fun getLiveEntry(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry? {
        val e = map[key] ?: return null
        if (e.expiresAtMs in 1..System.currentTimeMillis()) {
            map.remove(key)
            expiredKeysCount.incrementAndGet()
            return null
        }
        return e
    }

    private fun executeCommandTimed(
        dbIdx: Int,
        user: String,
        cmd: List<String>,
        onSelectDb: (Int) -> Unit
    ): Any? {
        val t0 = System.nanoTime()
        val res = executeCommand(dbIdx, user, cmd, onSelectDb)
        val durUs = (System.nanoTime() - t0) / 1000L
        if (durUs >= 10_000L) {
            synchronized(slowlog) {
                if (slowlog.size >= 32) slowlog.removeLast()
                slowlog.addFirst(SlowLogItem(slowlogId.incrementAndGet(), System.currentTimeMillis() / 1000L, durUs, cmd))
            }
        }
        return res
    }

    /**
     * Atomic in-process dedup replay used by bridge_replay_op when running on Kotlin engine.
     */
    fun atomicDedupReplay(
        dbIdx: Int,
        markerKey: String,
        markerTtlSec: Long,
        cmd: List<String>
    ): Pair<Boolean, Any?> {
        val map = dbs[dbIdx.coerceIn(0, 31)]
        synchronized(dataLock) {
            if (getLiveEntry(map, markerKey) != null) {
                return true to "DUPLICATE"
            }
            val expMs = System.currentTimeMillis() + markerTtlSec * 1000L
            map[markerKey] = ValueEntry.Str("pending", expMs)
            val res = executeCommand(dbIdx, "rr_admin", cmd) {}
            if (res is ErrReply) {
                map.remove(markerKey)
                throw RedisProtocolException(res.msg)
            }
            map[markerKey] = ValueEntry.Str("1", expMs)
            return false to if (res is SimpleReply) res.msg else res
        }
    }

    private fun executeCommand(
        dbIdx: Int,
        user: String,
        cmd: List<String>,
        onSelectDb: (Int) -> Unit
    ): Any? {
        totalCommandsProcessed.incrementAndGet()
        recordOpSample()
        val cu = cmd[0].uppercase()
        val args = cmd.drop(1)
        // Lazy: read-only commands (PING/GET/ECHO/DBSIZE/...) never touch
        // config at all; writes/ACL/CONFIG/INFO use the cached snapshot.
        val cfg by lazy { configCached() }

        val isWrite = cu in com.redrelay.android.core.CommandSecurityGuard.WRITE_CMDS ||
            cu in com.redrelay.android.core.CommandSecurityGuard.DELETE_CMDS ||
            cu == "FLUSHDB" || cu == "FLUSHALL" ||
            cu == "PUBLISH" || cu == "BLPOP" || cu == "BRPOP" || cu == "LMOVE" || cu == "BLMOVE"
        if (isWrite && cfg.writeFenced && user != "rr_admin") {
            return ErrReply("NOPERM No permissions to execute '$cu' while node is write-fenced")
        }
        if (cu == "ACL" || cu == "CONFIG" || cu == "INFO") {
            // Evaluate the lazy config before taking dataLock below, so a
            // config load can never stall every other command.
            @Suppress("UNUSED_EXPRESSION")
            cfg.writeFenced
        }

        // Pub/Sub delivery writes to subscriber sockets and must not run
        // under dataLock, so PUBLISH/PUBSUB dispatch before taking it.
        // (Socket clients reach PUBLISH/PUBSUB through here too; only the
        // subscribe family and blocking forms are intercepted earlier, in
        // handleClient, because they own per-connection state.)
        when (cu) {
            "PUBLISH" -> {
                if (args.size != 2) return ErrReply("ERR wrong number of arguments for 'publish' command")
                return publishMessage(args[0], args[1])
            }
            "PUBSUB" -> return handlePubSub(args)
            "SUBSCRIBE", "PSUBSCRIBE", "UNSUBSCRIBE", "PUNSUBSCRIBE" ->
                return ErrReply("ERR $cu is only supported on a direct client connection")
        }

        val map = dbs[dbIdx]
        val reply: Any? = synchronized(dataLock) {
            when (cu) {
                "PING" -> if (args.isEmpty()) SimpleReply("PONG") else args[0]
                "ECHO" -> args.firstOrNull() ?: ""
                "SELECT" -> {
                    val idx = args.firstOrNull()?.toIntOrNull() ?: return ErrReply("ERR invalid DB index")
                    val maxDbs = cfg.configuredDbCount.coerceIn(1, 32)
                    if (idx !in 0 until maxDbs) return ErrReply("ERR DB index is out of range")
                    onSelectDb(idx)
                    SimpleReply("OK")
                }
                "ACL" -> handleAcl(args, user, cfg)
                "CONFIG" -> handleConfig(args, cfg)
                "INFO" -> buildInfoString(cfg)
                "TIME" -> {
                    val nowMs = System.currentTimeMillis()
                    listOf((nowMs / 1000L).toString(), ((nowMs % 1000L) * 1000L).toString())
                }
                "SLOWLOG" -> when (args.firstOrNull()?.uppercase()) {
                    "LEN" -> synchronized(slowlog) { slowlog.size.toLong() }
                    "RESET" -> { synchronized(slowlog) { slowlog.clear() }; SimpleReply("OK") }
                    else -> synchronized(slowlog) {
                        val cnt = args.getOrNull(1)?.toIntOrNull() ?: 10
                        slowlog.take(cnt).map { listOf(it.id, it.tsSec, it.durationUs, it.cmd) }
                    }
                }
                "LASTSAVE" -> startedAtMs / 1000L
                "BGSAVE" -> {
                    runCatching { executor.execute { runCatching { saveSnapshotToDisk(storeFile) } } }
                        .onFailure { saveSnapshotToDisk(storeFile) }
                    SimpleReply("Background saving started")
                }
                "SAVE" -> {
                    saveSnapshotToDisk(storeFile)
                    SimpleReply("OK")
                }
                "SHUTDOWN" -> {
                    saveSnapshotToDisk(storeFile)
                    SimpleReply("OK")
                }
                "DBSIZE" -> {
                    val now = System.currentTimeMillis()
                    map.entries.removeIf { it.value.expiresAtMs in 1..now }
                    map.size.toLong()
                }
                "FLUSHDB" -> {
                    map.clear()
                    SimpleReply("OK")
                }
                "FLUSHALL" -> {
                    dbs.forEach { it.clear() }
                    SimpleReply("OK")
                }
                "GET" -> {
                    val k = args.getOrNull(0) ?: return ErrReply("ERR wrong number of arguments")
                    val e = getLiveEntry(map, k)
                    if (e == null) { keyspaceMisses.incrementAndGet(); null }
                    else if (e is ValueEntry.Str) { keyspaceHits.incrementAndGet(); e.value }
                    else ErrReply("WRONGTYPE Operation against a key holding the wrong kind of value")
                }
                "MGET" -> args.map { k ->
                    val e = getLiveEntry(map, k)
                    if (e is ValueEntry.Str) { keyspaceHits.incrementAndGet(); e.value } else { keyspaceMisses.incrementAndGet(); null }
                }
                "SET" -> {
                    if (args.size < 2) return ErrReply("ERR wrong number of arguments")
                    val k = args[0]
                    val v = args[1]
                    var expMs = -1L
                    var nx = false
                    var xx = false
                    var getOld = false
                    var keepTtl = false
                    var i = 2
                    while (i < args.size) {
                        when (args[i].uppercase()) {
                            "EX" -> { expMs = System.currentTimeMillis() + (args.getOrNull(++i)?.toLongOrNull() ?: 0L) * 1000L }
                            "PX" -> { expMs = System.currentTimeMillis() + (args.getOrNull(++i)?.toLongOrNull() ?: 0L) }
                            "NX" -> nx = true
                            "XX" -> xx = true
                            "GET" -> getOld = true
                            "KEEPTTL" -> keepTtl = true
                        }
                        i++
                    }
                    val prev = getLiveEntry(map, k)
                    val oldVal = (prev as? ValueEntry.Str)?.value
                    if (nx && prev != null) return if (getOld) oldVal else null
                    if (xx && prev == null) return if (getOld) oldVal else null
                    if (keepTtl && prev != null) expMs = prev.expiresAtMs
                    map[k] = ValueEntry.Str(v, expMs)
                    if (getOld) oldVal else SimpleReply("OK")
                }
                "SETEX" -> {
                    if (args.size < 3) return ErrReply("ERR wrong number of arguments")
                    val sec = args[1].toLongOrNull() ?: return ErrReply("ERR invalid expire time")
                    map[args[0]] = ValueEntry.Str(args[2], System.currentTimeMillis() + sec * 1000L)
                    SimpleReply("OK")
                }
                "PSETEX" -> {
                    if (args.size < 3) return ErrReply("ERR wrong number of arguments")
                    val ms = args[1].toLongOrNull() ?: return ErrReply("ERR invalid expire time")
                    map[args[0]] = ValueEntry.Str(args[2], System.currentTimeMillis() + ms)
                    SimpleReply("OK")
                }
                "SETNX" -> {
                    if (args.size < 2) return ErrReply("ERR wrong number of arguments")
                    if (getLiveEntry(map, args[0]) != null) 0L
                    else { map[args[0]] = ValueEntry.Str(args[1]); 1L }
                }
                "MSET", "MSETNX" -> {
                    if (args.size % 2 != 0) return ErrReply("ERR wrong number of arguments")
                    if (cu == "MSETNX") {
                        for (i in args.indices step 2) {
                            if (getLiveEntry(map, args[i]) != null) return 0L
                        }
                    }
                    for (i in args.indices step 2) map[args[i]] = ValueEntry.Str(args[i + 1])
                    if (cu == "MSETNX") 1L else SimpleReply("OK")
                }
                "GETSET" -> {
                    val prev = (getLiveEntry(map, args[0]) as? ValueEntry.Str)?.value
                    map[args[0]] = ValueEntry.Str(args[1])
                    prev
                }
                "GETDEL" -> {
                    val prev = (getLiveEntry(map, args[0]) as? ValueEntry.Str)?.value
                    map.remove(args[0])
                    prev
                }
                "APPEND" -> {
                    val cur = (getLiveEntry(map, args[0]) as? ValueEntry.Str)?.value ?: ""
                    val next = cur + args[1]
                    val ttl = map[args[0]]?.expiresAtMs ?: -1L
                    map[args[0]] = ValueEntry.Str(next, ttl)
                    next.toByteArray(Charsets.UTF_8).size.toLong()
                }
                "SETRANGE" -> {
                    val offset = args.getOrNull(1)?.toIntOrNull()?.coerceAtLeast(0) ?: return ErrReply("ERR invalid offset")
                    val patch = args.getOrNull(2).orEmpty()
                    val cur = (getLiveEntry(map, args[0]) as? ValueEntry.Str)?.value ?: ""
                    val padded = if (cur.length < offset) cur.padEnd(offset, '\u0000') else cur
                    val next = padded.substring(0, offset) + patch + if (padded.length > offset + patch.length) padded.substring(offset + patch.length) else ""
                    map[args[0]] = ValueEntry.Str(next, map[args[0]]?.expiresAtMs ?: -1L)
                    next.toByteArray(Charsets.UTF_8).size.toLong()
                }
                "STRLEN" -> ((getLiveEntry(map, args[0]) as? ValueEntry.Str)?.value?.toByteArray(Charsets.UTF_8)?.size ?: 0).toLong()
                "INCR", "DECR", "INCRBY", "DECRBY" -> {
                    val delta = when (cu) {
                        "INCR" -> 1L
                        "DECR" -> -1L
                        "INCRBY" -> args.getOrNull(1)?.toLongOrNull() ?: return ErrReply("ERR value is not an integer")
                        else -> -(args.getOrNull(1)?.toLongOrNull() ?: return ErrReply("ERR value is not an integer"))
                    }
                    val cur = getLiveEntry(map, args[0])
                    val num = when (cur) {
                        null -> 0L
                        is ValueEntry.Str -> cur.value.toLongOrNull() ?: return ErrReply("ERR value is not an integer or out of range")
                        else -> return ErrReply("WRONGTYPE")
                    }
                    val next = num + delta
                    map[args[0]] = ValueEntry.Str(next.toString(), cur?.expiresAtMs ?: -1L)
                    next
                }
                "INCRBYFLOAT" -> {
                    val delta = args.getOrNull(1)?.toDoubleOrNull() ?: return ErrReply("ERR value is not a valid float")
                    val cur = getLiveEntry(map, args[0])
                    val num = when (cur) {
                        null -> 0.0
                        is ValueEntry.Str -> cur.value.toDoubleOrNull() ?: return ErrReply("ERR value is not a valid float")
                        else -> return ErrReply("WRONGTYPE")
                    }
                    val next = (num + delta).toString()
                    map[args[0]] = ValueEntry.Str(next, cur?.expiresAtMs ?: -1L)
                    next
                }
                "DEL", "UNLINK" -> {
                    var cnt = 0L
                    for (k in args) if (map.remove(k) != null) cnt++
                    cnt
                }
                "EXISTS" -> args.count { getLiveEntry(map, it) != null }.toLong()
                "TYPE" -> when (getLiveEntry(map, args.getOrNull(0).orEmpty())) {
                    null -> SimpleReply("none")
                    is ValueEntry.Str -> SimpleReply("string")
                    is ValueEntry.Hash -> SimpleReply("hash")
                    is ValueEntry.ListVal -> SimpleReply("list")
                    is ValueEntry.SetVal -> SimpleReply("set")
                    is ValueEntry.ZSetVal -> SimpleReply("zset")
                    is ValueEntry.StreamVal -> SimpleReply("stream")
                }
                "EXPIRE", "PEXPIRE", "EXPIREAT" -> {
                    val e = getLiveEntry(map, args[0]) ?: return 0L
                    val v = args[1].toLongOrNull() ?: return ErrReply("ERR invalid expire")
                    e.expiresAtMs = when (cu) {
                        "EXPIRE" -> System.currentTimeMillis() + v * 1000L
                        "PEXPIRE" -> System.currentTimeMillis() + v
                        else -> v * 1000L
                    }
                    1L
                }
                "PERSIST" -> {
                    val e = getLiveEntry(map, args[0]) ?: return 0L
                    if (e.expiresAtMs > 0) { e.expiresAtMs = -1L; 1L } else 0L
                }
                "TTL", "PTTL" -> {
                    val e = getLiveEntry(map, args[0]) ?: return -2L
                    if (e.expiresAtMs <= 0) return -1L
                    val rem = (e.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(1L)
                    if (cu == "TTL") (rem + 999L) / 1000L else rem
                }
                "DUMP" -> {
                    val k = args.getOrNull(0) ?: return ErrReply("ERR wrong number of arguments for 'dump' command")
                    val e = getLiveEntry(map, k) ?: return null
                    val pe = when (e) {
                        is ValueEntry.Str -> PersistEntry("str", e.expiresAtMs, str = e.value)
                        is ValueEntry.Hash -> PersistEntry("hash", e.expiresAtMs, hash = LinkedHashMap(e.map))
                        is ValueEntry.ListVal -> PersistEntry("list", e.expiresAtMs, list = e.list.toList())
                        is ValueEntry.SetVal -> PersistEntry("set", e.expiresAtMs, set = e.set.toList())
                        is ValueEntry.ZSetVal -> PersistEntry("zset", e.expiresAtMs, zset = LinkedHashMap(e.map))
                        is ValueEntry.StreamVal -> PersistEntry("str", e.expiresAtMs, str = gson.toJson(e.entries.map { mapOf("id" to it.first, "fields" to it.second) }))
                    }
                    "RRD1:" + java.util.Base64.getEncoder().encodeToString(gson.toJson(pe).toByteArray(Charsets.UTF_8))
                }
                "RESTORE" -> {
                    if (args.size < 3) return ErrReply("ERR wrong number of arguments for 'restore' command")
                    val k = args[0]
                    val ttlMs = args[1].toLongOrNull() ?: return ErrReply("ERR invalid ttl")
                    val rawPayload = args[2]
                    val replace = args.drop(3).any { it.equals("REPLACE", ignoreCase = true) }
                    if (!replace && getLiveEntry(map, k) != null) return ErrReply("BUSYKEY Target key name already exists.")
                    val jsonStr = if (rawPayload.startsWith("RRD1:")) {
                        runCatching { String(java.util.Base64.getDecoder().decode(rawPayload.removePrefix("RRD1:")), Charsets.UTF_8) }.getOrNull()
                    } else null
                    val pe = jsonStr?.let { runCatching { gson.fromJson(it, PersistEntry::class.java) }.getOrNull() }
                        ?: return ErrReply("ERR DUMP payload version or checksum are wrong")
                    val expMs = if (ttlMs > 0L) System.currentTimeMillis() + ttlMs else -1L
                    val restored: ValueEntry = when (pe.type) {
                        "str" -> ValueEntry.Str(pe.str ?: "", expMs)
                        "hash" -> ValueEntry.Hash(LinkedHashMap(pe.hash ?: emptyMap()), expMs)
                        "list" -> ValueEntry.ListVal((pe.list ?: emptyList()).toMutableList(), expMs)
                        "set" -> ValueEntry.SetVal(LinkedHashSet(pe.set ?: emptyList()), expMs)
                        "zset" -> ValueEntry.ZSetVal(LinkedHashMap(pe.zset ?: emptyMap()), expMs)
                        else -> return ErrReply("ERR unsupported DUMP payload type")
                    }
                    map[k] = restored
                    if (restored is ValueEntry.ListVal) (dataLock as Object).notifyAll()
                    SimpleReply("OK")
                }
                "RENAME", "RENAMENX" -> {
                    val src = getLiveEntry(map, args[0]) ?: return ErrReply("ERR no such key")
                    if (cu == "RENAMENX" && getLiveEntry(map, args[1]) != null) return 0L
                    map.remove(args[0])
                    map[args[1]] = src
                    if (src is ValueEntry.ListVal) (dataLock as Object).notifyAll()
                    if (cu == "RENAMENX") 1L else SimpleReply("OK")
                }
                "COPY" -> {
                    val src = getLiveEntry(map, args.getOrNull(0).orEmpty()) ?: return 0L
                    val dst = args.getOrNull(1).orEmpty()
                    val replace = args.any { it.equals("REPLACE", ignoreCase = true) }
                    if (!replace && getLiveEntry(map, dst) != null) return 0L
                    map[dst] = when (src) {
                        is ValueEntry.Str -> ValueEntry.Str(src.value, src.expiresAtMs)
                        is ValueEntry.Hash -> ValueEntry.Hash(LinkedHashMap(src.map), src.expiresAtMs)
                        is ValueEntry.ListVal -> ValueEntry.ListVal(src.list.toMutableList(), src.expiresAtMs)
                        is ValueEntry.SetVal -> ValueEntry.SetVal(LinkedHashSet(src.set), src.expiresAtMs)
                        is ValueEntry.ZSetVal -> ValueEntry.ZSetVal(LinkedHashMap(src.map), src.expiresAtMs)
                        is ValueEntry.StreamVal -> ValueEntry.StreamVal(src.entries.toMutableList(), src.seq, src.expiresAtMs)
                    }
                    if (src is ValueEntry.ListVal) (dataLock as Object).notifyAll()
                    1L
                }
                "RANDOMKEY" -> {
                    val now = System.currentTimeMillis()
                    map.entries.firstOrNull { it.value.expiresAtMs <= 0 || it.value.expiresAtMs > now }?.key
                }
                "SCAN" -> handleScan(map, args)
                "MEMORY" -> {
                    if (args.firstOrNull()?.uppercase() == "USAGE") {
                        val k = args.getOrNull(1) ?: return null
                        val e = getLiveEntry(map, k) ?: return null
                        estimateEntryBytes(k, e)
                    } else 0L
                }
                "OBJECT" -> {
                    if (args.firstOrNull()?.uppercase() == "ENCODING") {
                        when (getLiveEntry(map, args.getOrNull(1).orEmpty())) {
                            null -> null
                            is ValueEntry.Str -> "embstr"
                            is ValueEntry.Hash -> "listpack"
                            is ValueEntry.ListVal -> "quicklist"
                            is ValueEntry.SetVal -> "listpack"
                            is ValueEntry.ZSetVal -> "skiplist"
                            is ValueEntry.StreamVal -> "stream"
                        }
                    } else null
                }
                "HSET", "HMSET", "HSETNX" -> {
                    val k = args[0]
                    val e = getOrCreateHash(map, k) ?: return ErrReply("WRONGTYPE")
                    if (cu == "HSETNX") {
                        val f = args[1]
                        return if (e.map.containsKey(f)) 0L else { e.map[f] = args[2]; 1L }
                    }
                    var added = 0L
                    for (i in 1 until args.size step 2) {
                        val f = args[i]
                        val v = args.getOrNull(i + 1) ?: ""
                        if (!e.map.containsKey(f)) added++
                        e.map[f] = v
                    }
                    if (cu == "HMSET") SimpleReply("OK") else added
                }
                "HGET" -> (getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map?.get(args[1])
                "HMGET" -> {
                    val h = (getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map
                    args.drop(1).map { h?.get(it) }
                }
                "HGETALL" -> {
                    val h = (getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map ?: return emptyList<String>()
                    h.entries.flatMap { listOf(it.key, it.value) }
                }
                "HKEYS" -> ((getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map?.keys?.toList() ?: emptyList<String>())
                "HVALS" -> ((getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map?.values?.toList() ?: emptyList<String>())
                "HEXISTS" -> if ((getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map?.containsKey(args[1]) == true) 1L else 0L
                "HLEN" -> ((getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map?.size ?: 0).toLong()
                "HDEL" -> {
                    val h = (getLiveEntry(map, args[0]) as? ValueEntry.Hash)?.map ?: return 0L
                    var removed = 0L
                    for (f in args.drop(1)) if (h.remove(f) != null) removed++
                    removed
                }
                "HINCRBY" -> {
                    val e = getOrCreateHash(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    val d = args[2].toLongOrNull() ?: return ErrReply("ERR invalid int")
                    val next = (e.map[args[1]]?.toLongOrNull() ?: 0L) + d
                    e.map[args[1]] = next.toString()
                    next
                }
                "HINCRBYFLOAT" -> {
                    val e = getOrCreateHash(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    val d = args[2].toDoubleOrNull() ?: return ErrReply("ERR invalid float")
                    val next = ((e.map[args[1]]?.toDoubleOrNull() ?: 0.0) + d).toString()
                    e.map[args[1]] = next
                    next
                }
                "LPUSH", "RPUSH" -> {
                    val e = getOrCreateList(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    for (v in args.drop(1)) {
                        if (cu == "LPUSH") e.list.add(0, v) else e.list.add(v)
                    }
                    // Wake BLPOP/BRPOP/BLMOVE waiters; the length reply is
                    // computed while still holding dataLock, so it is the
                    // length right after the push, before any waiter pops.
                    (dataLock as Object).notifyAll()
                    e.list.size.toLong()
                }
                "BLPOP", "BRPOP" -> {
                    // Non-blocking form, reached from MULTI/EXEC and atomic
                    // dedup replay; direct clients block in handleClient.
                    if (args.size < 2) return ErrReply("ERR wrong number of arguments for '${cu.lowercase()}' command")
                    val timeoutSec = parseTimeoutSec(args.last())
                        ?: return ErrReply("ERR timeout is not a float or out of range")
                    if (timeoutSec < 0) return ErrReply("ERR timeout is negative")
                    tryPopForWaiterLocked(null, dbIdx, args.dropLast(1), cu == "BLPOP") ?: NilArrayReply
                }
                "LMOVE", "BLMOVE" -> {
                    val expected = if (cu == "LMOVE") 4 else 5
                    if (args.size != expected) {
                        return ErrReply("ERR wrong number of arguments for '${cu.lowercase()}' command")
                    }
                    val fromLeft = parseSide(args[2]) ?: return ErrReply("ERR syntax error")
                    val toLeft = parseSide(args[3]) ?: return ErrReply("ERR syntax error")
                    if (cu == "BLMOVE") {
                        val timeoutSec = parseTimeoutSec(args[4])
                            ?: return ErrReply("ERR timeout is not a float or out of range")
                        if (timeoutSec < 0) return ErrReply("ERR timeout is negative")
                    }
                    val moved = tryMoveLocked(null, dbIdx, args[0], args[1], fromLeft, toLeft)
                    if (moved === WaitSentinel) null else moved
                }
                "LPOP", "RPOP" -> {
                    val e = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal) ?: return null
                    if (e.list.isEmpty()) return null
                    if (cu == "LPOP") e.list.removeAt(0) else e.list.removeAt(e.list.lastIndex)
                }
                "LLEN" -> ((getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list?.size ?: 0).toLong()
                "LINDEX" -> {
                    val l = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list ?: return null
                    var idx = args[1].toIntOrNull() ?: return null
                    if (idx < 0) idx += l.size
                    l.getOrNull(idx)
                }
                "LRANGE" -> {
                    val l = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list ?: return emptyList<String>()
                    if (l.isEmpty()) return emptyList<String>()
                    var s = args[1].toIntOrNull() ?: 0
                    var eIdx = args[2].toIntOrNull() ?: -1
                    if (s < 0) s = (l.size + s).coerceAtLeast(0)
                    if (eIdx < 0) eIdx += l.size
                    eIdx = eIdx.coerceAtMost(l.lastIndex)
                    if (s > eIdx || s >= l.size) emptyList<String>() else l.subList(s, eIdx + 1).toList()
                }
                "LSET" -> {
                    val l = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list ?: return ErrReply("ERR no such key")
                    var idx = args[1].toIntOrNull() ?: return ErrReply("ERR invalid index")
                    if (idx < 0) idx += l.size
                    if (idx !in l.indices) return ErrReply("ERR index out of range")
                    l[idx] = args[2]
                    SimpleReply("OK")
                }
                "LTRIM" -> {
                    val l = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list ?: return SimpleReply("OK")
                    var s = args[1].toIntOrNull() ?: 0
                    var eIdx = args[2].toIntOrNull() ?: -1
                    if (s < 0) s = (l.size + s).coerceAtLeast(0)
                    if (eIdx < 0) eIdx += l.size
                    val sliced = if (s > eIdx || s >= l.size) emptyList() else l.subList(s, eIdx.coerceAtMost(l.lastIndex) + 1).toList()
                    l.clear(); l.addAll(sliced)
                    SimpleReply("OK")
                }
                "LREM" -> {
                    val l = (getLiveEntry(map, args[0]) as? ValueEntry.ListVal)?.list ?: return 0L
                    val target = args.getOrNull(2) ?: ""
                    var removed = 0L
                    val it = l.iterator()
                    while (it.hasNext()) {
                        if (it.next() == target) { it.remove(); removed++ }
                    }
                    removed
                }
                "SADD", "PFADD" -> {
                    val e = getOrCreateSet(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    var added = 0L
                    for (m in args.drop(1)) if (e.set.add(m)) added++
                    if (cu == "PFADD") (if (added > 0) 1L else 0L) else added
                }
                "SMEMBERS" -> ((getLiveEntry(map, args[0]) as? ValueEntry.SetVal)?.set?.toList() ?: emptyList<String>())
                "SISMEMBER" -> if ((getLiveEntry(map, args[0]) as? ValueEntry.SetVal)?.set?.contains(args[1]) == true) 1L else 0L
                "SCARD" -> ((getLiveEntry(map, args[0]) as? ValueEntry.SetVal)?.set?.size ?: 0).toLong()
                "SREM" -> {
                    val s = (getLiveEntry(map, args[0]) as? ValueEntry.SetVal)?.set ?: return 0L
                    var removed = 0L
                    for (m in args.drop(1)) if (s.remove(m)) removed++
                    removed
                }
                "SPOP" -> {
                    val s = (getLiveEntry(map, args[0]) as? ValueEntry.SetVal)?.set ?: return null
                    val first = s.firstOrNull() ?: return null
                    s.remove(first)
                    first
                }
                "ZADD" -> {
                    val e = getOrCreateZSet(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    var added = 0L
                    for (i in 1 until args.size step 2) {
                        val sc = args[i].toDoubleOrNull() ?: continue
                        val mem = args.getOrNull(i + 1) ?: continue
                        if (!e.map.containsKey(mem)) added++
                        e.map[mem] = sc
                    }
                    added
                }
                "ZINCRBY" -> {
                    val e = getOrCreateZSet(map, args[0]) ?: return ErrReply("WRONGTYPE")
                    val inc = args.getOrNull(1)?.toDoubleOrNull() ?: return ErrReply("ERR invalid float")
                    val mem = args.getOrNull(2).orEmpty()
                    val next = (e.map[mem] ?: 0.0) + inc
                    e.map[mem] = next
                    next.toString()
                }
                "ZCARD" -> ((getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map?.size ?: 0).toLong()
                "ZSCORE" -> (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map?.get(args[1])?.toString()
                "ZRANK" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return null
                    val sorted = z.entries.sortedWith(compareBy<Map.Entry<String, Double>> { it.value }.thenBy { it.key })
                    val idx = sorted.indexOfFirst { it.key == args.getOrNull(1) }
                    if (idx < 0) null else idx.toLong()
                }
                "ZRANGE", "ZREVRANGE" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return emptyList<String>()
                    val withScores = args.any { it.equals("WITHSCORES", ignoreCase = true) }
                    val sorted = z.entries.sortedWith(compareBy<Map.Entry<String, Double>> { it.value }.thenBy { it.key })
                        .let { if (cu == "ZREVRANGE") it.asReversed() else it }
                    if (sorted.isEmpty()) return emptyList<String>()
                    var s = args[1].toIntOrNull() ?: 0
                    var eIdx = args[2].toIntOrNull() ?: -1
                    if (s < 0) s = (sorted.size + s).coerceAtLeast(0)
                    if (eIdx < 0) eIdx += sorted.size
                    eIdx = eIdx.coerceAtMost(sorted.lastIndex)
                    if (s > eIdx || s >= sorted.size) return emptyList<String>()
                    val slice = sorted.subList(s, eIdx + 1)
                    if (withScores) slice.flatMap { listOf(it.key, it.value.toString()) } else slice.map { it.key }
                }
                "ZRANGEBYSCORE" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return emptyList<String>()
                    val minS = args.getOrNull(1)?.let { if (it == "-inf") Double.NEGATIVE_INFINITY else it.toDoubleOrNull() } ?: Double.NEGATIVE_INFINITY
                    val maxS = args.getOrNull(2)?.let { if (it == "+inf") Double.POSITIVE_INFINITY else it.toDoubleOrNull() } ?: Double.POSITIVE_INFINITY
                    val withScores = args.any { it.equals("WITHSCORES", ignoreCase = true) }
                    val filtered = z.entries.filter { it.value in minS..maxS }
                        .sortedWith(compareBy<Map.Entry<String, Double>> { it.value }.thenBy { it.key })
                    if (withScores) filtered.flatMap { listOf(it.key, it.value.toString()) } else filtered.map { it.key }
                }
                "ZREM" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return 0L
                    var removed = 0L
                    for (m in args.drop(1)) if (z.remove(m) != null) removed++
                    removed
                }
                "ZREMRANGEBYSCORE" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return 0L
                    val minS = args.getOrNull(1)?.toDoubleOrNull() ?: Double.NEGATIVE_INFINITY
                    val maxS = args.getOrNull(2)?.toDoubleOrNull() ?: Double.POSITIVE_INFINITY
                    var removed = 0L
                    val it = z.entries.iterator()
                    while (it.hasNext()) {
                        if (it.next().value in minS..maxS) { it.remove(); removed++ }
                    }
                    removed
                }
                "ZREMRANGEBYRANK" -> {
                    val z = (getLiveEntry(map, args[0]) as? ValueEntry.ZSetVal)?.map ?: return 0L
                    val sorted = z.entries.sortedWith(compareBy<Map.Entry<String, Double>> { it.value }.thenBy { it.key })
                    if (sorted.isEmpty()) return 0L
                    var s = args.getOrNull(1)?.toIntOrNull() ?: 0
                    var eIdx = args.getOrNull(2)?.toIntOrNull() ?: -1
                    if (s < 0) s = (sorted.size + s).coerceAtLeast(0)
                    if (eIdx < 0) eIdx += sorted.size
                    eIdx = eIdx.coerceAtMost(sorted.lastIndex)
                    if (s > eIdx || s >= sorted.size) return 0L
                    var removed = 0L
                    for (item in sorted.subList(s, eIdx + 1)) {
                        if (z.remove(item.key) != null) removed++
                    }
                    removed
                }
                "XADD" -> {
                    val k = args.getOrNull(0) ?: return ErrReply("ERR wrong number of arguments")
                    val rawId = args.getOrNull(1) ?: "*"
                    val e = getOrCreateStream(map, k) ?: return ErrReply("WRONGTYPE")
                    val id = if (rawId == "*") "${System.currentTimeMillis()}-${++e.seq}" else rawId
                    val fields = LinkedHashMap<String, String>()
                    for (i in 2 until args.size - 1 step 2) fields[args[i]] = args[i + 1]
                    e.entries.add(id to fields)
                    id
                }
                "XDEL" -> {
                    val e = (getLiveEntry(map, args.getOrNull(0).orEmpty()) as? ValueEntry.StreamVal) ?: return 0L
                    val ids = args.drop(1).toSet()
                    val before = e.entries.size
                    e.entries.removeIf { it.first in ids }
                    (before - e.entries.size).toLong()
                }
                "HSCAN", "SSCAN", "ZSCAN" -> {
                    val key = args.getOrNull(0) ?: ""
                    val list = when (val e = getLiveEntry(map, key)) {
                        is ValueEntry.Hash -> e.map.entries.flatMap { listOf(it.key, it.value) }
                        is ValueEntry.SetVal -> e.set.toList()
                        is ValueEntry.ZSetVal -> e.map.entries.flatMap { listOf(it.key, it.value.toString()) }
                        else -> emptyList()
                    }
                    listOf("0", list)
                }
                else -> ErrReply("ERR unknown or unsupported command '$cu' in Kotlin fallback engine")
            }
        }
        if (isWrite && reply !is ErrReply) {
            runCatching { onWriteHook?.invoke(dbIdx, cu, args) }
        }
        return reply
    }

    private fun handleAcl(args: List<String>, user: String, cfg: RedRelayConfig): Any? {
        val sub = args.firstOrNull()?.uppercase() ?: return ErrReply("ERR ACL subcommand required")
        return when (sub) {
            "WHOAMI" -> user
            "SETUSER" -> {
                val target = args.getOrNull(1) ?: return ErrReply("ERR user required")
                val writeAllowed = !args.any { it == "-@write" }
                val pw = args.firstOrNull { it.startsWith(">") }?.drop(1) ?: (aclUsers[target]?.first ?: "")
                aclUsers[target] = pw to writeAllowed
                SimpleReply("OK")
            }
            "GETUSER" -> {
                val target = args.getOrNull(1) ?: return null
                val (_, writeAllowed) = aclUsers[target] ?: ("" to !cfg.writeFenced)
                val cmdsStr = if (target == "rr_admin") "+@all" else if (writeAllowed) "+@all" else "+@all -@write"
                listOf("flags", listOf("on"), "commands", cmdsStr)
            }
            else -> SimpleReply("OK")
        }
    }

    private fun handleConfig(args: List<String>, cfg: RedRelayConfig): Any? {
        val sub = args.firstOrNull()?.uppercase() ?: return ErrReply("ERR CONFIG subcommand required")
        return when (sub) {
            "GET" -> {
                val param = args.getOrNull(1)?.lowercase() ?: "*"
                when (param) {
                    "databases" -> listOf("databases", "32")
                    "maxmemory" -> listOf("maxmemory", runtimeConfigOverrides["maxmemory"] ?: cfg.redisMaxMemory)
                    "maxmemory-policy" -> listOf("maxmemory-policy", runtimeConfigOverrides["maxmemory-policy"] ?: cfg.redisEvictionPolicy)
                    "appendonly" -> listOf("appendonly", runtimeConfigOverrides["appendonly"] ?: if (cfg.aofEnabled) "yes" else "no")
                    else -> emptyList<String>()
                }
            }
            "SET" -> {
                val p = args.getOrNull(1)?.lowercase()
                val v = args.getOrNull(2)
                if (p != null && v != null) runtimeConfigOverrides[p] = v
                SimpleReply("OK")
            }
            else -> SimpleReply("OK")
        }
    }

    private fun handleScan(map: ConcurrentHashMap<String, ValueEntry>, args: List<String>): List<Any> {
        var match = "*"
        var count = 100
        var i = 1
        while (i < args.size) {
            when (args[i].uppercase()) {
                "MATCH" -> match = args.getOrNull(++i) ?: "*"
                "COUNT" -> count = (args.getOrNull(++i)?.toIntOrNull() ?: 100).coerceIn(1, 500)
            }
            i++
        }
        val cursorIdx = args.getOrNull(0)?.toIntOrNull()?.coerceAtLeast(0) ?: 0
        val regex = Regex("^" + match.replace(".", "\\.").replace("*", ".*").replace("?", ".") + "$")
        val now = System.currentTimeMillis()
        val allMatched = map.entries
            .filter { (k, v) -> (v.expiresAtMs <= 0 || v.expiresAtMs > now) && regex.matches(k) }
            .map { it.key }
            .sorted()
        val slice = allMatched.drop(cursorIdx).take(count)
        val nextCursor = if (cursorIdx + slice.size >= allMatched.size) "0" else (cursorIdx + slice.size).toString()
        return listOf(nextCursor, slice)
    }

    private fun estimateEntryBytes(key: String, e: ValueEntry): Long {
        val base = 48L + key.length
        return base + when (e) {
            is ValueEntry.Str -> e.value.length.toLong()
            is ValueEntry.Hash -> e.map.entries.sumOf { (k, v) -> k.length + v.length + 16L }
            is ValueEntry.ListVal -> e.list.sumOf { it.length + 8L }
            is ValueEntry.SetVal -> e.set.sumOf { it.length + 8L }
            is ValueEntry.ZSetVal -> e.map.keys.sumOf { it.length + 24L }
            is ValueEntry.StreamVal -> e.entries.sumOf { 32L + it.second.size * 24L }
        }
    }

    private fun getOrCreateHash(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry.Hash? {
        val cur = getLiveEntry(map, key) ?: ValueEntry.Hash().also { map[key] = it }
        return cur as? ValueEntry.Hash
    }

    private fun getOrCreateList(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry.ListVal? {
        val cur = getLiveEntry(map, key) ?: ValueEntry.ListVal().also { map[key] = it }
        return cur as? ValueEntry.ListVal
    }

    private fun getOrCreateSet(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry.SetVal? {
        val cur = getLiveEntry(map, key) ?: ValueEntry.SetVal().also { map[key] = it }
        return cur as? ValueEntry.SetVal
    }

    private fun getOrCreateZSet(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry.ZSetVal? {
        val cur = getLiveEntry(map, key) ?: ValueEntry.ZSetVal().also { map[key] = it }
        return cur as? ValueEntry.ZSetVal
    }

    private fun getOrCreateStream(map: ConcurrentHashMap<String, ValueEntry>, key: String): ValueEntry.StreamVal? {
        val cur = getLiveEntry(map, key) ?: ValueEntry.StreamVal().also { map[key] = it }
        return cur as? ValueEntry.StreamVal
    }

    private fun buildInfoString(cfg: RedRelayConfig): String {
        val sb = StringBuilder()
        val uptime = ((System.currentTimeMillis() - startedAtMs) / 1000L).coerceAtLeast(1L)
        var usedBytes = 0L
        val now = System.currentTimeMillis()
        synchronized(dataLock) {
            for (idx in 0 until 32) {
                for ((k, v) in dbs[idx]) {
                    if (v.expiresAtMs in 1..now) continue
                    usedBytes += estimateEntryBytes(k, v)
                }
            }
        }
        sb.append("# Server\r\nredis_version:7.2.4-kotlin\r\nuptime_in_seconds:").append(uptime).append("\r\n")
        val blockedClients = synchronized(dataLock) { blockWaiters.size }
        val (pubsubChannels, pubsubPatterns) = synchronized(pubsubLock) {
            channelSubscribers.size to patternSubscribers.values.sumOf { it.size }
        }
        sb.append("# Clients\r\nconnected_clients:").append(activeClientSockets.size.coerceAtLeast(1)).append("\r\n")
        sb.append("blocked_clients:").append(blockedClients).append("\r\n")
        sb.append("pubsub_channels:").append(pubsubChannels).append("\r\n")
        sb.append("pubsub_patterns:").append(pubsubPatterns).append("\r\n")
        sb.append("# Memory\r\nused_memory:").append(usedBytes).append("\r\n")
        sb.append("used_memory_human:").append(formatBytes(usedBytes)).append("\r\n")
        sb.append("used_memory_peak_human:").append(formatBytes(usedBytes)).append("\r\n")
        sb.append("maxmemory:0\r\nmaxmemory_human:").append(runtimeConfigOverrides["maxmemory"] ?: cfg.redisMaxMemory).append("\r\n")
        sb.append("maxmemory_policy:").append(runtimeConfigOverrides["maxmemory-policy"] ?: cfg.redisEvictionPolicy).append("\r\nmem_fragmentation_ratio:1.0\r\n")
        sb.append("# Persistence\r\naof_enabled:").append(if (cfg.aofEnabled) 1 else 0).append("\r\n")
        sb.append("rdb_last_bgsave_status:ok\r\naof_last_write_status:ok\r\n")
        sb.append("rdb_changes_since_last_save:0\r\nlatest_fork_usec:0\r\n")
        sb.append("# Stats\r\ntotal_commands_processed:").append(totalCommandsProcessed.get()).append("\r\n")
        sb.append("instantaneous_ops_per_sec:").append(computeInstantOpsPerSec()).append("\r\n")
        sb.append("keyspace_hits:").append(keyspaceHits.get()).append("\r\n")
        sb.append("keyspace_misses:").append(keyspaceMisses.get()).append("\r\n")
        sb.append("evicted_keys:0\r\nexpired_keys:").append(expiredKeysCount.get()).append("\r\n")
        sb.append("# Cluster\r\ncluster_enabled:0\r\n")
        sb.append("# Keyspace\r\n")
        synchronized(dataLock) {
            for (idx in 0 until 32) {
                val m = dbs[idx]
                if (m.isEmpty()) continue
                var keys = 0
                var expires = 0
                for (v in m.values) {
                    if (v.expiresAtMs in 1..now) continue
                    keys++
                    if (v.expiresAtMs > now) expires++
                }
                if (keys > 0) sb.append("db").append(idx).append(":keys=").append(keys).append(",expires=").append(expires).append(",avg_ttl=0\r\n")
            }
        }
        return sb.toString()
    }

    private fun formatBytes(b: Long): String = when {
        b >= 1024L * 1024L -> "%.2fM".format(b / (1024.0 * 1024.0))
        b >= 1024L -> "%.1fK".format(b / 1024.0)
        else -> "${b}B"
    }

    private fun readCommand(inp: InputStream): List<String>? {
        val first = inp.read()
        if (first == -1) return null
        if (first == '*'.code) {
            val count = readLine(inp).toIntOrNull() ?: return emptyList()
            // Protocol caps: a hostile/buggy local client must not be able
            // to force multi-GB allocations with a single header line.
            if (count !in 0..16_384) throw EOFException("RESP array too large")
            val list = ArrayList<String>(count)
            var totalBytes = 0L
            for (i in 0 until count) {
                val p = inp.read()
                if (p != '$'.code) return emptyList()
                val len = readLine(inp).toIntOrNull() ?: -1
                if (len < 0) { list.add(""); continue }
                if (len > 16 * 1024 * 1024) throw EOFException("RESP bulk string too large")
                totalBytes += len
                if (totalBytes > 32L * 1024 * 1024) throw EOFException("RESP command too large")
                val buf = ByteArray(len)
                var off = 0
                while (off < len) {
                    val r = inp.read(buf, off, len - off)
                    if (r == -1) throw EOFException()
                    off += r
                }
                inp.read(); inp.read()
                list.add(String(buf, Charsets.UTF_8))
            }
            return list
        } else {
            val line = (first.toChar().toString() + readLine(inp)).trim()
            return if (line.isEmpty()) emptyList() else line.split(Regex("\\s+"))
        }
    }

    private fun readLine(inp: InputStream): String {
        val baos = ByteArrayOutputStream(64)
        while (true) {
            val b = inp.read()
            if (b == -1) throw EOFException()
            if (baos.size() > 65_536) throw EOFException("RESP line too long")
            if (b == '\r'.code) {
                val n = inp.read()
                if (n == '\n'.code || n == -1) break
                baos.write(b); baos.write(n)
            } else if (b == '\n'.code) {
                break
            } else {
                baos.write(b)
            }
        }
        return String(baos.toByteArray(), Charsets.UTF_8)
    }

    private fun writeSimple(out: OutputStream, msg: String) {
        out.write("+$msg\r\n".toByteArray(Charsets.UTF_8))
    }

    private fun writeError(out: OutputStream, msg: String) {
        out.write("-$msg\r\n".toByteArray(Charsets.UTF_8))
    }

    private fun writeAny(out: OutputStream, v: Any?) {
        when (v) {
            null -> out.write("$-1\r\n".toByteArray(Charsets.US_ASCII))
            is NilArrayReply -> out.write("*-1\r\n".toByteArray(Charsets.US_ASCII))
            is SimpleReply -> writeSimple(out, v.msg)
            is ErrReply -> writeError(out, v.msg)
            is Long -> out.write(":$v\r\n".toByteArray(Charsets.US_ASCII))
            is Int -> out.write(":$v\r\n".toByteArray(Charsets.US_ASCII))
            is String -> {
                val bytes = v.toByteArray(Charsets.UTF_8)
                out.write("$${bytes.size}\r\n".toByteArray(Charsets.US_ASCII))
                out.write(bytes)
                out.write('\r'.code); out.write('\n'.code)
            }
            is List<*> -> {
                out.write("*${v.size}\r\n".toByteArray(Charsets.US_ASCII))
                for (item in v) writeAny(out, item)
            }
            else -> writeAny(out, v.toString())
        }
    }
}
