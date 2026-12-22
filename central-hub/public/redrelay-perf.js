(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "live"; // live | probe | slowlog | insights | prom
  let overviewCache = null;
  let lastProbeRun = null;
  let slowlogCache = null;
  let dbInsightsCache = null;
  let promCache = "";

  let activeProfile = "mixed_rw";
  let liveSyncSec = 5;
  let liveSyncTimer = null;
  let dbSwipeIdx = 0;
  let dbSwipeDir = "left";
  let swipeTouchX = null;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");

  const IC = {
    pulse: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    bolt: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    clock: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    db: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    sync: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    dl: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    flame: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
    left: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg>',
    right: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg>'
  };

  function scoreRingSvg(score, grade) {
    const pct = Math.max(0, Math.min(100, Number(score || 100)));
    const col = pct >= 85 ? "#10b981" : pct >= 65 ? "#f59e0b" : "#ef4444";
    const lit = Math.round(pct / 10);
    let segs = "";
    for (let i = 0; i < 10; i++) segs += '<i class="' + (i < lit ? "on" : "") + '"></i>';
    return '<div class="rr-sec-ring rr-hud-gauge" style="--hud-col:' + col + ';">' +
      '<div class="rr-hud-top"><span class="rr-hud-lbl">Perf</span><span class="rr-hud-grade" style="color:' + col + ';">' + esc(grade || "A+") + "</span></div>" +
      '<div class="rr-hud-val">' + pct + "%</div>" +
      '<div class="rr-hud-segs" aria-hidden="true">' + segs + "</div>" +
    "</div>";
  }

  function observeScrollReveals(root) {
    const items = root.querySelectorAll(".rr-reveal");
    if (typeof IntersectionObserver !== "function") {
      items.forEach((el) => el.classList.add("is-in"));
      return;
    }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) {
          en.target.classList.add("is-in");
          io.unobserve(en.target);
        }
      });
    }, { threshold: 0.06 });
    items.forEach((el) => io.observe(el));
  }

  function mountPerfStudio() {
    const tab = document.getElementById("tab-perf");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-prf-upgraded");

    const root = document.createElement("div");
    root.id = "rrPrfProRoot";
    root.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-prf-hero">' +
        '<div class="rr-prf-hero-grid">' +
          '<div class="rr-prf-hero-left">' +
            '<div id="rrPrfRingHost">' + scoreRingSvg(100, "A+") + "</div>" +
            "<div>" +
              '<div class="flex items-center gap-8 wrap">' +
                '<span class="badge b-cyan">Performance &amp; Latency</span>' +
                '<span class="rr-live-sync-pill"><i></i><span id="rrPrfHeroState">CHECKING LINK...</span></span>' +
                '<span class="badge b-purple mono" id="rrPrfHeroSync">Sync --ms</span>' +
              "</div>" +
              "<h3>Real-Time RTT Percentiles, 4-Stage Waterfalls &amp; Workload Stress Studio</h3>" +
              "<p>Measure Hub â†” Edge latency distributions, run multi-workload benchmarks with concurrency control, inspect Redis Slowlogs, tune Hub HotCache, and live-sync all 32 DBs.</p>" +
            "</div>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrPrfQuickProbeBtn">' + IC.bolt + " Quick 20-Probe</button>" +
            '<select id="rrPrfAutoSel" style="width:118px;min-height:34px;font-size:12px;" aria-label="Live Telemetry Sync"><option value="0">Sync: Off</option><option value="3">Live: 3s</option><option value="5" selected>Live: 5s</option><option value="10">Live: 10s</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrPrfResetBtn">Reset Stats</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrPrfExportBtn">' + IC.dl + " Export</button>" +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrPrfRefBtn" title="Refresh Performance" aria-label="Refresh">' + IC.sync + "</button>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. 6-CELL EXECUTIVE KPI STRIP
      '<div class="rr-prf-kpi-grid">' +
        '<div class="rr-prf-kpi"><span>Hub â†” Node RTT</span><strong id="rrPrfKpiRtt">Unmeasured</strong><small id="rrPrfKpiRttSub">P95: -- Â· P99: --</small></div>' +
        '<div class="rr-prf-kpi"><span>GET / SET P50</span><strong id="rrPrfKpiGs">-- / --</strong><small id="rrPrfKpiGsSub">GET P95: -- Â· SET P95: --</small></div>' +
        '<div class="rr-prf-kpi"><span>Redis / Agent Proc</span><strong id="rrPrfKpiRa">-- / --</strong><small id="rrPrfKpiQ">Queue: 0 Â· Samples: 0</small></div>' +
        '<div class="rr-prf-kpi"><span>Reliability &amp; Err%</span><strong id="rrPrfKpiRel">100%</strong><small id="rrPrfKpiErrSub">TO: 0% Â· Disc: 0 Â· BP: 0</small></div>' +
        '<div class="rr-prf-kpi"><span>Throughput / Hit%</span><strong id="rrPrfKpiOps">0 ops/s</strong><small id="rrPrfKpiHit">Redis Hit: 100%</small></div>' +
        '<div class="rr-prf-kpi"><span>Hub HotCache</span><strong id="rrPrfKpiHc">100%</strong><small id="rrPrfKpiHcSub">0 keys Â· 0 B</small></div>' +
      "</div>" +

      // 3. SUB-TAB NAVIGATION
      '<div class="rr-prf-subtabs" role="tablist" aria-label="Performance Studio Sections">' +
        '<button type="button" class="rr-prf-subtab active" data-prf-sub="live">' + IC.pulse + " Live Telemetry &amp; Waterfalls</button>" +
        '<button type="button" class="rr-prf-subtab" data-prf-sub="probe">' + IC.bolt + " Workload Probe Studio</button>" +
        '<button type="button" class="rr-prf-subtab" data-prf-sub="slowlog">' + IC.clock + " Slowlog &amp; Commands</button>" +
        '<button type="button" class="rr-prf-subtab" data-prf-sub="insights">' + IC.db + " DB Insights &amp; HotCache</button>" +
        '<button type="button" class="rr-prf-subtab" data-prf-sub="prom">' + IC.flame + " Prometheus &amp; Pipeline</button>" +
      "</div>" +

      // 4. PANE 1: LIVE TELEMETRY, CHARTS, WATERFALLS & SWIPEABLE DB SYNC DECK
      '<div data-prf-pane="live">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card rr-reveal">' +
            '<div class="card-title"><span>Hub-Agent P50 vs P95 RTT History (ms)</span><span class="badge b-green">REAL SAMPLES ONLY</span></div>' +
            '<div class="rr-prf-chart-box"><canvas id="rrPrfHistCanvas" aria-label="P50 vs P95 RTT History"></canvas></div>' +
          "</div>" +
          '<div class="card rr-reveal">' +
            '<div class="card-title"><span>Latency Distribution Histogram</span><span class="badge b-cyan">RTT BUCKETS</span></div>' +
            '<div class="rr-prf-chart-box"><canvas id="rrPrfDistCanvas" aria-label="Latency Distribution Histogram"></canvas></div>' +
          "</div>" +
        "</div>" +

        // Animated Live DB Sync Swipe Deck
        '<div class="rr-prf-swipe-deck rr-reveal" id="rrPrfDbDeck">' +
          '<div class="flex justify-between items-center wrap gap-8 mb-10">' +
            '<span class="card-title" style="margin:0;">' + IC.db + ' Live Synced Database Latency Deck (Swipe or Click)</span>' +
            '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrPrfDbPrev">' + IC.left + ' Prev</button><button type="button" class="btn btn-ghost btn-xs" id="rrPrfDbNext">Next ' + IC.right + "</button></div>" +
          "</div>" +
          '<div id="rrPrfDbSwipeHost"></div>' +
        "</div>" +

        '<div class="grid grid-2">' +
          '<div class="card rr-reveal">' +
            '<div class="card-title"><span>Recent 4-Stage Request Waterfalls</span><span class="badge b-purple">HUB Â· NET Â· AGENT Â· REDIS</span></div>' +
            '<div id="rrPrfWaterfallsBox" style="max-height:310px;overflow-y:auto;" class="muted text-xs">Run a probe or send SDK traffic to capture live 4-stage waterfalls.</div>' +
          "</div>" +
          '<div class="card rr-reveal">' +
            '<div class="card-title"><span>Performance Health Advisory</span><span class="badge b-cyan">LIVE ENGINE</span></div>' +
            '<div id="rrPrfInsightsList" class="muted text-xs">Loading insights...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 5. PANE 2: MULTI-WORKLOAD STRESS & LATENCY PROBE STUDIO
      '<div data-prf-pane="probe" class="hidden">' +
        '<div class="card mb-14">' +
          '<div class="card-title"><span>Select Benchmark Workload Profile</span><span class="badge b-cyan">6 REAL REDIS WORKLOADS</span></div>' +
          '<div class="rr-prf-prof-grid" id="rrPrfProfilesGrid"></div>' +
          '<div class="grid grid-4" style="gap:10px;align-items:end;">' +
            '<div class="field" style="margin:0;"><label>Target DB (0â€“31)</label><select id="rrPrbDbSel"></select></div>' +
            '<div class="field" style="margin:0;"><label>Probes: <strong id="rrPrbCntVal">20</strong></label><input type="range" class="rr-range" id="rrPrbCntRng" min="5" max="60" step="5" value="20" /></div>' +
            '<div class="field" style="margin:0;"><label>Concurrency: <strong id="rrPrbConcVal">2</strong>x</label><input type="range" class="rr-range" id="rrPrbConcRng" min="1" max="8" step="1" value="2" /></div>' +
            '<div class="field" style="margin:0;"><label>Payload Bytes</label><select id="rrPrbPaySel"><option value="16">16 B (Tiny)</option><option value="128" selected>128 B (Session)</option><option value="512">512 B (JSON)</option><option value="2048">2 KB (Heavy)</option></select></div>' +
          "</div>" +
          '<div class="rr-prf-prog-bg"><div class="rr-prf-prog-fill" id="rrPrbProgFill"></div></div>' +
          '<div class="flex justify-between items-center wrap gap-8">' +
            '<span class="muted text-xs mono">Temporary keys auto-expire in 30s â€” zero permanent DB clutter.</span>' +
            '<button type="button" class="btn btn-sm" id="rrPrbRunBtn">' + IC.bolt + " Run Remote Benchmark Probe</button>" +
          "</div>" +
        "</div>" +
        '<div class="grid grid-2">' +
          '<div class="card">' +
            '<div class="card-title"><span>Live Probe Sample Sparkline (ms)</span><span class="badge b-green" id="rrPrbOpsBadge">-- ops/s</span></div>' +
            '<div class="rr-prf-chart-box" style="height:175px;"><canvas id="rrPrbSparkCanvas"></canvas></div>' +
            '<div id="rrPrbSummaryBox" class="mt-10 muted text-xs mono">Click Run Remote Benchmark Probe to measure P50, P95, P99, Jitter &amp; Throughput.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Recent Benchmark History</span><span class="badge b-purple">COMPARE RUNS</span></div>' +
            '<div id="rrPrbHistBox" style="max-height:255px;overflow-y:auto;" class="muted text-xs">No probe runs yet in this Hub session.</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 6. PANE 3: SLOWLOG & COMMAND ANALYTICS
      '<div data-prf-pane="slowlog" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.clock + ' Live Redis Slowlog Entries</span><div class="flex gap-6"><button type="button" class="btn btn-cyan btn-xs" id="rrSlRefBtn">' + IC.sync + ' Refresh</button><button type="button" class="btn btn-danger btn-xs" id="rrSlClrBtn">Clear Slowlog</button></div></div>' +
            '<div id="rrSlTableBox" style="max-height:360px;overflow-y:auto;" class="muted text-xs">Loading Redis Slowlog...</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Top Command Frequency &amp; Persistence Health</span><span class="badge b-green" id="rrPersBadge">RDB / AOF</span></div>' +
            '<div id="rrTopCmdsBox" class="muted text-xs">Loading command statistics...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 7. PANE 4: DB INSIGHTS & HUB HOTCACHE STUDIO
      '<div data-prf-pane="insights" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.db + ' Deep Keyspace &amp; Memory Analyzer</span><div class="flex gap-6"><select id="rrInsDbSel" style="width:140px;min-height:30px;font-size:11.5px;"></select><button type="button" class="btn btn-cyan btn-xs" id="rrInsRunBtn">Analyze DB</button></div></div>' +
            '<div id="rrInsResultBox" class="muted text-xs">Select a database and click Analyze DB to inspect type split, TTL buckets, top prefixes &amp; heaviest keys.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.flame + ' Hub HotCache LRU Accelerator (consistency="fast")</span><button type="button" class="btn btn-amber btn-xs" id="rrHcFlushBtn">Flush Node Cache</button></div>' +
            '<div id="rrHcDetailsBox" class="muted text-xs">Loading HotCache stats...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 8. PANE 5: PROMETHEUS METRICS & WATERFALL ARCHITECTURE
      '<div data-prf-pane="prom" class="hidden">' +
        '<div class="rr-prf-arch-card"><img src="/assets/perf-waterfall.svg" alt="RedRelay 4-Stage Latency Waterfall & HotCache Architecture" loading="lazy" /></div>' +
        '<div class="card">' +
          '<div class="card-title"><span>Live Prometheus /metrics Exporter</span><div class="flex gap-6"><button type="button" class="btn btn-cyan btn-xs" id="rrPromRefBtn">â†» Refresh</button><button type="button" class="btn btn-ghost btn-xs" id="rrPromCopyBtn">Copy</button><button type="button" class="btn btn-ghost btn-xs" id="rrPromDlBtn">â¬‡ .prom</button></div></div>' +
          '<pre id="rrPromCodeBox" class="rr-ren-code" style="max-height:340px;">Loading Prometheus metrics...</pre>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindEvents(root);
    observeScrollReveals(root);
    startLiveSyncTimer();
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function drawDualHistoryChart() {
    const c = document.getElementById("rrPrfHistCanvas");
    if (!c || c.clientWidth === 0 || !overviewCache) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 190;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const hist = (overviewCache.latency && Array.isArray(overviewCache.latency.history)) ? overviewCache.latency.history : [];
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    if (!hist.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText("Click 'Quick 20-Probe' to plot real P50 vs P95 RTT samples", w / 2, h / 2);
      return;
    }

    const p50s = hist.map((x) => Number(x.p50 || 0));
    const p95s = hist.map((x) => Number(x.p95 || x.p50 || 0));
    const maxV = Math.max(25, ...p95s, ...p50s) * 1.2;
    const padL = 38, padR = 12, padT = 14, padB = 22;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.13)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(Math.round(maxV - (maxV / 2) * i) + "ms", 3, y + 3);
    }

    const drawSeries = (arr, stroke, fillTop) => {
      const step = arr.length > 1 ? gw / (arr.length - 1) : gw;
      ctx.beginPath();
      arr.forEach((v, i) => {
        const x = padL + (arr.length > 1 ? i * step : gw / 2);
        const y = padT + gh - (v / maxV) * gh;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2.2;
      ctx.stroke();
      if (arr.length > 1 && fillTop) {
        ctx.lineTo(padL + gw, padT + gh);
        ctx.lineTo(padL, padT + gh);
        ctx.closePath();
        const g = ctx.createLinearGradient(0, padT, 0, padT + gh);
        g.addColorStop(0, fillTop);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.fill();
      }
    };
    drawSeries(p95s, "#f59e0b", "rgba(245,158,11,0.16)");
    drawSeries(p50s, "#38bdf8", "rgba(56,189,248,0.28)");
  }

  function drawHistogramChart() {
    const c = document.getElementById("rrPrfDistCanvas");
    if (!c || c.clientWidth === 0 || !overviewCache) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 190;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const buckets = overviewCache.histogram || [];
    const maxC = Math.max(3, ...buckets.map((b) => b.count));
    const padL = 28, padR = 10, padT = 16, padB = 26;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);
    const slot = gw / Math.max(1, buckets.length);
    const bw = Math.max(16, Math.min(44, slot * 0.6));
    const cols = ["#10b981", "#38bdf8", "#60a5fa", "#a78bfa", "#f59e0b", "#ef4444"];
    const isLight = document.documentElement.getAttribute("data-theme") === "light";

    buckets.forEach((b, i) => {
      const cx = padL + i * slot + slot / 2;
      const bh = (b.count / maxC) * gh;
      ctx.fillStyle = cols[i % cols.length];
      ctx.fillRect(cx - bw / 2, padT + gh - bh, bw, Math.max(2, bh));
      ctx.fillStyle = isLight ? "#334155" : "#e2e8f0";
      ctx.font = "10px ui-monospace, monospace";
      ctx.textAlign = "center";
      if (b.count > 0) ctx.fillText(String(b.count), cx, padT + gh - bh - 5);
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.fillText(b.label, cx, h - 7);
    });
    ctx.textAlign = "left";
  }

  function drawProbeSparkline(samples) {
    const c = document.getElementById("rrPrbSparkCanvas");
    if (!c || c.clientWidth === 0) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 160;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!Array.isArray(samples) || !samples.length) return;
    const maxV = Math.max(20, ...samples) * 1.2;
    const padL = 34, padR = 10, padT = 12, padB = 18;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);
    const step = samples.length > 1 ? gw / (samples.length - 1) : gw;

    ctx.beginPath();
    samples.forEach((v, i) => {
      const x = padL + (samples.length > 1 ? i * step : gw / 2);
      const y = padT + gh - (v / maxV) * gh;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "#10b981";
    ctx.lineWidth = 2.2;
    ctx.stroke();
    samples.forEach((v, i) => {
      const x = padL + (samples.length > 1 ? i * step : gw / 2);
      const y = padT + gh - (v / maxV) * gh;
      ctx.beginPath(); ctx.arc(x, y, 2.8, 0, Math.PI * 2); ctx.fillStyle = "#38bdf8"; ctx.fill();
    });
  }

  function renderDbSwipeCard() {
    const host = document.getElementById("rrPrfDbSwipeHost");
    if (!host || !overviewCache) return;
    const dbs = (overviewCache.dbs || []).filter((d) => d.configured);
    const list = dbs.length ? dbs : (overviewCache.dbs || []).slice(0, 4);
    if (!list.length) return;
    dbSwipeIdx = ((dbSwipeIdx % list.length) + list.length) % list.length;
    const cur = list[dbSwipeIdx];

    host.innerHTML =
      '<div class="rr-prf-swipe-card slide-' + dbSwipeDir + ' flex justify-between items-center wrap gap-12">' +
        '<div>' +
          '<div class="flex items-center gap-6 wrap mb-4"><span class="badge b-cyan mono" style="border-color:' + esc(cur.color) + ';">DB ' + cur.db + '</span><span class="badge b-green">' + cur.keys.toLocaleString() + ' keys</span><span class="badge b-purple">' + cur.expires + ' expiring</span></div>' +
          '<strong style="font-size:16px;">' + esc(cur.name) + '</strong>' +
          '<div class="muted text-xs mono mt-2">Slot ' + (dbSwipeIdx + 1) + " of " + list.length + " configured DBs Â· Live Synced</div>" +
        "</div>" +
        '<div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-cyan btn-xs" data-db-ping="' + cur.db + '">' + IC.bolt + " Ping DB " + cur.db + "</button>" +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-analyze="' + cur.db + '">Analyze Keyspace</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-probe="' + cur.db + '">Benchmark DB</button>' +
        "</div>" +
      "</div>";
  }

  function hydratePerfUi() {
    if (!overviewCache) return;
    const lat = overviewCache.latency || {};
    const red = overviewCache.redis || {};
    const hc = overviewCache.hotCache || {};
    const sc = overviewCache.score || { score: 100, grade: "A+", insights: [] };
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    const rh = document.getElementById("rrPrfRingHost");
    if (rh) rh.innerHTML = scoreRingSvg(sc.score, sc.grade);
    setTxt("rrPrfHeroState", overviewCache.online ? "WARM PERSISTENT WSS" : "NODE OFFLINE");
    setTxt("rrPrfHeroSync", "Sync " + overviewCache.syncMs + "ms Â· " + (overviewCache.activeApps || 0) + " apps");

    const rtt = lat.hub_agent_rtt_ms;
    setTxt("rrPrfKpiRtt", rtt ? (rtt.p50 + "ms P50") : "Unmeasured");
    setTxt("rrPrfKpiRttSub", rtt ? ("P95: " + rtt.p95 + "ms Â· P99: " + rtt.p99 + "ms") : "Run Probe to measure");
    const g = lat.byOp && lat.byOp.GET, s = lat.byOp && lat.byOp.SET;
    setTxt("rrPrfKpiGs", (g ? g.p50 + "ms" : "--") + " / " + (s ? s.p50 + "ms" : "--"));
    setTxt("rrPrfKpiGsSub", "GET P95: " + (g ? g.p95 + "ms" : "--") + " Â· SET P95: " + (s ? s.p95 + "ms" : "--"));
    setTxt("rrPrfKpiRa", (lat.redis_ms ? lat.redis_ms.p50 + "ms" : "--") + " / " + (lat.agent_processing_ms ? lat.agent_processing_ms.p50 + "ms" : "--"));
    setTxt("rrPrfKpiQ", "Queue: " + (lat.queueDepth || 0) + " Â· Samples: " + (lat.sampleCount || 0));
    const relPct = Math.max(0, Number((100 - Number(lat.errorRatePct || 0)).toFixed(1)));
    setTxt("rrPrfKpiRel", relPct + "%");
    setTxt("rrPrfKpiErrSub", "TO: " + (lat.timeoutRatePct || 0) + "% Â· Disc: " + (lat.disconnectedCount || 0) + " Â· BP: " + (lat.backpressureCount || 0));
    setTxt("rrPrfKpiOps", (red.opsPerSec || 0) + " ops/s");
    setTxt("rrPrfKpiHit", "Redis Hit: " + (red.hitRate ?? 100) + "%");
    setTxt("rrPrfKpiHc", (hc.hitRatePct ?? 100) + "%");
    setTxt("rrPrfKpiHcSub", (hc.nodeKeys || 0) + " keys Â· " + fmtBytes(hc.nodeBytes || 0));

    // Waterfalls
    const wfBox = document.getElementById("rrPrfWaterfallsBox");
    if (wfBox) {
      const wfs = lat.waterfalls || [];
      wfBox.innerHTML = wfs.length
        ? wfs.map((w) => {
          const tot = Math.max(0.5, Number(w.hub_agent_rtt_ms || 1));
          const hub = Number(w.hub_processing_ms || 0.4);
          const rMs = Number(w.redis_ms || 0.3);
          const ag = Math.max(0, Number(w.agent_processing_ms || 0.6) - rMs);
          const net = Math.max(0, tot - hub - ag - rMs);
          const pH = Math.max(3, Math.round((hub / tot) * 100));
          const pN = Math.max(6, Math.round((net / tot) * 100));
          const pA = Math.max(3, Math.round((ag / tot) * 100));
          const pR = Math.max(3, 100 - pH - pN - pA);
          return '<div class="rr-wf-row">' +
            '<div class="flex justify-between"><strong>' + esc(w.opType || "CMD") + '</strong><span>' + tot.toFixed(1) + "ms Â· " + esc(new Date(w.at).toLocaleTimeString()) + "</span></div>" +
            '<div class="rr-wf-track"><i class="w-hub" style="width:' + pH + '%"></i><i class="w-net" style="width:' + pN + '%"></i><i class="w-ag" style="width:' + pA + '%"></i><i class="w-red" style="width:' + pR + '%"></i></div>' +
            '<div class="muted" style="font-size:10px;">Hub ' + hub.toFixed(1) + "ms Â· Net " + net.toFixed(1) + "ms Â· Agent " + ag.toFixed(1) + "ms Â· Redis " + rMs.toFixed(1) + "ms</div>" +
          "</div>";
        }).join("")
        : '<div class="muted text-xs">No live request waterfalls captured yet â€” click Quick 20-Probe!</div>';
    }

    // Advisory Insights
    const insEl = document.getElementById("rrPrfInsightsList");
    if (insEl) {
      insEl.innerHTML = (sc.insights || []).map((i) =>
        '<div class="rr-tok-check-row"><span>' + (i.level === "ok" ? "âœ… " : i.level === "crit" ? "ðŸ”´ " : "âš ï¸ ") + esc(i.text) + "</span></div>"
      ).join("");
    }

    // Profiles Grid & DB selectors
    const pGrid = document.getElementById("rrPrfProfilesGrid");
    if (pGrid && overviewCache.profiles) {
      pGrid.innerHTML = Object.values(overviewCache.profiles).map((p) =>
        '<button type="button" class="rr-prf-prof-btn' + (p.id === activeProfile ? " active" : "") + '" data-prb-prof="' + esc(p.id) + '"><strong>' + esc(p.label) + "</strong><span>" + esc(p.desc) + "</span></button>"
      ).join("");
    }
    const dbOpts = (overviewCache.dbs || []).map((d) => '<option value="' + d.db + '">DB ' + d.db + " â€” " + esc(d.name) + " (" + d.keys + ")</option>").join("");
    ["rrPrbDbSel", "rrInsDbSel"].forEach((sid) => {
      const el = document.getElementById(sid);
      if (el) { const pv = el.value || "0"; el.innerHTML = dbOpts; el.value = pv; }
    });

    // Probe History
    const phBox = document.getElementById("rrPrbHistBox");
    const hist = overviewCache.probeHistory || [];
    if (phBox) {
      phBox.innerHTML = hist.length
        ? hist.map((r) =>
          '<div class="rr-tok-check-row"><div><strong class="mono">' + esc(r.profileLabel) + " (DB " + r.db + ')</strong><div class="muted text-xs mono">P50 ' + (r.rtt ? r.rtt.p50 : "--") + "ms Â· P95 " + (r.rtt ? r.rtt.p95 : "--") + "ms Â· Jitter " + (r.rtt ? r.rtt.jitterMs : "--") + 'ms</div></div><span class="badge b-green mono">' + r.opsPerSec + " ops/s</span></div>"
        ).join("")
        : '<div class="muted text-xs">No probe runs yet in this Hub session.</div>';
    }

    // Top commands & Persistence
    const tcBox = document.getElementById("rrTopCmdsBox");
    if (tcBox) {
      const cmds = (red.topCommands || []);
      const maxC = Math.max(1, ...cmds.map((x) => Number(x.calls || 0)));
      tcBox.innerHTML =
        '<div class="rr-tok-check-row"><span>RDB Last BGSAVE</span><strong class="mono">' + esc(red.rdbLastBgsaveStatus || "unknown") + "</strong></div>" +
        '<div class="rr-tok-check-row"><span>AOF Persistence</span><strong class="mono">' + (red.aofEnabled ? ("ON (" + esc(red.aofLastWriteStatus || "ok") + ")") : "OFF") + "</strong></div>" +
        '<div class="rr-tok-check-row mb-10"><span>Memory / Fragmentation</span><strong class="mono">' + esc(red.usedMemoryHuman || "--") + " / " + esc(red.maxMemoryHuman || "--") + (red.fragmentationRatio ? (" Â· frag " + red.fragmentationRatio + "x") : "") + "</strong></div>" +
        (cmds.length
          ? cmds.slice(0, 8).map((c) => '<div class="rr-ins-bar-row"><div class="rr-ins-bar-head"><strong>' + esc(c.cmd) + "</strong><span>" + Number(c.calls).toLocaleString() + " (" + c.usecPerCall + 'Âµs)</span></div><div class="bar-bg"><div class="bar-fill" style="width:' + Math.round((c.calls / maxC) * 100) + '%"></div></div></div>').join("")
          : '<div class="muted text-xs">Send traffic to populate Redis command stats.</div>');
    }

    // HotCache Details
    const hcBox = document.getElementById("rrHcDetailsBox");
    if (hcBox) {
      const usedPct = Math.min(100, Math.round(((hc.globalBytes || 0) / Math.max(1, hc.maxGlobalBytes || 1)) * 100));
      hcBox.innerHTML =
        '<div class="rr-tok-check-row"><span>Node Cached Keys</span><strong class="mono">' + (hc.nodeKeys || 0) + " / " + (hc.maxKeysPerNode || 1000) + "</strong></div>" +
        '<div class="rr-tok-check-row"><span>Node Cache Memory</span><strong class="mono">' + fmtBytes(hc.nodeBytes || 0) + "</strong></div>" +
        '<div class="rr-tok-check-row"><span>Global Hits / Misses</span><strong class="mono">' + (hc.hits || 0) + " / " + (hc.misses || 0) + " (" + (hc.hitRatePct ?? 100) + "%)</strong></div>" +
        '<div class="rr-tok-check-row"><span>Invalidations / Stale Skips / Evictions</span><strong class="mono">' + (hc.invalidations || 0) + " Â· " + (hc.staleSkips || 0) + " Â· " + (hc.evictions || 0) + "</strong></div>" +
        '<div class="muted text-xs mt-8 mb-4">Global Hub LRU Cap (' + fmtBytes(hc.globalBytes || 0) + " / " + fmtBytes(hc.maxGlobalBytes || 0) + ")</div>" +
        '<div class="bar-bg"><div class="bar-fill" style="width:' + usedPct + '%"></div></div>';
    }

    renderDbSwipeCard();
    drawDualHistoryChart();
    drawHistogramChart();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  async function refreshPerfOverview(liveFlag) {
    mountPerfStudio();
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return;
    try {
      overviewCache = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/overview" + (liveFlag ? "?live=1" : ""));
      hydratePerfUi();
    } catch {}
  }

  async function runWorkloadProbe(overrideProfile) {
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return window.toast("Select an online node first", { type: "warning" });
    const prof = overrideProfile || activeProfile;
    const db = Number((document.getElementById("rrPrbDbSel") && document.getElementById("rrPrbDbSel").value) || 0);
    const samples = Number((document.getElementById("rrPrbCntRng") && document.getElementById("rrPrbCntRng").value) || 20);
    const concurrency = Number((document.getElementById("rrPrbConcRng") && document.getElementById("rrPrbConcRng").value) || 2);
    const payloadBytes = Number((document.getElementById("rrPrbPaySel") && document.getElementById("rrPrbPaySel").value) || 128);

    const prog = document.getElementById("rrPrbProgFill");
    const runBtn = document.getElementById("rrPrbRunBtn");
    if (prog) prog.style.width = "35%";
    if (runBtn) { runBtn.disabled = true; runBtn.textContent = "Probing..."; }
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/probe", {
        method: "POST",
        body: { profile: prof, db, samples, concurrency, payloadBytes }
      });
      lastProbeRun = r.probe;
      if (prog) prog.style.width = "100%";
      const opsB = document.getElementById("rrPrbOpsBadge");
      if (opsB) opsB.textContent = lastProbeRun.opsPerSec + " ops/s";
      const sumEl = document.getElementById("rrPrbSummaryBox");
      if (sumEl && lastProbeRun.rtt) {
        const x = lastProbeRun.rtt;
        sumEl.innerHTML =
          "<strong>" + esc(lastProbeRun.profileLabel) + "</strong> Â· " + lastProbeRun.succeeded + "/" + lastProbeRun.samplesRequested + " OK in " + lastProbeRun.wallMs + "ms<br/>" +
          "Min: <strong>" + x.min + "ms</strong> Â· P50: <strong>" + x.p50 + "ms</strong> Â· P95: <strong>" + x.p95 + "ms</strong> Â· P99: <strong>" + x.p99 + "ms</strong> Â· Max: <strong>" + x.max + "ms</strong> Â· Jitter: <strong>" + x.jitterMs + "ms</strong>";
      }
      drawProbeSparkline(lastProbeRun.samples || []);
      window.toast("Probe complete: P50=" + (lastProbeRun.rtt ? lastProbeRun.rtt.p50 : "--") + "ms (" + lastProbeRun.opsPerSec + " ops/s)!", { type: "success" });
      await refreshPerfOverview(false);
    } catch (err) {
      window.toast(err.message, { type: "error" });
    } finally {
      if (runBtn) { runBtn.disabled = false; runBtn.innerHTML = IC.bolt + " Run Remote Benchmark Probe"; }
      setTimeout(() => { if (prog) prog.style.width = "0%"; }, 800);
    }
  }

  async function loadSlowlog() {
    const nid = window.state && window.state.activeNodeId;
    const box = document.getElementById("rrSlTableBox");
    if (!nid || !box) return;
    try {
      slowlogCache = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/slowlog");
      const list = slowlogCache.entries || [];
      box.innerHTML = list.length
        ? list.map((e) => '<div class="rr-tok-check-row"><div><strong class="mono">' + esc(e.command) + '</strong><div class="muted text-xs">' + (e.timestamp ? esc(new Date(e.timestamp).toLocaleTimeString()) : "--") + '</div></div><span class="badge ' + (e.durationMs >= 20 ? "b-red" : "b-amber") + ' mono">' + e.durationMs + "ms</span></div>").join("")
        : '<div class="badge b-green">ZERO SLOW COMMANDS RECORDED</div>';
    } catch (err) { box.innerHTML = '<div class="muted text-xs">' + esc(err.message) + "</div>"; }
  }

  async function runDbAnalyze(dbOverride) {
    const nid = window.state && window.state.activeNodeId;
    const box = document.getElementById("rrInsResultBox");
    if (!nid || !box) return;
    const db = dbOverride !== undefined ? Number(dbOverride) : Number((document.getElementById("rrInsDbSel") && document.getElementById("rrInsDbSel").value) || 0);
    box.innerHTML = '<div class="muted">Analyzing DB ' + db + " keyspace...</div>";
    try {
      dbInsightsCache = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/analyze-db", { method: "POST", body: { db } });
      const d = dbInsightsCache;
      const bt = d.byType || {};
      const tb = d.ttlBuckets || {};
      box.innerHTML =
        '<div class="flex gap-6 wrap mb-10"><span class="badge b-cyan">DB ' + d.db + " Â· " + d.dbsize + ' keys</span><span class="badge b-purple">Sampled: ' + fmtBytes(d.sampledBytes) + '</span><span class="badge b-green">Perm âˆž: ' + (tb.permanent || 0) + '</span><span class="badge b-amber">&lt;5m: ' + (tb.lt5m || 0) + "</span></div>" +
        '<div class="mb-10 mono text-xs">Types: str=' + (bt.string || 0) + " Â· hash=" + (bt.hash || 0) + " Â· list=" + (bt.list || 0) + " Â· set=" + (bt.set || 0) + " Â· zset=" + (bt.zset || 0) + "</div>" +
        '<div class="card-title" style="margin-bottom:6px;">Top Memory Prefixes</div>' +
        ((d.topPrefixes || []).slice(0, 6).map((p) => '<div class="rr-tok-check-row"><strong class="mono">' + esc(p.prefix) + '</strong><span class="mono">' + p.count + " keys Â· " + fmtBytes(p.bytes) + "</span></div>").join("") || '<div class="muted">No keys in DB ' + d.db + ".</div>");
    } catch (err) { box.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>"; }
  }

  async function loadPrometheus() {
    const nid = window.state && window.state.activeNodeId;
    const box = document.getElementById("rrPromCodeBox");
    if (!nid || !box) return;
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/prometheus");
      promCache = r.content || "";
      box.textContent = promCache || "# No metrics yet";
    } catch (err) { box.textContent = "# Error: " + err.message; }
  }

  function startLiveSyncTimer() {
    clearInterval(liveSyncTimer);
    if (liveSyncSec <= 0) return;
    liveSyncTimer = setInterval(() => {
      if (document.hidden) return; // v6.4 perf
      const tab = document.getElementById("tab-perf");
      if (tab && !tab.classList.contains("hidden") && activeSubTab === "live") {
        refreshPerfOverview(false);
      }
    }, liveSyncSec * 1000);
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-prf-sub]");
      if (sub) {
        activeSubTab = sub.getAttribute("data-prf-sub");
        root.querySelectorAll("[data-prf-sub]").forEach((b) => b.classList.toggle("active", b === sub));
        root.querySelectorAll("[data-prf-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-prf-pane") !== activeSubTab));
        if (activeSubTab === "live") { drawDualHistoryChart(); drawHistogramChart(); }
        if (activeSubTab === "slowlog") loadSlowlog();
        if (activeSubTab === "prom") loadPrometheus();
        return;
      }

      const profBtn = e.target.closest("[data-prb-prof]");
      if (profBtn && overviewCache && overviewCache.profiles) {
        activeProfile = profBtn.getAttribute("data-prb-prof");
        const p = overviewCache.profiles[activeProfile];
        root.querySelectorAll("[data-prb-prof]").forEach((b) => b.classList.toggle("active", b === profBtn));
        if (p) {
          document.getElementById("rrPrbCntRng").value = String(p.defaultSamples);
          document.getElementById("rrPrbCntVal").textContent = String(p.defaultSamples);
          document.getElementById("rrPrbConcRng").value = String(p.defaultConcurrency);
          document.getElementById("rrPrbConcVal").textContent = String(p.defaultConcurrency);
        }
        return;
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const dbPing = e.target.closest("[data-db-ping]");
      if (dbPing) {
        const dNum = Number(dbPing.getAttribute("data-db-ping"));
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/dbs/" + dNum + "/ping", { method: "POST" });
          window.toast("DB " + dNum + " PONG in " + r.rttMs + "ms (Redis " + r.redisMs + "ms, " + r.keys + " keys)!", { type: "success" });
          refreshPerfOverview(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const dbAn = e.target.closest("[data-db-analyze]");
      if (dbAn) {
        const dNum = Number(dbAn.getAttribute("data-db-analyze"));
        activeSubTab = "insights";
        root.querySelectorAll("[data-prf-sub]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-prf-sub") === "insights"));
        root.querySelectorAll("[data-prf-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-prf-pane") !== "insights"));
        if (document.getElementById("rrInsDbSel")) document.getElementById("rrInsDbSel").value = String(dNum);
        return runDbAnalyze(dNum);
      }

      const dbPr = e.target.closest("[data-db-probe]");
      if (dbPr) {
        const dNum = Number(dbPr.getAttribute("data-db-probe"));
        activeSubTab = "probe";
        root.querySelectorAll("[data-prf-sub]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-prf-sub") === "probe"));
        root.querySelectorAll("[data-prf-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-prf-pane") !== "probe"));
        if (document.getElementById("rrPrbDbSel")) document.getElementById("rrPrbDbSel").value = String(dNum);
        return runWorkloadProbe("mixed_rw");
      }
    });

    const on = (id, ev, fn) => { const el = root.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrPrfRefBtn", "click", () => refreshPerfOverview(true));
    on("rrPrfAutoSel", "change", (e) => { liveSyncSec = Number(e.target.value || 0); startLiveSyncTimer(); });
    on("rrPrfQuickProbeBtn", "click", () => runWorkloadProbe("mixed_rw"));
    on("rrPrbRunBtn", "click", () => runWorkloadProbe());
    on("rrPrbCntRng", "input", (e) => { document.getElementById("rrPrbCntVal").textContent = e.target.value; });
    on("rrPrbConcRng", "input", (e) => { document.getElementById("rrPrbConcVal").textContent = e.target.value; });

    on("rrPrfDbPrev", "click", () => { dbSwipeDir = "right"; dbSwipeIdx--; renderDbSwipeCard(); });
    on("rrPrfDbNext", "click", () => { dbSwipeDir = "left"; dbSwipeIdx++; renderDbSwipeCard(); });
    const deck = root.querySelector("#rrPrfDbDeck");
    if (deck) {
      deck.addEventListener("touchstart", (e) => { swipeTouchX = e.touches && e.touches[0] ? e.touches[0].clientX : null; }, { passive: true });
      deck.addEventListener("touchend", (e) => {
        if (swipeTouchX === null) return;
        const dx = (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : swipeTouchX) - swipeTouchX;
        swipeTouchX = null;
        if (Math.abs(dx) > 40) { dbSwipeDir = dx < 0 ? "left" : "right"; dbSwipeIdx += dx < 0 ? 1 : -1; renderDbSwipeCard(); }
      }, { passive: true });
    }

    on("rrPrfResetBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/reset-metrics", { method: "POST" }); window.toast("Rolling latency metrics reset!", { type: "info" }); refreshPerfOverview(false); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPrfExportBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/export");
        const blob = new Blob([JSON.stringify(r.report, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = r.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        window.toast("Exported Performance Report JSON!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrSlRefBtn", "click", loadSlowlog);
    on("rrSlClrBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try { await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/slowlog/reset", { method: "POST" }); window.toast("Redis slowlog cleared!", { type: "success" }); loadSlowlog(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrInsRunBtn", "click", () => runDbAnalyze());
    on("rrHcFlushBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/perf/hotcache/flush", { method: "POST" });
        window.toast("Flushed " + (r.clearedKeys || 0) + " cached key(s) from Hub HotCache!", { type: "success" });
        refreshPerfOverview(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPromRefBtn", "click", loadPrometheus);
    on("rrPromCopyBtn", "click", () => { if (typeof window.copyText === "function") window.copyText(promCache || ""); });
    on("rrPromDlBtn", "click", () => {
      const blob = new Blob([promCache || ""], { type: "text/plain" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "redrelay-metrics-" + Date.now() + ".prom"; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  }

  // Override legacy loadPerfCenter so opening Performance tab always mounts v5.1 Studio
  window.loadPerfCenter = async function v51LoadPerfStudio() {
    await refreshPerfOverview(true);
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "perf") window.loadPerfCenter();
  }, 120);
})();


