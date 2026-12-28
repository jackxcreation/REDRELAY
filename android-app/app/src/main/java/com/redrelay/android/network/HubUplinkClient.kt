package com.redrelay.android.network

import android.content.Context
import com.google.gson.Gson
import com.redrelay.android.BuildConfig
import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.core.AdminLimitOverrides
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.BackupWorker
import com.redrelay.android.core.CommandSecurityGuard
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.DeviceCapabilityTuner
import com.redrelay.android.core.DeviceTier
import com.redrelay.android.core.GuardException
import com.redrelay.android.core.RedRelayConfig
import com.redrelay.android.core.TunedDeviceLimits
import com.redrelay.android.mesh.LanEndpointDetector
import com.redrelay.android.mesh.RegionalRelayService
import com.redrelay.android.mesh.WebRtcPeerTransport
import com.redrelay.android.redis.RedisManager
import com.redrelay.android.security.MeshCrypto
import com.redrelay.android.telemetry.TelemetryCollector
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class UplinkUiStatus(
    val connected: Boolean = false,
    val linked: Boolean = false,
    val nodeId: String? = null,
    val ownerUsername: String? = null,
    val hubUrl: String = ConfigManager.DEFAULT_HUB_URL,
    val lastHubMsgAt: String? = null,
    val lastError: String? = null
)

data class PairInitResult(
    val pairingId: String,
    val pairCode: String,
    val pollSecret: String,
    val verifyUrl: String
)

/**
 * Hub <-> agent frame contract, mirroring the working Node agent
 * (redrelay/src/uplink.js) and hub relay (central-hub/src/relay.js):
 * hub sends {type:"redis_cmd"|"redis_pipeline"|"admin_op"|"control",
 * reqId, correlationId, timeoutMs, epoch, db, cmd:[...]} and waits for
 * {type:"response", reqId, correlationId, ok, data:{result,...}} or
 * {type:"response", reqId, correlationId, ok:false, code, error}.
 * A frame with a reqId must ALWAYS get a response frame back; silently
 * dropping one surfaces at the hub as a 5000ms AGENT_TIMEOUT.
 */
internal object HubFrameContract {
    val KNOWN_TYPES = setOf("redis_cmd", "redis_pipeline", "admin_op", "control")

    // Raw Map::class.java avoids Kotlin 2.2 K2 Void inference on generic TypeToken + elvis return.
    fun parseJsonObject(gson: Gson, text: String): Map<String, Any?>? {
        val raw: Map<*, *> = gson.fromJson(text, Map::class.java) ?: return null
        val out = LinkedHashMap<String, Any?>(raw.size)
        for ((k, v) in raw) {
            if (k != null) out[k.toString()] = v
        }
        return out
    }

    fun reqIdOf(msg: Map<String, Any?>): String? = msg["reqId"]?.toString()?.takeIf { it.isNotBlank() }

    fun correlationIdOf(msg: Map<String, Any?>): String? =
        msg["correlationId"]?.toString()?.takeIf { it.isNotBlank() } ?: reqIdOf(msg)

    fun cmdOf(msg: Map<String, Any?>): List<String> =
        (msg["cmd"] as? List<*>)?.map { it?.toString() ?: "" } ?: emptyList()

    fun isKnownType(type: String?): Boolean = type in KNOWN_TYPES

    fun responseFrame(reqId: String, correlationId: String?, data: Any?): Map<String, Any?> =
        mapOf(
            "type" to "response", "reqId" to reqId, "correlationId" to correlationId,
            "ok" to true, "lifecycle" to "responded", "data" to data
        )

    fun errorFrame(reqId: String, correlationId: String?, code: Int, errCode: String?, error: String): Map<String, Any?> =
        mapOf(
            "type" to "response", "reqId" to reqId, "correlationId" to correlationId,
            "ok" to false, "code" to code, "errCode" to errCode,
            "lifecycle" to "failed", "error" to error
        )

    /**
     * The hub deadline starts before the frame reaches the phone, so an
     * agent-side timeout equal to timeoutMs can only reply after the hub
     * has already timed out. Keep a margin so a stalled command returns
     * a real 504 response frame instead of a silent hub timeout.
     */
    fun effectiveTimeoutMs(timeoutMs: Long): Long =
        if (timeoutMs > 800L) (timeoutMs - 400L).coerceAtLeast(400L) else timeoutMs
}

internal object UplinkHealthContract {
    const val HEARTBEAT_INTERVAL_MS = 25_000L
    const val PROBE_IDLE_THRESHOLD_MS = 60_000L
    const val ZOMBIE_IDLE_THRESHOLD_MS = 180_000L

    /**
     * OkHttp handles WebSocket PING/PONG control frames internally without invoking onMessage(),
     * so an idle connection to Central Hub receives zero inbound text frames while remaining healthy.
     * Never reset an idle socket solely due to inbound quietness when outbound heartbeats succeed.
     */
    fun shouldTriggerZombieReset(
        connected: Boolean,
        lastInboundFrameMs: Long,
        @Suppress("UNUSED_PARAMETER") lastOutboundOkMs: Long,
        heartbeatSentOk: Boolean,
        nowMs: Long
    ): Boolean {
        if (!connected || lastInboundFrameMs <= 0L) return false
        if (heartbeatSentOk) return false
        val idleMs = nowMs - lastInboundFrameMs
        return idleMs > ZOMBIE_IDLE_THRESHOLD_MS
    }
}

class HubUplinkClient(
    private val scope: CoroutineScope,
    private val configManager: ConfigManager,
    private val redisManager: RedisManager,
    private val telemetryCollector: TelemetryCollector,
    private val auditLogger: AuditLogger,
    private val deviceProfile: AdaptiveNodeProfile? = null,
    private val appContext: Context? = null
) {
    private val gson = Gson()
    private val meshKeyPair = MeshCrypto.generateX25519KeyPair()
    private val webrtcTransport = WebRtcPeerTransport(
        context = appContext,
        scope = scope,
        meshKeyPair = meshKeyPair,
        auditLogger = auditLogger,
        onSignal = { sig -> if (_status.value.connected) sendJson(sig) },
        execCommandFn = { db, cmd, role, sourceTag ->
            redisManager.execCommand(db, cmd, role, sourceTag, isConsoleCli = false)
        },
        execPipelineFn = { db, cmds, role, sourceTag, atomic ->
            redisManager.execPipeline(db, cmds, role, sourceTag, isConsoleCli = false, atomic = atomic)
        }
    )
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    private val pairHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .callTimeout(20, TimeUnit.SECONDS)
        .followRedirects(false)
        .build()

    private val _status = MutableStateFlow(UplinkUiStatus())
    val status: StateFlow<UplinkUiStatus> = _status.asStateFlow()

    private val _adminNotice = MutableStateFlow<String?>(null)
    val adminNotice: StateFlow<String?> = _adminNotice.asStateFlow()

    private val _updatePrompt = MutableStateFlow<Map<String, Any?>?>(null)
    val updatePrompt: StateFlow<Map<String, Any?>?> = _updatePrompt.asStateFlow()

    @Volatile private var cachedMaxInFlight = 512

    fun refreshCapabilityTuning(): TunedDeviceLimits {
        val limits = if (appContext != null) {
            DeviceCapabilityTuner.profile(appContext)
        } else {
            DeviceCapabilityTuner.computeTunedLimits(
                totalRamMb = deviceProfile?.totalRamMb ?: 4096L,
                cpuCores = deviceProfile?.cpuCores ?: Runtime.getRuntime().availableProcessors(),
                isLowRamDevice = deviceProfile?.isLowRamDevice ?: false
            )
        }
        directPeerManager.updateMaxPeers(limits.maxLanPeers)
        webrtcTransport.updateMaxSessions(limits.maxWebRtcPeers)
        cachedMaxInFlight = limits.maxInFlightCommands
        DeviceCapabilityTuner.recordActiveUsage(
            limits = limits,
            activeLanPeers = directPeerManager.getActivePeerCount(),
            activeWebRtcPeers = webrtcTransport.activeSessionCount(),
            activeRelayTunnels = RegionalRelayService.currentActiveTunnels(),
            activeInFlight = activeRequests.size
        )
        return limits
    }

    private fun buildNodeCapabilityMetadata(): Map<String, Any?> {
        val lim = refreshCapabilityTuning()
        return mapOf(
            "runtimeType" to "android_app",
            "clientOrigin" to "android_app",
            "appVersion" to BuildConfig.VERSION_NAME,
            "appVersionCode" to BuildConfig.VERSION_CODE,
            "deviceModel" to lim.deviceModel,
            "androidApi" to lim.androidApi,
            "ramGb" to lim.ramGb,
            "cpuCores" to lim.cpuCores,
            "capabilityTier" to lim.tier.wireName,
            "computedLimits" to lim.toComputedLimitsMap(),
            "activeLanPeers" to directPeerManager.getActivePeerCount(),
            "activeWebRtcPeers" to webrtcTransport.activeSessionCount(),
            "activeRelayTunnels" to RegionalRelayService.currentActiveTunnels(),
            "batteryPct" to lim.batteryPct,
            "isCharging" to lim.isCharging,
            "thermalState" to lim.thermalState
        )
    }

    @Volatile private var ws: WebSocket? = null
    @Volatile private var stopping = false
    private val connecting = AtomicBoolean(false)
    private val wsLock = Any()
    @Volatile private var reconnectDelayMs = 1500L
    @Volatile private var startedAtMs = 0L
    @Volatile private var lastNetworkReconnectMs = 0L
    @Volatile private var openedAtMs = 0L
    @Volatile private var lastInboundFrameMs = 0L
    @Volatile private var lastOutboundOkMs = 0L
    private var reconnectJob: Job? = null
    private var telemetryJob: Job? = null
    private var heartbeatJob: Job? = null
    private var directStatsJob: Job? = null
    private val activeRequests = ConcurrentHashMap<String, Job>()

    val backupWorker = BackupWorker(
        scope = scope,
        redisBridge = redisManager.createDumpRestoreBridge(),
        auditLogger = auditLogger,
        flushIntervalMs = deviceProfile?.backupFlushIntervalMs ?: BackupWorker.DEFAULT_FLUSH_INTERVAL_MS
    )

    val directPeerManager = DirectPeerManager(
        scope = scope,
        nodeIdProvider = { runCatching { configManager.loadCached().nodeId }.getOrNull().orEmpty() },
        auditLogger = auditLogger,
        execCommandFn = { db, cmd, role, sourceTag, epoch ->
            redisManager.execCommand(db, cmd, role, sourceTag, isConsoleCli = false, reqEpoch = epoch)
        },
        execPipelineFn = { db, cmds, role, sourceTag, atomic, epoch ->
            redisManager.execPipeline(db, cmds, role, sourceTag, isConsoleCli = false, atomic = atomic, reqEpoch = epoch)
        },
        redisSummaryProvider = { runCatching { redisManager.getRedisSummary() }.getOrNull() },
        batteryProvider = {
            val info = runCatching { telemetryCollector.getBatteryInfo() }.getOrNull()
            BatterySnapshot(
                percentage = (info?.get("percentage") as? Number)?.toInt(),
                charging = info?.get("charging") == true
            )
        },
        onPeerEvent = { ev ->
            if (_status.value.connected) {
                sendJson(ev)
            }
        },
        configuredMaxPeers = deviceProfile?.maxDirectPeers ?: DirectPeerManager.DEFAULT_MAX_PEERS
    )

    // Cached on connect / config patch so the per-frame hot path never
    // calls configManager.load() (file read + 6 AndroidKeystore unseals
    // under one synchronized lock). That load, repeated per hub frame
    // plus per embedded-engine command, serialized concurrent console
    // PING/admin frames past the hub's 5000ms deadline.
    @Volatile private var cachedMaxResponseBytes: Int = 4 * 1024 * 1024

    init {
        redisManager.attachBackupWorker(backupWorker)
        val cfgRes = runCatching { configManager.load() }
        val cfg = cfgRes.getOrNull()
        _status.value = UplinkUiStatus(
            connected = false,
            linked = cfg?.linked ?: false,
            nodeId = cfg?.nodeId,
            ownerUsername = cfg?.ownerUsername,
            hubUrl = cfg?.hubUrl ?: ConfigManager.DEFAULT_HUB_URL,
            lastError = cfgRes.exceptionOrNull()?.message
        )
        auditLogger.livePushListener = { line ->
            if (_status.value.connected) {
                sendJson(mapOf("type" to "audit_event", "line" to line))
            }
        }
    }

    fun getWsEndpoint(cfg: RedRelayConfig): String =
        resolveWsEndpoint(cfg.hubUrl, cfg.wsUrl)

    companion object {
        /**
         * A hub-supplied wsUrl is only honoured when it is wss:// (ws:// for
         * loopback dev only) on the exact hub host AND effective port, with
         * no user-info/fragment. Previously only the host was compared, so
         * ws://<hub-host> silently downgraded the node-secret header to
         * cleartext and a different port on the same host was trusted.
         */
        internal fun resolveWsEndpoint(hubUrl: String, wsUrl: String?): String {
            val cleanHub = ConfigManager.validateHubUrl(hubUrl)
            val hub = URI(cleanHub)
            if (!wsUrl.isNullOrBlank()) {
                val candidate = runCatching { URI(wsUrl.trim()) }.getOrNull()
                if (candidate != null) {
                    val scheme = candidate.scheme?.lowercase().orEmpty()
                    val host = candidate.host?.lowercase().orEmpty()
                    val isLocal = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "10.0.2.2"
                    fun effectivePort(u: URI, secure: Boolean): Int =
                        if (u.port != -1) u.port else if (secure) 443 else 80
                    val hubSecure = hub.scheme.equals("https", ignoreCase = true)
                    val wsSecure = scheme == "wss"
                    val schemeOk = wsSecure || (scheme == "ws" && isLocal)
                    if (schemeOk &&
                        host == hub.host?.lowercase() &&
                        effectivePort(candidate, wsSecure) == effectivePort(hub, hubSecure) &&
                        candidate.rawUserInfo.isNullOrBlank() &&
                        candidate.rawFragment.isNullOrBlank()
                    ) {
                        return wsUrl.trim()
                    }
                }
            }
            return cleanHub.replaceFirst(Regex("^http", RegexOption.IGNORE_CASE), "ws") + "/_agent/uplink"
        }
    }

    fun start() {
        stopping = false
        startedAtMs = System.currentTimeMillis()
        connect()
    }

    fun ensureConnected() {
        if (stopping) return
        val cfg = runCatching { configManager.loadCached() }.getOrNull()
        if (cfg?.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) return
        if (ws == null && !connecting.get()) {
            connect()
        }
    }

    /**
     * Recovers both dropped sockets and half-open NAT/carrier zombie WebSockets where
     * Android Doze or 5G carrier switches silently froze inbound traffic.
     */
    fun ensureHealthyOrReconnect() {
        if (stopping) return
        val cfg = runCatching { configManager.loadCached() }.getOrNull() ?: return
        if (!cfg.linked || cfg.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) return

        val curSocket = ws
        if (curSocket == null) {
            if (!connecting.get()) {
                reconnectJob?.cancel()
                reconnectDelayMs = 500L
                connect()
            }
            return
        }

        val now = System.currentTimeMillis()
        val lastIn = lastInboundFrameMs
        if (_status.value.connected && lastIn > 0L) {
            val idleMs = now - lastIn
            if (idleMs > UplinkHealthContract.PROBE_IDLE_THRESHOLD_MS) {
                val hbOk = sendJson(mapOf("type" to "agent_heartbeat", "ts" to now))
                if (UplinkHealthContract.shouldTriggerZombieReset(
                        connected = true,
                        lastInboundFrameMs = lastIn,
                        lastOutboundOkMs = lastOutboundOkMs,
                        heartbeatSentOk = hbOk,
                        nowMs = now
                    )
                ) {
                    auditLogger.write("[UPLINK_ZOMBIE] Inbound idle ${idleMs / 1000}s and heartbeat send failed; resetting WebSocket")
                    synchronized(wsLock) {
                        if (ws === curSocket) {
                            ws = null
                            connecting.set(false)
                        }
                    }
                    runCatching { curSocket.cancel() }
                    updateStatus(connected = false, lastError = "Stale socket reset; reconnecting...")
                    reconnectDelayMs = 500L
                    connect()
                }
            }
        }
    }

    fun reconnectOnNetworkChange(force: Boolean = false) {
        if (stopping) return
        val cfg = runCatching { configManager.loadCached() }.getOrNull()
        if (cfg?.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) return
        val now = System.currentTimeMillis()
        if (!force) {
            if (startedAtMs > 0L && now - startedAtMs < 3_000L) {
                return
            }
            if (connecting.get()) {
                return
            }
            if (ws != null && _status.value.connected) {
                scope.launch(Dispatchers.IO) { pushTelemetry() }
                return
            }
            if (now - lastNetworkReconnectMs < 3_000L) {
                return
            }
        }
        lastNetworkReconnectMs = now
        reconnectJob?.cancel()
        reconnectDelayMs = 500L
        if (_status.value.connected && ws != null && !force) {
            scope.launch(Dispatchers.IO) { pushTelemetry() }
        } else {
            var stale: WebSocket? = null
            val shouldConnect = synchronized(wsLock) {
                if (!force && connecting.get()) {
                    false
                } else {
                    stale = ws
                    ws = null
                    connecting.set(false)
                    true
                }
            }
            if (shouldConnect) {
                runCatching { stale?.cancel() }
                connect()
            }
        }
    }

    fun refreshLanEndpoints() {
        if (_status.value.connected) {
            sendJson(
                mapOf(
                    "type" to "mesh_endpoints_update",
                    "meshPubKey" to meshKeyPair.publicKeyHex,
                    "lanEndpoints" to LanEndpointDetector.detectLanEndpoints().map { it.toMap() },
                    "webrtc" to true
                )
            )
        }
    }

    fun stop() {
        stopping = true
        connecting.set(false)
        reconnectJob?.cancel()
        telemetryJob?.cancel()
        heartbeatJob?.cancel()
        directStatsJob?.cancel()
        activeRequests.values.forEach { it.cancel() }
        activeRequests.clear()
        runCatching { directPeerManager.stop() }
        runCatching { webrtcTransport.closeAll("Agent shutting down") }
        runCatching { backupWorker.stop() }
        runCatching { telemetryCollector.persistUsage(force = true) }
        val toClose: WebSocket?
        synchronized(wsLock) {
            toClose = ws
            ws = null
        }
        try { toClose?.close(1000, "Agent shutting down") } catch (_: Exception) {}
        updateStatus(connected = false)
    }

    private fun updateStatus(connected: Boolean? = null, lastError: String? = _status.value.lastError, lastMsgAt: String? = _status.value.lastHubMsgAt) {
        val cfg = runCatching { configManager.loadCached() }.getOrNull()
        _status.value = UplinkUiStatus(
            connected = connected ?: _status.value.connected,
            linked = cfg?.linked ?: _status.value.linked,
            nodeId = cfg?.nodeId ?: _status.value.nodeId,
            ownerUsername = cfg?.ownerUsername ?: _status.value.ownerUsername,
            hubUrl = cfg?.hubUrl ?: _status.value.hubUrl,
            lastHubMsgAt = lastMsgAt,
            lastError = lastError
        )
    }

    fun sendJson(obj: Any): Boolean {
        val socket = ws ?: return false
        val encoded = gson.toJson(obj)
        telemetryCollector.recordAgentTraffic(0L, encoded.toByteArray(Charsets.UTF_8).size.toLong())
        val ok = socket.send(encoded)
        if (ok) lastOutboundOkMs = System.currentTimeMillis()
        return ok
    }

    fun connect() {
        if (stopping) return
        val cfg = try {
            configManager.load()
        } catch (t: Throwable) {
            updateStatus(connected = false, lastError = t.message ?: "Secret vault unavailable")
            return
        }
        if (!cfg.linked || cfg.nodeId.isNullOrBlank() || cfg.nodeSecret.isNullOrBlank()) {
            updateStatus(connected = false, lastError = "Device not linked yet. Pair with Hub below.")
            return
        }
        val url = try {
            getWsEndpoint(cfg)
        } catch (e: Exception) {
            updateStatus(connected = false, lastError = e.message)
            return
        }
        synchronized(wsLock) {
            if (ws != null || !connecting.compareAndSet(false, true)) return
        }

        val req = Request.Builder()
            .url(url)
            .header("x-node-id", cfg.nodeId!!)
            .header("x-node-secret", cfg.nodeSecret!!)
            .header("x-device-id", cfg.deviceId)
            .header("x-agent-version", ConfigManager.AGENT_VERSION)
            .header("x-runtime-type", "android")
            .build()

        updateStatus(lastError = null)
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val isCurrent = synchronized(wsLock) {
                    connecting.set(false)
                    !stopping && (ws === webSocket)
                }
                if (!isCurrent) {
                    webSocket.close(1000, "stopping")
                    return
                }
                openedAtMs = System.currentTimeMillis()
                lastInboundFrameMs = openedAtMs
                lastOutboundOkMs = openedAtMs
                val curCfg = try {
                    configManager.load()
                } catch (t: Throwable) {
                    updateStatus(connected = false, lastError = t.message ?: "Config load failed")
                    webSocket.close(1011, "vault error")
                    return
                }
                cachedMaxResponseBytes = curCfg.maxResponseBytes
                val profile = if (curCfg.telemetry.deviceInfo) {
                    telemetryCollector.buildDeviceProfile(curCfg)
                } else {
                    mapOf("redacted" to true, "deviceName" to curCfg.deviceName, "agentVersion" to ConfigManager.AGENT_VERSION)
                }
                sendJson(
                    mapOf(
                        "type" to "agent_hello",
                        "nodeId" to curCfg.nodeId,
                        "deviceId" to curCfg.deviceId,
                        "deviceFingerprint" to telemetryCollector.getDeviceFingerprint(),
                        "deviceName" to curCfg.deviceName,
                        "deviceTier" to (deviceProfile?.tier?.name ?: DeviceTier.BALANCED.name),
                        "deviceProfile" to deviceProfile?.toMetadataMap(),
                        "agentVersion" to BuildConfig.VERSION_NAME,
                        "profile" to profile,
                        "fencingEpoch" to curCfg.fencingEpoch,
                        "writeFenced" to curCfg.writeFenced,
                        "meshPubKey" to meshKeyPair.publicKeyHex,
                        "lanEndpoints" to LanEndpointDetector.detectLanEndpoints().map { it.toMap() },
                        "webrtc" to true
                    ) + buildNodeCapabilityMetadata()
                )
                updateStatus(connected = true, lastError = null, lastMsgAt = java.time.Instant.now().toString())
                auditLogger.write("[UPLINK_OPEN] Connected to $url")
                startHeartbeatLoop()
                startTelemetryLoop()
                startDirectStatsLoop()
                scope.launch(Dispatchers.IO) { pushTelemetry() }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (webSocket !== ws) {
                    auditLogger.write("[UPLINK_STALE_DROP] Ignored frame on non-active socket")
                    return
                }
                lastInboundFrameMs = System.currentTimeMillis()
                if (text.length > 2 * 1024 * 1024) {
                    auditLogger.write("[UPLINK_DROP] Oversized hub frame (${text.length} chars) dropped")
                    return
                }
                telemetryCollector.recordAgentTraffic(text.toByteArray(Charsets.UTF_8).size.toLong(), 0L)
                // Lightweight status touch only: updateStatus() reloads the
                // sealed config (Keystore unseals) and must never run on
                // OkHttp's reader thread per inbound frame.
                _status.value = _status.value.copy(lastHubMsgAt = java.time.Instant.now().toString())
                val msg: Map<String, Any?> = try {
                    HubFrameContract.parseJsonObject(gson, text) ?: run {
                        auditLogger.write("[UPLINK_PARSE_ERR] Empty JSON frame from Hub")
                        return
                    }
                } catch (e: Exception) {
                    auditLogger.write("[UPLINK_PARSE_ERR] " + e.javaClass.simpleName + ": " + e.message)
                    return
                }
                val reqId = msg["reqId"]?.toString()
                if (msg["type"]?.toString() == "cancel_req" && !reqId.isNullOrBlank()) {
                    activeRequests.remove(reqId)?.cancel(CancellationException("Cancelled by Hub"))
                    auditLogger.write("[CANCEL_OK] reqId=$reqId")
                    return
                }
                if (!reqId.isNullOrBlank() && activeRequests.size >= cachedMaxInFlight) {
                    sendJson(
                        HubFrameContract.errorFrame(
                            reqId, HubFrameContract.correlationIdOf(msg), 429, null,
                            "Agent busy: too many concurrent hub requests ($cachedMaxInFlight). Retry shortly."
                        )
                    )
                    return
                }
                val job = scope.launch(Dispatchers.IO, start = CoroutineStart.LAZY) {
                    handleHubMessage(msg)
                }
                if (!reqId.isNullOrBlank()) {
                    activeRequests[reqId] = job
                    job.invokeOnCompletion { activeRequests.remove(reqId, job) }
                }
                job.start()
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
                handleDisconnect(webSocket, code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handleDisconnect(webSocket, code, reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val code = response?.code ?: 0
                handleDisconnect(webSocket, code, t.message ?: "WebSocket failure")
            }
        }
        synchronized(wsLock) {
            if (stopping) {
                connecting.set(false)
                return
            }
            val created = httpClient.newWebSocket(req, listener)
            ws = created
        }
    }

    private fun formatDisconnectReason(code: Int, reason: String): String {
        val clean = reason.trim()
        return when {
            code == 4410 -> "Node was unlinked or revoked on Central Hub"
            code == 4401 || code == 4403 -> "Authentication rejected by Hub ($code${if (clean.isNotBlank()) ": $clean" else ""})"
            code == 1000 && clean.contains("Agent shutting down", ignoreCase = true) -> "Disconnected cleanly"
            code == 1000 && clean.contains("Replaced", ignoreCase = true) -> "Replaced by a newer uplink connection"
            code == 1006 || clean.contains("unexpected end of stream", ignoreCase = true) -> "Connection interrupted by network; reconnecting"
            code == 0 -> if (clean.isNotBlank()) "Network error: $clean" else "Unable to reach Central Hub"
            else -> "Disconnected ($code${if (clean.isNotBlank()) ": $clean" else ""})"
        }
    }

    private fun handleDisconnect(socket: WebSocket, code: Int, reason: String) {
        val isCurrentSocket = synchronized(wsLock) {
            if (socket !== ws) {
                false
            } else {
                ws = null
                connecting.set(false)
                true
            }
        }
        // Ignore stale/spurious close events (including "Replaced") from older socket instances
        if (!isCurrentSocket) return
        telemetryJob?.cancel()
        heartbeatJob?.cancel()
        directStatsJob?.cancel()
        activeRequests.values.forEach { it.cancel() }
        activeRequests.clear()
        val readableReason = formatDisconnectReason(code, reason)
        auditLogger.write("[UPLINK_CLOSE] code=" + code + " reason=" + readableReason)
        updateStatus(connected = false, lastError = readableReason)
        if (openedAtMs > 0 && System.currentTimeMillis() - openedAtMs >= 15_000L) {
            reconnectDelayMs = 1500L
        }
        if (code == 4410 || ((code == 4401 || code == 4403) && reason.contains(Regex("revoked|unlinked", RegexOption.IGNORE_CASE)))) {
            runCatching { directPeerManager.stop() }
            runCatching { backupWorker.stop() }
            runCatching {
                val cfg = configManager.load()
                cfg.linked = false
                cfg.nodeSecret = null
                configManager.save(cfg)
            }
            auditLogger.write("[REVOKED] Hub revoked node ($code: $reason)")
            updateStatus(connected = false, lastError = readableReason)
            return
        }
        if (code == 1000 && reason.contains("Replaced", ignoreCase = true)) {
            reconnectDelayMs = maxOf(reconnectDelayMs, 5_000L)
        } else if (code == 4401 || code == 4403) {
            reconnectDelayMs = 60_000L
        }
        scheduleReconnect()
    }

    private fun scheduleReconnect() {
        if (stopping) return
        reconnectJob?.cancel()
        val delayMs = reconnectDelayMs + (0..700).random()
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(15_000L)
        reconnectJob = scope.launch(Dispatchers.IO) {
            delay(delayMs)
            connect()
        }
    }

    private fun startHeartbeatLoop() {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch(Dispatchers.IO) {
            while (isActive && !stopping) {
                delay(UplinkHealthContract.HEARTBEAT_INTERVAL_MS)
                if (_status.value.connected) {
                    sendJson(mapOf("type" to "agent_heartbeat", "ts" to System.currentTimeMillis()) + buildNodeCapabilityMetadata())
                }
            }
        }
    }

    private fun startTelemetryLoop() {
        telemetryJob?.cancel()
        val cfg = configManager.loadCached(maxAgeMs = 15_000L)
        val desired = deviceProfile?.telemetryIntervalMs ?: cfg.telemetryIntervalMs
        val interval = desired.coerceAtLeast(8_000L)
        telemetryJob = scope.launch(Dispatchers.IO) {
            while (isActive && !stopping) {
                delay(interval)
                pushTelemetry()
            }
        }
    }

    private fun startDirectStatsLoop() {
        directStatsJob?.cancel()
        directStatsJob = scope.launch(Dispatchers.IO) {
            while (isActive && !stopping) {
                delay(9_000L)
                if (_status.value.connected) {
                    val frame = runCatching { directPeerManager.buildDirectPeerStats() }.getOrNull()
                    if (frame != null) sendJson(frame)
                    val sessFrame = runCatching { directPeerManager.buildDirectPeerSessionsFrame() }.getOrNull()
                    if (sessFrame != null) sendJson(sessFrame)
                }
            }
        }
    }

    suspend fun pushTelemetry(): Map<String, Any?>? {
        if (!_status.value.connected) return null
        val cfg = configManager.loadCached(maxAgeMs = 15_000L)
        val hw = telemetryCollector.collect(cfg).toMutableMap()
        val redis = try { redisManager.getRedisSummary() } catch (_: Exception) { null }
        val redisHealthy = redis != null || redisManager.isLocalPingOk()
        hw["redisHealthy"] = redisHealthy
        if (deviceProfile != null) {
            hw["deviceTier"] = deviceProfile.tier.name
        }
        sendJson(
            mapOf(
                "type" to "telemetry",
                "nodeId" to cfg.nodeId,
                "deviceTier" to (deviceProfile?.tier?.name ?: DeviceTier.BALANCED.name),
                "hardware" to hw,
                "redis" to redis,
                "redisHealthy" to redisHealthy
            ) + buildNodeCapabilityMetadata()
        )
        return mapOf("hardware" to hw, "redis" to redis, "redisHealthy" to redisHealthy)
    }

    @Suppress("UNCHECKED_CAST")
    private suspend fun handleHubMessage(msg: Map<String, Any?>) {
        val type = msg["type"]?.toString() ?: return
        val reqId = HubFrameContract.reqIdOf(msg)
        val correlationId = HubFrameContract.correlationIdOf(msg)

        if (type == "reconnect") {
            val wait = ((msg["afterMs"] as? Number)?.toLong() ?: 2000L).coerceIn(500L, 15_000L)
            reconnectDelayMs = wait
            return
        }
        if (type == "agent_heartbeat_ack") {
            return
        }
        if (type == "hub_ping") {
            sendJson(mapOf("type" to "hub_pong", "pingId" to msg["pingId"], "ts" to msg["ts"]))
            return
        }
        if (type == "ping") {
            sendJson(mapOf("type" to "pong", "reqId" to reqId, "correlationId" to correlationId, "ts" to System.currentTimeMillis()))
            return
        }
        if (type == "direct_peer_connect") {
            directPeerManager.connectPeer(msg)
            return
        }
        if (type == "direct_peer_revoke" || type == "relay_revoke_route") {
            val sid = (msg["peerSessionId"] ?: msg["sessionId"])?.toString().orEmpty()
            val rid = msg["routeId"]?.toString().orEmpty()
            val tid = msg["tokenId"]?.toString().orEmpty()
            val reason = msg["reason"]?.toString() ?: "Revoked by Hub"
            if (sid.isNotBlank()) {
                directPeerManager.revokePeer(sid, reason)
                webrtcTransport.revokeSession(sid, reason)
            } else if (tid.isNotBlank()) {
                directPeerManager.revokeByTokenId(tid, reason)
            }
            if (rid.isNotBlank()) webrtcTransport.revokeSession(rid, reason)
            return
        }
        if (type == "webrtc_offer" || type == "webrtc_ice") {
            webrtcTransport.handleSignal(msg)
            return
        }
        if (type == "app_config_update") {
            val ov = AdminLimitOverrides(
                autoTuneEnabled = msg["androidAutoTuneEnabled"] != false,
                maxLanOverride = (msg["androidMaxLanOverride"] as? Number)?.toInt() ?: 0,
                maxWebRtcOverride = (msg["androidMaxWebRtcOverride"] as? Number)?.toInt() ?: 0,
                maxRelayOverride = (msg["androidMaxRelayOverride"] as? Number)?.toInt() ?: 0,
                maxInFlightOverride = (msg["androidMaxInFlightOverride"] as? Number)?.toInt() ?: 0
            )
            DeviceCapabilityTuner.updateAdminOverrides(ov)
            refreshCapabilityTuning()
            if (_status.value.connected) {
                sendJson(mapOf("type" to "agent_heartbeat", "ts" to System.currentTimeMillis()) + buildNodeCapabilityMetadata())
            }
            auditLogger.write("[APP_CFG_SYNC] Updated dynamic capability limits from Hub Admin")
            return
        }
        if (type == "push_update_prompt") {
            _updatePrompt.value = msg
            auditLogger.write("[APP_UPDATE_PROMPT] version=${msg["latestVersion"] ?: "--"}")
            return
        }
        if (type == "toggle_relay_mode") {
            val en = msg["enabled"] == true
            if (appContext != null) {
                if (en) RegionalRelayService.start(appContext) else RegionalRelayService.stop(appContext)
            }
            auditLogger.write("[RELAY_MODE_TOGGLE] enabled=$en")
            return
        }
        if (type == "admin_notice") {
            val txt = msg["message"]?.toString()?.takeIf { it.isNotBlank() }
            if (txt != null) {
                _adminNotice.value = txt
                auditLogger.write("[ADMIN_NOTICE] $txt")
            }
            return
        }
        if (type == "backup_config_sync") {
            backupWorker.applyConfig(
                enabled = msg["backupEnabled"] == true,
                uri = msg["byoMongoUri"]?.toString(),
                owner = msg["ownerId"]?.toString(),
                nodeId = msg["logicalNodeId"]?.toString(),
                provider = msg["backupProvider"]?.toString(),
                tursoEndpointUrl = msg["tursoUrl"]?.toString(),
                tursoToken = msg["tursoAuthToken"]?.toString()
            )
            return
        }

        // No configManager.load() here: it sat outside the try below, so a
        // vault/load failure silently dropped the frame (hub 5000ms
        // timeout), and its Keystore unseals serialized every command.
        // Admin/config branches load fresh config inside the try.
        fun replyOk(data: Any?) {
            val rid = reqId ?: return
            val encoded = gson.toJson(HubFrameContract.responseFrame(rid, correlationId, data))
            val bytes = encoded.toByteArray(Charsets.UTF_8).size
            val cap = cachedMaxResponseBytes
            if (bytes > cap) {
                sendJson(
                    HubFrameContract.errorFrame(
                        rid, correlationId, 413, null,
                        "Response payload (${bytes}B) exceeds uplink cap (${cap}B). Use SCAN/LRANGE pagination."
                    )
                )
            } else {
                telemetryCollector.recordAgentTraffic(0L, bytes.toLong())
                val sent = ws?.send(encoded) ?: false
                if (sent) lastOutboundOkMs = System.currentTimeMillis()
                else auditLogger.write("[RESP_SEND_FAIL] reqId=$rid type=$type socket closed or queue full")
            }
        }

        fun replyErr(err: Throwable) {
            if (err is CancellationException && err !is TimeoutCancellationException) return
            val rid = reqId ?: return
            val ge = err as? GuardException
            val code = if (err is TimeoutCancellationException) 504 else (ge?.statusCode ?: 500)
            auditLogger.write("[RESP_ERR] reqId=" + rid + " code=" + code + " err=" + (err.message ?: err.javaClass.simpleName))
            sendJson(
                HubFrameContract.errorFrame(
                    rid, correlationId, code, ge?.errCode,
                    err.message ?: "Agent execution error"
                )
            )
        }

        try {
            val timeoutMs = ((msg["timeoutMs"] as? Number)?.toLong() ?: 30_000L).coerceIn(500L, 120_000L)
            withTimeout(HubFrameContract.effectiveTimeoutMs(timeoutMs)) {
                val db = (msg["db"] as? Number)?.toInt() ?: 0
                val role = msg["role"]?.toString() ?: "readwrite"
                val sourceTag = msg["sourceTag"]?.toString() ?: "hub"
                val isCli = msg["isConsoleCli"] == true
                val epoch = (msg["epoch"] as? Number)?.toInt()
                val reqEpoch = msg["requireEpoch"] == true
                val allowFenced = msg["allowWhenFenced"] == true

                when (type) {
                    "backup_restore" -> {
                        val dbs = (msg["dbs"] as? List<*>)?.mapNotNull { (it as? Number)?.toInt() }
                        val res = backupWorker.restoreFromBackup(
                            requestedOwnerId = msg["ownerId"]?.toString(),
                            requestedLogicalNodeId = msg["logicalNodeId"]?.toString(),
                            dbs = dbs
                        )
                        val payload = mapOf(
                            "ok" to res.ok,
                            "skipped" to res.skipped,
                            "reason" to res.reason,
                            "restoredKeys" to res.restoredKeys,
                            "skippedExpired" to res.skippedExpired,
                            "failedKeys" to res.failedKeys,
                            "dbs" to res.dbs
                        )
                        if (reqId != null) replyOk(payload) else sendJson(payload + ("type" to "backup_restore_result"))
                    }
                    "redis_cmd" -> {
                        val cmd = HubFrameContract.cmdOf(msg)
                        replyOk(redisManager.execCommand(db, cmd, role, sourceTag, isCli, epoch, reqEpoch, allowFenced))
                    }
                    "redis_pipeline" -> {
                        val cmds = (msg["commands"] as? List<*>)?.map { row ->
                            (row as? List<*>)?.map { it?.toString() ?: "" } ?: emptyList()
                        } ?: emptyList()
                        val atomic = msg["atomic"] == true
                        replyOk(redisManager.execPipeline(db, cmds, role, sourceTag, isCli, atomic, epoch, reqEpoch, allowFenced))
                    }
                    "admin_op" -> {
                        val op = msg["op"]?.toString().orEmpty()
                        val payload = (msg["payload"] as? Map<String, Any?>) ?: emptyMap()
                        when (op) {
                            "audit_list" -> replyOk(mapOf("logs" to auditLogger.getRing()))
                            "audit_clear" -> { auditLogger.clear(); auditLogger.write("[AUDIT_CLEAR] Cleared"); replyOk(mapOf("cleared" to true)) }
                            "telemetry_now" -> replyOk(pushTelemetry())
                            "telemetry_privacy" -> {
                                val cfg = configManager.load()
                                (payload["deviceInfo"] as? Boolean)?.let { cfg.telemetry.deviceInfo = it }
                                (payload["battery"] as? Boolean)?.let { cfg.telemetry.battery = it }
                                (payload["network"] as? Boolean)?.let { cfg.telemetry.network = it }
                                (payload["networkDetails"] as? Boolean)?.let { cfg.telemetry.networkDetails = it }
                                (payload["gps"] as? Boolean)?.let { cfg.telemetry.gps = it }
                                configManager.save(cfg)
                                replyOk(mapOf("telemetry" to cfg.telemetry))
                                pushTelemetry()
                            }
                            "power_override" -> {
                                val cfg = configManager.load()
                                val raw = payload["override"]?.toString()?.trim() ?: "auto"
                                val mode = if (raw in ConfigManager.VALID_POWER_MODES) raw else "auto"
                                cfg.powerOverride = mode
                                configManager.save(cfg)
                                CommandSecurityGuard.updateGuardPolicy(if (mode == "auto") "performance" else mode, null, mode, cfg.thermalHardCutoffC)
                                replyOk(mapOf("powerOverride" to mode))
                                pushTelemetry()
                            }
                            "agent_config_get" -> replyOk(mapOf("settings" to getSafeConfigSnapshot(configManager.loadCached(maxAgeMs = 15_000L))))
                            "agent_config_update" -> replyOk(applyConfigPatch(configManager.load(), payload))
                            else -> replyOk(redisManager.handleAdminOp(op, payload, epoch, reqEpoch, allowFenced))
                        }
                    }
                    "control" -> {
                        when (msg["action"]?.toString()) {
                            "set_epoch" -> replyOk(redisManager.setFencingEpochEnforced((msg["epoch"] as? Number)?.toInt(), msg["fenced"] as? Boolean))
                            "restart_redis" -> {
                                redisManager.stopServer()
                                redisManager.startServer()
                                replyOk(mapOf("restarted" to true))
                                pushTelemetry()
                            }
                            "graceful_disconnect", "github_retire" -> {
                                stopping = true
                                reconnectJob?.cancel()
                                replyOk(mapOf("disconnecting" to true))
                                ws?.close(1000, "Requested by Hub")
                            }
                            else -> throw GuardException("Unsupported control action: ${msg["action"]}", 400)
                        }
                    }
                    // Never silently drop a reqId frame: an unanswered frame
                    // is indistinguishable from a dead node at the hub.
                    else -> throw GuardException("Unsupported hub frame type: $type", 400)
                }
            }
        } catch (err: Throwable) {
            replyErr(err)
        }
    }

    private fun getSafeConfigSnapshot(c: RedRelayConfig): Map<String, Any?> = mapOf(
        "redisMaxMemory" to c.redisMaxMemory,
        "redisEvictionPolicy" to c.redisEvictionPolicy,
        "aofEnabled" to c.aofEnabled,
        "maxPipelineSize" to c.maxPipelineSize,
        "maxResponseBytes" to c.maxResponseBytes,
        "redisUseUnixSocket" to c.redisUseUnixSocket,
        "redisBackend" to c.redisBackend,
        "auditLogWrites" to c.auditLogWrites,
        "auditLogReads" to c.auditLogReads,
        "powerOverride" to c.powerOverride,
        "thermalEcoOn" to c.thermalEcoOn,
        "thermalEcoOff" to c.thermalEcoOff,
        "thermalThrottleOn" to c.thermalThrottleOn,
        "thermalThrottleOff" to c.thermalThrottleOff,
        "thermalHardCutoffC" to c.thermalHardCutoffC,
        "telemetryIntervalMs" to c.telemetryIntervalMs,
        "gpsIntervalMs" to c.gpsIntervalMs,
        "backupIntervalMin" to c.backupIntervalMin,
        "backupRetentionCount" to c.backupRetentionCount,
        "backupEncrypt" to c.backupEncrypt,
        "backupKeyId" to c.backupKeyId,
        "telemetry" to c.telemetry,
        "offsiteBackup" to mapOf(
            "enabled" to c.offsiteBackup.enabled,
            "endpoint" to c.offsiteBackup.endpoint,
            "bucket" to c.offsiteBackup.bucket,
            "region" to c.offsiteBackup.region,
            "prefix" to c.offsiteBackup.prefix,
            "accessKeyId" to c.offsiteBackup.accessKeyId,
            "hasSecret" to c.offsiteBackup.secretAccessKey.isNotBlank()
        )
    )

    @Suppress("UNCHECKED_CAST")
    private fun applyConfigPatch(c: RedRelayConfig, p: Map<String, Any?>): Map<String, Any?> {
        val applied = mutableListOf<String>()
        var loopDirty = false
        var guardDirty = false
        fun parseRedisBytes(raw: String): Long? {
            val s = raw.trim().lowercase()
            s.toLongOrNull()?.let { return it }
            val m = Regex("^(\\d+)(kb|k|mb|m|gb|g)$").matchEntire(s) ?: return null
            val n = m.groupValues[1].toLongOrNull() ?: return null
            return when (m.groupValues[2]) {
                "k", "kb" -> n * 1024L
                "m", "mb" -> n * 1024L * 1024L
                "g", "gb" -> n * 1024L * 1024L * 1024L
                else -> null
            }
        }
        // Phase 1: Validate every incoming field before mutating Redis or config
        val nextMaxMem = (p["redisMaxMemory"] as? String)?.trim()?.lowercase()?.also { mm ->
            if (!Regex("^\\d+(mb|gb|m|g|kb|k)$").matches(mm)) throw GuardException("Invalid redisMaxMemory format", 400)
        }
        val nextEviction = (p["redisEvictionPolicy"] as? String)?.trim()?.also { pol ->
            if (pol !in ConfigManager.VALID_EVICTION_POLICIES) throw GuardException("Invalid eviction policy: $pol", 400)
        }
        val nextAof = p["aofEnabled"] as? Boolean
        val nextPipeline = (p["maxPipelineSize"] as? Number)?.toInt()?.also { n ->
            if (n !in 10..500) throw GuardException("maxPipelineSize must be 10..500", 400)
        }
        val nextMaxResp = (p["maxResponseBytes"] as? Number)?.toInt()?.also { n ->
            if (n !in 262_144..(6 * 1024 * 1024)) throw GuardException("maxResponseBytes must be 256KB..6MB", 400)
        }
        val nextPower = (p["powerOverride"] as? String)?.trim()?.also { mode ->
            if (mode !in ConfigManager.VALID_POWER_MODES) throw GuardException("Invalid powerOverride", 400)
        }
        val nextTelInterval = (p["telemetryIntervalMs"] as? Number)?.toLong()?.also { n ->
            if (n !in 5000L..300_000L) throw GuardException("telemetryIntervalMs must be 5000..300000ms", 400)
        }
        val nextOffsite = p["offsiteBackup"] as? Map<String, Any?>
        val nextOffsiteEp = nextOffsite?.let { ob ->
            val ep = ob["endpoint"]?.toString()?.trim()?.take(260) ?: c.offsiteBackup.endpoint
            if (ep.isNotEmpty() && !ep.startsWith("https://", ignoreCase = true)) {
                throw GuardException("Offsite S3 endpoint must use https://", 400)
            }
            ep
        }

        // Phase 2: Apply Redis runtime settings atomically (with readback + rollback on failure)
        val redisOps = mutableListOf<Triple<String, String, (String) -> Boolean>>()
        nextMaxMem?.let { mm ->
            val expectedBytes = parseRedisBytes(mm)
            redisOps.add(Triple("maxmemory", mm) { actual ->
                actual.equals(mm, ignoreCase = true) || (expectedBytes != null && parseRedisBytes(actual) == expectedBytes)
            })
        }
        nextEviction?.let { pol ->
            redisOps.add(Triple("maxmemory-policy", pol) { actual -> actual.equals(pol, ignoreCase = true) })
        }
        nextAof?.let { aof ->
            val expected = if (aof) "yes" else "no"
            redisOps.add(Triple("appendonly", expected) { actual -> actual.equals(expected, ignoreCase = true) })
        }
        if (redisOps.isNotEmpty()) {
            val admin = runCatching { redisManager.getAdminClient(0) }.getOrNull()
                ?: throw GuardException("Local Redis admin connection unavailable; cannot apply Redis settings", 503)
            val appliedRedis = mutableListOf<Pair<String, String>>()
            try {
                for ((param, value, matches) in redisOps) {
                    val prev = runCatching { (admin.call("CONFIG", "GET", param) as? List<*>)?.getOrNull(1)?.toString()?.trim() }.getOrNull()
                    admin.call("CONFIG", "SET", param, value)
                    val readback = admin.call("CONFIG", "GET", param) as? List<*>
                    val actual = readback?.getOrNull(1)?.toString()?.trim()
                    if (actual == null || !matches(actual)) {
                        throw GuardException("Redis CONFIG SET $param verification failed (expected '$value', got '${actual ?: "null"}')", 502)
                    }
                    if (!prev.isNullOrBlank()) appliedRedis.add(param to prev)
                }
            } catch (err: Throwable) {
                for ((param, prevVal) in appliedRedis.asReversed()) {
                    runCatching { admin.call("CONFIG", "SET", param, prevVal) }
                }
                if (err is GuardException) throw err
                throw GuardException("Redis CONFIG SET failed (rolled back): ${err.message ?: "unknown error"}", 502)
            }
        }

        // Phase 3: Commit validated values to config object and persist
        nextMaxMem?.let { c.redisMaxMemory = it; applied.add("redisMaxMemory") }
        nextEviction?.let { c.redisEvictionPolicy = it; applied.add("redisEvictionPolicy") }
        nextAof?.let { c.aofEnabled = it; applied.add("aofEnabled") }
        nextPipeline?.let { c.maxPipelineSize = it; applied.add("maxPipelineSize") }
        nextMaxResp?.let { c.maxResponseBytes = it; applied.add("maxResponseBytes") }
        (p["redisUseUnixSocket"] as? Boolean)?.let { c.redisUseUnixSocket = it; applied.add("redisUseUnixSocket") }
        (p["auditLogWrites"] as? Boolean)?.let { c.auditLogWrites = it; applied.add("auditLogWrites") }
        (p["auditLogReads"] as? Boolean)?.let { c.auditLogReads = it; applied.add("auditLogReads") }
        nextPower?.let { c.powerOverride = it; guardDirty = true; applied.add("powerOverride") }
        (p["thermalEcoOn"] as? Number)?.toInt()?.coerceIn(30, 65)?.let {
            c.thermalEcoOn = it; c.thermalEcoOff = maxOf(28, it - 3); applied.add("thermalEcoOn")
        }
        (p["thermalThrottleOn"] as? Number)?.toInt()?.coerceIn(32, 75)?.let {
            c.thermalThrottleOn = it; c.thermalThrottleOff = maxOf(30, it - 4); applied.add("thermalThrottleOn")
        }
        (p["thermalHardCutoffC"] as? Number)?.toInt()?.coerceIn(36, 85)?.let {
            c.thermalHardCutoffC = it; guardDirty = true; applied.add("thermalHardCutoffC")
        }
        nextTelInterval?.let { n ->
            if (n != c.telemetryIntervalMs) loopDirty = true
            c.telemetryIntervalMs = n; applied.add("telemetryIntervalMs")
        }
        (p["gpsIntervalMs"] as? Number)?.toLong()?.coerceIn(30_000L, 3_600_000L)?.let {
            c.gpsIntervalMs = it; applied.add("gpsIntervalMs")
        }
        (p["backupIntervalMin"] as? Number)?.toInt()?.coerceIn(5, 1440)?.let {
            c.backupIntervalMin = it; applied.add("backupIntervalMin")
        }
        (p["backupRetentionCount"] as? Number)?.toInt()?.coerceIn(1, 50)?.let {
            c.backupRetentionCount = it; applied.add("backupRetentionCount")
        }
        (p["backupEncrypt"] as? Boolean)?.let { c.backupEncrypt = it; applied.add("backupEncrypt") }

        if (nextOffsite != null && nextOffsiteEp != null) {
            c.offsiteBackup.enabled = (nextOffsite["enabled"] as? Boolean) ?: c.offsiteBackup.enabled
            c.offsiteBackup.endpoint = nextOffsiteEp
            nextOffsite["bucket"]?.toString()?.trim()?.take(120)?.let { c.offsiteBackup.bucket = it }
            nextOffsite["region"]?.toString()?.trim()?.take(48)?.let { c.offsiteBackup.region = it }
            nextOffsite["prefix"]?.toString()?.trim()?.take(120)?.let { c.offsiteBackup.prefix = it }
            nextOffsite["accessKeyId"]?.toString()?.trim()?.take(160)?.let { c.offsiteBackup.accessKeyId = it }
            nextOffsite["secretAccessKey"]?.toString()?.trim()?.take(200)?.takeIf { it.isNotEmpty() }?.let { c.offsiteBackup.secretAccessKey = it }
            applied.add("offsiteBackup")
        }

        configManager.save(c)
        cachedMaxResponseBytes = c.maxResponseBytes
        if (guardDirty) {
            val mode = c.powerOverride
            CommandSecurityGuard.updateGuardPolicy(if (mode == "auto") "performance" else mode, null, mode, c.thermalHardCutoffC)
        }
        if (loopDirty && _status.value.connected) startTelemetryLoop()
        auditLogger.write("[SETTINGS_SYNC] Updated: ${applied.joinToString(", ").ifEmpty { "none" }}")
        return mapOf("updated" to true, "appliedFields" to applied, "restartRequired" to false, "settings" to getSafeConfigSnapshot(c))
    }

    fun initPairing(): PairInitResult {
        val cfg = configManager.load()
        val hub = ConfigManager.validateHubUrl(cfg.hubUrl)
        val profile = telemetryCollector.buildDeviceProfile(cfg)
        val hw = telemetryCollector.collect(cfg)
        val payload = gson.toJson(
            mapOf(
                "deviceId" to cfg.deviceId,
                "deviceFingerprint" to telemetryCollector.getDeviceFingerprint(),
                "deviceName" to cfg.deviceName,
                "profile" to profile,
                "initialTelemetry" to hw
            )
        )
        val req = Request.Builder()
            .url("$hub/api/pair/init")
            .post(payload.toRequestBody("application/json".toMediaType()))
            .build()

        pairHttpClient.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val map: Map<String, Any?> = HubFrameContract.parseJsonObject(gson, raw) ?: emptyMap()
            if (!resp.isSuccessful || map["ok"] != true) {
                throw IllegalStateException(map["error"]?.toString() ?: "Hub pairing failed HTTP ${resp.code}")
            }
            val code = map["pairCode"]?.toString().orEmpty()
            val pairingId = map["pairingId"]?.toString().orEmpty()
            val secret = map["pollSecret"]?.toString().orEmpty()
            val verifyUrl = map["verifyUrl"]?.toString() ?: "$hub/pair?code=$code"
            return PairInitResult(pairingId, code, secret, verifyUrl)
        }
    }

    fun pollPairing(pair: PairInitResult): String {
        val cfg = configManager.load()
        val hub = ConfigManager.validateHubUrl(cfg.hubUrl)
        val req = Request.Builder()
            .url("$hub/api/pair/poll/${pair.pairingId}")
            .header("x-poll-secret", pair.pollSecret)
            .get()
            .build()
        pairHttpClient.newCall(req).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val map: Map<String, Any?> = HubFrameContract.parseJsonObject(gson, raw) ?: emptyMap()
            if (!resp.isSuccessful || map["ok"] != true) return "pending"
            val status = map["status"]?.toString() ?: "pending"
            if (status == "approved" && map["nodeId"] != null && map["nodeSecret"] != null) {
                cfg.linked = true
                cfg.nodeId = map["nodeId"].toString()
                cfg.nodeSecret = map["nodeSecret"].toString()
                cfg.ownerUsername = map["ownerUsername"]?.toString() ?: "user"
                map["nodeName"]?.toString()?.takeIf { it.isNotBlank() }?.let { cfg.deviceName = it }
                cfg.wsUrl = map["wsUrl"]?.toString()
                configManager.save(cfg)
                cachedMaxResponseBytes = cfg.maxResponseBytes
                auditLogger.write("[PAIR_APPROVED] Linked as ${cfg.nodeId} (@${cfg.ownerUsername})")
                updateStatus()
            }
            return status
        }
    }
}
