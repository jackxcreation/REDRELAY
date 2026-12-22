"use strict";

/**
 * ============================================================================
 *  REDRELAY CENTRAL HUB — TELEGRAM INTERACTIVE BOT ORCHESTRATOR (v9.1)
 *  Handles signed inbound commands from Telegram Server:
 *    POST /api/webhooks/telegram-command
 *  Supported Actions:
 *    - status            : 3-state live fleet status (Agent WS, GH WF, Redis)
 *    - ping              : Live Redis PING + RTT ms (updates probe cache)
 *    - keys              : Safe SCAN (max 25/page, ZERO values exposed!)
 *    - failover_preview  : Preview standby candidate + issue 45s confirmToken
 *    - failover_execute  : Consume confirmToken & run migrateOrFailoverNode
 *    - panic_preview     : Check allowPanicRevoke + issue 30s confirmToken
 *    - panic_execute     : Consume confirmToken & revoke ALL user API tokens
 * ============================================================================
 */

const crypto = require("crypto");
const { User, Node, ApiToken, Alert, GithubWorkflowRun } = require("./models");
const { safeEqual, randomHex } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { getBridgeConfig } = require("./utils/telegram-bridge");
const { dispatchUserIntegrations } = require("./alerts");
const {
  clientSocketsByNodeId,
  sendToNode,
  revokeTokenSessions,
  invalidateAuthCache
} = require("./relay");
const {
  resolveNodeStatus,
  recordRedisProbeResult
} = require("./node-status-resolver");

const CONFIRM_TTL_FAILOVER_MS = 45 * 1000;
const CONFIRM_TTL_PANIC_MS = 30 * 1000;
const pendingConfirmations = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pendingConfirmations.entries()) {
    if (now > v.expiresAtMs) pendingConfirmations.delete(k);
  }
}, 20000).unref();

function sanitizeInteractiveSettings(raw, prev) {
  const p = (prev && typeof prev === "object") ? prev : {};
  const src = (raw && typeof raw === "object") ? raw : {};
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : (p.enabled !== false),
    allowFailover: src.allowFailover !== undefined ? Boolean(src.allowFailover) : (p.allowFailover !== false),
    allowPanicRevoke: src.allowPanicRevoke !== undefined ? Boolean(src.allowPanicRevoke) : Boolean(p.allowPanicRevoke)
  };
}

function createConfirmToken({ ownerId, chatId, action, nodeId, targetNodeId, ttlMs }) {
  const token = "tgc_" + randomHex(8);
  const now = Date.now();
  const ttl = Math.max(10000, Math.min(120000, Number(ttlMs || CONFIRM_TTL_FAILOVER_MS)));
  if (pendingConfirmations.size >= 500) {
    const oldest = pendingConfirmations.keys().next().value;
    if (oldest) pendingConfirmations.delete(oldest);
  }
  pendingConfirmations.set(token, {
    token,
    ownerId: String(ownerId),
    chatId: String(chatId),
    action: String(action),
    nodeId: nodeId ? String(nodeId) : "",
    targetNodeId: targetNodeId ? String(targetNodeId) : "",
    createdAtMs: now,
    expiresAtMs: now + ttl
  });
  return { token, expiresInSec: Math.round(ttl / 1000) };
}

function consumeConfirmToken(token, { ownerId, chatId, expectedAction }) {
  const clean = String(token || "").trim();
  if (!clean) return { ok: false, error: "Confirmation token required." };
  const rec = pendingConfirmations.get(clean);
  if (!rec) return { ok: false, error: "Confirmation expired or already used. Run the command again." };
  pendingConfirmations.delete(clean);
  if (Date.now() > rec.expiresAtMs) return { ok: false, error: "Confirmation expired. Run the command again." };
  if (rec.ownerId !== String(ownerId) || rec.chatId !== String(chatId)) {
    return { ok: false, error: "Confirmation token does not match this account/chat." };
  }
  if (expectedAction && rec.action !== expectedAction) {
    return { ok: false, error: "Confirmation action mismatch." };
  }
  return { ok: true, record: rec };
}

function cancelConfirmToken(token, { ownerId, chatId }) {
  const clean = String(token || "").trim();
  const rec = pendingConfirmations.get(clean);
  if (!rec) return false;
  if (rec.ownerId === String(ownerId) && rec.chatId === String(chatId)) {
    pendingConfirmations.delete(clean);
    return true;
  }
  return false;
}

function sanitizeScanKeysForBot(scanData) {
  const rawList = (scanData && Array.isArray(scanData.keys))
    ? scanData.keys
    : ((scanData && Array.isArray(scanData.items)) ? scanData.items : []);
  const keys = rawList.slice(0, 25).map((item) => {
    if (typeof item === "string") {
      return { key: item.slice(0, 140), type: "unknown", ttl: -1 };
    }
    return {
      key: String((item && item.key) || "").slice(0, 140),
      type: String((item && item.type) || "string").slice(0, 24),
      ttl: item && item.ttl !== undefined ? Number(item.ttl) : -1
    };
  }).filter((x) => x.key);
  const nextCursor = String((scanData && (scanData.nextCursor ?? scanData.cursor)) ?? "0");
  return { keys, nextCursor };
}

function countWsForNode(nodeId, effectiveNodeId) {
  const seen = new Set();
  for (const id of [nodeId, effectiveNodeId]) {
    const set = id ? clientSocketsByNodeId.get(id) : null;
    if (set) for (const ws of set) seen.add(ws);
  }
  return seen.size;
}

function pickTargetNode(nodes, requestedNodeQuery) {
  if (!nodes.length) return null;
  const q = String(requestedNodeQuery || "").trim().toLowerCase();
  if (q) {
    const exact = nodes.find((n) => String(n.nodeId).toLowerCase() === q || String(n.nodeName).toLowerCase() === q);
    if (exact) return exact;
    const partial = nodes.find((n) => String(n.nodeId).toLowerCase().includes(q) || String(n.nodeName).toLowerCase().includes(q));
    if (partial) return partial;
    return null;
  }
  // Prefer connected node, else first node
  const connected = nodes.find((n) => n._resolved && n._resolved.runtimeConnectionState.state === "connected");
  return connected || nodes[0];
}

function decryptBridgeEnvelopeIfPresent(req) {
  const b = req.body;
  if (!b || b.e2e !== "v1" || !b.iv || !b.tag || !b.data) return b || {};
  const cfg = getBridgeConfig();
  const secret = cfg.e2eSecret || cfg.secret;
  if (!secret) throw Object.assign(new Error("Bridge E2E secret missing"), { statusCode: 503 });

  const sig = String(req.headers["x-e2e-signature"] || "").trim();
  if (sig) {
    const expected = crypto.createHmac("sha256", secret).update("v1." + b.iv + "." + b.tag + "." + b.data).digest("hex");
    if (!safeEqual(sig, expected)) throw Object.assign(new Error("Invalid E2E signature"), { statusCode: 401 });
  }
  const key = crypto.createHash("sha256").update(secret).digest();
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(b.iv, "base64"));
  decipher.setAuthTag(Buffer.from(b.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(b.data, "base64")), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain);
  if (!parsed._ts || Math.abs(Date.now() - Number(parsed._ts)) > 2 * 60 * 1000) {
    throw Object.assign(new Error("Expired E2E envelope"), { statusCode: 401 });
  }
  return parsed.payload || {};
}

function attachTelegramBotRoutes(app, deps) {
  const { extractClientIp, hitRateLimit, safeError, migrateOrFailoverNode, inspectStandbyCandidates } = deps;

  app.post("/api/webhooks/telegram-command", async (req, res) => {
    try {
      const expected = getBridgeConfig().secret;
      const incoming = String(req.headers["x-redrelay-secret"] || req.headers["x-api-key"] || "").trim();
      if (!expected || !incoming || !safeEqual(incoming, expected)) {
        return res.status(403).json({ ok: false, error: "Unauthorized Telegram bot webhook" });
      }

      const body = decryptBridgeEnvelopeIfPresent(req);
      const chatId = String(body.chatId || "").trim();
      const action = String(body.action || "").trim().toLowerCase();
      const params = (body.params && typeof body.params === "object") ? body.params : {};
      if (!chatId || !action) {
        return res.status(400).json({ ok: false, error: "chatId & action are required" });
      }

      if (typeof hitRateLimit === "function" && hitRateLimit("tg_bot_cmd:" + chatId, 24, 60 * 1000)) {
        return res.status(429).json({ ok: false, error: "Too many Telegram commands. Wait a few seconds." });
      }

      const userDoc = await User.findOne({
        "integrations.telegram.chatId": chatId,
        "integrations.telegram.connected": true
      });
      if (!userDoc) {
        return res.status(404).json({
          ok: false,
          code: "NOT_LINKED",
          error: "This Telegram chat is not linked to any RedRelay account. Open Profile -> Integrations -> 1-Click Connect Official Bot."
        });
      }
      if (userDoc.suspended) {
        return res.status(403).json({ ok: false, code: "ACCOUNT_SUSPENDED", error: "Account is suspended." });
      }

      const tgCfg = (userDoc.integrations && userDoc.integrations.telegram) || {};
      const interactive = sanitizeInteractiveSettings(tgCfg.interactiveCommands, null);
      if (!interactive.enabled) {
        return res.status(403).json({
          ok: false,
          code: "INTERACTIVE_DISABLED",
          error: "Interactive Telegram Bot commands are disabled in your Profile -> Integrations settings."
        });
      }

      const ip = typeof extractClientIp === "function" ? extractClientIp(req) : "telegram-bridge";

      // CANCEL CONFIRMATION
      if (action === "cancel_confirm") {
        cancelConfirmToken(params.confirmToken, { ownerId: userDoc._id, chatId });
        return res.json({ ok: true, cancelled: true, message: "Action cancelled." });
      }

      // Load owned active nodes for status / ping / keys / failover
      const loadOwnedNodesWithStatus = async () => {
        const [nodes, ghRuns] = await Promise.all([
          Node.find({ ownerId: userDoc._id, revoked: false, isEphemeralSlot: { $ne: true } })
            .select("nodeId ownerId nodeName runtimeType maintenance agentVersion lastSeenAt lastRedisSummary configSnapshot failover")
            .sort({ updatedAt: -1 }).lean(),
          GithubWorkflowRun.find({ ownerId: userDoc._id }).sort({ startedAt: -1 }).limit(20).lean()
        ]);
        const latestRunMap = new Map();
        for (const r of ghRuns) {
          if (r.canonicalNodeId && !latestRunMap.has(r.canonicalNodeId)) latestRunMap.set(r.canonicalNodeId, r);
        }
        return nodes.map((n) => {
          const latestWorkflowRun = latestRunMap.get(n.nodeId) || (n.runtimeType === "github" ? (ghRuns[0] || null) : null);
          const st = resolveNodeStatus(n, userDoc._id, { latestWorkflowRun });
          return Object.assign({}, n, {
            _resolved: st,
            _wsClients: countWsForNode(n.nodeId, st.effectiveNodeId)
          });
        });
      };

      // ---- 1. /status ----
      if (action === "status") {
        const [nodes, openAlertsCount, activeTokensCount] = await Promise.all([
          loadOwnedNodesWithStatus(),
          Alert.countDocuments({ ownerId: userDoc._id, status: { $ne: "resolved" } }),
          ApiToken.countDocuments({ ownerId: userDoc._id, revoked: false })
        ]);
        recordAuditLog({
          ownerId: userDoc._id, category: "SYSTEM", action: "tg_bot_status",
          level: "info", actor: userDoc.username, ip, message: "Telegram Bot: /status (" + nodes.length + " nodes)"
        });
        return res.json({
          ok: true,
          action: "status",
          username: userDoc.username,
          observedAt: new Date().toISOString(),
          openAlerts: openAlertsCount,
          activeTokens: activeTokensCount,
          interactive,
          nodes: nodes.map((n) => ({
            nodeId: n.nodeId,
            nodeName: n.nodeName,
            runtimeType: n.runtimeType || "termux",
            maintenance: Boolean(n.maintenance),
            agentState: n._resolved.runtimeConnectionState.state,
            githubState: n._resolved.githubWorkflowState ? n._resolved.githubWorkflowState.state : null,
            redisState: n._resolved.redisHealth.state,
            redisSource: n._resolved.redisHealth.source,
            totalKeys: n._resolved.redisHealth.totalKeys,
            usedMemBytes: n._resolved.redisHealth.usedMemoryBytes,
            wsClients: n._wsClients,
            heartbeatAgeMs: n._resolved.heartbeatAgeMs,
            failoverTarget: n._resolved.failoverTarget || null
          }))
        });
      }

      // ---- 2. /ping [node] ----
      if (action === "ping") {
        const nodes = await loadOwnedNodesWithStatus();
        if (!nodes.length) return res.status(404).json({ ok: false, error: "No nodes linked to your account yet." });
        if (!params.nodeId && nodes.length > 1 && params.pickIfMultiple) {
          return res.json({
            ok: true,
            action: "pick_node",
            forAction: "ping",
            nodes: nodes.map((n) => ({ nodeId: n.nodeId, nodeName: n.nodeName, agentState: n._resolved.runtimeConnectionState.state }))
          });
        }
        const target = pickTargetNode(nodes, params.nodeId);
        if (!target) return res.status(404).json({ ok: false, error: "Node not found: " + String(params.nodeId || "") });

        const t0 = Date.now();
        try {
          const out = await sendToNode(target.nodeId, userDoc._id, {
            type: "redis_cmd", db: 0, cmd: ["PING"], role: "admin", sourceTag: "TG_BOT_PING"
          }, 6000);
          const rttMs = Date.now() - t0;
          const pongOk = Boolean(out && out.result === "PONG");
          recordRedisProbeResult(target.nodeId, { ok: pongOk, latencyMs: rttMs, source: "tg_bot_ping" });
          recordAuditLog({
            ownerId: userDoc._id, nodeId: target.nodeId, category: "CLI", action: "tg_bot_ping",
            level: "info", actor: userDoc.username, ip, message: "Telegram Bot: /ping " + target.nodeId + " -> " + rttMs + "ms"
          });
          return res.json({
            ok: true,
            action: "ping",
            nodeId: target.nodeId,
            nodeName: target.nodeName,
            runtimeType: target.runtimeType || "termux",
            pong: pongOk,
            rttMs,
            redisMs: out && out.timings && typeof out.timings.redis_ms === "number" ? out.timings.redis_ms : null,
            effectiveNodeId: target._resolved.effectiveNodeId
          });
        } catch (pingErr) {
          const rttMs = Date.now() - t0;
          recordRedisProbeResult(target.nodeId, { ok: false, latencyMs: rttMs, error: pingErr.message, source: "tg_bot_ping" });
          return res.status(pingErr.statusCode || 503).json({
            ok: false,
            nodeId: target.nodeId,
            nodeName: target.nodeName,
            error: "PING failed on " + target.nodeName + ": " + pingErr.message
          });
        }
      }

      // ---- 3. /keys [pattern] [db] (Read-Only Metadata, ZERO Values!) ----
      if (action === "keys") {
        const nodes = await loadOwnedNodesWithStatus();
        if (!nodes.length) return res.status(404).json({ ok: false, error: "No nodes linked to your account." });
        const target = pickTargetNode(nodes, params.nodeId);
        if (!target) return res.status(404).json({ ok: false, error: "Node not found: " + String(params.nodeId || "") });

        const db = Math.max(0, Math.min(31, Number.isFinite(Number(params.db)) ? Number(params.db) : 0));
        const pattern = String(params.pattern || "*").replace(/[\u0000-\u001F\s]/g, "").slice(0, 96) || "*";
        const cursor = String(params.cursor || "0").replace(/[^0-9]/g, "").slice(0, 24) || "0";

        const scanData = await sendToNode(target.nodeId, userDoc._id, {
          type: "admin_op",
          op: "keys_scan",
          payload: { db, pattern, cursor, count: 25 }
        }, 10000);

        const safe = sanitizeScanKeysForBot(scanData);
        recordAuditLog({
          ownerId: userDoc._id, nodeId: target.nodeId, category: "CLI", action: "tg_bot_keys_scan",
          level: "info", actor: userDoc.username, ip,
          message: "Telegram Bot: /keys DB " + db + " pattern=" + pattern + " (" + safe.keys.length + " keys)"
        });
        return res.json({
          ok: true,
          action: "keys",
          nodeId: target.nodeId,
          nodeName: target.nodeName,
          db,
          pattern,
          cursor,
          nextCursor: safe.nextCursor,
          keys: safe.keys,
          nodes: nodes.map((n) => ({ nodeId: n.nodeId, nodeName: n.nodeName }))
        });
      }

      // ---- 4A. /failover preview (2-step confirm) ----
      if (action === "failover_preview") {
        if (!interactive.allowFailover) {
          return res.status(403).json({
            ok: false,
            code: "FAILOVER_DISABLED",
            error: "Telegram /failover is disabled in your settings. Enable it in Profile -> Integrations -> Telegram."
          });
        }
        const nodes = await loadOwnedNodesWithStatus();
        if (nodes.length < 2) {
          return res.status(400).json({ ok: false, error: "Failover requires at least 2 linked nodes (Primary + Standby)." });
        }
        const source = pickTargetNode(nodes, params.nodeId);
        if (!source) return res.status(404).json({ ok: false, error: "Source node not found." });

        let targetNode = null;
        if (params.targetNodeId) {
          targetNode = nodes.find((n) => n.nodeId === String(params.targetNodeId) && n.nodeId !== source.nodeId) || null;
        }
        if (!targetNode && typeof inspectStandbyCandidates === "function") {
          const cands = await inspectStandbyCandidates(source.nodeId, userDoc._id).catch(() => []);
          const onlineCand = (cands || []).find((c) => c.eligible || c.online) || (cands || [])[0];
          if (onlineCand && onlineCand.nodeId) {
            targetNode = nodes.find((n) => n.nodeId === onlineCand.nodeId) || null;
          }
        }
        if (!targetNode) {
          targetNode = nodes.find((n) => n.nodeId !== source.nodeId && n._resolved.runtimeConnectionState.state === "connected")
            || nodes.find((n) => n.nodeId !== source.nodeId);
        }
        if (!targetNode) {
          return res.status(400).json({ ok: false, error: "No standby candidate node available for " + source.nodeName + "." });
        }

        const conf = createConfirmToken({
          ownerId: userDoc._id,
          chatId,
          action: "failover",
          nodeId: source.nodeId,
          targetNodeId: targetNode.nodeId,
          ttlMs: CONFIRM_TTL_FAILOVER_MS
        });

        return res.json({
          ok: true,
          action: "failover_preview",
          confirmToken: conf.token,
          expiresInSec: conf.expiresInSec,
          source: { nodeId: source.nodeId, nodeName: source.nodeName, runtimeType: source.runtimeType, agentState: source._resolved.runtimeConnectionState.state },
          target: { nodeId: targetNode.nodeId, nodeName: targetNode.nodeName, runtimeType: targetNode.runtimeType, agentState: targetNode._resolved.runtimeConnectionState.state }
        });
      }

      // ---- 4B. /failover execute ----
      if (action === "failover_execute") {
        if (!interactive.allowFailover) {
          return res.status(403).json({ ok: false, error: "Telegram /failover is disabled in your settings." });
        }
        const check = consumeConfirmToken(params.confirmToken, { ownerId: userDoc._id, chatId, expectedAction: "failover" });
        if (!check.ok) return res.status(409).json({ ok: false, error: check.error });
        if (typeof migrateOrFailoverNode !== "function") {
          return res.status(503).json({ ok: false, error: "Failover engine unavailable on Hub." });
        }

        const rec = check.record;
        const out = await migrateOrFailoverNode({
          logicalNodeId: rec.nodeId,
          targetNodeId: rec.targetNodeId || null,
          ownerId: userDoc._id,
          reason: "telegram_bot_failover",
          migrateTokensPermanently: false,
          actor: userDoc.username,
          ip
        });
        recordAuditLog({
          ownerId: userDoc._id, nodeId: rec.nodeId, category: "DEVICE", action: "tg_bot_failover_executed",
          level: "warn", actor: userDoc.username, ip,
          message: "Telegram Bot executed failover: " + rec.nodeId + " -> " + (rec.targetNodeId || "auto")
        });
        return res.json({
          ok: true,
          action: "failover_execute",
          sourceNodeId: rec.nodeId,
          targetNodeId: (out && out.targetNodeId) || rec.targetNodeId,
          summary: (out && (out.message || out.mode)) || "Failover routing switched cleanly."
        });
      }

      // ---- 5A. /panic_revoke preview ----
      if (action === "panic_preview") {
        if (!interactive.allowPanicRevoke) {
          return res.status(403).json({
            ok: false,
            code: "PANIC_DISABLED",
            error: "Emergency /panic_revoke via Telegram is OFF by default for safety. Enable 'Allow /panic_revoke from Telegram' in Console -> Profile -> Integrations."
          });
        }
        const activeTokensCount = await ApiToken.countDocuments({ ownerId: userDoc._id, revoked: false });
        if (!activeTokensCount) {
          return res.json({ ok: true, action: "panic_preview", activeTokensCount: 0, confirmToken: null, message: "You currently have 0 active API tokens." });
        }
        const conf = createConfirmToken({
          ownerId: userDoc._id,
          chatId,
          action: "panic_revoke",
          ttlMs: CONFIRM_TTL_PANIC_MS
        });
        return res.json({
          ok: true,
          action: "panic_preview",
          username: userDoc.username,
          activeTokensCount,
          confirmToken: conf.token,
          expiresInSec: conf.expiresInSec
        });
      }

      // ---- 5B. /panic_revoke execute ----
      if (action === "panic_execute") {
        if (!interactive.allowPanicRevoke) {
          return res.status(403).json({ ok: false, error: "Emergency /panic_revoke via Telegram is disabled." });
        }
        const check = consumeConfirmToken(params.confirmToken, { ownerId: userDoc._id, chatId, expectedAction: "panic_revoke" });
        if (!check.ok) return res.status(409).json({ ok: false, error: check.error });

        const toks = await ApiToken.find({ ownerId: userDoc._id, revoked: false }).select("_id tokenHash").lean();
        if (!toks.length) {
          return res.json({ ok: true, action: "panic_execute", revokedCount: 0, closedSockets: 0 });
        }
        await ApiToken.deleteMany({ _id: { $in: toks.map((t) => t._id) } });
        let closedSockets = 0;
        for (const t of toks) closedSockets += revokeTokenSessions(t.tokenHash, "Telegram Bot emergency panic revoke");
        invalidateAuthCache();

        recordAuditLog({
          ownerId: userDoc._id, category: "TOKEN", action: "tg_bot_panic_revoke_tokens",
          level: "warn", actor: userDoc.username, ip,
          message: "Telegram Bot panic revoked " + toks.length + " token(s) & closed " + closedSockets + " live SDK socket(s)"
        });
        dispatchUserIntegrations(userDoc._id, {
          code: "SECURITY_PANIC_REVOKE",
          severity: "critical",
          title: "Telegram Emergency Panic Revoke Executed",
          actor: userDoc.username,
          message: "Revoked " + toks.length + " API token(s) and closed " + closedSockets + " live SDK socket(s) via Telegram Bot.",
          fields: { Tokens: String(toks.length), Sockets: String(closedSockets), Channel: "Telegram Bot" },
          tab: "dbs"
        }).catch(() => {});

        return res.json({
          ok: true,
          action: "panic_execute",
          revokedCount: toks.length,
          closedSockets
        });
      }

      return res.status(400).json({ ok: false, error: "Unknown Telegram bot action: " + action });
    } catch (err) {
      if (err && err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return safeError(res, err, "Telegram bot command failed");
    }
  });
}

module.exports = {
  sanitizeInteractiveSettings,
  createConfirmToken,
  consumeConfirmToken,
  cancelConfirmToken,
  sanitizeScanKeysForBot,
  attachTelegramBotRoutes,
  _clearConfirmationsForTest: () => pendingConfirmations.clear()
};


