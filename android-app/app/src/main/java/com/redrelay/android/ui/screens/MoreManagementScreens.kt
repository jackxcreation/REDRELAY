package com.redrelay.android.ui.screens

import com.redrelay.android.core.LocaleAndTimeHelper
import com.redrelay.android.R
import androidx.compose.ui.res.stringResource
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.HelpOutline
import androidx.compose.material.icons.outlined.CloudQueue
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.Verified
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.google.gson.GsonBuilder
import com.redrelay.android.RedRelayApp
import com.redrelay.android.core.ConfigManager
import com.redrelay.android.ui.InAppOAuthDialog
import com.redrelay.android.ui.PermissionStatusSnapshot
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.SecureWindowEffect
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRCheckbox
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRElevatedPanel
import com.redrelay.android.ui.design.RREmptyState
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRLoadingSkeleton
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRSegmentedControl
import com.redrelay.android.ui.design.RRSlider
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrLivePulsePill
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.RrPullToRefresh
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.state.LiveUiCache
import com.redrelay.android.ui.state.RedRelayUiState
import com.redrelay.android.ui.state.RedRelayViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private enum class TokensTab(val label: String) {
    DBS("Databases 0-31"),
    TOKENS("API Tokens"),
    APPS("Connected Apps"),
    FIREWALL("IP Firewall")
}

private val DB_PROVISION_TEMPLATES = listOf(
    "ecom_sessions" to "E-Com Sessions",
    "rate_auth" to "Rate Limit / Auth",
    "ai_cache" to "AI Cache",
    "job_queue" to "Job Queue",
    "analytics_ro" to "Analytics RO"
)

private val TOKEN_PRESETS = listOf(
    "ecom_backend" to "E-Com API",
    "analytics_ro" to "Analytics RO",
    "cache_worker" to "Cache Worker",
    "ci_ephemeral" to "CI Ephemeral"
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun TokensAndAppsScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }
    val node = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    var section by remember { mutableStateOf(TokensTab.DBS) }
    val tokCacheKey = "tokens_apps_${node?.nodeId ?: "none"}"
    var dbsList by remember(tokCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$tokCacheKey:dbs") ?: emptyList()) }
    var tokens by remember(tokCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$tokCacheKey:tokens") ?: emptyList()) }
    var appsList by remember(tokCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$tokCacheKey:apps") ?: emptyList()) }
    var blocklist by remember(tokCacheKey) { mutableStateOf<List<String>>(LiveUiCache.get("$tokCacheKey:block") ?: emptyList()) }
    var allowlist by remember(tokCacheKey) { mutableStateOf<List<String>>(LiveUiCache.get("$tokCacheKey:allow") ?: emptyList()) }
    var recentBlocks by remember(tokCacheKey) { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$tokCacheKey:recent") ?: emptyList()) }
    var callerIp by remember(tokCacheKey) { mutableStateOf<String?>(LiveUiCache.get("$tokCacheKey:ip")) }
    var strictAllow by remember(tokCacheKey) { mutableStateOf(LiveUiCache.get<Boolean>("$tokCacheKey:strict") == true) }

    // DB management dialogs
    var editDbIdx by remember { mutableStateOf<Int?>(null) }
    var editDbName by remember { mutableStateOf("") }
    var editDbDesc by remember { mutableStateOf("") }
    var editDbEnv by remember { mutableStateOf("prod") }
    var editDbTemplate by remember { mutableStateOf("ecom_sessions") }
    var editDbProtected by remember { mutableStateOf(false) }
    var cloneFromDb by remember { mutableStateOf("0") }
    var cloneToDb by remember { mutableStateOf("1") }
    var clonePrefix by remember { mutableStateOf("") }
    var showDbImportSheet by remember { mutableStateOf(false) }
    var dbImportTarget by remember { mutableIntStateOf(0) }
    var showRecipesSheet by remember { mutableStateOf(false) }

    // Advanced token creation & policy editing
    var tokName by remember { mutableStateOf("") }
    var tokDbs by remember { mutableStateOf("0") }
    var tokPrefix by remember { mutableStateOf("") }
    var tokRole by remember { mutableStateOf("readwrite") }
    var tokRateLimit by remember { mutableStateOf("600") }
    var tokExpiresDays by remember { mutableIntStateOf(0) }
    var tokAllowedIps by remember { mutableStateOf("") }
    var tokDesc by remember { mutableStateOf("") }
    var tokTags by remember { mutableStateOf("") }
    var tokCustom by remember { mutableStateOf("") }
    var tokRelayPolicy by remember { mutableStateOf("auto") }
    var tokAllowedContinents by remember { mutableStateOf("") }
    var tokAllowedCountries by remember { mutableStateOf("") }
    var showAdvancedTokenFields by remember { mutableStateOf(false) }

    var editingToken by remember { mutableStateOf<Map<*, *>?>(null) }
    var editTokDbs by remember { mutableStateOf("") }
    var editTokPrefix by remember { mutableStateOf("") }
    var editTokRate by remember { mutableStateOf("") }
    var editTokIps by remember { mutableStateOf("") }
    var editTokDesc by remember { mutableStateOf("") }
    var confirmBulkRevoke by remember { mutableStateOf(false) }

    var verifyUriInput by remember { mutableStateOf("") }
    var verifyResult by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var prefixTestTokenId by remember { mutableStateOf<String?>(null) }
    var prefixTestTokenName by remember { mutableStateOf("") }
    var prefixTestCmd by remember { mutableStateOf("SET ecom:cart:1 ok") }
    var prefixTestResult by remember { mutableStateOf<String?>(null) }
    var revealedUri by remember { mutableStateOf<String?>(null) }
    var fwIpInput by remember { mutableStateOf("") }
    var broadcastMsg by remember { mutableStateOf("") }
    var disconnectIpFilter by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    val saveExport = rememberExportSaver(
        onSaved = { msg = it },
        onError = { err = it }
    )

    suspend fun refreshAll(silent: Boolean = true) {
        if (!uiState.authenticated || node == null) return
        if (silent && syncInFlight) return
        val isCold = dbsList.isEmpty() && tokens.isEmpty() && appsList.isEmpty()
        if (!silent && isCold) { loading = true; err = null }
        syncInFlight = true
        try {
            coroutineScope {
                val dbsDef = async { runCatching { app.hubApi.getDbsLiveSync(node.nodeId) } }
                val tokDef = async { runCatching { app.hubApi.getTokensOverview(node.nodeId) } }
                val appsDef = async { runCatching { app.hubApi.getAppsOverview(node.nodeId) } }

                val errors = mutableListOf<String>()
                dbsDef.await().onSuccess { res ->
                    @Suppress("UNCHECKED_CAST")
                    val nextDbs = (res["dbs"] as? List<Map<*, *>>).orEmpty()
                    dbsList = nextDbs
                    LiveUiCache.put("$tokCacheKey:dbs", nextDbs)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load DBs")
                }
                tokDef.await().onSuccess { res ->
                    @Suppress("UNCHECKED_CAST")
                    val nextToks = (res["tokens"] as? List<Map<*, *>>).orEmpty()
                    tokens = nextToks
                    LiveUiCache.put("$tokCacheKey:tokens", nextToks)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load tokens")
                }
                appsDef.await().onSuccess { res ->
                    @Suppress("UNCHECKED_CAST")
                    val nextApps = (res["connections"] as? List<Map<*, *>>).orEmpty()
                    appsList = nextApps
                    LiveUiCache.put("$tokCacheKey:apps", nextApps)
                    val fw = res["firewall"] as? Map<*, *>
                    @Suppress("UNCHECKED_CAST")
                    val bl = (fw?.get("blocklist") as? List<String>).orEmpty()
                    @Suppress("UNCHECKED_CAST")
                    val al = (fw?.get("allowlist") as? List<String>).orEmpty()
                    @Suppress("UNCHECKED_CAST")
                    val rb = (fw?.get("recentBlocks") as? List<Map<*, *>>).orEmpty()
                    blocklist = bl; allowlist = al; recentBlocks = rb
                    callerIp = (res["callerIp"] ?: fw?.get("callerIp"))?.toString()
                    strictAllow = fw?.get("strictAllowlist") == true
                    LiveUiCache.put("$tokCacheKey:block", bl)
                    LiveUiCache.put("$tokCacheKey:allow", al)
                    LiveUiCache.put("$tokCacheKey:recent", rb)
                    LiveUiCache.put("$tokCacheKey:ip", callerIp)
                    LiveUiCache.put("$tokCacheKey:strict", strictAllow)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load apps")
                }
                lastSyncedAtMs = System.currentTimeMillis()
                if (!silent && errors.isNotEmpty()) err = errors.joinToString(" · ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) err = e.message ?: "Failed to refresh tokens and apps"
        } finally {
            loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(node?.nodeId) { refreshAll(silent = dbsList.isNotEmpty() || tokens.isNotEmpty()) }

    LaunchedEffect(uiState.authenticated, node?.nodeId, liveEnabled) {
        if (!uiState.authenticated || node == null || !liveEnabled) return@LaunchedEffect
        while (true) {
            delay(5000L)
            refreshAll(silent = true)
        }
    }

    if (showRecipesSheet && node != null) {
        SdkSnippetsAndRecipesSheet(
            hubBaseUrl = uiState.config.hubUrl,
            nodeId = node.nodeId,
            dbIndex = editDbIdx ?: 0,
            tokenOrUriHint = revealedUri.orEmpty(),
            onDismiss = { showRecipesSheet = false }
        )
    }

    if (showDbImportSheet && node != null) {
        DbImportSheet(
            app = app,
            useRemote = true,
            remoteNodeId = node.nodeId,
            db = dbImportTarget,
            onImported = { msg = it; scope.launch { refreshAll() } },
            onDismiss = { showDbImportSheet = false }
        )
    }

    if (editDbIdx != null && node != null) {
        val dbNum = editDbIdx!!
        RRBottomSheet("Configure DB $dbNum", node.nodeName, onDismiss = { editDbIdx = null }) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                RRTextInput(editDbName, { editDbName = it }, "Database Label")
                RRTextInput(editDbDesc, { editDbDesc = it }, "Description (Optional)")
                Text("1-Click Provision Template", style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    DB_PROVISION_TEMPLATES.forEach { (id, lbl) ->
                        RRChip(lbl, editDbTemplate == id, { editDbTemplate = id }, RrColors.Info)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary("Save DB Info", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.configureDb(node.nodeId, dbNum, editDbName.trim(), editDbDesc.trim(), false) }
                                .onSuccess { editDbIdx = null; msg = "DB $dbNum updated"; refreshAll() }
                                .onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary("Provision ($editDbTemplate)", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.quickProvisionDb(node.nodeId, dbNum, editDbName.ifBlank { "db$dbNum" }, editDbTemplate) }
                                .onSuccess {
                                    editDbIdx = null
                                    revealedUri = it["envLine"]?.toString() ?: it["connectionUri"]?.toString()
                                    section = TokensTab.TOKENS
                                    msg = "Provisioned DB $dbNum ($editDbTemplate)"
                                    refreshAll()
                                }.onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                }
                Text("DB Guard & Environment", style = MaterialTheme.typography.labelLarge)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("prod", "staging", "dev").forEach { e ->
                        RRChip(e.uppercase(), editDbEnv == e, { editDbEnv = e }, RrColors.Warning)
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonSecondary("Ping DB $dbNum", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.pingDb(node.nodeId, dbNum) }
                                .onSuccess { msg = "DB $dbNum PONG (${it["ms"] ?: "--"}ms)" }
                                .onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary(if (editDbProtected) "Unlock DB" else "Lock DB", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.protectDb(node.nodeId, dbNum, !editDbProtected, editDbEnv) }
                                .onSuccess { editDbProtected = !editDbProtected; msg = "Updated DB $dbNum guard"; refreshAll() }
                                .onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonSecondary("Export DB $dbNum JSON", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.nodeAdminOp(node.nodeId, "db_export", mapOf("db" to dbNum)) }
                                .onSuccess { res ->
                                    saveExport("redrelay-db$dbNum.json", prettyGson.toJson(res))
                                }.onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary("Import JSON", onClick = {
                        dbImportTarget = dbNum
                        editDbIdx = null
                        showDbImportSheet = true
                    }, modifier = Modifier.weight(1f))
                }
                RRButtonSecondary("Reset DB Metadata", contentColor = RrColors.Warning, onClick = {
                    scope.launch {
                        runCatching { app.hubApi.resetDbMeta(node.nodeId, dbNum) }
                            .onSuccess { editDbIdx = null; msg = "Reset DB $dbNum metadata"; refreshAll() }
                            .onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
            }
        }
    }

    if (editingToken != null && node != null) {
        val tok = editingToken!!
        val tid = (tok["id"] ?: tok["tokenId"] ?: tok["_id"])?.toString().orEmpty()
        RRBottomSheet("Edit Token Policy", tok["name"]?.toString() ?: tid, onDismiss = { editingToken = null }) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                RRTextInput(editTokDbs, { editTokDbs = it }, "Allowed DBs (e.g. 0,1,2)")
                RRTextInput(editTokPrefix, { editTokPrefix = it }, "Key Prefix (e.g. ecom:)")
                RRTextInput(editTokRate, { editTokRate = it.filter { c -> c.isDigit() } }, "Rate Limit (req/min)")
                RRTextInput(editTokIps, { editTokIps = it }, "Allowed IPs (comma separated)")
                RRTextInput(editTokDesc, { editTokDesc = it }, "Description")
                RRButtonPrimary("Save Policy", onClick = {
                    val dbs = editTokDbs.split(",").mapNotNull { it.trim().toIntOrNull() }.filter { it in 0..31 }.ifEmpty { listOf(0) }
                    scope.launch {
                        val patch = mapOf(
                            "allowedDbs" to dbs,
                            "keyPrefix" to editTokPrefix.trim(),
                            "rateLimitPerMin" to (editTokRate.toIntOrNull() ?: 600),
                            "allowedIps" to editTokIps.trim(),
                            "description" to editTokDesc.trim()
                        )
                        runCatching { app.hubApi.patchTokenPolicy(node.nodeId, tid, patch) }
                            .onSuccess { editingToken = null; msg = "Token policy updated"; refreshAll() }
                            .onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
            }
        }
    }

    if (!revealedUri.isNullOrBlank()) {
        RRBottomSheet("Generated REDRELAY_URI (Shown Once)", "Copy and store securely in your app environment", onDismiss = { revealedUri = null }) {
            SecureWindowEffect()
            Text(revealedUri!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("Copy URI", icon = Icons.Outlined.ContentCopy, containerColor = RrColors.Success, onClick = {
                    SecureClipboard.copySensitive(context, "REDRELAY_URI", revealedUri!!)
                    msg = "Copied to clipboard (auto-clears in 60s)"
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Code Snippets", onClick = { showRecipesSheet = true })
            }
        }
    }

    if (prefixTestTokenId != null && node != null) {
        val testTid = prefixTestTokenId!!
        RRBottomSheet("Test Token Policy", prefixTestTokenName, onDismiss = { prefixTestTokenId = null; prefixTestResult = null }) {
            Text(
                "Dry-run a Redis command against this token's role + key-prefix policy on the hub. Nothing is executed on Redis.",
                style = MaterialTheme.typography.bodySmall
            )
            Spacer(Modifier.height(8.dp))
            RRTextInput(prefixTestCmd, { prefixTestCmd = it }, "Redis Command (e.g. SET ecom:cart:1 ok)")
            Spacer(Modifier.height(10.dp))
            RRButtonPrimary("Test Policy", onClick = {
                if (prefixTestCmd.isBlank()) return@RRButtonPrimary
                scope.launch {
                    runCatching { app.hubApi.testTokenPrefix(node.nodeId, testTid, prefixTestCmd.trim()) }
                        .onSuccess { res ->
                            val allowed = res["allowed"] == true
                            prefixTestResult = (if (allowed) "ALLOWED: " else "BLOCKED: ") +
                                (res["reason"]?.toString() ?: "No reason returned by hub")
                        }
                        .onFailure { err = it.message }
                }
            }, modifier = Modifier.fillMaxWidth())
            if (!prefixTestResult.isNullOrBlank()) {
                Spacer(Modifier.height(10.dp))
                Text(
                    prefixTestResult!!,
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (prefixTestResult!!.startsWith("ALLOWED")) RrColors.Success else RrColors.Danger
                )
            }
        }
    }

    if (confirmBulkRevoke && node != null) {
        RRConfirmationDialog(
            title = "Revoke ALL ${tokens.size} Tokens on ${node.nodeName}?",
            message = "Disconnects every client using jrt_ tokens scoped to this node.",
            confirmLabel = "Revoke All",
            destructive = true,
            onDismiss = { confirmBulkRevoke = false },
            onConfirm = {
                confirmBulkRevoke = false
                scope.launch {
                    runCatching { app.hubApi.bulkRevokeTokens(node.nodeId, revokeAll = true) }
                        .onSuccess { msg = "All node tokens revoked"; refreshAll() }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    val tokensListState = rememberLazyListState()
    val tokensScrolled by remember(tokensListState) { derivedStateOf { tokensListState.firstVisibleItemIndex > 0 || tokensListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Databases, Tokens & Apps",
            subtitle = node?.nodeName ?: "No active node",
            elevatedOnScroll = tokensScrolled,
            onBack = onBack,
            trailingActions = {
                if (uiState.authenticated && node != null) {
                    RrLivePulsePill(
                        isLive = liveEnabled,
                        isSyncing = syncInFlight,
                        lastSyncedAtMs = lastSyncedAtMs,
                        onToggle = { liveEnabled = !liveEnabled }
                    )
                }
                RRButtonSecondary("Recipes", onClick = { showRecipesSheet = true })
            }
        )

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { refreshAll(silent = false) } },
            enabled = uiState.authenticated && node != null,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = tokensListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { refreshAll() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            if (!uiState.authenticated || node == null) {
                item { RREmptyState(Icons.Outlined.Key, "Sign In Required", "Select an active node to manage DB 0-31, tokens, and firewall.") }
                return@LazyColumn
            }

            if (loading && dbsList.isEmpty() && tokens.isEmpty() && appsList.isEmpty()) {
                item { RRLoadingSkeleton(3) }
            }

            item {
                RRSubNavigation(
                    tabs = listOf(
                        TokensTab.DBS to "DBs (${dbsList.count { (it["keys"] as? Number)?.toLong() ?: 0L > 0 }})",
                        TokensTab.TOKENS to "Tokens (${tokens.size})",
                        TokensTab.APPS to "Apps (${appsList.size})",
                        TokensTab.FIREWALL to "Firewall (${blocklist.size})"
                    ),
                    selected = section,
                    onSelect = { section = it }
                )
            }

            when (section) {
                TokensTab.DBS -> {
                    item {
                        RRFlatSection(title = "Cross-DB Migration & Import", subtitle = "Clone keys between logical DBs or restore JSON snapshots") {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(cloneFromDb, { cloneFromDb = it.filter { c -> c.isDigit() } }, "From DB", modifier = Modifier.weight(0.28f))
                                RRTextInput(cloneToDb, { cloneToDb = it.filter { c -> c.isDigit() } }, "To DB", modifier = Modifier.weight(0.28f))
                                RRTextInput(clonePrefix, { clonePrefix = it }, "Add Prefix", modifier = Modifier.weight(0.44f))
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Clone Keys", onClick = {
                                    val from = cloneFromDb.toIntOrNull()?.coerceIn(0, 31) ?: 0
                                    val to = cloneToDb.toIntOrNull()?.coerceIn(0, 31) ?: 1
                                    scope.launch {
                                        runCatching { app.hubApi.cloneDb(node.nodeId, from, to, prefixAdd = clonePrefix.trim()) }
                                            .onSuccess { msg = "Cloned ${it["cloned"] ?: 0} keys DB $from to DB $to"; refreshAll() }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Import DB JSON", onClick = {
                                    dbImportTarget = cloneFromDb.toIntOrNull()?.coerceIn(0, 31) ?: 0
                                    showDbImportSheet = true
                                }, modifier = Modifier.weight(1f))
                            }
                        }
                    }

                    item {
                        RRFlatSection(title = "Logical Databases (DB 0-31)", subtitle = "Tap any DB to rename, ping, lock, provision, export or import") { Spacer(Modifier.height(0.dp)) }
                        RRGroupedList {
                            dbsList.forEachIndexed { idx, d ->
                                if (idx > 0) RRDivider()
                                val dbIdx = (d["db"] as? Number)?.toInt() ?: idx
                                val keysCnt = (d["keys"] as? Number)?.toLong() ?: 0L
                                val dbName = d["name"]?.toString() ?: "Database #$dbIdx"
                                Row(
                                    modifier = Modifier.fillMaxWidth().clickable {
                                        editDbIdx = dbIdx
                                        editDbName = dbName
                                        editDbDesc = d["desc"]?.toString().orEmpty()
                                        editDbProtected = d["protected"] == true
                                    }.padding(horizontal = 14.dp, vertical = 11.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text("DB $dbIdx • $dbName", style = MaterialTheme.typography.titleSmall)
                                        Text("$keysCnt keys • Expires: ${d["expires"] ?: 0} ${d["env"]?.let { "• ${it.toString().uppercase()}" } ?: ""}", style = MaterialTheme.typography.bodySmall)
                                    }
                                    if (d["protected"] == true) StatusPill("LOCKED", RrColors.Warning)
                                    else StatusPill("$keysCnt KEYS", if (keysCnt > 0) RrColors.Success else RrColors.TextTertiary)
                                }
                            }
                        }
                    }
                }

                TokensTab.TOKENS -> {
                    item {
                        RRFlatSection(title = "Token Presets & Create jrt_ Token") {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                TOKEN_PRESETS.forEach { (pid, plbl) ->
                                    RRChip(plbl, false, {
                                        when (pid) {
                                            "ecom_backend" -> { tokName = "ecom_backend"; tokDbs = "0,1"; tokRole = "readwrite"; tokPrefix = "ecom:"; tokRateLimit = "1200" }
                                            "analytics_ro" -> { tokName = "analytics_ro"; tokDbs = "0"; tokRole = "readonly"; tokPrefix = ""; tokRateLimit = "300" }
                                            "cache_worker" -> { tokName = "cache_worker"; tokDbs = "2"; tokRole = "readwrite"; tokPrefix = "cache:"; tokRateLimit = "2400" }
                                            else -> { tokName = "ci_ephemeral"; tokDbs = "5"; tokRole = "readwrite"; tokPrefix = "ci:"; tokExpiresDays = 7 }
                                        }
                                    }, RrColors.Info)
                                }
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(tokName, { tokName = it }, "App Name (e.g. billing_api)")
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(tokDbs, { tokDbs = it }, "DBs (0,1)", modifier = Modifier.weight(1f))
                                RRTextInput(tokPrefix, { tokPrefix = it }, "Key Prefix (opt)", modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRChip("Read + Write", tokRole == "readwrite", { tokRole = "readwrite" }, RrColors.Success)
                                RRChip("Read Only", tokRole == "readonly", { tokRole = "readonly" }, RrColors.Warning)
                                RRChip(if (showAdvancedTokenFields) "Hide Advanced" else "Advanced", showAdvancedTokenFields, { showAdvancedTokenFields = !showAdvancedTokenFields }, RrColors.Info)
                            }
                            if (showAdvancedTokenFields) {
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRTextInput(tokRateLimit, { tokRateLimit = it.filter { c -> c.isDigit() } }, "Rate/min", modifier = Modifier.weight(0.42f))
                                    RRTextInput(tokAllowedIps, { tokAllowedIps = it }, "IP Allowlist (opt)", modifier = Modifier.weight(0.58f))
                                }
                                Spacer(Modifier.height(6.dp))
                                Text("Token Expiry", style = MaterialTheme.typography.labelMedium)
                                RRFilterBar(
                                    options = listOf(0 to "Never", 7 to "7d", 30 to "30d", 90 to "90d", 365 to "1y").map { FilterChipOption(it.first, it.second) },
                                    selected = tokExpiresDays,
                                    onSelect = { tokExpiresDays = it }
                                )
                                Spacer(Modifier.height(6.dp))
                                RRTextInput(tokDesc, { tokDesc = it }, "Description (opt)")
                                Spacer(Modifier.height(6.dp))
                                RRTextInput(tokTags, { tokTags = it }, "Tags (comma separated, opt)")
                                Spacer(Modifier.height(6.dp))
                                Text("Mesh Relay Policy", style = MaterialTheme.typography.labelMedium)
                                RRFilterBar(
                                    options = listOf("auto" to "Auto", "official_only" to "Official Only", "strict_two_hop" to "2-Hop Blind").map { FilterChipOption(it.first, it.second) },
                                    selected = tokRelayPolicy,
                                    onSelect = { tokRelayPolicy = it }
                                )
                                Spacer(Modifier.height(6.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRTextInput(tokAllowedContinents, { tokAllowedContinents = it }, "Continents (EU,NA)", modifier = Modifier.weight(1f))
                                    RRTextInput(tokAllowedCountries, { tokAllowedCountries = it }, "Countries (US,DE)", modifier = Modifier.weight(1f))
                                }
                                Spacer(Modifier.height(6.dp))
                                RRTextInput(tokCustom, { tokCustom = it }, "Custom jrt_ Secret (opt)")
                            }
                            Spacer(Modifier.height(10.dp))
                            RRButtonPrimary("Generate REDRELAY_URI", onClick = {
                                val dbs = tokDbs.split(",").mapNotNull { it.trim().toIntOrNull() }.filter { it in 0..31 }.ifEmpty { listOf(0) }
                                scope.launch {
                                    runCatching {
                                        app.hubApi.createTokenAdvanced(
                                            nodeId = node.nodeId,
                                            name = tokName.ifBlank { "app_token" },
                                            dbs = dbs,
                                            role = tokRole,
                                            keyPrefix = tokPrefix.trim(),
                                            rateLimitPerMin = tokRateLimit.toIntOrNull() ?: 600,
                                            expiresInDays = tokExpiresDays,
                                            allowedIps = tokAllowedIps.trim(),
                                            description = tokDesc.trim(),
                                            tags = tokTags.trim(),
                                            customToken = tokCustom.trim(),
                                            relayPolicy = tokRelayPolicy,
                                            allowedContinents = tokAllowedContinents.trim(),
                                            allowedCountries = tokAllowedCountries.trim()
                                        )
                                    }.onSuccess { res ->
                                        revealedUri = res["envLine"]?.toString() ?: res["connectionUri"]?.toString()
                                        tokName = ""; tokCustom = ""
                                        refreshAll()
                                    }.onFailure { err = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }

                    // Security Hygiene Overview
                    item {
                        val expiredCount = tokens.count { it["expired"] == true }
                        val openReadWrite = tokens.count { it["role"]?.toString() == "readwrite" && it["keyPrefix"]?.toString().isNullOrBlank() }
                        RRFlatSection(title = "Token Hygiene & URI Verification") {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                KeyValueRow("Total Active", "${tokens.count { it["paused"] != true }} / ${tokens.size}", RrColors.Info)
                                RRDivider()
                                KeyValueRow("Unscoped Read+Write", "$openReadWrite", if (openReadWrite > 0) RrColors.Warning else RrColors.Success)
                                RRDivider()
                                KeyValueRow("Expired Tokens", "$expiredCount", if (expiredCount > 0) RrColors.Danger else RrColors.Success)
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(verifyUriInput, { verifyUriInput = it }, "redrelay://...", visualTransformation = PasswordVisualTransformation(), modifier = Modifier.weight(1f))
                                RRButtonSecondary("Verify", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.verifyTokenUri(node.nodeId, verifyUriInput.trim()) }
                                            .onSuccess {
                                                verifyResult = it
                                                msg = "URI valid! Live PING ${it["pingMs"] ?: "--"} ms"
                                            }.onFailure { verifyResult = null; err = it.message }
                                    }
                                })
                            }
                            if (verifyResult != null) {
                                Spacer(Modifier.height(6.dp))
                                Text(
                                    "Checklist: role=${verifyResult?.get("role") ?: "--"} • dbs=${verifyResult?.get("allowedDbs") ?: "--"} • prefix=${verifyResult?.get("keyPrefix") ?: "*"} • PING=${verifyResult?.get("pingMs") ?: "--"}ms",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = RrColors.Success
                                )
                            }
                        }
                    }

                    if (tokens.isNotEmpty()) {
                        item {
                            RRFlatSection(
                                title = "Issued Tokens (${tokens.size})",
                                action = {
                                    RRButtonSecondary("Revoke All", contentColor = RrColors.Danger, onClick = { confirmBulkRevoke = true })
                                }
                            ) { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                tokens.forEachIndexed { idx, t ->
                                    if (idx > 0) RRDivider()
                                    val tid = (t["id"] ?: t["tokenId"] ?: t["_id"])?.toString().orEmpty()
                                    val paused = t["paused"] == true
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                            Text(t["name"]?.toString() ?: "Token", style = MaterialTheme.typography.titleSmall)
                                            StatusPill(if (paused) "PAUSED" else (t["role"]?.toString()?.uppercase() ?: "RW"), if (paused) RrColors.Warning else RrColors.Success)
                                        }
                                        Text(
                                            "${t["tokenPrefix"] ?: ""} • DBs ${t["allowedDbs"] ?: "[0]"} • Rate ${t["rateLimitPerMin"] ?: 600}/m ${t["keyPrefix"]?.toString()?.takeIf { it.isNotBlank() }?.let { "• prefix=$it" } ?: ""}",
                                            style = MaterialTheme.typography.labelMedium
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            RRButtonSecondary(if (paused) "Resume" else "Pause", onClick = {
                                                scope.launch { runCatching { app.hubApi.pauseToken(node.nodeId, tid) }.onSuccess { refreshAll() } }
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Edit", onClick = {
                                                editingToken = t
                                                editTokDbs = (t["allowedDbs"] as? List<*>)?.joinToString(",") ?: "0"
                                                editTokPrefix = t["keyPrefix"]?.toString().orEmpty()
                                                editTokRate = (t["rateLimitPerMin"] ?: 600).toString()
                                                editTokIps = (t["allowedIps"] as? List<*>)?.joinToString(",") ?: t["allowedIps"]?.toString().orEmpty()
                                                editTokDesc = t["description"]?.toString().orEmpty()
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Rotate", onClick = {
                                                scope.launch { runCatching { app.hubApi.rotateToken(node.nodeId, tid) }.onSuccess { revealedUri = it["envLine"]?.toString() ?: it["connectionUri"]?.toString(); refreshAll() } }
                                            })
                                            RRButtonSecondary("Revoke", contentColor = RrColors.Danger, onClick = {
                                                scope.launch { runCatching { app.hubApi.revokeToken(node.nodeId, tid) }.onSuccess { refreshAll() } }
                                            })
                                        }
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            RRButtonSecondary("Toggle Role", onClick = {
                                                scope.launch { runCatching { app.hubApi.toggleTokenRole(node.nodeId, tid) }.onSuccess { msg = "Updated role"; refreshAll() } }
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Test Prefix", onClick = {
                                                prefixTestTokenId = tid
                                                prefixTestTokenName = t["name"]?.toString() ?: "Token"
                                                prefixTestResult = null
                                            }, modifier = Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                TokensTab.APPS -> {
                    item {
                        val directSessions by app.hubUplink.directPeerManager.sessions.collectAsState()
                        com.redrelay.android.ui.design.ConnectedDirectAppsCard(
                            sessions = directSessions,
                            onKick = { s ->
                                val ok = app.hubUplink.directPeerManager.kickSession(s.sessionId, "Kicked from Android UI")
                                if (ok) {
                                    msg = "Disconnected ${s.appName}"
                                    scope.launch { refreshAll() }
                                }
                            }
                        )
                    }
                    item {
                        RRFlatSection(title = "SDK Client Operations") {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonSecondary("Ping All", onClick = {
                                    scope.launch { runCatching { app.hubApi.pingAllApps(node.nodeId) }.onSuccess { msg = "Pinged all connected clients" }.onFailure { err = it.message } }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Disconnect All", contentColor = RrColors.Danger, onClick = {
                                    scope.launch { runCatching { app.hubApi.disconnectAllApps(node.nodeId, ip = disconnectIpFilter.trim().ifBlank { null }) }.onSuccess { msg = "Disconnected matching sockets"; refreshAll() } }
                                }, modifier = Modifier.weight(1f))
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(disconnectIpFilter, { disconnectIpFilter = it }, "Optional IP filter for Disconnect All")
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(broadcastMsg, { broadcastMsg = it }, "Notice to connected SDKs", modifier = Modifier.weight(1f))
                                RRButtonPrimary("Send", onClick = {
                                    if (broadcastMsg.isBlank()) return@RRButtonPrimary
                                    scope.launch { runCatching { app.hubApi.broadcastAppsNotice(node.nodeId, broadcastMsg.trim()) }.onSuccess { broadcastMsg = ""; msg = "Notice broadcast" } }
                                })
                            }
                        }
                    }
                    if (appsList.isEmpty()) {
                        item { RREmptyState(Icons.Outlined.Key, "No Connected SDKs", "Live WebSocket/HTTP SDK sessions appear here.") }
                    } else {
                        item {
                            RRGroupedList {
                                appsList.forEachIndexed { idx, c ->
                                    if (idx > 0) RRDivider()
                                    val cid = c["connId"]?.toString().orEmpty()
                                    val isDirect = c["transport"]?.toString() == "direct"
                                    val appLabel = (c["app"] ?: c["appName"])?.toString()?.ifBlank { cid } ?: cid
                                    val ip = c["ip"]?.toString().orEmpty()
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Column(modifier = Modifier.weight(1f)) {
                                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                    Text(appLabel, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                                                    if (isDirect) StatusPill("DIRECT", RrColors.Success)
                                                }
                                                Text("Token: ${c["tokenName"] ?: "--"} • IP: ${ip.ifBlank { "--" }}", style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            }
                                            StatusPill("DB ${c["db"] ?: 0}", RrColors.Info)
                                        }
                                        Text(
                                            "Reqs: ${c["reqCount"] ?: c["requests"] ?: 0} • Errors: ${c["errors"] ?: 0} • P95: ${c["p95Ms"] ?: "--"}ms • Bytes: ${c["bytesOut"] ?: 0}",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = RrColors.TextSecondary
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            if (!isDirect) {
                                                RRButtonSecondary("Ping", onClick = { scope.launch { runCatching { app.hubApi.pingAppConnection(node.nodeId, cid) }.onSuccess { msg = "Pinged $appLabel" } } }, modifier = Modifier.weight(1f))
                                            }
                                            RRButtonSecondary("Kick", contentColor = RrColors.Warning, onClick = { scope.launch { runCatching { app.hubApi.disconnectAppConnection(node.nodeId, cid) }.onSuccess { refreshAll() } } }, modifier = Modifier.weight(1f))
                                            if (ip.isNotBlank() && !isDirect) {
                                                RRButtonSecondary("Block IP", contentColor = RrColors.Danger, onClick = {
                                                    scope.launch { runCatching { app.hubApi.updateIpFirewall(node.nodeId, "block_ip", ip) }.onSuccess { msg = "Blocked $ip"; refreshAll() } }
                                                }, modifier = Modifier.weight(1f))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                TokensTab.FIREWALL -> {
                    item {
                        RRFlatSection(title = "IP Firewall Access Control", subtitle = callerIp?.let { "Your current IP: $it" } ?: "Block abusive SDK clients or restrict to allowlist") {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                RRSystemSettingRow(
                                    title = "Strict Allowlist Mode",
                                    subtitle = "Reject IPs not explicitly allowlisted",
                                    checked = strictAllow,
                                    onCheckedChange = { chk ->
                                        val prev = strictAllow
                                        strictAllow = chk
                                        scope.launch {
                                            runCatching { app.hubApi.updateIpFirewall(node.nodeId, "toggle", strictAllowlist = chk) }
                                                .onSuccess { msg = if (chk) "Strict Allowlist enabled" else "Strict Allowlist disabled" }
                                                .onFailure { strictAllow = prev; err = it.message }
                                        }
                                    }
                                )
                            }
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(fwIpInput, { fwIpInput = it }, "IPv4 or IPv6 Address")
                            if (!callerIp.isNullOrBlank()) {
                                Spacer(Modifier.height(6.dp))
                                RRChip("+ Add My IP ($callerIp)", false, {
                                    scope.launch {
                                        runCatching { app.hubApi.updateIpFirewall(node.nodeId, "allow_ip", callerIp!!) }
                                            .onSuccess { msg = "Allowlisted your IP ($callerIp)"; refreshAll() }
                                            .onFailure { err = it.message }
                                    }
                                }, RrColors.Success)
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Block IP", containerColor = RrColors.Danger, onClick = {
                                    scope.launch { runCatching { app.hubApi.updateIpFirewall(node.nodeId, "block_ip", fwIpInput.trim()) }.onSuccess { fwIpInput = ""; refreshAll() } }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Allow IP", onClick = {
                                    scope.launch { runCatching { app.hubApi.updateIpFirewall(node.nodeId, "allow_ip", fwIpInput.trim()) }.onSuccess { fwIpInput = ""; refreshAll() } }
                                }, modifier = Modifier.weight(1f))
                            }
                        }
                    }
                    if (allowlist.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Allowlisted IPs (${allowlist.size})") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                allowlist.forEachIndexed { idx, ip ->
                                    if (idx > 0) RRDivider()
                                    Row(modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Text(ip, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                                        RRButtonSecondary("Remove", onClick = {
                                            scope.launch { runCatching { app.hubApi.updateIpFirewall(node.nodeId, "unallow_ip", ip) }.onSuccess { refreshAll() } }
                                        })
                                    }
                                }
                            }
                        }
                    }
                    if (blocklist.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Blocked IPs (${blocklist.size})") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                blocklist.forEachIndexed { idx, ip ->
                                    if (idx > 0) RRDivider()
                                    Row(modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Text(ip, style = MaterialTheme.typography.labelMedium, color = RrColors.Danger)
                                        RRButtonSecondary("Unblock", onClick = {
                                            scope.launch { runCatching { app.hubApi.updateIpFirewall(node.nodeId, "unblock_ip", ip) }.onSuccess { refreshAll() } }
                                        })
                                    }
                                }
                            }
                        }
                    }
                    if (recentBlocks.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Recent 403 Firewall Denials") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                recentBlocks.take(25).forEachIndexed { idx, rb ->
                                    if (idx > 0) RRDivider()
                                    Column(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
                                        Text("${rb["ip"] ?: "--"} · ${rb["reason"] ?: "Blocked"}", style = MaterialTheme.typography.labelMedium, color = RrColors.Warning)
                                        Text(rb["at"]?.toString()?.take(19)?.replace("T", " ") ?: "", style = MaterialTheme.typography.bodySmall)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        }
    }
}

private enum class IntegTab(val label: String) {
    RENDER("Render Cloud"),
    GITHUB("GitHub Pool"),
    BRIDGE("Bridge & DLQ")
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun IntegrationsScreen(
    uiState: RedRelayUiState,
    initialTab: String = "render",
    onBack: () -> Unit,
    embeddedInFleet: Boolean = false
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()

    var tab by remember(initialTab) {
        mutableStateOf(if (initialTab.equals("github", ignoreCase = true)) IntegTab.GITHUB else IntegTab.RENDER)
    }
    var renderNodes by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("integ:renderNodes") ?: emptyList()) }
    var cloudCreds by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("integ:cloudCreds") ?: emptyList()) }
    var ghStatus by remember { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("integ:ghStatus")) }
    var ghHealth by remember { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("integ:ghHealth")) }
    var ghWorkflows by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("integ:ghWorkflows") ?: emptyList()) }
    var bridgeOps by remember { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("integ:bridgeOps")) }
    var dlqList by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("integ:dlqList") ?: emptyList()) }

    // GitHub OAuth & pool config
    var oauthUrl by remember { mutableStateOf<String?>(null) }
    var patInput by remember { mutableStateOf("") }
    var repoInput by remember { mutableStateOf("") }
    var branchInput by remember { mutableStateOf("main") }
    var ghAutoRotate by remember { mutableStateOf(true) }
    var ghBridgeEnabled by remember { mutableStateOf(true) }
    var ghUseAsBackup by remember { mutableStateOf(false) }
    var ghAlertFail by remember { mutableStateOf(true) }
    var ghAutoClean by remember { mutableStateOf(true) }
    var ghBridgeMongoUri by remember { mutableStateOf("") }
    var ghSlotOverride by remember { mutableStateOf("") }
    var ghRuntimeMin by remember { mutableIntStateOf(60) }
    var ghProfile by remember { mutableStateOf("standard") }
    var ghRunnerMem by remember { mutableStateOf("256mb") }
    var workflowYamlPreview by remember { mutableStateOf<String?>(null) }

    // Render Blueprint & keepalive
    var svcName by remember { mutableStateOf("render-redis") }
    var credAllowedId by remember { mutableStateOf("") }
    var credTtlDays by remember { mutableStateOf("0") }
    var newCloudKey by remember { mutableStateOf<String?>(null) }
    var bpModalData by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var bpSvcName by remember { mutableStateOf("redrelay-render-node") }
    var bpRegion by remember { mutableStateOf("singapore") }
    var bpMaxMem by remember { mutableStateOf("220mb") }
    var runLogsText by remember { mutableStateOf<String?>(null) }
    var tuneNodeId by remember { mutableStateOf<String?>(null) }
    var deployHookUrl by remember { mutableStateOf("") }
    var keepAliveUrlIn by remember { mutableStateOf("") }
    var keepAliveInt by remember { mutableFloatStateOf(5f) }
    var memTuneMb by remember { mutableStateOf("256mb") }
    var memPolicy by remember { mutableStateOf("allkeys-lru") }
    var attachPrimaryId by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var liveEnabled by remember { mutableStateOf(true) }
    var syncInFlight by remember { mutableStateOf(false) }
    var lastSyncedAtMs by remember { mutableLongStateOf(0L) }
    var ghFormSeeded by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    val saveExport = rememberExportSaver(onSaved = { msg = it }, onError = { err = it })

    suspend fun loadData(silent: Boolean = true) {
        if (!uiState.authenticated) return
        if (silent && syncInFlight) return
        val isCold = renderNodes.isEmpty() && ghStatus == null && ghWorkflows.isEmpty()
        if (!silent && isCold) { loading = true; err = null }
        syncInFlight = true
        try {
            coroutineScope {
                val renderDef = async { runCatching { app.hubApi.getRenderOverview() } }
                val credsDef = async { runCatching { app.hubApi.getCloudCredentials() } }
                val ghStatusDef = async { runCatching { app.hubApi.getGithubStatus() } }
                val ghHealthDef = async { runCatching { app.hubApi.getGithubHealth() } }
                val ghWfDef = async { runCatching { app.hubApi.getGithubWorkflows() } }
                val bridgeDef = async { runCatching { app.hubApi.getGithubBridgeOps() } }

                val errors = mutableListOf<String>()
                renderDef.await().onSuccess {
                    @Suppress("UNCHECKED_CAST")
                    val rn = (it["nodes"] as? List<Map<*, *>>).orEmpty()
                    renderNodes = rn
                    LiveUiCache.put("integ:renderNodes", rn)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load Render nodes")
                }
                credsDef.await().onSuccess {
                    @Suppress("UNCHECKED_CAST")
                    val cc = (it["credentials"] as? List<Map<*, *>>).orEmpty()
                    cloudCreds = cc
                    LiveUiCache.put("integ:cloudCreds", cc)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load cloud credentials")
                }
                ghStatusDef.await().onSuccess { st ->
                    ghStatus = st
                    LiveUiCache.put("integ:ghStatus", st)
                    val gh = st["github"] as? Map<*, *>
                    if (gh != null && !ghFormSeeded) {
                        repoInput = listOfNotNull(
                            gh["repoOwner"]?.toString()?.takeIf { it.isNotBlank() },
                            gh["repoName"]?.toString()?.takeIf { it.isNotBlank() }
                        ).joinToString("/").ifBlank { repoInput }
                        branchInput = gh["branch"]?.toString() ?: branchInput
                        ghAutoRotate = gh["autoRotate"] == true || gh["autoRotateEnabled"] == true
                        ghBridgeEnabled = gh["bridgeEnabled"] == true
                        ghUseAsBackup = gh["useAsBackup"] == true
                        ghAlertFail = gh["alertOnFailure"] != false
                        ghAutoClean = gh["autoCleanupFailedRuns"] != false
                        ghFormSeeded = true
                    }
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load GitHub status")
                }
                ghHealthDef.await().onSuccess {
                    ghHealth = it
                    LiveUiCache.put("integ:ghHealth", it)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                }
                ghWfDef.await().onSuccess {
                    @Suppress("UNCHECKED_CAST")
                    val runs = (it["runs"] as? List<Map<*, *>>).orEmpty()
                    ghWorkflows = runs
                    LiveUiCache.put("integ:ghWorkflows", runs)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                }
                bridgeDef.await().onSuccess {
                    bridgeOps = it
                    LiveUiCache.put("integ:bridgeOps", it)
                    @Suppress("UNCHECKED_CAST")
                    val d = (it["dlq"] as? List<Map<*, *>>).orEmpty()
                    dlqList = d
                    LiveUiCache.put("integ:dlqList", d)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                }
                lastSyncedAtMs = System.currentTimeMillis()
                if (!silent && errors.isNotEmpty()) err = errors.joinToString(" · ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) err = e.message ?: "Failed to load integrations"
        } finally {
            loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(uiState.authenticated) { loadData(silent = renderNodes.isNotEmpty() || ghStatus != null) }

    LaunchedEffect(uiState.authenticated, liveEnabled) {
        if (!uiState.authenticated || !liveEnabled) return@LaunchedEffect
        while (true) {
            delay(6000L)
            loadData(silent = true)
        }
    }

    if (!oauthUrl.isNullOrBlank()) {
        InAppOAuthDialog(
            title = "Connect GitHub Runner Account",
            startUrl = oauthUrl!!,
            onCompleted = {
                oauthUrl = null
                msg = "GitHub account connected"
                scope.launch { loadData() }
            },
            onError = { m -> oauthUrl = null; err = m },
            onDismiss = { oauthUrl = null }
        )
    }

    if (bpModalData != null) {
        val yaml = bpModalData?.get("renderYaml")?.toString().orEmpty()
        val docker = bpModalData?.get("dockerfile")?.toString().orEmpty()
        val combined = "# render.yaml\n$yaml\n\n# Dockerfile\n$docker"
        RRBottomSheet("Render Blueprint Generator", "$bpSvcName • $bpRegion", onDismiss = { bpModalData = null }) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(combined, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary("Copy YAML", icon = Icons.Outlined.ContentCopy, onClick = {
                        SecureClipboard.copySensitive(context, "render_yaml", yaml.ifBlank { combined })
                        msg = "Copied render.yaml"
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary("Save File", icon = Icons.Outlined.Download, onClick = {
                        saveExport("render.yaml", yaml.ifBlank { combined })
                    }, modifier = Modifier.weight(1f))
                }
            }
        }
    }

    if (workflowYamlPreview != null) {
        RRBottomSheet("Workflow YAML Preview (v5)", onDismiss = { workflowYamlPreview = null }) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(workflowYamlPreview!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
                RRButtonPrimary("Save redrelay-runner.yml", icon = Icons.Outlined.Download, onClick = {
                    saveExport("redrelay-runner.yml", workflowYamlPreview!!)
                }, modifier = Modifier.fillMaxWidth())
            }
        }
    }

    if (tuneNodeId != null) {
        val nid = tuneNodeId!!
        val primaryCandidates = uiState.nodes.filter { it.nodeId != nid }
        RRBottomSheet("Configure Render Service", nid, onDismiss = { tuneNodeId = null }) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                RRTextInput(keepAliveUrlIn, { keepAliveUrlIn = it }, "Keep-Alive HTTPS URL")
                RRSlider("Keep-Alive Ping Interval", keepAliveInt, "${keepAliveInt.toInt()} min", 2f..14f, { keepAliveInt = it })
                RRButtonPrimary("Save Keep-Alive Schedule", onClick = {
                    scope.launch {
                        runCatching { app.hubApi.toggleRenderKeepaliveFull(nid, keepAliveUrlIn.trim(), keepAliveInt.toInt(), false) }
                            .onSuccess { msg = "Keep-Alive updated (${keepAliveInt.toInt()}m)"; loadData() }
                            .onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
                RRDivider()
                RRTextInput(deployHookUrl, { deployHookUrl = it }, "Deploy Hook HTTPS URL")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRButtonPrimary("Save Deploy Hook", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.setRenderDeployHook(nid, deployHookUrl.trim()) }
                                .onSuccess { msg = "Deploy hook updated"; loadData() }
                                .onFailure { err = it.message }
                        }
                    }, modifier = Modifier.weight(1f))
                    RRButtonSecondary("Clear Hook", contentColor = RrColors.Danger, onClick = {
                        scope.launch {
                            runCatching { app.hubApi.clearRenderDeployHook(nid) }
                                .onSuccess { deployHookUrl = ""; msg = "Deploy hook cleared"; loadData() }
                                .onFailure { err = it.message }
                        }
                    })
                }
                RRDivider()
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRTextInput(memTuneMb, { memTuneMb = it }, "MaxMem (e.g. 256mb)", modifier = Modifier.weight(1f))
                    RRTextInput(memPolicy, { memPolicy = it }, "Policy", modifier = Modifier.weight(1f))
                }
                RRButtonSecondary("Apply Memory Tuning", onClick = {
                    scope.launch {
                        runCatching { app.hubApi.tuneRenderMemory(nid, memTuneMb.trim(), memPolicy.trim()) }
                            .onSuccess { msg = "Render memory tuned: $memTuneMb"; tuneNodeId = null }
                            .onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
                if (primaryCandidates.isNotEmpty()) {
                    RRDivider()
                    Text("Attach as Hot Standby Failover to Primary", style = MaterialTheme.typography.titleSmall)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        primaryCandidates.forEach { pn ->
                            RRChip(pn.nodeName, attachPrimaryId == pn.nodeId, { attachPrimaryId = pn.nodeId }, RrColors.Info)
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonPrimary("Attach & Sync", enabled = attachPrimaryId.isNotBlank(), onClick = {
                            scope.launch {
                                runCatching { app.hubApi.failoverAttachRender(nid, attachPrimaryId, detach = false, syncNow = true) }
                                    .onSuccess { msg = "Attached Render standby to $attachPrimaryId"; loadData() }
                                    .onFailure { err = it.message }
                            }
                        }, modifier = Modifier.weight(1f))
                        RRButtonSecondary("Detach", contentColor = RrColors.Warning, onClick = {
                            scope.launch {
                                runCatching { app.hubApi.failoverAttachRender(nid, attachPrimaryId.ifBlank { primaryCandidates.first().nodeId }, detach = true, syncNow = false) }
                                    .onSuccess { msg = "Detached standby"; loadData() }
                                    .onFailure { err = it.message }
                            }
                        })
                    }
                }
            }
        }
    }

    if (runLogsText != null) {
        RRBottomSheet("Workflow Run Logs", onDismiss = { runLogsText = null }) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                Text(runLogsText!!, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace)
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize()) {
        if (!embeddedInFleet) {
            RRTopAppBar(
                title = "GitHub & Render Cloud",
                subtitle = "Standby runners, keep-alive & rrc_ credentials",
                onBack = onBack,
                trailingActions = {
                    if (uiState.authenticated) {
                        RrLivePulsePill(
                            isLive = liveEnabled,
                            isSyncing = syncInFlight,
                            lastSyncedAtMs = lastSyncedAtMs,
                            onToggle = { liveEnabled = !liveEnabled }
                        )
                    }
                }
            )
        }

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { loadData(silent = false) } },
            enabled = uiState.authenticated,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            if (embeddedInFleet && uiState.authenticated) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = if (tab == IntegTab.RENDER) "Render Cloud Nodes" else "GitHub Runner Pool",
                                style = MaterialTheme.typography.titleMedium
                            )
                            Text(
                                text = if (tab == IntegTab.RENDER) "${renderNodes.size} service(s) · ${cloudCreds.size} rrc_ key(s)"
                                else "${ghWorkflows.size} recent run(s) · ${dlqList.size} DLQ",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextSecondary
                            )
                        }
                        RrLivePulsePill(
                            isLive = liveEnabled,
                            isSyncing = syncInFlight,
                            lastSyncedAtMs = lastSyncedAtMs,
                            onToggle = { liveEnabled = !liveEnabled }
                        )
                    }
                }
            }

            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadData(silent = false) } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            if (!uiState.authenticated) {
                item { RREmptyState(Icons.Outlined.CloudQueue, "Sign In Required", "Sign in to manage Render Cloud and GitHub Actions pools.") }
                return@LazyColumn
            }

            if (loading && renderNodes.isEmpty() && ghWorkflows.isEmpty()) {
                item { RRLoadingSkeleton(3) }
            }

            if (!embeddedInFleet) {
                item {
                    RRSubNavigation(
                        tabs = listOf(
                            IntegTab.RENDER to "Render (${renderNodes.size})",
                            IntegTab.GITHUB to "GitHub (${ghWorkflows.size})",
                            IntegTab.BRIDGE to "Bridge DLQ (${dlqList.size})"
                        ),
                        selected = tab,
                        onSelect = { tab = it }
                    )
                }
            } else if (initialTab.equals("github", ignoreCase = true)) {
                item {
                    RRSubNavigation(
                        tabs = listOf(
                            IntegTab.GITHUB to "Runner Pool (${ghWorkflows.size})",
                            IntegTab.BRIDGE to "Bridge & DLQ (${dlqList.size})"
                        ),
                        selected = if (tab == IntegTab.BRIDGE) IntegTab.BRIDGE else IntegTab.GITHUB,
                        onSelect = { tab = it }
                    )
                }
            }

            when (tab) {
                IntegTab.RENDER -> {
                    item {
                        RenderConnectSection(app, onMessage = { msg = it }, onError = { err = it })
                    }

                    item {
                        RRFlatSection(title = "Service-Scoped rrc_ Credential & Blueprint") {
                            RRTextInput(svcName, { svcName = it }, "Service Name")
                            Spacer(Modifier.height(6.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRTextInput(credAllowedId, { credAllowedId = it }, "Allowed Service ID (opt)", modifier = Modifier.weight(0.62f))
                                RRTextInput(credTtlDays, { credTtlDays = it.filter { c -> c.isDigit() } }, "TTL Days", modifier = Modifier.weight(0.38f))
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Generate rrc_", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.createCloudCredential("render", svcName.trim(), credAllowedId.trim(), credTtlDays.toIntOrNull() ?: 0) }
                                            .onSuccess { newCloudKey = it["envLine"]?.toString(); loadData() }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                RRButtonSecondary("Blueprint YAML", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.getRenderBlueprint(bpSvcName, bpRegion, bpMaxMem) }
                                            .onSuccess { bpModalData = it }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                            }
                            if (!newCloudKey.isNullOrBlank()) {
                                Spacer(Modifier.height(8.dp))
                                Text(newCloudKey!!, style = MaterialTheme.typography.labelMedium, color = RrColors.Success, fontFamily = FontFamily.Monospace)
                            }
                        }
                    }

                    if (renderNodes.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Render Cloud Nodes") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                renderNodes.forEachIndexed { idx, rn ->
                                    if (idx > 0) RRDivider()
                                    val rid = rn["nodeId"]?.toString().orEmpty()
                                    val ka = rn["keepAliveEnabled"] == true
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                            Text(rn["nodeName"]?.toString() ?: rid, style = MaterialTheme.typography.titleSmall)
                                            StatusPill(if (rn["online"] == true) "ONLINE" else "OFFLINE", if (rn["online"] == true) RrColors.Success else RrColors.TextSecondary)
                                        }
                                        var kaLocal by remember(rid, ka) { mutableStateOf(ka) }
                                        RRSystemSettingRow("5-Minute Keep-Alive Ping", checked = kaLocal, onCheckedChange = { enabled ->
                                            val prev = kaLocal
                                            kaLocal = enabled
                                            scope.launch {
                                                runCatching { app.hubApi.toggleRenderKeepalive(rid, enabled) }
                                                    .onSuccess {
                                                        msg = if (enabled) "Keep-Alive enabled" else "Keep-Alive paused"
                                                        loadData(silent = true)
                                                    }
                                                    .onFailure { kaLocal = prev; err = it.message }
                                            }
                                        }, modifier = Modifier.padding(0.dp))
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            RRButtonSecondary("Ping", onClick = { scope.launch { runCatching { app.hubApi.pingRenderNow(rid) }.onSuccess { msg = "Pinged $rid" }.onFailure { err = it.message } } }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Tune / Hook", onClick = {
                                                keepAliveUrlIn = rn["keepAliveUrl"]?.toString().orEmpty()
                                                deployHookUrl = rn["deployHookUrl"]?.toString().orEmpty()
                                                tuneNodeId = rid
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Redeploy", onClick = { scope.launch { runCatching { app.hubApi.redeployRender(rid) }.onSuccess { msg = "Redeploy triggered" }.onFailure { err = it.message } } }, modifier = Modifier.weight(1f))
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (cloudCreds.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Cloud Credentials (${cloudCreds.size})") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                cloudCreds.forEachIndexed { idx, c ->
                                    if (idx > 0) RRDivider()
                                    val cid = c["credId"]?.toString().orEmpty()
                                    Row(modifier = Modifier.fillMaxWidth().padding(14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text("${c["serviceName"]} (${c["provider"]})", style = MaterialTheme.typography.titleSmall)
                                            Text(c["secretHint"]?.toString() ?: "--", style = MaterialTheme.typography.labelMedium)
                                        }
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            RRButtonSecondary("Rotate", onClick = { scope.launch { runCatching { app.hubApi.rotateCloudCredential(cid) }.onSuccess { newCloudKey = it["envLine"]?.toString(); loadData() }.onFailure { err = it.message } } })
                                            RRButtonSecondary("Revoke", contentColor = RrColors.Danger, onClick = { scope.launch { runCatching { app.hubApi.revokeCloudCredential(cid) }.onSuccess { loadData() }.onFailure { err = it.message } } })
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                IntegTab.GITHUB -> {
                    val gh = ghStatus?.get("github") as? Map<*, *>
                    val connected = gh?.get("connected") == true
                    val poolPaused = gh?.get("paused") == true
                    val repoDisplay = listOfNotNull(
                        gh?.get("repoOwner")?.toString()?.takeIf { it.isNotBlank() },
                        gh?.get("repoName")?.toString()?.takeIf { it.isNotBlank() }
                    ).joinToString("/").ifBlank { ghStatus?.get("repo")?.toString() ?: "--" }
                    val workflowDrift = ghHealth?.get("workflowOutdated") == true || ghHealth?.get("drift") == true

                    item {
                        RRFlatSection(
                            title = "GitHub Blue-Green Runner Pool",
                            subtitle = "Health: ${ghHealth?.get("score") ?: "--"}% • Mode: ${gh?.get("authMethod") ?: "--"}"
                        ) {
                            if (!connected) {
                                RRButtonPrimary("Connect via GitHub OAuth", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.getGithubOAuthUrl(switchAccount = true) }
                                            .onSuccess { res ->
                                                val u = res["url"]?.toString() ?: res["authUrl"]?.toString()
                                                if (!u.isNullOrBlank()) oauthUrl = u
                                                else err = "OAuth not configured on hub; use PAT below"
                                            }.onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                                Spacer(Modifier.height(10.dp))
                                RRTextInput(patInput, { patInput = it }, "Or GitHub PAT (repo + workflow)", visualTransformation = PasswordVisualTransformation())
                                Spacer(Modifier.height(8.dp))
                                RRTextInput(repoInput, { repoInput = it }, "Repository (owner/repo)")
                                Spacer(Modifier.height(8.dp))
                                RRButtonSecondary("Connect GitHub PAT", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.connectGithubPat(patInput.trim(), repoInput.trim()) }
                                            .onSuccess { msg = "GitHub connected"; patInput = ""; loadData() }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                            } else {
                                if (workflowDrift) {
                                    RRAlertBanner(
                                        "Workflow YAML drift detected on $repoDisplay. Tap Sync YAML v5 below.",
                                        AlertBannerSeverity.WARNING,
                                        horizontalPadding = 0.dp
                                    )
                                    Spacer(Modifier.height(8.dp))
                                }
                                RRGroupedList(horizontalPadding = 0.dp) {
                                    KeyValueRow("Repository", repoDisplay, RrColors.Info)
                                    RRDivider()
                                    KeyValueRow("Active Slot", gh?.get("activeSlot")?.toString()?.uppercase() ?: "--", RrColors.Success)
                                    RRDivider()
                                    var localPaused by remember(poolPaused) { mutableStateOf(poolPaused) }
                                    fun syncGhToggle(field: String, value: Boolean, label: String, onRevert: () -> Unit) {
                                        scope.launch {
                                            runCatching { app.hubApi.updateGithubSettingsFull(mapOf(field to value)) }
                                                .onSuccess { msg = "$label: ${if (value) "ON" else "OFF"}" }
                                                .onFailure { onRevert(); err = it.message }
                                        }
                                    }
                                    RRSystemSettingRow("Pause Standby Auto-Rotation", checked = localPaused, onCheckedChange = { paused ->
                                        val prev = localPaused
                                        localPaused = paused
                                        scope.launch {
                                            runCatching { app.hubApi.pauseGithubWorkflow(paused) }
                                                .onSuccess {
                                                    msg = if (paused) "Standby rotation paused" else "Standby rotation active"
                                                    loadData(silent = true)
                                                }
                                                .onFailure { localPaused = prev; err = it.message }
                                        }
                                    })
                                    RRDivider()
                                    RRSystemSettingRow("Auto-Rotate Slots", checked = ghAutoRotate, onCheckedChange = { next ->
                                        val prev = ghAutoRotate
                                        ghAutoRotate = next
                                        syncGhToggle("autoRotate", next, "Auto-Rotate Slots") { ghAutoRotate = prev }
                                    })
                                    RRDivider()
                                    RRSystemSettingRow("Bridge Buffer Enabled", checked = ghBridgeEnabled, onCheckedChange = { next ->
                                        val prev = ghBridgeEnabled
                                        ghBridgeEnabled = next
                                        syncGhToggle("bridgeEnabled", next, "Bridge Buffer") { ghBridgeEnabled = prev }
                                    })
                                    RRDivider()
                                    RRSystemSettingRow("Use as Emergency Backup Target", checked = ghUseAsBackup, onCheckedChange = { next ->
                                        val prev = ghUseAsBackup
                                        ghUseAsBackup = next
                                        syncGhToggle("useAsBackup", next, "Emergency Backup Target") { ghUseAsBackup = prev }
                                    })
                                    RRDivider()
                                    RRSystemSettingRow("Alert on Failure", checked = ghAlertFail, onCheckedChange = { next ->
                                        val prev = ghAlertFail
                                        ghAlertFail = next
                                        syncGhToggle("alertOnFailure", next, "Failure Alerts") { ghAlertFail = prev }
                                    })
                                    RRDivider()
                                    RRSystemSettingRow("Auto-Cleanup Failed Runs", checked = ghAutoClean, onCheckedChange = { next ->
                                        val prev = ghAutoClean
                                        ghAutoClean = next
                                        syncGhToggle("autoCleanupFailedRuns", next, "Auto-Cleanup Failed Runs") { ghAutoClean = prev }
                                    })
                                }
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRTextInput(repoInput, { repoInput = it }, "Repo", modifier = Modifier.weight(0.65f))
                                    RRTextInput(branchInput, { branchInput = it }, "Branch", modifier = Modifier.weight(0.35f))
                                }
                                Spacer(Modifier.height(6.dp))
                                RRButtonSecondary("Save Repo & Branch", onClick = {
                                    scope.launch {
                                        runCatching {
                                            app.hubApi.updateGithubSettingsFull(
                                                mapOf("repo" to repoInput.trim(), "repoName" to repoInput.trim(), "branch" to branchInput.trim())
                                            )
                                        }.onSuccess { msg = "Saved Repo & Branch"; loadData(silent = true) }.onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())

                                Spacer(Modifier.height(10.dp))
                                Text("Custom Runner Dispatch Parameters", style = MaterialTheme.typography.titleSmall)
                                Spacer(Modifier.height(4.dp))
                                RRFilterBar(
                                    options = listOf("" to "Auto Slot", "a" to "Slot A", "b" to "Slot B").map { FilterChipOption(it.first, it.second) },
                                    selected = ghSlotOverride,
                                    onSelect = { ghSlotOverride = it }
                                )
                                Spacer(Modifier.height(6.dp))
                                RRFilterBar(
                                    options = listOf(30, 60, 180, 350).map { FilterChipOption(it, "${it}m") },
                                    selected = ghRuntimeMin,
                                    onSelect = { ghRuntimeMin = it }
                                )
                                Spacer(Modifier.height(6.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    listOf("micro", "standard", "max").forEach { prof ->
                                        RRChip(prof.uppercase(), ghProfile == prof, { ghProfile = prof }, RrColors.Info)
                                    }
                                }
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    RRButtonPrimary("Launch Runner", onClick = {
                                        scope.launch {
                                            runCatching {
                                                app.hubApi.launchGithubWorkflowFull(
                                                    slotOverride = ghSlotOverride.ifBlank { null },
                                                    runtimeMin = ghRuntimeMin,
                                                    profile = ghProfile,
                                                    runnerMemory = ghRunnerMem
                                                )
                                            }.onSuccess { msg = "Workflow launched"; loadData() }.onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Rotate Slot", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.rotateGithubWorkflowFull(ghSlotOverride.ifBlank { null }, ghRuntimeMin, ghProfile, uiState.selectedNodeId) }
                                                .onSuccess { msg = "Rotation dispatched"; loadData() }.onFailure { err = it.message }
                                        }
                                    }, modifier = Modifier.weight(1f))
                                }
                                Spacer(Modifier.height(8.dp))
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    RRButtonSecondary("Preview YAML", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.getGithubWorkflowPreview("a") }
                                                .onSuccess { workflowYamlPreview = it["yaml"]?.toString() ?: it["content"]?.toString() ?: "No YAML returned" }
                                                .onFailure { err = it.message }
                                        }
                                    })
                                    RRButtonSecondary("Sync YAML v5", onClick = {
                                        scope.launch { runCatching { app.hubApi.syncGithubWorkflow() }.onSuccess { msg = "Workflow YAML synced"; loadData() }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Reconcile", onClick = {
                                        scope.launch { runCatching { app.hubApi.reconcileGithubRuns() }.onSuccess { msg = "Reconciled runs"; loadData() }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Rotate Secret A", onClick = {
                                        scope.launch { runCatching { app.hubApi.rotateGithubSlotSecret("a") }.onSuccess { msg = "Rotated Slot A secret" }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Rotate Secret B", onClick = {
                                        scope.launch { runCatching { app.hubApi.rotateGithubSlotSecret("b") }.onSuccess { msg = "Rotated Slot B secret" }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Purge Stale", onClick = {
                                        scope.launch { runCatching { app.hubApi.purgeStaleGithubRuns() }.onSuccess { msg = "Purged stale runs"; loadData() }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Reset Runner", contentColor = RrColors.Warning, onClick = {
                                        scope.launch { runCatching { app.hubApi.forceResetGithubRunner() }.onSuccess { msg = "Runner state reset"; loadData() }.onFailure { err = it.message } }
                                    })
                                    RRButtonSecondary("Disconnect", contentColor = RrColors.Danger, onClick = {
                                        scope.launch { runCatching { app.hubApi.disconnectGithub() }.onSuccess { loadData() }.onFailure { err = it.message } }
                                    })
                                }

                                Spacer(Modifier.height(10.dp))
                                RRTextInput(ghBridgeMongoUri, { ghBridgeMongoUri = it }, "Bridge MongoDB URI (optional override)", visualTransformation = PasswordVisualTransformation())
                                Spacer(Modifier.height(6.dp))
                                RRButtonSecondary("Test GitHub Bridge Connection", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.testGithubBridge(ghBridgeMongoUri.trim()) }
                                            .onSuccess { msg = "Bridge OK (${it["latencyMs"] ?: "--"}ms)" }
                                            .onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }
                    }

                    if (ghWorkflows.isNotEmpty()) {
                        item {
                            RRFlatSection(title = "Workflow Runs (${ghWorkflows.size})") { Spacer(Modifier.height(0.dp)) }
                            RRGroupedList {
                                ghWorkflows.take(20).forEachIndexed { idx, wf ->
                                    if (idx > 0) RRDivider()
                                    val runId = wf["workflowRunId"]?.toString().orEmpty()
                                    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                            Text("Run $runId", style = MaterialTheme.typography.titleSmall, color = RrColors.Info)
                                            StatusPill(wf["status"]?.toString()?.uppercase() ?: "--", RrColors.Success)
                                        }
                                        Text("Slot: ${wf["slot"] ?: "--"} • Keys: ${wf["keysCount"] ?: 0}", style = MaterialTheme.typography.bodySmall)
                                        if (runId.isNotBlank()) {
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                RRButtonSecondary("Logs", onClick = {
                                                    scope.launch {
                                                        runCatching { app.hubApi.getGithubRunLogs(runId) }
                                                            .onSuccess { runLogsText = it["logs"]?.toString() ?: it["raw"]?.toString() ?: "No log output returned." }
                                                            .onFailure { err = it.message }
                                                    }
                                                }, modifier = Modifier.weight(1f))
                                                RRButtonSecondary("Cancel", contentColor = RrColors.Warning, onClick = {
                                                    scope.launch { runCatching { app.hubApi.cancelGithubRun(runId) }.onSuccess { msg = "Cancelled $runId"; loadData() }.onFailure { err = it.message } }
                                                }, modifier = Modifier.weight(1f))
                                                RRButtonSecondary("Delete", contentColor = RrColors.Danger, onClick = {
                                                    scope.launch { runCatching { app.hubApi.deleteGithubRun(runId) }.onSuccess { msg = "Deleted run $runId"; loadData() }.onFailure { err = it.message } }
                                                }, modifier = Modifier.weight(1f))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                IntegTab.BRIDGE -> {
                    item {
                        RRFlatSection(title = "Bridge Buffer & Dead Letter Queue") {
                            RRGroupedList(horizontalPadding = 0.dp) {
                                KeyValueRow("Queued Operations", "${bridgeOps?.get("queuedCount") ?: 0}")
                                RRDivider()
                                KeyValueRow("DLQ Items", "${dlqList.size}", if (dlqList.isEmpty()) RrColors.Success else RrColors.Warning)
                            }
                            Spacer(Modifier.height(10.dp))
                            RRButtonSecondary("Clear All DLQ Items", contentColor = RrColors.Danger, onClick = {
                                scope.launch { runCatching { app.hubApi.clearGithubDlq() }.onSuccess { msg = "Bridge DLQ cleared"; loadData() }.onFailure { err = it.message } }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }
                    if (dlqList.isNotEmpty()) {
                        item {
                            RRGroupedList {
                                dlqList.forEachIndexed { idx, item ->
                                    if (idx > 0) RRDivider()
                                    val did = item["id"]?.toString().orEmpty()
                                    Row(modifier = Modifier.fillMaxWidth().padding(14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(item["op"]?.toString() ?: "Op", style = MaterialTheme.typography.titleSmall)
                                            Text(item["error"]?.toString().orEmpty(), style = MaterialTheme.typography.bodySmall)
                                        }
                                        if (did.isNotBlank()) {
                                            RRButtonSecondary("Dismiss", onClick = { scope.launch { runCatching { app.hubApi.dismissGithubDlq(did) }.onSuccess { loadData(silent = false) }.onFailure { err = it.message } } })
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        }
    }
}

private val INTEGRATION_EVENTS = listOf(
    "critical" to "Critical Alerts",
    "nodeOffline" to "Node Offline",
    "failover" to "Live Failover",
    "backup" to "Backup Events",
    "security" to "Security / Auth"
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AccountSecurityScreen(uiState: RedRelayUiState, vm: RedRelayViewModel, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prettyGson = remember { GsonBuilder().setPrettyPrinting().disableHtmlEscaping().create() }
    val reducedMotion = rememberReducedMotion()

    val acctKey = "acct_${uiState.user?.id?.ifBlank { uiState.user?.username } ?: "anon"}"
    var threats by remember { mutableStateOf<Map<String, Any?>?>(LiveUiCache.get("$acctKey:threats")) }
    var sessions by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("$acctKey:sessions") ?: emptyList()) }
    var quotas by remember { mutableStateOf<Map<*, *>?>(LiveUiCache.get("$acctKey:quotas")) }
    var waitlistVotes by remember { mutableStateOf<List<String>>(LiveUiCache.get("$acctKey:waitlist") ?: emptyList()) }

    val initialVerified = (uiState.user?.emailVerified == true) ||
        LiveUiCache.isEmailVerified(uiState.user?.id, uiState.user?.username, uiState.user?.email) ||
        (LiveUiCache.get<Boolean>("$acctKey:emailVerified") == true)
    var profileEmailVerified by remember { mutableStateOf(initialVerified) }
    var changingEmail by remember { mutableStateOf(false) }
    var emailVerifyInput by remember { mutableStateOf(uiState.user?.email.orEmpty()) }
    var emailOtpInput by remember { mutableStateOf("") }
    var emailStepTwo by remember { mutableStateOf(false) }

    // Identity Profile Editor (seeded once so live sync never clobbers edits)
    var profileFormSeeded by remember { mutableStateOf(false) }
    var displayName by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:displayName") ?: uiState.user?.displayName.orEmpty()) }
    var bio by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:bio").orEmpty()) }
    var organization by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:org").orEmpty()) }
    var location by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:loc").orEmpty()) }
    var timezone by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:tz") ?: "UTC") }
    var website by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:web").orEmpty()) }
    var avatarStyle by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:avStyle") ?: uiState.user?.avatarStyle ?: "crimson") }
    var avatarEmblem by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:avEmblem") ?: uiState.user?.avatarEmblem ?: "bolt") }

    // Preferences
    var defaultConsistency by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:consist") ?: "strong") }
    var alertSound by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:sound") != false) }
    var weeklyDigest by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:digest") == true) }

    // Email Integration State
    var emailConnected by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:emConn") == true) }
    var emailIntegAddr by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:emAddr") ?: uiState.user?.email.orEmpty()) }
    var emailIntegEnabled by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:emEn") != false) }
    var editingEmail by remember { mutableStateOf(false) }
    val emailEvents = remember { mutableStateMapOf("critical" to true, "nodeOffline" to true, "failover" to true, "backup" to false, "security" to true) }

    // Telegram Integration State
    var tgConnected by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:tgConn") == true) }
    var tgMode by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:tgMode").orEmpty()) }
    var tgDisplayName by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:tgName").orEmpty()) }
    var tgChatDisplay by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:tgChat").orEmpty()) }
    var tgTokenHint by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:tgHint").orEmpty()) }
    var editingTelegram by remember { mutableStateOf(false) }
    var tgBotToken by remember { mutableStateOf("") }
    var tgChatId by remember { mutableStateOf("") }
    var tgEnabled by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:tgEn") != false) }
    var tgOfficialLink by remember { mutableStateOf<String?>(null) }
    var tgInteractiveEnabled by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:tgIntEn") == true) }
    var tgInteractiveFailover by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:tgIntFo") != false) }
    var tgInteractivePanic by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:tgIntPan") == true) }
    val tgEvents = remember { mutableStateMapOf("critical" to true, "nodeOffline" to true, "failover" to true, "backup" to false, "security" to true) }

    // Webhook Integration State
    var whConnected by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:whConn") == true) }
    var whUrlDisplay by remember { mutableStateOf(LiveUiCache.get<String>("$acctKey:whUrl").orEmpty()) }
    var editingWebhook by remember { mutableStateOf(false) }
    var whUrl by remember { mutableStateOf("") }
    var whEnabled by remember { mutableStateOf(LiveUiCache.get<Boolean>("$acctKey:whEn") != false) }
    val whEvents = remember { mutableStateMapOf("critical" to true, "nodeOffline" to true, "failover" to true, "backup" to false, "security" to true) }

    var curPw by remember { mutableStateOf("") }
    var newPw by remember { mutableStateOf("") }
    var delConfirmUser by remember { mutableStateOf("") }
    var delConfirmPw by remember { mutableStateOf("") }
    var exportedDataJson by remember { mutableStateOf<String?>(null) }
    var confirmPanic by remember { mutableStateOf(false) }
    var confirmDeleteAcct by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var syncInFlight by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    val saveExport = rememberExportSaver(onSaved = { msg = it }, onError = { err = it })

    fun pickStr(keys: List<String>, vararg maps: Map<*, *>?): String {
        for (m in maps) {
            if (m == null) continue
            for (k in keys) {
                val v = m[k]?.toString()?.trim()
                if (!v.isNullOrBlank()) return v
            }
        }
        return ""
    }

    fun isVerifiedMap(m: Map<*, *>?): Boolean {
        if (m == null) return false
        if (m["emailVerified"] == true || m["verified"] == true || m["isEmailVerified"] == true) return true
        val evAt = m["emailVerifiedAt"] ?: m["verifiedAt"]
        if (evAt != null && evAt.toString().trim().isNotBlank() && evAt.toString() != "null") return true
        val st = m["emailStatus"]?.toString() ?: m["status"]?.toString()
        return st.equals("verified", ignoreCase = true)
    }

    fun hydrateEvents(target: MutableMap<String, Boolean>, src: Any?) {
        val m = src as? Map<*, *> ?: return
        INTEGRATION_EVENTS.forEach { (k, _) ->
            (m[k] as? Boolean)?.let { target[k] = it }
        }
    }

    suspend fun refreshSecurity(silent: Boolean = true) {
        if (!uiState.authenticated) return
        if (silent && syncInFlight) return
        val isCold = threats == null && sessions.isEmpty()
        if (!silent && isCold) { loading = true; err = null }
        syncInFlight = true
        try {
            coroutineScope {
                val threatsDef = async { runCatching { app.hubApi.getSecurityThreats() } }
                val sessDef = async { runCatching { app.hubApi.getSessions() } }
                val profDef = async { runCatching { app.hubApi.getProfileOverview() } }
                val meDef = async { runCatching { app.hubApi.getMe() } }

                val errors = mutableListOf<String>()
                threatsDef.await().onSuccess {
                    threats = it
                    LiveUiCache.put("$acctKey:threats", it)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load threat status")
                }
                sessDef.await().onSuccess { sRes ->
                    @Suppress("UNCHECKED_CAST")
                    val list = (sRes["sessions"] as? List<Map<*, *>>).orEmpty()
                    sessions = list
                    LiveUiCache.put("$acctKey:sessions", list)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (!silent) errors.add(e.message ?: "Failed to load sessions")
                }

                val meUser = meDef.await().getOrNull()?.get("user") as? Map<*, *>
                val profRes = profDef.await()

                profRes.onSuccess { prof ->
                    val u = (prof["user"] as? Map<*, *>) ?: (prof["profile"] as? Map<*, *>)
                    val pm = (u?.get("profileMeta") as? Map<*, *>) ?: (prof["profileMeta"] as? Map<*, *>)
                    val acctMap = prof["account"] as? Map<*, *>
                    val secMap = prof["security"] as? Map<*, *>
                    val verMap = (prof["emailVerification"] as? Map<*, *>) ?: (u?.get("emailVerification") as? Map<*, *>)
                    val integ = (prof["integrations"] as? Map<*, *>)
                        ?: (u?.get("integrations") as? Map<*, *>)
                        ?: (u?.get("alertIntegrations") as? Map<*, *>)
                    val em = (integ?.get("email") as? Map<*, *>) ?: (prof["emailIntegration"] as? Map<*, *>)

                    val confirmedVerified = isVerifiedMap(meUser) ||
                        isVerifiedMap(u) ||
                        isVerifiedMap(pm) ||
                        isVerifiedMap(prof) ||
                        isVerifiedMap(acctMap) ||
                        isVerifiedMap(secMap) ||
                        isVerifiedMap(verMap) ||
                        isVerifiedMap(em) ||
                        (uiState.user?.emailVerified == true) ||
                        LiveUiCache.isEmailVerified(uiState.user?.id, uiState.user?.username, uiState.user?.email)

                    if (confirmedVerified) {
                        profileEmailVerified = true
                        LiveUiCache.put("$acctKey:emailVerified", true)
                        vm.markEmailVerified(pickStr(listOf("email"), meUser, u, acctMap).ifBlank { null })
                    }

                    val canonicalEmail = pickStr(listOf("email"), meUser, u, acctMap)
                    if (canonicalEmail.isNotBlank() && !changingEmail) {
                        emailVerifyInput = canonicalEmail
                    }

                    if ((u != null || pm != null) && !profileFormSeeded) {
                        pickStr(listOf("displayName"), pm, u, prof).takeIf { it.isNotBlank() }?.let { displayName = it }
                        bio = pickStr(listOf("bio"), pm, u, prof)
                        organization = pickStr(listOf("organization", "org"), pm, u, prof)
                        location = pickStr(listOf("location"), pm, u, prof)
                        timezone = pickStr(listOf("timezone"), pm, u, prof).ifBlank { "UTC" }
                        website = pickStr(listOf("website"), pm, u, prof)
                        avatarStyle = pickStr(listOf("avatarStyle"), pm, u, prof).ifBlank { "crimson" }
                        avatarEmblem = pickStr(listOf("avatarEmblem"), pm, u, prof).ifBlank { "bolt" }
                        LiveUiCache.put("$acctKey:displayName", displayName)
                        LiveUiCache.put("$acctKey:bio", bio)
                        LiveUiCache.put("$acctKey:org", organization)
                        LiveUiCache.put("$acctKey:loc", location)
                        LiveUiCache.put("$acctKey:tz", timezone)
                        LiveUiCache.put("$acctKey:web", website)
                        LiveUiCache.put("$acctKey:avStyle", avatarStyle)
                        LiveUiCache.put("$acctKey:avEmblem", avatarEmblem)
                        vm.updateLocalUserProfile(displayName, avatarStyle, avatarEmblem)

                        val prefs = (u?.get("preferences") as? Map<*, *>) ?: (prof["preferences"] as? Map<*, *>)
                        if (prefs != null) {
                            defaultConsistency = prefs["defaultConsistency"]?.toString() ?: "strong"
                            alertSound = prefs["alertSound"] != false
                            weeklyDigest = prefs["weeklyDigest"] == true
                            LiveUiCache.put("$acctKey:consist", defaultConsistency)
                            LiveUiCache.put("$acctKey:sound", alertSound)
                            LiveUiCache.put("$acctKey:digest", weeklyDigest)
                        }
                        profileFormSeeded = true
                    }

                    // Hydrate Email Integration
                    if (em != null) {
                        val addr = pickStr(listOf("address", "email"), em)
                        if (addr.isNotBlank() && !editingEmail) emailIntegAddr = addr
                        emailIntegEnabled = em["enabled"] != false
                        emailConnected = (em["connected"] == true || em["configured"] == true || (em["enabled"] == true && addr.isNotBlank()))
                        hydrateEvents(emailEvents, em["events"])
                        LiveUiCache.put("$acctKey:emConn", emailConnected)
                        LiveUiCache.put("$acctKey:emAddr", emailIntegAddr)
                        LiveUiCache.put("$acctKey:emEn", emailIntegEnabled)
                    } else {
                        emailConnected = false
                    }

                    // Hydrate Telegram Integration
                    val tg = (integ?.get("telegram") as? Map<*, *>) ?: (prof["telegram"] as? Map<*, *>)
                    if (tg != null) {
                        val chatStr = pickStr(listOf("chatId", "chatIdMasked", "maskedChatId"), tg)
                        val handleStr = pickStr(
                            listOf("telegramUsername", "username", "handle", "firstName", "botUsername", "botName", "linkedAccount", "label"),
                            tg
                        )
                        val tokHint = pickStr(listOf("botTokenHint", "tokenHint", "maskedToken"), tg)
                        val modeRaw = pickStr(listOf("mode", "type"), tg).lowercase()
                        val isOfficial = modeRaw.contains("official") || tg["official"] == true || tg["isOfficial"] == true || tg["useOfficialBot"] == true
                        val hasBotTok = tg["hasBotToken"] == true || tg["hasToken"] == true || tokHint.isNotBlank()
                        val isConn = tg["connected"] == true || tg["configured"] == true || tg["linked"] == true ||
                            tg["active"] == true || chatStr.isNotBlank() || handleStr.isNotBlank() || hasBotTok

                        tgConnected = isConn
                        tgMode = when {
                            isOfficial -> "Official RedRelay Bot"
                            isConn -> "Custom Telegram Bot"
                            else -> ""
                        }
                        tgDisplayName = when {
                            handleStr.isNotBlank() -> if (handleStr.startsWith("@") || handleStr.contains(" ")) handleStr else "@$handleStr"
                            isOfficial -> "Official RedRelay Bot"
                            tokHint.isNotBlank() -> "Custom Bot ($tokHint)"
                            isConn -> "Telegram Linked"
                            else -> ""
                        }
                        tgChatDisplay = chatStr
                        tgTokenHint = tokHint
                        if (chatStr.isNotBlank() && !chatStr.contains("*") && !editingTelegram) tgChatId = chatStr
                        tgEnabled = tg["enabled"] != false
                        hydrateEvents(tgEvents, tg["events"])

                        val inter = tg["interactive"] as? Map<*, *>
                        tgInteractiveEnabled = (inter?.get("enabled") == true) || (tg["interactiveEnabled"] == true)
                        tgInteractiveFailover = if (inter != null && inter.containsKey("allowFailover")) inter["allowFailover"] != false else (tg["allowFailover"] != false)
                        tgInteractivePanic = (inter?.get("allowPanicRevoke") == true) || (tg["allowPanicRevoke"] == true)

                        LiveUiCache.put("$acctKey:tgConn", tgConnected)
                        LiveUiCache.put("$acctKey:tgMode", tgMode)
                        LiveUiCache.put("$acctKey:tgName", tgDisplayName)
                        LiveUiCache.put("$acctKey:tgChat", tgChatDisplay)
                        LiveUiCache.put("$acctKey:tgHint", tgTokenHint)
                        LiveUiCache.put("$acctKey:tgEn", tgEnabled)
                        LiveUiCache.put("$acctKey:tgIntEn", tgInteractiveEnabled)
                        LiveUiCache.put("$acctKey:tgIntFo", tgInteractiveFailover)
                        LiveUiCache.put("$acctKey:tgIntPan", tgInteractivePanic)
                    } else {
                        tgConnected = false
                    }

                    // Hydrate Webhook Integration
                    val wh = (integ?.get("webhook") as? Map<*, *>) ?: (prof["webhook"] as? Map<*, *>)
                    if (wh != null) {
                        val urlStr = pickStr(listOf("url", "urlMasked", "maskedUrl", "endpoint", "host"), wh)
                        whConnected = wh["connected"] == true || wh["configured"] == true || urlStr.isNotBlank()
                        whUrlDisplay = urlStr
                        if (urlStr.startsWith("http") && !urlStr.contains("*") && !editingWebhook) whUrl = urlStr
                        whEnabled = wh["enabled"] != false
                        hydrateEvents(whEvents, wh["events"])
                        LiveUiCache.put("$acctKey:whConn", whConnected)
                        LiveUiCache.put("$acctKey:whUrl", whUrlDisplay)
                        LiveUiCache.put("$acctKey:whEn", whEnabled)
                    } else {
                        whConnected = false
                    }

                    quotas = (prof["quotas"] as? Map<*, *>) ?: (u?.get("quotas") as? Map<*, *>)
                    LiveUiCache.put("$acctKey:quotas", quotas)
                    @Suppress("UNCHECKED_CAST")
                    val wv = (prof["waitlistVotes"] as? List<String>).orEmpty()
                    waitlistVotes = wv
                    LiveUiCache.put("$acctKey:waitlist", wv)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    if (isVerifiedMap(meUser)) {
                        profileEmailVerified = true
                        LiveUiCache.put("$acctKey:emailVerified", true)
                        vm.markEmailVerified()
                    }
                    if (!silent) errors.add(e.message ?: "Failed to load profile")
                }
                if (!silent && errors.isNotEmpty()) err = errors.joinToString(" · ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!silent) err = e.message ?: "Failed to load security overview"
        } finally {
            loading = false
            syncInFlight = false
        }
    }

    LaunchedEffect(uiState.authenticated) {
        refreshSecurity(silent = threats != null || sessions.isNotEmpty())
    }

    LaunchedEffect(uiState.authenticated) {
        if (!uiState.authenticated) return@LaunchedEffect
        while (true) {
            delay(8000L)
            refreshSecurity(silent = true)
        }
    }

    if (exportedDataJson != null) {
        RRBottomSheet("Account Data Export", "JSON export from Central Hub", onDismiss = { exportedDataJson = null }) {
            SecureWindowEffect()
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("Copy JSON", icon = Icons.Outlined.ContentCopy, onClick = {
                    SecureClipboard.copySensitive(context, "RedRelay Export", exportedDataJson!!)
                    msg = "Export copied (auto-clears in 60s)"
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Save .json", icon = Icons.Outlined.Download, onClick = {
                    saveExport("redrelay-account-export.json", exportedDataJson!!)
                }, modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(8.dp))
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState())) {
                Text(exportedDataJson!!, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace)
            }
        }
    }

    if (confirmPanic) {
        RRConfirmationDialog(
            title = "Panic Revoke ALL Tokens?",
            message = "Immediately invalidates every jrt_ API token across all nodes in your workspace.",
            confirmLabel = "REVOKE ALL",
            destructive = true,
            onDismiss = { confirmPanic = false },
            onConfirm = {
                confirmPanic = false
                scope.launch {
                    runCatching { app.hubApi.panicRevokeAllTokens() }
                        .onSuccess { msg = "All API tokens revoked across workspace" }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    if (confirmDeleteAcct) {
        RRConfirmationDialog(
            title = "Permanently Delete Account?",
            message = "Deletes @${uiState.user?.username}, all nodes, tokens, and hub records permanently.",
            confirmLabel = "DELETE ACCOUNT",
            destructive = true,
            onDismiss = { confirmDeleteAcct = false },
            onConfirm = {
                confirmDeleteAcct = false
                scope.launch {
                    runCatching { app.hubApi.deleteAccount(delConfirmUser.trim(), delConfirmPw) }
                        .onSuccess { vm.logout() }
                        .onFailure { err = it.message }
                }
            }
        )
    }

    val secListState = rememberLazyListState()
    val secScrolled by remember(secListState) { derivedStateOf { secListState.firstVisibleItemIndex > 0 || secListState.firstVisibleItemScrollOffset > 8 } }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Account & Security",
            subtitle = uiState.user?.email ?: "Not signed in",
            elevatedOnScroll = secScrolled,
            onBack = onBack,
            onRefresh = { scope.launch { refreshSecurity() } }
        )

        RrPullToRefresh(
            isRefreshing = loading,
            onRefresh = { scope.launch { refreshSecurity() } },
            enabled = uiState.authenticated,
            modifier = Modifier.weight(1f).fillMaxWidth()
        ) {
        LazyColumn(
            state = secListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { refreshSecurity() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            if (!uiState.authenticated) {
                item { RREmptyState(Icons.Outlined.Shield, "Sign In Required", "Sign in to manage profile, threat defense, active sessions, and account recovery.") }
                return@LazyColumn
            }

            if (loading && threats == null && sessions.isEmpty()) {
                item { RRLoadingSkeleton(2) }
            }

            // Animated Profile Identity Hero Card (live-previews Avatar Theme & Emblem!)
            item {
                val haloDegState = if (!reducedMotion) {
                    rememberInfiniteTransition(label = "profAvatarHalo").animateFloat(
                        initialValue = 0f,
                        targetValue = 360f,
                        animationSpec = infiniteRepeatable(tween(9000, easing = LinearEasing), RepeatMode.Restart),
                        label = "profHaloDeg"
                    )
                } else null

                val (gradStart, gradEnd, accentCol) = when (avatarStyle.lowercase()) {
                    "ocean" -> Triple(RrColors.Info, Color(0xFF1D4ED8), RrColors.Info)
                    "emerald" -> Triple(RrColors.Success, Color(0xFF047857), RrColors.Success)
                    "violet" -> Triple(RrColors.Purple, Color(0xFF6D28D9), RrColors.Purple)
                    else -> Triple(RrColors.CrimsonBright, RrColors.CrimsonDeep, RrColors.Crimson)
                }
                val emblemIcon = when (avatarEmblem.lowercase()) {
                    "shield" -> Icons.Outlined.Shield
                    "node" -> Icons.Outlined.Devices
                    "terminal" -> Icons.Outlined.Terminal
                    else -> Icons.Outlined.Bolt
                }
                val shownName = displayName.ifBlank { uiState.user?.username?.replaceFirstChar { it.uppercase() } ?: "Workspace" }

                RRElevatedPanel(borderColor = accentCol.copy(alpha = 0.45f)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(14.dp)
                    ) {
                        Box(modifier = Modifier.size(64.dp), contentAlignment = Alignment.Center) {
                            Canvas(modifier = Modifier.fillMaxSize()) {
                                drawArc(
                                    brush = Brush.sweepGradient(listOf(accentCol, Color.White.copy(alpha = 0.7f), Color.Transparent, accentCol)),
                                    startAngle = haloDegState?.value ?: 0f,
                                    sweepAngle = 220f,
                                    useCenter = false,
                                    topLeft = Offset(2.dp.toPx(), 2.dp.toPx()),
                                    size = Size(size.width - 4.dp.toPx(), size.height - 4.dp.toPx()),
                                    style = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Round)
                                )
                            }
                            Box(
                                modifier = Modifier
                                    .size(52.dp)
                                    .clip(CircleShape)
                                    .background(Brush.linearGradient(listOf(gradStart, gradEnd)))
                                    .border(1.dp, Color.White.copy(alpha = 0.30f), CircleShape),
                                contentAlignment = Alignment.Center
                            ) {
                                androidx.compose.material3.Icon(
                                    imageVector = emblemIcon,
                                    contentDescription = "Avatar Emblem",
                                    tint = Color.White,
                                    modifier = Modifier.size(26.dp)
                                )
                            }
                        }
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(shownName, style = MaterialTheme.typography.titleLarge, maxLines = 1)
                                if (profileEmailVerified == true) {
                                    androidx.compose.material3.Icon(
                                        Icons.Outlined.Verified,
                                        contentDescription = "Verified",
                                        tint = RrColors.Success,
                                        modifier = Modifier.size(16.dp)
                                    )
                                }
                            }
                            Text(
                                text = "@${uiState.user?.username ?: "user"} · ${uiState.user?.email.orEmpty()}",
                                style = MaterialTheme.typography.bodySmall,
                                color = RrColors.TextSecondary,
                                maxLines = 1
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (uiState.user?.isAdmin == true) {
                                    StatusPill("ADMIN", RrColors.Crimson)
                                }
                                if (tgConnected) {
                                    StatusPill("TG LINKED", RrColors.Success)
                                }
                            }
                        }
                    }
                }
            }

            item {
                val level = threats?.get("level")?.toString() ?: "SAFE"
                val m = threats?.get("metrics") as? Map<*, *>
                RRElevatedPanel(borderColor = if (level == "SAFE") RrColors.Success.copy(alpha = 0.45f) else RrColors.Warning.copy(alpha = 0.45f)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("Security Threat Shield", style = MaterialTheme.typography.titleMedium)
                        StatusPill(level, if (level == "SAFE") RrColors.Success else RrColors.Warning)
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        RRMetricTile("24h Blocked", "${m?.get("blocked24h") ?: 0}", "Rate limits: ${m?.get("rateLimited24h") ?: 0}", RrColors.Info, Modifier.weight(1f))
                        RRMetricTile("Active Sessions", "${m?.get("activeSessions") ?: sessions.size}", "Firewall rules: ${m?.get("firewallRules") ?: 0}", RrColors.Success, Modifier.weight(1f))
                    }
                    if (quotas != null) {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            "Workspace Quotas: Nodes ${quotas?.get("nodesUsed") ?: 0}/${quotas?.get("nodesLimit") ?: "--"} · Tokens ${quotas?.get("tokensUsed") ?: 0}/${quotas?.get("tokensLimit") ?: "--"}",
                            style = MaterialTheme.typography.bodySmall,
                            color = RrColors.TextSecondary
                        )
                    }
                    Spacer(Modifier.height(12.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonSecondary("Panic Revoke Tokens", contentColor = RrColors.Danger, onClick = { confirmPanic = true }, modifier = Modifier.weight(1f))
                        RRButtonSecondary("Logout", onClick = { vm.logout() })
                    }
                }
            }

            // Identity & Avatar Customization
            item {
                RRFlatSection(title = "Public Identity & Avatar") {
                    RRTextInput(displayName, { displayName = it }, "Display Name")
                    Spacer(Modifier.height(8.dp))
                    RRTextInput(bio, { bio = it }, "Bio", singleLine = false)
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRTextInput(organization, { organization = it }, "Organization", modifier = Modifier.weight(1f))
                        RRTextInput(location, { location = it }, "Location", modifier = Modifier.weight(1f))
                    }
                    Spacer(Modifier.height(8.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRTextInput(timezone, { timezone = it }, "Timezone", modifier = Modifier.weight(0.45f))
                        RRTextInput(website, { website = it }, "Website HTTPS", modifier = Modifier.weight(0.55f))
                    }
                    Spacer(Modifier.height(8.dp))
                    Text("Avatar Theme & Emblem", style = MaterialTheme.typography.labelMedium)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("crimson", "ocean", "emerald", "violet").forEach { st ->
                            RRChip(st.uppercase(), avatarStyle == st, { avatarStyle = st }, RrColors.Crimson)
                        }
                        listOf("bolt", "shield", "node", "terminal").forEach { em ->
                            RRChip(em.uppercase(), avatarEmblem == em, { avatarEmblem = em }, RrColors.Info)
                        }
                    }
                    Spacer(Modifier.height(10.dp))
                    RRButtonPrimary("Save Profile Identity", onClick = {
                        scope.launch {
                            runCatching {
                                app.hubApi.updateProfileFull(
                                    mapOf(
                                        "displayName" to displayName.trim(),
                                        "bio" to bio.trim(),
                                        "organization" to organization.trim(),
                                        "location" to location.trim(),
                                        "timezone" to timezone.trim(),
                                        "website" to website.trim(),
                                        "avatarStyle" to avatarStyle,
                                        "avatarEmblem" to avatarEmblem
                                    )
                                )
                            }.onSuccess {
                                vm.updateLocalUserProfile(displayName.trim(), avatarStyle, avatarEmblem)
                                LiveUiCache.put("$acctKey:displayName", displayName.trim())
                                LiveUiCache.put("$acctKey:avStyle", avatarStyle)
                                LiveUiCache.put("$acctKey:avEmblem", avatarEmblem)
                                msg = "Profile updated"
                                refreshSecurity(silent = true)
                            }.onFailure { err = it.message }
                        }
                    }, modifier = Modifier.fillMaxWidth())
                }
            }

            // Hub Preferences (Instant 1-Tap Save — no Save button needed)
            item {
                fun saveHubPrefInstant(
                    nextConsistency: String = defaultConsistency,
                    nextSound: Boolean = alertSound,
                    nextDigest: Boolean = weeklyDigest,
                    label: String,
                    onRevert: () -> Unit
                ) {
                    scope.launch {
                        runCatching {
                            app.hubApi.updateProfilePreferences(
                                mapOf(
                                    "defaultConsistency" to nextConsistency,
                                    "alertSound" to nextSound,
                                    "weeklyDigest" to nextDigest
                                )
                            )
                        }.onSuccess { msg = label }
                            .onFailure { onRevert(); err = it.message }
                    }
                }

                RRFlatSection(title = "Console & Gateway Preferences", subtitle = "Saves automatically on toggle") {
                    Text("Default SDK Consistency", style = MaterialTheme.typography.labelMedium)
                    RRSegmentedControl(
                        listOf("strong" to "Strong Read", "fast" to "Fast Local"),
                        defaultConsistency,
                        { next ->
                            if (next == defaultConsistency) return@RRSegmentedControl
                            val prev = defaultConsistency
                            defaultConsistency = next
                            saveHubPrefInstant(nextConsistency = next, label = "SDK Consistency: ${if (next == "strong") "Strong Read" else "Fast Local"}") {
                                defaultConsistency = prev
                            }
                        }
                    )
                    Spacer(Modifier.height(8.dp))
                    RRGroupedList(horizontalPadding = 0.dp) {
                        RRSystemSettingRow("Alert Notification Sound", checked = alertSound, onCheckedChange = { next ->
                            val prev = alertSound
                            alertSound = next
                            saveHubPrefInstant(nextSound = next, label = "Notification Sound: ${if (next) "ON" else "OFF"}") {
                                alertSound = prev
                            }
                        })
                        RRDivider()
                        RRSystemSettingRow("Weekly Digest Summary Email", checked = weeklyDigest, onCheckedChange = { next ->
                            val prev = weeklyDigest
                            weeklyDigest = next
                            saveHubPrefInstant(nextDigest = next, label = "Weekly Digest: ${if (next) "ON" else "OFF"}") {
                                weeklyDigest = prev
                            }
                        })
                    }
                }
            }

            // Email Verification OTP Workflow (Synced with Web Hub)
            item {
                RRFlatSection(
                    title = "Email Verification",
                    subtitle = if (profileEmailVerified) "Confirmed on your Central Hub account" else "Verify your email for OTP recovery & alerts",
                    action = {
                        StatusPill(
                            if (profileEmailVerified) "VERIFIED" else "UNVERIFIED",
                            if (profileEmailVerified) RrColors.Success else RrColors.Warning
                        )
                    }
                ) {
                    if (profileEmailVerified && !changingEmail) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("Verified Email", emailVerifyInput.ifBlank { uiState.user?.email.orEmpty() }, RrColors.Success)
                        }
                        Spacer(Modifier.height(8.dp))
                        RRButtonSecondary("Change Email", onClick = {
                            changingEmail = true
                            emailStepTwo = false
                        }, modifier = Modifier.fillMaxWidth())
                    } else {
                        RRTextInput(emailVerifyInput, { emailVerifyInput = it }, "Account Email")
                        Spacer(Modifier.height(8.dp))
                        if (!emailStepTwo) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                RRButtonPrimary("Send 6-Digit Code", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.sendEmailVerificationCode(emailVerifyInput.trim()) }
                                            .onSuccess {
                                                msg = it["message"]?.toString() ?: "Verification code sent"
                                                emailStepTwo = true
                                            }.onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.weight(1f))
                                if (profileEmailVerified) {
                                    RRButtonSecondary("Cancel", onClick = { changingEmail = false })
                                }
                            }
                        } else {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(emailOtpInput, { emailOtpInput = it }, "6-Digit Code", modifier = Modifier.weight(1f))
                                RRButtonPrimary("Verify", onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.verifyEmailCode(emailOtpInput.trim()) }
                                            .onSuccess {
                                                emailStepTwo = false
                                                changingEmail = false
                                                emailOtpInput = ""
                                                profileEmailVerified = true
                                                LiveUiCache.put("$acctKey:emailVerified", true)
                                                vm.markEmailVerified(emailVerifyInput.trim())
                                                msg = "Email verified!"
                                                refreshSecurity(silent = true)
                                            }.onFailure { err = it.message }
                                    }
                                })
                            }
                        }
                    }
                }
            }

            // Active Sessions (individual + bulk revoke)
            item {
                RRFlatSection(
                    title = "Login Sessions (${sessions.size})",
                    action = {
                        RRButtonSecondary("Revoke Others", onClick = {
                            scope.launch { runCatching { app.hubApi.revokeSession(allOthers = true) }.onSuccess { msg = "Other sessions revoked"; refreshSecurity() }.onFailure { err = it.message } }
                        })
                    }
                ) { Spacer(Modifier.height(0.dp)) }
                RRGroupedList {
                    sessions.forEachIndexed { idx, s ->
                        if (idx > 0) RRDivider()
                        val sid = s["sessionId"]?.toString() ?: s["id"]?.toString().orEmpty()
                        val isCur = s["current"] == true
                        Row(modifier = Modifier.fillMaxWidth().padding(14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("${s["ip"] ?: "--"} ${if (isCur) "(Current)" else ""}", style = MaterialTheme.typography.titleSmall)
                                Text(s["ua"]?.toString()?.take(44) ?: "Client", style = MaterialTheme.typography.bodySmall)
                            }
                            if (!isCur && sid.isNotBlank()) {
                                RRButtonSecondary("Revoke", contentColor = RrColors.Danger, onClick = {
                                    scope.launch { runCatching { app.hubApi.revokeSession(sessionId = sid) }.onSuccess { refreshSecurity() }.onFailure { err = it.message } }
                                })
                            }
                        }
                    }
                }
            }

            // Alert Integrations — Connected Cards + Change Button (synced with Web Hub!)
            item {
                RRFlatSection(
                    title = "Telegram Alerts",
                    subtitle = if (tgConnected) tgMode.ifBlank { "Linked to Central Hub" } else "Not connected yet",
                    action = {
                        StatusPill(
                            label = if (tgConnected) (if (tgEnabled) "CONNECTED" else "PAUSED") else "NOT LINKED",
                            color = if (tgConnected && tgEnabled) RrColors.Success else if (tgConnected) RrColors.Warning else RrColors.TextTertiary
                        )
                    }
                ) {
                    if (tgConnected) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("Connected Account", tgDisplayName.ifBlank { "Telegram Bot" }, RrColors.Success)
                            if (tgChatDisplay.isNotBlank()) {
                                RRDivider()
                                KeyValueRow("Chat ID", tgChatDisplay, RrColors.Info)
                            }
                            if (tgTokenHint.isNotBlank()) {
                                RRDivider()
                                KeyValueRow("Bot Token", tgTokenHint)
                            }
                            RRDivider()
                            RRSystemSettingRow("Telegram Alerts Active", checked = tgEnabled, onCheckedChange = { next ->
                                tgEnabled = next
                                scope.launch {
                                    runCatching { app.hubApi.updateTelegramIntegration(tgBotToken.trim(), tgChatId.trim(), next, tgEvents.toMap()) }
                                        .onSuccess { msg = if (next) "Telegram alerts resumed" else "Telegram alerts paused"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            })
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary(
                                text = if (editingTelegram) "Done" else "Change",
                                icon = Icons.Outlined.Edit,
                                containerColor = if (editingTelegram) RrColors.Info else RrColors.Crimson,
                                onClick = { editingTelegram = !editingTelegram },
                                modifier = Modifier.weight(1f)
                            )
                            RRButtonSecondary("Test", onClick = {
                                scope.launch { runCatching { app.hubApi.testTelegramIntegration() }.onSuccess { msg = "Telegram test sent" }.onFailure { err = it.message } }
                            })
                            RRButtonSecondary("Unlink", contentColor = RrColors.Danger, onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateTelegramIntegration("", "", false, disconnect = true) }
                                        .onSuccess {
                                            editingTelegram = false
                                            tgBotToken = ""; tgChatId = ""
                                            msg = "Telegram unlinked"
                                            refreshSecurity()
                                        }.onFailure { err = it.message }
                                }
                            })
                        }
                        Spacer(Modifier.height(10.dp))
                        RRGroupedList(horizontalPadding = 0.dp) {
                            RRSystemSettingRow("Interactive Bot Remote Commands", checked = tgInteractiveEnabled, onCheckedChange = { next ->
                                val prev = tgInteractiveEnabled
                                tgInteractiveEnabled = next
                                scope.launch {
                                    runCatching { app.hubApi.updateInteractiveTelegramBot(next, tgInteractiveFailover, tgInteractivePanic) }
                                        .onSuccess { msg = "Interactive Bot: ${if (next) "ON" else "OFF"}" }
                                        .onFailure { tgInteractiveEnabled = prev; err = it.message }
                                }
                            })
                            RRDivider()
                            RRSystemSettingRow("Allow /failover in Telegram", checked = tgInteractiveFailover, onCheckedChange = { next ->
                                val prev = tgInteractiveFailover
                                tgInteractiveFailover = next
                                scope.launch {
                                    runCatching { app.hubApi.updateInteractiveTelegramBot(tgInteractiveEnabled, next, tgInteractivePanic) }
                                        .onSuccess { msg = "Telegram /failover: ${if (next) "ON" else "OFF"}" }
                                        .onFailure { tgInteractiveFailover = prev; err = it.message }
                                }
                            })
                            RRDivider()
                            RRSystemSettingRow("Allow /panic-revoke in Telegram", checked = tgInteractivePanic, onCheckedChange = { next ->
                                val prev = tgInteractivePanic
                                tgInteractivePanic = next
                                scope.launch {
                                    runCatching { app.hubApi.updateInteractiveTelegramBot(tgInteractiveEnabled, tgInteractiveFailover, next) }
                                        .onSuccess { msg = "Telegram /panic-revoke: ${if (next) "ON" else "OFF"}" }
                                        .onFailure { tgInteractivePanic = prev; err = it.message }
                                }
                            })
                        }
                    }

                    AnimatedVisibility(
                        visible = !tgConnected || editingTelegram,
                        enter = expandVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
                        exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedMotion))
                    ) {
                        Column(modifier = Modifier.padding(top = if (tgConnected) 12.dp else 0.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary(
                                text = if (tgConnected) "Switch to Official RedRelay Telegram Bot" else "1-Click Connect Official RedRelay Telegram Bot",
                                onClick = {
                                    scope.launch {
                                        runCatching { app.hubApi.connectOfficialTelegramBot() }
                                            .onSuccess { res ->
                                                val deep = res["deepLink"]?.toString() ?: res["url"]?.toString()
                                                tgOfficialLink = deep
                                                msg = res["message"]?.toString() ?: "Telegram bot link generated"
                                                if (!deep.isNullOrBlank()) {
                                                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, deep.toUri())) }
                                                }
                                            }.onFailure { err = it.message }
                                    }
                                },
                                modifier = Modifier.fillMaxWidth()
                            )
                            if (!tgOfficialLink.isNullOrBlank()) {
                                Text(tgOfficialLink!!, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
                            }
                            RRTextInput(tgBotToken, { tgBotToken = it }, if (tgConnected) "New Bot Token (leave blank to keep)" else "Custom Bot Token", visualTransformation = PasswordVisualTransformation())
                            RRTextInput(tgChatId, { tgChatId = it }, "Telegram Chat ID")
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                INTEGRATION_EVENTS.forEach { (k, lbl) ->
                                    RRChip(lbl, tgEvents[k] == true, { tgEvents[k] = !(tgEvents[k] ?: false) }, RrColors.Info)
                                }
                            }
                            RRButtonPrimary(if (tgConnected) "Save Telegram Changes" else "Connect Custom Telegram", onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateTelegramIntegration(tgBotToken.trim(), tgChatId.trim(), tgEnabled, tgEvents.toMap()) }
                                        .onSuccess {
                                            editingTelegram = false
                                            tgBotToken = ""
                                            msg = "Telegram saved"
                                            refreshSecurity()
                                        }.onFailure { err = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }
                }
            }

            // Email Alerts Integration Card
            item {
                RRFlatSection(
                    title = "Email Alerts",
                    subtitle = if (emailConnected) emailIntegAddr else "Not configured",
                    action = {
                        StatusPill(
                            label = if (emailConnected) (if (emailIntegEnabled) "ACTIVE" else "PAUSED") else "OFF",
                            color = if (emailConnected && emailIntegEnabled) RrColors.Success else RrColors.TextTertiary
                        )
                    }
                ) {
                    if (emailConnected) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("Alert Email", emailIntegAddr, RrColors.Info)
                            RRDivider()
                            KeyValueRow("Events", INTEGRATION_EVENTS.filter { emailEvents[it.first] == true }.joinToString(", ") { it.second }.ifBlank { "None" })
                            RRDivider()
                            RRSystemSettingRow("Email Alerts Active", checked = emailIntegEnabled, onCheckedChange = { next ->
                                val prev = emailIntegEnabled
                                emailIntegEnabled = next
                                scope.launch {
                                    runCatching { app.hubApi.updateEmailIntegration(emailIntegAddr.trim(), next, emailEvents.toMap()) }
                                        .onSuccess { msg = if (next) "Email alerts enabled" else "Email alerts paused" }
                                        .onFailure { emailIntegEnabled = prev; err = it.message }
                                }
                            })
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary(
                                text = if (editingEmail) "Done" else "Change",
                                icon = Icons.Outlined.Edit,
                                containerColor = if (editingEmail) RrColors.Info else RrColors.Crimson,
                                onClick = { editingEmail = !editingEmail },
                                modifier = Modifier.weight(1f)
                            )
                            RRButtonSecondary("Test", onClick = {
                                scope.launch { runCatching { app.hubApi.testEmailIntegration(emailIntegAddr.trim()) }.onSuccess { msg = "Test email queued" }.onFailure { err = it.message } }
                            })
                            RRButtonSecondary("Unlink", contentColor = RrColors.Danger, onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateEmailIntegration("", false, disconnect = true) }
                                        .onSuccess { editingEmail = false; msg = "Email alerts disabled"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            })
                        }
                    }

                    AnimatedVisibility(
                        visible = !emailConnected || editingEmail,
                        enter = expandVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
                        exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedMotion))
                    ) {
                        Column(modifier = Modifier.padding(top = if (emailConnected) 10.dp else 0.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRTextInput(emailIntegAddr, { emailIntegAddr = it }, "Alert Email Address")
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                INTEGRATION_EVENTS.forEach { (k, lbl) ->
                                    RRChip(lbl, emailEvents[k] == true, { emailEvents[k] = !(emailEvents[k] ?: false) }, RrColors.Success)
                                }
                            }
                            RRButtonPrimary(if (emailConnected) "Save Email Changes" else "Save Email Alerts", onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateEmailIntegration(emailIntegAddr.trim(), emailIntegEnabled, emailEvents.toMap()) }
                                        .onSuccess { editingEmail = false; msg = "Email alerts saved"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }
                }
            }

            // Webhook Alerts Integration Card
            item {
                RRFlatSection(
                    title = "Webhook Alerts (Discord / Slack / HTTPS)",
                    subtitle = if (whConnected) whUrlDisplay.ifBlank { "Configured" } else "Not connected",
                    action = {
                        StatusPill(
                            label = if (whConnected) (if (whEnabled) "CONNECTED" else "PAUSED") else "OFF",
                            color = if (whConnected && whEnabled) RrColors.Purple else RrColors.TextTertiary
                        )
                    }
                ) {
                    if (whConnected) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("Endpoint", whUrlDisplay.ifBlank { "Stored on Hub" }, RrColors.Purple)
                            RRDivider()
                            KeyValueRow("Events", INTEGRATION_EVENTS.filter { whEvents[it.first] == true }.joinToString(", ") { it.second }.ifBlank { "None" })
                            RRDivider()
                            RRSystemSettingRow("Webhook Alerts Active", checked = whEnabled, onCheckedChange = { next ->
                                val prev = whEnabled
                                whEnabled = next
                                scope.launch {
                                    runCatching { app.hubApi.updateWebhookIntegration(whUrl.trim(), next, whEvents.toMap()) }
                                        .onSuccess { msg = if (next) "Webhook alerts enabled" else "Webhook alerts paused" }
                                        .onFailure { whEnabled = prev; err = it.message }
                                }
                            })
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary(
                                text = if (editingWebhook) "Done" else "Change",
                                icon = Icons.Outlined.Edit,
                                containerColor = if (editingWebhook) RrColors.Info else RrColors.Crimson,
                                onClick = { editingWebhook = !editingWebhook },
                                modifier = Modifier.weight(1f)
                            )
                            RRButtonSecondary("Test", onClick = {
                                scope.launch { runCatching { app.hubApi.testWebhookIntegration() }.onSuccess { msg = "Webhook test sent" }.onFailure { err = it.message } }
                            })
                            RRButtonSecondary("Clear", contentColor = RrColors.Danger, onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateWebhookIntegration("", false, disconnect = true) }
                                        .onSuccess { whUrl = ""; editingWebhook = false; msg = "Webhook removed"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            })
                        }
                    }

                    AnimatedVisibility(
                        visible = !whConnected || editingWebhook,
                        enter = expandVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
                        exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedMotion))
                    ) {
                        Column(modifier = Modifier.padding(top = if (whConnected) 10.dp else 0.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRTextInput(whUrl, { whUrl = it }, "Discord / Slack / HTTPS Webhook URL")
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                INTEGRATION_EVENTS.forEach { (k, lbl) ->
                                    RRChip(lbl, whEvents[k] == true, { whEvents[k] = !(whEvents[k] ?: false) }, RrColors.Purple)
                                }
                            }
                            RRButtonPrimary(if (whConnected) "Save Webhook Changes" else "Save Webhook", onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.updateWebhookIntegration(whUrl.trim(), whEnabled, whEvents.toMap()) }
                                        .onSuccess { editingWebhook = false; msg = "Webhook saved"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            }, modifier = Modifier.fillMaxWidth())
                        }
                    }
                }
            }

            // Integration Waitlist Vote
            item {
                RRFlatSection(title = "Upcoming Integrations Waitlist", subtitle = "Vote on connectors you want prioritized") {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("slack" to "Slack App", "pagerduty" to "PagerDuty", "datadog" to "Datadog", "prometheus_push" to "Prometheus Push").forEach { (cid, lbl) ->
                            val voted = cid in waitlistVotes
                            RRChip(if (voted) "$lbl (Voted)" else lbl, voted, {
                                scope.launch {
                                    runCatching { app.hubApi.voteWaitlist(cid) }
                                        .onSuccess { msg = "Vote recorded for $lbl"; refreshSecurity() }
                                        .onFailure { err = it.message }
                                }
                            }, RrColors.Info)
                        }
                    }
                }
            }

            // Password Update & Data Export
            item {
                RRFlatSection(title = "Password & Data Export") {
                    RRTextInput(curPw, { curPw = it }, "Current Password", visualTransformation = PasswordVisualTransformation())
                    Spacer(Modifier.height(8.dp))
                    RRTextInput(newPw, { newPw = it }, "New Password (8+ chars)", visualTransformation = PasswordVisualTransformation())
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonPrimary("Update Password", onClick = {
                            scope.launch { runCatching { app.hubApi.changePassword(curPw, newPw) }.onSuccess { msg = "Password updated"; curPw = ""; newPw = "" }.onFailure { err = it.message } }
                        }, modifier = Modifier.weight(1f))
                        RRButtonSecondary("Export Data", onClick = {
                            scope.launch { runCatching { app.hubApi.exportProfileData() }.onSuccess { exportedDataJson = prettyGson.toJson(it) }.onFailure { err = it.message } }
                        })
                    }
                }
            }

            item {
                RRFlatSection(title = "Danger Zone - Permanent Account Deletion") {
                    RRTextInput(delConfirmUser, { delConfirmUser = it }, "Type username (${uiState.user?.username})")
                    Spacer(Modifier.height(8.dp))
                    RRTextInput(delConfirmPw, { delConfirmPw = it }, "Account Password", visualTransformation = PasswordVisualTransformation())
                    Spacer(Modifier.height(10.dp))
                    RRButtonPrimary("Delete Account Permanently", containerColor = RrColors.Danger, onClick = { confirmDeleteAcct = true }, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        }
    }
}

private enum class SupportSubTab(val label: String) {
    TICKETS("My Tickets"),
    SPONSOR("Sponsor & Tips"),
    ADMIN_INBOX("Admin Inbox"),
    ADMIN_TIPS("Tips Ledger")
}

private data class SupportAttachmentDraft(val name: String, val mimeType: String, val dataUrl: String, val sizeBytes: Int)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SupportScreen(uiState: RedRelayUiState, onBack: () -> Unit) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()

    var subTab by remember { mutableStateOf(SupportSubTab.TICKETS) }
    var isAdminUser by remember { mutableStateOf(uiState.user?.isAdmin == true) }
    var tickets by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("support:tickets") ?: emptyList()) }
    var adminTickets by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("support:adminTickets") ?: emptyList()) }
    var adminTips by remember { mutableStateOf<List<Map<*, *>>>(LiveUiCache.get("support:adminTips") ?: emptyList()) }
    var openedTicket by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var openedTicketId by remember { mutableStateOf<String?>(null) }
    var openedAsAdmin by remember { mutableStateOf(false) }
    var replyText by remember { mutableStateOf("") }
    var replyStatus by remember { mutableStateOf("") }
    var replySendTg by remember { mutableStateOf(false) }
    var replySendEmail by remember { mutableStateOf(false) }

    var category by remember { mutableStateOf("support") }
    var priority by remember { mutableStateOf("normal") }
    var preferredChannel by remember { mutableStateOf("hub") }
    var tgHandle by remember { mutableStateOf("") }
    var meetingSlot by remember { mutableStateOf("") }
    var externalUrl by remember { mutableStateOf("") }
    var subject by remember { mutableStateOf("") }
    var body by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<SupportAttachmentDraft>>(emptyList()) }

    var adminFilterQuery by remember { mutableStateOf("") }
    var showRecipesSheet by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    val saveExport = rememberExportSaver(onSaved = { msg = it }, onError = { err = it })

    val attachmentPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri == null) return@rememberLauncherForActivityResult
        if (attachments.size >= 3) {
            err = "Maximum 3 attachments per ticket"
            return@rememberLauncherForActivityResult
        }
        scope.launch(Dispatchers.IO) {
            val res = runCatching {
                val cr = context.contentResolver
                val mime = cr.getType(uri) ?: "application/octet-stream"
                var fileName = "attachment"
                cr.query(uri, null, null, null, null)?.use { c ->
                    if (c.moveToFirst()) {
                        val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (idx >= 0) fileName = c.getString(idx) ?: fileName
                    }
                }
                val bytes = cr.openInputStream(uri)?.use { it.readBytes() } ?: error("Unable to read file")
                require(bytes.size <= 512 * 1024) { "Attachment exceeds 512KB limit" }
                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                SupportAttachmentDraft(fileName, mime, "data:$mime;base64,$b64", bytes.size)
            }
            withContext(Dispatchers.Main) {
                res.onSuccess { attachments = attachments + it }
                    .onFailure { err = it.message }
            }
        }
    }

    suspend fun loadTickets(silent: Boolean = true) {
        if (!uiState.authenticated) return
        if (!silent && tickets.isEmpty()) { loading = true; err = null }
        try {
            coroutineScope {
                val sumDef = async { runCatching { app.hubApi.getSupportSummary() } }
                val tickDef = async { runCatching { app.hubApi.getSupportTickets() } }
                val isKnownAdmin = isAdminUser || uiState.user?.isAdmin == true
                val adminTickDef = if (isKnownAdmin) async { runCatching { app.hubApi.getAdminSupportTickets(query = adminFilterQuery.trim()) } } else null
                val adminTipsDef = if (isKnownAdmin) async { runCatching { app.hubApi.getAdminSponsorTips() } } else null

                val errors = mutableListOf<String>()
                var becameAdmin = false
                sumDef.await().onSuccess { s ->
                    if (s["isAdmin"] == true) {
                        if (!isKnownAdmin) becameAdmin = true
                        isAdminUser = true
                    }
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                }
                tickDef.await().onSuccess {
                    @Suppress("UNCHECKED_CAST")
                    val nextT = (it["tickets"] as? List<Map<*, *>>).orEmpty()
                    tickets = nextT
                    LiveUiCache.put("support:tickets", nextT)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    errors.add(e.message ?: "Failed to load tickets")
                }
                if (adminTickDef != null && adminTipsDef != null) {
                    adminTickDef.await().onSuccess {
                        @Suppress("UNCHECKED_CAST")
                        adminTickets = (it["tickets"] as? List<Map<*, *>>).orEmpty()
                    }.onFailure { e ->
                        if (e is CancellationException) throw e
                    }
                    adminTipsDef.await().onSuccess {
                        @Suppress("UNCHECKED_CAST")
                        adminTips = (it["tips"] as? List<Map<*, *>>).orEmpty()
                    }.onFailure { e ->
                        if (e is CancellationException) throw e
                    }
                } else if (becameAdmin) {
                    val aTick = async { runCatching { app.hubApi.getAdminSupportTickets(query = adminFilterQuery.trim()) } }
                    val aTips = async { runCatching { app.hubApi.getAdminSponsorTips() } }
                    aTick.await().onSuccess {
                        @Suppress("UNCHECKED_CAST")
                        adminTickets = (it["tickets"] as? List<Map<*, *>>).orEmpty()
                    }
                    aTips.await().onSuccess {
                        @Suppress("UNCHECKED_CAST")
                        adminTips = (it["tips"] as? List<Map<*, *>>).orEmpty()
                    }
                }
                if (errors.isNotEmpty()) err = errors.joinToString(" • ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: "Failed to load support inbox"
        } finally {
            loading = false
        }
    }

    LaunchedEffect(uiState.authenticated) { loadTickets(silent = tickets.isNotEmpty()) }
    LaunchedEffect(uiState.authenticated) {
        if (!uiState.authenticated) return@LaunchedEffect
        while (true) {
            delay(10_000L)
            loadTickets(silent = true)
        }
    }

    if (showRecipesSheet) {
        SdkSnippetsAndRecipesSheet(
            hubBaseUrl = uiState.config.hubUrl,
            nodeId = uiState.selectedNodeId ?: "<NODE_ID>",
            dbIndex = 0,
            tokenOrUriHint = "",
            onDismiss = { showRecipesSheet = false }
        )
    }

    if (openedTicket != null && openedTicketId != null) {
        val tObj = openedTicket!!["ticket"] as? Map<*, *> ?: openedTicket!!
        @Suppress("UNCHECKED_CAST")
        val messages = (openedTicket!!["messages"] as? List<Map<*, *>>)
            ?: (tObj["messages"] as? List<Map<*, *>>).orEmpty()

        RRBottomSheet(
            title = tObj["subject"]?.toString() ?: "Support Ticket",
            subtitle = "Status: ${tObj["status"]?.toString()?.uppercase() ?: "OPEN"} • ${tObj["category"] ?: ""}",
            onDismiss = { openedTicket = null; openedTicketId = null }
        ) {
            Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                messages.forEach { m ->
                    val sender = m["senderRole"]?.toString() ?: m["sender"]?.toString() ?: "user"
                    val txt = (m["text"] ?: m["message"] ?: m["body"])?.toString().orEmpty()
                    Text("$sender: $txt", style = MaterialTheme.typography.bodyMedium, color = if (sender == "admin") RrColors.Info else RrColors.TextPrimary)
                }
                RRDivider()
                if (openedAsAdmin) {
                    RRFilterBar(
                        options = listOf("open", "in_progress", "resolved", "closed").map { FilterChipOption(it, it.uppercase()) },
                        selected = replyStatus,
                        onSelect = { replyStatus = it }
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRChip("Notify TG", replySendTg, { replySendTg = !replySendTg }, RrColors.Info)
                        RRChip("Notify Email", replySendEmail, { replySendEmail = !replySendEmail }, RrColors.Success)
                    }
                }
                RRTextInput(replyText, { replyText = it }, "Reply Message", singleLine = false)
                RRButtonPrimary("Send Reply", onClick = {
                    if (replyText.isBlank()) return@RRButtonPrimary
                    scope.launch {
                        runCatching {
                            app.hubApi.replySupportTicket(
                                ticketId = openedTicketId!!,
                                text = replyText.trim(),
                                asAdmin = openedAsAdmin,
                                nextStatus = replyStatus.ifBlank { null },
                                sendTelegram = replySendTg,
                                sendEmail = replySendEmail
                            )
                        }.onSuccess {
                            replyText = ""
                            openedTicket = app.hubApi.getSupportTicketDetail(openedTicketId!!)
                            msg = "Reply posted"
                            loadTickets()
                        }.onFailure { err = it.message }
                    }
                }, modifier = Modifier.fillMaxWidth())
                if (openedAsAdmin) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonSecondary("Direct TG Ping", onClick = {
                            scope.launch {
                                runCatching { app.hubApi.directTelegramSupportTicket(openedTicketId!!, replyText.trim()) }
                                    .onSuccess { msg = "Sent direct Telegram ping" }
                                    .onFailure { err = it.message }
                            }
                        }, modifier = Modifier.weight(1f))
                        RRButtonSecondary("Delete Ticket", contentColor = RrColors.Danger, onClick = {
                            scope.launch {
                                runCatching { app.hubApi.deleteSupportTicket(openedTicketId!!) }
                                    .onSuccess { openedTicket = null; openedTicketId = null; msg = "Ticket deleted"; loadTickets() }
                                    .onFailure { err = it.message }
                            }
                        }, modifier = Modifier.weight(1f))
                    }
                }
            }
        }
    }

    val visibleTabs = remember(isAdminUser) {
        buildList {
            add(SupportSubTab.TICKETS to SupportSubTab.TICKETS.label)
            add(SupportSubTab.SPONSOR to SupportSubTab.SPONSOR.label)
            if (isAdminUser) {
                add(SupportSubTab.ADMIN_INBOX to SupportSubTab.ADMIN_INBOX.label)
                add(SupportSubTab.ADMIN_TIPS to SupportSubTab.ADMIN_TIPS.label)
            }
        }
    }

    Column(modifier = Modifier.fillMaxSize().imePadding()) {
        RRTopAppBar(
            title = "Support, Inbox & Sponsor",
            subtitle = if (isAdminUser) "Founder Admin Controls Active" else "Tickets, SDK recipes & tips",
            onBack = onBack,
            trailingActions = {
                RRButtonSecondary("SDK Code", onClick = { showRecipesSheet = true })
            },
            onRefresh = { scope.launch { loadTickets() } }
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadTickets() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            item {
                RRSubNavigation(visibleTabs, subTab, { subTab = it })
            }

            if (loading && tickets.isEmpty() && subTab == SupportSubTab.TICKETS) {
                item { RRLoadingSkeleton(2) }
            }

            when (subTab) {
                SupportSubTab.SPONSOR -> {
                    item {
                        SponsorSection(app, onMessage = { msg = it }, onError = { err = it })
                    }
                }

                SupportSubTab.TICKETS -> {
                    if (!uiState.authenticated) {
                        item { RREmptyState(Icons.AutoMirrored.Outlined.HelpOutline, "Sign In for Support Tickets", "Sign in to submit tickets and read support replies.") }
                    } else {
                        item {
                            RRFlatSection(title = "Submit Support Ticket") {
                                Text("Category", style = MaterialTheme.typography.labelMedium)
                                RRFilterBar(
                                    options = listOf("support", "bug", "suggestion", "collaboration", "meeting").map { FilterChipOption(it, it.replaceFirstChar { c -> c.uppercase() }) },
                                    selected = category,
                                    onSelect = { category = it }
                                )
                                Spacer(Modifier.height(6.dp))
                                Text("Priority & Response Channel", style = MaterialTheme.typography.labelMedium)
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    listOf("low", "normal", "high", "urgent").forEach { pr ->
                                        RRChip(pr.uppercase(), priority == pr, { priority = pr }, if (pr == "urgent") RrColors.Danger else RrColors.Warning)
                                    }
                                }
                                Spacer(Modifier.height(6.dp))
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    listOf("hub", "telegram", "email", "meeting").forEach { ch ->
                                        RRChip("Via ${ch.uppercase()}", preferredChannel == ch, { preferredChannel = ch }, RrColors.Info)
                                    }
                                }
                                if (preferredChannel == "telegram") {
                                    Spacer(Modifier.height(6.dp))
                                    RRTextInput(tgHandle, { tgHandle = it }, "Telegram @handle")
                                } else if (preferredChannel == "meeting") {
                                    Spacer(Modifier.height(6.dp))
                                    RRTextInput(meetingSlot, { meetingSlot = it }, "Preferred Meeting Slot (UTC)")
                                }
                                Spacer(Modifier.height(8.dp))
                                RRTextInput(subject, { subject = it }, "Subject")
                                Spacer(Modifier.height(8.dp))
                                RRTextInput(body, { body = it }, "Describe your question, collaboration, or bug", singleLine = false)
                                Spacer(Modifier.height(8.dp))
                                RRTextInput(externalUrl, { externalUrl = it }, "Optional Link / Repo / Screenshot URL")
                                Spacer(Modifier.height(8.dp))
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    RRButtonSecondary("Attach Image/Log (${attachments.size}/3)", onClick = { attachmentPicker.launch("*/*") }, modifier = Modifier.weight(1f))
                                    if (attachments.isNotEmpty()) {
                                        RRButtonSecondary("Clear", onClick = { attachments = emptyList() })
                                    }
                                }
                                if (attachments.isNotEmpty()) {
                                    Text(attachments.joinToString { "${it.name} (${it.sizeBytes / 1024}KB)" }, style = MaterialTheme.typography.bodySmall, color = RrColors.Info)
                                }
                                Spacer(Modifier.height(10.dp))
                                RRButtonPrimary("Submit Ticket", onClick = {
                                    scope.launch {
                                        val attList = attachments.map { mapOf("name" to it.name, "mimeType" to it.mimeType, "dataUrl" to it.dataUrl) }
                                        runCatching {
                                            app.hubApi.createSupportTicketFull(
                                                subject = subject.trim(),
                                                category = category,
                                                priority = priority,
                                                message = body.trim(),
                                                preferredChannel = preferredChannel,
                                                telegramHandle = tgHandle.trim(),
                                                meetingSlot = meetingSlot.trim(),
                                                externalUrl = externalUrl.trim(),
                                                attachments = attList
                                            )
                                        }.onSuccess {
                                            subject = ""; body = ""; attachments = emptyList(); externalUrl = ""
                                            msg = "Support ticket submitted"
                                            loadTickets()
                                        }.onFailure { err = it.message }
                                    }
                                }, modifier = Modifier.fillMaxWidth())
                            }
                        }

                        if (tickets.isNotEmpty()) {
                            item {
                                RRFlatSection(title = "Your Tickets (${tickets.size})", subtitle = "Tap any ticket to read replies") { Spacer(Modifier.height(0.dp)) }
                                RRGroupedList {
                                    tickets.forEachIndexed { idx, t ->
                                        if (idx > 0) RRDivider()
                                        val tid = t["ticketId"]?.toString() ?: t["_id"]?.toString().orEmpty()
                                        Row(
                                            modifier = Modifier.fillMaxWidth().clickable(enabled = tid.isNotBlank()) {
                                                scope.launch {
                                                    runCatching { app.hubApi.getSupportTicketDetail(tid) }
                                                        .onSuccess { openedAsAdmin = false; openedTicketId = tid; openedTicket = it }
                                                        .onFailure { err = it.message }
                                                }
                                            }.padding(14.dp),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                            verticalAlignment = Alignment.CenterVertically
                                        ) {
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(t["subject"]?.toString() ?: "Ticket", style = MaterialTheme.typography.titleSmall)
                                                Text("${t["category"] ?: "support"} • ${t["createdAt"]?.toString()?.take(19)?.replace("T", " ") ?: ""}", style = MaterialTheme.typography.bodySmall)
                                            }
                                            StatusPill(t["status"]?.toString()?.uppercase() ?: "OPEN", RrColors.Info)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                SupportSubTab.ADMIN_INBOX -> {
                    item {
                        RRFlatSection(title = "Founder Admin Support Inbox (${adminTickets.size})") {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                RRTextInput(adminFilterQuery, { adminFilterQuery = it }, "Search tickets / users...", modifier = Modifier.weight(1f))
                                RRButtonSecondary("Filter", onClick = { scope.launch { loadTickets() } })
                            }
                        }
                    }
                    if (adminTickets.isEmpty()) {
                        item { RREmptyState(Icons.AutoMirrored.Outlined.HelpOutline, "Inbox Empty", "No support tickets match the current query.") }
                    } else {
                        item {
                            RRGroupedList {
                                adminTickets.forEachIndexed { idx, t ->
                                    if (idx > 0) RRDivider()
                                    val tid = t["ticketId"]?.toString() ?: t["_id"]?.toString().orEmpty()
                                    Row(
                                        modifier = Modifier.fillMaxWidth().clickable(enabled = tid.isNotBlank()) {
                                            scope.launch {
                                                runCatching { app.hubApi.getSupportTicketDetail(tid) }
                                                    .onSuccess { openedAsAdmin = true; replyStatus = t["status"]?.toString().orEmpty(); openedTicketId = tid; openedTicket = it }
                                                    .onFailure { err = it.message }
                                            }
                                        }.padding(14.dp),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text("${t["subject"] ?: "Ticket"} (@${t["username"] ?: "user"})", style = MaterialTheme.typography.titleSmall)
                                            Text("${t["category"]} • ${t["priority"]} • ${t["preferredChannel"] ?: "hub"}", style = MaterialTheme.typography.bodySmall)
                                        }
                                        StatusPill(t["status"]?.toString()?.uppercase() ?: "OPEN", RrColors.Crimson)
                                    }
                                }
                            }
                        }
                    }
                }

                SupportSubTab.ADMIN_TIPS -> {
                    item {
                        RRFlatSection(
                            title = "Sponsor UTR Tips Ledger (${adminTips.size})",
                            action = {
                                RRButtonSecondary("Export CSV", icon = Icons.Outlined.Download, onClick = {
                                    val sb = StringBuilder("id,name,amount,utr,status,createdAt\n")
                                    adminTips.forEach { tip ->
                                        sb.append("${tip["_id"]},${tip["supporterName"] ?: ""},${tip["amount"] ?: 0},${tip["utr"] ?: ""},${tip["status"] ?: ""},${tip["createdAt"] ?: ""}\n")
                                    }
                                    saveExport("redrelay-sponsor-tips.csv", sb.toString())
                                })
                            }
                        ) { Spacer(Modifier.height(0.dp)) }
                        RRGroupedList {
                            adminTips.forEachIndexed { idx, tip ->
                                if (idx > 0) RRDivider()
                                val tid = (tip["tipId"] ?: tip["_id"] ?: tip["id"])?.toString().orEmpty()
                                val st = tip["status"]?.toString() ?: "pending"
                                Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                        Text("INR ${tip["amount"] ?: 0} • ${tip["supporterName"] ?: "Supporter"}", style = MaterialTheme.typography.titleSmall)
                                        StatusPill(st.uppercase(), if (st == "verified") RrColors.Success else if (st == "rejected") RrColors.Danger else RrColors.Warning)
                                    }
                                    Text("UTR: ${tip["utr"] ?: "--"} ${tip["note"]?.let { "• $it" } ?: ""}", style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                                    if (tid.isNotBlank()) {
                                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            RRButtonSecondary("Verify", onClick = {
                                                scope.launch { runCatching { app.hubApi.updateAdminSponsorTipStatus(tid, "verified") }.onSuccess { msg = "Tip verified"; loadTickets() }.onFailure { err = it.message } }
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Reject", contentColor = RrColors.Warning, onClick = {
                                                scope.launch { runCatching { app.hubApi.updateAdminSponsorTipStatus(tid, "rejected") }.onSuccess { msg = "Tip rejected"; loadTickets() }.onFailure { err = it.message } }
                                            }, modifier = Modifier.weight(1f))
                                            RRButtonSecondary("Delete", contentColor = RrColors.Danger, onClick = {
                                                scope.launch { runCatching { app.hubApi.deleteAdminSponsorTip(tid) }.onSuccess { msg = "Tip removed"; loadTickets() }.onFailure { err = it.message } }
                                            })
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun SettingsScreen(
    uiState: RedRelayUiState,
    vm: RedRelayViewModel,
    permStatus: PermissionStatusSnapshot,
    onOpenPermissionCenter: () -> Unit,
    onOpenDiagnostics: () -> Unit,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val node = uiState.nodes.firstOrNull { it.nodeId == uiState.selectedNodeId } ?: uiState.nodes.firstOrNull()

    val notifPrefs by vm.notifPrefs.collectAsState()
    var cfg by remember(uiState.config) { mutableStateOf(uiState.config) }
    var maxMem by remember { mutableStateOf(cfg.redisMaxMemory) }
    var cutoff by remember { mutableFloatStateOf(cfg.thermalHardCutoffC.toFloat()) }
    var hubUrl by remember { mutableStateOf(cfg.hubUrl) }

    // Personal BYO MongoDB (exact storage/policy backend contract)
    var byoUri by remember { mutableStateOf("") }
    var byoStatus by remember { mutableStateOf<String?>(LiveUiCache.get("settings:byoStatus")) }
    var byoSnapshots by remember { mutableStateOf(true) }
    var byoBridge by remember { mutableStateOf(true) }

    // Unified Zero-Lock-in Cloud Backup (Turso / MongoDB / Disabled)
    var cloudBackupStatus by remember { mutableStateOf<String?>(LiveUiCache.get("settings:cloudBackupStatus")) }
    var cloudBackupProvider by remember { mutableStateOf("turso") }
    var cloudBackupEnabled by remember { mutableStateOf(false) }
    var tursoUrlIn by remember { mutableStateOf("") }
    var tursoTokenIn by remember { mutableStateOf("") }
    var cloudMongoUriIn by remember { mutableStateOf("") }
    var cloudBackupBusy by remember { mutableStateOf(false) }

    // Remote Hub Node Settings Sync
    var remoteAof by remember { mutableStateOf(true) }
    var remoteAuditWrites by remember { mutableStateOf(true) }
    var remoteAuditReads by remember { mutableStateOf(false) }
    var remoteEco by remember { mutableStateOf(false) }
    var remoteThrottle by remember { mutableStateOf(false) }
    var remoteHideSensitive by remember { mutableStateOf(true) }
    var remoteRedactValues by remember { mutableStateOf(false) }
    var remotePipelineCap by remember { mutableStateOf("200") }

    var confirmWipeTelemetry by remember { mutableStateOf(false) }
    var confirmRotateMaster by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }

    fun persistLocalCfg(onSaved: (() -> Unit)? = null, mutate: (com.redrelay.android.core.RedRelayConfig) -> Unit) {
        scope.launch(Dispatchers.IO) {
            runCatching {
                val fresh = app.configManager.load()
                mutate(fresh)
                app.configManager.save(fresh)
                app.configManager.loadCached()
            }.onSuccess { updated ->
                withContext(Dispatchers.Main) {
                    cfg = updated
                    onSaved?.invoke()
                }
            }.onFailure { ex ->
                withContext(Dispatchers.Main) { err = ex.message ?: "Failed to save settings" }
            }
        }
    }

    suspend fun loadSettings(silent: Boolean = true) {
        if (!uiState.authenticated) return
        if (!silent && byoStatus == null) { loading = true; err = null }
        try {
            coroutineScope {
                val cbDef = async { runCatching { app.hubApi.getBackupConfig() } }
                val byoDef = async { runCatching { app.hubApi.getByoMongoStatus() } }
                val nsDef = if (node != null) async { runCatching { app.hubApi.getNodeSettings(node.nodeId) } } else null
                val errors = mutableListOf<String>()
                cbDef.await().onSuccess { res ->
                    val enabled = res["backupEnabled"] == true
                    val prov = res["backupProvider"]?.toString()?.lowercase() ?: "none"
                    val host = res["maskedHost"]?.toString().orEmpty()
                    cloudBackupEnabled = enabled
                    if (enabled && (prov == "turso" || prov == "mongodb")) cloudBackupProvider = prov
                    val txt = when {
                        enabled && prov == "turso" -> "Active: Turso" + if (host.isNotBlank()) " ($host)" else ""
                        enabled && prov == "mongodb" -> "Active: MongoDB" + if (host.isNotBlank()) " ($host)" else ""
                        else -> "Disabled (In-Memory Redis)"
                    }
                    cloudBackupStatus = txt
                    LiveUiCache.put("settings:cloudBackupStatus", txt)
                }
                byoDef.await().onSuccess { res ->
                    val st = res["storage"] as? Map<*, *>
                    val connected = st?.get("connected") == true
                    val hint = st?.get("hint")?.toString() ?: "Personal Atlas"
                    byoSnapshots = st?.get("useForSnapshots") != false
                    byoBridge = st?.get("useForBridge") != false
                    val stTxt = if (connected) "Connected ($hint)" else "Shared Hub Storage"
                    byoStatus = stTxt
                    LiveUiCache.put("settings:byoStatus", stTxt)
                }.onFailure { e ->
                    if (e is CancellationException) throw e
                    errors.add(e.message ?: "Failed to load storage status")
                }
                nsDef?.await()?.onSuccess { ns ->
                    val cfgMap = ns["settings"] as? Map<*, *> ?: ns
                    remoteAof = cfgMap["aofEnabled"] != false
                    remoteAuditWrites = cfgMap["auditLogWrites"] != false
                    remoteAuditReads = cfgMap["auditLogReads"] == true
                    remoteEco = cfgMap["thermalEcoOn"] == true
                    remoteThrottle = cfgMap["thermalThrottleOn"] == true
                    remotePipelineCap = (cfgMap["maxPipelineSize"] ?: 200).toString()
                    val priv = cfgMap["privacy"] as? Map<*, *>
                    if (priv != null) {
                        remoteHideSensitive = priv["hideSensitiveTelemetry"] != false
                        remoteRedactValues = priv["redactValuesInLogs"] == true
                    }
                }?.onFailure { e ->
                    if (e is CancellationException) throw e
                    errors.add(e.message ?: "Failed to load node settings")
                }
                if (errors.isNotEmpty()) err = errors.joinToString(" • ")
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: "Failed to load settings"
        } finally {
            loading = false
        }
    }

    LaunchedEffect(uiState.authenticated, node?.nodeId) { loadSettings() }

    if (confirmWipeTelemetry && node != null) {
        RRConfirmationDialog(
            title = "Wipe Stored Node Telemetry?",
            message = "Clears saved hardware metrics history on Central Hub for ${node.nodeName}.",
            confirmLabel = "Wipe",
            destructive = true,
            onDismiss = { confirmWipeTelemetry = false },
            onConfirm = {
                confirmWipeTelemetry = false
                scope.launch { runCatching { app.hubApi.wipeNodeTelemetry(node.nodeId) }.onSuccess { msg = "Telemetry wiped on Hub" }.onFailure { err = it.message } }
            }
        )
    }

    if (confirmRotateMaster && node != null) {
        RRConfirmationDialog(
            title = "Rotate Node Master Password?",
            message = "Issues a new master password on ${node.nodeName}.",
            confirmLabel = "Rotate",
            destructive = true,
            onDismiss = { confirmRotateMaster = false },
            onConfirm = {
                confirmRotateMaster = false
                scope.launch { runCatching { app.hubApi.rotateNodeMasterPassword(node.nodeId) }.onSuccess { msg = "Node master password rotated" }.onFailure { err = it.message } }
            }
        )
    }

    val settingsListState = rememberLazyListState()
    val settingsScrolled by remember(settingsListState) { derivedStateOf { settingsListState.firstVisibleItemIndex > 0 || settingsListState.firstVisibleItemScrollOffset > 8 } }
    var showFounderVault by remember { mutableStateOf(false) }

    if (showFounderVault && uiState.user?.isFounderEligible == true) {
        AdminVaultScreen(onBack = { showFounderVault = false })
        return
    }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = stringResource(R.string.settings_title),
            subtitle = stringResource(R.string.settings_subtitle),
            elevatedOnScroll = settingsScrolled,
            onBack = onBack
        )

        LazyColumn(
            state = settingsListState,
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { loadSettings() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            // Global Language, Timezone & Detected Region Card
            item {
                var selectedLang by remember { mutableStateOf(LocaleAndTimeHelper.getSavedLanguage(context)) }
                var selectedTz by remember { mutableStateOf(LocaleAndTimeHelper.getSavedTimezone(context)) }
                val autoLabel = stringResource(R.string.timezone_auto)
                val tzOptions = remember(autoLabel) { LocaleAndTimeHelper.listTimezones(autoLabel) }
                val regionText = remember(selectedTz) {
                    val tzRegion = java.time.ZoneId.systemDefault().id
                    tzRegion
                }
                RRElevatedPanel(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp)
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(
                                text = stringResource(R.string.lang_region_title),
                                style = MaterialTheme.typography.titleMedium,
                                color = RrColors.TextPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            StatusPill(
                                stringResource(R.string.region_badge, regionText.substringBefore("/"), "Auto"),
                                RrColors.Success
                            )
                        }
                        Text(
                            text = stringResource(R.string.lang_region_sub),
                            style = MaterialTheme.typography.bodySmall,
                            color = RrColors.TextSecondary
                        )
                        Text(
                            text = stringResource(R.string.language_label),
                            style = MaterialTheme.typography.labelMedium,
                            color = RrColors.TextSecondary
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            LocaleAndTimeHelper.SUPPORTED_LANGUAGES.forEach { lang ->
                                RRChip(
                                    lang.nativeName,
                                    selectedLang == lang.code,
                                    {
                                        selectedLang = lang.code
                                        LocaleAndTimeHelper.setLanguage(context, lang.code, recreateActivity = true)
                                    }
                                )
                            }
                        }
                        Text(
                            text = stringResource(R.string.timezone_label),
                            style = MaterialTheme.typography.labelMedium,
                            color = RrColors.TextSecondary
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            tzOptions.take(8).forEach { opt ->
                                RRChip(
                                    if (opt.id == "auto") autoLabel else opt.id.substringAfter("/").replace('_', ' '),
                                    selectedTz == opt.id,
                                    {
                                        selectedTz = opt.id
                                        LocaleAndTimeHelper.setTimezone(context, opt.id)
                                        msg = opt.label
                                    }
                                )
                            }
                        }
                    }
                }
            }

            // Auto-Tuned Hardware Profile Badge
            item {
                com.redrelay.android.ui.design.DeviceTierBadge(profile = app.deviceProfile)
            }

            // Stealth Founder Admin Vault (shown ONLY when server marks isFounderEligible == true)
            if (uiState.user?.isFounderEligible == true) {
                item {
                    RRFlatSection(
                        title = "Founder Vault",
                        subtitle = "Live runtime config, quotas, kill switch & audit trail"
                    ) {
                        RRButtonPrimary(
                            text = "Open Founder Vault",
                            onClick = { showFounderVault = true },
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            }

            // 0. Appearance
            item {
                RRFlatSection(title = "Appearance", subtitle = "Liquid Glass theme & system bar contrast") {
                    RRSegmentedControl(
                        options = listOf("dark" to "Dark", "light" to "Light", "system" to "System"),
                        selected = uiState.themeMode,
                        onSelect = { vm.setThemeMode(it) }
                    )
                }
            }

            // 1. Operating Mode
            item {
                RRFlatSection(title = "Device Operating Mode") {
                    RRSegmentedControl(
                        options = listOf(
                            ConfigManager.MODE_EDGE_AND_CONTROLLER to "Edge + Controller",
                            ConfigManager.MODE_CONTROLLER_ONLY to "Controller Only"
                        ),
                        selected = uiState.operatingMode,
                        onSelect = { vm.setOperatingMode(it) }
                    )
                }
            }

            // 1b. Mobile Push Notifications (Telegram-style Android Alerts)
            item {
                RRFlatSection(
                    title = "Mobile Push Alerts",
                    subtitle = "Get clean phone notifications for logins, security & node alerts",
                    action = {
                        StatusPill(
                            label = if (notifPrefs.enabled && permStatus.notificationsGranted) "ACTIVE" else if (!permStatus.notificationsGranted) "PERM OFF" else "PAUSED",
                            color = if (notifPrefs.enabled && permStatus.notificationsGranted) RrColors.Success else RrColors.Warning
                        )
                    }
                ) {
                    if (!permStatus.notificationsGranted) {
                        RRAlertBanner(
                            message = "Android notification permission is turned off. Enable it to receive mobile alerts.",
                            severity = AlertBannerSeverity.WARNING,
                            onRetry = onOpenPermissionCenter,
                            horizontalPadding = 0.dp
                        )
                        Spacer(Modifier.height(8.dp))
                    }
                    RRGroupedList(horizontalPadding = 0.dp) {
                        RRSystemSettingRow(
                            title = "Enable Mobile Alert Notifications",
                            subtitle = "Mirrors Telegram-style alerts directly to your phone",
                            checked = notifPrefs.enabled,
                            onCheckedChange = { on -> vm.updateNotificationPrefs { it.copy(enabled = on) } }
                        )
                        RRDivider()
                        RRSystemSettingRow(
                            title = "Login & New Session Alerts",
                            subtitle = "Instant alert with IP & device when someone signs in",
                            checked = notifPrefs.loginAlerts,
                            onCheckedChange = { on -> vm.updateNotificationPrefs { it.copy(loginAlerts = on) } }
                        )
                        RRDivider()
                        RRSystemSettingRow(
                            title = "Security & API Token Alerts",
                            subtitle = "Password changes, token revocations & firewall denials",
                            checked = notifPrefs.securityAlerts,
                            onCheckedChange = { on -> vm.updateNotificationPrefs { it.copy(securityAlerts = on) } }
                        )
                        RRDivider()
                        RRSystemSettingRow(
                            title = "Node Offline & Incident Alerts",
                            subtitle = "Alerts when a phone, Render, or GitHub node drops",
                            checked = notifPrefs.nodeAlerts,
                            onCheckedChange = { on -> vm.updateNotificationPrefs { it.copy(nodeAlerts = on) } }
                        )
                        RRDivider()
                        RRSystemSettingRow(
                            title = "Backups & Cloud Events",
                            subtitle = "RRB3 backup completions & cloud runner updates",
                            checked = notifPrefs.opsAlerts,
                            onCheckedChange = { on -> vm.updateNotificationPrefs { it.copy(opsAlerts = on) } }
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonPrimary(
                            text = "Send Test Alert",
                            onClick = {
                                vm.sendTestMobileNotification()
                                msg = "Test alert sent to your notification bar!"
                            },
                            modifier = Modifier.weight(1f)
                        )
                        RRButtonSecondary(
                            text = "OS Perms",
                            onClick = onOpenPermissionCenter
                        )
                    }
                }
            }

            // 2. Android System & Permissions Hub Links
            item {
                RRFlatSection(title = "Android Runtime & Diagnostics") { Spacer(Modifier.height(0.dp)) }
                RRGroupedList {
                    RRSystemSettingRow(
                        title = "Android Permission Center",
                        subtitle = permStatus.readinessSummary,
                        trailingText = if (permStatus.essentialEdgeMissingCount > 0) "${permStatus.essentialEdgeMissingCount} Needed" else "Ready",
                        onClick = onOpenPermissionCenter
                    )
                    RRDivider()
                    RRSystemSettingRow(
                        title = "Hardware & Battery Diagnostics",
                        subtitle = "Battery health, radio generation, and traffic counters",
                        trailingText = "Inspect",
                        onClick = onOpenDiagnostics
                    )
                }
            }

            // 3. Local Redis & Thermal Guard
            item {
                RRFlatSection(title = "Local Redis Engine & Thermal Guard") {
                    RRTextInput(maxMem, { maxMem = it }, "Max Memory (e.g. 256mb, 384mb, 512mb)")
                    Spacer(Modifier.height(8.dp))
                    RRSlider(
                        title = "Hard Thermal Write Cutoff",
                        value = cutoff,
                        valueLabel = "${cutoff.toInt()}C",
                        range = 36f..60f,
                        onValueChange = { cutoff = it }
                    )
                    RRFilterBar(
                        options = ConfigManager.VALID_EVICTION_POLICIES.map { FilterChipOption(it, it) },
                        selected = cfg.redisEvictionPolicy,
                        onSelect = { pol -> persistLocalCfg { it.redisEvictionPolicy = pol } }
                    )
                    Spacer(Modifier.height(10.dp))
                    RRButtonPrimary("Apply Local Engine Settings", onClick = {
                        val mm = maxMem.trim().lowercase()
                        if (!Regex("^\\d+(mb|gb|m|g|kb|k)$").matches(mm)) {
                            err = "Invalid memory format (use e.g. 384mb)"
                            return@RRButtonPrimary
                        }
                        val cutoffVal = cutoff.toInt()
                        persistLocalCfg(onSaved = { msg = "Applied Redis settings" }) {
                            it.redisMaxMemory = mm
                            it.thermalHardCutoffC = cutoffVal
                        }
                    }, modifier = Modifier.fillMaxWidth())
                }
            }

            // 4. Remote Node Cloud Sync & Privacy Maintenance (Instant Auto-Save Toggles)
            if (uiState.authenticated && node != null) {
                item {
                    fun syncRemoteNodeSetting(patch: Map<String, Any?>, label: String, onRevert: () -> Unit) {
                        scope.launch {
                            runCatching { app.hubApi.saveNodeSettings(node.nodeId, patch) }
                                .onSuccess { msg = label }
                                .onFailure { onRevert(); err = it.message }
                        }
                    }
                    fun syncRemotePrivacy(nextHide: Boolean, nextRedact: Boolean, label: String, onRevert: () -> Unit) {
                        scope.launch {
                            runCatching {
                                app.hubApi.saveNodePrivacy(
                                    node.nodeId,
                                    mapOf("hideSensitiveTelemetry" to nextHide, "redactValuesInLogs" to nextRedact)
                                )
                            }.onSuccess { msg = label }
                                .onFailure { onRevert(); err = it.message }
                        }
                    }

                    RRFlatSection(title = "Remote Node Settings & Privacy", subtitle = "${node.nodeName} · Instant toggle sync") {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            RRSystemSettingRow("AOF Persistence Enabled", checked = remoteAof, onCheckedChange = { next ->
                                val prev = remoteAof; remoteAof = next
                                syncRemoteNodeSetting(mapOf("aofEnabled" to next), "AOF Persistence: ${if (next) "ON" else "OFF"}") { remoteAof = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Audit Log Writes", checked = remoteAuditWrites, onCheckedChange = { next ->
                                val prev = remoteAuditWrites; remoteAuditWrites = next
                                syncRemoteNodeSetting(mapOf("auditLogWrites" to next), "Audit Log Writes: ${if (next) "ON" else "OFF"}") { remoteAuditWrites = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Audit Log Reads (Verbose)", checked = remoteAuditReads, onCheckedChange = { next ->
                                val prev = remoteAuditReads; remoteAuditReads = next
                                syncRemoteNodeSetting(mapOf("auditLogReads" to next), "Audit Log Reads: ${if (next) "ON" else "OFF"}") { remoteAuditReads = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Thermal Eco Mode", checked = remoteEco, onCheckedChange = { next ->
                                val prev = remoteEco; remoteEco = next
                                syncRemoteNodeSetting(mapOf("thermalEcoOn" to next), "Thermal Eco: ${if (next) "ON" else "OFF"}") { remoteEco = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Thermal Write Throttle", checked = remoteThrottle, onCheckedChange = { next ->
                                val prev = remoteThrottle; remoteThrottle = next
                                syncRemoteNodeSetting(mapOf("thermalThrottleOn" to next), "Thermal Throttle: ${if (next) "ON" else "OFF"}") { remoteThrottle = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Hide Sensitive Device IP/Host", checked = remoteHideSensitive, onCheckedChange = { next ->
                                val prev = remoteHideSensitive; remoteHideSensitive = next
                                syncRemotePrivacy(next, remoteRedactValues, "Hide Device IP: ${if (next) "ON" else "OFF"}") { remoteHideSensitive = prev }
                            })
                            RRDivider()
                            RRSystemSettingRow("Redact Redis Values in Hub Logs", checked = remoteRedactValues, onCheckedChange = { next ->
                                val prev = remoteRedactValues; remoteRedactValues = next
                                syncRemotePrivacy(remoteHideSensitive, next, "Redact Log Values: ${if (next) "ON" else "OFF"}") { remoteRedactValues = prev }
                            })
                        }
                        Spacer(Modifier.height(10.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            RRTextInput(remotePipelineCap, { remotePipelineCap = it.filter { c -> c.isDigit() } }, "Max Pipeline Batch Size", modifier = Modifier.weight(1f))
                            RRButtonPrimary("Apply", onClick = {
                                val cap = remotePipelineCap.toIntOrNull()?.coerceIn(10, 500) ?: 200
                                remotePipelineCap = cap.toString()
                                syncRemoteNodeSetting(mapOf("maxPipelineSize" to cap), "Pipeline cap updated to $cap") {}
                            })
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonSecondary("Rotate Password", onClick = { confirmRotateMaster = true }, modifier = Modifier.weight(1f))
                            RRButtonSecondary("Wipe Hub Telemetry", contentColor = RrColors.Danger, onClick = { confirmWipeTelemetry = true }, modifier = Modifier.weight(1f))
                        }
                    }
                }
            }

            // 4b. Zero-Lock-in Cloud Backup (BYO-DB: Turso / MongoDB / Disable)
            if (uiState.authenticated) {
                item {
                    RRFlatSection(
                        title = "Cloud Backup (BYO-DB)",
                        subtitle = cloudBackupStatus ?: "Checking status..."
                    ) {
                        Text(
                            "Your data stays 100% yours. Connect Turso (5 GB free, zero IP whitelist) or MongoDB Atlas for automatic cloud failover, or disable for pure in-memory Redis.",
                            color = RrColors.TextSecondary,
                            style = MaterialTheme.typography.bodySmall
                        )
                        Spacer(Modifier.height(10.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (cloudBackupProvider == "turso") {
                                RRButtonPrimary("Turso (Rec.)", onClick = { cloudBackupProvider = "turso" }, modifier = Modifier.weight(1f))
                            } else {
                                RRButtonSecondary("Turso (Rec.)", onClick = { cloudBackupProvider = "turso" }, modifier = Modifier.weight(1f))
                            }
                            if (cloudBackupProvider == "mongodb") {
                                RRButtonPrimary("MongoDB", onClick = { cloudBackupProvider = "mongodb" }, modifier = Modifier.weight(1f))
                            } else {
                                RRButtonSecondary("MongoDB", onClick = { cloudBackupProvider = "mongodb" }, modifier = Modifier.weight(1f))
                            }
                            if (cloudBackupProvider == "none") {
                                RRButtonPrimary("Disable", onClick = { cloudBackupProvider = "none" }, modifier = Modifier.weight(1f))
                            } else {
                                RRButtonSecondary("Disable", contentColor = RrColors.Danger, onClick = { cloudBackupProvider = "none" }, modifier = Modifier.weight(1f))
                            }
                        }
                        Spacer(Modifier.height(10.dp))
                        if (cloudBackupProvider == "turso") {
                            RRTextInput(tursoUrlIn, { tursoUrlIn = it }, "libsql://your-db-org.turso.io")
                            Spacer(Modifier.height(8.dp))
                            RRTextInput(tursoTokenIn, { tursoTokenIn = it }, "Turso Auth Token", visualTransformation = PasswordVisualTransformation())
                            Spacer(Modifier.height(8.dp))
                        } else if (cloudBackupProvider == "mongodb") {
                            RRTextInput(cloudMongoUriIn, { cloudMongoUriIn = it }, "mongodb+srv://...", visualTransformation = PasswordVisualTransformation())
                            Spacer(Modifier.height(8.dp))
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            val saveLabel = when {
                                cloudBackupBusy -> "Saving..."
                                cloudBackupProvider == "none" -> "Disable Backup"
                                else -> "Save Backup Config"
                            }
                            RRButtonPrimary(saveLabel, onClick = {
                                if (cloudBackupBusy) return@RRButtonPrimary
                                cloudBackupBusy = true
                                err = null
                                scope.launch {
                                    runCatching {
                                        app.hubApi.updateBackupConfig(
                                            backupProvider = cloudBackupProvider,
                                            byoMongoUri = if (cloudBackupProvider == "mongodb") cloudMongoUriIn else null,
                                            tursoUrl = if (cloudBackupProvider == "turso") tursoUrlIn else null,
                                            tursoAuthToken = if (cloudBackupProvider == "turso") tursoTokenIn else null
                                        )
                                    }.onSuccess { res ->
                                        // Immediately clear plaintext credentials from Compose state!
                                        tursoTokenIn = ""
                                        cloudMongoUriIn = ""
                                        val enabled = res["backupEnabled"] == true
                                        val prov = res["backupProvider"]?.toString()?.lowercase() ?: "none"
                                        val host = res["maskedHost"]?.toString().orEmpty()
                                        cloudBackupEnabled = enabled
                                        val txt = when {
                                            enabled && prov == "turso" -> "Active: Turso" + if (host.isNotBlank()) " ($host)" else ""
                                            enabled && prov == "mongodb" -> "Active: MongoDB" + if (host.isNotBlank()) " ($host)" else ""
                                            else -> "Disabled (In-Memory Redis)"
                                        }
                                        cloudBackupStatus = txt
                                        LiveUiCache.put("settings:cloudBackupStatus", txt)
                                        msg = if (enabled) "Cloud backup saved ($txt) & synced to nodes" else "Cloud backup disabled"
                                    }.onFailure { e ->
                                        err = e.message ?: "Failed to save cloud backup config"
                                    }
                                    cloudBackupBusy = false
                                }
                            }, modifier = Modifier.weight(1f))
                            if (cloudBackupEnabled && cloudBackupProvider != "none") {
                                RRButtonSecondary("Disable", contentColor = RrColors.Danger, onClick = {
                                    if (cloudBackupBusy) return@RRButtonSecondary
                                    cloudBackupBusy = true
                                    scope.launch {
                                        runCatching { app.hubApi.updateBackupConfig(backupProvider = "none") }
                                            .onSuccess {
                                                cloudBackupEnabled = false
                                                cloudBackupProvider = "none"
                                                cloudBackupStatus = "Disabled (In-Memory Redis)"
                                                LiveUiCache.put("settings:cloudBackupStatus", cloudBackupStatus!!)
                                                msg = "Cloud backup disabled"
                                            }.onFailure { e -> err = e.message }
                                        cloudBackupBusy = false
                                    }
                                })
                            }
                        }
                    }
                }
            }

            // 5. Personal BYO MongoDB Storage
            if (uiState.authenticated) {
                item {
                    RRFlatSection(title = "Personal BYO MongoDB", subtitle = byoStatus ?: "Loading status...") {
                        RRTextInput(byoUri, { byoUri = it }, "mongodb+srv://...", visualTransformation = PasswordVisualTransformation())
                        Spacer(Modifier.height(8.dp))
                        val byoConnectedNow = byoStatus?.startsWith("Connected") == true
                        RRGroupedList(horizontalPadding = 0.dp) {
                            RRSystemSettingRow("Use Personal DB for RRB3 Snapshots", checked = byoSnapshots, onCheckedChange = { next ->
                                val prev = byoSnapshots
                                byoSnapshots = next
                                if (byoConnectedNow) {
                                    scope.launch {
                                        runCatching { app.hubApi.saveByoMongo(byoUri.trim(), next, byoBridge) }
                                            .onSuccess { msg = "Personal DB Snapshots: ${if (next) "ON" else "OFF"}" }
                                            .onFailure { byoSnapshots = prev; err = it.message }
                                    }
                                }
                            })
                            RRDivider()
                            RRSystemSettingRow("Use Personal DB for GitHub Bridge Queue", checked = byoBridge, onCheckedChange = { next ->
                                val prev = byoBridge
                                byoBridge = next
                                if (byoConnectedNow) {
                                    scope.launch {
                                        runCatching { app.hubApi.saveByoMongo(byoUri.trim(), byoSnapshots, next) }
                                            .onSuccess { msg = "Personal DB Bridge Queue: ${if (next) "ON" else "OFF"}" }
                                            .onFailure { byoBridge = prev; err = it.message }
                                    }
                                }
                            })
                        }
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonSecondary("Test", onClick = {
                                scope.launch { runCatching { app.hubApi.testByoMongo(byoUri.trim()) }.onSuccess { msg = "MongoDB verified!" }.onFailure { err = it.message } }
                            }, modifier = Modifier.weight(1f))
                            RRButtonPrimary("Save Policy", onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.saveByoMongo(byoUri.trim(), byoSnapshots, byoBridge) }
                                        .onSuccess { res ->
                                            val st = res["storage"] as? Map<*, *>
                                            byoStatus = if (st?.get("connected") == true) "Connected (${st["hint"] ?: "Personal Atlas"})" else "Saved"
                                            msg = "BYO MongoDB saved"
                                            byoUri = ""
                                        }.onFailure { err = it.message }
                                }
                            }, modifier = Modifier.weight(1f))
                            RRButtonSecondary("Remove", contentColor = RrColors.Danger, onClick = {
                                scope.launch { runCatching { app.hubApi.deleteByoMongo() }.onSuccess { byoStatus = "Shared Hub Storage"; msg = "Reverted to Hub storage" }.onFailure { err = it.message } }
                            })
                        }
                    }
                }
            }

            // 6. Central Hub Endpoint
            item {
                RRFlatSection(title = "Central Hub Endpoint") {
                    RRTextInput(hubUrl, { hubUrl = it }, "Hub URL (https://...)")
                    Spacer(Modifier.height(8.dp))
                    RRButtonSecondary("Save Hub URL", onClick = {
                        try {
                            val valid = ConfigManager.validateHubUrl(hubUrl)
                            persistLocalCfg(onSaved = {
                                vm.bootstrap()
                                app.hubUplink.reconnectOnNetworkChange(force = true)
                                msg = "Saved Hub URL: $valid"
                            }) {
                                it.hubUrl = valid
                                it.wsUrl = null
                            }
                        } catch (e: Exception) {
                            err = e.message
                        }
                    }, modifier = Modifier.fillMaxWidth())
                }
            }
        }
    }
}
