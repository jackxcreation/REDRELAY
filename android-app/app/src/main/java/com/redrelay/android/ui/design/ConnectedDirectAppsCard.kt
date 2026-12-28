package com.redrelay.android.ui.design

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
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
import androidx.compose.material.icons.outlined.DevicesOther
import androidx.compose.material.icons.outlined.LinkOff
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.redrelay.android.network.DirectPeerSession
import com.redrelay.android.ui.theme.RedRelayTheme
import kotlinx.coroutines.delay

internal fun formatConnectedDuration(connectedAtMs: Long, nowMs: Long): String {
    val totalSec = ((nowMs - connectedAtMs) / 1000L).coerceAtLeast(0L)
    val hrs = totalSec / 3600L
    val mins = (totalSec % 3600L) / 60L
    val secs = totalSec % 60L
    return when {
        hrs > 0L -> "${hrs}h ${mins}m"
        mins > 0L -> "${mins}m ${secs}s"
        else -> "${secs}s"
    }
}

/**
 * Live Connected Direct Apps list backed by DirectPeerManager's StateFlow.
 * Respects DeviceTierProfiler: LITE tier renders static cards with zero heavy animations.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ConnectedDirectAppsCard(
    sessions: List<DirectPeerSession>,
    onKick: (DirectPeerSession) -> Unit,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp
) {
    val animationsEnabled = (rememberAdaptiveProfile()?.enableAnimations ?: true) && !rememberReducedMotion()
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var pendingKick by remember { mutableStateOf<DirectPeerSession?>(null) }

    LaunchedEffect(sessions.isNotEmpty()) {
        if (!sessions.isNotEmpty()) return@LaunchedEffect
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(if (animationsEnabled) 1_000L else 5_000L)
        }
    }

    pendingKick?.let { target ->
        RRConfirmationDialog(
            title = "Disconnect ${target.appName}?",
            message = "Immediately closes direct session ${target.sessionId} (${target.remoteHost.ifBlank { "peer" }}) and notifies Central Hub.",
            confirmLabel = "Kick",
            destructive = true,
            onDismiss = { pendingKick = null },
            onConfirm = {
                val s = target
                pendingKick = null
                onKick(s)
            }
        )
    }

    val containerMod = modifier
        .fillMaxWidth()
        .padding(horizontal = horizontalPadding)
        .clip(RrShapes.large)
        .background(MaterialTheme.colorScheme.surfaceContainer)
        .border(1.dp, MaterialTheme.colorScheme.outlineVariant, RrShapes.large)
        .then(
            if (animationsEnabled) {
                Modifier.animateContentSize(
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = Spring.StiffnessMediumLow
                    )
                )
            } else {
                Modifier
            }
        )
        .padding(16.dp)

    Column(
        modifier = containerMod,
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                imageVector = Icons.Outlined.DevicesOther,
                contentDescription = null,
                tint = RrColors.Success,
                modifier = Modifier.size(20.dp)
            )
            Text(
                text = "Connected Apps",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold),
                color = MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            StatusPill(
                label = "${sessions.size} ACTIVE",
                color = if (sessions.isNotEmpty()) RrColors.Success else RrColors.TextTertiary
            )
        }

        if (sessions.isEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RrShapes.medium)
                    .background(MaterialTheme.colorScheme.surfaceContainerHigh)
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(
                    imageVector = Icons.Outlined.LinkOff,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp)
                )
                Text(
                    text = "No apps currently connected",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
            }
        } else {
            sessions.forEachIndexed { index, session ->
                if (index > 0) RRDivider()
                DirectSessionRow(
                    session = session,
                    nowMs = nowMs,
                    onKickClick = { pendingKick = session }
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DirectSessionRow(
    session: DirectPeerSession,
    nowMs: Long,
    onKickClick: () -> Unit
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = session.appName.ifBlank { session.sessionId },
                        style = MaterialTheme.typography.titleSmall,
                        color = MaterialTheme.colorScheme.onSurface,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    StatusPill(label = "DIRECT", color = RrColors.Success)
                }
                Text(
                    text = session.remoteHost.ifBlank { "direct-peer" },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            RRButtonSecondary(
                text = "Kick",
                contentColor = RrColors.Danger,
                onClick = onKickClick
            )
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            SessionMetaChip("${session.commandsCount} cmds")
            SessionMetaChip("Up ${formatConnectedDuration(session.connectedAt, nowMs)}")
            if (session.allowedDbs.isNotEmpty()) {
                SessionMetaChip("DB ${session.allowedDbs.joinToString(",")}")
            }
        }
    }
}

@Composable
private fun SessionMetaChip(label: String) {
    Text(
        text = label,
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

@Preview(showBackground = true, name = "ConnectedDirectAppsCard Light")
@Composable
private fun ConnectedDirectAppsCardLightPreview() {
    val now = System.currentTimeMillis()
    RedRelayTheme(darkTheme = false) {
        Surface(color = MaterialTheme.colorScheme.background) {
            ConnectedDirectAppsCard(
                sessions = listOf(
                    DirectPeerSession(
                        sessionId = "dps_demo_1",
                        appName = "Shop API",
                        tokenId = "tok_1",
                        remoteHost = "shop-api.onrender.com",
                        connectedAt = now - 142_000L,
                        lastActivityAt = now - 2_000L,
                        commandsCount = 384L,
                        allowedDbs = listOf(0, 1)
                    )
                ),
                onKick = {},
                modifier = Modifier.padding(vertical = 12.dp)
            )
        }
    }
}

@Preview(showBackground = true, name = "ConnectedDirectAppsCard Dark Empty")
@Composable
private fun ConnectedDirectAppsCardDarkPreview() {
    RedRelayTheme(darkTheme = true) {
        Surface(color = MaterialTheme.colorScheme.background) {
            ConnectedDirectAppsCard(
                sessions = emptyList(),
                onKick = {},
                modifier = Modifier.padding(vertical = 12.dp)
            )
        }
    }
}
