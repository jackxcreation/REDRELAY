(function () {
  "use strict";

  const ICONS = {
    all: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    appearance: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2"/></svg>',
    redis: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
    backup: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/></svg>',
    privacy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    fleet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2" width="14" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
    account: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>'
  };

  const CATEGORIES = [
    { id: "all", label: "All Controls", sub: "Full Command Center", icon: "all" },
    { id: "appearance", label: "Appearance & FX", sub: "Glass, Accent, Motion", icon: "appearance" },
    { id: "redis", label: "Redis & Audit", sub: "Memory, AOF, Pipeline", icon: "redis" },
    { id: "power", label: "Thermal & Power", sub: "Cutoffs & Intervals", icon: "power" },
    { id: "backup", label: "Backups & S3 DR", sub: "AES-GCM & Offsite", icon: "backup" },
    { id: "privacy", label: "Privacy & GPS", sub: "Telemetry Gates", icon: "privacy" },
    { id: "fleet", label: "Node, Fleet & Alerts", sub: "Password, Tags, Rules", icon: "fleet" },
    { id: "account", label: "Account & Danger", sub: "Login, Sessions, Revoke", icon: "account" }
  ];

  let activeCat = "all";
  let liveNodeSettings = null;
  let userPrefs = {
    defaultConsistency: "strong",
    theme: document.documentElement.getAttribute("data-theme") || "dark",
    accent: document.documentElement.getAttribute("data-accent") || "coral",
    glassFx: document.documentElement.getAttribute("data-glass-fx") || "full",
    cardTilt: document.documentElement.getAttribute("data-glass-tilt") !== "off",
    pointerSpotlight: document.documentElement.getAttribute("data-glass-spot") !== "off",
    buttonRipple: document.documentElement.getAttribute("data-glass-ripple") !== "off",
    tabAnimations: document.documentElement.getAttribute("data-glass-stagger") !== "off",
    compactDensity: document.documentElement.getAttribute("data-density") === "compact",
    autoStreamSse: true,
    showOnboarding: true
  };
  let mounted = false;

  function switchToggleHtml(id, title, desc, checked, badgeText, badgeCls, searchKeys) {
    return '<div class="rr-toggle-row" data-set-search="' + window.esc((title + " " + desc + " " + (searchKeys || "")).toLowerCase()) + '">' +
      '<div class="rr-toggle-info">' +
        '<div class="rr-toggle-title"><span>' + window.esc(title) + "</span>" +
          (badgeText ? ('<span class="badge ' + (badgeCls || "b-cyan") + '">' + window.esc(badgeText) + "</span>") : "") +
        "</div>" +
        '<div class="rr-toggle-desc">' + window.esc(desc) + "</div>" +
      "</div>" +
      '<label class="rr-switch" aria-label="' + window.esc(title) + '">' +
        '<input type="checkbox" id="' + id + '"' + (checked ? " checked" : "") + " />" +
        '<span class="rr-switch-track"></span>' +
      "</label>" +
    "</div>";
  }

  function sliderHtml(id, label, desc, min, max, step, val, unit, searchKeys) {
    return '<div class="rr-slider-card" data-set-search="' + window.esc((label + " " + desc + " " + (searchKeys || "")).toLowerCase()) + '">' +
      '<div class="rr-slider-head">' +
        '<div><strong style="font-size:13px;color:var(--text);">' + window.esc(label) + '</strong><div class="muted text-xs">' + window.esc(desc) + "</div></div>" +
        '<span class="rr-slider-val" id="' + id + 'Val">' + window.esc(String(val) + unit) + "</span>" +
      "</div>" +
      '<input type="range" class="rr-range" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val + '" data-unit="' + window.esc(unit) + '" />' +
    "</div>";
  }

  function upgradePrivacyCardSwitches() {
    const privCard = document.getElementById("setSecPrivacy");
    if (!privCard || privCard.dataset.rrUpgraded === "1") return;
    privCard.dataset.rrUpgraded = "1";

    const items = [
      { id: "privDeviceInfo", title: "Device Hardware Specs", desc: "Share model name, Android/OS version, SoC, CPU cores & total RAM with Central Hub.", badge: "SPECS" },
      { id: "privBattery", title: "Battery & Thermal Telemetry", desc: "Stream battery percentage, charging state & battery temperature for thermal guard.", badge: "POWER" },
      { id: "privNetwork", title: "Carrier & Live Network Speed", desc: "Report 5G/Wi-Fi transport, operator name, download/upload speed & daily usage.", badge: "NET" },
      { id: "privNetDetails", title: "Wi-Fi SSID & IP Address", desc: "Include local Wi-Fi network name and IP details (off by default for privacy).", badge: "OPT-IN", cls: "b-amber" },
      { id: "privGps", title: "Live GPS Location Tracking", desc: "Opt-in GPS coordinates via Termux:API. Turning OFF immediately wipes stored Hub GPS.", badge: "OPT-IN", cls: "b-purple" }
    ];

    const listWrap = document.createElement("div");
    listWrap.className = "rr-toggle-list mb-14";

    items.forEach((it) => {
      const origChk = document.getElementById(it.id);
      if (!origChk) return;
      const origLabel = origChk.closest("label");
      const row = document.createElement("div");
      row.className = "rr-toggle-row";
      row.setAttribute("data-set-search", (it.title + " " + it.desc + " privacy telemetry " + it.id).toLowerCase());
      row.innerHTML =
        '<div class="rr-toggle-info">' +
          '<div class="rr-toggle-title"><span>' + window.esc(it.title) + '</span><span class="badge ' + (it.cls || "b-cyan") + '">' + it.badge + "</span></div>" +
          '<div class="rr-toggle-desc">' + window.esc(it.desc) + "</div>" +
        "</div>";
      const sw = document.createElement("label");
      sw.className = "rr-switch";
      sw.setAttribute("aria-label", it.title);
      const track = document.createElement("span");
      track.className = "rr-switch-track";
      sw.appendChild(origChk);
      sw.appendChild(track);
      row.appendChild(sw);
      listWrap.appendChild(row);
      if (origLabel) origLabel.remove();
    });

    const oldFlex = privCard.querySelector(".flex.gap-12");
    if (oldFlex) oldFlex.replaceWith(listWrap);
  }

  function mountSettingsCommandCenter() {
    const tabSet = document.getElementById("tab-settings");
    if (!tabSet || mounted) return;
    mounted = true;

    const oldTabs = document.getElementById("v5SettingsTabs");
    if (oldTabs) oldTabs.classList.add("rr-replaced");

    // Preserve all existing legacy cards so every single original DOM ID & event listener keeps working!
    const setSecRedis = document.getElementById("setSecRedis");
    const legacyMasterCard = setSecRedis ? setSecRedis.nextElementSibling : null;
    const setSecPrivacy = document.getElementById("setSecPrivacy");
    const setSecAccount = document.getElementById("setSecAccount");
    const setSecSessions = document.getElementById("setSecSessions");
    const oldGridTop = setSecRedis ? setSecRedis.parentElement : null;
    const oldGridBot = setSecAccount ? setSecAccount.parentElement : null;

    upgradePrivacyCardSwitches();

    // Inject memory quick presets inside #setSecRedis
    const maxMemIn = document.getElementById("setMaxMem");
    if (maxMemIn && !document.getElementById("rrMemPresets")) {
      const prow = document.createElement("div");
      prow.id = "rrMemPresets";
      prow.className = "rr-preset-row";
      prow.innerHTML = ["128mb", "256mb", "384mb", "512mb", "1gb", "2gb"]
        .map((v) => '<button type="button" class="rr-preset-chip" data-mem-preset="' + v + '">' + v + "</button>")
        .join("");
      maxMemIn.parentElement.appendChild(prow);
    }

    // Build Executive Settings Shell
    const hero = document.createElement("div");
    hero.className = "rr-set-hero";
    hero.innerHTML =
      '<div>' +
        '<div class="flex items-center gap-8 wrap">' +
          '<span class="badge b-brand">SETTINGS COMMAND CENTER</span>' +
          '<span class="badge b-cyan" id="rrSetSyncBadge">READY</span>' +
        "</div>" +
        '<div class="rr-set-hero-title">Complete Node, Engine, Glass UI &amp; Security Controls</div>' +
        '<div class="rr-set-hero-sub">Every toggle, slider &amp; policy syncs live with your MongoDB Cloud Account and Active Edge Redis Node.</div>' +
      "</div>" +
      '<div class="flex items-center gap-8 wrap" style="flex:1;justify-content:flex-end;">' +
        '<div class="rr-set-search-wrap">' + ICONS.search + '<input id="rrSetSearchIn" placeholder="Search any setting (AOF, S3, thermal, accent, GPS)..." autocomplete="off" /></div>' +
        '<button type="button" class="btn btn-ghost btn-sm" id="rrSetReloadBtn">↻ Sync Node</button>' +
        '<button type="button" class="btn btn-cyan btn-sm" id="rrSetExportBtn">Export JSON</button>' +
      "</div>";

    const shell = document.createElement("div");
    shell.className = "rr-set-shell";

    const rail = document.createElement("nav");
    rail.className = "rr-set-rail";
    rail.setAttribute("aria-label", "Settings Categories");
    rail.innerHTML = CATEGORIES.map((c) =>
      '<button type="button" class="rr-set-nav-btn' + (c.id === activeCat ? " active" : "") + '" data-rr-setcat="' + c.id + '">' +
        '<span class="rr-set-nav-ic">' + (ICONS[c.icon] || ICONS.all) + "</span>" +
        '<span class="rr-set-nav-txt">' + window.esc(c.label) + "<small>" + window.esc(c.sub) + "</small></span>" +
      "</button>"
    ).join("");

    const stage = document.createElement("div");
    stage.className = "rr-set-stage";

    // PANE 1: Appearance, Liquid Glass FX & Workspace Preferences (Synced to MongoDB User.preferences!)
    const paneAppearance = document.createElement("div");
    paneAppearance.className = "rr-set-pane";
    paneAppearance.setAttribute("data-rr-pane", "appearance");
    paneAppearance.innerHTML =
      '<div class="card">' +
        '<div class="card-title"><span>Appearance, Accent Palette &amp; Liquid Glass Motion</span><button type="button" class="btn btn-sm" id="rrSaveUiPrefsBtn">Save Workspace Preferences</button></div>' +
        '<div class="field" data-set-search="accent color palette coral cyan emerald violet amber theme">' +
          '<label>Accent Glow Palette (Live Across Entire Console)</label>' +
          '<div class="rr-swatch-grid" id="rrAccentGrid">' +
            '<button type="button" class="rr-swatch" data-accent-pick="coral"><span class="rr-swatch-dot" style="background:#ff405e;color:#ff405e;"></span>Electric Coral</button>' +
            '<button type="button" class="rr-swatch" data-accent-pick="cyan"><span class="rr-swatch-dot" style="background:#38bdf8;color:#38bdf8;"></span>Cyber Cyan</button>' +
            '<button type="button" class="rr-swatch" data-accent-pick="emerald"><span class="rr-swatch-dot" style="background:#10b981;color:#10b981;"></span>Emerald Mint</button>' +
            '<button type="button" class="rr-swatch" data-accent-pick="violet"><span class="rr-swatch-dot" style="background:#a78bfa;color:#a78bfa;"></span>Royal Violet</button>' +
            '<button type="button" class="rr-swatch" data-accent-pick="amber"><span class="rr-swatch-dot" style="background:#f59e0b;color:#f59e0b;"></span>Amber Gold</button>' +
          "</div>" +
        "</div>" +
        '<div class="rr-toggle-list">' +
          switchToggleHtml("rrPrefDarkMode", "Obsidian Dark Theme", "Switch between deep obsidian glass dark mode and frosted pearl light mode.", userPrefs.theme === "dark", "LIVE", "b-purple", "theme light dark mode") +
          switchToggleHtml("rrPrefGlassUltra", "Liquid Glass Ultra FX (Aurora + Blur)", "Enable drifting volumetric aurora orbs and heavy frosted blur. Turn OFF for Lite battery-saver mode.", userPrefs.glassFx === "full", "GPU", "b-cyan", "aurora blur fx lite glass") +
          switchToggleHtml("rrPrefTilt", "3D Card Micro-Tilt on Hover", "Subtle perspective tilt when moving pointer over interactive cards & guide panels.", userPrefs.cardTilt, "60FPS", "b-green", "tilt 3d motion animation") +
          switchToggleHtml("rrPrefSpot", "Pointer Specular Glass Spotlight", "Soft radial glass reflection that follows your cursor across cards and tiles.", userPrefs.pointerSpotlight, "GLASS", "b-cyan", "spotlight reflection glow") +
          switchToggleHtml("rrPrefRipple", "Tactile Button Ripple Waves", "Smooth expanding ripple animation on button clicks.", userPrefs.buttonRipple, "MOTION", "b-purple", "ripple click wave") +
          switchToggleHtml("rrPrefStagger", "Staggered Spring Tab Transitions", "Butter-smooth spring cascade reveal when switching console tabs.", userPrefs.tabAnimations, "SPRING", "b-green", "animation transition spring") +
          switchToggleHtml("rrPrefCompact", "Compact High-Density Layout", "Tighter card padding and table rows to view more metrics on screen at once.", userPrefs.compactDensity, "DENSITY", "b-amber", "compact spacing table") +
          switchToggleHtml("rrPrefSse", "Auto-Connect Live SSE Telemetry Stream", "Keep real-time hardware, ops/sec & audit events streaming automatically.", userPrefs.autoStreamSse, "REALTIME", "b-green", "sse live stream realtime") +
          switchToggleHtml("rrPrefOnb", "Show Quickstart Onboarding Checklist", "Display the guided setup checklist card on Overview.", userPrefs.showOnboarding, "GUIDE", "b-cyan", "onboarding checklist") +
          switchToggleHtml("rrPrefStrongCons", "Strict Strong Consistency Default", "Prefer linearizable live reads over Hub hot-cache fast mode for new sessions.", userPrefs.defaultConsistency !== "eventual", "DATA", "b-brand", "consistency strong eventual cache") +
        "</div>" +
      "</div>";

    // PANE 2: Redis Engine, Durability, Pipeline & Audit Controls
    const paneRedis = document.createElement("div");
    paneRedis.className = "rr-set-pane";
    paneRedis.setAttribute("data-rr-pane", "redis");
    const redisGrid = document.createElement("div");
    redisGrid.className = "grid grid-2";
    if (setSecRedis) redisGrid.appendChild(setSecRedis);

    const redisAdvCard = document.createElement("div");
    redisAdvCard.className = "card";
    redisAdvCard.innerHTML =
      '<div class="card-title" style="flex-wrap:nowrap;gap:8px;"><span>Live Engine Durability &amp; Audit</span><button type="button" class="btn btn-sm" style="flex-shrink:0;white-space:nowrap;" id="rrSaveRedisAdvBtn">Apply to Node</button></div>' +
      '<div class="rr-toggle-list mb-14">' +
        switchToggleHtml("rrSetAof", "AOF Persistence (appendonly everysec)", "Runs live CONFIG SET appendonly yes/no on local Redis and updates redis.conf.", true, "DURABLE", "b-green", "aof persistence disk durability") +
        switchToggleHtml("rrSetAuditWrites", "Audit Log All Writes & Deletes", "Record every SET/HSET/DEL/EXPIRE mutation in the live node audit ring.", true, "AUDIT", "b-cyan", "audit log writes") +
        switchToggleHtml("rrSetAuditReads", "Audit Log Read Commands (Verbose)", "Log GET/HGET/SCAN reads too (can increase log volume under heavy traffic).", false, "VERBOSE", "b-amber", "audit log reads verbose") +
        switchToggleHtml("rrSetUnixSock", "Prefer Unix Domain Socket (Linux / Termux)", "Lower local IPC latency than TCP 127.0.0.1 (applies after Redis restart).", true, "IPC", "b-purple", "unix socket tcp ipc") +
      "</div>" +
      sliderHtml("rrSetPipeMax", "Max Pipeline Batch Size", "Maximum commands allowed in a single atomic/batch pipeline.", 10, 500, 10, 100, " cmds", "pipeline batch limit") +
      '<div class="field" data-set-search="max response frame bytes cap 413 websocket">' +
        '<label>Max Response Payload Cap (Prevents WS 1009 Disconnects)</label>' +
        '<select id="rrSetRespCap">' +
          '<option value="1048576">1 MB (Strict Mobile Bandwidth)</option>' +
          '<option value="2097152">2 MB (Balanced)</option>' +
          '<option value="4194304" selected>4 MB (Default Recommended)</option>' +
          '<option value="6291456">6 MB (Large JSON Workloads)</option>' +
        "</select>" +
      "</div>" +
      '<div class="flex gap-8 wrap mt-12">' +
        '<button type="button" class="btn btn-cyan btn-xs" data-set-act="bgsave">BGSAVE Now</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-set-act="slowlog">Clear Slowlog</button>' +
        '<button type="button" class="btn btn-amber btn-xs" data-set-act="restart-redis">Restart Redis</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-set-act="doctor">Run Doctor</button>' +
      "</div>";
    redisGrid.appendChild(redisAdvCard);
    paneRedis.appendChild(redisGrid);

    // PANE 3: Thermal Safety & Power Guard
    const panePower = document.createElement("div");
    panePower.className = "rr-set-pane";
    panePower.setAttribute("data-rr-pane", "power");
    panePower.innerHTML =
      '<div class="card">' +
        '<div class="card-title"><span>Thermal Safety Guard &amp; Telemetry Timing</span><button type="button" class="btn btn-sm" id="rrSavePowerAllBtn">Apply Thermal &amp; Power</button></div>' +
        '<div class="field" data-set-search="power profile auto performance eco throttle guard">' +
          '<label>Execution Concurrency &amp; Power Profile</label>' +
          '<div class="rr-power-grid" id="rrPowerCards">' +
            '<button type="button" class="rr-power-card active" data-pwr="auto"><strong>Auto Guard</strong><span>Smart battery-aware thermal scaling</span></button>' +
            '<button type="button" class="rr-power-card" data-pwr="performance"><strong>Performance</strong><span>Full speed (64 concurrent ops)</span></button>' +
            '<button type="button" class="rr-power-card" data-pwr="charging_eco"><strong>Eco Mode</strong><span>Cooler operation (48 ops)</span></button>' +
            '<button type="button" class="rr-power-card" data-pwr="thermal_throttle"><strong>Throttle</strong><span>Low-heat queue cap (32 ops)</span></button>' +
          "</div>" +
        "</div>" +
        '<div class="grid grid-2">' +
          "<div>" +
            sliderHtml("rrSetHardCut", "Hard Thermal Write-Cutoff", "Pauses Redis writes if battery exceeds this temperature (never bypassed).", 38, 80, 1, 46, "°C", "thermal cutoff heat battery") +
            sliderHtml("rrSetThrotOn", "Thermal Throttle Threshold", "Starts bounding queue depth when battery reaches this temperature.", 36, 70, 1, 43, "°C", "thermal throttle") +
            sliderHtml("rrSetEcoOn", "Eco Mode Threshold", "Steps down background Redis Hz to save battery & reduce heat.", 34, 60, 1, 39, "°C", "thermal eco") +
          "</div>" +
          "<div>" +
            sliderHtml("rrSetTelInt", "Telemetry Push Interval", "How frequently the node pushes live hardware & Redis stats to Hub (applies immediately).", 5, 120, 5, 15, "s", "telemetry interval polling") +
            sliderHtml("rrSetGpsInt", "GPS Fix Refresh Interval", "How often opt-in GPS coordinates refresh when GPS privacy toggle is enabled.", 30, 600, 30, 60, "s", "gps interval location") +
          "</div>" +
        "</div>" +
      "</div>";

    // PANE 4: Backups, Encryption & Offsite S3 / R2 DR
    const paneBackup = document.createElement("div");
    paneBackup.className = "rr-set-pane";
    paneBackup.setAttribute("data-rr-pane", "backup");
    paneBackup.innerHTML =
      '<div class="grid grid-2">' +
        '<div class="card">' +
          '<div class="card-title"><span>Local Encrypted RDB Schedule</span><span class="badge b-green" id="rrSetBkpKeyBadge">KEY: bk_v1</span></div>' +
          '<div class="rr-toggle-list mb-14">' +
            switchToggleHtml("rrSetBkpEnc", "AES-256-GCM Backup Encryption (RRB3)", "Stream-encrypt every local RDB snapshot with authenticated keyId AAD & SHA-256 verification.", true, "AES-GCM", "b-green", "backup encrypt aes gcm rrb3") +
          "</div>" +
          sliderHtml("rrSetBkpInt", "Scheduled Backup Interval", "Automatic background BGSAVE + verification frequency.", 5, 1440, 5, 60, " min", "backup schedule interval") +
          sliderHtml("rrSetBkpRet", "Backup Retention Count", "Number of verified snapshots retained locally before rotating oldest.", 1, 50, 1, 10, " copies", "backup retention count") +
          '<div class="flex gap-8 wrap mt-12">' +
            '<button type="button" class="btn btn-sm" id="rrSaveBkpBtn">Save Backup Schedule</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" data-set-act="create-backup">Create Verified Backup Now</button>' +
          "</div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>Offsite S3 / Cloudflare R2 Disaster Recovery</span><span class="badge b-purple" id="rrSetS3SecretBadge">NO SECRET</span></div>' +
          '<div class="rr-toggle-list mb-14">' +
            switchToggleHtml("rrSetS3On", "Enable Offsite S3 / R2 Auto-Upload", "Automatically upload verified encrypted RRB3 backups to S3/R2 for brand-new-device DR restore.", false, "OFFSITE DR", "b-purple", "s3 r2 offsite cloud backup dr") +
          "</div>" +
          '<div class="field" data-set-search="s3 endpoint url r2"><label>HTTPS S3 / R2 Endpoint URL</label><input id="rrSetS3Endpoint" placeholder="https://<account>.r2.cloudflarestorage.com" /></div>' +
          '<div class="grid grid-2" style="gap:10px;">' +
            '<div class="field" data-set-search="s3 bucket"><label>Bucket Name</label><input id="rrSetS3Bucket" placeholder="redrelay-dr-backups" /></div>' +
            '<div class="field" data-set-search="s3 region"><label>Region</label><input id="rrSetS3Region" placeholder="auto" value="auto" /></div>' +
          "</div>" +
          '<div class="grid grid-2" style="gap:10px;">' +
            '<div class="field" data-set-search="s3 access key"><label>Access Key ID</label><input id="rrSetS3Ak" placeholder="AKIA... / R2 Access Key" autocomplete="off" /></div>' +
            '<div class="field" data-set-search="s3 secret key"><label>Secret Access Key (Write-Only)</label><input id="rrSetS3Sk" type="password" placeholder="Blank = keep saved secret" autocomplete="new-password" /></div>' +
          "</div>" +
          '<div class="field" data-set-search="s3 prefix"><label>Key Prefix</label><input id="rrSetS3Prefix" value="redrelay-backups/" /></div>' +
          '<button type="button" class="btn btn-sm" id="rrSaveS3Btn">Save Offsite S3 Config</button>' +
        "</div>" +
      "</div>";

    // PANE 5: Privacy & Telemetry (hosts legacy #setSecPrivacy with upgraded glass switches!)
    const panePrivacy = document.createElement("div");
    panePrivacy.className = "rr-set-pane";
    panePrivacy.setAttribute("data-rr-pane", "privacy");
    if (setSecPrivacy) panePrivacy.appendChild(setSecPrivacy);

    // PANE 6: Node Identity, Fleet, Master Password & Quick Alerts
    const paneFleet = document.createElement("div");
    paneFleet.className = "rr-set-pane";
    paneFleet.setAttribute("data-rr-pane", "fleet");
    const fleetGrid = document.createElement("div");
    fleetGrid.className = "grid grid-2";
    if (legacyMasterCard) fleetGrid.appendChild(legacyMasterCard);

    const fleetMetaCard = document.createElement("div");
    fleetMetaCard.className = "card";
    fleetMetaCard.innerHTML =
      '<div class="card-title"><span>Fleet Grouping, Maintenance &amp; Alert Thresholds</span><span class="badge b-cyan">HUB SYNC</span></div>' +
      '<div class="grid grid-2" style="gap:10px;">' +
        '<div class="field" data-set-search="fleet group"><label>Node Group</label><input id="rrSetFleetGroup" placeholder="prod-primary" /></div>' +
        '<div class="field" data-set-search="fleet tags"><label>Tags (comma-separated)</label><input id="rrSetFleetTags" placeholder="5g, primary" /></div>' +
      "</div>" +
      '<div class="rr-toggle-list mb-14">' +
        switchToggleHtml("rrSetFleetMaint", "Maintenance Mode", "Flag this node as under maintenance across Fleet & Alerts views.", false, "FLEET", "b-amber", "maintenance mode fleet") +
      "</div>" +
      '<button type="button" class="btn btn-sm mb-14" id="rrSaveFleetMetaBtn">Save Fleet Group &amp; Mode</button>' +
      '<div class="card-title mt-8"><span>Quick Alert Thresholds</span></div>' +
      '<div class="grid grid-2" style="gap:10px;">' +
        '<div class="field" data-set-search="alert latency p95"><label>P95 Latency Alert (ms)</label><input id="rrSetAlLat" type="number" value="120" /></div>' +
        '<div class="field" data-set-search="alert temp temperature"><label>High Temp Alert (°C)</label><input id="rrSetAlTemp" type="number" value="44" /></div>' +
        '<div class="field" data-set-search="alert error rate"><label>Error Rate Alert (%)</label><input id="rrSetAlErr" type="number" step="0.5" value="5" /></div>' +
        '<div class="field" data-set-search="alert battery low"><label>Low Battery Alert (%)</label><input id="rrSetAlBat" type="number" value="15" /></div>' +
      "</div>" +
      '<div class="field" data-set-search="alert webhook url"><label>Alert HTTPS Webhook URL (Optional)</label><input id="rrSetAlHook" placeholder="https://hooks.example.com/redrelay" /></div>' +
      '<button type="button" class="btn btn-cyan btn-sm" id="rrSaveQuickAlertBtn">Save Alert Thresholds</button>';
    fleetGrid.appendChild(fleetMetaCard);
    const fedCard = document.createElement("div");
    fedCard.className = "card";
    fedCard.setAttribute("data-set-search", "global mesh federation peering standalone relays");
    const tF = (k) => (window.RRI18n ? window.RRI18n.t(k) : k);
    fedCard.innerHTML =
      '<div class="card-title"><span id="rrSetFedTitle">' + window.esc(tF("federation.title")) + '</span><span class="badge b-amber" id="rrSetFedBadge">' + window.esc(tF("federation.standalone")) + "</span></div>" +
      '<p class="muted text-xs mb-12" id="rrSetFedBenefit">' + window.esc(tF("federation.benefit")) + "</p>" +
      '<div class="flex gap-8 wrap" id="rrSetFedStats"><span class="badge b-cyan" id="rrSetFedMeta">Loading...</span></div>';
    fleetGrid.appendChild(fedCard);
    fetch("/api/federation/status", { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((st) => {
        if (!st || !st.ok) return;
        const badge = document.getElementById("rrSetFedBadge");
        const meta = document.getElementById("rrSetFedMeta");
        if (badge) {
          badge.className = "badge " + (st.mode === "federated" ? "b-green" : "b-amber");
          badge.textContent = st.mode === "federated" ? tF("federation.federated") : tF("federation.standalone");
        }
        if (meta) {
          meta.textContent = tF("federation.contributedTunnels") + ": " + Number(st.contributedTunnels || 0) + " · " + tF("federation.unlockedRegions") + ": " + Number(st.unlockedRegionsCount || 0);
        }
      })
      .catch(() => {});
    paneFleet.appendChild(fleetGrid);

    // PANE 7: Account, Sessions & Danger Controls
    const paneAccount = document.createElement("div");
    paneAccount.className = "rr-set-pane";
    paneAccount.setAttribute("data-rr-pane", "account");
    const accGrid = document.createElement("div");
    accGrid.className = "grid grid-2";
    if (setSecAccount) accGrid.appendChild(setSecAccount);
    if (setSecSessions) accGrid.appendChild(setSecSessions);
    paneAccount.appendChild(accGrid);

    const dangerCard = document.createElement("div");
    dangerCard.className = "card card-danger-zone";
    dangerCard.innerHTML =
      '<div class="card-title"><span>Node Lifecycle &amp; Safe Operations</span><span class="badge b-red">CAUTION</span></div>' +
      '<div class="flex justify-between items-center wrap gap-12">' +
        '<div><strong style="font-size:13.5px;">Graceful WSS Reconnect / Node Unlink</strong><div class="muted text-xs">Safely bounce the node WebSocket uplink, or permanently revoke this node\'s secret &amp; API tokens.</div></div>' +
        '<div class="flex gap-8 wrap">' +
          '<button type="button" class="btn btn-amber btn-sm" data-set-act="safe-disconnect">Safe Disconnect Uplink</button>' +
          '<button type="button" class="btn btn-danger btn-sm" data-set-act="unlink-node">Unlink &amp; Revoke Node</button>' +
        "</div>" +
      "</div>";
    paneAccount.appendChild(dangerCard);

    stage.appendChild(paneAppearance);
    stage.appendChild(paneRedis);
    stage.appendChild(panePower);
    stage.appendChild(paneBackup);
    stage.appendChild(panePrivacy);
    stage.appendChild(paneFleet);
    stage.appendChild(paneAccount);

    shell.appendChild(rail);
    shell.appendChild(stage);

    // Clean empty legacy grid wrappers & mount new executive shell
    if (oldGridTop && oldGridTop.parentNode === tabSet) oldGridTop.remove();
    if (oldGridBot && oldGridBot.parentNode === tabSet) oldGridBot.remove();
    tabSet.appendChild(hero);
    tabSet.appendChild(shell);

    bindSettingsEvents(rail, stage);
    switchSettingsCategory("all");
  }

  function switchSettingsCategory(catId) {
    activeCat = catId || "all";
    document.querySelectorAll(".rr-set-nav-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-rr-setcat") === activeCat);
    });
    document.querySelectorAll(".rr-set-pane").forEach((p) => {
      const pid = p.getAttribute("data-rr-pane");
      p.classList.toggle("hidden", activeCat !== "all" && pid !== activeCat);
    });
  }

  function applySearchFilter(query) {
    const q = String(query || "").trim().toLowerCase();
    if (q) switchSettingsCategory("all");
    document.querySelectorAll("#tab-settings [data-set-search]").forEach((el) => {
      const hay = el.getAttribute("data-set-search") || "";
      el.classList.toggle("rr-set-search-hidden", Boolean(q && !hay.includes(q)));
    });
  }

  function syncUiControlsFromPrefs() {
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setChk("rrPrefDarkMode", userPrefs.theme !== "light");
    setChk("rrPrefGlassUltra", userPrefs.glassFx !== "lite");
    setChk("rrPrefTilt", userPrefs.cardTilt !== false);
    setChk("rrPrefSpot", userPrefs.pointerSpotlight !== false);
    setChk("rrPrefRipple", userPrefs.buttonRipple !== false);
    setChk("rrPrefStagger", userPrefs.tabAnimations !== false);
    setChk("rrPrefCompact", Boolean(userPrefs.compactDensity));
    setChk("rrPrefSse", userPrefs.autoStreamSse !== false);
    setChk("rrPrefOnb", userPrefs.showOnboarding !== false);
    setChk("rrPrefStrongCons", userPrefs.defaultConsistency !== "eventual");
    document.querySelectorAll("#rrAccentGrid .rr-swatch").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-accent-pick") === (userPrefs.accent || "coral"));
    });
  }

  function syncNodeControlsFromPayload(data) {
    if (!data) return;
    liveNodeSettings = data.settings || {};
    const s = liveNodeSettings;
    const n = data.node || {};
    const badge = document.getElementById("rrSetSyncBadge");
    if (badge) {
      badge.textContent = data.liveSynced ? "LIVE SYNCED" : (data.online ? "ONLINE" : "OFFLINE SNAPSHOT");
      badge.className = "badge " + (data.liveSynced ? "b-green" : "b-amber");
    }

    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = String(v); };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    const setRange = (id, v) => {
      const el = document.getElementById(id);
      if (!el || v === undefined || v === null) return;
      el.value = String(v);
      const valEl = document.getElementById(id + "Val");
      if (valEl) valEl.textContent = String(v) + (el.getAttribute("data-unit") || "");
    };

    setVal("setMaxMem", s.redisMaxMemory || "384mb");
    setVal("setEvictPolicy", s.redisEvictionPolicy || "noeviction");
    setChk("rrSetAof", s.aofEnabled !== false);
    setChk("rrSetAuditWrites", s.auditLogWrites !== false);
    setChk("rrSetAuditReads", Boolean(s.auditLogReads));
    setChk("rrSetUnixSock", Boolean(s.redisUseUnixSocket));
    setRange("rrSetPipeMax", Number(s.maxPipelineSize || 100));
    setVal("rrSetRespCap", String(s.maxResponseBytes || 4194304));

    const pwrMode = s.powerOverride || "auto";
    setVal("setPowerOverride", pwrMode);
    document.querySelectorAll("#rrPowerCards .rr-power-card").forEach((c) => {
      c.classList.toggle("active", c.getAttribute("data-pwr") === pwrMode);
    });
    setRange("rrSetHardCut", Number(s.thermalHardCutoffC || 46));
    setRange("rrSetThrotOn", Number(s.thermalThrottleOn || 43));
    setRange("rrSetEcoOn", Number(s.thermalEcoOn || 39));
    setRange("rrSetTelInt", Math.max(5, Math.round(Number(s.telemetryIntervalMs || 15000) / 1000)));
    setRange("rrSetGpsInt", Math.max(30, Math.round(Number(s.gpsIntervalMs || 60000) / 1000)));

    setChk("rrSetBkpEnc", s.backupEncrypt !== false);
    setRange("rrSetBkpInt", Number(s.backupIntervalMin || 60));
    setRange("rrSetBkpRet", Number(s.backupRetentionCount || 10));
    const bkBadge = document.getElementById("rrSetBkpKeyBadge");
    if (bkBadge) bkBadge.textContent = "KEY: " + (s.backupKeyId || "bk_v1");

    const ob = s.offsiteBackup || {};
    setChk("rrSetS3On", Boolean(ob.enabled));
    setVal("rrSetS3Endpoint", ob.endpoint || "");
    setVal("rrSetS3Bucket", ob.bucket || "");
    setVal("rrSetS3Region", ob.region || "auto");
    setVal("rrSetS3Prefix", ob.prefix || "redrelay-backups/");
    setVal("rrSetS3Ak", ob.accessKeyId || "");
    setVal("rrSetS3Sk", "");
    const s3Badge = document.getElementById("rrSetS3SecretBadge");
    if (s3Badge) {
      s3Badge.textContent = ob.hasSecret ? "SECRET SAVED" : "NO SECRET";
      s3Badge.className = "badge " + (ob.hasSecret ? "b-green" : "b-purple");
    }

    if (s.telemetry) {
      setChk("privDeviceInfo", s.telemetry.deviceInfo !== false);
      setChk("privBattery", s.telemetry.battery !== false);
      setChk("privNetwork", s.telemetry.network !== false);
      setChk("privNetDetails", Boolean(s.telemetry.networkDetails));
      setChk("privGps", Boolean(s.telemetry.gps));
    }

    setVal("rrSetFleetGroup", n.group || "default");
    setVal("rrSetFleetTags", Array.isArray(n.tags) ? n.tags.join(", ") : "");
    setChk("rrSetFleetMaint", Boolean(n.maintenance));
    const ac = n.alertConfig || {};
    setVal("rrSetAlLat", ac.latencyP95Ms || 120);
    setVal("rrSetAlTemp", ac.tempC || 44);
    setVal("rrSetAlErr", ac.errorRatePct || 5);
    setVal("rrSetAlBat", ac.batteryLowPct || 15);
    setVal("rrSetAlHook", ac.webhookUrl || "");
  }

  async function hydrateSettingsCenter() {
    mountSettingsCommandCenter();
    try {
      const up = await window.api("/api/user/preferences");
      if (up && up.preferences) {
        userPrefs = Object.assign(userPrefs, up.preferences);
        if (typeof window.applyRedRelayGlassPrefs === "function") window.applyRedRelayGlassPrefs(userPrefs);
        syncUiControlsFromPrefs();
      }
    } catch {}

    if (window.state && window.state.activeNodeId) {
      try {
        const ns = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/settings");
        syncNodeControlsFromPayload(ns);
      } catch {}
    }
  }

  async function pushNodeSettingsPatch(patch, okMsg) {
    if (!window.state || !window.state.activeNodeId) {
      return window.toast("Link or select an active node first", { type: "warning" });
    }
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/settings", {
        method: "POST",
        body: patch
      });
      if (r && r.settings) syncNodeControlsFromPayload({ online: true, liveSynced: true, settings: r.settings });
      const extra = r && r.restartRequired ? " (Restart Redis to apply Unix Socket change)" : "";
      window.toast((okMsg || "Node settings applied live!") + extra, { type: "success" });
    } catch (e) {
      window.toast(e.message || "Failed to update node settings", { type: "error" });
    }
  }

  async function saveWorkspacePreferences(showToast) {
    if (typeof window.applyRedRelayGlassPrefs === "function") window.applyRedRelayGlassPrefs(userPrefs);
    try { localStorage.setItem("rr_onb_hidden", userPrefs.showOnboarding ? "0" : "1"); } catch {}
    if (typeof window.renderOnboardingChecklist === "function") window.renderOnboardingChecklist();
    try {
      await window.api("/api/user/preferences", { method: "POST", body: userPrefs });
      if (showToast) window.toast("Workspace preferences synced to your Cloud Account!", { type: "success" });
    } catch (e) {
      if (showToast) window.toast(e.message || "Saved locally", { type: "warning" });
    }
  }

  function bindSettingsEvents(rail, stage) {
    rail.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-rr-setcat]");
      if (btn) switchSettingsCategory(btn.getAttribute("data-rr-setcat"));
    });

    const searchIn = document.getElementById("rrSetSearchIn");
    if (searchIn) searchIn.addEventListener("input", () => applySearchFilter(searchIn.value));

    const relBtn = document.getElementById("rrSetReloadBtn");
    if (relBtn) relBtn.addEventListener("click", async () => { await hydrateSettingsCenter(); window.toast("Settings synced from live node!", { type: "info" }); });

    const expBtn = document.getElementById("rrSetExportBtn");
    if (expBtn) expBtn.addEventListener("click", () => {
      const dump = { exportedAt: new Date().toISOString(), preferences: userPrefs, nodeSettings: liveNodeSettings || {} };
      const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "redrelay-settings-" + Date.now() + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      window.toast("Redacted settings exported!", { type: "success" });
    });

    // Live Range Slider value readouts
    stage.addEventListener("input", (e) => {
      const el = e.target;
      if (el && el.classList && el.classList.contains("rr-range")) {
        const valEl = document.getElementById(el.id + "Val");
        if (valEl) valEl.textContent = el.value + (el.getAttribute("data-unit") || "");
      }
    });

    // Memory preset pills
    stage.addEventListener("click", (e) => {
      const pre = e.target.closest("[data-mem-preset]");
      if (pre) {
        const v = pre.getAttribute("data-mem-preset");
        const inp = document.getElementById("setMaxMem");
        if (inp) inp.value = v;
        document.querySelectorAll("#rrMemPresets .rr-preset-chip").forEach((c) => c.classList.toggle("active", c === pre));
        return;
      }

      // Accent swatch picker (instant live preview + persist!)
      const sw = e.target.closest("[data-accent-pick]");
      if (sw) {
        userPrefs.accent = sw.getAttribute("data-accent-pick") || "coral";
        syncUiControlsFromPrefs();
        saveWorkspacePreferences(false);
        window.toast("Accent glow updated -> " + userPrefs.accent.toUpperCase(), { type: "info", duration: 1600 });
        return;
      }

      // Power profile visual cards
      const pwr = e.target.closest("[data-pwr]");
      if (pwr) {
        const mode = pwr.getAttribute("data-pwr");
        document.querySelectorAll("#rrPowerCards .rr-power-card").forEach((c) => c.classList.toggle("active", c === pwr));
        const sel = document.getElementById("setPowerOverride");
        if (sel) sel.value = mode;
        return;
      }

      // Quick actions
      const act = e.target.closest("[data-set-act]");
      if (!act) return;
      const a = act.getAttribute("data-set-act");
      if (a === "bgsave") { const b = document.getElementById("backupBtn"); if (b) b.click(); }
      else if (a === "slowlog") { const b = document.getElementById("resetSlowlogBtn"); if (b) b.click(); }
      else if (a === "restart-redis") { const b = document.getElementById("restartRedisBtn"); if (b) b.click(); }
      else if (a === "doctor") { if (typeof window.switchTab === "function") window.switchTab("overview"); if (typeof window.runConnectionDoctor === "function") window.runConnectionDoctor(); }
      else if (a === "create-backup") { const b = document.getElementById("createBackupBtn"); if (b) b.click(); }
      else if (a === "safe-disconnect") { const b = document.getElementById("safeDisconnectBtn"); if (b) b.click(); }
      else if (a === "unlink-node") { const b = document.getElementById("unlinkNodeBtn"); if (b) b.click(); }
    });

    // Live instant UI toggles
    const wirePrefToggle = (id, key, transform) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("change", () => {
        userPrefs[key] = transform ? transform(el.checked) : el.checked;
        if (key === "autoStreamSse" && window.state) {
          window.state.sseEnabled = Boolean(el.checked);
          if (el.checked && typeof window.startSse === "function") window.startSse();
          if (!el.checked && typeof window.stopSse === "function") window.stopSse();
        }
        saveWorkspacePreferences(false);
      });
    };
    wirePrefToggle("rrPrefDarkMode", "theme", (on) => (on ? "dark" : "light"));
    wirePrefToggle("rrPrefGlassUltra", "glassFx", (on) => (on ? "full" : "lite"));
    wirePrefToggle("rrPrefTilt", "cardTilt");
    wirePrefToggle("rrPrefSpot", "pointerSpotlight");
    wirePrefToggle("rrPrefRipple", "buttonRipple");
    wirePrefToggle("rrPrefStagger", "tabAnimations");
    wirePrefToggle("rrPrefCompact", "compactDensity");
    wirePrefToggle("rrPrefSse", "autoStreamSse");
    wirePrefToggle("rrPrefOnb", "showOnboarding");
    wirePrefToggle("rrPrefStrongCons", "defaultConsistency", (on) => (on ? "strong" : "eventual"));

    const saveUiBtn = document.getElementById("rrSaveUiPrefsBtn");
    if (saveUiBtn) saveUiBtn.addEventListener("click", () => saveWorkspacePreferences(true));

    // Save Redis Advanced settings
    const saveRedisAdv = document.getElementById("rrSaveRedisAdvBtn");
    if (saveRedisAdv) saveRedisAdv.addEventListener("click", () => {
      pushNodeSettingsPatch({
        aofEnabled: Boolean(document.getElementById("rrSetAof").checked),
        auditLogWrites: Boolean(document.getElementById("rrSetAuditWrites").checked),
        auditLogReads: Boolean(document.getElementById("rrSetAuditReads").checked),
        redisUseUnixSocket: Boolean(document.getElementById("rrSetUnixSock").checked),
        maxPipelineSize: Number(document.getElementById("rrSetPipeMax").value || 100),
        maxResponseBytes: Number(document.getElementById("rrSetRespCap").value || 4194304)
      }, "Live Redis engine, AOF & audit settings applied!");
    });

    // Save Thermal & Power Guard settings
    const savePwrAll = document.getElementById("rrSavePowerAllBtn");
    if (savePwrAll) savePwrAll.addEventListener("click", () => {
      const actPwr = document.querySelector("#rrPowerCards .rr-power-card.active");
      const mode = actPwr ? actPwr.getAttribute("data-pwr") : "auto";
      pushNodeSettingsPatch({
        powerOverride: mode,
        thermalHardCutoffC: Number(document.getElementById("rrSetHardCut").value || 46),
        thermalThrottleOn: Number(document.getElementById("rrSetThrotOn").value || 43),
        thermalEcoOn: Number(document.getElementById("rrSetEcoOn").value || 39),
        telemetryIntervalMs: Number(document.getElementById("rrSetTelInt").value || 15) * 1000,
        gpsIntervalMs: Number(document.getElementById("rrSetGpsInt").value || 60) * 1000
      }, "Thermal guard & live telemetry intervals updated!");
    });

    // Save Backup Schedule
    const saveBkpBtn = document.getElementById("rrSaveBkpBtn");
    if (saveBkpBtn) saveBkpBtn.addEventListener("click", () => {
      pushNodeSettingsPatch({
        backupEncrypt: Boolean(document.getElementById("rrSetBkpEnc").checked),
        backupIntervalMin: Number(document.getElementById("rrSetBkpInt").value || 60),
        backupRetentionCount: Number(document.getElementById("rrSetBkpRet").value || 10)
      }, "Encrypted backup schedule saved to node!");
    });

    // Save Offsite S3 Config
    const saveS3Btn = document.getElementById("rrSaveS3Btn");
    if (saveS3Btn) saveS3Btn.addEventListener("click", () => {
      pushNodeSettingsPatch({
        offsiteBackup: {
          enabled: Boolean(document.getElementById("rrSetS3On").checked),
          endpoint: document.getElementById("rrSetS3Endpoint").value.trim(),
          bucket: document.getElementById("rrSetS3Bucket").value.trim(),
          region: document.getElementById("rrSetS3Region").value.trim() || "auto",
          prefix: document.getElementById("rrSetS3Prefix").value.trim() || "redrelay-backups/",
          accessKeyId: document.getElementById("rrSetS3Ak").value.trim(),
          secretAccessKey: document.getElementById("rrSetS3Sk").value.trim()
        }
      }, "Offsite S3 / R2 Disaster Recovery saved!");
    });

    // Save Fleet Metadata
    const saveFleetMeta = document.getElementById("rrSaveFleetMetaBtn");
    if (saveFleetMeta) saveFleetMeta.addEventListener("click", async () => {
      if (!window.state || !window.state.activeNodeId) return window.toast("No active node selected", { type: "warning" });
      try {
        await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/fleet", {
          method: "POST",
          body: {
            group: document.getElementById("rrSetFleetGroup").value.trim(),
            tags: document.getElementById("rrSetFleetTags").value.trim(),
            maintenance: Boolean(document.getElementById("rrSetFleetMaint").checked)
          }
        });
        window.toast("Fleet group, tags & maintenance mode saved!", { type: "success" });
        if (typeof window.loadNodes === "function") window.loadNodes(window.state.activeNodeId);
      } catch (e) { window.toast(e.message, { type: "error" }); }
    });

    // Save Quick Alert Thresholds
    const saveQAlert = document.getElementById("rrSaveQuickAlertBtn");
    if (saveQAlert) saveQAlert.addEventListener("click", async () => {
      if (!window.state || !window.state.activeNodeId) return window.toast("No active node selected", { type: "warning" });
      try {
        await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/alert-config", {
          method: "POST",
          body: {
            latencyP95Ms: Number(document.getElementById("rrSetAlLat").value || 120),
            tempC: Number(document.getElementById("rrSetAlTemp").value || 44),
            errorRatePct: Number(document.getElementById("rrSetAlErr").value || 5),
            batteryLowPct: Number(document.getElementById("rrSetAlBat").value || 15),
            webhookUrl: document.getElementById("rrSetAlHook").value.trim()
          }
        });
        window.toast("Alert thresholds & webhook saved!", { type: "success" });
      } catch (e) { window.toast(e.message, { type: "error" }); }
    });
  }

  // Wrap loadSettings so opening Settings always hydrates from Hub + Live Node
  const origLoadSettings = window.loadSettings;
  window.loadSettings = async function rrLoadSettingsCenter() {
    mountSettingsCommandCenter();
    if (typeof origLoadSettings === "function") {
      try { await origLoadSettings(); } catch {}
    }
    await hydrateSettingsCenter();
  };

  // Boot cloud workspace preferences once authenticated
  setTimeout(() => {
    mountSettingsCommandCenter();
    fetch("/api/user/preferences", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && d.ok && d.preferences) {
          userPrefs = Object.assign(userPrefs, d.preferences);
          if (typeof window.applyRedRelayGlassPrefs === "function") window.applyRedRelayGlassPrefs(userPrefs);
          syncUiControlsFromPrefs();
        }
      })
      .catch(() => {});
  }, 350);
})();


