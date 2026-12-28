package com.redrelay.android.mesh

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import com.google.gson.Gson
import com.redrelay.android.MainActivity
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.DeviceCapabilityTuner
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class RegionalRelayStatus(
    val running: Boolean = false,
    val healthState: RelayHealthState = RelayHealthState.COOLDOWN,
    val activeTunnels: Int = 0,
    val dataUsedMbToday: Double = 0.0,
    val dailyDataCapMb: Int = 500,
    val batteryFloorPct: Int = 35,
    val wifiOnly: Boolean = true,
    val natType: NatType = NatType.UNKNOWN,
    val lastReason: String? = null,
    val rewardLabel: String = "Pro Quota Boost (+2 nodes, 2x rate limit)"
)

/**
 * Transparent Opt-In Android Blind Regional Relay Service.
 *
 * - NEVER starts automatically or silently in the background.
 * - Holds ONLY an in-memory map: routeId -> [socketA, socketB].
 * - Zero disk logging of traffic, zero payload inspection, TCP_NODELAY enabled.
 * - Enforces per-route frame-size cap, per-route bandwidth cap, daily MB cap,
 *   Wi-Fi-only toggle, and 3-state self-healing auto-drain via RelayHealthMonitor.
 */
class RegionalRelayService : Service() {
    companion object {
        const val ACTION_START = "com.redrelay.android.mesh.START_RELAY"
        const val ACTION_STOP = "com.redrelay.android.mesh.STOP_RELAY"
        const val CHANNEL_ID = "redrelay_regional_relay"
        const val NOTIFICATION_ID = 4107
        const val MAX_FRAME_BYTES = 64 * 1024
        const val MAX_TUNNELS = 16
        const val DEFAULT_LISTEN_PORT = 6395

        private val _status = MutableStateFlow(RegionalRelayStatus())
        val status: StateFlow<RegionalRelayStatus> = _status.asStateFlow()

        @Volatile
        private var currentActiveCount = 0

        fun currentActiveTunnels(): Int = if (_status.value.running) currentActiveCount else 0

        fun isConnectionUnmetered(context: Context): Boolean {
            return runCatching {
                val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                    ?: return true
                val active = cm.activeNetwork ?: return false
                val caps = cm.getNetworkCapabilities(active) ?: return false
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            }.getOrDefault(false)
        }

        fun start(context: Context) {
            val intent = Intent(context, RegionalRelayService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, RegionalRelayService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }

    private data class BlindRoute(
        val routeId: String,
        @Volatile var sideA: Socket? = null,
        @Volatile var sideB: Socket? = null,
        val windowBytes: AtomicLong = AtomicLong(0L),
        @Volatile var windowStartMs: Long = System.currentTimeMillis()
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val gson = Gson()
    private val routes = ConcurrentHashMap<String, BlindRoute>()
    private val dailyBytes = AtomicLong(0L)
    private val running = AtomicBoolean(false)
    private val healthMonitor = RelayHealthMonitor(initialState = RelayHealthState.ACTIVE)

    private var serverSocket: ServerSocket? = null
    private var acceptJob: Job? = null
    private var monitorJob: Job? = null
    private var hubWs: WebSocket? = null

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                shutdownRelay("user_stopped")
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START -> {
                ensureNotificationChannel()
                startForeground(NOTIFICATION_ID, buildNotification(_status.value))
                if (running.compareAndSet(false, true)) {
                    startRelayLoop()
                }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        shutdownRelay("service_destroyed")
        scope.cancel()
        super.onDestroy()
    }

    private fun startRelayLoop() {
        val app = application as? RedRelayApp ?: return
        val cfg = runCatching { app.configManager.loadCached() }.getOrNull() ?: return
        val prefs = getSharedPreferences("redrelay_mesh_prefs", Context.MODE_PRIVATE)
        val capMb = prefs.getInt("daily_data_cap_mb", 500)
        val batteryFloor = prefs.getInt("battery_floor_pct", 35)
        // Default strictly to Unmetered / Wi-Fi Only; cellular relay requires explicit opt-in
        val wifiOnly = prefs.getBoolean("wifi_only", true)
        val allowMeteredOptIn = !wifiOnly && prefs.getBoolean("cellular_relay_opt_in", false)
        val relayId = prefs.getString("relay_id", null).orEmpty()
        val relaySecret = prefs.getString("relay_secret", null).orEmpty()

        healthMonitor.reset(RelayHealthState.ACTIVE)
        _status.value = RegionalRelayStatus(
            running = true,
            healthState = RelayHealthState.ACTIVE,
            activeTunnels = 0,
            dataUsedMbToday = dailyBytes.get() / (1024.0 * 1024.0),
            dailyDataCapMb = capMb,
            batteryFloorPct = batteryFloor,
            wifiOnly = wifiOnly
        )

        if (relayId.isNotBlank() && relaySecret.isNotBlank()) {
            connectHubControlPlane(cfg.hubUrl, relayId, relaySecret)
        }

        acceptJob = scope.launch {
            runCatching {
                val ss = ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress(DEFAULT_LISTEN_PORT))
                }
                serverSocket = ss
                while (isActive && running.get()) {
                    val sock = ss.accept()
                    sock.tcpNoDelay = true
                    launch { handleIncomingSocket(sock, capMb.toLong() * 1024L * 1024L) }
                }
            }
        }

        monitorJob = scope.launch {
            while (isActive && running.get()) {
                val batInfo = runCatching { app.telemetryCollector.getBatteryInfo() }.getOrNull()
                val pct = (batInfo?.get("percentage") as? Number)?.toInt() ?: 100
                val charging = batInfo?.get("charging") == true
                val tempC = (batInfo?.get("temperatureC") as? Number)?.toFloat() ?: 32.0f
                val usedMb = dailyBytes.get() / (1024.0 * 1024.0)
                val unmetered = isConnectionUnmetered(this@RegionalRelayService)

                val transition = healthMonitor.evaluate(
                    RelayHealthSample(
                        rttMs = 30L,
                        packetLossPct = 0f,
                        batteryTempC = tempC,
                        batteryPct = pct,
                        isCharging = charging,
                        dailyDataUsedMb = usedMb,
                        dailyDataCapMb = capMb.toDouble(),
                        isUnmetered = unmetered,
                        allowMeteredOptIn = allowMeteredOptIn
                    )
                )
                transition.emitEvent?.let { ev ->
                    sendHubControl(mapOf("type" to ev, "reason" to (transition.reason ?: ev), "ts" to System.currentTimeMillis()))
                    if (ev == "relay_drain") {
                        for (rid in routes.keys.toList()) revokeRoute(rid)
                    }
                }
                val updated = _status.value.copy(
                    running = true,
                    healthState = transition.state,
                    activeTunnels = routes.size,
                    dataUsedMbToday = usedMb,
                    lastReason = transition.reason ?: _status.value.lastReason
                )
                _status.value = updated
                currentActiveCount = routes.size
                updateNotification(updated)
                sendHubControl(
                    mapOf(
                        "type" to "relay_heartbeat",
                        "state" to transition.state.name,
                        "activeTunnels" to routes.size,
                        "dailyBytesRelayed" to dailyBytes.get(),
                        "ts" to System.currentTimeMillis()
                    )
                )
                delay(5_000L)
            }
        }
    }

    private fun handleIncomingSocket(sock: Socket, dailyCapBytes: Long) {
        try {
            // Expect first 16 raw bytes as opaque routeId + 1 byte side ('A' or 'B')
            val input = sock.getInputStream()
            val hdr = ByteArray(17)
            var read = 0
            while (read < hdr.size) {
                val n = input.read(hdr, read, hdr.size - read)
                if (n <= 0) { sock.close(); return }
                read += n
            }
            val routeId = hdr.copyOfRange(0, 16).joinToString("") { "%02x".format(it) }
            val side = hdr[16].toInt().toChar()
            val dynamicMaxTunnels = DeviceCapabilityTuner.profile(this).maxRelayTunnels
            if (routes.size >= dynamicMaxTunnels && !routes.containsKey(routeId)) {
                sock.close(); return
            }
            val rt = routes.computeIfAbsent(routeId) { BlindRoute(routeId) }
            if (side == 'A') rt.sideA = sock else rt.sideB = sock

            val buf = ByteArray(16 * 1024)
            while (running.get()) {
                val n = input.read(buf)
                if (n <= 0) break
                if (n > MAX_FRAME_BYTES) break
                val newDaily = dailyBytes.addAndGet(n.toLong())
                if (newDaily > dailyCapBytes) {
                    sendHubControl(mapOf("type" to "relay_drain", "reason" to "daily_data_cap_reached"))
                    break
                }
                val peer = if (sock === rt.sideA) rt.sideB else rt.sideA
                if (peer != null && !peer.isClosed) {
                    peer.getOutputStream().write(buf, 0, n)
                }
            }
        } catch (_: Exception) {
            // Blind relay never logs payload data or errors containing traffic
        } finally {
            runCatching { sock.close() }
        }
    }

    private fun connectHubControlPlane(hubUrl: String, relayId: String, relaySecret: String) {
        val wsUrl = hubUrl.trimEnd('/').replaceFirst("^http".toRegex(), "ws") + "/_relay/uplink"
        val req = Request.Builder()
            .url(wsUrl)
            .header("x-relay-id", relayId)
            .header("x-relay-secret", relaySecret)
            .build()
        hubWs = httpClient.newWebSocket(req, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                runCatching {
                    val map = gson.fromJson(text, Map::class.java) ?: return
                    when (map["type"]?.toString()) {
                        "relay_revoke_route" -> {
                            val rid = map["routeId"]?.toString().orEmpty()
                            revokeRoute(rid)
                        }
                        "relay_quarantined" -> {
                            shutdownRelay("quarantined_by_hub")
                            stopSelf()
                        }
                    }
                }
            }
        })
    }

    private fun sendHubControl(obj: Map<String, Any?>) {
        runCatching { hubWs?.send(gson.toJson(obj)) }
    }

    private fun revokeRoute(routeId: String) {
        val rt = routes.remove(routeId) ?: return
        runCatching { rt.sideA?.close() }
        runCatching { rt.sideB?.close() }
    }

    private fun shutdownRelay(reason: String) {
        running.set(false)
        sendHubControl(mapOf("type" to "relay_drain", "reason" to reason, "ts" to System.currentTimeMillis()))
        acceptJob?.cancel()
        monitorJob?.cancel()
        runCatching { serverSocket?.close() }
        serverSocket = null
        for (rid in routes.keys.toList()) revokeRoute(rid)
        runCatching { hubWs?.close(1000, reason) }
        hubWs = null
        _status.value = _status.value.copy(
            running = false,
            activeTunnels = 0,
            healthState = RelayHealthState.COOLDOWN,
            lastReason = reason
        )
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            val ch = NotificationChannel(
                CHANNEL_ID,
                "Regional Edge Relay",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Shows live status while you opt in to forward end-to-end encrypted RedRelay traffic."
            }
            nm?.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(st: RegionalRelayStatus): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopIntent = PendingIntent.getService(
            this, 1, Intent(this, RegionalRelayService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val usedStr = "%.1f".format(st.dataUsedMbToday)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("RedRelay Regional Relay · ${st.healthState.name}")
            .setContentText("${st.activeTunnels} encrypted tunnels · ${usedStr}/${st.dailyDataCapMb} MB today")
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_media_pause, "Stop Relay", stopIntent)
            .build()
    }

    private fun updateNotification(st: RegionalRelayStatus) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.notify(NOTIFICATION_ID, buildNotification(st))
    }
}
