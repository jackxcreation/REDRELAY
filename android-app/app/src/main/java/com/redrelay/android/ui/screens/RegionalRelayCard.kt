package com.redrelay.android.ui.screens

import android.content.Context
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.redrelay.android.R
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.LocaleAndTimeHelper
import com.redrelay.android.mesh.NatType
import com.redrelay.android.mesh.RegionalRelayService
import com.redrelay.android.mesh.RegionalRelayStatus
import com.redrelay.android.mesh.RelayEligibilityChecker
import com.redrelay.android.mesh.RelayEligibilityInput
import com.redrelay.android.mesh.RelayHealthState
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RedRelayDesignTheme
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrSpacing
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion

/**
 * Transparent Opt-In Card & Persistent Live Status Card for Regional Edge Relay.
 *
 * - Strictly hidden on ineligible devices (e.g. 2GB/4GB RAM, SYMMETRIC_CGNAT, low battery, hot phone).
 * - Shows clear E2EE zero-knowledge explanation, user-controlled caps, Wi-Fi-only toggle,
 *   and rewards earned before user explicitly opts in.
 * - Shows persistent live status card (tunnels, daily MB, state, 1-tap Stop) while active.
 */
@Composable
fun RegionalRelaySection() {
    val context = LocalContext.current
    val app = context.applicationContext as? RedRelayApp ?: return
    val relayStatus by RegionalRelayService.status.collectAsState()
    val prefs = remember(context) { context.getSharedPreferences("redrelay_mesh_prefs", Context.MODE_PRIVATE) }

    var dismissed by remember { mutableStateOf(prefs.getBoolean("prompt_dismissed", false)) }
    var eligible by remember { mutableStateOf(false) }
    var detectedNat by remember { mutableStateOf(NatType.UNKNOWN) }
    var dailyCapMb by remember { mutableIntStateOf(prefs.getInt("daily_data_cap_mb", 500)) }
    var batteryFloorPct by remember { mutableIntStateOf(prefs.getInt("battery_floor_pct", 35)) }
    var wifiOnly by remember { mutableStateOf(prefs.getBoolean("wifi_only", true)) }
    var allowCellularOptIn by remember { mutableStateOf(prefs.getBoolean("cellular_relay_opt_in", false)) }

    LaunchedEffect(Unit) {
        val (nat, rtt) = RelayEligibilityChecker.probeNatType(timeoutMs = 2000)
        detectedNat = nat
        val bat = runCatching { app.telemetryCollector.getBatteryInfo() }.getOrNull()
        val pct = (bat?.get("percentage") as? Number)?.toInt() ?: 0
        val charging = bat?.get("charging") == true
        val tempC = (bat?.get("temperatureC") as? Number)?.toFloat() ?: 40f
        val unmetered = RegionalRelayService.isConnectionUnmetered(context)
        val res = RelayEligibilityChecker.evaluate(
            RelayEligibilityInput(
                profile = app.deviceProfile,
                freeRamMb = app.deviceProfile.availRamMb,
                natType = nat,
                batteryPct = pct,
                isCharging = charging,
                batteryTempC = tempC,
                networkRttMs = rtt,
                hasIpv6Global = nat == NatType.OPEN_IPV6,
                isUnmetered = unmetered,
                allowMeteredOptIn = allowCellularOptIn
            )
        )
        eligible = res.eligible
    }

    val reducedMotion = rememberReducedMotion()
    AnimatedVisibility(
        visible = relayStatus.running || (eligible && !dismissed),
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically()
    ) {
        AnimatedContent(
            targetState = relayStatus.running,
            transitionSpec = {
                fadeIn(spring(stiffness = if (reducedMotion) Spring.StiffnessHigh else Spring.StiffnessMedium)) togetherWith
                    fadeOut(spring(stiffness = Spring.StiffnessMedium))
            },
            label = "relay_card_state"
        ) { isRunning ->
            if (isRunning) {
                RegionalRelayActiveCard(
                    status = relayStatus,
                    onStop = { RegionalRelayService.stop(context) }
                )
            } else {
                RegionalRelayOptInCard(
                    natType = detectedNat,
                    dailyCapMb = dailyCapMb,
                    batteryFloorPct = batteryFloorPct,
                    wifiOnly = wifiOnly,
                    allowCellularOptIn = allowCellularOptIn,
                    onDailyCapChange = {
                        dailyCapMb = it
                        prefs.edit().putInt("daily_data_cap_mb", it).apply()
                    },
                    onBatteryFloorChange = {
                        batteryFloorPct = it
                        prefs.edit().putInt("battery_floor_pct", it).apply()
                    },
                    onWifiOnlyChange = {
                        wifiOnly = it
                        if (it) allowCellularOptIn = false
                        prefs.edit().putBoolean("wifi_only", it).putBoolean("cellular_relay_opt_in", allowCellularOptIn).apply()
                    },
                    onCellularOptInChange = {
                        allowCellularOptIn = it
                        prefs.edit().putBoolean("cellular_relay_opt_in", it).apply()
                    },
                    onEnable = {
                        prefs.edit()
                            .putInt("daily_data_cap_mb", dailyCapMb)
                            .putInt("battery_floor_pct", batteryFloorPct)
                            .putBoolean("wifi_only", wifiOnly)
                            .putBoolean("cellular_relay_opt_in", allowCellularOptIn)
                            .apply()
                        RegionalRelayService.start(context)
                    },
                    onDismiss = {
                        dismissed = true
                        prefs.edit().putBoolean("prompt_dismissed", true).apply()
                    }
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun RegionalRelayOptInCard(
    natType: NatType,
    dailyCapMb: Int,
    batteryFloorPct: Int,
    wifiOnly: Boolean,
    allowCellularOptIn: Boolean = false,
    onDailyCapChange: (Int) -> Unit,
    onBatteryFloorChange: (Int) -> Unit,
    onWifiOnlyChange: (Boolean) -> Unit,
    onCellularOptInChange: (Boolean) -> Unit = {},
    onEnable: () -> Unit,
    onDismiss: () -> Unit
) {
    RRElevatedPanel(
        modifier = Modifier
            .fillMaxWidth()
            .animateContentSize(spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow))
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(RrSpacing.md)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(RrSpacing.sm)
            ) {
                Text(
                    text = stringResource(R.string.relay_optin_title),
                    style = MaterialTheme.typography.titleMedium,
                    color = RrColors.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                StatusPill(natType.name, RrColors.Info)
            }

            Text(
                text = stringResource(R.string.relay_optin_desc),
                style = MaterialTheme.typography.bodySmall,
                color = RrColors.TextSecondary
            )

            Surface(
                color = RrColors.SuccessDim,
                shape = MaterialTheme.shapes.medium,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text(
                    text = stringResource(R.string.relay_reward_banner),
                    style = MaterialTheme.typography.labelMedium,
                    color = RrColors.Success,
                    modifier = Modifier.padding(horizontal = RrSpacing.md, vertical = RrSpacing.sm)
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(RrSpacing.xs)) {
                Text(
                    text = stringResource(R.string.relay_daily_cap),
                    style = MaterialTheme.typography.labelMedium,
                    color = RrColors.TextSecondary
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(RrSpacing.sm),
                    verticalArrangement = Arrangement.spacedBy(RrSpacing.sm)
                ) {
                    listOf(250, 500, 1000, 2000).forEach { cap ->
                        RRChip("${cap} MB", dailyCapMb == cap, { onDailyCapChange(cap) })
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(RrSpacing.xs)) {
                Text(
                    text = stringResource(R.string.relay_battery_floor),
                    style = MaterialTheme.typography.labelMedium,
                    color = RrColors.TextSecondary
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(RrSpacing.sm),
                    verticalArrangement = Arrangement.spacedBy(RrSpacing.sm)
                ) {
                    listOf(25, 35, 45).forEach { pct ->
                        RRChip("${pct}%", batteryFloorPct == pct, { onBatteryFloorChange(pct) })
                    }
                }
            }

            RRDivider()
            RRSystemSettingRow(
                title = stringResource(R.string.relay_wifi_only),
                subtitle = stringResource(R.string.relay_wifi_only_sub),
                checked = wifiOnly,
                onCheckedChange = onWifiOnlyChange
            )
            AnimatedVisibility(visible = !wifiOnly) {
                RRSystemSettingRow(
                    title = stringResource(R.string.relay_cellular_optin),
                    subtitle = "${dailyCapMb} MB / day cap",
                    checked = allowCellularOptIn,
                    onCheckedChange = onCellularOptInChange
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(RrSpacing.sm),
                verticalAlignment = Alignment.CenterVertically
            ) {
                RRButtonSecondary(
                    text = stringResource(R.string.relay_not_now),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp)
                )
                RRButtonPrimary(
                    text = stringResource(R.string.relay_enable),
                    onClick = onEnable,
                    modifier = Modifier.weight(1f).heightIn(min = 48.dp)
                )
            }
        }
    }
}

@Composable
fun RegionalRelayActiveCard(
    status: RegionalRelayStatus,
    onStop: () -> Unit
) {
    val badgeColor = when (status.healthState) {
        RelayHealthState.ACTIVE -> RrColors.Success
        RelayHealthState.DRAINING -> RrColors.Warning
        RelayHealthState.COOLDOWN -> RrColors.Info
    }
    RRElevatedPanel(modifier = Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(RrSpacing.md)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(RrSpacing.sm)
            ) {
                Text(
                    text = stringResource(R.string.relay_active_title),
                    style = MaterialTheme.typography.titleMedium,
                    color = RrColors.TextPrimary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                StatusPill(status.healthState.name, badgeColor)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(RrSpacing.md),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = LocaleAndTimeHelper.formatNumber(status.activeTunnels),
                        style = MaterialTheme.typography.titleLarge,
                        color = RrColors.TextPrimary
                    )
                    Text(
                        text = stringResource(R.string.relay_tunnels_label),
                        style = MaterialTheme.typography.labelSmall,
                        color = RrColors.TextSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "${"%.1f".format(status.dataUsedMbToday)} / ${status.dailyDataCapMb} MB",
                        style = MaterialTheme.typography.titleMedium,
                        color = RrColors.TextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = stringResource(R.string.relay_data_used),
                        style = MaterialTheme.typography.labelSmall,
                        color = RrColors.TextSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            if (!status.lastReason.isNullOrBlank()) {
                Text(
                    text = "Status note: ${status.lastReason}",
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.TextSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }

            RRButtonPrimary(
                text = stringResource(R.string.relay_stop),
                containerColor = RrColors.Danger,
                onClick = onStop,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
            )
        }
    }
}

@Preview(showBackground = true, name = "Relay Opt-In Light", widthDp = 360)
@Composable
private fun PreviewRelayOptInLight() {
    RedRelayDesignTheme(darkTheme = false) {
        Column(modifier = Modifier.padding(RrSpacing.lg)) {
            RegionalRelayOptInCard(
                natType = NatType.OPEN_IPV6,
                dailyCapMb = 500,
                batteryFloorPct = 35,
                wifiOnly = true,
                onDailyCapChange = {},
                onBatteryFloorChange = {},
                onWifiOnlyChange = {},
                onEnable = {},
                onDismiss = {}
            )
        }
    }
}

@Preview(showBackground = true, name = "Relay Opt-In Dark", widthDp = 360)
@Composable
private fun PreviewRelayOptInDark() {
    RedRelayDesignTheme(darkTheme = true) {
        Column(modifier = Modifier.padding(RrSpacing.lg)) {
            RegionalRelayActiveCard(
                status = RegionalRelayStatus(
                    running = true,
                    healthState = RelayHealthState.ACTIVE,
                    activeTunnels = 4,
                    dataUsedMbToday = 42.3,
                    dailyDataCapMb = 500
                ),
                onStop = {}
            )
        }
    }
}
