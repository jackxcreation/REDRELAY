package com.redrelay.android.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BatteryChargingFull
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.KeyboardArrowUp
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Speed
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.Thermostat
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.redrelay.android.BuildConfig
import com.redrelay.android.R
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.DeviceCapabilityTuner
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.PermissionStatusSnapshot
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.LiveChartSeries
import com.redrelay.android.ui.design.LiveEngineArcGauge
import com.redrelay.android.ui.design.RrAnimatedGaugeRing
import com.redrelay.android.ui.design.RrLiveTrafficPulseBar
import com.redrelay.android.ui.design.RrMultiSeriesLiveChart
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRConnectionIndicator
import com.redrelay.android.ui.design.RRConnectionState
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRLogEntry
import com.redrelay.android.ui.design.RrActivityTimelineItem
import com.redrelay.android.ui.design.parseAuditActivityLine
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.RedRelayUiState
import com.redrelay.android.ui.state.RedRelayViewModel

internal fun formatThermalStatusLabel(rawStatus: String?): String {
    return when (rawStatus?.trim()?.uppercase()) {
        null, "", "NONE" -> "Normal"
        "LIGHT" -> "Warm"
        "MODERATE" -> "Moderate"
        "SEVERE" -> "Hot"
        "CRITICAL", "EMERGENCY", "SHUTDOWN" -> "Critical"
        else -> rawStatus.trim().lowercase().replaceFirstChar { it.uppercase() }
    }
}

internal fun resolveUplinkDisplayState(
    edgeRunning: Boolean,
    linked: Boolean,
    uplinkConnected: Boolean
): Pair<RRConnectionState, String> = when {
    !linked -> RRConnectionState.DISCONNECTED to "UNLINKED"
    edgeRunning && uplinkConnected -> RRConnectionState.CONNECTED to "WSS LIVE"
    edgeRunning -> RRConnectionState.RECONNECTING to "CONNECTING"
    else -> RRConnectionState.DISCONNECTED to "PAUSED"
}

internal fun formatUptimeDuration(
    startedAtMs: Long,
    running: Boolean,
    nowMs: Long = System.currentTimeMillis()
): String {
    if (!running || startedAtMs <= 0L) return "--"
    val totalSec = ((nowMs - startedAtMs) / 1000L).coerceAtLeast(0L)
    val hrs = totalSec / 3600L
    val mins = (totalSec % 3600L) / 60L
    val secs = totalSec % 60L
    return when {
        hrs > 0 -> "${hrs}h ${mins}m"
        mins > 0 -> "${mins}m ${secs}s"
        else -> "${secs}s"
    }
}

internal fun formatRelativeTimestamp(
    isoOrRaw: String?,
    nowMs: Long = System.currentTimeMillis()
): String {
    if (isoOrRaw.isNullOrBlank()) return "--"
    val parsedMs = runCatching { java.time.Instant.parse(isoOrRaw.trim()).toEpochMilli() }.getOrNull()
        ?: return isoOrRaw.take(19).replace("T", " ")
    val diffSec = ((nowMs - parsedMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 5L -> "Just now"
        diffSec < 60L -> "${diffSec}s ago"
        diffSec < 3600L -> "${diffSec / 60L}m ago"
        diffSec < 86400L -> "${diffSec / 3600L}h ago"
        else -> "${diffSec / 86400L}d ago"
    }
}

@Composable
fun LocalNodeScreen(
    uiState: RedRelayUiState,
    vm: RedRelayViewModel,
    permStatus: PermissionStatusSnapshot,
    onRequestNotifications: () -> Unit,
    onOpenPermissionCenter: () -> Unit,
    onOpenDiagnostics: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp

    val rt by RedRelayForegroundService.runtimeState.collectAsState()
    val uplink by app.hubUplink.status.collectAsState()
    val logs by app.auditLogger.logsFlow.collectAsState()
    val reducedMotion = rememberReducedMotion()
    val scope = rememberCoroutineScope()
    var cfg by remember(uiState.config) { mutableStateOf(uiState.config) }
    var hasNativeC by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        hasNativeC = withContext(Dispatchers.IO) { app.redisManager.findNativeRedisBinary() != null }
    }
    fun persistCfg(mutate: (com.redrelay.android.core.RedRelayConfig) -> Unit) {
        scope.launch(Dispatchers.IO) {
            runCatching {
                val fresh = app.configManager.load()
                mutate(fresh)
                app.configManager.save(fresh)
                val updated = app.configManager.loadCached()
                withContext(Dispatchers.Main) { cfg = updated }
                if (app.hubUplink.status.value.connected) {
                    runCatching { app.hubUplink.pushTelemetry() }
                }
            }
        }
    }
    var confirmUnlink by remember { mutableStateOf(false) }
    var showGpsRationale by remember { mutableStateOf(false) }
    var expandHardware by remember { mutableStateOf(true) }

    if (confirmUnlink) {
        RRConfirmationDialog(
            title = "Unlink This Android Device?",
            message = "Removes Central Hub uplink credentials from this phone and revokes this node remotely.",
            confirmLabel = "Unlink",
            destructive = true,
            onDismiss = { confirmUnlink = false },
            onConfirm = { confirmUnlink = false; vm.unlinkLocalNode() }
        )
    }

    if (showGpsRationale) {
        RRBottomSheet(
            title = "Enable Location Telemetry?",
            subtitle = "GPS is OFF by default and never required for Redis",
            onDismiss = { showGpsRationale = false }
        ) {
            Text(
                "Granting location lets your phone report GPS coordinates or Wi-Fi SSID to your private Hub. Open Permission Center to configure fine or background location.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary("Cancel", onClick = { showGpsRationale = false }, modifier = Modifier.weight(1f))
                RRButtonPrimary("Permission Center", onClick = { showGpsRationale = false; onOpenPermissionCenter() }, modifier = Modifier.weight(1f))
            }
        }
    }

    val liveHw by vm.localHardwareFlow.collectAsState()
    val effectiveHw = if (liveHw.isNotEmpty()) liveHw else uiState.localHardware
    val bat = effectiveHw["battery"] as? Map<*, *>
    val therm = effectiveHw["temperature"] as? Map<*, *>
    val mem = effectiveHw["memory"] as? Map<*, *>
    val cpu = effectiveHw["cpu"] as? Map<*, *>
    val net = effectiveHw["network"] as? Map<*, *>
    val storage = effectiveHw["storage"] as? Map<*, *>

    val nodeConnState = when {
        uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY -> RRConnectionState.DISCONNECTED
        rt.running -> RRConnectionState.CONNECTED
        else -> RRConnectionState.DISCONNECTED
    }

    val listState = rememberLazyListState()
    val isScrolled by remember(listState) { derivedStateOf { listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Local Node",
            subtitle = if (uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) "Controller-Only mode" else cfg.deviceName.ifBlank { "Android Edge Host" },
            connectionState = nodeConnState,
            connectionLabel = if (rt.running) "LIVE" else if (uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) "DISABLED" else "STOPPED",
            elevatedOnScroll = isScrolled,
            trailingActions = {
                IconButton(onClick = onOpenDiagnostics) {
                    Icon(
                        imageVector = Icons.Outlined.Speed,
                        contentDescription = "Hardware Diagnostics",
                        tint = RrColors.TextSecondary
                    )
                }
            }
        )

        LazyColumn(
            state = listState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            if (uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) {
                item {
                    RREmptyState(
                        icon = Icons.Outlined.PhoneAndroid,
                        title = "Controller-Only Mode Active",
                        message = "This device manages remote infrastructure only. No foreground service or local Redis socket is started, and unnecessary edge permissions are skipped.",
                        actionLabel = "Enable Edge Node + Controller",
                        onAction = { vm.setOperatingMode(ConfigManager.MODE_EDGE_AND_CONTROLLER) }
                    )
                }
                return@LazyColumn
            }

            if (cfg.lastBootNotice.isNotBlank()) {
                item {
                    RRAlertBanner(
                        message = cfg.lastBootNotice,
                        severity = AlertBannerSeverity.WARNING,
                        onDismiss = {
                            persistCfg { it.lastBootNotice = "" }
                        }
                    )
                }
            }

            item {
                LaunchedEffect(Unit) { app.hubUplink.refreshCapabilityTuning() }
                val capSnap by DeviceCapabilityTuner.snapshot.collectAsState()
                val curSnap = capSnap
                if (curSnap != null) {
                    val lim = curSnap.limits
                    RRFlatSection(
                        title = "${stringResource(R.string.device_capability_title)} · ${lim.tier.wireName.uppercase()}",
                        subtitle = "${lim.deviceModel} · ${lim.ramGb} GB RAM · ${lim.cpuCores} cores · APK v${BuildConfig.VERSION_NAME}",
                        action = {
                            com.redrelay.android.ui.design.StatusPill(
                                if (lim.throttledByThermalOrBattery) "THROTTLED" else lim.tier.wireName.uppercase(),
                                if (lim.throttledByThermalOrBattery) RrColors.Warning else RrColors.Success
                            )
                        }
                    ) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("LAN Direct Peers", "${curSnap.activeLanPeers} / ${lim.maxLanPeers}", RrColors.Info)
                            RRDivider()
                            KeyValueRow("WebRTC P2P Peers", "${curSnap.activeWebRtcPeers} / ${lim.maxWebRtcPeers}", RrColors.Info)
                            RRDivider()
                            KeyValueRow("Relay Tunnels", "${curSnap.activeRelayTunnels} / ${lim.maxRelayTunnels}", RrColors.Info)
                            RRDivider()
                            KeyValueRow("In-Flight Command Cap", "${curSnap.activeInFlightCommands} / ${lim.maxInFlightCommands}", RrColors.Success)
                        }
                    }
                }
            }

            item {
                val directSessions by app.hubUplink.directPeerManager.sessions.collectAsState()
                com.redrelay.android.ui.design.ConnectedDirectAppsCard(
                    sessions = directSessions,
                    onKick = { s ->
                        app.hubUplink.directPeerManager.kickSession(s.sessionId, "Kicked from Android UI")
                    }
                )
            }

            if (!permStatus.notificationsGranted) {
                item {
                    RRAlertBanner(
                        message = "Notification permission is off. Allow notifications so Android can display the active Edge Node foreground indicator.",
                        severity = AlertBannerSeverity.INFO,
                        onRetry = onRequestNotifications
                    )
                }
            }

            // 1. Focal Engine Supervisor Panel (single elevated container)
            item {
                var liveClockMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
                LaunchedEffect(rt.running) {
                    if (!rt.running) return@LaunchedEffect
                    while (true) {
                        liveClockMs = System.currentTimeMillis()
                        delay(1000L)
                    }
                }
                val memUsedPct = (mem?.get("usedPct") as? Number)?.toFloat() ?: 0f
                val uptimeStr = formatUptimeDuration(rt.startedAtMs, rt.running, liveClockMs)
                val panelBorder by animateColorAsState(
                    targetValue = if (rt.running) RrColors.Success.copy(alpha = 0.45f) else RrColors.Border,
                    animationSpec = RrMotionTokens.colorSpring(reducedMotion),
                    label = "localPanelBorder"
                )

                RRElevatedPanel(
                    borderColor = panelBorder
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            LiveEngineArcGauge(
                                running = rt.running,
                                memoryUsedPct = memUsedPct,
                                backendLabel = rt.redisBackend,
                                port = cfg.redisPort
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Text(
                                    text = if (rt.running) "Edge Node Active" else "Edge Node Stopped",
                                    style = MaterialTheme.typography.titleLarge,
                                    color = if (rt.running) RrColors.Success else RrColors.TextPrimary
                                )
                                Text(
                                    text = "Port ${cfg.redisPort} • ${rt.powerMode.replace('_', ' ').replaceFirstChar { it.uppercase() }} • $uptimeStr",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = RrColors.Info
                                )
                                rt.stopReason?.let {
                                    Text(
                                        text = it,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = RrColors.TextTertiary,
                                        maxLines = 2
                                    )
                                }
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRButtonPrimary(
                                text = if (rt.running) "Stop Node" else "Start Edge Node",
                                actionState = RrActionState.IDLE,
                                containerColor = if (rt.running) RrColors.Danger else RrColors.Success,
                                onClick = { if (rt.running) vm.stopLocalNode() else vm.startLocalNode() },
                                modifier = Modifier.weight(1f)
                            )
                            RRButtonSecondary(
                                text = "Restart",
                                enabled = rt.running,
                                onClick = { vm.restartLocalNode() }
                            )
                        }
                    }
                }
            }

            // 2. Hub Pairing & Uplink State (Flat Section + Grouped Strip)
            item {
                val (uplinkState, uplinkLabel) = resolveUplinkDisplayState(rt.running, cfg.linked, uplink.connected)
                RRFlatSection(
                    title = "Central Hub Uplink",
                    action = {
                        RRConnectionIndicator(
                            state = uplinkState,
                            label = uplinkLabel
                        )
                    }
                ) {
                    Spacer(Modifier.height(0.dp))
                }
                RRGroupedList {
                    if (cfg.linked && !cfg.nodeId.isNullOrBlank()) {
                        KeyValueRow("Node ID", cfg.nodeId!!, RrColors.Info)
                        RRDivider()
                        KeyValueRow("Workspace", "@${cfg.ownerUsername ?: "user"}")
                        RRDivider()
                        KeyValueRow("Network", "${net?.get("transport") ?: "Network"} • ${net?.get("signalDbm")?.let { "$it dBm" } ?: "Ready"}")
                        RRDivider()
                        var msgClockMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
                        LaunchedEffect(uplink.lastHubMsgAt, uplink.connected) {
                            if (uplink.lastHubMsgAt.isNullOrBlank()) return@LaunchedEffect
                            while (true) {
                                msgClockMs = System.currentTimeMillis()
                                delay(1000L)
                            }
                        }
                        KeyValueRow("Last Message", formatRelativeTimestamp(uplink.lastHubMsgAt, msgClockMs))
                    } else {
                        Column(modifier = Modifier.padding(14.dp)) {
                            Text("Pair this Android device to expose its local Redis to your Hub REDRELAY_URI.", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    uiState.activePairing?.let { p ->
                        RRDivider()
                        KeyValueRow("Pair Code", p.pairCode, RrColors.Warning)
                    }
                    if (!uiState.pairingStatusMessage.isNullOrBlank()) {
                        RRDivider()
                        Text(uiState.pairingStatusMessage, style = MaterialTheme.typography.bodySmall, color = RrColors.Info, modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp))
                    }
                }
                Spacer(Modifier.height(12.dp))
                if (cfg.linked) {
                    Row(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        RRButtonSecondary(
                            text = "Re-Link Device",
                            onClick = { vm.startLocalPairingAndAutoApproveIfSignedIn() },
                            modifier = Modifier.weight(1f)
                        )
                        RRButtonSecondary(
                            text = "Unlink",
                            contentColor = RrColors.Danger,
                            onClick = { confirmUnlink = true }
                        )
                    }
                } else {
                    RRButtonPrimary(
                        text = "Pair with Central Hub",
                        containerColor = RrColors.Crimson,
                        onClick = { vm.startLocalPairingAndAutoApproveIfSignedIn() },
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
                    )
                }
            }

            // 3. Hardware Metrics Grid + Expandable Details
            item {
                val batteryStatusText = (bat?.get("status")?.toString() ?: "Unknown").lowercase().replaceFirstChar { it.uppercase() }
                val thermalStatusText = formatThermalStatusLabel(therm?.get("androidThermalStatus")?.toString())
                val storageDetailText = "${storage?.get("usedPct") ?: "--"}% used • ${storage?.get("totalGb") ?: "--"} GB"

                RRFlatSection(
                    title = "Hardware Telemetry",
                    action = {
                        Row(
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(50))
                                .clickable { expandHardware = !expandHardware }
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(if (expandHardware) "Less" else "Expand", style = MaterialTheme.typography.labelSmall, color = RrColors.Info)
                            Icon(if (expandHardware) Icons.Outlined.KeyboardArrowUp else Icons.Outlined.KeyboardArrowDown, contentDescription = null, tint = RrColors.Info)
                        }
                    }
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        RRMetricTile("Battery", "${bat?.get("percentage") ?: "--"}%", batteryStatusText, RrColors.Success, Modifier.weight(1f), icon = Icons.Outlined.BatteryChargingFull, progressFraction = ((bat?.get("percentage") as? Number)?.toFloat() ?: 50f) / 100f)
                        RRMetricTile("Temperature", "${therm?.get("highestReliableC") ?: "--"}°C", thermalStatusText, RrColors.Warning, Modifier.weight(1f), icon = Icons.Outlined.Thermostat, progressFraction = 0.42f)
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        RRMetricTile("System RAM", "${mem?.get("usedPct") ?: "--"}%", "${mem?.get("usedMb") ?: "--"} / ${mem?.get("totalMb") ?: "--"} MB", RrColors.Info, Modifier.weight(1f), icon = Icons.Outlined.Memory, progressFraction = ((mem?.get("usedPct") as? Number)?.toFloat() ?: 45f) / 100f)
                        RRMetricTile("Free Storage", "${storage?.get("freeGb") ?: "--"} GB", storageDetailText, RrColors.Purple, Modifier.weight(1f), icon = Icons.Outlined.Storage, progressFraction = ((storage?.get("usedPct") as? Number)?.toFloat() ?: 35f) / 100f)
                    }
                    AnimatedVisibility(
                        visible = expandHardware,
                        enter = expandVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
                        exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedMotion))
                    ) {
                        Column(modifier = Modifier.padding(top = 12.dp)) {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                KeyValueRow("CPU Usage", cpu?.get("usagePct")?.let { "$it%" } ?: "Unavailable (OS Restricted)")
                                RRDivider()
                                KeyValueRow("CPU Freq / Cores", "${cpu?.get("avgFreqMhz") ?: "--"} MHz (${cpu?.get("cores") ?: "--"} cores)")
                                RRDivider()
                                KeyValueRow("App Memory", "${mem?.get("appUsedMb") ?: "--"} / ${mem?.get("appMaxMb") ?: "--"} MB")
                                RRDivider()
                                KeyValueRow("Signal / Link", "${net?.get("signalDbm") ?: "--"} dBm • ${net?.get("wifiLinkMbps") ?: "--"} Mbps")
                                RRDivider()
                                KeyValueRow("Battery Health", "${bat?.get("health") ?: "--"} • ${bat?.get("voltageV") ?: "--"} V")
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRButtonSecondary("Full Diagnostics", icon = Icons.Outlined.Speed, onClick = onOpenDiagnostics, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Permission Center", icon = Icons.Outlined.Security, onClick = onOpenPermissionCenter, modifier = Modifier.weight(1f))
                            }
                        }
                    }
                }
            }

            // 3b. Live Local Telemetry Graphs (Ops / Write In / Read Out / Data Speed / Memory)
            item {
                val liveLb by vm.localLiveTelemetryFlow.collectAsState()
                val lb = if (liveLb.sampleCount > 0) liveLb else uiState.localLiveTelemetry
                var localGraphTab by remember { mutableStateOf("ops") }
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        RRChip("Ops & I/O", localGraphTab == "ops", { localGraphTab = "ops" }, RrColors.Success)
                        RRChip("Data Speed", localGraphTab == "speed", { localGraphTab = "speed" }, RrColors.Info)
                        RRChip("Cache & Mem", localGraphTab == "mem", { localGraphTab = "mem" }, RrColors.Purple)
                    }
                    when (localGraphTab) {
                        "ops" -> RrMultiSeriesLiveChart(
                            title = "Local Edge Redis I/O",
                            subtitle = "Real-time Write In, Read Out & Ops/s",
                            series = listOf(
                                LiveChartSeries("Ops", RrColors.Success, lb.opsSeries, "ops/s", lb.latestOpsPerSec),
                                LiveChartSeries("Write", RrColors.Crimson, lb.writeInSeries, "/s", lb.latestWriteInPerSec),
                                LiveChartSeries("Read", RrColors.Info, lb.readOutSeries, "/s", lb.latestReadOutPerSec),
                                LiveChartSeries("Del", RrColors.Warning, lb.deleteSeries, "/s", lb.latestDeletesPerSec)
                            ),
                            unit = "ops/s",
                            isLive = rt.running
                        )
                        "speed" -> RrMultiSeriesLiveChart(
                            title = "Device Network Speed",
                            subtitle = "Live Downlink & Uplink KB/s",
                            series = listOf(
                                LiveChartSeries("Down", RrColors.Info, lb.downSpeedKbpsSeries, "KB/s", lb.latestDownKbps),
                                LiveChartSeries("Up", RrColors.Purple, lb.upSpeedKbpsSeries, "KB/s", lb.latestUpKbps)
                            ),
                            unit = "KB/s",
                            isLive = true
                        )
                        else -> {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                RrAnimatedGaugeRing(
                                    title = "Cache Hit",
                                    valueText = "${"%.1f".format(lb.latestCacheHitPct)}%",
                                    subtitle = "Local keyspace",
                                    fraction = lb.latestCacheHitPct / 100f,
                                    accent = RrColors.Success,
                                    isLive = rt.running,
                                    modifier = Modifier.weight(1f)
                                )
                                RrAnimatedGaugeRing(
                                    title = "Redis RAM",
                                    valueText = "${"%.1f".format(lb.latestMemoryMb)}M",
                                    subtitle = "Limit ${cfg.redisMaxMemory}",
                                    fraction = (lb.latestMemoryPct / 100f).coerceIn(0.02f, 1f),
                                    accent = RrColors.Purple,
                                    secondaryAccent = RrColors.Crimson,
                                    isLive = rt.running,
                                    modifier = Modifier.weight(1f)
                                )
                            }
                            RrMultiSeriesLiveChart(
                                title = "Local Memory & Cache Hit (%)",
                                series = listOf(
                                    LiveChartSeries("Hit %", RrColors.Success, lb.cacheHitSeries, "%", lb.latestCacheHitPct),
                                    LiveChartSeries("RAM %", RrColors.Purple, lb.memoryPctSeries, "%", lb.latestMemoryPct)
                                ),
                                unit = "%",
                                fixedMax = 100f,
                                isLive = rt.running
                            )
                        }
                    }
                    RrLiveTrafficPulseBar(
                        writeInPerSec = lb.latestWriteInPerSec,
                        readOutPerSec = lb.latestReadOutPerSec,
                        totalWrites = lb.totalWrites,
                        totalReads = lb.totalReads,
                        downKbps = lb.latestDownKbps,
                        upKbps = lb.latestUpKbps,
                        isLive = rt.running,
                        deletesPerSec = lb.latestDeletesPerSec,
                        totalDeletes = lb.totalDeletes
                    )
                }
            }

            // 4. Engine & Power Policy Configuration
            item {
                val powerExplain = when (cfg.powerOverride) {
                    "performance" -> "Peak polling speed when device stays cool."
                    "charging_eco" -> "Balanced polling while charging to reduce heat."
                    "thermal_throttle" -> "Protective low-power throttling & write guard."
                    else -> "Auto-scales polling rate by device temperature"
                }
                val powerOptions = listOf(
                    "auto" to "Auto",
                    "performance" to "Performance",
                    "charging_eco" to "Eco",
                    "thermal_throttle" to "Throttle"
                )
                RRFlatSection(title = "Engine & Power Mode", subtitle = powerExplain) {
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        items(powerOptions, key = { it.first }) { (modeId, modeLabel) ->
                            RRChip(modeLabel, cfg.powerOverride == modeId, {
                                persistCfg { it.powerOverride = modeId }
                            })
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        RRChip("Auto (${if (hasNativeC) "Native C" else "Kotlin"})", cfg.redisBackend == "auto", {
                            persistCfg { it.redisBackend = "auto" }
                        })
                        RRChip("Pure Kotlin RESP2", cfg.redisBackend == "kotlin", {
                            persistCfg { it.redisBackend = "kotlin" }
                        })
                    }
                }
            }

            // 4. Regional Edge Relay (strictly opt-in; hidden unless device passes RAM/NAT/power/thermal checks)
            item {
                RegionalRelaySection()
            }

            // 5. Privacy Controls (Hairline Divided)
            item {
                RRFlatSection(title = "Telemetry Privacy", subtitle = "Control what hardware data this node sends to Hub") { Spacer(Modifier.height(0.dp)) }
                RRGroupedList {
                    RRSystemSettingRow("Device Model & SoC", checked = cfg.telemetry.deviceInfo, onCheckedChange = { v ->
                        persistCfg { it.telemetry.deviceInfo = v }
                    })
                    RRDivider()
                    RRSystemSettingRow("Battery & Thermal Metrics", checked = cfg.telemetry.battery, onCheckedChange = { v ->
                        persistCfg { it.telemetry.battery = v }
                    })
                    RRDivider()
                    RRSystemSettingRow("Carrier & Traffic Speed", checked = cfg.telemetry.network, onCheckedChange = { v ->
                        persistCfg { it.telemetry.network = v }
                    })
                    RRDivider()
                    RRSystemSettingRow("Wi-Fi SSID & Local IP", checked = cfg.telemetry.networkDetails, onCheckedChange = { v ->
                        persistCfg { it.telemetry.networkDetails = v }
                    })
                    RRDivider()
                    RRSystemSettingRow(
                        title = "GPS Coordinates (Opt-In)",
                        subtitle = if (permStatus.fineLocationGranted) "Requires Location permission" else "Requires enabling GPS in Permission Center",
                        checked = cfg.telemetry.gps,
                        onCheckedChange = { wantsGps ->
                            if (wantsGps && !permStatus.fineLocationGranted) {
                                showGpsRationale = true
                            } else {
                                persistCfg { it.telemetry.gps = wantsGps }
                            }
                        }
                    )
                }
            }

            // 6. Recent Audit Logs Tail (Structured Mobile Timeline)
            item {
                RRFlatSection(title = "Recent Local Events", subtitle = "${logs.size} buffered lines") { Spacer(Modifier.height(0.dp)) }
                if (logs.isEmpty()) {
                    RRAlertBanner("No daemon events logged yet.", AlertBannerSeverity.INFO)
                } else {
                    val shown = logs.take(10)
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
            }
        }
    }
}
