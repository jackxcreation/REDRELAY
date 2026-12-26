package com.redrelay.android.ui.state

import android.content.Context
import android.content.SharedPreferences
import java.util.concurrent.ConcurrentHashMap

/**
 * Process-wide in-memory UI snapshot cache + lightweight SharedPreferences persistence
 * for confirmed account flags (e.g. emailVerified) so state never flickers across tabs or restarts.
 */
object LiveUiCache {
    private val store = ConcurrentHashMap<String, Any>()
    private val verifiedUsers = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var prefs: SharedPreferences? = null

    fun init(context: Context) {
        if (prefs != null) return
        val p = context.applicationContext.getSharedPreferences("rr_live_ui_cache_v1", Context.MODE_PRIVATE)
        prefs = p
        p.getStringSet("verified_users", emptySet())?.let { verifiedUsers.addAll(it) }
    }

    @Suppress("UNCHECKED_CAST")
    fun <T> get(key: String): T? = store[key] as? T

    fun put(key: String, value: Any?) {
        if (value == null) store.remove(key) else store[key] = value
    }

    fun markEmailVerified(vararg keys: String?) {
        var added = false
        keys.forEach { k ->
            val clean = k?.trim()?.lowercase().orEmpty()
            if (clean.isNotBlank() && verifiedUsers.add(clean)) added = true
        }
        if (added) {
            runCatching { prefs?.edit()?.putStringSet("verified_users", verifiedUsers.toSet())?.apply() }
        }
    }

    fun isEmailVerified(vararg keys: String?): Boolean =
        keys.any { k ->
            val clean = k?.trim()?.lowercase().orEmpty()
            clean.isNotBlank() && verifiedUsers.contains(clean)
        }

    fun clearAll() {
        store.clear()
        verifiedUsers.clear()
        runCatching { prefs?.edit()?.remove("verified_users")?.apply() }
    }
}
