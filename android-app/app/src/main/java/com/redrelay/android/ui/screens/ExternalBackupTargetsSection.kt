package com.redrelay.android.ui.screens

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.redrelay.android.R
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.LocaleAndTimeHelper
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RrActionState
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.state.RedRelayUiState
import kotlinx.coroutines.launch
import java.time.Instant

@Composable
fun ExternalBackupTargetsSection(
    uiState: RedRelayUiState,
    initialOauthSession: String?,
    initialOauthError: String?,
    onConsumeOauth: () -> Unit,
    onMessage: (String) -> Unit,
    onError: (String) -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val savedTz = remember { LocaleAndTimeHelper.getSavedTimezone(context) }
    val savedLang = remember { LocaleAndTimeHelper.getSavedLanguage(context) }

    val selectedNode = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    var targets by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var snapshots by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var oauthConfigured by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var busyRun by remember { mutableStateOf(false) }

    var showAddForm by remember { mutableStateOf(false) }
    var addProvider by remember { mutableStateOf("supabase") }
    var nameIn by remember { mutableStateOf("") }
    var pgUriIn by remember { mutableStateOf("") }
    var supaUrlIn by remember { mutableStateOf("") }
    var supaKeyIn by remember { mutableStateOf("") }
    var tursoUrlIn by remember { mutableStateOf("") }
    var tursoTokIn by remember { mutableStateOf("") }
    var mongoUriIn by remember { mutableStateOf("") }
    var addMirror by remember { mutableStateOf(false) }
    var addDefault by remember { mutableStateOf(false) }
    var addScheduleMin by remember { mutableIntStateOf(0) }

    var pendingProjects by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var activeOauthSess by remember { mutableStateOf<String?>(null) }
    var selectedProjRef by remember { mutableStateOf("") }
    var confirmRestoreSnapId by remember { mutableStateOf<Pair<String, String?>?>(null) }

    suspend fun refreshAll() {
        if (!uiState.authenticated) return
        loading = true
        runCatching {
            val res = app.hubApi.getExternalBackupTargets()
            oauthConfigured = res["supabaseOauthConfigured"] == true
            @Suppress("UNCHECKED_CAST")
            targets = (res["targets"] as? List<Map<*, *>>).orEmpty()
            val sn = runCatching { app.hubApi.getExternalBackupSnapshots() }.getOrNull()
            @Suppress("UNCHECKED_CAST")
            snapshots = (sn?.get("snapshots") as? List<Map<*, *>>).orEmpty()
        }.onFailure {
            onError(it.message ?: "Failed to load external backup targets")
        }
        loading = false
    }

    LaunchedEffect(uiState.authenticated) {
        if (uiState.authenticated) refreshAll()
    }

    LaunchedEffect(initialOauthSession, initialOauthError, uiState.authenticated) {
        if (!uiState.authenticated) return@LaunchedEffect
        if (!initialOauthError.isNullOrBlank()) {
            onError(initialOauthError)
            onConsumeOauth()
        } else if (!initialOauthSession.isNullOrBlank()) {
            val sess = initialOauthSession
            onConsumeOauth()
            runCatching { app.hubApi.getSupabaseOAuthPending(sess) }
                .onSuccess { res ->
                    @Suppress("UNCHECKED_CAST")
                    val projs = (res["projects"] as? List<Map<*, *>>).orEmpty()
                    pendingProjects = projs
                    activeOauthSess = sess
                    selectedProjRef = projs.firstOrNull()?.get("projectRef")?.toString().orEmpty()
                    if (projs.isEmpty()) onError("No Supabase projects found for this account.")
                }
                .onFailure { onError(it.message ?: "Supabase OAuth session expired") }
        }
    }

    if (confirmRestoreSnapId != null && selectedNode != null) {
        val (snapId, targetId) = confirmRestoreSnapId!!
        RRConfirmationDialog(
            title = stringResource(R.string.ext_backup_restore),
            message = "Flush keys on ${selectedNode.nodeName} and restore snapshot $snapId (SHA-256 verified)?",
            confirmLabel = "RESTORE",
            destructive = true,
            onDismiss = { confirmRestoreSnapId = null },
            onConfirm = {
                confirmRestoreSnapId = null
                scope.launch {
                    runCatching { app.hubApi.restoreExternalSnapshot(snapId, targetId, selectedNode.nodeId) }
                        .onSuccess { onMessage("Restored ${(it["imported"] ?: 0)} keys onto ${selectedNode.nodeName}") }
                        .onFailure { onError(it.message ?: "Restore failed") }
                }
            }
        )
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (!uiState.authenticated) {
            RREmptyState(Icons.Outlined.CloudUpload, stringResource(R.string.ext_backup_title), "Sign in to your Central Hub account to configure Supabase, Turso, and MongoDB failover backups.")
            return
        }

        // OAuth Project Picker card when returning from redrelay://oauth/supabase
        if (!activeOauthSess.isNullOrBlank() && pendingProjects.isNotEmpty()) {
            RRFlatSection(
                title = stringResource(R.string.ext_backup_pick_project),
                subtitle = "Authorized Supabase OAuth session ready"
            ) {
                pendingProjects.forEach { p ->
                    val ref = p["projectRef"]?.toString().orEmpty()
                    val label = "${p["organizationName"] ?: ""} / ${p["name"] ?: ref} ($ref)"
                    RRChip(label, selectedProjRef == ref, { selectedProjRef = ref }, RrColors.Success)
                    Spacer(Modifier.height(4.dp))
                }
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary(stringResource(R.string.action_save), onClick = {
                        val s = activeOauthSess ?: return@RRButtonPrimary
                        scope.launch {
                            runCatching {
                                app.hubApi.selectSupabaseOAuthProject(
                                    mapOf(
                                        "session" to s,
                                        "projectRef" to selectedProjRef,
                                        "isDefault" to targets.isEmpty(),
                                        "scheduleIntervalMinutes" to 0
                                    )
                                )
                            }.onSuccess {
                                activeOauthSess = null
                                pendingProjects = emptyList()
                                onMessage("Connected Supabase project $selectedProjRef")
                                refreshAll()
                            }.onFailure { onError(it.message ?: "Failed to connect project") }
                        }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary(stringResource(R.string.action_cancel), onClick = {
                        activeOauthSess = null
                        pendingProjects = emptyList()
                    }, modifier = Modifier.weight(1f))
                }
            }
        }

        RRFlatSection(
            title = stringResource(R.string.ext_backup_title),
            subtitle = stringResource(R.string.ext_backup_subtitle),
            action = {
                RRButtonSecondary(
                    text = if (showAddForm) stringResource(R.string.action_cancel) else "+ ${stringResource(R.string.ext_backup_add)}",
                    onClick = { showAddForm = !showAddForm }
                )
            }
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary(
                    text = stringResource(R.string.ext_backup_run_now),
                    enabled = selectedNode != null && targets.isNotEmpty() && !busyRun,
                    actionState = if (busyRun) RrActionState.LOADING else RrActionState.IDLE,
                    onClick = {
                        val nid = selectedNode?.nodeId ?: return@RRButtonPrimary
                        busyRun = true
                        scope.launch {
                            runCatching { app.hubApi.runExternalBackup(nid) }
                                .onSuccess { res ->
                                    val failover = res["failoverUsed"] == true
                                    val count = res["keyCount"] ?: 0
                                    onMessage(if (failover) "Primary failed — failed over cleanly ($count keys)" else "Cloud backup complete ($count keys)")
                                    refreshAll()
                                }.onFailure { onError(it.message ?: "Cloud backup failed") }
                            busyRun = false
                        }
                    },
                    modifier = Modifier.weight(1f)
                )
                RRButtonSecondary(stringResource(R.string.action_refresh), enabled = !loading, onClick = {
                    scope.launch { refreshAll() }
                })
            }
        }

        if (showAddForm) {
            RRFlatSection(title = stringResource(R.string.ext_backup_add)) {
                RRSegmentedControl(
                    options = listOf("supabase" to "Supabase", "turso" to "Turso", "mongodb" to "MongoDB"),
                    selected = addProvider,
                    onSelect = { addProvider = it }
                )
                Spacer(Modifier.height(10.dp))
                if (addProvider == "supabase") {
                    RRButtonPrimary(
                        text = stringResource(R.string.ext_backup_connect_supabase),
                        enabled = oauthConfigured,
                        onClick = {
                            scope.launch {
                                runCatching { app.hubApi.getSupabaseOAuthStartUrl("android") }
                                    .onSuccess { res ->
                                        val url = res["authorizeUrl"]?.toString().orEmpty()
                                        if (url.isNotBlank()) {
                                            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                                        }
                                    }.onFailure { onError(it.message ?: "Could not start Supabase OAuth") }
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (!oauthConfigured) {
                        Spacer(Modifier.height(4.dp))
                        Text("OAuth client not configured on Hub — use manual mode below.", style = MaterialTheme.typography.bodySmall, color = RrColors.Warning)
                    }
                    Spacer(Modifier.height(10.dp))
                    RRTextInput(nameIn, { nameIn = it }, "Name (e.g. Supabase Prod)")
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(pgUriIn, { pgUriIn = it }, "Postgres URI (postgresql://...)", visualTransformation = PasswordVisualTransformation())
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(supaUrlIn, { supaUrlIn = it }, "OR Project URL (https://ref.supabase.co)")
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(supaKeyIn, { supaKeyIn = it }, "Service Role Key", visualTransformation = PasswordVisualTransformation())
                } else if (addProvider == "turso") {
                    RRTextInput(nameIn, { nameIn = it }, "Name (e.g. Turso Edge)")
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(tursoUrlIn, { tursoUrlIn = it }, "libsql://db-org.turso.io")
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(tursoTokIn, { tursoTokIn = it }, "Turso Auth Token", visualTransformation = PasswordVisualTransformation())
                } else {
                    RRTextInput(nameIn, { nameIn = it }, "Name (e.g. Atlas Failover)")
                    Spacer(Modifier.height(6.dp))
                    RRTextInput(mongoUriIn, { mongoUriIn = it }, "mongodb+srv://...", visualTransformation = PasswordVisualTransformation())
                }

                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(0 to "Manual", 60 to "1h", 360 to "6h", 1440 to "24h").forEach { (mins, lbl) ->
                        RRChip(lbl, addScheduleMin == mins, { addScheduleMin = mins }, RrColors.Info)
                    }
                }
                Spacer(Modifier.height(6.dp))
                RRGroupedList(horizontalPadding = 0.dp) {
                    RRSystemSettingRow(stringResource(R.string.ext_backup_mirror), checked = addMirror, onCheckedChange = { addMirror = it })
                    RRSystemSettingRow(stringResource(R.string.ext_backup_set_default), checked = addDefault, onCheckedChange = { addDefault = it })
                }
                Spacer(Modifier.height(10.dp))
                RRButtonPrimary(stringResource(R.string.action_save), onClick = {
                    scope.launch {
                        val body = mutableMapOf<String, Any?>(
                            "provider" to addProvider,
                            "name" to nameIn.trim(),
                            "scheduleIntervalMinutes" to addScheduleMin,
                            "mirrorAllBackups" to addMirror,
                            "isDefault" to addDefault
                        )
                        when (addProvider) {
                            "supabase" -> {
                                if (pgUriIn.isNotBlank()) body["postgresUri"] = pgUriIn.trim()
                                if (supaUrlIn.isNotBlank()) body["supabaseUrl"] = supaUrlIn.trim()
                                if (supaKeyIn.isNotBlank()) body["serviceRoleKey"] = supaKeyIn.trim()
                            }
                            "turso" -> {
                                body["tursoUrl"] = tursoUrlIn.trim()
                                body["tursoAuthToken"] = tursoTokIn.trim()
                            }
                            else -> body["mongoUri"] = mongoUriIn.trim()
                        }
                        runCatching { app.hubApi.createExternalBackupTarget(body) }
                            .onSuccess {
                                showAddForm = false
                                pgUriIn = ""; supaKeyIn = ""; tursoTokIn = ""; mongoUriIn = ""; nameIn = ""
                                onMessage("External backup target saved")
                                refreshAll()
                            }.onFailure { onError(it.message ?: "Failed to save target") }
                    }
                }, modifier = Modifier.fillMaxWidth())
            }
        }

        if (targets.isEmpty()) {
            RREmptyState(Icons.Outlined.CloudUpload, "No External Databases", "Add Supabase, Turso, or MongoDB Atlas above.")
        } else {
            var secCount = 0
            targets.forEach { tg ->
                val tid = tg["id"]?.toString().orEmpty()
                val isDef = tg["isDefault"] == true
                if (!isDef) secCount++
                val prov = tg["provider"]?.toString().orEmpty().uppercase()
                val st = tg["lastStatus"]?.toString() ?: "never"
                val lastAtStr = tg["lastBackupAt"]?.toString().orEmpty()
                val lastMs = remember(lastAtStr) { runCatching { Instant.parse(lastAtStr).toEpochMilli() }.getOrDefault(0L) }
                val localTime = if (lastMs > 0L) LocaleAndTimeHelper.formatTimestamp(lastMs, savedTz, savedLang) else "Never"
                val mirror = tg["mirrorAllBackups"] == true

                RRFlatSection(
                    title = "${tg["name"] ?: prov} · $prov",
                    subtitle = "${tg["displaySummary"] ?: ""} · $localTime",
                    action = {
                        StatusPill(
                            if (isDef) stringResource(R.string.ext_backup_default_badge) else "#$secCount ${stringResource(R.string.ext_backup_secondary_badge)}",
                            if (isDef) RrColors.Success else RrColors.Info
                        )
                    }
                ) {
                    Text(
                        text = "Status: ${st.uppercase()}" + (tg["lastError"]?.toString()?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""),
                        style = MaterialTheme.typography.bodySmall,
                        color = if (st == "failed") RrColors.Danger else RrColors.TextSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    if (isDef) {
                        Spacer(Modifier.height(6.dp))
                        RRGroupedList(horizontalPadding = 0.dp) {
                            RRSystemSettingRow(stringResource(R.string.ext_backup_mirror), checked = mirror, onCheckedChange = { next ->
                                scope.launch {
                                    runCatching { app.hubApi.updateExternalBackupTarget(tid, mapOf("mirrorAllBackups" to next)) }
                                        .onSuccess { refreshAll() }
                                        .onFailure { onError(it.message ?: "Update failed") }
                                }
                            })
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        RRButtonSecondary(stringResource(R.string.ext_backup_test), onClick = {
                            scope.launch {
                                runCatching { app.hubApi.testExternalBackupTarget(tid) }
                                    .onSuccess { r -> onMessage("${r["detail"] ?: "OK"} (${r["latencyMs"] ?: 0}ms)") }
                                    .onFailure { onError(it.message ?: "Connection test failed") }
                            }
                        }, modifier = Modifier.weight(1f))
                        if (!isDef) {
                            RRButtonPrimary(stringResource(R.string.ext_backup_set_default), onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.setDefaultExternalBackupTarget(tid) }
                                        .onSuccess { onMessage("Promoted to Primary Default"); refreshAll() }
                                        .onFailure { onError(it.message ?: "Failed") }
                                }
                            }, modifier = Modifier.weight(1f))
                        }
                        RRButtonSecondary(stringResource(R.string.ext_backup_delete), contentColor = RrColors.Danger, onClick = {
                            scope.launch {
                                runCatching { app.hubApi.deleteExternalBackupTarget(tid) }
                                    .onSuccess { onMessage("Deleted target"); refreshAll() }
                                    .onFailure { onError(it.message ?: "Delete failed") }
                            }
                        })
                    }
                }
            }
        }

        if (snapshots.isNotEmpty()) {
            RRFlatSection(title = stringResource(R.string.ext_backup_snapshots), subtitle = "${snapshots.size} snapshot(s) across configured DBs") {
                snapshots.forEach { s ->
                    val sid = s["id"]?.toString().orEmpty()
                    val created = s["createdAt"]?.toString().orEmpty()
                    val ms = remember(created) { runCatching { Instant.parse(created).toEpochMilli() }.getOrDefault(0L) }
                    val localTs = if (ms > 0L) LocaleAndTimeHelper.formatTimestamp(ms, savedTz, savedLang) else created
                    @Suppress("UNCHECKED_CAST")
                    val locs = (s["targets"] as? List<Map<*, *>>).orEmpty()
                    val firstTid = locs.firstOrNull()?.get("targetId")?.toString()
                    Column(modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                        Text(sid, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.titleSmall, color = RrColors.Info)
                        Text(
                            "$localTs · ${s["sizeBytes"] ?: 0} B · ${locs.joinToString(", ") { it["provider"]?.toString().orEmpty().uppercase() }}",
                            style = MaterialTheme.typography.bodySmall,
                            color = RrColors.TextSecondary
                        )
                        Spacer(Modifier.height(4.dp))
                        RRButtonSecondary(stringResource(R.string.ext_backup_restore), enabled = selectedNode != null, onClick = {
                            confirmRestoreSnapId = sid to firstTid
                        }, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }
}
