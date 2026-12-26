"use strict";
/*
 * RedRelay Prometheus metrics (secure, RAM-light, new-file module)
 * ----------------------------------------------------------------
 * Mount (only hook needed in src/server.js, right after `app.use(ddosShieldMiddleware);`):
 *   const { attachMetricsRoutes } = require("./metrics");
 *   attachMetricsRoutes(app, { requireAuth, isSponsorAdminUser, renderPrometheusMetrics });
 * (requireAuth / isSponsorAdminUser are function declarations in server.js,
 *  so they are hoisted and safe to pass at that point. Mounting early makes
 *  this /metrics win over the older founder-only route further down, which
 *  stays untouched as a fallback if this mount is ever removed.)
 *
 * Env:
 *   METRICS_TOKEN   Founder token. If unset, founder /metrics is DISABLED
 *                   (fail closed). Set a long random value on Render.
 *   METRICS_MIN_INTERVAL_MS  Optional per-token scrape floor (default 5000).
 *
 * Prometheus scrape_config example:
 *   scrape_configs:
 *     - job_name: redrelay-hub
 *       metrics_path: /metrics
 *       scheme: https
 *       authorization:
 *         type: Bearer
 *         credentials: <METRICS_TOKEN or approved user token>
 *       static_configs:
 *         - targets: ["redrelay.onrender.com"]
 * Grafana: add that Prometheus as a data source; p50/p95/p99 via
 *   histogram_quantile(0.95, rate(redrelay_http_request_duration_seconds_bucket[5m]))
 *
 * Access flow:
 *   POST /api/metrics/request   logged-in user asks for metrics access
 *   GET  /api/metrics/requests  founder lists pending/approved
 *   POST /api/metrics/approve   founder { userId } -> token returned ONCE
 *   POST /api/metrics/revoke    founder { userId } or owner {} -> instant off
 *   GET  /api/metrics/status    logged-in user sees own status
 *   GET  /metrics               Bearer founder token = whole hub;
 *                               Bearer user token = ONLY that user's numbers
 * Tokens are stored only as SHA-256 hashes in Mongo (own collection,
 * no existing model touched). RAM: fixed-size counters/histograms only,
 * per-user aggregates capped (overflow bucket), no per-request storage.
 */
const crypto = require("crypto");
const express = require("express");
const mongoose = require("mongoose");
// Mounted before the hub JSON parser, so parse our own small bodies.
const jsonBody = express.json({ limit: "16kb" });

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const MAX_USERS_TRACKED = 200;
const startedAt = Date.now();

function newAgg() {
  return {
    requests: new Map(), // "METHOD|routeClass|statusClass" -> count
    buckets: new Array(BUCKETS.length + 1).fill(0),
    durationSum: 0,
    durationCount: 0
  };
}
const globalAgg = newAgg();
const perUserAgg = new Map(); // userId -> agg (capped)
const extra = { failovers: 0, reconnects: 0, commands: new Map(), nodesOnline: null, wssConnections: null };

function aggFor(userId) {
  if (!userId) return null;
  let a = perUserAgg.get(userId);
  if (a) return a;
  if (perUserAgg.size >= MAX_USERS_TRACKED) {
    a = perUserAgg.get("__overflow__") || newAgg();
    perUserAgg.set("__overflow__", a);
    return a;
  }
  a = newAgg();
  perUserAgg.set(userId, a);
  return a;
}

function record(agg, method, routeClass, status, seconds) {
  const key = method + "|" + routeClass + "|" + Math.floor(status / 100) + "xx";
  agg.requests.set(key, (agg.requests.get(key) || 0) + 1);
  for (let i = 0; i < BUCKETS.length; i++) if (seconds <= BUCKETS[i]) agg.buckets[i]++;
  agg.buckets[BUCKETS.length]++;
  agg.durationSum += seconds;
  agg.durationCount++;
}

// Exported hooks for future deep wiring (not required for basic use).
function recordCommand(cmd, ms, ok, userId) {
  const key = String(cmd || "UNKNOWN").toUpperCase().slice(0, 32) + "|" + (ok ? "ok" : "error");
  extra.commands.set(key, (extra.commands.get(key) || 0) + 1);
  const a = aggFor(userId ? String(userId) : null);
  if (a) record(a, "CMD", "gateway", ok ? 200 : 500, Math.max(0, Number(ms) || 0) / 1000);
}
function recordFailover() { extra.failovers++; }
function recordReconnect() { extra.reconnects++; }
function setNodesOnline(n) { extra.nodesOnline = Number(n); }
function setWssConnections(n) { extra.wssConnections = Number(n); }

function routeClass(path) {
  if (path === "/metrics") return "metrics";
  if (path.startsWith("/api/metrics")) return "metrics_api";
  if (path.startsWith("/api/auth")) return "auth";
  if (path.startsWith("/api/")) return "api";
  if (path.startsWith("/v1/") || path.startsWith("/gateway")) return "gateway";
  return "web";
}

function esc(v) { return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n"); }

function renderAgg(lines, agg, scopeLabel) {
  lines.push("# HELP redrelay_http_requests_total HTTP requests by method, route class and status class");
  lines.push("# TYPE redrelay_http_requests_total counter");
  for (const [key, count] of agg.requests.entries()) {
    const [method, rc, sc] = key.split("|");
    lines.push('redrelay_http_requests_total{scope="' + scopeLabel + '",method="' + esc(method) + '",route="' + esc(rc) + '",status="' + esc(sc) + '"} ' + count);
  }
  lines.push("# HELP redrelay_http_request_duration_seconds HTTP request latency");
  lines.push("# TYPE redrelay_http_request_duration_seconds histogram");
  for (let i = 0; i < BUCKETS.length; i++) {
    lines.push('redrelay_http_request_duration_seconds_bucket{scope="' + scopeLabel + '",le="' + BUCKETS[i] + '"} ' + agg.buckets[i]);
  }
  lines.push('redrelay_http_request_duration_seconds_bucket{scope="' + scopeLabel + '",le="+Inf"} ' + agg.buckets[BUCKETS.length]);
  lines.push('redrelay_http_request_duration_seconds_sum{scope="' + scopeLabel + '"} ' + agg.durationSum.toFixed(6));
  lines.push('redrelay_http_request_duration_seconds_count{scope="' + scopeLabel + '"} ' + agg.durationCount);
}

function sha256(s) { return crypto.createHash("sha256").update(String(s)).digest("hex"); }
function safeEqual(a, b) {
  const ba = Buffer.from(sha256(a)), bb = Buffer.from(sha256(b));
  return crypto.timingSafeEqual(ba, bb);
}

let MetricsAccess = null;
function model() {
  if (MetricsAccess) return MetricsAccess;
  if (mongoose.models.MetricsAccess) { MetricsAccess = mongoose.models.MetricsAccess; return MetricsAccess; }
  const schema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, unique: true, index: true },
    username: { type: String, default: "" },
    status: { type: String, enum: ["pending", "approved", "revoked"], default: "pending", index: true },
    tokenHash: { type: String, default: "", index: true },
    requestedAt: { type: Date, default: Date.now },
    approvedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    lastScrapeAt: { type: Date, default: null }
  }, { timestamps: true });
  MetricsAccess = mongoose.model("MetricsAccess", schema);
  return MetricsAccess;
}

function attachMetricsRoutes(app, deps) {
  const requireAuth = deps.requireAuth;
  const isFounder = deps.isSponsorAdminUser || (() => false);
  const renderHubMetrics = deps.renderPrometheusMetrics || null;
  const minInterval = Math.max(1000, Number(process.env.METRICS_MIN_INTERVAL_MS || 5000));
  const lastScrape = new Map(); // tokenHash -> ts (bounded below)

  // Timing middleware: counts everything, attributes to req.user when the
  // downstream auth middleware has set it by response-finish time.
  app.use((req, res, next) => {
    const t0 = process.hrtime.bigint();
    res.on("finish", () => {
      try {
        const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
        const rc = routeClass(req.path || "/");
        record(globalAgg, req.method, rc, res.statusCode, seconds);
        const uid = req.user && req.user._id ? String(req.user._id) : null;
        const a = aggFor(uid);
        if (a) record(a, req.method, rc, res.statusCode, seconds);
      } catch (_) { /* metrics must never break requests */ }
    });
    next();
  });

  function founderOnly(req, res, next) {
    if (!req.user || !isFounder(req.user)) return res.status(403).json({ ok: false, error: "Founder only" });
    next();
  }

  app.post("/api/metrics/request", jsonBody, requireAuth, async (req, res) => {
    try {
      const M = model();
      const existing = await M.findOne({ userId: req.user._id }).lean();
      if (existing && existing.status === "approved") return res.json({ ok: true, status: "approved" });
      if (existing && existing.status === "pending") return res.json({ ok: true, status: "pending" });
      await M.updateOne(
        { userId: req.user._id },
        { $set: { username: req.user.username || "", status: "pending", tokenHash: "", requestedAt: new Date(), revokedAt: null } },
        { upsert: true }
      );
      res.json({ ok: true, status: "pending" });
    } catch (_) { res.status(500).json({ ok: false, error: "Metrics request failed" }); }
  });

  app.get("/api/metrics/status", requireAuth, async (req, res) => {
    try {
      const doc = await model().findOne({ userId: req.user._id }).lean();
      res.json({ ok: true, status: doc ? doc.status : "none", approvedAt: doc ? doc.approvedAt : null });
    } catch (_) { res.status(500).json({ ok: false, error: "Metrics status failed" }); }
  });

  app.get("/api/metrics/requests", requireAuth, founderOnly, async (req, res) => {
    try {
      const list = await model().find({}).sort({ requestedAt: -1 }).limit(200).lean();
      res.json({ ok: true, requests: list.map((d) => ({
        userId: String(d.userId), username: d.username, status: d.status,
        requestedAt: d.requestedAt, approvedAt: d.approvedAt, lastScrapeAt: d.lastScrapeAt
      })) });
    } catch (_) { res.status(500).json({ ok: false, error: "Metrics list failed" }); }
  });

  app.post("/api/metrics/approve", jsonBody, requireAuth, founderOnly, async (req, res) => {
    try {
      const userId = String((req.body && req.body.userId) || "");
      if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ ok: false, error: "userId required" });
      const token = "rrm_" + crypto.randomBytes(32).toString("hex");
      const doc = await model().findOneAndUpdate(
        { userId },
        { $set: { status: "approved", tokenHash: sha256(token), approvedAt: new Date(), revokedAt: null } },
        { new: true }
      ).lean();
      if (!doc) return res.status(404).json({ ok: false, error: "No metrics request for this user" });
      // Token shown ONCE; only its hash is stored.
      res.json({ ok: true, userId, username: doc.username, token, note: "Save this token now; it will not be shown again." });
    } catch (_) { res.status(500).json({ ok: false, error: "Metrics approve failed" }); }
  });

  app.post("/api/metrics/revoke", jsonBody, requireAuth, async (req, res) => {
    try {
      const target = String((req.body && req.body.userId) || req.user._id);
      if (target !== String(req.user._id) && !isFounder(req.user)) {
        return res.status(403).json({ ok: false, error: "Founder only" });
      }
      await model().updateOne({ userId: target }, { $set: { status: "revoked", tokenHash: "", revokedAt: new Date() } });
      res.json({ ok: true, status: "revoked" });
    } catch (_) { res.status(500).json({ ok: false, error: "Metrics revoke failed" }); }
  });

  app.get("/metrics", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const auth = String(req.headers.authorization || "");
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!provided || provided.length > 256) return res.status(401).type("text/plain").send("Unauthorized\n");

    const founderToken = String(process.env.METRICS_TOKEN || "").trim();
    const isFounderScrape = Boolean(founderToken) && safeEqual(provided, founderToken);

    let userDoc = null;
    if (!isFounderScrape) {
      try {
        userDoc = await model().findOne({ tokenHash: sha256(provided), status: "approved" }).lean();
      } catch (_) { userDoc = null; }
      if (!userDoc) return res.status(401).type("text/plain").send("Unauthorized\n");
    }

    // Cheap scrape rate floor per token.
    const key = sha256(provided);
    const now = Date.now();
    if (now - (lastScrape.get(key) || 0) < minInterval) {
      return res.status(429).type("text/plain").send("Too many scrapes\n");
    }
    if (lastScrape.size > 500) lastScrape.clear();
    lastScrape.set(key, now);

    const lines = [];
    if (isFounderScrape) {
      renderAgg(lines, globalAgg, "hub");
      lines.push("# HELP redrelay_hub_uptime_seconds Hub process uptime");
      lines.push("# TYPE redrelay_hub_uptime_seconds gauge");
      lines.push("redrelay_hub_uptime_seconds " + Math.floor((Date.now() - startedAt) / 1000));
      const mem = process.memoryUsage();
      lines.push("# HELP redrelay_hub_process_resident_memory_bytes Hub RSS memory");
      lines.push("# TYPE redrelay_hub_process_resident_memory_bytes gauge");
      lines.push("redrelay_hub_process_resident_memory_bytes " + mem.rss);
      lines.push("# HELP redrelay_failover_events_total Failover events recorded via metrics hook");
      lines.push("# TYPE redrelay_failover_events_total counter");
      lines.push("redrelay_failover_events_total " + extra.failovers);
      lines.push("# HELP redrelay_node_reconnects_total Node reconnects recorded via metrics hook");
      lines.push("# TYPE redrelay_node_reconnects_total counter");
      lines.push("redrelay_node_reconnects_total " + extra.reconnects);
      if (extra.nodesOnline !== null) lines.push("redrelay_nodes_online " + extra.nodesOnline);
      if (extra.wssConnections !== null) lines.push("redrelay_wss_connections " + extra.wssConnections);
      if (extra.commands.size) {
        lines.push("# HELP redrelay_commands_total Redis commands recorded via metrics hook");
        lines.push("# TYPE redrelay_commands_total counter");
        for (const [k, v] of extra.commands.entries()) {
          const [cmd, result] = k.split("|");
          lines.push('redrelay_commands_total{command="' + esc(cmd) + '",result="' + esc(result) + '"} ' + v);
        }
      }
      // Existing relay metrics (online nodes, client connections, per-node
      // requests/errors/latency p50/p95/p99) — reused, not duplicated.
      if (renderHubMetrics) {
        try { lines.push(String(renderHubMetrics()).trim()); } catch (_) { /* keep page valid */ }
      }
    } else {
      // User token: ONLY this user's aggregate. No hub totals, no other users.
      const agg = perUserAgg.get(String(userDoc.userId)) || newAgg();
      renderAgg(lines, agg, "user");
      model().updateOne({ _id: userDoc._id }, { $set: { lastScrapeAt: new Date() } }).catch(() => {});
    }
    res.status(200).type("text/plain; version=0.0.4; charset=utf-8").send(lines.join("\n") + "\n");
  });
}

module.exports = { attachMetricsRoutes, recordCommand, recordFailover, recordReconnect, setNodesOnline, setWssConnections };
