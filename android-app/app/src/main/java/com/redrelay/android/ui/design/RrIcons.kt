package com.redrelay.android.ui.design

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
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
 * Sculpted glass medallion wrapping a custom high-definition multi-tone Canvas vector icon.
 */
@Composable
fun RrIconBadge(
    kind: RrIconKind,
    accent: Color,
    modifier: Modifier = Modifier,
    containerSize: Dp = 44.dp,
    iconSize: Dp = 22.dp
) {
    val shape = RoundedCornerShape((containerSize.value * 0.30f).dp)
    Box(
        modifier = modifier
            .size(containerSize)
            .clip(shape)
            .background(
                Brush.linearGradient(
                    colors = listOf(
                        accent.copy(alpha = 0.24f),
                        Color(0xFF0E1524),
                        accent.copy(alpha = 0.08f)
                    ),
                    start = Offset.Zero,
                    end = Offset(120f, 120f)
                )
            )
            .border(
                width = 1.dp,
                brush = Brush.verticalGradient(
                    listOf(accent.copy(alpha = 0.58f), accent.copy(alpha = 0.16f))
                ),
                shape = shape
            )
            .padding(2.dp),
        contentAlignment = Alignment.Center
    ) {
        RrCustomIcon(kind = kind, accent = accent, size = iconSize)
    }
}

/**
 * Precision crisp vector icons drawn natively via Compose Canvas for sharp HD fidelity.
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
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val stroke = Stroke(width = (w * 0.092f).coerceAtLeast(1.8f), cap = StrokeCap.Round, join = StrokeJoin.Round)
        val thinStroke = Stroke(width = (w * 0.068f).coerceAtLeast(1.3f), cap = StrokeCap.Round, join = StrokeJoin.Round)
        val bright = Color.White.copy(alpha = 0.92f)

        when (kind) {
            RrIconKind.EDGE_PHONE -> {
                // Sleek phone frame + inner stacked Redis node + active beacon
                drawRoundRect(
                    color = bright,
                    topLeft = Offset(w * 0.24f, h * 0.10f),
                    size = Size(w * 0.52f, h * 0.80f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = stroke
                )
                drawLine(bright.copy(alpha = 0.6f), Offset(w * 0.42f, h * 0.18f), Offset(w * 0.58f, h * 0.18f), stroke.width * 0.7f, StrokeCap.Round)
                // Inner glowing Redis diamond
                val d = Path().apply {
                    moveTo(w * 0.50f, h * 0.34f)
                    lineTo(w * 0.64f, h * 0.46f)
                    lineTo(w * 0.50f, h * 0.58f)
                    lineTo(w * 0.36f, h * 0.46f)
                    close()
                }
                drawPath(d, color = accent.copy(alpha = 0.45f))
                drawPath(d, color = accent, style = thinStroke)
                drawCircle(color = successColor, radius = w * 0.055f, center = Offset(w * 0.50f, h * 0.74f))
            }

            RrIconKind.CONTROLLER_MESH -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                val p1 = Offset(w * 0.50f, h * 0.16f)
                val p2 = Offset(w * 0.18f, h * 0.76f)
                val p3 = Offset(w * 0.82f, h * 0.76f)
                drawLine(accent.copy(alpha = 0.75f), c, p1, thinStroke.width, StrokeCap.Round)
                drawLine(accent.copy(alpha = 0.75f), c, p2, thinStroke.width, StrokeCap.Round)
                drawLine(accent.copy(alpha = 0.75f), c, p3, thinStroke.width, StrokeCap.Round)
                drawLine(bright.copy(alpha = 0.35f), p2, p3, thinStroke.width, StrokeCap.Round)
                drawCircle(color = Color(0xFF0E1524), radius = w * 0.13f, center = c)
                drawCircle(color = bright, radius = w * 0.13f, center = c, style = stroke)
                drawCircle(color = accent, radius = w * 0.085f, center = p1)
                drawCircle(color = successColor, radius = w * 0.085f, center = p2)
                drawCircle(color = accent, radius = w * 0.085f, center = p3)
            }

            RrIconKind.FLEET_NODES -> {
                // 3 precision server blades with status LEDs
                listOf(0.16f, 0.42f, 0.68f).forEachIndexed { i, top ->
                    drawRoundRect(
                        color = if (i == 0) accent.copy(alpha = 0.25f) else Color.Transparent,
                        topLeft = Offset(w * 0.14f, h * top),
                        size = Size(w * 0.72f, h * 0.18f),
                        cornerRadius = CornerRadius(w * 0.06f, w * 0.06f)
                    )
                    drawRoundRect(
                        color = if (i == 0) accent else bright,
                        topLeft = Offset(w * 0.14f, h * top),
                        size = Size(w * 0.72f, h * 0.18f),
                        cornerRadius = CornerRadius(w * 0.06f, w * 0.06f),
                        style = thinStroke
                    )
                    drawCircle(
                        color = if (i == 0) successColor else accent,
                        radius = w * 0.042f,
                        center = Offset(w * 0.26f, h * (top + 0.09f))
                    )
                    drawLine(
                        color = bright.copy(alpha = 0.65f),
                        start = Offset(w * 0.40f, h * (top + 0.09f)),
                        end = Offset(w * 0.76f, h * (top + 0.09f)),
                        strokeWidth = thinStroke.width,
                        cap = StrokeCap.Round
                    )
                }
            }

            RrIconKind.LOCAL_ENGINE -> {
                // Hexagonal engine ring + glowing bolt
                drawCircle(color = accent.copy(alpha = 0.18f), radius = w * 0.36f, center = Offset(w * 0.50f, h * 0.50f))
                drawCircle(color = accent, radius = w * 0.36f, center = Offset(w * 0.50f, h * 0.50f), style = thinStroke)
                val bolt = Path().apply {
                    moveTo(w * 0.54f, h * 0.22f)
                    lineTo(w * 0.34f, h * 0.52f)
                    lineTo(w * 0.50f, h * 0.52f)
                    lineTo(w * 0.46f, h * 0.78f)
                    lineTo(w * 0.66f, h * 0.48f)
                    lineTo(w * 0.50f, h * 0.48f)
                    close()
                }
                drawPath(bolt, color = bright)
            }

            RrIconKind.REDIS_STUDIO -> {
                // Layered isometric Redis slices + studio prompt cursor
                val top = Path().apply {
                    moveTo(w * 0.50f, h * 0.14f)
                    lineTo(w * 0.84f, h * 0.32f)
                    lineTo(w * 0.50f, h * 0.50f)
                    lineTo(w * 0.16f, h * 0.32f)
                    close()
                }
                drawPath(top, color = accent.copy(alpha = 0.34f))
                drawPath(top, color = bright, style = thinStroke)
                val mid = Path().apply {
                    moveTo(w * 0.16f, h * 0.50f)
                    lineTo(w * 0.50f, h * 0.68f)
                    lineTo(w * 0.84f, h * 0.50f)
                }
                val bot = Path().apply {
                    moveTo(w * 0.16f, h * 0.67f)
                    lineTo(w * 0.50f, h * 0.85f)
                    lineTo(w * 0.84f, h * 0.67f)
                }
                drawPath(mid, color = accent, style = stroke)
                drawPath(bot, color = infoColor, style = stroke)
            }

            RrIconKind.ACTIVITY_LOGS -> {
                drawRoundRect(
                    color = bright.copy(alpha = 0.85f),
                    topLeft = Offset(w * 0.16f, h * 0.16f),
                    size = Size(w * 0.68f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.12f, w * 0.12f),
                    style = thinStroke
                )
                drawLine(accent, Offset(w * 0.28f, h * 0.34f), Offset(w * 0.68f, h * 0.34f), stroke.width, StrokeCap.Round)
                drawLine(bright, Offset(w * 0.28f, h * 0.50f), Offset(w * 0.72f, h * 0.50f), thinStroke.width, StrokeCap.Round)
                drawLine(successColor, Offset(w * 0.28f, h * 0.66f), Offset(w * 0.56f, h * 0.66f), thinStroke.width, StrokeCap.Round)
            }

            RrIconKind.PERFORMANCE -> {
                drawArc(
                    color = accent.copy(alpha = 0.35f),
                    startAngle = 140f,
                    sweepAngle = 260f,
                    useCenter = false,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.72f),
                    style = stroke
                )
                drawArc(
                    color = accent,
                    startAngle = 140f,
                    sweepAngle = 185f,
                    useCenter = false,
                    topLeft = Offset(w * 0.14f, h * 0.16f),
                    size = Size(w * 0.72f, h * 0.72f),
                    style = stroke
                )
                drawLine(bright, Offset(w * 0.50f, h * 0.54f), Offset(w * 0.70f, h * 0.32f), stroke.width, StrokeCap.Round)
                drawCircle(bright, radius = w * 0.06f, center = Offset(w * 0.50f, h * 0.54f))
            }

            RrIconKind.RELIABILITY -> {
                val wave = Path().apply {
                    moveTo(w * 0.10f, h * 0.52f)
                    lineTo(w * 0.30f, h * 0.52f)
                    lineTo(w * 0.41f, h * 0.24f)
                    lineTo(w * 0.55f, h * 0.78f)
                    lineTo(w * 0.66f, h * 0.42f)
                    lineTo(w * 0.74f, h * 0.52f)
                    lineTo(w * 0.90f, h * 0.52f)
                }
                drawPath(wave, color = accent, style = stroke)
                drawCircle(successColor, radius = w * 0.055f, center = Offset(w * 0.86f, h * 0.52f))
            }

            RrIconKind.BACKUP_VAULT -> {
                val shield = shieldPath(w, h)
                drawPath(shield, color = accent.copy(alpha = 0.20f))
                drawPath(shield, color = accent, style = thinStroke)
                drawRoundRect(
                    color = bright,
                    topLeft = Offset(w * 0.37f, h * 0.44f),
                    size = Size(w * 0.26f, h * 0.22f),
                    cornerRadius = CornerRadius(w * 0.04f, w * 0.04f),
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
                drawCircle(color = accent.copy(alpha = 0.22f), radius = w * 0.17f, center = Offset(w * 0.34f, h * 0.46f))
                drawCircle(color = accent, radius = w * 0.17f, center = Offset(w * 0.34f, h * 0.46f), style = stroke)
                drawLine(bright, Offset(w * 0.50f, h * 0.46f), Offset(w * 0.86f, h * 0.46f), stroke.width, StrokeCap.Round)
                drawLine(bright, Offset(w * 0.72f, h * 0.46f), Offset(w * 0.72f, h * 0.64f), stroke.width, StrokeCap.Round)
                drawLine(bright, Offset(w * 0.84f, h * 0.46f), Offset(w * 0.84f, h * 0.60f), stroke.width, StrokeCap.Round)
            }

            RrIconKind.CLOUD_BRIDGE -> {
                val cloud = Path().apply {
                    moveTo(w * 0.28f, h * 0.66f)
                    lineTo(w * 0.74f, h * 0.66f)
                    cubicTo(w * 0.88f, h * 0.66f, w * 0.88f, h * 0.42f, w * 0.72f, h * 0.40f)
                    cubicTo(w * 0.68f, h * 0.20f, w * 0.38f, h * 0.20f, w * 0.33f, h * 0.38f)
                    cubicTo(w * 0.14f, h * 0.40f, w * 0.14f, h * 0.66f, w * 0.28f, h * 0.66f)
                    close()
                }
                drawPath(cloud, color = accent.copy(alpha = 0.20f))
                drawPath(cloud, color = bright, style = thinStroke)
                drawLine(accent, Offset(w * 0.44f, h * 0.74f), Offset(w * 0.44f, h * 0.86f), stroke.width, StrokeCap.Round)
                drawLine(successColor, Offset(w * 0.58f, h * 0.74f), Offset(w * 0.58f, h * 0.86f), stroke.width, StrokeCap.Round)
            }

            RrIconKind.ACCOUNT_SHIELD -> {
                val shield = shieldPath(w, h)
                drawPath(shield, color = accent.copy(alpha = 0.20f))
                drawPath(shield, color = accent, style = thinStroke)
                val chk = Path().apply {
                    moveTo(w * 0.36f, h * 0.49f)
                    lineTo(w * 0.46f, h * 0.59f)
                    lineTo(w * 0.65f, h * 0.39f)
                }
                drawPath(chk, color = bright, style = stroke)
            }

            RrIconKind.SUPPORT_GUIDE -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                drawCircle(color = accent, radius = w * 0.34f, center = c, style = thinStroke)
                drawCircle(color = bright, radius = w * 0.15f, center = c, style = thinStroke)
                drawLine(accent, Offset(w * 0.50f, h * 0.16f), Offset(w * 0.50f, h * 0.35f), thinStroke.width, StrokeCap.Round)
                drawLine(accent, Offset(w * 0.50f, h * 0.65f), Offset(w * 0.50f, h * 0.84f), thinStroke.width, StrokeCap.Round)
                drawLine(accent, Offset(w * 0.16f, h * 0.50f), Offset(w * 0.35f, h * 0.50f), thinStroke.width, StrokeCap.Round)
                drawLine(accent, Offset(w * 0.65f, h * 0.50f), Offset(w * 0.84f, h * 0.50f), thinStroke.width, StrokeCap.Round)
            }

            RrIconKind.SETTINGS_GEAR -> {
                drawLine(bright, Offset(w * 0.20f, h * 0.34f), Offset(w * 0.80f, h * 0.34f), thinStroke.width, StrokeCap.Round)
                drawLine(bright, Offset(w * 0.20f, h * 0.66f), Offset(w * 0.80f, h * 0.66f), thinStroke.width, StrokeCap.Round)
                drawCircle(color = accent, radius = w * 0.095f, center = Offset(w * 0.38f, h * 0.34f))
                drawCircle(color = infoColor, radius = w * 0.095f, center = Offset(w * 0.64f, h * 0.66f))
            }

            RrIconKind.WEB_CONSOLE -> {
                val c = Offset(w * 0.50f, h * 0.50f)
                drawCircle(color = accent.copy(alpha = 0.16f), radius = w * 0.35f, center = c)
                drawCircle(color = bright, radius = w * 0.35f, center = c, style = thinStroke)
                drawLine(accent, Offset(w * 0.16f, h * 0.50f), Offset(w * 0.84f, h * 0.50f), thinStroke.width, StrokeCap.Round)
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
