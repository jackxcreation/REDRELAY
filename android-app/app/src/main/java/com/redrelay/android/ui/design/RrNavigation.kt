package com.redrelay.android.ui.design

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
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
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.NavigationDrawerItemDefaults
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.NavigationRailItemDefaults
import androidx.compose.material3.PermanentNavigationDrawer
import androidx.compose.material3.PermanentDrawerSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.animation.core.Animatable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Immutable
data class NavDestinationItem<T>(
    val id: T,
    val label: String,
    val icon: ImageVector,
    val iconKind: RrIconKind? = null
)

/**
 * Compact, tactile 5-destination bottom navigation bar with a clean sliding active pill indicator.
 */
@Composable
fun <T> RRBottomNavigation(
    items: List<NavDestinationItem<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    val haptic = LocalHapticFeedback.current
    val reducedMotion = rememberReducedMotion()
    val selIdx = items.indexOfFirst { it.id == selected }.coerceAtLeast(0)

    val barBg = RrColors.glassElevatedBrush()
    val topSpecular = RrColors.GlassBorder
    val crimsonFill = RrColors.CrimsonDim

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(barBg)
            .drawWithContent {
                drawContent()
                drawLine(
                    color = topSpecular,
                    start = Offset(0f, 0.5.dp.toPx()),
                    end = Offset(size.width, 0.5.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
    ) {
        Column(modifier = Modifier.fillMaxWidth().navigationBarsPadding()) {
            BoxWithConstraints(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(64.dp)
                    .padding(horizontal = 8.dp)
            ) {
                val itemWidth = maxWidth / items.size.coerceAtLeast(1)
                val indicatorOffset by animateDpAsState(
                    targetValue = itemWidth * selIdx,
                    animationSpec = RrMotionTokens.dpSpring(reducedMotion),
                    label = "bottomTabIndicator"
                )

                Box(
                    modifier = Modifier
                        .offset {
                            IntOffset(
                                x = (indicatorOffset + (itemWidth * 0.24f)).roundToPx(),
                                y = 0
                            )
                        }
                        .width(itemWidth * 0.52f)
                        .height(2.5.dp)
                        .clip(CircleShape)
                        .background(Brush.horizontalGradient(listOf(RrColors.CrimsonBright, RrColors.Info)))
                )

                Box(
                    modifier = Modifier
                        .offset {
                            IntOffset(
                                x = (indicatorOffset + (itemWidth * 0.16f)).roundToPx(),
                                y = 7.dp.roundToPx()
                            )
                        }
                        .width(itemWidth * 0.68f)
                        .height(32.dp)
                        .clip(CircleShape)
                        .background(
                            Brush.radialGradient(
                                listOf(RrColors.Crimson.copy(alpha = 0.36f), crimsonFill)
                            )
                        )
                        .border(1.dp, RrColors.Crimson.copy(alpha = 0.48f), CircleShape)
                )

                Row(
                    modifier = Modifier.fillMaxWidth().fillMaxHeight(),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    items.forEach { item ->
                        val isSel = item.id == selected
                        val iconScale by animateFloatAsState(
                            targetValue = if (isSel) 1.15f else 1f,
                            animationSpec = RrMotionTokens.bouncySpring(reducedMotion),
                            label = "navIconScale"
                        )
                        val iconLift by animateDpAsState(
                            targetValue = if (isSel) (-1.5).dp else 0.dp,
                            animationSpec = RrMotionTokens.dpSpring(reducedMotion),
                            label = "navIconLift"
                        )
                        val tint by animateColorAsState(
                            targetValue = if (isSel) RrColors.CrimsonBright else RrColors.TextSecondary,
                            animationSpec = RrMotionTokens.colorSpring(reducedMotion),
                            label = "navTint"
                        )
                        val textColor by animateColorAsState(
                            targetValue = if (isSel) RrColors.TextPrimary else RrColors.TextSecondary,
                            animationSpec = RrMotionTokens.colorSpring(reducedMotion),
                            label = "navText"
                        )
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .fillMaxHeight()
                                .clickable(
                                    interactionSource = remember { MutableInteractionSource() },
                                    indication = null,
                                    role = Role.Tab
                                ) {
                                    if (!isSel) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelect(item.id)
                                },
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center
                        ) {
                            Box(
                                modifier = Modifier
                                    .height(28.dp)
                                    .graphicsLayer {
                                        scaleX = iconScale
                                        scaleY = iconScale
                                        translationY = iconLift.toPx()
                                    },
                                contentAlignment = Alignment.Center
                            ) {
                                if (item.iconKind != null) {
                                    RrCustomIcon(kind = item.iconKind, accent = tint, size = 19.dp)
                                } else {
                                    Icon(
                                        imageVector = item.icon,
                                        contentDescription = item.label,
                                        tint = tint,
                                        modifier = Modifier.size(20.dp)
                                    )
                                }
                            }
                            Spacer(Modifier.height(2.dp))
                            Text(
                                text = item.label,
                                fontSize = 11.sp,
                                fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Normal,
                                color = textColor,
                                maxLines = 1,
                                softWrap = false,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun <T> RRNavigationRail(
    items: List<NavDestinationItem<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    val haptic = LocalHapticFeedback.current
    NavigationRail(
        modifier = modifier.border(1.dp, RrColors.GlassBorder),
        containerColor = RrColors.GlassBg,
        header = {
            Spacer(Modifier.height(12.dp))
            RedRelayLogoMark(size = 34.dp)
            Spacer(Modifier.height(12.dp))
        }
    ) {
        items.forEach { item ->
            val isSel = item.id == selected
            NavigationRailItem(
                selected = isSel,
                onClick = {
                    if (!isSel) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onSelect(item.id)
                },
                icon = {
                    if (item.iconKind != null) {
                        RrCustomIcon(
                            kind = item.iconKind,
                            accent = if (isSel) RrColors.CrimsonBright else RrColors.TextSecondary,
                            size = 19.dp
                        )
                    } else {
                        Icon(item.icon, contentDescription = item.label, modifier = Modifier.size(20.dp))
                    }
                },
                label = {
                    Text(
                        item.label,
                        fontSize = 11.sp,
                        fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Normal,
                        maxLines = 1
                    )
                },
                colors = NavigationRailItemDefaults.colors(
                    selectedIconColor = RrColors.CrimsonBright,
                    selectedTextColor = RrColors.TextPrimary,
                    indicatorColor = RrColors.CrimsonDim,
                    unselectedIconColor = RrColors.TextSecondary,
                    unselectedTextColor = RrColors.TextSecondary
                )
            )
        }
    }
}

@Composable
fun <T> RRNavigationDrawer(
    items: List<NavDestinationItem<T>>,
    selected: T,
    onSelect: (T) -> Unit,
    workspaceLabel: String,
    modeLabel: String,
    content: @Composable () -> Unit
) {
    PermanentNavigationDrawer(
        drawerContent = {
            PermanentDrawerSheet(
                modifier = Modifier.width(232.dp),
                drawerContainerColor = RrColors.GlassBg
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 18.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    RedRelayLogoMark(size = 32.dp)
                    Column {
                        Text("RedRelay", style = MaterialTheme.typography.titleMedium)
                        Text(workspaceLabel, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                Text(
                    text = modeLabel,
                    style = MaterialTheme.typography.labelSmall,
                    color = RrColors.Info,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
                )
                HorizontalDivider(color = RrColors.Divider, modifier = Modifier.padding(vertical = 8.dp))
                items.forEach { item ->
                    val isSel = item.id == selected
                    NavigationDrawerItem(
                        selected = isSel,
                        onClick = { onSelect(item.id) },
                        label = { Text(item.label, style = MaterialTheme.typography.labelLarge) },
                        icon = {
                            if (item.iconKind != null) {
                                RrCustomIcon(
                                    kind = item.iconKind,
                                    accent = if (isSel) RrColors.CrimsonBright else RrColors.TextSecondary,
                                    size = 18.dp
                                )
                            } else {
                                Icon(item.icon, contentDescription = null, modifier = Modifier.size(19.dp))
                            }
                        },
                        colors = NavigationDrawerItemDefaults.colors(
                            selectedContainerColor = RrColors.CrimsonDim,
                            selectedTextColor = RrColors.TextPrimary,
                            unselectedContainerColor = Color.Transparent,
                            unselectedTextColor = RrColors.TextSecondary
                        ),
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 2.dp)
                    )
                }
            }
        },
        content = content
    )
}

/**
 * Unified compact TopAppBar with workspace identity, live Hub state, open alerts badge, profile & refresh.
 */
@Composable
fun RRTopAppBar(
    title: String,
    subtitle: String? = null,
    connectionState: RRConnectionState? = null,
    connectionLabel: String = "",
    openAlertsCount: Int = 0,
    onBack: (() -> Unit)? = null,
    onTitleClick: (() -> Unit)? = null,
    showTitleDropdown: Boolean = false,
    elevatedOnScroll: Boolean = false,
    onAlertsClick: (() -> Unit)? = null,
    onProfileClick: (() -> Unit)? = null,
    onRefresh: (() -> Unit)? = null,
    trailingActions: (@Composable RowScope.() -> Unit)? = null,
    profileInitials: String? = null,
    profileAvatarStyle: String = "crimson"
) {
    val reducedMotion = rememberReducedMotion()
    val haptic = LocalHapticFeedback.current
    val bottomBorderColor by animateColorAsState(
        targetValue = if (elevatedOnScroll) RrColors.BorderStrong else RrColors.GlassBorder,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "topBarScrollBorder"
    )

    val bellTiltAnim = remember { Animatable(0f) }
    val badgeScaleAnim = remember { Animatable(1f) }
    LaunchedEffect(openAlertsCount, reducedMotion) {
        if (openAlertsCount > 0 && !reducedMotion) {
            badgeScaleAnim.snapTo(0.75f)
            badgeScaleAnim.animateTo(1f, RrMotionTokens.bouncySpring())
            repeat(2) {
                bellTiltAnim.animateTo(12f, tween(90))
                bellTiltAnim.animateTo(-12f, tween(90))
            }
            bellTiltAnim.animateTo(0f, tween(90))
        }
    }

    val avatarGradient = when (profileAvatarStyle.lowercase()) {
        "ocean" -> listOf(RrColors.Info, Color(0xFF2563EB))
        "emerald" -> listOf(RrColors.Success, Color(0xFF047857))
        "violet" -> listOf(RrColors.Purple, Color(0xFF6D28D9))
        else -> listOf(RrColors.CrimsonBright, RrColors.CrimsonDeep)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (elevatedOnScroll) RrColors.glassElevatedBrush() else RrColors.glassCardBrush())
            .drawWithContent {
                drawContent()
                drawLine(
                    color = bottomBorderColor,
                    start = Offset(0f, size.height - 0.5.dp.toPx()),
                    end = Offset(size.width, size.height - 0.5.dp.toPx()),
                    strokeWidth = 1.dp.toPx()
                )
            }
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            if (onBack != null) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .clip(CircleShape)
                        .background(RrColors.GlassBg)
                        .border(1.dp, RrColors.GlassBorder, CircleShape)
                        .clickable(role = Role.Button) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onBack()
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        Icons.AutoMirrored.Outlined.ArrowBack,
                        contentDescription = "Back",
                        tint = RrColors.TextPrimary,
                        modifier = Modifier.size(18.dp)
                    )
                }
            } else {
                RedRelayLogoMark(size = 30.dp, coreColor = connectionState?.resolveColor() ?: RrColors.Info)
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .then(
                        if (onTitleClick != null) {
                            Modifier
                                .clip(RrShapes.small)
                                .clickable(role = Role.Button) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onTitleClick()
                                }
                                .padding(vertical = 2.dp, horizontal = 2.dp)
                        } else Modifier
                    )
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp)
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleLarge,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    if (showTitleDropdown) {
                        Icon(
                            imageVector = Icons.Outlined.KeyboardArrowDown,
                            contentDescription = "Switch Node",
                            tint = RrColors.TextSecondary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
                if (!subtitle.isNullOrBlank()) {
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = RrColors.TextSecondary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            if (connectionState != null && connectionLabel.isNotBlank()) {
                RRConnectionIndicator(
                    state = connectionState,
                    label = connectionLabel
                )
            }

            if (onAlertsClick != null) {
                val bellInteraction = remember { MutableInteractionSource() }
                val bellPressed by bellInteraction.collectIsPressedAsState()
                val bellScale by animateFloatAsState(
                    targetValue = if (bellPressed) 0.90f else 1f,
                    animationSpec = RrMotionTokens.pressSpring(reducedMotion),
                    label = "bellPressScale"
                )
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .graphicsLayer { scaleX = bellScale; scaleY = bellScale }
                        .clickable(interactionSource = bellInteraction, indication = null, role = Role.Button) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onAlertsClick()
                        },
                    contentAlignment = Alignment.Center
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(if (openAlertsCount > 0) RrColors.Warning.copy(alpha = 0.14f) else RrColors.GlassBg)
                            .border(
                                1.dp,
                                if (openAlertsCount > 0) RrColors.Warning.copy(alpha = 0.45f) else RrColors.GlassBorder,
                                CircleShape
                            ),
                        contentAlignment = Alignment.Center
                    ) {
                        Icon(
                            Icons.Outlined.Notifications,
                            contentDescription = "Alerts",
                            tint = if (openAlertsCount > 0) RrColors.Warning else RrColors.TextSecondary,
                            modifier = Modifier
                                .size(19.dp)
                                .graphicsLayer { rotationZ = bellTiltAnim.value }
                        )
                    }
                    if (openAlertsCount > 0) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .offset(x = 1.dp, y = (-1).dp)
                                .size(16.dp)
                                .graphicsLayer { val s = badgeScaleAnim.value; scaleX = s; scaleY = s }
                                .clip(CircleShape)
                                .background(RrColors.Danger)
                                .border(1.5.dp, RrColors.BgRoot, CircleShape),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                text = if (openAlertsCount > 9) "9+" else openAlertsCount.toString(),
                                fontSize = 9.sp,
                                fontWeight = FontWeight.Bold,
                                color = Color.White
                            )
                        }
                    }
                }
            }

            if (onProfileClick != null) {
                val profInteraction = remember { MutableInteractionSource() }
                val profPressed by profInteraction.collectIsPressedAsState()
                val profScale by animateFloatAsState(
                    targetValue = if (profPressed) 0.90f else 1f,
                    animationSpec = RrMotionTokens.pressSpring(reducedMotion),
                    label = "profPressScale"
                )
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .graphicsLayer { scaleX = profScale; scaleY = profScale }
                        .clip(CircleShape)
                        .background(Brush.linearGradient(avatarGradient))
                        .border(1.dp, Color.White.copy(alpha = 0.28f), CircleShape)
                        .clickable(interactionSource = profInteraction, indication = null, role = Role.Button) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onProfileClick()
                        },
                    contentAlignment = Alignment.Center
                ) {
                    if (!profileInitials.isNullOrBlank()) {
                        Text(
                            text = profileInitials.take(2).uppercase(),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.ExtraBold,
                            color = Color.White,
                            maxLines = 1
                        )
                    } else {
                        Icon(
                            Icons.Outlined.Person,
                            contentDescription = "Account & Profile",
                            tint = Color.White,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }

            // Pure live-sync mode: manual refresh button intentionally omitted.
            @Suppress("UNUSED_EXPRESSION")
            onRefresh

            trailingActions?.invoke(this)
        }
    }
}

/**
 * Clean scrollable horizontal frosted sub-navigation strip for detail/feature sub-tabs.
 */
@Composable
fun <T> RRSubNavigation(
    tabs: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier
) {
    val reducedMotion = rememberReducedMotion()
    LazyRow(
        modifier = modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        items(tabs, key = { it.second }) { (id, label) ->
            val isSel = id == selected
            val interaction = remember { MutableInteractionSource() }
            val pressed by interaction.collectIsPressedAsState()
            val scale by animateFloatAsState(
                targetValue = if (pressed) RrMotionTokens.PressScale else 1f,
                animationSpec = RrMotionTokens.pressSpring(reducedMotion),
                label = "subNavScale"
            )
            val bgColor by animateColorAsState(
                targetValue = if (isSel) RrColors.CrimsonDim else RrColors.GlassBg,
                animationSpec = RrMotionTokens.colorSpring(reducedMotion),
                label = "subNavBg"
            )
            val borderColor by animateColorAsState(
                targetValue = if (isSel) RrColors.Crimson.copy(alpha = 0.58f) else RrColors.GlassBorder,
                animationSpec = RrMotionTokens.colorSpring(reducedMotion),
                label = "subNavBorder"
            )
            Box(
                modifier = Modifier
                    .graphicsLayer { scaleX = scale; scaleY = scale }
                    .heightIn(min = 48.dp)
                    .clip(CircleShape)
                    .background(bgColor)
                    .border(width = 1.dp, color = borderColor, shape = CircleShape)
                    .clickable(interactionSource = interaction, indication = null, role = Role.Tab) { onSelect(id) }
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Normal,
                    color = if (isSel) RrColors.TextPrimary else RrColors.TextSecondary,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}
