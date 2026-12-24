package com.redrelay.android.service

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.UserManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import com.redrelay.android.MainActivity
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.ConfigManager

/**
 * Best-effort post-unlock boot/update recovery receiver compliant with Android 14/15/16 FGS rules.
 * Attempts direct specialUse service recovery after unlock/update and posts a tap-to-resume
 * notification only if OS/OEM background restrictions deny startup.
 */
class BootCompletedReceiver : BroadcastReceiver() {

    companion object {
        private const val RECOVERY_CHANNEL_ID = "redrelay_edge_recovery"

        fun postResumeNotification(context: Context, text: String) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) return
            }
            val mgr = context.getSystemService(NotificationManager::class.java) ?: return
            val ch = NotificationChannel(
                RECOVERY_CHANNEL_ID,
                "Edge Node Recovery Alerts",
                NotificationManager.IMPORTANCE_DEFAULT
            )
            mgr.createNotificationChannel(ch)
            val openLocalIntent = Intent(context, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                data = "redrelay://local".toUri()
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingOpen = PendingIntent.getActivity(
                context,
                2001,
                openLocalIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val notif = NotificationCompat.Builder(context, RECOVERY_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("Resume RedRelay Edge Node")
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setAutoCancel(true)
                .setContentIntent(pendingOpen)
                .build()
            mgr.notify(1002, notif)
        }
    }

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) return
        // Config load unseals Keystore secrets (disk + crypto): keep it off
        // the main thread so boot handling cannot ANR.
        val pending = goAsync()
        Thread {
            try {
                handle(context.applicationContext, intent)
            } finally {
                pending.finish()
            }
        }.apply { isDaemon = true; start() }
    }

    private fun handle(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) return

        val um = context.getSystemService(UserManager::class.java)
        if (um != null && !um.isUserUnlocked) return

        val cfgMgr = ConfigManager(context)
        val cfg = runCatching { cfgMgr.load() }.getOrNull() ?: return
        if (!cfg.autoStartOnBoot || cfg.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) return

        val logger = AuditLogger(cfgMgr.auditLogFile)

        try {
            RedRelayForegroundService.startService(context)
            EdgeWatchdogJobService.schedule(context)
            cfg.lastBootNotice = ""
            runCatching { cfgMgr.save(cfg) }
            logger.write("[BOOT] Started RedRelay Edge Node after $action")
        } catch (t: Throwable) {
            val notice = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                "Android ${Build.VERSION.RELEASE} paused background start after $action. Tap notification to resume Edge Node."
            } else {
                "OS blocked background boot start (${t.javaClass.simpleName}). Open RedRelay to start Edge Node."
            }
            cfg.lastBootNotice = notice
            runCatching { cfgMgr.save(cfg) }
            logger.write("[BOOT] $notice")
            postResumeNotification(context, notice)
        }
    }
}
