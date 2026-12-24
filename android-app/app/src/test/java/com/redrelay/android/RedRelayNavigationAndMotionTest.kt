package com.redrelay.android

import com.redrelay.android.ui.PermissionHelper
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.navigation.MoreRoute
import com.redrelay.android.ui.navigation.PrimaryTab
import com.redrelay.android.ui.navigation.parseRedRelayDeepLinkString
import com.redrelay.android.ui.screens.formatRelativeTimestamp
import com.redrelay.android.ui.screens.parseHumanMemoryBytes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RedRelayNavigationAndMotionTest {

    @Test
    fun deepLinkParserResolvesPrimaryMoreNodeAndPairRoutes() {
        assertEquals(PrimaryTab.OVERVIEW, parseRedRelayDeepLinkString("redrelay://overview")?.tab)
        val fleetNode = parseRedRelayDeepLinkString("redrelay://fleet/node_abc123")
        assertEquals(PrimaryTab.FLEET, fleetNode?.tab)
        assertEquals("node_abc123", fleetNode?.nodeId)

        val perms = parseRedRelayDeepLinkString("redrelay://permissions")
        assertEquals(PrimaryTab.MORE, perms?.tab)
        assertEquals(MoreRoute.Permissions, perms?.moreRoute)

        val diag = parseRedRelayDeepLinkString("redrelay://diagnostics")
        assertEquals(PrimaryTab.MORE, diag?.tab)
        assertEquals(MoreRoute.Diagnostics, diag?.moreRoute)

        val dbs = parseRedRelayDeepLinkString("redrelay://dbs")
        assertEquals(PrimaryTab.MORE, dbs?.tab)
        assertEquals(MoreRoute.DbLiveSwitch, dbs?.moreRoute)

        val render = parseRedRelayDeepLinkString("redrelay://render")
        assertEquals(PrimaryTab.MORE, render?.tab)
        assertEquals(MoreRoute.Integrations("render"), render?.moreRoute)

        val github = parseRedRelayDeepLinkString("redrelay://github")
        assertEquals(PrimaryTab.MORE, github?.tab)
        assertEquals(MoreRoute.Integrations("github"), github?.moreRoute)

        val pair = parseRedRelayDeepLinkString("redrelay://pair?code=839201")
        assertEquals(PrimaryTab.LOCAL_NODE, pair?.tab)
        assertEquals("839201", pair?.pairCode)

        assertNull(parseRedRelayDeepLinkString("https://redrelay.onrender.com/overview"))
        assertNull(parseRedRelayDeepLinkString("redrelay://unknown_dest"))
    }

    @Test
    fun notificationPermissionHelperNeverBundlesLocationPermissions() {
        val perms = PermissionHelper.notificationPermissionIfNeeded().toList()
        assertFalse(perms.contains("android.permission.ACCESS_FINE_LOCATION"))
        assertFalse(perms.contains("android.permission.ACCESS_COARSE_LOCATION"))
        assertFalse(perms.contains("android.permission.ACCESS_BACKGROUND_LOCATION"))
    }

    @Test
    fun motionTokensRespectSpecRanges() {
        assertTrue(RrMotionTokens.PressDurationMs in 100..150)
        assertTrue(RrMotionTokens.IconStateMs in 140..200)
        assertTrue(RrMotionTokens.ScreenTransitionMs in 200..280)
        assertTrue(RrMotionTokens.ExpandCollapseMs in 220..300)
        assertTrue(RrMotionTokens.BottomSheetMs in 260..360)
        assertTrue(RrMotionTokens.RevealMs in 350..500)
    }

    @Test
    fun memoryRatioAndRelativeTimestampFormattingMatchUiContracts() {
        assertEquals(0.0, parseHumanMemoryBytes("0B"), 0.01)
        assertEquals(1024.0 * 1024.0, parseHumanMemoryBytes("1M"), 0.01)
        assertEquals(0.0, parseHumanMemoryBytes("Unavailable"), 0.01)

        val now = 1_766_593_492_000L
        assertEquals("Just now", formatRelativeTimestamp("2025-12-24T16:24:50Z", now))
        assertEquals("12s ago", formatRelativeTimestamp("2025-12-24T16:24:40Z", now))
        assertEquals("2m ago", formatRelativeTimestamp("2025-12-24T16:22:52Z", now))
        assertEquals("--", formatRelativeTimestamp(null, now))
    }
}
