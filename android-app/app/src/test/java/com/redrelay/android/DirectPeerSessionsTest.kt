package com.redrelay.android

import com.redrelay.android.network.DirectPeerManager
import com.redrelay.android.ui.design.formatConnectedDuration
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DirectPeerSessionsTest {

    private fun newManager(events: MutableList<Map<String, Any?>>): DirectPeerManager {
        return DirectPeerManager(
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
            nodeIdProvider = { "nd_android_1" },
            auditLogger = null,
            execCommandFn = { _, _, _, _, _ -> mapOf("result" to "OK") },
            execPipelineFn = { _, _, _, _, _, _ -> mapOf("results" to emptyList<Any>()) },
            onPeerEvent = { ev -> events.add(ev) }
        )
    }

    @Test
    fun `tracks sessions in StateFlow and emits direct_peer_sessions on add and local kick`() {
        val events = mutableListOf<Map<String, Any?>>()
        val mgr = newManager(events)

        assertTrue(mgr.sessions.value.isEmpty())

        mgr.registerTestSession("dps_1", "Shop API", "tok_a", "shop.onrender.com", listOf(0, 1))
        mgr.registerTestSession("dps_2", "Orders Worker", "tok_b", "orders.onrender.com", listOf(0))

        assertEquals(2, mgr.sessions.value.size)
        val frame = mgr.buildDirectPeerSessionsFrame()
        assertEquals("direct_peer_sessions", frame["type"])
        assertEquals("nd_android_1", frame["nodeId"])
        assertEquals(2, (frame["sessions"] as List<*>).size)

        assertTrue(mgr.kickSession("dps_1", "Kicked from Android UI"))
        assertFalse(mgr.kickSession("dps_missing"))
        assertEquals(1, mgr.sessions.value.size)
        assertEquals("dps_2", mgr.sessions.value.first().sessionId)

        val sessionEvents = events.filter { it["type"] == "direct_peer_sessions" }
        assertTrue(sessionEvents.isNotEmpty())
        assertEquals(1, (sessionEvents.last()["sessions"] as List<*>).size)
    }

    @Test
    fun `revokeByTokenId closes only matching sessions`() {
        val events = mutableListOf<Map<String, Any?>>()
        val mgr = newManager(events)

        mgr.registerTestSession("dps_1", "App A1", "tok_a", "a1.example.com")
        mgr.registerTestSession("dps_2", "App B", "tok_b", "b.example.com")
        mgr.registerTestSession("dps_3", "App A2", "tok_a", "a2.example.com")

        val revoked = mgr.revokeByTokenId("tok_a", "Token revoked")
        assertEquals(2, revoked)
        assertEquals(1, mgr.sessions.value.size)
        assertEquals("dps_2", mgr.sessions.value.first().sessionId)
    }

    @Test
    fun `formats connected duration cleanly`() {
        assertEquals("0s", formatConnectedDuration(10_000L, 10_000L))
        assertEquals("42s", formatConnectedDuration(0L, 42_000L))
        assertEquals("2m 5s", formatConnectedDuration(0L, 125_000L))
        assertEquals("1h 1m", formatConnectedDuration(0L, 3_665_000L))
    }
}
