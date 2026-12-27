package com.redrelay.android.ui.screens

import android.content.Intent
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Login
import androidx.compose.material.icons.outlined.AlternateEmail
import androidx.compose.material.icons.outlined.AutoFixHigh
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.LockReset
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.PersonAdd
import androidx.compose.material.icons.outlined.Pin
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.net.toUri
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.ui.InAppOAuthDialog
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.DeviceTierBadge
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.rrLiquidGlass
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRCheckbox
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConnectionIndicator
import com.redrelay.android.ui.design.RRConnectionState
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RedRelayAtmosphericBackdrop
import com.redrelay.android.ui.design.RedRelayLogoMark
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrIconBadge
import com.redrelay.android.ui.design.RrIconKind
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrShapes
import com.redrelay.android.ui.design.StaggeredEntrance
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.RedRelayUiState
import com.redrelay.android.ui.state.RedRelayViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun WelcomeScreen(
    uiState: RedRelayUiState,
    onSelectMode: (String) -> Unit,
    onGoLogin: () -> Unit,
    onGoSignup: () -> Unit,
    onContinueLocalNode: () -> Unit,
    onRecoverVault: (() -> Unit)? = null
) {
    val haptic = LocalHapticFeedback.current
    val isEdgeMode = uiState.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER

    RedRelayAtmosphericBackdrop(topAccent = RrColors.Crimson, showSubtleTopWash = true) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 520.dp)
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = 28.dp),
                verticalArrangement = Arrangement.spacedBy(24.dp)
            ) {
                // Header brand + live Central Hub state
                StaggeredEntrance(index = 0) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            RedRelayLogoMark(
                                size = 34.dp,
                                coreColor = if (uiState.hubHealthy == true) RrColors.Success else RrColors.Warning
                            )
                            Column {
                                Text("RedRelay", style = MaterialTheme.typography.titleLarge)
                                Text(
                                    text = "Hub v${uiState.hubVersion}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = RrColors.TextTertiary
                                )
                            }
                        }

                        RRConnectionIndicator(
                            state = when (uiState.hubHealthy) {
                                true -> RRConnectionState.CONNECTED
                                false -> RRConnectionState.DISCONNECTED
                                null -> RRConnectionState.CONNECTING
                            },
                            label = when (uiState.hubHealthy) {
                                true -> "HUB ONLINE"
                                false -> "HUB OFFLINE"
                                null -> "CHECKING"
                            }
                        )
                    }
                }

                // Hero statement — restrained typography, generous whitespace
                StaggeredEntrance(index = 1) {
                    Column(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Text(
                            text = "Control every Redis node from your pocket.",
                            style = MaterialTheme.typography.displaySmall,
                            color = RrColors.TextPrimary
                        )
                        Text(
                            text = "Manage remote Termux, PC, Render, and GitHub Redis instances—or run an isolated Edge Redis node directly on Android.",
                            style = MaterialTheme.typography.bodyLarge,
                            color = RrColors.TextSecondary
                        )
                    }
                }

                // Auto-tuned Hardware Tier Badge (zero user input)
                StaggeredEntrance(index = 2) {
                    val context = LocalContext.current
                    val profile = remember(context) {
                        (context.applicationContext as? RedRelayApp)?.deviceProfile
                    }
                    if (profile != null) {
                        DeviceTierBadge(profile = profile)
                    }
                }

                // Operating Mode Selector (Grouped Strip — clean hairline separation)
                StaggeredEntrance(index = 3) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Text("Choose Device Role", style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                            Text("Editable anytime in Settings", style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }

                        RRGroupedList {
                            ModeSelectionRow(
                                iconKind = RrIconKind.EDGE_PHONE,
                                title = "Edge Node + Controller",
                                subtitle = "Local Edge Redis server + remote fleet console",
                                tags = "Port :6379 • RRB3 Backups • Hardware Sensors",
                                accent = RrColors.Crimson,
                                selected = isEdgeMode,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelectMode(ConfigManager.MODE_EDGE_AND_CONTROLLER)
                                }
                            )
                            RRDivider()
                            ModeSelectionRow(
                                iconKind = RrIconKind.CONTROLLER_MESH,
                                title = "Controller Only",
                                subtitle = "Manage remote fleet • zero background node service",
                                tags = "Remote CLI & Browser • Alerts • Cloud Integrations",
                                accent = RrColors.Info,
                                selected = !isEdgeMode,
                                onClick = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelectMode(ConfigManager.MODE_CONTROLLER_ONLY)
                                }
                            )
                        }
                    }
                }

                // Hub Offline & Keystore Vault Error notices
                if (uiState.vaultError != null) {
                    RRAlertBanner(
                        message = "Keystore Vault Notice: ${uiState.vaultError}",
                        severity = AlertBannerSeverity.DANGER
                    )
                    if (onRecoverVault != null) {
                        RRButtonSecondary(
                            text = "Quarantine & Reset Node Vault",
                            contentColor = RrColors.Danger,
                            onClick = onRecoverVault,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
                        )
                    }
                }
                if (uiState.hubHealthy == false) {
                    RRAlertBanner(
                        message = "Central Hub is currently unreachable. You can still configure and run your local Edge Node offline.",
                        severity = AlertBannerSeverity.WARNING
                    )
                }

                // Primary Actions
                StaggeredEntrance(index = 3) {
                    Column(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        RRButtonPrimary(
                            text = "Sign In to Central Hub",
                            icon = Icons.AutoMirrored.Outlined.Login,
                            onClick = onGoLogin,
                            modifier = Modifier.fillMaxWidth()
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth().height(IntrinsicSize.Max),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            RRButtonSecondary(
                                text = "Create Account",
                                icon = Icons.Outlined.PersonAdd,
                                onClick = onGoSignup,
                                modifier = Modifier.weight(1f).fillMaxHeight()
                            )
                            if (isEdgeMode) {
                                RRButtonSecondary(
                                    text = "Local Offline",
                                    icon = Icons.Outlined.Bolt,
                                    contentColor = RrColors.Info,
                                    onClick = onContinueLocalNode,
                                    modifier = Modifier.weight(1f).fillMaxHeight()
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ModeSelectionRow(
    iconKind: RrIconKind,
    title: String,
    subtitle: String,
    tags: String,
    accent: Color,
    selected: Boolean,
    onClick: () -> Unit
) {
    val reducedMotion = rememberReducedMotion()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(
        targetValue = if (pressed) RrMotionTokens.PressScale else 1f,
        animationSpec = RrMotionTokens.pressSpring(reducedMotion),
        label = "modeRowScale"
    )
    val bg by animateColorAsState(
        targetValue = if (selected) accent.copy(alpha = 0.09f) else Color.Transparent,
        animationSpec = RrMotionTokens.colorSpring(reducedMotion),
        label = "modeRowBg"
    )

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .graphicsLayer { scaleX = scale; scaleY = scale }
            .background(bg)
            .clickable(interactionSource = interaction, indication = null, onClick = onClick)
            .padding(16.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.Top
    ) {
        RrIconBadge(
            kind = iconKind,
            accent = if (selected) accent else RrColors.TextTertiary,
            containerSize = 40.dp,
            iconSize = 20.dp
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                if (selected) StatusPill("SELECTED", accent)
            }
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(tags, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = if (selected) accent else RrColors.TextTertiary, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun AuthShell(
    title: String,
    subtitle: String,
    onBack: () -> Unit,
    activeAuthTab: Int? = null,
    onSwitchAuthTab: ((Int) -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit
) {
    RedRelayAtmosphericBackdrop(topAccent = RrColors.Info, showSubtleTopWash = true) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Box(modifier = Modifier.widthIn(max = 500.dp).fillMaxWidth()) {
                RRTopAppBar(
                    title = title,
                    subtitle = "RedRelay Central Hub",
                    onBack = onBack
                )
            }

            Column(
                modifier = Modifier
                    .widthIn(max = 500.dp)
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                if (activeAuthTab != null && onSwitchAuthTab != null) {
                    RRSegmentedControl(
                        options = listOf(0 to "Sign In", 1 to "Create Account"),
                        selected = activeAuthTab,
                        onSelect = { if (it != activeAuthTab) onSwitchAuthTab(it) },
                        modifier = Modifier.padding(horizontal = 16.dp)
                    )
                }

                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodyMedium,
                    color = RrColors.TextSecondary,
                    modifier = Modifier.padding(horizontal = 16.dp)
                )

                RRElevatedPanel(
                    contentPadding = PaddingValues(16.dp),
                    content = {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
                    }
                )

                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Outlined.Shield, contentDescription = null, tint = RrColors.Success, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = "HTTPS session cookies sealed in AndroidKeyStore",
                        style = MaterialTheme.typography.bodySmall,
                        color = RrColors.TextTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
private fun LegalConsentRow(
    hubUrl: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    val context = LocalContext.current
    var showPolicyDialog by remember { mutableStateOf(false) }
    var legalTab by remember { mutableStateOf(0) } // 0 = Terms, 1 = Privacy

    if (showPolicyDialog) {
        RRBottomSheet(
            title = "Terms & Privacy Policy (Dec 2026)",
            subtitle = "RedRelay Security & Data Guarantees",
            onDismiss = { showPolicyDialog = false }
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                RRSegmentedControl(
                    options = listOf(0 to "Terms", 1 to "Privacy"),
                    selected = legalTab,
                    onSelect = { legalTab = it }
                )
                Text(
                    text = if (legalTab == 0) {
                        "• RedRelay provides owner-isolated Redis workspaces, node uplinks, and cloud orchestrators.\n" +
                            "• You retain full responsibility for data stored on your linked devices and API keys.\n" +
                            "• GitHub workflow runners are governed by GitHub Acceptable Use & Terms."
                    } else {
                        "• Location (GPS) and Wi-Fi SSID details are strictly opt-in and OFF by default.\n" +
                            "• API tokens are HMAC-SHA256 hashed server-side; local backups use AES-256-GCM (RRB3).\n" +
                            "• Session cookies and secrets are sealed in AndroidKeyStore and never written in plaintext.\n" +
                            "• You can export your JSON data or delete your account anytime in Account & Security."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.TextPrimary
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    TextButton(onClick = { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, "$hubUrl/terms".toUri())) } }) {
                        Text("Open /terms", color = RrColors.Info)
                    }
                    TextButton(onClick = { runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, "$hubUrl/privacy".toUri())) } }) {
                        Text("Open /privacy", color = RrColors.Info)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonSecondary("Close", onClick = { showPolicyDialog = false }, modifier = Modifier.weight(1f))
                    RRButtonPrimary("Agree & Continue", onClick = {
                        onCheckedChange(true)
                        showPolicyDialog = false
                    }, modifier = Modifier.weight(1f))
                }
            }
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .rrLiquidGlass(shape = RrShapes.small, elevated = false)
            .clickable { onCheckedChange(!checked) }
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        RRCheckbox(checked = checked, onCheckedChange = onCheckedChange)
        Column(modifier = Modifier.weight(1f)) {
            Text("Accept Terms & Privacy Policy", style = MaterialTheme.typography.bodySmall, color = RrColors.TextPrimary)
            Text(
                text = "Read Dec 2026 Terms, Privacy & GPS guarantees",
                style = MaterialTheme.typography.labelSmall,
                color = RrColors.Info,
                modifier = Modifier.clickable { showPolicyDialog = true }
            )
        }
    }
}

private fun generateStrongPassword18(): String {
    val upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    val lower = "abcdefghijkmnopqrstuvwxyz"
    val digits = "23456789"
    val syms = "!@#\$%^&*-_+="
    val all = upper + lower + digits + syms
    val rng = java.security.SecureRandom()
    val chars = CharArray(18)
    chars[0] = upper[rng.nextInt(upper.length)]
    chars[1] = lower[rng.nextInt(lower.length)]
    chars[2] = digits[rng.nextInt(digits.length)]
    chars[3] = syms[rng.nextInt(syms.length)]
    for (i in 4 until 18) chars[i] = all[rng.nextInt(all.length)]
    for (i in 17 downTo 1) {
        val j = rng.nextInt(i + 1)
        val tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp
    }
    return String(chars)
}

@Composable
fun LoginScreen(
    vm: RedRelayViewModel,
    onBack: () -> Unit,
    onGoSignup: () -> Unit,
    onGoForgot: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    var identifier by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var showPw by remember { mutableStateOf(false) }
    var acceptedTerms by remember { mutableStateOf(true) }
    var actionState by remember { mutableStateOf(RrActionState.IDLE) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var githubOauthAvailable by remember { mutableStateOf(true) }
    var showGithubOAuth by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        runCatching { app.hubApi.getAuthProviders() }.onSuccess {
            if (it.containsKey("github")) githubOauthAvailable = it["github"] == true
        }
    }

    if (showGithubOAuth) {
        val hubBase = app.hubApi.currentBaseUrl()
        InAppOAuthDialog(
            title = "Sign In with GitHub",
            startUrl = "$hubBase/api/auth/github/start?intent=login&next=/console",
            onCompleted = {
                showGithubOAuth = false
                vm.bootstrap()
            },
            onError = { msg ->
                showGithubOAuth = false
                errorMsg = msg
            },
            onDismiss = { showGithubOAuth = false }
        )
    }

    AuthShell(
        title = "Sign In",
        subtitle = "Sign in to manage fleet nodes, tokens, backups, and cloud runners.",
        onBack = onBack,
        activeAuthTab = 0,
        onSwitchAuthTab = { if (it == 1) onGoSignup() }
    ) {
        AnimatedVisibility(
            visible = errorMsg != null,
            enter = expandVertically(RrMotionTokens.sizeSpring()) + fadeIn(RrMotionTokens.snappySpring()),
            exit = shrinkVertically(RrMotionTokens.sizeSpring()) + fadeOut(RrMotionTokens.snappySpring())
        ) {
            if (errorMsg != null) {
                Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(errorMsg!!, style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
                }
            }
        }

        RRTextInput(
            value = identifier,
            onValueChange = { identifier = it; errorMsg = null },
            label = "Username or Email",
            placeholder = "jack09 or you@domain.com",
            leadingIcon = { Icon(Icons.Outlined.Person, contentDescription = null) }
        )

        RRTextInput(
            value = password,
            onValueChange = { password = it; errorMsg = null },
            label = "Password",
            visualTransformation = if (showPw) VisualTransformation.None else PasswordVisualTransformation(),
            leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) },
            trailingIcon = {
                IconButton(onClick = { showPw = !showPw }) {
                    Icon(if (showPw) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility, contentDescription = "Toggle password")
                }
            }
        )

        LegalConsentRow(
            hubUrl = app.hubApi.currentBaseUrl(),
            checked = acceptedTerms,
            onCheckedChange = { acceptedTerms = it }
        )

        RRButtonPrimary(
            text = when (actionState) {
                RrActionState.LOADING -> "Signing In..."
                RrActionState.SUCCESS -> "Authenticated"
                else -> "Sign In"
            },
            actionState = actionState,
            icon = Icons.AutoMirrored.Outlined.Login,
            onClick = {
                if (identifier.isBlank() || password.isBlank()) {
                    errorMsg = "Enter username/email and password."
                    return@RRButtonPrimary
                }
                if (!acceptedTerms) {
                    errorMsg = "Please accept Terms & Privacy Policy."
                    return@RRButtonPrimary
                }
                actionState = RrActionState.LOADING
                errorMsg = null
                scope.launch {
                    val res = vm.login(identifier, password)
                    res.onSuccess {
                        actionState = RrActionState.SUCCESS
                    }.onFailure {
                        actionState = RrActionState.FAILURE
                        errorMsg = it.message ?: "Login failed"
                    }
                }
            },
            modifier = Modifier.fillMaxWidth()
        )

        if (githubOauthAvailable) {
            RRButtonSecondary(
                text = "Continue with GitHub",
                icon = Icons.Outlined.Code,
                onClick = {
                    if (!acceptedTerms) {
                        errorMsg = "Please accept Terms & Privacy Policy first."
                    } else {
                        showGithubOAuth = true
                    }
                },
                modifier = Modifier.fillMaxWidth()
            )
        }

        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            TextButton(onClick = onGoForgot) { Text("Forgot password?", color = RrColors.Info) }
            TextButton(onClick = onGoSignup) { Text("Create account", color = RrColors.TextPrimary) }
        }
    }
}

@Composable
fun SignupScreen(
    vm: RedRelayViewModel,
    onBack: () -> Unit,
    onGoLogin: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    var username by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPw by remember { mutableStateOf("") }
    var showPw by remember { mutableStateOf(false) }
    var acceptedTerms by remember { mutableStateOf(false) }
    var usernameHint by remember { mutableStateOf<String?>(null) }
    var usernameAvailable by remember { mutableStateOf<Boolean?>(null) }
    var usernameSuggestions by remember { mutableStateOf<List<String>>(emptyList()) }
    var actionState by remember { mutableStateOf(RrActionState.IDLE) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var generatedMsg by remember { mutableStateOf<String?>(null) }
    var showGithubOAuth by remember { mutableStateOf(false) }

    if (showGithubOAuth) {
        val hubBase = app.hubApi.currentBaseUrl()
        InAppOAuthDialog(
            title = "Sign Up with GitHub",
            startUrl = "$hubBase/api/auth/github/start?intent=signup&next=/console",
            onCompleted = {
                showGithubOAuth = false
                vm.bootstrap()
            },
            onError = { msg ->
                showGithubOAuth = false
                errorMsg = msg
            },
            onDismiss = { showGithubOAuth = false }
        )
    }

    LaunchedEffect(username) {
        val clean = username.trim().lowercase()
        if (clean.length < 3) {
            usernameHint = null; usernameAvailable = null; usernameSuggestions = emptyList(); return@LaunchedEffect
        }
        delay(350)
        val res = runCatching { vm.checkUsername(clean) }.getOrNull()
        if (res != null) {
            usernameAvailable = res["available"] == true
            usernameHint = res["message"]?.toString() ?: if (usernameAvailable == true) "@$clean is available" else "Username unavailable"
            @Suppress("UNCHECKED_CAST")
            usernameSuggestions = (res["suggestions"] as? List<*>)?.mapNotNull { it?.toString() }.orEmpty()
        }
    }

    val strengthScore = listOf(
        password.length >= 8,
        password.any { it.isUpperCase() } && password.any { it.isLowerCase() },
        password.any { it.isDigit() },
        password.any { !it.isLetterOrDigit() }
    ).count { it }
    val strengthLabel = when {
        password.isEmpty() -> "Minimum 8 characters"
        strengthScore <= 1 -> "Weak"
        strengthScore == 2 -> "Fair"
        strengthScore == 3 -> "Strong"
        else -> "Very Strong"
    }
    val strengthColor by animateColorAsState(
        targetValue = when {
            password.isEmpty() -> RrColors.TextTertiary
            strengthScore <= 1 -> RrColors.Danger
            strengthScore == 2 -> RrColors.Warning
            strengthScore == 3 -> RrColors.Info
            else -> RrColors.Success
        },
        label = "pwStrength"
    )

    AuthShell(
        title = "Create Account",
        subtitle = "Owner-isolated Redis workspace with API tokens, backups, and device pairing.",
        onBack = onBack,
        activeAuthTab = 1,
        onSwitchAuthTab = { if (it == 0) onGoLogin() }
    ) {
        if (errorMsg != null) {
            Text(errorMsg!!, style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
        }

        RRTextInput(
            value = username,
            onValueChange = { username = it; errorMsg = null },
            label = "Username",
            placeholder = "3–24 lowercase chars",
            supportingText = usernameHint,
            isError = usernameAvailable == false,
            leadingIcon = { Icon(Icons.Outlined.Person, contentDescription = null) },
            trailingIcon = if (usernameAvailable != null) {
                { StatusPill(if (usernameAvailable == true) "FREE" else "TAKEN", if (usernameAvailable == true) RrColors.Success else RrColors.Danger) }
            } else null
        )

        if (usernameAvailable == false && usernameSuggestions.isNotEmpty()) {
            LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                items(usernameSuggestions, key = { it }) { sug ->
                    RRChip("@$sug", false, { username = sug }, RrColors.Info)
                }
            }
        }

        RRTextInput(
            value = email,
            onValueChange = { email = it; errorMsg = null },
            label = "Email",
            placeholder = "you@example.com",
            leadingIcon = { Icon(Icons.Outlined.AlternateEmail, contentDescription = null) }
        )

        RRTextInput(
            value = password,
            onValueChange = { password = it; errorMsg = null },
            label = "Password (8+ chars)",
            visualTransformation = if (showPw) VisualTransformation.None else PasswordVisualTransformation(),
            leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) },
            trailingIcon = {
                IconButton(onClick = { showPw = !showPw }) {
                    Icon(if (showPw) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility, contentDescription = "Toggle password")
                }
            }
        )

        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            RRButtonSecondary(
                text = "Generate Strong 18-Char Password",
                icon = Icons.Outlined.AutoFixHigh,
                onClick = {
                    val gen = generateStrongPassword18()
                    password = gen
                    confirmPw = gen
                    showPw = true
                    SecureClipboard.copySensitive(context, "RedRelay Password", gen)
                    generatedMsg = "Generated & copied strong password (clears in 60s)"
                }
            )
        }
        if (generatedMsg != null) {
            Text(generatedMsg!!, style = MaterialTheme.typography.labelSmall, color = RrColors.Success)
        }

        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("Strength", style = MaterialTheme.typography.bodySmall, color = RrColors.TextTertiary)
                Text(strengthLabel, style = MaterialTheme.typography.labelSmall, color = strengthColor)
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                repeat(4) { idx ->
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(4.dp)
                            .clip(RrShapes.extraSmall)
                            .background(if (idx < strengthScore) strengthColor else RrColors.SurfaceSecondary)
                    )
                }
            }
        }

        RRTextInput(
            value = confirmPw,
            onValueChange = { confirmPw = it; errorMsg = null },
            label = "Confirm Password",
            visualTransformation = if (showPw) VisualTransformation.None else PasswordVisualTransformation(),
            isError = confirmPw.isNotEmpty() && confirmPw != password,
            leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) }
        )

        LegalConsentRow(
            hubUrl = app.hubApi.currentBaseUrl(),
            checked = acceptedTerms,
            onCheckedChange = { acceptedTerms = it }
        )

        RRButtonPrimary(
            text = if (actionState == RrActionState.LOADING) "Creating Workspace..." else "Create Account",
            actionState = actionState,
            icon = Icons.Outlined.PersonAdd,
            onClick = {
                if (username.trim().length < 3 || !email.contains("@") || password.length < 8) {
                    errorMsg = "Enter a valid username (3+ chars), email, and 8+ char password."
                    return@RRButtonPrimary
                }
                if (password != confirmPw) {
                    errorMsg = "Passwords do not match."
                    return@RRButtonPrimary
                }
                if (!acceptedTerms) {
                    errorMsg = "Accepting Terms & Privacy Policy is required."
                    return@RRButtonPrimary
                }
                actionState = RrActionState.LOADING
                errorMsg = null
                scope.launch {
                    val res = vm.signup(username, email, password)
                    res.onSuccess { actionState = RrActionState.SUCCESS }
                        .onFailure {
                            actionState = RrActionState.FAILURE
                            errorMsg = it.message ?: "Signup failed"
                        }
                }
            },
            modifier = Modifier.fillMaxWidth()
        )

        RRButtonSecondary(
            text = "Sign Up with GitHub",
            icon = Icons.Outlined.Code,
            onClick = {
                if (!acceptedTerms) {
                    errorMsg = "Accepting Terms & Privacy Policy is required first."
                } else {
                    showGithubOAuth = true
                }
            },
            modifier = Modifier.fillMaxWidth()
        )
    }
}

@Composable
fun ForgotPasswordScreen(
    vm: RedRelayViewModel,
    onBack: () -> Unit
) {
    val scope = rememberCoroutineScope()
    var identifier by remember { mutableStateOf("") }
    var otpCode by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var stepTwo by remember { mutableStateOf(false) }
    var actionState by remember { mutableStateOf(RrActionState.IDLE) }
    var infoMsg by remember { mutableStateOf<String?>(null) }
    var errMsg by remember { mutableStateOf<String?>(null) }

    AuthShell(
        title = "Reset Password",
        subtitle = "Recover account access with a 6-digit OTP via Email or Telegram.",
        onBack = onBack
    ) {
        if (errMsg != null) Text(errMsg!!, style = MaterialTheme.typography.bodySmall, color = RrColors.Danger)
        if (infoMsg != null) Text(infoMsg!!, style = MaterialTheme.typography.bodySmall, color = RrColors.Success)

        RRTextInput(
            value = identifier,
            onValueChange = { identifier = it },
            label = "Username or Email",
            leadingIcon = { Icon(Icons.Outlined.Person, contentDescription = null) }
        )

        val reducedResetMotion = rememberReducedMotion()
        AnimatedContent(
            targetState = stepTwo,
            transitionSpec = {
                if (reducedResetMotion) fadeIn(snap()) togetherWith fadeOut(snap())
                else fadeIn(RrMotionTokens.snappySpring()) togetherWith fadeOut(RrMotionTokens.snappySpring())
            },
            label = "resetStepTransition"
        ) { isOtpStep ->
            if (!isOtpStep) {
                RRButtonPrimary(
                    text = "Send 6-Digit OTP",
                    actionState = actionState,
                    icon = Icons.Outlined.LockReset,
                    containerColor = RrColors.Info,
                    onClick = {
                        if (identifier.isBlank()) {
                            errMsg = "Enter username or email"
                            return@RRButtonPrimary
                        }
                        actionState = RrActionState.LOADING; errMsg = null
                        scope.launch {
                            runCatching { vm.forgotPassword(identifier.trim()) }
                                .onSuccess {
                                    infoMsg = it["message"]?.toString() ?: "OTP sent if account exists."
                                    stepTwo = true
                                    actionState = RrActionState.IDLE
                                }
                                .onFailure {
                                    errMsg = it.message
                                    actionState = RrActionState.FAILURE
                                }
                        }
                    },
                    modifier = Modifier.fillMaxWidth()
                )
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    RRTextInput(
                        value = otpCode,
                        onValueChange = { otpCode = it },
                        label = "6-Digit OTP Code",
                        leadingIcon = { Icon(Icons.Outlined.Pin, contentDescription = null) }
                    )
                    RRTextInput(
                        value = newPassword,
                        onValueChange = { newPassword = it },
                        label = "New Password (min 8 chars)",
                        visualTransformation = PasswordVisualTransformation(),
                        leadingIcon = { Icon(Icons.Outlined.Lock, contentDescription = null) }
                    )
                    RRButtonPrimary(
                        text = "Apply New Password",
                        actionState = actionState,
                        icon = Icons.Outlined.CheckCircle,
                        onClick = {
                            actionState = RrActionState.LOADING; errMsg = null
                            scope.launch {
                                runCatching { vm.resetPassword(identifier.trim(), otpCode.trim(), newPassword) }
                                    .onSuccess {
                                        infoMsg = it["message"]?.toString() ?: "Password updated!"
                                        actionState = RrActionState.SUCCESS
                                    }
                                    .onFailure {
                                        errMsg = it.message
                                        actionState = RrActionState.FAILURE
                                    }
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }
        }
    }
}
