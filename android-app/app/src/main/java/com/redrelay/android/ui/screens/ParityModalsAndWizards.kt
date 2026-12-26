package com.redrelay.android.ui.screens

import android.content.Context
import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.SwapHoriz
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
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
import androidx.compose.ui.unit.dp
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.SecureClipboard
import com.redrelay.android.ui.SecureWindowEffect
import com.redrelay.android.ui.design.AlertBannerSeverity
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.RRAlertBanner
import com.redrelay.android.ui.design.RRBottomSheet
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRMetricTile
import com.redrelay.android.ui.design.RRSubNavigation
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RRTopAppBar
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.RrMotionTokens
import com.redrelay.android.ui.design.StatusPill
import com.redrelay.android.ui.design.rememberReducedMotion
import com.redrelay.android.ui.state.RedRelayUiState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Launches the system Storage Access Framework document creator to save exported
 * reports (.json, .csv, .prom, .yaml) cleanly into user-chosen storage.
 */
@Composable
fun rememberExportSaver(
    onSaved: (String) -> Unit,
    onError: (String) -> Unit
): (suggestedName: String, content: String) -> Unit {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var pendingContent by remember { mutableStateOf("") }
    var pendingFile by remember { mutableStateOf("redrelay-export.txt") }

    val launcher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/octet-stream")
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        val txt = pendingContent
        val name = pendingFile
        scope.launch(Dispatchers.IO) {
            val res = runCatching {
                context.contentResolver.openOutputStream(uri)?.use { out ->
                    out.write(txt.toByteArray(Charsets.UTF_8))
                } ?: error("Cannot open output stream")
            }
            withContext(Dispatchers.Main) {
                res.onSuccess { onSaved("Saved $name") }
                    .onFailure { onError(it.message ?: "Failed to save $name") }
            }
        }
    }

    return { suggestedName, content ->
        pendingFile = suggestedName
        pendingContent = content
        launcher.launch(suggestedName)
    }
}

fun shareTextExport(context: Context, subject: String, content: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_SUBJECT, subject)
        putExtra(Intent.EXTRA_TEXT, content)
    }
    runCatching { context.startActivity(Intent.createChooser(send, subject)) }
}

private enum class LinkGuideTab(val label: String) {
    PAIR_CODE("Pair Code"),
    TERMUX_PC("Termux & PC"),
    RENDER("Render Cloud")
}

/**
 * Native equivalent of web #linkGuideModal + #pairView:
 * - Lookup and Approve / Defer / Reject RR-XXXX-XXXX pairing codes
 * - Termux & PC install/relink CLI commands
 * - Service-scoped rrc_ Render cloud credential management
 */
@Composable
fun LinkDeviceWizardSheet(
    app: RedRelayApp,
    initialPairCode: String = "",
    onPaired: () -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var tab by remember { mutableStateOf(LinkGuideTab.PAIR_CODE) }
    var pcOs by remember { mutableStateOf("windows") }

    // Pair Code flow
    var pairCodeIn by remember { mutableStateOf(initialPairCode) }
    var pairDetails by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var pairNodeName by remember { mutableStateOf("") }
    var pairRedisPass by remember { mutableStateOf("") }
    var revealedEnv by remember { mutableStateOf<String?>(null) }

    // Render scoped key flow
    var rSvcName by remember { mutableStateOf("render-redis") }
    var rSvcId by remember { mutableStateOf("") }
    var rCreds by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var newCredLine by remember { mutableStateOf<String?>(null) }

    var msg by remember { mutableStateOf<String?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(tab) {
        if (tab == LinkGuideTab.RENDER) {
            runCatching { app.hubApi.getCloudCredentials() }.onSuccess {
                @Suppress("UNCHECKED_CAST")
                rCreds = (it["credentials"] as? List<Map<*, *>>).orEmpty()
            }
        }
    }

    RRBottomSheet(
        title = "Link New Device or Cloud Node",
        subtitle = "Pair Termux phones, PC/VPS agents, or scoped Render services",
        onDismiss = onDismiss
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (err != null) RRAlertBanner(err!!, AlertBannerSeverity.DANGER, horizontalPadding = 0.dp, onDismiss = { err = null })
            if (msg != null) RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, horizontalPadding = 0.dp, onDismiss = { msg = null })

            RRSubNavigation(LinkGuideTab.entries.map { it to it.label }, tab, { tab = it })

            when (tab) {
                LinkGuideTab.PAIR_CODE -> {
                    RRTextInput(pairCodeIn, { pairCodeIn = it.uppercase() }, "Pair Code (e.g. RR-XXXX-XXXX)")
                    RRButtonPrimary(
                        text = if (busy) "Looking up..." else "Inspect Pair Request",
                        enabled = !busy && pairCodeIn.trim().length >= 4,
                        onClick = {
                            busy = true; err = null
                            scope.launch {
                                runCatching { app.hubApi.getPairDetails(pairCodeIn.trim()) }
                                    .onSuccess { res ->
                                        pairDetails = res
                                        pairNodeName = res["deviceName"]?.toString()
                                            ?: (res["profile"] as? Map<*, *>)?.get("deviceName")?.toString()
                                            ?: "Edge Node"
                                    }
                                    .onFailure { err = it.message }
                                busy = false
                            }
                        },
                        modifier = Modifier.fillMaxWidth()
                    )

                    pairDetails?.let { pd ->
                        val prof = pd["profile"] as? Map<*, *>
                        val tel = pd["initialTelemetry"] as? Map<*, *>
                        val bat = tel?.get("battery") as? Map<*, *>
                        val net = tel?.get("network") as? Map<*, *>
                        RRGroupedList(horizontalPadding = 0.dp) {
                            KeyValueRow("Status", pd["status"]?.toString()?.uppercase() ?: "PENDING", RrColors.Info)
                            RRDivider()
                            KeyValueRow("Device", "${prof?.get("brand") ?: ""} ${prof?.get("model") ?: pd["deviceName"] ?: "--"}")
                            RRDivider()
                            KeyValueRow("OS / SoC", "${prof?.get("osLabel") ?: "--"} • ${prof?.get("soc") ?: "--"}")
                            if (bat != null || net != null) {
                                RRDivider()
                                KeyValueRow("Battery / Net", "${bat?.get("percentage") ?: "--"}% • ${net?.get("operator") ?: net?.get("transport") ?: "--"}")
                            }
                        }
                        RRTextInput(pairNodeName, { pairNodeName = it }, "Device / Node Name")
                        RRTextInput(
                            pairRedisPass,
                            { pairRedisPass = it },
                            "Custom REDIS_PASSWORD (optional)",
                            visualTransformation = PasswordVisualTransformation()
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            RRButtonPrimary(
                                text = "Approve",
                                enabled = !busy,
                                containerColor = RrColors.Success,
                                onClick = {
                                    busy = true; err = null
                                    scope.launch {
                                        runCatching {
                                            app.hubApi.approvePair(
                                                pairCodeIn.trim(),
                                                pairNodeName.trim().ifBlank { null },
                                                pairRedisPass.trim().ifBlank { null }
                                            )
                                        }.onSuccess { res ->
                                            revealedEnv = res["envLine"]?.toString() ?: res["connectionUri"]?.toString()
                                            msg = "Approved node ${res["nodeName"] ?: ""}!"
                                            pairDetails = null
                                            onPaired()
                                        }.onFailure { err = it.message }
                                        busy = false
                                    }
                                },
                                modifier = Modifier.weight(1.4f)
                            )
                            RRButtonSecondary("Later", enabled = !busy, onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.deferPair(pairCodeIn.trim()) }
                                        .onSuccess { msg = "Pairing deferred"; pairDetails = null }
                                        .onFailure { err = it.message }
                                }
                            }, modifier = Modifier.weight(0.8f))
                            RRButtonSecondary("Reject", contentColor = RrColors.Danger, enabled = !busy, onClick = {
                                scope.launch {
                                    runCatching { app.hubApi.rejectPair(pairCodeIn.trim()) }
                                        .onSuccess { msg = "Pairing rejected"; pairDetails = null }
                                        .onFailure { err = it.message }
                                }
                            }, modifier = Modifier.weight(0.8f))
                        }
                    }

                    if (!revealedEnv.isNullOrBlank()) {
                        SecureWindowEffect()
                        Text(revealedEnv!!, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace, color = RrColors.Success)
                        RRButtonSecondary("Copy REDRELAY_URI", icon = Icons.Outlined.ContentCopy, onClick = {
                            SecureClipboard.copySensitive(context, "REDRELAY_URI", revealedEnv!!)
                            msg = "Copied to clipboard (auto-clears in 60s)"
                        }, modifier = Modifier.fillMaxWidth())
                    }
                }

                LinkGuideTab.TERMUX_PC -> {
                    Text("Run on Termux / Android shell:", style = MaterialTheme.typography.titleSmall)
                    val termuxInstall = "npm install -g redrelay && redrelay start"
                    Text(termuxInstall, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        RRButtonSecondary("Copy Install", onClick = {
                            SecureClipboard.copySensitive(context, "cmd", "npm install -g redrelay")
                            msg = "Copied npm install command"
                        }, modifier = Modifier.weight(1f))
                        RRButtonSecondary("Copy Relink", onClick = {
                            SecureClipboard.copySensitive(context, "relink", "redrelay link")
                            msg = "Copied redrelay link"
                        }, modifier = Modifier.weight(1f))
                    }
                    RRDivider()
                    Text("Desktop / VPS Quick Setup", style = MaterialTheme.typography.titleSmall)
                    RRFilterBar(
                        options = listOf("windows", "macos", "linux").map { FilterChipOption(it, it.uppercase()) },
                        selected = pcOs,
                        onSelect = { pcOs = it }
                    )
                    val pcCmd = when (pcOs) {
                        "windows" -> "npm install -g redrelay; redrelay link"
                        "macos" -> "brew install redis && npm install -g redrelay && redrelay start"
                        else -> "curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && npm i -g redrelay && redrelay start"
                    }
                    Text(pcCmd, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                    RRButtonSecondary("Copy ${pcOs.uppercase()} Command", icon = Icons.Outlined.ContentCopy, onClick = {
                        SecureClipboard.copySensitive(context, "pc_cmd", pcCmd)
                        msg = "Copied command"
                    }, modifier = Modifier.fillMaxWidth())
                }

                LinkGuideTab.RENDER -> {
                    Text("Create Scoped Render Cloud Credential (rrc_):", style = MaterialTheme.typography.titleSmall)
                    RRTextInput(rSvcName, { rSvcName = it }, "Service Name")
                    RRTextInput(rSvcId, { rSvcId = it }, "Allowed Service ID (optional srv-xxx)")
                    RRButtonPrimary("Create Scoped Key", onClick = {
                        scope.launch {
                            runCatching { app.hubApi.createCloudCredential("render", rSvcName.trim().ifBlank { "render-redis" }, rSvcId.trim()) }
                                .onSuccess {
                                    newCredLine = it["envLine"]?.toString()
                                    @Suppress("UNCHECKED_CAST")
                                    rCreds = (app.hubApi.getCloudCredentials()["credentials"] as? List<Map<*, *>>).orEmpty()
                                    msg = "Created scoped rrc_ credential"
                                }.onFailure { err = it.message }
                        }
                    }, modifier = Modifier.fillMaxWidth())

                    if (!newCredLine.isNullOrBlank()) {
                        SecureWindowEffect()
                        Text(newCredLine!!, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Success)
                        RRButtonSecondary("Copy REDRELAY_CLOUD_KEY", onClick = {
                            SecureClipboard.copySensitive(context, "REDRELAY_CLOUD_KEY", newCredLine!!)
                            msg = "Copied env line"
                        }, modifier = Modifier.fillMaxWidth())
                    }

                    Text("Render Build: npm install redrelay\nRender Start: npx redrelay start", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary)
                    if (rCreds.isNotEmpty()) {
                        RRGroupedList(horizontalPadding = 0.dp) {
                            rCreds.forEachIndexed { idx, c ->
                                if (idx > 0) RRDivider()
                                val cid = c["credId"]?.toString().orEmpty()
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(10.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text("${c["serviceName"]}", style = MaterialTheme.typography.titleSmall)
                                        Text("${c["secretHint"] ?: "--"} • ${c["status"] ?: "active"}", style = MaterialTheme.typography.bodySmall)
                                    }
                                    RRButtonSecondary("Rotate", onClick = {
                                        scope.launch {
                                            runCatching { app.hubApi.rotateCloudCredential(cid) }
                                                .onSuccess { newCredLine = it["envLine"]?.toString(); msg = "2-phase rotation ready" }
                                                .onFailure { err = it.message }
                                        }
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

/**
 * Full port of web #rrLiveSwitchModal (`redrelay-switch.js`):
 * Smart Zero-Drop Live Switch Wizard across any two workspace nodes.
 */
@Composable
fun LiveSwitchWizardSheet(
    app: RedRelayApp,
    uiState: RedRelayUiState,
    initialSourceNodeId: String?,
    onSwitched: (targetNodeId: String?) -> Unit,
    onDismiss: () -> Unit
) {
    val scope = rememberCoroutineScope()
    var sourceId by remember { mutableStateOf(initialSourceNodeId ?: uiState.nodes.firstOrNull()?.nodeId.orEmpty()) }
    var targetId by remember { mutableStateOf("auto") }
    var candidates by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var soakState by remember { mutableStateOf<Map<*, *>?>(null) }

    var transferData by remember { mutableStateOf(true) }
    var transferTokens by remember { mutableStateOf(true) }
    var wipeSource by remember { mutableStateOf(true) }
    var disconnectSource by remember { mutableStateOf(false) }

    var busy by remember { mutableStateOf(false) }
    var resultSummary by remember { mutableStateOf<String?>(null) }
    var errMsg by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(sourceId) {
        if (sourceId.isBlank()) return@LaunchedEffect
        targetId = "auto"
        runCatching { app.hubApi.getSwitchCandidates(sourceId) }.onSuccess { res ->
            @Suppress("UNCHECKED_CAST")
            candidates = (res["candidates"] as? List<Map<*, *>>).orEmpty()
            soakState = res["soakState"] as? Map<*, *>
        }.onFailure { errMsg = it.message }
    }

    val srcNode = uiState.nodes.firstOrNull { it.nodeId == sourceId }

    RRBottomSheet(
        title = "Smart Zero-Drop Live Switch",
        subtitle = "Transfer DBs, TTLs, metadata & secret URLs cleanly between nodes",
        onDismiss = onDismiss
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (uiState.nodes.size < 2) {
                RRAlertBanner(
                    "Link at least 2 nodes (e.g. Phone + Render or GitHub) to run Zero-Drop Live Switch.",
                    AlertBannerSeverity.WARNING,
                    horizontalPadding = 0.dp
                )
                return@Column
            }
            if (errMsg != null) RRAlertBanner(errMsg!!, AlertBannerSeverity.DANGER, horizontalPadding = 0.dp, onDismiss = { errMsg = null })
            if (resultSummary != null) RRAlertBanner(resultSummary!!, AlertBannerSeverity.SUCCESS, horizontalPadding = 0.dp)

            if (soakState?.get("active") == true) {
                RRAlertBanner(
                    "5-Min Stability Soak Active: ${soakState?.get("passedChecks") ?: 0}/${soakState?.get("totalChecks") ?: 10} checks (${soakState?.get("remainingSec") ?: "--"}s left)",
                    AlertBannerSeverity.INFO,
                    horizontalPadding = 0.dp
                )
            }

            Text("1. Source Node", style = MaterialTheme.typography.titleSmall)
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(uiState.nodes, key = { it.nodeId }) { n ->
                    RRChip(
                        label = "${n.nodeName} (${if (n.online) "ON" else "OFF"})",
                        selected = n.nodeId == sourceId,
                        accent = if (n.online) RrColors.Info else RrColors.Warning,
                        onClick = { sourceId = n.nodeId }
                    )
                }
            }
            if (srcNode != null && !srcNode.online) {
                Text(
                    "Source is OFFLINE — latest Hub snapshot + secret URLs will be transferred cleanly.",
                    style = MaterialTheme.typography.bodySmall,
                    color = RrColors.Warning
                )
            }

            Text("2. Target Destination", style = MaterialTheme.typography.titleSmall)
            RRGroupedList(horizontalPadding = 0.dp) {
                Row(
                    modifier = Modifier.fillMaxWidth().clickable { targetId = "auto" }.padding(12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Auto-Select Best Node", style = MaterialTheme.typography.titleSmall, color = RrColors.Success)
                        Text("Selects online node with best RAM headroom & lowest RTT", style = MaterialTheme.typography.bodySmall)
                    }
                    StatusPill(if (targetId == "auto") "SELECTED" else "SMART", RrColors.Success)
                }
                candidates.forEach { c ->
                    val cid = c["nodeId"]?.toString().orEmpty()
                    val cname = c["nodeName"]?.toString() ?: cid
                    val online = c["online"] == true
                    val rec = c["recommended"] == true
                    val enough = c["hasEnoughSpace"] != false
                    RRDivider()
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable(enabled = online) { targetId = cid }.padding(12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(if (rec) "$cname ★ BEST FIT" else cname, style = MaterialTheme.typography.titleSmall)
                            Text(
                                "Free: ${c["freeRedisMb"] ?: "--"} MB • RTT: ${c["ewmaRttMs"] ?: "--"}ms ${if (!enough) "• LOW SPACE" else ""}",
                                style = MaterialTheme.typography.bodySmall
                            )
                        }
                        StatusPill(
                            if (targetId == cid) "SELECTED" else if (online) "ONLINE" else "OFFLINE",
                            if (!online) RrColors.TextTertiary else if (targetId == cid) RrColors.Crimson else RrColors.Success
                        )
                    }
                }
            }

            RRGroupedList(horizontalPadding = 0.dp) {
                RRSystemSettingRow("Transfer DB 0–31 Keys & TTLs", checked = transferData, onCheckedChange = { transferData = it })
                RRDivider()
                RRSystemSettingRow("Migrate jrt_ Tokens & URIs", checked = transferTokens, onCheckedChange = { transferTokens = it })
                RRDivider()
                RRSystemSettingRow("Wipe Source After Target Verified", checked = wipeSource, onCheckedChange = { wipeSource = it })
                RRDivider()
                RRSystemSettingRow("Disconnect Source Node After Switch", checked = disconnectSource, onCheckedChange = { disconnectSource = it })
            }

            RRButtonPrimary(
                text = if (busy) "Switching Live..." else "Run Smart Live Switch",
                icon = Icons.Outlined.SwapHoriz,
                enabled = !busy && sourceId.isNotBlank(),
                onClick = {
                    busy = true; errMsg = null
                    scope.launch {
                        runCatching {
                            app.hubApi.seamlessTransfer(
                                nodeId = sourceId,
                                targetNodeId = targetId,
                                wipeSource = wipeSource,
                                transferData = transferData,
                                transferTokens = transferTokens,
                                transferDbMeta = true,
                                disconnectSource = disconnectSource
                            )
                        }.onSuccess { res ->
                            resultSummary = "Switched to ${res["targetNodeName"] ?: "target"}: " +
                                "${res["keysTransferred"] ?: 0} keys across ${res["dbsTransferred"] ?: 0} DBs, " +
                                "${res["tokensTransferred"] ?: 0} tokens, ${res["liveSocketsRepointed"] ?: 0} live SDKs repointed."
                            onSwitched(res["targetNodeId"]?.toString())
                        }.onFailure { errMsg = it.message }
                        busy = false
                    }
                },
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}

/**
 * Native 6-language Connect Snippets (`#connectModal`) + 4 Starter Recipes (`#rrRecipesModal`).
 */
@Composable
fun SdkSnippetsAndRecipesSheet(
    hubBaseUrl: String,
    nodeId: String,
    dbIndex: Int,
    tokenOrUriHint: String,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    var mode by remember { mutableStateOf("connect") } // connect | recipes
    var lang by remember { mutableStateOf("sdk") }
    var recipe by remember { mutableStateOf("pubsub") }
    var copiedMsg by remember { mutableStateOf<String?>(null) }

    val codeText = remember(mode, lang, recipe, hubBaseUrl, nodeId, dbIndex, tokenOrUriHint) {
        if (mode == "connect") {
            val safeUri = if (tokenOrUriHint.startsWith("redrelay")) tokenOrUriHint else "redrelay://<YOUR_JRT_TOKEN>@${hubBaseUrl.removePrefix("https://").removePrefix("http://")}/$dbIndex?node=$nodeId"
            when (lang) {
                "sdk" -> "# .env\nREDRELAY_URI=\"$safeUri\"\n\n// app.js\nconst { RedRelayIORedis } = require(\"redrelay-sdk\");\nconst redis = new RedRelayIORedis();\nawait redis.set(\"hello\", \"world\", \"EX\", 3600);"
                "curl" -> "curl -X POST \"$hubBaseUrl/v1/$nodeId/db/$dbIndex\" \\\n  -H \"Authorization: Bearer <YOUR_JRT_TOKEN>\" \\\n  -H \"Content-Type: application/json\" \\\n  -d '[\"SET\", \"hello\", \"world\", \"EX\", \"60\"]'"
                "js" -> "const r = await fetch(\"$hubBaseUrl/v1/$nodeId/db/$dbIndex\", {\n  method: \"POST\",\n  headers: { \"Authorization\": \"Bearer <YOUR_JRT_TOKEN>\", \"Content-Type\": \"application/json\" },\n  body: JSON.stringify([\"GET\", \"hello\"])\n});\nconsole.log(await r.json());"
                "py" -> "from redrelay_py import RedRelay\nr = RedRelay(\"$safeUri\")\nr.set(\"hello\", \"world\", ex=60)\nprint(r.get(\"hello\"))"
                "ws" -> "const ws = new WebSocket(\"${hubBaseUrl.replace("https://", "wss://").replace("http://", "ws://")}/v1/$nodeId/db/$dbIndex\", {\n  headers: { \"Authorization\": \"Bearer <YOUR_JRT_TOKEN>\" }\n});\nws.send(JSON.stringify({ id: \"1\", cmd: [\"PING\"] }));"
                else -> "curl -X POST \"$hubBaseUrl/v1/$nodeId/db/$dbIndex/pipeline\" \\\n  -H \"Authorization: Bearer <YOUR_JRT_TOKEN>\" \\\n  -H \"Content-Type: application/json\" \\\n  -d '[[\"SET\",\"k1\",\"v1\"],[\"INCR\",\"hits\"],[\"GET\",\"k1\"]]'"
            }
        } else {
            when (recipe) {
                "pubsub" -> "// Live Pub/Sub with automatic reconnect\nconst { RedRelayIORedis } = require(\"redrelay-sdk\");\nconst sub = new RedRelayIORedis();\nconst pub = new RedRelayIORedis();\nawait sub.subscribe(\"orders:*\", (msg, ch) => console.log(ch, msg));\nawait pub.publish(\"orders:new\", JSON.stringify({ id: 101 }));"
                "ratelimit" -> "// Sliding Rate Limiter (MULTI / EXEC)\nconst key = \"rl:\" + req.ip;\nconst tx = redis.multi();\ntx.incr(key);\ntx.expire(key, 60);\nconst [[, hits]] = await tx.exec();\nif (hits > 100) return res.status(429).json({ error: \"Rate limit\" });"
                "python" -> "# FastAPI / Python Microservice\nfrom redrelay_py import RedRelay\ncache = RedRelay(os.environ[\"REDRELAY_URI\"])\ncache.hset(\"user:10\", mapping={\"plan\": \"pro\", \"active\": \"1\"})\nprint(cache.hgetall(\"user:10\"))"
                else -> "// Cloudflare Workers / Vercel Edge (HTTP Gateway)\nimport { RedRelayEdgeClient } from \"redrelay-sdk/edge\";\nconst client = new RedRelayEdgeClient({ uri: env.REDRELAY_URI });\nexport default { async fetch() {\n  const hits = await client.incr(\"edge:visits\");\n  return Response.json({ hits });\n}};"
            }
        }
    }

    RRBottomSheet("Connect Code & Starter Recipes", "DB $dbIndex • $nodeId", onDismiss = onDismiss) {
        Column(modifier = Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (copiedMsg != null) RRAlertBanner(copiedMsg!!, AlertBannerSeverity.SUCCESS, horizontalPadding = 0.dp, onDismiss = { copiedMsg = null })
            RRSubNavigation(listOf("connect" to "Connect Snippets", "recipes" to "Starter Recipes"), mode, { mode = it })
            if (mode == "connect") {
                RRFilterBar(
                    options = listOf("sdk" to "Node SDK", "curl" to "cURL", "js" to "Fetch", "py" to "Python", "ws" to "WebSocket", "pipe" to "Pipeline").map { FilterChipOption(it.first, it.second) },
                    selected = lang,
                    onSelect = { lang = it }
                )
            } else {
                RRFilterBar(
                    options = listOf("pubsub" to "Pub/Sub", "ratelimit" to "Rate Limit", "python" to "Python", "edge" to "Edge Worker").map { FilterChipOption(it.first, it.second) },
                    selected = recipe,
                    onSelect = { recipe = it }
                )
            }
            Text(codeText, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("Copy Snippet", icon = Icons.Outlined.ContentCopy, onClick = {
                    SecureClipboard.copySensitive(context, "redrelay_snippet", codeText)
                    copiedMsg = "Code copied (auto-clears in 60s)"
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Share", icon = Icons.Outlined.Share, onClick = {
                    shareTextExport(context, "RedRelay SDK Snippet", codeText)
                })
            }
        }
    }
}

private enum class GuidePlatform(val label: String) {
    TERMUX("Android / Termux"),
    RENDER("Render Cloud"),
    GITHUB("GitHub Pool"),
    PC("PC / VPS")
}

private data class GuideStep(val id: String, val title: String, val detail: String, val cmd: String? = null)
private data class GuideFaq(val q: String, val a: String)

/**
 * Full native port of `#tab-guide` (`redrelay-guide.js`) + `/status` (`redrelay-status.js`)
 * with persisted setup checklist, troubleshooting FAQs, and public Hub RTT probe.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SetupGuidesAndStatusScreen(
    uiState: RedRelayUiState,
    onBack: () -> Unit,
    onOpenWebStatus: () -> Unit
) {
    val context = LocalContext.current
    val app = context.applicationContext as RedRelayApp
    val scope = rememberCoroutineScope()
    val prefs = remember { context.getSharedPreferences("rr_setup_progress_v2", Context.MODE_PRIVATE) }

    var platform by remember { mutableStateOf(GuidePlatform.TERMUX) }
    var pcOs by remember { mutableStateOf("windows") }
    val completed = remember { mutableStateMapOf<String, Boolean>() }
    var expandedFaq by remember { mutableIntStateOf(-1) }
    var publicStatus by remember { mutableStateOf<Map<String, Any?>?>(null) }
    var statusRttMs by remember { mutableStateOf<Long?>(null) }
    var showRecipes by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    var msg by remember { mutableStateOf<String?>(null) }

    fun loadProgress() {
        val raw = prefs.getString("done_ids", "").orEmpty()
        completed.clear()
        raw.split(",").filter { it.isNotBlank() }.forEach { completed[it] = true }
    }

    fun toggleStep(id: String) {
        val next = !(completed[id] ?: false)
        completed[id] = next
        val serialized = completed.filterValues { it }.keys.joinToString(",")
        prefs.edit().putString("done_ids", serialized).apply()
    }

    suspend fun refreshStatus(silent: Boolean = true) {
        if (!silent && publicStatus == null) { loading = true; err = null }
        val t0 = System.currentTimeMillis()
        try {
            val res = app.hubApi.getPublicStatus()
            publicStatus = res
            statusRttMs = System.currentTimeMillis() - t0
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: "Failed to reach Central Hub status"
        } finally {
            loading = false
        }
    }

    LaunchedEffect(Unit) {
        loadProgress()
        refreshStatus(silent = false)
        while (true) {
            delay(10_000L)
            refreshStatus(silent = true)
        }
    }

    if (showRecipes) {
        SdkSnippetsAndRecipesSheet(
            hubBaseUrl = uiState.config.hubUrl,
            nodeId = uiState.selectedNodeId ?: "<NODE_ID>",
            dbIndex = 0,
            tokenOrUriHint = "",
            onDismiss = { showRecipes = false }
        )
    }

    val steps = remember(platform, pcOs) {
        when (platform) {
            GuidePlatform.TERMUX -> listOf(
                GuideStep("tx1", "1. Native vs Termux Mode", "In RedRelay Android APK, switch Mode -> Edge Node + Controller to run embedded Redis directly without Termux."),
                GuideStep("tx2", "2. Optional Termux CLI Agent", "If running headless Termux alongside, install Node.js LTS & Redis.", "pkg install -y nodejs-lts redis && npm i -g redrelay"),
                GuideStep("tx3", "3. Set Android Battery Unrestricted", "Settings -> Apps -> RedRelay -> App battery usage -> tap 'Allow background usage' text -> select Unrestricted."),
                GuideStep("tx4", "4. Pair Node & Verify Uplink", "Tap Start Edge Node -> Pair with Central Hub (RR-XXXX-XXXX) and check WSS Connected."),
                GuideStep("tx5", "5. Enable Encrypted RRB3 Backups", "Backups -> Schedule auto-backups every 60m + configure Offsite S3/R2 DR.")
            )
            GuidePlatform.RENDER -> listOf(
                GuideStep("rn1", "1. Generate Render API Key", "In Render Dashboard -> Account Settings -> API Keys -> create a key with Services R/W."),
                GuideStep("rn2", "2. One-Click Render Connect", "More -> GitHub & Render Cloud -> Render Connect -> validate key & deploy service."),
                GuideStep("rn3", "3. Or Manual Build + Start", "Attach a rrc_ credential as REDRELAY_CLOUD_KEY in Render env vars.", "npx redrelay start"),
                GuideStep("rn4", "4. Enable 5-Min Keep-Alive", "Set interval 5 min to prevent Render Free Tier 15-min idle sleep.")
            )
            GuidePlatform.GITHUB -> listOf(
                GuideStep("gh1", "1. Connect GitHub (OAuth or PAT)", "PAT requires repo + workflow scopes. Intended for emergency standby / ephemeral CI pool (respect GitHub ToS)."),
                GuideStep("gh2", "2. Verify Workflow Template v5", "More -> GitHub & Render Cloud -> Repo Health -> Sync YAML v5 if drifted."),
                GuideStep("gh3", "3. Attach Personal Bridge MongoDB", "Optional BYO MongoDB stores durable bridge ops & snapshot chunks across runner rotations."),
                GuideStep("gh4", "4. Configure Blue-Green Rotation", "Enable auto-rotate + choose profile and 180s pre-rotation lead time.")
            )
            GuidePlatform.PC -> listOf(
                GuideStep(
                    "pc1", "1. Install Node.js & RedRelay CLI",
                    "Install globally on ${pcOs.uppercase()}.",
                    when (pcOs) {
                        "windows" -> "npm install -g redrelay; redrelay start"
                        "macos" -> "brew install redis && npm install -g redrelay && redrelay start"
                        else -> "npm install -g redrelay && redrelay start"
                    }
                ),
                GuideStep("pc2", "2. Approve Pairing Code", "Run redrelay link and approve RR-XXXX-XXXX in Fleet -> Link Device."),
                GuideStep("pc3", "3. Lock Auto-Start Daemon", "Keep persistent via systemd, launchd, or pm2 for 24/7 failover target readiness.")
            )
        }
    }

    val faqs = remember(platform) {
        when (platform) {
            GuidePlatform.TERMUX -> listOf(
                GuideFaq("Why did background node disconnect overnight?", "Android manufacturers (like Motorola Hello UI) set App Battery Usage to 'Optimized' by default, cutting sockets after hours in Deep Doze. Follow Step 3 to pick 'Unrestricted'."),
                GuideFaq("Does Controller Only start Redis on this phone?", "No. Controller Only stops the local Foreground Service and only talks HTTPS/WSS to Central Hub.")
            )
            GuidePlatform.RENDER -> listOf(
                GuideFaq("Why does Render Free sleep?", "Render Free spins down services with no inbound HTTP traffic for 15 minutes; RedRelay's Keep-Alive pings /_redrelay/ping every 2–14 min."),
                GuideFaq("What safe maxmemory should I set on 512MB Render?", "220mb–256mb keeps Node.js + Redis safely under container OOM.")
            )
            GuidePlatform.GITHUB -> listOf(
                GuideFaq("How does zero-drop rotation work?", "Slot A and Slot B overlap before expiry; snapshot + bridge ops sync cleanly before traffic switches."),
                GuideFaq("How do I fix a detached runner?", "Open Integrations -> GitHub Pool -> click Reconcile or Reattach Runner.")
            )
            GuidePlatform.PC -> listOf(
                GuideFaq("Which port does remote SDK access need?", "None open to the public internet — the agent dials outbound WSS to Central Hub.")
            )
        }
    }

    val doneCount = steps.count { completed[it.id] == true }

    Column(modifier = Modifier.fillMaxSize()) {
        RRTopAppBar(
            title = "Setup Guides & Public Status",
            subtitle = "$doneCount/${steps.size} steps completed",
            onBack = onBack,
            trailingActions = {
                RRButtonSecondary("Recipes", icon = Icons.Outlined.QrCode2, onClick = { showRecipes = true })
            }
        )

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            if (err != null) item { RRAlertBanner(err!!, AlertBannerSeverity.DANGER, onRetry = { scope.launch { refreshStatus() } }, onDismiss = { err = null }) }
            if (msg != null) item { RRAlertBanner(msg!!, AlertBannerSeverity.SUCCESS, onDismiss = { msg = null }) }

            // Public Hub Status (matches status.html + redrelay-status.js)
            item {
                val stOk = publicStatus?.get("ok") == true && publicStatus?.get("dbConnected") == true
                RRFlatSection(title = "Central Hub Live Status") {
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        RRMetricTile(
                            "Hub API",
                            if (stOk) "OPERATIONAL" else if (loading) "CHECKING" else (publicStatus?.get("status")?.toString()?.uppercase() ?: "UNAVAILABLE"),
                            "Version ${publicStatus?.get("version") ?: "--"}",
                            if (stOk) RrColors.Success else RrColors.Warning,
                            Modifier.weight(1f)
                        )
                        RRMetricTile(
                            "Probe RTT",
                            statusRttMs?.let { "$it ms" } ?: "--",
                            "Uptime ${((publicStatus?.get("uptimeSec") as? Number)?.toLong() ?: 0L) / 60}m",
                            RrColors.Info,
                            Modifier.weight(1f)
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    RRButtonSecondary("Open Public /status Page", onClick = onOpenWebStatus, modifier = Modifier.fillMaxWidth())
                }
            }

            item {
                RRSubNavigation(GuidePlatform.entries.map { it to it.label }, platform, { platform = it; expandedFaq = -1 })
            }

            if (platform == GuidePlatform.PC) {
                item {
                    RRFilterBar(
                        options = listOf("windows", "macos", "linux").map { FilterChipOption(it, it.uppercase()) },
                        selected = pcOs,
                        onSelect = { pcOs = it },
                        modifier = Modifier.padding(horizontal = 16.dp)
                    )
                }
            }

            item {
                RRFlatSection(
                    title = "${platform.label} Checklist",
                    action = {
                        RRButtonSecondary("Reset", onClick = {
                            steps.forEach { completed.remove(it.id) }
                            prefs.edit().putString("done_ids", completed.filterValues { it }.keys.joinToString(",")).apply()
                            msg = "Checklist reset"
                        })
                    }
                ) { Spacer(Modifier.height(0.dp)) }
                RRGroupedList {
                    steps.forEachIndexed { idx, s ->
                        if (idx > 0) RRDivider()
                        val done = completed[s.id] == true
                        Column(modifier = Modifier.fillMaxWidth().clickable { toggleStep(s.id) }.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                Text(s.title, style = MaterialTheme.typography.titleSmall, color = if (done) RrColors.Success else RrColors.TextPrimary, modifier = Modifier.weight(1f))
                                StatusPill(if (done) "DONE" else "TODO", if (done) RrColors.Success else RrColors.TextTertiary)
                            }
                            Text(s.detail, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary)
                            if (s.cmd != null) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text(s.cmd, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium, color = RrColors.Info, modifier = Modifier.weight(1f))
                                    RRButtonSecondary("Copy", onClick = {
                                        SecureClipboard.copySensitive(context, "guide_cmd", s.cmd)
                                        msg = "Command copied"
                                    })
                                }
                            }
                        }
                    }
                }
            }

            item {
                RRFlatSection(title = "Troubleshooting FAQs") { Spacer(Modifier.height(0.dp)) }
                RRGroupedList {
                    val reducedFaqMotion = rememberReducedMotion()
                    faqs.forEachIndexed { idx, faq ->
                        if (idx > 0) RRDivider()
                        val open = expandedFaq == idx
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .animateContentSize(RrMotionTokens.sizeSpring(reducedFaqMotion))
                                .clickable { expandedFaq = if (open) -1 else idx }
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(faq.q, style = MaterialTheme.typography.titleSmall, color = RrColors.TextPrimary)
                            AnimatedVisibility(
                                visible = open,
                                enter = expandVertically(RrMotionTokens.sizeSpring(reducedFaqMotion)) + fadeIn(RrMotionTokens.snappySpring(reducedFaqMotion)),
                                exit = shrinkVertically(RrMotionTokens.sizeSpring(reducedFaqMotion)) + fadeOut(RrMotionTokens.snappySpring(reducedFaqMotion))
                            ) {
                                Text(faq.a, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary)
                            }
                        }
                    }
                }
            }
        }
    }
}
