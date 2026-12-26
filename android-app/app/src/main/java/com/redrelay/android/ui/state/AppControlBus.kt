package com.redrelay.android.ui.state

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Immutable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

@Immutable
data class AdminPushAlert(
    val id: String,
    val title: String,
    val message: String,
    val severity: String = "info",
    val tsMs: Long = System.currentTimeMillis()
)

@Immutable
data class AppControlPolicy(
    val banned: Boolean = false,
    val banReason: String = "",
    val locked: Boolean = false,
    val lockTitle: String = "App Locked",
    val lockReason: String = "",
    val lockUntilIso: String? = null,
    val maintenanceEnabled: Boolean = false,
    val maintenanceMode: String = "banner", // banner | block
    val maintenanceTitle: String = "Scheduled Maintenance",
    val maintenanceMessage: String = "",
    val maintenanceStartsAtIso: String? = null,
    val maintenanceEndsAtIso: String? = null,
    val minAppVersion: String = "1.0.0",
    val latestAppVersion: String = "3.2.7",
    val forceUpdate: Boolean = false,
    val apkUrl: String = "",
    val releaseNotes: String = "",
    val disableLocalEdge: Boolean = false,
    val disableRemoteCli: Boolean = false,
    val disableDbSwitch: Boolean = false,
    val readOnlyMode: Boolean = false,
    val activeAdminAlert: AdminPushAlert? = null
)

/**
 * Singleton reactive bus for Founder Admin remote app control policies,
 * persisted lightweightly so Lock / Ban / Maintenance gates hold across restarts.
 */
object AppControlBus {
    private val _policy = MutableStateFlow(AppControlPolicy())
    val policy: StateFlow<AppControlPolicy> = _policy.asStateFlow()

    private val _wsConnected = MutableStateFlow(false)
    val wsConnected: StateFlow<Boolean> = _wsConnected.asStateFlow()

    @Volatile private var prefs: SharedPreferences? = null
    @Volatile var onManualRecheck: (() -> Unit)? = null

    fun init(context: Context) {
        if (prefs != null) return
        val p = context.applicationContext.getSharedPreferences("rr_app_ctrl_v1", Context.MODE_PRIVATE)
        prefs = p
        _policy.value = AppControlPolicy(
            banned = p.getBoolean("banned", false),
            banReason = p.getString("banReason", "").orEmpty(),
            locked = p.getBoolean("locked", false),
            lockTitle = p.getString("lockTitle", "App Locked").orEmpty().ifBlank { "App Locked" },
            lockReason = p.getString("lockReason", "").orEmpty(),
            lockUntilIso = p.getString("lockUntilIso", null),
            maintenanceEnabled = p.getBoolean("maintEnabled", false),
            maintenanceMode = p.getString("maintMode", "banner").orEmpty(),
            maintenanceTitle = p.getString("maintTitle", "Scheduled Maintenance").orEmpty(),
            maintenanceMessage = p.getString("maintMsg", "").orEmpty(),
            maintenanceStartsAtIso = p.getString("maintStarts", null),
            maintenanceEndsAtIso = p.getString("maintEnds", null),
            minAppVersion = p.getString("minVer", "1.0.0").orEmpty(),
            latestAppVersion = p.getString("latestVer", "3.2.7").orEmpty(),
            forceUpdate = p.getBoolean("forceUpdate", false),
            apkUrl = p.getString("apkUrl", "").orEmpty(),
            disableLocalEdge = p.getBoolean("disEdge", false),
            disableRemoteCli = p.getBoolean("disCli", false),
            disableDbSwitch = p.getBoolean("disDbSw", false),
            readOnlyMode = p.getBoolean("readOnly", false)
        )
    }

    fun setWsConnected(connected: Boolean) {
        _wsConnected.value = connected
    }

    fun applyRemotePolicy(raw: Map<*, *>) {
        val maint = raw["maintenance"] as? Map<*, *>
        val upd = raw["update"] as? Map<*, *>
        val feat = raw["features"] as? Map<*, *>

        val next = _policy.value.copy(
            banned = raw["banned"] == true,
            banReason = raw["banReason"]?.toString().orEmpty(),
            locked = raw["locked"] == true,
            lockTitle = raw["lockTitle"]?.toString()?.ifBlank { "App Locked" } ?: "App Locked",
            lockReason = raw["lockReason"]?.toString().orEmpty(),
            lockUntilIso = raw["lockUntil"]?.toString()?.takeIf { it.isNotBlank() && it != "null" },
            maintenanceEnabled = maint?.get("enabled") == true,
            maintenanceMode = maint?.get("mode")?.toString() ?: "banner",
            maintenanceTitle = maint?.get("title")?.toString()?.ifBlank { "Scheduled Maintenance" } ?: "Scheduled Maintenance",
            maintenanceMessage = maint?.get("message")?.toString().orEmpty(),
            maintenanceStartsAtIso = maint?.get("startsAt")?.toString()?.takeIf { it.isNotBlank() && it != "null" },
            maintenanceEndsAtIso = maint?.get("endsAt")?.toString()?.takeIf { it.isNotBlank() && it != "null" },
            minAppVersion = upd?.get("minVersion")?.toString() ?: _policy.value.minAppVersion,
            latestAppVersion = upd?.get("latestVersion")?.toString() ?: _policy.value.latestAppVersion,
            forceUpdate = upd?.get("forceUpdate") == true,
            apkUrl = upd?.get("apkUrl")?.toString().orEmpty(),
            releaseNotes = upd?.get("releaseNotes")?.toString().orEmpty(),
            disableLocalEdge = feat?.get("disableLocalEdge") == true,
            disableRemoteCli = feat?.get("disableRemoteCli") == true,
            disableDbSwitch = feat?.get("disableDbSwitch") == true,
            readOnlyMode = feat?.get("readOnlyMode") == true
        )
        _policy.value = next
        runCatching {
            prefs?.edit()
                ?.putBoolean("banned", next.banned)
                ?.putString("banReason", next.banReason)
                ?.putBoolean("locked", next.locked)
                ?.putString("lockTitle", next.lockTitle)
                ?.putString("lockReason", next.lockReason)
                ?.putString("lockUntilIso", next.lockUntilIso)
                ?.putBoolean("maintEnabled", next.maintenanceEnabled)
                ?.putString("maintMode", next.maintenanceMode)
                ?.putString("maintTitle", next.maintenanceTitle)
                ?.putString("maintMsg", next.maintenanceMessage)
                ?.putString("maintStarts", next.maintenanceStartsAtIso)
                ?.putString("maintEnds", next.maintenanceEndsAtIso)
                ?.putString("minVer", next.minAppVersion)
                ?.putString("latestVer", next.latestAppVersion)
                ?.putBoolean("forceUpdate", next.forceUpdate)
                ?.putString("apkUrl", next.apkUrl)
                ?.putBoolean("disEdge", next.disableLocalEdge)
                ?.putBoolean("disCli", next.disableRemoteCli)
                ?.putBoolean("disDbSw", next.disableDbSwitch)
                ?.putBoolean("readOnly", next.readOnlyMode)
                ?.apply()
        }
    }

    fun showAdminAlert(title: String, message: String, severity: String = "info") {
        _policy.update {
            it.copy(
                activeAdminAlert = AdminPushAlert(
                    id = "adm_${System.currentTimeMillis()}",
                    title = title.ifBlank { "RedRelay Notice" },
                    message = message,
                    severity = severity
                )
            )
        }
    }

    fun dismissAdminAlert() {
        _policy.update { it.copy(activeAdminAlert = null) }
    }

    fun clearSessionGates() {
        _wsConnected.value = false
        _policy.update { it.copy(activeAdminAlert = null) }
    }

    fun isVersionBelow(currentVer: String, minVer: String): Boolean {
        fun parse(v: String) = v.trim().removePrefix("v").split(".").mapNotNull { it.takeWhile { c -> c.isDigit() }.toIntOrNull() }
        val a = parse(currentVer)
        val b = parse(minVer)
        val n = maxOf(a.size, b.size)
        for (i in 0 until n) {
            val av = a.getOrElse(i) { 0 }
            val bv = b.getOrElse(i) { 0 }
            if (av != bv) return av < bv
        }
        return false
    }
}
