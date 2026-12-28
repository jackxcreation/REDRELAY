package com.redrelay.android.ui.screens

import android.content.Intent
import android.widget.Toast
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.ui.graphics.Brush
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Assessment
import androidx.compose.material.icons.outlined.Backup
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.google.gson.GsonBuilder
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.BackupEntry
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.ui.PermissionStatusSnapshot
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChartPanel
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRLogEntry
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRSearchField
import com.redrelay.android.ui.design.RRSlider
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.theme.LocalRedRelayPalette
import com.redrelay.android.ui.design.RrIconBadge
import com.redrelay.android.ui.design.RrIconKind
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.rrLiquidGlass
import com.redrelay.android.ui.design.LiveChartSeries
import com.redrelay.android.ui.design.RrAnimatedGaugeRing
import com.redrelay.android.ui.design.RrLatencyPathVisualizer
import com.redrelay.android.ui.design.RrLivePulsePill
import com.redrelay.android.ui.design.RrActivityTimelineItem
import com.redrelay.android.ui.design.RrHubActivityTimelineItem
import com.redrelay.android.ui.design.RrLiveTrafficPulseBar
import com.redrelay.android.ui.design.parseAuditActivityLine
import com.redrelay.android.ui.design.RrMultiSeriesLiveChart
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrPullToRefresh
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.navigation.MoreRoute
import com.redrelay.android.ui.state.LiveUiCache
import com.redrelay.android.ui.state.RedRelayUiState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private data class DirectoryEntry(
    val route: MoreRoute,
    val category: String,
    val title: String,
    val subtitle: String,
    val iconKind: RrIconKind,
    val accent: Color,
    val badgeText: String? = null
)

@Composable
fun MoreMenuScreen(
    uiState: RedRelayUiState,
    permStatus: PermissionStatusSnapshot,
    recentRouteIds: List<String>,
    onNavigate: (MoreRoute) -> Unit
) {
    var search by remember { mutableStateOf("") }
    val permBadge = if (permStatus.essentialEdgeMissingCount > 0) "${permStatus.essentialEdgeMissingCount} Needed" else null
    val palette = LocalRedRelayPalette.current

    val directory = remember(uiState.config.hubUrl, permBadge, uiState.user?.isAdmin, palette) {
        buildList {
            // 1. Operations
            add(DirectoryEntry(MoreRoute.Performance, "Operations", "Performance & Latency", "Live RTT, probes & HotCache", RrIconKind.PERFORMANCE, palette.success))
            add(DirectoryEntry(MoreRoute.Reliability, "Operations", "Alerts & Reliability", "Live incidents, thresholds & webhook", RrIconKind.RELIABILITY, palette.warning))
            add(DirectoryEntry(MoreRoute.ActivityLogs, "Operations", "Activity & Logs", "Live audit stream & grouped errors", RrIconKind.ACTIVITY_LOGS, palette.info))
            add(DirectoryEntry(MoreRoute.Backups, "Operations", "Backup & Vault", "AES-256-GCM RRB3 & Offsite S3/R2", RrIconKind.BACKUP_VAULT, palette.purple))
            // 2. Access & Cloud
            add(DirectoryEntry(MoreRoute.TokensAndApps, "Access & Cloud", "Tokens, Apps & Firewall", "API keys, live SDK clients & IP rules", RrIconKind.TOKENS_KEYS, palette.crimson))
            add(DirectoryEntry(MoreRoute.AccountSecurity, "Access & Cloud", "Account & Security", "Profile, threat shield & sessions", RrIconKind.ACCOUNT_SHIELD, palette.success))
            add(DirectoryEntry(MoreRoute.DbLiveSwitch, "Access & Cloud", "DBs & Live Switch", "Opens in Redis Studio", RrIconKind.REDIS_STUDIO, palette.success, "REDIS"))
            add(DirectoryEntry(MoreRoute.Integrations("render"), "Access & Cloud", "Render Cloud", "Opens in Fleet Cloud tab", RrIconKind.CLOUD_BRIDGE, palette.info, "FLEET"))
            add(DirectoryEntry(MoreRoute.Integrations("github"), "Access & Cloud", "GitHub Runners", "Opens in Fleet Cloud tab", RrIconKind.CLOUD_BRIDGE, palette.crimson, "FLEET"))
            // 3. System
            add(DirectoryEntry(MoreRoute.Permissions, "System", "Android Permissions", "Runtime, GPS & battery controls", RrIconKind.SETTINGS_GEAR, palette.warning, permBadge))
            add(DirectoryEntry(MoreRoute.Diagnostics, "System", "Hardware Diagnostics", "Live thermal, CPU, RAM & network", RrIconKind.LOCAL_ENGINE, palette.info))
            add(DirectoryEntry(MoreRoute.Settings, "System", "Settings & Privacy", "Operating mode, theme & Hub URL", RrIconKind.SETTINGS_GEAR, palette.info))
            add(DirectoryEntry(MoreRoute.GuidesAndStatus, "System", "Guides & Hub Status", "Setup checklists & live Hub status", RrIconKind.SUPPORT_GUIDE, palette.success))
            add(DirectoryEntry(MoreRoute.Support, "System", "Support & Sponsor", "Tickets, inbox & creator tips", RrIconKind.SUPPORT_GUIDE, palette.purple))
            if (uiState.user?.isAdmin == true) {
                add(DirectoryEntry(MoreRoute.LegacyWebFallback("${uiState.config.hubUrl}/console", "Founder Web Vault"), "System", "Founder Web Vault", "Admin console web session", RrIconKind.ACCOUNT_SHIELD, palette.crimson))
            }
            add(DirectoryEntry(MoreRoute.LegacyWebFallback("${uiState.config.hubUrl}/console", "Web Console"), "System", "Web Compatibility View", "Authenticated web compatibility view", RrIconKind.WEB_CONSOLE, palette.textSecondary))
        }
    }

    val filtered = directory.filter {
        search.isBlank() ||
            it.title.contains(search, ignoreCase = true) ||
            it.subtitle.contains(search, ignoreCase = true) ||
            it.category.contains(search, ignoreCase = true)
    }
    val grouped = filtered.groupBy { it.category }

    val moreListState = rememberLazyListState()
    val moreScrolled by remember(moreListState) { derivedStateOf { moreListState.firstVisibleItemIndex > 0 || moreListState.firstVisibleItemScrollOffset > 8 } }
    val reducedMotion = rememberReducedMotion()
    val haptic = LocalHapticFeedback.current

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "More",
            subtitle = if (uiState.authenticated) "@${uiState.user?.username ?: "workspace"} · ${uiState.nodes.size} nodes" else "Local offline mode",
            elevatedOnScroll = moreScrolled
        )

        LazyColumn(
            state = moreListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            if (uiState.user?.isAdmin == true) {
                item {
                    StaggeredEntrance(index = 0) {
                        RRElevatedPanel(
                            borderColor = palette.crimson.copy(alpha = 0.55f)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onNavigate(MoreRoute.LegacyWebFallback("${uiState.config.hubUrl}/console", "Founder Web Vault"))
                                    },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp)
                            ) {
                                RrIconBadge(
                                    kind = RrIconKind.ACCOUNT_SHIELD,
                                    accent = palette.crimson,
                                    containerSize = 40.dp,
                                    iconSize = 20.dp
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text("Founder Admin Vault", style = MaterialTheme.typography.titleMedium, color = RrColors.TextPrimary)
                                    Text("Open privileged admin console & user governance", style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = RrColors.CrimsonBright, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }

            item {
                RRSearchField(
                    query = search,
                    onQueryChange = { search = it },
                    placeholder = "Search tools, alerts, backups, settings...",
                    modifier = Modifier.padding(horizontal = 16.dp)
                )
            }

            if (search.isBlank() && recentRouteIds.isNotEmpty()) {
                val recents = recentRouteIds.mapNotNull { rid -> directory.firstOrNull { it.route.id == rid } }
                if (recents.isNotEmpty()) {
                    item {
                        RRFlatSection(title = "Recently Visited") {
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                items(recents, key = { it.route.id }) { item ->
                                    RRChip(item.title, false, { onNavigate(item.route) }, item.accent)
                                }
                            }
                        }
                    }
                }
            }

            grouped.entries.forEach { (categoryName, entries) ->
                item(key = "group_$categoryName") {
                        Column {
                            RRFlatSection(title = categoryName) { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                entries.forEachIndexed { idx, entry ->
                                    if (idx > 0) RRDivider()
                                    val interaction = remember { MutableInteractionSource() }
                                    val pressed by interaction.collectIsPressedAsState()
                                    val scale by animateFloatAsState(
                                        targetValue = if (pressed) 0.985f else 1f,
                                        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
                                        label = "moreRowScale"
                                    )
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .graphicsLayer { scaleX = scale; scaleY = scale }
                                            .heightIn(min = 56.dp)
                                            .clickable(interactionSource = interaction, indication = null) {
                                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                onNavigate(entry.route)
                                            }
                                            .padding(horizontal = 14.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp)
                                    ) {
                                        RrIconBadge(
                                            kind = entry.iconKind,
                                            accent = entry.accent,
                                            containerSize = 36.dp,
                                            iconSize = 18.dp
                                        )
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(entry.title, style = MaterialTheme.typography.titleSmall, color = RrColors.TextPrimary)
                                            Text(entry.subtitle, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        }
                                        if (entry.badgeText != null) {
                                            val badgeAccent = when (entry.badgeText) {
                                                "FLEET" -> RrColors.Info
                                                "REDIS" -> RrColors.Success
                                                else -> RrColors.Warning
                                            }
                                            StatusPill(entry.badgeText, badgeAccent)
                                        }
                                        Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = RrColors.TextTertiary, modifier = Modifier.size(18.dp))
                                    }
                                }
                            }
                        }
                }
            }
        }
    }
}

private enum class LogsTab(val label: String) {
    LOCAL("Local Device"),
    HUB_ACTIVITY("Hub Activity"),
    HUB_ERRORS("Hub Errors"),
    TRACE("Trace ID"),
    INSIGHTS("Insights & Purge")
}

@Composable
fun ActivityLogsScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()

    val localLogs by app.auditLogger.logsFlow.collectAsState()
    var tab by remember { mutableStateOf(LogsTab.LOCAL) }
    var category by remember { mutableStateOf("ALL") }
    var levelFilter by remember { mutableStateOf("ALL") }
    var nodeFilter by remember { mutableStateOf("") }
    var errSource by remember { mutableStateOf("ALL") }
    var errStatusGroup by remember { mutableStateOf("ALL") }
    var errResolvedFilter by remember { mutableStateOf("open") } // open | all | resolved
    var errViewGrouped by remember { mutableStateOf(false) }
    var page by remember { mutableIntStateOf(1) }
    var totalPages by remember { mutableIntStateOf(1) }
    var search by remember { mutableStateOf("") }
    var traceIdInput by remember { mutableStateOf("") }
    var traceEvents by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var hubLogs by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("logs:hubLogs") ?: emptyList()) }
    var hubErrors by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("logs:hubErrors") ?: emptyList()) }
    var errGroups by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("logs:errGroups") ?: emptyList()) }
    var fullAnalytics by remember { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("logs:fullAnalytics")) }
    var logsAnalytics by remember { mutableStateOf<Map<*, *>?>(LiveUiCache.get("logs:overview")) }
    var analyticsRange by remember { mutableStateOf("24h") }
    var loading by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var errMsg by remember { mutableStateOf<String?>(null) }
    var okMsg by remember { mutableStateOf<String?>(null) }

    val saveLogExport = rememberExportSaver(
        onSaved = { okMsg = it },
        onError = { errMsg = it }
    )

    suspend fun loadHub(silent: Boolean = true) {
        if (!uiState.authenticated) return
        if (silent && syncInFlight) return
        val isCold = (tab == LogsTab.HUB_ACTIVITY && hubLogs.isEmpty()) || (tab == LogsTab.HUB_ERRORS && hubErrors.isEmpty())
        if (!silent && isCold) { loading = true; errMsg = null }
        syncInFlight = true
        try {
            coroutineScope {
                val analyticsJob = async { runCatching { app.hubApi.getLogsAnalytics(analyticsRange, nodeFilter) } }
                val listJob = when (tab) {
                    LogsTab.HUB_ACTIVITY -> async {
                        runCatching { app.hubApi.getActivityLogsFull(nodeFilter, category, levelFilter, analyticsRange, search, page, 50) }
                    }
                    LogsTab.HUB_ERRORS -> async {
                        runCatching { app.hubApi.getErrorLogsFull(nodeFilter, errSource, errStatusGroup, errResolvedFilter, analyticsRange, search, page, 50) }
                    }
                    else -> null
                }
                analyticsJob.await().onSuccess {
                    fullAnalytics = it
                    logsAnalytics = it["overview"] as? Map<*, *>
                    LiveUiCache.put("logs:fullAnalytics", it)
                    LiveUiCache.put("logs:overview", logsAnalytics)
                    lastSyncedAtMs = System.currentTimeMillis()
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent && listJob == null) errMsg = e.message ?: "Failed to load log analytics"
                }
                listJob?.await()?.onSuccess { res ->
                    if (tab == LogsTab.HUB_ACTIVITY) {
                        @Suppress("UNCHECKED_CAST")
                        val l = (res["logs"] as? List<Map<*, *>>).orEmpty()
                        hubLogs = l
                        LiveUiCache.put("logs:hubLogs", l)
                        totalPages = (res["pages"] as? Number)?.toInt()?.coerceAtLeast(1) ?: 1
                    } else if (tab == LogsTab.HUB_ERRORS) {
                        @Suppress("UNCHECKED_CAST")
                        val eList = (res["errors"] as? List<Map<*, *>>).orEmpty()
                        @Suppress("UNCHECKED_CAST")
                        val gList = (res["groups"] as? List<Map<*, *>>).orEmpty()
                        hubErrors = eList; errGroups = gList
                        LiveUiCache.put("logs:hubErrors", eList)
                        LiveUiCache.put("logs:errGroups", gList)
                        totalPages = (res["pages"] as? Number)?.toInt()?.coerceAtLeast(1) ?: 1
                    }
                    lastSyncedAtMs = System.currentTimeMillis()
                }?.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errMsg = e.message ?: "Failed to load hub logs"
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) errMsg = e.message ?: "Failed to load logs"
        } finally {
            if (!silent) loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(uiState.authenticated, tab, category, levelFilter, nodeFilter, errSource, errStatusGroup, errResolvedFilter, analyticsRange, page) {
        if (!uiState.authenticated) return@LaunchedEffect
        if (tab == LogsTab.HUB_ACTIVITY || tab == LogsTab.HUB_ERRORS) {
            loadHub(silent = hubLogs.isNotEmpty() || hubErrors.isNotEmpty())
        } else {
            runCatching { app.hubApi.getLogsAnalytics(analyticsRange, nodeFilter) }
                .onSuccess {
                    fullAnalytics = it
                    logsAnalytics = it["overview"] as? Map<*, *>
                    lastSyncedAtMs = System.currentTimeMillis()
                }
        }
    }

    LaunchedEffect(uiState.authenticated, liveEnabled, tab, page, category, levelFilter, nodeFilter, errSource, errStatusGroup, errResolvedFilter, analyticsRange, search) {
        if (!uiState.authenticated || !liveEnabled || page != 1) return@LaunchedEffect
        if (tab != LogsTab.HUB_ACTIVITY && tab != LogsTab.HUB_ERRORS) return@LaunchedEffect
        while (true) {
            delay(5000L)
            loadHub(silent = true)
        }
    }

    val logsListState = rememberLazyListState()
    val logsScrolled by remember(logsListState) { derivedStateOf { logsListState.firstVisibleItemIndex > 0 || logsListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Activity & Logs",
            subtitle = "Audit trail, correlation trace & errors",
            elevatedOnScroll = logsScrolled,
            onBack = onBack,
            trailingActions = {
                if (uiState.authenticated && (tab == LogsTab.HUB_ACTIVITY || tab == LogsTab.HUB_ERRORS)) {
                    RrLivePulsePill(
                        isLive = liveEnabled,
                        isSyncing = syncInFlight,
                        lastSyncedAtMs = lastSyncedAtMs,
                        onToggle = { liveEnabled = !liveEnabled }
                    )
                }
                RRButtonSecondary(
                    text = if (tab == LogsTab.HUB_ERRORS || tab == LogsTab.HUB_ACTIVITY) "CSV" else "Export",
                    icon = Icons.Outlined.Download,
                    onClick = {
                        if (uiState.authenticated && (tab == LogsTab.HUB_ERRORS || tab == LogsTab.HUB_ACTIVITY)) {
                            val type = if (tab == LogsTab.HUB_ERRORS) "errors" else "activity"
                            scope.launch {
                                runCatching {
                                    app.hubApi.exportHubLogs(type, "csv", analyticsRange, category, levelFilter, errSource, errResolvedFilter)
                                }.onSuccess { res ->
                                    val fname = res["filename"]?.toString() ?: "redrelay-$type.csv"
                                    val txt = res["content"]?.toString().orEmpty()
                                    saveLogExport(fname, txt)
                                }.onFailure { errMsg = it.message }
                            }
                        } else {
                            shareTextExport(context, "RedRelay Local Audit Logs", localLogs.take(200).joinToString("\n").ifBlank { "No local events logged." })
                        }
                    }
                )
            }
        )

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { loadHub(silent = false) } },
            enabled = uiState.authenticated && tab != LogsTab.LOCAL,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = logsListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            item {
                val visibleTabs = if (uiState.authenticated) LogsTab.entries else listOf(LogsTab.LOCAL)
                RRSubNavigation(visibleTabs.map { it to it.label }, tab, { tab = it })
            }

            if (errMsg != null) item { RRAlertBanner(errMsg!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadHub() } }, onDismiss = { errMsg = null }) }
            if (okMsg != null) item { RRAlertBanner(okMsg!!, AlertBannerSeverity.SUCCESS, onDismiss = { okMsg = null }) }

            if (uiState.authenticated && tab != LogsTab.LOCAL && logsAnalytics != null) {
                val ov = logsAnalytics!!
                item {
                    Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRFilterBar(
                            options = listOf("1h", "6h", "24h", "7d", "30d", "all").map { FilterChipOption(it, it) },
                            selected = analyticsRange,
                            onSelect = { analyticsRange = it }
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRMetricTile("Audit Events", "${ov["rangeAuditCount"] ?: 0}", "Warn ${ov["rangeWarnCount"] ?: 0}", RrColors.Info, Modifier.weight(1f))
                            RRMetricTile("Errors", "${ov["rangeErrorCount"] ?: 0}", "Unresolved ${ov["rangeUnresolvedErrors"] ?: 0}", RrColors.Danger, Modifier.weight(1f))
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRMetricTile("Error Rate", "${ov["errorRatePct"] ?: 0}%", "Open alerts ${ov["openAlerts"] ?: 0}", RrColors.Warning, Modifier.weight(1f))
                            RRMetricTile("Sessions", "${ov["activeSessions"] ?: 0}", "Nodes ${ov["nodes"] ?: 0} / Tokens ${ov["tokens"] ?: 0}", RrColors.Success, Modifier.weight(1f))
                        }
                    }
                }
            }

            when (tab) {
                LogsTab.LOCAL -> {
                    item {
                        Row(modifier = Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRSearchField(search, { search = it }, "Filter local audit logs...", Modifier.weight(1f))
                            RRButtonSecondary("Clear", onClick = { app.auditLogger.clear(); okMsg = "Cleared local log ring" })
                        }
                    }
                    val filtered = localLogs.filter { search.isBlank() || it.contains(search, ignoreCase = true) }
                    if (filtered.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.History, "No Local Events", "Local Redis & daemon events appear here.") }
                    } else {
                        val shown = filtered.take(100)
                        itemsIndexed(shown, key = { idx, line -> "loc_${idx}_${line.hashCode()}" }) { idx, line ->
                            val parsed = remember(line) { parseAuditActivityLine(line) }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .rrLiquidGlass(shape = RrShapes.small, elevated = false)
                            ) {
                                RrActivityTimelineItem(
                                    event = parsed,
                                    isNewest = idx == 0,
                                    showConnector = false
                                )
                            }
                        }
                    }
                }
                LogsTab.HUB_ACTIVITY -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRSearchField(search, { search = it }, "Search actor, IP, message...")
                            RRFilterBar(
                                options = listOf("ALL", "AUTH", "SESSION", "PASSWORD", "TOKEN", "DB", "DEVICE", "CONFIG", "CLI", "BACKUP", "SYSTEM").map { FilterChipOption(it, it) },
                                selected = category,
                                onSelect = { category = it; page = 1 }
                            )
                            RRFilterBar(
                                options = listOf("ALL", "info", "warn", "error").map { FilterChipOption(it, "LVL: $it") },
                                selected = levelFilter,
                                onSelect = { levelFilter = it; page = 1 }
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonSecondary("Export JSON", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.exportHubLogs("activity", "json", analyticsRange, category, levelFilter) }
                                            .onSuccess { saveLogExport(it["filename"]?.toString() ?: "redrelay-activity.json", it["content"]?.toString().orEmpty()) }
                                            .onFailure { errMsg = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                            }
                        }
                    }
                    if (loading) item { RRLoadingSkeleton(4) }
                    else if (hubLogs.isEmpty()) item { RREmptyState(Icons.Outlined.History, "No Activity Logs", "No matching MongoDB audit logs.") }
                    else {
                        itemsIndexed(hubLogs, key = { idx, row -> (row["id"] ?: row["_id"])?.toString() ?: "hub_$idx" }) { idx, row ->
                            val cid = row["correlationId"]?.toString().orEmpty()
                            val actorLine = listOfNotNull(
                                row["actor"]?.toString()?.takeIf { it.isNotBlank() },
                                row["ip"]?.toString()?.takeIf { it.isNotBlank() },
                                cid.takeIf { it.isNotBlank() }?.let { "cid:$it" }
                            ).joinToString(" · ")
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .rrLiquidGlass(shape = RrShapes.small, elevated = false)
                            ) {
                                RrHubActivityTimelineItem(
                                    timestamp = row["timestamp"]?.toString().orEmpty(),
                                    category = row["category"]?.toString() ?: "LOG",
                                    message = row["message"]?.toString().orEmpty(),
                                    actor = actorLine.ifBlank { null },
                                    level = row["level"]?.toString(),
                                    isNewest = idx == 0,
                                    showConnector = false
                                )
                            }
                        }
                        if (totalPages > 1) {
                            item {
                                Row(modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    RRButtonSecondary("Prev", enabled = page > 1, onClick = { page-- })
                                    Text("Page $page / $totalPages", style = MaterialTheme.typography.labelMedium)
                                    RRButtonSecondary("Next", enabled = page < totalPages, onClick = { page++ })
                                }
                            }
                        }
                    }
                }
                LogsTab.HUB_ERRORS -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRSearchField(search, { search = it }, "Filter errors by path, code, message...")
                            RRFilterBar(
                                options = listOf("open" to "Open Only", "all" to "All", "resolved" to "Resolved").map { FilterChipOption(it.first, it.second) },
                                selected = errResolvedFilter,
                                onSelect = { errResolvedFilter = it; page = 1 }
                            )
                            RRFilterBar(
                                options = listOf("ALL", "hub", "gateway", "agent", "ws", "auth", "db").map { FilterChipOption(it, it.uppercase()) },
                                selected = errSource,
                                onSelect = { errSource = it; page = 1 }
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRChip("Grouped", errViewGrouped, { errViewGrouped = true }, RrColors.Purple)
                                RRChip("Raw List", !errViewGrouped, { errViewGrouped = false }, RrColors.Info)
                                RRButtonSecondary("Resolve All", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.bulkResolveErrors() }
                                            .onSuccess { okMsg = "All errors marked resolved"; loadHub() }
                                            .onFailure { errMsg = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Clear All", contentColor = RrColors.Danger, onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.clearAllErrors() }
                                            .onSuccess { okMsg = "Cleared all errors"; loadHub() }
                                            .onFailure { errMsg = it.message }
                                    }
                                })
                            }
                        }
                    }
                    if (loading) item { RRLoadingSkeleton(3) }
                    else if (errViewGrouped && errGroups.isNotEmpty()) {
                        item {
                            RRGroupedList {
                                errGroups.forEachIndexed { idx, g ->
                                    if (idx > 0) RRDivider()
                                    val code = g["code"]?.toString().orEmpty()
                                    val path = g["path"]?.toString().orEmpty()
                                    Row(modifier = Modifier.fillMaxWidth().padding(14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text("${code.ifBlank { "ERROR" }} • ${g["count"] ?: 0} hits", style = MaterialTheme.typography.titleSmall, color = RrColors.Danger)
                                            Text(path, style = MaterialTheme.typography.bodySmall)
                                        }
                                        RRButtonSecondary("Resolve Group", onClick = {
                                            scope.launch {
                                                runCatching { app.hubApi.bulkResolveErrors(code = code.ifBlank { null }, path = path.ifBlank { null }) }
                                                    .onSuccess { okMsg = "Resolved error group"; loadHub() }
                                                    .onFailure { errMsg = it.message }
                                            }
                                        })
                                    }
                                }
                            }
                        }
                    } else if (hubErrors.isEmpty()) item { RREmptyState(Icons.Outlined.History, "Zero Errors", "No persisted Hub errors recorded.") }
                    else item {
                        RRGroupedList {
                            hubErrors.forEachIndexed { idx, row ->
                                if (idx > 0) RRDivider()
                                val eid = row["id"]?.toString() ?: row["_id"]?.toString().orEmpty()
                                val resolved = row["resolved"] == true
                                val cid = row["correlationId"]?.toString().orEmpty()
                                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                        StatusPill("${row["statusCode"] ?: 500} ${row["source"] ?: "hub"}", if (resolved) RrColors.Success else RrColors.Danger)
                                        Text(row["timestamp"]?.toString()?.take(19)?.replace("T", " ") ?: "", style = MaterialTheme.typography.labelMedium, color = RrColors.TextTertiary)
                                    }
                                    Text(row["message"]?.toString().orEmpty(), style = MaterialTheme.typography.bodyMedium, color = RrColors.TextPrimary)
                                    Text("${row["path"] ?: ""} ${if (cid.isNotBlank()) "• $cid" else ""}", style = MaterialTheme.typography.labelMedium)
                                    if (eid.isNotBlank()) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            RRButtonSecondary(if (resolved) "Reopen" else "Resolve", onClick = {
                                                scope.launch { runCatching { app.hubApi.resolveError(eid, !resolved) }.onSuccess { loadHub() }.onFailure { errMsg = it.message } }
                                            }, modifier = Modifier.weight(1f))
                                            if (cid.isNotBlank()) {
                                                RRButtonSecondary("Trace", onClick = {
                                                    traceIdInput = cid; tab = LogsTab.TRACE
                                                })
                                            }
                                            RRButtonSecondary("Delete", contentColor = RrColors.Danger, onClick = {
                                                scope.launch { runCatching { app.hubApi.deleteError(eid) }.onSuccess { loadHub() }.onFailure { errMsg = it.message } }
                                            })
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                LogsTab.TRACE -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRTextInput(traceIdInput, { traceIdInput = it }, "Correlation Trace ID")
                            RRButtonPrimary("Lookup Correlation Trace", onClick = {
                                if (traceIdInput.isBlank()) return@RRButtonPrimary
                                scope.launch {
                                    runCatching { app.hubApi.traceCorrelation(traceIdInput.trim()) }
                                        .onSuccess { res ->
                                            @Suppress("UNCHECKED_CAST")
                                            traceEvents = (res["timeline"] as? List<Map<*, *>>)
                                                ?: (res["events"] as? List<Map<*, *>>).orEmpty()
                                            if (traceEvents.isEmpty()) okMsg = "No matching events for trace ID"
                                        }
                                        .onFailure { errMsg = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }
                    if (traceEvents.isNotEmpty()) {
                        item {
                            RRGroupedList {
                                traceEvents.forEachIndexed { idx, ev ->
                                    if (idx > 0) RRDivider()
                                    RRLogEntry(
                                        timestamp = ev["timestamp"]?.toString()?.take(19) ?: "",
                                        badge = ev["category"]?.toString() ?: ev["source"]?.toString() ?: "TRACE",
                                        message = ev["message"]?.toString().orEmpty(),
                                        accent = RrColors.Purple
                                    )
                                }
                            }
                        }
                    }
                }
                LogsTab.INSIGHTS -> {
                    item {
                        RRFlatSection(title = "Retention & Storage Purge") {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonSecondary("Purge Resolved Errors", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.purgeHubLogs("resolved_errors") }
                                            .onSuccess { okMsg = "Purged ${it["deleted"] ?: 0} resolved errors" }
                                            .onFailure { errMsg = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                                RRButtonSecondary("Purge Old Errors (>14d)", contentColor = RrColors.Warning, onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.purgeHubLogs("old_errors", 14) }
                                            .onSuccess { okMsg = "Purged ${it["deleted"] ?: 0} old errors" }
                                            .onFailure { errMsg = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                                RRButtonSecondary("Purge Old Activity (>30d)", contentColor = RrColors.Danger, onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.purgeHubLogs("old_activity", 30) }
                                            .onSuccess { okMsg = "Purged ${it["deleted"] ?: 0} old activity entries" }
                                            .onFailure { errMsg = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }
                    }
                    @Suppress("UNCHECKED_CAST")
                    val byCat = (fullAnalytics?.get("byCategory") as? List<Map<*, *>>).orEmpty()
                    if (byCat.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Activity by Category ($analyticsRange)") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                byCat.forEachIndexed { idx, c ->
                                    if (idx > 0) RRDivider()
                                    KeyValueRow(c["_id"]?.toString() ?: c["category"]?.toString() ?: "--", "${c["count"] ?: 0} events", RrColors.Info)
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

private enum class PerfTab(val label: String) {
    LIVE("Live & DBs"),
    PROBE("Probe Studio"),
    SLOWLOG("Slowlog & Cmds"),
    INSIGHTS("Insights & Cache"),
    PROM("Prometheus")
}

@Composable
fun PerformanceScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }
    val node = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    var perfTab by remember { mutableStateOf(PerfTab.LIVE) }
    val perfCacheKey = "perf_${node?.nodeId ?: "none"}"
    var perfData by remember(perfCacheKey) { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("$perfCacheKey:data")) }
    var probeRes by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var selectedProfile by remember { mutableStateOf("mixed_rw") }
    var probeDb by remember { mutableIntStateOf(0) }
    var probeSamples by remember { mutableFloatStateOf(20f) }
    var probeConcurrency by remember { mutableFloatStateOf(2f) }
    var probePayloadBytes by remember { mutableIntStateOf(128) }
    var analyzeDbIdx by remember { mutableIntStateOf(0) }
    var analyzeRes by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var promText by remember { mutableStateOf<String?>(null) }
    var slowlog by remember(perfCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$perfCacheKey:slow") ?: emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var runningProbe by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    val savePerfFile = rememberExportSaver(
        onSaved = { msg = it },
        onError = { err = it }
    )

    suspend fun refreshPerf(silent: Boolean = true) {
        if (!uiState.authenticated || node == null) return
        if (silent && syncInFlight) return
        if (!silent && perfData == null) { loading = true; err = null }
        syncInFlight = true
        try {
            coroutineScope {
                val perfDef = async { runCatching { app.hubApi.getNodePerformance(node.nodeId) } }
                val slowDef = async { runCatching { app.hubApi.getPerfSlowlog(node.nodeId, 40) } }
                val promDef = if (perfTab == PerfTab.PROM) {
                    async { runCatching { app.hubApi.getPerfPrometheus(node.nodeId) } }
                } else null

                val perfRes = perfDef.await()
                val slowRes = slowDef.await()
                val promRes = promDef?.await()

                val errors = mutableListOf<String>()
                perfRes.onSuccess { data ->
                    perfData = data
                    LiveUiCache.put("$perfCacheKey:data", data)
                    lastSyncedAtMs = System.currentTimeMillis()
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load performance")
                }

                slowRes.onSuccess { slRes ->
                    @Suppress("UNCHECKED_CAST")
                    val sl = (slRes["entries"] as? List<Map<*, *>>).orEmpty()
                    slowlog = sl
                    LiveUiCache.put("$perfCacheKey:slow", sl)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    val red = node.rawMap["redis"] as? Map<*, *>
                    @Suppress("UNCHECKED_CAST")
                    slowlog = (red?.get("slowlog") as? List<Map<*, *>>).orEmpty()
                    if (!silent && perfData == null) errors.add(e.message ?: "Failed to load slowlog")
                }

                promRes?.onSuccess {
                    promText = it["content"]?.toString()
                }?.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load Prometheus metrics")
                }

                if (!silent && errors.isNotEmpty()) {
                    err = errors.joinToString(" · ")
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) err = e.message ?: "Failed to load performance"
        } finally {
            if (!silent) loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(node?.nodeId, perfTab) { refreshPerf(silent = perfData != null) }

    LaunchedEffect(uiState.authenticated, node?.nodeId, perfTab, liveEnabled) {
        if (!uiState.authenticated || node == null || !liveEnabled || perfTab != PerfTab.LIVE) return@LaunchedEffect
        while (true) {
            delay(5000L)
            refreshPerf(silent = true)
        }
    }

    val perfListState = rememberLazyListState()
    val perfScrolled by remember(perfListState) { derivedStateOf { perfListState.firstVisibleItemIndex > 0 || perfListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Performance & Latency",
            subtitle = node?.nodeName ?: "Select a fleet node",
            elevatedOnScroll = perfScrolled,
            onBack = onBack,
            trailingActions = {
                if (uiState.authenticated && node != null) {
                    RrLivePulsePill(
                        isLive = liveEnabled,
                        isSyncing = syncInFlight,
                        lastSyncedAtMs = lastSyncedAtMs,
                        onToggle = { liveEnabled = !liveEnabled }
                    )
                }
            }
        )

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { refreshPerf(silent = false) } },
            enabled = uiState.authenticated && node != null,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = perfListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { refreshPerf() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            if (!uiState.authenticated || node == null) {
                item { RREmptyState(Icons.Outlined.Assessment, "No Remote Node Selected", "Sign in and select a node to measure E2E latency & benchmarks.") }
                return@LazyColumn
            }

            item {
                RRSubNavigation(PerfTab.entries.map { it to it.label }, perfTab, { perfTab = it })
            }

            if (loading && perfData == null) {
                item { RRLoadingSkeleton(4) }
            } else {
                val scoreMap = perfData?.get("score") as? Map<*, *>
                val scoreNum = (scoreMap?.get("score") as? Number)?.toInt()
                val grade = scoreMap?.get("grade")?.toString() ?: "--"
                @Suppress("UNCHECKED_CAST")
                val insights = (scoreMap?.get("insights") as? List<Map<*, *>>).orEmpty()
                val lat = perfData?.get("latency") as? Map<*, *>
                val rtt = lat?.get("hub_agent_rtt_ms") as? Map<*, *>
                val red = lat?.get("redis_ms") as? Map<*, *>
                val redMeta = perfData?.get("redis") as? Map<*, *>
                val hc = perfData?.get("hotCache") as? Map<*, *>
                @Suppress("UNCHECKED_CAST")
                val waterfalls = (lat?.get("waterfalls") as? List<Map<*, *>>).orEmpty()
                val rttSeries = waterfalls.mapNotNull { (it["hub_agent_rtt_ms"] as? Number)?.toFloat() }.reversed()
                @Suppress("UNCHECKED_CAST")
                val histogram = (perfData?.get("histogram") as? List<Map<*, *>>).orEmpty()
                @Suppress("UNCHECKED_CAST")
                val dbDeck = (perfData?.get("dbs") as? List<Map<*, *>>).orEmpty()

                when (perfTab) {
                    PerfTab.LIVE -> {
                        if (scoreNum != null) {
                            item {
                                RRElevatedPanel {
                                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Column {
                                            Text("Performance Health Score", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                                            Text("$scoreNum / 100  (Grade $grade)", style = MaterialTheme.typography.titleLarge, color = if (scoreNum >= 80) RrColors.Success else RrColors.Warning)
                                        }
                                        StatusPill(grade, if (scoreNum >= 80) RrColors.Success else RrColors.Warning)
                                    }
                                    insights.take(2).forEach { ins ->
                                        Spacer(Modifier.height(6.dp))
                                        Text("• ${ins["text"] ?: ""}", style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary)
                                    }
                                }
                            }
                        }

                        item {
                            Row(modifier = Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                RRMetricTile("P50 RTT", rtt?.get("p50")?.let { "${it} ms" } ?: "--", "P95 ${rtt?.get("p95") ?: "--"} / P99 ${rtt?.get("p99") ?: "--"} ms", RrColors.Info, Modifier.weight(1f))
                                RRMetricTile("Redis Exec P50", red?.get("p50")?.let { "${it} ms" } ?: "--", "Err ${lat?.get("errorRatePct") ?: 0}%", RrColors.Success, Modifier.weight(1f))
                            }
                        }

                        item {
                            val lt = uiState.liveTelemetry
                            val wfHubPhone = waterfalls.mapNotNull { (it["hub_agent_rtt_ms"] as? Number)?.toFloat() }.reversed()
                            val wfRedis = waterfalls.mapNotNull { (it["redis_ms"] as? Number)?.toFloat() }.reversed()
                            val wfE2e = waterfalls.map { w ->
                                val tot = (w["total_ms"] as? Number)?.toFloat()
                                val ha = (w["hub_agent_rtt_ms"] as? Number)?.toFloat() ?: 0f
                                val rm = (w["redis_ms"] as? Number)?.toFloat() ?: 0f
                                val hp = (w["hub_processing_ms"] as? Number)?.toFloat() ?: 0f
                                tot ?: (lt.latestSdkHubRttMs + hp + ha + rm)
                            }.reversed()

                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                RrLatencyPathVisualizer(
                                    sdkToHubMs = lt.latestSdkHubRttMs,
                                    hubToPhoneMs = wfHubPhone.lastOrNull() ?: lt.latestHubPhoneRttMs,
                                    redisExecMs = wfRedis.lastOrNull() ?: lt.latestRedisExecMs,
                                    totalE2eMs = wfE2e.lastOrNull() ?: lt.latestSdkE2eRttMs,
                                    isLive = liveEnabled
                                )
                                RrMultiSeriesLiveChart(
                                    title = "RTT Breakdown (SDK E2E vs Hub→Phone vs Redis)",
                                    subtitle = "Live waterfall & round-trip stream",
                                    series = listOf(
                                        LiveChartSeries("SDK E2E", RrColors.Crimson, if (wfE2e.size >= 2) wfE2e else lt.sdkE2eRttSeries, "ms", wfE2e.lastOrNull() ?: lt.latestSdkE2eRttMs),
                                        LiveChartSeries("Hub→Phone", RrColors.Info, if (wfHubPhone.size >= 2) wfHubPhone else lt.hubToPhoneRttSeries, "ms", wfHubPhone.lastOrNull() ?: lt.latestHubPhoneRttMs),
                                        LiveChartSeries("Redis Exec", RrColors.Success, if (wfRedis.size >= 2) wfRedis else lt.redisExecMsSeries, "ms", wfRedis.lastOrNull() ?: lt.latestRedisExecMs)
                                    ),
                                    unit = "ms",
                                    isLive = liveEnabled
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    val hcRate = (hc?.get("hitRatePct") as? Number)?.toFloat() ?: lt.hotCacheHitPct ?: 100f
                                    RrAnimatedGaugeRing(
                                        title = "Redis Hit Rate",
                                        valueText = "${"%.1f".format(lt.latestCacheHitPct)}%",
                                        subtitle = "Keyspace cache",
                                        fraction = lt.latestCacheHitPct / 100f,
                                        accent = RrColors.Success,
                                        isLive = liveEnabled,
                                        modifier = Modifier.weight(1f)
                                    )
                                    RrAnimatedGaugeRing(
                                        title = "Hub HotCache",
                                        valueText = "${"%.1f".format(hcRate)}%",
                                        subtitle = "${hc?.get("nodeKeys") ?: 0} cached keys",
                                        fraction = hcRate / 100f,
                                        accent = RrColors.Info,
                                        secondaryAccent = RrColors.Purple,
                                        isLive = liveEnabled,
                                        modifier = Modifier.weight(1f)
                                    )
                                }
                                RrMultiSeriesLiveChart(
                                    title = "Live Throughput (Ops, Write In & Read Out)",
                                    subtitle = "Synced live from ${node.nodeName}",
                                    series = listOf(
                                        LiveChartSeries("Ops", RrColors.Success, lt.opsSeries, "ops/s", lt.latestOpsPerSec),
                                        LiveChartSeries("Write In", RrColors.Crimson, lt.writeInSeries, "/s", lt.latestWriteInPerSec),
                                        LiveChartSeries("Read Out", RrColors.Info, lt.readOutSeries, "/s", lt.latestReadOutPerSec)
                                    ),
                                    unit = "ops/s",
                                    isLive = liveEnabled
                                )
                                RrLiveTrafficPulseBar(
                                    writeInPerSec = lt.latestWriteInPerSec,
                                    readOutPerSec = lt.latestReadOutPerSec,
                                    totalWrites = lt.totalWrites,
                                    totalReads = lt.totalReads,
                                    downKbps = lt.latestDownKbps,
                                    upKbps = lt.latestUpKbps,
                                    isLive = liveEnabled
                                )
                            }
                        }

                        if (dbDeck.isNotEmpty()) {
                            item {
                                RRFlatSection(title = "Per-DB Live Ping Deck") {
                                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        items(dbDeck.filter { ((it["keys"] as? Number)?.toLong() ?: 0L) > 0 || it["configured"] == true }.ifEmpty { dbDeck.take(4) }, key = { (it["db"] as? Number)?.toInt() ?: 0 }) { d ->
                                            val dbNum = (d["db"] as? Number)?.toInt() ?: 0
                                            RRButtonSecondary("Ping DB$dbNum (${d["keys"] ?: 0}k)", onClick = {
                                                scope.launch {
                                                    runCatching { app.hubApi.pingDb(node.nodeId, dbNum) }
                                                        .onSuccess { msg = "DB$dbNum PONG: RTT ${it["rttMs"] ?: "--"}ms (Redis ${it["redisMs"] ?: "--"}ms)" }
                                                        .onFailure { err = it.message }
                                                }
                                            })
                                        }
                                    }
                                }
                            }
                        }

                        if (histogram.isNotEmpty()) {
                            item {
                                val maxCount = (histogram.maxOfOrNull { (it["count"] as? Number)?.toInt() ?: 0 } ?: 1).coerceAtLeast(1)
                                RRFlatSection(title = "Latency Histogram") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    histogram.forEachIndexed { idx, bucket ->
                                        if (idx > 0) RRDivider()
                                        val cnt = (bucket["count"] as? Number)?.toInt() ?: 0
                                        val frac = (cnt.toFloat() / maxCount).coerceIn(0f, 1f)
                                        Row(
                                            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 9.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                                        ) {
                                            Text(bucket["label"]?.toString().orEmpty(), style = MaterialTheme.typography.labelMedium, modifier = Modifier.weight(0.28f))
                                            Box(modifier = Modifier.weight(0.56f).height(8.dp).clip(RrShapes.extraSmall).background(RrColors.SurfaceInset)) {
                                                Box(modifier = Modifier.fillMaxWidth(frac).fillMaxHeight().background(RrColors.Info))
                                            }
                                            Text("$cnt", style = MaterialTheme.typography.labelMedium, color = RrColors.TextPrimary, modifier = Modifier.weight(0.16f))
                                        }
                                    }
                                }
                            }
                        }
                    }

                    PerfTab.PROBE -> {
                        item {
                            RRFlatSection(title = "E2E Workload Probe Studio", subtitle = "Runs live E2E Hub, Edge & Redis benchmarks") {
                                RRFilterBar(
                                    options = listOf(
                                        FilterChipOption("ping_burst", "PING Burst", RrColors.Info),
                                        FilterChipOption("mixed_rw", "50/50 R/W", RrColors.Success),
                                        FilterChipOption("read_heavy", "80/20 Read", RrColors.Purple),
                                        FilterChipOption("write_heavy", "Write Stress", RrColors.Warning),
                                        FilterChipOption("hash_ops", "Hash Session", RrColors.Info),
                                        FilterChipOption("pipeline_batch", "5x Pipeline", RrColors.Crimson)
                                    ),
                                    selected = selectedProfile,
                                    onSelect = { selectedProfile = it }
                                )
                                Spacer(Modifier.height(8.dp))
                                RRSlider("Sample Count", probeSamples, "${probeSamples.toInt()} probes", 5f..60f, { probeSamples = it })
                                RRSlider("Concurrency", probeConcurrency, "${probeConcurrency.toInt()}x parallel", 1f..8f, { probeConcurrency = it })
                                RRFilterBar(
                                    options = listOf(16, 128, 512, 2048).map { b -> FilterChipOption(b.toString(), "${b}B Payload") },
                                    selected = probePayloadBytes.toString(),
                                    onSelect = { probePayloadBytes = it.toIntOrNull() ?: 128 }
                                )
                                Spacer(Modifier.height(10.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRButtonPrimary(
                                        text = "Run Probe",
                                        actionState = if (runningProbe) RrActionState.LOADING else RrActionState.IDLE,
                                        onClick = {
                                            runningProbe = true; err = null
                                            scope.launch {
                                                runCatching {
                                                    app.hubApi.runPerfProbeFull(
                                                        nodeId = node.nodeId,
                                                        profile = selectedProfile,
                                                        db = probeDb,
                                                        samples = probeSamples.toInt(),
                                                        concurrency = probeConcurrency.toInt(),
                                                        payloadBytes = probePayloadBytes
                                                    )
                                                }.onSuccess {
                                                    val pMap = (it["probe"] as? Map<*, *>)?.entries?.associate { e -> e.key.toString() to e.value }
                                                    probeRes = pMap ?: it
                                                    val s = probeRes?.get("succeeded") ?: it["succeeded"]
                                                    val r = probeRes?.get("samplesRequested") ?: it["samplesRequested"]
                                                    msg = "Probe finished ($s/$r)"
                                                    refreshPerf()
                                                }.onFailure { err = it.message }
                                                runningProbe = false
                                            }
                                        },
                                        modifier = Modifier.weight(1f)
                                    )
                                    RRButtonSecondary("Reset Stats", onClick = {
                                        scope.launch { runCatching { app.hubApi.resetPerfMetrics(node.nodeId) }.onSuccess { msg = "Metrics reset"; refreshPerf() } }
                                    })
                                }
                                probeRes?.let { pr ->
                                    val prRtt = (pr["rtt"] as? Map<*, *>) ?: (pr["hub_agent_rtt_ms"] as? Map<*, *>)
                                    Spacer(Modifier.height(8.dp))
                                    Text(
                                        "Ops/s: ${pr["opsPerSec"] ?: "--"} • P50 ${prRtt?.get("p50") ?: "--"}ms • P95 ${prRtt?.get("p95") ?: "--"}ms • Jitter ${prRtt?.get("jitterMs") ?: "--"}ms",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = RrColors.Success
                                    )
                                }
                            }
                        }
                    }

                    PerfTab.SLOWLOG -> {
                        item {
                            RRFlatSection(title = "Persistence & Slowlog (${slowlog.size})") {
                                RRGroupedList(horizontalPadding = 0.dp) {
                                    KeyValueRow("Last BGSAVE", redMeta?.get("rdbLastBgsaveStatus")?.toString() ?: "unknown")
                                    RRDivider()
                                    KeyValueRow("AOF Persistence", if (redMeta?.get("aofEnabled") == true) "Enabled (${redMeta["aofLastWriteStatus"] ?: "ok"})" else "Disabled")
                                    RRDivider()
                                    KeyValueRow("Fragmentation Ratio", redMeta?.get("fragmentationRatio")?.toString() ?: "--")
                                }
                                Spacer(Modifier.height(8.dp))
                                RRButtonSecondary("Clear Slowlog", onClick = {
                                    scope.launch { runCatching { app.hubApi.resetPerfSlowlog(node.nodeId) }.onSuccess { slowlog = emptyList(); msg = "Slowlog cleared" } }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                            if (slowlog.isEmpty()) {
                                RRAlertBanner("Zero slow commands recorded.", AlertBannerSeverity.INFO)
                            } else {
                                RRGroupedList {
                                    slowlog.forEachIndexed { idx, s ->
                                        if (idx > 0) RRDivider()
                                        val dur = s["durationMs"]?.toString()?.let { "${it} ms" } ?: "${s["durationUs"] ?: 0} µs"
                                        KeyValueRow(s["command"]?.toString() ?: s["cmd"]?.toString() ?: "CMD", dur, RrColors.Warning)
                                    }
                                }
                            }
                        }
                    }

                    PerfTab.INSIGHTS -> {
                        item {
                            RRFlatSection(title = "DB Space Insights & HotCache") {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRTextInput(analyzeDbIdx.toString(), { analyzeDbIdx = it.toIntOrNull()?.coerceIn(0, 31) ?: 0 }, "DB (0–31)", modifier = Modifier.weight(0.35f))
                                    RRButtonPrimary("Analyze DB", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.analyzePerfDb(node.nodeId, analyzeDbIdx) }
                                                .onSuccess { analyzeRes = it; msg = "Analyzed DB $analyzeDbIdx" }
                                                .onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(0.65f))
                                }
                                Spacer(Modifier.height(8.dp))
                                RRButtonSecondary("Flush Hub Read HotCache", onClick = {
                                    scope.launch { runCatching { app.hubApi.flushPerfHotcache(node.nodeId) }.onSuccess { msg = "Flushed HotCache"; refreshPerf() } }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                            if (hc != null) {
                                Spacer(Modifier.height(10.dp))
                                RRGroupedList {
                                    KeyValueRow("Node Cached Keys", "${hc["nodeKeys"] ?: 0}")
                                    RRDivider()
                                    KeyValueRow("Hit Rate", "${hc["hitRatePct"] ?: 100}%", RrColors.Success)
                                    RRDivider()
                                    KeyValueRow("Hits / Misses / Evictions", "${hc["hits"] ?: 0} / ${hc["misses"] ?: 0} / ${hc["evictions"] ?: 0}")
                                }
                            }
                            analyzeRes?.let { ar ->
                                Spacer(Modifier.height(10.dp))
                                RRGroupedList {
                                    KeyValueRow("DB Size", "${ar["dbsize"] ?: 0}")
                                    RRDivider()
                                    KeyValueRow("Sampled Bytes", "${ar["sampledBytes"] ?: 0} B", RrColors.Info)
                                }
                            }
                        }
                    }

                    PerfTab.PROM -> {
                        item {
                            RRFlatSection(title = "Prometheus & Report Export") {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRButtonPrimary("Save .prom", icon = Icons.Outlined.Download, enabled = !promText.isNullOrBlank(), onClick = {
                                        savePerfFile("redrelay-metrics-${node.nodeId}.prom", promText.orEmpty())
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Export JSON", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.exportPerfReport(node.nodeId) }
                                                .onSuccess { res ->
                                                    savePerfFile(res["filename"]?.toString() ?: "redrelay-perf.json", prettyGson.toJson(res["report"] ?: res))
                                                }
                                                .onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(1f))
                                }
                                Spacer(Modifier.height(10.dp))
                                Text(promText ?: "Loading Prometheus snapshot...", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = RrColors.Info)
                            }
                        }
                    }
                }
            }
        }
        }
    }
}

private enum class ReliabilityTab(val label: String) {
    INCIDENTS("Incidents"),
    POLICY("Thresholds & Webhook"),
    MATRIX("Sensor Matrix")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ReliabilityScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val node = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    var tab by remember { mutableStateOf(ReliabilityTab.INCIDENTS) }
    var alertFilter by remember { mutableStateOf("open") } // open | all | resolved
    var alertSearch by remember { mutableStateOf("") }
    val relCacheKey = "rel_${node?.nodeId ?: "none"}"
    var alerts by remember(relCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$relCacheKey:alerts") ?: emptyList()) }
    var sensors by remember(relCacheKey) { mutableStateOf<Map<*, *>?>(LiveUiCache.get("$relCacheKey:sensors")) }
    var rulesMatrix by remember(relCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$relCacheKey:rules") ?: emptyList()) }
    var mutedActive by remember(relCacheKey) { mutableStateOf(LiveUiCache.get<Boolean>("$relCacheKey:muted") == true) }

    var presetName by remember { mutableStateOf("balanced") }
    var latThreshold by remember { mutableStateOf("120") }
    var errThreshold by remember { mutableStateOf("5") }
    var cpuThreshold by remember { mutableStateOf("85") }
    var memThreshold by remember { mutableStateOf("85") }
    var tempThreshold by remember { mutableStateOf("44") }
    var batThreshold by remember { mutableStateOf("15") }
    var queueThreshold by remember { mutableStateOf("64") }
    var autoResolve by remember { mutableStateOf(true) }
    var webhookUrl by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var policySeeded by remember(node?.nodeId) { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    suspend fun loadAlerts(silent: Boolean = true) {
        if (!uiState.authenticated || node == null) return
        if (silent && syncInFlight) return
        if (!silent && alerts.isEmpty() && rulesMatrix.isEmpty()) { loading = true; err = null }
        syncInFlight = true
        try {
            val res = app.hubApi.getNodeAlertsOverview(node.nodeId)
            @Suppress("UNCHECKED_CAST")
            alerts = (res["alerts"] as? List<Map<*, *>>).orEmpty()
            mutedActive = res["mutedActive"] == true
            sensors = res["sensors"] as? Map<*, *>
            @Suppress("UNCHECKED_CAST")
            rulesMatrix = (res["rulesMatrix"] as? List<Map<*, *>>).orEmpty()
            LiveUiCache.put("$relCacheKey:alerts", alerts)
            LiveUiCache.put("$relCacheKey:sensors", sensors)
            LiveUiCache.put("$relCacheKey:rules", rulesMatrix)
            LiveUiCache.put("$relCacheKey:muted", mutedActive)
            val cfg = res["alertConfig"] as? Map<*, *>
            if (cfg != null && (!silent || !policySeeded)) {
                presetName = cfg["presetName"]?.toString() ?: presetName
                latThreshold = (cfg["latencyP95Ms"] ?: cfg["highLatencyMs"])?.toString() ?: latThreshold
                errThreshold = (cfg["errorRatePct"] ?: cfg["highErrorRatePct"])?.toString() ?: errThreshold
                cpuThreshold = cfg["cpuPct"]?.toString() ?: cpuThreshold
                memThreshold = cfg["memoryPct"]?.toString() ?: memThreshold
                tempThreshold = (cfg["tempC"] ?: cfg["highTempC"])?.toString() ?: tempThreshold
                batThreshold = cfg["batteryLowPct"]?.toString() ?: batThreshold
                queueThreshold = cfg["queueDepth"]?.toString() ?: queueThreshold
                autoResolve = cfg["autoResolveEnabled"] != false
                webhookUrl = cfg["webhookUrl"]?.toString() ?: webhookUrl
                policySeeded = true
            }
            lastSyncedAtMs = System.currentTimeMillis()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) err = e.message ?: "Failed to load alerts"
        } finally {
            if (!silent) loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(node?.nodeId) { loadAlerts(silent = alerts.isNotEmpty() || rulesMatrix.isNotEmpty()) }

    LaunchedEffect(uiState.authenticated, node?.nodeId, tab, liveEnabled) {
        if (!uiState.authenticated || node == null || !liveEnabled) return@LaunchedEffect
        if (tab == ReliabilityTab.POLICY) return@LaunchedEffect
        while (true) {
            delay(6000L)
            loadAlerts(silent = true)
        }
    }

    val relListState = rememberLazyListState()
    val relScrolled by remember(relListState) { derivedStateOf { relListState.firstVisibleItemIndex > 0 || relListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Alerts & Reliability",
            subtitle = "${node?.nodeName ?: "No active node"}${if (mutedActive) " · SNOOZED" else ""}",
            elevatedOnScroll = relScrolled,
            onBack = onBack,
            trailingActions = {
                if (uiState.authenticated && node != null) {
                    RrLivePulsePill(
                        isLive = liveEnabled,
                        isSyncing = syncInFlight,
                        lastSyncedAtMs = lastSyncedAtMs,
                        onToggle = { liveEnabled = !liveEnabled }
                    )
                }
            }
        )

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { loadAlerts(silent = false) } },
            enabled = uiState.authenticated && node != null,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = relListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadAlerts() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            if (!uiState.authenticated || node == null) {
                item { RREmptyState(Icons.Outlined.NotificationsActive, "Sign In Required", "Select a node to inspect reliability alerts and webhooks.") }
                return@LazyColumn
            }

            item {
                val openCnt = alerts.count { (it["status"]?.toString() ?: "open") == "open" }
                val ackCnt = alerts.count { it["status"]?.toString() == "acked" || it["status"]?.toString() == "acknowledged" }
                val resCnt = alerts.count { it["status"]?.toString() == "resolved" }
                val hasActive = openCnt > 0
                val reducedRelMotion = rememberReducedMotion()
                val radarPulseState = if (hasActive && !reducedRelMotion) {
                    rememberInfiniteTransition(label = "alertRadar").animateFloat(
                        initialValue = 0f,
                        targetValue = 1f,
                        animationSpec = infiniteRepeatable(tween(1600), RepeatMode.Restart),
                        label = "radarScale"
                    )
                } else null
                val heroAccent = when {
                    openCnt > 0 -> RrColors.Danger
                    ackCnt > 0 -> RrColors.Warning
                    else -> RrColors.Success
                }

                StaggeredEntrance(index = 0) {
                    RRElevatedPanel(borderColor = heroAccent.copy(alpha = 0.48f)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(14.dp)
                        ) {
                            Box(modifier = Modifier.size(50.dp), contentAlignment = Alignment.Center) {
                                if (radarPulseState != null) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .graphicsLayer {
                                                val p = radarPulseState.value
                                                val s = 1f + p * 0.65f
                                                scaleX = s; scaleY = s; alpha = (1f - p) * 0.55f
                                            }
                                            .clip(CircleShape)
                                            .background(heroAccent)
                                    )
                                }
                                Box(
                                    modifier = Modifier
                                        .size(44.dp)
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(Brush.linearGradient(listOf(heroAccent.copy(alpha = 0.28f), heroAccent.copy(alpha = 0.10f))))
                                        .border(1.dp, heroAccent.copy(alpha = 0.55f), RoundedCornerShape(14.dp)),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Icon(
                                        imageVector = if (hasActive) Icons.Outlined.NotificationsActive else Icons.Outlined.CheckCircle,
                                        contentDescription = null,
                                        tint = heroAccent,
                                        modifier = Modifier.size(22.dp)
                                    )
                                }
                            }
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = if (hasActive) "$openCnt Active Alert${if (openCnt > 1) "s" else ""}" else "All Systems Nominal",
                                    style = MaterialTheme.typography.titleLarge,
                                    color = RrColors.TextPrimary
                                )
                                Text(
                                    text = "Open $openCnt · Ack $ackCnt · Resolved $resCnt",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = RrColors.TextSecondary
                                )
                            }
                            StatusPill(
                                label = if (mutedActive) "SNOOZED" else if (hasActive) "ACTION" else "CLEAR",
                                color = if (mutedActive) RrColors.Warning else heroAccent
                            )
                        }
                    }
                }
            }

            item {
                RRSubNavigation(ReliabilityTab.entries.map { it to it.label }, tab, { tab = it })
            }

            if (loading && alerts.isEmpty() && rulesMatrix.isEmpty()) {
                item { RRLoadingSkeleton(3) }
            }

            when (tab) {
                ReliabilityTab.INCIDENTS -> {
                    item {
                        Column(modifier = Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRSearchField(alertSearch, { alertSearch = it }, "Filter alerts...")
                            RRFilterBar(
                                options = listOf("open" to "Open & Ack", "all" to "All History", "resolved" to "Resolved")
                                    .map { FilterChipOption(it.first, it.second) },
                                selected = alertFilter,
                                onSelect = { alertFilter = it }
                            )
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                RRButtonSecondary("Ack All", onClick = {
                                    scope.launch { runCatching { app.hubApi.bulkAlertAction(node.nodeId, "ack_all") }.onSuccess { msg = "All alerts acknowledged"; loadAlerts() }.onFailure { err = it.message } }
                                })
                                RRButtonSecondary("Resolve All", onClick = {
                                    scope.launch { runCatching { app.hubApi.bulkResolveAlerts(node.nodeId) }.onSuccess { msg = "Resolved all alerts"; loadAlerts() }.onFailure { err = it.message } }
                                })
                                RRButtonSecondary("Purge Resolved", onClick = {
                                    scope.launch { runCatching { app.hubApi.bulkAlertAction(node.nodeId, "clear_resolved") }.onSuccess { msg = "Purged resolved alerts"; loadAlerts() }.onFailure { err = it.message } }
                                })
                                RRButtonSecondary("Test Alert", onClick = {
                                    scope.launch { runCatching { app.hubApi.simulateAlert(node.nodeId, "warn") }.onSuccess { msg = "Test alert triggered"; loadAlerts() }.onFailure { err = it.message } }
                                })
                            }
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                items(listOf(15 to "Snooze 15m", 60 to "1h", 360 to "6h", 1440 to "24h", 0 to "Unmute"), key = { it.first }) { (mins, lbl) ->
                                    RRChip(lbl, false, {
                                        scope.launch { runCatching { app.hubApi.muteAlerts(node.nodeId, mins) }.onSuccess { msg = if (mins == 0) "Alerts unmuted" else "Muted ${mins}m"; loadAlerts() } }
                                    }, RrColors.Warning)
                                }
                            }
                        }
                    }

                    val shownAlerts = alerts.filter { a ->
                        val st = a["status"]?.toString() ?: "open"
                        val matchStatus = when (alertFilter) {
                            "open" -> st != "resolved"
                            "resolved" -> st == "resolved"
                            else -> true
                        }
                        val matchQ = alertSearch.isBlank() ||
                            a["title"]?.toString()?.contains(alertSearch, ignoreCase = true) == true ||
                            a["message"]?.toString()?.contains(alertSearch, ignoreCase = true) == true
                        matchStatus && matchQ
                    }

                    if (shownAlerts.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.NotificationsActive, "All Systems Healthy", "No matching alerts for ${node.nodeName}.") }
                    } else {
                        item {
                            RRGroupedList {
                                shownAlerts.forEachIndexed { idx, a ->
                                    if (idx > 0) RRDivider()
                                    val aid = a["id"]?.toString() ?: a["_id"]?.toString().orEmpty()
                                    val st = a["status"]?.toString() ?: "open"
                                    val sev = a["severity"]?.toString()?.lowercase().orEmpty()
                                    val alertAccent = when {
                                        st == "resolved" -> RrColors.Success
                                        sev.contains("crit") || sev.contains("err") || sev.contains("high") -> RrColors.Danger
                                        else -> RrColors.Warning
                                    }
                                    val alertIcon = when {
                                        st == "resolved" -> Icons.Outlined.CheckCircle
                                        alertAccent == RrColors.Danger -> Icons.Outlined.ErrorOutline
                                        else -> Icons.Outlined.WarningAmber
                                    }
                                    StaggeredEntrance(index = idx.coerceAtMost(5)) {
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Box(
                                                modifier = Modifier
                                                    .size(34.dp)
                                                    .clip(RoundedCornerShape(10.dp))
                                                    .background(alertAccent.copy(alpha = 0.16f))
                                                    .border(1.dp, alertAccent.copy(alpha = 0.42f), RoundedCornerShape(10.dp)),
                                                contentAlignment = Alignment.Center
                                            ) {
                                                Icon(alertIcon, contentDescription = null, tint = alertAccent, modifier = Modifier.size(18.dp))
                                            }
                                            Text(a["title"]?.toString() ?: "Alert", style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                                            StatusPill(st.uppercase(), alertAccent)
                                        }
                                        Text(a["message"]?.toString().orEmpty(), style = MaterialTheme.typography.bodySmall)
                                        if (aid.isNotBlank()) {
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                if (st != "resolved") {
                                                    RRButtonSecondary("Ack", onClick = {
                                                        scope.launch { runCatching { app.hubApi.ackAlert(node.nodeId, aid) }.onSuccess { loadAlerts() } }
                                                    }, modifier = Modifier.weight(1f))
                                                    RRButtonPrimary("Resolve", containerColor = RrColors.Success, onClick = {
                                                        scope.launch { runCatching { app.hubApi.resolveAlert(node.nodeId, aid) }.onSuccess { loadAlerts() } }
                                                    }, modifier = Modifier.weight(1f))
                                                }
                                                RRButtonSecondary("Del", contentColor = RrColors.Danger, onClick = {
                                                    scope.launch { runCatching { app.hubApi.bulkAlertAction(node.nodeId, "delete_one", alertId = aid) }.onSuccess { loadAlerts() } }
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

                ReliabilityTab.POLICY -> {
                    item {
                        RRFlatSection(title = "Presets & 7 Alert Thresholds") {
                            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                val presets = listOf(
                                    "balanced" to "Balanced",
                                    "strict" to "Strict",
                                    "battery_saver" to "Battery Guard",
                                    "cloud_ha" to "Cloud HA"
                                )
                                items(presets, key = { it.first }) { (key, label) ->
                                    RRChip(label, presetName == key, {
                                        presetName = key
                                        when (key) {
                                            "strict" -> { latThreshold = "60"; errThreshold = "1.5"; cpuThreshold = "75"; memThreshold = "78"; tempThreshold = "41"; batThreshold = "25"; queueThreshold = "32" }
                                            "battery_saver" -> { latThreshold = "180"; errThreshold = "5"; cpuThreshold = "80"; memThreshold = "82"; tempThreshold = "40"; batThreshold = "25"; queueThreshold = "48" }
                                            "cloud_ha" -> { latThreshold = "90"; errThreshold = "2"; cpuThreshold = "85"; memThreshold = "80"; tempThreshold = "55"; batThreshold = "10"; queueThreshold = "96" }
                                            else -> { latThreshold = "120"; errThreshold = "5"; cpuThreshold = "85"; memThreshold = "85"; tempThreshold = "44"; batThreshold = "15"; queueThreshold = "64" }
                                        }
                                    }, RrColors.Info)
                                }
                            }
                            Spacer(Modifier.height(10.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(latThreshold, { latThreshold = it }, "P95 ms", modifier = Modifier.weight(1f))
                                RRTextInput(errThreshold, { errThreshold = it }, "Err %", modifier = Modifier.weight(1f))
                                RRTextInput(queueThreshold, { queueThreshold = it }, "Queue", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(cpuThreshold, { cpuThreshold = it }, "CPU %", modifier = Modifier.weight(1f))
                                RRTextInput(memThreshold, { memThreshold = it }, "RAM %", modifier = Modifier.weight(1f))
                                RRTextInput(tempThreshold, { tempThreshold = it }, "Temp °C", modifier = Modifier.weight(1f))
                                RRTextInput(batThreshold, { batThreshold = it }, "Bat %", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow("Auto-Resolve Cleared Alerts", checked = autoResolve, onCheckedChange = { next ->
                                    val prev = autoResolve
                                    autoResolve = next
                                    scope.launch {
                                        runCatching {
                                            app.hubApi.saveAlertConfig(
                                                node.nodeId,
                                                mapOf(
                                                    "presetName" to presetName,
                                                    "latencyP95Ms" to (latThreshold.toIntOrNull() ?: 120),
                                                    "errorRatePct" to (errThreshold.toDoubleOrNull() ?: 5.0),
                                                    "cpuPct" to (cpuThreshold.toIntOrNull() ?: 85),
                                                    "memoryPct" to (memThreshold.toIntOrNull() ?: 85),
                                                    "tempC" to (tempThreshold.toIntOrNull() ?: 44),
                                                    "batteryLowPct" to (batThreshold.toIntOrNull() ?: 15),
                                                    "queueDepth" to (queueThreshold.toIntOrNull() ?: 64),
                                                    "autoResolveEnabled" to next,
                                                    "webhookUrl" to webhookUrl.trim()
                                                )
                                            )
                                        }.onSuccess { msg = "Auto-Resolve: ${if (next) "ON" else "OFF"}" }
                                            .onFailure { autoResolve = prev; err = it.message }
                                    }
                                })
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(webhookUrl, { webhookUrl = it }, "Outbound HTTPS Webhook (Optional)")
                            Spacer(Modifier.height(10.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Save Policy", onClick = {
                                    scope.launch {
                                        runCatching {
                                            app.hubApi.saveAlertConfig(
                                                node.nodeId,
                                                mapOf(
                                                    "presetName" to presetName,
                                                    "latencyP95Ms" to (latThreshold.toIntOrNull() ?: 120),
                                                    "errorRatePct" to (errThreshold.toDoubleOrNull() ?: 5.0),
                                                    "cpuPct" to (cpuThreshold.toIntOrNull() ?: 85),
                                                    "memoryPct" to (memThreshold.toIntOrNull() ?: 85),
                                                    "tempC" to (tempThreshold.toIntOrNull() ?: 44),
                                                    "batteryLowPct" to (batThreshold.toIntOrNull() ?: 15),
                                                    "queueDepth" to (queueThreshold.toIntOrNull() ?: 64),
                                                    "autoResolveEnabled" to autoResolve,
                                                    "webhookUrl" to webhookUrl.trim()
                                                )
                                            )
                                        }.onSuccess { msg = "Alert thresholds & webhook saved" }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Test Webhook", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.testAlertWebhook(node.nodeId, webhookUrl.trim()) }
                                            .onSuccess { msg = "Webhook check HTTP ${it["statusCode"] ?: 200} (${it["latencyMs"] ?: "--"}ms)" }
                                            .onFailure { err = it.message }
                                    }
                                })
                            }
                        }
                    }
                }

                ReliabilityTab.MATRIX -> {
                    if (rulesMatrix.isEmpty() && sensors == null) {
                        item { RREmptyState(Icons.Outlined.NotificationsActive, "No Sensor Telemetry Yet", "Bring node online or refresh to inspect live rule evaluation.") }
                    } else {
                        item {
                            RRFlatSection(title = "Live Rule Evaluator Matrix") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                rulesMatrix.forEachIndexed { idx, r ->
                                    if (idx > 0) RRDivider()
                                    val firing = r["firing"] == true
                                    KeyValueRow(
                                        r["label"]?.toString() ?: r["code"]?.toString() ?: "Rule",
                                        "${r["current"] ?: "--"} / limit ${r["limit"] ?: "--"} (${if (firing) "FIRING" else "NOMINAL"})",
                                        if (firing) RrColors.Danger else RrColors.Success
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

private enum class BackupTab(val label: String) {
    LOCAL("On-Device Vault"),
    CLOUD("Hub & Remote"),
    EXTERNAL("External DBs"),
    S3("Offsite S3 / R2")
}

@Composable
fun BackupsScreen(
    uiState: RedRelayUiState,
    initialOauthSession: String? = null,
    initialOauthError: String? = null,
    onConsumeOauth: () -> Unit = {},
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val node = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    var tab by remember { mutableStateOf(if (initialOauthSession != null || initialOauthError != null) BackupTab.EXTERNAL else BackupTab.LOCAL) }
    LaunchedEffect(initialOauthSession, initialOauthError) {
        if (initialOauthSession != null || initialOauthError != null) {
            tab = BackupTab.EXTERNAL
        }
    }
    var cfg by remember(uiState.config) { mutableStateOf(uiState.config) }
    var localBackups by remember { mutableStateOf<List<com.redrelay.android.core.BackupEntry>>(emptyList()) }
    LaunchedEffect(Unit) {
        val hist = withContext(Dispatchers.IO) { app.backupManager.readHistory().backups.toList() }
        localBackups = hist
    }
    val bkpCacheKey = "bkp_${node?.nodeId ?: "none"}"
    var remoteBackups by remember(bkpCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$bkpCacheKey:remote") ?: emptyList()) }
    var remoteFailures by remember(bkpCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$bkpCacheKey:fail") ?: emptyList()) }
    var cloudSnapshots by remember(bkpCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$bkpCacheKey:cloud") ?: emptyList()) }
    var policyInterval by remember { mutableStateOf("60") }
    var policyRetention by remember { mutableStateOf("10") }
    var policyEncrypt by remember { mutableStateOf(true) }

    var confirmRestoreLocal by remember { mutableStateOf<String?>(null) }
    var confirmRestoreRemote by remember { mutableStateOf<String?>(null) }
    var busyBackup by remember { mutableStateOf(false) }
    var loadingRemote by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    var s3Enabled by remember { mutableStateOf(cfg.offsiteBackup.enabled) }
    var s3Endpoint by remember { mutableStateOf(cfg.offsiteBackup.endpoint) }
    var s3Bucket by remember { mutableStateOf(cfg.offsiteBackup.bucket) }
    var s3Region by remember { mutableStateOf(cfg.offsiteBackup.region) }
    var s3Prefix by remember { mutableStateOf(cfg.offsiteBackup.prefix) }
    var s3AccessKey by remember { mutableStateOf(cfg.offsiteBackup.accessKeyId) }
    var s3SecretKey by remember { mutableStateOf("") }
    var remoteS3Hint by remember { mutableStateOf(false) }

    suspend fun refreshRemote(silent: Boolean = true) {
        if (!uiState.authenticated || node == null) return
        if (!silent && remoteBackups.isEmpty() && cloudSnapshots.isEmpty()) { loadingRemote = true; err = null }
        try {
            val res = app.hubApi.getNodeBackupsOverview(node.nodeId)
            val loc = res["local"] as? Map<*, *>
            @Suppress("UNCHECKED_CAST")
            remoteBackups = (loc?.get("backups") as? List<Map<*, *>>)
                ?: (res["backups"] as? List<Map<*, *>>).orEmpty()
            @Suppress("UNCHECKED_CAST")
            remoteFailures = (loc?.get("failures") as? List<Map<*, *>>).orEmpty()
            @Suppress("UNCHECKED_CAST")
            cloudSnapshots = (res["cloudSnapshots"] as? List<Map<*, *>>).orEmpty()
            LiveUiCache.put("$bkpCacheKey:remote", remoteBackups)
            LiveUiCache.put("$bkpCacheKey:fail", remoteFailures)
            LiveUiCache.put("$bkpCacheKey:cloud", cloudSnapshots)
            val pol = res["policy"] as? Map<*, *>
            if (pol != null) {
                policyInterval = pol["backupIntervalMin"]?.toString() ?: policyInterval
                policyRetention = pol["backupRetentionCount"]?.toString() ?: policyRetention
                policyEncrypt = pol["backupEncrypt"] != false
                val off = pol["offsiteBackup"] as? Map<*, *>
                if (off != null) {
                    remoteS3Hint = off["hasSecret"] == true
                    if (s3Endpoint.isBlank()) s3Endpoint = off["endpoint"]?.toString().orEmpty()
                    if (s3Bucket.isBlank()) s3Bucket = off["bucket"]?.toString().orEmpty()
                    if (s3AccessKey.isBlank()) s3AccessKey = off["accessKeyId"]?.toString().orEmpty()
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: "Failed to load remote backups"
        } finally {
            loadingRemote = false
        }
    }

    LaunchedEffect(node?.nodeId) { refreshRemote(silent = remoteBackups.isNotEmpty() || cloudSnapshots.isNotEmpty()) }
    LaunchedEffect(uiState.authenticated, node?.nodeId) {
        if (!uiState.authenticated || node == null) return@LaunchedEffect
        while (true) {
            delay(8000L)
            refreshRemote(silent = true)
        }
    }

    if (confirmRestoreLocal != null) {
        RRConfirmationDialog(
            title = "Restore Encrypted Local Backup?",
            message = "Overwrites current local Redis keys with ${confirmRestoreLocal}. An atomic rollback backup is captured first.",
            confirmLabel = "RESTORE",
            destructive = true,
            onDismiss = { confirmRestoreLocal = null },
            onConfirm = {
                val bid = confirmRestoreLocal!!
                confirmRestoreLocal = null
                scope.launch {
                    runCatching { app.redisManager.handleAdminOp("backup_restore", mapOf("backupId" to bid, "confirm" to "RESTORE")) }
                        .onSuccess { msg = "Restored local backup $bid" }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    if (confirmRestoreRemote != null && node != null) {
        RRConfirmationDialog(
            title = "Restore Remote Node Backup?",
            message = "Instructs ${node.nodeName} to restore backup ${confirmRestoreRemote}.",
            confirmLabel = "RESTORE",
            destructive = true,
            onDismiss = { confirmRestoreRemote = null },
            onConfirm = {
                val bid = confirmRestoreRemote!!
                confirmRestoreRemote = null
                scope.launch {
                    runCatching { app.hubApi.restoreRemoteNodeBackup(node.nodeId, bid) }
                        .onSuccess { msg = "Triggered restore on ${node.nodeName}" }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    val backupListState = rememberLazyListState()
    val backupScrolled by remember(backupListState) { derivedStateOf { backupListState.firstVisibleItemIndex > 0 || backupListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Backup & Vault",
            subtitle = "AES-256-GCM RRB3, Hub snapshots & S3/R2 DR",
            elevatedOnScroll = backupScrolled,
            onBack = onBack
        )

        RrPullToRefresh(
            isRefreshing = loadingRemote,
            onRefresh = { scope.launch { refreshRemote() } },
            enabled = uiState.authenticated && node != null,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = backupListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            item {
                RRSubNavigation(BackupTab.entries.map { it to it.label }, tab, { tab = it })
            }

            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { refreshRemote() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            when (tab) {
                BackupTab.LOCAL -> {
                    item {
                        RRFlatSection(title = "On-Device Encrypted Snapshots", subtitle = "${localBackups.size} encrypted RRB3 archive(s)") {
                            RRButtonPrimary(
                                text = "Create Local Encrypted Backup",
                                actionState = if (busyBackup) RrActionState.LOADING else RrActionState.IDLE,
                                onClick = {
                                    busyBackup = true; err = null
                                    scope.launch {
                                        runCatching {
                                            if (!app.redisManager.isLocalPingOk()) app.redisManager.startServer()
                                            app.redisManager.handleAdminOp("backup_create", mapOf("trigger" to "manual")) as BackupEntry
                                        }.onSuccess {
                                            localBackups = app.backupManager.readHistory().backups
                                            msg = "Created ${it.fileName} (${it.storedSizeBytes} B)"
                                        }.onFailure { err = it.message }
                                        busyBackup = false
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    if (localBackups.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.Backup, "No Local Backups", "Create an encrypted snapshot above.") }
                    } else {
                        item {
                            RRGroupedList {
                                localBackups.forEachIndexed { idx, b ->
                                    if (idx > 0) RRDivider()
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text(b.fileName, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleSmall, color = RrColors.Info)
                                        Text("${b.format} • ${b.storedSizeBytes} B • ${b.createdAt.take(19)}", style = MaterialTheme.typography.bodySmall)
                                        if (b.offsiteUploaded) Text("S3/R2 synced: ${b.offsiteKey}", style = MaterialTheme.typography.bodySmall, color = RrColors.Success)
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            RRButtonSecondary("Verify SHA+AEAD", onClick = {
                                                scope.launch(Dispatchers.IO) {
                                                    runCatching { app.backupManager.verifyBackup(b.id) }
                                                        .onSuccess { v ->
                                                            withContext(Dispatchers.Main) {
                                                                msg = "Verified ${b.id}: ok=${v["ok"]}, shaMatch=${v["shaMatch"]}"
                                                            }
                                                        }.onFailure { e -> withContext(Dispatchers.Main) { err = e.message } }
                                                }
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonPrimary("Restore", containerColor = RrColors.Warning, onClick = { confirmRestoreLocal = b.id }, modifier = Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                BackupTab.CLOUD -> {
                    if (!uiState.authenticated || node == null) {
                        item { RREmptyState(Icons.Outlined.Backup, "Sign In Required", "Select a remote node to view remote backups and cloud snapshots.") }
                    } else {
                        if (loadingRemote && remoteBackups.isEmpty() && cloudSnapshots.isEmpty()) {
                            item { RRLoadingSkeleton(2) }
                        }
                        item {
                            RRFlatSection(title = "Remote Backups (${node.nodeName})") {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRButtonPrimary("Create Node Backup", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.createRemoteNodeBackup(node.nodeId, policyEncrypt) }
                                                .onSuccess { msg = "Created remote backup"; refreshRemote() }
                                                .onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Cloud Mirror", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.createCloudSnapshot(node.nodeId) }
                                                .onSuccess { msg = "Mirrored snapshot to Hub"; refreshRemote() }
                                                .onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(1f))
                                }
                            }
                        }

                        if (remoteBackups.isNotEmpty()) {
                            item {
                                RRFlatSection(title = "Agent Backup Archives (${remoteBackups.size})") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    remoteBackups.forEachIndexed { idx, rb ->
                                        if (idx > 0) RRDivider()
                                        val bid = rb["id"]?.toString().orEmpty()
                                        Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Text(rb["fileName"]?.toString() ?: bid, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleSmall, color = RrColors.Info)
                                            Text("${rb["format"] ?: "RRB3"} • ${rb["storedSizeBytes"] ?: 0} B • ${rb["createdAt"]?.toString()?.take(19) ?: ""}", style = MaterialTheme.typography.bodySmall)
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                RRButtonSecondary("Verify", onClick = {
                                                    scope.launch {
                                                        runCatching { app.hubApi.verifyRemoteNodeBackup(node.nodeId, bid) }
                                                            .onSuccess { msg = "Remote verify ok=${it["ok"]}" }
                                                            .onFailure { err = it.message }
                                                    }
                                                }, modifier = Modifier.weight(1f))
                                                RRButtonPrimary("Restore", containerColor = RrColors.Warning, onClick = { confirmRestoreRemote = bid }, modifier = Modifier.weight(1f))
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        if (cloudSnapshots.isNotEmpty()) {
                            item {
                                RRFlatSection(title = "Hub Encrypted Cloud Snapshots (${cloudSnapshots.size})") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    cloudSnapshots.forEachIndexed { idx, cs ->
                                        if (idx > 0) RRDivider()
                                        val gid = cs["generationId"]?.toString().orEmpty()
                                        Row(
                                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text("Gen ${gid.take(12)} • ${cs["totalKeys"] ?: 0} keys", style = MaterialTheme.typography.titleSmall)
                                                Text("${cs["createdAt"]?.toString()?.take(19) ?: ""}", style = MaterialTheme.typography.bodySmall)
                                            }
                                            if (gid.isNotBlank()) {
                                                RRButtonSecondary("Delete", contentColor = RrColors.Danger, onClick = {
                                                    scope.launch {
                                                        runCatching { app.hubApi.deleteCloudSnapshot(node.nodeId, gid) }
                                                            .onSuccess { msg = "Deleted cloud snapshot"; refreshRemote() }
                                                            .onFailure { err = it.message }
                                                    }
                                                })
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        item {
                            RRFlatSection(title = "Backup Retention & Schedule Policy") {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRTextInput(policyInterval, { policyInterval = it }, "Interval (min)", modifier = Modifier.weight(1f))
                                    RRTextInput(policyRetention, { policyRetention = it }, "Keep Last N", modifier = Modifier.weight(1f))
                                }
                                RRGroupedList(horizontalPadding = 0.dp, modifier = Modifier.padding(top = 8.dp)) {
                                    RRSystemSettingRow("Encrypt with AES-256-GCM", checked = policyEncrypt, onCheckedChange = { next ->
                                        val prev = policyEncrypt
                                        policyEncrypt = next
                                        scope.launch {
                                            runCatching {
                                                app.hubApi.saveBackupPolicy(
                                                    node.nodeId,
                                                    policyInterval.toIntOrNull()?.coerceAtLeast(5) ?: 60,
                                                    policyRetention.toIntOrNull()?.coerceIn(1, 50) ?: 10,
                                                    next
                                                )
                                            }.onSuccess { msg = "AES-256-GCM Backup Encryption: ${if (next) "ON" else "OFF"}" }
                                                .onFailure { policyEncrypt = prev; err = it.message }
                                        }
                                    })
                                }
                                Spacer(Modifier.height(8.dp))
                                RRButtonPrimary("Save Backup Policy", onClick = {
                                    scope.launch {
                                        runCatching {
                                            app.hubApi.saveBackupPolicy(
                                                node.nodeId,
                                                policyInterval.toIntOrNull()?.coerceAtLeast(5) ?: 60,
                                                policyRetention.toIntOrNull()?.coerceIn(1, 50) ?: 10,
                                                policyEncrypt
                                            )
                                        }.onSuccess { msg = "Backup policy saved" }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }
                    }
                }

                BackupTab.EXTERNAL -> {
                    item {
                        ExternalBackupTargetsSection(
                            uiState = uiState,
                            initialOauthSession = initialOauthSession,
                            initialOauthError = initialOauthError,
                            onConsumeOauth = onConsumeOauth,
                            onMessage = { m -> err = null; msg = m },
                            onError = { e -> msg = null; err = e }
                        )
                    }
                }

                BackupTab.S3 -> {
                    item {
                        RRFlatSection(title = "Offsite S3 / Cloudflare R2 DR", subtitle = "Credentials sealed with AndroidKeyStore") {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow("Auto-Upload Encrypted RRB3", checked = s3Enabled, onCheckedChange = { next ->
                                    val ep = s3Endpoint.trim()
                                    if (next && !ep.startsWith("https://", ignoreCase = true)) {
                                        err = "Enter HTTPS S3/R2 endpoint below before enabling Auto-Upload"
                                        return@RRSystemSettingRow
                                    }
                                    val prev = s3Enabled
                                    s3Enabled = next
                                    scope.launch(Dispatchers.IO) {
                                        val localRes = runCatching {
                                            val fresh = app.configManager.load()
                                            fresh.offsiteBackup.enabled = next
                                            if (ep.isNotBlank()) fresh.offsiteBackup.endpoint = ep
                                            app.configManager.save(fresh)
                                            app.configManager.loadCached()
                                        }
                                        val updated = localRes.getOrElse { ex ->
                                            withContext(Dispatchers.Main) { s3Enabled = prev; err = ex.message }
                                            return@launch
                                        }
                                        if (uiState.authenticated && node != null) {
                                            runCatching {
                                                app.hubApi.saveBackupPolicyFull(
                                                    node.nodeId,
                                                    mapOf("offsiteBackup" to mapOf("enabled" to next, "endpoint" to ep))
                                                )
                                            }
                                        }
                                        withContext(Dispatchers.Main) {
                                            cfg = updated
                                            msg = "Offsite S3/R2 Auto-Upload: ${if (next) "ON" else "OFF"}"
                                        }
                                    }
                                })
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(s3Endpoint, { s3Endpoint = it }, "HTTPS Endpoint")
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(s3Bucket, { s3Bucket = it }, "Bucket", modifier = Modifier.weight(1f))
                                RRTextInput(s3Region, { s3Region = it }, "Region", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(s3Prefix, { s3Prefix = it }, "Object Prefix")
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(s3AccessKey, { s3AccessKey = it }, "Access Key ID")
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(
                                s3SecretKey, { s3SecretKey = it },
                                if (cfg.offsiteBackup.secretAccessKey.isNotBlank()) "Secret Key (leave blank to keep)" else "Secret Access Key",
                                visualTransformation = PasswordVisualTransformation()
                            )
                            Spacer(Modifier.height(10.dp))
                            RRButtonPrimary("Save Offsite S3/R2 Config", onClick = {
                                val ep = s3Endpoint.trim()
                                if (s3Enabled && !ep.startsWith("https://", ignoreCase = true)) {
                                    err = "Endpoint must use https://"
                                    return@RRButtonPrimary
                                }
                                // Offload Offsite S3/R2 persistence to Dispatchers.IO
                                val enteredSecret = s3SecretKey.trim()
                                val bkt = s3Bucket.trim()
                                val reg = s3Region.trim().ifBlank { "auto" }
                                val pfx = s3Prefix.trim().ifBlank { "redrelay-backups/" }
                                val ak = s3AccessKey.trim()
                                s3SecretKey = ""
                                scope.launch(Dispatchers.IO) {
                                    val savedRes = runCatching {
                                        val fresh = app.configManager.load()
                                        fresh.offsiteBackup.enabled = s3Enabled
                                        fresh.offsiteBackup.endpoint = ep
                                        fresh.offsiteBackup.bucket = bkt
                                        fresh.offsiteBackup.region = reg
                                        fresh.offsiteBackup.prefix = pfx
                                        fresh.offsiteBackup.accessKeyId = ak
                                        if (enteredSecret.isNotBlank()) fresh.offsiteBackup.secretAccessKey = enteredSecret
                                        app.configManager.save(fresh)
                                        app.configManager.loadCached()
                                    }
                                    val updated = savedRes.getOrElse { ex ->
                                        withContext(Dispatchers.Main) { err = ex.message ?: "Failed to save S3/R2 config" }
                                        return@launch
                                    }
                                    withContext(Dispatchers.Main) { cfg = updated }
                                    if (uiState.authenticated && node != null) {
                                        val offMap = mutableMapOf<String, Any?>(
                                            "enabled" to s3Enabled,
                                            "endpoint" to ep,
                                            "bucket" to bkt,
                                            "region" to reg,
                                            "prefix" to pfx,
                                            "accessKeyId" to ak
                                        )
                                        if (enteredSecret.isNotBlank()) offMap["secretAccessKey"] = enteredSecret
                                        val syncRes = runCatching { app.hubApi.saveBackupPolicyFull(node.nodeId, mapOf("offsiteBackup" to offMap)) }
                                        withContext(Dispatchers.Main) {
                                            msg = if (syncRes.isSuccess) "Saved Offsite S3/R2 locally & synced to Hub"
                                            else "Saved locally (Hub sync warning: ${syncRes.exceptionOrNull()?.message})"
                                        }
                                    } else {
                                        withContext(Dispatchers.Main) { msg = "Saved Offsite S3/R2 configuration locally" }
                                    }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                            if (remoteS3Hint) {
                                Spacer(Modifier.height(6.dp))
                                Text("Hub note: Remote S3 secret key already stored encrypted.", style = MaterialTheme.typography.labelSmall, color = RrColors.Success)
                            }
                            if (remoteFailures.isNotEmpty()) {
                                Spacer(Modifier.height(10.dp))
                                RRFlatSection(title = "Recent Remote Backup Failures (${remoteFailures.size})") {
                                    remoteFailures.take(5).forEach { f ->
                                        Text("${f["at"] ?: "--"}: ${f["error"] ?: "Unknown failure"}", style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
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
