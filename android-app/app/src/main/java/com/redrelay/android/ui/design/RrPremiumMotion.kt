package com.redrelay.android.ui.design

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.redrelay.android.core.AlertChannelKind
import com.redrelay.android.core.InAppAlertBannerData

@Composable
fun RrSyncPulseStrip(
    visible: Boolean,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    androidx.compose.animation.AnimatedVisibility(
        visible = visible,
        enter = fadeIn(tween(120)),
        exit = fadeOut(tween(150)),
        modifier = modifier.fillMaxWidth()
    ) {
        val sweepState: State<Float>? = if (!reducedMotion) {
            rememberInfiniteTransition(label = "syncLaser").animateFloat(
                initialValue = -0.35f,
                targetValue = 1.35f,
                animationSpec = infiniteRepeatable(tween(1150, easing = LinearEasing), RepeatMode.Restart),
                label = "syncLaserX"
            )
        } else null

        val crimson = RrColors.Crimson
        val info = RrColors.Info
        Canvas(modifier = Modifier.fillMaxWidth().height(2.dp)) {
            val sweep = sweepState?.value ?: 0.5f
            val cx = size.width * sweep
            val span = size.width * 0.34f
            drawRect(
                brush = Brush.horizontalGradient(
                    colors = listOf(Color.Transparent, crimson, info, Color.Transparent),
                    startX = cx - span,
                    endX = cx + span
                ),
                topLeft = Offset.Zero,
                size = Size(size.width, size.height)
            )
        }
    }
}

@Composable
fun RrInAppAlertDropBanner(
    alert: InAppAlertBannerData?,
    onOpen: (String) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val haptic = LocalHapticFeedback.current
    val progress = remember(alert?.id) { Animatable(1f) }

    LaunchedEffect(alert?.id) {
        if (alert != null) {
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            progress.snapTo(1f)
            progress.animateTo(0f, tween(4800, easing = LinearEasing))
            onDismiss()
        }
    }

    androidx.compose.animation.AnimatedVisibility(
        visible = alert != null,
        enter = slideInVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it - 40 } + fadeIn(tween(150)),
        exit = slideOutVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it - 40 } + fadeOut(tween(120)),
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp)
    ) {
        if (alert != null) {
            val (accent, icon) = when (alert.kind) {
                AlertChannelKind.SECURITY -> RrColors.Crimson to Icons.Outlined.Shield
                AlertChannelKind.NODE -> RrColors.Warning to Icons.Outlined.NotificationsActive
                AlertChannelKind.OPS -> RrColors.Info to Icons.Outlined.Bolt
            }

            val ringState: State<Float>? = if (!reducedMotion) {
                rememberInfiniteTransition(label = "inAppAlertRing").animateFloat(
                    initialValue = 0f,
                    targetValue = 1f,
                    animationSpec = infiniteRepeatable(tween(1300), RepeatMode.Restart),
                    label = "ringP"
                )
            } else null

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .shadow(16.dp, RoundedCornerShape(18.dp))
                    .clip(RoundedCornerShape(18.dp))
                    .background(RrColors.glassElevatedBrush())
                    .border(1.dp, accent.copy(alpha = 0.58f), RoundedCornerShape(18.dp))
                    .clickable { onOpen(alert.deepLink) }
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, end = 6.dp, top = 11.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Box(modifier = Modifier.size(40.dp), contentAlignment = Alignment.Center) {
                        if (ringState != null) {
                            Box(
                                modifier = Modifier
                                    .size(30.dp)
                                    .graphicsLayer {
                                        val p = ringState.value
                                        val s = 1f + p * 0.55f
                                        scaleX = s; scaleY = s; alpha = (1f - p) * 0.55f
                                    }
                                    .clip(CircleShape)
                                    .background(accent)
                            )
                        }
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(RoundedCornerShape(11.dp))
                                .background(Brush.linearGradient(listOf(accent.copy(alpha = 0.28f), accent.copy(alpha = 0.10f))))
                                .border(1.dp, accent.copy(alpha = 0.55f), RoundedCornerShape(11.dp)),
                            contentAlignment = Alignment.Center
                        ) {
                            Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(19.dp))
                        }
                    }

                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(alert.badge, fontSize = 10.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace, color = accent)
                            Text("· ${alert.timeLabel}", fontSize = 10.sp, fontFamily = FontFamily.Monospace, color = RrColors.TextTertiary)
                        }
                        Text(alert.title, style = MaterialTheme.typography.titleSmall, color = RrColors.TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(alert.body, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }

                    IconButton(onClick = onDismiss, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Outlined.Close, contentDescription = "Dismiss", tint = RrColors.TextSecondary, modifier = Modifier.size(16.dp))
                    }
                }
                Canvas(modifier = Modifier.fillMaxWidth().height(2.5.dp).background(RrColors.SurfaceInset)) {
                    val w = size.width * progress.value.coerceIn(0f, 1f)
                    if (w > 0f) {
                        drawRect(
                            brush = Brush.horizontalGradient(listOf(accent, Color(0xFF38BDF8))),
                            size = Size(w, size.height)
                        )
                    }
                }
            }
        }
    }
}
