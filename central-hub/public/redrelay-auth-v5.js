(function () {
  "use strict";

  const EYE_OPEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
  const ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
  const ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';

  function sanitizeNext(raw) {
    if (typeof raw !== "string") return "/console";
    const t = raw.trim();
    if (!t || !t.startsWith("/") || t.startsWith("//") || t.startsWith("/\\")) return "/console";
    try {
      const u = new URL(t, location.origin);
      if (u.origin !== location.origin) return "/console";
      const allowed = ["/", "/console", "/dashboard", "/pair"];
      if (!allowed.includes(u.pathname)) return "/console";
      return u.pathname + u.search;
    } catch {
      return "/console";
    }
  }

  // Theme initialization (UI preference only — zero secrets stored)
  const savedTheme = localStorage.getItem("rr_theme_v5") || localStorage.getItem("rr_theme_v4") || "dark";
  document.documentElement.setAttribute("data-theme", savedTheme);
  const themeBtn = document.getElementById("authThemeBtn");
  function syncThemeBtn() {
    if (!themeBtn) return;
    const cur = document.documentElement.getAttribute("data-theme") || "dark";
    themeBtn.innerHTML = (cur === "dark" ? ICON_SUN : ICON_MOON) + "<span>" + (cur === "dark" ? "Light" : "Dark") + "</span>";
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

  // Safe next destination & pairing notice preservation
  const params = new URLSearchParams(location.search);
  const safeNext = sanitizeNext(params.get("next") || "");
  const isPairingFlow = safeNext.startsWith("/pair") || Boolean(params.get("code"));
  if (isPairingFlow) {
    const banner = document.getElementById("authPairBanner");
    if (banner) banner.classList.remove("hidden");
  }
  const carryQs = params.get("next") ? ("?next=" + encodeURIComponent(safeNext)) : "";
  const toSignup = document.getElementById("toSignupLink");
  const toLogin = document.getElementById("toLoginLink");
  if (toSignup && carryQs) toSignup.href = "/signup" + carryQs;
  if (toLogin && carryQs) toLogin.href = "/login" + carryQs;

  // Redirect already-authenticated users cleanly to console / safeNext
  fetch("/api/auth/me", { credentials: "same-origin" })
    .then((r) => r.json())
    .then((d) => {
      if (d && d.ok && d.authenticated) {
        location.replace(safeNext);
      }
    })
    .catch(() => {});

  // Password visibility toggles
  document.querySelectorAll("[data-toggle-pw]").forEach((btn) => {
    const targetId = btn.getAttribute("data-toggle-pw");
    const input = document.getElementById(targetId);
    if (!input) return;
    btn.innerHTML = EYE_OPEN;
    btn.setAttribute("aria-pressed", "false");
    btn.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.innerHTML = show ? EYE_OFF : EYE_OPEN;
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.setAttribute("aria-pressed", String(show));
    });
  });

  function showError(msg) {
    const box = document.getElementById("authErrorBox");
    if (!box) return;
    if (!msg) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    box.textContent = msg;
    box.classList.remove("hidden");
  }

  function setFieldError(inputEl, errEl, msg) {
    if (errEl) errEl.textContent = msg || "";
    if (inputEl) {
      const hasErr = Boolean(msg);
      inputEl.classList.toggle("is-invalid", hasErr);
      inputEl.setAttribute("aria-invalid", hasErr ? "true" : "false");
    }
  }

  function bindLiveClear(inputEl, errEl) {
    if (!inputEl) return;
    inputEl.addEventListener("input", () => {
      if (inputEl.classList.contains("is-invalid")) setFieldError(inputEl, errEl, "");
    });
  }

  function setLoading(btn, loading, idleText, busyText) {
    if (!btn) return;
    btn.disabled = loading;
    btn.setAttribute("aria-busy", loading ? "true" : "false");
    btn.innerHTML = loading ? ('<span class="spinner" aria-hidden="true"></span><span>' + busyText + "</span>") : idleText;
  }

  // Login Form
  const loginForm = document.getElementById("v5LoginForm");
  if (loginForm) {
    const idIn = document.getElementById("loginIdentifier");
    const pwIn = document.getElementById("loginPassword");
    const idErr = document.getElementById("loginIdentifierErr");
    const pwErr = document.getElementById("loginPasswordErr");
    bindLiveClear(idIn, idErr);
    bindLiveClear(pwIn, pwErr);

    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showError("");
      setFieldError(idIn, idErr, "");
      setFieldError(pwIn, pwErr, "");

      const identifier = idIn.value.trim();
      const password = pwIn.value;
      if (!identifier) { setFieldError(idIn, idErr, "Enter your username or email address."); idIn.focus(); return; }
      if (!password) { setFieldError(pwIn, pwErr, "Enter your password."); pwIn.focus(); return; }

      const btn = document.getElementById("loginSubmitBtn");
      setLoading(btn, true, "Sign In to Console", "Signing in...");
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ identifier, password })
        });
        const data = await res.json().catch(() => ({ ok: false, error: "Unable to sign in right now." }));
        if (!res.ok || !data.ok) throw new Error(data.error || "Invalid credentials.");
        location.assign(safeNext);
      } catch (err) {
        showError(err.message || "Login failed.");
        setLoading(btn, false, "Sign In to Console", "Signing in...");
      }
    });
  }

  // Signup Form & Live Password Strength Meter
  const signupForm = document.getElementById("v5SignupForm");
  const suPw = document.getElementById("suPassword");
  if (suPw) {
    const bars = document.getElementById("pwMeterBars");
    const lbl = document.getElementById("pwStrengthLabel");
    const lenLbl = document.getElementById("pwLenCount");
    const checks = document.getElementById("pwChecks");

    const updateStrength = () => {
      const v = suPw.value || "";
      const hasLen = v.length >= 8;
      const hasCase = /[a-z]/.test(v) && /[A-Z]/.test(v);
      const hasNum = /[0-9]/.test(v);
      const hasSym = /[^A-Za-z0-9]/.test(v);
      const score = [hasLen, hasCase, hasNum, hasSym].filter(Boolean).length;

      if (bars) bars.className = "pw-meter-bars" + (v.length ? (" lvl-" + Math.max(1, score)) : "");
      if (lenLbl) lenLbl.textContent = v.length + " chars";
      const labels = ["Enter a password", "Weak", "Fair", "Good", "Strong"];
      if (lbl) lbl.textContent = v.length ? ("Strength: " + labels[Math.max(1, score)]) : labels[0];
      if (checks) {
        const map = { len: [hasLen, "8+ characters"], case: [hasCase, "Upper & lowercase"], num: [hasNum, "Number (0–9)"], sym: [hasSym, "Symbol (!@#...)"] };
        Object.keys(map).forEach((k) => {
          const el = checks.querySelector('[data-chk="' + k + '"]');
          if (el) {
            el.classList.toggle("ok", map[k][0]);
            el.textContent = (map[k][0] ? "✓ " : "○ ") + map[k][1];
          }
        });
      }
    };
    suPw.addEventListener("input", updateStrength);
  }

  if (signupForm) {
    const uIn = document.getElementById("suUsername");
    const eIn = document.getElementById("suEmail");
    const pIn = document.getElementById("suPassword");
    const uErr = document.getElementById("suUsernameErr");
    const eErr = document.getElementById("suEmailErr");
    const pErr = document.getElementById("suPasswordErr");
    bindLiveClear(uIn, uErr);
    bindLiveClear(eIn, eErr);
    bindLiveClear(pIn, pErr);

    signupForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showError("");
      setFieldError(uIn, uErr, "");
      setFieldError(eIn, eErr, "");
      setFieldError(pIn, pErr, "");

      const username = uIn.value.trim().toLowerCase();
      const email = eIn.value.trim().toLowerCase();
      const password = pIn.value;

      if (!/^[a-z0-9_-]{3,24}$/.test(username)) { setFieldError(uIn, uErr, "Username must be 3–24 chars (a-z, 0-9, _, -)."); uIn.focus(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setFieldError(eIn, eErr, "Enter a valid email address."); eIn.focus(); return; }
      if (password.length < 8) { setFieldError(pIn, pErr, "Password must be at least 8 characters."); pIn.focus(); return; }

      const btn = document.getElementById("signupSubmitBtn");
      setLoading(btn, true, "Create Account & Enter Console", "Creating account...");
      try {
        const res = await fetch("/api/auth/signup", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ username, email, password })
        });
        const data = await res.json().catch(() => ({ ok: false, error: "Signup failed." }));
        if (!res.ok || !data.ok) throw new Error(data.error || "Unable to create account.");
        location.assign(safeNext);
      } catch (err) {
        showError(err.message || "Signup failed.");
        setLoading(btn, false, "Create Account & Enter Console", "Creating account...");
      }
    });
  }
})();
