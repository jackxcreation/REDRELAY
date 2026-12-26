package com.redrelay.android.ui.screens

import android.content.Context
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RrLivePulsePill
import com.redrelay.android.ui.design.RrPullToRefresh
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.network.DbNodeOption
import com.redrelay.android.network.DbPreflightResult
import com.redrelay.android.network.DbRecord
import com.redrelay.android.network.DbRegistryContract
import com.redrelay.android.network.DbScheduleRecord
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRCheckbox
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRIconButton
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.LiveUiCache
import com.redrelay.android.ui.state.RedRelayUiState
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * DBs & Live Switch (hub /api/dbs*).
 *
 * A database is its own entity in the hub registry: its name and URL stay
 * identical when its node is deleted or when it is live-switched to a free
 * node - only the assignment (and the keys) move. Live Switch always runs
 * the hub preflight (get/set/read/write/delete probes) first; the Transfer
 * button stays disabled until that exact selection + target passed in this
 * session, and the hub re-checks server-side anyway. Scheduled Switch sends
 * runAt as ISO UTC and shows every time back in the device time zone.
 */
private enum class DbTab(val label: String) {
    DATABASES("Databases"),
    LIVE_SWITCH("Live Switch"),
    SCHEDULES("Schedules")
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun DbRegistryScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val reducedMotion = rememberReducedMotion()

    var tab by remember { mutableStateOf(DbTab.DATABASES) }
    val cachedDbs = remember { LiveUiCache.get<List<DbRecord>>("dbreg:dbs") }
    var dbs by remember { mutableStateOf(cachedDbs ?: emptyList()) }
    var nodes by remember { mutableStateOf(LiveUiCache.get<List<DbNodeOption>>("dbreg:nodes") ?: emptyList()) }
    var schedules by remember { mutableStateOf(LiveUiCache.get<List<DbScheduleRecord>>("dbreg:sched") ?: emptyList()) }
    var loaded by remember { mutableStateOf(cachedDbs != null) }
    var refreshing by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var busy by remember { mutableStateOf<String?>(null) }
    var errMsg by remember { mutableStateOf<String?>(null) }
    var okMsg by remember { mutableStateOf<String?>(null) }

    var selectedIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var showCreate by remember { mutableStateOf(false) }
    var showAssignSheet by remember { mutableStateOf(false) }
    var deleteTarget by remember { mutableStateOf<DbRecord?>(null) }
    var rangeFrom by remember { mutableStateOf("") }
    var rangeTo by remember { mutableStateOf("") }

    // Live Switch state. preflightKey pins the pass to one exact
    // selection + target; changing either invalidates it automatically.
    var toNodeId by remember { mutableStateOf<String?>(null) }
    var preflight by remember { mutableStateOf<DbPreflightResult?>(null) }
    var preflightKey by remember { mutableStateOf<String?>(null) }
    var confirmTransfer by remember { mutableStateOf(false) }

    // Schedule form state (device-local date/time; sent as UTC ISO).
    var schedFromId by remember { mutableStateOf<String?>(null) }
    var schedFromExplicit by remember { mutableStateOf(false) }
    var schedToId by remember { mutableStateOf<String?>(null) }
    var schedDate by remember { mutableStateOf(LocalDate.now()) }
    var schedTime by remember {
        val t = LocalTime.now().plusHours(1)
        mutableStateOf(LocalTime.of(t.hour, t.minute))
    }
    var showDatePicker by remember { mutableStateOf(false) }
    var showTimePicker by remember { mutableStateOf(false) }
    var cancelTarget by remember { mutableStateOf<DbScheduleRecord?>(null) }

    val selectedDbs = dbs.filter { it.id in selectedIds }
    val fromNodeIds = selectedDbs.mapNotNull { it.assignedNodeId }.distinct()
    val fromLabel = when {
        selectedDbs.isEmpty() -> "No DBs selected"
        fromNodeIds.isEmpty() -> "Unassigned"
        fromNodeIds.size == 1 ->
            selectedDbs.firstOrNull { it.assignedNodeId == fromNodeIds[0] }?.assignedNodeName
                ?: nodes.firstOrNull { it.id == fromNodeIds[0] }?.name
                ?: fromNodeIds[0]
        else -> "${fromNodeIds.size} different nodes (mixed sources)"
    }
    val currentPreflightKey = selectedIds.sorted().joinToString(",") + "|" + (toNodeId ?: "")
    val preflightPassed = preflight?.ok == true && preflightKey == currentPreflightKey && toNodeId != null
    val toNode = nodes.firstOrNull { it.id == toNodeId }
    val sameNode = toNodeId != null && fromNodeIds.size == 1 && fromNodeIds[0] == toNodeId

    suspend fun loadAll(silent: Boolean = true) {
        if (silent && (syncInFlight || busy != null)) return
        if (!silent && !loaded) refreshing = true
        syncInFlight = true
        runCatching { app.hubApi.getDbRegistry() }
            .onSuccess { snap ->
                dbs = snap.dbs
                nodes = snap.nodes
                LiveUiCache.put("dbreg:dbs", snap.dbs)
                LiveUiCache.put("dbreg:nodes", snap.nodes)
                selectedIds = selectedIds.intersect(snap.dbs.map { it.id }.toSet())
                loaded = true
                lastSyncedAtMs = System.currentTimeMillis()
            }
            .onFailure {
                if (!silent) errMsg = it.message ?: "Failed to load databases from hub"
                loaded = true
            }
        runCatching { app.hubApi.getDbSchedules() }
            .onSuccess { schedules = it; LiveUiCache.put("dbreg:sched", it) }
            .onFailure {
                if (!silent && errMsg == null) errMsg = it.message ?: "Failed to load schedules from hub"
            }
        if (!silent) refreshing = false
        syncInFlight = false
    }

    fun runAction(key: String, block: suspend () -> Unit) {
        if (busy != null) return
        busy = key
        scope.launch {
            try {
                block()
            } catch (e: Exception) {
                errMsg = e.message ?: "Request failed"
            } finally {
                busy = null
            }
        }
    }

    LaunchedEffect(uiState.authenticated) {
        if (uiState.authenticated && !loaded) loadAll(silent = false)
    }

    LaunchedEffect(uiState.authenticated, liveEnabled) {
        if (!uiState.authenticated || !liveEnabled) return@LaunchedEffect
        while (true) {
            delay(6000L)
            loadAll(silent = true)
        }
    }

    // --- Sheets & dialogs ---
    if (showCreate) {
        var name by remember { mutableStateOf("") }
        var indexText by remember { mutableStateOf("") }
        var dialogError by remember { mutableStateOf<String?>(null) }
        RRBottomSheet(
            title = "Create Database",
            subtitle = "Register a named DB in your Hub registry",
            onDismiss = { if (busy == null) showCreate = false }
        ) {
            Text(
                "The DB gets its own name and fixed URL. Assign it to any node afterwards.",
                style = MaterialTheme.typography.bodySmall,
                color = RrColors.TextSecondary
            )
            RRTextInput(name, { name = it; dialogError = null }, "DB Name (e.g. ecom_sessions)")
            RRTextInput(
                indexText,
                { indexText = it.filter { c -> c.isDigit() }; dialogError = null },
                "Logical Index (optional, e.g. 6)",
                supportingText = "Blank = hub picks. Embedded phone nodes support DB 0-31."
            )
            if (dialogError != null) {
                Text(dialogError!!, style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonSecondary("Cancel", enabled = busy == null, onClick = { showCreate = false }, modifier = Modifier.weight(1f))
                RRButtonPrimary(
                    text = if (busy == "create") "Creating..." else "Create DB",
                    enabled = busy == null,
                    onClick = {
                        val trimmed = name.trim()
                        val idx = indexText.trim().takeIf { it.isNotEmpty() }?.toIntOrNull()
                        when {
                            trimmed.isEmpty() -> dialogError = "Enter a DB name"
                            indexText.isNotBlank() && idx == null -> dialogError = "Logical index must be a number"
                            idx != null && idx < 0 -> dialogError = "Logical index cannot be negative"
                            else -> runAction("create") {
                                val created = try {
                                    app.hubApi.createDb(trimmed, idx)
                                } catch (e: Exception) {
                                    dialogError = e.message ?: "Create failed"
                                    return@runAction
                                }
                                showCreate = false
                                okMsg = "Database '${created?.name ?: trimmed}' created" +
                                    (created?.logicalIndex?.let { " at DB $it" } ?: "")
                                loadAll()
                                if (created != null) selectedIds = selectedIds + created.id
                            }
                        }
                    },
                    modifier = Modifier.weight(1f)
                )
            }
        }
    }

    if (showAssignSheet) {
        RRBottomSheet(
            title = "Assign ${selectedDbs.size} DB(s)",
            subtitle = selectedDbs.joinToString(", ") { it.name },
            onDismiss = { showAssignSheet = false }
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                NodePickerList(
                    nodes = nodes,
                    selectedId = null,
                    onlineOnly = false,
                    enabled = busy == null,
                    onSelect = { node ->
                        showAssignSheet = false
                        runAction("assign") {
                            val assigned = app.hubApi.assignDbs(selectedIds.toList(), node.id)
                            okMsg = "Assigned ${assigned.size.takeIf { it > 0 } ?: selectedIds.size} DB(s) to ${node.name}. Name and URL unchanged."
                            loadAll()
                        }
                    }
                )
                RRButtonSecondary(
                    "Unassign (keep DB + URL, no node)",
                    contentColor = RrColors.Warning,
                    enabled = busy == null,
                    onClick = {
                        showAssignSheet = false
                        runAction("assign") {
                            app.hubApi.assignDbs(selectedIds.toList(), null)
                            okMsg = "DB(s) unassigned. They keep their name and URL and can be assigned again anytime."
                            loadAll()
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                )
                Spacer(Modifier.height(8.dp))
            }
        }
    }

    deleteTarget?.let { target ->
        val assigned = target.assignedNodeId != null
        RRConfirmationDialog(
            title = "Delete '${target.name}'?",
            message = if (assigned) {
                "This DB is assigned to ${target.assignedNodeName ?: target.assignedNodeId}. " +
                    "Deleting sends force=1 to the hub and removes the registry entry and its URL. " +
                    "Keys already on the node are not touched by this screen."
            } else {
                "This removes the registry entry and its URL from the hub. This cannot be undone."
            },
            confirmLabel = if (assigned) "FORCE DELETE" else "DELETE",
            destructive = true,
            onDismiss = { deleteTarget = null },
            onConfirm = {
                deleteTarget = null
                runAction("delete:${target.id}") {
                    app.hubApi.deleteDb(target.id, force = assigned)
                    selectedIds = selectedIds - target.id
                    okMsg = "Database '${target.name}' deleted"
                    loadAll()
                }
            }
        )
    }

    if (confirmTransfer && toNode != null) {
        RRConfirmationDialog(
            title = "Live switch ${selectedDbs.size} DB(s)?",
            message = "Move ${selectedDbs.joinToString(", ") { it.name }} from $fromLabel to ${toNode.name}. " +
                "Preflight passed. Keys move to the new node; each DB keeps the same name and URL, " +
                "so connected apps need no config change. The hub re-checks before transferring.",
            confirmLabel = "TRANSFER NOW",
            destructive = false,
            onDismiss = { confirmTransfer = false },
            onConfirm = {
                confirmTransfer = false
                val target = toNode
                runAction("transfer") {
                    val moved = app.hubApi.transferDbs(selectedIds.toList(), target.id)
                    okMsg = "Live switch complete: ${moved.size.takeIf { it > 0 } ?: selectedIds.size} DB(s) now on ${target.name}. URLs unchanged."
                    preflight = null
                    preflightKey = null
                    loadAll()
                }
            }
        )
    }

    cancelTarget?.let { target ->
        RRConfirmationDialog(
            title = "Cancel scheduled switch?",
            message = "Cancel the switch of ${target.dbNames.joinToString(", ").ifBlank { "${target.dbIds.size} DB(s)" }} " +
                "planned for ${DbRegistryContract.formatLocalTime(target.runAt)}?",
            confirmLabel = "CANCEL SCHEDULE",
            destructive = true,
            onDismiss = { cancelTarget = null },
            onConfirm = {
                cancelTarget = null
                runAction("cancel:${target.id}") {
                    app.hubApi.deleteDbSchedule(target.id)
                    okMsg = "Scheduled switch cancelled"
                    loadAll()
                }
            }
        )
    }

    if (showDatePicker) {
        val dateState = rememberDatePickerState(
            initialSelectedDateMillis = schedDate.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
        )
        DatePickerDialog(
            onDismissRequest = { showDatePicker = false },
            confirmButton = {
                TextButton(onClick = {
                    dateState.selectedDateMillis?.let { ms ->
                        schedDate = Instant.ofEpochMilli(ms).atZone(ZoneOffset.UTC).toLocalDate()
                    }
                    showDatePicker = false
                }) { Text("OK", color = RrColors.Crimson) }
            },
            dismissButton = {
                TextButton(onClick = { showDatePicker = false }) {
                    Text("Cancel", color = RrColors.TextSecondary)
                }
            }
        ) { DatePicker(state = dateState) }
    }

    if (showTimePicker) {
        val timeState = rememberTimePickerState(
            initialHour = schedTime.hour,
            initialMinute = schedTime.minute,
            is24Hour = false
        )
        AlertDialog(
            onDismissRequest = { showTimePicker = false },
            containerColor = RrColors.SurfaceElevated,
            title = { Text("Switch time (${ZoneId.systemDefault().id})", style = MaterialTheme.typography.titleLarge) },
            text = { TimePicker(state = timeState) },
            confirmButton = {
                TextButton(onClick = {
                    schedTime = LocalTime.of(timeState.hour, timeState.minute)
                    showTimePicker = false
                }) { Text("OK", color = RrColors.Crimson) }
            },
            dismissButton = {
                TextButton(onClick = { showTimePicker = false }) {
                    Text("Cancel", color = RrColors.TextSecondary)
                }
            }
        )
    }

    val listState = rememberLazyListState()
    val isScrolled by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8 } }

    Box(modifier = Modifier.fillMaxSize()) {
    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "DBs & Live Switch",
            subtitle = if (uiState.authenticated) {
                "${dbs.size} databases · ${nodes.count { it.online }}/${nodes.size} nodes online"
            } else {
                "Hub sign-in required"
            },
            elevatedOnScroll = isScrolled,
            onBack = onBack,
            trailingActions = {
                if (uiState.authenticated) {
                    RrLivePulsePill(
                        isLive = liveEnabled,
                        isSyncing = syncInFlight,
                        lastSyncedAtMs = lastSyncedAtMs,
                        onToggle = { liveEnabled = !liveEnabled }
                    )
                }
            }
        )

        if (!uiState.authenticated) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(vertical = 16.dp)
            ) {
                item {
                    RREmptyState(
                        Icons.Outlined.Storage,
                        "Sign in to the hub first",
                        "The DB registry lives in your hub account, so databases, live switch and " +
                            "schedules need an active hub session. Local offline mode cannot load them."
                    )
                }
            }
            return@Box
        }

        RrPullToRefresh(
            isRefreshing = refreshing,
            onRefresh = { scope.launch { loadAll() } },
            enabled = uiState.authenticated,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(top = 14.dp, bottom = 92.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            item {
                RRSubNavigation(DbTab.entries.map { it to it.label }, tab, { tab = it })
            }
            if (errMsg != null) {
                item {
                    RRAlertBanner(
                        errMsg!!,
                        AlertBannerSeverity.DANGER,
                        onRetry = { errMsg = null; scope.launch { loadAll() } },
                        onDismiss = { errMsg = null }
                    )
                }
            }
            if (okMsg != null) {
                item {
                    RRAlertBanner(okMsg!!, AlertBannerSeverity.SUCCESS, onDismiss = { okMsg = null })
                }
            }
            if (!loaded) {
                item { RRLoadingSkeleton(lines = 5) }
            } else when (tab) {
                DbTab.DATABASES -> {
                    item {
                        StaggeredEntrance(index = 0) {
                            RRFlatSection(
                                title = "Database Registry",
                                subtitle = "Own entity per DB - name + URL survive node deletion and live switch",
                                action = {
                                    RRButtonPrimary(
                                        "Create DB",
                                        icon = Icons.Outlined.Add,
                                        enabled = busy == null,
                                        onClick = { showCreate = true }
                                    )
                                }
                            ) {
                                Text(
                                    "Tick DBs (single indexes like 6, 10, 18 or a range below), then assign " +
                                        "them to a node, live-switch them, or schedule a switch.",
                                    style = MaterialTheme.typography.bodySmall
                                )
                                Spacer(Modifier.height(10.dp))
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    RRTextInput(
                                        rangeFrom,
                                        { rangeFrom = it.filter { c -> c.isDigit() } },
                                        "Index from",
                                        modifier = Modifier.weight(1f)
                                    )
                                    RRTextInput(
                                        rangeTo,
                                        { rangeTo = it.filter { c -> c.isDigit() } },
                                        "Index to",
                                        modifier = Modifier.weight(1f)
                                    )
                                    RRButtonSecondary("Select Range", onClick = {
                                        val from = rangeFrom.toIntOrNull()
                                        val to = rangeTo.toIntOrNull()
                                        if (from == null || to == null || to < from) {
                                            errMsg = "Enter a valid index range, e.g. 6 to 18"
                                        } else {
                                            val picked = dbs.filter {
                                                val idx = it.logicalIndex
                                                idx != null && idx in from..to
                                            }.map { it.id }.toSet()
                                            if (picked.isEmpty()) {
                                                errMsg = "No registered DBs with logical index $from-$to"
                                            } else {
                                                selectedIds = picked
                                                okMsg = "Selected ${picked.size} DB(s) in index range $from-$to"
                                            }
                                        }
                                    })
                                }
                                Spacer(Modifier.height(8.dp))
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRChip("Select all", dbs.isNotEmpty() && selectedIds.size == dbs.size, {
                                        selectedIds = dbs.map { it.id }.toSet()
                                    }, RrColors.Info)
                                    RRChip("Clear selection", selectedIds.isEmpty(), {
                                        selectedIds = emptySet()
                                    }, RrColors.TextSecondary)
                                    // Pure live sync — no jarring REFRESHING pill.
                                }
                            }
                        }
                    }

                    item {
                        AnimatedVisibility(
                            visible = selectedIds.isNotEmpty(),
                            enter = expandVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
                            exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedMotion))
                        ) {
                            RRFlatSection(
                                title = "${selectedIds.size} selected",
                                subtitle = selectedDbs.joinToString(", ") {
                                    it.name + (it.logicalIndex?.let { idx -> " (DB $idx)" } ?: "")
                                }
                            ) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    RRButtonPrimary(
                                        "Assign to Node",
                                        enabled = busy == null,
                                        loading = busy == "assign",
                                        onClick = { showAssignSheet = true },
                                        modifier = Modifier.weight(1f)
                                    )
                                    RRButtonSecondary(
                                        "Live Switch",
                                        icon = Icons.Outlined.SwapHoriz,
                                        enabled = busy == null,
                                        onClick = { tab = DbTab.LIVE_SWITCH },
                                        modifier = Modifier.weight(1f)
                                    )
                                    RRButtonSecondary(
                                        "Schedule",
                                        icon = Icons.Outlined.Schedule,
                                        enabled = busy == null,
                                        onClick = { tab = DbTab.SCHEDULES },
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                    }

                    if (dbs.isEmpty()) {
                        item {
                            RREmptyState(
                                Icons.Outlined.Storage,
                                "No databases yet",
                                "Create your first DB entity, then assign it to any node. " +
                                    "Its URL stays fixed even if that node is later deleted.",
                                actionLabel = "Create DB",
                                onAction = { showCreate = true }
                            )
                        }
                    } else {
                        itemsIndexed(dbs, key = { _, db -> db.id }) { idx, db ->
                            StaggeredEntrance(index = idx.coerceAtMost(6)) {
                                RRGroupedList {
                                    DbRow(
                                        db = db,
                                        checked = db.id in selectedIds,
                                        busy = busy != null,
                                        onCheckedChange = { checked ->
                                            selectedIds = if (checked) selectedIds + db.id else selectedIds - db.id
                                        },
                                        onCopyUrl = {
                                            val url = db.url
                                            if (url.isNullOrBlank()) {
                                                errMsg = "Hub has not provided a URL for '${db.name}' yet"
                                            } else {
                                                SecureClipboard.copySensitive(context, "RedRelay DB URL", url)
                                                okMsg = "URL copied for '${db.name}' (auto-clears in 60s)"
                                            }
                                        },
                                        onDelete = { deleteTarget = db }
                                    )
                                }
                            }
                        }
                    }
                }

                DbTab.LIVE_SWITCH -> {
                    item {
                        StaggeredEntrance(index = 0) {
                            RRFlatSection(
                                title = "Live Switch",
                                subtitle = "Preflight get/set/read/write/delete first - fail means no transfer"
                            ) {
                                if (selectedDbs.isEmpty()) {
                                    Text(
                                        "No DBs selected. Pick DBs in the Databases tab first.",
                                        style = MaterialTheme.typography.bodySmall
                                    )
                                    Spacer(Modifier.height(10.dp))
                                    RRButtonSecondary(
                                        "Pick Databases",
                                        onClick = { tab = DbTab.DATABASES },
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                } else {
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        selectedDbs.forEach { db ->
                                            RRChip(
                                                db.name + (db.logicalIndex?.let { " - DB $it" } ?: ""),
                                                true,
                                                { selectedIds = selectedIds - db.id },
                                                RrColors.Crimson
                                            )
                                        }
                                    }
                                    Spacer(Modifier.height(10.dp))
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text("From", style = MaterialTheme.typography.labelSmall, color = RrColors.TextTertiary)
                                            Text(fromLabel, style = MaterialTheme.typography.titleSmall)
                                        }
                                        Icon(
                                            Icons.Outlined.SwapHoriz,
                                            contentDescription = null,
                                            tint = RrColors.Crimson,
                                            modifier = Modifier.size(22.dp)
                                        )
                                        Column(modifier = Modifier.weight(1f), horizontalAlignment = Alignment.End) {
                                            Text("To", style = MaterialTheme.typography.labelSmall, color = RrColors.TextTertiary)
                                            Text(
                                                toNode?.name ?: "Pick a free online node",
                                                style = MaterialTheme.typography.titleSmall,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    }
                                    if (fromNodeIds.size > 1) {
                                        Spacer(Modifier.height(8.dp))
                                        Text(
                                            "Selected DBs sit on different nodes. The hub will move each one; " +
                                                "preflight must pass for the whole set.",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = RrColors.Warning
                                        )
                                    }
                                    if (selectedDbs.any { it.assignedNodeId == null }) {
                                        Spacer(Modifier.height(8.dp))
                                        Text(
                                            "Some selected DBs are unassigned - they will be placed on the target node.",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = RrColors.Warning
                                        )
                                    }
                                }
                            }
                        }
                    }

                    if (selectedDbs.isNotEmpty()) {
                        item {
                            StaggeredEntrance(index = 1) {
                                RRFlatSection(
                                    title = "Target Node",
                                    subtitle = "Only online nodes can receive a live switch"
                                ) {
                                    if (nodes.isEmpty()) {
                                        Text(
                                            "Hub returned no nodes. Bring a node online, then refresh.",
                                            style = MaterialTheme.typography.bodySmall
                                        )
                                    } else {
                                        NodePickerList(
                                            nodes = nodes,
                                            selectedId = toNodeId,
                                            onlineOnly = true,
                                            enabled = busy == null,
                                            onSelect = { toNodeId = it.id }
                                        )
                                    }
                                    if (sameNode) {
                                        Spacer(Modifier.height(8.dp))
                                        Text(
                                            "Target is the current node - pick a different free node to switch.",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = RrColors.Warning
                                        )
                                    }
                                }
                            }
                        }

                        item {
                            StaggeredEntrance(index = 2) {
                                RRFlatSection(
                                    title = "Preflight & Transfer",
                                    subtitle = "Hub probes the target before any key moves"
                                ) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        RRButtonSecondary(
                                            "Run Preflight Test",
                                            enabled = busy == null && toNodeId != null && !sameNode,
                                            loading = busy == "preflight",
                                            onClick = {
                                                val targetId = toNodeId ?: return@RRButtonSecondary
                                                val keyAtStart = currentPreflightKey
                                                runAction("preflight") {
                                                    val result = app.hubApi.preflightDbTransfer(
                                                        selectedIds.toList(), targetId
                                                    )
                                                    preflight = result
                                                    preflightKey = if (result.ok) keyAtStart else null
                                                    if (result.ok) {
                                                        okMsg = "Preflight passed - transfer is unlocked for this selection"
                                                    } else {
                                                        errMsg = "Preflight failed - nothing was transferred. See test details below."
                                                    }
                                                }
                                            },
                                            modifier = Modifier.weight(1f)
                                        )
                                        RRButtonPrimary(
                                            "Transfer Now",
                                            icon = Icons.Outlined.SwapHoriz,
                                            enabled = busy == null && preflightPassed && !sameNode,
                                            loading = busy == "transfer",
                                            onClick = { confirmTransfer = true },
                                            modifier = Modifier.weight(1f)
                                        )
                                    }
                                    Spacer(Modifier.height(8.dp))
                                    Text(
                                        when {
                                            toNodeId == null -> "Pick a target node to run preflight."
                                            sameNode -> "Target must differ from the current node."
                                            preflightPassed -> "Preflight passed for this exact selection + target. DB names and URLs stay unchanged."
                                            preflight != null && preflightKey == null ->
                                                "Last preflight did not pass (or selection changed). Re-run preflight to unlock transfer."
                                            else -> "Transfer stays locked until preflight passes in this session."
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (preflightPassed) RrColors.Success else RrColors.TextSecondary
                                    )

                                    val result = preflight
                                    if (result != null) {
                                        Spacer(Modifier.height(12.dp))
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Text("Preflight Results", style = MaterialTheme.typography.titleSmall)
                                            StatusPill(
                                                if (result.ok) "ALL PASSED" else "FAILED",
                                                if (result.ok) RrColors.Success else RrColors.Danger
                                            )
                                        }
                                        Spacer(Modifier.height(8.dp))
                                        if (result.tests.isEmpty()) {
                                            Text(
                                                "Hub returned no individual tests" +
                                                    if (result.ok) "." else " and reported failure.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = if (result.ok) RrColors.TextSecondary else RrColors.Danger
                                            )
                                        } else {
                                            RRGroupedList(horizontalPadding = 0.dp) {
                                                result.tests.forEachIndexed { idx, test ->
                                                    if (idx > 0) RRDivider()
                                                    Row(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 14.dp, vertical = 10.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                                                    ) {
                                                        Icon(
                                                            if (test.ok) Icons.Outlined.CheckCircle else Icons.Outlined.ErrorOutline,
                                                            contentDescription = if (test.ok) "Passed" else "Failed",
                                                            tint = if (test.ok) RrColors.Success else RrColors.Danger,
                                                            modifier = Modifier.size(20.dp)
                                                        )
                                                        Column(modifier = Modifier.weight(1f)) {
                                                            Text(test.name, style = MaterialTheme.typography.titleSmall)
                                                            if (test.detail.isNotBlank()) {
                                                                Text(
                                                                    test.detail,
                                                                    style = MaterialTheme.typography.bodySmall,
                                                                    color = if (test.ok) RrColors.TextSecondary else RrColors.Danger
                                                                )
                                                            }
                                                        }
                                                        if (test.ms != null) {
                                                            Text(
                                                                "${test.ms} ms",
                                                                style = MaterialTheme.typography.labelMedium,
                                                                color = RrColors.Info
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                DbTab.SCHEDULES -> {
                    item {
                        StaggeredEntrance(index = 0) {
                            val effectiveFromId = if (schedFromExplicit) {
                                schedFromId
                            } else {
                                fromNodeIds.singleOrNull()
                            }
                            val runAtMs = LocalDateTime.of(schedDate, schedTime)
                                .atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
                            val dateLabel = schedDate.format(
                                DateTimeFormatter.ofPattern("EEE, d MMM yyyy", Locale.ENGLISH)
                            )
                            val timeLabel = schedTime.format(
                                DateTimeFormatter.ofPattern("h:mm a", Locale.ENGLISH)
                            )
                            RRFlatSection(
                                title = "Schedule a Switch",
                                subtitle = "Hub runs preflight + transfer at the set time; times shown in ${ZoneId.systemDefault().id}"
                            ) {
                                if (selectedDbs.isEmpty()) {
                                    Text(
                                        "No DBs selected. Pick DBs in the Databases tab, then come back here.",
                                        style = MaterialTheme.typography.bodySmall
                                    )
                                    Spacer(Modifier.height(10.dp))
                                    RRButtonSecondary(
                                        "Pick Databases",
                                        onClick = { tab = DbTab.DATABASES },
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                } else {
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        selectedDbs.forEach { db ->
                                            RRChip(
                                                db.name + (db.logicalIndex?.let { " - DB $it" } ?: ""),
                                                true,
                                                { selectedIds = selectedIds - db.id },
                                                RrColors.Crimson
                                            )
                                        }
                                    }
                                    Spacer(Modifier.height(12.dp))
                                    Text("From node", style = MaterialTheme.typography.labelSmall, color = RrColors.TextTertiary)
                                    Spacer(Modifier.height(6.dp))
                                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        RRChip(
                                            "Auto: $fromLabel",
                                            !schedFromExplicit,
                                            { schedFromExplicit = false; schedFromId = null },
                                            RrColors.Info
                                        )
                                        RRChip(
                                            "Unassigned",
                                            schedFromExplicit && schedFromId == null,
                                            { schedFromExplicit = true; schedFromId = null },
                                            RrColors.Warning
                                        )
                                        nodes.forEach { node ->
                                            RRChip(
                                                node.name + if (node.online) "" else " (offline)",
                                                schedFromExplicit && schedFromId == node.id,
                                                { schedFromExplicit = true; schedFromId = node.id },
                                                RrColors.Info
                                            )
                                        }
                                    }
                                    Spacer(Modifier.height(12.dp))
                                    Text(
                                        "To node (offline nodes allowed - it must be online when the schedule runs)",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = RrColors.TextTertiary
                                    )
                                    Spacer(Modifier.height(6.dp))
                                    if (nodes.isEmpty()) {
                                        Text("Hub returned no nodes.", style = MaterialTheme.typography.bodySmall)
                                    } else {
                                        NodePickerList(
                                            nodes = nodes,
                                            selectedId = schedToId,
                                            onlineOnly = false,
                                            enabled = busy == null,
                                            onSelect = { schedToId = it.id }
                                        )
                                    }
                                    Spacer(Modifier.height(12.dp))
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        RRButtonSecondary(
                                            "Date: $dateLabel",
                                            enabled = busy == null,
                                            onClick = { showDatePicker = true },
                                            modifier = Modifier.weight(1f)
                                        )
                                        RRButtonSecondary(
                                            "Time: $timeLabel",
                                            icon = Icons.Outlined.Schedule,
                                            enabled = busy == null,
                                            onClick = { showTimePicker = true },
                                            modifier = Modifier.weight(1f)
                                        )
                                    }
                                    Spacer(Modifier.height(8.dp))
                                    Text(
                                        "Runs ${DbRegistryContract.formatLocalTime(DbRegistryContract.epochMsToIsoUtc(runAtMs))} " +
                                            "(${DbRegistryContract.epochMsToIsoUtc(runAtMs)} UTC on the wire). " +
                                            "DB names and URLs stay unchanged.",
                                        style = MaterialTheme.typography.bodySmall
                                    )
                                    Spacer(Modifier.height(10.dp))
                                    RRButtonPrimary(
                                        "Create Schedule",
                                        icon = Icons.Outlined.Schedule,
                                        enabled = busy == null && schedToId != null,
                                        loading = busy == "schedule",
                                        onClick = {
                                            val targetId = schedToId
                                            when {
                                                targetId == null -> errMsg = "Pick a target node for the schedule"
                                                runAtMs <= System.currentTimeMillis() ->
                                                    errMsg = "Pick a future date and time for the switch"
                                                effectiveFromId != null && effectiveFromId == targetId ->
                                                    errMsg = "From and to nodes are the same - pick a different target"
                                                else -> runAction("schedule") {
                                                    val created = app.hubApi.createDbSchedule(
                                                        dbIds = selectedIds.toList(),
                                                        fromNodeId = effectiveFromId,
                                                        toNodeId = targetId,
                                                        runAtIsoUtc = DbRegistryContract.epochMsToIsoUtc(runAtMs)
                                                    )
                                                    okMsg = "Scheduled switch for ${DbRegistryContract.formatLocalTime(created?.runAt ?: DbRegistryContract.epochMsToIsoUtc(runAtMs))}"
                                                    loadAll()
                                                }
                                            }
                                        },
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                    if (schedToId == null) {
                                        Spacer(Modifier.height(6.dp))
                                        Text(
                                            "Pick a target node to enable scheduling.",
                                            style = MaterialTheme.typography.bodySmall
                                        )
                                    }
                                }
                            }
                        }
                    }

                    item {
                        RRFlatSection(
                            title = "Scheduled Switches",
                            subtitle = "${schedules.size} schedule(s) - cancel only works while pending"
                        ) { Spacer(Modifier.height(0.dp)) }
                    }
                    if (schedules.isEmpty()) {
                        item {
                            RREmptyState(
                                Icons.Outlined.Schedule,
                                "No scheduled switches",
                                "Create one above and the hub will preflight + transfer at that time, " +
                                    "even if this phone is closed."
                            )
                        }
                    } else {
                        items(schedules, key = { it.id }) { schedule ->
                            StaggeredEntrance(index = schedules.indexOf(schedule).coerceAtMost(6)) {
                                RRGroupedList {
                                    ScheduleRow(
                                        schedule = schedule,
                                        nodes = nodes,
                                        busy = busy != null,
                                        cancelling = busy == "cancel:${schedule.id}",
                                        onCancel = { cancelTarget = schedule }
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
        }
    }

    AnimatedVisibility(
        visible = uiState.authenticated,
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
                .clickable { showCreate = true }
                .padding(horizontal = 20.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(Icons.Outlined.Add, contentDescription = "New DB", tint = Color.White, modifier = Modifier.size(20.dp))
            Text("New DB", style = MaterialTheme.typography.labelLarge, color = Color.White, fontWeight = FontWeight.SemiBold)
        }
    }
    }
}

@Composable
private fun dbStatusColor(status: String): Color = when (status.lowercase()) {
    "active", "online", "assigned", "ready", "done", "completed", "success" -> RrColors.Success
    "unassigned", "pending", "scheduled", "transferring", "switching" -> RrColors.Warning
    "offline", "error", "failed", "failure" -> RrColors.Danger
    "cancelled", "canceled" -> RrColors.TextTertiary
    else -> RrColors.Info
}

@Composable
private fun DbRow(
    db: DbRecord,
    checked: Boolean,
    busy: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    onCopyUrl: () -> Unit,
    onDelete: () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 10.dp)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            RRCheckbox(checked = checked, onCheckedChange = onCheckedChange, enabled = !busy)
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        db.name,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (db.logicalIndex != null) {
                        Box(
                            modifier = Modifier
                                .clip(RrShapes.extraSmall)
                                .background(RrColors.InfoDim)
                                .border(1.dp, RrColors.Info.copy(alpha = 0.4f), RrShapes.extraSmall)
                                .padding(horizontal = 7.dp, vertical = 2.dp)
                        ) {
                            Text(
                                "DB ${db.logicalIndex}",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = RrColors.Info
                            )
                        }
                    }
                }
                Spacer(Modifier.height(3.dp))
                Text(
                    buildString {
                        append(
                            if (db.assignedNodeId == null) "Unassigned - no node"
                            else "Node: ${db.assignedNodeName ?: db.assignedNodeId}"
                        )
                        append("  -  ")
                        append(db.keyCount?.let { "$it keys" } ?: "keys --")
                    },
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            StatusPill(db.status.uppercase(), dbStatusColor(db.status))
            RRIconButton(
                icon = Icons.Outlined.Delete,
                contentDescription = "Delete ${db.name}",
                onClick = onDelete,
                tint = RrColors.Danger,
                enabled = !busy
            )
        }
        Spacer(Modifier.height(6.dp))
        Row(
            modifier = Modifier.padding(start = 46.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                db.url?.takeIf { it.isNotBlank() } ?: "URL not provided by hub yet",
                style = MaterialTheme.typography.labelMedium,
                fontFamily = FontFamily.Monospace,
                color = if (db.url.isNullOrBlank()) RrColors.TextTertiary else RrColors.TextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            RRButtonSecondary(
                "Copy URL",
                icon = Icons.Outlined.ContentCopy,
                enabled = !db.url.isNullOrBlank(),
                onClick = onCopyUrl
            )
        }
    }
}

@Composable
private fun NodePickerList(
    nodes: List<DbNodeOption>,
    selectedId: String?,
    onlineOnly: Boolean,
    enabled: Boolean,
    onSelect: (DbNodeOption) -> Unit
) {
    RRGroupedList(horizontalPadding = 0.dp) {
        nodes.forEachIndexed { idx, node ->
            if (idx > 0) RRDivider()
            val selectable = enabled && (!onlineOnly || node.online)
            val selected = node.id == selectedId
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(if (selected) RrColors.CrimsonDim else Color.Transparent)
                    .clickable(enabled = selectable) { onSelect(node) }
                    .padding(horizontal = 14.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        node.name,
                        style = MaterialTheme.typography.titleSmall,
                        color = if (selectable || selected) RrColors.TextPrimary else RrColors.TextTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        listOf(node.type, node.id).filter { it.isNotBlank() }.joinToString(" - ") +
                            if (onlineOnly && !node.online) " - offline, cannot receive live switch" else "",
                        style = MaterialTheme.typography.bodySmall,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                StatusPill(
                    if (node.online) "ONLINE" else "OFFLINE",
                    if (node.online) RrColors.Success else RrColors.Danger
                )
                if (selected) {
                    Icon(
                        Icons.Outlined.CheckCircle,
                        contentDescription = "Selected",
                        tint = RrColors.Crimson,
                        modifier = Modifier.size(20.dp)
                    )
                }
            }
        }
    }
}

@Composable
private fun ScheduleRow(
    schedule: DbScheduleRecord,
    nodes: List<DbNodeOption>,
    busy: Boolean,
    cancelling: Boolean,
    onCancel: () -> Unit
) {
    fun nodeName(id: String?): String =
        if (id == null) "Unassigned" else nodes.firstOrNull { it.id == id }?.name ?: id

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 11.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                schedule.dbNames.joinToString(", ").ifBlank { "${schedule.dbIds.size} DB(s)" },
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(end = 10.dp)
            )
            StatusPill(schedule.status.uppercase(), dbStatusColor(schedule.status))
        }
        Spacer(Modifier.height(5.dp))
        Text(
            "${nodeName(schedule.fromNodeId)}  ->  ${nodeName(schedule.toNodeId)}",
            style = MaterialTheme.typography.bodySmall
        )
        Text(
            "Runs ${DbRegistryContract.formatLocalTime(schedule.runAt)}",
            style = MaterialTheme.typography.bodySmall,
            color = RrColors.Info
        )
        if (!schedule.result.isNullOrBlank()) {
            Text(
                "Result: ${schedule.result}",
                style = MaterialTheme.typography.bodySmall,
                color = RrColors.Success
            )
        }
        if (!schedule.error.isNullOrBlank()) {
            Text(
                "Error: ${schedule.error}",
                style = MaterialTheme.typography.bodySmall,
                color = RrColors.Danger
            )
        }
        if (schedule.status.equals("pending", ignoreCase = true) ||
            schedule.status.equals("scheduled", ignoreCase = true)
        ) {
            Spacer(Modifier.height(9.dp))
            RRButtonSecondary(
                if (cancelling) "Cancelling..." else "Cancel Schedule",
                contentColor = RrColors.Danger,
                enabled = !busy,
                loading = cancelling,
                onClick = onCancel,
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}
