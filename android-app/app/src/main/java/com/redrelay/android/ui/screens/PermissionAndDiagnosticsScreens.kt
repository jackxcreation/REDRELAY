package com.redrelay.android.ui.screens

import android.os.Build
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BatteryChargingFull
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.PermissionCategory
import com.redrelay.android.ui.PermissionHelper
import com.redrelay.android.ui.PermissionStatusSnapshot
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRPermissionRow
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.RedRelayUiState

@Composable
fun PermissionCenterScreen(
    uiState: RedRelayUiState,
    permStatus: PermissionStatusSnapshot,
    onRequestNotifications: () -> Unit,
    onRequestPhoneState: () -> Unit,
    onRequestFineLocation: () -> Unit,
    onRequestBackgroundLocation: () -> Unit,
    onRefreshPerms: () -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    var cfg by remember(uiState.config) { mutableStateOf(uiState.config) }
    fun persistPermCfg(mutate: (com.redrelay.android.core.RedRelayConfig) -> Unit) {
        scope.launch(Dispatchers.IO) {
            runCatching {
                val fresh = app.configManager.load()
                mutate(fresh)
                app.configManager.save(fresh)
                val updated = app.configManager.loadCached()
                withContext(Dispatchers.Main) { cfg = updated }
            }
        }
    }
    var rationaleType by remember { mutableStateOf<String?>(null) }
    var oemFeedback by remember { mutableStateOf<String?>(null) }

    // Contextual Rationale Sheet shown BEFORE invoking Android's runtime prompt (Section 10.3)
    when (rationaleType) {
        "notifications" -> RRBottomSheet(
            title = "Allow Edge Node Notifications?",
            subtitle = "Background Runtime • Optional unless running Edge Node",
            onDismiss = { rationaleType = null }
        ) {
            Text(
                "Android requires a visible foreground notification while the local Redis Edge Node runs continuously, and uses notifications to surface boot recovery prompts.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary("Not Now", onClick = { rationaleType = null }, modifier = Modifier.weight(1f))
                RRButtonPrimary("Continue", onClick = { rationaleType = null; onRequestNotifications() }, modifier = Modifier.weight(1f))
            }
        }
        "phone_state" -> RRBottomSheet(
            title = "Cellular Radio Telemetry Access?",
            subtitle = "Hardware Telemetry • Best-effort, completely optional",
            onDismiss = { rationaleType = null }
        ) {
            Text(
                "Used strictly to identify 5G NR vs 4G LTE network generation in diagnostics. Your core Redis engine, carrier name, and traffic stats work without this.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary("Decline", onClick = { rationaleType = null }, modifier = Modifier.weight(1f))
                RRButtonPrimary("Allow Prompt", onClick = { rationaleType = null; onRequestPhoneState() }, modifier = Modifier.weight(1f))
            }
        }
        "location_feature" -> RRBottomSheet(
            title = "Enable Location Telemetry?",
            subtitle = "Privacy Opt-In • Strictly OFF by default",
            onDismiss = { rationaleType = null }
        ) {
            Text(
                "GPS is NEVER needed for Redis or Wi-Fi/cellular connections. Enable this only if you intentionally want device GPS coordinates or detailed Wi-Fi SSID reported to your Central Hub.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary("Keep Off", onClick = {
                    persistPermCfg { it.telemetry.gps = false }
                    rationaleType = null
                }, modifier = Modifier.weight(1f))
                RRButtonPrimary("Enable Location Feature", onClick = {
                    persistPermCfg { it.telemetry.gps = true }
                    rationaleType = null
                    onRequestFineLocation()
                }, modifier = Modifier.weight(1f))
            }
        }
        "bg_location" -> RRBottomSheet(
            title = "Background Location Access?",
            subtitle = "Privacy Opt-In • Needed only while minimized",
            onDismiss = { rationaleType = null }
        ) {
            Text(
                "On Android 10+, updating GPS telemetry when RedRelay is minimized requires choosing 'Allow all the time' in Android Location settings.",
                style = MaterialTheme.typography.bodyMedium
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary("Cancel", onClick = { rationaleType = null }, modifier = Modifier.weight(1f))
                RRButtonPrimary("Open System Prompt", onClick = { rationaleType = null; onRequestBackgroundLocation() }, modifier = Modifier.weight(1f))
            }
        }
    }

    val categories = listOf(
        PermissionCategory.CONNECTIVITY to ("Category A — Core Connectivity" to "Essential network access; never requires GPS"),
        PermissionCategory.BACKGROUND_RUNTIME to ("Category B — Background Runtime" to "Foreground service rules for Android ${Build.VERSION.RELEASE}"),
        PermissionCategory.HARDWARE_TELEMETRY to ("Category C — Hardware Telemetry" to "Cellular radio & best-effort hardware sensors"),
        PermissionCategory.PRIVACY_LOCATION to ("Category D — Optional Privacy Features" to "GPS stays off unless explicitly enabled"),
        PermissionCategory.BATTERY_AND_OEM to ("Category E — Battery & OEM Management" to "Device-specific standby and optimization controls")
    )

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Permission Center",
            subtitle = "Android ${Build.VERSION.RELEASE} (SDK ${permStatus.androidSdk}) • Checked ${permStatus.checkedAtDisplay}",
            onBack = onBack,
            onRefresh = onRefreshPerms
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            // Overall Readiness Panel
            item {
                RRElevatedPanel(
                    borderColor = if (permStatus.essentialEdgeMissingCount == 0) RrColors.Success.copy(alpha = 0.45f) else RrColors.Warning.copy(alpha = 0.45f)
                ) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("Readiness Status", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                            Spacer(Modifier.height(2.dp))
                            Text(permStatus.readinessSummary, style = MaterialTheme.typography.titleLarge)
                        }
                        StatusPill(
                            label = if (uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) "CONTROLLER" else "EDGE NODE",
                            color = RrColors.Info
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        RRMetricTile(
                            label = "Essential Edge",
                            value = "${permStatus.essentialEdgeMissingCount} Missing",
                            detail = if (permStatus.notificationsGranted) "Notifications ready" else "Needs Notifications",
                            accent = if (permStatus.essentialEdgeMissingCount == 0) RrColors.Success else RrColors.Warning,
                            modifier = Modifier.weight(1f)
                        )
                        RRMetricTile(
                            label = "Battery Mode",
                            value = if (permStatus.batteryUnrestricted) "Unrestricted" else "Optimized",
                            detail = if (permStatus.powerSaveActive) "Battery Saver active" else "${permStatus.oemManufacturer} device",
                            accent = if (permStatus.batteryUnrestricted) RrColors.Success else RrColors.Warning,
                            modifier = Modifier.weight(1f)
                        )
                    }
                }
            }

            if (cfg.lastBootNotice.isNotBlank()) {
                item {
                    RRAlertBanner(
                        message = cfg.lastBootNotice,
                        severity = AlertBannerSeverity.WARNING,
                        onDismiss = {
                            persistPermCfg { it.lastBootNotice = "" }
                        }
                    )
                }
            }

            if (oemFeedback != null) {
                item {
                    RRAlertBanner(
                        message = oemFeedback!!,
                        severity = AlertBannerSeverity.INFO,
                        onDismiss = { oemFeedback = null }
                    )
                }
            }

            // Granular Categories A -> E
            categories.forEach { (cat, headerPair) ->
                val catItems = permStatus.items.filter { it.category == cat }
                if (catItems.isNotEmpty()) {
                    item {
                        RRFlatSection(title = headerPair.first, subtitle = headerPair.second) {
                            Spacer(Modifier.height(0.dp))
                        }
                        RRGroupedList {
                            catItems.forEachIndexed { idx, permItem ->
                                if (idx > 0) RRDivider()
                                RRPermissionRow(
                                    item = permItem,
                                    onPrimaryAction = when (permItem.id) {
                                        "notifications" -> ({ rationaleType = "notifications" })
                                        "fgs_datasync" -> ({ PermissionHelper.openNotificationSettings(context) })
                                        "phone_state" -> ({ rationaleType = "phone_state" })
                                        "fine_location" -> ({ rationaleType = "location_feature" })
                                        "bg_location" -> ({ rationaleType = "bg_location" })
                                        "battery_unrestricted" -> ({
                                            PermissionHelper.openBatteryOptimizationDialog(context)
                                            onRefreshPerms()
                                        })
                                        "oem_autostart" -> if (permItem.manifestPermission == null && permStatus.oemAutoStartAvailable) {
                                            {
                                                val opened = PermissionHelper.openOemAutoStartSettings(context)
                                                oemFeedback = if (opened) "Opened ${permStatus.oemManufacturer} AutoStart settings." else "OEM activity not exported; opened App Details."
                                            }
                                        } else null
                                        else -> null
                                    },
                                    onOpenSettings = { PermissionHelper.openAppSettings(context) }
                                )
                            }

                            if (cat == PermissionCategory.BACKGROUND_RUNTIME) {
                                RRDivider()
                                RRSystemSettingRow(
                                    title = "Boot Recovery Preference (Best-Effort)",
                                    subtitle = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                                        "Attempts Edge Node launch after unlock/update; posts a Resume alert if Android blocks background start."
                                    } else {
                                        "Attempt Edge Node recovery after device reboot when battery/OEM policies allow."
                                    },
                                    checked = cfg.autoStartOnBoot,
                                    onCheckedChange = { enabled ->
                                        persistPermCfg { it.autoStartOnBoot = enabled }
                                    }
                                )
                            }

                            if (cat == PermissionCategory.PRIVACY_LOCATION) {
                                RRDivider()
                                RRSystemSettingRow(
                                    title = "Enable Location Telemetry (GPS)",
                                    subtitle = if (cfg.telemetry.gps) "Enabled — reports GPS fix when permission is granted" else "Off by default — core Redis telemetry unaffected",
                                    checked = cfg.telemetry.gps,
                                    onCheckedChange = { wantsLocation ->
                                        if (wantsLocation) {
                                            if (!permStatus.fineLocationGranted) {
                                                rationaleType = "location_feature"
                                            } else {
                                                persistPermCfg { it.telemetry.gps = true }
                                            }
                                        } else {
                                            persistPermCfg { it.telemetry.gps = false }
                                        }
                                    }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private enum class DiagSection(val title: String) {
    BATTERY("Battery"),
    NETWORK("Network"),
    COMPUTE("CPU & RAM")
}

@Composable
fun HardwareDiagnosticsScreen(
    uiState: RedRelayUiState,
    permStatus: PermissionStatusSnapshot,
    onOpenPermissionCenter: () -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val serviceRt by RedRelayForegroundService.runtimeState.collectAsState()
    val uplink by app.hubUplink.status.collectAsState()
    var activeTab by remember { mutableStateOf(DiagSection.BATTERY) }

    val bat = uiState.localHardware["battery"] as? Map<*, *>
    val therm = uiState.localHardware["temperature"] as? Map<*, *>
    val mem = uiState.localHardware["memory"] as? Map<*, *>
    val cpu = uiState.localHardware["cpu"] as? Map<*, *>
    val net = uiState.localHardware["network"] as? Map<*, *>
    val speed = net?.get("speed") as? Map<*, *>
    val daily = net?.get("dataUsedToday") as? Map<*, *>
    val storage = uiState.localHardware["storage"] as? Map<*, *>

    val reducedMotion = rememberReducedMotion()

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Hardware Diagnostics",
            subtitle = "On-device sensors & live network traffic",
            onBack = onBack,
            trailingActions = {
                StatusPill("LIVE 2.5s", RrColors.Success)
            }
        )

        RRSegmentedControl(
            options = DiagSection.entries.map { it to it.title },
            selected = activeTab,
            onSelect = { activeTab = it },
            modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp)
        )

        AnimatedContent(
            targetState = activeTab,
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
            label = "diagSectionTransition"
        ) { shownTab ->
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 16.dp, top = 4.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            when (shownTab) {
                DiagSection.BATTERY -> {
                    item {
                        RRFlatSection(
                            title = "Power & Battery Health",
                            subtitle = "Live Android BatteryManager readings & standby status"
                        ) {
                            Spacer(Modifier.height(0.dp))
                        }
                        RRGroupedList {
                            KeyValueRow("Battery Level", "${bat?.get("percentage") ?: "Unavailable"}%", RrColors.Success)
                            RRDivider()
                            KeyValueRow("Charging State", "${bat?.get("status") ?: "Unknown"} (${bat?.get("plugged") ?: "--"})")
                            RRDivider()
                            KeyValueRow("Battery Temp", "${bat?.get("tempC") ?: "Unavailable"} °C", RrColors.Warning)
                            RRDivider()
                            KeyValueRow("Voltage / Current", "${bat?.get("voltageV") ?: "--"} V • ${bat?.get("currentMa")?.let { "${it} mA" } ?: "Unavailable"}")
                            RRDivider()
                            KeyValueRow("Health Status", bat?.get("health")?.toString() ?: "Unknown")
                            RRDivider()
                            KeyValueRow("OS Power Saver", if (permStatus.powerSaveActive) "Active (Throttled)" else "Off", if (permStatus.powerSaveActive) RrColors.Warning else RrColors.Success)
                            RRDivider()
                            KeyValueRow("Battery Exemption", if (permStatus.batteryUnrestricted) "Unrestricted" else "Standard Optimized", if (permStatus.batteryUnrestricted) RrColors.Success else RrColors.Warning)
                        }
                    }
                    item {
                        RRFlatSection(
                            title = "Standby Impact Guide",
                            subtitle = "How Android Doze affects a long-running local Edge Node"
                        ) {
                            RRAlertBanner(
                                message = if (permStatus.batteryUnrestricted) {
                                    "Unrestricted battery is active. Hub WebSockets and periodic watchdogs receive minimal Doze interference, though ${permStatus.oemManufacturer} thermal limits still protect hardware."
                                } else {
                                    "Android Battery Optimization may defer heartbeats after screen lock. Open Permission Center -> Category E to set Unrestricted for continuous Edge Node stability."
                                },
                                severity = if (permStatus.batteryUnrestricted) AlertBannerSeverity.SUCCESS else AlertBannerSeverity.INFO,
                                horizontalPadding = 0.dp
                            )
                            Spacer(Modifier.height(10.dp))
                            RRButtonSecondary(
                                text = "Manage in Permission Center",
                                icon = Icons.Outlined.Security,
                                onClick = onOpenPermissionCenter,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                }

                DiagSection.NETWORK -> {
                    item {
                        RRFlatSection(
                            title = "Active Radio & Link",
                            subtitle = "Transport link state separated from historical byte counters"
                        ) {
                            Spacer(Modifier.height(0.dp))
                        }
                        RRGroupedList {
                            KeyValueRow("Transport", net?.get("transport")?.toString() ?: "Unavailable", RrColors.Info)
                            RRDivider()
                            KeyValueRow("Carrier / Operator", net?.get("operator")?.toString() ?: "Unknown")
                            RRDivider()
                            KeyValueRow(
                                label = "Cellular Generation",
                                value = if (permStatus.phoneStateGranted) (net?.get("cellularGeneration")?.toString() ?: "Unknown") else "Permission Optional",
                                valueColor = if (permStatus.phoneStateGranted) RrColors.TextPrimary else RrColors.TextTertiary
                            )
                            RRDivider()
                            KeyValueRow(
                                label = "Signal / Link",
                                value = "${net?.get("signalDbm")?.let { "$it dBm" } ?: "--"} • ${net?.get("wifiLinkMbps")?.let { "$it Mbps" } ?: "--"}"
                            )
                            RRDivider()
                            KeyValueRow(
                                label = "Last Hub Message",
                                value = uplink.lastHubMsgAt?.take(19) ?: if (uplink.connected) "Live" else "Disconnected",
                                valueColor = if (uplink.connected) RrColors.Success else RrColors.TextSecondary
                            )
                        }
                    }
                    item {
                        RRFlatSection(
                            title = "Measured Link Rate vs Today's Traffic",
                            subtitle = "Live delta speeds vs cumulative daily App & Device TrafficStats"
                        ) {
                            Spacer(Modifier.height(0.dp))
                        }
                        RRGroupedList {
                            val rxRate = ((speed?.get("downloadBps") as? Number)?.toLong() ?: 0L) / 1024.0
                            val txRate = ((speed?.get("uploadBps") as? Number)?.toLong() ?: 0L) / 1024.0
                            val appRx = ((daily?.get("termuxAgentRxBytes") as? Number)?.toLong() ?: 0L)
                            val appTx = ((daily?.get("termuxAgentTxBytes") as? Number)?.toLong() ?: 0L)
                            val devTotal = ((daily?.get("deviceTotalBytes") as? Number)?.toLong() ?: 0L)

                            KeyValueRow("Current Downlink / Uplink", "${"%.1f".format(rxRate)} KB/s ↓ • ${"%.1f".format(txRate)} KB/s ↑", RrColors.Info)
                            RRDivider()
                            KeyValueRow("RedRelay App RX / TX Today", "${formatMbOrKb(appRx)} ↓ • ${formatMbOrKb(appTx)} ↑", RrColors.Success)
                            RRDivider()
                            KeyValueRow("Device Total Traffic Today", formatMbOrKb(devTotal))
                        }
                    }
                }

                DiagSection.COMPUTE -> {
                    item {
                        RRFlatSection(
                            title = "CPU, Memory & Storage",
                            subtitle = "Kernel-restricted metrics are labeled honestly when unavailable"
                        ) {
                            Spacer(Modifier.height(0.dp))
                        }
                        RRGroupedList {
                            val cpuPct = cpu?.get("usagePct")?.let { "$it%" } ?: "Unavailable (OS Restricted)"
                            val freqStr = cpu?.get("avgFreqMhz")?.let { "${it} MHz avg / ${cpu["maxFreqMhz"] ?: "--"} MHz max" } ?: "Restricted"
                            val appMemStr = "${mem?.get("appUsedMb") ?: "--"} / ${mem?.get("appMaxMb") ?: "--"} MB JVM"
                            val redisMemBytes = (storage?.get("redisDataBytes") as? Number)?.toLong() ?: 0L

                            KeyValueRow("SoC / Cores", "${cpu?.get("soc") ?: Build.HARDWARE} (${cpu?.get("cores") ?: "--"} cores)")
                            RRDivider()
                            KeyValueRow("CPU Utilization", cpuPct, if (cpu?.get("usagePct") != null) RrColors.Info else RrColors.TextTertiary)
                            RRDivider()
                            KeyValueRow("Core Frequency", freqStr)
                            RRDivider()
                            KeyValueRow("System RAM", "${mem?.get("usedMb") ?: "--"} / ${mem?.get("totalMb") ?: "--"} MB (${mem?.get("usedPct") ?: "--"}%)")
                            RRDivider()
                            KeyValueRow("App Process Memory", appMemStr)
                            RRDivider()
                            KeyValueRow("Local Redis Health", "${serviceRt.redisBackend} (${if (serviceRt.running) "Running" else "Stopped"})", if (serviceRt.running) RrColors.Success else RrColors.TextSecondary)
                            RRDivider()
                            KeyValueRow("/data Storage Free", "${storage?.get("freeGb") ?: "--"} / ${storage?.get("totalGb") ?: "--"} GB")
                            RRDivider()
                            KeyValueRow("Redis Persistence Size", formatMbOrKb(redisMemBytes))
                            RRDivider()
                            KeyValueRow("Highest Reliable Temp", "${therm?.get("highestReliableC") ?: "--"} °C (${therm?.get("androidThermalStatus") ?: "NONE"})", RrColors.Warning)
                        }
                    }
                }
            }
        }
        }
    }
}

private fun formatMbOrKb(bytes: Long): String {
    return when {
        bytes >= 1024L * 1024L * 1024L -> "${"%.2f".format(bytes / (1024.0 * 1024.0 * 1024.0))} GB"
        bytes >= 1024L * 1024L -> "${"%.2f".format(bytes / (1024.0 * 1024.0))} MB"
        bytes >= 1024L -> "${"%.1f".format(bytes / 1024.0)} KB"
        else -> "$bytes B"
    }
}
