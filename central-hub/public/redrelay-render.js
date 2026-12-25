(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "fleet";
  let overviewCache = null;
  let selectedRenderNodeId = null;
  let blueprintCache = null;
  let blueprintMode = "yaml";
  let dataKeysCache = [];
  let countdownTimer = null;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");
  const fmtUptime = (s) => (typeof window.fmtUptime === "function" ? window.fmtUptime(s) : String(s || 0) + "s");

  function fmtCountdown(iso) {
    if (!iso) return "--:--";
    const sec = Math.max(0, Math.floor((new Date(iso).getTime() - Date.now()) / 1000));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  function ramRingSvg(pct, usedMb, maxMb, isOom) {
    const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
    const color = isOom ? "#ef4444" : clamped >= 70 ? "#f59e0b" : "#38bdf8";
    return '<div class="rr-ren-ring rr-hud-meter" style="--hud-col:' + color + ';">' +
      '<div class="rr-hud-meter-sub">RAM · ' + usedMb + "/" + maxMb + " MB</div>" +
      '<div class="rr-hud-meter-main">' + clamped + "%</div>" +
      '<div class="rr-hud-meter-track"><i style="width:' + clamped + '%"></i></div>' +
    "</div>";
  }

  function switchToggleHtml(id, title, desc, checked, badge, badgeCls) {
    return '<div class="rr-toggle-row">' +
      '<div class="rr-toggle-info">' +
        '<div class="rr-toggle-title"><span>' + esc(title) + "</span>" + (badge ? ('<span class="badge ' + (badgeCls || "b-cyan") + '">' + esc(badge) + "</span>") : "") + "</div>" +
        '<div class="rr-toggle-desc">' + esc(desc) + "</div>" +
      "</div>" +
      '<label class="rr-switch" aria-label="' + esc(title) + '"><input type="checkbox" id="' + id + '"' + (checked ? " checked" : "") + ' /><span class="rr-switch-track"></span></label>' +
    "</div>";
  }

  function getSelectedRenderNode() {
    const list = (overviewCache && overviewCache.nodes) || [];
    if (!list.length) return null;
    return list.find((x) => x.nodeId === selectedRenderNodeId) || list[0];
  }

  function mountRenderCommandCenter() {
    const tab = document.getElementById("tab-render");
    if (!tab || mounted) return;
    mounted = true;

    tab.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-ren-hero">' +
        '<div class="rr-ren-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-cyan">Render Cloud</span>' +
              '<span class="rr-ren-beacon"><i></i><span id="rrRenHeroLiveTxt">CHECKING FLEET...</span></span>' +
              '<span class="badge b-purple" id="rrRenHeroRttBadge">AVG RTT --</span>' +
            "</div>" +
            "<h3>24x7 Render Redis Fleet, Anti-Sleep Keep-Alive &amp; Blueprint Engine</h3>" +
            "<p>Monitor cgroup container memory, control 2m–14m keep-alive pings, rotate service-scoped <code>rrc_</code> credentials, pair HA failover standbys, trigger encrypted deploy hooks, and generate ready-to-deploy blueprints.</p>" +
          "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<button type="button" class="btn btn-sm" id="rrRenJumpConnectBtn">☁ Connect Render (API Key)</button>' +
            '<button type="button" class="btn btn-sm" id="rrRenJumpBlueprintBtn">+ Deploy New Service</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrRenPingAllBtn">⚡ Ping All Now</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrRenJumpCredsBtn">🔑 Scoped Keys</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrRenRefreshBtn" title="Refresh Render Fleet" aria-label="Refresh Render Fleet">↻</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. SUB-TAB NAVIGATION
      '<div class="rr-ren-subtabs" role="tablist" aria-label="Render Cloud Sections">' +
        '<button type="button" class="rr-ren-subtab active" data-ren-sub="fleet">Fleet Deck <span class="rr-ren-cnt ok" id="rrRenCntNodes">0</span></button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="connect">☁ Connect (API Key)</button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="keepalive">Keep-Alive &amp; Health</button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="creds">Scoped Keys (rrc_) <span class="rr-ren-cnt" id="rrRenCntCreds">0</span></button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="blueprint">Deploy Blueprint</button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="failover">HA Failover &amp; Data</button>' +
        '<button type="button" class="rr-ren-subtab" data-ren-sub="tuning">Tuning &amp; Deploy Hook</button>' +
      "</div>" +

      // 3. PANE A: FLEET DECK
      '<div data-ren-pane="fleet">' +
        '<div class="rr-ren-kpi-grid">' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">Render Services</div><div class="rr-ren-kpi-val" id="rrRenKpiNodes">0 / 0</div><div class="rr-ren-kpi-sub" id="rrRenKpiNodesSub">Online / Total</div></div>' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">Container RAM</div><div class="rr-ren-kpi-val mono" id="rrRenKpiRam">0 / 0M</div><div class="rr-ren-kpi-sub" id="rrRenKpiOom">OOM Guard Safe</div></div>' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">Keep-Alive RTT</div><div class="rr-ren-kpi-val mono" id="rrRenKpiRtt">-- ms</div><div class="rr-ren-kpi-sub" id="rrRenKpiUptime">Uptime: 100%</div></div>' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">Live Redis Keys</div><div class="rr-ren-kpi-val" id="rrRenKpiKeys">0</div><div class="rr-ren-kpi-sub" id="rrRenKpiOps">Across Render fleet</div></div>' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">Scoped Keys</div><div class="rr-ren-kpi-val" id="rrRenKpiCreds">0</div><div class="rr-ren-kpi-sub">Service-locked rrc_</div></div>' +
          '<div class="rr-ren-kpi"><div class="rr-ren-kpi-lbl">HA Failover</div><div class="rr-ren-kpi-val" id="rrRenKpiHa">0 linked</div><div class="rr-ren-kpi-sub">Standby protection</div></div>' +
        "</div>" +
        '<div id="rrRenFleetMount"></div>' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Live Keep-Alive Ping Latency Sparkline (ms)</span><span class="badge b-cyan" id="rrRenSparkNodeLbl">NO NODE</span></div>' +
            '<div class="rr-ren-spark-wrap"><canvas id="rrRenSparkCanvas" class="rr-ren-spark-canvas" aria-label="Render Ping Latency Sparkline"></canvas></div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Recent Render Control Plane Activity</span><span class="badge b-purple">MONGODB AUDIT</span></div>' +
            '<div id="rrRenRecentAudit" style="max-height:175px;overflow-y:auto;" class="muted text-sm">Loading activity...</div>' +
          "</div>" +
        "</div>" +
        '<div class="rr-ren-arch-box"><img src="/assets/render-keepalive.svg" alt="Render Cloud 5-Minute Keep-Alive & HA Standby Architecture" loading="lazy" /></div>' +
      "</div>" +

      // 3B. PANE CONNECT: API key -> hub provisions everything
      '<div data-ren-pane="connect" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Connect Render &mdash; 1-Click API Provisioning</span><span class="badge b-green">AUTO-MANAGED</span></div>' +
            '<p class="muted text-sm">No spare phone or PC? Paste your Render account API key below &mdash; Central Hub automatically creates, configures, and pairs your dedicated RedRelay Redis service on Render.</p>' +
            '<div class="field"><label>Render API Key (Dashboard &rarr; Account Settings &rarr; API Keys, Services read &amp; write)</label><input id="rrRenApiKeyIn" type="password" placeholder="rnd_..." autocomplete="new-password" /></div>' +
            '<div class="field hidden" id="rrRenWorkspaceField"><label>Workspace</label><select id="rrRenWorkspaceSel"></select></div>' +
            '<div class="grid grid-3" style="gap:10px;">' +
              '<div class="field"><label>Node / Service Name</label><input id="rrRenConnectNameIn" placeholder="redrelay-cloud-node" /></div>' +
              '<div class="field"><label>Region</label><select id="rrRenConnectRegionSel"><option value="singapore">Singapore (Asia-Pacific)</option><option value="oregon">Oregon (US West)</option><option value="frankfurt">Frankfurt (EU)</option><option value="ohio">Ohio (US East)</option><option value="virginia">Virginia (US East)</option></select></div>' +
              '<div class="field"><label>Plan</label><select id="rrRenConnectPlanSel"><option value="free">Free (sleeps after 15m idle)</option><option value="starter">Starter (always on, paid)</option></select></div>' +
            '</div>' +
            '<div class="flex gap-8 wrap mt-8">' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrRenConnectValidateBtn">1. Verify API Key</button>' +
              '<button type="button" class="btn btn-sm" id="rrRenConnectProvisionBtn">2. Connect &amp; Deploy Cloud Node</button>' +
            '</div>' +
            '<div class="muted text-xs mt-8">Your API key is encrypted at rest (AES-256-GCM), never shown again, and never injected into the created Render service. Disconnecting erases the stored key immediately.</div>' +
          '</div>' +
          '<div class="card">' +
            '<div class="card-title"><span>My Managed Render Node</span><span class="badge b-purple">STATUS</span></div>' +
            '<div id="rrRenConnectStatusBox" class="muted text-sm">Loading...</div>' +
            '<div class="flex gap-8 wrap mt-12">' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrRenConnectWakeBtn">Wake Node</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrRenConnectRefreshBtn">Refresh Status</button>' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrRenConnectDisconnectBtn">Delete &amp; Disconnect</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      // 4. PANE B: KEEP-ALIVE & HEALTH
      '<div data-ren-pane="keepalive" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Keep-Alive Anti-Sleep Scheduler</span><span class="badge b-green" id="rrRenKaBadge">ACTIVE</span></div>' +
            '<div class="field"><label>Target Render Service</label><select id="rrRenKaNodeSel"></select></div>' +
            '<div class="field"><label>Keep-Alive Ping Endpoint (<code>https://*.onrender.com/_redrelay/ping</code>)</label><input id="rrRenKaUrlIn" placeholder="https://my-redis.onrender.com/_redrelay/ping" /></div>' +
            '<div class="rr-slider-card mb-10">' +
              '<div class="rr-slider-head"><strong>Ping Interval (Render sleeps after 15m idle)</strong><span class="rr-slider-val" id="rrRenKaIntVal">5 min</span></div>' +
              '<input type="range" class="rr-range" id="rrRenKaIntRange" min="2" max="14" step="1" value="5" />' +
            "</div>" +
            '<div class="rr-toggle-list mb-14">' +
              switchToggleHtml("rrRenKaPausedChk", "Pause Automated Keep-Alive Pings", "Temporarily let this Render container sleep during maintenance windows.", false, "PAUSE", "b-amber") +
            "</div>" +
            '<div class="flex gap-8 wrap">' +
              '<button type="button" class="btn btn-sm" id="rrRenKaSaveBtn">Save Keep-Alive Config</button>' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrRenKaPingNowBtn">⚡ Ping /_redrelay/ping Now</button>' +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>24-Sample Ping-Pong History</span><span class="badge b-cyan" id="rrRenKaUptimeBadge">--% UP</span></div>' +
            '<div class="table-scroll" style="max-height:330px;overflow-y:auto;">' +
              '<table><thead><tr><th>Time</th><th>Result</th><th>HTTP</th><th>Latency</th><th>Detail</th></tr></thead>' +
              '<tbody id="rrRenPingHistBody"><tr><td colspan="5" class="muted">No pings recorded yet. Click Ping Now to probe.</td></tr></tbody></table>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 5. PANE C: SCOPED CREDENTIALS (rrc_)
      '<div data-ren-pane="creds" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Generate Service-Scoped Render Key</span><span class="badge b-green">ZERO-TOUCH BOOTSTRAP</span></div>' +
            '<div class="field"><label>Service Name Label</label><input id="rrRenCredNameIn" placeholder="e.g. render-singapore-primary" /></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Lock to RENDER_SERVICE_ID (Optional)</label><input id="rrRenCredSvcIdIn" placeholder="srv-xxxxxxxx (optional)" /></div>' +
              '<div class="field"><label>Expiry TTL Days (0 = Never)</label><input id="rrRenCredTtlIn" type="number" min="0" max="365" value="0" /></div>' +
            "</div>" +
            '<button type="button" class="btn btn-sm" id="rrRenCredGenBtn">🔑 Create Scoped rrc_ Key</button>' +
            '<div id="rrRenCredRevealBox" class="code-box hidden mt-12" style="color:#10b981;font-weight:700;"></div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Active Render Credentials (2-Phase Safe Rotate)</span><span class="badge b-purple">HMAC-SHA256</span></div>' +
            '<div id="rrRenCredListBox" class="muted text-sm">Loading Render credentials...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 6. PANE D: DEPLOY BLUEPRINT WIZARD
      '<div data-ren-pane="blueprint" class="hidden">' +
        '<div class="card mb-14">' +
          '<div class="card-title"><span>Interactive Render Deployment Blueprint Generator</span><span class="badge b-cyan">READY IN 2 MIN</span></div>' +
          '<div class="grid grid-3" style="gap:10px;">' +
            '<div class="field"><label>Render Service Name</label><input id="rrRenBpNameIn" value="redrelay-render-redis" /></div>' +
            '<div class="field"><label>Render Region</label><select id="rrRenBpRegionSel"><option value="singapore">Singapore (Closest to India)</option><option value="oregon">Oregon (US West)</option><option value="frankfurt">Frankfurt (EU)</option><option value="ohio">Ohio (US East)</option><option value="virginia">Virginia (US East)</option></select></div>' +
            '<div class="field"><label>Safe Redis Max Memory</label><select id="rrRenBpMemSel"><option value="180mb">180 MB (Extra Safe 512MB Free)</option><option value="220mb" selected>220 MB (Recommended Free)</option><option value="300mb">300 MB (Starter / High)</option><option value="1gb">1 GB (Standard 2GB+)</option></select></div>' +
          "</div>" +
          '<div class="flex justify-between items-center wrap gap-8 mt-8">' +
            '<div class="chips" id="rrRenBpModeChips">' +
              '<button type="button" class="chip active" data-ren-bp="yaml">render.yaml</button>' +
              '<button type="button" class="chip" data-ren-bp="docker">Dockerfile (Fast Boot)</button>' +
              '<button type="button" class="chip" data-ren-bp="pkg">package.json</button>' +
              '<button type="button" class="chip" data-ren-bp="env">Env Vars &amp; Commands</button>' +
            "</div>" +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="btn btn-cyan btn-xs" id="rrRenBpCopyBtn">Copy File</button>' +
              '<button type="button" class="btn btn-sm" id="rrRenBpDownloadBtn">⬇ Download File</button>' +
            "</div>" +
          "</div>" +
          '<div id="rrRenBpCodeBox" class="rr-ren-code mt-12">Generating blueprint...</div>' +
        "</div>" +
      "</div>" +

      // 7. PANE E: HA FAILOVER & LIVE DATA BROWSER
      '<div data-ren-pane="failover" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>1-Click HA Standby Pairing</span><span class="badge b-green">ZERO .ENV CHANGE</span></div>' +
            '<div class="field"><label>Render Standby Container</label><select id="rrRenHaStandbySel"></select></div>' +
            '<div class="field"><label>Primary Edge Node to Protect (Phone / PC)</label><select id="rrRenHaPrimarySel"></select></div>' +
            '<div class="flex gap-8 wrap mt-8">' +
              '<button type="button" class="btn btn-sm" id="rrRenHaAttachBtn">🛡 Pair as HA Standby + Sync</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrRenHaDetachBtn">Detach Standby</button>' +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Current HA Failover Mappings</span><span class="badge b-purple">LIVE ROUTES</span></div>' +
            '<div id="rrRenHaLinksBox" class="muted text-sm">No primary nodes paired to Render yet.</div>' +
          "</div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>Quick Render Live Data Inspector</span><div class="flex gap-6 wrap"><select id="rrRenDataNodeSel" style="width:190px;"></select><select id="rrRenDataDbSel" style="width:110px;"></select><button type="button" class="btn btn-cyan btn-xs" id="rrRenDataScanBtn">🔍 Scan Keys</button></div></div>' +
          '<div class="flex gap-8 mb-10"><input id="rrRenDataPatIn" value="*" placeholder="Pattern (e.g. session:* or *)" style="flex:1;" /></div>' +
          '<div class="browser-split">' +
            '<div class="table-scroll" style="max-height:280px;overflow-y:auto;"><table><thead><tr><th>Key</th><th>Type</th><th>TTL</th><th>Mem</th></tr></thead><tbody id="rrRenDataBody"><tr><td colspan="4" class="muted">Select an online Render service and click Scan Keys.</td></tr></tbody></table></div>' +
            '<div><div class="mono mb-8" id="rrRenDataKeyLbl" style="color:var(--green);font-size:12.5px;">Select a key to preview</div><div id="rrRenDataValBox" class="code-box" style="min-height:220px;max-height:260px;overflow-y:auto;">Click any key on the left to inspect live data on your Render container.</div></div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 8. PANE F: CONTAINER TUNING & ENCRYPTED DEPLOY HOOKS
      '<div data-ren-pane="tuning" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Live Container Memory &amp; Eviction Tuner</span><span class="badge b-amber" id="rrRenTuneCapBadge">OOM GUARD</span></div>' +
            '<div class="field"><label>Target Render Service</label><select id="rrRenTuneNodeSel"></select></div>' +
            '<div class="rr-slider-card mb-10">' +
              '<div class="rr-slider-head"><strong>Redis Max Memory</strong><span class="rr-slider-val" id="rrRenTuneMemVal">220 mb</span></div>' +
              '<input type="range" class="rr-range" id="rrRenTuneMemRange" min="64" max="360" step="8" value="220" />' +
            "</div>" +
            '<div class="field"><label>Eviction Policy</label><select id="rrRenTunePolSel"><option value="allkeys-lru">allkeys-lru (Recommended for Ephemeral Cache)</option><option value="noeviction">noeviction (Strict Durable)</option><option value="volatile-ttl">volatile-ttl (Expiring Keys First)</option><option value="allkeys-lfu">allkeys-lfu (Hot-Key Cache)</option><option value="volatile-lru">volatile-lru</option></select></div>' +
            '<button type="button" class="btn btn-sm" id="rrRenTuneSaveBtn">⚡ Apply Live to Render Redis</button>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Encrypted Render Deploy Hook &amp; Redeploy</span><span class="badge b-purple" id="rrRenHookStatusBadge">NOT SET</span></div>' +
            '<div class="field"><label>Render Deploy Hook URL (<code>https://api.render.com/deploy/srv-...</code>)</label><input id="rrRenHookUrlIn" type="password" placeholder="https://api.render.com/deploy/srv-xxx?key=yyy" autocomplete="new-password" /></div>' +
            '<div class="muted text-xs mb-12" id="rrRenHookHintTxt">Encrypted with AES-256-GCM in MongoDB. Find it in Render Dashboard → Service → Settings → Deploy Hook.</div>' +
            '<div class="flex gap-8 wrap">' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrRenHookSaveBtn">Save Encrypted Hook</button>' +
              '<button type="button" class="btn btn-amber btn-sm" id="rrRenRedeployBtn">🚀 Trigger Redeploy Now</button>' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrRenHookClearBtn">Clear</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";

    // Populate DB 0-31 select
    const dbSel = document.getElementById("rrRenDataDbSel");
    if (dbSel) {
      dbSel.innerHTML = Array.from({ length: 32 }, (_, i) => '<option value="' + i + '">DB ' + i + "</option>").join("");
    }

    bindEvents(tab);
    startCountdownTicker();
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function switchSubTab(sub) {
    activeSubTab = sub || "fleet";
    document.querySelectorAll(".rr-ren-subtab").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-ren-sub") === activeSubTab);
    });
    document.querySelectorAll("[data-ren-pane]").forEach((p) => {
      p.classList.toggle("hidden", p.getAttribute("data-ren-pane") !== activeSubTab);
    });
    if (activeSubTab === "blueprint") loadBlueprint();
    if (activeSubTab === "connect") refreshConnectStatus(false);
    if (activeSubTab === "fleet") drawPingSparkline();
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function drawPingSparkline() {
    const c = document.getElementById("rrRenSparkCanvas");
    const n = getSelectedRenderNode();
    const lbl = document.getElementById("rrRenSparkNodeLbl");
    if (lbl) lbl.textContent = n ? (n.nodeName + " · " + String(n.region || "cloud").toUpperCase()) : "NO NODE";
    if (!c || c.clientWidth === 0) return;

    const ctx = c.getContext("2d");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = c.clientWidth;
    const h = c.clientHeight || 154;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const hist = (n && n.ping && Array.isArray(n.ping.history)) ? n.ping.history.slice().reverse() : [];
    const isLight = document.documentElement.getAttribute("data-theme") === "light";
    if (!hist.length) {
      ctx.fillStyle = isLight ? "#64748b" : "#94a3b8";
      ctx.font = "12px ui-monospace, monospace";
      ctx.textAlign = "center";
      ctx.fillText("Click 'Ping All Now' to plot real /_redrelay/ping RTT samples", w / 2, h / 2);
      return;
    }

    const vals = hist.map((x) => Number(x.latencyMs || 0));
    const maxV = Math.max(50, ...vals) * 1.2;
    const padL = 36, padR = 12, padT = 14, padB = 22;
    const gw = Math.max(40, w - padL - padR);
    const gh = Math.max(40, h - padT - padB);

    ctx.strokeStyle = isLight ? "rgba(15,23,42,0.08)" : "rgba(148,163,184,0.14)";
    ctx.fillStyle = isLight ? "#475569" : "#94a3b8";
    ctx.font = "10px ui-monospace, monospace";
    ctx.textAlign = "left";
    for (let i = 0; i <= 2; i++) {
      const y = padT + (gh / 2) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillText(Math.round(maxV - (maxV / 2) * i) + "ms", 4, y + 3);
    }

    const step = hist.length > 1 ? gw / (hist.length - 1) : gw;
    const pts = hist.map((item, i) => ({
      x: padL + (hist.length > 1 ? i * step : gw / 2),
      y: padT + gh - (Number(item.latencyMs || 0) / maxV) * gh,
      ok: item.ok
    }));

    const grad = ctx.createLinearGradient(0, padT, 0, padT + gh);
    grad.addColorStop(0, "rgba(56,189,248,0.34)");
    grad.addColorStop(1, "rgba(56,189,248,0)");
    ctx.beginPath();
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 2.4;
    ctx.stroke();

    if (pts.length > 1) {
      ctx.lineTo(pts[pts.length - 1].x, padT + gh);
      ctx.lineTo(pts[0].x, padT + gh);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }

    pts.forEach((p) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.6, 0, Math.PI * 2);
      ctx.fillStyle = p.ok ? "#10b981" : "#ef4444";
      ctx.fill();
    });
  }

  function renderFleetCards() {
    const mount = document.getElementById("rrRenFleetMount");
    if (!mount) return;
    const nodes = (overviewCache && overviewCache.nodes) || [];
    if (!nodes.length) {
      mount.innerHTML =
        '<div class="rr-ren-empty">' +
          '<span class="badge b-cyan mb-10">ZERO RENDER CONTAINERS LINKED</span>' +
          "<h4>Deploy Your First 24x7 Render Redis Cloud Node</h4>" +
          "<p>Create a service-scoped <code>rrc_</code> key, copy the generated <code>render.yaml</code> or <code>Dockerfile</code>, and deploy on Render — it auto-pairs without Chrome and stays awake via 5-minute keep-alive pings.</p>" +
          '<div class="flex gap-8 wrap" style="justify-content:center;">' +
            '<button type="button" class="btn btn-sm" data-ren-sub="creds">1. Generate Scoped rrc_ Key</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" data-ren-sub="blueprint">2. Open Deploy Blueprint</button>' +
          "</div>" +
        "</div>";
      return;
    }

    const selNode = getSelectedRenderNode();
    mount.innerHTML = '<div class="rr-ren-fleet-grid">' + nodes.map((n) => {
      const p = n.ping || {};
      const isSel = selNode && selNode.nodeId === n.nodeId;
      const nextCd = p.paused ? "PAUSED" : fmtCountdown(p.nextPingAt);
      const cls = "rr-ren-card" + (n.online ? " is-online" : "") + (isSel ? " is-selected" : "") + (n.memory.oomRisk ? " is-oom" : "");
      return '<div class="' + cls + '" data-ren-pick="' + esc(n.nodeId) + '">' +
        '<div class="flex justify-between items-center gap-8 wrap">' +
          '<div class="flex items-center gap-6 wrap">' +
            '<strong style="font-size:15.5px;">☁️ ' + esc(n.nodeName) + "</strong>" +
            '<span class="badge ' + (n.online ? "b-green" : "b-amber") + '">' + (n.online ? "ONLINE" : "SLEEPING") + "</span>" +
            '<span class="badge b-cyan">' + esc(String(n.region || "cloud").toUpperCase()) + "</span>" +
            (n.memory.oomRisk ? '<span class="badge b-red">OOM RISK</span>' : "") +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-ren-ping="' + esc(n.nodeId) + '">Ping</button>' +
            (n.hasDeployHook ? ('<button type="button" class="btn btn-amber btn-xs" data-ren-redeploy="' + esc(n.nodeId) + '">Redeploy</button>') : "") +
            '<button type="button" class="btn btn-ghost btn-xs" data-ren-switch="' + esc(n.nodeId) + '">Focus</button>' +
          "</div>" +
        "</div>" +
        '<div class="rr-ren-card-body">' +
          ramRingSvg(n.memory.usedPct, n.memory.usedMb, n.memory.totalMb, n.memory.oomRisk) +
          '<div class="rr-ren-meta-grid">' +
            '<div><span>Service ID</span><strong>' + esc(n.serviceId) + "</strong></div>" +
            '<div><span>Last Ping / Next</span><strong>' + (p.lastPingMs != null ? (p.lastPingMs + "ms") : "--") + " · " + esc(nextCd) + "</strong></div>" +
            '<div><span>Redis Keys / Mem</span><strong>' + Number(n.redis.totalKeys || 0).toLocaleString() + " · " + esc(n.redis.usedMemoryHuman) + "</strong></div>" +
            '<div><span>Public IP / Up</span><strong>' + esc(n.ip || "—") + " · " + fmtUptime(n.uptimeSec) + "</strong></div>" +
            '<div><span>Keep-Alive</span><strong>' + (p.paused ? "PAUSED" : (Math.round((p.intervalMs || 300000) / 60000) + "m · " + Number(p.uptimePct ?? 100) + "%")) + "</strong></div>" +
            '<div><span>HA Standby</span><strong>' + (n.standbyFor && n.standbyFor.length ? (n.standbyFor.length + " primary") : "Direct") + "</strong></div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }).join("") + "</div>";
  }

  function hydrateNodeBoundPanels() {
    const n = getSelectedRenderNode();
    const nodes = (overviewCache && overviewCache.nodes) || [];
    const primaries = (overviewCache && overviewCache.primaryCandidates) || [];

    const fillSel = (id, list, valFn, txtFn, selVal) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = list.length
        ? list.map((x) => '<option value="' + esc(valFn(x)) + '">' + esc(txtFn(x)) + "</option>").join("")
        : '<option value="">No nodes available</option>';
      if (selVal && list.some((x) => valFn(x) === selVal)) el.value = selVal;
    };

    fillSel("rrRenKaNodeSel", nodes, (x) => x.nodeId, (x) => (x.online ? "● " : "○ ") + x.nodeName + " (" + x.region + ")", n && n.nodeId);
    fillSel("rrRenHaStandbySel", nodes, (x) => x.nodeId, (x) => (x.online ? "● " : "○ ") + x.nodeName, n && n.nodeId);
    fillSel("rrRenDataNodeSel", nodes, (x) => x.nodeId, (x) => (x.online ? "● " : "○ ") + x.nodeName, n && n.nodeId);
    fillSel("rrRenTuneNodeSel", nodes, (x) => x.nodeId, (x) => (x.online ? "● " : "○ ") + x.nodeName + " (" + x.memory.totalMb + "MB)", n && n.nodeId);
    fillSel("rrRenHaPrimarySel", primaries, (x) => x.nodeId, (x) => (x.online ? "● " : "○ ") + x.nodeName + " [" + x.runtimeType + "]", null);

    // Keep-Alive panel fields
    if (n) {
      const p = n.ping || {};
      const kaUrl = document.getElementById("rrRenKaUrlIn");
      if (kaUrl) kaUrl.value = n.keepAliveUrl || "";
      const intMin = Math.max(2, Math.min(14, Math.round((p.intervalMs || 300000) / 60000)));
      const rng = document.getElementById("rrRenKaIntRange");
      const rVal = document.getElementById("rrRenKaIntVal");
      if (rng) rng.value = String(intMin);
      if (rVal) rVal.textContent = intMin + " min";
      const pChk = document.getElementById("rrRenKaPausedChk");
      if (pChk) pChk.checked = Boolean(p.paused);
      const kaB = document.getElementById("rrRenKaBadge");
      if (kaB) { kaB.textContent = p.paused ? "PAUSED" : "ACTIVE (" + intMin + "m)"; kaB.className = "badge " + (p.paused ? "b-amber" : "b-green"); }
      const upB = document.getElementById("rrRenKaUptimeBadge");
      if (upB) upB.textContent = Number(p.uptimePct ?? 100) + "% UP";

      const phb = document.getElementById("rrRenPingHistBody");
      if (phb) {
        const hist = Array.isArray(p.history) ? p.history : [];
        phb.innerHTML = hist.length
          ? hist.map((h) =>
            "<tr><td class='mono'>" + esc(new Date(h.ts).toLocaleTimeString()) + "</td><td><span class='badge " + (h.ok ? "b-green" : "b-red") + "'>" + (h.ok ? "PONG" : "FAIL") + "</span></td><td class='mono'>" + (h.statusCode || "--") + "</td><td class='mono'>" + h.latencyMs + "ms</td><td class='muted text-xs'>" + esc(h.error || "Healthy") + "</td></tr>"
          ).join("")
          : '<tr><td colspan="5" class="muted">No pings recorded yet. Click Ping Now to probe.</td></tr>';
      }

      // Tuning & Deploy Hook fields
      const maxSafe = Math.max(96, Math.floor((n.memory.totalMb || 512) * 0.72));
      const tRng = document.getElementById("rrRenTuneMemRange");
      const tVal = document.getElementById("rrRenTuneMemVal");
      const curMb = parseInt(String(n.redis.maxMemoryHuman || "220").replace(/[^\d]/g, ""), 10) || 220;
      if (tRng) { tRng.max = String(maxSafe); tRng.value = String(Math.min(maxSafe, Math.max(64, curMb))); }
      if (tVal && tRng) tVal.textContent = tRng.value + " mb";
      const capB = document.getElementById("rrRenTuneCapBadge");
      if (capB) capB.textContent = "SAFE MAX " + maxSafe + "MB / " + (n.memory.totalMb || 512) + "MB";
      const polSel = document.getElementById("rrRenTunePolSel");
      if (polSel && n.redis.maxMemoryPolicy) polSel.value = n.redis.maxMemoryPolicy;

      const hSt = document.getElementById("rrRenHookStatusBadge");
      if (hSt) { hSt.textContent = n.hasDeployHook ? "ENCRYPTED" : "NOT SET"; hSt.className = "badge " + (n.hasDeployHook ? "b-green" : "b-purple"); }
      const hHint = document.getElementById("rrRenHookHintTxt");
      if (hHint) hHint.textContent = n.hasDeployHook ? ("Saved: " + n.deployHookHint) : "Encrypted with AES-256-GCM in MongoDB. Find it in Render Dashboard → Service → Settings → Deploy Hook.";
    }

    // HA Failover mappings list
    const haBox = document.getElementById("rrRenHaLinksBox");
    if (haBox) {
      const pairs = [];
      nodes.forEach((rn) => (rn.standbyFor || []).forEach((s) => pairs.push({ renderName: rn.nodeName, renderId: rn.nodeId, ...s })));
      haBox.innerHTML = pairs.length
        ? pairs.map((x) =>
          '<div class="rr-ren-row"><div><strong>' + esc(x.nodeName) + " → ☁️ " + esc(x.renderName) + '</strong><div class="muted text-xs">' + (x.activeTargetNodeId === x.renderId ? "CURRENTLY SERVING TRAFFIC" : "Warm HA Standby") + '</div></div><span class="badge ' + (x.enabled ? "b-green" : "b-amber") + '">' + (x.enabled ? "ACTIVE" : "OFF") + "</span></div>"
        ).join("")
        : '<div class="muted text-sm">No primary Phone/PC nodes attached to a Render standby yet.</div>';
    }

    // Scoped credentials list
    const credBox = document.getElementById("rrRenCredListBox");
    const creds = (overviewCache && overviewCache.credentials) || [];
    if (credBox) {
      credBox.innerHTML = creds.length
        ? creds.map((c) =>
          '<div class="rr-ren-row"><div><strong class="mono">' + esc(c.serviceName) + '</strong> <span class="badge ' + (c.status === "rotating" ? "b-amber" : "b-green") + '">' + esc(String(c.status).toUpperCase()) + '</span><div class="muted text-xs mono">' + esc(c.secretHint) + " · gen " + (c.generation || 1) + (c.allowedServiceId ? (" · locked " + esc(c.allowedServiceId)) : "") + '</div></div><div class="flex gap-6"><button type="button" class="btn btn-cyan btn-xs" data-ren-cred-rot="' + esc(c.credId) + '">Rotate</button><button type="button" class="btn btn-danger btn-xs" data-ren-cred-rev="' + esc(c.credId) + '">Revoke</button></div></div>'
        ).join("")
        : '<div class="muted text-sm">No Render credentials yet — create a scoped <code>rrc_</code> key on the left.</div>';
    }

    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function hydrateOverviewUi() {
    const st = (overviewCache && overviewCache.stats) || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    setTxt("rrRenHeroLiveTxt", (st.onlineNodes || 0) + " ONLINE · " + (st.totalNodes || 0) + " RENDER SERVICES");
    setTxt("rrRenHeroRttBadge", st.avgPingMs != null ? ("AVG PING " + st.avgPingMs + "ms") : "PING READY");
    setTxt("rrRenCntNodes", String(st.totalNodes || 0));
    setTxt("rrRenCntCreds", String(st.activeCredentials || 0));

    const navBadge = document.getElementById("navRenderOnlineBadge");
    if (navBadge) {
      const on = Number(st.onlineNodes || 0);
      navBadge.textContent = on ? String(on) : "0";
      navBadge.style.background = on ? "var(--cyan)" : "var(--amber)";
      navBadge.classList.toggle("hidden", Number(st.totalNodes || 0) === 0);
    }

    setTxt("rrRenKpiNodes", (st.onlineNodes || 0) + " / " + (st.totalNodes || 0));
    setTxt("rrRenKpiNodesSub", (st.offlineNodes || 0) ? (st.offlineNodes + " sleeping") : "All containers awake");
    setTxt("rrRenKpiRam", (st.totalRamUsedMb || 0) + " / " + (st.totalRamMaxMb || 0) + "M");
    setTxt("rrRenKpiOom", st.oomRiskCount ? (st.oomRiskCount + " container(s) >=85% RAM!") : "OOM Guard Safe");
    setTxt("rrRenKpiRtt", st.avgPingMs != null ? (st.avgPingMs + " ms") : "-- ms");
    const sel = getSelectedRenderNode();
    setTxt("rrRenKpiUptime", "Uptime: " + Number((sel && sel.ping && sel.ping.uptimePct) ?? 100) + "%");
    setTxt("rrRenKpiKeys", Number(st.totalKeys || 0).toLocaleString());
    setTxt("rrRenKpiCreds", String(st.activeCredentials || 0));
    setTxt("rrRenKpiHa", (st.failoverAttachedCount || 0) + " linked");

    const auditBox = document.getElementById("rrRenRecentAudit");
    const logs = (overviewCache && overviewCache.recentLogs) || [];
    if (auditBox) {
      auditBox.innerHTML = logs.length
        ? logs.map((l) => '<div class="rr-ren-row" style="padding:7px 10px;font-size:11.5px;"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted">' + esc(l.message) + '</div></div><span class="mono muted">' + esc(new Date(l.timestamp).toLocaleTimeString()) + "</span></div>").join("")
        : '<div class="muted text-sm">No Render control plane events recorded yet.</div>';
    }

    renderFleetCards();
    hydrateNodeBoundPanels();
    drawPingSparkline();
  }

  async function refreshRenderOverview() {
    mountRenderCommandCenter();
    try {
      overviewCache = await window.api("/api/render/overview");
      const nodes = overviewCache.nodes || [];
      if (!selectedRenderNodeId || !nodes.some((x) => x.nodeId === selectedRenderNodeId)) {
        selectedRenderNodeId = nodes[0] ? nodes[0].nodeId : null;
      }
      hydrateOverviewUi();
    } catch (err) {
      const m = document.getElementById("rrRenFleetMount");
      if (m) m.innerHTML = '<div class="alert alert-err">Failed to load Render Cloud overview: ' + esc(err.message) + "</div>";
    }
  }

  async function loadBlueprint() {
    const box = document.getElementById("rrRenBpCodeBox");
    if (!box) return;
    try {
      const qs = new URLSearchParams({
        serviceName: (document.getElementById("rrRenBpNameIn") && document.getElementById("rrRenBpNameIn").value.trim()) || "redrelay-render-redis",
        region: (document.getElementById("rrRenBpRegionSel") && document.getElementById("rrRenBpRegionSel").value) || "singapore",
        maxMemory: (document.getElementById("rrRenBpMemSel") && document.getElementById("rrRenBpMemSel").value) || "220mb"
      });
      const r = await window.api("/api/render/blueprint?" + qs.toString());
      blueprintCache = r.blueprint;
      renderBlueprintText();
    } catch (err) {
      box.textContent = "Failed to generate blueprint: " + err.message;
    }
  }

  function renderBlueprintText() {
    const box = document.getElementById("rrRenBpCodeBox");
    if (!box || !blueprintCache) return;
    const bp = blueprintCache;
    if (blueprintMode === "yaml") box.textContent = bp.renderYaml;
    else if (blueprintMode === "docker") box.textContent = bp.dockerfile;
    else if (blueprintMode === "pkg") box.textContent = bp.packageJson;
    else {
      box.textContent =
        "# Render Native Web Service Commands\n" +
        "Build Command : " + bp.nativeBuildCmd + "\n" +
        "Start Command : " + bp.nativeStartCmd + "\n" +
        "Health Check  : " + bp.healthCheckPath + "\n" +
        "Keep-Alive    : " + bp.keepAlivePath + " (auto-pinged every 5m by Hub)\n\n" +
        "# Environment Variables to set in Render Dashboard:\n" +
        bp.envVars.map((ev) => ev.key + "=" + ev.value + "   # " + ev.note).join("\n");
    }
  }

  function startCountdownTicker() {
    if (countdownTimer) return;
    countdownTimer = setInterval(() => {
      if (document.hidden) return; // v6.4 render
      const tab = document.getElementById("tab-render");
      if (!tab || tab.classList.contains("hidden")) return;
      if (activeSubTab === "fleet" && overviewCache && overviewCache.nodes && overviewCache.nodes.length) {
        renderFleetCards();
      }
    }, 15000);
  }

  async function scanRenderData() {
    const nodeId = document.getElementById("rrRenDataNodeSel").value;
    const db = Number(document.getElementById("rrRenDataDbSel").value || 0);
    const pattern = document.getElementById("rrRenDataPatIn").value.trim() || "*";
    const tb = document.getElementById("rrRenDataBody");
    if (!nodeId) { tb.innerHTML = '<tr><td colspan="4" class="muted">No Render service selected.</td></tr>'; return; }
    tb.innerHTML = '<tr><td colspan="4" class="muted">Scanning live Render DB ' + db + "...</td></tr>";
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nodeId) + "/admin", {
        method: "POST",
        body: { op: "keys_scan", payload: { db, pattern, cursor: "0", type: "all" } }
      });
      const items = (r.data && r.data.items) || [];
      dataKeysCache = items;
      tb.innerHTML = items.length
        ? items.map((k, idx) =>
          '<tr><td class="mono" style="color:var(--cyan);cursor:pointer;word-break:break-all;" data-ren-kidx="' + idx + '">' + esc(k.key) + '</td><td><span class="badge b-purple">' + esc(k.type) + '</span></td><td class="mono">' + (k.ttl < 0 ? "∞" : k.ttl + "s") + '</td><td class="mono muted">' + fmtBytes(k.memBytes) + "</td></tr>"
        ).join("")
        : '<tr><td colspan="4" class="muted">No keys found in DB ' + db + ".</td></tr>";
    } catch (err) {
      tb.innerHTML = '<tr><td colspan="4" class="muted">Scan failed: ' + esc(err.message) + "</td></tr>";
    }
  }

  // ---- Render Connect (API key -> hub provisions the node) ----
  let connectCache = null;
  let connectWorkspaces = [];

  function renderConnectPane() {
    const box = document.getElementById("rrRenConnectStatusBox");
    if (!box) return;
    const c = (connectCache && connectCache.connect) || {};
    const node = connectCache && connectCache.node;
    const svc = connectCache && connectCache.service;
    if (!c.connected) {
      box.innerHTML = '<div class="muted text-sm">Not connected yet. Paste your Render API key on the left — Central Hub will create the service, install RedRelay, and auto-pair your cloud node.</div>';
      return;
    }
    const nodeState = node ? (node.online ? "ONLINE" : "OFFLINE / SLEEPING") : "WAITING FOR FIRST BOOT";
    box.innerHTML =
      '<div class="rr-ren-row"><div><strong>' + esc(c.serviceName) + '</strong><div class="muted text-xs mono">' + esc(c.serviceId) + " · " + esc(c.region) + " · " + esc(c.plan) + '</div></div>' +
      '<span class="badge ' + (node && node.online ? "b-green" : "b-amber") + '">' + nodeState + "</span></div>" +
      '<div class="muted text-sm mt-8">Workspace: ' + esc(c.workspaceName) + " · API key: " + esc(c.apiKeyHint) + " (encrypted, kabhi wapas nahi dikhti)</div>" +
      (c.serviceUrl ? '<div class="muted text-sm">URL: <span class="mono">' + esc(c.serviceUrl) + "</span></div>" : "") +
      (svc && svc.deployStatus ? '<div class="muted text-sm">Latest deploy: <strong>' + esc(svc.deployStatus) + "</strong></div>" : "") +
      (svc && svc.error ? '<div class="muted text-sm">Render status check: ' + esc(svc.error) + "</div>" : "") +
      '<div class="muted text-xs mt-8">Free plan sach: 15 min idle par service so jata hai, Wake dabane par ~1 min me jagta hai. Data snapshot se restore hota hai. Hamesha-on chahiye to Starter plan chuno.</div>';
  }

  async function refreshConnectStatus(withRefresh) {
    try {
      connectCache = await window.api("/api/render/connect/status" + (withRefresh ? "?refresh=1" : ""));
      renderConnectPane();
    } catch (err) {
      const box = document.getElementById("rrRenConnectStatusBox");
      if (box) box.innerHTML = '<div class="muted text-sm">Connect status load failed: ' + esc(err.message) + "</div>";
    }
  }

  function bindConnectEvents() {
    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };

    on("rrRenConnectValidateBtn", "click", async () => {
      const key = document.getElementById("rrRenApiKeyIn").value.trim();
      if (!key) return window.toast("Pehle Render API key paste karo", { type: "warning" });
      const btn = document.getElementById("rrRenConnectValidateBtn");
      btn.disabled = true;
      try {
        const r = await window.api("/api/render/connect/validate", { method: "POST", body: { apiKey: key } });
        connectWorkspaces = r.workspaces || [];
        const sel = document.getElementById("rrRenWorkspaceSel");
        sel.innerHTML = connectWorkspaces.map((w) => '<option value="' + esc(w.id) + '">' + esc(w.name) + "</option>").join("");
        document.getElementById("rrRenWorkspaceField").classList.toggle("hidden", connectWorkspaces.length < 2);
        window.toast("API key valid hai — workspace: " + (connectWorkspaces[0] ? connectWorkspaces[0].name : ""), { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
      finally { btn.disabled = false; }
    });

    on("rrRenConnectProvisionBtn", "click", async () => {
      const key = document.getElementById("rrRenApiKeyIn").value.trim();
      if (!key) return window.toast("Pehle Render API key paste karo", { type: "warning" });
      const btn = document.getElementById("rrRenConnectProvisionBtn");
      btn.disabled = true;
      btn.textContent = "Hub Render par node bana raha hai...";
      try {
        const r = await window.api("/api/render/connect/provision", {
          method: "POST",
          body: {
            apiKey: key,
            ownerId: document.getElementById("rrRenWorkspaceSel").value || undefined,
            serviceName: document.getElementById("rrRenConnectNameIn").value.trim() || undefined,
            region: document.getElementById("rrRenConnectRegionSel").value,
            plan: document.getElementById("rrRenConnectPlanSel").value
          }
        });
        document.getElementById("rrRenApiKeyIn").value = "";
        window.toast(r.message || "Render node ban gaya!", { type: "success" });
        await refreshConnectStatus(true);
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
      finally { btn.disabled = false; btn.textContent = "🚀 Connect & Create My Cloud Node"; }
    });

    on("rrRenConnectWakeBtn", "click", async () => {
      try {
        const r = await window.api("/api/render/connect/wake", { method: "POST" });
        window.toast(r.message || "Wake ping bhej diya", { type: "success" });
        setTimeout(() => refreshConnectStatus(true), 15000);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenConnectRefreshBtn", "click", () => refreshConnectStatus(true));

    on("rrRenConnectDisconnectBtn", "click", () => {
      return window.askConfirm({
        title: "Disconnect Render Cloud Node?",
        message: "Hub Render par ye service DELETE kar dega, node revoke hoga aur stored API key bhool jayegi. Ye wapas nahi hoga.",
        btnText: "Delete & Disconnect",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/render/connect/disconnect", { method: "POST", body: { deleteService: true } });
            window.toast(r.message || "Disconnected", { type: "warning" });
            await refreshConnectStatus(false);
            refreshRenderOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });
  }

  function bindEvents(tab) {
    tab.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-ren-sub]");
      if (sub) return switchSubTab(sub.getAttribute("data-ren-sub"));

      const bpTab = e.target.closest("[data-ren-bp]");
      if (bpTab) {
        blueprintMode = bpTab.getAttribute("data-ren-bp");
        tab.querySelectorAll("[data-ren-bp]").forEach((x) => x.classList.toggle("active", x === bpTab));
        return renderBlueprintText();
      }

      const pingBtn = e.target.closest("[data-ren-ping]");
      if (pingBtn) {
        e.stopPropagation();
        const nid = pingBtn.getAttribute("data-ren-ping");
        pingBtn.disabled = true;
        try {
          const r = await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/ping-now", { method: "POST" });
          const p = r.ping || {};
          window.toast(p.ok ? ("PONG OK in " + p.latencyMs + "ms!") : ("Ping failed: " + (p.error || p.statusCode)), { type: p.ok ? "success" : "warning" });
          await refreshRenderOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        finally { pingBtn.disabled = false; }
        return;
      }

      const redBtn = e.target.closest("[data-ren-redeploy]");
      if (redBtn) {
        e.stopPropagation();
        const nid = redBtn.getAttribute("data-ren-redeploy");
        return window.askConfirm({
          title: "Trigger Render Container Redeploy?",
          message: "Sends a live POST to your encrypted Render Deploy Hook URL.",
          btnText: "Trigger Redeploy",
          onConfirm: async () => {
            try {
              await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/redeploy", { method: "POST" });
              window.toast("Render redeploy triggered!", { type: "success" });
              refreshRenderOverview();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const swBtn = e.target.closest("[data-ren-switch]");
      if (swBtn) {
        e.stopPropagation();
        const nid = swBtn.getAttribute("data-ren-switch");
        if (typeof window.selectActiveNode === "function") window.selectActiveNode(nid);
        if (typeof window.switchTab === "function") window.switchTab("overview");
        return;
      }

      const pickCard = e.target.closest("[data-ren-pick]");
      if (pickCard) {
        selectedRenderNodeId = pickCard.getAttribute("data-ren-pick");
        renderFleetCards();
        hydrateNodeBoundPanels();
        drawPingSparkline();
        return;
      }

      const rotBtn = e.target.closest("[data-ren-cred-rot]");
      if (rotBtn) {
        const cid = rotBtn.getAttribute("data-ren-cred-rot");
        try {
          const r = await window.api("/api/cloud/credentials/" + encodeURIComponent(cid) + "/rotate", { method: "POST" });
          const box = document.getElementById("rrRenCredRevealBox");
          if (box) { box.classList.remove("hidden"); box.textContent = "# 2-Phase Rotation Key (Old key stays valid until Render restarts):\n" + r.envLine; }
          window.toast("2-phase rotation started!", { type: "success" });
          refreshRenderOverview();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const revBtn = e.target.closest("[data-ren-cred-rev]");
      if (revBtn) {
        const cid = revBtn.getAttribute("data-ren-cred-rev");
        return window.askConfirm({
          title: "Revoke Render Scoped Credential?",
          message: "Immediately disconnects any Render container bound to this key.",
          btnText: "Revoke Key",
          onConfirm: async () => {
            try {
              await window.api("/api/cloud/credentials/" + encodeURIComponent(cid), { method: "DELETE" });
              window.toast("Render credential revoked", { type: "warning" });
              refreshRenderOverview();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const kCell = e.target.closest("[data-ren-kidx]");
      if (kCell) {
        const item = dataKeysCache[Number(kCell.getAttribute("data-ren-kidx"))];
        const nid = document.getElementById("rrRenDataNodeSel").value;
        const db = Number(document.getElementById("rrRenDataDbSel").value || 0);
        if (!item || !nid) return;
        document.getElementById("rrRenDataKeyLbl").textContent = "DB " + db + " · " + item.key + " (" + item.type + ")";
        document.getElementById("rrRenDataValBox").textContent = "Loading value...";
        try {
          const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/admin", {
            method: "POST",
            body: { op: "key_get", payload: { db, key: item.key } }
          });
          const d = r.data || {};
          let txt = d.value ?? "";
          if (d.type === "string") { try { txt = JSON.stringify(JSON.parse(txt), null, 2); } catch {} }
          else txt = JSON.stringify(txt, null, 2);
          document.getElementById("rrRenDataValBox").textContent = String(txt);
        } catch (err) {
          document.getElementById("rrRenDataValBox").textContent = "Error: " + err.message;
        }
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrRenRefreshBtn", "click", refreshRenderOverview);
    on("rrRenJumpBlueprintBtn", "click", () => switchSubTab("blueprint"));
    on("rrRenJumpConnectBtn", "click", () => switchSubTab("connect"));
    bindConnectEvents();
    on("rrRenJumpCredsBtn", "click", () => switchSubTab("creds"));

    on("rrRenPingAllBtn", "click", async () => {
      const nodes = (overviewCache && overviewCache.nodes) || [];
      if (!nodes.length) return window.toast("No Render services linked yet", { type: "warning" });
      let okCnt = 0;
      for (const n of nodes) {
        try {
          const r = await window.api("/api/render/nodes/" + encodeURIComponent(n.nodeId) + "/ping-now", { method: "POST" });
          if (r.ping && r.ping.ok) okCnt++;
        } catch {}
      }
      window.toast("Pinged " + nodes.length + " Render service(s): " + okCnt + " PONG OK!", { type: okCnt ? "success" : "warning" });
      refreshRenderOverview();
    });

    on("rrRenKaNodeSel", "change", (e) => { selectedRenderNodeId = e.target.value; hydrateNodeBoundPanels(); });
    on("rrRenTuneNodeSel", "change", (e) => { selectedRenderNodeId = e.target.value; hydrateNodeBoundPanels(); });
    on("rrRenKaIntRange", "input", (e) => { document.getElementById("rrRenKaIntVal").textContent = e.target.value + " min"; });
    on("rrRenTuneMemRange", "input", (e) => { document.getElementById("rrRenTuneMemVal").textContent = e.target.value + " mb"; });

    on("rrRenKaSaveBtn", "click", async () => {
      const nid = document.getElementById("rrRenKaNodeSel").value;
      if (!nid) return window.toast("Select a Render service first", { type: "warning" });
      try {
        await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/keepalive", {
          method: "POST",
          body: {
            keepAliveUrl: document.getElementById("rrRenKaUrlIn").value.trim(),
            intervalMin: Number(document.getElementById("rrRenKaIntRange").value || 5),
            paused: Boolean(document.getElementById("rrRenKaPausedChk").checked)
          }
        });
        window.toast("Render keep-alive config saved!", { type: "success" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenKaPingNowBtn", "click", async () => {
      const nid = document.getElementById("rrRenKaNodeSel").value;
      if (!nid) return window.toast("Select a Render service first", { type: "warning" });
      try {
        const r = await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/ping-now", { method: "POST" });
        const p = r.ping || {};
        window.toast(p.ok ? ("PONG OK in " + p.latencyMs + "ms!") : ("Ping failed: " + (p.error || p.statusCode)), { type: p.ok ? "success" : "warning" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenCredGenBtn", "click", async () => {
      try {
        const r = await window.api("/api/cloud/credentials", {
          method: "POST",
          body: {
            provider: "render",
            serviceName: document.getElementById("rrRenCredNameIn").value.trim() || "render-redis-node",
            allowedServiceId: document.getElementById("rrRenCredSvcIdIn").value.trim(),
            ttlDays: Number(document.getElementById("rrRenCredTtlIn").value || 0)
          }
        });
        const box = document.getElementById("rrRenCredRevealBox");
        if (box) {
          box.classList.remove("hidden");
          box.textContent = "# Add this to Render Environment Variables (Shown Once):\n" + r.envLine;
        }
        window.toast("Scoped Render key created!", { type: "success" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    ["rrRenBpNameIn", "rrRenBpRegionSel", "rrRenBpMemSel"].forEach((id) => on(id, "change", loadBlueprint));
    on("rrRenBpCopyBtn", "click", () => {
      const box = document.getElementById("rrRenBpCodeBox");
      if (box && typeof window.copyText === "function") window.copyText(box.textContent || "");
    });
    on("rrRenBpDownloadBtn", "click", () => {
      const box = document.getElementById("rrRenBpCodeBox");
      if (!box) return;
      const fname = blueprintMode === "yaml" ? "render.yaml" : blueprintMode === "docker" ? "Dockerfile" : blueprintMode === "pkg" ? "package.json" : "render-env.txt";
      const blob = new Blob([box.textContent || ""], { type: "text/plain" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = fname;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });

    const handleHa = async (detach) => {
      const standbyId = document.getElementById("rrRenHaStandbySel").value;
      const primaryId = document.getElementById("rrRenHaPrimarySel").value;
      if (!standbyId || !primaryId) return window.toast("Select both a Render standby and a primary Phone/PC node", { type: "warning" });
      try {
        await window.api("/api/render/nodes/" + encodeURIComponent(standbyId) + "/failover-attach", {
          method: "POST",
          body: { primaryNodeId: primaryId, detach, syncNow: !detach }
        });
        window.toast(detach ? "Standby detached" : "Render paired as HA Standby + snapshot mirrored!", { type: "success" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrRenHaAttachBtn", "click", () => handleHa(false));
    on("rrRenHaDetachBtn", "click", () => handleHa(true));
    on("rrRenDataScanBtn", "click", scanRenderData);
    on("rrRenDataPatIn", "keydown", (e) => { if (e.key === "Enter") scanRenderData(); });

    on("rrRenTuneSaveBtn", "click", async () => {
      const nid = document.getElementById("rrRenTuneNodeSel").value;
      if (!nid) return window.toast("Select a Render service first", { type: "warning" });
      try {
        const r = await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/memory-tune", {
          method: "POST",
          body: {
            maxmemory: document.getElementById("rrRenTuneMemRange").value + "mb",
            policy: document.getElementById("rrRenTunePolSel").value
          }
        });
        window.toast("Applied " + r.maxmemory + " (" + r.policy + ") live on Render Redis!", { type: "success" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenHookSaveBtn", "click", async () => {
      const nid = document.getElementById("rrRenTuneNodeSel").value;
      const url = document.getElementById("rrRenHookUrlIn").value.trim();
      if (!nid || !url) return window.toast("Select a service and paste your Render Deploy Hook URL", { type: "warning" });
      try {
        await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/deploy-hook", {
          method: "POST",
          body: { deployHookUrl: url }
        });
        document.getElementById("rrRenHookUrlIn").value = "";
        window.toast("Encrypted Render Deploy Hook saved!", { type: "success" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenHookClearBtn", "click", async () => {
      const nid = document.getElementById("rrRenTuneNodeSel").value;
      if (!nid) return;
      try {
        await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/deploy-hook", { method: "POST", body: { clear: true } });
        window.toast("Deploy hook cleared", { type: "info" });
        refreshRenderOverview();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrRenRedeployBtn", "click", () => {
      const nid = document.getElementById("rrRenTuneNodeSel").value;
      if (!nid) return window.toast("Select a Render service first", { type: "warning" });
      window.askConfirm({
        title: "Trigger Render Redeploy?",
        message: "Triggers an immediate deploy using your stored encrypted Render Deploy Hook.",
        btnText: "Trigger Redeploy",
        onConfirm: async () => {
          try {
            await window.api("/api/render/nodes/" + encodeURIComponent(nid) + "/redeploy", { method: "POST" });
            window.toast("Render redeploy triggered!", { type: "success" });
            refreshRenderOverview();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });
  }

  // Live SSE hook called by redrelay-core.js on every cloud_ping event!
  window.onRenderCloudPingEvent = function (d) {
    if (!overviewCache || !Array.isArray(overviewCache.nodes) || !d || !d.nodeId) return;
    const target = overviewCache.nodes.find((x) => x.nodeId === d.nodeId);
    if (!target) return;
    target.ping = Object.assign({}, target.ping || {}, {
      lastPingAt: d.lastPingAt,
      lastPingMs: d.latencyMs,
      lastPingOk: d.ok,
      pingCount: d.pingCount,
      uptimePct: d.uptimePct,
      intervalMs: d.intervalMs || (target.ping && target.ping.intervalMs) || 300000,
      paused: Boolean(d.paused),
      nextPingAt: d.nextPingAt,
      history: Array.isArray(d.history) ? d.history : (target.ping && target.ping.history) || []
    });
    const tab = document.getElementById("tab-render");
    if (tab && !tab.classList.contains("hidden")) {
      hydrateOverviewUi();
    }
  };

  window.loadRenderCloudTab = async function v43LoadRenderTab() {
    mountRenderCommandCenter();
    await refreshRenderOverview();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "render") {
      window.loadRenderCloudTab();
    }
  }, 80);
})();


