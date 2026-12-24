package com.redrelay.android.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import com.redrelay.android.RedRelayApp
import com.redrelay.android.ui.design.FilterChipOption
import com.redrelay.android.ui.design.KeyValueRow
import com.redrelay.android.ui.design.QrCodeCanvas
import com.redrelay.android.ui.design.RRButtonPrimary
import com.redrelay.android.ui.design.RRButtonSecondary
import com.redrelay.android.ui.design.RRChip
import com.redrelay.android.ui.design.RRConfirmationDialog
import com.redrelay.android.ui.design.RRDivider
import com.redrelay.android.ui.design.RRFilterBar
import com.redrelay.android.ui.design.RRFlatSection
import com.redrelay.android.ui.design.RRGroupedList
import com.redrelay.android.ui.design.RRSystemSettingRow
import com.redrelay.android.ui.design.RRTextInput
import com.redrelay.android.ui.design.RrColors
import com.redrelay.android.ui.design.StatusPill
import kotlinx.coroutines.launch

/**
 * Render Connect parity section (hub: /api/render/connect endpoints).
 * The Render API key is typed once, sent to the hub over the existing
 * session-cookie HTTPS client, and cleared from UI state after provisioning.
 * The hub stores it encrypted and never returns it (only apiKeyHint).
 */
@Composable
fun RenderConnectSection(
    app: RedRelayApp,
    onMessage: (String) -> Unit,
    onError: (String?) -> Unit
) {
    val scope = rememberCoroutineScope()

    var connect by remember { mutableStateOf<Map<*, *>?>(null) }
    var nodeInfo by remember { mutableStateOf<Map<*, *>?>(null) }
    var serviceInfo by remember { mutableStateOf<Map<*, *>?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }

    var apiKeyInput by remember { mutableStateOf("") }
    var workspaces by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var ownerId by remember { mutableStateOf("") }
    var serviceName by remember { mutableStateOf("") }
    var region by remember { mutableStateOf("singapore") }
    var plan by remember { mutableStateOf("free") }
    var deleteServiceOnDisconnect by remember { mutableStateOf(true) }
    var confirmDisconnect by remember { mutableStateOf(false) }

    suspend fun loadStatus(refresh: Boolean = false) {
        runCatching { app.hubApi.getRenderConnectStatus(refresh) }
            .onSuccess { res ->
                connect = res["connect"] as? Map<*, *>
                nodeInfo = res["node"] as? Map<*, *>
                serviceInfo = res["service"] as? Map<*, *>
                loaded = true
            }
            .onFailure { onError(it.message); loaded = true }
    }

    LaunchedEffect(Unit) { loadStatus() }

    val connected = connect?.get("connected") == true

    if (confirmDisconnect) {
        RRConfirmationDialog(
            title = "Disconnect Render Connect?",
            message = if (deleteServiceOnDisconnect) {
                "Deletes the Render service, revokes its node and cloud credential, and the hub forgets your Render API key."
            } else {
                "Revokes its node and cloud credential and the hub forgets your Render API key. The Render service itself stays in your Render account."
            },
            confirmLabel = "DISCONNECT",
            destructive = true,
            onDismiss = { confirmDisconnect = false },
            onConfirm = {
                confirmDisconnect = false
                if (busy) return@RRConfirmationDialog
                busy = true
                scope.launch {
                    runCatching { app.hubApi.disconnectRenderConnect(deleteServiceOnDisconnect) }
                        .onSuccess { res ->
                            onMessage(res["message"]?.toString() ?: "Render Connect disconnected")
                            workspaces = emptyList(); ownerId = ""
                            loadStatus()
                        }
                        .onFailure { onError(it.message) }
                    busy = false
                }
            }
        )
    }

    RRFlatSection(
        title = "Render Connect (One-Click Cloud Node)",
        subtitle = "Paste a Render API key - hub creates the service, node auto-pairs"
    ) {
        if (!loaded) {
            Text("Loading Render Connect status...", style = MaterialTheme.typography.bodySmall)
            return@RRFlatSection
        }

        if (connected) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(
                    connect?.get("serviceName")?.toString()?.ifBlank { "Render service" } ?: "Render service",
                    style = MaterialTheme.typography.titleSmall
                )
                val online = nodeInfo?.get("online") == true
                StatusPill(
                    if (online) "NODE ONLINE" else "NODE OFFLINE / BOOTING",
                    if (online) RrColors.Success else RrColors.Warning
                )
            }
            Spacer(Modifier.height(8.dp))
            RRGroupedList(horizontalPadding = 0.dp) {
                KeyValueRow("Workspace", connect?.get("workspaceName")?.toString()?.ifBlank { "--" } ?: "--", RrColors.Info)
                RRDivider()
                KeyValueRow("Service URL", connect?.get("serviceUrl")?.toString()?.ifBlank { "--" } ?: "--")
                RRDivider()
                KeyValueRow("Region / Plan", "${connect?.get("region") ?: "--"} / ${connect?.get("plan") ?: "--"}")
                RRDivider()
                KeyValueRow("API Key (hub-stored)", connect?.get("apiKeyHint")?.toString()?.ifBlank { "stored encrypted" } ?: "stored encrypted")
                val deployStatus = serviceInfo?.get("deployStatus")?.toString().orEmpty()
                if (deployStatus.isNotBlank()) {
                    RRDivider()
                    KeyValueRow("Latest Deploy", deployStatus, RrColors.Info)
                }
                val svcErr = serviceInfo?.get("error")?.toString().orEmpty()
                if (svcErr.isNotBlank()) {
                    RRDivider()
                    KeyValueRow("Render API", svcErr, RrColors.Warning)
                }
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRButtonPrimary("Wake Service", onClick = {
                    if (busy) return@RRButtonPrimary
                    busy = true
                    scope.launch {
                        runCatching { app.hubApi.wakeRenderConnect() }
                            .onSuccess { res ->
                                onMessage(res["message"]?.toString() ?: "Wake ping sent")
                                loadStatus(refresh = true)
                            }
                            .onFailure { onError(it.message) }
                        busy = false
                    }
                }, modifier = Modifier.weight(1f))
                RRButtonSecondary("Refresh Status", onClick = {
                    if (busy) return@RRButtonSecondary
                    busy = true
                    scope.launch { loadStatus(refresh = true); busy = false }
                }, modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(8.dp))
            RRSystemSettingRow(
                "Also delete the Render service",
                checked = deleteServiceOnDisconnect,
                onCheckedChange = { deleteServiceOnDisconnect = it },
                modifier = Modifier.padding(0.dp)
            )
            RRButtonSecondary(
                "Disconnect Render Connect",
                contentColor = RrColors.Danger,
                onClick = { if (!busy) confirmDisconnect = true },
                modifier = Modifier.fillMaxWidth()
            )
        } else {
            Text(
                "Render Dashboard > Account Settings > API Keys. Key needs Services read & write. " +
                    "Free plan sleeps after 15 min idle and wakes on ping (about 1 min).",
                style = MaterialTheme.typography.bodySmall
            )
            Spacer(Modifier.height(8.dp))
            RRTextInput(
                apiKeyInput, { apiKeyInput = it },
                "Render API Key",
                visualTransformation = PasswordVisualTransformation()
            )
            Spacer(Modifier.height(8.dp))
            RRButtonSecondary("Validate Key & List Workspaces", onClick = {
                if (busy) return@RRButtonSecondary
                if (apiKeyInput.isBlank()) { onError("Paste a Render API key first"); return@RRButtonSecondary }
                busy = true
                scope.launch {
                    runCatching { app.hubApi.validateRenderConnectKey(apiKeyInput.trim()) }
                        .onSuccess { res ->
                            @Suppress("UNCHECKED_CAST")
                            workspaces = (res["workspaces"] as? List<Map<*, *>>).orEmpty()
                            ownerId = workspaces.firstOrNull()?.get("id")?.toString().orEmpty()
                            if (workspaces.isEmpty()) onError("This API key has no accessible Render workspace")
                            else onMessage("Key valid - ${workspaces.size} workspace(s) found")
                        }
                        .onFailure { onError(it.message) }
                    busy = false
                }
            }, modifier = Modifier.fillMaxWidth())

            if (workspaces.isNotEmpty()) {
                Spacer(Modifier.height(10.dp))
                Text("Workspace", style = MaterialTheme.typography.labelMedium)
                Spacer(Modifier.height(4.dp))
                RRFilterBar(
                    options = workspaces.map {
                        FilterChipOption(
                            it["id"]?.toString().orEmpty(),
                            it["name"]?.toString()?.ifBlank { "Workspace" } ?: "Workspace"
                        )
                    },
                    selected = ownerId,
                    onSelect = { ownerId = it }
                )
                Spacer(Modifier.height(8.dp))
                RRTextInput(serviceName, { serviceName = it }, "Service Name (blank = redrelay-<username>)")
                Spacer(Modifier.height(8.dp))
                Text("Region", style = MaterialTheme.typography.labelMedium)
                Spacer(Modifier.height(4.dp))
                RRFilterBar(
                    options = listOf("singapore", "oregon", "ohio", "frankfurt", "virginia")
                        .map { FilterChipOption(it, it.replaceFirstChar { c -> c.uppercase() }) },
                    selected = region,
                    onSelect = { region = it }
                )
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RRChip("Free", plan == "free", { plan = "free" }, RrColors.Success)
                    RRChip("Starter", plan == "starter", { plan = "starter" }, RrColors.Warning)
                }
                Spacer(Modifier.height(10.dp))
                RRButtonPrimary("Create Render Cloud Node", onClick = {
                    if (busy) return@RRButtonPrimary
                    if (apiKeyInput.isBlank()) { onError("Paste a Render API key first"); return@RRButtonPrimary }
                    busy = true
                    scope.launch {
                        runCatching {
                            app.hubApi.provisionRenderConnect(
                                apiKey = apiKeyInput.trim(),
                                ownerId = ownerId,
                                serviceName = serviceName.trim(),
                                region = region,
                                plan = plan
                            )
                        }.onSuccess { res ->
                            apiKeyInput = ""
                            workspaces = emptyList(); ownerId = ""
                            onMessage(res["message"]?.toString() ?: "Render service created - first deploy takes a few minutes")
                            loadStatus(refresh = true)
                        }.onFailure { onError(it.message) }
                        busy = false
                    }
                }, modifier = Modifier.fillMaxWidth())
            }
        }
        if (busy) {
            Spacer(Modifier.height(8.dp))
            Text("Working - talking to hub / Render API...", style = MaterialTheme.typography.labelMedium, color = RrColors.Info)
        }
    }
}

/**
 * Sponsor parity section (hub: GET /api/public/sponsor, /supporters,
 * POST /api/public/sponsor/utr). Public routes - works signed out too.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SponsorSection(
    app: RedRelayApp,
    onMessage: (String) -> Unit,
    onError: (String?) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var sponsor by remember { mutableStateOf<Map<*, *>?>(null) }
    var supporters by remember { mutableStateOf<List<Map<*, *>>>(emptyList()) }
    var amountInput by remember { mutableStateOf("51") }
    var utrInput by remember { mutableStateOf("") }
    var nameInput by remember { mutableStateOf("") }
    var noteInput by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        runCatching { app.hubApi.getPublicSponsor() }
            .onSuccess { sponsor = it["sponsor"] as? Map<*, *> }
        runCatching { app.hubApi.getSponsorSupporters() }
            .onSuccess { res ->
                @Suppress("UNCHECKED_CAST")
                supporters = (res["supporters"] as? List<Map<*, *>>).orEmpty()
            }
    }

    val s = sponsor ?: return
    if (s["enabled"] != true) return

    val upi = s["upi"] as? Map<*, *>
    val upiId = if (upi?.get("enabled") == true) upi["id"]?.toString().orEmpty() else ""
    val upiName = upi?.get("name")?.toString().orEmpty()
    val paypalUrl = (s["paypal"] as? Map<*, *>)?.let {
        if (it["enabled"] == true) it["url"]?.toString().orEmpty() else ""
    }.orEmpty()
    val bmcUrl = (s["bmc"] as? Map<*, *>)?.let {
        if (it["enabled"] == true) it["url"]?.toString().orEmpty() else ""
    }.orEmpty()
    val ghUrl = s["ghSponsorsUrl"]?.toString().orEmpty()
    val kofiUrl = s["kofiUrl"]?.toString().orEmpty()
    val repoUrl = s["repoUrl"]?.toString().orEmpty()

    fun openUrl(url: String) {
        if (url.isBlank()) return
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()))
        }.onFailure { onError("No app found to open this link") }
    }

    RRFlatSection(
        title = s["headline"]?.toString()?.ifBlank { "Support RedRelay" } ?: "Support RedRelay",
        subtitle = "Voluntary tips - no paywalls, core stays free"
    ) {
        val note = s["note"]?.toString().orEmpty()
        if (note.isNotBlank()) {
            Text(note, style = MaterialTheme.typography.bodySmall)
            Spacer(Modifier.height(8.dp))
        }

        if (upiId.isNotBlank()) {
            val previewAmt = amountInput.toIntOrNull()?.takeIf { it >= 1 } ?: 99
            val liveUpiUri = remember(upiId, upiName, previewAmt) {
                "upi://pay".toUri().buildUpon()
                    .appendQueryParameter("pa", upiId)
                    .appendQueryParameter("pn", upiName.ifBlank { "RedRelay" })
                    .appendQueryParameter("am", previewAmt.toString())
                    .appendQueryParameter("cu", "INR")
                    .appendQueryParameter("tn", "RedRelay sponsor tip")
                    .build()
                    .toString()
            }
            RRGroupedList(horizontalPadding = 0.dp) {
                KeyValueRow("UPI ID", upiId, RrColors.Success)
                if (upiName.isNotBlank()) {
                    RRDivider()
                    KeyValueRow("Payee", upiName)
                }
            }
            Spacer(Modifier.height(10.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf("49", "99", "199", "499").forEach { preset ->
                    RRChip("INR $preset", amountInput == preset, { amountInput = preset }, RrColors.Success)
                }
            }
            Spacer(Modifier.height(10.dp))
            Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                QrCodeCanvas(payload = liveUpiUri, size = 168.dp)
                Spacer(Modifier.height(4.dp))
                Text("Scan QR with any UPI app (INR $previewAmt)", style = MaterialTheme.typography.labelMedium, color = RrColors.TextSecondary)
            }
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRTextInput(amountInput, { amountInput = it.filter { c -> c.isDigit() } }, "Amount (INR)", modifier = Modifier.weight(1f))
                RRButtonPrimary("Pay via UPI App", onClick = {
                    val amt = amountInput.toIntOrNull()
                    if (amt == null || amt < 1) { onError("Enter a valid amount (INR 1 or more)"); return@RRButtonPrimary }
                    runCatching {
                        context.startActivity(Intent(Intent.ACTION_VIEW, liveUpiUri.toUri()))
                    }.onFailure { onError("No UPI app found - scan the QR or copy UPI ID") }
                }, modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(8.dp))
            RRButtonSecondary("Copy UPI ID", onClick = {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("RedRelay UPI", upiId))
                onMessage("UPI ID copied")
            }, modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(10.dp))
            Text("Already paid? Submit the UTR / reference so it can be verified:", style = MaterialTheme.typography.labelMedium)
            Spacer(Modifier.height(6.dp))
            RRTextInput(utrInput, { utrInput = it }, "UTR / Reference ID")
            Spacer(Modifier.height(8.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                RRTextInput(nameInput, { nameInput = it }, "Your Name (opt)", modifier = Modifier.weight(1f))
                RRTextInput(noteInput, { noteInput = it }, "Note (opt)", modifier = Modifier.weight(1f))
            }
            Spacer(Modifier.height(8.dp))
            RRButtonSecondary("Submit Tip Reference", onClick = {
                if (busy) return@RRButtonSecondary
                val amt = amountInput.toIntOrNull()
                if (amt == null || amt < 1 || amt > 100000) { onError("Amount must be INR 1 - 1,00,000"); return@RRButtonSecondary }
                if (utrInput.isBlank() && nameInput.isBlank() && noteInput.isBlank()) {
                    onError("Enter the UTR / reference ID from your UPI app"); return@RRButtonSecondary
                }
                busy = true
                scope.launch {
                    runCatching {
                        app.hubApi.submitSponsorUtr(amt, utrInput.trim(), nameInput.trim(), noteInput.trim())
                    }.onSuccess { res ->
                        val code = res["tipCode"]?.toString().orEmpty()
                        onMessage(if (code.isNotBlank()) "Tip reference saved ($code) - thank you!" else "Tip reference saved - thank you!")
                        utrInput = ""; noteInput = ""
                    }.onFailure { onError(it.message) }
                    busy = false
                }
            }, modifier = Modifier.fillMaxWidth())
        }

        if (paypalUrl.isNotBlank()) {
            Spacer(Modifier.height(10.dp))
            Text("International PayPal Quick Presets", style = MaterialTheme.typography.labelMedium, color = RrColors.TextSecondary)
            Spacer(Modifier.height(4.dp))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf(2, 5, 10, 20).forEach { usd ->
                    val sep = if (paypalUrl.contains("paypal.me") && !paypalUrl.endsWith("/")) "/$usd" else if (paypalUrl.endsWith("/")) "$usd" else ""
                    RRChip("USD $$usd", false, { openUrl("$paypalUrl$sep") }, RrColors.Info)
                }
            }
        }
        val links = listOf(
            "PayPal" to paypalUrl,
            "Buy Me a Coffee" to bmcUrl,
            "GitHub Sponsors" to ghUrl,
            "Ko-fi" to kofiUrl,
            "Star on GitHub" to repoUrl
        ).filter { it.second.isNotBlank() }
        if (links.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                links.chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        pair.forEach { (label, url) ->
                            RRButtonSecondary(label, onClick = { openUrl(url) }, modifier = Modifier.weight(1f))
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        if (supporters.isNotEmpty()) {
            Spacer(Modifier.height(12.dp))
            Text("Recent Supporters", style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.height(6.dp))
            RRGroupedList(horizontalPadding = 0.dp) {
                supporters.take(8).forEachIndexed { idx, sup ->
                    if (idx > 0) RRDivider()
                    Column(modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                        Text(sup["name"]?.toString() ?: "Anonymous Supporter", style = MaterialTheme.typography.bodyMedium)
                        val supNote = sup["note"]?.toString().orEmpty()
                        if (supNote.isNotBlank()) {
                            Text(supNote, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        }
    }
}
