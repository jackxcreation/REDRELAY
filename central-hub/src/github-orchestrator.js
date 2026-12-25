"use strict";

const crypto = require("crypto");
const mongoose = require("mongoose");
const { User, Session, Node, ApiToken, NodeSnapshot, CloudCredential, GithubWorkflowRun, BridgeState, BridgeOpLog, BridgeDeadLetter, AuditLog } = require("./models");
const { encryptSecret, decryptSecret, hmacTokenHash, maskSecretHint, randomHex, parseCookies, sha256, safeEqual, hashPasswordAsync, signStatePayload, verifyStatePayload, getBaseUrl } = require("./utils/crypto");
const { recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const { sendAdminOpsAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert } = require("./utils/email-bridge");
const {
  activeNodes, sendToNode, broadcastToOwner, setNodeFailoverRoute, getNodeFailoverRoute,
  registerLifecycleHooks, invalidateAuthCache, listLogicalNodesRoutedTo, getActiveNodeForOwner,
  sendAgentControlFrame
} = require("./relay");
const {
  captureNodeSnapshot, restoreSnapshotToTarget, streamDirectNodeToNodeCopy, acquireDistributedLock, releaseDistributedLock,
  registerEmergencyBackupHandler, registerGithubRunnerOfflineHandler, registerFailbackCompleteHandler
} = require("./failover");
const { primaryHubLease } = require("./hub-lease");
const { activateBridge, deactivateBridge, handleBridgeCommand, flushBridgeToTargetNode, testBridgeConnection, getBridgeStatus, isBridging, assertDbUpdateMatched } = require("./bridge-buffer");

const OAUTH_STATE_COOKIE = "rr_gh_state";
const pendingEmergencyBackups = new Map();
const pendingBlueGreenRotations = new Map();
const ghHandoverInProgress = new Set(); // prevents double handover when relay + /api/nodes race
const consolidatedOwners = new Set();
const WORKFLOW_TEMPLATE_VERSION = 5;
const ghRateLimitUntil = new Map(); // ownerId -> timestamp ms
let reconciliationTimer = null;
let scheduleTickTimer = null;

function normalizeScheduledWindows(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const startMs = Date.parse(String(item.startAt || ""));
    if (!Number.isFinite(startMs)) continue;
    const id = String(item.id || ("sch_" + randomHex(4))).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    const dur = Math.max(15, Math.min(120, Math.round(Number(item.durationMin || 45))));
    const st = ["scheduled", "running", "completed", "failed", "cancelled"].includes(String(item.status || "")) ? String(item.status) : "scheduled";
    out.push({
      id: id || ("sch_" + randomHex(4)),
      label: String(item.label || "Planned Maintenance Backup").trim().slice(0, 80) || "Planned Maintenance Backup",
      startAt: new Date(startMs).toISOString(),
      durationMin: dur,
      targetNodeId: String(item.targetNodeId || "").trim().slice(0, 64),
      enabled: item.enabled !== false,
      status: st,
      lastTriggeredAt: item.lastTriggeredAt || null,
      workflowRunId: item.workflowRunId || null,
      lastError: String(item.lastError || "").slice(0, 160)
    });
    if (out.length >= 10) break;
  }
  out.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
  return out;
}

async function cancelActiveGithubBackupsForOwner({ logicalNodeId, ownerId }) {
  try {
    const user = await User.findById(ownerId).lean();
    const gh = user && user.githubIntegration;
    if (!gh || !gh.connected || gh.autoStopOnPrimaryReturn === false) return 0;
    const canon = await Node.findOne({ ownerId, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false }).select("nodeId").lean().catch(() => null);
    if (!canon) return 0;
    const stillRouted = await Node.countDocuments({ ownerId, revoked: false, nodeId: { $ne: logicalNodeId }, "failover.activeTargetNodeId": canon.nodeId }).catch(() => 0);
    if (stillRouted > 0) return 0;

    const activeRuns = await GithubWorkflowRun.find({
      ownerId,
      status: { $in: ["created", "dispatching", "dispatched", "queued", "running", "active", "rotating"] }
    });
    if (!activeRuns.length) return 0;

    const token = gh.tokenEnc ? decryptSecret(gh.tokenEnc, "github-token") : null;
    const owner = gh.repoOwner || gh.username;
    const repoName = gh.repoName || "redrelay-cloud-runner";
    let stopped = 0;

    for (const runDoc of activeRuns) {
      if (token && runDoc.githubRunId) {
        await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs/" + encodeURIComponent(runDoc.githubRunId) + "/cancel", { method: "POST" }).catch(() => {});
      }
      if (runDoc.runnerNodeId) {
        const live = activeNodes.get(runDoc.runnerNodeId);
        if (live && live.ws && live.ws.readyState === 1) {
          await sendToNode(runDoc.runnerNodeId, ownerId, { type: "control", _directNode: true, action: "github_retire" }, 3000).catch(() => {});
        }
      }
      runDoc.status = "cancelled";
      runDoc.cancelledBy = "auto_stop_primary_returned";
      runDoc.endedAt = new Date();
      runDoc.conclusion = "cancelled";
      runDoc.terminationConfirmed = true;
      runDoc.terminationConfirmedAt = new Date();
      runDoc.terminationSource = "primary_failback_auto_stop";
      await runDoc.save().catch(() => {});
      stopped++;
    }
    if (stopped > 0) {
      recordAuditLog({
        ownerId, nodeId: canon.nodeId, category: "DEVICE", action: "github_backup_auto_stopped",
        level: "info", actor: "hub_failback",
        message: "Auto-stopped " + stopped + " temporary GitHub backup run(s) after primary node returned safely"
      });
      broadcastToOwner(String(ownerId), "failover_event", {
        mode: "failback",
        logicalNodeId,
        message: "Primary restored — temporary GitHub backup runner auto-stopped to save GitHub minutes."
      });
    }
    return stopped;
  } catch { return 0; }
}

async function processScheduledGithubWindowsOnce() {
  if (!primaryHubLease.isValid()) return;
  try {
    const users = await User.find({ "githubIntegration.connected": true, "githubIntegration.paused": { $ne: true }, "githubIntegration.scheduledWindows.0": { $exists: true } }).lean().catch(() => []);
    const now = Date.now();
    for (const u of users) {
      const gh = u.githubIntegration || {};
      const wins = normalizeScheduledWindows(gh.scheduledWindows);
      let dirty = false;
      for (const w of wins) {
        if (!w.enabled || w.status !== "scheduled") continue;
        const stMs = Date.parse(w.startAt);
        if (stMs > now) continue;
        if (now - stMs > 15 * 60 * 1000) {
          w.status = "failed";
          w.lastError = "Missed window while Hub was offline";
          dirty = true;
          continue;
        }
        w.status = "running";
        w.lastTriggeredAt = new Date().toISOString();
        dirty = true;
        await User.updateOne({ _id: u._id }, { $set: { "githubIntegration.scheduledWindows": wins } }).catch(() => {});
        try {
          const out = await dispatchGithubRunnerForUser({
            userId: u._id,
            targetLogicalNodeId: w.targetNodeId || null,
            runtimeMinOverride: w.durationMin,
            reason: "scheduled_maintenance_window",
            actor: "hub_scheduler"
          });
          w.status = "completed";
          w.workflowRunId = (out && out.workflowRunId) || null;
          w.lastError = "";
        } catch (err) {
          w.status = "failed";
          w.lastError = String((err && err.message) || "Dispatch failed").slice(0, 160);
        }
      }
      if (dirty) {
        await User.updateOne({ _id: u._id }, { $set: { "githubIntegration.scheduledWindows": wins } }).catch(() => {});
      }
    }
  } catch {}
}

const CANONICAL_GH_DEVICE_ID = "gh_cloud_canonical";

// v9.8: A disconnected previous runner must not orphan a freshly launched
// manual runner forever. During blue-green rotation we stay strict (the old
// runner is expected to fence itself), but on a manual launch / post-restart
// reattach the hub can fence the disconnected previous runner at the hub
// level (revoked + retiredByBlueGreen blocks its uplink reconnect with 4410
// in relay.js), which is authoritative for all hub-routed traffic.
function shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation, prevConnected, prevIsolated }) {
  return Boolean(!isBlueGreenRotation && !prevConnected && !prevIsolated);
}

// v10.1: Deterministic, safe selection among live GitHub runners.
// Pure helper (no DB / no side effects) so it can be unit-tested directly.
// - Only runners with an OPEN WebSocket (readyState === 1) are eligible.
// - Runners whose Node doc is revoked, retired by Blue-Green, or
//   write-fenced are never selected (they must not receive traffic again).
// - Newest wins by connectedAt (falling back to lastHeartbeatAt), ties
//   break by lastHeartbeatAt, then by iteration (Map) order: the later
//   entry wins, preserving the previous last-in-Map behaviour on ties.
// nodeDocsById may be a Map or a plain object keyed by nodeId; a missing
// doc does not disqualify a runner (doc lookup failure must not orphan a
// live runner), only an explicitly ineligible doc does.
function selectBestLiveGithubRunner(liveRunners, nodeDocsById) {
  const parseTs = (v) => {
    const t = Date.parse(v || "");
    return Number.isFinite(t) ? t : 0;
  };
  const docFor = (nodeId) => {
    if (!nodeDocsById) return null;
    if (typeof nodeDocsById.get === "function") return nodeDocsById.get(nodeId) || null;
    return nodeDocsById[nodeId] || null;
  };
  let best = null;
  let bestKey = null;
  const list = Array.isArray(liveRunners) ? liveRunners : [];
  list.forEach((rec, idx) => {
    if (!rec || !rec.nodeId) return;
    if (!rec.ws || rec.ws.readyState !== 1) return;
    const doc = docFor(rec.nodeId);
    if (doc && (doc.revoked === true ||
        (doc.cloudMeta && doc.cloudMeta.retiredByBlueGreen === true) ||
        (doc.failover && doc.failover.writeFenced === true))) return;
    const heartbeatTs = parseTs(rec.lastHeartbeatAt);
    const primaryTs = parseTs(rec.connectedAt) || heartbeatTs;
    const key = [primaryTs, heartbeatTs, idx];
    if (!bestKey || key[0] > bestKey[0] ||
        (key[0] === bestKey[0] && (key[1] > bestKey[1] ||
          (key[1] === bestKey[1] && key[2] > bestKey[2])))) {
      best = rec;
      bestKey = key;
    }
  });
  return best;
}

async function ensureCanonicalGithubNode(ownerId, opts) {
  const o = opts || {};
  let node = await Node.findOne({ ownerId, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false });
  if (node) return node;
  const mp = randomHex(24);
  node = await Node.create({
    nodeId: "nd_gh_" + randomHex(6),
    ownerId,
    deviceId: CANONICAL_GH_DEVICE_ID,
    nodeName: o.nodeName || "GitHub Cloud",
    nodeSecretHash: hmacTokenHash("rrs_canon_" + randomHex(24)),
    masterPasswordHash: hmacTokenHash(mp),
    masterPasswordHint: maskSecretHint(mp),
    runtimeType: "github",
    isEphemeralSlot: false,
    durabilityClass: "hub_mirrored",
    cloudMeta: { provider: "github", isCanonical: true, activeWorkflowRunId: null, activeRunnerNodeId: null, repo: o.repo || "" },
    profile: { platformType: "github", runtimeType: "github", provider: "github", deviceName: "GitHub Cloud Pool", osLabel: "GitHub Actions (Managed Pool)" },
    status: "offline"
  });
  syncDatabaseRecord({ ownerId, nodeId: node.nodeId, dbIndex: 0, name: "Default Primary", desc: "GitHub Cloud Redis DB", color: "#a78bfa" });
  return node;
}

async function consolidateLegacyGithubNodes(ownerId, force) {
  const oId = String(ownerId);
  if (!force && consolidatedOwners.has(oId)) return null;
  consolidatedOwners.add(oId);
  try {
    const legacy = await Node.find({
      ownerId,
      runtimeType: "github",
      deviceId: { $ne: CANONICAL_GH_DEVICE_ID },
      isEphemeralSlot: { $ne: true }
    }).sort({ createdAt: -1 }).lean();

    if (!legacy.length) {
      return await Node.findOne({ ownerId, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false }).lean();
    }

    const canon = await ensureCanonicalGithubNode(ownerId);
    let mergedDbMeta = Object.assign({}, canon.dbMeta || {});
    let liveRunnerDoc = null;

    for (const lg of legacy) {
      const isLive = Boolean(activeNodes.get(lg.nodeId) && activeNodes.get(lg.nodeId).ws.readyState === 1);
      if (isLive && !liveRunnerDoc) liveRunnerDoc = lg;

      if (lg.dbMeta && typeof lg.dbMeta === "object") {
        for (const [k, v] of Object.entries(lg.dbMeta)) {
          if (v && v.name && (!mergedDbMeta[k] || mergedDbMeta[k].name === ("Database #" + k))) {
            mergedDbMeta[k] = v;
          }
        }
      }

      await ApiToken.updateMany({ ownerId, nodeId: lg.nodeId, revoked: false }, { $set: { nodeId: canon.nodeId }, $addToSet: { migratedFromNodeIds: lg.nodeId } }).catch(() => {});

      const snaps = await NodeSnapshot.find({ logicalNodeId: lg.nodeId, ownerId }).lean().catch(() => []);
      for (const sn of snaps) {
        const existing = await NodeSnapshot.findOne({ logicalNodeId: canon.nodeId, dbIndex: sn.dbIndex }).lean().catch(() => null);
        if (!existing || new Date(sn.capturedAt) > new Date(existing.capturedAt)) {
          await NodeSnapshot.findOneAndUpdate(
            { logicalNodeId: canon.nodeId, dbIndex: sn.dbIndex },
            { $set: { ownerId, sourceNodeId: sn.sourceNodeId, dbMeta: sn.dbMeta, keyCount: sn.keyCount, byteSize: sn.byteSize, encryptedRecords: sn.encryptedRecords, capturedAt: sn.capturedAt } },
            { upsert: true }
          ).catch(() => {});
        }
      }

      const routedOthers = await Node.find({ ownerId, "failover.activeTargetNodeId": lg.nodeId, revoked: false }).lean().catch(() => []);
      for (const other of routedOthers) {
        setNodeFailoverRoute(other.nodeId, canon.nodeId, ownerId, "consolidated_github_cloud");
        await Node.updateOne({ nodeId: other.nodeId, ownerId }, { $set: { "failover.activeTargetNodeId": canon.nodeId } }).catch(() => {});
      }

      const cm = lg.cloudMeta || {};
      const wfId = cm.workflowRunId || ("wf_" + String(lg.nodeId).replace(/^nd_/, "").slice(0, 8));
      const existsRun = await GithubWorkflowRun.findOne({ $or: [{ workflowRunId: wfId }, { runnerNodeId: lg.nodeId }] }).lean().catch(() => null);
      if (!existsRun) {
        await GithubWorkflowRun.create({
          workflowRunId: wfId,
          ownerId,
          canonicalNodeId: canon.nodeId,
          runnerNodeId: lg.nodeId,
          githubRunId: String(cm.runId || ""),
          runUrl: String(cm.runUrl || ""),
          repo: String(cm.repo || ""),
          workflow: String(cm.workflow || lg.nodeName || "GitHub Runner"),
          profile: String(cm.profile || ""),
          slotId: String(cm.slotId || (String(lg.nodeName).endsWith("-b") ? "b" : "a")),
          reason: "migrated_run",
          status: isLive ? "active" : "ended",
          startedAt: lg.createdAt || lg.lastConnectedAt || new Date(),
          connectedAt: lg.lastConnectedAt || lg.createdAt || null,
          plannedEndsAt: cm.endsAt ? new Date(cm.endsAt) : null,
          endedAt: isLive ? null : (lg.lastDisconnectedAt || lg.lastSeenAt || lg.updatedAt || new Date()),
          lastKeysCount: Number((lg.lastRedisSummary && lg.lastRedisSummary.totalKeys) || 0),
          ip: String(cm.ip || "")
        }).catch(() => {});
      }

      const endsAtMs = cm.endsAt ? new Date(cm.endsAt).getTime() : 0;
      const lastSeenMs = lg.lastSeenAt ? new Date(lg.lastSeenAt).getTime() : (lg.updatedAt ? new Date(lg.updatedAt).getTime() : 0);
      const stillPotentiallyAlive = isLive || (endsAtMs > Date.now()) || (lastSeenMs && (Date.now() - lastSeenMs) < 6 * 60 * 60 * 1000);
      await Node.updateOne(
        { nodeId: lg.nodeId },
        { $set: { isEphemeralSlot: true, revoked: !stillPotentiallyAlive } }
      ).catch(() => {});
    }

    const canonPatch = { dbMeta: mergedDbMeta };
    if (liveRunnerDoc) {
      const lcm = liveRunnerDoc.cloudMeta || {};
      const wfId = lcm.workflowRunId || ("wf_" + String(liveRunnerDoc.nodeId).replace(/^nd_/, "").slice(0, 8));
      setNodeFailoverRoute(canon.nodeId, liveRunnerDoc.nodeId, ownerId, "github_active_workflow");
      canonPatch["failover.activeTargetNodeId"] = liveRunnerDoc.nodeId;
      canonPatch.status = "online";
      canonPatch.cloudMeta = Object.assign({}, canon.cloudMeta || {}, lcm, {
        provider: "github",
        isCanonical: true,
        activeWorkflowRunId: wfId,
        activeRunnerNodeId: liveRunnerDoc.nodeId
      });
      if (liveRunnerDoc.lastTelemetry) canonPatch.lastTelemetry = liveRunnerDoc.lastTelemetry;
      if (liveRunnerDoc.lastRedisSummary) canonPatch.lastRedisSummary = liveRunnerDoc.lastRedisSummary;
    }

    await Node.updateOne({ nodeId: canon.nodeId }, { $set: canonPatch }).catch(() => {});
    invalidateAuthCache();
    return await Node.findOne({ nodeId: canon.nodeId }).lean();
  } catch (err) {
    console.warn("[GitHubOrchestrator] Consolidate warning:", err.message);
    return null;
  }
}

const WORKFLOW_PROFILES = [
  { id: "cache-bench", label: "Cache Latency & Throughput Verification", checkScript: "const t0=Date.now(); const a=Array.from({length:2000},(_,i)=>i*2); console.log('Cache bench prep ok:', a.length, (Date.now()-t0)+'ms');" },
  { id: "ttl-suite", label: "Key TTL & Expiration Consistency Check", checkScript: "const sample={env:'ci',ts:new Date().toISOString(),checks:['ttl','persist','scan']}; console.log('TTL suite metadata:', JSON.stringify(sample));" },
  { id: "json-schema", label: "JSON Serialization & Pipeline Parity Test", checkScript: "const payload=JSON.stringify({ok:true,batch:64,ver:'3.2'}); console.log('Schema parity bytes:', Buffer.byteLength(payload));" },
  { id: "mem-profile", label: "Memory Allocator & Eviction Safety Probe", checkScript: "const m=process.memoryUsage(); console.log('Runner heap MB:', Math.round(m.heapUsed/1048576), 'rss MB:', Math.round(m.rss/1048576));" },
  { id: "net-diag", label: "TLS Handshake & Socket KeepAlive Diagnostic", checkScript: "const os=require('os'); console.log('Host cpus:', os.cpus().length, 'ram MB:', Math.round(os.totalmem()/1048576));" }
];

function pickRandomRuntime(minMin, maxMin) {
  const lo = Math.max(15, Math.min(300, Number(minMin || 45)));
  const hi = Math.max(lo, Math.min(340, Number(maxMin || 240)));
  if (lo === hi) return lo;
  return lo + crypto.randomInt(0, hi - lo + 1);
}

async function ghApi(token, apiPath, opts) {
  const o = opts || {};
  const res = await fetch("https://api.github.com" + apiPath, {
    method: o.method || "GET",
    headers: Object.assign({
      "Authorization": "Bearer " + token,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "RedRelay-Cloud-Orchestrator/3.2"
    }, o.body ? { "Content-Type": "application/json" } : {}),
    body: o.body ? JSON.stringify(o.body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  if (res.status === 204) return { ok: true, status: 204, data: null };
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = (data && data.message) ? data.message : ("GitHub API HTTP " + res.status);
    let retryAfterMs = null;
    try {
      const ra = res.headers && res.headers.get ? res.headers.get("retry-after") : null;
      const rlReset = res.headers && res.headers.get ? res.headers.get("x-ratelimit-reset") : null;
      if (ra && Number.isFinite(Number(ra))) retryAfterMs = Math.max(5000, Number(ra) * 1000);
      else if (rlReset && Number.isFinite(Number(rlReset))) retryAfterMs = Math.max(5000, Number(rlReset) * 1000 - Date.now());
    } catch {}
    throw Object.assign(new Error(msg), {
      statusCode: res.status === 401 ? 401 : (res.status === 429 ? 429 : 502),
      upstreamStatus: res.status,
      retryAfterMs
    });
  }
  let rateLimitRemaining = null, rateLimitResetAt = null; try { const rem = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-ratelimit-remaining") : null; const rst = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-ratelimit-reset") : null; if (rem !== null && Number.isFinite(Number(rem))) rateLimitRemaining = Number(rem); if (rst !== null && Number.isFinite(Number(rst))) rateLimitResetAt = new Date(Number(rst) * 1000).toISOString(); } catch {} return { ok: true, status: res.status, data, rateLimitRemaining, rateLimitResetAt };
}

async function sealGithubSecret(publicKeyBase64, secretPlaintext) {
  let sodium;
  try {
    sodium = require("libsodium-wrappers");
    await sodium.ready;
  } catch {
    throw Object.assign(
      new Error("Missing dependency 'libsodium-wrappers' in central-hub. Run: cd central-hub && npm install libsodium-wrappers"),
      { statusCode: 500 }
    );
  }
  const binkey = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  const binsec = sodium.from_string(String(secretPlaintext));
  const encBytes = sodium.crypto_box_seal(binsec, binkey);
  return sodium.to_base64(encBytes, sodium.base64_variants.ORIGINAL);
}

async function upsertRepoFile(token, owner, repo, filePath, contentStr, commitMsg) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    let sha = undefined;
    try {
      const existing = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/contents/" + filePath);
      if (existing.data && existing.data.sha) sha = existing.data.sha;
    } catch {}
    try {
      await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/contents/" + filePath, {
        method: "PUT",
        body: {
          message: commitMsg,
          content: Buffer.from(contentStr, "utf8").toString("base64"),
          sha
        }
      });
      return;
    } catch (err) {
      if (attempt === 1 && err && err.upstreamStatus === 409) continue;
      throw err;
    }
  }
}

function getSlotSecretName(slotId) {
  return String(slotId || "a").toLowerCase() === "b" ? "REDRELAY_CLOUD_KEY_B" : "REDRELAY_CLOUD_KEY_A";
}

function resolveWorkflowProfile(profileId, rotationIndex) {
  if (profileId && profileId !== "auto") {
    const found = WORKFLOW_PROFILES.find((p) => p.id === String(profileId).trim());
    if (found) return found;
  }
  return WORKFLOW_PROFILES[(Number(rotationIndex) || 0) % WORKFLOW_PROFILES.length];
}

function sanitizeRunnerMemory(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return /^\d+(mb|gb|m|g)$/.test(s) ? s : "";
}

// v9.9: Strict GitHub repo target validation. Never silently rewrite an
// unusable name (".." -> "--") into a different repo: reject with a reason.
function sanitizeGithubRepoName(raw) {
  const value = String(raw == null ? "" : raw).trim();
  if (!value) return { ok: false, value: "", error: "Repository name is required." };
  if (value.length > 100) return { ok: false, value: "", error: "Repository name must be 100 characters or fewer." };
  if (value === "." || value === "..") return { ok: false, value: "", error: "Repository name cannot be '.' or '..'." };
  if (value.startsWith(".") || value.endsWith(".")) return { ok: false, value: "", error: "Repository name cannot start or end with a dot." };
  if (value.includes("..")) return { ok: false, value: "", error: "Repository name cannot contain consecutive dots." };
  if (/\.git$/i.test(value)) return { ok: false, value: "", error: "Repository name cannot end with '.git'." };
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) return { ok: false, value: "", error: "Repository name may only contain letters, numbers, dots, hyphens and underscores." };
  return { ok: true, value, error: "" };
}

function validateGithubRepoTarget(input) {
  const o = input || {};
  const owner = String(o.owner == null ? "" : o.owner).trim();
  const repo = sanitizeGithubRepoName(o.repoName);
  if (!repo.ok) return { ok: false, owner, repoName: "", statusCode: 400, error: repo.error };
  if (!owner) return { ok: false, owner: "", repoName: repo.value, statusCode: 400, error: "GitHub repository owner is required. Reconnect GitHub." };
  if (owner.length > 39 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(owner) || owner.includes("--")) {
    return { ok: false, owner, repoName: repo.value, statusCode: 400, error: "GitHub repository owner is not a valid GitHub username." };
  }
  const auth = String(o.authenticatedUsername == null ? "" : o.authenticatedUsername).trim();
  if (auth && auth.toLowerCase() !== owner.toLowerCase()) {
    return { ok: false, owner, repoName: repo.value, statusCode: 403, error: "Repository owner must match the connected GitHub account (@" + auth + ")." };
  }
  return { ok: true, owner, repoName: repo.value, statusCode: 200, error: "" };
}

function escapeRegExpLiteral(raw) {
  return String(raw || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Another RedRelay user must not claim the same owner/repo (case-insensitive).
async function findGithubRepoCollision(userId, owner, repoName) {
  const ownerRe = new RegExp("^" + escapeRegExpLiteral(owner) + "$", "i");
  const repoRe = new RegExp("^" + escapeRegExpLiteral(repoName) + "$", "i");
  return User.findOne({
    _id: { $ne: userId },
    "githubIntegration.repoName": repoRe,
    $or: [
      { "githubIntegration.repoOwner": ownerRe },
      { "githubIntegration.username": ownerRe }
    ]
  }).select("_id").lean();
}

function isRedRelayManagedRepo(repoData) {
  if (!repoData || typeof repoData !== "object") return false;
  const desc = String(repoData.description || "");
  if (/redrelay/i.test(desc)) return true;
  const topics = Array.isArray(repoData.topics) ? repoData.topics : [];
  return topics.some((t) => /redrelay/i.test(String(t || "")));
}

// Pure ownership / unrelated-repo guard. workflowExists: true/false when the
// caller checked .github/workflows/redrelay-ci.yml, undefined when unknown.
function assertGithubRepoOwnership(repoData, owner, opts) {
  const o = opts || {};
  if (!repoData || typeof repoData !== "object") {
    return { ok: false, statusCode: 404, managed: false, empty: false, error: "GitHub repository was not found." };
  }
  const login = repoData.owner && repoData.owner.login ? String(repoData.owner.login) : "";
  if (login && String(owner || "").toLowerCase() !== login.toLowerCase()) {
    return { ok: false, statusCode: 409, managed: false, empty: false, error: "Repository owner mismatch: GitHub reports @" + login + ", not @" + owner + ". Choose a dedicated RedRelay runner repository." };
  }
  const perms = repoData.permissions;
  if (perms && typeof perms === "object" && perms.admin === false && perms.push === false) {
    return { ok: false, statusCode: 403, managed: false, empty: false, error: "Connected GitHub account has no write access to this repository. Choose a dedicated RedRelay runner repository you own." };
  }
  const empty = o.isNewlyCreated === true || Number(repoData.size) === 0;
  const managed = empty || o.workflowExists === true || isRedRelayManagedRepo(repoData);
  if (!managed && o.workflowExists === false) {
    return { ok: false, statusCode: 409, managed: false, empty: false, error: "This repository already exists and does not look like a RedRelay runner repository (no .github/workflows/redrelay-ci.yml). Choose a dedicated RedRelay runner repo name instead of reusing an unrelated project." };
  }
  return { ok: true, statusCode: 200, managed, empty, error: "" };
}

function normalizeHubUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

// Content-level workflow drift detector. Volatile runTag tokens are ignored:
// only structural invariants are compared, never the whole file.
function detectWorkflowDrift(input) {
  const o = input || {};
  const bundle = o.expectedBundle || {};
  const yml = typeof o.remoteWorkflowYml === "string" ? o.remoteWorkflowYml : "";
  const verifyJs = typeof o.remoteVerifyJs === "string" ? o.remoteVerifyJs : "";
  const reasons = [];
  if (!yml.trim()) reasons.push("workflow_missing");
  if (!verifyJs.trim()) reasons.push("ci_verify_missing");

  const expectedProfile = bundle.profile || null;
  const preferredProfile = String(o.preferredProfile || bundle.preferredProfile || "auto");
  if (verifyJs.trim() && preferredProfile !== "auto" && expectedProfile) {
    const label = String(expectedProfile.label || "");
    const id = String(expectedProfile.id || "");
    if ((label && !verifyJs.includes(label)) && (id && !verifyJs.includes(id))) {
      reasons.push("ci_verify_profile_mismatch");
    }
  }
  if (!yml.trim()) return { drifted: true, reasons };

  const pinnedPkg = String(o.pinnedPkg || bundle.pinnedPkg || "").trim();
  if (pinnedPkg) {
    const m = yml.match(/redrelay@([0-9a-zA-Z.-]+)/);
    if (!m || m[1] !== pinnedPkg) reasons.push("pinned_agent_version_mismatch");
  }
  let expectedHub = normalizeHubUrl(o.hubUrl || bundle.hubUrl || "");
  if (!expectedHub && typeof bundle.yml === "string") {
    const hm = bundle.yml.match(/REDRELAY_HUB_URL:\s*'([^']*)'/);
    if (hm) expectedHub = normalizeHubUrl(hm[1]);
  }
  if (expectedHub) {
    const hm = yml.match(/REDRELAY_HUB_URL:\s*'([^']*)'/);
    if (!hm || normalizeHubUrl(hm[1]) !== expectedHub) reasons.push("hub_url_mismatch");
  }
  const expectedMem = sanitizeRunnerMemory(
    o.runnerMemoryOverride !== undefined ? o.runnerMemoryOverride : (bundle.runnerMemory !== undefined ? bundle.runnerMemory : "")
  );
  const memMatch = yml.match(/REDRELAY_MAX_MEMORY:\s*\$\{\{\s*inputs\.max_memory\s*\|\|\s*'([^']*)'\s*\}\}/);
  const remoteMem = memMatch ? sanitizeRunnerMemory(memMatch[1]) : null;
  if (remoteMem === null || remoteMem !== expectedMem) reasons.push("runner_memory_mismatch");

  if (preferredProfile !== "auto" && expectedProfile && expectedProfile.id) {
    const nameMatch = yml.match(/^name:\s*RedRelay CI & Cache Runner \(([^)]+)\)/m);
    if (!nameMatch || nameMatch[1] !== String(expectedProfile.id)) reasons.push("workflow_profile_mismatch");
  }
  if (!yml.includes("REDRELAY_CLOUD_KEY_A") || !yml.includes("REDRELAY_CLOUD_KEY_B")) {
    reasons.push("slot_secret_expressions_missing");
  }
  if (!/^\s*contents:\s*read\s*$/m.test(yml)) reasons.push("contents_read_permission_missing");
  return { drifted: reasons.length > 0, reasons };
}

function decodeGithubContent(data) {
  if (!data || typeof data.content !== "string" || !data.content) return "";
  try { return Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8"); } catch { return ""; }
}

// Fetch remote workflow + verify script. 404 = missing (drift); other errors
// are reported in errors[] so callers can fail open on transient failures.
async function fetchRemoteWorkflowFiles(token, owner, repoName) {
  const out = { remoteWorkflowYml: "", remoteVerifyJs: "", workflowExists: false, verifyExists: false, workflowSha: "", errors: [] };
  const base = "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/contents/";
  try {
    const wf = await ghApi(token, base + ".github/workflows/redrelay-ci.yml");
    out.workflowExists = Boolean(wf && wf.data && wf.data.sha);
    out.workflowSha = (wf && wf.data && wf.data.sha) || "";
    out.remoteWorkflowYml = decodeGithubContent(wf && wf.data);
  } catch (e) {
    if (!e || e.upstreamStatus !== 404) out.errors.push(e);
  }
  try {
    const vf = await ghApi(token, base + "scripts/ci-verify.js");
    out.verifyExists = Boolean(vf && vf.data && vf.data.sha);
    out.remoteVerifyJs = decodeGithubContent(vf && vf.data);
  } catch (e) {
    if (!e || e.upstreamStatus !== 404) out.errors.push(e);
  }
  return out;
}

function buildDynamicWorkflowBundle({ hubUrl, slotId, runtimeMin, rotationIndex, targetLogicalNodeId, profileId, runnerMemory, runnerTarget }) {
  const cleanRunnerTarget = runnerTarget === "self-hosted" ? "self-hosted" : "ubuntu-latest";
  const profile = resolveWorkflowProfile(profileId, rotationIndex);
  const runTag = "rev-" + ((Number(rotationIndex) || 0) + 1) + "-" + randomHex(3);
  const pinnedPkg = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.7").replace(/[^0-9a-zA-Z.-]/g, "");
  const cleanSlot = String(slotId || "a").toLowerCase() === "b" ? "b" : "a";
  const cleanMem = sanitizeRunnerMemory(runnerMemory);
  const secretName = getSlotSecretName(cleanSlot);
  const testScript = "// Auto-generated CI verification script (" + runTag + ")\n" +
    "// Profile: " + profile.label + "\n" +
    profile.checkScript + "\n";

  const yml = [
    "name: RedRelay CI & Cache Runner (" + profile.id + ")",
    "permissions:",
    "  contents: read",
    "on:",
    "  workflow_dispatch:",
    "    inputs:",
    "      runtime_minutes:",
    "        description: 'Execution budget in minutes'",
    "        required: false",
    "        default: '" + runtimeMin + "'",
    "      slot_id:",
    "        description: 'Runner slot (a or b)'",
    "        required: false",
    "        default: '" + cleanSlot + "'",
    "      target_node_id:",
    "        description: 'Optional logical node for emergency backup'",
    "        required: false",
    "        default: '" + (targetLogicalNodeId || "") + "'",
    "      max_memory:",
    "        description: 'Optional Redis maxmemory override (e.g. 1gb, 2gb)'",
    "        required: false",
    "        default: '" + cleanMem + "'",
    "concurrency:",
    "  group: redrelay-slot-${{ inputs.slot_id || '" + cleanSlot + "' }}",
    "  cancel-in-progress: true",
    "jobs:",
    "  verify_and_run:",
    "    runs-on: " + cleanRunnerTarget,
    "    timeout-minutes: 350",
    "    steps:",
    "      - name: Checkout workspace (" + runTag + ")",
    "        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683",
    "      - name: Setup Node.js 20",
    "        uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
    "        with:",
    "          node-version: 20",
    "      - name: Run " + profile.label,
    "        run: node scripts/ci-verify.js",
    "      - name: Install pinned RedRelay runtime",
    "        run: npm install --no-audit --no-fund redrelay@" + pinnedPkg,
    "      - name: Execute RedRelay Cloud Node (" + runTag + ")",
    "        env:",
    "          REDRELAY_CLOUD_KEY: ${{ (inputs.slot_id == 'b' && secrets.REDRELAY_CLOUD_KEY_B) || (inputs.slot_id != 'b' && secrets.REDRELAY_CLOUD_KEY_A) || secrets.REDRELAY_CLOUD_KEY }}",
    "          REDRELAY_HUB_URL: '" + hubUrl + "'",
    "          REDRELAY_SLOT_ID: ${{ inputs.slot_id || '" + cleanSlot + "' }}",
    "          REDRELAY_TARGET_NODE_ID: ${{ inputs.target_node_id || '" + (targetLogicalNodeId || "") + "' }}",
    "          REDRELAY_MAX_RUNTIME_MIN: ${{ inputs.runtime_minutes || '" + runtimeMin + "' }}",
    "          REDRELAY_MAX_MEMORY: ${{ inputs.max_memory || '" + cleanMem + "' }}",
    "          REDRELAY_SKIP_POSTINSTALL: '1'",
    "        run: npx redrelay start"
  ].join("\n") + "\n";

  return { profile, runTag, testScript, yml, secretName, pinnedPkg, hubUrl: hubUrl || "", runnerMemory: cleanMem, preferredProfile: profileId || "auto" };
}

async function ensureRepoAndSecret(token, owner, repoName, cloudKey, slotId, opts) {
  const o = opts || {};
  const target = validateGithubRepoTarget({ owner, repoName, authenticatedUsername: o.authenticatedUsername });
  if (!target.ok) throw Object.assign(new Error(target.error), { statusCode: target.statusCode });
  owner = target.owner;
  repoName = target.repoName;
  let repoData = null;
  let isNewlyCreated = false;
  try {
    const r = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName));
    repoData = r.data;
  } catch (e) {
    if (!e || e.upstreamStatus !== 404) throw e;
    const created = await ghApi(token, "/user/repos", {
      method: "POST",
      body: {
        name: repoName,
        private: false,
        auto_init: true,
        description: "RedRelay CI Cache Verification & Cloud Runner"
      }
    });
    repoData = created.data;
    isNewlyCreated = true;
    await new Promise((r) => setTimeout(r, 1500));
  }

  // Ownership + unrelated-repo guard before injecting secrets/workflow files.
  let workflowExists;
  const prelim = assertGithubRepoOwnership(repoData, owner, { isNewlyCreated });
  if (!prelim.ok) throw Object.assign(new Error(prelim.error), { statusCode: prelim.statusCode });
  if (!isNewlyCreated && !prelim.managed) {
    try {
      const wf = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/contents/.github/workflows/redrelay-ci.yml");
      workflowExists = Boolean(wf && wf.data && wf.data.sha);
    } catch (e) {
      if (e && e.upstreamStatus === 404) workflowExists = false;
      else throw e;
    }
    const verdict = assertGithubRepoOwnership(repoData, owner, { isNewlyCreated, workflowExists });
    if (!verdict.ok) throw Object.assign(new Error(verdict.error), { statusCode: verdict.statusCode });
  }

  const secretName = getSlotSecretName(slotId);
  const pk = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/secrets/public-key");
  const encryptedValue = await sealGithubSecret(pk.data.key, cloudKey);
  await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/secrets/" + secretName, {
    method: "PUT",
    body: {
      encrypted_value: encryptedValue,
      key_id: pk.data.key_id
    }
  });
  return repoData;
}

// For workflow sync: repo must already exist and be safe to write into.
async function assertExistingRepoSafeForWorkflow(token, owner, repoName, authenticatedUsername) {
  const target = validateGithubRepoTarget({ owner, repoName, authenticatedUsername });
  if (!target.ok) throw Object.assign(new Error(target.error), { statusCode: target.statusCode });
  let repoData;
  try {
    const r = await ghApi(token, "/repos/" + encodeURIComponent(target.owner) + "/" + encodeURIComponent(target.repoName));
    repoData = r.data;
  } catch (e) {
    if (e && e.upstreamStatus === 404) {
      throw Object.assign(new Error("Runner repository " + target.owner + "/" + target.repoName + " does not exist yet. Launch a runner once to create it, then sync."), { statusCode: 404 });
    }
    throw e;
  }
  const prelim = assertGithubRepoOwnership(repoData, target.owner, {});
  if (!prelim.ok) throw Object.assign(new Error(prelim.error), { statusCode: prelim.statusCode });
  if (!prelim.managed) {
    let workflowExists = false;
    try {
      const wf = await ghApi(token, "/repos/" + encodeURIComponent(target.owner) + "/" + encodeURIComponent(target.repoName) + "/contents/.github/workflows/redrelay-ci.yml");
      workflowExists = Boolean(wf && wf.data && wf.data.sha);
    } catch (e) {
      if (!(e && e.upstreamStatus === 404)) throw e;
    }
    const verdict = assertGithubRepoOwnership(repoData, target.owner, { workflowExists });
    if (!verdict.ok) throw Object.assign(new Error(verdict.error), { statusCode: verdict.statusCode });
  }
  return repoData;
}

async function dispatchGithubRunnerForUser({ userId, hubUrl, slotOverride, targetLogicalNodeId, runtimeMinOverride, profileOverride, runnerMemoryOverride, reason, actor, ip }) {
  const lockKey = "gh_dispatch:" + String(userId);
  const holderId = await acquireDistributedLock(lockKey, userId, 45000, reason || "github_dispatch");
  if (!holderId) {
    throw Object.assign(new Error("A GitHub workflow dispatch is already in progress for this account. Please wait a few seconds."), { statusCode: 409 });
  }

  let createdCredId = null;
  try {
    const user = await User.findById(userId);
    if (!user || !user.githubIntegration || !user.githubIntegration.connected || !user.githubIntegration.tokenEnc) {
      throw Object.assign(new Error("GitHub account is not connected. Connect a dedicated GitHub account first."), { statusCode: 400 });
    }
    const gh = user.githubIntegration;
    const token = decryptSecret(gh.tokenEnc, "github-token");
    if (!token) throw Object.assign(new Error("Stored GitHub token could not be decrypted. Please reconnect GitHub."), { statusCode: 401 });

    const target = validateGithubRepoTarget({
      owner: gh.repoOwner || gh.username,
      repoName: gh.repoName || "redrelay-cloud-runner",
      authenticatedUsername: gh.username
    });
    if (!target.ok) throw Object.assign(new Error(target.error), { statusCode: target.statusCode });
    const owner = target.owner;
    const repoName = target.repoName;
    const collision = await findGithubRepoCollision(user._id, owner, repoName);
    if (collision) {
      throw Object.assign(new Error("Repository " + owner + "/" + repoName + " is already claimed by another RedRelay user. Choose a different runner repo name."), { statusCode: 409 });
    }
    const cleanSlotOverride = (slotOverride === "a" || slotOverride === "b") ? slotOverride : null;
    const nextSlot = cleanSlotOverride || (gh.activeSlot === "a" ? "b" : "a");
    const isSelfHosted = gh.runnerTarget === "self-hosted";
    const backupOnlyMode = gh.backupOnlyMode !== false;
    const dailyCap = Math.max(1, Math.min(12, Number(gh.dailyRunLimit || 3)));
    const isEmergencyReason = String(reason || "").startsWith("emergency_backup");
    if (!isSelfHosted && !isEmergencyReason) {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const usedToday = await GithubWorkflowRun.countDocuments({ ownerId: user._id, createdAt: { $gte: since24h } }).catch(() => 0);
      if (usedToday >= dailyCap) {
        throw Object.assign(new Error("Daily safety cap reached (" + usedToday + "/" + dailyCap + " GitHub runs in last 24h). Increase cap in Schedule & Caps or switch to a self-hosted runner."), { statusCode: 429 });
      }
    }
    const maxWindowCap = Math.max(15, Math.min(180, Number(gh.maxBackupWindowMin || 60)));
    const overrideMinNum = Number(runtimeMinOverride);
    let runtimeMin = (Number.isFinite(overrideMinNum) && overrideMinNum >= 15 && overrideMinNum <= 340)
      ? Math.round(overrideMinNum)
      : pickRandomRuntime(gh.minRuntimeMin, gh.maxRuntimeMin);
    if (!isSelfHosted && backupOnlyMode) {
      runtimeMin = Math.max(15, Math.min(runtimeMin, maxWindowCap));
    }
    const chosenProfileId = profileOverride || gh.preferredProfile || "auto";
    const chosenMemory = sanitizeRunnerMemory(runnerMemoryOverride !== undefined ? runnerMemoryOverride : gh.runnerMemoryOverride);
    const rotCount = Number(gh.rotationCount || 0);

    const rawKey = "rrc_" + randomHex(24);
    createdCredId = "cc_" + randomHex(8);
    await CloudCredential.create({
      credId: createdCredId,
      ownerId: user._id,
      provider: "github",
      serviceName: "gh-" + repoName + "-" + nextSlot,
      secretHash: hmacTokenHash(rawKey),
      secretHint: maskSecretHint(rawKey),
      generation: rotCount + 1,
      status: "active",
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000)
    });

    const repoInfo = await ensureRepoAndSecret(token, owner, repoName, rawKey, nextSlot, { authenticatedUsername: gh.username });
    const bundle = buildDynamicWorkflowBundle({
      hubUrl: hubUrl || process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com",
      slotId: nextSlot,
      runtimeMin,
      rotationIndex: rotCount,
      targetLogicalNodeId,
      profileId: chosenProfileId,
      runnerTarget: isSelfHosted ? "self-hosted" : "ubuntu-latest",
      runnerMemory: chosenMemory
    });

    let needsWorkflowSync = Number(gh.workflowTemplateVersion || 0) < WORKFLOW_TEMPLATE_VERSION || String(gh.workflowTemplatePkgVersion || "") !== bundle.pinnedPkg;
    let driftReasons = [];
    if (!needsWorkflowSync) {
      // DB version can lie (manual edits / repo repoint): verify content.
      const remote = await fetchRemoteWorkflowFiles(token, owner, repoName);
      if (remote.errors.length) {
        // Transient GitHub API failure: fail open, do not block dispatch.
        console.warn("[GitHubOrchestrator] workflow drift check skipped (transient):", remote.errors[0] && remote.errors[0].message);
      } else {
        const drift = detectWorkflowDrift({
          remoteWorkflowYml: remote.remoteWorkflowYml,
          remoteVerifyJs: remote.remoteVerifyJs,
          expectedBundle: bundle,
          hubUrl: bundle.hubUrl,
          pinnedPkg: bundle.pinnedPkg,
          runnerMemoryOverride: chosenMemory,
          preferredProfile: chosenProfileId
        });
        if (drift.drifted) {
          needsWorkflowSync = true;
          driftReasons = drift.reasons;
        }
      }
    }
    if (needsWorkflowSync) {
      await upsertRepoFile(token, owner, repoName, "scripts/ci-verify.js", bundle.testScript, "chore(ci): install verification helper v" + WORKFLOW_TEMPLATE_VERSION);
      await upsertRepoFile(token, owner, repoName, ".github/workflows/redrelay-ci.yml", bundle.yml, "ci: install static hardened workflow v" + WORKFLOW_TEMPLATE_VERSION + " (redrelay@" + bundle.pinnedPkg + ")");
      await User.updateOne({ _id: user._id }, { $set: { "githubIntegration.workflowTemplateVersion": WORKFLOW_TEMPLATE_VERSION, "githubIntegration.workflowTemplatePkgVersion": bundle.pinnedPkg } }).catch(() => {});
      if (driftReasons.length) {
        recordAuditLog({
          ownerId: user._id, category: "CONFIG", action: "github_workflow_drift_repaired",
          level: "warn", actor: actor || user.username, ip: ip || "",
          message: "Auto-repaired workflow drift on " + owner + "/" + repoName + ": " + driftReasons.join(", ")
        });
      }
    }

    const defaultBranch = (repoInfo && repoInfo.default_branch) || "main";
    const dispatchPath = "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/workflows/redrelay-ci.yml/dispatches";
    const dispatchBody = {
      ref: defaultBranch,
      inputs: {
        runtime_minutes: String(runtimeMin),
        slot_id: nextSlot,
        target_node_id: String(targetLogicalNodeId || ""),
        max_memory: chosenMemory
      }
    };
    await new Promise((r) => setTimeout(r, needsWorkflowSync ? 2000 : 800));
    try {
      await ghApi(token, dispatchPath, { method: "POST", body: dispatchBody });
    } catch (dispErr) {
      if (needsWorkflowSync && dispErr && (dispErr.statusCode === 404 || dispErr.statusCode === 422)) {
        await new Promise((r) => setTimeout(r, 2500));
        await ghApi(token, dispatchPath, { method: "POST", body: dispatchBody });
      } else {
        throw dispErr;
      }
    }

  const canonNode = await ensureCanonicalGithubNode(user._id, { repo: owner + "/" + repoName });
  const workflowRunId = "wf_" + randomHex(4);
  await GithubWorkflowRun.create({
    workflowRunId,
    ownerId: user._id,
    canonicalNodeId: canonNode.nodeId,
    repo: owner + "/" + repoName,
    workflow: "RedRelay CI & Cache Runner (" + bundle.profile.id + ")",
    profile: bundle.profile.id,
    slotId: nextSlot,
    reason: reason || "manual",
    status: "dispatching",
    startedAt: new Date(),
    plannedEndsAt: new Date(Date.now() + runtimeMin * 60000)
  }).catch(() => {});

  await User.updateOne(
    { _id: user._id },
    {
      $set: {
        "githubIntegration.repoOwner": owner,
        "githubIntegration.repoName": repoName,
        "githubIntegration.activeSlot": nextSlot,
        "githubIntegration.lastLaunchedAt": new Date().toISOString()
      },
      $inc: { "githubIntegration.rotationCount": 1 }
    }
  );

  recordAuditLog({
    ownerId: user._id, nodeId: canonNode.nodeId, category: "DEVICE", action: "github_workflow_dispatched",
    level: "info", actor: actor || user.username, ip: ip || "",
    message: "Dispatched GitHub workflow " + workflowRunId + " [" + owner + "/" + repoName + ", slot=" + nextSlot + ", " + runtimeMin + "m, " + bundle.profile.id + "] (" + (reason || "manual") + ")"
  });

    return {
      ok: true,
      workflowRunId,
      canonicalNodeId: canonNode.nodeId,
      repo: owner + "/" + repoName,
      slotId: nextSlot,
      runtimeMin,
      profile: bundle.profile.id,
      runTag: bundle.runTag,
      workflowDriftRepaired: driftReasons.length > 0,
      driftReasons,
      actionsUrl: "https://github.com/" + owner + "/" + repoName + "/actions"
    };
  } catch (err) {
    if (createdCredId) {
      await CloudCredential.updateOne({ credId: createdCredId }, { $set: { status: "revoked" } }).catch(() => {});
    }
    throw err;
  } finally {
    await releaseDistributedLock(lockKey, holderId);
  }
}

// Called when a GitHub runner sends github_rotation_imminent (T - 3min before exit)
async function handleGithubRotationImminent(record) {
  if (!record || !record.ownerId) return;
  const oId = String(record.ownerId);
  if (pendingBlueGreenRotations.has(oId)) return;

  try {
    const user = await User.findById(oId).lean();
    if (!user || !user.githubIntegration || !user.githubIntegration.connected || !user.githubIntegration.autoRotate || user.githubIntegration.paused) return;
    if (user.githubIntegration.backupOnlyMode !== false && user.githubIntegration.runnerTarget !== "self-hosted") {
      broadcastToOwner(oId, "failover_event", {
        mode: "github_backup_window_ending",
        message: "GitHub Backup-Only mode active — skipping continuous auto-rotation to protect your GitHub account."
      });
      return;
    }

    const canon = await ensureCanonicalGithubNode(record.ownerId);
    await captureNodeSnapshot(canon.nodeId, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => {});
    const routedLogical = listLogicalNodesRoutedTo(record.nodeId, oId).filter((id) => id !== canon.nodeId);
    for (const lid of routedLogical) {
      await captureNodeSnapshot(lid, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => {});
    }

    await GithubWorkflowRun.updateMany(
      { ownerId: record.ownerId, runnerNodeId: record.nodeId, status: "active" },
      { $set: { status: "rotating" } }
    ).catch(() => {});

    pendingBlueGreenRotations.set(oId, {
      retiringNodeId: record.nodeId,
      canonicalNodeId: canon.nodeId,
      startedAt: Date.now()
    });

    await dispatchGithubRunnerForUser({
      userId: oId,
      targetLogicalNodeId: canon.nodeId,
      reason: "blue_green_auto_rotation",
      actor: "hub_orchestrator"
    });

    broadcastToOwner(oId, "failover_event", {
      mode: "blue_green_starting",
      logicalNodeId: canon.nodeId,
      message: "Launching Blue-Green replacement GitHub workflow before current slot retires..."
    });
  } catch (err) {
    pendingBlueGreenRotations.delete(oId);
    console.warn("[GitHubOrchestrator] Blue-Green rotation failed:", err.message);
  }
}

// Called when a newly booted GitHub runner comes ONLINE — ALWAYS attaches to ONE permanent GitHub Cloud node!
async function autoAttachLiveGithubRunnerIfNeeded(ownerId) {
  try {
    const oId = String(ownerId || "");
    if (!oId) return null;
    const canon = await Node.findOne({ ownerId, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false }).lean();
    if (!canon) return null;
    const existingLive = getActiveNodeForOwner(canon.nodeId, ownerId);
    if (existingLive && existingLive.ws && existingLive.ws.readyState === 1) {
      // v10.1: never re-enter a handover that is already running for
      // this runner (relay + /api/github/status + /api/nodes can race).
      if (!ghHandoverInProgress.has(existingLive.nodeId) &&
          (canon.status !== "online" || isBridging(canon.nodeId))) {
        await onGithubNodeOnline(existingLive).catch(() => {});
      }
      return getActiveNodeForOwner(canon.nodeId, ownerId) || existingLive;
    }
    const liveRunners = [];
    for (const rec of activeNodes.values()) {
      if (rec && String(rec.ownerId) === oId && String(rec.nodeId || "").startsWith("nd_ghr_") && rec.ws && rec.ws.readyState === 1) {
        // Skip runners already mid-handover; attaching them again here
        // would race the in-flight onGithubNodeOnline call.
        if (ghHandoverInProgress.has(rec.nodeId)) continue;
        liveRunners.push(rec);
      }
    }
    if (liveRunners.length) {
      // v10.1: one batch Node lookup (no N+1) so revoked / retired /
      // write-fenced runners are excluded, then pick deterministically
      // by connectedAt instead of blindly taking the last Map entry.
      // Older duplicate live runners are left connected (never revoked
      // here); onGithubNodeOnline retires only their stale run docs.
      const runnerDocs = await Node.find({
        ownerId,
        nodeId: { $in: liveRunners.map((r) => r.nodeId) }
      }).select("nodeId revoked cloudMeta.retiredByBlueGreen failover.writeFenced").lean().catch(() => []);
      const nodeDocsById = new Map((runnerDocs || []).map((d) => [d.nodeId, d]));
      const newest = selectBestLiveGithubRunner(liveRunners, nodeDocsById);
      if (!newest) return null;
      await onGithubNodeOnline(newest).catch(() => {});
      return getActiveNodeForOwner(canon.nodeId, ownerId);
    }
  } catch {}
  return null;
}

async function onGithubNodeOnline(record) {
  if (!record || !record.ownerId) return;
  if (ghHandoverInProgress.has(record.nodeId)) {
    return { ok: true, skipped: true, reason: "handover_in_progress" };
  }
  const oId = String(record.ownerId);
  const nodeDoc = await Node.findOne({ nodeId: record.nodeId }).lean().catch(() => null);
  if (!nodeDoc || nodeDoc.runtimeType !== "github") return;
  if (nodeDoc.deviceId === CANONICAL_GH_DEVICE_ID) return;
  ghHandoverInProgress.add(record.nodeId);
  const activatedBridgesThisCall = [];
  let fencedPrevRunnerId = null;
  let fencedPrevEpoch = 1;

  try {
    const canon = await ensureCanonicalGithubNode(record.ownerId);
    const user = await User.findById(oId).lean().catch(() => null);
    const gh = (user && user.githubIntegration) || {};
    const cm = nodeDoc.cloudMeta || {};

    const emerg = pendingEmergencyBackups.get(oId);
    const rot = pendingBlueGreenRotations.get(oId);
    pendingEmergencyBackups.delete(oId);
    pendingBlueGreenRotations.delete(oId);

    const currentRoute = getNodeFailoverRoute(canon.nodeId);
    const prevRunnerId = (rot && rot.retiringNodeId && rot.retiringNodeId !== record.nodeId)
      ? rot.retiringNodeId
      : (currentRoute && currentRoute.targetNodeId && currentRoute.targetNodeId !== record.nodeId ? currentRoute.targetNodeId : null);

    const routedSet = new Set();
    if (emerg && emerg.logicalNodeId && emerg.logicalNodeId !== canon.nodeId) routedSet.add(emerg.logicalNodeId);
    for (const lid of listLogicalNodesRoutedTo(canon.nodeId, oId)) {
      if (lid !== canon.nodeId && lid !== record.nodeId && lid !== prevRunnerId) routedSet.add(lid);
    }
    if (prevRunnerId) {
      for (const lid of listLogicalNodesRoutedTo(prevRunnerId, oId)) {
        if (lid !== canon.nodeId && lid !== record.nodeId && lid !== prevRunnerId) routedSet.add(lid);
      }
    }
    const dbRouted = await Node.find({
      ownerId: record.ownerId,
      revoked: false,
      isEphemeralSlot: { $ne: true },
      nodeId: { $ne: canon.nodeId },
      "failover.activeTargetNodeId": { $in: [canon.nodeId, prevRunnerId].filter(Boolean) }
    }).lean().catch(() => []);
    for (const d of dbRouted) routedSet.add(d.nodeId);
    const routedLogicalIds = Array.from(routedSet);

    // v6.1: Retry pre-handover PING up to 4 times (prevents ioredis boot-race maxRetriesPerRequest:3 abort!)
    let pingOut = null;
    let lastPingErr = null;
    for (let pTry = 1; pTry <= 4; pTry++) {
      try {
        const res = await sendToNode(record.nodeId, record.ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "GH_HANDOVER_VERIFY" }, 5000);
        if (res && res.result === "PONG") { pingOut = res; break; }
      } catch (pErr) {
        lastPingErr = pErr;
      }
      if (pTry < 4) await new Promise((r) => setTimeout(r, 900));
    }
    if (!pingOut || pingOut.result !== "PONG") {
      throw lastPingErr || new Error("New GitHub runner failed pre-handover PING check");
    }

    // 1. Momentary Zero-Error Bridge during handover
    const bridgeEncUri = gh.bridgeEnabled ? gh.bridgeMongoUriEnc : null;
    const bridgePolicy = gh.bridgeEnabled ? (gh.bridgePolicy || "persistent_mongodb") : "memory_only";
    if (!isBridging(canon.nodeId)) {
      await activateBridge({ logicalNodeId: canon.nodeId, ownerId: oId, encryptedUri: bridgeEncUri, policy: bridgePolicy, reason: "github_workflow_handover", seedFromSnapshot: false })
        .catch(() => activateBridge({ logicalNodeId: canon.nodeId, ownerId: oId, encryptedUri: null, policy: "memory_only", reason: "github_workflow_handover_bridge_fallback_memory_only", seedFromSnapshot: false }).catch(() => {}));
      if (isBridging(canon.nodeId)) activatedBridgesThisCall.push(canon.nodeId);
    }
    for (const lid of routedLogicalIds) {
      if (!isBridging(lid)) {
        await activateBridge({ logicalNodeId: lid, ownerId: oId, encryptedUri: bridgeEncUri, policy: bridgePolicy, reason: "github_workflow_handover", seedFromSnapshot: false })
          .catch(() => activateBridge({ logicalNodeId: lid, ownerId: oId, encryptedUri: null, policy: "memory_only", reason: "github_workflow_handover_fallback", seedFromSnapshot: false }).catch(() => {}));
        if (isBridging(lid)) activatedBridgesThisCall.push(lid);
      }
    }

    let syncedOutKeys = 0;
    let directHandoverRest = null;
    const nextCanonEpoch = Math.max(1, Number((canon.failover && canon.failover.epoch) || 1)) + 1;
    if (prevRunnerId && activeNodes.has(prevRunnerId)) {
      const prevFenceAck = await sendToNode(prevRunnerId, record.ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextCanonEpoch, fenced: true }, 4000);
      if (!prevFenceAck || Number(prevFenceAck.epoch || 0) < nextCanonEpoch || prevFenceAck.writeFenced !== true || prevFenceAck.serverFenced !== true) {
        if (!rot) {
          console.warn("[GitHubOrchestrator] manual_launch_fence_bypass: retiring runner " + prevRunnerId + " did not confirm serverFenced=true - proceeding with fresh runner " + record.nodeId);
        } else {
          throw Object.assign(new Error("Retiring runner " + prevRunnerId + " failed serverFenced=true confirmation - aborting unsafe handover"), { statusCode: 409, code: "PREV_RUNNER_FENCE_UNCONFIRMED" });
        }
      }
      const fencePersistRes = await Node.updateOne(
        { nodeId: prevRunnerId, ownerId: record.ownerId },
        { $set: { "failover.epoch": nextCanonEpoch, "failover.writeFenced": true, "failover.fencedEpoch": nextCanonEpoch, "failover.fencedServerConfirmed": true, "failover.fencedAt": new Date().toISOString() } }
      );
      assertDbUpdateMatched(fencePersistRes, "Node:prev_runner_fence:" + prevRunnerId);
      fencedPrevRunnerId = prevRunnerId;
      fencedPrevEpoch = nextCanonEpoch;
      await GithubWorkflowRun.updateMany(
        { ownerId: record.ownerId, runnerNodeId: prevRunnerId, status: { $in: ["active", "rotating", "running", "disconnected", "termination_pending"] } },
        { $set: { status: "fenced" } }
      ).catch(() => {});
      // v6.1: Direct RAM-to-RAM copy between live GitHub slots (0 MB MongoDB Atlas writes!)
      directHandoverRest = await streamDirectNodeToNodeCopy(prevRunnerId, record.nodeId, record.ownerId, { dbMeta: canon.dbMeta, allowWhenFenced: true });
      if (!directHandoverRest || directHandoverRest.failedKeys > 0) {
        throw new Error("Direct RAM handover from retiring runner " + prevRunnerId + " had failed keys - keeping old runner active");
      }
      syncedOutKeys = Number(directHandoverRest.keysRestored || 0);
    } else if (prevRunnerId && prevRunnerId !== record.nodeId) {
      // v3.9 P0: WS disconnection or local `ended` status is NEVER proof of runner isolation!
      // Require EITHER persisted physical Redis server-side fencing OR authoritative GitHub Actions API completion matching owner/repo/runId!
      const prevNodeDoc = await Node.findOne({ nodeId: prevRunnerId, ownerId: record.ownerId }).lean();
      const prevFo = (prevNodeDoc && prevNodeDoc.failover) || {};
      let prevIsolated = Boolean(
        prevNodeDoc &&
        prevFo.writeFenced === true &&
        prevFo.fencedServerConfirmed === true &&
        Number(prevFo.fencedEpoch || 0) >= Math.max(1, Number(prevFo.epoch || 1))
      );

      if (!prevIsolated) {
        const prevRun = await GithubWorkflowRun.findOne({ ownerId: record.ownerId, runnerNodeId: prevRunnerId }).sort({ startedAt: -1 }).lean();
        const expectedOwner = String((gh && (gh.repoOwner || gh.username)) || "").trim();
        const expectedRepoName = String((gh && gh.repoName) || "redrelay-cloud-runner").trim();
        const expectedFullRepo = (expectedOwner && expectedRepoName) ? (expectedOwner + "/" + expectedRepoName).toLowerCase() : "";

        const runBelongsToPrev = Boolean(
          prevRun &&
          String(prevRun.ownerId || "") === String(record.ownerId) &&
          String(prevRun.runnerNodeId || "") === String(prevRunnerId) &&
          (!expectedFullRepo || !prevRun.repo || String(prevRun.repo).toLowerCase() === expectedFullRepo)
        );

        if (runBelongsToPrev && prevRun.terminationConfirmed === true && prevRun.terminationSource === "github_api") {
          prevIsolated = true;
        } else if (runBelongsToPrev && prevRun.githubRunId && gh && gh.tokenEnc && expectedOwner && expectedRepoName) {
          try {
            const pat = decryptSecret(gh.tokenEnc, "github-token");
            const apiRes = await ghApi(
              pat,
              "/repos/" + encodeURIComponent(expectedOwner) + "/" + encodeURIComponent(expectedRepoName) + "/actions/runs/" + encodeURIComponent(String(prevRun.githubRunId)),
              { ownerKey: oId }
            );
            const runObj = (apiRes && apiRes.data && typeof apiRes.data === "object") ? apiRes.data : null;
            const apiIdMatches = Boolean(runObj && String(runObj.id || "") === String(prevRun.githubRunId));
            const apiRepoMatches = Boolean(
              runObj && (!runObj.repository || !runObj.repository.full_name || String(runObj.repository.full_name).toLowerCase() === expectedFullRepo)
            );
            if (runObj && apiIdMatches && apiRepoMatches && String(runObj.status || "") === "completed") {
              prevIsolated = true;
              await GithubWorkflowRun.updateOne(
                { _id: prevRun._id },
                { $set: { status: "termination_confirmed", terminationConfirmed: true, terminationConfirmedAt: new Date(), terminationSource: "github_api", endedAt: new Date() } }
              ).catch(() => {});
            } else if (runObj && apiIdMatches && (String(runObj.status || "") === "in_progress" || String(runObj.status || "") === "queued")) {
              await GithubWorkflowRun.updateOne(
                { _id: prevRun._id },
                { $set: { status: "termination_pending", terminationConfirmed: false } }
              ).catch(() => {});
            }
          } catch {}
        }
      }

      if (!prevIsolated && shouldHubFenceDisconnectedPrevRunner({ isBlueGreenRotation: Boolean(rot), prevConnected: activeNodes.has(prevRunnerId), prevIsolated })) {
        // Manual launch / post-restart reattach: fence the disconnected
        // previous runner at the hub so it can never reconnect and split
        // traffic, then attach the live runner instead of orphaning it.
        await Node.updateOne(
          { nodeId: prevRunnerId, ownerId: record.ownerId },
          { $set: { revoked: true, status: "offline", "cloudMeta.retiredByBlueGreen": true, "failover.writeFenced": true, "failover.fencedServerConfirmed": true, "failover.fencedEpoch": nextCanonEpoch, "failover.fencedAt": new Date().toISOString() } }
        ).catch(() => {});
        await GithubWorkflowRun.updateMany(
          { ownerId: record.ownerId, runnerNodeId: prevRunnerId, status: { $in: ["active", "rotating", "running", "disconnected", "termination_pending"] } },
          { $set: { status: "termination_pending", terminationConfirmed: false } }
        ).catch(() => {});
        recordAuditLog({
          ownerId: record.ownerId, nodeId: canon.nodeId, category: "DEVICE",
          action: "github_prev_runner_hub_fenced", level: "warn", actor: "hub_orchestrator",
          message: "Hub-fenced disconnected previous runner " + prevRunnerId + " so live runner " + record.nodeId + " could attach (manual launch / post-restart reattach)"
        });
        prevIsolated = true;
      }
      if (!prevIsolated) {
        throw Object.assign(
          new Error(`PREV_RUNNER_UNFENCED_AND_UNVERIFIED_STOP: previous runner ${prevRunnerId} is disconnected without verified physical server-side fencing or authoritative GitHub Actions completion ? aborting handover`),
          { statusCode: 409, code: "PREV_RUNNER_UNFENCED_AND_UNVERIFIED_STOP" }
        );
      }
    }

    const isSameRunnerReconnect = Boolean(
      !prevRunnerId && !emerg &&
      ((canon.cloudMeta && canon.cloudMeta.activeRunnerNodeId === record.nodeId) ||
       (currentRoute && currentRoute.targetNodeId === record.nodeId))
    );

    let rest = { dbsRestored: 0, keysRestored: 0, failedKeys: 0, restoredDbMeta: {}, snapshotCount: 0, snapshotState: "missing_snapshot" };
    if (directHandoverRest) {
      rest = directHandoverRest;
    } else if (isSameRunnerReconnect) {
      const capFresh = await captureNodeSnapshot(canon.nodeId, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => null);
      rest.keysRestored = Number((capFresh && capFresh.totalKeys) || 0);
      rest.dbsRestored = Number((capFresh && capFresh.dbsCaptured) || 0);
    } else {
      rest = await restoreSnapshotToTarget(canon.nodeId, record.nodeId, record.ownerId, { strict: Boolean(emerg) });
      if (rest.snapshotCount === 0 && routedLogicalIds.length) {
        rest = await restoreSnapshotToTarget(routedLogicalIds[0], record.nodeId, record.ownerId, { strict: true });
        if (rest.keysRestored > 0) {
          await captureNodeSnapshot(canon.nodeId, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => {});
        }
      } else if (emerg && emerg.logicalNodeId && emerg.logicalNodeId !== canon.nodeId) {
        const emergRest = await restoreSnapshotToTarget(emerg.logicalNodeId, record.nodeId, record.ownerId, { strict: true });
        if (emergRest.snapshotState === "missing_snapshot") {
          throw new Error("Missing verified Hub snapshot for emergency backup node " + emerg.logicalNodeId + " — refusing unsafe empty promotion");
        }
        rest.keysRestored = Math.max(rest.keysRestored, emergRest.keysRestored);
        rest.dbsRestored = Math.max(rest.dbsRestored, emergRest.dbsRestored);
        rest.restoredDbMeta = Object.assign({}, rest.restoredDbMeta, emergRest.restoredDbMeta);
      }
      if (emerg && rest.snapshotState === "missing_snapshot" && rest.keysRestored === 0) {
        throw new Error("Missing verified Hub snapshot for emergency GitHub handover — refusing empty promotion");
      }
    }

    // 4. Preserve ALL custom DB names/labels across canonical + routed devices
    let mergedMeta = Object.assign({}, canon.dbMeta || {}, rest.restoredDbMeta || {});
    for (const lid of routedLogicalIds) {
      const lDoc = await Node.findOne({ nodeId: lid, ownerId: record.ownerId }).lean().catch(() => null);
      if (lDoc && lDoc.dbMeta) {
        for (const [k, v] of Object.entries(lDoc.dbMeta)) {
          if (v && v.name) mergedMeta[k] = v;
        }
      }
    }

    // 5. 2-Phase Barrier Flush + Atomic Route Cutover INSIDE the barrier (zero dropped/lost concurrent writes!)
    const wfRunId = cm.workflowRunId || ("wf_" + randomHex(4));
    let flushedKeys = 0;
    // P0-4 Durable Route Flip INSIDE the 2-phase barrier: persist MongoDB target FIRST, then flip RAM route!
    const persistAndFlipCanon = async () => {
      const canonUpd = await Node.updateOne(
        { nodeId: canon.nodeId, ownerId: record.ownerId },
        { $set: { "failover.activeTargetNodeId": record.nodeId } }
      );
      assertDbUpdateMatched(canonUpd, "Node:github_canon_route:" + canon.nodeId);
      setNodeFailoverRoute(canon.nodeId, record.nodeId, record.ownerId, "github_active_workflow");
    };
    if (isBridging(canon.nodeId)) {
      const fl = await flushBridgeToTargetNode(canon.nodeId, record.nodeId, record.ownerId, {
        onBeforeDeactivate: persistAndFlipCanon
      });
      flushedKeys += Number(fl.flushedKeys || 0);
    } else {
      await persistAndFlipCanon();
    }
    for (const lid of routedLogicalIds) {
      const reasonTag = emerg ? "github_emergency_backup" : "github_cloud_failover";
      const persistAndFlipRouted = async () => {
        const routedUpd = await Node.updateOne(
          { nodeId: lid, ownerId: record.ownerId },
          { $set: { "failover.activeTargetNodeId": canon.nodeId, "failover.lastFailoverAt": new Date().toISOString(), "failover.lastFailoverReason": reasonTag } }
        );
        assertDbUpdateMatched(routedUpd, "Node:github_routed_route:" + lid);
        setNodeFailoverRoute(lid, canon.nodeId, record.ownerId, reasonTag);
      };
      if (isBridging(lid)) {
        const fl = await flushBridgeToTargetNode(lid, record.nodeId, record.ownerId, {
          onBeforeDeactivate: persistAndFlipRouted
        });
        flushedKeys += Number(fl.flushedKeys || 0);
      } else {
        await persistAndFlipRouted();
      }
    }

    const updatedCloudMeta = Object.assign({}, canon.cloudMeta || {}, cm, {
      provider: "github",
      isCanonical: true,
      activeWorkflowRunId: wfRunId,
      activeRunnerNodeId: record.nodeId,
      startedAt: new Date().toISOString()
    });
    await Node.updateOne(
      { nodeId: canon.nodeId },
      {
        $set: {
          status: "online",
          dbMeta: mergedMeta,
          cloudMeta: updatedCloudMeta,
          "failover.activeTargetNodeId": record.nodeId,
          lastSeenAt: new Date(),
          lastConnectedAt: new Date()
        }
      }
    ).catch(() => {});

    for (const [dbKey, metaObj] of Object.entries(mergedMeta)) {
      syncDatabaseRecord({ ownerId: record.ownerId, nodeId: canon.nodeId, dbIndex: Number(dbKey), name: metaObj.name, desc: metaObj.desc, color: metaObj.color });
    }

    // 7. Update GithubWorkflowRun records
    await GithubWorkflowRun.findOneAndUpdate(
      { $or: [{ workflowRunId: wfRunId }, { runnerNodeId: record.nodeId }] },
      {
        $set: {
          ownerId: record.ownerId,
          canonicalNodeId: canon.nodeId,
          runnerNodeId: record.nodeId,
          githubRunId: String(cm.runId || ""),
          runUrl: String(cm.runUrl || ""),
          repo: String(cm.repo || ""),
          workflow: String(cm.workflow || "GitHub Cloud Runner"),
          slotId: String(cm.slotId || "a"),
          status: "active",
          connectedAt: new Date(),
          plannedEndsAt: cm.endsAt ? new Date(cm.endsAt) : null,
          keysSyncedIn: rest.keysRestored + flushedKeys,
          lastKeysCount: rest.keysRestored + flushedKeys,
          ip: String(cm.ip || "")
        },
        $setOnInsert: { workflowRunId: wfRunId, startedAt: new Date(), reason: emerg ? "emergency_backup" : (rot ? "blue_green_rotation" : "manual") }
      },
      { upsert: true }
    ).catch(() => {});

    // 8. Retire previous runner cleanly
    if (prevRunnerId && prevRunnerId !== record.nodeId) {
      await GithubWorkflowRun.updateMany(
        { ownerId: record.ownerId, runnerNodeId: prevRunnerId, status: { $in: ["active", "rotating", "dispatching"] } },
        { $set: { status: "retired", endedAt: new Date(), keysSyncedOut: syncedOutKeys } }
      ).catch(() => {});

      const oldRec = activeNodes.get(prevRunnerId);
      if (oldRec && oldRec.ws && oldRec.ws.readyState === 1) {
        // v10.8 (round 010): retire frame goes through the shared
        // agent control-frame sender (readyState check, never throws,
        // controlFramesSent/controlBytesOut telemetry). The
        // intentionalDisconnect flag is still only set when the old
        // runner socket is actually live.
        oldRec.intentionalDisconnect = true;
        sendAgentControlFrame(oldRec, { type: "control", action: "github_retire" });
      }
      setTimeout(() => {
        Node.updateOne({ nodeId: prevRunnerId, isEphemeralSlot: true }, { $set: { revoked: true, status: "offline", "cloudMeta.retiredByBlueGreen": true } }).catch(() => {});
      }, 3000).unref();
    }

    // 8b. v10.1 stale workflow run hygiene: run docs left in
    // active/running/dispatching for a concrete nd_ghr_* runner that is
    // no longer live (and is not the runner just promoted) are orphaned
    // pointers from a dead runner; end them so they cannot wedge later
    // attach/launch checks or show as a second active run. Dispatching
    // docs without a concrete runnerNodeId (launch still in flight) and
    // termination_pending docs (isolation not yet proven) are untouched,
    // so an active Blue-Green handover is never disturbed: its retiring
    // runner is still live (excluded below) or already termination_pending.
    const liveRunnerIds = [];
    for (const rec of activeNodes.values()) {
      if (rec && String(rec.ownerId) === oId && String(rec.nodeId || "").startsWith("nd_ghr_") && rec.ws && rec.ws.readyState === 1) {
        liveRunnerIds.push(rec.nodeId);
      }
    }
    await GithubWorkflowRun.updateMany(
      {
        ownerId: record.ownerId,
        runnerNodeId: { $regex: /^nd_ghr_/, $nin: liveRunnerIds.concat(record.nodeId) },
        status: { $in: ["active", "running", "dispatching"] }
      },
      { $set: { status: "ended", endedAt: new Date() } }
    ).catch(() => {});
    // Older duplicate live runners (not promoted, not part of a Blue-Green
    // rotation or emergency backup): retire only their run docs so exactly
    // one active run remains. Their Node docs and sockets stay untouched,
    // so a duplicate can still be selected later if the promoted runner
    // dies (onGithubNodeOnline upserts its run doc back to active).
    if (!rot && !emerg) {
      const duplicateLiveIds = liveRunnerIds.filter((id) => id !== record.nodeId);
      if (duplicateLiveIds.length) {
        await GithubWorkflowRun.updateMany(
          { ownerId: record.ownerId, runnerNodeId: { $in: duplicateLiveIds }, status: { $in: ["active", "running"] } },
          { $set: { status: "retired", endedAt: new Date() } }
        ).catch(() => {});
      }
    }

    broadcastToOwner(oId, "node_status", { nodeId: canon.nodeId, status: "online" });
    broadcastToOwner(oId, "failover_event", {
      mode: emerg ? "github_backup_live" : (prevRunnerId ? "blue_green_complete" : "github_workflow_live"),
      logicalNodeId: canon.nodeId,
      targetNodeId: canon.nodeId,
      targetNodeName: canon.nodeName,
      workflowRunId: wfRunId,
      keysRestored: rest.keysRestored + flushedKeys,
      message: "GitHub workflow " + wfRunId + " is LIVE (" + (rest.keysRestored + flushedKeys) + " keys synced, zero dropped connections)!"
    });
    return { ok: true, aborted: false, workflowRunId: wfRunId, keysRestored: rest.keysRestored + flushedKeys };
  } catch (err) {
    console.warn("[GitHubOrchestrator] Handover aborted safely (old runner kept alive):", err.message);
    for (const bid of activatedBridgesThisCall) {
      try { if (isBridging(bid)) deactivateBridge(bid); } catch {}
    }
    if (fencedPrevRunnerId && activeNodes.has(fencedPrevRunnerId)) {
      const unfenceEp = fencedPrevEpoch + 1;
      sendToNode(fencedPrevRunnerId, record.ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: unfenceEp, fenced: false }, 4000).catch(() => {});
      Node.updateOne(
        { nodeId: fencedPrevRunnerId, ownerId: record.ownerId },
        { $set: { "failover.epoch": unfenceEp, "failover.writeFenced": false } }
      ).catch(() => {});
    }
    await GithubWorkflowRun.updateMany(
      { ownerId: record.ownerId, runnerNodeId: record.nodeId },
      { $set: { status: "failed", endedAt: new Date() } }
    ).catch(() => {});
    recordAuditLog({
      ownerId: record.ownerId, nodeId: record.nodeId, category: "DEVICE",
      action: "github_handover_aborted", level: "error", actor: "hub_orchestrator",
      message: "Aborted unsafe GitHub runner cutover (previous runner retained): " + err.message
    });
    return {
      ok: false,
      aborted: true,
      statusCode: (err && err.statusCode) || 500,
      code: (err && err.code) || "GITHUB_HANDOVER_ABORTED",
      error: err && err.message ? err.message : String(err)
    };
  } finally {
    ghHandoverInProgress.delete(record.nodeId);
  }
}

// Called by failover.js when an ephemeral GitHub runner unexpectedly disconnects
async function handleGithubRunnerOffline(record, runnerDoc, reason) {
  if (!record || !record.ownerId) return;
  const oId = String(record.ownerId);
  const now = new Date();
  const keysCount = Number((record.lastRedis && record.lastRedis.totalKeys) || 0);

  // v3.9 P0: Transport disconnect does NOT prove workflow termination! Mark `disconnected` with terminationConfirmed:false.
  await GithubWorkflowRun.updateMany(
    { ownerId: record.ownerId, runnerNodeId: record.nodeId, status: { $in: ["active", "rotating", "dispatching", "running"] } },
    { $set: { status: "disconnected", disconnectedAt: now, terminationConfirmed: false, lastKeysCount: keysCount } }
  ).catch(() => {});
  // Do NOT set revoked:true here — isEphemeralSlot already hides it from UI, and keeping revoked:false lets the runner reconnect cleanly after Hub restarts or network blips!
  await Node.updateOne({ nodeId: record.nodeId, isEphemeralSlot: true }, { $set: { status: "offline" } }).catch(() => {});

  const canon = await Node.findOne({ ownerId: record.ownerId, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false }).lean().catch(() => null);
  if (!canon) return;

  const curRoute = getNodeFailoverRoute(canon.nodeId);
  if (curRoute && curRoute.targetNodeId === record.nodeId) {
    setNodeFailoverRoute(canon.nodeId, null, oId);
    await Node.updateOne({ nodeId: canon.nodeId }, { $set: { status: "offline", "failover.activeTargetNodeId": null, "cloudMeta.activeRunnerNodeId": null } }).catch(() => {});
    broadcastToOwner(oId, "node_status", { nodeId: canon.nodeId, status: "offline" });

    const user = await User.findById(oId).lean().catch(() => null);
    const gh = user && user.githubIntegration;
    if (gh && gh.connected && (gh.autoRotate || gh.useAsBackup) && !pendingBlueGreenRotations.has(oId)) {
      const bridgeUri = gh.bridgeEnabled ? gh.bridgeMongoUriEnc : null;
      const bridgePol = gh.bridgeEnabled ? (gh.bridgePolicy || "persistent_mongodb") : "memory_only";
      try {
        await activateBridge({ logicalNodeId: canon.nodeId, ownerId: oId, encryptedUri: bridgeUri, policy: bridgePol, reason: "github_unexpected_drop", seedFromSnapshot: true });
        for (const lid of listLogicalNodesRoutedTo(canon.nodeId, oId)) {
          await activateBridge({ logicalNodeId: lid, ownerId: oId, encryptedUri: bridgeUri, policy: bridgePol, reason: "github_unexpected_drop", seedFromSnapshot: true });
        }
      } catch (brErr) {
        recordAuditLog({ ownerId: record.ownerId, nodeId: canon.nodeId, category: "DEVICE", action: "bridge_activate_failed", level: "error", actor: "hub_auto_recover", message: "Bridge activation failed on unexpected drop (policy=" + bridgePol + "): " + brErr.message });
      }
      pendingBlueGreenRotations.set(oId, { retiringNodeId: record.nodeId, canonicalNodeId: canon.nodeId, startedAt: Date.now() });
      await dispatchGithubRunnerForUser({
        userId: oId,
        targetLogicalNodeId: canon.nodeId,
        reason: "auto_recover_after_" + (reason || "drop"),
        actor: "hub_auto_recover"
      }).catch((e) => {
        pendingBlueGreenRotations.delete(oId);
        if (isBridging(canon.nodeId)) deactivateBridge(canon.nodeId);
        for (const lid of listLogicalNodesRoutedTo(canon.nodeId, oId)) {
          if (isBridging(lid)) deactivateBridge(lid);
        }
        recordAuditLog({ ownerId: record.ownerId, nodeId: canon.nodeId, category: "DEVICE", action: "github_recover_failed", level: "error", actor: "hub_auto_recover", message: "Auto-recover GitHub workflow failed: " + e.message });
      });
    }
  }
}

// Called by failover.js when Termux/Render dies and NO standby node is online!
async function triggerEmergencyGithubBackup(logicalNodeId, ownerId, reason) {
  const oId = String(ownerId);
  const user = await User.findById(oId).lean();
  const gh = user && user.githubIntegration;
  if (!gh || !gh.connected || !gh.useAsBackup || gh.paused) return false;

  const canon = await ensureCanonicalGithubNode(ownerId);
  const liveGh = getActiveNodeForOwner(canon.nodeId, ownerId);
  if (liveGh && liveGh.ws && liveGh.ws.readyState === 1) {
    const pingOut = await sendToNode(liveGh.nodeId, ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "GH_EMERGENCY_VERIFY" }, 5000);
    if (!pingOut || pingOut.result !== "PONG") throw new Error("Live GitHub Cloud runner failed PING verification");
    const rest = await restoreSnapshotToTarget(logicalNodeId, liveGh.nodeId, ownerId, { strict: true, cleanTargetDb: false });
    if (rest.snapshotState === "missing_snapshot") throw new Error("Missing verified Hub snapshot — refusing unsafe emergency GitHub promotion");
    await Node.updateOne(
      { nodeId: logicalNodeId, ownerId },
      { $set: { "failover.activeTargetNodeId": canon.nodeId, "failover.writeFenced": true, "failover.lastFailoverAt": new Date().toISOString(), "failover.lastFailoverReason": "github_emergency_backup" }, $inc: { "failover.epoch": 1 } }
    );
    setNodeFailoverRoute(logicalNodeId, canon.nodeId, ownerId, "github_emergency_backup");
    broadcastToOwner(oId, "failover_event", { mode: "github_backup_live", logicalNodeId, targetNodeId: canon.nodeId, targetNodeName: canon.nodeName, keysRestored: rest.keysRestored, message: "Routed immediately to live GitHub Cloud (" + rest.keysRestored + " keys restored)!" });
    return true;
  }

  const bridgeUri = gh.bridgeEnabled ? gh.bridgeMongoUriEnc : null;
  const bridgePol = gh.bridgeEnabled ? (gh.bridgePolicy || "persistent_mongodb") : "memory_only";
  await activateBridge({
    logicalNodeId,
    ownerId: oId,
    encryptedUri: bridgeUri,
    policy: bridgePol,
    reason: "emergency_backup_boot (" + (reason || "offline") + ")",
    seedFromSnapshot: true
  });

  pendingEmergencyBackups.set(oId, { logicalNodeId, startedAt: Date.now() });
  await dispatchGithubRunnerForUser({
    userId: oId,
    targetLogicalNodeId: logicalNodeId,
    reason: "emergency_backup_for_" + logicalNodeId,
    actor: "hub_emergency_backup"
  });
  return true;
}

function attachGithubRoutes(app, deps) {
  const { requireAuth, safeError, getBaseUrl, extractClientIp } = deps;

  app.get("/api/github/status", requireAuth, async (req, res) => {
    try {
      // v10.1: idempotent auto-attach before building the response, so
      // status agrees with /api/nodes after a Hub restart. This only
      // attaches an ALREADY-live nd_ghr_* runner when the canonical node
      // is offline/bridging; it never launches a workflow or rotates.
      await autoAttachLiveGithubRunnerIfNeeded(req.user._id).catch(() => {});
      const canonDoc = await Node.findOne({ ownerId: req.user._id, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false })
        .select("nodeId status cloudMeta.activeRunnerNodeId").lean().catch(() => null);
      const canonLiveRec = canonDoc ? getActiveNodeForOwner(canonDoc.nodeId, req.user._id) : null;
      const runnerAttached = Boolean(canonLiveRec && canonLiveRec.ws && canonLiveRec.ws.readyState === 1);
      const u = await User.findById(req.user._id).lean();
      const gh = (u && u.githubIntegration) || {};
      const ga = (u && u.githubAuth) || {};
      const oauthConfigured = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
      const oKey = String(req.user._id);
      const pinnedAgentVersion = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.7").replace(/[^0-9a-zA-Z.-]/g, "");
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const [activeCredsCount, dlqCount, bridgePendingOps, dailyRunsUsed] = await Promise.all([
        CloudCredential.countDocuments({ ownerId: req.user._id, provider: "github", status: "active" }).catch(() => 0),
        BridgeDeadLetter.countDocuments({ ownerId: oKey }).catch(() => 0),
        BridgeOpLog.countDocuments({ ownerId: oKey, state: { $in: ["pending", "replaying", "failed"] } }).catch(() => 0),
        GithubWorkflowRun.countDocuments({ ownerId: req.user._id, createdAt: { $gte: since24h } }).catch(() => 0)
      ]);
      const backoffUntil = ghRateLimitUntil.get(oKey) || 0;
      res.json({
        ok: true,
        // v10.1 additive runner attach metadata (existing keys unchanged)
        runnerAttached,
        canonicalOnline: runnerAttached,
        canonicalStatus: canonDoc ? (runnerAttached ? "online" : (canonDoc.status || "offline")) : "offline",
        canonicalNodeId: canonDoc ? canonDoc.nodeId : null,
        activeRunnerNodeId: runnerAttached ? canonLiveRec.nodeId : ((canonDoc && canonDoc.cloudMeta && canonDoc.cloudMeta.activeRunnerNodeId) || null),
        oauthConfigured,
        callbackUrl: getBaseUrl(req) + "/api/github/oauth/callback",
        latestTemplateVersion: WORKFLOW_TEMPLATE_VERSION,
        pinnedAgentVersion,
        profiles: WORKFLOW_PROFILES.map((p) => ({ id: p.id, label: p.label })),
        githubAuth: {
          connected: Boolean(ga.connected),
          githubId: ga.githubId || "",
          username: ga.username || "",
          email: ga.email || "",
          avatarUrl: ga.avatarUrl || ""
        },
        github: {
          connected: Boolean(gh.connected),
          authConnected: Boolean(ga.connected || gh.authConnected || gh.connected),
          workflowAuthorized: Boolean(gh.connected && gh.tokenEnc),
          signedInUsername: ga.username || gh.username || "",
          oauthScopes: gh.oauthScopes || "",
          disclaimerAcceptedAt: gh.disclaimerAcceptedAt || null,
          authMethod: gh.authMethod || "",
          username: gh.username || ga.username || "",
          repoOwner: gh.repoOwner || gh.username || "",
          repoName: gh.repoName || "redrelay-cloud-runner",
          useAsBackup: Boolean(gh.useAsBackup),
          autoRotate: gh.autoRotate !== false,
          paused: Boolean(gh.paused),
          backupOnlyMode: gh.backupOnlyMode !== false,
          autoStopOnPrimaryReturn: gh.autoStopOnPrimaryReturn !== false,
          dailyRunLimit: Math.max(1, Math.min(12, Number(gh.dailyRunLimit || 3))),
          dailyRunsUsed: Number(dailyRunsUsed || 0),
          maxBackupWindowMin: Math.max(15, Math.min(180, Number(gh.maxBackupWindowMin || 60))),
          runnerTarget: gh.runnerTarget === "self-hosted" ? "self-hosted" : "ubuntu-latest",
          scheduledWindows: normalizeScheduledWindows(gh.scheduledWindows),
          preferredProfile: gh.preferredProfile || "auto",
          runnerMemoryOverride: gh.runnerMemoryOverride || "",
          rotationLeadSec: Number(gh.rotationLeadSec || 180),
          alertOnFailure: gh.alertOnFailure !== false,
          autoCleanupFailedRuns: Boolean(gh.autoCleanupFailedRuns),
          minRuntimeMin: Number(gh.minRuntimeMin || 45),
          maxRuntimeMin: Number(gh.maxRuntimeMin || 240),
          bridgeEnabled: Boolean(gh.bridgeEnabled),
          hasBridgeMongoUri: Boolean(gh.bridgeMongoUriEnc),
          bridgeMongoHint: gh.bridgeMongoHint || "",
          activeSlot: gh.activeSlot || "a",
          workflowTemplateVersion: Number(gh.workflowTemplateVersion || 0),
          workflowTemplatePkgVersion: String(gh.workflowTemplatePkgVersion || ""),
          rotationCount: Number(gh.rotationCount || 0),
          lastLaunchedAt: gh.lastLaunchedAt || null,
          rateLimitBackoffUntil: backoffUntil > Date.now() ? new Date(backoffUntil).toISOString() : null,
          pendingRotation: pendingBlueGreenRotations.has(oKey),
          pendingEmergency: pendingEmergencyBackups.has(oKey),
          activeCredsCount,
          dlqCount,
          bridgePendingOps
        }
      });
    } catch (err) { safeError(res, err); }
  });

  function appendSetCookieHeader(res, cookieStr) {
    const prev = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : null;
    if (!prev) res.setHeader("Set-Cookie", cookieStr);
    else if (Array.isArray(prev)) res.setHeader("Set-Cookie", prev.concat(cookieStr));
    else res.setHeader("Set-Cookie", [prev, cookieStr]);
  }

  function makeOAuthStateCookie(req, payloadObj) {
    // HMAC-signed + expiring: mode/intent/next/disclaimerAccepted cannot
    // be tampered with client-side.
    const raw = signStatePayload(Object.assign({}, payloadObj, { exp: Date.now() + 10 * 60 * 1000 }));
    const secure = process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
    const cParts = [OAUTH_STATE_COOKIE + "=" + raw, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"];
    if (secure) cParts.push("Secure");
    return cParts.join("; ");
  }

  function parseOAuthStateCookie(rawCookie) {
    if (!rawCookie) return null;
    const decoded = verifyStatePayload(String(rawCookie));
    if (decoded && typeof decoded.nonce === "string" && Number(decoded.exp || 0) > Date.now()) return decoded;
    return null;
  }

  function sanitizeAuthRedirect(raw) {
    if (typeof deps.sanitizeNextPath === "function") return deps.sanitizeNextPath(raw);
    const t = String(raw || "").trim();
    return (t.startsWith("/") && !t.startsWith("//")) ? t : "/console";
  }

  async function generateUniqueGhUsername(ghLogin) {
    let base = String(ghLogin || "user").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 18);
    if (base.length < 3) base = ("gh_" + base + "user").slice(0, 12);
    let candidate = base;
    for (let i = 0; i < 10; i++) {
      const exists = await User.findOne({ username: candidate }).select("_id").lean();
      if (!exists) return candidate;
      candidate = base.slice(0, 17) + "_" + randomHex(2);
    }
    return "gh_" + randomHex(4);
  }

  // Minimal-scope GitHub Sign-In / Sign-Up (read:user + user:email ONLY — zero repo/workflow access!)
  app.get("/api/auth/github/start", (req, res) => {
    const intent = String(req.query.intent || "login").toLowerCase() === "signup" ? "signup" : "login";
    const fallbackPage = "/" + intent;
    const safeNext = sanitizeAuthRedirect(req.query.next || "/console");
    if (typeof deps.hitRateLimit === "function" && deps.hitRateLimit("gh_auth:" + extractClientIp(req), 25, 10 * 60 * 1000)) {
      return res.redirect(fallbackPage + "?gh_err=rate_limited");
    }
    const clientId = String(process.env.GITHUB_CLIENT_ID || "").trim();
    if (!clientId || !process.env.GITHUB_CLIENT_SECRET) {
      if (req.query.format === "json") {
        return res.status(400).json({ ok: false, error: "GitHub OAuth is not configured on Central Hub (set GITHUB_CLIENT_ID & GITHUB_CLIENT_SECRET)." });
      }
      return res.redirect(fallbackPage + "?gh_err=oauth_not_configured");
    }
    const nonce = randomHex(16);
    const statePayload = { nonce, mode: "auth", intent, next: safeNext };
    appendSetCookieHeader(res, makeOAuthStateCookie(req, statePayload));
    const cb = getBaseUrl(req) + "/api/github/oauth/callback";
    const authUrl = "https://github.com/login/oauth/authorize?client_id=" + encodeURIComponent(clientId) +
      "&redirect_uri=" + encodeURIComponent(cb) +
      "&scope=" + encodeURIComponent("read:user user:email") +
      "&state=" + encodeURIComponent(nonce);
    if (req.query.format === "json") return res.json({ ok: true, authorizeUrl: authUrl });
    res.redirect(authUrl);
  });

  // Workflow Runner OAuth (requests repo + workflow permissions after user accepts risk disclaimer)
  app.get("/api/github/oauth/start", requireAuth, (req, res) => {
    const clientId = String(process.env.GITHUB_CLIENT_ID || "").trim();
    if (!clientId || !process.env.GITHUB_CLIENT_SECRET) {
      return res.status(400).json({ ok: false, error: "GITHUB_CLIENT_ID & GITHUB_CLIENT_SECRET are not set on Central Hub. Set them in Render Env or use PAT connection." });
    }
    const switchAccount = req.query.switchAccount === "1" || req.query.switchAccount === "true";
    const disclaimerAccepted = req.query.disclaimerAccepted === "1" || req.query.disclaimerAccepted === "true";
    if (!disclaimerAccepted) {
      return res.status(400).json({ ok: false, error: "Risk disclaimer must be accepted before authorizing GitHub Workflows." });
    }
    const nonce = randomHex(16);
    const statePayload = { nonce, mode: "workflow", next: "/console?tab=github", switchAccount, disclaimerAccepted };
    appendSetCookieHeader(res, makeOAuthStateCookie(req, statePayload));
    const cb = getBaseUrl(req) + "/api/github/oauth/callback";
    let authUrl = "https://github.com/login/oauth/authorize?client_id=" + encodeURIComponent(clientId) +
      "&redirect_uri=" + encodeURIComponent(cb) +
      "&scope=" + encodeURIComponent("repo workflow read:user") +
      "&state=" + encodeURIComponent(nonce);
    if (switchAccount) authUrl += "&prompt=select_account";
    res.json({ ok: true, authorizeUrl: authUrl });
  });

  app.get("/api/github/oauth/callback", async (req, res) => {
    const cookies = parseCookies(req);
    const stateObj = parseOAuthStateCookie(cookies[OAUTH_STATE_COOKIE]);
    const isAuthMode = Boolean(stateObj && stateObj.mode === "auth");
    const authFallback = "/" + (stateObj && stateObj.intent === "signup" ? "signup" : "login");
    const clearCookieStr = OAUTH_STATE_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";

    try {
      if (req.query.error) {
        appendSetCookieHeader(res, clearCookieStr);
        const errCode = String(req.query.error).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || "oauth_cancelled";
        return res.redirect(isAuthMode ? (authFallback + "?gh_err=" + errCode) : ("/console?tab=github&gh_err=" + errCode));
      }

      const code = String(req.query.code || "").trim();
      const state = String(req.query.state || "").trim();
      if (!code || !state || !stateObj || !stateObj.nonce || !safeEqual(stateObj.nonce, state)) {
        appendSetCookieHeader(res, clearCookieStr);
        return res.redirect(isAuthMode ? (authFallback + "?gh_err=invalid_oauth_state") : ("/console?tab=github&gh_err=invalid_oauth_state"));
      }

      const tokRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { "Accept": "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: process.env.GITHUB_CLIENT_ID,
          client_secret: process.env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: getBaseUrl(req) + "/api/github/oauth/callback"
        }),
        signal: AbortSignal.timeout(12000)
      });
      const tokData = await tokRes.json();
      if (!tokData || !tokData.access_token) {
        appendSetCookieHeader(res, clearCookieStr);
        return res.redirect(isAuthMode ? (authFallback + "?gh_err=oauth_exchange_failed") : ("/console?tab=github&gh_err=oauth_exchange_failed"));
      }

      const me = await ghApi(tokData.access_token, "/user");
      const ghId = String((me.data && me.data.id) || "").trim();
      const ghLogin = String((me.data && me.data.login) || "").trim();
      const ghAvatar = String((me.data && me.data.avatar_url) || "").trim();
      const ghName = String((me.data && me.data.name) || "").trim();
      const grantedScopes = String(tokData.scope || "").trim();
      const ip = extractClientIp(req);

      if (!ghId || !ghLogin) {
        appendSetCookieHeader(res, clearCookieStr);
        return res.redirect(isAuthMode ? (authFallback + "?gh_err=profile_fetch_failed") : ("/console?tab=github&gh_err=profile_fetch_failed"));
      }

      // ==================== MODE A: GITHUB LOGIN / SIGNUP (MINIMAL SCOPE) ====================
      if (isAuthMode) {
        let verifiedEmails = [];
        try {
          const emRes = await ghApi(tokData.access_token, "/user/emails");
          if (Array.isArray(emRes.data)) {
            const sorted = emRes.data
              .filter((e) => e && e.verified && typeof e.email === "string" && e.email.includes("@"))
              .sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
            verifiedEmails = sorted.map((e) => e.email.trim().toLowerCase());
          }
        } catch {}
        // Only VERIFIED emails may become the account email: the public
        // profile email is unverified and squatting it would block the
        // real owner and route reset OTPs to them.
        const primaryEmail = verifiedEmails[0] || (ghLogin.toLowerCase().replace(/[^a-z0-9._-]/g, "") + "+" + ghId + "@users.noreply.github.com");

        // 100% DB Sync Lookup: 1) githubAuth.githubId -> 2) githubIntegration.accountId -> 3) verified email -> 4) linked workflow username
        let user = await User.findOne({ "githubAuth.githubId": ghId });
        if (!user) user = await User.findOne({ "githubIntegration.accountId": ghId });
        if (!user && verifiedEmails.length) user = await User.findOne({ email: { $in: verifiedEmails } });
        if (!user) {
          // Username-only fallback is safe only when no accountId is stored
          // yet: GitHub usernames are renamed/reused, so a stored accountId
          // that differs from the current ghId must never match.
          const byUsername = await User.findOne({
            "githubIntegration.connected": true,
            "githubIntegration.username": new RegExp("^" + ghLogin.replace(/[^a-zA-Z0-9_-]/g, "") + "$", "i")
          });
          const storedId = byUsername && byUsername.githubIntegration ? String(byUsername.githubIntegration.accountId || "") : "";
          const storedAuthId = byUsername && byUsername.githubAuth ? String(byUsername.githubAuth.githubId || "") : "";
          if (byUsername && (!storedId || storedId === ghId) && (!storedAuthId || storedAuthId === ghId)) user = byUsername;
        }
        if (user && user.suspended) {
          appendSetCookieHeader(res, clearCookieStr);
          return res.redirect(authFallback + "?gh_err=account_suspended");
        }

        const now = new Date();
        let isNewUser = false;
        if (!user) {
          isNewUser = true;
          const uniqueUsername = await generateUniqueGhUsername(ghLogin);
          const { salt, hash } = await hashPasswordAsync(randomHex(24));
          user = await User.create({
            username: uniqueUsername,
            email: primaryEmail,
            passwordSalt: salt,
            passwordHash: hash,
            loginCount: 1,
            lastLoginAt: now,
            lastLoginIp: ip,
            passwordUpdatedAt: now,
            githubAuth: {
              connected: true,
              githubId: ghId,
              username: ghLogin,
              email: primaryEmail,
              avatarUrl: ghAvatar,
              connectedAt: now,
              lastLoginAt: now
            },
            githubIntegration: {
              connected: false,
              authConnected: true,
              workflowAuthorized: false,
              oauthScopes: grantedScopes || "read:user,user:email",
              disclaimerAcceptedAt: null,
              authMethod: "",
              username: ghLogin,
              accountId: ghId,
              tokenEnc: null,
              repoOwner: ghLogin,
              repoName: "redrelay-cloud-runner",
              useAsBackup: false,
              autoRotate: true,
              minRuntimeMin: 45,
              maxRuntimeMin: 240,
              bridgeEnabled: false,
              bridgePolicy: "persistent_mongodb",
              bridgeMongoUriEnc: null,
              bridgeMongoHint: "",
              activeSlot: "a",
              activeNodeId: null,
              activeRunId: null,
              workflowTemplateVersion: 0,
              workflowTemplatePkgVersion: "",
              rotationCount: 0,
              lastLaunchedAt: null,
              paused: false,
              preferredProfile: "auto",
              runnerMemoryOverride: "",
              rotationLeadSec: 180,
              alertOnFailure: true,
              autoCleanupFailedRuns: false
            },
            profileMeta: { displayName: ghName || ghLogin }
          });
        } else {
          const curGh = (user.githubIntegration && typeof user.githubIntegration === "object") ? user.githubIntegration : {};
          const setPatch = {
            lastLoginAt: now,
            lastLoginIp: ip,
            "githubAuth.connected": true,
            "githubAuth.githubId": ghId,
            "githubAuth.username": ghLogin,
            "githubAuth.email": primaryEmail,
            "githubAuth.avatarUrl": ghAvatar,
            "githubAuth.lastLoginAt": now
          };
          if (!user.githubAuth || !user.githubAuth.connectedAt) setPatch["githubAuth.connectedAt"] = now;
          // Preserve existing workflow token if already authorized; otherwise sync GitHub identity for Workflows tab
          if (!curGh.connected || !curGh.tokenEnc) {
            setPatch["githubIntegration.authConnected"] = true;
            setPatch["githubIntegration.username"] = ghLogin;
            setPatch["githubIntegration.accountId"] = ghId;
            if (!curGh.repoOwner) setPatch["githubIntegration.repoOwner"] = ghLogin;
          }
          await User.updateOne({ _id: user._id }, { $inc: { loginCount: 1 }, $set: setPatch });
        }

        const rawTok = randomHex(32);
        const ttlMs = Number(deps.SESSION_TTL_MS || (7 * 24 * 60 * 60 * 1000));
        await Session.create({
          tokenHash: hmacTokenHash(rawTok),
          userId: user._id,
          ip,
          userAgent: String(req.headers["user-agent"] || "Browser").slice(0, 120),
          status: "active",
          lastActiveAt: now,
          expiresAt: new Date(Date.now() + ttlMs)
        });

        const secure = process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
        const sidParts = ["rr_sid=" + encodeURIComponent(rawTok), "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=" + Math.floor(ttlMs / 1000)];
        if (secure) sidParts.push("Secure");
        appendSetCookieHeader(res, clearCookieStr);
        appendSetCookieHeader(res, sidParts.join("; "));

        recordAuditLog({
          ownerId: user._id,
          category: "AUTH",
          action: isNewUser ? "github_auth_signup" : "github_auth_login",
          level: "info",
          actor: user.username,
          ip,
          message: (isNewUser ? "Created account via GitHub @" : "Signed in via GitHub @") + ghLogin
        });
        if (isNewUser) {
          sendAdminOpsAlert({ code: "USER_SIGNUP", severity: "info", title: "New RedRelay Account (GitHub)", actor: user.username, message: "New user signed up via GitHub OAuth (@" + ghLogin + ").", fields: { Method: "GitHub OAuth", GitHub: "@" + ghLogin, IP: ip }, tab: "logs" }).catch(() => {});
          sendAdminEmailAlert({ code: "USER_SIGNUP", severity: "info", title: "New RedRelay Account (GitHub)", actor: user.username, message: "New user signed up via GitHub OAuth (@" + ghLogin + ").", fields: { Method: "GitHub OAuth", GitHub: "@" + ghLogin, IP: ip }, tab: "logs" }).catch(() => {});
        }
        return res.redirect(sanitizeAuthRedirect(stateObj.next || "/console"));
      }

      // ==================== MODE B: WORKFLOW RUNNER OAUTH (REPO + WORKFLOW) ====================
      appendSetCookieHeader(res, clearCookieStr);
      if (!stateObj.disclaimerAccepted) return res.redirect("/console?tab=github&gh_err=disclaimer_required");
      const sess = await deps.resolveSessionUser(req);
      if (!sess || !sess.user) return res.redirect("/login?next=" + encodeURIComponent("/console?tab=github"));

      const dupGh = await User.findOne({ _id: { $ne: sess.user._id }, $or: [{ "githubAuth.githubId": ghId }, { "githubIntegration.accountId": ghId }] }).select("_id").lean();
      if (dupGh) return res.redirect("/console?tab=github&gh_err=github_already_linked");
      const now = new Date();
      const setPatch = {
        "githubIntegration.connected": true,
        "githubIntegration.authConnected": true,
        "githubIntegration.workflowAuthorized": true,
        "githubIntegration.authMethod": "oauth",
        "githubIntegration.username": ghLogin,
        "githubIntegration.accountId": ghId,
        "githubIntegration.repoOwner": ghLogin,
        "githubIntegration.tokenEnc": encryptSecret(tokData.access_token, "github-token"),
        "githubIntegration.oauthScopes": grantedScopes || "repo,workflow,read:user",
        "githubIntegration.disclaimerAcceptedAt": now
      };
      // Sync githubAuth if this email-registered user had no githubAuth linked yet
      const curAuth = (sess.user.githubAuth && typeof sess.user.githubAuth === "object") ? sess.user.githubAuth : {};
      if (!curAuth.githubId) {
        setPatch["githubAuth.connected"] = true;
        setPatch["githubAuth.githubId"] = ghId;
        setPatch["githubAuth.username"] = ghLogin;
        setPatch["githubAuth.avatarUrl"] = ghAvatar;
        setPatch["githubAuth.connectedAt"] = now;
        setPatch["githubAuth.lastLoginAt"] = now;
      }

      await User.updateOne({ _id: sess.user._id }, { $set: setPatch });
      recordAuditLog({ ownerId: sess.user._id, category: "AUTH", action: "github_oauth_connected", level: "info", actor: sess.user.username, ip, message: "Authorized GitHub Workflows for @" + ghLogin + " via OAuth" });
      res.redirect("/console?tab=github&gh=connected");
    } catch {
      appendSetCookieHeader(res, clearCookieStr);
      res.redirect(isAuthMode ? (authFallback + "?gh_err=callback_failed") : ("/console?tab=github&gh_err=callback_failed"));
    }
  });

  app.post("/api/github/connect-pat", requireAuth, async (req, res) => {
    try {
      const token = String(req.body.token || "").trim();
      if (!token || token.length < 20) return res.status(400).json({ ok: false, error: "Valid GitHub Personal Access Token (repo + workflow scope) required" });
      const me = await ghApi(token, "/user");
      const now = new Date();
      const ghId = String(me.data.id || "");
      if (ghId) {
        const dupGh = await User.findOne({ _id: { $ne: req.user._id }, $or: [{ "githubAuth.githubId": ghId }, { "githubIntegration.accountId": ghId }] }).select("_id").lean();
        if (dupGh) return res.status(409).json({ ok: false, error: "This GitHub account is already linked to another RedRelay account." });
      }
      const setPatch = {
        "githubIntegration.connected": true,
        "githubIntegration.authConnected": true,
        "githubIntegration.workflowAuthorized": true,
        "githubIntegration.authMethod": "pat",
        "githubIntegration.username": me.data.login,
        "githubIntegration.accountId": ghId,
        "githubIntegration.repoOwner": me.data.login,
        "githubIntegration.tokenEnc": encryptSecret(token, "github-token"),
        "githubIntegration.disclaimerAcceptedAt": now
      };
      const curAuth = (req.user.githubAuth && typeof req.user.githubAuth === "object") ? req.user.githubAuth : {};
      if (!curAuth.githubId && ghId) {
        setPatch["githubAuth.connected"] = true;
        setPatch["githubAuth.githubId"] = ghId;
        setPatch["githubAuth.username"] = me.data.login;
        setPatch["githubAuth.avatarUrl"] = String(me.data.avatar_url || "");
        setPatch["githubAuth.connectedAt"] = now;
      }
      await User.updateOne({ _id: req.user._id }, { $set: setPatch });
      recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "github_pat_connected", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Connected GitHub account @" + me.data.login + " via PAT" });
      res.json({ ok: true, username: me.data.login });
    } catch (err) { safeError(res, err, "GitHub PAT verification failed"); }
  });

  app.post("/api/github/disconnect", requireAuth, async (req, res) => {
    try {
      await User.updateOne(
        { _id: req.user._id },
        {
          $set: {
            "githubIntegration.connected": false,
            "githubIntegration.workflowAuthorized": false,
            "githubIntegration.tokenEnc": null,
            "githubIntegration.useAsBackup": false
          }
        }
      );
      recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "github_disconnected", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Disconnected GitHub workflow integration" });
      res.json({ ok: true });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/github/settings", requireAuth, async (req, res) => {
    try {
      const patch = {};
      const currentUser = await User.findById(req.user._id).lean();
      const currentGh = (currentUser && currentUser.githubIntegration) || {};
      const authenticatedUsername = currentGh.username || (currentUser && currentUser.githubAuth && currentUser.githubAuth.username) || "";
      if ((typeof req.body.repoName === "string" || typeof req.body.repoOwner === "string") && !authenticatedUsername && !(typeof req.body.repoOwner === "string" && req.body.repoOwner.trim())) {
        // Not connected yet: no owner to enforce/collide against. Validate
        // the name only; repoOwner is set from the login on connect.
        const nameCheck = sanitizeGithubRepoName(typeof req.body.repoName === "string" ? req.body.repoName : (currentGh.repoName || "redrelay-cloud-runner"));
        if (!nameCheck.ok) return res.status(400).json({ ok: false, error: nameCheck.error });
        patch["githubIntegration.repoName"] = nameCheck.value;
        if (String(currentGh.repoName || "redrelay-cloud-runner").toLowerCase() !== nameCheck.value.toLowerCase()) {
          patch["githubIntegration.workflowTemplateVersion"] = 0;
          patch["githubIntegration.workflowTemplatePkgVersion"] = "";
        }
      } else if (typeof req.body.repoName === "string" || typeof req.body.repoOwner === "string") {
        const target = validateGithubRepoTarget({
          owner: typeof req.body.repoOwner === "string" && req.body.repoOwner.trim()
            ? req.body.repoOwner
            : (currentGh.repoOwner || authenticatedUsername),
          repoName: typeof req.body.repoName === "string"
            ? req.body.repoName
            : (currentGh.repoName || "redrelay-cloud-runner"),
          authenticatedUsername
        });
        if (!target.ok) return res.status(target.statusCode).json({ ok: false, error: target.error });
        const collision = await findGithubRepoCollision(req.user._id, target.owner, target.repoName);
        if (collision) {
          return res.status(409).json({ ok: false, error: "Repository " + target.owner + "/" + target.repoName + " is already claimed by another RedRelay user. Choose a different runner repo name." });
        }
        patch["githubIntegration.repoName"] = target.repoName;
        patch["githubIntegration.repoOwner"] = target.owner;
        const repoChanged = String(currentGh.repoName || "redrelay-cloud-runner").toLowerCase() !== target.repoName.toLowerCase()
          || String(currentGh.repoOwner || authenticatedUsername || "").toLowerCase() !== target.owner.toLowerCase();
        if (repoChanged) {
          // A newly-pointed repo is NOT synced, whatever the old repo had.
          patch["githubIntegration.workflowTemplateVersion"] = 0;
          patch["githubIntegration.workflowTemplatePkgVersion"] = "";
        }
      }
      if (typeof req.body.useAsBackup === "boolean") patch["githubIntegration.useAsBackup"] = req.body.useAsBackup;
      if (typeof req.body.autoRotate === "boolean") patch["githubIntegration.autoRotate"] = req.body.autoRotate;
      if (typeof req.body.paused === "boolean") patch["githubIntegration.paused"] = req.body.paused;
      if (typeof req.body.backupOnlyMode === "boolean") {
        patch["githubIntegration.backupOnlyMode"] = req.body.backupOnlyMode;
        if (req.body.backupOnlyMode === true) patch["githubIntegration.autoRotate"] = false;
      }
      if (typeof req.body.autoStopOnPrimaryReturn === "boolean") patch["githubIntegration.autoStopOnPrimaryReturn"] = req.body.autoStopOnPrimaryReturn;
      if (req.body.dailyRunLimit !== undefined) {
        const lim = Number(req.body.dailyRunLimit);
        if (Number.isFinite(lim)) patch["githubIntegration.dailyRunLimit"] = Math.max(1, Math.min(12, Math.round(lim)));
      }
      if (req.body.maxBackupWindowMin !== undefined) {
        const winM = Number(req.body.maxBackupWindowMin);
        if (Number.isFinite(winM)) patch["githubIntegration.maxBackupWindowMin"] = Math.max(15, Math.min(180, Math.round(winM)));
      }
      if (typeof req.body.runnerTarget === "string") {
        const rt = req.body.runnerTarget.trim().toLowerCase();
        if (rt === "ubuntu-latest" || rt === "self-hosted") {
          patch["githubIntegration.runnerTarget"] = rt;
          if (rt !== (currentGh.runnerTarget || "ubuntu-latest")) patch["githubIntegration.workflowTemplateVersion"] = 0;
        }
      }
      if (typeof req.body.alertOnFailure === "boolean") patch["githubIntegration.alertOnFailure"] = req.body.alertOnFailure;
      if (typeof req.body.autoCleanupFailedRuns === "boolean") patch["githubIntegration.autoCleanupFailedRuns"] = req.body.autoCleanupFailedRuns;
      if (typeof req.body.preferredProfile === "string") {
        const pf = req.body.preferredProfile.trim();
        if (pf === "auto" || WORKFLOW_PROFILES.some((x) => x.id === pf)) patch["githubIntegration.preferredProfile"] = pf;
      }
      if (req.body.runnerMemoryOverride !== undefined) {
        patch["githubIntegration.runnerMemoryOverride"] = sanitizeRunnerMemory(req.body.runnerMemoryOverride);
      }
      if (req.body.rotationLeadSec !== undefined) {
        const lead = Number(req.body.rotationLeadSec);
        if (Number.isFinite(lead)) patch["githubIntegration.rotationLeadSec"] = Math.max(60, Math.min(900, Math.round(lead)));
      }
      if (req.body.minRuntimeMin !== undefined) patch["githubIntegration.minRuntimeMin"] = Math.max(15, Math.min(300, Number(req.body.minRuntimeMin || 45)));
      if (req.body.maxRuntimeMin !== undefined) patch["githubIntegration.maxRuntimeMin"] = Math.max(30, Math.min(340, Number(req.body.maxRuntimeMin || 240)));
      if (patch["githubIntegration.minRuntimeMin"] && patch["githubIntegration.maxRuntimeMin"] && patch["githubIntegration.maxRuntimeMin"] < patch["githubIntegration.minRuntimeMin"]) {
        patch["githubIntegration.maxRuntimeMin"] = patch["githubIntegration.minRuntimeMin"];
      }
      if (typeof req.body.bridgeEnabled === "boolean") patch["githubIntegration.bridgeEnabled"] = req.body.bridgeEnabled;

      if (typeof req.body.bridgeMongoUri === "string" && req.body.bridgeMongoUri.trim()) {
        const cleanUri = req.body.bridgeMongoUri.trim();
        await testBridgeConnection(cleanUri);
        let hostHint = "mongodb";
        try { hostHint = new URL(cleanUri.replace(/^mongodb\+srv:/i, "https:")).host; } catch {}
        patch["githubIntegration.bridgeMongoUriEnc"] = encryptSecret(cleanUri, "mongo-uri");
        patch["githubIntegration.bridgeMongoHint"] = "mongodb://" + hostHint + " (verified)";
      }

      await User.updateOne({ _id: req.user._id }, { $set: patch });
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "github_settings_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated GitHub Orchestrator & Bridge MongoDB settings" });
      res.json({ ok: true });
    } catch (err) { safeError(res, err); }
  });

  app.get("/api/github/schedules", requireAuth, async (req, res) => {
    try {
      const u = await User.findById(req.user._id).select("githubIntegration").lean();
      const gh = (u && u.githubIntegration) || {};
      const usedToday = await GithubWorkflowRun.countDocuments({ ownerId: req.user._id, createdAt: { $gte: new Date(Date.now() - 86400000) } }).catch(() => 0);
      res.json({
        ok: true,
        backupOnlyMode: gh.backupOnlyMode !== false,
        autoStopOnPrimaryReturn: gh.autoStopOnPrimaryReturn !== false,
        dailyRunLimit: Math.max(1, Math.min(12, Number(gh.dailyRunLimit || 3))),
        dailyRunsUsed: usedToday,
        maxBackupWindowMin: Math.max(15, Math.min(180, Number(gh.maxBackupWindowMin || 60))),
        runnerTarget: gh.runnerTarget === "self-hosted" ? "self-hosted" : "ubuntu-latest",
        schedules: normalizeScheduledWindows(gh.scheduledWindows)
      });
    } catch (err) { safeError(res, err, "Failed to load GitHub schedules"); }
  });

  app.post("/api/github/schedules", requireAuth, async (req, res) => {
    try {
      const u = await User.findById(req.user._id);
      if (!u || !u.githubIntegration || !u.githubIntegration.connected) {
        return res.status(400).json({ ok: false, error: "Connect GitHub workflow integration first." });
      }
      const b = req.body || {};
      const startMs = Date.parse(String(b.startAt || ""));
      if (!Number.isFinite(startMs) || startMs < Date.now() - 120000) {
        return res.status(400).json({ ok: false, error: "Choose a valid upcoming date and time." });
      }
      const existing = normalizeScheduledWindows(u.githubIntegration.scheduledWindows);
      if (existing.length >= 10) {
        return res.status(400).json({ ok: false, error: "Maximum 10 scheduled maintenance windows allowed. Remove completed ones first." });
      }
      const maxCap = Math.max(15, Math.min(120, Number(u.githubIntegration.maxBackupWindowMin || 60)));
      const reqDur = Math.max(15, Math.min(120, Math.round(Number(b.durationMin || 45))));
      const durationMin = (u.githubIntegration.backupOnlyMode !== false && u.githubIntegration.runnerTarget !== "self-hosted") ? Math.min(reqDur, maxCap) : reqDur;
      const item = {
        id: "sch_" + randomHex(4),
        label: String(b.label || "Planned Maintenance Backup").trim().slice(0, 80) || "Planned Maintenance Backup",
        startAt: new Date(startMs).toISOString(),
        durationMin,
        targetNodeId: String(b.targetNodeId || "").trim().slice(0, 64),
        enabled: true,
        status: "scheduled",
        lastTriggeredAt: null,
        workflowRunId: null,
        lastError: ""
      };
      const nextList = normalizeScheduledWindows(existing.concat([item]));
      await User.updateOne({ _id: u._id }, { $set: { "githubIntegration.scheduledWindows": nextList } });
      recordAuditLog({ ownerId: u._id, category: "CONFIG", action: "github_schedule_created", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Scheduled GitHub backup window '" + item.label + "' (" + durationMin + "m) at " + item.startAt });
      res.json({ ok: true, schedule: item, schedules: nextList });
    } catch (err) { safeError(res, err, "Failed to schedule GitHub maintenance window"); }
  });

  app.post("/api/github/schedules/:scheduleId/toggle", requireAuth, async (req, res) => {
    try {
      const sid = String(req.params.scheduleId || "").trim();
      const u = await User.findById(req.user._id).select("githubIntegration.scheduledWindows").lean();
      const list = normalizeScheduledWindows(u && u.githubIntegration && u.githubIntegration.scheduledWindows);
      const item = list.find((x) => x.id === sid);
      if (!item) return res.status(404).json({ ok: false, error: "Scheduled window not found" });
      item.enabled = !item.enabled;
      await User.updateOne({ _id: req.user._id }, { $set: { "githubIntegration.scheduledWindows": list } });
      res.json({ ok: true, schedule: item, schedules: list });
    } catch (err) { safeError(res, err, "Failed to toggle schedule"); }
  });

  app.delete("/api/github/schedules/:scheduleId", requireAuth, async (req, res) => {
    try {
      const sid = String(req.params.scheduleId || "").trim();
      const u = await User.findById(req.user._id).select("githubIntegration.scheduledWindows").lean();
      const list = normalizeScheduledWindows(u && u.githubIntegration && u.githubIntegration.scheduledWindows).filter((x) => x.id !== sid);
      await User.updateOne({ _id: req.user._id }, { $set: { "githubIntegration.scheduledWindows": list } });
      res.json({ ok: true, schedules: list });
    } catch (err) { safeError(res, err, "Failed to delete schedule"); }
  });

  app.post("/api/github/launch", requireAuth, async (req, res) => {
    try {
      const out = await dispatchGithubRunnerForUser({
        userId: req.user._id,
        hubUrl: getBaseUrl(req),
        slotOverride: (req.body.slotOverride === "a" || req.body.slotOverride === "b") ? req.body.slotOverride : null,
        targetLogicalNodeId: req.body.targetLogicalNodeId || null,
        runtimeMinOverride: req.body.runtimeMin,
        profileOverride: req.body.profile,
        runnerMemoryOverride: req.body.runnerMemory,
        reason: String(req.body.reason || "console_1click_launch").slice(0, 64),
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      res.json(out);
    } catch (err) { safeError(res, err, "Failed to launch GitHub runner"); }
  });

  app.post("/api/github/rotate", requireAuth, async (req, res) => {
    try {
      const canon = await ensureCanonicalGithubNode(req.user._id);
      const liveRec = getActiveNodeForOwner(canon.nodeId, req.user._id);
      if (liveRec) {
        await captureNodeSnapshot(canon.nodeId, req.user._id, { sourceNodeId: liveRec.nodeId, silent: true }).catch(() => {});
        await GithubWorkflowRun.updateMany(
          { ownerId: req.user._id, runnerNodeId: liveRec.nodeId, status: "active" },
          { $set: { status: "rotating" } }
        ).catch(() => {});
        pendingBlueGreenRotations.set(String(req.user._id), { retiringNodeId: liveRec.nodeId, canonicalNodeId: canon.nodeId, startedAt: Date.now() });
      }
      const out = await dispatchGithubRunnerForUser({
        userId: req.user._id,
        hubUrl: getBaseUrl(req),
        slotOverride: (req.body.slotOverride === "a" || req.body.slotOverride === "b") ? req.body.slotOverride : null,
        runtimeMinOverride: req.body.runtimeMin,
        profileOverride: req.body.profile,
        targetLogicalNodeId: canon.nodeId,
        reason: "manual_blue_green_rotation",
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      res.json(out);
    } catch (err) { safeError(res, err, "Failed to trigger Blue-Green rotation"); }
  });

  // Dedicated GitHub Workflows Tab API: active run, closed/retired history, routed devices & canonical node summary
  app.get("/api/github/workflows", requireAuth, async (req, res) => {
    try {
      await consolidateLegacyGithubNodes(req.user._id, Boolean(req.query.refresh === "1"));
      const canon = await Node.findOne({ ownerId: req.user._id, deviceId: CANONICAL_GH_DEVICE_ID, revoked: false }).lean();
      if (canon && !getActiveNodeForOwner(canon.nodeId, req.user._id)) { await autoAttachLiveGithubRunnerIfNeeded(req.user._id).catch(() => {}); }
      const liveRec = canon ? getActiveNodeForOwner(canon.nodeId, req.user._id) : null;
      const isOnline = Boolean(liveRec && liveRec.ws && liveRec.ws.readyState === 1);

      if (canon) {
        const activeDocs = await GithubWorkflowRun.find({ ownerId: req.user._id, status: { $in: ["active", "rotating"] } }).lean();
        for (const doc of activeDocs) {
          const stillLive = Boolean(doc.runnerNodeId && activeNodes.get(doc.runnerNodeId) && activeNodes.get(doc.runnerNodeId).ws.readyState === 1);
          if (!stillLive) {
            await GithubWorkflowRun.updateOne({ _id: doc._id }, { $set: { status: "ended", endedAt: doc.endedAt || new Date() } }).catch(() => {});
          }
        }
        const staleCutoff = new Date(Date.now() - 4 * 60 * 1000);
        await GithubWorkflowRun.updateMany(
          { ownerId: req.user._id, status: { $in: ["dispatching", "dispatched", "queued"] }, startedAt: { $lte: staleCutoff } },
          { $set: { status: "timed_out", endedAt: new Date() } }
        ).catch(() => {});
      }

      const rawRuns = await GithubWorkflowRun.find({ ownerId: req.user._id }).sort({ startedAt: -1 }).limit(50).lean();
      const nowMs = Date.now();
      const runs = rawRuns.map((rw) => {
        const startMs = rw.startedAt ? new Date(rw.startedAt).getTime() : nowMs;
        const endMs = rw.endedAt ? new Date(rw.endedAt).getTime() : (rw.status === "active" || rw.status === "rotating" ? nowMs : startMs);
        const liveMatch = Boolean(liveRec && rw.runnerNodeId && rw.runnerNodeId === liveRec.nodeId);
        return {
          workflowRunId: rw.workflowRunId,
          canonicalNodeId: rw.canonicalNodeId,
          runnerNodeId: rw.runnerNodeId,
          githubRunId: rw.githubRunId || "",
          runUrl: rw.runUrl || "",
          repo: rw.repo || "",
          workflow: rw.workflow || "GitHub Cloud Runner",
          profile: rw.profile || "",
          slotId: rw.slotId || "a",
          reason: rw.reason || "manual",
          status: liveMatch ? (rw.status === "rotating" ? "rotating" : "active") : rw.status,
          startedAt: rw.startedAt,
          connectedAt: rw.connectedAt,
          plannedEndsAt: rw.plannedEndsAt,
          endedAt: rw.endedAt,
          durationSec: Math.max(0, Math.round((endMs - startMs) / 1000)),
          keysSyncedIn: rw.keysSyncedIn || 0,
          keysSyncedOut: rw.keysSyncedOut || 0,
          lastKeysCount: liveMatch && liveRec.lastRedis ? Number(liveRec.lastRedis.totalKeys || 0) : (rw.lastKeysCount || 0),
          conclusion: rw.conclusion || "",
          errorMessage: rw.errorMessage || "",
          cancelledBy: rw.cancelledBy || "",
          terminationConfirmed: Boolean(rw.terminationConfirmed),
          terminationSource: rw.terminationSource || "",
          jobsSummary: rw.jobsSummary || null,
          ip: rw.ip || ""
        };
      });

      const activeRun = runs.find((x) => x.status === "active" || x.status === "rotating") || null;
      const inFlightRun = activeRun || runs.find((x) => ["dispatching", "dispatched", "queued", "running"].includes(x.status)) || null;
      const slotA = runs.find((x) => String(x.slotId || "a").toLowerCase() === "a") || null;
      const slotB = runs.find((x) => String(x.slotId || "a").toLowerCase() === "b") || null;
      const oKey = String(req.user._id);
      const uLean = await User.findById(req.user._id).select("githubIntegration").lean().catch(() => null);
      const ghCfg = (uLean && uLean.githubIntegration) || {};
      const [dlqCount, bridgePendingOps, routedNodeDocs] = await Promise.all([
        BridgeDeadLetter.countDocuments({ ownerId: oKey }).catch(() => 0),
        BridgeOpLog.countDocuments({ ownerId: oKey, state: { $in: ["pending", "replaying", "failed"] } }).catch(() => 0),
        canon
          ? Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true }, "failover.activeTargetNodeId": canon.nodeId }).select("nodeId nodeName runtimeType").lean()
          : Promise.resolve([])
      ]);
      const completedRuns = runs.filter((x) => ["retired", "ended", "failed", "timed_out", "cancelled"].includes(x.status));
      const successRuns = completedRuns.filter((x) => x.status === "retired" || x.status === "ended");
      const durRuns = completedRuns.filter((x) => x.durationSec > 0);
      const avgDurationSec = durRuns.length ? Math.round(durRuns.reduce((acc, x) => acc + x.durationSec, 0) / durRuns.length) : 0;
      const successRatePct = completedRuns.length ? Math.round((successRuns.length / completedRuns.length) * 100) : 100;
      const backoffUntil = ghRateLimitUntil.get(oKey) || 0;

      res.json({
        ok: true,
        canonicalNode: canon ? {
          nodeId: canon.nodeId,
          nodeName: canon.nodeName,
          online: isOnline,
          activeWorkflowRunId: (activeRun && activeRun.workflowRunId) || (canon.cloudMeta && canon.cloudMeta.activeWorkflowRunId) || null,
          totalKeys: isOnline && liveRec.lastRedis ? Number(liveRec.lastRedis.totalKeys || 0) : Number((canon.lastRedisSummary && canon.lastRedisSummary.totalKeys) || 0),
          usedMemoryHuman: isOnline && liveRec.lastRedis ? (liveRec.lastRedis.usedMemoryHuman || "--") : ((canon.lastRedisSummary && canon.lastRedisSummary.usedMemoryHuman) || "--"),
          dbMeta: canon.dbMeta || {},
          cloudMeta: canon.cloudMeta || {},
          telemetry: isOnline && liveRec.lastTelemetry ? liveRec.lastTelemetry : canon.lastTelemetry,
          bridge: getBridgeStatus(canon.nodeId)
        } : null,
        activeRun,
        inFlightRun,
        slotSummary: { a: slotA, b: slotB },
        runs,
        routedNodes: routedNodeDocs,
        paused: Boolean(ghCfg.paused),
        rateLimitBackoffUntil: backoffUntil > Date.now() ? new Date(backoffUntil).toISOString() : null,
        bridgeStats: { dlqCount, pendingOps: bridgePendingOps },
        stats: {
          totalRuns: runs.length,
          activeCount: runs.filter((x) => x.status === "active" || x.status === "rotating").length,
          closedCount: runs.filter((x) => x.status === "retired" || x.status === "ended").length,
          failedCount: runs.filter((x) => x.status === "failed" || x.status === "timed_out").length,
          cancelledCount: runs.filter((x) => x.status === "cancelled").length,
          avgDurationSec,
          successRatePct
        }
      });
    } catch (err) { safeError(res, err, "Failed to load GitHub workflows"); }
  });

  app.get("/api/nodes/:nodeId/bridge-status", requireAuth, deps.loadOwnedNode, (req, res) => {
    res.json({ ok: true, bridge: getBridgeStatus(req.nodeDoc.nodeId) });
  });
  // -------------------- v4.2 ADVANCED GITHUB MANAGEMENT ROUTES --------------------

  // Pause / Resume Automated Rotation & Emergency Backup
  app.post("/api/github/pause", requireAuth, async (req, res) => {
    try {
      const paused = Boolean(req.body && req.body.paused);
      await User.updateOne({ _id: req.user._id }, { $set: { "githubIntegration.paused": paused } });
      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: paused ? "github_automation_paused" : "github_automation_resumed",
        level: paused ? "warn" : "info", actor: req.user.username, ip: extractClientIp(req),
        message: paused ? "Paused automated GitHub Blue-Green rotation & emergency failover" : "Resumed automated GitHub rotation & emergency failover"
      });
      res.json({ ok: true, paused });
    } catch (err) { safeError(res, err); }
  });

  // Cancel an active / queued / dispatching GitHub workflow run via real GitHub API + WSS retire
  app.post("/api/github/runs/:workflowRunId/cancel", requireAuth, async (req, res) => {
    try {
      const wfId = String(req.params.workflowRunId || "").trim();
      const runDoc = await GithubWorkflowRun.findOne({ workflowRunId: wfId, ownerId: req.user._id });
      if (!runDoc) return res.status(404).json({ ok: false, error: "Workflow run not found" });

      const terminalSet = new Set(["ended", "retired", "cancelled", "failed", "timed_out", "expired"]);
      if (terminalSet.has(runDoc.status)) {
        return res.status(409).json({ ok: false, error: "Workflow run is already terminal (" + runDoc.status + ")" });
      }

      let apiCancelled = false;
      let wsRetired = false;
      const user = await User.findById(req.user._id).lean();
      const gh = (user && user.githubIntegration) || {};
      const token = gh.tokenEnc ? decryptSecret(gh.tokenEnc, "github-token") : null;
      const owner = gh.repoOwner || gh.username;
      const repoName = gh.repoName || "redrelay-cloud-runner";

      if (token && runDoc.githubRunId) {
        try {
          await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs/" + encodeURIComponent(runDoc.githubRunId) + "/cancel", { method: "POST" });
          apiCancelled = true;
        } catch (ce) {
          if (ce && ce.upstreamStatus === 409) apiCancelled = true;
        }
      }

      if (runDoc.runnerNodeId) {
        const live = activeNodes.get(runDoc.runnerNodeId);
        if (live && live.ws && live.ws.readyState === 1) {
          try {
            await sendToNode(runDoc.runnerNodeId, req.user._id, { type: "control", _directNode: true, action: "github_retire" }, 3000).catch(() => {});
            wsRetired = true;
          } catch {}
        }
      }

      runDoc.status = "cancelled";
      runDoc.cancelledBy = req.user.username;
      runDoc.endedAt = new Date();
      runDoc.conclusion = "cancelled";
      runDoc.terminationConfirmed = true;
      runDoc.terminationConfirmedAt = new Date();
      runDoc.terminationSource = apiCancelled ? "github_api_cancel" : "owner_manual_cancel";
      await runDoc.save();
      const ownerKey = String(req.user._id);
      pendingBlueGreenRotations.delete(ownerKey);
      if (runDoc.runnerNodeId) {
        ghHandoverInProgress.delete(runDoc.runnerNodeId);
        await Node.updateOne(
          { nodeId: runDoc.runnerNodeId, ownerId: req.user._id, isEphemeralSlot: true },
          { $set: { status: "offline", revoked: true, "cloudMeta.retiredByBlueGreen": true, "failover.writeFenced": true, "failover.fencedServerConfirmed": true, "failover.fencedEpoch": 999, "failover.fencedAt": new Date().toISOString() } }
        ).catch(() => {});
      }
      if (runDoc.canonicalNodeId) {
        const curRoute = getNodeFailoverRoute(runDoc.canonicalNodeId);
        if (!runDoc.runnerNodeId || (curRoute && curRoute.targetNodeId === runDoc.runnerNodeId)) {
          setNodeFailoverRoute(runDoc.canonicalNodeId, null, req.user._id);
          await Node.updateOne(
            { nodeId: runDoc.canonicalNodeId, ownerId: req.user._id },
            { $set: { status: "offline", "failover.activeTargetNodeId": null, "cloudMeta.activeRunnerNodeId": null } }
          ).catch(() => {});
        }
        if (isBridging(runDoc.canonicalNodeId)) deactivateBridge(runDoc.canonicalNodeId);
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: runDoc.canonicalNodeId, category: "DEVICE", action: "github_run_cancelled",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Cancelled GitHub workflow " + wfId + " (apiCancelled=" + apiCancelled + ", wsRetired=" + wsRetired + ")"
      });
      res.json({ ok: true, workflowRunId: wfId, status: "cancelled", apiCancelled, wsRetired });
    } catch (err) { safeError(res, err, "Failed to cancel GitHub workflow run"); }
  });

  // Inspect live GitHub Actions Jobs & Steps + correlated Hub Audit Logs for a workflow run
  app.get("/api/github/runs/:workflowRunId/logs", requireAuth, async (req, res) => {
    try {
      const wfId = String(req.params.workflowRunId || "").trim();
      const runDoc = await GithubWorkflowRun.findOne({ workflowRunId: wfId, ownerId: req.user._id }).lean();
      if (!runDoc) return res.status(404).json({ ok: false, error: "Workflow run not found" });

      const user = await User.findById(req.user._id).lean();
      const gh = (user && user.githubIntegration) || {};
      const token = gh.tokenEnc ? decryptSecret(gh.tokenEnc, "github-token") : null;
      const owner = gh.repoOwner || gh.username;
      const repoName = gh.repoName || "redrelay-cloud-runner";

      let jobs = [];
      let githubError = null;
      if (token && runDoc.githubRunId) {
        try {
          const jr = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs/" + encodeURIComponent(runDoc.githubRunId) + "/jobs");
          const rawJobs = (jr && jr.data && Array.isArray(jr.data.jobs)) ? jr.data.jobs : [];
          jobs = rawJobs.map((j) => ({
            id: j.id,
            name: j.name,
            status: j.status,
            conclusion: j.conclusion || "",
            runnerName: j.runner_name || "",
            startedAt: j.started_at || null,
            completedAt: j.completed_at || null,
            htmlUrl: j.html_url || "",
            steps: Array.isArray(j.steps) ? j.steps.map((st) => ({
              number: st.number,
              name: st.name,
              status: st.status,
              conclusion: st.conclusion || "",
              startedAt: st.started_at || null,
              completedAt: st.completed_at || null
            })) : []
          }));
          if (jobs.length) {
            await GithubWorkflowRun.updateOne(
              { _id: runDoc._id },
              { $set: { jobsSummary: { totalJobs: jobs.length, updatedAt: new Date().toISOString(), status: jobs[0].status, conclusion: jobs[0].conclusion } } }
            ).catch(() => {});
          }
        } catch (je) {
          githubError = je.message || "Unable to fetch GitHub Actions jobs";
        }
      }

      const auditLogs = await AuditLog.find({
        ownerId: req.user._id,
        $or: [
          { message: { $regex: wfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } },
          ...(runDoc.canonicalNodeId ? [{ nodeId: runDoc.canonicalNodeId, category: { $in: ["DEVICE", "CONFIG", "FAILOVER"] } }] : [])
        ]
      }).sort({ timestamp: -1 }).limit(25).lean().catch(() => []);

      res.json({ ok: true, run: runDoc, jobs, githubError, auditLogs });
    } catch (err) { safeError(res, err, "Failed to inspect GitHub workflow logs"); }
  });

  // Delete a terminal run record from MongoDB history (blocks deleting active runs)
  app.delete("/api/github/runs/:workflowRunId", requireAuth, async (req, res) => {
    try {
      const wfId = String(req.params.workflowRunId || "").trim();
      const runDoc = await GithubWorkflowRun.findOne({ workflowRunId: wfId, ownerId: req.user._id }).lean();
      if (!runDoc) return res.status(404).json({ ok: false, error: "Workflow run not found" });
      if (["active", "rotating", "dispatching", "dispatched", "queued", "running"].includes(runDoc.status)) {
        return res.status(409).json({ ok: false, error: "Cannot delete an active/in-progress run. Cancel it first." });
      }
      await GithubWorkflowRun.deleteOne({ _id: runDoc._id, ownerId: req.user._id });
      res.json({ ok: true, deleted: wfId });
    } catch (err) { safeError(res, err); }
  });

  // Purge stale/closed run records safely (keeps latest N terminal runs, never deletes active runs)
  app.post("/api/github/runs/purge-stale", requireAuth, async (req, res) => {
    try {
      const keepLatest = Math.max(0, Math.min(50, Number(req.body && req.body.keepLatest !== undefined ? req.body.keepLatest : 10)));
      const terminalStatuses = ["ended", "retired", "failed", "timed_out", "cancelled", "expired"];
      const allTerm = await GithubWorkflowRun.find({ ownerId: req.user._id, status: { $in: terminalStatuses } }).sort({ startedAt: -1 }).select("_id").lean();
      const toDelete = allTerm.slice(keepLatest).map((x) => x._id);
      if (!toDelete.length) return res.json({ ok: true, deletedCount: 0, keptCount: allTerm.length });
      const delRes = await GithubWorkflowRun.deleteMany({ _id: { $in: toDelete }, ownerId: req.user._id });
      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "github_runs_purged",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Purged " + (delRes.deletedCount || 0) + " stale GitHub workflow run records (kept latest " + keepLatest + ")"
      });
      res.json({ ok: true, deletedCount: delRes.deletedCount || 0, keptCount: Math.min(allTerm.length, keepLatest) });
    } catch (err) { safeError(res, err); }
  });

  // Instant owner-scoped reconciliation pass against GitHub Actions API
  app.post("/api/github/runs/reconcile-now", requireAuth, async (req, res) => {
    try {
      const oKey = String(req.user._id);
      const backoff = ghRateLimitUntil.get(oKey) || 0;
      if (backoff > Date.now()) {
        return res.status(429).json({ ok: false, error: "GitHub API rate limit backoff active until " + new Date(backoff).toISOString() });
      }
      const updated = await reconcileGithubWorkflowRunsForOwner(req.user._id);
      const attached = await autoAttachLiveGithubRunnerIfNeeded(req.user._id).catch(() => null);
      res.json({ ok: true, ...updated, liveRunnerAttached: Boolean(attached) });
    } catch (err) { safeError(res, err, "Reconciliation failed"); }
  });

  // v6.1: 1-Click Force Reset stale GitHub runner pointer (RAM + MongoDB) & immediately attach any LIVE runner
  app.post("/api/github/force-reset-runner", requireAuth, async (req, res) => {
    try {
      const ownerId = req.user._id;
      const oId = String(ownerId);
      const now = new Date();
      const canon = await ensureCanonicalGithubNode(ownerId);

      const liveRunners = [];
      for (const rec of activeNodes.values()) {
        if (rec && String(rec.ownerId) === oId && String(rec.nodeId || "").startsWith("nd_ghr_") && rec.ws && rec.ws.readyState === 1) {
          liveRunners.push(rec);
        }
      }
      const liveIds = liveRunners.map((r) => r.nodeId);

      pendingEmergencyBackups.delete(oId);
      pendingBlueGreenRotations.delete(oId);
      const bridgeClearIds = new Set([canon.nodeId, ...listLogicalNodesRoutedTo(canon.nodeId, oId)]);
      for (const bid of bridgeClearIds) {
        if (isBridging(bid)) deactivateBridge(bid);
      }
      await BridgeState.updateMany(
        { ownerId, logicalNodeId: { $in: Array.from(bridgeClearIds) }, status: { $in: ["active", "flushing_p1", "flushing_p2", "switching"] } },
        { $set: { status: "aborted", lastError: "Cleared by force-reset-runner", pendingCount: 0, pendingBytes: 0, updatedAt: now } }
      ).catch(() => {});
      await BridgeOpLog.updateMany(
        { ownerId, logicalNodeId: { $in: Array.from(bridgeClearIds) }, state: { $in: ["pending", "replaying", "failed"] } },
        { $set: { state: "aborted", lastError: "Cleared by force-reset-runner" } }
      ).catch(() => {});
      for (const r of liveRunners) ghHandoverInProgress.delete(r.nodeId);
      setNodeFailoverRoute(canon.nodeId, null, ownerId);

      await Node.updateOne(
        { nodeId: canon.nodeId, ownerId },
        { $set: { "failover.activeTargetNodeId": null, "cloudMeta.activeRunnerNodeId": null, "cloudMeta.activeWorkflowRunId": null, status: "offline" } }
      );

      await Node.updateMany(
        { ownerId, runtimeType: "github", isEphemeralSlot: true, nodeId: { $nin: liveIds } },
        { $set: { status: "offline", revoked: true, "failover.writeFenced": true, "failover.fencedServerConfirmed": true, "failover.fencedEpoch": 999, "failover.fencedAt": now.toISOString() } }
      ).catch(() => {});

      await GithubWorkflowRun.updateMany(
        { ownerId, runnerNodeId: { $nin: liveIds }, status: { $in: ["active", "running", "rotating", "dispatching", "disconnected", "termination_pending", "failed"] } },
        { $set: { status: "termination_confirmed", terminationConfirmed: true, terminationConfirmedAt: now, terminationSource: "github_api", endedAt: now } }
      ).catch(() => {});

      let attachedRunnerId = null;
      let handoverResult = null;
      if (liveRunners.length) {
        // v10.1: same deterministic selection as auto-attach (newest
        // eligible runner), not blindly the last Map entry.
        const runnerDocs = await Node.find({
          ownerId,
          nodeId: { $in: liveIds }
        }).select("nodeId revoked cloudMeta.retiredByBlueGreen failover.writeFenced").lean().catch(() => []);
        // Prefer an eligible runner; fall back to newest live runner so
        // an explicit force-reset can still recover a fenced-but-live one.
        const newest = selectBestLiveGithubRunner(liveRunners, new Map((runnerDocs || []).map((d) => [d.nodeId, d])))
          || selectBestLiveGithubRunner(liveRunners, null);
        if (newest) {
        ghHandoverInProgress.delete(newest.nodeId);
        handoverResult = await onGithubNodeOnline(newest);
        if (handoverResult && handoverResult.ok) attachedRunnerId = newest.nodeId;
        }
      }

      recordAuditLog({
        ownerId, nodeId: canon.nodeId, category: "DEVICE", action: "github_runner_force_reset",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Force-reset stale GitHub runner state" + (attachedRunnerId ? (" & attached live runner " + attachedRunnerId) : " (no live runner connected)")
      });
      res.json({
        ok: true,
        canonicalNodeId: canon.nodeId,
        liveRunnersFound: liveRunners.length,
        attachedRunnerId,
        handoverResult
      });
    } catch (err) { safeError(res, err, "Failed to reset GitHub runner state"); }
  });

  // Deep Control Plane Health Check: Token, Rate Limit, Repo Privacy, Workflow File, Slot Secrets (names only!)
  app.get("/api/github/health", requireAuth, async (req, res) => {
    try {
      const user = await User.findById(req.user._id).lean();
      const gh = (user && user.githubIntegration) || {};
      if (!gh.connected || !gh.tokenEnc) {
        return res.json({ ok: true, connected: false, checks: [{ id: "auth", label: "GitHub Integration", ok: false, detail: "Not connected" }] });
      }
      const token = decryptSecret(gh.tokenEnc, "github-token");
      if (!token) {
        return res.json({ ok: true, connected: false, checks: [{ id: "auth", label: "GitHub Token", ok: false, detail: "Decrypt failed — reconnect GitHub" }] });
      }
      const owner = gh.repoOwner || gh.username;
      const repoName = gh.repoName || "redrelay-cloud-runner";
      const pinnedPkg = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.7").replace(/[^0-9a-zA-Z.-]/g, "");
      const checks = [];
      let rateLimit = null;
      let repoInfo = null;
      let secrets = [];
      let workflowExists = false;
      let workflowSha = "";
      let workflowDrifted = false;
      let driftReasons = [];

      try {
        const rl = await ghApi(token, "/rate_limit");
        const core = rl && rl.data && rl.data.resources && rl.data.resources.core;
        if (core) {
          rateLimit = { remaining: core.remaining, limit: core.limit, resetAt: new Date(core.reset * 1000).toISOString() };
          checks.push({ id: "rate", label: "GitHub API Rate Limit", ok: core.remaining > 100, detail: core.remaining + " / " + core.limit + " remaining" });
        }
      } catch (e) { checks.push({ id: "rate", label: "GitHub API Rate Limit", ok: false, detail: e.message }); }

      try {
        const r = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName));
        repoInfo = {
          fullName: r.data.full_name,
          private: Boolean(r.data.private),
          defaultBranch: r.data.default_branch || "main",
          htmlUrl: r.data.html_url || "",
          updatedAt: r.data.updated_at || null
        };
        checks.push({ id: "repo", label: "Runner Repository (" + repoInfo.fullName + ")", ok: repoInfo.private, detail: repoInfo.private ? "Private (Secure)" : "WARNING: Public Repo!" });
      } catch (e) {
        checks.push({ id: "repo", label: "Runner Repository", ok: false, detail: "Missing or inaccessible: " + e.message });
      }

      if (repoInfo) {
        try {
          const remote = await fetchRemoteWorkflowFiles(token, owner, repoName);
          workflowExists = remote.workflowExists;
          workflowSha = remote.workflowSha || "";
          const bundle = buildDynamicWorkflowBundle({
            hubUrl: getBaseUrl(req),
            slotId: gh.activeSlot === "b" ? "b" : "a",
            runtimeMin: Number(gh.maxRuntimeMin || 180),
            rotationIndex: Number(gh.rotationCount || 0),
            profileId: gh.preferredProfile || "auto",
            runnerMemory: gh.runnerMemoryOverride || ""
          });
          const drift = detectWorkflowDrift({
            remoteWorkflowYml: remote.remoteWorkflowYml,
            remoteVerifyJs: remote.remoteVerifyJs,
            expectedBundle: bundle,
            hubUrl: bundle.hubUrl,
            pinnedPkg,
            runnerMemoryOverride: gh.runnerMemoryOverride || "",
            preferredProfile: gh.preferredProfile || "auto"
          });
          workflowDrifted = Boolean(drift.drifted);
          driftReasons = drift.reasons;
          const versionOk = Number(gh.workflowTemplateVersion || 0) >= WORKFLOW_TEMPLATE_VERSION && String(gh.workflowTemplatePkgVersion || "") === pinnedPkg;
          checks.push({
            id: "workflow", label: "Hardened Workflow YAML (v" + WORKFLOW_TEMPLATE_VERSION + ")",
            ok: workflowExists && versionOk && !workflowDrifted,
            detail: !workflowExists
              ? "Missing — click Sync YAML"
              : workflowDrifted
                ? ("Drift detected: " + driftReasons.join(", ") + " — click Sync YAML")
                : versionOk
                  ? ("Synced (redrelay@" + pinnedPkg + ")")
                  : ("Outdated (v" + (gh.workflowTemplateVersion || 0) + " / " + (gh.workflowTemplatePkgVersion || "?") + ") — click Sync YAML")
          });
        } catch (e) {
          workflowDrifted = true;
          driftReasons = ["workflow_check_failed"];
          checks.push({ id: "workflow", label: "Hardened Workflow YAML", ok: false, detail: "Check failed: " + e.message });
        }

        try {
          const sr = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/secrets");
          secrets = ((sr && sr.data && Array.isArray(sr.data.secrets)) ? sr.data.secrets : []).map((s) => ({
            name: s.name,
            updatedAt: s.updated_at || null
          }));
          const hasA = secrets.some((s) => s.name === "REDRELAY_CLOUD_KEY_A");
          const hasB = secrets.some((s) => s.name === "REDRELAY_CLOUD_KEY_B");
          checks.push({ id: "secrets", label: "Per-Slot Encrypted Secrets (A / B)", ok: hasA || hasB, detail: "Slot A: " + (hasA ? "SET" : "EMPTY") + " | Slot B: " + (hasB ? "SET" : "EMPTY") });
        } catch (e) {
          checks.push({ id: "secrets", label: "Actions Secrets Access", ok: false, detail: e.message });
        }
      }

      const activeCreds = await CloudCredential.countDocuments({ ownerId: req.user._id, provider: "github", status: "active" }).catch(() => 0);
      res.json({
        ok: true,
        connected: true,
        score: checks.length ? Math.round((checks.filter((c) => c.ok).length / checks.length) * 100) : 0,
        checks,
        rateLimit,
        repoInfo,
        workflowExists,
        workflowDrifted,
        driftReasons,
        workflowSha: workflowSha.slice(0, 10),
        workflowTemplateVersion: Number(gh.workflowTemplateVersion || 0),
        latestTemplateVersion: WORKFLOW_TEMPLATE_VERSION,
        pinnedAgentVersion: pinnedPkg,
        secrets,
        activeCreds
      });
    } catch (err) { safeError(res, err, "Health diagnostic failed"); }
  });

  // Preview exact hardened YAML + ci-verify.js that Central Hub manages
  app.get("/api/github/workflow/preview", requireAuth, async (req, res) => {
    try {
      const user = await User.findById(req.user._id).lean();
      const gh = (user && user.githubIntegration) || {};
      const slot = req.query.slot === "b" ? "b" : (gh.activeSlot || "a");
      const bundle = buildDynamicWorkflowBundle({
        hubUrl: getBaseUrl(req),
        slotId: slot,
        runtimeMin: Number(gh.maxRuntimeMin || 180),
        rotationIndex: Number(gh.rotationCount || 0),
        profileId: gh.preferredProfile || "auto",
        runnerMemory: gh.runnerMemoryOverride || ""
      });
      res.json({
        ok: true,
        templateVersion: WORKFLOW_TEMPLATE_VERSION,
        pinnedPkg: bundle.pinnedPkg,
        profile: bundle.profile,
        runTag: bundle.runTag,
        yml: bundle.yml,
        testScript: bundle.testScript
      });
    } catch (err) { safeError(res, err); }
  });

  // Force-sync hardened workflow YAML + ci-verify.js directly to repo
  app.post("/api/github/workflow/sync", requireAuth, async (req, res) => {
    try {
      const user = await User.findById(req.user._id);
      const gh = (user && user.githubIntegration) || {};
      if (!gh.connected || !gh.tokenEnc) return res.status(400).json({ ok: false, error: "GitHub is not connected" });
      const token = decryptSecret(gh.tokenEnc, "github-token");
      if (!token) return res.status(401).json({ ok: false, error: "GitHub token unreadable — reconnect" });
      const target = validateGithubRepoTarget({
        owner: gh.repoOwner || gh.username,
        repoName: gh.repoName || "redrelay-cloud-runner",
        authenticatedUsername: gh.username
      });
      if (!target.ok) return res.status(target.statusCode).json({ ok: false, error: target.error });
      const owner = target.owner;
      const repoName = target.repoName;
      const collision = await findGithubRepoCollision(user._id, owner, repoName);
      if (collision) return res.status(409).json({ ok: false, error: "Repository " + owner + "/" + repoName + " is already claimed by another RedRelay user." });
      await assertExistingRepoSafeForWorkflow(token, owner, repoName, gh.username);
      const slot = gh.activeSlot === "b" ? "b" : "a";
      const bundle = buildDynamicWorkflowBundle({
        hubUrl: getBaseUrl(req),
        slotId: slot,
        runtimeMin: Number(gh.maxRuntimeMin || 180),
        rotationIndex: Number(gh.rotationCount || 0),
        profileId: gh.preferredProfile || "auto",
        runnerMemory: gh.runnerMemoryOverride || ""
      });
      await upsertRepoFile(token, owner, repoName, "scripts/ci-verify.js", bundle.testScript, "chore(ci): sync verification helper v" + WORKFLOW_TEMPLATE_VERSION);
      await upsertRepoFile(token, owner, repoName, ".github/workflows/redrelay-ci.yml", bundle.yml, "ci: sync hardened workflow v" + WORKFLOW_TEMPLATE_VERSION + " (redrelay@" + bundle.pinnedPkg + ")");
      await User.updateOne(
        { _id: user._id },
        { $set: { "githubIntegration.workflowTemplateVersion": WORKFLOW_TEMPLATE_VERSION, "githubIntegration.workflowTemplatePkgVersion": bundle.pinnedPkg } }
      );
      recordAuditLog({
        ownerId: user._id, category: "CONFIG", action: "github_workflow_synced",
        level: "info", actor: user.username, ip: extractClientIp(req),
        message: "Force-synced workflow v" + WORKFLOW_TEMPLATE_VERSION + " (redrelay@" + bundle.pinnedPkg + ") to " + owner + "/" + repoName
      });
      res.json({ ok: true, repo: owner + "/" + repoName, templateVersion: WORKFLOW_TEMPLATE_VERSION, pinnedPkg: bundle.pinnedPkg });
    } catch (err) { safeError(res, err, "Failed to sync workflow YAML"); }
  });

  // Rotate single-use encrypted slot secret (Slot A or B) without launching immediately
  app.post("/api/github/secrets/rotate-slot", requireAuth, async (req, res) => {
    try {
      const slot = String((req.body && req.body.slot) || "a").toLowerCase() === "b" ? "b" : "a";
      const user = await User.findById(req.user._id);
      const gh = (user && user.githubIntegration) || {};
      if (!gh.connected || !gh.tokenEnc) return res.status(400).json({ ok: false, error: "GitHub is not connected" });
      const token = decryptSecret(gh.tokenEnc, "github-token");
      if (!token) return res.status(401).json({ ok: false, error: "GitHub token unreadable — reconnect" });
      const target = validateGithubRepoTarget({
        owner: gh.repoOwner || gh.username,
        repoName: gh.repoName || "redrelay-cloud-runner",
        authenticatedUsername: gh.username
      });
      if (!target.ok) return res.status(target.statusCode).json({ ok: false, error: target.error });
      const owner = target.owner;
      const repoName = target.repoName;

      const svcName = "gh-" + repoName + "-" + slot;
      await CloudCredential.updateMany({ ownerId: user._id, provider: "github", serviceName: svcName, status: "active" }, { $set: { status: "revoked" } }).catch(() => {});
      const rawKey = "rrc_" + randomHex(24);
      const credId = "cc_" + randomHex(8);
      await CloudCredential.create({
        credId,
        ownerId: user._id,
        provider: "github",
        serviceName: svcName,
        secretHash: hmacTokenHash(rawKey),
        secretHint: maskSecretHint(rawKey),
        generation: Number(gh.rotationCount || 0) + 1,
        status: "active",
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000)
      });
      await ensureRepoAndSecret(token, owner, repoName, rawKey, slot, { authenticatedUsername: gh.username });
      const secretName = getSlotSecretName(slot);
      recordAuditLog({
        ownerId: user._id, category: "PASSWORD", action: "github_slot_secret_rotated",
        level: "info", actor: user.username, ip: extractClientIp(req),
        message: "Rotated GitHub Actions secret " + secretName + " on " + owner + "/" + repoName
      });
      res.json({ ok: true, slot, secretName, hint: maskSecretHint(rawKey), credId });
    } catch (err) { safeError(res, err, "Failed to rotate slot secret"); }
  });

  // Test Bridge MongoDB URI live (without overwriting saved URI)
  app.post("/api/github/bridge/test", requireAuth, async (req, res) => {
    try {
      let uriToTest = String((req.body && req.body.bridgeMongoUri) || "").trim();
      if (!uriToTest) {
        const u = await User.findById(req.user._id).lean();
        const enc = u && u.githubIntegration && u.githubIntegration.bridgeMongoUriEnc;
        if (!enc) return res.status(400).json({ ok: false, error: "Provide a MongoDB URI or save one first." });
        uriToTest = decryptSecret(enc, "mongo-uri");
      }
      const t0 = Date.now();
      await testBridgeConnection(uriToTest);
      res.json({ ok: true, latencyMs: Date.now() - t0, message: "Bridge MongoDB ping succeeded!" });
    } catch (err) { safeError(res, err, "Bridge MongoDB test failed"); }
  });

  // Live Bridge State, recent OpLog entries & Dead-Letter Queue (DLQ)
  app.get("/api/github/bridge/ops", requireAuth, async (req, res) => {
    try {
      const oKey = String(req.user._id);
      const [states, ops, dlq] = await Promise.all([
        BridgeState.find({ ownerId: oKey }).sort({ updatedAt: -1 }).limit(10).lean().catch(() => []),
        BridgeOpLog.find({ ownerId: oKey }).sort({ seq: -1 }).limit(40).select("opId logicalNodeId seq db key opType state attempts payloadBytes lastError createdAt replayedAt").lean().catch(() => []),
        BridgeDeadLetter.find({ ownerId: oKey }).sort({ failedAt: -1 }).limit(50).lean().catch(() => [])
      ]);
      res.json({ ok: true, states, ops, dlq });
    } catch (err) { safeError(res, err); }
  });

  // Dismiss single DLQ item (strict owner isolation)
  app.post("/api/github/bridge/dlq/:dlqId/dismiss", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.dlqId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid DLQ entry ID" });
      const del = await BridgeDeadLetter.deleteOne({ _id: id, ownerId: String(req.user._id) });
      if (!del || !del.deletedCount) return res.status(404).json({ ok: false, error: "DLQ entry not found" });
      recordAuditLog({ ownerId: req.user._id, category: "DB", action: "bridge_dlq_dismissed", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Dismissed Bridge DLQ entry " + id });
      res.json({ ok: true, dismissed: id });
    } catch (err) { safeError(res, err); }
  });

  // Clear all DLQ items for this owner
  app.post("/api/github/bridge/dlq/clear", requireAuth, async (req, res) => {
    try {
      const del = await BridgeDeadLetter.deleteMany({ ownerId: String(req.user._id) });
      recordAuditLog({ ownerId: req.user._id, category: "DB", action: "bridge_dlq_cleared", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Cleared " + (del.deletedCount || 0) + " Bridge DLQ entries" });
      res.json({ ok: true, clearedCount: del.deletedCount || 0 });
    } catch (err) { safeError(res, err); }
  });
}

async function initGithubOrchestrator() {
  registerLifecycleHooks({
    onRotationImminent: handleGithubRotationImminent,
    onBridgeCommand: handleBridgeCommand,
    onGithubNodeOnline: onGithubNodeOnline
  });
  registerEmergencyBackupHandler(triggerEmergencyGithubBackup);
  registerGithubRunnerOfflineHandler(handleGithubRunnerOffline);
  registerFailbackCompleteHandler(cancelActiveGithubBackupsForOwner);

  try {
    const rotFreshCutoffMs = Date.now() - 15 * 60 * 1000;
    const rotatingRuns = await GithubWorkflowRun.find({ status: "rotating" }).lean().catch(() => []);
    for (const rr of rotatingRuns) {
      const startedMs = rr.startedAt ? new Date(rr.startedAt).getTime() : 0;
      if (startedMs && startedMs < rotFreshCutoffMs) {
        await GithubWorkflowRun.updateOne(
          { _id: rr._id },
          { $set: { status: "ended", endedAt: new Date(), errorMessage: "Stale rotating run expired on Hub boot" } }
        ).catch(() => {});
        continue;
      }
      if (rr.ownerId && rr.runnerNodeId && rr.canonicalNodeId) {
        pendingBlueGreenRotations.set(String(rr.ownerId), {
          retiringNodeId: rr.runnerNodeId,
          canonicalNodeId: rr.canonicalNodeId,
          startedAt: startedMs || Date.now()
        });
      }
    }
    const emergRuns = await GithubWorkflowRun.find({ reason: /^emergency_backup_for_/, status: { $in: ["dispatching", "dispatched", "queued", "running"] } }).lean().catch(() => []);
    for (const er of emergRuns) {
      const logicalId = String(er.reason || "").slice("emergency_backup_for_".length);
      if (er.ownerId && logicalId) {
        pendingEmergencyBackups.set(String(er.ownerId), {
          logicalNodeId: logicalId,
          startedAt: er.startedAt ? new Date(er.startedAt).getTime() : Date.now()
        });
      }
    }
  } catch {}

  setImmediate(async () => {
    try {
      const ghOwners = await Node.distinct("ownerId", { runtimeType: "github", deviceId: { $ne: CANONICAL_GH_DEVICE_ID }, isEphemeralSlot: { $ne: true } }).catch(() => []);
      for (const oid of ghOwners) {
        await consolidateLegacyGithubNodes(oid, true).catch(() => {});
      }
    } catch {}
  });

  // Post-restart auto-attach sweep: attach any live GitHub runners that reconnected during Hub boot
  for (const delayMs of [4000, 15000]) {
    const tSweep = setTimeout(async () => {
      if (!primaryHubLease.isValid()) return;
      const seenOwners = new Set();
      for (const rec of activeNodes.values()) {
        if (rec && rec.ownerId && String(rec.nodeId || "").startsWith("nd_ghr_") && rec.ws && rec.ws.readyState === 1) {
          seenOwners.add(String(rec.ownerId));
        }
      }
      for (const oid of seenOwners) {
        await autoAttachLiveGithubRunnerIfNeeded(oid).catch(() => {});
      }
    }, delayMs);
    if (typeof tSweep.unref === "function") tSweep.unref();
  }

  if (!reconciliationTimer) {
    reconciliationTimer = setInterval(() => {
      if (!primaryHubLease.isValid()) return;
      reconcileGithubWorkflowRunsOnce().catch(() => {});
    }, 30000);
    if (typeof reconciliationTimer.unref === "function") reconciliationTimer.unref();
  }
  if (!scheduleTickTimer) {
    scheduleTickTimer = setInterval(() => {
      processScheduledGithubWindowsOnce().catch(() => {});
    }, 30000);
    if (typeof scheduleTickTimer.unref === "function") scheduleTickTimer.unref();
  }
}

async function reconcileGithubWorkflowRunsForUserDoc(u, opts) {
  const o = opts || {};
  if (!u || !u.githubIntegration || !u.githubIntegration.connected) return { checked: 0, updated: 0, rateLimitBackoffUntil: null };
  const gh = u.githubIntegration;
  const token = gh.tokenEnc ? decryptSecret(gh.tokenEnc, "github-token") : null;
  if (!token) return { checked: 0, updated: 0, rateLimitBackoffUntil: null };
  const activeStatuses = ["created", "dispatching", "dispatched", "queued", "running", "connected", "hydrating", "verified", "active", "rotating", "disconnected", "termination_pending"];
  const batchSize = Math.max(1, Math.min(100, Number(o.batchSize || 20)));
  const maxBatches = Math.max(1, Math.min(50, Number(o.maxBatches || 25)));
  async function fetchOpenRunBatch(cursorDoc) {
    const q = { ownerId: u._id, status: { $in: activeStatuses } };
    if (cursorDoc && cursorDoc._id !== undefined && cursorDoc._id !== null) {
      if (cursorDoc.updatedAt) {
        q.$or = [
          { updatedAt: { $gt: cursorDoc.updatedAt } },
          { updatedAt: cursorDoc.updatedAt, _id: { $gt: cursorDoc._id } }
        ];
      } else {
        q._id = { $gt: cursorDoc._id };
      }
    }
    let cur = GithubWorkflowRun.find(q);
    if (cur && typeof cur.sort === "function") cur = cur.sort({ updatedAt: 1, _id: 1 });
    if (cur && typeof cur.limit === "function") cur = cur.limit(batchSize);
    const rows = (cur && typeof cur.lean === "function")
      ? await cur.lean().catch(() => [])
      : await Promise.resolve(cur).catch(() => []);
    return Array.isArray(rows) ? rows : [];
  }
  const openRuns = [];
  const seenRunIds = new Set();
  let cursorDoc = null;
  for (let b = 0; b < maxBatches; b++) {
    const batch = await fetchOpenRunBatch(cursorDoc);
    if (!batch.length) break;
    let addedInBatch = 0;
    for (const doc of batch) {
      const idKey = doc && doc._id !== undefined ? String(doc._id) : null;
      if (idKey && seenRunIds.has(idKey)) continue;
      if (idKey) seenRunIds.add(idKey);
      openRuns.push(doc);
      addedInBatch++;
    }
    cursorDoc = batch[batch.length - 1];
    if (batch.length < batchSize || addedInBatch === 0) break;
  }
  if (!openRuns.length) return { checked: 0, updated: 0, rateLimitBackoffUntil: null };

  const owner = gh.repoOwner || gh.username;
  const repoName = gh.repoName || "redrelay-cloud-runner";
  const oKey = String(u._id);
  const { recordGithubSyncStatus } = require("./node-status-resolver");
  if (!o.force && (ghRateLimitUntil.get(oKey) || 0) > Date.now()) {
    const untilIso = new Date(ghRateLimitUntil.get(oKey)).toISOString();
    recordGithubSyncStatus(oKey, { rateLimitBackoffUntil: untilIso });
    return { checked: openRuns.length, updated: 0, skippedRateLimit: true, rateLimitBackoffUntil: untilIso };
  }

  let apiRes;
  try {
    apiRes = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs?per_page=30");
  } catch (apiErr) {
    const upSt = (apiErr && (apiErr.upstreamStatus || apiErr.statusCode)) || 0;
    let backoffIso = null;
    if (upSt === 403 || upSt === 429) {
      const waitMs = (apiErr && apiErr.retryAfterMs) ? Math.min(15 * 60 * 1000, apiErr.retryAfterMs) : 5 * 60 * 1000;
      const untilMs = Date.now() + waitMs;
      ghRateLimitUntil.set(oKey, untilMs);
      backoffIso = new Date(untilMs).toISOString();
    }
    recordGithubSyncStatus(oKey, { lastSyncError: String((apiErr && apiErr.message) || "GitHub API error").slice(0, 200), rateLimitBackoffUntil: backoffIso });
    if (o.throwOnApiError) throw apiErr;
    return { checked: openRuns.length, updated: 0, error: apiErr.message, rateLimitBackoffUntil: backoffIso };
  }

  recordGithubSyncStatus(oKey, {
    lastSyncAt: new Date().toISOString(),
    lastSyncError: null,
    rateLimitRemaining: apiRes && apiRes.rateLimitRemaining !== undefined ? apiRes.rateLimitRemaining : null,
    rateLimitResetAt: apiRes && apiRes.rateLimitResetAt ? apiRes.rateLimitResetAt : null,
    rateLimitBackoffUntil: null
  });

  const ghRuns = (apiRes && apiRes.data && Array.isArray(apiRes.data.workflow_runs)) ? apiRes.data.workflow_runs : [];
  const claimedGhIds = new Set(openRuns.map((x) => x.githubRunId).filter(Boolean).map(String));
  let updated = 0;

  for (const lr of openRuns) {
    let match = lr.githubRunId ? ghRuns.find((x) => String(x.id) === String(lr.githubRunId)) : null;

    // Exact run-ID fallback lookup if persisted githubRunId scrolled past page 1
    let directLookupError = false;
    const ownerRateLimitedNow = !o.force && (ghRateLimitUntil.get(oKey) || 0) > Date.now();
    if (!match && lr.githubRunId && !o.skipDirectLookup && ownerRateLimitedNow) {
      directLookupError = true;
    } else if (!match && lr.githubRunId && !o.skipDirectLookup) {
      try {
        const directRes = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs/" + encodeURIComponent(String(lr.githubRunId)));
        if (directRes && directRes.data && directRes.data.id) match = directRes.data;
      } catch (dirErr) {
        if (dirErr && dirErr.upstreamStatus === 404) {
          await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "expired", endedAt: new Date(), errorMessage: "Workflow run not found on GitHub (404)" } }).catch(() => {});
          updated++;
          continue;
        }
        // Transient API / rate-limit / network failure: preserve run state & do NOT expire it!
        directLookupError = true;
        const upSt = (dirErr && (dirErr.upstreamStatus || dirErr.statusCode)) || 0;
        let backoffIso = null;
        if (upSt === 403 || upSt === 429) {
          const waitMs = (dirErr && dirErr.retryAfterMs) ? Math.min(15 * 60 * 1000, dirErr.retryAfterMs) : 5 * 60 * 1000;
          const untilMs = Date.now() + waitMs;
          ghRateLimitUntil.set(oKey, untilMs);
          backoffIso = new Date(untilMs).toISOString();
        }
        recordGithubSyncStatus(oKey, {
          lastSyncError: String((dirErr && dirErr.message) || "Direct run lookup failed").slice(0, 200),
          rateLimitBackoffUntil: backoffIso
        });
      }
    }

    if (!match && !lr.githubRunId && lr.startedAt) {
      const startMs = new Date(lr.startedAt).getTime();
      match = ghRuns.find((x) => {
        if (claimedGhIds.has(String(x.id))) return false;
        const cMs = x.created_at ? new Date(x.created_at).getTime() : 0;
        return cMs >= (startMs - 15000) && cMs <= (startMs + 120000);
      }) || null;
      if (match) {
        claimedGhIds.add(String(match.id));
        await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { githubRunId: String(match.id), runUrl: String(match.html_url || "") } }).catch(() => {});
        updated++;
      }
    }

    if (!match) {
      if (directLookupError) continue;
      const nowMs = Date.now();
      const startedMs = lr.startedAt ? new Date(lr.startedAt).getTime() : 0;
      const plannedEndMs = lr.plannedEndsAt ? new Date(lr.plannedEndsAt).getTime() : 0;
      if (["created", "dispatching", "dispatched", "queued"].includes(lr.status) && startedMs && (nowMs - startedMs) > 12 * 60 * 1000) {
        await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "timed_out", endedAt: new Date(), errorMessage: "Run never appeared in GitHub Actions within 12m" } }).catch(() => {});
        updated++;
      } else if (plannedEndMs && nowMs > plannedEndMs + 20 * 60 * 1000) {
        await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "expired", endedAt: new Date(), errorMessage: "Run exceeded planned runtime window without API match" } }).catch(() => {});
        updated++;
      }
      continue;
    }

    if (match.status === "completed") {
      const concl = String(match.conclusion || "");
      const nextSt = concl === "success" ? "ended" : concl === "cancelled" ? "cancelled" : concl === "timed_out" ? "timed_out" : "failed";
      await GithubWorkflowRun.updateOne(
        { _id: lr._id },
        { $set: { status: nextSt, conclusion: concl, runUrl: String(match.html_url || lr.runUrl || ""), terminationConfirmed: true, terminationConfirmedAt: new Date(), terminationSource: "github_api", endedAt: new Date() } }
      ).catch(() => {});
      updated++;
    } else if (match.status === "queued" && ["created", "dispatching", "dispatched"].includes(lr.status)) {
      await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "queued", runUrl: String(match.html_url || lr.runUrl || "") } }).catch(() => {});
      updated++;
    } else if (match.status === "in_progress" && ["created", "dispatching", "dispatched", "queued"].includes(lr.status)) {
      await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "running", runUrl: String(match.html_url || lr.runUrl || "") } }).catch(() => {});
      updated++;
    }
  }
  return { checked: openRuns.length, updated, rateLimitBackoffUntil: (ghRateLimitUntil.get(oKey) || 0) > Date.now() ? new Date(ghRateLimitUntil.get(oKey)).toISOString() : null };
}

async function reconcileGithubWorkflowRunsForOwner(ownerId) {
  const u = await User.findById(ownerId).select("_id githubIntegration").lean().catch(() => null);
  return reconcileGithubWorkflowRunsForUserDoc(u, { throwOnApiError: true });
}

async function reconcileGithubWorkflowRunsOnce() {
  const users = await User.find({ "githubIntegration.connected": true }).select("_id githubIntegration").lean().catch(() => []);
  for (const u of users) {
    await reconcileGithubWorkflowRunsForUserDoc(u, { throwOnApiError: false });
  }
}
function stopGithubOrchestrator() {
  if (reconciliationTimer) { clearInterval(reconciliationTimer); reconciliationTimer = null; }
  if (scheduleTickTimer) { clearInterval(scheduleTickTimer); scheduleTickTimer = null; }
}

module.exports = {
  CANONICAL_GH_DEVICE_ID,
  WORKFLOW_PROFILES,
  pickRandomRuntime,
  buildDynamicWorkflowBundle,
  ensureCanonicalGithubNode,
  consolidateLegacyGithubNodes,
  dispatchGithubRunnerForUser,
  reconcileGithubWorkflowRunsOnce,
  reconcileGithubWorkflowRunsForOwner,
  resolveWorkflowProfile,
  sanitizeRunnerMemory,
  normalizeScheduledWindows,
  sanitizeGithubRepoName,
  validateGithubRepoTarget,
  assertGithubRepoOwnership,
  isRedRelayManagedRepo,
  detectWorkflowDrift,
  decodeGithubContent,
  WORKFLOW_TEMPLATE_VERSION,
  attachGithubRoutes,
  autoAttachLiveGithubRunnerIfNeeded,
  onGithubNodeOnline,
  shouldHubFenceDisconnectedPrevRunner,
  selectBestLiveGithubRunner,
  handleGithubRunnerOffline,
  initGithubOrchestrator,
  stopGithubOrchestrator,
  _getPendingRotationsForTest: () => pendingBlueGreenRotations,
  _getRateLimitMapForTest: () => ghRateLimitUntil
};
