package com.redrelay.android.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import com.redrelay.android.core.ConfigManager
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

enum class PermissionCategory {
    CONNECTIVITY,
    BACKGROUND_RUNTIME,
    HARDWARE_TELEMETRY,
    PRIVACY_LOCATION,
    BATTERY_AND_OEM
}

enum class PermissionGrantState {
    GRANTED,
    DENIED_OPTIONAL,
    DENIED_ESSENTIAL_FOR_EDGE,
    RESTRICTED_BY_SYSTEM,
    UNAVAILABLE_ON_DEVICE
}

data class GranularPermissionItem(
    val id: String,
    val title: String,
    val manifestPermission: String?,
    val category: PermissionCategory,
    val state: PermissionGrantState,
    val statusText: String,
    val importanceLabel: String,
    val purpose: String,
    val dependentFeature: String,
    val recoveryHint: String,
    val canRequestRuntimeDialog: Boolean = false
)

data class PermissionStatusSnapshot(
    val notificationsGranted: Boolean,
    val phoneStateGranted: Boolean,
    val coarseLocationGranted: Boolean,
    val fineLocationGranted: Boolean,
    val backgroundLocationGranted: Boolean,
    val batteryUnrestricted: Boolean,
    val powerSaveActive: Boolean,
    val oemAutoStartAvailable: Boolean,
    val oemManufacturer: String,
    val androidSdk: Int,
    val checkedAtDisplay: String,
    val items: List<GranularPermissionItem>
) {
    val essentialEdgeMissingCount: Int
        get() = items.count { it.state == PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE }
    val batteryNeedsAttention: Boolean
        get() = !batteryUnrestricted
    val readinessSummary: String
        get() = when {
            essentialEdgeMissingCount == 0 && batteryUnrestricted -> "Ready for Edge Node (OS Best-Effort)"
            essentialEdgeMissingCount == 0 -> "Core Ready (Battery Optimized)"
            else -> "$essentialEdgeMissingCount Edge item(s) need attention"
        }
}

object PermissionHelper {

    private val timeFmt = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())

    fun checkAll(context: Context, operatingMode: String = ConfigManager.MODE_EDGE_AND_CONTROLLER): PermissionStatusSnapshot {
        val isEdgeMode = operatingMode != ConfigManager.MODE_CONTROLLER_ONLY
        val internetGranted = hasPerm(context, Manifest.permission.INTERNET)
        val netStateGranted = hasPerm(context, Manifest.permission.ACCESS_NETWORK_STATE)
        val wifiStateGranted = hasPerm(context, Manifest.permission.ACCESS_WIFI_STATE)

        val notif = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            hasPerm(context, Manifest.permission.POST_NOTIFICATIONS)
        } else true
        val phone = hasPerm(context, Manifest.permission.READ_PHONE_STATE)
        val coarse = hasPerm(context, Manifest.permission.ACCESS_COARSE_LOCATION)
        val fine = hasPerm(context, Manifest.permission.ACCESS_FINE_LOCATION)
        val bgLoc = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            hasPerm(context, Manifest.permission.ACCESS_BACKGROUND_LOCATION)
        } else fine

        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val batOptIgnored = pm?.isIgnoringBatteryOptimizations(context.packageName) == true
        val powerSave = pm?.isPowerSaveMode == true
        val oemIntent = findOemAutoStartIntent(context)
        val manufacturer = Build.MANUFACTURER?.trim()?.replaceFirstChar { it.uppercase() } ?: "Android"

        val items = listOf(
            // Category A — Core Connectivity
            GranularPermissionItem(
                id = "internet",
                title = "Network & Hub Relay Access",
                manifestPermission = Manifest.permission.INTERNET,
                category = PermissionCategory.CONNECTIVITY,
                state = if (internetGranted && netStateGranted && wifiStateGranted) PermissionGrantState.GRANTED else PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE,
                statusText = if (internetGranted && netStateGranted) "Active (Install-time)" else "Unavailable",
                importanceLabel = "Essential",
                purpose = "Maintains TLS WebSocket uplink to Central Hub and runs the local RESP2 socket server. GPS is never required for Wi-Fi, 4G, 5G, or Redis connectivity.",
                dependentFeature = "Overview, Fleet, Redis Studio & Hub Uplink",
                recoveryHint = "Automatically granted by Android on installation."
            ),
            // Category B — Background Runtime
            GranularPermissionItem(
                id = "notifications",
                title = "Edge Node Foreground Notification",
                manifestPermission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) Manifest.permission.POST_NOTIFICATIONS else null,
                category = PermissionCategory.BACKGROUND_RUNTIME,
                state = when {
                    notif -> PermissionGrantState.GRANTED
                    isEdgeMode -> PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE
                    else -> PermissionGrantState.DENIED_OPTIONAL
                },
                statusText = when {
                    notif -> "Allowed"
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU -> "Allowed (Android < 13)"
                    else -> "Not Enabled"
                },
                importanceLabel = if (isEdgeMode) "Recommended for Edge" else "Optional (Controller)",
                purpose = "Shows persistent live status, temperature, and quick Stop control while the local Redis foreground service runs.",
                dependentFeature = "Local Edge Node Daemon & Boot Resume Alerts",
                recoveryHint = "If declined twice, enable Notifications in Android App Settings.",
                canRequestRuntimeDialog = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !notif
            ),
            GranularPermissionItem(
                id = "fgs_datasync",
                title = "Edge Node Background Service (Special Use)",
                manifestPermission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) Manifest.permission.FOREGROUND_SERVICE_SPECIAL_USE else null,
                category = PermissionCategory.BACKGROUND_RUNTIME,
                state = if (batOptIgnored && notif) PermissionGrantState.GRANTED else PermissionGrantState.RESTRICTED_BY_SYSTEM,
                statusText = if (batOptIgnored) "Continuous Special-Use Mode" else "Optimize Exempt Recommended",
                importanceLabel = "Core Edge Host",
                purpose = "Runs the local RESP2 Redis server and persistent Hub WebSocket tunnel under Android Special-Use foreground service without 6h dataSync auto-termination.",
                dependentFeature = "Continuous Local Edge Node Runtime",
                recoveryHint = "Keep Battery Usage set to Unrestricted and Notifications allowed so OEM power savers do not sleep the daemon."
            ),
            // Category C — Hardware Telemetry
            GranularPermissionItem(
                id = "phone_state",
                title = "Cellular Radio Generation",
                manifestPermission = Manifest.permission.READ_PHONE_STATE,
                category = PermissionCategory.HARDWARE_TELEMETRY,
                state = if (phone) PermissionGrantState.GRANTED else PermissionGrantState.DENIED_OPTIONAL,
                statusText = if (phone) "Granted" else "Optional (Not Granted)",
                importanceLabel = "Best-Effort Telemetry",
                purpose = "Reads carrier network type (5G NR / 4G LTE / 3G) for node diagnostics. Carrier name, throughput counters, battery, and CPU sensors work even if declined.",
                dependentFeature = "Hardware Diagnostics & Cellular Radio Telemetry",
                recoveryHint = "Only needed if you want exact 5G/4G generation tags.",
                canRequestRuntimeDialog = !phone
            ),
            // Category D — Optional Privacy Features
            GranularPermissionItem(
                id = "fine_location",
                title = "Optional Location & Wi-Fi SSID Telemetry",
                manifestPermission = Manifest.permission.ACCESS_FINE_LOCATION,
                category = PermissionCategory.PRIVACY_LOCATION,
                state = if (fine) PermissionGrantState.GRANTED else PermissionGrantState.DENIED_OPTIONAL,
                statusText = when {
                    fine -> "Granted (Precise)"
                    coarse -> "Approximate Only"
                    else -> "Off (Privacy Default)"
                },
                importanceLabel = "Strictly Opt-In",
                purpose = "Used only when you explicitly enable Share GPS Location or Detailed Wi-Fi SSID telemetry. Kept OFF by default and never required to run Redis.",
                dependentFeature = "Opt-in Node GPS Coordinates & Wi-Fi SSID Tagging",
                recoveryHint = "Enable only if tracking mobile hardware location.",
                canRequestRuntimeDialog = !fine
            ),
            GranularPermissionItem(
                id = "bg_location",
                title = "Background Location (Always Allow)",
                manifestPermission = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) Manifest.permission.ACCESS_BACKGROUND_LOCATION else null,
                category = PermissionCategory.PRIVACY_LOCATION,
                state = if (bgLoc) PermissionGrantState.GRANTED else PermissionGrantState.DENIED_OPTIONAL,
                statusText = if (bgLoc) "Always Allowed" else if (fine) "While Using App Only" else "Disabled",
                importanceLabel = "Optional Privacy",
                purpose = "Permits reading GPS telemetry while RedRelay runs minimized in the background. Requires Precise Location to be enabled first.",
                dependentFeature = "Background Opt-in GPS Updates",
                recoveryHint = "Select 'Allow all the time' in Android App Location Settings.",
                canRequestRuntimeDialog = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && fine && !bgLoc
            ),
            // Category E — Battery & OEM Management
            GranularPermissionItem(
                id = "battery_unrestricted",
                title = "Unrestricted Battery Usage",
                manifestPermission = Manifest.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                category = PermissionCategory.BATTERY_AND_OEM,
                state = when {
                    batOptIgnored -> PermissionGrantState.GRANTED
                    isEdgeMode -> PermissionGrantState.DENIED_ESSENTIAL_FOR_EDGE
                    else -> PermissionGrantState.DENIED_OPTIONAL
                },
                statusText = if (batOptIgnored) "Unrestricted" else "Battery Optimized (May Throttle)",
                importanceLabel = if (isEdgeMode) "Recommended for Edge" else "Not Needed in Controller",
                purpose = "Reduces Android Doze throttling so WebSocket heartbeats and Redis snapshots stay reliable overnight.",
                dependentFeature = "Edge Node 24/7 Stability",
                recoveryHint = "Android 15/16 & Motorola: App Info -> App battery usage -> tap 'Allow background usage' text -> select 'Unrestricted' (not Optimized)."
            ),
            GranularPermissionItem(
                id = "oem_autostart",
                title = "$manufacturer Background Auto-Launch",
                manifestPermission = null,
                category = PermissionCategory.BATTERY_AND_OEM,
                state = if (oemIntent != null) PermissionGrantState.RESTRICTED_BY_SYSTEM else PermissionGrantState.UNAVAILABLE_ON_DEVICE,
                statusText = if (oemIntent != null) "OEM Activity Detected" else "Standard AOSP / No OEM Panel",
                importanceLabel = "OEM Best-Effort",
                purpose = "Manufacturers (Xiaomi, OPPO, OnePlus, Vivo, Huawei, Samsung) enforce separate vendor background limits that cannot be read or toggled programmatically.",
                dependentFeature = "Long-Running Background Survival",
                recoveryHint = if (oemIntent != null) "Tap Open OEM Settings to allow background execution." else "Use Android App Details -> App Battery Usage -> Unrestricted."
            )
        )

        return PermissionStatusSnapshot(
            notificationsGranted = notif,
            phoneStateGranted = phone,
            coarseLocationGranted = coarse,
            fineLocationGranted = fine,
            backgroundLocationGranted = bgLoc,
            batteryUnrestricted = batOptIgnored,
            powerSaveActive = powerSave,
            oemAutoStartAvailable = oemIntent != null,
            oemManufacturer = manufacturer,
            androidSdk = Build.VERSION.SDK_INT,
            checkedAtDisplay = timeFmt.format(Instant.now()),
            items = items
        )
    }

    fun hasPerm(context: Context, perm: String): Boolean =
        ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED

    /**
     * Only core background runtime notification check (never bundles GPS location).
     */
    fun notificationPermissionIfNeeded(): Array<String> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            arrayOf(Manifest.permission.POST_NOTIFICATIONS)
        } else emptyArray()

    @SuppressLint("BatteryLife")
    fun openBatteryOptimizationDialog(context: Context): Boolean {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = "package:${context.packageName}".toUri()
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null) {
            return runCatching { context.startActivity(intent); true }.getOrElse {
                openBatteryOptimizationList(context)
            }
        }
        return openBatteryOptimizationList(context)
    }

    private fun openBatteryOptimizationList(context: Context): Boolean {
        val listIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (context.packageManager.resolveActivity(listIntent, PackageManager.MATCH_DEFAULT_ONLY) != null) {
            return runCatching { context.startActivity(listIntent); true }.getOrDefault(false)
        }
        return openAppSettings(context)
    }

    fun openNotificationSettings(context: Context): Boolean {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null) {
            return runCatching { context.startActivity(intent); true }.getOrDefault(false)
        }
        return openAppSettings(context)
    }

    fun openAppSettings(context: Context): Boolean {
        val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = "package:${context.packageName}".toUri()
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching { context.startActivity(intent); true }.getOrDefault(false)
    }

    private fun findOemAutoStartIntent(context: Context): Intent? {
        val candidates = listOf(
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.letv.android.letvsafe", "com.letv.android.letvsafe.AutobootManageActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"),
            ComponentName("com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")
        )
        for (cn in candidates) {
            val intent = Intent().setComponent(cn).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val resolved = runCatching {
                context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
            }.getOrNull()
            if (resolved != null) return intent
        }
        return null
    }

    fun openOemAutoStartSettings(context: Context): Boolean {
        val oem = findOemAutoStartIntent(context)
        if (oem != null) {
            val ok = runCatching { context.startActivity(oem); true }.getOrDefault(false)
            if (ok) return true
        }
        openAppSettings(context)
        return false
    }
}
