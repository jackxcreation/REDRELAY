package com.redrelay.android

import com.redrelay.android.mesh.RelayHealthMonitor
import com.redrelay.android.mesh.RelayHealthSample
import com.redrelay.android.mesh.RelayHealthState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RelayHealthMonitorTest {

    private fun healthySample(nowMs: Long) = RelayHealthSample(
        rttMs = 30L,
        packetLossPct = 0.0f,
        batteryTempC = 34.0f,
        batteryPct = 80,
        isCharging = false,
        dailyDataUsedMb = 10.0,
        dailyDataCapMb = 500.0,
        signalStrong = true,
        networkSwitched = false,
        nowMs = nowMs
    )

    private fun seedBaseline(monitor: RelayHealthMonitor, rttMs: Long, startMs: Long = 0L) {
        for (i in 0 until 5) {
            val t = monitor.evaluate(healthySample(startMs + i * 100L).copy(rttMs = rttMs))
            assertEquals(RelayHealthState.ACTIVE, t.state)
        }
    }

    @Test
    fun `transitions ACTIVE to DRAINING on sustained high RTT over 3s, then COOLDOWN, then READY after 30s`() {
        val m = RelayHealthMonitor(RelayHealthState.ACTIVE)
        seedBaseline(m, rttMs = 30L, startMs = 0L)
        assertEquals(30L, m.baselineRttMs)

        // Short spike (<3s) above max(30*2.5, 30+90)=120ms stays ACTIVE
        val t1 = m.evaluate(healthySample(1_000L).copy(rttMs = 150L))
        assertEquals(RelayHealthState.ACTIVE, t1.state)
        assertNull(t1.emitEvent)

        val t2 = m.evaluate(healthySample(3_500L).copy(rttMs = 150L))
        assertEquals(RelayHealthState.ACTIVE, t2.state)

        // Sustained >= 3s triggers DRAINING + emits relay_drain
        val t3 = m.evaluate(healthySample(4_000L).copy(rttMs = 150L))
        assertEquals(RelayHealthState.DRAINING, t3.state)
        assertEquals("relay_drain", t3.emitEvent)

        // Network recovers -> enters COOLDOWN (30s anti-flapping timer starts)
        val t4 = m.evaluate(healthySample(5_000L))
        assertEquals(RelayHealthState.COOLDOWN, t4.state)
        assertNull(t4.emitEvent)

        // At 20s stable -> STILL COOLDOWN (10s left)
        val t5 = m.evaluate(healthySample(25_000L))
        assertEquals(RelayHealthState.COOLDOWN, t5.state)
        assertEquals(10_000L, t5.cooldownRemainingMs)

        // At 29s: blip (temp 38.5C >= 38C) resets the 30s timer!
        val t6 = m.evaluate(healthySample(34_000L).copy(batteryTempC = 38.5f))
        assertEquals(RelayHealthState.COOLDOWN, t6.state)
        assertEquals(30_000L, t6.cooldownRemainingMs)

        // Recovers at 35s -> needs full 30s continuously stable until 65s
        assertEquals(RelayHealthState.COOLDOWN, m.evaluate(healthySample(35_000L)).state)
        assertEquals(RelayHealthState.COOLDOWN, m.evaluate(healthySample(64_999L)).state)
        val tReady = m.evaluate(healthySample(65_000L))
        assertEquals(RelayHealthState.ACTIVE, tReady.state)
        assertEquals("relay_ready", tReady.emitEvent)
    }

    @Test
    fun `Africa 180ms baseline node stays ACTIVE stably and drains only on relative spike or jitter or metered network`() {
        val m = RelayHealthMonitor(RelayHealthState.ACTIVE)
        val samples = listOf(175L, 180L, 182L, 178L, 190L)
        samples.forEachIndexed { idx, rtt ->
            val tr = m.evaluate(healthySample(idx * 500L).copy(rttMs = rtt))
            assertEquals(RelayHealthState.ACTIVE, tr.state)
        }
        assertEquals(180L, m.baselineRttMs)

        // 260ms is well within max(180*2.5=450, 180+90=270) = 450ms -> stays ACTIVE!
        assertEquals(RelayHealthState.ACTIVE, m.evaluate(healthySample(5_000L).copy(rttMs = 260L)).state)
        assertEquals(RelayHealthState.ACTIVE, m.evaluate(healthySample(9_000L).copy(rttMs = 340L)).state)

        // Sustained relative spike to 520ms (> 450ms) for 3s triggers DRAINING
        assertEquals(RelayHealthState.ACTIVE, m.evaluate(healthySample(10_000L).copy(rttMs = 520L)).state)
        val drain = m.evaluate(healthySample(13_100L).copy(rttMs = 520L))
        assertEquals(RelayHealthState.DRAINING, drain.state)
        assertEquals("relay_drain", drain.emitEvent)

        // High jitter (> 60ms) triggers immediate DRAINING
        val mj = RelayHealthMonitor(RelayHealthState.ACTIVE)
        val jitterDrain = mj.evaluate(healthySample(1_000L).copy(rttMs = 180L, jitterMs = 65L))
        assertEquals(RelayHealthState.DRAINING, jitterDrain.state)
        assertEquals("relay_drain", jitterDrain.emitEvent)

        // Metered cellular connection without explicit opt-in triggers DRAINING (NET_CAPABILITY_NOT_METERED guard)
        val mm = RelayHealthMonitor(RelayHealthState.ACTIVE)
        val meteredBlocked = mm.evaluate(healthySample(1_000L).copy(isUnmetered = false, allowMeteredOptIn = false))
        assertEquals(RelayHealthState.DRAINING, meteredBlocked.state)
        assertEquals("metered_network_blocked", meteredBlocked.reason)

        // Metered cellular WITH explicit opt-in stays ACTIVE
        val mmOpt = RelayHealthMonitor(RelayHealthState.ACTIVE)
        val meteredAllowed = mmOpt.evaluate(healthySample(1_000L).copy(isUnmetered = false, allowMeteredOptIn = true))
        assertEquals(RelayHealthState.ACTIVE, meteredAllowed.state)
    }

    @Test
    fun `triggers immediate DRAINING on thermal, low battery, packet loss, network switch, and daily data cap`() {
        val cases = listOf(
            healthySample(1000L).copy(batteryTempC = 42.0f),
            healthySample(1000L).copy(batteryPct = 24, isCharging = false),
            healthySample(1000L).copy(packetLossPct = 3.5f),
            healthySample(1000L).copy(networkSwitched = true),
            healthySample(1000L).copy(signalStrong = false),
            healthySample(1000L).copy(dailyDataUsedMb = 500.0, dailyDataCapMb = 500.0)
        )
        for (sample in cases) {
            val m = RelayHealthMonitor(RelayHealthState.ACTIVE)
            val tr = m.evaluate(sample)
            assertEquals("Expected DRAINING for $sample", RelayHealthState.DRAINING, tr.state)
            assertEquals("relay_drain", tr.emitEvent)
        }
    }
}
