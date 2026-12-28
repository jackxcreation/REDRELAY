package com.redrelay.android

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.DisposableEffect
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.snap
import androidx.compose.animation.scaleIn
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.GridView
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.ui.ConsoleWebViewScreen
import com.redrelay.android.ui.PermissionHelper
import com.redrelay.android.ui.PermissionStatusSnapshot
import com.redrelay.android.ui.design.NavDestinationItem
import com.redrelay.android.ui.design.RRBottomNavigation
import com.redrelay.android.ui.design.RRNavigationDrawer
import com.redrelay.android.ui.design.RRNavigationRail
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRToast
import com.redrelay.android.ui.design.RrInAppAlertDropBanner
import com.redrelay.android.ui.design.RrSyncPulseStrip
import com.redrelay.android.ui.design.RedRelayAtmosphericBackdrop
import com.redrelay.android.ui.design.RedRelayDesignTheme
import com.redrelay.android.ui.design.RedRelayOpeningSequence
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrIconKind
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.navigation.AuthRoute
import com.redrelay.android.ui.navigation.DeepLinkTarget
import com.redrelay.android.ui.navigation.MoreRoute
import com.redrelay.android.ui.navigation.PrimaryTab
import com.redrelay.android.ui.navigation.parseRedRelayDeepLink
import com.redrelay.android.ui.navigation.parseRedRelayDeepLinkString
import com.redrelay.android.ui.screens.AccountSecurityScreen
import com.redrelay.android.ui.screens.ActivityLogsScreen
import com.redrelay.android.ui.screens.BackupsScreen
import com.redrelay.android.ui.screens.DbRegistryScreen
import com.redrelay.android.ui.screens.FleetScreen
import com.redrelay.android.ui.screens.ForgotPasswordScreen
import com.redrelay.android.ui.screens.HardwareDiagnosticsScreen
import com.redrelay.android.ui.screens.IntegrationsScreen
import com.redrelay.android.ui.screens.LocalNodeScreen
import com.redrelay.android.ui.screens.LoginScreen
import com.redrelay.android.ui.screens.MoreMenuScreen
import com.redrelay.android.ui.screens.OverviewScreen
import com.redrelay.android.ui.screens.PerformanceScreen
import com.redrelay.android.ui.screens.PermissionCenterScreen
import com.redrelay.android.ui.screens.RedisStudioScreen
import com.redrelay.android.ui.screens.ReliabilityScreen
import com.redrelay.android.ui.screens.SettingsScreen
import com.redrelay.android.ui.screens.SetupGuidesAndStatusScreen
import com.redrelay.android.ui.screens.SignupScreen
import com.redrelay.android.ui.screens.SupportScreen
import com.redrelay.android.ui.screens.TokensAndAppsScreen
import com.redrelay.android.ui.screens.WelcomeScreen
import com.redrelay.android.ui.state.RedRelayViewModel

class MainActivity : ComponentActivity() {

    override fun attachBaseContext(newBase: android.content.Context) {
        super.attachBaseContext(com.redrelay.android.core.LocaleAndTimeHelper.wrapContext(newBase))
    }

    private var permState by mutableStateOf<PermissionStatusSnapshot?>(null)
    private var pendingDeepLink by mutableStateOf<DeepLinkTarget?>(null)
    private lateinit var viewModel: RedRelayViewModel

    private val singlePermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        permState = PermissionHelper.checkAll(this, viewModel.ui.value.operatingMode)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        viewModel = ViewModelProvider(this)[RedRelayViewModel::class.java]
        permState = PermissionHelper.checkAll(this, viewModel.ui.value.operatingMode)
        pendingDeepLink = parseRedRelayDeepLink(intent?.data)

        setContent {
            val rootUiState by viewModel.ui.collectAsState()
            val systemDark = isSystemInDarkTheme()
            val isDark = when (rootUiState.themeMode) {
                "light" -> false
                "system" -> systemDark
                else -> true
            }
            DisposableEffect(isDark) {
                val barStyle = if (isDark) {
                    SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(
                        android.graphics.Color.TRANSPARENT,
                        android.graphics.Color.TRANSPARENT
                    )
                }
                enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
                onDispose {}
            }
            val deviceProfile = (application as RedRelayApp).deviceProfile
            RedRelayDesignTheme(darkTheme = isDark, adaptiveProfile = deviceProfile) {
                RedRelayRootApp(
                    vm = viewModel,
                    permStatus = permState ?: PermissionHelper.checkAll(this, rootUiState.operatingMode),
                    deepLink = pendingDeepLink,
                    onConsumeDeepLink = { pendingDeepLink = null },
                    onRequestNotificationPerm = {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                            singlePermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                        }
                    },
                    onRequestPhoneStatePerm = {
                        singlePermLauncher.launch(Manifest.permission.READ_PHONE_STATE)
                    },
                    onRequestFineLocationPerm = {
                        singlePermLauncher.launch(Manifest.permission.ACCESS_FINE_LOCATION)
                    },
                    onRequestBackgroundLocationPerm = {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                            singlePermLauncher.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                        }
                    },
                    onRefreshPerms = {
                        permState = PermissionHelper.checkAll(this, viewModel.ui.value.operatingMode)
                    }
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        parseRedRelayDeepLink(intent.data)?.let { pendingDeepLink = it }
    }

    override fun onStart() {
        super.onStart()
        if (::viewModel.isInitialized) {
            viewModel.setForegroundActive(true)
        }
    }

    override fun onStop() {
        (application as? RedRelayApp)?.adminVaultSession?.onAppBackgrounded()
        if (::viewModel.isInitialized) {
            viewModel.setForegroundActive(false)
        }
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (::viewModel.isInitialized) {
            permState = PermissionHelper.checkAll(this, viewModel.ui.value.operatingMode)
            viewModel.resumeEdgeNodeIfDesired()
        }
    }
}

@Composable
private fun RedRelayRootApp(
    vm: RedRelayViewModel,
    permStatus: PermissionStatusSnapshot,
    deepLink: DeepLinkTarget?,
    onConsumeDeepLink: () -> Unit,
    onRequestNotificationPerm: () -> Unit,
    onRequestPhoneStatePerm: () -> Unit,
    onRequestFineLocationPerm: () -> Unit,
    onRequestBackgroundLocationPerm: () -> Unit,
    onRefreshPerms: () -> Unit
) {
    val uiState by vm.ui.collectAsState()
    val reducedMotion = rememberReducedMotion()
    var authRoute by remember { mutableStateOf<AuthRoute>(AuthRoute.Welcome) }
    var openingDone by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(uiState.operatingMode) {
        onRefreshPerms()
    }

    if (!openingDone) {
        RedRelayOpeningSequence(
            authChecking = uiState.checkingAuth,
            hubHealthy = uiState.hubHealthy,
            hubVersion = uiState.hubVersion,
            onCompleted = { openingDone = true }
        )
        return
    }

    if (!uiState.authenticated && !uiState.offlineLocalAccess) {
        AnimatedContent(
            targetState = authRoute,
            transitionSpec = {
                if (reducedMotion) {
                    fadeIn(snap()) togetherWith fadeOut(snap())
                } else {
                    (fadeIn(RrMotionTokens.snappySpring()) + scaleIn(RrMotionTokens.snappySpring(), initialScale = 0.985f)) togetherWith
                        fadeOut(RrMotionTokens.snappySpring())
                }
            },
            label = "authRoute"
        ) { route ->
            when (route) {
                AuthRoute.Welcome -> WelcomeScreen(
                    uiState = uiState,
                    onSelectMode = { vm.setOperatingMode(it) },
                    onGoLogin = { authRoute = AuthRoute.Login },
                    onGoSignup = { authRoute = AuthRoute.Signup },
                    onContinueLocalNode = { vm.enterOfflineLocalMode() },
                    onRecoverVault = { vm.recoverVaultConfigAndReset() }
                )
                AuthRoute.Login -> LoginScreen(
                    vm = vm,
                    onBack = { authRoute = AuthRoute.Welcome },
                    onGoSignup = { authRoute = AuthRoute.Signup },
                    onGoForgot = { authRoute = AuthRoute.ForgotPassword }
                )
                AuthRoute.Signup -> SignupScreen(
                    vm = vm,
                    onBack = { authRoute = AuthRoute.Welcome },
                    onGoLogin = { authRoute = AuthRoute.Login }
                )
                AuthRoute.ForgotPassword -> ForgotPasswordScreen(
                    vm = vm,
                    onBack = { authRoute = AuthRoute.Login }
                )
            }
        }
        return
    }

    var pendingPairCode by remember { mutableStateOf<String?>(null) }
    var pendingOauthSession by remember { mutableStateOf<String?>(null) }
    var pendingOauthError by remember { mutableStateOf<String?>(null) }
    var activeTabName by rememberSaveable { mutableStateOf(PrimaryTab.OVERVIEW.name) }
    val activeTab = PrimaryTab.entries.firstOrNull { it.name == activeTabName } ?: PrimaryTab.OVERVIEW
    var moreRoute by remember { mutableStateOf<MoreRoute>(MoreRoute.HubMenu) }
    var inspectedFleetNodeId by rememberSaveable { mutableStateOf<String?>(null) }
    var requestedFleetSection by rememberSaveable { mutableStateOf<String?>(null) }
    var requestedRedisSubTab by rememberSaveable { mutableStateOf<String?>(null) }
    val recentMoreIds = remember { mutableStateListOf<String>() }

    fun navigateMore(route: MoreRoute) {
        when (route) {
            is MoreRoute.Integrations -> {
                requestedFleetSection = route.initialTab
                inspectedFleetNodeId = null
                activeTabName = PrimaryTab.FLEET.name
                return
            }
            MoreRoute.DbLiveSwitch -> {
                requestedRedisSubTab = "db_switch"
                activeTabName = PrimaryTab.REDIS.name
                return
            }
            else -> Unit
        }
        if (route != MoreRoute.HubMenu && route !is MoreRoute.LegacyWebFallback) {
            recentMoreIds.remove(route.id)
            recentMoreIds.add(0, route.id)
            if (recentMoreIds.size > 4) recentMoreIds.removeAt(recentMoreIds.lastIndex)
        }
        activeTabName = PrimaryTab.MORE.name
        moreRoute = route
    }

    LaunchedEffect(deepLink) {
        if (deepLink != null) {
            activeTabName = deepLink.tab.name
            if (deepLink.nodeId != null) {
                vm.selectNode(deepLink.nodeId)
                inspectedFleetNodeId = deepLink.nodeId
            }
            when (val mr = deepLink.moreRoute) {
                is MoreRoute.Integrations -> {
                    requestedFleetSection = mr.initialTab
                    inspectedFleetNodeId = null
                    activeTabName = PrimaryTab.FLEET.name
                }
                MoreRoute.DbLiveSwitch -> {
                    requestedRedisSubTab = "db_switch"
                    activeTabName = PrimaryTab.REDIS.name
                }
                null -> Unit
                else -> navigateMore(mr)
            }
            if (!deepLink.pairCode.isNullOrBlank() && uiState.authenticated) {
                pendingPairCode = deepLink.pairCode
            }
            if (!deepLink.oauthSession.isNullOrBlank() || !deepLink.oauthError.isNullOrBlank()) {
                pendingOauthSession = deepLink.oauthSession
                pendingOauthError = deepLink.oauthError
            }
            onConsumeDeepLink()
        }
    }

    if (pendingPairCode != null) {
        RRConfirmationDialog(
            title = "Approve pairing code?",
            message = "A link asked to pair a device using code ${pendingPairCode}. " +
                "Only approve if you started this pairing yourself. " +
                "Approving links that device to your @${uiState.user?.username ?: "account"} workspace.",
            confirmLabel = "Approve Pairing",
            onConfirm = {
                vm.resolveExternalPairCode(pendingPairCode!!, approve = true)
                pendingPairCode = null
            },
            onDismiss = {
                // Cancel = do nothing (code stays unapproved, not rejected).
                pendingPairCode = null
            }
        )
    }

    BackHandler(enabled = activeTab == PrimaryTab.FLEET && inspectedFleetNodeId != null) {
        inspectedFleetNodeId = null
    }
    BackHandler(enabled = activeTab == PrimaryTab.MORE && moreRoute != MoreRoute.HubMenu) {
        moreRoute = MoreRoute.HubMenu
    }
    BackHandler(
        enabled = activeTab != PrimaryTab.OVERVIEW &&
            !(activeTab == PrimaryTab.FLEET && inspectedFleetNodeId != null) &&
            !(activeTab == PrimaryTab.MORE && moreRoute != MoreRoute.HubMenu)
    ) {
        activeTabName = PrimaryTab.OVERVIEW.name
    }

    val navItems = remember {
        listOf(
            NavDestinationItem(PrimaryTab.OVERVIEW, "Overview", Icons.Outlined.Dashboard, RrIconKind.CONTROLLER_MESH),
            NavDestinationItem(PrimaryTab.FLEET, "Fleet", Icons.Outlined.Devices, RrIconKind.FLEET_NODES),
            NavDestinationItem(PrimaryTab.LOCAL_NODE, "Local", Icons.Outlined.PhoneAndroid, RrIconKind.EDGE_PHONE),
            NavDestinationItem(PrimaryTab.REDIS, "Redis", Icons.Outlined.Storage, RrIconKind.REDIS_STUDIO),
            NavDestinationItem(PrimaryTab.MORE, "More", Icons.Outlined.GridView, null)
        )
    }

    fun selectPrimaryTab(tab: PrimaryTab) {
        if (tab == activeTab) {
            if (tab == PrimaryTab.FLEET) inspectedFleetNodeId = null
            if (tab == PrimaryTab.MORE) moreRoute = MoreRoute.HubMenu
        } else {
            activeTabName = tab.name
        }
    }

    RedRelayAtmosphericBackdrop(showSubtleTopWash = true) {
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val useDrawer = maxWidth >= 840.dp
            val useRail = maxWidth in 600.dp..839.dp
            val maxContentWidth = if (maxWidth >= 600.dp) 920.dp else maxWidth

            val workspaceContent: @Composable (Modifier) -> Unit = { mod ->
                Box(
                    modifier = mod.statusBarsPadding(),
                    contentAlignment = Alignment.TopCenter
                ) {
                    Box(modifier = Modifier.widthIn(max = maxContentWidth).fillMaxSize()) {
                        AnimatedContent(
                            targetState = activeTab,
                            transitionSpec = {
                                if (reducedMotion) {
                                    fadeIn(snap()) togetherWith fadeOut(snap())
                                } else {
                                    fadeIn(androidx.compose.animation.core.tween(110)) togetherWith
                                        fadeOut(androidx.compose.animation.core.tween(65))
                                }
                            },
                            label = "primaryTabTransition"
                        ) { tab ->
                            when (tab) {
                                PrimaryTab.OVERVIEW -> OverviewScreen(
                                    uiState = uiState,
                                    vm = vm,
                                    onOpenFleet = { activeTabName = PrimaryTab.FLEET.name },
                                    onOpenLocalNode = { activeTabName = PrimaryTab.LOCAL_NODE.name },
                                    onOpenRedis = { activeTabName = PrimaryTab.REDIS.name },
                                    onOpenBackups = { navigateMore(MoreRoute.Backups) },
                                    onOpenAlerts = { navigateMore(MoreRoute.Reliability) },
                                    onOpenProfile = { navigateMore(MoreRoute.AccountSecurity) },
                                    onOpenLogin = { authRoute = AuthRoute.Login; vm.logout() },
                                    onOpenGuides = { navigateMore(MoreRoute.GuidesAndStatus) },
                                    onOpenPerf = { navigateMore(MoreRoute.Performance) },
                                    onOpenLogs = { navigateMore(MoreRoute.ActivityLogs) },
                                    onOpenSettings = { navigateMore(MoreRoute.Settings) },
                                    onOpenRender = {
                                        requestedFleetSection = "render"
                                        inspectedFleetNodeId = null
                                        activeTabName = PrimaryTab.FLEET.name
                                    },
                                    onOpenGithub = {
                                        requestedFleetSection = "github"
                                        inspectedFleetNodeId = null
                                        activeTabName = PrimaryTab.FLEET.name
                                    },
                                    onOpenTokens = { navigateMore(MoreRoute.TokensAndApps) },
                                    onOpenDbSwitch = {
                                        requestedRedisSubTab = "db_switch"
                                        activeTabName = PrimaryTab.REDIS.name
                                    },
                                    onOpenAdminVault = {
                                        navigateMore(MoreRoute.LegacyWebFallback("${uiState.config.hubUrl}/console", "Founder Web Vault"))
                                    }
                                )
                                PrimaryTab.FLEET -> FleetScreen(
                                    uiState = uiState,
                                    vm = vm,
                                    inspectedNodeId = inspectedFleetNodeId,
                                    onInspectNode = { inspectedFleetNodeId = it },
                                    onOpenRedisForNode = { nid ->
                                        vm.selectNode(nid)
                                        inspectedFleetNodeId = null
                                        activeTabName = PrimaryTab.REDIS.name
                                    },
                                    onOpenBackupsForNode = { nid ->
                                        vm.selectNode(nid)
                                        navigateMore(MoreRoute.Backups)
                                    },
                                    onOpenRender = { requestedFleetSection = "render" },
                                    onOpenGithub = { requestedFleetSection = "github" },
                                    onOpenLogin = { authRoute = AuthRoute.Login; vm.logout() },
                                    initialSection = requestedFleetSection,
                                    onConsumeInitialSection = { requestedFleetSection = null }
                                )
                                PrimaryTab.LOCAL_NODE -> LocalNodeScreen(
                                    uiState = uiState,
                                    vm = vm,
                                    permStatus = permStatus,
                                    onRequestNotifications = onRequestNotificationPerm,
                                    onOpenPermissionCenter = { navigateMore(MoreRoute.Permissions) },
                                    onOpenDiagnostics = { navigateMore(MoreRoute.Diagnostics) }
                                )
                                PrimaryTab.REDIS -> RedisStudioScreen(
                                    uiState = uiState,
                                    onClearRequestedDb = { vm.clearRequestedRedisDb() },
                                    initialSubTab = requestedRedisSubTab,
                                    onConsumeInitialSubTab = { requestedRedisSubTab = null }
                                )
                                PrimaryTab.MORE -> AnimatedContent(
                                    targetState = moreRoute,
                                    transitionSpec = {
                                        if (reducedMotion) {
                                            fadeIn(snap()) togetherWith fadeOut(snap())
                                        } else {
                                            val isPop = targetState == MoreRoute.HubMenu && initialState != MoreRoute.HubMenu
                                            if (isPop) {
                                                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 5 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                                                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 3 } + fadeOut(RrMotionTokens.snappySpring()))
                                            } else {
                                                (slideInHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { it / 3 } + fadeIn(RrMotionTokens.snappySpring())) togetherWith
                                                    (slideOutHorizontally(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it / 5 } + fadeOut(RrMotionTokens.snappySpring()))
                                            }
                                        }
                                    },
                                    label = "moreRouteTransition"
                                ) { mr ->
                                    when (mr) {
                                    MoreRoute.HubMenu -> MoreMenuScreen(
                                        uiState = uiState,
                                        permStatus = permStatus,
                                        recentRouteIds = recentMoreIds,
                                        onNavigate = { navigateMore(it) }
                                    )
                                    MoreRoute.ActivityLogs -> ActivityLogsScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.Performance -> PerformanceScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.Reliability -> ReliabilityScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.Backups -> BackupsScreen(
                                        uiState = uiState,
                                        initialOauthSession = pendingOauthSession,
                                        initialOauthError = pendingOauthError,
                                        onConsumeOauth = { pendingOauthSession = null; pendingOauthError = null },
                                        onBack = { moreRoute = MoreRoute.HubMenu }
                                    )
                                    MoreRoute.TokensAndApps -> TokensAndAppsScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.DbLiveSwitch -> DbRegistryScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    is MoreRoute.Integrations -> IntegrationsScreen(uiState = uiState, initialTab = mr.initialTab, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.AccountSecurity -> AccountSecurityScreen(uiState = uiState, vm = vm, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.Permissions -> PermissionCenterScreen(
                                        uiState = uiState,
                                        permStatus = permStatus,
                                        onRequestNotifications = onRequestNotificationPerm,
                                        onRequestPhoneState = onRequestPhoneStatePerm,
                                        onRequestFineLocation = onRequestFineLocationPerm,
                                        onRequestBackgroundLocation = onRequestBackgroundLocationPerm,
                                        onRefreshPerms = onRefreshPerms,
                                        onBack = { moreRoute = MoreRoute.HubMenu }
                                    )
                                    MoreRoute.Diagnostics -> {
                                        val liveHw by vm.localHardwareFlow.collectAsState()
                                        val diagState = remember(uiState, liveHw) {
                                            if (liveHw.isNotEmpty()) uiState.copy(localHardware = liveHw) else uiState
                                        }
                                        HardwareDiagnosticsScreen(
                                            uiState = diagState,
                                            permStatus = permStatus,
                                            onOpenPermissionCenter = { navigateMore(MoreRoute.Permissions) },
                                            onBack = { moreRoute = MoreRoute.HubMenu }
                                        )
                                    }
                                    MoreRoute.Support -> SupportScreen(uiState = uiState, onBack = { moreRoute = MoreRoute.HubMenu })
                                    MoreRoute.GuidesAndStatus -> SetupGuidesAndStatusScreen(
                                        uiState = uiState,
                                        onBack = { moreRoute = MoreRoute.HubMenu },
                                        onOpenWebStatus = {
                                            navigateMore(MoreRoute.LegacyWebFallback("${uiState.config.hubUrl}/status", "Hub Status"))
                                        }
                                    )
                                    MoreRoute.Settings -> SettingsScreen(
                                        uiState = uiState,
                                        vm = vm,
                                        permStatus = permStatus,
                                        onOpenPermissionCenter = { navigateMore(MoreRoute.Permissions) },
                                        onOpenDiagnostics = { navigateMore(MoreRoute.Diagnostics) },
                                        onBack = { moreRoute = MoreRoute.HubMenu }
                                    )
                                        is MoreRoute.LegacyWebFallback -> ConsoleWebViewScreen(
                                            targetUrl = mr.url,
                                            homeUrl = "${uiState.config.hubUrl}/console",
                                            onUrlChange = {},
                                            onBack = { moreRoute = MoreRoute.HubMenu }
                                        )
                                    }
                                }
                            }
                        }

                        // Ultra-thin live sync laser sweep (isolated leaf recomposition!)
                        LiveSyncOverlay(
                            vm = vm,
                            modifier = Modifier.align(Alignment.TopCenter)
                        )

                        // Global Non-Blocking Toast Banner
                        val bannerMsg = uiState.globalError ?: uiState.globalSuccess
                        RRToast(
                            message = bannerMsg,
                            isError = uiState.globalError != null,
                            onDismiss = { vm.clearBanners() },
                            modifier = Modifier.align(Alignment.TopCenter)
                        )

                        // Telegram-style Live In-App Alert Drop Banner (Login, Security, Node & Cloud)
                        val liveAlertBanner by vm.inAppAlert.collectAsState()
                        RrInAppAlertDropBanner(
                            alert = liveAlertBanner,
                            onOpen = { deepLinkUri ->
                                vm.dismissInAppAlert()
                                parseRedRelayDeepLinkString(deepLinkUri)?.let { target ->
                                    activeTabName = target.tab.name
                                    if (target.nodeId != null) {
                                        vm.selectNode(target.nodeId)
                                        inspectedFleetNodeId = target.nodeId
                                    }
                                    when (val mr = target.moreRoute) {
                                        is MoreRoute.Integrations -> {
                                            requestedFleetSection = mr.initialTab
                                            inspectedFleetNodeId = null
                                            activeTabName = PrimaryTab.FLEET.name
                                        }
                                        MoreRoute.DbLiveSwitch -> {
                                            requestedRedisSubTab = "db_switch"
                                            activeTabName = PrimaryTab.REDIS.name
                                        }
                                        null -> Unit
                                        else -> navigateMore(mr)
                                    }
                                }
                            },
                            onDismiss = { vm.dismissInAppAlert() },
                            modifier = Modifier.align(Alignment.TopCenter)
                        )
                    }
                }
            }

            when {
                useDrawer -> {
                    val wsLabel = if (uiState.authenticated) "@${uiState.user?.username ?: "user"}" else "Offline Local"
                    val modeLabel = if (uiState.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) "Controller Only" else "Edge Node + Controller"
                    RRNavigationDrawer(
                        items = navItems,
                        selected = activeTab,
                        onSelect = ::selectPrimaryTab,
                        workspaceLabel = wsLabel,
                        modeLabel = modeLabel
                    ) {
                        workspaceContent(Modifier.fillMaxSize())
                    }
                }
                useRail -> {
                    Row(modifier = Modifier.fillMaxSize()) {
                        RRNavigationRail(
                            items = navItems,
                            selected = activeTab,
                            onSelect = ::selectPrimaryTab
                        )
                        workspaceContent(Modifier.weight(1f).fillMaxSize())
                    }
                }
                else -> {
                    Scaffold(
                        containerColor = Color.Transparent,
                        contentWindowInsets = WindowInsets(0, 0, 0, 0),
                        bottomBar = {
                            RRBottomNavigation(
                                items = navItems,
                                selected = activeTab,
                                onSelect = ::selectPrimaryTab
                            )
                        }
                    ) { innerPadding ->
                        workspaceContent(Modifier.fillMaxSize().padding(innerPadding))
                    }
                }
            }
        }
    }
}

@Composable
private fun LiveSyncOverlay(vm: RedRelayViewModel, modifier: Modifier = Modifier) {
    val syncing by vm.liveSyncInFlightFlow.collectAsState()
    RrSyncPulseStrip(visible = syncing, modifier = modifier)
}
