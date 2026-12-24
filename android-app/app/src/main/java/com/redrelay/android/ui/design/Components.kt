package com.redrelay.android.ui.design

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * Status pill with a calm state morph: color cross-fades over IconStateMs,
 * the label slides/fades via [RrMorphText], and the dot does one small
 * scale settle when the state changes (never an infinite pulse).
 */
@Composable
fun StatusPill(
    label: String,
    color: Color,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val animColor by animateColorAsState(
        targetValue = color,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "statusPillColor"
    )
    val dotScale = remember { Animatable(1f) }
    LaunchedEffect(label, color, reducedMotion) {
        if (!reducedMotion) {
            dotScale.snapTo(0.55f)
            dotScale.animateTo(1f, RrMotionTokens.bouncySpring())
        } else {
            dotScale.snapTo(1f)
        }
    }
    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(animColor.copy(alpha = 0.14f))
            .border(1.dp, animColor.copy(alpha = 0.36f), CircleShape)
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Box(
            modifier = Modifier
                .size(5.dp)
                .graphicsLayer { scaleX = dotScale.value; scaleY = dotScale.value }
                .clip(CircleShape)
                .background(animColor)
        )
        RrMorphText(
            text = label,
            color = animColor,
            style = MaterialTheme.typography.labelSmall,
            maxLines = 1
        )
    }
}

@Composable
fun KeyValueRow(
    label: String,
    value: String,
    valueColor: Color = RrColors.TextPrimary,
    modifier: Modifier = Modifier
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodyMedium,
            color = RrColors.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
        val reducedMotion = rememberReducedMotion()
        val animValueColor by animateColorAsState(
            targetValue = valueColor,
            animationSpec = RrMotionTokens.colorSpring(reducedMotion),
            label = "keyValueColor"
        )
        RrMorphText(
            text = value,
            style = MaterialTheme.typography.labelMedium,
            fontFamily = FontFamily.Monospace,
            color = animValueColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

/**
 * Pull-to-refresh for the main list/overview screens (Material3 1.4.0 PullToRefreshBox).
 * Callers wire [onRefresh] to the real refresh action and [isRefreshing] to its real
 * loading state; this wrapper never fakes progress. Indicator is crimson on obsidian.
 * Under reduced motion the spinning indicator is replaced by a static pill.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RrPullToRefresh(
    isRefreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    content: @Composable () -> Unit
) {
    if (!enabled) {
        Box(modifier = modifier) { content() }
        return
    }
    val reducedMotion = rememberReducedMotion()
    val pullState = rememberPullToRefreshState()
    PullToRefreshBox(
        isRefreshing = isRefreshing,
        onRefresh = onRefresh,
        modifier = modifier,
        state = pullState,
        indicator = {
            if (reducedMotion) {
                if (isRefreshing) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopCenter)
                            .padding(top = 12.dp)
                            .clip(CircleShape)
                            .background(RrColors.SurfaceElevated)
                            .border(1.dp, RrColors.Border, CircleShape)
                            .padding(horizontal = 12.dp, vertical = 6.dp)
                    ) {
                        Text(
                            text = "Refreshing",
                            color = RrColors.Crimson,
                            style = MaterialTheme.typography.labelSmall
                        )
                    }
                }
            } else {
                PullToRefreshDefaults.Indicator(
                    state = pullState,
                    isRefreshing = isRefreshing,
                    modifier = Modifier.align(Alignment.TopCenter),
                    containerColor = RrColors.SurfaceElevated,
                    color = RrColors.Crimson
                )
            }
        }
    ) {
        content()
    }
}
