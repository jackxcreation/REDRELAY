(function () {
  "use strict";

  const SVG = {
    overview: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
    perf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    devices: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    browser: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    cli: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    dbs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/></svg>',
    tokens: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/></svg>',
    apps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v6m0 8v6M4.93 4.93l4.24 4.24m5.66 5.66l4.24 4.24M2 12h6m8 0h6"/></svg>',
    alerts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    backups: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/></svg>',
    logs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    panel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    sync: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>',
    logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
    user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    cloud: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
    code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
    err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    github: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    support: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>'
  };

  // Exact 5-Group Infrastructure IA
  const SIDEBAR_GROUPS = [
    {
      id: "overview", label: "Overview",
      items: [
        { id: "nav-overview", tab: "overview", label: "Overview", icon: "overview" },
        { id: "nav-perf", tab: "perf", label: "Performance", icon: "perf" }
      ]
    },
    {
      id: "infrastructure", label: "Infrastructure",
      items: [
        { id: "nav-devices", tab: "devices", label: "Devices & Fleet", icon: "devices" },
        { id: "nav-render", tab: "render", label: "Render Cloud", icon: "cloud", badgeId: "navRenderOnlineBadge" },
        { id: "nav-github", tab: "github", label: "GitHub Workflows", icon: "github", badgeId: "navGhActiveBadge" },
        { id: "nav-apps", tab: "apps", label: "Applications", icon: "apps" },
        { id: "nav-dbs", tab: "dbs", anchor: "dbsGrid", label: "Databases & Connections", icon: "dbs" },
        { id: "nav-tokens", tab: "dbs", anchor: "tokensDirectoryCard", label: "API Tokens & URIs", icon: "tokens" }
      ]
    },
    {
      id: "data", label: "Data Workspace",
      items: [
        { id: "nav-browser", tab: "browser", label: "Data Browser", icon: "browser" },
        { id: "nav-cli", tab: "cli", label: "Web CLI", icon: "cli" }
      ]
    },
    {
      id: "reliability", label: "Reliability",
      items: [
        { id: "nav-alerts", tab: "alerts", label: "Alerts", icon: "alerts", badgeId: "navAlertCount" },
        { id: "nav-backups", tab: "backups", label: "Backups", icon: "backups" },
        { id: "nav-logs", tab: "logs", label: "Activity & Error Logs", icon: "logs" }
      ]
    },
    {
      id: "system", label: "System",
      items: [
        { id: "nav-profile", tab: "profile", label: "Profile & Accounts", icon: "user" },
        { id: "nav-support", tab: "support", label: "Contact & Support", icon: "support", badgeId: "navSupportBadge" },
        { id: "nav-guide", tab: "guide", label: "Setup Guides", icon: "book" },
        { id: "nav-settings", tab: "settings", label: "Settings & Security", icon: "settings" }
      ]
    }
  ];

  const TAB_META = {
    overview: { crumb: "Overview", title: "Overview & Live Monitor", desc: "Real-time hub health, Redis memory, throughput, latency waterfall, and Connection Doctor." },
    perf: { crumb: "Overview / Performance", title: "Performance Center", desc: "Measured Hub-to-Node RTT percentiles, remote probes, and keyspace command analytics." },
    devices: { crumb: "Infrastructure / Fleet", title: "Devices & Fleet", desc: "Manage permanent Android Termux, desktop, Render, and GitHub Cloud nodes with live telemetry and failover." },
    render: { crumb: "Infrastructure / Render Cloud", title: "Render Cloud Command Center", desc: "Manage 24x7 Render Redis containers, 5-min anti-sleep keep-alive pings, scoped rrc_ keys, HA failover, memory tuning & deploy blueprints." },
    github: { crumb: "Infrastructure / GitHub Workflows", title: "GitHub Workflows & Live Data", desc: "Inspect active and closed GitHub workflow runs by unique Workflow ID, browse live Redis data, and configure Blue-Green rotation." },
    apps: { crumb: "Infrastructure / Applications", title: "Connected Applications", desc: "Monitor live SDK and WebSocket clients connected to your active node and revoke sessions instantly." },
    dbs: { crumb: "Infrastructure / Databases", title: "Databases & Connections", desc: "Configure isolated Redis logical databases (0–31), manage scoped jrt_ tokens, and generate REDRELAY_URI links." },
    browser: { crumb: "Data Workspace / Browser", title: "Data Browser", desc: "Search and filter keys across 32 Redis databases, edit JSON payloads, manage TTLs, clone, or bulk delete." },
    cli: { crumb: "Data Workspace / Web CLI", title: "Web CLI", desc: "Execute live Redis commands and atomic MULTI/EXEC pipelines directly on your active node." },
    alerts: { crumb: "Reliability / Alerts", title: "Alert Center", desc: "Track operational incidents, acknowledge or resolve alerts, and customize thresholds and webhooks." },
    backups: { crumb: "Reliability / Backups", title: "Backup & Restore", desc: "Create, verify SHA-256 checksums, and restore AES-256-GCM encrypted RDB snapshots." },
    logs: { crumb: "Reliability / Logs", title: "Activity & Error Logs", desc: "Audit persisted MongoDB records, inspect Hub error logs, and monitor the live SSE node stream." },
    guide: { crumb: "System / Setup Guides", title: "Setup & Architecture Guides", desc: "Step-by-step illustrated setup instructions for Android Termux, Render Cloud, GitHub Actions, PC, and App SDK." },
    settings: { crumb: "System / Settings", title: "Settings & Security", desc: "Configure Redis memory/eviction policies, power guard, telemetry privacy, account password, and sessions." },
    profile: { crumb: "System / Profile", title: "Operator Profile & Accounts", desc: "Manage your identity, connected GitHub, Render, Telegram & Webhook integrations, sessions, appearance, and account exports." },
    support: { crumb: "System / Contact & Support", title: "Contact, Support & Inbox", desc: "Submit bug reports, screenshots, videos, collaboration or meeting requests and receive replies directly inside Hub or Telegram." }
  };

  let activeNavId = "nav-overview";
  let notifCache = [];
  let cmdkKbIdx = 0;
  let lastFocusedEl = null;
  let lastSyncAt = null;
  let fleetFilterState = { query: "", status: "all", sort: "online" };
  let activeSettingsTab = "all";

  // --------------------------------------------------------------------------
  // 1. THEME & SIDEBAR COLLAPSE PREFERENCES (UI ONLY, ZERO SECRETS)
  // --------------------------------------------------------------------------
  const savedTheme = localStorage.getItem("rr_theme_v5") || localStorage.getItem("rr_theme_v4") || "dark";
  document.documentElement.setAttribute("data-theme", savedTheme);

  const appShell = document.getElementById("consoleView");
  if (appShell && localStorage.getItem("rr_sidebar_collapsed_v5") === "1") {
    appShell.classList.add("sidebar-collapsed");
  }

  // --------------------------------------------------------------------------
  // 2. REUSABLE ACCESSIBLE CUSTOM SELECTOR (RedRelaySelect)
  // --------------------------------------------------------------------------
  const customSelectMap = new WeakMap();
  const customSelectInstances = [];

  function closeAllCustomSelects(exceptWrap) {
    customSelectInstances.forEach((inst) => {
      if (inst.wrap !== exceptWrap) inst.close();
    });
  }

  function enhanceSelect(selectEl, opts) {
    if (!selectEl || selectEl.tagName !== "SELECT") return null;
    if (customSelectMap.has(selectEl)) {
      const existing = customSelectMap.get(selectEl);
      existing.sync();
      return existing;
    }

    const cfg = opts || {};
    const wrap = document.createElement("div");
    wrap.className = "rr-select" + (cfg.compact ? " compact" : "");
    if (selectEl.style.width) {
      wrap.style.width = selectEl.style.width;
    }

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "rr-select-trigger";
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    if (cfg.ariaLabel) trigger.setAttribute("aria-label", cfg.ariaLabel);

    const valSpan = document.createElement("span");
    valSpan.className = "rr-select-val";
    const chevSpan = document.createElement("span");
    chevSpan.className = "rr-select-chev";
    chevSpan.innerHTML = SVG.chev;
    trigger.appendChild(valSpan);
    trigger.appendChild(chevSpan);

    const panel = document.createElement("div");
    panel.className = "rr-select-panel hidden";
    panel.setAttribute("role", "listbox");

    const searchWrap = document.createElement("div");
    searchWrap.className = "rr-select-search hidden";
    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.placeholder = "Filter options...";
    searchInput.setAttribute("aria-label", "Filter options");
    searchWrap.appendChild(searchInput);

    const listEl = document.createElement("div");
    listEl.className = "rr-select-list";
    panel.appendChild(searchWrap);
    panel.appendChild(listEl);

    selectEl.parentNode.insertBefore(wrap, selectEl);
    wrap.appendChild(selectEl);
    wrap.appendChild(trigger);
    wrap.appendChild(panel);
    selectEl.classList.add("sr-only");
    selectEl.tabIndex = -1;

    let isOpen = false;
    let kbIdx = -1;
    let visibleBtns = [];

    function parseOptVisual(text) {
      const t = String(text || "");
      if (t.startsWith("● ")) return { dot: "on", clean: t.slice(2) };
      if (t.startsWith("○ ")) return { dot: "off", clean: t.slice(2) };
      return { dot: null, clean: t };
    }

    function renderTrigger() {
      trigger.disabled = Boolean(selectEl.disabled);
      const selOpt = selectEl.options[selectEl.selectedIndex];
      const rawText = selOpt ? selOpt.textContent : (cfg.placeholder || "Select...");
      const parsed = parseOptVisual(rawText);
      const lead = parsed.dot
        ? ('<span class="rr-opt-dot ' + parsed.dot + '" aria-hidden="true"></span>')
        : (cfg.icon ? ('<span class="rr-select-ic" aria-hidden="true">' + (SVG[cfg.icon] || "") + "</span>") : "");
      valSpan.innerHTML = lead + '<span style="overflow:hidden;text-overflow:ellipsis;">' + window.esc(parsed.clean) + "</span>";
    }

    function renderList(filterText) {
      const q = (filterText || "").trim().toLowerCase();
      const optsArr = Array.from(selectEl.options);
      const searchable = cfg.searchable !== undefined ? cfg.searchable : (optsArr.length > 8);
      searchWrap.classList.toggle("hidden", !searchable);

      const filtered = optsArr.filter((o) => !q || String(o.textContent || "").toLowerCase().includes(q));
      if (!filtered.length) {
        listEl.innerHTML = '<div class="rr-select-empty">No matching options</div>';
        visibleBtns = [];
        kbIdx = -1;
        return;
      }

      listEl.innerHTML = filtered.map((o) => {
        const isSel = o.value === selectEl.value && o.selected;
        const parsed = parseOptVisual(o.textContent);
        const dotHtml = parsed.dot ? ('<span class="rr-opt-dot ' + parsed.dot + '" aria-hidden="true"></span>') : "";
        return '<button type="button" role="option" class="rr-select-opt' + (isSel ? " selected" : "") + '"' +
          ' aria-selected="' + (isSel ? "true" : "false") + '"' +
          ' data-val="' + window.esc(o.value) + '"' + (o.disabled ? " disabled" : "") + ">" +
          '<span class="rr-select-opt-main">' + dotHtml + "<span>" + window.esc(parsed.clean) + "</span></span>" +
          '<span class="rr-select-check" aria-hidden="true">' + SVG.check + "</span>" +
        "</button>";
      }).join("");

      visibleBtns = Array.from(listEl.querySelectorAll(".rr-select-opt:not(:disabled)"));
      kbIdx = Math.max(0, visibleBtns.findIndex((b) => b.classList.contains("selected")));
    }

    function open() {
      if (selectEl.disabled || isOpen) return;
      closeAllCustomSelects(wrap);
      isOpen = true;
      searchInput.value = "";
      renderList("");

      // Auto flip-up when near bottom of viewport
      const rect = trigger.getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      wrap.classList.toggle("drop-up", spaceBelow < 240 && rect.top > 240);

      panel.classList.remove("hidden");
      wrap.classList.add("open");
      trigger.setAttribute("aria-expanded", "true");

      if (!searchWrap.classList.contains("hidden")) {
        setTimeout(() => searchInput.focus(), 20);
      } else if (visibleBtns[kbIdx]) {
        visibleBtns[kbIdx].scrollIntoView({ block: "nearest" });
      }
    }

    function close(restoreFocus) {
      if (!isOpen) return;
      isOpen = false;
      panel.classList.add("hidden");
      wrap.classList.remove("open");
      trigger.setAttribute("aria-expanded", "false");
      if (restoreFocus) trigger.focus();
    }

    function pickValue(val) {
      const changed = selectEl.value !== val;
      selectEl.value = val;
      renderTrigger();
      close(true);
      if (changed) {
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }

    function moveKb(delta) {
      if (!visibleBtns.length) return;
      kbIdx = (kbIdx + delta + visibleBtns.length) % visibleBtns.length;
      visibleBtns.forEach((b, i) => b.classList.toggle("kb-focus", i === kbIdx));
      if (visibleBtns[kbIdx]) visibleBtns[kbIdx].scrollIntoView({ block: "nearest" });
    }

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isOpen) close(false);
      else open();
    });

    trigger.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (!isOpen) open();
        else if (e.key === "ArrowDown") moveKb(1);
        else if (e.key === "ArrowUp") moveKb(-1);
        else if (visibleBtns[kbIdx]) pickValue(visibleBtns[kbIdx].getAttribute("data-val"));
      } else if (e.key === "Escape") {
        close(true);
      }
    });

    searchInput.addEventListener("input", () => renderList(searchInput.value));
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); moveKb(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); moveKb(-1); }
      else if (e.key === "Enter") {
        e.preventDefault();
        if (visibleBtns[kbIdx]) pickValue(visibleBtns[kbIdx].getAttribute("data-val"));
      } else if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    });

    listEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".rr-select-opt");
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      pickValue(btn.getAttribute("data-val"));
    });

    selectEl.addEventListener("change", renderTrigger);

    // Sync automatically whenever options are updated dynamically (populateDbSelects, loadNodes, etc.)
    const mo = new MutationObserver(() => {
      renderTrigger();
      if (isOpen) renderList(searchInput.value);
    });
    mo.observe(selectEl, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled"] });

    const inst = { wrap, selectEl, open, close, sync: renderTrigger };
    customSelectMap.set(selectEl, inst);
    customSelectInstances.push(inst);
    renderTrigger();
    return inst;
  }

  function syncAllCustomSelects() {
    customSelectInstances.forEach((inst) => inst.sync());
  }

  function enhanceAllPageSelects() {
    const configs = {
      nodeSelect: { compact: true, icon: "devices", searchable: true, ariaLabel: "Active Edge Node" },
      benchDb: { compact: true, icon: "dbs", searchable: true, ariaLabel: "Benchmark Database" },
      benchType: { compact: true, icon: "perf", searchable: false, ariaLabel: "Benchmark Type" },
      benchOps: { compact: true, icon: "overview", searchable: false, ariaLabel: "Operation Count" },
      probeSamples: { compact: true, icon: "perf", searchable: false, ariaLabel: "Probe Samples" },
      browserDb: { compact: true, icon: "browser", searchable: true, ariaLabel: "Data Browser Database" },
      cliDb: { compact: true, icon: "cli", searchable: true, ariaLabel: "Web CLI Database" },
      setEvictPolicy: { compact: false, icon: "settings", searchable: false, ariaLabel: "Eviction Policy" },
      setPowerOverride: { compact: false, icon: "overview", searchable: false, ariaLabel: "Power Profile Override" },
      ndIndex: { compact: false, icon: "dbs", searchable: true, ariaLabel: "Database Index" },
      ndRole: { compact: false, icon: "shield", searchable: false, ariaLabel: "Token Role" },
      ntRole: { compact: false, icon: "shield", searchable: false, ariaLabel: "Token Role" },
      nkType: { compact: false, icon: "browser", searchable: false, ariaLabel: "Key Data Type" },
      kamToDb: { compact: false, icon: "dbs", searchable: true, ariaLabel: "Destination Database" },
      v5StandbySelect: { compact: true, icon: "devices", searchable: true, ariaLabel: "Standby Failover Node" },
      ghDataDbSel: { compact: true, icon: "dbs", searchable: true, ariaLabel: "GitHub Quick Data DB" }
    };
    document.querySelectorAll("select").forEach((sel) => {
      if (!customSelectMap.has(sel)) {
        enhanceSelect(sel, configs[sel.id] || { compact: false });
      }
    });
  }

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".rr-select")) closeAllCustomSelects(null);
  });

  // --------------------------------------------------------------------------
  // 3. BOUNDED TOAST SYSTEM (MAX 3, 5s DEDUPE BADGE, HOVER PAUSE, AUTO-DISMISS)
  // --------------------------------------------------------------------------
  const recentToasts = new Map();
  window.toast = function v5Toast(msg, optsOrErr) {
    const stack = document.getElementById("toastStack");
    if (!stack) return null;
    const opts = typeof optsOrErr === "object" && optsOrErr !== null
      ? optsOrErr
      : { type: optsOrErr ? "error" : "success" };
    const type = opts.type || "info";
    const isCritical = type === "critical";
    const isAlertLike = type === "error" || type === "warning" || isCritical;
    const defaultDuration = type === "loading" ? 0 : (isAlertLike ? 5500 : 3500);
    const duration = opts.duration !== undefined ? opts.duration : defaultDuration;
    const textMsg = String(msg || "");
    const dedupeKey = type + "|" + (opts.title || "") + "|" + textMsg;
    const now = Date.now();

    // Clean expired dedupe entries
    for (const [k, rec] of recentToasts.entries()) {
      if (!rec.el.isConnected || now - rec.lastAt > 5000) recentToasts.delete(k);
    }

    // Deduplicate identical messages fired within 5 seconds
    const existing = recentToasts.get(dedupeKey);
    if (existing && existing.el.isConnected && (now - existing.lastAt) < 5000) {
      existing.count += 1;
      existing.lastAt = now;
      let badge = existing.el.querySelector(".toast-count");
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "toast-count";
        const msgEl = existing.el.querySelector(".toast-msg");
        if (msgEl) msgEl.appendChild(badge);
      }
      badge.textContent = "×" + existing.count;
      existing.resetTimer();
      return { dismiss: existing.dismiss, el: existing.el };
    }

    // Strict max visible cap of 3: evict oldest toast cleanly when a 4th arrives
    while (stack.children.length >= 3) {
      const oldest = stack.firstElementChild;
      if (!oldest) break;
      if (oldest._rrKey) recentToasts.delete(oldest._rrKey);
      oldest.remove();
    }

    const el = document.createElement("div");
    el.className = "toast " + type + (type === "error" ? " err" : "");
    el._rrKey = dedupeKey;
    el.setAttribute("role", (type === "error" || isCritical) ? "alert" : "status");

    const ic = type === "loading"
      ? '<span class="spinner"></span>'
      : (SVG[(type === "error" || isCritical) ? "err" : type === "warning" ? "warn" : type === "info" ? "info" : "ok"] || SVG.info);
    const titleText = opts.title || (isCritical ? "Critical Infrastructure Alert" : "");
    const titleHtml = titleText ? ('<div class="toast-title">' + window.esc(titleText) + "</div>") : "";
    const actionHtml = opts.action && opts.action.label
      ? ('<div class="mt-8"><button type="button" class="btn ' + (isCritical ? "btn-danger" : "btn-ghost") + ' btn-xs v5-toast-act">' + window.esc(opts.action.label) + "</button></div>")
      : "";

    el.innerHTML =
      '<div class="toast-ic">' + ic + "</div>" +
      '<div class="toast-body">' + titleHtml + '<div class="toast-msg">' + window.esc(textMsg) + "</div>" + actionHtml + "</div>" +
      '<button type="button" class="toast-close" aria-label="Dismiss notification">✕</button>' +
      (duration > 0 ? '<div class="toast-bar" style="animation-duration:' + duration + 'ms;"></div>' : "");

    let timer = null;
    let remaining = duration;
    let startedAt = now;
    const dismiss = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      recentToasts.delete(dedupeKey);
      if (el.classList.contains("closing")) return;
      el.classList.add("closing");
      setTimeout(() => el.remove(), 190);
    };
    const startTimer = (ms) => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (ms > 0) {
        startedAt = Date.now();
        timer = setTimeout(dismiss, ms);
      }
    };
    const resetTimer = () => {
      remaining = duration;
      const bar = el.querySelector(".toast-bar");
      if (bar && duration > 0) {
        bar.style.animation = "none";
        void bar.offsetWidth;
        bar.style.animation = "";
        bar.style.animationDuration = duration + "ms";
      }
      startTimer(duration);
    };

    el.addEventListener("mouseenter", () => {
      if (timer) {
        remaining = Math.max(400, remaining - (Date.now() - startedAt));
        clearTimeout(timer);
        timer = null;
      }
    });
    el.addEventListener("mouseleave", () => {
      if (duration > 0 && !el.classList.contains("closing")) {
        startTimer(remaining);
      }
    });

    el.querySelector(".toast-close").addEventListener("click", dismiss);
    if (opts.action && typeof opts.action.onClick === "function") {
      const actBtn = el.querySelector(".v5-toast-act");
      if (actBtn) actBtn.addEventListener("click", () => { opts.action.onClick(); dismiss(); });
    }
    stack.appendChild(el);
    recentToasts.set(dedupeKey, { el, count: 1, lastAt: now, dismiss, resetTimer });
    if (duration > 0) startTimer(duration);
    return { dismiss, el };
  };

  // Copy button micro-interaction feedback
  document.addEventListener("click", (e) => {
    const copyBtn = e.target.closest('[data-action="copy-el"], [data-action="copy-raw"]');
    if (!copyBtn || copyBtn.dataset.copyLock === "1") return;
    const origHtml = copyBtn.innerHTML;
    copyBtn.dataset.copyLock = "1";
    copyBtn.classList.add("is-copied");
    copyBtn.innerHTML = SVG.check + "<span>Copied</span>";
    setTimeout(() => {
      copyBtn.classList.remove("is-copied");
      copyBtn.innerHTML = origHtml;
      delete copyBtn.dataset.copyLock;
    }, 1250);
  });

  // --------------------------------------------------------------------------
  // 4. MODAL FOCUS & KEYBOARD MANAGEMENT
  // --------------------------------------------------------------------------
  const origOpenModal = window.openModal;
  if (typeof origOpenModal === "function") {
    window.openModal = function v5OpenModal(id) {
      lastFocusedEl = document.activeElement;
      origOpenModal(id);
      syncAllCustomSelects();
    };
  }

  const origAskConfirm = window.askConfirm;
  if (typeof origAskConfirm === "function") {
    window.askConfirm = function v5AskConfirm(opts) {
      lastFocusedEl = document.activeElement;
      origAskConfirm(opts || {});
      const okBtn = document.getElementById("cfmOkBtn");
      if (okBtn) {
        okBtn.className = "btn " + ((opts && opts.variant === "primary") ? "" : "btn-danger");
        if (!opts || !opts.requireWord) setTimeout(() => okBtn.focus(), 40);
      }
    };
  }

  const origCloseModal = window.closeModal;
  if (typeof origCloseModal === "function") {
    window.closeModal = function v5CloseModal(id) {
      origCloseModal(id);
      if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
        try { lastFocusedEl.focus(); } catch {}
        lastFocusedEl = null;
      }
    };
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllCustomSelects(null);
      closeDeviceDrawer();
      document.querySelectorAll(".popover-panel:not(.hidden)").forEach((p) => p.classList.add("hidden"));
      const openModals = Array.from(document.querySelectorAll(".modal-bg:not(.hidden)")).filter((m) => m.id !== "pairView");
      if (openModals.length) {
        window.closeModal(openModals[openModals.length - 1].id);
      }
    }
  });

  // --------------------------------------------------------------------------
  // 5. REBUILD SIDEBAR (5 GROUPS, SLIDING ACTIVE INDICATOR, TOOLTIPS, FOOTER)
  // --------------------------------------------------------------------------
  const sidebar = document.getElementById("sidebar");
  const navMenu = document.getElementById("navMenu");
  let activeBarEl = null;

  function positionActiveNavBar() {
    if (!navMenu || !activeBarEl) return;
    const actBtn = navMenu.querySelector("button.nav-item.active");
    if (!actBtn || actBtn.offsetParent === null) {
      activeBarEl.style.opacity = "0";
      return;
    }
    requestAnimationFrame(() => {
      const top = actBtn.offsetTop + 6;
      const h = Math.max(18, actBtn.offsetHeight - 12);
      activeBarEl.style.height = h + "px";
      activeBarEl.style.transform = "translate3d(0, " + top + "px, 0)";
      activeBarEl.style.opacity = "1";
    });
  }

  if (sidebar && navMenu) {
    const brand = sidebar.querySelector(".brand");
    if (brand && !document.getElementById("v5CollapseBtn")) {
      const textWrap = brand.children[1];
      if (textWrap) textWrap.classList.add("brand-text");
      const row = document.createElement("div");
      row.className = "brand-row";
      brand.parentNode.insertBefore(row, brand);
      row.appendChild(brand);

      const cBtn = document.createElement("button");
      cBtn.type = "button";
      cBtn.id = "v5CollapseBtn";
      cBtn.className = "btn btn-ghost btn-icon";
      cBtn.title = "Collapse or expand sidebar";
      cBtn.setAttribute("aria-label", "Toggle sidebar");
      cBtn.innerHTML = SVG.panel;
      cBtn.addEventListener("click", () => {
        if (!appShell) return;
        const collapsed = appShell.classList.toggle("sidebar-collapsed");
        try { localStorage.setItem("rr_sidebar_collapsed_v5", collapsed ? "1" : "0"); } catch {}
        setTimeout(positionActiveNavBar, 260);
      });
      row.appendChild(cBtn);
    }

    const cmdkBtn = document.getElementById("openCmdkBtn");
    if (cmdkBtn) {
      cmdkBtn.innerHTML = '<div class="flex items-center gap-8">' + SVG.search + '<span>Search or jump...</span></div><span class="kbd">Ctrl+K</span>';
    }

    let collapsedGroups = {};
    try { collapsedGroups = JSON.parse(localStorage.getItem("rr_nav_groups_v5") || "{}"); } catch {}

    navMenu.innerHTML = '<div class="nav-active-bar" id="v5NavActiveBar" aria-hidden="true"></div>' +
      SIDEBAR_GROUPS.map((g) => {
        const isCol = Boolean(collapsedGroups[g.id]);
        const itemsHtml = g.items.map((it) =>
          '<button type="button" role="tab" aria-selected="' + (it.id === activeNavId ? "true" : "false") + '"' +
            ' class="nav-item' + (it.id === activeNavId ? " active" : "") + '"' +
            ' id="' + it.id + '" data-tab="' + it.tab + '"' +
            (it.anchor ? (' data-anchor="' + it.anchor + '"') : "") +
            ' data-tooltip="' + it.label + '" aria-label="' + it.label + '">' +
            (SVG[it.icon] || SVG.overview) +
            '<span class="nav-item-label">' + it.label + "</span>" +
            (it.badgeId ? ('<span class="nav-badge hidden" id="' + it.badgeId + '">0</span>') : "") +
          "</button>"
        ).join("");

        return '<div class="nav-group' + (isCol ? " collapsed" : "") + '" data-navgrp="' + g.id + '">' +
          '<button type="button" class="nav-group-hdr" data-toggle-grp="' + g.id + '" aria-expanded="' + (!isCol) + '">' +
            "<span>" + g.label + "</span>" + SVG.chev +
          "</button>" +
          '<div class="nav-group-items">' + itemsHtml + "</div>" +
        "</div>";
      }).join("");

    activeBarEl = document.getElementById("v5NavActiveBar");

    navMenu.addEventListener("click", (e) => {
      const grpBtn = e.target.closest("[data-toggle-grp]");
      if (grpBtn) {
        const gId = grpBtn.getAttribute("data-toggle-grp");
        const grpEl = navMenu.querySelector('[data-navgrp="' + gId + '"]');
        if (grpEl) {
          const nextCol = grpEl.classList.toggle("collapsed");
          grpBtn.setAttribute("aria-expanded", String(!nextCol));
          collapsedGroups[gId] = nextCol;
          try { localStorage.setItem("rr_nav_groups_v5", JSON.stringify(collapsedGroups)); } catch {}
          positionActiveNavBar();
        }
        return;
      }
      const itemBtn = e.target.closest("button.nav-item");
      if (itemBtn) {
        activeNavId = itemBtn.id;
        navigateToTab(itemBtn.dataset.tab, itemBtn.dataset.anchor || null, true);
      }
    });

    if (!document.getElementById("v5SideBackdrop")) {
      const bd = document.createElement("div");
      bd.id = "v5SideBackdrop";
      bd.className = "sidebar-backdrop";
      document.body.appendChild(bd);
      bd.addEventListener("click", () => sidebar.classList.remove("open"));
      new MutationObserver(() => bd.classList.toggle("show", sidebar.classList.contains("open")))
        .observe(sidebar, { attributes: true, attributeFilter: ["class"] });
    }

    // Upgrade sidebar footer with avatar badge
    const sideFoot = sidebar.querySelector(".side-foot");
    const sideFootMeta = sideFoot ? sideFoot.firstElementChild : null;
    if (sideFootMeta) {
      sideFootMeta.className = "side-user-row side-foot-meta";
      if (!document.getElementById("v5SideAvatar")) {
        const av = document.createElement("span");
        av.id = "v5SideAvatar";
        av.className = "side-avatar";
        av.textContent = "R";
        sideFootMeta.insertBefore(av, sideFootMeta.firstChild);
      }
    }
    const logoutBtn = document.getElementById("logoutBtn");
    if (logoutBtn) logoutBtn.innerHTML = SVG.logout + "<span>Sign Out</span>";
  }

  // --------------------------------------------------------------------------
  // 6. COMPACT TOPBAR: BREADCRUMB, OVERFLOW ACTIONS, NOTIFICATIONS, THEME, PROFILE
  // --------------------------------------------------------------------------
  const topbar = document.querySelector(".topbar");
  const topRight = document.querySelector(".topbar-right");
  if (topbar) {
    const left = topbar.firstElementChild;
    if (left) left.classList.add("topbar-left");
    const titleEl = document.getElementById("pageTitle");
    if (titleEl && !document.getElementById("v5Breadcrumb")) {
      const crumb = document.createElement("div");
      crumb.id = "v5Breadcrumb";
      crumb.className = "v5-breadcrumb";
      crumb.textContent = "RedRelay / Overview";
      titleEl.parentNode.insertBefore(crumb, titleEl);
    }
  }

  if (topRight && !document.getElementById("v5NotifWrap")) {
    const syncBtn = document.getElementById("syncTelBtn");
    const bkpBtn = document.getElementById("backupBtn");
    const refBtn = document.getElementById("refreshBtn");

    if (refBtn) {
      refBtn.className = "btn btn-ghost btn-icon";
      refBtn.title = "Refresh Console";
      refBtn.setAttribute("aria-label", "Refresh Console");
      refBtn.innerHTML = SVG.sync;
    }

    // Quick Command Palette icon in header
    const hdrCmdkBtn = document.createElement("button");
    hdrCmdkBtn.type = "button";
    hdrCmdkBtn.id = "v5HdrCmdkBtn";
    hdrCmdkBtn.className = "btn btn-ghost btn-icon";
    hdrCmdkBtn.title = "Command Palette (Ctrl+K)";
    hdrCmdkBtn.setAttribute("aria-label", "Open Command Palette");
    hdrCmdkBtn.innerHTML = SVG.search;
    hdrCmdkBtn.addEventListener("click", () => { if (typeof window.openCmdk === "function") window.openCmdk(); });

    // Contextual Overflow Actions Menu (hosts existing #syncTelBtn & #backupBtn to keep header compact!)
    const actWrap = document.createElement("div");
    actWrap.id = "v5ActionsWrap";
    actWrap.className = "popover-wrap";
    actWrap.innerHTML =
      '<button type="button" id="v5ActionsBtn" class="btn btn-ghost btn-sm" aria-label="Node Actions" aria-expanded="false">' +
        SVG.more + "<span>Actions</span>" +
      "</button>" +
      '<div id="v5ActionsPanel" class="popover-panel sm hidden">' +
        '<div class="popover-head"><span>Node Actions</span><span class="badge b-cyan">LIVE</span></div>' +
        '<div class="popover-body" id="v5ActionsBody"></div>' +
      "</div>";

    const actBody = actWrap.querySelector("#v5ActionsBody");
    if (syncBtn) {
      syncBtn.className = "popover-item";
      syncBtn.innerHTML = SVG.sync + "<span>Sync Live Telemetry</span>";
      actBody.appendChild(syncBtn);
    }
    if (bkpBtn) {
      bkpBtn.className = "popover-item";
      bkpBtn.innerHTML = SVG.backups + "<span>Local RDB Snapshot</span>";
      actBody.appendChild(bkpBtn);
    }
    const linkActBtn = document.createElement("button");
    linkActBtn.type = "button";
    linkActBtn.className = "popover-item";
    linkActBtn.innerHTML = SVG.devices + "<span>Link New Device</span>";
    linkActBtn.addEventListener("click", () => {
      document.getElementById("v5ActionsPanel").classList.add("hidden");
      window.openModal("linkGuideModal");
    });
    actBody.appendChild(linkActBtn);
    const apkActLink = document.createElement("a");
    apkActLink.href = "/download/android";
    apkActLink.target = "_blank";
    apkActLink.rel = "noopener noreferrer";
    apkActLink.className = "popover-item";
    apkActLink.innerHTML = SVG.devices + "<span>Download Android App (APK)</span>";
    actBody.appendChild(apkActLink);

    // Notification Center Bell
    const notifWrap = document.createElement("div");
    notifWrap.id = "v5NotifWrap";
    notifWrap.className = "popover-wrap";
    notifWrap.innerHTML =
      '<button type="button" id="v5NotifBtn" class="btn btn-ghost btn-icon" aria-label="Notification Center" title="Alerts & Notifications">' +
        SVG.alerts + '<span id="v5NotifDot" class="notif-count-dot hidden">0</span>' +
      "</button>" +
      '<div id="v5NotifPanel" class="popover-panel hidden">' +
        '<div class="popover-head"><span>Notification Center</span><button type="button" class="btn btn-ghost btn-xs" id="v5NotifOpenAll">Alert Center</button></div>' +
        '<div id="v5NotifBody" class="popover-body"><div class="muted" style="padding:16px;text-align:center;font-size:12.5px;">Checking node alerts...</div></div>' +
      "</div>";

    // Theme Toggle
    const themeBtn = document.createElement("button");
    themeBtn.type = "button";
    themeBtn.id = "v5ThemeBtn";
    themeBtn.className = "btn btn-ghost btn-icon";
    themeBtn.title = "Switch Dark / Light Theme";
    themeBtn.setAttribute("aria-label", "Toggle Theme");
    const syncThemeIcon = () => {
      const cur = document.documentElement.getAttribute("data-theme") || "dark";
      themeBtn.innerHTML = cur === "dark" ? SVG.sun : SVG.moon;
    };
    syncThemeIcon();
    themeBtn.addEventListener("click", () => {
      const next = (document.documentElement.getAttribute("data-theme") || "dark") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("rr_theme_v5", next); } catch {}
      syncThemeIcon();
      window.toast("Switched to " + (next === "dark" ? "Obsidian Dark" : "Light") + " mode", { type: "info", duration: 2000 });
      if (typeof window.renderTopbarAndViews === "function") window.renderTopbarAndViews();
    });

    // User Profile Dropdown
    const profWrap = document.createElement("div");
    profWrap.id = "v5ProfileWrap";
    profWrap.className = "popover-wrap";
    profWrap.innerHTML =
      '<button type="button" id="v5ProfileBtn" class="btn btn-ghost btn-sm">' + SVG.user + '<span id="v5HeaderUser">Account</span></button>' +
      '<div id="v5ProfilePanel" class="popover-panel sm hidden">' +
        '<div class="popover-head"><span id="v5ProfileName">Workspace</span><span class="badge b-green">ACTIVE</span></div>' +
        '<div class="popover-body">' +
          '<button type="button" class="popover-item" data-prof-act="profile">' + SVG.user + "<span>My Profile &amp; Accounts</span></button>" +
          '<button type="button" class="popover-item" data-prof-act="redis">' + SVG.settings + "<span>Redis Configuration</span></button>" +
          '<button type="button" class="popover-item" data-prof-act="privacy">' + SVG.shield + "<span>Privacy Controls</span></button>" +
          '<button type="button" class="popover-item" data-prof-act="account">' + SVG.lock + "<span>Account Security</span></button>" +
          '<button type="button" class="popover-item" data-prof-act="sessions">' + SVG.users + "<span>Active Sessions</span></button>" +
          '<div class="popover-sep"></div>' +
          '<button type="button" class="popover-item" data-prof-act="tour">' + SVG.help + "<span>Start Quick Tour</span></button>" +
          '<button type="button" class="popover-item danger" data-prof-act="logout">' + SVG.logout + "<span>Sign Out</span></button>" +
        "</div>" +
      "</div>";

    topRight.appendChild(hdrCmdkBtn);
    topRight.appendChild(actWrap);
    topRight.appendChild(notifWrap);
    topRight.appendChild(themeBtn);
    topRight.appendChild(profWrap);

    function togglePopover(panelId) {
      const target = document.getElementById(panelId);
      document.querySelectorAll(".popover-panel:not(.hidden)").forEach((p) => {
        if (p !== target) p.classList.add("hidden");
      });
      return target ? target.classList.toggle("hidden") === false : false;
    }

    document.getElementById("v5ActionsBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      togglePopover("v5ActionsPanel");
    });
    actBody.addEventListener("click", () => {
      document.getElementById("v5ActionsPanel").classList.add("hidden");
    });

    document.getElementById("v5NotifBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (togglePopover("v5NotifPanel")) refreshNotificationCenter();
    });
    document.getElementById("v5NotifOpenAll").addEventListener("click", () => {
      document.getElementById("v5NotifPanel").classList.add("hidden");
      navigateToTab("alerts", null, true);
    });

    document.getElementById("v5ProfileBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      togglePopover("v5ProfilePanel");
    });

    profWrap.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-prof-act]");
      if (!btn) return;
      document.getElementById("v5ProfilePanel").classList.add("hidden");
      const a = btn.getAttribute("data-prof-act");
      if (a === "profile") navigateToTab("profile", null, true);
      else if (a === "redis") navigateToTab("settings", "setSecRedis", true);
      else if (a === "privacy") navigateToTab("settings", "setSecPrivacy", true);
      else if (a === "account") navigateToTab("settings", "setSecAccount", true);
      else if (a === "sessions") navigateToTab("settings", "setSecSessions", true);
      else if (a === "tour") startGuidedTour();
      else if (a === "logout") document.getElementById("logoutBtn").click();
    });

    document.addEventListener("click", (e) => {
      if (!e.target.closest(".popover-wrap")) {
        document.querySelectorAll(".popover-panel:not(.hidden)").forEach((p) => p.classList.add("hidden"));
      }
    });
  }

  async function refreshNotificationCenter() {
    const body = document.getElementById("v5NotifBody");
    const dot = document.getElementById("v5NotifDot");
    const navBadge = document.getElementById("navAlertCount");
    if (!window.state || !window.state.activeNodeId) {
      if (body) body.innerHTML = '<div class="muted" style="padding:16px;text-align:center;font-size:12.5px;">Link a node to view live operational alerts.</div>';
      return;
    }
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/alerts");
      notifCache = r.alerts || [];
      const openList = notifCache.filter((a) => a.status !== "resolved");
      const count = openList.length;
      if (dot) { dot.textContent = String(count); dot.classList.toggle("hidden", count === 0); }
      if (navBadge) { navBadge.textContent = String(count); navBadge.classList.toggle("hidden", count === 0); }

      if (!body) return;
      if (!notifCache.length) {
        body.innerHTML = '<div style="padding:18px 12px;text-align:center;"><div class="badge b-green mb-10">ALL CLEAR</div><div class="muted" style="font-size:12.5px;">No active alerts for this node.</div></div>';
        return;
      }
      body.innerHTML = notifCache.slice(0, 8).map((a) =>
        '<div class="notif-row ' + (a.severity === "critical" ? "critical" : "") + '">' +
          '<div class="flex justify-between items-center gap-6">' +
            '<span class="badge ' + (a.severity === "critical" ? "b-red" : "b-amber") + '">' + window.esc(String(a.severity || "warn").toUpperCase()) + "</span>" +
            '<span class="badge ' + (a.status === "resolved" ? "b-green" : "b-cyan") + '">' + window.esc(a.status) + "</span>" +
          "</div>" +
          '<div style="font-weight:700;font-size:12.5px;margin-top:5px;">' + window.esc(a.title) + "</div>" +
          '<div class="muted" style="font-size:11.5px;margin-top:2px;">' + window.esc(a.message) + "</div>" +
          '<div class="flex justify-between items-center mt-8">' +
            '<span class="muted mono" style="font-size:10.5px;">' + new Date(a.lastSeenAt).toLocaleTimeString() + "</span>" +
            '<div class="flex gap-6">' +
              (a.status === "open" ? '<button type="button" class="btn btn-ghost btn-xs" data-notif-ack="' + window.esc(a.id) + '">Ack</button>' : "") +
              (a.status !== "resolved" ? '<button type="button" class="btn btn-cyan btn-xs" data-notif-res="' + window.esc(a.id) + '">Resolve</button>' : "") +
            "</div>" +
          "</div>" +
        "</div>"
      ).join("");
    } catch {}
  }

  document.addEventListener("click", async (e) => {
    const ack = e.target.closest("[data-notif-ack]");
    const res = e.target.closest("[data-notif-res]");
    if (!ack && !res) return;
    const id = (ack || res).getAttribute(ack ? "data-notif-ack" : "data-notif-res");
    const action = ack ? "ack" : "resolve";
    try {
      await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/alerts/" + encodeURIComponent(id) + "/" + action, { method: "POST" });
      window.toast(ack ? "Alert acknowledged" : "Alert resolved", { type: "success" });
      refreshNotificationCenter();
      if (window.state.tab === "alerts" && typeof window.loadAlertsCenter === "function") window.loadAlertsCenter();
    } catch (err) {
      window.toast(err.message, { type: "error" });
    }
  });

  // --------------------------------------------------------------------------
  // 7. OVERVIEW CONTEXT STRIP, TOPOLOGY HERO, QUICK BAR & CLI CHROME
  // --------------------------------------------------------------------------
  const mainArea = document.getElementById("mainArea");
  const subnav = document.getElementById("groupSubnav");
  if (mainArea && subnav && !document.getElementById("v5ContextStrip")) {
    const strip = document.createElement("div");
    strip.id = "v5ContextStrip";
    strip.className = "v5-context-strip";
    strip.innerHTML =
      '<div><strong id="v5CtxTitle">Overview</strong><span class="v5-ctx-sep"> — </span><span id="v5CtxDesc">Hub health and Redis telemetry summary.</span></div>' +
      '<div class="v5-ctx-meta"><span class="mono muted text-xs" id="v5SyncStamp">Synced: --</span><button type="button" class="btn btn-ghost btn-xs" id="v5CtxLinkBtn">+ Link Device</button></div>';
    mainArea.insertBefore(strip, subnav);
    strip.querySelector("#v5CtxLinkBtn").addEventListener("click", () => window.openModal("linkGuideModal"));
  }

  const tabOverview = document.getElementById("tab-overview");
  if (tabOverview && !document.getElementById("v5FlowHero")) {
    const hero = document.createElement("div");
    hero.id = "v5FlowHero";
    hero.className = "v5-flow-hero";
    hero.innerHTML =
      '<div class="v5-flow-node live">' +
        '<div class="v5-flow-ic">' + SVG.code + "</div>" +
        '<div style="min-width:0"><div class="v5-flow-title">Applications &amp; SDK</div><div class="v5-flow-sub">REDRELAY_URI · HTTPS / WSS</div></div>' +
      "</div>" +
      '<div class="v5-flow-wire live" id="v5Wire1"></div>' +
      '<div class="v5-flow-node live">' +
        '<div class="v5-flow-ic">' + SVG.cloud + "</div>" +
        '<div style="min-width:0"><div class="v5-flow-title">RedRelay Central Hub</div><div class="v5-flow-sub" id="v5HubFlowSub">Control Plane Active</div></div>' +
      "</div>" +
      '<div class="v5-flow-wire" id="v5Wire2"></div>' +
      '<div class="v5-flow-node offline" id="v5EdgeFlowNode">' +
        '<div class="v5-flow-ic">' + SVG.devices + "</div>" +
        '<div style="min-width:0"><div class="v5-flow-title" id="v5EdgeFlowTitle">Edge Redis Node</div><div class="v5-flow-sub" id="v5EdgeFlowSub">Waiting for uplink...</div></div>' +
      "</div>";

    const qbar = document.createElement("div");
    qbar.id = "v5QuickBar";
    qbar.className = "v5-quick-bar";
    qbar.innerHTML =
      '<button type="button" class="btn btn-sm" data-qa="gen-uri">' + SVG.tokens + "<span>Generate REDRELAY_URI</span></button>" +
      '<button type="button" class="btn btn-secondary btn-sm" data-qa="doctor">' + SVG.overview + "<span>Run Doctor</span></button>" +
      '<button type="button" class="btn btn-ghost btn-sm" data-qa="browser">' + SVG.browser + "<span>Data Browser</span></button>" +
      '<button type="button" class="btn btn-ghost btn-sm" data-qa="cli">' + SVG.cli + "<span>Web CLI</span></button>" +
      '<button type="button" class="btn btn-ghost btn-sm" data-qa="backup">' + SVG.backups + "<span>Backups</span></button>" +
      '<button type="button" class="btn btn-ghost btn-sm" data-qa="link">' + SVG.devices + "<span>Link Device</span></button>" +
      '<button type="button" class="btn btn-cyan btn-sm" data-qa="guide">' + SVG.book + "<span>Setup Guides</span></button>";

    qbar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-qa]");
      if (!b) return;
      const a = b.getAttribute("data-qa");
      if (a === "gen-uri") { const q = document.getElementById("quickGenUriBtn"); if (q) q.click(); }
      else if (a === "doctor") { if (typeof window.runConnectionDoctor === "function") window.runConnectionDoctor(); }
      else if (a === "browser") navigateToTab("browser", null, true);
      else if (a === "cli") navigateToTab("cli", null, true);
      else if (a === "backup") navigateToTab("backups", null, true);
      else if (a === "link") window.openModal("linkGuideModal");
      else if (a === "guide") navigateToTab("guide", null, true);
    });

    tabOverview.insertBefore(qbar, tabOverview.firstChild);
    tabOverview.insertBefore(hero, qbar);
  }

  const cliOutput = document.getElementById("cliOutput");
  if (cliOutput && !document.getElementById("v5CliChrome")) {
    const chrome = document.createElement("div");
    chrome.id = "v5CliChrome";
    chrome.className = "cli-chrome";
    chrome.innerHTML = '<div class="cli-dots"><span></span><span></span><span></span></div><span>redrelay-web-cli — live edge session</span><span class="badge b-green">TLS WSS</span>';
    cliOutput.parentNode.insertBefore(chrome, cliOutput);
  }

  // --------------------------------------------------------------------------
  // 8. DEDICATED API TOKENS & REDRELAY_URI DIRECTORY
  // --------------------------------------------------------------------------
  function renderTokensDirectory() {
    const body = document.getElementById("v5TokensDirBody");
    const countBadge = document.getElementById("v5TokensCountBadge");
    if (!body || !window.state) return;
    const list = window.state.tokens || [];
    if (countBadge) countBadge.textContent = list.length + " active";
    if (!list.length) {
      body.innerHTML =
        '<div class="empty-state">' +
          '<div class="empty-state-ic">' + SVG.tokens + "</div>" +
          "<h4>No Scoped API Tokens Yet</h4>" +
          "<p>Create a least-privilege jrt_ token to generate a single-line REDRELAY_URI for your backend .env file.</p>" +
          '<button type="button" class="btn btn-sm" id="v5EmptyTokBtn">+ Create First Token</button>' +
        "</div>";
      const eb = document.getElementById("v5EmptyTokBtn");
      if (eb) eb.addEventListener("click", () => window.openModal("newTokenModal"));
      return;
    }

    body.innerHTML =
      '<div class="table-scroll"><table>' +
        "<thead><tr><th>Token Name</th><th>Role</th><th>Allowed DBs</th><th>Key Prefix</th><th>Masked URI Hint</th><th>Usage</th><th>Actions</th></tr></thead>" +
        "<tbody>" +
          list.map((p) =>
            "<tr>" +
              '<td><strong>' + window.esc(p.name) + "</strong></td>" +
              '<td><span class="badge ' + (p.role === "readonly" ? "b-amber" : "b-purple") + '">' + window.esc(p.role) + "</span></td>" +
              '<td class="mono">[' + (Array.isArray(p.allowedDbs) ? p.allowedDbs.join(", ") : "0") + "]</td>" +
              '<td class="mono">' + window.esc(p.keyPrefix || "*") + "</td>" +
              '<td class="mono muted" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + window.esc(p.uriHint || p.tokenPrefix) + '">' + window.esc(p.uriHint || p.tokenPrefix) + "</td>" +
              '<td class="mono">' + (p.usageCount || 0) + (p.lastUsedAt ? ('<div class="muted" style="font-size:10.5px;">' + new Date(p.lastUsedAt).toLocaleTimeString() + "</div>") : "") + "</td>" +
              '<td><div class="flex gap-6">' +
                '<button type="button" class="btn btn-ghost btn-xs" data-action="rotate-proj" data-id="' + window.esc(p.id) + '" data-name="' + window.esc(p.name) + '">Rotate</button>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-action="toggle-proj-role" data-id="' + window.esc(p.id) + '">Role</button>' +
                '<button type="button" class="btn btn-danger btn-xs" data-action="del-proj" data-id="' + window.esc(p.id) + '" data-name="' + window.esc(p.name) + '">Revoke</button>' +
              "</div></td>" +
            "</tr>"
          ).join("") +
        "</tbody></table></div>";
  }

  const origRenderDbsGrid = window.renderDbsGrid;
  if (typeof origRenderDbsGrid === "function") {
    window.renderDbsGrid = function v5RenderDbsGrid() {
      origRenderDbsGrid();
      renderTokensDirectory();
    };
  }

  // --------------------------------------------------------------------------
  // 9. SETTINGS SUB-NAVIGATION TABS (ORGANIZED SECTIONS, PRESERVES DEEP LINKS)
  // --------------------------------------------------------------------------
  function ensureSettingsTabs() {
    const tabSet = document.getElementById("tab-settings");
    if (!tabSet || document.getElementById("v5SettingsTabs")) return;
    const bar = document.createElement("div");
    bar.id = "v5SettingsTabs";
    bar.className = "settings-tabs";
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "Settings Categories");
    bar.innerHTML =
      '<button type="button" role="tab" class="chip active" data-settab="all">All Settings</button>' +
      '<button type="button" role="tab" class="chip" data-settab="redis">Redis &amp; Power</button>' +
      '<button type="button" role="tab" class="chip" data-settab="privacy">Privacy &amp; Telemetry</button>' +
      '<button type="button" role="tab" class="chip" data-settab="account">Account &amp; Sessions</button>';
    tabSet.insertBefore(bar, tabSet.firstChild);

    bar.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-settab]");
      if (!btn) return;
      applySettingsTab(btn.getAttribute("data-settab"));
    });
  }

  function applySettingsTab(mode) {
    activeSettingsTab = mode || "all";
    const tabSet = document.getElementById("tab-settings");
    if (!tabSet) return;
    document.querySelectorAll("#v5SettingsTabs .chip").forEach((c) => {
      const act = c.getAttribute("data-settab") === activeSettingsTab;
      c.classList.toggle("active", act);
      c.setAttribute("aria-selected", act ? "true" : "false");
    });

    const redisRow = document.getElementById("setSecRedis") ? document.getElementById("setSecRedis").parentElement : null;
    const privCard = document.getElementById("setSecPrivacy");
    const accRow = document.getElementById("setSecAccount") ? document.getElementById("setSecAccount").parentElement : null;

    if (redisRow) redisRow.classList.toggle("hidden", activeSettingsTab !== "all" && activeSettingsTab !== "redis");
    if (privCard) privCard.classList.toggle("hidden", activeSettingsTab !== "all" && activeSettingsTab !== "privacy");
    if (accRow) accRow.classList.toggle("hidden", activeSettingsTab !== "all" && activeSettingsTab !== "account");
  }

  ensureSettingsTabs();

  // --------------------------------------------------------------------------
  // 10. NAVIGATION, SHAREABLE URL STATE (?tab=...) & ANCHOR HIGHLIGHTING
  // --------------------------------------------------------------------------
  function highlightAnchor(anchorId) {
    if (!anchorId) return;
    if (anchorId === "setSecRedis") applySettingsTab("redis");
    else if (anchorId === "setSecPrivacy") applySettingsTab("privacy");
    else if (anchorId === "setSecAccount" || anchorId === "setSecSessions") applySettingsTab("account");

    setTimeout(() => {
      const el = document.getElementById(anchorId);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("card-focus-ring");
      setTimeout(() => el.classList.remove("card-focus-ring"), 1400);
    }, 80);
  }

  function syncNavAndHeader(tab, anchorId) {
    const meta = TAB_META[tab] || TAB_META.overview;
    const crumb = document.getElementById("v5Breadcrumb");
    const ctxT = document.getElementById("v5CtxTitle");
    const ctxD = document.getElementById("v5CtxDesc");
    if (crumb) crumb.textContent = "RedRelay / " + meta.crumb;
    if (ctxT) ctxT.textContent = meta.title;
    if (ctxD) ctxD.textContent = meta.desc;

    let matched = anchorId
      ? document.querySelector('#navMenu button.nav-item[data-tab="' + tab + '"][data-anchor="' + anchorId + '"]')
      : document.querySelector('#navMenu button.nav-item[data-tab="' + tab + '"]');
    if (!matched) matched = document.querySelector('#navMenu button.nav-item[data-tab="' + tab + '"]');
    if (matched) activeNavId = matched.id;

    document.querySelectorAll("#navMenu button.nav-item").forEach((b) => {
      const isAct = b.id === activeNavId;
      b.classList.toggle("active", isAct);
      b.setAttribute("aria-selected", isAct ? "true" : "false");
    });
    positionActiveNavBar();
  }

  const origSwitchTab = window.switchTab;
  function navigateToTab(tab, anchorId, pushUrl) {
    if (typeof origSwitchTab === "function") origSwitchTab(tab);
    if (tab === "settings" && !anchorId) applySettingsTab("all");
    syncNavAndHeader(tab, anchorId);
    if (pushUrl && location.pathname !== "/pair") {
      try {
        const u = new URL(location.href);
        u.pathname = "/console";
        u.searchParams.set("tab", tab);
        if (anchorId) u.searchParams.set("section", anchorId);
        else u.searchParams.delete("section");
        history.pushState({ tab, anchorId }, "", u.pathname + u.search);
      } catch {}
    }
    if (typeof window.renderOnboardingChecklist === "function") window.renderOnboardingChecklist();
    if (tab === "dbs" && typeof window.onTokensStudioNavAnchor === "function") window.onTokensStudioNavAnchor(anchorId);
    if (anchorId) highlightAnchor(anchorId);
    syncAllCustomSelects();
  }

  window.switchTab = function v5SwitchTab(tab) {
    navigateToTab(tab, null, false);
  };

  window.addEventListener("popstate", () => {
    const p = new URLSearchParams(location.search);
    const t = p.get("tab");
    if (t && TAB_META[t]) navigateToTab(t, p.get("section") || null, false);
  });

  const initParams = new URLSearchParams(location.search);
  const initTab = initParams.get("tab");
  if (initTab && TAB_META[initTab] && window.state) {
    window.state.tab = initTab;
  }

  // --------------------------------------------------------------------------
  // 11. LIVE TOPOLOGY, STATUS PILL, USER AVATAR & SYNC TIMESTAMP
  // --------------------------------------------------------------------------
  const origRenderTopbar = window.renderTopbarAndViews;
  if (typeof origRenderTopbar === "function") {
    window.renderTopbarAndViews = function v5RenderTopbar() {
      origRenderTopbar();
      lastSyncAt = new Date();
      const stamp = document.getElementById("v5SyncStamp");
      if (stamp) stamp.textContent = "Synced: " + lastSyncAt.toLocaleTimeString();

      const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
      const isLive = Boolean(n && n.online);

      const statusText = document.getElementById("statusText");
      const statusPill = statusText ? statusText.closest(".pill") : null;
      if (statusPill) {
        statusPill.classList.toggle("pill-live", isLive);
        statusPill.classList.toggle("pill-offline", !isLive);
      }

      const w2 = document.getElementById("v5Wire2");
      const ef = document.getElementById("v5EdgeFlowNode");
      const et = document.getElementById("v5EdgeFlowTitle");
      const es = document.getElementById("v5EdgeFlowSub");
      if (w2) w2.classList.toggle("live", isLive);
      if (ef) { ef.classList.toggle("live", isLive); ef.classList.toggle("offline", !isLive); }
      if (et) et.textContent = n ? n.nodeName : "No Edge Node Linked";
      if (es) es.textContent = !n ? "Link Android Termux, PC or Cloud" : (isLive ? "LIVE WSS · 32 Redis DBs Online" : "Offline — Run: redrelay start");

      if (window.state && window.state.user) {
        const uname = window.state.user.username || "admin";
        const hu = document.getElementById("v5HeaderUser");
        const pn = document.getElementById("v5ProfileName");
        const av = document.getElementById("v5SideAvatar");
        if (hu) hu.textContent = uname;
        if (pn) pn.textContent = "@" + uname;
        if (av) av.textContent = uname.slice(0, 2).toUpperCase();
      }

      if (n && typeof n.openAlerts === "number") {
        const dot = document.getElementById("v5NotifDot");
        const nb = document.getElementById("navAlertCount");
        if (dot) { dot.textContent = String(n.openAlerts); dot.classList.toggle("hidden", n.openAlerts === 0); }
        if (nb) { nb.textContent = String(n.openAlerts); nb.classList.toggle("hidden", n.openAlerts === 0); }
      }
      syncAllCustomSelects();
    };
  }

  // --------------------------------------------------------------------------
  // 12. 6-STEP FIRST-TIME ONBOARDING CHECKLIST
  // --------------------------------------------------------------------------
  window.renderOnboardingChecklist = function v5Onboarding() {
    const card = document.getElementById("onboardingCard");
    if (!card || !window.state) return;
    // Never hijack non-overview workspaces (Web CLI, Data Browser, Devices, Alerts, etc.)
    if (window.state.tab && window.state.tab !== "overview") {
      card.classList.add("hidden");
      return;
    }
    try { if (localStorage.getItem("rr_onb_hidden") === "1") { card.classList.add("hidden"); return; } } catch {}
    const active = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const hasNode = window.state.nodes.length > 0;
    const isOnline = Boolean(active && active.online);
    const hasTraffic = Boolean(active && active.latency && active.latency.totalRequests > 0);
    const hasToken = (window.state.tokens && window.state.tokens.length > 0) || Boolean(active && active.activeAppConnections > 0) || hasTraffic;

    const steps = [
      { done: true, title: "1. Understand Central Hub", desc: "Your cloud control plane routes TLS commands to edge nodes with zero open ports.", btn: { label: "Quick Tour", act: "tour" } },
      { done: hasNode, title: "2. Link Your First Edge Node", desc: hasNode ? ("Linked: " + active.nodeName) : "Run: npm install -g redrelay && redrelay start", btn: hasNode ? null : { label: "Link Guide", act: "link" } },
      { done: isOnline, title: "3. Verify Node WSS Connectivity", desc: isOnline ? "Live WSS uplink active" : "Start your agent with: redrelay start", btn: isOnline ? null : { label: "Run Doctor", act: "doctor" } },
      { done: hasNode && isOnline, title: "4. Explore Redis Databases (0–31)", desc: "Inspect keys or configure logical DB labels for separate projects.", btn: { label: "Databases", act: "dbs" } },
      { done: hasToken, title: "5. Generate Scoped REDRELAY_URI", desc: "Create a least-privilege jrt_ token for your backend .env file.", btn: hasToken ? null : { label: "+ Create URI", act: "uri" } },
      { done: hasTraffic, title: "6. Verify Live Application Traffic", desc: hasTraffic ? (active.latency.totalRequests + " commands relayed") : "Run Connection Doctor or execute a Web CLI command.", btn: hasTraffic ? null : { label: "Open CLI", act: "cli" } }
    ];

    const doneCount = steps.filter((s) => s.done).length;
    if (doneCount === steps.length) { card.classList.add("hidden"); return; }
    card.classList.remove("hidden");
    const pct = document.getElementById("onbPctBadge");
    if (pct) pct.textContent = doneCount + "/" + steps.length;
    const listEl = document.getElementById("onbStepsList");
    if (listEl) {
      listEl.innerHTML = steps.map((s) =>
        '<div class="step-item ' + (s.done ? "done" : "") + '">' +
          '<div><strong>' + (s.done ? "✓ " : "○ ") + window.esc(s.title) + '</strong><div class="muted" style="font-size:12px;">' + window.esc(s.desc) + "</div></div>" +
          (s.btn ? '<button type="button" class="btn btn-ghost btn-xs" data-onb-act="' + s.btn.act + '">' + window.esc(s.btn.label) + "</button>" : '<span class="badge b-green">DONE</span>') +
        "</div>"
      ).join("");
    }
  };

  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-onb-act]");
    if (!b) return;
    const a = b.getAttribute("data-onb-act");
    if (a === "tour") startGuidedTour();
    else if (a === "link") window.openModal("linkGuideModal");
    else if (a === "doctor" && typeof window.runConnectionDoctor === "function") window.runConnectionDoctor();
    else if (a === "dbs") navigateToTab("dbs", "dbsGrid", true);
    else if (a === "uri") { const q = document.getElementById("quickGenUriBtn"); if (q) q.click(); }
    else if (a === "cli") navigateToTab("cli", null, true);
  });

  // --------------------------------------------------------------------------
  // 13. COMMAND PALETTE (CTRL+K — SEARCH, NODES, ACTIONS, KEYBOARD NAV)
  // --------------------------------------------------------------------------
  function buildCmdkEntries(filter) {
    const f = (filter || "").trim().toLowerCase();
    const entries = [];

    SIDEBAR_GROUPS.forEach((g) => {
      g.items.forEach((it) => {
        entries.push({
          group: "Navigation",
          label: it.label + " (" + g.label + ")",
          run: () => navigateToTab(it.tab, it.anchor || null, true)
        });
      });
    });

    if (window.state && Array.isArray(window.state.nodes)) {
      window.state.nodes.forEach((n) => {
        entries.push({
          group: "Switch Active Node",
          label: (n.online ? "LIVE · " : "OFFLINE · ") + n.nodeName + " (" + n.nodeId + ")",
          run: () => { if (typeof window.selectActiveNode === "function") window.selectActiveNode(n.nodeId); }
        });
      });
    }

    [
      { label: "Open Operator Profile & Connected Accounts", run: () => navigateToTab("profile", null, true) },
      { label: "Configure Telegram & Webhook Alerts", run: () => navigateToTab("profile", null, true) },
      { label: "Link a New Device (Android / PC / Render)", run: () => window.openModal("linkGuideModal") },
      { label: "Generate REDRELAY_URI / Create API Token", run: () => { navigateToTab("dbs", "tokensDirectoryCard", true); window.openModal("newTokenModal"); } },
      { label: "Run Connection Doctor", run: () => { navigateToTab("overview", null, true); if (typeof window.runConnectionDoctor === "function") window.runConnectionDoctor(); } },
      { label: "Sync Live Hardware Telemetry", run: () => { if (typeof window.syncTelemetryNow === "function") window.syncTelemetryNow(); } },
      { label: "Create Local Backup Snapshot", run: () => { const b = document.getElementById("backupBtn"); if (b) b.click(); } },
      { label: "Add New Key in Data Browser", run: () => { navigateToTab("browser", null, true); window.openModal("newKeyModal"); } },
      { label: "Settings: Redis Configuration", run: () => navigateToTab("settings", "setSecRedis", true) },
      { label: "Settings: Privacy Controls", run: () => navigateToTab("settings", "setSecPrivacy", true) },
      { label: "Settings: Account Security & Sessions", run: () => navigateToTab("settings", "setSecAccount", true) },
      { label: "Toggle Dark / Light Theme", run: () => { const b = document.getElementById("v5ThemeBtn"); if (b) b.click(); } },
      { label: "Open Render Cloud Command Center (Keep-Alive, Keys & Blueprint)", run: () => navigateToTab("render", null, true) },
      { label: "Open Step-by-Step Setup Guides (Termux / Render / GitHub / PC)", run: () => navigateToTab("guide", null, true) },
      { label: "Start Interactive Guided Tour", run: () => startGuidedTour() }
    ].forEach((a) => entries.push({ group: "Quick Actions", label: a.label, run: a.run }));

    return f ? entries.filter((x) => (x.label + " " + x.group).toLowerCase().includes(f)) : entries;
  }

  let currentCmdkEntries = [];
  window.renderCmdk = function v5RenderCmdk(filter) {
    currentCmdkEntries = buildCmdkEntries(filter);
    cmdkKbIdx = 0;
    const listEl = document.getElementById("cmdkList");
    if (!listEl) return;
    if (!currentCmdkEntries.length) {
      listEl.innerHTML = '<div class="empty-state" style="padding:18px;"><h4>No matches found</h4><p style="margin:0;">Try searching for "CLI", "Tokens", "Alerts", "Backup", or a node name.</p></div>';
      return;
    }
    let lastGroup = "";
    listEl.innerHTML = currentCmdkEntries.map((it, i) => {
      const hdr = it.group !== lastGroup ? ('<div class="cmdk-group-label">' + window.esc(it.group) + "</div>") : "";
      lastGroup = it.group;
      return hdr + '<div class="cmdk-item' + (i === 0 ? " kb-active" : "") + '" data-v5-cmdk="' + i + '"><span>' + window.esc(it.label) + '</span><span class="kbd">↵</span></div>';
    }).join("");
  };

  const cmdkList = document.getElementById("cmdkList");
  if (cmdkList) {
    cmdkList.addEventListener("click", (e) => {
      const row = e.target.closest("[data-v5-cmdk]");
      if (!row) return;
      const item = currentCmdkEntries[Number(row.getAttribute("data-v5-cmdk"))];
      window.closeModal("cmdkModal");
      if (item && typeof item.run === "function") item.run();
    });
  }

  const cmdkInput = document.getElementById("cmdkInput");
  if (cmdkInput) {
    cmdkInput.addEventListener("keydown", (e) => {
      const rows = Array.from(document.querySelectorAll("#cmdkList .cmdk-item"));
      if (!rows.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        cmdkKbIdx = (cmdkKbIdx + 1) % rows.length;
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        cmdkKbIdx = (cmdkKbIdx - 1 + rows.length) % rows.length;
      } else if (e.key === "Enter") {
        e.preventDefault();
        const item = currentCmdkEntries[cmdkKbIdx];
        window.closeModal("cmdkModal");
        if (item && typeof item.run === "function") item.run();
        return;
      } else {
        return;
      }
      rows.forEach((r, idx) => r.classList.toggle("kb-active", idx === cmdkKbIdx));
      if (rows[cmdkKbIdx]) rows[cmdkKbIdx].scrollIntoView({ block: "nearest" });
    });
  }

  // --------------------------------------------------------------------------
  // 14. INTERACTIVE HIDPI BEZIER CHARTS WITH HOVER CROSSHAIR, TOOLTIP & LEGEND
  // --------------------------------------------------------------------------
  const chartStates = new Map();

  function renderChartCanvas(stateObj, hoverIdx) {
    const { canvas, vals, color, fillRgba, unit } = stateObj;
    if (!canvas || canvas.clientWidth === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 2, 2);
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight || 192;
    canvas.width = Math.max(260, Math.round(cssW * dpr));
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const max = Math.max(unit === "MB" ? 2 : 10, ...vals) * 1.18;
    const padT = 18, padB = 22, padL = 10, padR = 14;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    const isLight = document.documentElement.getAttribute("data-theme") === "light";

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.07)" : "rgba(148,163,184,0.11)";
    ctx.fillStyle = isLight ? "rgba(15,23,42,0.52)" : "rgba(161,170,189,0.68)";
    ctx.font = "11px ui-monospace, monospace";
    ctx.lineWidth = 1;

    for (let i = 0; i <= 3; i++) {
      const y = padT + (plotH / 3) * i;
      ctx.beginPath();
      ctx.setLineDash([3, 4]);
      ctx.moveTo(padL, y);
      ctx.lineTo(cssW - padR, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const label = (max - (max / 3) * i).toFixed(unit === "MB" ? 1 : 0) + (unit ? (" " + unit) : "");
      ctx.fillText(label, padL + 2, y - 5);
    }

    const pts = vals.map((v, i) => ({
      x: padL + (i / Math.max(1, vals.length - 1)) * plotW,
      y: padT + plotH - (v / max) * plotH,
      v
    }));
    stateObj.pts = pts;

    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 0; i < pts.length - 1; i++) {
        const xc = (pts[i].x + pts[i + 1].x) / 2;
        const yc = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, xc, yc);
      }
      ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    };

    trace();
    ctx.lineTo(pts[pts.length - 1].x, padT + plotH);
    ctx.lineTo(pts[0].x, padT + plotH);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, fillRgba);
    grad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = grad;
    ctx.fill();

    trace();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();

    const activePt = (hoverIdx != null && pts[hoverIdx]) ? pts[hoverIdx] : pts[pts.length - 1];
    if (hoverIdx != null && pts[hoverIdx]) {
      ctx.beginPath();
      ctx.setLineDash([2, 3]);
      ctx.strokeStyle = isLight ? "rgba(15,23,42,0.28)" : "rgba(245,247,251,0.28)";
      ctx.lineWidth = 1;
      ctx.moveTo(activePt.x, padT);
      ctx.lineTo(activePt.x, padT + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.beginPath();
    ctx.arc(activePt.x, activePt.y, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = fillRgba;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(activePt.x, activePt.y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }

  function bindChartHover(canvasId) {
    const c = document.getElementById(canvasId);
    if (!c || c.dataset.rrHoverBound === "1") return;
    c.dataset.rrHoverBound = "1";
    const tip = document.getElementById(canvasId + "Tip");

    const onMove = (clientX) => {
      const st = chartStates.get(canvasId);
      if (!st || !st.pts || !st.pts.length) return;
      const rect = c.getBoundingClientRect();
      const relX = clientX - rect.left;
      let bestIdx = 0, bestDist = Infinity;
      st.pts.forEach((p, i) => {
        const d = Math.abs(p.x - relX);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      });
      renderChartCanvas(st, bestIdx);
      if (tip) {
        const pt = st.pts[bestIdx];
        const unitLabel = st.unit ? (" " + st.unit) : " ops/s";
        tip.textContent = "#" + (bestIdx + 1) + "/" + st.pts.length + " · " + Number(pt.v).toFixed(st.unit === "MB" ? 2 : 1) + unitLabel;
        const leftPx = Math.max(8, Math.min(rect.width - 135, pt.x - 45));
        const topPx = Math.max(6, pt.y - 34);
        tip.style.left = leftPx + "px";
        tip.style.top = topPx + "px";
        tip.classList.add("visible");
      }
    };

    const onLeave = () => {
      const st = chartStates.get(canvasId);
      if (st) renderChartCanvas(st, null);
      if (tip) tip.classList.remove("visible");
    };

    c.addEventListener("mousemove", (e) => onMove(e.clientX));
    c.addEventListener("touchmove", (e) => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    c.addEventListener("mouseleave", onLeave);
    c.addEventListener("touchend", onLeave);
  }

  window.drawLineChart = function v5BezierChart(canvasId, series, color, fillRgba, unit) {
    const c = document.getElementById(canvasId);
    if (!c || c.clientWidth === 0) return;
    const raw = Array.isArray(series) ? series.map((v) => Number(v || 0)) : [];
    const vals = raw.length >= 2 ? raw : [0, ...raw, 0];
    const st = { canvas: c, vals, color, fillRgba, unit: unit || "", pts: [] };
    chartStates.set(canvasId, st);
    bindChartHover(canvasId);
    renderChartCanvas(st, null);

    const leg = document.getElementById(canvasId + "Leg");
    if (leg && raw.length) {
      const minV = Math.min.apply(null, raw);
      const maxV = Math.max.apply(null, raw);
      const avgV = raw.reduce((a, b) => a + b, 0) / raw.length;
      const u = unit ? (" " + unit) : " ops/s";
      const dec = unit === "MB" ? 2 : 1;
      leg.innerHTML =
        '<span><span class="chart-legend-dot" style="background:' + color + '"></span>Samples: ' + raw.length + "</span>" +
        "<span>Min " + minV.toFixed(dec) + u + " · Avg " + avgV.toFixed(dec) + u + " · Peak " + maxV.toFixed(dec) + u + "</span>";
    }
  };

  // --------------------------------------------------------------------------
  // 15. DEVICES & FLEET TOOLBAR + SLIDE-OVER DEVICE DETAILS DRAWER
  // --------------------------------------------------------------------------
  function ensureFleetToolbar() {
    const devTab = document.getElementById("tab-devices");
    const grid = document.getElementById("devicesGrid");
    if (!devTab || !grid || document.getElementById("v5FleetToolbar")) return;

    const bar = document.createElement("div");
    bar.id = "v5FleetToolbar";
    bar.className = "fleet-toolbar";
    bar.innerHTML =
      '<input id="v5FleetSearchIn" class="fleet-search" placeholder="Search nodes by name, model, ID, or tag..." aria-label="Search fleet devices" />' +
      '<div class="flex gap-8 wrap items-center">' +
        '<select id="v5FleetStatusSel" style="width:136px;" aria-label="Filter by status">' +
          '<option value="all">All Status</option>' +
          '<option value="online">Online Only</option>' +
          '<option value="offline">Offline Only</option>' +
        "</select>" +
        '<select id="v5FleetSortSel" style="width:154px;" aria-label="Sort devices">' +
          '<option value="online">Sort: Online First</option>' +
          '<option value="name">Sort: Name A–Z</option>' +
          '<option value="keys">Sort: Most Keys</option>' +
        "</select>" +
      "</div>";

    devTab.insertBefore(bar, grid);
    enhanceSelect(bar.querySelector("#v5FleetStatusSel"), { compact: true, searchable: false });
    enhanceSelect(bar.querySelector("#v5FleetSortSel"), { compact: true, searchable: false });

    bar.querySelector("#v5FleetSearchIn").addEventListener("input", (e) => {
      fleetFilterState.query = e.target.value.trim().toLowerCase();
      if (typeof window.renderDevicesGrid === "function") window.renderDevicesGrid();
    });
    bar.querySelector("#v5FleetStatusSel").addEventListener("change", (e) => {
      fleetFilterState.status = e.target.value;
      if (typeof window.renderDevicesGrid === "function") window.renderDevicesGrid();
    });
    bar.querySelector("#v5FleetSortSel").addEventListener("change", (e) => {
      fleetFilterState.sort = e.target.value;
      if (typeof window.renderDevicesGrid === "function") window.renderDevicesGrid();
    });
  }

  function closeDeviceDrawer() {
    const bd = document.getElementById("v5DeviceDrawer");
    if (bd) bd.remove();
  }

  function openDeviceDrawer(nodeId) {
    closeDeviceDrawer();
    const n = window.state && window.state.nodes.find((x) => x.nodeId === nodeId);
    if (!n) return;
    const hw = n.telemetry || {};
    const bat = hw.battery || {};
    const cpu = hw.cpu || {};
    const mem = hw.memory || {};
    const tmp = hw.temperature || {};
    const red = n.redis || {};
    const prof = n.profile || {};
    const fo = n.failover || {};

    const bd = document.createElement("div");
    bd.id = "v5DeviceDrawer";
    bd.className = "drawer-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.innerHTML =
      '<div class="drawer-panel">' +
        '<div class="modal-head">' +
          '<div><h3>' + window.esc(n.nodeName) + '</h3><div class="mono muted text-xs">' + window.esc(n.nodeId) + " · " + window.esc(prof.deviceName || n.deviceId) + "</div></div>" +
          '<button type="button" class="btn btn-ghost btn-sm" id="v5DrawerClose" aria-label="Close drawer">✕</button>' +
        "</div>" +
        '<div class="flex gap-6 wrap mb-14">' +
          '<span class="badge ' + (n.online ? "b-green" : "b-red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + "</span>" +
          (typeof window.renderNodePlatformBadge === "function" ? window.renderNodePlatformBadge(n) : ('<span class="badge b-cyan">' + window.esc(String(n.runtimeType || prof.platformType || "edge").toUpperCase()) + "</span>")) +
          '<span class="badge b-purple">Agent v' + window.esc(n.agentVersion || "?") + "</span>" +
          (fo.activeTargetNodeId ? ('<span class="badge b-amber">FAILOVER -> ' + window.esc(fo.activeTargetNodeId) + "</span>") : "") +
        "</div>" +
        '<div class="gauge-grid mb-14">' +
          '<div class="stat-tile"><div class="kpi-sub">CPU Usage</div><div class="stat-tile-v">' + (cpu.usagePct != null ? cpu.usagePct + "%" : "N/A") + (cpu.cores ? (' <span class="muted text-xs">(' + cpu.cores + "c)</span>") : "") + "</div></div>" +
          '<div class="stat-tile"><div class="kpi-sub">System RAM</div><div class="stat-tile-v">' + (mem.usedPct != null ? mem.usedPct + "%" : "N/A") + (mem.totalMb ? (' <span class="muted text-xs">' + mem.usedMb + "/" + mem.totalMb + "MB</span>") : "") + "</div></div>" +
          ((n.runtimeType === "github" || n.runtimeType === "render")
            ? ('<div class="stat-tile"><div class="kpi-sub">Public IP</div><div class="stat-tile-v mono" style="font-size:14px;">' + window.esc((hw.network && hw.network.ipAddress) || (n.cloudMeta && n.cloudMeta.ip) || (prof && prof.publicIp) || "N/A") + "</div></div>" +
               '<div class="stat-tile"><div class="kpi-sub">Disk Storage</div><div class="stat-tile-v" style="font-size:14px;">' + (hw.storage && hw.storage.totalGb ? (hw.storage.usedGb + " / " + hw.storage.totalGb + " GB") : (red.rdb && red.rdb.sizeBytes ? ("RDB " + window.fmtBytes(red.rdb.sizeBytes)) : "N/A")) + "</div></div>")
            : ('<div class="stat-tile"><div class="kpi-sub">Battery</div><div class="stat-tile-v">' + (bat.percentage != null ? bat.percentage + "%" + (bat.charging ? " ⚡" : "") : "N/A") + "</div></div>" +
               '<div class="stat-tile"><div class="kpi-sub">Temperature</div><div class="stat-tile-v">' + (tmp.batteryC != null ? tmp.batteryC + "°C" : (tmp.cpuC != null ? tmp.cpuC + "°C" : "N/A")) + "</div></div>")) +
        "</div>" +
        '<div class="mb-14">' +
          '<div class="spec-row"><span class="muted">Group</span><strong class="mono">' + window.esc(n.group || "default") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Tags</span><strong class="mono">' + window.esc((n.tags || []).join(", ") || "None") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Total Keys</span><strong class="mono">' + Number(red.totalKeys || 0).toLocaleString() + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Redis Memory</span><strong class="mono">' + window.esc(red.usedMemoryHuman || "N/A") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Last Heartbeat</span><strong class="mono">' + (n.lastHeartbeatAt ? new Date(n.lastHeartbeatAt).toLocaleString() : "N/A") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Maintenance Mode</span><strong class="mono">' + (n.maintenance ? "Enabled" : "Off") + "</strong></div>" +
        "</div>" +
        '<div class="flex gap-8 wrap">' +
          '<button type="button" class="btn btn-sm flex-1" id="v5DrawerActivate">Set Active Node</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="v5DrawerOverview">Open Overview</button>' +
        "</div>" +
      "</div>";

    document.body.appendChild(bd);
    bd.addEventListener("click", (e) => { if (e.target === bd) closeDeviceDrawer(); });
    bd.querySelector("#v5DrawerClose").addEventListener("click", closeDeviceDrawer);
    bd.querySelector("#v5DrawerActivate").addEventListener("click", () => {
      if (typeof window.selectActiveNode === "function") window.selectActiveNode(n.nodeId);
      closeDeviceDrawer();
    });
    bd.querySelector("#v5DrawerOverview").addEventListener("click", () => {
      if (typeof window.selectActiveNode === "function") window.selectActiveNode(n.nodeId);
      closeDeviceDrawer();
      navigateToTab("overview", null, true);
    });
  }

  window.renderDevicesGrid = function v5RenderDevicesGrid() {
    ensureFleetToolbar();
    const grid = document.getElementById("devicesGrid");
    if (!grid || !window.state) return;

    let list = (window.state.nodes || []).slice();
    if (fleetFilterState.status === "online") list = list.filter((n) => n.online);
    else if (fleetFilterState.status === "offline") list = list.filter((n) => !n.online);

    if (fleetFilterState.query) {
      const q = fleetFilterState.query;
      list = list.filter((n) =>
        String(n.nodeName || "").toLowerCase().includes(q) ||
        String(n.nodeId || "").toLowerCase().includes(q) ||
        String((n.profile && n.profile.deviceName) || "").toLowerCase().includes(q) ||
        String((n.tags || []).join(" ")).toLowerCase().includes(q)
      );
    }

    if (fleetFilterState.sort === "name") {
      list.sort((a, b) => String(a.nodeName || "").localeCompare(String(b.nodeName || "")));
    } else if (fleetFilterState.sort === "keys") {
      list.sort((a, b) => Number((b.redis && b.redis.totalKeys) || 0) - Number((a.redis && a.redis.totalKeys) || 0));
    } else {
      list.sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)));
    }

    if (!list.length) {
      grid.innerHTML =
        '<div class="empty-state" style="grid-column:1/-1;">' +
          '<div class="empty-state-ic">' + SVG.devices + "</div>" +
          "<h4>No Matching Nodes</h4>" +
          "<p>Adjust your search or status filter, or link a new Android Termux, desktop, or Render cloud node.</p>" +
        "</div>";
      return;
    }

    grid.innerHTML = list.map((n) => {
      const hw = n.telemetry || {};
      const bat = hw.battery || {};
      const cpu = hw.cpu || {};
      const mem = hw.memory || {};
      const tmp = hw.temperature || {};
      const red = n.redis || {};
      const fo = n.failover || {};
      const active = n.nodeId === window.state.activeNodeId;
      const isNativeApp = n.clientOrigin === "android_app" || n.runtimeType === "android_app" || (n.profile && (n.profile.clientSource === "android_app" || n.profile.appPackage === "com.redrelay.android")) || String(n.agentVersion || "").toLowerCase().includes("android");
      const typeLabel = n.runtimeType === "github" ? "GITHUB" : n.runtimeType === "render" ? "RENDER" : (n.profile && n.profile.platformType === "pc" ? "DESKTOP" : (isNativeApp ? "ANDROID APP" : "TERMUX CLI"));
      const batStr = bat.percentage != null ? (bat.percentage + "%" + (bat.charging ? " ⚡" : "")) : "N/A";
      const tempVal = tmp.batteryC != null ? tmp.batteryC : tmp.cpuC;
      const tempStr = tempVal != null ? (tempVal + "°C") : "N/A";
      const hbStr = n.lastHeartbeatAt ? new Date(n.lastHeartbeatAt).toLocaleTimeString() : "--";

      const originBadge = typeof window.renderNodePlatformBadge === "function"
        ? window.renderNodePlatformBadge(n)
        : ('<span class="badge b-cyan">' + typeLabel + "</span>");

      return '<div class="card card-interactive ' + (active ? "card-active" : "") + '" data-action="select-node" data-node="' + window.esc(n.nodeId) + '">' +
        '<div class="card-title">' +
          '<span class="flex items-center gap-6"><span class="dot ' + (n.online ? "" : "red") + '"></span>' + (n.online ? "ONLINE" : "OFFLINE") + "</span>" +
          '<span class="flex gap-6">' + originBadge + '<span class="badge ' + (active ? "b-green" : "b-purple") + '">' + (active ? "ACTIVE" : "SELECT") + "</span></span>" +
        "</div>" +
        '<div style="font-size:15.5px;font-weight:750;margin-bottom:2px;">' + window.esc(n.nodeName) + "</div>" +
        '<div class="mono muted" style="font-size:11.5px;">' + window.esc((n.profile && n.profile.deviceName) || n.deviceId) + " · " + window.esc(n.nodeId) + (n.activeWorkflowRunId ? (' · <span class="badge b-purple">' + window.esc(n.activeWorkflowRunId) + "</span>") : "") + "</div>" +
        '<div class="device-card-metrics">' +
          '<div><div class="dev-m-lbl">CPU / RAM</div><div class="dev-m-val">' + (cpu.usagePct != null ? cpu.usagePct + "%" : "N/A") + " · " + (mem.usedPct != null ? mem.usedPct + "%" : "N/A") + "</div></div>" +
          ((n.runtimeType === "github" || n.runtimeType === "render")
            ? ('<div><div class="dev-m-lbl">Public IP</div><div class="dev-m-val">' + window.esc((hw.network && hw.network.ipAddress) || (n.cloudMeta && n.cloudMeta.ip) || (n.profile && n.profile.publicIp) || "--") + "</div></div>")
            : ('<div><div class="dev-m-lbl">Bat / Temp</div><div class="dev-m-val">' + batStr + " · " + tempStr + "</div></div>")) +
          '<div><div class="dev-m-lbl">Keys / HB</div><div class="dev-m-val">' + Number(red.totalKeys || 0).toLocaleString() + " · " + hbStr + "</div></div>" +
        "</div>" +
        '<div class="flex justify-between items-center gap-6 wrap">' +
          '<div class="flex gap-6 wrap">' +
            (fo.activeTargetNodeId ? '<span class="badge b-amber">FAILOVER</span>' : (fo.enabled !== false ? '<span class="badge b-green">HA READY</span>' : '<span class="badge b-purple">MANUAL</span>')) +
            (n.tags || []).slice(0, 2).map((t) => '<span class="badge b-cyan">#' + window.esc(t) + "</span>").join("") +
          "</div>" +
          '<button type="button" class="btn btn-ghost btn-xs" data-v5-drawer="' + window.esc(n.nodeId) + '">Details</button>' +
        "</div>" +
      "</div>";
    }).join("");
  };

  document.addEventListener("click", (e) => {
    const dBtn = e.target.closest("[data-v5-drawer]");
    if (!dBtn) return;
    e.stopPropagation();
    openDeviceDrawer(dBtn.getAttribute("data-v5-drawer"));
  });

  // --------------------------------------------------------------------------
  // 16. INTERACTIVE 4-STEP GUIDED TOUR
  // --------------------------------------------------------------------------
  const TOUR_STEPS = [
    { tab: "overview", title: "1/4 · Live Infrastructure Overview", body: "Track real-time WSS uplink status, Redis memory, ops/sec, latency waterfalls, and run Connection Doctor anytime." },
    { tab: "dbs", anchor: "tokensDirectoryCard", title: "2/4 · Connect Apps with REDRELAY_URI", body: "Issue scoped jrt_ API tokens with DB and key-prefix restrictions, then drop one REDRELAY_URI line into your .env." },
    { tab: "browser", title: "3/4 · Visual Data Browser & Web CLI", body: "Search keys across all 32 Redis DBs, inspect/edit JSON safely, or execute live commands and pipelines in Web CLI." },
    { tab: "alerts", title: "4/4 · Alerts, Encrypted Backups & Security", body: "Configure alert thresholds, create AES-256-GCM backups, review MongoDB logs, and manage active sessions." }
  ];

  function startGuidedTour() {
    const old = document.getElementById("v5TourCard");
    if (old) old.remove();
    let idx = 0;
    const card = document.createElement("div");
    card.id = "v5TourCard";
    card.className = "tour-card";

    const render = () => {
      const s = TOUR_STEPS[idx];
      navigateToTab(s.tab, s.anchor || null, false);
      card.innerHTML =
        '<div class="flex justify-between items-center mb-10">' +
          '<strong style="font-size:14.5px;color:var(--brand)">' + s.title + "</strong>" +
          '<button type="button" class="btn btn-ghost btn-xs" id="v5TourClose" aria-label="Close tour">✕</button>' +
        "</div>" +
        '<p class="muted" style="font-size:13px;line-height:1.55;">' + s.body + "</p>" +
        '<div class="tour-dots">' + TOUR_STEPS.map((_, i) => '<span class="' + (i <= idx ? "active" : "") + '"></span>').join("") + "</div>" +
        '<div class="flex justify-between items-center mt-14">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="v5TourPrev"' + (idx === 0 ? " disabled" : "") + ">Back</button>" +
          '<button type="button" class="btn btn-sm" id="v5TourNext">' + (idx === TOUR_STEPS.length - 1 ? "Finish Tour" : "Next →") + "</button>" +
        "</div>";
      card.querySelector("#v5TourClose").onclick = () => card.remove();
      card.querySelector("#v5TourPrev").onclick = () => { if (idx > 0) { idx--; render(); } };
      card.querySelector("#v5TourNext").onclick = () => {
        if (idx < TOUR_STEPS.length - 1) { idx++; render(); }
        else { try { localStorage.setItem("rr_tour_seen_v5", "1"); } catch {} card.remove(); }
      };
    };
    document.body.appendChild(card);
    render();
  }

  // --------------------------------------------------------------------------
  // 17. RENDER CLOUD SERVER UI + 5-MIN PING-PONG MONITOR + 3-TAB LINK MODAL
  // --------------------------------------------------------------------------
  function isRenderNode(n) {
    return Boolean(n && (n.runtimeType === "render" || (n.profile && n.profile.platformType === "render") || (n.cloudMeta && n.cloudMeta.provider === "render")));
  }

  function isGithubNode(n) {
    return Boolean(n && (n.runtimeType === "github" || (n.profile && n.profile.platformType === "github") || (n.cloudMeta && n.cloudMeta.provider === "github")));
  }

  function ensureGithubRunnerCard() {
    const devTab = document.getElementById("tab-devices");
    if (!devTab || document.getElementById("v5GithubRunnerCard")) return;
    const card = document.createElement("div");
    card.id = "v5GithubRunnerCard";
    card.className = "card v5-gh-card mb-14 hidden";
    card.innerHTML =
      '<div class="card-title">' +
        '<span>GitHub Actions Runner Telemetry <span id="v5GhRunnerWfBadge" class="badge b-purple">--</span> <span id="v5GhRunnerSlotBadge" class="badge b-cyan">SLOT</span> <span id="v5GhRunnerHealthBadge" class="badge b-green">LIVE</span></span>' +
        '<div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-cyan btn-xs" id="v5GhRunnerOpenTabBtn">Workflows &amp; History</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" id="v5GhRunnerRotateBtn">Blue-Green Rotate</button>' +
        "</div>" +
      "</div>" +
      '<div class="v5-render-grid">' +
        '<div class="stat-tile"><div class="kpi-sub">System RAM</div><div class="stat-tile-v" id="v5GhRamVal">-- / -- MB</div><div class="kpi-sub mono" id="v5GhRamSub">Node RSS: --</div><div class="bar-bg" style="margin-top:8px;"><div class="bar-fill" id="v5GhRamBar" style="width:0%"></div></div></div>' +
        '<div class="stat-tile"><div class="kpi-sub">CPU &amp; Compute</div><div class="stat-tile-v" id="v5GhCpuVal">--% · -- cores</div><div class="kpi-sub mono" id="v5GhCpuSub">Load 1m: --</div></div>' +
        '<div class="stat-tile"><div class="kpi-sub">Disk Storage</div><div class="stat-tile-v" id="v5GhDiskVal">--</div><div class="kpi-sub mono" id="v5GhDiskSub">Redis RDB: --</div><div class="bar-bg" style="margin-top:8px;"><div class="bar-fill" id="v5GhDiskBar" style="width:0%"></div></div></div>' +
        '<div class="stat-tile"><div class="kpi-sub">Network Speed &amp; Public IP</div><div class="stat-tile-v mono" style="font-size:15px;" id="v5GhIpVal">--</div><div class="kpi-sub mono" id="v5GhNetSpeedVal">↓ 0 B/s · ↑ 0 B/s</div><div class="kpi-sub mono" id="v5GhNetDataVal">Transferred: --</div></div>' +
      "</div>" +
      '<div class="spec-row"><span class="muted">Repository &amp; Workflow</span><strong class="mono" id="v5GhRepoSpec">--</strong></div>' +
      '<div class="spec-row"><span class="muted">OS / Architecture / Node</span><strong class="mono" id="v5GhOsSpec">--</strong></div>' +
      '<div class="spec-row"><span class="muted">CPU Model</span><strong class="mono" id="v5GhSocSpec">--</strong></div>' +
      '<div class="spec-row"><span class="muted">Agent / VM Uptime &amp; Planned End</span><strong class="mono" id="v5GhTimeSpec">--</strong></div>' +
      '<div class="mt-12 flex gap-8 wrap">' +
        '<a id="v5GhActionsRunLink" href="#" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs hidden">Open GitHub Actions Run</a>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="copy-el" data-target="v5GhIpVal">Copy Public IP</button>' +
      "</div>";

    const gridEl = document.getElementById("devicesGrid");
    if (gridEl && gridEl.nextSibling) devTab.insertBefore(card, gridEl.nextSibling);
    else devTab.appendChild(card);

    card.querySelector("#v5GhRunnerOpenTabBtn").addEventListener("click", () => navigateToTab("github", null, true));
    card.querySelector("#v5GhRunnerRotateBtn").addEventListener("click", () => {
      const b = document.getElementById("v5GhRotateBtn");
      if (b) b.click();
      else navigateToTab("github", null, true);
    });
  }

  function renderRuntimeAdaptiveView() {
    ensureGithubRunnerCard();
    if (typeof window.getActiveNode !== "function") return;
    const n = window.getActiveNode();
    const isGh = isGithubNode(n);
    const isRen = isRenderNode(n);
    const isCloud = isGh || isRen;

    // 1. Sidebar Switcher Label
    const swLbl = document.getElementById("sideSwitcherLabel");
    if (swLbl) swLbl.textContent = isGh ? "Active Cloud Node" : isRen ? "Active Render Node" : "Active Phone Node";

    // 2. Overview Card — Hardware & Permanent Endpoints + Benchmark Header
    const hwTitle = document.getElementById("hwCardTitle");
    const hwPill = document.getElementById("hwBatPill");
    const l1 = document.getElementById("hwLbl1"), l2 = document.getElementById("hwLbl2"), l3 = document.getElementById("hwLbl3"), l4 = document.getElementById("hwLbl4");
    const v1 = document.getElementById("hwBat"), v2 = document.getElementById("hwCpuRam"), v3 = document.getElementById("hwNet"), v4 = document.getElementById("hwDataToday");
    const extraGrid = document.getElementById("hwCloudExtraGrid");
    const benchTitle = document.getElementById("benchCardTitle");
    const benchBadge = document.getElementById("benchCardBadge");

    if (n && isCloud) {
      const hw = n.telemetry || {};
      const cpu = hw.cpu || {};
      const mem = hw.memory || {};
      const sto = hw.storage || {};
      const net = hw.network || {};
      const spd = net.speed || {};
      const dat = net.dataUsedToday || {};
      const prof = n.profile || {};
      const cm = n.cloudMeta || {};
      const cl = hw.cloud || {};
      const red = n.redis || {};

      const wfId = n.activeWorkflowRunId || cm.activeWorkflowRunId || cm.workflowRunId || "";
      const slot = String(cl.slotId || cm.slotId || "").toUpperCase();
      const pubIp = net.ipAddress || cl.ip || cm.ip || prof.publicIp || "--";
      const remSec = cl.endsAt || cm.endsAt ? Math.max(0, Math.round((new Date(cl.endsAt || cm.endsAt).getTime() - Date.now()) / 1000)) : null;

      if (hwTitle) hwTitle.textContent = isGh ? "GitHub Actions Runner & Permanent Endpoints" : "Render Cloud Server & Permanent Endpoints";
      if (hwPill) {
        hwPill.textContent = isGh ? (wfId ? (wfId + " · GITHUB") : "GITHUB ACTIONS") : "RENDER CLOUD";
        hwPill.className = "badge " + (n.online ? "b-cyan" : "b-amber");
      }
      if (l1) l1.textContent = "CPU & Cores";
      if (l2) l2.textContent = "System RAM";
      if (l3) l3.textContent = "Disk Storage";
      if (l4) l4.textContent = "Network Speed (↓ / ↑)";

      if (v1) v1.textContent = (cpu.usagePct != null ? cpu.usagePct + "%" : "--") + " · " + (cpu.cores || prof.cpuCores || "?") + "c" + (cpu.load1m != null ? (" · load " + cpu.load1m) : "");
      if (v2) v2.textContent = mem.totalMb ? (mem.usedMb + " / " + mem.totalMb + " MB (" + mem.usedPct + "%)") : (mem.usedPct != null ? mem.usedPct + "%" : "--");
      if (v3) v3.textContent = sto.totalGb ? (sto.usedGb + " / " + sto.totalGb + " GB (" + sto.usedPct + "%)") : ("RDB: " + window.fmtBytes((red.rdb && red.rdb.sizeBytes) || sto.redisDataBytes || 0));
      const dl = Number(spd.downloadBps || 0), ul = Number(spd.uploadBps || 0);
      if (v4) v4.textContent = "↓ " + window.fmtBytes(dl) + "/s · ↑ " + window.fmtBytes(ul) + "/s";

      if (extraGrid) extraGrid.classList.remove("hidden");
      const ipEl = document.getElementById("hwCloudIp");
      const metaEl = document.getElementById("hwCloudMeta");
      if (ipEl) ipEl.textContent = pubIp;
      if (metaEl) {
        if (isGh) {
          const parts = [];
          if (wfId) parts.push(wfId);
          if (slot) parts.push("Slot " + slot);
          if (remSec != null) parts.push(window.fmtUptime(remSec) + " left");
          else if (hw.uptimeSec) parts.push("Up " + window.fmtUptime(hw.uptimeSec));
          metaEl.textContent = parts.join(" · ") || (cm.repo || "GitHub Actions");
        } else {
          metaEl.textContent = String(cm.region || prof.region || "Render").toUpperCase() + (hw.uptimeSec ? (" · Up " + window.fmtUptime(hw.uptimeSec)) : "");
        }
      }
      if (benchTitle) benchTitle.textContent = isGh ? "GitHub Runner Local Benchmark" : "Render Local Redis Benchmark";
      if (benchBadge) benchBadge.textContent = isGh ? "RUNNER LOCAL ONLY (NOT E2E)" : "CONTAINER LOCAL ONLY (NOT E2E)";

      // 3. Devices & Fleet — GitHub Runner Card + hide Android-only Battery/GPS/Termux cards
      const ghCard = document.getElementById("v5GithubRunnerCard");
      const phoneRow = document.getElementById("phoneHwMetricsRow");
      const gpsCard = document.getElementById("dGpsCoords") ? document.getElementById("dGpsCoords").closest(".card") : null;
      if (ghCard) ghCard.classList.toggle("hidden", !isGh);
      if (phoneRow) phoneRow.classList.toggle("hidden", isGh);
      if (gpsCard) gpsCard.classList.toggle("hidden", isCloud);

      if (isGh && ghCard) {
        document.getElementById("v5GhRunnerWfBadge").textContent = wfId || "STANDBY";
        document.getElementById("v5GhRunnerSlotBadge").textContent = slot ? ("SLOT " + slot) : "CLOUD";
        const hb = document.getElementById("v5GhRunnerHealthBadge");
        hb.textContent = n.online ? "ONLINE · LIVE" : "OFFLINE";
        hb.className = "badge " + (n.online ? "b-green" : "b-amber");

        const ramPct = mem.usedPct != null ? mem.usedPct : (mem.totalMb ? Math.round((mem.usedMb / Math.max(1, mem.totalMb)) * 100) : 0);
        document.getElementById("v5GhRamVal").textContent = mem.totalMb ? (mem.usedMb + " / " + mem.totalMb + " MB (" + ramPct + "%)") : "--";
        document.getElementById("v5GhRamSub").textContent = "Node RSS: " + (mem.nodeRssMb != null ? mem.nodeRssMb + " MB" : "--") + " · Free: " + (mem.availableMb != null ? mem.availableMb + " MB" : "--");
        document.getElementById("v5GhRamBar").style.width = Math.min(100, ramPct) + "%";

        document.getElementById("v5GhCpuVal").textContent = (cpu.usagePct != null ? cpu.usagePct + "%" : "--") + " · " + (cpu.cores || prof.cpuCores || "?") + " cores";
        document.getElementById("v5GhCpuSub").textContent = "Load 1m: " + (cpu.load1m != null ? cpu.load1m : "--") + " · Arch: " + (prof.arch || cpu.arch || "x64");

        const diskPct = sto.usedPct != null ? sto.usedPct : 0;
        document.getElementById("v5GhDiskVal").textContent = sto.totalGb ? (sto.usedGb + " / " + sto.totalGb + " GB (" + diskPct + "%)") : "Pending Agent Update";
        document.getElementById("v5GhDiskSub").textContent = "Redis RDB: " + window.fmtBytes((red.rdb && red.rdb.sizeBytes) || sto.redisDataBytes || 0) + (sto.freeGb != null ? (" · Free: " + sto.freeGb + " GB") : "");
        document.getElementById("v5GhDiskBar").style.width = Math.min(100, diskPct) + "%";

        document.getElementById("v5GhIpVal").textContent = pubIp;
        document.getElementById("v5GhNetSpeedVal").textContent = "↓ " + window.fmtBytes(dl) + "/s · ↑ " + window.fmtBytes(ul) + "/s";
        document.getElementById("v5GhNetDataVal").textContent = "Session Net: " + window.fmtBytes(dat.deviceTotalBytes || dat.termuxAgentTotalBytes || 0);

        document.getElementById("v5GhRepoSpec").textContent = (cm.repo || cl.repo || net.operator || "--") + (cm.workflow ? (" · " + cm.workflow) : "");
        document.getElementById("v5GhOsSpec").textContent = (prof.osLabel || "Ubuntu Linux") + " · " + (prof.arch || "x64") + (prof.nodeVersion ? (" · Node " + prof.nodeVersion) : "");
        document.getElementById("v5GhSocSpec").textContent = cpu.soc || prof.soc || "GitHub Actions Virtual CPU";
        document.getElementById("v5GhTimeSpec").textContent = "Agent " + window.fmtUptime(hw.uptimeSec || 0) + " / VM " + window.fmtUptime(hw.osUptimeSec || 0) + (cm.endsAt ? (" · Ends " + new Date(cm.endsAt).toLocaleTimeString()) : "");

        const runLink = document.getElementById("v5GhActionsRunLink");
        if (runLink) {
          const url = cm.runUrl || cl.runUrl || "";
          if (url) { runLink.href = url; runLink.classList.remove("hidden"); }
          else runLink.classList.add("hidden");
        }
      }
    } else {
      // Restore exact Phone / Android labels & cards
      if (hwTitle) hwTitle.textContent = "Phone Hardware & Permanent Endpoints";
      if (l1) l1.textContent = "Battery / Temp";
      if (l2) l2.textContent = "CPU / RAM Used";
      if (l3) l3.textContent = "Operator / Live Speed";
      if (l4) l4.textContent = "Termux Data Today";
      if (extraGrid) extraGrid.classList.add("hidden");
      if (benchTitle) benchTitle.textContent = "Phone-Local Redis Benchmark";
      if (benchBadge) benchBadge.textContent = "Local Benchmark";

      const ghCard = document.getElementById("v5GithubRunnerCard");
      const phoneRow = document.getElementById("phoneHwMetricsRow");
      const gpsCard = document.getElementById("dGpsCoords") ? document.getElementById("dGpsCoords").closest(".card") : null;
      if (ghCard) ghCard.classList.add("hidden");
      if (phoneRow) phoneRow.classList.remove("hidden");
      if (gpsCard) gpsCard.classList.remove("hidden");
    }
  }

  function ensureRenderServerCards() {
    const devTab = document.getElementById("tab-devices");
    if (devTab && !document.getElementById("v5RenderServerCard")) {
      const card = document.createElement("div");
      card.id = "v5RenderServerCard";
      card.className = "card v5-render-card mb-14 hidden";
      card.innerHTML =
        '<div class="card-title">' +
          '<span>Render Cloud Server <span id="v5RenderRegionBadge" class="badge b-cyan">CLOUD</span> <span id="v5RenderHealthBadge" class="badge b-green">HEALTHY</span></span>' +
          '<div class="flex gap-6 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" id="v5RenderPingNowBtn">Ping Pong Now</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="v5RenderOpenLogsBtn">Full Live Logs</button>' +
          "</div>" +
        "</div>" +
        '<div class="v5-render-grid">' +
          '<div class="stat-tile"><div class="kpi-sub">Container Max RAM</div><div class="stat-tile-v" id="v5RenderRam">-- / -- MB</div><div class="bar-bg" style="margin-top:8px;"><div class="bar-fill" id="v5RenderRamBar" style="width:0%"></div></div></div>' +
          '<div class="stat-tile"><div class="kpi-sub">CPU &amp; Load</div><div class="stat-tile-v" id="v5RenderCpu">--% · -- cores</div><div class="kpi-sub" id="v5RenderOs">Render Linux</div></div>' +
          '<div class="stat-tile"><div class="kpi-sub">Server IP &amp; Service</div><div class="stat-tile-v" style="font-size:15px;" id="v5RenderIp">--</div><div class="kpi-sub mono" id="v5RenderSvcId">--</div></div>' +
          '<div class="stat-tile"><div class="kpi-sub">5-Min Keep-Alive Pong</div><div class="stat-tile-v" style="font-size:15px;" id="v5RenderPongStat">Active (5m)</div><div class="kpi-sub mono" id="v5RenderPongSub">Waiting for ping...</div></div>' +
        "</div>" +
        '<div class="endpoint-row mb-10">' +
          '<span class="badge b-cyan">PING URL</span>' +
          '<span class="endpoint-val" id="v5RenderPingUrl">--</span>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-action="copy-el" data-target="v5RenderPingUrl">Copy</button>' +
        "</div>" +
        '<div class="card-title" style="margin-bottom:6px;"><span>Live Render Server Logs</span><span class="badge b-purple" id="v5RenderLogCount">SSE</span></div>' +
        '<div id="v5RenderLogsPreview" class="v5-render-logbox">Waiting for live Render server logs...</div>';

      const gridEl = document.getElementById("devicesGrid");
      if (gridEl && gridEl.nextSibling) devTab.insertBefore(card, gridEl.nextSibling);
      else devTab.appendChild(card);

      card.querySelector("#v5RenderPingNowBtn").addEventListener("click", async () => {
        const btn = card.querySelector("#v5RenderPingNowBtn");
        if (!window.state || !window.state.activeNodeId) return;
        btn.disabled = true; btn.textContent = "Pinging...";
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/cloud-ping", { method: "POST" });
          const p = r.ping || {};
          window.toast(p.ok ? ("Pong OK in " + p.latencyMs + "ms!") : ("Ping returned: " + (p.error || p.statusCode)), { type: p.ok ? "success" : "warning" });
          renderRenderServerView();
        } catch (err) {
          window.toast(err.message, { type: "error" });
        } finally {
          btn.disabled = false; btn.textContent = "Ping Pong Now";
        }
      });

      card.querySelector("#v5RenderOpenLogsBtn").addEventListener("click", () => {
        navigateToTab("logs", null, true);
      });
    }
  }

  function renderRenderServerView() {
    ensureRenderServerCards();
    const card = document.getElementById("v5RenderServerCard");
    if (!card || typeof window.getActiveNode !== "function") return;
    const n = window.getActiveNode();
    const isRen = isRenderNode(n);
    card.classList.toggle("hidden", !isRen);

    const gpsCard = document.getElementById("dGpsCoords") ? document.getElementById("dGpsCoords").closest(".card") : null;
    const batCard = document.getElementById("dBatPct") ? document.getElementById("dBatPct").closest(".card") : null;
    if (gpsCard) gpsCard.classList.toggle("hidden", isRen || isGithubNode(n));
    if (batCard) batCard.classList.toggle("hidden", isRen || isGithubNode(n));

    if (!isRen) return;

    const hw = n.telemetry || {};
    const mem = hw.memory || {};
    const cpu = hw.cpu || {};
    const net = hw.network || {};
    const prof = n.profile || {};
    const cm = n.cloudMeta || {};
    const lp = cm.livePing || {};

    const maxMb = mem.totalMb || prof.totalRamMb || 512;
    const usedMb = mem.usedMb != null ? mem.usedMb : 0;
    const pct = mem.usedPct != null ? mem.usedPct : Math.min(100, Math.round((usedMb / Math.max(1, maxMb)) * 100));

    document.getElementById("v5RenderRegionBadge").textContent = String(cm.region || prof.region || "RENDER").toUpperCase();
    const hBadge = document.getElementById("v5RenderHealthBadge");
    hBadge.textContent = n.online ? "ONLINE · HEALTHY" : "OFFLINE / SLEEPING";
    hBadge.className = "badge " + (n.online ? "b-green" : "b-amber");

    document.getElementById("v5RenderRam").textContent = usedMb + " / " + maxMb + " MB (" + pct + "%)";
    document.getElementById("v5RenderRamBar").style.width = Math.min(100, pct) + "%";
    document.getElementById("v5RenderCpu").textContent = (cpu.usagePct != null ? cpu.usagePct + "%" : "--") + " · " + (cpu.cores || prof.cpuCores || "?") + " cores";
    document.getElementById("v5RenderOs").textContent = (prof.osLabel || "Render Linux") + " · Node " + (prof.nodeVersion || "");
    document.getElementById("v5RenderIp").textContent = cm.ip || net.ipAddress || prof.publicIp || "Hidden";
    document.getElementById("v5RenderSvcId").textContent = (cm.serviceId || prof.serviceId || n.deviceId) + " · " + (cm.serviceName || n.nodeName);

    const lastOk = lp.lastPingOk !== undefined ? lp.lastPingOk : cm.lastPingOk;
    const lastMs = lp.lastPingMs !== undefined ? lp.lastPingMs : cm.lastPingMs;
    const lastAt = lp.lastPingAt || cm.lastPingAt;
    const pCount = lp.pingCount || cm.pingCount || 0;
    document.getElementById("v5RenderPongStat").textContent = lastOk === true ? ("PONG · " + lastMs + "ms") : (lastOk === false ? "PING FAILED" : "AUTO EVERY 5m");
    document.getElementById("v5RenderPongSub").textContent = lastAt ? ("#" + pCount + " · Last " + new Date(lastAt).toLocaleTimeString()) : "Hub pings /_redrelay/ping every 5m";
    document.getElementById("v5RenderPingUrl").textContent = cm.keepAliveUrl || (cm.externalUrl ? cm.externalUrl + "/_redrelay/ping" : "Set RENDER_EXTERNAL_URL on Render");

    const logsBox = document.getElementById("v5RenderLogsPreview");
    if (logsBox && window.state && Array.isArray(window.state.logLines)) {
      logsBox.textContent = window.state.logLines.length
        ? window.state.logLines.slice(0, 12).join("\n")
        : "Connected to Render node. Live SSE command & ping-pong logs will appear here.";
    }
  }

  function upgradeLinkGuideModal() {
    const modal = document.getElementById("linkGuideModal");
    if (!modal || document.getElementById("v5LinkTabs")) return;
    const inner = modal.querySelector(".modal");
    const head = modal.querySelector(".modal-head");
    if (!inner || !head) return;

    const existingNodes = Array.from(inner.children).filter((el) => el !== head);
    const termuxWrap = document.createElement("div");
    termuxWrap.id = "v5LinkTabTermux";
    existingNodes.forEach((el) => termuxWrap.appendChild(el));

    const tabs = document.createElement("div");
    tabs.id = "v5LinkTabs";
    tabs.className = "v5-link-tabs";
    tabs.innerHTML =
      '<button type="button" class="chip active" data-linktab="termux">Android Termux</button>' +
      '<button type="button" class="chip" data-linktab="apk">Android App (APK)</button>' +
      '<button type="button" class="chip" data-linktab="pc">Windows / Mac / Linux</button>' +
      '<button type="button" class="chip" data-linktab="render">Render Cloud (Auto)</button>';
    const apkWrap = document.createElement("div");
    apkWrap.id = "v5LinkTabApk";
    apkWrap.className = "hidden";
    apkWrap.innerHTML =
      '<div class="alert alert-ok" style="font-size:12.5px;"><strong>Native RedRelay Android App:</strong> Runs embedded Redis + live WebSocket Console + Push Alerts with zero Termux setup required.</div>' +
      '<div class="flex gap-8 wrap mb-10">' +
        '<a href="/download/android" target="_blank" rel="noopener noreferrer" class="btn btn-sm">Download Official Android APK</a>' +
        '<span class="badge b-cyan mono" id="v5ApkVerBadge">LIVE WS v3.2.7</span>' +
      '</div>' +
      '<div class="muted" style="font-size:12.5px;line-height:1.55;">1. Install APK & sign in with your RedRelay account.<br/>2. Choose <strong>Edge Node + Controller</strong> mode.<br/>3. Tap <strong>Start Edge Node</strong> — your phone connects automatically and shows as <strong>ANDROID APP</strong> in Fleet!</div>';

    const pcWrap = document.createElement("div");
    pcWrap.id = "v5LinkTabPc";
    pcWrap.className = "hidden";
    pcWrap.innerHTML =
      '<p class="muted mb-10" style="font-size:13px;line-height:1.5;">Run in PowerShell / Terminal on Windows, macOS, or Linux — auto-detects Native Redis, WSL, or Docker:</p>' +
      '<div class="code-box mb-10" id="v5PcCmd">npm install -g redrelay</div>' +
      '<button type="button" class="btn btn-sm" data-action="copy-el" data-target="v5PcCmd">Copy PC Install Command</button>';

    const renderWrap = document.createElement("div");
    renderWrap.id = "v5LinkTabRender";
    renderWrap.className = "hidden";
    renderWrap.innerHTML =
      '<div class="alert alert-info" style="font-size:12.5px;">Zero manual approval! Render auto-pairs with your key, binds <strong>$PORT</strong>, exposes <strong>/_redrelay/ping</strong>, and Hub automatically pings it every <strong>5 minutes</strong>.</div>' +
      '<div class="field">' +
        '<label>1. Create Service-Scoped Credential (Isolated Per Render Service)</label>' +
        '<div class="flex gap-8 mb-10 wrap">' +
          '<input id="v5ScopedSvcName" placeholder="e.g. render-redis-1" style="flex:1.2;min-width:170px;" />' +
          '<input id="v5ScopedSvcId" placeholder="srv-xxx (optional)" style="flex:1;min-width:150px;" />' +
          '<button type="button" class="btn btn-sm" id="v5GenCloudKeyBtn">Create Scoped Key</button>' +
        "</div>" +
        '<div id="v5CloudKeyOut" class="code-box hidden mb-10" style="color:#10b981;font-weight:700;"></div>' +
        '<div id="v5ScopedCredsList" class="muted" style="font-size:12px;"></div>' +
      "</div>" +
      '<div class="field"><label>2. Render Build Command</label><div class="endpoint-row"><span class="endpoint-val" id="v5RenBuildCmd">npm install redrelay</span><button type="button" class="btn btn-ghost btn-xs" data-action="copy-el" data-target="v5RenBuildCmd">Copy</button></div></div>' +
      '<div class="field" style="margin-bottom:0;"><label>3. Render Start Command</label><div class="endpoint-row" style="margin-bottom:0;"><span class="endpoint-val" id="v5RenStartCmd">npx redrelay start</span><button type="button" class="btn btn-ghost btn-xs" data-action="copy-el" data-target="v5RenStartCmd">Copy</button></div></div>';

    inner.appendChild(tabs);
    inner.appendChild(termuxWrap);
    inner.appendChild(apkWrap);
    inner.appendChild(pcWrap);
    inner.appendChild(renderWrap);

    tabs.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-linktab]");
      if (!btn) return;
      const t = btn.getAttribute("data-linktab");
      tabs.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === btn));
      termuxWrap.classList.toggle("hidden", t !== "termux");
      apkWrap.classList.toggle("hidden", t !== "apk");
      pcWrap.classList.toggle("hidden", t !== "pc");
      renderWrap.classList.toggle("hidden", t !== "render");
      if (t === "render") refreshScopedCloudCreds();
    });

    async function refreshScopedCloudCreds() {
      const box = document.getElementById("v5ScopedCredsList");
      if (!box) return;
      try {
        const r = await window.api("/api/cloud/credentials");
        /* filter render-only creds */
        const list = (r.credentials || []).filter((c) => {
          if (c.provider && c.provider !== "render") return false;
          if (/^gh-redrelay-cloud-runner/i.test(String(c.serviceName || ""))) return false;
          return true;
        });
        if (!list.length) { box.innerHTML = "No Render service credentials yet — create one above."; return; }
        box.innerHTML = list.map((c) =>
          '<div class="flex justify-between items-center gap-6" style="padding:6px 8px;border:1px solid var(--border);border-radius:8px;margin-bottom:5px;">' +
            '<span class="mono"><strong>' + window.esc(c.serviceName) + "</strong> " + window.esc(c.secretHint) + ' <span class="badge ' + (c.status === "rotating" ? "b-amber" : "b-green") + '">' + window.esc(c.status) + "</span>" + (c.allowedServiceId ? (" · " + window.esc(c.allowedServiceId)) : "") + "</span>" +
            '<div class="flex gap-6">' +
              '<button type="button" class="btn btn-ghost btn-xs" data-cc-rot="' + window.esc(c.credId) + '">2-Phase Rotate</button>' +
              '<button type="button" class="btn btn-danger btn-xs" data-cc-rev="' + window.esc(c.credId) + '">Revoke</button>' +
            "</div>" +
          "</div>"
        ).join("");
      } catch {}
    }

    renderWrap.addEventListener("click", async (e) => {
      const rot = e.target.closest("[data-cc-rot]");
      const rev = e.target.closest("[data-cc-rev]");
      if (rot) {
        try {
          const r = await window.api("/api/cloud/credentials/" + encodeURIComponent(rot.getAttribute("data-cc-rot")) + "/rotate", { method: "POST" });
          const out = document.getElementById("v5CloudKeyOut");
          out.textContent = r.envLine + "  (Old key stays valid until Render restarts with this new key)";
          out.classList.remove("hidden");
          await window.copyText(r.envLine);
          window.toast("2-phase rotation started & new key copied!", { type: "success" });
          refreshScopedCloudCreds();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      } else if (rev) {
        try {
          await window.api("/api/cloud/credentials/" + encodeURIComponent(rev.getAttribute("data-cc-rev")), { method: "DELETE" });
          window.toast("Cloud credential revoked!", { type: "warning" });
          refreshScopedCloudCreds();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      }
    });

    renderWrap.querySelector("#v5GenCloudKeyBtn").addEventListener("click", async () => {
      const btn = renderWrap.querySelector("#v5GenCloudKeyBtn");
      btn.disabled = true; btn.textContent = "Creating...";
      try {
        const serviceName = (document.getElementById("v5ScopedSvcName").value || "render-redis-node").trim();
        const allowedServiceId = (document.getElementById("v5ScopedSvcId").value || "").trim();
        const r = await window.api("/api/cloud/credentials", { method: "POST", body: { provider: "render", serviceName, allowedServiceId } });
        const out = document.getElementById("v5CloudKeyOut");
        out.textContent = r.envLine;
        out.classList.remove("hidden");
        await window.copyText(r.envLine);
        window.toast("Service-scoped REDRELAY_CLOUD_KEY created & copied!", { type: "success" });
        refreshScopedCloudCreds();
      } catch (err) {
        window.toast(err.message, { type: "error" });
      } finally {
        btn.disabled = false; btn.textContent = "Create Scoped Key";
      }
    });
  }

  const prevV5Topbar = window.renderTopbarAndViews;
  if (typeof prevV5Topbar === "function") {
    window.renderTopbarAndViews = function v5TopbarWithRender() {
      prevV5Topbar();
      renderRenderServerView();
      renderRuntimeAdaptiveView();
      const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
      if (isRenderNode(n)) {
        const et = document.getElementById("v5EdgeFlowTitle");
        const es = document.getElementById("v5EdgeFlowSub");
        if (et) et.textContent = n.nodeName + " (Render)";
        if (es) es.textContent = n.online ? "RENDER CLOUD · 5m Keep-Alive Active" : "Render Cloud — Offline / Waking";
      } else if (isGithubNode(n)) {
        const et = document.getElementById("v5EdgeFlowTitle");
        const es = document.getElementById("v5EdgeFlowSub");
        const wf = n.activeWorkflowRunId || (n.cloudMeta && n.cloudMeta.activeWorkflowRunId) || "";
        if (et) et.textContent = n.nodeName + (wf ? (" · " + wf) : "");
        if (es) es.textContent = n.online ? "GITHUB ACTIONS · Blue-Green Auto-Rotate" : "GitHub Cloud — Standby / Launching";
      }
    };
  }

  upgradeLinkGuideModal();

  // --------------------------------------------------------------------------
  // 18. AUTO-FAILOVER, HUB SNAPSHOT MIRROR & INSTANT DEVICE MIGRATION UI
  // --------------------------------------------------------------------------
  function ensureFailoverCard() {
    const devTab = document.getElementById("tab-devices");
    if (!devTab || document.getElementById("v5FailoverCard")) return;
    const card = document.createElement("div");
    card.id = "v5FailoverCard";
    card.className = "card mb-14";
    card.innerHTML =
      '<div class="card-title">' +
        '<span>Auto-Failover, Live Key Mirror &amp; Device Migration <span id="v5DurClassBadge" class="badge b-cyan">--</span> <span id="v5FailoverStateBadge" class="badge b-green">PRIMARY</span></span>' +
        '<div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-cyan btn-xs" id="v5SyncSnapBtn">Sync Keys to Hub</button>' +
          '<button type="button" class="btn btn-amber btn-xs hidden" id="v5FailbackBtn">Safe Failback</button>' +
        "</div>" +
      "</div>" +
      '<div class="muted mb-10" style="font-size:12.5px;" id="v5FailoverInfo">If this device goes offline, Hub automatically routes existing REDRELAY_URI &amp; jrt_ tokens and restores mirrored DB keys to an available online standby node.</div>' +
      '<div class="flex gap-8 wrap items-center mb-10">' +
        '<label class="flex items-center gap-6" style="font-size:12.5px;cursor:pointer;"><input type="checkbox" id="v5AutoFoChk" checked /> Auto-Failover</label>' +
        '<select id="v5StandbySelect" style="width:230px;"><option value="">Auto-pick healthiest online node</option></select>' +
        '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="v5PermMoveChk" /> Permanently move tokens</label>' +
        '<button type="button" class="btn btn-sm" id="v5MigrateNowBtn">Failover / Migrate Now</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" id="v5SaveFoCfgBtn">Save Rule</button>' +
      "</div>" +
      '<div class="mono muted" style="font-size:11.5px;" id="v5SnapSummary">Snapshots: checking...</div>';

    const gridEl = document.getElementById("devicesGrid");
    if (gridEl && gridEl.nextSibling) devTab.insertBefore(card, gridEl.nextSibling);
    else devTab.appendChild(card);

    enhanceSelect(card.querySelector("#v5StandbySelect"), { compact: true, icon: "devices", searchable: true, ariaLabel: "Standby Failover Node" });

    card.querySelector("#v5SyncSnapBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#v5SyncSnapBtn");
      btn.disabled = true; btn.textContent = "Syncing...";
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/sync-snapshot", { method: "POST" });
        const s = r.snapshot || {};
        window.toast("Mirrored " + (s.totalKeys || 0) + " keys across " + (s.dbsCaptured || 0) + " DB(s) (AES-256-GCM)!", { type: "success" });
        refreshFailoverPanel();
      } catch (e) { window.toast(e.message, { type: "error" }); }
      finally { btn.disabled = false; btn.textContent = "Sync Keys to Hub"; }
    });

    card.querySelector("#v5SaveFoCfgBtn").addEventListener("click", async () => {
      try {
        const sel = card.querySelector("#v5StandbySelect").value;
        await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/failover/config", {
          method: "POST",
          body: { enabled: card.querySelector("#v5AutoFoChk").checked, preferredBackupNodeIds: sel ? [sel] : [] }
        });
        window.toast("Auto-Failover policy saved!", { type: "success" });
        refreshFailoverPanel();
      } catch (e) { window.toast(e.message, { type: "error" }); }
    });

    card.querySelector("#v5MigrateNowBtn").addEventListener("click", () => {
      const targetId = card.querySelector("#v5StandbySelect").value || null;
      const perm = card.querySelector("#v5PermMoveChk").checked;
      window.askConfirm({
        title: perm ? "Permanently Move All DBs, Keys & Tokens?" : "Activate Instant Failover?",
        message: perm
          ? "Exports/restores all DB keys + DB names and permanently re-points all jrt_ tokens to the chosen standby node."
          : "Exports/restores all DB keys + DB names to the standby node and transparently routes existing REDRELAY_URI traffic with zero .env changes.",
        btnText: perm ? "Move Permanently" : "Switch Now",
        variant: "primary",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/failover/switch", {
              method: "POST",
              body: { targetNodeId: targetId, migrateTokensPermanently: perm, reason: "console_click" }
            });
            const m = r.migration || {};
            window.toast("Migrated to " + m.targetNodeName + " (" + m.dbsRestored + " DBs, " + m.keysRestored + " keys)!", { type: "success" });
            if (typeof window.loadNodes === "function") await window.loadNodes(window.state.activeNodeId);
            refreshFailoverPanel();
          } catch (e) { window.toast(e.message, { type: "error" }); }
        }
      });
    });

    card.querySelector("#v5FailbackBtn").addEventListener("click", () => {
      window.askConfirm({
        title: "Safe Failback to Primary Device?",
        message: "Hub will first sync fresh keys from the standby node back into your primary device before switching traffic back (zero split-brain).",
        btnText: "Sync & Failback",
        variant: "primary",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/failover/failback", {
              method: "POST",
              body: { syncBackData: true }
            });
            const f = r.failback || {};
            window.toast("Failback complete! Synced " + (f.syncedKeys || 0) + " keys back to " + f.primaryNodeName, { type: "success" });
            if (typeof window.loadNodes === "function") await window.loadNodes(window.state.activeNodeId);
            refreshFailoverPanel();
          } catch (e) { window.toast(e.message, { type: "error" }); }
        }
      });
    });
  }

  async function refreshFailoverPanel() {
    ensureFailoverCard();
    if (!window.state || !window.state.activeNodeId) return;
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/failover");
      const dur = r.durabilityClass || "persistent_disk";
      const durBadge = document.getElementById("v5DurClassBadge");
      if (durBadge) {
        durBadge.textContent = dur.toUpperCase().replace(/_/g, " ");
        durBadge.className = "badge " + (dur === "ephemeral" ? "b-amber" : "b-green");
      }
      const fo = r.failover || {};
      const route = r.activeRoute;
      const stBadge = document.getElementById("v5FailoverStateBadge");
      const fbBtn = document.getElementById("v5FailbackBtn");
      if (stBadge) {
        if (route && route.targetNodeId) {
          stBadge.textContent = "FAILOVER -> " + route.targetNodeId;
          stBadge.className = "badge b-amber";
          if (fbBtn) fbBtn.classList.remove("hidden");
        } else {
          stBadge.textContent = fo.enabled ? "AUTO-FAILOVER READY" : "MANUAL ONLY";
          stBadge.className = "badge " + (fo.enabled ? "b-green" : "b-purple");
          if (fbBtn) fbBtn.classList.add("hidden");
        }
      }
      const chk = document.getElementById("v5AutoFoChk");
      if (chk) chk.checked = Boolean(fo.enabled);

      const sel = document.getElementById("v5StandbySelect");
      if (sel) {
        const prev = sel.value || (fo.preferredBackupNodeIds && fo.preferredBackupNodeIds[0]) || "";
        sel.innerHTML = '<option value="">Auto-pick healthiest online node</option>' +
          (r.standbys || []).map((s) =>
            '<option value="' + window.esc(s.nodeId) + '">' + (s.online ? "● " : "○ ") + window.esc(s.nodeName) + " (" + window.esc(s.runtimeType) + ")</option>"
          ).join("");
        if (prev) sel.value = prev;
        syncAllCustomSelects();
      }

      const snaps = r.snapshots || [];
      const totalKeys = snaps.reduce((a, b) => a + (b.keyCount || 0), 0);
      const sumEl = document.getElementById("v5SnapSummary");
      if (sumEl) {
        sumEl.textContent = snaps.length
          ? ("Encrypted Hub Mirror: " + snaps.length + " DB(s), " + totalKeys + " keys · Last sync: " + (fo.lastSnapshotAt ? new Date(fo.lastSnapshotAt).toLocaleString() : "ready"))
          : "No encrypted Hub snapshot yet — click 'Sync Keys to Hub' so failover can restore your keys immediately.";
      }
    } catch {}
  }

  // --------------------------------------------------------------------------
  // 19. GITHUB CLOUD ORCHESTRATOR + BRIDGE MONGODB + EMERGENCY BACKUP UI
  // --------------------------------------------------------------------------
  function ensureGithubControlCard() {
    const ghMount = document.getElementById("ghSettingsMount") || document.getElementById("tab-devices");
    if (!ghMount || document.getElementById("v5GithubControlCard")) return;

    const card = document.createElement("div");
    card.id = "v5GithubControlCard";
    card.className = "card v5-gh-card mb-14";
    card.innerHTML =
      '<div class="card-title">' +
        '<span>GitHub Actions Cloud Orchestrator &amp; Zero-Error Bridge <span id="v5GhConnBadge" class="badge b-amber">NOT CONNECTED</span></span>' +
        '<div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-sm hidden" id="v5GhLaunchBtn">Launch GitHub Redis</button>' +
          '<button type="button" class="btn btn-cyan btn-xs hidden" id="v5GhRotateBtn">Blue-Green Rotate</button>' +
          '<button type="button" class="btn btn-danger btn-xs hidden" id="v5GhDiscBtn">Disconnect</button>' +
        "</div>" +
      "</div>" +
      '<div class="v5-gh-warn"><strong>Important Safety Note:</strong> Connect a <strong>NEW / dedicated GitHub account only</strong> (never your main personal/work GitHub account). Automated cloud runners on free accounts are experimental and could trigger GitHub restrictions or shadow-bans.</div>' +
      '<div id="v5GhConnectBox">' +
        '<div class="flex gap-8 wrap items-center mb-10">' +
          '<button type="button" class="btn btn-sm" id="v5GhOauthBtn">Connect GitHub (OAuth)</button>' +
          '<span class="muted" style="font-size:12px;">or paste a PAT (<code>repo</code> + <code>workflow</code> scope):</span>' +
        "</div>" +
        '<div class="flex gap-8 wrap mb-10">' +
          '<input id="v5GhPatInput" type="password" placeholder="ghp_xxxxxxxxxxxx (Optional PAT fallback)" style="flex:1;min-width:220px;" />' +
          '<button type="button" class="btn btn-ghost btn-sm" id="v5GhPatBtn">Connect with PAT</button>' +
        "</div>" +
        '<div class="mono muted" style="font-size:11px;" id="v5GhCallbackHint">OAuth Callback URL: --</div>' +
      "</div>" +
      '<div id="v5GhSettingsBox" class="hidden">' +
        '<div class="grid grid-2" style="gap:10px;margin-bottom:10px;">' +
          '<div class="field" style="margin-bottom:0;"><label>Runner Private Repo Name</label><input id="v5GhRepoIn" placeholder="redrelay-cloud-runner" /></div>' +
          '<div class="field" style="margin-bottom:0;"><label>Random Rotation Window (Min – Max mins)</label><div class="flex gap-6"><input id="v5GhMinIn" type="number" min="15" max="300" value="45" /><input id="v5GhMaxIn" type="number" min="30" max="340" value="240" /></div></div>' +
        "</div>" +
        '<div class="field" style="margin-bottom:10px;">' +
          '<label>Separate Bridge MongoDB URI (Holds live reads/writes/deletes during changeover gap) <span id="v5GhBridgeHint" class="mono muted"></span></label>' +
          '<input id="v5GhBridgeUriIn" type="password" placeholder="mongodb+srv://user:pass@cluster.mongodb.net/redrelay_bridge (leave blank to keep saved)" />' +
        "</div>" +
        '<div class="flex gap-12 wrap items-center mb-10">' +
          '<label class="flex items-center gap-6" style="font-size:12.5px;cursor:pointer;"><input type="checkbox" id="v5GhAutoRotChk" checked /> Auto Blue-Green Rotation (Random Time + Varied CI Commit)</label>' +
          '<label class="flex items-center gap-6" style="font-size:12.5px;cursor:pointer;"><input type="checkbox" id="v5GhBridgeChk" /> Enable Zero-Error Bridge MongoDB</label>' +
          '<label class="flex items-center gap-6" style="font-size:12.5px;cursor:pointer;"><input type="checkbox" id="v5GhBackupChk" /> Use GitHub as Emergency Backup (when Termux/Render dies)</label>' +
        "</div>" +
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<span class="mono muted" style="font-size:11.5px;" id="v5GhRunMeta">Ready to launch</span>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="v5GhSaveBtn">Save GitHub &amp; Bridge Settings</button>' +
        "</div>" +
      "</div>";

    ghMount.appendChild(card);

    card.querySelector("#v5GhOauthBtn").addEventListener("click", async () => {
      if (typeof window.openGithubConnectDisclaimerModal === "function") {
        return window.openGithubConnectDisclaimerModal();
      }
      try {
        const r = await window.api("/api/github/oauth/start?disclaimerAccepted=1");
        if (r.authorizeUrl) location.assign(r.authorizeUrl);
      } catch (e) { window.toast(e.message, { type: "error", duration: 5000 }); }
    });

    card.querySelector("#v5GhPatBtn").addEventListener("click", async () => {
      const tok = card.querySelector("#v5GhPatInput").value.trim();
      if (!tok) return window.toast("Paste your GitHub Personal Access Token first", { type: "warning" });
      try {
        const r = await window.api("/api/github/connect-pat", { method: "POST", body: { token: tok } });
        card.querySelector("#v5GhPatInput").value = "";
        window.toast("Connected GitHub @" + r.username + "!", { type: "success" });
        refreshGithubControlCard();
      } catch (e) { window.toast(e.message, { type: "error" }); }
    });

    card.querySelector("#v5GhDiscBtn").addEventListener("click", () => {
      window.askConfirm({
        title: "Disconnect GitHub Account?",
        message: "Removes the encrypted GitHub OAuth/PAT token from Central Hub and disables emergency GitHub backup.",
        btnText: "Disconnect",
        onConfirm: async () => {
          try { await window.api("/api/github/disconnect", { method: "POST" }); window.toast("GitHub disconnected", { type: "warning" }); refreshGithubControlCard(); }
          catch (e) { window.toast(e.message, { type: "error" }); }
        }
      });
    });

    card.querySelector("#v5GhSaveBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#v5GhSaveBtn");
      btn.disabled = true; btn.textContent = "Verifying & Saving...";
      try {
        await window.api("/api/github/settings", {
          method: "POST",
          body: {
            repoName: card.querySelector("#v5GhRepoIn").value.trim(),
            minRuntimeMin: Number(card.querySelector("#v5GhMinIn").value || 45),
            maxRuntimeMin: Number(card.querySelector("#v5GhMaxIn").value || 240),
            autoRotate: card.querySelector("#v5GhAutoRotChk").checked,
            bridgeEnabled: card.querySelector("#v5GhBridgeChk").checked,
            useAsBackup: card.querySelector("#v5GhBackupChk").checked,
            bridgeMongoUri: card.querySelector("#v5GhBridgeUriIn").value.trim()
          }
        });
        card.querySelector("#v5GhBridgeUriIn").value = "";
        window.toast("GitHub & Bridge MongoDB settings saved!", { type: "success" });
        refreshGithubControlCard();
      } catch (e) { window.toast(e.message, { type: "error" }); }
      finally { btn.disabled = false; btn.textContent = "Save GitHub & Bridge Settings"; }
    });

    card.querySelector("#v5GhLaunchBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#v5GhLaunchBtn");
      btn.disabled = true; btn.textContent = "Launching...";
      try {
        const r = await window.api("/api/github/launch", { method: "POST", body: {} });
        window.toast("Dispatched " + r.repo + " (slot " + r.slotId + ", " + r.runtimeMin + "m)! Connects in ~20s.", { type: "success", duration: 5000 });
        refreshGithubControlCard();
      } catch (e) { window.toast(e.message, { type: "error", duration: 5000 }); }
      finally { btn.disabled = false; btn.textContent = "Launch GitHub Redis"; }
    });

    card.querySelector("#v5GhRotateBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#v5GhRotateBtn");
      btn.disabled = true; btn.textContent = "Rotating...";
      try {
        const r = await window.api("/api/github/rotate", { method: "POST", body: { nodeId: window.state ? window.state.activeNodeId : "" } });
        window.toast("Blue-Green replacement started (" + r.profile + ", " + r.runtimeMin + "m)!", { type: "success", duration: 5000 });
        refreshGithubControlCard();
      } catch (e) { window.toast(e.message, { type: "error" }); }
      finally { btn.disabled = false; btn.textContent = "Blue-Green Rotate"; }
    });
  }

  async function refreshGithubControlCard() {
    ensureGithubControlCard();
    try {
      const r = await window.api("/api/github/status");
      const g = r.github || {};
      const badge = document.getElementById("v5GhConnBadge");
      if (badge) {
        badge.textContent = g.connected ? ("@" + g.username + " (" + (g.authMethod || "oauth").toUpperCase() + ")") : "NOT CONNECTED";
        badge.className = "badge " + (g.connected ? "b-green" : "b-amber");
      }
      const cbHint = document.getElementById("v5GhCallbackHint");
      if (cbHint) cbHint.textContent = "OAuth Callback URL: " + (r.callbackUrl || "") + (r.oauthConfigured ? " (OAuth Ready)" : " (Set GITHUB_CLIENT_ID & SECRET on Hub, or use PAT)");

      ["v5GhLaunchBtn", "v5GhRotateBtn", "v5GhDiscBtn", "v5GhSettingsBox"].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.classList.toggle("hidden", !g.connected);
      });
      const cBox = document.getElementById("v5GhConnectBox");
      if (cBox) cBox.classList.toggle("hidden", Boolean(g.connected));

      if (g.connected) {
        document.getElementById("v5GhRepoIn").value = g.repoName || "redrelay-cloud-runner";
        document.getElementById("v5GhMinIn").value = g.minRuntimeMin || 45;
        document.getElementById("v5GhMaxIn").value = g.maxRuntimeMin || 240;
        document.getElementById("v5GhAutoRotChk").checked = g.autoRotate !== false;
        document.getElementById("v5GhBridgeChk").checked = Boolean(g.bridgeEnabled);
        document.getElementById("v5GhBackupChk").checked = Boolean(g.useAsBackup);
        document.getElementById("v5GhBridgeHint").textContent = g.hasBridgeMongoUri ? ("Saved: " + g.bridgeMongoHint) : "Not configured";
        document.getElementById("v5GhRunMeta").textContent = "Repo: " + g.repoOwner + "/" + g.repoName + " · Slot: " + g.activeSlot + " · Rotations: " + (g.rotationCount || 0) + (g.lastLaunchedAt ? (" · Last: " + new Date(g.lastLaunchedAt).toLocaleTimeString()) : "");
      }
    } catch {}
  }

  try {
    const qp = new URLSearchParams(location.search);
    if (qp.get("gh") === "connected") setTimeout(() => window.toast("GitHub account connected cleanly!", { type: "success" }), 800);
    if (qp.get("gh_err")) setTimeout(() => window.toast("GitHub OAuth error: " + qp.get("gh_err"), { type: "error" }), 800);
  } catch {}

  const origDevGridFinal = window.renderDevicesGrid;
  if (typeof origDevGridFinal === "function") {
    window.renderDevicesGrid = function v5DevicesUnified() {
      origDevGridFinal();
      refreshFailoverPanel();
      refreshGithubControlCard();
    };
  }


  // --------------------------------------------------------------------------
  // 20. DEDICATED GITHUB WORKFLOWS TAB CONTROLLER (ACTIVE/CLOSED RUNS + DATA BROWSER)
  // --------------------------------------------------------------------------
  let ghWorkflowRunsCache = [];
  let ghWorkflowFilter = "all";
  let ghCanonicalNodeId = null;
  let ghQuickKeysCache = [];
  let ghLastSelectedKey = null;

  function fmtDur(sec) {
    const s = Math.max(0, Number(sec || 0));
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60), remS = s % 60;
    if (m < 60) return m + "m " + remS + "s";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  }

  function renderGhWorkflowRunsTable() {
    const tb = document.getElementById("ghWfHistoryBody");
    if (!tb) return;
    let list = ghWorkflowRunsCache.slice();
    if (ghWorkflowFilter === "active") list = list.filter((r) => r.status === "active" || r.status === "rotating" || r.status === "dispatching");
    else if (ghWorkflowFilter === "closed") list = list.filter((r) => r.status === "retired" || r.status === "ended");
    else if (ghWorkflowFilter === "failed") list = list.filter((r) => r.status === "failed");

    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="9" class="muted">No workflow runs match this filter.</td></tr>';
      return;
    }

    tb.innerHTML = list.map((r) => {
      const bCls = r.status === "active" ? "b-green" : (r.status === "rotating" || r.status === "dispatching") ? "b-cyan" : r.status === "failed" ? "b-red" : "b-purple";
      const startStr = r.startedAt ? new Date(r.startedAt).toLocaleString() : "--";
      const endStr = r.endedAt ? new Date(r.endedAt).toLocaleString() : (r.status === "active" ? "Running..." : "--");
      const linkHtml = r.runUrl
        ? ('<a href="' + window.esc(r.runUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">Actions</a>')
        : '<span class="muted">--</span>';
      return "<tr>" +
        '<td class="mono"><strong>' + window.esc(r.workflowRunId) + '</strong>' + (r.githubRunId ? ('<div class="muted text-xs">#' + window.esc(r.githubRunId) + "</div>") : "") + "</td>" +
        '<td><span class="badge ' + bCls + '">' + window.esc(String(r.status || "").toUpperCase()) + "</span></td>" +
        '<td class="mono">Slot ' + window.esc(String(r.slotId || "a").toUpperCase()) + (r.profile ? (" · " + window.esc(r.profile)) : "") + "</td>" +
        '<td class="mono" style="white-space:nowrap;">' + window.esc(startStr) + "</td>" +
        '<td class="mono" style="white-space:nowrap;">' + window.esc(endStr) + "</td>" +
        '<td class="mono">' + fmtDur(r.durationSec) + "</td>" +
        '<td class="mono">' + Number(r.lastKeysCount || r.keysSyncedIn || 0) + "</td>" +
        '<td class="muted text-xs">' + window.esc(r.reason || "manual") + "</td>" +
        "<td>" + linkHtml + "</td>" +
      "</tr>";
    }).join("");
  }

  async function scanGhQuickData() {
    const tb = document.getElementById("ghDataKeysBody");
    if (!tb) return;
    if (!ghCanonicalNodeId) {
      tb.innerHTML = '<tr><td colspan="4" class="muted">No GitHub Cloud node ready yet — launch a workflow first.</td></tr>';
      return;
    }
    const dbSel = document.getElementById("ghDataDbSel");
    const patIn = document.getElementById("ghDataPatternIn");
    const db = Number((dbSel && dbSel.value) || 0);
    const pattern = (patIn && patIn.value.trim()) || "*";
    tb.innerHTML = '<tr><td colspan="4" class="muted">Scanning live GitHub Cloud DB ' + db + "...</td></tr>";
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(ghCanonicalNodeId) + "/admin", {
        method: "POST",
        body: { op: "keys_scan", payload: { db, pattern, cursor: "0", type: "all" } }
      });
      const items = (r.data && r.data.items) || [];
      ghQuickKeysCache = items;
      if (!items.length) {
        tb.innerHTML = '<tr><td colspan="4" class="muted">No keys found in DB ' + db + ' for pattern "' + window.esc(pattern) + '".</td></tr>';
        return;
      }
      tb.innerHTML = items.map((k, idx) =>
        '<tr>' +
          '<td class="mono" style="color:var(--cyan);cursor:pointer;word-break:break-all;" data-gh-key-idx="' + idx + '">' + window.esc(k.key) + "</td>" +
          '<td><span class="badge b-purple">' + window.esc(k.type) + "</span></td>" +
          '<td class="mono">' + (k.ttl < 0 ? "∞" : k.ttl + "s") + "</td>" +
          '<td class="mono muted">' + window.fmtBytes(k.memBytes) + "</td>" +
        "</tr>"
      ).join("");
    } catch (err) {
      tb.innerHTML = '<tr><td colspan="4" class="muted">Unable to scan GitHub Cloud: ' + window.esc(err.message) + "</td></tr>";
    }
  }

  async function previewGhQuickKey(idx) {
    const item = ghQuickKeysCache[idx];
    if (!item || !ghCanonicalNodeId) return;
    const db = Number((document.getElementById("ghDataDbSel") && document.getElementById("ghDataDbSel").value) || 0);
    const nameEl = document.getElementById("ghPreviewKeyName");
    const valEl = document.getElementById("ghPreviewValBox");
    const editBtn = document.getElementById("ghEditInBrowserBtn");
    ghLastSelectedKey = { db, key: item.key };
    if (nameEl) nameEl.textContent = "DB " + db + " · " + item.key + " (" + item.type + ")";
    if (valEl) valEl.textContent = "Loading value...";
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(ghCanonicalNodeId) + "/admin", {
        method: "POST",
        body: { op: "key_get", payload: { db, key: item.key } }
      });
      const d = r.data || {};
      let txt = d.value ?? "";
      if (d.type === "string") {
        try { txt = JSON.stringify(JSON.parse(txt), null, 2); } catch {}
      } else {
        txt = JSON.stringify(txt, null, 2);
      }
      if (valEl) valEl.textContent = String(txt);
      if (editBtn) editBtn.classList.remove("hidden");
    } catch (err) {
      if (valEl) valEl.textContent = "Error: " + err.message;
    }
  }

  window.loadGithubWorkflowsTab = async function v5LoadGithubWorkflowsTab(forceRefresh) {
    ensureGithubControlCard();
    refreshGithubControlCard();
    try {
      const r = await window.api("/api/github/workflows" + (forceRefresh ? "?refresh=1" : ""));
      const cn = r.canonicalNode;
      const act = r.activeRun;
      ghCanonicalNodeId = cn ? cn.nodeId : null;
      ghWorkflowRunsCache = r.runs || [];

      const navBadge = document.getElementById("navGhActiveBadge");
      if (navBadge) {
        const ac = (r.stats && r.stats.activeCount) || 0;
        navBadge.textContent = ac ? "LIVE" : "0";
        navBadge.style.background = ac ? "var(--green)" : "var(--red)";
        navBadge.classList.toggle("hidden", ac === 0);
      }

      const stB = document.getElementById("ghWfStatusBadge");
      if (stB) {
        stB.textContent = (cn && cn.online) ? (act && act.status === "rotating" ? "ROTATING" : "LIVE") : "OFFLINE";
        stB.className = "badge " + ((cn && cn.online) ? "b-green" : "b-amber");
      }
      const idEl = document.getElementById("ghWfActiveId");
      if (idEl) idEl.textContent = (act && act.workflowRunId) || (cn && cn.activeWorkflowRunId) || "No Active Run";
      const slEl = document.getElementById("ghWfSlotSub");
      if (slEl) slEl.textContent = act ? ("Slot " + String(act.slotId || "a").toUpperCase() + (act.profile ? (" · " + act.profile) : "") + (act.githubRunId ? (" · GH #" + act.githubRunId) : "")) : "Launch a workflow to start";
      const stEl = document.getElementById("ghWfStartedVal");
      if (stEl) stEl.textContent = act && act.startedAt ? new Date(act.startedAt).toLocaleTimeString() : "--";
      const endEl = document.getElementById("ghWfEndsSub");
      if (endEl) endEl.textContent = act && act.plannedEndsAt ? ("Planned End: " + new Date(act.plannedEndsAt).toLocaleTimeString()) : "Planned End: --";
      const kEl = document.getElementById("ghWfKeysVal");
      if (kEl) kEl.textContent = Number((cn && cn.totalKeys) || 0).toLocaleString();
      const mEl = document.getElementById("ghWfMemSub");
      if (mEl) mEl.textContent = "Mem: " + ((cn && cn.usedMemoryHuman) || "--") + " | Bridge: " + ((cn && cn.bridge && cn.bridge.active) ? "ACTIVE" : "Standby");
      const cEl = document.getElementById("ghWfCountsVal");
      if (cEl) cEl.textContent = ((r.stats && r.stats.totalRuns) || 0) + " runs (" + ((r.stats && r.stats.closedCount) || 0) + " closed)";
      const rEl = document.getElementById("ghWfRoutedSub");
      const routed = r.routedNodes || [];
      if (rEl) rEl.textContent = routed.length ? ("Serving Failover: " + routed.map((x) => x.nodeName).join(", ")) : "Routed Devices: Direct";

      renderGhWorkflowRunsTable();
      if (cn && cn.online && !ghQuickKeysCache.length) scanGhQuickData();
    } catch (err) {
      const tb = document.getElementById("ghWfHistoryBody");
      if (tb) tb.innerHTML = '<tr><td colspan="9" class="muted">Failed to load GitHub workflows: ' + window.esc(err.message) + "</td></tr>";
    }
  };

  function bindGithubWorkflowsTabEvents() {
    const chips = document.getElementById("ghWfFilterChips");
    if (chips) {
      chips.addEventListener("click", (e) => {
        const b = e.target.closest("[data-ghwf]");
        if (!b) return;
        chips.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === b));
        ghWorkflowFilter = b.getAttribute("data-ghwf");
        renderGhWorkflowRunsTable();
      });
    }
    const scanBtn = document.getElementById("ghDataScanBtn");
    if (scanBtn) scanBtn.addEventListener("click", scanGhQuickData);
    const patIn = document.getElementById("ghDataPatternIn");
    if (patIn) patIn.addEventListener("keydown", (e) => { if (e.key === "Enter") scanGhQuickData(); });
    const dbSel = document.getElementById("ghDataDbSel");
    if (dbSel) dbSel.addEventListener("change", scanGhQuickData);

    const kBody = document.getElementById("ghDataKeysBody");
    if (kBody) {
      kBody.addEventListener("click", (e) => {
        const cell = e.target.closest("[data-gh-key-idx]");
        if (cell) previewGhQuickKey(Number(cell.getAttribute("data-gh-key-idx")));
      });
    }
    const editBtn = document.getElementById("ghEditInBrowserBtn");
    if (editBtn) {
      editBtn.addEventListener("click", () => {
        if (ghCanonicalNodeId && typeof window.selectActiveNode === "function") window.selectActiveNode(ghCanonicalNodeId);
        if (ghLastSelectedKey && document.getElementById("browserDb")) {
          document.getElementById("browserDb").value = String(ghLastSelectedKey.db);
        }
        navigateToTab("browser", null, true);
      });
    }

    const bindClick = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener("click", fn); };
    bindClick("ghTabRefreshBtn", () => window.loadGithubWorkflowsTab(true));
    bindClick("ghTabLaunchBtn", () => { const b = document.getElementById("v5GhLaunchBtn"); if (b) b.click(); });
    bindClick("ghTabRotateBtn", () => { const b = document.getElementById("v5GhRotateBtn"); if (b) b.click(); });
    bindClick("ghTabSyncKeysBtn", async () => {
      if (!ghCanonicalNodeId) return window.toast("No active GitHub Cloud node", { type: "warning" });
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(ghCanonicalNodeId) + "/sync-snapshot", { method: "POST" });
        const s = r.snapshot || {};
        window.toast("Mirrored " + (s.totalKeys || 0) + " keys across " + (s.dbsCaptured || 0) + " DB(s)!", { type: "success" });
      } catch (e) { window.toast(e.message, { type: "error" }); }
    });
    bindClick("ghTabOpenBrowserBtn", () => {
      if (ghCanonicalNodeId && typeof window.selectActiveNode === "function") window.selectActiveNode(ghCanonicalNodeId);
      navigateToTab("browser", null, true);
    });
    bindClick("ghTabOpenCliBtn", () => {
      if (ghCanonicalNodeId && typeof window.selectActiveNode === "function") window.selectActiveNode(ghCanonicalNodeId);
      navigateToTab("cli", null, true);
    });
  }

  bindGithubWorkflowsTabEvents();

  // Expose custom select helpers for dynamic tabs (GitHub / Render / Settings)
  window.enhanceAllPageSelects = enhanceAllPageSelects;
  window.syncAllCustomSelects = syncAllCustomSelects;

  // Upgrade native selects and boot sync
  enhanceAllPageSelects();
  window.addEventListener("resize", positionActiveNavBar, { passive: true });

  setTimeout(() => {
    syncNavAndHeader((window.state && window.state.tab) || "overview", initParams.get("section") || null);
    refreshNotificationCenter();
    renderRenderServerView();
    refreshFailoverPanel();
    refreshGithubControlCard();
    enhanceAllPageSelects();
    syncAllCustomSelects();
  }, 450);
})();


