"use strict";

const { performance } = require("perf_hooks");
const { Node, ApiToken, SystemConfig, ErrorLog } = require("./models");
const { hmacTokenHash, randomHex, maskSecretHint } = require("./utils/crypto");
const { buildConnectionUri, maskConnectionUri, recordAuditLog, syncDatabaseRecord } = require("./db-logger");
const { sanitizeAllowedIps } = require("./tokens-orchestrator");
const {
  activeNodes, sendToNode, listClientConnections, disconnectMatchingClientConnections,
  pingClientConnection, broadcastNoticeToNodeClients, setNodeIpFirewall, getNodeIpFirewall,
  classifyClientIp, getActiveNodeForOwner
} = require("./relay");

const DB_QUICK_TEMPLATES = {
  ecom_sessions: {
    label: "E-Commerce Sessions & Cart",
    env: "prod",
    color: "#10b981",
    desc: "Isolated customer carts, OTPs & checkout locks",
    keyPrefix: "ecom:",
    role: "readwrite",
    rateLimitPerMin: 3000
  },
  rate_auth: {
    label: "Auth & Rate Limiter",
    env: "prod",
    color: "#ff405e",
    desc: "JWT blacklist, sliding rate buckets & session state",
    keyPrefix: "auth:",
    role: "readwrite",
    rateLimitPerMin: 4500
  },
  ai_cache: {
    label: "AI / LLM Response Cache",
    env: "cache",
    color: "#38bdf8",
    desc: "Low-latency prompt & embedding response caching",
    keyPrefix: "ai:",
    role: "readwrite",
    rateLimitPerMin: 6000
  },
  job_queue: {
    label: "Background Job Queue",
    env: "queue",
    color: "#a78bfa",
    desc: "BullMQ / worker job lists, streams & locks",
    keyPrefix: "job:",
    role: "readwrite",
    rateLimitPerMin: 4000
  },
  analytics_ro: {
    label: "Analytics & Leaderboards",
    env: "stage",
    color: "#f59e0b",
    desc: "Sorted-set leaderboards, counters & dashboards",
    keyPrefix: "stats:",
    role: "readonly",
    rateLimitPerMin: 1800
  }
};

function sanitizeDbEnv(raw) {
  const s = String(raw || "prod").trim().toLowerCase();
  return ["prod", "cache", "session", "queue", "stage", "dev"].includes(s) ? s : "prod";
}

async function rehydrateIpFirewallsOnStartup() {
  const docs = await SystemConfig.find({ scope: "node_ip_firewall", nodeId: { $ne: null } }).lean().catch(() => []);
  for (const d of docs) {
    if (d.nodeId && d.config) setNodeIpFirewall(d.nodeId, d.config);
  }
  return docs.length;
}

function attachDbAppsRoutes(app, deps) {
  const { requireAuth, loadOwnedNode, safeError, getBaseUrl, extractClientIp } = deps;

  // ==================== PART A: ULTRA-FAST LIVE SYNC & ADVANCED DATABASE ROUTES ====================

  // 1. Lightweight Low-Ping Live Sync (zero heavy aggregation — fast delta refresh for DB cards!)
  app.get("/api/nodes/:nodeId/dbs/live-sync", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const t0 = performance.now();
      const n = req.nodeDoc;
      const live = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, req.user._id) : activeNodes.get(n.nodeId);
      const online = Boolean(live && live.ws && live.ws.readyState === 1);
      let redisSummary = (online && live.lastRedis) ? live.lastRedis : (n.lastRedisSummary || null);
      let probeRttMs = null;

      if (online && req.query.probe === "1") {
        const pt0 = performance.now();
        try {
          redisSummary = await sendToNode(n.nodeId, req.user._id, { type: "admin_op", op: "overview" }, 5000);
          probeRttMs = Number((performance.now() - pt0).toFixed(1));
        } catch {}
      }

      const conns = listClientConnections(n.nodeId, req.user._id);
      const appsPerDb = {};
      for (const c of conns) {
        const k = String(c.db || 0);
        appsPerDb[k] = (appsPerDb[k] || 0) + 1;
      }

      const rawDbs = (redisSummary && Array.isArray(redisSummary.dbs))
        ? redisSummary.dbs
        : Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0 }));
      const meta = n.dbMeta || {};
      const totalKeys = rawDbs.reduce((a, d) => a + Number(d.keys || 0), 0);

      res.json({
        ok: true,
        nodeId: n.nodeId,
        online,
        serverTs: new Date().toISOString(),
        syncMs: Number((performance.now() - t0).toFixed(1)),
        probeRttMs,
        usedMemoryHuman: (redisSummary && redisSummary.usedMemoryHuman) || "--",
        maxMemoryHuman: (redisSummary && redisSummary.maxMemoryHuman) || "--",
        opsPerSec: Number((redisSummary && redisSummary.opsPerSec) || 0),
        hitRate: redisSummary && redisSummary.hitRate != null ? redisSummary.hitRate : 100,
        totalKeys,
        activeAppsTotal: conns.length,
        dbs: rawDbs.map((d) => {
          const m = meta[String(d.db)] || {};
          return {
            db: d.db,
            keys: Number(d.keys || 0),
            expires: Number(d.expires || 0),
            apps: appsPerDb[String(d.db)] || 0,
            name: m.name || (d.db === 0 ? "Default Primary" : ("Database #" + d.db)),
            desc: m.desc || "",
            color: m.color || (d.db === 0 ? "#00e599" : "#38bdf8"),
            env: sanitizeDbEnv(m.env || (d.db === 0 ? "prod" : "cache")),
            protected: Boolean(m.protected),
            configured: Boolean(meta[String(d.db)]) || Number(d.keys || 0) > 0 || (appsPerDb[String(d.db)] || 0) > 0 || d.db === 0
          };
        })
      });
    } catch (err) { safeError(res, err, "DB live sync failed"); }
  });

  // 2. Per-DB Exact RTT Probe (PING + DBSIZE + 4-stage latency waterfall)
  app.post("/api/nodes/:nodeId/dbs/:db/ping", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Number(req.params.db);
      if (!Number.isInteger(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
      const t0 = performance.now();
      const [pingOut, sizeOut] = await Promise.all([
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["PING"], role: "readonly", isConsoleCli: true, sourceTag: "DB_PING" }, 5000),
        sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "redis_cmd", db, cmd: ["DBSIZE"], role: "readonly", isConsoleCli: true, sourceTag: "DB_SIZE" }, 5000)
      ]);
      const rttMs = Number((performance.now() - t0).toFixed(1));
      res.json({
        ok: true,
        db,
        pong: String(pingOut.result || "PONG"),
        keys: Number(sizeOut.result || 0),
        rttMs,
        redisMs: pingOut.timings && typeof pingOut.timings.redis_ms === "number" ? pingOut.timings.redis_ms : pingOut.ms,
        timings: pingOut.timings || null,
        ts: new Date().toISOString()
      });
    } catch (err) { safeError(res, err, "DB ping probe failed"); }
  });

  // 3. Toggle Flush-Protection Lock & Environment Tag on Any DB (0-31)
  app.post("/api/nodes/:nodeId/dbs/:db/protect", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Number(req.params.db);
      if (!Number.isInteger(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
      const b = req.body || {};
      const nextMeta = Object.assign({}, req.nodeDoc.dbMeta || {});
      const prev = nextMeta[String(db)] || { name: db === 0 ? "Default Primary" : ("Database #" + db), desc: "", color: "#38bdf8" };
      nextMeta[String(db)] = Object.assign({}, prev, {
        protected: typeof b.protected === "boolean" ? b.protected : !prev.protected,
        env: b.env ? sanitizeDbEnv(b.env) : sanitizeDbEnv(prev.env || "prod"),
        updatedAt: new Date().toISOString()
      });
      await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { dbMeta: nextMeta } });
      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "db_protection_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "DB " + db + " protection=" + nextMeta[String(db)].protected + " env=" + nextMeta[String(db)].env
      });
      res.json({ ok: true, db, meta: nextMeta[String(db)] });
    } catch (err) { safeError(res, err); }
  });

  // 4. 1-Click Quick-Provision DB + Scoped Token (from Templates!)
  app.post("/api/nodes/:nodeId/dbs/:db/quick-provision", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const db = Number(req.params.db);
      if (!Number.isInteger(db) || db < 0 || db > 31) return res.status(400).json({ ok: false, error: "DB must be 0-31" });
      const tplKey = String((req.body && req.body.template) || "ecom_sessions").trim();
      const tpl = DB_QUICK_TEMPLATES[tplKey] || DB_QUICK_TEMPLATES.ecom_sessions;

      const name = String((req.body && req.body.name) || tpl.label).trim().slice(0, 40);
      const nextMeta = Object.assign({}, req.nodeDoc.dbMeta || {});
      nextMeta[String(db)] = {
        name,
        desc: tpl.desc,
        color: tpl.color,
        env: tpl.env,
        protected: tpl.env === "prod",
        updatedAt: new Date().toISOString()
      };
      await Node.updateOne({ nodeId: req.nodeDoc.nodeId, ownerId: req.user._id }, { $set: { dbMeta: nextMeta } });
      syncDatabaseRecord({ ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, dbIndex: db, name, desc: tpl.desc, color: tpl.color });

      const projName = (name.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 26) || ("db" + db)) + "_db" + db;
      const rawToken = "jrt_" + randomHex(20);
      const baseUrl = getBaseUrl(req);
      const connectionUri = buildConnectionUri({ baseUrl, secret: rawToken, db, nodeId: req.nodeDoc.nodeId, app: projName });
      const uriHint = maskConnectionUri(connectionUri);

      const created = await ApiToken.create({
        tokenHash: hmacTokenHash(rawToken),
        tokenPrefix: maskSecretHint(rawToken),
        uriHint,
        defaultDb: db,
        ownerId: req.user._id,
        nodeId: req.nodeDoc.nodeId,
        name: projName,
        allowedDbs: [db],
        role: tpl.role,
        keyPrefix: tpl.keyPrefix,
        rateLimitPerMin: tpl.rateLimitPerMin,
        description: "Quick-provisioned for DB " + db + " (" + name + ")",
        tags: [tpl.env, "db" + db],
        paused: false
      });

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "db_quick_provisioned",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Quick-provisioned DB " + db + " (" + name + ") + scoped token " + projName
      });
      res.json({
        ok: true,
        db,
        meta: nextMeta[String(db)],
        rawToken,
        connectionUri,
        envLine: "REDRELAY_URI=" + connectionUri,
        token: { id: String(created._id), name: created.name, role: created.role, keyPrefix: created.keyPrefix, tokenPrefix: created.tokenPrefix }
      });
    } catch (err) { safeError(res, err, "Quick DB provision failed"); }
  });

  // 5. Cross-DB Clone / Migration (copy up to 100 keys from DB A -> DB B with optional prefix)
  app.post("/api/nodes/:nodeId/dbs/:db/clone", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const fromDb = Number(req.params.db);
      const toDb = Number(req.body && req.body.toDb);
      if (!Number.isInteger(fromDb) || fromDb < 0 || fromDb > 31) return res.status(400).json({ ok: false, error: "Source DB must be 0-31" });
      if (!Number.isInteger(toDb) || toDb < 0 || toDb > 31 || toDb === fromDb) return res.status(400).json({ ok: false, error: "Destination DB must be different (0-31)" });
      const pattern = String((req.body && req.body.pattern) || "*").trim().slice(0, 80) || "*";
      const limit = Math.max(1, Math.min(100, Number((req.body && req.body.limit) || 50)));
      const prefixAdd = String((req.body && req.body.prefixAdd) || "").trim().slice(0, 32);

      const scan = await sendToNode(req.nodeDoc.nodeId, req.user._id, {
        type: "admin_op",
        op: "keys_scan",
        payload: { db: fromDb, pattern, cursor: "0", count: limit, type: "all" }
      }, 12000);
      const keys = (scan.items || []).map((x) => x.key).slice(0, limit);
      let cloned = 0;
      const failed = [];
      for (const k of keys) {
        try {
          const item = await sendToNode(req.nodeDoc.nodeId, req.user._id, { type: "admin_op", op: "key_get", payload: { db: fromDb, key: k } }, 8000);
          await sendToNode(req.nodeDoc.nodeId, req.user._id, {
            type: "admin_op",
            op: "key_set",
            payload: { db: toDb, key: prefixAdd + k, type: item.type, ttl: item.ttl, value: item.value }
          }, 8000);
          cloned++;
        } catch (ce) {
          failed.push({ key: k, error: ce && ce.message ? ce.message : "clone failed" });
        }
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "DB", action: "db_cloned",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Cloned " + cloned + "/" + keys.length + " keys from DB " + fromDb + " -> DB " + toDb
      });
      res.json({ ok: true, fromDb, toDb, matched: keys.length, cloned, failedCount: failed.length, failed });
    } catch (err) { safeError(res, err, "DB clone failed"); }
  });

  // ==================== PART B: CONNECTED APPS, EXACT PING & SECURE IP FIREWALL ====================

  // 6. Connected Apps Command Center Overview (exact received ping, IP trust, firewall rules & recent blocks)
  app.get("/api/nodes/:nodeId/apps/overview", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const n = req.nodeDoc;
      const conns = listClientConnections(n.nodeId, req.user._id);
      const fwDoc = await SystemConfig.findOne({ ownerId: req.user._id, nodeId: n.nodeId, scope: "node_ip_firewall" }).lean().catch(() => null);
      const firewall = (fwDoc && fwDoc.config)
        ? {
          blocklist: Array.isArray(fwDoc.config.blocklist) ? fwDoc.config.blocklist : [],
          allowlist: Array.isArray(fwDoc.config.allowlist) ? fwDoc.config.allowlist : [],
          strictAllowlist: Boolean(fwDoc.config.strictAllowlist)
        }
        : getNodeIpFirewall(n.nodeId);
      setNodeIpFirewall(n.nodeId, firewall);

      const recentBlocks = await ErrorLog.find({
        ownerId: req.user._id,
        nodeId: n.nodeId,
        code: { $in: ["WS_FIREWALL_BLOCKED", "NODE_FIREWALL_BLOCKED", "WS_IP_FORBIDDEN", "IP_NOT_ALLOWLISTED", "WS_DB_FORBIDDEN"] }
      }).sort({ timestamp: -1 }).limit(20).select("source statusCode code message ip path timestamp").lean().catch(() => []);

      const pingVals = conns.map((c) => c.wsPingMs).filter((v) => typeof v === "number");
      const avgWsPingMs = pingVals.length ? Number((pingVals.reduce((a, b) => a + b, 0) / pingVals.length).toFixed(1)) : null;
      const totalReqs = conns.reduce((a, c) => a + Number(c.reqCount || 0), 0);
      const totalBytes = conns.reduce((a, c) => a + Number(c.bytesIn || 0) + Number(c.bytesOut || 0), 0);
      const uniqueIps = Array.from(new Set(conns.map((c) => c.ip).filter(Boolean)));

      res.json({
        ok: true,
        nodeId: n.nodeId,
        nodeName: n.nodeName,
        callerIp: extractClientIp(req),
        callerIpClass: classifyClientIp(extractClientIp(req)),
        templates: DB_QUICK_TEMPLATES,
        connections: conns,
        firewall,
        recentBlocks,
        stats: {
          connectedCount: conns.length,
          uniqueIpCount: uniqueIps.length,
          avgWsPingMs,
          totalReqs,
          totalBytes,
          blocklistCount: firewall.blocklist.length,
          allowlistCount: firewall.allowlist.length,
          recentBlockCount: recentBlocks.length
        }
      });
    } catch (err) { safeError(res, err, "Failed to load Connected Apps overview"); }
  });

  // 7. Instant Exact WS Ping Probe to Single Connected App
  app.post("/api/nodes/:nodeId/apps/:connId/ping", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const out = await pingClientConnection(req.params.connId, req.user._id, 3500);
      res.json({ ok: true, ping: out });
    } catch (err) { safeError(res, err, "App ping failed"); }
  });

  // 8. Ping ALL Connected Apps in Parallel (returns exact RTT per socket)
  app.post("/api/nodes/:nodeId/apps/ping-all", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const conns = listClientConnections(req.nodeDoc.nodeId, req.user._id);
      const results = await Promise.all(conns.map(async (c) => {
        try {
          const p = await pingClientConnection(c.connId, req.user._id, 3000);
          return { connId: c.connId, app: c.app, ok: true, ms: p.ms };
        } catch (e) {
          return { connId: c.connId, app: c.app, ok: false, error: e && e.message ? e.message : "timeout" };
        }
      }));
      res.json({ ok: true, count: results.length, succeeded: results.filter((x) => x.ok).length, results });
    } catch (err) { safeError(res, err); }
  });

  // 9. Update Secure Per-Node IP Firewall (Blocklist, Allowlist, Strict Mode + Instant Kick!)
  app.post("/api/nodes/:nodeId/apps/ip-firewall", requireAuth, loadOwnedNode, async (req, res) => {
    try {
      const b = req.body || {};
      const curFw = getNodeIpFirewall(req.nodeDoc.nodeId);
      let nextBlock = curFw.blocklist.slice();
      let nextAllow = curFw.allowlist.slice();
      let strictAllowlist = curFw.strictAllowlist;

      if (b.action === "block_ip") {
        const added = sanitizeAllowedIps([b.ip]);
        nextBlock = Array.from(new Set([...nextBlock, ...added])).slice(0, 50);
      } else if (b.action === "unblock_ip") {
        nextBlock = nextBlock.filter((x) => x !== String(b.ip || "").trim());
      } else if (b.action === "allow_ip") {
        const added = sanitizeAllowedIps([b.ip]);
        nextAllow = Array.from(new Set([...nextAllow, ...added])).slice(0, 50);
      } else if (b.action === "unallow_ip") {
        nextAllow = nextAllow.filter((x) => x !== String(b.ip || "").trim());
      } else {
        if (b.blocklist !== undefined) nextBlock = sanitizeAllowedIps(b.blocklist);
        if (b.allowlist !== undefined) nextAllow = sanitizeAllowedIps(b.allowlist);
        if (typeof b.strictAllowlist === "boolean") strictAllowlist = b.strictAllowlist;
      }

      const nextFw = { blocklist: nextBlock, allowlist: nextAllow, strictAllowlist };
      setNodeIpFirewall(req.nodeDoc.nodeId, nextFw);
      await SystemConfig.findOneAndUpdate(
        { ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, scope: "node_ip_firewall" },
        { $set: { config: nextFw, updatedBy: req.user.username } },
        { upsert: true, returnDocument: "after" }
      );

      let kicked = 0;
      if (b.kickBlocked !== false && (b.action === "block_ip" || nextBlock.length)) {
        kicked = disconnectMatchingClientConnections(
          req.nodeDoc.nodeId,
          req.user._id,
          (m) => nextBlock.includes(String(m.ip || "").replace(/^::ffff:/i, "")),
          "Blocked by Node IP Firewall"
        );
      }

      recordAuditLog({
        ownerId: req.user._id, nodeId: req.nodeDoc.nodeId, category: "CONFIG", action: "ip_firewall_updated",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated Node IP Firewall (blocked=" + nextBlock.length + ", allow=" + nextAllow.length + ", strict=" + strictAllowlist + ", kicked=" + kicked + ")"
      });
      res.json({ ok: true, firewall: nextFw, kicked });
    } catch (err) { safeError(res, err, "IP Firewall update failed"); }
  });

  // 10. Disconnect All (or Filtered) Connected App Sockets
  app.post("/api/nodes/:nodeId/apps/disconnect-all", requireAuth, loadOwnedNode, (req, res) => {
    const b = req.body || {};
    const dbFilter = b.db !== undefined && b.db !== "" ? Number(b.db) : null;
    const ipFilter = typeof b.ip === "string" && b.ip.trim() ? b.ip.trim() : null;
    const closed = disconnectMatchingClientConnections(
      req.nodeDoc.nodeId,
      req.user._id,
      (m) => (dbFilter === null || m.db === dbFilter) && (!ipFilter || m.ip === ipFilter),
      "Disconnected by owner from Apps Studio"
    );
    res.json({ ok: true, closed });
  });

  // 11. Broadcast Live Advisory Notice to Connected SDK Apps
  app.post("/api/nodes/:nodeId/apps/broadcast-notice", requireAuth, loadOwnedNode, (req, res) => {
    const msg = String((req.body && req.body.message) || "").trim().slice(0, 240);
    if (!msg) return res.status(400).json({ ok: false, error: "Notice message required" });
    const sent = broadcastNoticeToNodeClients(req.nodeDoc.nodeId, req.user._id, msg);
    res.json({ ok: true, sent, message: msg });
  });
}

module.exports = {
  DB_QUICK_TEMPLATES,
  sanitizeDbEnv,
  rehydrateIpFirewallsOnStartup,
  attachDbAppsRoutes
};
