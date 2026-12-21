(function () {
  "use strict";

  let csrfNonce = "";
  let expiresAtMs = 0;
  let activeTab = "overview";
  let timerId = null;
  let pollTimerId = null;
  let liveEs = null;
  let sseState = "connecting"; // live | polling | offline
  let lastSyncIso = null;
  let renderSeq = 0;
  let activeAbort = null;
  let ovCache = null;

  let selectedUserId = null;
  let selectedUserSub = "account"; // account | infra | ws | tokens | sessions | github | alerts | tickets | storage
  let workbenchNode = null; // { nodeId, nodeName, ownerId, ownerUsername, db, mode }
  let selectedTicketId = null;
  let connFilterUserId = "";
  let usersQuery = { q: "", filter: "all", page: 1 };
  let tokensQuery = { q: "", page: 1 };
  let ticketsQuery = { status: "all", priority: "all", unread: false, q: "", page: 1 };
  let logsQuery = { kind: "audit", category: "ALL", q: "", page: 1 };
  let lastFocusEl = null;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  const fmtB = (b) => {
    if (b === null || b === undefined) return "--";
    const n = Number(b || 0);
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(2) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  };
  const fmtT = (d) => d ? new Date(d).toLocaleString() : "--";
  const fmtAge = (ms) => {
    if (ms === null || ms === undefined) return "--";
    const s = Math.floor(Number(ms) / 1000);
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    return Math.floor(s / 3600) + "h ago";
  };
  const notify = (msg, err) => {
    if (typeof window.toast === "function") window.toast(msg, { type: err ? "error" : "success" });
  };
  const debounce = (fn, ms) => {
    let t = null;
    return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  };

  function statusPillHtml(label, state) {
    const s = String(state || "unknown").toLowerCase();
    const cls = ["connected", "healthy", "running", "completed_success", "live", "active", "verified"].includes(s)
      ? "green"
      : ["stale", "degraded", "queued", "dispatched", "dispatching", "created", "pending", "warn"].includes(s)
        ? "amber"
        : ["disconnected", "unhealthy", "failed", "cancelled", "timed_out", "expired", "critical", "rejected"].includes(s)
          ? "red"
          : "muted";
    return '<span class="rr-adm-badge ' + cls + '">' + esc(label) + ": " + esc(s.toUpperCase()) + "</span>";
  }

  function updateSyncBadge() {
    const el = document.getElementById("rrAdmSyncPill");
    if (!el) return;
    const tStr = lastSyncIso ? new Date(lastSyncIso).toLocaleTimeString() : "--";
    if (sseState === "live") {
      el.className = "rr-adm-badge green";
      el.textContent = "LIVE SSE | " + tStr;
    } else if (sseState === "polling") {
      el.className = "rr-adm-badge amber";
      el.textContent = "SYNC POLL | " + tStr;
    } else {
      el.className = "rr-adm-badge red";
      el.textContent = "RECONNECTING | " + tStr;
    }
  }

  async function vApi(url, opts) {
    const o = opts || {};
    const headers = { "X-Requested-With": "RedRelayUI", "X-Admin-Nonce": csrfNonce };
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(url, {
      method: o.method || "GET",
      credentials: "same-origin",
      headers,
      signal: o.signal,
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    });
    if (res.status === 404) {
      closeOverlay();
      notify("Admin Vault session expired and auto-locked.", true);
      throw new Error("Vault locked");
    }
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || ("HTTP " + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    lastSyncIso = data.observedAt || new Date().toISOString();
    updateSyncBadge();
    return data;
  }

  function openDialog(opts) {
    const old = document.getElementById("rrAdmDialog");
    if (old) old.remove();
    lastFocusEl = document.activeElement;
    const bg = document.createElement("div");
    bg.id = "rrAdmDialog";
    bg.className = "rr-adm-dialog-bg";
    bg.setAttribute("role", "dialog");
    bg.setAttribute("aria-modal", "true");
    bg.innerHTML =
      '<div class="rr-adm-dialog">' +
        '<div class="flex justify-between items-center mb-10"><h3 style="margin:0;font-size:15.5px;">' + esc(opts.title || "Confirm") + '</h3><button type="button" class="btn btn-ghost btn-xs" id="rrAdDlgX" aria-label="Close">X</button></div>' +
        (opts.message ? ('<p class="muted" style="font-size:12.5px;margin-bottom:12px;">' + esc(opts.message) + '</p>') : "") +
        (opts.inputLabel ? ('<div class="field"><label for="rrAdDlgIn">' + esc(opts.inputLabel) + '</label><input id="rrAdDlgIn" type="' + esc(opts.inputType || "text") + '" value="' + esc(opts.inputValue || "") + '" placeholder="' + esc(opts.placeholder || "") + '" /></div>') : "") +
        (opts.extraHtml || "") +
        '<div class="flex justify-end gap-8 mt-12">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrAdDlgCancel">Close</button>' +
          (opts.onConfirm ? ('<button type="button" class="btn ' + (opts.danger ? "btn-danger" : "btn-cyan") + ' btn-sm" id="rrAdDlgOk">' + esc(opts.okText || "Confirm") + '</button>') : "") +
        '</div>' +
      '</div>';
    document.body.appendChild(bg);
    const onKey = (ev) => { if (ev.key === "Escape") close(); };
    const close = () => {
      document.removeEventListener("keydown", onKey);
      bg.remove();
      if (lastFocusEl && typeof lastFocusEl.focus === "function") { try { lastFocusEl.focus(); } catch {} }
    };
    document.addEventListener("keydown", onKey);
    bg.addEventListener("click", (e) => { if (e.target === bg) close(); });
    bg.querySelector("#rrAdDlgX").addEventListener("click", close);
    bg.querySelector("#rrAdDlgCancel").addEventListener("click", close);
    const okBtn = bg.querySelector("#rrAdDlgOk");
    if (okBtn && opts.onConfirm) {
      okBtn.addEventListener("click", async () => {
        const val = bg.querySelector("#rrAdDlgIn") ? bg.querySelector("#rrAdDlgIn").value : "";
        const orig = okBtn.textContent;
        okBtn.disabled = true; okBtn.textContent = "Working...";
        try { await opts.onConfirm(val, bg); close(); }
        catch (err) { notify(err.message, true); okBtn.disabled = false; okBtn.textContent = orig; }
      });
    }
    setTimeout(() => {
      const firstIn = bg.querySelector("input, textarea, select, #rrAdDlgOk, #rrAdDlgCancel");
      if (firstIn) firstIn.focus();
    }, 30);
    return bg;
  }

  function openSendUserAlertDialog({ userId, username, nodes }) {
    const nodeOpts = '<option value="">Account-wide / Primary Node</option>' +
      (nodes || []).map((n) => '<option value="' + esc(n.nodeId) + '">' + esc(n.nodeName) + ' (' + esc(n.nodeId) + ')</option>').join("");
    const extraHtml =
      '<div class="field"><label>Target Node (Optional)</label><select id="rrSaNode">' + nodeOpts + '</select></div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="field"><label>Severity</label><select id="rrSaSev"><option value="info">Info (Resolution)</option><option value="warn">Warning</option><option value="critical">Critical</option></select></div>' +
        '<div class="field"><label>Event Code</label><input id="rrSaCode" class="mono" value="SUPPORT_RESOLVED" /></div>' +
      '</div>' +
      '<div class="field"><label>Alert Title</label><input id="rrSaTitle" value="Issue Resolved by RedRelay Support" /></div>' +
      '<div class="field"><label>Resolution Message</label><textarea id="rrSaMsg" rows="3" placeholder="Explain what was resolved..."></textarea></div>' +
      '<div class="flex gap-12 wrap" style="font-size:12px;">' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSaTg" checked /> Also notify Telegram</label>' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSaEm" /> Also send Email</label>' +
      '</div>';

    openDialog({
      title: "Push Alert to @" + username + "'s Alert Center",
      message: "Persists an Alert Center record and streams live via SSE.",
      extraHtml,
      okText: "Send Alert",
      onConfirm: async (_v, bg) => {
        const message = bg.querySelector("#rrSaMsg").value.trim();
        if (!message) throw new Error("Please enter a resolution message.");
        const r = await vApi("/api/_sys/v/users/" + encodeURIComponent(userId) + "/send-alert", {
          method: "POST",
          body: {
            nodeId: bg.querySelector("#rrSaNode").value,
            severity: bg.querySelector("#rrSaSev").value,
            code: bg.querySelector("#rrSaCode").value.trim(),
            title: bg.querySelector("#rrSaTitle").value.trim(),
            message,
            sendTelegram: bg.querySelector("#rrSaTg").checked,
            sendEmail: bg.querySelector("#rrSaEm").checked
          }
        });
        notify(r.message);
      }
    });
  }

  const TABS = [
    ["overview", "1. Executive Overview"],
    ["users", "2. Users & Diagnostics"],
    ["nodes", "3. Fleet & Workbench"],
    ["connections", "4. Live Sessions & WS"],
    ["tokens", "5. Tokens & Firewall"],
    ["ops", "6. Bridges, GH & DLQ"],
    ["inbox", "7. Support & Sponsor"],
    ["logs", "8. Audit, Errors & Alerts"],
    ["platform", "9. Broadcast & Policy"],
    ["vault", "10. Vault Security & DB"]
  ];

  // ---- PHASE 4: LIVE SSE + POLLING FALLBACK + VISIBILITY PAUSE ----
  const debouncedLiveRefresh = debounce(() => {
    if (document.hidden || !document.getElementById("rrAdmOverlay")) return;
    if (workbenchNode || selectedTicketId) return; // Don't clobber active CLI typing or ticket reply draft
    loadActiveTab({ silent: true });
  }, 1400);

  function stopLiveSync() {
    if (liveEs) { try { liveEs.close(); } catch {} liveEs = null; }
    if (pollTimerId) { clearInterval(pollTimerId); pollTimerId = null; }
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("online", onBrowserOnline);
  }

  function onVisibilityChange() {
    if (!document.hidden && document.getElementById("rrAdmOverlay")) {
      loadActiveTab({ silent: true });
    }
  }

  function onBrowserOnline() {
    if (document.getElementById("rrAdmOverlay")) {
      connectAdminStream();
      loadActiveTab({ silent: true });
    }
  }

  function connectAdminStream() {
    if (liveEs) { try { liveEs.close(); } catch {} liveEs = null; }
    if (typeof window.EventSource !== "function") {
      sseState = "polling";
      updateSyncBadge();
      return;
    }
    try {
      const es = new EventSource("/api/_sys/v/stream", { withCredentials: true });
      liveEs = es;
      es.addEventListener("hello", (ev) => {
        sseState = "live";
        try {
          const d = JSON.parse(ev.data);
          if (d.vaultExpiresAt) expiresAtMs = new Date(d.vaultExpiresAt).getTime();
          if (d.serverTime) lastSyncIso = d.serverTime;
        } catch {}
        updateSyncBadge();
      });
      es.addEventListener("vault_event", (ev) => {
        sseState = "live";
        lastSyncIso = new Date().toISOString();
        updateSyncBadge();
        try {
          const parsed = JSON.parse(ev.data || "{}");
          if (parsed && parsed.kind === "ticket_update" && selectedTicketId) {
            const p = parsed.payload || {};
            if (!p.ticketId || String(p.ticketId) === String(selectedTicketId)) {
              notify("New update on this ticket — click Refresh to load latest message.");
            }
          }
        } catch {}
        debouncedLiveRefresh();
      });
      es.onerror = () => {
        sseState = "polling";
        updateSyncBadge();
      };
    } catch {
      sseState = "polling";
      updateSyncBadge();
    }
  }

  function startLiveSync() {
    stopLiveSync();
    connectAdminStream();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onBrowserOnline);
    pollTimerId = setInterval(() => {
      if (document.hidden || !document.getElementById("rrAdmOverlay")) return;
      if (workbenchNode || selectedTicketId) return;
      if (sseState !== "live" || activeTab === "overview" || activeTab === "nodes") {
        loadActiveTab({ silent: true });
      }
    }, 30000);
  }

  function closeOverlay() {
    stopLiveSync();
    if (activeAbort) { try { activeAbort.abort(); } catch {} activeAbort = null; }
    if (timerId) { clearInterval(timerId); timerId = null; }
    const el = document.getElementById("rrAdmOverlay"); if (el) el.remove();
    const dlg = document.getElementById("rrAdmDialog"); if (dlg) dlg.remove();
  }

  function renderShell() {
    closeOverlay();
    const root = document.createElement("div");
    root.id = "rrAdmOverlay";
    root.innerHTML =
      '<div class="rr-adm-rail-backdrop" id="rrAdmBackdrop"></div>' +
      '<aside class="rr-adm-rail" aria-label="Admin Vault Navigation">' +
        '<div class="rr-adm-brand"><div class="rr-adm-brand-title">REDRELAY VAULT</div><div class="rr-adm-brand-sub">HARDENED COMMAND v9.0</div></div>' +
        TABS.map(([id, label]) => '<button type="button" class="rr-adm-nav-btn' + (id === activeTab ? " active" : "") + '" data-adm-tab="' + id + '"><span>' + esc(label) + '</span><span class="rr-adm-badge" id="rrAdmBdg_' + id + '"></span></button>').join("") +
      '</aside>' +
      '<section class="rr-adm-main">' +
        '<header class="rr-adm-top">' +
          '<div class="rr-adm-top-left">' +
            '<button type="button" class="btn btn-ghost btn-xs rr-adm-mob-btn" id="rrAdmMobBtn" aria-label="Menu">Menu</button>' +
            '<strong id="rrAdmTitle" style="font-size:15px;">1. Executive Overview</strong>' +
            '<span class="rr-adm-badge green" id="rrAdmTimer">VAULT ARMED</span>' +
            '<span class="rr-adm-badge" id="rrAdmSyncPill">SYNCING...</span>' +
          '</div>' +
          '<div class="rr-adm-top-actions">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmRefBtn">Refresh</button>' +
            '<button type="button" class="btn btn-amber btn-xs" id="rrAdmLockBtn">Lock</button>' +
            '<button type="button" class="btn btn-danger btn-xs" id="rrAdmPanicBtn">Panic Lock</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmHideBtn">Hide</button>' +
          '</div>' +
        '</header>' +
        '<main class="rr-adm-body" id="rrAdmBody"><div class="muted">Loading encrypted telemetry...</div></main>' +
      '</section>';
    document.body.appendChild(root);

    root.addEventListener("click", (e) => {
      const tb = e.target.closest("[data-adm-tab]");
      if (tb) {
        root.classList.remove("nav-open");
        selectedUserId = null;
        selectedTicketId = null;
        workbenchNode = null;
        switchAdminTab(tb.getAttribute("data-adm-tab"));
      }
    });
    root.querySelector("#rrAdmMobBtn").addEventListener("click", () => root.classList.toggle("nav-open"));
    root.querySelector("#rrAdmBackdrop").addEventListener("click", () => root.classList.remove("nav-open"));
    root.querySelector("#rrAdmRefBtn").addEventListener("click", () => loadActiveTab());
    root.querySelector("#rrAdmHideBtn").addEventListener("click", closeOverlay);
    root.querySelector("#rrAdmLockBtn").addEventListener("click", async () => {
      await vApi("/api/_sys/v/lock", { method: "POST" }).catch(() => {});
      csrfNonce = ""; closeOverlay(); notify("Admin Vault locked.");
    });
    root.querySelector("#rrAdmPanicBtn").addEventListener("click", () => {
      openDialog({
        title: "Panic Lock All Admin Sessions?",
        message: "Immediately invalidates EVERY elevated Admin Vault session across all browsers.",
        danger: true, okText: "Panic Lock All",
        onConfirm: async () => {
          await vApi("/api/_sys/v/panic-lock", { method: "POST" });
          csrfNonce = ""; closeOverlay(); notify("All Admin Vault sessions terminated.");
        }
      });
    });

    timerId = setInterval(() => {
      const el = document.getElementById("rrAdmTimer");
      if (!el) return;
      const rem = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));
      el.textContent = "VAULT " + Math.floor(rem / 60) + "m " + String(rem % 60).padStart(2, "0") + "s";
      if (rem <= 0) { closeOverlay(); notify("Vault auto-locked after timeout.", true); }
    }, 1000);

    startLiveSync();
  }

  function switchAdminTab(tab) {
    activeTab = tab;
    const root = document.getElementById("rrAdmOverlay");
    if (!root) return;
    root.querySelectorAll("[data-adm-tab]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-adm-tab") === tab));
    const found = TABS.find((t) => t[0] === tab);
    const titleEl = document.getElementById("rrAdmTitle");
    if (titleEl && found) titleEl.textContent = found[1];
    loadActiveTab();
  }

  async function loadActiveTab(opts) {
    const body = document.getElementById("rrAdmBody");
    if (!body) return;
    const silent = Boolean(opts && opts.silent);
    if (activeAbort) { try { activeAbort.abort(); } catch {} }
    activeAbort = new AbortController();
    const mySeq = ++renderSeq;
    const sig = activeAbort.signal;

    if (!silent) body.innerHTML = '<div class="muted" style="padding:18px;">Loading...</div>';
    try {
      const guard = () => mySeq === renderSeq;
      if (workbenchNode) return await renderNodeWorkbench(body, workbenchNode, sig, guard);
      if (activeTab === "overview") return await renderOverview(body, sig, guard);
      if (activeTab === "users") return selectedUserId ? await renderUserWorkspace(body, selectedUserId, sig, guard) : await renderUsers(body, sig, guard);
      if (activeTab === "nodes") return await renderNodes(body, sig, guard);
      if (activeTab === "connections") return await renderConnections(body, sig, guard);
      if (activeTab === "tokens") return await renderTokensAndSecurity(body, sig, guard);
      if (activeTab === "ops") return await renderOps(body, sig, guard);
      if (activeTab === "inbox") return selectedTicketId ? await renderTicketDetail(body, selectedTicketId, sig, guard) : await renderInbox(body, sig, guard);
      if (activeTab === "logs") return await renderLogs(body, sig, guard);
      if (activeTab === "platform") return await renderPlatform(body, sig, guard);
      if (activeTab === "vault") return await renderVaultConfig(body, sig, guard);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (mySeq !== renderSeq) return;
      body.innerHTML = '<div class="alert alert-err">' + esc(err.message) + '</div>';
    }
  }

  function renderPagerHtml(pg, prefix) {
    if (!pg || pg.pages <= 1) return '<div class="rr-adm-pager"><span>Total: ' + ((pg && pg.total) || 0) + '</span><span>Page 1 / 1</span></div>';
    return '<div class="rr-adm-pager"><span>Total: ' + pg.total + ' | Page ' + pg.page + ' / ' + pg.pages + '</span>' +
      '<div class="flex gap-6">' +
        '<button type="button" class="btn btn-ghost btn-xs" data-pg="' + prefix + '" data-pg-to="' + Math.max(1, pg.page - 1) + '"' + (pg.page <= 1 ? " disabled" : "") + '>Prev</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-pg="' + prefix + '" data-pg-to="' + Math.min(pg.pages, pg.page + 1) + '"' + (pg.page >= pg.pages ? " disabled" : "") + '>Next</button>' +
      '</div></div>';
  }

  // ---- TAB 1: OVERVIEW ----
  async function renderOverview(body, signal, guard) {
    const d = await vApi("/api/_sys/v/overview", { signal });
    if (!guard()) return;
    ovCache = d;
    if (d.vault && d.vault.expiresAt) expiresAtMs = new Date(d.vault.expiresAt).getTime();
    const setB = (id, v, cls) => { const el = document.getElementById("rrAdmBdg_" + id); if (el) { el.textContent = v || ""; el.className = "rr-adm-badge " + (cls || ""); } };
    setB("users", d.kpis.users.total);
    setB("nodes", d.kpis.nodes.online + "/" + d.kpis.nodes.total, d.kpis.nodes.online ? "green" : "amber");
    setB("connections", d.kpis.sessions.wsClientsLive + " ws");
    setB("inbox", (d.kpis.support.open + d.kpis.sponsor.pending) || "", (d.kpis.support.open + d.kpis.sponsor.pending) ? "red" : "");
    setB("logs", (d.kpis.health.unresolvedErrors + d.kpis.health.openAlerts) || "", (d.kpis.health.unresolvedErrors + d.kpis.health.openAlerts) ? "red" : "");

    const quotaPct = d.dbStats ? Math.min(100, Math.round(((d.dbStats.storageSize + d.dbStats.indexSize) / d.dbStats.quotaBytes) * 100)) : 0;
    body.innerHTML =
      '<div class="rr-adm-kpis">' +
        '<div class="rr-adm-kpi"><span>Total Users</span><strong>' + d.kpis.users.total + '</strong><small>+' + d.kpis.users.new24h + ' (24h) | ' + d.kpis.users.suspended + ' banned | ' + d.kpis.users.verified + ' verified</small></div>' +
        '<div class="rr-adm-kpi"><span>Connected Agents</span><strong>' + d.kpis.nodes.online + ' / ' + d.kpis.nodes.total + '</strong><small>' + (d.kpis.nodes.stale || 0) + ' stale | T:' + d.kpis.nodes.byRuntime.termux + ' P:' + d.kpis.nodes.byRuntime.pc + ' R:' + d.kpis.nodes.byRuntime.render + ' GH:' + d.kpis.nodes.byRuntime.github + '</small></div>' +
        '<div class="rr-adm-kpi"><span>Live SDK Traffic</span><strong>' + d.kpis.sessions.wsClientsLive + ' SDK WS</strong><small>' + d.kpis.sessions.browserActive + ' browser | ' + d.kpis.tokens.total + ' tokens</small></div>' +
        '<div class="rr-adm-kpi"><span>Alerts & Inbox</span><strong>' + d.kpis.health.openAlerts + ' Open Alerts</strong><small>' + d.kpis.health.errors24h + ' errs (24h) | ' + d.kpis.support.open + ' open tickets</small></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Hub Engine & Primary Lease <span class="rr-adm-badge ' + (d.runtime.lease.valid ? "green" : "red") + '">' + (d.runtime.lease.valid ? "PRIMARY EPOCH " + d.runtime.lease.leaseEpoch : "STANDBY") + '</span></div>' +
          '<div class="spec-row"><span class="muted">Node / Platform</span><strong class="mono">' + esc(d.runtime.nodeVersion + " | " + d.runtime.platform) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Memory RSS / Heap</span><strong class="mono">' + fmtB(d.runtime.rssBytes) + " / " + fmtB(d.runtime.heapUsedBytes) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Uptime / Rate Buckets</span><strong class="mono">' + Math.floor(d.runtime.uptimeSec / 60) + "m | " + d.runtime.rateBuckets + ' buckets</strong></div>' +
          '<div class="spec-row"><span class="muted">HotCache RAM / Hits</span><strong class="mono">' + fmtB(d.runtime.hotCache.bytes) + " | " + (d.runtime.hotCache.stats.hits || 0) + ' hits</strong></div>' +
          '<div class="spec-row"><span class="muted">Atlas 512MB Guard</span><strong class="mono">' + (d.dbStats ? (fmtB(d.dbStats.storageSize + d.dbStats.indexSize) + " / 512 MB (" + quotaPct + "%)") : "--") + '</strong></div>' +
          '<div class="rr-adm-bar"><i style="width:' + quotaPct + '%"></i></div>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Environment Health & Instant Ops</div>' +
          '<div class="flex gap-6 wrap mb-12">' + Object.entries(d.envHealth).map(([k, ok]) => '<span class="rr-adm-badge ' + (ok ? "green" : "amber") + '">' + esc(k) + ": " + (ok ? "SET" : "OFF") + '</span>').join("") + '</div>' +
          '<div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ov-act="flush_hotcache">Flush HotCache</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="clear_limits">Clear Rate Limits</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="invalidate_auth_cache">Invalidate Auth Cache</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="test_bridges">Test TG/Email Bridge</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-ov-act="run_atlas_guard">Run Atlas Guard</button>' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ov-act="send_digest">Send Digest</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmExpHealth">Export JSON</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    body.querySelectorAll("[data-ov-act]").forEach((btn) => btn.addEventListener("click", async () => {
      const act = btn.getAttribute("data-ov-act");
      btn.disabled = true;
      try {
        const r = act === "clear_limits" ? await vApi("/api/_sys/v/security/clear-limits", { method: "POST" })
          : act === "test_bridges" ? await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "test_bridges" } })
          : act === "run_atlas_guard" ? await vApi("/api/_sys/v/guard/run", { method: "POST", body: { aggressive: false } })
          : act === "send_digest" ? await vApi("/api/_sys/v/digest/send", { method: "POST" })
          : await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: act } });
        notify(r.message || "Done!"); loadActiveTab();
      } catch (e) { notify(e.message, true); btn.disabled = false; }
    }));
    const expBtn = body.querySelector("#rrAdmExpHealth");
    if (expBtn) expBtn.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(ovCache, null, 2)], { type: "application/json" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "redrelay-health-" + Date.now() + ".json"; a.click();
    });
  }

  // ---- TAB 2A: USERS LIST (PAGINATED + DEBOUNCED SEARCH) ----
  async function renderUsers(body, signal, guard) {
    const qs = "?q=" + encodeURIComponent(usersQuery.q) + "&filter=" + encodeURIComponent(usersQuery.filter) + "&page=" + usersQuery.page + "&limit=25";
    const d = await vApi("/api/_sys/v/users" + qs, { signal });
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card">' +
        '<div class="rr-adm-card-title">Registered Accounts (' + d.pagination.total + ') <span class="muted" style="font-size:11px;text-transform:none;">Open Workspace to inspect all 10 diagnostic tabs or download a redacted report.</span></div>' +
        '<div class="rr-adm-toolbar">' +
          '<input id="rrAdUq" value="' + esc(usersQuery.q) + '" placeholder="Search username, email, IP..." style="flex:1;min-width:180px;" />' +
          '<select id="rrAdUf" style="width:155px;"><option value="all">All Users</option><option value="admin">Support Admins</option><option value="suspended">Suspended</option><option value="verified">Email Verified</option></select>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrAdUSearch">Search</button>' +
        '</div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>Status / Role</th><th>Resources</th><th>Last Login</th><th>Actions</th></tr></thead><tbody>' +
        (d.users.length ? d.users.map((u) =>
          '<tr>' +
            '<td><strong>@' + esc(u.username) + '</strong> ' + (u.isFounder ? '<span class="rr-adm-badge purple">FOUNDER</span>' : "") + '<div class="muted mono" style="font-size:11px;">' + esc(u.email) + '</div></td>' +
            '<td><span class="rr-adm-badge ' + (u.suspended ? "red" : "green") + '">' + (u.suspended ? "SUSPENDED" : "ACTIVE") + '</span> <span class="rr-adm-badge ' + (u.role === "admin" ? "amber" : "muted") + '">' + esc(u.role.toUpperCase()) + '</span> ' + (u.emailVerified ? '<span class="rr-adm-badge green">VERIFIED</span>' : "") + '</td>' +
            '<td class="mono">Nodes: ' + u.nodesCount + ' | Toks: ' + u.tokensCount + ' | Sess: ' + u.activeSessions + '</td>' +
            '<td class="mono" style="font-size:11px;">' + fmtT(u.lastLoginAt) + '<div class="muted">' + esc(u.lastLoginIp || "--") + '</div></td>' +
            '<td><div class="rr-adm-acts">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-u-open="' + u.id + '">Open Diagnostics</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-alert="' + u.id + '">Push Alert</button>' +
              (!u.isFounder ? ('<button type="button" class="btn ' + (u.suspended ? "btn-cyan" : "btn-amber") + ' btn-xs" data-u-act="' + (u.suspended ? "unsuspend" : "suspend") + '" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">' + (u.suspended ? "Unsuspend" : "Suspend") + '</button>') : "") +
              (!u.isFounder ? ('<button type="button" class="btn btn-danger btn-xs" data-u-act="delete_user" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">Delete</button>') : "") +
            '</div></td>' +
          '</tr>'
        ).join("") : '<tr><td colspan="5" class="muted">No matching users.</td></tr>') +
        '</tbody></table></div>' +
        renderPagerHtml(d.pagination, "users") +
      '</div>';

    body.querySelector("#rrAdUf").value = usersQuery.filter;
    const runSearch = () => { usersQuery.q = body.querySelector("#rrAdUq").value.trim(); usersQuery.filter = body.querySelector("#rrAdUf").value; usersQuery.page = 1; loadActiveTab(); };
    body.querySelector("#rrAdUSearch").addEventListener("click", runSearch);
    body.querySelector("#rrAdUf").addEventListener("change", runSearch);
    body.querySelector("#rrAdUq").addEventListener("keydown", (e) => { if (e.key === "Enter") runSearch(); });
    body.querySelectorAll('[data-pg="users"]').forEach((b) => b.addEventListener("click", () => { usersQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelectorAll("[data-u-open]").forEach((b) => b.addEventListener("click", () => { selectedUserId = b.getAttribute("data-u-open"); selectedUserSub = "account"; loadActiveTab(); }));
    body.querySelectorAll("[data-u-alert]").forEach((b) => b.addEventListener("click", async () => {
      try { const det = await vApi("/api/_sys/v/users/" + b.getAttribute("data-u-alert")); openSendUserAlertDialog({ userId: det.user.id, username: det.user.username, nodes: det.nodes }); }
      catch (err) { notify(err.message, true); }
    }));
    body.querySelectorAll("[data-u-act]").forEach((b) => b.addEventListener("click", () => {
      const act = b.getAttribute("data-u-act"), id = b.getAttribute("data-u-id"), uname = b.getAttribute("data-u-name");
      if (act === "suspend") {
        return openDialog({ title: "Suspend @" + uname, message: "Logs out user and drops all live nodes/clients.", inputLabel: "Suspension Reason", placeholder: "Policy violation", danger: true, okText: "Suspend", onConfirm: async (reason) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "suspend", reason } }); notify(r.message); loadActiveTab(); } });
      }
      if (act === "delete_user") {
        return openDialog({ title: "Cascade Delete @" + uname + "?", message: "Permanently erases user, nodes, tokens, snapshots & sessions.", inputLabel: "Type exact username: " + uname, placeholder: uname, danger: true, okText: "Delete Forever", onConfirm: async (confirmUsername) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "delete_user", confirmUsername } }); notify(r.message); loadActiveTab(); } });
      }
      openDialog({ title: "Confirm " + act, message: "Proceed with " + act + " on @" + uname + "?", okText: "Confirm", onConfirm: async () => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: act } }); notify(r.message); loadActiveTab(); } });
    }));
  }

  // ---- TAB 2B: 10-TAB PER-USER DIAGNOSTIC WORKSPACE (PHASE 6) ----
  async function renderUserWorkspace(body, userId, signal, guard) {
    const det = await vApi("/api/_sys/v/users/" + encodeURIComponent(userId), { signal });
    if (!guard()) return;
    const u = det.user;
    const nodes = det.nodes || [];
    const wsClients = det.wsClients || [];
    const tokens = det.tokens || [];
    const sessions = det.sessions || [];
    const gh = det.github || {};
    const storage = det.storage || { byoMongo: {}, snapshots: {} };
    const openAlerts = det.openAlerts || [];
    const resolvedAlerts = det.resolvedAlerts || [];
    const errs = det.recentErrors || [];
    const tickets = det.tickets || [];

    const SUBTABS = [
      ["account", "A. Account"],
      ["infra", "B. Infrastructure (" + nodes.length + ")"],
      ["ws", "C. Apps (" + wsClients.length + ")"],
      ["tokens", "D. Tokens (" + tokens.length + ")"],
      ["sessions", "E. Sessions (" + sessions.length + ")"],
      ["github", "F. GitHub (" + ((gh.runs || []).length) + ")"],
      ["alerts", "G. Alerts & Errors (" + (openAlerts.length + errs.length) + ")"],
      ["tickets", "H. Support (" + tickets.length + ")"],
      ["storage", "I. Storage & Backups"]
    ];

    body.innerHTML =
      '<div class="rr-adm-card hi-cyan">' +
        '<div class="rr-adm-card-title">' +
          '<div class="flex items-center gap-6 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrUwBack"><- All Users</button>' +
            '<span>@' + esc(u.username) + '</span>' +
            (u.isFounder ? '<span class="rr-adm-badge purple">FOUNDER</span>' : "") +
            '<span class="rr-adm-badge ' + (u.suspended ? "red" : "green") + '">' + (u.suspended ? "SUSPENDED" : "ACTIVE") + '</span>' +
            '<span class="rr-adm-badge ' + (u.emailVerified ? "green" : "amber") + '">' + (u.emailVerified ? "VERIFIED" : "UNVERIFIED") + '</span>' +
          '</div>' +
          '<div class="rr-adm-acts">' +
            '<a href="/api/_sys/v/users/' + encodeURIComponent(u.id) + '/diagnostic-report" class="btn btn-cyan btn-xs">J. Download Redacted Report</a>' +
            '<button type="button" class="btn btn-cyan btn-xs" id="rrUwPushAlert">Push Alert</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-uw-act="toggle_verified">' + (u.emailVerified ? "Unverify" : "Verify Email") + '</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-uw-act="force_logout">Force Logout</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-uw-act="reset_password">Reset PW</button>' +
            (!u.isFounder ? ('<button type="button" class="btn btn-ghost btn-xs" data-uw-role="' + (u.role === "admin" ? "user" : "admin") + '">' + (u.role === "admin" ? "Remove Support Role" : "Grant Support Admin") + '</button>') : "") +
          '</div>' +
        '</div>' +
        '<div class="mono muted" style="font-size:11px;">User ID: ' + esc(u.id) + ' | Email: ' + esc(u.email) + ' | Logins: ' + u.loginCount + ' | Last IP: ' + esc(u.lastLoginIp || "--") + '</div>' +
      '</div>' +
      '<div class="rr-adm-subtabs">' +
        SUBTABS.map(([id, lbl]) => '<button type="button" class="rr-adm-subtab' + (selectedUserSub === id ? " active" : "") + '" data-uw-sub="' + id + '">' + esc(lbl) + '</button>').join("") +
      '</div>' +
      '<div id="rrUwPane"></div>';

    body.querySelector("#rrUwBack").addEventListener("click", () => { selectedUserId = null; loadActiveTab(); });
    body.querySelector("#rrUwPushAlert").addEventListener("click", () => openSendUserAlertDialog({ userId: u.id, username: u.username, nodes }));
    body.querySelectorAll("[data-uw-sub]").forEach((b) => b.addEventListener("click", () => { selectedUserSub = b.getAttribute("data-uw-sub"); loadActiveTab(); }));
    body.querySelectorAll("[data-uw-role]").forEach((b) => b.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: "set_role", role: b.getAttribute("data-uw-role") } }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); }
    }));
    body.querySelectorAll("[data-uw-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-uw-act");
      b.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
        if (r.tempPassword) openDialog({ title: "Temporary Password (Shown Once)", message: "Share securely with @" + u.username + ":", extraHtml: '<div class="rr-adm-pre" style="font-size:15px;color:#34d399;">' + esc(r.tempPassword) + '</div>' });
        loadActiveTab();
      } catch (e) { notify(e.message, true); b.disabled = false; }
    }));

    const pane = body.querySelector("#rrUwPane");

    if (selectedUserSub === "account") {
      const isum = u.integrationsSummary || {};
      pane.innerHTML =
        '<div class="rr-adm-grid2">' +
          '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab A: Account Overview</div>' +
            '<div class="spec-row"><span class="muted">User ID</span><strong class="mono">' + esc(u.id) + '</strong></div>' +
            '<div class="spec-row"><span class="muted">Username / Email</span><strong class="mono">@' + esc(u.username) + ' | ' + esc(u.email) + '</strong></div>' +
            '<div class="spec-row"><span class="muted">Role / Founder Allowlist</span><strong class="mono">' + esc(u.role.toUpperCase()) + ' | Founder: ' + (u.isFounder ? "YES" : "NO") + '</strong></div>' +
            '<div class="spec-row"><span class="muted">Created / Last Login</span><strong class="mono">' + fmtT(u.createdAt) + ' | ' + fmtT(u.lastLoginAt) + '</strong></div>' +
            '<div class="spec-row"><span class="muted">Support Ticket Stats</span><strong class="mono">' + tickets.length + ' total | ' + tickets.filter((t) => t.status === "open" || t.status === "in_progress").length + ' open</strong></div>' +
          '</div>' +
          '<div class="rr-adm-card"><div class="rr-adm-card-title">Connected Integrations (Redacted)</div>' +
            '<div class="flex gap-6 wrap">' +
              Object.entries(isum).map(([k, v]) => '<span class="rr-adm-badge ' + (v ? "green" : "muted") + '">' + esc(k) + ': ' + (v ? "CONNECTED" : "OFF") + '</span>').join("") +
            '</div>' +
          '</div>' +
        '</div>';
      return;
    }

    if (selectedUserSub === "infra") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab B: Infrastructure (Authoritative 3-State Resolver)</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Node</th><th>Agent / GH / Redis Status</th><th>Telemetry & Source</th><th>Controls</th></tr></thead><tbody>' +
        (nodes.length ? nodes.map((n) => {
          const st = n.status || {};
          const rc = st.runtimeConnectionState || {};
          const ghSt = st.githubWorkflowState;
          const rh = st.redisHealth || {};
          return '<tr>' +
            '<td><strong>' + esc(n.nodeName) + '</strong><div class="mono muted" style="font-size:10.5px;">' + esc(n.nodeId) + ' | ' + esc(n.runtimeType) + ' | v' + esc(rc.agentVersion || "--") + '</div>' + (st.failoverTarget ? ('<div class="mono" style="font-size:10px;color:#c4b5fd;">Failover -> ' + esc(st.failoverTarget) + '</div>') : "") + '</td>' +
            '<td><div class="rr-adm-status-stack">' +
              statusPillHtml("AGENT", rc.state) +
              (ghSt ? statusPillHtml("GH WF", ghSt.state) : "") +
              statusPillHtml("REDIS", rh.state) +
            '</div></td>' +
            '<td class="mono" style="font-size:11px;">Keys: ' + (rh.totalKeys !== null ? rh.totalKeys : "--") + ' | RAM: ' + fmtB(rh.usedMemoryBytes) + ' | WS: ' + n.wsClients + '<div class="muted">HB: ' + fmtAge(st.heartbeatAgeMs) + ' | Src: ' + esc(rh.source || "unavailable") + (rh.lastError ? (' | Err: ' + esc(rh.lastError.slice(0, 48))) : "") + '</div></td>' +
            '<td><div class="rr-adm-acts">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-wb-open="' + esc(n.nodeId) + '" data-wb-name="' + esc(n.nodeName) + '">Workbench</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-nact="ping" data-u-nid="' + esc(n.nodeId) + '">PING</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-nact="bgsave" data-u-nid="' + esc(n.nodeId) + '">BGSAVE</button>' +
              '<button type="button" class="btn btn-amber btn-xs" data-u-nact="resolve_alerts" data-u-nid="' + esc(n.nodeId) + '">Clear Alerts</button>' +
            '</div></td>' +
          '</tr>';
        }).join("") : '<tr><td colspan="4" class="muted">No nodes linked to this account.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-wb-open]").forEach((b) => b.addEventListener("click", () => {
        workbenchNode = { nodeId: b.getAttribute("data-wb-open"), nodeName: b.getAttribute("data-wb-name"), ownerId: u.id, ownerUsername: u.username, db: 0, mode: "cli" };
        loadActiveTab();
      }));
      pane.querySelectorAll("[data-u-nact]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(b.getAttribute("data-u-nid")) + "/action", { method: "POST", body: { action: b.getAttribute("data-u-nact") } }); notify(r.message); loadActiveTab(); }
        catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "ws") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab C: Connected SDK Applications (' + wsClients.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>App / Token</th><th>Node / DB / Role</th><th>Traffic / Ping</th><th>Action</th></tr></thead><tbody>' +
        (wsClients.length ? wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong><div class="mono muted" style="font-size:10.5px;">' + esc(c.tokenName) + (c.tokenPrefix ? (' (' + esc(c.tokenPrefix) + ')') : "") + '</div></td><td class="mono" style="font-size:11px;">' + esc(c.nodeId) + ' / DB ' + c.db + ' | ' + esc(c.role) + '</td><td class="mono" style="font-size:11px;">' + c.reqCount + ' reqs / ' + c.errorCount + ' errs | ' + (c.lastWsPingMs != null ? (c.lastWsPingMs + 'ms') : '--') + (c.lastCmd ? ('<div class="muted">Last: ' + esc(c.lastCmd) + '</div>') : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-uw-kick="' + esc(c.connId) + '">Disconnect</button></td></tr>').join("") : '<tr><td colspan="4" class="muted">No live SDK WebSockets connected.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-kick]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { const r = await vApi("/api/_sys/v/ws-clients/kick", { method: "POST", body: { connId: b.getAttribute("data-uw-kick"), ownerId: u.id } }); notify(r.message); loadActiveTab(); }
        catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "tokens") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab D: Scoped API Tokens (' + tokens.length + ') — Masked Only</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Node / Role / DBs</th><th>Usage</th><th>Actions</th></tr></thead><tbody>' +
        (tokens.length ? tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : '<span class="rr-adm-badge green">ACTIVE</span>') + '</td><td class="mono" style="font-size:11px;">' + esc(t.nodeId) + ' | ' + esc(t.role) + ' | DB ' + esc((t.allowedDbs || [0]).join(",")) + '</td><td class="mono">' + t.usageCount + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-uw-tk="' + (t.paused ? "resume" : "pause") + '" data-uw-tid="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-uw-tk="revoke" data-uw-tid="' + t.id + '">Revoke</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No active API tokens.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-tk]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { const r = await vApi("/api/_sys/v/tokens/" + b.getAttribute("data-uw-tid") + "/action", { method: "POST", body: { action: b.getAttribute("data-uw-tk") } }); notify(r.message); loadActiveTab(); }
        catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "sessions") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab E: Active Browser Sessions (' + sessions.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>IP / Browser</th><th>Created / Last Active / Expiry</th><th>Action</th></tr></thead><tbody>' +
        (sessions.length ? sessions.map((s) => '<tr><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc((s.ua || "").slice(0, 72)) + '</div></td><td class="mono" style="font-size:11px;">Created: ' + fmtT(s.createdAt) + '<div class="muted">Active: ' + fmtT(s.lastActiveAt) + ' | Exp: ' + fmtT(s.expiresAt) + '</div></td><td><button type="button" class="btn btn-danger btn-xs" data-uw-srev="' + s.id + '">Revoke</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No active browser sessions.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-srev]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { const r = await vApi("/api/_sys/v/sessions/" + b.getAttribute("data-uw-srev") + "/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); }
        catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "github") {
      const sy = gh.sync || {};
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab F: GitHub Integration & Canonical Runs <button type="button" class="btn btn-cyan btn-xs" id="rrUwGhRec">Reconcile GitHub Now</button></div>' +
          '<div class="flex gap-8 wrap mb-12">' +
            statusPillHtml("GITHUB", gh.connected ? "connected" : "disconnected") +
            '<span class="rr-adm-badge muted">Repo: ' + esc((gh.repoOwner && gh.repoName) ? (gh.repoOwner + "/" + gh.repoName) : "--") + '</span>' +
            '<span class="rr-adm-badge muted">Last Sync: ' + esc(fmtT(sy.lastSyncAt)) + '</span>' +
            '<span class="rr-adm-badge ' + (sy.rateLimitRemaining !== null && sy.rateLimitRemaining < 50 ? "amber" : "muted") + '">API Rem: ' + (sy.rateLimitRemaining !== null ? sy.rateLimitRemaining : "--") + '</span>' +
          '</div>' +
          (sy.lastSyncError ? ('<div class="alert alert-err mb-10" style="font-size:12px;">Last Sync Error: ' + esc(sy.lastSyncError) + '</div>') : "") +
          '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>WorkflowRunId / GH Run</th><th>Status / Conclusion</th><th>Last Keys</th><th>Started / Ended</th><th>Link</th></tr></thead><tbody>' +
          ((gh.runs || []).length ? gh.runs.map((g) => '<tr><td class="mono" style="font-size:11px;">' + esc(g.workflowRunId || "--") + '<div class="muted">GH #' + esc(g.githubRunId || "--") + '</div></td><td>' + statusPillHtml("STATE", g.status) + (g.conclusion ? (' <span class="rr-adm-badge muted">' + esc(g.conclusion) + '</span>') : "") + (g.errorMessage ? ('<div class="muted" style="font-size:10.5px;">' + esc(g.errorMessage.slice(0, 70)) + '</div>') : "") + '</td><td class="mono">' + g.lastKeysCount + '</td><td class="mono" style="font-size:11px;">' + fmtT(g.startedAt) + '<div class="muted">' + fmtT(g.endedAt) + '</div></td><td>' + (g.runUrl ? ('<a href="' + esc(g.runUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">GitHub</a>') : "--") + '</td></tr>').join("") : '<tr><td colspan="5" class="muted">No GitHub workflow runs recorded.</td></tr>') +
          '</tbody></table></div></div>';
      pane.querySelector("#rrUwGhRec").addEventListener("click", async (e) => {
        const b = e.currentTarget; b.disabled = true;
        try { const r = await vApi("/api/_sys/v/github/reconcile", { method: "POST", body: { userId: u.id } }); notify(r.message); loadActiveTab(); }
        catch (err) { notify(err.message, true); b.disabled = false; }
      });
      return;
    }

    if (selectedUserSub === "alerts") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab G: Open Alerts (' + openAlerts.length + ') & Resolved (' + resolvedAlerts.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Severity / Node</th><th>Alert</th><th>Action</th></tr></thead><tbody>' +
        (openAlerts.length ? openAlerts.map((a) => '<tr><td><span class="rr-adm-badge ' + (a.severity === "critical" ? "red" : a.severity === "warn" ? "amber" : "") + '">' + esc(a.severity) + '</span><div class="mono muted" style="font-size:10.5px;">' + esc(a.nodeId) + '</div></td><td><strong>' + esc(a.title) + '</strong><div class="muted" style="font-size:11.5px;">' + esc(a.message) + '</div></td><td><button type="button" class="btn btn-cyan btn-xs" data-uw-resal="' + a.id + '">Resolve</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No open alerts.</td></tr>') +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent Errors (' + errs.length + ') — Stack Traces Redacted</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Source / HTTP / Code</th><th>Path / Message</th></tr></thead><tbody>' +
        (errs.length ? errs.map((e) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(e.timestamp) + '</td><td class="mono">' + esc(e.source) + ' | ' + e.statusCode + ' | ' + esc(e.code) + '</td><td style="font-size:11.5px;"><span class="mono muted">' + esc(e.path || "") + '</span> ' + esc(e.message) + '</td></tr>').join("") : '<tr><td colspan="3" class="muted">No recent errors.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-resal]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { const r = await vApi("/api/_sys/v/alerts/" + b.getAttribute("data-uw-resal") + "/resolve", { method: "POST" }); notify(r.message); loadActiveTab(); }
        catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "tickets") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab H: User Support Ticket History (' + tickets.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Ticket</th><th>Status / Priority</th><th>Messages / Attachments</th><th>Action</th></tr></thead><tbody>' +
        (tickets.length ? tickets.map((t) => '<tr><td><strong>' + esc(t.subject) + '</strong><div class="mono muted" style="font-size:11px;">' + esc(t.ticketCode) + ' | ' + esc(t.category) + '</div></td><td><span class="rr-adm-badge">' + esc(t.status) + '</span> <span class="rr-adm-badge ' + (t.priority === "urgent" ? "red" : "muted") + '">' + esc(t.priority) + '</span></td><td class="mono">' + t.messageCount + ' msgs | ' + t.attachmentCount + ' files</td><td><button type="button" class="btn btn-cyan btn-xs" data-uw-opentk="' + t.id + '">Open Thread</button></td></tr>').join("") : '<tr><td colspan="4" class="muted">No support tickets submitted by this user.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-opentk]").forEach((b) => b.addEventListener("click", () => {
        selectedTicketId = b.getAttribute("data-uw-opentk");
        selectedUserId = null;
        switchAdminTab("inbox");
      }));
      return;
    }

    // Tab I: Storage & Backups (Redacted metadata only)
    const byo = storage.byoMongo || {};
    const sn = storage.snapshots || {};
    pane.innerHTML =
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab I: BYO MongoDB Storage (URI Redacted)</div>' +
          '<div class="spec-row"><span class="muted">Status</span><strong class="mono">' + (byo.connected ? "LINKED" : "NOT LINKED") + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Masked Cluster Hint</span><strong class="mono">' + esc(byo.hint || "--") + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Verified At</span><strong class="mono">' + fmtT(byo.verifiedAt) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Snapshots / Bridge Routing</span><strong class="mono">Snaps: ' + (byo.useForSnapshots ? "BYO" : "Hub") + ' | Bridge: ' + (byo.useForBridge ? "BYO" : "Hub") + '</strong></div>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Cloud Snapshots Summary</div>' +
          '<div class="spec-row"><span class="muted">Snapshot Count</span><strong class="mono">' + (sn.count || 0) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Total Size / Keys</span><strong class="mono">' + fmtB(sn.totalBytes || 0) + ' | ' + (sn.totalKeys || 0) + ' keys</strong></div>' +
          '<div class="spec-row"><span class="muted">Latest Snapshot</span><strong class="mono">' + (sn.latest ? (esc(sn.latest.nodeId) + " @ " + fmtT(sn.latest.updatedAt)) : "--") + '</strong></div>' +
        '</div>' +
      '</div>';
  }

  // ---- PHASE 7: SAFE NODE REPAIR WORKBENCH ----
  async function renderNodeWorkbench(body, wb) {
    const dbOpts = Array.from({ length: 32 }, (_, i) => '<option value="' + i + '"' + (i === wb.db ? " selected" : "") + '>DB ' + i + '</option>').join("");
    body.innerHTML =
      '<div class="rr-adm-card hi-green">' +
        '<div class="rr-adm-card-title">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrWbBack"><- Back</button>' +
            '<span>Workbench: ' + esc(wb.nodeName) + '</span>' +
            '<span class="rr-adm-badge">' + esc(wb.nodeId) + '</span>' +
            '<span class="rr-adm-badge purple">@' + esc(wb.ownerUsername) + '</span>' +
          '</div>' +
          '<div class="rr-adm-acts">' +
            '<select id="rrWbDb" style="width:92px;padding:4px 8px;font-size:12px;">' + dbOpts + '</select>' +
            '<button type="button" class="btn btn-cyan btn-xs" id="rrWbNotifyUser">Push Solved Alert</button>' +
          '</div>' +
        '</div>' +
        '<div class="rr-adm-subtabs" style="margin-bottom:0;">' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "cli" ? " active" : "") + '" data-wb-m="cli">Policy-Guarded CLI</button>' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "keys" ? " active" : "") + '" data-wb-m="keys">Key Browser & Editor</button>' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "repair" ? " active" : "") + '" data-wb-m="repair">Config & Repair</button>' +
        '</div>' +
      '</div>' +
      '<div id="rrWbPane"></div>';

    body.querySelector("#rrWbBack").addEventListener("click", () => { workbenchNode = null; loadActiveTab(); });
    body.querySelector("#rrWbDb").addEventListener("change", (e) => { wb.db = Number(e.target.value || 0); loadActiveTab(); });
    body.querySelectorAll("[data-wb-m]").forEach((b) => b.addEventListener("click", () => { wb.mode = b.getAttribute("data-wb-m"); loadActiveTab(); }));
    body.querySelector("#rrWbNotifyUser").addEventListener("click", () => openSendUserAlertDialog({
      userId: wb.ownerId, username: wb.ownerUsername, nodes: [{ nodeId: wb.nodeId, nodeName: wb.nodeName }]
    }));

    const pane = body.querySelector("#rrWbPane");
    if (wb.mode === "cli") {
      pane.innerHTML =
        '<div class="rr-adm-card">' +
          '<div class="rr-adm-toolbar">' +
            ["PING", "DBSIZE", "INFO memory", "INFO stats", "SCAN 0 COUNT 25", "SLOWLOG GET 10"].map((c) =>
              '<button type="button" class="btn btn-ghost btn-xs" data-wb-qcmd="' + esc(c) + '">' + esc(c) + '</button>'
            ).join("") +
          '</div>' +
          '<div class="rr-adm-term" id="rrWbTerm">Policy-Guarded CLI active on ' + esc(wb.nodeName) + ' (DB ' + wb.db + '). Safe reads run directly; destructive commands require confirmation; dangerous commands (FLUSHALL/CONFIG/EVAL/KEYS) are blocked server-side.</div>' +
          '<div class="rr-adm-cli-row">' +
            '<input id="rrWbCliIn" class="mono" placeholder="e.g. GET user:1 | SET key val EX 60 | SCAN 0 COUNT 25" style="flex:1;min-width:200px;" />' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrWbCliRun">Run</button>' +
          '</div>' +
        '</div>';

      const term = pane.querySelector("#rrWbTerm");
      const inp = pane.querySelector("#rrWbCliIn");
      const execCmd = async (cmdStr, extraBody) => {
        const clean = String(cmdStr || "").trim();
        if (!clean) return;
        term.textContent += "\n\nDB " + wb.db + "> " + clean + "\n...";
        term.scrollTop = term.scrollHeight;
        try {
          const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/cli", {
            method: "POST",
            body: Object.assign({ db: wb.db, command: clean }, extraBody || {})
          });
          const outTxt = typeof r.result === "object" ? JSON.stringify(r.result, null, 2) : String(r.result ?? "(nil)");
          term.textContent = term.textContent.replace(/\n\.\.\.$/, "") + "\n" + outTxt + "\n-- [" + r.category + "] (" + r.ms + "ms)";
        } catch (err) {
          term.textContent = term.textContent.replace(/\n\.\.\.$/, "") + "\n[POLICY/ERR] " + err.message;
          if (err.data && err.data.requiresConfirmation) {
            openDialog({
              title: "Confirm Destructive Command",
              message: "Execute '" + clean + "' on " + wb.nodeName + " (DB " + wb.db + ", owner @" + wb.ownerUsername + ")?",
              inputLabel: err.data.requiresStepUp ? "Type FLUSHDB to confirm" : "",
              placeholder: err.data.requiresStepUp ? "FLUSHDB" : "",
              danger: true,
              okText: "Execute Command",
              onConfirm: async (phrase) => {
                await execCmd(clean, { confirmDestructive: true, confirmPhrase: phrase });
              }
            });
          } else {
            notify(err.message, true);
          }
        }
        term.scrollTop = term.scrollHeight;
      };
      pane.querySelector("#rrWbCliRun").addEventListener("click", () => { execCmd(inp.value); inp.value = ""; });
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { execCmd(inp.value); inp.value = ""; } });
      pane.querySelectorAll("[data-wb-qcmd]").forEach((b) => b.addEventListener("click", () => execCmd(b.getAttribute("data-wb-qcmd"))));
      return;
    }

    if (wb.mode === "keys") {
      pane.innerHTML =
        '<div class="rr-adm-card">' +
          '<div class="rr-adm-toolbar">' +
            '<input id="rrWbPat" class="mono" value="*" placeholder="SCAN pattern (e.g. user:* or *)" style="flex:1;min-width:180px;" />' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrWbScan">Scan DB ' + wb.db + '</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrWbAddKey">+ Set Key</button>' +
          '</div>' +
          '<div id="rrWbKeysOut" class="muted" style="font-size:12.5px;">Scanning...</div>' +
        '</div>';

      const doScan = async () => {
        const outEl = pane.querySelector("#rrWbKeysOut");
        outEl.innerHTML = '<div class="muted">Scanning via SCAN cursor...</div>';
        try {
          const pat = pane.querySelector("#rrWbPat").value.trim() || "*";
          const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/scan", { method: "POST", body: { db: wb.db, pattern: pat, count: 60 } });
          const items = (r.data && r.data.keys) || (r.data && r.data.items) || [];
          outEl.innerHTML =
            '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Key</th><th>Type / TTL</th><th>Action</th></tr></thead><tbody>' +
            (items.length ? items.map((k) => {
              const kn = typeof k === "string" ? k : k.key;
              const kt = typeof k === "object" ? (k.type || "string") : "--";
              const ttl = typeof k === "object" && k.ttl !== undefined ? (k.ttl < 0 ? "perm" : k.ttl + "s") : "--";
              return '<tr><td class="mono">' + esc(kn) + '</td><td class="mono">' + esc(kt) + ' | ' + esc(ttl) + '</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-wb-edit="' + esc(kn) + '">Inspect / Edit</button><button type="button" class="btn btn-danger btn-xs" data-wb-del="' + esc(kn) + '">Del</button></div></td></tr>';
            }).join("") : '<tr><td colspan="3" class="muted">No keys found matching ' + esc(pat) + '.</td></tr>') +
            '</tbody></table></div>';

          outEl.querySelectorAll("[data-wb-edit]").forEach((b) => b.addEventListener("click", async () => {
            const kName = b.getAttribute("data-wb-edit");
            try {
              const g = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/get", { method: "POST", body: { db: wb.db, key: kName } });
              const d = g.data || {};
              const valStr = typeof d.value === "object" ? JSON.stringify(d.value, null, 2) : String(d.value ?? "");
              openDialog({
                title: "Edit Key: " + kName,
                message: "Target: " + wb.nodeName + " (DB " + wb.db + ", owner @" + wb.ownerUsername + ") | Type: " + (d.type || "string"),
                extraHtml:
                  '<div class="field"><label>TTL Seconds (-1 = permanent)</label><input id="rrKeTtl" type="number" value="' + Number(d.ttl ?? -1) + '" /></div>' +
                  '<div class="field"><label>Current Value (Before)</label><div class="rr-adm-pre" style="max-height:90px;">' + esc(valStr.slice(0, 600)) + '</div></div>' +
                  '<div class="field"><label>New Value (After)</label><textarea id="rrKeVal" rows="6" class="mono">' + esc(valStr) + '</textarea></div>',
                okText: "Confirm & Save Live",
                onConfirm: async (_v, bg) => {
                  const res = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/set", {
                    method: "POST",
                    body: { db: wb.db, key: kName, type: d.type || "string", ttl: Number(bg.querySelector("#rrKeTtl").value), value: bg.querySelector("#rrKeVal").value }
                  });
                  notify(res.message); doScan();
                }
              });
            } catch (e) { notify(e.message, true); }
          }));
          outEl.querySelectorAll("[data-wb-del]").forEach((b) => b.addEventListener("click", () => {
            const kName = b.getAttribute("data-wb-del");
            openDialog({
              title: "Delete Key '" + kName + "'?",
              message: "Permanently deletes this key from DB " + wb.db + " on " + wb.nodeName + " (@" + wb.ownerUsername + ").",
              danger: true, okText: "Delete Key",
              onConfirm: async () => {
                const res = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/delete", { method: "POST", body: { db: wb.db, key: kName } });
                notify(res.message); doScan();
              }
            });
          }));
        } catch (err) {
          outEl.innerHTML = '<div class="alert alert-err">' + esc(err.message) + '</div>';
        }
      };

      pane.querySelector("#rrWbScan").addEventListener("click", doScan);
      pane.querySelector("#rrWbPat").addEventListener("keydown", (e) => { if (e.key === "Enter") doScan(); });
      pane.querySelector("#rrWbAddKey").addEventListener("click", () => {
        openDialog({
          title: "Set Key on " + wb.nodeName + " (DB " + wb.db + ")",
          extraHtml:
            '<div class="field"><label>Key Name</label><input id="rrAkKey" class="mono" placeholder="e.g. config:fix" /></div>' +
            '<div class="rr-adm-grid2"><div class="field"><label>Type</label><select id="rrAkType"><option value="string">string</option><option value="hash">hash (JSON)</option><option value="list">list (JSON)</option><option value="set">set (JSON)</option></select></div><div class="field"><label>TTL sec (-1 = perm)</label><input id="rrAkTtl" type="number" value="-1" /></div></div>' +
            '<div class="field"><label>Value</label><textarea id="rrAkVal" rows="4" class="mono"></textarea></div>',
          okText: "Save Key",
          onConfirm: async (_v, bg) => {
            const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/set", {
              method: "POST",
              body: { db: wb.db, key: bg.querySelector("#rrAkKey").value.trim(), type: bg.querySelector("#rrAkType").value, ttl: Number(bg.querySelector("#rrAkTtl").value), value: bg.querySelector("#rrAkVal").value }
            });
            notify(r.message); doScan();
          }
        });
      });
      doScan();
      return;
    }

    pane.innerHTML =
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Validated Redis Config Override</div>' +
          '<div class="field"><label>Max Memory (e.g. 256mb, 512mb, 1gb)</label><input id="rrRpMem" class="mono" placeholder="512mb" /></div>' +
          '<div class="field"><label>Eviction Policy</label><select id="rrRpPol"><option value="">-- Keep Current --</option><option value="noeviction">noeviction</option><option value="allkeys-lru">allkeys-lru</option><option value="volatile-ttl">volatile-ttl</option><option value="allkeys-lfu">allkeys-lfu</option></select></div>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrRpSaveCfg">Apply Live Config</button>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Controlled Node Repair Actions</div>' +
          '<div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-sm" data-rp-act="ping">Probe Redis PING</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-rp-act="bgsave">Trigger BGSAVE</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-rp-act="slowlog_reset">Clear Slowlog</button>' +
            '<button type="button" class="btn btn-amber btn-sm" data-rp-act="resolve_alerts">Resolve Node Alerts</button>' +
            '<button type="button" class="btn btn-amber btn-sm" data-rp-act="kill_clients">Kill SDK Clients</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-rp-act="disconnect">Force Drop Uplink</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    pane.querySelector("#rrRpSaveCfg").addEventListener("click", async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/action", {
          method: "POST",
          body: { action: "config_set", maxmemory: pane.querySelector("#rrRpMem").value.trim(), policy: pane.querySelector("#rrRpPol").value }
        });
        notify(r.message);
      } catch (err) { notify(err.message, true); }
      finally { btn.disabled = false; }
    });
    pane.querySelectorAll("[data-rp-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-rp-act");
      b.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
      } catch (e) { notify(e.message, true); }
      finally { b.disabled = false; }
    }));
  }

  // ---- TAB 3: GLOBAL FLEET (3-STATE AUTHORITATIVE STATUS) ----
  async function renderNodes(body, signal, guard) {
    const d = await vApi("/api/_sys/v/nodes", { signal });
    if (!guard()) return;
    const onlineCnt = d.nodes.filter((x) => x.status && x.status.runtimeConnectionState && x.status.runtimeConnectionState.state === "connected").length;
    const bdg = document.getElementById("rrAdmBdg_nodes");
    if (bdg) { bdg.textContent = onlineCnt + "/" + d.nodes.length; bdg.className = "rr-adm-badge " + (onlineCnt ? "green" : "amber"); }

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global Fleet (' + onlineCnt + ' Connected / ' + d.nodes.length + ' Total)</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Node / Owner</th><th>Agent / GH / Redis Status</th><th>Redis Telemetry</th><th>Controls</th></tr></thead><tbody>' +
      (d.nodes.length ? d.nodes.map((n) => {
        const st = n.status || {};
        const rc = st.runtimeConnectionState || {};
        const ghSt = st.githubWorkflowState;
        const rh = st.redisHealth || {};
        return '<tr>' +
          '<td><strong>' + esc(n.nodeName) + '</strong> <span class="rr-adm-badge muted">' + esc(n.runtimeType) + '</span> ' + (n.maintenance ? '<span class="rr-adm-badge amber">MAINT</span>' : "") + '<div class="mono muted" style="font-size:10.5px;">' + esc(n.nodeId) + ' | <button type="button" class="btn btn-ghost btn-xs mono" style="padding:1px 5px;" data-n-user="' + esc(n.ownerId) + '">@' + esc(n.ownerUsername) + '</button></div></td>' +
          '<td><div class="rr-adm-status-stack">' +
            statusPillHtml("AGENT", rc.state) +
            (ghSt ? statusPillHtml("GH WF", ghSt.state) : "") +
            statusPillHtml("REDIS", rh.state) +
          '</div></td>' +
          '<td class="mono" style="font-size:11px;">Keys: ' + (rh.totalKeys !== null ? rh.totalKeys : "--") + ' | RAM: ' + fmtB(rh.usedMemoryBytes) + ' | WS: ' + n.wsClients + '<div class="muted">HB: ' + fmtAge(st.heartbeatAgeMs) + ' | Src: ' + esc(rh.source || "unavailable") + (rh.probeLatencyMs != null ? (' | Ping: ' + rh.probeLatencyMs + 'ms') : "") + '</div></td>' +
          '<td><div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-n-wb="1" data-n-id="' + esc(n.nodeId) + '" data-n-name="' + esc(n.nodeName) + '" data-n-oid="' + esc(n.ownerId) + '" data-n-ouser="' + esc(n.ownerUsername) + '">Workbench</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="ping" data-n-id="' + esc(n.nodeId) + '">PING</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="toggle_maintenance" data-n-id="' + esc(n.nodeId) + '">Maint</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="broadcast" data-n-id="' + esc(n.nodeId) + '">Notice</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="kill_clients" data-n-id="' + esc(n.nodeId) + '">Kill WS</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="disconnect" data-n-id="' + esc(n.nodeId) + '">Drop</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-n-act="revoke" data-n-id="' + esc(n.nodeId) + '">Revoke</button>' +
          '</div></td>' +
        '</tr>';
      }).join("") : '<tr><td colspan="4" class="muted">No nodes registered.</td></tr>') +
      '</tbody></table></div></div>';

    body.querySelectorAll("[data-n-user]").forEach((b) => b.addEventListener("click", () => {
      selectedUserId = b.getAttribute("data-n-user"); selectedUserSub = "infra"; switchAdminTab("users");
    }));
    body.querySelectorAll("[data-n-wb]").forEach((b) => b.addEventListener("click", () => {
      workbenchNode = { nodeId: b.getAttribute("data-n-id"), nodeName: b.getAttribute("data-n-name"), ownerId: b.getAttribute("data-n-oid"), ownerUsername: b.getAttribute("data-n-ouser"), db: 0, mode: "cli" };
      loadActiveTab();
    }));
    body.querySelectorAll("[data-n-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-n-act"), nid = b.getAttribute("data-n-id");
      if (act === "broadcast") {
        return openDialog({ title: "Broadcast Notice to SDK Clients", message: "Send real-time hub_notice to live apps on " + nid, inputLabel: "Notice Message", okText: "Send", onConfirm: async (message) => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "broadcast", message } }); notify(r.message); } });
      }
      if (act === "revoke") {
        return openDialog({ title: "Permanently Revoke Node?", message: "Revokes " + nid + " and drops all live clients.", inputLabel: "Type exact nodeId: " + nid, placeholder: nid, danger: true, okText: "Revoke Node", onConfirm: async (confirmPhrase) => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "revoke", confirmPhrase } }); notify(r.message); loadActiveTab(); } });
      }
      const orig = b.textContent; b.disabled = true; b.textContent = "...";
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: act } });
        notify(r.message); loadActiveTab({ silent: true });
      } catch (e) { notify(e.message, true); loadActiveTab({ silent: true }); }
      finally { b.disabled = false; b.textContent = orig; }
    }));
  }

  // ---- TAB 4: LIVE SESSIONS & WS ----
  async function renderConnections(body, signal, guard) {
    const qs = connFilterUserId ? ("?userId=" + encodeURIComponent(connFilterUserId)) : "";
    const d = await vApi("/api/_sys/v/connections" + qs, { signal });
    if (!guard()) return;
    const userOpts = '<option value="">All Users (Global)</option>' +
      (d.usersList || []).map((u) => '<option value="' + esc(u.id) + '"' + (u.id === connFilterUserId ? " selected" : "") + '>@' + esc(u.username) + ' (' + esc(u.role) + ')</option>').join("");

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-toolbar" style="margin-bottom:0;">' +
        '<span class="mono muted" style="font-size:11.5px;">FILTER BY USER:</span>' +
        '<select id="rrConnUserSel" style="width:230px;">' + userOpts + '</select>' +
        (connFilterUserId ? '<button type="button" class="btn btn-cyan btn-xs" id="rrConnOpenUw">Open User Diagnostics</button>' : "") +
      '</div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Live SDK WebSocket Apps (' + d.wsClients.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>App / Token</th><th>Owner</th><th>Node / DB</th><th>IP / Reqs / Last Cmd</th><th>Action</th></tr></thead><tbody>' +
      (d.wsClients.length ? d.wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong><div class="muted mono" style="font-size:10.5px;">' + esc(c.tokenName) + (c.tokenPrefix ? (' | ' + esc(c.tokenPrefix)) : "") + ' | ' + esc(c.role) + '</div></td><td><button type="button" class="btn btn-ghost btn-xs mono" data-c-user="' + esc(c.ownerId) + '">@' + esc(c.ownerUsername) + '</button></td><td class="mono" style="font-size:11px;">' + esc(c.nodeId) + ' / DB ' + c.db + '</td><td class="mono" style="font-size:11px;">' + esc(c.ip) + ' | ' + c.reqCount + ' reqs / ' + c.errorCount + ' err' + (c.lastCmd ? ('<div class="muted">Last: ' + esc(c.lastCmd) + '</div>') : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-kick="1" data-oid="' + esc(c.ownerId) + '" data-cid="' + esc(c.connId) + '">Kick</button></td></tr>').join("") : '<tr><td colspan="5" class="muted">No live SDK WebSockets connected.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Browser Sessions (' + d.sessions.length + ') <button type="button" class="btn btn-danger btn-xs" id="rrAdRevNonAdm">Revoke Non-Admin Sessions</button></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>IP / Device</th><th>Last Active</th><th>Action</th></tr></thead><tbody>' +
      d.sessions.map((s) => '<tr><td><strong>@' + esc(s.username) + '</strong> ' + (s.current ? '<span class="rr-adm-badge green">YOU</span>' : "") + '</td><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc(s.ua.slice(0, 64)) + '</div></td><td class="mono" style="font-size:11px;">' + fmtT(s.lastActiveAt) + '</td><td>' + (s.current ? "--" : ('<button type="button" class="btn btn-danger btn-xs" data-srev="' + s.id + '">Revoke</button>')) + '</td></tr>').join("") +
      '</tbody></table></div></div>';

    body.querySelector("#rrConnUserSel").addEventListener("change", (e) => { connFilterUserId = e.target.value; loadActiveTab(); });
    const uwBtn = body.querySelector("#rrConnOpenUw");
    if (uwBtn) uwBtn.addEventListener("click", () => { selectedUserId = connFilterUserId; selectedUserSub = "ws"; switchAdminTab("users"); });
    body.querySelectorAll("[data-c-user]").forEach((b) => b.addEventListener("click", () => { selectedUserId = b.getAttribute("data-c-user"); selectedUserSub = "ws"; switchAdminTab("users"); }));
    body.querySelectorAll("[data-kick]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { const r = await vApi("/api/_sys/v/ws-clients/kick", { method: "POST", body: { ownerId: b.getAttribute("data-oid"), connId: b.getAttribute("data-cid") } }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); b.disabled = false; }
    }));
    body.querySelectorAll("[data-srev]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { const r = await vApi("/api/_sys/v/sessions/" + b.getAttribute("data-srev") + "/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); b.disabled = false; }
    }));
    body.querySelector("#rrAdRevNonAdm").addEventListener("click", () => openDialog({ title: "Logout All Non-Admin Users?", message: "Forces every non-admin user to sign in again.", danger: true, okText: "Revoke All", onConfirm: async () => { const r = await vApi("/api/_sys/v/sessions/all_non_admin/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); } }));
  }

  // ---- TAB 5: TOKENS & IP FIREWALL (SEARCHABLE + PAGINATED) ----
  async function renderTokensAndSecurity(body, signal, guard) {
    const qs = "?q=" + encodeURIComponent(tokensQuery.q) + "&page=" + tokensQuery.page + "&limit=25";
    const [tRes, sRes] = await Promise.all([vApi("/api/_sys/v/tokens" + qs, { signal }), vApi("/api/_sys/v/security", { signal })]);
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global IP Banlist (Your IP: ' + esc(sRes.yourIp) + ') <button type="button" class="btn btn-ghost btn-xs" id="rrAdClrLim">Clear ' + sRes.rateBucketsCount + ' Rate Buckets</button></div>' +
        '<div class="rr-adm-toolbar"><input id="rrAdBanIp" placeholder="IPv4 / IPv6 to ban" style="width:190px;" /><input id="rrAdBanRsn" placeholder="Reason" style="flex:1;min-width:160px;" /><button type="button" class="btn btn-danger btn-sm" id="rrAdBanBtn">Ban IP</button></div>' +
        (sRes.bannedIps.length ? sRes.bannedIps.map((x) => '<div class="spec-row"><span class="mono"><strong>' + esc(x.ip) + '</strong> | ' + esc(x.reason) + '</span><button type="button" class="btn btn-ghost btn-xs" data-unban="' + esc(x.ip) + '">Unban</button></div>').join("") : '<div class="muted" style="font-size:12px;">No globally banned IPs.</div>') +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global API Tokens (' + tRes.pagination.total + ')</div>' +
        '<div class="rr-adm-toolbar"><input id="rrTokQ" value="' + esc(tokensQuery.q) + '" placeholder="Search token prefix, name, nodeId..." style="flex:1;min-width:180px;" /><button type="button" class="btn btn-cyan btn-sm" id="rrTokGo">Search</button></div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Owner / Node</th><th>Scope / Uses</th><th>Action</th></tr></thead><tbody>' +
        (tRes.tokens.length ? tRes.tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : "") + '</td><td class="mono">@' + esc(t.ownerUsername) + ' | ' + esc(t.nodeId) + '</td><td class="mono">' + esc(t.role) + ' | DBs ' + esc(t.allowedDbs.join(",")) + ' | ' + t.usageCount + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-tk-act="' + (t.paused ? "resume" : "pause") + '" data-tk-id="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-tk-act="revoke" data-tk-id="' + t.id + '">Revoke</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No matching tokens.</td></tr>') +
        '</tbody></table></div>' +
        renderPagerHtml(tRes.pagination, "tokens") +
      '</div>';

    const runTokSearch = () => { tokensQuery.q = body.querySelector("#rrTokQ").value.trim(); tokensQuery.page = 1; loadActiveTab(); };
    body.querySelector("#rrTokGo").addEventListener("click", runTokSearch);
    body.querySelector("#rrTokQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runTokSearch(); });
    body.querySelectorAll('[data-pg="tokens"]').forEach((b) => b.addEventListener("click", () => { tokensQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelector("#rrAdBanBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/security/ip-ban", { method: "POST", body: { ip: body.querySelector("#rrAdBanIp").value.trim(), reason: body.querySelector("#rrAdBanRsn").value.trim() } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrAdClrLim").addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/security/clear-limits", { method: "POST" }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } });
    body.querySelectorAll("[data-unban]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/security/ip-ban?ip=" + encodeURIComponent(b.getAttribute("data-unban")), { method: "DELETE" }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tk-act]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/tokens/" + b.getAttribute("data-tk-id") + "/action", { method: "POST", body: { action: b.getAttribute("data-tk-act") } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 6: BRIDGES, GITHUB RUNS (CANONICAL SCHEMA) & DLQ ----
  async function renderOps(body, signal, guard) {
    const d = await vApi("/api/_sys/v/ops", { signal });
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Snapshots, GitHub Sync & Ops Maintenance <div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" id="rrOpsGhRec">Reconcile GitHub</button><button type="button" class="btn btn-amber btn-xs" data-op="prune_snapshots">Prune Orphaned</button><button type="button" class="btn btn-danger btn-xs" data-op="purge_dlq">Purge DLQ (' + d.dlqs.length + ')</button></div></div>' +
        '<div class="mono" style="font-size:12.5px;">Total Snapshots: <strong>' + d.snapshotsSummary.count + '</strong> | Keys: <strong>' + d.snapshotsSummary.totalKeys + '</strong> | Storage: <strong>' + fmtB(d.snapshotsSummary.totalBytes) + '</strong></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Bridge States (' + d.bridges.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Logical Node</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
        (d.bridges.length ? d.bridges.map((b) => '<tr><td class="mono">' + esc(b.logicalNodeId) + '</td><td>' + statusPillHtml("BRIDGE", b.status) + '</td><td><button type="button" class="btn btn-danger btn-xs" data-deact="' + esc(b.logicalNodeId) + '">Abort</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No bridge states.</td></tr>') +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent GitHub Runs (' + d.ghRuns.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>WorkflowRunId / GH ID</th><th>Status / Conclusion</th><th>Last Keys</th></tr></thead><tbody>' +
        (d.ghRuns.length ? d.ghRuns.map((g) => '<tr><td class="mono" style="font-size:11px;">' + esc(g.workflowRunId || "--") + '<div class="muted">' + (g.runUrl ? ('<a href="' + esc(g.runUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">GH #' + esc(g.githubRunId || "link") + '</a>') : ('GH #' + esc(g.githubRunId || "--"))) + '</div></td><td>' + statusPillHtml("GH", g.status) + (g.conclusion ? (' <span class="rr-adm-badge muted">' + esc(g.conclusion) + '</span>') : "") + '</td><td class="mono">' + Number(g.lastKeysCount || 0) + '</td></tr>').join("") : '<tr><td colspan="3" class="muted">No GitHub runs.</td></tr>') +
        '</tbody></table></div></div>' +
      '</div>';

    body.querySelector("#rrOpsGhRec").addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { const r = await vApi("/api/_sys/v/github/reconcile", { method: "POST", body: {} }); notify(r.message); loadActiveTab(); }
      catch (err) { notify(err.message, true); b.disabled = false; }
    });
    body.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: b.getAttribute("data-op") } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-deact]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: "deactivate_bridge", logicalNodeId: b.getAttribute("data-deact") } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 7A: SUPPORT INBOX & SPONSOR TIPS (PHASE 5) ----
  async function renderInbox(body, signal, guard) {
    const qs = "?status=" + encodeURIComponent(ticketsQuery.status) + "&priority=" + encodeURIComponent(ticketsQuery.priority) + (ticketsQuery.unread ? "&unread=1" : "") + "&q=" + encodeURIComponent(ticketsQuery.q) + "&page=" + ticketsQuery.page + "&limit=20";
    const [tk, tp] = await Promise.all([vApi("/api/_sys/v/tickets" + qs, { signal }), vApi("/api/_sys/v/tips", { signal })]);
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card">' +
        '<div class="rr-adm-card-title">Support Ticket Inbox (' + tk.pagination.total + ')</div>' +
        '<div class="rr-adm-toolbar">' +
          '<input id="rrTkQ" value="' + esc(ticketsQuery.q) + '" placeholder="Search ticket code, username, email, subject..." style="flex:1;min-width:180px;" />' +
          '<select id="rrTkSt" style="width:130px;"><option value="all">All Status</option><option value="open">Open</option><option value="in_progress">In Progress</option><option value="replied">Replied</option><option value="resolved">Resolved</option><option value="closed">Closed</option></select>' +
          '<select id="rrTkPr" style="width:120px;"><option value="all">All Priority</option><option value="urgent">Urgent</option><option value="high">High</option><option value="normal">Normal</option><option value="low">Low</option></select>' +
          '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="rrTkUnr"' + (ticketsQuery.unread ? " checked" : "") + ' /> Unread</label>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrTkGo">Filter</button>' +
        '</div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Ticket / Subject</th><th>User</th><th>Status / Priority</th><th>Activity</th><th>Actions</th></tr></thead><tbody>' +
        (tk.tickets.length ? tk.tickets.map((t) =>
          '<tr>' +
            '<td><strong>' + esc(t.subject) + '</strong> ' + (t.unreadByAdmin ? '<span class="rr-adm-badge red">UNREAD</span>' : "") + '<div class="muted mono" style="font-size:11px;">' + esc(t.ticketCode) + ' | ' + esc(t.category) + ' | ' + t.messageCount + ' msgs | ' + t.attachmentCount + ' files</div></td>' +
            '<td><button type="button" class="btn btn-ghost btn-xs mono" data-tk-user="' + esc(t.ownerId) + '">@' + esc(t.username) + '</button><div class="muted mono" style="font-size:10.5px;">' + esc(t.email) + '</div></td>' +
            '<td><span class="rr-adm-badge">' + esc(t.status) + '</span> <span class="rr-adm-badge ' + (t.priority === "urgent" ? "red" : t.priority === "high" ? "amber" : "muted") + '">' + esc(t.priority) + '</span></td>' +
            '<td class="mono" style="font-size:11px;">' + fmtT(t.lastActivityAt) + '</td>' +
            '<td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-tk-open="' + t.id + '">Open Thread</button><button type="button" class="btn btn-danger btn-xs" data-tk-del="' + t.id + '">Del</button></div></td>' +
          '</tr>'
        ).join("") : '<tr><td colspan="5" class="muted">No tickets matching filters.</td></tr>') +
        '</tbody></table></div>' +
        renderPagerHtml(tk.pagination, "tickets") +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Sponsor Tips & UPI Verification (' + tp.tips.length + ') <a href="/api/admin/sponsor/tips/export.csv" class="btn btn-ghost btn-xs">Export CSV</a></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Supporter</th><th>Amount / UTR</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tp.tips.length ? tp.tips.map((x) => '<tr><td><strong>' + esc(x.supporterName || x.username || "Anon") + '</strong><div class="muted" style="font-size:11px;">' + esc(x.note || "") + '</div></td><td class="mono">' + esc(x.currency) + ' ' + x.amount + '<div class="muted">UTR: ' + esc(x.utr || "--") + '</div></td><td><span class="rr-adm-badge ' + (x.status === "verified" ? "green" : x.status === "rejected" ? "red" : "amber") + '">' + esc(x.status) + '</span></td><td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-tip-st="verified" data-tip-id="' + x.id + '">Verify</button><button type="button" class="btn btn-amber btn-xs" data-tip-st="rejected" data-tip-id="' + x.id + '">Reject</button><button type="button" class="btn btn-danger btn-xs" data-tip-del="' + x.id + '">Del</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No sponsor tips yet.</td></tr>') +
      '</tbody></table></div></div>';

    body.querySelector("#rrTkSt").value = ticketsQuery.status;
    body.querySelector("#rrTkPr").value = ticketsQuery.priority;
    const runTkF = () => {
      ticketsQuery.q = body.querySelector("#rrTkQ").value.trim();
      ticketsQuery.status = body.querySelector("#rrTkSt").value;
      ticketsQuery.priority = body.querySelector("#rrTkPr").value;
      ticketsQuery.unread = body.querySelector("#rrTkUnr").checked;
      ticketsQuery.page = 1;
      loadActiveTab();
    };
    body.querySelector("#rrTkGo").addEventListener("click", runTkF);
    body.querySelector("#rrTkSt").addEventListener("change", runTkF);
    body.querySelector("#rrTkPr").addEventListener("change", runTkF);
    body.querySelector("#rrTkUnr").addEventListener("change", runTkF);
    body.querySelector("#rrTkQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runTkF(); });
    body.querySelectorAll('[data-pg="tickets"]').forEach((b) => b.addEventListener("click", () => { ticketsQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelectorAll("[data-tk-open]").forEach((b) => b.addEventListener("click", () => { selectedTicketId = b.getAttribute("data-tk-open"); loadActiveTab(); }));
    body.querySelectorAll("[data-tk-user]").forEach((b) => b.addEventListener("click", () => { selectedUserId = b.getAttribute("data-tk-user"); selectedUserSub = "account"; switchAdminTab("users"); }));
    body.querySelectorAll("[data-tk-del]").forEach((b) => b.addEventListener("click", () => openDialog({ title: "Delete Support Ticket?", message: "Permanently deletes this ticket and its attachments.", danger: true, okText: "Delete", onConfirm: async () => { await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-del"), { method: "DELETE" }); notify("Ticket deleted"); loadActiveTab(); } })));
    body.querySelectorAll("[data-tip-st]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-id") + "/status", { method: "POST", body: { status: b.getAttribute("data-tip-st") } }); notify("Tip updated"); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tip-del]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-del"), { method: "DELETE" }); notify("Tip deleted"); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 7B: FULL CANONICAL SUPPORT TICKET CONVERSATION & ATTACHMENTS ----
  async function renderTicketDetail(body, ticketId, signal, guard) {
    const r = await vApi("/api/_sys/v/tickets/" + encodeURIComponent(ticketId), { signal });
    if (!guard()) return;
    const t = r.ticket;
    const msgs = t.messages || [];
    const atts = t.attachments || [];

    body.innerHTML =
      '<div class="rr-adm-card hi-cyan">' +
        '<div class="rr-adm-card-title">' +
          '<div class="flex items-center gap-6 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrTdBack"><- Inbox</button>' +
            '<span>' + esc(t.ticketCode) + ': ' + esc(t.subject) + '</span>' +
            '<span class="rr-adm-badge">' + esc(t.status) + '</span>' +
            '<span class="rr-adm-badge ' + (t.priority === "urgent" ? "red" : "amber") + '">' + esc(t.priority) + '</span>' +
          '</div>' +
          '<div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-xs" id="rrTdOpenUser">Open @' + esc(t.username) + ' Diagnostics -></button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-td-st="in_progress">In Progress</button>' +
            '<button type="button" class="btn btn-cyan btn-xs" data-td-st="resolved">Resolve</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-td-st="open">Reopen</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-td-st="closed">Close</button>' +
          '</div>' +
        '</div>' +
        '<div class="mono muted" style="font-size:11px;">User: @' + esc(t.username) + ' (' + esc(t.email || "--") + ') | Category: ' + esc(t.category) + ' | Created: ' + fmtT(t.createdAt) + '</div>' +
      '</div>' +

      '<div class="rr-adm-card">' +
        '<div class="rr-adm-card-title">Original Issue & Diagnostic Context</div>' +
        '<div style="font-size:13px;line-height:1.55;white-space:pre-wrap;margin-bottom:10px;">' + esc(t.message) + '</div>' +
        (atts.length ? ('<div class="flex gap-8 wrap mb-10">' + atts.map((a) => '<a href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">' + esc(a.filename) + ' (' + fmtB(a.sizeBytes) + ')</a>').join("") + '</div>') : "") +
        (t.context && Object.keys(t.context).length ? ('<div class="rr-adm-pre" style="max-height:120px;">' + esc(JSON.stringify(t.context, null, 2)) + '</div>') : "") +
      '</div>' +

      '<div class="rr-adm-card">' +
        '<div class="rr-adm-card-title">Chronological Conversation (' + msgs.length + ' messages)</div>' +
        (msgs.length ? msgs.map((m) =>
          '<div class="rr-adm-msg' + (m.senderRole === "admin" ? " is-admin" : "") + '">' +
            '<div class="rr-adm-msg-head"><strong>' + (m.senderRole === "admin" ? "[ADMIN] @" : "@") + esc(m.senderName) + '</strong><span class="muted">' + esc((m.deliveryChannels || ["hub"]).join("+")) + ' | ' + fmtT(m.createdAt) + '</span></div>' +
            '<div style="font-size:12.5px;line-height:1.5;white-space:pre-wrap;">' + esc(m.text) + '</div>' +
          '</div>'
        ).join("") : '<div class="muted" style="font-size:12px;">No replies yet.</div>') +
      '</div>' +

      '<form id="rrTdRepForm" class="rr-adm-card">' +
        '<div class="rr-adm-card-title">Reply to @' + esc(t.username) + ' (Persists in User Support Conversation)</div>' +
        '<div class="field"><textarea id="rrTdRepTxt" rows="4" placeholder="Write your response or resolution details..." required></textarea></div>' +
        '<div class="rr-adm-toolbar">' +
          '<select id="rrTdNextSt" style="width:155px;"><option value="replied">Status: Replied</option><option value="in_progress">Status: In Progress</option><option value="resolved">Status: Resolved</option><option value="closed">Status: Closed</option></select>' +
          '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="rrTdTg" checked /> Telegram</label>' +
          '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="rrTdEm" checked /> Email</label>' +
          '<button type="submit" class="btn btn-cyan btn-sm" id="rrTdSendBtn">Send Reply</button>' +
        '</div>' +
      '</form>';

    body.querySelector("#rrTdBack").addEventListener("click", () => { selectedTicketId = null; loadActiveTab(); });
    body.querySelector("#rrTdOpenUser").addEventListener("click", () => { selectedTicketId = null; selectedUserId = t.ownerId; selectedUserSub = "infra"; switchAdminTab("users"); });
    body.querySelectorAll("[data-td-st]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { const res = await vApi("/api/_sys/v/tickets/" + encodeURIComponent(t.id) + "/status", { method: "POST", body: { status: b.getAttribute("data-td-st") } }); notify(res.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); b.disabled = false; }
    }));
    body.querySelector("#rrTdRepForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = body.querySelector("#rrTdSendBtn"); btn.disabled = true; btn.textContent = "Sending...";
      try {
        const res = await vApi("/api/_sys/v/tickets/" + encodeURIComponent(t.id) + "/reply", {
          method: "POST",
          body: {
            text: body.querySelector("#rrTdRepTxt").value.trim(),
            nextStatus: body.querySelector("#rrTdNextSt").value,
            sendTelegram: body.querySelector("#rrTdTg").checked,
            sendEmail: body.querySelector("#rrTdEm").checked
          }
        });
        notify(res.message); loadActiveTab();
      } catch (err) { notify(err.message, true); btn.disabled = false; btn.textContent = "Send Reply"; }
    });
  }

  // ---- TAB 8: AUDIT, ERRORS & ALERTS (SEARCHABLE + PAGINATED) ----
  async function renderLogs(body, signal, guard) {
    const qs = "?kind=" + encodeURIComponent(logsQuery.kind) + "&category=" + encodeURIComponent(logsQuery.category) + "&q=" + encodeURIComponent(logsQuery.q) + "&page=" + logsQuery.page + "&limit=35";
    const d = await vApi("/api/_sys/v/logs" + qs, { signal });
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title"><div class="flex gap-6 wrap"><button type="button" class="btn btn-xs ' + (logsQuery.kind === "audit" ? "btn-cyan" : "btn-ghost") + '" data-lk="audit">Audit Logs</button><button type="button" class="btn btn-xs ' + (logsQuery.kind === "errors" ? "btn-cyan" : "btn-ghost") + '" data-lk="errors">Error Tracker</button><button type="button" class="btn btn-xs ' + (logsQuery.kind === "alerts" ? "btn-cyan" : "btn-ghost") + '" data-lk="alerts">Platform Alerts</button></div>' +
        (logsQuery.kind === "errors" ? '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrAdResErr">Mark All Resolved</button><button type="button" class="btn btn-danger btn-xs" id="rrAdPrgErr">Purge Errors</button></div>' : "") +
      '</div>' +
      '<div class="rr-adm-toolbar">' +
        '<input id="rrLgQ" value="' + esc(logsQuery.q) + '" placeholder="Search actor, action, IP, path, message..." style="flex:1;min-width:180px;" />' +
        (logsQuery.kind === "audit" ? '<select id="rrLgCat" style="width:130px;"><option value="ALL">All Categories</option><option value="AUTH">AUTH</option><option value="SESSION">SESSION</option><option value="PASSWORD">PASSWORD</option><option value="TOKEN">TOKEN</option><option value="DEVICE">DEVICE</option><option value="DB">DB</option><option value="CLI">CLI</option><option value="CONFIG">CONFIG</option><option value="BACKUP">BACKUP</option><option value="SYSTEM">SYSTEM</option></select>' : "") +
        '<button type="button" class="btn btn-cyan btn-sm" id="rrLgGo">Filter</button>' +
      '</div>' +
      '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Tag / Actor</th><th>Details</th>' + (logsQuery.kind === "alerts" ? '<th>Action</th>' : "") + '</tr></thead><tbody>' +
      (d.items.length ? d.items.map((it) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(it.timestamp || it.createdAt) + '</td><td class="mono"><span class="rr-adm-badge ' + (it.level === "error" || it.statusCode >= 500 || it.severity === "critical" ? "red" : it.level === "warn" || it.severity === "warn" ? "amber" : "") + '">' + esc(it.category || it.source || it.severity) + '</span><div>' + esc(it.actor || (it.ownerUsername ? ("@" + it.ownerUsername) : "") || it.nodeId || "") + '</div></td><td style="font-size:12px;">' + (it.title ? ('<strong>' + esc(it.title) + '</strong>: ') : "") + esc(it.message) + (it.ip ? (' <span class="muted mono">[' + esc(it.ip) + ']</span>') : "") + '</td>' + (logsQuery.kind === "alerts" ? ('<td>' + (it.resolved ? '<span class="rr-adm-badge green">RESOLVED</span>' : ('<button type="button" class="btn btn-cyan btn-xs" data-lg-resal="' + it.id + '">Resolve</button>')) + '</td>') : "") + '</tr>').join("") : '<tr><td colspan="4" class="muted">No records found.</td></tr>') +
      '</tbody></table></div>' +
      renderPagerHtml(d.pagination, "logs") +
      '</div>';

    const catSel = body.querySelector("#rrLgCat");
    if (catSel) catSel.value = logsQuery.category;
    const runLgF = () => {
      logsQuery.q = body.querySelector("#rrLgQ").value.trim();
      if (catSel) logsQuery.category = catSel.value;
      logsQuery.page = 1;
      loadActiveTab();
    };
    body.querySelector("#rrLgGo").addEventListener("click", runLgF);
    if (catSel) catSel.addEventListener("change", runLgF);
    body.querySelector("#rrLgQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runLgF(); });
    body.querySelectorAll("[data-lk]").forEach((b) => b.addEventListener("click", () => { logsQuery.kind = b.getAttribute("data-lk"); logsQuery.page = 1; loadActiveTab(); }));
    body.querySelectorAll('[data-pg="logs"]').forEach((b) => b.addEventListener("click", () => { logsQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelectorAll("[data-lg-resal]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/alerts/" + b.getAttribute("data-lg-resal") + "/resolve", { method: "POST" }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    const rBtn = body.querySelector("#rrAdResErr"); if (rBtn) rBtn.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: false } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } });
    const pBtn = body.querySelector("#rrAdPrgErr"); if (pBtn) pBtn.addEventListener("click", () => openDialog({ title: "Purge All Error Logs?", message: "Deletes all ErrorLog entries from MongoDB.", danger: true, okText: "Purge", onConfirm: async () => { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: true } }); notify(r.message); loadActiveTab(); } }));
  }

  // ---- TAB 9: PLATFORM BROADCAST & POLICY ----
  async function renderPlatform(body, signal, guard) {
    const d = await vApi("/api/_sys/v/platform", { signal });
    if (!guard()) return;
    const s = d.settings, a = s.announcement || {};
    body.innerHTML =
      '<form id="rrAdPlatForm" class="rr-adm-card"><div class="rr-adm-card-title">Global Platform Announcement & Quotas</div>' +
        '<div class="rr-adm-grid2">' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlAnnOn"' + (a.active ? " checked" : "") + ' /> Show Global Console Announcement Banner</label>' +
            '<div class="field"><label>Banner Level</label><select id="rrPlAnnLvl"><option value="info">Info (Cyan)</option><option value="success">Success (Green)</option><option value="warn">Warning (Amber)</option><option value="critical">Critical (Red)</option></select></div>' +
            '<div class="field"><label>Announcement Message</label><textarea id="rrPlAnnMsg" rows="3">' + esc(a.message || "") + '</textarea></div>' +
            '<div class="field"><label>Optional CTA Link</label><input id="rrPlAnnLink" value="' + esc(a.link || "") + '" placeholder="https://..." /></div>' +
          '</div>' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;color:#fca5a5;"><input type="checkbox" id="rrPlMaint"' + (s.maintenanceMode ? " checked" : "") + ' /> Global Maintenance Mode (503 for non-founders)</label>' +
            '<div class="field"><label>Maintenance Notice</label><input id="rrPlMaintMsg" value="' + esc(s.maintenanceMessage || "") + '" /></div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlNoSignup"' + (s.signupsDisabled ? " checked" : "") + ' /> Pause New Account Signups</label>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlReqEmail"' + (s.requireEmailVerification ? " checked" : "") + ' /> Require Email Verification</label>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;color:#7dd3fc;"><input type="checkbox" id="rrPlReqByo"' + (s.requireByoMongoForSnapshots ? " checked" : "") + ' /> Require User BYO MongoDB for Cloud Snapshots</label>' +
            '<div class="rr-adm-grid2">' +
              '<div class="field"><label>Hub Snapshot Cap (MB)</label><input id="rrPlHubCap" type="number" step="0.5" min="0.5" max="16" value="' + (s.hubSnapshotCapMb || 2) + '" /></div>' +
              '<div class="field"><label>Max Nodes / Tokens per User</label><div class="flex gap-6"><input id="rrPlMaxN" type="number" min="1" max="500" value="' + (s.maxNodesPerUser || 20) + '" /><input id="rrPlMaxT" type="number" min="1" max="1000" value="' + (s.maxTokensPerUser || 60) + '" /></div></div>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<button type="submit" class="btn btn-cyan btn-sm mt-10" id="rrPlSaveBtn">Save & Apply Globally</button>' +
      '</form>';
    body.querySelector("#rrPlAnnLvl").value = a.level || "info";
    body.querySelector("#rrAdPlatForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = body.querySelector("#rrPlSaveBtn"); btn.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/platform", {
          method: "POST",
          body: {
            announcement: { active: body.querySelector("#rrPlAnnOn").checked, level: body.querySelector("#rrPlAnnLvl").value, message: body.querySelector("#rrPlAnnMsg").value.trim(), link: body.querySelector("#rrPlAnnLink").value.trim() },
            maintenanceMode: body.querySelector("#rrPlMaint").checked,
            maintenanceMessage: body.querySelector("#rrPlMaintMsg").value.trim(),
            signupsDisabled: body.querySelector("#rrPlNoSignup").checked,
            requireEmailVerification: body.querySelector("#rrPlReqEmail").checked,
            requireByoMongoForSnapshots: body.querySelector("#rrPlReqByo").checked,
            hubSnapshotCapMb: Number(body.querySelector("#rrPlHubCap").value || 2),
            maxNodesPerUser: Number(body.querySelector("#rrPlMaxN").value || 20),
            maxTokensPerUser: Number(body.querySelector("#rrPlMaxT").value || 60)
          }
        });
        notify(r.message);
      } catch (err) { notify(err.message, true); }
      finally { btn.disabled = false; }
    });
  }

  // ---- TAB 10: VAULT SECURITY, INDIVIDUAL SESSION REVOKE & DB ----
  async function renderVaultConfig(body, signal, guard) {
    const d = await vApi("/api/_sys/v/vault-config", { signal });
    if (!guard()) return;
    body.innerHTML =
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Vault Security Controls</div>' +
          '<label class="flex items-center gap-8 mb-12" style="cursor:pointer;"><input type="checkbox" id="rrVc2fa"' + (d.require2fa ? " checked" : "") + (d.productionMfaEnforced ? " disabled" : "") + ' /> Require 6-Digit 2FA OTP on Every Unlock' + (d.productionMfaEnforced ? ' <span class="rr-adm-badge green">PROD ENFORCED</span>' : "") + '</label>' +
          (d.envLocked ? '<div class="alert alert-info">Master Vault Passphrase is locked via <code>ADMIN_VAULT_SECRET</code> environment variable.</div>' : (
            '<div class="field"><label>Current Account Password</label><input id="rrVcCurPw" type="password" /></div>' +
            '<div class="field"><label>New Master Vault Passphrase (min 12 chars)</label><input id="rrVcNewSec" type="password" /></div>' +
            '<button type="button" class="btn btn-amber btn-sm" id="rrVcRotBtn">Rotate Vault Passphrase</button>'
          )) +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">MongoDB Collections <button type="button" class="btn btn-cyan btn-xs" id="rrVcCleanBtn">Run Cleanup</button></div>' +
          d.collections.map((c) => '<div class="spec-row"><span>' + esc(c.name) + '</span><strong class="mono">' + c.count + '</strong></div>').join("") +
        '</div>' +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Elevated Admin Vault Sessions (' + d.vaultSessions.length + ')</div>' +
        d.vaultSessions.map((s) => '<div class="spec-row"><span class="mono">@' + esc(s.username) + ' | ' + esc(s.ip) + ' ' + (s.current ? '<span class="rr-adm-badge green">CURRENT</span>' : "") + '</span><div class="flex items-center gap-8"><span class="muted mono">Exp ' + fmtT(s.expiresAt) + '</span>' + (s.current ? "" : ('<button type="button" class="btn btn-danger btn-xs" data-vs-rev="' + s.id + '">Revoke</button>')) + '</div></div>').join("") +
      '</div>';

    const chk2fa = body.querySelector("#rrVc2fa");
    if (chk2fa && !chk2fa.disabled) chk2fa.addEventListener("change", async (e) => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "toggle_2fa", require2fa: e.target.checked } }); notify(r.message); }
      catch (err) { notify(err.message, true); loadActiveTab(); }
    });
    const rotBtn = body.querySelector("#rrVcRotBtn");
    if (rotBtn) rotBtn.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "rotate_passphrase", currentPassword: body.querySelector("#rrVcCurPw").value, newVaultSecret: body.querySelector("#rrVcNewSec").value } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrVcCleanBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "db_cleanup" } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); }
    });
    body.querySelectorAll("[data-vs-rev]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { const r = await vApi("/api/_sys/v/vault-sessions/" + b.getAttribute("data-vs-rev") + "/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); b.disabled = false; }
    }));
  }

  window.__rrMountVaultPanel = function (boot) {
    csrfNonce = String((boot && boot.csrfNonce) || "");
    expiresAtMs = boot && boot.expiresAt ? new Date(boot.expiresAt).getTime() : (Date.now() + 30 * 60 * 1000);
    selectedUserId = null;
    selectedTicketId = null;
    workbenchNode = null;
    renderShell();
    loadActiveTab();
  };
})();
