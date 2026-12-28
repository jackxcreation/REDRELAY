(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "tokens";
  let overviewCache = null;
  let tokFilterRole = "all";
  let tokFilterStatus = "all";
  let tokQuery = "";
  let dbFilterMode = "configured";
  let dbQuery = "";
  let selectedTokenIds = new Set();

  let uriBuilderState = { db: 0, app: "my_app", consistency: "strong", mode: "auto", lang: "sdk" };

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));

  function fmtRel(iso) {
    if (!iso) return "Never";
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 0) {
      const days = Math.ceil(Math.abs(diff) / 86400000);
      return "in " + days + "d";
    }
    const sec = Math.floor(diff / 1000);
    if (sec < 60) return sec + "s ago";
    if (sec < 3600) return Math.floor(sec / 60) + "m ago";
    if (sec < 86400) return Math.floor(sec / 3600) + "h ago";
    return Math.floor(sec / 86400) + "d ago";
  }

  function scoreRingSvg(score, grade) {
    const pct = Math.max(0, Math.min(100, Number(score || 100)));
    const col = pct >= 85 ? "#10b981" : pct >= 65 ? "#f59e0b" : "#ef4444";
    const lit = Math.round(pct / 10);
    let segs = "";
    for (let i = 0; i < 10; i++) segs += '<i class="' + (i < lit ? "on" : "") + '"></i>';
    return '<div class="rr-sec-ring rr-hud-gauge" style="--hud-col:' + col + ';">' +
      '<div class="rr-hud-top"><span class="rr-hud-lbl">Hygiene</span><span class="rr-hud-grade" style="color:' + col + ';">' + esc(grade || "A+") + "</span></div>" +
      '<div class="rr-hud-val">' + pct + "%</div>" +
      '<div class="rr-hud-segs" aria-hidden="true">' + segs + "</div>" +
    "</div>";
  }

  function mountTokensStudio() {
    const tab = document.getElementById("tab-dbs");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-tok-upgraded");

    const root = document.createElement("div");
    root.id = "rrTokProRoot";
    root.innerHTML =
      '<div class="rr-tok-hero">' +
        '<div class="rr-tok-hero-grid">' +
          '<div class="rr-tok-hero-left">' +
            '<div id="rrTokScoreRingHost">' + scoreRingSvg(100, "A+") + "</div>" +
            "<div>" +
              '<div class="flex items-center gap-8 wrap">' +
                '<span class="badge b-amber">Tokens &amp; URIs</span>' +
                '<span class="badge b-green" id="rrTokMasterHintBadge">MASTER: --</span>' +
              "</div>" +
              "<h3>Scoped API Keys (jrt_), Unified REDRELAY_URI &amp; 32 Isolated DBs</h3>" +
              "<p>Enforce least-privilege DB isolation, key-prefix firewalls, IP/CIDR allowlists, token expiry, instant freeze/unfreeze, live URI verification, and multi-language SDK generation.</p>" +
            "</div>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrTokCreateBtn">+ Create Scoped Token</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrTokCfgDbBtn">+ Configure DB</button>' +
            '<button type="button" class="btn btn-danger btn-sm" id="rrTokPanicBtn">🚨 Panic Revoke All</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrTokRefreshBtn" title="Refresh Tokens & DBs" aria-label="Refresh">↻</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div class="rr-tok-kpi-grid">' +
        '<div class="rr-tok-kpi"><span>Active API Tokens</span><strong id="rrTokKpiAct">0</strong><small id="rrTokKpiRo">0 ReadOnly · 0 IP-Locked</small></div>' +
        '<div class="rr-tok-kpi"><span>Frozen / Expiring</span><strong id="rrTokKpiWarn">0 / 0</strong><small id="rrTokKpiExp">0 expired</small></div>' +
        '<div class="rr-tok-kpi"><span>Total Token Hits</span><strong id="rrTokKpiHits">0</strong><small>Gateway + WebSocket</small></div>' +
        '<div class="rr-tok-kpi"><span>Live WS Clients</span><strong id="rrTokKpiWs">0</strong><small>Connected apps</small></div>' +
        '<div class="rr-tok-kpi"><span>Configured DBs</span><strong id="rrTokKpiDbs">1 / 32</strong><small id="rrTokKpiKeys">0 total keys</small></div>' +
        '<div class="rr-tok-kpi"><span>Security Score</span><strong id="rrTokKpiScore">100%</strong><small id="rrTokKpiGrade">Grade A+</small></div>' +
      "</div>" +

      '<div class="rr-tok-subtabs" role="tablist" aria-label="Tokens and Databases Sections">' +
        '<button type="button" class="rr-tok-subtab active" data-tok-sub="tokens">API Tokens Vault <span class="rr-tok-cnt amber" id="rrTokCntTok">0</span></button>' +
        '<button type="button" class="rr-tok-subtab" data-tok-sub="databases">32 Databases Studio <span class="rr-tok-cnt" id="rrTokCntDb">1</span></button>' +
        '<button type="button" class="rr-tok-subtab" data-tok-sub="uri">REDRELAY_URI Builder &amp; Tester</button>' +
        '<button type="button" class="rr-tok-subtab" data-tok-sub="security">Security Policy Simulator</button>' +
        '<button type="button" class="rr-tok-subtab" data-tok-sub="audit">Vault Architecture &amp; Audit</button>' +
      "</div>" +

      '<div data-tok-pane="tokens">' +
        '<div class="rr-tok-toolbar">' +
          '<input id="rrTokSearchIn" placeholder="Search token name, prefix, tag, IP rule..." />' +
          '<select id="rrTokRoleSel" aria-label="Filter Role"><option value="all">Role: All</option><option value="readwrite">Read + Write</option><option value="readonly">Read Only</option></select>' +
          '<select id="rrTokStatSel" aria-label="Filter Status"><option value="all">Status: All</option><option value="active">Active</option><option value="paused">Frozen / Paused</option><option value="expiring_soon">Expiring Soon</option><option value="expired">Expired</option></select>' +
          '<button type="button" class="btn btn-danger btn-sm hidden" id="rrTokBulkRevBtn">Revoke Selected (<span id="rrTokBulkCnt">0</span>)</button>' +
        "</div>" +
        '<div id="rrTokCardsMount"></div>' +
      "</div>" +

      '<div data-tok-pane="databases" class="hidden">' +
        '<div class="flex justify-between items-center wrap gap-8 mb-14">' +
          '<div class="chips" id="rrDbModeChips">' +
            '<button type="button" class="chip active" data-db-mode="configured">Active / Configured</button>' +
            '<button type="button" class="chip" data-db-mode="has_keys">Has Keys Only</button>' +
            '<button type="button" class="chip" data-db-mode="all">All 32 DBs (0–31)</button>' +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<input id="rrDbSearchIn" placeholder="Search DB index or name..." style="width:210px;min-height:34px;font-size:12px;" />' +
            '<button type="button" class="btn btn-sm" id="rrDbAddBtn2">+ Configure Database</button>' +
          "</div>" +
        "</div>" +
        '<div class="rr-dbs-grid" id="rrDbsCardsMount"></div>' +
      "</div>" +

      '<div data-tok-pane="uri" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Interactive REDRELAY_URI &amp; Multi-Language SDK Builder</span><span class="badge b-cyan">ZERO-CONFIG .ENV</span></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Target Database (0–31)</label><select id="rrUriDbSel"></select></div>' +
              '<div class="field"><label>Application Tag (<code>?app=</code>)</label><input id="rrUriAppIn" value="my_app" placeholder="ecom_api" /></div>' +
              '<div class="field"><label>Consistency Mode</label><select id="rrUriConsSel"><option value="strong">strong (Authoritative Primary)</option><option value="fast">fast (Hub HotCache Read)</option></select></div>' +
              '<div class="field"><label>Transport Mode</label><select id="rrUriModeSel"><option value="auto">auto (WSS + HTTP fallback)</option><option value="ws">ws (Persistent WebSocket)</option><option value="http">http (Stateless REST)</option></select></div>' +
            "</div>" +
            '<div class="rr-tok-uri-strip mb-10"><code id="rrUriLiveOut">REDRELAY_URI=redrelay://...</code><button type="button" class="btn btn-cyan btn-xs" id="rrUriCopyEnvBtn">Copy .env</button></div>' +
            '<div class="chips mb-10" id="rrUriLangChips">' +
              '<button type="button" class="chip active" data-uri-lang="sdk">Node SDK</button>' +
              '<button type="button" class="chip" data-uri-lang="express">Next / Express</button>' +
              '<button type="button" class="chip" data-uri-lang="py">Python</button>' +
              '<button type="button" class="chip" data-uri-lang="curl">cURL</button>' +
              '<button type="button" class="chip" data-uri-lang="go">Go</button>' +
              '<button type="button" class="chip" data-uri-lang="ws">WebSocket</button>' +
            "</div>" +
            '<div class="code-box" id="rrUriCodeOut" style="min-height:175px;"></div>' +
            '<button type="button" class="btn btn-sm mt-10" id="rrUriCopyCodeBtn">📋 Copy Code Snippet</button>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Live REDRELAY_URI Verifier &amp; E2E PING Tester</span><span class="badge b-green">REAL AUTH CHECK</span></div>' +
            '<p class="muted text-xs mb-10">Paste any <code>REDRELAY_URI=...</code> or <code>redrelay://...</code> link to verify its HMAC token match, DB scope, expiry, freeze state, IP allowlist, and live Redis PING.</p>' +
            '<div class="field"><label>Paste REDRELAY_URI (never logged or saved)</label><input id="rrUriTestIn" type="password" placeholder="redrelay://jrt_xxx@redrelay.onrender.com/0?node=nd_xxx" autocomplete="off" /></div>' +
            '<div class="flex gap-8 wrap mb-12">' +
              '<button type="button" class="btn btn-sm" id="rrUriVerifyPingBtn">⚡ Verify &amp; Live PING</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrUriVerifyOnlyBtn">Verify Policy Only</button>' +
            "</div>" +
            '<div id="rrUriVerifyOut" class="muted text-xs">Verification checklist will appear here.</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div data-tok-pane="security" class="hidden">' +
        '<div class="card-title" style="margin-bottom:10px;"><span>One-Click Least-Privilege Token Templates</span><span class="badge b-amber">BEST PRACTICES</span></div>' +
        '<div class="rr-tok-presets" id="rrTokPresetCards"></div>' +
        '<div class="grid grid-2">' +
          '<div class="card">' +
            '<div class="card-title"><span>Live Key-Prefix &amp; Role Policy Simulator</span><span class="badge b-purple">REAL ENGINE</span></div>' +
            '<div class="field"><label>Select Scoped Token to Test</label><select id="rrSimTokSel"></select></div>' +
            '<div class="field"><label>Test Redis Command</label><input id="rrSimCmdIn" class="mono" value="SET ecom:cart:42 ok EX 60" placeholder="e.g. GET admin:secret or SET ecom:item:1 hi" /></div>' +
            '<button type="button" class="btn btn-cyan btn-sm mb-12" id="rrSimRunBtn">🛡 Simulate Gateway Check</button>' +
            '<div id="rrSimOut" class="muted text-xs">Test whether a command passes or gets blocked by this token\'s keyPrefix and role rules.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Security Hygiene Breakdown</span><span class="badge b-green" id="rrHygBadge">A+</span></div>' +
            '<div id="rrHygChecksBox" class="muted text-sm">Loading hygiene checks...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div data-tok-pane="audit" class="hidden">' +
        '<div class="rr-tok-arch-card"><img src="/assets/tokens-vault.svg" alt="RedRelay Zero-Trust 5-Layer Token Firewall & 32 DBs" loading="lazy" /></div>' +
        '<div class="card">' +
          '<div class="card-title"><span>Recent Token &amp; Database Security Audit Trail</span><span class="badge b-purple">MONGODB 90D</span></div>' +
          '<div id="rrTokAuditList" style="max-height:360px;overflow-y:auto;" class="muted text-sm">Loading audit events...</div>' +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindEvents(root);
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function switchSubTab(sub) {
    activeSubTab = sub || "tokens";
    document.querySelectorAll(".rr-tok-subtab").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tok-sub") === activeSubTab);
    });
    document.querySelectorAll("[data-tok-pane]").forEach((p) => {
      p.classList.toggle("hidden", p.getAttribute("data-tok-pane") !== activeSubTab);
    });
    if (activeSubTab === "uri") renderUriStudio();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function openTokenStudioModal(editTok, presetObj) {
    const old = document.getElementById("rrTokAdvModal");
    if (old) old.remove();
    const isEdit = Boolean(editTok);
    const seed = editTok || presetObj || {};
    const initDbs = new Set(Array.isArray(seed.allowedDbs) && seed.allowedDbs.length ? seed.allowedDbs : [0]);

    const m = document.createElement("div");
    m.id = "rrTokAdvModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>' + (isEdit ? ("Edit Token Policy — " + esc(editTok.name)) : "Create Hardened Scoped API Token (jrt_)") + '</h3><button type="button" class="btn btn-ghost btn-sm" id="rrTmClose">✕</button></div>' +
        '<div class="grid grid-2" style="gap:10px;">' +
          '<div class="field"><label>Token / App Name</label><input id="rrTmName" value="' + esc(isEdit ? editTok.name : (presetObj ? presetObj.label.toLowerCase().replace(/[^a-z0-9]+/g, "_") : "")) + '" placeholder="e.g. ecom_prod" required /></div>' +
          '<div class="field"><label>Permission Role</label><select id="rrTmRole"><option value="readwrite"' + (seed.role !== "readonly" ? " selected" : "") + '>Read + Write</option><option value="readonly"' + (seed.role === "readonly" ? " selected" : "") + '>Read Only (Strict)</option></select></div>' +
        "</div>" +
        '<div class="field">' +
          '<label>Allowed Logical Databases (Click to Toggle 0–31)</label>' +
          '<div class="rr-db-picker-grid" id="rrTmDbGrid">' +
            Array.from({ length: 32 }, (_, i) => '<button type="button" class="rr-db-pick-btn' + (initDbs.has(i) ? " active" : "") + '" data-pick-db="' + i + '">DB ' + i + "</button>").join("") +
          "</div>" +
        "</div>" +
        '<div class="grid grid-2" style="gap:10px;">' +
          '<div class="field"><label>Key Prefix Namespace Lock (e.g. ecom:)</label><input id="rrTmPrefix" class="mono" value="' + esc(seed.keyPrefix || "") + '" placeholder="Blank = all keys in allowed DBs" /></div>' +
          '<div class="field"><label>Expiry Policy</label><select id="rrTmExp"><option value="0">Never Expires</option><option value="7"' + (seed.expiresInDays === 7 ? " selected" : "") + '>7 Days (Short-Lived)</option><option value="30"' + (seed.expiresInDays === 30 ? " selected" : "") + '>30 Days</option><option value="90"' + (seed.expiresInDays === 90 ? " selected" : "") + '>90 Days (Recommended)</option><option value="180"' + (seed.expiresInDays === 180 ? " selected" : "") + '>180 Days</option><option value="365">1 Year</option></select></div>' +
        "</div>" +
        '<div class="rr-slider-card mb-10">' +
          '<div class="rr-slider-head"><strong>Rate Limit Ceiling</strong><span class="rr-slider-val" id="rrTmRateVal">' + (seed.rateLimitPerMin || 3000) + " req/min</span></div>" +
          '<input type="range" class="rr-range" id="rrTmRateRng" min="60" max="20000" step="60" value="' + (seed.rateLimitPerMin || 3000) + '" />' +
        "</div>" +
        '<div class="grid grid-2" style="gap:10px;">' +
          '<div class="field"><label>IP / CIDR Allowlist (Optional, comma-separated)</label><input id="rrTmIps" class="mono" value="' + esc(Array.isArray(seed.allowedIps) ? seed.allowedIps.join(", ") : "") + '" placeholder="e.g. 203.0.113.5, 103.21.244.0/22" /></div>' +
          '<div class="field"><label>Tags (comma-separated)</label><input id="rrTmTags" value="' + esc(Array.isArray(seed.tags) ? seed.tags.join(", ") : "") + '" placeholder="prod, ecom, api" /></div>' +
        "</div>" +
        '<div class="grid grid-3" style="gap:10px;">' +
          '<div class="field"><label>Mesh Relay Policy</label><select id="rrTmRelayPolicy"><option value="auto"' + ((seed.relayPolicy || "auto") === "auto" ? " selected" : "") + '>Auto (LAN/P2P/Relay)</option><option value="official_only"' + (seed.relayPolicy === "official_only" ? " selected" : "") + '>Official Relays Only</option><option value="strict_two_hop"' + (seed.relayPolicy === "strict_two_hop" ? " selected" : "") + '>Strict 2-Hop Blind</option></select></div>' +
          '<div class="field"><label>Allowed Continents (Geo-Fence)</label><input id="rrTmContinents" class="mono" value="' + esc(Array.isArray(seed.allowedContinents) ? seed.allowedContinents.join(", ") : "") + '" placeholder="e.g. EU, NA" /></div>' +
          '<div class="field"><label>Allowed Countries (ISO-2)</label><input id="rrTmCountries" class="mono" value="' + esc(Array.isArray(seed.allowedCountries) ? seed.allowedCountries.join(", ") : "") + '" placeholder="e.g. US, DE" /></div>' +
        "</div>" +
        '<div class="field"><label>Description / Purpose Note</label><input id="rrTmDesc" value="' + esc(seed.description || (presetObj ? presetObj.desc : "")) + '" placeholder="Optional note for your team" /></div>' +
        (!isEdit ? '<div class="field"><label>Import Existing Custom Token (Optional — blank = auto-generate jrt_)</label><input id="rrTmCustom" class="mono" placeholder="Leave blank for CSPRNG jrt_ token" /></div>' : "") +
        '<div class="flex justify-between gap-8 mt-12">' +
          '<button type="button" class="btn btn-ghost" id="rrTmCancel">Cancel</button>' +
          '<button type="button" class="btn" id="rrTmSubmit">' + (isEdit ? "Save Policy Changes" : "Generate Scoped Token & REDRELAY_URI →") + "</button>" +
        "</div>" +
      "</div>";

    document.body.appendChild(m);
    const close = () => m.remove();
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#rrTmClose").addEventListener("click", close);
    m.querySelector("#rrTmCancel").addEventListener("click", close);
    m.querySelector("#rrTmRateRng").addEventListener("input", (e) => { m.querySelector("#rrTmRateVal").textContent = e.target.value + " req/min"; });
    m.querySelector("#rrTmDbGrid").addEventListener("click", (e) => {
      const b = e.target.closest("[data-pick-db]");
      if (!b) return;
      const num = Number(b.getAttribute("data-pick-db"));
      if (initDbs.has(num) && initDbs.size > 1) { initDbs.delete(num); b.classList.remove("active"); }
      else { initDbs.add(num); b.classList.add("active"); }
    });

    m.querySelector("#rrTmSubmit").addEventListener("click", async () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return window.toast("Select a node first", { type: "warning" });
      const payload = {
        name: m.querySelector("#rrTmName").value.trim(),
        role: m.querySelector("#rrTmRole").value,
        allowedDbs: Array.from(initDbs).sort((a, z) => a - z),
        keyPrefix: m.querySelector("#rrTmPrefix").value.trim(),
        rateLimitPerMin: Number(m.querySelector("#rrTmRateRng").value || 3000),
        expiresInDays: Number(m.querySelector("#rrTmExp").value || 0),
        allowedIps: m.querySelector("#rrTmIps").value.trim(),
        tags: m.querySelector("#rrTmTags").value.trim(),
        relayPolicy: m.querySelector("#rrTmRelayPolicy") ? m.querySelector("#rrTmRelayPolicy").value : "auto",
        allowedContinents: m.querySelector("#rrTmContinents") ? m.querySelector("#rrTmContinents").value.trim() : "",
        allowedCountries: m.querySelector("#rrTmCountries") ? m.querySelector("#rrTmCountries").value.trim() : "",
        description: m.querySelector("#rrTmDesc").value.trim()
      };
      if (!isEdit && m.querySelector("#rrTmCustom")) payload.customToken = m.querySelector("#rrTmCustom").value.trim();

      const btn = m.querySelector("#rrTmSubmit");
      btn.disabled = true;
      try {
        if (isEdit) {
          await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/" + encodeURIComponent(editTok.id), { method: "PATCH", body: payload });
          close();
          window.toast("Token policy updated live!", { type: "success" });
        } else {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/create-advanced", { method: "POST", body: payload });
          close();
          window.toast("Scoped token '" + r.token.name + "' created!", { type: "success" });
          if (typeof window.revealTokenOnce === "function") window.revealTokenOnce(r.rawToken, r.connectionUri, r.envLine);
        }
        await refreshTokensOverview();
      } catch (err) {
        window.toast(err.message, { type: "error" });
        btn.disabled = false;
      }
    });
  }

  function renderTokensCards() {
    const mount = document.getElementById("rrTokCardsMount");
    if (!mount) return;
    let list = (overviewCache && overviewCache.tokens) ? overviewCache.tokens.slice() : [];
    const q = tokQuery.trim().toLowerCase();
    if (tokFilterRole !== "all") list = list.filter((t) => t.role === tokFilterRole);
    if (tokFilterStatus !== "all") list = list.filter((t) => t.status === tokFilterStatus);
    if (q) {
      list = list.filter((t) =>
        (t.name + " " + t.keyPrefix + " " + t.description + " " + (t.tags || []).join(" ") + " " + (t.allowedIps || []).join(" ")).toLowerCase().includes(q)
      );
    }

    const bulkBtn = document.getElementById("rrTokBulkRevBtn");
    const bulkCnt = document.getElementById("rrTokBulkCnt");
    if (bulkBtn) bulkBtn.classList.toggle("hidden", selectedTokenIds.size === 0);
    if (bulkCnt) bulkCnt.textContent = String(selectedTokenIds.size);

    if (!list.length) {
      mount.innerHTML =
        '<div class="rr-tok-empty">' +
          '<span class="badge b-amber">ZERO SCOPED API TOKENS</span>' +
          "<h4>Create Your First Least-Privilege Scoped Token</h4>" +
          "<p>Generate a <code>jrt_</code> token locked to specific DBs, key prefixes, rate limits &amp; optional IP allowlists — packed into a single <code>REDRELAY_URI</code> for your <code>.env</code>.</p>" +
          '<div class="flex gap-8 wrap" style="justify-content:center;">' +
            '<button type="button" class="btn btn-sm" id="rrTokEmptyCreateBtn">+ Create First Scoped Token</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" data-tok-sub="security">Explore Security Presets →</button>' +
          "</div>" +
        "</div>";
      return;
    }

    mount.innerHTML = '<div class="rr-tok-grid">' + list.map((t) => {
      const sel = selectedTokenIds.has(t.id);
      const stCls = t.status === "paused" ? "b-amber" : t.status === "expired" ? "b-red" : t.status === "expiring_soon" ? "b-brand" : "b-green";
      const stLabel = t.status === "paused" ? "FROZEN" : t.status === "expired" ? "EXPIRED" : t.status === "expiring_soon" ? "EXPIRING SOON" : "ACTIVE";
      return '<div class="rr-tok-card st-' + esc(t.status) + '">' +
        '<div class="flex justify-between items-center gap-8 wrap">' +
          '<div class="flex items-center gap-8">' +
            '<input type="checkbox" data-tok-chk="' + esc(t.id) + '"' + (sel ? " checked" : "") + ' aria-label="Select ' + esc(t.name) + '" />' +
            '<strong style="font-size:15px;">🔑 ' + esc(t.name) + "</strong>" +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            '<span class="badge ' + stCls + '">' + stLabel + "</span>" +
            '<span class="badge ' + (t.role === "readonly" ? "b-amber" : "b-purple") + '">' + esc(t.role.toUpperCase()) + "</span>" +
          "</div>" +
        "</div>" +
        (t.description ? ('<div class="muted text-xs">' + esc(t.description) + "</div>") : "") +
        '<div class="rr-tok-uri-strip"><code title="' + esc(t.uriHint) + '">' + esc(t.uriHint) + '</code><button type="button" class="btn btn-ghost btn-xs" data-tok-copy-uri="' + esc(t.uriHint) + '">Copy</button></div>' +
        '<div class="rr-tok-meta-pills">' +
          '<span class="badge b-cyan">DBs: [' + t.allowedDbs.join(",") + "]</span>" +
          '<span class="badge ' + (t.keyPrefix ? "b-green" : "b-purple") + '">' + (t.keyPrefix ? ("prefix: " + esc(t.keyPrefix)) : "all keys") + "</span>" +
          '<span class="badge b-cyan">' + t.rateLimitPerMin + '/m</span>' +
          (t.allowedIps.length ? ('<span class="badge b-green">IP Lock: ' + t.allowedIps.length + "</span>") : "") +
          (t.relayPolicy && t.relayPolicy !== "auto" ? ('<span class="badge b-amber">' + esc(t.relayPolicy) + "</span>") : "") +
          ((Array.isArray(t.allowedContinents) && t.allowedContinents.length) ? ('<span class="badge b-purple">Geo: ' + esc(t.allowedContinents.join(",")) + "</span>") : "") +
          ((Array.isArray(t.allowedCountries) && t.allowedCountries.length) ? ('<span class="badge b-purple">ISO: ' + esc(t.allowedCountries.join(",")) + "</span>") : "") +
          (t.expiresAt ? ('<span class="badge b-amber">Exp: ' + fmtRel(t.expiresAt) + "</span>") : "") +
          '<span class="badge b-purple">Hits: ' + Number(t.usageCount || 0).toLocaleString() + "</span>" +
          (t.activeWs ? ('<span class="badge b-green">' + t.activeWs + " WS live</span>") : "") +
        "</div>" +
        '<div class="flex justify-between items-center wrap gap-6 mt-4">' +
          '<span class="muted text-xs mono">Last used: ' + fmtRel(t.lastUsedAt) + "</span>" +
          '<div class="flex gap-4 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-tok-edit="' + esc(t.id) + '">✎ Policy</button>' +
            '<button type="button" class="btn btn-amber btn-xs" data-tok-freeze="' + esc(t.id) + '">' + (t.paused ? "▶ Resume" : "❄ Freeze") + "</button>" +
            '<button type="button" class="btn btn-ghost btn-xs" data-tok-rotate="' + esc(t.id) + '">↻ Rotate</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-tok-rev="' + esc(t.id) + '">✕ Revoke</button>' +
          "</div>" +
        "</div>" +
      "</div>";
    }).join("") + "</div>";
  }

  function renderDatabasesCards() {
    const mount = document.getElementById("rrDbsCardsMount");
    if (!mount) return;
    let list = (overviewCache && overviewCache.dbs) ? overviewCache.dbs.slice() : [];
    const q = dbQuery.trim().toLowerCase();
    if (dbFilterMode === "configured") list = list.filter((d) => d.configured);
    else if (dbFilterMode === "has_keys") list = list.filter((d) => d.keys > 0);
    if (q) list = list.filter((d) => ("db " + d.db + " " + d.name + " " + d.desc).toLowerCase().includes(q));

    if (!list.length) {
      mount.innerHTML = '<div class="muted text-sm" style="grid-column:1/-1;padding:24px;text-align:center;">No databases match this filter.</div>';
      return;
    }

    mount.innerHTML = list.map((d) =>
      '<div class="rr-db-card">' +
        '<div class="flex justify-between items-center gap-6">' +
          '<span class="flex items-center gap-6 mono" style="font-weight:800;font-size:13px;"><i class="rr-db-swatch" style="background:' + esc(d.color) + '"></i>DB ' + d.db + "</span>" +
          '<span class="badge ' + (d.keys > 0 ? "b-green" : "b-cyan") + '">' + d.keys.toLocaleString() + " keys</span>" +
        "</div>" +
        '<div style="font-size:15.5px;font-weight:800;">' + esc(d.name) + "</div>" +
        '<div class="muted text-xs">' + esc(d.desc || "Isolated Redis logical database") + "</div>" +
        '<div class="mono text-xs muted">Expiring: <strong>' + d.expires + "</strong> · Scoped Tokens: <strong>" + d.tokenCount + "</strong></div>" +
        (d.tokens && d.tokens.length
          ? ('<div class="flex gap-4 wrap">' + d.tokens.map((t) => '<span class="badge b-purple">' + esc(t.name) + " (" + esc(t.role === "readonly" ? "RO" : "RW") + ")</span>").join("") + "</div>")
          : "") +
        '<div class="flex gap-4 wrap mt-6">' +
          '<button type="button" class="btn btn-cyan btn-xs" data-db-act="connect" data-db="' + d.db + '">URI / Connect</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-act="browse" data-db="' + d.db + '">Browse</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-act="analyze" data-db="' + d.db + '">Analyze</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-act="edit" data-db="' + d.db + '">Edit</button>' +
          '<button type="button" class="btn btn-ghost btn-xs" data-db-act="export" data-db="' + d.db + '">Export</button>' +
          '<button type="button" class="btn btn-danger btn-xs" data-db-act="flush" data-db="' + d.db + '">Flush</button>' +
        "</div>" +
      "</div>"
    ).join("");
  }

  function renderUriStudio() {
    if (!overviewCache) return;
    const host = String(overviewCache.httpBase || location.origin).replace(/^https?:\/\//i, "");
    const nodeId = overviewCache.nodeId;
    const d = uriBuilderState.db;
    const app = String(uriBuilderState.app || "my_app").replace(/[^a-zA-Z0-9_-]/g, "_");
    const extra = (uriBuilderState.consistency !== "strong" ? ("&consistency=" + uriBuilderState.consistency) : "") +
                  (uriBuilderState.mode !== "auto" ? ("&mode=" + uriBuilderState.mode) : "");
    const uri = "redrelay://<YOUR_JRT_TOKEN>@" + host + "/" + d + "?node=" + nodeId + "&app=" + app + extra;
    const envEl = document.getElementById("rrUriLiveOut");
    if (envEl) envEl.textContent = "REDRELAY_URI=" + uri;

    const snips = {
      sdk: '# 1. Add to .env\nREDRELAY_URI=' + uri + '\n\n// 2. npm install redrelay-sdk\nconst { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis();\n\nawait redis.set("session:1", JSON.stringify({ ok: true }), "EX", 3600);\nconsole.log(await redis.get("session:1"));',
      express: '// lib/redis.js (Singleton for Next.js / Express)\nconst { RedRelayIORedis } = require("redrelay-sdk");\nconst globalForRedis = globalThis;\nconst redis = globalForRedis.redrelay || new RedRelayIORedis(process.env.REDRELAY_URI);\nif (process.env.NODE_ENV !== "production") globalForRedis.redrelay = redis;\nmodule.exports = redis;',
      py: 'import requests\n\nres = requests.post(\n    "' + overviewCache.httpBase + "/v1/" + nodeId + "/db/" + d + '",\n    headers={"Authorization": "Bearer <YOUR_JRT_TOKEN>"},\n    json=["SET", "hello", "from-python", "EX", "3600"]\n)\nprint(res.json())',
      curl: 'curl -X POST "' + overviewCache.httpBase + "/v1/" + nodeId + "/db/" + d + '" \\\n  -H "Authorization: Bearer <YOUR_JRT_TOKEN>" \\\n  -H "Content-Type: application/json" \\\n  -d \'["PING"]\'',
      go: '// Go net/http Gateway Call\nreq, _ := http.NewRequest("POST", "' + overviewCache.httpBase + "/v1/" + nodeId + "/db/" + d + '", strings.NewReader(`["GET","hello"]`))\nreq.Header.Set("Authorization", "Bearer <YOUR_JRT_TOKEN>")\nreq.Header.Set("Content-Type", "application/json")\nresp, _ := http.DefaultClient.Do(req)',
      ws: '// Persistent Ultra-Low-Latency WebSocket\nconst WebSocket = require("ws");\nconst ws = new WebSocket("' + overviewCache.wsBase + "/v1/" + nodeId + "/db/" + d + "?app=" + app + '", {\n  headers: { Authorization: "Bearer <YOUR_JRT_TOKEN>" }\n});\nws.on("open", () => ws.send(JSON.stringify({ id: 1, cmd: ["PING"] })));'
    };
    const codeEl = document.getElementById("rrUriCodeOut");
    if (codeEl) codeEl.textContent = snips[uriBuilderState.lang] || snips.sdk;
  }

  function hydrateOverviewUi() {
    if (!overviewCache) return;
    const st = overviewCache.stats || {};
    const hyg = overviewCache.hygiene || { score: 100, grade: "A+", checks: [] };
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    const ringHost = document.getElementById("rrTokScoreRingHost");
    if (ringHost) ringHost.innerHTML = scoreRingSvg(hyg.score, hyg.grade);
    setTxt("rrTokMasterHintBadge", "MASTER: " + (overviewCache.masterPasswordHint || "Not set"));

    setTxt("rrTokKpiAct", String(st.activeTokens || 0));
    setTxt("rrTokKpiRo", (st.readOnlyTokens || 0) + " RO · " + (st.ipLockedTokens || 0) + " IP-Lock");
    setTxt("rrTokKpiWarn", (st.pausedTokens || 0) + " / " + (st.expiringSoonTokens || 0));
    setTxt("rrTokKpiExp", (st.expiredTokens || 0) + " expired");
    setTxt("rrTokKpiHits", Number(st.totalHits || 0).toLocaleString());
    setTxt("rrTokKpiWs", String(st.activeWsClients || 0));
    setTxt("rrTokKpiDbs", (st.configuredDbs || 1) + " / 32");
    setTxt("rrTokKpiKeys", Number(st.totalKeys || 0).toLocaleString() + " keys");
    setTxt("rrTokKpiScore", hyg.score + "%");
    setTxt("rrTokKpiGrade", "Grade " + hyg.grade);
    setTxt("rrTokCntTok", String(st.totalTokens || 0));
    setTxt("rrTokCntDb", String(st.configuredDbs || 1));

    const uriDbSel = document.getElementById("rrUriDbSel");
    if (uriDbSel) {
      uriDbSel.innerHTML = (overviewCache.dbs || []).map((d) => '<option value="' + d.db + '">DB ' + d.db + " — " + esc(d.name) + "</option>").join("");
      uriDbSel.value = String(uriBuilderState.db);
    }
    const simSel = document.getElementById("rrSimTokSel");
    if (simSel) {
      const toks = overviewCache.tokens || [];
      simSel.innerHTML = toks.length
        ? toks.map((t) => '<option value="' + esc(t.id) + '">' + esc(t.name) + " (" + t.role + (t.keyPrefix ? (" · " + t.keyPrefix) : "") + ")</option>").join("")
        : '<option value="">No tokens yet (create one first)</option>';
    }

    const preMount = document.getElementById("rrTokPresetCards");
    if (preMount && overviewCache.presets) {
      preMount.innerHTML = Object.entries(overviewCache.presets).map(([k, p]) =>
        '<button type="button" class="rr-tok-preset-card" data-use-preset="' + esc(k) + '"><strong>' + esc(p.label) + "</strong><span>" + esc(p.desc) + "</span></button>"
      ).join("");
    }
    setTxt("rrHygBadge", hyg.grade + " (" + hyg.score + "%)");
    const hygBox = document.getElementById("rrHygChecksBox");
    if (hygBox) {
      hygBox.innerHTML = (hyg.checks || []).map((c) =>
        '<div class="rr-tok-check-row"><span>' + (c.ok ? "✅ " : "⚠️ ") + esc(c.label) + '</span><strong class="mono">' + esc(c.detail) + "</strong></div>"
      ).join("");
    }

    const audBox = document.getElementById("rrTokAuditList");
    if (audBox) {
      const logs = overviewCache.auditLogs || [];
      audBox.innerHTML = logs.length
        ? logs.map((l) => '<div class="rr-tok-check-row"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted text-xs">' + esc(l.message) + '</div></div><span class="mono muted text-xs">' + fmtRel(l.timestamp) + "</span></div>").join("")
        : '<div class="muted text-sm">No token security events recorded yet.</div>';
    }

    renderTokensCards();
    renderDatabasesCards();
    renderUriStudio();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  async function refreshTokensOverview() {
    mountTokensStudio();
    if (!window.state || !window.state.activeNodeId) return;
    try {
      overviewCache = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/tokens/overview?live=1");
      if (window.state) window.state.tokens = overviewCache.tokens || [];
      selectedTokenIds.clear();
      hydrateOverviewUi();
    } catch (err) {
      const m = document.getElementById("rrTokCardsMount");
      if (m) m.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-tok-sub]");
      if (sub) return switchSubTab(sub.getAttribute("data-tok-sub"));

      const dbMode = e.target.closest("[data-db-mode]");
      if (dbMode) {
        dbFilterMode = dbMode.getAttribute("data-db-mode");
        root.querySelectorAll("[data-db-mode]").forEach((b) => b.classList.toggle("active", b === dbMode));
        return renderDatabasesCards();
      }

      const ul = e.target.closest("[data-uri-lang]");
      if (ul) {
        uriBuilderState.lang = ul.getAttribute("data-uri-lang");
        root.querySelectorAll("[data-uri-lang]").forEach((b) => b.classList.toggle("active", b === ul));
        return renderUriStudio();
      }

      if (e.target && e.target.id === "rrTokEmptyCreateBtn") return openTokenStudioModal(null, null);

      const pre = e.target.closest("[data-use-preset]");
      if (pre && overviewCache && overviewCache.presets) {
        return openTokenStudioModal(null, overviewCache.presets[pre.getAttribute("data-use-preset")]);
      }

      const chk = e.target.closest("[data-tok-chk]");
      if (chk) {
        const id = chk.getAttribute("data-tok-chk");
        if (chk.checked) selectedTokenIds.add(id); else selectedTokenIds.delete(id);
        return renderTokensCards();
      }

      const cpUri = e.target.closest("[data-tok-copy-uri]");
      if (cpUri && typeof window.copyText === "function") {
        return window.copyText(cpUri.getAttribute("data-tok-copy-uri"));
      }

      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;

      const ed = e.target.closest("[data-tok-edit]");
      if (ed) {
        const tok = (overviewCache.tokens || []).find((x) => x.id === ed.getAttribute("data-tok-edit"));
        if (tok) return openTokenStudioModal(tok, null);
      }

      const fr = e.target.closest("[data-tok-freeze]");
      if (fr) {
        const id = fr.getAttribute("data-tok-freeze");
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/" + encodeURIComponent(id) + "/pause", { method: "POST", body: {} });
          window.toast(r.paused ? "Token FROZEN immediately!" : "Token RESUMED!", { type: r.paused ? "warning" : "success" });
          refreshTokensOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const rot = e.target.closest("[data-tok-rotate]");
      if (rot) {
        const id = rot.getAttribute("data-tok-rotate");
        return window.askConfirm({
          title: "Rotate API Token?",
          message: "Old secret immediately stops working and active WebSockets disconnect.",
          btnText: "Rotate Now",
          onConfirm: async () => {
            try {
              const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/" + encodeURIComponent(id) + "/rotate", { method: "POST" });
              window.toast("Token rotated!", { type: "success" });
              if (typeof window.revealTokenOnce === "function") window.revealTokenOnce(r.rawToken, r.connectionUri, r.envLine);
              refreshTokensOverview();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const rev = e.target.closest("[data-tok-rev]");
      if (rev) {
        const id = rev.getAttribute("data-tok-rev");
        return window.askConfirm({
          title: "Revoke & Delete Token?",
          message: "Apps using this token immediately lose access.",
          btnText: "Revoke Token",
          onConfirm: async () => {
            try {
              await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/" + encodeURIComponent(id), { method: "DELETE" });
              window.toast("Token revoked", { type: "warning" });
              refreshTokensOverview();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const dbAct = e.target.closest("[data-db-act]");
      if (dbAct) {
        const act = dbAct.getAttribute("data-db-act");
        const dbNum = Number(dbAct.getAttribute("data-db"));
        if (act === "connect") { uriBuilderState.db = dbNum; switchSubTab("uri"); }
        else if (act === "browse") {
          if (document.getElementById("browserDb")) document.getElementById("browserDb").value = String(dbNum);
          if (typeof window.switchTab === "function") window.switchTab("browser");
        } else if (act === "analyze" && typeof window.openAnalyzeDb === "function") window.openAnalyzeDb(dbNum);
        else if (act === "edit" && typeof window.openDbModal === "function") window.openDbModal(dbNum);
        else if (act === "export" && typeof window.exportDbJson === "function") window.exportDbJson(dbNum);
        else if (act === "flush") {
          window.askConfirm({
            title: "Flush Database #" + dbNum + "?",
            message: "Permanently deletes ALL keys in DB " + dbNum + ".",
            requireWord: "FLUSH",
            btnText: "Flush DB",
            onConfirm: async () => {
              try {
                await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", { method: "POST", body: { op: "db_flush", payload: { db: dbNum, confirm: "FLUSH" } } });
                window.toast("DB " + dbNum + " flushed!", { type: "warning" });
                refreshTokensOverview();
              } catch (err) { window.toast(err.message, { type: "error" }); }
            }
          });
        }
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrTokRefreshBtn", "click", refreshTokensOverview);
    on("rrTokCreateBtn", "click", () => openTokenStudioModal(null, null));
    on("rrTokCfgDbBtn", "click", () => { if (typeof window.openDbModal === "function") window.openDbModal(); });
    on("rrDbAddBtn2", "click", () => { if (typeof window.openDbModal === "function") window.openDbModal(); });

    on("rrTokSearchIn", "input", (e) => { tokQuery = e.target.value; renderTokensCards(); });
    on("rrTokRoleSel", "change", (e) => { tokFilterRole = e.target.value; renderTokensCards(); });
    on("rrTokStatSel", "change", (e) => { tokFilterStatus = e.target.value; renderTokensCards(); });
    on("rrDbSearchIn", "input", (e) => { dbQuery = e.target.value; renderDatabasesCards(); });

    on("rrTokBulkRevBtn", "click", () => {
      const nid = window.state && window.state.activeNodeId;
      const ids = Array.from(selectedTokenIds);
      if (!nid || !ids.length) return;
      window.askConfirm({
        title: "Revoke " + ids.length + " Selected Tokens?",
        message: "Immediately terminates all active connections for these tokens.",
        btnText: "Revoke Selected",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/bulk-revoke", { method: "POST", body: { tokenIds: ids } });
            window.toast("Revoked " + r.revokedCount + " tokens!", { type: "warning" });
            refreshTokensOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrTokPanicBtn", "click", () => {
      const nid = window.state && window.state.activeNodeId;
      if (!nid) return;
      window.askConfirm({
        title: "Emergency Panic Revoke ALL Tokens?",
        message: "Revokes EVERY scoped jrt_ token on this node and disconnects all app WebSockets immediately.",
        requireWord: "REVOKE",
        btnText: "Panic Revoke All",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/bulk-revoke", { method: "POST", body: { revokeAll: true } });
            window.toast("Panic Revoked " + r.revokedCount + " tokens (" + r.closedSockets + " sockets closed)!", { type: "warning" });
            refreshTokensOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrUriDbSel", "change", (e) => { uriBuilderState.db = Number(e.target.value || 0); renderUriStudio(); });
    on("rrUriAppIn", "input", (e) => { uriBuilderState.app = e.target.value; renderUriStudio(); });
    on("rrUriConsSel", "change", (e) => { uriBuilderState.consistency = e.target.value; renderUriStudio(); });
    on("rrUriModeSel", "change", (e) => { uriBuilderState.mode = e.target.value; renderUriStudio(); });
    on("rrUriCopyEnvBtn", "click", () => { if (typeof window.copyText === "function") window.copyText(document.getElementById("rrUriLiveOut").textContent || ""); });
    on("rrUriCopyCodeBtn", "click", () => { if (typeof window.copyText === "function") window.copyText(document.getElementById("rrUriCodeOut").textContent || ""); });

    const runUriVerify = async (livePing) => {
      const nid = window.state && window.state.activeNodeId;
      const uri = document.getElementById("rrUriTestIn").value.trim();
      const out = document.getElementById("rrUriVerifyOut");
      if (!nid || !uri) return window.toast("Paste a REDRELAY_URI first", { type: "warning" });
      out.innerHTML = '<div class="muted">Verifying URI policy' + (livePing ? " & pinging live Redis..." : "...") + "</div>";
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/verify-uri", { method: "POST", body: { uri, livePing } });
        out.innerHTML =
          '<div class="mb-8"><span class="badge ' + (r.valid ? "b-green" : "b-red") + '">' + (r.valid ? "✓ URI VERIFIED & READY" : "✕ POLICY CHECK FAILED") + "</span></div>" +
          (r.checks || []).map((c) => '<div class="rr-tok-check-row"><span>' + (c.ok ? "✅ " : "❌ ") + esc(c.label) + '</span><strong class="mono">' + esc(c.detail) + "</strong></div>").join("");
      } catch (err) {
        out.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
      }
    };
    on("rrUriVerifyPingBtn", "click", () => runUriVerify(true));
    on("rrUriVerifyOnlyBtn", "click", () => runUriVerify(false));

    on("rrSimRunBtn", "click", async () => {
      const nid = window.state && window.state.activeNodeId;
      const tokenId = document.getElementById("rrSimTokSel").value;
      const command = document.getElementById("rrSimCmdIn").value.trim();
      const out = document.getElementById("rrSimOut");
      if (!nid || !command) return;
      try {
        const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/tokens/test-prefix", { method: "POST", body: { tokenId, command } });
        out.innerHTML = '<div class="alert ' + (r.allowed ? "alert-ok" : "alert-err") + '"><strong>' + (r.allowed ? "✅ ALLOWED" : "⛔ BLOCKED") + "</strong><br/>" + esc(r.reason) + "</div>";
      } catch (err) {
        out.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
      }
    });
  }

  window.onTokensStudioNavAnchor = function (anchorId) {
    mountTokensStudio();
    if (anchorId === "dbsGrid") switchSubTab("databases");
    else if (anchorId === "tokensDirectoryCard") switchSubTab("tokens");
  };

  window.loadDbsAndTokens = async function v48LoadTokensStudio() {
    await refreshTokensOverview();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "dbs") {
      const sec = new URLSearchParams(location.search).get("section");
      window.onTokensStudioNavAnchor(sec);
      window.loadDbsAndTokens();
    }
  }, 80);
})();


