package com.redrelay.android

import com.redrelay.android.core.DeviceTier
import com.redrelay.android.core.DeviceTierProfiler
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceTierProfilerTest {

    @Test
    fun `classifies 2GB RAM device as LITE with 64MB Redis cap`() {
        val p = DeviceTierProfiler.computeProfile(
            totalRamMb = 2048L,
            freeStorageMb = 8192L,
            cpuCores = 4,
            isLowRamDevice = false
        )
        assertEquals(DeviceTier.LITE, p.tier)
        assertEquals(64, p.redisMaxMemoryMb)
        assertEquals("64mb", p.redisMaxMemorySpec)
        assertEquals(8, p.maxDatabases)
        assertEquals(1, p.maxDirectPeers)
        assertEquals(2, p.maxDirectPeersHardCap)
        assertEquals(15_000L, p.telemetryIntervalMs)
        assertEquals(10_000L, p.backupFlushIntervalMs)
        assertFalse(p.enableAnimations)
        assertFalse(p.enableLiveCharts)
        assertEquals(30, p.targetUiFps)
    }

    @Test
    fun `classifies 3GB RAM device as LITE with 96MB Redis cap`() {
        val p = DeviceTierProfiler.computeProfile(
            totalRamMb = 3072L,
            freeStorageMb = 8192L,
            cpuCores = 8,
            isLowRamDevice = false
        )
        assertEquals(DeviceTier.LITE, p.tier)
        assertEquals(96, p.redisMaxMemoryMb)
        assertEquals(8, p.maxDatabases)
        assertEquals(1, p.maxDirectPeers)
        assertFalse(p.enableAnimations)
        assertFalse(p.enableLiveCharts)
    }

    @Test
    fun `forces LITE on low storage even with high RAM`() {
        val p = DeviceTierProfiler.computeProfile(
            totalRamMb = 8192L,
            freeStorageMb = 1024L,
            cpuCores = 8,
            isLowRamDevice = false
        )
        assertEquals(DeviceTier.LITE, p.tier)
        assertEquals(96, p.redisMaxMemoryMb)
        assertFalse(p.enableLiveCharts)
    }

    @Test
    fun `forces LITE when Android reports isLowRamDevice`() {
        val p = DeviceTierProfiler.computeProfile(
            totalRamMb = 4096L,
            freeStorageMb = 16384L,
            cpuCores = 4,
            isLowRamDevice = true
        )
        assertEquals(DeviceTier.LITE, p.tier)
        assertEquals(96, p.redisMaxMemoryMb)
        assertFalse(p.enableAnimations)
    }

    @Test
    fun `classifies 4GB and 6GB RAM devices as BALANCED`() {
        for (ram in listOf(4096L, 6144L)) {
            val p = DeviceTierProfiler.computeProfile(
                totalRamMb = ram,
                freeStorageMb = 4096L,
                cpuCores = 8,
                isLowRamDevice = false
            )
            assertEquals(DeviceTier.BALANCED, p.tier)
            assertEquals(256, p.redisMaxMemoryMb)
            assertEquals(16, p.maxDatabases)
            assertEquals(2, p.maxDirectPeers)
            assertEquals(3, p.maxDirectPeersHardCap)
            assertEquals(10_000L, p.telemetryIntervalMs)
            assertEquals(5_000L, p.backupFlushIntervalMs)
            assertTrue(p.enableAnimations)
            assertTrue(p.enableLiveCharts)
            assertEquals(60, p.targetUiFps)
        }
    }

    @Test
    fun `downgrades 8GB RAM with only 3GB free storage to BALANCED`() {
        val p = DeviceTierProfiler.computeProfile(
            totalRamMb = 8192L,
            freeStorageMb = 3072L,
            cpuCores = 8,
            isLowRamDevice = false
        )
        assertEquals(DeviceTier.BALANCED, p.tier)
        assertEquals(256, p.redisMaxMemoryMb)
    }

    @Test
    fun `classifies 8GB and 12GB RAM devices as PRO when storage allows`() {
        for (ram in listOf(8192L, 12288L)) {
            val p = DeviceTierProfiler.computeProfile(
                totalRamMb = ram,
                freeStorageMb = 16384L,
                cpuCores = 8,
                isLowRamDevice = false
            )
            assertEquals(DeviceTier.PRO, p.tier)
            assertEquals(512, p.redisMaxMemoryMb)
            assertEquals(32, p.maxDatabases)
            assertEquals(4, p.maxDirectPeers)
            assertEquals(4, p.maxDirectPeersHardCap)
            assertEquals(8_000L, p.telemetryIntervalMs)
            assertEquals(5_000L, p.backupFlushIntervalMs)
            assertTrue(p.enableAnimations)
            assertTrue(p.enableLiveCharts)
            assertEquals(60, p.targetUiFps)
            assertEquals("PRO", p.toMetadataMap()["tier"])
        }
    }
}
