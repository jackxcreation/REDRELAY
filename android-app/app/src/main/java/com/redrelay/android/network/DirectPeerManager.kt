package com.redrelay.android.network

import com.google.gson.Gson
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.DeviceCapabilityTuner
import com.redrelay.android.core.GuardException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.InetAddress
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

data class BatterySnapshot(
    val percentage: Int? = null,
    val charging: Boolean = false
)

data class ValidatedPeerTarget(
    val url: String,
    val hostname: String,
    val port: Int,
    val path: String,
    val resolvedAddresses: List<InetAddress>
)

data class PeerSecurityContext(
    val peerSessionId: String,
    val jwt: String,
    val ownerId: String,
    val tokenId: String,
    val logicalNodeId: String,
    val activeNodeId: String,
    val endpointId: String,
    val allowedDbs: List<Int>,
    val role: String,
    val keyPrefix: String,
    val rateLimitPerMin: Int,
    val fencingEpoch: Int,
    val appName: String = ""
)

data class DirectPeerSession(
    val sessionId: String,
    val appName: String,
    val tokenId: String,
    val remoteHost: String,
    val connectedAt: Long,
    val lastActivityAt: Long,
    val commandsCount: Long,
    val allowedDbs: List<Int> = emptyList(),
    val role: String = "readwrite",
    val bytesIn: Long = 0L,
    val bytesOut: Long = 0L
)

class PeerRateLimiter(val rateLimitPerMin: Int) {
    private val effectiveRate = rateLimitPerMin.coerceAtLeast(60)
    private val refillPerMs = effectiveRate.toDouble() / 60_000.0
    val capacity: Double = kotlin.math.ceil(effectiveRate.toDouble() / 6.0).coerceIn(200.0, 2000.0)
    private var tokens: Double = capacity
    private var lastRefillMs: Long = System.currentTimeMillis()
    private val lock = Any()

    fun allow(cost: Int = 1): Boolean = synchronized(lock) {
        val charge = cost.coerceIn(1, 10_000).toDouble()
        val now = System.currentTimeMillis()
        val elapsed = (now - lastRefillMs).coerceAtLeast(0L).toDouble()
        tokens = (tokens + elapsed * refillPerMs).coerceAtMost(capacity)
        lastRefillMs = now
        if (tokens >= charge) {
            tokens -= charge
            true
        } else {
            false
        }
    }
}

sealed class PeerValidationResult {
    data class Ok(val db: Int, val cmdUpper: String) : PeerValidationResult()
    data class Rejected(val code: Int, val error: String) : PeerValidationResult()
}

/**
 * Strict SSRF validator (ALWAYS enabled — no env/config disable switch) and
 * per-peer DB / keyPrefix / command / rate-limit validator.
 */
object DirectPeerSecurity {
    const val DIRECT_PEER_PATH = "/redrelay-peer"
    const val DIRECT_PEER_PORT = 443
    private const val MAX_RANGE_ELEMENTS = 1000
    private const val MAX_MULTI_KEYS = 100
    private const val MAX_SCAN_COUNT = 500

    private val IPV4_LITERAL_REGEX = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$")
    private val VALID_HOSTNAME_REGEX = Regex("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")

    private val ZERO_KEY_CMDS = setOf("PING", "ECHO", "DBSIZE", "TIME")
    private val ALL_ARGS_ARE_KEYS = setOf("MGET", "DEL", "UNLINK", "EXISTS", "TOUCH", "WATCH", "SDIFF", "SINTER", "SUNION")
    private val ALTERNATING_KV_CMDS = setOf("MSET", "MSETNX")
    private val TWO_KEY_CMDS = setOf("RENAME", "RENAMENX", "COPY", "SMOVE", "LMOVE", "RPOPLPUSH")
    private val SINGLE_KEY_CMDS = setOf(
        "GET", "GETDEL", "GETEX", "SET", "SETEX", "PSETEX", "SETNX", "GETSET", "SETRANGE", "SETBIT", "APPEND", "STRLEN",
        "INCR", "INCRBY", "INCRBYFLOAT", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT", "PERSIST", "TTL", "PTTL", "TYPE",
        "HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HEXISTS", "HLEN", "HSET", "HMSET", "HSETNX", "HDEL", "HINCRBY", "HINCRBYFLOAT", "HSCAN",
        "LPUSH", "RPUSH", "LPOP", "RPOP", "LRANGE", "LLEN", "LINDEX", "LSET", "LTRIM", "LREM",
        "SADD", "SREM", "SPOP", "SMEMBERS", "SISMEMBER", "SCARD", "SSCAN",
        "ZADD", "ZREM", "ZRANGE", "ZREVRANGE", "ZSCORE", "ZRANK", "ZCARD", "ZRANGEBYSCORE", "ZINCRBY", "ZREMRANGEBYSCORE", "ZREMRANGEBYRANK", "ZSCAN",
        "PFADD", "XADD", "XDEL"
    )
    private val PREFIX_DELIM = Regex("[:_\\-/]")
    private val WILDCARD_REGEX = Regex("[*?\\[\\]\\\\]")

    fun isPrivateIpv4Bytes(b: ByteArray): Boolean {
        if (b.size != 4) return true
        val o0 = b[0].toInt() and 0xFF
        val o1 = b[1].toInt() and 0xFF
        val o2 = b[2].toInt() and 0xFF
        if (o0 == 0 || o0 == 10 || o0 == 127) return true
        if (o0 == 169 && o1 == 254) return true // link-local / cloud metadata
        if (o0 == 172 && o1 in 16..31) return true // RFC1918
        if (o0 == 192 && o1 == 168) return true // RFC1918
        if (o0 == 100 && o1 in 64..127) return true // CGNAT 100.64.0.0/10
        if (o0 == 192 && o1 == 0 && o2 == 0) return true // IETF protocol assignments
        if (o0 == 192 && o1 == 0 && o2 == 2) return true // TEST-NET-1
        if (o0 == 192 && o1 == 88 && o2 == 99) return true // deprecated 6to4 relay
        if (o0 == 198 && (o1 == 18 || o1 == 19)) return true // benchmarking
        if (o0 == 198 && o1 == 51 && o2 == 100) return true // TEST-NET-2
        if (o0 == 203 && o1 == 0 && o2 == 113) return true // TEST-NET-3
        if (o0 >= 224) return true // multicast / reserved / broadcast
        return false
    }

    fun isPrivateOrReservedAddress(addr: InetAddress): Boolean {
        val raw = addr.address ?: return true
        if (raw.size == 4) return isPrivateIpv4Bytes(raw)
        if (raw.size == 16) {
            val g = IntArray(8) { i ->
                ((raw[i * 2].toInt() and 0xFF) shl 8) or (raw[i * 2 + 1].toInt() and 0xFF)
            }
            fun embeddedV4Private(): Boolean = isPrivateIpv4Bytes(byteArrayOf(raw[12], raw[13], raw[14], raw[15]))

            if (g.all { it == 0 }) return true // ::
            if ((0..6).all { g[it] == 0 } && g[7] == 1) return true // ::1
            // IPv4-mapped ::ffff:a.b.c.d and IPv4-translated ::ffff:0:a.b.c.d
            if ((0..4).all { g[it] == 0 } && (g[5] == 0xffff || (g[4] == 0xffff && g[5] == 0))) return embeddedV4Private()
            // IPv4-compatible ::a.b.c.d
            if ((0..5).all { g[it] == 0 }) return embeddedV4Private()
            if ((g[0] and 0xfe00) == 0xfc00) return true // fc00::/7 ULA
            if ((g[0] and 0xffc0) == 0xfe80) return true // fe80::/10 link-local
            if ((g[0] and 0xff00) == 0xff00) return true // ff00::/8 multicast
            if ((g[0] and 0xffc0) == 0xfec0) return true // fec0::/10 site-local
            if (g[0] == 0x2001 && g[1] == 0x0db8) return true // documentation
            if (g[0] == 0x2001 && g[1] == 0x0002) return true // benchmarking
            if (g[0] == 0x0100 && g[1] == 0 && g[2] == 0 && g[3] == 0) return true // discard 100::/64
            if (g[0] == 0x0064 && g[1] == 0xff9b) return embeddedV4Private() // NAT64
            if (g[0] == 0x2002) {
                val b6 = byteArrayOf((g[1] shr 8).toByte(), (g[1] and 0xFF).toByte(), (g[2] shr 8).toByte(), (g[2] and 0xFF).toByte())
                return isPrivateIpv4Bytes(b6)
            }
            return false
        }
        return true
    }

    fun isBlockedHostname(rawHost: String): Boolean {
        val h = rawHost.lowercase().trim().trimEnd('.').removePrefix("[").removeSuffix("]")
        if (h.isEmpty()) return true
        if (h == "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true
        if (h.contains(":")) return true // IPv6 literal
        if (IPV4_LITERAL_REGEX.matches(h)) return true // IPv4 literal
        if (!h.contains(".") || h.length > 253) return true
        return !VALID_HOSTNAME_REGEX.matches(h)
    }

    fun validateDirectAcceptUrl(
        rawUrl: String,
        dnsResolver: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) }
    ): ValidatedPeerTarget {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) throw GuardException("Missing directAcceptUrl", 400, "SSRF_INVALID_URL")
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw GuardException("Invalid directAcceptUrl", 400, "SSRF_INVALID_URL")
        }
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "wss") {
            throw GuardException("Direct peer URL must use wss://", 400, "SSRF_SCHEME_BLOCKED")
        }
        if (!uri.rawUserInfo.isNullOrEmpty()) {
            throw GuardException("Direct peer URL cannot contain embedded credentials", 400, "SSRF_CREDS_BLOCKED")
        }
        val port = uri.port
        if (port != -1 && port != DIRECT_PEER_PORT) {
            throw GuardException("Direct peer URL must use port 443", 400, "SSRF_PORT_BLOCKED")
        }
        if (uri.rawPath != DIRECT_PEER_PATH) {
            throw GuardException("Direct peer URL path must be exact $DIRECT_PEER_PATH", 400, "SSRF_PATH_BLOCKED")
        }
        if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) {
            throw GuardException("Direct peer URL cannot contain query parameters or fragments", 400, "SSRF_QUERY_BLOCKED")
        }
        val hostname = (uri.host ?: "").lowercase().removePrefix("[").removeSuffix("]")
        if (isBlockedHostname(hostname)) {
            throw GuardException("Direct peer hostname must be a public DNS hostname", 400, "SSRF_HOST_BLOCKED")
        }
        val records = try {
            dnsResolver(hostname)
        } catch (_: Exception) {
            throw GuardException("Direct peer hostname could not be resolved", 400, "SSRF_DNS_FAILED")
        }
        if (records.isEmpty()) {
            throw GuardException("Direct peer hostname returned no DNS records", 400, "SSRF_DNS_EMPTY")
        }
        for (addr in records) {
            if (isPrivateOrReservedAddress(addr)) {
                throw GuardException(
                    "Direct peer hostname resolves to blocked private/reserved IP (${addr.hostAddress})",
                    403,
                    "SSRF_IP_BLOCKED"
                )
            }
        }
        return ValidatedPeerTarget(
            url = "wss://$hostname$DIRECT_PEER_PATH",
            hostname = hostname,
            port = DIRECT_PEER_PORT,
            path = DIRECT_PEER_PATH,
            resolvedAddresses = records.toList()
        )
    }

    fun keyMatchesPrefixStrict(key: String, prefix: String): Boolean {
        if (prefix.isEmpty()) return true
        if (PREFIX_DELIM.matches(prefix.last().toString())) return key.startsWith(prefix)
        if (key == prefix) return true
        if (!key.startsWith(prefix)) return false
        return PREFIX_DELIM.matches(key[prefix.length].toString())
    }

    fun checkKeyPrefixScope(keyPrefix: String, cmdUpper: String, args: List<String>): Boolean {
        if (keyPrefix.isEmpty()) return true
        if (cmdUpper in ZERO_KEY_CMDS) return true
        if (cmdUpper == "SCAN") {
            var matchPattern: String? = null
            var i = 1
            while (i < args.size - 1) {
                if (args[i].equals("MATCH", ignoreCase = true)) {
                    matchPattern = args[i + 1]
                    break
                }
                i++
            }
            if (matchPattern == null || !keyMatchesPrefixStrict(matchPattern, keyPrefix)) return false
            val prefixSlice = matchPattern.take(keyPrefix.length)
            return !WILDCARD_REGEX.containsMatchIn(prefixSlice)
        }
        if (cmdUpper in ALL_ARGS_ARE_KEYS) {
            return args.isNotEmpty() && args.all { keyMatchesPrefixStrict(it, keyPrefix) }
        }
        if (cmdUpper in ALTERNATING_KV_CMDS) {
            if (args.size < 2 || args.size % 2 != 0) return false
            return args.filterIndexed { idx, _ -> idx % 2 == 0 }.all { keyMatchesPrefixStrict(it, keyPrefix) }
        }
        if (cmdUpper in TWO_KEY_CMDS) {
            return args.size >= 2 && keyMatchesPrefixStrict(args[0], keyPrefix) && keyMatchesPrefixStrict(args[1], keyPrefix)
        }
        if (cmdUpper in SINGLE_KEY_CMDS) {
            return args.isNotEmpty() && keyMatchesPrefixStrict(args[0], keyPrefix)
        }
        return false
    }

    fun validatePeerDb(ctx: PeerSecurityContext, rawDb: Any?): Pair<Int?, PeerValidationResult.Rejected?> {
        if (ctx.allowedDbs.isEmpty()) {
            return null to PeerValidationResult.Rejected(403, "No allowed DBs in peer grant")
        }
        val dbNum = when (rawDb) {
            null -> ctx.allowedDbs.first()
            is Number -> rawDb.toDouble().let { if (it.isFinite() && it % 1.0 == 0.0) it.toInt() else -1 }
            is String -> rawDb.trim().toIntOrNull() ?: -1
            else -> -1
        }
        if (dbNum !in 0..31) {
            return null to PeerValidationResult.Rejected(400, "db must be an integer between 0 and 31")
        }
        if (dbNum !in ctx.allowedDbs) {
            return null to PeerValidationResult.Rejected(403, "Peer session is not allowed to access DB $dbNum")
        }
        return dbNum to null
    }

    fun validatePeerCommand(ctx: PeerSecurityContext, rawDb: Any?, cmdList: List<String>): PeerValidationResult {
        val (dbNum, dbErr) = validatePeerDb(ctx, rawDb)
        if (dbErr != null || dbNum == null) return dbErr ?: PeerValidationResult.Rejected(400, "Invalid DB")
        if (cmdList.isEmpty() || cmdList[0].isBlank()) {
            return PeerValidationResult.Rejected(400, "Command must be a non-empty array of strings")
        }
        val cu = cmdList[0].trim().uppercase()
        val args = cmdList.drop(1)
        if (!CommandSecurityGuard.isCommandAllowed(cu, ctx.role, isConsoleCli = false)) {
            return PeerValidationResult.Rejected(403, "Command '$cu' is not allowed for peer role '${ctx.role}'")
        }
        try {
            CommandSecurityGuard.assertNotReservedInternalKey(cu, args)
        } catch (ge: GuardException) {
            return PeerValidationResult.Rejected(ge.statusCode, ge.message ?: "Reserved key forbidden")
        }
        if (!checkKeyPrefixScope(ctx.keyPrefix, cu, args)) {
            return PeerValidationResult.Rejected(403, "Command violates peer keyPrefix policy")
        }
        if ((cu == "LRANGE" || cu == "ZRANGE" || cu == "ZREVRANGE") && args.size >= 3) {
            val start = args[1].toLongOrNull() ?: return PeerValidationResult.Rejected(400, "$cu start/stop must be numeric")
            val stop = args[2].toLongOrNull() ?: return PeerValidationResult.Rejected(400, "$cu start/stop must be numeric")
            if ((start >= 0 && stop < 0) || (start < 0 && stop >= 0)) {
                return PeerValidationResult.Rejected(400, "$cu unbounded negative range is blocked")
            }
            if ((stop - start + 1) > MAX_RANGE_ELEMENTS) {
                return PeerValidationResult.Rejected(400, "$cu range exceeds max $MAX_RANGE_ELEMENTS elements")
            }
        }
        if (cu in ALL_ARGS_ARE_KEYS && args.size > MAX_MULTI_KEYS) {
            return PeerValidationResult.Rejected(400, "$cu exceeds max $MAX_MULTI_KEYS keys")
        }
        if (cu == "SCAN" || cu == "HSCAN" || cu == "SSCAN" || cu == "ZSCAN") {
            var i = 1
            while (i < args.size - 1) {
                if (args[i].equals("COUNT", ignoreCase = true)) {
                    val cnt = args[i + 1].toIntOrNull() ?: -1
                    if (cnt !in 1..MAX_SCAN_COUNT) {
                        return PeerValidationResult.Rejected(400, "$cu COUNT must be between 1 and $MAX_SCAN_COUNT")
                    }
                }
                i++
            }
        }
        return PeerValidationResult.Ok(dbNum, cu)
    }

    fun validatePeerPipeline(
        ctx: PeerSecurityContext,
        rawDb: Any?,
        commands: List<List<String>>,
        maxPipelineSize: Int = 100
    ): PeerValidationResult {
        val (dbNum, dbErr) = validatePeerDb(ctx, rawDb)
        if (dbErr != null || dbNum == null) return dbErr ?: PeerValidationResult.Rejected(400, "Invalid DB")
        if (commands.isEmpty()) return PeerValidationResult.Rejected(400, "Pipeline array required")
        if (commands.size > maxPipelineSize) {
            return PeerValidationResult.Rejected(400, "Pipeline exceeds max $maxPipelineSize commands")
        }
        for (item in commands) {
            val res = validatePeerCommand(ctx, dbNum, item)
            if (res is PeerValidationResult.Rejected) return res
        }
        return PeerValidationResult.Ok(dbNum, "PIPELINE")
    }
}

class DirectPeerManager(
    private val scope: CoroutineScope,
    private val nodeIdProvider: () -> String,
    private val auditLogger: AuditLogger?,
    private val execCommandFn: suspend (db: Int, cmd: List<String>, role: String, sourceTag: String, epoch: Int) -> Map<String, Any?>,
    private val execPipelineFn: suspend (db: Int, cmds: List<List<String>>, role: String, sourceTag: String, atomic: Boolean, epoch: Int) -> Map<String, Any?>,
    private val redisSummaryProvider: suspend () -> Map<String, Any?>? = { null },
    private val batteryProvider: () -> BatterySnapshot = { BatterySnapshot() },
    private val onPeerEvent: (Map<String, Any?>) -> Unit = {},
    private val dnsResolver: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) },
    configuredMaxPeers: Int = DEFAULT_MAX_PEERS
) {
    companion object {
        const val DEFAULT_MAX_PEERS = 48
        const val HARD_MAX_PEERS = DeviceCapabilityTuner.OS_FD_SAFE_LAN_CAP
        const val LOW_BATTERY_CUTOFF_PCT = 15
    }

    @Volatile
    var maxPeers: Int = configuredMaxPeers.coerceIn(1, HARD_MAX_PEERS)
        private set

    fun updateMaxPeers(limit: Int) {
        maxPeers = limit.coerceIn(1, HARD_MAX_PEERS)
    }
    private val gson = Gson()

    private class PeerEntry(
        val ctx: PeerSecurityContext,
        val limiter: PeerRateLimiter,
        val remoteHost: String,
        val connectedAtMs: Long = System.currentTimeMillis(),
        @Volatile var lastActivityAtMs: Long = System.currentTimeMillis(),
        val commandsCount: AtomicLong = AtomicLong(0),
        val entryBytesIn: AtomicLong = AtomicLong(0),
        val entryBytesOut: AtomicLong = AtomicLong(0),
        @Volatile var ws: WebSocket? = null,
        @Volatile var connected: Boolean = false,
        @Volatile var closed: Boolean = false
    )

    private val peers = ConcurrentHashMap<String, PeerEntry>()
    private val _sessions = MutableStateFlow<List<DirectPeerSession>>(emptyList())
    val sessions: StateFlow<List<DirectPeerSession>> = _sessions.asStateFlow()
    private val directOps = AtomicLong(0)
    private val directReadOps = AtomicLong(0)
    private val directWriteOps = AtomicLong(0)
    private val directErrors = AtomicLong(0)
    private val rejectedAuth = AtomicLong(0)
    private val rejectedRateLimit = AtomicLong(0)
    private val rejectedLowBattery = AtomicLong(0)
    private val bytesIn = AtomicLong(0)
    private val bytesOut = AtomicLong(0)
    private val activeConnections = AtomicInteger(0)

    fun getActivePeerCount(): Int = peers.size

    fun parsePeerContext(frame: Map<String, Any?>): PeerSecurityContext {
        @Suppress("UNCHECKED_CAST")
        val grant = (frame["grant"] as? Map<String, Any?>) ?: emptyMap()
        val sid = (frame["peerSessionId"] ?: grant["peerSessionId"])?.toString()?.trim().orEmpty()
        if (sid.isEmpty()) throw GuardException("Missing peerSessionId", 400, "DIRECT_BAD_GRANT")
        val jwt = frame["jwt"]?.toString()?.trim().orEmpty()
        if (jwt.isEmpty() || jwt.split(".").size != 3) {
            throw GuardException("Missing or malformed JWT", 400, "DIRECT_BAD_GRANT")
        }
        val rawDbs = (grant["allowedDbs"] as? List<*>) ?: emptyList<Any>()
        val allowedDbs = rawDbs.mapNotNull {
            when (it) {
                is Number -> it.toInt().takeIf { d -> d in 0..31 }
                is String -> it.toIntOrNull()?.takeIf { d -> d in 0..31 }
                else -> null
            }
        }.distinct().sorted()
        if (allowedDbs.isEmpty()) throw GuardException("Grant has no valid allowedDbs", 400, "DIRECT_BAD_GRANT")
        val role = if (grant["role"]?.toString() == "readonly") "readonly" else "readwrite"
        val keyPrefix = grant["keyPrefix"]?.toString() ?: ""
        val rateLimitPerMin = ((grant["rateLimitPerMin"] as? Number)?.toInt() ?: 3000).coerceAtLeast(60)
        val fencingEpoch = ((grant["fencingEpoch"] as? Number)?.toInt() ?: 1).coerceAtLeast(1)
        val appName = (grant["appName"] ?: frame["appName"] ?: grant["tokenName"] ?: frame["tokenName"])?.toString().orEmpty().trim()

        return PeerSecurityContext(
            peerSessionId = sid,
            jwt = jwt,
            ownerId = grant["ownerId"]?.toString() ?: "",
            tokenId = grant["tokenId"]?.toString() ?: "",
            logicalNodeId = grant["logicalNodeId"]?.toString() ?: "",
            activeNodeId = grant["activeNodeId"]?.toString() ?: "",
            endpointId = (grant["endpointId"] ?: frame["endpointId"])?.toString() ?: "",
            allowedDbs = allowedDbs,
            role = role,
            keyPrefix = keyPrefix,
            rateLimitPerMin = rateLimitPerMin,
            fencingEpoch = fencingEpoch,
            appName = appName
        )
    }

    fun connectPeer(frame: Map<String, Any?>): Boolean {
        val ctx = try {
            parsePeerContext(frame)
        } catch (e: Exception) {
            rejectedAuth.incrementAndGet()
            return false
        }
        val acceptUrl = frame["acceptUrl"]?.toString().orEmpty()

        // Battery guard: reject new direct peers when critically low and not charging.
        val bat = batteryProvider()
        if (bat.percentage != null && bat.percentage < LOW_BATTERY_CUTOFF_PCT && !bat.charging) {
            rejectedLowBattery.incrementAndGet()
            emitPeerStatus(ctx.peerSessionId, "closed", "Battery too low (${bat.percentage}%); staying on Hub Relay")
            auditLogger?.write("[DIRECT_PEER] Rejected session=${ctx.peerSessionId}: low battery ${bat.percentage}%")
            return false
        }

        if (peers.containsKey(ctx.peerSessionId)) {
            revokePeer(ctx.peerSessionId, "Replaced by newer direct grant")
        }
        if (peers.size >= maxPeers) {
            emitPeerStatus(ctx.peerSessionId, "closed", "node_direct_capacity_full", code = "node_direct_capacity_full")
            auditLogger?.write("[DIRECT_PEER] Cap reached ($maxPeers), rejecting session=${ctx.peerSessionId} (node_direct_capacity_full)")
            return false
        }

        val target = try {
            DirectPeerSecurity.validateDirectAcceptUrl(acceptUrl, dnsResolver)
        } catch (e: Exception) {
            emitPeerStatus(ctx.peerSessionId, "closed", e.message ?: "SSRF validation failed")
            auditLogger?.write("[DIRECT_PEER] SSRF blocked session=${ctx.peerSessionId}: ${e.message}")
            return false
        }

        val pinnedDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                return if (hostname.equals(target.hostname, ignoreCase = true)) {
                    target.resolvedAddresses
                } else {
                    emptyList()
                }
            }
        }

        val client = OkHttpClient.Builder()
            .dns(pinnedDns)
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .writeTimeout(10, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()

        val entry = PeerEntry(
            ctx = ctx,
            limiter = PeerRateLimiter(ctx.rateLimitPerMin),
            remoteHost = target.hostname
        )
        peers[ctx.peerSessionId] = entry
        activeConnections.set(peers.size)
        publishSessionsSnapshot(emitEvent = false)

        // JWT strictly in Authorization header — NEVER in URL query parameters!
        val req = Request.Builder()
            .url(target.url)
            .header("Authorization", "Bearer ${ctx.jwt}")
            .build()

        val ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (entry.closed || peers[ctx.peerSessionId] !== entry) {
                    webSocket.close(1000, "closed")
                    return
                }
                entry.ws = webSocket
                entry.connected = true
                // Authenticated protocol-level ready ACK so SDK switches only after readiness.
                sendPeerFrame(
                    entry,
                    mapOf(
                        "type" to "direct_peer_ready",
                        "peerSessionId" to ctx.peerSessionId,
                        "allowedDbs" to ctx.allowedDbs,
                        "role" to ctx.role,
                        "keyPrefix" to ctx.keyPrefix,
                        "fencingEpoch" to ctx.fencingEpoch,
                        "ts" to System.currentTimeMillis()
                    )
                )
                emitPeerStatus(ctx.peerSessionId, "active", "")
                publishSessionsSnapshot(emitEvent = true)
                auditLogger?.write("[DIRECT_PEER] Connected session=${ctx.peerSessionId} dbs=${ctx.allowedDbs.joinToString(",")}")
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val nBytes = text.toByteArray(Charsets.UTF_8).size.toLong()
                bytesIn.addAndGet(nBytes)
                entry.entryBytesIn.addAndGet(nBytes)
                entry.lastActivityAtMs = System.currentTimeMillis()
                val msg = try {
                    HubFrameContract.parseJsonObject(gson, text) ?: return
                } catch (_: Exception) {
                    directErrors.incrementAndGet()
                    sendPeerFrame(entry, mapOf("id" to null, "ok" to false, "code" to 400, "error" to "Invalid JSON"))
                    return
                }
                scope.launch(Dispatchers.IO) {
                    handlePeerMessage(entry, msg)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
                handlePeerClose(entry, reason.ifBlank { "closed $code" })
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handlePeerClose(entry, reason.ifBlank { "closed $code" })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handlePeerClose(entry, t.message ?: "ws error")
            }
        })
        entry.ws = ws
        return true
    }

    private fun handlePeerClose(entry: PeerEntry, reason: String) {
        if (entry.closed) return
        entry.closed = true
        entry.connected = false
        peers.remove(entry.ctx.peerSessionId, entry)
        activeConnections.set(peers.size)
        publishSessionsSnapshot(emitEvent = true)
        emitPeerStatus(entry.ctx.peerSessionId, "closed", reason)
        auditLogger?.write("[DIRECT_PEER] Closed session=${entry.ctx.peerSessionId} ($reason)")
    }

    private fun sendPeerFrame(entry: PeerEntry, payload: Map<String, Any?>): Boolean {
        val socket = entry.ws ?: return false
        val encoded = gson.toJson(payload)
        val nBytes = encoded.toByteArray(Charsets.UTF_8).size.toLong()
        bytesOut.addAndGet(nBytes)
        entry.entryBytesOut.addAndGet(nBytes)
        return runCatching { socket.send(encoded) }.getOrDefault(false)
    }

    private fun buildSessionSnapshotList(): List<DirectPeerSession> {
        return peers.values.filter { !it.closed }.map { entry ->
            DirectPeerSession(
                sessionId = entry.ctx.peerSessionId,
                appName = entry.ctx.appName.ifBlank { entry.remoteHost.ifBlank { entry.ctx.peerSessionId } },
                tokenId = entry.ctx.tokenId,
                remoteHost = entry.remoteHost,
                connectedAt = entry.connectedAtMs,
                lastActivityAt = entry.lastActivityAtMs,
                commandsCount = entry.commandsCount.get(),
                allowedDbs = entry.ctx.allowedDbs,
                role = entry.ctx.role,
                bytesIn = entry.entryBytesIn.get(),
                bytesOut = entry.entryBytesOut.get()
            )
        }.sortedByDescending { it.connectedAt }
    }

    private fun publishSessionsSnapshot(emitEvent: Boolean = false) {
        val snapshot = buildSessionSnapshotList()
        _sessions.value = snapshot
        if (emitEvent) {
            onPeerEvent(buildDirectPeerSessionsFrame(snapshot))
        }
    }

    fun buildDirectPeerSessionsFrame(snapshot: List<DirectPeerSession> = buildSessionSnapshotList()): Map<String, Any?> {
        return mapOf(
            "type" to "direct_peer_sessions",
            "nodeId" to nodeIdProvider(),
            "ts" to System.currentTimeMillis(),
            "sessions" to snapshot.map { s ->
                mapOf(
                    "sessionId" to s.sessionId,
                    "appName" to s.appName,
                    "tokenId" to s.tokenId,
                    "remoteHost" to s.remoteHost,
                    "connectedAt" to s.connectedAt,
                    "lastActivityAt" to s.lastActivityAt,
                    "commandsCount" to s.commandsCount,
                    "allowedDbs" to s.allowedDbs,
                    "role" to s.role,
                    "bytesIn" to s.bytesIn,
                    "bytesOut" to s.bytesOut
                )
            }
        )
    }

    internal fun registerTestSession(
        sessionId: String,
        appName: String,
        tokenId: String,
        remoteHost: String,
        allowedDbs: List<Int> = listOf(0),
        role: String = "readwrite"
    ) {
        val ctx = PeerSecurityContext(
            peerSessionId = sessionId,
            jwt = "test-jwt",
            ownerId = "test-owner",
            tokenId = tokenId,
            logicalNodeId = nodeIdProvider(),
            activeNodeId = nodeIdProvider(),
            endpointId = "ep_test",
            allowedDbs = allowedDbs,
            role = role,
            keyPrefix = "",
            rateLimitPerMin = 600,
            fencingEpoch = 1,
            appName = appName
        )
        val entry = PeerEntry(ctx = ctx, limiter = PeerRateLimiter(600), remoteHost = remoteHost, connected = true)
        peers[sessionId] = entry
        activeConnections.set(peers.size)
        publishSessionsSnapshot(emitEvent = true)
    }

    private fun emitPeerStatus(peerSessionId: String, status: String, reason: String, code: String? = null) {
        val payload = linkedMapOf<String, Any?>(
            "type" to "direct_peer_status",
            "nodeId" to nodeIdProvider(),
            "peerSessionId" to peerSessionId,
            "status" to status,
            "reason" to reason,
            "ts" to System.currentTimeMillis()
        )
        if (!code.isNullOrBlank()) payload["code"] = code
        onPeerEvent(payload)
    }

    @Suppress("UNCHECKED_CAST")
    private suspend fun handlePeerMessage(entry: PeerEntry, msg: Map<String, Any?>) {
        val id = msg["id"]
        val correlationId = msg["correlationId"]
        val type = msg["type"]?.toString()
        val ctx = entry.ctx

        if (type == "ping") {
            sendPeerFrame(entry, mapOf("id" to id, "ok" to true, "type" to "pong", "serverTs" to System.currentTimeMillis()))
            return
        }
        if (type == "admin_op" || type == "control") {
            directErrors.incrementAndGet()
            sendPeerFrame(entry, mapOf("id" to id, "correlationId" to correlationId, "ok" to false, "code" to 403, "error" to "Admin/control ops forbidden in Direct Mode"))
            return
        }

        val pipeline = msg["pipeline"] as? List<*>
        val cost = if (!pipeline.isNullOrEmpty()) pipeline.size else 1
        if (!entry.limiter.allow(cost)) {
            directErrors.incrementAndGet()
            rejectedRateLimit.incrementAndGet()
            sendPeerFrame(entry, mapOf("id" to id, "correlationId" to correlationId, "ok" to false, "code" to 429, "error" to "Peer rate limit exceeded"))
            return
        }

        val sourceTag = "direct_peer:${ctx.peerSessionId}"
        val rawDb = msg["db"]

        try {
            if (!pipeline.isNullOrEmpty()) {
                val cmds = pipeline.map { row ->
                    (row as? List<*>)?.map { it?.toString() ?: "" } ?: emptyList()
                }
                when (val check = DirectPeerSecurity.validatePeerPipeline(ctx, rawDb, cmds)) {
                    is PeerValidationResult.Rejected -> {
                        directErrors.incrementAndGet()
                        sendPeerFrame(entry, mapOf("id" to id, "correlationId" to correlationId, "ok" to false, "code" to check.code, "error" to check.error))
                        return
                    }
                    is PeerValidationResult.Ok -> {
                        val atomic = msg["atomic"] == true
                        val out = execPipelineFn(check.db, cmds, ctx.role, sourceTag, atomic, ctx.fencingEpoch)
                        directOps.addAndGet(cmds.size.toLong())
                        entry.commandsCount.addAndGet(cmds.size.toLong())
                        entry.lastActivityAtMs = System.currentTimeMillis()
                        publishSessionsSnapshot(emitEvent = false)
                        cmds.forEach { c ->
                            if (CommandSecurityGuard.isWriteOrDelete(c[0].uppercase())) directWriteOps.incrementAndGet()
                            else directReadOps.incrementAndGet()
                        }
                        sendPeerFrame(
                            entry,
                            mapOf(
                                "id" to id, "correlationId" to correlationId, "ok" to true,
                                "db" to check.db, "transport" to "direct",
                                "results" to out["results"], "succeeded" to out["succeeded"],
                                "failed" to out["failed"], "partialFailure" to out["partialFailure"],
                                "ms" to out["ms"], "timings" to out["timings"]
                            )
                        )
                        return
                    }
                }
            }

            val cmd = HubFrameContract.cmdOf(msg)
            if (cmd.isNotEmpty()) {
                when (val check = DirectPeerSecurity.validatePeerCommand(ctx, rawDb, cmd)) {
                    is PeerValidationResult.Rejected -> {
                        directErrors.incrementAndGet()
                        sendPeerFrame(entry, mapOf("id" to id, "correlationId" to correlationId, "ok" to false, "code" to check.code, "error" to check.error))
                        return
                    }
                    is PeerValidationResult.Ok -> {
                        val out = execCommandFn(check.db, cmd, ctx.role, sourceTag, ctx.fencingEpoch)
                        directOps.incrementAndGet()
                        entry.commandsCount.incrementAndGet()
                        entry.lastActivityAtMs = System.currentTimeMillis()
                        publishSessionsSnapshot(emitEvent = false)
                        if (CommandSecurityGuard.isWriteOrDelete(check.cmdUpper)) directWriteOps.incrementAndGet()
                        else directReadOps.incrementAndGet()
                        sendPeerFrame(
                            entry,
                            mapOf(
                                "id" to id, "correlationId" to correlationId, "ok" to true,
                                "db" to check.db, "transport" to "direct",
                                "result" to out["result"], "ms" to out["ms"], "timings" to out["timings"]
                            )
                        )
                        return
                    }
                }
            }

            directErrors.incrementAndGet()
            sendPeerFrame(entry, mapOf("id" to id, "correlationId" to correlationId, "ok" to false, "code" to 400, "error" to "Send cmd or pipeline array"))
        } catch (err: Throwable) {
            directErrors.incrementAndGet()
            val ge = err as? GuardException
            sendPeerFrame(
                entry,
                mapOf(
                    "id" to id, "correlationId" to correlationId, "ok" to false,
                    "code" to (ge?.statusCode ?: 500),
                    "error" to (err.message ?: "Direct execution failed")
                )
            )
        }
    }

    fun revokePeer(peerSessionId: String, reason: String = "Revoked by Hub"): Boolean {
        val entry = peers.remove(peerSessionId) ?: return false
        entry.closed = true
        entry.connected = false
        activeConnections.set(peers.size)
        runCatching { entry.ws?.close(4401, reason) }
        publishSessionsSnapshot(emitEvent = true)
        emitPeerStatus(peerSessionId, "revoked", reason)
        auditLogger?.write("[DIRECT_PEER] Revoked session=$peerSessionId ($reason)")
        return true
    }

    fun revokeByTokenId(tokenId: String, reason: String = "Token revoked"): Int {
        if (tokenId.isBlank()) return 0
        var count = 0
        for ((sid, entry) in peers.entries.toList()) {
            if (entry.ctx.tokenId == tokenId) {
                if (revokePeer(sid, reason)) count++
            }
        }
        return count
    }

    fun kickSession(sessionId: String, reason: String = "Kicked by device owner"): Boolean {
        return revokePeer(sessionId, reason)
    }

    fun revokeAll(reason: String = "Agent shutdown"): Int {
        var count = 0
        for (sid in peers.keys.toList()) {
            if (revokePeer(sid, reason)) count++
        }
        return count
    }

    fun stop() {
        revokeAll("Agent shutdown")
    }

    suspend fun buildDirectPeerStats(): Map<String, Any?> {
        val redis = runCatching { redisSummaryProvider() }.getOrNull()
        val usedMem = (redis?.get("usedMemoryBytes") as? Number)?.toLong()
        val maxMem = (redis?.get("maxMemoryBytes") as? Number)?.toLong()
        val memPct = if (usedMem != null && maxMem != null && maxMem > 0L) {
            Math.round((usedMem.toDouble() / maxMem.toDouble()) * 1000.0) / 10.0
        } else null
        val bat = batteryProvider()
        return mapOf(
            "type" to "direct_peer_stats",
            "nodeId" to nodeIdProvider(),
            "ts" to System.currentTimeMillis(),
            "activePeers" to peers.size,
            "maxPeers" to maxPeers,
            "directOps" to directOps.get(),
            "directReadOps" to directReadOps.get(),
            "directWriteOps" to directWriteOps.get(),
            "directErrors" to directErrors.get(),
            "rejectedAuth" to rejectedAuth.get(),
            "rejectedRateLimit" to rejectedRateLimit.get(),
            "rejectedLowBattery" to rejectedLowBattery.get(),
            "bytesIn" to bytesIn.get(),
            "bytesOut" to bytesOut.get(),
            "redisUsedMemoryBytes" to usedMem,
            "redisMaxMemoryBytes" to maxMem,
            "redisMemUsedPct" to memPct,
            "batteryPct" to bat.percentage,
            "batteryCharging" to bat.charging
        )
    }
}
