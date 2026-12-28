package com.redrelay.android.ui.state

import android.app.Application
import androidx.compose.runtime.Immutable
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.InAppAlertBannerData
import com.redrelay.android.core.MobileNotificationPrefs
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.core.RedRelayNotificationCenter
import com.redrelay.android.network.AppLiveWsClient
import com.redrelay.android.network.HubApiException
import com.redrelay.android.network.PairInitResult
import com.redrelay.android.ui.design.AdminPushNotifier
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.WebSessionCookieBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

@Immutable
data class HubUserProfile(
    val id: String = "",
    val username: String = "",
    val email: String = "",
    val isAdmin: Boolean = false,
    val isFounderEligible: Boolean = false,
    val displayName: String = "",
    val emailVerified: Boolean = false,
    val avatarStyle: String = "crimson",
    val avatarEmblem: String = "initials",
    val githubConnected: Boolean = false
)

@Immutable
data class RemoteNodeSummary(
    val nodeId: String,
    val nodeName: String,
    val runtimeType: String,
    val online: Boolean,
    val group: String,
    val tags: List<String>,
    val maintenance: Boolean,
    val agentVersion: String,
    val lastHeartbeatAt: String?,
    val openAlerts: Int,
    val activeApps: Int,
    val usedMemHuman: String,
    val maxMemHuman: String,
    val totalKeys: Long,
    val opsPerSec: Long,
    val hitRate: Double,
    val ewmaRttMs: Double?,
    val batteryPct: Int?,
    val tempC: Double?,
    val rawMap: Map<String, Any?>,
    val clientOrigin: String = "unknown"
)

@Immutable
data class TelemetrySample(
    val timestampMs: Long,
    val value: Float
)

@Immutable
data class LiveTelemetryBundle(
    val opsSeries: List<Float> = emptyList(),
    val writeInSeries: List<Float> = emptyList(),
    val readOutSeries: List<Float> = emptyList(),
    val deleteSeries: List<Float> = emptyList(),
    val cacheHitSeries: List<Float> = emptyList(),
    val memoryMbSeries: List<Float> = emptyList(),
    val memoryPctSeries: List<Float> = emptyList(),
    val downSpeedKbpsSeries: List<Float> = emptyList(),
    val upSpeedKbpsSeries: List<Float> = emptyList(),
    val hubToPhoneRttSeries: List<Float> = emptyList(),
    val sdkToHubRttSeries: List<Float> = emptyList(),
    val sdkE2eRttSeries: List<Float> = emptyList(),
    val redisExecMsSeries: List<Float> = emptyList(),
    val latestOpsPerSec: Float = 0f,
    val latestWriteInPerSec: Float = 0f,
    val latestReadOutPerSec: Float = 0f,
    val latestDeletesPerSec: Float = 0f,
    val totalWrites: Long = 0L,
    val totalReads: Long = 0L,
    val totalDeletes: Long = 0L,
    val totalCommands: Long = 0L,
    val latestCacheHitPct: Float = 100f,
    val hotCacheHitPct: Float? = null,
    val latestMemoryMb: Float = 0f,
    val maxMemoryMb: Float = 0f,
    val latestMemoryPct: Float = 0f,
    val latestDownKbps: Float = 0f,
    val latestUpKbps: Float = 0f,
    val latestHubPhoneRttMs: Float = 0f,
    val latestSdkHubRttMs: Float = 0f,
    val latestRedisExecMs: Float = 0f,
    val latestSdkE2eRttMs: Float = 0f,
    val sampleCount: Int = 0
)

@Immutable
data class RedRelayUiState(
    val checkingAuth: Boolean = true,
    val authenticated: Boolean = false,
    val offlineLocalAccess: Boolean = false,
    val user: HubUserProfile? = null,
    val hubHealthy: Boolean? = null,
    val hubVersion: String = "--",
    val operatingMode: String = ConfigManager.MODE_EDGE_AND_CONTROLLER,
    val themeMode: String = "dark",
    val config: RedRelayConfig = RedRelayConfig(),
    val nodes: List<RemoteNodeSummary> = emptyList(),
    val selectedNodeId: String? = null,
    val overviewData: Map<String, Any?>? = null,
    val announcement: Map<String, Any?>? = null,
    val announcementDismissedAt: String? = null,
    val requestedRedisDb: Int? = null,
    val localHardware: Map<String, Any?> = emptyMap(),
    val throughputHistory: List<Float> = emptyList(),
    val rttHistory: List<Float> = emptyList(),
    val throughputSamples: List<TelemetrySample> = emptyList(),
    val rttSamples: List<TelemetrySample> = emptyList(),
    val loadingNodes: Boolean = false,
    val liveStreamEnabled: Boolean = true,
    val liveIntervalSec: Int = 4,
    val lastSyncedAtMs: Long = 0L,
    val liveSyncInFlight: Boolean = false,
    val liveTelemetry: LiveTelemetryBundle = LiveTelemetryBundle(),
    val localLiveTelemetry: LiveTelemetryBundle = LiveTelemetryBundle(),
    val latestPerfData: Map<String, Any?>? = null,
    val activePairing: PairInitResult? = null,
    val pairingStatusMessage: String? = null,
    val vaultError: String? = null,
    val globalError: String? = null,
    val globalSuccess: String? = null
)

class RedRelayViewModel(application: Application) : AndroidViewModel(application) {
    private val app = application as RedRelayApp
    private val api = app.hubApi
    private val cfgMgr = app.configManager
    val notificationCenter = RedRelayNotificationCenter(application)
    val notifPrefs: StateFlow<MobileNotificationPrefs> = notificationCenter.prefs
    val inAppAlert: StateFlow<InAppAlertBannerData?> = notificationCenter.inAppBanner

    private val _liveSyncInFlight = MutableStateFlow(false)
    val liveSyncInFlightFlow: StateFlow<Boolean> = _liveSyncInFlight.asStateFlow()

    private val _localHardwareFlow = MutableStateFlow<Map<String, Any?>>(emptyMap())
    val localHardwareFlow: StateFlow<Map<String, Any?>> = _localHardwareFlow.asStateFlow()

    private val _localLiveTelemetryFlow = MutableStateFlow(LiveTelemetryBundle())
    val localLiveTelemetryFlow: StateFlow<LiveTelemetryBundle> = _localLiveTelemetryFlow.asStateFlow()

    private val initialCfgResult = runCatching { cfgMgr.load() }
    private val _ui = MutableStateFlow(
        RedRelayUiState(
            config = initialCfgResult.getOrNull() ?: RedRelayConfig(),
            operatingMode = initialCfgResult.getOrNull()?.operatingMode ?: ConfigManager.MODE_EDGE_AND_CONTROLLER,
            themeMode = initialCfgResult.getOrNull()?.themeMode?.takeIf { it in setOf("dark", "light", "system") } ?: "dark",
            vaultError = initialCfgResult.exceptionOrNull()?.message,
            globalError = initialCfgResult.exceptionOrNull()?.message
        )
    )
    val ui: StateFlow<RedRelayUiState> = _ui.asStateFlow()

    private var hardwarePollingJob: Job? = null
    private var liveDashboardJob: Job? = null
    private var alertWatcherJob: Job? = null
    private var pairPollJob: Job? = null
    private var refreshFleetJob: Job? = null
    private var selectNodeJob: Job? = null
    @Volatile private var isForeground: Boolean = true
    private var consecutiveSilentFailures: Int = 0
    private var prevRemoteNodeId: String? = null
    private var prevRemoteMs: Long = 0L
    private var prevRemoteWrites: Long = 0L
    private var prevRemoteReads: Long = 0L
    private var prevRemoteDeletes: Long = 0L
    private var prevRemoteTotal: Long = 0L
    private var prevLocalMs: Long = 0L
    private var prevLocalWrites: Long = 0L
    private var prevLocalReads: Long = 0L
    private var prevLocalDeletes: Long = 0L
    private var prevLocalTotal: Long = 0L
    private var lastForegroundUplinkPushMs: Long = 0L
    val appWsConnected: StateFlow<Boolean> = AppControlBus.wsConnected

    private val appLiveWs = AppLiveWsClient(
        app = app,
        onSnapshotSync = { snap -> handleAppWsSnapshot(snap) },
        onTelemetryEvent = { nid, data -> handleAppWsTelemetry(nid, data) },
        onNodeStatusEvent = { nid, data -> handleAppWsNodeStatus(nid, data) },
        onAlertEvent = { al -> handleAppWsAlert(al) },
        onAdminCommand = { cmd, payload -> handleRemoteAdminCommand(cmd, payload) },
        onAdminAlert = { title, body, sev -> AdminPushNotifier.showSystemAlert(app, title, body, sev) }
    )

    init {
        AppControlBus.init(app)
        AppControlBus.onManualRecheck = {
            appLiveWs.forceReconnect()
            refreshFleetAndOverview(silent = true)
        }
        api.onUnauthorized = {
            _ui.update { cur ->
                if (!cur.authenticated) cur else cur.copy(
                    authenticated = false,
                    user = null,
                    nodes = emptyList(),
                    selectedNodeId = null,
                    overviewData = null,
                    globalError = "Session expired. Please sign in again."
                )
            }
        }
        api.onCookieStorageError = { msg ->
            _ui.update { it.copy(globalError = "Session security warning: $msg") }
        }
        bootstrap()
    }

    fun bootstrap() {
        viewModelScope.launch {
            _ui.update { it.copy(checkingAuth = true, globalError = null) }
            refreshLocalTelemetry()
            val health = runCatching { api.getPublicHealth() }.getOrNull()
            val annRes = runCatching { api.getPublicAnnouncement() }.getOrNull()
            val me = runCatching { api.getMe() }.getOrNull()
            val authed = me?.get("authenticated") == true
            if (authed) WebSessionCookieBridge.syncHubToWebView(app)
            val userMap = me?.get("user") as? Map<*, *>
            val user = if (authed && userMap != null) {
                val pm = userMap["profileMeta"] as? Map<*, *>
                val ga = userMap["githubAuth"] as? Map<*, *>
                HubUserProfile(
                    id = userMap["id"]?.toString().orEmpty(),
                    username = userMap["username"]?.toString().orEmpty(),
                    email = userMap["email"]?.toString().orEmpty(),
                    isAdmin = userMap["isAdmin"] == true,
                    isFounderEligible = userMap["isFounderEligible"] == true,
                    displayName = pm?.get("displayName")?.toString().orEmpty(),
                    emailVerified = (userMap["emailVerified"] == true) || !userMap["emailVerifiedAt"]?.toString().isNullOrBlank() || LiveUiCache.isEmailVerified(userMap["id"]?.toString(), userMap["username"]?.toString(), userMap["email"]?.toString()),
                    avatarStyle = pm?.get("avatarStyle")?.toString() ?: "crimson",
                    avatarEmblem = pm?.get("avatarEmblem")?.toString() ?: "initials",
                    githubConnected = ga?.get("connected") == true
                )
            } else null

            _ui.update {
                it.copy(
                    checkingAuth = false,
                    authenticated = authed,
                    offlineLocalAccess = if (authed) false else it.offlineLocalAccess,
                    user = user,
                    hubHealthy = health?.get("ok") == true,
                    hubVersion = health?.get("version")?.toString() ?: "--",
                    announcement = annRes
                )
            }
            if (authed) {
                appLiveWs.start()
                refreshFleetAndOverview()
                startLiveDashboardLoop()
                startAlertWatcherLoop()
            }
            startLocalTelemetryMonitor()
        }
    }

    fun setForegroundActive(active: Boolean) {
        if (isForeground == active) return
        isForeground = active
        if (active) {
            startLocalTelemetryMonitor()
            if (_ui.value.authenticated) {
                appLiveWs.start()
                if (!AppControlBus.wsConnected.value) {
                    val ageMs = System.currentTimeMillis() - _ui.value.lastSyncedAtMs
                    if (ageMs > 3_000L) refreshFleetAndOverview(silent = true)
                } else {
                    appLiveWs.requestSync()
                }
                startLiveDashboardLoop()
                startAlertWatcherLoop()
            }
        } else {
            liveDashboardJob?.cancel()
            hardwarePollingJob?.cancel()
            appLiveWs.stop()
            if (_ui.value.authenticated && notificationCenter.prefs.value.enabled) {
                startAlertWatcherLoop()
            }
        }
    }

    fun dismissInAppAlert() = notificationCenter.dismissInAppBanner()

    fun updateNotificationPrefs(mutate: (MobileNotificationPrefs) -> MobileNotificationPrefs) {
        notificationCenter.updatePrefs(mutate)
        if (_ui.value.authenticated && notificationCenter.prefs.value.enabled) {
            startAlertWatcherLoop()
        } else {
            alertWatcherJob?.cancel()
        }
    }

    fun sendTestMobileNotification() {
        notificationCenter.sendTestNotification(_ui.value.user?.username ?: "workspace")
    }

    private fun startAlertWatcherLoop() {
        alertWatcherJob?.cancel()
        if (!_ui.value.authenticated || !notificationCenter.prefs.value.enabled) return
        alertWatcherJob = viewModelScope.launch(Dispatchers.IO) {
            while (isActive && _ui.value.authenticated && notificationCenter.prefs.value.enabled) {
                // Only hit HTTP alert polling as fallback when /ws/app is offline or app is backgrounded
                if (!isForeground || !AppControlBus.wsConnected.value) {
                    pollHubAlertsForNotifications()
                }
                delay(if (isForeground) 8_000L else 20_000L)
            }
        }
    }

    @Suppress("UNCHECKED_CAST")
    private suspend fun pollHubAlertsForNotifications() {
        if (!_ui.value.authenticated) return
        val activeNode = activeRemoteNode()
        runCatching {
            coroutineScope {
                val sessDef = async { runCatching { api.getSessions() }.getOrNull() }
                val logsDef = async { runCatching { api.getActivityLogsFull(limit = 15) }.getOrNull() }
                val alertDef = if (activeNode != null) {
                    async { runCatching { api.getNodeAlertsOverview(activeNode.nodeId) }.getOrNull() }
                } else null

                val sessions = sessDef.await()?.get("sessions") as? List<Map<*, *>>
                val logs = logsDef.await()?.get("logs") as? List<Map<*, *>>
                val alerts = alertDef?.await()?.get("alerts") as? List<Map<*, *>>
                notificationCenter.processHubPoll(sessions, logs, alerts, activeNode?.nodeName)
            }
        }
    }

    fun toggleLiveStream() {
        val next = !_ui.value.liveStreamEnabled
        _ui.update { it.copy(liveStreamEnabled = next) }
        if (next) {
            refreshFleetAndOverview(silent = true)
            startLiveDashboardLoop()
        } else {
            liveDashboardJob?.cancel()
        }
    }

    fun setLiveIntervalSec(sec: Int) {
        val clean = if (sec <= 0) 0 else sec.coerceIn(2, 60)
        _ui.update {
            it.copy(
                liveStreamEnabled = clean > 0,
                liveIntervalSec = if (clean > 0) clean else it.liveIntervalSec
            )
        }
        if (clean > 0) {
            refreshFleetAndOverview(silent = true)
            startLiveDashboardLoop()
        } else {
            liveDashboardJob?.cancel()
        }
    }

    private fun startLiveDashboardLoop() {
        liveDashboardJob?.cancel()
        if (!isForeground || !_ui.value.authenticated || !_ui.value.liveStreamEnabled) return
        liveDashboardJob = viewModelScope.launch {
            while (isActive && isForeground && _ui.value.authenticated && _ui.value.liveStreamEnabled) {
                val waitMs = _ui.value.liveIntervalSec.coerceIn(2, 60) * 1000L
                delay(waitMs)
                if (isForeground && _ui.value.authenticated && _ui.value.liveStreamEnabled) {
                    // PURE WS-FIRST: skip HTTP polling when /ws/app is live; HTTP runs ONLY as fallback!
                    if (!AppControlBus.wsConnected.value) {
                        refreshFleetAndOverview(silent = true)
                    } else {
                        appLiveWs.reportLocalState(_ui.value.operatingMode)
                    }
                }
            }
        }
    }

    private fun startLocalTelemetryMonitor() {
        hardwarePollingJob?.cancel()
        if (!isForeground) return
        hardwarePollingJob = viewModelScope.launch(Dispatchers.IO) {
            while (isActive && isForeground) {
                refreshLocalTelemetry()
                delay(4000)
            }
        }
    }

    private fun parseHumanBytesLocal(raw: String?): Double {
        val clean = raw?.trim().orEmpty()
        if (clean.isBlank() || clean == "--") return 0.0
        val m = Regex("^([0-9]+(?:\\.[0-9]+)?)\\s*([a-zA-Z]*)$").find(clean) ?: return 0.0
        val num = m.groupValues[1].toDoubleOrNull() ?: return 0.0
        val unit = m.groupValues[2].lowercase()
        val mult = when {
            unit.startsWith("g") -> 1024.0 * 1024.0 * 1024.0
            unit.startsWith("m") -> 1024.0 * 1024.0
            unit.startsWith("k") -> 1024.0
            else -> 1.0
        }
        return num * mult
    }

    private fun refreshLocalTelemetry() {
        val cfgRes = runCatching { cfgMgr.loadCached() }
        val cfg = cfgRes.getOrNull()
        val activeCfg = cfg ?: _ui.value.config
        val hw = app.telemetryCollector.collect(activeCfg)
        val now = System.currentTimeMillis()
        val rtRunning = RedRelayForegroundService.runtimeState.value.running

        val curW = app.redisManager.writesCount.get()
        val curR = app.redisManager.readsCount.get()
        val curD = app.redisManager.deletesCount.get()
        val curT = app.redisManager.totalCommands.get()

        val dtSec = if (prevLocalMs > 0L) ((now - prevLocalMs) / 1000.0).coerceIn(1.0, 30.0) else 2.5
        val wRate = if (prevLocalMs > 0L && curW >= prevLocalWrites) ((curW - prevLocalWrites) / dtSec).toFloat() else 0f
        val rRate = if (prevLocalMs > 0L && curR >= prevLocalReads) ((curR - prevLocalReads) / dtSec).toFloat() else 0f
        val dRate = if (prevLocalMs > 0L && curD >= prevLocalDeletes) ((curD - prevLocalDeletes) / dtSec).toFloat() else 0f
        val tRate = if (prevLocalMs > 0L && curT >= prevLocalTotal) ((curT - prevLocalTotal) / dtSec).toFloat() else 0f

        prevLocalMs = now
        prevLocalWrites = curW
        prevLocalReads = curR
        prevLocalDeletes = curD
        prevLocalTotal = curT

        val summary = if (rtRunning) runCatching { app.redisManager.getRedisSummary() }.getOrNull() else null
        val reportedOps = (summary?.get("opsPerSec") as? Number)?.toFloat() ?: 0f
        val opsRate = maxOf(reportedOps, tRate, wRate + rRate + dRate)
        val hitRate = (summary?.get("hitRate") as? Number)?.toFloat() ?: 100f
        val usedBytes = (summary?.get("usedMemoryBytes") as? Number)?.toDouble() ?: 0.0
        val maxBytesRaw = (summary?.get("maxMemoryBytes") as? Number)?.toDouble() ?: 0.0
        val maxBytes = if (maxBytesRaw > 0.0) maxBytesRaw else parseHumanBytesLocal(activeCfg.redisMaxMemory)
        val usedMb = (usedBytes / (1024.0 * 1024.0)).toFloat()
        val maxMb = (maxBytes / (1024.0 * 1024.0)).toFloat()
        val memPct = if (maxBytes > 0.0) ((usedBytes / maxBytes) * 100.0).toFloat().coerceIn(0f, 100f) else 0f
        val statsMap = summary?.get("stats") as? Map<*, *>
        val avgExecMs = (statsMap?.get("avgExecMs") as? Number)?.toFloat() ?: 0f

        val net = hw["network"] as? Map<*, *>
        val speed = net?.get("speed") as? Map<*, *>
        val downKbps = (((speed?.get("downloadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()
        val upKbps = (((speed?.get("uploadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()

        // While foregrounded and linked, push fresh telemetry every ~8s so remote dashboards stay real-time too.
        if (isForeground && rtRunning && app.hubUplink.status.value.connected && now - lastForegroundUplinkPushMs >= 8_000L) {
            lastForegroundUplinkPushMs = now
            viewModelScope.launch(Dispatchers.IO) { runCatching { app.hubUplink.pushTelemetry() } }
        }

        val prevB = _localLiveTelemetryFlow.value
        val nextLocalBundle = prevB.copy(
            opsSeries = (prevB.opsSeries + opsRate).takeLast(28),
            writeInSeries = (prevB.writeInSeries + wRate).takeLast(28),
            readOutSeries = (prevB.readOutSeries + rRate).takeLast(28),
            deleteSeries = (prevB.deleteSeries + dRate).takeLast(28),
            cacheHitSeries = (prevB.cacheHitSeries + hitRate).takeLast(28),
            memoryMbSeries = (prevB.memoryMbSeries + usedMb).takeLast(28),
            memoryPctSeries = (prevB.memoryPctSeries + memPct).takeLast(28),
            downSpeedKbpsSeries = (prevB.downSpeedKbpsSeries + downKbps).takeLast(28),
            upSpeedKbpsSeries = (prevB.upSpeedKbpsSeries + upKbps).takeLast(28),
            redisExecMsSeries = (prevB.redisExecMsSeries + avgExecMs).takeLast(28),
            latestOpsPerSec = opsRate,
            latestWriteInPerSec = wRate,
            latestReadOutPerSec = rRate,
            latestDeletesPerSec = dRate,
            totalWrites = curW,
            totalReads = curR,
            totalDeletes = curD,
            totalCommands = curT,
            latestCacheHitPct = hitRate,
            latestMemoryMb = usedMb,
            maxMemoryMb = maxMb,
            latestMemoryPct = memPct,
            latestDownKbps = downKbps,
            latestUpKbps = upKbps,
            latestRedisExecMs = avgExecMs,
            sampleCount = prevB.sampleCount + 1
        )
        _localHardwareFlow.value = hw
        _localLiveTelemetryFlow.value = nextLocalBundle

        val vErr = cfgRes.exceptionOrNull()?.message
        val curUi = _ui.value
        val needsRootUpdate = !curUi.authenticated ||
            curUi.localHardware.isEmpty() ||
            curUi.vaultError != vErr ||
            (cfg != null && (curUi.config != cfg || curUi.operatingMode != cfg.operatingMode))

        if (needsRootUpdate) {
            _ui.update { cur ->
                if (cfg != null) {
                    cur.copy(config = cfg, operatingMode = cfg.operatingMode, localHardware = hw, localLiveTelemetry = nextLocalBundle, vaultError = null)
                } else {
                    cur.copy(localHardware = hw, localLiveTelemetry = nextLocalBundle, vaultError = vErr)
                }
            }
        }
    }

    fun recoverVaultConfigAndReset() {
        runCatching { cfgMgr.quarantineCorruptConfigAndReset() }
            .onSuccess { fresh ->
                _ui.update {
                    it.copy(
                        config = fresh,
                        operatingMode = fresh.operatingMode,
                        vaultError = null,
                        globalError = null,
                        globalSuccess = "Quarantined unreadable config backup and provisioned sealed node config."
                    )
                }
            }
            .onFailure { e ->
                showError("Failed to reset Keystore config: ${e.message}")
            }
    }

    fun setOperatingMode(mode: String) {
        val clean = if (mode == ConfigManager.MODE_CONTROLLER_ONLY) {
            ConfigManager.MODE_CONTROLLER_ONLY
        } else {
            ConfigManager.MODE_EDGE_AND_CONTROLLER
        }
        val res = runCatching {
            val cfg = cfgMgr.load()
            cfg.operatingMode = clean
            cfgMgr.save(cfg)
            cfg
        }
        res.onFailure { e ->
            showError("Failed to save operating mode: ${e.message}")
            return
        }
        val cfg = res.getOrThrow()
        if (clean == ConfigManager.MODE_CONTROLLER_ONLY && RedRelayForegroundService.runtimeState.value.running) {
            RedRelayForegroundService.stopService(app)
        }
        _ui.update {
            it.copy(
                operatingMode = clean,
                config = cfg,
                vaultError = null,
                globalSuccess = if (clean == ConfigManager.MODE_CONTROLLER_ONLY) {
                    "Switched to Controller-Only Mode (local Edge Node stopped)"
                } else {
                    "Switched to Edge Node + Controller Mode"
                }
            )
        }
    }

    fun setThemeMode(mode: String) {
        val clean = when (mode.lowercase()) {
            "light" -> "light"
            "system" -> "system"
            else -> "dark"
        }
        val res = runCatching {
            val cfg = cfgMgr.load()
            cfg.themeMode = clean
            cfgMgr.save(cfg)
            cfg
        }
        res.onFailure { e ->
            showError("Failed to save appearance preference: ${e.message}")
            return
        }
        val cfg = res.getOrThrow()
        _ui.update {
            it.copy(
                themeMode = clean,
                config = cfg,
                vaultError = null
            )
        }
    }

    fun enterOfflineLocalMode() {
        _ui.update { it.copy(offlineLocalAccess = true, globalError = null) }
    }

    fun dismissAnnouncement(updatedAt: String) {
        _ui.update { it.copy(announcementDismissedAt = updatedAt) }
    }

    fun requestOpenRedisDb(db: Int) {
        _ui.update { it.copy(requestedRedisDb = db.coerceIn(0, 31)) }
    }

    fun clearRequestedRedisDb() {
        _ui.update { it.copy(requestedRedisDb = null) }
    }

    fun clearBanners() {
        _ui.update { it.copy(globalError = null, globalSuccess = null) }
    }

    fun markEmailVerified(newEmail: String? = null) {
        val curUser = _ui.value.user
        LiveUiCache.markEmailVerified(curUser?.id, curUser?.username, newEmail ?: curUser?.email)
        _ui.update { cur ->
            val u = cur.user ?: return@update cur
            cur.copy(user = u.copy(emailVerified = true, email = newEmail?.takeIf { it.isNotBlank() } ?: u.email))
        }
    }

    fun updateLocalUserProfile(displayName: String? = null, avatarStyle: String? = null, avatarEmblem: String? = null) {
        _ui.update { cur ->
            val u = cur.user ?: return@update cur
            val next = u.copy(
                displayName = displayName ?: u.displayName,
                avatarStyle = avatarStyle?.takeIf { it.isNotBlank() } ?: u.avatarStyle,
                avatarEmblem = avatarEmblem?.takeIf { it.isNotBlank() } ?: u.avatarEmblem
            )
            if (next == u) cur else cur.copy(user = next)
        }
    }

    fun showError(msg: String) { if (msg.contains("was cancelled", ignoreCase = true)) return; _ui.update { it.copy(globalError = msg, globalSuccess = null) } }
    fun showSuccess(msg: String) = _ui.update { it.copy(globalSuccess = msg, globalError = null) }

    private fun parseUserProfile(u: Map<*, *>?): HubUserProfile {
        val pm = u?.get("profileMeta") as? Map<*, *>
        val ga = u?.get("githubAuth") as? Map<*, *>
        return HubUserProfile(
            id = u?.get("id")?.toString().orEmpty(),
            username = u?.get("username")?.toString().orEmpty(),
            email = u?.get("email")?.toString().orEmpty(),
            isAdmin = u?.get("isAdmin") == true,
            isFounderEligible = u?.get("isFounderEligible") == true,
            displayName = pm?.get("displayName")?.toString().orEmpty(),
            emailVerified = (u?.get("emailVerified") == true) || !u?.get("emailVerifiedAt")?.toString().isNullOrBlank() || LiveUiCache.isEmailVerified(u?.get("id")?.toString(), u?.get("username")?.toString(), u?.get("email")?.toString()),
            avatarStyle = pm?.get("avatarStyle")?.toString() ?: "crimson",
            avatarEmblem = pm?.get("avatarEmblem")?.toString() ?: "initials",
            githubConnected = ga?.get("connected") == true
        )
    }

    // --- Authentication ---
    suspend fun login(identifier: String, password: String): Result<Unit> = runApiCall {
        val res = api.login(identifier.trim(), password, acceptedTerms = true)
        WebSessionCookieBridge.syncHubToWebView(app)
        val meUser = runCatching { api.getMe() }.getOrNull()?.get("user") as? Map<*, *>
        val u = meUser ?: (res["user"] as? Map<*, *>)
        _ui.update {
            it.copy(
                authenticated = true,
                offlineLocalAccess = false,
                user = parseUserProfile(u)
            )
        }
        appLiveWs.start()
        refreshFleetAndOverview()
        startLiveDashboardLoop()
        startAlertWatcherLoop()
    }

    suspend fun signup(username: String, email: String, password: String): Result<Unit> = runApiCall {
        val res = api.signup(username.trim(), email.trim(), password, acceptedTerms = true)
        WebSessionCookieBridge.syncHubToWebView(app)
        val meUser = runCatching { api.getMe() }.getOrNull()?.get("user") as? Map<*, *>
        val u = meUser ?: (res["user"] as? Map<*, *>)
        _ui.update {
            it.copy(
                authenticated = true,
                offlineLocalAccess = false,
                user = parseUserProfile(u)
            )
        }
        refreshFleetAndOverview()
        startLiveDashboardLoop()
        startAlertWatcherLoop()
    }

    suspend fun checkUsername(username: String): Map<String, Any?> = api.checkUsername(username)
    suspend fun forgotPassword(identifier: String): Map<String, Any?> = api.forgotPassword(identifier)
    suspend fun resetPassword(identifier: String, code: String, newPw: String): Map<String, Any?> =
        api.resetPassword(identifier, code, newPw)

    fun logout() {
        appLiveWs.stop()
        AppControlBus.clearSessionGates()
        liveDashboardJob?.cancel()
        alertWatcherJob?.cancel()
        notificationCenter.resetSessionBaseline()
        LiveUiCache.clearAll()
        viewModelScope.launch {
            api.logout()
            WebSessionCookieBridge.clearAll()
            _ui.update {
                it.copy(
                    authenticated = false,
                    offlineLocalAccess = false,
                    user = null,
                    nodes = emptyList(),
                    selectedNodeId = null,
                    overviewData = null
                )
            }
        }
    }

    // --- Fleet & Overview ---
    @Suppress("UNCHECKED_CAST")
    fun refreshFleetAndOverview(silent: Boolean = true) {
        if (!_ui.value.authenticated) return
        if (silent && refreshFleetJob?.isActive == true) return
        if (!silent) refreshFleetJob?.cancel()
        refreshFleetJob = viewModelScope.launch {
            _liveSyncInFlight.value = true
            if (!silent && _ui.value.nodes.isEmpty()) {
                _ui.update { it.copy(loadingNodes = true) }
            }
            try {
                val preSelectedId = _ui.value.selectedNodeId
                val tReqStart = System.currentTimeMillis()
                val (nodesRes, preOvResult, prePerfResult) = coroutineScope {
                    val nDef = async { api.getNodes() }
                    val oDef = if (!preSelectedId.isNullOrBlank()) {
                        async { runCatching { api.getOverviewCommandCenter(preSelectedId) } }
                    } else null
                    val pDef = if (!preSelectedId.isNullOrBlank()) {
                        async { runCatching { api.getNodePerformance(preSelectedId) } }
                    } else null
                    Triple(nDef.await(), oDef?.await(), pDef?.await())
                }
                val clientToHubRttMs = (System.currentTimeMillis() - tReqStart).coerceIn(4L, 5000L)
                val rawList = (nodesRes["nodes"] as? List<Map<String, Any?>>).orEmpty()
                val mapped = rawList.map { n ->
                    val redis = n["redis"] as? Map<*, *>
                    val tel = n["telemetry"] as? Map<*, *>
                    val bat = tel?.get("battery") as? Map<*, *>
                    val tmp = tel?.get("temperature") as? Map<*, *>
                    val lat = n["latency"] as? Map<*, *>
                    RemoteNodeSummary(
                        nodeId = n["nodeId"]?.toString().orEmpty(),
                        nodeName = n["nodeName"]?.toString() ?: "Unnamed Node",
                        runtimeType = n["runtimeType"]?.toString() ?: "termux",
                        online = n["online"] == true,
                        group = n["group"]?.toString() ?: "default",
                        tags = (n["tags"] as? List<*>)?.mapNotNull { it?.toString() } ?: emptyList(),
                        maintenance = n["maintenance"] == true,
                        agentVersion = n["agentVersion"]?.toString() ?: "--",
                        lastHeartbeatAt = n["lastHeartbeatAt"]?.toString(),
                        openAlerts = (n["openAlerts"] as? Number)?.toInt() ?: 0,
                        activeApps = (n["activeAppConnections"] as? Number)?.toInt() ?: 0,
                        usedMemHuman = redis?.get("usedMemoryHuman")?.toString() ?: "0B",
                        maxMemHuman = redis?.get("maxMemoryHuman")?.toString() ?: "--",
                        totalKeys = (redis?.get("totalKeys") as? Number)?.toLong() ?: 0L,
                        opsPerSec = (redis?.get("opsPerSec") as? Number)?.toLong() ?: 0L,
                        hitRate = (redis?.get("hitRate") as? Number)?.toDouble() ?: 100.0,
                        ewmaRttMs = (lat?.get("ewmaRttMs") as? Number)?.toDouble(),
                        batteryPct = (bat?.get("percentage") as? Number)?.toInt(),
                        tempC = (tmp?.get("highestReliableC") as? Number)?.toDouble() ?: (bat?.get("tempC") as? Number)?.toDouble(),
                        rawMap = n,
                        clientOrigin = n["clientOrigin"]?.toString() ?: "unknown"
                    )
                }

                val activeId = _ui.value.selectedNodeId?.takeIf { id -> mapped.any { it.nodeId == id } }
                    ?: mapped.firstOrNull { it.nodeId == _ui.value.config.nodeId }?.nodeId
                    ?: mapped.firstOrNull { it.online }?.nodeId
                    ?: mapped.firstOrNull()?.nodeId

                val (ovResult, perfResult) = if (activeId != null && activeId == preSelectedId && preOvResult != null && prePerfResult != null) {
                    preOvResult to prePerfResult
                } else if (!activeId.isNullOrBlank()) {
                    coroutineScope {
                        val oDef = async { runCatching { api.getOverviewCommandCenter(activeId) } }
                        val pDef = async { runCatching { api.getNodePerformance(activeId) } }
                        oDef.await() to pDef.await()
                    }
                } else {
                    Result.success(emptyMap<String, Any?>()) to Result.success(emptyMap<String, Any?>())
                }

                val ovErr = ovResult.exceptionOrNull()
                if (ovErr is CancellationException) throw ovErr
                val perfErr = perfResult.exceptionOrNull()
                if (perfErr is CancellationException) throw perfErr
                val ovWarning = if (silent) null else ovErr?.let { e ->
                    if ((e as? HubApiException)?.statusCode == 401) null
                    else (e.message ?: "Failed to refresh overview command center")
                }
                val ovRes = ovResult.getOrNull()
                val perfRes = perfResult.getOrNull()
                val activeNode = mapped.firstOrNull { it.nodeId == activeId }

                val now = System.currentTimeMillis()
                consecutiveSilentFailures = 0
                notificationCenter.processNodeTransitions(mapped)

                val nodeSwitched = activeId != prevRemoteNodeId
                if (nodeSwitched) {
                    prevRemoteNodeId = activeId
                    prevRemoteMs = 0L
                    prevRemoteWrites = 0L
                    prevRemoteReads = 0L
                    prevRemoteDeletes = 0L
                    prevRemoteTotal = 0L
                }

                val isThisPhone = activeNode != null && activeNode.nodeId == _ui.value.config.nodeId &&
                    RedRelayForegroundService.runtimeState.value.running
                val localB = _localLiveTelemetryFlow.value

                val rawRedis = (activeNode?.rawMap?.get("redis") as? Map<*, *>) ?: (perfRes?.get("redis") as? Map<*, *>)
                val rawStats = rawRedis?.get("stats") as? Map<*, *>
                val curWrites = if (isThisPhone) localB.totalWrites else ((rawStats?.get("writes") as? Number)?.toLong() ?: prevRemoteWrites)
                val curReads = if (isThisPhone) localB.totalReads else ((rawStats?.get("reads") as? Number)?.toLong() ?: prevRemoteReads)
                val curDeletes = if (isThisPhone) localB.totalDeletes else ((rawStats?.get("deletes") as? Number)?.toLong() ?: prevRemoteDeletes)
                val curTotal = if (isThisPhone) localB.totalCommands else ((rawStats?.get("totalCommands") as? Number)?.toLong() ?: (curWrites + curReads + curDeletes))

                val dtSec = if (prevRemoteMs > 0L) ((now - prevRemoteMs) / 1000.0).coerceIn(1.0, 60.0) else 3.0
                val writeRate = if (isThisPhone) localB.latestWriteInPerSec
                    else if (prevRemoteMs > 0L && curWrites >= prevRemoteWrites) ((curWrites - prevRemoteWrites) / dtSec).toFloat() else 0f
                val readRate = if (isThisPhone) localB.latestReadOutPerSec
                    else if (prevRemoteMs > 0L && curReads >= prevRemoteReads) ((curReads - prevRemoteReads) / dtSec).toFloat() else 0f
                val delRate = if (isThisPhone) localB.latestDeletesPerSec
                    else if (prevRemoteMs > 0L && curDeletes >= prevRemoteDeletes) ((curDeletes - prevRemoteDeletes) / dtSec).toFloat() else 0f
                val deltaOps = if (prevRemoteMs > 0L && curTotal >= prevRemoteTotal) ((curTotal - prevRemoteTotal) / dtSec).toFloat() else 0f
                val reportedOps = if (isThisPhone) localB.latestOpsPerSec else ((rawRedis?.get("opsPerSec") as? Number)?.toFloat() ?: activeNode?.opsPerSec?.toFloat() ?: 0f)
                val opsRate = maxOf(reportedOps, deltaOps, writeRate + readRate + delRate)

                prevRemoteMs = now
                prevRemoteWrites = curWrites
                prevRemoteReads = curReads
                prevRemoteDeletes = curDeletes
                prevRemoteTotal = curTotal

                val cacheHitPct = if (isThisPhone) localB.latestCacheHitPct
                    else ((rawRedis?.get("hitRate") as? Number)?.toFloat() ?: activeNode?.hitRate?.toFloat() ?: 100f)
                val hotCacheMap = perfRes?.get("hotCache") as? Map<*, *>
                val hotCachePct = (hotCacheMap?.get("hitRatePct") as? Number)?.toFloat()

                val usedBytes = if (isThisPhone) localB.latestMemoryMb * 1024.0 * 1024.0
                    else ((rawRedis?.get("usedMemoryBytes") as? Number)?.toDouble() ?: parseHumanBytesLocal(activeNode?.usedMemHuman))
                val maxBytesRaw = (rawRedis?.get("maxMemoryBytes") as? Number)?.toDouble() ?: 0.0
                val maxBytes = if (isThisPhone && localB.maxMemoryMb > 0f) localB.maxMemoryMb * 1024.0 * 1024.0
                    else if (maxBytesRaw > 0.0) maxBytesRaw else parseHumanBytesLocal(activeNode?.maxMemHuman)
                val memMb = (usedBytes / (1024.0 * 1024.0)).toFloat()
                val maxMemMb = (maxBytes / (1024.0 * 1024.0)).toFloat()
                val memPct = if (maxBytes > 0.0) ((usedBytes / maxBytes) * 100.0).toFloat().coerceIn(0f, 100f) else 0f

                val remoteTel = activeNode?.rawMap?.get("telemetry") as? Map<*, *>
                val remoteNet = remoteTel?.get("network") as? Map<*, *>
                val remoteSpeed = remoteNet?.get("speed") as? Map<*, *>
                val downKbps = if (isThisPhone) localB.latestDownKbps
                    else (((remoteSpeed?.get("downloadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()
                val upKbps = if (isThisPhone) localB.latestUpKbps
                    else (((remoteSpeed?.get("uploadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()

                val latMap = perfRes?.get("latency") as? Map<*, *>
                val waterfalls = (latMap?.get("waterfalls") as? List<Map<*, *>>).orEmpty()
                val latestWf = waterfalls.firstOrNull()
                val hubAgentStat = latMap?.get("hub_agent_rtt_ms") as? Map<*, *>
                val redisStat = latMap?.get("redis_ms") as? Map<*, *>
                val e2eStat = (latMap?.get("e2e_ms") ?: latMap?.get("total_ms")) as? Map<*, *>

                val hubPhoneRtt = (latestWf?.get("hub_agent_rtt_ms") as? Number)?.toFloat()
                    ?: (hubAgentStat?.get("p50") as? Number)?.toFloat()
                    ?: activeNode?.ewmaRttMs?.toFloat()
                    ?: 0f
                val redisExecMs = (latestWf?.get("redis_ms") as? Number)?.toFloat()
                    ?: (redisStat?.get("p50") as? Number)?.toFloat()
                    ?: if (isThisPhone) localB.latestRedisExecMs else ((rawStats?.get("avgExecMs") as? Number)?.toFloat() ?: 0f)
                val hubProcMs = (latestWf?.get("hub_processing_ms") as? Number)?.toFloat() ?: 1.2f
                val sdkToHubMs = (latestWf?.get("sdk_to_hub_ms") as? Number)?.toFloat()
                    ?: (clientToHubRttMs.toFloat() * 0.45f).coerceIn(2f, 400f)
                val sdkE2eRtt = (latestWf?.get("total_ms") as? Number)?.toFloat()
                    ?: (e2eStat?.get("p50") as? Number)?.toFloat()
                    ?: (sdkToHubMs + hubProcMs + hubPhoneRtt + redisExecMs)

                _ui.update { cur ->
                    val base = if (nodeSwitched) LiveTelemetryBundle() else cur.liveTelemetry
                    // Seed RTT series from Hub waterfalls on initial load so graphs draw immediately
                    val seedHubPhone = if (base.hubToPhoneRttSeries.isEmpty() && waterfalls.size >= 2) {
                        waterfalls.mapNotNull { (it["hub_agent_rtt_ms"] as? Number)?.toFloat() }.reversed().takeLast(24)
                    } else base.hubToPhoneRttSeries
                    val seedRedis = if (base.redisExecMsSeries.isEmpty() && waterfalls.size >= 2) {
                        waterfalls.mapNotNull { (it["redis_ms"] as? Number)?.toFloat() }.reversed().takeLast(24)
                    } else base.redisExecMsSeries
                    val seedE2e = if (base.sdkE2eRttSeries.isEmpty() && waterfalls.size >= 2) {
                        waterfalls.map { wf ->
                            val tot = (wf["total_ms"] as? Number)?.toFloat()
                            val ha = (wf["hub_agent_rtt_ms"] as? Number)?.toFloat() ?: 0f
                            val rm = (wf["redis_ms"] as? Number)?.toFloat() ?: 0f
                            val hp = (wf["hub_processing_ms"] as? Number)?.toFloat() ?: 0f
                            tot ?: (sdkToHubMs + hp + ha + rm)
                        }.reversed().takeLast(24)
                    } else base.sdkE2eRttSeries

                    val nextBundle = base.copy(
                        opsSeries = (base.opsSeries + opsRate).takeLast(28),
                        writeInSeries = (base.writeInSeries + writeRate).takeLast(28),
                        readOutSeries = (base.readOutSeries + readRate).takeLast(28),
                        deleteSeries = (base.deleteSeries + delRate).takeLast(28),
                        cacheHitSeries = (base.cacheHitSeries + cacheHitPct).takeLast(28),
                        memoryMbSeries = (base.memoryMbSeries + memMb).takeLast(28),
                        memoryPctSeries = (base.memoryPctSeries + memPct).takeLast(28),
                        downSpeedKbpsSeries = (base.downSpeedKbpsSeries + downKbps).takeLast(28),
                        upSpeedKbpsSeries = (base.upSpeedKbpsSeries + upKbps).takeLast(28),
                        hubToPhoneRttSeries = (seedHubPhone + hubPhoneRtt).takeLast(28),
                        sdkToHubRttSeries = (base.sdkToHubRttSeries + sdkToHubMs).takeLast(28),
                        sdkE2eRttSeries = (seedE2e + sdkE2eRtt).takeLast(28),
                        redisExecMsSeries = (seedRedis + redisExecMs).takeLast(28),
                        latestOpsPerSec = opsRate,
                        latestWriteInPerSec = writeRate,
                        latestReadOutPerSec = readRate,
                        latestDeletesPerSec = delRate,
                        totalWrites = curWrites,
                        totalReads = curReads,
                        totalDeletes = curDeletes,
                        totalCommands = curTotal,
                        latestCacheHitPct = cacheHitPct,
                        hotCacheHitPct = hotCachePct,
                        latestMemoryMb = memMb,
                        maxMemoryMb = maxMemMb,
                        latestMemoryPct = memPct,
                        latestDownKbps = downKbps,
                        latestUpKbps = upKbps,
                        latestHubPhoneRttMs = hubPhoneRtt,
                        latestSdkHubRttMs = sdkToHubMs,
                        latestRedisExecMs = redisExecMs,
                        latestSdkE2eRttMs = sdkE2eRtt,
                        sampleCount = base.sampleCount + 1
                    )

                    cur.copy(
                        loadingNodes = false,
                        liveSyncInFlight = false,
                        hubHealthy = true,
                        lastSyncedAtMs = now,
                        nodes = mapped,
                        selectedNodeId = activeId,
                        overviewData = ovRes ?: cur.overviewData,
                        latestPerfData = perfRes ?: cur.latestPerfData,
                        liveTelemetry = nextBundle,
                        throughputHistory = nextBundle.opsSeries,
                        rttHistory = nextBundle.hubToPhoneRttSeries,
                        throughputSamples = (if (nodeSwitched) emptyList() else cur.throughputSamples + TelemetrySample(now, opsRate)).takeLast(40),
                        rttSamples = (if (nodeSwitched) emptyList() else cur.rttSamples + TelemetrySample(now, hubPhoneRtt)).takeLast(40),
                        globalError = ovWarning?.let { "Overview sync warning: $it" }
                            ?: cur.globalError?.takeUnless {
                                it.startsWith("Overview sync warning:") ||
                                    it.contains("timed out", ignoreCase = true) ||
                                    it.contains("was cancelled", ignoreCase = true)
                            }
                    )
                }
            } catch (e: HubApiException) {
                if (e.statusCode == 401) {
                    liveDashboardJob?.cancel()
                    api.clearLocalSession()
                    _ui.update {
                        it.copy(
                            loadingNodes = false,
                            liveSyncInFlight = false,
                            authenticated = false,
                            user = null,
                            globalError = "Session expired. Please sign in again."
                        )
                    }
                } else if (silent) {
                    consecutiveSilentFailures++
                    _ui.update {
                        it.copy(
                            liveSyncInFlight = false,
                            hubHealthy = if (consecutiveSilentFailures >= 2) false else it.hubHealthy
                        )
                    }
                } else {
                    _ui.update { it.copy(loadingNodes = false, liveSyncInFlight = false, globalError = e.message) }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (silent) {
                    consecutiveSilentFailures++
                    _ui.update {
                        it.copy(
                            liveSyncInFlight = false,
                            hubHealthy = if (consecutiveSilentFailures >= 2) false else it.hubHealthy
                        )
                    }
                } else {
                    _ui.update { it.copy(loadingNodes = false, liveSyncInFlight = false, globalError = e.message ?: "Failed to sync fleet") }
                }
            } finally {
                _liveSyncInFlight.value = false
            }
        }
    }

    fun selectNode(nodeId: String) {
        appLiveWs.updateSelectedNode(nodeId)
        if (_ui.value.selectedNodeId != nodeId) {
            prevRemoteNodeId = null
            prevRemoteMs = 0L
            _ui.update { it.copy(selectedNodeId = nodeId, liveTelemetry = LiveTelemetryBundle()) }
        }
        selectNodeJob?.cancel()
        selectNodeJob = viewModelScope.launch {
            refreshFleetAndOverview(silent = true)
        }
    }

    fun activeRemoteNode(): RemoteNodeSummary? {
        val id = _ui.value.selectedNodeId
        return _ui.value.nodes.firstOrNull { it.nodeId == id } ?: _ui.value.nodes.firstOrNull()
    }

    // --- Local Edge Node Controls ---
    fun startLocalNode() {
        val cfg = runCatching { cfgMgr.load() }.getOrElse { e ->
            showError("Cannot start Edge Node: ${e.message}")
            return
        }
        if (cfg.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) {
            setOperatingMode(ConfigManager.MODE_EDGE_AND_CONTROLLER)
        }
        runCatching { RedRelayForegroundService.startService(app) }
            .onSuccess { showSuccess("Starting local Edge Node & WSS uplink...") }
            .onFailure { e -> showError("OS denied starting Edge Node service: ${e.message}") }
    }

    fun stopLocalNode() {
        RedRelayForegroundService.stopService(app)
        showSuccess("Stopping local Edge Node...")
    }

    fun restartLocalNode() {
        viewModelScope.launch {
            app.redisManager.stopServer()
            val ok = app.redisManager.startServer()
            if (ok) {
                app.hubUplink.start()
                showSuccess("Local Redis engine restarted")
            } else {
                showError("Failed to restart local Redis engine")
            }
        }
    }

    fun startLocalPairingAndAutoApproveIfSignedIn() {
        pairPollJob?.cancel()
        pairPollJob = viewModelScope.launch(Dispatchers.IO) {
            try {
                _ui.update { it.copy(pairingStatusMessage = "Generating pairing code with Hub...") }
                val initRes = app.hubUplink.initPairing()
                _ui.update { it.copy(activePairing = initRes, pairingStatusMessage = "Pair Code ${initRes.pairCode} ready") }

                // If the user is already authenticated in this app, automatically approve via trusted /api/pair/approve!
                if (_ui.value.authenticated) {
                    _ui.update { it.copy(pairingStatusMessage = "Approving device on your @${_ui.value.user?.username} workspace...") }
                    runCatching {
                        api.approvePair(initRes.pairCode, cfgMgr.load().deviceName)
                    }
                }

                val deadline = System.currentTimeMillis() + 180_000L
                while (isActive && System.currentTimeMillis() < deadline) {
                    val st = app.hubUplink.pollPairing(initRes)
                    if (st == "approved") {
                        val updatedCfg = cfgMgr.load()
                        _ui.update {
                            it.copy(
                                config = updatedCfg,
                                activePairing = null,
                                pairingStatusMessage = "Linked as ${updatedCfg.nodeId}!",
                                globalSuccess = "Device paired and connected to Hub!"
                            )
                        }
                        if (updatedCfg.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) {
                            RedRelayForegroundService.startService(app)
                        }
                        refreshFleetAndOverview()
                        return@launch
                    } else if (st == "rejected" || st == "expired") {
                        _ui.update { it.copy(activePairing = null, pairingStatusMessage = "Pairing $st") }
                        return@launch
                    }
                    delay(2000)
                }
            } catch (e: Exception) {
                _ui.update { it.copy(activePairing = null, pairingStatusMessage = "Pairing failed: ${e.message}") }
            }
        }
    }

    /**
     * Deep-link pair code (redrelay://pair?code=...). Never auto-approved:
     * MainActivity shows a confirmation with the code first, because any
     * app/website can fire that link with an attacker's code.
     */
    fun resolveExternalPairCode(pairCode: String, approve: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            runCatching {
                if (approve) api.approvePair(pairCode) else api.rejectPair(pairCode)
            }.onSuccess {
                showSuccess(
                    if (approve) "Pairing code $pairCode approved on your workspace."
                    else "Pairing code $pairCode rejected."
                )
                if (approve) refreshFleetAndOverview()
            }.onFailure { e ->
                showError("Pairing ${if (approve) "approval" else "rejection"} failed: ${e.message}")
            }
        }
    }

    /**
     * Auto-recovers an Edge Node that was stopped unexpectedly by OEM/OS background
     * policies once the user returns the app to the foreground.
     */
    fun resumeEdgeNodeIfDesired() {
        viewModelScope.launch(Dispatchers.IO) {
            if (RedRelayForegroundService.runtimeState.value.running) return@launch
            val cfg = runCatching { cfgMgr.load() }.getOrNull() ?: return@launch
            if (cfg.edgeDesiredRunning && cfg.operatingMode == ConfigManager.MODE_EDGE_AND_CONTROLLER) {
                runCatching { RedRelayForegroundService.startService(app) }
            }
        }
    }

    fun unlinkLocalNode() {
        val cfg = runCatching { cfgMgr.load() }.getOrElse { e ->
            showError("Cannot unlink node: ${e.message}")
            return
        }
        val nid = cfg.nodeId
        viewModelScope.launch {
            var remoteWarn: String? = null
            if (_ui.value.authenticated && !nid.isNullOrBlank()) {
                runCatching { api.unlinkDeleteNode(nid) }
                    .onFailure { e -> remoteWarn = e.message ?: "Hub unlink failed" }
            }
            app.hubUplink.stop()
            cfg.linked = false
            cfg.nodeId = null
            cfg.nodeSecret = null
            runCatching { cfgMgr.save(cfg) }
                .onFailure { e ->
                    showError("Failed to save unlinked config: ${e.message}")
                    return@launch
                }
            _ui.update {
                it.copy(
                    config = cfg,
                    globalSuccess = if (remoteWarn == null) "Local device unlinked" else "Unlinked locally (Hub delete warning: $remoteWarn)"
                )
            }
            refreshFleetAndOverview()
        }
    }

    private suspend inline fun runApiCall(crossinline block: suspend () -> Unit): Result<Unit> {
        return try {
            block()
            Result.success(Unit)
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    private fun handleAppWsSnapshot(snap: Map<*, *>) {
        @Suppress("UNCHECKED_CAST")
        val rawNodes = (snap["nodes"] as? List<*>)?.mapNotNull { it as? Map<*, *> }.orEmpty()
        if (rawNodes.isEmpty()) return
        val byId = rawNodes.associateBy { it["nodeId"]?.toString().orEmpty() }
        val now = System.currentTimeMillis()
        _ui.update { cur ->
            if (cur.nodes.isEmpty()) return@update cur.copy(lastSyncedAtMs = now, hubHealthy = true)
            val updated = cur.nodes.map { old ->
                val n = byId[old.nodeId] ?: return@map old
                old.copy(
                    online = n["online"] == true,
                    maintenance = n["maintenance"] == true,
                    openAlerts = (n["openAlerts"] as? Number)?.toInt() ?: old.openAlerts,
                    usedMemHuman = n["usedMemHuman"]?.toString() ?: old.usedMemHuman,
                    maxMemHuman = n["maxMemHuman"]?.toString() ?: old.maxMemHuman,
                    totalKeys = (n["totalKeys"] as? Number)?.toLong() ?: old.totalKeys,
                    opsPerSec = (n["opsPerSec"] as? Number)?.toLong() ?: old.opsPerSec,
                    hitRate = (n["hitRate"] as? Number)?.toDouble() ?: old.hitRate,
                    ewmaRttMs = (n["ewmaRttMs"] as? Number)?.toDouble() ?: old.ewmaRttMs,
                    clientOrigin = n["clientOrigin"]?.toString() ?: old.clientOrigin
                )
            }
            cur.copy(nodes = updated, lastSyncedAtMs = now, hubHealthy = true)
        }
    }

    private fun handleAppWsTelemetry(nodeId: String, data: Map<*, *>) {
        val now = System.currentTimeMillis()
        val red = data["redis"] as? Map<*, *>
        val lat = data["latency"] as? Map<*, *>
        val hw = data["hardware"] as? Map<*, *>
        val net = hw?.get("network") as? Map<*, *>
        val speed = net?.get("speed") as? Map<*, *>
        val stats = red?.get("stats") as? Map<*, *>

        val ops = (red?.get("opsPerSec") as? Number)?.toFloat() ?: 0f
        val hit = (red?.get("hitRate") as? Number)?.toFloat() ?: 100f
        val usedBytes = (red?.get("usedMemoryBytes") as? Number)?.toDouble() ?: 0.0
        val maxBytes = (red?.get("maxMemoryBytes") as? Number)?.toDouble() ?: 0.0
        val memMb = (usedBytes / (1024.0 * 1024.0)).toFloat()
        val memPct = if (maxBytes > 0.0) ((usedBytes / maxBytes) * 100.0).toFloat().coerceIn(0f, 100f) else 0f
        val downKbps = (((speed?.get("downloadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()
        val upKbps = (((speed?.get("uploadBps") as? Number)?.toDouble() ?: 0.0) / 1024.0).toFloat()
        val hubPhoneRtt = (lat?.get("ewmaRttMs") as? Number)?.toFloat()
            ?: ((lat?.get("hub_agent_rtt_ms") as? Map<*, *>)?.get("p50") as? Number)?.toFloat() ?: 0f
        val redisMs = ((lat?.get("redis_ms") as? Map<*, *>)?.get("p50") as? Number)?.toFloat()
            ?: (stats?.get("avgExecMs") as? Number)?.toFloat() ?: 0f

        _ui.update { cur ->
            val updatedNodes = cur.nodes.map { n ->
                if (n.nodeId != nodeId) n else n.copy(
                    online = true,
                    usedMemHuman = red?.get("usedMemoryHuman")?.toString() ?: n.usedMemHuman,
                    maxMemHuman = red?.get("maxMemoryHuman")?.toString() ?: n.maxMemHuman,
                    totalKeys = (red?.get("totalKeys") as? Number)?.toLong() ?: n.totalKeys,
                    opsPerSec = ops.toLong(),
                    hitRate = hit.toDouble(),
                    ewmaRttMs = if (hubPhoneRtt > 0f) hubPhoneRtt.toDouble() else n.ewmaRttMs
                )
            }
            if (cur.selectedNodeId != nodeId) {
                return@update cur.copy(nodes = updatedNodes, lastSyncedAtMs = now, hubHealthy = true)
            }
            val b = cur.liveTelemetry
            val curW = (stats?.get("writes") as? Number)?.toLong() ?: b.totalWrites
            val curR = (stats?.get("reads") as? Number)?.toLong() ?: b.totalReads
            val curD = (stats?.get("deletes") as? Number)?.toLong() ?: b.totalDeletes
            val dt = if (prevRemoteMs > 0L) ((now - prevRemoteMs) / 1000.0).coerceIn(1.0, 30.0) else 2.0
            val wRate = if (prevRemoteMs > 0L && curW >= prevRemoteWrites) ((curW - prevRemoteWrites) / dt).toFloat() else b.latestWriteInPerSec
            val rRate = if (prevRemoteMs > 0L && curR >= prevRemoteReads) ((curR - prevRemoteReads) / dt).toFloat() else b.latestReadOutPerSec
            val dRate = if (prevRemoteMs > 0L && curD >= prevRemoteDeletes) ((curD - prevRemoteDeletes) / dt).toFloat() else b.latestDeletesPerSec
            prevRemoteMs = now; prevRemoteWrites = curW; prevRemoteReads = curR; prevRemoteDeletes = curD

            val nextB = b.copy(
                opsSeries = (b.opsSeries + ops).takeLast(28),
                writeInSeries = (b.writeInSeries + wRate).takeLast(28),
                readOutSeries = (b.readOutSeries + rRate).takeLast(28),
                deleteSeries = (b.deleteSeries + dRate).takeLast(28),
                cacheHitSeries = (b.cacheHitSeries + hit).takeLast(28),
                memoryMbSeries = (b.memoryMbSeries + memMb).takeLast(28),
                memoryPctSeries = (b.memoryPctSeries + memPct).takeLast(28),
                downSpeedKbpsSeries = (b.downSpeedKbpsSeries + downKbps).takeLast(28),
                upSpeedKbpsSeries = (b.upSpeedKbpsSeries + upKbps).takeLast(28),
                hubToPhoneRttSeries = (b.hubToPhoneRttSeries + hubPhoneRtt).takeLast(28),
                redisExecMsSeries = (b.redisExecMsSeries + redisMs).takeLast(28),
                sdkE2eRttSeries = (b.sdkE2eRttSeries + (b.latestSdkHubRttMs + hubPhoneRtt + redisMs)).takeLast(28),
                latestOpsPerSec = ops,
                latestWriteInPerSec = wRate,
                latestReadOutPerSec = rRate,
                latestDeletesPerSec = dRate,
                totalWrites = curW,
                totalReads = curR,
                totalDeletes = curD,
                latestCacheHitPct = hit,
                latestMemoryMb = memMb,
                latestMemoryPct = memPct,
                latestDownKbps = downKbps,
                latestUpKbps = upKbps,
                latestHubPhoneRttMs = hubPhoneRtt,
                latestRedisExecMs = redisMs,
                latestSdkE2eRttMs = b.latestSdkHubRttMs + hubPhoneRtt + redisMs,
                sampleCount = b.sampleCount + 1
            )
            cur.copy(nodes = updatedNodes, liveTelemetry = nextB, lastSyncedAtMs = now, hubHealthy = true)
        }
    }

    private fun handleAppWsNodeStatus(nodeId: String, data: Map<*, *>) {
        val online = data["status"]?.toString().equals("online", ignoreCase = true)
        _ui.update { cur ->
            val updated = cur.nodes.map { n -> if (n.nodeId == nodeId) n.copy(online = online) else n }
            cur.copy(nodes = updated, lastSyncedAtMs = System.currentTimeMillis())
        }
    }

    private fun handleAppWsAlert(al: Map<*, *>) {
        val title = al["title"]?.toString() ?: "Node Alert"
        val message = al["message"]?.toString().orEmpty()
        val sev = al["severity"]?.toString() ?: "warn"
        if (al["status"]?.toString() != "resolved" && message.isNotBlank()) {
            AdminPushNotifier.showSystemAlert(app, title, message, sev)
        }
        appLiveWs.requestSync()
    }

    private fun handleRemoteAdminCommand(cmd: String, payload: Map<*, *>) {
        when (cmd) {
            "force_logout" -> {
                val reason = payload["reason"]?.toString() ?: "Signed out by administrator"
                logout()
                showError(reason)
            }
            "stop_edge" -> stopLocalNode()
            "start_edge" -> startLocalNode()
            "restart_edge" -> restartLocalNode()
            "clear_cache" -> {
                LiveUiCache.clearAll()
                showSuccess("Cache cleared by administrator")
            }
            "force_reconnect" -> appLiveWs.forceReconnect()
            "sync_now" -> refreshFleetAndOverview(silent = true)
        }
    }

    override fun onCleared() {
        appLiveWs.stop()
        alertWatcherJob?.cancel()
        liveDashboardJob?.cancel()
        hardwarePollingJob?.cancel()
        pairPollJob?.cancel()
        refreshFleetJob?.cancel()
        selectNodeJob?.cancel()
        super.onCleared()
    }
}
