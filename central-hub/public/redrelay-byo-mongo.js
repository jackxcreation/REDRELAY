(function () {
  "use strict";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])));
  const notify = (msg, err) => { if (typeof window.toast === "function") window.toast(msg, Boolean(err)); };

  async function apiReq(url, opts) {
    if (typeof window.api === "function") return window.api(url, opts);
    const o = opts || {};
    const res = await fetch(url, {
      method: o.method || "GET", credentials: "same-origin",
      headers: Object.assign({ "X-Requested-With": "RedRelayUI" }, o.body ? { "Content-Type": "application/json" } : {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    const d = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !d.ok) throw new Error(d.error || ("HTTP " + res.status));
    return d;
  }

  function mountCard() {
    const tab = document.getElementById("tab-settings");
    if (!tab || document.getElementById("rrByoMongoCard")) return;

    const card = document.createElement("div");
    card.id = "rrByoMongoCard";
    card.className = "card mb-14";
    card.style.borderColor = "rgba(56,189,248,0.34)";
    card.innerHTML =
      '<div class="card-title"><span>Personal MongoDB Storage (BYO Atlas — Snapshots &amp; Bridge)</span><span id="rrByoBadge" class="badge b-amber">CHECKING...</span></div>' +
      '<p class="muted mb-12" style="font-size:12.5px;line-height:1.55;">RedRelay is 100% free because your Redis runs on your own device. Connect your own free 512 MB MongoDB Atlas URI below so your failover snapshots and bridge OpLog stay in <strong>your own database</strong> (up to 64 MB per snapshot, AES-256-GCM encrypted).</p>' +
      '<div id="rrByoPolicyNote" class="alert alert-info mb-12" style="font-size:12px;">Loading storage policy...</div>' +
      '<div class="field"><label>Your MongoDB Atlas URI (<code>mongodb+srv://...</code> — Encrypted at Rest)</label><input id="rrByoUriIn" type="password" placeholder="mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/redrelay" autocomplete="off" /></div>' +
      '<div class="flex gap-12 wrap mb-12" style="font-size:12.5px;">' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrByoSnapChk" checked /> Store Cloud Snapshots in My MongoDB</label>' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrByoBridgeChk" checked /> Also Sync for GitHub / Failover Bridge</label>' +
      '</div>' +
      '<div id="rrByoMsg" class="hidden alert mb-12" style="font-size:12.5px;"></div>' +
      '<div class="flex gap-8 wrap">' +
        '<button type="button" class="btn btn-ghost btn-sm" id="rrByoTestBtn">Test Connection</button>' +
        '<button type="button" class="btn btn-cyan btn-sm" id="rrByoSaveBtn">Save &amp; Connect My MongoDB</button>' +
        '<button type="button" class="btn btn-danger btn-sm hidden" id="rrByoDelBtn">Disconnect</button>' +
      '</div>';

    const privSec = document.getElementById("setSecPrivacy");
    if (privSec && privSec.parentElement) privSec.parentElement.insertBefore(card, privSec);
    else tab.appendChild(card);

    const msgEl = card.querySelector("#rrByoMsg");
    const showMsg = (txt, isErr) => {
      if (!txt) { msgEl.classList.add("hidden"); return; }
      msgEl.className = "alert " + (isErr ? "alert-err" : "alert-ok") + " mb-12";
      msgEl.textContent = txt;
    };

    async function refreshStatus() {
      try {
        const r = await apiReq("/api/storage/byo-mongo");
        const st = r.storage || {}, pol = r.policy || {};
        const bdg = card.querySelector("#rrByoBadge");
        const note = card.querySelector("#rrByoPolicyNote");
        const delBtn = card.querySelector("#rrByoDelBtn");
        card.querySelector("#rrByoSnapChk").checked = st.useForSnapshots !== false;
        card.querySelector("#rrByoBridgeChk").checked = st.useForBridge !== false;
        if (st.connected) {
          bdg.className = "badge b-green"; bdg.textContent = "BYO ATLAS ACTIVE";
          note.className = "alert alert-ok mb-12";
          note.textContent = "Connected to your MongoDB: " + (st.hint || "verified") + " · Snapshot cap lifted to " + (pol.byoMaxMb || 64) + " MB (0 KB used on shared Hub Atlas).";
          delBtn.classList.remove("hidden");
        } else {
          bdg.className = pol.requireByoMongoForSnapshots ? "badge b-red" : "badge b-amber";
          bdg.textContent = pol.requireByoMongoForSnapshots ? "BYO REQUIRED" : "NOT LINKED";
          note.className = pol.requireByoMongoForSnapshots ? "alert alert-err mb-12" : "alert alert-info mb-12";
          note.textContent = pol.requireByoMongoForSnapshots
            ? "Cloud snapshots require your own free MongoDB Atlas URI. Link yours below to enable snapshots & failover."
            : ("Not linked yet — shared Hub fallback is capped at " + (pol.hubFallbackMb || 2) + " MB. Link your free MongoDB Atlas URI for up to " + (pol.byoMaxMb || 64) + " MB.");
          delBtn.classList.add("hidden");
        }
      } catch {}
    }

    card.querySelector("#rrByoTestBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#rrByoTestBtn");
      btn.disabled = true; btn.textContent = "Testing..."; showMsg("");
      try {
        const r = await apiReq("/api/storage/byo-mongo/test", { method: "POST", body: { mongoUri: card.querySelector("#rrByoUriIn").value.trim() } });
        showMsg(r.message, false); notify(r.message);
      } catch (err) { showMsg(err.message, true); notify(err.message, true); }
      finally { btn.disabled = false; btn.textContent = "Test Connection"; }
    });

    card.querySelector("#rrByoSaveBtn").addEventListener("click", async () => {
      const btn = card.querySelector("#rrByoSaveBtn");
      btn.disabled = true; btn.textContent = "Saving..."; showMsg("");
      try {
        const r = await apiReq("/api/storage/byo-mongo", {
          method: "POST",
          body: {
            mongoUri: card.querySelector("#rrByoUriIn").value.trim(),
            useForSnapshots: card.querySelector("#rrByoSnapChk").checked,
            useForBridge: card.querySelector("#rrByoBridgeChk").checked
          }
        });
        card.querySelector("#rrByoUriIn").value = "";
        showMsg(r.message, false); notify(r.message); refreshStatus();
      } catch (err) { showMsg(err.message, true); notify(err.message, true); }
      finally { btn.disabled = false; btn.textContent = "Save & Connect My MongoDB"; }
    });

    card.querySelector("#rrByoDelBtn").addEventListener("click", () => {
      const doDel = async () => {
        try {
          const r = await apiReq("/api/storage/byo-mongo", { method: "DELETE" });
          showMsg(r.message, false); notify(r.message); refreshStatus();
        } catch (err) { showMsg(err.message, true); notify(err.message, true); }
      };
      if (typeof window.askConfirm === "function") {
        window.askConfirm({ title: "Disconnect Personal MongoDB?", message: "Removes your saved BYO MongoDB URI from RedRelay Hub.", btnText: "Disconnect", onConfirm: doDel });
      } else { doDel(); }
    });

    refreshStatus();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { mountCard(); setTimeout(mountCard, 1000); });
  } else {
    mountCard(); setTimeout(mountCard, 1000);
  }
})();


