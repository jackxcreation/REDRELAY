package com.redrelay.android.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri
import com.redrelay.android.MainActivity
import com.redrelay.android.R
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.CommandSecurityGuard
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicBoolean

data class ServiceRuntimeState(
    val running: Boolean = false,
    val redisBackend: String = "stopped",
    val powerMode: String = "performance",
    val tempC: Double? = null,
    val batteryPct: Int? = null,
    val charging: Boolean = false,
    val startedAtMs: Long = 0L,
    val stopReason: String? = null
)

class RedRelayForegroundService : Service() {

    companion object {
        const val CHANNEL_ID = "redrelay_edge_node"
        const val NOTIF_ID = 1001
        const val ACTION_START = "com.redrelay.android.ACTION_START"
        const val ACTION_STOP = "com.redrelay.android.ACTION_STOP"
        const val ACTION_RESTART = "com.redrelay.android.ACTION_RESTART"

        private val _runtimeState = MutableStateFlow(ServiceRuntimeState())
        val runtimeState: StateFlow<ServiceRuntimeState> = _runtimeState.asStateFlow()

        fun startService(context: Context) {
            val intent = Intent(context, RedRelayForegroundService::class.java).apply {
                action = ACTION_START
            }
            context.startForegroundService(intent)
        }

        fun stopService(context: Context) {
            val intent = Intent(context, RedRelayForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var lifecycleJob: Job? = null
    private var watchdogJob: Job? = null
    private var backupJob: Job? = null
    private val isActiveOrStarting = AtomicBoolean(false)
    private val isShuttingDown = AtomicBoolean(false)
    private val cleanedUp = AtomicBoolean(false)
    private var currentPowerMode = "performance"
    private var lastNotificationText: String? = null
    private var watchdogTicks = 0
    private var serviceStartedAtMs = 0L
    @Volatile private var networkMonitorRegisteredAtMs = 0L
    @Volatile private var consecutivePingFailures = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val app = application as RedRelayApp
        if (intent?.action == ACTION_STOP) {
            shutdownNode("Stopped by user")
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_RESTART) {
            if (!isShuttingDown.get()) {
                app.auditLogger.write("[FGS_RESTART] Notification restart requested")
                serviceScope.launch {
                    runCatching { app.redisManager.stopServer() }
                    val started = runCatching { app.redisManager.startServer() }.getOrDefault(false)
                    if (started) {
                        consecutivePingFailures = 0
                        app.hubUplink.reconnectOnNetworkChange(force = true)
                        evaluateThermalPolicy()
                    }
                }
            }
            return START_STICKY
        }

        val cfg = try {
            app.configManager.load()
        } catch (t: Throwable) {
            val reason = "Vault error prevents starting Edge Node: ${t.message ?: "Keystore unavailable"}"
            app.auditLogger.write("[FGS_ABORT] $reason")
            _runtimeState.value = ServiceRuntimeState(running = false, redisBackend = "stopped", stopReason = reason)
            stopSelf()
            return START_NOT_STICKY
        }

        if (cfg.operatingMode == com.redrelay.android.core.ConfigManager.MODE_CONTROLLER_ONLY) {
            app.auditLogger.write("[FGS] Skipped start — Controller-Only mode active")
            cfg.edgeDesiredRunning = false
            runCatching { app.configManager.save(cfg) }
            EdgeWatchdogJobService.cancel(this)
            _runtimeState.value = ServiceRuntimeState(running = false, redisBackend = "stopped", stopReason = "Controller-Only mode active")
            stopSelf()
            return START_NOT_STICKY
        }

        // Null-intent START_STICKY redelivery must respect explicit user stop
        if (intent == null && !cfg.edgeDesiredRunning) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (isShuttingDown.get()) {
            return START_NOT_STICKY
        }

        startForeground(NOTIF_ID, buildNotification("Starting local Redis & Hub uplink...", subText = "Port ${cfg.redisPort} • Starting"))
        EdgeWatchdogJobService.schedule(this)

        // Idempotent guard: avoid duplicate startup/watchdog/backup coroutines on repeated start intents.
        // No isLocalPingOk() here: onStartCommand runs on the main thread and
        // a socket ping there can jank/ANR; the watchdog owns health checks.
        if (!isActiveOrStarting.compareAndSet(false, true)) {
            if (_runtimeState.value.running) {
                return START_STICKY
            }
        }

        cleanedUp.set(false)
        if (serviceStartedAtMs == 0L) serviceStartedAtMs = System.currentTimeMillis()
        if (cfg.lastBootNotice.isNotBlank() || !cfg.edgeDesiredRunning) {
            cfg.lastBootNotice = ""
            cfg.edgeDesiredRunning = true
            runCatching { app.configManager.save(cfg) }
        }

        acquireLocks()

        if (lifecycleJob?.isActive == true) {
            return START_STICKY
        }
        lifecycleJob = serviceScope.launch {
            val started = runCatching { app.redisManager.startServer() }.getOrDefault(false)
            if (!started || !app.redisManager.isLocalPingOk()) {
                val failMsg = "Local Redis engine failed to start"
                app.auditLogger.write("[FGS_ERROR] $failMsg")
                shutdownNode(failMsg)
                return@launch
            }
            consecutivePingFailures = 0
            app.hubUplink.start()
            registerNetworkMonitor()
            evaluateThermalPolicy()
            startWatchdogLoop()
            startBackupLoop()
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        val app = application as RedRelayApp
        val msg = "Android paused the background Edge service; local Redis snapshot saved cleanly. Tap Start Edge Node to resume."
        app.auditLogger.write("[FGS_TIMEOUT] $msg (type=$fgsType)")
        runCatching {
            val cfg = app.configManager.load()
            cfg.lastBootNotice = msg
            app.configManager.save(cfg)
        }
        shutdownNode(msg)
        super.onTimeout(startId, fgsType)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        val app = application as? RedRelayApp
        app?.auditLogger?.write("[FGS] App swiped from recents; Edge Node service stays active")
        super.onTaskRemoved(rootIntent)
    }

    private fun registerNetworkMonitor() {
        if (networkCallback != null) return
        val app = application as RedRelayApp
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        networkMonitorRegisteredAtMs = System.currentTimeMillis()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (System.currentTimeMillis() - networkMonitorRegisteredAtMs < 3_000L) {
                    return
                }
                if (!isShuttingDown.get() && isActiveOrStarting.get()) {
                    app.hubUplink.refreshLanEndpoints()
                    app.hubUplink.reconnectOnNetworkChange()
                }
            }

            override fun onLost(network: Network) {
                if (!isShuttingDown.get() && isActiveOrStarting.get()) {
                    app.auditLogger.write("[NET] Active network lost; awaiting interface recovery")
                }
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    private fun unregisterNetworkMonitor() {
        val cb = networkCallback ?: return
        networkCallback = null
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        runCatching { cm?.unregisterNetworkCallback(cb) }
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RedRelay::EdgeNodeWakeLock").apply {
                    setReferenceCounted(false)
                }
            }
            // Renew unconditionally so an expired 10-minute lease is re-acquired even after Deep Doze
            wakeLock?.acquire(10 * 60_000L)

            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm.createWifiLock(mode, "RedRelay::WifiLock").apply {
                    setReferenceCounted(false)
                    acquire()
                }
            } else if (wifiLock?.isHeld != true) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {}
    }

    private fun releaseLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
        wakeLock = null
        wifiLock = null
    }

    private fun startWatchdogLoop() {
        watchdogJob?.cancel()
        val app = application as RedRelayApp
        watchdogJob = serviceScope.launch {
            while (isActive) {
                try {
                    if (!app.redisManager.isLocalPingOk()) {
                        app.auditLogger.write("[WATCHDOG] Redis unresponsive — restarting...")
                        app.redisManager.startServer()
                    }
                    acquireLocks()
                    evaluateThermalPolicy()
                    val curCfg = runCatching { app.configManager.loadCached() }.getOrNull()
                    if (curCfg != null && curCfg.linked) {
                        app.hubUplink.ensureHealthyOrReconnect()
                    }
                    // Usage file: every 4th tick (~60s), not every 15s.
                    if (++watchdogTicks % 4 == 0) app.telemetryCollector.persistUsage()

                    val uplinkConnected = app.hubUplink.status.value.connected
                    val st = _runtimeState.value
                    val backendName = when (st.redisBackend) {
                        "kotlin_embedded" -> "Kotlin RESP2"
                        "native_c" -> "Native Redis"
                        else -> st.redisBackend
                    }
                    val modeName = when (st.powerMode) {
                        "charging_eco" -> "Eco"
                        "thermal_throttle" -> "Throttle"
                        else -> "Performance"
                    }
                    val port = curCfg?.redisPort ?: 6379
                    val sub = "Port $port • ${if (uplinkConnected) "Uplink Live" else "Reconnecting"}"
                    val line1 = "Hub: ${if (uplinkConnected) "Connected" else "Reconnecting"} • Backend: $backendName"
                    val line2 = "Battery: ${st.batteryPct?.let { "$it%" } ?: "--"} • Temp: ${st.tempC?.let { "%.1f°C".format(it) } ?: "--"} • Mode: $modeName"
                    updateNotification(summary = "$line1\n$line2", subText = sub)
                } catch (_: Exception) {}
                delay(15_000L)
            }
        }
    }

    private fun startBackupLoop() {
        backupJob?.cancel()
        val app = application as RedRelayApp
        val cfg = app.configManager.loadCached(maxAgeMs = 15_000L)
        val intervalMs = cfg.backupIntervalMin.coerceAtLeast(5) * 60_000L
        backupJob = serviceScope.launch {
            while (isActive) {
                delay(intervalMs)
                try {
                    app.redisManager.handleAdminOp("backup_create", mapOf("trigger" to "scheduled"))
                } catch (_: Exception) {}
            }
        }
    }

    private suspend fun evaluateThermalPolicy() {
        val app = application as RedRelayApp
        val cfg = app.configManager.loadCached(maxAgeMs = 15_000L)
        val bat = app.telemetryCollector.getBatteryInfo()
        val batTemp = bat["tempC"] as? Double
        val thermal = app.telemetryCollector.getThermalInfo(batTemp)
        val temp = thermal["highestReliableC"] as? Double
        val charging = bat["charging"] == true
        val batPct = bat["percentage"] as? Int

        val target = when {
            cfg.powerOverride != "auto" -> cfg.powerOverride
            temp != null -> when {
                temp >= cfg.thermalThrottleOn -> "thermal_throttle"
                currentPowerMode == "thermal_throttle" && temp > cfg.thermalThrottleOff -> "thermal_throttle"
                charging || temp >= cfg.thermalEcoOn -> "charging_eco"
                currentPowerMode == "charging_eco" && temp > cfg.thermalEcoOff -> "charging_eco"
                else -> "performance"
            }
            charging -> "charging_eco"
            else -> "performance"
        }

        if (target != currentPowerMode) {
            currentPowerMode = target
            app.redisManager.setHz(
                when (target) {
                    "thermal_throttle" -> 2
                    "charging_eco" -> 3
                    else -> 6
                }
            )
            app.auditLogger.write("[THERMAL] Mode -> ${target.uppercase()} (temp=${temp}C, charging=$charging)")
        }
        CommandSecurityGuard.updateGuardPolicy(target, temp, cfg.powerOverride, cfg.thermalHardCutoffC)

        val redisHealthy = if (app.redisManager.activeBackend == "stopped") {
            consecutivePingFailures = 2
            false
        } else if (app.redisManager.isLocalPingOk()) {
            consecutivePingFailures = 0
            true
        } else {
            delay(500L)
            if (app.redisManager.isLocalPingOk()) {
                consecutivePingFailures = 0
                true
            } else {
                consecutivePingFailures++
                // Require 2 consecutive failed checks (with 500ms retry) before flipping LIVE -> STOPPED
                consecutivePingFailures < 2
            }
        }
        _runtimeState.value = ServiceRuntimeState(
            running = redisHealthy,
            redisBackend = if (redisHealthy) app.redisManager.activeBackend else "stopped",
            powerMode = currentPowerMode,
            tempC = temp,
            batteryPct = batPct,
            charging = charging,
            startedAtMs = if (redisHealthy) serviceStartedAtMs else 0L,
            stopReason = if (redisHealthy) null else "Local Redis engine unresponsive"
        )
    }

    private fun shutdownNode(reason: String = "Stopped") {
        if (!isShuttingDown.compareAndSet(false, true)) return
        lifecycleJob?.cancel()
        watchdogJob?.cancel()
        backupJob?.cancel()
        val userRequestedStop = reason == "Stopped by user" || reason == "Controller-Only mode active"
        val app = application as RedRelayApp
        if (userRequestedStop) {
            runCatching {
                val cfg = app.configManager.load()
                cfg.edgeDesiredRunning = false
                app.configManager.save(cfg)
            }
            EdgeWatchdogJobService.cancel(this)
        }
        serviceScope.launch {
            withContext(NonCancellable) {
                unregisterNetworkMonitor()
                if (cleanedUp.compareAndSet(false, true)) {
                    runCatching { app.hubUplink.stop() }
                    runCatching { app.redisManager.stopServer() }
                    releaseLocks()
                }
                isActiveOrStarting.set(false)
                serviceStartedAtMs = 0L
                _runtimeState.value = ServiceRuntimeState(running = false, redisBackend = "stopped", stopReason = reason)
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                isShuttingDown.set(false)
            }
        }
    }

    override fun onDestroy() {
        lifecycleJob?.cancel()
        watchdogJob?.cancel()
        backupJob?.cancel()
        unregisterNetworkMonitor()
        val app = application as RedRelayApp
        releaseLocks()
        isActiveOrStarting.set(false)
        serviceStartedAtMs = 0L
        if (cleanedUp.compareAndSet(false, true)) {
            runCatching { app.hubUplink.stop() }
            Thread {
                runCatching { kotlinx.coroutines.runBlocking { app.redisManager.stopServer() } }
            }.apply { isDaemon = true; start() }
            _runtimeState.value = ServiceRuntimeState(
                running = false,
                redisBackend = "stopped",
                stopReason = _runtimeState.value.stopReason ?: "Service destroyed"
            )
        }
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun createChannel() {
        val mgr = getSystemService(NotificationManager::class.java)
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.service_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.service_channel_desc)
            setShowBadge(false)
        }
        mgr.createNotificationChannel(channel)
    }

    private fun updateNotification(summary: String, subText: String = "Port 6379 • Uplink Live") {
        val cacheKey = "$subText|$summary"
        if (cacheKey == lastNotificationText) return
        lastNotificationText = cacheKey
        val mgr = getSystemService(NotificationManager::class.java)
        mgr.notify(NOTIF_ID, buildNotification(summary, subText))
    }

    private fun buildNotification(summary: String, subText: String = "Port 6379 • Starting"): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(Intent.ACTION_VIEW, "redrelay://local".toUri(), this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, RedRelayForegroundService::class.java).apply { action = ACTION_STOP },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val restartIntent = PendingIntent.getService(
            this,
            2,
            Intent(this, RedRelayForegroundService::class.java).apply { action = ACTION_RESTART },
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val firstLine = summary.lineSequence().firstOrNull().orEmpty()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_monochrome)
            .setColor(0xFFFF405E.toInt())
            .setColorized(false)
            .setContentTitle("RedRelay Edge Node")
            .setContentText(firstLine)
            .setSubText(subText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(summary))
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent)
            .addAction(android.R.drawable.ic_popup_sync, "Restart", restartIntent)
            .addAction(android.R.drawable.ic_media_pause, "Stop", stopIntent)
            .build()
    }
}
