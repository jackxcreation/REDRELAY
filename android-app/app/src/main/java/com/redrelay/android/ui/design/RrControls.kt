package com.redrelay.android.ui.design

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowDropDown
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.unit.IntOffset
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

enum class RrActionState {
    IDLE, LOADING, SUCCESS, FAILURE, DISABLED
}

@Composable
fun RRButtonPrimary(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    actionState: RrActionState = RrActionState.IDLE,
    loading: Boolean = false,
    enabled: Boolean = true,
    containerColor: Color = RrColors.Crimson,
    icon: ImageVector? = null
) {
    val effectiveState = when {
        actionState != RrActionState.IDLE -> actionState
        !enabled -> RrActionState.DISABLED
        loading -> RrActionState.LOADING
        else -> RrActionState.IDLE
    }
    val interactive = effectiveState == RrActionState.IDLE || effectiveState == RrActionState.SUCCESS || effectiveState == RrActionState.FAILURE
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val reducedMotion = rememberReducedMotion()
    val haptic = LocalHapticFeedback.current

    val scale by animateFloatAsState(
        targetValue = if (interactive && pressed) RrMotionTokens.PressScale else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "btnPrimaryScale"
    )
    val targetBg = when (effectiveState) {
        RrActionState.DISABLED -> RrColors.SurfaceElevated
        RrActionState.SUCCESS -> RrColors.Success
        RrActionState.FAILURE -> RrColors.Danger
        else -> if (pressed) RrColors.CrimsonPressed.takeIf { containerColor == RrColors.Crimson } ?: lerp(containerColor, Color.Black, 0.16f) else containerColor
    }
    val bgColor by animateColorAsState(
        targetValue = targetBg,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "btnPrimaryBg"
    )
    val gradientEndColor = when {
        effectiveState == RrActionState.DISABLED -> RrColors.SurfaceSecondary
        containerColor == RrColors.Crimson && effectiveState == RrActionState.IDLE -> RrColors.CrimsonGradientEnd
        else -> lerp(bgColor, Color.Black, 0.22f)
    }
    val ctaBrush = Brush.horizontalGradient(listOf(bgColor, gradientEndColor))
    val specularTop = RrColors.GlassSpecularTop
    val fgColor = when {
        effectiveState == RrActionState.DISABLED -> RrColors.TextTertiary
        bgColor.luminance() > 0.40f -> Color(0xFF090C12)
        else -> Color.White
    }

    Button(
        onClick = {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            onClick()
        },
        enabled = interactive,
        interactionSource = interaction,
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .heightIn(min = 48.dp)
            .clip(CircleShape)
            .background(ctaBrush)
            .border(
                width = 1.dp,
                color = if (effectiveState == RrActionState.DISABLED) RrColors.GlassBorder else Color(0x2EFFFFFF),
                shape = CircleShape
            )
            .drawWithContent {
                drawContent()
                if (effectiveState != RrActionState.DISABLED) {
                    val inset = 16.dp.toPx().coerceAtMost(size.width * 0.25f)
                    drawLine(
                        brush = Brush.horizontalGradient(listOf(Color.Transparent, specularTop, Color.Transparent)),
                        start = Offset(inset, 0.8.dp.toPx()),
                        end = Offset(size.width - inset, 0.8.dp.toPx()),
                        strokeWidth = 1.dp.toPx()
                    )
                }
            },
        shape = CircleShape,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = Color.Transparent,
            contentColor = fgColor,
            disabledContainerColor = Color.Transparent,
            disabledContentColor = RrColors.TextTertiary
        )
    ) {
        AnimatedContent(
            targetState = effectiveState,
            transitionSpec = {
                if (reducedMotion) {
                    fadeIn(snap()) togetherWith fadeOut(snap())
                } else {
                    (fadeIn(RrMotionTokens.snappySpring()) +
                        scaleIn(RrMotionTokens.bouncySpring(), initialScale = 0.82f)) togetherWith
                        (fadeOut(RrMotionTokens.snappySpring()) +
                            scaleOut(RrMotionTokens.snappySpring(), targetScale = 0.82f))
                }
            },
            label = "btnContent"
        ) { state ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)
            ) {
                when (state) {
                    RrActionState.LOADING -> CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = fgColor)
                    RrActionState.SUCCESS -> Icon(Icons.Outlined.Check, contentDescription = null, tint = fgColor, modifier = Modifier.size(16.dp))
                    RrActionState.FAILURE -> Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = fgColor, modifier = Modifier.size(16.dp))
                    else -> if (icon != null) Icon(icon, contentDescription = null, tint = fgColor, modifier = Modifier.size(16.dp))
                }
                Text(
                    text = text,
                    style = MaterialTheme.typography.labelLarge,
                    color = fgColor,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
            }
        }
    }
}

/**
 * Secondary button. Mirrors the primary button's action-state morph
 * (loading spinner, success check, failure icon) in outline form: border
 * and content cross-fade to Success/Danger while the icon scales in.
 * Existing call sites keep working; pass actionState to opt in.
 */
@Composable
fun RRButtonSecondary(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    contentColor: Color = RrColors.TextPrimary,
    icon: ImageVector? = null,
    actionState: RrActionState = RrActionState.IDLE,
    loading: Boolean = false
) {
    val effectiveState = when {
        actionState != RrActionState.IDLE -> actionState
        !enabled -> RrActionState.DISABLED
        loading -> RrActionState.LOADING
        else -> RrActionState.IDLE
    }
    val interactive = effectiveState == RrActionState.IDLE ||
        effectiveState == RrActionState.SUCCESS || effectiveState == RrActionState.FAILURE
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val reducedMotion = rememberReducedMotion()
    val scale by animateFloatAsState(
        targetValue = if (interactive && pressed) RrMotionTokens.PressScale else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "btnSecScale"
    )
    val stateColor = when (effectiveState) {
        RrActionState.SUCCESS -> RrColors.Success
        RrActionState.FAILURE -> RrColors.Danger
        RrActionState.DISABLED -> RrColors.TextTertiary
        else -> contentColor
    }
    val animContent by animateColorAsState(
        targetValue = stateColor,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "btnSecContent"
    )
    val animBorder by animateColorAsState(
        targetValue = when (effectiveState) {
            RrActionState.SUCCESS -> RrColors.Success.copy(alpha = 0.72f)
            RrActionState.FAILURE -> RrColors.Danger.copy(alpha = 0.72f)
            RrActionState.DISABLED -> RrColors.Divider
            else -> if (pressed) RrColors.BorderStrong else RrColors.GlassBorder
        },
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "btnSecBorder"
    )
    val animContainer by animateColorAsState(
        targetValue = when (effectiveState) {
            RrActionState.SUCCESS -> RrColors.SuccessDim
            RrActionState.FAILURE -> RrColors.DangerDim
            else -> if (pressed) RrColors.GlassElevated else RrColors.GlassBg
        },
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "btnSecContainer"
    )
    val glassSpecular = RrColors.GlassSpecularTop
    OutlinedButton(
        onClick = onClick,
        enabled = interactive,
        interactionSource = interaction,
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .heightIn(min = 48.dp)
            .clip(CircleShape)
            .background(Brush.verticalGradient(listOf(animContainer, RrColors.SurfaceInset.copy(alpha = 0.90f))))
            .drawWithContent {
                drawContent()
                val inset = 14.dp.toPx().coerceAtMost(size.width * 0.25f)
                drawLine(
                    brush = Brush.horizontalGradient(listOf(Color.Transparent, glassSpecular, Color.Transparent)),
                    start = Offset(inset, 0.8.dp.toPx()),
                    end = Offset(size.width - inset, 0.8.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            },
        shape = CircleShape,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
        border = BorderStroke(1.dp, animBorder),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = Color.Transparent,
            contentColor = animContent,
            disabledContainerColor = Color.Transparent,
            disabledContentColor = animContent
        )
    ) {
        AnimatedContent(
            targetState = effectiveState,
            transitionSpec = {
                if (reducedMotion) {
                    fadeIn(snap()) togetherWith fadeOut(snap())
                } else {
                    (fadeIn(RrMotionTokens.snappySpring()) +
                        scaleIn(RrMotionTokens.bouncySpring(), initialScale = 0.82f)) togetherWith
                        (fadeOut(RrMotionTokens.snappySpring()) +
                            scaleOut(RrMotionTokens.snappySpring(), targetScale = 0.82f))
                }
            },
            label = "btnSecContentSwap"
        ) { state ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)
            ) {
                when (state) {
                    RrActionState.LOADING -> CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = animContent)
                    RrActionState.SUCCESS -> Icon(Icons.Outlined.Check, contentDescription = null, tint = animContent, modifier = Modifier.size(16.dp))
                    RrActionState.FAILURE -> Icon(Icons.Outlined.ErrorOutline, contentDescription = null, tint = animContent, modifier = Modifier.size(16.dp))
                    else -> if (icon != null) Icon(icon, contentDescription = null, tint = animContent, modifier = Modifier.size(16.dp))
                }
                Text(
                    text = text,
                    style = MaterialTheme.typography.labelLarge,
                    color = animContent,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
            }
        }
    }
}

@Composable
fun RRIconButton(
    icon: ImageVector,
    contentDescription: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = RrColors.TextSecondary,
    enabled: Boolean = true
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val reducedMotion = rememberReducedMotion()
    val scale by animateFloatAsState(
        targetValue = if (enabled && pressed) 0.90f else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "iconBtnScale"
    )
    val animTint by animateColorAsState(
        targetValue = if (enabled) tint else RrColors.TextTertiary,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "iconBtnTint"
    )
    val haptic = LocalHapticFeedback.current
    IconButton(
        onClick = {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            onClick()
        },
        enabled = enabled,
        interactionSource = interaction,
        modifier = modifier.size(48.dp)
    ) {
        Icon(
            icon,
            contentDescription = contentDescription,
            tint = animTint,
            modifier = Modifier
                .size(20.dp)
                .graphicsLayer { scaleX = scale; scaleY = scale }
        )
    }
}

@Composable
fun RRTextInput(
    value: String,
    onValueChange: (String) -> Unit,
    label: String,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    singleLine: Boolean = true,
    isError: Boolean = false,
    supportingText: String? = null,
    enabled: Boolean = true,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier.fillMaxWidth(),
        enabled = enabled,
        singleLine = singleLine,
        isError = isError,
        label = { Text(label) },
        placeholder = if (placeholder.isNotEmpty()) ({ Text(placeholder, color = RrColors.TextTertiary) }) else null,
        supportingText = if (!supportingText.isNullOrBlank()) ({ Text(supportingText) }) else null,
        visualTransformation = visualTransformation,
        leadingIcon = leadingIcon,
        trailingIcon = trailingIcon,
        shape = RrShapes.small,
        colors = OutlinedTextFieldDefaults.colors(
            focusedContainerColor = RrColors.SurfacePrimary,
            unfocusedContainerColor = RrColors.SurfaceInset,
            disabledContainerColor = RrColors.SurfaceInset,
            focusedBorderColor = RrColors.Crimson,
            unfocusedBorderColor = RrColors.GlassBorder,
            errorBorderColor = RrColors.Danger,
            focusedLeadingIconColor = RrColors.Crimson,
            unfocusedLeadingIconColor = RrColors.TextSecondary,
            focusedLabelColor = RrColors.Info,
            unfocusedLabelColor = RrColors.TextSecondary,
            focusedTextColor = RrColors.TextPrimary,
            unfocusedTextColor = RrColors.TextPrimary
        )
    )
}

@Composable
fun RRSearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier
) {
    OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        modifier = modifier.fillMaxWidth(),
        singleLine = true,
        shape = CircleShape,
        leadingIcon = { Icon(Icons.Outlined.Search, contentDescription = null, tint = RrColors.TextSecondary) },
        trailingIcon = {
            if (query.isNotEmpty()) {
                IconButton(onClick = { onQueryChange("") }) {
                    Icon(Icons.Outlined.Close, contentDescription = "Clear search", tint = RrColors.TextSecondary)
                }
            }
        },
        placeholder = { Text(placeholder, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextTertiary) },
        colors = OutlinedTextFieldDefaults.colors(
            focusedContainerColor = RrColors.SurfacePrimary,
            unfocusedContainerColor = RrColors.SurfaceInset,
            focusedBorderColor = RrColors.Info,
            unfocusedBorderColor = RrColors.GlassBorder,
            focusedTextColor = RrColors.TextPrimary,
            unfocusedTextColor = RrColors.TextPrimary
        )
    )
}

@Composable
fun RRToggle(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    enabled: Boolean = true
) {
    val haptic = LocalHapticFeedback.current
    Switch(
        checked = checked,
        onCheckedChange = { next ->
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            onCheckedChange(next)
        },
        enabled = enabled,
        colors = SwitchDefaults.colors(
            checkedThumbColor = Color.White,
            checkedTrackColor = RrColors.Success,
            uncheckedThumbColor = RrColors.TextSecondary,
            uncheckedTrackColor = RrColors.SurfaceElevated,
            uncheckedBorderColor = RrColors.Border
        )
    )
}

@Composable
fun RRCheckbox(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    enabled: Boolean = true,
    modifier: Modifier = Modifier
) {
    Checkbox(
        checked = checked,
        onCheckedChange = onCheckedChange,
        modifier = modifier,
        enabled = enabled,
        colors = CheckboxDefaults.colors(
            checkedColor = RrColors.Crimson,
            uncheckedColor = RrColors.TextSecondary,
            checkmarkColor = Color.White
        )
    )
}

@Composable
fun <T> RRSegmentedControl(
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val selIdx = options.indexOfFirst { it.first == selected }.coerceAtLeast(0)

    val specularTop = RrColors.GlassSpecularTop
    BoxWithConstraints(
        modifier = modifier
            .fillMaxWidth()
            .clip(CircleShape)
            .background(RrColors.SurfaceInset.copy(alpha = 0.90f))
            .border(1.dp, RrColors.GlassBorder, CircleShape)
            .padding(4.dp)
    ) {
        val segWidth = maxWidth / options.size.coerceAtLeast(1)
        val indicatorOffset by animateDpAsState(
            targetValue = segWidth * selIdx,
            animationSpec = RrMotionTokens.dpSpring(reducedMotion),
            label = "segControlOffset"
        )
        Box(
            modifier = Modifier
                .offset { IntOffset(indicatorOffset.roundToPx(), 0) }
                .width(segWidth)
                .height(48.dp)
                .clip(CircleShape)
                .background(RrColors.glassElevatedBrush())
                .border(1.dp, RrColors.Crimson.copy(alpha = 0.45f), CircleShape)
                .drawWithContent {
                    drawContent()
                    val inset = 12.dp.toPx().coerceAtMost(size.width * 0.25f)
                    drawLine(
                        brush = Brush.horizontalGradient(listOf(Color.Transparent, specularTop, Color.Transparent)),
                        start = Offset(inset, 0.8.dp.toPx()),
                        end = Offset(size.width - inset, 0.8.dp.toPx()),
                        strokeWidth = 1.dp.toPx()
                    )
                }
        )
        Row(
            modifier = Modifier.fillMaxWidth().height(48.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            options.forEach { (id, label) ->
                val isSel = id == selected
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Tab
                        ) { onSelect(id) }
                        .padding(horizontal = 8.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Normal,
                        color = if (isSel) RrColors.TextPrimary else RrColors.TextSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
fun <T> RRDropdown(
    label: String,
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    var expanded by remember { mutableStateOf(false) }
    val selectedText = options.firstOrNull { it.first == selected }?.second ?: ""

    Box(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RrShapes.small)
                .background(RrColors.SurfaceInset)
                .border(1.dp, RrColors.GlassBorder, RrShapes.small)
                .clickable(role = Role.DropdownList) { expanded = true }
                .padding(horizontal = 12.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.labelSmall, color = RrColors.TextTertiary)
                Text(selectedText, style = MaterialTheme.typography.titleSmall, color = RrColors.TextPrimary, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Icon(Icons.Outlined.ArrowDropDown, contentDescription = "Expand $label", tint = RrColors.TextSecondary)
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            containerColor = RrColors.GlassElevated
        ) {
            options.forEach { (id, text) ->
                DropdownMenuItem(
                    text = {
                        Text(
                            text,
                            color = if (id == selected) RrColors.Info else RrColors.TextPrimary,
                            fontWeight = if (id == selected) FontWeight.SemiBold else FontWeight.Normal
                        )
                    },
                    onClick = {
                        expanded = false
                        onSelect(id)
                    }
                )
            }
        }
    }
}

@Composable
fun RRSlider(
    title: String,
    value: Float,
    valueLabel: String,
    range: ClosedFloatingPointRange<Float>,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier
) {
    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                title,
                style = MaterialTheme.typography.bodyMedium,
                color = RrColors.TextPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Text(valueLabel, style = MaterialTheme.typography.labelMedium, color = RrColors.Info, maxLines = 1)
        }
        Slider(
            value = value,
            onValueChange = onValueChange,
            valueRange = range,
            colors = SliderDefaults.colors(
                thumbColor = RrColors.Crimson,
                activeTrackColor = RrColors.Crimson,
                inactiveTrackColor = RrColors.SurfaceElevated
            )
        )
    }
}

@Composable
fun RRChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    accent: Color = RrColors.Info,
    enabled: Boolean = true,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (enabled && pressed) RrMotionTokens.PressScale else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "chipScale"
    )
    val bg by animateColorAsState(
        targetValue = when {
            !enabled -> RrColors.SurfaceInset
            selected -> accent.copy(alpha = 0.18f)
            else -> RrColors.GlassBg
        },
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "chipBg"
    )
    val border by animateColorAsState(
        targetValue = when {
            !enabled -> RrColors.Divider
            selected -> accent.copy(alpha = 0.72f)
            else -> RrColors.GlassBorder
        },
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "chipBorder"
    )
    val fg = when {
        !enabled -> RrColors.TextTertiary
        selected -> accent
        else -> RrColors.TextSecondary
    }
    val specularTop = RrColors.GlassSpecularTop
    Box(
        modifier = modifier
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .clip(CircleShape)
            .background(Brush.verticalGradient(listOf(bg, if (selected) accent.copy(alpha = 0.08f) else RrColors.SurfaceInset.copy(alpha = 0.85f))))
            .border(1.dp, border, CircleShape)
            .drawWithContent {
                drawContent()
                val inset = 12.dp.toPx().coerceAtMost(size.width * 0.25f)
                drawLine(
                    brush = Brush.horizontalGradient(listOf(Color.Transparent, if (selected) accent.copy(alpha = 0.6f) else specularTop, Color.Transparent)),
                    start = Offset(inset, 0.75.dp.toPx()),
                    end = Offset(size.width - inset, 0.75.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = fg,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis
        )
    }
}

@Immutable
data class FilterChipOption<T>(
    val id: T,
    val label: String,
    val accent: Color = RrColors.Static.Info,
    val enabled: Boolean = true
)

@Composable
fun <T> RRFilterBar(
    options: List<FilterChipOption<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    LazyRow(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        items(options, key = { it.label }) { opt ->
            RRChip(
                label = opt.label,
                selected = opt.id == selected,
                accent = opt.accent,
                enabled = opt.enabled,
                onClick = { onSelect(opt.id) }
            )
        }
    }
}
