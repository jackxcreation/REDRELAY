(function () {
  "use strict";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? ""));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");
  const fmtUptime = (s) => (typeof window.fmtUptime === "function" ? window.fmtUptime(s) : String(s || 0) + "s");

  // Crisp Inline SVG Icon Library (Zero Emoji Clutter, Strict CSP)
  const IC = {
    db: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    bolt: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    shield: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    lock: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    unlock: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
    key: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>',
    copy: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    sync: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    plug: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
    radar: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>',
    ban: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>',
    left: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg>',
    right: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg>'
  };

  // Global Tactile Liquid Ripple Wave on Button Clicks inside DB & Apps Studios
  document.addEventListener("pointerdown", (e) => {
    const btn = e.target.closest("#rrDbProEnhancer .btn, #rrDbProEnhancer .rr-hm-cell, #rrDbProEnhancer .rr-db-tpl-btn, #rrAppsProRoot .btn");
    if (!btn) return;
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    btn.classList.add("rr-ripple-host");
    const r = btn.getBoundingClientRect();
    const size = Math.max(r.width, r.height);
    const wave = document.createElement("span");
    wave.className = "rr-ripple-wave";
    wave.style.width = size + "px";
    wave.style.height = size + "px";
    wave.style.left = (e.clientX - r.left - size / 2) + "px";
    wave.style.top = (e.clientY - r.top - size / 2) + "px";
    btn.appendChild(wave);
    setTimeout(() => { try { wave.remove(); } catch {} }, 540);
  });

  // Cryptographic Scramble-to-Reveal Animation for Newly Provisioned Tokens!
  function openAnimatedTokenReveal(rawToken, uri, envLine, title) {
    const old = document.getElementById("rrAnimTokModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrAnimTokModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>' + IC.key + " " + esc(title || "Scoped Token Provisioned (Shown Once)") + '</h3><button type="button" class="btn btn-ghost btn-sm" id="rrAtClose">✕</button></div>' +
        '<div class="alert alert-ok">Cryptographically generated with CSPRNG &amp; HMAC-SHA256 hashed in MongoDB. Copy this single <code>.env</code> line now!</div>' +
        '<div class="field"><label>1-Line .env Connection URI</label><div class="rr-tok-reveal-glow" id="rrAtEnvBox"></div></div>' +
        '<div class="flex gap-8 wrap mt-10"><button type="button" class="btn" style="flex:2;" id="rrAtCopyEnv">' + IC.copy + ' Copy .env Line</button><button type="button" class="btn btn-cyan" style="flex:1;" id="rrAtCopyTok">Copy Raw jrt_</button></div>' +
      "</div>";
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
    m.querySelector("#rrAtClose").addEventListener("click", () => m.remove());
    m.querySelector("#rrAtCopyEnv").addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(envLine); });
    m.querySelector("#rrAtCopyTok").addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(rawToken); });

    // Smooth hex-scramble decrypt effect over 420ms
    const box = m.querySelector("#rrAtEnvBox");
    const chars = "abcdef0123456789_";
    const target = String(envLine || ("REDRELAY_URI=" + uri));
    let step = 0;
    const steps = 12;
    const tmr = setInterval(() => {
      step++;
      const revealLen = Math.floor((step / steps) * target.length);
      let out = target.slice(0, revealLen);
      for (let i = revealLen; i < Math.min(target.length, revealLen + 18); i++) {
        out += chars[(i * 7 + step * 3) % chars.length];
      }
      box.textContent = step >= steps ? target : out;
      if (step >= steps) clearInterval(tmr);
    }, 32);
  }

  // ============================================================================
  // PART 1: ADVANCED DATABASES STUDIO ENHANCER (Injects inside [data-tok-pane="databases"])
  // ============================================================================
  let dbLiveCache = null;
  let focusDbIndex = 0;
  let swipeDir = "left";
  let dbViewMode = "swipe"; // swipe | grid
  let dbSyncSec = 5;
  let dbSyncTimer = null;
  let dbPingMap = {}; // dbIndex -> { rttMs, redisMs, ts }
  let touchStartX = null;

  function ensureDbProEnhancer() {
    const pane = document.querySelector('#tab-dbs [data-tok-pane="databases"]');
    if (!pane || document.getElementById("rrDbProEnhancer")) return Boolean(pane);

    const wrap = document.createElement("div");
    wrap.id = "rrDbProEnhancer";
    wrap.innerHTML =
      // Live Low-Ping Sync Control Strip
      '<div class="rr-db-pro-bar">' +
        '<div class="flex items-center gap-8 wrap">' +
          '<span class="rr-live-sync-pill"><i></i><span id="rrDbLiveTxt">LIVE SYNC READY</span></span>' +
          '<span class="badge b-cyan mono" id="rrDbSyncRttBadge">Sync: --ms</span>' +
          '<span class="badge b-purple mono" id="rrDbOpsBadge">-- ops/s · --</span>' +
        "</div>" +
        '<div class="flex items-center gap-6 wrap">' +
          '<div class="chips" id="rrDbViewChips">' +
            '<button type="button" class="chip active" data-db-view="swipe">Swipe Deck</button>' +
            '<button type="button" class="chip" data-db-view="grid">Full Grid</button>' +
          "</div>" +
          '<select id="rrDbSyncIntSel" style="width:124px;min-height:32px;font-size:11.5px;" aria-label="Live DB Sync Interval"><option value="0">Sync: Manual</option><option value="3">Live: 3s</option><option value="5" selected>Live: 5s</option><option value="10">Live: 10s</option></select>' +
          '<button type="button" class="btn btn-cyan btn-xs" id="rrDbSyncNowBtn">' + IC.sync + " Live Probe</button>" +
        "</div>" +
      "</div>" +

      // 32-Slot Interactive Heatmap Matrix
      '<div class="rr-db-heatmap-card">' +
        '<div class="flex justify-between items-center wrap gap-6">' +
          '<span class="card-title" style="margin:0;">' + IC.db + ' 32-Database Keyspace Heatmap (Click any slot to swipe)</span>' +
          '<span class="mono text-xs muted" id="rrDbHmSummary">DB 0–31 · 0 total keys</span>' +
        "</div>" +
        '<div class="rr-db-heatmap" id="rrDbHeatmapGrid"></div>' +
      "</div>" +

      // Quick-Provision Templates Strip
      '<div class="rr-db-tpl-strip">' +
        '<button type="button" class="rr-db-tpl-btn" data-db-tpl="ecom_sessions"><strong>' + IC.bolt + ' E-Com Sessions</strong><span>DB + ecom: jrt_</span></button>' +
        '<button type="button" class="rr-db-tpl-btn" data-db-tpl="rate_auth"><strong>' + IC.shield + ' Auth &amp; Rate</strong><span>DB + auth: jrt_</span></button>' +
        '<button type="button" class="rr-db-tpl-btn" data-db-tpl="ai_cache"><strong>' + IC.radar + ' AI / LLM Cache</strong><span>DB + ai: 6k/m</span></button>' +
        '<button type="button" class="rr-db-tpl-btn" data-db-tpl="job_queue"><strong>' + IC.db + ' Worker Queue</strong><span>DB + job: jrt_</span></button>' +
        '<button type="button" class="rr-db-tpl-btn" data-db-tpl="analytics_ro"><strong>' + IC.key + ' Analytics RO</strong><span>DB + ReadOnly</span></button>' +
      "</div>" +

      // Animated DB Swipe Deck Stage
      '<div class="rr-db-swipe-stage" id="rrDbSwipeStage">' +
        '<div class="rr-db-swipe-nav">' +
          '<button type="button" class="btn btn-ghost btn-xs" id="rrDbSwipePrev">' + IC.left + " Prev DB</button>" +
          '<span class="mono text-xs muted" id="rrDbSwipePos">DB 0 / 31 — Swipe or click heatmap</span>' +
          '<button type="button" class="btn btn-ghost btn-xs" id="rrDbSwipeNext">Next DB ' + IC.right + "</button>" +
        "</div>" +
        '<div id="rrDbSwipeHost"></div>' +
      "</div>";

    pane.insertBefore(wrap, pane.firstChild);
    bindDbProEvents(wrap);
    startDbLiveSyncTimer();
    return true;
  }

  function renderDbHeatmapAndDeck() {
    if (!dbLiveCache) return;
    const dbs = dbLiveCache.dbs || [];
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTxt("rrDbLiveTxt", dbLiveCache.online ? ("LIVE SYNC · " + new Date(dbLiveCache.serverTs).toLocaleTimeString()) : "NODE OFFLINE (CACHED)");
    setTxt("rrDbSyncRttBadge", "Sync: " + (dbLiveCache.probeRttMs != null ? dbLiveCache.probeRttMs : dbLiveCache.syncMs) + "ms");
    setTxt("rrDbOpsBadge", (dbLiveCache.opsPerSec || 0) + " ops/s · " + (dbLiveCache.usedMemoryHuman || "--"));
    setTxt("rrDbHmSummary", "DB 0–31 · " + Number(dbLiveCache.totalKeys || 0).toLocaleString() + " keys · " + (dbLiveCache.activeAppsTotal || 0) + " live apps");

    const hm = document.getElementById("rrDbHeatmapGrid");
    if (hm) {
      hm.innerHTML = dbs.map((d) => {
        const cls = "rr-hm-cell" + (d.keys > 0 ? " has-keys" : d.configured ? " is-cfg" : "") + (d.db === focusDbIndex ? " is-focus" : "");
        return '<button type="button" class="' + cls + '" data-hm-db="' + d.db + '" title="DB ' + d.db + " — " + esc(d.name) + " (" + d.keys + ' keys)">' +
          "D" + d.db + "<small>" + (d.keys > 999 ? (Math.floor(d.keys / 1000) + "k") : d.keys) + "</small></button>";
      }).join("");
    }

    const stage = document.getElementById("rrDbSwipeStage");
    if (stage) stage.classList.toggle("hidden", dbViewMode !== "swipe");
    if (dbViewMode !== "swipe") return;

    const cur = dbs.find((x) => x.db === focusDbIndex) || dbs[0];
    if (!cur) return;
    setTxt("rrDbSwipePos", "DB " + cur.db + " / 31 · " + cur.name + " (" + String(cur.env || "prod").toUpperCase() + ")");

    const pingInfo = dbPingMap[cur.db] || null;
    const sharePct = dbLiveCache.totalKeys > 0 ? Math.round((cur.keys / dbLiveCache.totalKeys) * 100) : 0;
    const expPct = cur.keys > 0 ? Math.round((cur.expires / cur.keys) * 100) : 0;
    const host = document.getElementById("rrDbSwipeHost");
    if (host) {
      host.innerHTML =
        '<div class="rr-db-swipe-card slide-' + swipeDir + '">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap mb-6">' +
              '<span class="badge b-cyan mono" style="border-color:' + esc(cur.color) + ';">' + IC.db + " DB " + cur.db + "</span>" +
              '<span class="badge b-purple">' + esc(String(cur.env || "prod").toUpperCase()) + "</span>" +
              (cur.protected ? ('<span class="badge b-green">' + IC.lock + " FLUSH LOCKED</span>") : '<span class="badge b-amber">UNLOCKED</span>') +
              (pingInfo ? ('<span class="badge b-green mono">' + IC.bolt + " " + pingInfo.rttMs + "ms (Redis " + pingInfo.redisMs + "ms)</span>") : "") +
            "</div>" +
            '<h4 style="font-size:21px;font-weight:860;letter-spacing:-0.02em;margin-bottom:4px;">' + esc(cur.name) + "</h4>" +
            '<p class="muted text-xs">' + esc(cur.desc || "Isolated logical Redis database with zero-port TLS routing.") + "</p>" +
            '<div class="rr-db-metrics-mini">' +
              '<div class="rr-db-metric-tile"><span>Total Keys</span><strong>' + cur.keys.toLocaleString() + "</strong></div>" +
              '<div class="rr-db-metric-tile"><span>Expiring / Share</span><strong>' + expPct + "% · " + sharePct + "%</strong></div>" +
              '<div class="rr-db-metric-tile"><span>Connected Apps</span><strong>' + (cur.apps || 0) + " live</strong></div>" +
            "</div>" +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="btn btn-sm" data-s-act="ping" data-db="' + cur.db + '">' + IC.bolt + " Ping DB</button>" +
              '<button type="button" class="btn btn-cyan btn-sm" data-s-act="browse" data-db="' + cur.db + '">' + IC.db + " Browse Keys</button>" +
              '<button type="button" class="btn btn-ghost btn-sm" data-s-act="clone" data-db="' + cur.db + '">' + IC.copy + " Clone DB</button>" +
              '<button type="button" class="btn btn-ghost btn-sm" data-s-act="protect" data-db="' + cur.db + '">' + (cur.protected ? IC.unlock + " Unlock" : IC.lock + " Lock Flush") + "</button>" +
              '<button type="button" class="btn btn-ghost btn-sm" data-s-act="analyze" data-db="' + cur.db + '">Analyze</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-s-act="edit" data-db="' + cur.db + '">Edit</button>' +
              '<button type="button" class="btn btn-danger btn-sm" data-s-act="flush" data-db="' + cur.db + '"' + (cur.protected ? " disabled title='Unlock Flush Lock first'" : "") + ">Flush</button>" +
            "</div>" +
          "</div>" +
          '<div class="card" style="margin:0;padding:14px;">' +
            '<div class="card-title" style="margin-bottom:8px;"><span>DB ' + cur.db + ' Quick Controls</span><span class="badge b-cyan">LIVE</span></div>' +
            '<div class="muted text-xs mb-10">Keyspace share of node (' + sharePct + '%)</div>' +
            '<div class="bar-bg mb-12"><div class="bar-fill" style="width:' + Math.max(cur.keys > 0 ? 6 : 0, sharePct) + '%;background:' + esc(cur.color) + ';"></div></div>' +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-s-act="uri" data-db="' + cur.db + '">' + IC.key + " Build REDRELAY_URI</button>" +
              '<button type="button" class="btn btn-ghost btn-xs" data-s-act="apps" data-db="' + cur.db + '">' + IC.plug + " View Connected Apps</button>" +
              '<button type="button" class="btn btn-ghost btn-xs" data-s-act="export" data-db="' + cur.db + '">⬇ Export JSON</button>' +
            "</div>" +
          "</div>" +
        "</div>";
    }
  }

  async function runDbLiveSync(probeLive) {
    if (!ensureDbProEnhancer()) return;
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return;
    try {
      dbLiveCache = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/live-sync" + (probeLive ? "?probe=1" : ""));
      renderDbHeatmapAndDeck();
    } catch {}
  }

  function startDbLiveSyncTimer() {
    clearInterval(dbSyncTimer);
    if (dbSyncSec <= 0) return;
    dbSyncTimer = setInterval(() => {
      const tab = document.getElementById("tab-dbs");
      const pane = document.querySelector('#tab-dbs [data-tok-pane="databases"]');
      if (tab && !tab.classList.contains("hidden") && pane && !pane.classList.contains("hidden")) {
        runDbLiveSync(false);
      }
    }, dbSyncSec * 1000);
  }

  function openDbCloneModal(fromDb) {
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return;
    const old = document.getElementById("rrDbCloneModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrDbCloneModal";
    m.className = "modal-bg";
    m.innerHTML =
      '<div class="modal" style="max-width:440px;">' +
        '<div class="modal-head"><h3>' + IC.copy + " Clone / Migrate DB " + fromDb + '</h3><button type="button" class="btn btn-ghost btn-sm" id="rrDcClose">✕</button></div>' +
        '<div class="field"><label>Destination DB (0–31)</label><input id="rrDcToDb" type="number" min="0" max="31" value="' + ((fromDb + 1) % 32) + '" /></div>' +
        '<div class="field"><label>Key Pattern Filter</label><input id="rrDcPat" class="mono" value="*" /></div>' +
        '<div class="field"><label>Optional Prefix Added on Destination</label><input id="rrDcPfx" class="mono" placeholder="e.g. stage:" /></div>' +
        '<button type="button" class="btn btn-block" id="rrDcRun">Clone Keys to Target DB</button>' +
      "</div>";
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
    m.querySelector("#rrDcClose").addEventListener("click", () => m.remove());
    m.querySelector("#rrDcRun").addEventListener("click", async () => {
      const b = m.querySelector("#rrDcRun"); b.disabled = true; b.textContent = "Cloning...";
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/" + fromDb + "/clone", {
          method: "POST",
          body: { toDb: Number(m.querySelector("#rrDcToDb").value), pattern: m.querySelector("#rrDcPat").value.trim() || "*", prefixAdd: m.querySelector("#rrDcPfx").value.trim() }
        });
        m.remove();
        window.toast("Cloned " + r.cloned + " keys from DB " + fromDb + " -> DB " + r.toDb + "!", { type: "success" });
        runDbLiveSync(true);
      } catch (err) { window.toast(err.message, { type: "error" }); b.disabled = false; b.textContent = "Clone Keys to Target DB"; }
    });
  }

  function bindDbProEvents(wrap) {
    wrap.addEventListener("click", async (e) => {
      const hm = e.target.closest("[data-hm-db]");
      if (hm) {
        const nextDb = Number(hm.getAttribute("data-hm-db"));
        swipeDir = nextDb >= focusDbIndex ? "left" : "right";
        focusDbIndex = nextDb;
        return renderDbHeatmapAndDeck();
      }

      const vw = e.target.closest("[data-db-view]");
      if (vw) {
        dbViewMode = vw.getAttribute("data-db-view");
        wrap.querySelectorAll("[data-db-view]").forEach((b) => b.classList.toggle("active", b === vw));
        return renderDbHeatmapAndDeck();
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const tplBtn = e.target.closest("[data-db-tpl]");
      if (tplBtn) {
        const template = tplBtn.getAttribute("data-db-tpl");
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/" + focusDbIndex + "/quick-provision", {
            method: "POST",
            body: { template }
          });
          openAnimatedTokenReveal(r.rawToken, r.connectionUri, r.envLine, "DB " + focusDbIndex + " Quick-Provisioned!");
          runDbLiveSync(true);
          if (typeof window.loadDbsAndTokens === "function") window.loadDbsAndTokens();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const sa = e.target.closest("[data-s-act]");
      if (!sa) return;
      const act = sa.getAttribute("data-s-act");
      const dbNum = Number(sa.getAttribute("data-db"));

      if (act === "ping") {
        sa.disabled = true;
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/" + dbNum + "/ping", { method: "POST" });
          dbPingMap[dbNum] = { rttMs: r.rttMs, redisMs: r.redisMs, ts: r.ts };
          window.toast("DB " + dbNum + " PONG in " + r.rttMs + "ms (" + r.keys + " keys)!", { type: "success" });
          renderDbHeatmapAndDeck();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        finally { sa.disabled = false; }
      } else if (act === "browse") {
        if (document.getElementById("browserDb")) document.getElementById("browserDb").value = String(dbNum);
        if (typeof window.switchTab === "function") window.switchTab("browser");
      } else if (act === "clone") {
        openDbCloneModal(dbNum);
      } else if (act === "protect") {
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/" + dbNum + "/protect", { method: "POST", body: {} });
          window.toast(r.meta && r.meta.protected ? ("DB " + dbNum + " Flush-Locked!") : ("DB " + dbNum + " Unlocked"), { type: "info" });
          runDbLiveSync(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
      } else if (act === "analyze" && typeof window.openAnalyzeDb === "function") {
        window.openAnalyzeDb(dbNum);
      } else if (act === "edit" && typeof window.openDbModal === "function") {
        window.openDbModal(dbNum);
      } else if (act === "export" && typeof window.exportDbJson === "function") {
        window.exportDbJson(dbNum);
      } else if (act === "uri") {
        const uriTab = document.querySelector('[data-tok-sub="uri"]');
        if (uriTab) uriTab.click();
      } else if (act === "apps") {
        if (typeof window.switchTab === "function") window.switchTab("apps");
      } else if (act === "flush") {
        window.askConfirm({
          title: "Flush Database #" + dbNum + "?",
          message: "Permanently deletes ALL keys in DB " + dbNum + ".",
          requireWord: "FLUSH",
          btnText: "Flush DB",
          onConfirm: async () => {
            try {
              await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "db_flush", payload: { db: dbNum, confirm: "FLUSH" } } });
              window.toast("DB " + dbNum + " flushed!", { type: "warning" });
              runDbLiveSync(true);
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    const on = (id, ev, fn) => { const el = wrap.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrDbSyncNowBtn", "click", () => runDbLiveSync(true));
    on("rrDbSyncIntSel", "change", (e) => { dbSyncSec = Number(e.target.value || 0); startDbLiveSyncTimer(); });
    on("rrDbSwipePrev", "click", () => { swipeDir = "right"; focusDbIndex = (focusDbIndex + 31) % 32; renderDbHeatmapAndDeck(); });
    on("rrDbSwipeNext", "click", () => { swipeDir = "left"; focusDbIndex = (focusDbIndex + 1) % 32; renderDbHeatmapAndDeck(); });

    const stage = wrap.querySelector("#rrDbSwipeStage");
    if (stage) {
      stage.addEventListener("touchstart", (e) => { touchStartX = e.touches && e.touches[0] ? e.touches[0].clientX : null; }, { passive: true });
      stage.addEventListener("touchend", (e) => {
        if (touchStartX === null) return;
        const dx = (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : touchStartX) - touchStartX;
        touchStartX = null;
        if (Math.abs(dx) > 45) {
          swipeDir = dx < 0 ? "left" : "right";
          focusDbIndex = dx < 0 ? ((focusDbIndex + 1) % 32) : ((focusDbIndex + 31) % 32);
          renderDbHeatmapAndDeck();
        }
      }, { passive: true });
    }
  }

  // ============================================================================
  // PART 2: CONNECTED APPLICATIONS & SECURE IP FIREWALL STUDIO (#tab-apps)
  // ============================================================================
  let appsMounted = false;
  let appsSubTab = "live"; // live | firewall | latency | events
  let appsCache = null;
  let appsAutoSec = 5;
  let appsAutoTimer = null;

  function signalBarsHtml(ms) {
    const lvl = ms == null ? 0 : ms <= 40 ? 4 : ms <= 100 ? 3 : ms <= 250 ? 2 : 1;
    return '<span class="rr-sig-bars sig-' + lvl + '" title="Exact WS Ping: ' + (ms != null ? ms + "ms" : "Unmeasured") + '"><i></i><i></i><i></i><i></i></span>';
  }

  function mountAppsStudio() {
    const tab = document.getElementById("tab-apps");
    if (!tab || appsMounted) return;
    appsMounted = true;
    tab.classList.add("rr-apps-upgraded");

    const root = document.createElement("div");
    root.id = "rrAppsProRoot";
    root.innerHTML =
      '<div class="rr-apps-hero">' +
        '<div class="flex justify-between items-center wrap gap-12">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-cyan">CONNECTED APPS &amp; IP FIREWALL v4.9</span>' +
              '<span class="rr-live-sync-pill"><i></i><span id="rrAppsHeroBeacon">0 LIVE SOCKETS</span></span>' +
              '<span class="badge b-purple mono" id="rrAppsHeroPing">AVG PING --</span>' +
            "</div>" +
            "<h3>Live SDK Applications, Exact Receive Ping &amp; Secure IP Firewall</h3>" +
            "<p>Measure exact WebSocket ping-pong RTT to every connected backend app, enforce real-time IP/CIDR blocklists &amp; allowlists, broadcast notices, or kick suspicious sockets instantly.</p>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrAppsPingAllBtn">' + IC.bolt + " Ping All Apps</button>" +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrAppsNoticeBtn">📢 Broadcast Notice</button>' +
            '<select id="rrAppsAutoSel" style="width:118px;min-height:34px;font-size:12px;" aria-label="Apps Auto Refresh"><option value="0">Sync: Off</option><option value="3">Live: 3s</option><option value="5" selected>Live: 5s</option><option value="10">Live: 10s</option></select>' +
            '<button type="button" class="btn btn-danger btn-sm" id="rrAppsKickAllBtn">' + IC.ban + " Kick All</button>" +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrAppsRefBtn" title="Refresh" aria-label="Refresh">' + IC.sync + "</button>" +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div class="rr-tok-kpi-grid">' +
        '<div class="rr-tok-kpi"><span>Connected Apps</span><strong id="rrApKpiCnt">0</strong><small id="rrApKpiIps">0 unique IPs</small></div>' +
        '<div class="rr-tok-kpi"><span>Exact WS Ping</span><strong id="rrApKpiPing">-- ms</strong><small>Protocol ping/pong</small></div>' +
        '<div class="rr-tok-kpi"><span>Total App Reqs</span><strong id="rrApKpiReqs">0</strong><small id="rrApKpiBytes">0 B transferred</small></div>' +
        '<div class="rr-tok-kpi"><span>Blocked IPs</span><strong id="rrApKpiBlk">0</strong><small>Instant 403 reject</small></div>' +
        '<div class="rr-tok-kpi"><span>Allowlist Rules</span><strong id="rrApKpiAlw">0</strong><small id="rrApKpiStrict">Strict: OFF</small></div>' +
        '<div class="rr-tok-kpi"><span>Blocked Hits</span><strong id="rrApKpiHits">0</strong><small>Recent 403 events</small></div>' +
      "</div>" +

      '<div class="rr-tok-subtabs" role="tablist" aria-label="Connected Apps Sections">' +
        '<button type="button" class="rr-tok-subtab active" data-ap-sub="live">' + IC.plug + ' Live Connections <span class="rr-tok-cnt" id="rrApCntLive">0</span></button>' +
        '<button type="button" class="rr-tok-subtab" data-ap-sub="firewall">' + IC.shield + ' Secure IP Firewall <span class="rr-tok-cnt amber" id="rrApCntFw">0</span></button>' +
        '<button type="button" class="rr-tok-subtab" data-ap-sub="latency">' + IC.radar + " Live Ping Chart</button>" +
        '<button type="button" class="rr-tok-subtab" data-ap-sub="events">' + IC.ban + " Blocked Events &amp; Mesh</button>" +
      "</div>" +

      // PANE 1: LIVE CONNECTED APPS
      '<div data-ap-pane="live"><div id="rrAppsCardsMount"></div></div>' +

      // PANE 2: SECURE IP FIREWALL STUDIO
      '<div data-ap-pane="firewall" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.ban + ' Dynamic IP / CIDR Blocklist (HTTP + WSS)</span><span class="badge b-red">INSTANT KICK</span></div>' +
            '<div class="flex gap-8 wrap mb-12">' +
              '<input id="rrFwBlockIn" class="mono" placeholder="IP or CIDR (e.g. 203.0.113.9 or 198.51.100.0/24)" style="flex:1;min-width:190px;" />' +
              '<button type="button" class="btn btn-danger btn-sm" id="rrFwBlockAddBtn">Block IP</button>' +
            "</div>" +
            '<div id="rrFwBlockList" class="muted text-xs">No blocked IPs configured.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.shield + ' Trusted IP / CIDR Allowlist</span><span class="badge b-green" id="rrFwStrictBadge">OPEN</span></div>' +
            '<div class="flex gap-8 wrap mb-10">' +
              '<input id="rrFwAllowIn" class="mono" placeholder="Trusted IP / CIDR" style="flex:1;min-width:180px;" />' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrFwAllowAddBtn">Allow IP</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrFwAddMyIpBtn">+ My IP</button>' +
            "</div>" +
            '<div class="rr-toggle-list mb-10">' +
              '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>Strict Allowlist Mode</span><span class="badge b-amber">LOCKDOWN</span></div><div class="rr-toggle-desc">Reject ALL client apps whose IP is not listed in the allowlist below.</div></div><label class="rr-switch"><input type="checkbox" id="rrFwStrictChk" /><span class="rr-switch-track"></span></label></div>' +
            "</div>" +
            '<div id="rrFwAllowList" class="muted text-xs">No allowlist rules set (all non-blocked IPs permitted).</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // PANE 3: LIVE PING LATENCY CHART
      '<div data-ap-pane="latency" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title"><span>Connected Apps Exact Ping RTT &amp; P95 Comparison (ms)</span><button type="button" class="btn btn-cyan btn-xs" id="rrAppsPingAllBtn2">' + IC.bolt + " Probe All Now</button></div>" +
          '<div style="height:220px;"><canvas id="rrAppsPingCanvas" style="width:100%;height:100%;display:block;"></canvas></div>' +
        "</div>" +
      "</div>" +

      // PANE 4: BLOCKED SECURITY EVENTS & ARCHITECTURE MESH
      '<div data-ap-pane="events" class="hidden">' +
        '<div class="rr-tok-arch-card"><img src="/assets/apps-live-mesh.svg" alt="Connected Apps Exact Ping & Secure IP Firewall Architecture" loading="lazy" /></div>' +
        '<div class="card">' +
          '<div class="card-title"><span>Recent Blocked IP &amp; Forbidden Gateway Attempts</span><span class="badge b-red">403 AUDIT</span></div>' +
          '<div id="rrAppsBlocksList" style="max-height:320px;overflow-y:auto;" class="muted text-xs">Zero blocked attempts recorded.</div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindAppsEvents(root);
    startAppsAutoTimer();
  }

  function drawAppsPingChart() {
    const c = document.getElementById("rrAppsPingCanvas");
    if (!c || c.clientWidth === 0 || !appsCache) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 210;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const list = appsCache.connections || [];
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    if (!list.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText("Connect an SDK / WebSocket app and click Probe All to plot exact ping RTT", w / 2, h / 2);
      return;
    }

    const maxV = Math.max(40, ...list.map((x) => Math.max(Number(x.wsPingMs || 0), Number(x.p95Ms || 0)))) * 1.25;
    const padL = 36, padR = 14, padT = 16, padB = 34;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);
    const slot = gw / list.length;
    const bw = Math.max(10, Math.min(28, slot * 0.34));

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.14)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(Math.round(maxV - (maxV / 2) * i) + "ms", 2, y + 3);
    }

    list.forEach((cItem, i) => {
      const cx = padL + i * slot + slot / 2;
      const pingH = (Number(cItem.wsPingMs || 0) / maxV) * gh;
      const p95H = (Number(cItem.p95Ms || 0) / maxV) * gh;
      if (pingH > 0) {
        ctx.fillStyle = "#10b981";
        ctx.fillRect(cx - bw - 2, padT + gh - pingH, bw, pingH);
      }
      if (p95H > 0) {
        ctx.fillStyle = "#38bdf8";
        ctx.fillRect(cx + 2, padT + gh - p95H, bw, p95H);
      }
      ctx.fillStyle = isLight ? "#334155" : "#cbd5e1";
      ctx.textAlign = "center";
      ctx.fillText(String(cItem.app || "").slice(0, 12), cx, h - 10);
    });
    ctx.textAlign = "left";
  }

  function hydrateAppsUi() {
    if (!appsCache) return;
    const st = appsCache.stats || {};
    const fw = appsCache.firewall || { blocklist: [], allowlist: [], strictAllowlist: false };
    const conns = appsCache.connections || [];
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    setTxt("rrAppsHeroBeacon", (st.connectedCount || 0) + " LIVE SOCKETS");
    setTxt("rrAppsHeroPing", st.avgWsPingMs != null ? ("AVG PING " + st.avgWsPingMs + "ms") : "AVG PING --");
    setTxt("rrApKpiCnt", String(st.connectedCount || 0));
    setTxt("rrApKpiIps", (st.uniqueIpCount || 0) + " unique IPs");
    setTxt("rrApKpiPing", st.avgWsPingMs != null ? (st.avgWsPingMs + " ms") : "-- ms");
    setTxt("rrApKpiReqs", Number(st.totalReqs || 0).toLocaleString());
    setTxt("rrApKpiBytes", fmtBytes(st.totalBytes || 0) + " I/O");
    setTxt("rrApKpiBlk", String(st.blocklistCount || 0));
    setTxt("rrApKpiAlw", String(st.allowlistCount || 0));
    setTxt("rrApKpiStrict", fw.strictAllowlist ? "Strict: LOCKED" : "Strict: OFF");
    setTxt("rrApKpiHits", String(st.recentBlockCount || 0));
    setTxt("rrApCntLive", String(st.connectedCount || 0));
    setTxt("rrApCntFw", String((st.blocklistCount || 0) + (st.allowlistCount || 0)));

    // Render Live Connected App Cards
    const mount = document.getElementById("rrAppsCardsMount");
    if (mount) {
      if (!conns.length) {
        mount.innerHTML =
          '<div class="rr-tok-empty">' +
            '<span class="badge b-cyan">0 ACTIVE SDK CONNECTIONS</span>' +
            "<h4>Waiting for Connected Applications</h4>" +
            "<p>Connect any Node.js, Python, or WebSocket app using your <code>REDRELAY_URI</code> — it will appear here instantaneously with exact received WS ping, IP trust status, GET/SET traffic, and 1-click firewall controls.</p>" +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrAppsJumpUriBtn">' + IC.key + " Open REDRELAY_URI Studio →</button>" +
          "</div>";
      } else {
        mount.innerHTML = '<div class="rr-apps-grid">' + conns.map((c) => {
          const cleanIp = String(c.ip || "").replace(/^::ffff:/i, "");
          const ipBadgeCls = c.ipClass === "public" ? "b-cyan" : c.ipClass === "private" ? "b-purple" : "b-green";
          return '<div class="rr-app-card">' +
            '<div class="flex justify-between items-center gap-8 wrap">' +
              '<div class="flex items-center gap-8">' +
                signalBarsHtml(c.wsPingMs) +
                '<strong style="font-size:15px;">' + esc(c.app) + "</strong>" +
                '<span class="badge b-purple">' + esc(c.sdkVersion || "ws") + "</span>" +
              "</div>" +
              '<div class="flex gap-4">' +
                '<span class="badge b-green mono">' + (c.wsPingMs != null ? (c.wsPingMs + "ms") : "PING --") + "</span>" +
                '<span class="badge b-cyan mono">DB ' + c.db + "</span>" +
              "</div>" +
            "</div>" +
            '<div class="rr-app-ip-row">' +
              '<span>' + IC.shield + " <strong>" + esc(cleanIp || "unknown") + '</strong> <span class="badge ' + ipBadgeCls + '">' + esc(String(c.ipClass || "ip").toUpperCase()) + "</span></span>" +
              '<span class="muted">Up ' + fmtUptime(c.uptimeSec) + "</span>" +
            "</div>" +
            '<div class="rr-tok-meta-pills">' +
              '<span class="badge b-purple">' + esc(c.tokenName) + " (" + esc(c.role) + ")</span>" +
              '<span class="badge b-cyan">Reqs: ' + c.reqCount + " (G:" + c.getCount + "/S:" + c.setCount + ")</span>" +
              '<span class="badge ' + (c.errorRatePct > 5 ? "b-red" : "b-green") + '">P95: ' + (c.p95Ms != null ? c.p95Ms + "ms" : "--") + " · Err " + c.errorRatePct + "%</span>" +
              '<span class="badge b-amber">I/O: ' + fmtBytes((c.bytesIn || 0) + (c.bytesOut || 0)) + "</span>" +
              (c.lastCmd ? ('<span class="badge b-cyan">Last: ' + esc(c.lastCmd) + "</span>") : "") +
            "</div>" +
            '<div class="flex justify-between items-center wrap gap-6 mt-4">' +
              '<span class="muted text-xs mono">Pings: ' + (c.pingCount || 0) + " · Avg: " + (c.avgWsPingMs != null ? c.avgWsPingMs + "ms" : "--") + "</span>" +
              '<div class="flex gap-4 wrap">' +
                '<button type="button" class="btn btn-cyan btn-xs" data-ap-ping="' + esc(c.connId) + '">' + IC.bolt + " Ping</button>" +
                (cleanIp ? ('<button type="button" class="btn btn-amber btn-xs" data-ap-block-ip="' + esc(cleanIp) + '">' + IC.ban + " Block IP</button>") : "") +
                '<button type="button" class="btn btn-danger btn-xs" data-ap-kick="' + esc(c.connId) + '">Kick</button>' +
              "</div>" +
            "</div>" +
          "</div>";
        }).join("") + "</div>";
      }
    }

    // Firewall lists
    const blkBox = document.getElementById("rrFwBlockList");
    if (blkBox) {
      blkBox.innerHTML = fw.blocklist.length
        ? fw.blocklist.map((ip) => '<div class="rr-fw-pill-row"><span>' + IC.ban + " " + esc(ip) + '</span><button type="button" class="btn btn-ghost btn-xs" data-fw-unblock="' + esc(ip) + '">Remove</button></div>').join("")
        : '<div class="muted text-xs">No blocked IPs configured.</div>';
    }
    const alwBox = document.getElementById("rrFwAllowList");
    if (alwBox) {
      alwBox.innerHTML = fw.allowlist.length
        ? fw.allowlist.map((ip) => '<div class="rr-fw-pill-row"><span>' + IC.shield + " " + esc(ip) + '</span><button type="button" class="btn btn-ghost btn-xs" data-fw-unallow="' + esc(ip) + '">Remove</button></div>').join("")
        : '<div class="muted text-xs">No allowlist rules set (all non-blocked IPs permitted).</div>';
    }
    const sChk = document.getElementById("rrFwStrictChk");
    if (sChk) sChk.checked = Boolean(fw.strictAllowlist);
    const sB = document.getElementById("rrFwStrictBadge");
    if (sB) { sB.textContent = fw.strictAllowlist ? "STRICT LOCKDOWN" : "OPEN"; sB.className = "badge " + (fw.strictAllowlist ? "b-amber" : "b-green"); }

    const blkEv = document.getElementById("rrAppsBlocksList");
    const evs = appsCache.recentBlocks || [];
    if (blkEv) {
      blkEv.innerHTML = evs.length
        ? evs.map((e) => '<div class="rr-fw-pill-row"><div><span class="badge b-red">' + esc(e.code) + "</span> <strong>" + esc(e.ip || "?") + '</strong><div class="muted text-xs mt-2">' + esc(e.message) + '</div></div><span class="muted text-xs">' + esc(new Date(e.timestamp).toLocaleTimeString()) + "</span></div>").join("")
        : '<div class="muted text-xs">Zero blocked IP or gateway rejection events recorded.</div>';
    }

    if (appsSubTab === "latency") drawAppsPingChart();
  }

  async function refreshAppsOverview() {
    mountAppsStudio();
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return;
    try {
      appsCache = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/overview");
      hydrateAppsUi();
    } catch (err) {
      const m = document.getElementById("rrAppsCardsMount");
      if (m) m.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function startAppsAutoTimer() {
    clearInterval(appsAutoTimer);
    if (appsAutoSec <= 0) return;
    appsAutoTimer = setInterval(() => {
      const tab = document.getElementById("tab-apps");
      if (tab && !tab.classList.contains("hidden")) refreshAppsOverview();
    }, appsAutoSec * 1000);
  }

  function bindAppsEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-ap-sub]");
      if (sub) {
        appsSubTab = sub.getAttribute("data-ap-sub");
        root.querySelectorAll("[data-ap-sub]").forEach((b) => b.classList.toggle("active", b === sub));
        root.querySelectorAll("[data-ap-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-ap-pane") !== appsSubTab));
        if (appsSubTab === "latency") drawAppsPingChart();
        return;
      }

      if (e.target && e.target.id === "rrAppsJumpUriBtn") {
        if (typeof window.switchTab === "function") window.switchTab("dbs");
        return;
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const pingBtn = e.target.closest("[data-ap-ping]");
      if (pingBtn) {
        pingBtn.disabled = true;
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/" + encodeURIComponent(pingBtn.getAttribute("data-ap-ping")) + "/ping", { method: "POST" });
          window.toast("Exact WS Pong from " + r.ping.app + ": " + r.ping.ms + "ms!", { type: "success" });
          refreshAppsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        finally { pingBtn.disabled = false; }
        return;
      }

      const kickBtn = e.target.closest("[data-ap-kick]");
      if (kickBtn) {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/connections/" + encodeURIComponent(kickBtn.getAttribute("data-ap-kick")) + "/disconnect", { method: "POST" });
          window.toast("Application disconnected", { type: "warning" });
          refreshAppsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const blkIp = e.target.closest("[data-ap-block-ip]");
      if (blkIp) {
        const ip = blkIp.getAttribute("data-ap-block-ip");
        return window.askConfirm({
          title: "Block IP " + ip + " & Kick?",
          message: "Adds " + ip + " to this node's IP Firewall blocklist and immediately terminates matching WebSocket sockets.",
          btnText: "Block & Kick",
          onConfirm: async () => {
            try {
              const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { action: "block_ip", ip, kickBlocked: true } });
              window.toast("Blocked " + ip + " (" + (r.kicked || 0) + " kicked)!", { type: "warning" });
              refreshAppsOverview();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const unblk = e.target.closest("[data-fw-unblock]");
      if (unblk) {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { action: "unblock_ip", ip: unblk.getAttribute("data-fw-unblock") } });
          window.toast("IP removed from blocklist", { type: "info" });
          refreshAppsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const unalw = e.target.closest("[data-fw-unallow]");
      if (unalw) {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { action: "unallow_ip", ip: unalw.getAttribute("data-fw-unallow") } });
          window.toast("IP removed from allowlist", { type: "info" });
          refreshAppsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      }
    });

    const on = (id, ev, fn) => { const el = root.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrAppsRefBtn", "click", refreshAppsOverview);
    on("rrAppsAutoSel", "change", (e) => { appsAutoSec = Number(e.target.value || 0); startAppsAutoTimer(); });

    const doPingAll = async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ping-all", { method: "POST" });
        window.toast("Pinged " + r.count + " app(s): " + r.succeeded + " PONG OK!", { type: r.succeeded ? "success" : "info" });
        refreshAppsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrAppsPingAllBtn", "click", doPingAll);
    on("rrAppsPingAllBtn2", "click", doPingAll);

    on("rrAppsKickAllBtn", "click", () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      window.askConfirm({
        title: "Disconnect All Connected Apps?",
        message: "Gracefully closes all active SDK WebSocket connections on this node.",
        btnText: "Kick All Apps",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/disconnect-all", { method: "POST", body: {} });
            window.toast("Disconnected " + (r.closed || 0) + " app socket(s)", { type: "warning" });
            refreshAppsOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrAppsNoticeBtn", "click", () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      const old = document.getElementById("rrApNoticeModal");
      if (old) old.remove();
      const m = document.createElement("div");
      m.id = "rrApNoticeModal"; m.className = "modal-bg";
      m.innerHTML = '<div class="modal" style="max-width:440px;"><div class="modal-head"><h3>Broadcast Notice to Connected Apps</h3><button type="button" class="btn btn-ghost btn-sm" id="rrAnClose">✕</button></div><div class="field"><label>Advisory Message</label><input id="rrAnMsg" value="Scheduled maintenance in 5 minutes — auto-reconnect ready." /></div><button type="button" class="btn btn-block" id="rrAnSend">Send Live Frame</button></div>';
      document.body.appendChild(m);
      m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
      m.querySelector("#rrAnClose").addEventListener("click", () => m.remove());
      m.querySelector("#rrAnSend").addEventListener("click", async () => {
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/broadcast-notice", { method: "POST", body: { message: m.querySelector("#rrAnMsg").value.trim() } });
          m.remove();
          window.toast("Notice sent to " + (r.sent || 0) + " connected app(s)!", { type: "success" });
        } catch (err) { window.toast(err.message, { type: "error" }); }
      });
    });

    on("rrFwBlockAddBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      const ip = root.querySelector("#rrFwBlockIn").value.trim();
      if (!nid || !ip) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { action: "block_ip", ip, kickBlocked: true } });
        root.querySelector("#rrFwBlockIn").value = "";
        window.toast("Blocked " + ip + " (" + (r.kicked || 0) + " kicked)!", { type: "warning" });
        refreshAppsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrFwAllowAddBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      const ip = root.querySelector("#rrFwAllowIn").value.trim();
      if (!nid || !ip) return;
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { action: "allow_ip", ip } });
        root.querySelector("#rrFwAllowIn").value = "";
        window.toast("Added " + ip + " to allowlist!", { type: "success" });
        refreshAppsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrFwAddMyIpBtn", "click", () => {
      if (appsCache && appsCache.callerIp) {
        root.querySelector("#rrFwAllowIn").value = String(appsCache.callerIp).replace(/^::ffff:/i, "");
      }
    });

    on("rrFwStrictChk", "change", async (e) => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/apps/ip-firewall", { method: "POST", body: { strictAllowlist: Boolean(e.target.checked) } });
        window.toast(e.target.checked ? "Strict Allowlist Mode ENABLED" : "Strict Allowlist Mode OFF", { type: e.target.checked ? "warning" : "info" });
        refreshAppsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
  }

  // Wrap loadDbsAndTokens & loadAppsCenter cleanly so both v4.8 & v4.9 stay 100% synced!
  const prevLoadDbs = window.loadDbsAndTokens;
  window.loadDbsAndTokens = async function v49LoadDbsPro() {
    if (typeof prevLoadDbs === "function") await prevLoadDbs();
    await runDbLiveSync(false);
  };

  window.loadAppsCenter = async function v49LoadAppsPro() {
    await refreshAppsOverview();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "dbs") runDbLiveSync(false);
    if (window.state && window.state.tab === "apps") refreshAppsOverview();
  }, 120);
})();
