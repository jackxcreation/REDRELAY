(function () {
  "use strict";
  let csrfNonce = "";
  let expiresAtMs = 0;
  let activeTab = "overview";
  let timerId = null;
  let ovCache = null;
  let selectedUserId = null;
  let selectedUserSub = "nodes"; // nodes | ws | tokens | alerts | send_alert
  let workbenchNode = null; // { nodeId, nodeName, ownerId, ownerUsername, db, mode }
  let connFilterUserId = "";

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  const fmtB = (b) => { const n = Number(b || 0); if (n < 1024) return n + " B"; if (n < 1048576) return (n / 1024).toFixed(1) + " KB"; if (n < 1073741824) return (n / 1048576).toFixed(2) + " MB"; return (n / 1073741824).toFixed(2) + " GB"; };
  const fmtT = (d) => d ? new Date(d).toLocaleString() : "--";
  const notify = (msg, err) => {
    if (typeof window.toast === "function") window.toast(msg, { type: err ? "error" : "success" });
  };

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
        '<div class="flex justify-between items-center mb-10"><h3 style="margin:0;font-size:15.5px;">' + esc(opts.title || "Confirm") + '</h3><button type="button" class="btn btn-ghost btn-xs" id="rrAdDlgX">X</button></div>' +
        (opts.message ? ('<p class="muted" style="font-size:12.5px;margin-bottom:12px;">' + esc(opts.message) + '</p>') : "") +
        (opts.inputLabel ? ('<div class="field"><label>' + esc(opts.inputLabel) + '</label><input id="rrAdDlgIn" type="' + esc(opts.inputType || "text") + '" value="' + esc(opts.inputValue || "") + '" placeholder="' + esc(opts.placeholder || "") + '" /></div>') : "") +
        (opts.extraHtml || "") +
        '<div class="flex justify-end gap-8 mt-12">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrAdDlgCancel">Close</button>' +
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
    return bg;
  }

  function openSendUserAlertDialog({ userId, username, nodes }) {
    const nodeOpts = '<option value="">Account-wide / Primary Node</option>' +
      (nodes || []).map((n) => '<option value="' + esc(n.nodeId) + '">' + esc(n.nodeName) + ' (' + esc(n.nodeId) + ')</option>').join("");
    const extraHtml =
      '<div class="field"><label>Target Node (Optional)</label><select id="rrSaNode">' + nodeOpts + '</select></div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="field"><label>Severity</label><select id="rrSaSev"><option value="info">Info (Resolution / Update)</option><option value="warn">Warning</option><option value="critical">Critical</option></select></div>' +
        '<div class="field"><label>Event Code</label><input id="rrSaCode" class="mono" value="SUPPORT_RESOLVED" /></div>' +
      '</div>' +
      '<div class="field"><label>Alert Title</label><input id="rrSaTitle" placeholder="e.g. Issue Resolved - Redis Config Fixed" value="Issue Resolved by RedRelay Support" /></div>' +
      '<div class="field"><label>Resolution Message (Appears in User Alert Center)</label><textarea id="rrSaMsg" rows="3" placeholder="Explain what was fixed or what action the user should take..."></textarea></div>' +
      '<div class="flex gap-12 wrap" style="font-size:12px;">' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSaTg" checked /> Also notify Telegram (if linked)</label>' +
        '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSaEm" /> Also send Email</label>' +
      '</div>';

    openDialog({
      title: "Send Alert to @" + username + "'s Alert Center",
      message: "Creates a persistent Alert Center item with instant live SSE notification in the user's Console.",
      extraHtml,
      okText: "Send Alert Now",
      onConfirm: async (_v, bg) => {
        const title = bg.querySelector("#rrSaTitle").value.trim();
        const message = bg.querySelector("#rrSaMsg").value.trim();
        if (!message) throw new Error("Please enter a resolution message.");
        const r = await vApi("/api/_sys/v/users/" + encodeURIComponent(userId) + "/send-alert", {
          method: "POST",
          body: {
            nodeId: bg.querySelector("#rrSaNode").value,
            severity: bg.querySelector("#rrSaSev").value,
            code: bg.querySelector("#rrSaCode").value.trim(),
            title, message,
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
    ["users", "2. Users & Support Studio"],
    ["nodes", "3. Global Fleet & Workbench"],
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
    const el = document.getElementById("rrAdmOverlay"); if (el) el.remove();
    const dlg = document.getElementById("rrAdmDialog"); if (dlg) dlg.remove();
  }

  function renderShell() {
    closeOverlay();
    const root = document.createElement("div");
    root.id = "rrAdmOverlay";
    root.innerHTML =
      '<aside class="rr-adm-rail">' +
        '<div class="rr-adm-brand"><div class="rr-adm-brand-title">REDRELAY VAULT</div><div class="rr-adm-brand-sub">SUPER ADMIN COMMAND v8.4</div></div>' +
        TABS.map(([id, label]) => '<button type="button" class="rr-adm-nav-btn' + (id === activeTab ? " active" : "") + '" data-adm-tab="' + id + '"><span>' + esc(label) + '</span><span class="rr-adm-badge" id="rrAdmBdg_' + id + '"></span></button>').join("") +
      '</aside>' +
      '<section class="rr-adm-main">' +
        '<div class="rr-adm-top">' +
          '<div class="rr-adm-top-left"><strong id="rrAdmTitle" style="font-size:15.5px;">Executive Overview</strong> <span class="rr-adm-badge green" id="rrAdmTimer">VAULT ARMED</span></div>' +
          '<div class="rr-adm-top-actions">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmRefBtn">Refresh</button>' +
            '<button type="button" class="btn btn-amber btn-xs" id="rrAdmLockBtn">Lock</button>' +
            '<button type="button" class="btn btn-danger btn-xs" id="rrAdmPanicBtn">Panic Lock</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmHideBtn">Hide</button>' +
          '</div>' +
        '</div>' +
        '<div class="rr-adm-body" id="rrAdmBody"><div class="muted">Loading encrypted telemetry...</div></div>' +
      '</section>';
    document.body.appendChild(root);

    root.addEventListener("click", (e) => {
      const tb = e.target.closest("[data-adm-tab]");
      if (tb) {
        selectedUserId = null;
        workbenchNode = null;
        switchAdminTab(tb.getAttribute("data-adm-tab"));
      }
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
      if (workbenchNode) return await renderNodeWorkbench(body, workbenchNode);
      if (activeTab === "overview") return await renderOverview(body);
      if (activeTab === "users") return selectedUserId ? await renderUserWorkspace(body, selectedUserId) : await renderUsers(body);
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
    setB("inbox", (d.kpis.support.open + d.kpis.sponsor.pending) || "", (d.kpis.support.open + d.kpis.sponsor.pending) ? "red" : "");
    setB("logs", (d.kpis.health.unresolvedErrors + d.kpis.health.openAlerts) || "", (d.kpis.health.unresolvedErrors + d.kpis.health.openAlerts) ? "red" : "");

    const quotaPct = d.dbStats ? Math.min(100, Math.round(((d.dbStats.storageSize + d.dbStats.indexSize) / d.dbStats.quotaBytes) * 100)) : 0;
    body.innerHTML =
      '<div class="rr-adm-kpis">' +
        '<div class="rr-adm-kpi"><span>Total Users</span><strong>' + d.kpis.users.total + '</strong><small>+' + d.kpis.users.new24h + ' (24h) | ' + d.kpis.users.suspended + ' banned | ' + d.kpis.users.verified + ' verified</small></div>' +
        '<div class="rr-adm-kpi"><span>Fleet Nodes Live</span><strong>' + d.kpis.nodes.online + ' / ' + d.kpis.nodes.total + '</strong><small>Termux ' + d.kpis.nodes.byRuntime.termux + ' | PC ' + d.kpis.nodes.byRuntime.pc + ' | Render ' + d.kpis.nodes.byRuntime.render + ' | GH ' + d.kpis.nodes.byRuntime.github + '</small></div>' +
        '<div class="rr-adm-kpi"><span>Live Traffic</span><strong>' + d.kpis.sessions.wsClientsLive + ' SDK WS</strong><small>' + d.kpis.sessions.browserActive + ' browser | ' + d.kpis.tokens.total + ' tokens</small></div>' +
        '<div class="rr-adm-kpi"><span>Alerts & Inbox</span><strong>' + d.kpis.health.openAlerts + ' Open Alerts</strong><small>' + d.kpis.health.errors24h + ' errs (24h) | ' + d.kpis.support.open + ' tickets</small></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Hub Engine & Primary Lease <span class="rr-adm-badge ' + (d.runtime.lease.valid ? "green" : "red") + '">' + (d.runtime.lease.valid ? "PRIMARY EPOCH " + d.runtime.lease.leaseEpoch : "STANDBY") + '</span></div>' +
          '<div class="spec-row"><span class="muted">Node / Platform</span><strong class="mono">' + esc(d.runtime.nodeVersion + " | " + d.runtime.platform) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Memory RSS / Heap</span><strong class="mono">' + fmtB(d.runtime.rssBytes) + " / " + fmtB(d.runtime.heapUsedBytes) + '</strong></div>' +
          '<div class="spec-row"><span class="muted">Uptime / Rate Buckets</span><strong class="mono">' + Math.floor(d.runtime.uptimeSec / 60) + "m | " + d.runtime.rateBuckets + ' buckets</strong></div>' +
          '<div class="spec-row"><span class="muted">HotCache RAM / Hits</span><strong class="mono">' + fmtB(d.runtime.hotCache.bytes) + " | " + (d.runtime.hotCache.stats.hits || 0) + ' hits</strong></div>' +
          '<div class="spec-row"><span class="muted">MongoDB Atlas Usage</span><strong class="mono">' + (d.dbStats ? (fmtB(d.dbStats.storageSize + d.dbStats.indexSize) + " / 512 MB (" + quotaPct + "%)") : "--") + '</strong></div>' +
          '<div class="rr-adm-bar"><i style="width:' + quotaPct + '%"></i></div>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Environment Health & Instant Ops</div>' +
          '<div class="flex gap-6 wrap mb-12">' + Object.entries(d.envHealth).map(([k, ok]) => '<span class="rr-adm-badge ' + (ok ? "green" : "amber") + '">' + esc(k) + ": " + (ok ? "SET" : "OFF") + '</span>').join("") + '</div>' +
          '<div class="flex gap-8 wrap">' +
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

  // ---- TAB 2A: USERS LIST ----
  async function renderUsers(body, qStr, flt) {
    const q = qStr || ""; const filter = flt || "all";
    const d = await vApi("/api/_sys/v/users?q=" + encodeURIComponent(q) + "&filter=" + encodeURIComponent(filter));
    body.innerHTML =
      '<div class="rr-adm-card">' +
        '<div class="rr-adm-card-title">All Registered Accounts (' + d.users.length + ') <span class="muted" style="font-size:11px;text-transform:none;">Click "Open Workspace" on any user to inspect nodes, edit Redis keys, kick WS, or push Alert Center notices.</span></div>' +
        '<div class="rr-adm-toolbar">' +
          '<input id="rrAdUq" value="' + esc(q) + '" placeholder="Search username, email, IP..." style="flex:1;min-width:180px;" />' +
          '<select id="rrAdUf" style="width:155px;"><option value="all">All Users</option><option value="admin">Admins</option><option value="suspended">Suspended</option><option value="verified">Email Verified</option></select>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrAdUSearch">Search</button>' +
        '</div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>Status / Role</th><th>Resources</th><th>Last Login</th><th>Actions</th></tr></thead><tbody>' +
        d.users.map((u) =>
          '<tr>' +
            '<td><strong>@' + esc(u.username) + '</strong><div class="muted mono" style="font-size:11px;">' + esc(u.email) + '</div></td>' +
            '<td><span class="rr-adm-badge ' + (u.suspended ? "red" : "green") + '">' + (u.suspended ? "SUSPENDED" : "ACTIVE") + '</span> <span class="rr-adm-badge ' + (u.role === "admin" ? "amber" : "") + '">' + esc(u.role.toUpperCase()) + '</span> ' + (u.emailVerified ? '<span class="rr-adm-badge green">VERIFIED</span>' : "") + '</td>' +
            '<td class="mono">Nodes: ' + u.nodesCount + ' | Toks: ' + u.tokensCount + ' | Sess: ' + u.activeSessions + '</td>' +
            '<td class="mono" style="font-size:11px;">' + fmtT(u.lastLoginAt) + '<div class="muted">' + esc(u.lastLoginIp || "--") + '</div></td>' +
            '<td><div class="rr-adm-acts">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-u-open="' + u.id + '">Open Workspace</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-alert="' + u.id + '" data-u-name="' + esc(u.username) + '">Send Alert</button>' +
              '<button type="button" class="btn ' + (u.suspended ? "btn-cyan" : "btn-amber") + ' btn-xs" data-u-act="' + (u.suspended ? "unsuspend" : "suspend") + '" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">' + (u.suspended ? "Unsuspend" : "Suspend") + '</button>' +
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
    body.querySelectorAll("[data-u-open]").forEach((b) => b.addEventListener("click", () => {
      selectedUserId = b.getAttribute("data-u-open");
      selectedUserSub = "nodes";
      renderUserWorkspace(body, selectedUserId);
    }));
    body.querySelectorAll("[data-u-alert]").forEach((b) => b.addEventListener("click", async () => {
      try {
        const det = await vApi("/api/_sys/v/users/" + b.getAttribute("data-u-alert"));
        openSendUserAlertDialog({ userId: det.user.id, username: det.user.username, nodes: det.nodes });
      } catch (err) { notify(err.message, true); }
    }));
    body.querySelectorAll("[data-u-act]").forEach((b) => b.addEventListener("click", () => {
      const act = b.getAttribute("data-u-act"), id = b.getAttribute("data-u-id"), uname = b.getAttribute("data-u-name");
      if (act === "suspend") {
        return openDialog({ title: "Suspend @" + uname, message: "Logs out user and drops all live nodes/clients.", inputLabel: "Reason", placeholder: "Policy violation", danger: true, okText: "Suspend", onConfirm: async (reason) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "suspend", reason } }); notify(r.message); runS(); } });
      }
      if (act === "delete_user") {
        return openDialog({ title: "Delete @" + uname + " Forever?", message: "Cascade deletes user, nodes, tokens, snapshots & sessions.", inputLabel: "Type exact username: " + uname, placeholder: uname, danger: true, okText: "Delete", onConfirm: async (confirmUsername) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "delete_user", confirmUsername } }); notify(r.message); runS(); } });
      }
      openDialog({ title: "Confirm " + act, message: "Apply " + act + " on @" + uname + "?", okText: "Confirm", onConfirm: async () => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: act } }); notify(r.message); runS(); } });
    }));
  }

  // ---- TAB 2B: INTERACTIVE USER SUPPORT WORKSPACE ----
  async function renderUserWorkspace(body, userId) {
    const det = await vApi("/api/_sys/v/users/" + encodeURIComponent(userId));
    const u = det.user;
    const nodes = det.nodes || [];
    const wsClients = det.wsClients || [];
    const tokens = det.tokens || [];
    const sessions = det.sessions || [];
    const alerts = det.openAlerts || [];
    const errs = det.recentErrors || [];
    const tickets = det.tickets || [];

    body.innerHTML =
      '<div class="rr-adm-card hi-cyan">' +
        '<div class="rr-adm-card-title">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrUwBack"><- All Users</button>' +
            '<span>@' + esc(u.username) + '</span>' +
            '<span class="rr-adm-badge ' + (u.suspended ? "red" : "green") + '">' + (u.suspended ? "SUSPENDED" : "ACTIVE") + '</span>' +
            '<span class="rr-adm-badge ' + (u.emailVerified ? "green" : "amber") + '">' + (u.emailVerified ? "EMAIL VERIFIED" : "UNVERIFIED") + '</span>' +
            '<span class="rr-adm-badge ' + (det.byoMongo && det.byoMongo.connected ? "green" : "amber") + '">BYO Mongo: ' + (det.byoMongo && det.byoMongo.connected ? "LINKED" : "NONE") + '</span>' +
          '</div>' +
          '<div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-xs" id="rrUwPushAlert">Send Alert to User</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-uw-act="toggle_verified">' + (u.emailVerified ? "Unverify Email" : "Verify Email") + '</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-uw-act="force_logout">Force Logout</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-uw-act="reset_password">Reset PW</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-uw-role="' + (u.role === "admin" ? "user" : "admin") + '">' + (u.role === "admin" ? "Demote" : "Make Admin") + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="mono muted" style="font-size:11.5px;">Email: ' + esc(u.email) + ' | Logins: ' + u.loginCount + ' | Last IP: ' + esc(u.lastLoginIp || "--") + ' | Joined: ' + fmtT(u.createdAt) + '</div>' +
      '</div>' +

      '<div class="rr-adm-subtabs">' +
        '<button type="button" class="rr-adm-subtab' + (selectedUserSub === "nodes" ? " active" : "") + '" data-uw-sub="nodes">Nodes & Redis (' + nodes.length + ')</button>' +
        '<button type="button" class="rr-adm-subtab' + (selectedUserSub === "ws" ? " active" : "") + '" data-uw-sub="ws">Live WS & Sessions (' + wsClients.length + ' / ' + sessions.length + ')</button>' +
        '<button type="button" class="rr-adm-subtab' + (selectedUserSub === "tokens" ? " active" : "") + '" data-uw-sub="tokens">API Tokens (' + tokens.length + ')</button>' +
        '<button type="button" class="rr-adm-subtab' + (selectedUserSub === "alerts" ? " active" : "") + '" data-uw-sub="alerts">Alerts, Errors & Tickets (' + (alerts.length + errs.length + tickets.length) + ')</button>' +
      '</div>' +
      '<div id="rrUwPane"></div>';

    body.querySelector("#rrUwBack").addEventListener("click", () => { selectedUserId = null; renderUsers(body); });
    body.querySelector("#rrUwPushAlert").addEventListener("click", () => openSendUserAlertDialog({ userId: u.id, username: u.username, nodes }));
    body.querySelectorAll("[data-uw-sub]").forEach((b) => b.addEventListener("click", () => { selectedUserSub = b.getAttribute("data-uw-sub"); renderUserWorkspace(body, userId); }));
    body.querySelectorAll("[data-uw-role]").forEach((b) => b.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: "set_role", role: b.getAttribute("data-uw-role") } }); notify(r.message); renderUserWorkspace(body, userId); }
      catch (e) { notify(e.message, true); }
    }));
    body.querySelectorAll("[data-uw-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-uw-act");
      try {
        const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
        if (r.tempPassword) openDialog({ title: "Temporary Password (Shown Once)", message: "Share securely with @" + u.username + ":", extraHtml: '<div class="rr-adm-pre" style="font-size:15px;color:#34d399;">' + esc(r.tempPassword) + '</div>' });
        renderUserWorkspace(body, userId);
      } catch (e) { notify(e.message, true); }
    }));

    const pane = body.querySelector("#rrUwPane");
    if (selectedUserSub === "nodes") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">@' + esc(u.username) + ' Fleet Nodes</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Node</th><th>Status</th><th>Redis</th><th>Support & Repair</th></tr></thead><tbody>' +
        (nodes.length ? nodes.map((n) =>
          '<tr>' +
            '<td><strong>' + esc(n.nodeName) + '</strong><div class="mono muted" style="font-size:11px;">' + esc(n.nodeId) + '</div></td>' +
            '<td><span class="rr-adm-badge ' + (n.online ? "green" : "red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + '</span> <span class="rr-adm-badge">' + esc(n.runtimeType) + '</span> ' + (n.maintenance ? '<span class="rr-adm-badge amber">MAINT</span>' : "") + '</td>' +
            '<td class="mono" style="font-size:11px;">Keys: ' + n.totalKeys + ' | RAM: ' + fmtB(n.usedMemBytes) + ' | WS: ' + n.wsClients + '<div class="muted">Max: ' + esc(n.maxMemory) + ' | ' + esc(n.policy) + '</div></td>' +
            '<td><div class="rr-adm-acts">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-wb-open="' + esc(n.nodeId) + '" data-wb-name="' + esc(n.nodeName) + '">Workbench (CLI/Keys)</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-nact="ping" data-u-nid="' + esc(n.nodeId) + '">PING</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-u-nact="bgsave" data-u-nid="' + esc(n.nodeId) + '">BGSAVE</button>' +
              '<button type="button" class="btn btn-amber btn-xs" data-u-nact="resolve_alerts" data-u-nid="' + esc(n.nodeId) + '">Clear Alerts</button>' +
              '<button type="button" class="btn btn-danger btn-xs" data-u-nact="kill_clients" data-u-nid="' + esc(n.nodeId) + '">Kill WS</button>' +
            '</div></td>' +
          '</tr>'
        ).join("") : '<tr><td colspan="4" class="muted">User has no linked nodes.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-wb-open]").forEach((b) => b.addEventListener("click", () => {
        workbenchNode = { nodeId: b.getAttribute("data-wb-open"), nodeName: b.getAttribute("data-wb-name"), ownerId: u.id, ownerUsername: u.username, db: 0, mode: "cli" };
        renderNodeWorkbench(body, workbenchNode);
      }));
      pane.querySelectorAll("[data-u-nact]").forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(b.getAttribute("data-u-nid")) + "/action", { method: "POST", body: { action: b.getAttribute("data-u-nact") } });
          notify(r.message); renderUserWorkspace(body, userId);
        } catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "ws") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Live SDK WebSockets for @' + esc(u.username) + ' (' + wsClients.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>App / Token</th><th>Node / DB</th><th>IP / Reqs / Last Cmd</th><th>Action</th></tr></thead><tbody>' +
        (wsClients.length ? wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong> <span class="muted mono">' + esc(c.tokenName) + '</span></td><td class="mono">' + esc(c.nodeId) + ' / DB ' + c.db + '</td><td class="mono" style="font-size:11px;">' + esc(c.ip) + ' | ' + c.reqCount + ' reqs' + (c.lastCmd ? (' | ' + esc(c.lastCmd)) : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-uw-kick="' + esc(c.connId) + '">Kick</button></td></tr>').join("") : '<tr><td colspan="4" class="muted">No live SDK WebSocket connections for this user.</td></tr>') +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Browser Sessions (' + sessions.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>IP / Browser</th><th>Last Active</th><th>Action</th></tr></thead><tbody>' +
        (sessions.length ? sessions.map((s) => '<tr><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc((s.ua || "").slice(0, 72)) + '</div></td><td class="mono" style="font-size:11px;">' + fmtT(s.lastActiveAt) + '</td><td><button type="button" class="btn btn-danger btn-xs" data-uw-srev="' + s.id + '">Revoke</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No active browser sessions.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-kick]").forEach((b) => b.addEventListener("click", async () => {
        try { const r = await vApi("/api/_sys/v/ws-clients/kick", { method: "POST", body: { connId: b.getAttribute("data-uw-kick"), ownerId: u.id } }); notify(r.message); renderUserWorkspace(body, userId); }
        catch (e) { notify(e.message, true); }
      }));
      pane.querySelectorAll("[data-uw-srev]").forEach((b) => b.addEventListener("click", async () => {
        try { const r = await vApi("/api/_sys/v/sessions/" + b.getAttribute("data-uw-srev") + "/revoke", { method: "POST" }); notify(r.message); renderUserWorkspace(body, userId); }
        catch (e) { notify(e.message, true); }
      }));
      return;
    }

    if (selectedUserSub === "tokens") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Scoped API Tokens (' + tokens.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Node / Role / DBs</th><th>Usage</th><th>Action</th></tr></thead><tbody>' +
        (tokens.length ? tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : "") + '</td><td class="mono">' + esc(t.nodeId) + ' | ' + esc(t.role) + ' | DB ' + esc((t.allowedDbs || [0]).join(",")) + '</td><td class="mono">' + Number(t.usageCount || 0) + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-uw-tk="' + (t.paused ? "resume" : "pause") + '" data-uw-tid="' + t._id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-uw-tk="revoke" data-uw-tid="' + t._id + '">Revoke</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No active API tokens.</td></tr>') +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-tk]").forEach((b) => b.addEventListener("click", async () => {
        try { const r = await vApi("/api/_sys/v/tokens/" + b.getAttribute("data-uw-tid") + "/action", { method: "POST", body: { action: b.getAttribute("data-uw-tk") } }); notify(r.message); renderUserWorkspace(body, userId); }
        catch (e) { notify(e.message, true); }
      }));
      return;
    }

    // Alerts, Errors & Tickets pane
    pane.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Open Alerts (' + alerts.length + ') <button type="button" class="btn btn-cyan btn-xs" id="rrUwSendAl2">+ Push Resolution Alert</button></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Severity / Node</th><th>Alert</th><th>Action</th></tr></thead><tbody>' +
      (alerts.length ? alerts.map((a) => '<tr><td><span class="rr-adm-badge ' + (a.severity === "critical" ? "red" : a.severity === "warn" ? "amber" : "") + '">' + esc(a.severity) + '</span><div class="mono muted" style="font-size:10.5px;">' + esc(a.nodeId) + '</div></td><td><strong>' + esc(a.title) + '</strong><div class="muted" style="font-size:11.5px;">' + esc(a.message) + '</div></td><td><button type="button" class="btn btn-cyan btn-xs" data-uw-resal="' + a.id + '">Resolve</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No open alerts for this user.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent Errors (' + errs.length + ')</div><div class="rr-adm-pre">' + (errs.length ? esc(errs.map((e) => "[" + (e.statusCode || 500) + "] " + (e.code || e.source) + " " + (e.path || "") + " -> " + e.message).join("\n")) : "No recent errors.") + '</div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Support Tickets (' + tickets.length + ')</div>' +
        (tickets.length ? tickets.map((t) => '<div class="spec-row"><div><strong>' + esc(t.subject) + '</strong><div class="mono muted" style="font-size:10.5px;">' + esc(t.ticketCode) + ' | ' + esc(t.status) + '</div></div><button type="button" class="btn btn-cyan btn-xs" data-uw-tkrep="' + t._id + '" data-uw-tksub="' + esc(t.subject) + '">Reply</button></div>').join("") : '<div class="muted" style="font-size:12px;">No support tickets.</div>') +
        '</div>' +
      '</div>';
    pane.querySelector("#rrUwSendAl2").addEventListener("click", () => openSendUserAlertDialog({ userId: u.id, username: u.username, nodes }));
    pane.querySelectorAll("[data-uw-resal]").forEach((b) => b.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/alerts/" + b.getAttribute("data-uw-resal") + "/resolve", { method: "POST" }); notify(r.message); renderUserWorkspace(body, userId); }
      catch (e) { notify(e.message, true); }
    }));
    pane.querySelectorAll("[data-uw-tkrep]").forEach((b) => b.addEventListener("click", () => {
      openDialog({
        title: "Reply & Resolve: " + b.getAttribute("data-uw-tksub"),
        inputLabel: "Resolution Reply", okText: "Send & Resolve",
        onConfirm: async (message) => {
          const r = await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-uw-tkrep") + "/reply", { method: "POST", body: { message, status: "resolved" } });
          notify(r.message); renderUserWorkspace(body, userId);
        }
      });
    }));
  }

  // ---- LIVE NODE WORKBENCH (CLI + KEY BROWSER/EDITOR + REPAIR + PUSH RESOLUTION ALERT) ----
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
            '<button type="button" class="btn btn-cyan btn-xs" id="rrWbNotifyUser">Send Solved Alert to User</button>' +
          '</div>' +
        '</div>' +
        '<div class="rr-adm-subtabs" style="margin-bottom:0;">' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "cli" ? " active" : "") + '" data-wb-m="cli">Live Redis CLI</button>' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "keys" ? " active" : "") + '" data-wb-m="keys">Key Browser & Editor</button>' +
          '<button type="button" class="rr-adm-subtab' + (wb.mode === "repair" ? " active" : "") + '" data-wb-m="repair">Config & Repair</button>' +
        '</div>' +
      '</div>' +
      '<div id="rrWbPane"></div>';

    body.querySelector("#rrWbBack").addEventListener("click", () => { workbenchNode = null; loadActiveTab(); });
    body.querySelector("#rrWbDb").addEventListener("change", (e) => { wb.db = Number(e.target.value || 0); renderNodeWorkbench(body, wb); });
    body.querySelectorAll("[data-wb-m]").forEach((b) => b.addEventListener("click", () => { wb.mode = b.getAttribute("data-wb-m"); renderNodeWorkbench(body, wb); }));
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
          '<div class="rr-adm-term" id="rrWbTerm">Ready on ' + esc(wb.nodeName) + ' (DB ' + wb.db + '). Run any Redis command below...</div>' +
          '<div class="rr-adm-cli-row">' +
            '<input id="rrWbCliIn" class="mono" placeholder="e.g. GET user:1 | SET key val EX 60 | DEL stuck:key" style="flex:1;min-width:220px;" />' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrWbCliRun">Run Command</button>' +
          '</div>' +
        '</div>';

      const term = pane.querySelector("#rrWbTerm");
      const inp = pane.querySelector("#rrWbCliIn");
      const execCmd = async (cmdStr) => {
        const clean = String(cmdStr || "").trim();
        if (!clean) return;
        term.textContent += "\n\nDB " + wb.db + "> " + clean + "\n...";
        term.scrollTop = term.scrollHeight;
        try {
          const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/cli", { method: "POST", body: { db: wb.db, command: clean } });
          const outTxt = typeof r.result === "object" ? JSON.stringify(r.result, null, 2) : String(r.result ?? "(nil)");
          term.textContent = term.textContent.replace(/\n\.\.\.$/, "") + "\n" + outTxt + "\n-- (" + r.ms + "ms)";
        } catch (err) {
          term.textContent = term.textContent.replace(/\n\.\.\.$/, "") + "\n[ERROR] " + err.message;
          notify(err.message, true);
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
            '<input id="rrWbPat" class="mono" value="*" placeholder="Pattern (e.g. user:* or *)" style="flex:1;min-width:180px;" />' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrWbScan">Scan DB ' + wb.db + '</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrWbAddKey">+ Add / Set Key</button>' +
          '</div>' +
          '<div id="rrWbKeysOut" class="muted" style="font-size:12.5px;">Click Scan to list keys on ' + esc(wb.nodeName) + ' (DB ' + wb.db + ').</div>' +
        '</div>';

      const doScan = async () => {
        const outEl = pane.querySelector("#rrWbKeysOut");
        outEl.innerHTML = '<div class="muted">Scanning...</div>';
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
                message: "DB " + wb.db + " | Type: " + (d.type || "string") + " | Mem: " + fmtB(d.memBytes || 0),
                extraHtml:
                  '<div class="field"><label>TTL Seconds (-1 = permanent)</label><input id="rrKeTtl" type="number" value="' + Number(d.ttl ?? -1) + '" /></div>' +
                  '<div class="field"><label>Value</label><textarea id="rrKeVal" rows="7" class="mono">' + esc(valStr) + '</textarea></div>',
                okText: "Save Live to Redis",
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
          outEl.querySelectorAll("[data-wb-del]").forEach((b) => b.addEventListener("click", async () => {
            const kName = b.getAttribute("data-wb-del");
            try {
              const res = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/keys/delete", { method: "POST", body: { db: wb.db, key: kName } });
              notify(res.message); doScan();
            } catch (e) { notify(e.message, true); }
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

    // Repair & Config tab
    pane.innerHTML =
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Live Redis Config Override</div>' +
          '<div class="field"><label>Max Memory (e.g. 256mb, 512mb, 1gb)</label><input id="rrRpMem" class="mono" placeholder="512mb" /></div>' +
          '<div class="field"><label>Eviction Policy</label><select id="rrRpPol"><option value="">-- Keep Current --</option><option value="noeviction">noeviction</option><option value="allkeys-lru">allkeys-lru</option><option value="volatile-ttl">volatile-ttl</option><option value="allkeys-lfu">allkeys-lfu</option></select></div>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrRpSaveCfg">Apply Live Redis Config</button>' +
        '</div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">1-Click Node Repair Actions</div>' +
          '<div class="flex gap-8 wrap">' +
            '<button type="button" class="btn btn-cyan btn-sm" data-rp-act="ping">Live PING</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-rp-act="bgsave">Trigger BGSAVE</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-rp-act="slowlog_reset">Clear Slowlog</button>' +
            '<button type="button" class="btn btn-amber btn-sm" data-rp-act="resolve_alerts">Resolve Node Alerts</button>' +
            '<button type="button" class="btn btn-amber btn-sm" data-rp-act="kill_clients">Kill Stuck WS Clients</button>' +
            '<button type="button" class="btn btn-danger btn-sm" data-rp-act="disconnect">Force Drop Uplink</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    pane.querySelector("#rrRpSaveCfg").addEventListener("click", async () => {
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/action", {
          method: "POST",
          body: { action: "config_set", maxmemory: pane.querySelector("#rrRpMem").value.trim(), policy: pane.querySelector("#rrRpPol").value }
        });
        notify(r.message);
      } catch (e) { notify(e.message, true); }
    });
    pane.querySelectorAll("[data-rp-act]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/action", { method: "POST", body: { action: b.getAttribute("data-rp-act") } });
        notify(r.message);
      } catch (e) { notify(e.message, true); }
      finally { b.disabled = false; }
    }));
  }

  // ---- TAB 3: GLOBAL FLEET & NODES ----
  async function renderNodes(body) {
    const d = await vApi("/api/_sys/v/nodes");
    const onlineCnt = d.nodes.filter((x) => x.online).length;
    const bdg = document.getElementById("rrAdmBdg_nodes");
    if (bdg) { bdg.textContent = onlineCnt + "/" + d.nodes.length; bdg.className = "rr-adm-badge " + (onlineCnt ? "green" : "amber"); }

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global Fleet (' + onlineCnt + ' Online / ' + d.nodes.length + ' Total)</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Node</th><th>Owner</th><th>Status</th><th>Live Redis</th><th>Controls</th></tr></thead><tbody>' +
      d.nodes.map((n) =>
        '<tr>' +
          '<td><strong>' + esc(n.nodeName) + '</strong><div class="mono muted" style="font-size:10.5px;">' + esc(n.nodeId) + (n.failoverTarget ? (' -> ' + esc(n.failoverTarget.slice(-10))) : "") + '</div></td>' +
          '<td><button type="button" class="btn btn-ghost btn-xs mono" data-n-user="' + esc(n.ownerId) + '">@' + esc(n.ownerUsername) + '</button></td>' +
          '<td><span class="rr-adm-badge ' + (n.online ? "green" : "red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + '</span> <span class="rr-adm-badge">' + esc(n.runtimeType) + '</span> ' + (n.maintenance ? '<span class="rr-adm-badge amber">MAINT</span>' : "") + '</td>' +
          '<td class="mono" style="font-size:11px;">Keys: ' + n.totalKeys + ' | RAM: ' + fmtB(n.usedMemBytes) + ' | WS: ' + n.wsClients + (n.rttP95Ms ? ('<div class="muted">P95: ' + n.rttP95Ms + 'ms</div>') : "") + '</td>' +
          '<td><div class="rr-adm-acts">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-n-wb="1" data-n-id="' + esc(n.nodeId) + '" data-n-name="' + esc(n.nodeName) + '" data-n-oid="' + esc(n.ownerId) + '" data-n-ouser="' + esc(n.ownerUsername) + '">Workbench</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="ping" data-n-id="' + esc(n.nodeId) + '">PING</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="toggle_maintenance" data-n-id="' + esc(n.nodeId) + '">Maint</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-n-act="broadcast" data-n-id="' + esc(n.nodeId) + '">Notice</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="kill_clients" data-n-id="' + esc(n.nodeId) + '">Kill WS</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-n-act="disconnect" data-n-id="' + esc(n.nodeId) + '">Drop</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-n-act="revoke" data-n-id="' + esc(n.nodeId) + '">Revoke</button>' +
          '</div></td>' +
        '</tr>'
      ).join("") +
      '</tbody></table></div></div>';

    body.querySelectorAll("[data-n-user]").forEach((b) => b.addEventListener("click", () => {
      selectedUserId = b.getAttribute("data-n-user");
      selectedUserSub = "nodes";
      switchAdminTab("users");
    }));
    body.querySelectorAll("[data-n-wb]").forEach((b) => b.addEventListener("click", () => {
      workbenchNode = {
        nodeId: b.getAttribute("data-n-id"),
        nodeName: b.getAttribute("data-n-name"),
        ownerId: b.getAttribute("data-n-oid"),
        ownerUsername: b.getAttribute("data-n-ouser"),
        db: 0, mode: "cli"
      };
      renderNodeWorkbench(body, workbenchNode);
    }));
    body.querySelectorAll("[data-n-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-n-act"), nid = b.getAttribute("data-n-id");
      if (act === "broadcast") {
        return openDialog({ title: "Broadcast Notice to SDK Clients", message: "Send real-time hub_notice frame to live apps on " + nid, inputLabel: "Notice Message", okText: "Send", onConfirm: async (message) => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "broadcast", message } }); notify(r.message); } });
      }
      if (act === "revoke") {
        return openDialog({ title: "Permanently Revoke Node?", message: "Revokes " + nid + " and drops all live clients.", danger: true, okText: "Revoke Node", onConfirm: async () => { const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: "revoke" } }); notify(r.message); renderNodes(body); } });
      }
      const origTxt = b.textContent;
      b.disabled = true; b.textContent = "...";
      try {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
        if (act !== "ping") renderNodes(body);
      } catch (e) { notify(e.message, true); }
      finally { b.disabled = false; b.textContent = origTxt; }
    }));
  }

  // ---- TAB 4: LIVE SESSIONS & WS (WITH USER SELECTOR!) ----
  async function renderConnections(body) {
    const qs = connFilterUserId ? ("?userId=" + encodeURIComponent(connFilterUserId)) : "";
    const d = await vApi("/api/_sys/v/connections" + qs);
    const userOpts = '<option value="">All Users (Global)</option>' +
      (d.usersList || []).map((u) => '<option value="' + esc(u.id) + '"' + (u.id === connFilterUserId ? " selected" : "") + '>@' + esc(u.username) + ' (' + esc(u.role) + ')</option>').join("");

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-toolbar" style="margin-bottom:0;">' +
        '<span class="mono muted" style="font-size:11.5px;">FILTER BY USER:</span>' +
        '<select id="rrConnUserSel" style="width:230px;">' + userOpts + '</select>' +
        (connFilterUserId ? '<button type="button" class="btn btn-cyan btn-xs" id="rrConnOpenUw">Open User Workspace</button>' : "") +
      '</div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Live SDK WebSocket Apps (' + d.wsClients.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>App / Token</th><th>Owner</th><th>Node / DB</th><th>IP / Reqs / Cmd</th><th>Action</th></tr></thead><tbody>' +
      (d.wsClients.length ? d.wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong><div class="muted mono" style="font-size:10.5px;">' + esc(c.tokenName) + ' | ' + esc(c.role) + '</div></td><td><button type="button" class="btn btn-ghost btn-xs mono" data-c-user="' + esc(c.ownerId) + '">@' + esc(c.ownerUsername) + '</button></td><td class="mono" style="font-size:11px;">' + esc(c.nodeId) + ' / DB ' + c.db + '</td><td class="mono" style="font-size:11px;">' + esc(c.ip) + ' | ' + c.reqCount + ' reqs' + (c.lastCmd ? ('<div class="muted">Last: ' + esc(c.lastCmd) + '</div>') : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-kick="1" data-oid="' + esc(c.ownerId) + '" data-cid="' + esc(c.connId) + '">Kick</button></td></tr>').join("") : '<tr><td colspan="5" class="muted">No live SDK WebSockets connected.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Browser Sessions (' + d.sessions.length + ') <button type="button" class="btn btn-danger btn-xs" id="rrAdRevNonAdm">Revoke Non-Admin Sessions</button></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>IP / Device</th><th>Last Active</th><th>Action</th></tr></thead><tbody>' +
      d.sessions.map((s) => '<tr><td><strong>@' + esc(s.username) + '</strong> ' + (s.current ? '<span class="rr-adm-badge green">YOU</span>' : "") + '</td><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc(s.ua.slice(0, 64)) + '</div></td><td class="mono" style="font-size:11px;">' + fmtT(s.lastActiveAt) + '</td><td>' + (s.current ? "--" : ('<button type="button" class="btn btn-danger btn-xs" data-srev="' + s.id + '">Revoke</button>')) + '</td></tr>').join("") +
      '</tbody></table></div></div>';

    body.querySelector("#rrConnUserSel").addEventListener("change", (e) => { connFilterUserId = e.target.value; renderConnections(body); });
    const uwBtn = body.querySelector("#rrConnOpenUw");
    if (uwBtn) uwBtn.addEventListener("click", () => { selectedUserId = connFilterUserId; selectedUserSub = "ws"; switchAdminTab("users"); });
    body.querySelectorAll("[data-c-user]").forEach((b) => b.addEventListener("click", () => { selectedUserId = b.getAttribute("data-c-user"); selectedUserSub = "ws"; switchAdminTab("users"); }));
    body.querySelectorAll("[data-kick]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/ws-clients/kick", { method: "POST", body: { ownerId: b.getAttribute("data-oid"), connId: b.getAttribute("data-cid") } });
        notify(r.message); renderConnections(body);
      } catch (e) { notify(e.message, true); b.disabled = false; }
    }));
    body.querySelectorAll("[data-srev]").forEach((b) => b.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/sessions/" + b.getAttribute("data-srev") + "/revoke", { method: "POST" }); notify(r.message); renderConnections(body); }
      catch (e) { notify(e.message, true); }
    }));
    body.querySelector("#rrAdRevNonAdm").addEventListener("click", () => openDialog({ title: "Logout All Non-Admin Users?", message: "Forces every non-admin user to sign in again.", danger: true, okText: "Revoke All", onConfirm: async () => { const r = await vApi("/api/_sys/v/sessions/all_non_admin/revoke", { method: "POST" }); notify(r.message); renderConnections(body); } }));
  }

  // ---- TAB 5: TOKENS & IP FIREWALL ----
  async function renderTokensAndSecurity(body) {
    const [tRes, sRes] = await Promise.all([vApi("/api/_sys/v/tokens"), vApi("/api/_sys/v/security")]);
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global IP Banlist (Your IP: ' + esc(sRes.yourIp) + ') <button type="button" class="btn btn-ghost btn-xs" id="rrAdClrLim">Clear ' + sRes.rateBucketsCount + ' Rate Buckets</button></div>' +
        '<div class="rr-adm-toolbar"><input id="rrAdBanIp" placeholder="IPv4 / IPv6 to ban" style="width:190px;" /><input id="rrAdBanRsn" placeholder="Reason" style="flex:1;min-width:160px;" /><button type="button" class="btn btn-danger btn-sm" id="rrAdBanBtn">Ban IP</button></div>' +
        (sRes.bannedIps.length ? sRes.bannedIps.map((x) => '<div class="spec-row"><span class="mono"><strong>' + esc(x.ip) + '</strong> | ' + esc(x.reason) + '</span><button type="button" class="btn btn-ghost btn-xs" data-unban="' + esc(x.ip) + '">Unban</button></div>').join("") : '<div class="muted" style="font-size:12px;">No globally banned IPs.</div>') +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global API Tokens (' + tRes.tokens.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Owner / Node</th><th>Scope / Uses</th><th>Action</th></tr></thead><tbody>' +
      tRes.tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : "") + '</td><td class="mono">@' + esc(t.ownerUsername) + ' | ' + esc(t.nodeId) + '</td><td class="mono">' + esc(t.role) + ' | DBs ' + esc(t.allowedDbs.join(",")) + ' | ' + t.usageCount + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-tk-act="' + (t.paused ? "resume" : "pause") + '" data-tk-id="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-tk-act="revoke" data-tk-id="' + t.id + '">Revoke</button></div></td></tr>').join("") +
      '</tbody></table></div></div>';
    body.querySelector("#rrAdBanBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/security/ip-ban", { method: "POST", body: { ip: body.querySelector("#rrAdBanIp").value.trim(), reason: body.querySelector("#rrAdBanRsn").value.trim() } }); notify(r.message); renderTokensAndSecurity(body); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrAdClrLim").addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/security/clear-limits", { method: "POST" }); notify(r.message); renderTokensAndSecurity(body); } catch (e) { notify(e.message, true); } });
    body.querySelectorAll("[data-unban]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/security/ip-ban?ip=" + encodeURIComponent(b.getAttribute("data-unban")), { method: "DELETE" }); notify(r.message); renderTokensAndSecurity(body); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tk-act]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/tokens/" + b.getAttribute("data-tk-id") + "/action", { method: "POST", body: { action: b.getAttribute("data-tk-act") } }); notify(r.message); renderTokensAndSecurity(body); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 6: BRIDGES, GITHUB & DLQ ----
  async function renderOps(body) {
    const d = await vApi("/api/_sys/v/ops");
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Snapshots & Ops Maintenance <div class="flex gap-6"><button type="button" class="btn btn-amber btn-xs" data-op="prune_snapshots">Prune Orphaned</button><button type="button" class="btn btn-danger btn-xs" data-op="purge_dlq">Purge DLQ (' + d.dlqs.length + ')</button></div></div>' +
        '<div class="mono" style="font-size:12.5px;">Total Snapshots: <strong>' + d.snapshotsSummary.count + '</strong> | Keys: <strong>' + d.snapshotsSummary.totalKeys + '</strong> | Storage: <strong>' + fmtB(d.snapshotsSummary.totalBytes) + '</strong></div>' +
      '</div>' +
      '<div class="rr-adm-grid2">' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Bridge States (' + d.bridges.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Logical Node</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
        (d.bridges.length ? d.bridges.map((b) => '<tr><td class="mono">' + esc(b.logicalNodeId) + '</td><td><span class="rr-adm-badge">' + esc(b.status) + '</span></td><td><button type="button" class="btn btn-danger btn-xs" data-deact="' + esc(b.logicalNodeId) + '">Abort</button></td></tr>').join("") : '<tr><td colspan="3" class="muted">No bridge states.</td></tr>') +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent GitHub Runs (' + d.ghRuns.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Workflow</th><th>Status</th><th>Keys</th></tr></thead><tbody>' +
        (d.ghRuns.length ? d.ghRuns.map((g) => '<tr><td class="mono">' + esc(g.workflowId || g.githubRunId || "--") + '</td><td><span class="rr-adm-badge ' + (g.status === "online" || g.status === "active" ? "green" : "") + '">' + esc(g.status) + '</span></td><td class="mono">' + Number(g.keysCount || 0) + '</td></tr>').join("") : '<tr><td colspan="3" class="muted">No GitHub runs.</td></tr>') +
        '</tbody></table></div></div>' +
      '</div>';
    body.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: b.getAttribute("data-op") } }); notify(r.message); renderOps(body); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-deact]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: "deactivate_bridge", logicalNodeId: b.getAttribute("data-deact") } }); notify(r.message); renderOps(body); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 7: SUPPORT & SPONSOR ----
  async function renderInbox(body) {
    const [tk, tp] = await Promise.all([vApi("/api/_sys/v/tickets"), vApi("/api/_sys/v/tips")]);
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Support Tickets (' + tk.tickets.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Ticket</th><th>User</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tk.tickets.length ? tk.tickets.map((t) => '<tr><td><strong>' + esc(t.subject) + '</strong><div class="muted mono" style="font-size:11px;">' + esc(t.ticketCode) + ' | ' + esc(t.category) + '</div></td><td class="mono">@' + esc(t.username) + '</td><td><span class="rr-adm-badge">' + esc(t.status) + '</span></td><td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-tk-rep="' + t.id + '" data-tk-sub="' + esc(t.subject) + '" data-tk-msg="' + esc(t.message) + '">Reply</button><button type="button" class="btn btn-danger btn-xs" data-tk-del="' + t.id + '">Del</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No support tickets.</td></tr>') +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Sponsor Tips & UPI Verification (' + tp.tips.length + ') <a href="/api/admin/sponsor/tips/export.csv" class="btn btn-ghost btn-xs">Export CSV</a></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Supporter</th><th>Amount / UTR</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tp.tips.length ? tp.tips.map((x) => '<tr><td><strong>' + esc(x.supporterName || x.username || "Anon") + '</strong><div class="muted" style="font-size:11px;">' + esc(x.note || "") + '</div></td><td class="mono">' + esc(x.currency) + ' ' + x.amount + '<div class="muted">UTR: ' + esc(x.utr || "--") + '</div></td><td><span class="rr-adm-badge ' + (x.status === "verified" ? "green" : x.status === "rejected" ? "red" : "amber") + '">' + esc(x.status) + '</span></td><td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-tip-st="verified" data-tip-id="' + x.id + '">Verify</button><button type="button" class="btn btn-amber btn-xs" data-tip-st="rejected" data-tip-id="' + x.id + '">Reject</button><button type="button" class="btn btn-danger btn-xs" data-tip-del="' + x.id + '">Del</button></div></td></tr>').join("") : '<tr><td colspan="4" class="muted">No sponsor tips yet.</td></tr>') +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-tk-rep]").forEach((b) => b.addEventListener("click", () => openDialog({ title: "Reply: " + b.getAttribute("data-tk-sub"), message: b.getAttribute("data-tk-msg"), inputLabel: "Reply Message", okText: "Send Reply", onConfirm: async (message) => { const r = await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-rep") + "/reply", { method: "POST", body: { message, status: "replied" } }); notify(r.message); renderInbox(body); } })));
    body.querySelectorAll("[data-tk-del]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-del"), { method: "DELETE" }); notify("Ticket deleted"); renderInbox(body); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tip-st]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-id") + "/status", { method: "POST", body: { status: b.getAttribute("data-tip-st") } }); notify("Tip updated"); renderInbox(body); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tip-del]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-del"), { method: "DELETE" }); notify("Tip deleted"); renderInbox(body); } catch (e) { notify(e.message, true); } }));
  }

  // ---- TAB 8: AUDIT, ERRORS & ALERTS ----
  async function renderLogs(body, kindIn) {
    const kind = kindIn || "audit";
    const d = await vApi("/api/_sys/v/logs?kind=" + encodeURIComponent(kind));
    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title"><div class="flex gap-6"><button type="button" class="btn btn-xs ' + (kind === "audit" ? "btn-cyan" : "btn-ghost") + '" data-lk="audit">Audit Logs</button><button type="button" class="btn btn-xs ' + (kind === "errors" ? "btn-cyan" : "btn-ghost") + '" data-lk="errors">Error Tracker</button><button type="button" class="btn btn-xs ' + (kind === "alerts" ? "btn-cyan" : "btn-ghost") + '" data-lk="alerts">Platform Alerts</button></div>' +
        (kind === "errors" ? '<div class="flex gap-6"><button type="button" class="btn btn-ghost btn-xs" id="rrAdResErr">Mark All Resolved</button><button type="button" class="btn btn-danger btn-xs" id="rrAdPrgErr">Purge Errors</button></div>' : "") +
      '</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Tag / Actor</th><th>Details</th>' + (kind === "alerts" ? '<th>Action</th>' : "") + '</tr></thead><tbody>' +
      d.items.map((it) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(it.timestamp || it.createdAt) + '</td><td class="mono"><span class="rr-adm-badge ' + (it.level === "error" || it.statusCode >= 500 || it.severity === "critical" ? "red" : it.level === "warn" || it.severity === "warn" ? "amber" : "") + '">' + esc(it.category || it.source || it.severity) + '</span><div>' + esc(it.actor || (it.ownerUsername ? ("@" + it.ownerUsername) : "") || it.nodeId || "") + '</div></td><td style="font-size:12px;">' + (it.title ? ('<strong>' + esc(it.title) + '</strong>: ') : "") + esc(it.message) + (it.ip ? (' <span class="muted mono">[' + esc(it.ip) + ']</span>') : "") + '</td>' + (kind === "alerts" ? ('<td>' + (it.resolved ? '<span class="rr-adm-badge green">RESOLVED</span>' : ('<button type="button" class="btn btn-cyan btn-xs" data-lg-resal="' + it.id + '">Resolve</button>')) + '</td>') : "") + '</tr>').join("") +
      '</tbody></table></div></div>';
    body.querySelectorAll("[data-lk]").forEach((b) => b.addEventListener("click", () => renderLogs(body, b.getAttribute("data-lk"))));
    body.querySelectorAll("[data-lg-resal]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/alerts/" + b.getAttribute("data-lg-resal") + "/resolve", { method: "POST" }); notify(r.message); renderLogs(body, "alerts"); } catch (e) { notify(e.message, true); } }));
    const rBtn = body.querySelector("#rrAdResErr"); if (rBtn) rBtn.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: false } }); notify(r.message); renderLogs(body, "errors"); } catch (e) { notify(e.message, true); } });
    const pBtn = body.querySelector("#rrAdPrgErr"); if (pBtn) pBtn.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: true } }); notify(r.message); renderLogs(body, "errors"); } catch (e) { notify(e.message, true); } });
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
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;color:#7dd3fc;"><input type="checkbox" id="rrPlReqByo"' + (s.requireByoMongoForSnapshots ? " checked" : "") + ' /> Require User BYO MongoDB for Cloud Snapshots</label>' +
            '<div class="field"><label>Shared Hub Snapshot Fallback Cap (MB)</label><input id="rrPlHubCap" type="number" step="0.5" min="0.5" max="16" value="' + (s.hubSnapshotCapMb || 2) + '" /></div>' +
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
          '<label class="flex items-center gap-8 mb-12" style="cursor:pointer;"><input type="checkbox" id="rrVc2fa"' + (d.require2fa ? " checked" : "") + ' /> Require Telegram/Email 6-Digit 2FA OTP on Every Unlock</label>' +
          (d.envLocked ? '<div class="alert alert-info">Master Vault Passphrase is locked via <code>ADMIN_VAULT_SECRET</code> Render Environment variable.</div>' : (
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
        d.vaultSessions.map((s) => '<div class="spec-row"><span class="mono">@' + esc(s.username) + ' | ' + esc(s.ip) + ' ' + (s.current ? '<span class="rr-adm-badge green">CURRENT</span>' : "") + '</span><span class="muted mono">Expires ' + fmtT(s.expiresAt) + '</span></div>').join("") +
      '</div>';
    body.querySelector("#rrVc2fa").addEventListener("change", async (e) => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "toggle_2fa", require2fa: e.target.checked } }); notify(r.message); }
      catch (err) { notify(err.message, true); }
    });
    const rotBtn = body.querySelector("#rrVcRotBtn");
    if (rotBtn) rotBtn.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "rotate_passphrase", currentPassword: body.querySelector("#rrVcCurPw").value, newVaultSecret: body.querySelector("#rrVcNewSec").value } }); notify(r.message); renderVaultConfig(body); } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrVcCleanBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "db_cleanup" } }); notify(r.message); renderVaultConfig(body); } catch (e) { notify(e.message, true); }
    });
  }

  window.__rrMountVaultPanel = function (boot) {
    csrfNonce = String((boot && boot.csrfNonce) || "");
    expiresAtMs = boot && boot.expiresAt ? new Date(boot.expiresAt).getTime() : (Date.now() + 30 * 60 * 1000);
    selectedUserId = null;
    workbenchNode = null;
    renderShell();
    loadActiveTab();
  };
})();
