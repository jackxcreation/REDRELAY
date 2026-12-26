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
  let selectedUserSub = "account"; // account | infra | ws | tokens | sessions | github | alerts | tickets | storage | quotas
  let workbenchNode = null; // { nodeId, nodeName, ownerId, ownerUsername, db, mode }
  let selectedTicketId = null;
  let connFilterUserId = "";
  let usersQuery = { q: "", filter: "all", page: 1 };
  let tokensQuery = { q: "", page: 1 };
  let ticketsQuery = { status: "all", priority: "all", unread: false, q: "", page: 1 };
  let logsQuery = { kind: "audit", category: "ALL", q: "", actor: "", action: "", from: "", to: "", page: 1 };
  let snapQuery = { logicalNodeId: "", ownerId: "", page: 1 };
  let impState = null; // {active, founderUsername, targetUsername, targetUserId, expiresAt} once checked on open
  let impCheckPending = false;
  let pendingScrollId = null; // palette deep-link target, consumed after next render
  let pendingFocusId = null;
  let lastFocusEl = null;
  let lastApiMs = null;
  let lastLogsItems = [];
  let lastLogsKind = "audit";
  let cachedUsers = []; // last rendered users page, for palette jump (no extra fetch)
  let cachedNodes = []; // last rendered fleet list, for palette jump (no extra fetch)
  let ovHistory = []; // session-only overview samples for sparklines (max 60)
  let ovCounted = false; // count-up runs on first overview render only
  let paletteState = null; // { items, filtered, active } while palette open
  let vaultKeyHandlerOn = false;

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
  const reducedMotion = () => { try { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { return false; } };
  const lsGet = (k) => { try { return window.localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { window.localStorage.setItem(k, v); } catch {} };
  const lowEndOn = () => { const r = document.getElementById("rrAdmOverlay"); return Boolean(r && r.classList.contains("rr-adm-lowend")); };
  const emptyHtml = (msg) => '<div class="rr-adm-empty">' + esc(msg) + '</div>';
  const emptyRow = (cols, msg) => '<tr><td colspan="' + cols + '">' + emptyHtml(msg) + '</td></tr>';
  const skeletonHtml = () =>
    '<div class="rr-adm-skeleton" aria-busy="true" aria-label="Loading">' +
    [92, 68, 80, 54, 74].map((w) => '<div class="rr-adm-skel-line" style="width:' + w + '%;"></div>').join("") +
    '</div>';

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
      el.className = "rr-adm-badge green rr-adm-strip-pill";
      el.textContent = "LIVE SSE | " + tStr;
    } else if (sseState === "polling") {
      el.className = "rr-adm-badge amber rr-adm-strip-pill";
      el.textContent = "SYNC POLL | " + tStr;
    } else {
      el.className = "rr-adm-badge red rr-adm-strip-pill";
      el.textContent = "RECONNECTING | " + tStr;
    }
  }

  function updateApiPill() {
    const el = document.getElementById("rrAdmApiPill");
    if (!el) return;
    el.textContent = lastApiMs === null ? "API --ms" : "API " + lastApiMs + "ms";
  }

  async function vApi(url, opts) {
    const o = opts || {};
    const headers = { "X-Requested-With": "RedRelayUI", "X-Admin-Nonce": csrfNonce };
    if (o.body !== undefined) headers["Content-Type"] = "application/json";
    const t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    let res;
    try {
      res = await fetch(url, {
        method: o.method || "GET",
        credentials: "same-origin",
        headers,
        signal: o.signal,
        body: o.body !== undefined ? JSON.stringify(o.body) : undefined
      });
    } catch (fetchErr) {
      if (!fetchErr || fetchErr.name !== "AbortError") {
        lastApiMs = Math.max(0, Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t0));
        updateApiPill();
      }
      throw fetchErr;
    }
    lastApiMs = Math.max(0, Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t0));
    updateApiPill();
    if (res.status === 404) {
      closeOverlay();
      notify("Admin Vault session expired and auto-locked.", true);
      throw new Error("Vault locked");
    }
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    lastApiMs = Math.max(0, Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) - t0));
    updateApiPill();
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

  // Blob download with the same vault headers + 404 lock behaviour as vApi
  // (CSV / metadata JSON endpoints do not return the vApi JSON envelope).
  async function vDownload(url, fallbackName) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "X-Requested-With": "RedRelayUI", "X-Admin-Nonce": csrfNonce }
    });
    if (res.status === 404) {
      closeOverlay();
      notify("Admin Vault session expired and auto-locked.", true);
      throw new Error("Vault locked");
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data && data.error) || ("HTTP " + res.status));
    }
    const cd = res.headers.get("Content-Disposition") || "";
    const m = cd.match(/filename="?([^";]+)"?/);
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = (m && m[1]) || fallbackName || "redrelay-download";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  const isoToLocalInput = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  };
  const localInputToIso = (v) => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  };

  // ---- VIEW-ONLY IMPERSONATION (Phase 2B backend) ----
  // While impersonating, every vault route except impersonate/stop+status
  // stealth-404s, so status is checked with a raw fetch (vApi would treat a
  // 404 as vault-locked and close the overlay) before any tab load.
  const canImpersonate = (u) => Boolean(u) && !u.isFounder && String(u.role || "user").toLowerCase() !== "admin" && !u.suspended;
  const impersonateBlockReason = (u) => !u ? "Unavailable"
    : u.isFounder ? "Founder-allowlisted users cannot be impersonated"
    : String(u.role || "user").toLowerCase() === "admin" ? "Admin-role users cannot be impersonated"
    : u.suspended ? "Suspended users cannot be impersonated" : "";

  function impCountdownText() {
    if (!impState || !impState.active || !impState.expiresAt) return "";
    const rem = Math.max(0, Math.floor((new Date(impState.expiresAt).getTime() - Date.now()) / 1000));
    return Math.floor(rem / 60) + ":" + String(rem % 60).padStart(2, "0");
  }

  function showImpBanner() {
    const root = document.getElementById("rrAdmOverlay");
    if (!root || !impState || !impState.active) return;
    const old = document.getElementById("rrAdmImpBanner");
    if (old) old.remove();
    const bar = document.createElement("div");
    bar.id = "rrAdmImpBanner";
    bar.className = "rr-adm-imp-banner";
    bar.setAttribute("role", "alert");
    bar.innerHTML =
      '<span>Viewing as <strong>@' + esc(impState.targetUsername || "?") + '</strong> (read-only) - founder @' + esc(impState.founderUsername || "?") +
      ' - expires in <span id="rrAdmImpCount" class="mono">' + esc(impCountdownText()) + '</span>. Vault data routes are blocked until you stop.</span>' +
      '<button type="button" class="btn btn-danger btn-xs" id="rrAdmImpStop">Stop Impersonation</button>';
    const main = root.querySelector(".rr-adm-main");
    const bodyEl = document.getElementById("rrAdmBody");
    if (main && bodyEl) main.insertBefore(bar, bodyEl); else root.appendChild(bar);
    bar.querySelector("#rrAdmImpStop").addEventListener("click", stopImpersonation);
  }

  async function stopImpersonation() {
    try {
      // Dual-auth route: imp cookie + X-Requested-With, or vault nonce (vApi sends both).
      await vApi("/api/_sys/v/impersonate/stop", { method: "POST" });
      impState = { active: false };
      const bar = document.getElementById("rrAdmImpBanner");
      if (bar) bar.remove();
      notify("Impersonation stopped. Vault unlocked data routes restored.");
      if (document.getElementById("rrAdmOverlay")) { startLiveSync(); loadActiveTab(); }
    } catch (e) { notify(e.message, true); }
  }

  async function checkImpersonationOnOpen() {
    impCheckPending = true;
    let active = null;
    try {
      const res = await fetch("/api/_sys/v/impersonate/status", {
        credentials: "same-origin",
        headers: { "X-Requested-With": "RedRelayUI", "X-Admin-Nonce": csrfNonce }
      });
      if (res.ok) {
        const d = await res.json().catch(() => null);
        if (d && d.ok && d.impersonation) active = d.impersonation;
      }
    } catch {}
    impCheckPending = false;
    if (!document.getElementById("rrAdmOverlay")) return;
    impState = active && active.active ? active : { active: false };
    if (impState.active) {
      showImpBanner();
      const bodyEl = document.getElementById("rrAdmBody");
      if (bodyEl) {
        bodyEl.innerHTML = '<div class="rr-adm-card"><div class="rr-adm-card-title">View-Only Impersonation Active</div>' +
          '<p class="muted" style="font-size:12.5px;line-height:1.6;">You are viewing the console as <strong>@' + esc(impState.targetUsername || "?") +
          '</strong> (read-only, expires ' + esc(fmtT(impState.expiresAt)) + '). Vault tabs stay blocked (stealth 404) while impersonating - stop impersonation from the banner above, or close the vault and use the console banner.</p></div>';
      }
      return; // no live sync / tab load: those routes 404 until stopped
    }
    startLiveSync();
    loadActiveTab();
  }

  function startImpersonationDialog(u) {
    openDialog({
      title: "View as @" + u.username + " (read-only)?",
      message: "Opens the console exactly as @" + u.username + " sees it for 15 minutes. All changes are blocked server-side (read-only), sensitive exports/session pages are disabled, and the vault locks its data routes until you stop. Start/stop are audit-logged. The console will reload with a Stop banner.",
      danger: true, okText: "Start View-Only Session", requireTyped: "VIEW",
      onConfirm: async () => {
        const r = await vApi("/api/_sys/v/impersonate", { method: "POST", body: { userId: u.id } });
        notify("Viewing as @" + ((r.target && r.target.username) || u.username) + " (read-only) until " + fmtT(r.expiresAt) + ".");
        closeOverlay();
        window.location.reload();
      }
    });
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
        (opts.requireTyped ? ('<div class="field"><label for="rrAdDlgTyped">Type ' + esc(opts.requireTyped) + ' to confirm</label><input id="rrAdDlgTyped" type="text" autocomplete="off" placeholder="' + esc(opts.requireTyped) + '" /></div>') : "") +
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
    const typedIn = bg.querySelector("#rrAdDlgTyped");
    const typedOk = () => !opts.requireTyped || (typedIn && typedIn.value.trim().toLowerCase() === String(opts.requireTyped).trim().toLowerCase());
    if (okBtn && opts.requireTyped) okBtn.disabled = true;
    if (typedIn && okBtn) {
      typedIn.addEventListener("input", () => { okBtn.disabled = !typedOk(); });
      typedIn.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && typedOk() && !okBtn.disabled) { ev.preventDefault(); okBtn.click(); }
      });
    }
    if (okBtn && opts.onConfirm) {
      okBtn.addEventListener("click", async () => {
        if (!typedOk()) return;
        const val = bg.querySelector("#rrAdDlgIn") ? bg.querySelector("#rrAdDlgIn").value : "";
        const orig = okBtn.textContent;
        okBtn.disabled = true; okBtn.textContent = "Working...";
        try { await opts.onConfirm(val, bg); close(); }
        catch (err) { notify(err.message, true); okBtn.disabled = !typedOk(); okBtn.textContent = orig; }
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
    ["vault", "10. Vault Security & DB"],
    ["mobile_apps", "11. Mobile Apps & Shield"]
  ];
  // ---- SHARED ACTIONS (topbar, overview buttons and command palette) ----
  function gotoTab(tab) {
    selectedUserId = null;
    selectedTicketId = null;
    workbenchNode = null;
    const root = document.getElementById("rrAdmOverlay");
    if (root) root.classList.remove("nav-open");
    switchAdminTab(tab);
  }

  function gotoSection(tab, scrollId, focusId) {
    pendingScrollId = scrollId || null;
    pendingFocusId = focusId || null;
    gotoTab(tab);
  }

  async function lockVault() {
    await vApi("/api/_sys/v/lock", { method: "POST" }).catch(() => {});
    csrfNonce = ""; closeOverlay(); notify("Admin Vault locked.");
  }

  function panicDialog() {
    openDialog({
      title: "Panic Lock All Admin Sessions?",
      message: "Immediately invalidates EVERY elevated Admin Vault session across all browsers.",
      danger: true, okText: "Panic Lock All", requireTyped: "CONFIRM",
      onConfirm: async () => {
        await vApi("/api/_sys/v/panic-lock", { method: "POST" });
        csrfNonce = ""; closeOverlay(); notify("All Admin Vault sessions terminated.");
      }
    });
  }

  function flushHotCacheDialog() {
    openDialog({
      title: "Flush HotCache?",
      message: "Clears the hub in-memory HotCache. Cached reads will be rebuilt from source on demand.",
      danger: true, okText: "Flush HotCache", requireTyped: "CONFIRM",
      onConfirm: async () => {
        const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: "flush_hotcache" } });
        notify(r.message || "HotCache flushed.");
        if (activeTab === "overview") loadActiveTab();
      }
    });
  }

  async function clearRateLimits() {
    try {
      const r = await vApi("/api/_sys/v/security/clear-limits", { method: "POST" });
      notify(r.message || "Rate limits cleared.");
      if (activeTab === "overview" || activeTab === "tokens") loadActiveTab();
    } catch (e) { notify(e.message, true); }
  }

  async function reconcileGitHub() {
    try {
      const r = await vApi("/api/_sys/v/github/reconcile", { method: "POST", body: {} });
      notify(r.message || "GitHub reconcile started.");
      if (activeTab === "ops" || activeTab === "users") loadActiveTab();
    } catch (e) { notify(e.message, true); }
  }

  // ---- COMMAND PALETTE (Ctrl/Cmd+K) ----
  function fuzzyScore(query, text) {
    const q = query.toLowerCase(), t = text.toLowerCase();
    if (!q) return 1;
    let qi = 0, score = 0, prevMatch = -2;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] === q[qi]) {
        score += 1;
        if (ti === prevMatch + 1) score += 2; // consecutive run
        if (ti === 0 || t[ti - 1] === " " || t[ti - 1] === "@" || t[ti - 1] === ".") score += 2; // word start
        prevMatch = ti;
        qi++;
      }
    }
    return qi === q.length ? score : -1;
  }

  function paletteItems() {
    const items = TABS.map(([id, label], i) => ({
      label: "Go to " + label.replace(/^\d+\.\s*/, ""),
      hint: "Tab " + (i + 1),
      run: () => gotoTab(id)
    }));
    items.push(
      { label: "Refresh current tab", hint: "Action", run: () => loadActiveTab() },
      { label: "Flush HotCache", hint: "Action", run: flushHotCacheDialog },
      { label: "Clear Rate Limits", hint: "Action", run: clearRateLimits },
      { label: "Reconcile GitHub", hint: "Action", run: reconcileGitHub },
      { label: "Lock Vault", hint: "Action", run: lockVault },
      { label: "Panic Lock all sessions", hint: "Danger", run: panicDialog },
      { label: "Keyboard shortcuts help", hint: "?", run: openShortcutHelp },
      { label: "Go to Feature Flags", hint: "Platform", run: () => gotoSection("platform", "rrAdmFlagsCard") },
      { label: "Go to Snapshots (Backup / Restore)", hint: "Ops", run: () => gotoSection("ops", "rrAdmSnapshots") },
      { label: "Go to Audit Search", hint: "Logs", run: () => { logsQuery.kind = "audit"; logsQuery.page = 1; gotoSection("logs", "rrAdmLogsCard", "rrLgQ"); } }
    );
    if (impState && impState.active) {
      items.push({ label: "Stop Impersonation (@" + (impState.targetUsername || "?") + ")", hint: "Action", run: stopImpersonation });
    }
    // Jump targets only from lists already rendered this session (no new fetches).
    cachedUsers.forEach((u) => items.push({
      label: "User @" + u.username,
      hint: u.email || "User",
      run: () => { selectedUserId = u.id; selectedUserSub = "account"; selectedTicketId = null; workbenchNode = null; switchAdminTab("users"); }
    }));
    cachedNodes.forEach((n) => items.push({
      label: "Node " + n.nodeName,
      hint: (n.nodeId || "") + (n.ownerUsername ? " | @" + n.ownerUsername : ""),
      run: () => {
        workbenchNode = { nodeId: n.nodeId, nodeName: n.nodeName, ownerId: n.ownerId, ownerUsername: n.ownerUsername, db: 0, mode: "cli" };
        selectedUserId = null; selectedTicketId = null;
        switchAdminTab("nodes");
      }
    }));
    return items;
  }

  function closePalette() {
    const bg = document.getElementById("rrAdmPalette");
    if (bg) bg.remove();
    paletteState = null;
  }

  function renderPaletteList() {
    if (!paletteState) return;
    const list = document.getElementById("rrAdmPaletteList");
    const input = document.getElementById("rrAdmPaletteInput");
    if (!list || !input) return;
    const q = input.value.trim();
    paletteState.filtered = paletteState.items
      .map((it) => ({ it, score: fuzzyScore(q, it.label + " " + it.hint) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.it);
    if (paletteState.active >= paletteState.filtered.length) paletteState.active = Math.max(0, paletteState.filtered.length - 1);
    if (!paletteState.filtered.length) {
      list.innerHTML = emptyHtml("No matching commands.");
      input.removeAttribute("aria-activedescendant");
      return;
    }
    list.innerHTML = paletteState.filtered.map((it, i) =>
      '<div class="rr-adm-palette-item' + (i === paletteState.active ? " active" : "") + '" role="option" id="rrPalItem-' + i + '" aria-selected="' + (i === paletteState.active) + '" data-pal-idx="' + i + '">' +
        '<span>' + esc(it.label) + '</span><span class="rr-adm-palette-hint">' + esc(it.hint) + '</span>' +
      '</div>'
    ).join("");
    input.setAttribute("aria-activedescendant", "rrPalItem-" + paletteState.active);
    const act = list.querySelector(".rr-adm-palette-item.active");
    if (act && act.scrollIntoView) act.scrollIntoView({ block: "nearest" });
    list.querySelectorAll("[data-pal-idx]").forEach((el) => {
      el.addEventListener("click", () => runPaletteItem(Number(el.getAttribute("data-pal-idx"))));
      el.addEventListener("mousemove", () => {
        const i = Number(el.getAttribute("data-pal-idx"));
        if (paletteState && paletteState.active !== i) { paletteState.active = i; renderPaletteList(); }
      });
    });
  }

  function runPaletteItem(i) {
    if (!paletteState) return;
    const it = paletteState.filtered[i];
    closePalette();
    if (it && typeof it.run === "function") it.run();
  }

  function openPalette() {
    if (!document.getElementById("rrAdmOverlay") || document.getElementById("rrAdmDialog")) return;
    closePalette();
    paletteState = { items: paletteItems(), filtered: [], active: 0 };
    const bg = document.createElement("div");
    bg.id = "rrAdmPalette";
    bg.className = "rr-adm-palette-bg";
    bg.innerHTML =
      '<div class="rr-adm-palette" role="dialog" aria-modal="true" aria-label="Command palette">' +
        '<input id="rrAdmPaletteInput" class="rr-adm-palette-input" type="text" autocomplete="off" placeholder="Type a command, tab, user or node..." role="combobox" aria-expanded="true" aria-controls="rrAdmPaletteList" aria-autocomplete="list" />' +
        '<div id="rrAdmPaletteList" class="rr-adm-palette-list" role="listbox" aria-label="Commands"></div>' +
        '<div class="rr-adm-palette-hint"><span class="rr-adm-kbd">↑</span><span class="rr-adm-kbd">↓</span> navigate <span class="rr-adm-kbd">Enter</span> run <span class="rr-adm-kbd">Esc</span> close</div>' +
      '</div>';
    document.body.appendChild(bg);
    const input = bg.querySelector("#rrAdmPaletteInput");
    input.addEventListener("input", () => { if (paletteState) paletteState.active = 0; renderPaletteList(); });
    input.addEventListener("keydown", (ev) => {
      if (!paletteState) return;
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const n = paletteState.filtered.length;
        if (!n) return;
        paletteState.active = (paletteState.active + (ev.key === "ArrowDown" ? 1 : -1) + n) % n;
        renderPaletteList();
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        runPaletteItem(paletteState.active);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closePalette();
      }
    });
    bg.addEventListener("click", (e) => { if (e.target === bg) closePalette(); });
    renderPaletteList();
    setTimeout(() => input.focus(), 20);
  }

  function openShortcutHelp() {
    const rows = [
      ["Ctrl / Cmd + K", "Command palette"],
      ["1 … 9, 0", "Switch to tab 1 … 10"],
      ["/", "Focus search in current tab"],
      ["r", "Refresh current tab"],
      ["?", "This shortcut help"],
      ["Esc", "Close palette / dialog"]
    ];
    openDialog({
      title: "Vault Keyboard Shortcuts",
      extraHtml: rows.map(([k, d]) =>
        '<div class="spec-row"><span><span class="rr-adm-kbd">' + esc(k) + '</span></span><span class="muted">' + esc(d) + '</span></div>'
      ).join("")
    });
  }

  // ---- GLOBAL VAULT SHORTCUTS (registered once per overlay open) ----
  function onVaultKeydown(ev) {
    if (!document.getElementById("rrAdmOverlay")) return;
    const isPaletteKey = (ev.ctrlKey || ev.metaKey) && !ev.altKey && String(ev.key).toLowerCase() === "k";
    if (isPaletteKey) {
      ev.preventDefault();
      if (paletteState) closePalette(); else openPalette();
      return;
    }
    if (ev.key === "Escape") {
      if (paletteState) { ev.preventDefault(); closePalette(); }
      return; // open dialogs handle their own Escape
    }
    if (paletteState || document.getElementById("rrAdmDialog")) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const t = ev.target;
    if (t && (t.isContentEditable || (t.closest && t.closest("input, textarea, select, [contenteditable]")))) return;
    if (/^[0-9]$/.test(ev.key)) {
      const idx = ev.key === "0" ? 9 : Number(ev.key) - 1;
      if (TABS[idx]) { ev.preventDefault(); gotoTab(TABS[idx][0]); }
      return;
    }
    if (ev.key === "/") {
      const body = document.getElementById("rrAdmBody");
      if (!body) return;
      let candidates = body.querySelectorAll('input[type="search"], input[placeholder*="Search" i], input[placeholder*="SCAN" i]');
      if (!candidates.length) candidates = body.querySelectorAll('input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="password"]):not([type="number"]):not([type="file"])');
      for (const el of candidates) {
        if (el.offsetParent !== null && !el.disabled) { ev.preventDefault(); el.focus(); if (el.select) el.select(); return; }
      }
      return;
    }
    if (ev.key === "?") { ev.preventDefault(); openShortcutHelp(); return; }
    if (ev.key === "r" || ev.key === "R") { ev.preventDefault(); loadActiveTab(); }
  }

  function registerVaultKeys() {
    if (vaultKeyHandlerOn) return;
    document.addEventListener("keydown", onVaultKeydown);
    vaultKeyHandlerOn = true;
  }

  function unregisterVaultKeys() {
    if (!vaultKeyHandlerOn) return;
    document.removeEventListener("keydown", onVaultKeydown);
    vaultKeyHandlerOn = false;
  }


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
    unregisterVaultKeys();
    closePalette();
    if (activeAbort) { try { activeAbort.abort(); } catch {} activeAbort = null; }
    if (timerId) { clearInterval(timerId); timerId = null; }
    cachedUsers = [];
    cachedNodes = [];
    impState = null;
    impCheckPending = false;
    pendingScrollId = null;
    pendingFocusId = null;
    lastLogsItems = [];
    ovCache = null;
    ovHistory = [];
    ovCounted = false;
    const el = document.getElementById("rrAdmOverlay"); if (el) el.remove();
    const dlg = document.getElementById("rrAdmDialog"); if (dlg) dlg.remove();
  }

  function applyVaultPrefs(root) {
    if (!root) return;
    const compact = lsGet("rr_vault_density") === "compact";
    const lite = lsGet("rr_vault_lowend") === "1";
    root.classList.toggle("rr-adm-compact", compact);
    root.classList.toggle("rr-adm-lowend", lite);
    const dBtn = root.querySelector("#rrAdmDensityBtn");
    const lBtn = root.querySelector("#rrAdmLiteBtn");
    if (dBtn) dBtn.setAttribute("aria-pressed", String(compact));
    if (lBtn) lBtn.setAttribute("aria-pressed", String(lite));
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
            '<span class="rr-adm-badge green rr-adm-strip-pill" id="rrAdmTimer">VAULT ARMED</span>' +
            '<span class="rr-adm-badge rr-adm-strip-pill" id="rrAdmSyncPill">SYNCING...</span>' +
            '<span class="rr-adm-strip-pill" id="rrAdmApiPill" title="Client-measured vault API round-trip">API --ms</span>' +
          '</div>' +
          '<div class="rr-adm-top-actions">' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmDensityBtn" aria-pressed="false" title="Toggle compact density">Compact</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmLiteBtn" aria-pressed="false" title="Toggle low-end / lite mode (fewer effects)">Lite</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmRefBtn">Refresh</button>' +
            '<button type="button" class="btn btn-amber btn-xs" id="rrAdmLockBtn">Lock</button>' +
            '<button type="button" class="btn btn-danger btn-xs" id="rrAdmPanicBtn">Panic Lock</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrAdmHideBtn">Hide</button>' +
          '</div>' +
        '</header>' +
        '<main class="rr-adm-body" id="rrAdmBody"><div class="muted">Loading encrypted telemetry...</div></main>' +
      '</section>';
    document.body.appendChild(root);

    applyVaultPrefs(root);
    updateApiPill();
    root.addEventListener("click", (e) => {
      const tb = e.target.closest("[data-adm-tab]");
      if (tb) gotoTab(tb.getAttribute("data-adm-tab"));
    });
    root.querySelector("#rrAdmMobBtn").addEventListener("click", () => root.classList.toggle("nav-open"));
    root.querySelector("#rrAdmBackdrop").addEventListener("click", () => root.classList.remove("nav-open"));
    root.querySelector("#rrAdmDensityBtn").addEventListener("click", () => {
      lsSet("rr_vault_density", lsGet("rr_vault_density") === "compact" ? "comfortable" : "compact");
      applyVaultPrefs(root);
    });
    root.querySelector("#rrAdmLiteBtn").addEventListener("click", () => {
      lsSet("rr_vault_lowend", lsGet("rr_vault_lowend") === "1" ? "0" : "1");
      applyVaultPrefs(root);
    });
    root.querySelector("#rrAdmRefBtn").addEventListener("click", () => loadActiveTab());
    root.querySelector("#rrAdmHideBtn").addEventListener("click", closeOverlay);
    root.querySelector("#rrAdmLockBtn").addEventListener("click", lockVault);
    root.querySelector("#rrAdmPanicBtn").addEventListener("click", panicDialog);
    registerVaultKeys();

    timerId = setInterval(() => {
      const el = document.getElementById("rrAdmTimer");
      if (!el) return;
      const rem = Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000));
      el.textContent = "VAULT " + Math.floor(rem / 60) + "m " + String(rem % 60).padStart(2, "0") + "s";
      if (impState && impState.active) {
        const cEl = document.getElementById("rrAdmImpCount");
        if (cEl) cEl.textContent = impCountdownText();
        if (impState.expiresAt && Date.now() >= new Date(impState.expiresAt).getTime()) {
          impState = { active: false };
          const bar = document.getElementById("rrAdmImpBanner");
          if (bar) bar.remove();
          notify("Impersonation expired. Vault data routes restored.");
          startLiveSync();
          loadActiveTab();
        }
      }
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
    if (impCheckPending) return; // status check on open decides banner vs tabs
    if (impState && impState.active && !(opts && opts.force)) return; // data routes 404 while impersonating
    const silent = Boolean(opts && opts.silent);
    if (activeAbort) { try { activeAbort.abort(); } catch {} }
    activeAbort = new AbortController();
    const mySeq = ++renderSeq;
    const sig = activeAbort.signal;

    if (!silent) {
      const animate = !reducedMotion() && !lowEndOn();
      const showSkeleton = () => {
        // Guard: a view-transition callback may fire after the renderer already
        // painted real content for this (or a newer) seq; never clobber it.
        if (mySeq !== renderSeq || body.dataset.rrLoadingSeq !== String(mySeq)) return;
        body.innerHTML = skeletonHtml();
      };
      body.dataset.rrLoadingSeq = String(mySeq);
      if (animate && typeof document.startViewTransition === "function") {
        try { document.startViewTransition(showSkeleton); } catch { showSkeleton(); }
      } else {
        showSkeleton();
      }
      if (animate) {
        body.classList.remove("rr-adm-tab-enter");
        void body.offsetWidth; // restart animation
        body.classList.add("rr-adm-tab-enter");
        const clearEnter = () => body.classList.remove("rr-adm-tab-enter");
        body.addEventListener("animationend", clearEnter, { once: true });
        setTimeout(clearEnter, 600);
      }
    }
    try {
      const guard = () => mySeq === renderSeq;
      if (workbenchNode) await renderNodeWorkbench(body, workbenchNode, sig, guard);
      else if (activeTab === "overview") await renderOverview(body, sig, guard);
      else if (activeTab === "users") { if (selectedUserId) await renderUserWorkspace(body, selectedUserId, sig, guard); else await renderUsers(body, sig, guard); }
      else if (activeTab === "nodes") await renderNodes(body, sig, guard);
      else if (activeTab === "connections") await renderConnections(body, sig, guard);
      else if (activeTab === "tokens") await renderTokensAndSecurity(body, sig, guard);
      else if (activeTab === "ops") await renderOps(body, sig, guard);
      else if (activeTab === "inbox") { if (selectedTicketId) await renderTicketDetail(body, selectedTicketId, sig, guard); else await renderInbox(body, sig, guard); }
      else if (activeTab === "logs") await renderLogs(body, sig, guard);
      else if (activeTab === "platform") await renderPlatform(body, sig, guard);
      else if (activeTab === "vault") await renderVaultConfig(body, sig, guard);
      else if (activeTab === "mobile_apps") await renderMobileApps(body, sig, guard);
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (mySeq !== renderSeq) return;
      body.innerHTML = '<div class="alert alert-err">' + esc(err.message) + '</div>';
    } finally {
      if (body.dataset.rrLoadingSeq === String(mySeq)) delete body.dataset.rrLoadingSeq;
      if (pendingScrollId && mySeq === renderSeq) {
        const target = document.getElementById(pendingScrollId);
        const focusEl = pendingFocusId ? document.getElementById(pendingFocusId) : null;
        pendingScrollId = null;
        pendingFocusId = null;
        if (target) {
          target.scrollIntoView({ behavior: reducedMotion() || lowEndOn() ? "auto" : "smooth", block: "start" });
          target.classList.add("rr-adm-flash");
          setTimeout(() => target.classList.remove("rr-adm-flash"), 1600);
        }
        if (focusEl) setTimeout(() => { try { focusEl.focus(); } catch {} }, 60);
      }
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


  // ---- OVERVIEW SESSION HISTORY (sparklines + first-render count-up) ----
  function pushOvSample(d) {
    const sample = {
      t: Date.now(),
      users: Number(d.kpis.users.total || 0),
      nodesOnline: Number(d.kpis.nodes.online || 0),
      ws: Number(d.kpis.sessions.wsClientsLive || 0),
      tokens: Number(d.kpis.tokens.total || 0),
      alerts: Number(d.kpis.health.openAlerts || 0),
      rssMb: Math.round(Number((d.runtime && d.runtime.rssBytes) || 0) / 1048576)
    };
    const last = ovHistory[ovHistory.length - 1];
    if (last) {
      const same = ["users", "nodesOnline", "ws", "tokens", "alerts", "rssMb"].every((k) => last[k] === sample[k]);
      if (sample.t - last.t < 1000) return;
      if (same && sample.t - last.t < 5000) return; // SSE refresh bursts
    }
    ovHistory.push(sample);
    if (ovHistory.length > 60) ovHistory.splice(0, ovHistory.length - 60);
  }

  function drawSparklines(body) {
    body.querySelectorAll("canvas[data-spark]").forEach((cv) => {
      const key = cv.getAttribute("data-spark");
      const vals = ovHistory.map((x) => Number(x[key] || 0));
      const ctx = cv.getContext && cv.getContext("2d");
      if (!ctx) return;
      const W = cv.width, H = cv.height, pad = 6;
      ctx.clearRect(0, 0, W, H);
      let color = "#22d3ee";
      try { color = window.getComputedStyle(cv).color || color; } catch {}
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3;
      ctx.lineJoin = "round";
      if (vals.length < 2) {
        ctx.beginPath();
        ctx.arc(W / 2, H / 2, 4, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      let min = Math.min(...vals), max = Math.max(...vals);
      if (max === min) { max += 1; min = Math.max(0, min - 1); }
      ctx.beginPath();
      vals.forEach((v, i) => {
        const x = pad + (i / (vals.length - 1)) * (W - pad * 2);
        const y = H - pad - ((v - min) / (max - min)) * (H - pad * 2);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      const lx = W - pad;
      const ly = H - pad - ((vals[vals.length - 1] - min) / (max - min)) * (H - pad * 2);
      ctx.beginPath();
      ctx.arc(lx, ly, 4, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  function countUpKpis(body) {
    if (ovCounted) return;
    ovCounted = true; // first overview render only, never on poll/SSE refresh
    if (reducedMotion() || lowEndOn()) return;
    body.querySelectorAll("[data-cu]").forEach((el) => {
      const target = Number(el.getAttribute("data-cu") || 0);
      const suffix = el.getAttribute("data-cu-suffix") || "";
      if (!Number.isFinite(target) || target <= 0) return;
      const t0 = performance.now(), dur = 650;
      const tick = (now) => {
        if (!el.isConnected) return;
        const p = Math.min(1, (now - t0) / dur);
        const eased = 1 - Math.pow(1 - p, 3);
        el.textContent = Math.round(target * eased) + suffix;
        if (p < 1) requestAnimationFrame(tick);
        else el.textContent = target + suffix;
      };
      requestAnimationFrame(tick);
    });
  }

  // ---- TAB 1: OVERVIEW ----
  async function renderOverview(body, signal, guard) {
    const d = await vApi("/api/_sys/v/overview", { signal });
    if (!guard()) return;
    ovCache = d;
    pushOvSample(d);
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
        '<div class="rr-adm-kpi"><span>Total Users</span><strong data-cu="' + Number(d.kpis.users.total || 0) + '">' + d.kpis.users.total + '</strong><small>+' + d.kpis.users.new24h + ' (24h) | ' + d.kpis.users.suspended + ' banned | ' + d.kpis.users.verified + ' verified</small></div>' +
        '<div class="rr-adm-kpi"><span>Connected Agents</span><strong data-cu="' + Number(d.kpis.nodes.online || 0) + '" data-cu-suffix=" / ' + Number(d.kpis.nodes.total || 0) + '">' + d.kpis.nodes.online + ' / ' + d.kpis.nodes.total + '</strong><small>' + (d.kpis.nodes.stale || 0) + ' stale | T:' + d.kpis.nodes.byRuntime.termux + ' P:' + d.kpis.nodes.byRuntime.pc + ' R:' + d.kpis.nodes.byRuntime.render + ' GH:' + d.kpis.nodes.byRuntime.github + '</small></div>' +
        '<div class="rr-adm-kpi"><span>Live SDK Traffic</span><strong data-cu="' + Number(d.kpis.sessions.wsClientsLive || 0) + '" data-cu-suffix=" SDK WS">' + d.kpis.sessions.wsClientsLive + ' SDK WS</strong><small>' + d.kpis.sessions.browserActive + ' browser | ' + d.kpis.tokens.total + ' tokens</small></div>' +
        '<div class="rr-adm-kpi"><span>Alerts & Inbox</span><strong data-cu="' + Number(d.kpis.health.openAlerts || 0) + '" data-cu-suffix=" Open Alerts">' + d.kpis.health.openAlerts + ' Open Alerts</strong><small>' + d.kpis.health.errors24h + ' errs (24h) | ' + d.kpis.support.open + ' open tickets</small></div>' +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Session History <span class="muted" style="font-size:11px;text-transform:none;">since vault unlock, ' + ovHistory.length + ' sample' + (ovHistory.length === 1 ? "" : "s") + ' (max 60)</span></div>' +
        '<div class="rr-adm-grid2">' +
          [["nodesOnline", "Online nodes"], ["ws", "SDK WS clients"], ["alerts", "Open alerts"], ["rssMb", "Hub RSS (MB)"]].map(([k, lbl]) =>
            '<div class="rr-adm-spark-wrap"><span class="rr-adm-spark-label">' + esc(lbl) + ' · session history</span><canvas data-spark="' + k + '" width="440" height="72" role="img" aria-label="' + esc(lbl) + ' session history sparkline"></canvas></div>'
          ).join("") +
        '</div>' +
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

    drawSparklines(body);
    countUpKpis(body);
    body.querySelectorAll("[data-ov-act]").forEach((btn) => btn.addEventListener("click", async () => {
      const act = btn.getAttribute("data-ov-act");
      if (act === "flush_hotcache") return flushHotCacheDialog();
      if (act === "clear_limits") return clearRateLimits();
      btn.disabled = true;
      try {
        const r = act === "test_bridges" ? await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "test_bridges" } })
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
    cachedUsers = d.users || [];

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
              '<button type="button" class="btn btn-ghost btn-xs" data-u-viewas="' + u.id + '" data-u-name="' + esc(u.username) + '"' + (canImpersonate(u) ? "" : (' disabled title="' + esc(impersonateBlockReason(u)) + '"')) + '>View as user (read-only)</button>' +
              (!u.isFounder ? ('<button type="button" class="btn ' + (u.suspended ? "btn-cyan" : "btn-amber") + ' btn-xs" data-u-act="' + (u.suspended ? "unsuspend" : "suspend") + '" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">' + (u.suspended ? "Unsuspend" : "Suspend") + '</button>') : "") +
              (!u.isFounder ? ('<button type="button" class="btn btn-danger btn-xs" data-u-act="delete_user" data-u-id="' + u.id + '" data-u-name="' + esc(u.username) + '">Delete</button>') : "") +
            '</div></td>' +
          '</tr>'
        ).join("") : emptyRow(5, "No matching users.")) +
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
    body.querySelectorAll("[data-u-viewas]").forEach((b) => b.addEventListener("click", () => {
      startImpersonationDialog({ id: b.getAttribute("data-u-viewas"), username: b.getAttribute("data-u-name") });
    }));
    body.querySelectorAll("[data-u-act]").forEach((b) => b.addEventListener("click", () => {
      const act = b.getAttribute("data-u-act"), id = b.getAttribute("data-u-id"), uname = b.getAttribute("data-u-name");
      if (act === "suspend") {
        return openDialog({ title: "Suspend @" + uname, message: "Logs out user and drops all live nodes/clients.", inputLabel: "Suspension Reason", placeholder: "Policy violation", danger: true, okText: "Suspend", requireTyped: "CONFIRM", onConfirm: async (reason) => { const r = await vApi("/api/_sys/v/users/" + id + "/action", { method: "POST", body: { action: "suspend", reason } }); notify(r.message); loadActiveTab(); } });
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
      ["storage", "I. Storage & Backups"],
      ["quotas", "J. Quotas"]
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
            '<a href="/api/_sys/v/users/' + encodeURIComponent(u.id) + '/diagnostic-report" class="btn btn-cyan btn-xs">Download Redacted Report</a>' +
            '<button type="button" class="btn btn-cyan btn-xs" id="rrUwPushAlert">Push Alert</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrUwViewAs"' + (canImpersonate(u) ? "" : (' disabled title="' + esc(impersonateBlockReason(u)) + '"')) + '>View as user (read-only)</button>' +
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
    const viewAsBtn = body.querySelector("#rrUwViewAs");
    if (viewAsBtn && !viewAsBtn.disabled) viewAsBtn.addEventListener("click", () => startImpersonationDialog(u));
    body.querySelectorAll("[data-uw-sub]").forEach((b) => b.addEventListener("click", () => { selectedUserSub = b.getAttribute("data-uw-sub"); loadActiveTab(); }));
    body.querySelectorAll("[data-uw-role]").forEach((b) => b.addEventListener("click", () => {
      const role = b.getAttribute("data-uw-role");
      openDialog({
        title: (role === "admin" ? "Grant Support Admin to @" : "Remove Support Role from @") + u.username + "?",
        message: role === "admin" ? "This user gains support-admin privileges." : "This user loses support-admin privileges.",
        danger: role === "admin", okText: role === "admin" ? "Grant Admin" : "Remove Role", requireTyped: "CONFIRM",
        onConfirm: async () => { const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: "set_role", role } }); notify(r.message); loadActiveTab(); }
      });
    }));
    body.querySelectorAll("[data-uw-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-uw-act");
      const runAct = async () => {
        const r = await vApi("/api/_sys/v/users/" + u.id + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
        if (r.tempPassword) openDialog({ title: "Temporary Password (Shown Once)", message: "Share securely with @" + u.username + ":", extraHtml: '<div class="rr-adm-pre" style="font-size:15px;color:#34d399;">' + esc(r.tempPassword) + '</div>' });
        loadActiveTab();
      };
      if (act === "force_logout" || act === "reset_password") {
        return openDialog({
          title: (act === "force_logout" ? "Force Logout @" : "Reset Password for @") + u.username + "?",
          message: act === "force_logout" ? "Revokes every browser session for this user immediately." : "Sets a new temporary password and shows it once.",
          danger: true, okText: act === "force_logout" ? "Force Logout" : "Reset Password", requireTyped: "CONFIRM",
          onConfirm: runAct
        });
      }
      b.disabled = true;
      try { await runAct(); } catch (e) { notify(e.message, true); b.disabled = false; }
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
        }).join("") : emptyRow(4, "No nodes linked to this account.")) +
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
        (wsClients.length ? wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong><div class="mono muted" style="font-size:10.5px;">' + esc(c.tokenName) + (c.tokenPrefix ? (' (' + esc(c.tokenPrefix) + ')') : "") + '</div></td><td class="mono" style="font-size:11px;">' + esc(c.nodeId) + ' / DB ' + c.db + ' | ' + esc(c.role) + '</td><td class="mono" style="font-size:11px;">' + c.reqCount + ' reqs / ' + c.errorCount + ' errs | ' + (c.lastWsPingMs != null ? (c.lastWsPingMs + 'ms') : '--') + (c.lastCmd ? ('<div class="muted">Last: ' + esc(c.lastCmd) + '</div>') : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-uw-kick="' + esc(c.connId) + '">Disconnect</button></td></tr>').join("") : emptyRow(4, "No live SDK WebSockets connected.")) +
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
        (tokens.length ? tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : '<span class="rr-adm-badge green">ACTIVE</span>') + '</td><td class="mono" style="font-size:11px;">' + esc(t.nodeId) + ' | ' + esc(t.role) + ' | DB ' + esc((t.allowedDbs || [0]).join(",")) + '</td><td class="mono">' + t.usageCount + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-uw-tk="' + (t.paused ? "resume" : "pause") + '" data-uw-tid="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-uw-tk="revoke" data-uw-tid="' + t.id + '">Revoke</button></div></td></tr>').join("") : emptyRow(4, "No active API tokens.")) +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-tk]").forEach((b) => b.addEventListener("click", async () => {
        const tkAct = b.getAttribute("data-uw-tk"), tkId = b.getAttribute("data-uw-tid");
        const runTk = async () => { const r = await vApi("/api/_sys/v/tokens/" + tkId + "/action", { method: "POST", body: { action: tkAct } }); notify(r.message); loadActiveTab(); };
        if (tkAct === "revoke") {
          return openDialog({ title: "Revoke API Token?", message: "Apps using this token lose access immediately. This cannot be undone.", danger: true, okText: "Revoke Token", requireTyped: "CONFIRM", onConfirm: runTk });
        }
        b.disabled = true;
        try { await runTk(); } catch (e) { notify(e.message, true); b.disabled = false; }
      }));
      return;
    }

    if (selectedUserSub === "sessions") {
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab E: Active Browser Sessions (' + sessions.length + ')</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>IP / Browser</th><th>Created / Last Active / Expiry</th><th>Action</th></tr></thead><tbody>' +
        (sessions.length ? sessions.map((s) => '<tr><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc((s.ua || "").slice(0, 72)) + '</div></td><td class="mono" style="font-size:11px;">Created: ' + fmtT(s.createdAt) + '<div class="muted">Active: ' + fmtT(s.lastActiveAt) + ' | Exp: ' + fmtT(s.expiresAt) + '</div></td><td><button type="button" class="btn btn-danger btn-xs" data-uw-srev="' + s.id + '">Revoke</button></td></tr>').join("") : emptyRow(3, "No active browser sessions.")) +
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
          ((gh.runs || []).length ? gh.runs.map((g) => '<tr><td class="mono" style="font-size:11px;">' + esc(g.workflowRunId || "--") + '<div class="muted">GH #' + esc(g.githubRunId || "--") + '</div></td><td>' + statusPillHtml("STATE", g.status) + (g.conclusion ? (' <span class="rr-adm-badge muted">' + esc(g.conclusion) + '</span>') : "") + (g.errorMessage ? ('<div class="muted" style="font-size:10.5px;">' + esc(g.errorMessage.slice(0, 70)) + '</div>') : "") + '</td><td class="mono">' + g.lastKeysCount + '</td><td class="mono" style="font-size:11px;">' + fmtT(g.startedAt) + '<div class="muted">' + fmtT(g.endedAt) + '</div></td><td>' + (g.runUrl ? ('<a href="' + esc(g.runUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">GitHub</a>') : "--") + '</td></tr>').join("") : emptyRow(5, "No GitHub workflow runs recorded.")) +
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
        (openAlerts.length ? openAlerts.map((a) => '<tr><td><span class="rr-adm-badge ' + (a.severity === "critical" ? "red" : a.severity === "warn" ? "amber" : "") + '">' + esc(a.severity) + '</span><div class="mono muted" style="font-size:10.5px;">' + esc(a.nodeId) + '</div></td><td><strong>' + esc(a.title) + '</strong><div class="muted" style="font-size:11.5px;">' + esc(a.message) + '</div></td><td><button type="button" class="btn btn-cyan btn-xs" data-uw-resal="' + a.id + '">Resolve</button></td></tr>').join("") : emptyRow(3, "No open alerts.")) +
        '</tbody></table></div></div>' +
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent Errors (' + errs.length + ') — Stack Traces Redacted</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Source / HTTP / Code</th><th>Path / Message</th></tr></thead><tbody>' +
        (errs.length ? errs.map((e) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(e.timestamp) + '</td><td class="mono">' + esc(e.source) + ' | ' + e.statusCode + ' | ' + esc(e.code) + '</td><td style="font-size:11.5px;"><span class="mono muted">' + esc(e.path || "") + '</span> ' + esc(e.message) + '</td></tr>').join("") : emptyRow(3, "No recent errors.")) +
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
        (tickets.length ? tickets.map((t) => '<tr><td><strong>' + esc(t.subject) + '</strong><div class="mono muted" style="font-size:11px;">' + esc(t.ticketCode) + ' | ' + esc(t.category) + '</div></td><td><span class="rr-adm-badge">' + esc(t.status) + '</span> <span class="rr-adm-badge ' + (t.priority === "urgent" ? "red" : "muted") + '">' + esc(t.priority) + '</span></td><td class="mono">' + t.messageCount + ' msgs | ' + t.attachmentCount + ' files</td><td><button type="button" class="btn btn-cyan btn-xs" data-uw-opentk="' + t.id + '">Open Thread</button></td></tr>').join("") : emptyRow(4, "No support tickets submitted by this user.")) +
        '</tbody></table></div></div>';
      pane.querySelectorAll("[data-uw-opentk]").forEach((b) => b.addEventListener("click", () => {
        selectedTicketId = b.getAttribute("data-uw-opentk");
        selectedUserId = null;
        switchAdminTab("inbox");
      }));
      return;
    }

    if (selectedUserSub === "quotas") {
      pane.innerHTML = skeletonHtml();
      let qd;
      try {
        qd = await vApi("/api/_sys/v/users/" + encodeURIComponent(u.id) + "/quotas", { signal });
      } catch (e) {
        if (e && e.name === "AbortError") return;
        if (guard()) pane.innerHTML = '<div class="alert alert-err">' + esc(e.message) + '</div>';
        return;
      }
      if (!guard()) return;
      const QFIELDS = [
        { key: "maxNodes", label: "Max Nodes", min: 0, max: 500, usage: (qd.usage && qd.usage.nodes) + " nodes in use" },
        { key: "maxTokens", label: "Max API Tokens", min: 0, max: 1000, usage: (qd.usage && qd.usage.tokens) + " tokens in use" },
        { key: "rateLimitPerMin", label: "Rate Limit / min (per-token ceiling)", min: 10, max: 100000, usage: "per-token ceiling" }
      ];
      pane.innerHTML =
        '<div class="rr-adm-card"><div class="rr-adm-card-title">Tab J: Per-User Quotas for @' + esc(u.username) + '</div>' +
          '<p class="muted" style="font-size:12px;line-height:1.6;">Empty override = global default. Clearing an override (empty the box, then Save) restores the global default for nodes/tokens. ' +
          esc(qd.rateLimitSemantics || "rateLimitPerMin is a per-token ceiling; clearing it does not restore prior per-token rates.") + '</p>' +
          '<div class="rr-adm-table-wrap"><table class="rr-adm-table rr-adm-quota-table"><thead><tr><th>Quota</th><th>Usage</th><th>Effective</th><th>Override</th><th>Global Default</th><th>Edit Override</th><th></th></tr></thead><tbody>' +
          QFIELDS.map((f) => {
            const ov = qd.overrides ? qd.overrides[f.key] : null;
            const gd = qd.globalDefaults ? qd.globalDefaults[f.key] : null;
            const eff = qd.effective ? qd.effective[f.key] : null;
            return '<tr>' +
              '<td><strong>' + esc(f.label) + '</strong><div class="muted mono" style="font-size:10.5px;">' + esc(f.key) + ' | ' + f.min + '..' + f.max + '</div></td>' +
              '<td class="mono">' + esc(f.usage) + '</td>' +
              '<td class="mono"><strong>' + esc(eff === null || eff === undefined ? "--" : eff) + '</strong> <span class="rr-adm-badge ' + (ov !== null && ov !== undefined ? "amber" : "muted") + '">' + (ov !== null && ov !== undefined ? "OVERRIDE" : "GLOBAL") + '</span></td>' +
              '<td class="mono">' + (ov === null || ov === undefined ? '<span class="muted">none</span>' : esc(ov)) + '</td>' +
              '<td class="mono">' + esc(gd === null || gd === undefined ? "--" : gd) + '</td>' +
              '<td><input type="number" class="rr-adm-quota-in mono" data-quota-in="' + f.key + '" min="' + f.min + '" max="' + f.max + '" step="1" value="' + (ov === null || ov === undefined ? "" : esc(ov)) + '" placeholder="global (' + esc(gd) + ')" aria-label="' + esc(f.label) + ' override" /></td>' +
              '<td>' + (ov !== null && ov !== undefined ? ('<button type="button" class="btn btn-ghost btn-xs" data-quota-clear="' + f.key + '">Clear override</button>') : "") + '</td>' +
            '</tr>';
          }).join("") +
          '</tbody></table></div>' +
          '<div class="flex gap-8 mt-10"><button type="button" class="btn btn-cyan btn-sm" id="rrUwQuotaSave">Save Quotas</button>' +
          '<span class="muted" style="font-size:11.5px;">Existing over-limit nodes/tokens are never deleted; limits apply at creation. Lowering the rate ceiling clamps existing tokens immediately.</span></div>' +
        '</div>';
      pane.querySelectorAll("[data-quota-clear]").forEach((b) => b.addEventListener("click", () => {
        const inp = pane.querySelector('[data-quota-in="' + b.getAttribute("data-quota-clear") + '"]');
        if (inp) { inp.value = ""; inp.focus(); }
        notify("Override cleared in the form - press Save Quotas to apply.");
      }));
      pane.querySelector("#rrUwQuotaSave").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const patch = {};
        for (const f of QFIELDS) {
          const inp = pane.querySelector('[data-quota-in="' + f.key + '"]');
          const raw = inp ? inp.value.trim() : "";
          const ov = qd.overrides ? qd.overrides[f.key] : null;
          if (raw === "") {
            if (ov !== null && ov !== undefined) patch[f.key] = null; // clear override
            continue;
          }
          const v = Number(raw);
          if (!Number.isInteger(v) || v < f.min || v > f.max) {
            notify(f.key + " must be an integer " + f.min + ".." + f.max + " or empty to clear.", true);
            if (inp) inp.focus();
            return;
          }
          if (v !== ov) patch[f.key] = v;
        }
        if (!Object.keys(patch).length) { notify("No quota changes to save."); return; }
        btn.disabled = true;
        try {
          const r = await vApi("/api/_sys/v/users/" + encodeURIComponent(u.id) + "/quotas", { method: "POST", body: patch });
          notify((r.message || "Quotas saved.") + (r.clampedTokens ? (" Clamped " + r.clampedTokens + " token rate(s) to the new ceiling.") : ""));
          loadActiveTab();
        } catch (err) { notify(err.message, true); btn.disabled = false; }
      });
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
              requireTyped: err.data.requiresStepUp ? "" : "CONFIRM",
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
            }).join("") : emptyRow(3, "No keys found matching " + pat + ".")) +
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
              danger: true, okText: "Delete Key", requireTyped: "CONFIRM",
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
      const runRp = async () => {
        const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(wb.nodeId) + "/action", { method: "POST", body: { action: act } });
        notify(r.message);
      };
      if (act === "disconnect" || act === "kill_clients") {
        return openDialog({
          title: act === "disconnect" ? "Force Drop Uplink?" : "Kill SDK Clients?",
          message: (act === "disconnect" ? "Drops the agent uplink for " : "Disconnects every SDK client on ") + wb.nodeName + " (@" + wb.ownerUsername + ").",
          danger: true, okText: act === "disconnect" ? "Drop Uplink" : "Kill Clients", requireTyped: "CONFIRM",
          onConfirm: runRp
        });
      }
      b.disabled = true;
      try { await runRp(); } catch (e) { notify(e.message, true); }
      finally { b.disabled = false; }
    }));
  }

  // ---- TAB 3: GLOBAL FLEET (3-STATE AUTHORITATIVE STATUS) ----
  async function renderNodes(body, signal, guard) {
    const d = await vApi("/api/_sys/v/nodes", { signal });
    if (!guard()) return;
    cachedNodes = d.nodes || [];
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
      }).join("") : emptyRow(4, "No nodes registered.")) +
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
      if (act === "disconnect" || act === "kill_clients") {
        return openDialog({
          title: act === "disconnect" ? "Force Drop Uplink?" : "Kill SDK Clients?",
          message: (act === "disconnect" ? "Drops the agent uplink for node " : "Disconnects every SDK client on node ") + nid + ".",
          danger: true, okText: act === "disconnect" ? "Drop Uplink" : "Kill Clients", requireTyped: "CONFIRM",
          onConfirm: async () => {
            const r = await vApi("/api/_sys/v/nodes/" + encodeURIComponent(nid) + "/action", { method: "POST", body: { action: act } });
            notify(r.message); loadActiveTab({ silent: true });
          }
        });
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
      (d.wsClients.length ? d.wsClients.map((c) => '<tr><td><strong>' + esc(c.appName) + '</strong><div class="muted mono" style="font-size:10.5px;">' + esc(c.tokenName) + (c.tokenPrefix ? (' | ' + esc(c.tokenPrefix)) : "") + ' | ' + esc(c.role) + '</div></td><td><button type="button" class="btn btn-ghost btn-xs mono" data-c-user="' + esc(c.ownerId) + '">@' + esc(c.ownerUsername) + '</button></td><td class="mono" style="font-size:11px;">' + esc(c.nodeId) + ' / DB ' + c.db + '</td><td class="mono" style="font-size:11px;">' + esc(c.ip) + ' | ' + c.reqCount + ' reqs / ' + c.errorCount + ' err' + (c.lastCmd ? ('<div class="muted">Last: ' + esc(c.lastCmd) + '</div>') : "") + '</td><td><button type="button" class="btn btn-danger btn-xs" data-kick="1" data-oid="' + esc(c.ownerId) + '" data-cid="' + esc(c.connId) + '">Kick</button></td></tr>').join("") : emptyRow(5, "No live SDK WebSockets connected.")) +
      '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Browser Sessions (' + d.sessions.length + ') <button type="button" class="btn btn-danger btn-xs" id="rrAdRevNonAdm">Revoke Non-Admin Sessions</button></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User</th><th>IP / Device</th><th>Last Active</th><th>Action</th></tr></thead><tbody>' +
      (d.sessions.length ? d.sessions.map((s) => '<tr><td><strong>@' + esc(s.username) + '</strong> ' + (s.current ? '<span class="rr-adm-badge green">YOU</span>' : "") + '</td><td class="mono" style="font-size:11px;">' + esc(s.ip) + '<div class="muted">' + esc(s.ua.slice(0, 64)) + '</div></td><td class="mono" style="font-size:11px;">' + fmtT(s.lastActiveAt) + '</td><td>' + (s.current ? "--" : ('<button type="button" class="btn btn-danger btn-xs" data-srev="' + s.id + '">Revoke</button>')) + '</td></tr>').join("") : emptyRow(4, "No active browser sessions.")) +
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
    body.querySelector("#rrAdRevNonAdm").addEventListener("click", () => openDialog({ title: "Logout All Non-Admin Users?", message: "Forces every non-admin user to sign in again.", danger: true, okText: "Revoke All", requireTyped: "CONFIRM", onConfirm: async () => { const r = await vApi("/api/_sys/v/sessions/all_non_admin/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); } }));
  }

  // ---- TAB 5: TOKENS & IP FIREWALL (SEARCHABLE + PAGINATED) ----
  async function renderTokensAndSecurity(body, signal, guard) {
    const qs = "?q=" + encodeURIComponent(tokensQuery.q) + "&page=" + tokensQuery.page + "&limit=25";
    const [tRes, sRes] = await Promise.all([vApi("/api/_sys/v/tokens" + qs, { signal }), vApi("/api/_sys/v/security", { signal })]);
    if (!guard()) return;

    body.innerHTML =
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global IP Banlist (Your IP: ' + esc(sRes.yourIp) + ') <button type="button" class="btn btn-ghost btn-xs" id="rrAdClrLim">Clear ' + sRes.rateBucketsCount + ' Rate Buckets</button></div>' +
        '<div class="rr-adm-toolbar"><input id="rrAdBanIp" placeholder="IPv4 / IPv6 to ban" style="width:190px;" /><input id="rrAdBanRsn" placeholder="Reason" style="flex:1;min-width:160px;" /><button type="button" class="btn btn-danger btn-sm" id="rrAdBanBtn">Ban IP</button></div>' +
        (sRes.bannedIps.length ? sRes.bannedIps.map((x) => '<div class="spec-row"><span class="mono"><strong>' + esc(x.ip) + '</strong> | ' + esc(x.reason) + '</span><button type="button" class="btn btn-ghost btn-xs" data-unban="' + esc(x.ip) + '">Unban</button></div>').join("") : emptyHtml("No globally banned IPs.")) +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Global API Tokens (' + tRes.pagination.total + ')</div>' +
        '<div class="rr-adm-toolbar"><input id="rrTokQ" value="' + esc(tokensQuery.q) + '" placeholder="Search token prefix, name, nodeId..." style="flex:1;min-width:180px;" /><button type="button" class="btn btn-cyan btn-sm" id="rrTokGo">Search</button></div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Prefix / Name</th><th>Owner / Node</th><th>Scope / Uses</th><th>Action</th></tr></thead><tbody>' +
        (tRes.tokens.length ? tRes.tokens.map((t) => '<tr><td><strong class="mono">' + esc(t.tokenPrefix) + '</strong> ' + esc(t.name) + ' ' + (t.paused ? '<span class="rr-adm-badge amber">PAUSED</span>' : "") + '</td><td class="mono">@' + esc(t.ownerUsername) + ' | ' + esc(t.nodeId) + '</td><td class="mono">' + esc(t.role) + ' | DBs ' + esc(t.allowedDbs.join(",")) + ' | ' + t.usageCount + ' ops</td><td><div class="rr-adm-acts"><button type="button" class="btn btn-ghost btn-xs" data-tk-act="' + (t.paused ? "resume" : "pause") + '" data-tk-id="' + t.id + '">' + (t.paused ? "Resume" : "Pause") + '</button><button type="button" class="btn btn-danger btn-xs" data-tk-act="revoke" data-tk-id="' + t.id + '">Revoke</button></div></td></tr>').join("") : emptyRow(4, "No matching tokens.")) +
        '</tbody></table></div>' +
        renderPagerHtml(tRes.pagination, "tokens") +
      '</div>';

    const runTokSearch = () => { tokensQuery.q = body.querySelector("#rrTokQ").value.trim(); tokensQuery.page = 1; loadActiveTab(); };
    body.querySelector("#rrTokGo").addEventListener("click", runTokSearch);
    body.querySelector("#rrTokQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runTokSearch(); });
    body.querySelectorAll('[data-pg="tokens"]').forEach((b) => b.addEventListener("click", () => { tokensQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelector("#rrAdBanBtn").addEventListener("click", () => {
      const ip = body.querySelector("#rrAdBanIp").value.trim();
      const reason = body.querySelector("#rrAdBanRsn").value.trim();
      if (!ip) return notify("Enter an IP address to ban.", true);
      openDialog({
        title: "Ban IP " + ip + "?",
        message: "Blocks all traffic from this IP at the hub firewall" + (reason ? (" (" + reason + ")") : "") + ".",
        danger: true, okText: "Ban IP", requireTyped: "CONFIRM",
        onConfirm: async () => { const r = await vApi("/api/_sys/v/security/ip-ban", { method: "POST", body: { ip, reason } }); notify(r.message); loadActiveTab(); }
      });
    });
    body.querySelector("#rrAdClrLim").addEventListener("click", clearRateLimits);
    body.querySelectorAll("[data-unban]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/security/ip-ban?ip=" + encodeURIComponent(b.getAttribute("data-unban")), { method: "DELETE" }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tk-act]").forEach((b) => b.addEventListener("click", async () => {
      const tkAct = b.getAttribute("data-tk-act"), tkId = b.getAttribute("data-tk-id");
      const runTk = async () => { const r = await vApi("/api/_sys/v/tokens/" + tkId + "/action", { method: "POST", body: { action: tkAct } }); notify(r.message); loadActiveTab(); };
      if (tkAct === "revoke") {
        return openDialog({ title: "Revoke API Token?", message: "Apps using this token lose access immediately. This cannot be undone.", danger: true, okText: "Revoke Token", requireTyped: "CONFIRM", onConfirm: runTk });
      }
      try { await runTk(); } catch (e) { notify(e.message, true); }
    }));
  }

  // ---- TAB 6: BRIDGES, GITHUB RUNS (CANONICAL SCHEMA) & DLQ ----
  // ---- TAB 6: LIVE BRIDGE BOARD, GH RUNNERS, DLQ & SNAPSHOT CENTER ----
  async function renderOps(body, signal, guard) {
    const snapQs = "?page=" + snapQuery.page + "&limit=25" +
      (snapQuery.logicalNodeId ? "&logicalNodeId=" + encodeURIComponent(snapQuery.logicalNodeId) : "") +
      (snapQuery.ownerId ? "&ownerId=" + encodeURIComponent(snapQuery.ownerId) : "");
    const [opsRes, boardRes, snapRes] = await Promise.allSettled([
      vApi("/api/_sys/v/ops", { signal }),
      vApi("/api/_sys/v/bridge-board", { signal }),
      vApi("/api/_sys/v/snapshots" + snapQs, { signal })
    ]);
    if (opsRes.status === "rejected") throw opsRes.reason;
    if (!guard()) return;
    const d = opsRes.value;
    const liveBridges = boardRes.status === "fulfilled" ? (boardRes.value.liveBridges || []) : null;
    const boardErr = boardRes.status === "rejected" && boardRes.reason && boardRes.reason.name !== "AbortError" ? boardRes.reason.message : null;
    const snapData = snapRes.status === "fulfilled" ? snapRes.value : null;
    const snapErr = snapRes.status === "rejected" && snapRes.reason && snapRes.reason.name !== "AbortError" ? snapRes.reason.message : null;
    const snapshots = snapData ? (snapData.snapshots || []) : [];

    const ghStatus = (g) => String(g.status || "").toLowerCase();
    const ghRunning = d.ghRuns.filter((g) => ["running", "in_progress"].includes(ghStatus(g))).length;
    const ghQueued = d.ghRuns.filter((g) => ["queued", "dispatched", "dispatching"].includes(ghStatus(g))).length;
    const ghLatest = d.ghRuns[0] || null;
    const liveIds = new Set((liveBridges || []).map((b) => b.logicalNodeId));
    const persistedOnly = d.bridges.filter((b) => !liveIds.has(b.logicalNodeId));
    const degradedCount = (liveBridges || []).filter((b) => b.degraded).length;
    const pendingTotal = (liveBridges || []).reduce((n, b) => n + Number(b.pendingCount || 0), 0);

    const bridgeRow = (b, live) => '<tr>' +
      '<td class="mono">' + esc(b.logicalNodeId) + (live ? "" : ' <span class="rr-adm-badge muted">PERSISTED ONLY</span>') +
        (b.ownerId ? ('<div class="muted" style="font-size:10.5px;">owner ' + esc(String(b.ownerId).slice(0, 12)) + '...</div>') : "") + '</td>' +
      '<td>' + statusPillHtml("BRIDGE", b.status) + (live && b.degraded ? ' <span class="rr-adm-badge red">DEGRADED</span>' : "") + '</td>' +
      '<td class="mono" style="font-size:11px;">' + (live ? (esc(b.mode || "--") + (b.durable ? ' <span class="rr-adm-badge green">DURABLE</span>' : ' <span class="rr-adm-badge amber">MEMORY</span>')) : '<span class="muted">--</span>') + '</td>' +
      '<td class="mono" style="font-size:11px;">' + (live ? (Number(b.pendingCount || 0) + ' pending | ' + fmtB(b.pendingBytes || 0) + '<div class="muted">DLQ ' + Number(b.dlqCount || 0) + ' | ops ' + Number(b.opsServed || 0) + '</div>') : '<span class="muted">--</span>') + '</td>' +
      '<td class="mono" style="font-size:11px;">' + (live ? (fmtT(b.startedAt) + (b.reason ? ('<div class="muted">' + esc(b.reason) + '</div>') : "")) : fmtT(b.updatedAt)) + '</td>' +
      '<td><button type="button" class="btn btn-danger btn-xs" data-deact="' + esc(b.logicalNodeId) + '">Abort</button></td>' +
    '</tr>';

    body.innerHTML =
      '<div class="rr-adm-bridge-board">' +
        '<div class="rr-adm-bridge-card"><span>Live Bridges</span><strong>' + (liveBridges === null ? "--" : liveBridges.length) + ' live</strong><small>' +
          (liveBridges === null ? esc("Bridge board unavailable: " + (boardErr || "request failed"))
            : (pendingTotal + ' pending ops | ' + degradedCount + ' degraded | ' + persistedOnly.length + ' persisted-only')) + '</small></div>' +
        '<div class="rr-adm-bridge-card"><span>Dead-Letter Queue</span><strong>' + d.dlqs.length + ' entries</strong><small>' + (d.dlqs.length ? "Purge from Ops Maintenance below" : "Queue clear") + '</small></div>' +
        '<div class="rr-adm-bridge-card"><span>GitHub Runners</span><strong>' + ghRunning + ' running | ' + ghQueued + ' queued</strong><small>' +
          (ghLatest ? ('Latest: ' + esc(ghLatest.status || "--") + (ghLatest.runUrl ? (' - <a href="' + esc(ghLatest.runUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">GH #' + esc(ghLatest.githubRunId || "link") + '</a>') : "") + ' | ' + d.ghRuns.length + ' recent runs')
            : "No recent runs tracked") + '</small></div>' +
        '<div class="rr-adm-bridge-card"><span>Snapshots</span><strong>' + d.snapshotsSummary.count + ' stored</strong><small>' + d.snapshotsSummary.totalKeys + ' keys | ' + fmtB(d.snapshotsSummary.totalBytes) +
          (snapData ? (' | ' + snapData.total + ' generations listed below') : "") + '</small></div>' +
      '</div>' +
      '<div class="rr-adm-card" id="rrAdmBridgeBoard"><div class="rr-adm-card-title">Live Bridge Board' +
        (boardRes.status === "fulfilled" && boardRes.value.observedAt ? (' <span class="muted mono" style="font-size:10.5px;text-transform:none;">observed ' + esc(fmtT(boardRes.value.observedAt)) + '</span>') : "") +
        '</div>' +
        (liveBridges === null
          ? ('<div class="alert alert-err">Live bridge board unavailable: ' + esc(boardErr || "request failed") + '. Persisted bridge states below may be stale.</div>')
          : "") +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Logical Node</th><th>Status</th><th>Mode</th><th>Pending / DLQ</th><th>Started / Updated</th><th>Action</th></tr></thead><tbody>' +
        (((liveBridges || []).length || persistedOnly.length)
          ? (liveBridges || []).map((b) => bridgeRow(b, true)).join("") + persistedOnly.map((b) => bridgeRow(b, false)).join("")
          : emptyRow(6, "No live or persisted bridges.")) +
        '</tbody></table></div></div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Snapshots, GitHub Sync & Ops Maintenance <div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" id="rrOpsGhRec">Reconcile GitHub</button><button type="button" class="btn btn-amber btn-xs" data-op="prune_snapshots">Prune Orphaned</button><button type="button" class="btn btn-danger btn-xs" data-op="purge_dlq">Purge DLQ (' + d.dlqs.length + ')</button></div></div>' +
        '<div class="mono" style="font-size:12.5px;">Total Snapshots: <strong>' + d.snapshotsSummary.count + '</strong> | Keys: <strong>' + d.snapshotsSummary.totalKeys + '</strong> | Storage: <strong>' + fmtB(d.snapshotsSummary.totalBytes) + '</strong></div>' +
      '</div>' +
      '<div class="rr-adm-card" id="rrAdmSnapshots"><div class="rr-adm-card-title">Backup / Restore Center - Snapshot Generations' +
        (snapData ? (' (' + snapData.total + ')') : "") +
        ' <div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" id="rrSnapCapture">Capture Snapshot</button></div></div>' +
        '<div class="rr-adm-toolbar">' +
          '<input id="rrSnapNodeQ" value="' + esc(snapQuery.logicalNodeId) + '" placeholder="Filter logicalNodeId..." style="flex:1;min-width:170px;" />' +
          '<input id="rrSnapOwnerQ" value="' + esc(snapQuery.ownerId) + '" placeholder="Owner ID (for BYO generations)..." style="flex:1;min-width:170px;" />' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrSnapFilter">Filter</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrSnapClear">Clear</button>' +
        '</div>' +
        (snapData && snapData.storageNote ? ('<p class="muted" style="font-size:11.5px;">' + esc(snapData.storageNote) + '</p>') : "") +
        '<p class="muted" style="font-size:11.5px;line-height:1.6;">Retention keeps snapshot <strong>data</strong> only for the latest verified generation per node; older generations are history-only (data pruned) and cannot be restored. Metadata export never includes decrypted records.</p>' +
        (snapData === null
          ? ('<div class="alert alert-err">Snapshot generations unavailable: ' + esc(snapErr || "request failed") + '</div>')
          : ('<div class="rr-adm-table-wrap"><table class="rr-adm-table rr-adm-snap-table"><thead><tr><th>Node / Owner</th><th>Captured</th><th>Generation / State</th><th>Keys / Size / DBs</th><th>Data</th><th>Actions</th></tr></thead><tbody>' +
            (snapshots.length ? snapshots.map((sn, i) => '<tr>' +
              '<td class="mono" style="font-size:11px;">' + esc(sn.logicalNodeId) + '<div class="muted">' + (sn.ownerUsername ? ("@" + esc(sn.ownerUsername)) : esc(sn.ownerId || "--")) + '</div></td>' +
              '<td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(sn.capturedAt) + '</td>' +
              '<td class="mono" style="font-size:11px;">' + esc(String(sn.generationId || "--").slice(0, 18)) +
                '<div class="flex gap-6 wrap mt-6"><span class="rr-adm-badge ' + (sn.complete ? "green" : "amber") + '">' + esc(sn.state || "unknown") + '</span>' +
                (sn.isLatestComplete ? '<span class="rr-adm-badge purple">LATEST COMPLETE</span>' : "") + '</div>' +
                (sn.aggregateSha256 ? ('<div class="muted" style="font-size:10px;">sha256 ' + esc(String(sn.aggregateSha256).slice(0, 16)) + '...</div>') : "") + '</td>' +
              '<td class="mono" style="font-size:11px;">' + Number(sn.keyCount || 0) + ' keys | ' + fmtB(sn.byteSize || 0) +
                '<div class="muted">DBs: ' + esc((sn.dbCoverage || []).join(",") || "--") + (sn.skippedRecords ? (" | skipped " + Number(sn.skippedRecords)) : "") + '</div></td>' +
              '<td>' + (sn.dataRetained
                ? '<span class="rr-adm-badge green">RETAINED</span>'
                : '<span class="rr-adm-badge muted" title="Only the latest verified generation per node keeps its data; this generation was pruned by retention.">PRUNED</span>') + '</td>' +
              '<td><div class="rr-adm-acts">' +
                '<button type="button" class="btn btn-ghost btn-xs" data-snap-capture="' + i + '">Capture</button>' +
                '<button type="button" class="btn btn-amber btn-xs" data-snap-restore="' + i + '"' + (sn.dataRetained ? "" : ' disabled title="Data pruned by retention (only latest verified generation is kept) - not restorable"') + '>Restore</button>' +
                '<button type="button" class="btn btn-ghost btn-xs" data-snap-export="' + i + '">Export metadata</button>' +
              '</div></td>' +
            '</tr>').join("") : emptyRow(6, "No snapshot generations match.")) +
            '</tbody></table></div>' +
            renderPagerHtml({ page: snapData.page, pages: snapData.totalPages, total: snapData.total }, "snaps"))) +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Recent GitHub Runs (' + d.ghRuns.length + ') - ' + ghRunning + ' running, ' + ghQueued + ' queued</div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>WorkflowRunId / GH ID</th><th>Status / Conclusion</th><th>Last Keys</th></tr></thead><tbody>' +
        (d.ghRuns.length ? d.ghRuns.map((g) => '<tr><td class="mono" style="font-size:11px;">' + esc(g.workflowRunId || "--") + '<div class="muted">' + (g.runUrl ? ('<a href="' + esc(g.runUrl) + '" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">GH #' + esc(g.githubRunId || "link") + '</a>') : ('GH #' + esc(g.githubRunId || "--"))) + '</div></td><td>' + statusPillHtml("GH", g.status) + (g.conclusion ? (' <span class="rr-adm-badge muted">' + esc(g.conclusion) + '</span>') : "") + '</td><td class="mono">' + Number(g.lastKeysCount || 0) + '</td></tr>').join("") : emptyRow(3, "No GitHub runs.")) +
        '</tbody></table></div></div>';

    body.querySelector("#rrOpsGhRec").addEventListener("click", reconcileGitHub);
    body.querySelectorAll("[data-op]").forEach((b) => b.addEventListener("click", () => {
      const op = b.getAttribute("data-op");
      const labels = {
        purge_dlq: ["Purge Dead-Letter Queue?", "Permanently deletes every DLQ entry. Failed bridge jobs cannot be replayed afterwards.", "Purge DLQ"],
        prune_snapshots: ["Prune Orphaned Snapshots?", "Deletes snapshot records whose node no longer exists.", "Prune Snapshots"]
      };
      const [title, message, okText] = labels[op] || ["Run Ops Action?", "Proceed with " + op + "?", "Run"];
      openDialog({
        title, message, danger: true, okText, requireTyped: "CONFIRM",
        onConfirm: async () => { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: op } }); notify(r.message); loadActiveTab(); }
      });
    }));
    body.querySelectorAll("[data-deact]").forEach((b) => b.addEventListener("click", () => {
      const logicalNodeId = b.getAttribute("data-deact");
      openDialog({
        title: "Abort Bridge " + logicalNodeId + "?",
        message: "Deactivates this bridge state; in-flight bridge traffic for the node will stop.",
        danger: true, okText: "Abort Bridge", requireTyped: "CONFIRM",
        onConfirm: async () => { const r = await vApi("/api/_sys/v/ops/action", { method: "POST", body: { action: "deactivate_bridge", logicalNodeId } }); notify(r.message); loadActiveTab(); }
      });
    }));

    // ---- Snapshot center wiring ----
    const runSnapFilter = () => {
      snapQuery.logicalNodeId = body.querySelector("#rrSnapNodeQ").value.trim();
      snapQuery.ownerId = body.querySelector("#rrSnapOwnerQ").value.trim();
      snapQuery.page = 1;
      loadActiveTab();
    };
    body.querySelector("#rrSnapFilter").addEventListener("click", runSnapFilter);
    ["#rrSnapNodeQ", "#rrSnapOwnerQ"].forEach((sel) => body.querySelector(sel).addEventListener("keydown", (e) => { if (e.key === "Enter") runSnapFilter(); }));
    body.querySelector("#rrSnapClear").addEventListener("click", () => { snapQuery = { logicalNodeId: "", ownerId: "", page: 1 }; loadActiveTab(); });
    body.querySelectorAll('[data-pg="snaps"]').forEach((b) => b.addEventListener("click", () => { snapQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));

    const captureDialog = (prefill) => openDialog({
      title: "Capture Snapshot",
      message: "Captures a fresh verified snapshot generation for the node. This becomes the retained generation (older data is pruned by retention).",
      inputLabel: "Logical Node ID", inputValue: prefill || "", placeholder: "logicalNodeId",
      okText: "Capture Now",
      onConfirm: async (val) => {
        const logicalNodeId = String(val || "").trim();
        if (!logicalNodeId) throw new Error("logicalNodeId required.");
        const r = await vApi("/api/_sys/v/snapshots/capture", { method: "POST", body: { logicalNodeId } });
        const out = r.result || {};
        notify("Snapshot " + (out.state || "captured") + " for " + logicalNodeId + " (" + Number(out.totalKeys || 0) + " keys" + (out.generationId ? (", gen " + String(out.generationId).slice(0, 18)) : "") + ").");
        loadActiveTab();
      }
    });
    body.querySelector("#rrSnapCapture").addEventListener("click", () => captureDialog(snapQuery.logicalNodeId));
    body.querySelectorAll("[data-snap-capture]").forEach((b) => b.addEventListener("click", () => {
      const sn = snapshots[Number(b.getAttribute("data-snap-capture"))];
      if (sn) captureDialog(sn.logicalNodeId);
    }));
    body.querySelectorAll("[data-snap-export]").forEach((b) => b.addEventListener("click", async () => {
      const sn = snapshots[Number(b.getAttribute("data-snap-export"))];
      if (!sn) return;
      b.disabled = true;
      try {
        const p = new URLSearchParams({ logicalNodeId: sn.logicalNodeId, generationId: sn.generationId });
        if (sn.ownerId) p.set("ownerId", sn.ownerId);
        await vDownload("/api/_sys/v/snapshots/export?" + p.toString(), "snapshot-metadata-" + sn.generationId + ".json");
        notify("Snapshot metadata exported (no decrypted data).");
      } catch (e) { notify(e.message, true); }
      finally { b.disabled = false; }
    }));
    body.querySelectorAll("[data-snap-restore]").forEach((b) => b.addEventListener("click", () => {
      const sn = snapshots[Number(b.getAttribute("data-snap-restore"))];
      if (!sn || !sn.dataRetained) return;
      const extraHtml =
        '<div class="field"><label for="rrSnapTarget">Target Logical Node ID (same owner; must be online)</label>' +
          '<input id="rrSnapTarget" class="mono" value="' + esc(sn.logicalNodeId) + '" /></div>' +
        '<div id="rrSnapForceRow" class="rr-adm-check-row">' +
          '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSnapForce" /> Force: restore without a safety snapshot</label>' +
          '<div id="rrSnapForceWarn" class="muted" style="font-size:11.5px;line-height:1.55;"></div>' +
        '</div>' +
        '<div class="rr-adm-check-row"><label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrSnapClean" checked /> Clean target DBs before restore (cleanTargetDb)</label></div>' +
        '<p class="muted" style="font-size:11.5px;line-height:1.6;">Cross-node restore first captures a safety snapshot of the target automatically. Same-node restore cannot (capturing would overwrite the generation being restored), so it requires Force.</p>';
      const bg = openDialog({
        title: "Restore Snapshot Generation?",
        message: "Restores gen " + String(sn.generationId || "").slice(0, 24) + " of " + sn.logicalNodeId + " (" + Number(sn.keyCount || 0) + " keys, captured " + fmtT(sn.capturedAt) + ") into the target node. This overwrites target data.",
        extraHtml,
        danger: true, okText: "Restore Snapshot", requireTyped: "RESTORE",
        onConfirm: async (_v, dlg) => {
          const targetNodeId = dlg.querySelector("#rrSnapTarget").value.trim();
          const force = dlg.querySelector("#rrSnapForce").checked;
          const cleanTargetDb = dlg.querySelector("#rrSnapClean").checked;
          if (!targetNodeId) throw new Error("Target logicalNodeId required.");
          if (targetNodeId === sn.logicalNodeId && !force) {
            throw new Error("Same-node restore has no safety snapshot. Tick Force to acknowledge, or choose a different target node.");
          }
          let r;
          try {
            r = await vApi("/api/_sys/v/snapshots/restore", {
              method: "POST",
              body: { logicalNodeId: sn.logicalNodeId, targetNodeId, generationId: sn.generationId, confirm: "RESTORE", force, cleanTargetDb }
            });
          } catch (err) {
            // Safety-capture 409s: reveal Force so the operator can acknowledge
            // without retyping RESTORE; dialog stays open via rethrow.
            const row = dlg.querySelector("#rrSnapForceRow");
            if (row) row.style.display = "";
            const warn = dlg.querySelector("#rrSnapForceWarn");
            if (warn && err.data && err.data.safetyCapture) {
              warn.textContent = "Safety capture did not complete: " + JSON.stringify(err.data.safetyCapture) + " Tick Force to restore without it.";
            }
            throw err;
          }
          const out = r.result || {};
          notify("Restore complete: " + Number(out.keysRestored || 0) + " keys into " + targetNodeId + " (failed " + Number(out.failedKeys || 0) + ").");
          loadActiveTab();
          openDialog({
            title: "Restore Result",
            message: "Keys restored: " + Number(out.keysRestored || 0) + " | Failed keys: " + Number(out.failedKeys || 0) +
              " | DBs restored: " + Number(out.dbsRestored || 0) + " | Generation: " + (out.generationId || sn.generationId),
            extraHtml: '<div class="field"><label>Safety Capture</label><div class="rr-adm-pre">' + esc(JSON.stringify(r.safetyCapture || null, null, 2)) + '</div></div>'
          });
        }
      });
      const targetIn = bg.querySelector("#rrSnapTarget");
      const forceRow = bg.querySelector("#rrSnapForceRow");
      const forceWarn = bg.querySelector("#rrSnapForceWarn");
      const syncForceRow = () => {
        const same = targetIn.value.trim() === sn.logicalNodeId;
        forceRow.style.display = same ? "" : "none";
        forceWarn.textContent = same
          ? "Same-node restore: no safety snapshot is possible (capturing current state would replace the generation being restored). Force is required."
          : "";
      };
      targetIn.addEventListener("input", syncForceRow);
      syncForceRow();
    }));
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
        ).join("") : emptyRow(5, "No tickets matching filters.")) +
        '</tbody></table></div>' +
        renderPagerHtml(tk.pagination, "tickets") +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Sponsor Tips & UPI Verification (' + tp.tips.length + ') <a href="/api/admin/sponsor/tips/export.csv" class="btn btn-ghost btn-xs">Export CSV</a></div><div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Supporter</th><th>Amount / UTR</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
      (tp.tips.length ? tp.tips.map((x) => '<tr><td><strong>' + esc(x.supporterName || x.username || "Anon") + '</strong><div class="muted" style="font-size:11px;">' + esc(x.note || "") + '</div></td><td class="mono">' + esc(x.currency) + ' ' + x.amount + '<div class="muted">UTR: ' + esc(x.utr || "--") + '</div></td><td><span class="rr-adm-badge ' + (x.status === "verified" ? "green" : x.status === "rejected" ? "red" : "amber") + '">' + esc(x.status) + '</span></td><td><div class="rr-adm-acts"><button type="button" class="btn btn-cyan btn-xs" data-tip-st="verified" data-tip-id="' + x.id + '">Verify</button><button type="button" class="btn btn-amber btn-xs" data-tip-st="rejected" data-tip-id="' + x.id + '">Reject</button><button type="button" class="btn btn-danger btn-xs" data-tip-del="' + x.id + '">Del</button></div></td></tr>').join("") : emptyRow(4, "No sponsor tips yet.")) +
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
    body.querySelectorAll("[data-tk-del]").forEach((b) => b.addEventListener("click", () => openDialog({ title: "Delete Support Ticket?", message: "Permanently deletes this ticket and its attachments.", danger: true, okText: "Delete", requireTyped: "CONFIRM", onConfirm: async () => { await vApi("/api/_sys/v/tickets/" + b.getAttribute("data-tk-del"), { method: "DELETE" }); notify("Ticket deleted"); loadActiveTab(); } })));
    body.querySelectorAll("[data-tip-st]").forEach((b) => b.addEventListener("click", async () => { try { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-id") + "/status", { method: "POST", body: { status: b.getAttribute("data-tip-st") } }); notify("Tip updated"); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    body.querySelectorAll("[data-tip-del]").forEach((b) => b.addEventListener("click", () => openDialog({
      title: "Delete Sponsor Tip Record?", message: "Permanently deletes this tip / UPI verification record.",
      danger: true, okText: "Delete Tip", requireTyped: "CONFIRM",
      onConfirm: async () => { await vApi("/api/_sys/v/tips/" + b.getAttribute("data-tip-del"), { method: "DELETE" }); notify("Tip deleted"); loadActiveTab(); }
    })));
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
        ).join("") : emptyHtml("No replies yet.")) +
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

  // ---- TAB 8: AUDIT SEARCH (server /audit), ERRORS & ALERTS (/logs) ----
  async function renderLogs(body, signal, guard) {
    const isAudit = logsQuery.kind === "audit";
    const auditParams = () => {
      const p = new URLSearchParams();
      if (logsQuery.q) p.set("q", logsQuery.q);
      if (logsQuery.actor) p.set("actor", logsQuery.actor);
      if (logsQuery.action) p.set("action", logsQuery.action);
      if (logsQuery.category && logsQuery.category !== "ALL") p.set("category", logsQuery.category);
      const fromIso = localInputToIso(logsQuery.from);
      const toIso = localInputToIso(logsQuery.to);
      if (fromIso) p.set("from", fromIso);
      if (toIso) p.set("to", toIso);
      return p;
    };
    let d;
    if (isAudit) {
      const p = auditParams();
      p.set("page", String(logsQuery.page));
      p.set("limit", "35");
      d = await vApi("/api/_sys/v/audit?" + p.toString(), { signal });
    } else {
      const qs = "?kind=" + encodeURIComponent(logsQuery.kind) + "&category=" + encodeURIComponent(logsQuery.category) + "&q=" + encodeURIComponent(logsQuery.q) + "&page=" + logsQuery.page + "&limit=35";
      d = await vApi("/api/_sys/v/logs" + qs, { signal });
    }
    if (!guard()) return;
    lastLogsItems = d.items || [];
    lastLogsKind = logsQuery.kind;
    const auditCats = ["AUTH", "SESSION", "PASSWORD", "DB", "TOKEN", "DEVICE", "CONFIG", "CLI", "BACKUP", "SYSTEM"];

    body.innerHTML =
      '<div class="rr-adm-card" id="rrAdmLogsCard"><div class="rr-adm-card-title"><div class="flex gap-6 wrap"><button type="button" class="btn btn-xs ' + (logsQuery.kind === "audit" ? "btn-cyan" : "btn-ghost") + '" data-lk="audit">Audit Logs</button><button type="button" class="btn btn-xs ' + (logsQuery.kind === "errors" ? "btn-cyan" : "btn-ghost") + '" data-lk="errors">Error Tracker</button><button type="button" class="btn btn-xs ' + (logsQuery.kind === "alerts" ? "btn-cyan" : "btn-ghost") + '" data-lk="alerts">Platform Alerts</button></div>' +
        '<div class="flex gap-6">' +
          (isAudit
            ? '<button type="button" class="btn btn-ghost btn-xs" id="rrLgCsvServer">Export CSV (server, filtered, max 5000)</button>'
            : (lastLogsItems.length ? '<button type="button" class="btn btn-ghost btn-xs" id="rrLgCsv">Export CSV (this page, ' + lastLogsItems.length + ')</button>' : "")) +
          (logsQuery.kind === "errors" ? '<button type="button" class="btn btn-ghost btn-xs" id="rrAdResErr">Mark All Resolved</button><button type="button" class="btn btn-danger btn-xs" id="rrAdPrgErr">Purge Errors</button>' : "") +
        '</div>' +
      '</div>' +
      '<div class="rr-adm-toolbar">' +
        '<input id="rrLgQ" value="' + esc(logsQuery.q) + '" placeholder="Search actor, action, IP, message..." style="flex:1;min-width:180px;" />' +
        (isAudit ? '<select id="rrLgCat" style="width:130px;"><option value="ALL">All Categories</option>' + auditCats.map((c) => '<option value="' + c + '">' + c + '</option>').join("") + '</select>' : "") +
        '<button type="button" class="btn btn-cyan btn-sm" id="rrLgGo">Filter</button>' +
        (isAudit ? '<button type="button" class="btn btn-ghost btn-sm" id="rrLgClear">Clear filters</button>' : "") +
      '</div>' +
      (isAudit
        ? '<div class="rr-adm-audit-filters">' +
            '<div class="field"><label for="rrLgActor">Actor</label><input id="rrLgActor" value="' + esc(logsQuery.actor) + '" placeholder="username contains..." /></div>' +
            '<div class="field"><label for="rrLgAction">Action</label><input id="rrLgAction" value="' + esc(logsQuery.action) + '" placeholder="e.g. admin_flag_toggle" /></div>' +
            '<div class="field"><label for="rrLgFrom">From</label><input id="rrLgFrom" type="datetime-local" value="' + esc(logsQuery.from) + '" /></div>' +
            '<div class="field"><label for="rrLgTo">To</label><input id="rrLgTo" type="datetime-local" value="' + esc(logsQuery.to) + '" /></div>' +
          '</div>'
        : "") +
      '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>Time</th><th>Tag / Actor</th><th>Details</th>' + (logsQuery.kind === "alerts" ? '<th>Action</th>' : "") + '</tr></thead><tbody>' +
      (d.items.length ? d.items.map((it) => '<tr><td class="mono" style="font-size:11px;white-space:nowrap;">' + fmtT(it.timestamp || it.createdAt) + '</td><td class="mono"><span class="rr-adm-badge ' + (it.level === "error" || it.statusCode >= 500 || it.severity === "critical" ? "red" : it.level === "warn" || it.severity === "warn" ? "amber" : "") + '">' + esc(it.category || it.source || it.severity) + '</span><div>' + esc(it.actor || (it.ownerUsername ? ("@" + it.ownerUsername) : "") || it.nodeId || "") + '</div></td><td style="font-size:12px;">' + (it.action ? ('<span class="mono muted">' + esc(it.action) + '</span> ') : "") + (it.title ? ('<strong>' + esc(it.title) + '</strong>: ') : "") + esc(it.message) + (it.nodeId ? (' <span class="muted mono">[' + esc(it.nodeId) + ']</span>') : "") + (it.ip ? (' <span class="muted mono">[' + esc(it.ip) + ']</span>') : "") + '</td>' + (logsQuery.kind === "alerts" ? ('<td>' + (it.resolved ? '<span class="rr-adm-badge green">RESOLVED</span>' : ('<button type="button" class="btn btn-cyan btn-xs" data-lg-resal="' + it.id + '">Resolve</button>')) + '</td>') : "") + '</tr>').join("") : emptyRow(4, "No records found.")) +
      '</tbody></table></div>' +
      renderPagerHtml(d.pagination, "logs") +
      '</div>';

    const catSel = body.querySelector("#rrLgCat");
    if (catSel) catSel.value = logsQuery.category;
    const runLgF = () => {
      logsQuery.q = body.querySelector("#rrLgQ").value.trim();
      if (catSel) logsQuery.category = catSel.value;
      if (isAudit) {
        logsQuery.actor = body.querySelector("#rrLgActor").value.trim();
        logsQuery.action = body.querySelector("#rrLgAction").value.trim();
        logsQuery.from = body.querySelector("#rrLgFrom").value;
        logsQuery.to = body.querySelector("#rrLgTo").value;
        const fromIso = localInputToIso(logsQuery.from);
        const toIso = localInputToIso(logsQuery.to);
        if ((logsQuery.from && !fromIso) || (logsQuery.to && !toIso)) { notify("From/To must be valid dates.", true); return; }
        if (fromIso && toIso && toIso < fromIso) { notify("To must be on/after From.", true); return; }
      }
      logsQuery.page = 1;
      loadActiveTab();
    };
    body.querySelector("#rrLgGo").addEventListener("click", runLgF);
    if (catSel) catSel.addEventListener("change", runLgF);
    ["#rrLgQ", "#rrLgActor", "#rrLgAction"].forEach((sel) => {
      const el = body.querySelector(sel);
      if (el) el.addEventListener("keydown", (e) => { if (e.key === "Enter") runLgF(); });
    });
    const clearBtn = body.querySelector("#rrLgClear");
    if (clearBtn) clearBtn.addEventListener("click", () => {
      logsQuery = { kind: "audit", category: "ALL", q: "", actor: "", action: "", from: "", to: "", page: 1 };
      loadActiveTab();
    });
    body.querySelectorAll("[data-lk]").forEach((b) => b.addEventListener("click", () => { logsQuery.kind = b.getAttribute("data-lk"); logsQuery.page = 1; loadActiveTab(); }));
    body.querySelectorAll('[data-pg="logs"]').forEach((b) => b.addEventListener("click", () => { logsQuery.page = Number(b.getAttribute("data-pg-to")); loadActiveTab(); }));
    body.querySelectorAll("[data-lg-resal]").forEach((b) => b.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/alerts/" + b.getAttribute("data-lg-resal") + "/resolve", { method: "POST" }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } }));
    const rBtn = body.querySelector("#rrAdResErr"); if (rBtn) rBtn.addEventListener("click", async () => { try { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: false } }); notify(r.message); loadActiveTab(); } catch (e) { notify(e.message, true); } });
    const csvServerBtn = body.querySelector("#rrLgCsvServer");
    if (csvServerBtn) csvServerBtn.addEventListener("click", async () => {
      csvServerBtn.disabled = true;
      try {
        const p = auditParams();
        await vDownload("/api/_sys/v/audit/export.csv" + (p.toString() ? "?" + p.toString() : ""), "redrelay-audit-" + Date.now() + ".csv");
        notify("Audit CSV exported (server-side, current filters).");
      } catch (e) { notify(e.message, true); }
      finally { csvServerBtn.disabled = false; }
    });
    const csvBtn = body.querySelector("#rrLgCsv");
    if (csvBtn) csvBtn.addEventListener("click", () => {
      const cols = ["timestamp", "createdAt", "category", "source", "severity", "level", "statusCode", "actor", "ownerUsername", "nodeId", "ip", "title", "message", "id"];
      const cell = (v) => {
        let t = v === null || v === undefined ? "" : String(v);
        if (/^[=+\-@]/.test(t)) t = "'" + t; // spreadsheet formula-injection guard
        return '"' + t.replace(/"/g, '""') + '"';
      };
      const csv = [cols.join(",")].concat(lastLogsItems.map((it) => cols.map((c) => cell(it[c])).join(","))).join("\r\n");
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "redrelay-" + lastLogsKind + "-logs-" + Date.now() + ".csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    });
    const pBtn = body.querySelector("#rrAdPrgErr"); if (pBtn) pBtn.addEventListener("click", () => openDialog({ title: "Purge All Error Logs?", message: "Deletes all ErrorLog entries from MongoDB.", danger: true, okText: "Purge", requireTyped: "CONFIRM", onConfirm: async () => { const r = await vApi("/api/_sys/v/logs/resolve-errors", { method: "POST", body: { purge: true } }); notify(r.message); loadActiveTab(); } }));
  }

  // ---- TAB 9: PLATFORM BROADCAST, POLICY & FEATURE FLAGS ----
  async function renderPlatform(body, signal, guard) {
    const [platRes, flagsRes] = await Promise.allSettled([
      vApi("/api/_sys/v/platform", { signal }),
      vApi("/api/_sys/v/flags", { signal })
    ]);
    if (platRes.status === "rejected") throw platRes.reason;
    if (!guard()) return;
    const d = platRes.value;
    const flags = flagsRes.status === "fulfilled" ? (flagsRes.value.flags || []) : null;
    const flagsErr = flagsRes.status === "rejected" && flagsRes.reason && flagsRes.reason.name !== "AbortError"
      ? flagsRes.reason.message : null;
    const s = d.settings, a = s.announcement || {};
    body.innerHTML =
      '<form id="rrAdPlatForm" class="rr-adm-card"><div class="rr-adm-card-title">Global Platform Announcement & Quotas</div>' +
        '<div class="rr-adm-grid2">' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrPlAnnOn"' + (a.active ? " checked" : "") + ' /> Show Global Console Announcement Banner</label>' +
            '<div class="field"><label>Banner Level</label><select id="rrPlAnnLvl"><option value="info">Info (Cyan)</option><option value="success">Success (Green)</option><option value="warn">Warning (Amber)</option><option value="critical">Critical (Red)</option></select></div>' +
            '<div class="field"><label>Announcement Message</label><textarea id="rrPlAnnMsg" rows="3">' + esc(a.message || "") + '</textarea></div>' +
            '<div class="field"><label>Optional CTA Link</label><input id="rrPlAnnLink" value="' + esc(a.link || "") + '" placeholder="https://..." /></div>' +
            '<div class="rr-adm-grid2">' +
              '<div class="field"><label for="rrPlAnnStarts">Starts At (optional)</label><input id="rrPlAnnStarts" type="datetime-local" value="' + esc(isoToLocalInput(a.startsAt)) + '" /></div>' +
              '<div class="field"><label for="rrPlAnnExpires">Expires At (optional)</label><input id="rrPlAnnExpires" type="datetime-local" value="' + esc(isoToLocalInput(a.expiresAt)) + '" /></div>' +
            '</div>' +
            '<div class="flex gap-8 mb-10"><button type="button" class="btn btn-ghost btn-xs" id="rrPlAnnClearSched">Clear Schedule</button>' +
            '<span class="muted" style="font-size:11.5px;">Empty = unbounded. Banner shows only inside the [starts, expires) window.</span></div>' +
            '<div class="field"><label>Live Preview</label><div id="rrPlAnnPrev" class="rr-adm-announce-preview" data-level="' + esc(a.level || "info") + '">' + esc(a.message || "") + '</div></div>' +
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
            '<p class="muted" style="font-size:11.5px;line-height:1.6;">Maintenance / signups / BYO / announcement toggles here write the same settings fields as the Feature Flags card below. Save this form first if you have unsaved edits, then toggle flags (toggling reloads this tab).</p>' +
          '</div>' +
        '</div>' +
        '<button type="submit" class="btn btn-cyan btn-sm mt-10" id="rrPlSaveBtn">Save & Apply Globally</button>' +
      '</form>' +
      '<div class="rr-adm-card" id="rrAdmFlagsCard"><div class="rr-adm-card-title">Feature Flags</div>' +
        (flags === null
          ? ('<div class="alert alert-err">Feature flags unavailable: ' + esc(flagsErr || "request failed") + '</div>')
          : (flags.length ? flags.map((f) =>
              '<div class="rr-adm-flag-row">' +
                '<div class="rr-adm-flag-main">' +
                  '<div class="flex items-center gap-6 wrap"><strong>' + esc(f.label) + '</strong>' +
                    '<span class="rr-adm-badge ' + (f.value ? "amber" : "muted") + '">' + (f.value ? "ON" : "OFF") + '</span>' +
                    '<span class="mono muted" style="font-size:10.5px;">' + esc(f.key) + ' | default ' + (f.default ? "ON" : "OFF") + '</span></div>' +
                  '<div class="muted" style="font-size:12px;line-height:1.55;">' + esc(f.description) + '</div>' +
                  '<div class="mono muted" style="font-size:10.5px;">' + (f.changedBy
                    ? ("Last changed by @" + esc(f.changedBy) + " at " + esc(fmtT(f.changedAt)))
                    : "Never changed via flags") + '</div>' +
                '</div>' +
                '<label class="rr-adm-switch" title="Toggle ' + esc(f.label) + '">' +
                  '<input type="checkbox" data-flag-key="' + esc(f.key) + '" data-flag-label="' + esc(f.label) + '"' + (f.value ? " checked" : "") + ' aria-label="Toggle ' + esc(f.label) + '" />' +
                  '<span class="rr-adm-switch-track"></span>' +
                '</label>' +
              '</div>'
            ).join("") : emptyHtml("No feature flags registered."))) +
      '</div>';
    body.querySelector("#rrPlAnnLvl").value = a.level || "info";
    const annPrev = body.querySelector("#rrPlAnnPrev");
    const updateAnnPreview = () => {
      const lvl = body.querySelector("#rrPlAnnLvl").value || "info";
      const msg = body.querySelector("#rrPlAnnMsg").value.trim();
      const link = body.querySelector("#rrPlAnnLink").value.trim();
      const on = body.querySelector("#rrPlAnnOn").checked;
      const startsIso = localInputToIso(body.querySelector("#rrPlAnnStarts").value);
      const expiresIso = localInputToIso(body.querySelector("#rrPlAnnExpires").value);
      const now = Date.now();
      let sched = "";
      if (startsIso && now < new Date(startsIso).getTime()) sched = " (scheduled: starts " + fmtT(startsIso) + (expiresIso ? (", expires " + fmtT(expiresIso)) : "") + " - not visible yet)";
      else if (expiresIso && now >= new Date(expiresIso).getTime()) sched = " (expired " + fmtT(expiresIso) + " - not visible)";
      else if (startsIso || expiresIso) sched = " (live in schedule window" + (expiresIso ? (", expires " + fmtT(expiresIso)) : "") + ")";
      annPrev.className = "rr-adm-announce-preview " + lvl;
      annPrev.setAttribute("data-level", lvl);
      annPrev.style.opacity = on && !/not visible/.test(sched) ? "" : "0.45";
      annPrev.textContent = (on ? "" : "(banner off) ") + (msg || "(empty announcement)") + (link ? ("  \u2014  " + link) : "") + sched;
    };
    ["#rrPlAnnMsg", "#rrPlAnnLink"].forEach((sel) => body.querySelector(sel).addEventListener("input", updateAnnPreview));
    ["#rrPlAnnLvl", "#rrPlAnnOn", "#rrPlAnnStarts", "#rrPlAnnExpires"].forEach((sel) => body.querySelector(sel).addEventListener("change", updateAnnPreview));
    body.querySelector("#rrPlAnnClearSched").addEventListener("click", () => {
      body.querySelector("#rrPlAnnStarts").value = "";
      body.querySelector("#rrPlAnnExpires").value = "";
      updateAnnPreview();
    });
    updateAnnPreview();
    body.querySelector("#rrAdPlatForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const startsRaw = body.querySelector("#rrPlAnnStarts").value;
      const expiresRaw = body.querySelector("#rrPlAnnExpires").value;
      const startsAt = localInputToIso(startsRaw);
      const expiresAt = localInputToIso(expiresRaw);
      if ((startsRaw && !startsAt) || (expiresRaw && !expiresAt)) { notify("Announcement schedule dates must be valid.", true); return; }
      if (startsAt && expiresAt && new Date(expiresAt).getTime() <= new Date(startsAt).getTime()) {
        notify("Announcement expiresAt must be after startsAt.", true);
        return;
      }
      const btn = body.querySelector("#rrPlSaveBtn"); btn.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/platform", {
          method: "POST",
          body: {
            announcement: { active: body.querySelector("#rrPlAnnOn").checked, level: body.querySelector("#rrPlAnnLvl").value, message: body.querySelector("#rrPlAnnMsg").value.trim(), link: body.querySelector("#rrPlAnnLink").value.trim(), startsAt, expiresAt },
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
        loadActiveTab();
      } catch (err) { notify(err.message, true); }
      finally { btn.disabled = false; }
    });

    body.querySelectorAll("[data-flag-key]").forEach((inp) => inp.addEventListener("change", () => {
      const key = inp.getAttribute("data-flag-key");
      const label = inp.getAttribute("data-flag-label") || key;
      const desired = inp.checked;
      inp.checked = !desired; // revert until confirmed + saved; tab reload shows truth
      const apply = async () => {
        const r = await vApi("/api/_sys/v/flags/" + encodeURIComponent(key), { method: "POST", body: { value: desired } });
        notify(r.message || ("Flag " + key + " -> " + desired));
        loadActiveTab();
      };
      if (desired && (key === "maintenance_mode" || key === "signups_disabled")) {
        openDialog({
          title: "Enable " + label + "?",
          message: key === "maintenance_mode"
            ? "Maintenance mode immediately returns 503 for all non-founder API traffic. Founders and the vault keep working."
            : "New account registration is blocked immediately until this flag is turned back off.",
          danger: true, okText: "Enable " + label,
          requireTyped: key === "maintenance_mode" ? "CONFIRM" : undefined,
          onConfirm: apply
        });
        return;
      }
      inp.disabled = true;
      apply().catch((err) => { notify(err.message, true); inp.disabled = false; });
    }));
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
          (d.collections.length ? d.collections.map((c) => '<div class="spec-row"><span>' + esc(c.name) + '</span><strong class="mono">' + c.count + '</strong></div>').join("") : emptyHtml("No collections reported.")) +
        '</div>' +
      '</div>' +
      '<div class="rr-adm-card"><div class="rr-adm-card-title">Active Elevated Admin Vault Sessions (' + d.vaultSessions.length + ')</div>' +
        (() => {
          const cur = d.vaultSessions.find((x) => x.current);
          return cur ? ('<div class="muted mono" style="font-size:11.5px;margin-bottom:8px;">Your vault session (@' + esc(cur.username) + ' | ' + esc(cur.ip) + ') expires ' + esc(fmtT(cur.expiresAt)) + '.</div>') : "";
        })() +
        (d.vaultSessions.length ? d.vaultSessions.map((s) => '<div class="spec-row"><span class="mono">@' + esc(s.username) + ' | ' + esc(s.ip) + ' ' + (s.current ? '<span class="rr-adm-badge green">CURRENT</span>' : "") + '</span><div class="flex items-center gap-8"><span class="muted mono">Exp ' + fmtT(s.expiresAt) + '</span>' + (s.current ? "" : ('<button type="button" class="btn btn-danger btn-xs" data-vs-rev="' + s.id + '">Revoke</button>')) + '</div></div>').join("") : emptyHtml("No active vault sessions.")) +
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
    body.querySelector("#rrVcCleanBtn").addEventListener("click", () => openDialog({
      title: "Run Database Cleanup?",
      message: "Prunes expired/stale records across hub collections.",
      danger: true, okText: "Run Cleanup", requireTyped: "CONFIRM",
      onConfirm: async () => { const r = await vApi("/api/_sys/v/vault-config", { method: "POST", body: { action: "db_cleanup" } }); notify(r.message); loadActiveTab(); }
    }));
    body.querySelectorAll("[data-vs-rev]").forEach((b) => b.addEventListener("click", async () => {
      b.disabled = true;
      try { const r = await vApi("/api/_sys/v/vault-sessions/" + b.getAttribute("data-vs-rev") + "/revoke", { method: "POST" }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); b.disabled = false; }
    }));
  }

  let mobileAppsQuery = { q: "", filter: "all" };

  // ---- TAB 11: MOBILE APPS REMOTE CONTROL & DDOS SHIELD ----
  async function renderMobileApps(body, signal, guard) {
    const qs = "?q=" + encodeURIComponent(mobileAppsQuery.q) + "&filter=" + encodeURIComponent(mobileAppsQuery.filter);
    const d = await vApi("/api/_sys/v/mobile-apps" + qs, { signal });
    if (!guard()) return;
    const gp = d.globalPolicy || {};
    const m = gp.maintenance || {};
    const f = gp.features || {};
    const sh = d.ddosShield || { stats: {}, activeTempBans: [] };
    const ws = d.wsStats || {};
    const apps = d.apps || [];

    const bdg = document.getElementById("rrAdmBdg_mobile_apps");
    if (bdg) { bdg.textContent = (ws.totalAppSockets || 0) + " live"; bdg.className = "rr-adm-badge " + ((ws.totalAppSockets || 0) ? "green" : "muted"); }

    body.innerHTML =
      '<div class="rr-adm-kpis">' +
        '<div class="rr-adm-kpi"><span>Live App WebSockets</span><strong>' + Number(ws.totalAppSockets || 0) + ' /ws/app</strong><small>' + Number(ws.uniqueOwnersOnline || 0) + ' users · ' + apps.length + ' registered devices</small></div>' +
        '<div class="rr-adm-kpi"><span>APK Downloads</span><strong>' + Number(gp.apkDownloadsCount || 0) + '</strong><small>Latest v' + esc(gp.latestVersion || "3.2.7") + ' · Min v' + esc(gp.minVersion || "1.0.0") + '</small></div>' +
        '<div class="rr-adm-kpi"><span>DDoS Shield Blocked</span><strong>' + Number((sh.stats && sh.stats.blockedTotal) || 0) + ' reqs</strong><small>Auto-bans: ' + Number((sh.stats && sh.stats.autoBansIssued) || 0) + ' · Active bans: ' + Number(sh.activeTempBansCount || 0) + '</small></div>' +
        '<div class="rr-adm-kpi"><span>Shield Defense Mode</span><strong style="color:' + (sh.underAttackMode ? "#f87171" : "#34d399") + ';">' + (sh.underAttackMode ? "UNDER ATTACK" : "NORMAL SHIELD") + '</strong><small>' + Number(sh.activeIpBuckets || 0) + ' live IP buckets (O(1) RAM)</small></div>' +
      '</div>' +

      '<div class="rr-adm-card"><div class="rr-adm-card-title">DDoS Flood Defense & Instant Broadcast <div class="rr-adm-acts">' +
        '<button type="button" class="btn ' + (sh.underAttackMode ? "btn-danger" : "btn-amber") + ' btn-xs" id="rrMaUnderAtkBtn">' + (sh.underAttackMode ? "Disable Under-Attack Mode" : "Enable Under-Attack Mode (4x Strict)") + '</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" id="rrMaClrBansBtn">Clear Temp Bans (' + Number(sh.activeTempBansCount || 0) + ')</button>' +
        '<button type="button" class="btn btn-cyan btn-xs" id="rrMaBroadcastBtn">Broadcast Alert to ALL Apps</button>' +
      '</div></div>' +
        ((sh.activeTempBans && sh.activeTempBans.length)
          ? sh.activeTempBans.slice(0, 8).map((b) => '<div class="spec-row"><span class="mono"><strong>' + esc(b.ip) + '</strong> · ' + esc(b.reason) + ' · ' + b.hitsWhileBanned + ' dropped · ' + b.remainingSec + 's left</span><button type="button" class="btn btn-ghost btn-xs" data-ma-unban="' + esc(b.ip) + '">Unban</button></div>').join("")
          : '<div class="muted" style="font-size:12px;">Zero flood attackers temp-banned right now. O(1) burst limiter & WS backpressure active.</div>') +
      '</div>' +

      '<form id="rrMaGlobalForm" class="rr-adm-card"><div class="rr-adm-card-title">Global Mobile App Policy, APK Release & Scheduled Maintenance</div>' +
        '<div class="rr-adm-grid2">' +
          '<div>' +
            '<div class="field"><label>APK Download URL (or GitHub Releases URL)</label><input id="rrMaApkUrl" value="' + esc(gp.apkUrl || "") + '" placeholder="https://github.com/.../releases/latest" /></div>' +
            '<div class="rr-adm-grid2"><div class="field"><label>Latest Version</label><input id="rrMaLatVer" value="' + esc(gp.latestVersion || "3.2.7") + '" /></div><div class="field"><label>Min Required Version</label><input id="rrMaMinVer" value="' + esc(gp.minVersion || "1.0.0") + '" /></div></div>' +
            '<div class="field"><label>Release Notes</label><input id="rrMaNotes" value="' + esc(gp.releaseNotes || "") + '" /></div>' +
            '<label class="flex items-center gap-8 mb-8" style="cursor:pointer;"><input type="checkbox" id="rrMaForceUpd"' + (gp.forceUpdate ? " checked" : "") + ' /> Force Update Gate (blocks outdated APKs)</label>' +
            '<label class="flex items-center gap-8 mb-8" style="cursor:pointer;color:#fca5a5;"><input type="checkbox" id="rrMaGlobLock"' + (gp.globalLock ? " checked" : "") + ' /> Global Hard Lock ALL Mobile Apps</label>' +
            '<div class="field"><label>Global Lock Reason</label><input id="rrMaGlobLockRsn" value="' + esc(gp.globalLockReason || "") + '" /></div>' +
          '</div>' +
          '<div>' +
            '<label class="flex items-center gap-8 mb-8" style="cursor:pointer;color:#fbbf24;"><input type="checkbox" id="rrMaMaintOn"' + (m.enabled ? " checked" : "") + ' /> Enable Mobile App Maintenance Window</label>' +
            '<div class="rr-adm-grid2">' +
              '<div class="field"><label>Mode</label><select id="rrMaMaintMode"><option value="banner"' + (m.mode !== "block" ? " selected" : "") + '>Banner Countdown</option><option value="block"' + (m.mode === "block" ? " selected" : "") + '>Full Screen Block</option></select></div>' +
              '<div class="field"><label>Title</label><input id="rrMaMaintTitle" value="' + esc(m.title || "Scheduled Maintenance") + '" /></div>' +
            '</div>' +
            '<div class="field"><label>Maintenance Message</label><input id="rrMaMaintMsg" value="' + esc(m.message || "") + '" /></div>' +
            '<div class="rr-adm-grid2">' +
              '<div class="field"><label>Starts At</label><input id="rrMaMaintStart" type="datetime-local" value="' + esc(isoToLocalInput(m.startsAt)) + '" /></div>' +
              '<div class="field"><label>Ends At</label><input id="rrMaMaintEnd" type="datetime-local" value="' + esc(isoToLocalInput(m.endsAt)) + '" /></div>' +
            '</div>' +
            '<div class="flex gap-10 wrap mt-6" style="font-size:12px;">' +
              '<label class="flex items-center gap-6"><input type="checkbox" id="rrMaFEdge"' + (f.disableLocalEdge ? " checked" : "") + ' /> Disable Local Edge</label>' +
              '<label class="flex items-center gap-6"><input type="checkbox" id="rrMaFCli"' + (f.disableRemoteCli ? " checked" : "") + ' /> Disable CLI</label>' +
              '<label class="flex items-center gap-6"><input type="checkbox" id="rrMaFSw"' + (f.disableDbSwitch ? " checked" : "") + ' /> Disable DB Switch</label>' +
              '<label class="flex items-center gap-6"><input type="checkbox" id="rrMaFRo"' + (f.readOnlyMode ? " checked" : "") + ' /> Read-Only Mode</label>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<button type="submit" class="btn btn-cyan btn-sm mt-10" id="rrMaSaveGlob">Save & Push Live to All Connected Apps</button>' +
      '</form>' +

      '<div class="rr-adm-card"><div class="rr-adm-card-title">Installed & Live User Android Apps (' + apps.length + ')</div>' +
        '<div class="rr-adm-toolbar">' +
          '<input id="rrMaQ" value="' + esc(mobileAppsQuery.q) + '" placeholder="Search @user, phone model, deviceId, IP..." style="flex:1;min-width:180px;" />' +
          '<select id="rrMaFilt" style="width:140px;"><option value="all">All Apps</option><option value="online">WS Online</option><option value="locked">Locked</option><option value="banned">Banned</option></select>' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrMaSearchBtn">Filter</button>' +
        '</div>' +
        '<div class="rr-adm-table-wrap"><table class="rr-adm-table"><thead><tr><th>User / Phone</th><th>WS & Edge Status</th><th>Policy Flags</th><th>Remote Controls</th></tr></thead><tbody>' +
        (apps.length ? apps.map((a) =>
          '<tr>' +
            '<td><strong>@' + esc(a.username) + '</strong> · ' + esc(a.deviceModel) + '<div class="mono muted" style="font-size:10.5px;">' + esc(a.deviceId) + ' | v' + esc(a.appVersion) + ' | ' + esc(a.osVersion) + '</div><div class="mono muted" style="font-size:10.5px;">IP: ' + esc(a.lastIp || "--") + ' | Seen: ' + fmtT(a.lastSeenAt) + '</div></td>' +
            '<td><span class="rr-adm-badge ' + (a.online ? "green" : "muted") + '">' + (a.online ? "WS LIVE" : "OFFLINE") + '</span> <span class="rr-adm-badge ' + (a.edgeRunning ? "green" : "muted") + '">' + (a.edgeRunning ? "EDGE ON" : "EDGE OFF") + '</span>' + (a.batteryPct != null ? (' <span class="rr-adm-badge muted">' + a.batteryPct + '%</span>') : "") + '</td>' +
            '<td>' +
              (a.banned ? '<span class="rr-adm-badge red">BANNED</span> ' : "") +
              (a.locked ? '<span class="rr-adm-badge red">LOCKED</span> ' : "") +
              (a.maintenance && a.maintenance.enabled ? '<span class="rr-adm-badge amber">MAINT</span> ' : "") +
              (!a.banned && !a.locked && !(a.maintenance && a.maintenance.enabled) ? '<span class="rr-adm-badge green">NOMINAL</span>' : "") +
            '</td>' +
            '<td><div class="rr-adm-acts">' +
              '<button type="button" class="btn ' + (a.locked ? "btn-cyan" : "btn-amber") + ' btn-xs" data-ma-act="' + (a.locked ? "unlock" : "lock") + '" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">' + (a.locked ? "Unlock" : "Lock") + '</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-ma-act="maint" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">Maint</button>' +
              '<button type="button" class="btn btn-cyan btn-xs" data-ma-act="alert" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">Alert</button>' +
              '<button type="button" class="btn btn-amber btn-xs" data-ma-act="force_logout" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">Logout</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-ma-act="edge" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">Edge/Cache</button>' +
              '<button type="button" class="btn ' + (a.banned ? "btn-ghost" : "btn-danger") + ' btn-xs" data-ma-act="' + (a.banned ? "unban_device" : "ban_device") + '" data-ma-id="' + a.id + '" data-ma-lbl="' + esc(a.deviceModel) + '">' + (a.banned ? "Unban" : "Ban") + '</button>' +
            '</div></td>' +
          '</tr>'
        ).join("") : emptyRow(4, "No Android app devices registered yet.")) +
        '</tbody></table></div>' +
      '</div>';

    body.querySelector("#rrMaFilt").value = mobileAppsQuery.filter;
    const runMaSearch = () => { mobileAppsQuery.q = body.querySelector("#rrMaQ").value.trim(); mobileAppsQuery.filter = body.querySelector("#rrMaFilt").value; loadActiveTab(); };
    body.querySelector("#rrMaSearchBtn").addEventListener("click", runMaSearch);
    body.querySelector("#rrMaFilt").addEventListener("change", runMaSearch);
    body.querySelector("#rrMaQ").addEventListener("keydown", (e) => { if (e.key === "Enter") runMaSearch(); });

    body.querySelector("#rrMaUnderAtkBtn").addEventListener("click", async () => {
      try {
        const r = await vApi("/api/_sys/v/ddos-shield", { method: "POST", body: { action: "toggle_under_attack", enabled: !sh.underAttackMode } });
        notify(r.message); loadActiveTab();
      } catch (e) { notify(e.message, true); }
    });
    body.querySelector("#rrMaClrBansBtn").addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/ddos-shield", { method: "POST", body: { action: "clear_temp_bans" } }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); }
    });
    body.querySelectorAll("[data-ma-unban]").forEach((b) => b.addEventListener("click", async () => {
      try { const r = await vApi("/api/_sys/v/ddos-shield", { method: "POST", body: { action: "unban_ip", ip: b.getAttribute("data-ma-unban") } }); notify(r.message); loadActiveTab(); }
      catch (e) { notify(e.message, true); }
    }));

    body.querySelector("#rrMaBroadcastBtn").addEventListener("click", () => {
      openDialog({
        title: "Broadcast Instant Alert to ALL Online Android Apps",
        extraHtml:
          '<div class="field"><label>Severity</label><select id="rrMbSev"><option value="info">Info</option><option value="warn">Warning</option><option value="critical">Critical</option></select></div>' +
          '<div class="field"><label>Title</label><input id="rrMbTitle" value="RedRelay Notice" /></div>' +
          '<div class="field"><label>Message</label><textarea id="rrMbMsg" rows="3" placeholder="Message pops instantly on all phones..."></textarea></div>',
        okText: "Broadcast Now",
        onConfirm: async (_v, bg) => {
          const r = await vApi("/api/_sys/v/mobile-apps/broadcast-alert", {
            method: "POST",
            body: { severity: bg.querySelector("#rrMbSev").value, title: bg.querySelector("#rrMbTitle").value.trim(), message: bg.querySelector("#rrMbMsg").value.trim() }
          });
          notify(r.message);
        }
      });
    });

    body.querySelector("#rrMaGlobalForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = body.querySelector("#rrMaSaveGlob"); btn.disabled = true;
      try {
        const r = await vApi("/api/_sys/v/mobile-apps/global-policy", {
          method: "POST",
          body: {
            apkUrl: body.querySelector("#rrMaApkUrl").value.trim(),
            latestVersion: body.querySelector("#rrMaLatVer").value.trim(),
            minVersion: body.querySelector("#rrMaMinVer").value.trim(),
            releaseNotes: body.querySelector("#rrMaNotes").value.trim(),
            forceUpdate: body.querySelector("#rrMaForceUpd").checked,
            globalLock: body.querySelector("#rrMaGlobLock").checked,
            globalLockReason: body.querySelector("#rrMaGlobLockRsn").value.trim(),
            maintenance: {
              enabled: body.querySelector("#rrMaMaintOn").checked,
              mode: body.querySelector("#rrMaMaintMode").value,
              title: body.querySelector("#rrMaMaintTitle").value.trim(),
              message: body.querySelector("#rrMaMaintMsg").value.trim(),
              startsAt: localInputToIso(body.querySelector("#rrMaMaintStart").value),
              endsAt: localInputToIso(body.querySelector("#rrMaMaintEnd").value)
            },
            features: {
              disableLocalEdge: body.querySelector("#rrMaFEdge").checked,
              disableRemoteCli: body.querySelector("#rrMaFCli").checked,
              disableDbSwitch: body.querySelector("#rrMaFSw").checked,
              readOnlyMode: body.querySelector("#rrMaFRo").checked
            }
          }
        });
        notify(r.message); loadActiveTab();
      } catch (err) { notify(err.message, true); }
      finally { btn.disabled = false; }
    });

    body.querySelectorAll("[data-ma-act]").forEach((b) => b.addEventListener("click", async () => {
      const act = b.getAttribute("data-ma-act"), id = b.getAttribute("data-ma-id"), lbl = b.getAttribute("data-ma-lbl");
      if (act === "lock") {
        return openDialog({
          title: "Lock App on " + lbl,
          extraHtml:
            '<div class="field"><label>Lock Reason</label><input id="rrDlRsn" value="Temporarily locked by RedRelay administrator." /></div>' +
            '<div class="field"><label>Auto-Unlock Minutes (optional, 0 = manual)</label><input id="rrDlMin" type="number" value="0" /></div>',
          danger: true, okText: "Lock Now",
          onConfirm: async (_v, bg) => {
            const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", { method: "POST", body: { action: "lock", reason: bg.querySelector("#rrDlRsn").value.trim(), minutes: Number(bg.querySelector("#rrDlMin").value || 0) } });
            notify(r.message); loadActiveTab();
          }
        });
      }
      if (act === "maint") {
        return openDialog({
          title: "Schedule Maintenance on " + lbl,
          extraHtml:
            '<div class="field"><label>Mode</label><select id="rrDmMode"><option value="block">Full Screen Block</option><option value="banner">Top Countdown Banner</option></select></div>' +
            '<div class="field"><label>Message</label><input id="rrDmMsg" value="Scheduled maintenance for your device." /></div>' +
            '<div class="rr-adm-grid2"><div class="field"><label>Starts At</label><input id="rrDmSt" type="datetime-local" /></div><div class="field"><label>Ends At</label><input id="rrDmEn" type="datetime-local" /></div></div>' +
            '<button type="button" class="btn btn-ghost btn-xs mt-6" id="rrDmClr">Clear Maintenance Instead</button>',
          okText: "Apply Maintenance",
          onConfirm: async (_v, bg) => {
            const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", {
              method: "POST",
              body: { action: "schedule_maintenance", mode: bg.querySelector("#rrDmMode").value, message: bg.querySelector("#rrDmMsg").value.trim(), startsAt: localInputToIso(bg.querySelector("#rrDmSt").value), endsAt: localInputToIso(bg.querySelector("#rrDmEn").value) }
            });
            notify(r.message); loadActiveTab();
          }
        });
      }
      if (act === "alert") {
        return openDialog({
          title: "Send Instant Alert to " + lbl,
          extraHtml:
            '<div class="field"><label>Severity</label><select id="rrDaSev"><option value="info">Info</option><option value="warn">Warning</option><option value="critical">Critical</option></select></div>' +
            '<div class="field"><label>Title</label><input id="rrDaTitle" value="RedRelay Support Notice" /></div>' +
            '<div class="field"><label>Message</label><textarea id="rrDaMsg" rows="3"></textarea></div>',
          okText: "Push Alert",
          onConfirm: async (_v, bg) => {
            const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", { method: "POST", body: { action: "send_alert", severity: bg.querySelector("#rrDaSev").value, title: bg.querySelector("#rrDaTitle").value.trim(), message: bg.querySelector("#rrDaMsg").value.trim() } });
            notify(r.message);
          }
        });
      }
      if (act === "edge") {
        return openDialog({
          title: "Remote Edge & App Commands: " + lbl,
          extraHtml:
            '<div class="field"><label>Select Command</label><select id="rrDeCmd">' +
              '<option value="restart_edge">Restart Local Phone Redis</option>' +
              '<option value="stop_edge">Stop Local Phone Redis</option>' +
              '<option value="start_edge">Start Local Phone Redis</option>' +
              '<option value="sync_now">Force Instant Sync</option>' +
              '<option value="clear_cache">Clear App UI Cache</option>' +
              '<option value="force_reconnect">Force WS Reconnect</option>' +
            '</select></div>',
          okText: "Dispatch Live",
          onConfirm: async (_v, bg) => {
            const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", { method: "POST", body: { action: bg.querySelector("#rrDeCmd").value } });
            notify(r.message);
          }
        });
      }
      if (act === "force_logout" || act === "ban_device") {
        return openDialog({
          title: (act === "ban_device" ? "Ban Device " : "Force Logout ") + lbl + "?",
          inputLabel: "Reason", inputValue: act === "ban_device" ? "Abusive or unauthorized device" : "Signed out by administrator",
          danger: true, okText: act === "ban_device" ? "Ban Device" : "Force Logout", requireTyped: "CONFIRM",
          onConfirm: async (reason) => {
            const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", { method: "POST", body: { action: act, reason } });
            notify(r.message); loadActiveTab();
          }
        });
      }
      try {
        const r = await vApi("/api/_sys/v/mobile-apps/" + id + "/action", { method: "POST", body: { action: act } });
        notify(r.message); loadActiveTab();
      } catch (e) { notify(e.message, true); }
    }));
  }

  window.__rrMountVaultPanel = function (boot) {
    csrfNonce = String((boot && boot.csrfNonce) || "");
    expiresAtMs = boot && boot.expiresAt ? new Date(boot.expiresAt).getTime() : (Date.now() + 30 * 60 * 1000);
    selectedUserId = null;
    selectedTicketId = null;
    workbenchNode = null;
    renderShell();
    stopLiveSync(); // restarted by checkImpersonationOnOpen when not impersonating
    checkImpersonationOnOpen();
  };
})();


