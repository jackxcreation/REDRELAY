(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "grid"; // grid | hardware | failover | compare | topology
  let viewLayout = "cards"; // cards | table
  let overviewCache = null;
  let pingResultsMap = {}; // nodeId -> { rttMs, redisMs, keysDb0 }
  let selectedNodeIds = new Set();
  let filterState = { q: "", platform: "all", status: "all", group: "all", sort: "online" };
  let inspectNodeId = null;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");
  const fmtUptime = (s) => (typeof window.fmtUptime === "function" ? window.fmtUptime(s) : String(s || 0) + "s");

  const IC = {
    phone: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    pc: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    cloud: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
    bolt: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    sync: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    shield: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    cpu: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/></svg>',
    save: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/></svg>',
    pin: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
    cmp: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
    dl: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>'
  };

  function platformIcon(plat) {
    if (plat === "pc") return IC.pc;
    if (plat === "render" || plat === "github") return IC.cloud;
    return IC.phone;
  }

  function scoreRingSvg(score, grade, size) {
    const isHero = size === "hero";
    const pct = Math.max(0, Math.min(100, Number(score || 100)));
    const col = pct >= 85 ? "#10b981" : pct >= 65 ? "#f59e0b" : "#ef4444";
    if (isHero) {
      const lit = Math.round(pct / 10);
      let segs = "";
      for (let i = 0; i < 10; i++) segs += '<i class="' + (i < lit ? "on" : "") + '"></i>';
      return '<div class="rr-sec-ring rr-hud-gauge" style="--hud-col:' + col + ';">' +
        '<div class="rr-hud-top"><span class="rr-hud-lbl">Fleet</span><span class="rr-hud-grade" style="color:' + col + ';">' + esc(grade || "A+") + "</span></div>" +
        '<div class="rr-hud-val">' + pct + "%</div>" +
        '<div class="rr-hud-segs" aria-hidden="true">' + segs + "</div>" +
      "</div>";
    }
    return '<div class="rr-mini-ring rr-hud-mini" style="--hud-col:' + col + ';" title="Health Score ' + pct + '%">' +
      '<div class="rr-hud-mini-row"><span style="color:' + col + ';">' + esc(grade || "A+") + "</span><span>" + pct + "%</span></div>" +
      '<div class="rr-hud-mini-bar"><i style="width:' + pct + '%"></i></div>' +
    "</div>";
  }

  function mountFleetStudio() {
    const tab = document.getElementById("tab-devices");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-flt-upgraded");

    const root = document.createElement("div");
    root.id = "rrFltProRoot";
    root.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-flt-hero">' +
        '<div class="rr-flt-hero-grid">' +
          '<div class="rr-flt-hero-left">' +
            '<div id="rrFltHeroRingHost">' + scoreRingSvg(100, "A+", "hero") + "</div>" +
            "<div>" +
              '<div class="flex items-center gap-8 wrap">' +
                '<span class="badge b-green">Fleet &amp; Devices</span>' +
                '<span class="rr-live-sync-pill"><i></i><span id="rrFltHeroBeacon">0 / 0 ONLINE</span></span>' +
                '<span class="badge b-purple mono" id="rrFltHeroVerBadge">TARGET v3.2.7</span>' +
              "</div>" +
              "<h3>Multi-Platform Edge Fleet, Hardware Telemetry &amp; HA Failover</h3>" +
              "<p>Orchestrate Android Termux phones, desktop PCs, Render containers, and GitHub Blue-Green pools with parallel RTT probing, health scoring, power profiles, and side-by-side comparison.</p>" +
            "</div>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrFltLinkBtn">+ Link Device</button>' +
            '<a href="/download/android" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-sm" title="Download official RedRelay Android APK">' + IC.dl + ' Android APK</a>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrFltPingAllBtn">' + IC.bolt + " Ping All</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrFltSyncAllBtn">' + IC.sync + " Sync All</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrFltBgsaveAllBtn">' + IC.save + " Fleet BGSAVE</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrFltExportBtn">' + IC.dl + " Export</button>" +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrFltRefreshBtn" title="Refresh Fleet" aria-label="Refresh">' + IC.sync + "</button>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. 6-CELL EXECUTIVE KPI STRIP
      '<div class="rr-flt-kpi-grid">' +
        '<div class="rr-flt-kpi"><span>Online Fleet</span><strong id="rrFltKpiOnline">0 / 0</strong><small id="rrFltKpiMaint">0 in maintenance</small></div>' +
        '<div class="rr-flt-kpi"><span>Fleet Keys &amp; Ops</span><strong id="rrFltKpiKeys">0</strong><small id="rrFltKpiOps">0 ops/s total</small></div>' +
        '<div class="rr-flt-kpi"><span>Avg Health / Temp</span><strong id="rrFltKpiHealth">100%</strong><small id="rrFltKpiTemp">Peak Temp: --</small></div>' +
        '<div class="rr-flt-kpi"><span>Apps &amp; Alerts</span><strong id="rrFltKpiApps">0 apps</strong><small id="rrFltKpiAlerts">0 open alerts</small></div>' +
        '<div class="rr-flt-kpi"><span>Avg Phone Battery</span><strong id="rrFltKpiBat">--%</strong><small id="rrFltKpiPlat">0 Ph · 0 PC · 0 Cloud</small></div>' +
        '<div class="rr-flt-kpi"><span>Agent Hygiene</span><strong id="rrFltKpiVer">0 / 0</strong><small id="rrFltKpiOut">0 outdated</small></div>' +
      "</div>" +

      // 3. SUB-TAB NAVIGATION
      '<div class="rr-flt-subtabs" role="tablist" aria-label="Fleet Studio Sections">' +
        '<button type="button" class="rr-flt-subtab active" data-flt-sub="grid">' + IC.phone + ' Fleet Grid <span class="rr-tok-cnt" id="rrFltCntNodes">0</span></button>' +
        '<button type="button" class="rr-flt-subtab" data-flt-sub="hardware">' + IC.cpu + " Hardware &amp; Power</button>" +
        '<button type="button" class="rr-flt-subtab" data-flt-sub="failover">' + IC.shield + " HA Failover Studio</button>" +
        '<button type="button" class="rr-flt-subtab" data-flt-sub="compare">' + IC.cmp + " Compare 2 Nodes</button>" +
        '<button type="button" class="rr-flt-subtab" data-flt-sub="topology">' + IC.cloud + " Topology &amp; Audit</button>" +
      "</div>" +

      // 4. PANE 1: FLEET GRID & TABLE
      '<div data-flt-pane="grid">' +
        '<div class="rr-flt-toolbar">' +
          '<input id="rrFltSearchIn" placeholder="Search node name, model, ID, IP, tag..." />' +
          '<select id="rrFltPlatSel" aria-label="Platform Filter"><option value="all">Platform: All</option><option value="termux">Android Termux</option><option value="pc">Desktop / PC</option><option value="render">Render Cloud</option><option value="github">GitHub Pool</option></select>' +
          '<select id="rrFltStatSel" aria-label="Status Filter"><option value="all">Status: All</option><option value="online">Online Only</option><option value="offline">Offline Only</option><option value="maintenance">Maintenance</option></select>' +
          '<select id="rrFltGrpSel" aria-label="Group Filter"><option value="all">Group: All</option></select>' +
          '<select id="rrFltSortSel" aria-label="Sort Fleet"><option value="online">Sort: Online First</option><option value="health">Sort: Health Score</option><option value="keys">Sort: Most Keys</option><option value="temp">Sort: Highest Temp</option><option value="name">Sort: A → Z</option></select>' +
          '<div class="chips"><button type="button" class="chip active" data-flt-view="cards">Cards</button><button type="button" class="chip" data-flt-view="table">Table</button></div>' +
        "</div>" +
        '<div id="rrFltNodesMount"></div>' +
      "</div>" +

      // 5. PANE 2: DEEP HARDWARE TELEMETRY & LIVE POWER PROFILE
      '<div data-flt-pane="hardware" class="hidden">' +
        '<div class="card mb-14">' +
          '<div class="flex justify-between items-center wrap gap-8">' +
            '<div class="flex items-center gap-8 wrap"><strong class="text-sm">Inspecting Hardware:</strong><select id="rrHwNodeSel" style="width:230px;"></select></div>' +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="btn btn-cyan btn-xs" id="rrHwSyncNowBtn">' + IC.sync + " Sync Telemetry &amp; GPS</button>" +
              '<button type="button" class="btn btn-amber btn-xs" id="rrHwRestartBtn">Restart Redis</button>' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrHwDiscBtn">Safe Disconnect</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="rr-hw-grid" id="rrHwTilesMount"></div>' +
        '<div class="card mb-14">' +
          '<div class="card-title"><span>Live Power &amp; Thermal Guard Profile</span><span class="badge b-green" id="rrHwPwrBadge">AUTO</span></div>' +
          '<div class="rr-pwr-grid" id="rrHwPwrGrid">' +
            '<button type="button" class="rr-pwr-btn" data-hw-pwr="auto"><strong>Auto Thermal Guard</strong><span>Adaptive 48/24/8 concurrency</span></button>' +
            '<button type="button" class="rr-pwr-btn" data-hw-pwr="performance"><strong>Force Performance</strong><span>48 max ops · Hard 46°C safety</span></button>' +
            '<button type="button" class="rr-pwr-btn" data-hw-pwr="charging_eco"><strong>Charging Eco Mode</strong><span>24 max ops · Cooler battery</span></button>' +
            '<button type="button" class="rr-pwr-btn" data-hw-pwr="thermal_throttle"><strong>Thermal Throttle</strong><span>8 max ops · Ultra-cool mode</span></button>' +
          "</div>" +
        "</div>" +
        '<div class="grid grid-2" id="rrHwSpecsMount"></div>' +
      "</div>" +

      // 6. PANE 3: HA FAILOVER & ROUTING STUDIO
      '<div data-flt-pane="failover" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.shield + ' Configure High-Availability Auto-Failover</span><span class="badge b-cyan" id="rrFoStateBadge">DIRECT</span></div>' +
            '<div class="field"><label>Primary Node to Protect</label><select id="rrFoPrimarySel"></select></div>' +
            '<div class="field"><label>Standby Failover Target (Render / PC / GitHub / Backup Phone)</label><select id="rrFoStandbySel"></select></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Snapshot Sync Interval (sec)</label><input id="rrFoSyncSec" type="number" min="15" max="3600" value="60" /></div>' +
              '<div class="field"><label>Offline Trigger Grace (sec)</label><input id="rrFoGraceSec" type="number" min="10" max="600" value="35" /></div>' +
            "</div>" +
            '<div class="rr-toggle-list mb-12">' +
              '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>Enable Automatic Zero-Downtime Failover</span><span class="badge b-green">ZERO .ENV</span></div><div class="rr-toggle-desc">Automatically mirror snapshots and redirect app traffic if primary disconnects.</div></div><label class="rr-switch"><input type="checkbox" id="rrFoEnableChk" /><span class="rr-switch-track"></span></label></div>' +
            "</div>" +
            '<div class="flex gap-8 wrap">' +
              '<button type="button" class="btn btn-sm" id="rrFoSaveBtn">Save Failover Policy</button>' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrFoSnapBtn">Mirror Snapshot Now</button>' +
              '<button type="button" class="btn btn-amber btn-sm" id="rrFoSwitchBtn">Manual Failover</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrFoFailbackBtn">Safe Failback</button>' +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Fleet HA Protection Matrix</span><span class="badge b-purple">LIVE ROUTES</span></div>' +
            '<div id="rrFoMatrixBox" class="muted text-sm">Loading failover mappings...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 7. PANE 4: SIDE-BY-SIDE NODE COMPARATOR
      '<div data-flt-pane="compare" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title"><span>' + IC.cmp + ' Side-by-Side Hardware &amp; Redis Node Comparator</span><span class="badge b-cyan">LIVE METRICS</span></div>' +
          '<div class="flex gap-8 wrap items-center mb-14">' +
            '<select id="rrCmpLeftSel" style="flex:1;min-width:190px;"></select>' +
            '<span class="badge b-purple">VS</span>' +
            '<select id="rrCmpRightSel" style="flex:1;min-width:190px;"></select>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrCmpRunBtn">Compare Devices →</button>' +
          "</div>" +
          '<div id="rrCmpTableHost" class="muted text-sm">Select two devices above and click Compare Devices.</div>' +
        "</div>" +
      "</div>" +

      // 8. PANE 5: TOPOLOGY & AUDIT
      '<div data-flt-pane="topology" class="hidden">' +
        '<div class="rr-flt-arch-card"><img src="/assets/fleet-mesh.svg" alt="RedRelay Multi-Platform Fleet Mesh Architecture" loading="lazy" /></div>' +
        '<div class="card">' +
          '<div class="card-title"><span>Recent Fleet &amp; Device Lifecycle Events</span><span class="badge b-purple">MONGODB 90D</span></div>' +
          '<div id="rrFltAuditBox" style="max-height:340px;overflow-y:auto;" class="muted text-sm">Loading events...</div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);

    // Floating Slide-Up Bulk Fleet Action Dock
    if (!document.getElementById("rrFltBulkDock")) {
      const dock = document.createElement("div");
      dock.id = "rrFltBulkDock";
      dock.className = "rr-flt-bulk-dock";
      dock.innerHTML =
        '<span class="badge b-green mono" id="rrFltBulkLbl">0 selected</span>' +
        '<button type="button" class="btn btn-amber btn-xs" data-fbulk="maintenance_on">Maint ON</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-fbulk="maintenance_off">Maint OFF</button>' +
        '<button type="button" class="btn btn-cyan btn-xs" data-fbulk="set_group">Assign Group</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-fbulk="power_eco">Force Eco</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-fbulk="restart_redis">Restart Redis</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="rrFltBulkClrBtn">✕</button>';
      document.body.appendChild(dock);
      bindBulkDock(dock);
    }

    bindEvents(root);
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function updateBulkDock() {
    const d = document.getElementById("rrFltBulkDock");
    const l = document.getElementById("rrFltBulkLbl");
    if (!d) return;
    d.classList.toggle("show", selectedNodeIds.size > 0);
    if (l) l.textContent = selectedNodeIds.size + " selected";
  }

  function getFilteredNodes() {
    let list = (overviewCache && overviewCache.nodes) ? overviewCache.nodes.slice() : [];
    const q = filterState.q.trim().toLowerCase();
    if (filterState.platform !== "all") list = list.filter((n) => n.platform === filterState.platform);
    if (filterState.status === "online") list = list.filter((n) => n.online);
    else if (filterState.status === "offline") list = list.filter((n) => !n.online);
    else if (filterState.status === "maintenance") list = list.filter((n) => n.maintenance);
    if (filterState.group !== "all") list = list.filter((n) => n.group === filterState.group);
    if (q) {
      list = list.filter((n) =>
        (n.nodeName + " " + n.nodeId + " " + n.group + " " + (n.tags || []).join(" ") + " " + (n.profile && n.profile.deviceName || "") + " " + (n.metrics && n.metrics.ip || "")).toLowerCase().includes(q)
      );
    }
    if (filterState.sort === "health") list.sort((a, b) => b.health.score - a.health.score);
    else if (filterState.sort === "keys") list.sort((a, b) => b.metrics.totalKeys - a.metrics.totalKeys);
    else if (filterState.sort === "temp") list.sort((a, b) => (Number(b.metrics.tempC || -1) - Number(a.metrics.tempC || -1)));
    else if (filterState.sort === "name") list.sort((a, b) => a.nodeName.localeCompare(b.nodeName));
    else list.sort((a, b) => (Number(b.online) - Number(a.online)) || (b.health.score - a.health.score));
    return list;
  }

  function renderFleetNodes() {
    const mount = document.getElementById("rrFltNodesMount");
    if (!mount) return;
    const list = getFilteredNodes();
    const activeId = window.state && window.state.activeNodeId;

    if (!list.length) {
      mount.innerHTML =
        '<div class="rr-tok-empty">' +
          '<span class="badge b-cyan">NO MATCHING DEVICES</span>' +
          "<h4>No Devices Match Your Active Filters</h4>" +
          "<p>Reset your search filters or link a new Android Termux phone, desktop PC, Render container, or GitHub Cloud pool.</p>" +
          '<button type="button" class="btn btn-sm" id="rrFltEmptyLinkBtn">+ Link New Device</button>' +
        "</div>";
      return;
    }

    if (viewLayout === "table") {
      mount.innerHTML =
        '<div class="card" style="padding:0;overflow:hidden;"><div class="table-scroll"><table>' +
          '<thead><tr><th style="width:28px;"></th><th>Device / Platform</th><th>Status</th><th>Health</th><th>CPU / RAM</th><th>Bat / Temp</th><th>Keys / RTT</th><th>Group</th><th>Actions</th></tr></thead>' +
          "<tbody>" + list.map((n) => {
            const pr = pingResultsMap[n.nodeId];
            return "<tr>" +
              '<td><input type="checkbox" data-flt-chk="' + esc(n.nodeId) + '"' + (selectedNodeIds.has(n.nodeId) ? " checked" : "") + " /></td>" +
              '<td><strong>' + esc(n.nodeName) + '</strong><div class="mono text-xs muted">' + esc(n.platform.toUpperCase()) + " · " + esc(n.nodeId) + "</div></td>" +
              '<td><span class="badge ' + (n.online ? "b-green" : "b-red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + "</span>" + (n.maintenance ? ' <span class="badge b-amber">MAINT</span>' : "") + "</td>" +
              '<td class="mono"><strong>' + n.health.score + "%</strong> (" + esc(n.health.grade) + ")</td>" +
              '<td class="mono">' + (n.metrics.cpuPct != null ? n.metrics.cpuPct + "%" : "--") + " / " + (n.metrics.memUsedPct != null ? n.metrics.memUsedPct + "%" : "--") + "</td>" +
              '<td class="mono">' + (n.metrics.batPct != null ? n.metrics.batPct + "%" : "AC") + " · " + (n.metrics.tempC != null ? n.metrics.tempC + "°C" : "--") + "</td>" +
              '<td class="mono">' + n.metrics.totalKeys.toLocaleString() + " · " + (pr ? (pr.rttMs + "ms") : (n.metrics.p95Ms != null ? n.metrics.p95Ms + "ms" : "--")) + "</td>" +
              '<td class="mono">' + esc(n.group) + "</td>" +
              '<td><div class="flex gap-4"><button type="button" class="btn btn-cyan btn-xs" data-flt-select="' + esc(n.nodeId) + '">Use</button><button type="button" class="btn btn-ghost btn-xs" data-flt-drawer="' + esc(n.nodeId) + '">Inspect</button></div></td>' +
            "</tr>";
          }).join("") + "</tbody></table></div></div>";
      return;
    }

    mount.innerHTML = '<div class="rr-flt-cards">' + list.map((n, idx) => {
      const isAct = n.nodeId === activeId;
      const sel = selectedNodeIds.has(n.nodeId);
      const pr = pingResultsMap[n.nodeId];
      const isNativeApp = n.clientOrigin === "android_app" || (n.profile && (n.profile.clientSource === "android_app" || n.profile.appPackage === "com.redrelay.android")) || String(n.agentVersion || "").toLowerCase().includes("android");
      const platLabel = isNativeApp ? "ANDROID APP" : (n.platform === "termux" ? "TERMUX CLI" : n.platform.toUpperCase());
      const platBadge = typeof window.renderNodePlatformBadge === "function"
        ? window.renderNodePlatformBadge(n)
        : ('<span class="badge b-cyan">' + platformIcon(n.platform) + " " + platLabel + "</span>");
      const cls = "rr-flt-card" + (isAct ? " is-active" : "") + (n.maintenance ? " is-maint" : "");
      return '<div class="' + cls + '" style="animation-delay:' + Math.min(idx * 30, 180) + 'ms;">' +
        '<div class="rr-flt-card-head">' +
          '<div style="min-width:0;flex:1;">' +
            '<div class="flex items-center gap-6 wrap mb-4">' +
              '<input type="checkbox" data-flt-chk="' + esc(n.nodeId) + '"' + (sel ? " checked" : "") + ' aria-label="Select ' + esc(n.nodeName) + '" />' +
              '<span class="badge ' + (n.online ? "b-green" : "b-red") + '">' + (n.online ? "● ONLINE" : "● OFFLINE") + "</span>" +
              platBadge +
              (isAct ? '<span class="badge b-green">ACTIVE</span>' : "") +
              (n.maintenance ? '<span class="badge b-amber">MAINT</span>' : "") +
              (n.outdated ? '<span class="badge b-brand" title="Update available: v' + esc(n.recommendedVersion) + '">v' + esc(n.agentVersion) + " ↑</span>" : "") +
            "</div>" +
            '<div style="font-size:16px;font-weight:840;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(n.nodeName) + "</div>" +
            '<div class="mono text-xs muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc((n.profile && n.profile.deviceName) || n.deviceId) + " · " + esc(n.nodeId) + "</div>" +
          "</div>" +
          scoreRingSvg(n.health.score, n.health.grade, "mini") +
        "</div>" +

        '<div class="rr-flt-mgrid">' +
          '<div class="rr-flt-mtile"><span>CPU / RAM</span><strong>' + (n.metrics.cpuPct != null ? n.metrics.cpuPct + "%" : "--") + " · " + (n.metrics.memUsedPct != null ? n.metrics.memUsedPct + "%" : "--") + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>' + (n.platform === "render" || n.platform === "github" ? "Public IP" : "Battery / Temp") + '</span><strong>' + (n.platform === "render" || n.platform === "github" ? esc(n.metrics.ip || "Hidden") : ((n.metrics.batPct != null ? n.metrics.batPct + "%" + (n.metrics.charging ? " ⚡" : "") : "AC") + " · " + (n.metrics.tempC != null ? n.metrics.tempC + "°C" : "--"))) + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>Keys / Redis Mem</span><strong>' + n.metrics.totalKeys.toLocaleString() + " · " + esc(n.metrics.redisMemHuman) + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>RTT / Heartbeat</span><strong>' + (pr ? (pr.rttMs + "ms PONG") : (n.metrics.p95Ms != null ? ("P95 " + n.metrics.p95Ms + "ms") : (n.lastHeartbeatAt ? new Date(n.lastHeartbeatAt).toLocaleTimeString() : "--"))) + "</strong></div>" +
        "</div>" +

        '<div class="flex gap-4 wrap">' +
          '<span class="badge b-purple">' + esc(n.group) + "</span>" +
          (n.failover && n.failover.enabled ? '<span class="badge b-green">HA READY</span>' : '<span class="badge b-amber">SINGLE NODE</span>') +
          (n.openAlerts > 0 ? ('<span class="badge b-red">' + n.openAlerts + " alerts</span>") : "") +
          (n.tags || []).slice(0, 3).map((tg) => '<span class="badge b-cyan">#' + esc(tg) + "</span>").join("") +
        "</div>" +

        '<div class="flex justify-between items-center wrap gap-6 mt-2">' +
          '<div class="flex gap-4 wrap">' +
            '<button type="button" class="btn ' + (isAct ? "btn-ghost" : "btn-sm") + ' btn-xs" data-flt-select="' + esc(n.nodeId) + '">' + (isAct ? "✓ Active" : "Switch Active") + "</button>" +
            '<button type="button" class="btn btn-cyan btn-xs" data-flt-ping="' + esc(n.nodeId) + '">' + IC.bolt + " Ping</button>" +
            '<button type="button" class="btn btn-ghost btn-xs" data-flt-hw="' + esc(n.nodeId) + '">' + IC.cpu + " Hardware</button>" +
          "</div>" +
          '<button type="button" class="btn btn-ghost btn-xs" data-flt-drawer="' + esc(n.nodeId) + '">Inspect →</button>' +
        "</div>" +
      "</div>";
    }).join("") + "</div>";
  }

  function renderHardwarePane() {
    if (!overviewCache) return;
    const nodes = overviewCache.nodes || [];
    const targetId = inspectNodeId || (window.state && window.state.activeNodeId) || (nodes[0] && nodes[0].nodeId);
    const n = nodes.find((x) => x.nodeId === targetId) || nodes[0];
    const sel = document.getElementById("rrHwNodeSel");
    if (sel) {
      sel.innerHTML = nodes.map((x) => '<option value="' + esc(x.nodeId) + '">' + (x.online ? "● " : "○ ") + esc(x.nodeName) + " [" + x.platform + "]</option>").join("");
      if (n) sel.value = n.nodeId;
    }
    if (!n) return;
    const m = n.metrics;
    const p = n.profile || {};

    const tiles = document.getElementById("rrHwTilesMount");
    if (tiles) {
      tiles.innerHTML =
        '<div class="rr-hw-tile"><div class="card-title">Battery &amp; Power <span class="badge ' + (m.charging ? "b-green" : "b-amber") + '">' + (m.charging ? "CHARGING" : "POWER") + '</span></div><div class="kpi">' + (m.batPct != null ? m.batPct + "%" : "AC/Cloud") + '</div><div class="kpi-sub">Temp: ' + (m.tempC != null ? m.tempC + "°C" : "N/A") + '</div><div class="bar-bg"><div class="bar-fill" style="width:' + (m.batPct || 100) + '%"></div></div></div>' +
        '<div class="rr-hw-tile"><div class="card-title">CPU &amp; Memory</div><div class="kpi">' + (m.cpuPct != null ? m.cpuPct + "%" : "--") + '</div><div class="kpi-sub">' + (m.cpuCores || "?") + " cores · RAM " + (m.memUsedPct != null ? m.memUsedPct + "%" : "--") + '</div><div class="bar-bg"><div class="bar-fill" style="width:' + (m.memUsedPct || 0) + '%"></div></div></div>' +
        '<div class="rr-hw-tile"><div class="card-title">Network &amp; Carrier <span class="badge b-cyan">' + esc(m.transport) + '</span></div><div class="kpi" style="font-size:19px;">' + esc(m.operator || m.transport) + '</div><div class="kpi-sub">↓ ' + fmtBytes(m.dlBps) + "/s · ↑ " + fmtBytes(m.ulBps) + '/s</div><div class="kpi-sub mono">IP: ' + esc(m.ip || "--") + "</div></div>" +
        '<div class="rr-hw-tile"><div class="card-title">Redis &amp; Data Today</div><div class="kpi">' + fmtBytes(m.dataTodayBytes) + '</div><div class="kpi-sub">' + m.totalKeys.toLocaleString() + " keys · " + esc(m.redisMemHuman) + '</div><div class="kpi-sub">RDB Disk: ' + fmtBytes(m.rdbBytes) + "</div></div>";
    }

    const pwrB = document.getElementById("rrHwPwrBadge");
    if (pwrB) pwrB.textContent = String(n.powerOverride || "auto").toUpperCase();
    document.querySelectorAll("#rrHwPwrGrid [data-hw-pwr]").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-hw-pwr") === (n.powerOverride || "auto"));
    });

    const specs = document.getElementById("rrHwSpecsMount");
    if (specs) {
      specs.innerHTML =
        '<div class="card">' +
          '<div class="card-title">Hardware &amp; OS Specifications</div>' +
          '<div class="spec-row"><span class="muted">Model / OS</span><strong class="mono">' + esc((p.deviceName || n.nodeName) + " · " + (p.osLabel || (p.androidVersion ? ("Android " + p.androidVersion) : n.platform))) + "</strong></div>" +
          '<div class="spec-row"><span class="muted">SoC / Arch</span><strong class="mono">' + esc((p.soc || "?") + " (" + (p.arch || "?") + ")") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">System RAM</span><strong class="mono">' + (m.memTotalMb ? ((m.memUsedMb || 0) + " / " + m.memTotalMb + " MB") : "N/A") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Storage</span><strong class="mono">' + (m.storageTotalGb ? ((m.storageUsedGb || 0) + " / " + m.storageTotalGb + " GB (" + m.storagePct + "%)") : "N/A") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Agent / Device Uptime</span><strong class="mono">' + fmtUptime(m.uptimeSec) + " / " + fmtUptime(m.osUptimeSec) + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Agent Version</span><strong class="mono">v' + esc(n.agentVersion) + (n.outdated ? (' (Latest v' + esc(n.recommendedVersion) + ")") : " ✓") + "</strong></div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>' + IC.pin + ' Live GPS &amp; Health Diagnostics</span><span class="badge ' + (n.health.score >= 80 ? "b-green" : "b-amber") + '">' + n.health.score + "% " + esc(n.health.grade) + "</span></div>" +
          (m.gpsAvailable
            ? ('<div class="spec-row"><span class="muted">Coordinates</span><strong class="mono">' + m.gps.lat + ", " + m.gps.lon + '</strong></div><div class="spec-row"><span class="muted">Accuracy</span><strong class="mono">+/-' + (m.gps.accuracyM ?? "?") + 'm</strong></div><div class="mt-10 flex gap-8"><a href="https://maps.google.com/?q=' + m.gps.lat + "," + m.gps.lon + '" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Open Google Maps ↗</a><button type="button" class="btn btn-ghost btn-sm" data-copy-gps="' + m.gps.lat + "," + m.gps.lon + '">Copy Coords</button></div>')
            : '<div class="muted text-xs mb-12">GPS is opt-in (off by default for privacy) or unavailable on cloud containers. Enable in Settings → Privacy if needed.</div>') +
          '<div class="card-title mt-12">Health Findings</div>' +
          ((n.health.reasons && n.health.reasons.length)
            ? n.health.reasons.map((r) => '<div class="rr-tok-check-row"><span>⚠️ ' + esc(r) + "</span></div>").join("")
            : '<div class="badge b-green">ALL HARDWARE SENSORS NOMINAL</div>') +
        "</div>";
    }
  }

  function renderFailoverPane() {
    if (!overviewCache) return;
    const nodes = overviewCache.nodes || [];
    const pSel = document.getElementById("rrFoPrimarySel");
    const sSel = document.getElementById("rrFoStandbySel");
    const primaryId = (pSel && pSel.value && nodes.some((x) => x.nodeId === pSel.value))
      ? pSel.value
      : ((window.state && window.state.activeNodeId) || (nodes[0] && nodes[0].nodeId));
    const pNode = nodes.find((x) => x.nodeId === primaryId) || nodes[0];

    if (pSel) {
      pSel.innerHTML = nodes.map((x) => '<option value="' + esc(x.nodeId) + '">' + (x.online ? "● " : "○ ") + esc(x.nodeName) + " [" + x.platform + "]</option>").join("");
      if (pNode) pSel.value = pNode.nodeId;
    }
    if (sSel && pNode) {
      const others = nodes.filter((x) => x.nodeId !== pNode.nodeId);
      sSel.innerHTML = '<option value="">None (Single Node)</option>' + others.map((x) => '<option value="' + esc(x.nodeId) + '">' + (x.online ? "● " : "○ ") + esc(x.nodeName) + " [" + x.platform + "]</option>").join("");
      sSel.value = (pNode.failover && pNode.failover.standbyNodeId) || "";
      document.getElementById("rrFoSyncSec").value = String((pNode.failover && pNode.failover.syncIntervalSec) || 60);
      document.getElementById("rrFoGraceSec").value = String((pNode.failover && pNode.failover.offlineGraceSec) || 35);
      document.getElementById("rrFoEnableChk").checked = Boolean(pNode.failover && pNode.failover.enabled);
      const sb = document.getElementById("rrFoStateBadge");
      if (sb) {
        const routed = Boolean(pNode.failover && pNode.failover.activeRoute);
        sb.textContent = routed ? ("ROUTED -> " + pNode.failover.activeRoute) : (pNode.failover && pNode.failover.enabled ? "HA ARMED" : "DIRECT");
        sb.className = "badge " + (routed ? "b-amber" : (pNode.failover && pNode.failover.enabled ? "b-green" : "b-cyan"));
      }
    }

    const mBox = document.getElementById("rrFoMatrixBox");
    if (mBox) {
      mBox.innerHTML = nodes.map((x) => {
        const fo = x.failover || {};
        const stNode = nodes.find((y) => y.nodeId === fo.standbyNodeId);
        return '<div class="rr-tok-check-row"><div><strong>' + esc(x.nodeName) + '</strong><div class="muted text-xs mono">' + (stNode ? ("Standby: " + esc(stNode.nodeName)) : "No standby assigned") + '</div></div><span class="badge ' + (fo.activeRoute ? "b-amber" : fo.enabled ? "b-green" : "b-purple") + '">' + (fo.activeRoute ? "FAILED OVER" : fo.enabled ? "HA ARMED" : "DIRECT") + "</span></div>";
      }).join("") || '<div class="muted">No nodes linked.</div>';
    }
  }

  function openNodeInspectorDrawer(nodeId) {
    if (!overviewCache) return;
    const n = (overviewCache.nodes || []).find((x) => x.nodeId === nodeId);
    if (!n) return;
    const old = document.getElementById("rrFltDrawer");
    if (old) old.remove();
    const bd = document.createElement("div");
    bd.id = "rrFltDrawer";
    bd.className = "drawer-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.innerHTML =
      '<div class="drawer-panel">' +
        '<div class="modal-head"><div><h3>' + esc(n.nodeName) + '</h3><div class="mono muted text-xs">' + esc(n.nodeId) + " · " + esc(n.platform.toUpperCase()) + " · v" + esc(n.agentVersion) + '</div></div><button type="button" class="btn btn-ghost btn-sm" id="rrFdClose">✕</button></div>' +
        '<div class="field"><label>Rename Node</label><div class="flex gap-6"><input id="rrFdNameIn" value="' + esc(n.nodeName) + '" /><button type="button" class="btn btn-cyan btn-sm" id="rrFdRenameBtn">Rename</button></div></div>' +
        '<div class="grid grid-2" style="gap:8px;">' +
          '<div class="field"><label>Fleet Group</label><input id="rrFdGrpIn" value="' + esc(n.group) + '" /></div>' +
          '<div class="field"><label>Tags (comma-separated)</label><input id="rrFdTagsIn" value="' + esc((n.tags || []).join(", ")) + '" /></div>' +
        "</div>" +
        '<div class="rr-toggle-list mb-12">' +
          '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>Maintenance Mode</span></div><div class="rr-toggle-desc">Suppresses offline alarm noise while servicing this device.</div></div><label class="rr-switch"><input type="checkbox" id="rrFdMaintChk"' + (n.maintenance ? " checked" : "") + ' /><span class="rr-switch-track"></span></label></div>' +
        "</div>" +
        '<button type="button" class="btn btn-sm btn-block mb-14" id="rrFdSaveMetaBtn">Save Fleet Metadata</button>' +
        '<div class="card-title">Quick Remote Controls</div>' +
        '<div class="flex gap-6 wrap mb-14">' +
          '<button type="button" class="btn btn-cyan btn-xs" id="rrFdUseBtn">Set Active Node</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" id="rrFdRestartBtn">Restart Redis</button>' +
          '<button type="button" class="btn btn-amber btn-xs" id="rrFdDiscBtn">Safe Disconnect</button>' +
          '<button type="button" class="btn btn-danger btn-xs" id="rrFdUnlinkBtn">Unlink Device</button>' +
        "</div>" +
        '<div class="card-title">Health Score (' + n.health.score + "% · " + esc(n.health.grade) + ")</div>" +
        ((n.health.reasons && n.health.reasons.length) ? n.health.reasons.map((r) => '<div class="rr-tok-check-row"><span>⚠️ ' + esc(r) + "</span></div>").join("") : '<div class="badge b-green">ALL SYSTEMS NOMINAL</div>') +
      "</div>";

    document.body.appendChild(bd);
    const close = () => bd.remove();
    bd.addEventListener("click", (e) => { if (e.target === bd) close(); });
    bd.querySelector("#rrFdClose").addEventListener("click", close);

    bd.querySelector("#rrFdRenameBtn").addEventListener("click", async () => {
      try {
        await window.api("/api/nodes/" + encodeURIComponent(n.nodeId) + "/rename", { method: "POST", body: { nodeName: bd.querySelector("#rrFdNameIn").value.trim() } });
        window.toast("Device renamed!", { type: "success" });
        if (typeof window.loadNodes === "function") window.loadNodes(window.state.activeNodeId);
        refreshFleetOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    bd.querySelector("#rrFdSaveMetaBtn").addEventListener("click", async () => {
      try {
        await window.api("/api/nodes/" + encodeURIComponent(n.nodeId) + "/fleet", {
          method: "POST",
          body: { group: bd.querySelector("#rrFdGrpIn").value.trim(), tags: bd.querySelector("#rrFdTagsIn").value.trim(), maintenance: Boolean(bd.querySelector("#rrFdMaintChk").checked) }
        });
        window.toast("Fleet metadata updated!", { type: "success" });
        close();
        refreshFleetOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    bd.querySelector("#rrFdUseBtn").addEventListener("click", () => {
      if (typeof window.selectActiveNode === "function") window.selectActiveNode(n.nodeId);
      close();
      refreshFleetOverview();
    });
    bd.querySelector("#rrFdRestartBtn").addEventListener("click", async () => {
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(n.nodeId) + "/fleet", { method: "POST", body: { action: "restart_redis" } }); window.toast(r.message, { type: "success" }); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
    bd.querySelector("#rrFdDiscBtn").addEventListener("click", async () => {
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(n.nodeId) + "/fleet", { method: "POST", body: { action: "disconnect" } }); window.toast(r.message, { type: "warning" }); refreshFleetOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
    bd.querySelector("#rrFdUnlinkBtn").addEventListener("click", () => {
      close();
      window.askConfirm({
        title: 'Unlink "' + n.nodeName + '"?',
        message: "Disconnects this device immediately and revokes its cloud credentials & tokens.",
        requireWord: "UNLINK",
        btnText: "Unlink Device",
        onConfirm: async () => {
          try {
            await window.api("/api/nodes/" + encodeURIComponent(n.nodeId), { method: "DELETE" });
            window.toast("Device unlinked", { type: "warning" });
            if (typeof window.loadNodes === "function") await window.loadNodes();
            refreshFleetOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });
  }

  function hydrateFleetUi() {
    if (!overviewCache) return;
    const st = overviewCache.stats || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const grade = st.avgHealthScore >= 90 ? "A+" : st.avgHealthScore >= 80 ? "A" : st.avgHealthScore >= 68 ? "B" : st.avgHealthScore >= 50 ? "C" : "D";

    const rh = document.getElementById("rrFltHeroRingHost");
    if (rh) rh.innerHTML = scoreRingSvg(st.avgHealthScore, grade, "hero");
    setTxt("rrFltHeroBeacon", (st.onlineNodes || 0) + " / " + (st.totalNodes || 0) + " ONLINE");
    setTxt("rrFltHeroVerBadge", "TARGET v" + (overviewCache.recommendedVersion || "3.2.7"));

    setTxt("rrFltKpiOnline", (st.onlineNodes || 0) + " / " + (st.totalNodes || 0));
    setTxt("rrFltKpiMaint", (st.maintenanceNodes || 0) + " in maintenance");
    setTxt("rrFltKpiKeys", Number(st.totalKeys || 0).toLocaleString());
    setTxt("rrFltKpiOps", (st.totalOpsPerSec || 0) + " ops/s total");
    setTxt("rrFltKpiHealth", (st.avgHealthScore || 100) + "%");
    setTxt("rrFltKpiTemp", "Peak Temp: " + (st.maxTempC != null ? st.maxTempC + "°C" : "--"));
    setTxt("rrFltKpiApps", (st.totalApps || 0) + " apps");
    setTxt("rrFltKpiAlerts", (st.totalOpenAlerts || 0) + " open alerts");
    setTxt("rrFltKpiBat", st.avgBatteryPct != null ? (st.avgBatteryPct + "%") : "AC/Cloud");
    const bp = st.byPlatform || {};
    setTxt("rrFltKpiPlat", (bp.termux || 0) + " Ph · " + (bp.pc || 0) + " PC · " + ((bp.render || 0) + (bp.github || 0)) + " Cloud");
    setTxt("rrFltKpiVer", (st.upToDateNodes || 0) + " / " + (st.totalNodes || 0));
    setTxt("rrFltKpiOut", (st.outdatedNodes || 0) + " outdated");
    setTxt("rrFltCntNodes", String(st.totalNodes || 0));

    // Populate group filter & compare selects
    const gSel = document.getElementById("rrFltGrpSel");
    if (gSel) {
      const prev = gSel.value || "all";
      gSel.innerHTML = '<option value="all">Group: All</option>' + (overviewCache.groups || []).map((g) => '<option value="' + esc(g) + '">' + esc(g) + "</option>").join("");
      gSel.value = prev;
    }
    const nodes = overviewCache.nodes || [];
    ["rrCmpLeftSel", "rrCmpRightSel"].forEach((sid, idx) => {
      const el = document.getElementById(sid);
      if (!el) return;
      const prev = el.value;
      el.innerHTML = nodes.map((x) => '<option value="' + esc(x.nodeId) + '">' + esc(x.nodeName) + " [" + x.platform + "]</option>").join("");
      if (prev && nodes.some((x) => x.nodeId === prev)) el.value = prev;
      else if (nodes[idx]) el.value = nodes[idx].nodeId;
    });

    const audBox = document.getElementById("rrFltAuditBox");
    if (audBox) {
      const logs = overviewCache.recentLogs || [];
      audBox.innerHTML = logs.length
        ? logs.map((l) => '<div class="rr-tok-check-row"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted text-xs">' + esc(l.message) + '</div></div><span class="mono muted text-xs">' + esc(new Date(l.timestamp).toLocaleString()) + "</span></div>").join("")
        : '<div class="muted text-sm">No fleet lifecycle events recorded yet.</div>';
    }

    renderFleetNodes();
    renderHardwarePane();
    renderFailoverPane();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  async function refreshFleetOverview() {
    mountFleetStudio();
    try {
      overviewCache = await window.api("/api/fleet/overview");
      hydrateFleetUi();
    } catch (err) {
      const m = document.getElementById("rrFltNodesMount");
      if (m) m.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function bindBulkDock(dock) {
    dock.querySelector("#rrFltBulkClrBtn").addEventListener("click", () => { selectedNodeIds.clear(); updateBulkDock(); renderFleetNodes(); });
    dock.addEventListener("click", async (e) => {
      const b = e.target.closest("[data-fbulk]");
      if (!b) return;
      const ids = Array.from(selectedNodeIds);
      if (!ids.length) return;
      const act = b.getAttribute("data-fbulk");
      if (act === "set_group") {
        const old = document.getElementById("rrFltGrpModal");
        if (old) old.remove();
        const m = document.createElement("div");
        m.id = "rrFltGrpModal"; m.className = "modal-bg";
        m.innerHTML = '<div class="modal" style="max-width:400px;"><div class="modal-head"><h3>Assign Fleet Group (' + ids.length + ' Nodes)</h3><button type="button" class="btn btn-ghost btn-sm" id="rrFgClose">✕</button></div><div class="field"><label>Group Name</label><input id="rrFgVal" placeholder="e.g. prod-eu" value="prod-primary" /></div><button type="button" class="btn btn-block" id="rrFgApply">Apply Group</button></div>';
        document.body.appendChild(m);
        m.addEventListener("click", (ev) => { if (ev.target === m) m.remove(); });
        m.querySelector("#rrFgClose").addEventListener("click", () => m.remove());
        m.querySelector("#rrFgApply").addEventListener("click", async () => {
          try {
            await window.api("/api/fleet/bulk-action", { method: "POST", body: { nodeIds: ids, action: "set_group", group: m.querySelector("#rrFgVal").value.trim() } });
            m.remove();
            window.toast("Assigned group to " + ids.length + " nodes!", { type: "success" });
            selectedNodeIds.clear(); updateBulkDock(); refreshFleetOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        });
        return;
      }
      const payload = act === "power_eco" ? { nodeIds: ids, action: "power_override", override: "charging_eco" } : { nodeIds: ids, action: act };
      try {
        const r = await window.api("/api/fleet/bulk-action", { method: "POST", body: payload });
        window.toast("Bulk action applied to " + r.affected + " device(s)!", { type: "success" });
        selectedNodeIds.clear(); updateBulkDock(); refreshFleetOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-flt-sub]");
      if (sub) {
        activeSubTab = sub.getAttribute("data-flt-sub");
        root.querySelectorAll("[data-flt-sub]").forEach((b) => b.classList.toggle("active", b === sub));
        root.querySelectorAll("[data-flt-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-flt-pane") !== activeSubTab));
        if (activeSubTab === "hardware") renderHardwarePane();
        if (activeSubTab === "failover") renderFailoverPane();
        return;
      }

      const vw = e.target.closest("[data-flt-view]");
      if (vw) {
        viewLayout = vw.getAttribute("data-flt-view");
        root.querySelectorAll("[data-flt-view]").forEach((b) => b.classList.toggle("active", b === vw));
        return renderFleetNodes();
      }

      if (e.target && e.target.id === "rrFltEmptyLinkBtn") { if (typeof window.openModal === "function") window.openModal("linkGuideModal"); return; }

      const chk = e.target.closest("[data-flt-chk]");
      if (chk) {
        const id = chk.getAttribute("data-flt-chk");
        if (chk.checked) selectedNodeIds.add(id); else selectedNodeIds.delete(id);
        updateBulkDock();
        return;
      }

      const selBtn = e.target.closest("[data-flt-select]");
      if (selBtn) {
        const nid = selBtn.getAttribute("data-flt-select");
        if (typeof window.selectActiveNode === "function") window.selectActiveNode(nid);
        inspectNodeId = nid;
        renderFleetNodes();
        return;
      }

      const hwBtn = e.target.closest("[data-flt-hw]");
      if (hwBtn) {
        inspectNodeId = hwBtn.getAttribute("data-flt-hw");
        activeSubTab = "hardware";
        root.querySelectorAll("[data-flt-sub]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-flt-sub") === "hardware"));
        root.querySelectorAll("[data-flt-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-flt-pane") !== "hardware"));
        renderHardwarePane();
        return;
      }

      const drw = e.target.closest("[data-flt-drawer]");
      if (drw) return openNodeInspectorDrawer(drw.getAttribute("data-flt-drawer"));

      const pingBtn = e.target.closest("[data-flt-ping]");
      if (pingBtn) {
        const nid = pingBtn.getAttribute("data-flt-ping");
        pingBtn.disabled = true;
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/0/ping", { method: "POST" });
          pingResultsMap[nid] = { rttMs: r.rttMs, redisMs: r.redisMs, keysDb0: r.keys };
          window.toast("PONG in " + r.rttMs + "ms (Redis " + r.redisMs + "ms)!", { type: "success" });
          renderFleetNodes();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        finally { pingBtn.disabled = false; }
        return;
      }

      const pwrBtn = e.target.closest("[data-hw-pwr]");
      if (pwrBtn) {
        const nid = document.getElementById("rrHwNodeSel").value;
        const override = pwrBtn.getAttribute("data-hw-pwr");
        if (!nid) return;
        try {
          const r = await window.api("/api/fleet/nodes/" + encodeURIComponent(nid) + "/power", { method: "POST", body: { override } });
          window.toast("Power profile set to " + override + (r.appliedLive ? " (live)" : " (saved)"), { type: "success" });
          refreshFleetOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const cGps = e.target.closest("[data-copy-gps]");
      if (cGps && typeof window.copyText === "function") window.copyText(cGps.getAttribute("data-copy-gps"));
    });

    const on = (id, ev, fn) => { const el = root.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrFltRefreshBtn", "click", refreshFleetOverview);
    on("rrFltLinkBtn", "click", () => { if (typeof window.openModal === "function") window.openModal("linkGuideModal"); });

    on("rrFltSearchIn", "input", (e) => { filterState.q = e.target.value; renderFleetNodes(); });
    on("rrFltPlatSel", "change", (e) => { filterState.platform = e.target.value; renderFleetNodes(); });
    on("rrFltStatSel", "change", (e) => { filterState.status = e.target.value; renderFleetNodes(); });
    on("rrFltGrpSel", "change", (e) => { filterState.group = e.target.value; renderFleetNodes(); });
    on("rrFltSortSel", "change", (e) => { filterState.sort = e.target.value; renderFleetNodes(); });

    on("rrFltPingAllBtn", "click", async () => {
      try {
        const r = await window.api("/api/fleet/ping-all", { method: "POST" });
        (r.results || []).forEach((x) => { if (x.ok) pingResultsMap[x.nodeId] = x; });
        window.toast("Pinged fleet: " + r.succeeded + " / " + r.count + " online nodes replied PONG!", { type: r.succeeded ? "success" : "info" });
        renderFleetNodes();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrFltSyncAllBtn", "click", async () => {
      try {
        const r = await window.api("/api/fleet/sync-all", { method: "POST" });
        window.toast("Synced telemetry on " + r.synced + " / " + r.total + " node(s)!", { type: "success" });
        refreshFleetOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrFltBgsaveAllBtn", "click", async () => {
      try {
        const r = await window.api("/api/fleet/bgsave-all", { method: "POST" });
        window.toast("Triggered BGSAVE on " + r.saved + " online node(s)!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrFltExportBtn", "click", async () => {
      try {
        const r = await window.api("/api/fleet/export");
        const blob = new Blob([JSON.stringify(r.report, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = r.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        window.toast("Exported Fleet Health Audit JSON!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrHwNodeSel", "change", (e) => { inspectNodeId = e.target.value; renderHardwarePane(); });
    on("rrHwSyncNowBtn", "click", async () => {
      const nid = document.getElementById("rrHwNodeSel").value;
      if (!nid) return;
      try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "telemetry_now", payload: { forceGps: true } } }); window.toast("Telemetry & GPS synced!", { type: "success" }); refreshFleetOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrHwRestartBtn", "click", async () => {
      const nid = document.getElementById("rrHwNodeSel").value;
      if (!nid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/fleet", { method: "POST", body: { action: "restart_redis" } }); window.toast(r.message, { type: "success" }); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrHwDiscBtn", "click", async () => {
      const nid = document.getElementById("rrHwNodeSel").value;
      if (!nid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/fleet", { method: "POST", body: { action: "disconnect" } }); window.toast(r.message, { type: "warning" }); refreshFleetOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    // HA Failover Studio handlers
    on("rrFoPrimarySel", "change", renderFailoverPane);
    on("rrFoSaveBtn", "click", async () => {
      const pid = document.getElementById("rrFoPrimarySel").value;
      if (!pid) return;
      try {
        await window.api("/api/nodes/" + encodeURIComponent(pid) + "/failover/config", {
          method: "POST",
          body: {
            enabled: Boolean(document.getElementById("rrFoEnableChk").checked),
            standbyNodeId: document.getElementById("rrFoStandbySel").value,
            syncIntervalSec: Number(document.getElementById("rrFoSyncSec").value || 60),
            offlineGraceSec: Number(document.getElementById("rrFoGraceSec").value || 35)
          }
        });
        window.toast("HA Failover policy saved!", { type: "success" });
        refreshFleetOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrFoSnapBtn", "click", async () => {
      const pid = document.getElementById("rrFoPrimarySel").value;
      if (!pid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(pid) + "/sync-snapshot", { method: "POST" }); window.toast("Snapshot mirrored (" + (r.snapshot && r.snapshot.totalKeys || 0) + " keys)!", { type: "success" }); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrFoSwitchBtn", "click", () => {
      const pid = document.getElementById("rrFoPrimarySel").value;
      const sid = document.getElementById("rrFoStandbySel").value;
      if (!pid || !sid) return window.toast("Select both Primary and Standby nodes first", { type: "warning" });
      window.askConfirm({
        title: "Trigger Manual HA Failover?",
        message: "Restores latest snapshot onto standby and transparently redirects app traffic.",
        btnText: "Switch to Standby",
        onConfirm: async () => {
          try { await window.api("/api/nodes/" + encodeURIComponent(pid) + "/failover/switch", { method: "POST", body: { targetNodeId: sid } }); window.toast("Failover switched cleanly!", { type: "success" }); refreshFleetOverview(); }
          catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });
    on("rrFoFailbackBtn", "click", async () => {
      const pid = document.getElementById("rrFoPrimarySel").value;
      if (!pid) return;
      try { await window.api("/api/nodes/" + encodeURIComponent(pid) + "/failover/failback", { method: "POST", body: {} }); window.toast("Safe Failback completed!", { type: "success" }); refreshFleetOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    // Side-by-Side Comparator
    on("rrCmpRunBtn", "click", async () => {
      const lId = document.getElementById("rrCmpLeftSel").value;
      const rId = document.getElementById("rrCmpRightSel").value;
      const host = document.getElementById("rrCmpTableHost");
      if (!lId || !rId || lId === rId) return window.toast("Pick two different devices to compare", { type: "warning" });
      try {
        const r = await window.api("/api/fleet/compare", { method: "POST", body: { leftNodeId: lId, rightNodeId: rId } });
        host.innerHTML =
          '<div class="table-scroll"><table><thead><tr><th>Metric</th><th>' + esc(r.left.nodeName) + " (" + esc(r.left.platform) + ")</th><th>" + esc(r.right.nodeName) + " (" + esc(r.right.platform) + ")</th></tr></thead><tbody>" +
          (r.rows || []).map((row) =>
            "<tr><td class='muted'>" + esc(row.label) + "</td><td class='mono " + (row.winner === "a" ? "rr-cmp-win" : "") + "'>" + esc(row.a) + (row.winner === "a" ? " ★" : "") + "</td><td class='mono " + (row.winner === "b" ? "rr-cmp-win" : "") + "'>" + esc(row.b) + (row.winner === "b" ? " ★" : "") + "</td></tr>"
          ).join("") +
          "</tbody></table></div>";
      } catch (err) { host.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>"; }
    });
  }

  // Override renderDevicesGrid cleanly so opening Devices & Fleet always uses v5.0 Studio
  window.renderDevicesGrid = async function v50RenderFleetStudio() {
    await refreshFleetOverview();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "devices") refreshFleetOverview();
  }, 120);
})();


