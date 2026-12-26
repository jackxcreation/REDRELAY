package com.redrelay.android.network

import android.annotation.SuppressLint
import android.os.Build
import android.provider.Settings
import com.google.gson.Gson
import com.redrelay.android.RedRelayApp
import com.redrelay.android.service.RedRelayForegroundService
import com.redrelay.android.ui.state.AppControlBus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Strictly owner-isolated persistent WebSocket client (/ws/app) for RedRelay Android.
 * Primary transport for live telemetry, node transitions, alerts & remote admin controls;
 * HTTP polling activates ONLY as an automatic fallback while this socket is disconnected.
 */
class AppLiveWsClient(
    private val app: RedRelayApp,
    private val onSnapshotSync: (Map<*, *>) -> Unit,
    private val onTelemetryEvent: (String, Map<*, *>) -> Unit,
    private val onNodeStatusEvent: (String, Map<*, *>) -> Unit,
    private val onAlertEvent: (Map<*, *>) -> Unit,
    private val onAdminCommand: (String, Map<*, *>) -> Unit,
    private val onAdminAlert: (String, String, String) -> Unit
) {
    private val gson = Gson()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val wanted = AtomicBoolean(false)
    @Volatile private var ws: WebSocket? = null
    @Volatile private var selectedNodeId: String? = null
    private var reconnectJob: Job? = null
    private var pingJob: Job? = null
    private var backoffMs = 2000L

    @SuppressLint("HardwareIds")
    fun resolveStableDeviceId(): String {
        val cfgId = runCatching { app.configManager.loadCached().deviceId }.getOrNull().orEmpty()
        if (cfgId.isNotBlank()) return cfgId
        val androidId = runCatching {
            Settings.Secure.getString(app.contentResolver, Settings.Secure.ANDROID_ID)
        }.getOrNull().orEmpty()
        return if (androidId.isNotBlank()) "and_${androidId.take(16)}" else "and_${Build.MODEL.filter { it.isLetterOrDigit() }.take(12)}"
    }

    fun currentAppVersion(): String = runCatching {
        app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "3.2.7"
    }.getOrDefault("3.2.7")

    fun start() {
        wanted.set(true)
        if (ws != null) return
        backoffMs = 2000L
        connectNow()
    }

    fun stop() {
        wanted.set(false)
        reconnectJob?.cancel()
        pingJob?.cancel()
        runCatching { ws?.close(1000, "App backgrounded or logged out") }
        ws = null
        AppControlBus.setWsConnected(false)
    }

    fun forceReconnect() {
        reconnectJob?.cancel()
        pingJob?.cancel()
        runCatching { ws?.close(1000, "Reconnect requested") }
        ws = null
        AppControlBus.setWsConnected(false)
        if (wanted.get()) {
            backoffMs = 1500L
            connectNow()
        }
    }

    fun updateSelectedNode(nodeId: String?) {
        selectedNodeId = nodeId
        sendFrame(mapOf("type" to "select_node", "nodeId" to nodeId))
    }

    fun reportLocalState(operatingMode: String, batteryPct: Int? = null) {
        val rt = RedRelayForegroundService.runtimeState.value
        val cfg = runCatching { app.configManager.loadCached() }.getOrNull()
        sendFrame(
            mapOf(
                "type" to "state_report",
                "appVersion" to currentAppVersion(),
                "operatingMode" to operatingMode,
                "edgeRunning" to rt.running,
                "batteryPct" to batteryPct,
                "linkedNodeId" to cfg?.nodeId
            )
        )
    }

    fun requestSync() {
        sendFrame(mapOf("type" to "request_sync"))
    }

    private fun sendFrame(payload: Map<String, Any?>) {
        val sock = ws ?: return
        runCatching { sock.send(gson.toJson(payload)) }
    }

    private fun connectNow() {
        if (!wanted.get()) return
        val base = app.hubApi.currentBaseUrl().trimEnd('/')
        if (!base.startsWith("http://") && !base.startsWith("https://")) return
        val wsUrl = base.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://") + "/ws/app"
        val model = ("${Build.MANUFACTURER} ${Build.MODEL}").trim().take(64)
        val osVer = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})"
        val cfgMode = runCatching { app.configManager.loadCached().operatingMode }.getOrDefault("edge_and_controller")

        val req = Request.Builder()
            .url(wsUrl)
            .header("X-App-Device-Id", resolveStableDeviceId())
            .header("X-App-Model", model)
            .header("X-App-Os", osVer)
            .header("X-App-Version", currentAppVersion())
            .header("X-App-Mode", cfgMode)
            .header("X-App-Platform", "android_app")
            .build()

        ws = app.hubApi.openWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                backoffMs = 2000L
                AppControlBus.setWsConnected(true)
                selectedNodeId?.let { sendFrame(mapOf("type" to "select_node", "nodeId" to it)) }
                startHeartbeatLoop(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val parsed = runCatching { gson.fromJson(text, Map::class.java) }.getOrNull() ?: return
                val type = parsed["type"]?.toString().orEmpty()
                when (type) {
                    "app_hello", "policy_update" -> {
                        (parsed["policy"] as? Map<*, *>)?.let { AppControlBus.applyRemotePolicy(it) }
                    }
                    "snapshot_sync" -> {
                        (parsed["data"] as? Map<*, *>)?.let { onSnapshotSync(it) }
                    }
                    "telemetry" -> {
                        val nid = parsed["nodeId"]?.toString().orEmpty()
                        val data = parsed["data"] as? Map<*, *>
                        if (nid.isNotBlank() && data != null) onTelemetryEvent(nid, data)
                    }
                    "node_status" -> {
                        val nid = parsed["nodeId"]?.toString().orEmpty()
                        val data = parsed["data"] as? Map<*, *>
                        if (nid.isNotBlank() && data != null) onNodeStatusEvent(nid, data)
                    }
                    "alert" -> {
                        (parsed["data"] as? Map<*, *>)?.let { onAlertEvent(it) }
                    }
                    "app_alert" -> {
                        val al = (parsed["alert"] as? Map<*, *>) ?: parsed
                        val title = al["title"]?.toString() ?: "RedRelay Admin Alert"
                        val body = al["message"]?.toString().orEmpty()
                        val sev = al["severity"]?.toString() ?: "info"
                        AppControlBus.showAdminAlert(title, body, sev)
                        onAdminAlert(title, body, sev)
                    }
                    "admin_command" -> {
                        val cmd = parsed["command"]?.toString().orEmpty()
                        if (cmd.isNotBlank()) onAdminCommand(cmd, parsed)
                    }
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handleDisconnect(webSocket, code)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handleDisconnect(webSocket, response?.code ?: 0)
            }
        })
    }

    private fun startHeartbeatLoop(socket: WebSocket) {
        pingJob?.cancel()
        pingJob = scope.launch {
            while (isActive && ws === socket && wanted.get()) {
                delay(20_000L)
                if (ws === socket) {
                    runCatching { socket.send(gson.toJson(mapOf("type" to "ping", "ts" to System.currentTimeMillis()))) }
                }
            }
        }
    }

    private fun handleDisconnect(socket: WebSocket, code: Int) {
        if (ws === socket) ws = null
        pingJob?.cancel()
        AppControlBus.setWsConnected(false)
        if (code == 4401 || code == 401 || !wanted.get()) return
        reconnectJob?.cancel()
        val wait = backoffMs
        backoffMs = (backoffMs * 2).coerceAtMost(25_000L)
        reconnectJob = scope.launch {
            delay(wait)
            if (wanted.get() && ws == null) connectNow()
        }
    }
}
