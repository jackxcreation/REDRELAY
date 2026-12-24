package com.redrelay.android.service

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager

/**
 * Persistent periodic JobScheduler watchdog (~15 min interval, survives process kill & reboot).
 * When `edgeDesiredRunning == true` and Controller-Only is NOT active, verifies local Redis + Hub
 * uplink health and attempts OS-compliant Edge Node recovery if the daemon was killed by OEM/LMK.
 */
class EdgeWatchdogJobService : JobService() {

    companion object {
        const val JOB_ID = 4109
        private const val INTERVAL_MS = 15 * 60_000L

        fun schedule(context: Context) {
            val js = context.getSystemService(JobScheduler::class.java) ?: return
            val existing = js.getPendingJob(JOB_ID)
            if (existing != null) return
            val info = JobInfo.Builder(
                JOB_ID,
                ComponentName(context, EdgeWatchdogJobService::class.java)
            )
                .setPeriodic(INTERVAL_MS)
                .setPersisted(true)
                .build()
            runCatching { js.schedule(info) }
        }

        fun cancel(context: Context) {
            val js = context.getSystemService(JobScheduler::class.java) ?: return
            runCatching { js.cancel(JOB_ID) }
        }
    }

    override fun onStartJob(params: JobParameters?): Boolean {
        val app = applicationContext as? RedRelayApp ?: return false
        Thread {
            try {
                val cfg = runCatching { app.configManager.load() }.getOrNull()
                if (cfg == null || !cfg.edgeDesiredRunning || cfg.operatingMode == ConfigManager.MODE_CONTROLLER_ONLY) {
                    cancel(applicationContext)
                    return@Thread
                }

                val serviceAlive = RedRelayForegroundService.runtimeState.value.running &&
                    runCatching { app.redisManager.isLocalPingOk() }.getOrDefault(false)

                if (!serviceAlive) {
                    try {
                        RedRelayForegroundService.startService(applicationContext)
                        app.auditLogger.write("[KEEPALIVE_JOB] Revived Edge Node service automatically")
                    } catch (t: Throwable) {
                        val msg = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                            "OS paused background Edge Node (${t.javaClass.simpleName}). Set App Battery Usage to Unrestricted & tap to resume."
                        } else {
                            "Background Edge Node was stopped by OEM power manager. Tap to resume."
                        }
                        cfg.lastBootNotice = msg
                        runCatching { app.configManager.save(cfg) }
                        app.auditLogger.write("[KEEPALIVE_JOB] OS blocked background revive: ${t.javaClass.simpleName}")
                        BootCompletedReceiver.postResumeNotification(applicationContext, msg)
                    }
                } else if (cfg.linked) {
                    app.hubUplink.ensureHealthyOrReconnect()
                }
            } finally {
                jobFinished(params, false)
            }
        }.apply { isDaemon = true; start() }
        return true
    }

    override fun onStopJob(params: JobParameters?): Boolean = false
}
