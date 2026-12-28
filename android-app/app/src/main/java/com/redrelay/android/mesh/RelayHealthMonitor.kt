package com.redrelay.android.mesh

enum class RelayHealthState {
    ACTIVE,
    DRAINING,
    COOLDOWN
}

data class RelayHealthSample(
    val rttMs: Long,
    val packetLossPct: Float,
    val batteryTempC: Float,
    val batteryPct: Int,
    val isCharging: Boolean,
    val dailyDataUsedMb: Double,
    val dailyDataCapMb: Double,
    val signalStrong: Boolean = true,
    val networkSwitched: Boolean = false,
    val jitterMs: Long = 0L,
    val isUnmetered: Boolean = true,
    val allowMeteredOptIn: Boolean = false,
    val nowMs: Long = System.currentTimeMillis()
)

data class RelayHealthTransition(
    val previousState: RelayHealthState,
    val state: RelayHealthState,
    val emitEvent: String? = null, // "relay_drain" or "relay_ready"
    val reason: String? = null,
    val cooldownRemainingMs: Long = 0L,
    val baselineRttMs: Long? = null,
    val drainThresholdRttMs: Long? = null
)

/**
 * Global-First 3-State Self-Healing Auto-Drain Engine with rolling median baseline RTT
 * and 30-second anti-flapping hysteresis.
 *
 * - Baseline RTT: rolling median of the first 5 healthy RTT samples so nodes in
 *   higher-latency global regions (e.g. 180ms Africa/LATAM links) remain ACTIVE stably.
 * - DRAINING: triggered on relative RTT degradation > max(baseline*2.5, baseline+90ms)
 *             sustained for 3s, OR jitter > 60ms, OR packet loss > 3%, OR temp >= 42C,
 *             OR battery < 25% (unplugged), OR metered connection without opt-in,
 *             OR network switch / weak signal, OR daily data cap reached.
 * - COOLDOWN -> READY: once network, temp (< 38C), battery (>= 35% or charging),
 *             jitter (<= 60ms), and daily cap remain continuously stable for 30s,
 *             emits "relay_ready" and rejoins ACTIVE pool.
 */
class RelayHealthMonitor(
    initialState: RelayHealthState = RelayHealthState.ACTIVE,
    private val highRttSustainedMs: Long = 3_000L,
    private val maxJitterMs: Long = 60L,
    private val maxPacketLossPct: Float = 3.0f,
    private val drainTempC: Float = 42.0f,
    private val drainBatteryPct: Int = 25,
    private val readyTempMaxC: Float = 38.0f,
    private val readyBatteryMinPct: Int = 35,
    private val cooldownStableDurationMs: Long = 30_000L,
    private val baselineWindowSize: Int = 5
) {
    @Volatile
    var state: RelayHealthState = initialState
        private set

    @Volatile
    var lastDrainReason: String? = null
        private set

    @Volatile
    var baselineRttMs: Long? = null
        private set

    private val baselineSamples = ArrayDeque<Long>()
    private var highRttSinceMs: Long? = null
    private var stableSinceMs: Long? = null

    private fun recordBaselineSample(rttMs: Long) {
        if (rttMs <= 0L) return
        if (baselineSamples.size < baselineWindowSize) {
            baselineSamples.addLast(rttMs)
            val sorted = baselineSamples.sorted()
            val mid = sorted.size / 2
            baselineRttMs = if (sorted.size % 2 == 1) sorted[mid] else (sorted[mid - 1] + sorted[mid]) / 2L
        }
    }

    private fun dynamicDrainThresholdMs(): Long? {
        val b = baselineRttMs ?: return null
        return maxOf((b * 2.5).toLong(), b + 90L)
    }

    private fun dynamicReadyThresholdMs(): Long? {
        val b = baselineRttMs ?: return null
        return maxOf((b * 1.5).toLong(), b + 45L)
    }

    @Synchronized
    fun evaluate(sample: RelayHealthSample): RelayHealthTransition {
        val prev = state

        // Collect first 5 samples for rolling median baseline RTT before evaluating relative spikes
        if (baselineSamples.size < baselineWindowSize && sample.rttMs > 0L) {
            recordBaselineSample(sample.rttMs)
        }
        val bRtt = baselineRttMs
        val drainThreshold = dynamicDrainThresholdMs()
        val readyThreshold = dynamicReadyThresholdMs()

        // Check immediate hard-drain triggers
        val immediateDrainReason = when {
            sample.dailyDataUsedMb >= sample.dailyDataCapMb -> "daily_data_cap_reached"
            !sample.isUnmetered && !sample.allowMeteredOptIn -> "metered_network_blocked"
            sample.networkSwitched -> "network_switch"
            !sample.signalStrong -> "weak_signal"
            sample.jitterMs > maxJitterMs -> "high_jitter_${sample.jitterMs}ms"
            sample.packetLossPct > maxPacketLossPct -> "packet_loss_${sample.packetLossPct}pct"
            sample.batteryTempC >= drainTempC -> "thermal_${sample.batteryTempC}C"
            !sample.isCharging && sample.batteryPct < drainBatteryPct -> "low_battery_${sample.batteryPct}pct"
            else -> null
        }

        // Check sustained relative high-RTT drain trigger (> max(baseline*2.5, baseline+90ms) for >= 3000ms)
        val rttDrainReason = if (drainThreshold != null && sample.rttMs > drainThreshold) {
            val started = highRttSinceMs ?: sample.nowMs.also { highRttSinceMs = it }
            if (sample.nowMs - started >= highRttSustainedMs) {
                "high_rtt_${sample.rttMs}ms_vs_baseline_${bRtt}ms"
            } else null
        } else {
            highRttSinceMs = null
            null
        }

        val drainReason = immediateDrainReason ?: rttDrainReason

        if (drainReason != null) {
            stableSinceMs = null
            lastDrainReason = drainReason
            return when (prev) {
                RelayHealthState.ACTIVE -> {
                    state = RelayHealthState.DRAINING
                    RelayHealthTransition(
                        previousState = prev,
                        state = RelayHealthState.DRAINING,
                        emitEvent = "relay_drain",
                        reason = drainReason,
                        baselineRttMs = bRtt,
                        drainThresholdRttMs = drainThreshold
                    )
                }
                RelayHealthState.DRAINING -> {
                    RelayHealthTransition(prev, RelayHealthState.DRAINING, reason = drainReason, baselineRttMs = bRtt, drainThresholdRttMs = drainThreshold)
                }
                RelayHealthState.COOLDOWN -> {
                    state = RelayHealthState.DRAINING
                    RelayHealthTransition(
                        previousState = prev,
                        state = RelayHealthState.DRAINING,
                        reason = drainReason,
                        cooldownRemainingMs = cooldownStableDurationMs,
                        baselineRttMs = bRtt,
                        drainThresholdRttMs = drainThreshold
                    )
                }
            }
        }

        // Check recovery / readiness baseline
        val rttHealthy = readyThreshold == null || sample.rttMs <= readyThreshold
        val readyHealthy = rttHealthy &&
            sample.jitterMs <= maxJitterMs &&
            sample.packetLossPct <= maxPacketLossPct &&
            sample.batteryTempC < readyTempMaxC &&
            (sample.isCharging || sample.batteryPct >= readyBatteryMinPct) &&
            sample.signalStrong &&
            !sample.networkSwitched &&
            (sample.isUnmetered || sample.allowMeteredOptIn) &&
            sample.dailyDataUsedMb < sample.dailyDataCapMb

        return when (prev) {
            RelayHealthState.ACTIVE -> {
                stableSinceMs = null
                RelayHealthTransition(prev, RelayHealthState.ACTIVE, baselineRttMs = bRtt, drainThresholdRttMs = drainThreshold)
            }
            RelayHealthState.DRAINING -> {
                state = RelayHealthState.COOLDOWN
                stableSinceMs = if (readyHealthy) sample.nowMs else null
                RelayHealthTransition(
                    previousState = prev,
                    state = RelayHealthState.COOLDOWN,
                    cooldownRemainingMs = cooldownStableDurationMs,
                    baselineRttMs = bRtt,
                    drainThresholdRttMs = drainThreshold
                )
            }
            RelayHealthState.COOLDOWN -> {
                if (!readyHealthy) {
                    stableSinceMs = null
                    RelayHealthTransition(
                        previousState = prev,
                        state = RelayHealthState.COOLDOWN,
                        cooldownRemainingMs = cooldownStableDurationMs,
                        baselineRttMs = bRtt,
                        drainThresholdRttMs = drainThreshold
                    )
                } else {
                    val since = stableSinceMs ?: sample.nowMs.also { stableSinceMs = it }
                    val elapsed = (sample.nowMs - since).coerceAtLeast(0L)
                    if (elapsed >= cooldownStableDurationMs) {
                        state = RelayHealthState.ACTIVE
                        stableSinceMs = null
                        lastDrainReason = null
                        RelayHealthTransition(
                            previousState = prev,
                            state = RelayHealthState.ACTIVE,
                            emitEvent = "relay_ready",
                            reason = "stable_30s",
                            cooldownRemainingMs = 0L,
                            baselineRttMs = bRtt,
                            drainThresholdRttMs = drainThreshold
                        )
                    } else {
                        RelayHealthTransition(
                            previousState = prev,
                            state = RelayHealthState.COOLDOWN,
                            cooldownRemainingMs = cooldownStableDurationMs - elapsed,
                            baselineRttMs = bRtt,
                            drainThresholdRttMs = drainThreshold
                        )
                    }
                }
            }
        }
    }

    @Synchronized
    fun reset(targetState: RelayHealthState = RelayHealthState.ACTIVE) {
        state = targetState
        highRttSinceMs = null
        stableSinceMs = null
        lastDrainReason = null
        baselineSamples.clear()
        baselineRttMs = null
    }
}
