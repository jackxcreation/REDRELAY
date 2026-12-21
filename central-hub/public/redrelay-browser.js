(function () {
  "use strict";

  let mounted = false;
  let db = 0;
  let pattern = "*";
  let typeFilter = "all";
  let ttlFilter = "all";
  let sortBy = "name";
  let delimiter = ":";
  let activePrefix = null;
  let treeCollapsed = false;
  let liveAutoSec = 0;
  let liveAutoTimer = null;

  let cursor = "0";
  let dbsize = 0;
  let allKeys = [];
  let summary = { byType: {}, totalMemBytes: 0, expiringCount: 0, expiringSoonCount: 0, permanentCount: 0 };
  let treeData = { delimiter: ":", rootCount: 0, folders: [] };
  let pinnedKeys = [];
  let selectedKeys = new Set();

  let activeKeyObj = null;
  let scanGeneration = 0;
  let inspectGeneration = 0;
  let inspMode = "visual"; // visual | raw
  let ttlTickTimer = null;
  let ttlInitialMax = 3600;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? ""));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");

  function fmtTtlShort(t) {
    const n = Number(t);
    if (n < 0) return "∞";
    if (n < 60) return n + "s";
    if (n < 3600) return Math.floor(n / 60) + "m " + (n % 60) + "s";
    if (n < 86400) return Math.floor(n / 3600) + "h " + Math.floor((n % 3600) / 60) + "m";
    return Math.floor(n / 86400) + "d";
  }

  function highlightJson(val) {
    let raw;
    try { raw = typeof val === "string" ? JSON.stringify(JSON.parse(val), null, 2) : JSON.stringify(val, null, 2); }
    catch { return esc(String(val ?? "")); }
    return esc(raw).replace(
      /(&quot;(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\&]|&(?!quot;))*&quot;(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
      (m) => {
        if (m.startsWith("&quot;")) return m.endsWith(":") ? ('<span class="rr-json-key">' + m + "</span>") : ('<span class="rr-json-str">' + m + "</span>");
        if (m === "true" || m === "false") return '<span class="rr-json-bool">' + m + "</span>";
        if (m === "null") return '<span class="rr-json-null">' + m + "</span>";
        return '<span class="rr-json-num">' + m + "</span>";
      }
    );
  }

  function tryDecodeJwt(str) {
    if (typeof str !== "string") return null;
    const t = str.trim();
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) return null;
    try {
      const dec = (seg) => JSON.parse(atob(seg.replace(/-/g, "+").replace(/_/g, "/")));
      return { header: dec(t.split(".")[0]), payload: dec(t.split(".")[1]) };
    } catch { return null; }
  }

  function ttlRingSvg(ttlSec, maxSec) {
    const r = 26;
    const circ = 2 * Math.PI * r;
    const isPerm = Number(ttlSec) < 0;
    const pct = isPerm ? 100 : Math.max(2, Math.min(100, Math.round((Number(ttlSec) / Math.max(1, maxSec)) * 100)));
    const offset = circ - (pct / 100) * circ;
    const color = isPerm ? "#10b981" : Number(ttlSec) <= 60 ? "#ef4444" : Number(ttlSec) <= 300 ? "#f59e0b" : "#38bdf8";
    return '<div class="rr-ttl-ring">' +
      '<svg viewBox="0 0 64 64" aria-hidden="true">' +
        '<circle cx="32" cy="32" r="' + r + '" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="5"/>' +
        '<circle cx="32" cy="32" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="5" stroke-linecap="round" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>' +
      "</svg>" +
      '<div class="rr-ttl-ring-txt"><span>' + esc(fmtTtlShort(ttlSec)) + "</span><small>" + (isPerm ? "PERM" : "TTL") + "</small></div>" +
    "</div>";
  }

  function mountBrowserStudio() {
    const tab = document.getElementById("tab-browser");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-br-upgraded");

    const root = document.createElement("div");
    root.id = "rrBrProRoot";
    root.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-br-hero">' +
        '<div class="rr-br-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-cyan">Data Browser</span>' +
              '<span class="rr-br-beacon" id="rrBrBeacon"><i></i><span id="rrBrBeaconTxt">READY</span></span>' +
              '<span class="badge b-purple" id="rrBrDbPill">DB 0</span>' +
            "</div>" +
            "<h3>Keyspace Explorer &amp; Visual Editor</h3>" +
            "<p>Browse namespaces, edit strings, hashes, lists, sets, and sorted sets, compare keys, and run bulk TTL, copy, or JSON export.</p>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrBrNewKeyBtn">+ New Key</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrBrAnalyzeBtn">Memory Analyzer</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrBrSeedBtn">Seed Sample Data</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrBrTreeTogBtn">Toggle Tree</button>' +
            '<select id="rrBrAutoSel" style="width:116px;min-height:34px;font-size:12px;" aria-label="Auto Refresh"><option value="0">Auto: Off</option><option value="5">Auto: 5s</option><option value="10">Auto: 10s</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrBrZenBtn">Fullscreen</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. 5-CELL KEYSPACE HUD
      '<div class="rr-br-hud">' +
        '<div class="rr-br-kpi"><span>Total DB Keys</span><strong id="rrBrHudTotal">0</strong><small id="rrBrHudCursor">Scan complete</small></div>' +
        '<div class="rr-br-kpi"><span>Loaded / Matched</span><strong id="rrBrHudLoaded">0</strong><small id="rrBrHudFolders">0 namespaces</small></div>' +
        '<div class="rr-br-kpi"><span>Sampled Memory</span><strong id="rrBrHudMem">0 B</strong><div class="rr-br-typebar" id="rrBrTypeBar"></div></div>' +
        '<div class="rr-br-kpi"><span>TTL Health</span><strong id="rrBrHudTtl">0 exp</strong><small id="rrBrHudSoon">0 expiring &lt;5m</small></div>' +
        '<div class="rr-br-kpi"><span>Pinned Keys</span><strong id="rrBrHudPins">0</strong><small>Synced in MongoDB</small></div>' +
      "</div>" +

      // 3. POWER SEARCH & FILTER DOCK
      '<div class="rr-br-search-dock">' +
        '<div class="rr-br-search-row">' +
          '<select id="rrBrDbSel" aria-label="Browser Database"></select>' +
          '<div class="rr-br-pat-box"><span class="mono muted text-xs">MATCH</span><input id="rrBrPatIn" value="*" placeholder="Pattern e.g. user:* or demo:*" autocomplete="off" /><button type="button" class="btn btn-ghost btn-xs" id="rrBrPatClrBtn">✕</button></div>' +
          '<select id="rrBrTtlSel" aria-label="Filter TTL"><option value="all">TTL: All</option><option value="expiring">Expiring Only</option><option value="permanent">Permanent (∞)</option><option value="soon">Expiring &lt;5m</option></select>' +
          '<select id="rrBrSortSel" aria-label="Sort Keys"><option value="name">Sort: A → Z</option><option value="mem_desc">Sort: Largest RAM</option><option value="ttl_asc">Sort: Shortest TTL</option><option value="type">Sort: Data Type</option></select>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrBrScanBtn">🔍 Scan</button>' +
        "</div>" +
        '<div class="rr-br-filter-row">' +
          '<div class="chips" id="rrBrTypeChips">' +
            '<button type="button" class="chip active" data-br-type="all">All <span class="mono" id="rrBrTcAll">0</span></button>' +
            '<button type="button" class="chip" data-br-type="string">String <span class="mono" id="rrBrTcStr">0</span></button>' +
            '<button type="button" class="chip" data-br-type="hash">Hash <span class="mono" id="rrBrTcHash">0</span></button>' +
            '<button type="button" class="chip" data-br-type="list">List <span class="mono" id="rrBrTcList">0</span></button>' +
            '<button type="button" class="chip" data-br-type="set">Set <span class="mono" id="rrBrTcSet">0</span></button>' +
            '<button type="button" class="chip" data-br-type="zset">ZSet <span class="mono" id="rrBrTcZset">0</span></button>' +
          "</div>" +
          '<div class="rr-br-crumb" id="rrBrCrumbBox"><span>DB 0 / *</span></div>' +
        "</div>" +
      "</div>" +

      // 4. 3-PANE SIDE-BY-SIDE EXPLORER STAGE
      '<div class="rr-br-stage" id="rrBrStage">' +
        // PANE 1: NAMESPACE TREE + PINNED KEYS
        '<aside class="rr-br-pane rr-br-tree-pane">' +
          '<div class="rr-br-pane-head"><span>Namespace Tree</span><select id="rrBrDelimSel" style="width:58px;min-height:24px;padding:1px 4px;font-size:11px;" aria-label="Delimiter"><option value=":">:</option><option value="/">/</option><option value=".">.</option><option value="_">_</option></select></div>' +
          '<div class="rr-br-pane-body" id="rrBrTreeBody"></div>' +
        "</aside>" +

        // PANE 2: LIVE KEYSTREAM LIST
        '<div class="rr-br-pane">' +
          '<div class="rr-br-pane-head">' +
            '<span>Keystream <span class="badge b-cyan" id="rrBrListCnt">0</span></span>' +
            '<label class="flex items-center gap-6" style="font-size:10.5px;text-transform:none;cursor:pointer;"><input type="checkbox" id="rrBrSelAllChk" /> All</label>' +
          "</div>" +
          '<div class="rr-br-pane-body" id="rrBrListBody"></div>' +
          '<div id="rrBrLoadMoreWrap" class="hidden" style="padding:8px 10px;border-top:1px solid rgba(255,255,255,0.08);"><button type="button" class="btn btn-ghost btn-block btn-xs" id="rrBrLoadMoreBtn">Load Next Page...</button></div>' +
        "</div>" +

        // PANE 3: DEEP VISUAL KEY INSPECTOR & EDITOR
        '<div class="rr-br-pane">' +
          '<div class="rr-br-pane-head">' +
            '<span>Deep Key Inspector</span>' +
            '<div class="flex gap-4">' +
              '<button type="button" class="rr-ttl-chip" id="rrBrDiffBtn">⇄ Diff</button>' +
              '<button type="button" class="rr-ttl-chip" id="rrBrCodeBtn">&lt;/&gt; SDK</button>' +
            "</div>" +
          "</div>" +
          '<div class="rr-br-pane-body" id="rrBrInspBody"></div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);

    // Floating Slide-Up Bulk Action Dock
    if (!document.getElementById("rrBrBulkDock")) {
      const dock = document.createElement("div");
      dock.id = "rrBrBulkDock";
      dock.className = "rr-bulk-dock";
      dock.innerHTML =
        '<span class="badge b-cyan mono" id="rrBrBulkLbl">0 selected</span>' +
        '<button type="button" class="btn btn-cyan btn-xs" id="rrBrBulkTtlBtn">⏱ Bulk TTL</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="rrBrBulkCopyBtn">📋 Copy to DB</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="rrBrBulkExpBtn">⬇ Export JSON</button>' +
        '<button type="button" class="btn btn-danger btn-xs" id="rrBrBulkDelBtn">🗑 Delete</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="rrBrBulkClrBtn">✕</button>';
      document.body.appendChild(dock);
      bindBulkDockEvents(dock);
    }

    bindEvents(root);
    renderEmptyInspector();
    startTtlTicker();
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function syncDbDropdown() {
    const sel = document.getElementById("rrBrDbSel");
    if (!sel) return;
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const meta = (n && n.dbMeta) || {};
    sel.innerHTML = Array.from({ length: 32 }, (_, i) => {
      const lbl = meta[String(i)] ? ("DB " + i + " — " + meta[String(i)].name) : ("DB " + i);
      return '<option value="' + i + '">' + esc(lbl) + "</option>";
    }).join("");
    sel.value = String(db);
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function updateBulkDock() {
    const dock = document.getElementById("rrBrBulkDock");
    const lbl = document.getElementById("rrBrBulkLbl");
    if (!dock) return;
    const cnt = selectedKeys.size;
    dock.classList.toggle("show", cnt > 0);
    if (lbl) lbl.textContent = cnt + " selected";
  }

  function renderHudAndTree() {
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const online = Boolean(n && n.online);
    const b = document.getElementById("rrBrBeacon");
    if (b) b.className = "rr-br-beacon" + (online ? "" : " is-off");
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTxt("rrBrBeaconTxt", online ? ("LIVE · " + n.nodeName) : (n ? "NODE OFFLINE" : "NO NODE"));
    setTxt("rrBrDbPill", "DB " + db);

    setTxt("rrBrHudTotal", Number(dbsize || 0).toLocaleString());
    setTxt("rrBrHudCursor", cursor === "0" ? "Scan complete" : "More pages available");
    setTxt("rrBrHudLoaded", String(allKeys.length));
    setTxt("rrBrHudFolders", (treeData.folders || []).length + " namespace(s)");
    setTxt("rrBrHudMem", fmtBytes(summary.totalMemBytes || 0));
    setTxt("rrBrHudTtl", (summary.expiringCount || 0) + " exp / " + (summary.permanentCount || 0) + " ∞");
    setTxt("rrBrHudSoon", (summary.expiringSoonCount || 0) + " expiring <5m");
    setTxt("rrBrHudPins", String(pinnedKeys.length));

    const bt = summary.byType || {};
    const totT = Math.max(1, (bt.string || 0) + (bt.hash || 0) + (bt.list || 0) + (bt.set || 0) + (bt.zset || 0));
    setTxt("rrBrTcAll", String(allKeys.length));
    setTxt("rrBrTcStr", String(bt.string || 0));
    setTxt("rrBrTcHash", String(bt.hash || 0));
    setTxt("rrBrTcList", String(bt.list || 0));
    setTxt("rrBrTcSet", String(bt.set || 0));
    setTxt("rrBrTcZset", String(bt.zset || 0));

    const tbar = document.getElementById("rrBrTypeBar");
    if (tbar) {
      tbar.innerHTML =
        '<i class="tb-str" style="width:' + Math.round(((bt.string || 0) / totT) * 100) + '%" title="String"></i>' +
        '<i class="tb-hash" style="width:' + Math.round(((bt.hash || 0) / totT) * 100) + '%" title="Hash"></i>' +
        '<i class="tb-list" style="width:' + Math.round(((bt.list || 0) / totT) * 100) + '%" title="List"></i>' +
        '<i class="tb-set" style="width:' + Math.round(((bt.set || 0) / totT) * 100) + '%" title="Set"></i>' +
        '<i class="tb-zset" style="width:' + Math.round(((bt.zset || 0) / totT) * 100) + '%" title="ZSet"></i>';
    }

    const cb = document.getElementById("rrBrCrumbBox");
    if (cb) {
      cb.innerHTML = activePrefix
        ? ('<span>DB ' + db + " / " + esc(activePrefix) + esc(delimiter) + '*</span><button type="button" id="rrBrClrPrefixBtn">Reset *</button>')
        : ("<span>DB " + db + " / " + esc(pattern) + "</span>");
    }

    // Tree Body
    const tb = document.getElementById("rrBrTreeBody");
    if (tb) {
      const folders = treeData.folders || [];
      let html =
        '<button type="button" class="rr-tree-item' + (!activePrefix ? " active" : "") + '" data-tree-prefix=""><span class="rr-tree-lbl">🗂 All Keys (*)</span><span class="rr-tree-cnt">' + allKeys.length + "</span></button>";
      if (folders.length) {
        html += '<div class="rr-tree-sep">Namespaces (' + esc(delimiter) + ")</div>" +
          folders.map((f) =>
            '<button type="button" class="rr-tree-item' + (activePrefix === f.prefix ? " active" : "") + '" data-tree-prefix="' + esc(f.prefix) + '"><span class="rr-tree-lbl">📁 ' + esc(f.prefix) + esc(delimiter) + '*</span><span class="rr-tree-cnt">' + f.count + "</span></button>"
          ).join("");
      }
      if (pinnedKeys.length) {
        html += '<div class="rr-tree-sep">★ Pinned Keys</div>' +
          pinnedKeys.map((p) =>
            '<button type="button" class="rr-tree-item" data-pin-open-db="' + p.db + '" data-pin-open-key="' + esc(p.key) + '"><span class="rr-tree-lbl">★ ' + esc(p.key) + '</span><span class="rr-tree-cnt">d' + p.db + "</span></button>"
          ).join("");
      }
      tb.innerHTML = html;
    }
  }

  function renderKeyList() {
    const body = document.getElementById("rrBrListBody");
    const cnt = document.getElementById("rrBrListCnt");
    if (cnt) cnt.textContent = String(allKeys.length);
    if (!body) return;

    if (!allKeys.length) {
      body.innerHTML =
        '<div style="padding:28px 14px;text-align:center;">' +
          '<div class="badge b-cyan mb-8">EMPTY KEYSPACE</div>' +
          '<div class="muted text-sm mb-12">No keys matched <code>' + esc(pattern) + "</code> in DB " + db + ".</div>" +
          '<div class="flex gap-8 wrap" style="justify-content:center;">' +
            '<button type="button" class="btn btn-sm" id="rrBrEmptyAddBtn">+ Add Key</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrBrEmptySeedBtn">✨ Seed Sample Data</button>' +
          "</div>" +
        "</div>";
      return;
    }

    body.innerHTML = allKeys.map((k, idx) => {
      const sel = selectedKeys.has(k.key);
      const isAct = activeKeyObj && activeKeyObj.key === k.key && activeKeyObj.db === db;
      const isPin = pinnedKeys.some((p) => p.db === db && p.key === k.key);
      const delay = Math.min(idx * 16, 180);
      return '<div class="rr-key-row t-' + esc(k.type) + (isAct ? " is-active" : "") + '" style="animation-delay:' + delay + 'ms;" data-br-idx="' + idx + '">' +
        '<input type="checkbox" data-br-chk="' + idx + '"' + (sel ? " checked" : "") + ' aria-label="Select ' + esc(k.key) + '" />' +
        '<div style="min-width:0;">' +
          '<div class="rr-key-name">' + (isPin ? "★ " : "") + esc(k.key) + "</div>" +
          '<div class="rr-key-sub"><span>TTL ' + esc(fmtTtlShort(k.ttl)) + "</span><span>" + fmtBytes(k.memBytes) + "</span></div>" +
        "</div>" +
        '<span class="badge ' + (k.type === "string" ? "b-cyan" : k.type === "hash" ? "b-purple" : k.type === "list" ? "b-green" : k.type === "set" ? "b-amber" : "b-brand") + '">' + esc(k.type) + "</span>" +
      "</div>";
    }).join("");

    const lm = document.getElementById("rrBrLoadMoreWrap");
    if (lm) lm.classList.toggle("hidden", cursor === "0");
  }

  function renderEmptyInspector() {
    const box = document.getElementById("rrBrInspBody");
    if (!box) return;
    box.innerHTML =
      '<div style="padding:18px 10px;text-align:center;">' +
        '<img src="/assets/browser-explorer.svg" alt="3-Pane Redis Keyspace Explorer" style="width:100%;border-radius:12px;margin-bottom:14px;" />' +
        '<h4 style="font-size:15px;font-weight:820;margin-bottom:6px;">Select Any Key to Dive Inside</h4>' +
        '<p class="muted text-xs" style="max-width:380px;margin:0 auto;">Click a key on the left (or use <strong>↑ / ↓</strong> arrows) to launch the interactive Hash, List, Set, ZSet, JSON &amp; JWT visual studio.</p>' +
      "</div>";
  }

  function renderVisualStructureEditor(obj) {
    if (inspMode === "raw") {
      const rawTxt = obj.type === "string"
        ? (typeof obj.value === "string" ? obj.value : JSON.stringify(obj.value ?? "", null, 2))
        : JSON.stringify(obj.value, null, 2);
      return '<div class="field"><div class="flex justify-between items-center mb-6"><label style="margin:0;">Raw / JSON Payload Editor</label><div class="flex gap-4"><button type="button" class="rr-ttl-chip" id="rrBrPrettyBtn">{ } Pretty</button><button type="button" class="rr-ttl-chip" id="rrBrMinBtn">Minify</button></div></div>' +
        '<textarea id="rrBrRawTa" rows="12" class="mono">' + esc(rawTxt) + "</textarea></div>" +
        '<div class="flex justify-between gap-8"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete Key</button><button type="button" class="btn btn-sm" id="rrBrSaveRawBtn">💾 Save Changes</button></div>';
    }

    if (obj.type === "string") {
      const strVal = String(obj.value ?? "");
      const jwt = tryDecodeJwt(strVal);
      const isNum = /^-?\d+$/.test(strVal.trim());
      let html = "";
      if (jwt) {
        html += '<div class="rr-br-jwt-card"><div class="badge b-purple mb-6">JWT TOKEN AUTO-DECODED</div><div class="rr-br-json-view" style="max-height:150px;">' + highlightJson(jwt) + "</div></div>";
      }
      if (isNum) {
        html += '<div class="rr-ttl-bar"><span class="mono text-xs muted">COUNTER OPS:</span><button type="button" class="rr-ttl-chip" data-str-incr="-10">-10</button><button type="button" class="rr-ttl-chip" data-str-incr="-1">-1</button><button type="button" class="rr-ttl-chip" data-str-incr="1">+1</button><button type="button" class="rr-ttl-chip" data-str-incr="10">+10</button><button type="button" class="rr-ttl-chip" data-str-incr="100">+100</button></div>';
      }
      const isJson = (strVal.trim().startsWith("{") && strVal.trim().endsWith("}")) || (strVal.trim().startsWith("[") && strVal.trim().endsWith("]"));
      html += '<div class="rr-br-json-view mb-12">' + (isJson ? highlightJson(strVal) : esc(strVal)) + "</div>";
      html += '<div class="flex justify-between gap-8"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete Key</button><button type="button" class="btn btn-cyan btn-sm" data-insp-mode="raw">✎ Edit String Value</button></div>';
      return html;
    }

    if (obj.type === "hash") {
      const entries = Object.entries(obj.value || {});
      return '<div class="rr-struct-add-bar"><input id="rrBrHashF" placeholder="Field name" /><input id="rrBrHashV" placeholder="Field value" /><button type="button" class="btn btn-sm" id="rrBrHashAddBtn">+ HSET</button></div>' +
        '<div style="max-height:310px;overflow-y:auto;">' +
        (entries.map(([f, v]) =>
          '<div class="rr-struct-row"><strong style="color:#7dd3fc;min-width:110px;">' + esc(f) + '</strong><span class="rr-struct-val">' + esc(String(v)) + '</span><button type="button" class="btn btn-danger btn-xs" data-hash-del="' + esc(f) + '">✕</button></div>'
        ).join("") || '<div class="muted text-xs">Empty hash</div>') +
        '</div><div class="flex justify-between mt-10"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete Hash</button><button type="button" class="btn btn-ghost btn-xs" data-insp-mode="raw">Edit as JSON</button></div>';
    }

    if (obj.type === "list") {
      const arr = Array.isArray(obj.value) ? obj.value : [];
      return '<div class="rr-struct-add-bar"><input id="rrBrListV" placeholder="New list item value..." /><button type="button" class="btn btn-ghost btn-xs" data-list-push="left">+ LPUSH</button><button type="button" class="btn btn-sm" data-list-push="right">+ RPUSH</button></div>' +
        '<div style="max-height:310px;overflow-y:auto;">' +
        (arr.map((v, i) =>
          '<div class="rr-struct-row"><span class="badge b-green">[' + i + ']</span><span class="rr-struct-val">' + esc(String(v)) + '</span><button type="button" class="btn btn-danger btn-xs" data-list-rem="' + esc(String(v)) + '">✕</button></div>'
        ).join("") || '<div class="muted text-xs">Empty list</div>') +
        '</div><div class="flex justify-between mt-10"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete List</button><button type="button" class="btn btn-ghost btn-xs" data-insp-mode="raw">Edit as JSON</button></div>';
    }

    if (obj.type === "set") {
      const arr = Array.isArray(obj.value) ? obj.value : [];
      return '<div class="rr-struct-add-bar"><input id="rrBrSetM" placeholder="Unique set member..." /><button type="button" class="btn btn-sm" id="rrBrSetAddBtn">+ SADD</button></div>' +
        '<div style="max-height:310px;overflow-y:auto;">' +
        (arr.map((m) =>
          '<div class="rr-struct-row"><span class="rr-struct-val">' + esc(String(m)) + '</span><button type="button" class="btn btn-danger btn-xs" data-set-rem="' + esc(String(m)) + '">✕</button></div>'
        ).join("") || '<div class="muted text-xs">Empty set</div>') +
        '</div><div class="flex justify-between mt-10"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete Set</button><button type="button" class="btn btn-ghost btn-xs" data-insp-mode="raw">Edit as JSON</button></div>';
    }

    if (obj.type === "zset") {
      const arr = Array.isArray(obj.value) ? obj.value : [];
      return '<div class="rr-struct-add-bar"><input id="rrBrZScore" type="number" step="any" placeholder="Score" style="max-width:95px;" /><input id="rrBrZMem" placeholder="Member name" /><button type="button" class="btn btn-sm" id="rrBrZAddBtn">+ ZADD</button></div>' +
        '<div style="max-height:310px;overflow-y:auto;">' +
        (arr.map((it, i) =>
          '<div class="rr-struct-row"><span class="badge b-brand">#' + (i + 1) + '</span><span class="rr-struct-val">' + esc(String(it.member)) + '</span><strong style="color:#fcd34d;">' + it.score + '</strong><button type="button" class="rr-ttl-chip" data-zset-incr="' + esc(String(it.member)) + '">+1</button><button type="button" class="btn btn-danger btn-xs" data-zset-rem="' + esc(String(it.member)) + '">✕</button></div>'
        ).join("") || '<div class="muted text-xs">Empty sorted set</div>') +
        '</div><div class="flex justify-between mt-10"><button type="button" class="btn btn-danger btn-sm" id="rrBrDelKeyBtn">🗑 Delete ZSet</button><button type="button" class="btn btn-ghost btn-xs" data-insp-mode="raw">Edit as JSON</button></div>';
    }
    return '<div class="rr-br-json-view">' + esc(String(obj.value ?? "")) + "</div>";
  }

  function renderInspector() {
    const box = document.getElementById("rrBrInspBody");
    if (!box) return;
    if (!activeKeyObj) return renderEmptyInspector();
    const o = activeKeyObj;
    const isPin = pinnedKeys.some((p) => p.db === o.db && p.key === o.key);

    box.innerHTML =
      '<div class="rr-insp-enter">' +
        '<div class="rr-insp-header">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="flex items-center gap-6 wrap mb-4">' +
              '<span class="badge b-purple">' + esc(String(o.type).toUpperCase()) + "</span>" +
              '<span class="badge b-cyan mono">' + fmtBytes(o.memBytes) + " · len " + o.length + "</span>" +
              '<span class="badge b-green mono">' + esc(o.encoding || "raw") + "</span>" +
            "</div>" +
            '<div class="mono" style="font-size:13.5px;font-weight:820;color:var(--green);word-break:break-all;">' + esc(o.key) + "</div>" +
          "</div>" +
          '<div id="rrBrTtlRingHost">' + ttlRingSvg(o.ttl, ttlInitialMax) + "</div>" +
        "</div>" +

        // Action Pills Row
        '<div class="flex justify-between items-center wrap gap-6 mb-10">' +
          '<div class="chips">' +
            '<button type="button" class="chip' + (inspMode === "visual" ? " active" : "") + '" data-insp-mode="visual">Visual Studio</button>' +
            '<button type="button" class="chip' + (inspMode === "raw" ? " active" : "") + '" data-insp-mode="raw">Raw / JSON</button>' +
          "</div>" +
          '<div class="flex gap-4 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrBrPinBtn">' + (isPin ? "★ Pinned" : "☆ Pin") + "</button>" +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrBrCopyKeyBtn">Copy Val</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrBrRenBtn">Rename</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrBrCloneBtn">Clone</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrBrDlKeyBtn">⬇</button>' +
          "</div>" +
        "</div>" +

        // Quick TTL Studio Bar
        '<div class="rr-ttl-bar">' +
          '<span class="mono text-xs muted">TTL:</span>' +
          '<button type="button" class="rr-ttl-chip" data-quick-ttl="60">60s</button>' +
          '<button type="button" class="rr-ttl-chip" data-quick-ttl="600">10m</button>' +
          '<button type="button" class="rr-ttl-chip" data-quick-ttl="3600">1h</button>' +
          '<button type="button" class="rr-ttl-chip" data-quick-ttl="86400">24h</button>' +
          '<button type="button" class="rr-ttl-chip" data-quick-ttl="-1">∞ Persist</button>' +
          '<input id="rrBrTtlCustomIn" type="number" value="' + o.ttl + '" style="width:76px;min-height:26px;padding:2px 6px;font-size:11.5px;font-family:var(--mono);" />' +
          '<button type="button" class="btn btn-cyan btn-xs" id="rrBrTtlSetBtn">Set</button>' +
        "</div>" +

        renderVisualStructureEditor(o) +
      "</div>";
  }

  function startTtlTicker() {
    if (ttlTickTimer) return;
    ttlTickTimer = setInterval(() => {
      if (!activeKeyObj || Number(activeKeyObj.ttl) <= 0) return;
      const tab = document.getElementById("tab-browser");
      if (!tab || tab.classList.contains("hidden")) return;
      activeKeyObj.ttl = Math.max(0, Number(activeKeyObj.ttl) - 1);
      const host = document.getElementById("rrBrTtlRingHost");
      if (host) host.innerHTML = ttlRingSvg(activeKeyObj.ttl, ttlInitialMax);
    }, 1000);
  }

  async function scanKeyspace(append) {
    mountBrowserStudio();
    syncDbDropdown();
    const gen = ++scanGeneration;
    const nid = window.state && window.state.activeNodeId;
    const targetDb = db;
    if (!nid) {
      allKeys = [];
      renderHudAndTree();
      renderKeyList();
      return;
    }

    const reqPat = activePrefix ? (activePrefix + delimiter + "*") : (pattern || "*");
    if (!append) {
      cursor = "0";
      selectedKeys.clear();
      updateBulkDock();
    }

    try {
      const [scanRes, pinRes] = await Promise.all([
        window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/scan", {
          method: "POST",
          body: { db: targetDb, pattern: reqPat, cursor: append ? cursor : "0", count: 100, type: typeFilter, ttlFilter, sortBy, delimiter }
        }),
        append ? Promise.resolve(null) : window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/bookmarks").catch(() => null)
      ]);
      if (gen !== scanGeneration || (window.state && window.state.activeNodeId !== nid) || db !== targetDb) return;
      if (pinRes && Array.isArray(pinRes.pins)) pinnedKeys = pinRes.pins;
      dbsize = scanRes.dbsize || 0;
      cursor = scanRes.nextCursor || "0";
      if (append) {
        const seen = new Set(allKeys.map((x) => x.key));
        for (const it of (scanRes.items || [])) if (!seen.has(it.key)) allKeys.push(it);
      } else {
        allKeys = scanRes.items || [];
      }
      summary = scanRes.summary || summary;
      treeData = scanRes.tree || treeData;
      renderHudAndTree();
      renderKeyList();
    } catch (err) {
      if (gen !== scanGeneration || (window.state && window.state.activeNodeId !== nid)) return;
      const body = document.getElementById("rrBrListBody");
      if (body) body.innerHTML = '<div class="alert alert-err" style="margin:8px;">' + esc(err.message) + "</div>";
    }
  }

  async function inspectKey(keyName, keyDb) {
    const gen = ++inspectGeneration;
    const nid = window.state && window.state.activeNodeId;
    if (!nid || !keyName) return;
    const targetDb = keyDb !== undefined ? Number(keyDb) : db;
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", {
        method: "POST",
        body: { op: "key_get", payload: { db: targetDb, key: keyName } }
      });
      if (gen !== inspectGeneration || (window.state && window.state.activeNodeId !== nid)) return;
      activeKeyObj = r.data;
      ttlInitialMax = Math.max(60, Number(activeKeyObj.ttl > 0 ? activeKeyObj.ttl : 3600));
      renderKeyList();
      renderInspector();
    } catch (err) {
      if (gen !== inspectGeneration) return;
      window.toast(err.message, { type: "error" });
    }
  }

  async function runGranularMutation(payload) {
    const nid = window.state && window.state.activeNodeId;
    if (!nid || !activeKeyObj) return;
    try {
      await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/key-mutate", {
        method: "POST",
        body: Object.assign({ db: activeKeyObj.db, key: activeKeyObj.key }, payload)
      });
      window.toast("Updated live in Redis!", { type: "success" });
      await inspectKey(activeKeyObj.key, activeKeyObj.db);
    } catch (err) { window.toast(err.message, { type: "error" }); }
  }

  function openDiffModal() {
    if (!activeKeyObj) return window.toast("Select a key first to compare", { type: "warning" });
    const old = document.getElementById("rrBrDiffModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrBrDiffModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>Side-by-Side Key Diff Comparator</h3><button type="button" class="btn btn-ghost btn-sm" id="rrDfClose">✕</button></div>' +
        '<div class="grid grid-2 mb-10" style="gap:10px;">' +
          '<div class="field"><label>Source Key (DB ' + activeKeyObj.db + ')</label><input id="rrDfLeft" class="mono" value="' + esc(activeKeyObj.key) + '" readonly /></div>' +
          '<div class="field"><label>Compare Against Key (Same or Cross-DB)</label><div class="flex gap-6"><input id="rrDfRight" class="mono" placeholder="Enter target key name..." style="flex:1;" /><input id="rrDfRightDb" type="number" min="0" max="31" value="' + activeKeyObj.db + '" style="width:68px;" /></div></div>' +
        "</div>" +
        '<button type="button" class="btn btn-cyan btn-sm mb-12" id="rrDfRun">⇄ Compare Keys</button>' +
        '<div id="rrDfOut" style="max-height:320px;overflow:auto;border-radius:10px;background:rgba(4,7,13,0.9);border:1px solid rgba(255,255,255,0.1);padding:10px;" class="muted text-xs">Enter a second key and click Compare Keys to inspect side-by-side line differences.</div>' +
      "</div>";
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
    m.querySelector("#rrDfClose").addEventListener("click", () => m.remove());
    m.querySelector("#rrDfRun").addEventListener("click", async () => {
      const nid = window.state && window.state.activeNodeId;
      const rightKey = m.querySelector("#rrDfRight").value.trim();
      const rightDb = Number(m.querySelector("#rrDfRightDb").value || activeKeyObj.db);
      if (!rightKey) return window.toast("Enter a target key name", { type: "warning" });
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/diff", {
          method: "POST",
          body: { leftDb: activeKeyObj.db, leftKey: activeKeyObj.key, rightDb, rightKey }
        });
        const d = r.diff;
        m.querySelector("#rrDfOut").innerHTML =
          '<div class="mb-8 flex gap-6 wrap"><span class="badge ' + (d.identical ? "b-green" : "b-amber") + '">' + (d.identical ? "IDENTICAL" : (d.changedLines + " LINE(S) DIFFER")) + '</span><span class="badge b-cyan">RAM Delta: ' + (d.memDeltaBytes >= 0 ? "+" : "") + d.memDeltaBytes + " B</span></div>" +
          (d.diffLines || []).map((l) =>
            '<div class="rr-diff-line d-' + esc(l.status) + '"><span class="muted">' + l.line + "</span><span>" + esc(l.left) + "</span><span>" + esc(l.right) + "</span></div>"
          ).join("");
      } catch (err) { m.querySelector("#rrDfOut").innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>"; }
    });
  }

  function openKeyCodeModal() {
    if (!activeKeyObj) return window.toast("Select a key first", { type: "warning" });
    const o = activeKeyObj;
    const readCmd = o.type === "hash" ? "hgetall" : o.type === "list" ? "lrange" : o.type === "set" ? "smembers" : o.type === "zset" ? "zrange" : "get";
    const extraArgs = o.type === "list" ? ", 0, -1" : o.type === "zset" ? ', 0, -1, "WITHSCORES"' : "";
    const sdkCode = 'const { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis();\n\nconst data = await redis.' + readCmd + "(" + JSON.stringify(o.key) + extraArgs + ");\nconsole.log(data);";
    if (typeof window.copyText === "function") window.copyText(sdkCode);
    window.toast("Copied redrelay-sdk snippet for " + o.key + "!", { type: "success" });
  }

  function bindBulkDockEvents(dock) {
    dock.querySelector("#rrBrBulkClrBtn").addEventListener("click", () => { selectedKeys.clear(); updateBulkDock(); renderKeyList(); });

    dock.querySelector("#rrBrBulkDelBtn").addEventListener("click", () => {
      const keys = Array.from(selectedKeys);
      const nid = window.state && window.state.activeNodeId;
      if (!keys.length || !nid) return;
      window.askConfirm({
        title: "Delete " + keys.length + " Selected Keys?",
        message: "Permanently deletes " + keys.length + " selected keys from DB " + db + ".",
        btnText: "Delete " + keys.length + " Keys",
        onConfirm: async () => {
          try {
            await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "key_delete", payload: { db, keys } } });
            window.toast("Deleted " + keys.length + " keys!", { type: "success" });
            selectedKeys.clear(); updateBulkDock(); scanKeyspace(false);
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    dock.querySelector("#rrBrBulkTtlBtn").addEventListener("click", () => {
      const keys = Array.from(selectedKeys);
      const nid = window.state && window.state.activeNodeId;
      if (!keys.length || !nid) return;
      const old = document.getElementById("rrBrBulkTtlMod");
      if (old) old.remove();
      const m = document.createElement("div");
      m.id = "rrBrBulkTtlMod"; m.className = "modal-bg";
      m.innerHTML = '<div class="modal" style="max-width:420px;"><div class="modal-head"><h3>Bulk TTL (' + keys.length + ' Keys)</h3><button type="button" class="btn btn-ghost btn-sm" id="rrBtClose">✕</button></div><div class="field"><label>Seconds (-1 = Persist Forever)</label><input id="rrBtSec" type="number" value="3600" /></div><div class="flex gap-6 wrap mb-12"><button type="button" class="rr-ttl-chip" data-bt="300">5m</button><button type="button" class="rr-ttl-chip" data-bt="3600">1h</button><button type="button" class="rr-ttl-chip" data-bt="86400">24h</button><button type="button" class="rr-ttl-chip" data-bt="-1">∞ Persist</button></div><button type="button" class="btn btn-block" id="rrBtApply">Apply TTL to ' + keys.length + " Keys</button></div>";
      document.body.appendChild(m);
      m.addEventListener("click", (e) => { if (e.target === m) m.remove(); const bt = e.target.closest("[data-bt]"); if (bt) m.querySelector("#rrBtSec").value = bt.getAttribute("data-bt"); });
      m.querySelector("#rrBtClose").addEventListener("click", () => m.remove());
      m.querySelector("#rrBtApply").addEventListener("click", async () => {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/bulk-ttl", { method: "POST", body: { db, keys, ttl: Number(m.querySelector("#rrBtSec").value) } });
          m.remove();
          window.toast("Updated TTL on " + keys.length + " keys!", { type: "success" });
          scanKeyspace(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
      });
    });

    dock.querySelector("#rrBrBulkCopyBtn").addEventListener("click", () => {
      const keys = Array.from(selectedKeys);
      const nid = window.state && window.state.activeNodeId;
      if (!keys.length || !nid) return;
      const old = document.getElementById("rrBrBulkCopyMod");
      if (old) old.remove();
      const m = document.createElement("div");
      m.id = "rrBrBulkCopyMod"; m.className = "modal-bg";
      m.innerHTML = '<div class="modal" style="max-width:420px;"><div class="modal-head"><h3>Copy ' + keys.length + ' Keys to DB</h3><button type="button" class="btn btn-ghost btn-sm" id="rrBcClose">✕</button></div><div class="field"><label>Target DB Index (0–31)</label><input id="rrBcDb" type="number" min="0" max="31" value="' + ((db + 1) % 32) + '" /></div><div class="field"><label>Optional Prefix (e.g. backup:)</label><input id="rrBcPfx" placeholder="Optional prefix" /></div><button type="button" class="btn btn-block" id="rrBcRun">Copy Keys Now</button></div>';
      document.body.appendChild(m);
      m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
      m.querySelector("#rrBcClose").addEventListener("click", () => m.remove());
      m.querySelector("#rrBcRun").addEventListener("click", async () => {
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/bulk-copy", { method: "POST", body: { fromDb: db, toDb: Number(m.querySelector("#rrBcDb").value), keys, prefixAdd: m.querySelector("#rrBcPfx").value.trim() } });
          m.remove();
          window.toast("Copied " + r.copied + " keys!", { type: "success" });
        } catch (err) { window.toast(err.message, { type: "error" }); }
      });
    });

    dock.querySelector("#rrBrBulkExpBtn").addEventListener("click", async () => {
      const keys = Array.from(selectedKeys);
      const nid = window.state && window.state.activeNodeId;
      if (!keys.length || !nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/bulk-export", { method: "POST", body: { db, keys } });
        const blob = new Blob([JSON.stringify({ exportedAt: r.exportedAt, records: r.records }, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = r.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        window.toast("Exported " + r.count + " selected keys!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const tBtn = e.target.closest("[data-br-type]");
      if (tBtn) {
        typeFilter = tBtn.getAttribute("data-br-type");
        root.querySelectorAll("[data-br-type]").forEach((b) => b.classList.toggle("active", b === tBtn));
        return scanKeyspace(false);
      }

      const tp = e.target.closest("[data-tree-prefix]");
      if (tp) {
        activePrefix = tp.getAttribute("data-tree-prefix") || null;
        return scanKeyspace(false);
      }

      if (e.target && e.target.id === "rrBrClrPrefixBtn") { activePrefix = null; return scanKeyspace(false); }
      if (e.target && e.target.id === "rrBrEmptyAddBtn") { const b = document.getElementById("openNewKeyBtn"); if (b) b.click(); return; }
      if (e.target && e.target.id === "rrBrEmptySeedBtn") { document.getElementById("rrBrSeedBtn").click(); return; }

      const pinOpen = e.target.closest("[data-pin-open-key]");
      if (pinOpen) {
        const pDb = Number(pinOpen.getAttribute("data-pin-open-db"));
        const pKey = pinOpen.getAttribute("data-pin-open-key");
        if (pDb !== db) { db = pDb; syncDbDropdown(); await scanKeyspace(false); }
        return inspectKey(pKey, pDb);
      }

      const chk = e.target.closest("[data-br-chk]");
      if (chk) {
        e.stopPropagation();
        const item = allKeys[Number(chk.getAttribute("data-br-chk"))];
        if (item) {
          if (chk.checked) selectedKeys.add(item.key); else selectedKeys.delete(item.key);
          updateBulkDock();
        }
        return;
      }

      const row = e.target.closest("[data-br-idx]");
      if (row) {
        const item = allKeys[Number(row.getAttribute("data-br-idx"))];
        if (item) return inspectKey(item.key, db);
      }

      const im = e.target.closest("[data-insp-mode]");
      if (im) { inspMode = im.getAttribute("data-insp-mode"); return renderInspector(); }

      const qttl = e.target.closest("[data-quick-ttl]");
      if (qttl && activeKeyObj) {
        const sec = Number(qttl.getAttribute("data-quick-ttl"));
        const nid = window.state && window.state.activeNodeId;
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "key_ttl", payload: { db: activeKeyObj.db, key: activeKeyObj.key, ttl: sec } } });
          window.toast(sec < 0 ? "Key is now persistent (∞)!" : ("TTL set to " + sec + "s!"), { type: "success" });
          await inspectKey(activeKeyObj.key, activeKeyObj.db);
          scanKeyspace(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      if (e.target && e.target.id === "rrBrTtlSetBtn" && activeKeyObj) {
        const sec = Number(document.getElementById("rrBrTtlCustomIn").value);
        const nid = window.state && window.state.activeNodeId;
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "key_ttl", payload: { db: activeKeyObj.db, key: activeKeyObj.key, ttl: sec } } });
          window.toast("TTL updated!", { type: "success" });
          await inspectKey(activeKeyObj.key, activeKeyObj.db);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      // Granular live data structure mutations
      const sIncr = e.target.closest("[data-str-incr]");
      if (sIncr) return runGranularMutation({ action: "str_incr", delta: Number(sIncr.getAttribute("data-str-incr")) });
      if (e.target && e.target.id === "rrBrHashAddBtn") {
        return runGranularMutation({ action: "hash_set", field: document.getElementById("rrBrHashF").value.trim(), value: document.getElementById("rrBrHashV").value });
      }
      const hDel = e.target.closest("[data-hash-del]");
      if (hDel) return runGranularMutation({ action: "hash_del", field: hDel.getAttribute("data-hash-del") });
      const lPush = e.target.closest("[data-list-push]");
      if (lPush) return runGranularMutation({ action: "list_push", direction: lPush.getAttribute("data-list-push"), value: document.getElementById("rrBrListV").value });
      const lRem = e.target.closest("[data-list-rem]");
      if (lRem) return runGranularMutation({ action: "list_rem", value: lRem.getAttribute("data-list-rem") });
      if (e.target && e.target.id === "rrBrSetAddBtn") return runGranularMutation({ action: "set_add", member: document.getElementById("rrBrSetM").value.trim() });
      const sRem = e.target.closest("[data-set-rem]");
      if (sRem) return runGranularMutation({ action: "set_rem", member: sRem.getAttribute("data-set-rem") });
      if (e.target && e.target.id === "rrBrZAddBtn") {
        return runGranularMutation({ action: "zset_add", score: Number(document.getElementById("rrBrZScore").value), member: document.getElementById("rrBrZMem").value.trim() });
      }
      const zIncr = e.target.closest("[data-zset-incr]");
      if (zIncr) return runGranularMutation({ action: "zset_incr", delta: 1, member: zIncr.getAttribute("data-zset-incr") });
      const zRem = e.target.closest("[data-zset-rem]");
      if (zRem) return runGranularMutation({ action: "zset_rem", member: zRem.getAttribute("data-zset-rem") });

      // Raw Save / Format / Pin / Copy / Download / Delete / Rename / Clone
      if (e.target && e.target.id === "rrBrPrettyBtn") {
        const ta = document.getElementById("rrBrRawTa");
        try { ta.value = JSON.stringify(JSON.parse(ta.value), null, 2); window.toast("Formatted JSON", { type: "info" }); }
        catch { window.toast("Value is not valid JSON", { type: "warning" }); }
        return;
      }
      if (e.target && e.target.id === "rrBrMinBtn") {
        const ta = document.getElementById("rrBrRawTa");
        try { ta.value = JSON.stringify(JSON.parse(ta.value)); window.toast("Minified JSON", { type: "info" }); }
        catch { window.toast("Value is not valid JSON", { type: "warning" }); }
        return;
      }
      if (e.target && e.target.id === "rrBrSaveRawBtn" && activeKeyObj) {
        const nid = window.state && window.state.activeNodeId;
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", {
            method: "POST",
            body: { op: "key_set", payload: { db: activeKeyObj.db, key: activeKeyObj.key, type: activeKeyObj.type, ttl: activeKeyObj.ttl, value: document.getElementById("rrBrRawTa").value } }
          });
          window.toast("Saved changes live!", { type: "success" });
          await inspectKey(activeKeyObj.key, activeKeyObj.db);
          scanKeyspace(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }
      if (e.target && e.target.id === "rrBrPinBtn" && activeKeyObj) {
        const nid = window.state && window.state.activeNodeId;
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/bookmarks", { method: "POST", body: { db: activeKeyObj.db, key: activeKeyObj.key, type: activeKeyObj.type } });
          pinnedKeys = r.pins || [];
          window.toast(r.pinned ? "Pinned key to Cloud!" : "Unpinned key", { type: "info" });
          renderHudAndTree(); renderKeyList(); renderInspector();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }
      if (e.target && e.target.id === "rrBrCopyKeyBtn" && activeKeyObj) {
        const txt = typeof activeKeyObj.value === "object" ? JSON.stringify(activeKeyObj.value, null, 2) : String(activeKeyObj.value ?? "");
        if (typeof window.copyText === "function") window.copyText(txt);
        return;
      }
      if (e.target && e.target.id === "rrBrDlKeyBtn" && activeKeyObj) {
        const blob = new Blob([JSON.stringify(activeKeyObj, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = activeKeyObj.key.replace(/[^a-zA-Z0-9._-]/g, "_") + ".json"; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        return;
      }
      if (e.target && e.target.id === "rrBrRenBtn" && activeKeyObj) {
        if (window.state) window.state.currentInspKey = { db: activeKeyObj.db, key: activeKeyObj.key, type: activeKeyObj.type };
        const b = document.getElementById("inspRenameBtn"); if (b) b.click();
        return;
      }
      if (e.target && e.target.id === "rrBrCloneBtn" && activeKeyObj) {
        if (window.state) window.state.currentInspKey = { db: activeKeyObj.db, key: activeKeyObj.key, type: activeKeyObj.type };
        const b = document.getElementById("inspCloneBtn"); if (b) b.click();
        return;
      }
      if (e.target && e.target.id === "rrBrDelKeyBtn" && activeKeyObj) {
        const o = activeKeyObj;
        const nid = window.state && window.state.activeNodeId;
        window.askConfirm({
          title: "Delete Key?",
          message: 'Permanently delete "' + o.key + '" from DB ' + o.db + "?",
          btnText: "Delete Key",
          onConfirm: async () => {
            try {
              await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "key_delete", payload: { db: o.db, key: o.key } } });
              activeKeyObj = null;
              window.toast("Key deleted!", { type: "success" });
              renderEmptyInspector();
              scanKeyspace(false);
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrBrDbSel", "change", (e) => {
      db = Number(e.target.value || 0);
      if (document.getElementById("browserDb")) document.getElementById("browserDb").value = String(db);
      activePrefix = null; activeKeyObj = null; renderEmptyInspector(); scanKeyspace(false);
    });
    on("rrBrPatIn", "keydown", (e) => { if (e.key === "Enter") { pattern = e.target.value.trim() || "*"; activePrefix = null; scanKeyspace(false); } });
    on("rrBrPatClrBtn", "click", () => { document.getElementById("rrBrPatIn").value = "*"; pattern = "*"; activePrefix = null; scanKeyspace(false); });
    on("rrBrTtlSel", "change", (e) => { ttlFilter = e.target.value; scanKeyspace(false); });
    on("rrBrSortSel", "change", (e) => { sortBy = e.target.value; scanKeyspace(false); });
    on("rrBrDelimSel", "change", (e) => { delimiter = e.target.value; activePrefix = null; scanKeyspace(false); });
    on("rrBrScanBtn", "click", () => { pattern = document.getElementById("rrBrPatIn").value.trim() || "*"; scanKeyspace(false); });
    on("rrBrLoadMoreBtn", "click", () => scanKeyspace(true));
    on("rrBrNewKeyBtn", "click", () => { if (document.getElementById("browserDb")) document.getElementById("browserDb").value = String(db); if (typeof window.openModal === "function") window.openModal("newKeyModal"); });
    on("rrBrAnalyzeBtn", "click", () => { if (typeof window.openAnalyzeDb === "function") window.openAnalyzeDb(db); });
    on("rrBrDiffBtn", "click", openDiffModal);
    on("rrBrCodeBtn", "click", openKeyCodeModal);

    on("rrBrSeedBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Link or select an online node first", { type: "warning" });
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/browser/seed-demo", { method: "POST", body: { db } });
        window.toast("Seeded " + r.created + " sample keys (String, Hash, List, Set, ZSet · 10m TTL)!", { type: "success" });
        scanKeyspace(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrBrTreeTogBtn", "click", () => {
      treeCollapsed = !treeCollapsed;
      document.getElementById("rrBrStage").classList.toggle("tree-collapsed", treeCollapsed);
    });

    on("rrBrAutoSel", "change", (e) => {
      liveAutoSec = Number(e.target.value || 0);
      clearInterval(liveAutoTimer); liveAutoTimer = null;
      if (liveAutoSec > 0) {
        liveAutoTimer = setInterval(() => {
          const tab = document.getElementById("tab-browser");
          if (tab && !tab.classList.contains("hidden")) scanKeyspace(false);
        }, liveAutoSec * 1000);
        window.toast("Live Keyspace refresh enabled (" + liveAutoSec + "s)", { type: "info" });
      }
    });

    on("rrBrZenBtn", "click", () => {
      const tab = document.getElementById("tab-browser");
      const isZen = tab.classList.toggle("rr-br-zen");
      document.getElementById("rrBrZenBtn").textContent = isZen ? "✕ Exit Zen" : "⛶ Zen";
    });

    on("rrBrSelAllChk", "change", (e) => {
      selectedKeys.clear();
      if (e.target.checked) allKeys.forEach((k) => selectedKeys.add(k.key));
      updateBulkDock();
      renderKeyList();
    });

    // Seamless Arrow Up / Arrow Down Keyboard Keyspace Browsing!
    document.addEventListener("keydown", (e) => {
      const tab = document.getElementById("tab-browser");
      if (!tab || tab.classList.contains("hidden") || !allKeys.length) return;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.target && e.target.closest && e.target.closest('input, textarea, select, button, a, [contenteditable="true"], [role="listbox"]')) return;
      const list = document.getElementById("rrBrListBody");
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && list && !list.contains(activeEl)) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const curIdx = activeKeyObj ? allKeys.findIndex((k) => k.key === activeKeyObj.key) : -1;
        const nextIdx = e.key === "ArrowDown"
          ? Math.min(allKeys.length - 1, curIdx + 1)
          : Math.max(0, curIdx - 1);
        if (allKeys[nextIdx]) inspectKey(allKeys[nextIdx].key, db);
      }
    });
  }

  // Override legacy loadKeys cleanly so opening Data Browser always uses v4.7 Pro Studio
  window.loadKeys = async function v47LoadBrowserStudio(append) {
    const legDb = document.getElementById("browserDb");
    if (legDb && legDb.value !== "") db = Number(legDb.value);
    await scanKeyspace(Boolean(append));
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "browser") window.loadKeys(false);
  }, 80);
})();
