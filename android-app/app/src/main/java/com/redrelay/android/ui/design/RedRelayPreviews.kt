package com.redrelay.android.ui.design

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import com.redrelay.android.ui.state.RemoteNodeSummary

@Composable
private fun SampleDesignShowcase() {
    RedRelayAtmosphericBackdrop(showSubtleTopWash = true) {
        Column(
            modifier = Modifier.padding(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            RRTopAppBar(
                title = "Overview",
                subtitle = "@workspace",
                connectionState = RRConnectionState.CONNECTED,
                connectionLabel = "HUB LIVE",
                openAlertsCount = 1,
                onAlertsClick = {},
                onProfileClick = {},
                onRefresh = {}
            )
            RRElevatedPanel {
                RRConnectionIndicator(RRConnectionState.CONNECTED, "HUB LIVE")
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    RRMetricTile("Online Nodes", "3 / 4", "Healthy fleet", RrColors.Success, Modifier.weight(1f))
                    RRMetricTile("RTT P50", "24.2 ms", "Low jitter", RrColors.Info, Modifier.weight(1f))
                }
            }
            RRChartPanel(
                title = "Measured Ops/sec Preview",
                points = listOf(120f, 185f, 160f, 240f, 290f, 265f, 340f),
                unit = "ops/s",
                lineColor = RrColors.Success
            )
            RRGroupedList {
                RRNodeListItem(
                    node = RemoteNodeSummary(
                        nodeId = "node_preview_1",
                        nodeName = "Motorola Edge 70 Fusion",
                        runtimeType = "android_native",
                        online = true,
                        group = "edge",
                        tags = listOf("arm64"),
                        maintenance = false,
                        agentVersion = "4.0.0",
                        lastHeartbeatAt = "2026-12-23T15:00:00Z",
                        openAlerts = 0,
                        activeApps = 2,
                        usedMemHuman = "18.4MB",
                        maxMemHuman = "384MB",
                        totalKeys = 412,
                        opsPerSec = 265,
                        hitRate = 99.4,
                        ewmaRttMs = 24.2,
                        batteryPct = 86,
                        tempC = 32.1,
                        rawMap = emptyMap()
                    ),
                    selected = true,
                    onClick = {}
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                RRButtonPrimary("Start Node", onClick = {}, modifier = Modifier.weight(1f))
                RRButtonSecondary("Quick URI", onClick = {}, modifier = Modifier.weight(1f))
            }
        }
    }
}

@Preview(name = "Liquid Glass Dark 360dp", showBackground = true, showSystemUi = true, widthDp = 360, heightDp = 780)
@Composable
private fun PreviewDesignSystemDarkCompact() {
    RedRelayDesignTheme(darkTheme = true) {
        SampleDesignShowcase()
    }
}

@Preview(name = "Liquid Glass Light 360dp", showBackground = true, showSystemUi = true, widthDp = 360, heightDp = 780)
@Composable
private fun PreviewDesignSystemLightCompact() {
    RedRelayDesignTheme(darkTheme = false) {
        SampleDesignShowcase()
    }
}

@Preview(name = "Accessibility Font 1.3 Dark", showBackground = true, widthDp = 360, heightDp = 640, fontScale = 1.3f)
@Composable
private fun PreviewAccessibleLargeFont() {
    RedRelayDesignTheme(darkTheme = true) {
        RedRelayAtmosphericBackdrop(showSubtleTopWash = true) {
            Column(
                modifier = Modifier.padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    RRMetricTile("Online", "2 / 2", "Healthy", RrColors.Success, Modifier.weight(1f))
                    RRMetricTile("RTT P50", "24.2 ms", "Low jitter", RrColors.Info, Modifier.weight(1f))
                }
                RRAlertBanner("Sample state-driven warning notice wraps across 360dp safely at 1.3x font scale.", AlertBannerSeverity.WARNING)
                RRButtonPrimary("Start Edge Node", onClick = {}, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp))
            }
        }
    }
}

@Preview(name = "Tablet 840dp Liquid Glass", showBackground = true, widthDp = 840, heightDp = 600)
@Composable
private fun PreviewTabletWorkspaceHeader() {
    RedRelayDesignTheme(darkTheme = true) {
        RedRelayAtmosphericBackdrop(showSubtleTopWash = true) {
            Column {
                RRTopAppBar(
                    title = "Overview",
                    subtitle = "@workspace",
                    connectionState = RRConnectionState.CONNECTED,
                    connectionLabel = "HUB LIVE",
                    openAlertsCount = 1,
                    onAlertsClick = {},
                    onProfileClick = {},
                    onRefresh = {}
                )
                RRSubNavigation(
                    tabs = listOf("ov" to "Overview", "cfg" to "Config", "fo" to "Failover"),
                    selected = "ov",
                    onSelect = {},
                    modifier = Modifier.padding(top = 12.dp)
                )
            }
        }
    }
}
