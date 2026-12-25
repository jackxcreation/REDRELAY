package com.redrelay.android.ui.screens

import android.content.Context
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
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
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.AdminPanelSettings
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.CloudQueue
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Speed
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.gson.GsonBuilder
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.SecureWindowEffect
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChartPanel
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConnectionState
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRLogEntry
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMorphText
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrPullToRefresh
import com.redrelay.android.ui.design.RrResultReveal
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.state.RedRelayUiState
import com.redrelay.android.ui.state.RedRelayViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun OverviewScreen(
    uiState: RedRelayUiState,
    vm: RedRelayViewModel,
    onOpenFleet: () -> Unit,
    onOpenLocalNode: () -> Unit,
    onOpenRedis: () -> Unit,
    onOpenBackups: () -> Unit,
    onOpenAlerts: () -> Unit,
    onOpenProfile: () -> Unit,
    onOpenLogin: () -> Unit,
    onOpenGuides: () -> Unit = {},
    onOpenPerf: () -> Unit = {},
    onOpenLogs: () -> Unit = {},
    onOpenSettings: () -> Unit = {},
    onOpenRender: () -> Unit = {},
    onOpenGithub: () -> Unit = {},
    onOpenTokens: () -> Unit = {},
    onOpenDbSwitch: () -> Unit = {},
    onOpenAdminVault: () -> Unit = {}
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }
    val localRt by RedRelayForegroundService.runtimeState.collectAsState()
    val localUplink by app.hubUplink.status.collectAsState()
    val localAuditLogs by app.auditLogger.logsFlow.collectAsState()

    val activeNode = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()
    val onlineCount = uiState.nodes.count { it.online }
    val openAlerts = uiState.nodes.sumOf { it.openAlerts }

    var actionResult by remember { mutableStateOf<String?>(null) }
    var actionErr by remember { mutableStateOf<String?>(null) }
    var busyAction by remember { mutableStateOf(false) }
    var pingActionState by remember { mutableStateOf(RrActionState.IDLE) }
    var doctorActionState by remember { mutableStateOf(RrActionState.IDLE) }
    var doctorChecks by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var doctorScore by remember { mutableStateOf<Int?>(null) }
    var showUriAndKvSheet by remember { mutableStateOf(false) }
    var showNodeSwitcher by remember { mutableStateOf(false) }
    var showToolsSheet by remember { mutableStateOf(false) }
    var showLinkWizard by remember { mutableStateOf(false) }
    var showLiveSwitchWizard by remember { mutableStateOf(false) }
    var showSnippetsSheet by remember { mutableStateOf(false) }
    var generatedUri by remember { mutableStateOf<String?>(null) }
    var kvDb by remember { mutableIntStateOf(0) }
    var kvKey by remember { mutableStateOf("hello:redrelay") }
    var kvVal by remember { mutableStateOf("{\"status\":\"live\"}") }
    var kvTtl by remember { mutableStateOf("300") }
    var kvOut by remember { mutableStateOf<String?>(null) }
    var chartMetric by remember { mutableStateOf("ops") } // ops | rtt

    // Overview persisted preferences + scratchpad
    val ovPrefs = uiState.overviewData?.get("prefs") as? Map<*, *>
    var expMode by remember(ovPrefs) { mutableStateOf(ovPrefs?.get("experienceMode")?.toString() ?: "hybrid") }
    var autoSyncSec by remember(ovPrefs) { mutableIntStateOf((ovPrefs?.get("autoSyncSec") as? Number)?.toInt() ?: 0) }
    var pinnedNote by remember(ovPrefs) { mutableStateOf(ovPrefs?.get("pinnedNote")?.toString().orEmpty()) }
    var benchType by remember { mutableStateOf("PING") }
    var benchOps by remember { mutableIntStateOf(100) }
    var benchResultText by remember { mutableStateOf<String?>(null) }

    val saveExport = rememberExportSaver(
        onSaved = { actionResult = it },
        onError = { actionErr = it }
    )

    LaunchedEffect(uiState.authenticated, autoSyncSec, activeNode?.nodeId) {
        if (!uiState.authenticated || autoSyncSec <= 0) return@LaunchedEffect
        while (true) {
            delay(autoSyncSec * 1000L)
            vm.refreshFleetAndOverview()
        }
    }

    // Staggered card reveal plays on first load only; after it settles,
    // scrolling or returning to the tab shows sections instantly.
    var firstLoadRevealed by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        if (!firstLoadRevealed) {
            delay(750)
            firstLoadRevealed = true
        }
    }
    val revealFirstLoad = !firstLoadRevealed

    if (showLinkWizard) {
        LinkDeviceWizardSheet(
            app = app,
            onPaired = { vm.refreshFleetAndOverview() },
            onDismiss = { showLinkWizard = false }
        )
    }
    if (showLiveSwitchWizard) {
        LiveSwitchWizardSheet(
            app = app,
            uiState = uiState,
            initialSourceNodeId = activeNode?.nodeId,
            onSwitched = { tid ->
                vm.refreshFleetAndOverview()
                if (!tid.isNullOrBlank()) vm.selectNode(tid)
            },
            onDismiss = { showLiveSwitchWizard = false }
        )
    }
    if (showSnippetsSheet && activeNode != null) {
        SdkSnippetsAndRecipesSheet(
            hubBaseUrl = uiState.config.hubUrl,
            nodeId = activeNode.nodeId,
            dbIndex = kvDb,
            tokenOrUriHint = generatedUri ?: "",
            onDismiss = { showSnippetsSheet = false }
        )
    }

    // Contextual Quick URI + Multi-Op KV Sandbox Sheet (SET / GET / INCR / DEL + TTL)
    if (showUriAndKvSheet && activeNode != null) {
        RRBottomSheet(
            title = "Connection URI & Quick KV Sandbox",
            subtitle = "Active node: ${activeNode.nodeName}",
            onDismiss = { showUriAndKvSheet = false }
        ) {
            if (!generatedUri.isNullOrBlank()) {
                SecureWindowEffect()
                Text("Generated REDRELAY_URI (copy once):", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                Text(generatedUri!!, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary(
                        text = "Copy URI",
                        icon = Icons.Outlined.ContentCopy,
                        containerColor = RrColors.Success,
                        onClick = {
                            SecureClipboard.copySensitive(context, "REDRELAY_URI", generatedUri!!)
                            actionResult = "Copied REDRELAY_URI (clipboard auto-clears in 60s)"
                        },
                        modifier = Modifier.weight(1f)
                    )
                    RRButtonSecondary("Code Snippets", onClick = { showUriAndKvSheet = false; showSnippetsSheet = true })
                }
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary(
                        text = "Generate REDRELAY_URI",
                        onClick = {
                            scope.launch {
                                runCatching { app.hubApi.quickUri(activeNode.nodeId, kvDb, "android_quick") }
                                    .onSuccess { generatedUri = it["envLine"]?.toString() ?: it["connectionUri"]?.toString() }
                                    .onFailure { actionErr = it.message }
                            }
                        },
                        modifier = Modifier.weight(1f)
                    )
                    RRButtonSecondary("Snippets", onClick = { showUriAndKvSheet = false; showSnippetsSheet = true })
                }
            }
            RRDivider()
            Text("Mini Redis Sandbox (SET / GET / INCR / DEL)", style = MaterialTheme.typography.titleSmall)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(kvDb.toString(), { kvDb = it.toIntOrNull()?.coerceIn(0, 31) ?: 0 }, "DB (0–31)", modifier = Modifier.weight(0.32f))
                RRTextInput(kvTtl, { kvTtl = it.filter { c -> c.isDigit() } }, "TTL (s)", modifier = Modifier.weight(0.32f))
                RRTextInput(kvKey, { kvKey = it }, "Key", modifier = Modifier.weight(0.36f))
            }
            RRTextInput(kvVal, { kvVal = it }, "Value", singleLine = false)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                listOf("SET" to RrColors.Crimson, "GET" to RrColors.Info, "INCR" to RrColors.Success, "DEL" to RrColors.Danger).forEach { (op, col) ->
                    RRButtonPrimary(
                        text = op,
                        containerColor = col,
                        onClick = {
                            scope.launch {
                                runCatching {
                                    app.hubApi.quickKv(
                                        nodeId = activeNode.nodeId,
                                        db = kvDb,
                                        key = kvKey.trim(),
                                        value = if (op == "SET") kvVal else null,
                                        op = op,
                                        ttl = kvTtl.toLongOrNull()
                                    )
                                }.onSuccess { res ->
                                    kvOut = "$op $kvKey -> ${res["result"]} (${res["rttMs"] ?: "--"} ms)"
                                    actionResult = kvOut
                                }.onFailure { actionErr = it.message }
                            }
                        },
                        modifier = Modifier.weight(1f)
                    )
                }
            }
            if (kvOut != null) {
                Text(kvOut!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
            }
        }
    }

    // Node Switcher Bottom Sheet (Instagram-style header dropdown)
    if (showNodeSwitcher && uiState.nodes.isNotEmpty()) {
        RRBottomSheet(
            title = "Switch Active Node",
            subtitle = "${uiState.nodes.size} linked nodes in workspace",
            onDismiss = { showNodeSwitcher = false }
        ) {
            RRGroupedList(horizontalPadding = 0.dp) {
                uiState.nodes.forEachIndexed { idx, node ->
                    if (idx > 0) RRDivider()
                    val isSelected = node.nodeId == activeNode?.nodeId
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 56.dp)
                            .background(if (isSelected) RrColors.CrimsonDim.copy(alpha = 0.45f) else Color.Transparent)
                            .clickable {
                                vm.selectNode(node.nodeId)
                                showNodeSwitcher = false
                            }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(if (node.online) RrColors.Success else RrColors.TextTertiary)
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = node.nodeName,
                                style = MaterialTheme.typography.titleSmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = "${node.opsPerSec} ops/s • ${node.ewmaRttMs?.let { "${"%.1f".format(it)} ms" } ?: "No RTT"}",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextTertiary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        StatusPill(node.runtimeType.uppercase(), if (node.online) RrColors.Info else RrColors.TextTertiary)
                        if (isSelected) {
                            Icon(Icons.Outlined.Check, contentDescription = "Selected", tint = RrColors.CrimsonBright, modifier = Modifier.size(18.dp))
                        }
                    }
                }
            }
        }
    }

    // Quick Tools & Workspace Sheet (Progressive Disclosure)
    if (showToolsSheet && activeNode != null) {
        RRBottomSheet(
            title = "Quick Tools",
            subtitle = activeNode.nodeName,
            onDismiss = { showToolsSheet = false }
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("Open Redis", onClick = { showToolsSheet = false; onOpenRedis() }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Backups", onClick = { showToolsSheet = false; onOpenBackups() }, modifier = Modifier.weight(1f))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonSecondary("Run Doctor", enabled = !busyAction, actionState = doctorActionState, onClick = {
                    showToolsSheet = false
                    busyAction = true; actionErr = null
                    doctorActionState = RrActionState.LOADING
                    scope.launch {
                        runCatching { app.hubApi.runDoctor(activeNode.nodeId) }
                            .onSuccess { res ->
                                doctorScore = (res["score"] as? Number)?.toInt()
                                @Suppress("UNCHECKED_CAST")
                                doctorChecks = (res["checks"] as? List<Map<*, *>>).orEmpty()
                                doctorActionState = RrActionState.SUCCESS
                            }
                            .onFailure {
                                actionErr = it.message
                                doctorActionState = RrActionState.FAILURE
                            }
                        busyAction = false
                        delay(1500)
                        if (doctorActionState != RrActionState.LOADING) doctorActionState = RrActionState.IDLE
                    }
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Quick URI", icon = Icons.Outlined.Link, onClick = { showToolsSheet = false; showUriAndKvSheet = true }, modifier = Modifier.weight(1f))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonSecondary("BGSAVE", enabled = !busyAction, onClick = {
                    busyAction = true; actionErr = null
                    scope.launch {
                        runCatching { app.hubApi.nodeAdminOp(activeNode.nodeId, "bgsave") }
                            .onSuccess { actionResult = "Triggered BGSAVE on ${activeNode.nodeName}" }
                            .onFailure { actionErr = it.message }
                        busyAction = false
                    }
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("+ Link Device", onClick = { showToolsSheet = false; showLinkWizard = true }, modifier = Modifier.weight(1f))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (uiState.nodes.size >= 2) {
                    RRButtonSecondary("Live Switch", onClick = { showToolsSheet = false; showLiveSwitchWizard = true }, modifier = Modifier.weight(1f))
                }
                RRButtonSecondary("Export JSON", icon = Icons.Outlined.Download, onClick = {
                    scope.launch {
                        runCatching { app.hubApi.exportOverviewReport() }
                            .onSuccess { res ->
                                val fname = res["filename"]?.toString() ?: "redrelay-overview.json"
                                saveExport(fname, prettyGson.toJson(res["report"] ?: res))
                            }
                            .onFailure { actionErr = it.message }
                    }
                }, modifier = Modifier.weight(1f))
            }

            @Suppress("UNCHECKED_CAST")
            val dbsStrip = (uiState.overviewData?.get("dbs") as? List<Map<*, *>>).orEmpty()
            if (dbsStrip.isNotEmpty()) {
                RRDivider()
                Text("32-DB Keyspace", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    items(dbsStrip, key = { (it["db"] as? Number)?.toInt() ?: 0 }) { d ->
                        val dbIdx = (d["db"] as? Number)?.toInt() ?: 0
                        val keysCnt = (d["keys"] as? Number)?.toLong() ?: 0L
                        val lbl = if (keysCnt > 0) "DB$dbIdx ($keysCnt)" else "DB$dbIdx"
                        RRChip(lbl, keysCnt > 0, {
                            showToolsSheet = false
                            vm.requestOpenRedisDb(dbIdx)
                            onOpenRedis()
                        }, if (keysCnt > 0) RrColors.Success else RrColors.TextTertiary)
                    }
                }
            }

            RRDivider()
            Text("Redis Benchmark", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                RRChip("PING", benchType == "PING", { benchType = "PING" }, RrColors.Info)
                RRChip("SET + GET", benchType == "SETGET", { benchType = "SETGET" }, RrColors.Success)
                listOf(50, 100, 250).forEach { ops ->
                    RRChip("${ops}x", benchOps == ops, { benchOps = ops }, RrColors.Purple)
                }
            }
            RRButtonSecondary("Run Benchmark", enabled = !busyAction, onClick = {
                busyAction = true; actionErr = null
                scope.launch {
                    runCatching {
                        app.hubApi.nodeAdminOp(activeNode.nodeId, "benchmark", mapOf("db" to 0, "opType" to benchType, "ops" to benchOps))
                    }.onSuccess { res ->
                        val d = res["data"] as? Map<*, *> ?: res
                        benchResultText = "${d["opType"] ?: benchType} ${d["ops"] ?: benchOps}x: ${d["opsPerSec"] ?: "--"} ops/s • avg ${d["avgMs"] ?: "--"}ms • P95 ${d["p95Ms"] ?: "--"}ms"
                    }.onFailure { actionErr = it.message }
                    busyAction = false
                }
            }, modifier = Modifier.fillMaxWidth())
            if (benchResultText != null) {
                Text(benchResultText!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
            }

            RRDivider()
            Text("Console Mode & Auto-Sync", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            RRSegmentedControl(
                options = listOf("beginner" to "Beginner", "hybrid" to "Hybrid", "pro" to "Pro Ops"),
                selected = expMode,
                onSelect = { mode ->
                    expMode = mode
                    scope.launch { runCatching { app.hubApi.saveOverviewPrefs(mapOf("experienceMode" to mode)) } }
                }
            )
            RRFilterBar(
                options = listOf(0 to "Sync Off", 5 to "Live 5s", 10 to "Live 10s", 30 to "Live 30s")
                    .map { FilterChipOption(it.first.toString(), it.second, RrColors.Info) },
                selected = autoSyncSec.toString(),
                onSelect = { secStr ->
                    val sec = secStr.toIntOrNull() ?: 0
                    autoSyncSec = sec
                    scope.launch { runCatching { app.hubApi.saveOverviewPrefs(mapOf("autoSyncSec" to sec)) } }
                }
            )

            RRDivider()
            Text("Ops Scratchpad", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
            RRTextInput(pinnedNote, { pinnedNote = it }, "Maintenance notes, key prefixes, or incident URLs...", singleLine = false)
            RRButtonSecondary("Save Note", onClick = {
                scope.launch {
                    runCatching { app.hubApi.saveOverviewPrefs(mapOf("pinnedNote" to pinnedNote)) }
                        .onSuccess { actionResult = "Saved Ops scratchpad note" }
                        .onFailure { actionErr = it.message }
                }
            }, modifier = Modifier.fillMaxWidth())
        }
    }

    val hubConnState = when {
        !uiState.authenticated -> RRConnectionState.DISCONNECTED
        uiState.hubHealthy == true -> RRConnectionState.CONNECTED
        uiState.hubHealthy == false -> RRConnectionState.ERROR
        else -> RRConnectionState.CONNECTING
    }
    val listState = rememberLazyListState()
    val isScrolled = listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = activeNode?.nodeName ?: "Overview",
            subtitle = if (uiState.authenticated) "@${uiState.user?.username ?: "workspace"}" else "Offline Local Mode",
            connectionState = hubConnState,
            connectionLabel = "",
            openAlertsCount = openAlerts,
            onTitleClick = if (uiState.nodes.isNotEmpty()) ({ showNodeSwitcher = true }) else null,
            showTitleDropdown = uiState.nodes.isNotEmpty(),
            elevatedOnScroll = isScrolled,
            onAlertsClick = if (uiState.authenticated) onOpenAlerts else null,
            onProfileClick = onOpenProfile,
            trailingActions = {
                if (activeNode != null) {
                    IconButton(onClick = { showToolsSheet = true }) {
                        Icon(Icons.Outlined.Tune, contentDescription = "Quick Tools", tint = RrColors.TextPrimary)
                    }
                }
                if (uiState.user?.isAdmin == true) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(RrColors.CrimsonDim)
                            .border(1.dp, RrColors.Crimson.copy(alpha = 0.55f), CircleShape)
                            .clickable(onClick = onOpenAdminVault)
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Icon(Icons.Outlined.AdminPanelSettings, contentDescription = "Admin", tint = RrColors.CrimsonBright, modifier = Modifier.size(14.dp))
                        Text("Admin", style = MaterialTheme.typography.labelSmall, color = RrColors.CrimsonBright)
                    }
                }
            }
        )

        RrPullToRefresh(
            isRefreshing = uiState.loadingNodes,
            onRefresh = { vm.refreshFleetAndOverview() },
            enabled = uiState.authenticated,
            modifier = Modifier.fillMaxSize()
        ) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            if (actionErr != null) {
                item { RRAlertBanner(actionErr!!, AlertBannerSeverity.DANGER, onDismiss = { actionErr = null }) }
            }
            if (actionResult != null) {
                item { RRAlertBanner(actionResult!!, AlertBannerSeverity.SUCCESS, onDismiss = { actionResult = null }) }
            }

            // Platform Announcement & Maintenance Banner (/api/public/announcement)
            val annMap = uiState.announcement?.get("announcement") as? Map<*, *>
            val maintMap = uiState.announcement?.get("maintenance") as? Map<*, *>
            if (maintMap?.get("active") == true) {
                item {
                    RRAlertBanner(
                        message = "Hub Maintenance: ${maintMap["message"] ?: "Scheduled maintenance active"}",
                        severity = AlertBannerSeverity.WARNING
                    )
                }
            }
            val annUpdatedAt = annMap?.get("updatedAt")?.toString().orEmpty()
            if (annMap?.get("active") == true && uiState.announcementDismissedAt != annUpdatedAt) {
                val lvl = annMap["level"]?.toString()?.lowercase().orEmpty()
                val sev = when {
                    lvl.contains("err") || lvl.contains("crit") -> AlertBannerSeverity.DANGER
                    lvl.contains("warn") -> AlertBannerSeverity.WARNING
                    else -> AlertBannerSeverity.INFO
                }
                item {
                    RRAlertBanner(
                        message = annMap["message"]?.toString().orEmpty(),
                        severity = sev,
                        onDismiss = if (annMap["dismissible"] != false) ({ vm.dismissAnnouncement(annUpdatedAt) }) else null
                    )
                }
            }

            // 1. Focal Hero Status Card
            item {
                StaggeredEntrance(index = 0, animate = revealFirstLoad) {
                RRElevatedPanel {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = activeNode?.nodeName ?: if (uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) "Local Android Edge" else "Central Hub",
                                style = MaterialTheme.typography.titleLarge,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = if (activeNode != null) "${activeNode.runtimeType.uppercase()} • ${activeNode.totalKeys} keys" else "System infrastructure overview",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        StatusPill(
                            label = when {
                                activeNode?.online == true -> "ONLINE"
                                uiState.hubHealthy == true -> "HUB LIVE"
                                else -> "OFFLINE"
                            },
                            color = when {
                                activeNode?.online == true || uiState.hubHealthy == true -> RrColors.Success
                                else -> RrColors.Warning
                            }
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        HealthColumn(
                            label = "Central Hub",
                            status = if (uiState.hubHealthy == true) "Online" else "Unavailable",
                            accent = if (uiState.hubHealthy == true) RrColors.Success else RrColors.Warning,
                            modifier = Modifier.weight(1f)
                        )
                        HealthColumn(
                            label = "Fleet",
                            status = if (uiState.authenticated) "$onlineCount/${uiState.nodes.size} online" else "Signed out",
                            accent = if (onlineCount > 0) RrColors.Success else RrColors.TextSecondary,
                            modifier = Modifier.weight(1f).clickable(onClick = onOpenFleet)
                        )
                        HealthColumn(
                            label = "Local Phone",
                            status = when {
                                uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY -> "Controller"
                                localRt.running -> "Redis Live"
                                else -> "Stopped"
                            },
                            accent = when {
                                uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY -> RrColors.Info
                                localRt.running -> RrColors.Success
                                else -> RrColors.TextSecondary
                            },
                            modifier = Modifier.weight(1f).clickable(onClick = onOpenLocalNode)
                        )
                    }
                    Spacer(Modifier.height(16.dp))
                    val hasCloudNode = uiState.nodes.any {
                        val rt = it.runtimeType.lowercase()
                        rt.contains("render") || rt.contains("github")
                    }
                    when {
                        uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER && !localRt.running -> RRButtonPrimary(
                            text = "Start Phone Redis",
                            containerColor = RrColors.Success,
                            onClick = { vm.startLocalNode() },
                            modifier = Modifier.fillMaxWidth()
                        )
                        uiState.authenticated && !hasCloudNode -> RRButtonPrimary(
                            text = "+ Add Render / GitHub Node",
                            onClick = onOpenRender,
                            modifier = Modifier.fillMaxWidth()
                        )
                        uiState.authenticated && activeNode != null -> RRButtonPrimary(
                            text = "Quick Connect URI",
                            icon = Icons.Outlined.Link,
                            onClick = { showUriAndKvSheet = true },
                            modifier = Modifier.fillMaxWidth()
                        )
                        else -> RRButtonPrimary(
                            text = "Open Local Node",
                            onClick = onOpenLocalNode,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    if (localUplink.connected && uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = "Uplink live • ${uiState.config.hubUrl} (${localRt.redisBackend})",
                            style = MaterialTheme.typography.bodySmall,
                            color = RrColors.Info,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                }
            }

            if (!uiState.authenticated) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.CloudOff,
                        title = "Sign In for Remote Infrastructure",
                        message = "You are in local offline access mode. Sign in to view fleet nodes, remote Redis benchmarks, alerts, and backups.",
                        actionLabel = "Sign In to Central Hub",
                        onAction = onOpenLogin
                    )
                }
            } else if (uiState.loadingNodes && uiState.nodes.isEmpty()) {
                item { RRLoadingSkeleton(lines = 4) }
            } else if (uiState.nodes.isEmpty()) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.CloudOff,
                        title = "No Fleet Nodes Linked",
                        message = "Pair this phone from the Local tab or connect a PC, Render, or GitHub node.",
                        actionLabel = if (uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) "Setup Local Node" else "Open Fleet",
                        onAction = if (uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) onOpenLocalNode else onOpenFleet
                    )
                }
            } else {
                // 2. 2x2 Visual Bento KPI Grid (Top 4 most vital KPIs)
                item {
                    val totalNodes = uiState.nodes.size
                    val fleetProgress = if (totalNodes > 0) onlineCount.toFloat() / totalNodes.toFloat() else 0f
                    Column(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            StaggeredEntrance(index = 1, modifier = Modifier.weight(1f), animate = revealFirstLoad) {
                                RRMetricTile(
                                    label = "Fleet Online",
                                    value = "$onlineCount / $totalNodes",
                                    detail = if (onlineCount > 0) "Active nodes" else "No nodes online",
                                    accent = if (onlineCount > 0) RrColors.Success else RrColors.TextSecondary,
                                    icon = Icons.Outlined.Dns,
                                    progressFraction = fleetProgress,
                                    onClick = onOpenFleet,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                            StaggeredEntrance(index = 2, modifier = Modifier.weight(1f), animate = revealFirstLoad) {
                                RRMetricTile(
                                    label = "Ops / sec",
                                    value = "${activeNode?.opsPerSec ?: "--"}",
                                    detail = activeNode?.let { "Hit ${"%.1f".format(it.hitRate)}%" } ?: "Throughput",
                                    accent = RrColors.Success,
                                    icon = Icons.Outlined.Speed,
                                    progressFraction = ((activeNode?.hitRate ?: 35.0) / 100.0).toFloat(),
                                    onClick = onOpenPerf,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            StaggeredEntrance(index = 3, modifier = Modifier.weight(1f), animate = revealFirstLoad) {
                                val usedMemBytes = parseHumanMemoryBytes(activeNode?.usedMemHuman)
                                val maxMemBytes = parseHumanMemoryBytes(activeNode?.maxMemHuman)
                                val memRatio = if (usedMemBytes <= 0.0 || maxMemBytes <= 0.0) 0f
                                else (usedMemBytes / maxMemBytes).toFloat().coerceIn(0f, 1f)
                                RRMetricTile(
                                    label = "Redis Memory",
                                    value = activeNode?.usedMemHuman ?: "Unavailable",
                                    detail = "Max ${activeNode?.maxMemHuman ?: "--"}",
                                    accent = RrColors.Info,
                                    icon = Icons.Outlined.Memory,
                                    progressFraction = memRatio,
                                    onClick = onOpenPerf,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                            StaggeredEntrance(index = 4, modifier = Modifier.weight(1f), animate = revealFirstLoad) {
                                RRMetricTile(
                                    label = "Open Alerts",
                                    value = "$openAlerts",
                                    detail = if (openAlerts == 0) "All clear" else "Tap to review",
                                    accent = if (openAlerts > 0) RrColors.Danger else RrColors.Success,
                                    icon = Icons.Outlined.NotificationsActive,
                                    progressFraction = if (openAlerts > 0) 0.85f else 0.15f,
                                    onClick = onOpenAlerts,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }
                }

                // 3. 4x2 Quick Feature Grid (8 instant 1-tap tiles)
                if (activeNode != null) {
                    item {
                        StaggeredEntrance(index = 5, animate = revealFirstLoad) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    QuickDockTile(
                                        label = if (pingActionState == RrActionState.LOADING) "Pinging" else "Ping",
                                        icon = Icons.Outlined.Bolt,
                                        accent = RrColors.Info,
                                        enabled = !busyAction,
                                        onClick = {
                                            busyAction = true; actionErr = null
                                            pingActionState = RrActionState.LOADING
                                            scope.launch {
                                                runCatching { app.hubApi.quickPing(activeNode.nodeId, 0) }
                                                    .onSuccess {
                                                        actionResult = "PONG from ${activeNode.nodeName} in ${it["rttMs"] ?: it["ms"] ?: "--"} ms"
                                                        pingActionState = RrActionState.SUCCESS
                                                        vm.refreshFleetAndOverview()
                                                    }
                                                    .onFailure {
                                                        actionErr = it.message ?: "Hub waking up or node unreachable"
                                                        pingActionState = RrActionState.FAILURE
                                                    }
                                                busyAction = false
                                                delay(1500)
                                                if (pingActionState != RrActionState.LOADING) pingActionState = RrActionState.IDLE
                                            }
                                        },
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "Tokens & Keys",
                                        icon = Icons.Outlined.Key,
                                        accent = RrColors.Crimson,
                                        onClick = onOpenTokens,
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "DB Switch",
                                        icon = Icons.Outlined.SwapHoriz,
                                        accent = RrColors.Success,
                                        onClick = onOpenDbSwitch,
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "Backups",
                                        icon = Icons.Outlined.Backup,
                                        accent = RrColors.Purple,
                                        onClick = onOpenBackups,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    QuickDockTile(
                                        label = "Render",
                                        icon = Icons.Outlined.CloudQueue,
                                        accent = RrColors.Success,
                                        onClick = onOpenRender,
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "GitHub",
                                        icon = Icons.Outlined.Code,
                                        accent = RrColors.Crimson,
                                        onClick = onOpenGithub,
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "Alerts",
                                        icon = Icons.Outlined.NotificationsActive,
                                        accent = RrColors.Warning,
                                        onClick = onOpenAlerts,
                                        modifier = Modifier.weight(1f)
                                    )
                                    QuickDockTile(
                                        label = "Logs & Perf",
                                        icon = Icons.Outlined.Speed,
                                        accent = RrColors.Info,
                                        onClick = onOpenPerf,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                            }
                        }
                    }
                }

                // 4. Clean Live Telemetry Chart (Zero fake N/A range chips)
                item {
                    val chartPoints = if (chartMetric == "ops") uiState.throughputHistory else uiState.rttHistory
                    StaggeredEntrance(index = 6, animate = revealFirstLoad) {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                RRChip("Ops/sec", chartMetric == "ops", { chartMetric = "ops" }, RrColors.Success)
                                RRChip("Latency RTT", chartMetric == "rtt", { chartMetric = "rtt" }, RrColors.Info)
                            }

                            RRChartPanel(
                                title = if (chartMetric == "ops") "Redis Throughput (${activeNode?.nodeName ?: "Node"})" else "Agent Latency",
                                points = chartPoints,
                                unit = if (chartMetric == "ops") "ops/s" else "ms",
                                lineColor = if (chartMetric == "ops") RrColors.Success else RrColors.Info,
                                selectedRange = "Live",
                                availableRanges = emptyList(),
                                unavailableMessage = "Waiting for at least 2 live telemetry samples."
                            )
                        }
                    }
                }

                if (doctorChecks.isNotEmpty()) {
                    item {
                        RrResultReveal(resultKey = doctorScore to doctorChecks.size) {
                            Column {
                                RRFlatSection(
                                    title = "Connection Doctor",
                                    subtitle = "Diagnostic score: ${doctorScore ?: 0}%"
                                ) { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    doctorChecks.forEachIndexed { i, chk ->
                                        if (i > 0) RRDivider()
                                        val fixTab = chk["fixTab"]?.toString() ?: chk["target"]?.toString()
                                        Row(
                                            modifier = Modifier.fillMaxWidth().clickable(enabled = !fixTab.isNullOrBlank() && chk["ok"] != true) {
                                                when (fixTab) {
                                                    "backups" -> onOpenBackups()
                                                    "alerts" -> onOpenAlerts()
                                                    "devices" -> onOpenFleet()
                                                    "perf" -> onOpenPerf()
                                                    "logs" -> onOpenLogs()
                                                    "settings" -> onOpenSettings()
                                                    else -> onOpenRedis()
                                                }
                                            },
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            KeyValueRow(
                                                label = chk["label"]?.toString().orEmpty(),
                                                value = chk["detail"]?.toString().orEmpty(),
                                                valueColor = if (chk["ok"] == true) RrColors.Success else RrColors.Warning
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 5. Compact Recent Activity Preview (max 3 rows + "See all")
            item {
                @Suppress("UNCHECKED_CAST")
                val hubAudits = (uiState.overviewData?.get("recentAudits") as? List<Map<*, *>>).orEmpty()
                StaggeredEntrance(index = 7, animate = revealFirstLoad) {
                Column {
                RRFlatSection(
                    title = "Recent Activity",
                    action = {
                        Text(
                            text = "See all",
                            style = MaterialTheme.typography.labelLarge,
                            color = RrColors.Info,
                            modifier = Modifier
                                .clip(RrShapes.small)
                                .clickable(onClick = onOpenLogs)
                                .padding(horizontal = 8.dp, vertical = 4.dp)
                        )
                    }
                ) {
                    Spacer(Modifier.height(0.dp))
                }
                when {
                    hubAudits.isNotEmpty() -> {
                        RRGroupedList {
                            hubAudits.take(3).forEachIndexed { idx, row ->
                                if (idx > 0) RRDivider()
                                RRLogEntry(
                                    timestamp = row["timestamp"]?.toString()?.take(19)?.replace("T", " ") ?: "",
                                    badge = row["category"]?.toString() ?: "HUB",
                                    message = row["message"]?.toString().orEmpty(),
                                    meta = row["actor"]?.toString(),
                                    accent = RrColors.Info
                                )
                            }
                        }
                    }
                    localAuditLogs.isNotEmpty() -> {
                        RRGroupedList {
                            localAuditLogs.take(3).forEachIndexed { idx, line ->
                                if (idx > 0) RRDivider()
                                RRLogEntry(
                                    timestamp = "",
                                    badge = "LOCAL",
                                    message = line,
                                    accent = RrColors.Success
                                )
                            }
                        }
                    }
                    else -> {
                        RRAlertBanner("No recent activity recorded yet.", AlertBannerSeverity.INFO)
                    }
                }
                }
                }
            }
        }
        }
    }
}

@Composable
private fun QuickDockTile(
    label: String,
    icon: ImageVector,
    accent: Color,
    enabled: Boolean = true,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (enabled && pressed) 0.96f else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "quickDockScale"
    )
    Column(
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .heightIn(min = 76.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(RrColors.GlassBg)
            .border(1.dp, RrColors.GlassBorder, RoundedCornerShape(16.dp))
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(vertical = 12.dp, horizontal = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(RoundedCornerShape(11.dp))
                .background(accent.copy(alpha = 0.16f)),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = icon,
                contentDescription = label,
                tint = if (enabled) accent else RrColors.TextTertiary,
                modifier = Modifier.size(19.dp)
            )
        }
        Spacer(Modifier.height(6.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (enabled) RrColors.TextPrimary else RrColors.TextTertiary,
            textAlign = TextAlign.Center,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
private fun HealthColumn(
    label: String,
    status: String,
    accent: androidx.compose.ui.graphics.Color,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val animAccent by animateColorAsState(
        targetValue = accent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "healthAccent"
    )
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = RrColors.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        RrMorphText(status, style = MaterialTheme.typography.titleSmall, color = animAccent, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

internal fun parseHumanMemoryBytes(raw: String?): Double {
    val clean = raw?.trim().orEmpty()
    if (clean.isBlank() || clean == "--" || clean.equals("unavailable", ignoreCase = true)) return 0.0
    val m = Regex("^([0-9]+(?:\\.[0-9]+)?)\\s*([a-zA-Z]*)$").find(clean) ?: return 0.0
    val num = m.groupValues[1].toDoubleOrNull() ?: return 0.0
    val unit = m.groupValues[2].lowercase()
    val mult = when {
        unit.startsWith("g") -> 1024.0 * 1024.0 * 1024.0
        unit.startsWith("m") -> 1024.0 * 1024.0
        unit.startsWith("k") -> 1024.0
        else -> 1.0
    }
    return num * mult
}
