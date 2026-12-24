"use strict";

const mongoose = require("mongoose");
const { AuditLog, ErrorLog, Session, Node, DatabaseRecord, ApiToken, SystemConfig, Alert } = require("./models");
const { recordAuditLog } = require("./db-logger");

const ALLOWED_CATEGORIES = new Set(["AUTH", "SESSION", "PASSWORD", "DB", "TOKEN", "DEVICE", "CONFIG", "CLI", "BACKUP", "SYSTEM"]);
const ALLOWED_LEVELS = new Set(["info", "warn", "error"]);
const ALLOWED_SOURCES = new Set(["hub", "gateway", "agent", "ws", "auth", "db"]);

const RANGE_MS = {
  "1h": 60 * 60 * 1000,
  "6h": 6 * 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000
};

function parseTimeRangeStart(rangeKey) {
  const k = String(rangeKey || "24h").trim().toLowerCase();
  if (k === "all") return null;
  const ms = RANGE_MS[k] || RANGE_MS["24h"];
  return new Date(Date.now() - ms);
}

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function csvSafeCell(val) {
  let s = String(val ?? "").replace(/\r?\n/g, " ");
  // Prevent CSV formula injection in Excel / Sheets
  if (/^[ \t]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) s = "'" + s;
  if (/[",]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function rowsToCsv(headers, rows) {
  const headLine = headers.map((h) => csvSafeCell(h.label)).join(",");
  const bodyLines = rows.map((row) => headers.map((h) => csvSafeCell(h.get(row))).join(","));
  return [headLine, ...bodyLines].join("\n") + "\n";
}

function buildTimeBuckets(auditTimestamps, errorTimestamps, warnTimestamps, rangeKey) {
  const k = String(rangeKey || "24h").trim().toLowerCase();
  const spanMs = RANGE_MS[k] || RANGE_MS["24h"];
  const bucketCount = k === "1h" ? 12 : k === "6h" ? 12 : k === "7d" ? 14 : 16;
  const now = Date.now();
  const start = now - spanMs;
  const step = spanMs / bucketCount;

  const buckets = Array.from({ length: bucketCount }, (_, i) => {
    const t0 = start + i * step;
    const d = new Date(t0);
    const label = spanMs <= 24 * 60 * 60 * 1000
      ? (String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"))
      : ((d.getMonth() + 1) + "/" + d.getDate());
    return { ts: new Date(t0).toISOString(), label, activity: 0, warnings: 0, errors: 0 };
  });

  const place = (list, field) => {
    for (const ts of list) {
      const ms = new Date(ts).getTime();
      if (!Number.isFinite(ms) || ms < start) continue;
      const idx = Math.min(bucketCount - 1, Math.max(0, Math.floor((ms - start) / step)));
      buckets[idx][field]++;
    }
  };
  place(auditTimestamps, "activity");
  place(warnTimestamps, "warnings");
  place(errorTimestamps, "errors");
  return buckets;
}

function groupErrorsByFingerprint(errors) {
  const map = new Map();
  for (const e of errors || []) {
    const fp = [String(e.source || "hub"), String(e.statusCode || 500), String(e.code || "ERR"), String(e.path || "-")].join("|");
    const prev = map.get(fp);
    if (!prev) {
      map.set(fp, {
        fingerprint: fp,
        sampleId: String(e._id || ""),
        source: e.source || "hub",
        statusCode: Number(e.statusCode || 500),
        code: e.code || "ERR_INTERNAL",
        path: e.path || "-",
        method: e.method || "",
        message: e.message || "",
        count: 1,
        openCount: e.resolved ? 0 : 1,
        firstSeenAt: e.timestamp,
        lastSeenAt: e.timestamp
      });
    } else {
      prev.count++;
      if (!e.resolved) prev.openCount++;
      if (new Date(e.timestamp) > new Date(prev.lastSeenAt)) {
        prev.lastSeenAt = e.timestamp;
        prev.message = e.message || prev.message;
        prev.sampleId = String(e._id || prev.sampleId);
      }
      if (new Date(e.timestamp) < new Date(prev.firstSeenAt)) prev.firstSeenAt = e.timestamp;
    }
  }
  return Array.from(map.values()).sort((a, b) => (b.openCount - a.openCount) || (b.count - a.count) || (new Date(b.lastSeenAt) - new Date(a.lastSeenAt)));
}

function attachLogsRoutes(app, deps) {
  const { requireAuth, safeError, extractClientIp } = deps;

  // 1. Unified Logs Analytics, Volume Histogram & Persistence Overview
  app.get("/api/logs/analytics", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      const range = String(req.query.range || "24h").trim().toLowerCase();
      const since = parseTimeRangeStart(range);
      const nodeId = String(req.query.nodeId || "").trim();

      const auditMatch = { ownerId: uid };
      const errMatch = { ownerId: uid };
      if (since) {
        auditMatch.timestamp = { $gte: since };
        errMatch.timestamp = { $gte: since };
      }
      if (nodeId && nodeId !== "ALL") {
        auditMatch.nodeId = nodeId;
        errMatch.nodeId = nodeId;
      }

      const [
        activeSessions, nodesCount, databasesCount, tokensCount, configsCount,
        totalAuditAll, totalErrorAll, unresolvedErrorsAll, openAlerts,
        recentAudits, recentErrors
      ] = await Promise.all([
        Session.countDocuments({ userId: uid, expiresAt: { $gt: new Date() } }).catch(() => 0),
        Node.countDocuments({ ownerId: uid, revoked: false, isEphemeralSlot: { $ne: true } }).catch(() => 0),
        DatabaseRecord.countDocuments({ ownerId: uid }).catch(() => 0),
        ApiToken.countDocuments({ ownerId: uid, revoked: false }).catch(() => 0),
        SystemConfig.countDocuments({ ownerId: uid }).catch(() => 0),
        AuditLog.countDocuments({ ownerId: uid }).catch(() => 0),
        ErrorLog.countDocuments({ ownerId: uid }).catch(() => 0),
        ErrorLog.countDocuments({ ownerId: uid, resolved: { $ne: true } }).catch(() => 0),
        Alert.countDocuments({ ownerId: uid, status: "open" }).catch(() => 0),
        AuditLog.find(auditMatch).sort({ timestamp: -1 }).limit(1200).select("category level actor ip timestamp").lean().catch(() => []),
        ErrorLog.find(errMatch).sort({ timestamp: -1 }).limit(800).select("_id source statusCode code path method message ip resolved timestamp").lean().catch(() => [])
      ]);

      const byCategory = {};
      const byLevel = { info: 0, warn: 0, error: 0 };
      const actorCounts = new Map();
      const ipCounts = new Map();
      const auditTs = [];
      const warnTs = [];

      for (const a of recentAudits) {
        const cat = String(a.category || "SYSTEM").toUpperCase();
        byCategory[cat] = (byCategory[cat] || 0) + 1;
        const lv = ALLOWED_LEVELS.has(a.level) ? a.level : "info";
        byLevel[lv]++;
        if (a.actor) actorCounts.set(a.actor, (actorCounts.get(a.actor) || 0) + 1);
        if (a.ip) ipCounts.set(a.ip, (ipCounts.get(a.ip) || 0) + 1);
        auditTs.push(a.timestamp);
        if (lv === "warn" || lv === "error") warnTs.push(a.timestamp);
      }

      const bySource = {};
      const byStatusClass = { "4xx": 0, "5xx": 0, other: 0 };
      const errTs = [];
      let rangeUnresolved = 0;

      for (const e of recentErrors) {
        const src = String(e.source || "hub").toLowerCase();
        bySource[src] = (bySource[src] || 0) + 1;
        const sc = Number(e.statusCode || 500);
        if (sc >= 400 && sc < 500) byStatusClass["4xx"]++;
        else if (sc >= 500) byStatusClass["5xx"]++;
        else byStatusClass.other++;
        if (!e.resolved) rangeUnresolved++;
        errTs.push(e.timestamp);
      }

      const topActors = Array.from(actorCounts.entries())
        .sort((a, b) => b[1] - a[1]).slice(0, 6)
        .map(([actor, count]) => ({ actor, count }));
      const topIps = Array.from(ipCounts.entries())
        .sort((a, b) => b[1] - a[1]).slice(0, 6)
        .map(([ip, count]) => ({ ip, count }));

      const topErrorGroups = groupErrorsByFingerprint(recentErrors).slice(0, 8);
      const timeline = buildTimeBuckets(auditTs, errTs, warnTs, range === "all" ? "30d" : range);
      const totalEventsRange = recentAudits.length + recentErrors.length;
      const errorRatePct = totalEventsRange ? Number(((recentErrors.length / totalEventsRange) * 100).toFixed(1)) : 0;

      res.json({
        ok: true,
        range,
        dbConnected: mongoose.connection.readyState === 1,
        overview: {
          activeSessions,
          nodes: nodesCount,
          databases: databasesCount,
          tokens: tokensCount,
          configs: configsCount,
          totalAuditAll,
          totalErrorAll,
          unresolvedErrorsAll,
          openAlerts,
          rangeAuditCount: recentAudits.length,
          rangeWarnCount: byLevel.warn + byLevel.error,
          rangeErrorCount: recentErrors.length,
          rangeUnresolvedErrors: rangeUnresolved,
          errorRatePct
        },
        timeline,
        byCategory,
        byLevel,
        bySource,
        byStatusClass,
        topActors,
        topIps,
        topErrorGroups
      });
    } catch (err) { safeError(res, err, "Failed to compute log analytics"); }
  });

  // 2. Paginated, Multi-Filter MongoDB Activity Feed
  app.get("/api/logs/activity", requireAuth, async (req, res) => {
    try {
      const q = { ownerId: req.user._id };
      const nodeId = String(req.query.nodeId || "").trim();
      const cat = String(req.query.category || "ALL").trim().toUpperCase();
      const level = String(req.query.level || "ALL").trim().toLowerCase();
      const corrId = String(req.query.correlationId || "").trim().slice(0, 64);
      const since = parseTimeRangeStart(req.query.range || "all");

      if (nodeId && nodeId !== "ALL") q.nodeId = nodeId;
      if (cat !== "ALL" && ALLOWED_CATEGORIES.has(cat)) q.category = cat;
      if (level !== "ALL" && ALLOWED_LEVELS.has(level)) q.level = level;
      if (corrId) q.correlationId = corrId;
      if (since) q.timestamp = { $gte: since };

      const search = String(req.query.q || "").trim().slice(0, 100);
      if (search) {
        const re = new RegExp(escapeRegex(search), "i");
        q.$or = [{ message: re }, { action: re }, { category: re }, { actor: re }, { ip: re }, { correlationId: re }];
      }

      const limit = Math.max(10, Math.min(100, Number(req.query.limit || 40)));
      const page = Math.max(1, Math.min(500, Number(req.query.page || 1)));
      const skip = (page - 1) * limit;

      const [total, logs] = await Promise.all([
        AuditLog.countDocuments(q),
        AuditLog.find(q).sort({ timestamp: -1 }).skip(skip).limit(limit).lean()
      ]);

      res.json({
        ok: true,
        total,
        page,
        limit,
        pages: Math.max(1, Math.ceil(total / limit)),
        logs
      });
    } catch (err) { safeError(res, err, "Failed to load activity logs"); }
  });

  // 3. Paginated, Deduplicated & Filterable Error Tracker
  app.get("/api/logs/errors/list", requireAuth, async (req, res) => {
    try {
      const q = { ownerId: req.user._id };
      const nodeId = String(req.query.nodeId || "").trim();
      const source = String(req.query.source || "ALL").trim().toLowerCase();
      const statusGroup = String(req.query.statusGroup || "ALL").trim().toLowerCase();
      const resolvedState = String(req.query.resolved || "all").trim().toLowerCase();
      const since = parseTimeRangeStart(req.query.range || "all");

      if (nodeId && nodeId !== "ALL") q.nodeId = nodeId;
      if (source !== "all" && ALLOWED_SOURCES.has(source)) q.source = source;
      if (statusGroup === "4xx") q.statusCode = { $gte: 400, $lt: 500 };
      else if (statusGroup === "5xx") q.statusCode = { $gte: 500 };
      if (resolvedState === "open") q.resolved = { $ne: true };
      else if (resolvedState === "resolved") q.resolved = true;
      if (since) q.timestamp = { $gte: since };

      const search = String(req.query.q || "").trim().slice(0, 100);
      if (search) {
        const re = new RegExp(escapeRegex(search), "i");
        q.$or = [{ message: re }, { code: re }, { path: re }, { ip: re }, { correlationId: re }, { stack: re }];
      }

      const limit = Math.max(10, Math.min(100, Number(req.query.limit || 40)));
      const page = Math.max(1, Math.min(500, Number(req.query.page || 1)));
      const skip = (page - 1) * limit;

      const [total, openCount, resolvedCount, errors, forGrouping] = await Promise.all([
        ErrorLog.countDocuments(q),
        ErrorLog.countDocuments({ ownerId: req.user._id, resolved: { $ne: true } }),
        ErrorLog.countDocuments({ ownerId: req.user._id, resolved: true }),
        ErrorLog.find(q).sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
        ErrorLog.find(q).sort({ timestamp: -1 }).limit(300).select("_id source statusCode code path method message resolved timestamp").lean()
      ]);

      res.json({
        ok: true,
        total,
        openCount,
        resolvedCount,
        page,
        limit,
        pages: Math.max(1, Math.ceil(total / limit)),
        groups: groupErrorsByFingerprint(forGrouping).slice(0, 30),
        errors
      });
    } catch (err) { safeError(res, err, "Failed to load error tracker"); }
  });

  // 4. Resolve or Reopen a Single Error Entry (strict ObjectId + owner isolation)
  app.post("/api/logs/errors/:errorId/resolve", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.errorId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid error log ID" });
      const resolved = req.body && typeof req.body.resolved === "boolean" ? req.body.resolved : true;
      const doc = await ErrorLog.findOneAndUpdate(
        { _id: id, ownerId: req.user._id },
        { $set: { resolved } },
        { returnDocument: "after" }
      ).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "Error log not found" });
      res.json({ ok: true, error: doc });
    } catch (err) { safeError(res, err); }
  });

  // 5. Bulk Resolve Open Errors (optionally scoped by code/source/path)
  app.post("/api/logs/errors/bulk-resolve", requireAuth, async (req, res) => {
    try {
      const filter = { ownerId: req.user._id, resolved: { $ne: true } };
      if (req.body && req.body.source && ALLOWED_SOURCES.has(String(req.body.source).toLowerCase())) {
        filter.source = String(req.body.source).toLowerCase();
      }
      if (req.body && typeof req.body.code === "string" && req.body.code.trim()) {
        filter.code = req.body.code.trim().slice(0, 48);
      }
      if (req.body && typeof req.body.path === "string" && req.body.path.trim()) {
        filter.path = req.body.path.trim().slice(0, 180);
      }
      const upd = await ErrorLog.updateMany(filter, { $set: { resolved: true } });
      recordAuditLog({
        ownerId: req.user._id, category: "SYSTEM", action: "errors_bulk_resolved",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Marked " + (upd.modifiedCount || 0) + " error log(s) as resolved"
      });
      res.json({ ok: true, modified: upd.modifiedCount || 0 });
    } catch (err) { safeError(res, err); }
  });

  // 6. Delete a Single Error Log Entry
  app.delete("/api/logs/errors/:errorId", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.errorId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid error log ID" });
      const del = await ErrorLog.deleteOne({ _id: id, ownerId: req.user._id });
      if (!del || !del.deletedCount) return res.status(404).json({ ok: false, error: "Error log not found" });
      res.json({ ok: true, deleted: id });
    } catch (err) { safeError(res, err); }
  });

  // 7. End-to-End Correlation ID Request Tracer (merges AuditLog + ErrorLog chronologically)
  app.get("/api/logs/trace/:correlationId", requireAuth, async (req, res) => {
    try {
      const cid = String(req.params.correlationId || "").trim().slice(0, 64);
      if (!cid || cid.length < 3) return res.status(400).json({ ok: false, error: "Valid correlationId required" });

      const [audits, errors] = await Promise.all([
        AuditLog.find({ ownerId: req.user._id, correlationId: cid }).sort({ timestamp: 1 }).limit(100).lean(),
        ErrorLog.find({ ownerId: req.user._id, correlationId: cid }).sort({ timestamp: 1 }).limit(100).lean()
      ]);

      const timeline = [
        ...audits.map((a) => ({ kind: "audit", timestamp: a.timestamp, id: String(a._id), category: a.category, level: a.level, action: a.action, actor: a.actor, ip: a.ip, nodeId: a.nodeId, message: a.message, meta: a.meta || {} })),
        ...errors.map((e) => ({ kind: "error", timestamp: e.timestamp, id: String(e._id), source: e.source, statusCode: e.statusCode, code: e.code, method: e.method, path: e.path, ip: e.ip, nodeId: e.nodeId, message: e.message, stack: e.stack || "", resolved: Boolean(e.resolved) }))
      ].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

      res.json({ ok: true, correlationId: cid, count: timeline.length, timeline });
    } catch (err) { safeError(res, err, "Correlation trace failed"); }
  });

  // 8. Export Filtered Activity or Error Logs as Safe JSON or CSV
  app.post("/api/logs/export", requireAuth, async (req, res) => {
    try {
      const b = req.body || {};
      const type = b.type === "errors" ? "errors" : "activity";
      const format = b.format === "csv" ? "csv" : "json";
      const since = parseTimeRangeStart(b.range || "30d");

      if (type === "errors") {
        const q = { ownerId: req.user._id };
        if (since) q.timestamp = { $gte: since };
        if (b.source && b.source !== "ALL" && ALLOWED_SOURCES.has(String(b.source).toLowerCase())) q.source = String(b.source).toLowerCase();
        if (b.resolved === "open") q.resolved = { $ne: true };
        else if (b.resolved === "resolved") q.resolved = true;
        const rows = await ErrorLog.find(q).sort({ timestamp: -1 }).limit(500).lean();
        if (format === "csv") {
          const csv = rowsToCsv([
            { label: "Timestamp", get: (r) => new Date(r.timestamp).toISOString() },
            { label: "Source", get: (r) => r.source },
            { label: "Status", get: (r) => r.statusCode },
            { label: "Code", get: (r) => r.code },
            { label: "Method", get: (r) => r.method },
            { label: "Path", get: (r) => r.path },
            { label: "IP", get: (r) => r.ip },
            { label: "Resolved", get: (r) => r.resolved ? "yes" : "no" },
            { label: "CorrelationID", get: (r) => r.correlationId },
            { label: "Message", get: (r) => r.message }
          ], rows);
          return res.json({ ok: true, filename: "redrelay-errors-" + Date.now() + ".csv", mime: "text/csv", count: rows.length, content: csv });
        }
        return res.json({ ok: true, filename: "redrelay-errors-" + Date.now() + ".json", mime: "application/json", count: rows.length, content: JSON.stringify(rows, null, 2) });
      }

      const q = { ownerId: req.user._id };
      if (since) q.timestamp = { $gte: since };
      if (b.category && b.category !== "ALL" && ALLOWED_CATEGORIES.has(String(b.category).toUpperCase())) q.category = String(b.category).toUpperCase();
      if (b.level && b.level !== "ALL" && ALLOWED_LEVELS.has(String(b.level).toLowerCase())) q.level = String(b.level).toLowerCase();
      const rows = await AuditLog.find(q).sort({ timestamp: -1 }).limit(500).lean();
      if (format === "csv") {
        const csv = rowsToCsv([
          { label: "Timestamp", get: (r) => new Date(r.timestamp).toISOString() },
          { label: "Category", get: (r) => r.category },
          { label: "Level", get: (r) => r.level },
          { label: "Action", get: (r) => r.action },
          { label: "Actor", get: (r) => r.actor },
          { label: "IP", get: (r) => r.ip },
          { label: "NodeID", get: (r) => r.nodeId || "" },
          { label: "CorrelationID", get: (r) => r.correlationId || "" },
          { label: "Message", get: (r) => r.message }
        ], rows);
        return res.json({ ok: true, filename: "redrelay-activity-" + Date.now() + ".csv", mime: "text/csv", count: rows.length, content: csv });
      }
      res.json({ ok: true, filename: "redrelay-activity-" + Date.now() + ".json", mime: "application/json", count: rows.length, content: JSON.stringify(rows, null, 2) });
    } catch (err) { safeError(res, err, "Export failed"); }
  });

  // 9. Safe Retention Cleanup (purge resolved errors or aged logs)
  app.post("/api/logs/purge", requireAuth, async (req, res) => {
    try {
      const target = String((req.body && req.body.target) || "resolved_errors").trim();
      const olderThanDays = Math.max(1, Math.min(365, Number((req.body && req.body.olderThanDays) || 30)));
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000);
      let deleted = 0;

      if (target === "resolved_errors") {
        const r = await ErrorLog.deleteMany({ ownerId: req.user._id, resolved: true });
        deleted = r.deletedCount || 0;
      } else if (target === "old_errors") {
        const r = await ErrorLog.deleteMany({ ownerId: req.user._id, timestamp: { $lt: cutoff } });
        deleted = r.deletedCount || 0;
      } else if (target === "old_activity") {
        const r = await AuditLog.deleteMany({ ownerId: req.user._id, timestamp: { $lt: cutoff } });
        deleted = r.deletedCount || 0;
      } else {
        return res.status(400).json({ ok: false, error: "Invalid purge target" });
      }

      recordAuditLog({
        ownerId: req.user._id, category: "SYSTEM", action: "logs_purged",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Purged " + deleted + " record(s) (target=" + target + (target !== "resolved_errors" ? (", olderThan=" + olderThanDays + "d") : "") + ")"
      });
      res.json({ ok: true, target, deleted });
    } catch (err) { safeError(res, err, "Log cleanup failed"); }
  });
}

module.exports = {
  parseTimeRangeStart,
  csvSafeCell,
  rowsToCsv,
  buildTimeBuckets,
  groupErrorsByFingerprint,
  attachLogsRoutes
};
