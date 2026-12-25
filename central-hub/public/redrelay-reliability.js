(function () {
  "use strict";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");

  function fmtRel(iso) {
    if (!iso) return "--";
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  }

  function switchToggleHtml(id, title, desc, checked, badge, badgeCls) {
    return '<div class="rr-toggle-row">' +
      '<div class="rr-toggle-info">' +
        '<div class="rr-toggle-title"><span>' + esc(title) + "</span>" + (badge ? ('<span class="badge ' + (badgeCls || "b-cyan") + '">' + esc(badge) + "</span>") : "") + "</div>" +
        '<div class="rr-toggle-desc">' + esc(desc) + "</div>" +
      "</div>" +
      '<label class="rr-switch" aria-label="' + esc(title) + '"><input type="checkbox" id="' + id + '"' + (checked ? " checked" : "") + ' /><span class="rr-switch-track"></span></label>' +
    "</div>";
  }

  function sliderStepperCardHtml({ id, title, desc, min, max, step, val, unit, sensorId }) {
    return '<div class="rr-ctrl-card">' +
      '<div class="rr-ctrl-head">' +
        '<div class="rr-ctrl-title"><strong>' + esc(title) + "</strong><small>" + esc(desc) + "</small></div>" +
        '<div class="rr-stepper">' +
          '<button type="button" class="rr-step-btn" data-step-target="' + id + '" data-step-delta="' + (-step) + '" aria-label="Decrease">−</button>' +
          '<input type="number" class="rr-step-input" id="' + id + '_num" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val + '" />' +
          '<span class="rr-step-unit">' + esc(unit) + "</span>" +
          '<button type="button" class="rr-step-btn" data-step-target="' + id + '" data-step-delta="' + step + '" aria-label="Increase">+</button>' +
        "</div>" +
      "</div>" +
      '<input type="range" class="rr-range" id="' + id + '_rng" min="' + min + '" max="' + max + '" step="' + step + '" value="' + val + '" />' +
      (sensorId ? ('<div class="rr-sensor-meter"><div class="rr-sensor-head"><span>Live Sensor</span><strong id="' + sensorId + '_txt">--</strong></div><div class="bar-bg"><div class="bar-fill" id="' + sensorId + '_bar" style="width:0%"></div></div></div>') : "") +
    "</div>";
  }

  function wireSliderStepper(root, id, onChange) {
    const num = root.querySelector("#" + id + "_num");
    const rng = root.querySelector("#" + id + "_rng");
    if (!num || !rng) return;
    const sync = (v) => {
      const mn = Number(rng.min), mx = Number(rng.max);
      const clamped = Math.max(mn, Math.min(mx, Number(v)));
      num.value = String(clamped);
      rng.value = String(clamped);
      if (onChange) onChange(clamped);
    };
    rng.addEventListener("input", () => { num.value = rng.value; if (onChange) onChange(Number(rng.value)); });
    num.addEventListener("change", () => sync(num.value));
    root.querySelectorAll('[data-step-target="' + id + '"]').forEach((btn) => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.getAttribute("data-step-delta") || 1);
        const next = Number((Number(num.value || 0) + delta).toFixed(1));
        sync(next);
      });
    });
  }

  // ============================================================================
  // PART 1: ALERTS COMMAND CENTER (#tab-alerts)
  // ============================================================================
  let alertsMounted = false;
  let alertSubTab = "feed";
  let alertFilterStatus = "open";
  let alertFilterSev = "all";
  let alertQuery = "";
  let alertCache = null;

  const THRESHOLD_SPECS = [
    { key: "latencyP95Ms", id: "rrAlLat", title: "P95 Hub-Agent Latency", desc: "Triggers when remote WSS round-trip exceeds limit", min: 20, max: 1000, step: 10, val: 120, unit: "ms", sensorId: "rrAlSenLat" },
    { key: "errorRatePct", id: "rrAlErr", title: "Rolling Error Rate", desc: "Critical alert on command failure burst", min: 0.5, max: 50, step: 0.5, val: 5, unit: "%", sensorId: "rrAlSenErr" },
    { key: "cpuPct", id: "rrAlCpu", title: "Device CPU Ceiling", desc: "Warns when host processor stays saturated", min: 30, max: 100, step: 5, val: 85, unit: "%", sensorId: "rrAlSenCpu" },
    { key: "memoryPct", id: "rrAlMem", title: "System & Redis RAM Limit", desc: "Guards against Android OOM / Render memory kill", min: 30, max: 100, step: 5, val: 85, unit: "%", sensorId: "rrAlSenMem" },
    { key: "tempC", id: "rrAlTemp", title: "Thermal Safety Cutoff", desc: "Monitors reliable battery / device temperature", min: 34, max: 58, step: 1, val: 44, unit: "°C", sensorId: "rrAlSenTemp" },
    { key: "batteryLowPct", id: "rrAlBat", title: "Low Battery Floor", desc: "Alerts when phone discharges below floor", min: 5, max: 45, step: 5, val: 15, unit: "%", sensorId: "rrAlSenBat" },
    { key: "queueDepth", id: "rrAlQueue", title: "Relay Queue Congestion", desc: "Pending in-flight command queue threshold", min: 10, max: 256, step: 8, val: 64, unit: "req", sensorId: "rrAlSenQueue" }
  ];

  function mountAlertsCenter() {
    const tab = document.getElementById("tab-alerts");
    if (!tab || alertsMounted) return;
    alertsMounted = true;
    tab.classList.add("rr-rel-upgraded");

    const root = document.createElement("div");
    root.id = "rrAlertsProRoot";
    root.innerHTML =
      '<div class="rr-rel-hero alerts-theme">' +
        '<div class="rr-rel-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-brand">Alerts &amp; Incidents</span>' +
              '<span class="rr-rel-beacon" id="rrAlBeacon"><i></i><span id="rrAlBeaconTxt">CHECKING SENSORS...</span></span>' +
              '<span class="badge b-amber hidden" id="rrAlMuteBadge">SNOOZED</span>' +
            "</div>" +
            "<h3>Live Incident Triage, Threshold Studio &amp; Signed Webhook Routing</h3>" +
            "<p>Tune live hardware &amp; latency limits with sculpted sliders, test HMAC-SHA256 webhook deliveries, snooze maintenance noise, and bulk-resolve incidents cleanly.</p>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrAlResolveAllBtn">✓ Resolve All Open</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrAlAckAllBtn">Ack All</button>' +
            '<button type="button" class="btn btn-amber btn-sm" id="rrAlSnooze1hBtn">Snooze 1h</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrAlSimBtn">Test Alert</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrAlRefBtn" title="Refresh Alerts" aria-label="Refresh Alerts">↻</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div class="rr-rel-kpi-grid">' +
        '<div class="rr-rel-kpi" id="rrAlKpiCritCard"><div class="rr-rel-kpi-lbl">Critical Open</div><div class="rr-rel-kpi-val" id="rrAlKpiCrit">0</div><div class="rr-rel-kpi-sub">Immediate action</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Warnings Open</div><div class="rr-rel-kpi-val" id="rrAlKpiWarn">0</div><div class="rr-rel-kpi-sub">Active watch</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Acknowledged</div><div class="rr-rel-kpi-val" id="rrAlKpiAck">0</div><div class="rr-rel-kpi-sub">In triage</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Resolved (Total)</div><div class="rr-rel-kpi-val" id="rrAlKpiRes">0</div><div class="rr-rel-kpi-sub">Auto + Manual</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Active Preset</div><div class="rr-rel-kpi-val" id="rrAlKpiPreset">Balanced</div><div class="rr-rel-kpi-sub" id="rrAlKpiMuteSub">Notifications ON</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Webhook</div><div class="rr-rel-kpi-val" id="rrAlKpiWh">Not Set</div><div class="rr-rel-kpi-sub">HMAC-SHA256</div></div>' +
      "</div>" +

      '<div class="rr-rel-subtabs" role="tablist" aria-label="Alert Sections">' +
        '<button type="button" class="rr-rel-subtab active" data-al-sub="feed">Incident Feed <span class="rr-rel-cnt danger" id="rrAlCntOpen">0</span></button>' +
        '<button type="button" class="rr-rel-subtab" data-al-sub="thresholds">Threshold Studio</button>' +
        '<button type="button" class="rr-rel-subtab" data-al-sub="webhook">Webhook &amp; Snooze</button>' +
        '<button type="button" class="rr-rel-subtab" data-al-sub="matrix">Live Sensor Matrix</button>' +
      "</div>" +

      // PANE 1: INCIDENT FEED
      '<div data-al-pane="feed">' +
        '<div class="card mb-14">' +
          '<div class="flex justify-between items-center wrap gap-8">' +
            '<span class="card-title" style="margin:0;">24-Hour Incident Activity Timeline</span>' +
            '<div class="flex gap-8 text-xs mono"><span><span class="badge b-red">■</span> Critical</span><span><span class="badge b-amber">■</span> Warn</span><span><span class="badge b-green">■</span> Resolved</span></div>' +
          "</div>" +
          '<div class="rr-rel-chart-wrap"><canvas id="rrAlChartCanvas" class="rr-rel-chart-canvas" aria-label="24h Alert Timeline"></canvas></div>' +
        "</div>" +
        '<div class="card">' +
          '<div class="flex justify-between items-center wrap gap-8 mb-12">' +
            '<div class="chips" id="rrAlStatChips">' +
              '<button type="button" class="chip active" data-al-st="open">Open &amp; Ack</button>' +
              '<button type="button" class="chip" data-al-st="all">All History</button>' +
              '<button type="button" class="chip" data-al-st="resolved">Resolved</button>' +
            "</div>" +
            '<div class="flex gap-8 wrap items-center">' +
              '<input id="rrAlSearchIn" placeholder="Filter by title, code, message..." style="width:220px;min-height:34px;padding:5px 10px;font-size:12px;" />' +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrAlClearResBtn">Purge Resolved</button>' +
            "</div>" +
          "</div>" +
          '<div id="rrAlFeedBox" style="max-height:480px;overflow-y:auto;"></div>' +
        "</div>" +
      "</div>" +

      // PANE 2: THRESHOLD STUDIO (MODERN SLIDERS + STEPPERS + LIVE SENSOR BARS)
      '<div data-al-pane="thresholds" class="hidden">' +
        '<div class="rr-preset-bar" id="rrAlPresetBar">' +
          '<button type="button" class="rr-preset-card active" data-al-preset="balanced"><strong>⚡ Balanced Default</strong><span>Everyday Termux &amp; Cloud limits</span></button>' +
          '<button type="button" class="rr-preset-card" data-al-preset="strict"><strong>🛡 Strict Production</strong><span>Low 60ms RTT &amp; 1.5% error guard</span></button>' +
          '<button type="button" class="rr-preset-card" data-al-preset="battery_saver"><strong>🔋 Termux Battery Guard</strong><span>Cool 40°C cap &amp; 25% battery floor</span></button>' +
          '<button type="button" class="rr-preset-card" data-al-preset="cloud_ha"><strong>☁️ Cloud HA (Render/GH)</strong><span>Container RAM &amp; 96-depth queue</span></button>' +
        "</div>" +
        '<div class="rr-ctrl-grid">' +
          THRESHOLD_SPECS.map((sp) => sliderStepperCardHtml(sp)).join("") +
        "</div>" +
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<span class="muted text-xs">Thresholds evaluate on every live telemetry heartbeat and auto-resolve when metrics normalize.</span>' +
          '<button type="button" class="btn btn-sm" id="rrAlSaveThreshBtn">💾 Save Threshold Policy</button>' +
        "</div>" +
      "</div>" +

      // PANE 3: WEBHOOK & SNOOZE
      '<div data-al-pane="webhook" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Outbound Signed HTTPS Webhook</span><span class="badge b-purple">HMAC-SHA256</span></div>' +
            '<div class="field">' +
              '<label>Webhook Destination URL (Slack / Discord / Custom HTTPS)</label>' +
              '<div class="rr-modern-input-box">' +
                '<span class="mono muted text-xs">HTTPS</span>' +
                '<input id="rrAlWhIn" type="url" placeholder="https://hooks.example.com/redrelay-alerts" />' +
                '<button type="button" class="btn btn-cyan btn-xs" id="rrAlTestWhBtn">⚡ Test</button>' +
              "</div>" +
            "</div>" +
            '<div id="rrAlWhTestOut" class="muted text-xs mb-12">Payloads are signed with <code>X-RedRelay-Signature</code> and protected by DNS SSRF guards.</div>' +
            '<div class="rr-toggle-list mb-12">' +
              switchToggleHtml("rrAlAutoResChk", "Auto-Resolve Cleared Alerts", "Automatically close open incidents once device telemetry recovers.", true, "AUTO", "b-green") +
            "</div>" +
            '<button type="button" class="btn btn-sm" id="rrAlSaveWhBtn">Save Webhook &amp; Routing</button>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Maintenance Snooze &amp; Quiet Hours</span><span class="badge b-amber" id="rrAlSnoozeStBadge">ACTIVE</span></div>' +
            '<p class="muted text-sm mb-12">Temporarily mute outbound webhook noise while restarting phones, upgrading Termux packages, or deploying Render containers.</p>' +
            '<div class="flex gap-8 wrap mb-14">' +
              '<button type="button" class="btn btn-ghost btn-sm" data-al-mute="15">Snooze 15m</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-al-mute="60">Snooze 1h</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" data-al-mute="360">Snooze 6h</button>' +
              '<button type="button" class="btn btn-amber btn-sm" data-al-mute="1440">Snooze 24h</button>' +
              '<button type="button" class="btn btn-cyan btn-sm" data-al-mute="0">▶ Unmute Now</button>' +
            "</div>" +
            '<div class="code-box" style="font-size:11px;">{\n  "event": "redrelay_alert",\n  "severity": "critical",\n  "code": "HIGH_TEMP",\n  "title": "High Device Temp",\n  "header": "X-RedRelay-Signature: sha256=..."\n}</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // PANE 4: LIVE SENSOR MATRIX & ARCHITECTURE
      '<div data-al-pane="matrix" class="hidden">' +
        '<div class="rr-rel-arch-card"><img src="/assets/alerts-radar.svg" alt="RedRelay Alert Radar & Signed Webhook Engine" loading="lazy" /></div>' +
        '<div class="card">' +
          '<div class="card-title"><span>Live Rule Evaluator Matrix</span><span class="badge b-cyan">REAL-TIME</span></div>' +
          '<div id="rrAlMatrixBox" class="muted text-sm">Loading sensor evaluation...</div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);

    THRESHOLD_SPECS.forEach((sp) => wireSliderStepper(root, sp.id, () => {
      root.querySelectorAll("[data-al-preset]").forEach((b) => b.classList.remove("active"));
    }));
    bindAlertsEvents(root);
  }

  function drawAlertTimelineChart() {
    const c = document.getElementById("rrAlChartCanvas");
    if (!c || c.clientWidth === 0) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 148;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const tl = (alertCache && alertCache.timeline) || [];
    if (!tl.length) return;
    const maxV = Math.max(3, ...tl.map((b) => b.critical + b.warn + b.resolved)) * 1.2;
    const padL = 28, padR = 10, padT = 10, padB = 22;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);
    const isLight = document.documentElement.getAttribute("data-theme") === "light";

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.12)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(String(Math.round(maxV - (maxV / 2) * i)), 4, y + 3);
    }

    const slotW = gw / tl.length;
    const barW = Math.max(8, Math.min(26, slotW * 0.56));
    tl.forEach((b, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const x = cx - barW / 2;
      let curY = padT + gh;
      const drawSeg = (val, color) => {
        if (!val) return;
        const bh = (val / maxV) * gh;
        curY -= bh;
        ctx.fillStyle = color;
        ctx.fillRect(x, curY, barW, bh);
      };
      drawSeg(b.resolved, "rgba(16,185,129,0.65)");
      drawSeg(b.warn, "#f59e0b");
      drawSeg(b.critical, "#ef4444");
      if (i % 2 === 0 || i === tl.length - 1) {
        ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
        ctx.textAlign = "center";
        ctx.fillText(b.label, cx, h - 5);
      }
    });
    ctx.textAlign = "left";
  }

  function renderAlertFeed() {
    const box = document.getElementById("rrAlFeedBox");
    if (!box) return;
    let list = (alertCache && alertCache.alerts) ? alertCache.alerts.slice() : [];
    if (alertFilterStatus === "open") list = list.filter((a) => a.status !== "resolved");
    else if (alertFilterStatus === "resolved") list = list.filter((a) => a.status === "resolved");
    const q = alertQuery.trim().toLowerCase();
    if (q) list = list.filter((a) => (a.title + " " + a.code + " " + a.message).toLowerCase().includes(q));

    if (!list.length) {
      box.innerHTML = '<div style="padding:28px;text-align:center;"><span class="badge b-green mb-8">ALL CLEAR</span><div class="muted text-sm">No alerts match this filter. Your edge node is healthy!</div></div>';
      return;
    }
    box.innerHTML = list.map((a) => {
      const isCrit = a.severity === "critical";
      const isRes = a.status === "resolved";
      return '<div class="rr-inc-card' + (isCrit ? " sev-critical" : "") + (isRes ? " is-resolved" : "") + '">' +
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<div class="flex items-center gap-6 wrap">' +
            '<span class="badge ' + (isCrit ? "b-red" : "b-amber") + '">' + esc(String(a.severity || "warn").toUpperCase()) + "</span>" +
            '<strong style="font-size:13.5px;">' + esc(a.title) + "</strong>" +
            '<span class="badge b-purple mono">' + esc(a.code) + "</span>" +
            '<span class="badge ' + (isRes ? "b-green" : "b-cyan") + '">' + esc(a.status) + " ×" + (a.occurrences || 1) + "</span>" +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            (a.status === "open" ? ('<button type="button" class="btn btn-ghost btn-xs" data-al-ack="' + esc(a.id) + '">Ack</button>') : "") +
            (!isRes ? ('<button type="button" class="btn btn-cyan btn-xs" data-al-res="' + esc(a.id) + '">Resolve</button>') : ('<button type="button" class="btn btn-danger btn-xs" data-al-del="' + esc(a.id) + '">Del</button>')) +
          "</div>" +
        "</div>" +
        '<div class="muted text-xs mono mt-6">' + esc(a.message) + " · Last seen " + fmtRel(a.lastSeenAt) + " (" + esc(new Date(a.lastSeenAt).toLocaleString()) + ")</div>" +
      "</div>";
    }).join("");
  }

  function hydrateAlertsUi() {
    if (!alertCache) return;
    const st = alertCache.stats || {};
    const cfg = alertCache.alertConfig || {};
    const sen = alertCache.sensors || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    const openTotal = (st.open || 0) + (st.acknowledged || 0);
    const beacon = document.getElementById("rrAlBeacon");
    if (beacon) {
      beacon.className = "rr-rel-beacon" + (st.criticalOpen > 0 ? " is-crit" : (openTotal > 0 ? " is-warn" : ""));
    }
    setTxt("rrAlBeaconTxt", st.criticalOpen > 0 ? (st.criticalOpen + " CRITICAL INCIDENT(S)") : (openTotal > 0 ? (openTotal + " ACTIVE ALERT(S)") : "ALL SENSORS NOMINAL"));

    const mB = document.getElementById("rrAlMuteBadge");
    if (mB) {
      mB.classList.toggle("hidden", !alertCache.mutedActive);
      if (alertCache.mutedActive) mB.textContent = "SNOOZED UNTIL " + new Date(cfg.mutedUntil).toLocaleTimeString();
    }

    setTxt("rrAlKpiCrit", String(st.criticalOpen || 0));
    const cCard = document.getElementById("rrAlKpiCritCard");
    if (cCard) cCard.classList.toggle("is-crit", (st.criticalOpen || 0) > 0);
    setTxt("rrAlKpiWarn", String(st.warnOpen || 0));
    setTxt("rrAlKpiAck", String(st.acknowledged || 0));
    setTxt("rrAlKpiRes", String(st.resolved || 0));
    setTxt("rrAlKpiPreset", String(cfg.presetName || "balanced").replace("_", " ").toUpperCase());
    setTxt("rrAlKpiMuteSub", alertCache.mutedActive ? "Webhooks Snoozed" : "Notifications Active");
    setTxt("rrAlKpiWh", cfg.webhookUrl ? "CONFIGURED" : "Not Set");
    setTxt("rrAlCntOpen", String(openTotal));

    const navBadge = document.getElementById("navAlertCount");
    if (navBadge) { navBadge.textContent = String(openTotal); navBadge.classList.toggle("hidden", openTotal === 0); }

    // Hydrate sliders & live sensor bars
    THRESHOLD_SPECS.forEach((sp) => {
      const val = cfg[sp.key] !== undefined ? cfg[sp.key] : sp.val;
      const nEl = document.getElementById(sp.id + "_num");
      const rEl = document.getElementById(sp.id + "_rng");
      if (nEl) nEl.value = String(val);
      if (rEl) rEl.value = String(val);
    });

    const setSen = (id, curVal, limit, unit, invertLow = false) => {
      const txt = document.getElementById(id + "_txt");
      const bar = document.getElementById(id + "_bar");
      if (txt) txt.textContent = curVal != null ? (curVal + unit + " / " + (invertLow ? "100" : limit) + unit) : "N/A";
      if (bar) {
        const denom = invertLow ? 100 : limit;
        const pct = curVal != null && denom > 0 ? Math.min(100, Math.round((curVal / denom) * 100)) : 0;
        bar.style.width = pct + "%";
        if (invertLow) {
          bar.style.background = curVal == null ? "var(--cyan)" : curVal <= limit ? "var(--red)" : curVal <= (limit + 15) ? "var(--amber)" : "var(--green)";
        } else {
          bar.style.background = pct >= 95 ? "var(--red)" : pct >= 75 ? "var(--amber)" : "var(--cyan)";
        }
      }
    };
    setSen("rrAlSenLat", sen.p95Ms, cfg.latencyP95Ms, "ms");
    setSen("rrAlSenErr", sen.errPct, cfg.errorRatePct, "%");
    setSen("rrAlSenCpu", sen.cpuPct, cfg.cpuPct, "%");
    setSen("rrAlSenMem", sen.memPct, cfg.memoryPct, "%");
    setSen("rrAlSenTemp", sen.tempC, cfg.tempC, "°C");
    setSen("rrAlSenBat", sen.batteryPct, cfg.batteryLowPct || 15, "%", true);
    setSen("rrAlSenQueue", sen.queueDepth, cfg.queueDepth, "");

    const whIn = document.getElementById("rrAlWhIn");
    if (whIn) whIn.value = cfg.webhookUrl || "";
    const arChk = document.getElementById("rrAlAutoResChk");
    if (arChk) arChk.checked = cfg.autoResolveEnabled !== false;
    const snB = document.getElementById("rrAlSnoozeStBadge");
    if (snB) { snB.textContent = alertCache.mutedActive ? "SNOOZED" : "LIVE"; snB.className = "badge " + (alertCache.mutedActive ? "b-amber" : "b-green"); }

    const mBox = document.getElementById("rrAlMatrixBox");
    if (mBox) {
      mBox.innerHTML = (alertCache.rulesMatrix || []).map((rm) =>
        '<div class="rr-rule-row"><div><strong>' + esc(rm.label) + '</strong><div class="muted text-xs mono">' + esc(rm.code) + " · Limit: " + esc(rm.limit) + '</div></div><div class="flex items-center gap-8"><strong class="mono">' + esc(rm.current) + '</strong><span class="badge ' + (rm.state === "firing" ? "b-red" : "b-green") + '">' + (rm.state === "firing" ? "FIRING" : "NOMINAL") + "</span></div></div>"
      ).join("");
    }

    renderAlertFeed();
    drawAlertTimelineChart();
  }

  async function refreshAlertsOverview() {
    mountAlertsCenter();
    if (!window.state || !window.state.activeNodeId) return;
    try {
      alertCache = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/alerts/overview");
      hydrateAlertsUi();
    } catch (err) {
      const box = document.getElementById("rrAlFeedBox");
      if (box) box.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function bindAlertsEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-al-sub]");
      if (sub) {
        alertSubTab = sub.getAttribute("data-al-sub");
        root.querySelectorAll("[data-al-sub]").forEach((b) => b.classList.toggle("active", b === sub));
        root.querySelectorAll("[data-al-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-al-pane") !== alertSubTab));
        if (alertSubTab === "feed") drawAlertTimelineChart();
        return;
      }

      const stBtn = e.target.closest("[data-al-st]");
      if (stBtn) {
        alertFilterStatus = stBtn.getAttribute("data-al-st");
        root.querySelectorAll("[data-al-st]").forEach((b) => b.classList.toggle("active", b === stBtn));
        return renderAlertFeed();
      }

      const preBtn = e.target.closest("[data-al-preset]");
      if (preBtn && alertCache && alertCache.presets) {
        const key = preBtn.getAttribute("data-al-preset");
        const p = alertCache.presets[key];
        if (p) {
          root.querySelectorAll("[data-al-preset]").forEach((b) => b.classList.toggle("active", b === preBtn));
          THRESHOLD_SPECS.forEach((sp) => {
            const nEl = document.getElementById(sp.id + "_num");
            const rEl = document.getElementById(sp.id + "_rng");
            if (nEl && p[sp.key] !== undefined) nEl.value = String(p[sp.key]);
            if (rEl && p[sp.key] !== undefined) rEl.value = String(p[sp.key]);
          });
          window.toast("Loaded preset: " + p.label + " (click Save Threshold Policy to apply)", { type: "info" });
        }
        return;
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const ack = e.target.closest("[data-al-ack]");
      if (ack) {
        try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/" + encodeURIComponent(ack.getAttribute("data-al-ack")) + "/ack", { method: "POST" }); window.toast("Alert acknowledged", { type: "success" }); refreshAlertsOverview(); }
        catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const res = e.target.closest("[data-al-res]");
      if (res) {
        try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/" + encodeURIComponent(res.getAttribute("data-al-res")) + "/resolve", { method: "POST" }); window.toast("Alert resolved", { type: "success" }); refreshAlertsOverview(); }
        catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const del = e.target.closest("[data-al-del]");
      if (del) {
        try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/bulk", { method: "POST", body: { action: "delete_one", alertId: del.getAttribute("data-al-del") } }); window.toast("Alert deleted", { type: "info" }); refreshAlertsOverview(); }
        catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const muteBtn = e.target.closest("[data-al-mute]");
      if (muteBtn) {
        const mins = Number(muteBtn.getAttribute("data-al-mute") || 0);
        try {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/mute", { method: "POST", body: { minutes: mins } });
          window.toast(mins > 0 ? ("Alerts snoozed for " + mins + " minutes") : "Alerts unmuted!", { type: mins > 0 ? "warning" : "success" });
          refreshAlertsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrAlRefBtn", "click", refreshAlertsOverview);
    on("rrAlSearchIn", "input", (e) => { alertQuery = e.target.value; renderAlertFeed(); });

    const saveAlertConfig = async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      const activePresetEl = root.querySelector("[data-al-preset].active");
      const body = {
        webhookUrl: (document.getElementById("rrAlWhIn") && document.getElementById("rrAlWhIn").value.trim()) || "",
        autoResolveEnabled: Boolean(document.getElementById("rrAlAutoResChk") && document.getElementById("rrAlAutoResChk").checked),
        presetName: activePresetEl ? activePresetEl.getAttribute("data-al-preset") : "custom"
      };
      THRESHOLD_SPECS.forEach((sp) => {
        const el = document.getElementById(sp.id + "_num");
        if (el) body[sp.key] = Number(el.value);
      });
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alert-config", { method: "POST", body });
        window.toast("Alert thresholds & routing saved!", { type: "success" });
        refreshAlertsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrAlSaveThreshBtn", "click", saveAlertConfig);
    on("rrAlSaveWhBtn", "click", saveAlertConfig);

    on("rrAlTestWhBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      const url = document.getElementById("rrAlWhIn").value.trim();
      const out = document.getElementById("rrAlWhTestOut");
      if (!nid || !url) return window.toast("Enter an https:// webhook URL first", { type: "warning" });
      if (out) out.textContent = "Sending signed HMAC-SHA256 test payload...";
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/test-webhook", { method: "POST", body: { webhookUrl: url } });
        if (out) out.textContent = "✅ " + r.message;
        window.toast(r.message, { type: "success" });
      } catch (err) {
        if (out) out.textContent = "❌ " + err.message;
        window.toast(err.message, { type: "error" });
      }
    });

    on("rrAlSnooze1hBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      const mins = (alertCache && alertCache.mutedActive) ? 0 : 60;
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/mute", { method: "POST", body: { minutes: mins } });
        window.toast(mins ? "Snoozed webhooks for 1 hour" : "Alerts unmuted!", { type: mins ? "warning" : "success" });
        refreshAlertsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrAlAckAllBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/bulk", { method: "POST", body: { action: "ack_all" } }); window.toast("Acknowledged " + (r.affected || 0) + " alerts", { type: "success" }); refreshAlertsOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrAlResolveAllBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/bulk", { method: "POST", body: { action: "resolve_all" } }); window.toast("Resolved " + (r.affected || 0) + " open alerts!", { type: "success" }); refreshAlertsOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrAlClearResBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/bulk", { method: "POST", body: { action: "clear_resolved" } }); window.toast("Cleared " + (r.affected || 0) + " resolved alerts", { type: "info" }); refreshAlertsOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrAlSimBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/simulate", { method: "POST", body: { severity: "warn" } }); window.toast("Simulated test incident created!", { type: "info" }); refreshAlertsOverview(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });
  }

  // ============================================================================
  // PART 2: BACKUPS & DISASTER RECOVERY COMMAND CENTER (#tab-backups)
  // ============================================================================
  let backupsMounted = false;
  let backupSubTab = "vault";
  let backupCache = null;

  function mountBackupsCenter() {
    const tab = document.getElementById("tab-backups");
    if (!tab || backupsMounted) return;
    backupsMounted = true;
    tab.classList.add("rr-rel-upgraded");

    const root = document.createElement("div");
    root.id = "rrBackupsProRoot";
    root.className = "backups-scope";
    root.innerHTML =
      '<div class="rr-rel-hero backups-theme">' +
        '<div class="rr-rel-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-green">Backups &amp; Recovery</span>' +
              '<span class="rr-rel-beacon" id="rrBkBeacon"><i></i><span id="rrBkBeaconTxt">CHECKING VAULT...</span></span>' +
              '<span class="badge b-purple" id="rrBkEncBadge">AES-256-GCM RRB3</span>' +
            "</div>" +
            "<h3>Encrypted Local RDB Vault, Immutable Cloud Snapshots &amp; S3/R2 DR</h3>" +
            "<p>Create SHA-256 verified encrypted backups, mirror immutable generations to MongoDB Atlas (accessible even when phone is offline), tune automated schedules, and configure Offsite S3/R2.</p>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrBkCreateNowBtn">💾 Create Verified Backup</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrBkCloudSnapBtn">☁️ Cloud Snapshot Now</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrBkRefBtn" title="Refresh Backups" aria-label="Refresh Backups">↻</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div class="rr-rel-kpi-grid">' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Local RDB Backups</div><div class="rr-rel-kpi-val" id="rrBkKpiLocal">0</div><div class="rr-rel-kpi-sub" id="rrBkKpiVer">Verified: 0</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Local Vault Size</div><div class="rr-rel-kpi-val mono" id="rrBkKpiLocalSz">0 B</div><div class="rr-rel-kpi-sub" id="rrBkKpiEncCnt">AES-256: 0</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Cloud Snapshots</div><div class="rr-rel-kpi-val" id="rrBkKpiCloud">0</div><div class="rr-rel-kpi-sub" id="rrBkKpiCloudSz">MongoDB: 0 B</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Auto Schedule</div><div class="rr-rel-kpi-val mono" id="rrBkKpiSched">60m</div><div class="rr-rel-kpi-sub" id="rrBkKpiRet">Keep 10 copies</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Offsite S3 / R2</div><div class="rr-rel-kpi-val" id="rrBkKpiS3">Off</div><div class="rr-rel-kpi-sub" id="rrBkKpiS3Sub">Configure DR</div></div>' +
        '<div class="rr-rel-kpi"><div class="rr-rel-kpi-lbl">Failures</div><div class="rr-rel-kpi-val" id="rrBkKpiFail">0</div><div class="rr-rel-kpi-sub" id="rrBkKpiLastRest">Last restore: --</div></div>' +
      "</div>" +

      '<div class="rr-rel-subtabs" role="tablist" aria-label="Backup Sections">' +
        '<button type="button" class="rr-rel-subtab active" data-bk-sub="vault">Local RDB Vault <span class="rr-rel-cnt ok" id="rrBkCntLocal">0</span></button>' +
        '<button type="button" class="rr-rel-subtab" data-bk-sub="cloud">Cloud Snapshots <span class="rr-rel-cnt" id="rrBkCntCloud">0</span></button>' +
        '<button type="button" class="rr-rel-subtab" data-bk-sub="schedule">Schedule &amp; Policy</button>' +
        '<button type="button" class="rr-rel-subtab" data-bk-sub="s3">Offsite S3 / R2 DR</button>' +
        '<button type="button" class="rr-rel-subtab" data-bk-sub="arch">DR Architecture &amp; History</button>' +
      "</div>" +

      // PANE 1: LOCAL RDB VAULT
      '<div data-bk-pane="vault">' +
        '<div id="rrBkOfflineBanner" class="rr-offline-vault-banner hidden">' +
          '<div><strong>Edge Node Currently Offline</strong><div class="muted text-sm" id="rrBkOfflineReason">Local device backups will sync once connected — your MongoDB Cloud Snapshots remain available.</div></div>' +
          '<button type="button" class="btn btn-cyan btn-sm" data-bk-sub="cloud">Open Cloud Snapshots →</button>' +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>Verified Local Encrypted RDB Backups (~/.redrelay/backups)</span><span class="badge b-green">SHA-256 + RRB3</span></div>' +
          '<div class="table-scroll" style="max-height:420px;overflow-y:auto;">' +
            '<table><thead><tr><th>Backup ID</th><th>Trigger</th><th>Size / Cipher</th><th>SHA-256</th><th>Integrity</th><th>Created</th><th>Actions</th></tr></thead>' +
            '<tbody id="rrBkLocalBody"><tr><td colspan="7" class="muted">Loading backup vault...</td></tr></tbody></table>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // PANE 2: IMMUTABLE CLOUD SNAPSHOTS (WORKS EVEN OFFLINE!)
      '<div data-bk-pane="cloud" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title"><span>Immutable MongoDB Cloud Snapshot Generations</span><button type="button" class="btn btn-cyan btn-xs" id="rrBkCloudSnapBtn2">☁️ Capture Snapshot Now</button></div>' +
          '<div id="rrBkCloudGrid" class="rr-snap-grid"></div>' +
        "</div>" +
      "</div>" +

      // PANE 3: SCHEDULE & POLICY STUDIO (MODERN SLIDERS + TOGGLE)
      '<div data-bk-pane="schedule" class="hidden">' +
        '<div class="rr-ctrl-grid">' +
          sliderStepperCardHtml({ id: "rrBkInt", title: "Automated Backup Interval", desc: "How often local Redis runs BGSAVE + encrypted RRB3 export", min: 15, max: 720, step: 15, val: 60, unit: "min" }) +
          sliderStepperCardHtml({ id: "rrBkRet", title: "Local Retention Copies", desc: "Rolling encrypted snapshots kept before oldest is pruned", min: 2, max: 30, step: 1, val: 10, unit: "files" }) +
        "</div>" +
        '<div class="card mb-14">' +
          '<div class="card-title"><span>Encryption &amp; Integrity Protection</span><span class="badge b-purple" id="rrBkKeyIdBadge">KEY: bk_v1</span></div>' +
          '<div class="rr-toggle-list mb-14">' +
            switchToggleHtml("rrBkEncChk", "AES-256-GCM Streaming Encryption (RRB3)", "Encrypt every dump.rdb with authenticated keyId AAD and SHA-256 verification.", true, "ZERO-PLAIN", "b-green") +
          "</div>" +
          '<button type="button" class="btn btn-sm" id="rrBkSavePolBtn">💾 Save Backup Policy</button>' +
        "</div>" +
      "</div>" +

      // PANE 4: OFFSITE S3 / CLOUDFLARE R2 DR (MODERN SCULPTED INPUTS)
      '<div data-bk-pane="s3" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title"><span>Offsite S3 / Cloudflare R2 Disaster Recovery</span><span class="badge b-cyan" id="rrBkS3Badge">DISABLED</span></div>' +
          '<div class="rr-toggle-list mb-14">' +
            switchToggleHtml("rrBkS3EnChk", "Enable Offsite Encrypted S3 / R2 Upload", "Automatically mirror verified RRB3 backup archives to your S3-compatible bucket for brand-new device DR.", false, "OFFSITE DR", "b-purple") +
          "</div>" +
          '<div class="grid grid-2" style="gap:12px;">' +
            '<div class="field"><label>S3 / R2 Endpoint URL</label><div class="rr-modern-input-box"><span class="mono muted text-xs">URL</span><input id="rrBkS3Ep" placeholder="https://<account>.r2.cloudflarestorage.com" /></div></div>' +
            '<div class="field"><label>Bucket Name</label><div class="rr-modern-input-box"><span class="mono muted text-xs">BKT</span><input id="rrBkS3Bucket" placeholder="redrelay-dr-backups" /></div></div>' +
            '<div class="field"><label>Region</label><div class="rr-modern-input-box"><span class="mono muted text-xs">REG</span><input id="rrBkS3Region" placeholder="auto or ap-south-1" value="auto" /></div></div>' +
            '<div class="field"><label>Key Prefix</label><div class="rr-modern-input-box"><span class="mono muted text-xs">DIR</span><input id="rrBkS3Prefix" placeholder="redrelay-backups/" value="redrelay-backups/" /></div></div>' +
            '<div class="field"><label>Access Key ID</label><div class="rr-modern-input-box"><span class="mono muted text-xs">KEY</span><input id="rrBkS3Ak" placeholder="AKIA... or R2 Access Key" autocomplete="off" /></div></div>' +
            '<div class="field"><label>Secret Access Key (Leave blank to keep existing)</label><div class="rr-modern-input-box"><span class="mono muted text-xs">SEC</span><input id="rrBkS3Sk" type="password" placeholder="Never echoed back in plaintext" autocomplete="new-password" /></div></div>' +
          "</div>" +
          '<button type="button" class="btn btn-sm mt-8" id="rrBkSaveS3Btn">☁️ Save Offsite S3 / R2 Config</button>' +
        "</div>" +
      "</div>" +

      // PANE 5: DR ARCHITECTURE & FAILURE / AUDIT HISTORY
      '<div data-bk-pane="arch" class="hidden">' +
        '<div class="rr-rel-arch-card"><img src="/assets/backups-vault.svg" alt="RedRelay 3-Tier Encrypted Backup & Disaster Recovery Architecture" loading="lazy" /></div>' +
        '<div class="grid grid-2">' +
          '<div class="card">' +
            '<div class="card-title"><span>Backup Failures &amp; Restore Ledger</span><span class="badge b-amber">DIAGNOSTICS</span></div>' +
            '<div id="rrBkFailLogBox" class="code-box" style="min-height:130px;">No backup failures recorded.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Recent Backup Audit Events</span><span class="badge b-purple">MONGODB</span></div>' +
            '<div id="rrBkAuditBox" style="max-height:190px;overflow-y:auto;" class="muted text-sm">Loading backup audit trail...</div>' +
          "</div>" +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    wireSliderStepper(root, "rrBkInt");
    wireSliderStepper(root, "rrBkRet");
    bindBackupsEvents(root);
  }

  function hydrateBackupsUi() {
    if (!backupCache) return;
    const st = backupCache.stats || {};
    const loc = backupCache.local || {};
    const pol = backupCache.policy || {};
    const off = pol.offsiteBackup || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    const beacon = document.getElementById("rrBkBeacon");
    if (beacon) beacon.className = "rr-rel-beacon" + (backupCache.online ? "" : " is-warn");
    setTxt("rrBkBeaconTxt", backupCache.online ? "VAULT ONLINE · SYNCED" : "DEVICE OFFLINE · CLOUD READY");
    setTxt("rrBkEncBadge", pol.backupEncrypt ? ("AES-256-GCM (" + (pol.backupKeyId || "bk_v1") + ")") : "UNENCRYPTED");

    setTxt("rrBkKpiLocal", String(st.localCount || 0));
    setTxt("rrBkKpiVer", "Verified: " + (st.verifiedCount || 0));
    setTxt("rrBkKpiLocalSz", fmtBytes(st.totalLocalBytes || 0));
    setTxt("rrBkKpiEncCnt", "AES-256: " + (st.encryptedCount || 0));
    setTxt("rrBkKpiCloud", String(st.cloudCount || 0));
    setTxt("rrBkKpiCloudSz", "MongoDB: " + fmtBytes(st.totalCloudBytes || 0));
    setTxt("rrBkKpiSched", (pol.backupIntervalMin || 60) + "m");
    setTxt("rrBkKpiRet", "Keep " + (pol.backupRetentionCount || 10) + " copies");
    setTxt("rrBkKpiS3", off.enabled ? "ACTIVE" : "Off");
    setTxt("rrBkKpiS3Sub", off.bucket ? off.bucket : "Configure DR");
    setTxt("rrBkKpiFail", String(st.failureCount || 0));
    setTxt("rrBkKpiLastRest", loc.lastRestore ? ("Last: " + loc.lastRestore.status) : "Last restore: --");
    setTxt("rrBkCntLocal", String(st.localCount || 0));
    setTxt("rrBkCntCloud", String(st.cloudCount || 0));

    // Graceful Offline Banner (no ugly raw error!)
    const offBan = document.getElementById("rrBkOfflineBanner");
    if (offBan) offBan.classList.toggle("hidden", Boolean(loc.available));
    if (loc.offlineReason) setTxt("rrBkOfflineReason", loc.offlineReason);

    // Local Backups Table
    const lb = document.getElementById("rrBkLocalBody");
    if (lb) {
      const list = Array.isArray(loc.backups) ? loc.backups : [];
      lb.innerHTML = list.length
        ? list.map((b) =>
          "<tr>" +
            '<td class="mono"><strong>' + esc(b.id) + "</strong></td>" +
            "<td>" + esc(b.trigger) + "</td>" +
            '<td class="mono">' + fmtBytes(b.storedSizeBytes) + (b.encrypted ? ' <span class="badge b-green">AES-GCM</span>' : "") + "</td>" +
            '<td class="mono">' + esc(String(b.sha256 || "").slice(0, 14)) + "…</td>" +
            '<td><span class="badge ' + (b.verified ? "b-green" : "b-red") + '">' + (b.verified ? "VERIFIED" : "UNVERIFIED") + "</span></td>" +
            '<td class="mono">' + esc(new Date(b.createdAt).toLocaleString()) + "</td>" +
            '<td><div class="flex gap-6"><button type="button" class="btn btn-cyan btn-xs" data-bk-verify="' + esc(b.id) + '">Verify</button><button type="button" class="btn btn-amber btn-xs" data-bk-restore="' + esc(b.id) + '">Restore</button></div></td>' +
          "</tr>"
        ).join("")
        : ('<tr><td colspan="7" class="muted">' + (loc.available ? "No local backups created yet — click Create Verified Backup." : "Device offline — reconnect phone to list local ~/.redrelay/backups, or open Cloud Snapshots tab.") + "</td></tr>");
    }

    // Cloud Snapshots Grid
    const cg = document.getElementById("rrBkCloudGrid");
    if (cg) {
      const snaps = backupCache.cloudSnapshots || [];
      cg.innerHTML = snaps.length
        ? snaps.map((s) =>
          '<div class="rr-snap-card">' +
            '<div class="flex justify-between items-center wrap gap-6 mb-8">' +
              '<strong class="mono" style="font-size:12.5px;">' + esc(s.generationId) + "</strong>" +
              '<div class="flex gap-6"><span class="badge ' + (s.status === "complete" ? "b-green" : "b-amber") + '">' + esc(String(s.status || "complete").toUpperCase()) + '</span><button type="button" class="btn btn-danger btn-xs" data-bk-del-gen="' + esc(s.generationId) + '">Prune</button></div>' +
            "</div>" +
            '<div class="mono text-xs muted">Keys: <strong>' + Number(s.totalKeys || 0).toLocaleString() + "</strong> · Size: <strong>" + fmtBytes(s.totalBytes) + "</strong> · Chunks: " + s.chunkCount + "</div>" +
            '<div class="mono text-xs muted mt-4">DBs: [' + (s.dbs || []).join(",") + "] · Mode: " + esc(s.consistencyMode || "scan") + "</div>" +
            '<div class="mono text-xs muted mt-4">SHA: ' + esc(String(s.sha256 || "--").slice(0, 18)) + "… · " + fmtRel(s.completedAt) + "</div>" +
          "</div>"
        ).join("")
        : '<div class="muted text-sm" style="grid-column:1/-1;padding:24px;text-align:center;">No MongoDB Cloud Snapshots captured yet. Click <strong>Capture Snapshot Now</strong> while your node is online to keep an off-device disaster recovery copy.</div>';
    }

    // Schedule & S3 Policy Inputs
    const setPair = (id, v) => {
      const nEl = document.getElementById(id + "_num"), rEl = document.getElementById(id + "_rng");
      if (nEl) nEl.value = String(v);
      if (rEl) rEl.value = String(v);
    };
    setPair("rrBkInt", pol.backupIntervalMin || 60);
    setPair("rrBkRet", pol.backupRetentionCount || 10);
    const encC = document.getElementById("rrBkEncChk");
    if (encC) encC.checked = pol.backupEncrypt !== false;
    setTxt("rrBkKeyIdBadge", "KEY: " + (pol.backupKeyId || "bk_v1"));

    const s3En = document.getElementById("rrBkS3EnChk");
    if (s3En) s3En.checked = Boolean(off.enabled);
    const s3B = document.getElementById("rrBkS3Badge");
    if (s3B) { s3B.textContent = off.enabled ? (off.hasSecret ? "ACTIVE · KEY SAVED" : "ENABLED") : "DISABLED"; s3B.className = "badge " + (off.enabled ? "b-green" : "b-cyan"); }
    const setV = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ""; };
    setV("rrBkS3Ep", off.endpoint);
    setV("rrBkS3Bucket", off.bucket);
    setV("rrBkS3Region", off.region || "auto");
    setV("rrBkS3Prefix", off.prefix || "redrelay-backups/");
    setV("rrBkS3Ak", off.accessKeyId);

    // Failures & Audit
    const flBox = document.getElementById("rrBkFailLogBox");
    if (flBox) {
      const fails = Array.isArray(loc.failures) ? loc.failures : [];
      const lr = loc.lastRestore ? ("Last Restore: " + loc.lastRestore.backupId + " (" + loc.lastRestore.status + " @ " + loc.lastRestore.at + ")\n") : "";
      flBox.textContent = lr + (fails.length ? fails.map((f) => "[" + f.at + "] " + f.trigger + ": " + f.error).join("\n") : "No backup failures recorded.");
    }
    const auBox = document.getElementById("rrBkAuditBox");
    if (auBox) {
      const logs = backupCache.auditLogs || [];
      auBox.innerHTML = logs.length
        ? logs.map((l) => '<div class="rr-rule-row" style="font-size:11.5px;"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted">' + esc(l.message) + '</div></div><span class="mono muted">' + fmtRel(l.timestamp) + "</span></div>").join("")
        : '<div class="muted text-sm">No backup audit events recorded yet.</div>';
    }
  }

  async function refreshBackupsOverview() {
    mountBackupsCenter();
    if (!window.state || !window.state.activeNodeId) return;
    try {
      backupCache = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/backups/overview");
      hydrateBackupsUi();
    } catch (err) {
      const lb = document.getElementById("rrBkLocalBody");
      if (lb) lb.innerHTML = '<tr><td colspan="7" class="muted">Failed to load vault: ' + esc(err.message) + "</td></tr>";
    }
  }

  function bindBackupsEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-bk-sub]");
      if (sub) {
        backupSubTab = sub.getAttribute("data-bk-sub");
        root.querySelectorAll("[data-bk-sub]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-bk-sub") === backupSubTab));
        root.querySelectorAll("[data-bk-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-bk-pane") !== backupSubTab));
        return;
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const ver = e.target.closest("[data-bk-verify]");
      if (ver) {
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/verify", { method: "POST", body: { backupId: ver.getAttribute("data-bk-verify") } });
          window.toast("Integrity Verified OK (" + fmtBytes(r.verification && r.verification.rawSizeBytes) + ")!", { type: "success" });
          refreshBackupsOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const rest = e.target.closest("[data-bk-restore]");
      if (rest) {
        const bid = rest.getAttribute("data-bk-restore");
        return window.askConfirm({
          title: "Restore Backup " + bid + "?",
          message: "Current dump.rdb is saved as a .pre-restore safety copy before restoring and restarting local Redis.",
          requireWord: "RESTORE",
          btnText: "Restore Backup",
          onConfirm: async () => {
            try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/restore", { method: "POST", body: { backupId: bid, confirm: "RESTORE" } }); window.toast("Backup restored cleanly!", { type: "success" }); refreshBackupsOverview(); }
            catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const delGen = e.target.closest("[data-bk-del-gen]");
      if (delGen) {
        const gid = delGen.getAttribute("data-bk-del-gen");
        return window.askConfirm({
          title: "Prune Cloud Snapshot " + gid + "?",
          message: "Permanently deletes this MongoDB snapshot generation and its encrypted chunks.",
          btnText: "Prune Snapshot",
          onConfirm: async () => {
            try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/cloud-snapshots/" + encodeURIComponent(gid), { method: "DELETE" }); window.toast("Snapshot generation pruned", { type: "info" }); refreshBackupsOverview(); }
            catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrBkRefBtn", "click", refreshBackupsOverview);

    on("rrBkCreateNowBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      const enc = Boolean(document.getElementById("rrBkEncChk") && document.getElementById("rrBkEncChk").checked);
      window.toast("Creating checksummed encrypted backup on device...", { type: "info" });
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/create", { method: "POST", body: { encrypt: enc } });
        window.toast("Verified backup created!", { type: "success" });
        refreshBackupsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    const captureCloudSnap = async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      window.toast("Capturing immutable Cloud Snapshot to MongoDB...", { type: "info" });
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/cloud-snapshot", { method: "POST" });
        const s = r.snapshot || {};
        window.toast("Cloud Snapshot saved (" + (s.totalKeys || 0) + " keys across " + (s.dbsCaptured || 0) + " DBs)!", { type: "success" });
        refreshBackupsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrBkCloudSnapBtn", "click", captureCloudSnap);
    on("rrBkCloudSnapBtn2", "click", captureCloudSnap);

    on("rrBkSavePolBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/policy", {
          method: "POST",
          body: {
            backupIntervalMin: Number(document.getElementById("rrBkInt_num").value || 60),
            backupRetentionCount: Number(document.getElementById("rrBkRet_num").value || 10),
            backupEncrypt: Boolean(document.getElementById("rrBkEncChk").checked)
          }
        });
        window.toast(r.appliedLive ? "Backup policy synced live to device!" : "Backup policy saved to Cloud (will apply on next reconnect)!", { type: "success" });
        refreshBackupsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrBkSaveS3Btn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/backups/policy", {
          method: "POST",
          body: {
            offsiteBackup: {
              enabled: Boolean(document.getElementById("rrBkS3EnChk").checked),
              endpoint: document.getElementById("rrBkS3Ep").value.trim(),
              bucket: document.getElementById("rrBkS3Bucket").value.trim(),
              region: document.getElementById("rrBkS3Region").value.trim() || "auto",
              prefix: document.getElementById("rrBkS3Prefix").value.trim() || "redrelay-backups/",
              accessKeyId: document.getElementById("rrBkS3Ak").value.trim(),
              secretAccessKey: document.getElementById("rrBkS3Sk").value.trim()
            }
          }
        });
        document.getElementById("rrBkS3Sk").value = "";
        window.toast(r.appliedLive ? "Offsite S3/R2 DR config applied live!" : "Offsite S3/R2 DR saved!", { type: "success" });
        refreshBackupsOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
  }

  // Override legacy loaders so Alerts & Backups always render the v4.5 Command Centers
  window.loadAlertsCenter = async function v45LoadAlertsCenter() {
    await refreshAlertsOverview();
  };
  window.loadBackupsCenter = async function v45LoadBackupsCenter() {
    await refreshBackupsOverview();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "alerts") window.loadAlertsCenter();
    if (window.state && window.state.tab === "backups") window.loadBackupsCenter();
  }, 80);
})();


