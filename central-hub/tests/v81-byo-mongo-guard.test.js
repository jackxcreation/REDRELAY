"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { maskMongoUriHint, resolveSnapshotStorageForOwner } = require("../src/user-storage");
const { getIstClock, getPlatformGuardStatus } = require("../src/platform-guard");

const SRC_DIR = path.join(__dirname, "..", "src");
const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("v8.1 BYO MongoDB Storage & Atlas Auto-Guard: URI masker, safe fallback, wiring & strict CSP", async () => {
  assert.equal(maskMongoUriHint("mongodb+srv://user:supersecret@cluster0.test.mongodb.net/myredrelay"), "mongodb+srv://cluster0.test.mongodb.net/myredrelay");
  assert.equal(maskMongoUriHint("mongodb+srv://user:supersecret@cluster0.test.mongodb.net/myredrelay").includes("supersecret"), false);

  // Unit-test / disconnected DB fallback preserves default NodeSnapshot models
  const resolved = await resolveSnapshotStorageForOwner("non_object_id_mock", { writeOp: true });
  assert.equal(resolved.isByo, false);
  assert.ok(resolved.SnapModel && resolved.ChunkModel && resolved.ManifestModel);

  const clk = getIstClock(new Date("2026-12-21T03:30:00.000Z"));
  assert.equal(clk.dateStr, "2026-12-21");
  assert.equal(clk.hour, 9);

  const st = getPlatformGuardStatus();
  assert.ok(st.atlasQuotaMb >= 64);

  const fo = fs.readFileSync(path.join(SRC_DIR, "failover.js"), "utf8");
  const srv = fs.readFileSync(path.join(SRC_DIR, "server.js"), "utf8");
  const byoUi = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-byo-mongo.js"), "utf8");
  const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");

  assert.ok(fo.includes("resolveSnapshotStorageForOwner(ownerId"), "failover.js must route snapshots through BYO storage resolver");
  assert.ok(srv.includes("attachUserStorageRoutes(app"), "server.js must mount /api/storage/byo-mongo routes");
  assert.ok(srv.includes("initPlatformGuard()"), "server.js must start Atlas Auto-Guard & Daily Digest");
  assert.ok(indexHtml.includes("/redrelay-byo-mongo.js"), "index.html must load redrelay-byo-mongo.js");
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(byoUi), false, "BYO UI must not use native dialogs");
  assert.equal(/on(click|change|input)=/i.test(byoUi), false, "BYO UI must not inject inline event handlers");
});
