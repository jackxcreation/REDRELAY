package com.redrelay.android.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.MenuBook
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.BookmarkAdd
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.Upload
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.google.gson.GsonBuilder
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRCheckbox
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRDropdown
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRSearchField
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrPullToRefresh
import com.redrelay.android.ui.design.RrResultReveal
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.design.rrLiquidGlass
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import com.redrelay.android.ui.state.LiveUiCache
import com.redrelay.android.ui.state.RedRelayUiState
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class StudioSubTab(val label: String) {
    BROWSER("Browser"),
    CLI("CLI"),
    PIPELINE("Pipeline"),
    PUBSUB("Pub/Sub"),
    SNIPPETS("Macros"),
    INSIGHTS("Insights"),
    DB_SWITCH("DB Switch")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RedisStudioScreen(
    uiState: RedRelayUiState,
    onClearRequestedDb: () -> Unit = {},
    initialSubTab: String? = null,
    onConsumeInitialSubTab: () -> Unit = {}
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }

    val activeRemote = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()
    val canUseLocal = uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER
    var useRemote by remember(uiState.authenticated, activeRemote?.nodeId) {
        mutableStateOf(uiState.authenticated && activeRemote != null)
    }
    var studioTab by remember { mutableStateOf(StudioSubTab.BROWSER) }
    var selectedDb by remember { mutableIntStateOf(0) }

    LaunchedEffect(uiState.requestedRedisDb) {
        val reqDb = uiState.requestedRedisDb
        if (reqDb != null) {
            selectedDb = reqDb.coerceIn(0, 31)
            studioTab = StudioSubTab.BROWSER
            onClearRequestedDb()
        }
    }

    LaunchedEffect(initialSubTab) {
        if (initialSubTab == "db_switch") {
            studioTab = StudioSubTab.DB_SWITCH
            onConsumeInitialSubTab()
        }
    }

    var errMsg by remember { mutableStateOf<String?>(null) }
    var okMsg by remember { mutableStateOf<String?>(null) }

    // Browser state
    var scanPattern by remember { mutableStateOf("*") }
    var typeFilter by remember { mutableStateOf("all") }
    var ttlFilter by remember { mutableStateOf("all") } // all, expiring, permanent, soon
    var sortBy by remember { mutableStateOf("name") } // name, mem_desc, ttl_asc, type
    var delimiter by remember { mutableStateOf(":") }
    val redisCacheKey = "redis_${if (useRemote) activeRemote?.nodeId ?: "rem" else "loc"}_db$selectedDb"
    var folderPrefixes by remember(redisCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$redisCacheKey:folders") ?: emptyList()) }
    var bookmarks by remember(redisCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$redisCacheKey:pins") ?: emptyList()) }
    var dbSize by remember(redisCacheKey) { mutableLongStateOf(LiveUiCache.get<Long>("$redisCacheKey:size") ?: 0L) }
    var nextCursor by remember(redisCacheKey) { mutableStateOf("0") }
    var keysList by remember(redisCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$redisCacheKey:keys") ?: emptyList()) }
    var scanning by remember { mutableStateOf(false) }
    var scanActionState by remember { mutableStateOf(RrActionState.IDLE) }
    var cliActionState by remember { mutableStateOf(RrActionState.IDLE) }
    val selectedKeys = remember { mutableStateListOf<String>() }

    // Overlays
    var inspectedKey by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var diffTargetKey by remember { mutableStateOf<String?>(null) }
    var showAddDialog by remember { mutableStateOf(false) }
    var showImportSheet by remember { mutableStateOf(false) }
    var showCatalogSheet by remember { mutableStateOf(false) }
    var showBulkTtlSheet by remember { mutableStateOf(false) }
    var bulkTtlInput by remember { mutableStateOf("300") }
    var showBulkCopySheet by remember { mutableStateOf(false) }
    var bulkCopyDestDb by remember { mutableStateOf("1") }
    var bulkCopyPrefix by remember { mutableStateOf("") }
    var confirmFlush by remember { mutableStateOf(false) }

    // Multi-Tab CLI / Pipeline / Bench / Snippets
    var cliTabIdx by remember { mutableIntStateOf(0) }
    var cliTabCount by remember { mutableIntStateOf(2) }
    val tabInputs = remember { mutableStateMapOf(0 to "PING", 1 to "DBSIZE") }
    val tabOutputs = remember { mutableStateMapOf<Int, MutableList<String>>() }
    var cliInput by remember { mutableStateOf(tabInputs[0] ?: "PING") }
    var cliFormat by remember { mutableStateOf("pretty") } // pretty | table | raw
    var cliWatchSec by remember { mutableIntStateOf(0) }
    var cliReadOnlyGuard by remember { mutableStateOf(false) }
    var benchCmdIn by remember { mutableStateOf("PING") }
    var benchIterCount by remember { mutableIntStateOf(10) }
    var benchSummary by remember { mutableStateOf<String?>(null) }
    var pipeScript by remember { mutableStateOf("SET mobile:demo \"live\"\nINCR mobile:hits\nGET mobile:demo") }
    var atomicTx by remember { mutableStateOf(false) }
    val cliOutput = remember(cliTabIdx) { tabOutputs.getOrPut(cliTabIdx) { mutableStateListOf() } }
    val cliHistory = remember { mutableStateListOf<String>() }
    var remoteCliHistory by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var builtinMacros by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var savedMacros by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var newSnippetName by remember { mutableStateOf("") }
    var analyzeResult by remember { mutableStateOf<Map<*, *>?>(null) }

    val saveFileExport = rememberExportSaver(
        onSaved = { okMsg = it },
        onError = { errMsg = it }
    )

    suspend fun fetchKeyDetail(k: String): Map<String, Any?>? {
        return if (useRemote && activeRemote != null) {
            @Suppress("UNCHECKED_CAST")
            (app.hubApi.nodeAdminOp(activeRemote.nodeId, "key_get", mapOf("db" to selectedDb, "key" to k))["data"] as? Map<String, Any?>)
        } else {
            @Suppress("UNCHECKED_CAST")
            app.redisManager.handleAdminOp("key_get", mapOf("db" to selectedDb, "key" to k)) as? Map<String, Any?>
        }
    }

    suspend fun loadBookmarks() {
        if (useRemote && activeRemote != null) {
            runCatching { app.hubApi.getBrowserBookmarks(activeRemote.nodeId) }.onSuccess {
                @Suppress("UNCHECKED_CAST")
                bookmarks = (it["pins"] as? List<Map<*, *>>).orEmpty()
            }
        }
    }

    suspend fun runScan(appendCursor: String? = null, silent: Boolean = true) {
        if (silent && scanning) return
        if (!silent && keysList.isEmpty()) {
            scanning = true; errMsg = null
            scanActionState = RrActionState.LOADING
        }
        try {
            val cursorToUse = appendCursor ?: "0"
            val res: Map<*, *> = if (useRemote && activeRemote != null) {
                app.hubApi.browserScan(
                    nodeId = activeRemote.nodeId,
                    db = selectedDb,
                    pattern = scanPattern.ifBlank { "*" },
                    type = typeFilter,
                    cursor = cursorToUse,
                    count = 100,
                    delimiter = delimiter,
                    ttlFilter = ttlFilter,
                    sortBy = sortBy
                )
            } else {
                if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                @Suppress("UNCHECKED_CAST")
                app.redisManager.handleAdminOp(
                    "keys_scan",
                    mapOf("db" to selectedDb, "pattern" to scanPattern.ifBlank { "*" }, "type" to typeFilter, "cursor" to cursorToUse, "count" to 100)
                ) as Map<*, *>
            }
            dbSize = (res["dbsize"] as? Number)?.toLong() ?: 0L
            nextCursor = res["nextCursor"]?.toString() ?: "0"
            @Suppress("UNCHECKED_CAST")
            val rawFetched = (res["items"] as? List<Map<*, *>>).orEmpty()
            val tree = res["tree"] as? Map<*, *>
            @Suppress("UNCHECKED_CAST")
            folderPrefixes = (tree?.get("folders") as? List<Map<*, *>>).orEmpty()
            val filteredLocal = if (useRemote && activeRemote != null) rawFetched else rawFetched.filter {
                val ttl = (it["ttl"] as? Number)?.toLong() ?: -1L
                when (ttlFilter) {
                    "expiring" -> ttl > 0L
                    "permanent" -> ttl < 0L
                    "soon" -> ttl in 1L..300L
                    else -> true
                }
            }.let { list ->
                when (sortBy) {
                    "mem_desc" -> list.sortedByDescending { (it["memBytes"] as? Number)?.toLong() ?: 0L }
                    "ttl_asc" -> list.sortedBy { val t = (it["ttl"] as? Number)?.toLong() ?: -1L; if (t < 0) Long.MAX_VALUE else t }
                    "type" -> list.sortedBy { it["type"]?.toString().orEmpty() }
                    else -> list.sortedBy { it["key"]?.toString().orEmpty() }
                }
            }
            val nextKeys = if (appendCursor != null) (keysList + filteredLocal).distinctBy { it["key"]?.toString() } else filteredLocal
            keysList = nextKeys
            LiveUiCache.put("$redisCacheKey:keys", nextKeys)
            LiveUiCache.put("$redisCacheKey:size", dbSize)
            LiveUiCache.put("$redisCacheKey:folders", folderPrefixes)
            if (appendCursor == null && !silent) selectedKeys.clear()
            if (!silent) scanActionState = RrActionState.SUCCESS
        } catch (e: Exception) {
            if (!silent) {
                errMsg = e.message ?: "Scan failed"
                scanActionState = RrActionState.FAILURE
            }
        } finally {
            scanning = false
            if (!silent) {
                scope.launch {
                    delay(1500)
                    if (scanActionState != RrActionState.LOADING) scanActionState = RrActionState.IDLE
                }
            }
        }
    }

    suspend fun loadSnippetsAndHistory() {
        if (uiState.authenticated) {
            coroutineScope {
                launch {
                    runCatching { app.hubApi.getCliSnippets() }.onSuccess { sn ->
                        @Suppress("UNCHECKED_CAST")
                        builtinMacros = (sn["builtins"] as? List<Map<*, *>>).orEmpty()
                        @Suppress("UNCHECKED_CAST")
                        savedMacros = (sn["saved"] as? List<Map<*, *>>)
                            ?: (sn["snippets"] as? List<Map<*, *>>).orEmpty()
                    }
                }
                if (activeRemote != null) {
                    launch {
                        runCatching { app.hubApi.getCliHistory(activeRemote.nodeId) }.onSuccess { h ->
                            @Suppress("UNCHECKED_CAST")
                            remoteCliHistory = (h["history"] as? List<Map<*, *>>).orEmpty()
                        }
                    }
                }
            }
        }
    }

    LaunchedEffect(useRemote, activeRemote?.nodeId, selectedDb, sortBy, ttlFilter) {
        coroutineScope {
            if ((useRemote && activeRemote != null) || (!useRemote && canUseLocal)) {
                launch { runScan(silent = keysList.isNotEmpty()) }
                launch { loadBookmarks() }
            }
            launch { loadSnippetsAndHistory() }
        }
    }

    LaunchedEffect(studioTab, useRemote, activeRemote?.nodeId, selectedDb, scanPattern, typeFilter, ttlFilter, sortBy) {
        if (studioTab != StudioSubTab.BROWSER) return@LaunchedEffect
        if (!((useRemote && activeRemote != null) || (!useRemote && canUseLocal))) return@LaunchedEffect
        while (true) {
            delay(5000L)
            if (selectedKeys.isEmpty() && inspectedKey == null && !showAddDialog && !showImportSheet && nextCursor == "0") {
                runScan(silent = true)
            }
        }
    }

    LaunchedEffect(cliWatchSec, studioTab, cliTabIdx) {
        if (cliWatchSec <= 0 || studioTab != StudioSubTab.CLI) return@LaunchedEffect
        while (true) {
            delay(cliWatchSec * 1000L)
            val cmdStr = cliInput.trim()
            if (cmdStr.isNotEmpty()) {
                runCatching {
                    if (useRemote && activeRemote != null) app.hubApi.remoteCliExec(activeRemote.nodeId, selectedDb, cmdStr, cliReadOnlyGuard)
                    else app.redisManager.execCommand(selectedDb, tokenizeCliInput(cmdStr), "admin", "android_cli_watch", true)
                }.onSuccess { res ->
                    cliOutput.add(0, "[WATCH ${cliWatchSec}s] DB$selectedDb> $cmdStr (${res["ms"] ?: "--"}ms)\n=> ${res["result"]}")
                }
            }
        }
    }

    if (confirmFlush) {
        RRConfirmationDialog(
            title = "Flush DB $selectedDb?",
            message = "Deletes every key inside DB $selectedDb permanently.",
            confirmLabel = "FLUSHDB",
            destructive = true,
            onDismiss = { confirmFlush = false },
            onConfirm = {
                confirmFlush = false
                scope.launch {
                    runCatching {
                        if (useRemote && activeRemote != null) {
                            app.hubApi.nodeAdminOp(activeRemote.nodeId, "db_flush", mapOf("db" to selectedDb, "confirm" to "FLUSH"))
                        } else {
                            app.redisManager.handleAdminOp("db_flush", mapOf("db" to selectedDb, "confirm" to "FLUSH"))
                        }
                    }.onSuccess { okMsg = "Flushed DB $selectedDb"; runScan() }
                        .onFailure { errMsg = it.message }
                }
            }
        )
    }

    if (showBulkTtlSheet && selectedKeys.isNotEmpty()) {
        RRBottomSheet("Bulk Apply TTL (${selectedKeys.size} keys)", "Set -1 to persist", onDismiss = { showBulkTtlSheet = false }) {
            RRTextInput(bulkTtlInput, { bulkTtlInput = it }, "TTL Seconds")
            RRButtonPrimary("Apply TTL", onClick = {
                val ttl = bulkTtlInput.toLongOrNull() ?: -1L
                showBulkTtlSheet = false
                scope.launch {
                    runCatching {
                        if (useRemote && activeRemote != null) {
                            app.hubApi.browserBulkTtl(activeRemote.nodeId, selectedDb, selectedKeys.toList(), ttl)
                        } else {
                            selectedKeys.forEach { k ->
                                if (ttl < 0) app.redisManager.execCommand(selectedDb, listOf("PERSIST", k), "admin", "android_browser", true)
                                else app.redisManager.execCommand(selectedDb, listOf("EXPIRE", k, ttl.toString()), "admin", "android_browser", true)
                            }
                        }
                    }.onSuccess { okMsg = "Updated TTL for ${selectedKeys.size} keys"; runScan() }
                        .onFailure { errMsg = it.message }
                }
            }, modifier = Modifier.fillMaxWidth())
        }
    }

    if (showBulkCopySheet && selectedKeys.isNotEmpty()) {
        RRBottomSheet("Copy Keys to Another DB", "${selectedKeys.size} key(s) from DB $selectedDb", onDismiss = { showBulkCopySheet = false }) {
            RRTextInput(bulkCopyDestDb, { bulkCopyDestDb = it.filter { c -> c.isDigit() } }, "Destination DB (0–31)")
            Spacer(Modifier.height(8.dp))
            RRTextInput(bulkCopyPrefix, { bulkCopyPrefix = it }, "Optional Prefix Add (e.g. stage:)")
            Spacer(Modifier.height(8.dp))
            RRButtonPrimary("Copy Keys", onClick = {
                val dest = bulkCopyDestDb.toIntOrNull()?.coerceIn(0, 31) ?: 1
                showBulkCopySheet = false
                scope.launch {
                    runCatching {
                        if (useRemote && activeRemote != null) {
                            app.hubApi.browserBulkCopy(activeRemote.nodeId, selectedDb, dest, selectedKeys.toList(), bulkCopyPrefix.trim())
                        } else {
                            selectedKeys.forEach { k ->
                                val dk = if (bulkCopyPrefix.isNotBlank()) "${bulkCopyPrefix.trim()}$k" else k
                                app.redisManager.execCommand(selectedDb, listOf("COPY", k, dk, "DB", dest.toString()), "admin", "android_browser", true)
                            }
                        }
                    }.onSuccess { okMsg = "Copied ${selectedKeys.size} keys to DB $dest" }
                        .onFailure { errMsg = it.message }
                }
            }, modifier = Modifier.fillMaxWidth())
        }
    }

    if (showImportSheet) {
        DbImportSheet(
            app = app,
            useRemote = useRemote,
            remoteNodeId = activeRemote?.nodeId,
            db = selectedDb,
            onImported = { msg -> okMsg = msg; scope.launch { runScan() } },
            onDismiss = { showImportSheet = false }
        )
    }

    if (showCatalogSheet) {
        CliCommandCatalogSheet(
            app = app,
            authenticated = uiState.authenticated,
            onPickCommand = { cmdText -> cliInput = cmdText; studioTab = StudioSubTab.CLI },
            onDismiss = { showCatalogSheet = false }
        )
    }

    if (diffTargetKey != null) {
        KeyDiffSheet(
            app = app,
            useRemote = useRemote,
            remoteNodeId = activeRemote?.nodeId,
            leftDb = selectedDb,
            leftKey = diffTargetKey!!,
            onDismiss = { diffTargetKey = null }
        )
    }

    if (showAddDialog) {
        AddKeyDialog(
            onDismiss = { showAddDialog = false },
            onSave = { k, t, ttl, v ->
                showAddDialog = false
                scope.launch {
                    runCatching {
                        val payload = mapOf("db" to selectedDb, "key" to k, "type" to t, "ttl" to ttl, "value" to v)
                        if (useRemote && activeRemote != null) app.hubApi.nodeAdminOp(activeRemote.nodeId, "key_set", payload)
                        else app.redisManager.handleAdminOp("key_set", payload)
                    }.onSuccess { okMsg = "Saved key $k"; runScan() }
                        .onFailure { errMsg = it.message }
                }
            }
        )
    }

    if (inspectedKey != null) {
        val kName = inspectedKey!!["key"]?.toString().orEmpty()
        val kType = inspectedKey!!["type"]?.toString() ?: "string"
        val isPinned = bookmarks.any { it["key"]?.toString() == kName && ((it["db"] as? Number)?.toInt() ?: 0) == selectedDb }

        StructuredKeyEditorSheet(
            app = app,
            useRemote = useRemote,
            remoteNodeId = activeRemote?.nodeId,
            db = selectedDb,
            keyData = inspectedKey!!,
            isPinned = isPinned,
            onRefreshKey = { fetchKeyDetail(it) },
            onKeySaved = { msg -> okMsg = msg; scope.launch { runScan() } },
            onDeleted = { inspectedKey = null; okMsg = "Deleted $kName"; scope.launch { runScan() } },
            onTogglePin = {
                if (useRemote && activeRemote != null) {
                    scope.launch {
                        runCatching { app.hubApi.toggleBrowserBookmark(activeRemote.nodeId, selectedDb, kName, kType) }
                            .onSuccess { loadBookmarks(); okMsg = if (it["pinned"] == true) "Pinned $kName" else "Unpinned $kName" }
                            .onFailure { errMsg = it.message }
                    }
                }
            },
            onOpenDiff = { key -> inspectedKey = null; diffTargetKey = key },
            onExportSingle = { fname, content -> saveFileExport(fname, content) },
            onDismiss = { inspectedKey = null }
        )
    }

    var showDbPickerSheet by remember { mutableStateOf(false) }
    var showFiltersAndToolsSheet by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val isScrolled by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8 } }
    val hasActiveFilter = typeFilter != "all" || sortBy != "name" || ttlFilter != "all"
    val reducedMotion = rememberReducedMotion()

    if (showDbPickerSheet) {
        RRBottomSheet(
            title = "Select Logical Database",
            subtitle = "Choose Redis DB 0–31",
            onDismiss = { showDbPickerSheet = false }
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                (0..31).chunked(4).forEach { rowDbs ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        rowDbs.forEach { db ->
                            val isSel = db == selectedDb
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 44.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(if (isSel) RrColors.CrimsonDim else RrColors.SurfaceInset)
                                    .border(
                                        1.dp,
                                        if (isSel) RrColors.Crimson else RrColors.GlassBorder,
                                        RoundedCornerShape(12.dp)
                                    )
                                    .clickable {
                                        selectedDb = db
                                        showDbPickerSheet = false
                                    },
                                contentAlignment = Alignment.Center
                            ) {
                                Text(
                                    text = "DB $db",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = if (isSel) RrColors.CrimsonBright else RrColors.TextPrimary,
                                    fontWeight = if (isSel) FontWeight.Bold else FontWeight.Medium
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (showFiltersAndToolsSheet) {
        RRBottomSheet(
            title = "Filters & DB Tools",
            subtitle = "DB $selectedDb • $dbSize keys",
            onDismiss = { showFiltersAndToolsSheet = false }
        ) {
            Text("Data Type", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            RRFilterBar(
                options = listOf("all", "string", "hash", "list", "set", "zset").map { t ->
                    FilterChipOption(t, t.uppercase(), RrColors.Info)
                },
                selected = typeFilter,
                onSelect = { typeFilter = it }
            )
            Text("Sort Order", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            RRFilterBar(
                options = listOf(
                    FilterChipOption("name", "Name"),
                    FilterChipOption("mem_desc", "Largest RAM", RrColors.Warning),
                    FilterChipOption("ttl_asc", "Shortest TTL", RrColors.Purple),
                    FilterChipOption("type", "By Type")
                ),
                selected = sortBy,
                onSelect = { sortBy = it }
            )
            Text("Expiration (TTL)", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            RRFilterBar(
                options = listOf(
                    FilterChipOption("all", "All"),
                    FilterChipOption("expiring", "Expiring", RrColors.Info),
                    FilterChipOption("soon", "<5m Soon", RrColors.Warning),
                    FilterChipOption("permanent", "Permanent", RrColors.Success)
                ),
                selected = ttlFilter,
                onSelect = { ttlFilter = it }
            )
            RRDivider()
            Text("Database Tools", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary(
                    text = "Scan DB",
                    actionState = scanActionState,
                    containerColor = RrColors.Info,
                    onClick = { showFiltersAndToolsSheet = false; scope.launch { runScan() } },
                    modifier = Modifier.weight(1f)
                )
                RRButtonSecondary(
                    text = "Export DB",
                    icon = Icons.Outlined.Download,
                    onClick = {
                        showFiltersAndToolsSheet = false
                        scope.launch {
                            runCatching {
                                val exp = if (useRemote && activeRemote != null) {
                                    @Suppress("UNCHECKED_CAST")
                                    (app.hubApi.nodeAdminOp(activeRemote.nodeId, "db_export", mapOf("db" to selectedDb))["data"] as? Map<*, *>) ?: emptyMap<String, Any>()
                                } else {
                                    @Suppress("UNCHECKED_CAST")
                                    app.redisManager.handleAdminOp("db_export", mapOf("db" to selectedDb)) as Map<*, *>
                                }
                                saveFileExport("redrelay-db$selectedDb.json", prettyGson.toJson(exp))
                            }.onFailure { errMsg = it.message }
                        }
                    },
                    modifier = Modifier.weight(1f)
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonSecondary("Import JSON", icon = Icons.Outlined.Upload, onClick = { showFiltersAndToolsSheet = false; showImportSheet = true }, modifier = Modifier.weight(1f))
                if (useRemote && activeRemote != null) {
                    RRButtonSecondary("Seed Sample", onClick = {
                        showFiltersAndToolsSheet = false
                        scope.launch {
                            runCatching { app.hubApi.seedBrowserDemo(activeRemote.nodeId, selectedDb) }
                                .onSuccess { okMsg = "Seeded ${it["created"] ?: 0} demo keys"; runScan() }
                                .onFailure { errMsg = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                } else {
                    RRButtonSecondary("Flush DB", contentColor = RrColors.Danger, onClick = { showFiltersAndToolsSheet = false; confirmFlush = true }, modifier = Modifier.weight(1f))
                }
            }
            if (useRemote && activeRemote != null) {
                RRButtonSecondary("Flush DB $selectedDb", contentColor = RrColors.Danger, onClick = { showFiltersAndToolsSheet = false; confirmFlush = true }, modifier = Modifier.fillMaxWidth())
            }
        }
    }

    BackHandler(enabled = studioTab == StudioSubTab.DB_SWITCH) {
        studioTab = StudioSubTab.BROWSER
    }

    AnimatedContent(
        targetState = studioTab == StudioSubTab.DB_SWITCH,
        transitionSpec = {
            if (reducedMotion) {
                fadeIn(snap()) togetherWith fadeOut(snap())
            } else if (targetState) {
                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 4 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 6 } + fadeOut(RrMotionTokens.snappySpring()))
            } else {
                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 6 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 4 } + fadeOut(RrMotionTokens.snappySpring()))
            }
        },
        label = "redisDbSwitchTransition"
    ) { inDbSwitch ->
    if (inDbSwitch) {
        DbRegistryScreen(
            uiState = uiState,
            onBack = { studioTab = StudioSubTab.BROWSER }
        )
    } else {
    Box(modifier = Modifier.fillMaxSize().imePadding()) {
    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "DB $selectedDb • $dbSize keys",
            subtitle = if (useRemote && activeRemote != null) "Remote: ${activeRemote.nodeName}" else "Local Phone (:6379)",
            onTitleClick = { showDbPickerSheet = true },
            showTitleDropdown = true,
            elevatedOnScroll = isScrolled
        )

        RrPullToRefresh(
            isRefreshing = scanning,
            onRefresh = { scope.launch { runScan() } },
            enabled = studioTab == StudioSubTab.BROWSER && (useRemote || canUseLocal),
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(top = 14.dp, bottom = 92.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            if (errMsg != null) item { RRAlertBanner(errMsg!!, AlertBannerSeverity.DANGER, onDismiss = { errMsg = null }) }
            if (okMsg != null) item { RRAlertBanner(okMsg!!, AlertBannerSeverity.SUCCESS, onDismiss = { okMsg = null }) }

            if (uiState.authenticated && activeRemote != null && canUseLocal) {
                item {
                    StaggeredEntrance(index = 0) {
                        Box(modifier = Modifier.padding(horizontal = 16.dp)) {
                            RRSegmentedControl(
                                options = listOf(true to "Remote: ${activeRemote.nodeName}", false to "Local Phone"),
                                selected = useRemote,
                                onSelect = { useRemote = it }
                            )
                        }
                    }
                }
            }

            item {
                StaggeredEntrance(index = 1) {
                    RRSubNavigation(
                        tabs = StudioSubTab.entries.map { it to it.label },
                        selected = studioTab,
                        onSelect = { studioTab = it }
                    )
                }
            }

            if (!useRemote && !canUseLocal) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.Storage,
                        title = "No Redis Target Available",
                        message = "Sign in and select an online fleet node, or enable Edge Node + Controller mode."
                    )
                }
                return@LazyColumn
            }

            when (studioTab) {
                StudioSubTab.BROWSER -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                RRSearchField(
                                    query = scanPattern,
                                    onQueryChange = { scanPattern = it },
                                    placeholder = "Search keys (e.g. user:* or *)",
                                    modifier = Modifier.weight(1f)
                                )
                                Box(
                                    modifier = Modifier
                                        .size(48.dp)
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(if (hasActiveFilter) RrColors.CrimsonDim else RrColors.GlassBg)
                                        .border(1.dp, if (hasActiveFilter) RrColors.Crimson else RrColors.GlassBorder, RoundedCornerShape(14.dp))
                                        .clickable { showFiltersAndToolsSheet = true },
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.Tune,
                                        contentDescription = "Filters & DB Tools",
                                        tint = if (hasActiveFilter) RrColors.CrimsonBright else RrColors.TextPrimary,
                                        modifier = Modifier.size(20.dp)
                                    )
                                    if (hasActiveFilter) {
                                        Box(
                                            modifier = Modifier
                                                .align(Alignment.TopEnd)
                                                .padding(8.dp)
                                                .size(7.dp)
                                                .clip(CircleShape)
                                                .background(RrColors.Crimson)
                                        )
                                    }
                                }
                                Box(
                                    modifier = Modifier
                                        .size(48.dp)
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(RrColors.Info.copy(alpha = 0.16f))
                                        .border(1.dp, RrColors.Info.copy(alpha = 0.45f), RoundedCornerShape(14.dp))
                                        .clickable { scope.launch { runScan() } },
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.PlayArrow,
                                        contentDescription = "Scan DB",
                                        tint = RrColors.Info,
                                        modifier = Modifier.size(21.dp)
                                    )
                                }
                            }
                            if (bookmarks.isNotEmpty()) {
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    items(bookmarks, key = { "${it["db"]}:${it["key"]}" }) { pin ->
                                        val pKey = pin["key"]?.toString().orEmpty()
                                        val pDb = (pin["db"] as? Number)?.toInt() ?: 0
                                        RRChip("★ DB$pDb:$pKey", false, {
                                            selectedDb = pDb
                                            scope.launch { runCatching { fetchKeyDetail(pKey)?.let { inspectedKey = it } } }
                                        }, RrColors.Warning)
                                    }
                                }
                            }
                            if (folderPrefixes.isNotEmpty()) {
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    item {
                                        RRChip("All (*)", scanPattern == "*", { scanPattern = "*"; scope.launch { runScan() } }, RrColors.Info)
                                    }
                                    items(folderPrefixes.take(12), key = { it["pattern"]?.toString() ?: it["prefix"]?.toString().orEmpty() }) { fp ->
                                        val pat = fp["pattern"]?.toString() ?: "*"
                                        val pfx = fp["prefix"]?.toString() ?: pat
                                        val cnt = fp["count"] ?: 0
                                        RRChip("$pfx ($cnt)", scanPattern == pat, { scanPattern = pat; scope.launch { runScan() } }, RrColors.Purple)
                                    }
                                }
                            }
                        }
                    }

                    if (scanning && keysList.isEmpty()) {
                        item { RRLoadingSkeleton(lines = 4) }
                    } else if (keysList.isEmpty()) {
                        item {
                            RREmptyState(
                                icon = Icons.Outlined.Storage,
                                title = "DB $selectedDb Is Empty",
                                message = "No keys matched pattern '$scanPattern'. Add a key or switch DB index.",
                                actionLabel = "+ Add Key",
                                onAction = { showAddDialog = true }
                            )
                        }
                    } else {
                        items(keysList, key = { it["key"]?.toString() ?: it.hashCode().toString() }) { itemMap ->
                            val k = itemMap["key"]?.toString().orEmpty()
                            val t = itemMap["type"]?.toString() ?: "string"
                            val ttl = (itemMap["ttl"] as? Number)?.toLong() ?: -1L
                            val mem = (itemMap["memBytes"] as? Number)?.toLong() ?: 0L
                            val checked = k in selectedKeys
                            val typeAccent = when (t.lowercase()) {
                                "string" -> RrColors.Info
                                "hash" -> RrColors.Purple
                                "list" -> RrColors.Success
                                "set" -> RrColors.Warning
                                "zset" -> RrColors.Crimson
                                else -> RrColors.TextSecondary
                            }
                            val typeShort = when (t.lowercase()) {
                                "string" -> "STR"
                                "hash" -> "HASH"
                                "list" -> "LIST"
                                "set" -> "SET"
                                "zset" -> "ZSET"
                                else -> t.uppercase()
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .rrLiquidGlass(shape = RrShapes.small, elevated = false)
                                    .clickable {
                                        scope.launch {
                                            runCatching {
                                                val res = if (useRemote && activeRemote != null) {
                                                    @Suppress("UNCHECKED_CAST")
                                                    (app.hubApi.nodeAdminOp(activeRemote.nodeId, "key_get", mapOf("db" to selectedDb, "key" to k))["data"] as? Map<String, Any?>)
                                                        ?: emptyMap()
                                                } else {
                                                    @Suppress("UNCHECKED_CAST")
                                                    app.redisManager.handleAdminOp("key_get", mapOf("db" to selectedDb, "key" to k)) as Map<String, Any?>
                                                }
                                                inspectedKey = res
                                            }.onFailure { errMsg = it.message }
                                        }
                                    }
                                    .padding(horizontal = 10.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                RRCheckbox(
                                    checked = checked,
                                    onCheckedChange = { isChk -> if (isChk) selectedKeys.add(k) else selectedKeys.remove(k) }
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(k, style = MaterialTheme.typography.titleSmall, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text("TTL ${if (ttl < 0) "∞" else "${ttl}s"} · ${mem}B", style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary)
                                }
                                StatusPill(typeShort, typeAccent)
                            }
                        }
                        if (nextCursor != "0" && nextCursor.isNotBlank()) {
                            item {
                                RRButtonSecondary(
                                    text = "Scan More (Cursor $nextCursor)",
                                    onClick = { scope.launch { runScan(appendCursor = nextCursor, silent = false) } },
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
                                )
                            }
                        }
                    }
                }

                StudioSubTab.CLI -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            // Multi-tab session switcher + Command Catalog
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.weight(1f)) {
                                    items((0 until cliTabCount).toList(), key = { it }) { idx ->
                                        RRChip("Tab ${idx + 1}", cliTabIdx == idx, {
                                            tabInputs[cliTabIdx] = cliInput
                                            cliTabIdx = idx
                                            cliInput = tabInputs[idx] ?: "PING"
                                        }, RrColors.Crimson)
                                    }
                                    if (cliTabCount < 4) {
                                        item { RRChip("+ Tab", false, { cliTabIdx = cliTabCount; cliTabCount++; cliInput = "PING" }, RrColors.Info) }
                                    }
                                }
                                RRButtonSecondary("Catalog", icon = Icons.AutoMirrored.Outlined.MenuBook, onClick = { showCatalogSheet = true })
                            }
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow(
                                    title = "Read-Only Safe Guard",
                                    subtitle = "Blocks write/delete CLI commands when enabled",
                                    checked = cliReadOnlyGuard,
                                    onCheckedChange = { cliReadOnlyGuard = it }
                                )
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                listOf("pretty" to "Pretty", "table" to "Table", "raw" to "Raw").forEach { (fmt, lbl) ->
                                    RRChip(lbl, cliFormat == fmt, { cliFormat = fmt }, RrColors.Info)
                                }
                                listOf(0 to "Watch Off", 2 to "2s", 5 to "5s", 10 to "10s").forEach { (sec, lbl) ->
                                    RRChip(lbl, cliWatchSec == sec, { cliWatchSec = sec }, RrColors.Warning)
                                }
                            }
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                items(listOf("PING", "DBSIZE", "INFO memory", "SCAN 0 COUNT 20", "SLOWLOG GET 10", "TIME"), key = { it }) { preset ->
                                    RRChip(preset, false, { cliInput = preset })
                                }
                            }
                            RRTextInput(cliInput, { cliInput = it; tabInputs[cliTabIdx] = it }, "Redis Command (DB $selectedDb)")
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Execute", icon = Icons.Outlined.PlayArrow, actionState = cliActionState, onClick = {
                                    val cmdStr = cliInput.trim()
                                    if (cmdStr.isEmpty()) return@RRButtonPrimary
                                    cliHistory.remove(cmdStr)
                                    cliHistory.add(0, cmdStr)
                                    cliActionState = RrActionState.LOADING
                                    scope.launch {
                                        runCatching {
                                            if (useRemote && activeRemote != null) app.hubApi.remoteCliExec(activeRemote.nodeId, selectedDb, cmdStr, cliReadOnlyGuard)
                                            else {
                                                if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                                                app.redisManager.execCommand(selectedDb, tokenizeCliInput(cmdStr), if (cliReadOnlyGuard) "readonly" else "admin", "android_cli", true)
                                            }
                                        }.onSuccess { res ->
                                            val rawOut = res["result"]
                                            val bodyTxt = when (cliFormat) {
                                                "raw" -> rawOut?.toString().orEmpty()
                                                "table" -> if (rawOut is List<*>) rawOut.mapIndexed { i, v -> "$i | $v" }.joinToString("\n") else prettyGson.toJson(rawOut)
                                                else -> if (rawOut is String) rawOut else prettyGson.toJson(rawOut)
                                            }
                                            val wf = res["timings"] as? Map<*, *>
                                            val wfTxt = if (wf != null) " [Hub:${wf["hub_processing_ms"] ?: "--"}ms Redis:${wf["redis_ms"] ?: "--"}ms]" else ""
                                            cliOutput.add(0, "DB$selectedDb> $cmdStr (${res["ms"] ?: "--"}ms)$wfTxt\n=> $bodyTxt")
                                            cliActionState = RrActionState.SUCCESS
                                        }.onFailure {
                                            cliOutput.add(0, "DB$selectedDb> $cmdStr\nERR: ${it.message}")
                                            cliActionState = RrActionState.FAILURE
                                        }
                                        delay(1500)
                                        if (cliActionState != RrActionState.LOADING) cliActionState = RrActionState.IDLE
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Export", icon = Icons.Outlined.Download, onClick = {
                                    saveFileExport("redrelay-cli-tab${cliTabIdx + 1}.json", prettyGson.toJson(mapOf("db" to selectedDb, "entries" to cliOutput.toList())))
                                })
                                RRButtonSecondary("Clear", onClick = { cliOutput.clear() })
                            }
                            // CLI Query Bench bar
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(benchCmdIn, { benchCmdIn = it }, "Bench Cmd", modifier = Modifier.weight(1f))
                                RRButtonSecondary("Bench ${benchIterCount}x", onClick = {
                                    if (!useRemote || activeRemote == null) {
                                        errMsg = "Query Bench requires an active remote node."
                                        return@RRButtonSecondary
                                    }
                                    scope.launch {
                                        runCatching { app.hubApi.runCliBench(activeRemote.nodeId, selectedDb, benchCmdIn.trim().ifBlank { "PING" }, benchIterCount, cliReadOnlyGuard) }
                                            .onSuccess { res ->
                                                val rtt = res["rtt"] as? Map<*, *>
                                                benchSummary = "Bench ${res["succeeded"]}/${res["iterations"]}: P50=${rtt?.get("p50")}ms • P95=${rtt?.get("p95")}ms • Max=${rtt?.get("max")}ms"
                                                okMsg = benchSummary
                                            }.onFailure { errMsg = it.message }
                                    }
                                })
                            }
                            if (benchSummary != null) {
                                Text(benchSummary!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                            }
                            if (cliHistory.isNotEmpty() || remoteCliHistory.isNotEmpty()) {
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    items(cliHistory.distinct().take(6), key = { "loc_$it" }) { h -> RRChip(h, false, { cliInput = h }, RrColors.Purple) }
                                    items(remoteCliHistory.take(5), key = { "hub_${it["id"]}" }) { row ->
                                        val msgLine = row["message"]?.toString().orEmpty()
                                        RRChip(msgLine.take(26), false, {
                                            val extracted = msgLine.substringAfter("> ", "").substringBeforeLast(" (").trim()
                                            if (extracted.isNotBlank()) cliInput = extracted
                                        }, RrColors.Info)
                                    }
                                }
                            }
                            RRAlertBanner(
                                message = "Security guard active: destructive admin commands (FLUSHALL, EVAL, CONFIG, SCRIPT) are disabled from CLI.",
                                severity = AlertBannerSeverity.INFO,
                                horizontalPadding = 0.dp
                            )
                        }
                    }
                    if (cliOutput.isNotEmpty()) {
                        item {
                            RrResultReveal(resultKey = cliOutput.size to cliOutput.firstOrNull()) {
                                RRGroupedList {
                                    cliOutput.take(25).forEachIndexed { idx, line ->
                                        if (idx > 0) RRDivider()
                                        Text(line, style = MaterialTheme.typography.labelMedium, color = RrColors.Info, modifier = Modifier.padding(12.dp))
                                    }
                                }
                            }
                        }
                    }
                }

                StudioSubTab.PIPELINE -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow(
                                    title = "Atomic Transaction (MULTI / EXEC)",
                                    subtitle = "Executes commands sequentially in one batch",
                                    checked = atomicTx,
                                    onCheckedChange = { atomicTx = it }
                                )
                            }
                            RRTextInput(pipeScript, { pipeScript = it }, "Pipeline Commands (one per line)", singleLine = false)
                            RRButtonPrimary(
                                text = "Run Batch Pipeline",
                                icon = Icons.Outlined.PlayArrow,
                                onClick = {
                                    scope.launch {
                                        runCatching {
                                            if (useRemote && activeRemote != null) app.hubApi.remoteCliPipeline(activeRemote.nodeId, selectedDb, pipeScript, atomicTx)
                                            else {
                                                if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                                                val cmds = pipeScript.lines().map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("#") }.map(::tokenizeCliInput)
                                                app.redisManager.execPipeline(selectedDb, cmds, "admin", "android_cli", true, atomicTx)
                                            }
                                        }.onSuccess { res ->
                                            cliOutput.add(0, "PIPELINE DB$selectedDb (${res["ms"] ?: "--"}ms):\n${prettyGson.toJson(res["results"])}")
                                            okMsg = "Batch completed in ${res["ms"] ?: "--"} ms"
                                        }.onFailure { errMsg = it.message }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    if (cliOutput.isNotEmpty()) {
                        item {
                            RRGroupedList {
                                cliOutput.take(15).forEachIndexed { idx, line ->
                                    if (idx > 0) RRDivider()
                                    Text(line, style = MaterialTheme.typography.labelMedium, color = RrColors.Info, modifier = Modifier.padding(12.dp))
                                }
                            }
                        }
                    }
                }

                StudioSubTab.PUBSUB -> {
                    item {
                        LivePubSubPanel(
                            app = app,
                            useRemote = useRemote,
                            remoteNodeId = activeRemote?.nodeId,
                            db = selectedDb,
                            onResultBanner = { okMsg = it },
                            onErrorBanner = { errMsg = it }
                        )
                    }
                }

                StudioSubTab.SNIPPETS -> {
                    item {
                        RRFlatSection(title = "Save Cloud CLI / Pipeline Macro") {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(newSnippetName, { newSnippetName = it }, "Macro Name", modifier = Modifier.weight(1f))
                                RRButtonPrimary(
                                    text = "Save",
                                    icon = Icons.Outlined.BookmarkAdd,
                                    enabled = uiState.authenticated && newSnippetName.isNotBlank() && pipeScript.isNotBlank(),
                                    onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.saveCliSnippet(newSnippetName.trim(), selectedDb, pipeScript, "pipeline", atomicTx) }
                                                .onSuccess { newSnippetName = ""; okMsg = "Macro saved to Hub"; loadSnippetsAndHistory() }
                                                .onFailure { errMsg = it.message }
                                        }
                                    }
                                )
                            }
                        }
                    }
                    val allMacros = builtinMacros + savedMacros
                    if (allMacros.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.BookmarkAdd, "No Macros Loaded", "Save frequent Redis scripts above for quick reuse across web and Android.") }
                    } else {
                        item {
                            RRGroupedList {
                                allMacros.forEachIndexed { idx, sn ->
                                    if (idx > 0) RRDivider()
                                    val sid = sn["id"]?.toString() ?: sn["_id"]?.toString().orEmpty()
                                    val isBuiltin = sn["builtin"] == true
                                    val codeBody = sn["code"]?.toString() ?: sn["script"]?.toString().orEmpty()
                                    Row(
                                        modifier = Modifier.fillMaxWidth().clickable {
                                            pipeScript = codeBody
                                            studioTab = StudioSubTab.PIPELINE
                                            okMsg = "Loaded ${sn["name"]}"
                                        }.padding(14.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text("${sn["name"] ?: "Macro"}${if (isBuiltin) " (Built-In)" else ""}", style = MaterialTheme.typography.titleSmall)
                                            Text(codeBody, style = MaterialTheme.typography.labelMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        }
                                        if (!isBuiltin && sid.isNotBlank()) {
                                            IconButton(onClick = {
                                                scope.launch {
                                                    runCatching { app.hubApi.deleteCliSnippet(sid) }
                                                        .onSuccess { loadSnippetsAndHistory() }
                                                        .onFailure { errMsg = it.message }
                                                }
                                            }) {
                                                Icon(Icons.Outlined.DeleteOutline, contentDescription = "Delete macro", tint = RrColors.Danger)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                StudioSubTab.INSIGHTS -> {
                    item {
                        Box(modifier = Modifier.padding(horizontal = 16.dp)) {
                            RRButtonPrimary(
                                text = "Analyze DB $selectedDb Keyspace",
                                onClick = {
                                    scope.launch {
                                        runCatching {
                                            if (useRemote && activeRemote != null) {
                                                @Suppress("UNCHECKED_CAST")
                                                (app.hubApi.nodeAdminOp(activeRemote.nodeId, "db_insights", mapOf("db" to selectedDb))["data"] as? Map<*, *>)
                                                    ?: (app.hubApi.nodeAdminOp(activeRemote.nodeId, "db_analyze", mapOf("db" to selectedDb))["data"] as? Map<*, *>)
                                            } else {
                                                app.redisManager.handleAdminOp("db_insights", mapOf("db" to selectedDb)) as? Map<*, *>
                                            }
                                        }.onSuccess { analyzeResult = it }
                                            .onFailure { errMsg = it.message }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    analyzeResult?.let { ar ->
                        item {
                            RrResultReveal(resultKey = ar) {
                            Column {
                            RRFlatSection(title = "DB $selectedDb Distribution & TTL Buckets") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                KeyValueRow("Total Keys", "${ar["dbsize"] ?: 0}")
                                RRDivider()
                                KeyValueRow("Sampled Keys", "${ar["sampled"] ?: ar["sampledKeys"] ?: 0}")
                                RRDivider()
                                KeyValueRow("Sampled Bytes", "${ar["totalSampledBytes"] ?: ar["sampledBytes"] ?: 0} B", RrColors.Info)
                                RRDivider()
                                KeyValueRow("Expiring / Persistent", "${ar["expiringCount"] ?: 0} / ${ar["persistentCount"] ?: 0}")
                                val byType = ar["byType"] as? Map<*, *>
                                byType?.forEach { (k, v) ->
                                    RRDivider()
                                    KeyValueRow("Type: $k", "$v")
                                }
                                val buckets = ar["ttlBuckets"] as? Map<*, *>
                                buckets?.forEach { (b, cnt) ->
                                    RRDivider()
                                    KeyValueRow("TTL Bucket: $b", "$cnt", RrColors.Purple)
                                }
                            }
                            @Suppress("UNCHECKED_CAST")
                            val topPfx = (ar["prefixes"] as? List<Map<*, *>>) ?: (ar["topPrefixes"] as? List<Map<*, *>>).orEmpty()
                            if (topPfx.isNotEmpty()) {
                                Spacer(Modifier.height(10.dp))
                                RRFlatSection(title = "Top Namespace Prefixes") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    topPfx.take(8).forEachIndexed { i, p ->
                                        if (i > 0) RRDivider()
                                        KeyValueRow(p["prefix"]?.toString() ?: "*", "${p["count"] ?: 0} keys (${p["bytes"] ?: 0}B)", RrColors.Success)
                                    }
                                }
                            }
                            @Suppress("UNCHECKED_CAST")
                            val topCmds = (ar["topCommands"] as? List<Map<*, *>>).orEmpty()
                            if (topCmds.isNotEmpty()) {
                                Spacer(Modifier.height(10.dp))
                                RRFlatSection(title = "Top Executed Commands") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    topCmds.take(8).forEachIndexed { i, c ->
                                        if (i > 0) RRDivider()
                                        KeyValueRow(c["cmd"]?.toString() ?: "CMD", "${c["calls"] ?: c["count"] ?: 0} calls", RrColors.Info)
                                    }
                                }
                            }
                            }
                            }
                        }
                    }
                }
                StudioSubTab.DB_SWITCH -> Unit
            }
        }
        }
    }

    // Crimson Gradient FAB (+ Add Key)
    AnimatedVisibility(
        visible = studioTab == StudioSubTab.BROWSER && (useRemote || canUseLocal) && keysList.isNotEmpty() && selectedKeys.isEmpty(),
        enter = fadeIn(RrMotionTokens.snappySpring(reducedMotion)) + scaleIn(RrMotionTokens.bouncySpring(reducedMotion), initialScale = 0.85f),
        exit = fadeOut(RrMotionTokens.snappySpring(reducedMotion)) + scaleOut(RrMotionTokens.snappySpring(reducedMotion), targetScale = 0.85f),
        modifier = Modifier
            .align(Alignment.BottomEnd)
            .padding(end = 16.dp, bottom = 16.dp)
    ) {
        Row(
            modifier = Modifier
                .shadow(12.dp, CircleShape)
                .heightIn(min = 52.dp)
                .clip(CircleShape)
                .background(RrColors.crimsonCtaBrush())
                .border(1.dp, Color.White.copy(alpha = 0.22f), CircleShape)
                .clickable { showAddDialog = true }
                .padding(horizontal = 20.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(Icons.Outlined.Add, contentDescription = "Add Key", tint = Color.White, modifier = Modifier.size(20.dp))
            Text("Add Key", style = MaterialTheme.typography.labelLarge, color = Color.White, fontWeight = FontWeight.SemiBold)
        }
    }

    // Floating Glass Bulk Action Bar
    AnimatedVisibility(
        visible = studioTab == StudioSubTab.BROWSER && selectedKeys.isNotEmpty(),
        enter = slideInVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { it } + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
        exit = slideOutVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { it } + fadeOut(RrMotionTokens.snappySpring(reducedMotion)),
        modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(horizontal = 16.dp, vertical = 14.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .rrLiquidGlass(shape = RoundedCornerShape(18.dp), elevated = true)
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                text = "${selectedKeys.size}",
                style = MaterialTheme.typography.labelLarge,
                color = RrColors.CrimsonBright,
                modifier = Modifier.padding(horizontal = 6.dp)
            )
            LazyRow(
                modifier = Modifier.weight(1f),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                item { RRChip("TTL", false, { showBulkTtlSheet = true }, RrColors.Info) }
                item { RRChip("Copy DB", false, { showBulkCopySheet = true }, RrColors.Purple) }
                if (useRemote && activeRemote != null) {
                    item {
                        RRChip("Export", false, {
                            scope.launch {
                                runCatching { app.hubApi.browserBulkExport(activeRemote.nodeId, selectedDb, selectedKeys.toList()) }
                                    .onSuccess { res ->
                                        val fn = res["filename"]?.toString() ?: "redrelay-selected-db$selectedDb.json"
                                        saveFileExport(fn, prettyGson.toJson(res))
                                    }
                                    .onFailure { errMsg = it.message }
                            }
                        }, RrColors.Success)
                    }
                }
                item {
                    RRChip("Delete", false, {
                        scope.launch {
                            runCatching {
                                val p = mapOf("db" to selectedDb, "keys" to selectedKeys.toList())
                                if (useRemote && activeRemote != null) app.hubApi.nodeAdminOp(activeRemote.nodeId, "key_delete", p)
                                else app.redisManager.handleAdminOp("key_delete", p)
                            }.onSuccess { okMsg = "Deleted ${selectedKeys.size} keys"; runScan() }
                                .onFailure { errMsg = it.message }
                        }
                    }, RrColors.Danger)
                }
            }
            IconButton(onClick = { selectedKeys.clear() }, modifier = Modifier.size(36.dp)) {
                Icon(Icons.Outlined.Close, contentDescription = "Clear selection", tint = RrColors.TextSecondary, modifier = Modifier.size(18.dp))
            }
        }
    }
    }
    }
    }
}

@Composable
private fun AddKeyDialog(onDismiss: () -> Unit, onSave: (String, String, Long, String) -> Unit) {
    var key by remember { mutableStateOf("") }
    var type by remember { mutableStateOf("string") }
    var ttl by remember { mutableStateOf("-1") }
    var value by remember { mutableStateOf("") }

    RRBottomSheet(
        title = "Add Redis Key",
        subtitle = "Create a new key in the active database",
        onDismiss = onDismiss
    ) {
        RRTextInput(key, { key = it }, "Key Name (e.g. session:1001)")
        LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            items(listOf("string", "hash", "list", "set", "zset"), key = { it }) { t ->
                RRChip(t.uppercase(), type == t, { type = t }, RrColors.Info)
            }
        }
        RRTextInput(ttl, { ttl = it }, "TTL Seconds (-1 = permanent)")
        RRTextInput(value, { value = it }, "Value (JSON for hash/list/set/zset)", singleLine = false)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            RRButtonSecondary("Cancel", onClick = onDismiss, modifier = Modifier.weight(1f))
            RRButtonPrimary(
                text = "Save Key",
                onClick = { if (key.isNotBlank()) onSave(key.trim(), type, ttl.toLongOrNull() ?: -1L, value) },
                modifier = Modifier.weight(1f)
            )
        }
    }
}

private fun tokenizeCliInput(raw: String): List<String> {
    val result = mutableListOf<String>()
    val cur = StringBuilder()
    var inQuotes = false
    var quoteChar = '"'
    for (ch in raw) {
        when {
            inQuotes -> if (ch == quoteChar) inQuotes = false else cur.append(ch)
            ch == '"' || ch == '\'' -> { inQuotes = true; quoteChar = ch }
            ch.isWhitespace() -> if (cur.isNotEmpty()) { result.add(cur.toString()); cur.clear() }
            else -> cur.append(ch)
        }
    }
    if (cur.isNotEmpty()) result.add(cur.toString())
    return result
}
