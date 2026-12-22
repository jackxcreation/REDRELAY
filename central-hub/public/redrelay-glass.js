(function () {
  "use strict";

  const FX_STORAGE_KEY = "rr_glass_fx_v1";
  const prefersReduced = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const isCoarsePointer = Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);

  function getFxMode() {
    if (prefersReduced) return "lite";
    try {
      const saved = localStorage.getItem(FX_STORAGE_KEY);
      if (saved === "lite" || saved === "full") return saved;
    } catch {}
    return isCoarsePointer ? "lite" : "full";
  }

  function applyFxMode(mode) {
    const clean = mode === "lite" ? "lite" : "full";
    document.documentElement.setAttribute("data-glass-fx", clean);
    try { localStorage.setItem(FX_STORAGE_KEY, clean); } catch {}
    const btn = document.getElementById("rrFxToggleBtn");
    if (btn) {
      const isFull = clean === "full";
      btn.classList.toggle("fx-on", isFull);
      btn.textContent = isFull ? "FX: Full" : "FX: Lite";
      btn.title = isFull ? "Visual Effects: Full (click for Lite mode)" : "Visual Effects: Lite (click for Full effects)";
      btn.setAttribute("aria-pressed", String(isFull));
    }
  }

  applyFxMode(getFxMode());

  // Apply persisted granular visual/motion preferences immediately (zero flash!)
  function applyStoredVisualPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem("rr_visual_prefs_v1") || "{}");
      if (raw.accent && ["coral", "cyan", "emerald", "violet", "amber"].includes(raw.accent)) {
        document.documentElement.setAttribute("data-accent", raw.accent);
      }
      document.documentElement.setAttribute("data-glass-tilt", raw.cardTilt === true ? "on" : "off");
      document.documentElement.setAttribute("data-glass-spot", raw.pointerSpotlight === true ? "on" : "off");
      document.documentElement.setAttribute("data-glass-ripple", raw.buttonRipple === false ? "off" : "on");
      document.documentElement.setAttribute("data-glass-stagger", raw.tabAnimations === false ? "off" : "on");
      document.documentElement.setAttribute("data-density", raw.compactDensity ? "compact" : "comfortable");
    } catch {}
  }
  applyStoredVisualPrefs();
  window.applyRedRelayGlassPrefs = function (prefs) {
    if (!prefs || typeof prefs !== "object") return;
    if (prefs.theme === "dark" || prefs.theme === "light") {
      document.documentElement.setAttribute("data-theme", prefs.theme);
      try { localStorage.setItem("rr_theme_v5", prefs.theme); } catch {}
    }
    if (prefs.glassFx === "full" || prefs.glassFx === "lite") applyFxMode(prefs.glassFx);
    if (prefs.accent && ["coral", "cyan", "emerald", "violet", "amber"].includes(prefs.accent)) {
      document.documentElement.setAttribute("data-accent", prefs.accent);
    }
    document.documentElement.setAttribute("data-glass-tilt", prefs.cardTilt === false ? "off" : "on");
    document.documentElement.setAttribute("data-glass-spot", prefs.pointerSpotlight === false ? "off" : "on");
    document.documentElement.setAttribute("data-glass-ripple", prefs.buttonRipple === false ? "off" : "on");
    document.documentElement.setAttribute("data-glass-stagger", prefs.tabAnimations === false ? "off" : "on");
    document.documentElement.setAttribute("data-density", prefs.compactDensity ? "compact" : "comfortable");
    try { localStorage.setItem("rr_visual_prefs_v1", JSON.stringify(prefs)); } catch {}
  };

  // --------------------------------------------------------------------------
  // 1. INJECT LIVING AURORA AMBIENT BACKDROP
  // --------------------------------------------------------------------------
  function injectAuroraBackdrop() {
    if (document.getElementById("rrGlassAura")) return;
    const aura = document.createElement("div");
    aura.id = "rrGlassAura";
    aura.className = "rr-glass-aura";
    aura.setAttribute("aria-hidden", "true");
    aura.innerHTML =
      '<div class="rr-aura-orb rr-aura-orb-1"></div>' +
      '<div class="rr-aura-orb rr-aura-orb-2"></div>' +
      '<div class="rr-aura-orb rr-aura-orb-3"></div>' +
      '<div class="rr-aura-grid"></div>';
    document.body.insertBefore(aura, document.body.firstChild);
  }
  injectAuroraBackdrop();

  // --------------------------------------------------------------------------
  // 2. FX TOGGLE BUTTON IN TOPBAR / AUTH HEADER
  // --------------------------------------------------------------------------
  function mountFxToggleButton() {
    if (document.getElementById("rrFxToggleBtn")) return;
    const topRight = document.querySelector(".topbar-right");
    const authTop = document.querySelector(".auth-top-actions");
    const host = topRight || authTop;
    if (!host) return;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rrFxToggleBtn";
    btn.className = "btn btn-ghost rr-fx-btn";
    btn.setAttribute("aria-label", "Toggle Liquid Glass FX");
    btn.addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-glass-fx") || "full";
      const next = cur === "full" ? "lite" : "full";
      applyFxMode(next);
      if (typeof window.toast === "function") {
        window.toast(next === "full" ? "Visual Effects: Full enabled" : "Visual Effects: Lite mode enabled", { type: "info", duration: 1800 });
      }
    });

    const themeBtn = document.getElementById("v5ThemeBtn");
    if (themeBtn && themeBtn.parentNode === host) {
      host.insertBefore(btn, themeBtn);
    } else {
      host.appendChild(btn);
    }
    applyFxMode(getFxMode());
  }
  function upgradePremiumHeaderDocks() {
    const topRight = document.querySelector(".topbar-right");
    if (!topRight || document.getElementById("rrHdrTelemetryDock")) return;

    // 1. Telemetry Status Capsule (Hub DB + Live WSS + Net/Battery)
    const hubPill = document.getElementById("hubReadyPill");
    const statusText = document.getElementById("statusText");
    const statusPill = statusText ? statusText.closest(".pill") : null;
    const netPill = document.getElementById("netPill");

    const telDock = document.createElement("div");
    telDock.id = "rrHdrTelemetryDock";
    telDock.className = "rr-hdr-telemetry";
    [hubPill, statusPill, netPill].forEach((el) => {
      if (el && el.parentNode === topRight) telDock.appendChild(el);
    });

    // 2. Segmented Glass Utility Dock (Refresh, Search, Actions, Alerts, FX, Theme)
    const toolsDock = document.createElement("div");
    toolsDock.id = "rrHdrToolsDock";
    toolsDock.className = "rr-hdr-tools";
    // v5.7: Keep Visual Effects toggle inside Actions menu so persistent topbar stays clean
    const fxBtn = document.getElementById("rrFxToggleBtn");
    const actBody = document.getElementById("v5ActionsBody");
    if (fxBtn && actBody) {
      fxBtn.className = "popover-item";
      actBody.appendChild(fxBtn);
    }
    const toolIds = ["refreshBtn", "v5HdrCmdkBtn", "v5ActionsWrap", "v5NotifWrap", "v5ThemeBtn"];
    toolIds.forEach((id) => {
      const el = document.getElementById(id);
      if (el && el.parentNode === topRight) toolsDock.appendChild(el);
    });

    const profWrap = document.getElementById("v5ProfileWrap");
    if (telDock.children.length) topRight.insertBefore(telDock, profWrap || topRight.firstChild);
    if (toolsDock.children.length) topRight.insertBefore(toolsDock, profWrap || null);

    // 3. Upgrade Profile Button with Gradient Avatar Initials + Chevron
    const profBtn = document.getElementById("v5ProfileBtn");
    const hdrUser = document.getElementById("v5HeaderUser");
    if (profBtn && hdrUser && !document.getElementById("rrHdrAvatar")) {
      const oldSvg = profBtn.querySelector("svg");
      if (oldSvg) oldSvg.remove();
      const av = document.createElement("span");
      av.id = "rrHdrAvatar";
      av.className = "rr-hdr-avatar";
      av.textContent = (hdrUser.textContent || "RR").trim().slice(0, 2).toUpperCase();
      profBtn.insertBefore(av, hdrUser);

      const chev = document.createElement("span");
      chev.className = "rr-hdr-chev";
      chev.setAttribute("aria-hidden", "true");
      chev.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
      profBtn.appendChild(chev);

      const syncAv = () => {
        const txt = (hdrUser.textContent || "RR").trim();
        av.textContent = (txt === "Account" ? "RR" : txt).slice(0, 2).toUpperCase();
      };
      new MutationObserver(syncAv).observe(hdrUser, { childList: true, characterData: true, subtree: true });
      syncAv();
    }
  }

  // Fallback stacking-context elevation for browsers without CSS :has()
  function syncOpenMenuLayers() {
    document.querySelectorAll(".rr-layer-top").forEach((el) => el.classList.remove("rr-layer-top"));
    document.querySelectorAll(".rr-select.open, .popover-panel:not(.hidden), .cli-ac:not(.hidden)").forEach((openEl) => {
      let curEl = openEl.parentElement;
      while (curEl && curEl !== document.body) {
        if (curEl.matches(".device-switcher, .card, .fleet-toolbar, .stat-tile, .popover-wrap")) {
          curEl.classList.add("rr-layer-top");
        }
        curEl = curEl.parentElement;
      }
    });
  }
  document.addEventListener("click", () => setTimeout(syncOpenMenuLayers, 0));
  document.addEventListener("keydown", () => setTimeout(syncOpenMenuLayers, 0));

  setTimeout(() => {
    mountFxToggleButton();
    upgradePremiumHeaderDocks();
  }, 100);

  // --------------------------------------------------------------------------
  // 3. 60FPS RAF-THROTTLED SPECULAR POINTER SPOTLIGHT + SUBTLE 3D MICRO-TILT
  // --------------------------------------------------------------------------
  const SPOT_SELECTOR = ".card, .kpi-cell, .auth-card, .auth-feature-item, .v5-flow-node, .stat-tile, .rr-step-card, .rr-guide-tab, .rr-trouble-item, .rr-guide-hero";
  const TILT_SELECTOR = ".card-interactive, .rr-guide-hero, .rr-guide-tab";

  let activeSpotEl = null;
  let activeTiltEl = null;
  let pendingPointer = null;
  let rafScheduled = false;

  function clearSpot(el) {
    if (!el) return;
    el.style.setProperty("--rr-spot-on", "0");
  }

  function clearTilt(el) {
    if (!el) return;
    el.style.transform = "";
  }

  function processPointerFrame() {
    rafScheduled = false;
    if (!pendingPointer) return;
    const { x, y, target } = pendingPointer;
    pendingPointer = null;

    if (document.documentElement.getAttribute("data-glass-fx") === "lite") {
      if (activeSpotEl) { clearSpot(activeSpotEl); activeSpotEl = null; }
      if (activeTiltEl) { clearTilt(activeTiltEl); activeTiltEl = null; }
      return;
    }

    const spotEnabled = document.documentElement.getAttribute("data-glass-spot") !== "off";
    const spotEl = (spotEnabled && target && target.closest) ? target.closest(SPOT_SELECTOR) : null;
    if (activeSpotEl && activeSpotEl !== spotEl) {
      clearSpot(activeSpotEl);
    }
    activeSpotEl = spotEl;
    if (spotEl) {
      if (!spotEl.classList.contains("rr-spot")) spotEl.classList.add("rr-spot");
      const rect = spotEl.getBoundingClientRect();
      const relX = x - rect.left;
      const relY = y - rect.top;
      spotEl.style.setProperty("--rr-mx", relX.toFixed(1) + "px");
      spotEl.style.setProperty("--rr-my", relY.toFixed(1) + "px");
      spotEl.style.setProperty("--rr-spot-on", "1");
    }

    const tiltEnabled = document.documentElement.getAttribute("data-glass-tilt") !== "off";
    const rawTiltEl = (tiltEnabled && target && target.closest) ? target.closest(TILT_SELECTOR) : null;
    const tiltEl = (rawTiltEl && !rawTiltEl.classList.contains("rr-layer-top") && !rawTiltEl.querySelector(".rr-select.open")) ? rawTiltEl : null;
    if (activeTiltEl && activeTiltEl !== tiltEl) {
      clearTilt(activeTiltEl);
    }
    activeTiltEl = tiltEl;
    if (tiltEl) {
      const rect = tiltEl.getBoundingClientRect();
      if (rect.width > 40 && rect.height > 40) {
        const nx = ((x - rect.left) / rect.width) * 2 - 1;
        const ny = ((y - rect.top) / rect.height) * 2 - 1;
        const rx = (-ny * 1.6).toFixed(2);
        const ry = (nx * 1.6).toFixed(2);
        tiltEl.style.transform = "perspective(900px) rotateX(" + rx + "deg) rotateY(" + ry + "deg) translate3d(0, -2px, 0)";
      }
    }
  }

  if (!prefersReduced && !isCoarsePointer) {
    document.addEventListener("pointermove", (e) => {
      const rootEl = document.documentElement;
      if (rootEl.getAttribute("data-glass-fx") === "lite") return;
      if (rootEl.getAttribute("data-glass-spot") === "off" && rootEl.getAttribute("data-glass-tilt") === "off") return;
      pendingPointer = { x: e.clientX, y: e.clientY, target: e.target };
      if (!rafScheduled) {
        rafScheduled = true;
        requestAnimationFrame(processPointerFrame);
      }
    }, { passive: true });

    document.addEventListener("pointerleave", () => {
      if (activeSpotEl) { clearSpot(activeSpotEl); activeSpotEl = null; }
      if (activeTiltEl) { clearTilt(activeTiltEl); activeTiltEl = null; }
    });
  }

  // --------------------------------------------------------------------------
  // 4. TACTILE RIPPLE WAVE ON BUTTON CLICKS
  // --------------------------------------------------------------------------
  document.addEventListener("pointerdown", (e) => {
    if (prefersReduced || document.documentElement.getAttribute("data-glass-fx") === "lite" || document.documentElement.getAttribute("data-glass-ripple") === "off") return;
    const btn = e.target && e.target.closest ? e.target.closest(".btn") : null;
    if (!btn || btn.disabled) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height, 44);
    const wave = document.createElement("span");
    wave.className = "rr-ripple-wave";
    wave.style.width = size + "px";
    wave.style.height = size + "px";
    wave.style.left = (e.clientX - rect.left) + "px";
    wave.style.top = (e.clientY - rect.top) + "px";
    btn.appendChild(wave);
    setTimeout(() => { try { wave.remove(); } catch {} }, 600);
  }, { passive: true });

  // --------------------------------------------------------------------------
  // 5. SCROLL-REACTIVE FROSTED TOPBAR ELEVATION
  // --------------------------------------------------------------------------
  const topbar = document.querySelector(".topbar");
  if (topbar) {
    let scrollRaf = false;
    const syncScroll = () => {
      scrollRaf = false;
      topbar.classList.toggle("is-scrolled", window.scrollY > 8);
    };
    window.addEventListener("scroll", () => {
      if (!scrollRaf) {
        scrollRaf = true;
        requestAnimationFrame(syncScroll);
      }
    }, { passive: true });
    syncScroll();
  }

  // --------------------------------------------------------------------------
  // 6. BUTTER STAGGERED SPRING CASCADE WHEN SWITCHING TABS
  // --------------------------------------------------------------------------
  function staggerSection(sectionEl) {
    if (!sectionEl || prefersReduced || document.documentElement.getAttribute("data-glass-fx") === "lite" || document.documentElement.getAttribute("data-glass-stagger") === "off") return;
    const targets = sectionEl.querySelectorAll(":scope > .kpi-strip, :scope > .v5-flow-hero, :scope > .v5-quick-bar, :scope > .rr-guide-hero, :scope > .rr-guide-tabs, :scope > .rr-arch-card, :scope > .card, :scope > .grid > .card, :scope > .rr-step-grid > .rr-step-card, :scope > .browser-split > .card");
    // v6.4: zero forced layout reflow in staggerSection
    const list = Array.prototype.slice.call(targets, 0, 6);
    list.forEach((el) => el.classList.remove("rr-stagger-in"));
    requestAnimationFrame(() => {
      list.forEach((el, idx) => {
        el.style.setProperty("--rr-stagger", (idx * 18) + "ms");
        el.classList.add("rr-stagger-in");
      });
    });
  }

  const mainEl = document.getElementById("mainArea");
  if (mainEl) {
    const sections = mainEl.querySelectorAll(":scope > section");
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === "attributes" && m.attributeName === "class") {
          const sec = m.target;
          if (!sec.classList.contains("hidden")) {
            staggerSection(sec);
          }
        }
      }
    });
    sections.forEach((sec) => {
      mo.observe(sec, { attributes: true, attributeFilter: ["class"] });
      if (!sec.classList.contains("hidden")) staggerSection(sec);
    });
  }

  // --------------------------------------------------------------------------
  // 7. LIVE KPI VALUE PULSE WHEN TELEMETRY CHANGES
  // --------------------------------------------------------------------------
  if (!prefersReduced) {
    const kpiIds = ["kpiMem", "kpiOps", "kpiHit", "kpiKeys", "pRttP50", "ghWfKeysVal"];
    kpiIds.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      let prev = el.textContent;
      const obs = new MutationObserver(() => {
        const next = el.textContent;
        if (next && next !== prev && next !== "--" && prev !== "--") {
          el.classList.add("rr-kpi-flash");
          setTimeout(() => el.classList.remove("rr-kpi-flash"), 420);
        }
        prev = next;
      });
      obs.observe(el, { childList: true, characterData: true, subtree: true });
    });
  }

  // --------------------------------------------------------------------------
  // 8. Telemetry chart renderer (overrides default v5 chart renderer)
  // --------------------------------------------------------------------------
  const proCharts = new Map();

  function parseRgbaColor(hexOrRgb, alpha) {
    if (hexOrRgb && hexOrRgb.startsWith("#")) {
      const h = hexOrRgb.slice(1);
      const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
      const num = parseInt(full, 16);
      if (!isNaN(num)) {
        return "rgba(" + ((num >> 16) & 255) + "," + ((num >> 8) & 255) + "," + (num & 255) + "," + alpha + ")";
      }
    }
    return "rgba(56,189,248," + alpha + ")";
  }

  function renderProChart(st, hoverIdx) {
    const { canvas, vals, color, unit } = st;
    if (!canvas || canvas.clientWidth === 0) return;

    const dpr = Math.min(window.devicePixelRatio || 2, 2);
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight || 205;
    canvas.width = Math.max(280, Math.round(cssW * dpr));
    canvas.height = Math.round(cssH * dpr);
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssW, cssH);

    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    const dec = unit === "MB" ? 2 : 1;
    const rawMax = Math.max.apply(null, vals);
    const niceFloor = unit === "MB" ? 1.5 : (unit === "ms" ? 20 : 5);
    const maxVal = Math.max(niceFloor, rawMax * 1.32);

    const padT = 18;
    const padB = 22;
    const padL = unit ? 56 : 38;
    const padR = 16;
    const plotW = Math.max(80, cssW - padL - padR);
    const plotH = Math.max(60, cssH - padT - padB);

    // Subtle frosted plot plate
    ctx.fillStyle = isLight ? "rgba(241,245,252,0.52)" : "rgba(6,9,17,0.44)";
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(padL, padT - 4, plotW, plotH + 8, 10);
    else ctx.rect(padL, padT - 4, plotW, plotH + 8);
    ctx.fill();

    // Horizontal & subtle vertical gridlines + clean left-gutter Y-axis labels
    const rows = 4;
    ctx.font = "600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";

    for (let i = 0; i <= rows; i++) {
      const y = padT + (plotH / rows) * i;
      ctx.beginPath();
      ctx.strokeStyle = i === rows
        ? (isLight ? "rgba(15,23,42,0.14)" : "rgba(148,163,184,0.18)")
        : (isLight ? "rgba(15,23,42,0.06)" : "rgba(148,163,184,0.09)");
      ctx.setLineDash(i === rows ? [] : [3, 5]);
      ctx.lineWidth = 1;
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);

      const tickV = maxVal - (maxVal / rows) * i;
      const tickLabel = (unit === "MB" ? tickV.toFixed(1) : Math.round(tickV)) + (unit ? (" " + unit) : "");
      ctx.fillStyle = isLight ? "rgba(71,85,105,0.85)" : "rgba(148,163,184,0.78)";
      ctx.fillText(tickLabel, padL - 8, y);
    }

    const vCols = 4;
    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.04)" : "rgba(148,163,184,0.05)";
    for (let c = 1; c < vCols; c++) {
      const vx = padL + (plotW / vCols) * c;
      ctx.beginPath();
      ctx.setLineDash([2, 6]);
      ctx.moveTo(vx, padT);
      ctx.lineTo(vx, padT + plotH);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.textAlign = "left";

    const pts = vals.map((v, i) => ({
      x: padL + (i / Math.max(1, vals.length - 1)) * plotW,
      y: padT + plotH - (Math.max(0, v) / maxVal) * plotH,
      v
    }));
    st.pts = pts;

    // Smooth monotone cubic curve (never dips below 0 or overshoots flat lines!)
    const traceCurve = () => {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      if (pts.length === 2) {
        ctx.lineTo(pts[1].x, pts[1].y);
        return;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        const midX = (p0.x + p1.x) / 2;
        ctx.bezierCurveTo(midX, p0.y, midX, p1.y, p1.x, p1.y);
      }
    };

    // Multi-stop translucent gradient area fill
    traceCurve();
    ctx.lineTo(pts[pts.length - 1].x, padT + plotH);
    ctx.lineTo(pts[0].x, padT + plotH);
    ctx.closePath();
    const areaGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    areaGrad.addColorStop(0, parseRgbaColor(color, isLight ? 0.28 : 0.34));
    areaGrad.addColorStop(0.55, parseRgbaColor(color, isLight ? 0.1 : 0.12));
    areaGrad.addColorStop(1, parseRgbaColor(color, 0));
    ctx.fillStyle = areaGrad;
    ctx.fill();

    // Pass 1: Soft outer neon bloom stroke
    ctx.save();
    traceCurve();
    ctx.strokeStyle = parseRgbaColor(color, isLight ? 0.28 : 0.42);
    ctx.lineWidth = 6.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();

    // Pass 2: Crisp luminous core stroke
    const lineGrad = ctx.createLinearGradient(padL, 0, padL + plotW, 0);
    lineGrad.addColorStop(0, parseRgbaColor(color, 0.72));
    lineGrad.addColorStop(0.5, color);
    lineGrad.addColorStop(1, isLight ? color : "#ffffff");
    traceCurve();
    ctx.strokeStyle = lineGrad;
    ctx.lineWidth = 2.4;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();

    // Active / hovered point crosshair + live beacon
    const activeIdx = (hoverIdx != null && pts[hoverIdx]) ? hoverIdx : pts.length - 1;
    const ap = pts[activeIdx];

    if (hoverIdx != null && pts[hoverIdx]) {
      ctx.beginPath();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = parseRgbaColor(color, 0.55);
      ctx.lineWidth = 1.2;
      ctx.moveTo(ap.x, padT);
      ctx.lineTo(ap.x, padT + plotH);
      ctx.moveTo(padL, ap.y);
      ctx.lineTo(padL + plotW, ap.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Outer halo ring + crisp glowing beacon dot
    ctx.beginPath();
    ctx.arc(ap.x, ap.y, 9, 0, Math.PI * 2);
    ctx.fillStyle = parseRgbaColor(color, 0.22);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(ap.x, ap.y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(ap.x, ap.y, 2, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();

    // Bottom time hint labels
    ctx.fillStyle = isLight ? "rgba(100,116,139,0.75)" : "rgba(148,163,184,0.58)";
    ctx.font = "500 10px ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.fillText(st.rawLen <= 1 ? "Warming stream..." : ("-" + st.rawLen + " ticks"), padL + 4, padT + plotH + 13);
    ctx.textAlign = "right";
    ctx.fillText("LIVE NOW", padL + plotW - 2, padT + plotH + 13);
    ctx.textAlign = "left";
  }

  function bindProChartHover(canvasId) {
    const c = document.getElementById(canvasId);
    if (!c || c.dataset.rrProHover === "1") return;
    c.dataset.rrProHover = "1";
    const tip = document.getElementById(canvasId + "Tip");

    const onMove = (clientX) => {
      const st = proCharts.get(canvasId);
      if (!st || !st.pts || !st.pts.length) return;
      const rect = c.getBoundingClientRect();
      const relX = clientX - rect.left;
      let bestIdx = 0;
      let bestDist = Infinity;
      st.pts.forEach((p, i) => {
        const d = Math.abs(p.x - relX);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      });
      renderProChart(st, bestIdx);
      if (tip) {
        const pt = st.pts[bestIdx];
        const uLabel = st.unit ? (" " + st.unit) : " ops/s";
        const dec = st.unit === "MB" ? 2 : 1;
        tip.innerHTML = '<span style="color:' + st.color + ';font-weight:800;">●</span> ' + Number(pt.v).toFixed(dec) + uLabel + ' <span class="muted">(' + (bestIdx + 1) + "/" + st.pts.length + ")</span>";
        const leftPx = Math.max(8, Math.min(rect.width - 148, pt.x - 52));
        const topPx = Math.max(6, pt.y - 38);
        tip.style.left = leftPx + "px";
        tip.style.top = topPx + "px";
        tip.classList.add("visible");
      }
    };

    const onLeave = () => {
      const st = proCharts.get(canvasId);
      if (st) renderProChart(st, null);
      if (tip) tip.classList.remove("visible");
    };

    c.addEventListener("mousemove", (e) => onMove(e.clientX));
    c.addEventListener("touchmove", (e) => {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    c.addEventListener("mouseleave", onLeave);
    c.addEventListener("touchend", onLeave);
  }

  window.drawLineChart = function rrProNeonChart(canvasId, series, color, fillRgba, unit) {
    const c = document.getElementById(canvasId);
    if (!c || c.clientWidth === 0) return;
    const raw = Array.isArray(series) ? series.map((v) => Number(v || 0)) : [];
    // Never create a fake [0, x, 0] hump on single sample — hold steady baseline!
    const vals = raw.length >= 2 ? raw : (raw.length === 1 ? [raw[0], raw[0]] : [0, 0]);
    const st = { canvas: c, vals, rawLen: raw.length, color: color || "#38bdf8", fillRgba, unit: unit || "", pts: [] };
    proCharts.set(canvasId, st);
    bindProChartHover(canvasId);
    renderProChart(st, null);

    const leg = document.getElementById(canvasId + "Leg");
    if (leg) {
      const minV = raw.length ? Math.min.apply(null, raw) : 0;
      const maxV = raw.length ? Math.max.apply(null, raw) : 0;
      const avgV = raw.length ? (raw.reduce((a, b) => a + b, 0) / raw.length) : 0;
      const curV = raw.length ? raw[raw.length - 1] : 0;
      const u = unit ? (" " + unit) : " ops/s";
      const dec = unit === "MB" ? 2 : 1;
      leg.innerHTML =
        '<div class="rr-chart-stats">' +
          '<span class="rr-chart-stat"><i style="background:' + st.color + '"></i><span>Live</span><strong>' + curV.toFixed(dec) + u + "</strong></span>" +
          '<span class="rr-chart-stat"><span>Min</span><strong>' + minV.toFixed(dec) + u + "</strong></span>" +
          '<span class="rr-chart-stat"><span>Avg</span><strong>' + avgV.toFixed(dec) + u + "</strong></span>" +
          '<span class="rr-chart-stat"><span>Peak</span><strong>' + maxV.toFixed(dec) + u + "</strong></span>" +
        "</div>" +
        '<span class="rr-chart-samples">' + raw.length + (raw.length === 1 ? " sample" : " samples") + "</span>";
    }
  };
})();


