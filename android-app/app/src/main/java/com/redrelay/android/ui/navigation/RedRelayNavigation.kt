package com.redrelay.android.ui.navigation

import android.net.Uri

enum class PrimaryTab(val label: String) {
    OVERVIEW("Overview"),
    FLEET("Fleet"),
    LOCAL_NODE("Local"),
    REDIS("Redis"),
    MORE("More")
}

sealed class AuthRoute {
    data object Welcome : AuthRoute()
    data object Login : AuthRoute()
    data object Signup : AuthRoute()
    data object ForgotPassword : AuthRoute()
}

sealed class MoreRoute(val id: String, val title: String) {
    data object HubMenu : MoreRoute("hub_menu", "More Directory")
    data object ActivityLogs : MoreRoute("activity_logs", "Activity & Logs")
    data object Performance : MoreRoute("performance", "Performance & Latency")
    data object Reliability : MoreRoute("reliability", "Alerts & Reliability")
    data object Backups : MoreRoute("backups", "Backup & Vault")
    data object TokensAndApps : MoreRoute("tokens_apps", "Databases, Tokens & Apps")
    data object DbLiveSwitch : MoreRoute("db_live_switch", "DBs & Live Switch")
    data class Integrations(val initialTab: String = "render") : MoreRoute("integrations", "GitHub & Render Cloud")
    data object AccountSecurity : MoreRoute("account_security", "Account & Security")
    data object Permissions : MoreRoute("permissions", "Android Permission Center")
    data object Diagnostics : MoreRoute("diagnostics", "Hardware & Battery Diagnostics")
    data object Support : MoreRoute("support", "Support & Guides")
    data object GuidesAndStatus : MoreRoute("guides_status", "Setup Guides & Status")
    data object Settings : MoreRoute("settings", "Settings & Privacy")
    data class LegacyWebFallback(val url: String, val pageTitle: String = "Web Compatibility") : MoreRoute("web_compat", pageTitle)
}

data class DeepLinkTarget(
    val tab: PrimaryTab,
    val moreRoute: MoreRoute? = null,
    val nodeId: String? = null,
    val pairCode: String? = null,
    val oauthSession: String? = null,
    val oauthError: String? = null
)

fun parseRedRelayDeepLink(uri: Uri?): DeepLinkTarget? =
    uri?.let { parseRedRelayDeepLinkString(it.toString()) }

private val DEEP_LINK_ID_REGEX = Regex("^[A-Za-z0-9._-]{1,128}$")
private val PAIR_CODE_REGEX = Regex("^[A-Za-z0-9-]{4,32}$")

fun parseRedRelayDeepLinkString(rawUrl: String?): DeepLinkTarget? {
    if (rawUrl.isNullOrBlank() || rawUrl.length > 512) return null
    val parsed = runCatching { java.net.URI(rawUrl.trim()) }.getOrNull() ?: return null
    if (!parsed.scheme.equals("redrelay", ignoreCase = true)) return null
    // Any app/website can fire redrelay:// links: only allow-listed hosts
    // resolve, ids/codes are charset+length capped, and a pair code is
    // never auto-approved (MainActivity asks the signed-in user first).
    if (!parsed.rawUserInfo.isNullOrBlank()) return null
    val host = parsed.host?.lowercase().orEmpty()
    val seg = parsed.path?.trim('/')?.split('/')?.firstOrNull()
        ?.takeIf { DEEP_LINK_ID_REGEX.matches(it) }
    val pairCode = parsed.query
        ?.split('&')
        ?.firstOrNull { it.startsWith("code=") }
        ?.substringAfter("code=")
        ?.let { runCatching { java.net.URLDecoder.decode(it, "UTF-8") }.getOrNull() }
        ?.takeIf { PAIR_CODE_REGEX.matches(it) }

    return when (host) {
        "overview" -> DeepLinkTarget(PrimaryTab.OVERVIEW)
        "fleet" -> DeepLinkTarget(PrimaryTab.FLEET, nodeId = seg)
        "local" -> DeepLinkTarget(PrimaryTab.LOCAL_NODE)
        "redis" -> DeepLinkTarget(PrimaryTab.REDIS)
        "permissions" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Permissions)
        "diagnostics" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Diagnostics)
        "backups" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Backups)
        "alerts" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Reliability)
        "logs" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.ActivityLogs)
        "dbs" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.DbLiveSwitch)
        "render" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Integrations("render"))
        "github" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Integrations("github"))
        "support" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Support)
        "guides" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.GuidesAndStatus)
        "settings" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Settings)
        "security" -> DeepLinkTarget(PrimaryTab.MORE, MoreRoute.AccountSecurity)
        "pair" -> DeepLinkTarget(PrimaryTab.LOCAL_NODE, pairCode = pairCode)
        "oauth" -> if (seg.equals("supabase", ignoreCase = true)) {
            val qParams = parsed.query?.split('&')?.associate { kv ->
                val k = kv.substringBefore('=')
                val v = runCatching { java.net.URLDecoder.decode(kv.substringAfter('=', ""), "UTF-8") }.getOrDefault("")
                k to v
            }.orEmpty()
            val sess = qParams["session"]?.takeIf { it.matches(Regex("^[A-Za-z0-9._-]{8,128}$")) }
            val err = qParams["error"]?.take(200)
            DeepLinkTarget(PrimaryTab.MORE, MoreRoute.Backups, oauthSession = sess, oauthError = err)
        } else null
        else -> null
    }
}
