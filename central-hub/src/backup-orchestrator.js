"use strict";

const crypto = require("crypto");
const mongoose = require("mongoose");
const { ExternalBackupTarget, Node } = require("./models");
const { recordAuditLog } = require("./db-logger");
const {
  getSupabaseOauthConfig,
  sanitizeProviderError,
  encryptTargetCredentials,
  decryptTargetCredentials,
  assertValidSnapshotId,
  buildSupabaseAuthorizeUrl,
  verifySupabaseOAuthState,
  exchangeSupabaseOAuthCode,
  listSupabaseProjectsAndOrgs,
  createBackupProviderAdapter,
  validateAndPrepareTargetCredentials
} = require("./backup-providers");

const ALLOWED_SCHEDULES = new Set([0, 60, 360, 1440]);
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
const oauthPendingStore = new Map(); // sessionToken -> { userId, encCreds, organizations, projects, expiresAt }

function pruneExpiredOAuthPending() {
  const now = Date.now();
  for (const [k, v] of oauthPendingStore.entries()) {
    if (!v || now > v.expiresAt) oauthPendingStore.delete(k);
  }
}

function sanitizeTargetView(doc) {
  if (!doc) return null;
  return {
    id: doc.id,
    userId: String(doc.userId),
    nodeId: doc.nodeId || null,
    name: doc.name,
    provider: doc.provider,
    authMode: doc.authMode,
    isDefault: Boolean(doc.isDefault),
    priority: Number(doc.priority || 100),
    enabled: doc.enabled !== false,
    mirrorAllBackups: Boolean(doc.mirrorAllBackups),
    scheduleIntervalMinutes: Number(doc.scheduleIntervalMinutes || 0),
    displaySummary: doc.displaySummary || "",
    lastBackupAt: doc.lastBackupAt ? new Date(doc.lastBackupAt).toISOString() : null,
    lastStatus: doc.lastStatus || "never",
    lastError: doc.lastError || "",
    lastSnapshotBytes: Number(doc.lastSnapshotBytes || 0),
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null
  };
}

function createTargetStore(forceMemory = false) {
  const mem = new Map(); // id -> record
  const useDb = () => !forceMemory && mongoose.connection.readyState === 1;

  return {
    async listByUser(userId) {
      const uid = String(userId);
      if (useDb()) {
        const docs = await ExternalBackupTarget.find({ userId: uid })
          .sort({ isDefault: -1, priority: 1, createdAt: 1 })
          .lean();
        return docs;
      }
      return Array.from(mem.values())
        .filter((d) => String(d.userId) === uid)
        .sort((a, b) => (Number(b.isDefault) - Number(a.isDefault)) || (a.priority - b.priority) || (new Date(a.createdAt) - new Date(b.createdAt)));
    },

    async findByIdAndUser(id, userId) {
      const uid = String(userId);
      const tid = String(id || "").trim();
      if (useDb()) {
        return ExternalBackupTarget.findOne({ id: tid, userId: uid }).lean();
      }
      const d = mem.get(tid);
      return d && String(d.userId) === uid ? { ...d } : null;
    },

    async create(doc) {
      const now = new Date();
      const rec = {
        ...doc,
        createdAt: doc.createdAt || now,
        updatedAt: now
      };
      if (useDb()) {
        const created = await ExternalBackupTarget.create(rec);
        return created.toObject();
      }
      mem.set(rec.id, rec);
      return { ...rec };
    },

    async updateOne(id, userId, patch) {
      const uid = String(userId);
      const tid = String(id || "").trim();
      const upd = { ...patch, updatedAt: new Date() };
      if (useDb()) {
        return ExternalBackupTarget.findOneAndUpdate(
          { id: tid, userId: uid },
          { $set: upd },
          { new: true }
        ).lean();
      }
      const cur = mem.get(tid);
      if (!cur || String(cur.userId) !== uid) return null;
      const next = { ...cur, ...upd };
      mem.set(tid, next);
      return { ...next };
    },

    async setDefaultAtomic(id, userId) {
      const uid = String(userId);
      const tid = String(id || "").trim();
      if (useDb()) {
        const target = await ExternalBackupTarget.findOne({ id: tid, userId: uid }).lean();
        if (!target) return null;
        await ExternalBackupTarget.updateMany({ userId: uid, id: { $ne: tid } }, { $set: { isDefault: false } });
        return ExternalBackupTarget.findOneAndUpdate({ id: tid, userId: uid }, { $set: { isDefault: true, enabled: true, updatedAt: new Date() } }, { new: true }).lean();
      }
      const cur = mem.get(tid);
      if (!cur || String(cur.userId) !== uid) return null;
      for (const [k, v] of mem.entries()) {
        if (String(v.userId) === uid) mem.set(k, { ...v, isDefault: k === tid, enabled: k === tid ? true : v.enabled });
      }
      return { ...mem.get(tid) };
    },

    async deleteOne(id, userId) {
      const uid = String(userId);
      const tid = String(id || "").trim();
      if (useDb()) {
        return ExternalBackupTarget.findOneAndDelete({ id: tid, userId: uid }).lean();
      }
      const cur = mem.get(tid);
      if (!cur || String(cur.userId) !== uid) return null;
      mem.delete(tid);
      return cur;
    },

    async listDueScheduled(nowMs) {
      if (useDb()) {
        return ExternalBackupTarget.find({
          enabled: true,
          isDefault: true,
          scheduleIntervalMinutes: { $gt: 0 }
        }).lean();
      }
      return Array.from(mem.values()).filter((d) =>
        d.enabled !== false && d.isDefault && Number(d.scheduleIntervalMinutes || 0) > 0 &&
        (!d.lastBackupAt || (nowMs - new Date(d.lastBackupAt).getTime()) >= Number(d.scheduleIntervalMinutes) * 60_000)
      );
    }
  };
}

function createExternalBackupService(deps = {}) {
  const store = createTargetStore(Boolean(deps.forceMemoryStore));
  const adapterFactory = deps.adapterFactory || ((target, userId) => createBackupProviderAdapter(target, userId, {
    fetchFn: deps.fetchFn,
    pgQueryFn: deps.pgQueryFn,
    mongoConnFactory: deps.mongoConnFactory,
    lookupFn: deps.lookupFn,
    srvLookupFn: deps.srvLookupFn,
    onCredentialsRefreshed: async (nextCreds) => {
      const enc = encryptTargetCredentials(userId, nextCreds);
      await store.updateOne(target.id, userId, { encryptedCredentials: enc });
    }
  }));

  async function resolveNodeForUser(userId, requestedNodeId, activeNodesMap, isOnlineOnly = false) {
    if (deps.resolveNodeFn) {
      return deps.resolveNodeFn(userId, requestedNodeId, { isOnlineOnly });
    }
    const q = { ownerId: userId, revoked: { $ne: true } };
    if (requestedNodeId) q.nodeId = String(requestedNodeId).trim();
    const nodes = await Node.find(q).sort({ updatedAt: -1 }).lean();
    if (!nodes.length) {
      throw Object.assign(new Error("No owned Redis node found"), { statusCode: 404 });
    }
    if (activeNodesMap) {
      const online = nodes.find((n) => activeNodesMap.has(n.nodeId));
      if (online) return online;
      if (isOnlineOnly) throw Object.assign(new Error("Target Redis node is currently offline"), { statusCode: 503 });
    }
    return nodes[0];
  }

  async function createTarget(userId, input, meta = {}) {
    const cleanName = String(input.name || "").trim().slice(0, 80);
    const prepared = await validateAndPrepareTargetCredentials(input, {
      lookupFn: deps.lookupFn,
      srvLookupFn: deps.srvLookupFn
    });
    const existing = await store.listByUser(userId);
    const hasDefault = existing.some((t) => t.isDefault);
    const wantDefault = input.isDefault === true || !hasDefault;
    const sched = ALLOWED_SCHEDULES.has(Number(input.scheduleIntervalMinutes))
      ? Number(input.scheduleIntervalMinutes)
      : 0;
    const id = "bkt_" + crypto.randomBytes(8).toString("hex");
    const rec = await store.create({
      id,
      userId,
      nodeId: input.nodeId ? String(input.nodeId).trim().slice(0, 80) : null,
      name: cleanName || (prepared.provider.toUpperCase() + " Backup"),
      provider: prepared.provider,
      authMode: prepared.authMode,
      isDefault: false,
      priority: Math.max(1, Math.min(10000, Number(input.priority || (existing.length + 1) * 10))),
      enabled: input.enabled !== false,
      mirrorAllBackups: Boolean(input.mirrorAllBackups),
      scheduleIntervalMinutes: sched,
      displaySummary: prepared.displaySummary,
      encryptedCredentials: encryptTargetCredentials(userId, prepared.credentials),
      lastBackupAt: null,
      lastStatus: "never",
      lastError: "",
      lastSnapshotBytes: 0
    });
    const finalRec = wantDefault ? await store.setDefaultAtomic(rec.id, userId) : rec;
    recordAuditLog({
      ownerId: userId, category: "BACKUP", action: "external_target_added", level: "info",
      actor: meta.actor || "user", ip: meta.ip || "",
      message: `Added ${prepared.provider} backup target (${prepared.displaySummary})`,
      meta: { targetId: rec.id, provider: prepared.provider, isDefault: Boolean(finalRec && finalRec.isDefault) }
    });
    return sanitizeTargetView(finalRec || rec);
  }

  async function saveSupabaseOAuthTarget({ userId, sessionToken, projectRef, name, isDefault, mirrorAllBackups, scheduleIntervalMinutes, nodeId, actor, ip }) {
    pruneExpiredOAuthPending();
    const sess = oauthPendingStore.get(String(sessionToken || "").trim());
    if (!sess || String(sess.userId) !== String(userId)) {
      throw Object.assign(new Error("Supabase OAuth session expired or invalid. Please reconnect with Supabase."), { statusCode: 400 });
    }
    const proj = (sess.projects || []).find((p) => p.projectRef === String(projectRef || "").trim());
    if (!proj) {
      throw Object.assign(new Error("Selected Supabase project was not authorized in this OAuth session"), { statusCode: 400 });
    }
    const tokens = decryptTargetCredentials(userId, sess.encCreds);
    const existing = await store.listByUser(userId);
    const hasDefault = existing.some((t) => t.isDefault);
    const wantDefault = isDefault === true || !hasDefault;
    const sched = ALLOWED_SCHEDULES.has(Number(scheduleIntervalMinutes)) ? Number(scheduleIntervalMinutes) : 0;
    const id = "bkt_" + crypto.randomBytes(8).toString("hex");
    const displaySummary = `${proj.organizationName} / ${proj.projectRef}`;
    const rec = await store.create({
      id,
      userId,
      nodeId: nodeId ? String(nodeId).trim().slice(0, 80) : null,
      name: String(name || proj.name || ("Supabase " + proj.projectRef)).trim().slice(0, 80),
      provider: "supabase",
      authMode: "oauth",
      isDefault: false,
      priority: Math.max(1, Math.min(10000, (existing.length + 1) * 10)),
      enabled: true,
      mirrorAllBackups: Boolean(mirrorAllBackups),
      scheduleIntervalMinutes: sched,
      displaySummary: displaySummary.slice(0, 180),
      encryptedCredentials: encryptTargetCredentials(userId, {
        authMode: "oauth",
        projectRef: proj.projectRef,
        organizationName: proj.organizationName,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt
      }),
      lastBackupAt: null,
      lastStatus: "never",
      lastError: "",
      lastSnapshotBytes: 0
    });
    const finalRec = wantDefault ? await store.setDefaultAtomic(rec.id, userId) : rec;
    oauthPendingStore.delete(String(sessionToken).trim());
    recordAuditLog({
      ownerId: userId, category: "BACKUP", action: "supabase_oauth_target_added", level: "info",
      actor: actor || "user", ip: ip || "",
      message: `Connected Supabase OAuth project ${displaySummary}`,
      meta: { targetId: rec.id, projectRef: proj.projectRef, isDefault: Boolean(finalRec && finalRec.isDefault) }
    });
    return sanitizeTargetView(finalRec || rec);
  }

  async function deleteTarget(userId, targetId, meta = {}) {
    const removed = await store.deleteOne(targetId, userId);
    if (!removed) return null;
    if (removed.isDefault) {
      const remaining = await store.listByUser(userId);
      const next = remaining.find((t) => t.enabled !== false) || remaining[0];
      if (next) await store.setDefaultAtomic(next.id, userId);
    }
    recordAuditLog({
      ownerId: userId, category: "BACKUP", action: "external_target_deleted", level: "warn",
      actor: meta.actor || "user", ip: meta.ip || "",
      message: `Deleted ${removed.provider} backup target ${removed.name}`
    });
    return sanitizeTargetView(removed);
  }

  async function testTarget(userId, targetId) {
    const target = await store.findByIdAndUser(targetId, userId);
    if (!target) throw Object.assign(new Error("Backup target not found"), { statusCode: 404 });
    const adapter = adapterFactory(target, userId);
    try {
      const res = await adapter.testConnection();
      return { ok: true, targetId: target.id, provider: target.provider, ...res };
    } catch (err) {
      const cleanErr = sanitizeProviderError(err);
      await store.updateOne(target.id, userId, { lastError: cleanErr });
      return { ok: false, targetId: target.id, provider: target.provider, error: cleanErr };
    }
  }

  async function runBackup({ userId, nodeId, actor = "user", ip = "", sendToNodeFn, activeNodesMap, snapshotOverride = null }) {
    const targets = await store.listByUser(userId);
    const enabled = targets.filter((t) => t.enabled !== false);
    if (!enabled.length) {
      throw Object.assign(new Error("No enabled external backup targets configured"), { statusCode: 400 });
    }

    const primary = enabled.find((t) => t.isDefault) || enabled[0];
    const secondaries = enabled.filter((t) => t.id !== primary.id);

    const nodeDoc = await resolveNodeForUser(userId, nodeId || primary.nodeId, activeNodesMap, !snapshotOverride);
    const exported = snapshotOverride || await sendToNodeFn(nodeDoc.nodeId, userId, {
      type: "admin_op",
      op: "snapshot_export",
      payload: { maxTotalBytes: 2 * 1024 * 1024 }
    }, 30000);

    const createdAt = exported.createdAt || new Date().toISOString();
    const snapshotId = "snap_" + Date.now() + "_" + crypto.randomBytes(4).toString("hex");
    const canonicalRecords = Array.isArray(exported.records) ? exported.records : [];
    const recordsSha256 = crypto.createHash("sha256").update(JSON.stringify(canonicalRecords), "utf8").digest("hex");
    if (exported.sha256 && exported.sha256 !== recordsSha256) {
      throw new Error("Node snapshot SHA-256 verification failed before upload");
    }

    const snapshotPayload = {
      format: "rr-snap-v1",
      id: snapshotId,
      nodeId: nodeDoc.nodeId,
      nodeName: nodeDoc.nodeName || nodeDoc.nodeId,
      createdAt,
      count: canonicalRecords.length,
      truncated: Boolean(exported.truncated),
      recordsSha256,
      records: canonicalRecords
    };

    const targetResults = [];
    let primaryOk = false;
    let failoverUsed = false;
    let primaryError = "";
    let primaryTargetUsed = null;

    // 1. Write to Primary Default first
    try {
      const adapter = adapterFactory(primary, userId);
      const written = await adapter.writeSnapshot({
        id: snapshotId,
        nodeId: nodeDoc.nodeId,
        createdAt,
        snapshot: snapshotPayload
      });
      primaryOk = true;
      primaryTargetUsed = primary.id;
      await store.updateOne(primary.id, userId, {
        lastBackupAt: new Date(createdAt),
        lastStatus: "ok",
        lastError: "",
        lastSnapshotBytes: written.sizeBytes
      });
      targetResults.push({ targetId: primary.id, name: primary.name, provider: primary.provider, role: "primary", ok: true, sizeBytes: written.sizeBytes });
    } catch (err) {
      primaryError = sanitizeProviderError(err);
      await store.updateOne(primary.id, userId, {
        lastStatus: "failed",
        lastError: primaryError
      });
      targetResults.push({ targetId: primary.id, name: primary.name, provider: primary.provider, role: "primary", ok: false, error: primaryError });
    }

    // 2. Mirror (if Primary succeeded and mirrorAllBackups=true) OR Failover in priority order (if Primary failed)
    if (primaryOk && primary.mirrorAllBackups && secondaries.length) {
      for (const sec of secondaries) {
        try {
          const adapter = adapterFactory(sec, userId);
          const written = await adapter.writeSnapshot({ id: snapshotId, nodeId: nodeDoc.nodeId, createdAt, snapshot: snapshotPayload });
          await store.updateOne(sec.id, userId, {
            lastBackupAt: new Date(createdAt),
            lastStatus: "ok",
            lastError: "",
            lastSnapshotBytes: written.sizeBytes
          });
          targetResults.push({ targetId: sec.id, name: sec.name, provider: sec.provider, role: "mirror", ok: true, sizeBytes: written.sizeBytes });
        } catch (err) {
          const msg = sanitizeProviderError(err);
          await store.updateOne(sec.id, userId, { lastStatus: "failed", lastError: msg });
          targetResults.push({ targetId: sec.id, name: sec.name, provider: sec.provider, role: "mirror", ok: false, error: msg });
        }
      }
    } else if (!primaryOk && secondaries.length) {
      for (const sec of secondaries) {
        try {
          const adapter = adapterFactory(sec, userId);
          const written = await adapter.writeSnapshot({ id: snapshotId, nodeId: nodeDoc.nodeId, createdAt, snapshot: snapshotPayload });
          failoverUsed = true;
          primaryTargetUsed = sec.id;
          await store.updateOne(sec.id, userId, {
            lastBackupAt: new Date(createdAt),
            lastStatus: "failover_ok",
            lastError: "",
            lastSnapshotBytes: written.sizeBytes
          });
          targetResults.push({ targetId: sec.id, name: sec.name, provider: sec.provider, role: "failover", ok: true, sizeBytes: written.sizeBytes });
          if (!primary.mirrorAllBackups) break;
        } catch (err) {
          const msg = sanitizeProviderError(err);
          await store.updateOne(sec.id, userId, { lastStatus: "failed", lastError: msg });
          targetResults.push({ targetId: sec.id, name: sec.name, provider: sec.provider, role: "failover", ok: false, error: msg });
        }
      }
    }

    if (!primaryOk && !failoverUsed) {
      throw Object.assign(new Error("All backup targets failed. Primary: " + primaryError), { statusCode: 502 });
    }

    recordAuditLog({
      ownerId: userId,
      nodeId: nodeDoc.nodeId,
      category: "BACKUP",
      action: failoverUsed ? "external_backup_failover_ok" : "external_backup_ok",
      level: failoverUsed ? "warn" : "info",
      actor,
      ip,
      message: failoverUsed
        ? `Primary backup failed (${primaryError}); failed over cleanly to ${primaryTargetUsed}`
        : `Snapshot ${snapshotId} saved (${canonicalRecords.length} keys)`
    });

    return {
      ok: true,
      snapshotId,
      nodeId: nodeDoc.nodeId,
      createdAt,
      keyCount: canonicalRecords.length,
      truncated: Boolean(exported.truncated),
      failoverUsed,
      primaryError: primaryError || null,
      targetUsed: primaryTargetUsed,
      results: targetResults
    };
  }

  async function listSnapshots(userId, limit = 20) {
    const targets = (await store.listByUser(userId)).filter((t) => t.enabled !== false);
    const bySnap = new Map();
    const errors = [];

    await Promise.all(targets.map(async (t) => {
      try {
        const adapter = adapterFactory(t, userId);
        const rows = await adapter.listSnapshots(limit);
        for (const r of rows) {
          const existing = bySnap.get(r.id);
          const loc = { targetId: t.id, name: t.name, provider: t.provider, isDefault: Boolean(t.isDefault) };
          if (!existing) {
            bySnap.set(r.id, { ...r, targets: [loc] });
          } else {
            existing.targets.push(loc);
          }
        }
      } catch (err) {
        errors.push({ targetId: t.id, name: t.name, provider: t.provider, error: sanitizeProviderError(err) });
      }
    }));

    const snapshots = Array.from(bySnap.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, limit);
    return { snapshots, errors };
  }

  async function restoreSnapshot({ userId, snapshotId, targetId, nodeId, confirm, actor = "user", ip = "", sendToNodeFn, activeNodesMap }) {
    if (confirm !== "RESTORE") {
      throw Object.assign(new Error('Confirmation "RESTORE" required'), { statusCode: 400 });
    }
    const sid = assertValidSnapshotId(snapshotId);
    const allTargets = (await store.listByUser(userId)).filter((t) => t.enabled !== false);
    const ordered = targetId
      ? allTargets.filter((t) => t.id === targetId).concat(allTargets.filter((t) => t.id !== targetId))
      : allTargets;
    if (!ordered.length) throw Object.assign(new Error("No enabled backup targets found"), { statusCode: 404 });

    let loaded = null;
    let sourceTarget = null;
    let lastErr = null;
    for (const t of ordered) {
      try {
        const adapter = adapterFactory(t, userId);
        const snap = await adapter.readSnapshot(sid);
        if (snap && snap.snapshot) {
          loaded = snap;
          sourceTarget = t;
          break;
        }
      } catch (err) {
        lastErr = sanitizeProviderError(err);
      }
    }
    if (!loaded) {
      throw Object.assign(new Error(lastErr || ("Snapshot " + sid + " not found")), { statusCode: 404 });
    }

    const inner = loaded.snapshot || {};
    const records = Array.isArray(inner.records) ? inner.records : [];
    const expectedRecordsSha = inner.recordsSha256 || crypto.createHash("sha256").update(JSON.stringify(records), "utf8").digest("hex");
    const actualRecordsSha = crypto.createHash("sha256").update(JSON.stringify(records), "utf8").digest("hex");
    if (expectedRecordsSha !== actualRecordsSha) {
      throw new Error("Snapshot records checksum mismatch");
    }

    const nodeDoc = await resolveNodeForUser(userId, nodeId || inner.nodeId, activeNodesMap, true);
    const restoreRes = await sendToNodeFn(nodeDoc.nodeId, userId, {
      type: "admin_op",
      op: "snapshot_restore",
      payload: {
        confirm: "RESTORE",
        sha256: actualRecordsSha,
        records,
        flushBeforeImport: true
      }
    }, 30000);

    recordAuditLog({
      ownerId: userId,
      nodeId: nodeDoc.nodeId,
      category: "BACKUP",
      action: "external_snapshot_restored",
      level: "warn",
      actor,
      ip,
      message: `Restored ${sid} (${records.length} keys) from ${sourceTarget.provider} (${sourceTarget.name})`
    });

    return {
      ok: true,
      snapshotId: sid,
      nodeId: nodeDoc.nodeId,
      sourceTargetId: sourceTarget.id,
      sourceProvider: sourceTarget.provider,
      ...restoreRes
    };
  }

  let schedulerTimer = null;
  function initScheduler({ sendToNodeFn, activeNodesMap }) {
    if (schedulerTimer) return;
    schedulerTimer = setInterval(async () => {
      try {
        const due = await store.listDueScheduled(Date.now());
        for (const t of due) {
          const intervalMs = Number(t.scheduleIntervalMinutes || 0) * 60_000;
          if (t.lastBackupAt && Date.now() - new Date(t.lastBackupAt).getTime() < intervalMs) continue;
          await runBackup({
            userId: t.userId,
            nodeId: t.nodeId,
            actor: "scheduler",
            sendToNodeFn,
            activeNodesMap
          }).catch(() => {});
        }
      } catch {}
    }, 60 * 1000);
    schedulerTimer.unref();
  }

  function stopScheduler() {
    if (schedulerTimer) {
      clearInterval(schedulerTimer);
      schedulerTimer = null;
    }
  }

  return {
    store,
    createTarget,
    saveSupabaseOAuthTarget,
    deleteTarget,
    testTarget,
    runBackup,
    listSnapshots,
    restoreSnapshot,
    initScheduler,
    stopScheduler,
    oauthPendingStore,
    sanitizeTargetView
  };
}

function attachExternalBackupRoutes(app, deps) {
  const {
    requireAuth,
    safeError,
    extractClientIp,
    getBaseUrl,
    sendToNode,
    activeNodes
  } = deps;
  const service = deps.service || createExternalBackupService(deps);

  // Supabase OAuth2 + PKCE Start
  app.get("/api/backups/oauth/supabase/start", requireAuth, (req, res) => {
    try {
      const platform = req.query.platform === "android" ? "android" : "web";
      const base = typeof getBaseUrl === "function" ? getBaseUrl(req) : "https://redrelay.onrender.com";
      const cfg = getSupabaseOauthConfig();
      const redirectUri = process.env.SUPABASE_OAUTH_REDIRECT_URI || (base + "/api/backups/oauth/supabase/callback");
      if (!cfg.configured) {
        return res.status(503).json({
          ok: false,
          code: "SUPABASE_OAUTH_NOT_CONFIGURED",
          error: "Supabase OAuth is not configured on this server. Set SUPABASE_OAUTH_CLIENT_ID & SUPABASE_OAUTH_CLIENT_SECRET or use Manual Postgres URI / Service Key."
        });
      }
      const { authorizeUrl } = buildSupabaseAuthorizeUrl({
        userId: req.user._id,
        platform,
        clientId: cfg.clientId,
        redirectUri
      });
      if (req.query.json === "1") {
        return res.json({ ok: true, authorizeUrl });
      }
      return res.redirect(302, authorizeUrl);
    } catch (err) {
      safeError(res, err);
    }
  });

  // Supabase OAuth2 Callback
  app.get("/api/backups/oauth/supabase/callback", async (req, res) => {
    try {
      const { code, state, error, error_description } = req.query || {};
      const parsedState = verifySupabaseOAuthState(String(state || ""));
      if (!parsedState) {
        return res.status(400).send("Invalid or expired Supabase OAuth state. Return to RedRelay and try again.");
      }
      if (error) {
        const errMsg = encodeURIComponent(sanitizeProviderError(error_description || error));
        if (parsedState.platform === "android") {
          return res.redirect(302, `redrelay://oauth/supabase?error=${errMsg}`);
        }
        return res.redirect(302, `/console?supabase_oauth=error&msg=${errMsg}#backups`);
      }
      const base = typeof getBaseUrl === "function" ? getBaseUrl(req) : "https://redrelay.onrender.com";
      const redirectUri = process.env.SUPABASE_OAUTH_REDIRECT_URI || (base + "/api/backups/oauth/supabase/callback");
      const tokens = await exchangeSupabaseOAuthCode({
        code: String(code || ""),
        codeVerifier: parsedState.codeVerifier,
        redirectUri,
        fetchFn: deps.fetchFn
      });
      const { organizations, projects } = await listSupabaseProjectsAndOrgs({
        accessToken: tokens.accessToken,
        fetchFn: deps.fetchFn
      });

      pruneExpiredOAuthPending();
      const sessionToken = crypto.randomBytes(24).toString("base64url");
      oauthPendingStore.set(sessionToken, {
        userId: String(parsedState.userId),
        encCreds: encryptTargetCredentials(parsedState.userId, tokens),
        organizations,
        projects,
        expiresAt: Date.now() + OAUTH_PENDING_TTL_MS
      });

      if (parsedState.platform === "android") {
        return res.redirect(302, `redrelay://oauth/supabase?session=${encodeURIComponent(sessionToken)}`);
      }
      return res.redirect(302, `/console?supabase_oauth=pick&session=${encodeURIComponent(sessionToken)}#backups`);
    } catch (err) {
      return res.status(500).send("Supabase OAuth error: " + sanitizeProviderError(err));
    }
  });

  // Retrieve pending authorized projects list (never returns tokens!)
  app.get("/api/backups/oauth/supabase/pending", requireAuth, (req, res) => {
    pruneExpiredOAuthPending();
    const sess = oauthPendingStore.get(String(req.query.session || "").trim());
    if (!sess || String(sess.userId) !== String(req.user._id)) {
      return res.status(404).json({ ok: false, error: "Supabase OAuth session expired or not found" });
    }
    res.json({ ok: true, organizations: sess.organizations || [], projects: sess.projects || [] });
  });

  // Complete Supabase OAuth Target Setup
  app.post("/api/backups/oauth/supabase/select-project", requireAuth, async (req, res) => {
    try {
      const target = await service.saveSupabaseOAuthTarget({
        userId: req.user._id,
        sessionToken: req.body && req.body.session,
        projectRef: req.body && req.body.projectRef,
        name: req.body && req.body.name,
        isDefault: Boolean(req.body && req.body.isDefault),
        mirrorAllBackups: Boolean(req.body && req.body.mirrorAllBackups),
        scheduleIntervalMinutes: Number((req.body && req.body.scheduleIntervalMinutes) || 0),
        nodeId: req.body && req.body.nodeId,
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      res.status(201).json({ ok: true, target });
    } catch (err) {
      safeError(res, err);
    }
  });

  // List configured external backup targets
  app.get("/api/backups/targets", requireAuth, async (req, res) => {
    try {
      const docs = await service.store.listByUser(req.user._id);
      const cfg = getSupabaseOauthConfig();
      res.json({
        ok: true,
        supabaseOauthConfigured: cfg.configured,
        targets: docs.map(sanitizeTargetView)
      });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Add manual target (Supabase manual, Turso, MongoDB Atlas)
  app.post("/api/backups/targets", requireAuth, async (req, res) => {
    try {
      const target = await service.createTarget(req.user._id, req.body || {}, {
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      res.status(201).json({ ok: true, target });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Update target settings
  app.patch("/api/backups/targets/:id", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const patch = {};
      if (typeof b.name === "string" && b.name.trim()) patch.name = b.name.trim().slice(0, 80);
      if (typeof b.enabled === "boolean") patch.enabled = b.enabled;
      if (typeof b.mirrorAllBackups === "boolean") patch.mirrorAllBackups = b.mirrorAllBackups;
      if (b.priority !== undefined) {
        const p = Number(b.priority);
        if (!Number.isFinite(p)) return res.status(400).json({ ok: false, error: "Invalid priority" });
        patch.priority = Math.max(1, Math.min(10000, Math.round(p)));
      }
      if (b.scheduleIntervalMinutes !== undefined) {
        const s = Number(b.scheduleIntervalMinutes);
        if (!ALLOWED_SCHEDULES.has(s)) {
          return res.status(400).json({ ok: false, error: "scheduleIntervalMinutes must be 0, 60, 360, or 1440" });
        }
        patch.scheduleIntervalMinutes = s;
      }
      const updated = await service.store.updateOne(req.params.id, req.user._id, patch);
      if (!updated) return res.status(404).json({ ok: false, error: "Backup target not found" });
      res.json({ ok: true, target: sanitizeTargetView(updated) });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Atomic Set Primary Default
  app.post("/api/backups/targets/:id/set-default", requireAuth, async (req, res) => {
    try {
      const updated = await service.store.setDefaultAtomic(req.params.id, req.user._id);
      if (!updated) return res.status(404).json({ ok: false, error: "Backup target not found" });
      res.json({ ok: true, target: sanitizeTargetView(updated) });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Delete target cleanly (auto-promotes next enabled target if default deleted)
  app.delete("/api/backups/targets/:id", requireAuth, async (req, res) => {
    try {
      const removed = await service.deleteTarget(req.user._id, req.params.id, {
        actor: req.user.username,
        ip: extractClientIp(req)
      });
      if (!removed) return res.status(404).json({ ok: false, error: "Backup target not found" });
      res.json({ ok: true, deletedId: removed.id });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Live Connectivity + Write/Read Test
  app.post("/api/backups/targets/:id/test", requireAuth, async (req, res) => {
    try {
      const result = await service.testTarget(req.user._id, req.params.id);
      res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
      safeError(res, err);
    }
  });

  // Run Snapshot Backup (Primary + Optional Mirror / Automatic Failover)
  app.post("/api/backups/run", requireAuth, async (req, res) => {
    try {
      const result = await service.runBackup({
        userId: req.user._id,
        nodeId: req.body && req.body.nodeId,
        actor: req.user.username,
        ip: extractClientIp(req),
        sendToNodeFn: sendToNode,
        activeNodesMap: activeNodes
      });
      res.json(result);
    } catch (err) {
      safeError(res, err);
    }
  });

  // List Stored Snapshots Across Primary + Secondaries
  app.get("/api/backups/snapshots", requireAuth, async (req, res) => {
    try {
      const limit = Math.max(1, Math.min(50, Number(req.query.limit || 20)));
      const result = await service.listSnapshots(req.user._id, limit);
      res.json({ ok: true, ...result });
    } catch (err) {
      safeError(res, err);
    }
  });

  // Restore Snapshot to Target Redis Node (SHA-256 verified)
  app.post("/api/backups/restore", requireAuth, async (req, res) => {
    try {
      const result = await service.restoreSnapshot({
        userId: req.user._id,
        snapshotId: req.body && req.body.snapshotId,
        targetId: req.body && req.body.targetId,
        nodeId: req.body && req.body.nodeId,
        confirm: req.body && req.body.confirm,
        actor: req.user.username,
        ip: extractClientIp(req),
        sendToNodeFn: sendToNode,
        activeNodesMap: activeNodes
      });
      res.json(result);
    } catch (err) {
      safeError(res, err);
    }
  });

  return service;
}

module.exports = {
  createExternalBackupService,
  attachExternalBackupRoutes,
  sanitizeTargetView
};
