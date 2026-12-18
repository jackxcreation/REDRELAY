(function () {
  "use strict";

  let mounted = false;
  let overviewCache = null;
  let experienceMode = "hybrid"; // beginner | hybrid | pro
  let alertSoundOn = false;
  let autoSyncSec = 5;
  let autoSyncTimer = null;
  let quickLang = "sdk";
  let opsSeries = [];
  let memSeries = [];
  let rttSeries = [];
  let revealObserver = null;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? ""));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");
  const fmtUptime = (s) => (typeof window.fmtUptime === "function" ? window.fmtUptime(s) : String(s || 0) + "s");

  const IC = {
    bolt: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    shield: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    db: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    key: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>',
    bell: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    sync: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    cpu: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/></svg>',
    cloud: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
    term: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
    pulse: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
    save: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/></svg>',
    dl: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>'
  };

  function scoreRingSvg(score, grade) {
    const r = 32, circ = 2 * Math.PI * r;
    const pct = Math.max(0, Math.min(100, Number(score || 100)));
    const offset = circ - (pct / 100) * circ;
    const col = pct >= 85 ? "#10b981" : pct >= 65 ? "#f59e0b" : "#ef4444";
    return '<div class="rr-sec-ring"><svg viewBox="0 0 78 78" aria-hidden="true"><circle cx="39" cy="39" r="' + r + '" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="6"/><circle cx="39" cy="39" r="' + r + '" fill="none" stroke="' + col + '" stroke-width="6" stroke-linecap="round" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/></svg><div class="rr-sec-ring-txt"><span>' + esc(grade || "A+") + "</span><small>" + pct + "%</small></div></div>";
  }

  function playSubtleChime(isCrit) {
    if (!alertSoundOn) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = isCrit ? "sawtooth" : "sine";
      osc.frequency.setValueAtTime(isCrit ? 640 : 520, ctx.currentTime);
      gain.gain.setValueAtTime(0.05, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.26);
    } catch {}
  }

  function initScrollChoreography(root) {
    // 1. Top Neon Scroll Progress Laser
    if (!document.getElementById("rrOvScrollProg")) {
      const barWrap = document.createElement("div");
      barWrap.id = "rrOvScrollProg";
      barWrap.className = "rr-ov-scroll-progress";
      barWrap.innerHTML = '<div class="rr-ov-scroll-bar" id="rrOvScrollBar"></div>';
      document.body.appendChild(barWrap);

      const updateScroll = () => {
        const tab = document.getElementById("tab-overview");
        const onOv = tab && !tab.classList.contains("hidden");
        barWrap.classList.toggle("active", Boolean(onOv));
        if (!onOv) return;
        const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        const pct = Math.min(100, Math.max(0, (window.scrollY / max) * 100));
        const fill = document.getElementById("rrOvScrollBar");
        if (fill) fill.style.width = pct.toFixed(1) + "%";
      };
      window.addEventListener("scroll", updateScroll, { passive: true });
      window.addEventListener("resize", updateScroll, { passive: true });
      setTimeout(updateScroll, 150);
    }

    // 2. Home-Page IntersectionObserver Scroll Reveal with Stagger Delay
    const nodes = root.querySelectorAll("[data-ov-reveal]");
    if (typeof IntersectionObserver !== "function") {
      nodes.forEach((n) => n.classList.add("is-visible"));
      return;
    }
    if (revealObserver) revealObserver.disconnect();
    revealObserver = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) {
          const delay = Number(en.target.getAttribute("data-ov-delay") || 0);
          if (delay > 0) setTimeout(() => en.target.classList.add("is-visible"), delay);
          else en.target.classList.add("is-visible");
          revealObserver.unobserve(en.target);
        }
      });
    }, { threshold: 0.08, rootMargin: "0px 0px -24px 0px" });

    nodes.forEach((n) => revealObserver.observe(n));
  }

  function openCryptographicUriReveal(rawToken, uri, envLine) {
    const old = document.getElementById("rrOvUriModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrOvUriModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>' + IC.key + ' Instant Scoped REDRELAY_URI Generated</h3><button type="button" class="btn btn-ghost btn-sm" id="rrOuClose">✕</button></div>' +
        '<div class="alert alert-ok">Shown once &amp; HMAC-SHA256 hashed in MongoDB. Paste this single line into your backend <code>.env</code>!</div>' +
        '<div class="rr-tok-reveal-glow mb-12" id="rrOuEnv"></div>' +
        '<div class="flex gap-8 wrap"><button type="button" class="btn" style="flex:2;" id="rrOuCopyEnv">Copy .env Line</button><button type="button" class="btn btn-cyan" style="flex:1;" id="rrOuCopyTok">Copy Raw jrt_</button></div>' +
      "</div>";
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
    m.querySelector("#rrOuClose").addEventListener("click", () => m.remove());
    m.querySelector("#rrOuCopyEnv").addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(envLine); });
    m.querySelector("#rrOuCopyTok").addEventListener("click", () => { if (typeof window.copyText === "function") window.copyText(rawToken); });

    const box = m.querySelector("#rrOuEnv");
    const target = String(envLine || ("REDRELAY_URI=" + uri));
    const chars = "abcdef0123456789_";
    let step = 0;
    const tmr = setInterval(() => {
      step++;
      const rev = Math.floor((step / 12) * target.length);
      let s = target.slice(0, rev);
      for (let i = rev; i < Math.min(target.length, rev + 16); i++) s += chars[(i * 5 + step * 3) % chars.length];
      box.textContent = step >= 12 ? target : s;
      if (step >= 12) clearInterval(tmr);
    }, 30);
  }

  function mountOverviewStudio() {
    const tab = document.getElementById("tab-overview");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-ov-upgraded");

    const root = document.createElement("div");
    root.id = "rrOvProRoot";
    root.innerHTML =
      // 1. FLOATING SECTION JUMP & EXPERIENCE MODE BAR
      '<div class="rr-ov-jump-bar" data-ov-reveal="up">' +
        '<div class="rr-ov-jump-pills">' +
          '<button type="button" class="rr-ov-jpill active" data-ov-jump="ovSecHero">Hero</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecAlerts">Live Alerts</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecKpis">KPIs</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecCharts">Charts</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecSandbox">Sandbox</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecDoctor">Doctor</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecDbs">32 DBs</button>' +
          '<button type="button" class="rr-ov-jpill" data-ov-jump="ovSecLaunch">Studios</button>' +
        "</div>" +
        '<div class="flex items-center gap-8 wrap">' +
          '<div class="rr-ov-mode-seg" role="group" aria-label="Experience Mode">' +
            '<button type="button" class="rr-ov-mode-btn" data-ov-mode="beginner">Beginner</button>' +
            '<button type="button" class="rr-ov-mode-btn active" data-ov-mode="hybrid">Hybrid</button>' +
            '<button type="button" class="rr-ov-mode-btn" data-ov-mode="pro">Pro Ops</button>' +
          "</div>" +
          '<button type="button" class="btn btn-ghost btn-xs" id="rrOvSoundBtn" title="Toggle Alert Chime">🔕 Sound: OFF</button>' +
        "</div>" +
      "</div>" +

      // 2. HERO EXECUTIVE COMMAND BANNER
      '<div id="ovSecHero" class="rr-ov-hero" data-ov-reveal="scale">' +
        '<div class="rr-flt-hero-grid">' +
          '<div class="rr-flt-hero-left">' +
            '<div id="rrOvRingHost">' + scoreRingSvg(100, "A+") + "</div>" +
            "<div>" +
              '<div class="flex items-center gap-8 wrap">' +
                '<span class="badge b-brand">REDRELAY OVERVIEW STUDIO v5.2</span>' +
                '<span class="rr-live-sync-pill"><i></i><span id="rrOvHeroBeacon">CONNECTING...</span></span>' +
                '<span class="badge b-purple mono" id="rrOvHeroSyncBadge">Sync --ms</span>' +
              "</div>" +
              '<h3 id="rrOvHeroTitle">Welcome back — Your Zero-Port Cloud Redis Command Center</h3>' +
              '<p id="rrOvHeroSub">Monitor live Redis throughput, test keys in the interactive sandbox, verify 8-point survival health, and control your entire edge &amp; cloud fleet from one screen.</p>' +
            "</div>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrOvPingBtn">' + IC.bolt + " Live Ping</button>" +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrOvQuickUriBtn">' + IC.key + " Quick URI</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrOvDocTopBtn">' + IC.shield + " Run Doctor</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrOvBgsaveBtn">' + IC.save + " BGSAVE</button>" +
            '<select id="rrOvAutoSel" style="width:112px;min-height:34px;font-size:12px;" aria-label="Auto Sync"><option value="0">Sync: Off</option><option value="3">Live: 3s</option><option value="5" selected>Live: 5s</option><option value="10">Live: 10s</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrOvExportBtn">' + IC.dl + " Export</button>" +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrOvRefBtn" title="Refresh All" aria-label="Refresh">' + IC.sync + "</button>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 3. ANIMATED LIVE ALERT TICKER & INCIDENT STRIP
      '<div id="ovSecAlerts" class="rr-ov-alert-strip" data-ov-reveal="up" data-ov-delay="40">' +
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<span class="badge b-green" id="rrOvAlBadge">' + IC.bell + " ALL SENSORS NOMINAL</span>" +
            '<strong id="rrOvAlHeadline" style="font-size:13.5px;">Zero open critical incidents across your fleet.</strong>' +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrOvTestAlertBtn">⚡ Test Animated Alert</button>' +
            '<button type="button" class="btn btn-cyan btn-xs hidden" id="rrOvResAllAlBtn">✓ Resolve All</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-nav="alerts">Open Alert Center →</button>' +
          "</div>" +
        "</div>" +
        '<div id="rrOvAlItemsMount"></div>' +
      "</div>" +

      // 4. INTERACTIVE QUICKSTART ONBOARDING STUDIO (Shown in Beginner & Hybrid modes)
      '<div id="ovSecOnboard" class="card mb-14" data-ov-reveal="up" data-ov-delay="60">' +
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<span class="card-title" style="margin:0;">🚀 Quickstart Launchpad &amp; Guided Onboarding</span>' +
            '<span class="badge b-cyan mono" id="rrOvOnbBadge">0 / 6 DONE</span>' +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ov-nav="guide">Illustrated Setup Guides</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrOvLinkNodeBtn">+ Link Device</button>' +
          "</div>" +
        "</div>" +
        '<div class="bar-bg mt-10"><div class="bar-fill" id="rrOvOnbBar" style="width:0%"></div></div>' +
        '<div class="rr-ov-onb-grid" id="rrOvOnbGrid"></div>' +
      "</div>" +

      // 5. 8-CELL EXECUTIVE KPI MATRIX
      '<div id="ovSecKpis" class="rr-ov-kpi-grid" data-ov-reveal="up" data-ov-delay="80">' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Redis Memory</span><span class="badge b-green" id="rrOvMemPctB">0%</span></div><div class="rr-ov-kpi-val" id="rrOvKpiMem">--</div><div class="rr-ov-kpi-sub" id="rrOvKpiMemSub">Max: -- · Peak: --</div><div class="bar-bg mt-6"><div class="bar-fill" id="rrOvMemBar" style="width:0%"></div></div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Throughput &amp; RTT</span><span class="badge b-cyan" id="rrOvRttB">--</span></div><div class="rr-ov-kpi-val" id="rrOvKpiOps">0 ops/s</div><div class="rr-ov-kpi-sub" id="rrOvKpiOpsSub">P50: -- · P95: --</div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Cache &amp; HotCache</span><span class="badge b-purple" id="rrOvHcB">HC --</span></div><div class="rr-ov-kpi-val" id="rrOvKpiHit">100%</div><div class="rr-ov-kpi-sub" id="rrOvKpiHitSub">Hits: 0 · Miss: 0</div><div class="bar-bg mt-6"><div class="bar-fill" id="rrOvHitBar" style="width:100%"></div></div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Keys &amp; Active DBs</span><span class="badge b-cyan" id="rrOvDbsB">0/32</span></div><div class="rr-ov-kpi-val" id="rrOvKpiKeys">0</div><div class="rr-ov-kpi-sub" id="rrOvKpiEvSub">Exp: 0 · Evict: 0</div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Multi-Platform Fleet</span><span class="badge b-green" id="rrOvFltB">0/0</span></div><div class="rr-ov-kpi-val" id="rrOvKpiFlt">0 Online</div><div class="rr-ov-kpi-sub" id="rrOvKpiFltSub">Ph · PC · Render · GH</div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Connected Apps</span><span class="badge b-cyan">LIVE WS</span></div><div class="rr-ov-kpi-val" id="rrOvKpiApps">0</div><div class="rr-ov-kpi-sub" id="rrOvKpiAppsSub">No active sockets</div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Incidents &amp; Errors</span><span class="badge b-amber">24H</span></div><div class="rr-ov-kpi-val" id="rrOvKpiAl">0 open</div><div class="rr-ov-kpi-sub" id="rrOvKpiErr24">24h Errors: 0</div></div>' +
        '<div class="rr-ov-kpi"><div class="rr-ov-kpi-head"><span>Hub &amp; Mongo Atlas</span><span class="badge b-green" id="rrOvHubB">READY</span></div><div class="rr-ov-kpi-val" id="rrOvKpiHub">v3.0.0</div><div class="rr-ov-kpi-sub" id="rrOvKpiHubSub">Up -- · RSS --M</div></div>' +
      "</div>" +

      // 6. LIVE DUAL NEON CHARTS + BESPOKE ANIMATED ARCHITECTURE PIPELINE
      '<div id="ovSecCharts" class="grid grid-2 mb-14">' +
        '<div class="card" data-ov-reveal="left">' +
          '<div class="card-title"><span>' + IC.pulse + ' Live Throughput Stream (Ops/sec)</span><span class="badge b-cyan" id="rrOvOpsPeakB">LIVE</span></div>' +
          '<div class="rr-ov-chart-box"><canvas id="rrOvOpsCanvas"></canvas></div>' +
        "</div>" +
        '<div class="card" data-ov-reveal="right">' +
          '<div class="card-title"><span>' + IC.cpu + ' Redis Memory Footprint (MB)</span><span class="badge b-purple" id="rrOvMemPeakB">LIVE</span></div>' +
          '<div class="rr-ov-chart-box"><canvas id="rrOvMemCanvas"></canvas></div>' +
        "</div>" +
      "</div>" +

      '<div class="rr-ov-arch-box" data-ov-reveal="scale"><img src="/assets/overview-command.svg" alt="RedRelay Zero-Port App to Hub to Edge Fleet Architecture" loading="lazy" /></div>' +

      // 7. INTERACTIVE MINI REDIS SANDBOX + PERMANENT ENDPOINTS & QUICK SDK
      '<div id="ovSecSandbox" class="grid grid-2 mb-14">' +
        '<div class="card" data-ov-reveal="left">' +
          '<div class="card-title"><span>' + IC.term + ' Live Mini Redis Sandbox (Test in 2 Seconds!)</span><span class="badge b-green">REAL REDIS</span></div>' +
          '<div class="grid grid-3" style="gap:8px;">' +
            '<div class="field"><label>DB (0–31)</label><input id="rrSbDb" type="number" min="0" max="31" value="0" /></div>' +
            '<div class="field"><label>Key Name</label><input id="rrSbKey" class="mono" value="hello:redrelay" /></div>' +
            '<div class="field"><label>TTL (sec, 0=∞)</label><input id="rrSbTtl" type="number" min="0" max="86400" value="300" /></div>' +
          "</div>" +
          '<div class="field"><label>Value (for SET)</label><input id="rrSbVal" class="mono" value="{\\"status\\":\\"live\\",\\"engine\\":\\"RedRelay\\"}" /></div>' +
          '<div class="flex gap-6 wrap mb-10">' +
            '<button type="button" class="btn btn-sm" data-sb-op="SET">SET Key</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" data-sb-op="GET">GET Key</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-sb-op="INCR">INCR +1</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-sb-op="DEL">DEL</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-nav="browser">Open Data Browser →</button>' +
          "</div>" +
          '<div id="rrSbOut" class="code-box" style="min-height:84px;">Click SET Key or GET Key to verify real end-to-end execution on your active node.</div>' +
        "</div>" +
        '<div class="card" data-ov-reveal="right">' +
          '<div class="card-title"><span>' + IC.key + ' Permanent Endpoints &amp; 1-Line SDK Quickstart</span><button type="button" class="btn btn-cyan btn-xs" id="rrOvGenUriBtn2">⚡ Generate Scoped URI</button></div>' +
          '<div class="rr-tok-uri-strip mb-8"><code id="rrOvEpUri">redrelay://...</code><button type="button" class="btn btn-cyan btn-xs" data-ov-copy="rrOvEpUri">Copy</button></div>' +
          '<div class="rr-tok-uri-strip mb-8"><code id="rrOvEpHttps">https://...</code><button type="button" class="btn btn-ghost btn-xs" data-ov-copy="rrOvEpHttps">Copy</button></div>' +
          '<div class="chips mb-8" id="rrOvLangChips">' +
            '<button type="button" class="chip active" data-ov-lang="sdk">Node SDK</button>' +
            '<button type="button" class="chip" data-ov-lang="next">Next.js</button>' +
            '<button type="button" class="chip" data-ov-lang="py">Python</button>' +
            '<button type="button" class="chip" data-ov-lang="curl">cURL</button>' +
          "</div>" +
          '<div id="rrOvCodeBox" class="code-box" style="min-height:112px;"></div>' +
        "</div>" +
      "</div>" +

      // 8. 8-POINT CONNECTION DOCTOR + 4-STAGE WATERFALL + LOCAL QUICK BENCH
      '<div id="ovSecDoctor" class="grid grid-2 mb-14">' +
        '<div class="card" data-ov-reveal="left">' +
          '<div class="card-title"><span>' + IC.shield + ' 8-Point Connection &amp; Survival Doctor <span class="badge b-cyan" id="rrOvDocBadge">--</span></span><button type="button" class="btn btn-cyan btn-xs" id="rrOvRunDocBtn">' + IC.bolt + " Run Doctor</button></div>" +
          '<div id="rrOvDocBox" class="muted text-xs">Loading live security &amp; readiness posture...</div>' +
        "</div>" +
        '<div class="card" data-ov-reveal="right">' +
          '<div class="card-title"><span>🌊 Live 4-Stage Latency Waterfall &amp; Edge Hardware</span><button type="button" class="btn btn-ghost btn-xs" data-ov-nav="perf">Perf Studio →</button></div>' +
          '<div class="rr-flt-mgrid mb-10" id="rrOvHwGrid"></div>' +
          '<div id="rrOvWfBox" style="max-height:190px;overflow-y:auto;" class="muted text-xs">Run Live Ping or SDK traffic to inspect Hub / Net / Agent / Redis ms stages.</div>' +
        "</div>" +
      "</div>" +

      // 9. 32-DB MINI HEATMAP + FLEET PULSE + PERSONAL SCRATCHPAD & UNIFIED FEED
      '<div id="ovSecDbs" class="card mb-14" data-ov-reveal="up">' +
        '<div class="flex justify-between items-center wrap gap-8 mb-8">' +
          '<span class="card-title" style="margin:0;">' + IC.db + ' 32-Database Live Keyspace Strip (Click any DB to browse)</span>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-ov-nav="dbs">Open 32-DB Studio →</button>' +
        "</div>" +
        '<div class="rr-db-heatmap" id="rrOvDbStrip"></div>' +
      "</div>" +

      '<div id="ovSecLaunch" class="card mb-14" data-ov-reveal="up">' +
        '<div class="card-title"><span>All Pro Studios — 1-Click Command Launchpad</span><span class="badge b-purple">10 MODULES</span></div>' +
        '<div class="rr-ov-launchpad">' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="perf">' + IC.pulse + '<strong>Performance Studio</strong><span>6-Workload Probe &amp; Slowlog</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="devices">' + IC.cpu + '<strong>Devices &amp; Fleet</strong><span>Health Rings &amp; HA Failover</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="render">' + IC.cloud + '<strong>Render Cloud</strong><span>Keep-Alive &amp; Blueprints</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="github">' + IC.cloud + '<strong>GitHub Workflows</strong><span>Blue-Green A/B &amp; OpLog</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="apps">' + IC.shield + '<strong>Connected Apps</strong><span>Exact WS Ping &amp; IP Firewall</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="dbs">' + IC.key + '<strong>Tokens &amp; 32 DBs</strong><span>Scoped jrt_ &amp; Swipe Deck</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="browser">' + IC.db + '<strong>Data Browser Pro</strong><span>3-Pane Tree, JWT &amp; Diff</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="cli">' + IC.term + '<strong>Web CLI Studio</strong><span>Multi-Tab, Safe Mode &amp; Bench</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="backups">' + IC.save + '<strong>Backups &amp; DR</strong><span>AES-GCM RRB3 &amp; Cloud Snaps</span></button>' +
          '<button type="button" class="rr-ov-tile" data-ov-nav="logs">' + IC.bell + '<strong>Logs &amp; Errors</strong><span>Histogram &amp; Request Tracer</span></button>' +
        "</div>" +
      "</div>" +

      '<div class="grid grid-2 mb-14">' +
        '<div class="card" data-ov-reveal="left">' +
          '<div class="card-title"><span>Unified Activity &amp; Error Timeline</span><button type="button" class="btn btn-ghost btn-xs" data-ov-nav="logs">Full Logs →</button></div>' +
          '<div id="rrOvFeedBox" style="max-height:240px;overflow-y:auto;" class="muted text-xs">Loading activity timeline...</div>' +
        "</div>" +
        '<div class="card" data-ov-reveal="right">' +
          '<div class="card-title"><span>Cloud-Synced Ops Scratchpad Note</span><button type="button" class="btn btn-cyan btn-xs" id="rrOvSaveNoteBtn">Save Note</button></div>' +
          '<textarea id="rrOvNoteTa" rows="6" class="mono" placeholder="Keep your quick Redis commands, Render URLs, or deployment notes synced in MongoDB..."></textarea>' +
          '<div class="muted text-xs mt-6">Synced to your account in MongoDB Atlas (never store raw passwords here).</div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindEvents(root);
    initScrollChoreography(root);
    startAutoSync();
  }

  function drawMiniChart(canvasId, series, stroke, fillTop, unit) {
    const c = document.getElementById(canvasId);
    if (!c || c.clientWidth === 0) return;
    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth, h = c.clientHeight || 172;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    if (!series.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText("Collecting live " + unit + " telemetry...", w / 2, h / 2);
      return;
    }
    const maxV = Math.max(5, ...series) * 1.2;
    const padL = 36, padR = 10, padT = 12, padB = 18;
    const gw = Math.max(40, w - padL - padR), gh = Math.max(40, h - padT - padB);

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.13)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(Math.round(maxV - (maxV / 2) * i) + unit, 2, y + 3);
    }

    const step = series.length > 1 ? gw / (series.length - 1) : gw;
    ctx.beginPath();
    series.forEach((v, i) => {
      const x = padL + (series.length > 1 ? i * step : gw / 2);
      const y = padT + gh - (v / maxV) * gh;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 2.4;
    ctx.stroke();

    if (series.length > 1) {
      ctx.lineTo(padL + gw, padT + gh);
      ctx.lineTo(padL, padT + gh);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, padT, 0, padT + gh);
      g.addColorStop(0, fillTop);
      g.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = g;
      ctx.fill();
    }
  }

  function renderQuickCode() {
    const box = document.getElementById("rrOvCodeBox");
    if (!box || !overviewCache || !overviewCache.activeNode) return;
    const ep = overviewCache.activeNode.endpoints;
    const snips = {
      sdk: 'const { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis(); // reads REDRELAY_URI\nawait redis.set("hello", "world", "EX", 3600);\nconsole.log(await redis.get("hello"));',
      next: '// lib/redis.js (Next.js / Serverless Singleton)\nconst { RedRelayIORedis } = require("redrelay-sdk");\nexport const redis = globalThis.rr || (globalThis.rr = new RedRelayIORedis(process.env.REDRELAY_URI));',
      py: 'import requests\nr = requests.post("' + ep.httpsUrl + '", headers={"Authorization":"Bearer <JRT_TOKEN>"}, json=["PING"])\nprint(r.json())',
      curl: 'curl -X POST "' + ep.httpsUrl + '" \\\n  -H "Authorization: Bearer <JRT_TOKEN>" \\\n  -H "Content-Type: application/json" \\\n  -d \'["PING"]\''
    };
    box.textContent = snips[quickLang] || snips.sdk;
  }

  function applyExperienceModeUi() {
    document.querySelectorAll("[data-ov-mode]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-ov-mode") === experienceMode));
    const onb = document.getElementById("ovSecOnboard");
    if (onb) onb.classList.toggle("hidden", experienceMode === "pro");
  }

  function hydrateOverviewUi() {
    if (!overviewCache) return;
    const h = overviewCache.health || { score: 100, grade: "A+", checks: [] };
    const hub = overviewCache.hub || {};
    const an = overviewCache.activeNode;
    const flt = overviewCache.fleet || {};
    const als = overviewCache.alerts || { openCount: 0, criticalCount: 0, warnCount: 0, items: [] };
    const lat = overviewCache.latency || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    // Hero
    const rh = document.getElementById("rrOvRingHost");
    if (rh) rh.innerHTML = scoreRingSvg(h.score, h.grade);
    setTxt("rrOvHeroBeacon", an ? (an.online ? ("ONLINE · " + an.nodeName) : ("OFFLINE · " + an.nodeName)) : "NO DEVICE LINKED");
    setTxt("rrOvHeroSyncBadge", "Sync " + overviewCache.syncMs + "ms · Atlas " + (hub.dbConnected ? "OK" : "ERR"));
    setTxt("rrOvHeroTitle", "Welcome back, @" + (overviewCache.user && overviewCache.user.username || "operator") + " — RedRelay Live Command");

    // Live Animated Alert Strip
    const strip = document.getElementById("ovSecAlerts");
    const alB = document.getElementById("rrOvAlBadge");
    const alH = document.getElementById("rrOvAlHeadline");
    const resAllBtn = document.getElementById("rrOvResAllAlBtn");
    const alMount = document.getElementById("rrOvAlItemsMount");
    if (strip) {
      strip.classList.toggle("has-crit", als.criticalCount > 0);
      strip.classList.toggle("has-warn", als.criticalCount === 0 && als.openCount > 0);
    }
    if (alB) {
      alB.className = "badge " + (als.criticalCount > 0 ? "b-red" : als.openCount > 0 ? "b-amber" : "b-green");
      alB.innerHTML = IC.bell + " " + (als.criticalCount > 0 ? (als.criticalCount + " CRITICAL") : als.openCount > 0 ? (als.openCount + " ACTIVE ALERTS") : "ALL SENSORS NOMINAL");
    }
    if (alH) alH.textContent = als.openCount > 0 ? (als.openCount + " open incident(s) detected — triage or resolve inline below.") : "Zero open incidents across your connected edge & cloud fleet.";
    if (resAllBtn) resAllBtn.classList.toggle("hidden", als.openCount === 0);
    if (alMount) {
      alMount.innerHTML = (als.items || []).slice(0, 4).map((a) =>
        '<div class="rr-ov-alert-item">' +
          '<div class="flex items-center gap-6 wrap"><span class="badge ' + (a.severity === "critical" ? "b-red" : "b-amber") + '">' + esc(String(a.severity).toUpperCase()) + '</span><strong>' + esc(a.title) + '</strong><span class="muted text-xs mono">' + esc(a.message) + "</span></div>" +
          '<div class="flex gap-4"><button type="button" class="btn btn-ghost btn-xs" data-ov-ack="' + esc(a.id) + '" data-ov-anid="' + esc(a.nodeId) + '">Ack</button><button type="button" class="btn btn-cyan btn-xs" data-ov-res="' + esc(a.id) + '" data-ov-anid="' + esc(a.nodeId) + '">Resolve</button></div>' +
        "</div>"
      ).join("");
    }

    // Onboarding Steps
    const onb = overviewCache.onboarding || { completed: 0, total: 6, pct: 0, steps: [] };
    setTxt("rrOvOnbBadge", onb.completed + " / " + onb.total + " DONE (" + onb.pct + "%)");
    const obBar = document.getElementById("rrOvOnbBar");
    if (obBar) obBar.style.width = onb.pct + "%";
    const obGrid = document.getElementById("rrOvOnbGrid");
    if (obGrid) {
      obGrid.innerHTML = (onb.steps || []).map((st, i) =>
        '<div class="rr-ov-onb-step' + (st.done ? " done" : "") + '">' +
          '<div><div class="flex justify-between items-center mb-4"><strong style="font-size:12.5px;">' + (st.done ? "✓ " : ((i + 1) + ". ")) + esc(st.title) + '</strong><span class="badge ' + (st.done ? "b-green" : "b-amber") + '">' + (st.done ? "READY" : "NEXT") + '</span></div><div class="muted text-xs">' + esc(st.desc) + "</div></div>" +
          (!st.done ? ('<button type="button" class="btn btn-cyan btn-xs" data-onb-act="' + esc(st.target) + '">' + esc(st.actionLabel) + " →</button>") : "") +
        "</div>"
      ).join("");
    }

    // 8 KPIs
    if (an) {
      const r = an.redis;
      setTxt("rrOvMemPctB", r.usedPct + "%");
      setTxt("rrOvKpiMem", r.usedMemoryHuman);
      setTxt("rrOvKpiMemSub", "Max: " + r.maxMemoryHuman + " · Peak: " + r.peakMemoryHuman);
      const mb = document.getElementById("rrOvMemBar"); if (mb) mb.style.width = r.usedPct + "%";

      setTxt("rrOvKpiOps", r.opsPerSec + " ops/s");
      const rtt = lat && lat.hub_agent_rtt_ms;
      setTxt("rrOvRttB", rtt ? (rtt.p50 + "ms P50") : "LIVE");
      setTxt("rrOvKpiOpsSub", rtt ? ("P50: " + rtt.p50 + "ms · P95: " + rtt.p95 + "ms") : ("Total Cmds: " + r.totalCommandsProcessed.toLocaleString()));

      setTxt("rrOvKpiHit", r.hitRate + "%");
      setTxt("rrOvHcB", "HC " + (hub.hotCacheHitPct ?? 100) + "%");
      setTxt("rrOvKpiHitSub", "Hits: " + r.keyspaceHits.toLocaleString() + " · Miss: " + r.keyspaceMisses.toLocaleString());
      const hb = document.getElementById("rrOvHitBar"); if (hb) hb.style.width = Math.min(100, r.hitRate) + "%";

      setTxt("rrOvKpiKeys", r.totalKeys.toLocaleString());
      setTxt("rrOvDbsB", r.activeDbs + "/32");
      setTxt("rrOvKpiEvSub", "Exp: " + r.expiredKeys + " · Evict: " + r.evictedKeys);

      setTxt("rrOvEpUri", an.endpoints.maskedUri);
      setTxt("rrOvEpHttps", an.endpoints.httpsUrl);

      // Push live samples into charts
      opsSeries.push(r.opsPerSec); if (opsSeries.length > 30) opsSeries.shift();
      const memMb = Number(((r.usedMemoryBytes || 0) / (1024 * 1024)).toFixed(2));
      memSeries.push(memMb); if (memSeries.length > 30) memSeries.shift();
      setTxt("rrOvOpsPeakB", "PEAK " + Math.max(...opsSeries, 0) + "/s");
      setTxt("rrOvMemPeakB", r.usedMemoryHuman);

      // Hardware 4-tile grid
      const hw = an.hardware;
      const hwEl = document.getElementById("rrOvHwGrid");
      if (hwEl) {
        hwEl.innerHTML =
          '<div class="rr-flt-mtile"><span>Battery / Temp</span><strong>' + (hw.batPct != null ? (hw.batPct + "%" + (hw.charging ? " ⚡" : "")) : "AC/Cloud") + " · " + (hw.tempC != null ? hw.tempC + "°C" : "--") + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>CPU / RAM</span><strong>' + (hw.cpuPct != null ? hw.cpuPct + "%" : "--") + " · " + (hw.memPct != null ? hw.memPct + "%" : "--") + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>Network / IP</span><strong>' + esc(hw.operator || hw.transport) + (hw.ip ? (" · " + esc(hw.ip)) : "") + "</strong></div>" +
          '<div class="rr-flt-mtile"><span>Data Today / Up</span><strong>' + fmtBytes(hw.dataTodayBytes) + " · " + fmtUptime(hw.uptimeSec) + "</strong></div>";
      }
    }

    setTxt("rrOvFltB", (flt.onlineNodes || 0) + "/" + (flt.totalNodes || 0));
    setTxt("rrOvKpiFlt", (flt.onlineNodes || 0) + " Online");
    const bp = flt.byPlatform || {};
    setTxt("rrOvKpiFltSub", (bp.termux || 0) + " Ph · " + (bp.pc || 0) + " PC · " + (bp.render || 0) + " Ren · " + (bp.github || 0) + " GH");

    const apps = overviewCache.apps || { count: 0, list: [] };
    setTxt("rrOvKpiApps", String(apps.count || 0));
    setTxt("rrOvKpiAppsSub", apps.list.length ? ("Top: " + apps.list[0].app + " (DB " + apps.list[0].db + ")") : "No active sockets");

    setTxt("rrOvKpiAl", (als.openCount || 0) + " open");
    setTxt("rrOvKpiErr24", "24h Errors: " + (als.errorCount24h || 0));

    setTxt("rrOvHubB", hub.dbConnected ? "ATLAS OK" : "DEGRADED");
    setTxt("rrOvKpiHub", "v" + (hub.version || "3.0.0"));
    setTxt("rrOvKpiHubSub", "Up " + fmtUptime(hub.uptimeSec || 0) + " · RSS " + (hub.rssMb || 0) + "M");

    // Doctor posture checks
    setTxt("rrOvDocBadge", h.score + "% " + h.grade);
    const docBox = document.getElementById("rrOvDocBox");
    if (docBox) {
      docBox.innerHTML = (h.checks || []).map((c) =>
        '<div class="rr-tok-check-row"><span>' + (c.ok ? "✅ " : "⚠️ ") + esc(c.label) + '</span><span class="flex items-center gap-6"><strong class="mono">' + esc(c.detail) + '</strong>' + (!c.ok && c.target ? ('<button type="button" class="btn btn-ghost btn-xs" data-ov-nav="' + esc(c.target) + '">Fix →</button>') : "") + "</span></div>"
      ).join("");
    }

    // Waterfalls
    const wfBox = document.getElementById("rrOvWfBox");
    if (wfBox) {
      const wfs = (lat && lat.waterfalls) ? lat.waterfalls.slice(0, 5) : [];
      wfBox.innerHTML = wfs.length
        ? wfs.map((w) => {
          const tot = Math.max(0.5, Number(w.hub_agent_rtt_ms || 1));
          const hb = Number(w.hub_processing_ms || 0.4), rm = Number(w.redis_ms || 0.3), ag = Math.max(0, Number(w.agent_processing_ms || 0.6) - rm), nt = Math.max(0, tot - hb - ag - rm);
          return '<div class="rr-wf-row"><div class="flex justify-between"><strong>' + esc(w.opType || "CMD") + "</strong><span>" + tot.toFixed(1) + 'ms</span></div><div class="rr-wf-track"><i class="w-hub" style="width:' + Math.max(4, Math.round((hb / tot) * 100)) + '%"></i><i class="w-net" style="width:' + Math.max(8, Math.round((nt / tot) * 100)) + '%"></i><i class="w-ag" style="width:' + Math.max(4, Math.round((ag / tot) * 100)) + '%"></i><i class="w-red" style="width:' + Math.max(4, Math.round((rm / tot) * 100)) + '%"></i></div></div>';
        }).join("")
        : '<div class="muted text-xs">Click Live Ping to measure real 4-stage request timing.</div>';
    }

    // 32-DB Strip
    const dbStrip = document.getElementById("rrOvDbStrip");
    if (dbStrip) {
      dbStrip.innerHTML = (overviewCache.dbs || []).map((d) =>
        '<button type="button" class="rr-hm-cell' + (d.keys > 0 ? " has-keys" : d.configured ? " is-cfg" : "") + '" data-ov-db="' + d.db + '" title="DB ' + d.db + " — " + esc(d.name) + " (" + d.keys + ' keys)">D' + d.db + "<small>" + d.keys + "</small></button>"
      ).join("");
    }

    // Unified Feed & Scratchpad
    const feedBox = document.getElementById("rrOvFeedBox");
    if (feedBox) {
      const feed = overviewCache.feed || [];
      feedBox.innerHTML = feed.length
        ? feed.map((f) => '<div class="rr-tok-check-row"><div><span class="badge ' + (f.kind === "error" ? "b-red" : "b-cyan") + '">' + esc(f.tag) + '</span> <strong class="mono">' + esc(f.title) + '</strong><div class="muted text-xs mt-2">' + esc(f.message) + '</div></div><span class="mono muted text-xs">' + esc(new Date(f.timestamp).toLocaleTimeString()) + "</span></div>").join("")
        : '<div class="muted text-xs">No recent activity yet.</div>';
    }

    const noteTa = document.getElementById("rrOvNoteTa");
    if (noteTa && !noteTa.dataset.dirty && overviewCache.prefs) {
      noteTa.value = overviewCache.prefs.pinnedNote || "";
    }
    if (overviewCache.prefs) {
      experienceMode = overviewCache.prefs.experienceMode || experienceMode;
      alertSoundOn = Boolean(overviewCache.prefs.alertSound);
      const sb = document.getElementById("rrOvSoundBtn");
      if (sb) sb.textContent = alertSoundOn ? "🔔 Sound: ON" : "🔕 Sound: OFF";
      applyExperienceModeUi();
    }

    renderQuickCode();
    drawMiniChart("rrOvOpsCanvas", opsSeries, "#38bdf8", "rgba(56,189,248,0.28)", "");
    drawMiniChart("rrOvMemCanvas", memSeries, "#a78bfa", "rgba(167,139,250,0.28)", "M");
  }

  async function refreshOverviewCommandCenter(liveFlag) {
    mountOverviewStudio();
    try {
      const nid = (window.state && window.state.activeNodeId) || "";
      const qs = new URLSearchParams();
      if (nid) qs.set("nodeId", nid);
      if (liveFlag) qs.set("live", "1");
      overviewCache = await window.api("/api/overview/command-center?" + qs.toString());
      hydrateOverviewUi();
    } catch {}
  }

  function startAutoSync() {
    clearInterval(autoSyncTimer);
    if (autoSyncSec <= 0) return;
    autoSyncTimer = setInterval(() => {
      const tab = document.getElementById("tab-overview");
      if (tab && !tab.classList.contains("hidden")) refreshOverviewCommandCenter(false);
    }, autoSyncSec * 1000);
  }

  async function savePrefs() {
    try {
      await window.api("/api/overview/prefs", {
        method: "POST",
        body: {
          experienceMode,
          alertSound: alertSoundOn,
          autoSyncSec,
          pinnedNote: (document.getElementById("rrOvNoteTa") && document.getElementById("rrOvNoteTa").value) || ""
        }
      });
    } catch {}
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const jp = e.target.closest("[data-ov-jump]");
      if (jp) {
        root.querySelectorAll("[data-ov-jump]").forEach((b) => b.classList.toggle("active", b === jp));
        const el = document.getElementById(jp.getAttribute("data-ov-jump"));
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }

      const modeBtn = e.target.closest("[data-ov-mode]");
      if (modeBtn) {
        experienceMode = modeBtn.getAttribute("data-ov-mode");
        applyExperienceModeUi();
        savePrefs();
        window.toast("Switched Overview to " + experienceMode.toUpperCase() + " view!", { type: "info" });
        return;
      }

      const navBtn = e.target.closest("[data-ov-nav]");
      if (navBtn) {
        const t = navBtn.getAttribute("data-ov-nav");
        if (typeof window.switchTab === "function") window.switchTab(t);
        return;
      }

      const onbBtn = e.target.closest("[data-onb-act]");
      if (onbBtn) {
        const tgt = onbBtn.getAttribute("data-onb-act");
        if (tgt === "modal:link" && typeof window.openModal === "function") window.openModal("linkGuideModal");
        else if (tgt === "action:quick_uri") document.getElementById("rrOvQuickUriBtn").click();
        else if (tgt === "scroll:sandbox") { const s = document.getElementById("ovSecSandbox"); if (s) s.scrollIntoView({ behavior: "smooth" }); }
        else if (typeof window.switchTab === "function") window.switchTab(tgt);
        return;
      }

      const langBtn = e.target.closest("[data-ov-lang]");
      if (langBtn) {
        quickLang = langBtn.getAttribute("data-ov-lang");
        root.querySelectorAll("[data-ov-lang]").forEach((b) => b.classList.toggle("active", b === langBtn));
        return renderQuickCode();
      }

      const cpBtn = e.target.closest("[data-ov-copy]");
      if (cpBtn) {
        const el = document.getElementById(cpBtn.getAttribute("data-ov-copy"));
        if (el && typeof window.copyText === "function") window.copyText(el.textContent || "");
        return;
      }

      const dbCell = e.target.closest("[data-ov-db]");
      if (dbCell) {
        const dNum = Number(dbCell.getAttribute("data-ov-db"));
        if (document.getElementById("browserDb")) document.getElementById("browserDb").value = String(dNum);
        if (typeof window.switchTab === "function") window.switchTab("browser");
        return;
      }

      const ackBtn = e.target.closest("[data-ov-ack]");
      if (ackBtn) {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(ackBtn.getAttribute("data-ov-anid")) + "/alerts/" + encodeURIComponent(ackBtn.getAttribute("data-ov-ack")) + "/ack", { method: "POST" });
          window.toast("Alert acknowledged!", { type: "success" });
          refreshOverviewCommandCenter(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const resBtn = e.target.closest("[data-ov-res]");
      if (resBtn) {
        try {
          await window.api("/api/nodes/" + encodeURIComponent(resBtn.getAttribute("data-ov-anid")) + "/alerts/" + encodeURIComponent(resBtn.getAttribute("data-ov-res")) + "/resolve", { method: "POST" });
          window.toast("Alert resolved cleanly!", { type: "success" });
          refreshOverviewCommandCenter(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      // Live Mini Redis Sandbox operations
      const sbOp = e.target.closest("[data-sb-op]");
      if (sbOp) {
        const nid = window.state && window.state.activeNodeId;
        if (!nid) return window.toast("Link an online node first to run the sandbox", { type: "warning" });
        const outEl = document.getElementById("rrSbOut");
        outEl.textContent = "Executing live command on edge Redis...";
        try {
          const r = await window.api("/api/overview/quick-kv", {
            method: "POST",
            body: {
              nodeId: nid,
              db: Number(document.getElementById("rrSbDb").value || 0),
              op: sbOp.getAttribute("data-sb-op"),
              key: document.getElementById("rrSbKey").value.trim(),
              value: document.getElementById("rrSbVal").value,
              ttl: Number(document.getElementById("rrSbTtl").value || 0)
            }
          });
          outEl.textContent = "✅ " + r.op + " DB:" + r.db + " " + r.key + " (" + r.rttMs + "ms)\nResult: " + (typeof r.result === "object" ? JSON.stringify(r.result, null, 2) : String(r.result ?? "(nil)"));
          window.toast("Sandbox " + r.op + " OK in " + r.rttMs + "ms!", { type: "success" });
          refreshOverviewCommandCenter(false);
        } catch (err) {
          outEl.textContent = "❌ " + err.message;
          window.toast(err.message, { type: "error" });
        }
      }
    });

    const on = (id, ev, fn) => { const el = root.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrOvRefBtn", "click", () => refreshOverviewCommandCenter(true));
    on("rrOvLinkNodeBtn", "click", () => { if (typeof window.openModal === "function") window.openModal("linkGuideModal"); });
    on("rrOvAutoSel", "change", (e) => { autoSyncSec = Number(e.target.value || 0); startAutoSync(); savePrefs(); });
    on("rrOvSoundBtn", "click", () => {
      alertSoundOn = !alertSoundOn;
      document.getElementById("rrOvSoundBtn").textContent = alertSoundOn ? "🔔 Sound: ON" : "🔕 Sound: OFF";
      if (alertSoundOn) playSubtleChime(false);
      savePrefs();
    });

    on("rrOvPingBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Select a linked node first", { type: "warning" });
      try {
        const r = await window.api("/api/overview/quick-ping", { method: "POST", body: { nodeId: nid, db: 0 } });
        window.toast("Live PONG in " + r.rttMs + "ms (Local Redis " + r.redisMs + "ms · " + r.keys + " keys)!", { type: "success" });
        refreshOverviewCommandCenter(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    const doQuickUri = async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Link a device first", { type: "warning" });
      try {
        const r = await window.api("/api/overview/quick-uri", { method: "POST", body: { nodeId: nid, db: 0 } });
        openCryptographicUriReveal(r.rawToken, r.connectionUri, r.envLine);
        refreshOverviewCommandCenter(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrOvQuickUriBtn", "click", doQuickUri);
    on("rrOvGenUriBtn2", "click", doQuickUri);

    const runDoctor = async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Link a device first", { type: "warning" });
      try {
        const r = await window.api("/api/overview/doctor", { method: "POST", body: { nodeId: nid } });
        document.getElementById("rrOvDocBadge").textContent = r.score + "% (" + r.passed + "/" + r.total + ")";
        document.getElementById("rrOvDocBox").innerHTML = (r.checks || []).map((c) =>
          '<div class="rr-tok-check-row"><span>' + (c.ok ? "✅ " : "❌ ") + esc(c.label) + '</span><strong class="mono">' + esc(c.detail) + "</strong></div>"
        ).join("");
        window.toast("Connection Doctor complete: " + r.score + "% (" + r.passed + "/" + r.total + " passed)!", { type: r.score >= 80 ? "success" : "warning" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrOvDocTopBtn", "click", runDoctor);
    on("rrOvRunDocBtn", "click", runDoctor);

    on("rrOvBgsaveBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Select a node first", { type: "warning" });
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "bgsave" } });
        window.toast("Triggered atomic Redis BGSAVE snapshot!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrOvTestAlertBtn", "click", () => {
      playSubtleChime(true);
      window.toast("Live animated incident alert test — smooth spring pop-in + glow progress active!", {
        type: "warning",
        title: "Animated Alert Engine Active",
        duration: 4500,
        action: { label: "Open Alerts", onClick: () => { if (typeof window.switchTab === "function") window.switchTab("alerts"); } }
      });
    });

    on("rrOvResAllAlBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      try {
        await window.api("/api/nodes/" + encodeURIComponent(nid) + "/alerts/bulk", { method: "POST", body: { action: "resolve_all" } });
        window.toast("Resolved all open alerts!", { type: "success" });
        refreshOverviewCommandCenter(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrOvExportBtn", "click", async () => {
      try {
        const r = await window.api("/api/overview/export");
        const blob = new Blob([JSON.stringify(r.report, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = r.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        window.toast("Exported Executive Overview Report!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrOvNoteTa", "input", (e) => { e.target.dataset.dirty = "1"; });
    on("rrOvSaveNoteBtn", "click", async () => {
      await savePrefs();
      const ta = document.getElementById("rrOvNoteTa");
      if (ta) delete ta.dataset.dirty;
      window.toast("Ops scratchpad note synced to MongoDB!", { type: "success" });
    });
  }

  // Real-Time SSE Alert Hook (animates alert banner & triggers chime if enabled)
  window.onOverviewLiveAlert = function (a) {
    playSubtleChime(a && a.severity === "critical");
    const strip = document.getElementById("ovSecAlerts");
    if (strip) {
      strip.classList.remove("has-crit");
      void strip.offsetWidth;
      strip.classList.add(a && a.severity === "critical" ? "has-crit" : "has-warn");
    }
    const tab = document.getElementById("tab-overview");
    if (tab && !tab.classList.contains("hidden")) refreshOverviewCommandCenter(false);
  };

  // Override legacy refreshOverviewLive so switching active node or opening Overview syncs v5.2 Studio!
  const prevRefOv = window.refreshOverviewLive;
  window.refreshOverviewLive = async function v52RefreshOverview() {
    if (typeof prevRefOv === "function") prevRefOv().catch(() => {});
    await refreshOverviewCommandCenter(true);
  };

  setTimeout(() => {
    mountOverviewStudio();
    refreshOverviewCommandCenter(true);
  }, 150);
})();
