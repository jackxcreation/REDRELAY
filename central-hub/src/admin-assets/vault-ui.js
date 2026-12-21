(function () {
  "use strict";
  let csrfNonce = "";
  let expiresAtMs = 0;
  let activeTab = "overview";
  let timerId = null;
  let ovCache = null;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  const fmtB = (b) => { const n = Number(b || 0); if (n < 1024) return n + " B"; if (n < 1048576) return (n / 1024).toFixed(1) + " KB"; if (n < 1073741824) return (n / 1048576).toFixed(2) + " MB"; return (n / 1073741824).toFixed(2) + " GB"; };
  const fmtT = (d) => d ? new Date(d).toLocaleString() : "--";
  const notify = (msg, err) => { if (typeof window.toast === "function") window.toast(msg, Boolean(err)); };

  async function vApi(url, opts) {
    const o = opts || {};
    const headers = { "X-Requested-With": "RedRelayUI", "X-Admin-Nonce": csrfNonce };
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(url, { method: o.method || "GET", credentials: "same-origin", headers, body: o.body !== undefined ? JSON.stringify(o.body) : undefined });
    if (res.status === 404) {
      closeOverlay();
      notify("Admin Vault session expired and auto-locked.", true);
      throw new Error("Vault locked");
    }
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function openDialog(opts) {
    const old = document.getElementById("rrAdmDialog");
    if (old) old.remove();
    const bg = document.createElement("div");
    bg.id = "rrAdmDialog"; bg.className = "rr-adm-dialog-bg";
    bg.innerHTML =
      '<div class="rr-adm-dialog">' +
        '<div class="flex justify-between items-center mb-10"><h3 style="margin:0;font-size:16px;">' + esc(opts.title || "Confirm") + '</h3><button type="button" class="btn btn-ghost btn-xs" id="rrAdDlgX">X</button></div>' +
        '<p class="muted" style="font-size:13px;margin-bottom:12px;">' + esc(opts.message || "") + '</p>' +
        (opts.inputLabel ? ('<div class="field"><label>' + esc(opts.inputLabel) + '</label><input id="rrAdDlgIn" type="' + esc(opts.inputType || "text") + '" placeholder="' + esc(opts.placeholder || "") + '" /></div>') : "") +
        (opts.extraHtml || "") +
        '<div class="flex justify-end gap-8 mt-12">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrAdDlgCancel">Cancel</button>' +
          (opts.onConfirm ? ('<button type="button" class="btn ' + (opts.danger ? "btn-danger" : "btn-cyan") + ' btn-sm" id="rrAdDlgOk">' + esc(opts.okText || "Confirm") + '</button>') : "") +
        '</div>' +
      '</div>';
    document.body.appendChild(bg);
    const close = () => bg.remove();
    bg.addEventListener("click", (e) => { if (e.target === bg) close(); });
    bg.querySelector("#rrAdDlgX").addEventListener("click", close);
    bg.querySelector("#rrAdDlgCancel").addEventListener("click", close);
    const okBtn = bg.querySelector("#rrAdDlgOk");
    if (okBtn && opts.onConfirm) {
      okBtn.addEventListener("click", async () => {
        const val = bg.querySelector("#rrAdDlgIn") ? bg.querySelector("#rrAdDlgIn").value : "";
        okBtn.disabled = true;
        try { await opts.onConfirm(val, bg); close(); }
        catch (err) { notify(err.message, true); okBtn.disabled = false; }
      });
    }
  }

  const TABS = [
    ["overview", "1. Executive Overview"],
    ["users", "2. Users & Accounts"],
    ["nodes", "3. Global Fleet & Nodes"],
    ["connections", "4. Live Sessions & WS"],
    ["tokens", "5. Tokens & IP Firewall"],
    ["ops", "6. Bridges, GH & DLQ"],
    ["inbox", "7. Support & Sponsor"],
    ["logs", "8. Audit, Errors & Alerts"],
    ["platform", "9. Broadcast & Policy"],
    ["vault", "10. Vault Security & DB"]
  ];

  function closeOverlay() {
    if (timerId) { clearInterval(timerId); timerId = null; }
    const el = document.getElementById("rrAdmOverlay");
    if (el) el.remove();
    const dlg = document.getElementById("rrAdmDialog");
    if (dlg) dlg.remove();
  }

  function renderShell() {
    closeOverlay();
    const root = document.createElement("div");
    root.id = "rrAdmOverlay";
    root.innerHTML =
      '<aside class="rr-adm-rail">' +
        '<div class="rr-adm-brand"><div class="rr-adm-brand-title">REDRELAY VAULT</div><div class="rr-adm-brand-sub">STEALTH SUPER ADMIN</div></div>' +
        TABS.map(([id, label]) => '<button type="button" class="rr-adm-nav-btn' + (id === activeTab ? " active" : "") + '" data-adm-tab="' + id + '"><span>' + esc(label) + '</span><span class="rr-adm-badge" id="rrAdmBdg_' + id + '"></span></button>').join("") +
      '</aside>' +
      '<section class="rr-adm-main">' +
        '<div class="rr-adm-top">' +
          '<div><strong id="rrAdmTitle" style="font-size:16px;">Executive Overview</strong> <span class="rr-adm-badge green" id="rrAdmTimer">VAULT ARMED</span></div>' +
          '<div class="flex gap-8 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmRefBtn">Refresh</button>' +
            '<button type="button" class="btn btn-amber btn-xs" id="rrAdmLockBtn">Lock Vault</button>' +
            '<button type="button" class="btn btn-danger btn-xs" id="rrAdmPanicBtn">Panic Lock All</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmHideBtn">Hide Panel</button>' +
          '</div>' +
        '</div>' +
        '<div class="rr-adm-body" id="rrAdmBody"><div class="muted">Loading encrypted telemetry...</div></div>' +
      '</section>';
    document.body.appendChild(root);

    root.addEventListener("click", async (e) => {
      const tb = e.target.closest("[data-adm-tab]");
      if (tb) { switchAdminTab(tb.getAttribute("data-adm-tab")); return; }
    });
    root.querySelector("#rrAdmRefBtn").addEventListener("click", () => loadActiveTab());
    root.querySelector("#rrAdmHideBtn").addEventListener("click", closeOverlay);
    root.querySelector("#rrAdmLockBtn").addEventListener("click", async () => {
      await vApi("/api/_sys/v/lock", { method: "POST" }).catch(() => {});
      csrfNonce = ""; closeOverlay(); notify("Admin Vault locked.");
    });
    root.querySelector("#rrAdmPanicBtn").addEventListener("click", () => {
      openDialog({
        title: "Panic Lock All Admin Sessions?",
        message: "Immediately invalidates EVERY elevated Admin Vault session across all browsers and devices.",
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

  async function loadActiveTab() {
    const body = document.getElementById("rrAdmBody");
    if (!body) return;
    body.innerHTML = '<div class="muted">Loading...</div>';
    try {
      if (activeTab === "overview") return await renderOverview(body);
      if (activeTab === "users") return await renderUsers(body);
      if (activeTab === "nodes") return await renderNodes(body);
      if (activeTab === "connections") return await renderConnections(body);
      if (activeTab === "tokens") return await renderTokensAndSecurity(body);
      if (activeTab === "ops") return await renderOps(body);
      if (activeTab === "inbox") return await renderInbox(body);
      if (activeTab === "logs") return await renderLogs(body);
      if (activeTab === "platform") return await renderPlatform(body);
      if (activeTab === "vault") return await renderVaultConfig(body);
    } catch (err) {
      body.innerHTML = '<div class="alert alert-err">' + esc(err.message) + '</div>';
    }
  }

  // ---- TAB 1: OVERVIEW ----
  async function renderOverview(body) {
    const d = await vApi("/api/_sys/v/overview");
    ovCache = d;
    if (d.vault && d.vault.expiresAt) expiresAtMs = new Date(d.vault.expiresAt).getTime();
    const setB = (id, v, cls) => { const el = document.getElementById("rrAdmBdg_" + id); if (el) { el.textContent = v || ""; el.className = "rr-adm-badge " + (cls || ""); } };
    setB("users", d.kpis.users.total);
    setB("nodes", d.kpis.nodes.online + "/" + d.kpis.nodes.total, d.kpis.nodes.online ? "green" : "amber");
    setB("connections", d.kpis.sessions.wsClientsLive + " ws");
    setB("inbox", d.kpis.support.open + d.kpis.sponsor.pending || "", (d.kpis.support.open + d.kpis.sponsor.pending) ? "red" : "");
    setB("logs", d.kpis.health.unresolvedErrors || "", d.kpis.health.unresolvedErrors ? "red" : "");

    const quotaPct = d.dbStats ? Math.min(100, Math.round(((d.dbStats.storageSize + d.dbStats.indexSize) / d.dbStats.quotaBytes) * 100)) : 0;
    body.innerHTML =
      '<div class="rr-adm-kpis">' +
        '<div class="rr-adm-kpi"><span>Total Users</span><strong>' + d.kpis.users.total + '</strong><small>+' + d.kpis.users.new24h + ' (24h) · ' + d.kpis.users.suspended + ' banned · ' + d.kpis.users.admins + ' admin</small></div>' +
        '<div class="rr-adm-kpi"><span>Fleet Nodes</span><strong>' + d.kpis.nodes.online + ' / ' + d.kpis.nodes.total + '</strong><small>Termux ' + d.kpis.nodes.byRuntime.termux + ' · PC ' + d.kpis.nodes.byRuntime.pc + ' · Render ' + d.kpis.nodes.byRuntime.render + ' · GH ' + d.kpis.nodes.byRuntime.github + '</small></div>' +
        '<div class="rr-adm-kpi"><span>Live Traffic</span><strong>' + d.kpis.sessions.wsClientsLive + ' SDK WS</strong><small>' + d.kpis.sessions.browserActive + ' browser sessions · ' + d.kpis.tokens.total + ' tokens</small></div>' +
        '<div class="rr-adm-kpi"><span>Health & Inbox</span><strong>' + d.kpis.health.errors24h + ' Err (24h)</strong><small>Tickets ' + d.kpis.support.open + ' · Tips ' + d.kpis.sponsor.pending + ' (INR ' + d.kpis.sponsor.verifiedInr + ')</small></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Hub Engine & Primary Lease <span class="rr-adm-badge ' + (d.runtime.lease.valid ? "green" : "red") + '">' + (d.runtime.lease.valid ? "PRIMARY EPOCH " + d.runtime.lease.leaseEpoch : "STANDBY") + '</span></div>' +
          '<div class="spec-row"><span class="muted">Node / Platform</span><strong class="mono">' + esc(d.runtime.nodeVersion + " · " + d.runtime.platform) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Memory RSS / Heap</span><strong class="mono">' + fmtB(d.runtime.rssBytes) + " / " + fmtB(d.runtime.heapUsedBytes) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Uptime / Rate Buckets</span><strong class="mono">' + Math.floor(d.runtime.uptimeSec / 60) + "m · " + d.runtime.rateBuckets + ' buckets</strong></div>' +
          '<div class="spec-row"><span class="muted">HotCache RAM / Hits</span><strong class="mono">' + fmtB(d.runtime.hotCache.bytes) + " · " + (d.runtime.hotCache.stats.hits || 0) + ' hits</strong></div>' +
          '<div class="spec-row"><span class="muted">MongoDB Atlas Usage</span><strong class="mono">' + (d.dbStats ? (fmtB(d.dbStats.storageSize + d.dbStats.indexSize) + " / 512 MB (" + quotaPct + "%)") : "--") + '</strong></div>' +
          '<div class="rr-adm-bar"><i style="width:' + quotaPct + '%"></i></div>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Redacted Environment Health & Quick Ops</div>' +
          '<div class="flex gap-6 wrap mb-12">' + Object.entries(d.envHealth).map(([k, ok]) => '<span class="rr-adm-badge ' + (ok ? "green" : "amber") + '">' + esc(k) + ": " + (ok ? "SET" : "OFF") + '</span>').join("") + '</div>' +
          '<div class="flex gap-8 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ov-act="flush_hotcache">Flush HotCache</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="clear_limits">Clear Rate Limits</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="invalidate_auth_cache">Invalidate Auth Cache</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-ov-act="test_bridges">Test Telegram/Email Bridge</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-ov-act="run_atlas_guard">Run Atlas Auto-Guard</button>' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ov-act="send_digest">Send Morning Digest</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmExpHealth">Export Health JSON</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    body.querySelectorAll("[data-ov-act]").forEach((btn) => btn.addEventListener("click", async () => {
      const act = btn.getAttribute("data-ov-act");
      try {
        const r = act === "clear_limits" ? await vApi("/api/_sys/v/security/clear-limits", { method: "POST" })
          : act === "test_bridges" ? await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "test_bridges" } })
          : act === "run_atlas_guard" ? await vApi("/api/_sys/v/guard/run", { method: "POST", body: { aggressive: false } })
          : act === "send_digest" ? await vApi("/api/_sys/v/digest/send", { method: "POST" })
          : await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: act } });
        notify(r.message || "Done!"); loadActiveTab();
      } catch (e) { notify(e.message, true); }
    }));
    const expBtn = body.querySelector("#rrAdmExpHealth");
    if (expBtn) expBtn.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(ovCache, null, 2)], { type: "application/json" });
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "redrelay-platform-health-" + Date.now() + ".json"; a.click();
    });
  }

  // ---- TAB 2: USERS ----
  async function renderUsers(body, qStr, flt) {
    const q = qStr || ""; const filter = flt || "all";
    const d = await vApi("/api/_sys/v/users?q=" + encodeURIComponent(q) + "&filter=" + encodeURIComponent(filter));
    body.innerHTML =
      '<div class="rr-adm-card">' +
        '<div class="flex gap-8 wrap mb-12">' +
          '<input id="rrAdUq" value="' + esc(q) + '" placeholder="Search username, email, IP..." style="flex:1;min-width:200px;" />' +
          '<select id="rrAdUf" style="width:150px;"><option value="all">All Users</option><option value="admin">Admins</option><option value="suspended">Suspended</option><option value="verified">Email Verified</option></select>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrAdUSearch">Search</button>' +
        '</div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>Status / Role</th><th>Resources</th><th>Last Login</th><th>Actions</th></tr></thead><tbody>' +
        d.users.map((u) =>
          '<tr>' +
            '<td><strong>@' + esc(u.username) + '</strong><div class="muted mono" style="font-size:11px;">' + esc(u.email) + '</div></td>' +
            '<td><span class="rr-adm-badge ' + (u.suspended ? "red" : "green") + '">' + (u.suspended ? "SUSPENDED" : "ACTIVE") + '</span> <span class="rr-adm-badge ' + (u.role === "admin" ? "amber" : "") + '">' + esc(u.role.toUpperCase()) + '</span> ' + (u.emailVerified ? '<span class="rr-adm-badge green">VERIFIED</span>' : "") + '</td>' +
            '<td class="mono">Nodes: ' + u.nodesCount + ' · Toks: ' + u.tokensCount + ' · Sess: ' + u.activeSessions + '</td>' +
            '<td class="mono" style="font-size:11px;">' + fmtT(u.lastLoginAt) + '<div class="muted">' + esc(u.lastLoginIp || "--") + '</div></td>' +
            '<td><div class="flex gap-4 wrap">' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-insp="' + u.id + '">Inspect</button>' +
              '<button type="button" class="btn ' + (u.suspended ? "btn-cyan" : "btn-amber") + ' btn-xs" data-u-act="' + (u.suspended ? "unsuspend" : "suspend") + '" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">' + (u.suspended ? "Unsuspend" : "Suspend") + '</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-act="force_logout" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">Logout</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-act="reset_password" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">Reset PW</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-role="' + (u.role === "admin" ? "user" : "admin") + '" data-u-id="' + u.id + '">' + (u.role === "admin" ? "Demote" : "Make Admin") + '</button>' +
              '<button type="button" class="btn btn-danger btn-xs" data-u-act="delete_user" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">Delete</button>' +
            '</div></td>' +
          '</tr>'
        ).join("") +
        '</tbody></table></div>' +
      '</div>';
    body.querySelector("#rrAdUf").value = filter;
    const runS = () => renderUsers(body, body.querySelector("#rrAdUq").value.trim(), body.querySelector("#rrAdUf").value);
    body.querySelector("#rrAdUSearch").addEventListener("click", runS);
    body.querySelector("#rrAdUq").addEventListener("keydown", (e) => { if (e.key === "Enter") runS(); });
    body.querySelectorAll("[data-u-insp]").forEach((b) => b.addEventListener("click", async () => {
      const det = await vApi("/api/_sys/v/users/" + b.getAttribute("data-u-insp"));
      const byo = det.byoMongo || { connected: false, hint: "" };
      const errs = det.recentErrors || [];
      const dbgHtml = '<div class="flex gap-6 wrap mb-10"><span class="rr-adm-badge green">READ-ONLY SUPPORT MODE</span><span class="rr-adm-badge ' + (byo.connected ? "green" : "amber") + '">BYO Mongo: ' + (byo.connected ? "LINKED" : "NONE") + '</span><span class="rr-adm-badge ' + (errs.length ? "red" : "green") + '">Errors: ' + errs.length + '</span><span class="rr-adm-badge">Tickets: ' + ((det.tickets || []).length) + '</span></div><div class="rr-adm-pre" style="max-height:280px;">' + esc(JSON.stringify({ byoMongo: byo, nodes: det.nodes, recentErrors: errs.slice(0, 8), openAlerts: det.openAlerts || [], tickets: det.tickets || [], tokens: det.tokens, sessions: det.sessions }, null, 2)) + '</div>';
      openDialog({ title: "Read-Only Support Inspector: @" + det.user.username, message: det.user.email + " · Logins: " + det.user.loginCount + " · Last IP: " + (det.user.lastLoginIp || "--"), extraHtml: dbgHtml });
    }));
    body.querySelectorAll("[data-u-role]").forEach((b) => b.addEventListener("click", async () => {
      const r = await vApi("/api/_sys/v/users/" + b.getAttribute("data-u-id") + "/action", { method: "POST", body: { action: "set_role", role: b.getAttribute("data-u-role") } });
      notify(r.message); runS();
    }));
    body.querySelectorAll("[data-u-act]").forEach((b) => b.addEventListener("click", () => {
      const act = b.getAttribute("data-u-act"), id = b.getAttribute("data-u-id"), uname = b.getAttribute("data-u-name");
      if (act === "suspend") {
        return openDialog({ title: "Suspend @" + uname, message: "Immediately logs out user and disconnects all nodes/clients.", inputLabel: "Suspension Reason", placeholder: "Abuse / Policy violation", danger: true, okText: "Suspend User", onConfirm: async (reason) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "suspend", reason } }); notify(r.message); runS(); } });
      }
      if (act === "delete_user") {
        return openDialog({ title: "Cascade Delete @" + uname + "?", message: "Permanently deletes user, nodes, tokens, snapshots & sessions.", inputLabel: "Type exact username: " + uname, placeholder: uname, danger: true, okText: "Delete Forever", onConfirm: async (confirmUsername) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "delete_user", confirmUsername } }); notify(r.message); runS(); } });
      }
      openDialog({ title: "Confirm " + act + " for @" + uname, message: "Proceed with " + act + "?", danger: act === "reset_password", okText: "Proceed", onConfirm: async () => {
        const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
        if (r.tempPassword) openDialog({ title: "Temporary Password (Shown Once)", message: "Share securely with @" + uname + ":", extraHtml: '<div class="rr-adm-pre" style="font-size:15px;color:#34d399;">' + esc(r.tempPassword) + '</div>' });
        runS();
      } });
    }));
  }

  // ---- TAB 3: NODES ----
  async function renderNodes(body) {
    const d = await vApi("/api/_sys/v/nodes");
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global Fleet (' + d.nodes.length + ' Nodes)</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Node</th><th>Owner</th><th>Runtime / Status</th><th>Live Redis</th><th>Controls</th></tr></thead><tbody>' +
      d.nodes.map((n) =>
        '<tr>' +
          '<td><strong>' + esc(n.nodeName) + '</strong><div class="mono muted" style="font-size:11px;">' + esc(n.nodeId) + '</div></td>' +
          '<td class="mono">@' + esc(n.ownerUsername) + '</td>' +
          '<td><span class="rr-adm-badge ' + (n.online ? "green" : "red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + '</span> <span class="rr-adm-badge">' + esc(n.runtimeType) + '</span> ' + (n.maintenance ? '<span class="rr-adm-badge amber">MAINT</span>' : "") + '</td>' +
          '<td class="mono" style="font-size:11px;">Keys: ' + n.totalKeys + ' · RAM: ' + fmtB(n.usedMemBytes) + ' · WS: ' + n.wsClients + '</td>' +
          '<td><div class="flex gap-4 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-n-act="ping" data-n-id="' + esc(n.nodeId) + '">PING</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="toggle_maintenance" data-n-id="' + esc(n.nodeId) + '">Maint</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="broadcast" data-n-id="' + esc(n.nodeId) + '">Notice</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="kill_clients" data-n-id="' + esc(n.nodeId) + '">Kill WS</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="disconnect" data-n-id="' + esc(n.nodeId) + '">Drop</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-n-act="revoke" data-n-id="' + esc(n.nodeId) + '">Revoke</button>' +
          '</div></td>' +
        '</tr>'
      ).join("") +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-n-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-n-act"), nid = b.getAttribute("data-n-id");
      if (act === "broadcast") {
        return openDialog({ title: "Broadcast Notice to SDK Clients", message: "Send real-time hub_notice frame to live apps on " + nid, inputLabel: "Notice Message", okText: "Send", onConfirm: async (message) => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "broadcast", message } }); notify(r.message); } });
      }
      if (act === "revoke") {
        return openDialog({ title: "Permanently Revoke Node?", message: "Revokes " + nid + " and drops all live clients.", danger: true, okText: "Revoke Node", onConfirm: async () => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "revoke" } }); notify(r.message); renderNodes(body); } });
      }
      try { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: act } }); notify(r.message); if (act !== "ping") renderNodes(body); } catch (e) { notify(e.message, true); }
    }));
  }

  // ---- TAB 4: CONNECTIONS ----
  async function renderConnections(body) {
    const d = await vApi("/api/_sys/v/connections");
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Live SDK WebSocket Apps (' + d.wsClients.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>App / Token</th><th>Node / DB</th><th>IP / Reqs</th><th>Action</th></tr></thead><tbody>' +
      (d.wsClients.length ? d.wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong> <span class="muted mono">' + esc(c.tokenName) + '</span></td><td class="mono">' + esc(c.nodeId) + ' / DB ' + c.db + '</td><td class="mono">' + esc(c.ip) + ' · ' + c.reqCount + ' reqs</td><td><button type="button" class="btn btn-danger btn-xs" data-kick="1" data-nid="' + esc(c.nodeId) + '" data-oid="' + esc(c.ownerId) + '" data-cid="' + esc(c.clientId) + '">Kick</button></td></tr>').join("") : '<tr><td colspan="4" class="muted">No live SDK WebSockets connected.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Browser Sessions (' + d.sessions.length + ') <button type="button" class="btn btn-danger btn-xs" id="rrAdRevNonAdm">Revoke All Non-Admin Sessions</button></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>IP / Device</th><th>Last Active</th><th>Action</th></tr></thead><tbody>' +
      d.sessions.map((s) => '<tr><td><strong>@' + esc(s.username) + '</strong> ' + (s.current ? '<span class="rr-adm-badge green">YOU</span>' : "") + '</td><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc(s.ua.slice(0, 64)) + '</div></td><td class="mono" style="font-size:11px;">' + fmtT(s.lastActiveAt) + '</td><td>' + (s.current ? "--" : ('<button type="button" class="btn btn-danger btn-xs" data-srev="' + s.id + '">Revoke</button>')) + '</td></tr>').join("") +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-kick]").forEach((b) => b.addEventListener("click", async () => {
      const r = await vApi("/api/_sys/v/ws-clients/kick", { method: "POST", body: { nodeId: b.getAttribute("data-nid"), ownerId: b.getAttribute("data-oid"), clientId: b.getAttribute("data-cid") } });
      notify(r.message); renderConnections(body);
    }));
    body.querySelectorAll("[data-srev]").forEach((b) => b.addEventListener("click", async () => {
      const r = await vApi("/api/_sys/v/sessions/" + b.getAttribute("data-srev") + "/revoke", { method: "POST" });
      notify(r.message); renderConnections(body);
    }));
    body.querySelector("#rrAdRevNonAdm").addEventListener("click", () => openDialog({ title: "Logout All Non-Admin Users?", message: "Forces every non-admin user to sign in again.", danger: true, okText: "Revoke All", onConfirm: async () => { const r = await vApi("/api/_sys/v/sessions/all_non_admin/revoke", { method: "POST" }); notify(r.message); renderConnections(body); } }));
  }

  // ---- TAB 5: TOKENS & IP FIREWALL ----
  async function renderTokensAndSecurity(body) {
    const [tRes, sRes] = await Promise.all([vApi("/api/_sys/v/tokens"), vApi("/api/_sys/v/security")]);
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global IP Banlist (Your IP: ' + esc(sRes.yourIp) + ') <button type="button" class="btn btn-ghost btn-xs" id="rrAdClrLim">Clear ' + sRes.rateBucketsCount + ' Rate Buckets</button></div>' +
        '<div class="flex gap-8 wrap mb-12"><input id="rrAdBanIp" placeholder="IPv4 / IPv6 to ban" style="width:200px;" /><input id="rrAdBanRsn" placeholder="Reason" style="flex:1;min-width:160px;" /><button type="button" class="btn btn-danger btn-sm" id="rrAdBanBtn">Ban IP</button></div>' +
        (sRes.bannedIps.length ? sRes.bannedIps.map((x) => '<div class="spec-row"><span class="mono"><strong>' + esc(x.ip) + '</strong> · ' + esc(x.reason) + '</span><button type="button" class="btn btn-ghost btn-xs" data-unban="' + esc(x.ip) + '">Unban</button></div>').join("") : '<div class="muted" style="font-size:12px;">No globally banned IPs.</div>') +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global API Tokens (' + tRes.tokens.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Owner / Node</th><th>Scope / Uses</th><th>Action</th></tr></thead><tbody>' +
      tRes.tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : "") + '</td><td class="mono">@' + esc(t.ownerUsername) + ' · ' + esc(t.nodeId) + '</td><td class="mono">' + esc(t.role) + ' · DBs ' + esc(t.allowedDbs.join(",")) + ' · ' + t.usageCount + ' ops</td><td><div class="flex gap-4"><button type="button" class="btn btn-ghost btn-xs" data-tk-act="' + (t.paused ? "resume" : "pause") + '" data-tk-id="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-tk-act="revoke" data-tk-id="' + t.id + '">Revoke</button></div></td></tr>').join("") +
      '</tbody></table></div></div>';
    body.querySelector("#rrAdBanBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/security/ip-ban", { method: "POST", body: { ip: body.querySelector("#rrAdBanIp").value.trim(), reason: body.querySelector("#rrAdBanRsn").value.trim() } }); notify(r.message); renderTokensAndSecurity(body); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrAdClrLim").addEventListener("click", async () => { const r = await vApi("/api/_sys/v/security/clear-limits", { method: "POST" }); notify(r.message); renderTokensAndSecurity(body); });
    body.querySelectorAll("[data-unban]").forEach((b) => b.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/security/ip-ban?ip=" + encodeURIComponent(b.getAttribute("data-unban")), { method: "DELETE" }); notify(r.message); renderTokensAndSecurity(body); }));
    body.querySelectorAll("[data-tk-act]").forEach((b) => b.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/tokens/" + b.getAttribute("data-tk-id") + "/action", { method: "POST", body: { action: b.getAttribute("data-tk-act") } }); notify(r.message); renderTokensAndSecurity(body); }));
  }

  // ---- TAB 6: BRIDGES, GITHUB & DLQ ----
  async function renderOps(body) {
    const d = await vApi("/api/_sys/v/ops");
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Snapshots & Ops Maintenance <div class="flex gap-6"><button type="button" class="btn btn-amber btn-xs" data-op="prune_snapshots">Prune Orphaned Snapshots</button><button type="button" class="btn btn-danger btn-xs" data-op="purge_dlq">Purge DLQ (' + d.dlqs.length + ')</button></div></div>' +
        '<div class="mono" style="font-size:12.5px;">Total Snapshots: <strong>' + d.snapshotsSummary.count + '</strong> · Keys: <strong>' + d.snapshotsSummary.totalKeys + '</strong> · Storage: <strong>' + fmtB(d.snapshotsSummary.totalBytes) + '</strong></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Bridge States (' + d.bridges.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Logical Node</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
        (d.bridges.length ? d.bridges.map((b) => '<tr><td class="mono">' + esc(b.logicalNodeId) + '</td><td><span class="rr-adm-badge">' + esc(b.status) + '</span></td><td><button type="button" class="btn btn-danger btn-xs" data-deact="' + esc(b.logicalNodeId) + '">Abort</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No bridge states.</td></tr>') +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent GitHub Runs (' + d.ghRuns.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Workflow</th><th>Status</th><th>Keys</th></tr></thead><tbody>' +
        (d.ghRuns.length ? d.ghRuns.map((g) => '<tr><td class="mono">' + esc(g.workflowId || g.githubRunId || "--") + '</td><td><span class="rr-adm-badge">' + esc(g.status) + '</span></td><td class="mono">' + Number(g.keysCount || 0) + '</td></tr>').join("") : '<tr><td colspan="3" class="muted">No GitHub runs.</td></tr>') +
        '</tbody></table></div></div>' +
      '</div>';
    body.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: b.getAttribute("data-op") } }); notify(r.message); renderOps(body); }));
    body.querySelectorAll("[data-deact]").forEach((b) => b.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: "deactivate_bridge", logicalNodeId: b.getAttribute("data-deact") } }); notify(r.message); renderOps(body); }));
  }

  // ---- TAB 7: SUPPORT & SPONSOR ----
  async function renderInbox(body) {
    const [tk, tp] = await Promise.all([vApi("/api/_sys/v/tickets"), vApi("/api/_sys/v/tips")]);
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Support Tickets (' + tk.tickets.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Ticket</th><th>User</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tk.tickets.length ? tk.tickets.map((t) => '<tr><td><strong>' + esc(t.subject) + '</strong><div class="muted mono" style="font-size:11px;">' + esc(t.ticketCode) + ' · ' + esc(t.category) + '</div></td><td class="mono">@' + esc(t.username) + '</td><td><span class="rr-adm-badge">' + esc(t.status) + '</span></td><td><div class="flex gap-4"><button type="button" class="btn btn-cyan btn-xs" data-tk-rep="' + t.id + '" data-tk-sub="' + esc(t.subject) + '" data-tk-msg="' + esc(t.message) + '">Reply</button><button type="button" class="btn btn-danger btn-xs" data-tk-del="' + t.id + '">Del</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No support tickets.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Sponsor Tips & UPI Verification (' + tp.tips.length + ') <a href="/api/admin/sponsor/tips/export.csv" class="btn btn-ghost btn-xs">Export CSV</a></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Supporter</th><th>Amount / UTR</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tp.tips.length ? tp.tips.map((x) => '<tr><td><strong>' + esc(x.supporterName || x.username || "Anon") + '</strong><div class="muted" style="font-size:11px;">' + esc(x.note || "") + '</div></td><td class="mono">' + esc(x.currency) + ' ' + x.amount + '<div class="muted">UTR: ' + esc(x.utr || "--") + '</div></td><td><span class="rr-adm-badge ' + (x.status === "verified" ? "green" : x.status === "rejected" ? "red" : "amber") + '">' + esc(x.status) + '</span></td><td><div class="flex gap-4"><button type="button" class="btn btn-cyan btn-xs" data-tip-st="verified" data-tip-id="' + x.id + '">Verify</button><button type="button" class="btn btn-amber btn-xs" data-tip-st="rejected" data-tip-id="' + x.id + '">Reject</button><button type="button" class="btn btn-danger btn-xs" data-tip-del="' + x.id + '">Del</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No sponsor tips yet.</td></tr>') +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-tk-rep]").forEach((b) => b.addEventListener("click", () => openDialog({ title: "Reply: " + b.getAttribute("data-tk-sub"), message: b.getAttribute("data-tk-msg"), inputLabel: "Reply Message", okText: "Send Reply", onConfirm: async (message) => { const r = await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-rep") + "/reply", { method: "POST", body: { message, status: "replied" } }); notify(r.message); renderInbox(body); } })));
    body.querySelectorAll("[data-tk-del]").forEach((b) => b.addEventListener("click", async () => { await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-del"), { method: "DELETE" }); notify("Ticket deleted"); renderInbox(body); }));
    body.querySelectorAll("[data-tip-st]").forEach((b) => b.addEventListener("click", async () => { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-id") + "/status", { method: "POST", body: { status: b.getAttribute("data-tip-st") } }); notify("Tip updated"); renderInbox(body); }));
    body.querySelectorAll("[data-tip-del]").forEach((b) => b.addEventListener("click", async () => { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-del"), { method: "DELETE" }); notify("Tip deleted"); renderInbox(body); }));
  }

  // ---- TAB 8: LOGS, ERRORS & ALERTS ----
  async function renderLogs(body, kindIn) {
    const kind = kindIn || "audit";
    const d = await vApi("/api/_sys/v/logs?kind=" + encodeURIComponent(kind));
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title"><div class="flex gap-6"><button type="button" class="btn btn-xs ' + (kind === "audit" ? "btn-cyan" : "btn-ghost") + '" data-lk="audit">Audit Logs</button><button type="button" class="btn btn-xs ' + (kind === "errors" ? "btn-cyan" : "btn-ghost") + '" data-lk="errors">Error Tracker</button><button type="button" class="btn btn-xs ' + (kind === "alerts" ? "btn-cyan" : "btn-ghost") + '" data-lk="alerts">Platform Alerts</button></div>' +
        (kind === "errors" ? '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrAdResErr">Mark All Resolved</button><button type="button" class="btn btn-danger btn-xs" id="rrAdPrgErr">Purge Errors</button></div>' : "") +
      '</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Tag / Actor</th><th>Details</th></tr></thead><tbody>' +
      d.items.map((it) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(it.timestamp || it.createdAt) + '</td><td class="mono"><span class="rr-adm-badge ' + (it.level === "error" || it.statusCode >= 500 ? "red" : it.level === "warn" ? "amber" : "") + '">' + esc(it.category || it.source || it.severity) + '</span><div>' + esc(it.actor || it.code || it.nodeId || "") + '</div></td><td style="font-size:12px;">' + esc(it.message) + (it.ip ? (' <span class="muted mono">[' + esc(it.ip) + ']</span>') : "") + '</td></tr>').join("") +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-lk]").forEach((b) => b.addEventListener("click", () => renderLogs(body, b.getAttribute("data-lk"))));
    const rBtn = body.querySelector("#rrAdResErr"); if (rBtn) rBtn.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: false } }); notify(r.message); renderLogs(body, "errors"); });
    const pBtn = body.querySelector("#rrAdPrgErr"); if (pBtn) pBtn.addEventListener("click", async () => { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: true } }); notify(r.message); renderLogs(body, "errors"); });
  }

  // ---- TAB 9: PLATFORM BROADCAST & POLICY ----
  async function renderPlatform(body) {
    const d = await vApi("/api/_sys/v/platform");
    const s = d.settings, a = s.announcement || {};
    body.innerHTML =
      '<form id="rrAdPlatForm" class="rr-adm-card"><div class="rr-adm-card-title">Global Platform Announcement & Killswitches</div>' +
        '<div class="rr-adm-grid2">' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlAnnOn"' + (a.active ? " checked" : "") + ' /> Show Global Console Announcement Banner</label>' +
            '<div class="field"><label>Banner Level</label><select id="rrPlAnnLvl"><option value="info">Info (Cyan)</option><option value="success">Success (Green)</option><option value="warn">Warning (Amber)</option><option value="critical">Critical (Red)</option></select></div>' +
            '<div class="field"><label>Announcement Message</label><textarea id="rrPlAnnMsg" rows="3">' + esc(a.message || "") + '</textarea></div>' +
            '<div class="field"><label>Optional CTA Link</label><input id="rrPlAnnLink" value="' + esc(a.link || "") + '" placeholder="https://..." /></div>' +
          '</div>' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;color:#fca5a5;"><input type="checkbox" id="rrPlMaint"' + (s.maintenanceMode ? " checked" : "") + ' /> Global Maintenance Mode (503 for non-admins)</label>' +
            '<div class="field"><label>Maintenance Notice</label><input id="rrPlMaintMsg" value="' + esc(s.maintenanceMessage || "") + '" /></div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlNoSignup"' + (s.signupsDisabled ? " checked" : "") + ' /> Pause New Account Signups</label>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;color:#7dd3fc;"><input type="checkbox" id="rrPlReqByo"' + (s.requireByoMongoForSnapshots ? " checked" : "") + ' /> Require User BYO MongoDB for Cloud Snapshots (Protects 512MB Atlas)</label>' +
            '<div class="field"><label>Shared Hub Snapshot Fallback Cap (MB, if BYO optional)</label><input id="rrPlHubCap" type="number" step="0.5" min="0.5" max="16" value="' + (s.hubSnapshotCapMb || 2) + '" /></div>' +
          '</div>' +
        '</div>' +
        '<button type="submit" class="btn btn-cyan btn-sm mt-10">Save & Apply Globally</button>' +
      '</form>';
    body.querySelector("#rrPlAnnLvl").value = a.level || "info";
    body.querySelector("#rrAdPlatForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const r = await vApi("/api/_sys/v/platform", {
          method: "POST",
          body: {
            announcement: { active: body.querySelector("#rrPlAnnOn").checked, level: body.querySelector("#rrPlAnnLvl").value, message: body.querySelector("#rrPlAnnMsg").value.trim(), link: body.querySelector("#rrPlAnnLink").value.trim() },
            maintenanceMode: body.querySelector("#rrPlMaint").checked,
            maintenanceMessage: body.querySelector("#rrPlMaintMsg").value.trim(),
            signupsDisabled: body.querySelector("#rrPlNoSignup").checked,
            requireByoMongoForSnapshots: Boolean(body.querySelector("#rrPlReqByo") && body.querySelector("#rrPlReqByo").checked),
            hubSnapshotCapMb: Number((body.querySelector("#rrPlHubCap") && body.querySelector("#rrPlHubCap").value) || 2)
          }
        });
        notify(r.message);
      } catch (err) { notify(err.message, true); }
    });
  }

  // ---- TAB 10: VAULT SECURITY & DB MAINTENANCE ----
  async function renderVaultConfig(body) {
    const d = await vApi("/api/_sys/v/vault-config");
    body.innerHTML =
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Vault Security Controls</div>' +
          '<label class="flex items-center gap-8 mb-12" style="cursor:pointer;"><input type="checkbox" id="rrVc2fa"' + (d.require2fa ? " checked" : "") + ' /> Require Telegram/Email 6-Digit 2FA OTP on Every Vault Unlock</label>' +
          (d.envLocked ? '<div class="alert alert-info">Master Vault Passphrase is locked via <code>ADMIN_VAULT_SECRET</code> Render Environment variable.</div>' : (
            '<div class="field"><label>Current Account Password</label><input id="rrVcCurPw" type="password" /></div>' +
            '<div class="field"><label>New Master Vault Passphrase (min 12 chars)</label><input id="rrVcNewSec" type="password" /></div>' +
            '<button type="button" class="btn btn-amber btn-sm" id="rrVcRotBtn">Rotate Vault Passphrase</button>'
          )) +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">MongoDB Collections & Cleanup <button type="button" class="btn btn-cyan btn-xs" id="rrVcCleanBtn">Run DB Cleanup</button></div>' +
          d.collections.map((c) => '<div class="spec-row"><span>' + esc(c.name) + '</span><strong class="mono">' + c.count + '</strong></div>').join("") +
        '</div>' +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Elevated Admin Vault Sessions (' + d.vaultSessions.length + ')</div>' +
        d.vaultSessions.map((s) => '<div class="spec-row"><span class="mono">@' + esc(s.username) + ' · ' + esc(s.ip) + ' ' + (s.current ? '<span class="rr-adm-badge green">CURRENT</span>' : "") + '</span><span class="muted mono">Expires ' + fmtT(s.expiresAt) + '</span></div>').join("") +
      '</div>';
    body.querySelector("#rrVc2fa").addEventListener("change", async (e) => {
      const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "toggle_2fa", require2fa: e.target.checked } });
      notify(r.message);
    });
    const rotBtn = body.querySelector("#rrVcRotBtn");
    if (rotBtn) rotBtn.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "rotate_passphrase", currentPassword: body.querySelector("#rrVcCurPw").value, newVaultSecret: body.querySelector("#rrVcNewSec").value } }); notify(r.message); renderVaultConfig(body); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrVcCleanBtn").addEventListener("click", async () => {
      const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "db_cleanup" } });
      notify(r.message); renderVaultConfig(body);
    });
  }

  window.__rrMountVaultPanel = function (boot) {
    csrfNonce = String((boot && boot.csrfNonce) || "");
    expiresAtMs = boot && boot.expiresAt ? new Date(boot.expiresAt).getTime() : (Date.now() + 30 * 60 * 1000);
    renderShell();
    loadActiveTab();
  };
})();
