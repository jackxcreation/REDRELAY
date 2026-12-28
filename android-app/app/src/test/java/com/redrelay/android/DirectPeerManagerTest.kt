package com.redrelay.android.network

import com.redrelay.android.core.GuardException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.net.InetAddress

class DirectPeerManagerTest {

    private fun publicDns(host: String): Array<InetAddress> =
        arrayOf(InetAddress.getByAddress(byteArrayOf(93.toByte(), 184.toByte(), 216.toByte(), 34.toByte())))

    @Test
    fun ssrfBlocksPrivateLoopbackCgnatMulticastAndReservedIpv4AndIpv6() {
        val blocked = listOf(
            "127.0.0.1", "127.255.0.1", "0.0.0.0",
            "10.0.0.1", "172.16.0.1", "172.31.255.254",
            "192.168.1.1", "169.254.169.254",
            "100.64.0.1", "100.127.255.254",
            "224.0.0.1", "240.0.0.1", "255.255.255.255",
            "192.0.2.1", "198.51.100.1", "203.0.113.1",
            "::1", "::", "fc00::1", "fd12:3456::1",
            "fe80::1", "ff02::1", "2001:db8::1",
            "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:169.254.169.254",
            "64:ff9b::10.0.0.1", "64:ff9b::127.0.0.1",
            "2002:7f00:0001::", "2002:c0a8:0101::"
        )
        for (ip in blocked) {
            val addr = InetAddress.getByName(ip)
            assertTrue("Expected blocked IP: $ip", DirectPeerSecurity.isPrivateOrReservedAddress(addr))
        }
        assertFalse(DirectPeerSecurity.isPrivateOrReservedAddress(InetAddress.getByName("93.184.216.34")))
        assertFalse(DirectPeerSecurity.isPrivateOrReservedAddress(InetAddress.getByName("2606:2800:220:1:248:1893:25c8:1946")))
    }

    @Test
    fun ssrfRejectsBadSchemesPortsPathsQueriesCredsAndLiteralIps() {
        val badUrls = listOf(
            "ws://app.example.org/redrelay-peer",
            "https://app.example.org/redrelay-peer",
            "wss://app.example.org:8443/redrelay-peer",
            "wss://app.example.org/wrong-path",
            "wss://app.example.org/redrelay-peer?token=secret",
            "wss://user:pass@app.example.org/redrelay-peer",
            "wss://127.0.0.1/redrelay-peer",
            "wss://[::1]/redrelay-peer",
            "wss://localhost/redrelay-peer"
        )
        for (url in badUrls) {
            try {
                DirectPeerSecurity.validateDirectAcceptUrl(url, ::publicDns)
                fail("Expected SSRF rejection for: $url")
            } catch (_: GuardException) {
                // expected
            }
        }

        // Dual-stack where one record is IPv6 loopback must reject
        try {
            DirectPeerSecurity.validateDirectAcceptUrl("wss://evil.example.org/redrelay-peer") {
                arrayOf(InetAddress.getByName("93.184.216.34"), InetAddress.getByName("::1"))
            }
            fail("Expected SSRF rejection for mixed dual-stack DNS")
        } catch (e: GuardException) {
            assertEquals("SSRF_IP_BLOCKED", e.errCode)
        }

        val ok = DirectPeerSecurity.validateDirectAcceptUrl("wss://my-app.onrender.com/redrelay-peer", ::publicDns)
        assertEquals("my-app.onrender.com", ok.hostname)
        assertEquals(443, ok.port)
        assertEquals("/redrelay-peer", ok.path)
    }

    @Test
    fun mobilePeerCapIsClampedToHardMaxAndLowBatteryRejectsGracefully() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val events = mutableListOf<Map<String, Any?>>()
            val lowBatMgr = DirectPeerManager(
                scope = scope,
                nodeIdProvider = { "nd_android_1" },
                auditLogger = null,
                execCommandFn = { _, _, _, _, _ -> mapOf("result" to "OK") },
                execPipelineFn = { _, _, _, _, _, _ -> mapOf("results" to emptyList<Any?>()) },
                batteryProvider = { BatterySnapshot(percentage = 10, charging = false) },
                onPeerEvent = { events.add(it) },
                dnsResolver = ::publicDns,
                configuredMaxPeers = 999 // MUST clamp to OS FD hard cap (200)
            )
            assertEquals(DirectPeerManager.HARD_MAX_PEERS, lowBatMgr.maxPeers)

            val accepted = lowBatMgr.connectPeer(
                mapOf(
                    "peerSessionId" to "dps_lowbat",
                    "acceptUrl" to "wss://my-app.onrender.com/redrelay-peer",
                    "jwt" to "h.p.s",
                    "grant" to mapOf("peerSessionId" to "dps_lowbat", "allowedDbs" to listOf(0), "role" to "readwrite")
                )
            )
            assertFalse(accepted)
            assertEquals(0, lowBatMgr.getActivePeerCount())
            val stats = lowBatMgr.buildDirectPeerStats()
            assertEquals(1L, stats["rejectedLowBattery"])
            assertEquals(10, stats["batteryPct"])
            assertEquals(false, stats["batteryCharging"])
            assertTrue(events.any { it["status"] == "closed" && it["reason"].toString().contains("Battery too low") })
            lowBatMgr.stop()
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun perPeerDbKeyPrefixRoleAndRateLimiterAreStrictlyEnforced() {
        val ctx = PeerSecurityContext(
            peerSessionId = "dps_sec",
            jwt = "h.p.s",
            ownerId = "u1",
            tokenId = "t1",
            logicalNodeId = "nd1",
            activeNodeId = "nd1",
            endpointId = "ep1",
            allowedDbs = listOf(0, 2),
            role = "readwrite",
            keyPrefix = "app:",
            rateLimitPerMin = 60,
            fencingEpoch = 2
        )

        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("GET", "app:u1")) is PeerValidationResult.Ok)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 2, listOf("MGET", "app:a", "app:b")) is PeerValidationResult.Ok)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("MSET", "app:a", "1", "app:b", "2")) is PeerValidationResult.Ok)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("SCAN", "0", "MATCH", "app:*", "COUNT", "50")) is PeerValidationResult.Ok)

        // Disallowed DB
        val badDb = DirectPeerSecurity.validatePeerCommand(ctx, 1, listOf("GET", "app:a"))
        assertTrue(badDb is PeerValidationResult.Rejected && badDb.code == 403)

        // Prefix escapes
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("GET", "app2:a")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("MGET", "app:a", "evil:b")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("MSET", "app:a", "1", "evil:b", "2")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("SCAN", "0", "MATCH", "*")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("LRANGE", "app:list", "0", "-1")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ctx, 0, listOf("FLUSHALL")) is PeerValidationResult.Rejected)

        // Readonly enforcement
        val ro = ctx.copy(role = "readonly")
        assertTrue(DirectPeerSecurity.validatePeerCommand(ro, 0, listOf("GET", "app:a")) is PeerValidationResult.Ok)
        assertTrue(DirectPeerSecurity.validatePeerCommand(ro, 0, listOf("SET", "app:a", "1")) is PeerValidationResult.Rejected)
        assertTrue(DirectPeerSecurity.validatePeerPipeline(ro, 0, listOf(listOf("GET", "app:a"), listOf("DEL", "app:a"))) is PeerValidationResult.Rejected)

        // Token-bucket rate limiter
        val limiter = PeerRateLimiter(60) // capacity = 200
        assertTrue(limiter.allow(200))
        assertFalse(limiter.allow(1))
    }
}
