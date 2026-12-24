"use strict";

// DB Registry + Live Switch + Scheduled Switch.
//
// A DB is its own entity (DbRegistry row in MongoDB), not a slot owned by a
// node. logicalIndex is the Redis DB number (0-31) it occupies on whichever
// node it is currently assigned to. Several DB entities may share a
// logicalIndex as long as they are assigned to different nodes; two entities
// with the same logicalIndex can never be assigned to the same node.
//
// URL stability: existing token URIs carry ?node=<original node> and /<db>.
// Gateway routing (relay.executeCommandWithConsistency) asks resolveRoute()
// at request time: the registry row that this token's node historically
// served (assigned node, origin node, or a node it was routed from) decides
// the physical node. So after a live switch the same URI, token and DB
// number keep working and land on the new node. Deleting a node unassigns
// its DBs (rows + tokens survive); reassign/transfer to another node and
// the same URI works again.
//
// Live switch honesty: preflight runs real PING/SET/GET/overwrite/DEL probes
// on the target first and the transfer re-runs preflight server-side; any
// failure moves nothing. Keys are copied with db_export/db_import paging
// (pass 1 unfenced, then a brief write-fence for the final reconciling pass
// + flip; gateway commands for that DB get 503 DB_SWITCH_IN_PROGRESS during
// the fence and must retry - they are never silently dropped or applied to
// the old node after the flip). The target slot is flushed before import
// (it is overwritten), source keys are left in place as a rollback copy.

const crypto = require("crypto");

const PROBE_PREFIX = "__redrelay_probe__:";
const MAX_DBS_PER_TRANSFER = 32;
const SCHEDULER_INTERVAL_MS = 15000;
const STUCK_RUNNING_MS = 15 * 60 * 1000;
const ROUTE_CACHE_TTL_MS = 5000;

function err(message, statusCode, extra) {
  return Object.assign(new Error(message), { statusCode: statusCode || 400 }, extra || {});
}

function isValidLogicalIndex(v) {
  return Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 31 && String(v).trim() !== "";
}

function validateDbName(raw) {
  const name = String(raw || "").trim().replace(/\s+/g, " ").slice(0, 64);
  if (!name) throw err("DB name required", 400);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw err("DB name contains control characters", 400);
  return name;
}

// Smallest 0-31 slot not used by any registry DB of this owner, else null.
function pickFreeLogicalIndex(rows) {
  const used = new Set((rows || []).map((r) => Number(r.logicalIndex)));
  for (let i = 0; i <= 31; i++) if (!used.has(i)) return i;
  return null;
}

// Conflicts for assigning `moving` rows to targetNodeId given all owner rows.
function findAssignConflicts(allRows, moving, targetNodeId) {
  const conflicts = [];
  if (!targetNodeId) return conflicts;
  const movingIds = new Set(moving.map((r) => String(r._id)));
  const seenInMoving = new Map();
  for (const r of moving) {
    const idx = Number(r.logicalIndex);
    if (seenInMoving.has(idx)) {
      conflicts.push({ logicalIndex: idx, dbName: r.name, otherName: seenInMoving.get(idx), reason: "duplicate_in_request" });
    } else seenInMoving.set(idx, r.name);
  }
  for (const r of allRows || []) {
    if (movingIds.has(String(r._id))) continue;
    if (r.assignedNodeId === targetNodeId && seenInMoving.has(Number(r.logicalIndex))) {
      conflicts.push({ logicalIndex: Number(r.logicalIndex), dbName: seenInMoving.get(Number(r.logicalIndex)), otherName: r.name, reason: "slot_occupied_on_target" });
    }
  }
  return conflicts;
}

function conflictError(conflicts, targetName) {
  const c = conflicts[0];
  const msg = c.reason === "duplicate_in_request"
    ? "DBs \"" + c.otherName + "\" and \"" + c.dbName + "\" both use logical index " + c.logicalIndex + " - they cannot live on the same node."
    : "Logical index " + c.logicalIndex + " on " + (targetName || "target node") + " is already used by DB \"" + c.otherName + "\". Unassign or move that DB first.";
  return err(msg, 409, { code: "DB_INDEX_CONFLICT", conflicts });
}

// Which registry row serves a gateway request from principalNodeId+logical?
// Prefer the row currently assigned to that node, then origin/routed-from
// matches (post-transfer URIs), newest first. No match -> null (legacy).
function selectRouteRow(rows, principalNodeId, logicalIndex) {
  const idx = Number(logicalIndex);
  const cands = (rows || []).filter((r) => Number(r.logicalIndex) === idx);
  if (!cands.length) return null;
  const byNewest = cands.slice().sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const assignedHere = byNewest.find((r) => r.assignedNodeId && r.assignedNodeId === principalNodeId);
  if (assignedHere) return assignedHere;
  const historical = byNewest.find((r) => {
    const m = r.metadata || {};
    if (m.originNodeId && m.originNodeId === principalNodeId) return true;
    if (Array.isArray(m.routedFromNodeIds) && m.routedFromNodeIds.includes(principalNodeId)) return true;
    if (m.lastNodeId && m.lastNodeId === principalNodeId) return true;
    return false;
  });
  return historical || null;
}

// Pure lazy-migration plan: registry rows to create for existing node DBs.
// Configured = dbMeta entry, a DatabaseRecord, or a token referencing it.
function planMigration(input) {
  const { nodes, records, tokens, existing } = input || {};
  const existingOrigin = new Set((existing || []).map((r) => {
    const m = r.metadata || {};
    return (m.originNodeId || "") + ":" + Number(r.logicalIndex);
  }));
  const takenNames = new Set((existing || []).map((r) => String(r.name || "").toLowerCase()));
  const creates = [];
  const recordByNodeDb = new Map();
  for (const rec of records || []) recordByNodeDb.set(rec.nodeId + ":" + Number(rec.dbIndex), rec);
  const tokenDbsByNode = new Map();
  for (const t of tokens || []) {
    if (!tokenDbsByNode.has(t.nodeId)) tokenDbsByNode.set(t.nodeId, new Set());
    const set = tokenDbsByNode.get(t.nodeId);
    for (const d of (Array.isArray(t.allowedDbs) ? t.allowedDbs : [])) if (isValidLogicalIndex(d)) set.add(Number(d));
    if (isValidLogicalIndex(t.defaultDb)) set.add(Number(t.defaultDb));
  }
  for (const node of nodes || []) {
    if (!node || node.revoked || node.isEphemeralSlot) continue;
    const meta = (node.dbMeta && typeof node.dbMeta === "object") ? node.dbMeta : {};
    const idxSet = new Set([0]);
    for (const k of Object.keys(meta)) if (isValidLogicalIndex(k)) idxSet.add(Number(k));
    for (const rec of records || []) if (rec.nodeId === node.nodeId && isValidLogicalIndex(rec.dbIndex)) idxSet.add(Number(rec.dbIndex));
    for (const d of (tokenDbsByNode.get(node.nodeId) || [])) idxSet.add(d);
    const summaryDbs = (node.lastRedisSummary && Array.isArray(node.lastRedisSummary.dbs)) ? node.lastRedisSummary.dbs : [];
    for (const d of summaryDbs) if (Number(d.keys || 0) > 0 && isValidLogicalIndex(d.db)) idxSet.add(Number(d.db));
    for (const idx of Array.from(idxSet).sort((a, b) => a - b)) {
      if (existingOrigin.has(node.nodeId + ":" + idx)) continue;
      const m = meta[String(idx)] || {};
      const rec = recordByNodeDb.get(node.nodeId + ":" + idx);
      let name = String(m.name || (rec && rec.name) || (idx === 0 ? "Default Primary" : "Database #" + idx)).trim().slice(0, 64) || ("Database #" + idx);
      if (takenNames.has(name.toLowerCase())) {
        const suffixed = (name + " (" + String(node.nodeName || node.nodeId).slice(0, 24) + ")").slice(0, 64);
        name = suffixed;
        let n = 2;
        while (takenNames.has(name.toLowerCase())) { name = (suffixed.slice(0, 58) + " #" + n).slice(0, 64); n++; }
      }
      takenNames.add(name.toLowerCase());
      const summary = summaryDbs.find((d) => Number(d.db) === idx);
      creates.push({
        name,
        logicalIndex: idx,
        assignedNodeId: node.nodeId,
        status: "active",
        keyCount: Number((rec && rec.keyCount) ?? (summary && summary.keys) ?? 0) || 0,
        metadata: {
          originNodeId: node.nodeId,
          routedFromNodeIds: [],
          migratedFrom: "node_dbmeta",
          desc: String(m.desc || (rec && rec.desc) || "").slice(0, 140),
          color: /^#[0-9a-fA-F]{6}$/.test(m.color || "") ? m.color : "#00e599"
        }
      });
    }
  }
  return creates;
}

function isScheduleDue(schedule, now) {
  return Boolean(schedule && schedule.status === "pending" && new Date(schedule.runAt).getTime() <= (now ? new Date(now).getTime() : Date.now()));
}

function parseHumanBytes(s) {
  const m = String(s || "").trim().match(/^([\d.]+)\s*([KMGT]?B?)$/i);
  if (!m) return null;
  const mult = { "": 1, B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[m[2].toUpperCase()];
  return mult ? Number(m[1]) * mult : null;
}

async function lean(q) {
  if (q && typeof q.lean === "function") return q.lean();
  return q;
}

function createDbRegistryService(deps) {
  const d = deps || {};
  const DbRegistry = d.DbRegistry;
  const DbSwitchSchedule = d.DbSwitchSchedule;
  const Node = d.Node;
  const DatabaseRecord = d.DatabaseRecord;
  const ApiToken = d.ApiToken;
  const sendToNode = d.sendToNode;
  const activeNodes = d.activeNodes || new Map();
  const recordAuditLog = d.recordAuditLog || (() => {});
  const hotCache = d.hotCache || null;
  const buildConnectionUri = d.buildConnectionUri || (() => "");
  const maskConnectionUri = d.maskConnectionUri || ((u) => u);
  const fenceWaitMs = d.fenceWaitMs === undefined ? 300 : d.fenceWaitMs;
  const nowFn = d.now || (() => new Date());

  const fencedDbIds = new Set(); // registry ids inside final switch fence
  const routeCache = new Map(); // owner:idx -> {rows, exp}

  function invalidateRouteCache(ownerId) {
    const prefix = String(ownerId) + ":";
    for (const k of routeCache.keys()) if (k.startsWith(prefix)) routeCache.delete(k);
  }

  function audit(ownerId, nodeId, action, message, meta, actor, level) {
    try {
      recordAuditLog({ ownerId, nodeId: nodeId || null, category: "DB", action, level: level || "info", actor: actor || "system", message, meta: meta || {} });
    } catch {}
  }

  function isNodeOnline(nodeId, ownerId) {
    const rec = activeNodes.get(nodeId);
    return Boolean(rec && String(rec.ownerId) === String(ownerId) && rec.ws && rec.ws.readyState === 1);
  }

  async function ownerNodes(ownerId) {
    return lean(Node.find({ ownerId, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }));
  }

  async function ownerRows(ownerId) {
    return lean(DbRegistry.find({ ownerId }).sort({ logicalIndex: 1, createdAt: 1 }));
  }

  function serializeDb(row, nodeNameById, baseUrl) {
    const m = row.metadata || {};
    const stableNode = m.originNodeId || row.assignedNodeId || null;
    const url = maskConnectionUri(buildConnectionUri({
      baseUrl: baseUrl || "https://redrelay.onrender.com",
      secret: "your-token",
      db: row.logicalIndex,
      nodeId: stableNode || undefined,
      app: String(row.name || "db").toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 24)
    }));
    return {
      id: String(row._id),
      name: row.name,
      logicalIndex: Number(row.logicalIndex),
      assignedNodeId: row.assignedNodeId || null,
      assignedNodeName: row.assignedNodeId ? (nodeNameById.get(row.assignedNodeId) || null) : null,
      status: row.status || (row.assignedNodeId ? "active" : "unassigned"),
      url,
      keyCount: Number(row.keyCount || 0),
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null
    };
  }

  function serializeSchedule(s) {
    return {
      id: String(s._id),
      dbIds: (s.dbIds || []).map(String),
      dbNames: s.dbNames || [],
      fromNodeId: s.fromNodeId || null,
      toNodeId: s.toNodeId,
      runAt: s.runAt,
      status: s.status,
      result: s.result || null,
      error: s.error || null,
      createdAt: s.createdAt || null
    };
  }

  async function ensureMigrated(ownerId) {
    const [nodes, records, tokens, existing] = await Promise.all([
      ownerNodes(ownerId),
      DatabaseRecord ? lean(DatabaseRecord.find({ ownerId })) : [],
      ApiToken ? lean(ApiToken.find({ ownerId, revoked: false })) : [],
      ownerRows(ownerId)
    ]);
    const creates = planMigration({ nodes, records, tokens, existing });
    let created = 0;
    for (const c of creates) {
      try {
        await DbRegistry.create(Object.assign({ ownerId }, c));
        created++;
      } catch (e) {
        if (!(e && (e.code === 11000 || /duplicate/i.test(e.message || "")))) throw e;
      }
    }
    if (created) {
      invalidateRouteCache(ownerId);
      audit(ownerId, null, "db_registry_migrated", "Lazy-migrated " + created + " existing node DB(s) into the DB registry", { created });
    }
    return created;
  }

  async function listDbs(ownerId, baseUrl) {
    await ensureMigrated(ownerId);
    const [rows, nodes, records] = await Promise.all([
      ownerRows(ownerId), ownerNodes(ownerId),
      DatabaseRecord ? lean(DatabaseRecord.find({ ownerId })).catch(() => []) : []
    ]);
    // Refresh keyCount from the assigned node's latest summary/record when
    // available (registry keyCount alone only updates on migration/transfer).
    const recordKeys = new Map((records || []).map((r) => [r.nodeId + ":" + Number(r.dbIndex), Number(r.keyCount || 0)]));
    const nodeById = new Map(nodes.map((n) => [n.nodeId, n]));
    for (const row of rows) {
      if (!row.assignedNodeId) continue;
      const recKey = row.assignedNodeId + ":" + Number(row.logicalIndex);
      if (recordKeys.has(recKey)) { row.keyCount = recordKeys.get(recKey); continue; }
      const summary = nodeById.get(row.assignedNodeId) && nodeById.get(row.assignedNodeId).lastRedisSummary;
      const entry = summary && Array.isArray(summary.dbs) ? summary.dbs.find((d) => Number(d.db) === Number(row.logicalIndex)) : null;
      if (entry) row.keyCount = Number(entry.keys || 0);
    }
    const nodeNameById = new Map(nodes.map((n) => [n.nodeId, n.nodeName]));
    return {
      dbs: rows.map((r) => serializeDb(r, nodeNameById, baseUrl)),
      nodes: nodes.map((n) => ({
        id: n.nodeId,
        name: n.nodeName,
        online: isNodeOnline(n.nodeId, ownerId),
        type: n.runtimeType || "termux"
      }))
    };
  }

  async function loadOwnedDbs(ownerId, dbIds) {
    const ids = Array.from(new Set((Array.isArray(dbIds) ? dbIds : []).map(String).filter(Boolean)));
    if (!ids.length) throw err("dbIds required (non-empty array)", 400);
    if (ids.length > MAX_DBS_PER_TRANSFER) throw err("Too many DBs in one request (max " + MAX_DBS_PER_TRANSFER + ")", 400);
    let rows;
    try { rows = await lean(DbRegistry.find({ ownerId, _id: { $in: ids } })); }
    catch (e) { if (e && e.name === "CastError") throw err("One or more DBs not found", 404); throw e; }
    if (rows.length !== ids.length) throw err("One or more DBs not found", 404);
    const byId = new Map(rows.map((r) => [String(r._id), r]));
    return ids.map((id) => byId.get(id));
  }

  async function loadOwnedNode(ownerId, nodeId) {
    if (!nodeId) return null;
    const node = await lean(Node.findOne({ ownerId, nodeId: String(nodeId), revoked: false }));
    if (!node) throw err("Node not found", 404);
    return node;
  }

  async function createDb(ownerId, body, actor) {
    const name = validateDbName(body && body.name);
    const rows = await ownerRows(ownerId);
    if (rows.some((r) => String(r.name).toLowerCase() === name.toLowerCase())) {
      throw err("A DB named \"" + name + "\" already exists", 409, { code: "DB_NAME_TAKEN" });
    }
    let logicalIndex;
    if (body && body.logicalIndex !== undefined && body.logicalIndex !== null && body.logicalIndex !== "") {
      if (!isValidLogicalIndex(body.logicalIndex)) throw err("logicalIndex must be an integer 0-31", 400);
      logicalIndex = Number(body.logicalIndex);
    } else {
      logicalIndex = pickFreeLogicalIndex(rows);
      if (logicalIndex === null) {
        throw err("All 32 logical indexes are used by existing DBs. Pass logicalIndex explicitly to reuse a slot on a different node.", 409, { code: "DB_NO_FREE_INDEX" });
      }
    }
    let created;
    try {
      created = await DbRegistry.create({
        ownerId, name, logicalIndex, assignedNodeId: null, status: "unassigned", keyCount: 0,
        metadata: { originNodeId: null, routedFromNodeIds: [], desc: String((body && body.desc) || "").slice(0, 140) }
      });
    } catch (e) {
      if (e && (e.code === 11000 || /duplicate/i.test(e.message || ""))) throw err("A DB named \"" + name + "\" already exists", 409, { code: "DB_NAME_TAKEN" });
      throw e;
    }
    const row = created && typeof created.toObject === "function" ? created.toObject() : created;
    invalidateRouteCache(ownerId);
    audit(ownerId, null, "db_registry_created", "Created DB \"" + name + "\" (logical index " + logicalIndex + ", unassigned)", { dbId: String(row._id), logicalIndex }, actor);
    const nodes = await ownerNodes(ownerId);
    return serializeDb(row, new Map(nodes.map((n) => [n.nodeId, n.nodeName])), body && body._baseUrl);
  }

  async function deleteDb(ownerId, dbId, force, actor) {
    let row;
    try { row = await lean(DbRegistry.findOne({ ownerId, _id: String(dbId) })); }
    catch (e) { if (e && e.name === "CastError") throw err("DB not found", 404); throw e; }
    if (!row) throw err("DB not found", 404);
    if (row.status === "transferring") throw err("DB is mid-transfer; wait for the switch to finish", 409);
    if (row.assignedNodeId && !force) {
      throw err("DB \"" + row.name + "\" is assigned to a node. Unassign it first, or delete with ?force=1 (registry row only - keys on the node are NOT deleted).", 409, { code: "DB_ASSIGNED" });
    }
    await DbRegistry.deleteOne({ ownerId, _id: row._id });
    invalidateRouteCache(ownerId);
    audit(ownerId, row.assignedNodeId || null, "db_registry_deleted",
      "Deleted DB registry entry \"" + row.name + "\" (logical " + row.logicalIndex + ")" + (force && row.assignedNodeId ? " with force; node keys untouched" : ""),
      { dbId: String(row._id), logicalIndex: row.logicalIndex, forced: Boolean(force) }, actor, "warn");
    return { ok: true };
  }

  function routedFromWith(row, prevNodeId) {
    const m = Object.assign({}, row.metadata || {});
    const list = Array.isArray(m.routedFromNodeIds) ? m.routedFromNodeIds.slice() : [];
    if (prevNodeId && !list.includes(prevNodeId)) list.push(prevNodeId);
    m.routedFromNodeIds = list.slice(-16);
    if (!m.originNodeId && prevNodeId) m.originNodeId = prevNodeId;
    if (prevNodeId) m.lastNodeId = prevNodeId;
    return m;
  }

  async function assignDbs(ownerId, dbIds, nodeId, actor) {
    const rows = await loadOwnedDbs(ownerId, dbIds);
    if (rows.some((r) => r.status === "transferring")) throw err("One of the DBs is mid-transfer; wait for the switch to finish", 409);
    const target = nodeId ? await loadOwnedNode(ownerId, nodeId) : null;
    if (target) {
      const all = await ownerRows(ownerId);
      const conflicts = findAssignConflicts(all, rows, target.nodeId);
      if (conflicts.length) throw conflictError(conflicts, target.nodeName);
    }
    const assigned = [];
    for (const row of rows) {
      const prev = row.assignedNodeId || null;
      await DbRegistry.updateOne(
        { ownerId, _id: row._id },
        { $set: { assignedNodeId: target ? target.nodeId : null, status: target ? "active" : "unassigned", metadata: routedFromWith(row, prev) } }
      );
      if (hotCache) {
        if (prev) hotCache.invalidateDb(prev, row.logicalIndex);
        if (target) hotCache.invalidateDb(target.nodeId, row.logicalIndex);
      }
      assigned.push(String(row._id));
    }
    invalidateRouteCache(ownerId);
    audit(ownerId, target ? target.nodeId : null, "db_registry_assigned",
      (target ? "Assigned" : "Unassigned") + " DB(s) " + rows.map((r) => "\"" + r.name + "\" (#" + r.logicalIndex + ")").join(", ") + (target ? " to node " + target.nodeName : ""),
      { dbIds: assigned, nodeId: target ? target.nodeId : null }, actor);
    return {
      ok: true,
      assigned,
      warning: target ? "Assign only changes routing - it does not copy keys. Use Live Switch (transfer) to move keys from the old node." : undefined
    };
  }

  async function redisCmd(nodeId, ownerId, db, cmd, timeoutMs) {
    const out = await sendToNode(nodeId, ownerId, {
      type: "redis_cmd", _directNode: true, db, cmd, role: "admin", sourceTag: "DB_REGISTRY"
    }, timeoutMs || 8000);
    return out ? out.result : undefined;
  }

  // Real read/write probes on the target node, per DB logical index.
  async function preflight(ownerId, dbIds, toNodeId) {
    const rows = await loadOwnedDbs(ownerId, dbIds);
    const target = await loadOwnedNode(ownerId, toNodeId);
    const tests = [];
    const run = async (name, fn) => {
      const t0 = Date.now();
      try {
        const detail = await fn();
        tests.push({ name, ok: true, detail: String(detail || "ok"), ms: Date.now() - t0 });
        return true;
      } catch (e) {
        tests.push({ name, ok: false, detail: String((e && e.message) || e).slice(0, 240), ms: Date.now() - t0 });
        return false;
      }
    };
    if (!isNodeOnline(target.nodeId, ownerId)) {
      tests.push({ name: "target online", ok: false, detail: "Node \"" + target.nodeName + "\" is offline - bring it online before switching.", ms: 0 });
      return { ok: false, tests };
    }
    tests.push({ name: "target online", ok: true, detail: "Node \"" + target.nodeName + "\" is connected", ms: 0 });

    const all = await ownerRows(ownerId);
    const conflicts = findAssignConflicts(all, rows.filter((r) => r.assignedNodeId !== target.nodeId), target.nodeId);
    await run("logical index free on target", async () => {
      if (conflicts.length) throw conflictError(conflicts, target.nodeName);
      return "indexes " + rows.map((r) => r.logicalIndex).join(", ") + " free on " + target.nodeName;
    });

    for (const row of rows) {
      const idx = Number(row.logicalIndex);
      const tag = "db" + idx + " (" + row.name + "): ";
      const probeKey = PROBE_PREFIX + String(row._id) + ":" + crypto.randomBytes(6).toString("hex");
      const probeVal = "probe-" + crypto.randomBytes(6).toString("hex");
      const probeVal2 = probeVal + "-v2";
      let probeSet = false;
      await run(tag + "ping", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["PING"]);
        if (String(r).toUpperCase() !== "PONG") throw new Error("PING returned " + JSON.stringify(r));
        return "PONG";
      });
      await run(tag + "select logical index", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["DBSIZE"]);
        if (!Number.isFinite(Number(r))) throw new Error("DBSIZE returned " + JSON.stringify(r));
        return "DB " + idx + " selectable, " + Number(r) + " existing key(s) (slot will be overwritten by transfer)";
      });
      await run(tag + "set probe", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["SET", probeKey, probeVal, "EX", "120"]);
        if (String(r).toUpperCase() !== "OK") throw new Error("SET returned " + JSON.stringify(r));
        probeSet = true;
        return "probe key written";
      });
      await run(tag + "get verify", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["GET", probeKey]);
        if (r !== probeVal) throw new Error("GET mismatch (got " + JSON.stringify(r) + ")");
        return "probe value read back exactly";
      });
      await run(tag + "overwrite", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["SET", probeKey, probeVal2, "EX", "120"]);
        if (String(r).toUpperCase() !== "OK") throw new Error("overwrite SET returned " + JSON.stringify(r));
        const g = await redisCmd(target.nodeId, ownerId, idx, ["GET", probeKey]);
        if (g !== probeVal2) throw new Error("overwrite GET mismatch");
        return "overwrite verified";
      });
      await run(tag + "delete verify", async () => {
        const r = await redisCmd(target.nodeId, ownerId, idx, ["DEL", probeKey]);
        if (Number(r) !== 1) throw new Error("DEL returned " + JSON.stringify(r));
        probeSet = false;
        const g = await redisCmd(target.nodeId, ownerId, idx, ["GET", probeKey]);
        if (g !== null && g !== undefined) throw new Error("key still present after DEL");
        return "probe key deleted and gone";
      });
      if (probeSet) {
        // Best-effort cleanup so a failed probe never leaves junk behind.
        await redisCmd(target.nodeId, ownerId, idx, ["DEL", probeKey]).catch(() => {});
      }
    }

    await run("memory / space", async () => {
      let overview = null;
      try {
        overview = await sendToNode(target.nodeId, ownerId, { type: "admin_op", _directNode: true, op: "overview", payload: {} }, 8000);
      } catch { overview = null; }
      if (!overview) return "memory info unavailable from agent (optional check skipped)";
      const used = parseHumanBytes(overview.usedMemoryHuman);
      const max = parseHumanBytes(overview.maxMemoryHuman);
      if (used !== null && max !== null && max > 0) {
        if (used >= max) throw new Error("target memory full (" + overview.usedMemoryHuman + " / " + overview.maxMemoryHuman + ")");
        return "using " + overview.usedMemoryHuman + " of " + overview.maxMemoryHuman;
      }
      return "used " + (overview.usedMemoryHuman || "unknown") + ", max " + (overview.maxMemoryHuman || "unbounded/unknown");
    });

    return { ok: tests.every((t) => t.ok), tests };
  }

  async function copyDbKeys(ownerId, sourceNodeId, targetNodeId, logicalIndex) {
    let cursor = "0";
    let exported = 0;
    let imported = 0;
    let failed = 0;
    let sample = null;
    let firstChunk = true;
    const seen = new Set();
    for (let page = 0; page < 500; page++) {
      const exp = await sendToNode(sourceNodeId, ownerId, {
        type: "admin_op", _directNode: true, op: "db_export",
        payload: { db: logicalIndex, cursor, maxKeys: 400, maxKeyBytes: 524288, maxTotalBytes: 1536 * 1024 }
      }, 30000);
      const raw = Array.isArray(exp && exp.records) ? exp.records : [];
      const records = raw.filter((r) => {
        if (!r || !r.key || seen.has(r.key)) return false;
        if (String(r.key).startsWith(PROBE_PREFIX)) return false;
        seen.add(r.key);
        return true;
      });
      exported += records.length;
      if (!sample) sample = records.find((r) => r.type === "string" && typeof r.value === "string") || null;
      if (records.length || firstChunk) {
        const imp = await sendToNode(targetNodeId, ownerId, {
          type: "admin_op", _directNode: true, op: "db_import",
          payload: { db: logicalIndex, records, flushBeforeImport: firstChunk }
        }, 30000);
        imported += Number((imp && imp.imported) || 0);
        failed += Number((imp && imp.failedCount) || 0);
        firstChunk = false;
      }
      if (Number((exp && exp.skippedCount) || 0) > 0) {
        throw err("Export of DB " + logicalIndex + " skipped " + exp.skippedCount + " oversized key(s) - refusing a partial copy, assignment unchanged", 422);
      }
      cursor = String((exp && exp.nextCursor) || "0");
      if (!exp || !exp.hasMore || cursor === "0") break;
      if (page === 499) throw err("DB " + logicalIndex + " too large to copy in one switch (page cap hit) - nothing was flipped", 413);
    }
    return { exported, imported, failed, sample };
  }

  async function flushTargetSlot(ownerId, targetNodeId, logicalIndex) {
    await sendToNode(targetNodeId, ownerId, {
      type: "admin_op", _directNode: true, op: "db_import",
      payload: { db: logicalIndex, records: [], flushBeforeImport: true }
    }, 15000).catch(() => {});
  }

  // The one transfer path used by the API and by the scheduler.
  async function transfer(ownerId, dbIds, toNodeId, actor) {
    const rows = await loadOwnedDbs(ownerId, dbIds);
    const target = await loadOwnedNode(ownerId, toNodeId);
    const moving = rows.filter((r) => r.assignedNodeId !== target.nodeId);
    if (!moving.length) return { ok: true, transferred: rows.map((r) => String(r._id)), note: "Already assigned to target node" };
    if (moving.some((r) => r.status === "transferring")) throw err("One of the DBs is already mid-transfer", 409);

    // Server-side preflight - never trust a client-side pass.
    const pf = await preflight(ownerId, moving.map((r) => String(r._id)), target.nodeId);
    if (!pf.ok) {
      audit(ownerId, target.nodeId, "db_transfer_preflight_failed",
        "Live switch to " + target.nodeName + " blocked by preflight: " + pf.tests.filter((t) => !t.ok).map((t) => t.name).join("; "),
        { dbIds: moving.map((r) => String(r._id)) }, actor, "warn");
      return { ok: false, error: "Preflight failed on target node - nothing was moved. " + pf.tests.filter((t) => !t.ok).map((t) => t.name + ": " + t.detail).join(" | "), tests: pf.tests, statusCode: 422 };
    }

    for (const row of moving) {
      if (row.assignedNodeId && !isNodeOnline(row.assignedNodeId, ownerId)) {
        return { ok: false, error: "Source node for DB \"" + row.name + "\" is offline - keys cannot be copied, nothing was moved. Bring the source online, or unassign + assign if the keys are disposable.", statusCode: 503 };
      }
    }

    const prevStatus = new Map(moving.map((r) => [String(r._id), r.status || (r.assignedNodeId ? "active" : "unassigned")]));
    const claimedRows = [];
    for (const row of moving) {
      const claim = await DbRegistry.updateOne({ ownerId, _id: row._id, status: { $ne: "transferring" } }, { $set: { status: "transferring" } });
      if (claim && claim.matchedCount === 0) {
        for (const c of claimedRows) {
          await DbRegistry.updateOne({ ownerId, _id: c._id, status: "transferring" }, { $set: { status: prevStatus.get(String(c._id)) } }).catch(() => {});
        }
        throw err("DB \"" + row.name + "\" is already mid-transfer (concurrent switch) - nothing was moved", 409);
      }
      claimedRows.push(row);
    }
    const flipped = [];
    const verifiedCounts = new Map();
    try {
      // Pass 1 (unfenced warm copy) for assigned DBs, then fence + final pass.
      for (const row of moving) {
        if (!row.assignedNodeId) continue;
        await copyDbKeys(ownerId, row.assignedNodeId, target.nodeId, Number(row.logicalIndex));
      }
      for (const row of moving) fencedDbIds.add(String(row._id));
      invalidateRouteCache(ownerId);
      if (fenceWaitMs > 0) await new Promise((r) => setTimeout(r, fenceWaitMs));
      for (const row of moving) {
        const idx = Number(row.logicalIndex);
        let expected = 0;
        let sample = null;
        if (row.assignedNodeId) {
          const res = await copyDbKeys(ownerId, row.assignedNodeId, target.nodeId, idx);
          expected = res.exported;
          sample = res.sample;
          if (res.failed > 0 || res.imported < res.exported) {
            throw err("Copy of DB \"" + row.name + "\" incomplete (" + res.imported + "/" + res.exported + " keys imported, " + res.failed + " failed) - assignment unchanged", 502);
          }
        } else {
          await flushTargetSlot(ownerId, target.nodeId, idx);
        }
        const size = Number(await redisCmd(target.nodeId, ownerId, idx, ["DBSIZE"]));
        if (size !== expected) {
          throw err("Verify failed for DB \"" + row.name + "\": target has " + size + " keys, expected " + expected + " - assignment unchanged", 502);
        }
        if (sample) {
          const got = await redisCmd(target.nodeId, ownerId, idx, ["GET", sample.key]);
          if (got !== sample.value) throw err("Sample verify failed for DB \"" + row.name + "\" key \"" + sample.key + "\" - assignment unchanged", 502);
        }
        verifiedCounts.set(String(row._id), expected);
      }
      // Atomic-per-DB flip with compensating rollback.
      for (const row of moving) {
        const updated = await lean(DbRegistry.findOneAndUpdate(
          { ownerId, _id: row._id, status: "transferring" },
          { $set: {
            assignedNodeId: target.nodeId,
            status: "active",
            keyCount: verifiedCounts.get(String(row._id)) || 0,
            metadata: Object.assign(routedFromWith(row, row.assignedNodeId || null), { lastTransferredAt: nowFn().toISOString(), lastTransferToNodeId: target.nodeId })
          } },
          { returnDocument: "after" }
        ));
        if (!updated) throw err("Registry flip failed for DB \"" + row.name + "\" - rolling back", 500);
        flipped.push(row);
      }
    } catch (e) {
      // Rollback: flipped rows go back to their source assignment, the rest
      // keep theirs; target slots are flushed so no orphan copy is served.
      for (const row of flipped) {
        await DbRegistry.updateOne({ ownerId, _id: row._id }, {
          $set: { assignedNodeId: row.assignedNodeId || null, status: prevStatus.get(String(row._id)) }
        }).catch(() => {});
      }
      for (const row of moving) {
        if (!flipped.includes(row)) {
          await DbRegistry.updateOne({ ownerId, _id: row._id, status: "transferring" }, {
            $set: { status: prevStatus.get(String(row._id)) }
          }).catch(() => {});
        }
        await flushTargetSlot(ownerId, target.nodeId, Number(row.logicalIndex));
      }
      audit(ownerId, target.nodeId, "db_transfer_failed",
        "Live switch to " + target.nodeName + " failed and was rolled back: " + e.message,
        { dbIds: moving.map((r) => String(r._id)) }, actor, "error");
      return { ok: false, error: e.message, tests: pf.tests, statusCode: e.statusCode || 502 };
    } finally {
      for (const row of moving) fencedDbIds.delete(String(row._id));
      invalidateRouteCache(ownerId);
    }

    for (const row of moving) {
      if (hotCache) {
        if (row.assignedNodeId) hotCache.invalidateDb(row.assignedNodeId, row.logicalIndex);
        hotCache.invalidateDb(target.nodeId, row.logicalIndex);
      }
    }
    audit(ownerId, target.nodeId, "db_transfer_completed",
      "Live-switched DB(s) " + moving.map((r) => "\"" + r.name + "\" (#" + r.logicalIndex + ", " + (verifiedCounts.get(String(r._id)) || 0) + " keys)").join(", ") + " to node " + target.nodeName + ". URI/DB name unchanged; source keys left as rollback copy.",
      { dbIds: moving.map((r) => String(r._id)), toNodeId: target.nodeId }, actor);
    return { ok: true, transferred: rows.map((r) => String(r._id)), tests: pf.tests };
  }

  async function listSchedules(ownerId) {
    const list = await lean(DbSwitchSchedule.find({ ownerId }).sort({ runAt: 1 }).limit(100));
    return list.map(serializeSchedule);
  }

  async function restoreScheduledStatuses(ownerId, dbIds) {
    const pending = await lean(DbSwitchSchedule.find({ ownerId, status: "pending" }));
    const stillScheduled = new Set();
    for (const s of pending) for (const id of (s.dbIds || [])) stillScheduled.add(String(id));
    for (const id of dbIds || []) {
      if (stillScheduled.has(String(id))) continue;
      const row = await lean(DbRegistry.findOne({ ownerId, _id: String(id) }));
      if (row && row.status === "scheduled") {
        await DbRegistry.updateOne({ ownerId, _id: row._id }, { $set: { status: row.assignedNodeId ? "active" : "unassigned" } });
      }
    }
  }

  async function createSchedule(ownerId, body, actor) {
    const rows = await loadOwnedDbs(ownerId, body && body.dbIds);
    const target = await loadOwnedNode(ownerId, body && body.toNodeId);
    if (!target) throw err("toNodeId required", 400);
    let fromNodeId = null;
    if (body && body.fromNodeId) {
      const from = await loadOwnedNode(ownerId, body.fromNodeId);
      fromNodeId = from.nodeId;
    }
    const runAt = new Date(body && body.runAt);
    if (isNaN(runAt.getTime())) throw err("runAt must be an ISO date-time", 400);
    if (runAt.getTime() > Date.now() + 366 * 24 * 3600 * 1000) throw err("runAt is more than a year away", 400);
    // Overdue/past runAt is accepted: the scheduler runs it on the next tick
    // (same rule as overdue-on-boot), documented in the UI.
    const created = await DbSwitchSchedule.create({
      ownerId,
      dbIds: rows.map((r) => String(r._id)),
      dbNames: rows.map((r) => r.name),
      fromNodeId,
      toNodeId: target.nodeId,
      runAt,
      status: "pending",
      result: null,
      error: null,
      createdBy: actor || "user"
    });
    const sched = created && typeof created.toObject === "function" ? created.toObject() : created;
    for (const row of rows) {
      if (row.status === "active" || row.status === "unassigned") {
        await DbRegistry.updateOne({ ownerId, _id: row._id }, { $set: { status: "scheduled" } });
      }
    }
    audit(ownerId, target.nodeId, "db_switch_scheduled",
      "Scheduled live switch of " + rows.map((r) => "\"" + r.name + "\"").join(", ") + " to " + target.nodeName + " at " + runAt.toISOString(),
      { scheduleId: String(sched._id), dbIds: sched.dbIds, runAt: runAt.toISOString() }, actor);
    return serializeSchedule(sched);
  }

  async function cancelSchedule(ownerId, scheduleId, actor) {
    let sched;
    try { sched = await lean(DbSwitchSchedule.findOne({ ownerId, _id: String(scheduleId) })); }
    catch (e) { if (e && e.name === "CastError") throw err("Schedule not found", 404); throw e; }
    if (!sched) throw err("Schedule not found", 404);
    if (sched.status !== "pending") throw err("Only a pending schedule can be cancelled (this one is " + sched.status + ")", 409);
    const claimed = await lean(DbSwitchSchedule.findOneAndUpdate(
      { ownerId, _id: sched._id, status: "pending" },
      { $set: { status: "cancelled" } },
      { returnDocument: "after" }
    ));
    if (!claimed) throw err("Schedule is no longer pending", 409);
    await restoreScheduledStatuses(ownerId, sched.dbIds);
    audit(ownerId, sched.toNodeId, "db_switch_schedule_cancelled",
      "Cancelled scheduled switch of " + (sched.dbNames || []).join(", ") + " (was " + new Date(sched.runAt).toISOString() + ")",
      { scheduleId: String(sched._id) }, actor, "warn");
    return { ok: true };
  }

  async function runSchedule(sched) {
    const ownerId = sched.ownerId;
    try {
      if (sched.fromNodeId) {
        const rows = await loadOwnedDbs(ownerId, sched.dbIds);
        const stale = rows.filter((r) => r.assignedNodeId && r.assignedNodeId !== sched.fromNodeId && r.assignedNodeId !== sched.toNodeId);
        if (stale.length) throw err("DB(s) " + stale.map((r) => "\"" + r.name + "\"").join(", ") + " are no longer on the scheduled source node - switch skipped, nothing moved", 409);
      }
      const res = await transfer(ownerId, sched.dbIds, sched.toNodeId, "scheduler");
      if (!res.ok) throw err(res.error || "Transfer failed", res.statusCode || 502);
      await DbSwitchSchedule.updateOne({ _id: sched._id }, {
        $set: { status: "done", result: { transferred: res.transferred, finishedAt: nowFn().toISOString() }, error: null }
      });
      audit(ownerId, sched.toNodeId, "db_switch_schedule_done",
        "Scheduled live switch completed for " + (sched.dbNames || []).join(", "),
        { scheduleId: String(sched._id) }, "scheduler");
    } catch (e) {
      // No retry loop: a failed scheduled switch stays failed with its error.
      await DbSwitchSchedule.updateOne({ _id: sched._id }, {
        $set: { status: "failed", error: String(e.message || e).slice(0, 500), result: { finishedAt: nowFn().toISOString() } }
      }).catch(() => {});
      audit(ownerId, sched.toNodeId, "db_switch_schedule_failed",
        "Scheduled live switch failed (no automatic retry): " + e.message,
        { scheduleId: String(sched._id) }, "scheduler", "error");
    } finally {
      await restoreScheduledStatuses(ownerId, sched.dbIds).catch(() => {});
    }
  }

  // Claim-and-run every due pending schedule. Overdue pending schedules
  // (hub was down at runAt) run immediately - that is the documented rule.
  async function runDueSchedules(now) {
    const nowDate = now ? new Date(now) : nowFn();
    const due = await lean(DbSwitchSchedule.find({ status: "pending", runAt: { $lte: nowDate } }).sort({ runAt: 1 }).limit(20));
    let ran = 0;
    for (const s of due) {
      const claimed = await lean(DbSwitchSchedule.findOneAndUpdate(
        { _id: s._id, status: "pending" },
        { $set: { status: "running", result: { startedAt: nowDate.toISOString() } } },
        { returnDocument: "after" }
      ));
      if (!claimed) continue; // another hub/tick claimed it
      ran++;
      await runSchedule(claimed);
    }
    return ran;
  }

  async function failStuckRunning(now) {
    const cutoff = new Date((now ? new Date(now).getTime() : Date.now()) - STUCK_RUNNING_MS);
    const stuck = await lean(DbSwitchSchedule.find({ status: "running", updatedAt: { $lte: cutoff } }));
    for (const s of stuck) {
      await DbSwitchSchedule.updateOne({ _id: s._id, status: "running" }, {
        $set: { status: "failed", error: "Hub restarted during this switch; marked failed without retry. Check DB assignment before rescheduling." }
      }).catch(() => {});
      await restoreScheduledStatuses(s.ownerId, s.dbIds).catch(() => {});
      audit(s.ownerId, s.toNodeId, "db_switch_schedule_failed",
        "Scheduled switch marked failed after hub restart (stuck running)", { scheduleId: String(s._id) }, "scheduler", "error");
    }
    return stuck.length;
  }

  // Gateway routing resolver (registered with relay). Returns {nodeId} to
  // route to, null for legacy routing, throws 503 when fenced/unassigned.
  async function resolveRoute(ownerId, principalNodeId, logicalIndex) {
    const idx = Number(logicalIndex);
    const cacheKey = String(ownerId) + ":" + idx;
    let entry = routeCache.get(cacheKey);
    if (!entry || entry.exp < Date.now()) {
      let rows;
      try { rows = await lean(DbRegistry.find({ ownerId, logicalIndex: idx })); }
      catch { return null; } // registry store unreachable: legacy node routing
      
      entry = { rows, exp: Date.now() + ROUTE_CACHE_TTL_MS };
      routeCache.set(cacheKey, entry);
    }
    const row = selectRouteRow(entry.rows, principalNodeId, idx);
    if (!row) return null;
    if (fencedDbIds.has(String(row._id)) || row.status === "transferring") {
      throw err("DB \"" + row.name + "\" is mid live-switch - retry in a few seconds", 503, { code: "DB_SWITCH_IN_PROGRESS" });
    }
    if (!row.assignedNodeId) {
      throw err("DB \"" + row.name + "\" (logical " + idx + ") is not assigned to any node. Assign it in URIs, DBs & Apps - the URL stays the same.", 503, { code: "DB_UNASSIGNED" });
    }
    return { nodeId: row.assignedNodeId, dbId: String(row._id), dbName: row.name };
  }

  // Node deleted/unlinked: DBs survive unassigned, pending schedules that
  // involve the node are cancelled. Tokens are kept by the caller so the
  // same URI works once the DB is assigned to another node.
  async function onNodeDeleted(ownerId, nodeId, actor) {
    const rows = await lean(DbRegistry.find({ ownerId, assignedNodeId: nodeId }));
    for (const row of rows) {
      await DbRegistry.updateOne({ ownerId, _id: row._id }, {
        $set: { assignedNodeId: null, status: "unassigned", metadata: routedFromWith(row, nodeId) }
      });
      if (hotCache) hotCache.invalidateDb(nodeId, row.logicalIndex);
    }
    const pending = await lean(DbSwitchSchedule.find({ ownerId, status: "pending", $or: [{ toNodeId: nodeId }, { fromNodeId: nodeId }] }));
    for (const s of pending) {
      await DbSwitchSchedule.updateOne({ _id: s._id, status: "pending" }, {
        $set: { status: "cancelled", error: "Node was deleted before the scheduled switch" }
      }).catch(() => {});
      await restoreScheduledStatuses(ownerId, s.dbIds).catch(() => {});
    }
    invalidateRouteCache(ownerId);
    if (rows.length || pending.length) {
      audit(ownerId, nodeId, "db_registry_node_deleted",
        "Node deleted: " + rows.length + " DB(s) kept in registry as unassigned (" + rows.map((r) => "\"" + r.name + "\"").join(", ") + "), " + pending.length + " pending schedule(s) cancelled. DB names/URIs unchanged.",
        { dbIds: rows.map((r) => String(r._id)) }, actor, "warn");
    }
    return { unassigned: rows.length, cancelledSchedules: pending.length };
  }

  return {
    listDbs, createDb, deleteDb, assignDbs, preflight, transfer,
    listSchedules, createSchedule, cancelSchedule, runDueSchedules,
    failStuckRunning, resolveRoute, onNodeDeleted, ensureMigrated,
    invalidateRouteCache, serializeDb, serializeSchedule, _fencedDbIds: fencedDbIds
  };
}

// ---------------------------------------------------------------------------
// Route attachment + scheduler lifecycle (hub wiring)
// ---------------------------------------------------------------------------
let schedulerTimer = null;
let sharedService = null;

function getSharedService() {
  if (sharedService) return sharedService;
  const models = require("./models");
  const relay = require("./relay");
  const { buildConnectionUri, maskConnectionUri, recordAuditLog } = require("./db-logger");
  sharedService = createDbRegistryService({
    DbRegistry: models.DbRegistry,
    DbSwitchSchedule: models.DbSwitchSchedule,
    Node: models.Node,
    DatabaseRecord: models.DatabaseRecord,
    ApiToken: models.ApiToken,
    sendToNode: relay.sendToNode,
    activeNodes: relay.activeNodes,
    hotCache: relay.hotCache,
    recordAuditLog,
    buildConnectionUri,
    maskConnectionUri
  });
  if (typeof relay.setDbRegistryResolver === "function") {
    relay.setDbRegistryResolver((ownerId, principalNodeId, logicalIndex) =>
      sharedService.resolveRoute(ownerId, principalNodeId, logicalIndex));
  }
  return sharedService;
}

function attachDbRegistryRoutes(app, deps) {
  const { requireAuth, safeError, getBaseUrl, extractClientIp, hitRateLimit } = deps;
  const svc = getSharedService();
  const rate = (key, max, windowMs) => (req, res, next) => {
    if (hitRateLimit && hitRateLimit(key + ":" + String(req.user._id), max, windowMs)) {
      return res.status(429).json({ ok: false, error: "Too many DB registry requests. Slow down." });
    }
    return next();
  };
  const actor = (req) => (req.user && req.user.username) || "user";

  app.get("/api/dbs", requireAuth, async (req, res) => {
    try {
      const out = await svc.listDbs(req.user._id, getBaseUrl ? getBaseUrl(req) : undefined);
      res.json({ ok: true, dbs: out.dbs, nodes: out.nodes });
    } catch (e) { safeError(res, e, "Failed to list DBs"); }
  });

  app.post("/api/dbs", requireAuth, rate("db_registry_create", 60, 60000), async (req, res) => {
    try {
      const db = await svc.createDb(req.user._id, Object.assign({}, req.body, { _baseUrl: getBaseUrl ? getBaseUrl(req) : undefined }), actor(req));
      res.json({ ok: true, db });
    } catch (e) { safeError(res, e, "Failed to create DB"); }
  });

  app.delete("/api/dbs/:id", requireAuth, rate("db_registry_delete", 60, 60000), async (req, res) => {
    try {
      const force = req.query.force === "1" || req.query.force === "true";
      res.json(await svc.deleteDb(req.user._id, req.params.id, force, actor(req)));
    } catch (e) { safeError(res, e, "Failed to delete DB"); }
  });

  app.post("/api/dbs/assign", requireAuth, rate("db_registry_assign", 60, 60000), async (req, res) => {
    try {
      const body = req.body || {};
      res.json(await svc.assignDbs(req.user._id, body.dbIds, body.nodeId === undefined ? null : body.nodeId, actor(req)));
    } catch (e) { safeError(res, e, "Failed to assign DBs"); }
  });

  app.post("/api/dbs/transfer/preflight", requireAuth, rate("db_registry_preflight", 20, 60000), async (req, res) => {
    try {
      const body = req.body || {};
      const out = await svc.preflight(req.user._id, body.dbIds, body.toNodeId);
      res.json({ ok: out.ok, tests: out.tests });
    } catch (e) { safeError(res, e, "Preflight failed"); }
  });

  app.post("/api/dbs/transfer", requireAuth, rate("db_registry_transfer", 10, 5 * 60000), async (req, res) => {
    try {
      const body = req.body || {};
      const out = await svc.transfer(req.user._id, body.dbIds, body.toNodeId, actor(req));
      if (!out.ok) return res.status(out.statusCode || 422).json({ ok: false, error: out.error, tests: out.tests });
      return res.json({ ok: true, transferred: out.transferred, tests: out.tests, note: out.note });
    } catch (e) { return safeError(res, e, "Transfer failed"); }
  });

  app.get("/api/dbs/schedules", requireAuth, async (req, res) => {
    try {
      res.json({ ok: true, schedules: await svc.listSchedules(req.user._id) });
    } catch (e) { safeError(res, e, "Failed to list schedules"); }
  });

  app.post("/api/dbs/schedules", requireAuth, rate("db_registry_schedule", 30, 60000), async (req, res) => {
    try {
      const schedule = await svc.createSchedule(req.user._id, req.body || {}, actor(req));
      res.json({ ok: true, schedule });
    } catch (e) { safeError(res, e, "Failed to create schedule"); }
  });

  app.delete("/api/dbs/schedules/:id", requireAuth, rate("db_registry_schedule_cancel", 30, 60000), async (req, res) => {
    try {
      res.json(await svc.cancelSchedule(req.user._id, req.params.id, actor(req)));
    } catch (e) { safeError(res, e, "Failed to cancel schedule"); }
  });

  return svc;
}

// Scheduler: persisted in Mongo, claimed atomically per schedule, restart-safe.
// Overdue pending schedules run immediately on boot (documented rule);
// stuck "running" schedules from a crashed hub are marked failed, no retry.
function initDbRegistryScheduler() {
  const svc = getSharedService();
  if (schedulerTimer) return svc;
  const tick = () => { svc.runDueSchedules().catch(() => {}); };
  svc.failStuckRunning().catch(() => {}).finally(tick);
  schedulerTimer = setInterval(tick, SCHEDULER_INTERVAL_MS);
  if (schedulerTimer.unref) schedulerTimer.unref();
  return svc;
}

function stopDbRegistryScheduler() {
  if (schedulerTimer) { clearInterval(schedulerTimer); schedulerTimer = null; }
}

module.exports = {
  createDbRegistryService,
  attachDbRegistryRoutes,
  initDbRegistryScheduler,
  stopDbRegistryScheduler,
  getSharedService,
  // pure helpers (tests)
  validateDbName,
  isValidLogicalIndex,
  pickFreeLogicalIndex,
  findAssignConflicts,
  selectRouteRow,
  planMigration,
  isScheduleDue,
  parseHumanBytes,
  PROBE_PREFIX
};
