package com.redrelay.android

import android.app.Application
import com.redrelay.android.core.AdaptiveNodeProfile
import com.redrelay.android.core.AdminVaultSessionManager
import com.redrelay.android.core.AuditLogger
import com.redrelay.android.core.BackupManager
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.core.DeviceTierProfiler
import com.redrelay.android.network.CentralHubApiClient
import com.redrelay.android.network.HubUplinkClient
import com.redrelay.android.redis.RedisManager
import com.redrelay.android.telemetry.TelemetryCollector
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class RedRelayApp : Application() {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    lateinit var configManager: ConfigManager
        private set
    lateinit var auditLogger: AuditLogger
        private set
    lateinit var backupManager: BackupManager
        private set
    lateinit var redisManager: RedisManager
        private set
    lateinit var telemetryCollector: TelemetryCollector
        private set
    lateinit var hubUplink: HubUplinkClient
        private set
    lateinit var hubApi: CentralHubApiClient
        private set
    lateinit var deviceProfile: AdaptiveNodeProfile
        private set
    val adminVaultSession = AdminVaultSessionManager()

    override fun onCreate() {
        super.onCreate()
        deviceProfile = DeviceTierProfiler.profile(this)
        configManager = ConfigManager(this)
        configManager.ensureDirs()
        com.redrelay.android.ui.state.LiveUiCache.init(this)
        auditLogger = AuditLogger(configManager.auditLogFile)
        auditLogger.write(
            "[DEVICE_TIER] Auto-tuned ${deviceProfile.tier.name}: ram=${deviceProfile.totalRamMb}MB " +
                "freeStorage=${deviceProfile.freeStorageMb}MB cores=${deviceProfile.cpuCores} " +
                "redisMaxMem=${deviceProfile.redisMaxMemorySpec} maxDbs=${deviceProfile.maxDatabases} " +
                "maxPeers=${deviceProfile.maxDirectPeers}"
        )
        backupManager = BackupManager(configManager, auditLogger)
        redisManager = RedisManager(this, configManager, auditLogger, backupManager, deviceProfile)
        telemetryCollector = TelemetryCollector(this, configManager)
        hubUplink = HubUplinkClient(appScope, configManager, redisManager, telemetryCollector, auditLogger, deviceProfile, this)
        hubApi = CentralHubApiClient(configManager)
    }
}
