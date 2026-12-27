package com.redrelay.android.ui.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.core.DeviceTier
import com.redrelay.android.core.DeviceTierProfiler
import com.redrelay.android.ui.theme.RedRelayTheme

private fun formatMbToGb(mb: Long): String {
    if (mb >= 1024L) {
        val gb = mb / 1024.0
        return if (gb >= 10.0) String.format(java.util.Locale.US, "%.0f GB", gb)
        else String.format(java.util.Locale.US, "%.1f GB", gb)
    }
    return "${mb} MB"
}

/**
 * Compact auto-tuned hardware profile badge shown during fast setup and in Settings.
 * Follows strict 8dp spacing grid and Material 3 tonal hierarchy.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DeviceTierBadge(
    profile: AdaptiveNodeProfile,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp
) {
    val tierColor = when (profile.tier) {
        DeviceTier.PRO -> RrColors.Success
        DeviceTier.BALANCED -> RrColors.Info
        DeviceTier.LITE -> RrColors.Warning
    }
    val tierLabel = "Auto-Tuned: ${profile.tier.name}"

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .clip(RrShapes.large)
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .border(1.dp, MaterialTheme.colorScheme.outlineVariant, RrShapes.large)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                imageVector = Icons.Outlined.Memory,
                contentDescription = null,
                tint = tierColor,
                modifier = Modifier.size(18.dp)
            )
            Text(
                text = tierLabel,
                style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            StatusPill(
                label = "${profile.targetUiFps} FPS",
                color = tierColor
            )
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            TierSpecChip("RAM ${formatMbToGb(profile.totalRamMb)}")
            TierSpecChip("Free ${formatMbToGb(profile.freeStorageMb)}")
            TierSpecChip("Redis ${profile.redisMaxMemoryMb} MB")
            TierSpecChip("${profile.maxDatabases} DBs")
            TierSpecChip("${profile.maxDirectPeers} Peers")
        }
    }
}

@Composable
private fun TierSpecChip(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier
            .clip(RrShapes.small)
            .background(MaterialTheme.colorScheme.surfaceContainerHigh)
            .padding(horizontal = 8.dp, vertical = 4.dp)
    )
}

@Preview(showBackground = true, name = "DeviceTierBadge Light")
@Composable
private fun DeviceTierBadgeLightPreview() {
    RedRelayTheme(darkTheme = false) {
        Surface(color = MaterialTheme.colorScheme.background) {
            DeviceTierBadge(
                profile = DeviceTierProfiler.computeProfile(
                    totalRamMb = 4096,
                    freeStorageMb = 8192,
                    cpuCores = 8,
                    isLowRamDevice = false
                ),
                modifier = Modifier.padding(vertical = 12.dp)
            )
        }
    }
}

@Preview(showBackground = true, name = "DeviceTierBadge Dark")
@Composable
private fun DeviceTierBadgeDarkPreview() {
    RedRelayTheme(darkTheme = true) {
        Surface(color = MaterialTheme.colorScheme.background) {
            DeviceTierBadge(
                profile = DeviceTierProfiler.computeProfile(
                    totalRamMb = 2048,
                    freeStorageMb = 1536,
                    cpuCores = 4,
                    isLowRamDevice = true
                ),
                modifier = Modifier.padding(vertical = 12.dp)
            )
        }
    }
}
