(function () {
  "use strict";

  // RedRelay Console lazy asset loader (Round 002).
  // Heavy per-tab CSS/JS is declared in index.html as a hidden manifest:
  //   <span data-rr-tab="github" data-lazy-href="/redrelay-github.css"></span>
  //   <span data-rr-tab="github" data-lazy-src="/redrelay-github.js"></span>
  // The browser fetches zero bytes for those assets on initial /console load.
  // ensureRedRelayTabAssets(tab) loads a bundle on first use: CSS in parallel,
  // JS strictly in manifest order (e.g. tokens before db-apps). Concurrent
  // calls share one in-flight promise per asset URL, and a failed asset is
  // forgotten so the next attempt retries cleanly on flaky networks.

  var manifest = null; // tab/key -> [{ type: "css"|"js", url }]
  var loadedAssets = new Set();
  var inFlightAssets = new Map(); // url -> Promise
  var inFlightBundles = new Map(); // tab/key -> Promise
  var loadingCount = 0;

  function parseManifest() {
    var map = {};
    var nodes = document.querySelectorAll("#rrLazyManifest [data-rr-tab]");
    nodes.forEach(function (node) {
      var key = node.getAttribute("data-rr-tab");
      if (!key) return;
      if (!map[key]) map[key] = [];
      var href = node.getAttribute("data-lazy-href");
      var src = node.getAttribute("data-lazy-src");
      if (href) map[key].push({ type: "css", url: href });
      if (src) map[key].push({ type: "js", url: src });
    });
    return map;
  }

  function getManifest() {
    if (!manifest || !Object.keys(manifest).length) manifest = parseManifest();
    return manifest;
  }

  function assetsFor(key) {
    return getManifest()[key] || [];
  }

  function isRedRelayTabAssetsLoaded(key) {
    var assets = assetsFor(key);
    for (var i = 0; i < assets.length; i++) {
      if (!loadedAssets.has(assets[i].url)) return false;
    }
    return true;
  }

  function loadingEl() {
    var el = document.getElementById("rrLazyLoading");
    if (el) return el;
    el = document.createElement("div");
    el.id = "rrLazyLoading";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9999;padding:8px 14px;border-radius:999px;background:rgba(15,23,42,0.92);color:#e2e8f0;font-size:12.5px;box-shadow:0 8px 24px rgba(0,0,0,0.35);display:none;pointer-events:none;";
    document.body.appendChild(el);
    return el;
  }

  function showLoading(key) {
    loadingCount += 1;
    var el = loadingEl();
    el.textContent = "Loading " + key + " workspace...";
    el.style.display = "block";
  }

  function hideLoading() {
    loadingCount = Math.max(0, loadingCount - 1);
    if (loadingCount > 0) return;
    var el = document.getElementById("rrLazyLoading");
    if (el) el.style.display = "none";
  }

  function loadCss(url) {
    if (loadedAssets.has(url)) return Promise.resolve(url);
    if (document.querySelector('link[rel="stylesheet"][href="' + url + '"]')) {
      loadedAssets.add(url);
      return Promise.resolve(url);
    }
    if (inFlightAssets.has(url)) return inFlightAssets.get(url);
    var promise = new Promise(function (resolve, reject) {
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = url;
      link.onload = function () {
        loadedAssets.add(url);
        inFlightAssets.delete(url);
        resolve(url);
      };
      link.onerror = function () {
        // Forget the failure completely so a later visit retries the fetch.
        inFlightAssets.delete(url);
        link.remove();
        reject(new Error("Failed to load stylesheet " + url));
      };
      document.head.appendChild(link);
    });
    inFlightAssets.set(url, promise);
    return promise;
  }

  function loadJs(url) {
    if (loadedAssets.has(url)) return Promise.resolve(url);
    if (document.querySelector('script[src="' + url + '"]')) {
      loadedAssets.add(url);
      return Promise.resolve(url);
    }
    if (inFlightAssets.has(url)) return inFlightAssets.get(url);
    var promise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = url;
      script.async = false; // preserve execution order for ordered bundles
      script.onload = function () {
        loadedAssets.add(url);
        inFlightAssets.delete(url);
        resolve(url);
      };
      script.onerror = function () {
        inFlightAssets.delete(url);
        script.remove();
        reject(new Error("Failed to load script " + url));
      };
      document.body.appendChild(script);
    });
    inFlightAssets.set(url, promise);
    return promise;
  }

  function ensureRedRelayTabAssets(key) {
    var assets = assetsFor(key);
    if (!assets.length || isRedRelayTabAssetsLoaded(key)) return Promise.resolve(key);
    if (inFlightBundles.has(key)) return inFlightBundles.get(key);

    var cssAssets = assets.filter(function (a) { return a.type === "css"; });
    var jsAssets = assets.filter(function (a) { return a.type === "js"; });

    showLoading(key);
    var promise = Promise.all(cssAssets.map(function (a) { return loadCss(a.url); }))
      .then(function () {
        // Sequential JS: later modules may wrap globals from earlier ones
        // (redrelay-db-apps.js wraps window.loadDbsAndTokens from tokens).
        return jsAssets.reduce(function (chain, asset) {
          return chain.then(function () { return loadJs(asset.url); });
        }, Promise.resolve());
      })
      .then(function () {
        inFlightBundles.delete(key);
        hideLoading();
        return key;
      })
      .catch(function (err) {
        // Clear the bundle entry so retrying the tab re-attempts the load.
        inFlightBundles.delete(key);
        hideLoading();
        throw err;
      });

    inFlightBundles.set(key, promise);
    return promise;
  }

  window.ensureRedRelayTabAssets = ensureRedRelayTabAssets;
  window.isRedRelayTabAssetsLoaded = isRedRelayTabAssetsLoaded;

  // ---------------------------------------------------------------------------
  // Eager entry-point stubs for bundles whose own script injects the button.
  // Without these, lazy-loading would remove the only way to reach them.
  // Both stubs reuse the ids the real modules check before injecting, so the
  // module never creates a duplicate when it eventually loads.
  // ---------------------------------------------------------------------------
  function mountSponsorStub() {
    var sideFoot = document.querySelector("#sidebar .side-foot");
    if (!sideFoot || document.getElementById("rrSideCoffeeBtn")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rrSideCoffeeBtn";
    btn.className = "btn btn-ghost btn-sm";
    btn.title = "Optional tip & creator story";
    btn.textContent = "Buy me a coffee";
    btn.addEventListener("click", function () {
      ensureRedRelayTabAssets("sponsor")
        .then(function () {
          if (typeof window.openSponsorModal === "function") window.openSponsorModal();
        })
        .catch(function () {
          if (typeof window.toast === "function") window.toast("Could not load sponsor panel. Check connection and try again.", true);
        });
    });
    var logoutBtn = document.getElementById("logoutBtn");
    if (logoutBtn && logoutBtn.parentElement === sideFoot) sideFoot.insertBefore(btn, logoutBtn);
    else sideFoot.appendChild(btn);
  }

  function mountSupportStub() {
    var topRight = document.querySelector(".topbar-right");
    if (!topRight || document.getElementById("rrTopContactBtn")) return;
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rrTopContactBtn";
    btn.className = "btn btn-ghost btn-sm";
    btn.title = "1-Click Contact, Bug Report, Collaboration & Support Inbox";
    btn.innerHTML = "<span>Contact</span><span class=\"rr-sup-top-badge hidden\" id=\"rrSupTopBadge\">0</span>";
    btn.addEventListener("click", function () {
      if (typeof window.switchTab === "function") window.switchTab("support");
    });
    var profBtn = document.getElementById("v5ProfileBtn");
    var profWrap = profBtn && profBtn.parentElement;
    if (profWrap && profWrap.parentElement === topRight) topRight.insertBefore(btn, profWrap);
    else topRight.appendChild(btn);
  }

  // A support reply arriving over SSE before the support bundle has loaded
  // should still surface: load the bundle once, then forward the event to
  // the real handler the module registers.
  if (typeof window.onSupportSseEvent !== "function") {
    var supportSseStub = function (type, data) {
      ensureRedRelayTabAssets("support")
        .then(function () {
          if (typeof window.onSupportSseEvent === "function" && window.onSupportSseEvent !== supportSseStub) {
            window.onSupportSseEvent(type, data);
          }
        })
        .catch(function () {});
    };
    window.onSupportSseEvent = supportSseStub;
  }

  function mountStubs() {
    mountSponsorStub();
    mountSupportStub();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountStubs);
  } else {
    mountStubs();
  }
})();
