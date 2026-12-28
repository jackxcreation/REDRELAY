(function () {
  "use strict";

  const ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
  const ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
  const prefersReduced = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("lpToast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
  }

  async function copyText(str) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        showToast("Copied to clipboard!");
        return;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast("Copied to clipboard!");
    } catch {}
  }

  // 1. Theme Sync (shares preference with console, zero secrets)
  const savedTheme = localStorage.getItem("rr_theme_v5") || "dark";
  document.documentElement.setAttribute("data-theme", savedTheme);
  const themeBtn = document.getElementById("lpThemeBtn");
  function syncThemeBtn() {
    if (!themeBtn) return;
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    themeBtn.innerHTML = cur === "dark" ? ICON_SUN : ICON_MOON;
  }
  syncThemeBtn();
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const next = (document.documentElement.getAttribute("data-theme") || "dark") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("rr_theme_v5", next); } catch {}
      syncThemeBtn();
    });
  }

  // Mobile Menu Drawer
  const mobBtn = document.getElementById("lpMobileBtn");
  const mobDrawer = document.getElementById("lpMobileDrawer");
  if (mobBtn && mobDrawer) {
    mobBtn.addEventListener("click", () => mobDrawer.classList.toggle("hidden"));
    mobDrawer.addEventListener("click", (e) => {
      if (e.target.tagName === "A") mobDrawer.classList.add("hidden");
    });
  }

  // 2. Auth-Aware Navbar Upgrade (logged-in users see 1-click Open Console!)
  fetch("/api/auth/me", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (!d || !d.ok || !d.authenticated || !d.user) return;
      const loginBtn = document.getElementById("lpLoginNavBtn");
      const ctaBtn = document.getElementById("lpCtaNavBtn");
      const heroBtn = document.getElementById("lpHeroPrimaryBtn");
      const botBtn = document.getElementById("lpBottomCtaBtn");
      if (loginBtn) { loginBtn.textContent = "@" + d.user.username; loginBtn.href = "/console"; }
      if (ctaBtn) { ctaBtn.textContent = "Open Console →"; ctaBtn.href = "/console"; }
      if (heroBtn) { heroBtn.textContent = "Open Live Console →"; heroBtn.href = "/console"; }
      if (botBtn) { botBtn.textContent = "Go to Dashboard →"; botBtn.href = "/console"; }
    })
    .catch(() => {});

  // 3. Scroll Progress Neon Laser + Sticky Navbar Elevation
  const scrollBar = document.getElementById("lpScrollBar");
  const navbar = document.getElementById("lpNavbar");
  let scrollTick = false;
  function onScrollFrame() {
    scrollTick = false;
    const docH = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const pct = Math.min(100, Math.max(0, (window.scrollY / docH) * 100));
    if (scrollBar) scrollBar.style.width = pct.toFixed(1) + "%";
    if (navbar) navbar.classList.toggle("scrolled", window.scrollY > 18);
  }
  window.addEventListener("scroll", () => {
    if (!scrollTick) { scrollTick = true; requestAnimationFrame(onScrollFrame); }
  }, { passive: true });
  onScrollFrame();

  // 4. IntersectionObserver Scroll Reveal + Animated Counter Roll-Up
  const revealEls = document.querySelectorAll("[data-reveal]");
  if ("IntersectionObserver" in window && !prefersReduced) {
    const revObs = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        const delay = Number(en.target.getAttribute("data-reveal-delay") || 0);
        if (delay) en.target.style.transitionDelay = delay + "ms";
        en.target.classList.add("is-visible");
        revObs.unobserve(en.target);
      });
    }, { threshold: 0.12, rootMargin: "0px 0px -30px 0px" });
    revealEls.forEach((el) => revObs.observe(el));
    /* lp-reveal safety fallback */
    const revealAllNow = () => revealEls.forEach((el) => el.classList.add("is-visible"));
    setTimeout(revealAllNow, 1000);
    window.addEventListener("beforeprint", revealAllNow);
  } else {
    revealEls.forEach((el) => el.classList.add("is-visible"));
  }

  const countEls = document.querySelectorAll("[data-count]");
  if ("IntersectionObserver" in window && !prefersReduced) {
    const cntObs = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (!en.isIntersecting) return;
        const el = en.target;
        const target = Number(el.getAttribute("data-count") || 0);
        const suffix = el.getAttribute("data-suffix") || "";
        const start = performance.now();
        const dur = 900;
        const step = (now) => {
          const t = Math.min(1, (now - start) / dur);
          const eased = 1 - Math.pow(1 - t, 3);
          el.textContent = Math.round(target * eased) + suffix;
          if (t < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
        cntObs.unobserve(el);
      });
    }, { threshold: 0.35 });
    countEls.forEach((el) => cntObs.observe(el));
  }

  // 5. 60fps Interactive Network Mesh Particle Canvas
  const netCanvas = document.getElementById("lpNetCanvas");
  if (netCanvas && !prefersReduced) {
    const ctx = netCanvas.getContext("2d");
    let w = 0, h = 0;
    const mouse = { x: -999, y: -999 };
    const pts = [];

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      w = window.innerWidth;
      h = window.innerHeight;
      netCanvas.width = Math.round(w * dpr);
      netCanvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const targetCount = w < 700 ? 22 : 42;
      while (pts.length < targetCount) {
        pts.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * 0.35,
          vy: (Math.random() - 0.5) * 0.35,
          r: 1.4 + Math.random() * 1.4,
          c: Math.random() > 0.5 ? "#38bdf8" : "#ff405e"
        });
      }
    }
    resize();
    window.addEventListener("resize", resize, { passive: true });
    window.addEventListener("pointermove", (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });

    let animRunning = !document.hidden;
    let rafId = null;
    document.addEventListener("visibilitychange", () => {
      animRunning = !document.hidden;
      if (!animRunning) {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      } else if (rafId === null) {
        rafId = requestAnimationFrame(tick);
      }
    });

    function tick() {
      if (!animRunning) { rafId = null; return; }
      rafId = requestAnimationFrame(tick);
      ctx.clearRect(0, 0, w, h);
      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        p.x += p.vx;
        p.y += p.vy;
        if (p.x < 0 || p.x > w) p.vx *= -1;
        if (p.y < 0 || p.y > h) p.vy *= -1;

        for (let j = i + 1; j < pts.length; j++) {
          const q = pts[j];
          const dx = p.x - q.x, dy = p.y - q.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 135) {
            const alpha = (1 - dist / 135) * (isLight ? 0.14 : 0.18);
            ctx.strokeStyle = "rgba(56,189,248," + alpha.toFixed(3) + ")";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(q.x, q.y);
            ctx.stroke();
          }
        }
        const md = Math.hypot(p.x - mouse.x, p.y - mouse.y);
        if (md < 160) {
          ctx.strokeStyle = "rgba(255,64,94," + ((1 - md / 160) * 0.32).toFixed(3) + ")";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.stroke();
        }
        ctx.fillStyle = p.c;
        ctx.globalAlpha = isLight ? 0.45 : 0.62;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    requestAnimationFrame(tick);
  }

  // 6. Specular Pointer Spotlight on Glass Cards
  if (!prefersReduced) {
    let activeSpot = null;
    document.addEventListener("pointermove", (e) => {
      const card = e.target && e.target.closest ? e.target.closest(".lp-spot") : null;
      if (activeSpot && activeSpot !== card) activeSpot.style.setProperty("--on", "0");
      activeSpot = card;
      if (card) {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", (e.clientX - r.left).toFixed(1) + "px");
        card.style.setProperty("--my", (e.clientY - r.top).toFixed(1) + "px");
        card.style.setProperty("--on", "1");
      }
    }, { passive: true });
  }

  // 7. Interactive Hero Simulator (Live SET + Failover Mode Toggle)
  let failoverActive = false;
  let simCount = 1;
  const simLog = document.getElementById("lpHeroSimLog");
  const modePill = document.getElementById("lpHeroModePill");
  const phoneNode = document.getElementById("lpSvgPhoneNode");
  const cloudNode = document.getElementById("lpSvgCloudNode");
  const phoneBadge = document.getElementById("lpSvgPhoneBadge");
  const cloudBadge = document.getElementById("lpSvgCloudBadge");
  const bridgeLbl = document.getElementById("lpSvgBridgeLbl");
  const pathPhone = document.getElementById("lpPathHubPhone");
  const pathCloud = document.getElementById("lpPathHubCloud");
  const pktPrimary = document.getElementById("lpPktPrimary");
  const pktStandby = document.getElementById("lpPktStandby");

  const pingBtn = document.getElementById("lpSimPingBtn");
  const foBtn = document.getElementById("lpSimFailoverBtn");

  if (pingBtn) {
    pingBtn.addEventListener("click", () => {
      simCount++;
      const netMs = failoverActive ? (22 + Math.random() * 8) : (12 + Math.random() * 6);
      const total = (netMs + 1.5).toFixed(1);
      const target = failoverActive ? "Standby Render Cloud" : "Termux Phone Redis 8";
      if (simLog) {
        simLog.innerHTML = '<span class="lp-log-ok">DEMO</span> Sample SET order:' + (1000 + simCount) + ' "paid" EX 3600 -> <strong>' + total + 'ms</strong> (illustrative) via <strong>' + target + "</strong>";
      }
      if (modePill) modePill.textContent = (failoverActive ? "Demo · failover (~" : "Demo · normal (~") + Math.round(Number(total)) + "ms)";
    });
  }

  if (foBtn) {
    foBtn.addEventListener("click", () => {
      failoverActive = !failoverActive;
      if (failoverActive) {
        foBtn.textContent = "Restore primary node (demo)";
        if (phoneNode) phoneNode.setAttribute("opacity", "0.35");
        if (cloudNode) cloudNode.setAttribute("opacity", "1");
        if (phoneBadge) phoneBadge.textContent = "OFFLINE · FENCED";
        if (cloudBadge) cloudBadge.textContent = "STANDBY ACTIVE";
        if (bridgeLbl) bridgeLbl.textContent = "Bridge: Replayed";
        if (pathPhone) pathPhone.setAttribute("opacity", "0.2");
        if (pathCloud) pathCloud.setAttribute("opacity", "1");
        if (pktPrimary) pktPrimary.setAttribute("opacity", "0.15");
        if (pktStandby) pktStandby.setAttribute("opacity", "1");
        if (modePill) modePill.textContent = "Demo · failover state";
        if (simLog) {
          simLog.innerHTML = '<span class="lp-log-warn">DEMO · FAILOVER</span> Simulated primary disconnect -> buffered writes in bridge -> restored snapshot to standby -> switched route without changing client URI.';
        }
      } else {
        foBtn.textContent = "Simulate node failure";
        if (phoneNode) phoneNode.setAttribute("opacity", "1");
        if (cloudNode) cloudNode.setAttribute("opacity", "0.65");
        if (phoneBadge) phoneBadge.textContent = "PRIMARY · ACTIVE";
        if (cloudBadge) cloudBadge.textContent = "STANDBY · READY";
        if (bridgeLbl) bridgeLbl.textContent = "Bridge: Idle";
        if (pathPhone) pathPhone.setAttribute("opacity", "1");
        if (pathCloud) pathCloud.setAttribute("opacity", "0.38");
        if (pktPrimary) pktPrimary.setAttribute("opacity", "1");
        if (pktStandby) pktStandby.setAttribute("opacity", "0.25");
        if (modePill) modePill.textContent = "Demo · illustrative latency";
        if (simLog) {
          simLog.innerHTML = '<span class="lp-log-ok">DEMO · FAILBACK</span> Simulated primary reconnect -> fenced standby (-@write) -> synced keys back to primary -> route restored.';
        }
      }
    });
  }

  // 8. Interactive 3-Mode Architecture Explorer
  const ARCH_DATA = {
    relay: {
      nodes: [
        { b: "1 · CLIENT", c: "#ff405e", t: "App / redrelay-sdk", s: "Reads REDRELAY_URI\nAuto-pipelines commands\nTLS 1.3 HTTPS / WSS" },
        { b: "2 · GATEWAY", c: "#38bdf8", t: "Central Hub", s: "Verifies jrt_ HMAC token\nEnforces DB & Key Prefix\nRate-limit & Idempotency" },
        { b: "3 · UPLINK", c: "#10b981", t: "Outbound WSS", s: "Initiated by Edge Node\nZero inbound router ports\nSurvives 4G/5G CGNAT" },
        { b: "4 · ENGINE", c: "#a78bfa", t: "Local Redis 7 / 8", s: "Unix Socket IPC\nAOF everysec durable\nReal-time telemetry" }
      ],
      title: "Zero-Port Outbound TLS WebSocket Relay",
      desc: "Unlike traditional self-hosting that breaks behind mobile 4G/5G CGNAT, your edge node dials OUT to Central Hub over standard port 443.",
      steps: [
        "1. App calls redis.set() via redrelay-sdk or HTTP POST /db/0.",
        "2. Central Hub verifies token scope, rate limit & idempotency key.",
        "3. Command multiplexes over warm WSS uplink straight to your device.",
        "4. Agent executes on local Redis & returns 4-stage waterfall timings."
      ]
    },
    failover: {
      nodes: [
        { b: "1 · FENCE", c: "#f59e0b", t: "ACL Fence Primary", s: "Applies -@write ACL\nCaptures immutable RDB\nBlocks split-brain writes" },
        { b: "2 · BRIDGE", c: "#ff405e", t: "MongoDB OpLog", s: "Durable write buffering\nSurvives 30s changeover\nUnique opId per write" },
        { b: "3 · HYDRATE", c: "#10b981", t: "Standby / GH Slot B", s: "Strict snapshot restore\nAtomic Lua dedup replay\nZero duplicate INCRs" },
        { b: "4 · CUTOVER", c: "#38bdf8", t: "Verified Route Flip", s: "Commits route in Mongo\nExisting REDRELAY_URI\nZero app downtime" }
      ],
      title: "Zero-Loss Failover & Blue-Green Rotation",
      desc: "If your phone disconnects or a GitHub runner reaches its runtime limit, Central Hub keeps writes alive using a durable MongoDB Bridge and atomic Lua deduplication.",
      steps: [
        "1. Hub verifies physical serverFenced=true OR GitHub API completion.",
        "2. Live writes buffer durably in MongoDB BridgeOpLog during handover.",
        "3. Standby restores immutable snapshot & replays OpLog exactly once.",
        "4. Logical node route flips transparently — zero .env edits needed."
      ]
    },
    security: {
      nodes: [
        { b: "1 · SCOPES", c: "#a78bfa", t: "Scoped jrt_ Tokens", s: "HMAC-SHA256 + Pepper\nAllowed DBs [0..31]\nStrict Key Prefix guard" },
        { b: "2 · ACL SPLIT", c: "#ff405e", t: "rr_admin / rr_runtime", s: "Runtime blocks @admin\nAdmin isolated for ops\nACL GETUSER readback" },
        { b: "3 · BACKUPS", c: "#10b981", t: "AES-256-GCM RRB3", s: "Streaming encryption\nAuthenticated keyId AAD\nOffsite S3 / R2 DR" },
        { b: "4 · HARDENED", c: "#38bdf8", t: "Zero-Trust Hub", s: "HttpOnly + CSRF header\nStrict self-only CSP\nSSRF IP/DNS blocking" }
      ],
      title: "Defense-in-Depth Security From Browser to Redis",
      desc: "Every layer assumes zero trust: tokens are never stored plaintext, browser sessions block XSS/CSRF, and local Redis physically enforces ACL boundaries.",
      steps: [
        "1. Raw jrt_ tokens & master passwords are shown once & HMAC-hashed.",
        "2. Agent blocks dangerous commands (EVAL, CONFIG, FLUSHALL) on app traffic.",
        "3. Backups encrypt via AES-256-GCM before touching disk or S3/R2.",
        "4. All webhooks & MongoDB Bridge URIs block private/loopback SSRF IPs."
      ]
    }
  };

  function renderArchMode(mode) {
    const d = ARCH_DATA[mode] || ARCH_DATA.relay;
    const stage = document.getElementById("lpArchStage");
    const explain = document.getElementById("lpArchExplain");
    if (stage) {
      stage.innerHTML = '<div class="lp-arch-flow">' + d.nodes.map((n, i) =>
        '<div class="lp-af-node" style="animation-delay:' + (i * 70) + 'ms;border-color:' + n.c + '66;">' +
          '<span class="lp-badge" style="background:' + n.c + '22;color:' + n.c + ';border:1px solid ' + n.c + '55;align-self:flex-start;">' + esc(n.b) + "</span>" +
          "<strong>" + esc(n.t) + "</strong>" +
          "<small>" + esc(n.s).replace(/\n/g, "<br/>") + "</small>" +
        "</div>"
      ).join("") + "</div>";
    }
    if (explain) {
      explain.innerHTML =
        "<div><h4>" + esc(d.title) + "</h4><p style='margin-top:6px;'>" + esc(d.desc) + "</p></div>" +
        '<ul class="lp-arch-steps">' + d.steps.map((s) => "<li>" + esc(s) + "</li>").join("") + "</ul>";
    }
  }
  renderArchMode("relay");
  document.querySelectorAll("[data-arch-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-arch-mode]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderArchMode(btn.getAttribute("data-arch-mode"));
    });
  });

  // 9. Interactive 4-Platform Setup Walkthrough
  const SETUP_DATA = {
    termux: {
      title: "TERMUX BASH — AUTO-HEAL PREVIEW",
      preview:
        '<span class="tc">~ $</span> pkg update -y &amp;&amp; pkg install -y nodejs-lts\n' +
        '<span class="tc">~ $</span> npm install -g redrelay@latest\n\n' +
        '<span class="ty">[1/6]</span> Verifying Official F-Droid Termux...\n' +
        '<span class="tg">  OK:</span> Verified F-Droid Termux (v0.118.3)\n' +
        '<span class="ty">[2/6]</span> Checking OpenSSL &amp; Redis ABI...\n' +
        '<span class="tg">  OK:</span> Auto-synced openssl + redis-server\n' +
        '<span class="ty">[4/6]</span> Writing ~/.termux/boot/01-redrelay.sh\n' +
        '<span class="ty">[5/6]</span> Opening Chrome -> Tap Add &amp; Connect\n' +
        '<span class="tg">  APPROVED!</span> Linked as nd_e629eb (@jack09)\n' +
        '<span class="tc">~ $</span> redrelay status\n' +
        '  Daemon     : <span class="tg">RUNNING (PID 24885)</span>\n' +
        '  WSS Uplink : <span class="tg">CONNECTED</span>',
      steps: [
        { t: "Install 3 Official F-Droid Apps", tag: "F-DROID ONLY", p: "Install Termux, Termux:API, and Termux:Boot from F-Droid (avoid Google Play Store build). Set Battery -> Unrestricted for Termux.", c: "https://f-droid.org/packages/com.termux/\nhttps://f-droid.org/packages/com.termux.api/\nhttps://f-droid.org/packages/com.termux.boot/" },
        { t: "Install Node.js LTS & RedRelay", tag: "AUTO-SETUP", p: "Run this single command in Termux. Postinstall auto-installs/updates OpenSSL + Redis, writes boot script, and starts browser pairing.", c: "pkg update -y && pkg upgrade -y && pkg install -y nodejs-lts\nnpm install -g redrelay@latest" },
        { t: "Fallback Setup & Health Check", tag: "VERIFY LIVE", p: "If npm skipped postinstall, run redrelay setup. Approve in Chrome (auto-opens via termux-open-url), then verify status & RTT.", c: "redrelay setup\nredrelay status && redrelay doctor --net" }
      ]
    },
    render: {
      title: "RENDER CONTAINER — ZERO-TOUCH BOOT",
      preview:
        '<span class="tc">[Render Build]</span> RENDER=true detected -> Rootless Redis ready\n' +
        '<span class="tc">[Render Start]</span> Binding $PORT -> GET /_redrelay/ping\n' +
        '<span class="tc">[Render Start]</span> Bootstrapping via REDRELAY_CLOUD_KEY...\n' +
        '<span class="tg">[Render Live ]</span> Auto-paired &amp; approved! Zero Chrome needed\n' +
        '<span class="tg">[Render Live ]</span> Local Redis UP + ACL rr_admin/rr_runtime\n' +
        '<span class="tg">[Hub Ping    ]</span> 5-min Keep-Alive PONG OK (38ms)',
      steps: [
        { t: "Generate Scoped REDRELAY_CLOUD_KEY", tag: "HUB KEY", p: "Sign in to Central Hub -> click + Link -> Render Cloud (Auto) -> create an isolated service key with 2-phase rotation support.", c: "REDRELAY_CLOUD_KEY=rrck_<paste_scoped_key>\nREDRELAY_HUB_URL=https://redrelay.onrender.com" },
        { t: "Configure Render Web Service", tag: "NODE 20", p: "Connect a repo with package.json (redrelay ^3.2.7) and set these exact Build & Start commands.", c: "Build Command : npm install redrelay@latest\nStart Command : npx redrelay start" },
        { t: "Deploy & Pair as HA Standby", tag: "AUTO-ALIVE", p: "Deploy on Render. Within ~60s it appears with a cyan RENDER badge and 5-minute keep-alive pings — optionally attach as standby for your Phone!", c: "GET https://<your-service>.onrender.com/_redrelay/ping" }
      ]
    },
    github: {
      title: "GITHUB ACTIONS — BLUE-GREEN ORCHESTRATOR",
      preview:
        '<span class="ty">[Hub Dispatch]</span> Workflow v5 synced (redrelay@3.2.7)\n' +
        '<span class="tc">[Slot Secret ]</span> Dynamic inputs.slot_id -> REDRELAY_CLOUD_KEY_B\n' +
        '<span class="tc">[Runner Boot ]</span> Stopping default systemd redis-server...\n' +
        '<span class="tg">[Runner Live ]</span> ACL-hardened Redis UP + WSS Connected\n' +
        '<span class="tg">[Blue-Green  ]</span> Slot A fenced -> Snapshot restored -> Bridge flushed!',
      steps: [
        { t: "Connect GitHub OAuth or Scoped PAT", tag: "WORKFLOW v5", p: "Open GitHub Workflows in Central Hub and connect GitHub. Hub automatically creates a private runner repo with dynamic per-slot secrets.", c: "Console -> GitHub Workflows -> Connect GitHub" },
        { t: "Attach Durable MongoDB Bridge (Optional)", tag: "ZERO-LOSS", p: "Add a public TLS MongoDB Atlas URI so live writes during 30s runner rotations replay atomically via Lua dedup.", c: "Bridge Policy: persistent_mongodb (SSRF-guarded)" },
        { t: "Enable Emergency Failover Backup", tag: "HA BACKUP", p: "Turn on Emergency Backup — if your Phone/PC goes offline, Hub auto-dispatches a runner, restores your latest snapshot, and routes existing URIs.", c: "Console -> GitHub Workflows -> Launch Workflow" }
      ]
    },
    pc: {
      title: "WINDOWS / MACOS / LINUX — PC AUTO SETUP",
      preview:
        '<span class="tc">$</span> npm install -g redrelay@latest\n' +
        '<span class="ty">[1/4]</span> Local Redis engine detected -> NATIVE / WSL2 / DOCKER\n' +
        '<span class="tg">[2/4]</span> Silent OS background auto-start installed\n' +
        '<span class="ty">[3/4]</span> Browser opened -> Click Add &amp; Connect\n' +
        '<span class="tg">[4/4]</span> RedRelay PC Node is LIVE &amp; RUNNING!',
      steps: [
        { t: "Install Redis Engine (If Not Already Installed)", tag: "WIN / MAC / LINUX", p: "Pick any one option — or simply keep Docker Desktop open (RedRelay auto-runs redis:7-alpine).", c: "# Windows : winget install -e --id Redis.Redis\n# macOS   : brew install redis\n# Linux   : sudo apt install -y redis-server" },
        { t: "Install & Pair RedRelay Globally", tag: "NODE 20+", p: "Install redrelay globally. Setup configures silent background autostart (Windows VBS, macOS LaunchAgent, Linux systemd) and opens browser pairing.", c: "npm install -g redrelay@latest\nredrelay setup" },
        { t: "Verify Daemon, Stats & Encrypted Backup", tag: "CLI READY", p: "Check live daemon health, local Redis telemetry, and create your first AES-256-GCM verified backup.", c: "redrelay status && redrelay stats\nredrelay backup create" }
      ]
    }
  };

  function renderSetupPlat(plat) {
    const d = SETUP_DATA[plat] || SETUP_DATA.termux;
    const stage = document.getElementById("lpSetupStage");
    if (!stage) return;
    stage.innerHTML =
      '<div class="lp-step-list">' + d.steps.map((s, idx) =>
        '<div class="lp-step-box lp-spot">' +
          '<div class="lp-step-top">' +
            '<div class="lp-step-num"><i>0' + (idx + 1) + "</i><span>" + esc(s.t) + "</span></div>" +
            '<span class="lp-badge lp-b-cyan">' + esc(s.tag) + "</span>" +
          "</div>" +
          "<p>" + esc(s.p) + "</p>" +
          '<div class="lp-step-cmd"><span>' + esc(s.c) + '</span><button type="button" class="lp-copy-mini" data-lp-copy="' + esc(s.c) + '">Copy</button></div>' +
        "</div>"
      ).join("") + "</div>" +
      '<div class="lp-setup-preview">' +
        '<div class="lp-stage-top"><div class="lp-dots"><span></span><span></span><span></span></div><div class="lp-stage-title">' + esc(d.title) + '</div><span class="lp-badge lp-b-green">LIVE</span></div>' +
        '<div class="lp-term-box">' + d.preview + "</div>" +
      "</div>";
  }
  renderSetupPlat("termux");
  document.querySelectorAll("[data-lp-plat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-lp-plat]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderSetupPlat(btn.getAttribute("data-lp-plat"));
    });
  });

  // 10. Interactive REDRELAY_URI Anatomy + Multi-Language Code Playground
  const URI_PARTS = {
    proto: "<strong>Protocol Scheme (<code>redrelay://</code>):</strong> Enforces TLS HTTPS/WSS automatically for all remote hosts — plaintext connections are blocked by default.",
    token: "<strong>Scoped Token (<code>jrt_...</code>):</strong> Least-privilege API token HMAC-hashed in MongoDB. Supports readonly/readwrite roles, rate limits, key prefix locks, and instant revocation.",
    host: "<strong>Central Hub Host (<code>redrelay.onrender.com</code>):</strong> Your zero-port cloud relay endpoint that routes commands over encrypted WebSockets to your active edge node.",
    db: "<strong>Logical Database Index (<code>/0</code>):</strong> Targets any isolated Redis DB from <code>0</code> to <code>31</code> — keep separate apps cleanly partitioned on one phone.",
    node: "<strong>Logical Node ID (<code>node=nd_...</code>):</strong> Stays permanent forever — even during Auto-Failover to Render or GitHub Cloud, your app never edits this URI.",
    app: "<strong>Application Label (<code>app=ecom_api</code>):</strong> Identifies your backend inside the Connected Applications monitor with per-app P95 latency & disconnect controls."
  };

  document.querySelectorAll("[data-uri-part]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-uri-part]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const box = document.getElementById("lpUriInfo");
      if (box) box.innerHTML = URI_PARTS[btn.getAttribute("data-uri-part")] || "";
    });
  });

  const originHost = (location.host && !location.host.startsWith("file")) ? location.host : "redrelay.onrender.com";
  const originUrl = (location.origin && location.origin.startsWith("http")) ? location.origin : "https://redrelay.onrender.com";
  const wsUrl = originUrl.replace(/^http/i, "ws");

  const CODE_SNIPPETS = {
    sdk: '# 1. Add ONE line to your .env file:\nREDRELAY_URI=redrelay://jrt_your_token@' + originHost + '/0?node=nd_your_node&app=ecom_api\n\n// 2. npm install redrelay-sdk  ->  Drop-in ioredis adapter!\nconst { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis(); // automatically reads process.env.REDRELAY_URI\n\nawait redis.set("user:101", JSON.stringify({ name: "Jack", plan: "pro" }), "EX", 3600);\nconst user = JSON.parse(await redis.get("user:101"));\nconsole.log("Loaded from Edge Redis:", user);',
    py: 'import requests\n\nHUB = "' + originUrl + '/db/0"\nHEADERS = {"Authorization": "Bearer jrt_your_token"}\n\n# Set key with 1 hour TTL\nrequests.post(HUB, headers=HEADERS, json=["SET", "session:py", "active", "EX", "3600"])\n\n# Read value back\nres = requests.post(HUB, headers=HEADERS, json=["GET", "session:py"]).json()\nprint("Edge Redis Value:", res)',
    curl: 'curl -X POST "' + originUrl + '/db/0" \\\n  -H "Authorization: Bearer jrt_your_token" \\\n  -H "Content-Type: application/json" \\\n  -d \'["SET", "hello", "from-redrelay", "EX", "3600"]\'',
    ws: 'import WebSocket from "ws";\n\nconst ws = new WebSocket("' + wsUrl + '/db/0?app=realtime_worker", {\n  headers: { Authorization: "Bearer jrt_your_token" }\n});\n\nws.on("open", () => {\n  ws.send(JSON.stringify({ id: "req_1", cmd: ["INCR", "live:visitors"] }));\n});\nws.on("message", (raw) => console.log("Reply:", JSON.parse(raw)));',
    pipe: '// Execute up to 100 commands in ONE network round-trip!\nconst res = await fetch("' + originUrl + '/db/0/pipeline", {\n  method: "POST",\n  headers: {\n    "Authorization": "Bearer jrt_your_token",\n    "Content-Type": "application/json"\n  },\n  body: JSON.stringify([\n    ["SET", "order:901", "confirmed"],\n    ["INCR", "stats:orders_today"],\n    ["GET", "stats:orders_today"]\n  ])\n});\nconsole.log(await res.json());'
  };

  let activeCodeLang = "sdk";
  function renderCodeLang(lang) {
    activeCodeLang = lang;
    const el = document.getElementById("lpCodeDisplay");
    if (el) el.textContent = CODE_SNIPPETS[lang] || CODE_SNIPPETS.sdk;
  }
  renderCodeLang("sdk");

  document.querySelectorAll("[data-lang]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-lang]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      renderCodeLang(btn.getAttribute("data-lang"));
    });
  });

  const copyCodeBtn = document.getElementById("lpCopyCodeBtn");
  if (copyCodeBtn) {
    copyCodeBtn.addEventListener("click", () => copyText(CODE_SNIPPETS[activeCodeLang] || ""));
  }

  // Global copy delegation
  document.addEventListener("click", (e) => {
    const cBtn = e.target.closest("[data-lp-copy]");
    if (cBtn) {
      copyText(cBtn.getAttribute("data-lp-copy") || "");
      const orig = cBtn.textContent;
      cBtn.textContent = "Copied!";
      setTimeout(() => { cBtn.textContent = orig; }, 1300);
    }
  });

  // 11. Live Accent Switcher & Typing Web CLI Inside Console Preview
  document.querySelectorAll("[data-lp-accent]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-lp-accent]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const acc = btn.getAttribute("data-lp-accent");
      if (acc === "coral") document.documentElement.removeAttribute("data-lp-accent");
      else document.documentElement.setAttribute("data-lp-accent", acc);
    });
  });

  const mockTerm = document.getElementById("lpMockTerm");
  const mockOps = document.getElementById("lpMockOps");
  if (mockTerm) {
    const cliScript = [
      'db:0> PING\nPONG (13.4ms)',
      'db:0> SET session:jack "{\\"role\\":\\"admin\\",\\"edge\\":true}" EX 3600\nOK (15.1ms)',
      'db:0> HSET metrics:edge node "moto-edge-70" acl "rr_runtime" aof "everysec"\n(integer) 3 (14.6ms)',
      'db:0> INFO memory\nused_memory_human:1.42M | maxmemory_human:512.00M (12.9ms)'
    ];
    let idx = 0;
    const renderCliCycle = () => {
      const slice = cliScript.slice(0, (idx % cliScript.length) + 1);
      mockTerm.textContent = slice.join("\n\n");
      if (mockOps) mockOps.textContent = (42 + ((idx * 7) % 24)) + " ops/s";
      idx++;
    };
    renderCliCycle();
    if (!prefersReduced) setInterval(renderCliCycle, 2800);
  }

  // 12. FAQ Accordion
  document.querySelectorAll(".lp-faq-q").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = btn.closest(".lp-faq-item");
      if (item) item.classList.toggle("open");
    });
  });
})();


