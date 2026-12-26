package com.redrelay.android.ui.screens

import android.content.Context
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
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
import androidx.compose.material.icons.outlined.Add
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
import androidx.compose.runtime.derivedStateOf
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
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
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
import com.redrelay.android.ui.design.LiveChartSeries
import com.redrelay.android.ui.design.RrAnimatedGaugeRing
import com.redrelay.android.ui.design.RrLatencyPathVisualizer
import com.redrelay.android.ui.design.RrLivePulsePill
import com.redrelay.android.ui.design.RrActivityTimelineItem
import com.redrelay.android.ui.design.RrHubActivityTimelineItem
import com.redrelay.android.ui.design.RrLiveTrafficPulseBar
import com.redrelay.android.ui.design.RrMultiSeriesLiveChart
import com.redrelay.android.ui.design.parseAuditActivityLine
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

    // Live realtime polling is driven by RedRelayViewModel (foreground-aware, zero-flicker).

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
            val activeLiveSec = if (uiState.liveStreamEnabled) uiState.liveIntervalSec else 0
            RRFilterBar(
                options = listOf(0 to "Paused", 3 to "Live 3s", 4 to "Live 4s", 10 to "Live 10s", 30 to "Live 30s")
                    .map { FilterChipOption(it.first.toString(), it.second, RrColors.Info) },
                selected = activeLiveSec.toString(),
                onSelect = { secStr ->
                    val sec = secStr.toIntOrNull() ?: 0
                    autoSyncSec = sec
                    vm.setLiveIntervalSec(sec)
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
    val isScrolled by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        val profileInit = remember(uiState.user) {
            val base = uiState.user?.displayName?.takeIf { it.isNotBlank() } ?: uiState.user?.username.orEmpty()
            base.split(" ", "_", "-").filter { it.isNotBlank() }.take(2).joinToString("") { it.first().uppercase() }.ifBlank { null }
        }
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
            profileInitials = profileInit,
            profileAvatarStyle = uiState.user?.avatarStyle ?: "crimson",
            trailingActions = {
                if (activeNode != null) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(RrColors.GlassBg)
                            .border(1.dp, RrColors.GlassBorder, CircleShape)
                            .clickable { showToolsSheet = true },
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Outlined.Tune, contentDescription = "Quick Tools", tint = RrColors.TextPrimary, modifier = Modifier.size(18.dp))
                    }
                }
                if (uiState.user?.isAdmin == true) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(RrColors.CrimsonDim)
                            .border(1.dp, RrColors.Crimson.copy(alpha = 0.58f), CircleShape)
                            .clickable(onClick = onOpenAdminVault),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(Icons.Outlined.AdminPanelSettings, contentDescription = "Admin Vault", tint = RrColors.CrimsonBright, modifier = Modifier.size(18.dp))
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
                            val rttSuffix = activeNode?.ewmaRttMs?.let { " · ${"%.1f".format(it)} ms" }.orEmpty()
                            Text(
                                text = if (activeNode != null) "${activeNode.runtimeType.uppercase()} · ${activeNode.totalKeys} keys$rttSuffix" else "System infrastructure overview",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextSecondary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (uiState.authenticated) {
                            val liveSyncing by vm.liveSyncInFlightFlow.collectAsState()
                            RrLivePulsePill(
                                isLive = uiState.liveStreamEnabled,
                                isSyncing = liveSyncing,
                                lastSyncedAtMs = uiState.lastSyncedAtMs,
                                onToggle = { vm.toggleLiveStream() }
                            )
                        } else {
                            StatusPill(
                                label = if (uiState.hubHealthy == true) "HUB LIVE" else "OFFLINE",
                                color = if (uiState.hubHealthy == true) RrColors.Success else RrColors.Warning
                            )
                        }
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
                    val lbLive by vm.localLiveTelemetryFlow.collectAsState()
                    val lb = if (lbLive.sampleCount > 0) lbLive else uiState.localLiveTelemetry
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        RrMultiSeriesLiveChart(
                            title = "Local Edge Redis Live Throughput",
                            subtitle = "Ops/s, Write In & Read Out (live 2.5s)",
                            series = listOf(
                                LiveChartSeries("Ops", RrColors.Success, lb.opsSeries, "ops/s", lb.latestOpsPerSec),
                                LiveChartSeries("Write", RrColors.Crimson, lb.writeInSeries, "/s", lb.latestWriteInPerSec),
                                LiveChartSeries("Read", RrColors.Info, lb.readOutSeries, "/s", lb.latestReadOutPerSec)
                            ),
                            unit = "ops/s",
                            isLive = localRt.running
                        )
                        RrLiveTrafficPulseBar(
                            writeInPerSec = lb.latestWriteInPerSec,
                            readOutPerSec = lb.latestReadOutPerSec,
                            totalWrites = lb.totalWrites,
                            totalReads = lb.totalReads,
                            downKbps = lb.latestDownKbps,
                            upKbps = lb.latestUpKbps,
                            isLive = localRt.running
                        )
                    }
                }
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
                                val lt = uiState.liveTelemetry
                                val syncedOps = if (lt.sampleCount > 0) lt.latestOpsPerSec.toLong() else (activeNode?.opsPerSec ?: 0L)
                                val syncedHit = if (lt.sampleCount > 0) lt.latestCacheHitPct.toDouble() else (activeNode?.hitRate ?: 100.0)
                                RRMetricTile(
                                    label = "Ops / sec",
                                    value = if (activeNode != null) "$syncedOps" else "--",
                                    detail = if (activeNode != null) "Hit ${"%.1f".format(syncedHit)}%" else "Throughput",
                                    accent = RrColors.Success,
                                    icon = Icons.Outlined.Speed,
                                    progressFraction = (syncedHit / 100.0).toFloat().coerceIn(0.05f, 1f),
                                    onClick = onOpenPerf,
                                    pulseHighlight = syncedOps > 0L,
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
                                    pulseHighlight = openAlerts > 0,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }
                }

                // 3. Clean 4-Action Command Strip (Render/GitHub live in Fleet; DB Switch lives in Redis)
                if (activeNode != null) {
                    item {
                        StaggeredEntrance(index = 5, animate = revealFirstLoad) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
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
                                                    vm.refreshFleetAndOverview(silent = true)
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
                                    label = "URI & KV",
                                    icon = Icons.Outlined.Link,
                                    accent = RrColors.Success,
                                    onClick = { showUriAndKvSheet = true },
                                    modifier = Modifier.weight(1f)
                                )
                                QuickDockTile(
                                    label = if (doctorActionState == RrActionState.LOADING) "Checking" else "Doctor",
                                    icon = Icons.Outlined.Speed,
                                    accent = RrColors.Warning,
                                    enabled = !busyAction,
                                    onClick = {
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
                                    },
                                    modifier = Modifier.weight(1f)
                                )
                                QuickDockTile(
                                    label = "Link Node",
                                    icon = Icons.Outlined.Add,
                                    accent = RrColors.Crimson,
                                    onClick = { showLinkWizard = true },
                                    modifier = Modifier.weight(1f)
                                )
                            }
                        }
                    }
                }

                // 4. Live Multi-Series Telemetry Studio (Ops & I/O | RTT Path | Cache & Mem | Net Speed)
                item {
                    val live = uiState.liveTelemetry
                    val reducedChartMotion = rememberReducedMotion()
                    val studioOrder = listOf("ops", "rtt", "cache", "speed")
                    StaggeredEntrance(index = 6, animate = revealFirstLoad) {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                item { RRChip("Ops & I/O", chartMetric == "ops", { chartMetric = "ops" }, RrColors.Success) }
                                item { RRChip("RTT Path", chartMetric == "rtt", { chartMetric = "rtt" }, RrColors.Info) }
                                item { RRChip("Cache & Mem", chartMetric == "cache", { chartMetric = "cache" }, RrColors.Purple) }
                                item { RRChip("Data Speed", chartMetric == "speed", { chartMetric = "speed" }, RrColors.Crimson) }
                            }

                            AnimatedContent(
                                targetState = chartMetric,
                                transitionSpec = {
                                    if (reducedChartMotion) {
                                        fadeIn(snap()) togetherWith fadeOut(snap())
                                    } else {
                                        val forward = studioOrder.indexOf(targetState) >= studioOrder.indexOf(initialState)
                                        (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedChartMotion)) { if (forward) it / 8 else -it / 8 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                                            (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedChartMotion)) { if (forward) -it / 10 else it / 10 } + fadeOut(RrMotionTokens.snappySpring()))
                                    }
                                },
                                label = "overviewTelemetryMode"
                            ) { mode ->
                                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                    when (mode) {
                                        "ops" -> {
                                            RrMultiSeriesLiveChart(
                                                title = "Throughput",
                                                subtitle = "Ops · Write · Read · Del",
                                                series = listOf(
                                                    LiveChartSeries("Ops", RrColors.Success, live.opsSeries, "ops/s", live.latestOpsPerSec),
                                                    LiveChartSeries("Write", RrColors.Crimson, live.writeInSeries, "/s", live.latestWriteInPerSec),
                                                    LiveChartSeries("Read", RrColors.Info, live.readOutSeries, "/s", live.latestReadOutPerSec),
                                                    LiveChartSeries("Del", RrColors.Warning, live.deleteSeries, "/s", live.latestDeletesPerSec)
                                                ),
                                                unit = "ops/s",
                                                isLive = uiState.liveStreamEnabled
                                            )
                                            RrLiveTrafficPulseBar(
                                                writeInPerSec = live.latestWriteInPerSec,
                                                readOutPerSec = live.latestReadOutPerSec,
                                                totalWrites = live.totalWrites,
                                                totalReads = live.totalReads,
                                                downKbps = live.latestDownKbps,
                                                upKbps = live.latestUpKbps,
                                                isLive = uiState.liveStreamEnabled,
                                                deletesPerSec = live.latestDeletesPerSec,
                                                totalDeletes = live.totalDeletes
                                            )
                                        }
                                        "rtt" -> {
                                            RrLatencyPathVisualizer(
                                                sdkToHubMs = live.latestSdkHubRttMs,
                                                hubToPhoneMs = live.latestHubPhoneRttMs,
                                                redisExecMs = live.latestRedisExecMs,
                                                totalE2eMs = live.latestSdkE2eRttMs,
                                                isLive = uiState.liveStreamEnabled
                                            )
                                            RrMultiSeriesLiveChart(
                                                title = "RTT Breakdown",
                                                subtitle = "SDK→Hub→Phone E2E vs Hub→Phone vs Redis",
                                                series = listOf(
                                                    LiveChartSeries("SDK E2E", RrColors.Crimson, live.sdkE2eRttSeries, "ms", live.latestSdkE2eRttMs),
                                                    LiveChartSeries("Hub→Phone", RrColors.Info, live.hubToPhoneRttSeries, "ms", live.latestHubPhoneRttMs),
                                                    LiveChartSeries("Redis", RrColors.Success, live.redisExecMsSeries, "ms", live.latestRedisExecMs)
                                                ),
                                                unit = "ms",
                                                isLive = uiState.liveStreamEnabled
                                            )
                                        }
                                        "cache" -> {
                                            Row(
                                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                                            ) {
                                                RrAnimatedGaugeRing(
                                                    title = "Cache Hit Rate",
                                                    valueText = "${"%.1f".format(live.latestCacheHitPct)}%",
                                                    subtitle = live.hotCacheHitPct?.let { "HotCache ${"%.0f".format(it)}%" } ?: "Keyspace ratio",
                                                    fraction = live.latestCacheHitPct / 100f,
                                                    accent = RrColors.Success,
                                                    secondaryAccent = RrColors.Info,
                                                    isLive = uiState.liveStreamEnabled,
                                                    modifier = Modifier.weight(1f)
                                                )
                                                RrAnimatedGaugeRing(
                                                    title = "Redis Memory",
                                                    valueText = activeNode?.usedMemHuman ?: "${"%.1f".format(live.latestMemoryMb)}M",
                                                    subtitle = "Max ${activeNode?.maxMemHuman ?: "--"}",
                                                    fraction = (live.latestMemoryPct / 100f).coerceIn(0.02f, 1f),
                                                    accent = if (live.latestMemoryPct > 80f) RrColors.Danger else RrColors.Purple,
                                                    secondaryAccent = RrColors.Crimson,
                                                    isLive = uiState.liveStreamEnabled,
                                                    modifier = Modifier.weight(1f)
                                                )
                                            }
                                            RrMultiSeriesLiveChart(
                                                title = "Cache & Memory (%)",
                                                subtitle = "Live ratio telemetry",
                                                series = listOf(
                                                    LiveChartSeries("Hit Rate", RrColors.Success, live.cacheHitSeries, "%", live.latestCacheHitPct),
                                                    LiveChartSeries("Mem Used", RrColors.Purple, live.memoryPctSeries, "%", live.latestMemoryPct)
                                                ),
                                                unit = "%",
                                                fixedMax = 100f,
                                                isLive = uiState.liveStreamEnabled
                                            )
                                        }
                                        else -> {
                                            RrMultiSeriesLiveChart(
                                                title = "Network Speed",
                                                subtitle = "Node Downlink vs Uplink throughput",
                                                series = listOf(
                                                    LiveChartSeries("Downlink", RrColors.Info, live.downSpeedKbpsSeries, "KB/s", live.latestDownKbps),
                                                    LiveChartSeries("Uplink", RrColors.Purple, live.upSpeedKbpsSeries, "KB/s", live.latestUpKbps)
                                                ),
                                                unit = "KB/s",
                                                isLive = uiState.liveStreamEnabled
                                            )
                                            RrLiveTrafficPulseBar(
                                                writeInPerSec = live.latestWriteInPerSec,
                                                readOutPerSec = live.latestReadOutPerSec,
                                                totalWrites = live.totalWrites,
                                                totalReads = live.totalReads,
                                                downKbps = live.latestDownKbps,
                                                upKbps = live.latestUpKbps,
                                                isLive = uiState.liveStreamEnabled
                                            )
                                        }
                                    }
                                }
                            }

                            @Suppress("UNCHECKED_CAST")
                            val liveDbs = (uiState.overviewData?.get("dbs") as? List<Map<*, *>>).orEmpty()
                                .filter { ((it["keys"] as? Number)?.toLong() ?: 0L) > 0L }
                            if (liveDbs.isNotEmpty()) {
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = 16.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    items(liveDbs, key = { (it["db"] as? Number)?.toInt() ?: 0 }) { d ->
                                        val dbIdx = (d["db"] as? Number)?.toInt() ?: 0
                                        val keysCnt = (d["keys"] as? Number)?.toLong() ?: 0L
                                        RRChip(
                                            label = "DB$dbIdx · $keysCnt keys",
                                            selected = true,
                                            onClick = {
                                                vm.requestOpenRedisDb(dbIdx)
                                                onOpenRedis()
                                            },
                                            accent = RrColors.Success
                                        )
                                    }
                                }
                            }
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

            // 5. Native Structured Recent Activity Timeline (max 4 live rows + "See all")
            item {
                @Suppress("UNCHECKED_CAST")
                val hubAudits = (uiState.overviewData?.get("recentAudits") as? List<Map<*, *>>).orEmpty()
                StaggeredEntrance(index = 7, animate = revealFirstLoad) {
                    Column {
                        RRFlatSection(
                            title = "Recent Activity",
                            subtitle = if (hubAudits.isNotEmpty()) "Live Hub & Node events" else if (localAuditLogs.isNotEmpty()) "Live local Redis command stream" else null,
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
                                val shown = hubAudits.take(4)
                                RRGroupedList {
                                    shown.forEachIndexed { idx, row ->
                                        if (idx > 0) RRDivider()
                                        RrHubActivityTimelineItem(
                                            timestamp = row["timestamp"]?.toString().orEmpty(),
                                            category = row["category"]?.toString() ?: "HUB",
                                            message = row["message"]?.toString().orEmpty(),
                                            actor = row["actor"]?.toString(),
                                            level = row["level"]?.toString(),
                                            isNewest = idx == 0,
                                            showConnector = idx < shown.lastIndex
                                        )
                                    }
                                }
                            }
                            localAuditLogs.isNotEmpty() -> {
                                val shown = localAuditLogs.take(4)
                                RRGroupedList {
                                    shown.forEachIndexed { idx, line ->
                                        if (idx > 0) RRDivider()
                                        val parsed = remember(line) { parseAuditActivityLine(line) }
                                        RrActivityTimelineItem(
                                            event = parsed,
                                            isNewest = idx == 0,
                                            showConnector = idx < shown.lastIndex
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
        targetValue = if (enabled && pressed) 0.94f else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "quickDockScale"
    )
    val specular = RrColors.GlassSpecularTop
    Column(
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .heightIn(min = 78.dp)
            .clip(RoundedCornerShape(16.dp))
            .background(RrColors.glassCardBrush())
            .border(1.dp, if (pressed) accent.copy(alpha = 0.55f) else RrColors.GlassBorder, RoundedCornerShape(16.dp))
            .drawWithContent {
                drawContent()
                val inset = 12.dp.toPx().coerceAtMost(size.width * 0.25f)
                drawLine(
                    brush = Brush.horizontalGradient(listOf(Color.Transparent, specular, Color.Transparent)),
                    start = Offset(inset, 0.8.dp.toPx()),
                    end = Offset(size.width - inset, 0.8.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(vertical = 12.dp, horizontal = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        Box(
            modifier = Modifier
                .size(38.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(Brush.linearGradient(listOf(accent.copy(alpha = 0.24f), accent.copy(alpha = 0.08f))))
                .border(1.dp, accent.copy(alpha = 0.34f), RoundedCornerShape(12.dp)),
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
    accent: Color,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val animAccent by animateColorAsState(
        targetValue = accent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "healthAccent"
    )
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(12.dp))
            .background(RrColors.SurfaceInset.copy(alpha = 0.72f))
            .border(1.dp, animAccent.copy(alpha = 0.24f), RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(animAccent)
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = RrColors.TextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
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
