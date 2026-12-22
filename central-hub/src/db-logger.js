"use strict";

const mongoose = require("mongoose");
const { AuditLog, ErrorLog, SystemConfig, DatabaseRecord } = require("./models");

function isDbConnected() {
  return mongoose.connection && mongoose.connection.readyState === 1;
}

function buildConnectionUri({ baseUrl, secret, db, nodeId, app }) {
  let host = "redrelay.onrender.com";
  try { host = new URL(baseUrl || "https://redrelay.onrender.com").host; } catch {}
  const dbNum = Number.isInteger(Number(db)) ? Math.max(0, Math.min(31, Number(db))) : 0;
  const params = new URLSearchParams();
  if (nodeId) params.set("node", String(nodeId));
  if (app) params.set("app", String(app).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24));
  const qs = params.toString();
  return "redrelay://" + encodeURIComponent(String(secret || "")) + "@" + host + "/" + dbNum + (qs ? ("?" + qs) : "");
}

function maskConnectionUri(uri) {
  return String(uri || "").replace(/^(redrelays?:\/\/)([^:@/]+)(@)/i, (_, p1, tok, p3) => p1 + "••••" + (tok.length >= 16 ? tok.slice(-4) : "") + p3);
}

function recordAuditLog({ ownerId, nodeId, category, action, level, actor, ip, correlationId, message, meta }) {
  if (!isDbConnected()) return;
  try {
    AuditLog.create({
      ownerId: ownerId || null,
      nodeId: nodeId || null,
      category: category || "SYSTEM",
      action: String(action || "event").slice(0, 64),
      level: level || "info",
      actor: String(actor || "system").slice(0, 48),
      ip: String(ip || "").slice(0, 64),
      correlationId: String(correlationId || "").slice(0, 64),
      message: String(message || "").slice(0, 500),
      meta: meta && typeof meta === "object" ? meta : {},
      timestamp: new Date()
    }).catch(() => {});
  } catch {}
}

const errorLogThrottle = new Map();
function recordErrorLog({ ownerId, nodeId, correlationId, source, statusCode, code, message, path, method, ip, stack }) {
  if (!isDbConnected()) return;
  try {
    const tKey = String(source || "hub") + ":" + String(code || statusCode || 500) + ":" + String(nodeId || "global");
    const now = Date.now();
    const lastTs = errorLogThrottle.get(tKey) || 0;
    if (now - lastTs < 10000) return;
    if (errorLogThrottle.size > 2000) errorLogThrottle.clear();
    errorLogThrottle.set(tKey, now);
    ErrorLog.create({
      ownerId: ownerId || null,
      nodeId: nodeId || null,
      correlationId: String(correlationId || "").slice(0, 64),
      source: source || "hub",
      statusCode: Number(statusCode || 500),
      code: String(code || ("HTTP_" + (statusCode || 500))).slice(0, 48),
      message: String(message || "Unknown error").slice(0, 500),
      path: String(path || "").slice(0, 180),
      method: String(method || "").slice(0, 12),
      ip: String(ip || "").slice(0, 64),
      stack: stack ? String(stack).slice(0, 1200) : "",
      timestamp: new Date()
    }).catch(() => {});
  } catch {}
}

function saveSystemConfig({ ownerId, nodeId, scope, config, updatedBy }) {
  if (!isDbConnected() || !ownerId || !scope) return;
  try {
    SystemConfig.findOneAndUpdate(
      { ownerId, nodeId: nodeId || null, scope },
      { $set: { config: config || {}, updatedBy: String(updatedBy || "user").slice(0, 48) } },
      { upsert: true, returnDocument: "after" }
    ).catch(() => {});
  } catch {}
}

function syncDatabaseRecord({ ownerId, nodeId, dbIndex, name, desc, color, keyCount, expiringCount }) {
  if (!isDbConnected() || !ownerId || !nodeId) return;
  const idx = Number(dbIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 31) return;
  const update = { lastSyncedAt: new Date() };
  if (name !== undefined) update.name = String(name).slice(0, 40);
  if (desc !== undefined) update.desc = String(desc).slice(0, 140);
  if (color !== undefined) update.color = String(color);
  if (typeof keyCount === "number") update.keyCount = keyCount;
  if (typeof expiringCount === "number") update.expiringCount = expiringCount;

  const setOnInsert = {
    ownerId,
    nodeId,
    dbIndex: idx,
    name: name || (idx === 0 ? "Default Primary" : ("Database #" + idx)),
    desc: desc || "",
    color: color || "#00e599"
  };
  if (update.name) delete setOnInsert.name;
  if (update.desc !== undefined) delete setOnInsert.desc;
  if (update.color) delete setOnInsert.color;

  try {
    DatabaseRecord.findOneAndUpdate(
      { nodeId, dbIndex: idx },
      { $set: update, $setOnInsert: setOnInsert },
      { upsert: true }
    ).catch(() => {});
  } catch {}
}

module.exports = {
  buildConnectionUri,
  maskConnectionUri,
  recordAuditLog,
  recordErrorLog,
  saveSystemConfig,
  syncDatabaseRecord
};


