"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  computeVaultAssetEtag,
  ifNoneMatchMatches,
  loadVaultAsset
} = require("../src/admin-vault-orchestrator");

test("v9.5 vault asset ETag: strong quoted sha256 of exact bytes", () => {
  // sha256("hello") well-known vector.
  assert.equal(
    computeVaultAssetEtag(Buffer.from("hello", "utf8")),
    '"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"'
  );
  assert.notEqual(computeVaultAssetEtag(Buffer.from("hello!")), computeVaultAssetEtag(Buffer.from("hello")));
});

test("v9.5 If-None-Match: exact, weak, list and * match; others do not", () => {
  const etag = computeVaultAssetEtag(Buffer.from("vault-ui"));
  assert.equal(ifNoneMatchMatches(etag, etag), true);
  assert.equal(ifNoneMatchMatches("W/" + etag, etag), true, "weak comparison ignores W/ prefix");
  assert.equal(ifNoneMatchMatches('"deadbeef", ' + etag, etag), true, "list form");
  assert.equal(ifNoneMatchMatches("*", etag), true);
  assert.equal(ifNoneMatchMatches('"deadbeef"', etag), false);
  assert.equal(ifNoneMatchMatches("", etag), false);
  assert.equal(ifNoneMatchMatches(undefined, etag), false);
  assert.equal(ifNoneMatchMatches(etag, ""), false);
});

test("v9.5 loadVaultAsset: in-memory cache hit, mtime invalidation, missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-vault-asset-"));
  try {
    const fp = path.join(dir, "vault-ui.js");
    fs.writeFileSync(fp, "console.log('v1');");
    const first = loadVaultAsset("vault-ui.js", dir);
    assert.equal(first.content.toString("utf8"), "console.log('v1');");
    assert.equal(first.etag, computeVaultAssetEtag(first.content));

    const second = loadVaultAsset("vault-ui.js", dir);
    assert.equal(second, first, "unchanged mtime+size must serve the cached entry object");

    fs.writeFileSync(fp, "console.log('v2-longer');");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(fp, future, future);
    const third = loadVaultAsset("vault-ui.js", dir);
    assert.notEqual(third, first, "changed file must reload");
    assert.equal(third.content.toString("utf8"), "console.log('v2-longer');");
    assert.notEqual(third.etag, first.etag);

    assert.throws(
      () => loadVaultAsset("does-not-exist.js", dir),
      (err) => err && err.code === "ENOENT",
      "missing asset surfaces ENOENT for the route's stealth-404 handler"
    );
    assert.throws(() => loadVaultAsset("../vault-ui.js", dir), /Invalid vault asset name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v9.5 vault asset routes: auth gate first, private revalidate cache, never public", () => {
  const orch = fs.readFileSync(path.join(__dirname, "..", "src", "admin-vault-orchestrator.js"), "utf8");
  assert.match(orch, /app\.get\("\/api\/_sys\/v\/ui\.css", requireAdminVault,/);
  assert.match(orch, /app\.get\("\/api\/_sys\/v\/ui\.js", requireAdminVault,/);
  assert.ok(orch.includes('"private, max-age=0, must-revalidate"'), "assets revalidate privately");
  assert.equal(/Cache-Control",\s*"public/.test(orch), false, "vault assets must never be public-cacheable");
  assert.ok(orch.includes("res.status(304).end()"), "If-None-Match hit answers 304");
  assert.ok(orch.includes("bridgeBoard:"), "overview exposes derived bridgeBoard summary");
});
