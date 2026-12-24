package com.redrelay.android.network

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * DB Registry + Live Switch + Scheduled Switch contract models.
 *
 * Hub contract (implemented hub-side; this file only parses/builds exactly
 * those shapes - no extra fields are invented):
 *  - GET    /api/dbs                          -> {ok, dbs:[DbRecord], nodes:[DbNodeOption]}
 *  - POST   /api/dbs {name, logicalIndex?}    -> {ok, db}
 *  - DELETE /api/dbs/:id (?force=1 if assigned)
 *  - POST   /api/dbs/assign {dbIds, nodeId|null} -> {ok, assigned:[]}
 *  - POST   /api/dbs/transfer/preflight {dbIds, toNodeId} -> {ok, tests:[{name,ok,detail,ms}]}
 *  - POST   /api/dbs/transfer {dbIds, toNodeId} -> {ok, transferred:[]} | {ok:false, error}
 *  - GET    /api/dbs/schedules                -> {ok, schedules:[DbScheduleRecord]}
 *  - POST   /api/dbs/schedules {dbIds, fromNodeId, toNodeId, runAt(ISO UTC)} -> {ok, schedule}
 *  - DELETE /api/dbs/schedules/:id            -> {ok}
 *
 * A DB is its own entity: name + URL stay the same when its node is deleted
 * or when it is live-switched to another node; only the assignment moves.
 */
data class DbRecord(
    val id: String,
    val name: String,
    val logicalIndex: Int?,
    val assignedNodeId: String?,
    val assignedNodeName: String?,
    val status: String,
    val url: String?,
    val keyCount: Long?,
    val createdAt: String?,
    val updatedAt: String?
)

data class DbNodeOption(
    val id: String,
    val name: String,
    val online: Boolean,
    val type: String
)

data class DbRegistrySnapshot(
    val dbs: List<DbRecord>,
    val nodes: List<DbNodeOption>
)

data class DbPreflightTest(
    val name: String,
    val ok: Boolean,
    val detail: String,
    val ms: Long?
)

data class DbPreflightResult(
    val ok: Boolean,
    val tests: List<DbPreflightTest>
)

data class DbScheduleRecord(
    val id: String,
    val dbIds: List<String>,
    val dbNames: List<String>,
    val fromNodeId: String?,
    val toNodeId: String?,
    val runAt: String?,
    val status: String,
    val result: String?,
    val error: String?,
    val createdAt: String?
)

/**
 * Pure parsing / request-body building for the contract above. Kept free of
 * Android and HTTP so unit tests can pin the exact wire shapes. Gson decodes
 * JSON numbers as Double and objects as Map<*, *>, so every accessor here is
 * defensive: a missing/null field becomes null/empty, never a fake value.
 */
object DbRegistryContract {

    // --- Request bodies (exact contract keys) ---

    fun createDbBody(name: String, logicalIndex: Int?): Map<String, Any?> =
        if (logicalIndex == null) {
            mapOf("name" to name)
        } else {
            mapOf("name" to name, "logicalIndex" to logicalIndex)
        }

    /** nodeId = null means unassign; the key must still be sent (explicit null). */
    fun assignBody(dbIds: List<String>, nodeId: String?): Map<String, Any?> =
        mapOf("dbIds" to dbIds, "nodeId" to nodeId)

    fun transferBody(dbIds: List<String>, toNodeId: String): Map<String, Any?> =
        mapOf("dbIds" to dbIds, "toNodeId" to toNodeId)

    fun scheduleBody(
        dbIds: List<String>,
        fromNodeId: String?,
        toNodeId: String,
        runAtIsoUtc: String
    ): Map<String, Any?> = mapOf(
        "dbIds" to dbIds,
        "fromNodeId" to fromNodeId,
        "toNodeId" to toNodeId,
        "runAt" to runAtIsoUtc
    )

    // --- Response parsing ---

    fun parseRegistry(res: Map<String, Any?>): DbRegistrySnapshot = DbRegistrySnapshot(
        dbs = mapList(res["dbs"]).mapNotNull { parseDb(it) },
        nodes = mapList(res["nodes"]).mapNotNull { parseNode(it) }
    )

    fun parseDb(raw: Any?): DbRecord? {
        val m = raw as? Map<*, *> ?: return null
        val id = str(m["id"]) ?: return null
        return DbRecord(
            id = id,
            name = str(m["name"]) ?: id,
            logicalIndex = intOrNull(m["logicalIndex"]),
            assignedNodeId = str(m["assignedNodeId"]),
            assignedNodeName = str(m["assignedNodeName"]),
            status = str(m["status"]) ?: "unknown",
            url = str(m["url"]),
            keyCount = longOrNull(m["keyCount"]),
            createdAt = str(m["createdAt"]),
            updatedAt = str(m["updatedAt"])
        )
    }

    fun parseNode(raw: Any?): DbNodeOption? {
        val m = raw as? Map<*, *> ?: return null
        val id = str(m["id"]) ?: return null
        return DbNodeOption(
            id = id,
            name = str(m["name"]) ?: id,
            online = m["online"] == true,
            type = str(m["type"]) ?: ""
        )
    }

    fun parsePreflight(res: Map<String, Any?>): DbPreflightResult {
        val tests = mapList(res["tests"]).map { m ->
            DbPreflightTest(
                name = str(m["name"]) ?: "test",
                ok = m["ok"] == true,
                detail = str(m["detail"]) ?: "",
                ms = longOrNull(m["ms"])
            )
        }
        // Trust the hub verdict; if it is absent, derive from the tests so a
        // failed test can never read as a pass.
        val ok = (res["ok"] as? Boolean) ?: (tests.isNotEmpty() && tests.all { it.ok })
        return DbPreflightResult(ok = ok && tests.all { it.ok }, tests = tests)
    }

    fun parseSchedules(res: Map<String, Any?>): List<DbScheduleRecord> =
        mapList(res["schedules"]).mapNotNull { parseSchedule(it) }

    fun parseSchedule(raw: Any?): DbScheduleRecord? {
        val m = raw as? Map<*, *> ?: return null
        val id = str(m["id"]) ?: return null
        return DbScheduleRecord(
            id = id,
            dbIds = stringList(m["dbIds"]),
            dbNames = stringList(m["dbNames"]),
            fromNodeId = str(m["fromNodeId"]),
            toNodeId = str(m["toNodeId"]),
            runAt = str(m["runAt"]),
            status = str(m["status"]) ?: "unknown",
            result = stringify(m["result"]),
            error = str(m["error"]),
            createdAt = str(m["createdAt"])
        )
    }

    /** assigned / transferred id lists; entries may be ids or db objects. */
    fun parseIdList(raw: Any?): List<String> {
        val list = raw as? List<*> ?: return emptyList()
        return list.mapNotNull { entry ->
            when (entry) {
                is String -> entry.takeIf { it.isNotBlank() }
                is Map<*, *> -> str(entry["id"])
                else -> null
            }
        }
    }

    // --- Time helpers (schedule runAt is ISO UTC on the wire) ---

    private val isoUtcFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
            .withZone(ZoneId.of("UTC"))

    fun epochMsToIsoUtc(epochMs: Long): String =
        isoUtcFormatter.format(Instant.ofEpochMilli(epochMs))

    fun isoToEpochMs(iso: String?): Long? {
        if (iso.isNullOrBlank()) return null
        return runCatching { Instant.parse(iso.trim()).toEpochMilli() }.getOrNull()
    }

    /**
     * Human time in the device zone (IST for the owner), e.g.
     * "24 Dec 2026, 9:30 pm IST". Falls back to the raw hub string.
     */
    fun formatLocalTime(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String {
        val ms = isoToEpochMs(iso) ?: return iso?.takeIf { it.isNotBlank() } ?: "--"
        val fmt = DateTimeFormatter.ofPattern("d MMM yyyy, h:mm a z", Locale.ENGLISH)
            .withZone(zone)
        return fmt.format(Instant.ofEpochMilli(ms))
    }

    // --- Defensive accessors ---

    private fun mapList(raw: Any?): List<Map<*, *>> =
        (raw as? List<*>)?.filterIsInstance<Map<*, *>>() ?: emptyList()

    private fun stringList(raw: Any?): List<String> =
        (raw as? List<*>)?.mapNotNull { str(it) } ?: emptyList()

    private fun str(raw: Any?): String? =
        (raw as? String)?.takeIf { it.isNotBlank() }

    private fun intOrNull(raw: Any?): Int? = when (raw) {
        is Number -> raw.toInt()
        is String -> raw.trim().toIntOrNull()
        else -> null
    }

    private fun longOrNull(raw: Any?): Long? = when (raw) {
        is Number -> raw.toLong()
        is String -> raw.trim().toLongOrNull()
        else -> null
    }

    private fun stringify(raw: Any?): String? = when (raw) {
        null -> null
        is String -> raw.takeIf { it.isNotBlank() }
        is Map<*, *> -> str(raw["message"]) ?: str(raw["summary"])
        else -> raw.toString()
    }
}
