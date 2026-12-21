(function () {
  "use strict";

  const prefersReduced = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function showApToast(msg) {
    const el = document.getElementById("apToast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showApToast._t);
    showApToast._t = setTimeout(() => el.classList.remove("show"), 2100);
  }

  async function copyText(str) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        showApToast("Copied to clipboard!");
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
      showApToast("Copied to clipboard!");
    } catch {}
  }

  // 1. Live 60fps Particle Network Mesh Canvas (identical feel to landing.html)
  const canvas = document.getElementById("authNetCanvas");
  if (canvas && !prefersReduced) {
    const ctx = canvas.getContext("2d");
    let w = 0;
    let h = 0;
    const mouse = { x: -999, y: -999 };
    const pts = [];

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      w = window.innerWidth;
      h = window.innerHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = w < 700 ? 18 : 34;
      while (pts.length < count) {
        pts.push({
          x: Math.random() * w,
          y: Math.random() * h,
          vx: (Math.random() - 0.5) * 0.34,
          vy: (Math.random() - 0.5) * 0.34,
          r: 1.3 + Math.random() * 1.4,
          c: Math.random() > 0.5 ? "#38bdf8" : "#ff405e"
        });
      }
    }
    resize();
    window.addEventListener("resize", resize, { passive: true });
    window.addEventListener("pointermove", (e) => { mouse.x = e.clientX; mouse.y = e.clientY; }, { passive: true });

    let running = !document.hidden;
    let rafId = null;
    document.addEventListener("visibilitychange", () => {
      running = !document.hidden;
      if (!running) {
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      } else if (rafId === null) {
        rafId = requestAnimationFrame(frame);
      }
    });

    function frame() {
      if (!running) { rafId = null; return; }
      rafId = requestAnimationFrame(frame);
      if (document.documentElement.getAttribute("data-glass-fx") === "lite") return;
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
          const dist = Math.hypot(p.x - q.x, p.y - q.y);
          if (dist < 130) {
            ctx.strokeStyle = "rgba(56,189,248," + ((1 - dist / 130) * (isLight ? 0.13 : 0.18)).toFixed(3) + ")";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(p.x, p.y);
            ctx.lineTo(q.x, q.y);
            ctx.stroke();
          }
        }
        const md = Math.hypot(p.x - mouse.x, p.y - mouse.y);
        if (md < 150) {
          ctx.strokeStyle = "rgba(255,64,94," + ((1 - md / 150) * 0.3).toFixed(3) + ")";
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.stroke();
        }
        ctx.fillStyle = p.c;
        ctx.globalAlpha = isLight ? 0.42 : 0.6;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    requestAnimationFrame(frame);
  }

  // 2. Specular Pointer Spotlight for .ap-spot elements
  if (!prefersReduced) {
    let activeSpot = null;
    document.addEventListener("pointermove", (e) => {
      if (document.documentElement.getAttribute("data-glass-fx") === "lite") {
        if (activeSpot) { activeSpot.style.setProperty("--on", "0"); activeSpot = null; }
        return;
      }
      const el = e.target && e.target.closest ? e.target.closest(".ap-spot") : null;
      if (activeSpot && activeSpot !== el) activeSpot.style.setProperty("--on", "0");
      activeSpot = el;
      if (el) {
        const r = el.getBoundingClientRect();
        el.style.setProperty("--mx", (e.clientX - r.left).toFixed(1) + "px");
        el.style.setProperty("--my", (e.clientY - r.top).toFixed(1) + "px");
        el.style.setProperty("--on", "1");
      }
    }, { passive: true });
  }

  // 3. Live Hub Health Telemetry Pull (real GET /health endpoint)
  function fmtUp(sec) {
    const s = Math.max(0, Number(sec || 0));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m";
    const h = Math.floor(s / 3600);
    return h < 24 ? (h + "h " + Math.floor((s % 3600) / 60) + "m") : (Math.floor(h / 24) + "d " + (h % 24) + "h");
  }

  fetch("/health", { credentials: "same-origin" })
    .then((r) => r.json().catch(() => null))
    .then((d) => {
      const pill = document.getElementById("apHealthPill");
      const pillTxt = document.getElementById("apHealthText");
      const statDb = document.getElementById("apStatDb");
      const statNodes = document.getElementById("apStatNodes");
      const statUp = document.getElementById("apStatUptime");
      if (!d) {
        if (pillTxt) pillTxt.textContent = "Hub Reachable";
        return;
      }
      if (pill) pill.classList.toggle("is-degraded", !d.dbConnected);
      if (pillTxt) {
        pillTxt.textContent = d.dbConnected
          ? ("Hub Live · v" + (d.version || "3.0.0"))
          : "Hub Starting (DB Sync)";
      }
      if (statDb) statDb.textContent = d.dbConnected ? "READY" : "SYNCING";
      if (statNodes) statNodes.textContent = String(d.onlineNodes ?? 0);
      if (statUp) statUp.textContent = fmtUp(d.uptimeSec);
    })
    .catch(() => {
      const pillTxt = document.getElementById("apHealthText");
      if (pillTxt) pillTxt.textContent = "Hub Checking...";
    });

  // 4. Interactive Mini Tabs (Sign In Features / Sign Up Quick Install Commands)
  const LOGIN_MODES = {
    wss: {
      cmd: "npm install -g redrelay@latest && redrelay setup",
      desc: "Runs on Android F-Droid Termux, Windows, macOS, or Linux behind Jio/Airtel 5G CGNAT with zero router port-forwarding."
    },
    failover: {
      cmd: "REDRELAY_URI=redrelay://jrt_xxx@redrelay.onrender.com/0?node=nd_xxx",
      desc: "Your apps keep one permanent URI. If your primary phone drops offline, Hub buffers writes in MongoDB OpLog and promotes standby."
    },
    vault: {
      cmd: "redrelay backup create && redrelay doctor --net",
      desc: "AES-256-GCM (RRB3) streaming encrypted backups with SHA-256 verification, optional S3/R2 DR, and Redis 7/8 ACL fencing."
    }
  };

  const SIGNUP_PLATS = {
    termux: {
      cmd: "pkg update -y && pkg install -y nodejs-lts && npm install -g redrelay@latest",
      desc: "Official F-Droid Termux: auto-heals OpenSSL/Redis ABI mismatch, sets Termux:Boot auto-start, and opens Chrome to link."
    },
    pc: {
      cmd: "npm install -g redrelay@latest && redrelay setup",
      desc: "Windows, macOS & Linux: auto-detects Native Redis, WSL2, or Docker Desktop and installs silent background auto-start."
    },
    render: {
      cmd: "Build: npm install redrelay@latest   |   Start: npx redrelay start",
      desc: "Auto-pairs using a scoped REDRELAY_CLOUD_KEY (no Chrome needed) and stays alive with 5-min /_redrelay/ping checks."
    },
    github: {
      cmd: "Console -> GitHub Workflows -> Connect GitHub -> Launch Workflow",
      desc: "Ephemeral Blue-Green standby pool with dynamic REDRELAY_CLOUD_KEY_A/B rotation and durable MongoDB write bridging."
    }
  };

  const cmdCode = document.getElementById("apMiniCmdCode");
  const cmdDesc = document.getElementById("apMiniDesc");
  const copyBtn = document.getElementById("apMiniCopyBtn");

  function setMiniPreview(obj) {
    if (!obj) return;
    if (cmdCode) cmdCode.textContent = obj.cmd;
    if (cmdDesc) cmdDesc.textContent = obj.desc;
    if (copyBtn) copyBtn.setAttribute("data-ap-copy", obj.cmd);
  }

  document.querySelectorAll("[data-ap-login-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-ap-login-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      setMiniPreview(LOGIN_MODES[btn.getAttribute("data-ap-login-tab")]);
    });
  });

  document.querySelectorAll("[data-ap-signup-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-ap-signup-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      setMiniPreview(SIGNUP_PLATS[btn.getAttribute("data-ap-signup-tab")]);
    });
  });

  document.addEventListener("click", (e) => {
    const cBtn = e.target && e.target.closest ? e.target.closest("[data-ap-copy]") : null;
    if (!cBtn) return;
    copyText(cBtn.getAttribute("data-ap-copy") || "");
    const orig = cBtn.textContent;
    cBtn.textContent = "Copied!";
    setTimeout(() => { cBtn.textContent = orig; }, 1250);
  });
})();
