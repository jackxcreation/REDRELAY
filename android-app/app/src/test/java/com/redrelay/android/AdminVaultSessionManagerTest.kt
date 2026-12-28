package com.redrelay.android

import com.redrelay.android.core.AdminVaultSessionManager
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AdminVaultSessionManagerTest {

    @Test
    fun `keeps vault token strictly in RAM, injects X-Vault-Token header, and auto-locks on background`() {
        var now = 1_000L
        val mgr = AdminVaultSessionManager(clockMs = { now })

        assertFalse(mgr.isUnlocked())
        assertTrue(mgr.authHeaders().isEmpty())
        assertNull(mgr.getValidToken())

        mgr.unlock("rrv_secret_token_abc", now + 60_000L)
        assertTrue(mgr.isUnlocked())
        assertEquals("rrv_secret_token_abc", mgr.getValidToken())
        assertEquals(mapOf("X-Vault-Token" to "rrv_secret_token_abc"), mgr.authHeaders())
        assertEquals(60_000L, mgr.remainingMs())

        // Backgrounding immediately clears RAM token
        mgr.onAppBackgrounded()
        assertFalse(mgr.isUnlocked())
        assertNull(mgr.getValidToken())
        assertTrue(mgr.authHeaders().isEmpty())
        assertEquals(0L, mgr.remainingMs())
    }

    @Test
    fun `auto-expires token when TTL passes`() {
        var now = 5_000L
        val mgr = AdminVaultSessionManager(clockMs = { now })

        mgr.unlock("rrv_ttl_token", now + 10_000L)
        assertTrue(mgr.isUnlocked())

        now = 14_999L
        assertTrue(mgr.isUnlocked())

        now = 15_000L
        assertFalse(mgr.isUnlocked())
        assertNull(mgr.getValidToken())
        assertTrue(mgr.authHeaders().isEmpty())
    }

    @Test(expected = IllegalArgumentException::class)
    fun `rejects already-expired token`() {
        val mgr = AdminVaultSessionManager(clockMs = { 10_000L })
        mgr.unlock("rrv_old", 9_999L)
    }
}
