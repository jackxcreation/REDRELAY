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
  let pairCode = params.get("code") || "";
  if (!pairCode && safeNext.includes("code=")) {
    try { pairCode = new URL(safeNext, location.origin).searchParams.get("code") || ""; } catch {}
  }
  const isPairingFlow = safeNext.startsWith("/pair") || Boolean(pairCode);
  if (isPairingFlow) {
    const banner = document.getElementById("authPairBanner");
    if (banner) banner.classList.remove("hidden");
    const codePill = document.getElementById("authPairCodePill");
    if (codePill && pairCode) {
      codePill.textContent = pairCode.slice(0, 24);
      codePill.classList.remove("hidden");
    }
  }
  const carryQs = params.get("next") ? ("?next=" + encodeURIComponent(safeNext)) : "";
  ["toSignupLink", "authSegSignup"].forEach((id) => {
    const el = document.getElementById(id);
    if (el && carryQs) el.href = "/signup" + carryQs;
  });
  ["toLoginLink", "authSegLogin"].forEach((id) => {
    const el = document.getElementById(id);
    if (el && carryQs) el.href = "/login" + carryQs;
  });

  // Surface GitHub OAuth callback errors cleanly
  const ghErrParam = params.get("gh_err");
  if (ghErrParam) {
    const GH_ERR_MAP = {
      oauth_not_configured: "GitHub Sign-In is not configured on this Hub yet (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET missing).",
      invalid_oauth_state: "GitHub Sign-In session expired. Please try again.",
      oauth_exchange_failed: "Could not complete GitHub authorization. Please try again.",
      access_denied: "GitHub authorization was cancelled.",
      oauth_cancelled: "GitHub authorization was cancelled.",
      rate_limited: "Too many sign-in attempts. Please wait a few minutes.",
      callback_failed: "GitHub Sign-In failed unexpectedly. Please retry."
    };
    const box = document.getElementById("authErrorBox");
    if (box) {
      box.textContent = GH_ERR_MAP[ghErrParam] || ("GitHub Sign-In error: " + ghErrParam);
      box.classList.remove("hidden");
    }
  }

  // Wire "Continue with GitHub" button (minimal scope: read:user + user:email only)
  const ghAuthBtn = document.getElementById("githubAuthBtn");
  if (ghAuthBtn) {
    const intent = ghAuthBtn.getAttribute("data-gh-intent") || "login";
    ghAuthBtn.addEventListener("click", () => {
      ghAuthBtn.disabled = true;
      ghAuthBtn.innerHTML = '<span class="spinner" aria-hidden="true"></span><span>Redirecting to GitHub...</span>';
      const url = "/api/auth/github/start?intent=" + encodeURIComponent(intent) + "&next=" + encodeURIComponent(safeNext);
      location.assign(url);
    });
  }

  // Redirect already-authenticated users cleanly to console / safeNext
  fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" })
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

  // Caps Lock detection on password fields
  document.querySelectorAll('input[type="password"]').forEach((pwEl) => {
    const warnId = pwEl.getAttribute("data-caps-target");
    const warnEl = warnId ? document.getElementById(warnId) : null;
    if (!warnEl) return;
    const checkCaps = (ev) => {
      if (ev && typeof ev.getModifierState === "function") {
        warnEl.classList.toggle("hidden", !ev.getModifierState("CapsLock"));
      }
    };
    pwEl.addEventListener("keydown", checkCaps);
    pwEl.addEventListener("keyup", checkCaps);
    pwEl.addEventListener("blur", () => warnEl.classList.add("hidden"));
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

  function triggerShake() {
    const card = document.querySelector(".auth-card");
    if (!card) return;
    card.classList.remove("auth-shake");
    void card.offsetWidth;
    card.classList.add("auth-shake");
  }

  function showSuccessAndGo(titleText, subText) {
    const ov = document.getElementById("authSuccessOverlay");
    const tEl = document.getElementById("authSuccessTitle");
    const sEl = document.getElementById("authSuccessSub");
    if (ov) {
      if (tEl && titleText) tEl.textContent = titleText;
      if (sEl && subText) sEl.textContent = subText;
      ov.classList.remove("hidden");
      setTimeout(() => location.replace(safeNext), 520);
    } else {
      location.replace(safeNext);
    }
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
      if (!identifier) { setFieldError(idIn, idErr, "Enter your username or email address."); triggerShake(); idIn.focus(); return; }
      if (!password) { setFieldError(pwIn, pwErr, "Enter your password."); triggerShake(); pwIn.focus(); return; }
      const lgChk = document.getElementById("loginLegalChk");
      const lgErr = document.getElementById("loginLegalErr");
      if (lgErr) lgErr.textContent = "";
      if (lgChk && !lgChk.checked) { if (lgErr) lgErr.textContent = "Please accept the Terms & Conditions and Privacy Policy to sign in."; triggerShake(); lgChk.focus(); return; }

      const btn = document.getElementById("loginSubmitBtn");
      setLoading(btn, true, "Sign In to Console →", "Authenticating...");
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ identifier, password, acceptedTerms: true })
        });
        const data = await res.json().catch(() => ({ ok: false, error: "Unable to sign in right now." }));
        if (!res.ok || !data.ok) throw new Error(data.error || "Invalid credentials.");
        showSuccessAndGo("Welcome back!", "Opening your RedRelay Control Plane...");
      } catch (err) {
        showError(err.message || "Login failed.");
        triggerShake();
        setLoading(btn, false, "Sign In to Console →", "Authenticating...");
      }
    });
  }

  // Signup Form & Live Password Strength Meter + CSPRNG Generator
  const signupForm = document.getElementById("v5SignupForm");
  const suPw = document.getElementById("suPassword");
  const suPwConf = document.getElementById("suPasswordConfirm");
  let updateStrengthFn = null;

  if (suPw) {
    const bars = document.getElementById("pwMeterBars");
    const lbl = document.getElementById("pwStrengthLabel");
    const lenLbl = document.getElementById("pwLenCount");
    const checks = document.getElementById("pwChecks");

    updateStrengthFn = () => {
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
    suPw.addEventListener("input", updateStrengthFn);
  }

  // CSPRNG Strong Password Generator (never uses Math.random!)
  const genBtn = document.getElementById("genStrongPwBtn");
  if (genBtn && suPw) {
    genBtn.addEventListener("click", () => {
      const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
      const lower = "abcdefghijkmnopqrstuvwxyz";
      const digits = "23456789";
      const syms = "!@#$%&*-_=+";
      const all = upper + lower + digits + syms;
      const buf = new Uint32Array(18);
      window.crypto.getRandomValues(buf);
      const pick = (pool, n) => pool[n % pool.length];
      const chars = [pick(upper, buf[0]), pick(lower, buf[1]), pick(digits, buf[2]), pick(syms, buf[3])];
      for (let i = 4; i < 18; i++) chars.push(pick(all, buf[i]));
      // Fisher-Yates shuffle with CSPRNG values
      const shuf = new Uint32Array(chars.length);
      window.crypto.getRandomValues(shuf);
      for (let i = chars.length - 1; i > 0; i--) {
        const j = shuf[i] % (i + 1);
        const tmp = chars[i]; chars[i] = chars[j]; chars[j] = tmp;
      }
      const generated = chars.join("");
      suPw.value = generated;
      suPw.type = "text";
      if (suPwConf) {
        suPwConf.value = generated;
        suPwConf.type = "text";
      }
      if (updateStrengthFn) updateStrengthFn();
      const tBtn = document.querySelector('[data-toggle-pw="suPassword"]');
      if (tBtn) { tBtn.innerHTML = EYE_OFF; tBtn.setAttribute("aria-pressed", "true"); }
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(generated).catch(() => {});
      }
      const origTxt = genBtn.textContent;
      genBtn.textContent = "✓ Generated & Copied";
      setTimeout(() => { genBtn.textContent = origTxt; }, 1800);
    });
  }

  if (signupForm) {
    const uIn = document.getElementById("suUsername");
    const eIn = document.getElementById("suEmail");
    const pIn = document.getElementById("suPassword");
    const uErr = document.getElementById("suUsernameErr");
    const eErr = document.getElementById("suEmailErr");
    const pErr = document.getElementById("suPasswordErr");
    const cErr = document.getElementById("suPasswordConfirmErr");
    const uChip = document.getElementById("suUserCheck");
    const eChip = document.getElementById("suEmailCheck");
    const cChip = document.getElementById("suMatchCheck");
    bindLiveClear(uIn, uErr);
    bindLiveClear(eIn, eErr);
    bindLiveClear(pIn, pErr);
    if (suPwConf) bindLiveClear(suPwConf, cErr);

    let uCheckTimer = null;
    let uCheckAbort = null;
    let lastCheckedUsername = "";
    let lastUsernameAvailable = null;
    let uSugBox = null;

    if (uIn && uChip) {
      uSugBox = document.createElement("div");
      uSugBox.id = "suUserSugs";
      uSugBox.className = "ap-uname-sugs hidden";
      if (uErr && uErr.parentElement) uErr.parentElement.appendChild(uSugBox);

      const clearSuggestions = () => {
        if (!uSugBox) return;
        uSugBox.innerHTML = "";
        uSugBox.classList.add("hidden");
      };

      const renderSuggestions = (list) => {
        if (!uSugBox) return;
        if (!Array.isArray(list) || !list.length) { clearSuggestions(); return; }
        uSugBox.innerHTML = "";
        const lblSpan = document.createElement("span");
        lblSpan.textContent = "Try:";
        uSugBox.appendChild(lblSpan);
        list.forEach((cand) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "ap-uname-sug-btn";
          b.textContent = cand;
          b.addEventListener("click", () => {
            uIn.value = cand;
            clearSuggestions();
            setFieldError(uIn, uErr, "");
            runLiveUsernameCheck(cand, true);
            uIn.focus();
          });
          uSugBox.appendChild(b);
        });
        uSugBox.classList.remove("hidden");
      };

      const runLiveUsernameCheck = async (val, immediate) => {
        clearTimeout(uCheckTimer);
        if (uCheckAbort) { try { uCheckAbort.abort(); } catch {} uCheckAbort = null; }
        const v = String(val || "").trim().toLowerCase();
        lastCheckedUsername = "";
        lastUsernameAvailable = null;
        clearSuggestions();

        if (!v) {
          uChip.textContent = "3–24 chars";
          uChip.className = "ap-status-chip";
          return;
        }
        if (!/^[a-z0-9_-]{3,24}$/.test(v)) {
          uChip.textContent = "a-z, 0-9, _ -";
          uChip.className = "ap-status-chip bad";
          return;
        }

        uChip.textContent = "Checking...";
        uChip.className = "ap-status-chip checking";

        const doFetch = async () => {
          const ctrl = new AbortController();
          uCheckAbort = ctrl;
          try {
            const res = await fetch("/api/auth/check-username?username=" + encodeURIComponent(v), {
              credentials: "same-origin",
              headers: { "X-Requested-With": "RedRelayUI" },
              signal: ctrl.signal
            });
            const data = await res.json().catch(() => null);
            if (ctrl.signal.aborted || uIn.value.trim().toLowerCase() !== v) return;
            if (!res.ok || !data || !data.ok) {
              uChip.textContent = "✓ Valid";
              uChip.className = "ap-status-chip ok";
              return;
            }
            lastCheckedUsername = v;
            lastUsernameAvailable = Boolean(data.available);
            if (data.available) {
              uChip.textContent = "✓ Available";
              uChip.className = "ap-status-chip ok";
              setFieldError(uIn, uErr, "");
              clearSuggestions();
            } else {
              uChip.textContent = data.reason === "reserved" ? "✕ Reserved" : "✕ Taken";
              uChip.className = "ap-status-chip bad";
              setFieldError(uIn, uErr, data.message || ("@" + v + " is already taken."));
              renderSuggestions(data.suggestions || []);
            }
          } catch (err) {
            if (err && err.name === "AbortError") return;
            if (uIn.value.trim().toLowerCase() === v) {
              uChip.textContent = "✓ Valid";
              uChip.className = "ap-status-chip ok";
            }
          }
        };

        if (immediate) doFetch();
        else uCheckTimer = setTimeout(doFetch, 220);
      };

      uIn.addEventListener("input", () => runLiveUsernameCheck(uIn.value, false));
    }
    if (eIn && eChip) {
      eIn.addEventListener("input", () => {
        const v = eIn.value.trim().toLowerCase();
        if (!v) { eChip.textContent = "Required"; eChip.className = "ap-status-chip"; return; }
        const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
        eChip.textContent = ok ? "✓ Valid" : "Invalid email";
        eChip.className = "ap-status-chip " + (ok ? "ok" : "bad");
      });
    }
    if (suPwConf && cChip && pIn) {
      const syncMatch = () => {
        if (!suPwConf.value) { cChip.textContent = "Confirm"; cChip.className = "ap-status-chip"; return; }
        const ok = suPwConf.value === pIn.value;
        cChip.textContent = ok ? "✓ Matched" : "Mismatch";
        cChip.className = "ap-status-chip " + (ok ? "ok" : "bad");
      };
      suPwConf.addEventListener("input", syncMatch);
      pIn.addEventListener("input", syncMatch);
    }

    signupForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showError("");
      setFieldError(uIn, uErr, "");
      setFieldError(eIn, eErr, "");
      setFieldError(pIn, pErr, "");
      if (suPwConf) setFieldError(suPwConf, cErr, "");

      const username = uIn.value.trim().toLowerCase();
      const email = eIn.value.trim().toLowerCase();
      const password = pIn.value;

      if (!/^[a-z0-9_-]{3,24}$/.test(username)) { setFieldError(uIn, uErr, "Username must be 3–24 chars (a-z, 0-9, _, -)."); triggerShake(); uIn.focus(); return; }
      if (lastCheckedUsername === username && lastUsernameAvailable === false) { setFieldError(uIn, uErr, "@" + username + " is not available. Pick another username."); triggerShake(); uIn.focus(); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setFieldError(eIn, eErr, "Enter a valid email address."); triggerShake(); eIn.focus(); return; }
      if (password.length < 8) { setFieldError(pIn, pErr, "Password must be at least 8 characters."); triggerShake(); pIn.focus(); return; }
      if (suPwConf && suPwConf.value && suPwConf.value !== password) {
        setFieldError(suPwConf, cErr, "Passwords do not match.");
        triggerShake();
        suPwConf.focus();
        return;
      }

      const suLgChk = document.getElementById("suLegalChk");
      const suLgErr = document.getElementById("suLegalErr");
      if (suLgErr) suLgErr.textContent = "";
      if (suLgChk && !suLgChk.checked) { if (suLgErr) suLgErr.textContent = "You must agree to the Terms & Conditions and Privacy Policy to create an account."; triggerShake(); suLgChk.focus(); return; }
      const btn = document.getElementById("signupSubmitBtn");
      setLoading(btn, true, "Create Account & Enter Console →", "Creating workspace...");
      try {
        const res = await fetch("/api/auth/signup", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ username, email, password, acceptedTerms: true })
        });
        const data = await res.json().catch(() => ({ ok: false, error: "Signup failed." }));
        if (!res.ok || !data.ok) throw new Error(data.error || "Unable to create account.");
        showSuccessAndGo("Workspace Created!", "Launching your RedRelay Central Hub Console...");
      } catch (err) {
        showError(err.message || "Signup failed.");
        triggerShake();
        setLoading(btn, false, "Create Account & Enter Console →", "Creating workspace...");
      }
    });
  }
})();


