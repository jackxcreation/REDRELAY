package com.redrelay.android.core

import com.google.gson.Gson
import com.redrelay.android.network.DirectPeerSecurity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

data class BsonDate(val epochMs: Long)

data class MongoHostPort(val host: String, val port: Int = 27017)

data class SrvRecord(val priority: Int, val weight: Int, val port: Int, val target: String)

data class ParsedMongoUri(
    val isSrv: Boolean,
    val username: String?,
    val password: String?,
    val hosts: List<MongoHostPort>,
    val database: String,
    val authSource: String,
    val tls: Boolean,
    val replicaSet: String?,
    val options: Map<String, String>
) {
    fun maskedHost(): String {
        val h = hosts.firstOrNull() ?: return ""
        return if (isSrv || h.port == 27017) h.host else "${h.host}:${h.port}"
    }
}

object MongoUriParser {
    private const val DEFAULT_DB = "redrelay"
    private const val DEFAULT_PORT = 27017

    fun parse(rawUri: String): ParsedMongoUri {
        val uri = rawUri.trim()
        val isSrv = when {
            uri.startsWith("mongodb+srv://", ignoreCase = true) -> true
            uri.startsWith("mongodb://", ignoreCase = true) -> false
            else -> throw IllegalArgumentException("MongoDB URI must start with mongodb:// or mongodb+srv://")
        }
        if (uri.contains('#')) throw IllegalArgumentException("MongoDB URI must not contain fragments")

        val afterScheme = uri.substringAfter("://")
        val queryIdx = afterScheme.indexOf('?')
        val authorityAndPath = if (queryIdx >= 0) afterScheme.substring(0, queryIdx) else afterScheme
        val queryString = if (queryIdx >= 0) afterScheme.substring(queryIdx + 1) else ""

        val slashIdx = authorityAndPath.indexOf('/')
        val authority = if (slashIdx >= 0) authorityAndPath.substring(0, slashIdx) else authorityAndPath
        val rawDb = if (slashIdx >= 0) authorityAndPath.substring(slashIdx + 1) else ""

        val atIdx = authority.lastIndexOf('@')
        val userInfo = if (atIdx >= 0) authority.substring(0, atIdx) else null
        val hostListRaw = if (atIdx >= 0) authority.substring(atIdx + 1) else authority

        var username: String? = null
        var password: String? = null
        if (!userInfo.isNullOrEmpty()) {
            val colonIdx = userInfo.indexOf(':')
            if (colonIdx >= 0) {
                username = urlDecode(userInfo.substring(0, colonIdx))
                password = urlDecode(userInfo.substring(colonIdx + 1))
            } else {
                username = urlDecode(userInfo)
            }
        }

        val hosts = hostListRaw.split(',')
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .map { parseHostPort(it, isSrv) }
        if (hosts.isEmpty()) throw IllegalArgumentException("MongoDB URI contains no hosts")
        if (isSrv && hosts.size > 1) throw IllegalArgumentException("mongodb+srv:// URI must specify a single hostname")

        val options = LinkedHashMap<String, String>()
        if (queryString.isNotBlank()) {
            for (pair in queryString.split('&')) {
                val eq = pair.indexOf('=')
                if (eq > 0) {
                    val k = urlDecode(pair.substring(0, eq)).trim().lowercase()
                    val v = urlDecode(pair.substring(eq + 1)).trim()
                    if (k.isNotEmpty()) options[k] = v
                }
            }
        }

        val dbName = urlDecode(rawDb).trim().ifEmpty { DEFAULT_DB }
        val tlsOption = options["tls"] ?: options["ssl"]
        val tls = if (isSrv) {
            tlsOption?.lowercase() != "false"
        } else {
            tlsOption?.lowercase() == "true"
        }
        val authSource = options["authsource"]?.takeIf { it.isNotBlank() }
            ?: if (!username.isNullOrEmpty()) dbName.ifEmpty { "admin" } else "admin"
        val replicaSet = options["replicaset"]?.takeIf { it.isNotBlank() }

        return ParsedMongoUri(
            isSrv = isSrv,
            username = username,
            password = password,
            hosts = hosts,
            database = dbName,
            authSource = authSource,
            tls = tls,
            replicaSet = replicaSet,
            options = options
        )
    }

    private fun parseHostPort(raw: String, isSrv: Boolean): MongoHostPort {
        if (raw.startsWith("[")) {
            val endBracket = raw.indexOf(']')
            if (endBracket <= 1) throw IllegalArgumentException("Invalid IPv6 host in MongoDB URI")
            val host = raw.substring(1, endBracket)
            val rest = raw.substring(endBracket + 1)
            val port = if (rest.startsWith(":")) rest.substring(1).toIntOrNull()
                ?: throw IllegalArgumentException("Invalid port in MongoDB URI")
            else DEFAULT_PORT
            if (isSrv && rest.isNotEmpty()) throw IllegalArgumentException("mongodb+srv:// must not specify a port")
            if (port !in 1..65535) throw IllegalArgumentException("MongoDB port out of range")
            return MongoHostPort(host, port)
        }
        val colon = raw.lastIndexOf(':')
        return if (colon > 0) {
            if (isSrv) throw IllegalArgumentException("mongodb+srv:// must not specify a port")
            val host = raw.substring(0, colon)
            val port = raw.substring(colon + 1).toIntOrNull()
                ?: throw IllegalArgumentException("Invalid port in MongoDB URI")
            if (port !in 1..65535) throw IllegalArgumentException("MongoDB port out of range")
            MongoHostPort(host, port)
        } else {
            MongoHostPort(raw, DEFAULT_PORT)
        }
    }

    private fun urlDecode(s: String): String =
        runCatching { URLDecoder.decode(s, "UTF-8") }.getOrDefault(s)

    fun maskUri(rawUri: String): String =
        runCatching {
            val p = parse(rawUri)
            val scheme = if (p.isSrv) "mongodb+srv" else "mongodb"
            "$scheme://${p.maskedHost()}/${p.database}"
        }.getOrDefault("mongodb://***")
}

/**
 * Pure-Kotlin DNS-over-HTTPS resolver for SRV/TXT records (avoids javax.naming on Android).
 */
class DohMongoResolver(
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(3, TimeUnit.SECONDS)
        .readTimeout(4, TimeUnit.SECONDS)
        .callTimeout(5, TimeUnit.SECONDS)
        .build()
) {
    private val gson = Gson()
    private val endpoints = listOf(
        "https://dns.google/resolve",
        "https://cloudflare-dns.com/dns-query"
    )

    fun resolveSrv(hostname: String): List<SrvRecord> {
        val name = "_mongodb._tcp.${hostname.trimEnd('.')}"
        val answers = queryDoh(name, "SRV")
        val out = mutableListOf<SrvRecord>()
        for (ans in answers) {
            val data = ans["data"]?.toString()?.trim() ?: continue
            val parts = data.split(Regex("\\s+"))
            if (parts.size < 4) continue
            val prio = parts[0].toIntOrNull() ?: continue
            val weight = parts[1].toIntOrNull() ?: continue
            val port = parts[2].toIntOrNull() ?: continue
            val target = parts[3].trimEnd('.').lowercase()
            if (port in 1..65535 && target.isNotEmpty() && isAllowedSrvTarget(hostname, target)) {
                out.add(SrvRecord(prio, weight, port, target))
            }
        }
        out.sortWith(compareBy<SrvRecord> { it.priority }.thenByDescending { it.weight })
        return out
    }

    fun resolveTxt(hostname: String): Map<String, String> {
        val answers = queryDoh(hostname.trimEnd('.'), "TXT")
        val out = LinkedHashMap<String, String>()
        for (ans in answers) {
            val raw = ans["data"]?.toString()?.trim()?.trim('"')?.replace("\" \"", "") ?: continue
            for (pair in raw.split('&')) {
                val eq = pair.indexOf('=')
                if (eq > 0) {
                    val k = pair.substring(0, eq).trim().lowercase()
                    val v = pair.substring(eq + 1).trim()
                    if (k.isNotEmpty()) out[k] = v
                }
            }
        }
        return out
    }

    private fun queryDoh(name: String, type: String): List<Map<*, *>> {
        var lastErr: Exception? = null
        for (base in endpoints) {
            try {
                val req = Request.Builder()
                    .url("$base?name=${java.net.URLEncoder.encode(name, "UTF-8")}&type=$type")
                    .header("Accept", "application/dns-json")
                    .build()
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) throw IOException("DoH HTTP ${resp.code}")
                    val body = resp.body?.string().orEmpty()
                    val map = gson.fromJson(body, Map::class.java) ?: return emptyList()
                    val ans = map["Answer"] as? List<*> ?: return emptyList()
                    return ans.filterIsInstance<Map<*, *>>()
                }
            } catch (e: Exception) {
                lastErr = e
            }
        }
        throw lastErr ?: IOException("DoH resolution failed for $name ($type)")
    }

    companion object {
        fun isAllowedSrvTarget(parentHost: String, targetHost: String): Boolean {
            val p = parentHost.lowercase().trimEnd('.')
            val t = targetHost.lowercase().trimEnd('.')
            val pLabels = p.split('.')
            val tLabels = t.split('.')
            if (pLabels.size < 2 || tLabels.size < 2) return false
            val parentDomain = pLabels.takeLast(minOf(pLabels.size - 1, pLabels.size)).joinToString(".")
            return t == p || t.endsWith(".$parentDomain")
        }
    }
}

/**
 * Minimal spec-compliant BSON encoder/decoder (zero external deps, Android-safe).
 */
object BsonCodec {
    private const val TYPE_DOUBLE: Byte = 0x01
    private const val TYPE_STRING: Byte = 0x02
    private const val TYPE_DOC: Byte = 0x03
    private const val TYPE_ARRAY: Byte = 0x04
    private const val TYPE_BINARY: Byte = 0x05
    private const val TYPE_BOOLEAN: Byte = 0x08
    private const val TYPE_DATETIME: Byte = 0x09
    private const val TYPE_NULL: Byte = 0x0A
    private const val TYPE_INT32: Byte = 0x10
    private const val TYPE_INT64: Byte = 0x12

    fun encodeDocument(doc: Map<String, Any?>): ByteArray {
        val body = ByteArrayOutputStream()
        for ((k, v) in doc) {
            encodeElement(body, k, v)
        }
        body.write(0) // document null terminator
        val content = body.toByteArray()
        val out = ByteBuffer.allocate(4 + content.size).order(ByteOrder.LITTLE_ENDIAN)
        out.putInt(4 + content.size)
        out.put(content)
        return out.array()
    }

    private fun writeCString(out: ByteArrayOutputStream, s: String) {
        out.write(s.toByteArray(Charsets.UTF_8))
        out.write(0)
    }

    private fun writeInt32(out: ByteArrayOutputStream, v: Int) {
        val b = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array()
        out.write(b)
    }

    private fun writeInt64(out: ByteArrayOutputStream, v: Long) {
        val b = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array()
        out.write(b)
    }

    private fun writeDouble(out: ByteArrayOutputStream, v: Double) {
        val b = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putDouble(v).array()
        out.write(b)
    }

    @Suppress("UNCHECKED_CAST")
    private fun encodeElement(out: ByteArrayOutputStream, name: String, value: Any?) {
        when (value) {
            null -> {
                out.write(TYPE_NULL.toInt())
                writeCString(out, name)
            }
            is Double -> {
                out.write(TYPE_DOUBLE.toInt())
                writeCString(out, name)
                writeDouble(out, value)
            }
            is Float -> {
                out.write(TYPE_DOUBLE.toInt())
                writeCString(out, name)
                writeDouble(out, value.toDouble())
            }
            is String -> {
                out.write(TYPE_STRING.toInt())
                writeCString(out, name)
                val bytes = value.toByteArray(Charsets.UTF_8)
                writeInt32(out, bytes.size + 1)
                out.write(bytes)
                out.write(0)
            }
            is ByteArray -> {
                out.write(TYPE_BINARY.toInt())
                writeCString(out, name)
                writeInt32(out, value.size)
                out.write(0) // generic binary subtype 0x00
                out.write(value)
            }
            is Boolean -> {
                out.write(TYPE_BOOLEAN.toInt())
                writeCString(out, name)
                out.write(if (value) 1 else 0)
            }
            is BsonDate -> {
                out.write(TYPE_DATETIME.toInt())
                writeCString(out, name)
                writeInt64(out, value.epochMs)
            }
            is Int -> {
                out.write(TYPE_INT32.toInt())
                writeCString(out, name)
                writeInt32(out, value)
            }
            is Long -> {
                out.write(TYPE_INT64.toInt())
                writeCString(out, name)
                writeInt64(out, value)
            }
            is Map<*, *> -> {
                val map = LinkedHashMap<String, Any?>(value.size)
                for ((mk, mv) in value) {
                    if (mk != null) map[mk.toString()] = mv
                }
                out.write(TYPE_DOC.toInt())
                writeCString(out, name)
                out.write(encodeDocument(map))
            }
            is List<*> -> {
                val arrMap = LinkedHashMap<String, Any?>(value.size)
                value.forEachIndexed { idx, item -> arrMap[idx.toString()] = item }
                out.write(TYPE_ARRAY.toInt())
                writeCString(out, name)
                out.write(encodeDocument(arrMap))
            }
            else -> throw IllegalArgumentException("Unsupported BSON type: ${value.javaClass.name}")
        }
    }

    fun decodeDocument(bytes: ByteArray, startOffset: Int = 0): Pair<LinkedHashMap<String, Any?>, Int> {
        val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        val docLen = buf.getInt(startOffset)
        if (docLen < 5 || startOffset + docLen > bytes.size) {
            throw IOException("Invalid BSON document length: $docLen")
        }
        val endOffset = startOffset + docLen
        var pos = startOffset + 4
        val result = LinkedHashMap<String, Any?>()

        while (pos < endOffset - 1) {
            val type = bytes[pos++]
            val nameEnd = bytes.indexOfZero(pos, endOffset)
            val key = String(bytes, pos, nameEnd - pos, Charsets.UTF_8)
            pos = nameEnd + 1

            when (type) {
                TYPE_DOUBLE -> {
                    result[key] = buf.getDouble(pos)
                    pos += 8
                }
                TYPE_STRING -> {
                    val strLen = buf.getInt(pos)
                    pos += 4
                    result[key] = String(bytes, pos, (strLen - 1).coerceAtLeast(0), Charsets.UTF_8)
                    pos += strLen
                }
                TYPE_DOC -> {
                    val (subDoc, nextPos) = decodeDocument(bytes, pos)
                    result[key] = subDoc
                    pos = nextPos
                }
                TYPE_ARRAY -> {
                    val (arrDoc, nextPos) = decodeDocument(bytes, pos)
                    result[key] = arrDoc.values.toList()
                    pos = nextPos
                }
                TYPE_BINARY -> {
                    val binLen = buf.getInt(pos)
                    pos += 4
                    pos += 1 // subtype byte
                    result[key] = bytes.copyOfRange(pos, pos + binLen)
                    pos += binLen
                }
                TYPE_BOOLEAN -> {
                    result[key] = bytes[pos++] != 0.toByte()
                }
                TYPE_DATETIME -> {
                    result[key] = BsonDate(buf.getLong(pos))
                    pos += 8
                }
                TYPE_NULL -> {
                    result[key] = null
                }
                TYPE_INT32 -> {
                    result[key] = buf.getInt(pos)
                    pos += 4
                }
                TYPE_INT64 -> {
                    result[key] = buf.getLong(pos)
                    pos += 8
                }
                0x07.toByte() -> pos += 12 // ObjectId (skip/raw)
                0x11.toByte() -> { // Timestamp
                    result[key] = buf.getLong(pos)
                    pos += 8
                }
                else -> throw IOException("Unsupported BSON element type: 0x${(type.toInt() and 0xFF).toString(16)}")
            }
        }
        return result to endOffset
    }

    private fun ByteArray.indexOfZero(from: Int, limit: Int): Int {
        for (i in from until limit) {
            if (this[i] == 0.toByte()) return i
        }
        throw IOException("Unterminated BSON cstring")
    }
}

/**
 * MongoDB OP_MSG (opcode 2013) frame encoder/decoder (wire protocol v4+).
 */
object MongoWireCodec {
    const val OP_MSG = 2013
    const val MAX_FRAME_BYTES = 16 * 1024 * 1024

    fun encodeOpMsg(requestId: Int, commandDoc: Map<String, Any?>): ByteArray {
        val docBytes = BsonCodec.encodeDocument(commandDoc)
        val totalLen = 16 + 4 + 1 + docBytes.size
        val buf = ByteBuffer.allocate(totalLen).order(ByteOrder.LITTLE_ENDIAN)
        buf.putInt(totalLen)
        buf.putInt(requestId)
        buf.putInt(0) // responseTo
        buf.putInt(OP_MSG)
        buf.putInt(0) // flagBits
        buf.put(0)    // section kind 0 (single body doc)
        buf.put(docBytes)
        return buf.array()
    }

    fun readOpMsgResponse(input: InputStream): Map<String, Any?> {
        val header = readExact(input, 16)
        val hBuf = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
        val msgLen = hBuf.getInt(0)
        val opCode = hBuf.getInt(12)
        if (msgLen < 21 || msgLen > MAX_FRAME_BYTES) {
            throw IOException("Invalid MongoDB OP_MSG length: $msgLen")
        }
        if (opCode != OP_MSG) {
            throw IOException("Unexpected MongoDB opcode: $opCode (expected OP_MSG 2013)")
        }
        val body = readExact(input, msgLen - 16)
        var pos = 4 // skip flagBits
        val merged = LinkedHashMap<String, Any?>()
        while (pos < body.size) {
            val kind = body[pos++].toInt() and 0xFF
            if (kind == 0) {
                val (doc, nextPos) = BsonCodec.decodeDocument(body, pos)
                merged.putAll(doc)
                pos = nextPos
            } else if (kind == 1) {
                val secLen = ByteBuffer.wrap(body, pos, 4).order(ByteOrder.LITTLE_ENDIAN).int
                pos += secLen
            } else {
                throw IOException("Unsupported OP_MSG section kind: $kind")
            }
        }
        return merged
    }

    private fun readExact(input: InputStream, count: Int): ByteArray {
        val out = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val read = input.read(out, offset, count - offset)
            if (read < 0) throw EOFException("MongoDB connection closed unexpectedly")
            offset += read
        }
        return out
    }
}

/**
 * Pure JDK SCRAM-SHA-256 helpers (RFC 5802 / RFC 7677, Android API 26+).
 */
object ScramSha256 {
    private val rng = SecureRandom()

    fun escapeUsername(user: String): String =
        user.replace("=", "=3D").replace(",", "=2C")

    fun generateClientNonce(): String {
        val bytes = ByteArray(24)
        rng.nextBytes(bytes)
        return Base64.getEncoder().encodeToString(bytes)
    }

    fun clientFirstMessage(username: String, clientNonce: String): Pair<String, String> {
        val bare = "n=${escapeUsername(username)},r=$clientNonce"
        return bare to "n,,$bare"
    }

    fun parseKv(msg: String): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for (part in msg.split(',')) {
            val eq = part.indexOf('=')
            if (eq > 0) out[part.substring(0, eq)] = part.substring(eq + 1)
        }
        return out
    }

    fun computeClientFinal(
        password: String,
        clientFirstBare: String,
        clientNonce: String,
        serverFirstMsg: String
    ): Pair<String, ByteArray> {
        val sf = parseKv(serverFirstMsg)
        val combinedNonce = sf["r"] ?: throw IOException("SCRAM server-first missing nonce")
        val saltB64 = sf["s"] ?: throw IOException("SCRAM server-first missing salt")
        val iterations = sf["i"]?.toIntOrNull() ?: throw IOException("SCRAM server-first invalid iterations")
        if (!combinedNonce.startsWith(clientNonce) || combinedNonce.length <= clientNonce.length) {
            throw IOException("SCRAM server nonce does not extend client nonce")
        }
        if (iterations < 4096 || iterations > 200_000) {
            throw IOException("SCRAM iteration count out of safe bounds: $iterations")
        }

        val salt = Base64.getDecoder().decode(saltB64)
        val saltedPassword = pbkdf2HmacSha256(password, salt, iterations)
        val clientKey = hmacSha256(saltedPassword, "Client Key".toByteArray(Charsets.UTF_8))
        val storedKey = sha256(clientKey)
        val serverKey = hmacSha256(saltedPassword, "Server Key".toByteArray(Charsets.UTF_8))

        val finalWithoutProof = "c=biws,r=$combinedNonce"
        val authMessage = "$clientFirstBare,$serverFirstMsg,$finalWithoutProof"
        val authBytes = authMessage.toByteArray(Charsets.UTF_8)

        val clientSignature = hmacSha256(storedKey, authBytes)
        val clientProof = ByteArray(clientKey.size) { i -> (clientKey[i].toInt() xor clientSignature[i].toInt()).toByte() }
        val expectedServerSig = hmacSha256(serverKey, authBytes)

        val proofB64 = Base64.getEncoder().encodeToString(clientProof)
        return "$finalWithoutProof,p=$proofB64" to expectedServerSig
    }

    fun verifyServerFinal(serverFinalMsg: String, expectedServerSig: ByteArray): Boolean {
        val sf = parseKv(serverFinalMsg)
        val vB64 = sf["v"] ?: return false
        val actual = runCatching { Base64.getDecoder().decode(vB64) }.getOrNull() ?: return false
        return MessageDigest.isEqual(actual, expectedServerSig)
    }

    private fun pbkdf2HmacSha256(password: String, salt: ByteArray, iterations: Int): ByteArray {
        val spec = PBEKeySpec(password.toCharArray(), salt, iterations, 256)
        return SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
    }

    private fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    private fun sha256(data: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-256").digest(data)
}

/**
 * Concrete Android-safe BYO-MongoDB adapter implementing [BackupStorageAdapter] using
 * pure Kotlin sockets + TLS + SCRAM-SHA-256 + DoH SRV/TXT + OP_MSG (zero javax.naming deps).
 */
class MongoBackupStorageAdapter(
    private val rawUri: String,
    private val collectionName: String = DEFAULT_COLLECTION,
    private val connectTimeoutMs: Int = DEFAULT_CONNECT_TIMEOUT_MS,
    private val socketTimeoutMs: Int = DEFAULT_SOCKET_TIMEOUT_MS,
    private val allowLocalTestMode: Boolean = false,
    private val dnsResolver: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) },
    private val srvResolver: (String) -> List<SrvRecord> = { DohMongoResolver().resolveSrv(it) },
    private val txtResolver: (String) -> Map<String, String> = { DohMongoResolver().resolveTxt(it) },
    private val sslSocketFactory: SSLSocketFactory = SSLSocketFactory.getDefault() as SSLSocketFactory
) : BackupStorageAdapter {

    companion object {
        const val DEFAULT_COLLECTION = "redrelay_kv_backups"
        const val DEFAULT_CONNECT_TIMEOUT_MS = 3_000
        const val DEFAULT_SOCKET_TIMEOUT_MS = 5_000
    }

    private val parsed: ParsedMongoUri = MongoUriParser.parse(rawUri)
    private val reqIdGen = AtomicInteger(1)
    private val ioLock = Any()
    private var socket: Socket? = null
    private var input: BufferedInputStream? = null
    private var output: BufferedOutputStream? = null
    private var activeDbName: String = parsed.database
    private var activeAuthSource: String = parsed.authSource
    private var authenticated: Boolean = false

    fun getMaskedHost(): String = parsed.maskedHost()

    private fun validateAndResolveAddresses(host: String): List<InetAddress> {
        val addrs = dnsResolver(host)
        if (addrs.isEmpty()) throw IOException("MongoDB hostname resolved to no addresses")
        if (!allowLocalTestMode) {
            for (addr in addrs) {
                if (DirectPeerSecurity.isPrivateOrReservedAddress(addr)) {
                    throw SecurityException("MongoDB host resolves to blocked private/reserved IP")
                }
            }
        }
        return addrs.toList()
    }

    private fun resolveSeedHosts(): List<MongoHostPort> {
        if (!parsed.isSrv) return parsed.hosts
        val baseHost = parsed.hosts.first().host
        val txtOpts = runCatching { txtResolver(baseHost) }.getOrDefault(emptyMap())
        if (!parsed.options.containsKey("authsource") && !txtOpts["authsource"].isNullOrBlank()) {
            activeAuthSource = txtOpts["authsource"]!!
        }
        val srvRecords = srvResolver(baseHost)
        if (srvRecords.isEmpty()) throw IOException("No SRV records found for MongoDB host")
        return srvRecords.map { MongoHostPort(it.target, it.port) }
    }

    private fun ensureConnected() {
        val existing = socket
        if (existing != null && !existing.isClosed && existing.isConnected && authenticated) return
        closeInternal()

        val seeds = resolveSeedHosts()
        var lastErr: Exception? = null
        for (hp in seeds) {
            try {
                connectSingleHost(hp, hop = 0)
                return
            } catch (e: Exception) {
                closeInternal()
                lastErr = e
            }
        }
        throw lastErr ?: IOException("Failed to connect to BYO-MongoDB")
    }

    private fun connectSingleHost(hp: MongoHostPort, hop: Int) {
        if (hop > 2) throw IOException("Too many MongoDB primary redirects")
        val addrs = validateAndResolveAddresses(hp.host)
        val pinned = addrs.first()

        val rawSock = Socket()
        rawSock.soTimeout = socketTimeoutMs
        rawSock.tcpNoDelay = true
        rawSock.connect(InetSocketAddress(pinned, hp.port), connectTimeoutMs)

        val finalSock: Socket = if (parsed.tls) {
            val sslSock = sslSocketFactory.createSocket(rawSock, hp.host, hp.port, true) as SSLSocket
            sslSock.soTimeout = socketTimeoutMs
            val params = sslSock.sslParameters
            params.serverNames = listOf(SNIHostName(hp.host))
            sslSock.sslParameters = params
            sslSock.startHandshake()
            if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(hp.host, sslSock.session)) {
                sslSock.close()
                throw SSLPeerUnverifiedException("TLS hostname verification failed for MongoDB host")
            }
            sslSock
        } else {
            rawSock
        }

        socket = finalSock
        input = BufferedInputStream(finalSock.getInputStream())
        output = BufferedOutputStream(finalSock.getOutputStream())

        // Discover primary if talking to a replica set member.
        val hello = sendCommandLocked(linkedMapOf("hello" to 1, "\$db" to "admin"))
        val isWritablePrimary = (hello["isWritablePrimary"] == true) || (hello["ismaster"] == true)
        val primaryStr = hello["primary"]?.toString()
        if (!isWritablePrimary && !primaryStr.isNullOrBlank()) {
            val pHost = MongoUriParser.parse("mongodb://$primaryStr/$activeDbName").hosts.first()
            closeInternal()
            connectSingleHost(pHost, hop + 1)
            return
        }

        val user = parsed.username
        val pass = parsed.password
        if (!user.isNullOrEmpty() && pass != null) {
            authenticateScramSha256Locked(user, pass, activeAuthSource)
        }
        authenticated = true
    }

    private fun authenticateScramSha256Locked(username: String, password: String, authDb: String) {
        val nonce = ScramSha256.generateClientNonce()
        val (clientFirstBare, clientFirstFull) = ScramSha256.clientFirstMessage(username, nonce)

        val startResp = sendCommandLocked(
            linkedMapOf(
                "saslStart" to 1,
                "mechanism" to "SCRAM-SHA-256",
                "payload" to clientFirstFull.toByteArray(Charsets.UTF_8),
                "autoAuthorize" to 1,
                "\$db" to authDb
            )
        )
        assertOk(startResp, "SCRAM saslStart failed")
        val convId = startResp["conversationId"]
        val serverFirstBytes = startResp["payload"] as? ByteArray
            ?: throw IOException("SCRAM saslStart missing payload")
        val serverFirstMsg = String(serverFirstBytes, Charsets.UTF_8)

        val (clientFinal, expectedServerSig) = ScramSha256.computeClientFinal(password, clientFirstBare, nonce, serverFirstMsg)
        val contResp = sendCommandLocked(
            linkedMapOf(
                "saslContinue" to 1,
                "conversationId" to convId,
                "payload" to clientFinal.toByteArray(Charsets.UTF_8),
                "\$db" to authDb
            )
        )
        assertOk(contResp, "SCRAM saslContinue failed")
        val serverFinalBytes = contResp["payload"] as? ByteArray
            ?: throw IOException("SCRAM saslContinue missing payload")
        val serverFinalMsg = String(serverFinalBytes, Charsets.UTF_8)
        if (!ScramSha256.verifyServerFinal(serverFinalMsg, expectedServerSig)) {
            throw IOException("SCRAM server signature verification failed")
        }

        if (contResp["done"] != true) {
            val finishResp = sendCommandLocked(
                linkedMapOf(
                    "saslContinue" to 1,
                    "conversationId" to convId,
                    "payload" to ByteArray(0),
                    "\$db" to authDb
                )
            )
            assertOk(finishResp, "SCRAM finalization failed")
        }
    }

    private fun sendCommandLocked(commandDoc: Map<String, Any?>): Map<String, Any?> {
        val out = output ?: throw IOException("MongoDB socket not open")
        val inp = input ?: throw IOException("MongoDB socket not open")
        val frame = MongoWireCodec.encodeOpMsg(reqIdGen.getAndIncrement(), commandDoc)
        out.write(frame)
        out.flush()
        return MongoWireCodec.readOpMsgResponse(inp)
    }

    private fun assertOk(resp: Map<String, Any?>, label: String) {
        val okVal = (resp["ok"] as? Number)?.toDouble() ?: 0.0
        if (okVal != 1.0) {
            val msg = resp["errmsg"]?.toString() ?: label
            throw IOException("$label: $msg")
        }
        val writeErrors = resp["writeErrors"] as? List<*>
        if (!writeErrors.isNullOrEmpty()) {
            throw IOException("$label: ${writeErrors.size} write error(s)")
        }
    }

    override suspend fun bulkWrite(ops: List<BackupBulkOp>) = withContext(Dispatchers.IO) {
        if (ops.isEmpty()) return@withContext
        synchronized(ioLock) {
            ensureConnected()
            val updates = ArrayList<Map<String, Any?>>()
            val deletes = ArrayList<Map<String, Any?>>()

            for (op in ops) {
                when (op) {
                    is BackupBulkOp.Upsert -> {
                        val d = op.document
                        val dumpBytes = Base64.getDecoder().decode(d.dumpBase64)
                        val setDoc = linkedMapOf<String, Any?>(
                            "ownerId" to d.ownerId,
                            "logicalNodeId" to d.logicalNodeId,
                            "db" to d.db,
                            "key" to d.key,
                            "dumpBuffer" to dumpBytes,
                            "pttlMs" to d.pttlMs,
                            "expireAt" to d.expireAtMs?.let { BsonDate(it) },
                            "updatedAt" to BsonDate(d.updatedAtMs)
                        )
                        updates.add(
                            linkedMapOf(
                                "q" to linkedMapOf(
                                    "ownerId" to d.ownerId,
                                    "logicalNodeId" to d.logicalNodeId,
                                    "db" to d.db,
                                    "key" to d.key
                                ),
                                "u" to linkedMapOf("\$set" to setDoc),
                                "upsert" to true,
                                "multi" to false
                            )
                        )
                    }
                    is BackupBulkOp.Delete -> {
                        deletes.add(
                            linkedMapOf(
                                "q" to linkedMapOf(
                                    "ownerId" to op.ownerId,
                                    "logicalNodeId" to op.logicalNodeId,
                                    "db" to op.db,
                                    "key" to op.key
                                ),
                                "limit" to 1
                            )
                        )
                    }
                    is BackupBulkOp.DeleteDb -> {
                        deletes.add(
                            linkedMapOf(
                                "q" to linkedMapOf(
                                    "ownerId" to op.ownerId,
                                    "logicalNodeId" to op.logicalNodeId,
                                    "db" to op.db
                                ),
                                "limit" to 0
                            )
                        )
                    }
                }
            }

            if (updates.isNotEmpty()) {
                val res = sendCommandLocked(
                    linkedMapOf(
                        "update" to collectionName,
                        "updates" to updates,
                        "ordered" to false,
                        "\$db" to activeDbName
                    )
                )
                assertOk(res, "MongoDB bulk update failed")
            }

            if (deletes.isNotEmpty()) {
                val res = sendCommandLocked(
                    linkedMapOf(
                        "delete" to collectionName,
                        "deletes" to deletes,
                        "ordered" to false,
                        "\$db" to activeDbName
                    )
                )
                assertOk(res, "MongoDB bulk delete failed")
            }
        }
    }

    @Suppress("UNCHECKED_CAST")
    override suspend fun find(
        ownerId: String,
        logicalNodeId: String,
        dbs: List<Int>?
    ): List<BackupDocument> = withContext(Dispatchers.IO) {
        synchronized(ioLock) {
            ensureConnected()
            val filter = linkedMapOf<String, Any?>(
                "ownerId" to ownerId,
                "logicalNodeId" to logicalNodeId
            )
            if (!dbs.isNullOrEmpty()) {
                filter["db"] = linkedMapOf("\$in" to dbs)
            }

            val docs = mutableListOf<BackupDocument>()
            val firstResp = sendCommandLocked(
                linkedMapOf(
                    "find" to collectionName,
                    "filter" to filter,
                    "batchSize" to 500,
                    "\$db" to activeDbName
                )
            )
            assertOk(firstResp, "MongoDB find failed")

            var cursor = firstResp["cursor"] as? Map<*, *>
            while (cursor != null) {
                val batch = (cursor["firstBatch"] ?: cursor["nextBatch"]) as? List<*> ?: emptyList<Any>()
                for (item in batch) {
                    val m = item as? Map<*, *> ?: continue
                    val dumpRaw = m["dumpBuffer"] as? ByteArray ?: continue
                    val expireMs = (m["expireAt"] as? BsonDate)?.epochMs
                    val updatedMs = (m["updatedAt"] as? BsonDate)?.epochMs ?: System.currentTimeMillis()
                    docs.add(
                        BackupDocument(
                            ownerId = m["ownerId"]?.toString() ?: ownerId,
                            logicalNodeId = m["logicalNodeId"]?.toString() ?: logicalNodeId,
                            db = (m["db"] as? Number)?.toInt() ?: 0,
                            key = m["key"]?.toString() ?: continue,
                            dumpBase64 = Base64.getEncoder().encodeToString(dumpRaw),
                            pttlMs = (m["pttlMs"] as? Number)?.toLong() ?: 0L,
                            expireAtMs = expireMs,
                            updatedAtMs = updatedMs
                        )
                    )
                }
                val cursorId = (cursor["id"] as? Number)?.toLong() ?: 0L
                if (cursorId == 0L) break
                val moreResp = sendCommandLocked(
                    linkedMapOf(
                        "getMore" to cursorId,
                        "collection" to collectionName,
                        "batchSize" to 500,
                        "\$db" to activeDbName
                    )
                )
                assertOk(moreResp, "MongoDB getMore failed")
                cursor = moreResp["cursor"] as? Map<*, *>
            }
            docs
        }
    }

    private fun closeInternal() {
        authenticated = false
        runCatching { socket?.close() }
        socket = null
        input = null
        output = null
    }

    override fun close() {
        synchronized(ioLock) { closeInternal() }
    }
}
