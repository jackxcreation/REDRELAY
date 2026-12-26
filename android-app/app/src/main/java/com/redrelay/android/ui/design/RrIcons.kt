package com.redrelay.android.ui.design

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

enum class RrIconKind {
    EDGE_PHONE,
    CONTROLLER_MESH,
    FLEET_NODES,
    LOCAL_ENGINE,
    REDIS_STUDIO,
    ACTIVITY_LOGS,
    PERFORMANCE,
    RELIABILITY,
    BACKUP_VAULT,
    TOKENS_KEYS,
    CLOUD_BRIDGE,
    ACCOUNT_SHIELD,
    SUPPORT_GUIDE,
    SETTINGS_GEAR,
    WEB_CONSOLE
}

/**
 * Sculpted Liquid-Glass icon medallion with radial inner glow, top specular edge,
 * theme-reactive obsidian/frost depth, and optional breathing animation.
 */
@Composable
fun RrIconBadge(
    kind: RrIconKind,
    accent: Color,
    modifier: Modifier = Modifier,
    containerSize: Dp = 44.dp,
    iconSize: Dp = 22.dp,
    animated: Boolean = false
) {
    val reducedMotion = rememberReducedMotion()
    val pulseState = if (animated && !reducedMotion) {
        rememberInfiniteTransition(label = "iconBadgePulse").animateFloat(
            initialValue = 0.96f,
            targetValue = 1.05f,
            animationSpec = infiniteRepeatable(tween(1700), RepeatMode.Reverse),
            label = "badgeP"
        )
    } else null
    val shape = RoundedCornerShape((containerSize.value * 0.30f).dp)
    val baseFill = RrColors.SurfaceSecondary
    val specularTop = RrColors.GlassSpecularTop

    Box(
        modifier = modifier
            .size(containerSize)
            .clip(shape)
            .background(
                Brush.linearGradient(
                    colors = listOf(
                        accent.copy(alpha = 0.28f),
                        baseFill,
                        accent.copy(alpha = 0.12f)
                    ),
                    start = Offset.Zero,
                    end = Offset(130f, 130f)
                )
            )
            .border(
                width = 1.dp,
                brush = Brush.verticalGradient(
                    listOf(accent.copy(alpha = 0.62f), accent.copy(alpha = 0.18f))
                ),
                shape = shape
            )
            .drawWithContent {
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(accent.copy(alpha = 0.22f), Color.Transparent),
                        center = Offset(size.width * 0.5f, size.height * 0.32f),
                        radius = size.minDimension * 0.65f
                    )
                )
                drawContent()
                val inset = 6.dp.toPx().coerceAtMost(size.width * 0.25f)
                drawLine(
                    brush = Brush.horizontalGradient(listOf(Color.Transparent, specularTop, Color.Transparent)),
                    start = Offset(inset, 0.8.dp.toPx()),
                    end = Offset(size.width - inset, 0.8.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .padding(2.dp),
        contentAlignment = Alignment.Center
    ) {
        RrCustomIcon(
            kind = kind,
            accent = accent,
            size = iconSize,
            modifier = if (pulseState != null) Modifier.graphicsLayer {
                val s = pulseState.value
                scaleX = s; scaleY = s
            } else Modifier
        )
    }
}

/**
 * Decorated multi-tone vector icons drawn natively via Compose Canvas for crisp HD rendering.
 */
@Composable
fun RrCustomIcon(
    kind: RrIconKind,
    accent: Color,
    modifier: Modifier = Modifier,
    size: Dp = 22.dp
) {
    val successColor = RrColors.Success
    val infoColor = RrColors.Info
    val warningColor = RrColors.Warning
    val purpleColor = RrColors.Purple
    val primaryInk = RrColors.TextPrimary

    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = Stroke(width = (w * 0.09f).coerceAtLeast(1.8f), cap = StrokeCap.Round, join = StrokeJoin.Round)
        val thinStroke = Stroke(width = (w * 0.068f).coerceAtLeast(1.35f), cap = StrokeCap.Round, join = StrokeJoin.Round)
        val bright = primaryInk.copy(alpha = 0.94f)

        when (kind) {
            RrIconKind.EDGE_PHONE -> {
                drawRoundRect(
                    brush = Brush.verticalGradient(listOf(accent.copy(alpha = 0.22f), Color.Transparent)),
                    topLeft = Offset(w * 0.24f, h * 0.10f),
                    size = Size(w * 0.52f, h * 0.80f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f)
                )
                drawRoundRect(
                    color = bright,
                    topLeft = Offset(w * 0.24f, h * 0.10f),
                    size = Size(w * 0.52f, h * 0.80f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke
                )
                drawLine(bright.copy(alpha = 0.65f), Offset(w * 0.42f, h * 0.18f), Offset(w * 0.58f, h * 0.18f), stroke.width * 0.7f, StrokeCap.Round)
                val d = Path().apply {
                    moveTo(w * 0.50f, h * 0.32f)
                    lineTo(w * 0.65f, h * 0.45f)
                    lineTo(w * 0.50f, h * 0.58f)
                    lineTo(w * 0.35f, h * 0.45f)
                    close()
                }
                drawPath(d, brush = Brush.linearGradient(listOf(accent.copy(alpha = 0.65f), infoColor.copy(alpha = 0.35f))))
                drawPath(d, color = accent, style = thinStroke)
                drawCircle(color = successColor.copy(alpha = 0.35f), radius = w * 0.10f, center = Offset(w * 0.50f, h * 0.74f))
                drawCircle(color = successColor, radius = w * 0.055f, center = Offset(w * 0.50f, h * 0.74f))
            }

            RrIconKind.CONTROLLER_MESH -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                val p1 = Offset(w * 0.50f, h * 0.16f)
                val p2 = Offset(w * 0.18f, h * 0.76f)
                val p3 = Offset(w * 0.82f, h * 0.76f)
                drawLine(accent.copy(alpha = 0.80f), c, p1, thinStroke.width, StrokeCap.Round)
                drawLine(successColor.copy(alpha = 0.75f), c, p2, thinStroke.width, StrokeCap.Round)
                drawLine(infoColor.copy(alpha = 0.75f), c, p3, thinStroke.width, StrokeCap.Round)
                drawLine(bright.copy(alpha = 0.28f), p2, p3, thinStroke.width * 0.8f, StrokeCap.Round)
                drawCircle(color = accent.copy(alpha = 0.25f), radius = w * 0.19f, center = c)
                drawCircle(color = bright, radius = w * 0.12f, center = c, style = stroke)
                drawCircle(color = accent, radius = w * 0.088f, center = p1)
                drawCircle(color = successColor, radius = w * 0.088f, center = p2)
                drawCircle(color = infoColor, radius = w * 0.088f, center = p3)
            }

            RrIconKind.FLEET_NODES -> {
                listOf(0.15f, 0.42f, 0.69f).forEachIndexed { i, top ->
                    val bladeAccent = when (i) { 0 -> accent; 1 -> infoColor; else -> purpleColor }
                    drawRoundRect(
                        color = bladeAccent.copy(alpha = if (i == 0) 0.26f else 0.12f),
                        topLeft = Offset(w * 0.13f, h * top),
                        size = Size(w * 0.74f, h * 0.19f),
                        cornerRadius = CornerRadius(w * 0.06f, w * 0.06f)
                    )
                    drawRoundRect(
                        color = if (i == 0) accent else bright.copy(alpha = 0.88f),
                        topLeft = Offset(w * 0.13f, h * top),
                        size = Size(w * 0.74f, h * 0.19f),
                        cornerRadius = CornerRadius(w * 0.06f, w * 0.06f),
                        style = thinStroke
                    )
                    drawCircle(
                        color = if (i == 0) successColor else bladeAccent,
                        radius = w * 0.044f,
                        center = Offset(w * 0.25f, h * (top + 0.095f))
                    )
                    drawLine(
                        color = bright.copy(alpha = 0.68f),
                        start = Offset(w * 0.39f, h * (top + 0.095f)),
                        end = Offset(w * 0.76f, h * (top + 0.095f)),
                        strokeWidth = thinStroke.width,
                        cap = StrokeCap.Round
                    )
                }
            }

            RrIconKind.LOCAL_ENGINE -> {
                drawCircle(
                    brush = Brush.radialGradient(listOf(accent.copy(alpha = 0.35f), Color.Transparent)),
                    radius = w * 0.42f,
                    center = Offset(w * 0.50f, h * 0.50f)
                )
                drawCircle(color = accent, radius = w * 0.37f, center = Offset(w * 0.50f, h * 0.50f), style = thinStroke)
                val bolt = Path().apply {
                    moveTo(w * 0.54f, h * 0.20f)
                    lineTo(w * 0.33f, h * 0.52f)
                    lineTo(w * 0.50f, h * 0.52f)
                    lineTo(w * 0.46f, h * 0.80f)
                    lineTo(w * 0.67f, h * 0.48f)
                    lineTo(w * 0.50f, h * 0.48f)
                    close()
                }
                drawPath(bolt, brush = Brush.verticalGradient(listOf(bright, accent)))
            }

            RrIconKind.REDIS_STUDIO -> {
                val top = Path().apply {
                    moveTo(w * 0.50f, h * 0.13f)
                    lineTo(w * 0.85f, h * 0.31f)
                    lineTo(w * 0.50f, h * 0.49f)
                    lineTo(w * 0.15f, h * 0.31f)
                    close()
                }
                drawPath(top, brush = Brush.linearGradient(listOf(accent.copy(alpha = 0.50f), infoColor.copy(alpha = 0.25f))))
                drawPath(top, color = bright, style = thinStroke)
                val mid = Path().apply {
                    moveTo(w * 0.15f, h * 0.50f)
                    lineTo(w * 0.50f, h * 0.68f)
                    lineTo(w * 0.85f, h * 0.50f)
                }
                val bot = Path().apply {
                    moveTo(w * 0.15f, h * 0.67f)
                    lineTo(w * 0.50f, h * 0.85f)
                    lineTo(w * 0.85f, h * 0.67f)
                }
                drawPath(mid, color = accent, style = stroke)
                drawPath(bot, color = infoColor, style = stroke)
                drawCircle(color = successColor, radius = w * 0.055f, center = Offset(w * 0.50f, h * 0.31f))
            }

            RrIconKind.ACTIVITY_LOGS -> {
                drawRoundRect(
                    color = accent.copy(alpha = 0.14f),
                    topLeft = Offset(w * 0.15f, h * 0.15f),
                    size = Size(w * 0.70f, h * 0.70f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f)
                )
                drawRoundRect(
                    color = bright.copy(alpha = 0.88f),
                    topLeft = Offset(w * 0.15f, h * 0.15f),
                    size = Size(w * 0.70f, h * 0.70f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = thinStroke
                )
                drawLine(accent, Offset(w * 0.28f, h * 0.34f), Offset(w * 0.68f, h * 0.34f), stroke.width, StrokeCap.Round)
                drawLine(bright, Offset(w * 0.28f, h * 0.51f), Offset(w * 0.72f, h * 0.51f), thinStroke.width, StrokeCap.Round)
                drawLine(successColor, Offset(w * 0.28f, h * 0.67f), Offset(w * 0.56f, h * 0.67f), thinStroke.width, StrokeCap.Round)
            }

            RrIconKind.PERFORMANCE -> {
                drawArc(
                    color = accent.copy(alpha = 0.28f),
                    startAngle = 140f,
                    sweepAngle = 260f,
                    useCenter = false,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.72f),
                    style = stroke
                )
                drawArc(
                    brush = Brush.sweepGradient(listOf(accent, infoColor, successColor)),
                    startAngle = 140f,
                    sweepAngle = 195f,
                    useCenter = false,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.72f),
                    style = stroke
                )
                drawLine(bright, Offset(w * 0.50f, h * 0.55f), Offset(w * 0.71f, h * 0.31f), stroke.width, StrokeCap.Round)
                drawCircle(accent, radius = w * 0.075f, center = Offset(w * 0.50f, h * 0.55f))
            }

            RrIconKind.RELIABILITY -> {
                val wave = Path().apply {
                    moveTo(w * 0.09f, h * 0.52f)
                    lineTo(w * 0.29f, h * 0.52f)
                    lineTo(w * 0.41f, h * 0.22f)
                    lineTo(w * 0.55f, h * 0.80f)
                    lineTo(w * 0.66f, h * 0.40f)
                    lineTo(w * 0.74f, h * 0.52f)
                    lineTo(w * 0.90f, h * 0.52f)
                }
                drawPath(wave, color = accent.copy(alpha = 0.28f), style = Stroke(width = stroke.width * 2f, cap = StrokeCap.Round, join = StrokeJoin.Round))
                drawPath(wave, color = accent, style = stroke)
                drawCircle(successColor, radius = w * 0.06f, center = Offset(w * 0.87f, h * 0.52f))
            }

            RrIconKind.BACKUP_VAULT -> {
                val shield = shieldPath(w, h)
                drawPath(shield, brush = Brush.verticalGradient(listOf(accent.copy(alpha = 0.32f), purpleColor.copy(alpha = 0.12f))))
                drawPath(shield, color = accent, style = thinStroke)
                drawRoundRect(
                    color = bright,
                    topLeft = Offset(w * 0.37f, h * 0.45f),
                    size = Size(w * 0.26f, h * 0.22f),
                    cornerRadius = CornerRadius(w * 0.05f, w * 0.05f),
                    style = thinStroke
                )
                drawArc(
                    color = bright,
                    startAngle = 180f,
                    sweepAngle = 180f,
                    useCenter = false,
                    topLeft = Offset(w * 0.41f, h * 0.32f),
                    size = Size(w * 0.18f, h * 0.20f),
                    style = thinStroke
                )
            }

            RrIconKind.TOKENS_KEYS -> {
                drawCircle(color = accent.copy(alpha = 0.28f), radius = w * 0.18f, center = Offset(w * 0.33f, h * 0.46f))
                drawCircle(color = accent, radius = w * 0.17f, center = Offset(w * 0.33f, h * 0.46f), style = stroke)
                drawLine(bright, Offset(w * 0.50f, h * 0.46f), Offset(w * 0.87f, h * 0.46f), stroke.width, StrokeCap.Round)
                drawLine(warningColor, Offset(w * 0.72f, h * 0.46f), Offset(w * 0.72f, h * 0.65f), stroke.width, StrokeCap.Round)
                drawLine(accent, Offset(w * 0.84f, h * 0.46f), Offset(w * 0.84f, h * 0.60f), stroke.width, StrokeCap.Round)
            }

            RrIconKind.CLOUD_BRIDGE -> {
                val cloud = Path().apply {
                    moveTo(w * 0.27f, h * 0.64f)
                    lineTo(w * 0.74f, h * 0.64f)
                    cubicTo(w * 0.89f, h * 0.64f, w * 0.89f, h * 0.40f, w * 0.72f, h * 0.38f)
                    cubicTo(w * 0.68f, h * 0.18f, w * 0.38f, h * 0.18f, w * 0.33f, h * 0.36f)
                    cubicTo(w * 0.13f, h * 0.38f, w * 0.13f, h * 0.64f, w * 0.27f, h * 0.64f)
                    close()
                }
                drawPath(cloud, brush = Brush.verticalGradient(listOf(accent.copy(alpha = 0.30f), infoColor.copy(alpha = 0.12f))))
                drawPath(cloud, color = bright, style = thinStroke)
                drawLine(accent, Offset(w * 0.42f, h * 0.72f), Offset(w * 0.42f, h * 0.86f), stroke.width, StrokeCap.Round)
                drawLine(successColor, Offset(w * 0.58f, h * 0.72f), Offset(w * 0.58f, h * 0.86f), stroke.width, StrokeCap.Round)
            }

            RrIconKind.ACCOUNT_SHIELD -> {
                val shield = shieldPath(w, h)
                drawPath(shield, brush = Brush.verticalGradient(listOf(accent.copy(alpha = 0.30f), successColor.copy(alpha = 0.10f))))
                drawPath(shield, color = accent, style = thinStroke)
                val chk = Path().apply {
                    moveTo(w * 0.35f, h * 0.49f)
                    lineTo(w * 0.46f, h * 0.60f)
                    lineTo(w * 0.66f, h * 0.38f)
                }
                drawPath(chk, color = bright, style = stroke)
            }

            RrIconKind.SUPPORT_GUIDE -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                drawCircle(color = accent.copy(alpha = 0.18f), radius = w * 0.35f, center = c)
                drawCircle(color = accent, radius = w * 0.34f, center = c, style = thinStroke)
                drawCircle(color = bright, radius = w * 0.15f, center = c, style = thinStroke)
                drawLine(accent, Offset(w * 0.50f, h * 0.16f), Offset(w * 0.50f, h * 0.35f), thinStroke.width, StrokeCap.Round)
                drawLine(accent, Offset(w * 0.50f, h * 0.65f), Offset(w * 0.50f, h * 0.84f), thinStroke.width, StrokeCap.Round)
                drawLine(infoColor, Offset(w * 0.16f, h * 0.50f), Offset(w * 0.35f, h * 0.50f), thinStroke.width, StrokeCap.Round)
                drawLine(infoColor, Offset(w * 0.65f, h * 0.50f), Offset(w * 0.84f, h * 0.50f), thinStroke.width, StrokeCap.Round)
            }

            RrIconKind.SETTINGS_GEAR -> {
                drawLine(bright.copy(alpha = 0.85f), Offset(w * 0.19f, h * 0.34f), Offset(w * 0.81f, h * 0.34f), thinStroke.width, StrokeCap.Round)
                drawLine(bright.copy(alpha = 0.85f), Offset(w * 0.19f, h * 0.66f), Offset(w * 0.81f, h * 0.66f), thinStroke.width, StrokeCap.Round)
                drawCircle(color = accent, radius = w * 0.105f, center = Offset(w * 0.38f, h * 0.34f))
                drawCircle(color = infoColor, radius = w * 0.105f, center = Offset(w * 0.64f, h * 0.66f))
            }

            RrIconKind.WEB_CONSOLE -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                drawCircle(color = accent.copy(alpha = 0.20f), radius = w * 0.35f, center = c)
                drawCircle(color = bright, radius = w * 0.35f, center = c, style = thinStroke)
                drawLine(infoColor, Offset(w * 0.16f, h * 0.50f), Offset(w * 0.84f, h * 0.50f), thinStroke.width, StrokeCap.Round)
                drawOval(
                    color = accent,
                    topLeft = Offset(w * 0.34f, h * 0.16f),
                    size = Size(w * 0.32f, h * 0.68f),
                    style = thinStroke
                )
            }
        }
    }
}

private fun DrawScope.shieldPath(w: Float, h: Float): Path = Path().apply {
    moveTo(w * 0.50f, h * 0.13f)
    lineTo(w * 0.81f, h * 0.26f)
    lineTo(w * 0.81f, h * 0.50f)
    cubicTo(w * 0.81f, h * 0.69f, w * 0.66f, h * 0.81f, w * 0.50f, h * 0.87f)
    cubicTo(w * 0.34f, h * 0.81f, w * 0.19f, h * 0.69f, w * 0.19f, h * 0.50f)
    lineTo(w * 0.19f, h * 0.26f)
    close()
}
