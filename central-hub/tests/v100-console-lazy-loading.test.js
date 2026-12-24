"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const indexHtml = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
const coreJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-core.js"), "utf8");
const loaderJs = fs.readFileSync(path.join(PUBLIC_DIR, "redrelay-loader.js"), "utf8");

function eagerAssets() {
  const css = [...indexHtml.matchAll(/<link rel="stylesheet" href="\/([^"]+)"/g)].map((m) => m[1]);
  const js = [...indexHtml.matchAll(/<script src="\/([^"]+)"/g)].map((m) => m[1]);
  return { css, js };
}

function lazyManifest() {
  const bundles = {};
  const re = /<span data-rr-tab="([^"]+)" data-lazy-(href|src)="\/([^"]+)"><\/span>/g;
  for (const m of indexHtml.matchAll(re)) {
    if (!bundles[m[1]]) bundles[m[1]] = [];
    bundles[m[1]].push({ kind: m[2], file: m[3] });
  }
  return bundles;
}

function sizeOf(file) {
  return fs.statSync(path.join(PUBLIC_DIR, file)).size;
}

test("v100: initial /console eager JS+CSS payload dropped by at least 50%", () => {
  const eager = eagerAssets();
  const bundles = lazyManifest();
  const eagerBytes = [...eager.css, ...eager.js].reduce((sum, f) => sum + sizeOf(f), 0);
  const lazyFiles = [...new Set(Object.values(bundles).flat().map((a) => a.file))];
  const lazyBytes = lazyFiles.reduce((sum, f) => sum + sizeOf(f), 0);
  const totalBytes = eagerBytes + lazyBytes;

  assert.ok(eagerBytes <= 750 * 1024, "eager payload must stay <= 750 KB, got " + eagerBytes);
  assert.ok(lazyBytes >= totalBytes / 2, "at least 50% of console JS/CSS must be lazy, lazy=" + lazyBytes + " total=" + totalBytes);
  assert.ok(eager.js.includes("redrelay-loader.js"), "loader must be eager");
  assert.ok(eager.js.includes("redrelay-core.js") && eager.js.includes("redrelay-v5.js"), "core shell must stay eager");
  assert.ok(eager.js.includes("redrelay-overview.js"), "default Overview tab must stay eager");
  assert.ok(indexHtml.indexOf('src="/redrelay-loader.js"') > indexHtml.indexOf('src="/redrelay-core.js"'), "loader loads after core");
  assert.ok(indexHtml.indexOf('src="/redrelay-loader.js"') < indexHtml.indexOf('src="/redrelay-v5.js"'), "loader loads before v5 wraps switchTab");
});

test("v100: every heavy tab bundle is in the lazy manifest and not fetched eagerly", () => {
  const eager = eagerAssets();
  const bundles = lazyManifest();
  const expected = {
    github: ["redrelay-github.css", "redrelay-github.js"],
    render: ["redrelay-render.css", "redrelay-render.js"],
    logs: ["redrelay-logs.css", "redrelay-logs.js"],
    alerts: ["redrelay-reliability.css", "redrelay-reliability.js"],
    backups: ["redrelay-reliability.css", "redrelay-reliability.js"],
    cli: ["redrelay-cli.css", "redrelay-cli.js"],
    browser: ["redrelay-browser.css", "redrelay-browser.js"],
    dbs: ["redrelay-tokens.css", "redrelay-db-apps.css", "redrelay-tokens.js", "redrelay-db-apps.js"],
    apps: ["redrelay-tokens.css", "redrelay-db-apps.css", "redrelay-tokens.js", "redrelay-db-apps.js"],
    devices: ["redrelay-fleet.css", "redrelay-fleet.js"],
    perf: ["redrelay-perf.css", "redrelay-perf.js"],
    settings: ["redrelay-settings.js"],
    guide: ["redrelay-guide.js", "redrelay-recipes.js"],
    profile: ["redrelay-profile.css", "redrelay-profile.js"],
    support: ["redrelay-support.css", "redrelay-support.js"],
    sponsor: ["redrelay-sponsor.css", "redrelay-qr.js", "redrelay-sponsor.js"]
  };
  for (const [tab, files] of Object.entries(expected)) {
    assert.ok(bundles[tab], "missing lazy bundle: " + tab);
    const declared = bundles[tab].map((a) => a.file);
    for (const file of files) {
      assert.ok(declared.includes(file), tab + " bundle must declare " + file);
      assert.equal(eager.css.includes(file), false, file + " must not be an eager stylesheet");
      assert.equal(eager.js.includes(file), false, file + " must not be an eager script");
      assert.ok(fs.existsSync(path.join(PUBLIC_DIR, file)), "lazy asset must exist: " + file);
      // Legacy string assertions (v37/v42-v55/...) keep passing via data-lazy-*.
      const attr = file.endsWith(".css") ? 'href="/' + file + '"' : 'src="/' + file + '"';
      assert.ok(indexHtml.includes(attr), "index.html must still reference " + attr);
    }
  }
});

test("v100: sequential dependency order preserved (tokens before db-apps, qr before sponsor)", () => {
  const bundles = lazyManifest();
  for (const tab of ["dbs", "apps"]) {
    const files = bundles[tab].map((a) => a.file);
    assert.ok(files.indexOf("redrelay-tokens.js") < files.indexOf("redrelay-db-apps.js"), tab + ": tokens must load before db-apps");
  }
  const sponsorFiles = bundles.sponsor.map((a) => a.file);
  assert.ok(sponsorFiles.indexOf("redrelay-qr.js") < sponsorFiles.indexOf("redrelay-sponsor.js"), "qr must load before sponsor");
  assert.ok(loaderJs.includes("script.async = false"), "loader must preserve script execution order");
  assert.ok(loaderJs.includes("jsAssets.reduce"), "loader must load bundle JS sequentially");
});

test("v100: strict CSP preserved and zero mojibake in touched files", () => {
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(indexHtml), false, "zero inline script tags");
  assert.equal(indexHtml.includes("<script>"), false);
  for (const [name, src] of [["index.html", indexHtml], ["redrelay-core.js", coreJs], ["redrelay-loader.js", loaderJs]]) {
    assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(src), false, name + " must not use native dialogs");
    const mojibake = (src.match(/[\u00e2\u00f0\u00c3]/g) || []).length;
    assert.equal(mojibake, 0, name + " mojibake count must be 0, got " + mojibake);
  }
  assert.equal(/https?:\/\//i.test(loaderJs), false, "loader must not reference external CDNs");
});

test("v100: lazy scripts cannot miss init after DOMContentLoaded", () => {
  const bundles = lazyManifest();
  const lazyJs = [...new Set(Object.values(bundles).flat().filter((a) => a.kind === "src").map((a) => a.file))];
  for (const file of lazyJs) {
    const src = fs.readFileSync(path.join(PUBLIC_DIR, file), "utf8");
    if (src.includes("DOMContentLoaded")) {
      assert.ok(src.includes('document.readyState === "loading"'), file + " must guard DOMContentLoaded with readyState so lazy init still runs");
    }
  }
});

test("v100: core wiring is race-safe and modal-aware", () => {
  assert.ok(coreJs.includes("rrTabSwitchSeq"), "switchTab must carry a sequence token");
  assert.ok(coreJs.includes("switchSeq === rrTabSwitchSeq && state.tab === tab"), "stale tab load must not render over a newer tab");
  assert.ok(coreJs.includes("window.ensureRedRelayTabAssets(tab)"), "switchTab/loadTab must await lazy assets");
  assert.ok(coreJs.includes("RR_MODAL_LAZY_BUNDLES"), "openModal must lazy-load modal bundles");
  assert.ok(loaderJs.includes("inFlightAssets"), "loader must dedupe concurrent asset loads");
  assert.ok(loaderJs.includes("inFlightAssets.delete(url)"), "loader must clear failed assets for retry");
  assert.ok(loaderJs.includes("inFlightBundles.delete(key)"), "loader must clear failed bundles for retry");
  assert.ok(loaderJs.includes("rrSideCoffeeBtn"), "sponsor entry-point stub must exist");
  assert.ok(loaderJs.includes("rrTopContactBtn"), "support entry-point stub must exist");
});

test("v100: loader dedupes, preserves order and retries after failure (fake DOM)", async () => {
  const loadOrder = [];
  const failOnce = new Set(["/redrelay-flaky.js"]);
  const manifestNodes = [
    ["dbs", "data-lazy-src", "/redrelay-tokens.js"],
    ["dbs", "data-lazy-src", "/redrelay-db-apps.js"],
    ["flaky", "data-lazy-src", "/redrelay-flaky.js"]
  ].map(([tab, attr, url]) => ({
    getAttribute: (name) => (name === "data-rr-tab" ? tab : name === attr ? url : null)
  }));

  function fakeEl() {
    return { style: {}, setAttribute() {}, remove() {}, appendChild() {} };
  }
  function appendAndFire(el) {
    const url = el.src || el.href;
    if (!url) return;
    loadOrder.push(url);
    setTimeout(() => {
      if (failOnce.has(url)) {
        failOnce.delete(url);
        el.onerror();
      } else {
        el.onload();
      }
    }, 1);
  }
  const fakeDocument = {
    readyState: "complete",
    querySelectorAll: (sel) => (sel.includes("rrLazyManifest") ? manifestNodes : []),
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => fakeEl(),
    head: { appendChild: appendAndFire },
    body: { appendChild: appendAndFire },
    addEventListener() {}
  };
  const sandbox = { document: fakeDocument, console, setTimeout, Promise, Set, Map };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(loaderJs, sandbox);

  assert.equal(typeof sandbox.ensureRedRelayTabAssets, "function");
  assert.equal(sandbox.isRedRelayTabAssetsLoaded("dbs"), false);

  const [a, b] = await Promise.all([
    sandbox.ensureRedRelayTabAssets("dbs"),
    sandbox.ensureRedRelayTabAssets("dbs")
  ]);
  assert.equal(a, "dbs");
  assert.equal(b, "dbs");
  assert.deepEqual(loadOrder, ["/redrelay-tokens.js", "/redrelay-db-apps.js"], "concurrent calls dedupe and JS order is sequential");
  assert.equal(sandbox.isRedRelayTabAssetsLoaded("dbs"), true);

  await assert.rejects(sandbox.ensureRedRelayTabAssets("flaky"), /Failed to load script/);
  assert.equal(sandbox.isRedRelayTabAssetsLoaded("flaky"), false);
  await sandbox.ensureRedRelayTabAssets("flaky");
  assert.equal(sandbox.isRedRelayTabAssetsLoaded("flaky"), true, "retry after failure must succeed");
});
