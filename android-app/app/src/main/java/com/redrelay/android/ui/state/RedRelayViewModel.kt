package com.redrelay.android.ui.state

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.network.HubApiException
import com.redrelay.android.network.PairInitResult
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.WebSessionCookieBridge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

data class HubUserProfile(
    val id: String = "",
    val username: String = "",
    val email: String = "",
    val isAdmin: Boolean = false,
    val displayName: String = "",
    val emailVerified: Boolean = false,
    val avatarStyle: String = "crimson",
    val avatarEmblem: String = "initials",
    val githubConnected: Boolean = false
)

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
    val rawMap: Map<String, Any?>
)

data class TelemetrySample(
    val timestampMs: Long,
    val value: Float
)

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
    private var pairPollJob: Job? = null
    private var refreshFleetJob: Job? = null
    private var selectNodeJob: Job? = null

    init {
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
                    displayName = pm?.get("displayName")?.toString().orEmpty(),
                    emailVerified = userMap["emailVerified"] == true,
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
                refreshFleetAndOverview()
            }
            startLocalTelemetryMonitor()
        }
    }

    private fun startLocalTelemetryMonitor() {
        hardwarePollingJob?.cancel()
        hardwarePollingJob = viewModelScope.launch(Dispatchers.IO) {
            while (isActive) {
                refreshLocalTelemetry()
                delay(5000)
            }
        }
    }

    private fun refreshLocalTelemetry() {
        val cfgRes = runCatching { cfgMgr.loadCached() }
        val cfg = cfgRes.getOrNull()
        if (cfg != null) {
            val hw = app.telemetryCollector.collect(cfg)
            _ui.update {
                // Keep the existing config instance when unchanged so the
                // 5s hardware poll does not churn the whole UI state.
                if (it.config == cfg && it.operatingMode == cfg.operatingMode) {
                    it.copy(localHardware = hw, vaultError = null)
                } else {
                    it.copy(config = cfg, operatingMode = cfg.operatingMode, localHardware = hw, vaultError = null)
                }
            }
        } else {
            val hw = app.telemetryCollector.collect(_ui.value.config)
            _ui.update { it.copy(localHardware = hw, vaultError = cfgRes.exceptionOrNull()?.message) }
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

    fun showError(msg: String) = _ui.update { it.copy(globalError = msg, globalSuccess = null) }
    fun showSuccess(msg: String) = _ui.update { it.copy(globalSuccess = msg, globalError = null) }

    private fun parseUserProfile(u: Map<*, *>?): HubUserProfile {
        val pm = u?.get("profileMeta") as? Map<*, *>
        val ga = u?.get("githubAuth") as? Map<*, *>
        return HubUserProfile(
            id = u?.get("id")?.toString().orEmpty(),
            username = u?.get("username")?.toString().orEmpty(),
            email = u?.get("email")?.toString().orEmpty(),
            isAdmin = u?.get("isAdmin") == true,
            displayName = pm?.get("displayName")?.toString().orEmpty(),
            emailVerified = u?.get("emailVerified") == true,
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
        refreshFleetAndOverview()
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
    }

    suspend fun checkUsername(username: String): Map<String, Any?> = api.checkUsername(username)
    suspend fun forgotPassword(identifier: String): Map<String, Any?> = api.forgotPassword(identifier)
    suspend fun resetPassword(identifier: String, code: String, newPw: String): Map<String, Any?> =
        api.resetPassword(identifier, code, newPw)

    fun logout() {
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
    fun refreshFleetAndOverview() {
        if (!_ui.value.authenticated) return
        refreshFleetJob?.cancel()
        refreshFleetJob = viewModelScope.launch {
            _ui.update { it.copy(loadingNodes = true) }
            try {
                val nodesRes = api.getNodes()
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
                        rawMap = n
                    )
                }

                val activeId = _ui.value.selectedNodeId?.takeIf { id -> mapped.any { it.nodeId == id } }
                    ?: mapped.firstOrNull { it.nodeId == _ui.value.config.nodeId }?.nodeId
                    ?: mapped.firstOrNull { it.online }?.nodeId
                    ?: mapped.firstOrNull()?.nodeId

                val ovResult = runCatching { api.getOverviewCommandCenter(activeId) }
                val ovErr = ovResult.exceptionOrNull()
                if (ovErr is CancellationException) throw ovErr
                val ovWarning = ovErr?.let { e ->
                    if ((e as? HubApiException)?.statusCode == 401) null
                    else (e.message ?: "Failed to refresh overview command center")
                }
                val ovRes = ovResult.getOrNull()
                val activeNode = mapped.firstOrNull { it.nodeId == activeId }

                val now = System.currentTimeMillis()
                _ui.update { cur ->
                    val nextOps = if (activeNode != null && activeNode.online) {
                        (cur.throughputHistory + activeNode.opsPerSec.toFloat()).takeLast(24)
                    } else cur.throughputHistory
                    val nextRtt = if (activeNode?.ewmaRttMs != null) {
                        (cur.rttHistory + activeNode.ewmaRttMs.toFloat()).takeLast(24)
                    } else cur.rttHistory
                    val nextOpsSamples = if (activeNode != null && activeNode.online) {
                        (cur.throughputSamples + TelemetrySample(now, activeNode.opsPerSec.toFloat())).takeLast(40)
                    } else cur.throughputSamples
                    val nextRttSamples = if (activeNode?.ewmaRttMs != null) {
                        (cur.rttSamples + TelemetrySample(now, activeNode.ewmaRttMs.toFloat())).takeLast(40)
                    } else cur.rttSamples

                    cur.copy(
                        loadingNodes = false,
                        nodes = mapped,
                        selectedNodeId = activeId,
                        overviewData = ovRes ?: cur.overviewData,
                        throughputHistory = nextOps,
                        rttHistory = nextRtt,
                        throughputSamples = nextOpsSamples,
                        rttSamples = nextRttSamples,
                        globalError = ovWarning?.let { "Overview sync warning: $it" } ?: cur.globalError
                    )
                }
            } catch (e: HubApiException) {
                if (e.statusCode == 401) {
                    api.clearLocalSession()
                    _ui.update { it.copy(loadingNodes = false, authenticated = false, user = null, globalError = "Session expired. Please sign in again.") }
                } else {
                    _ui.update { it.copy(loadingNodes = false, globalError = e.message) }
                }
            } catch (e: Exception) {
                _ui.update { it.copy(loadingNodes = false, globalError = e.message ?: "Failed to sync fleet") }
            }
        }
    }

    fun selectNode(nodeId: String) {
        _ui.update { it.copy(selectedNodeId = nodeId) }
        selectNodeJob?.cancel()
        selectNodeJob = viewModelScope.launch {
            runCatching { api.getOverviewCommandCenter(nodeId) }
                .onSuccess { ov ->
                    _ui.update { cur ->
                        if (cur.selectedNodeId == nodeId) cur.copy(overviewData = ov) else cur
                    }
                }
                .onFailure { e ->
                    if ((e as? HubApiException)?.statusCode != 401) {
                        showError(e.message ?: "Failed to load node command center")
                    }
                }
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

    override fun onCleared() {
        hardwarePollingJob?.cancel()
        pairPollJob?.cancel()
        refreshFleetJob?.cancel()
        selectNodeJob?.cancel()
        super.onCleared()
    }
}
