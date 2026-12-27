package com.redrelay.android.core

import com.google.gson.Gson
import com.redrelay.android.network.DirectPeerSecurity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.InetAddress
import java.net.URI
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android-safe Turso (LibSQL HTTP /v2/pipeline) implementation of [BackupStorageAdapter].
 * Uses existing OkHttp with strict 3s connect / 5s read timeouts and SSRF protection.
 * Zero desktop-only dependencies.
 */
class TursoBackupStorageAdapter(
    private val rawTursoUrl: String,
    private val authToken: String,
    private val allowLocalTestMode: Boolean = false,
    private val dnsResolver: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) },
    private val httpClientOverride: OkHttpClient? = null
) : BackupStorageAdapter {

    companion object {
        const val CREATE_TABLE_SQL =
            "CREATE TABLE IF NOT EXISTS redrelay_backups (" +
                "owner_id TEXT NOT NULL, logical_node_id TEXT NOT NULL, db INTEGER NOT NULL, " +
                "key TEXT NOT NULL, dump_b64 TEXT NOT NULL, expire_at INTEGER, updated_at INTEGER NOT NULL, " +
                "PRIMARY KEY (owner_id, logical_node_id, db, key))"

        const val UPSERT_SQL =
            "INSERT INTO redrelay_backups (owner_id, logical_node_id, db, key, dump_b64, expire_at, updated_at) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(owner_id, logical_node_id, db, key) DO UPDATE SET " +
                "dump_b64=excluded.dump_b64, expire_at=excluded.expire_at, updated_at=excluded.updated_at"

        const val DELETE_KEY_SQL =
            "DELETE FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ? AND db = ? AND key = ?"

        const val DELETE_DB_SQL =
            "DELETE FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ? AND db = ?"

        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun normalizeUrl(raw: String, allowHttpForTest: Boolean = false): String {
            var s = raw.trim()
            if (s.isEmpty()) throw IllegalArgumentException("tursoUrl is required")
            if (s.startsWith("libsql://", ignoreCase = true)) {
                s = "https://" + s.substring(9)
            }
            val uri = try {
                URI(s)
            } catch (_: Exception) {
                throw IllegalArgumentException("Invalid tursoUrl")
            }
            val scheme = uri.scheme?.lowercase().orEmpty()
            if (scheme != "https" && !(allowHttpForTest && scheme == "http")) {
                throw IllegalArgumentException("tursoUrl must use https:// or libsql://")
            }
            if (!uri.rawUserInfo.isNullOrEmpty()) {
                throw IllegalArgumentException("tursoUrl must not contain embedded credentials")
            }
            if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) {
                throw IllegalArgumentException("tursoUrl must not contain query parameters or fragments")
            }
            val host = (uri.host ?: "").lowercase()
            if (host.isEmpty()) throw IllegalArgumentException("tursoUrl missing hostname")
            if (!allowHttpForTest && (!host.endsWith(".turso.io") || host.length <= 9 || host.startsWith("."))) {
                throw IllegalArgumentException("tursoUrl must use a valid *.turso.io hostname")
            }
            val portPart = if (uri.port != -1) ":${uri.port}" else ""
            return "$scheme://$host$portPart"
        }

        internal fun libsqlArg(value: Any?): Map<String, Any?> = when (value) {
            null -> mapOf("type" to "null")
            is Int -> mapOf("type" to "integer", "value" to value.toString())
            is Long -> mapOf("type" to "integer", "value" to value.toString())
            else -> mapOf("type" to "text", "value" to value.toString())
        }

        internal fun parseCell(cell: Map<*, *>?): Any? {
            if (cell == null) return null
            return when (cell["type"]?.toString()) {
                "null" -> null
                "integer" -> cell["value"]?.toString()?.toLongOrNull()
                "float" -> (cell["value"] as? Number)?.toDouble() ?: cell["value"]?.toString()?.toDoubleOrNull()
                else -> cell["value"]?.toString()
            }
        }
    }

    private val gson = Gson()
    private val baseUrl: String = normalizeUrl(rawTursoUrl, allowLocalTestMode)
    private val hostname: String = URI(baseUrl).host.lowercase()
    private val tableReady = AtomicBoolean(false)

    private fun validateAndResolveAddresses(): List<InetAddress> {
        val records = dnsResolver(hostname)
        if (records.isEmpty()) throw IOException("Turso hostname resolved to no addresses")
        if (!allowLocalTestMode) {
            for (addr in records) {
                if (DirectPeerSecurity.isPrivateOrReservedAddress(addr)) {
                    throw SecurityException("Turso hostname resolves to blocked private/reserved IP")
                }
            }
        }
        return records.toList()
    }

    private fun buildClient(validated: List<InetAddress>): OkHttpClient {
        if (httpClientOverride != null) return httpClientOverride
        val pinnedDns = object : Dns {
            override fun lookup(host: String): List<InetAddress> {
                return if (host.equals(hostname, ignoreCase = true)) validated else emptyList()
            }
        }
        return OkHttpClient.Builder()
            .dns(pinnedDns)
            .connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.SECONDS)
            .callTimeout(7, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
            .build()
    }

    private fun executePipeline(stmts: List<Map<String, Any?>>): List<Map<*, *>> {
        val validated = validateAndResolveAddresses()
        val client = buildClient(validated)

        val requests = ArrayList<Map<String, Any?>>(stmts.size + 2)
        if (!tableReady.get()) {
            requests.add(mapOf("type" to "execute", "stmt" to mapOf("sql" to CREATE_TABLE_SQL)))
        }
        for (stmt in stmts) {
            requests.add(mapOf("type" to "execute", "stmt" to stmt))
        }
        requests.add(mapOf("type" to "close"))

        val bodyJson = gson.toJson(mapOf("requests" to requests))
        // Never log authToken!
        val req = Request.Builder()
            .url("$baseUrl/v2/pipeline")
            .header("Authorization", "Bearer $authToken")
            .header("Content-Type", "application/json")
            .post(bodyJson.toRequestBody(JSON_MEDIA))
            .build()

        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                throw IOException("Turso HTTP pipeline failed (HTTP ${resp.code})")
            }
            val text = resp.body?.string().orEmpty()
            val parsed = gson.fromJson(text, Map::class.java) ?: return emptyList()
            val results = (parsed["results"] as? List<*>)?.filterIsInstance<Map<*, *>>() ?: emptyList()
            for (r in results) {
                if (r["type"]?.toString() == "error") {
                    val errMap = r["error"] as? Map<*, *>
                    throw IOException("Turso SQL error: ${errMap?.get("message")?.toString() ?: "pipeline error"}")
                }
            }
            tableReady.set(true)
            return results
        }
    }

    override suspend fun bulkWrite(ops: List<BackupBulkOp>) = withContext(Dispatchers.IO) {
        if (ops.isEmpty()) return@withContext
        val stmts = ArrayList<Map<String, Any?>>(ops.size)
        for (op in ops) {
            when (op) {
                is BackupBulkOp.Upsert -> {
                    val d = op.document
                    stmts.add(
                        mapOf(
                            "sql" to UPSERT_SQL,
                            "args" to listOf(
                                libsqlArg(d.ownerId),
                                libsqlArg(d.logicalNodeId),
                                libsqlArg(d.db),
                                libsqlArg(d.key),
                                libsqlArg(d.dumpBase64),
                                libsqlArg(d.expireAtMs),
                                libsqlArg(d.updatedAtMs)
                            )
                        )
                    )
                }
                is BackupBulkOp.Delete -> {
                    stmts.add(
                        mapOf(
                            "sql" to DELETE_KEY_SQL,
                            "args" to listOf(
                                libsqlArg(op.ownerId),
                                libsqlArg(op.logicalNodeId),
                                libsqlArg(op.db),
                                libsqlArg(op.key)
                            )
                        )
                    )
                }
                is BackupBulkOp.DeleteDb -> {
                    stmts.add(
                        mapOf(
                            "sql" to DELETE_DB_SQL,
                            "args" to listOf(
                                libsqlArg(op.ownerId),
                                libsqlArg(op.logicalNodeId),
                                libsqlArg(op.db)
                            )
                        )
                    )
                }
            }
        }
        executePipeline(stmts)
    }

    override suspend fun find(
        ownerId: String,
        logicalNodeId: String,
        dbs: List<Int>?
    ): List<BackupDocument> = withContext(Dispatchers.IO) {
        val cleanDbs = dbs?.filter { it in 0..31 }?.takeIf { it.isNotEmpty() }
        val args = mutableListOf(libsqlArg(ownerId), libsqlArg(logicalNodeId))
        val sql = buildString {
            append("SELECT db, key, dump_b64, expire_at, updated_at FROM redrelay_backups WHERE owner_id = ? AND logical_node_id = ?")
            if (cleanDbs != null) {
                append(" AND db IN (")
                append(cleanDbs.joinToString(", ") { "?" })
                append(")")
                cleanDbs.forEach { args.add(libsqlArg(it)) }
            }
        }

        val results = executePipeline(listOf(mapOf("sql" to sql, "args" to args)))
        val selectResult = results.firstOrNull { r ->
            if (r["type"]?.toString() != "ok") return@firstOrNull false
            val resp = r["response"] as? Map<*, *> ?: return@firstOrNull false
            val res = resp["result"] as? Map<*, *> ?: return@firstOrNull false
            val cols = res["cols"] as? List<*>
            return@firstOrNull !cols.isNullOrEmpty()
        } ?: return@withContext emptyList()

        val resultBody = ((selectResult["response"] as Map<*, *>)["result"] as Map<*, *>)
        val colNames = (resultBody["cols"] as List<*>).mapNotNull { (it as? Map<*, *>)?.get("name")?.toString() }
        val rows = resultBody["rows"] as? List<*> ?: return@withContext emptyList()

        val out = mutableListOf<BackupDocument>()
        for (rowRaw in rows) {
            val cells = rowRaw as? List<*> ?: continue
            val rowMap = LinkedHashMap<String, Any?>(colNames.size)
            colNames.forEachIndexed { idx, name ->
                rowMap[name] = parseCell(cells.getOrNull(idx) as? Map<*, *>)
            }
            val key = rowMap["key"]?.toString() ?: continue
            val dumpB64 = rowMap["dump_b64"]?.toString() ?: continue
            out.add(
                BackupDocument(
                    ownerId = ownerId,
                    logicalNodeId = logicalNodeId,
                    db = (rowMap["db"] as? Number)?.toInt() ?: 0,
                    key = key,
                    dumpBase64 = dumpB64,
                    pttlMs = 0L,
                    expireAtMs = (rowMap["expire_at"] as? Number)?.toLong(),
                    updatedAtMs = (rowMap["updated_at"] as? Number)?.toLong() ?: System.currentTimeMillis()
                )
            )
        }
        out
    }

    override fun close() {
        // Stateless HTTP adapter; nothing persistent to close.
    }
}
