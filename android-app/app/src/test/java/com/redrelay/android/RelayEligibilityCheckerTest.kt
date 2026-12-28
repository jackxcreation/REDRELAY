package com.redrelay.android

import com.redrelay.android.core.DeviceTierProfiler
import com.redrelay.android.mesh.NatType
import com.redrelay.android.mesh.RelayEligibilityChecker
import com.redrelay.android.mesh.RelayEligibilityInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayEligibilityCheckerTest {

    @Test
    fun `rejects 2GB and 4GB low-RAM devices even with OPEN_IPV6`() {
        for (ramMb in listOf(2048L, 4096L)) {
            val profile = DeviceTierProfiler.computeProfile(
                totalRamMb = ramMb,
                freeStorageMb = 16384L,
                cpuCores = 8,
                isLowRamDevice = false,
                availRamMb = ramMb / 2
            )
            val res = RelayEligibilityChecker.evaluate(
                RelayEligibilityInput(
                    profile = profile,
                    freeRamMb = 2000L,
                    natType = NatType.OPEN_IPV6,
                    batteryPct = 90,
                    isCharging = true,
                    batteryTempC = 32f,
                    networkRttMs = 20L,
                    hasIpv6Global = true
                )
            )
            assertFalse("RAM=${ramMb}MB must be rejected", res.eligible)
            assertFalse(res.ramOk)
        }
    }

    @Test
    fun `rejects SYMMETRIC_CGNAT even on flagship 12GB phone`() {
        val profile = DeviceTierProfiler.computeProfile(12288L, 32768L, 8, false, 6000L)
        val res = RelayEligibilityChecker.evaluate(
            RelayEligibilityInput(
                profile = profile,
                freeRamMb = 4096L,
                natType = NatType.SYMMETRIC_CGNAT,
                batteryPct = 95,
                isCharging = false,
                batteryTempC = 31f,
                networkRttMs = 22L
            )
        )
        assertFalse(res.eligible)
        assertFalse(res.natOk)
    }

    @Test
    fun `rejects insufficient free RAM, hot device, unplugged low battery, and high RTT`() {
        val pro = DeviceTierProfiler.computeProfile(8192L, 32768L, 8, false, 1024L)
        val base = RelayEligibilityInput(
            profile = pro,
            freeRamMb = 3072L,
            natType = NatType.FULL_CONE,
            batteryPct = 80,
            isCharging = false,
            batteryTempC = 34f,
            networkRttMs = 25L
        )
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(freeRamMb = 1200L)).eligible)
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(batteryTempC = 39.5f)).eligible)
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(batteryPct = 40, isCharging = false)).eligible)
        assertTrue(RelayEligibilityChecker.evaluate(base.copy(batteryPct = 30, isCharging = true)).eligible)
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(rttSamplesMs = listOf(20L, 22L, 25L, 24L, 25L), networkRttMs = 150L)).eligible)
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(jitterMs = 65L)).eligible)
        assertFalse(RelayEligibilityChecker.evaluate(base.copy(isUnmetered = false, allowMeteredOptIn = false)).eligible)
        assertTrue(RelayEligibilityChecker.evaluate(base.copy(isUnmetered = false, allowMeteredOptIn = true)).eligible)
        // Africa 180ms baseline device is eligible globally!
        assertTrue(RelayEligibilityChecker.evaluate(base.copy(rttSamplesMs = listOf(175L, 180L, 182L, 179L, 181L), networkRttMs = 185L)).eligible)
    }

    @Test
    fun `approves 6GB and 8GB devices with OPEN_IPV6 or Cone-NAT when healthy`() {
        val p6 = DeviceTierProfiler.computeProfile(6144L, 16384L, 8, false, 2048L)
        val p8 = DeviceTierProfiler.computeProfile(8192L, 16384L, 8, false, 3072L)
        for (nat in listOf(NatType.OPEN_IPV6, NatType.FULL_CONE, NatType.RESTRICTED_CONE)) {
            assertTrue(
                RelayEligibilityChecker.evaluate(
                    RelayEligibilityInput(p6, 1536L, nat, 50, false, 36.0f, 35L)
                ).eligible
            )
            assertTrue(
                RelayEligibilityChecker.evaluate(
                    RelayEligibilityInput(p8, 2500L, nat, 45, false, 38.5f, 59L)
                ).eligible
            )
        }
    }

    @Test
    fun `classifies STUN samples accurately`() {
        assertEquals(NatType.OPEN_IPV6, RelayEligibilityChecker.classifyFromStunSamples(true, emptyList()))
        assertEquals(NatType.FULL_CONE, RelayEligibilityChecker.classifyFromStunSamples(false, listOf("1.2.3.4:5000", "1.2.3.4:5000")))
        assertEquals(NatType.SYMMETRIC_CGNAT, RelayEligibilityChecker.classifyFromStunSamples(false, listOf("1.2.3.4:5000", "1.2.3.4:6001")))
        assertEquals(NatType.RESTRICTED_CONE, RelayEligibilityChecker.classifyFromStunSamples(false, listOf("1.2.3.4:5000")))
    }
}
