package com.redrelay.android.core

import android.content.Context
import android.os.Build
import android.provider.Settings
import java.security.MessageDigest
import java.util.Locale

/**
 * Generates a stable, privacy-preserving 64-char lowercase hex SHA-256 device
 * fingerprint that survives app uninstall/reinstall (same signing key).
 *
 * Raw Settings.Secure.ANDROID_ID is NEVER logged or transmitted off-device.
 */
object DeviceFingerprint {
    const val FP_PREFIX = "redrelay-fp-v1:android"

    @Volatile
    private var cached: String? = null

    /**
     * Compute SHA-256("redrelay-fp-v1:android:" + rawId) as 64-char lowercase hex.
     * Pure JVM function so it can be unit-tested offline without Robolectric.
     */
    fun computeFingerprint(rawId: String): String {
        val cleaned = rawId.trim()
        require(cleaned.isNotEmpty()) { "rawId is required to compute device fingerprint" }
        val input = "$FP_PREFIX:$cleaned".toByteArray(Charsets.UTF_8)
        val digest = MessageDigest.getInstance("SHA-256").digest(input)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xff
            sb.append(HEX_CHARS[v ushr 4])
            sb.append(HEX_CHARS[v and 0x0f])
        }
        return sb.toString()
    }

    /**
     * Combine ANDROID_ID (if available) with manufacturer/model into the raw
     * input before hashing. Kept strictly in memory.
     */
    internal fun buildRawId(androidId: String?, manufacturer: String?, model: String?): String {
        val idPart = androidId?.trim().orEmpty().ifEmpty { "unknown" }
        val mfg = manufacturer?.trim().orEmpty().lowercase(Locale.US).ifEmpty { "unknown" }
        val mdl = model?.trim().orEmpty().lowercase(Locale.US).ifEmpty { "unknown" }
        return "$idPart:$mfg:$mdl"
    }

    /**
     * Return the cached 64-char SHA-256 device fingerprint for this Android device.
     */
    fun get(context: Context): String {
        cached?.let { return it }
        synchronized(this) {
            cached?.let { return it }
            val androidId = try {
                Settings.Secure.getString(context.applicationContext.contentResolver, Settings.Secure.ANDROID_ID)
            } catch (_: Exception) {
                null
            }
            val rawId = buildRawId(androidId, Build.MANUFACTURER, Build.MODEL)
            val fp = computeFingerprint(rawId)
            cached = fp
            return fp
        }
    }

    private const val HEX_CHARS = "0123456789abcdef"
}
