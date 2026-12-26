(function () {
  "use strict";

  function showMsg(el, text, isErr) {
    if (!el) return;
    if (!text) { el.classList.add("hidden"); el.textContent = ""; return; }
    el.className = "alert " + (isErr ? "alert-err" : "alert-ok") + " mb-12";
    el.textContent = text;
    el.classList.remove("hidden");
  }

  function openQuickLegalModal(initialTab) {
    const old = document.getElementById("apLegalPreviewModal");
    if (old) old.remove();
    let tab = initialTab === "privacy" ? "privacy" : "terms";

    const m = document.createElement("div");
    m.id = "apLegalPreviewModal";
    m.className = "ap-modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");

    const renderBody = () => {
      if (tab === "privacy") {
        return (
          '<div class="ap-legal-scroll">' +
            '<h4>Privacy Policy Summary (Effective Dec 2026)</h4>' +
            '<ul>' +
              '<li><strong>Self-Owned Redis:</strong> Your live keys stay on your own Termux phone, PC, Render, or GitHub node.</li>' +
              '<li><strong>Credentials:</strong> Passwords use salted scrypt hashing; API tokens (<code>jrt_</code>) use peppered HMAC-SHA256.</li>' +
              '<li><strong>BYO MongoDB:</strong> You can attach your own free MongoDB Atlas URI (encrypted with AES-256-GCM) so snapshots never sit on shared Hub storage.</li>' +
              '<li><strong>GPS Off by Default:</strong> Device GPS is strictly opt-in and can be wiped in 1 click.</li>' +
              '<li><strong>Export &amp; Self-Delete:</strong> Download your JSON data or permanently delete your account anytime inside the Console.</li>' +
              '<li><strong>Zero Ad Trackers:</strong> Strictly necessary HttpOnly login cookies only; zero third-party ad scripts.</li>' +
            '</ul>' +
            '<p class="muted" style="margin-top:10px;font-size:12px;">Read the complete document: <a href="/privacy" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">Open Full Privacy Policy &rarr;</a></p>' +
          '</div>'
        );
      }
      return (
        '<div class="ap-legal-scroll">' +
          '<h4>Terms &amp; Conditions Summary (Effective Dec 2026)</h4>' +
          '<ul>' +
            '<li><strong>Open Source License (Apache-2.0):</strong> Source code is licensed under Apache License 2.0 (preserving copyright and NOTICE attribution). RedRelay branding and trademarks remain reserved.</li>' +
            '<li><strong>User Hardware &amp; Backups:</strong> You host Redis on your own hardware and remain responsible for independent backups of critical data.</li>' +
            '<li><strong>Acceptable Use:</strong> No DDoS, credential stuffing, illegal payloads, or abusing shared Hub limits.</li>' +
            '<li><strong>"As-Is" Service:</strong> Provided without uptime SLA or data-loss liability.</li>' +
            '<li><strong>Voluntary Tips:</strong> Any UPI/coffee support tips are voluntary and non-refundable.</li>' +
          '</ul>' +
          '<p class="muted" style="margin-top:10px;font-size:12px;">Read the complete document: <a href="/terms" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">Open Full Terms &amp; Conditions &rarr;</a></p>' +
        '</div>'
      );
    };

    m.innerHTML =
      '<div class="ap-modal-card">' +
        '<div class="ap-modal-head">' +
          '<h3>Terms &amp; Privacy Overview</h3>' +
          '<button type="button" class="btn btn-ghost btn-xs" id="apLgClose">X</button>' +
        '</div>' +
        '<div class="flex gap-8 mb-12">' +
          '<button type="button" class="btn btn-xs ' + (tab === "terms" ? "" : "btn-ghost") + '" data-lg-tab="terms">Terms &amp; Conditions</button>' +
          '<button type="button" class="btn btn-xs ' + (tab === "privacy" ? "" : "btn-ghost") + '" data-lg-tab="privacy">Privacy Policy</button>' +
        '</div>' +
        '<div id="apLgBody">' + renderBody() + '</div>' +
        '<div class="flex justify-end gap-8 mt-14">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="apLgClose2">Close</button>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="apLgAccept">I Agree &amp; Continue</button>' +
        '</div>' +
      '</div>';

    document.body.appendChild(m);
    const close = () => m.remove();
    m.addEventListener("click", (e) => {
      if (e.target === m) close();
      const tb = e.target.closest("[data-lg-tab]");
      if (tb) {
        tab = tb.getAttribute("data-lg-tab");
        m.querySelectorAll("[data-lg-tab]").forEach((b) => {
          b.className = "btn btn-xs " + (b.getAttribute("data-lg-tab") === tab ? "" : "btn-ghost");
        });
        m.querySelector("#apLgBody").innerHTML = renderBody();
      }
    });
    m.querySelector("#apLgClose").addEventListener("click", close);
    m.querySelector("#apLgClose2").addEventListener("click", close);
    m.querySelector("#apLgAccept").addEventListener("click", () => {
      const chk = document.getElementById("loginLegalChk") || document.getElementById("suLegalChk");
      if (chk) {
        chk.checked = true;
        chk.dispatchEvent(new Event("change"));
      }
      close();
    });
  }

  function openForgotPasswordModal() {
    const old = document.getElementById("apForgotModal");
    if (old) old.remove();
    const curId = (document.getElementById("loginIdentifier") && document.getElementById("loginIdentifier").value.trim()) || "";

    const m = document.createElement("div");
    m.id = "apForgotModal";
    m.className = "ap-modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="ap-modal-card">' +
        '<div class="ap-modal-head">' +
          '<h3>Reset Account Password</h3>' +
          '<button type="button" class="btn btn-ghost btn-xs" id="apFpClose">X</button>' +
        '</div>' +
        '<p class="muted mb-12" style="font-size:12.5px;line-height:1.5;">Enter your registered username or email. We will send a 6-digit verification code to reset your password securely.</p>' +
        '<div id="apFpMsg" class="alert hidden mb-12" role="status"></div>' +
        '<form id="apFpReqForm" novalidate>' +
          '<div class="field">' +
            '<label for="apFpIdent">Username or Email Address</label>' +
            '<input id="apFpIdent" type="text" value="' + curId.replace(/[&<>"']/g, "") + '" placeholder="e.g. jack09 or you@example.com" required />' +
          '</div>' +
          '<button type="submit" class="btn btn-cyan btn-block" id="apFpSendBtn">Send 6-Digit Reset Code</button>' +
        '</form>' +
        '<form id="apFpResetForm" class="hidden" novalidate>' +
          '<div class="field">' +
            '<label for="apFpCode">6-Digit Reset Code (Check Email / Telegram)</label>' +
            '<input id="apFpCode" type="text" class="mono" maxlength="6" placeholder="123456" autocomplete="one-time-code" required />' +
          '</div>' +
          '<div class="field">' +
            '<label for="apFpNewPw">New Password (min 8 chars)</label>' +
            '<input id="apFpNewPw" type="password" autocomplete="new-password" placeholder="Enter new strong password" required minlength="8" />' +
          '</div>' +
          '<div class="field">' +
            '<label for="apFpConfPw">Confirm New Password</label>' +
            '<input id="apFpConfPw" type="password" autocomplete="new-password" placeholder="Re-enter new password" required minlength="8" />' +
          '</div>' +
          '<div class="flex gap-8">' +
            '<button type="button" class="btn btn-ghost btn-sm" id="apFpBackBtn" style="flex:1;">Back</button>' +
            '<button type="submit" class="btn btn-sm" id="apFpApplyBtn" style="flex:2;">Update Password &amp; Sign In</button>' +
          '</div>' +
        '</form>' +
      '</div>';

    document.body.appendChild(m);
    const close = () => m.remove();
    const msgEl = m.querySelector("#apFpMsg");
    const reqForm = m.querySelector("#apFpReqForm");
    const resetForm = m.querySelector("#apFpResetForm");
    const identIn = m.querySelector("#apFpIdent");
    let savedIdentifier = "";

    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#apFpClose").addEventListener("click", close);
    m.querySelector("#apFpBackBtn").addEventListener("click", () => {
      resetForm.classList.add("hidden");
      reqForm.classList.remove("hidden");
      showMsg(msgEl, "", false);
    });

    reqForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showMsg(msgEl, "", false);
      const identifier = identIn.value.trim();
      if (!identifier) return showMsg(msgEl, "Enter your username or email address.", true);
      const btn = m.querySelector("#apFpSendBtn");
      btn.disabled = true; btn.textContent = "Sending Code...";
      try {
        const res = await fetch("/api/auth/forgot-password", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ identifier })
        });
        const d = await res.json().catch(() => ({ ok: false, error: "Request failed." }));
        if (!res.ok || !d.ok) throw new Error(d.error || "Unable to send reset code.");
        savedIdentifier = identifier;
        reqForm.classList.add("hidden");
        resetForm.classList.remove("hidden");
        showMsg(msgEl, d.message || "If an account matches, a 6-digit reset code was sent (valid 10 mins).", false);
        setTimeout(() => { const c = m.querySelector("#apFpCode"); if (c) c.focus(); }, 40);
      } catch (err) {
        showMsg(msgEl, err.message, true);
      } finally {
        btn.disabled = false; btn.textContent = "Send 6-Digit Reset Code";
      }
    });

    resetForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      showMsg(msgEl, "", false);
      const code = m.querySelector("#apFpCode").value.trim();
      const newPassword = m.querySelector("#apFpNewPw").value;
      const confPassword = m.querySelector("#apFpConfPw").value;
      if (!/^\d{6}$/.test(code)) return showMsg(msgEl, "Enter the exact 6-digit numeric reset code.", true);
      if (newPassword.length < 8) return showMsg(msgEl, "New password must be at least 8 characters.", true);
      if (newPassword !== confPassword) return showMsg(msgEl, "Passwords do not match.", true);

      const btn = m.querySelector("#apFpApplyBtn");
      btn.disabled = true; btn.textContent = "Resetting...";
      try {
        const res = await fetch("/api/auth/reset-password", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ identifier: savedIdentifier, code, newPassword })
        });
        const d = await res.json().catch(() => ({ ok: false, error: "Reset failed." }));
        if (!res.ok || !d.ok) throw new Error(d.error || "Invalid or expired reset code.");
        const idField = document.getElementById("loginIdentifier");
        if (idField && savedIdentifier) idField.value = savedIdentifier;
        const pwField = document.getElementById("loginPassword");
        if (pwField) pwField.value = "";
        close();
        const toastEl = document.getElementById("apToast");
        if (toastEl) {
          toastEl.textContent = "Password reset successful! Sign in with your new password.";
          toastEl.classList.add("show");
          setTimeout(() => toastEl.classList.remove("show"), 3500);
        }
      } catch (err) {
        showMsg(msgEl, err.message, true);
      } finally {
        btn.disabled = false; btn.textContent = "Update Password & Sign In";
      }
    });

    setTimeout(() => identIn.focus(), 40);
  }

  function bindAuthLegal() {
    const forgotBtn = document.getElementById("openForgotPwBtn");
    if (forgotBtn) forgotBtn.addEventListener("click", openForgotPasswordModal);

    document.querySelectorAll("[data-open-legal-preview]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openQuickLegalModal(btn.getAttribute("data-open-legal-preview") || "terms");
      });
    });

    const params = new URLSearchParams(location.search);
    if (params.get("deleted") === "1") {
      const box = document.getElementById("authErrorBox");
      if (box) {
        box.className = "alert alert-ok";
        box.textContent = "Your RedRelay account and linked metadata have been permanently deleted.";
        box.classList.remove("hidden");
      }
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bindAuthLegal);
  } else {
    bindAuthLegal();
  }
})();
