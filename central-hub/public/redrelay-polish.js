(function () {
  "use strict";

  const AVATAR_BG = {
    crimson: "linear-gradient(135deg,#ff405e,#f97316)",
    cyber: "linear-gradient(135deg,#0ea5e9,#10b981)",
    nebula: "linear-gradient(135deg,#8b5cf6,#ec4899)",
    emerald: "linear-gradient(135deg,#10b981,#14b8a6)",
    solar: "linear-gradient(135deg,#f59e0b,#ef4444)",
    obsidian: "linear-gradient(135deg,#334155,#0f172a)"
  };
  const SHIELD_SVG = '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>';

  // 1. ATP (Active Tab Progress) Neon Laser + Tab Entrance Physics
  let atpTimer = null;
  function pulseAtpLaser(tabName) {
    let bar = document.getElementById("rrAtpLaser");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "rrAtpLaser";
      bar.className = "rr-atp-laser";
      document.body.appendChild(bar);
    }
    clearTimeout(atpTimer);
    bar.classList.add("is-running");
    bar.style.width = "32%";
    requestAnimationFrame(() => { bar.style.width = "88%"; });
    atpTimer = setTimeout(() => {
      bar.style.width = "100%";
      setTimeout(() => {
        bar.classList.remove("is-running");
        setTimeout(() => { bar.style.width = "0%"; }, 220);
      }, 150);
    }, 240);

    if (tabName) {
      const sec = document.getElementById("tab-" + tabName);
      if (sec) {
        sec.classList.remove("rr-atp-enter");
        void sec.offsetWidth;
        sec.classList.add("rr-atp-enter");
      }
    }
  }

  // Wrap switchTab cleanly so EVERY tab switch fires ATP laser + motion physics
  const prevSwitch = window.switchTab;
  if (typeof prevSwitch === "function") {
    window.switchTab = function v54SwitchTabAtp(tab) {
      const out = prevSwitch.apply(this, arguments);
      pulseAtpLaser(tab);
      return out;
    };
  }

  // 2. Global Touch Swipe Gesture between Sub-Tabs inside Active Studio
  let gTouchX = null, gTouchY = null;
  document.addEventListener("touchstart", (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    if (e.target && e.target.closest && e.target.closest("input,textarea,select,.rr-prf-swipe-deck,.rr-pf-swipe-stage,.rr-db-deck")) return;
    gTouchX = e.touches[0].clientX;
    gTouchY = e.touches[0].clientY;
  }, { passive: true });

  document.addEventListener("touchend", (e) => {
    if (gTouchX === null || !e.changedTouches || !e.changedTouches[0]) return;
    const dx = e.changedTouches[0].clientX - gTouchX;
    const dy = e.changedTouches[0].clientY - gTouchY;
    gTouchX = null; gTouchY = null;
    if (Math.abs(dx) < 68 || Math.abs(dy) > Math.abs(dx) * 0.65) return;
    const visibleSec = document.querySelector("#mainArea > section:not(.hidden)");
    if (!visibleSec) return;
    const subTabs = Array.from(visibleSec.querySelectorAll(".rr-flt-subtab, .rr-prf-subtab, .rr-pf-subtab, .rr-tok-subtab, .rr-rel-subtab, .rr-ren-subtab"));
    if (subTabs.length < 2) return;
    const cur = subTabs.findIndex((b) => b.classList.contains("active"));
    if (cur < 0) return;
    const nextIdx = dx < 0 ? Math.min(subTabs.length - 1, cur + 1) : Math.max(0, cur - 1);
    if (nextIdx !== cur && subTabs[nextIdx]) subTabs[nextIdx].click();
  }, { passive: true });

  // 3. Live Topbar Security Threat Shield Pill & Popover
  let threatCache = null;

  function openThreatModal() {
    const old = document.getElementById("rrThreatModal");
    if (old) old.remove();
    const d = threatCache || { level: "SAFE", threatScore: 0, metrics: {}, recentThreats: [] };
    const m = d.metrics || {};
    const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? ""));
    const bd = document.createElement("div");
    bd.id = "rrThreatModal";
    bd.className = "modal-bg";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>' + SHIELD_SVG + ' Live Security Threat Shield <span class="badge ' + (d.level === "HIGH" ? "b-red" : d.level === "ELEVATED" ? "b-amber" : "b-green") + '">' + esc(d.level) + '</span></h3><button type="button" class="btn btn-ghost btn-sm" id="rrThClose">✕</button></div>' +
        '<div class="mb-10"><img src="/assets/security-threat-radar.svg" alt="Zero-Trust Threat Radar" style="width:100%;border-radius:12px;display:block;" /></div>' +
        '<div class="rr-threat-drawer-grid">' +
          '<div class="rr-threat-cell"><strong>' + (m.blocked24h || 0) + '</strong><span>401/403 Blocked (24h)</span></div>' +
          '<div class="rr-threat-cell"><strong>' + (m.rateLimited24h || 0) + '</strong><span>429 Rate Limited</span></div>' +
          '<div class="rr-threat-cell"><strong>' + (m.critAlerts || 0) + '</strong><span>Critical Alerts</span></div>' +
          '<div class="rr-threat-cell"><strong>' + (m.firewallRules || 0) + '</strong><span>IP Firewall Rules</span></div>' +
          '<div class="rr-threat-cell"><strong>' + (m.expiringToks || 0) + '</strong><span>Tokens Exp &lt;7d</span></div>' +
          '<div class="rr-threat-cell"><strong>' + (m.activeSessions || 0) + '</strong><span>Active Sessions</span></div>' +
        "</div>" +
        '<div class="card-title mt-10">Recent Blocked / Suspicious Events (24h)</div>' +
        '<div style="max-height:170px;overflow-y:auto;" class="mb-12">' +
          ((d.recentThreats && d.recentThreats.length)
            ? d.recentThreats.map((t) => '<div class="rr-tok-check-row"><div><span class="badge b-red">' + esc(t.statusCode) + '</span> <strong class="mono">' + esc(t.code || t.source) + '</strong> <span class="muted text-xs mono">' + esc(t.ip || "") + '</span></div><span class="muted text-xs mono">' + esc(new Date(t.timestamp).toLocaleTimeString()) + "</span></div>").join("")
            : '<div class="badge b-green">ZERO BLOCKED INTRUSION ATTEMPTS IN LAST 24H</div>') +
        "</div>" +
        '<div class="flex gap-8 wrap">' +
          '<button type="button" class="btn btn-cyan btn-sm" data-th-nav="apps">Open IP Firewall</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-th-nav="alerts">Open Alerts</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-th-nav="profile">Profile &amp; Telegram</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" data-th-nav="logs">Full Error Logs</button>' +
        "</div>" +
      "</div>";
    document.body.appendChild(bd);
    const close = () => bd.remove();
    bd.addEventListener("click", (e) => {
      if (e.target === bd) close();
      const nav = e.target.closest("[data-th-nav]");
      if (nav) { close(); if (typeof window.switchTab === "function") window.switchTab(nav.getAttribute("data-th-nav")); }
    });
    bd.querySelector("#rrThClose").addEventListener("click", close);
  }

  function mountThreatPill() {
    const topRight = document.querySelector(".topbar-right");
    if (!topRight || document.getElementById("rrThreatPillBtn")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rrThreatPillBtn";
    btn.className = "rr-threat-btn";
    btn.title = "Live Security Threat Shield";
    btn.innerHTML = SHIELD_SVG + '<span id="rrThreatPillTxt">SAFE</span>';
    btn.addEventListener("click", openThreatModal);
    const profWrap = document.getElementById("v5ProfileBtn") && document.getElementById("v5ProfileBtn").parentElement;
    if (profWrap && profWrap.parentElement === topRight) topRight.insertBefore(btn, profWrap);
    else topRight.appendChild(btn);
  }

  async function refreshThreatShield() {
    if (typeof window.api !== "function") return;
    mountThreatPill();
    try {
      threatCache = await window.api("/api/security/threats");
      const btn = document.getElementById("rrThreatPillBtn");
      const txt = document.getElementById("rrThreatPillTxt");
      if (btn && threatCache) {
        btn.classList.toggle("lvl-elevated", threatCache.level === "ELEVATED");
        btn.classList.toggle("lvl-high", threatCache.level === "HIGH");
      }
      if (txt && threatCache) txt.textContent = threatCache.level || "SAFE";
    } catch {}
  }

  // 4. Sync Topbar Profile Avatar Pill & Theme/Accent (works on boot AND live on profile save)
  function applyTopbarProfileBadge(userObj, metaObj, prefsObj) {
    const u = userObj || {};
    const pm = metaObj || u.profileMeta || {};
    const pr = prefsObj || u.preferences || {};
    if (pr.accent && !document.documentElement.getAttribute("data-accent")) {
      document.documentElement.setAttribute("data-accent", pr.accent);
    }
    const pBtn = document.getElementById("v5ProfileBtn");
    if (!pBtn) return;
    let chip = pBtn.querySelector(".rr-top-av-chip");
    if (!chip) {
      chip = document.createElement("span");
      chip.className = "rr-top-av-chip";
      const oldSvg = pBtn.querySelector("svg");
      if (oldSvg) oldSvg.replaceWith(chip);
      else pBtn.insertBefore(chip, pBtn.firstChild);
    }
    chip.style.background = AVATAR_BG[pm.avatarStyle] || AVATAR_BG.crimson;
    const em = pm.avatarEmblem;
    chip.textContent = em === "bolt" ? "⚡" : em === "shield" ? "🛡" : em === "terminal" ? ">_" : em === "rocket" ? "🚀" : em === "globe" ? "🌐" : String(u.username || "RR").slice(0, 2).toUpperCase();
  }
  window.syncTopbarProfileBadge = applyTopbarProfileBadge;

  async function syncProfileAvatarAndTheme() {
    try {
      const r = await fetch("/api/auth/me", { credentials: "same-origin" }).then((x) => x.json()).catch(() => null);
      if (!r || !r.authenticated || !r.user) return;
      applyTopbarProfileBadge(r.user, r.user.profileMeta, r.user.preferences);
    } catch {}
  }

  // 5. Throttled Live SSE Relay Hook for Active Studios
  let lastLiveSyncMs = 0;
  window.onRedRelayLiveSync = function (kind) {
    const now = Date.now();
    if (kind === "telemetry" && now - lastLiveSyncMs < 4500) return;
    lastLiveSyncMs = now;
    if (kind === "node_status") refreshThreatShield();
  };

  setTimeout(() => {
    mountThreatPill();
    refreshThreatShield();
    syncProfileAvatarAndTheme();
  }, 600);
  setInterval(() => {
    if (!document.hidden) refreshThreatShield();
  }, 45000);
})();
