package com.redrelay.android.ui.design

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.redrelay.android.ui.GranularPermissionItem
import com.redrelay.android.ui.PermissionGrantState
import com.redrelay.android.ui.state.RemoteNodeSummary
import kotlin.math.roundToInt

enum class RRConnectionState(val accentColor: Color) {
    CONNECTED(RrColors.Static.Success),
    CONNECTING(RrColors.Static.Info),
    RECONNECTING(RrColors.Static.Warning),
    DISCONNECTED(RrColors.Static.TextTertiary),
    ERROR(RrColors.Static.Danger);

    @Composable
    fun resolveColor(): Color = when (this) {
        CONNECTED -> RrColors.Success
        CONNECTING -> RrColors.Info
        RECONNECTING -> RrColors.Warning
        DISCONNECTED -> RrColors.TextTertiary
        ERROR -> RrColors.Danger
    }
}

enum class AlertBannerSeverity(val color: Color, val icon: ImageVector) {
    INFO(RrColors.Static.Info, Icons.Outlined.Info),
    SUCCESS(RrColors.Static.Success, Icons.Outlined.CheckCircle),
    WARNING(RrColors.Static.Warning, Icons.Outlined.WarningAmber),
    DANGER(RrColors.Static.Danger, Icons.Outlined.ErrorOutline);

    @Composable
    fun resolveColor(): Color = when (this) {
        INFO -> RrColors.Info
        SUCCESS -> RrColors.Success
        WARNING -> RrColors.Warning
        DANGER -> RrColors.Danger
    }
}

@Composable
fun RRDivider(modifier: Modifier = Modifier) {
    HorizontalDivider(modifier = modifier, color = RrColors.Divider, thickness = 1.dp)
}

/**
 * 1. Flat Content Section: Zero outer card borders or boxes, direct on #090C12 canvas.
 */
@Composable
fun RRFlatSection(
    title: String,
    subtitle: String? = null,
    action: (@Composable () -> Unit)? = null,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit
) {
    Column(modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (!subtitle.isNullOrBlank()) {
                    Text(subtitle, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }
            action?.invoke()
        }
        Spacer(Modifier.height(12.dp))
        content()
    }
}

/**
 * Shared RedRelay Liquid Glass card surface (matches redrelay-glass.css `.card` + `.rr-guide-hero`):
 * - Translucent vertical obsidian gradient (#161F31 -> #0E1420)
 * - 1dp crisp glass border (rgba(255,255,255,0.12))
 * - 1dp top specular highlight edge (and optional Crimson/Cyan rim + corner glow on focal hero cards)
 */
@Composable
fun Modifier.rrLiquidGlass(
    shape: Shape = RrShapes.medium,
    elevated: Boolean = false,
    borderColor: Color? = null,
    showFocalGlow: Boolean = false,
    topRimBrush: Brush? = null
): Modifier {
    val surfaceBrush = if (elevated) RrColors.glassElevatedBrush() else RrColors.glassCardBrush()
    val resolvedBorder = borderColor ?: RrColors.GlassBorder
    val specularBrush = topRimBrush ?: Brush.horizontalGradient(
        listOf(Color.Transparent, RrColors.GlassSpecularTop, Color.Transparent)
    )
    val focalCrimson = RrColors.Crimson
    val focalCyan = RrColors.Info

    return this
        .clip(shape)
        .background(surfaceBrush)
        .border(1.dp, resolvedBorder, shape)
        .drawWithContent {
            if (showFocalGlow) {
                val w = size.width
                val h = size.height
                drawRect(
                    brush = Brush.radialGradient(
                        colors = listOf(focalCrimson.copy(alpha = 0.13f), Color.Transparent),
                        center = Offset(w * 0.12f, 0f),
                        radius = w * 0.68f
                    )
                )
                drawRect(
                    brush = Brush.radialGradient(
                        colors = listOf(focalCyan.copy(alpha = 0.10f), Color.Transparent),
                        center = Offset(w * 0.90f, h * 0.08f),
                        radius = w * 0.62f
                    )
                )
            }
            drawContent()
            val insetPx = 14.dp.toPx().coerceAtMost(size.width * 0.25f)
            drawLine(
                brush = specularBrush,
                start = Offset(insetPx, 0.75.dp.toPx()),
                end = Offset(size.width - insetPx, 0.75.dp.toPx()),
                strokeWidth = 1.dp.toPx()
            )
        }
}

/**
 * 2. Grouped List Strip: Single Liquid Glass surface holding hairline-divided rows (never row-per-card!).
 */
@Composable
fun RRGroupedList(
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp,
    content: @Composable ColumnScope.() -> Unit
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .rrLiquidGlass(shape = RrShapes.medium, elevated = false)
            .animateContentSize(RrMotionTokens.sizeSpring()),
        content = content
    )
}

/**
 * 5. Selective Elevated Feature Panel: Reserved strictly for 1 primary focal header per primary screen,
 * featuring Crimson/Cyan radial corner washes and a shimmering top rim specular accent.
 */
@Composable
fun RRElevatedPanel(
    modifier: Modifier = Modifier,
    borderColor: Color = RrColors.GlassBorder,
    contentPadding: PaddingValues = PaddingValues(16.dp),
    content: @Composable ColumnScope.() -> Unit
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .rrLiquidGlass(
                shape = RrShapes.large,
                elevated = true,
                borderColor = borderColor,
                showFocalGlow = true,
                topRimBrush = RrColors.topRimAccentBrush()
            )
            .animateContentSize(spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow))
            .padding(contentPadding),
        content = content
    )
}

/**
 * State-driven indicator: animates ONLY during active connecting/reconnecting transitions.
 * Never pulses infinitely when disconnected or error!
 */
@Composable
fun RRConnectionIndicator(
    state: RRConnectionState,
    label: String,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val resolvedAccent = state.resolveColor()
    val animColor by animateColorAsState(
        targetValue = resolvedAccent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "connColor"
    )
    val shouldAnimate = !reducedMotion && (state == RRConnectionState.CONNECTING || state == RRConnectionState.RECONNECTING)
    val pulseAlpha = if (shouldAnimate) {
        val inf = rememberInfiniteTransition(label = "connRetryPulse")
        val a by inf.animateFloat(
            initialValue = 0.25f,
            targetValue = 0.9f,
            animationSpec = infiniteRepeatable(tween(1150), RepeatMode.Reverse),
            label = "connAlpha"
        )
        a
    } else 1f
    val dotScale = remember { Animatable(1f) }
    LaunchedEffect(state, reducedMotion) {
        if (!reducedMotion) {
            dotScale.snapTo(0.5f)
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
                .size(6.dp)
                .graphicsLayer { scaleX = dotScale.value; scaleY = dotScale.value }
                .clip(CircleShape)
                .background(animColor.copy(alpha = pulseAlpha))
        )
        if (label.isNotBlank()) {
            RrMorphText(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = animColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
fun RRNodeHealthIndicator(
    online: Boolean,
    maintenance: Boolean = false,
    modifier: Modifier = Modifier
) {
    val (state, label) = when {
        maintenance -> RRConnectionState.RECONNECTING to "MAINT"
        online -> RRConnectionState.CONNECTED to "ONLINE"
        else -> RRConnectionState.DISCONNECTED to "OFFLINE"
    }
    RRConnectionIndicator(state = state, label = label, modifier = modifier)
}

@Composable
fun RRTelemetryValue(
    value: String,
    unit: String? = null,
    color: Color = RrColors.TextPrimary,
    modifier: Modifier = Modifier
) {
    // Count-up: numeric values roll from the previous reading (0 on first
    // load) over RevealMs; placeholders like "--" pass through untouched.
    val shownValue = rememberAnimatedCountText(value)
    val reducedMotion = rememberReducedMotion()
    val animColor by animateColorAsState(
        targetValue = color,
        animationSpec = tween(if (reducedMotion) 0 else RrMotionTokens.IconStateMs),
        label = "telemetryColor"
    )
    Row(modifier = modifier, verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        Text(
            text = shownValue,
            fontSize = 19.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
            color = animColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        if (!unit.isNullOrBlank()) {
            Text(
                text = unit,
                style = MaterialTheme.typography.labelSmall,
                color = RrColors.TextSecondary,
                modifier = Modifier.padding(bottom = 2.dp)
            )
        }
    }
}

/**
 * Visual Bento Metric Tile: tinted squircle icon badge, uppercase eyebrow label,
 * tabular hero numeral, subtle bottom accent bar, and tactile press-scale when clickable.
 */
@Composable
fun RRMetricTile(
    label: String,
    value: String,
    detail: String? = null,
    accent: Color = RrColors.Info,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    progressFraction: Float? = null,
    onClick: (() -> Unit)? = null
) {
    val reducedMotion = rememberReducedMotion()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (onClick != null && pressed) 0.97f else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "metricScale"
    )
    val animAccent by animateColorAsState(
        targetValue = accent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "metricAccent"
    )
    val shownValue = rememberAnimatedCountText(value)

    Column(
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .rrLiquidGlass(shape = RrShapes.medium, elevated = false)
            .then(
                if (onClick != null) {
                    Modifier.clickable(
                        interactionSource = interaction,
                        indication = null,
                        role = Role.Button,
                        onClick = onClick
                    )
                } else Modifier
            )
            .padding(14.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(animAccent.copy(alpha = 0.14f))
                    .border(1.dp, animAccent.copy(alpha = 0.28f), RoundedCornerShape(10.dp)),
                contentAlignment = Alignment.Center
            ) {
                if (icon != null) {
                    Icon(
                        imageVector = icon,
                        contentDescription = null,
                        tint = animAccent,
                        modifier = Modifier.size(17.dp)
                    )
                } else {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(animAccent)
                    )
                }
            }
            Text(
                text = label.uppercase(),
                style = MaterialTheme.typography.labelSmall,
                color = RrColors.TextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
        }
        Spacer(Modifier.height(10.dp))
        Text(
            text = shownValue,
            fontSize = 26.sp,
            lineHeight = 30.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.SansSerif,
            letterSpacing = (-0.5).sp,
            color = RrColors.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum")
        )
        if (!detail.isNullOrBlank()) {
            Spacer(Modifier.height(4.dp))
            RrMorphText(
                text = detail,
                style = MaterialTheme.typography.bodySmall,
                color = RrColors.TextTertiary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
        Spacer(Modifier.height(10.dp))
        val barFraction = (progressFraction ?: 0.38f).coerceIn(0f, 1f)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(3.dp)
                .clip(CircleShape)
                .background(RrColors.SurfaceInset)
        ) {
            if (barFraction > 0f) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(barFraction)
                        .height(3.dp)
                        .clip(CircleShape)
                        .background(animAccent.copy(alpha = 0.85f))
                )
            }
        }
    }
}

@Composable
fun RRNodeListItem(
    node: RemoteNodeSummary,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier
) {
    val rt = node.runtimeType.lowercase()
    val iconKind = when {
        rt.contains("github") || rt.contains("render") -> RrIconKind.CLOUD_BRIDGE
        rt.contains("termux") || rt.contains("android") -> RrIconKind.EDGE_PHONE
        else -> RrIconKind.FLEET_NODES
    }
    // Online/offline + selection transition: background, icon accent and
    // row dimming all cross-fade instead of snapping when a node drops or
    // returns. The health pill morphs its own label/color.
    val reducedMotion = rememberReducedMotion()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) RrMotionTokens.PressScale else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "nodeRowScale"
    )
    val rowBg by animateColorAsState(
        targetValue = if (selected) RrColors.SurfaceSecondary else Color.Transparent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "nodeRowBg"
    )
    val iconAccent by animateColorAsState(
        targetValue = if (node.online) RrColors.Success else RrColors.TextTertiary,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "nodeIconAccent"
    )
    val rowAlpha by animateFloatAsState(
        targetValue = if (node.online) 1f else 0.72f,
        animationSpec = RrMotionTokens.snappySpring(reducedMotion),
        label = "nodeRowAlpha"
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(rowBg)
            .graphicsLayer { alpha = rowAlpha; scaleX = scale; scaleY = scale }
            .clickable(interactionSource = interaction, indication = null, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            RrIconBadge(
                kind = iconKind,
                accent = iconAccent,
                containerSize = 40.dp,
                iconSize = 20.dp
            )
            Column(modifier = Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = node.nodeName,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (node.openAlerts > 0) {
                        StatusPill("${node.openAlerts}", RrColors.Warning)
                    }
                }
                Text(
                    text = "${node.runtimeType.uppercase()} • ${node.group} • ${node.nodeId.take(12)}",
                    style = MaterialTheme.typography.labelMedium,
                    color = RrColors.TextTertiary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            RRNodeHealthIndicator(online = node.online, maintenance = node.maintenance)
            Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = RrColors.TextTertiary, modifier = Modifier.size(18.dp))
        }
        Spacer(Modifier.height(8.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                "Mem ${node.usedMemHuman}/${node.maxMemHuman}",
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1.3f)
            )
            Text(
                "Keys ${node.totalKeys}",
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(0.9f)
            )
            Text(
                "${node.opsPerSec} ops/s",
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(0.9f)
            )
            Text(
                text = node.ewmaRttMs?.let { "${"%.1f".format(it)}ms" } ?: "--",
                style = MaterialTheme.typography.labelMedium,
                color = RrColors.Info,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

/**
 * Interactive Chart Panel with animated entrance draw, horizontal touch scrub crosshair,
 * explicit legend & range selector pills, and honest unavailable states.
 */
@Composable
fun RRChartPanel(
    title: String,
    points: List<Float>,
    unit: String,
    lineColor: Color = RrColors.Info,
    selectedRange: String = "Live",
    availableRanges: List<FilterChipOption<String>> = listOf(FilterChipOption("Live", "Live", RrColors.Info)),
    onRangeSelect: ((String) -> Unit)? = null,
    unavailableMessage: String = "No measured samples yet. Real telemetry ticks appear here when nodes respond.",
    modifier: Modifier = Modifier,
    height: Dp = 148.dp
) {
    val reducedMotion = rememberReducedMotion()
    val reveal = remember(points.size, selectedRange) { Animatable(if (reducedMotion) 1f else 0f) }
    var scrubIndex by remember(points.size, selectedRange) { mutableIntStateOf(-1) }

    LaunchedEffect(points.size, selectedRange, reducedMotion) {
        if (reducedMotion) {
            reveal.snapTo(1f)
        } else {
            reveal.snapTo(0f)
            reveal.animateTo(1f, spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessLow))
        }
    }

    val activeValue = if (scrubIndex in points.indices) points[scrubIndex] else points.lastOrNull()

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .rrLiquidGlass(shape = RrShapes.medium, elevated = false)
            .padding(16.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (points.size >= 2) {
                    val minV = points.minOrNull() ?: 0f
                    val maxV = points.maxOrNull() ?: 0f
                    Text(
                        text = "Min ${"%.1f".format(minV)} • Max ${"%.1f".format(maxV)} $unit (${points.size} samples)",
                        style = MaterialTheme.typography.bodySmall,
                        color = RrColors.TextTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (selectedRange == "Live" && points.isNotEmpty()) {
                    StatusPill("LIVE", lineColor)
                }
                Text(
                    text = if (activeValue != null) {
                        if (scrubIndex in points.indices) "#${scrubIndex + 1}: ${"%.1f".format(activeValue)} $unit"
                        else "${"%.1f".format(activeValue)} $unit"
                    } else "Waiting",
                    style = MaterialTheme.typography.labelMedium,
                    color = lineColor
                )
            }
        }

        if (onRangeSelect != null && availableRanges.size > 1) {
            Spacer(Modifier.height(10.dp))
            RRFilterBar(options = availableRanges, selected = selectedRange, onSelect = onRangeSelect)
        }

        Spacer(Modifier.height(12.dp))

        if (points.size < 2) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(height)
                    .clip(RrShapes.extraSmall)
                    .background(RrColors.SurfaceInset),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = unavailableMessage,
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.TextTertiary,
                    modifier = Modifier.padding(horizontal = 16.dp)
                )
            }
        } else {
            val minV = points.minOrNull() ?: 0f
            val rawMax = points.maxOrNull() ?: 0f
            val isFlat = (rawMax - minV) < 0.001f
            val maxV = if (isFlat) (minV + 1f) else rawMax
            val progress = reveal.value.coerceIn(0f, 1f)
            val dividerColor = RrColors.Divider
            val borderStrongColor = RrColors.BorderStrong
            val textPrimaryColor = RrColors.TextPrimary

            Box(modifier = Modifier.fillMaxWidth().height(height)) {
                Canvas(
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(points.size) {
                            detectTapGestures(
                                onTap = { off ->
                                    val idx = ((off.x / size.width.coerceAtLeast(1)) * (points.size - 1))
                                        .roundToInt().coerceIn(0, points.lastIndex)
                                    scrubIndex = if (scrubIndex == idx) -1 else idx
                                }
                            )
                        }
                        .pointerInput(points.size) {
                            detectDragGestures(
                                onDragEnd = { scrubIndex = -1 },
                                onDragCancel = { scrubIndex = -1 },
                                onDrag = { change, _ ->
                                    val idx = ((change.position.x / size.width.coerceAtLeast(1)) * (points.size - 1))
                                        .roundToInt().coerceIn(0, points.lastIndex)
                                    scrubIndex = idx
                                }
                            )
                        }
                ) {
                    val w = size.width
                    val h = size.height
                    val dashEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f)
                    for (i in 0..3) {
                        val y = (h / 3f) * i
                        drawLine(
                            color = dividerColor,
                            start = Offset(0f, y),
                            end = Offset(w, y),
                            strokeWidth = 1f,
                            pathEffect = dashEffect
                        )
                    }

                    val stepX = w / (points.size - 1).coerceAtLeast(1)
                    val visibleCount = ((points.size - 1) * progress).roundToInt().coerceAtLeast(1)
                    val coords = points.mapIndexed { idx, v ->
                        val x = idx * stepX
                        val y = if (isFlat) {
                            h * 0.72f
                        } else {
                            val norm = ((v - minV) / (maxV - minV)).coerceIn(0f, 1f)
                            h - (norm * (h * 0.78f)) - (h * 0.12f)
                        }
                        Offset(x, y)
                    }.take(visibleCount + 1)

                    val linePath = Path()
                    val fillPath = Path()
                    coords.forEachIndexed { idx, pt ->
                        if (idx == 0) {
                            linePath.moveTo(pt.x, pt.y)
                            fillPath.moveTo(pt.x, h)
                            fillPath.lineTo(pt.x, pt.y)
                        } else {
                            val prev = coords[idx - 1]
                            val midX = (prev.x + pt.x) * 0.5f
                            linePath.cubicTo(midX, prev.y, midX, pt.y, pt.x, pt.y)
                            fillPath.cubicTo(midX, prev.y, midX, pt.y, pt.x, pt.y)
                        }
                        if (idx == coords.lastIndex) {
                            fillPath.lineTo(pt.x, h)
                            fillPath.close()
                        }
                    }
                    drawPath(
                        path = fillPath,
                        brush = Brush.verticalGradient(listOf(lineColor.copy(alpha = 0.24f * progress), Color.Transparent))
                    )
                    drawPath(
                        path = linePath,
                        color = lineColor,
                        style = Stroke(width = 2.6.dp.toPx(), cap = StrokeCap.Round)
                    )

                    val focusIdx = if (scrubIndex in coords.indices) scrubIndex else coords.lastIndex
                    val focusPt = coords[focusIdx]
                    if (scrubIndex in coords.indices) {
                        drawLine(
                            color = borderStrongColor,
                            start = Offset(focusPt.x, 0f),
                            end = Offset(focusPt.x, h),
                            strokeWidth = 1.dp.toPx()
                        )
                    }
                    drawCircle(color = lineColor, radius = 4.5.dp.toPx(), center = focusPt)
                    drawCircle(color = textPrimaryColor, radius = 2.2.dp.toPx(), center = focusPt)
                }
                Column(
                    modifier = Modifier.fillMaxSize().padding(vertical = 2.dp),
                    verticalArrangement = Arrangement.SpaceBetween
                ) {
                    Text(
                        text = "${"%.1f".format(rawMax)} $unit",
                        style = MaterialTheme.typography.labelSmall,
                        color = RrColors.TextTertiary
                    )
                    Text(
                        text = "${"%.1f".format(minV)} $unit",
                        style = MaterialTheme.typography.labelSmall,
                        color = RrColors.TextTertiary
                    )
                }
            }
        }
    }
}

@Composable
fun RRAlertBanner(
    message: String,
    severity: AlertBannerSeverity = AlertBannerSeverity.INFO,
    onRetry: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp
) {
    val sevColor = severity.resolveColor()
    val glassBg = RrColors.GlassBg
    StaggeredEntrance(index = 0, modifier = modifier) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .clip(RrShapes.small)
            .background(glassBg)
            .background(sevColor.copy(alpha = 0.12f))
            .border(1.dp, sevColor.copy(alpha = 0.45f), RrShapes.small)
            .drawWithContent {
                drawContent()
                drawLine(
                    brush = Brush.horizontalGradient(listOf(Color.Transparent, sevColor.copy(alpha = 0.65f), Color.Transparent)),
                    start = Offset(12.dp.toPx(), 0.75.dp.toPx()),
                    end = Offset(size.width - 12.dp.toPx(), 0.75.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Icon(severity.icon, contentDescription = null, tint = sevColor, modifier = Modifier.size(18.dp))
        RrMorphText(message, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextPrimary, maxLines = 4, modifier = Modifier.weight(1f))
        if (onRetry != null) {
            TextButton(onClick = onRetry, modifier = Modifier.heightIn(min = 48.dp)) { Text("Retry", color = RrColors.Info) }
        }
        if (onDismiss != null) {
            IconButton(onClick = onDismiss, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Outlined.Close, contentDescription = "Dismiss", tint = RrColors.TextSecondary, modifier = Modifier.size(18.dp))
            }
        }
    }
    }
}

@Composable
fun RRLogEntry(
    timestamp: String,
    badge: String,
    message: String,
    meta: String? = null,
    accent: Color = RrColors.Info,
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp)
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            StatusPill(badge, accent)
            if (timestamp.isNotBlank()) {
                Text(timestamp, style = MaterialTheme.typography.labelMedium, color = RrColors.TextTertiary)
            }
        }
        Spacer(Modifier.height(5.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextPrimary)
        if (!meta.isNullOrBlank()) {
            Spacer(Modifier.height(3.dp))
            Text(meta, style = MaterialTheme.typography.labelMedium, color = RrColors.TextTertiary)
        }
    }
}

@Composable
fun RREmptyState(
    icon: ImageVector,
    title: String,
    message: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    StaggeredEntrance(index = 0, modifier = modifier) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Icon(icon, contentDescription = null, tint = RrColors.TextTertiary, modifier = Modifier.size(32.dp))
        Spacer(Modifier.height(10.dp))
        Text(title, style = MaterialTheme.typography.titleMedium, color = RrColors.TextPrimary)
        Spacer(Modifier.height(4.dp))
        Text(message, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextSecondary)
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Spacer(Modifier.height(14.dp))
            RRButtonPrimary(text = actionLabel, onClick = onAction)
        }
    }
    }
}

@Composable
fun RRErrorState(
    title: String = "Unable to load data",
    message: String,
    onRetry: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    RRAlertBanner(
        message = "$title: $message",
        severity = AlertBannerSeverity.DANGER,
        onRetry = onRetry,
        modifier = modifier
    )
}

@Composable
fun RRLoadingSkeleton(lines: Int = 3, modifier: Modifier = Modifier) {
    val reducedMotion = rememberReducedMotion()
    val shimmerOffset = if (!reducedMotion) {
        val inf = rememberInfiniteTransition(label = "rrSkeleton")
        val v by inf.animateFloat(
            initialValue = -0.5f,
            targetValue = 1.5f,
            animationSpec = infiniteRepeatable(tween(1150), RepeatMode.Restart),
            label = "rrSkShimmer"
        )
        v
    } else 0.5f

    val baseColor = RrColors.SurfaceElevated.copy(alpha = 0.45f)
    val highlightColor = RrColors.TextPrimary.copy(alpha = if (reducedMotion) 0.06f else 0.14f)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .rrLiquidGlass(shape = RrShapes.medium, elevated = false)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        repeat(lines) { i ->
            val shimmerBrush = if (reducedMotion) {
                Brush.horizontalGradient(listOf(baseColor, baseColor))
            } else {
                Brush.linearGradient(
                    colors = listOf(baseColor, highlightColor, baseColor),
                    start = Offset(shimmerOffset * 600f - 220f, 0f),
                    end = Offset(shimmerOffset * 600f + 220f, 60f)
                )
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth(if (i == lines - 1) 0.62f else 1f)
                    .height(13.dp)
                    .clip(RrShapes.extraSmall)
                    .background(shimmerBrush)
            )
        }
    }
}

@Composable
fun RRPermissionRow(
    item: GranularPermissionItem,
    onPrimaryAction: (() -> Unit)?,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val badgeColor by animateColorAsState(
        targetValue = when (item.state) {
            PermissionGrantState.GRANTED -> RrColors.Success
            PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE -> RrColors.Warning
            PermissionGrantState.RESTRICTED_BY_SYSTEM -> RrColors.Info
            PermissionGrantState.DENIED_OPTIONAL -> RrColors.TextSecondary
            PermissionGrantState.UNAVAILABLE_ON_DEVICE -> RrColors.TextTertiary
        },
        animationSpec = tween(if (reducedMotion) 0 else RrMotionTokens.IconStateMs),
        label = "permColor"
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(item.title, style = MaterialTheme.typography.titleSmall, color = RrColors.TextPrimary)
                Text(item.importanceLabel, style = MaterialTheme.typography.labelSmall, color = RrColors.TextTertiary)
            }
            StatusPill(item.statusText, badgeColor)
        }
        Spacer(Modifier.height(6.dp))
        Text(item.purpose, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary)
        Spacer(Modifier.height(4.dp))
        Text("Feature: ${item.dependentFeature}", style = MaterialTheme.typography.labelSmall, color = RrColors.Info)

        if (item.state != PermissionGrantState.GRANTED) {
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (onPrimaryAction != null) {
                    RRButtonPrimary(
                        text = if (item.canRequestRuntimeDialog) "Grant Permission" else "Configure",
                        onClick = onPrimaryAction,
                        containerColor = if (item.state == PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE) RrColors.Crimson else RrColors.Info,
                        modifier = Modifier.weight(1f)
                    )
                }
                RRButtonSecondary(
                    text = "App Settings",
                    icon = Icons.Outlined.Settings,
                    onClick = onOpenSettings,
                    modifier = if (onPrimaryAction == null) Modifier.fillMaxWidth() else Modifier
                )
            }
            Spacer(Modifier.height(4.dp))
            Text(item.recoveryHint, style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary)
        }
    }
}

@Composable
fun RRSystemSettingRow(
    title: String,
    subtitle: String? = null,
    checked: Boolean? = null,
    onCheckedChange: ((Boolean) -> Unit)? = null,
    trailingText: String? = null,
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 16.dp, vertical = 12.dp)
            .semantics { contentDescription = title },
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        when {
            checked != null && onCheckedChange != null -> RRToggle(checked = checked, onCheckedChange = onCheckedChange)
            !trailingText.isNullOrBlank() -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(trailingText, style = MaterialTheme.typography.labelMedium, color = RrColors.Info, maxLines = 1)
                if (onClick != null) Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = RrColors.TextTertiary, modifier = Modifier.size(18.dp))
            }
            onClick != null -> Icon(Icons.Outlined.ChevronRight, contentDescription = null, tint = RrColors.TextTertiary, modifier = Modifier.size(18.dp))
        }
    }
}
