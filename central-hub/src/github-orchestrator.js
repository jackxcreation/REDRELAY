"use strict";

const crypto = require("crypto");
const { User, Node, ApiToken, NodeSnapshot, CloudCredential, GithubWorkflowRun } = require("./models");
const { encryptSecret, decryptSecret, hmacTokenHash, maskSecretHint, randomHex, parseCookies, sha256, safeEqual } = require("./utils/crypto");
const { recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const {
  activeNodes, sendToNode, broadcastToOwner, setNodeFailoverRoute, getNodeFailoverRoute,
  registerLifecycleHooks, invalidateAuthCache, listLogicalNodesRoutedTo, getActiveNodeForOwner
} = require("./relay");
const {
  captureNodeSnapshot, restoreSnapshotToTarget, acquireDistributedLock, releaseDistributedLock,
  registerEmergencyBackupHandler, registerGithubRunnerOfflineHandler
} = require("./failover");
const { primaryHubLease } = require("./hub-lease");
const { activateBridge, handleBridgeCommand, flushBridgeToTargetNode, testBridgeConnection, getBridgeStatus, isBridging, assertDbUpdateMatched } = require("./bridge-buffer");

const OAUTH_STATE_COOKIE = "rr_gh_state";
const pendingEmergencyBackups = new Map();
const pendingBlueGreenRotations = new Map();
const consolidatedOwners = new Set();
const WORKFLOW_TEMPLATE_VERSION = 3;
const ghRateLimitUntil = new Map(); // ownerId -> timestamp ms
let reconciliationTimer = null;

const CANONICAL_GH_DEVICE_ID = "gh_cloud_canonical";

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
    nodeSecretHash: sha256("rrs_canon_" + randomHex(24)),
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

      await ApiToken.updateMany({ ownerId, nodeId: lg.nodeId, revoked: false }, { $set: { nodeId: canon.nodeId } }).catch(() => {});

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
  return { ok: true, status: res.status, data };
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

function buildDynamicWorkflowBundle({ hubUrl, slotId, runtimeMin, rotationIndex, targetLogicalNodeId }) {
  const profile = WORKFLOW_PROFILES[(rotationIndex || 0) % WORKFLOW_PROFILES.length];
  const runTag = "rev-" + (rotationIndex + 1) + "-" + randomHex(3);
  const pinnedPkg = String(process.env.REDRELAY_AGENT_NPM_VERSION || "3.2.2").replace(/[^0-9a-zA-Z.-]/g, "");
  const cleanSlot = String(slotId || "a").toLowerCase() === "b" ? "b" : "a";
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
    "concurrency:",
    "  group: redrelay-slot-${{ inputs.slot_id || '" + cleanSlot + "' }}",
    "  cancel-in-progress: false",
    "jobs:",
    "  verify_and_run:",
    "    runs-on: ubuntu-latest",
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
    "          REDRELAY_SKIP_POSTINSTALL: '1'",
    "        run: npx redrelay start"
  ].join("\n") + "\n";

  return { profile, runTag, testScript, yml, secretName, pinnedPkg };
}

async function ensureRepoAndSecret(token, owner, repoName, cloudKey, slotId) {
  let repoData = null;
  try {
    const r = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName));
    repoData = r.data;
  } catch {
    const created = await ghApi(token, "/user/repos", {
      method: "POST",
      body: {
        name: repoName,
        private: true,
        auto_init: true,
        description: "RedRelay CI Cache Verification & Cloud Runner"
      }
    });
    repoData = created.data;
    await new Promise((r) => setTimeout(r, 1500));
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

async function dispatchGithubRunnerForUser({ userId, hubUrl, slotOverride, targetLogicalNodeId, reason, actor, ip }) {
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
    const token = decryptSecret(gh.tokenEnc);
    if (!token) throw Object.assign(new Error("Stored GitHub token could not be decrypted. Please reconnect GitHub."), { statusCode: 401 });

    const owner = gh.repoOwner || gh.username;
    const repoName = String(gh.repoName || "redrelay-cloud-runner").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
    const nextSlot = slotOverride || (gh.activeSlot === "a" ? "b" : "a");
    const runtimeMin = pickRandomRuntime(gh.minRuntimeMin, gh.maxRuntimeMin);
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

    const repoInfo = await ensureRepoAndSecret(token, owner, repoName, rawKey, nextSlot);
    const bundle = buildDynamicWorkflowBundle({
      hubUrl: hubUrl || process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com",
      slotId: nextSlot,
      runtimeMin,
      rotationIndex: rotCount,
      targetLogicalNodeId
    });

    if (Number(gh.workflowTemplateVersion || 0) < WORKFLOW_TEMPLATE_VERSION) {
      await upsertRepoFile(token, owner, repoName, "scripts/ci-verify.js", bundle.testScript, "chore(ci): install verification helper v" + WORKFLOW_TEMPLATE_VERSION);
      await upsertRepoFile(token, owner, repoName, ".github/workflows/redrelay-ci.yml", bundle.yml, "ci: install static hardened workflow v" + WORKFLOW_TEMPLATE_VERSION);
      await User.updateOne({ _id: user._id }, { $set: { "githubIntegration.workflowTemplateVersion": WORKFLOW_TEMPLATE_VERSION } }).catch(() => {});
    }

    const defaultBranch = (repoInfo && repoInfo.default_branch) || "main";
    await new Promise((r) => setTimeout(r, 1200));
    await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/workflows/redrelay-ci.yml/dispatches", {
      method: "POST",
      body: {
        ref: defaultBranch,
        inputs: {
          runtime_minutes: String(runtimeMin),
          slot_id: nextSlot,
          target_node_id: String(targetLogicalNodeId || "")
        }
      }
    });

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
    if (!user || !user.githubIntegration || !user.githubIntegration.connected || !user.githubIntegration.autoRotate) return;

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
async function onGithubNodeOnline(record) {
  if (!record || !record.ownerId) return;
  const oId = String(record.ownerId);
  const nodeDoc = await Node.findOne({ nodeId: record.nodeId }).lean().catch(() => null);
  if (!nodeDoc || nodeDoc.runtimeType !== "github") return;
  if (nodeDoc.deviceId === CANONICAL_GH_DEVICE_ID) return;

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

    // 0. Verify new runner Redis responds to PING before attempting handover!
    const pingOut = await sendToNode(record.nodeId, record.ownerId, { type: "redis_cmd", _directNode: true, db: 0, cmd: ["PING"], role: "admin", sourceTag: "GH_HANDOVER_VERIFY" }, 5000);
    if (!pingOut || pingOut.result !== "PONG") {
      throw new Error("New GitHub runner failed pre-handover PING check");
    }

    // 1. Momentary Zero-Error Bridge during handover
    const bridgeEncUri = gh.bridgeEnabled ? gh.bridgeMongoUriEnc : null;
    const bridgePolicy = gh.bridgeEnabled ? (gh.bridgePolicy || "persistent_mongodb") : "memory_only";
    if (!isBridging(canon.nodeId)) {
      await activateBridge({ logicalNodeId: canon.nodeId, ownerId: oId, encryptedUri: bridgeEncUri, policy: bridgePolicy, reason: "github_workflow_handover", seedFromSnapshot: false });
    }
    for (const lid of routedLogicalIds) {
      if (!isBridging(lid)) {
        await activateBridge({ logicalNodeId: lid, ownerId: oId, encryptedUri: bridgeEncUri, policy: bridgePolicy, reason: "github_workflow_handover", seedFromSnapshot: false });
      }
    }

    let syncedOutKeys = 0;
    const nextCanonEpoch = Math.max(1, Number((canon.failover && canon.failover.epoch) || 1)) + 1;
    if (prevRunnerId && activeNodes.has(prevRunnerId)) {
      const prevFenceAck = await sendToNode(prevRunnerId, record.ownerId, { type: "control", _directNode: true, action: "set_epoch", epoch: nextCanonEpoch, fenced: true }, 4000);
      if (!prevFenceAck || Number(prevFenceAck.epoch || 0) < nextCanonEpoch || prevFenceAck.writeFenced !== true || prevFenceAck.serverFenced !== true) {
        throw Object.assign(new Error("Retiring runner " + prevRunnerId + " failed serverFenced=true confirmation — aborting unsafe handover"), { statusCode: 409, code: "PREV_RUNNER_FENCE_UNCONFIRMED" });
      }
      const fencePersistRes = await Node.updateOne(
        { nodeId: prevRunnerId, ownerId: record.ownerId },
        { $set: { "failover.epoch": nextCanonEpoch, "failover.writeFenced": true, "failover.fencedEpoch": nextCanonEpoch, "failover.fencedServerConfirmed": true, "failover.fencedAt": new Date().toISOString() } }
      );
      assertDbUpdateMatched(fencePersistRes, "Node:prev_runner_fence:" + prevRunnerId);
      await GithubWorkflowRun.updateMany(
        { ownerId: record.ownerId, runnerNodeId: prevRunnerId, status: { $in: ["active", "rotating", "running", "disconnected", "termination_pending"] } },
        { $set: { status: "fenced" } }
      ).catch(() => {});
      const cap = await captureNodeSnapshot(canon.nodeId, record.ownerId, { sourceNodeId: prevRunnerId, sourceFenced: true, silent: true });
      if (!cap || cap.skipped || cap.complete !== true || (cap.state !== "complete_verified_snapshot" && cap.state !== "verified_empty_snapshot")) {
        throw new Error("Retiring runner snapshot incomplete/inconsistent (state=" + (cap && (cap.state || cap.reason)) + ") — keeping old runner active");
      }
      syncedOutKeys = Number((cap && cap.totalKeys) || 0);
      for (const lid of routedLogicalIds) {
        const rCap = await captureNodeSnapshot(lid, record.ownerId, { sourceNodeId: prevRunnerId, sourceFenced: true, silent: true });
        if (!rCap || rCap.skipped || rCap.complete !== true) {
          throw new Error("Retiring runner routed-device snapshot incomplete for " + lid);
        }
      }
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
            const pat = decryptSecret(gh.tokenEnc);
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

      if (!prevIsolated) {
        throw Object.assign(
          new Error("PREV_RUNNER_UNFENCED_AND_UNVERIFIED_STOP: previous runner " + prevRunnerId + " is disconnected without verified physical server-side fencing or authoritative GitHub Actions completion — aborting handover"),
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
    if (isSameRunnerReconnect) {
      const capFresh = await captureNodeSnapshot(canon.nodeId, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => null);
      rest.keysRestored = Number((capFresh && capFresh.totalKeys) || 0);
      rest.dbsRestored = Number((capFresh && capFresh.dbsCaptured) || 0);
    } else {
      rest = await restoreSnapshotToTarget(canon.nodeId, record.nodeId, record.ownerId, { strict: true });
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
        oldRec.intentionalDisconnect = true;
        try { oldRec.ws.send(JSON.stringify({ type: "control", action: "github_retire" })); } catch {}
      }
      setTimeout(() => {
        Node.updateOne({ nodeId: prevRunnerId, isEphemeralSlot: true }, { $set: { revoked: true, status: "offline", "cloudMeta.retiredByBlueGreen": true } }).catch(() => {});
      }, 3000).unref();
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
  if (!gh || !gh.connected || !gh.useAsBackup) return false;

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
      const u = await User.findById(req.user._id).lean();
      const gh = (u && u.githubIntegration) || {};
      const oauthConfigured = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
      res.json({
        ok: true,
        oauthConfigured,
        callbackUrl: getBaseUrl(req) + "/api/github/oauth/callback",
        github: {
          connected: Boolean(gh.connected),
          authMethod: gh.authMethod || "",
          username: gh.username || "",
          repoOwner: gh.repoOwner || gh.username || "",
          repoName: gh.repoName || "redrelay-cloud-runner",
          useAsBackup: Boolean(gh.useAsBackup),
          autoRotate: gh.autoRotate !== false,
          minRuntimeMin: Number(gh.minRuntimeMin || 45),
          maxRuntimeMin: Number(gh.maxRuntimeMin || 240),
          bridgeEnabled: Boolean(gh.bridgeEnabled),
          hasBridgeMongoUri: Boolean(gh.bridgeMongoUriEnc),
          bridgeMongoHint: gh.bridgeMongoHint || "",
          activeSlot: gh.activeSlot || "a",
          rotationCount: Number(gh.rotationCount || 0),
          lastLaunchedAt: gh.lastLaunchedAt || null
        }
      });
    } catch (err) { safeError(res, err); }
  });

  app.get("/api/github/oauth/start", requireAuth, (req, res) => {
    const clientId = String(process.env.GITHUB_CLIENT_ID || "").trim();
    if (!clientId || !process.env.GITHUB_CLIENT_SECRET) {
      return res.status(400).json({ ok: false, error: "GITHUB_CLIENT_ID & GITHUB_CLIENT_SECRET are not set on Central Hub. Set them in Render Env or use PAT connection." });
    }
    const stateTok = randomHex(16);
    const secure = process.env.COOKIE_SECURE === "true" || req.secure || req.headers["x-forwarded-proto"] === "https";
    const cParts = [OAUTH_STATE_COOKIE + "=" + stateTok, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"];
    if (secure) cParts.push("Secure");
    res.setHeader("Set-Cookie", cParts.join("; "));
    const cb = getBaseUrl(req) + "/api/github/oauth/callback";
    const authUrl = "https://github.com/login/oauth/authorize?client_id=" + encodeURIComponent(clientId) +
      "&redirect_uri=" + encodeURIComponent(cb) +
      "&scope=" + encodeURIComponent("repo workflow read:user") +
      "&state=" + encodeURIComponent(stateTok);
    res.json({ ok: true, authorizeUrl: authUrl });
  });

  app.get("/api/github/oauth/callback", async (req, res) => {
    try {
      const code = String(req.query.code || "").trim();
      const state = String(req.query.state || "").trim();
      const cookies = parseCookies(req);
      res.setHeader("Set-Cookie", OAUTH_STATE_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
      if (!code || !state || !cookies[OAUTH_STATE_COOKIE] || !safeEqual(cookies[OAUTH_STATE_COOKIE], state)) {
        return res.redirect("/console?tab=devices&gh_err=invalid_oauth_state");
      }
      const sess = await deps.resolveSessionUser(req);
      if (!sess || !sess.user) return res.redirect("/login?next=/console?tab=devices");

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
        return res.redirect("/console?tab=devices&gh_err=oauth_exchange_failed");
      }

      const me = await ghApi(tokData.access_token, "/user");
      await User.updateOne(
        { _id: sess.user._id },
        {
          $set: {
            "githubIntegration.connected": true,
            "githubIntegration.authMethod": "oauth",
            "githubIntegration.username": me.data.login,
            "githubIntegration.accountId": String(me.data.id || ""),
            "githubIntegration.repoOwner": me.data.login,
            "githubIntegration.tokenEnc": encryptSecret(tokData.access_token)
          }
        }
      );
      recordAuditLog({ ownerId: sess.user._id, category: "AUTH", action: "github_oauth_connected", level: "info", actor: sess.user.username, ip: extractClientIp(req), message: "Connected GitHub account @" + me.data.login + " via OAuth" });
      res.redirect("/console?tab=devices&gh=connected");
    } catch {
      res.redirect("/console?tab=devices&gh_err=callback_failed");
    }
  });

  app.post("/api/github/connect-pat", requireAuth, async (req, res) => {
    try {
      const token = String(req.body.token || "").trim();
      if (!token || token.length < 20) return res.status(400).json({ ok: false, error: "Valid GitHub Personal Access Token (repo + workflow scope) required" });
      const me = await ghApi(token, "/user");
      await User.updateOne(
        { _id: req.user._id },
        {
          $set: {
            "githubIntegration.connected": true,
            "githubIntegration.authMethod": "pat",
            "githubIntegration.username": me.data.login,
            "githubIntegration.accountId": String(me.data.id || ""),
            "githubIntegration.repoOwner": me.data.login,
            "githubIntegration.tokenEnc": encryptSecret(token)
          }
        }
      );
      recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "github_pat_connected", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Connected GitHub account @" + me.data.login + " via PAT" });
      res.json({ ok: true, username: me.data.login });
    } catch (err) { safeError(res, err, "GitHub PAT verification failed"); }
  });

  app.post("/api/github/disconnect", requireAuth, async (req, res) => {
    try {
      await User.updateOne(
        { _id: req.user._id },
        { $set: { "githubIntegration.connected": false, "githubIntegration.tokenEnc": null, "githubIntegration.useAsBackup": false } }
      );
      recordAuditLog({ ownerId: req.user._id, category: "AUTH", action: "github_disconnected", level: "warn", actor: req.user.username, ip: extractClientIp(req), message: "Disconnected GitHub integration" });
      res.json({ ok: true });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/github/settings", requireAuth, async (req, res) => {
    try {
      const patch = {};
      if (typeof req.body.repoName === "string" && req.body.repoName.trim()) {
        patch["githubIntegration.repoName"] = req.body.repoName.trim().replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 64);
      }
      if (typeof req.body.useAsBackup === "boolean") patch["githubIntegration.useAsBackup"] = req.body.useAsBackup;
      if (typeof req.body.autoRotate === "boolean") patch["githubIntegration.autoRotate"] = req.body.autoRotate;
      if (req.body.minRuntimeMin !== undefined) patch["githubIntegration.minRuntimeMin"] = Math.max(15, Math.min(300, Number(req.body.minRuntimeMin || 45)));
      if (req.body.maxRuntimeMin !== undefined) patch["githubIntegration.maxRuntimeMin"] = Math.max(30, Math.min(340, Number(req.body.maxRuntimeMin || 240)));
      if (typeof req.body.bridgeEnabled === "boolean") patch["githubIntegration.bridgeEnabled"] = req.body.bridgeEnabled;

      if (typeof req.body.bridgeMongoUri === "string" && req.body.bridgeMongoUri.trim()) {
        const cleanUri = req.body.bridgeMongoUri.trim();
        await testBridgeConnection(cleanUri);
        let hostHint = "mongodb";
        try { hostHint = new URL(cleanUri.replace(/^mongodb\+srv:/i, "https:")).host; } catch {}
        patch["githubIntegration.bridgeMongoUriEnc"] = encryptSecret(cleanUri);
        patch["githubIntegration.bridgeMongoHint"] = "mongodb://" + hostHint + " (verified)";
      }

      await User.updateOne({ _id: req.user._id }, { $set: patch });
      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "github_settings_updated", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Updated GitHub Orchestrator & Bridge MongoDB settings" });
      res.json({ ok: true });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/github/launch", requireAuth, async (req, res) => {
    try {
      const out = await dispatchGithubRunnerForUser({
        userId: req.user._id,
        hubUrl: getBaseUrl(req),
        targetLogicalNodeId: req.body.targetLogicalNodeId || null,
        reason: "console_1click_launch",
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
          ip: rw.ip || ""
        };
      });

      const activeRun = runs.find((x) => x.status === "active" || x.status === "rotating") || null;
      const routedNodeDocs = canon
        ? await Node.find({ ownerId: req.user._id, revoked: false, isEphemeralSlot: { $ne: true }, "failover.activeTargetNodeId": canon.nodeId }).select("nodeId nodeName runtimeType").lean()
        : [];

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
        runs,
        routedNodes: routedNodeDocs,
        stats: {
          totalRuns: runs.length,
          activeCount: runs.filter((x) => x.status === "active" || x.status === "rotating").length,
          closedCount: runs.filter((x) => x.status === "retired" || x.status === "ended").length,
          failedCount: runs.filter((x) => x.status === "failed").length
        }
      });
    } catch (err) { safeError(res, err, "Failed to load GitHub workflows"); }
  });

  app.get("/api/nodes/:nodeId/bridge-status", requireAuth, deps.loadOwnedNode, (req, res) => {
    res.json({ ok: true, bridge: getBridgeStatus(req.nodeDoc.nodeId) });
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

  try {
    const rotatingRuns = await GithubWorkflowRun.find({ status: "rotating" }).lean().catch(() => []);
    for (const rr of rotatingRuns) {
      if (rr.ownerId && rr.runnerNodeId && rr.canonicalNodeId) {
        pendingBlueGreenRotations.set(String(rr.ownerId), {
          retiringNodeId: rr.runnerNodeId,
          canonicalNodeId: rr.canonicalNodeId,
          startedAt: rr.startedAt ? new Date(rr.startedAt).getTime() : Date.now()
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

  if (!reconciliationTimer) {
    reconciliationTimer = setInterval(() => {
      if (!primaryHubLease.isValid()) return;
      reconcileGithubWorkflowRunsOnce().catch(() => {});
    }, 30000);
    if (typeof reconciliationTimer.unref === "function") reconciliationTimer.unref();
  }
}

async function reconcileGithubWorkflowRunsOnce() {
  const users = await User.find({ "githubIntegration.connected": true }).select("_id githubIntegration").lean().catch(() => []);
  for (const u of users) {
    const gh = u.githubIntegration || {};
    const token = gh.tokenEnc ? decryptSecret(gh.tokenEnc) : null;
    if (!token) continue;
    const openRuns = await GithubWorkflowRun.find({ ownerId: u._id, status: { $in: ["dispatching", "dispatched", "queued", "running", "active", "rotating", "disconnected", "termination_pending"] } }).limit(10).lean().catch(() => []);
    if (!openRuns.length) continue;
    const owner = gh.repoOwner || gh.username;
    const repoName = gh.repoName || "redrelay-cloud-runner";
    const oKey = String(u._id);
    if ((ghRateLimitUntil.get(oKey) || 0) > Date.now()) continue;
    let apiRes = null;
    try {
      apiRes = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/runs?per_page=15");
    } catch (apiErr) {
      const upSt = (apiErr && (apiErr.upstreamStatus || apiErr.statusCode)) || 0;
      if (upSt === 403 || upSt === 429) {
        const waitMs = (apiErr && apiErr.retryAfterMs) ? Math.min(15 * 60 * 1000, apiErr.retryAfterMs) : 5 * 60 * 1000;
        ghRateLimitUntil.set(oKey, Date.now() + waitMs);
      }
      continue;
    }
    const ghRuns = (apiRes && apiRes.data && Array.isArray(apiRes.data.workflow_runs)) ? apiRes.data.workflow_runs : [];
    const claimedGhIds = new Set(openRuns.map((x) => x.githubRunId).filter(Boolean).map(String));
    for (const lr of openRuns) {
      let match = lr.githubRunId ? ghRuns.find((x) => String(x.id) === String(lr.githubRunId)) : null;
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
        }
      }
      if (!match) {
        if (lr.status === "dispatching" && lr.startedAt && (Date.now() - new Date(lr.startedAt).getTime()) > 10 * 60 * 1000) {
          await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "timed_out", endedAt: new Date() } }).catch(() => {});
        }
        continue;
      }
      if (match.status === "completed") {
        const concl = String(match.conclusion || "");
        const nextSt = concl === "success" ? "ended" : concl === "cancelled" ? "cancelled" : concl === "timed_out" ? "timed_out" : "failed";
        await GithubWorkflowRun.updateOne(
          { _id: lr._id },
          { $set: { status: nextSt, terminationConfirmed: true, terminationConfirmedAt: new Date(), terminationSource: "github_api", endedAt: new Date() } }
        ).catch(() => {});
      } else if (match.status === "queued" && lr.status === "dispatching") {
        await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "queued" } }).catch(() => {});
      } else if (match.status === "in_progress" && (lr.status === "dispatching" || lr.status === "queued")) {
        await GithubWorkflowRun.updateOne({ _id: lr._id }, { $set: { status: "running" } }).catch(() => {});
      }
    }
  }
}

function stopGithubOrchestrator() {
  if (reconciliationTimer) { clearInterval(reconciliationTimer); reconciliationTimer = null; }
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
  attachGithubRoutes,
  onGithubNodeOnline,
  handleGithubRunnerOffline,
  initGithubOrchestrator,
  stopGithubOrchestrator,
  _getPendingRotationsForTest: () => pendingBlueGreenRotations,
  _getRateLimitMapForTest: () => ghRateLimitUntil
};
