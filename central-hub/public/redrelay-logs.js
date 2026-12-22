(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "activity";
  let activeRange = "24h";
  let autoRefreshOn = false;
  let autoRefreshTimer = null;

  let analyticsCache = null;
  let activityState = { page: 1, limit: 35, total: 0, pages: 1, category: "ALL", level: "ALL", nodeId: "ALL", q: "", rows: [] };
  let errorState = { page: 1, limit: 35, total: 0, pages: 1, source: "ALL", statusGroup: "ALL", resolved: "open", nodeId: "ALL", q: "", viewMode: "grouped", groups: [], rows: [] };
  let sseState = { cat: "ALL", q: "", paused: false, autoScroll: true, lines: [] };
  let debounceTimer = null;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));

  function fmtRelTime(iso) {
    if (!iso) return "--";
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 60) return diffSec + "s ago";
    if (diffSec < 3600) return Math.floor(diffSec / 60) + "m ago";
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + "h ago";
    return Math.floor(diffSec / 86400) + "d ago";
  }

  function classifySseLine(line) {
    const u = String(line || "").toUpperCase();
    if (u.includes("ERROR") || u.includes("FAIL") || u.includes("NOPERM") || u.includes("CRASH")) return { cls: "k-err", tag: "ERROR" };
    if (u.includes("THERMAL") || u.includes("WARN") || u.includes("FENCE")) return { cls: "k-warn", tag: "WARN" };
    if (u.includes("DELETE") || u.includes("FLUSH")) return { cls: "k-del", tag: "DELETE" };
    if (u.includes("WRITE_IN") || u.includes("SET")) return { cls: "k-write", tag: "WRITE" };
    if (u.includes("READ_OUT") || u.includes("GET")) return { cls: "k-read", tag: "READ" };
    if (u.includes("RENDER_PONG") || u.includes("PONG")) return { cls: "k-read", tag: "PONG" };
    return { cls: "k-sys", tag: "EVENT" };
  }

  function downloadFile(filename, mime, content) {
    const blob = new Blob([content], { type: mime || "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function mountLogsCommandCenter() {
    const tab = document.getElementById("tab-logs");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-log-upgraded");

    const root = document.createElement("div");
    root.id = "rrLogsProRoot";
    root.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-log-hero">' +
        '<div class="rr-log-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-cyan">Observability &amp; Logs</span>' +
              '<span class="rr-log-beacon" id="rrLogHeroBeacon"><i></i><span id="rrLogHeroStatusTxt">LOADING TELEMETRY...</span></span>' +
              '<span class="badge b-purple" id="rrLogDbStatusBadge">MONGODB READY</span>' +
            "</div>" +
            "<h3>Activity Ledger, Deduplicated Error Tracker &amp; Live SSE Stream</h3>" +
            "<p>Search indexed 90-day MongoDB audit logs, triage grouped error fingerprints with stack traces, trace any request by Correlation ID, and stream live device telemetry in real time.</p>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<div class="rr-log-range-bar" role="group" aria-label="Time Range">' +
              '<button type="button" class="rr-log-range-btn" data-log-range="1h">1H</button>' +
              '<button type="button" class="rr-log-range-btn active" data-log-range="24h">24H</button>' +
              '<button type="button" class="rr-log-range-btn" data-log-range="7d">7D</button>' +
              '<button type="button" class="rr-log-range-btn" data-log-range="30d">30D</button>' +
              '<button type="button" class="rr-log-range-btn" data-log-range="all">ALL</button>' +
            "</div>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrLogAutoRefBtn">â—‹ Auto 10s</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrLogExportCsvBtn">â¬‡ CSV</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrLogExportJsonBtn">â¬‡ JSON</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrLogRefreshAllBtn" title="Refresh All" aria-label="Refresh Logs">â†»</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. 6-CELL KPI STRIP
      '<div class="rr-log-kpi-grid">' +
        '<div class="rr-log-kpi"><div class="rr-log-kpi-lbl">Activity Events</div><div class="rr-log-kpi-val" id="rrLogKpiAct">0</div><div class="rr-log-kpi-sub" id="rrLogKpiActSub">Total 90d: 0</div></div>' +
        '<div class="rr-log-kpi" id="rrLogKpiErrCard"><div class="rr-log-kpi-lbl">Open Errors</div><div class="rr-log-kpi-val" id="rrLogKpiErr">0</div><div class="rr-log-kpi-sub" id="rrLogKpiErrSub">Range: 0 Â· Rate: 0%</div></div>' +
        '<div class="rr-log-kpi"><div class="rr-log-kpi-lbl">Warn / Critical</div><div class="rr-log-kpi-val" id="rrLogKpiWarn">0</div><div class="rr-log-kpi-sub" id="rrLogKpiAlerts">Open Alerts: 0</div></div>' +
        '<div class="rr-log-kpi"><div class="rr-log-kpi-lbl">Active Sessions</div><div class="rr-log-kpi-val" id="rrLogKpiSess">0</div><div class="rr-log-kpi-sub" id="rrLogKpiNodes">Linked Nodes: 0</div></div>' +
        '<div class="rr-log-kpi"><div class="rr-log-kpi-lbl">DBs &amp; Tokens</div><div class="rr-log-kpi-val" id="rrLogKpiDbs">0 / 0</div><div class="rr-log-kpi-sub" id="rrLogKpiCfgs">Saved Configs: 0</div></div>' +
        '<div class="rr-log-kpi"><div class="rr-log-kpi-lbl">Live SSE Buffer</div><div class="rr-log-kpi-val" id="rrLogKpiSse">0</div><div class="rr-log-kpi-sub" id="rrLogKpiSseSub">Stream Live</div></div>' +
      "</div>" +

      // 3. SUB-TAB NAVIGATION
      '<div class="rr-log-subtabs" role="tablist" aria-label="Log Sections">' +
        '<button type="button" class="rr-log-subtab active" data-log-sub="activity">Activity Ledger <span class="rr-log-cnt" id="rrLogCntAct">0</span></button>' +
        '<button type="button" class="rr-log-subtab" data-log-sub="errors">Error Tracker <span class="rr-log-cnt danger" id="rrLogCntErr">0</span></button>' +
        '<button type="button" class="rr-log-subtab" data-log-sub="sse">Live Node Stream (SSE) <span class="rr-log-cnt ok" id="rrLogCntSse">LIVE</span></button>' +
        '<button type="button" class="rr-log-subtab" data-log-sub="tracer">Correlation Tracer</button>' +
        '<button type="button" class="rr-log-subtab" data-log-sub="insights">Insights &amp; Retention</button>' +
      "</div>" +

      // 4. PANE 1: ACTIVITY LEDGER
      '<div data-log-pane="activity">' +
        '<div class="rr-log-chart-card">' +
          '<div class="flex justify-between items-center wrap gap-8">' +
            '<span class="card-title" style="margin:0;">Event &amp; Error Volume Timeline</span>' +
            '<div class="flex gap-8 wrap" style="font-size:11px;font-family:var(--mono);">' +
              '<span><i class="rr-log-lvl-dot info"></i>Activity</span>' +
              '<span><i class="rr-log-lvl-dot warn"></i>Warnings</span>' +
              '<span><i class="rr-log-lvl-dot error"></i>Errors</span>' +
            "</div>" +
          "</div>" +
          '<div class="rr-log-chart-wrap"><canvas id="rrLogVolCanvas" class="rr-log-chart-canvas" aria-label="Activity and Error Volume Histogram"></canvas></div>' +
        "</div>" +
        '<div class="card">' +
          '<div class="rr-log-toolbar">' +
            '<input id="rrLogActSearch" placeholder="Search action, message, IP, actor, correlationId..." />' +
            '<select id="rrLogActCatSel" aria-label="Filter Category"><option value="ALL">All Categories</option><option value="AUTH">AUTH</option><option value="SESSION">SESSION</option><option value="PASSWORD">PASSWORD</option><option value="TOKEN">TOKEN</option><option value="DB">DB</option><option value="DEVICE">DEVICE</option><option value="CONFIG">CONFIG</option><option value="CLI">CLI</option><option value="BACKUP">BACKUP</option><option value="SYSTEM">SYSTEM</option></select>' +
            '<select id="rrLogActLvlSel" aria-label="Filter Level"><option value="ALL">All Levels</option><option value="info">Info</option><option value="warn">Warning</option><option value="error">Error</option></select>' +
            '<select id="rrLogActNodeSel" aria-label="Filter Node"><option value="ALL">All Nodes</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrLogActResetBtn">Reset</button>' +
          "</div>" +
          '<div class="rr-log-table-wrap">' +
            '<table><thead><tr><th>Time</th><th>Category</th><th>Action</th><th>Actor / IP</th><th>Details &amp; Trace</th><th style="width:76px;">Inspect</th></tr></thead>' +
            '<tbody id="rrLogActBody"><tr><td colspan="6" class="muted">Loading MongoDB activity logs...</td></tr></tbody></table>' +
          "</div>" +
          '<div class="rr-log-pager">' +
            '<span id="rrLogActPageInfo">Showing 0 records</span>' +
            '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrLogActPrevBtn">â† Prev</button><button type="button" class="btn btn-ghost btn-xs" id="rrLogActNextBtn">Next â†’</button></div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 5. PANE 2: ERROR TRACKER
      '<div data-log-pane="errors" class="hidden">' +
        '<div class="card">' +
          '<div class="flex justify-between items-center wrap gap-8 mb-12">' +
            '<div class="chips" id="rrLogErrViewChips">' +
              '<button type="button" class="chip active" data-err-view="grouped">Grouped Fingerprints</button>' +
              '<button type="button" class="chip" data-err-view="raw">Raw Error Stream</button>' +
            "</div>" +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="btn btn-cyan btn-xs" id="rrLogErrResolveAllBtn">âœ“ Resolve All Open</button>' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrLogErrClearAllBtn">ðŸ—‘ Clear All Errors</button>' +
            "</div>" +
          "</div>" +
          '<div class="rr-log-toolbar">' +
            '<input id="rrLogErrSearch" placeholder="Search error message, code, endpoint, stack..." />' +
            '<select id="rrLogErrSrcSel" aria-label="Filter Error Source"><option value="ALL">All Sources</option><option value="hub">Hub</option><option value="gateway">Gateway</option><option value="agent">Agent</option><option value="ws">WebSocket</option><option value="auth">Auth</option><option value="db">MongoDB</option></select>' +
            '<select id="rrLogErrStatusSel" aria-label="Filter HTTP Status"><option value="ALL">All HTTP Codes</option><option value="4xx">4xx Client</option><option value="5xx">5xx Server</option></select>' +
            '<select id="rrLogErrResSel" aria-label="Filter Resolution"><option value="open">Open Only</option><option value="all">Open + Resolved</option><option value="resolved">Resolved Only</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrLogErrResetBtn">Reset</button>' +
          "</div>" +
          '<div id="rrLogErrGroupedBox"></div>' +
          '<div id="rrLogErrRawWrap" class="hidden">' +
            '<div class="rr-log-table-wrap">' +
              '<table><thead><tr><th>Time</th><th>Source / HTTP</th><th>Endpoint</th><th>Message &amp; Trace</th><th>State</th><th>Actions</th></tr></thead>' +
              '<tbody id="rrLogErrBody"><tr><td colspan="6" class="muted">Zero errors recorded!</td></tr></tbody></table>' +
            "</div>" +
            '<div class="rr-log-pager">' +
              '<span id="rrLogErrPageInfo">Showing 0 errors</span>' +
              '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrLogErrPrevBtn">â† Prev</button><button type="button" class="btn btn-ghost btn-xs" id="rrLogErrNextBtn">Next â†’</button></div>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 6. PANE 3: LIVE NODE STREAM (SSE)
      '<div data-log-pane="sse" class="hidden">' +
        '<div class="card">' +
          '<div class="flex justify-between items-center wrap gap-8 mb-12">' +
            '<div class="chips" id="rrLogSseCatChips">' +
              '<button type="button" class="chip active" data-sse-cat="ALL">ALL</button>' +
              '<button type="button" class="chip" data-sse-cat="WRITE">WRITES</button>' +
              '<button type="button" class="chip" data-sse-cat="READ">READS</button>' +
              '<button type="button" class="chip" data-sse-cat="DELETE">DELETES</button>' +
              '<button type="button" class="chip" data-sse-cat="ERROR">ERRORS</button>' +
              '<button type="button" class="chip" data-sse-cat="WARN">WARN / THERMAL</button>' +
            "</div>" +
            '<div class="flex gap-6 wrap items-center">' +
              '<button type="button" class="btn btn-amber btn-xs" id="rrLogSsePauseBtn">â¸ Pause Feed</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrLogSseCopyBtn">Copy Visible</button>' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrLogSseClearBtn">Clear</button>' +
            "</div>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center mb-10">' +
            '<input id="rrLogSseFilterIn" placeholder="Live filter (keyword, DB:0, HTTP, IP)..." style="flex:1;min-width:220px;" />' +
            '<span class="badge b-cyan mono" id="rrLogSseNodeBadge">Active Node: --</span>' +
          "</div>" +
          '<div id="rrLogSseBox" class="rr-log-sse-term">Connecting to active node SSE audit stream...</div>' +
        "</div>" +
      "</div>" +

      // 7. PANE 4: CORRELATION TRACER
      '<div data-log-pane="tracer" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title"><span>End-to-End Request Correlation Tracer</span><span class="badge b-purple">AUDIT + ERROR MERGE</span></div>' +
          '<div class="flex gap-8 wrap mb-14">' +
            '<input id="rrLogTraceIn" class="mono" placeholder="Paste any correlationId (e.g. req_8a9f...) or click a trace badge in Activity/Errors" style="flex:1;min-width:240px;" />' +
            '<button type="button" class="btn btn-sm" id="rrLogTraceRunBtn">Trace Request â†’</button>' +
          "</div>" +
          '<div id="rrLogTraceResult" class="muted text-sm">Enter a Correlation ID above to reconstruct the full request lifecycle across Hub audit events and errors.</div>' +
        "</div>" +
      "</div>" +

      // 8. PANE 5: INSIGHTS & RETENTION
      '<div data-log-pane="insights" class="hidden">' +
        '<div class="rr-log-arch-card"><img src="/assets/logs-telemetry.svg" alt="RedRelay Telemetry Ingest, MongoDB TTL Indexes & Diagnostics Pipeline" loading="lazy" /></div>' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Activity Breakdown by Category</span><span class="badge b-cyan">SELECTED RANGE</span></div>' +
            '<div id="rrLogInsCatBox" class="muted text-sm">Loading breakdown...</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Errors by Source &amp; Top Actors</span><span class="badge b-purple">DIAGNOSTICS</span></div>' +
            '<div id="rrLogInsSrcBox" class="muted text-sm">Loading diagnostics...</div>' +
          "</div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>Safe Retention &amp; Storage Cleanup</span><span class="badge b-amber">OWNER SCOPED</span></div>' +
          '<div class="flex gap-8 wrap items-center">' +
            '<button type="button" class="btn btn-cyan btn-sm" data-log-purge="resolved_errors">Clean Resolved Errors</button>' +
            '<button type="button" class="btn btn-amber btn-sm" data-log-purge="old_errors">Purge Errors &gt; 14 Days</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-log-purge="old_activity">Purge Activity &gt; 30 Days</button>' +
          "</div>" +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindEvents(root);
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function populateNodeDropdown() {
    const sel = document.getElementById("rrLogActNodeSel");
    if (!sel) return;
    const prev = sel.value || "ALL";
    const nodes = (window.state && Array.isArray(window.state.nodes)) ? window.state.nodes : [];
    sel.innerHTML = '<option value="ALL">All Nodes</option>' +
      nodes.map((n) => '<option value="' + esc(n.nodeId) + '">' + esc(n.nodeName) + "</option>").join("");
    sel.value = nodes.some((n) => n.nodeId === prev) ? prev : "ALL";
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function switchSubTab(sub) {
    activeSubTab = sub || "activity";
    document.querySelectorAll(".rr-log-subtab").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-log-sub") === activeSubTab);
    });
    document.querySelectorAll("[data-log-pane]").forEach((p) => {
      p.classList.toggle("hidden", p.getAttribute("data-log-pane") !== activeSubTab);
    });
    if (activeSubTab === "activity") { drawVolumeChart(); loadActivityPage(); }
    else if (activeSubTab === "errors") loadErrorsPage();
    else if (activeSubTab === "sse") loadSseInitial();
    else if (activeSubTab === "insights") renderInsights();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function drawVolumeChart() {
    const c = document.getElementById("rrLogVolCanvas");
    if (!c || c.clientWidth === 0) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth;
    const h = c.clientHeight || 156;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const tl = (analyticsCache && Array.isArray(analyticsCache.timeline)) ? analyticsCache.timeline : [];
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    if (!tl.length) return;

    const maxV = Math.max(4, ...tl.map((b) => b.activity + b.errors)) * 1.18;
    const padL = 34, padR = 10, padT = 10, padB = 22;
    const gw = Math.max(40, w - padL - padR);
    const gh = Math.max(40, h - padT - padB);

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.12)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(String(Math.round(maxV - (maxV / 2) * i)), 4, y + 3);
    }

    const slotW = gw / tl.length;
    const barW = Math.max(6, Math.min(26, slotW * 0.56));
    tl.forEach((b, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const x = cx - barW / 2;
      const actH = (b.activity / maxV) * gh;
      const errH = (b.errors / maxV) * gh;
      const warnH = (b.warnings / maxV) * gh;

      if (actH > 0) {
        const g = ctx.createLinearGradient(0, padT + gh - actH, 0, padT + gh);
        g.addColorStop(0, "rgba(56,189,248,0.85)");
        g.addColorStop(1, "rgba(56,189,248,0.18)");
        ctx.fillStyle = g;
        ctx.fillRect(x, padT + gh - actH, barW, actH);
      }
      if (warnH > 0) {
        ctx.fillStyle = "rgba(245,158,11,0.85)";
        ctx.fillRect(x + barW * 0.15, padT + gh - warnH, barW * 0.7, Math.min(warnH, actH || warnH));
      }
      if (errH > 0) {
        ctx.fillStyle = "#ef4444";
        ctx.fillRect(x, padT + gh - actH - errH, barW, errH);
      }
      if (i % Math.max(1, Math.ceil(tl.length / 7)) === 0 || i === tl.length - 1) {
        ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
        ctx.textAlign = "center";
        ctx.fillText(b.label, cx, h - 5);
      }
    });
    ctx.textAlign = "left";
  }

  function hydrateAnalyticsUi() {
    const ov = (analyticsCache && analyticsCache.overview) || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    const openErr = Number(ov.unresolvedErrorsAll || 0);
    const beacon = document.getElementById("rrLogHeroBeacon");
    if (beacon) beacon.classList.toggle("has-err", openErr > 0);
    setTxt("rrLogHeroStatusTxt", openErr > 0 ? (openErr + " UNRESOLVED ERROR(S)") : "ALL SYSTEMS CLEAN Â· 0 OPEN ERRORS");

    const dbB = document.getElementById("rrLogDbStatusBadge");
    if (dbB) {
      const ok = Boolean(analyticsCache && analyticsCache.dbConnected);
      dbB.textContent = ok ? "MONGODB INDEXED" : "MONGODB DEGRADED";
      dbB.className = "badge " + (ok ? "b-green" : "b-red");
    }

    setTxt("rrLogKpiAct", Number(ov.rangeAuditCount || 0).toLocaleString());
    setTxt("rrLogKpiActSub", "Total 90d: " + Number(ov.totalAuditAll || 0).toLocaleString());
    setTxt("rrLogKpiErr", String(openErr));
    setTxt("rrLogKpiErrSub", "Range: " + (ov.rangeErrorCount || 0) + " Â· Rate: " + (ov.errorRatePct || 0) + "%");
    const errCard = document.getElementById("rrLogKpiErrCard");
    if (errCard) errCard.classList.toggle("is-alert", openErr > 0);

    setTxt("rrLogKpiWarn", String(ov.rangeWarnCount || 0));
    setTxt("rrLogKpiAlerts", "Open Alerts: " + (ov.openAlerts || 0));
    setTxt("rrLogKpiSess", String(ov.activeSessions || 0));
    setTxt("rrLogKpiNodes", "Linked Nodes: " + (ov.nodes || 0));
    setTxt("rrLogKpiDbs", (ov.databases || 0) + " / " + (ov.tokens || 0));
    setTxt("rrLogKpiCfgs", "Saved Configs: " + (ov.configs || 0));
    setTxt("rrLogKpiSse", String(sseState.lines.length));

    setTxt("rrLogCntAct", String(ov.totalAuditAll || 0));
    setTxt("rrLogCntErr", String(openErr));

    drawVolumeChart();
    if (activeSubTab === "insights") renderInsights();
  }

  async function loadAnalytics() {
    try {
      const qs = new URLSearchParams({ range: activeRange });
      if (activityState.nodeId && activityState.nodeId !== "ALL") qs.set("nodeId", activityState.nodeId);
      analyticsCache = await window.api("/api/logs/analytics?" + qs.toString());
      hydrateAnalyticsUi();
    } catch {}
  }

  async function loadActivityPage() {
    const tb = document.getElementById("rrLogActBody");
    if (!tb) return;
    try {
      const qs = new URLSearchParams({
        page: String(activityState.page),
        limit: String(activityState.limit),
        category: activityState.category,
        level: activityState.level,
        range: activeRange
      });
      if (activityState.nodeId && activityState.nodeId !== "ALL") qs.set("nodeId", activityState.nodeId);
      if (activityState.q) qs.set("q", activityState.q);
      const r = await window.api("/api/logs/activity?" + qs.toString());
      activityState.rows = r.logs || [];
      activityState.total = r.total || 0;
      activityState.pages = r.pages || 1;
      renderActivityTable();
    } catch (err) {
      tb.innerHTML = '<tr><td colspan="6" class="muted">Failed to load activity logs: ' + esc(err.message) + "</td></tr>";
    }
  }

  function renderActivityTable() {
    const tb = document.getElementById("rrLogActBody");
    if (!tb) return;
    const rows = activityState.rows;
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="6" class="muted">No activity events match the selected filters &amp; time window.</td></tr>';
    } else {
      tb.innerHTML = rows.map((l, idx) => {
        const lvl = l.level || "info";
        const bCls = lvl === "error" ? "b-red" : lvl === "warn" ? "b-amber" : (l.category === "TOKEN" || l.category === "PASSWORD") ? "b-purple" : "b-cyan";
        return '<tr data-act-idx="' + idx + '">' +
          '<td class="mono" style="white-space:nowrap;"><div>' + esc(new Date(l.timestamp).toLocaleTimeString()) + '</div><div class="muted text-xs">' + fmtRelTime(l.timestamp) + "</div></td>" +
          '<td><i class="rr-log-lvl-dot ' + esc(lvl) + '"></i><span class="badge ' + bCls + '">' + esc(l.category) + "</span></td>" +
          '<td class="mono"><strong>' + esc(l.action) + "</strong></td>" +
          '<td class="mono"><div>' + esc(l.actor || "system") + '</div><div class="muted text-xs">' + esc(l.ip || "â€”") + "</div></td>" +
          '<td><div class="rr-log-msg-cell" title="' + esc(l.message) + '">' + esc(l.message) + "</div>" + (l.correlationId ? ('<span class="rr-log-cid-pill" data-trace-cid="' + esc(l.correlationId) + '">trace: ' + esc(l.correlationId.slice(0, 16)) + "</span>") : "") + "</td>" +
          '<td><button type="button" class="btn btn-ghost btn-xs" data-act-idx="' + idx + '">View</button></td>' +
        "</tr>";
      }).join("");
    }
    const info = document.getElementById("rrLogActPageInfo");
    if (info) info.textContent = "Page " + activityState.page + " / " + activityState.pages + " Â· " + activityState.total.toLocaleString() + " event(s)";
    const pb = document.getElementById("rrLogActPrevBtn");
    const nb = document.getElementById("rrLogActNextBtn");
    if (pb) pb.disabled = activityState.page <= 1;
    if (nb) nb.disabled = activityState.page >= activityState.pages;
  }

  async function loadErrorsPage() {
    try {
      const qs = new URLSearchParams({
        page: String(errorState.page),
        limit: String(errorState.limit),
        source: errorState.source,
        statusGroup: errorState.statusGroup,
        resolved: errorState.resolved,
        range: activeRange
      });
      if (errorState.q) qs.set("q", errorState.q);
      const r = await window.api("/api/logs/errors/list?" + qs.toString());
      errorState.rows = r.errors || [];
      errorState.groups = r.groups || [];
      errorState.total = r.total || 0;
      errorState.pages = r.pages || 1;
      renderErrorsView();
    } catch (err) {
      const gb = document.getElementById("rrLogErrGroupedBox");
      if (gb) gb.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function renderErrorsView() {
    const grpBox = document.getElementById("rrLogErrGroupedBox");
    const rawWrap = document.getElementById("rrLogErrRawWrap");
    if (grpBox) grpBox.classList.toggle("hidden", errorState.viewMode !== "grouped");
    if (rawWrap) rawWrap.classList.toggle("hidden", errorState.viewMode === "grouped");

    if (grpBox && errorState.viewMode === "grouped") {
      if (!errorState.groups.length) {
        grpBox.innerHTML = '<div style="padding:28px;text-align:center;"><span class="badge b-green mb-8">ZERO ERRORS</span><div class="muted text-sm">No errors match your active filter. System is healthy!</div></div>';
      } else {
        grpBox.innerHTML = errorState.groups.map((g) =>
          '<div class="rr-log-err-group' + (g.openCount === 0 ? " all-resolved" : "") + '">' +
            '<div class="flex justify-between items-center wrap gap-8 mb-6">' +
              '<div class="flex items-center gap-6 wrap">' +
                '<span class="badge b-red">HTTP ' + g.statusCode + "</span>" +
                '<span class="badge b-amber">' + esc(String(g.source).toUpperCase()) + "</span>" +
                '<strong class="mono">' + esc(g.code) + "</strong>" +
                '<span class="badge b-purple">Ã—' + g.count + " hits</span>" +
                (g.openCount > 0 ? ('<span class="badge b-brand">' + g.openCount + " open</span>") : '<span class="badge b-green">RESOLVED</span>') +
              "</div>" +
              '<div class="flex gap-6">' +
                (g.openCount > 0 ? ('<button type="button" class="btn btn-cyan btn-xs" data-res-grp-code="' + esc(g.code) + '" data-res-grp-path="' + esc(g.path) + '">âœ“ Resolve Group</button>') : "") +
                '<button type="button" class="btn btn-ghost btn-xs" data-open-err-id="' + esc(g.sampleId) + '">Inspect Stack</button>' +
              "</div>" +
            "</div>" +
            '<div class="mono text-xs muted mb-4">' + esc((g.method ? g.method + " " : "") + g.path) + " Â· Last seen " + fmtRelTime(g.lastSeenAt) + "</div>" +
            '<div style="font-size:13px;word-break:break-word;">' + esc(g.message) + "</div>" +
          "</div>"
        ).join("");
      }
    }

    const tb = document.getElementById("rrLogErrBody");
    if (tb && errorState.viewMode === "raw") {
      tb.innerHTML = errorState.rows.length
        ? errorState.rows.map((e, idx) =>
          '<tr data-err-idx="' + idx + '">' +
            '<td class="mono" style="white-space:nowrap;"><div>' + esc(new Date(e.timestamp).toLocaleTimeString()) + '</div><div class="muted text-xs">' + fmtRelTime(e.timestamp) + "</div></td>" +
            '<td><span class="badge b-amber">' + esc(String(e.source || "hub").toUpperCase()) + '</span> <span class="badge b-red">' + e.statusCode + "</span></td>" +
            '<td class="mono muted">' + esc((e.method ? e.method + " " : "") + (e.path || "-")) + "</td>" +
            '<td><div class="rr-log-msg-cell" title="' + esc(e.message) + '">' + esc(e.message) + "</div>" + (e.correlationId ? ('<span class="rr-log-cid-pill" data-trace-cid="' + esc(e.correlationId) + '">trace: ' + esc(e.correlationId.slice(0, 16)) + "</span>") : "") + "</td>" +
            '<td><span class="badge ' + (e.resolved ? "b-green" : "b-red") + '">' + (e.resolved ? "RESOLVED" : "OPEN") + "</span></td>" +
            '<td><div class="flex gap-6"><button type="button" class="btn btn-cyan btn-xs" data-toggle-err-res="' + esc(e._id) + '" data-next-res="' + (e.resolved ? "0" : "1") + '">' + (e.resolved ? "Reopen" : "Resolve") + '</button><button type="button" class="btn btn-danger btn-xs" data-del-err-id="' + esc(e._id) + '">Del</button></div></td>' +
          "</tr>"
        ).join("")
        : '<tr><td colspan="6" class="muted">Zero errors match this filter.</td></tr>';

      const info = document.getElementById("rrLogErrPageInfo");
      if (info) info.textContent = "Page " + errorState.page + " / " + errorState.pages + " Â· " + errorState.total.toLocaleString() + " error(s)";
      const pb = document.getElementById("rrLogErrPrevBtn");
      const nb = document.getElementById("rrLogErrNextBtn");
      if (pb) pb.disabled = errorState.page <= 1;
      if (nb) nb.disabled = errorState.page >= errorState.pages;
    }
  }

  function renderSseFeed() {
    const box = document.getElementById("rrLogSseBox");
    const badge = document.getElementById("rrLogSseNodeBadge");
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    if (badge) badge.textContent = n ? ("Node: " + n.nodeName + (n.online ? " Â· LIVE" : " Â· OFFLINE")) : "No Active Node Linked";
    const kpiSse = document.getElementById("rrLogKpiSse");
    if (kpiSse) kpiSse.textContent = String(sseState.lines.length);
    if (!box) return;

    const q = sseState.q.trim().toLowerCase();
    const filtered = sseState.lines.filter((line) => {
      const meta = classifySseLine(line);
      if (sseState.cat !== "ALL" && meta.tag !== sseState.cat) return false;
      if (q && !line.toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      box.innerHTML = '<div class="muted">' + (n ? "No live SSE lines match this filter yet." : "Link an Android phone, PC, or Render node to stream real-time device audit events.") + "</div>";
      return;
    }
    box.innerHTML = filtered.slice(0, 220).map((line) => {
      const m = classifySseLine(line);
      return '<div class="rr-sse-line ' + m.cls + '"><span class="rr-sse-tag">' + m.tag + "</span><span>" + esc(line) + "</span></div>";
    }).join("");
  }

  async function loadSseInitial() {
    if (!window.state || !window.state.activeNodeId) {
      sseState.lines = [];
      return renderSseFeed();
    }
    try {
      const r = await window.adminOp("audit_list");
      sseState.lines = Array.isArray(r.logs) ? r.logs.slice(0, 350) : [];
    } catch {}
    renderSseFeed();
  }

  function renderInsights() {
    const catBox = document.getElementById("rrLogInsCatBox");
    const srcBox = document.getElementById("rrLogInsSrcBox");
    if (!analyticsCache) return;

    if (catBox) {
      const entries = Object.entries(analyticsCache.byCategory || {}).sort((a, b) => b[1] - a[1]);
      const maxC = Math.max(1, ...entries.map((x) => x[1]));
      catBox.innerHTML = entries.length
        ? entries.map(([cat, cnt]) =>
          '<div class="rr-ins-bar-row"><div class="rr-ins-bar-head"><strong>' + esc(cat) + "</strong><span>" + cnt + '</span></div><div class="bar-bg"><div class="bar-fill" style="width:' + Math.round((cnt / maxC) * 100) + '%"></div></div></div>'
        ).join("")
        : '<div class="muted text-sm">No activity events in this time window.</div>';
    }

    if (srcBox) {
      const srcs = Object.entries(analyticsCache.bySource || {}).sort((a, b) => b[1] - a[1]);
      const actors = analyticsCache.topActors || [];
      const ips = analyticsCache.topIps || [];
      srcBox.innerHTML =
        '<div class="mb-10"><strong>Error Sources:</strong> ' +
        (srcs.length ? srcs.map(([k, v]) => '<span class="badge b-red" style="margin:2px;">' + esc(k.toUpperCase()) + ": " + v + "</span>").join(" ") : '<span class="badge b-green">0 ERRORS</span>') +
        "</div>" +
        '<div class="mb-10"><strong>Top Actors:</strong> ' +
        (actors.length ? actors.map((a) => '<span class="badge b-cyan" style="margin:2px;">' + esc(a.actor) + " (" + a.count + ")</span>").join(" ") : '<span class="muted">None</span>') +
        "</div>" +
        '<div><strong>Top Client IPs:</strong> ' +
        (ips.length ? ips.map((x) => '<span class="badge b-purple mono" style="margin:2px;">' + esc(x.ip) + " (" + x.count + ")</span>").join(" ") : '<span class="muted">None</span>') +
        "</div>";
    }
  }

  async function runCorrelationTrace(cid) {
    const clean = String(cid || "").trim();
    const resBox = document.getElementById("rrLogTraceResult");
    const inp = document.getElementById("rrLogTraceIn");
    if (inp) inp.value = clean;
    if (!clean || !resBox) return;
    resBox.innerHTML = '<div class="muted">Tracing Correlation ID <code>' + esc(clean) + "</code>...</div>";
    try {
      const r = await window.api("/api/logs/trace/" + encodeURIComponent(clean));
      const tl = r.timeline || [];
      if (!tl.length) {
        resBox.innerHTML = '<div class="muted">No audit or error records matched Correlation ID <code>' + esc(clean) + "</code>.</div>";
        return;
      }
      resBox.innerHTML =
        '<div class="mb-10 flex justify-between items-center wrap gap-8"><span class="badge b-cyan">' + tl.length + ' CORRELATED EVENT(S)</span><button type="button" class="btn btn-ghost btn-xs" id="rrTraceCopyJsonBtn">Copy Trace JSON</button></div>' +
        tl.map((item) =>
          '<div class="rr-trace-step' + (item.kind === "error" ? " is-err" : "") + '">' +
            '<div class="flex justify-between items-center wrap gap-6 mb-4">' +
              '<span><span class="badge ' + (item.kind === "error" ? "b-red" : "b-cyan") + '">' + esc(item.kind === "error" ? ("ERROR " + item.statusCode) : item.category) + '</span> <strong class="mono">' + esc(item.kind === "error" ? item.code : item.action) + "</strong></span>" +
              '<span class="mono muted text-xs">' + esc(new Date(item.timestamp).toLocaleString()) + "</span>" +
            "</div>" +
            '<div style="font-size:13px;">' + esc(item.message) + "</div>" +
            (item.stack ? ('<pre class="rr-log-stack mt-8">' + esc(item.stack) + "</pre>") : "") +
          "</div>"
        ).join("");
      const cp = resBox.querySelector("#rrTraceCopyJsonBtn");
      if (cp) cp.addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(JSON.stringify(r, null, 2)); });
    } catch (err) {
      resBox.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function openInspectorDrawer(kind, rec) {
    if (!rec) return;
    const old = document.getElementById("rrLogDrawer");
    if (old) old.remove();
    const bd = document.createElement("div");
    bd.id = "rrLogDrawer";
    bd.className = "drawer-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");

    const isErr = kind === "error";
    const title = isErr ? ("Error " + (rec.statusCode || 500) + " Â· " + (rec.code || "ERR")) : ("Activity Â· " + (rec.action || "event"));
    bd.innerHTML =
      '<div class="drawer-panel">' +
        '<div class="modal-head"><div><h3>' + esc(title) + '</h3><div class="mono muted text-xs">' + esc(new Date(rec.timestamp).toLocaleString()) + '</div></div><button type="button" class="btn btn-ghost btn-sm" id="rrLogDrwClose">âœ•</button></div>' +
        '<div class="flex gap-6 wrap mb-12">' +
          '<span class="badge ' + (isErr ? "b-red" : "b-cyan") + '">' + esc(isErr ? String(rec.source || "hub").toUpperCase() : rec.category) + "</span>" +
          (rec.correlationId ? ('<button type="button" class="btn btn-cyan btn-xs" id="rrLogDrwTraceBtn">Trace ' + esc(rec.correlationId.slice(0, 14)) + "</button>") : "") +
          '<button type="button" class="btn btn-ghost btn-xs" id="rrLogDrwCopyBtn">Copy JSON</button>' +
        "</div>" +
        '<div class="mb-12">' +
          '<div class="spec-row"><span class="muted">Message</span><strong style="text-align:right;max-width:70%;word-break:break-word;">' + esc(rec.message) + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Actor / IP</span><strong class="mono">' + esc((rec.actor || "system") + " Â· " + (rec.ip || "â€”")) + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Node ID</span><strong class="mono">' + esc(rec.nodeId || "Hub / Account") + "</strong></div>" +
          (isErr ? ('<div class="spec-row"><span class="muted">Endpoint</span><strong class="mono">' + esc((rec.method ? rec.method + " " : "") + (rec.path || "â€”")) + "</strong></div>") : "") +
          '<div class="spec-row"><span class="muted">Correlation ID</span><strong class="mono">' + esc(rec.correlationId || "â€”") + "</strong></div>" +
        "</div>" +
        (isErr
          ? ('<div class="card-title">Captured Stack Trace</div><pre class="rr-log-stack">' + esc(rec.stack || "No stack trace captured for this error.") + "</pre>")
          : ('<div class="card-title">Structured Metadata JSON</div><pre class="rr-log-stack rr-log-json">' + esc(JSON.stringify(rec.meta || {}, null, 2)) + "</pre>")) +
      "</div>";

    document.body.appendChild(bd);
    bd.addEventListener("click", (e) => { if (e.target === bd) bd.remove(); });
    bd.querySelector("#rrLogDrwClose").addEventListener("click", () => bd.remove());
    bd.querySelector("#rrLogDrwCopyBtn").addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(JSON.stringify(rec, null, 2)); });
    const tr = bd.querySelector("#rrLogDrwTraceBtn");
    if (tr && rec.correlationId) {
      tr.addEventListener("click", () => { bd.remove(); switchSubTab("tracer"); runCorrelationTrace(rec.correlationId); });
    }
  }

  async function refreshAllLogs() {
    mountLogsCommandCenter();
    populateNodeDropdown();
    await loadAnalytics();
    if (activeSubTab === "activity") await loadActivityPage();
    else if (activeSubTab === "errors") await loadErrorsPage();
    else if (activeSubTab === "sse") await loadSseInitial();
    else if (activeSubTab === "insights") renderInsights();
  }

  async function exportLogs(format) {
    try {
      const type = activeSubTab === "errors" ? "errors" : "activity";
      const r = await window.api("/api/logs/export", {
        method: "POST",
        body: {
          type,
          format,
          range: activeRange,
          category: activityState.category,
          level: activityState.level,
          source: errorState.source,
          resolved: errorState.resolved
        }
      });
      downloadFile(r.filename, r.mime, r.content);
      window.toast("Exported " + (r.count || 0) + " " + type + " record(s) as " + format.toUpperCase() + "!", { type: "success" });
    } catch (err) { window.toast(err.message, { type: "error" }); }
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-log-sub]");
      if (sub) return switchSubTab(sub.getAttribute("data-log-sub"));

      const rng = e.target.closest("[data-log-range]");
      if (rng) {
        activeRange = rng.getAttribute("data-log-range") || "24h";
        root.querySelectorAll("[data-log-range]").forEach((b) => b.classList.toggle("active", b === rng));
        activityState.page = 1;
        errorState.page = 1;
        return refreshAllLogs();
      }

      const evBtn = e.target.closest("[data-err-view]");
      if (evBtn) {
        errorState.viewMode = evBtn.getAttribute("data-err-view") || "grouped";
        root.querySelectorAll("[data-err-view]").forEach((b) => b.classList.toggle("active", b === evBtn));
        return renderErrorsView();
      }

      const sc = e.target.closest("[data-sse-cat]");
      if (sc) {
        sseState.cat = sc.getAttribute("data-sse-cat") || "ALL";
        root.querySelectorAll("[data-sse-cat]").forEach((b) => b.classList.toggle("active", b === sc));
        return renderSseFeed();
      }

      const cidEl = e.target.closest("[data-trace-cid]");
      if (cidEl) {
        e.stopPropagation();
        switchSubTab("tracer");
        return runCorrelationTrace(cidEl.getAttribute("data-trace-cid"));
      }

      const resGrp = e.target.closest("[data-res-grp-code]");
      if (resGrp) {
        try {
          const r = await window.api("/api/logs/errors/bulk-resolve", {
            method: "POST",
            body: { code: resGrp.getAttribute("data-res-grp-code"), path: resGrp.getAttribute("data-res-grp-path") }
          });
          window.toast("Resolved " + (r.modified || 0) + " matching error(s)!", { type: "success" });
          refreshAllLogs();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const openErrId = e.target.closest("[data-open-err-id]");
      if (openErrId) {
        const id = openErrId.getAttribute("data-open-err-id");
        const found = errorState.rows.find((x) => String(x._id) === id);
        if (found) return openInspectorDrawer("error", found);
        errorState.viewMode = "raw";
        root.querySelectorAll("[data-err-view]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-err-view") === "raw"));
        return renderErrorsView();
      }

      const togRes = e.target.closest("[data-toggle-err-res]");
      if (togRes) {
        e.stopPropagation();
        const id = togRes.getAttribute("data-toggle-err-res");
        const nextRes = togRes.getAttribute("data-next-res") === "1";
        try {
          await window.api("/api/logs/errors/" + encodeURIComponent(id) + "/resolve", { method: "POST", body: { resolved: nextRes } });
          window.toast(nextRes ? "Error marked resolved" : "Error reopened", { type: "success" });
          refreshAllLogs();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const delErr = e.target.closest("[data-del-err-id]");
      if (delErr) {
        e.stopPropagation();
        try {
          await window.api("/api/logs/errors/" + encodeURIComponent(delErr.getAttribute("data-del-err-id")), { method: "DELETE" });
          window.toast("Error deleted", { type: "info" });
          refreshAllLogs();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const actRow = e.target.closest("[data-act-idx]");
      if (actRow) {
        const rec = activityState.rows[Number(actRow.getAttribute("data-act-idx"))];
        if (rec) return openInspectorDrawer("audit", rec);
      }

      const errRow = e.target.closest("[data-err-idx]");
      if (errRow) {
        const rec = errorState.rows[Number(errRow.getAttribute("data-err-idx"))];
        if (rec) return openInspectorDrawer("error", rec);
      }

      const purgeBtn = e.target.closest("[data-log-purge]");
      if (purgeBtn) {
        const target = purgeBtn.getAttribute("data-log-purge");
        const days = target === "old_errors" ? 14 : 30;
        return window.askConfirm({
          title: "Run Retention Cleanup?",
          message: "Permanently deletes matching records (" + target.replace("_", " ") + ") from your MongoDB logs.",
          btnText: "Purge Records",
          onConfirm: async () => {
            try {
              const r = await window.api("/api/logs/purge", { method: "POST", body: { target, olderThanDays: days } });
              window.toast("Purged " + (r.deleted || 0) + " record(s)!", { type: "success" });
              refreshAllLogs();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrLogRefreshAllBtn", "click", refreshAllLogs);
    on("rrLogExportCsvBtn", "click", () => exportLogs("csv"));
    on("rrLogExportJsonBtn", "click", () => exportLogs("json"));

    on("rrLogAutoRefBtn", "click", () => {
      autoRefreshOn = !autoRefreshOn;
      const b = document.getElementById("rrLogAutoRefBtn");
      if (b) { b.textContent = autoRefreshOn ? "â— Auto 10s: ON" : "â—‹ Auto 10s"; b.className = "btn " + (autoRefreshOn ? "btn-success" : "btn-ghost") + " btn-sm"; }
      clearInterval(autoRefreshTimer);
      if (autoRefreshOn) {
        autoRefreshTimer = setInterval(() => {
          if (document.hidden) return; // v6.4 logs
          const tab = document.getElementById("tab-logs");
          if (tab && !tab.classList.contains("hidden")) refreshAllLogs();
        }, 10000);
      }
    });

    on("rrLogActSearch", "input", (e) => {
      activityState.q = e.target.value;
      activityState.page = 1;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(loadActivityPage, 240);
    });
    on("rrLogActCatSel", "change", (e) => { activityState.category = e.target.value; activityState.page = 1; loadActivityPage(); });
    on("rrLogActLvlSel", "change", (e) => { activityState.level = e.target.value; activityState.page = 1; loadActivityPage(); });
    on("rrLogActNodeSel", "change", (e) => { activityState.nodeId = e.target.value; activityState.page = 1; loadAnalytics(); loadActivityPage(); });
    on("rrLogActResetBtn", "click", () => {
      activityState = Object.assign(activityState, { page: 1, category: "ALL", level: "ALL", nodeId: "ALL", q: "" });
      ["rrLogActSearch"].forEach((id) => { if (document.getElementById(id)) document.getElementById(id).value = ""; });
      ["rrLogActCatSel", "rrLogActLvlSel", "rrLogActNodeSel"].forEach((id) => { if (document.getElementById(id)) document.getElementById(id).value = "ALL"; });
      if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
      refreshAllLogs();
    });
    on("rrLogActPrevBtn", "click", () => { if (activityState.page > 1) { activityState.page--; loadActivityPage(); } });
    on("rrLogActNextBtn", "click", () => { if (activityState.page < activityState.pages) { activityState.page++; loadActivityPage(); } });

    on("rrLogErrSearch", "input", (e) => {
      errorState.q = e.target.value;
      errorState.page = 1;
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(loadErrorsPage, 240);
    });
    on("rrLogErrSrcSel", "change", (e) => { errorState.source = e.target.value; errorState.page = 1; loadErrorsPage(); });
    on("rrLogErrStatusSel", "change", (e) => { errorState.statusGroup = e.target.value; errorState.page = 1; loadErrorsPage(); });
    on("rrLogErrResSel", "change", (e) => { errorState.resolved = e.target.value; errorState.page = 1; loadErrorsPage(); });
    on("rrLogErrResetBtn", "click", () => {
      errorState = Object.assign(errorState, { page: 1, source: "ALL", statusGroup: "ALL", resolved: "open", q: "" });
      if (document.getElementById("rrLogErrSearch")) document.getElementById("rrLogErrSearch").value = "";
      if (document.getElementById("rrLogErrSrcSel")) document.getElementById("rrLogErrSrcSel").value = "ALL";
      if (document.getElementById("rrLogErrStatusSel")) document.getElementById("rrLogErrStatusSel").value = "ALL";
      if (document.getElementById("rrLogErrResSel")) document.getElementById("rrLogErrResSel").value = "open";
      if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
      loadErrorsPage();
    });
    on("rrLogErrPrevBtn", "click", () => { if (errorState.page > 1) { errorState.page--; loadErrorsPage(); } });
    on("rrLogErrNextBtn", "click", () => { if (errorState.page < errorState.pages) { errorState.page++; loadErrorsPage(); } });

    on("rrLogErrResolveAllBtn", "click", () => {
      window.askConfirm({
        title: "Resolve All Open Errors?",
        message: "Marks all unresolved error logs in your account as resolved.",
        btnText: "Resolve All",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/logs/errors/bulk-resolve", { method: "POST", body: {} });
            window.toast("Resolved " + (r.modified || 0) + " error(s)!", { type: "success" });
            refreshAllLogs();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrLogErrClearAllBtn", "click", () => {
      window.askConfirm({
        title: "Clear All MongoDB Error Logs?",
        message: "Permanently deletes all stored error logs for your account.",
        btnText: "Clear Errors",
        onConfirm: async () => {
          try {
            await window.api("/api/errors", { method: "DELETE" });
            window.toast("Cleared all error logs", { type: "warning" });
            refreshAllLogs();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrLogSseFilterIn", "input", (e) => { sseState.q = e.target.value; renderSseFeed(); });
    on("rrLogSsePauseBtn", "click", () => {
      sseState.paused = !sseState.paused;
      const b = document.getElementById("rrLogSsePauseBtn");
      if (b) { b.textContent = sseState.paused ? "â–¶ Resume Feed" : "â¸ Pause Feed"; b.className = "btn " + (sseState.paused ? "btn-success" : "btn-amber") + " btn-xs"; }
    });
    on("rrLogSseCopyBtn", "click", () => {
      if (typeof window.copyText === "function") window.copyText(sseState.lines.slice(0, 220).join("\n"));
    });
    on("rrLogSseClearBtn", "click", () => { sseState.lines = []; renderSseFeed(); });

    on("rrLogTraceRunBtn", "click", () => runCorrelationTrace(document.getElementById("rrLogTraceIn").value));
    on("rrLogTraceIn", "keydown", (e) => { if (e.key === "Enter") runCorrelationTrace(e.target.value); });
  }

  // Real-time SSE hook from redrelay-core.js
  window.onRedRelayAuditLine = function (line) {
    if (!line || sseState.paused) return;
    sseState.lines.unshift(String(line));
    if (sseState.lines.length > 400) sseState.lines.pop();
    const tab = document.getElementById("tab-logs");
    if (tab && !tab.classList.contains("hidden") && activeSubTab === "sse") {
      renderSseFeed();
    }
  };

  // Override loadLogs cleanly so opening Activity & Error Logs always mounts v4.4 Command Center
  window.loadLogs = async function v44LoadLogsCommandCenter() {
    await refreshAllLogs();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "logs") {
      window.loadLogs();
    }
  }, 80);
})();


