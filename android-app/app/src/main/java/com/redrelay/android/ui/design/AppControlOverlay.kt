package com.redrelay.android.ui.design

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import com.redrelay.android.ui.state.AppControlBus
import kotlinx.coroutines.delay
import java.time.Instant

object AdminPushNotifier {
    private const val CHANNEL_ID = "redrelay_admin_push_v1"

    fun showSystemAlert(context: Context, title: String, message: String, severity: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "RedRelay Admin Alerts", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Critical admin notices, locks, and maintenance alerts"
            }
            nm.createNotificationChannel(ch)
        }
        val prio = if (severity.equals("critical", true)) NotificationCompat.PRIORITY_MAX else NotificationCompat.PRIORITY_HIGH
        val notif = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title.ifBlank { "RedRelay Notice" })
            .setContentText(message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(message))
            .setPriority(prio)
            .setAutoCancel(true)
            .build()
        nm.notify((System.currentTimeMillis() % 100000).toInt() + 9000, notif)
    }
}

private fun parseIsoMs(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    return runCatching { Instant.parse(iso.trim()).toEpochMilli() }.getOrNull()
}

private fun formatCountdown(remMs: Long): String {
    val totalSec = (remMs / 1000L).coerceAtLeast(0L)
    val h = totalSec / 3600L
    val m = (totalSec % 3600L) / 60L
    val s = totalSec % 60L
    return if (h > 0) "${h}h ${m}m ${s}s" else if (m > 0) "${m}m ${s}s" else "${s}s"
}

/**
 * Root-level App Governance Overlay (hosted inside RedRelayDesignTheme):
 * Enforces Hard Lock, Device Ban, Force Update, Scheduled Maintenance & Admin Alerts instantly.
 */
@Composable
fun AppControlHostOverlay(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val policy by AppControlBus.policy.collectAsState()
    val currentVer = remember {
        runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "3.2.7" }.getOrDefault("3.2.7")
    }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    val needsClock = policy.maintenanceEnabled || !policy.lockUntilIso.isNullOrBlank()
    LaunchedEffect(needsClock) {
        if (!needsClock) return@LaunchedEffect
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1000L)
        }
    }

    val startMs = parseIsoMs(policy.maintenanceStartsAtIso)
    val endMs = parseIsoMs(policy.maintenanceEndsAtIso)
    val maintActiveNow = policy.maintenanceEnabled &&
        (startMs == null || nowMs >= startMs) &&
        (endMs == null || nowMs < endMs)
    val maintUpcoming = policy.maintenanceEnabled && startMs != null && nowMs < startMs
    val forceUpdateBlocking = policy.forceUpdate && AppControlBus.isVersionBelow(currentVer, policy.minAppVersion)

    Box(modifier = Modifier.fillMaxSize()) {
        content()

        // Upcoming or Banner-mode Maintenance Top Strip
        AnimatedVisibility(
            visible = (maintUpcoming || (maintActiveNow && policy.maintenanceMode != "block")) && !policy.locked && !policy.banned,
            enter = slideInVertically { -it } + fadeIn(),
            exit = slideOutVertically { -it } + fadeOut(),
            modifier = Modifier
                .align(Alignment.TopCenter)
                .statusBarsPadding()
                .padding(horizontal = 12.dp, vertical = 6.dp)
        ) {
            val detail = when {
                maintUpcoming && startMs != null -> "Starts in ${formatCountdown(startMs - nowMs)}"
                endMs != null -> "Ends in ${formatCountdown(endMs - nowMs)}"
                else -> "Active now"
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RrShapes.small)
                    .background(RrColors.GlassElevated)
                    .border(1.dp, RrColors.Warning.copy(alpha = 0.65f), RrShapes.small)
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Icon(Icons.Outlined.Build, contentDescription = null, tint = RrColors.Warning, modifier = Modifier.size(18.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text("${policy.maintenanceTitle} · $detail", style = MaterialTheme.typography.labelLarge, color = RrColors.Warning)
                    if (policy.maintenanceMessage.isNotBlank()) {
                        Text(policy.maintenanceMessage, style = MaterialTheme.typography.bodySmall, color = RrColors.TextPrimary, maxLines = 2)
                    }
                }
            }
        }

        // Instant Admin Push Alert Banner
        val adminAlert = policy.activeAdminAlert
        AnimatedVisibility(
            visible = adminAlert != null,
            enter = slideInVertically { -it } + fadeIn(),
            exit = slideOutVertically { -it } + fadeOut(),
            modifier = Modifier
                .align(Alignment.TopCenter)
                .statusBarsPadding()
                .padding(horizontal = 12.dp, vertical = 10.dp)
        ) {
            if (adminAlert != null) {
                val accent = when (adminAlert.severity.lowercase()) {
                    "critical" -> RrColors.Danger
                    "warn", "warning" -> RrColors.Warning
                    else -> RrColors.Info
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RrShapes.medium)
                        .background(RrColors.GlassElevated)
                        .border(1.5.dp, accent.copy(alpha = 0.72f), RrShapes.medium)
                        .padding(start = 14.dp, end = 6.dp, top = 12.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Icon(Icons.Outlined.NotificationsActive, contentDescription = null, tint = accent, modifier = Modifier.size(22.dp))
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(adminAlert.title, style = MaterialTheme.typography.titleSmall, color = accent)
                        Text(adminAlert.message, style = MaterialTheme.typography.bodySmall, color = RrColors.TextPrimary)
                    }
                    IconButton(onClick = { AppControlBus.dismissAdminAlert() }) {
                        Icon(Icons.Outlined.Close, contentDescription = "Dismiss", tint = RrColors.TextSecondary)
                    }
                }
            }
        }

        // Blocking Full-Screen Governance Gates (Priority: Banned > Locked > Full Maintenance > Force Update)
        when {
            policy.banned -> FullScreenGovernanceGate(
                icon = Icons.Outlined.Shield,
                accent = RrColors.Danger,
                badge = "DEVICE BLOCKED",
                title = "Device Access Revoked",
                message = policy.banReason.ifBlank { "This Android device has been blocked by the RedRelay administrator." },
                meta = "Contact RedRelay Support if you believe this is a mistake.",
                primaryLabel = "Recheck Status",
                primaryIcon = Icons.Outlined.Refresh,
                onPrimary = { AppControlBus.onManualRecheck?.invoke() }
            )
            policy.locked -> FullScreenGovernanceGate(
                icon = Icons.Outlined.Lock,
                accent = RrColors.Crimson,
                badge = "APP LOCKED",
                title = policy.lockTitle,
                message = policy.lockReason.ifBlank { "This application has been remotely locked by the administrator." },
                meta = parseIsoMs(policy.lockUntilIso)?.takeIf { it > nowMs }?.let { "Scheduled unlock in ${formatCountdown(it - nowMs)}" } ?: "Waiting for administrator unlock",
                primaryLabel = "Check Unlock Status",
                primaryIcon = Icons.Outlined.Refresh,
                onPrimary = { AppControlBus.onManualRecheck?.invoke() }
            )
            maintActiveNow && policy.maintenanceMode == "block" -> FullScreenGovernanceGate(
                icon = Icons.Outlined.Build,
                accent = RrColors.Warning,
                badge = "MAINTENANCE MODE",
                title = policy.maintenanceTitle,
                message = policy.maintenanceMessage.ifBlank { "RedRelay is currently under scheduled maintenance. Please check back shortly." },
                meta = endMs?.takeIf { it > nowMs }?.let { "Estimated resume in ${formatCountdown(it - nowMs)}" } ?: "Live updates will unlock automatically",
                primaryLabel = "Check Availability",
                primaryIcon = Icons.Outlined.Refresh,
                onPrimary = { AppControlBus.onManualRecheck?.invoke() }
            )
            forceUpdateBlocking -> FullScreenGovernanceGate(
                icon = Icons.Outlined.WarningAmber,
                accent = RrColors.Info,
                badge = "UPDATE REQUIRED",
                title = "New Version v${policy.latestAppVersion} Available",
                message = policy.releaseNotes.ifBlank { "Your current version (v$currentVer) is below the minimum required version (v${policy.minAppVersion}). Download the latest APK to continue." },
                meta = "Installed: v$currentVer · Required: v${policy.minAppVersion}+",
                primaryLabel = "Download Latest APK",
                primaryIcon = Icons.Outlined.Download,
                onPrimary = {
                    val url = policy.apkUrl.ifBlank { "https://github.com/jackxcreation/REDRELAY/releases/latest" }
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                }
            )
        }
    }
}

@Composable
private fun FullScreenGovernanceGate(
    icon: ImageVector,
    accent: Color,
    badge: String,
    title: String,
    message: String,
    meta: String,
    primaryLabel: String,
    primaryIcon: ImageVector,
    onPrimary: () -> Unit
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(RrColors.BgRoot.copy(alpha = 0.97f))
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(24.dp),
        contentAlignment = Alignment.Center
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .rrLiquidGlass(shape = RrShapes.large, elevated = true, borderColor = accent.copy(alpha = 0.55f), showFocalGlow = true)
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(64.dp)
                    .clip(RoundedCornerShape(18.dp))
                    .background(accent.copy(alpha = 0.16f))
                    .border(1.dp, accent.copy(alpha = 0.45f), RoundedCornerShape(18.dp)),
                contentAlignment = Alignment.Center
            ) {
                Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(30.dp))
            }
            StatusPill(badge, accent)
            Text(title, style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
            Text(message, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextSecondary, textAlign = TextAlign.Center)
            Text(meta, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace, color = accent, textAlign = TextAlign.Center)
            Spacer(Modifier.height(6.dp))
            RRButtonPrimary(
                text = primaryLabel,
                icon = primaryIcon,
                containerColor = accent,
                onClick = onPrimary,
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}
