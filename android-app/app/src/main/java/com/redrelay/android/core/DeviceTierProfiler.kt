package com.redrelay.android.core

import android.app.ActivityManager
import android.content.Context
import android.os.Build
import android.os.StatFs

enum class DeviceTier {
    LITE,
    BALANCED,
    PRO
}

data class AdaptiveNodeProfile(
    val tier: DeviceTier,
    val totalRamMb: Long,
    val availRamMb: Long,
    val freeStorageMb: Long,
    val cpuCores: Int,
    val sdkInt: Int,
    val isLowRamDevice: Boolean,
    val lowMemoryFlag: Boolean,
    val redisMaxMemoryMb: Int,
    val maxDatabases: Int,
    val maxDirectPeers: Int,
    val maxDirectPeersHardCap: Int,
    val telemetryIntervalMs: Long,
    val backupFlushIntervalMs: Long,
    val enableAnimations: Boolean,
    val enableLiveCharts: Boolean,
    val targetUiFps: Int
) {
    val redisMaxMemorySpec: String
        get() = "${redisMaxMemoryMb}mb"

    fun toMetadataMap(): Map<String, Any> = mapOf(
        "tier" to tier.name,
        "totalRamMb" to totalRamMb,
        "availRamMb" to availRamMb,
        "freeStorageMb" to freeStorageMb,
        "cpuCores" to cpuCores,
        "sdkInt" to sdkInt,
        "isLowRamDevice" to isLowRamDevice,
        "lowMemoryFlag" to lowMemoryFlag,
        "redisMaxMemoryMb" to redisMaxMemoryMb,
        "maxDatabases" to maxDatabases,
        "maxDirectPeers" to maxDirectPeers,
        "telemetryIntervalMs" to telemetryIntervalMs,
        "backupFlushIntervalMs" to backupFlushIntervalMs,
        "enableAnimations" to enableAnimations,
        "enableLiveCharts" to enableLiveCharts,
        "targetUiFps" to targetUiFps
    )
}

/**
 * Automatic zero-input hardware detector and adaptive performance profiler.
 *
 * Classifies Android devices into LITE, BALANCED, or PRO tiers so low-RAM
 * or low-storage phones never OOM, drain battery, or drop UI frames.
 */
object DeviceTierProfiler {
    private const val BYTES_PER_MB = 1024L * 1024L

    @Volatile
    private var cached: AdaptiveNodeProfile? = null

    /**
     * Pure-Kotlin deterministic classifier so unit tests can exercise all
     * tiers offline without Android framework mocks.
     */
    fun computeProfile(
        totalRamMb: Long,
        freeStorageMb: Long,
        cpuCores: Int,
        isLowRamDevice: Boolean,
        availRamMb: Long = totalRamMb,
        sdkInt: Int = 0,
        lowMemoryFlag: Boolean = false
    ): AdaptiveNodeProfile {
        val safeRamMb = totalRamMb.coerceAtLeast(0L)
        val safeAvailMb = availRamMb.coerceAtLeast(0L)
        val safeStorageMb = freeStorageMb.coerceAtLeast(0L)
        val safeCores = cpuCores.coerceAtLeast(1)

        return when {
            safeRamMb <= 3072L || isLowRamDevice || safeStorageMb < 2048L -> {
                val maxMemMb = if (safeRamMb <= 2048L) 64 else 96
                AdaptiveNodeProfile(
                    tier = DeviceTier.LITE,
                    totalRamMb = safeRamMb,
                    availRamMb = safeAvailMb,
                    freeStorageMb = safeStorageMb,
                    cpuCores = safeCores,
                    sdkInt = sdkInt,
                    isLowRamDevice = isLowRamDevice,
                    lowMemoryFlag = lowMemoryFlag,
                    redisMaxMemoryMb = maxMemMb,
                    maxDatabases = 8,
                    maxDirectPeers = 1,
                    maxDirectPeersHardCap = 2,
                    telemetryIntervalMs = 15_000L,
                    backupFlushIntervalMs = 10_000L,
                    enableAnimations = false,
                    enableLiveCharts = false,
                    targetUiFps = 30
                )
            }
            safeRamMb > 6144L && safeStorageMb >= 4096L -> {
                AdaptiveNodeProfile(
                    tier = DeviceTier.PRO,
                    totalRamMb = safeRamMb,
                    availRamMb = safeAvailMb,
                    freeStorageMb = safeStorageMb,
                    cpuCores = safeCores,
                    sdkInt = sdkInt,
                    isLowRamDevice = isLowRamDevice,
                    lowMemoryFlag = lowMemoryFlag,
                    redisMaxMemoryMb = 512,
                    maxDatabases = 32,
                    maxDirectPeers = 4,
                    maxDirectPeersHardCap = 4,
                    telemetryIntervalMs = 8_000L,
                    backupFlushIntervalMs = 5_000L,
                    enableAnimations = true,
                    enableLiveCharts = true,
                    targetUiFps = 60
                )
            }
            else -> {
                AdaptiveNodeProfile(
                    tier = DeviceTier.BALANCED,
                    totalRamMb = safeRamMb,
                    availRamMb = safeAvailMb,
                    freeStorageMb = safeStorageMb,
                    cpuCores = safeCores,
                    sdkInt = sdkInt,
                    isLowRamDevice = isLowRamDevice,
                    lowMemoryFlag = lowMemoryFlag,
                    redisMaxMemoryMb = 256,
                    maxDatabases = 16,
                    maxDirectPeers = 2,
                    maxDirectPeersHardCap = 3,
                    telemetryIntervalMs = 10_000L,
                    backupFlushIntervalMs = 5_000L,
                    enableAnimations = true,
                    enableLiveCharts = true,
                    targetUiFps = 60
                )
            }
        }
    }

    /**
     * Detect real device hardware specs from Android system services.
     * Cached in memory after first detection.
     */
    fun profile(context: Context): AdaptiveNodeProfile {
        cached?.let { return it }
        return refresh(context)
    }

    fun refresh(context: Context): AdaptiveNodeProfile {
        synchronized(this) {
            val appCtx = context.applicationContext
            val am = appCtx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val memInfo = ActivityManager.MemoryInfo()
            val gotMem = runCatching {
                am?.getMemoryInfo(memInfo)
                am != null
            }.getOrDefault(false)

            val totalRamMb = if (gotMem) memInfo.totalMem / BYTES_PER_MB else 4096L
            val availRamMb = if (gotMem) memInfo.availMem / BYTES_PER_MB else totalRamMb
            val lowMemoryFlag = gotMem && memInfo.lowMemory
            val isLowRamDevice = runCatching { am?.isLowRamDevice == true }.getOrDefault(false)

            val freeStorageMb = runCatching {
                StatFs(appCtx.filesDir.path).availableBytes / BYTES_PER_MB
            }.getOrDefault(4096L)

            val cpuCores = runCatching { Runtime.getRuntime().availableProcessors() }.getOrDefault(4)
            val sdkInt = Build.VERSION.SDK_INT

            val computed = computeProfile(
                totalRamMb = totalRamMb,
                freeStorageMb = freeStorageMb,
                cpuCores = cpuCores,
                isLowRamDevice = isLowRamDevice,
                availRamMb = availRamMb,
                sdkInt = sdkInt,
                lowMemoryFlag = lowMemoryFlag
            )
            cached = computed
            return computed
        }
    }
}
