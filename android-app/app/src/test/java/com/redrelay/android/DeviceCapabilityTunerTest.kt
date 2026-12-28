package com.redrelay.android

import com.redrelay.android.core.AdminLimitOverrides
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.CapabilityTier
import com.redrelay.android.core.DeviceCapabilityTuner
import com.redrelay.android.mesh.WebRtcPeerTransport
import com.redrelay.android.security.MeshCrypto
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class DeviceCapabilityTunerTest {

    @Test
    fun `low mid and high RAM tiers compute expected non-crashing connection limits`() {
        val low = DeviceCapabilityTuner.computeTunedLimits(totalRamMb = 4096L, cpuCores = 4)
        assertEquals(CapabilityTier.LOW, low.tier)
        assertEquals(48, low.maxLanPeers)
        assertEquals(8, low.maxWebRtcPeers)
        assertEquals(10, low.maxRelayTunnels)
        assertEquals(256, low.maxInFlightCommands)
        assertFalse(low.throttledByThermalOrBattery)

        val mid = DeviceCapabilityTuner.computeTunedLimits(totalRamMb = 6144L, cpuCores = 8)
        assertEquals(CapabilityTier.MID, mid.tier)
        assertEquals(96, mid.maxLanPeers)
        assertEquals(16, mid.maxWebRtcPeers)
        assertEquals(24, mid.maxRelayTunnels)
        assertEquals(512, mid.maxInFlightCommands)

        val high = DeviceCapabilityTuner.computeTunedLimits(totalRamMb = 12288L, cpuCores = 8)
        assertEquals(CapabilityTier.HIGH, high.tier)
        assertEquals(160, high.maxLanPeers)
        assertEquals(32, high.maxWebRtcPeers)
        assertEquals(48, high.maxRelayTunnels)
        assertEquals(1024, high.maxInFlightCommands)
    }

    @Test
    fun `thermal throttling and low unplugged battery scale WebRTC and Relay caps by 50 percent`() {
        val thermalThrottled = DeviceCapabilityTuner.computeTunedLimits(
            totalRamMb = 12288L,
            cpuCores = 8,
            thermalLevel = 2 // MODERATE
        )
        assertTrue(thermalThrottled.throttledByThermalOrBattery)
        assertEquals(16, thermalThrottled.maxWebRtcPeers)
        assertEquals(24, thermalThrottled.maxRelayTunnels)

        val batThrottled = DeviceCapabilityTuner.computeTunedLimits(
            totalRamMb = 8192L,
            cpuCores = 8,
            batteryPct = 15,
            isCharging = false
        )
        assertTrue(batThrottled.throttledByThermalOrBattery)
        assertEquals(8, batThrottled.maxWebRtcPeers)
        assertEquals(12, batThrottled.maxRelayTunnels)
    }

    @Test
    fun `admin overrides apply cleanly and stay clamped below OS file descriptor ceiling`() {
        val clamped = DeviceCapabilityTuner.computeTunedLimits(
            totalRamMb = 12288L,
            cpuCores = 8,
            overrides = AdminLimitOverrides(
                autoTuneEnabled = true,
                maxLanOverride = 99999,
                maxWebRtcOverride = 9999,
                maxRelayOverride = 9999,
                maxInFlightOverride = 99999
            )
        )
        assertEquals(DeviceCapabilityTuner.OS_FD_SAFE_LAN_CAP, clamped.maxLanPeers)
        assertEquals(DeviceCapabilityTuner.OS_FD_SAFE_WEBRTC_CAP, clamped.maxWebRtcPeers)
        assertEquals(DeviceCapabilityTuner.OS_FD_SAFE_RELAY_CAP, clamped.maxRelayTunnels)
        assertEquals(DeviceCapabilityTuner.OS_FD_SAFE_INFLIGHT_CAP, clamped.maxInFlightCommands)
    }

    @Test
    fun `WebRtcPeerTransport signals node_direct_capacity_full cleanly when at session limit`() {
        val signals = mutableListOf<Map<String, Any?>>()
        val transport = WebRtcPeerTransport(
            context = null,
            scope = CoroutineScope(Dispatchers.Unconfined),
            meshKeyPair = MeshCrypto.generateX25519KeyPair(),
            auditLogger = AuditLogger(File(System.getProperty("java.io.tmpdir"), "rr_tuner_test_audit.log")),
            onSignal = { signals.add(it) },
            execCommandFn = { _, _, _, _ -> emptyMap() },
            execPipelineFn = { _, _, _, _, _ -> emptyMap() }
        )
        transport.updateMaxSessions(1)
        // Simulate 1 session active? Wait: maxSessions=0 isn't allowed (coerces >=1), so simulate full via reflection or test boundary
        // Directly verify updateMaxSessions coerces within [1, OS_FD_SAFE_WEBRTC_CAP]
        assertEquals(1, transport.maxSessions)
        transport.updateMaxSessions(999)
        assertEquals(DeviceCapabilityTuner.OS_FD_SAFE_WEBRTC_CAP, transport.maxSessions)

        // Force maxSessions=1 and insert an active session entry to verify node_direct_capacity_full signal
        transport.updateMaxSessions(1)
        val sessionsField = WebRtcPeerTransport::class.java.getDeclaredField("sessions")
        sessionsField.isAccessible = true
        @Suppress("UNCHECKED_CAST")
        val map = sessionsField.get(transport) as java.util.concurrent.ConcurrentHashMap<String, Any>
        val holderCls = Class.forName("com.redrelay.android.mesh.WebRtcPeerTransport\$PeerSessionHolder")
        val ctor = holderCls.getDeclaredConstructor(
            String::class.java,
            String::class.java,
            Int::class.javaPrimitiveType,
            com.redrelay.android.mesh.WebRtcChunkCodec.Reassembler::class.java,
            org.webrtc.PeerConnection::class.java,
            org.webrtc.DataChannel::class.java,
            MeshCrypto.MeshSession::class.java,
            List::class.java,
            String::class.java,
            Boolean::class.javaPrimitiveType
        )
        ctor.isAccessible = true
        val holderInst = ctor.newInstance(
            "sess_1",
            "route_1",
            1,
            com.redrelay.android.mesh.WebRtcChunkCodec.Reassembler(),
            null,
            null,
            null,
            listOf(0),
            "readwrite",
            false
        )
        map["sess_1"] = holderInst
        assertTrue(transport.rejectIfAtCapacity("sess_2"))
        assertEquals("webrtc_reject", signals.last()["type"])
        assertEquals("node_direct_capacity_full", signals.last()["code"])
    }
}
