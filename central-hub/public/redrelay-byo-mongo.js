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

    mountCloudBackupCard(card);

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

  function mountCloudBackupCard(beforeEl) {
    const tab = document.getElementById("tab-settings");
    if (!tab || document.getElementById("rrCloudBackupCard")) return;

    const cbCard = document.createElement("div");
    cbCard.id = "rrCloudBackupCard";
    cbCard.className = "card mb-14";
    cbCard.style.borderColor = "rgba(0,229,153,0.34)";
    cbCard.innerHTML =
      '<div class="card-title"><span>Zero-Lock-in Cloud Backup (Optional)</span><span id="rrCbBadge" class="badge b-amber">CHECKING...</span></div>' +
      '<p class="muted mb-12" style="font-size:12.5px;line-height:1.55;">Your data stays 100% yours. Connect Turso (5 GB free, zero IP whitelist) or MongoDB Atlas for automatic cloud failover, or skip for pure in-memory Redis.</p>' +
      '<div id="rrCbStatusLine" class="alert alert-info mb-12" style="font-size:12px;">Loading backup configuration...</div>' +
      '<div class="flex gap-8 wrap mb-12">' +
        '<button type="button" class="btn btn-sm btn-primary" id="rrCbOptTurso">Turso (Recommended)</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" id="rrCbOptMongo">MongoDB Atlas</button>' +
        '<button type="button" class="btn btn-sm btn-ghost" id="rrCbOptNone">Skip / Disable Backup</button>' +
      '</div>' +
      '<div id="rrCbTursoFields">' +
        '<div class="field"><label>Turso Database URL (<code>https://...turso.io</code> or <code>libsql://...</code>)</label><input id="rrCbTursoUrl" type="text" placeholder="libsql://your-db-org.turso.io" autocomplete="off" /></div>' +
        '<div class="field"><label>Turso Auth Token (AES-256-GCM Encrypted at Rest)</label><input id="rrCbTursoToken" type="password" placeholder="Paste your Turso database auth token" autocomplete="off" /></div>' +
      '</div>' +
      '<div id="rrCbMongoFields" class="hidden">' +
        '<div class="field"><label>MongoDB Connection URI (AES-256-GCM Encrypted at Rest)</label><input id="rrCbMongoUri" type="password" placeholder="mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/redrelay" autocomplete="off" /></div>' +
      '</div>' +
      '<div id="rrCbMsg" class="hidden alert mb-12" style="font-size:12.5px;"></div>' +
      '<div class="flex gap-8 wrap">' +
        '<button type="button" class="btn btn-primary btn-sm" id="rrCbSaveBtn">Save Backup Config</button>' +
        '<button type="button" class="btn btn-danger btn-sm hidden" id="rrCbDisableBtn">Disable Backup</button>' +
      '</div>';

    if (beforeEl && beforeEl.parentElement) beforeEl.parentElement.insertBefore(cbCard, beforeEl);
    else tab.appendChild(cbCard);

    let selectedProvider = "turso";
    const badgeEl = cbCard.querySelector("#rrCbBadge");
    const statusEl = cbCard.querySelector("#rrCbStatusLine");
    const msgEl = cbCard.querySelector("#rrCbMsg");
    const tursoBtn = cbCard.querySelector("#rrCbOptTurso");
    const mongoBtn = cbCard.querySelector("#rrCbOptMongo");
    const noneBtn = cbCard.querySelector("#rrCbOptNone");
    const tursoFields = cbCard.querySelector("#rrCbTursoFields");
    const mongoFields = cbCard.querySelector("#rrCbMongoFields");
    const saveBtn = cbCard.querySelector("#rrCbSaveBtn");
    const disableBtn = cbCard.querySelector("#rrCbDisableBtn");

    const showCbMsg = (txt, isErr) => {
      if (!txt) { msgEl.classList.add("hidden"); return; }
      msgEl.className = "alert " + (isErr ? "alert-err" : "alert-ok") + " mb-12";
      msgEl.textContent = txt;
    };

    const setProviderUi = (prov) => {
      selectedProvider = prov === "mongodb" ? "mongodb" : (prov === "none" ? "none" : "turso");
      tursoBtn.className = "btn btn-sm " + (selectedProvider === "turso" ? "btn-primary" : "btn-ghost");
      mongoBtn.className = "btn btn-sm " + (selectedProvider === "mongodb" ? "btn-cyan" : "btn-ghost");
      noneBtn.className = "btn btn-sm " + (selectedProvider === "none" ? "btn-danger" : "btn-ghost");
      tursoFields.classList.toggle("hidden", selectedProvider !== "turso");
      mongoFields.classList.toggle("hidden", selectedProvider !== "mongodb");
      saveBtn.textContent = selectedProvider === "none" ? "Disable Backup" : "Save Backup Config";
    };

    const applyStatus = (res) => {
      const enabled = Boolean(res && res.backupEnabled);
      const prov = String((res && res.backupProvider) || "none").toLowerCase();
      const host = res && res.maskedHost ? String(res.maskedHost) : "";
      if (enabled && prov === "turso") {
        badgeEl.className = "badge b-green";
        badgeEl.textContent = "Active: Turso";
        statusEl.className = "alert alert-ok mb-12";
        statusEl.textContent = "Async cloud backup active via Turso" + (host ? " (" + host + ")" : "") + ". Credentials are encrypted at rest and never exposed.";
        disableBtn.classList.remove("hidden");
      } else if (enabled && prov === "mongodb") {
        badgeEl.className = "badge b-cyan";
        badgeEl.textContent = "Active: MongoDB";
        statusEl.className = "alert alert-ok mb-12";
        statusEl.textContent = "Async cloud backup active via MongoDB Atlas" + (host ? " (" + host + ")" : "") + ". Credentials are encrypted at rest and never exposed.";
        disableBtn.classList.remove("hidden");
      } else {
        badgeEl.className = "badge b-amber";
        badgeEl.textContent = "Disabled";
        statusEl.className = "alert alert-info mb-12";
        statusEl.textContent = "Cloud backup is disabled. Your nodes run pure in-memory Redis until you connect Turso or MongoDB Atlas.";
        disableBtn.classList.add("hidden");
      }
    };

    async function refreshCbStatus() {
      try {
        const res = await apiReq("/api/storage/backup-config");
        applyStatus(res);
        if (res && res.backupEnabled && (res.backupProvider === "turso" || res.backupProvider === "mongodb")) {
          setProviderUi(res.backupProvider);
        }
      } catch (err) {
        statusEl.className = "alert alert-err mb-12";
        statusEl.textContent = err.message || "Failed to load backup configuration";
      }
    }

    async function submitConfig(payload) {
      saveBtn.disabled = true;
      disableBtn.disabled = true;
      const prevLabel = saveBtn.textContent;
      saveBtn.textContent = "Saving...";
      showCbMsg("");
      try {
        const res = await apiReq("/api/storage/backup-config", { method: "POST", body: payload });
        cbCard.querySelector("#rrCbTursoToken").value = "";
        cbCard.querySelector("#rrCbMongoUri").value = "";
        const okMsg = res.backupEnabled
          ? ("Cloud backup saved (" + (res.backupProvider === "turso" ? "Turso" : "MongoDB") + (res.maskedHost ? " · " + res.maskedHost : "") + "). Synced to your connected Edge Nodes.")
          : "Cloud backup disabled. Synced to your connected Edge Nodes.";
        showCbMsg(okMsg, false);
        notify(okMsg, false);
        applyStatus(res);
      } catch (err) {
        showCbMsg(err.message || "Failed to save backup configuration", true);
        notify(err.message || "Failed to save backup configuration", true);
      } finally {
        saveBtn.disabled = false;
        disableBtn.disabled = false;
        saveBtn.textContent = prevLabel;
        setProviderUi(selectedProvider);
      }
    }

    tursoBtn.addEventListener("click", () => { showCbMsg(""); setProviderUi("turso"); });
    mongoBtn.addEventListener("click", () => { showCbMsg(""); setProviderUi("mongodb"); });
    noneBtn.addEventListener("click", () => {
      setProviderUi("none");
      submitConfig({ backupEnabled: false, backupProvider: "none" });
    });
    disableBtn.addEventListener("click", () => {
      setProviderUi("none");
      submitConfig({ backupEnabled: false, backupProvider: "none" });
    });
    saveBtn.addEventListener("click", () => {
      if (selectedProvider === "none") {
        submitConfig({ backupEnabled: false, backupProvider: "none" });
      } else if (selectedProvider === "turso") {
        submitConfig({
          backupEnabled: true,
          backupProvider: "turso",
          tursoUrl: cbCard.querySelector("#rrCbTursoUrl").value.trim(),
          tursoAuthToken: cbCard.querySelector("#rrCbTursoToken").value.trim()
        });
      } else {
        submitConfig({
          backupEnabled: true,
          backupProvider: "mongodb",
          byoMongoUri: cbCard.querySelector("#rrCbMongoUri").value.trim()
        });
      }
    });

    setProviderUi("turso");
    refreshCbStatus();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { mountCard(); setTimeout(mountCard, 1000); });
  } else {
    mountCard(); setTimeout(mountCard, 1000);
  }
})();


