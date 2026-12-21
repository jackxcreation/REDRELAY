"use strict";

const mongoose = require("mongoose");
const models = require("./models");
const {
  User, Session, Node, ApiToken, ErrorLog, PairingSession,
  NodeSnapshot, BridgeDeadLetter, SponsorTip, SupportTicket
} = models;
const { recordAuditLog } = require("./db-logger");
const { sendAdminOpsAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert } = require("./utils/email-bridge");
const { activeNodes, clientSocketsByNodeId } = require("./relay");
const { primaryHubLease } = require("./hub-lease");

const ATLAS_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const DIGEST_POLL_INTERVAL_MS = 60 * 1000;
const ATLAS_ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000;

let atlasTimer = null;
let digestTimer = null;
let lastAtlasAlertMs = 0;
let lastDigestDateMem = "";

const guardRuntime = {
  running: false,
  lastAtlasCheckAt: null,
  lastAtlasStats: null,
  lastPruneAt: null,
  lastPruneSummary: null,
  lastDigestSentAt: null,
  lastDigestDateIst: null
};

function getIstClock(dateObj) {
  const d = dateObj ? new Date(dateObj) : new Date();
  const ist = new Date(d.getTime() + 330 * 60 * 1000);
  const yyyy = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(ist.getUTCDate()).padStart(2, "0");
  return { dateStr: yyyy + "-" + mm + "-" + dd, hour: ist.getUTCHours(), minute: ist.getUTCMinutes() };
}

function fmtMb(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(2) + " MB";
}

async function readAtlasDbStats() {
  if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) return null;
  const st = await mongoose.connection.db.stats();
  const quotaMb = Math.max(64, Number(process.env.ATLAS_QUOTA_MB || 512));
  const quotaBytes = quotaMb * 1024 * 1024;
  const usedBytes = Number(st.storageSize || 0) + Number(st.indexSize || 0);
  const pct = Number(Math.min(100, (usedBytes / quotaBytes) * 100).toFixed(2));
  return { collections: st.collections || 0, objects: st.objects || 0, dataSize: st.dataSize || 0, storageSize: st.storageSize || 0, indexSize: st.indexSize || 0, usedBytes, quotaBytes, quotaMb, pct };
}

async function runAtlasStorageGuard(opts) {
  const o = opts || {};
  const force = Boolean(o.force);
  const aggressiveReq = Boolean(o.aggressive);
  const actor = String(o.actor || "atlas_auto_guard");
  const warnPct = Math.max(40, Math.min(95, Number(process.env.ATLAS_WARN_PCT || 75)));
  const critPct = Math.max(warnPct + 5, Math.min(98, Number(process.env.ATLAS_CRIT_PCT || 85)));

  const before = await readAtlasDbStats();
  guardRuntime.lastAtlasCheckAt = new Date().toISOString();
  guardRuntime.lastAtlasStats = before;
  if (!before) return { ok: false, skipped: true, reason: "MongoDB not connected" };

  const shouldPrune = force || aggressiveReq || before.pct >= warnPct;
  const runAggressive = aggressiveReq || before.pct >= critPct;
  const pruned = { sessions: 0, pairings: 0, resolvedErrors: 0, orphanSnapshots: 0, oldErrors: 0, oldDlq: 0, expiredVaults: 0 };

  if (shouldPrune) {
    const now = new Date();
    const activeNodeIds = (await Node.find({ revoked: false }).select("nodeId").lean().catch(() => [])).map((n) => n.nodeId);
    const [sDel, pDel, eDel, snDel] = await Promise.all([
      Session.deleteMany({ $or: [{ expiresAt: { $lte: now } }, { status: "revoked" }] }).catch(() => ({ deletedCount: 0 })),
      PairingSession.deleteMany({ expiresAt: { $lte: now } }).catch(() => ({ deletedCount: 0 })),
      ErrorLog.deleteMany({ resolved: true }).catch(() => ({ deletedCount: 0 })),
      NodeSnapshot.deleteMany({ logicalNodeId: { $nin: activeNodeIds } }).catch(() => ({ deletedCount: 0 }))
    ]);
    pruned.sessions = sDel.deletedCount || 0;
    pruned.pairings = pDel.deletedCount || 0;
    pruned.resolvedErrors = eDel.deletedCount || 0;
    pruned.orphanSnapshots = snDel.deletedCount || 0;

    if (runAggressive) {
      const d3 = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      const d14 = new Date(Date.now() - 14 * 24 * 3600 * 1000);
      const [oldE, oldD] = await Promise.all([
        ErrorLog.deleteMany({ statusCode: { $lt: 500 }, timestamp: { $lte: d3 } }).catch(() => ({ deletedCount: 0 })),
        BridgeDeadLetter.deleteMany({ failedAt: { $lte: d14 } }).catch(() => ({ deletedCount: 0 }))
      ]);
      pruned.oldErrors = oldE.deletedCount || 0;
      pruned.oldDlq = oldD.deletedCount || 0;
      if (models.AdminVaultSession) {
        const vDel = await models.AdminVaultSession.deleteMany({ expiresAt: { $lte: now } }).catch(() => ({ deletedCount: 0 }));
        pruned.expiredVaults = vDel.deletedCount || 0;
      }
    }

    const after = (await readAtlasDbStats()) || before;
    const totalCleaned = Object.values(pruned).reduce((a, b) => a + Number(b || 0), 0);
    guardRuntime.lastPruneAt = new Date().toISOString();
    guardRuntime.lastAtlasStats = after;
    guardRuntime.lastPruneSummary = { beforePct: before.pct, afterPct: after.pct, totalCleaned, aggressive: runAggressive, pruned };

    recordAuditLog({
      category: "SYSTEM", action: "atlas_auto_guard_prune",
      level: after.pct >= critPct ? "error" : "warn", actor,
      message: "Atlas Auto-Guard cleaned " + totalCleaned + " stale docs (" + fmtMb(before.usedBytes) + " [" + before.pct + "%] -> " + fmtMb(after.usedBytes) + " [" + after.pct + "%])"
    });

    const nowMs = Date.now();
    if (force || (before.pct >= warnPct && nowMs - lastAtlasAlertMs >= ATLAS_ALERT_COOLDOWN_MS)) {
      lastAtlasAlertMs = nowMs;
      const payload = {
        code: "ATLAS_STORAGE_GUARD",
        severity: after.pct >= critPct ? "critical" : (before.pct >= warnPct ? "warn" : "info"),
        title: "MongoDB Atlas Storage Guard Report", actor,
        message: "Auto-Guard pruned " + totalCleaned + " stale records on your " + before.quotaMb + " MB Hub Atlas.",
        fields: { Before: fmtMb(before.usedBytes) + " (" + before.pct + "%)", After: fmtMb(after.usedBytes) + " (" + after.pct + "%)", Cleaned: totalCleaned + " docs", Mode: runAggressive ? "Aggressive" : "Standard" },
        tab: "logs"
      };
      Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]).catch(() => {});
    }
    return { ok: true, pruned: true, totalCleaned, details: pruned, before, after };
  }
  return { ok: true, pruned: false, totalCleaned: 0, before, after: before };
}

async function buildDailyDigestSnapshot() {
  const h24 = new Date(Date.now() - 24 * 3600 * 1000);
  const [totalUsers, newUsers24h, byoUsers, allNodes, totalTokens, errors24h, errors5xx24h, openTickets, pendingTips, verifiedTips, atlas] = await Promise.all([
    User.countDocuments({}),
    User.countDocuments({ createdAt: { $gte: h24 } }),
    User.countDocuments({ "userStorage.enabled": true, "userStorage.mongoUriEnc": { $ne: null } }),
    Node.find({ revoked: false, isEphemeralSlot: { $ne: true } }).select("nodeId runtimeType").lean(),
    ApiToken.countDocuments({ revoked: false }),
    ErrorLog.countDocuments({ timestamp: { $gte: h24 } }),
    ErrorLog.countDocuments({ timestamp: { $gte: h24 }, statusCode: { $gte: 500 } }),
    SupportTicket.countDocuments({ status: { $in: ["open", "in_progress"] } }),
    SponsorTip.countDocuments({ status: "pending" }),
    SponsorTip.find({ status: "verified" }).select("amount currency").lean(),
    readAtlasDbStats()
  ]);
  let onlineNodes = 0;
  const byRt = { termux: 0, pc: 0, render: 0, github: 0 };
  for (const n of allNodes) {
    const rt = String(n.runtimeType || "termux").toLowerCase();
    if (rt === "github") byRt.github++; else if (rt === "render") byRt.render++; else if (rt === "pc" || rt === "desktop") byRt.pc++; else byRt.termux++;
    const live = activeNodes.get(n.nodeId);
    if (live && live.ws && live.ws.readyState === 1) onlineNodes++;
  }
  let wsClients = 0; for (const s of clientSocketsByNodeId.values()) wsClients += s.size;
  let verifiedInr = 0; for (const t of verifiedTips) if (String(t.currency || "INR").toUpperCase() === "INR") verifiedInr += Number(t.amount || 0);
  return { generatedAt: new Date().toISOString(), dateIst: getIstClock().dateStr, users: { total: totalUsers, new24h: newUsers24h, byoMongoUsers: byoUsers }, nodes: { online: onlineNodes, total: allNodes.length, byRt }, wsClients, totalTokens, errors: { total24h: errors24h, server5xx24h: errors5xx24h }, support: { openTickets }, sponsor: { pendingTips, verifiedInr }, atlas };
}

async function sendDailyAdminDigest(opts) {
  const o = opts || {};
  const force = Boolean(o.force);
  const actor = String(o.actor || "daily_digest_scheduler");
  if (mongoose.connection.readyState !== 1) return { ok: false, skipped: true, reason: "DB disconnected" };
  const clock = getIstClock();
  if (!force) {
    if (String(process.env.ADMIN_DIGEST_ENABLED || "true").toLowerCase() === "false") return { ok: true, skipped: true, reason: "Digest disabled" };
    const targetHour = Math.max(0, Math.min(23, Number(process.env.ADMIN_DIGEST_HOUR_IST || 9)));
    if (clock.hour < targetHour) return { ok: true, skipped: true, reason: "Before scheduled IST hour" };
    if (lastDigestDateMem === clock.dateStr) return { ok: true, skipped: true, reason: "Already sent today" };
    if (models.PlatformSetting) {
      const doc = await models.PlatformSetting.findOne({ key: "admin_digest_state" }).lean().catch(() => null);
      if (doc && doc.value && doc.value.lastSentDateIst === clock.dateStr) { lastDigestDateMem = clock.dateStr; return { ok: true, skipped: true, reason: "Already sent today (DB)" }; }
    }
  }
  const snap = await buildDailyDigestSnapshot();
  const atlasTxt = snap.atlas ? (fmtMb(snap.atlas.usedBytes) + " / " + snap.atlas.quotaMb + " MB (" + snap.atlas.pct + "%)") : "N/A";
  const payload = {
    code: "ADMIN_DAILY_DIGEST",
    severity: snap.errors.server5xx24h > 10 || (snap.atlas && snap.atlas.pct >= 80) ? "warn" : "info",
    title: "RedRelay Morning Founder Digest (" + snap.dateIst + ")", actor,
    message: "24h Pulse: +" + snap.users.new24h + " new user(s) (" + snap.users.total + " total, " + snap.users.byoMongoUsers + " BYO Mongo), " + snap.nodes.online + "/" + snap.nodes.total + " nodes online, " + snap.errors.server5xx24h + " 5xx errors.",
    fields: { Users: snap.users.total + " (+" + snap.users.new24h + " 24h · " + snap.users.byoMongoUsers + " BYO DB)", Fleet: snap.nodes.online + "/" + snap.nodes.total + " online (T:" + snap.nodes.byRt.termux + " P:" + snap.nodes.byRt.pc + " R:" + snap.nodes.byRt.render + " G:" + snap.nodes.byRt.github + ")", LiveTraffic: snap.wsClients + " SDK WS · " + snap.totalTokens + " tokens", Errors24h: snap.errors.total24h + " (" + snap.errors.server5xx24h + " 5xx)", Inbox: snap.support.openTickets + " tickets · " + snap.sponsor.pendingTips + " pending tips (INR " + snap.sponsor.verifiedInr + ")", AtlasDB: atlasTxt },
    tab: "overview"
  };
  const [tg, em] = await Promise.allSettled([sendAdminOpsAlert(payload), sendAdminEmailAlert(payload)]);
  lastDigestDateMem = clock.dateStr;
  guardRuntime.lastDigestDateIst = clock.dateStr;
  guardRuntime.lastDigestSentAt = new Date().toISOString();
  if (models.PlatformSetting) {
    await models.PlatformSetting.findOneAndUpdate({ key: "admin_digest_state" }, { $set: { value: { lastSentDateIst: clock.dateStr, lastSentAt: guardRuntime.lastDigestSentAt }, updatedBy: actor } }, { upsert: true }).catch(() => {});
  }
  recordAuditLog({ category: "SYSTEM", action: "admin_daily_digest_sent", level: "info", actor, message: "Dispatched daily founder digest (TG=" + tg.status + ", Email=" + em.status + ")" });
  return { ok: true, sent: true, telegram: tg.status, email: em.status, snapshot: snap };
}

function initPlatformGuard() {
  stopPlatformGuard();
  guardRuntime.running = true;
  const tickAtlas = () => { if (primaryHubLease.isValid() && mongoose.connection.readyState === 1) runAtlasStorageGuard({ force: false }).catch((e) => console.warn("[AtlasGuard]", e.message)); };
  const tickDigest = () => { if (primaryHubLease.isValid() && mongoose.connection.readyState === 1) sendDailyAdminDigest({ force: false }).catch((e) => console.warn("[DailyDigest]", e.message)); };
  setTimeout(tickAtlas, 15000).unref();
  atlasTimer = setInterval(tickAtlas, ATLAS_CHECK_INTERVAL_MS); atlasTimer.unref();
  digestTimer = setInterval(tickDigest, DIGEST_POLL_INTERVAL_MS); digestTimer.unref();
}

function stopPlatformGuard() {
  guardRuntime.running = false;
  if (atlasTimer) { clearInterval(atlasTimer); atlasTimer = null; }
  if (digestTimer) { clearInterval(digestTimer); digestTimer = null; }
}

function getPlatformGuardStatus() {
  return Object.assign({}, guardRuntime, {
    digestEnabled: String(process.env.ADMIN_DIGEST_ENABLED || "true").toLowerCase() !== "false",
    digestHourIst: Math.max(0, Math.min(23, Number(process.env.ADMIN_DIGEST_HOUR_IST || 9))),
    atlasQuotaMb: Math.max(64, Number(process.env.ATLAS_QUOTA_MB || 512)),
    atlasWarnPct: Math.max(40, Math.min(95, Number(process.env.ATLAS_WARN_PCT || 75))),
    atlasCritPct: Math.max(50, Math.min(98, Number(process.env.ATLAS_CRIT_PCT || 85)))
  });
}

module.exports = { getIstClock, readAtlasDbStats, runAtlasStorageGuard, buildDailyDigestSnapshot, sendDailyAdminDigest, initPlatformGuard, stopPlatformGuard, getPlatformGuardStatus };
