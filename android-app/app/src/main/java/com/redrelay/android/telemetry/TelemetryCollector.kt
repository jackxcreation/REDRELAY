package com.redrelay.android.telemetry

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.os.SystemClock
import android.telephony.TelephonyManager
import androidx.core.content.ContextCompat
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.DeviceFingerprint
import com.redrelay.android.core.RedRelayConfig
import java.io.File
import java.net.Inet4Address
import java.net.NetworkInterface
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.atomic.AtomicLong

data class DailyUsageSnapshot(
    var date: String = "",
    var agentRxBytes: Long = 0L,
    var agentTxBytes: Long = 0L,
    var deviceRxBytes: Long = 0L,
    var deviceTxBytes: Long = 0L,
    var updatedAt: String = ""
)

class TelemetryCollector(
    private val context: Context,
    private val configManager: ConfigManager
) {
    private val startedAtMs = System.currentTimeMillis()
    private val istDateFmt = DateTimeFormatter.ofPattern("yyyy-MM-dd").withZone(ZoneOffset.ofHoursMinutes(5, 30))

    private var prevCpuIdle = -1L
    private var prevCpuTotal = -1L
    private var prevNetRx = -1L
    private var prevNetTx = -1L
    private var prevNetAtMs = 0L
    private val appRxAccum = AtomicLong(0)
    private val appTxAccum = AtomicLong(0)
    private var usage: DailyUsageSnapshot = loadDailyUsage()

    fun getDeviceFingerprint(): String = DeviceFingerprint.get(context)

    fun recordAgentTraffic(rxBytes: Long, txBytes: Long) {
        rotateDailyIfNeeded()
        if (rxBytes > 0) {
            usage.agentRxBytes += rxBytes
            appRxAccum.addAndGet(rxBytes)
        }
        if (txBytes > 0) {
            usage.agentTxBytes += txBytes
            appTxAccum.addAndGet(txBytes)
        }
    }

    private fun currentIstDate(): String = istDateFmt.format(Instant.now())

    private fun loadDailyUsage(): DailyUsageSnapshot {
        val today = currentIstDate()
        val loaded = configManager.readJsonSafe(configManager.usageFile, DailyUsageSnapshot::class.java)
        if (loaded != null && loaded.date == today) return loaded
        val fresh = DailyUsageSnapshot(date = today, updatedAt = Instant.now().toString())
        configManager.writeJsonAtomic(configManager.usageFile, fresh)
        return fresh
    }

    private fun rotateDailyIfNeeded() {
        val today = currentIstDate()
        if (usage.date != today) {
            usage = DailyUsageSnapshot(date = today, updatedAt = Instant.now().toString())
            configManager.writeJsonAtomic(configManager.usageFile, usage)
        }
    }

    @Volatile private var lastPersistAtMs: Long = 0L

    fun persistUsage(force: Boolean = false) {
        // Called from the 5s UI poll, 15s watchdog and every telemetry
        // collect: writing the usage JSON each time is pure flash/battery
        // churn. At most one write per 30s unless forced (shutdown).
        val now = System.currentTimeMillis()
        if (!force && now - lastPersistAtMs < 30_000L) return
        lastPersistAtMs = now
        rotateDailyIfNeeded()
        usage.updatedAt = Instant.now().toString()
        configManager.writeJsonAtomic(configManager.usageFile, usage)
    }

    fun buildDeviceProfile(cfg: RedRelayConfig): Map<String, Any?> {
        val soc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Build.SOC_MODEL.takeIf { it.isNotBlank() && it != Build.UNKNOWN } ?: Build.HARDWARE
        } else {
            Build.HARDWARE
        }
        return mapOf(
            "platformType" to "android_native",
            "osFamily" to "android",
            "osLabel" to "Android ${Build.VERSION.RELEASE}",
            "deviceName" to cfg.deviceName.ifBlank { configManager.defaultDeviceName() },
            "brand" to Build.MANUFACTURER.replaceFirstChar { it.uppercase() },
            "model" to Build.MODEL,
            "androidVersion" to Build.VERSION.RELEASE,
            "sdkInt" to Build.VERSION.SDK_INT,
            "soc" to soc,
            "arch" to (Build.SUPPORTED_ABIS.firstOrNull() ?: System.getProperty("os.arch") ?: "arm64"),
            "cpuCores" to Runtime.getRuntime().availableProcessors(),
            "totalRamMb" to configManager.getTotalRamMb(),
            "nodeVersion" to "Kotlin/${KotlinVersion.CURRENT}",
            "agentVersion" to ConfigManager.AGENT_VERSION,
            "termuxVersion" to null
        )
    }

    fun getBatteryInfo(): Map<String, Any?> {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager

        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100)?.coerceAtLeast(1) ?: 100
        val pct = if (level >= 0) ((level * 100.0) / scale).toInt() else bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)

        val statusInt = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN) ?: -1
        val statusStr = when (statusInt) {
            BatteryManager.BATTERY_STATUS_CHARGING -> "CHARGING"
            BatteryManager.BATTERY_STATUS_FULL -> "FULL"
            BatteryManager.BATTERY_STATUS_DISCHARGING -> "DISCHARGING"
            BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "NOT_CHARGING"
            else -> "UNKNOWN"
        }
        val pluggedInt = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        val pluggedStr = when (pluggedInt) {
            BatteryManager.BATTERY_PLUGGED_AC -> "AC"
            BatteryManager.BATTERY_PLUGGED_USB -> "USB"
            BatteryManager.BATTERY_PLUGGED_WIRELESS -> "WIRELESS"
            else -> "UNPLUGGED"
        }
        val charging = statusInt == BatteryManager.BATTERY_STATUS_CHARGING ||
            statusInt == BatteryManager.BATTERY_STATUS_FULL ||
            pluggedInt != 0

        val healthInt = intent?.getIntExtra(BatteryManager.EXTRA_HEALTH, BatteryManager.BATTERY_HEALTH_UNKNOWN) ?: -1
        val healthStr = when (healthInt) {
            BatteryManager.BATTERY_HEALTH_GOOD -> "GOOD"
            BatteryManager.BATTERY_HEALTH_OVERHEAT -> "OVERHEAT"
            BatteryManager.BATTERY_HEALTH_DEAD -> "DEAD"
            BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "OVER_VOLTAGE"
            BatteryManager.BATTERY_HEALTH_COLD -> "COLD"
            else -> "UNKNOWN"
        }
        val rawTemp = intent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 0) ?: 0
        val tempC = if (rawTemp > 0) (rawTemp / 10.0) else null
        val voltageMv = intent?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0) ?: 0
        val voltageV = if (voltageMv > 100) Math.round((voltageMv / 1000.0) * 100.0) / 100.0 else null

        val currentUa = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)
        val currentMa = if (currentUa != null && currentUa != Int.MIN_VALUE && currentUa != 0) {
            if (kotlin.math.abs(currentUa) > 10_000) currentUa / 1000 else currentUa
        } else null

        return mapOf(
            "percentage" to pct,
            "charging" to charging,
            "plugged" to pluggedStr,
            "status" to statusStr,
            "health" to healthStr,
            "tempC" to tempC,
            "currentMa" to currentMa,
            "voltageV" to voltageV,
            "source" to "android_battery_manager"
        )
    }

    fun getThermalInfo(batteryTempC: Double?): Map<String, Any?> {
        val zones = mutableListOf<Map<String, Any>>()
        var cpuTempC: Double? = null
        try {
            val dir = File("/sys/class/thermal")
            if (dir.exists() && dir.canRead()) {
                dir.listFiles { f -> f.name.startsWith("thermal_zone") }?.take(20)?.forEach { z ->
                    val zType = runCatching { File(z, "type").readText().trim() }.getOrNull().orEmpty()
                    val raw = runCatching { File(z, "temp").readText().trim().toDoubleOrNull() }.getOrNull()
                    if (zType.isNotEmpty() && raw != null && raw > 0) {
                        val c = when {
                            raw > 1000 -> Math.round((raw / 1000.0) * 10.0) / 10.0
                            raw > 150 -> Math.round((raw / 10.0) * 10.0) / 10.0
                            else -> raw
                        }
                        if (c in 5.0..115.0) {
                            zones.add(mapOf("type" to zType, "tempC" to c))
                            if (cpuTempC == null && Regex("cpu|soc|tsens|ap_therm|mtktscpu", RegexOption.IGNORE_CASE).containsMatchIn(zType)) {
                                cpuTempC = c
                            }
                        }
                    }
                }
            }
        } catch (_: Exception) {}

        var androidThermalStatus = "NONE"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            androidThermalStatus = when (pm?.currentThermalStatus) {
                PowerManager.THERMAL_STATUS_LIGHT -> "LIGHT"
                PowerManager.THERMAL_STATUS_MODERATE -> "MODERATE"
                PowerManager.THERMAL_STATUS_SEVERE -> "SEVERE"
                PowerManager.THERMAL_STATUS_CRITICAL -> "CRITICAL"
                PowerManager.THERMAL_STATUS_EMERGENCY -> "EMERGENCY"
                PowerManager.THERMAL_STATUS_SHUTDOWN -> "SHUTDOWN"
                else -> "NONE"
            }
        }

        // Same thermal policy as Node agent: prioritize battery temp, escalate on CPU >= 75C
        val highestReliableC = when {
            cpuTempC != null && cpuTempC!! >= 75.0 -> if (batteryTempC != null) maxOf(batteryTempC, cpuTempC!!) else cpuTempC
            batteryTempC != null -> batteryTempC
            else -> null
        }

        return mapOf(
            "batteryC" to batteryTempC,
            "cpuC" to cpuTempC,
            "highestReliableC" to highestReliableC,
            "androidThermalStatus" to androidThermalStatus,
            "maxZoneC" to (zones.maxOfOrNull { it["tempC"] as Double } ?: batteryTempC),
            "zones" to zones.take(8)
        )
    }

    private fun getCpuMetrics(soc: String): Map<String, Any?> {
        var usagePct: Double? = null
        try {
            val line = File("/proc/stat").bufferedReader().readLine().orEmpty()
            if (line.startsWith("cpu ")) {
                val nums = line.trim().split(Regex("\\s+")).drop(1).mapNotNull { it.toLongOrNull() }
                if (nums.size >= 5) {
                    val idle = nums[3] + nums[4]
                    val total = nums.sum()
                    if (prevCpuTotal in 1 until total) {
                        val dTot = (total - prevCpuTotal).toDouble()
                        val dIdle = (idle - prevCpuIdle).toDouble()
                        usagePct = Math.round((((dTot - dIdle) / dTot) * 100.0).coerceIn(0.0, 100.0) * 10.0) / 10.0
                    }
                    prevCpuTotal = total
                    prevCpuIdle = idle
                }
            }
        } catch (_: Exception) {}

        val cores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1)
        val freqsMhz = mutableListOf<Int>()
        for (i in 0 until minOf(cores, 16)) {
            val khz = runCatching {
                File("/sys/devices/system/cpu/cpu$i/cpufreq/scaling_cur_freq").readText().trim().toLongOrNull()
            }.getOrNull()
            if (khz != null && khz > 0) freqsMhz.add((khz / 1000L).toInt())
        }
        return mapOf(
            "cores" to cores,
            "soc" to soc,
            "arch" to (Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64"),
            "usagePct" to usagePct,
            "avgFreqMhz" to if (freqsMhz.isNotEmpty()) freqsMhz.average().toInt() else null,
            "maxFreqMhz" to freqsMhz.maxOrNull(),
            "load1m" to 0.0,
            "load5m" to 0.0,
            "load15m" to 0.0
        )
    }

    private fun getMemoryMetrics(): Map<String, Any?> {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val mi = ActivityManager.MemoryInfo()
        am?.getMemoryInfo(mi)
        val totalMb = (mi.totalMem / (1024L * 1024L)).toInt().coerceAtLeast(1)
        val availMb = (mi.availMem / (1024L * 1024L)).toInt()
        val usedMb = (totalMb - availMb).coerceAtLeast(0)
        val usedPct = Math.round(((usedMb * 100.0) / totalMb) * 10.0) / 10.0
        val rt = Runtime.getRuntime()
        val appUsedMb = ((rt.totalMemory() - rt.freeMemory()) / (1024L * 1024L)).toInt().coerceAtLeast(0)
        val appMaxMb = (rt.maxMemory() / (1024L * 1024L)).toInt().coerceAtLeast(1)
        return mapOf(
            "totalMb" to totalMb,
            "usedMb" to usedMb,
            "availableMb" to availMb,
            "usedPct" to usedPct,
            "appUsedMb" to appUsedMb,
            "appMaxMb" to appMaxMb,
            "swapTotalMb" to 0,
            "swapUsedMb" to 0
        )
    }

    private fun getStorageMetrics(): Map<String, Any?> {
        val stat = StatFs(Environment.getDataDirectory().path)
        val totalBytes = stat.totalBytes.toDouble()
        val availBytes = stat.availableBytes.toDouble()
        val usedBytes = (totalBytes - availBytes).coerceAtLeast(0.0)
        val gb = 1024.0 * 1024.0 * 1024.0
        val redisDataBytes = configManager.dataDir.listFiles()?.filter { it.isFile }?.sumOf { it.length() } ?: 0L
        return mapOf(
            "mount" to "/data",
            "totalGb" to Math.round((totalBytes / gb) * 100.0) / 100.0,
            "usedGb" to Math.round((usedBytes / gb) * 100.0) / 100.0,
            "freeGb" to Math.round((availBytes / gb) * 100.0) / 100.0,
            "usedPct" to if (totalBytes > 0) Math.round(((usedBytes / totalBytes) * 100.0) * 10.0) / 10.0 else 0.0,
            "redisDataBytes" to redisDataBytes
        )
    }

    @Suppress("DEPRECATION")
    @SuppressLint("MissingPermission")
    private fun getNetworkMetrics(includeSensitive: Boolean): Map<String, Any?> {
        rotateDailyIfNeeded()
        val now = System.currentTimeMillis()
        val curRx = TrafficStats.getTotalRxBytes().coerceAtLeast(0L)
        val curTx = TrafficStats.getTotalTxBytes().coerceAtLeast(0L)
        var rxBps = 0L
        var txBps = 0L
        if (prevNetRx >= 0 && prevNetAtMs > 0 && now > prevNetAtMs) {
            val dtSec = ((now - prevNetAtMs) / 1000.0).coerceAtLeast(0.1)
            val dRx = (curRx - prevNetRx).coerceAtLeast(0L)
            val dTx = (curTx - prevNetTx).coerceAtLeast(0L)
            rxBps = (dRx / dtSec).toLong()
            txBps = (dTx / dtSec).toLong()
            usage.deviceRxBytes += dRx
            usage.deviceTxBytes += dTx
        }
        prevNetRx = curRx
        prevNetTx = curTx
        prevNetAtMs = now
        persistUsage()

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val activeNet = cm?.activeNetwork
        val caps = cm?.getNetworkCapabilities(activeNet)
        val wifiConnected = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        val cellConnected = caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true

        var wifiSsid: String? = null
        var wifiLinkMbps: Int? = null
        var signalDbm: Int? = null
        if (wifiConnected) {
            // Optional telemetry only: missing location permission / OEM quirks must never break the node.
            try {
                val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val info = wm?.connectionInfo
                if (info != null) {
                    wifiLinkMbps = info.linkSpeed.takeIf { it > 0 }
                    signalDbm = info.rssi.takeIf { it in -120..-1 }
                    val rawSsid = info.ssid?.trim('"')
                    wifiSsid = if (!rawSsid.isNullOrBlank() && rawSsid != "<unknown ssid>") rawSsid else "WiFi"
                }
            } catch (_: SecurityException) {
                wifiSsid = "WiFi"
            } catch (_: Exception) {
                wifiSsid = wifiSsid ?: "WiFi"
            }
        }

        var operator = "Unknown"
        var generation = "Unknown"
        // Optional telemetry only: no READ_PHONE_STATE (or no telephony hardware) degrades to Unknown.
        try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
            if (tm != null) {
                operator = tm.networkOperatorName?.takeIf { it.isNotBlank() }
                    ?: tm.simOperatorName?.takeIf { it.isNotBlank() }
                    ?: "Unknown"
                val hasPhonePerm = ContextCompat.checkSelfPermission(context, Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED
                if (hasPhonePerm) {
                    generation = when (tm.dataNetworkType) {
                        TelephonyManager.NETWORK_TYPE_NR -> "5G NR"
                        TelephonyManager.NETWORK_TYPE_LTE -> "4G LTE"
                        TelephonyManager.NETWORK_TYPE_HSPAP, TelephonyManager.NETWORK_TYPE_HSPA, TelephonyManager.NETWORK_TYPE_UMTS -> "3G"
                        TelephonyManager.NETWORK_TYPE_EDGE, TelephonyManager.NETWORK_TYPE_GPRS -> "2G"
                        else -> "Unknown"
                    }
                }
            }
        } catch (_: SecurityException) {
            generation = "Unknown"
        } catch (_: Exception) {
            generation = "Unknown"
        }

        val transport = when {
            wifiConnected -> "WiFi"
            cellConnected && generation != "Unknown" -> generation
            cellConnected -> "Cellular"
            else -> "Network"
        }

        var ipAddress: String? = null
        if (includeSensitive) {
            try {
                for (iface in NetworkInterface.getNetworkInterfaces()) {
                    for (addr in iface.inetAddresses) {
                        if (!addr.isLoopbackAddress && addr is Inet4Address) {
                            ipAddress = addr.hostAddress
                            break
                        }
                    }
                    if (ipAddress != null) break
                }
            } catch (_: Exception) {}
        }

        return mapOf(
            "enabled" to true,
            "transport" to transport,
            "operator" to operator,
            "cellularGeneration" to generation,
            "wifiConnected" to wifiConnected,
            "wifiSsid" to if (includeSensitive) wifiSsid else null,
            "wifiLinkMbps" to wifiLinkMbps,
            "signalDbm" to signalDbm,
            "ipAddress" to if (includeSensitive) ipAddress else null,
            "speed" to mapOf("downloadBps" to rxBps, "uploadBps" to txBps, "totalBps" to (rxBps + txBps)),
            "dataUsedToday" to mapOf(
                "date" to usage.date,
                "termuxAgentRxBytes" to usage.agentRxBytes,
                "termuxAgentTxBytes" to usage.agentTxBytes,
                "termuxAgentTotalBytes" to (usage.agentRxBytes + usage.agentTxBytes),
                "deviceRxBytes" to usage.deviceRxBytes,
                "deviceTxBytes" to usage.deviceTxBytes,
                "deviceTotalBytes" to (usage.deviceRxBytes + usage.deviceTxBytes)
            )
        )
    }

    @SuppressLint("MissingPermission")
    private fun getGpsMetrics(enabled: Boolean): Map<String, Any?> {
        if (!enabled) {
            return mapOf("enabled" to false, "available" to false, "latitude" to null, "longitude" to null)
        }
        val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!fine && !coarse) {
            return mapOf("enabled" to true, "available" to false, "latitude" to null, "longitude" to null)
        }
        return try {
            val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
            val loc: Location? = lm?.getLastKnownLocation(LocationManager.GPS_PROVIDER)
                ?: lm?.getLastKnownLocation(LocationManager.NETWORK_PROVIDER)
            if (loc != null) {
                mapOf(
                    "enabled" to true,
                    "available" to true,
                    "latitude" to Math.round(loc.latitude * 1_000_000.0) / 1_000_000.0,
                    "longitude" to Math.round(loc.longitude * 1_000_000.0) / 1_000_000.0,
                    "altitude" to Math.round(loc.altitude * 10.0) / 10.0,
                    "accuracyM" to Math.round(loc.accuracy * 10.0) / 10.0,
                    "speedMps" to Math.round(loc.speed * 100.0) / 100.0,
                    "provider" to (loc.provider ?: "gps"),
                    // Real fix time, not "now": last-known can be stale.
                    "updatedAt" to Instant.ofEpochMilli(loc.time).toString()
                )
            } else {
                mapOf("enabled" to true, "available" to false, "latitude" to null, "longitude" to null)
            }
        } catch (_: Exception) {
            mapOf("enabled" to true, "available" to false, "latitude" to null, "longitude" to null)
        }
    }

    fun collect(cfg: RedRelayConfig): Map<String, Any?> {
        val priv = cfg.telemetry
        val profile = if (priv.deviceInfo) buildDeviceProfile(cfg) else mapOf(
            "redacted" to true,
            "platformType" to "android_native",
            "deviceName" to cfg.deviceName
        )
        val battery = if (priv.battery) getBatteryInfo() else mapOf(
            "enabled" to false, "redacted" to true, "percentage" to null, "charging" to null, "tempC" to null
        )
        val batTemp = battery["tempC"] as? Double
        val thermal = getThermalInfo(batTemp)
        val storage = getStorageMetrics()
        val network = if (priv.network) getNetworkMetrics(priv.networkDetails) else mapOf(
            "enabled" to false, "redacted" to true, "transport" to "Hidden", "operator" to "Hidden"
        )
        val gps = getGpsMetrics(priv.gps)

        val alerts = mutableListOf<Map<String, String>>()
        val storagePct = (storage["usedPct"] as? Double) ?: 0.0
        if (storagePct >= 90.0) {
            alerts.add(mapOf("level" to "critical", "code" to "DISK_FULL", "message" to "Device storage at $storagePct%"))
        }
        val reliableTemp = thermal["highestReliableC"] as? Double
        if (reliableTemp != null && reliableTemp >= cfg.thermalHardCutoffC) {
            alerts.add(mapOf("level" to "critical", "code" to "THERMAL_CUTOFF", "message" to "Device temp ${reliableTemp}C (writes paused)"))
        }

        val socLabel = if (priv.deviceInfo) (profile["soc"]?.toString() ?: "Android SoC") else "Hidden"
        return mapOf(
            "timestamp" to Instant.now().toString(),
            "platformType" to "android_native",
            "osFamily" to "android",
            "uptimeSec" to ((System.currentTimeMillis() - startedAtMs) / 1000L),
            "osUptimeSec" to (SystemClock.elapsedRealtime() / 1000L),
            "privacy" to mapOf(
                "deviceInfo" to priv.deviceInfo,
                "battery" to priv.battery,
                "network" to priv.network,
                "networkDetails" to priv.networkDetails,
                "gps" to priv.gps
            ),
            "alerts" to alerts,
            "device" to profile,
            "cpu" to getCpuMetrics(socLabel),
            "gpu" to mapOf("model" to "Android GPU", "telemetryAvailable" to false),
            "memory" to getMemoryMetrics(),
            "storage" to storage,
            "battery" to battery,
            "temperature" to thermal,
            "network" to network,
            "gps" to gps
        )
    }
}
