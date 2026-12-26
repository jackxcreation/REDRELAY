package com.redrelay.android.core

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import com.redrelay.android.MainActivity
import com.redrelay.android.ui.state.RemoteNodeSummary
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

enum class AlertChannelKind(val channelId: String, val label: String, val accentArgb: Int) {
    SECURITY("rr_alerts_security_v1", "Security & Login Alerts", 0xFFFF405E.toInt()),
    NODE("rr_alerts_nodes_v1", "Node & Incident Alerts", 0xFFF59E0B.toInt()),
    OPS("rr_alerts_ops_v1", "Activity & Cloud Events", 0xFF38BDF8.toInt())
}

data class MobileNotificationPrefs(
    val enabled: Boolean = true,
    val loginAlerts: Boolean = true,
    val securityAlerts: Boolean = true,
    val nodeAlerts: Boolean = true,
    val opsAlerts: Boolean = true
)

data class InAppAlertBannerData(
    val id: String,
    val kind: AlertChannelKind,
    val badge: String,
    val title: String,
    val body: String,
    val deepLink: String,
    val timeLabel: String
)

/**
 * Clean Telegram-style native Android notification engine.
 * - Inspects NotificationManager.activeNotifications before grouping so any
 *   notification swiped away by the user is pruned immediately and NEVER
 *   resurfaces when a new alert arrives.
 * - Persists seen alert/session/log IDs across restarts so old alerts never repeat.
 */
class RedRelayNotificationCenter(private val context: Context) {

    companion object {
        private const val PREFS_NAME = "rr_mobile_notifs_v1"
        private const val GROUP_KEY = "com.redrelay.android.ALERTS_GROUP"
        private const val SUMMARY_ID = 77000
        private val TIME_FMT = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())
    }

    private val prefsStore = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val notifCounter = AtomicInteger(77100)
    private val lock = Any()

    private val _prefs = MutableStateFlow(loadPrefs())
    val prefs: StateFlow<MobileNotificationPrefs> = _prefs.asStateFlow()

    private val _inAppBanner = MutableStateFlow<InAppAlertBannerData?>(null)
    val inAppBanner: StateFlow<InAppAlertBannerData?> = _inAppBanner.asStateFlow()

    @Volatile private var baselineSeeded = false
    private val seenEventKeys = LinkedHashSet<String>()
    private val seenSessionIds = LinkedHashSet<String>()
    private val seenAlertIds = LinkedHashSet<String>()
    private val lastNodeOnline = HashMap<String, Boolean>()
    // Maps currently-live notification ID -> summary line; pruned against OS activeNotifications!
    private val activeNotifLines = ConcurrentHashMap<Int, String>()

    init {
        ensureChannels()
        prefsStore.getStringSet("seen_keys", emptySet())?.let { seenEventKeys.addAll(it) }
        prefsStore.getStringSet("seen_alert_ids", emptySet())?.let { seenAlertIds.addAll(it) }
        prefsStore.getStringSet("seen_session_ids", emptySet())?.let { seenSessionIds.addAll(it) }
    }

    private fun loadPrefs(): MobileNotificationPrefs = MobileNotificationPrefs(
        enabled = prefsStore.getBoolean("enabled", true),
        loginAlerts = prefsStore.getBoolean("login_alerts", true),
        securityAlerts = prefsStore.getBoolean("security_alerts", true),
        nodeAlerts = prefsStore.getBoolean("node_alerts", true),
        opsAlerts = prefsStore.getBoolean("ops_alerts", true)
    )

    fun updatePrefs(mutate: (MobileNotificationPrefs) -> MobileNotificationPrefs) {
        val next = mutate(_prefs.value)
        _prefs.value = next
        prefsStore.edit()
            .putBoolean("enabled", next.enabled)
            .putBoolean("login_alerts", next.loginAlerts)
            .putBoolean("security_alerts", next.securityAlerts)
            .putBoolean("node_alerts", next.nodeAlerts)
            .putBoolean("ops_alerts", next.opsAlerts)
            .apply()
    }

    fun dismissInAppBanner() {
        _inAppBanner.value = null
    }

    fun resetSessionBaseline() {
        synchronized(lock) {
            baselineSeeded = false
            seenSessionIds.clear()
            seenAlertIds.clear()
            lastNodeOnline.clear()
            activeNotifLines.clear()
        }
        runCatching {
            val sysNm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            sysNm?.cancel(SUMMARY_ID)
        }
        _inAppBanner.value = null
    }

    fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

        val secCh = NotificationChannel(
            AlertChannelKind.SECURITY.channelId,
            AlertChannelKind.SECURITY.label,
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "New account logins, password changes, API token revocations and firewall blocks."
            enableLights(true)
            lightColor = AlertChannelKind.SECURITY.accentArgb
            enableVibration(true)
        }
        val nodeCh = NotificationChannel(
            AlertChannelKind.NODE.channelId,
            AlertChannelKind.NODE.label,
            NotificationManager.IMPORTANCE_HIGH
        ).apply {
            description = "Node offline/online transitions, thermal cutoffs, failover switches and open incidents."
            enableLights(true)
            lightColor = AlertChannelKind.NODE.accentArgb
            enableVibration(true)
        }
        val opsCh = NotificationChannel(
            AlertChannelKind.OPS.channelId,
            AlertChannelKind.OPS.label,
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = "Backups, Render Cloud deployments, GitHub runner rotations and hub activity."
        }
        nm.createNotificationChannels(listOf(secCh, nodeCh, opsCh))
    }

    fun canPostSystemNotifications(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        return runCatching { NotificationManagerCompat.from(context).areNotificationsEnabled() }.getOrDefault(false)
    }

    fun sendTestNotification(username: String) {
        val cleanUser = username.ifBlank { "workspace" }
        dispatch(
            kind = AlertChannelKind.SECURITY,
            badge = "LOGIN ALERT",
            title = "RedRelay Security · @$cleanUser",
            body = "New login alerts & node incidents are live on this device. Tap to open Account & Security.",
            deepLink = "redrelay://security",
            bypassPrefs = true
        )
    }

    fun processNodeTransitions(nodes: List<RemoteNodeSummary>) {
        val p = _prefs.value
        synchronized(lock) {
            if (lastNodeOnline.isEmpty()) {
                nodes.forEach { lastNodeOnline[it.nodeId] = it.online }
                return
            }
            for (n in nodes) {
                val prev = lastNodeOnline.put(n.nodeId, n.online)
                if (prev != null && prev != n.online && p.enabled && p.nodeAlerts) {
                    if (!n.online) {
                        dispatch(
                            kind = AlertChannelKind.NODE,
                            badge = "NODE OFFLINE",
                            title = "${n.nodeName} went offline",
                            body = "${n.runtimeType.uppercase()} node disconnected from Central Hub. Tap to inspect or run Live Switch.",
                            deepLink = "redrelay://fleet/${n.nodeId}"
                        )
                    } else {
                        dispatch(
                            kind = AlertChannelKind.OPS,
                            badge = "NODE ONLINE",
                            title = "${n.nodeName} is back online",
                            body = "Uplink restored (${n.totalKeys} keys · ${n.usedMemHuman}).",
                            deepLink = "redrelay://fleet/${n.nodeId}"
                        )
                    }
                }
            }
        }
    }

    fun processHubPoll(
        sessions: List<Map<*, *>>?,
        activityLogs: List<Map<*, *>>?,
        openAlerts: List<Map<*, *>>?,
        activeNodeName: String?
    ) {
        val p = _prefs.value
        val newlyEmitted = mutableListOf<() -> Unit>()

        synchronized(lock) {
            if (!baselineSeeded) {
                sessions?.forEach { s ->
                    val sid = (s["sessionId"] ?: s["id"] ?: s["_id"])?.toString().orEmpty()
                    if (sid.isNotBlank()) seenSessionIds.add(sid)
                }
                activityLogs?.forEach { row ->
                    val key = logKeyOf(row)
                    if (key.isNotBlank()) seenEventKeys.add(key)
                }
                openAlerts?.forEach { a ->
                    val aid = (a["id"] ?: a["_id"])?.toString().orEmpty()
                    if (aid.isNotBlank()) seenAlertIds.add(aid)
                }
                persistSeenState()
                baselineSeeded = true
                return
            }

            var dirty = false

            // 1. Detect brand-new login sessions
            if (p.enabled && p.loginAlerts && sessions != null) {
                for (s in sessions) {
                    val sid = (s["sessionId"] ?: s["id"] ?: s["_id"])?.toString().orEmpty()
                    if (sid.isBlank() || sid in seenSessionIds) continue
                    seenSessionIds.add(sid)
                    dirty = true
                    if (s["current"] == true) continue
                    val ip = s["ip"]?.toString()?.takeIf { it.isNotBlank() } ?: "Unknown IP"
                    val ua = simplifyUserAgent(s["ua"]?.toString().orEmpty())
                    newlyEmitted.add {
                        dispatch(
                            kind = AlertChannelKind.SECURITY,
                            badge = "NEW LOGIN",
                            title = "New Login Detected",
                            body = "$ua · IP $ip\nTap to review active sessions or revoke access.",
                            deepLink = "redrelay://security"
                        )
                    }
                }
            }

            // 2. Detect new Open Node Alerts
            if (p.enabled && p.nodeAlerts && openAlerts != null) {
                for (a in openAlerts) {
                    val aid = (a["id"] ?: a["_id"])?.toString().orEmpty()
                    val status = a["status"]?.toString()?.lowercase() ?: "open"
                    if (aid.isBlank() || status == "resolved" || aid in seenAlertIds) continue
                    seenAlertIds.add(aid)
                    dirty = true
                    val title = a["title"]?.toString()?.ifBlank { "Node Incident" } ?: "Node Incident"
                    val message = a["message"]?.toString().orEmpty()
                    val sev = a["severity"]?.toString()?.uppercase() ?: "ALERT"
                    newlyEmitted.add {
                        dispatch(
                            kind = AlertChannelKind.NODE,
                            badge = sev,
                            title = "${activeNodeName?.let { "$it · " }.orEmpty()}$title",
                            body = message.ifBlank { "Tap to acknowledge or resolve this alert." },
                            deepLink = "redrelay://alerts"
                        )
                    }
                }
            }

            // 3. Detect important Hub Activity events
            if (p.enabled && activityLogs != null) {
                var emittedFromLogs = 0
                for (row in activityLogs.take(10)) {
                    val key = logKeyOf(row)
                    if (key.isBlank() || key in seenEventKeys) continue
                    seenEventKeys.add(key)
                    dirty = true
                    if (emittedFromLogs >= 3) continue

                    val cat = row["category"]?.toString()?.uppercase().orEmpty()
                    val lvl = row["level"]?.toString()?.lowercase().orEmpty()
                    val msg = row["message"]?.toString()?.trim().orEmpty()
                    val ip = row["ip"]?.toString()?.takeIf { it.isNotBlank() }
                    if (msg.isBlank()) continue

                    val isLoginCat = cat in setOf("AUTH", "SESSION") || msg.contains("login", ignoreCase = true) || msg.contains("signed in", ignoreCase = true)
                    val isSecCat = cat in setOf("PASSWORD", "TOKEN", "SECURITY") || msg.contains("revoke", ignoreCase = true) || msg.contains("blocked", ignoreCase = true)
                    val isNodeCat = cat in setOf("DEVICE", "FAILOVER", "ALERT") || lvl == "error" || lvl == "warn"
                    val isOpsCat = cat in setOf("BACKUP", "CLOUD", "RENDER", "GITHUB", "DB")

                    when {
                        isLoginCat && p.loginAlerts -> {
                            emittedFromLogs++
                            newlyEmitted.add {
                                dispatch(
                                    kind = AlertChannelKind.SECURITY,
                                    badge = "LOGIN",
                                    title = "Account Sign-In Activity",
                                    body = "$msg${ip?.let { " · IP $it" }.orEmpty()}",
                                    deepLink = "redrelay://security"
                                )
                            }
                        }
                        isSecCat && p.securityAlerts -> {
                            emittedFromLogs++
                            newlyEmitted.add {
                                dispatch(
                                    kind = AlertChannelKind.SECURITY,
                                    badge = cat.ifBlank { "SECURITY" },
                                    title = "Security Event · ${cat.ifBlank { "Workspace" }}",
                                    body = "$msg${ip?.let { " · IP $it" }.orEmpty()}",
                                    deepLink = "redrelay://security"
                                )
                            }
                        }
                        isNodeCat && p.nodeAlerts -> {
                            emittedFromLogs++
                            newlyEmitted.add {
                                dispatch(
                                    kind = AlertChannelKind.NODE,
                                    badge = cat.ifBlank { "NODE" },
                                    title = "Node Event · ${cat.ifBlank { "Fleet" }}",
                                    body = msg,
                                    deepLink = "redrelay://logs"
                                )
                            }
                        }
                        isOpsCat && p.opsAlerts -> {
                            emittedFromLogs++
                            newlyEmitted.add {
                                dispatch(
                                    kind = AlertChannelKind.OPS,
                                    badge = cat.ifBlank { "OPS" },
                                    title = "RedRelay · ${cat.ifBlank { "Activity" }}",
                                    body = msg,
                                    deepLink = if (cat == "BACKUP") "redrelay://backups" else "redrelay://logs"
                                )
                            }
                        }
                    }
                }
            }

            if (dirty) persistSeenState()
        }

        newlyEmitted.forEach { it() }
    }

    private fun dispatch(
        kind: AlertChannelKind,
        badge: String,
        title: String,
        body: String,
        deepLink: String,
        bypassPrefs: Boolean = false
    ) {
        if (!bypassPrefs && !_prefs.value.enabled) return
        val nowStr = TIME_FMT.format(Instant.now())
        val notifId = notifCounter.incrementAndGet()

        // 1. Show clean in-app animated banner
        _inAppBanner.value = InAppAlertBannerData(
            id = "banner_$notifId",
            kind = kind,
            badge = badge,
            title = title,
            body = body,
            deepLink = deepLink,
            timeLabel = nowStr
        )

        // 2. Post clean Android system notification (strictly synced with OS shade!)
        if (!canPostSystemNotifications()) return
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                return@runCatching
            }
            val sysNm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            val nm = NotificationManagerCompat.from(context)

            // Prune any notification the user already swiped away from the shade!
            val stillInShadeIds = runCatching {
                sysNm?.activeNotifications
                    ?.filter { it.id != SUMMARY_ID && it.notification.group == GROUP_KEY }
                    ?.map { it.id }
                    ?.toSet()
            }.getOrNull() ?: emptySet()
            activeNotifLines.keys.retainAll(stillInShadeIds)

            val tapIntent = Intent(Intent.ACTION_VIEW, deepLink.toUri(), context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pi = PendingIntent.getActivity(
                context,
                notifId,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val iconRes = context.applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.stat_notify_more

            val notif = NotificationCompat.Builder(context, kind.channelId)
                .setSmallIcon(iconRes)
                .setColor(kind.accentArgb)
                .setContentTitle(title)
                .setContentText(body)
                .setSubText(badge)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body).setSummaryText("RedRelay · $badge"))
                .setPriority(if (kind == AlertChannelKind.OPS) NotificationCompat.PRIORITY_DEFAULT else NotificationCompat.PRIORITY_HIGH)
                .setCategory(if (kind == AlertChannelKind.SECURITY) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_STATUS)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setGroup(GROUP_KEY)
                .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                .setContentIntent(pi)
                .setWhen(System.currentTimeMillis())
                .setShowWhen(true)
                .build()

            nm.notify(notifId, notif)
            activeNotifLines[notifId] = "$badge · $title"

            // Only show group summary when >= 2 UN-SWIPED notifications exist right now!
            val liveLines = activeNotifLines.entries
                .sortedByDescending { it.key }
                .map { it.value }
                .take(5)

            if (liveLines.size >= 2) {
                val inbox = NotificationCompat.InboxStyle()
                    .setBigContentTitle("RedRelay (${liveLines.size} active)")
                    .setSummaryText("Tap to open RedRelay")
                liveLines.forEach { inbox.addLine(it) }
                val summary = NotificationCompat.Builder(context, kind.channelId)
                    .setSmallIcon(iconRes)
                    .setColor(kind.accentArgb)
                    .setContentTitle("RedRelay Alerts")
                    .setContentText("${liveLines.size} active notifications")
                    .setStyle(inbox)
                    .setGroup(GROUP_KEY)
                    .setGroupSummary(true)
                    .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
                    .setSilent(true)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .build()
                nm.notify(SUMMARY_ID, summary)
            } else {
                // Only 1 active notification — clear any leftover old summary so swiped items never come back!
                sysNm?.cancel(SUMMARY_ID)
            }
        }
    }

    private fun logKeyOf(row: Map<*, *>): String {
        val id = (row["id"] ?: row["_id"])?.toString().orEmpty()
        if (id.isNotBlank()) return "log:$id"
        val ts = row["timestamp"]?.toString().orEmpty()
        val msg = row["message"]?.toString()?.take(48).orEmpty()
        return if (ts.isNotBlank() || msg.isNotBlank()) "log:$ts:$msg" else ""
    }

    private fun persistSeenState() {
        val keysTrim = seenEventKeys.toList().takeLast(180).toSet()
        seenEventKeys.clear(); seenEventKeys.addAll(keysTrim)
        val alertsTrim = seenAlertIds.toList().takeLast(120).toSet()
        seenAlertIds.clear(); seenAlertIds.addAll(alertsTrim)
        val sessTrim = seenSessionIds.toList().takeLast(60).toSet()
        seenSessionIds.clear(); seenSessionIds.addAll(sessTrim)
        prefsStore.edit()
            .putStringSet("seen_keys", keysTrim)
            .putStringSet("seen_alert_ids", alertsTrim)
            .putStringSet("seen_session_ids", sessTrim)
            .apply()
    }

    private fun simplifyUserAgent(ua: String): String = when {
        ua.contains("RedRelayAndroid", ignoreCase = true) -> "RedRelay Android App"
        ua.contains("Android", ignoreCase = true) -> "Android Browser"
        ua.contains("iPhone", ignoreCase = true) || ua.contains("iOS", ignoreCase = true) -> "iOS Device"
        ua.contains("Windows", ignoreCase = true) -> "Windows PC"
        ua.contains("Macintosh", ignoreCase = true) || ua.contains("Mac OS", ignoreCase = true) -> "Mac"
        ua.contains("Linux", ignoreCase = true) -> "Linux Client"
        ua.isBlank() -> "Web / API Session"
        else -> ua.take(36)
    }
}
