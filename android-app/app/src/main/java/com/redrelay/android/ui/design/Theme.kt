package com.redrelay.android.ui.design

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.ui.theme.DarkRedRelayPalette
import com.redrelay.android.ui.theme.LocalRedRelayPalette
import com.redrelay.android.ui.theme.RedRelayExpressiveShapes
import com.redrelay.android.ui.theme.RedRelayTheme

/**
 * Theme-reactive RedRelay Liquid Glass token facade delegating to
 * [com.redrelay.android.ui.theme.LocalRedRelayPalette] (exact parity with redrelay-v5.css & redrelay-glass.css).
 */
object RrColors {
    object Static {
        val BgRoot: Color = DarkRedRelayPalette.bgRoot
        val BgCanvas: Color = DarkRedRelayPalette.bgCanvas
        val GlassBg: Color = DarkRedRelayPalette.glassBg
        val GlassElevated: Color = DarkRedRelayPalette.glassElevated
        val GlassBorder: Color = DarkRedRelayPalette.glassBorder
        val GlassSpecularTop: Color = DarkRedRelayPalette.glassSpecularTop
        val Crimson: Color = DarkRedRelayPalette.crimson
        val Success: Color = DarkRedRelayPalette.success
        val Info: Color = DarkRedRelayPalette.info
        val Warning: Color = DarkRedRelayPalette.warning
        val Danger: Color = DarkRedRelayPalette.danger
        val Purple: Color = DarkRedRelayPalette.purple
        val TextTertiary: Color = DarkRedRelayPalette.textTertiary
    }

    val BgRoot: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.bgRoot
    val BgCanvas: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.bgCanvas
    val SurfaceInset: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.surfaceInset
    val SurfacePrimary: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.surfacePrimary
    val SurfaceSecondary: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.surfaceSecondary
    val SurfaceElevated: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.surfaceElevated
    val SurfaceSolid: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.surfaceSolid

    val GlassBg: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassBg
    val GlassElevated: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassElevated
    val GlassBorder: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassBorder
    val GlassSpecularTop: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassSpecularTop
    val GlassCardTop: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassCardTop
    val GlassCardBottom: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassCardBottom
    val GlassElevatedTop: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassElevatedTop
    val GlassElevatedBottom: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.glassElevatedBottom

    val Crimson: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimson
    val CrimsonPressed: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimsonPressed
    val CrimsonBright: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimsonBright
    val CrimsonDeep: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimsonDeep
    val CrimsonGradientEnd: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimsonGradientEnd
    val CrimsonDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.crimsonDim

    val Success: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.success
    val SuccessDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.successDim
    val Info: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.info
    val InfoDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.infoDim
    val Warning: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.warning
    val WarningDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.warningDim
    val Danger: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.danger
    val DangerDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.dangerDim
    val Purple: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.purple
    val PurpleDim: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.purpleDim

    val TextPrimary: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.textPrimary
    val TextSecondary: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.textSecondary
    val TextTertiary: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.textTertiary

    val Border: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.border
    val BorderSubtle: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.borderSubtle
    val BorderStrong: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.borderStrong
    val Divider: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.divider
    val SpecularEdge: Color @Composable @ReadOnlyComposable get() = LocalRedRelayPalette.current.specularEdge

    @Composable
    fun glassCardBrush(): Brush = Brush.verticalGradient(
        colors = listOf(GlassCardTop, GlassCardBottom)
    )

    @Composable
    fun glassElevatedBrush(): Brush = Brush.verticalGradient(
        colors = listOf(GlassElevatedTop, GlassElevatedBottom)
    )

    @Composable
    fun crimsonCtaBrush(): Brush = Brush.horizontalGradient(
        colors = listOf(Crimson, CrimsonGradientEnd)
    )

    @Composable
    fun topRimAccentBrush(): Brush = Brush.horizontalGradient(
        colors = listOf(
            Color.Transparent,
            Crimson.copy(alpha = 0.55f),
            GlassSpecularTop,
            Info.copy(alpha = 0.55f),
            Color.Transparent
        )
    )
}

/** Strict 8dp alignment grid tokens. */
object RrSpacing {
    val xs = 4.dp
    val sm = 8.dp
    val md = 12.dp
    val lg = 16.dp
    val section = 16.dp
    val major = 24.dp
    val xl = 24.dp
    val xxl = 32.dp
}

val RrShapes = RedRelayExpressiveShapes

@Composable
fun RedRelayDesignTheme(
    darkTheme: Boolean = true,
    adaptiveProfile: AdaptiveNodeProfile? = null,
    content: @Composable () -> Unit
) {
    val forceReduced = adaptiveProfile?.enableAnimations == false
    CompositionLocalProvider(LocalAdaptiveProfile provides adaptiveProfile) {
        ProvideReducedMotion(forceReducedMotion = forceReduced) {
            RedRelayTheme(darkTheme = darkTheme) {
                AppControlHostOverlay(content = content)
            }
        }
    }
}
