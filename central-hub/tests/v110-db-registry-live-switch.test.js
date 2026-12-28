"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const reg = require("../src/db-registry-orchestrator");

// ---- in-memory fake Mongo model -------------------------------------------
function matchVal(actual, cond) {
  if (cond && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
    if ("$in" in cond) return cond.$in.map(String).includes(String(actual));
    if ("$ne" in cond) return String(actual) !== String(cond.$ne);
    if ("$lte" in cond) return new Date(actual).getTime() <= new Date(cond.$lte).getTime();
    return false;
  }
  if (cond === null) return actual === null || actual === undefined;
  return String(actual) === String(cond);
}
function matches(doc, filter) {
  for (const [k, cond] of Object.entries(filter || {})) {
    if (k === "$or") { if (!cond.some((f) => matches(doc, f))) return false; continue; }
    if (!matchVal(doc[k], cond)) return false;
  }
  return true;
}
let idSeq = 0;
function fakeModel(seed) {
  const docs = (seed || []).map((d) => Object.assign({ _id: "id" + (++idSeq), createdAt: new Date(), updatedAt: new Date() }, d));
  const query = (rows) => {
    const q = {
      sort(spec) {
        const [[k, dir]] = Object.entries(spec);
        rows = rows.slice().sort((a, b) => (new Date(a[k] || 0) - new Date(b[k] || 0) || String(a[k]).localeCompare(String(b[k]))) * dir);
        return q;
      },
      limit(n) { rows = rows.slice(0, n); return q; },
      lean: async () => rows.map((r) => JSON.parse(JSON.stringify(r))),
      then: (res, rej) => q.lean().then(res, rej)
    };
    return q;
  };
  return {
    docs,
    find: (filter) => query(docs.filter((d) => matches(d, filter))),
    findOne: (filter) => {
      const found = docs.find((d) => matches(d, filter));
      const q = { lean: async () => (found ? JSON.parse(JSON.stringify(found)) : null), then: (r, j) => q.lean().then(r, j) };
      return q;
    },
    create: async (doc) => {
      if (doc.name && docs.some((d) => String(d.ownerId) === String(doc.ownerId) && d.name === doc.name)) {
        throw Object.assign(new Error("duplicate key"), { code: 11000 });
      }
      const row = Object.assign({ _id: "id" + (++idSeq), createdAt: new Date(), updatedAt: new Date() }, doc);
      docs.push(row);
      return JSON.parse(JSON.stringify(row));
    },
    updateOne: async (filter, update) => {
      const doc = docs.find((d) => matches(d, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(doc, (update && update.$set) || {});
      doc.updatedAt = new Date();
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: (filter, update) => {
      const doc = docs.find((d) => matches(d, filter));
      if (doc) { Object.assign(doc, (update && update.$set) || {}); doc.updatedAt = new Date(); }
      const q = { lean: async () => (doc ? JSON.parse(JSON.stringify(doc)) : null), then: (r, j) => q.lean().then(r, j) };
      return q;
    },
    deleteOne: async (filter) => {
      const i = docs.findIndex((d) => matches(d, filter));
      if (i >= 0) docs.splice(i, 1);
      return { deletedCount: i >= 0 ? 1 : 0 };
    }
  };
}

// ---- fake edge nodes with in-memory Redis DBs ------------------------------
function fakeWorld(opts) {
  const o = opts || {};
  const nodes = new Map(); // nodeId -> Map(dbIdx -> Map(key -> {type,value}))
  const broken = o.broken || {}; // nodeId -> {setFail, dropImport}
  function dbMap(nodeId, idx) {
    if (!nodes.has(nodeId)) nodes.set(nodeId, new Map());
    const byIdx = nodes.get(nodeId);
    if (!byIdx.has(idx)) byIdx.set(idx, new Map());
    return byIdx.get(idx);
  }
  async function sendToNode(nodeId, ownerId, msg) {
    if (msg.type === "redis_cmd") {
      const m = dbMap(nodeId, msg.db);
      const [cmd, key, val] = msg.cmd;
      switch (String(cmd).toUpperCase()) {
        case "PING": return { result: "PONG" };
        case "DBSIZE": return { result: m.size };
        case "SET":
          if (broken[nodeId] && broken[nodeId].setFail) throw Object.assign(new Error("READONLY simulated"), { statusCode: 502 });
          m.set(key, { type: "string", value: val }); return { result: "OK" };
        case "GET": return { result: m.has(key) ? m.get(key).value : null };
        case "DEL": return { result: m.delete(key) ? 1 : 0 };
        default: throw new Error("unsupported cmd " + cmd);
      }
    }
    if (msg.type === "admin_op" && msg.op === "overview") {
      return { usedMemoryHuman: "10MB", maxMemoryHuman: "220MB", dbs: [] };
    }
    if (msg.type === "admin_op" && msg.op === "db_export") {
      const m = dbMap(nodeId, msg.payload.db);
      const records = Array.from(m.entries()).map(([key, v]) => ({ key, type: v.type, value: v.value, ttl: -1 }));
      return { records, hasMore: false, nextCursor: "0", skippedCount: 0 };
    }
    if (msg.type === "admin_op" && msg.op === "db_import") {
      const m = dbMap(nodeId, msg.payload.db);
      if (msg.payload.flushBeforeImport) m.clear();
      let imported = 0;
      for (const r of msg.payload.records || []) {
        if (broken[nodeId] && broken[nodeId].dropImport && imported === 0) continue; // silently drop one
        m.set(r.key, { type: r.type, value: r.value }); imported++;
      }
      return { imported, failedCount: 0 };
    }
    throw new Error("unsupported message " + msg.type + "/" + msg.op);
  }
  return { nodes, dbMap, sendToNode };
}

function makeService(world, seed) {
  const s = seed || {};
  const activeNodes = new Map((s.online || ["nodeA", "nodeB"]).map((id) => [id, { ownerId: "owner1", ws: { readyState: 1 } }]));
  const audits = [];
  const invalidated = [];
  const models = {
    DbRegistry: fakeModel(s.dbs || []),
    DbSwitchSchedule: fakeModel(s.schedules || []),
    Node: fakeModel(s.nodes || [
      { ownerId: "owner1", nodeId: "nodeA", nodeName: "Phone A", runtimeType: "termux", revoked: false, dbMeta: { "0": { name: "Default Primary" }, "6": { name: "Sessions" } }, lastRedisSummary: { dbs: [{ db: 6, keys: 2 }] } },
      { ownerId: "owner1", nodeId: "nodeB", nodeName: "Render B", runtimeType: "render", revoked: false, dbMeta: { "0": { name: "Default Primary" } } },
      { ownerId: "owner2", nodeId: "nodeX", nodeName: "Other", runtimeType: "termux", revoked: false, dbMeta: {} }
    ]),
    DatabaseRecord: fakeModel(s.records || []),
    ApiToken: fakeModel(s.tokens || [{ ownerId: "owner1", nodeId: "nodeA", allowedDbs: [6], defaultDb: 6, revoked: false }])
  };
  const svc = reg.createDbRegistryService(Object.assign({
    sendToNode: world.sendToNode,
    activeNodes,
    recordAuditLog: (a) => audits.push(a),
    hotCache: { invalidateDb: (n, i) => invalidated.push(n + ":" + i) },
    buildConnectionUri: ({ db, nodeId, app }) => "redrelay://your-token@hub.example/" + db + "?node=" + (nodeId || "") + "&app=" + (app || ""),
    maskConnectionUri: (u) => u.replace("your-token", "••••"),
    fenceWaitMs: 0
  }, models));
  return { svc, models, audits, invalidated, activeNodes };
}

test("pure helpers: free index, name validation, schedule due, human bytes", () => {
  assert.equal(reg.pickFreeLogicalIndex([{ logicalIndex: 0 }, { logicalIndex: 1 }, { logicalIndex: 3 }]), 2);
  assert.equal(reg.pickFreeLogicalIndex(Array.from({ length: 32 }, (_, i) => ({ logicalIndex: i }))), null);
  assert.equal(reg.validateDbName("  My   DB "), "My DB");
  assert.throws(() => reg.validateDbName(""), /required/);
  assert.equal(reg.isScheduleDue({ status: "pending", runAt: new Date(Date.now() - 1000) }), true);
  assert.equal(reg.isScheduleDue({ status: "done", runAt: new Date(Date.now() - 1000) }), false);
  assert.equal(reg.parseHumanBytes("220MB"), 220 * 1024 * 1024);
});

test("lazy migration backfills node DBs once (idempotent) with contract shape", async () => {
  const world = fakeWorld();
  const { svc } = makeService(world);
  const first = await svc.listDbs("owner1", "https://hub.example");
  const names = first.dbs.map((d) => d.name + "#" + d.logicalIndex + "@" + d.assignedNodeId);
  assert.ok(names.includes("Sessions#6@nodeA"), names.join(","));
  assert.ok(names.includes("Default Primary#0@nodeA"));
  // nodeB DB0 name collides -> suffixed, still its own entity
  assert.ok(first.dbs.some((d) => d.logicalIndex === 0 && d.assignedNodeId === "nodeB" && d.name !== "Default Primary"));
  for (const d of first.dbs) {
    for (const k of ["id", "name", "logicalIndex", "assignedNodeId", "assignedNodeName", "status", "url", "keyCount", "createdAt", "updatedAt"]) {
      assert.ok(k in d, "missing " + k);
    }
  }
  assert.deepEqual(first.nodes.map((n) => [n.id, n.online, n.type]), [["nodeA", true, "termux"], ["nodeB", true, "render"]]);
  const second = await svc.listDbs("owner1", "https://hub.example");
  assert.equal(second.dbs.length, first.dbs.length, "migration must be idempotent");
});

test("create DB: auto index, unique name, index validation", async () => {
  const world = fakeWorld();
  const { svc } = makeService(world, { nodes: [], tokens: [] });
  const a = await svc.createDb("owner1", { name: "Orders" }, "jack");
  assert.equal(a.logicalIndex, 0);
  assert.equal(a.status, "unassigned");
  assert.equal(a.assignedNodeId, null);
  const b = await svc.createDb("owner1", { name: "Cache", logicalIndex: 18 }, "jack");
  assert.equal(b.logicalIndex, 18);
  await assert.rejects(() => svc.createDb("owner1", { name: "orders" }, "jack"), (e) => e.statusCode === 409);
  await assert.rejects(() => svc.createDb("owner1", { name: "Bad", logicalIndex: 32 }, "jack"), (e) => e.statusCode === 400);
  await assert.rejects(() => svc.createDb("owner1", { name: "Bad2", logicalIndex: -1 }, "jack"), (e) => e.statusCode === 400);
});

test("assign specific DBs 6/10/18 to a node; slot conflict is 409; unassign works", async () => {
  const world = fakeWorld();
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const d10 = await svc.createDb("owner1", { name: "Ten", logicalIndex: 10 }, "jack");
  const d18 = await svc.createDb("owner1", { name: "Eighteen", logicalIndex: 18 }, "jack");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const out = await svc.assignDbs("owner1", [String(sessions._id), d10.id, d18.id], "nodeB", "jack");
  assert.equal(out.assigned.length, 3);
  assert.match(out.warning, /does not copy keys/);
  // another entity with logical 6 cannot also go to nodeB
  const dup = await svc.createDb("owner1", { name: "Sessions2", logicalIndex: 6 }, "jack");
  await assert.rejects(() => svc.assignDbs("owner1", [dup.id], "nodeB", "jack"),
    (e) => e.statusCode === 409 && /already used by DB "Sessions"/.test(e.message));
  // but it can go to nodeA (slot free there now)
  await svc.assignDbs("owner1", [dup.id], "nodeA", "jack");
  const un = await svc.assignDbs("owner1", [dup.id], null, "jack");
  assert.equal(un.assigned.length, 1);
  assert.equal(models.DbRegistry.docs.find((d) => String(d._id) === dup.id).status, "unassigned");
});

test("ownership: foreign DB / node ids are 404, never leaked", async () => {
  const world = fakeWorld();
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const mine = models.DbRegistry.docs[0];
  await assert.rejects(() => svc.assignDbs("owner2", [String(mine._id)], "nodeX", "mallory"), (e) => e.statusCode === 404);
  await assert.rejects(() => svc.preflight("owner1", [String(mine._id)], "nodeX"), (e) => e.statusCode === 404);
  await assert.rejects(() => svc.deleteDb("owner2", String(mine._id), true, "mallory"), (e) => e.statusCode === 404);
});

test("preflight passes with real probes and cleans up; offline target fails", async () => {
  const world = fakeWorld();
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const pf = await svc.preflight("owner1", [String(sessions._id)], "nodeB");
  assert.equal(pf.ok, true, JSON.stringify(pf.tests));
  for (const name of ["ping", "select logical index", "set probe", "get verify", "overwrite", "delete verify"]) {
    assert.ok(pf.tests.some((t) => t.name.includes(name) && t.ok && typeof t.ms === "number"), name);
  }
  assert.equal(world.dbMap("nodeB", 6).size, 0, "probe keys must be cleaned up");

  const off = makeService(world, { online: ["nodeA"] });
  await off.svc.listDbs("owner1");
  const s2 = off.models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const pf2 = await off.svc.preflight("owner1", [String(s2._id)], "nodeB");
  assert.equal(pf2.ok, false);
  assert.match(pf2.tests[0].detail, /offline/);
});

test("live transfer copies keys, flips assignment, URL + routing stay stable", async () => {
  const world = fakeWorld();
  world.dbMap("nodeA", 6).set("sess:1", { type: "string", value: "alice" });
  world.dbMap("nodeA", 6).set("sess:2", { type: "string", value: "bob" });
  const { svc, models, invalidated, audits } = makeService(world);
  const before = await svc.listDbs("owner1", "https://hub.example");
  const sessionsBefore = before.dbs.find((d) => d.name === "Sessions");
  const res = await svc.transfer("owner1", [sessionsBefore.id], "nodeB", "jack");
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.transferred, [sessionsBefore.id]);
  assert.equal(world.dbMap("nodeB", 6).get("sess:1").value, "alice");
  assert.equal(world.dbMap("nodeB", 6).size, 2);
  assert.equal(world.dbMap("nodeA", 6).size, 2, "source keys left as rollback copy");
  const after = await svc.listDbs("owner1", "https://hub.example");
  const sessionsAfter = after.dbs.find((d) => d.name === "Sessions");
  assert.equal(sessionsAfter.assignedNodeId, "nodeB");
  assert.equal(sessionsAfter.assignedNodeName, "Render B");
  assert.equal(sessionsAfter.url, sessionsBefore.url, "URL must not change across switch");
  assert.equal(sessionsAfter.keyCount, 2);
  // gateway routing: token still points at nodeA, DB now served by nodeB
  const route = await svc.resolveRoute("owner1", "nodeA", 6);
  assert.equal(route.nodeId, "nodeB");
  assert.ok(invalidated.includes("nodeA:6") && invalidated.includes("nodeB:6"));
  assert.ok(audits.some((a) => a.action === "db_transfer_completed"));
  assert.equal(models.DbRegistry.docs.find((d) => d.name === "Sessions").status, "active");
});

test("transfer aborts on preflight failure - nothing moves", async () => {
  const world = fakeWorld({ broken: { nodeB: { setFail: true } } });
  world.dbMap("nodeA", 6).set("k", { type: "string", value: "v" });
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const res = await svc.transfer("owner1", [String(sessions._id)], "nodeB", "jack");
  assert.equal(res.ok, false);
  assert.match(res.error, /Preflight failed/);
  assert.ok(Array.isArray(res.tests) && res.tests.some((t) => !t.ok));
  assert.equal(models.DbRegistry.docs.find((d) => d.name === "Sessions").assignedNodeId, "nodeA");
  assert.equal(world.dbMap("nodeB", 6).size, 0);
});

test("transfer verify failure rolls back assignment and flushes target", async () => {
  const world = fakeWorld({ broken: { nodeB: { dropImport: true } } });
  world.dbMap("nodeA", 6).set("a", { type: "string", value: "1" });
  world.dbMap("nodeA", 6).set("b", { type: "string", value: "2" });
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const res = await svc.transfer("owner1", [String(sessions._id)], "nodeB", "jack");
  assert.equal(res.ok, false, JSON.stringify(res));
  const row = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  assert.equal(row.assignedNodeId, "nodeA", "assignment must stay on source");
  assert.equal(row.status, "active");
  assert.equal(world.dbMap("nodeB", 6).size, 0, "target slot flushed on rollback");
  assert.equal(world.dbMap("nodeA", 6).size, 2);
});

test("delete: assigned needs force; force keeps node keys", async () => {
  const world = fakeWorld();
  world.dbMap("nodeA", 6).set("k", { type: "string", value: "v" });
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  await assert.rejects(() => svc.deleteDb("owner1", String(sessions._id), false, "jack"), (e) => e.statusCode === 409);
  assert.deepEqual(await svc.deleteDb("owner1", String(sessions._id), true, "jack"), { ok: true });
  assert.equal(world.dbMap("nodeA", 6).size, 1, "keys never deleted silently");
});

test("scheduler: due runs, cancel pending only, overdue-on-boot runs, failure does not retry", async () => {
  const world = fakeWorld();
  world.dbMap("nodeA", 6).set("k", { type: "string", value: "v" });
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");

  // future schedule + cancel
  const future = await svc.createSchedule("owner1", {
    dbIds: [String(sessions._id)], fromNodeId: "nodeA", toNodeId: "nodeB",
    runAt: new Date(Date.now() + 3600e3).toISOString()
  }, "jack");
  assert.equal(future.status, "pending");
  assert.deepEqual(future.dbNames, ["Sessions"]);
  assert.equal(models.DbRegistry.docs.find((d) => d.name === "Sessions").status, "scheduled");
  assert.deepEqual(await svc.cancelSchedule("owner1", future.id, "jack"), { ok: true });
  assert.equal(models.DbRegistry.docs.find((d) => d.name === "Sessions").status, "active");
  await assert.rejects(() => svc.cancelSchedule("owner1", future.id, "jack"), (e) => e.statusCode === 409);

  // overdue pending (hub was down) runs immediately on next tick/boot
  const overdue = await svc.createSchedule("owner1", {
    dbIds: [String(sessions._id)], fromNodeId: "nodeA", toNodeId: "nodeB",
    runAt: new Date(Date.now() - 60e3).toISOString()
  }, "jack");
  assert.equal(await svc.runDueSchedules(), 1);
  const done = (await svc.listSchedules("owner1")).find((s) => s.id === overdue.id);
  assert.equal(done.status, "done");
  assert.deepEqual(done.result.transferred, [String(sessions._id)]);
  assert.equal(models.DbRegistry.docs.find((d) => d.name === "Sessions").assignedNodeId, "nodeB");
  assert.equal(world.dbMap("nodeB", 6).get("k").value, "v");

  // failing schedule (target offline) -> failed, no retry loop
  const offWorld = fakeWorld();
  const off = makeService(offWorld, { online: ["nodeA"] });
  await off.svc.listDbs("owner1");
  const s2 = off.models.DbRegistry.docs.find((d) => d.name === "Sessions");
  const bad = await off.svc.createSchedule("owner1", {
    dbIds: [String(s2._id)], fromNodeId: "nodeA", toNodeId: "nodeB",
    runAt: new Date(Date.now() - 1000).toISOString()
  }, "jack");
  assert.equal(await off.svc.runDueSchedules(), 1);
  const failed = (await off.svc.listSchedules("owner1")).find((s) => s.id === bad.id);
  assert.equal(failed.status, "failed");
  assert.ok(failed.error);
  assert.equal(await off.svc.runDueSchedules(), 0, "failed schedules never auto-retry");

  // stuck running after restart -> failed
  off.models.DbSwitchSchedule.docs.push({
    _id: "stuck1", ownerId: "owner1", dbIds: [String(s2._id)], dbNames: ["Sessions"],
    fromNodeId: "nodeA", toNodeId: "nodeB", runAt: new Date(Date.now() - 3600e3),
    status: "running", updatedAt: new Date(Date.now() - 3600e3), createdAt: new Date()
  });
  assert.equal(await off.svc.failStuckRunning(), 1);
  assert.equal(off.models.DbSwitchSchedule.docs.find((d) => d._id === "stuck1").status, "failed");
});

test("node deleted: DBs survive unassigned, schedules cancelled, route errors honestly", async () => {
  const world = fakeWorld();
  const { svc, models } = makeService(world);
  await svc.listDbs("owner1");
  const sessions = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  await svc.createSchedule("owner1", {
    dbIds: [String(sessions._id)], fromNodeId: "nodeA", toNodeId: "nodeB",
    runAt: new Date(Date.now() + 3600e3).toISOString()
  }, "jack");
  const out = await svc.onNodeDeleted("owner1", "nodeA", "jack");
  assert.ok(out.unassigned >= 2);
  assert.equal(out.cancelledSchedules, 1);
  const row = models.DbRegistry.docs.find((d) => d.name === "Sessions");
  assert.equal(row.assignedNodeId, null);
  assert.equal(row.status, "unassigned");
  await assert.rejects(() => svc.resolveRoute("owner1", "nodeA", 6),
    (e) => e.statusCode === 503 && e.code === "DB_UNASSIGNED");
  // reassign to nodeB -> same token node routing works again
  await svc.assignDbs("owner1", [String(sessions._id)], "nodeB", "jack");
  assert.equal((await svc.resolveRoute("owner1", "nodeA", 6)).nodeId, "nodeB");
});

test("route selection prefers assigned-here, then historical origin", () => {
  const rows = [
    { _id: "1", name: "Old", logicalIndex: 6, assignedNodeId: "nodeB", metadata: { originNodeId: "nodeA" }, updatedAt: new Date() },
    { _id: "2", name: "New", logicalIndex: 6, assignedNodeId: "nodeA", metadata: { originNodeId: "nodeC" }, updatedAt: new Date() }
  ];
  assert.equal(reg.selectRouteRow(rows, "nodeA", 6).name, "New");
  assert.equal(reg.selectRouteRow(rows, "nodeC", 6).name, "New");
  assert.equal(reg.selectRouteRow(rows, "nodeZ", 6), null);
  assert.equal(reg.selectRouteRow(rows, "nodeA", 7), null);
});

test("routes are registered behind requireAuth with exact contract paths", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "db-registry-orchestrator.js"), "utf8");
  for (const route of [
    'app.get("/api/dbs", requireAuth', 'app.post("/api/dbs", requireAuth',
    'app.delete("/api/dbs/:id", requireAuth', 'app.post("/api/dbs/assign", requireAuth',
    'app.post("/api/dbs/transfer/preflight", requireAuth', 'app.post("/api/dbs/transfer", requireAuth',
    'app.get("/api/dbs/schedules", requireAuth', 'app.post("/api/dbs/schedules", requireAuth',
    'app.delete("/api/dbs/schedules/:id", requireAuth'
  ]) assert.ok(src.includes(route), "missing " + route);
  assert.ok(src.includes("hitRateLimit"), "preflight/transfer must be rate limited");
});

test("hub wiring: models, relay resolver, server attach + scheduler + node-delete survival", () => {
  const models = fs.readFileSync(path.join(__dirname, "..", "src", "models.js"), "utf8");
  assert.ok(models.includes("DbRegistrySchema") && models.includes("DbSwitchScheduleSchema"));
  assert.ok(models.includes("unique: true") && models.includes("{ ownerId: 1, name: 1 }"));
  const relay = fs.readFileSync(path.join(__dirname, "..", "src", "relay.js"), "utf8");
  assert.ok(relay.includes("setDbRegistryResolver") && relay.includes("dbRegistryResolver(ownerId, nodeId, db)"));
  const server = fs.readFileSync(path.join(__dirname, "..", "src", "server.js"), "utf8");
  assert.ok(server.includes("attachDbRegistryRoutes(app"));
  assert.ok(server.includes("initDbRegistryScheduler()"));
  assert.ok(server.includes("stopDbRegistryScheduler()"));
  assert.ok(server.includes("onNodeDeleted(req.user._id, req.nodeDoc.nodeId"));
  assert.ok(!/app\.delete\("\/api\/nodes\/:nodeId"[\s\S]{0,900}ApiToken\.deleteMany/.test(server),
    "node delete must not delete tokens (URL survival)");
});

test("web UI: lazy bundle in dbs tab calls every contract route, no fake controls", () => {
  const index = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
  assert.ok(index.includes('data-rr-tab="dbs" data-lazy-src="/redrelay-db-registry.js"'));
  assert.ok(index.includes('data-rr-tab="dbs" data-lazy-href="/redrelay-db-registry.css"'));
  assert.ok(index.includes('id="rrDbRegistryMount"'));
  const fe = fs.readFileSync(path.join(__dirname, "..", "public", "redrelay-db-registry.js"), "utf8");
  for (const route of ["/api/dbs", "/api/dbs/assign", "/api/dbs/transfer/preflight", "/api/dbs/transfer", "/api/dbs/schedules"]) {
    assert.ok(fe.includes(route), "frontend missing " + route);
  }
  for (const id of ["rrRegCreateBtn", "rrRegAssignBtn", "rrRegPreflightBtn", "rrRegTransferBtn", "rrRegScheduleBtn", "rrRegRangeBtn", "rrRegWhen"]) {
    assert.ok(fe.includes(id), "missing control " + id);
  }
  assert.ok(fe.includes("datetime-local"), "schedule picker required");
  assert.ok(fe.includes("Intl.DateTimeFormat") && fe.includes("RRI18n"), "localized timezone formatter required");
});
