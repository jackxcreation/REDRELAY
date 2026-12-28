package com.redrelay.android.core

import android.app.Activity
import android.app.LocaleManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.LocaleList
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

data class SupportedLanguage(
    val code: String,
    val nativeName: String,
    val isRtl: Boolean = false
)

data class TimezoneOption(
    val id: String,
    val label: String
)

/**
 * Global 14-language live locale & timezone formatting helper.
 *
 * Persists user preference in SharedPreferences and applies locale immediately
 * without requiring OS-level language changes (no AppCompatActivity needed).
 */
object LocaleAndTimeHelper {
    private const val PREFS_NAME = "redrelay_i18n_prefs"
    private const val KEY_LANG = "language_code"
    private const val KEY_TZ = "timezone_id"

    val SUPPORTED_LANGUAGES: List<SupportedLanguage> = listOf(
        SupportedLanguage("en", "English"),
        SupportedLanguage("hi", "हिन्दी"),
        SupportedLanguage("es", "Español"),
        SupportedLanguage("fr", "Français"),
        SupportedLanguage("de", "Deutsch"),
        SupportedLanguage("pt", "Português"),
        SupportedLanguage("ar", "العربية", isRtl = true),
        SupportedLanguage("ja", "日本語"),
        SupportedLanguage("ko", "한국어"),
        SupportedLanguage("zh", "简体中文"),
        SupportedLanguage("ru", "Русский"),
        SupportedLanguage("id", "Bahasa Indonesia"),
        SupportedLanguage("tr", "Türkçe"),
        SupportedLanguage("sw", "Kiswahili")
    )

    private val SUPPORTED_CODES = SUPPORTED_LANGUAGES.map { it.code }.toSet()

    fun getSavedLanguage(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val saved = prefs.getString(KEY_LANG, null)?.lowercase(Locale.ROOT)?.substringBefore("-")
        if (saved != null && saved in SUPPORTED_CODES) return saved
        val sys = Locale.getDefault().language.lowercase(Locale.ROOT).substringBefore("-")
        return if (sys in SUPPORTED_CODES) sys else "en"
    }

    fun getSavedTimezone(context: Context): String {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getString(KEY_TZ, "auto")?.takeIf { it.isNotBlank() } ?: "auto"
    }

    fun setLanguage(context: Context, code: String, recreateActivity: Boolean = true) {
        val clean = code.trim().lowercase(Locale.ROOT).substringBefore("-")
        val valid = if (clean in SUPPORTED_CODES) clean else "en"
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_LANG, valid)
            .apply()

        val locale = Locale.forLanguageTag(valid)
        Locale.setDefault(locale)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching {
                val lm = context.getSystemService(LocaleManager::class.java)
                lm?.applicationLocales = LocaleList.forLanguageTags(valid)
            }
        }
        if (recreateActivity && context is Activity) {
            context.recreate()
        }
    }

    fun setTimezone(context: Context, tzId: String) {
        val clean = tzId.trim()
        val valid = if (clean.equals("auto", ignoreCase = true) || clean.isEmpty()) {
            "auto"
        } else {
            runCatching { ZoneId.of(clean); clean }.getOrDefault("auto")
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_TZ, valid)
            .apply()
    }

    fun wrapContext(base: Context): Context {
        val code = getSavedLanguage(base)
        val locale = Locale.forLanguageTag(code)
        Locale.setDefault(locale)
        val config = Configuration(base.resources.configuration)
        config.setLocale(locale)
        config.setLayoutDirection(locale)
        return base.createConfigurationContext(config)
    }

    fun effectiveZoneId(tzId: String = "auto"): ZoneId {
        if (tzId.isBlank() || tzId.equals("auto", ignoreCase = true)) {
            return ZoneId.systemDefault()
        }
        return runCatching { ZoneId.of(tzId) }.getOrDefault(ZoneId.systemDefault())
    }

    fun formatTimestamp(epochMs: Long, tzId: String = "auto", localeCode: String = "en"): String {
        if (epochMs <= 0L) return "—"
        return runCatching {
            val zone = effectiveZoneId(tzId)
            val locale = Locale.forLanguageTag(if (localeCode in SUPPORTED_CODES) localeCode else "en")
            val fmt = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
                .withLocale(locale)
                .withZone(zone)
            fmt.format(Instant.ofEpochMilli(epochMs))
        }.getOrDefault("—")
    }

    fun formatRelativeTime(epochMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        val diffSec = ((nowMs - epochMs) / 1000L).coerceAtLeast(0L)
        return when {
            diffSec < 60 -> "just now"
            diffSec < 3600 -> "${diffSec / 60}m ago"
            diffSec < 86400 -> "${diffSec / 3600}h ago"
            else -> "${diffSec / 86400}d ago"
        }
    }

    fun formatNumber(value: Number, localeCode: String = "en"): String {
        return runCatching {
            val locale = Locale.forLanguageTag(if (localeCode in SUPPORTED_CODES) localeCode else "en")
            NumberFormat.getNumberInstance(locale).format(value)
        }.getOrDefault(value.toString())
    }

    fun formatBytes(bytes: Long, localeCode: String = "en"): String {
        if (bytes <= 0L) return "0 B"
        val locale = Locale.forLanguageTag(if (localeCode in SUPPORTED_CODES) localeCode else "en")
        return when {
            bytes >= 1_073_741_824L -> String.format(locale, "%.2f GB", bytes / 1_073_741_824.0)
            bytes >= 1_048_576L -> String.format(locale, "%.1f MB", bytes / 1_048_576.0)
            bytes >= 1_024L -> String.format(locale, "%.1f KB", bytes / 1_024.0)
            else -> "${formatNumber(bytes, localeCode)} B"
        }
    }

    fun listTimezones(autoLabel: String = "Auto-Detect"): List<TimezoneOption> {
        val now = Instant.now()
        val sys = ZoneId.systemDefault()
        val sysOff = sys.rules.getOffset(now).id.replace("Z", "+00:00")
        val common = listOf(
            "UTC", "America/New_York", "America/Chicago", "America/Los_Angeles",
            "America/Sao_Paulo", "Europe/London", "Europe/Paris", "Europe/Berlin",
            "Europe/Istanbul", "Europe/Moscow", "Africa/Lagos", "Africa/Johannesburg",
            "Africa/Nairobi", "Africa/Cairo", "Asia/Dubai", "Asia/Kolkata",
            "Asia/Singapore", "Asia/Jakarta", "Asia/Shanghai", "Asia/Seoul",
            "Asia/Tokyo", "Australia/Sydney"
        )
        val out = mutableListOf(TimezoneOption("auto", "$autoLabel (${sys.id} UTC$sysOff)"))
        val ordered = (listOf(sys.id) + common).distinct()
        for (id in ordered) {
            val z = runCatching { ZoneId.of(id) }.getOrNull() ?: continue
            val off = z.rules.getOffset(now).id.replace("Z", "+00:00")
            out.add(TimezoneOption(id, "$id (UTC$off)"))
        }
        return out
    }
}
