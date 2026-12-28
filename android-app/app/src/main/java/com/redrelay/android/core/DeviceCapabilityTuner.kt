package com.redrelay.android.core

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlin.math.roundToInt

enum class CapabilityTier(val wireName: String) {
    LOW("low"),
    MID("mid"),
    HIGH("high")
}

data class AdminLimitOverrides(
    val autoTuneEnabled: Boolean = true,
    val maxLanOverride: Int = 0,
    val maxWebRtcOverride: Int = 0,
    val maxRelayOverride: Int = 0,
    val maxInFlightOverride: Int = 0
)

data class TunedDeviceLimits(
    val tier: CapabilityTier,
    val totalRamMb: Long,
    val ramGb: Double,
    val cpuCores: Int,
    val deviceModel: String,
    val manufacturer: String,
    val androidApi: Int,
    val maxLanPeers: Int,
    val maxWebRtcPeers: Int,
    val maxRelayTunnels: Int,
    val maxInFlightCommands: Int,
    val throttledByThermalOrBattery: Boolean,
    val batteryPct: Int?,
    val isCharging: Boolean,
    val thermalState: String
) {
    fun toComputedLimitsMap(): Map<String, Any> = mapOf(
        "maxLanPeers" to maxLanPeers,
        "maxWebRtcPeers" to maxWebRtcPeers,
        "maxRelayTunnels" to maxRelayTunnels,
        "maxInFlightCommands" to maxInFlightCommands,
        "throttled" to throttledByThermalOrBattery
    )
}

data class TunedCapabilitySnapshot(
    val limits: TunedDeviceLimits,
    val activeLanPeers: Int = 0,
    val activeWebRtcPeers: Int = 0,
    val activeRelayTunnels: Int = 0,
    val activeInFlightCommands: Int = 0
)

/**
 * Dynamic Hardware Capability Profiler & Connection Limit Auto-Tuner.
 *
 * Computes crash-free connection and concurrency bounds based on device RAM, CPU cores,
 * thermal status, and battery level — never blindly inheriting large server ceilings.
 */
object DeviceCapabilityTuner {
    const val OS_FD_SAFE_LAN_CAP = 200
    const val OS_FD_SAFE_WEBRTC_CAP = 48
    const val OS_FD_SAFE_RELAY_CAP = 64
    const val OS_FD_SAFE_INFLIGHT_CAP = 1536

    @Volatile
    private var adminOverrides = AdminLimitOverrides()

    private val _snapshot = MutableStateFlow<TunedCapabilitySnapshot?>(null)
    val snapshot: StateFlow<TunedCapabilitySnapshot?> = _snapshot.asStateFlow()

    fun getAdminOverrides(): AdminLimitOverrides = adminOverrides

    fun updateAdminOverrides(overrides: AdminLimitOverrides) {
        adminOverrides = overrides
    }

    /**
     * Pure deterministic calculator for unit testing and runtime profiling.
     */
    fun computeTunedLimits(
        totalRamMb: Long,
        cpuCores: Int,
        isLowRamDevice: Boolean = false,
        deviceModel: String = "Android",
        manufacturer: String = "Unknown",
        androidApi: Int = 34,
        batteryPct: Int? = null,
        isCharging: Boolean = false,
        thermalLevel: Int = 0,
        overrides: AdminLimitOverrides = adminOverrides
    ): TunedDeviceLimits {
        val safeRamMb = totalRamMb.coerceAtLeast(0L)
        val safeCores = cpuCores.coerceAtLeast(1)

        val tier = when {
            safeRamMb <= 4096L || isLowRamDevice -> CapabilityTier.LOW
            safeRamMb <= 8192L -> CapabilityTier.MID
            else -> CapabilityTier.HIGH
        }

        val effectiveBaseTier = if (overrides.autoTuneEnabled) {
            tier
        } else {
            if (tier == CapabilityTier.LOW) CapabilityTier.LOW else CapabilityTier.MID
        }

        var lan = when (effectiveBaseTier) {
            CapabilityTier.LOW -> 48
            CapabilityTier.MID -> 96
            CapabilityTier.HIGH -> 160
        }
        var webrtc = when (effectiveBaseTier) {
            CapabilityTier.LOW -> 8
            CapabilityTier.MID -> 16
            CapabilityTier.HIGH -> 32
        }
        var relay = when (effectiveBaseTier) {
            CapabilityTier.LOW -> 10
            CapabilityTier.MID -> 24
            CapabilityTier.HIGH -> 48
        }
        var inFlight = when (effectiveBaseTier) {
            CapabilityTier.LOW -> 256
            CapabilityTier.MID -> 512
            CapabilityTier.HIGH -> 1024
        }

        val lowBat = batteryPct != null && batteryPct < 20 && !isCharging
        val hot = thermalLevel >= 2 // THERMAL_STATUS_MODERATE or higher
        val throttled = lowBat || hot
        if (throttled) {
            webrtc = (webrtc / 2).coerceAtLeast(2)
            relay = (relay / 2).coerceAtLeast(2)
        }

        // Apply optional Hub Admin Vault overrides, strictly clamped below OS file-descriptor ceilings
        if (overrides.maxLanOverride > 0) {
            lan = overrides.maxLanOverride.coerceIn(4, OS_FD_SAFE_LAN_CAP)
        }
        if (overrides.maxWebRtcOverride > 0) {
            webrtc = overrides.maxWebRtcOverride.coerceIn(2, OS_FD_SAFE_WEBRTC_CAP)
        }
        if (overrides.maxRelayOverride > 0) {
            relay = overrides.maxRelayOverride.coerceIn(2, OS_FD_SAFE_RELAY_CAP)
        }
        if (overrides.maxInFlightOverride > 0) {
            inFlight = overrides.maxInFlightOverride.coerceIn(32, OS_FD_SAFE_INFLIGHT_CAP)
        }

        lan = lan.coerceIn(4, OS_FD_SAFE_LAN_CAP)
        webrtc = webrtc.coerceIn(2, OS_FD_SAFE_WEBRTC_CAP)
        relay = relay.coerceIn(2, OS_FD_SAFE_RELAY_CAP)
        inFlight = inFlight.coerceIn(32, OS_FD_SAFE_INFLIGHT_CAP)

        val thermalLabel = when (thermalLevel) {
            0 -> "none"
            1 -> "light"
            2 -> "moderate"
            3 -> "severe"
            4 -> "critical"
            5 -> "emergency"
            6 -> "shutdown"
            else -> "unknown"
        }

        val ramGb = ((safeRamMb / 1024.0) * 10.0).roundToInt() / 10.0
        return TunedDeviceLimits(
            tier = tier,
            totalRamMb = safeRamMb,
            ramGb = ramGb,
            cpuCores = safeCores,
            deviceModel = deviceModel.ifBlank { "Android" },
            manufacturer = manufacturer.ifBlank { "Unknown" },
            androidApi = androidApi,
            maxLanPeers = lan,
            maxWebRtcPeers = webrtc,
            maxRelayTunnels = relay,
            maxInFlightCommands = inFlight,
            throttledByThermalOrBattery = throttled,
            batteryPct = batteryPct,
            isCharging = isCharging,
            thermalState = thermalLabel
        )
    }

    fun profile(context: Context): TunedDeviceLimits {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val mi = ActivityManager.MemoryInfo()
        am?.getMemoryInfo(mi)
        val totalRamMb = if (mi.totalMem > 0L) mi.totalMem / (1024L * 1024L) else 4096L
        val isLowRam = am?.isLowRamDevice ?: false
        val cores = Runtime.getRuntime().availableProcessors().coerceAtLeast(1)

        var batPct: Int? = null
        var charging = false
        runCatching {
            val batIntent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            if (batIntent != null) {
                val lvl = batIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = batIntent.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
                if (lvl >= 0 && scale > 0) batPct = (lvl * 100) / scale
                val st = batIntent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
                charging = st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL
            }
        }

        var thermalLevel = 0
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            runCatching {
                val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                if (pm != null) thermalLevel = pm.currentThermalStatus
            }
        }

        val limits = computeTunedLimits(
            totalRamMb = totalRamMb,
            cpuCores = cores,
            isLowRamDevice = isLowRam,
            deviceModel = Build.MODEL ?: "Android",
            manufacturer = Build.MANUFACTURER ?: "Unknown",
            androidApi = Build.VERSION.SDK_INT,
            batteryPct = batPct,
            isCharging = charging,
            thermalLevel = thermalLevel,
            overrides = adminOverrides
        )
        _snapshot.value = (_snapshot.value ?: TunedCapabilitySnapshot(limits)).copy(limits = limits)
        return limits
    }

    fun recordActiveUsage(
        limits: TunedDeviceLimits,
        activeLanPeers: Int,
        activeWebRtcPeers: Int,
        activeRelayTunnels: Int,
        activeInFlight: Int
    ) {
        _snapshot.value = TunedCapabilitySnapshot(
            limits = limits,
            activeLanPeers = activeLanPeers,
            activeWebRtcPeers = activeWebRtcPeers,
            activeRelayTunnels = activeRelayTunnels,
            activeInFlightCommands = activeInFlight
        )
    }
}
