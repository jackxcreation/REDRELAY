"use strict";

const { SystemConfig } = require("./models");
const { randomHex } = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { sendToNode } = require("./relay");

function buildNamespaceTree(items, delimiter) {
  const delim = typeof delimiter === "string" && delimiter.length === 1 ? delimiter : ":";
  const folderMap = new Map();
  let rootCount = 0;

  for (const it of items || []) {
    const k = String(it.key || "");
    const idx = k.indexOf(delim);
    if (idx <= 0) {
      rootCount++;
      continue;
    }
    const prefix = k.slice(0, idx);
    const prev = folderMap.get(prefix);
    if (!prev) {
      folderMap.set(prefix, {
        prefix,
        pattern: prefix + delim + "*",
        count: 1,
        memBytes: Number(it.memBytes || 0),
        expiringCount: (it.ttl != null && it.ttl >= 0) ? 1 : 0,
        types: { [it.type || "unknown"]: 1 }
      });
    } else {
      prev.count++;
      prev.memBytes += Number(it.memBytes || 0);
      if (it.ttl != null && it.ttl >= 0) prev.expiringCount++;
      const t = it.type || "unknown";
      prev.types[t] = (prev.types[t] || 0) + 1;
    }
  }

  const folders = Array.from(folderMap.values()).sort((a, b) => (b.count - a.count) || a.prefix.localeCompare(b.prefix));
  return { delimiter: delim, rootCount, folders: folders.slice(0, 80) };
}

function filterAndSortKeys(items, { ttlFilter, sortBy } = {}) {
  let list = Array.isArray(items) ? items.slice() : [];
  const tf = String(ttlFilter || "all").toLowerCase();
  if (tf === "expiring") list = list.filter((k) => Number(k.ttl) >= 0);
  else if (tf === "permanent") list = list.filter((k) => Number(k.ttl) < 0);
  else if (tf === "soon") list = list.filter((k) => Number(k.ttl) >= 0 && Number(k.ttl) <= 300);

  const s = String(sortBy || "name").toLowerCase();
  if (s === "mem_desc") list.sort((a, b) => (Number(b.memBytes || 0) - Number(a.memBytes || 0)) || String(a.key).localeCompare(String(b.key)));
  else if (s === "ttl_asc") list.sort((a, b) => {
    const ta = Number(a.ttl) < 0 ? Number.MAX_SAFE_INTEGER : Number(a.ttl);
    const tb = Number(b.ttl) < 0 ? Number.MAX_SAFE_INTEGER : Number(b.ttl);
    return (ta - tb) || String(a.key).localeCompare(String(b.key));
  });
  else if (s === "type") list.sort((a, b) => String(a.type).localeCompare(String(b.type)) || String(a.key).localeCompare(String(b.key)));
  else list.sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return list;
}

function summarizeKeyBatch(items) {
  const byType = { string: 0, hash: 0, list: 0, set: 0, zset: 0, other: 0 };
  let totalMemBytes = 0, expiringCount = 0, expiringSoonCount = 0, permanentCount = 0;
  for (const it of items || []) {
    const t = String(it.type || "").toLowerCase();
    if (byType[t] !== undefined) byType[t]++;
    else byType.other++;
    totalMemBytes += Number(it.memBytes || 0);
    const ttl = Number(it.ttl);
    if (ttl < 0) permanentCount++;
    else {
      expiringCount++;
      if (ttl <= 300) expiringSoonCount++;
    }
  }
  return { byType, totalMemBytes, expiringCount, expiringSoonCount, permanentCount };
}

function computeKeyDiff(left, right) {
  const serialize = (obj) => {
    if (obj === null || obj === undefined) return "";
    if (typeof obj === "string") {
      try { return JSON.stringify(JSON.parse(obj), null, 2); }
      catch { return obj; }
    }
    return JSON.stringify(obj, null, 2);
  };
  const aLines = serialize(left && left.value).split("\n");
  const bLines = serialize(right && right.value).split("\n");
  const maxL = Math.max(aLines.length, bLines.length);
  const diffLines = [];
  let changedLines = 0;
  for (let i = 0; i < Math.min(maxL, 300); i++) {
    const al = aLines[i];
    const bl = bLines[i];
    if (al === bl) {
      diffLines.push({ line: i + 1, status: "same", left: al ?? "", right: bl ?? "" });
    } else {
      changedLines++;
      diffLines.push({ line: i + 1, status: al === undefined ? "added" : bl === undefined ? "removed" : "changed", left: al ?? "", right: bl ?? "" });
    }
  }
  return {
    identical: changedLines === 0 && (left && left.type) === (right && right.type),
    sameType: (left && left.type) === (right && right.type),
    changedLines,
    memDeltaBytes: Number((right && right.memBytes) || 0) - Number((left && left.memBytes) || 0),
    diffLines
  };
}

function attachBrowserRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, extractClientIp } = deps;

  // 1. Enhanced Scan with Namespace Tree, Type/TTL Stats, TTL Filter & Sorting
  app.post("/api/nodes/:nodeId/browser/scan", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const pattern = String(b.pattern || "*").trim().slice(0, 120) || "*";
      const cursor = String(b.cursor || "0").trim();
      const count = Math.max(20, Math.min(200, Number(b.count || 100)));
      const type = String(b.type || "all").toLowerCase();
      const delimiter = typeof b.delimiter === "string" && b.delimiter.length === 1 ? b.delimiter : ":";

      const raw = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "admin_op",
        correlationId: req.correlationId,
        op: "keys_scan",
        payload: { db, pattern, cursor, count, type }
      }, 12000);

      const allItems = Array.isArray(raw.items) ? raw.items : [];
      const summary = summarizeKeyBatch(allItems);
      const tree = buildNamespaceTree(allItems, delimiter);
      const filtered = filterAndSortKeys(allItems, { ttlFilter: b.ttlFilter, sortBy: b.sortBy });

      res.json({
        ok: true,
        db,
        dbsize: Number(raw.dbsize || 0),
        nextCursor: String(raw.nextCursor || "0"),
        rawCount: allItems.length,
        items: filtered,
        summary,
        tree
      });
    } catch (err) { safeError(res, err, "Keyspace scan failed"); }
  });

  // 2. Live Granular Data-Structure Mutations (Hash/List/Set/ZSet/String Atomic Ops!)
  app.post("/api/nodes/:nodeId/browser/key-mutate", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const key = String(b.key || "").trim();
      const action = String(b.action || "").trim();
      if (!key) return res.status(400).json({ ok: false, error: "Key name required" });

      let cmd = null;
      if (action === "hash_set") {
        const field = String(b.field || "").trim();
        if (!field) return res.status(400).json({ ok: false, error: "Hash field required" });
        cmd = ["HSET", key, field, String(b.value ?? "")];
      } else if (action === "hash_del") {
        const field = String(b.field || "").trim();
        if (!field) return res.status(400).json({ ok: false, error: "Hash field required" });
        cmd = ["HDEL", key, field];
      } else if (action === "list_push") {
        const dir = b.direction === "left" ? "LPUSH" : "RPUSH";
        cmd = [dir, key, String(b.value ?? "")];
      } else if (action === "list_set") {
        const idx = Number(b.index);
        if (!Number.isInteger(idx) || idx < 0) return res.status(400).json({ ok: false, error: "Valid list index required" });
        cmd = ["LSET", key, String(idx), String(b.value ?? "")];
      } else if (action === "list_rem") {
        cmd = ["LREM", key, "1", String(b.value ?? "")];
      } else if (action === "set_add") {
        const member = String(b.member ?? "");
        if (!member) return res.status(400).json({ ok: false, error: "Set member required" });
        cmd = ["SADD", key, member];
      } else if (action === "set_rem") {
        cmd = ["SREM", key, String(b.member ?? "")];
      } else if (action === "zset_add") {
        const score = Number(b.score);
        const member = String(b.member ?? "");
        if (!Number.isFinite(score) || !member) return res.status(400).json({ ok: false, error: "Valid score & member required" });
        cmd = ["ZADD", key, String(score), member];
      } else if (action === "zset_incr") {
        const delta = Number(b.delta || 1);
        const member = String(b.member ?? "");
        if (!Number.isFinite(delta) || !member) return res.status(400).json({ ok: false, error: "Valid delta & member required" });
        cmd = ["ZINCRBY", key, String(delta), member];
      } else if (action === "zset_rem") {
        cmd = ["ZREM", key, String(b.member ?? "")];
      } else if (action === "str_incr") {
        const delta = Number(b.delta || 1);
        if (!Number.isInteger(delta)) return res.status(400).json({ ok: false, error: "Integer increment required" });
        cmd = ["INCRBY", key, String(delta)];
      } else {
        return res.status(400).json({ ok: false, error: "Unsupported mutation action: " + action });
      }

      const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "redis_cmd",
        correlationId: req.correlationId,
        db,
        cmd,
        role: "admin",
        isConsoleCli: true,
        sourceTag: "BROWSER:" + req.user.username
      }, 8000);

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "browser_" + action,
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "DB " + db + " " + cmd[0] + " " + key.slice(0, 48)
      });
      res.json({ ok: true, action, result: out.result, ms: out.ms });
    } catch (err) { safeError(res, err, "Key mutation failed"); }
  });

  // 3. Bulk TTL / Persist Across Selected Keys via Pipeline
  app.post("/api/nodes/:nodeId/browser/bulk-ttl", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const keys = Array.isArray(b.keys) ? b.keys.map((k) => String(k || "")).filter(Boolean).slice(0, 100) : [];
      if (!keys.length) return res.status(400).json({ ok: false, error: "Select at least 1 key (max 100)" });
      const ttl = Number(b.ttl);
      if (!Number.isFinite(ttl)) return res.status(400).json({ ok: false, error: "Valid TTL seconds required (-1 for persistent)" });

      const commands = keys.map((k) => (ttl < 0 ? ["PERSIST", k] : ["EXPIRE", k, String(Math.max(1, Math.round(ttl)))]));
      const out = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "redis_pipeline",
        correlationId: req.correlationId,
        db,
        commands,
        atomic: false,
        role: "admin",
        isConsoleCli: true,
        sourceTag: "BROWSER_BULK_TTL:" + req.user.username
      }, 15000);

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "browser_bulk_ttl",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated TTL=" + (ttl < 0 ? "PERSIST" : ttl + "s") + " on " + keys.length + " keys in DB " + db
      });
      res.json({ ok: true, count: keys.length, succeeded: out.succeeded || keys.length, failed: out.failed || 0, ttl });
    } catch (err) { safeError(res, err, "Bulk TTL update failed"); }
  });

  // 4. Bulk Copy / Migrate Selected Keys to Another DB (0-31)
  app.post("/api/nodes/:nodeId/browser/bulk-copy", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const fromDb = Math.max(0, Math.min(31, Number(b.fromDb || 0)));
      const toDb = Math.max(0, Math.min(31, Number(b.toDb || 0)));
      const keys = Array.isArray(b.keys) ? b.keys.map((k) => String(k || "")).filter(Boolean).slice(0, 50) : [];
      const prefixAdd = String(b.prefixAdd || "").trim().slice(0, 40);
      if (!keys.length) return res.status(400).json({ ok: false, error: "Select 1-50 keys to copy" });
      if (fromDb === toDb && !prefixAdd) return res.status(400).json({ ok: false, error: "Choose a different target DB or specify a new key prefix" });

      let copied = 0;
      const failed = [];
      for (const k of keys) {
        try {
          const item = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db: fromDb, key: k } }, 8000);
          await sendToNode(req.nodeDoc.nodeId, req.user._id, {
            type: "admin_op",
            op: "key_set",
            payload: { db: toDb, key: prefixAdd + k, type: item.type, ttl: item.ttl, value: item.value }
          }, 8000);
          copied++;
        } catch (err) {
          failed.push({ key: k, error: err && err.message ? err.message : "copy failed" });
        }
      }
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "browser_bulk_copy",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Copied " + copied + "/" + keys.length + " keys from DB " + fromDb + " to DB " + toDb
      });
      res.json({ ok: true, copied, failedCount: failed.length, failed });
    } catch (err) { safeError(res, err, "Bulk copy failed"); }
  });

  // 5. Export Selected Keys as Portable JSON (ready for db-import!)
  app.post("/api/nodes/:nodeId/browser/bulk-export", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const keys = Array.isArray(b.keys) ? b.keys.map((k) => String(k || "")).filter(Boolean).slice(0, 60) : [];
      if (!keys.length) return res.status(400).json({ ok: false, error: "Select 1-60 keys to export" });

      const records = [];
      for (const k of keys) {
        try {
          const item = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db, key: k } }, 8000);
          records.push({ key: item.key, type: item.type, ttl: item.ttl, value: item.value });
        } catch {}
      }
      res.json({
        ok: true,
        filename: "redrelay-db" + db + "-selected-" + Date.now() + ".json",
        count: records.length,
        exportedAt: new Date().toISOString(),
        records
      });
    } catch (err) { safeError(res, err, "Selected export failed"); }
  });

  // 6. Side-by-Side Key Diff Comparator (Same or Cross-DB)
  app.post("/api/nodes/:nodeId/browser/diff", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const leftDb = Math.max(0, Math.min(31, Number(b.leftDb || 0)));
      const rightDb = Math.max(0, Math.min(31, Number(b.rightDb !== undefined ? b.rightDb : leftDb)));
      const leftKey = String(b.leftKey || "").trim();
      const rightKey = String(b.rightKey || "").trim();
      if (!leftKey || !rightKey) return res.status(400).json({ ok: false, error: "Both source and compare key names are required" });

      const [left, right] = await Promise.all([
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db: leftDb, key: leftKey } }, 8000),
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db: rightDb, key: rightKey } }, 8000)
      ]);
      const diff = computeKeyDiff(left, right);
      res.json({
        ok: true,
        left: { db: leftDb, key: left.key, type: left.type, ttl: left.ttl, memBytes: left.memBytes, length: left.length },
        right: { db: rightDb, key: right.key, type: right.type, ttl: right.ttl, memBytes: right.memBytes, length: right.length },
        diff
      });
    } catch (err) { safeError(res, err, "Key diff comparison failed"); }
  });

  // 7. Cloud-Synced Pinned Keys & Saved Filter Views (MongoDB SystemConfig)
  app.get("/api/nodes/:nodeId/browser/bookmarks", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const doc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "browser_bookmarks" }).lean().catch(() => null);
      const pins = (doc && doc.config && Array.isArray(doc.config.pins)) ? doc.config.pins : [];
      res.json({ ok: true, pins });
    } catch (err) { safeError(res, err); }
  });

  app.post("/api/nodes/:nodeId/browser/bookmarks", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const db = Math.max(0, Math.min(31, Number(b.db || 0)));
      const key = String(b.key || "").trim().slice(0, 200);
      const type = String(b.type || "string").toLowerCase().slice(0, 16);
      const note = String(b.note || "").trim().slice(0, 80);
      if (!key) return res.status(400).json({ ok: false, error: "Key name required to pin" });

      const doc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "browser_bookmarks" }).lean().catch(() => null);
      const prev = (doc && doc.config && Array.isArray(doc.config.pins)) ? doc.config.pins.slice() : [];
      const existsIdx = prev.findIndex((x) => x.db === db && x.key === key);
      if (existsIdx >= 0) {
        prev.splice(existsIdx, 1);
      } else {
        if (prev.length >= 50) prev.pop();
        prev.unshift({ id: "pin_" + randomHex(5), db, key, type, note, pinnedAt: new Date().toISOString() });
      }
      await SystemConfig.findOneAndUpdate(
        { ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "browser_bookmarks" },
        { $set: { config: { pins: prev }, updatedBy: req.user.username } },
        { upsert: true, returnDocument: "after" }
      );
      res.json({ ok: true, pinned: existsIdx < 0, pins: prev });
    } catch (err) { safeError(res, err, "Failed to update pinned key"); }
  });

  // 8. 1-Click Safe Demo Data Seeder (creates all 5 Redis types with 10m TTL for instant visual testing!)
  app.post("/api/nodes/:nodeId/browser/seed-demo", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Math.max(0, Math.min(31, Number((req.body && req.body.db) || 0)));
      const ttl = 600;
      const samples = [
        { key: "demo:config:app", type: "string", ttl, value: JSON.stringify({ app: "RedRelay Cloud", env: "production", region: "ap-south-1", features: { liquidGlass: true, autoFailover: true, maxDbs: 32 } }, null, 2) },
        { key: "demo:counter:visits", type: "string", ttl, value: "1042" },
        { key: "demo:user:jack", type: "hash", ttl, value: { username: "jack09", role: "architect", plan: "edge-pro", location: "Odisha, IN", lastSeen: new Date().toISOString() } },
        { key: "demo:queue:orders", type: "list", ttl, value: ["ORD-9012 · Confirmed", "ORD-9013 · Packed", "ORD-9014 · Shipped", "ORD-9015 · Delivered"] },
        { key: "demo:tags:active", type: "set", ttl, value: ["termux-5g", "render-ha", "github-slot-a", "redis-8", "aes-gcm"] },
        { key: "demo:leaderboard:nodes", type: "zset", ttl, value: [{ member: "moto-edge-70", score: 98.5 }, { member: "render-sg-01", score: 94.2 }, { member: "github-slot-a", score: 91.0 }, { member: "laptop-ryzen", score: 87.4 }] }
      ];
      let created = 0;
      for (const s of samples) {
        await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_set", payload: { db, ...s } }, 8000);
        created++;
      }
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "browser_demo_seeded",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Seeded " + created + " sample keys (10m TTL) into DB " + db
      });
      res.json({ ok: true, db, created, ttl });
    } catch (err) { safeError(res, err, "Failed to seed sample keys"); }
  });
}

module.exports = {
  buildNamespaceTree,
  filterAndSortKeys,
  summarizeKeyBatch,
  computeKeyDiff,
  attachBrowserRoutes
};
