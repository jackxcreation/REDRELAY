package com.redrelay.android

import com.redrelay.android.ui.design.RRConnectionState
import com.redrelay.android.ui.design.formatGaugeBackendLabel
import com.redrelay.android.ui.screens.formatThermalStatusLabel
import com.redrelay.android.ui.screens.formatUptimeDuration
import com.redrelay.android.ui.screens.resolveUplinkDisplayState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class LocalNodeUiStateTest {

    @Test
    fun formatGaugeBackendLabelNeverTruncatesStoppedToStoppe() {
        val stopped = formatGaugeBackendLabel(running = false, backendLabel = "stopped")
        assertEquals("OFFLINE", stopped)
        assertFalse(stopped.contains("STOPPE"))

        assertEquals("KOTLIN", formatGaugeBackendLabel(running = true, backendLabel = "kotlin_embedded"))
        assertEquals("NATIVE C", formatGaugeBackendLabel(running = true, backendLabel = "native_c"))
        assertEquals("ACTIVE", formatGaugeBackendLabel(running = true, backendLabel = "stopped"))
    }

    @Test
    fun formatThermalStatusLabelReplacesRawNoneWithHumanFriendlyLabel() {
        assertEquals("Normal", formatThermalStatusLabel("NONE"))
        assertEquals("Normal", formatThermalStatusLabel(null))
        assertEquals("Normal", formatThermalStatusLabel(""))
        assertEquals("Warm", formatThermalStatusLabel("LIGHT"))
        assertEquals("Moderate", formatThermalStatusLabel("MODERATE"))
        assertEquals("Hot", formatThermalStatusLabel("SEVERE"))
        assertEquals("Critical", formatThermalStatusLabel("CRITICAL"))
    }

    @Test
    fun resolveUplinkDisplayStateShowsPausedInsteadOfReconnectingWhenNodeStopped() {
        assertEquals(
            RRConnectionState.DISCONNECTED to "PAUSED",
            resolveUplinkDisplayState(edgeRunning = false, linked = true, uplinkConnected = false)
        )
        assertEquals(
            RRConnectionState.RECONNECTING to "CONNECTING",
            resolveUplinkDisplayState(edgeRunning = true, linked = true, uplinkConnected = false)
        )
        assertEquals(
            RRConnectionState.CONNECTED to "WSS LIVE",
            resolveUplinkDisplayState(edgeRunning = true, linked = true, uplinkConnected = true)
        )
        assertEquals(
            RRConnectionState.DISCONNECTED to "UNLINKED",
            resolveUplinkDisplayState(edgeRunning = false, linked = false, uplinkConnected = false)
        )
    }

    @Test
    fun formatUptimeDurationFormatsSecondsMinutesAndHoursCleanly() {
        val now = 1_000_000_000L
        assertEquals("--", formatUptimeDuration(now - 5_000L, running = false, nowMs = now))
        assertEquals("--", formatUptimeDuration(0L, running = true, nowMs = now))
        assertEquals("45s", formatUptimeDuration(now - 45_000L, running = true, nowMs = now))
        assertEquals("5m 12s", formatUptimeDuration(now - 312_000L, running = true, nowMs = now))
        assertEquals("2h 15m", formatUptimeDuration(now - ((2 * 3600L + 15 * 60L) * 1000L), running = true, nowMs = now))
    }
}
