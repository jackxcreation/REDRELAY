package com.redrelay.android.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.unit.dp

/**
 * Modern Material 3 Expressive geometry tokens matched to RedRelay Web Liquid Glass.
 */
val RedRelayExpressiveShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(18.dp),
    extraLarge = RoundedCornerShape(24.dp)
)

@Composable
fun RedRelayTheme(
    darkTheme: Boolean = true,
    content: @Composable () -> Unit
) {
    val palette = if (darkTheme) DarkRedRelayPalette else LightRedRelayPalette
    val colorScheme = remember(darkTheme) {
        if (darkTheme) darkM3ColorScheme(palette) else lightM3ColorScheme(palette)
    }
    val typography = remember(darkTheme) { redRelayTypography(palette) }

    CompositionLocalProvider(LocalRedRelayPalette provides palette) {
        MaterialTheme(
            colorScheme = colorScheme,
            typography = typography,
            shapes = RedRelayExpressiveShapes,
            content = content
        )
    }
}
