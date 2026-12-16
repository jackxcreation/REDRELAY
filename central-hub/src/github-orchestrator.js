"use strict";

const crypto = require("crypto");
const { User, Node, CloudCredential } = require("./models");
const { encryptSecret, decryptSecret, hmacTokenHash, maskSecretHint, randomHex, parseCookies } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { activeNodes, sendToNode, broadcastToOwner, setNodeFailoverRoute, getNodeFailoverRoute, registerLifecycleHooks } = require("./relay");
const { captureNodeSnapshot, restoreSnapshotToTarget, registerEmergencyBackupHandler } = require("./failover");
const { activateBridge, handleBridgeCommand, flushBridgeToTargetNode, testBridgeConnection, getBridgeStatus, isBridging } = require("./bridge-buffer");

const OAUTH_STATE_COOKIE = "rr_gh_state";
const pendingEmergencyBackups = new Map(); // ownerId -> { logicalNodeId, startedAt }
const pendingBlueGreenRotations = new Map(); // ownerId -> { retiringNodeId, logicalNodeId, startedAt }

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
    throw Object.assign(new Error(msg), { statusCode: res.status === 401 ? 401 : 502 });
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
  let sha = undefined;
  try {
    const existing = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/contents/" + filePath);
    if (existing.data && existing.data.sha) sha = existing.data.sha;
  } catch {}
  await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/contents/" + filePath, {
    method: "PUT",
    body: {
      message: commitMsg,
      content: Buffer.from(contentStr, "utf8").toString("base64"),
      sha
    }
  });
}

function buildDynamicWorkflowBundle({ hubUrl, slotId, runtimeMin, rotationIndex, targetLogicalNodeId }) {
  const profile = WORKFLOW_PROFILES[(rotationIndex || 0) % WORKFLOW_PROFILES.length];
  const runTag = "rev-" + (rotationIndex + 1) + "-" + randomHex(3);
  const testScript = "// Auto-generated CI verification script (" + runTag + ")\n" +
    "// Profile: " + profile.label + "\n" +
    profile.checkScript + "\n";

  const yml = [
    "name: RedRelay CI & Cache Runner (" + profile.id + ")",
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
    "        default: '" + slotId + "'",
    "      target_node_id:",
    "        description: 'Optional logical node for emergency backup'",
    "        required: false",
    "        default: '" + (targetLogicalNodeId || "") + "'",
    "jobs:",
    "  verify_and_run:",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 350",
    "    steps:",
    "      - name: Checkout workspace (" + runTag + ")",
    "        uses: actions/checkout@v4",
    "      - name: Setup Node.js 20",
    "        uses: actions/setup-node@v4",
    "        with:",
    "          node-version: 20",
    "      - name: Run " + profile.label,
    "        run: node scripts/ci-verify.js",
    "      - name: Install RedRelay runtime",
    "        run: npm install --no-audit --no-fund redrelay",
    "      - name: Execute RedRelay Cloud Node (" + runTag + ")",
    "        env:",
    "          REDRELAY_CLOUD_KEY: ${{ secrets.REDRELAY_CLOUD_KEY }}",
    "          REDRELAY_HUB_URL: '" + hubUrl + "'",
    "          REDRELAY_SLOT_ID: ${{ inputs.slot_id || '" + slotId + "' }}",
    "          REDRELAY_TARGET_NODE_ID: ${{ inputs.target_node_id || '" + (targetLogicalNodeId || "") + "' }}",
    "          REDRELAY_MAX_RUNTIME_MIN: ${{ inputs.runtime_minutes || '" + runtimeMin + "' }}",
    "        run: npx redrelay start"
  ].join("\n") + "\n";

  return { profile, runTag, testScript, yml };
}

async function ensureRepoAndSecret(token, owner, repoName, cloudKey) {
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

  const pk = await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/secrets/public-key");
  const encryptedValue = await sealGithubSecret(pk.data.key, cloudKey);
  await ghApi(token, "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repoName) + "/actions/secrets/REDRELAY_CLOUD_KEY", {
    method: "PUT",
    body: {
      encrypted_value: encryptedValue,
      key_id: pk.data.key_id
    }
  });
  return repoData;
}

async function dispatchGithubRunnerForUser({ userId, hubUrl, slotOverride, targetLogicalNodeId, reason, actor, ip }) {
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

  // Create fresh Service-Scoped Level-2 CloudCredential locked to provider="github"
  const rawKey = "rrc_" + randomHex(24);
  await CloudCredential.create({
    credId: "cc_" + randomHex(8),
    ownerId: user._id,
    provider: "github",
    serviceName: "gh-" + repoName + "-" + nextSlot,
    secretHash: hmacTokenHash(rawKey),
    secretHint: maskSecretHint(rawKey),
    generation: rotCount + 1,
    status: "active",
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
  });

  const repoInfo = await ensureRepoAndSecret(token, owner, repoName, rawKey);
  const bundle = buildDynamicWorkflowBundle({
    hubUrl: hubUrl || process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com",
    slotId: nextSlot,
    runtimeMin,
    rotationIndex: rotCount,
    targetLogicalNodeId
  });

  await upsertRepoFile(token, owner, repoName, "scripts/ci-verify.js", bundle.testScript, "chore(ci): update " + bundle.profile.id + " verification (" + bundle.runTag + ")");
  await upsertRepoFile(token, owner, repoName, ".github/workflows/redrelay-ci.yml", bundle.yml, "ci: configure " + bundle.profile.label + " [" + bundle.runTag + "]");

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
    ownerId: user._id, category: "DEVICE", action: "github_workflow_dispatched",
    level: "info", actor: actor || user.username, ip: ip || "",
    message: "Dispatched GitHub runner [" + owner + "/" + repoName + ", slot=" + nextSlot + ", " + runtimeMin + "m, " + bundle.profile.id + "] (" + (reason || "manual") + ")"
  });

  return {
    ok: true,
    repo: owner + "/" + repoName,
    slotId: nextSlot,
    runtimeMin,
    profile: bundle.profile.id,
    runTag: bundle.runTag,
    actionsUrl: "https://github.com/" + owner + "/" + repoName + "/actions"
  };
}

// Called when a GitHub runner sends github_rotation_imminent (T - 3min before exit)
async function handleGithubRotationImminent(record) {
  if (!record || !record.ownerId) return;
  const oId = String(record.ownerId);
  if (pendingBlueGreenRotations.has(oId)) return;

  try {
    const user = await User.findById(oId).lean();
    if (!user || !user.githubIntegration || !user.githubIntegration.connected || !user.githubIntegration.autoRotate) return;

    // 1. Capture fresh encrypted snapshot before starting replacement
    await captureNodeSnapshot(record.nodeId, record.ownerId, { sourceNodeId: record.nodeId, silent: true }).catch(() => {});

    // 2. Track retiring node so as soon as replacement connects, we sync + flip + retire old!
    pendingBlueGreenRotations.set(oId, {
      retiringNodeId: record.nodeId,
      logicalNodeId: record.nodeId,
      startedAt: Date.now()
    });

    // 3. Dispatch replacement runner on opposite slot (Blue-Green Overlap: 0-second gap!)
    await dispatchGithubRunnerForUser({
      userId: oId,
      targetLogicalNodeId: record.nodeId,
      reason: "blue_green_auto_rotation",
      actor: "hub_orchestrator"
    });

    broadcastToOwner(oId, "failover_event", {
      mode: "blue_green_starting",
      logicalNodeId: record.nodeId,
      message: "Launching Blue-Green replacement GitHub runner before current slot retires..."
    });
  } catch (err) {
    pendingBlueGreenRotations.delete(oId);
    console.warn("[GitHubOrchestrator] Blue-Green rotation failed:", err.message);
  }
}

// Called when a newly booted GitHub runner comes ONLINE
async function onGithubNodeOnline(record) {
  if (!record || !record.ownerId) return;
  const oId = String(record.ownerId);
  const nodeDoc = await Node.findOne({ nodeId: record.nodeId }).lean().catch(() => null);
  if (!nodeDoc || nodeDoc.runtimeType !== "github") return;

  // Case A: Emergency Backup takeover for an offline Termux/Render node!
  const emerg = pendingEmergencyBackups.get(oId);
  if (emerg && emerg.logicalNodeId && emerg.logicalNodeId !== record.nodeId) {
    pendingEmergencyBackups.delete(oId);
    try {
      const rest = await restoreSnapshotToTarget(emerg.logicalNodeId, record.nodeId, record.ownerId);
      const origDoc = await Node.findOne({ nodeId: emerg.logicalNodeId, ownerId: record.ownerId }).lean().catch(() => null);
      const mergedMeta = Object.assign({}, nodeDoc.dbMeta || {}, (origDoc && origDoc.dbMeta) || {}, rest.restoredDbMeta || {});
      await Node.updateOne({ nodeId: record.nodeId }, { $set: { dbMeta: mergedMeta } }).catch(() => {});
      if (isBridging(emerg.logicalNodeId)) {
        await flushBridgeToTargetNode(emerg.logicalNodeId, record.nodeId, record.ownerId);
      }
      setNodeFailoverRoute(emerg.logicalNodeId, record.nodeId, record.ownerId, "github_emergency_backup");
      await Node.updateOne({ nodeId: emerg.logicalNodeId }, { $set: { "failover.activeTargetNodeId": record.nodeId, "failover.lastFailoverAt": new Date().toISOString(), "failover.lastFailoverReason": "github_emergency_backup" } }).catch(() => {});
      broadcastToOwner(oId, "failover_event", {
        mode: "github_backup_live",
        logicalNodeId: emerg.logicalNodeId,
        targetNodeId: record.nodeId,
        targetNodeName: nodeDoc.nodeName,
        message: "GitHub emergency backup runner is LIVE! Bridge keys flushed and connections switched seamlessly."
      });
    } catch (err) {
      console.warn("[GitHubOrchestrator] Emergency backup hydration error:", err.message);
    }
    return;
  }

  // Case B: Blue-Green Rotation completion!
  const rot = pendingBlueGreenRotations.get(oId);
  if (rot && rot.retiringNodeId && rot.retiringNodeId !== record.nodeId) {
    pendingBlueGreenRotations.delete(oId);
    try {
      // Activate Bridge momentarily (1-2s) while syncing final keys from retiring -> replacement
      const user = await User.findById(oId).lean();
      const gh = (user && user.githubIntegration) || {};
      if (gh.bridgeEnabled) {
        await activateBridge({ logicalNodeId: rot.logicalNodeId, ownerId: oId, encryptedUri: gh.bridgeMongoUriEnc, reason: "blue_green_handover", seedFromSnapshot: false }).catch(() => {});
      }
      if (activeNodes.has(rot.retiringNodeId)) {
        await captureNodeSnapshot(rot.logicalNodeId, record.ownerId, { sourceNodeId: rot.retiringNodeId, silent: true }).catch(() => {});
      }
      const rest = await restoreSnapshotToTarget(rot.logicalNodeId, record.nodeId, record.ownerId);
      if (isBridging(rot.logicalNodeId)) {
        await flushBridgeToTargetNode(rot.logicalNodeId, record.nodeId, record.ownerId).catch(() => {});
      }
      // Route all existing REDRELAY_URI & WS connections cleanly to new runner
      setNodeFailoverRoute(rot.logicalNodeId, record.nodeId, record.ownerId, "blue_green_rotated");
      // Tell old runner to exit 0 cleanly
      const oldRec = activeNodes.get(rot.retiringNodeId);
      if (oldRec && oldRec.ws && oldRec.ws.readyState === 1) {
        oldRec.intentionalDisconnect = true;
        try { oldRec.ws.send(JSON.stringify({ type: "control", action: "github_retire" })); } catch {}
      }
      broadcastToOwner(oId, "failover_event", {
        mode: "blue_green_complete",
        logicalNodeId: rot.logicalNodeId,
        targetNodeId: record.nodeId,
        targetNodeName: nodeDoc.nodeName,
        keysRestored: rest.keysRestored,
        message: "Blue-Green GitHub rotation finished seamlessly (" + rest.keysRestored + " keys migrated, zero dropped clients)!"
      });
    } catch (err) {
      console.warn("[GitHubOrchestrator] Blue-Green handover error:", err.message);
    }
    return;
  }

  // Case C: Normal fresh GitHub boot — auto-hydrate latest encrypted snapshot if present
  await restoreSnapshotToTarget(record.nodeId, record.nodeId, record.ownerId).catch(() => {});
}

// Called by failover.js when Termux/Render dies and NO standby node is online!
async function triggerEmergencyGithubBackup(logicalNodeId, ownerId, reason) {
  const oId = String(ownerId);
  const user = await User.findById(oId).lean();
  const gh = user && user.githubIntegration;
  if (!gh || !gh.connected || !gh.useAsBackup) return false;

  // 1. Turn on Separate MongoDB Bridge immediately so connected apps get ZERO errors during ~20s GitHub boot!
  if (gh.bridgeEnabled) {
    await activateBridge({
      logicalNodeId,
      ownerId: oId,
      encryptedUri: gh.bridgeMongoUriEnc,
      reason: "emergency_backup_boot (" + (reason || "offline") + ")",
      seedFromSnapshot: true
    }).catch(() => {});
  }

  // 2. Dispatch a fresh GitHub runner on demand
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
      if (!code || !state || cookies[OAUTH_STATE_COOKIE] !== state) {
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
      const nodeId = String(req.body.nodeId || "").trim();
      if (nodeId) {
        await captureNodeSnapshot(nodeId, req.user._id, { sourceNodeId: nodeId, silent: true }).catch(() => {});
        pendingBlueGreenRotations.set(String(req.user._id), { retiringNodeId: nodeId, logicalNodeId: nodeId, startedAt: Date.now() });
      }
      const out = await dispatchGithubRunnerForUser({
        userId: req.user._id,
        hubUrl: getBaseUrl(req),
        targetLogicalNodeId: nodeId || null,
        reason: "manual_blue_green_rotation",
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      res.json(out);
    } catch (err) { safeError(res, err, "Failed to trigger Blue-Green rotation"); }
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
}

module.exports = {
  WORKFLOW_PROFILES,
  pickRandomRuntime,
  buildDynamicWorkflowBundle,
  dispatchGithubRunnerForUser,
  attachGithubRoutes,
  initGithubOrchestrator
};
