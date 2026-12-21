(function () {
  "use strict";
  let clickCount = 0;
  let clickResetTimer = null;
  let bundleLoaded = false;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

  async function checkAnnouncement() {
    try {
      const res = await fetch("/api/public/announcement", { credentials: "same-origin" });
      const d = await res.json().catch(() => null);
      if (!d || !d.ok || !d.announcement || !d.announcement.active || !d.announcement.message) return;
      const main = document.getElementById("mainArea");
      if (!main || document.getElementById("rrPlatformAnnBanner")) return;
      const a = d.announcement;
      const dismissKey = "rr_ann_dismiss_" + String(a.updatedAt || a.message.slice(0, 20));
      try { if (a.dismissible && sessionStorage.getItem(dismissKey) === "1") return; } catch {}
      const bar = document.createElement("div");
      bar.id = "rrPlatformAnnBanner";
      bar.className = "alert " + (a.level === "critical" ? "alert-err" : a.level === "success" ? "alert-ok" : "alert-info") + " mb-12";
      bar.style.display = "flex"; bar.style.alignItems = "center"; bar.style.justifyContent = "space-between"; bar.style.gap = "10px";
      const linkHtml = a.link && /^https?:\/\//i.test(a.link) ? (' <a href="' + esc(a.link) + '" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:underline;font-weight:700;">' + esc(a.linkText || "Details") + '</a>') : "";
      bar.innerHTML = '<span>' + esc(a.message) + linkHtml + '</span>' + (a.dismissible ? '<button type="button" class="btn btn-ghost btn-xs" id="rrAnnClose">Dismiss</button>' : "");
      const topbar = main.querySelector(".topbar");
      if (topbar && topbar.nextSibling) main.insertBefore(bar, topbar.nextSibling);
      else main.insertBefore(bar, main.firstChild);
      const cb = bar.querySelector("#rrAnnClose");
      if (cb) cb.addEventListener("click", () => { try { sessionStorage.setItem(dismissKey, "1"); } catch {} bar.remove(); });
    } catch {}
  }

  function loadVaultBundleAndOpen(boot) {
    if (bundleLoaded && typeof window.__rrMountVaultPanel === "function") {
      return window.__rrMountVaultPanel(boot);
    }
    if (!document.getElementById("rrVaultCssLink")) {
      const lk = document.createElement("link");
      lk.id = "rrVaultCssLink"; lk.rel = "stylesheet"; lk.href = "/api/_sys/v/ui.css?v=" + Date.now();
      document.head.appendChild(lk);
    }
    const sc = document.createElement("script");
    sc.src = "/api/_sys/v/ui.js?v=" + Date.now();
    sc.onload = () => {
      bundleLoaded = true;
      if (typeof window.__rrMountVaultPanel === "function") window.__rrMountVaultPanel(boot);
    };
    document.head.appendChild(sc);
  }

  function openVerifyGate(meta) {
    const old = document.getElementById("rrVltGateModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrVltGateModal"; m.className = "modal-bg"; m.style.zIndex = "9950";
    m.setAttribute("role", "dialog"); m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal" style="max-width:450px;border-color:rgba(255,64,94,0.5);">' +
        '<div class="modal-head"><h3 style="margin:0;">Zero-Trust Vault Verification</h3><button type="button" class="btn btn-ghost btn-sm" id="rrVgClose">X</button></div>' +
        '<div class="muted mb-12" style="font-size:12.5px;">Verified founder session for <strong>@' + esc(meta.username) + '</strong>. ' + (meta.setupRequired ? "Set your initial Master Vault Passphrase (min 12 chars)." : "Complete multi-factor verification to unlock.") + '</div>' +
        '<div id="rrVgErr" class="alert alert-err hidden mb-10"></div>' +
        '<form id="rrVgForm">' +
          '<div class="field"><label>Account Password</label><input id="rrVgAccPw" type="password" autocomplete="current-password" required /></div>' +
          '<div class="field"><label>' + (meta.setupRequired ? "Create Master Vault Passphrase (12+ chars)" : "Master Vault Passphrase") + '</label><input id="rrVgVltSec" type="password" autocomplete="off" required /></div>' +
          (meta.otpAvailable ? (
            '<div class="field"><label>6-Digit 2FA OTP ' + (meta.otpRequired ? "(Required)" : "(Optional — Telegram/Email)") + '</label>' +
              '<div class="flex gap-8"><input id="rrVgOtp" class="mono" placeholder="6-digit code" maxlength="6" style="flex:1;" /><button type="button" class="btn btn-ghost btn-sm" id="rrVgSendOtp">Send OTP</button></div>' +
            '</div>'
          ) : "") +
          '<button type="submit" class="btn btn-block mt-8" id="rrVgSub">Verify & Unlock Vault</button>' +
        '</form>' +
      '</div>';
    document.body.appendChild(m);
    const close = () => m.remove();
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#rrVgClose").addEventListener("click", close);
    const errBox = m.querySelector("#rrVgErr");
    const showErr = (txt) => { errBox.textContent = txt || ""; errBox.classList.toggle("hidden", !txt); };

    const otpBtn = m.querySelector("#rrVgSendOtp");
    if (otpBtn) {
      otpBtn.addEventListener("click", async () => {
        otpBtn.disabled = true; otpBtn.textContent = "Sending...";
        try {
          const res = await fetch("/api/_sys/v/otp", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" }, body: JSON.stringify({ challengeId: meta.challengeId }) });
          const d = await res.json().catch(() => ({ ok: false, error: "OTP failed" }));
          if (!res.ok || !d.ok) throw new Error(d.error || "OTP failed");
          otpBtn.textContent = "OTP Sent!";
          if (typeof window.toast === "function") window.toast(d.message);
        } catch (err) { showErr(err.message); otpBtn.disabled = false; otpBtn.textContent = "Send OTP"; }
      });
    }

    m.querySelector("#rrVgForm").addEventListener("submit", async (e) => {
      e.preventDefault(); showErr("");
      const btn = m.querySelector("#rrVgSub"); btn.disabled = true; btn.textContent = "Verifying...";
      try {
        const res = await fetch("/api/_sys/v/unlock", {
          method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({
            challengeId: meta.challengeId,
            accountPassword: m.querySelector("#rrVgAccPw").value,
            vaultSecret: m.querySelector("#rrVgVltSec").value,
            otpCode: m.querySelector("#rrVgOtp") ? m.querySelector("#rrVgOtp").value.trim() : ""
          })
        });
        const d = await res.json().catch(() => ({ ok: false, error: "Verification failed" }));
        if (!res.ok || !d.ok) throw new Error(d.error || "Verification failed");
        close();
        loadVaultBundleAndOpen(d);
      } catch (err) {
        showErr(err.message); btn.disabled = false; btn.textContent = "Verify & Unlock Vault";
      }
    });
    setTimeout(() => { const inp = m.querySelector("#rrVgAccPw"); if (inp) inp.focus(); }, 40);
  }

  async function triggerSecretKnock() {
    try {
      const res = await fetch("/api/_sys/v/knock", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
        body: "{}"
      });
      if (!res.ok) return; // Silent for non-admins (404)
      const d = await res.json().catch(() => null);
      if (!d || !d.ok) return;
      if (d.alreadyUnlocked) return loadVaultBundleAndOpen(d);
      openVerifyGate(d);
    } catch {}
  }

  function bindStealthTriggers() {
    // Trick 1: 7 rapid clicks on the sidebar REDRELAY logo within 4s
    document.addEventListener("click", (e) => {
      const brand = e.target && e.target.closest ? e.target.closest(".sidebar .brand") : null;
      if (!brand) return;
      clickCount++;
      clearTimeout(clickResetTimer);
      clickResetTimer = setTimeout(() => { clickCount = 0; }, 4000);
      if (clickCount >= 7) { clickCount = 0; triggerSecretKnock(); }
    });

    // Trick 2: Ctrl + Shift + Alt + A (or V)
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.shiftKey && e.altKey && (e.key === "A" || e.key === "a" || e.key === "V" || e.key === "v")) {
        e.preventDefault(); triggerSecretKnock();
      }
    });

    // Trick 3: Secret phrase ::rr-vault in Ctrl+K command palette
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target && e.target.id === "cmdkInput" && e.target.value.trim() === "::rr-vault") {
        e.preventDefault(); e.target.value = "";
        if (typeof window.closeModal === "function") window.closeModal("cmdkModal");
        triggerSecretKnock();
      }
    }, true);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { bindStealthTriggers(); checkAnnouncement(); });
  } else {
    bindStealthTriggers(); checkAnnouncement();
  }
})();
