package com.redrelay.android.ui.design

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

@Immutable
data class LiveChartSeries(
    val label: String,
    val color: Color,
    val points: List<Float>,
    val unit: String = "",
    val latestOverride: Float? = null
)

internal fun formatLiveMetricNum(v: Float): String = when {
    v >= 10_000f -> String.format(Locale.US, "%.1fk", v / 1000f)
    v >= 100f -> String.format(Locale.US, "%.0f", v)
    v >= 10f -> String.format(Locale.US, "%.1f", v)
    v > 0f && v < 0.1f -> String.format(Locale.US, "%.2f", v)
    else -> String.format(Locale.US, "%.1f", v)
}

private fun buildMonotoneSpline(coords: List<Offset>, minY: Float, maxY: Float): Pair<Path, Path> {
    val linePath = Path()
    val fillPath = Path()
    val n = coords.size
    if (n == 0) return linePath to fillPath
    linePath.moveTo(coords[0].x, coords[0].y)
    fillPath.moveTo(coords[0].x, maxY)
    fillPath.lineTo(coords[0].x, coords[0].y)
    if (n == 1) {
        fillPath.lineTo(coords[0].x, maxY)
        fillPath.close()
        return linePath to fillPath
    }
    if (n == 2) {
        linePath.lineTo(coords[1].x, coords[1].y)
        fillPath.lineTo(coords[1].x, coords[1].y)
        fillPath.lineTo(coords[1].x, maxY)
        fillPath.close()
        return linePath to fillPath
    }

    val dx = FloatArray(n - 1)
    val d = FloatArray(n - 1)
    for (i in 0 until n - 1) {
        val span = (coords[i + 1].x - coords[i].x).coerceAtLeast(0.001f)
        dx[i] = span
        d[i] = (coords[i + 1].y - coords[i].y) / span
    }

    val m = FloatArray(n)
    m[0] = d[0]
    m[n - 1] = d[n - 2]
    for (i in 1 until n - 1) {
        m[i] = if (d[i - 1] * d[i] <= 0f) 0f else (d[i - 1] + d[i]) * 0.5f
    }
    for (i in 0 until n - 1) {
        if (abs(d[i]) < 1e-6f) {
            m[i] = 0f
            m[i + 1] = 0f
        } else {
            val a = m[i] / d[i]
            val b = m[i + 1] / d[i]
            val h = a * a + b * b
            if (h > 9f) {
                val tau = 3f / sqrt(h)
                m[i] = tau * a * d[i]
                m[i + 1] = tau * b * d[i]
            }
        }
    }

    for (i in 0 until n - 1) {
        val p0 = coords[i]
        val p1 = coords[i + 1]
        val third = dx[i] / 3f
        val c1x = p0.x + third
        val c1y = (p0.y + m[i] * third).coerceIn(minY, maxY)
        val c2x = p1.x - third
        val c2y = (p1.y - m[i + 1] * third).coerceIn(minY, maxY)
        linePath.cubicTo(c1x, c1y, c2x, c2y, p1.x, p1.y)
        fillPath.cubicTo(c1x, c1y, c2x, c2y, p1.x, p1.y)
    }
    fillPath.lineTo(coords.last().x, maxY)
    fillPath.close()
    return linePath to fillPath
}

private data class CachedSplineCurve(
    val color: Color,
    val isPrimary: Boolean,
    val linePath: Path,
    val fillPath: Path,
    val fillBrush: Brush?,
    val focusPt: Offset
)

/**
 * Locked-120fps Multi-Series Live Chart:
 * - Static layer uses drawWithCache so monotone splines, bars, and Brushes are built
 *   ONLY when telemetry data changes (0 allocations during scroll!).
 * - Tiny sibling sonar Canvas draws ONLY the 1 leading beacon dot.
 */
@Composable
fun RrMultiSeriesLiveChart(
    title: String,
    subtitle: String? = null,
    series: List<LiveChartSeries>,
    unit: String,
    isLive: Boolean = true,
    fixedMax: Float? = null,
    modifier: Modifier = Modifier,
    height: Dp = 186.dp,
    horizontalPadding: Dp = 16.dp
) {
    val reducedMotion = rememberReducedMotion()
    val enableLiveCharts = rememberAdaptiveProfile()?.enableLiveCharts ?: true
    val haptic = LocalHapticFeedback.current
    val maxLen = remember(series) { series.maxOfOrNull { it.points.size } ?: 0 }
    var scrubIndex by remember(title, series.size) { mutableIntStateOf(-1) }
    var focusedSeriesIdx by remember(title, series.size) { mutableIntStateOf(-1) }

    val visibleSeries = remember(series, focusedSeriesIdx) {
        if (focusedSeriesIdx in series.indices) listOf(series[focusedSeriesIdx]) else series
    }
    val heroSeries = visibleSeries.firstOrNull() ?: series.firstOrNull()
    val heroUnit = heroSeries?.unit?.ifBlank { unit } ?: unit
    val heroAccent by animateColorAsState(
        targetValue = heroSeries?.color ?: RrColors.Success,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "chartHeroAccent"
    )

    val heroVal = when {
        heroSeries == null -> 0f
        scrubIndex in heroSeries.points.indices -> heroSeries.points[scrubIndex]
        heroSeries.latestOverride != null -> heroSeries.latestOverride
        else -> heroSeries.points.lastOrNull() ?: 0f
    }
    val heroPeak = remember(heroSeries) { heroSeries?.points?.maxOrNull() ?: 0f }
    val heroAvg = remember(heroSeries) { heroSeries?.points?.takeIf { it.isNotEmpty() }?.average()?.toFloat() ?: 0f }

    val scaleMax = remember(visibleSeries, fixedMax) {
        val rawMax = fixedMax ?: (visibleSeries.maxOfOrNull { s -> s.points.maxOrNull() ?: 0f } ?: 0f)
        if (rawMax <= 0.05f) 1f else if (fixedMax != null) fixedMax else (rawMax * 1.18f)
    }
    val dividerColor = RrColors.Divider
    val textPrimaryColor = RrColors.TextPrimary

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .rrLiquidGlass(shape = RrShapes.large, elevated = false)
            .padding(16.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.Top
        ) {
            Column(modifier = Modifier.weight(1f).padding(end = 8.dp)) {
                Text(
                    text = title.uppercase(),
                    style = MaterialTheme.typography.labelSmall,
                    color = RrColors.TextSecondary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Spacer(Modifier.height(4.dp))
                Row(
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = formatLiveMetricNum(heroVal),
                        fontSize = 30.sp,
                        lineHeight = 32.sp,
                        fontWeight = FontWeight.ExtraBold,
                        letterSpacing = (-0.8).sp,
                        color = RrColors.TextPrimary,
                        maxLines = 1,
                        style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum")
                    )
                    if (heroUnit.isNotBlank()) {
                        Text(
                            text = heroUnit,
                            style = MaterialTheme.typography.labelMedium,
                            color = heroAccent,
                            modifier = Modifier.padding(bottom = 4.dp)
                        )
                    }
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    text = "Peak ${formatLiveMetricNum(heroPeak)} · Avg ${formatLiveMetricNum(heroAvg)}${if (heroUnit.isNotBlank()) " $heroUnit" else ""}",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = RrColors.TextTertiary,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (scrubIndex in 0 until maxLen) {
                    StatusPill("#${scrubIndex + 1}/$maxLen", RrColors.Info)
                } else if (isLive) {
                    StatusPill("LIVE", heroAccent)
                }
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = RrColors.TextTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }

        Spacer(Modifier.height(12.dp))

        if (!enableLiveCharts) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RrShapes.small)
                    .background(RrColors.SurfaceInset)
                    .padding(horizontal = 12.dp, vertical = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "LITE mode · Live chart redraws paused to save CPU & battery",
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.TextSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                StatusPill("30 FPS", RrColors.Warning)
            }
        } else if (maxLen == 0) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(height)
                    .clip(RrShapes.small)
                    .background(RrColors.SurfaceInset),
                contentAlignment = Alignment.Center
            ) {
                Text("Connecting live stream...", style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary)
            }
        } else {
            val dashEffect = remember { PathEffect.dashPathEffect(floatArrayOf(4f, 6f), 0f) }
            Box(modifier = Modifier.fillMaxWidth().height(height)) {
                // Layer 1: Cached static spline, bars & gridlines (0 allocations during scroll!)
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(end = 38.dp)
                        .pointerInput(maxLen) {
                            detectTapGestures { off ->
                                if (maxLen <= 1) return@detectTapGestures
                                val idx = ((off.x / size.width.coerceAtLeast(1)) * (maxLen - 1))
                                    .roundToInt().coerceIn(0, maxLen - 1)
                                scrubIndex = if (scrubIndex == idx) -1 else idx
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                        }
                        .pointerInput(maxLen) {
                            detectDragGestures(
                                onDragEnd = { scrubIndex = -1 },
                                onDragCancel = { scrubIndex = -1 },
                                onDrag = { change, _ ->
                                    if (maxLen <= 1) return@detectDragGestures
                                    val idx = ((change.position.x / size.width.coerceAtLeast(1)) * (maxLen - 1))
                                        .roundToInt().coerceIn(0, maxLen - 1)
                                    if (idx != scrubIndex) {
                                        scrubIndex = idx
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    }
                                }
                            )
                        }
                        .drawWithCache {
                            val w = size.width
                            val h = size.height
                            val topPad = 14.dp.toPx()
                            val botPad = 10.dp.toPx()
                            val plotH = (h - topPad - botPad).coerceAtLeast(1f)
                            val bottomY = topPad + plotH
                            val primaryStroke = Stroke(width = 2.5.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
                            val secondaryStroke = Stroke(width = 1.8.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
                            val bloomStroke = Stroke(width = 6.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)

                            val curves = mutableListOf<CachedSplineCurve>()
                            val drawOrder = visibleSeries.indices.reversed()
                            for (sIdx in drawOrder) {
                                val s = visibleSeries[sIdx]
                                if (s.points.isEmpty()) continue
                                val isPrimary = sIdx == 0
                                if (!isPrimary && s.points.all { it <= 0.0001f }) continue
                                val pts = if (s.points.size == 1) listOf(s.points[0], s.points[0]) else s.points
                                val stepX = w / (pts.size - 1).coerceAtLeast(1).toFloat()
                                val coords = pts.mapIndexed { idx, v ->
                                    val norm = (v / scaleMax).coerceIn(0f, 1f)
                                    Offset(idx * stepX, topPad + plotH * (1f - norm))
                                }
                                val (linePath, fillPath) = buildMonotoneSpline(coords, topPad, bottomY)
                                val fillBrush = if (isPrimary) {
                                    Brush.verticalGradient(
                                        colors = listOf(s.color.copy(alpha = 0.24f), s.color.copy(alpha = 0.02f), Color.Transparent),
                                        startY = topPad,
                                        endY = bottomY
                                    )
                                } else null
                                val focusIdx = if (scrubIndex in coords.indices) scrubIndex else coords.lastIndex
                                curves.add(CachedSplineCurve(s.color, isPrimary, linePath, fillPath, fillBrush, coords[focusIdx]))
                            }

                            val primarySeries = visibleSeries.firstOrNull()
                            onDrawBehind {
                                for (i in 0..2) {
                                    val y = topPad + (plotH * 0.5f) * i
                                    drawLine(
                                        color = dividerColor.copy(alpha = if (i == 2) 0.55f else 0.35f),
                                        start = Offset(0f, y),
                                        end = Offset(w, y),
                                        strokeWidth = 1f,
                                        pathEffect = if (i == 2) null else dashEffect
                                    )
                                }
                                if (primarySeries != null && primarySeries.points.size >= 2) {
                                    val pts = primarySeries.points
                                    val stepX = w / (pts.size - 1).coerceAtLeast(1).toFloat()
                                    val barW = (stepX * 0.42f).coerceIn(2.dp.toPx(), 7.dp.toPx())
                                    val cr = CornerRadius(barW * 0.5f, barW * 0.5f)
                                    for (idx in pts.indices) {
                                        val v = pts[idx]
                                        val norm = (v / scaleMax).coerceIn(0f, 1f)
                                        val barH = (plotH * norm * 0.86f).coerceAtLeast(if (v > 0f) 2.dp.toPx() else 0f)
                                        if (barH > 0f) {
                                            val x = (idx * stepX - barW * 0.5f).coerceIn(0f, (w - barW).coerceAtLeast(0f))
                                            drawRoundRect(
                                                color = primarySeries.color.copy(alpha = if (scrubIndex == idx) 0.36f else 0.11f),
                                                topLeft = Offset(x, bottomY - barH),
                                                size = Size(barW, barH),
                                                cornerRadius = cr
                                            )
                                        }
                                    }
                                }
                                for (c in curves) {
                                    if (c.isPrimary && c.fillBrush != null) {
                                        drawPath(path = c.fillPath, brush = c.fillBrush)
                                        drawPath(path = c.linePath, color = c.color.copy(alpha = 0.22f), style = bloomStroke)
                                    }
                                    drawPath(
                                        path = c.linePath,
                                        color = if (c.isPrimary) c.color else c.color.copy(alpha = 0.88f),
                                        style = if (c.isPrimary) primaryStroke else secondaryStroke
                                    )
                                    if (c.isPrimary && scrubIndex in 0 until maxLen) {
                                        drawLine(
                                            color = c.color.copy(alpha = 0.65f),
                                            start = Offset(c.focusPt.x, topPad),
                                            end = Offset(c.focusPt.x, bottomY),
                                            strokeWidth = 1.4.dp.toPx()
                                        )
                                    }
                                    drawCircle(color = c.color, radius = if (c.isPrimary) 4.2.dp.toPx() else 3.dp.toPx(), center = c.focusPt)
                                    drawCircle(color = textPrimaryColor, radius = if (c.isPrimary) 2.dp.toPx() else 1.3.dp.toPx(), center = c.focusPt)
                                }
                            }
                        }
                )

                // Layer 2: Tiny isolated sonar ring on the leading point only (0 spline work!)
                if (isLive && !reducedMotion && scrubIndex !in 0 until maxLen && heroSeries != null && heroSeries.points.isNotEmpty()) {
                    ChartLeadingSonarDot(
                        lastNorm = (heroSeries.points.last() / scaleMax).coerceIn(0f, 1f),
                        color = heroSeries.color,
                        modifier = Modifier.fillMaxSize().padding(end = 38.dp)
                    )
                }

                Column(
                    modifier = Modifier
                        .align(Alignment.CenterEnd)
                        .fillMaxHeight()
                        .padding(top = 10.dp, bottom = 6.dp),
                    verticalArrangement = Arrangement.SpaceBetween,
                    horizontalAlignment = Alignment.End
                ) {
                    Text(formatLiveMetricNum(scaleMax), fontSize = 10.sp, fontFamily = FontFamily.Monospace, color = RrColors.TextTertiary)
                    Text(formatLiveMetricNum(scaleMax * 0.5f), fontSize = 10.sp, fontFamily = FontFamily.Monospace, color = RrColors.TextTertiary)
                    Text("0", fontSize = 10.sp, fontFamily = FontFamily.Monospace, color = RrColors.TextTertiary)
                }

                androidx.compose.animation.AnimatedVisibility(
                    visible = scrubIndex in 0 until maxLen,
                    enter = fadeIn(tween(110)) + scaleIn(tween(130), initialScale = 0.92f),
                    exit = fadeOut(tween(90)) + scaleOut(tween(90), targetScale = 0.92f),
                    modifier = Modifier
                        .align(
                            when {
                                maxLen <= 1 -> Alignment.TopCenter
                                scrubIndex < maxLen / 3 -> Alignment.TopStart
                                scrubIndex > (maxLen * 2) / 3 -> Alignment.TopEnd
                                else -> Alignment.TopCenter
                            }
                        )
                        .padding(end = 42.dp, top = 2.dp)
                ) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(10.dp))
                            .background(RrColors.GlassElevated)
                            .border(1.dp, heroAccent.copy(alpha = 0.45f), RoundedCornerShape(10.dp))
                            .padding(horizontal = 9.dp, vertical = 5.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        visibleSeries.forEach { s ->
                            val v = if (scrubIndex in s.points.indices) s.points[scrubIndex] else 0f
                            Text(
                                text = "${s.label} ${formatLiveMetricNum(v)}",
                                fontSize = 10.5.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = s.color
                            )
                        }
                    }
                }
            }
        }

        if (series.size > 1) {
            Spacer(Modifier.height(10.dp))
            LazyRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                item(key = "all_series") {
                    val isAll = focusedSeriesIdx !in series.indices
                    SeriesPill(
                        label = "All",
                        valueText = null,
                        accent = RrColors.TextPrimary,
                        selected = isAll,
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            focusedSeriesIdx = -1
                        }
                    )
                }
                itemsIndexed(series, key = { idx, s -> "${idx}_${s.label}" }) { idx, s ->
                    val valShown = when {
                        scrubIndex in s.points.indices -> s.points[scrubIndex]
                        s.latestOverride != null -> s.latestOverride
                        else -> s.points.lastOrNull() ?: 0f
                    }
                    val u = s.unit.ifBlank { unit }
                    SeriesPill(
                        label = s.label,
                        valueText = "${formatLiveMetricNum(valShown)}${if (u.isNotBlank()) " $u" else ""}",
                        accent = s.color,
                        selected = focusedSeriesIdx == idx,
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            focusedSeriesIdx = if (focusedSeriesIdx == idx) -1 else idx
                        }
                    )
                }
            }
        }
    }
}

@Composable
private fun ChartLeadingSonarDot(
    lastNorm: Float,
    color: Color,
    modifier: Modifier = Modifier
) {
    val sonarState = rememberInfiniteTransition(label = "chartSonar").animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(1550, easing = LinearEasing), RepeatMode.Restart),
        label = "sonarP"
    )
    Canvas(modifier = modifier) {
        val p = sonarState.value
        val topPad = 14.dp.toPx()
        val botPad = 10.dp.toPx()
        val plotH = (size.height - topPad - botPad).coerceAtLeast(1f)
        val pt = Offset(size.width, topPad + plotH * (1f - lastNorm))
        drawCircle(
            color = color.copy(alpha = (1f - p) * 0.45f),
            radius = (4.5f + p * 8.5f).dp.toPx(),
            center = pt
        )
    }
}

@Composable
private fun SeriesPill(
    label: String,
    valueText: String?,
    accent: Color,
    selected: Boolean,
    onClick: () -> Unit
) {
    val bg = if (selected) accent.copy(alpha = 0.18f) else RrColors.SurfaceInset
    val border = if (selected) accent.copy(alpha = 0.62f) else RrColors.GlassBorder
    Row(
        modifier = Modifier
            .clip(CircleShape)
            .background(bg)
            .border(1.dp, border, CircleShape)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                role = Role.Tab,
                onClick = onClick
            )
            .padding(horizontal = 10.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        if (valueText != null) {
            Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(accent))
        }
        Text(
            text = if (valueText != null) "$label · $valueText" else label,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = if (valueText != null) FontFamily.Monospace else FontFamily.SansSerif,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            color = if (selected) accent else RrColors.TextSecondary,
            maxLines = 1
        )
    }
}

@Composable
fun RrAnimatedGaugeRing(
    title: String,
    valueText: String,
    subtitle: String,
    fraction: Float,
    accent: Color,
    secondaryAccent: Color = RrColors.Info,
    isLive: Boolean = true,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val enableLiveCharts = rememberAdaptiveProfile()?.enableLiveCharts ?: true
    val animFracState = animateFloatAsState(
        targetValue = fraction.coerceIn(0f, 1f),
        animationSpec = RrMotionTokens.bouncySpring(reducedMotion),
        label = "gaugeRingFrac"
    )
    val haloSpinState: State<Float>? = if (isLive && !reducedMotion && enableLiveCharts) {
        rememberInfiniteTransition(label = "gaugeHaloSpin").animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(tween(9000, easing = LinearEasing), RepeatMode.Restart),
            label = "haloDeg"
        )
    } else null

    val trackColor = RrColors.BorderStrong.copy(alpha = 0.45f)
    val textPrimary = RrColors.TextPrimary

    Column(
        modifier = modifier
            .rrLiquidGlass(shape = RrShapes.large, elevated = false)
            .padding(14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            color = RrColors.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        Box(modifier = Modifier.size(96.dp), contentAlignment = Alignment.Center) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val animFrac = animFracState.value
                val haloSpin = haloSpinState?.value ?: 0f
                val strokeW = 7.dp.toPx()
                val pad = strokeW * 1.15f
                val arcSize = Size(size.width - pad * 2, size.height - pad * 2)

                drawArc(
                    color = accent.copy(alpha = 0.28f),
                    startAngle = haloSpin,
                    sweepAngle = 72f,
                    useCenter = false,
                    topLeft = Offset(2.dp.toPx(), 2.dp.toPx()),
                    size = Size(size.width - 4.dp.toPx(), size.height - 4.dp.toPx()),
                    style = Stroke(width = 1.4.dp.toPx(), cap = StrokeCap.Round)
                )
                drawArc(
                    color = trackColor,
                    startAngle = 135f,
                    sweepAngle = 270f,
                    useCenter = false,
                    topLeft = Offset(pad, pad),
                    size = arcSize,
                    style = Stroke(width = strokeW, cap = StrokeCap.Round)
                )
                if (animFrac > 0.01f) {
                    val sweep = 270f * animFrac
                    drawArc(
                        color = accent.copy(alpha = 0.24f),
                        startAngle = 135f,
                        sweepAngle = sweep,
                        useCenter = false,
                        topLeft = Offset(pad, pad),
                        size = arcSize,
                        style = Stroke(width = strokeW + 5.dp.toPx(), cap = StrokeCap.Round)
                    )
                    drawArc(
                        brush = Brush.sweepGradient(listOf(accent, secondaryAccent, accent)),
                        startAngle = 135f,
                        sweepAngle = sweep,
                        useCenter = false,
                        topLeft = Offset(pad, pad),
                        size = arcSize,
                        style = Stroke(width = strokeW, cap = StrokeCap.Round)
                    )
                    val angleRad = ((135f + sweep) * PI / 180.0).toFloat()
                    val r = arcSize.width * 0.5f
                    drawCircle(
                        color = textPrimary,
                        radius = 2.8.dp.toPx(),
                        center = Offset(size.width * 0.5f + r * cos(angleRad), size.height * 0.5f + r * sin(angleRad))
                    )
                }
            }
            Text(
                text = valueText,
                fontSize = 17.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                color = RrColors.TextPrimary,
                maxLines = 1
            )
        }
        Text(
            text = subtitle,
            style = MaterialTheme.typography.bodySmall,
            color = accent,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Composable
fun RrLatencyPathVisualizer(
    sdkToHubMs: Float,
    hubToPhoneMs: Float,
    redisExecMs: Float,
    totalE2eMs: Float,
    isLive: Boolean = true,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp
) {
    val reducedMotion = rememberReducedMotion()
    val packetPhaseState: State<Float>? = if (isLive && !reducedMotion) {
        rememberInfiniteTransition(label = "latencyPackets").animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(tween(1800, easing = LinearEasing), RepeatMode.Restart),
            label = "pktPhase"
        )
    } else null

    val safeSdk = sdkToHubMs.coerceAtLeast(0.5f)
    val safeHub = hubToPhoneMs.coerceAtLeast(0.5f)
    val safeRed = redisExecMs.coerceAtLeast(0.2f)
    val sum = (safeSdk + safeHub + safeRed).coerceAtLeast(1f)

    val wSdk by animateFloatAsState((safeSdk / sum).coerceIn(0.08f, 0.84f), RrMotionTokens.bouncySpring(reducedMotion), label = "wSdk")
    val wHub by animateFloatAsState((safeHub / sum).coerceIn(0.08f, 0.84f), RrMotionTokens.bouncySpring(reducedMotion), label = "wHub")
    val wRed by animateFloatAsState((safeRed / sum).coerceIn(0.08f, 0.84f), RrMotionTokens.bouncySpring(reducedMotion), label = "wRed")

    val purple = RrColors.Purple
    val info = RrColors.Info
    val success = RrColors.Success
    val crimson = RrColors.Crimson
    val trackCol = RrColors.BorderStrong.copy(alpha = 0.55f)

    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = horizontalPadding)
            .rrLiquidGlass(shape = RrShapes.large, elevated = false)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text("E2E LATENCY PATH", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                Text("SDK → Hub → Phone → Redis", style = MaterialTheme.typography.titleSmall)
            }
            StatusPill("${formatLiveMetricNum(totalE2eMs)} ms", crimson)
        }

        Box(modifier = Modifier.fillMaxWidth().height(56.dp)) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val packetPhase = packetPhaseState?.value ?: 0.5f
                val cy = size.height * 0.42f
                val xs = listOf(size.width * 0.09f, size.width * 0.36f, size.width * 0.64f, size.width * 0.91f)
                val colors = listOf(purple, info, success, crimson)

                for (i in 0 until 3) {
                    val x0 = xs[i]
                    val x1 = xs[i + 1]
                    drawLine(
                        color = trackCol,
                        start = Offset(x0, cy),
                        end = Offset(x1, cy),
                        strokeWidth = 2.2.dp.toPx(),
                        cap = StrokeCap.Round
                    )
                    val fPhase = ((packetPhase + i * 0.22f) % 1f)
                    val fx = x0 + (x1 - x0) * fPhase
                    drawCircle(color = colors[i].copy(alpha = 0.32f), radius = 6.dp.toPx(), center = Offset(fx, cy))
                    drawCircle(color = colors[i], radius = 2.8.dp.toPx(), center = Offset(fx, cy))
                    val rPhase = ((packetPhase + 0.5f + i * 0.22f) % 1f)
                    val rx = x1 - (x1 - x0) * rPhase
                    drawCircle(color = colors[i + 1].copy(alpha = 0.65f), radius = 2.dp.toPx(), center = Offset(rx, cy + 5.dp.toPx()))
                }

                xs.forEachIndexed { idx, x ->
                    drawCircle(color = colors[idx].copy(alpha = 0.22f), radius = 12.dp.toPx(), center = Offset(x, cy))
                    drawCircle(color = Color(0xFF0E1420), radius = 8.dp.toPx(), center = Offset(x, cy))
                    drawCircle(
                        color = colors[idx],
                        radius = 8.dp.toPx(),
                        center = Offset(x, cy),
                        style = Stroke(width = 2.dp.toPx())
                    )
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth().align(Alignment.BottomCenter),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text("SDK", style = MaterialTheme.typography.labelSmall, color = purple, modifier = Modifier.padding(start = 8.dp))
                Text("HUB", style = MaterialTheme.typography.labelSmall, color = info)
                Text("PHONE", style = MaterialTheme.typography.labelSmall, color = success)
                Text("REDIS", style = MaterialTheme.typography.labelSmall, color = crimson, modifier = Modifier.padding(end = 4.dp))
            }
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(8.dp)
                .clip(CircleShape)
                .background(RrColors.SurfaceInset),
            horizontalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            Box(modifier = Modifier.weight(wSdk).fillMaxHeight().clip(CircleShape).background(purple))
            Box(modifier = Modifier.weight(wHub).fillMaxHeight().clip(CircleShape).background(info))
            Box(modifier = Modifier.weight(wRed).fillMaxHeight().clip(CircleShape).background(success))
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text("SDK→Hub ${formatLiveMetricNum(sdkToHubMs)}ms", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = purple)
            Text("Hub→Phone ${formatLiveMetricNum(hubToPhoneMs)}ms", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = info)
            Text("Redis ${formatLiveMetricNum(redisExecMs)}ms", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = success)
        }
    }
}

@Composable
fun RrLiveTrafficPulseBar(
    writeInPerSec: Float,
    readOutPerSec: Float,
    totalWrites: Long,
    totalReads: Long,
    downKbps: Float,
    upKbps: Float,
    isLive: Boolean = true,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp,
    deletesPerSec: Float = 0f,
    totalDeletes: Long = 0L
) {
    val reducedMotion = rememberReducedMotion()
    val pulseState: State<Float>? = if (isLive && !reducedMotion) {
        rememberInfiniteTransition(label = "chevronFlow").animateFloat(
            initialValue = 0f,
            targetValue = 3f,
            animationSpec = infiniteRepeatable(tween(1100, easing = LinearEasing), RepeatMode.Restart),
            label = "chevStep"
        )
    } else null

    val delPart = if (totalDeletes > 0L || deletesPerSec > 0f) " · ${totalDeletes}D" else ""
    val ioPrimary = if (deletesPerSec > writeInPerSec && deletesPerSec > 0f) {
        "DEL ${formatLiveMetricNum(deletesPerSec)}/s"
    } else {
        "IN ${formatLiveMetricNum(writeInPerSec)}/s"
    }

    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = horizontalPadding),
        horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        TrafficMiniCard(
            title = "I/O FLOW",
            primaryLabel = ioPrimary,
            secondaryLabel = "OUT ${formatLiveMetricNum(readOutPerSec)}/s",
            footer = "${totalWrites}W · ${totalReads}R$delPart",
            accent = if (deletesPerSec > writeInPerSec && deletesPerSec > 0f) RrColors.Warning else RrColors.Crimson,
            secondaryAccent = RrColors.Info,
            pulseState = pulseState,
            modifier = Modifier.weight(1f)
        )
        TrafficMiniCard(
            title = "DATA SPEED",
            primaryLabel = "↓ ${formatLiveMetricNum(downKbps)} KB/s",
            secondaryLabel = "↑ ${formatLiveMetricNum(upKbps)} KB/s",
            footer = if (downKbps + upKbps > 0.1f) "Live link active" else "Idle link",
            accent = RrColors.Success,
            secondaryAccent = RrColors.Purple,
            pulseState = pulseState,
            modifier = Modifier.weight(1f)
        )
    }
}

@Composable
private fun TrafficMiniCard(
    title: String,
    primaryLabel: String,
    secondaryLabel: String,
    footer: String,
    accent: Color,
    secondaryAccent: Color,
    pulseState: State<Float>?,
    modifier: Modifier = Modifier
) {
    Column(
        modifier = modifier
            .rrLiquidGlass(shape = RrShapes.large, elevated = false)
            .padding(13.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(title, style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            Canvas(modifier = Modifier.size(width = 20.dp, height = 6.dp)) {
                val activeDot = (pulseState?.value?.toInt() ?: 1) % 3
                val r = 2.2.dp.toPx()
                for (i in 0..2) {
                    val cx = r + i * (r * 2f + 2.5.dp.toPx())
                    drawCircle(
                        color = accent.copy(alpha = if (i == activeDot) 1f else 0.22f),
                        radius = r,
                        center = Offset(cx, size.height * 0.5f)
                    )
                }
            }
        }
        Text(primaryLabel, style = MaterialTheme.typography.titleSmall, fontFamily = FontFamily.Monospace, color = accent, maxLines = 1)
        Text(secondaryLabel, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace, color = secondaryAccent, maxLines = 1)
        Text(footer, style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}
