package com.redrelay.android.ui.design

import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

object RrMotionTokens {
    const val PressDurationMs = 120
    const val IconStateMs = 160
    const val ContentSwapMs = 180
    const val ScreenTransitionMs = 240
    const val ExpandCollapseMs = 260
    const val BottomSheetMs = 300
    const val RevealMs = 420
    const val StaggerStepMs = 36
    const val PressScale = 0.96f

    fun pressSpring(reduced: Boolean = false): FiniteAnimationSpec<Float> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMedium)

    fun bouncySpring(reduced: Boolean = false): FiniteAnimationSpec<Float> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessLow)

    fun snappySpring(reduced: Boolean = false): FiniteAnimationSpec<Float> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)

    fun dpSpring(reduced: Boolean = false): FiniteAnimationSpec<Dp> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMedium)

    fun intOffsetSpring(reduced: Boolean = false): FiniteAnimationSpec<IntOffset> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)

    fun colorSpring(reduced: Boolean = false): FiniteAnimationSpec<Color> =
        if (reduced) snap() else spring(stiffness = Spring.StiffnessMediumLow)

    fun sizeSpring(reduced: Boolean = false): FiniteAnimationSpec<IntSize> =
        if (reduced) snap() else spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)
}

/**
 * Observes Android's ANIMATOR_DURATION_SCALE live so reduced-motion accessibility is honored immediately.
 */
@Composable
fun rememberReducedMotion(): Boolean {
    val context = LocalContext.current
    fun readScale(): Boolean = runCatching {
        Settings.Global.getFloat(
            context.contentResolver,
            Settings.Global.ANIMATOR_DURATION_SCALE,
            1f
        ) == 0f
    }.getOrDefault(false)

    var reduced by remember(context) { mutableStateOf(readScale()) }

    DisposableEffect(context) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reduced = readScale()
            }
        }
        runCatching {
            context.contentResolver.registerContentObserver(
                Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE),
                false,
                observer
            )
        }
        onDispose {
            runCatching { context.contentResolver.unregisterContentObserver(observer) }
        }
    }
    return reduced
}

/**
 * Liquid Glass volumetric 3-orb radial aura on #05070D obsidian canvas (mirrors redrelay-glass.css).
 * Rendered GPU-cheap as a single static radial wash (zero continuous full-screen redraw loops)
 * and gracefully softens further under Reduced Motion.
 */
@Composable
fun RedRelayAtmosphericBackdrop(
    modifier: Modifier = Modifier,
    topAccent: Color = RrColors.Crimson,
    showSubtleTopWash: Boolean = true,
    content: @Composable BoxScope.() -> Unit
) {
    val reducedMotion = rememberReducedMotion()
    val cyanAccent = RrColors.Info
    val purpleAccent = RrColors.Purple
    val bgColor = RrColors.BgRoot

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(bgColor)
    ) {
        if (showSubtleTopWash) {
            val scaleFactor = if (reducedMotion) 0.7f else 1f
            Canvas(modifier = Modifier.fillMaxSize()) {
                val w = size.width
                val h = size.height

                // Orb 1: Top-left Crimson glow (#FF405E ~14% alpha)
                val r1 = w * 0.85f
                val c1 = Offset(w * 0.10f, h * 0.04f)
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(topAccent.copy(alpha = 0.14f * scaleFactor), Color.Transparent),
                        center = c1,
                        radius = r1
                    ),
                    center = c1,
                    radius = r1
                )

                // Orb 2: Top-right Telemetry Cyan glow (#38BDF8 ~12% alpha)
                val r2 = w * 0.80f
                val c2 = Offset(w * 0.92f, h * 0.10f)
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(cyanAccent.copy(alpha = 0.12f * scaleFactor), Color.Transparent),
                        center = c2,
                        radius = r2
                    ),
                    center = c2,
                    radius = r2
                )

                // Orb 3: Bottom-center Purple glow (#A78BFA ~10% alpha)
                val r3 = w * 0.85f
                val c3 = Offset(w * 0.48f, h * 0.94f)
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(purpleAccent.copy(alpha = 0.10f * scaleFactor), Color.Transparent),
                        center = c3,
                        radius = r3
                    ),
                    center = c3,
                    radius = r3
                )
            }
        }
        content()
    }
}

/**
 * Crisp 3-tier isometric vector brand mark without distracting continuous hover/pulse when static.
 */
@Composable
fun RedRelayLogoMark(
    modifier: Modifier = Modifier,
    size: Dp = 44.dp,
    expandProgress: Float = 1f,
    coreColor: Color = RrColors.Success
) {
    val crimson = RrColors.Crimson
    val crimsonBright = RrColors.CrimsonBright
    Canvas(modifier = modifier.size(size)) {
        val w = this.size.width
        val h = this.size.height
        val cx = w * 0.5f
        val halfW = w * 0.37f
        val tierH = h * 0.155f
        val spread = h * 0.135f * expandProgress.coerceIn(0f, 1.1f)
        val baseCenterY = h * 0.52f

        fun drawTier(centerY: Float, fill: Brush, strokeColor: Color) {
            val path = Path().apply {
                moveTo(cx, centerY - tierH)
                lineTo(cx + halfW, centerY)
                lineTo(cx, centerY + tierH)
                lineTo(cx - halfW, centerY)
                close()
            }
            drawPath(path = path, brush = fill)
            drawPath(
                path = path,
                color = strokeColor,
                style = Stroke(width = (w * 0.024f).coerceAtLeast(1.3f), cap = StrokeCap.Round)
            )
        }

        drawTier(
            centerY = baseCenterY + spread,
            fill = Brush.linearGradient(listOf(Color(0xFF6B102B), Color(0xFF911336))),
            strokeColor = crimson.copy(alpha = 0.75f)
        )
        drawTier(
            centerY = baseCenterY,
            fill = Brush.linearGradient(listOf(Color(0xFFBE1440), Color(0xFFD91E48))),
            strokeColor = Color(0xFFFB7185)
        )
        drawTier(
            centerY = baseCenterY - spread,
            fill = Brush.linearGradient(listOf(crimsonBright, crimson)),
            strokeColor = Color(0xFFFFD5DC)
        )

        val orbCenter = Offset(cx, baseCenterY - spread)
        val orbR = (w * 0.062f)
        drawCircle(color = coreColor, radius = orbR, center = orbCenter)
    }
}

/**
 * Controlled, concise launch sequence (< 1s choreography) with immediate tap-to-continue
 * once session verification finishes and zero perpetual animations.
 */
@Composable
fun RedRelayOpeningSequence(
    authChecking: Boolean,
    hubHealthy: Boolean?,
    hubVersion: String,
    onCompleted: () -> Unit
) {
    val reducedMotion = rememberReducedMotion()
    val expandAnim = remember { Animatable(if (reducedMotion) 1f else 0f) }
    val titleAlpha = remember { Animatable(if (reducedMotion) 1f else 0f) }
    val titleOffset = remember { Animatable(if (reducedMotion) 0f else 14f) }
    val sweepAnim = remember { Animatable(if (reducedMotion) 1f else 0f) }
    var minDone by remember { mutableStateOf(false) }

    LaunchedEffect(reducedMotion) {
        if (reducedMotion) {
            delay(180)
            minDone = true
            return@LaunchedEffect
        }
        launch {
            expandAnim.animateTo(
                targetValue = 1f,
                animationSpec = spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessLow)
            )
        }
        launch {
            delay(90)
            titleAlpha.animateTo(1f, spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow))
        }
        launch {
            delay(90)
            titleOffset.animateTo(0f, spring(dampingRatio = Spring.DampingRatioMediumBouncy, stiffness = Spring.StiffnessMediumLow))
        }
        launch {
            delay(150)
            sweepAnim.animateTo(1f, spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessLow))
        }
        delay(820)
        minDone = true
    }

    LaunchedEffect(minDone, authChecking) {
        if (minDone && !authChecking) {
            delay(90)
            onCompleted()
        }
    }

    RedRelayAtmosphericBackdrop(
        topAccent = RrColors.Crimson,
        showSubtleTopWash = true
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .clickable(
                    interactionSource = remember { MutableInteractionSource() },
                    indication = null,
                    enabled = !authChecking
                ) { onCompleted() },
            contentAlignment = Alignment.Center
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.padding(horizontal = 24.dp)
            ) {
                val ringDashColor = RrColors.BorderStrong.copy(alpha = 0.45f)
                Box(contentAlignment = Alignment.Center, modifier = Modifier.size(120.dp)) {
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        drawCircle(
                            color = ringDashColor,
                            radius = size.minDimension * 0.45f,
                            center = center,
                            style = Stroke(
                                width = 1.dp.toPx(),
                                pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 8f), 0f)
                            )
                        )
                    }
                    RedRelayLogoMark(
                        size = 84.dp,
                        expandProgress = expandAnim.value,
                        coreColor = when (hubHealthy) {
                            true -> RrColors.Success
                            false -> RrColors.Warning
                            null -> RrColors.Info
                        }
                    )
                }

                Spacer(Modifier.height(16.dp))

                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier.graphicsLayer {
                        alpha = titleAlpha.value
                        translationY = titleOffset.value
                    }
                ) {
                    Text(
                        text = "RedRelay",
                        style = MaterialTheme.typography.displaySmall,
                        color = RrColors.TextPrimary
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "Edge Redis Cloud & Fleet Control",
                        style = MaterialTheme.typography.bodyMedium,
                        color = RrColors.TextSecondary
                    )

                    Spacer(Modifier.height(24.dp))

                    Box(
                        modifier = Modifier
                            .width(168.dp)
                            .height(4.dp)
                            .clip(CircleShape)
                            .background(RrColors.SurfaceSecondary)
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth(sweepAnim.value.coerceIn(0.1f, 1f))
                                .height(4.dp)
                                .background(Brush.horizontalGradient(listOf(RrColors.Crimson, RrColors.Info)))
                        )
                    }

                    Spacer(Modifier.height(12.dp))

                    val statusText = when {
                        authChecking -> "Checking session..."
                        hubHealthy == true -> "Central Hub online (v$hubVersion)"
                        hubHealthy == false -> "Hub unreachable • Local mode ready"
                        else -> "Initializing"
                    }
                    val statusColor = when {
                        authChecking -> RrColors.Info
                        hubHealthy == true -> RrColors.Success
                        hubHealthy == false -> RrColors.Warning
                        else -> RrColors.TextSecondary
                    }
                    Text(
                        text = statusText,
                        style = MaterialTheme.typography.bodySmall,
                        color = statusColor
                    )
                }
            }

            if (!authChecking) {
                Text(
                    text = "Tap anywhere to continue",
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.TextTertiary,
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 36.dp)
                        .alpha(titleAlpha.value * 0.8f)
                )
            }
        }
    }
}

internal fun formatGaugeBackendLabel(running: Boolean, backendLabel: String): String {
    if (!running) return "OFFLINE"
    val clean = backendLabel.trim().lowercase()
    return when {
        clean.contains("native") -> "NATIVE C"
        clean.contains("kotlin") -> "KOTLIN"
        clean.isBlank() || clean == "stopped" -> "ACTIVE"
        else -> clean.uppercase().take(8)
    }
}

/**
 * State-driven radial arc gauge for the Local Android Edge Node supervisor.
 * Smoothly animates sweep when memory or running state changes — zero constant spinning.
 */
@Composable
fun LiveEngineArcGauge(
    running: Boolean,
    memoryUsedPct: Float,
    backendLabel: String,
    port: Int,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val targetFraction = if (running) (memoryUsedPct / 100f).coerceIn(0.10f, 1f) else 0f
    val animSweep by animateFloatAsState(
        targetValue = targetFraction,
        animationSpec = RrMotionTokens.bouncySpring(reducedMotion),
        label = "gaugeSweep"
    )
    val ringColor = if (running) RrColors.Success else RrColors.TextTertiary
    val trackColor = RrColors.BorderStrong.copy(alpha = 0.72f)
    val infoColor = RrColors.Info
    val textPrimary = RrColors.TextPrimary
    val displayBackend = formatGaugeBackendLabel(running, backendLabel)

    Box(modifier = modifier.size(108.dp), contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val strokeW = 7.dp.toPx()
            val pad = strokeW * 0.7f
            val arcSize = Size(size.width - pad * 2, size.height - pad * 2)

            drawArc(
                color = trackColor,
                startAngle = 135f,
                sweepAngle = 270f,
                useCenter = false,
                topLeft = Offset(pad, pad),
                size = arcSize,
                style = Stroke(width = strokeW, cap = StrokeCap.Round)
            )
            if (animSweep > 0.01f) {
                drawArc(
                    brush = Brush.sweepGradient(listOf(ringColor, infoColor, ringColor)),
                    startAngle = 135f,
                    sweepAngle = 270f * animSweep,
                    useCenter = false,
                    topLeft = Offset(pad, pad),
                    size = arcSize,
                    style = Stroke(width = strokeW, cap = StrokeCap.Round)
                )
                val angleRad = ((135f + 270f * animSweep) * PI / 180.0).toFloat()
                val r = arcSize.width * 0.5f
                val cx = size.width * 0.5f
                val cy = size.height * 0.5f
                drawCircle(
                    color = textPrimary,
                    radius = 3.dp.toPx(),
                    center = Offset(cx + r * cos(angleRad), cy + r * sin(angleRad))
                )
            }
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.padding(horizontal = 8.dp)
        ) {
            Text(
                text = if (running) "LIVE" else "IDLE",
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                color = if (running) RrColors.Success else RrColors.TextSecondary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Clip
            )
            Text(
                text = ":$port",
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                color = RrColors.TextSecondary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Clip
            )
            Text(
                text = displayBackend,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Medium,
                color = if (running) RrColors.Info else RrColors.TextTertiary,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

/**
 * Lightweight staggered entrance for key sections: fade + 10dp rise, delayed
 * [RrMotionTokens.StaggerStepMs] per index (capped at 6 steps). Layout is
 * reserved from the first frame (alpha/translation only), so cards never jump
 * the list height while revealing. Pass animate=false once a screen's first
 * load has played so scrolling back does not replay it. Skipped entirely
 * under Reduced Motion.
 */
@Composable
fun StaggeredEntrance(
    index: Int,
    modifier: Modifier = Modifier,
    animate: Boolean = true,
    content: @Composable () -> Unit
) {
    val reducedMotion = rememberReducedMotion()
    val play = animate && !reducedMotion
    val progress = remember { Animatable(if (play) 0f else 1f) }
    LaunchedEffect(play, index) {
        if (play) {
            delay(index.coerceIn(0, 6) * RrMotionTokens.StaggerStepMs.toLong())
            progress.animateTo(1f, RrMotionTokens.snappySpring())
        } else {
            progress.snapTo(1f)
        }
    }
    Box(
        modifier = modifier.graphicsLayer {
            alpha = progress.value
            translationY = (1f - progress.value) * 10.dp.toPx()
        }
    ) {
        content()
    }
}

/**
 * Bottom-sheet content stagger: same reveal as [StaggeredEntrance], offset by
 * one step so sheet rows settle in just after the sheet itself (BottomSheetMs
 * slide is owned by ModalBottomSheet). Index rows 0, 1, 2... top to bottom.
 */
@Composable
fun RrSheetStagger(
    index: Int,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit
) {
    StaggeredEntrance(index = index + 1, modifier = modifier, content = content)
}

/**
 * Appearance for fresh results (CLI output, doctor/analyze panels): whenever
 * [resultKey] changes, content fades in with an 8dp rise over
 * ExpandCollapseMs. First appearance animates too. Reduced Motion = instant.
 */
@Composable
fun RrResultReveal(
    resultKey: Any?,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit
) {
    val reducedMotion = rememberReducedMotion()
    val progress = remember { Animatable(if (reducedMotion) 1f else 0f) }
    LaunchedEffect(resultKey, reducedMotion) {
        if (reducedMotion) {
            progress.snapTo(1f)
        } else {
            progress.snapTo(0f)
            progress.animateTo(1f, RrMotionTokens.snappySpring())
        }
    }
    Box(
        modifier = modifier.graphicsLayer {
            alpha = progress.value
            translationY = (1f - progress.value) * 8.dp.toPx()
        }
    ) {
        content()
    }
}

/**
 * Status/label text morph: old text fades/slides out, new text fades/slides
 * in over ContentSwapMs (e.g. ONLINE -> OFFLINE, SYNCING -> CONNECTED).
 * Reduced Motion swaps instantly.
 */
@Composable
fun RrMorphText(
    text: String,
    style: TextStyle,
    color: Color,
    modifier: Modifier = Modifier,
    maxLines: Int = 1,
    fontFamily: FontFamily? = null,
    fontWeight: FontWeight? = null,
    overflow: TextOverflow = TextOverflow.Ellipsis
) {
    val reducedMotion = rememberReducedMotion()
    AnimatedContent(
        targetState = text,
        transitionSpec = {
            if (reducedMotion) {
                fadeIn(snap()) togetherWith fadeOut(snap())
            } else {
                (fadeIn(RrMotionTokens.snappySpring()) +
                    slideInVertically(RrMotionTokens.intOffsetSpring()) { it / 3 }) togetherWith
                    (fadeOut(RrMotionTokens.snappySpring()) +
                        slideOutVertically(RrMotionTokens.intOffsetSpring()) { -it / 3 })
            }
        },
        label = "rrMorphText",
        modifier = modifier
    ) { shown ->
        Text(
            text = shown,
            style = style,
            color = color,
            maxLines = maxLines,
            fontFamily = fontFamily,
            fontWeight = fontWeight,
            overflow = overflow
        )
    }
}

private data class RrCountParts(
    val prefix: String,
    val number: Float,
    val decimals: Int,
    val grouped: Boolean,
    val suffix: String
)

private val RrCountRegex = Regex("""^([^0-9-]*)(-?[0-9][0-9,]*(?:\.[0-9]+)?)(.*)$""", RegexOption.DOT_MATCHES_ALL)

private fun parseCountParts(value: String): RrCountParts? {
    val match = RrCountRegex.matchEntire(value.trim()) ?: return null
    val raw = match.groupValues[2]
    val number = raw.replace(",", "").toFloatOrNull() ?: return null
    val decimals = raw.substringAfter('.', "").length
    return RrCountParts(
        prefix = match.groupValues[1],
        number = number,
        decimals = decimals,
        grouped = raw.contains(','),
        suffix = match.groupValues[3]
    )
}

/**
 * Animated count-up for metric values: parses the leading number out of
 * strings like "128", "12.4 ms" or "512 MB", counts from the previously
 * shown value (0 on first load) to the new one over RevealMs, and keeps the
 * original prefix/suffix/decimal places. Non-numeric values ("--",
 * "Unavailable") pass through untouched. Reduced Motion = instant.
 */
@Composable
fun rememberAnimatedCountText(value: String): String {
    val reducedMotion = rememberReducedMotion()
    val parts = remember(value) { parseCountParts(value) }
    val target = parts?.number
    val animated = remember { Animatable(0f) }
    LaunchedEffect(target, reducedMotion) {
        if (target != null) {
            if (reducedMotion) {
                animated.snapTo(target)
            } else {
                animated.animateTo(
                    target,
                    spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessLow)
                )
            }
        }
    }
    if (parts == null) return value
    val shown = animated.value
    val formatted = when {
        parts.grouped && parts.decimals > 0 ->
            String.format(Locale.US, "%,.${parts.decimals}f", shown)
        parts.grouped ->
            String.format(Locale.US, "%,d", shown.toInt())
        else ->
            String.format(Locale.US, "%.${parts.decimals}f", shown)
    }
    return parts.prefix + formatted + parts.suffix
}
