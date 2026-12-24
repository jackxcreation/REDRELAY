package com.redrelay.android.ui.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import java.util.Base64
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.CompareArrows
import androidx.compose.material.icons.outlined.Bookmark
import androidx.compose.material.icons.outlined.BookmarkBorder
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.google.gson.Gson
import com.google.gson.GsonBuilder
import com.google.gson.JsonParser
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRSearchField
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.StatusPill
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Decodes 3-segment JWT tokens safely in read-only visual inspection without external deps.
 */
fun tryDecodeJwtPreview(raw: String): String? {
    val parts = raw.trim().split('.')
    if (parts.size != 3 || parts.any { it.isBlank() }) return null
    return runCatching {
        fun decodeSeg(seg: String): String {
            val padded = seg.replace('-', '+').replace('_', '/')
                .let { it + "=".repeat((4 - it.length % 4) % 4) }
            val decoded = String(Base64.getDecoder().decode(padded), Charsets.UTF_8)
            val json = JsonParser.parseString(decoded)
            return GsonBuilder().setPrettyPrinting().create().toJson(json)
        }
        "Header:\n${decodeSeg(parts[0])}\n\nPayload:\n${decodeSeg(parts[1])}"
    }.getOrNull()
}

/**
 * Rich Key Inspector Sheet (mirrors redrelay-browser.js Pane 3):
 * - Structured Visual Editors per type (String + JWT + Counter, Hash HSET/HDEL, List LPUSH/RPUSH/LSET/LREM, Set SADD/SREM, ZSet ZADD/ZINCRBY/ZREM)
 * - Raw JSON Pretty / Minify editor
 * - Quick TTL presets, Pin Bookmark, Export JSON, Side-by-Side Diff, Rename, Clone, Delete
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun StructuredKeyEditorSheet(
    app: RedRelayApp,
    useRemote: Boolean,
    remoteNodeId: String?,
    db: Int,
    keyData: Map<String, Any?>,
    isPinned: Boolean,
    onRefreshKey: suspend (String) -> Map<String, Any?>?,
    onKeySaved: (String) -> Unit,
    onDeleted: () -> Unit,
    onTogglePin: () -> Unit,
    onOpenDiff: (String) -> Unit,
    onExportSingle: (String, String) -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val gson = remember { Gson() }
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }

    val kName = keyData["key"]?.toString().orEmpty()
    val kType = keyData["type"]?.toString()?.lowercase() ?: "string"
    val memBytes = (keyData["memBytes"] as? Number)?.toLong() ?: 0L
    val encoding = keyData["encoding"]?.toString() ?: "--"
    val lengthVal = (keyData["length"] as? Number)?.toLong()

    var currentMap by remember(keyData) { mutableStateOf(keyData) }
    val rawVal = currentMap["value"]
    val initialFormatted = remember(currentMap) {
        if (rawVal is String) rawVal else prettyGson.toJson(rawVal)
    }
    var editValue by remember(keyData) { mutableStateOf(initialFormatted) }
    var editTtl by remember(keyData) { mutableStateOf((currentMap["ttl"] as? Number)?.toString() ?: "-1") }
    var visualMode by remember(kName) { mutableStateOf(true) }

    // Sub-type form inputs
    var hashField by remember { mutableStateOf("") }
    var hashVal by remember { mutableStateOf("") }
    var listVal by remember { mutableStateOf("") }
    var listIdxEdit by remember { mutableStateOf("") }
    var setMember by remember { mutableStateOf("") }
    var zMember by remember { mutableStateOf("") }
    var zScore by remember { mutableStateOf("1") }
    var renameIn by remember(kName) { mutableStateOf(kName) }
    var cloneDbIn by remember(kName) { mutableStateOf(((db + 1) % 32).toString()) }
    var cloneKeyIn by remember(kName) { mutableStateOf("${kName}_copy") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    var msg by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(currentMap) {
        editValue = if (currentMap["value"] is String) currentMap["value"]?.toString().orEmpty() else prettyGson.toJson(currentMap["value"])
        editTtl = (currentMap["ttl"] as? Number)?.toString() ?: "-1"
    }

    suspend fun execMutate(action: String, params: Map<String, Any?>, localCmd: List<String>) {
        busy = true; err = null
        runCatching {
            if (useRemote && remoteNodeId != null) {
                app.hubApi.browserKeyMutate(
                    remoteNodeId,
                    mapOf("db" to db, "key" to kName, "action" to action) + params
                )
            } else {
                app.redisManager.execCommand(db, localCmd, "admin", "android_browser", true)
            }
            onRefreshKey(kName)?.let { currentMap = it }
            msg = "Applied $action"
            onKeySaved("Updated $kName ($action)")
        }.onFailure { err = it.message }
        busy = false
    }

    RRBottomSheet(
        title = kName,
        subtitle = "${kType.uppercase()} • ${memBytes}B • enc:$encoding${lengthVal?.let { " • len:$it" } ?: ""}",
        onDismiss = onDismiss
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.DANGER, horizontalPadding = 0.dp, onDismiss = { err = null })
            if (msg != null) RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, horizontalPadding = 0.dp, onDismiss = { msg = null })

            // Header utility bar: Visual/Raw, Pin, Diff, Copy, Export JSON
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                RRChip("Visual Editor", visualMode, { visualMode = true }, RrColors.Info)
                RRChip("Raw / JSON", !visualMode, { visualMode = false }, RrColors.Purple)
                RRChip(if (isPinned) "Pinned ★" else "Pin ☆", isPinned, { onTogglePin() }, RrColors.Warning)
                RRButtonSecondary("Diff ⇄", onClick = { onOpenDiff(kName) })
                RRButtonSecondary("Copy Val", icon = Icons.Outlined.ContentCopy, onClick = {
                    SecureClipboard.copySensitive(context, kName, editValue)
                    msg = "Copied value"
                })
                RRButtonSecondary("Export JSON", icon = Icons.Outlined.Download, onClick = {
                    val recJson = prettyGson.toJson(mapOf("records" to listOf(mapOf("key" to kName, "type" to kType, "ttl" to (editTtl.toLongOrNull() ?: -1L), "value" to rawVal))))
                    onExportSingle("${kName.replace(":", "_")}.json", recJson)
                })
            }

            // TTL Quick Controls
            Text("TTL (${if ((editTtl.toLongOrNull() ?: -1L) < 0) "Permanent ∞" else "${editTtl}s"})", style = MaterialTheme.typography.labelMedium, color = RrColors.TextSecondary)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(listOf(60L to "60s", 600L to "10m", 3600L to "1h", 86400L to "24h", -1L to "Persist"), key = { it.first }) { (sec, lbl) ->
                    RRChip(lbl, editTtl.toLongOrNull() == sec, {
                        editTtl = sec.toString()
                        scope.launch {
                            runCatching {
                                val p = mapOf("db" to db, "key" to kName, "ttl" to sec)
                                if (useRemote && remoteNodeId != null) app.hubApi.nodeAdminOp(remoteNodeId, "key_ttl", p)
                                else app.redisManager.handleAdminOp("key_ttl", p)
                                onRefreshKey(kName)?.let { currentMap = it }
                                msg = if (sec < 0) "Key set to permanent" else "TTL -> ${sec}s"
                            }.onFailure { err = it.message }
                        }
                    }, RrColors.Success)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(editTtl, { editTtl = it }, "Custom TTL sec (-1)", modifier = Modifier.weight(1f))
                RRButtonSecondary("Apply TTL", onClick = {
                    val ttl = editTtl.toLongOrNull() ?: -1L
                    scope.launch {
                        runCatching {
                            val p = mapOf("db" to db, "key" to kName, "ttl" to ttl)
                            if (useRemote && remoteNodeId != null) app.hubApi.nodeAdminOp(remoteNodeId, "key_ttl", p)
                            else app.redisManager.handleAdminOp("key_ttl", p)
                            onRefreshKey(kName)?.let { currentMap = it }
                            msg = "TTL updated to $ttl"
                        }.onFailure { err = it.message }
                    }
                })
            }

            if (visualMode) {
                when (kType) {
                    "string" -> {
                        val strVal = rawVal?.toString().orEmpty()
                        val isNum = Regex("^-?\\d+$").matches(strVal.trim())
                        if (isNum) {
                            Text("Numeric Counter Quick Ops", style = MaterialTheme.typography.titleSmall)
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                items(listOf(-10, -1, 1, 10, 100), key = { it }) { delta ->
                                    RRChip(if (delta > 0) "+$delta" else "$delta", false, {
                                        scope.launch {
                                            execMutate(
                                                "str_incr",
                                                mapOf("delta" to delta),
                                                listOf("INCRBY", kName, delta.toString())
                                            )
                                        }
                                    }, RrColors.Info)
                                }
                            }
                        }
                        val jwt = remember(strVal) { tryDecodeJwtPreview(strVal) }
                        if (jwt != null) {
                            RRAlertBanner("Detected JWT — Decoded Header & Payload:", AlertBannerSeverity.INFO, horizontalPadding = 0.dp)
                            Text(jwt, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                        }
                        RRTextInput(editValue, { editValue = it }, "String Value", singleLine = false)
                    }

                    "hash" -> {
                        val entries = (rawVal as? Map<*, *>).orEmpty()
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRTextInput(hashField, { hashField = it }, "Field", modifier = Modifier.weight(0.42f))
                            RRTextInput(hashVal, { hashVal = it }, "Value", modifier = Modifier.weight(0.58f))
                        }
                        RRButtonPrimary("+ HSET Field", enabled = !busy && hashField.isNotBlank(), onClick = {
                            val f = hashField.trim(); val v = hashVal
                            scope.launch {
                                execMutate("hash_set", mapOf("field" to f, "value" to v), listOf("HSET", kName, f, v))
                                hashField = ""; hashVal = ""
                            }
                        }, modifier = Modifier.fillMaxWidth())
                        RRGroupedList(horizontalPadding = 0.dp) {
                            entries.entries.forEachIndexed { idx, (f, v) ->
                                if (idx > 0) RRDivider()
                                Row(modifier = Modifier.fillMaxWidth().padding(10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(f.toString(), style = MaterialTheme.typography.labelMedium, color = RrColors.Info, fontFamily = FontFamily.Monospace)
                                        Text(v?.toString().orEmpty(), style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                    }
                                    RRButtonSecondary("HDEL", contentColor = RrColors.Danger, onClick = {
                                        scope.launch { execMutate("hash_del", mapOf("field" to f.toString()), listOf("HDEL", kName, f.toString())) }
                                    })
                                }
                            }
                        }
                    }

                    "list" -> {
                        val itemsList = (rawVal as? List<*>).orEmpty()
                        RRTextInput(listVal, { listVal = it }, "Element Value")
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary("LPUSH", enabled = !busy && listVal.isNotEmpty(), onClick = {
                                val v = listVal
                                scope.launch { execMutate("list_push", mapOf("direction" to "left", "value" to v), listOf("LPUSH", kName, v)); listVal = "" }
                            }, modifier = Modifier.weight(1f))
                            RRButtonPrimary("RPUSH", enabled = !busy && listVal.isNotEmpty(), containerColor = RrColors.Info, onClick = {
                                val v = listVal
                                scope.launch { execMutate("list_push", mapOf("direction" to "right", "value" to v), listOf("RPUSH", kName, v)); listVal = "" }
                            }, modifier = Modifier.weight(1f))
                        }
                        if (itemsList.isNotEmpty()) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(listIdxEdit, { listIdxEdit = it.filter { c -> c.isDigit() } }, "Index", modifier = Modifier.weight(0.32f))
                                RRButtonSecondary("LSET at Index", enabled = !busy && listIdxEdit.isNotBlank(), onClick = {
                                    val i = listIdxEdit.toIntOrNull() ?: return@RRButtonSecondary
                                    val v = listVal
                                    scope.launch { execMutate("list_set", mapOf("index" to i, "value" to v), listOf("LSET", kName, i.toString(), v)); listVal = ""; listIdxEdit = "" }
                                }, modifier = Modifier.weight(0.68f))
                            }
                        }
                        RRGroupedList(horizontalPadding = 0.dp) {
                            itemsList.forEachIndexed { idx, el ->
                                if (idx > 0) RRDivider()
                                val s = el?.toString().orEmpty()
                                Row(modifier = Modifier.fillMaxWidth().padding(10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text("[$idx] $s", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("LREM", contentColor = RrColors.Danger, onClick = {
                                        scope.launch { execMutate("list_rem", mapOf("value" to s), listOf("LREM", kName, "1", s)) }
                                    })
                                }
                            }
                        }
                    }

                    "set" -> {
                        val members = (rawVal as? List<*>).orEmpty()
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRTextInput(setMember, { setMember = it }, "Member", modifier = Modifier.weight(1f))
                            RRButtonPrimary("+ SADD", enabled = !busy && setMember.isNotBlank(), onClick = {
                                val m = setMember.trim()
                                scope.launch { execMutate("set_add", mapOf("member" to m), listOf("SADD", kName, m)); setMember = "" }
                            })
                        }
                        RRGroupedList(horizontalPadding = 0.dp) {
                            members.forEachIndexed { idx, mem ->
                                if (idx > 0) RRDivider()
                                val s = mem?.toString().orEmpty()
                                Row(modifier = Modifier.fillMaxWidth().padding(10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text(s, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("SREM", contentColor = RrColors.Danger, onClick = {
                                        scope.launch { execMutate("set_rem", mapOf("member" to s), listOf("SREM", kName, s)) }
                                    })
                                }
                            }
                        }
                    }

                    "zset" -> {
                        val entries = (rawVal as? List<*>).orEmpty()
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRTextInput(zScore, { zScore = it }, "Score", modifier = Modifier.weight(0.32f))
                            RRTextInput(zMember, { zMember = it }, "Member", modifier = Modifier.weight(0.68f))
                        }
                        RRButtonPrimary("+ ZADD", enabled = !busy && zMember.isNotBlank(), onClick = {
                            val sc = zScore.toDoubleOrNull() ?: 0.0; val m = zMember.trim()
                            scope.launch { execMutate("zset_add", mapOf("score" to sc, "member" to m), listOf("ZADD", kName, sc.toString(), m)); zMember = "" }
                        }, modifier = Modifier.fillMaxWidth())
                        RRGroupedList(horizontalPadding = 0.dp) {
                            entries.forEachIndexed { idx, rawItem ->
                                if (idx > 0) RRDivider()
                                val itemMap = rawItem as? Map<*, *>
                                val m = itemMap?.get("member")?.toString() ?: rawItem?.toString().orEmpty()
                                val sc = itemMap?.get("score")?.toString() ?: "0"
                                Row(modifier = Modifier.fillMaxWidth().padding(10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(m, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                                        Text("score: $sc", style = MaterialTheme.typography.labelSmall, color = RrColors.Success)
                                    }
                                    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                        RRButtonSecondary("+1", onClick = {
                                            scope.launch { execMutate("zset_incr", mapOf("delta" to 1, "member" to m), listOf("ZINCRBY", kName, "1", m)) }
                                        })
                                        RRButtonSecondary("DEL", contentColor = RrColors.Danger, onClick = {
                                            scope.launch { execMutate("zset_rem", mapOf("member" to m), listOf("ZREM", kName, m)) }
                                        })
                                    }
                                }
                            }
                        }
                    }

                    else -> RRTextInput(editValue, { editValue = it }, "Value", singleLine = false)
                }
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonSecondary("{ } Pretty JSON", onClick = {
                        runCatching {
                            editValue = prettyGson.toJson(JsonParser.parseString(editValue))
                        }.onFailure { err = "Invalid JSON: ${it.message}" }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary("Minify", onClick = {
                        runCatching {
                            editValue = gson.toJson(JsonParser.parseString(editValue))
                        }.onFailure { err = "Invalid JSON: ${it.message}" }
                    }, modifier = Modifier.weight(1f))
                }
                RRTextInput(editValue, { editValue = it }, "Raw / JSON Value", singleLine = false)
            }

            if (!visualMode || kType == "string") {
                RRButtonPrimary("Save Value & TTL", onClick = {
                    val ttl = editTtl.toLongOrNull() ?: -1L
                    scope.launch {
                        runCatching {
                            val parsedVal: Any = if (kType == "string") editValue else runCatching { gson.fromJson(editValue, Any::class.java) }.getOrDefault(editValue)
                            val p = mapOf("db" to db, "key" to kName, "type" to kType, "ttl" to ttl, "value" to parsedVal)
                            if (useRemote && remoteNodeId != null) app.hubApi.nodeAdminOp(remoteNodeId, "key_set", p)
                            else app.redisManager.handleAdminOp("key_set", p)
                            onKeySaved("Saved $kName")
                            onDismiss()
                        }.onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
            }

            RRDivider()
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(renameIn, { renameIn = it }, "Rename Key", modifier = Modifier.weight(1f))
                RRButtonSecondary("Rename", onClick = {
                    val newK = renameIn.trim()
                    if (newK.isBlank()) return@RRButtonSecondary
                    scope.launch {
                        runCatching {
                            val p = mapOf("db" to db, "oldKey" to kName, "newKey" to newK)
                            if (useRemote && remoteNodeId != null) app.hubApi.nodeAdminOp(remoteNodeId, "key_rename", p)
                            else app.redisManager.handleAdminOp("key_rename", p)
                            onKeySaved("Renamed $kName -> $newK")
                            onDismiss()
                        }.onFailure { err = it.message }
                    }
                })
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(cloneDbIn, { cloneDbIn = it.filter { c -> c.isDigit() } }, "Dest DB", modifier = Modifier.weight(0.32f))
                RRTextInput(cloneKeyIn, { cloneKeyIn = it }, "Dest Key", modifier = Modifier.weight(0.68f))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonSecondary("Clone Key", onClick = {
                    val toDb = cloneDbIn.toIntOrNull()?.coerceIn(0, 31) ?: db
                    val destK = cloneKeyIn.trim().ifBlank { kName }
                    scope.launch {
                        runCatching {
                            if (useRemote && remoteNodeId != null) {
                                app.hubApi.cloneKey(remoteNodeId, db, toDb, kName, destK)
                            } else {
                                val p = mapOf("db" to toDb, "key" to destK, "type" to kType, "ttl" to (editTtl.toLongOrNull() ?: -1L), "value" to rawVal)
                                app.redisManager.handleAdminOp("key_set", p)
                            }
                            onKeySaved("Cloned $kName -> DB$toDb:$destK")
                            onDismiss()
                        }.onFailure { err = it.message }
                    }
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Delete Key", contentColor = RrColors.Danger, onClick = {
                    scope.launch {
                        runCatching {
                            val p = mapOf("db" to db, "key" to kName)
                            if (useRemote && remoteNodeId != null) app.hubApi.nodeAdminOp(remoteNodeId, "key_delete", p)
                            else app.redisManager.handleAdminOp("key_delete", p)
                            onDeleted()
                        }.onFailure { err = it.message }
                    }
                }, modifier = Modifier.weight(1f))
            }
        }
    }
}

/**
 * Side-by-Side Key Diff Sheet (`POST /api/nodes/:nodeId/browser/diff` + local comparison fallback).
 */
@Composable
fun KeyDiffSheet(
    app: RedRelayApp,
    useRemote: Boolean,
    remoteNodeId: String?,
    leftDb: Int,
    leftKey: String,
    onDismiss: () -> Unit
) {
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().create() }
    var rightDbIn by remember { mutableStateOf(leftDb.toString()) }
    var rightKeyIn by remember { mutableStateOf(leftKey) }
    var diffLines by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var diffSummary by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    RRBottomSheet("Side-by-Side Key Diff", "Left: DB$leftDb $leftKey", onDismiss = onDismiss) {
        Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.DANGER, horizontalPadding = 0.dp, onDismiss = { err = null })
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRTextInput(rightDbIn, { rightDbIn = it.filter { c -> c.isDigit() } }, "Right DB (0–31)", modifier = Modifier.weight(0.32f))
                RRTextInput(rightKeyIn, { rightKeyIn = it }, "Right Key", modifier = Modifier.weight(0.68f))
            }
            RRButtonPrimary("Compare Keys", icon = Icons.AutoMirrored.Outlined.CompareArrows, onClick = {
                val rdb = rightDbIn.toIntOrNull()?.coerceIn(0, 31) ?: leftDb
                val rk = rightKeyIn.trim()
                if (rk.isBlank()) return@RRButtonPrimary
                scope.launch {
                    runCatching {
                        if (useRemote && remoteNodeId != null) {
                            val res = app.hubApi.browserDiff(remoteNodeId, leftDb, rdb, leftKey, rk)
                            val d = res["diff"] as? Map<*, *>
                            @Suppress("UNCHECKED_CAST")
                            diffLines = (d?.get("diffLines") as? List<Map<*, *>>).orEmpty()
                            diffSummary = "Identical=${d?.get("identical")} • SameType=${d?.get("sameType")} • Changed=${d?.get("changedLines") ?: 0} • MemDelta=${d?.get("memDeltaBytes") ?: 0}B"
                        } else {
                            @Suppress("UNCHECKED_CAST")
                            val l = app.redisManager.handleAdminOp("key_get", mapOf("db" to leftDb, "key" to leftKey)) as Map<*, *>
                            @Suppress("UNCHECKED_CAST")
                            val r = app.redisManager.handleAdminOp("key_get", mapOf("db" to rdb, "key" to rk)) as Map<*, *>
                            val ls = prettyGson.toJson(l["value"]).lines()
                            val rs = prettyGson.toJson(r["value"]).lines()
                            val maxL = maxOf(ls.size, rs.size)
                            val list = (0 until maxL).map { i ->
                                val lv = ls.getOrElse(i) { "" }
                                val rv = rs.getOrElse(i) { "" }
                                mapOf("line" to (i + 1), "status" to if (lv == rv) "same" else "diff", "left" to lv, "right" to rv)
                            }
                            diffLines = list
                            val changed = list.count { it["status"] != "same" }
                            diffSummary = "Identical=${changed == 0} • ChangedLines=$changed"
                        }
                    }.onFailure { err = it.message }
                }
            }, modifier = Modifier.fillMaxWidth())

            if (diffSummary != null) {
                Text(diffSummary!!, style = MaterialTheme.typography.titleSmall, color = RrColors.Info)
            }
            if (diffLines.isNotEmpty()) {
                RRGroupedList(horizontalPadding = 0.dp) {
                    diffLines.take(120).forEachIndexed { idx, row ->
                        if (idx > 0) RRDivider()
                        val changed = row["status"]?.toString() != "same"
                        Column(modifier = Modifier.fillMaxWidth().padding(8.dp)) {
                            Text(
                                "L${row["line"]}: ${row["left"]}",
                                fontFamily = FontFamily.Monospace,
                                style = MaterialTheme.typography.labelSmall,
                                color = if (changed) RrColors.Warning else RrColors.TextSecondary
                            )
                            if (changed) {
                                Text(
                                    "R${row["line"]}: ${row["right"]}",
                                    fontFamily = FontFamily.Monospace,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = RrColors.Success
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * JSON Import Sheet (`POST /api/nodes/:nodeId/db-import` + Local `db_import`),
 * supporting file picker (.json) or pasted JSON `{"records":[...]}`.
 */
@Composable
fun DbImportSheet(
    app: RedRelayApp,
    useRemote: Boolean,
    remoteNodeId: String?,
    db: Int,
    onImported: (String) -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val gson = remember { Gson() }
    var jsonIn by remember { mutableStateOf("{\"records\":[{\"key\":\"demo:1\",\"type\":\"string\",\"ttl\":-1,\"value\":\"hello\"}]}") }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        scope.launch(Dispatchers.IO) {
            runCatching {
                context.contentResolver.openInputStream(uri)?.bufferedReader()?.use { it.readText() }.orEmpty()
            }.onSuccess { content ->
                withContext(Dispatchers.Main) { if (content.isNotBlank()) jsonIn = content }
            }.onFailure {
                withContext(Dispatchers.Main) { err = it.message }
            }
        }
    }

    RRBottomSheet("Import Keys into DB $db", "Supports RedRelay db_export JSON records", onDismiss = onDismiss) {
        Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.DANGER, horizontalPadding = 0.dp, onDismiss = { err = null })
            RRButtonSecondary("Pick .json File from Phone", onClick = { filePicker.launch("application/json") }, modifier = Modifier.fillMaxWidth())
            RRTextInput(jsonIn, { jsonIn = it }, "JSON ({ \"records\": [...] })", singleLine = false)
            RRButtonPrimary(if (busy) "Importing..." else "Import Into DB $db", enabled = !busy, onClick = {
                busy = true; err = null
                scope.launch {
                    runCatching {
                        val parsed = gson.fromJson(jsonIn, Map::class.java)
                        @Suppress("UNCHECKED_CAST")
                        val records = (parsed?.get("records") as? List<Map<String, Any?>>)
                            ?: error("JSON must contain a 'records' array")
                        if (useRemote && remoteNodeId != null) {
                            val r = app.hubApi.importDbRecords(remoteNodeId, db, records)
                            onImported("Imported ${r["imported"] ?: 0}/${records.size} keys into DB $db (failed=${r["failedCount"] ?: 0})")
                        } else {
                            @Suppress("UNCHECKED_CAST")
                            val r = app.redisManager.handleAdminOp("db_import", mapOf("db" to db, "records" to records)) as Map<*, *>
                            onImported("Imported ${r["imported"] ?: 0}/${records.size} keys into local DB $db")
                        }
                        onDismiss()
                    }.onFailure { err = it.message }
                    busy = false
                }
            }, modifier = Modifier.fillMaxWidth())
        }
    }
}

/**
 * 72-Command Catalog & Searchable Documentation Sheet (`GET /api/cli/catalog`).
 */
@Composable
fun CliCommandCatalogSheet(
    app: RedRelayApp,
    authenticated: Boolean,
    onPickCommand: (String) -> Unit,
    onDismiss: () -> Unit
) {
    var search by remember { mutableStateOf("") }
    var commands by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var blocked by remember { mutableStateOf<List<String>>(emptyList()) }
    var err by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(authenticated) {
        if (authenticated) {
            runCatching { app.hubApi.getCliCatalog() }.onSuccess { res ->
                @Suppress("UNCHECKED_CAST")
                commands = (res["commands"] as? List<Map<*, *>>).orEmpty()
                @Suppress("UNCHECKED_CAST")
                blocked = (res["blocked"] as? List<String>).orEmpty()
            }.onFailure { err = it.message }
        }
    }

    val filtered = remember(commands, search) {
        if (search.isBlank()) commands
        else commands.filter {
            val s = "${it["cmd"]} ${it["group"]} ${it["desc"]} ${it["syntax"]}"
            s.contains(search, ignoreCase = true)
        }
    }

    RRBottomSheet("Redis Command Catalog & Docs", "${commands.size} allowed • ${blocked.size} blocked", onDismiss = onDismiss) {
        Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.WARNING, horizontalPadding = 0.dp, onDismiss = { err = null })
            RRSearchField(search, { search = it }, "Filter commands (e.g. HSET, ZADD, SCAN)...")
            if (blocked.isNotEmpty()) {
                Text("Blocked Admin Commands: ${blocked.joinToString(", ")}", style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
            }
            if (filtered.isEmpty()) {
                Text(if (authenticated) "No matching commands." else "Sign in to load remote command catalog.", style = MaterialTheme.typography.bodySmall)
            } else {
                RRGroupedList(horizontalPadding = 0.dp) {
                    filtered.take(40).forEachIndexed { idx, c ->
                        if (idx > 0) RRDivider()
                        val cmdName = c["cmd"]?.toString().orEmpty()
                        val syntax = c["syntax"]?.toString() ?: cmdName
                        val risk = c["risk"]?.toString() ?: "safe"
                        Row(
                            modifier = Modifier.fillMaxWidth().clickable {
                                onPickCommand(syntax)
                                onDismiss()
                            }.padding(10.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(syntax, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
                                Text("${c["desc"] ?: ""} • ${c["group"] ?: ""}", style = MaterialTheme.typography.bodySmall)
                            }
                            StatusPill(risk.uppercase(), when (risk) { "safe" -> RrColors.Success; "write" -> RrColors.Warning; else -> RrColors.Danger })
                        }
                    }
                }
            }
        }
    }
}

/**
 * Live Pub/Sub Monitor & Publisher Panel:
 * - Local Engine mode: PUBLISH & PUBSUB CHANNELS / NUMSUB directly on EmbeddedRedisServer
 * - Remote Gateway mode: Mint /api/v1/ws-ticket + live OkHttp WebSocket SUBSCRIBE/PSUBSCRIBE stream + HTTP PUBLISH
 */
@Composable
fun LivePubSubPanel(
    app: RedRelayApp,
    useRemote: Boolean,
    remoteNodeId: String?,
    db: Int,
    onResultBanner: (String) -> Unit,
    onErrorBanner: (String) -> Unit
) {
    val scope = rememberCoroutineScope()
    val gson = remember { Gson() }
    var bearerToken by remember { mutableStateOf("") }
    var subChannel by remember { mutableStateOf("orders:*") }
    var usePattern by remember { mutableStateOf(true) }
    var pubChannel by remember { mutableStateOf("orders:new") }
    var pubPayload by remember { mutableStateOf("{\"id\":101,\"status\":\"live\"}") }
    var channelsList by remember { mutableStateOf<List<String>>(emptyList()) }
    var wsConnected by remember { mutableStateOf(false) }
    var wsRef by remember { mutableStateOf<WebSocket?>(null) }
    val events = remember { mutableStateListOf<String>() }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { wsRef?.close(1000, "Leaving Pub/Sub") }
            wsRef = null
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (useRemote && remoteNodeId != null) {
            RRFlatSection(
                title = "Remote Gateway Live Subscriber (WSS)",
                subtitle = "Streams /v1/$remoteNodeId/db/$db pubsub_message / pubsub_pmessage frames"
            ) {
                RRTextInput(bearerToken, { bearerToken = it }, "Scoped jrt_ Token (for Gateway Auth)", visualTransformation = PasswordVisualTransformation())
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRTextInput(subChannel, { subChannel = it }, if (usePattern) "Pattern (orders:*)" else "Channel", modifier = Modifier.weight(1f))
                    RRChip(if (usePattern) "PSUB" else "SUB", usePattern, { usePattern = !usePattern }, RrColors.Purple)
                }
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary(
                        text = if (wsConnected) "Subscribed (Disconnect)" else "Connect & Subscribe",
                        containerColor = if (wsConnected) RrColors.Danger else RrColors.Success,
                        onClick = {
                            if (wsConnected) {
                                runCatching { wsRef?.close(1000, "User stopped") }
                                wsRef = null; wsConnected = false
                                return@RRButtonPrimary
                            }
                            if (bearerToken.isBlank()) {
                                onErrorBanner("Paste a jrt_ API token for remote Gateway WebSocket subscription.")
                                return@RRButtonPrimary
                            }
                            scope.launch {
                                runCatching {
                                    val tok = bearerToken.trim()
                                    val ticketRes = app.hubApi.fetchWsTicket(tok, remoteNodeId)
                                    val ticket = ticketRes["ticket"]?.toString() ?: error("No WS ticket returned")
                                    val wsBase = app.hubApi.currentBaseUrl()
                                        .replace("https://", "wss://")
                                        .replace("http://", "ws://")
                                    val req = Request.Builder()
                                        .url("$wsBase/v1/$remoteNodeId/db/$db?ticket=$ticket")
                                        .build()
                                    wsRef = app.hubApi.openWebSocket(req, object : WebSocketListener() {
                                        override fun onOpen(webSocket: WebSocket, response: Response) {
                                            wsConnected = true
                                            val cmdName = if (usePattern) "PSUBSCRIBE" else "SUBSCRIBE"
                                            webSocket.send(gson.toJson(mapOf("id" to "sub_1", "cmd" to listOf(cmdName, subChannel.trim()))))
                                            scope.launch(Dispatchers.Main) {
                                                events.add(0, "[OPEN] $cmdName ${subChannel.trim()} on DB $db")
                                            }
                                        }
                                        override fun onMessage(webSocket: WebSocket, text: String) {
                                            scope.launch(Dispatchers.Main) {
                                                events.add(0, text)
                                                if (events.size > 60) events.removeAt(events.lastIndex)
                                            }
                                        }
                                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                                            scope.launch(Dispatchers.Main) {
                                                wsConnected = false
                                                events.add(0, "[WS ERR] ${t.message}")
                                            }
                                        }
                                        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                                            scope.launch(Dispatchers.Main) {
                                                wsConnected = false
                                                events.add(0, "[CLOSED] $code $reason")
                                            }
                                        }
                                    })
                                }.onFailure { onErrorBanner(it.message ?: "Pub/Sub connect failed") }
                            }
                        },
                        modifier = Modifier.weight(1f)
                    )
                    RRButtonSecondary("Clear", onClick = { events.clear() })
                }
            }
        }

        RRFlatSection(
            title = "Publish & Inspect Active Channels",
            subtitle = if (useRemote && remoteNodeId != null) "Executes on $remoteNodeId (DB $db)" else "Executes directly on local Edge Redis"
        ) {
            RRTextInput(pubChannel, { pubChannel = it }, "Channel Name (e.g. orders:new)")
            Spacer(Modifier.height(8.dp))
            RRTextInput(pubPayload, { pubPayload = it }, "Message Payload", singleLine = false)
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("PUBLISH", icon = Icons.Outlined.PlayArrow, onClick = {
                    val ch = pubChannel.trim()
                    if (ch.isEmpty()) return@RRButtonPrimary
                    scope.launch {
                        runCatching {
                            if (useRemote && remoteNodeId != null) {
                                if (bearerToken.isNotBlank()) {
                                    val r = app.hubApi.executeGatewayCommand(db, listOf("PUBLISH", ch, pubPayload), bearerToken.trim(), remoteNodeId)
                                    onResultBanner("Published to $ch (subscribers: ${r["result"] ?: 0})")
                                } else {
                                    val safeArg = "\"${pubPayload.replace("\"", "\\\"")}\""
                                    val r = app.hubApi.remoteCliExec(remoteNodeId, db, "PUBLISH $ch $safeArg", false)
                                    onResultBanner("Published via CLI -> delivered=${r["result"] ?: 0}")
                                }
                            } else {
                                if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                                val r = app.redisManager.execCommand(db, listOf("PUBLISH", ch, pubPayload), "admin", "android_pubsub", true)
                                onResultBanner("Local PUBLISH $ch -> delivered=${r["result"] ?: 0}")
                            }
                        }.onFailure { onErrorBanner(it.message ?: "Publish failed") }
                    }
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("List Channels", onClick = {
                    scope.launch {
                        runCatching {
                            val rawRes = if (useRemote && remoteNodeId != null) {
                                app.hubApi.remoteCliExec(remoteNodeId, db, "PUBSUB CHANNELS *", true)["result"]
                            } else {
                                if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                                app.redisManager.execCommand(db, listOf("PUBSUB", "CHANNELS", "*"), "admin", "android_pubsub", true)["result"]
                            }
                            channelsList = (rawRes as? List<*>)?.mapNotNull { it?.toString() }.orEmpty()
                            onResultBanner("Found ${channelsList.size} active channel(s)")
                        }.onFailure { onErrorBanner(it.message ?: "PUBSUB CHANNELS failed") }
                    }
                })
            }
            if (channelsList.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Text("Active Channels: ${channelsList.joinToString(", ")}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
            }
        }

        if (events.isNotEmpty()) {
            RRFlatSection(title = "Live Pub/Sub Feed (${events.size})") { Spacer(Modifier.height(0.dp)) }
            RRGroupedList {
                events.forEachIndexed { idx, ev ->
                    if (idx > 0) RRDivider()
                    Text(ev, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = RrColors.Success, modifier = Modifier.padding(10.dp))
                }
            }
        }
    }
}
