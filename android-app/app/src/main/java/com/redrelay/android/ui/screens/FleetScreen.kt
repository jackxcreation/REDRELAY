package com.redrelay.android.ui.screens

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material3.Icon
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.CompareArrows
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.FilterList
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.google.gson.GsonBuilder
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRActionMenu
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRCheckbox
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFilterSheet
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRIconButton
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRNodeActionSheet
import com.redrelay.android.ui.design.RRNodeHealthIndicator
import com.redrelay.android.ui.design.RRNodeListItem
import com.redrelay.android.ui.design.RRSearchField
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RrLivePulsePill
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrPullToRefresh
import com.redrelay.android.ui.design.RrResultReveal
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMenuAction
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rrLiquidGlass
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.LiveUiCache
import com.redrelay.android.ui.state.RedRelayUiState
import com.redrelay.android.ui.state.RedRelayViewModel
import com.redrelay.android.ui.state.RemoteNodeSummary
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class FleetSection(val id: String, val label: String) {
    NODES("nodes", "Nodes"),
    RENDER("render", "Render"),
    GITHUB("github", "GitHub")
}

@Composable
fun FleetScreen(
    uiState: RedRelayUiState,
    vm: RedRelayViewModel,
    inspectedNodeId: String?,
    onInspectNode: (String?) -> Unit,
    onOpenRedisForNode: (String) -> Unit,
    onOpenBackupsForNode: (String) -> Unit,
    onOpenRender: () -> Unit = {},
    onOpenGithub: () -> Unit = {},
    onOpenLogin: () -> Unit,
    initialSection: String? = null,
    onConsumeInitialSection: () -> Unit = {}
) {
    var firstLoadRevealed by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        if (!firstLoadRevealed) {
            delay(750)
            firstLoadRevealed = true
        }
    }
    val revealFirstLoad = !firstLoadRevealed

    var sectionName by rememberSaveable { mutableStateOf(FleetSection.NODES.name) }
    val activeSection = FleetSection.entries.firstOrNull { it.name == sectionName } ?: FleetSection.NODES

    LaunchedEffect(initialSection) {
        when (initialSection?.lowercase()) {
            "render" -> { sectionName = FleetSection.RENDER.name; onConsumeInitialSection() }
            "github" -> { sectionName = FleetSection.GITHUB.name; onConsumeInitialSection() }
            "nodes" -> { sectionName = FleetSection.NODES.name; onConsumeInitialSection() }
        }
    }

    val inspectedNode = inspectedNodeId?.let { id -> uiState.nodes.firstOrNull { it.nodeId == id } }
    BackHandler(enabled = inspectedNode == null && activeSection != FleetSection.NODES) {
        sectionName = FleetSection.NODES.name
    }

    val reducedMotion = rememberReducedMotion()
    AnimatedContent(
        targetState = inspectedNode,
        contentKey = { it?.nodeId ?: "" },
        transitionSpec = {
            if (reducedMotion) {
                fadeIn(snap()) togetherWith fadeOut(snap())
            } else if (targetState != null) {
                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 3 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 5 } + fadeOut(RrMotionTokens.snappySpring()))
            } else {
                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 5 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 3 } + fadeOut(RrMotionTokens.snappySpring()))
            }
        },
        label = "fleetDetailTransition"
    ) { detailNode ->
        if (detailNode != null) {
            NodeDetailScreen(
                node = detailNode,
                allNodes = uiState.nodes,
                vm = vm,
                onOpenRedis = { onOpenRedisForNode(detailNode.nodeId) },
                onOpenBackups = { onOpenBackupsForNode(detailNode.nodeId) },
                onBack = { onInspectNode(null) }
            )
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                if (uiState.authenticated) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 8.dp)
                    ) {
                        RRSegmentedControl(
                            options = FleetSection.entries.map { it to it.label },
                            selected = activeSection,
                            onSelect = { sectionName = it.name }
                        )
                    }
                }
                AnimatedContent(
                    targetState = activeSection,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    transitionSpec = {
                        if (reducedMotion) {
                            fadeIn(snap()) togetherWith fadeOut(snap())
                        } else {
                            val forward = targetState.ordinal >= initialState.ordinal
                            (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { if (forward) it / 8 else -it / 8 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                                (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { if (forward) -it / 10 else it / 10 } + fadeOut(RrMotionTokens.snappySpring()))
                        }
                    },
                    label = "fleetSectionTransition"
                ) { sec ->
                    when (sec) {
                        FleetSection.NODES -> FleetListContent(
                            uiState = uiState,
                            vm = vm,
                            revealFirstLoad = revealFirstLoad,
                            onInspectNode = onInspectNode,
                            onOpenRender = { sectionName = FleetSection.RENDER.name },
                            onOpenGithub = { sectionName = FleetSection.GITHUB.name },
                            onOpenLogin = onOpenLogin
                        )
                        FleetSection.RENDER -> key("fleet_render") {
                            IntegrationsScreen(
                                uiState = uiState,
                                initialTab = "render",
                                onBack = { sectionName = FleetSection.NODES.name },
                                embeddedInFleet = true
                            )
                        }
                        FleetSection.GITHUB -> key("fleet_github") {
                            IntegrationsScreen(
                                uiState = uiState,
                                initialTab = "github",
                                onBack = { sectionName = FleetSection.NODES.name },
                                embeddedInFleet = true
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FleetListContent(
    uiState: RedRelayUiState,
    vm: RedRelayViewModel,
    revealFirstLoad: Boolean,
    onInspectNode: (String?) -> Unit,
    onOpenRender: () -> Unit,
    onOpenGithub: () -> Unit,
    onOpenLogin: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }

    var search by remember { mutableStateOf("") }
    var statusFilter by remember { mutableStateOf("all") }
    var platformFilter by remember { mutableStateOf("all") }
    var sortBy by remember { mutableStateOf("online") }
    var showFilterSheet by remember { mutableStateOf(false) }
    var showBatchMenu by remember { mutableStateOf(false) }
    var showCompareSheet by remember { mutableStateOf(false) }
    var compareLeftId by remember { mutableStateOf("") }
    var compareRightId by remember { mutableStateOf("") }
    var compareRes by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var showLinkWizard by remember { mutableStateOf(false) }
    var showLiveSwitchWizard by remember { mutableStateOf(false) }
    var bulkMode by remember { mutableStateOf(false) }
    val selectedBulkIds = remember { mutableStateListOf<String>() }
    var bulkGroupInput by remember { mutableStateOf("prod-india") }
    var bulkTagInput by remember { mutableStateOf("") }
    var bulkMsg by remember { mutableStateOf<String?>(null) }
    var bulkErr by remember { mutableStateOf<String?>(null) }
    var busyBulk by remember { mutableStateOf(false) }

    val saveFleetExport = rememberExportSaver(
        onSaved = { bulkMsg = it },
        onError = { bulkErr = it }
    )

    if (showFilterSheet) {
        RRFilterSheet(
            title = "Fleet Filters & Sorting",
            statusFilter = statusFilter,
            onStatusChange = { statusFilter = it },
            platformFilter = platformFilter,
            onPlatformChange = { platformFilter = it },
            sortBy = sortBy,
            onSortChange = { sortBy = it },
            onDismiss = { showFilterSheet = false }
        )
    }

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
            initialSourceNodeId = uiState.selectedNodeId ?: uiState.nodes.firstOrNull()?.nodeId,
            onSwitched = { tid ->
                vm.refreshFleetAndOverview()
                if (!tid.isNullOrBlank()) vm.selectNode(tid)
            },
            onDismiss = { showLiveSwitchWizard = false }
        )
    }

    if (showCompareSheet && uiState.nodes.size >= 2) {
        if (compareLeftId.isBlank() || uiState.nodes.none { it.nodeId == compareLeftId }) {
            compareLeftId = uiState.nodes[0].nodeId
        }
        if (compareRightId.isBlank() || compareRightId == compareLeftId || uiState.nodes.none { it.nodeId == compareRightId }) {
            compareRightId = uiState.nodes.firstOrNull { it.nodeId != compareLeftId }?.nodeId ?: uiState.nodes[1].nodeId
        }
        RRBottomSheet(
            title = "Compare 2 Fleet Nodes",
            subtitle = "Compares live memory, throughput, latency, battery & thermal metrics",
            onDismiss = { showCompareSheet = false }
        ) {
            Text("Left Node", style = MaterialTheme.typography.labelMedium)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(uiState.nodes, key = { "l_${it.nodeId}" }) { n ->
                    RRChip(n.nodeName, compareLeftId == n.nodeId, { compareLeftId = n.nodeId; compareRes = null }, RrColors.Info)
                }
            }
            Text("Right Node", style = MaterialTheme.typography.labelMedium)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(uiState.nodes.filter { it.nodeId != compareLeftId }, key = { "r_${it.nodeId}" }) { n ->
                    RRChip(n.nodeName, compareRightId == n.nodeId, { compareRightId = n.nodeId; compareRes = null }, RrColors.Success)
                }
            }
            RRButtonPrimary(
                text = "Run Hub Comparison",
                enabled = compareLeftId.isNotBlank() && compareRightId.isNotBlank() && compareLeftId != compareRightId,
                onClick = {
                    scope.launch {
                        runCatching { app.hubApi.fleetCompare(compareLeftId, compareRightId) }
                            .onSuccess { compareRes = it }
                            .onFailure { bulkErr = it.message }
                    }
                },
                modifier = Modifier.fillMaxWidth()
            )
            compareRes?.let { cr ->
                @Suppress("UNCHECKED_CAST")
                val rows = (cr["rows"] as? List<Map<*, *>>).orEmpty()
                val leftName = (cr["left"] as? Map<*, *>)?.get("nodeName")?.toString() ?: "Left"
                val rightName = (cr["right"] as? Map<*, *>)?.get("nodeName")?.toString() ?: "Right"
                RrResultReveal(resultKey = cr) {
                    RRGroupedList(horizontalPadding = 0.dp) {
                        rows.forEachIndexed { idx, r ->
                            if (idx > 0) RRDivider()
                            val win = r["winner"]?.toString()
                            val aStr = "${if (win == "left") "★ " else ""}${r["a"] ?: "--"}"
                            val bStr = "${if (win == "right") "★ " else ""}${r["b"] ?: "--"}"
                            KeyValueRow(
                                label = r["label"]?.toString() ?: "--",
                                value = "$leftName: $aStr  |  $rightName: $bStr",
                                valueColor = if (win == "left" || win == "right") RrColors.Success else RrColors.TextPrimary
                            )
                        }
                    }
                }
            }
        }
    }

    val filtered = uiState.nodes.filter { n ->
        val matchesQuery = search.isBlank() ||
            n.nodeName.contains(search, ignoreCase = true) ||
            n.nodeId.contains(search, ignoreCase = true) ||
            n.group.contains(search, ignoreCase = true)
        val matchesStatus = when (statusFilter) {
            "online" -> n.online
            "offline" -> !n.online
            "degraded" -> n.openAlerts > 0 || n.maintenance
            else -> true
        }
        val rt = n.runtimeType.lowercase()
        val matchesPlat = when (platformFilter) {
            "android" -> rt.contains("termux") || rt.contains("android")
            "pc" -> rt.contains("pc") || rt.contains("desktop")
            "render" -> rt.contains("render")
            "github" -> rt.contains("github")
            else -> true
        }
        matchesQuery && matchesStatus && matchesPlat
    }.let { list ->
        when (sortBy) {
            "name" -> list.sortedBy { it.nodeName.lowercase() }
            "alerts" -> list.sortedByDescending { it.openAlerts }
            "rtt" -> list.sortedBy { it.ewmaRttMs ?: Double.MAX_VALUE }
            else -> list.sortedWith(compareByDescending<RemoteNodeSummary> { it.online }.thenBy { it.nodeName.lowercase() })
        }
    }

    val listState = rememberLazyListState()
    val isScrolled by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8 } }
    val reducedMotion = rememberReducedMotion()

    Box(modifier = Modifier.fillMaxSize()) {
    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Fleet",
            subtitle = "${uiState.nodes.count { it.online }} online of ${uiState.nodes.size} nodes",
            elevatedOnScroll = isScrolled,
            trailingActions = {
                if (uiState.authenticated) {
                    val fleetSyncing by vm.liveSyncInFlightFlow.collectAsState()
                    RrLivePulsePill(
                        isLive = uiState.liveStreamEnabled,
                        isSyncing = fleetSyncing,
                        lastSyncedAtMs = uiState.lastSyncedAtMs,
                        onToggle = { vm.toggleLiveStream() }
                    )
                    RRIconButton(Icons.Outlined.FilterList, "Filter & Sort", { showFilterSheet = true })
                    Box {
                        RRIconButton(Icons.Outlined.MoreVert, "Batch Fleet Actions", { showBatchMenu = true })
                        RRActionMenu(
                            expanded = showBatchMenu,
                            onDismiss = { showBatchMenu = false },
                            actions = listOf(
                                RrMenuAction("Ping All Nodes", Icons.Outlined.Refresh) {
                                    busyBulk = true; bulkErr = null
                                    scope.launch {
                                        runCatching { app.hubApi.fleetPingAll() }
                                            .onSuccess { bulkMsg = "Pinged all online nodes"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                        busyBulk = false
                                    }
                                },
                                RrMenuAction("Sync Telemetry All") {
                                    busyBulk = true; bulkErr = null
                                    scope.launch {
                                        runCatching { app.hubApi.fleetSyncAll() }
                                            .onSuccess { bulkMsg = "Synced telemetry across fleet"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                        busyBulk = false
                                    }
                                },
                                RrMenuAction("BGSAVE All") {
                                    busyBulk = true; bulkErr = null
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBgsaveAll() }
                                            .onSuccess { bulkMsg = "RDB BGSAVE sent across fleet" }
                                            .onFailure { bulkErr = it.message }
                                        busyBulk = false
                                    }
                                },
                                RrMenuAction("Smart Live Switch", Icons.Outlined.SwapHoriz) {
                                    showLiveSwitchWizard = true
                                },
                                RrMenuAction("+ Link New Device", Icons.Outlined.Add) {
                                    showLinkWizard = true
                                },
                                RrMenuAction(if (bulkMode) "Exit Multi-Select" else "Multi-Select Bulk Ops", Icons.Outlined.Checklist) {
                                    bulkMode = !bulkMode
                                    if (!bulkMode) selectedBulkIds.clear()
                                },
                                RrMenuAction("Compare 2 Nodes", Icons.AutoMirrored.Outlined.CompareArrows) {
                                    compareRes = null
                                    showCompareSheet = true
                                },
                                RrMenuAction("Export Fleet Audit JSON", Icons.Outlined.Download) {
                                    scope.launch {
                                        runCatching { app.hubApi.exportFleetReport() }
                                            .onSuccess { res ->
                                                val fname = res["filename"]?.toString() ?: "redrelay-fleet-audit.json"
                                                saveFleetExport(fname, prettyGson.toJson(res["report"] ?: res))
                                            }
                                            .onFailure { bulkErr = it.message }
                                    }
                                }
                            )
                        )
                    }
                }
            }
        )

        RrPullToRefresh(
            isRefreshing = uiState.loadingNodes,
            onRefresh = { vm.refreshFleetAndOverview() },
            enabled = uiState.authenticated,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(top = 12.dp, bottom = 92.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            // Render & GitHub live in the top Nodes | Render | GitHub segmented switcher.
            if (!uiState.authenticated) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.Devices,
                        title = "Sign In to Manage Fleet",
                        message = "Central Hub authentication is required to inspect remote Termux, PC, Render, and GitHub nodes.",
                        actionLabel = "Sign In",
                        onAction = onOpenLogin
                    )
                }
                return@LazyColumn
            }

            if (bulkErr != null) item { RRAlertBanner(bulkErr!!, AlertBannerSeverity.DANGER, onDismiss = { bulkErr = null }) }
            if (bulkMsg != null) item { RRAlertBanner(bulkMsg!!, AlertBannerSeverity.SUCCESS, onDismiss = { bulkMsg = null }) }

            item {
                StaggeredEntrance(index = 0, animate = revealFirstLoad) {
                    RRSearchField(
                        query = search,
                        onQueryChange = { search = it },
                        placeholder = "Search nodes by name, ID, or group...",
                        modifier = Modifier.padding(horizontal = 16.dp)
                    )
                }
            }

            item {
                StaggeredEntrance(index = 1, animate = revealFirstLoad) {
                RRFilterBar(
                    options = listOf(
                        FilterChipOption("all", "All (${uiState.nodes.size})"),
                        FilterChipOption("online", "Online (${uiState.nodes.count { it.online }})", RrColors.Success),
                        FilterChipOption("offline", "Offline", RrColors.TextSecondary),
                        FilterChipOption("degraded", "Alerts (${uiState.nodes.count { it.openAlerts > 0 }})", RrColors.Warning)
                    ),
                    selected = statusFilter,
                    onSelect = { statusFilter = it },
                    modifier = Modifier.padding(horizontal = 16.dp)
                )
                }
            }

            if (uiState.loadingNodes && uiState.nodes.isEmpty()) {
                item { RRLoadingSkeleton(lines = 4) }
            } else if (filtered.isEmpty()) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.Devices,
                        title = "No Matching Nodes",
                        message = "Adjust your search or filters, or pair a new Android/PC node."
                    )
                }
            } else {
                if (bulkMode && selectedBulkIds.isNotEmpty()) {
                    item {
                        RRFlatSection(
                            title = "Bulk Action (${selectedBulkIds.size} selected)",
                            action = {
                                RRButtonSecondary("Clear", onClick = { selectedBulkIds.clear(); bulkMode = false })
                            }
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(bulkGroupInput, { bulkGroupInput = it }, "Group", modifier = Modifier.weight(1f))
                                RRTextInput(bulkTagInput, { bulkTagInput = it }, "Tag", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                RRButtonSecondary("Maint ON", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "maintenance_on") }
                                            .onSuccess { bulkMsg = "Maintenance enabled (${it["affected"]})"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                                RRButtonSecondary("Maint OFF", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "maintenance_off") }
                                            .onSuccess { bulkMsg = "Maintenance disabled (${it["affected"]})"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                                RRButtonSecondary("Set Group", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "set_group", group = bulkGroupInput.trim()) }
                                            .onSuccess { bulkMsg = "Group updated to ${bulkGroupInput.trim()}"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                                RRButtonSecondary("Add Tag", enabled = bulkTagInput.isNotBlank(), onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "add_tag", tag = bulkTagInput.trim()) }
                                            .onSuccess { bulkMsg = "Added tag ${bulkTagInput.trim()}"; bulkTagInput = ""; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                                RRButtonSecondary("Eco Power", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "power_override", override = "charging_eco") }
                                            .onSuccess { bulkMsg = "Power mode: charging_eco (${it["affected"]})"; vm.refreshFleetAndOverview() }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                                RRButtonSecondary("Restart Redis", contentColor = RrColors.Warning, onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetBulkAction(selectedBulkIds.toList(), "restart_redis") }
                                            .onSuccess { bulkMsg = "Restart sent (${it["affected"]})" }
                                            .onFailure { bulkErr = it.message }
                                    }
                                })
                            }
                        }
                    }
                }

                // True Recycled LazyColumn Fleet Cards (120fps scrolling!)
                items(filtered, key = { it.nodeId }) { node ->
                    val checked = node.nodeId in selectedBulkIds
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .rrLiquidGlass(shape = RrShapes.medium, elevated = false)
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (bulkMode) {
                                RRCheckbox(
                                    checked = checked,
                                    onCheckedChange = { isChk ->
                                        if (isChk) selectedBulkIds.add(node.nodeId) else selectedBulkIds.remove(node.nodeId)
                                    },
                                    modifier = Modifier.padding(start = 8.dp)
                                )
                            }
                            RRNodeListItem(
                                node = node,
                                selected = node.nodeId == uiState.selectedNodeId,
                                onClick = {
                                    if (bulkMode) {
                                        if (checked) selectedBulkIds.remove(node.nodeId) else selectedBulkIds.add(node.nodeId)
                                    } else {
                                        vm.selectNode(node.nodeId)
                                        onInspectNode(node.nodeId)
                                    }
                                },
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                }
            }
        }
        }
    }

    AnimatedVisibility(
        visible = uiState.authenticated && !bulkMode,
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
                .clickable { showLinkWizard = true }
                .padding(horizontal = 20.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(Icons.Outlined.Add, contentDescription = "Link Node", tint = Color.White, modifier = Modifier.size(20.dp))
            Text("Link Node", style = MaterialTheme.typography.labelLarge, color = Color.White, fontWeight = FontWeight.SemiBold)
        }
    }
    }
}

private enum class NodeDetailTab(val label: String) {
    OVERVIEW("Overview"),
    CONFIG("Config"),
    FAILOVER("Failover")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NodeDetailScreen(
    node: RemoteNodeSummary,
    allNodes: List<RemoteNodeSummary>,
    vm: RedRelayViewModel,
    onOpenRedis: () -> Unit,
    onOpenBackups: () -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()

    var detailTab by remember { mutableStateOf(NodeDetailTab.OVERVIEW) }
    var nameInput by remember(node.nodeId) { mutableStateOf(node.nodeName) }
    var groupInput by remember(node.nodeId) { mutableStateOf(node.group) }
    var tagsInput by remember(node.nodeId) { mutableStateOf(node.tags.joinToString(", ")) }
    var maintenance by remember(node.nodeId) { mutableStateOf(node.maintenance) }
    var failoverInfo by remember(node.nodeId) { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("fo_${node.nodeId}:info")) }
    var candidates by remember(node.nodeId) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("fo_${node.nodeId}:cand") ?: emptyList()) }
    var failoverEnabled by remember { mutableStateOf(false) }
    var failoverStandbyId by remember { mutableStateOf("") }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    var loadingFailover by remember { mutableStateOf(false) }
    var confirmUnlink by remember { mutableStateOf(false) }
    var showActionSheet by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }

    suspend fun loadFailoverData(silent: Boolean = true) {
        if (!silent && failoverInfo == null) { loadingFailover = true; err = null }
        try {
            val (foRes, candRes) = coroutineScope {
                val foDef = async { runCatching { app.hubApi.getNodeFailover(node.nodeId) } }
                val candDef = async { runCatching { app.hubApi.getSwitchCandidates(node.nodeId) } }
                foDef.await() to candDef.await()
            }
            val errors = mutableListOf<String>()
            foRes.onSuccess { info ->
                failoverInfo = info
                LiveUiCache.put("fo_${node.nodeId}:info", info)
                val fo = info["failover"] as? Map<*, *>
                failoverEnabled = fo?.get("enabled") == true
                @Suppress("UNCHECKED_CAST")
                val prefIds = (fo?.get("preferredBackupNodeIds") as? List<*>)?.mapNotNull { it?.toString() }.orEmpty()
                failoverStandbyId = prefIds.firstOrNull() ?: fo?.get("standbyNodeId")?.toString().orEmpty()
            }.onFailure { e ->
                if (e is CancellationException) throw e
                errors.add(e.message ?: "Failed to load failover settings")
            }
            candRes.onSuccess { cr ->
                @Suppress("UNCHECKED_CAST")
                val cList = (cr["candidates"] as? List<Map<*, *>>).orEmpty()
                candidates = cList
                LiveUiCache.put("fo_${node.nodeId}:cand", cList)
            }.onFailure { e ->
                if (e is CancellationException) throw e
                errors.add(e.message ?: "Failed to load switch candidates")
            }
            if (errors.isNotEmpty()) {
                err = errors.joinToString(" • ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: "Failed to load node failover data"
        } finally {
            loadingFailover = false
        }
    }

    LaunchedEffect(node.nodeId) { loadFailoverData() }

    if (showActionSheet) {
        RRNodeActionSheet(
            node = node,
            onDismiss = { showActionSheet = false },
            onOpenDetails = {},
            onOpenRedis = onOpenRedis,
            onSyncTelemetry = {
                scope.launch {
                    runCatching { app.hubApi.nodeAdminOp(node.nodeId, "telemetry_now", mapOf("forceGps" to true)) }
                        .onSuccess { msg = "Telemetry synced"; vm.refreshFleetAndOverview() }
                        .onFailure { err = it.message }
                }
            },
            onRestartRedis = {
                scope.launch {
                    runCatching { app.hubApi.fleetNodeAction(node.nodeId, "restart_redis") }
                        .onSuccess { msg = "Local Redis restarted on node" }
                        .onFailure { err = it.message }
                }
            },
            onDisconnect = {
                scope.launch {
                    runCatching { app.hubApi.fleetNodeAction(node.nodeId, "disconnect") }
                        .onSuccess { msg = "Disconnect command sent"; vm.refreshFleetAndOverview() }
                        .onFailure { err = it.message }
                }
            },
            onUnlink = { confirmUnlink = true }
        )
    }

    if (confirmUnlink) {
        RRConfirmationDialog(
            title = "Revoke & Unlink Node?",
            message = "Permanently unlinks ${node.nodeName} (${node.nodeId}) and revokes all scoped API tokens attached to it.",
            confirmLabel = "Revoke Node",
            destructive = true,
            onDismiss = { confirmUnlink = false },
            onConfirm = {
                confirmUnlink = false
                scope.launch {
                    runCatching { app.hubApi.unlinkDeleteNode(node.nodeId) }
                        .onSuccess { vm.refreshFleetAndOverview(); onBack() }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    val tel = node.rawMap["telemetry"] as? Map<*, *>
    val cpu = tel?.get("cpu") as? Map<*, *>
    val mem = tel?.get("memory") as? Map<*, *>
    val sto = tel?.get("storage") as? Map<*, *>
    val net = tel?.get("network") as? Map<*, *>
    val bat = tel?.get("battery") as? Map<*, *>
    val tmp = tel?.get("temperature") as? Map<*, *>
    val gps = tel?.get("location") as? Map<*, *> ?: tel?.get("gps") as? Map<*, *>
    val cloudMeta = node.rawMap["cloudMeta"] as? Map<*, *>

    val detailListState = rememberLazyListState()
    val detailScrolled by remember(detailListState) { derivedStateOf { detailListState.firstVisibleItemIndex > 0 || detailListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = node.nodeName,
            subtitle = "${node.nodeId} • Agent ${node.agentVersion}",
            elevatedOnScroll = detailScrolled,
            onBack = onBack,
            trailingActions = {
                RRIconButton(Icons.Outlined.MoreVert, "Node Actions", { showActionSheet = true })
            }
        )

        LazyColumn(
            state = detailListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadFailoverData() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            item {
                RRElevatedPanel {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Column {
                            Text(node.runtimeType.uppercase(), style = MaterialTheme.typography.labelSmall, color = RrColors.Info)
                            Text("${node.usedMemHuman} / ${node.maxMemHuman}", style = MaterialTheme.typography.titleLarge)
                            Text("${node.totalKeys} keys • ${node.opsPerSec} ops/s • ${node.activeApps} apps", style = MaterialTheme.typography.bodySmall)
                        }
                        RRNodeHealthIndicator(node.online, node.maintenance)
                    }
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonPrimary(
                            text = "Open Redis",
                            onClick = onOpenRedis,
                            containerColor = RrColors.Info,
                            modifier = Modifier.weight(1f)
                        )
                        RRButtonSecondary(
                            text = "Backups",
                            onClick = onOpenBackups,
                            modifier = Modifier.weight(1f)
                        )
                        RRButtonSecondary(
                            text = "Actions",
                            onClick = { showActionSheet = true }
                        )
                    }
                }
            }

            item {
                RRSubNavigation(
                    tabs = NodeDetailTab.entries.map { it to it.label },
                    selected = detailTab,
                    onSelect = { detailTab = it }
                )
            }

            when (detailTab) {
                NodeDetailTab.OVERVIEW -> {
                    item {
                        RRFlatSection(title = "Remote Node Telemetry") { Spacer(Modifier.height(0.dp)) }
                        RRGroupedList {
                            KeyValueRow("Last Heartbeat", node.lastHeartbeatAt ?: "Never")
                            RRDivider()
                            KeyValueRow("EWMA Latency", node.ewmaRttMs?.let { "${"%.1f".format(it)} ms" } ?: "Unavailable", RrColors.Info)
                            RRDivider()
                            KeyValueRow("Hit Rate", "${"%.1f".format(node.hitRate)}%", RrColors.Success)
                            RRDivider()
                            KeyValueRow("CPU Utilization", cpu?.get("usagePct")?.let { "$it% (${cpu["cores"] ?: "--"} cores)" } ?: "Unavailable")
                            RRDivider()
                            KeyValueRow("RAM Usage", mem?.get("usedPct")?.let { "$it%" } ?: "Unavailable")
                            RRDivider()
                            KeyValueRow("Storage Used", sto?.get("usedPct")?.let { "$it% (Avail ${sto["availableGb"] ?: "--"} GB)" } ?: "Unavailable")
                            RRDivider()
                            KeyValueRow("Battery / Thermal", "${bat?.get("percentage") ?: "--"}% • ${tmp?.get("highestReliableC") ?: bat?.get("tempC") ?: "--"}°C")
                            RRDivider()
                            KeyValueRow("Network Transport", "${net?.get("transport") ?: "--"} (${net?.get("operator") ?: "--"})")
                            val pubIp = cloudMeta?.get("ip")?.toString() ?: net?.get("ip")?.toString()
                            if (!pubIp.isNullOrBlank()) {
                                RRDivider()
                                KeyValueRow("Node / Runner IP", pubIp, RrColors.Info)
                            }
                            val wfRunId = cloudMeta?.get("workflowRunId")?.toString()
                            if (!wfRunId.isNullOrBlank()) {
                                RRDivider()
                                KeyValueRow("GitHub Run / Slot", "$wfRunId (${cloudMeta?.get("slotId") ?: "--"})", RrColors.Purple)
                            }
                        }
                    }

                    val lat = gps?.get("latitude") ?: gps?.get("lat")
                    val lon = gps?.get("longitude") ?: gps?.get("lon")
                    if (lat != null && lon != null) {
                        item {
                            RRFlatSection(title = "Opt-In GPS Location") {
                                RRGroupedList(horizontalPadding = 0.dp) {
                                    KeyValueRow("Latitude / Longitude", "$lat, $lon", RrColors.Info)
                                    RRDivider()
                                    KeyValueRow("Accuracy / Provider", "${gps?.get("accuracyM") ?: gps?.get("accuracy") ?: "--"}m • ${gps?.get("provider") ?: "gps"}")
                                }
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRButtonSecondary("Open Google Maps", onClick = {
                                        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, "https://maps.google.com/?q=$lat,$lon".toUri())) }
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Copy Coords", onClick = {
                                        SecureClipboard.copySensitive(context, "gps", "$lat, $lon")
                                        msg = "GPS coords copied (clears in 60s)"
                                    })
                                }
                            }
                        }
                    }

                    item {
                        RRFlatSection(title = "Runtime Controls", subtitle = "Power policy and Redis restart actions") {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary(
                                    text = "Sync Telemetry",
                                    actionState = if (busy) RrActionState.LOADING else RrActionState.IDLE,
                                    containerColor = RrColors.Info,
                                    onClick = {
                                        busy = true; err = null
                                        scope.launch {
                                            runCatching { app.hubApi.nodeAdminOp(node.nodeId, "telemetry_now", mapOf("forceGps" to true)) }
                                                .onSuccess { msg = "Telemetry synced"; vm.refreshFleetAndOverview() }
                                                .onFailure { err = it.message }
                                            busy = false
                                        }
                                    }
                                )
                                RRButtonSecondary("Restart Redis", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetNodeAction(node.nodeId, "restart_redis") }
                                            .onSuccess { msg = "Redis restarted on ${node.nodeName}" }
                                            .onFailure { err = it.message }
                                    }
                                })
                                RRButtonSecondary("Disconnect", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetNodeAction(node.nodeId, "disconnect") }
                                            .onSuccess { msg = "Disconnect issued"; vm.refreshFleetAndOverview() }
                                            .onFailure { err = it.message }
                                    }
                                })
                            }
                            Spacer(Modifier.height(10.dp))
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                items(listOf("auto", "performance", "charging_eco", "thermal_throttle"), key = { it }) { mode ->
                                    RRChip(mode, false, {
                                        scope.launch {
                                            runCatching { app.hubApi.setFleetNodePower(node.nodeId, mode) }
                                                .onSuccess { msg = "Power override: $mode" }
                                                .onFailure { err = it.message }
                                        }
                                    })
                                }
                            }
                        }
                    }
                }

                NodeDetailTab.CONFIG -> {
                    item {
                        RRFlatSection(title = "Identity, Grouping & Maintenance") {
                            RRTextInput(nameInput, { nameInput = it }, "Node Name")
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(groupInput, { groupInput = it }, "Fleet Group", modifier = Modifier.weight(1f))
                                RRTextInput(tagsInput, { tagsInput = it }, "Tags", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow(
                                    title = "Maintenance Mode",
                                    subtitle = "Suppress non-critical incident alerts during maintenance",
                                    checked = maintenance,
                                    onCheckedChange = { next ->
                                        val prev = maintenance
                                        maintenance = next
                                        scope.launch {
                                            runCatching { app.hubApi.fleetNodeAction(node.nodeId, "update_meta", groupInput.trim(), tagsInput, next) }
                                                .onSuccess {
                                                    msg = "Maintenance Mode: ${if (next) "ON" else "OFF"}"
                                                    vm.refreshFleetAndOverview(silent = true)
                                                }
                                                .onFailure { maintenance = prev; err = it.message }
                                        }
                                    }
                                )
                            }
                            Spacer(Modifier.height(10.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonSecondary("Rename Only", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.renameNode(node.nodeId, nameInput.trim()) }
                                            .onSuccess { msg = "Renamed"; vm.refreshFleetAndOverview() }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonPrimary("Save Metadata", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.fleetNodeAction(node.nodeId, "update_meta", groupInput.trim(), tagsInput, maintenance) }
                                            .onSuccess { msg = "Updated metadata"; vm.refreshFleetAndOverview() }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                            }
                        }
                    }

                    item {
                        RRFlatSection(title = "Destructive Action", subtitle = "Revokes device secret and Hub links") {
                            RRButtonPrimary(
                                text = "Unlink & Revoke Node",
                                containerColor = RrColors.Danger,
                                onClick = { confirmUnlink = true },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                }

                NodeDetailTab.FAILOVER -> {
                    item {
                        val activeRoute = failoverInfo?.get("activeRoute") as? Map<*, *>
                        RRFlatSection(title = "High Availability Failover", subtitle = "Seamless standby routing and snapshot mirroring") {
                            Spacer(Modifier.height(0.dp))
                        }
                        fun saveFailoverInstant(nextArmed: Boolean, nextStandby: String, label: String, onRevert: () -> Unit) {
                            scope.launch {
                                runCatching {
                                    val prefList = if (nextStandby.isNotBlank()) listOf(nextStandby) else emptyList()
                                    app.hubApi.updateFailoverConfig(
                                        node.nodeId,
                                        mapOf(
                                            "enabled" to nextArmed,
                                            "preferredBackupNodeIds" to prefList,
                                            "autoFailoverAfterSec" to 30,
                                            "snapshotIntervalMin" to 15
                                        )
                                    )
                                }.onSuccess { msg = label }
                                    .onFailure { onRevert(); err = it.message }
                            }
                        }
                        RRGroupedList {
                            KeyValueRow("Active Route", activeRoute?.get("targetNodeId")?.toString() ?: "Direct Primary")
                            RRDivider()
                            RRSystemSettingRow(
                                title = "Auto-Failover Armed",
                                subtitle = "Automatically migrate SDK clients when node misses heartbeat",
                                checked = failoverEnabled,
                                onCheckedChange = { next ->
                                    val prev = failoverEnabled
                                    failoverEnabled = next
                                    saveFailoverInstant(next, failoverStandbyId, "Auto-Failover: ${if (next) "ARMED" else "OFF"}") {
                                        failoverEnabled = prev
                                    }
                                }
                            )
                        }
                        Spacer(Modifier.height(10.dp))
                        val standbyPeers = allNodes.filter { it.nodeId != node.nodeId }
                        if (standbyPeers.isNotEmpty()) {
                            Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text("Select Standby Target (auto-saves on tap)", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    items(standbyPeers, key = { it.nodeId }) { peer ->
                                        RRChip(peer.nodeName, failoverStandbyId == peer.nodeId, {
                                            val prev = failoverStandbyId
                                            failoverStandbyId = peer.nodeId
                                            saveFailoverInstant(failoverEnabled, peer.nodeId, "Standby set to ${peer.nodeName}") {
                                                failoverStandbyId = prev
                                            }
                                        }, RrColors.Success)
                                    }
                                }
                                RRButtonPrimary(
                                    text = "Mirror Snapshot to Hub Now",
                                    onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.syncNodeSnapshot(node.nodeId) }
                                                .onSuccess { msg = "Snapshot mirrored to Hub" }
                                                .onFailure { err = it.message }
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                )
                                if (activeRoute?.get("targetNodeId") != null) {
                                    RRButtonPrimary(
                                        text = "Trigger Failback to Primary",
                                        containerColor = RrColors.Warning,
                                        onClick = {
                                            scope.launch {
                                                runCatching { app.hubApi.failbackNode(node.nodeId) }
                                                    .onSuccess { msg = "Failback completed" }
                                                    .onFailure { err = it.message }
                                            }
                                        },
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                }
                            }
                        }
                    }

                    if (candidates.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "1-Click Live Switch Candidates") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                candidates.forEachIndexed { idx, c ->
                                    if (idx > 0) RRDivider()
                                    val cid = c["nodeId"]?.toString().orEmpty()
                                    val cname = c["nodeName"]?.toString() ?: cid
                                    val cOnline = c["online"] == true
                                    Row(
                                        modifier = Modifier.fillMaxWidth().padding(14.dp),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(cname, style = MaterialTheme.typography.titleSmall)
                                            Text(
                                                "${if (cOnline) "Online" else "Offline"} • Free: ${c["freeRedisMb"] ?: "--"} MB • Score: ${c["score"] ?: "--"}",
                                                style = MaterialTheme.typography.bodySmall
                                            )
                                        }
                                        RRButtonPrimary("Switch", enabled = cOnline, onClick = {
                                            scope.launch {
                                                runCatching { app.hubApi.seamlessTransfer(node.nodeId, cid) }
                                                    .onSuccess {
                                                        msg = "Switched to $cname (${it["keysTransferred"] ?: 0} keys)"
                                                        vm.refreshFleetAndOverview()
                                                    }
                                                    .onFailure { err = it.message }
                                            }
                                        })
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
