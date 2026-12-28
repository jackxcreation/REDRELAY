package com.redrelay.android.ui.screens

import android.app.Activity
import android.view.WindowManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.redrelay.android.R
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.LocaleAndTimeHelper
import java.time.Instant
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.StatusPill
import kotlinx.coroutines.launch

/**
 * Native Founder Admin Vault inside the single RedRelay APK.
 * - Zero secrets stored or bundled in client code.
 * - Keeps X-Vault-Token strictly in volatile RAM (AdminVaultSessionManager).
 * - Applies FLAG_SECURE while mounted (blocks screenshots & recents thumbnail).
 * - Respects DeviceTierProfiler (LITE tier stays lightweight with zero heavy animations).
 */
@Composable
fun AdminVaultScreen(onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val vault = app.adminVaultSession
    val unlocked by vault.unlocked.collectAsState()

    // Block screenshots & recents preview while Admin Vault is open
    DisposableEffect(context) {
        val window = (context as? Activity)?.window
        window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        onDispose {
            window?.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

    var tab by remember { mutableStateOf("pulse") }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    var overview by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var configs by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var users by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var userQuery by remember { mutableStateOf("") }
    var fleetConns by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var fleetNodes by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var meshRelays by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var communityRelaysEnabled by remember { mutableStateOf(true) }
    var federationStatus by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var appControlConfig by remember { mutableStateOf<Map<String, Any?>>(emptyMap()) }
    var appControlDevices by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var auditEvents by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }

    fun headers(): Map<String, String> = vault.authHeaders()

    suspend fun loadTabData(target: String) {
        val hdrs = headers()
        if (hdrs.isEmpty()) { vault.lock(); return }
        err = null
        runCatching {
            when (target) {
                "pulse" -> overview = app.hubApi.getAdminOverview(hdrs)
                "limits", "broadcast" -> {
                    @Suppress("UNCHECKED_CAST")
                    configs = (app.hubApi.getAdminRuntimeConfig(hdrs)["configs"] as? List<Map<*, *>>).orEmpty()
                }
                "users" -> {
                    @Suppress("UNCHECKED_CAST")
                    users = (app.hubApi.getAdminUsers(userQuery.trim(), hdrs)["users"] as? List<Map<*, *>>).orEmpty()
                }
                "fleet" -> {
                    val res = app.hubApi.getAdminFleet(hdrs)
                    @Suppress("UNCHECKED_CAST")
                    fleetNodes = (res["nodes"] as? List<Map<*, *>>).orEmpty()
                    @Suppress("UNCHECKED_CAST")
                    fleetConns = (res["connections"] as? List<Map<*, *>>).orEmpty()
                }
                "relays" -> {
                    val res = app.hubApi.getAdminMeshRelays(hdrs)
                    communityRelaysEnabled = res["communityRelaysEnabled"] != false
                    @Suppress("UNCHECKED_CAST")
                    meshRelays = (res["relays"] as? List<Map<*, *>>).orEmpty()
                    runCatching { app.hubApi.getFederationStatus() }.onSuccess { federationStatus = it }
                }
                "apps" -> {
                    val res = app.hubApi.getAdminAppControl(hdrs)
                    @Suppress("UNCHECKED_CAST")
                    appControlConfig = (res["config"] as? Map<String, Any?>).orEmpty()
                    @Suppress("UNCHECKED_CAST")
                    appControlDevices = (res["devices"] as? List<Map<*, *>>).orEmpty()
                }
                "audit" -> {
                    @Suppress("UNCHECKED_CAST")
                    auditEvents = (app.hubApi.getAdminAudit(hdrs)["recentEvents"] as? List<Map<*, *>>).orEmpty()
                }
            }
        }.onFailure { e ->
            if (e.message?.contains("locked", ignoreCase = true) == true || e.message?.contains("401") == true) {
                vault.lock()
            } else {
                err = e.message ?: "Admin request failed"
            }
        }
    }

    LaunchedEffect(unlocked, tab) {
        if (unlocked) loadTabData(tab)
    }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Founder Vault",
            subtitle = if (unlocked) "RAM-only session · FLAG_SECURE active" else "Server-verified unlock required",
            onBack = onBack,
            trailingActions = {
                if (unlocked) {
                    RRButtonSecondary("↻ Refresh", onClick = {
                        scope.launch { loadTabData(tab) }
                    })
                }
            }
        )

        if (!unlocked) {
            var secret by remember { mutableStateOf("") }
            var totp by remember { mutableStateOf("") }
            var busy by remember { mutableStateOf(false) }

            Column(
                modifier = Modifier.fillMaxSize().padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onDismiss = { err = null })
                RRFlatSection(title = "Unlock Founder Admin Vault", subtitle = "Token is kept strictly in RAM and cleared on background (ON_STOP).") {
                    RRTextInput(
                        secret, { secret = it }, "Founder Vault Secret",
                        visualTransformation = PasswordVisualTransformation()
                    )
                    Spacer(Modifier.height(8.dp))
                    RRTextInput(totp, { totp = it }, "Optional TOTP Code")
                    Spacer(Modifier.height(12.dp))
                    RRButtonPrimary(
                        text = if (busy) "Verifying..." else "Unlock Vault",
                        enabled = !busy && secret.isNotBlank(),
                        onClick = {
                            busy = true
                            err = null
                            scope.launch {
                                runCatching { app.hubApi.unlockAdminVault(secret, totp.ifBlank { null }) }
                                    .onSuccess { res ->
                                        val tok = res["vaultToken"]?.toString().orEmpty()
                                        val exp = (res["expiresAtMs"] as? Number)?.toLong() ?: (System.currentTimeMillis() + 20 * 60_000L)
                                        secret = ""
                                        totp = ""
                                        vault.unlock(tok, exp)
                                    }
                                    .onFailure { e -> err = e.message ?: "Unlock failed" }
                                busy = false
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }
            return@Column
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            item {
                RRSegmentedControl(
                    options = listOf(
                        "pulse" to "Pulse",
                        "limits" to "Limits",
                        "users" to "Users",
                        "fleet" to "Fleet",
                        "relays" to "Relays",
                        "apps" to "Apps",
                        "broadcast" to "Rollout",
                        "audit" to "Audit"
                    ),
                    selected = tab,
                    onSelect = { tab = it }
                )
            }
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            when (tab) {
                "pulse" -> item {
                    val m = overview?.get("metrics") as? Map<*, *>
                    val sw = overview?.get("switches") as? Map<*, *>
                    val maint = sw?.get("maintenanceMode") == true
                    val signups = sw?.get("signupEnabled") != false
                    val direct = sw?.get("directPeerEnabled") != false
                    val commRelays = sw?.get("communityRelaysEnabled") != false
                    val webrtcP2p = sw?.get("webrtcP2pEnabled") != false
                    RRFlatSection(title = "Live Hub Pulse") {
                        Text(
                            "Nodes: ${m?.get("onlineNodes") ?: 0} · WSS: ${m?.get("totalWss") ?: 0} (Direct ${m?.get("totalWssDirect") ?: 0}) · Ops/s: ${m?.get("globalOpsPerSec") ?: 0}",
                            style = MaterialTheme.typography.bodyMedium
                        )
                        Spacer(Modifier.height(10.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonSecondary(if (maint) "Maint: ON" else "Maint: OFF", onClick = {
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig("maintenanceMode", !maint, headers()) }.onSuccess { loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                            RRButtonSecondary(if (signups) "Signups: ON" else "Signups: OFF", onClick = {
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig("signupEnabled", !signups, headers()) }.onSuccess { loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonSecondary(if (direct) "Direct: ON" else "Direct: OFF", onClick = {
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig("directPeerEnabled", !direct, headers()) }.onSuccess { loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                            RRButtonSecondary(if (webrtcP2p) "WebRTC: ON" else "WebRTC: OFF", onClick = {
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig("webrtcP2pEnabled", !webrtcP2p, headers()) }.onSuccess { loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonSecondary(if (commRelays) "CommRelays: ON" else "CommRelays: OFF", onClick = {
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig("communityRelaysEnabled", !commRelays, headers()) }.onSuccess { loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                            RRButtonPrimary("Panic Lock", containerColor = RrColors.Danger, onClick = {
                                scope.launch { runCatching { app.hubApi.adminPanicLock(headers()) }.onSuccess { msg = "Panic lock engaged"; loadTabData("pulse") } }
                            }, modifier = Modifier.weight(1f))
                        }
                    }
                }
                "limits" -> items(configs) { c ->
                    val key = c["key"]?.toString().orEmpty()
                    val label = c["label"]?.toString().orEmpty()
                    val src = c["source"]?.toString().orEmpty().uppercase()
                    var editVal by remember(key, c["value"]) { mutableStateOf(c["value"]?.toString().orEmpty()) }
                    RRFlatSection(title = label, action = { StatusPill(src, if (src == "DB") RrColors.Purple else RrColors.Info) }) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRTextInput(editVal, { editVal = it }, key, modifier = Modifier.weight(1f))
                            RRButtonPrimary("Save", onClick = {
                                val parsed: Any = when (c["type"]?.toString()) {
                                    "int" -> editVal.toIntOrNull() ?: 0
                                    "bool" -> editVal.equals("true", ignoreCase = true)
                                    else -> editVal
                                }
                                scope.launch { runCatching { app.hubApi.updateAdminRuntimeConfig(key, parsed, headers()) }.onSuccess { msg = "Saved $key"; loadTabData("limits") }.onFailure { err = it.message } }
                            })
                            if (src == "DB") {
                                RRButtonSecondary("Reset", onClick = {
                                    scope.launch { runCatching { app.hubApi.resetAdminRuntimeConfig(key, headers()) }.onSuccess { msg = "Reset $key"; loadTabData("limits") } }
                                })
                            }
                        }
                    }
                }
                "users" -> {
                    item {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRTextInput(userQuery, { userQuery = it }, "Search username/email", modifier = Modifier.weight(1f))
                            RRButtonSecondary("Search", onClick = { scope.launch { loadTabData("users") } })
                        }
                    }
                    items(users) { u ->
                        val uid = u["id"]?.toString().orEmpty()
                        val suspended = u["suspended"] == true
                        RRFlatSection(title = u["username"]?.toString().orEmpty(), subtitle = u["email"]?.toString().orEmpty(), action = { StatusPill(if (suspended) "SUSPENDED" else "ACTIVE", if (suspended) RrColors.Danger else RrColors.Success) }) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonSecondary(if (suspended) "Unsuspend" else "Suspend", onClick = {
                                    scope.launch { runCatching { app.hubApi.suspendAdminUser(uid, !suspended, headers()) }.onSuccess { loadTabData("users") } }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Revoke All", contentColor = RrColors.Danger, onClick = {
                                    scope.launch { runCatching { app.hubApi.revokeAdminUserTokens(uid, headers()) }.onSuccess { msg = "Revoked all tokens" } }
                                }, modifier = Modifier.weight(1f))
                            }
                        }
                    }
                }
                "fleet" -> {
                    if (fleetConns.isEmpty() && fleetNodes.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.Lock, "No active nodes or apps", "Live fleet sessions appear here.") }
                    } else {
                        items(fleetConns) { c ->
                            val cid = c["connId"]?.toString().orEmpty()
                            val oid = c["ownerId"]?.toString().orEmpty()
                            val rawTier = (c["activeTransportTier"] ?: c["transport"] ?: "hub").toString().uppercase()
                            val isFast = rawTier.contains("DIRECT") || rawTier.contains("LAN") || rawTier.contains("WEBRTC") || rawTier.contains("P2P")
                            RRFlatSection(title = c["app"]?.toString() ?: cid, subtitle = "Node ${c["nodeId"]}", action = { StatusPill(rawTier, if (isFast) RrColors.Success else RrColors.Info) }) {
                                RRButtonSecondary("Kick Session", contentColor = RrColors.Danger, onClick = {
                                    scope.launch { runCatching { app.hubApi.adminKickSession(cid, oid, headers()) }.onSuccess { msg = "Kicked $cid"; loadTabData("fleet") } }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }
                        items(fleetNodes) { fn ->
                            val nid = fn["nodeId"]?.toString().orEmpty()
                            val ver = fn["agentVersion"]?.toString().orEmpty()
                            RRFlatSection(
                                title = "Node $nid",
                                subtitle = "v${ver.ifBlank { "3.4.0" }} · Owner ${fn["ownerId"] ?: "--"}",
                                action = { StatusPill("ONLINE", RrColors.Success) }
                            ) {
                                RRButtonSecondary("Disconnect Node", contentColor = RrColors.Warning, onClick = {
                                    scope.launch { runCatching { app.hubApi.adminDisconnectNode(nid, headers()) }.onSuccess { msg = "Disconnected node $nid"; loadTabData("fleet") }.onFailure { err = it.message } }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }
                    }
                }
                "relays" -> {
                    item {
                        val fed = federationStatus
                        val isFederated = fed?.get("mode")?.toString() == "federated"
                        val contrib = (fed?.get("contributedTunnels") as? Number)?.toInt() ?: 0
                        val unlocked = (fed?.get("unlockedRegionsCount") as? Number)?.toInt() ?: 0
                        @Suppress("UNCHECKED_CAST")
                        val regions = (fed?.get("unlockedRegions") as? List<*>)?.mapNotNull { it?.toString() }.orEmpty()
                        RRFlatSection(
                            title = stringResource(R.string.federation_title),
                            subtitle = stringResource(R.string.federation_benefit),
                            action = {
                                StatusPill(
                                    stringResource(if (isFederated) R.string.federation_federated else R.string.federation_standalone),
                                    if (isFederated) RrColors.Success else RrColors.Warning
                                )
                            }
                        ) {
                            Text(
                                text = "Contributed tunnels: $contrib · Unlocked regions: $unlocked" +
                                    if (regions.isNotEmpty()) " (${regions.joinToString(", ")})" else "",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextSecondary,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                            Spacer(Modifier.height(8.dp))
                            RRButtonPrimary(
                                text = stringResource(if (isFederated) R.string.federation_leave else R.string.federation_join),
                                containerColor = if (isFederated) RrColors.Danger else RrColors.Success,
                                onClick = {
                                    scope.launch {
                                        val op = if (isFederated) {
                                            runCatching { app.hubApi.leaveFederation(headers()) }
                                        } else {
                                            runCatching { app.hubApi.joinFederation(headers()) }
                                        }
                                        op.onSuccess {
                                            msg = if (isFederated) "Left Global Federation" else "Joined Global Federation"
                                            loadTabData("relays")
                                        }.onFailure { err = it.message }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    item {
                        RRFlatSection(
                            title = "Community Regional Relays",
                            subtitle = if (communityRelaysEnabled) "Enabled (official + eligible community phones/VPS)" else "Disabled (official relays & Hub fallback only)",
                            action = { StatusPill(if (communityRelaysEnabled) "ON" else "OFF", if (communityRelaysEnabled) RrColors.Success else RrColors.Warning) }
                        ) {
                            RRButtonSecondary(
                                text = if (communityRelaysEnabled) "Disable Community Relays" else "Enable Community Relays",
                                contentColor = if (communityRelaysEnabled) RrColors.Danger else RrColors.Success,
                                onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.toggleAdminCommunityRelays(!communityRelaysEnabled, headers()) }
                                            .onSuccess { msg = "Updated communityRelaysEnabled"; loadTabData("relays") }
                                            .onFailure { err = it.message }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                        }
                    }
                    if (meshRelays.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.Lock, "No regional relays", "Opt-in Android or VPS relays appear here grouped by region.") }
                    } else {
                        items(meshRelays) { rl ->
                            val rid = rl["relayId"]?.toString().orEmpty()
                            val rState = rl["relayState"]?.toString().orEmpty()
                            val rType = rl["type"]?.toString().orEmpty().uppercase()
                            val approved = rl["approved"] == true
                            val revoked = rl["revoked"] == true
                            val badgeColor = when (rState) {
                                "ACTIVE" -> RrColors.Success
                                "QUARANTINED" -> RrColors.Danger
                                else -> RrColors.Warning
                            }
                            RRFlatSection(
                                title = "$rid · ${rl["region"] ?: "global"}",
                                subtitle = "$rType · Tunnels ${rl["activeTunnels"] ?: 0}/${rl["capacity"] ?: 0} · Trust ${rl["trustScore"] ?: 0}/100",
                                action = { StatusPill(rState, badgeColor) }
                            ) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    val canApprove = (!approved && !revoked) || (revoked && rl["quarantineReason"]?.toString() == "admin_quarantine")
                                    if (canApprove) {
                                        RRButtonPrimary(if (revoked) "Unban" else "Approve", onClick = {
                                            scope.launch { runCatching { app.hubApi.approveAdminMeshRelay(rid, headers()) }.onSuccess { msg = "Approved $rid"; loadTabData("relays") }.onFailure { err = it.message } }
                                        }, modifier = Modifier.weight(1f))
                                    }
                                    if (rState == "ACTIVE") {
                                        RRButtonSecondary("Drain", onClick = {
                                            scope.launch { runCatching { app.hubApi.drainAdminMeshRelay(rid, headers()) }.onSuccess { msg = "Draining $rid"; loadTabData("relays") }.onFailure { err = it.message } }
                                        }, modifier = Modifier.weight(1f))
                                    }
                                    if (rState != "QUARANTINED") {
                                        RRButtonSecondary("Quarantine", contentColor = RrColors.Danger, onClick = {
                                            scope.launch { runCatching { app.hubApi.quarantineAdminMeshRelay(rid, headers()) }.onSuccess { msg = "Quarantined $rid"; loadTabData("relays") }.onFailure { err = it.message } }
                                        }, modifier = Modifier.weight(1f))
                                    }
                                }
                            }
                        }
                    }
                }
                "apps" -> {
                    item {
                        val curLatest = appControlConfig["androidLatestVersion"]?.toString() ?: "3.4.0"
                        val curMin = appControlConfig["androidMinVersion"]?.toString() ?: "1.0.0"
                        val curUrl = appControlConfig["androidApkUrl"]?.toString().orEmpty()
                        val curNotes = appControlConfig["androidReleaseNotes"]?.toString().orEmpty()
                        val curBlocked = appControlConfig["blockedAppVersions"]?.toString().orEmpty()
                        val curForce = appControlConfig["androidForceUpdate"] == true
                        val curMaint = appControlConfig["androidMaintenanceMode"] == true
                        val curAutoTune = appControlConfig["androidAutoTuneEnabled"] != false
                        val curMaxWsUser = appControlConfig["maxAppWsPerUser"]?.toString() ?: "5"

                        var latestIn by remember(curLatest) { mutableStateOf(curLatest) }
                        var minIn by remember(curMin) { mutableStateOf(curMin) }
                        var urlIn by remember(curUrl) { mutableStateOf(curUrl) }
                        var notesIn by remember(curNotes) { mutableStateOf(curNotes) }
                        var blockedIn by remember(curBlocked) { mutableStateOf(curBlocked) }
                        var forceIn by remember(curForce) { mutableStateOf(curForce) }
                        var maintIn by remember(curMaint) { mutableStateOf(curMaint) }
                        var autoTuneIn by remember(curAutoTune) { mutableStateOf(curAutoTune) }
                        var wsUserIn by remember(curMaxWsUser) { mutableStateOf(curMaxWsUser) }
                        var bcastIn by remember { mutableStateOf("") }

                        RRFlatSection(title = stringResource(R.string.app_control_title)) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(latestIn, { latestIn = it }, "Latest Ver", modifier = Modifier.weight(1f))
                                RRTextInput(minIn, { minIn = it }, "Min Ver", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(6.dp))
                            RRTextInput(urlIn, { urlIn = it }, "APK Download URL")
                            Spacer(Modifier.height(6.dp))
                            RRTextInput(notesIn, { notesIn = it }, "Release Notes")
                            Spacer(Modifier.height(6.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(blockedIn, { blockedIn = it }, "Blocked APK Versions", modifier = Modifier.weight(0.65f))
                                RRTextInput(wsUserIn, { wsUserIn = it.filter { c -> c.isDigit() } }, "Max WS/User", modifier = Modifier.weight(0.35f))
                            }
                            Spacer(Modifier.height(8.dp))
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow(stringResource(R.string.app_control_force_update), checked = forceIn, onCheckedChange = { forceIn = it })
                                RRSystemSettingRow(stringResource(R.string.app_control_maintenance), checked = maintIn, onCheckedChange = { maintIn = it })
                                RRSystemSettingRow(stringResource(R.string.app_control_auto_tune), checked = autoTuneIn, onCheckedChange = { autoTuneIn = it })
                            }
                            Spacer(Modifier.height(8.dp))
                            RRButtonPrimary(stringResource(R.string.app_control_save_push), onClick = {
                                scope.launch {
                                    runCatching {
                                        app.hubApi.updateAdminAppControlConfig(
                                            mapOf(
                                                "androidLatestVersion" to latestIn.trim(),
                                                "androidMinVersion" to minIn.trim(),
                                                "androidApkUrl" to urlIn.trim(),
                                                "androidReleaseNotes" to notesIn.trim(),
                                                "blockedAppVersions" to blockedIn.trim(),
                                                "androidForceUpdate" to forceIn,
                                                "androidMaintenanceMode" to maintIn,
                                                "androidAutoTuneEnabled" to autoTuneIn,
                                                "maxAppWsPerUser" to (wsUserIn.toIntOrNull() ?: 5)
                                            ),
                                            headers()
                                        )
                                    }.onSuccess { res ->
                                        msg = "Synced to ${res["pushedNodes"] ?: 0} Android node(s)"
                                        loadTabData("apps")
                                    }.onFailure { err = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                            Spacer(Modifier.height(10.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(bcastIn, { bcastIn = it }, "Broadcast notice to apps...", modifier = Modifier.weight(1f))
                                RRButtonSecondary(stringResource(R.string.app_control_send), onClick = {
                                    if (bcastIn.isBlank()) return@RRButtonSecondary
                                    scope.launch {
                                        runCatching { app.hubApi.broadcastAdminAppNotice(bcastIn.trim(), headers()) }
                                            .onSuccess { bcastIn = ""; msg = "Notice broadcasted (${it["deliveredNodes"] ?: 0} nodes)" }
                                            .onFailure { err = it.message }
                                    }
                                })
                            }
                        }
                    }
                    if (appControlDevices.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.Lock, "No Android APK nodes", "Connected Android app nodes appear here with live hardware limits.") }
                    } else {
                        items(appControlDevices) { dev ->
                            val nid = dev["nodeId"]?.toString().orEmpty()
                            val did = dev["deviceId"]?.toString().orEmpty()
                            val model = dev["deviceModel"]?.toString() ?: nid
                            val appVer = dev["appVersion"]?.toString() ?: "3.4.0"
                            val tier = dev["capabilityTier"]?.toString()?.uppercase() ?: "MID"
                            val ramGb = dev["ramGb"]?.toString() ?: "--"
                            val blocked = dev["deviceBlocked"] == true
                            @Suppress("UNCHECKED_CAST")
                            val lim = (dev["computedLimits"] as? Map<*, *>) ?: emptyMap<Any?, Any?>()
                            val lanStr = "${dev["activeLanPeers"] ?: 0}/${lim["maxLanPeers"] ?: "--"}"
                            val rtcStr = "${dev["activeWebRtcPeers"] ?: 0}/${lim["maxWebRtcPeers"] ?: "--"}"
                            val rlyStr = "${dev["activeRelayTunnels"] ?: 0}/${lim["maxRelayTunnels"] ?: "--"}"
                            RRFlatSection(
                                title = "$model · APK v$appVer",
                                subtitle = "$tier ($ramGb GB) · LAN $lanStr · RTC $rtcStr · Relay $rlyStr",
                                action = {
                                    StatusPill(
                                        if (blocked) "BLOCKED" else if (dev["online"] == true) "APK v$appVer" else "OFFLINE",
                                        if (blocked) RrColors.Danger else if (dev["online"] == true) RrColors.Success else RrColors.Warning
                                    )
                                }
                            ) {
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    RRButtonSecondary("Sync Limits", onClick = {
                                        scope.launch { runCatching { app.hubApi.sendAdminAppDeviceAction(nid, "reload_config", vaultHeaders = headers()) }.onSuccess { msg = "Limits synced to $nid" }.onFailure { err = it.message } }
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Update", onClick = {
                                        scope.launch { runCatching { app.hubApi.sendAdminAppDeviceAction(nid, "push_update_prompt", vaultHeaders = headers()) }.onSuccess { msg = "Update prompt sent" }.onFailure { err = it.message } }
                                    }, modifier = Modifier.weight(1f))
                                }
                                Spacer(Modifier.height(6.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    RRButtonSecondary("Kick", contentColor = RrColors.Warning, onClick = {
                                        scope.launch { runCatching { app.hubApi.sendAdminAppDeviceAction(nid, "kick", vaultHeaders = headers()) }.onSuccess { msg = "Kicked $nid"; loadTabData("apps") }.onFailure { err = it.message } }
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonPrimary(if (blocked) "Unblock" else "Block", containerColor = if (blocked) RrColors.Success else RrColors.Danger, onClick = {
                                        val act = if (blocked) "unblock_device" else "block_device"
                                        scope.launch { runCatching { app.hubApi.sendAdminAppDeviceAction(nid, act, deviceId = did, vaultHeaders = headers()) }.onSuccess { msg = "$act OK"; loadTabData("apps") }.onFailure { err = it.message } }
                                    }, modifier = Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }
                "broadcast" -> item {
                    val curAgent = configs.firstOrNull { it["key"] == "targetAgentNpmVersion" }?.get("value")?.toString() ?: "3.4.0"
                    val curApk = configs.firstOrNull { it["key"] == "minAndroidApkVersion" }?.get("value")?.toString() ?: "3.4.0"
                    val curMsg = configs.firstOrNull { it["key"] == "maintenanceMessage" }?.get("value")?.toString() ?: ""
                    var agentV by remember(curAgent) { mutableStateOf(curAgent) }
                    var apkV by remember(curApk) { mutableStateOf(curApk) }
                    var bMsg by remember(curMsg) { mutableStateOf(curMsg) }
                    RRFlatSection(title = "Rollout & Banner") {
                        RRTextInput(agentV, { agentV = it }, "Target Agent npm Version")
                        Spacer(Modifier.height(8.dp))
                        RRTextInput(apkV, { apkV = it }, "Min Android APK Version")
                        Spacer(Modifier.height(8.dp))
                        RRTextInput(bMsg, { bMsg = it }, "Maintenance Message")
                        Spacer(Modifier.height(10.dp))
                        RRButtonPrimary("Save Rollout", onClick = {
                            scope.launch {
                                runCatching {
                                    app.hubApi.updateAdminBroadcasts(
                                        mapOf("targetAgentNpmVersion" to agentV, "minAndroidApkVersion" to apkV, "maintenanceMessage" to bMsg),
                                        headers()
                                    )
                                }.onSuccess { msg = "Saved rollout settings" }.onFailure { err = it.message }
                            }
                        }, modifier = Modifier.fillMaxWidth())
                    }
                }
                "audit" -> {
                    item {
                        RRButtonPrimary("Lock Vault Now", containerColor = RrColors.Danger, onClick = {
                            scope.launch {
                                runCatching { app.hubApi.lockAdminVault(headers()) }
                                vault.lock()
                            }
                        }, modifier = Modifier.fillMaxWidth())
                    }
                    item {
                        RRGroupedList {
                            val savedTz = remember { LocaleAndTimeHelper.getSavedTimezone(context) }
                            val savedLang = remember { LocaleAndTimeHelper.getSavedLanguage(context) }
                            auditEvents.forEachIndexed { i, ev ->
                                if (i > 0) RRDivider()
                                val tsStr = ev["timestamp"]?.toString().orEmpty()
                                val tsMs = remember(tsStr) {
                                    runCatching { Instant.parse(tsStr).toEpochMilli() }.getOrDefault(0L)
                                }
                                val localTs = if (tsMs > 0L) LocaleAndTimeHelper.formatTimestamp(tsMs, savedTz, savedLang) else tsStr
                                Column(modifier = Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text("${ev["action"] ?: "event"} · ${ev["actor"] ?: "founder"}", style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    if (localTs.isNotBlank()) {
                                        Text(localTs, style = MaterialTheme.typography.labelSmall, color = RrColors.Info, maxLines = 1)
                                    }
                                    Text(ev["message"]?.toString().orEmpty(), style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
