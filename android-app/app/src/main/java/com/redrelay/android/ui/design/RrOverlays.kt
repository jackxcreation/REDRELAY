package com.redrelay.android.ui.design

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.redrelay.android.ui.state.RemoteNodeSummary
import kotlinx.coroutines.delay

/**
 * Modal sheet with staggered content settle: header reveals first, then the
 * body one stagger step later, just behind the sheet's own slide. Sheets
 * that stagger their own rows pass staggerContent=false and wrap rows in
 * [RrSheetStagger] instead. Reduced Motion = instant.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RRBottomSheet(
    title: String,
    subtitle: String? = null,
    onDismiss: () -> Unit,
    staggerContent: Boolean = true,
    content: @Composable ColumnScope.() -> Unit
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = RrColors.GlassElevated,
        contentColor = RrColors.TextPrimary,
        shape = RrShapes.extraLarge
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 16.dp)
                .padding(bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            StaggeredEntrance(index = 0) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(title, style = MaterialTheme.typography.titleLarge)
                    if (!subtitle.isNullOrBlank()) {
                        RrMorphText(subtitle, style = MaterialTheme.typography.bodySmall, color = RrColors.TextSecondary, maxLines = 2)
                    }
                }
            }
            RRDivider()
            if (staggerContent) {
                RrSheetStagger(index = 0) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        content()
                    }
                }
            } else {
                content()
            }
        }
    }
}

@Composable
fun RRConfirmationDialog(
    title: String,
    message: String,
    confirmLabel: String = "Confirm",
    destructive: Boolean = false,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = RrColors.GlassElevated,
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = { Text(message, style = MaterialTheme.typography.bodyMedium, color = RrColors.TextPrimary) },
        confirmButton = {
            Button(
                onClick = onConfirm,
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = if (destructive) RrColors.Danger else RrColors.Success)
            ) {
                Text(confirmLabel, color = Color.White)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel", color = RrColors.TextSecondary) }
        }
    )
}

data class RrMenuAction(
    val label: String,
    val icon: ImageVector? = null,
    val destructive: Boolean = false,
    val onClick: () -> Unit
)

@Composable
fun RRActionMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    actions: List<RrMenuAction>
) {
    DropdownMenu(
        expanded = expanded,
        onDismissRequest = onDismiss,
        containerColor = RrColors.GlassElevated
    ) {
        actions.forEach { act ->
            DropdownMenuItem(
                text = {
                    Text(
                        act.label,
                        color = if (act.destructive) RrColors.Danger else RrColors.TextPrimary
                    )
                },
                leadingIcon = if (act.icon != null) {
                    { Icon(act.icon, contentDescription = null, tint = if (act.destructive) RrColors.Danger else RrColors.TextSecondary, modifier = Modifier.size(18.dp)) }
                } else null,
                onClick = {
                    onDismiss()
                    act.onClick()
                }
            )
        }
    }
}

@Composable
fun RRNodeActionSheet(
    node: RemoteNodeSummary,
    onDismiss: () -> Unit,
    onOpenDetails: () -> Unit,
    onOpenRedis: () -> Unit,
    onSyncTelemetry: () -> Unit,
    onRestartRedis: () -> Unit,
    onDisconnect: () -> Unit,
    onUnlink: () -> Unit
) {
    RRBottomSheet(
        title = node.nodeName,
        subtitle = "${node.nodeId} • ${if (node.online) "Online" else "Offline"}",
        onDismiss = onDismiss,
        staggerContent = false
    ) {
        RrSheetStagger(index = 0) {
            RRButtonPrimary(text = "Open Full Node Inspector", onClick = { onDismiss(); onOpenDetails() }, modifier = Modifier.fillMaxWidth())
        }
        RrSheetStagger(index = 1) {
            RRButtonSecondary(text = "Browse Redis & CLI", onClick = { onDismiss(); onOpenRedis() }, modifier = Modifier.fillMaxWidth())
        }
        RrSheetStagger(index = 2) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary(text = "Sync Telemetry", onClick = { onDismiss(); onSyncTelemetry() }, modifier = Modifier.weight(1f))
                RRButtonSecondary(text = "Restart Redis", onClick = { onDismiss(); onRestartRedis() }, modifier = Modifier.weight(1f))
            }
        }
        RrSheetStagger(index = 3) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary(text = "Disconnect", onClick = { onDismiss(); onDisconnect() }, modifier = Modifier.weight(1f))
                RRButtonSecondary(text = "Unlink Node", contentColor = RrColors.Danger, onClick = { onDismiss(); onUnlink() }, modifier = Modifier.weight(1f))
            }
        }
    }
}

/**
 * Structured Redis Key Detail / Mutation Sheet supporting String, Hash, List, Set, and ZSet editing.
 */
@Composable
fun RRRedisKeyDetailSheet(
    keyName: String,
    keyType: String,
    initialValue: String,
    initialTtl: String,
    onDismiss: () -> Unit,
    onSave: (value: String, ttlSeconds: Long) -> Unit,
    onRename: (newKey: String) -> Unit,
    onCloneToDb: (targetDb: Int, targetKey: String) -> Unit,
    onDelete: () -> Unit
) {
    var editValue by remember(keyName) { mutableStateOf(initialValue) }
    var editTtl by remember(keyName) { mutableStateOf(initialTtl) }
    var renameInput by remember(keyName) { mutableStateOf(keyName) }
    var cloneDbInput by remember(keyName) { mutableStateOf("1") }
    var cloneKeyInput by remember(keyName) { mutableStateOf("${keyName}_copy") }

    val editorHint = when (keyType.lowercase()) {
        "hash" -> "JSON object of { field: value } pairs"
        "list" -> "JSON array [ \"item1\", \"item2\" ]"
        "set" -> "JSON array of unique members"
        "zset" -> "JSON array of { member, score } items"
        else -> "String value"
    }

    RRBottomSheet(
        title = keyName,
        subtitle = "Type: ${keyType.uppercase()} • $editorHint",
        onDismiss = onDismiss
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            RRTextInput(value = editTtl, onValueChange = { editTtl = it }, label = "TTL Seconds (-1 = persist)")
            RRTextInput(
                value = editValue,
                onValueChange = { editValue = it },
                label = "Value ($keyType)",
                singleLine = false
            )
            RRButtonPrimary(
                text = "Save Value & TTL",
                onClick = { onSave(editValue, editTtl.toLongOrNull() ?: -1L) },
                modifier = Modifier.fillMaxWidth()
            )

            RRDivider()
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(value = renameInput, onValueChange = { renameInput = it }, label = "Rename To", modifier = Modifier.weight(1f))
                RRButtonSecondary(text = "Rename", onClick = { if (renameInput.isNotBlank()) onRename(renameInput.trim()) })
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRTextInput(value = cloneDbInput, onValueChange = { cloneDbInput = it }, label = "Dest DB", modifier = Modifier.weight(0.35f))
                RRTextInput(value = cloneKeyInput, onValueChange = { cloneKeyInput = it }, label = "Clone Key", modifier = Modifier.weight(0.65f))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                RRButtonSecondary(
                    text = "Clone Key",
                    onClick = {
                        val db = cloneDbInput.toIntOrNull()?.coerceIn(0, 31) ?: 0
                        onCloneToDb(db, cloneKeyInput.trim().ifBlank { keyName })
                    },
                    modifier = Modifier.weight(1f)
                )
                RRButtonSecondary(
                    text = "Delete Key",
                    contentColor = RrColors.Danger,
                    onClick = onDelete,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    }
}

@Composable
fun RRFilterSheet(
    title: String,
    statusFilter: String,
    onStatusChange: (String) -> Unit,
    platformFilter: String,
    onPlatformChange: (String) -> Unit,
    sortBy: String,
    onSortChange: (String) -> Unit,
    onDismiss: () -> Unit
) {
    RRBottomSheet(title = title, subtitle = "Filter and sort remote infrastructure", onDismiss = onDismiss, staggerContent = false) {
        RrSheetStagger(index = 0) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Status", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                RRFilterBar(
                    options = listOf(
                        FilterChipOption("all", "All"),
                        FilterChipOption("online", "Online", RrColors.Success),
                        FilterChipOption("offline", "Offline", RrColors.TextSecondary),
                        FilterChipOption("degraded", "Alerts", RrColors.Warning)
                    ),
                    selected = statusFilter,
                    onSelect = onStatusChange
                )
            }
        }
        RrSheetStagger(index = 1) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Platform", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                RRFilterBar(
                    options = listOf(
                        FilterChipOption("all", "All Platforms"),
                        FilterChipOption("android", "Android / Termux"),
                        FilterChipOption("pc", "Desktop / PC"),
                        FilterChipOption("render", "Render Cloud"),
                        FilterChipOption("github", "GitHub")
                    ),
                    selected = platformFilter,
                    onSelect = onPlatformChange
                )
            }
        }
        RrSheetStagger(index = 2) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Sort Order", style = MaterialTheme.typography.labelSmall, color = RrColors.TextSecondary)
                RRSegmentedControl(
                    options = listOf("online" to "Status", "name" to "Name", "alerts" to "Alerts", "rtt" to "RTT"),
                    selected = sortBy,
                    onSelect = onSortChange
                )
            }
        }
        Spacer(Modifier.height(4.dp))
        RrSheetStagger(index = 3) {
            RRButtonPrimary(text = "Done", onClick = onDismiss, modifier = Modifier.fillMaxWidth())
        }
    }
}

@Composable
fun RRToast(
    message: String?,
    isError: Boolean = false,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier
) {
    val displayMessage = message?.takeUnless { isError && it.contains("was cancelled", ignoreCase = true) }
    LaunchedEffect(displayMessage) {
        if (!displayMessage.isNullOrBlank()) {
            delay(3200)
            onDismiss()
        }
    }
    val reducedMotion = rememberReducedMotion()
    AnimatedVisibility(
        visible = !displayMessage.isNullOrBlank(),
        enter = slideInVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it } + fadeIn(RrMotionTokens.snappySpring(reducedMotion)),
        exit = slideOutVertically(RrMotionTokens.intOffsetSpring(reducedMotion)) { -it } + fadeOut(RrMotionTokens.snappySpring(reducedMotion)),
        modifier = modifier
    ) {
        if (!displayMessage.isNullOrBlank()) {
            val c = if (isError) RrColors.Danger else RrColors.Success
            Box(
                modifier = Modifier
                    .padding(horizontal = 16.dp, vertical = 8.dp)
                    .clip(RrShapes.small)
                    .background(RrColors.GlassElevated)
                    .border(1.dp, c.copy(alpha = 0.55f), RrShapes.small)
                    .clickable(onClick = onDismiss)
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                Text(
                    text = displayMessage,
                    style = MaterialTheme.typography.bodyMedium,
                    color = RrColors.TextPrimary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
fun RRSnackbar(hostState: SnackbarHostState, modifier: Modifier = Modifier) {
    SnackbarHost(hostState = hostState, modifier = modifier)
}
