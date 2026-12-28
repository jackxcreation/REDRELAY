(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])));
  const toast = (msg, errOrOpts) => (typeof window.toast === "function" ? window.toast(msg, errOrOpts) : null);
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0));
  const fmtDuration = (s) => (typeof window.fmtUptime === "function" ? window.fmtUptime(s) : String(s || 0) + "s");

  function fmtLocalTime(iso) {
    if (!iso) return "—";
    if (window.RRI18n && typeof window.RRI18n.formatDate === "function") {
      return window.RRI18n.formatDate(iso);
    }
    try {
      return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
    } catch {
      return String(iso);
    }
  }

  function tFed(key, fallback) {
    if (window.RRI18n && typeof window.RRI18n.t === "function") {
      const out = window.RRI18n.t(key);
      if (out && out !== key) return out;
    }
    return fallback || key;
  }

  // Strictly RAM-only vault token (held exclusively in memory)
  let _vaultToken = null;
  let _vaultExpiresAtMs = 0;
  let activeSubTab = "overview";
  let userSearchQuery = "";

  function getVaultToken() {
    if (!_vaultToken || Date.now() >= _vaultExpiresAtMs) {
      _vaultToken = null;
      _vaultExpiresAtMs = 0;
      return null;
    }
    return _vaultToken;
  }

  function clearVaultToken() {
    _vaultToken = null;
    _vaultExpiresAtMs = 0;
  }

  async function adminApi(url, opts) {
    const tok = getVaultToken();
    if (!tok) throw new Error("Admin vault locked");
    const o = opts || {};
    const res = await fetch(url, {
      method: o.method || "GET",
      credentials: "same-origin",
      headers: Object.assign(
        { "X-Vault-Token": tok, "X-Requested-With": "RedRelayUI" },
        o.body ? { "Content-Type": "application/json" } : {},
        o.headers || {}
      ),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    const data = await res.json().catch(() => ({ ok: false, error: "Invalid JSON response" }));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || ("HTTP " + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function renderLockedGate(root) {
    root.innerHTML =
      '<div class="card" style="max-width:480px;">' +
        '<div class="card-title"><span>Founder Admin Vault</span><span class="badge b-amber">RAM-ONLY SESSION</span></div>' +
        '<p class="muted text-xs mb-12">Server-verified Founder access required. Session tokens stay strictly in memory and auto-expire.</p>' +
        '<div id="rrAdmGateErr" class="alert alert-err hidden mb-10"></div>' +
        '<form id="rrAdmUnlockForm">' +
          '<div class="field"><label>Founder Vault Secret</label><input id="rrAdmSecret" type="password" autocomplete="off" required placeholder="Enter ADMIN_VAULT_SECRET" /></div>' +
          '<div class="field"><label>TOTP Code (Optional)</label><input id="rrAdmTotp" type="text" class="mono" autocomplete="off" placeholder="6-digit authenticator code if configured" /></div>' +
          '<button type="submit" class="btn btn-block" id="rrAdmUnlockBtn">Unlock Admin Command Center</button>' +
        "</form>" +
      "</div>";

    const form = $("rrAdmUnlockForm");
    const errEl = $("rrAdmGateErr");
    const btn = $("rrAdmUnlockBtn");
    if (form) {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (errEl) errEl.classList.add("hidden");
        if (btn) btn.disabled = true;
        try {
          const res = await fetch("/api/admin/vault/unlock", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
            body: JSON.stringify({
              vaultSecret: $("rrAdmSecret").value,
              totpCode: $("rrAdmTotp").value.trim() || undefined,
              deviceLabel: "Web Console"
            })
          });
          const data = await res.json().catch(() => ({ ok: false, error: "Unlock failed" }));
          if (!res.ok || !data.ok) throw new Error(data.error || "Unlock failed");
          _vaultToken = data.vaultToken;
          _vaultExpiresAtMs = data.expiresAtMs || (Date.now() + 20 * 60 * 1000);
          $("rrAdmSecret").value = "";
          toast("Founder Admin Vault unlocked", { type: "success" });
          loadAdminVaultTab();
        } catch (err) {
          if (errEl) { errEl.textContent = err.message; errEl.classList.remove("hidden"); }
          if (btn) btn.disabled = false;
        }
      });
    }
    const secIn = $("rrAdmSecret");
    if (secIn) secIn.focus();
  }

  async function renderOverviewSection(body) {
    const ov = await adminApi("/api/admin/overview");
    const switches = [
      { key: "maintenanceMode", label: "Maintenance Mode", val: Boolean(ov.switches && ov.switches.maintenanceMode) },
      { key: "signupEnabled", label: "Signups", val: Boolean(ov.switches && ov.switches.signupEnabled) },
      { key: "directPeerEnabled", label: "Direct Peer Mode", val: Boolean(ov.switches && ov.switches.directPeerEnabled) },
      { key: "communityRelaysEnabled", label: "Community Relays", val: ov.switches ? ov.switches.communityRelaysEnabled !== false : true },
      { key: "webrtcP2pEnabled", label: "WebRTC P2P", val: ov.switches ? ov.switches.webrtcP2pEnabled !== false : true }
    ];

    body.innerHTML =
      '<div class="grid grid-4 mb-14">' +
        '<div class="card"><div class="card-title">Hub RSS Memory</div><div class="stat-val">' + esc(fmtBytes(ov.hub && ov.hub.rssBytes)) + '</div><div class="muted text-xs mono">Node ' + esc((ov.hub && ov.hub.nodeVersion) || "") + ' · Up ' + esc(fmtDuration(ov.hub && ov.hub.uptimeSec)) + "</div></div>" +
        '<div class="card"><div class="card-title">Online Nodes</div><div class="stat-val">' + Number((ov.metrics && ov.metrics.onlineNodes) || 0) + '</div><div class="muted text-xs">Active edge uplinks</div></div>' +
        '<div class="card"><div class="card-title">Live App WSS</div><div class="stat-val">' + Number((ov.metrics && ov.metrics.totalWss) || 0) + '</div><div class="muted text-xs mono">' + Number((ov.metrics && ov.metrics.totalWssHub) || 0) + " Hub · " + Number((ov.metrics && ov.metrics.totalWssDirect) || 0) + " Direct</div></div>" +
        '<div class="card"><div class="card-title">Global Ops/s</div><div class="stat-val">' + Number((ov.metrics && ov.metrics.globalOpsPerSec) || 0) + '</div><div class="muted text-xs mono">' + Number(ov.activeVaultSessions || 0) + " vault session(s)</div></div>" +
      "</div>" +
      '<div class="card mb-14">' +
        '<div class="card-title"><span>Live Feature Switches &amp; Emergency Controls</span><span class="badge b-red">HOT-RELOAD</span></div>' +
        '<div class="flex justify-between items-center wrap gap-10">' +
          '<div class="flex gap-8 wrap">' +
            switches.map((sw) => '<button type="button" class="btn btn-sm ' + (sw.val ? "btn-cyan" : "btn-ghost") + '" data-adm-sw="' + esc(sw.key) + '" data-adm-val="' + (sw.val ? "1" : "0") + '">' + esc(sw.label) + ": " + (sw.val ? "ON" : "OFF") + "</button>").join("") +
          "</div>" +
          '<button type="button" class="btn btn-danger btn-sm" id="rrAdmPanicBtn">Panic Lock &amp; Kick All</button>' +
        "</div>" +
      "</div>";

    body.querySelectorAll("[data-adm-sw]").forEach((b) => {
      b.addEventListener("click", async () => {
        const key = b.getAttribute("data-adm-sw");
        const cur = b.getAttribute("data-adm-val") === "1";
        try {
          await adminApi("/api/admin/runtime-config/" + encodeURIComponent(key), { method: "PATCH", body: { value: !cur } });
          toast(key + " updated", { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });

    const panicBtn = $("rrAdmPanicBtn");
    if (panicBtn) {
      panicBtn.addEventListener("click", () => {
        const doPanic = async () => {
          try {
            const res = await adminApi("/api/admin/panic", { method: "POST" });
            toast("Panic lock enabled; kicked " + Number(res.kickedApps || 0) + " session(s)", { type: "warning" });
            loadSubTab();
          } catch (err) { toast(err.message, true); }
        };
        if (typeof window.askConfirm === "function") {
          window.askConfirm({
            title: "Activate Global Panic Lock?",
            message: "Enables Maintenance Mode and disconnects every active Hub, Direct, and Regional Relay client session immediately.",
            btnText: "Panic Lock Now",
            onConfirm: doPanic
          });
        } else {
          doPanic();
        }
      });
    }
  }

  async function renderRuntimeSection(body) {
    const r = await adminApi("/api/admin/runtime-config");
    const configs = r.configs || [];
    body.innerHTML =
      '<div class="card">' +
        '<div class="card-title"><span>Live Runtime Config Editor</span><span class="badge b-purple">' + configs.length + " KEYS</span></div>" +
        '<div class="table-wrap"><table class="table"><thead><tr><th>Setting</th><th>Source</th><th>Effective Value</th><th style="text-align:right;">Actions</th></tr></thead><tbody>' +
        configs.map((c, idx) => {
          const ctrl = c.type === "bool"
            ? '<select data-rc-in="' + idx + '" style="min-width:110px;"><option value="true"' + (c.value === true ? " selected" : "") + '>true</option><option value="false"' + (c.value === false ? " selected" : "") + ">false</option></select>"
            : '<input data-rc-in="' + idx + '" type="' + (c.type === "int" ? "number" : "text") + '" class="mono" value="' + esc(String(c.value ?? "")) + '" style="min-width:180px;" />';
          return "<tr>" +
            '<td><div><strong>' + esc(c.label) + '</strong></div><div class="muted text-xs mono">' + esc(c.key) + " (" + esc(c.env || "") + ")</div></td>" +
            '<td><span class="badge ' + (c.source === "db" ? "b-purple" : c.source === "env" ? "b-cyan" : "") + '">' + esc(c.source === "db" ? "DB OVERRIDE" : String(c.source || "default").toUpperCase()) + "</span></td>" +
            "<td>" + ctrl + "</td>" +
            '<td style="text-align:right;"><div class="flex gap-6 wrap" style="justify-content:flex-end;">' +
              '<button type="button" class="btn btn-xs" data-rc-save="' + idx + '">Save</button>' +
              (c.source === "db" ? '<button type="button" class="btn btn-ghost btn-xs" data-rc-reset="' + idx + '">Reset</button>' : "") +
            "</div></td>" +
          "</tr>";
        }).join("") +
        "</tbody></table></div>" +
      "</div>";

    body.querySelectorAll("[data-rc-save]").forEach((b) => {
      b.addEventListener("click", async () => {
        const c = configs[Number(b.getAttribute("data-rc-save"))];
        const inp = body.querySelector('[data-rc-in="' + b.getAttribute("data-rc-save") + '"]');
        if (!c || !inp) return;
        const val = c.type === "bool" ? inp.value === "true" : (c.type === "int" ? Number(inp.value) : inp.value);
        try {
          await adminApi("/api/admin/runtime-config/" + encodeURIComponent(c.key), { method: "PATCH", body: { value: val } });
          toast("Saved " + c.key, { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });

    body.querySelectorAll("[data-rc-reset]").forEach((b) => {
      b.addEventListener("click", async () => {
        const c = configs[Number(b.getAttribute("data-rc-reset"))];
        if (!c) return;
        try {
          await adminApi("/api/admin/runtime-config/" + encodeURIComponent(c.key) + "/reset", { method: "POST" });
          toast("Reset " + c.key, { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  async function renderRelaysAndFederationSection(body) {
    const [r, fed] = await Promise.all([
      adminApi("/api/admin/mesh/relays"),
      fetch("/api/federation/status", { credentials: "same-origin" }).then((x) => (x.ok ? x.json() : {})).catch(() => ({}))
    ]);
    const isFed = fed && fed.mode === "federated";
    const relays = r.relays || [];
    const byRegion = r.byRegion || {};
    const regionKeys = Object.keys(byRegion).sort();

    body.innerHTML =
      '<div class="card mb-14">' +
        '<div class="card-title"><span>' + esc(tFed("federation.title", "Global Mesh Federation")) + '</span><span class="badge ' + (isFed ? "b-green" : "b-amber") + '">' + esc(isFed ? tFed("federation.federated", "Federated") : tFed("federation.standalone", "Standalone")) + "</span></div>" +
        '<p class="muted text-xs mb-10">' + esc(tFed("federation.benefit", "Contribute your local relay capacity to unlock global multi-region relays with zero-trust RRM1 isolation.")) + "</p>" +
        '<div class="flex gap-8 wrap mb-12">' +
          '<span class="badge b-cyan">' + esc(tFed("federation.contributedTunnels", "Contributed Tunnels")) + ": " + Number(fed.contributedTunnels || 0) + "</span>" +
          '<span class="badge b-purple">' + esc(tFed("federation.unlockedRegions", "Unlocked Regions")) + ": " + Number(fed.unlockedRegionsCount || 0) + "</span>" +
          '<span class="muted text-xs"><strong>' + esc(tFed("federation.peeredRegions", "Peered Regions")) + ":</strong> " + esc((Array.isArray(fed.unlockedRegions) && fed.unlockedRegions.length) ? fed.unlockedRegions.join(", ") : tFed("federation.noPeers", "None yet")) + "</span>" +
        "</div>" +
        '<div class="grid grid-3 mb-10" style="gap:8px;">' +
          '<div class="field"><label>Directory URL</label><input id="rrAdmFedDir" class="mono" type="url" value="' + esc(fed.directoryUrl || "https://redrelay.onrender.com") + '" /></div>' +
          '<div class="field"><label>Local Region Code</label><input id="rrAdmFedReg" class="mono" value="' + esc(fed.regionCode || "global") + '" /></div>' +
          '<div class="field"><label>Contributed Relay WSS (Optional)</label><input id="rrAdmFedWss" class="mono" type="url" placeholder="wss://your-hub.example/_relay" /></div>' +
        "</div>" +
        '<button type="button" class="btn btn-sm ' + (isFed ? "btn-danger" : "") + '" id="rrAdmFedToggleBtn">' + esc(isFed ? tFed("federation.leave", "Leave Federation") : tFed("federation.join", "Join Global Federation")) + "</button>" +
      "</div>" +
      '<div class="grid grid-4 mb-14">' +
        '<div class="card"><div class="card-title">Total Relays</div><div class="stat-val">' + Number(r.totalRelays || 0) + '</div><div class="muted text-xs">' + regionKeys.length + " region(s)</div></div>" +
        '<div class="card"><div class="card-title">Active Relays</div><div class="stat-val">' + Number(r.activeCount || 0) + '</div><div class="muted text-xs">' + Number(r.drainingCount || 0) + " draining</div></div>" +
        '<div class="card"><div class="card-title">Quarantined</div><div class="stat-val">' + Number(r.quarantinedCount || 0) + '</div><div class="muted text-xs">' + ((r.recentViolations || []).length) + " violation(s)</div></div>" +
        '<div class="card"><div class="card-title">Active Tunnels</div><div class="stat-val">' + Number(r.totalActiveTunnels || 0) + '</div><div class="muted text-xs">' + Number(r.activeRoutes || 0) + " route(s)</div></div>" +
      "</div>" +
      '<div class="card mb-14"><div class="flex justify-between items-center wrap gap-8">' +
        '<div><strong>Community Regional Relays</strong><div class="muted text-xs">' + (r.communityRelaysEnabled ? "Enabled across opt-in regional nodes" : "Disabled (Official Relays + Hub fallback only)") + "</div></div>" +
        '<button type="button" class="btn btn-sm ' + (r.communityRelaysEnabled ? "btn-danger" : "btn-cyan") + '" id="rrAdmCommBtn">' + (r.communityRelaysEnabled ? "Disable Community Relays" : "Enable Community Relays") + "</button>" +
      "</div></div>" +
      (relays.length
        ? regionKeys.map((reg) => {
          const items = byRegion[reg] || [];
          return '<div class="card mb-14">' +
            '<div class="card-title"><span>Region: ' + esc(reg) + " (" + items.length + ")</span></div>" +
            '<div class="table-wrap"><table class="table"><thead><tr><th>Relay</th><th>Type / State</th><th>Tunnels</th><th>Trust / RTT</th><th style="text-align:right;">Actions</th></tr></thead><tbody>' +
            items.map((rl) => {
              const stCls = rl.relayState === "ACTIVE" ? "b-green" : rl.relayState === "QUARANTINED" ? "b-red" : "b-amber";
              const canApprove = (!rl.approved && !rl.revoked) || (rl.revoked && rl.quarantineReason === "admin_quarantine");
              return "<tr>" +
                '<td><div class="mono"><strong>' + esc(rl.relayId) + '</strong></div><div class="muted text-xs">' + esc((rl.name || "") + " · " + (rl.platform || "") + " · " + (rl.natType || "")) + "</div></td>" +
                '<td><span class="badge ' + (rl.type === "official" ? "b-cyan" : "b-purple") + '">' + esc(String(rl.type || "community").toUpperCase()) + '</span> <span class="badge ' + stCls + '">' + esc(rl.relayState) + "</span></td>" +
                '<td class="mono">' + Number(rl.activeTunnels || 0) + " / " + Number(rl.capacity || 0) + "</td>" +
                '<td class="mono">' + Number(rl.trustScore || 0) + "/100 · " + (typeof rl.rttAvgMs === "number" ? Math.round(rl.rttAvgMs) + "ms" : "--") + "</td>" +
                '<td style="text-align:right;"><div class="flex gap-4 wrap" style="justify-content:flex-end;">' +
                  (canApprove ? '<button type="button" class="btn btn-xs" data-rl-act="approve" data-rl-id="' + esc(rl.relayId) + '">' + (rl.revoked ? "Unban &amp; Approve" : "Approve") + "</button>" : "") +
                  (rl.relayState === "ACTIVE" ? '<button type="button" class="btn btn-amber btn-xs" data-rl-act="drain" data-rl-id="' + esc(rl.relayId) + '">Force Drain</button>' : "") +
                  (rl.relayState !== "QUARANTINED" ? '<button type="button" class="btn btn-danger btn-xs" data-rl-act="quarantine" data-rl-id="' + esc(rl.relayId) + '">Quarantine</button>' : "") +
                "</div></td>" +
              "</tr>";
            }).join("") +
            "</tbody></table></div>" +
          "</div>";
        }).join("")
        : '<div class="card"><div class="muted text-sm">No regional relays registered yet. Start <code>redrelay relay start</code> or opt in from the Android app.</div></div>');

    const fedBtn = $("rrAdmFedToggleBtn");
    if (fedBtn) {
      fedBtn.addEventListener("click", async () => {
        const dirUrl = ($("rrAdmFedDir") && $("rrAdmFedDir").value.trim()) || "";
        const regCode = ($("rrAdmFedReg") && $("rrAdmFedReg").value.trim()) || "global";
        const wssUrl = ($("rrAdmFedWss") && $("rrAdmFedWss").value.trim()) || "";
        try {
          if (isFed) {
            await adminApi("/api/federation/leave", { method: "POST", body: { directoryUrl: dirUrl } });
            toast(tFed("federation.leave", "Left federation"), { type: "warning" });
          } else {
            await adminApi("/api/federation/join", {
              method: "POST",
              body: { directoryUrl: dirUrl, regionCode: regCode, relayEndpoint: wssUrl || undefined }
            });
            toast(tFed("federation.join", "Joined federation"), { type: "success" });
          }
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    }

    const commBtn = $("rrAdmCommBtn");
    if (commBtn) {
      commBtn.addEventListener("click", async () => {
        try {
          await adminApi("/api/admin/mesh/community-toggle", { method: "POST", body: { enabled: !r.communityRelaysEnabled } });
          toast("Updated communityRelaysEnabled", { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    }

    body.querySelectorAll("[data-rl-act]").forEach((b) => {
      b.addEventListener("click", async () => {
        const act = b.getAttribute("data-rl-act");
        const id = b.getAttribute("data-rl-id");
        try {
          await adminApi("/api/admin/mesh/relays/" + encodeURIComponent(id) + "/" + act, {
            method: "POST",
            body: act === "quarantine" ? { reason: "admin_quarantine" } : undefined
          });
          toast("Relay " + id + " " + act + " OK", { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  async function renderFleetAndUsersSection(body) {
    const [usrRes, fltRes] = await Promise.all([
      adminApi("/api/admin/users"),
      adminApi("/api/admin/fleet")
    ]);
    const allUsers = usrRes.users || [];
    const q = userSearchQuery.trim().toLowerCase();
    const users = q
      ? allUsers.filter((u) => ((u.username || "") + " " + (u.email || "") + " " + (u.id || "")).toLowerCase().includes(q))
      : allUsers;
    const conns = fltRes.connections || [];
    const onlineNodes = fltRes.nodes || [];

    body.innerHTML =
      '<div class="card mb-14">' +
        '<div class="card-title"><span>Live Fleet App Sessions (' + conns.length + ')</span><span class="badge b-cyan">' + onlineNodes.length + " NODE(S) ONLINE</span></div>" +
        (conns.length
          ? '<div class="table-wrap mb-10"><table class="table"><thead><tr><th>App / Conn ID</th><th>Node</th><th>Transport Tier</th><th style="text-align:right;">Action</th></tr></thead><tbody>' +
            conns.map((c) => {
              const tier = String(c.activeTransportTier || c.transport || "hub").toUpperCase();
              return "<tr>" +
                '<td class="mono"><strong>' + esc(c.app || c.connId) + "</strong></td>" +
                '<td class="mono">' + esc(c.nodeId || "—") + "</td>" +
                '<td><span class="badge ' + (/LAN|P2P|DIRECT|WEBRTC/i.test(tier) ? "b-green" : "b-cyan") + '">' + esc(tier) + "</span></td>" +
                '<td style="text-align:right;"><button type="button" class="btn btn-danger btn-xs" data-adm-kick="' + esc(c.connId) + '" data-adm-owner="' + esc(c.ownerId || "") + '">Kick Session</button></td>' +
              "</tr>";
            }).join("") +
            "</tbody></table></div>"
          : '<div class="muted text-sm mb-10">No active SDK/WebSocket sessions right now.</div>') +
        (onlineNodes.length
          ? '<div class="table-wrap"><table class="table"><thead><tr><th>Node ID</th><th>Platform</th><th>Connected At</th><th style="text-align:right;">Action</th></tr></thead><tbody>' +
            onlineNodes.map((n) => "<tr>" +
              '<td class="mono"><strong>' + esc(n.nodeId) + "</strong></td>" +
              "<td>" + (typeof window.renderNodePlatformBadge === "function" ? window.renderNodePlatformBadge(n) : ('<span class="badge b-cyan">v' + esc(n.agentVersion || "—") + "</span>")) + "</td>" +
              '<td class="mono text-xs">' + esc(fmtLocalTime(n.connectedAt)) + "</td>" +
              '<td style="text-align:right;"><button type="button" class="btn btn-amber btn-xs" data-adm-disc-node="' + esc(n.nodeId) + '">Disconnect Node</button></td>' +
            "</tr>").join("") +
            "</tbody></table></div>"
          : "") +
      "</div>" +
      '<div class="card">' +
        '<div class="card-title"><span>Users &amp; Quotas (' + users.length + " / " + allUsers.length + ')</span><input id="rrAdmUserSearch" value="' + esc(userSearchQuery) + '" placeholder="Search user, email..." style="max-width:240px;" /></div>' +
        '<div class="table-wrap"><table class="table"><thead><tr><th>User</th><th>Status</th><th>Quotas</th><th style="text-align:right;">Actions</th></tr></thead><tbody>' +
        users.map((u) => {
          const qt = u.quotas || {};
          return "<tr>" +
            '<td><div><strong>' + esc(u.username) + '</strong></div><div class="muted text-xs">' + esc(u.email) + "</div></td>" +
            '<td><span class="badge ' + (u.suspended ? "b-red" : "b-green") + '">' + (u.suspended ? "Suspended" : "Active") + "</span></td>" +
            '<td class="mono text-xs">nodes=' + esc(qt.maxNodes ?? "def") + " · ws/tok=" + esc(qt.maxWsPerToken ?? "def") + "</td>" +
            '<td style="text-align:right;"><div class="flex gap-6 wrap" style="justify-content:flex-end;">' +
              '<button type="button" class="btn btn-ghost btn-xs" data-usr-susp="' + esc(u.id) + '" data-usr-cur="' + (u.suspended ? "1" : "0") + '">' + (u.suspended ? "Unsuspend" : "Suspend") + "</button>" +
              '<button type="button" class="btn btn-danger btn-xs" data-usr-rev="' + esc(u.id) + '">Revoke All</button>' +
            "</div></td>" +
          "</tr>";
        }).join("") +
        "</tbody></table></div>" +
      "</div>";

    const sIn = $("rrAdmUserSearch");
    if (sIn) {
      sIn.addEventListener("input", () => {
        userSearchQuery = sIn.value;
        renderFleetAndUsersSection(body).catch(() => {});
      });
    }

    body.querySelectorAll("[data-adm-kick]").forEach((b) => {
      b.addEventListener("click", async () => {
        try {
          await adminApi("/api/admin/fleet/kick-session", {
            method: "POST",
            body: { connId: b.getAttribute("data-adm-kick"), ownerId: b.getAttribute("data-adm-owner") }
          });
          toast("Session kicked", { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });

    body.querySelectorAll("[data-adm-disc-node]").forEach((b) => {
      b.addEventListener("click", async () => {
        const nid = b.getAttribute("data-adm-disc-node");
        try {
          await adminApi("/api/admin/fleet/disconnect-node", { method: "POST", body: { nodeId: nid } });
          toast("Disconnected node " + nid, { type: "warning" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });

    body.querySelectorAll("[data-usr-susp]").forEach((b) => {
      b.addEventListener("click", async () => {
        const id = b.getAttribute("data-usr-susp");
        const cur = b.getAttribute("data-usr-cur") === "1";
        try {
          await adminApi("/api/admin/users/" + encodeURIComponent(id) + "/suspend", { method: "POST", body: { suspended: !cur } });
          toast("User status updated", { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });

    body.querySelectorAll("[data-usr-rev]").forEach((b) => {
      b.addEventListener("click", async () => {
        const id = b.getAttribute("data-usr-rev");
        try {
          const res = await adminApi("/api/admin/users/" + encodeURIComponent(id) + "/revoke-all", { method: "POST" });
          toast("Closed " + Number(res.closedSockets || 0) + " active socket(s)", { type: "warning" });
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  async function renderAppControlSection(body) {
    const r = await adminApi("/api/admin/app-control");
    const cfg = r.config || {};
    const devs = r.devices || [];
    const stats = r.activeAppWsStats || {};

    body.innerHTML =
      '<div class="grid grid-2 mb-14">' +
        '<div class="card">' +
          '<div class="card-title"><span>' + esc(tFed("admin.appControl.releaseTitle", "Release & Force-Update Manager")) + '</span><span class="badge b-purple">RUNTIME CONFIG</span></div>' +
          '<div class="grid grid-2" style="gap:8px;">' +
            '<div class="field"><label>' + esc(tFed("admin.appControl.latestVer", "Latest Version")) + '</label><input id="rrAcLatestVer" class="mono" value="' + esc(cfg.androidLatestVersion || "3.4.0") + '" /></div>' +
            '<div class="field"><label>' + esc(tFed("admin.appControl.minVer", "Min Supported Version")) + '</label><input id="rrAcMinVer" class="mono" value="' + esc(cfg.androidMinVersion || "1.0.0") + '" /></div>' +
          "</div>" +
          '<div class="field"><label>' + esc(tFed("admin.appControl.apkUrl", "APK Download URL")) + '</label><input id="rrAcApkUrl" class="mono" type="url" value="' + esc(cfg.androidApkUrl || "") + '" /></div>' +
          '<div class="field"><label>' + esc(tFed("admin.appControl.releaseNotes", "Release Notes")) + '</label><input id="rrAcNotes" value="' + esc(cfg.androidReleaseNotes || "") + '" /></div>' +
          '<div class="field"><label>' + esc(tFed("admin.appControl.blockedVersions", "Blocked APK Versions (comma-separated)")) + '</label><input id="rrAcBlockedVers" class="mono" value="' + esc(cfg.blockedAppVersions || "") + '" placeholder="e.g. 3.1.0, 3.2.0" /></div>' +
          '<div class="flex gap-12 wrap mb-10">' +
            '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrAcForceUpd"' + (cfg.androidForceUpdate ? " checked" : "") + " /> " + esc(tFed("admin.appControl.forceUpdate", "Force Update")) + "</label>" +
            '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrAcMaint"' + (cfg.androidMaintenanceMode ? " checked" : "") + " /> " + esc(tFed("admin.appControl.maintenance", "Maintenance Mode")) + "</label>" +
          "</div>" +
          '<div class="field"><label>Maintenance Message</label><input id="rrAcMaintMsg" value="' + esc(cfg.androidMaintenanceMessage || "") + '" /></div>' +
          '<button type="button" class="btn btn-sm" id="rrAcSaveRelBtn">' + esc(tFed("admin.appControl.savePush", "Save & Push to Apps")) + "</button>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>' + esc(tFed("admin.appControl.limitsTitle", "App Connection & Auto-Tune Limits")) + '</span><span class="badge b-cyan">' + Number(stats.totalAppSockets || 0) + " WS LIVE</span></div>" +
          '<div class="grid grid-3" style="gap:8px;">' +
            '<div class="field"><label>Max WS / User</label><input id="rrAcWsUser" type="number" min="1" max="100" value="' + Number(cfg.maxAppWsPerUser || 5) + '" /></div>' +
            '<div class="field"><label>Max WS / IP</label><input id="rrAcWsIp" type="number" min="2" max="500" value="' + Number(cfg.maxAppWsPerIp || 20) + '" /></div>' +
            '<div class="field"><label>Max WS Global</label><input id="rrAcWsGlobal" type="number" min="50" max="100000" value="' + Number(cfg.maxAppWsGlobal || 5000) + '" /></div>' +
          "</div>" +
          '<label class="flex items-center gap-6 mb-10" style="cursor:pointer;"><input type="checkbox" id="rrAcAutoTune"' + (cfg.androidAutoTuneEnabled !== false ? " checked" : "") + " /> " + esc(tFed("admin.appControl.autoTune", "Auto-Tune Limits by Device RAM/CPU")) + "</label>" +
          '<div class="grid grid-2" style="gap:8px;">' +
            '<div class="field"><label>LAN Override (0=Auto)</label><input id="rrAcOvLan" type="number" min="0" max="200" value="' + Number(cfg.androidMaxLanOverride || 0) + '" /></div>' +
            '<div class="field"><label>WebRTC Override (0=Auto)</label><input id="rrAcOvWebRtc" type="number" min="0" max="48" value="' + Number(cfg.androidMaxWebRtcOverride || 0) + '" /></div>' +
            '<div class="field"><label>Relay Override (0=Auto)</label><input id="rrAcOvRelay" type="number" min="0" max="64" value="' + Number(cfg.androidMaxRelayOverride || 0) + '" /></div>' +
            '<div class="field"><label>In-Flight Override (0=Auto)</label><input id="rrAcOvInFlight" type="number" min="0" max="1536" value="' + Number(cfg.androidMaxInFlightOverride || 0) + '" /></div>' +
          "</div>" +
          '<button type="button" class="btn btn-sm mb-12" id="rrAcSaveLimBtn">' + esc(tFed("admin.appControl.saveSyncLimits", "Save & Sync Limits")) + "</button>" +
          '<div class="card-title"><span>' + esc(tFed("admin.appControl.broadcastTitle", "Broadcast Notice to All Android Apps")) + "</span></div>" +
          '<div class="flex gap-8"><input id="rrAcBcastIn" placeholder="Instant banner or operational alert..." style="flex:1;" /><button type="button" class="btn btn-cyan btn-sm" id="rrAcBcastBtn">' + esc(tFed("admin.appControl.sendBroadcast", "Send")) + "</button></div>" +
        "</div>" +
      "</div>" +
      '<div class="card">' +
        '<div class="card-title"><span>' + esc(tFed("admin.appControl.devicesTitle", "Connected Android APK Devices")) + " (" + devs.length + ')</span><button type="button" class="btn btn-ghost btn-xs" id="rrAcRefDevs">↻ Refresh</button></div>' +
        (devs.length
          ? '<div class="table-wrap"><table class="table"><thead><tr><th>Node / Model</th><th>APK Badge</th><th>Capability &amp; Live Usage</th><th>Health</th><th style="text-align:right;">' + esc(tFed("common.actions", "Actions")) + "</th></tr></thead><tbody>" +
            devs.map((d) => {
              const lim = d.computedLimits || {};
              const tierCls = d.capabilityTier === "high" ? "b-green" : d.capabilityTier === "low" ? "b-amber" : "b-cyan";
              const apkBadge = '<span class="badge ' + (d.blockedVersion ? "b-red" : d.outdatedApk ? "b-amber" : "b-green") + '">APK v' + esc(d.appVersion || "3.4.0") + (d.outdatedApk ? " ●" : "") + "</span>";
              const usageStr = "LAN " + Number(d.activeLanPeers || 0) + "/" + Number(lim.maxLanPeers || "--") + " · RTC " + Number(d.activeWebRtcPeers || 0) + "/" + Number(lim.maxWebRtcPeers || "--") + " · Relay " + Number(d.activeRelayTunnels || 0) + "/" + Number(lim.maxRelayTunnels || "--");
              return "<tr>" +
                '<td><div><strong>' + esc(d.deviceModel || d.nodeName) + '</strong> ' + (d.online ? '<span class="badge b-green">ONLINE</span>' : '<span class="badge b-red">OFFLINE</span>') + (d.deviceBlocked ? ' <span class="badge b-red">BLOCKED</span>' : "") + '</div><div class="muted text-xs mono">' + esc(d.nodeId) + " · " + esc(d.deviceId) + "</div></td>" +
                "<td>" + apkBadge + '<div class="muted text-xs">' + (d.androidApi ? ("API " + d.androidApi) : "") + "</div></td>" +
                '<td><span class="badge ' + tierCls + '">' + esc(String(d.capabilityTier || "mid").toUpperCase()) + "</span> " + (d.ramGb ? (esc(d.ramGb) + "GB / " + Number(d.cpuCores || 0) + "c") : "") + '<div class="mono text-xs mt-4">' + esc(usageStr) + "</div></td>" +
                '<td class="mono text-xs">' + (d.batteryPct != null ? (d.batteryPct + "%" + (d.isCharging ? " ⚡" : "")) : "--") + "<br/>" + esc(d.thermalState || "normal") + "</td>" +
                '<td style="text-align:right;"><div class="flex gap-4 wrap" style="justify-content:flex-end;">' +
                  '<button type="button" class="btn btn-xs" data-ac-act="push_update_prompt" data-ac-id="' + esc(d.nodeId) + '">Update Prompt</button>' +
                  '<button type="button" class="btn btn-cyan btn-xs" data-ac-act="reload_config" data-ac-id="' + esc(d.nodeId) + '">Sync Limits</button>' +
                  '<button type="button" class="btn btn-ghost btn-xs" data-ac-act="toggle_relay_mode" data-ac-id="' + esc(d.nodeId) + '" data-ac-relay="1">Relay ON</button>' +
                  '<button type="button" class="btn btn-ghost btn-xs" data-ac-act="reconnect" data-ac-id="' + esc(d.nodeId) + '">Reconnect</button>' +
                  '<button type="button" class="btn btn-amber btn-xs" data-ac-act="kick" data-ac-id="' + esc(d.nodeId) + '">Kick</button>' +
                  '<button type="button" class="btn btn-danger btn-xs" data-ac-act="' + (d.deviceBlocked ? "unblock_device" : "block_device") + '" data-ac-id="' + esc(d.nodeId) + '" data-ac-dev="' + esc(d.deviceId) + '">' + (d.deviceBlocked ? "Unblock" : "Block") + "</button>" +
                "</div></td>" +
              "</tr>";
            }).join("") +
            "</tbody></table></div>"
          : '<div class="muted text-sm">' + esc(tFed("admin.appControl.noDevices", "No Android APK nodes connected or registered yet.")) + "</div>") +
      "</div>";

    const saveCfg = async (payload, okMsg) => {
      try {
        const res = await adminApi("/api/admin/app-control/config", { method: "PATCH", body: payload });
        toast(okMsg + " (" + Number(res.pushedNodes || 0) + " node(s) synced)", { type: "success" });
        loadSubTab();
      } catch (err) { toast(err.message, true); }
    };

    const relBtn = $("rrAcSaveRelBtn");
    if (relBtn) {
      relBtn.addEventListener("click", () => saveCfg({
        androidLatestVersion: $("rrAcLatestVer").value.trim(),
        androidMinVersion: $("rrAcMinVer").value.trim(),
        androidApkUrl: $("rrAcApkUrl").value.trim(),
        androidReleaseNotes: $("rrAcNotes").value.trim(),
        blockedAppVersions: $("rrAcBlockedVers").value.trim(),
        androidForceUpdate: $("rrAcForceUpd").checked,
        androidMaintenanceMode: $("rrAcMaint").checked,
        androidMaintenanceMessage: $("rrAcMaintMsg").value.trim()
      }, "Release & app policy saved"));
    }

    const limBtn = $("rrAcSaveLimBtn");
    if (limBtn) {
      limBtn.addEventListener("click", () => saveCfg({
        maxAppWsPerUser: Number($("rrAcWsUser").value || 5),
        maxAppWsPerIp: Number($("rrAcWsIp").value || 20),
        maxAppWsGlobal: Number($("rrAcWsGlobal").value || 5000),
        androidAutoTuneEnabled: $("rrAcAutoTune").checked,
        androidMaxLanOverride: Number($("rrAcOvLan").value || 0),
        androidMaxWebRtcOverride: Number($("rrAcOvWebRtc").value || 0),
        androidMaxRelayOverride: Number($("rrAcOvRelay").value || 0),
        androidMaxInFlightOverride: Number($("rrAcOvInFlight").value || 0)
      }, "Device limits synced"));
    }

    const bBtn = $("rrAcBcastBtn");
    if (bBtn) {
      bBtn.addEventListener("click", async () => {
        const msg = $("rrAcBcastIn").value.trim();
        if (!msg) return;
        try {
          const res = await adminApi("/api/admin/app-control/broadcast", { method: "POST", body: { message: msg } });
          $("rrAcBcastIn").value = "";
          toast("Sent notice to " + Number(res.deliveredNodes || 0) + " node(s)", { type: "success" });
        } catch (err) { toast(err.message, true); }
      });
    }

    const refDevs = $("rrAcRefDevs");
    if (refDevs) refDevs.addEventListener("click", () => loadSubTab());

    body.querySelectorAll("[data-ac-act]").forEach((b) => {
      b.addEventListener("click", async () => {
        const act = b.getAttribute("data-ac-act");
        const nid = b.getAttribute("data-ac-id");
        const devId = b.getAttribute("data-ac-dev");
        try {
          await adminApi("/api/admin/app-control/devices/" + encodeURIComponent(nid) + "/action", {
            method: "POST",
            body: { action: act, deviceId: devId || undefined, enabled: b.getAttribute("data-ac-relay") === "1" }
          });
          toast("Action " + act + " sent to " + nid, { type: "success" });
          loadSubTab();
        } catch (err) { toast(err.message, true); }
      });
    });
  }

  async function renderRolloutsAndAuditSection(body) {
    const [cfgRes, audRes] = await Promise.all([
      adminApi("/api/admin/runtime-config"),
      adminApi("/api/admin/audit")
    ]);
    const configs = cfgRes.configs || [];
    const getCfg = (k) => (configs.find((x) => x.key === k) || {}).value;
    const events = audRes.recentEvents || [];

    body.innerHTML =
      '<div class="card mb-14" style="max-width:680px;">' +
        '<div class="card-title"><span>Version Rollouts &amp; Global Announcement</span><span class="badge b-cyan">v3.4.0</span></div>' +
        '<div class="grid grid-2" style="gap:10px;">' +
          '<div class="field"><label>Target Agent npm Version</label><input id="rrAdmBrAgent" class="mono" value="' + esc(String(getCfg("targetAgentNpmVersion") || "3.4.0")) + '" /></div>' +
          '<div class="field"><label>Min Android APK Version</label><input id="rrAdmBrApk" class="mono" value="' + esc(String(getCfg("minAndroidApkVersion") || "3.4.0")) + '" /></div>' +
        "</div>" +
        '<div class="field"><label>Maintenance / Banner Message</label><input id="rrAdmBrMsg" value="' + esc(String(getCfg("maintenanceMessage") || "")) + '" placeholder="Optional global banner message..." /></div>' +
        '<button type="button" class="btn btn-sm" id="rrAdmBrSaveBtn">Save Rollout Settings</button>' +
      "</div>" +
      '<div class="card">' +
        '<div class="card-title"><span>Admin Vault Audit Log (' + events.length + ')</span><button type="button" class="btn btn-ghost btn-xs" id="rrAdmAudRefBtn">↻ Refresh</button></div>' +
        (events.length
          ? '<div class="table-wrap"><table class="table"><thead><tr><th>Local Time</th><th>Action</th><th>Actor</th><th>Detail</th></tr></thead><tbody>' +
            events.map((e) => "<tr>" +
              '<td class="mono text-xs">' + esc(fmtLocalTime(e.timestamp)) + "</td>" +
              '<td class="mono">' + esc(e.action) + "</td>" +
              "<td>" + esc(e.actor || "system") + "</td>" +
              '<td class="text-xs">' + esc(e.message || "") + "</td>" +
            "</tr>").join("") +
            "</tbody></table></div>"
          : '<div class="muted text-sm">No recent admin audit events.</div>') +
      "</div>";

    const saveBtn = $("rrAdmBrSaveBtn");
    if (saveBtn) {
      saveBtn.addEventListener("click", async () => {
        try {
          await adminApi("/api/admin/broadcasts", {
            method: "POST",
            body: {
              targetAgentNpmVersion: $("rrAdmBrAgent").value.trim(),
              minAndroidApkVersion: $("rrAdmBrApk").value.trim(),
              maintenanceMessage: $("rrAdmBrMsg").value.trim()
            }
          });
          toast("Rollout & broadcast settings saved", { type: "success" });
        } catch (err) { toast(err.message, true); }
      });
    }
    const refBtn = $("rrAdmAudRefBtn");
    if (refBtn) refBtn.addEventListener("click", () => loadSubTab());
  }

  async function loadSubTab() {
    const body = $("rrAdmBody");
    if (!body) return;
    body.innerHTML = '<div class="card"><div class="muted text-sm">Loading Founder Admin data...</div></div>';
    try {
      if (activeSubTab === "overview") await renderOverviewSection(body);
      else if (activeSubTab === "runtime") await renderRuntimeSection(body);
      else if (activeSubTab === "relays") await renderRelaysAndFederationSection(body);
      else if (activeSubTab === "fleet") await renderFleetAndUsersSection(body);
      else if (activeSubTab === "appControl") await renderAppControlSection(body);
      else await renderRolloutsAndAuditSection(body);
    } catch (err) {
      if (/locked|expired|401/i.test(err.message) || err.status === 401) {
        clearVaultToken();
        loadAdminVaultTab();
        return;
      }
      body.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function loadAdminVaultTab() {
    const root = $("tab-admin");
    if (!root) return;
    const user = window.state && window.state.user;
    if (!user || !user.isFounderEligible) {
      root.innerHTML = '<div class="card"><div class="card-title">Access Denied</div><p class="muted text-sm">Founder eligibility is strictly verified on the server.</p></div>';
      return;
    }
    if (!getVaultToken()) {
      renderLockedGate(root);
      return;
    }

    const subTabs = [
      { id: "overview", label: "Overview & Panic" },
      { id: "runtime", label: "Runtime Config" },
      { id: "relays", label: "Relays & Federation" },
      { id: "fleet", label: "Fleet, Users & Sessions" },
      { id: "appControl", label: tFed("admin.appControl.tab", "App Control") },
      { id: "audit", label: "Rollouts & Audit Log" }
    ];

    root.innerHTML =
      '<div class="flex justify-between items-center wrap gap-8 mb-14">' +
        '<div class="flex gap-6 wrap" id="rrAdmTabs">' +
          subTabs.map((t) => '<button type="button" class="chip ' + (activeSubTab === t.id ? "active" : "") + '" data-adm-tab="' + t.id + '">' + esc(t.label) + "</button>").join("") +
        "</div>" +
        '<div class="flex gap-8">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrAdmRefreshBtn">↻ Refresh</button>' +
          '<button type="button" class="btn btn-danger btn-sm" id="rrAdmLockBtn">Lock Vault</button>' +
        "</div>" +
      "</div>" +
      '<div id="rrAdmBody"></div>';

    root.querySelectorAll("[data-adm-tab]").forEach((b) => {
      b.addEventListener("click", () => {
        activeSubTab = b.getAttribute("data-adm-tab");
        loadAdminVaultTab();
      });
    });
    const refBtn = $("rrAdmRefreshBtn");
    if (refBtn) refBtn.addEventListener("click", () => loadSubTab());
    const lockBtn = $("rrAdmLockBtn");
    if (lockBtn) {
      lockBtn.addEventListener("click", async () => {
        try { await adminApi("/api/admin/vault/lock", { method: "POST" }); } catch {}
        clearVaultToken();
        toast("Admin Vault locked", { type: "info" });
        loadAdminVaultTab();
      });
    }
    loadSubTab();
  }

  window.loadAdminVaultTab = loadAdminVaultTab;
})();
