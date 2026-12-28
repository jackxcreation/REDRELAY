package com.redrelay.android.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * RAM-only Founder Admin Vault session manager.
 *
 * Security invariants:
 * - Zero hardcoded secrets or bypass flags in client/APK code.
 * - vaultToken lives strictly in volatile RAM — NEVER persisted to SharedPreferences,
 *   EncryptedSharedPreferences, files, or logs.
 * - Auto-clears on TTL expiry and immediately when the app moves to background (ON_STOP).
 */
class AdminVaultSessionManager(
    private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
    @Volatile
    private var token: String? = null

    @Volatile
    private var expiresAtMs: Long = 0L

    private val _unlocked = MutableStateFlow(false)
    val unlocked: StateFlow<Boolean> = _unlocked.asStateFlow()

    @Synchronized
    fun unlock(vaultToken: String, expiresAtMillis: Long) {
        val cleaned = vaultToken.trim()
        require(cleaned.isNotEmpty()) { "vaultToken must not be blank" }
        require(expiresAtMillis > clockMs()) { "vaultToken is already expired" }
        token = cleaned
        expiresAtMs = expiresAtMillis
        _unlocked.value = true
    }

    @Synchronized
    fun lock() {
        token = null
        expiresAtMs = 0L
        _unlocked.value = false
    }

    /**
     * Triggered automatically from Activity lifecycle ON_STOP so backgrounded
     * apps never hold a live Founder Vault token in memory.
     */
    fun onAppBackgrounded() {
        lock()
    }

    @Synchronized
    fun getValidToken(): String? {
        val t = token ?: return null
        if (clockMs() >= expiresAtMs) {
            lock()
            return null
        }
        return t
    }

    fun isUnlocked(): Boolean = getValidToken() != null

    /**
     * Return X-Vault-Token header map iff currently unlocked & unexpired.
     */
    fun authHeaders(): Map<String, String> {
        val t = getValidToken() ?: return emptyMap()
        return mapOf("X-Vault-Token" to t)
    }

    fun remainingMs(): Long {
        if (getValidToken() == null) return 0L
        return (expiresAtMs - clockMs()).coerceAtLeast(0L)
    }
}
