(function () {
  "use strict";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])));

  function openDeleteAccountModal() {
    const old = document.getElementById("rrDeleteAccModal");
    if (old) old.remove();
    const uname = (window.state && window.state.user && window.state.user.username) || "";

    const m = document.createElement("div");
    m.id = "rrDeleteAccModal";
    m.className = "modal-bg";
    m.style.zIndex = "260";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal" style="max-width:470px;border-color:rgba(239,68,68,0.55);">' +
        '<div class="modal-head">' +
          '<h3 style="margin:0;color:var(--red);">Permanently Delete Account</h3>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrDelClose">X</button>' +
        '</div>' +
        '<div class="alert alert-err mb-12" style="font-size:12.5px;">This action is permanent and cannot be undone. All linked nodes will be disconnected, all <code>jrt_</code> tokens revoked, and your Central Hub records erased.</div>' +
        '<div id="rrDelErr" class="alert alert-err hidden mb-10"></div>' +
        '<form id="rrDelForm">' +
          '<div class="field"><label>Type your exact username (<strong class="mono">' + esc(uname) + '</strong>) to confirm</label><input id="rrDelUser" class="mono" placeholder="' + esc(uname) + '" autocomplete="off" required /></div>' +
          '<div class="field"><label>Current Account Password</label><input id="rrDelPw" type="password" autocomplete="current-password" placeholder="Enter your password" required /></div>' +
          '<div class="flex gap-8 mt-12">' +
            '<button type="button" class="btn btn-ghost" id="rrDelCancel" style="flex:1;">Cancel</button>' +
            '<button type="submit" class="btn btn-danger" id="rrDelSub" style="flex:2;">Delete Account Forever</button>' +
          '</div>' +
        '</form>' +
      '</div>';

    document.body.appendChild(m);
    const close = () => m.remove();
    const errEl = m.querySelector("#rrDelErr");
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#rrDelClose").addEventListener("click", close);
    m.querySelector("#rrDelCancel").addEventListener("click", close);

    m.querySelector("#rrDelForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      errEl.classList.add("hidden");
      const confirmUsername = m.querySelector("#rrDelUser").value.trim().toLowerCase();
      const password = m.querySelector("#rrDelPw").value;
      if (uname && confirmUsername !== uname.toLowerCase()) {
        errEl.textContent = "Please type your exact username (" + uname + ") to confirm.";
        errEl.classList.remove("hidden");
        return;
      }
      const btn = m.querySelector("#rrDelSub");
      btn.disabled = true; btn.textContent = "Deleting Account...";
      try {
        const res = await fetch("/api/auth/delete-account", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ confirmUsername, password })
        });
        const d = await res.json().catch(() => ({ ok: false, error: "Delete failed." }));
        if (!res.ok || !d.ok) throw new Error(d.error || "Unable to delete account.");
        location.assign("/login?deleted=1");
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
        btn.disabled = false; btn.textContent = "Delete Account Forever";
      }
    });
  }

  function injectSelfDeleteAndLegalLinks() {
    // 1. Settings -> Account card
    const setAcc = document.getElementById("setSecAccount");
    if (setAcc && !document.getElementById("rrSetDeleteAccWrap")) {
      const wrap = document.createElement("div");
      wrap.id = "rrSetDeleteAccWrap";
      wrap.style.marginTop = "14px";
      wrap.style.paddingTop = "12px";
      wrap.style.borderTop = "1px solid rgba(255,255,255,0.08)";
      wrap.innerHTML =
        '<div class="flex justify-between items-center wrap gap-8">' +
          '<span class="muted" style="font-size:12px;">Permanently delete your account &amp; Hub data</span>' +
          '<button type="button" class="btn btn-danger btn-xs" id="rrSetDelAccBtn">Delete My Account</button>' +
        '</div>';
      setAcc.appendChild(wrap);
      wrap.querySelector("#rrSetDelAccBtn").addEventListener("click", openDeleteAccountModal);
    }

    // 2. Profile -> Danger Zone (next to Panic Revoke button if rendered)
    const panicBtn = document.getElementById("rrPfPanicAllBtn");
    if (panicBtn && panicBtn.parentElement && !document.getElementById("rrPfDelAccBtn")) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = "rrPfDelAccBtn";
      b.className = "btn btn-danger btn-sm";
      b.textContent = "Delete My Account";
      b.addEventListener("click", openDeleteAccountModal);
      panicBtn.parentElement.appendChild(b);
    }

    // 3. Subtle Terms & Privacy links in Sidebar Footer
    const sideFoot = document.querySelector(".side-foot");
    if (sideFoot && !document.getElementById("rrSideLegalLinks")) {
      const row = document.createElement("div");
      row.id = "rrSideLegalLinks";
      row.style.display = "flex";
      row.style.justifyContent = "center";
      row.style.gap = "12px";
      row.style.fontSize = "11px";
      row.style.marginTop = "4px";
      row.innerHTML =
        '<a href="/terms" target="_blank" rel="noopener noreferrer" class="muted" style="text-decoration:none;">Terms</a>' +
        '<span class="muted">&middot;</span>' +
        '<a href="/privacy" target="_blank" rel="noopener noreferrer" class="muted" style="text-decoration:none;">Privacy</a>';
      sideFoot.appendChild(row);
    }
  }

  window.openDeleteAccountModal = openDeleteAccountModal;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      injectSelfDeleteAndLegalLinks();
      setTimeout(injectSelfDeleteAndLegalLinks, 1200);
    });
  } else {
    injectSelfDeleteAndLegalLinks();
    setTimeout(injectSelfDeleteAndLegalLinks, 1200);
  }
  document.addEventListener("click", () => {
    if (document.getElementById("rrSetDeleteAccWrap") && document.getElementById("rrSideLegalLinks") && (!document.getElementById("rrPfPanicAllBtn") || document.getElementById("rrPfDelAccBtn"))) return;
    setTimeout(injectSelfDeleteAndLegalLinks, 250);
  });
})();
