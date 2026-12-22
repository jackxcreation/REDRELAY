"use strict";

process.env.SUPER_ADMIN_USERNAMES = "founderx";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const http = require("http");
const zlib = require("zlib");
const {
  IMPERSONATION_TTL_MS,
  validateImpersonationTarget,
  createImpersonationRecord,
  isImpersonationRecordActive,
  storeImpersonation,
  lookupImpersonation,
  removeImpersonation,
  sweepImpersonations,
  isMutationAllowedUnderImpersonation,
  isSensitiveGetUnderImpersonation,
  shapeSnapshotGeneration,
  validateRestoreRequest
} = require("../src/admin-vault-orchestrator");
const { app, shouldGzip, acceptsGzip } = require("../src/server");

const SRC = path.join(__dirname, "..", "src");
const founder = { _id: "founder-id-97", username: "founderx", email: "f@example.com", role: "user" };
const target = { _id: "target-id-97", username: "regularuser", email: "u@example.com", role: "user" };

// ---------- 1. Impersonation target validation ----------
test("v9.7 impersonation: only existing non-admin non-founder non-self targets allowed", () => {
  assert.equal(validateImpersonationTarget(founder, target).ok, true);
  assert.equal(validateImpersonationTarget(founder, null).status, 404);
  assert.equal(validateImpersonationTarget(founder, { ...target, _id: founder._id }).ok, false, "self blocked");
  assert.equal(validateImpersonationTarget(founder, { ...target, suspended: true }).ok, false, "suspended blocked");
  assert.equal(validateImpersonationTarget(founder, { ...target, role: "admin" }).status, 403, "admin role blocked");
  assert.equal(validateImpersonationTarget(founder, { ...target, username: "founderx" }).status, 403, "founder-allowlisted blocked");
  assert.equal(validateImpersonationTarget(null, target).ok, false);
});

// ---------- 2. Impersonation record lifecycle ----------
test("v9.7 impersonation: record is hash-keyed, 15m expiry, one per founder, sweepable", () => {
  const now = 1_700_000_000_000;
  const created = createImpersonationRecord({ founder, target, ip: "1.2.3.4", nowMs: now, rawToken: "raw-token-97-a" });
  assert.equal(created.record.expiresAtMs, now + IMPERSONATION_TTL_MS);
  assert.equal(IMPERSONATION_TTL_MS, 15 * 60 * 1000);
  assert.notEqual(created.tokenHash, "raw-token-97-a", "raw token never stored");
  assert.equal(isImpersonationRecordActive(created.record, now + 1000), true);
  assert.equal(isImpersonationRecordActive(created.record, now + IMPERSONATION_TTL_MS), false, "expired at TTL boundary");

  storeImpersonation(created);
  assert.equal(lookupImpersonation("raw-token-97-a", now + 1000).targetUsername, "regularuser");
  assert.equal(lookupImpersonation("wrong-token", now + 1000), null);
  assert.equal(lookupImpersonation("raw-token-97-a", now + IMPERSONATION_TTL_MS + 1), null, "expired lookup fails and evicts");

  // Starting a second impersonation revokes the founder's first record.
  const first = createImpersonationRecord({ founder, target, nowMs: now, rawToken: "raw-token-97-b" });
  const second = createImpersonationRecord({ founder, target: { ...target, _id: "other-id-97", username: "otheruser" }, nowMs: now, rawToken: "raw-token-97-c" });
  storeImpersonation(first);
  storeImpersonation(second);
  assert.equal(lookupImpersonation("raw-token-97-b", now + 1000), null, "previous record revoked");
  assert.equal(lookupImpersonation("raw-token-97-c", now + 1000).targetUsername, "otheruser");
  assert.equal(removeImpersonation("raw-token-97-c").targetUsername, "otheruser");
  assert.equal(removeImpersonation("raw-token-97-c"), null, "remove is idempotent");
  assert.ok(sweepImpersonations(now + IMPERSONATION_TTL_MS + 1000) >= 0);
});

// ---------- 3. Read-only enforcement helpers ----------
test("v9.7 impersonation: mutations blocked except stop; sensitive GETs blocked", () => {
  for (const m of ["GET", "HEAD", "OPTIONS"]) assert.equal(isMutationAllowedUnderImpersonation(m, "/api/nodes"), true, m);
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal(isMutationAllowedUnderImpersonation(m, "/api/nodes"), false, m);
  assert.equal(isMutationAllowedUnderImpersonation("POST", "/api/auth/logout"), false, "logout blocked until stop");
  assert.equal(isMutationAllowedUnderImpersonation("POST", "/api/_sys/v/impersonate/stop"), true, "stop always allowed");
  assert.equal(isMutationAllowedUnderImpersonation("POST", "/api/_sys/v/impersonate"), false, "no chaining");

  for (const p of [
    "/api/profile/export", "/api/auth/sessions", "/api/admin/sponsor/tips",
    "/api/support/admin/tickets", "/api/auth/github/start", "/api/github/oauth/callback",
    "/api/pair/details/ABC123", "/api/support/tickets/t1/attachments/a1",
    "/api/fleet/export", "/api/overview/export", "/api/nodes/n1/perf/export"
  ]) assert.equal(isSensitiveGetUnderImpersonation(p), true, p + " blocked");
  for (const p of ["/api/auth/me", "/api/nodes", "/api/nodes/n1/tokens", "/api/cloud/key", "/api/cloud/credentials", "/api/storage/byo-mongo", "/api/nodes/n1/stream"]) {
    assert.equal(isSensitiveGetUnderImpersonation(p), false, p + " is hint/metadata-only, allowed");
  }
});

// ---------- 4. Snapshot shaping + restore guard ----------
test("v9.7 snapshots: generation shaping is metadata-only and honest about retention", () => {
  const manifest = {
    generationId: "gen_1", logicalNodeId: "node1", sourceNodeId: "node1", ownerId: "owner1",
    state: "complete_verified_snapshot", databaseCoverage: [0, 1], expectedChunkCount: 3,
    storedChunkCount: 3, totalRecordCount: 10, totalBytes: 2048, aggregateSha256: "abc",
    startedAt: new Date("2026-12-22T00:00:00Z"), completedAt: new Date("2026-12-22T00:01:00Z"),
    encryptedRecords: "MUST_NOT_LEAK"
  };
  const shaped = shapeSnapshotGeneration(manifest, { keyCount: 12, byteSize: 4096, dbCount: 2, dbIndexes: [0, 1] }, "alice", "gen_1");
  assert.equal(shaped.complete, true);
  assert.equal(shaped.isLatestComplete, true);
  assert.equal(shaped.dataRetained, true);
  assert.equal(shaped.keyCount, 12);
  assert.equal(shaped.ownerUsername, "alice");
  assert.equal(JSON.stringify(shaped).includes("MUST_NOT_LEAK"), false);
  assert.equal("encryptedRecords" in shaped, false);

  const pruned = shapeSnapshotGeneration({ ...manifest, generationId: "gen_old" }, null, "alice", "gen_1");
  assert.equal(pruned.dataRetained, false, "older manifest without data is flagged");
  assert.equal(pruned.isLatestComplete, false);
  assert.equal(pruned.keyCount, 10, "falls back to manifest totals");
});

test("v9.7 restore: typed RESTORE confirm is mandatory, defaults are safe", () => {
  assert.equal(validateRestoreRequest({ logicalNodeId: "n1" }).ok, false, "missing confirm");
  assert.equal(validateRestoreRequest({ logicalNodeId: "n1", confirm: "restore" }).ok, false, "case-sensitive");
  assert.equal(validateRestoreRequest({ confirm: "RESTORE" }).ok, false, "missing node");
  const v = validateRestoreRequest({ logicalNodeId: "n1", confirm: "RESTORE" });
  assert.equal(v.ok, true);
  assert.equal(v.targetNodeId, null);
  assert.equal(v.generationId, null, "omitted generation = latest complete");
  assert.equal(v.force, false);
  assert.equal(v.cleanTargetDb, true, "true-restore flushes covered DBs by default");
  assert.equal(validateRestoreRequest({ logicalNodeId: "n1", confirm: "RESTORE", cleanTargetDb: false }).cleanTargetDb, false);
});

// ---------- 5. Gzip decision helper ----------
test("v9.7 gzip: decision matrix (SSE/range/small/encoded/no-transform excluded)", () => {
  const base = { acceptEncoding: "gzip, deflate", method: "GET", statusCode: 200, contentType: "text/html; charset=utf-8", size: 5000 };
  assert.equal(shouldGzip(base), true);
  assert.equal(shouldGzip({ ...base, contentType: "application/json" }), true);
  assert.equal(shouldGzip({ ...base, contentType: "application/javascript" }), true);
  assert.equal(shouldGzip({ ...base, contentType: "text/event-stream" }), false, "SSE never gzipped");
  assert.equal(shouldGzip({ ...base, range: "bytes=0-99" }), false, "range never gzipped");
  assert.equal(shouldGzip({ ...base, size: 1024 }), false, "<=1KB stays identity");
  assert.equal(shouldGzip({ ...base, size: 1025 }), true);
  assert.equal(shouldGzip({ ...base, acceptEncoding: "deflate" }), false);
  assert.equal(shouldGzip({ ...base, acceptEncoding: "gzip;q=0" }), false, "q=0 respected");
  assert.equal(shouldGzip({ ...base, contentEncoding: "br" }), false, "already encoded");
  assert.equal(shouldGzip({ ...base, cacheControl: "no-store, no-transform" }), false);
  assert.equal(shouldGzip({ ...base, contentType: "image/png" }), false);
  assert.equal(shouldGzip({ ...base, statusCode: 304, size: 0 }), false);
  assert.equal(shouldGzip({ ...base, method: "HEAD" }), false);
  assert.equal(acceptsGzip("gzip"), true);
  assert.equal(acceptsGzip(""), false);
});

// ---------- 6. Source wiring: gating, audit, stealth, no data export ----------
test("v9.7 wiring: vault routes gated+audited, guard + me impersonation present", () => {
  const orch = fs.readFileSync(path.join(SRC, "admin-vault-orchestrator.js"), "utf8");
  const server = fs.readFileSync(path.join(SRC, "server.js"), "utf8");
  assert.match(orch, /app\.post\("\/api\/_sys\/v\/impersonate", requireAdminVault/);
  assert.match(orch, /app\.get\("\/api\/_sys\/v\/snapshots", requireAdminVault/);
  assert.match(orch, /app\.post\("\/api\/_sys\/v\/snapshots\/capture", requireAdminVault/);
  assert.match(orch, /app\.post\("\/api\/_sys\/v\/snapshots\/restore", requireAdminVault/);
  for (const action of ["admin_impersonation_started", "admin_impersonation_stopped", "admin_snapshot_captured", "admin_snapshot_restore_started", "admin_snapshot_restored"]) {
    assert.ok(orch.includes(action), action + " audited");
  }
  const backupSection = orch.slice(orch.indexOf("MODULE 11"), orch.indexOf("/api/_sys/v/guard/status"));
  assert.equal(backupSection.includes("encryptedRecords"), false, "backup center never touches encrypted records");
  assert.equal(backupSection.includes("decryptSecret"), false, "no decrypted export path");
  assert.match(server, /IMPERSONATION_READ_ONLY/);
  assert.match(server, /impersonation: impersonating \? req\.impersonation/);
  assert.match(server, /text\/event-stream/);
});

// ---------- 7. Live gzip smoke: static page, small JSON, SSE passthrough ----------
function httpGet(port, reqPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: reqPath, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
}

test("v9.7 gzip smoke: landing gzipped+intact, small JSON identity, SSE untouched", async () => {
  app.get("/__v97_sse", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write("data: " + "x".repeat(4096) + "\n\n");
    res.end();
  });
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const port = srv.address().port;
  try {
    const landing = fs.readFileSync(path.join(__dirname, "..", "public", "landing.html"));
    assert.ok(landing.length > 1024, "landing page is gzip-eligible size");
    const gz = await httpGet(port, "/", { "Accept-Encoding": "gzip" });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.match(String(gz.headers.vary || ""), /accept-encoding/i);
    assert.ok(zlib.gunzipSync(gz.body).equals(landing), "decompressed body byte-identical");
    assert.ok(gz.body.length < landing.length, "actually smaller");

    const identity = await httpGet(port, "/", {});
    assert.equal(identity.headers["content-encoding"], undefined);
    assert.ok(identity.body.equals(landing));

    const ranged = await httpGet(port, "/", { "Accept-Encoding": "gzip", Range: "bytes=0-99" });
    assert.notEqual(ranged.headers["content-encoding"], "gzip", "range response not gzipped");

    const small = await httpGet(port, "/api/public/announcement", { "Accept-Encoding": "gzip" });
    assert.equal(small.headers["content-encoding"], undefined, "small JSON stays identity");

    const sse = await httpGet(port, "/__v97_sse", { "Accept-Encoding": "gzip" });
    assert.equal(sse.headers["content-encoding"], undefined, "SSE never gzipped");
    assert.match(sse.body.toString("utf8"), /^data: x{4096}/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
