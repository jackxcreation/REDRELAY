(function () {
  "use strict";

  let activeSubTab = "deck";
  let statusCache = null;
  let workflowsCache = null;
  let historyFilter = "all";
  let historyQuery = "";
  let yamlMode = "yml";
  let yamlCache = null;
  let countdownTimer = null;
  let mounted = false;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));

  // Mirror of server sanitizeGithubRepoName (github-orchestrator.js v9.9).
  function validateGithubRepoNameClient(raw) {
    const value = String(raw == null ? "" : raw).trim();
    if (!value) return { ok: false, value: "", error: "Repository name is required." };
    if (value.length > 100) return { ok: false, value: "", error: "Repository name must be 100 characters or fewer." };
    if (value === "." || value === "..") return { ok: false, value: "", error: "Repository name cannot be '.' or '..'." };
    if (value.startsWith(".") || value.endsWith(".")) return { ok: false, value: "", error: "Repository name cannot start or end with a dot." };
    if (value.includes("..")) return { ok: false, value: "", error: "Repository name cannot contain consecutive dots." };
    if (/\.git$/i.test(value)) return { ok: false, value: "", error: "Repository name cannot end with '.git'." };
    if (!/^[a-zA-Z0-9._-]+$/.test(value)) return { ok: false, value: "", error: "Repository name may only contain letters, numbers, dots, hyphens and underscores." };
    return { ok: true, value, error: "" };
  }

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec || 0)));
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    const rs = s % 60;
    if (m < 60) return m + "m " + rs + "s";
    const h = Math.floor(m / 60);
    return h + "h " + (m % 60) + "m";
  }

  function fmtCountdown(endsAtIso) {
    if (!endsAtIso) return { text: "--:--", sec: 0 };
    const remMs = Math.max(0, new Date(endsAtIso).getTime() - Date.now());
    const sec = Math.floor(remMs / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return {
      text: h > 0 ? (h + "h " + pad(m) + "m") : (pad(m) + ":" + pad(s)),
      sec
    };
  }

  function ringSvg(pct, color, mainTxt, subTxt) {
    const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
    return '<div class="rr-gh-ring-wrap rr-hud-meter" style="--hud-col:' + color + ';">' +
      '<div class="rr-hud-meter-sub">' + esc(subTxt) + "</div>" +
      '<div class="rr-hud-meter-main">' + esc(mainTxt) + "</div>" +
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

  function mountCommandCenter() {
    const tab = document.getElementById("tab-github");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-gh-upgraded");

    const dataCard = document.getElementById("ghQuickActionsCard");
    if (dataCard) dataCard.classList.add("rr-gh-keep");

    const root = document.createElement("div");
    root.id = "rrGhProRoot";
    root.innerHTML =
      '<div class="rr-gh-hero">' +
        '<div class="rr-gh-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-purple">GitHub Workflows</span>' +
              '<span class="badge b-amber" id="rrGhHeroConnBadge">CHECKING...</span>' +
              '<span class="badge b-green" id="rrGhHeroAutoBadge">AUTO-PILOT</span>' +
              '<span class="badge b-cyan" id="rrGhHeroRateBadge">API --</span>' +
            "</div>" +
            "<h3>Blue-Green Cloud Pool, Durable Bridge &amp; Live Runner Orchestrator</h3>" +
            "<p>Launch custom Slot A/B runners, inspect live GitHub job step timelines, manage Bridge OpLog &amp; DLQ, rotate single-use encrypted secrets, and monitor API rate limits in real time.</p>" +
          "</div>" +
          '<div class="rr-gh-actions-row">' +
            '<button type="button" class="btn btn-sm" id="rrGhLaunchModalBtn">+ Launch Custom Run</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrGhRotateNowBtn">↻ Blue-Green Rotate</button>' +
            '<button type="button" class="btn btn-amber btn-sm" id="rrGhPauseBtn">⏸ Pause Auto</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrGhReconcileBtn">⟲ Reconcile API</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrGhForceAttachBtn" title="Clear stale runner pointer & attach any live GitHub runner">⚡ Reattach Runner</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrGhSyncYamlBtn">⇅ Sync YAML v5</button>' +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrGhRefreshAllBtn" title="Refresh All" aria-label="Refresh GitHub Panel">↻</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div id="rrGhPermBanner" class="rr-gh-perm-banner hidden"></div>' +
      '<div id="rrGhPolicyWarnBanner" class="v5-gh-warn mb-10"><strong>Backup &amp; Maintenance Policy:</strong> Use GitHub-hosted runners (<code>ubuntu-latest</code>) only for <strong>temporary emergency failover</strong> or <strong>short scheduled maintenance windows</strong>. Continuous 24/7 chaining can trigger GitHub ToS restrictions or account bans. For 24/7 permanent backup, use Render, a VPS, a second phone, or a <code>self-hosted</code> runner.</div>' +

      '<div class="rr-gh-subtabs" role="tablist" aria-label="GitHub Panel Sections">' +
        '<button type="button" class="rr-gh-subtab active" data-gh-sub="deck">Command Deck</button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="schedule">Schedule &amp; Caps <span class="rr-gh-cnt" id="rrGhCntSched">0</span></button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="history">Run History <span class="rr-gh-cnt" id="rrGhCntRuns">0</span></button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="data">Live Data Browser</button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="bridge">Bridge &amp; DLQ <span class="rr-gh-cnt" id="rrGhCntDlq">0</span></button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="repo">Repo, Secrets &amp; YAML</button>' +
        '<button type="button" class="rr-gh-subtab" data-gh-sub="settings">Orchestrator Settings</button>' +
      "</div>" +

      '<div data-gh-pane="deck">' +
        '<div class="rr-gh-kpi-grid">' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Active Workflow</div><div class="rr-gh-kpi-val mono" id="rrGhKpiWf">--</div><div class="rr-gh-kpi-sub" id="rrGhKpiWfSub">Standby</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Remaining Budget</div><div class="rr-gh-kpi-val mono" id="rrGhKpiRem">--:--</div><div class="rr-gh-kpi-sub" id="rrGhKpiEnd">Planned End: --</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Live Keys / Mem</div><div class="rr-gh-kpi-val" id="rrGhKpiKeys">0</div><div class="rr-gh-kpi-sub" id="rrGhKpiMem">Mem: --</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Success / Avg Dur</div><div class="rr-gh-kpi-val" id="rrGhKpiRate">--%</div><div class="rr-gh-kpi-sub" id="rrGhKpiAvgDur">Avg: --</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Bridge / DLQ</div><div class="rr-gh-kpi-val" id="rrGhKpiBridge">Idle</div><div class="rr-gh-kpi-sub" id="rrGhKpiDlq">Pending: 0 · DLQ: 0</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Failover Routing</div><div class="rr-gh-kpi-val" id="rrGhKpiFailover">Direct</div><div class="rr-gh-kpi-sub" id="rrGhKpiCreds">Active Keys: 0</div></div>' +
        "</div>" +
        '<div class="rr-gh-slots-grid" id="rrGhSlotsGrid"></div>' +
        '<div class="rr-gh-arch-card"><img src="/assets/github-bluegreen.svg" alt="GitHub Blue-Green Zero-Loss Handover Architecture" loading="lazy" /></div>' +
      "</div>" +

      '<div data-gh-pane="history" class="hidden">' +
        '<div class="card">' +
          '<div class="card-title">' +
            '<span>Workflow Run Ledger (Unique Workflow IDs)</span>' +
            '<div class="flex gap-8 wrap items-center">' +
              '<input id="rrGhSearchIn" placeholder="Search wf_id, #runId, profile, slot..." style="width:230px;min-height:34px;padding:6px 10px;font-size:12px;" />' +
              '<button type="button" class="btn btn-danger btn-xs" id="rrGhPurgeBtn">Purge Stale Runs</button>' +
            "</div>" +
          "</div>" +
          '<div class="chips mb-10" id="rrGhFilterChips">' +
            '<button type="button" class="chip active" data-rr-ghf="all">All Runs</button>' +
            '<button type="button" class="chip" data-rr-ghf="active">Active / Dispatch</button>' +
            '<button type="button" class="chip" data-rr-ghf="closed">Closed / Retired</button>' +
            '<button type="button" class="chip" data-rr-ghf="failed">Failed / Timeout</button>' +
            '<button type="button" class="chip" data-rr-ghf="cancelled">Cancelled</button>' +
          "</div>" +
          '<div class="table-scroll" style="max-height:460px;overflow-y:auto;">' +
            '<table><thead><tr><th>Workflow ID</th><th>Status / Proof</th><th>Slot / Profile</th><th>Started</th><th>Duration</th><th>Keys</th><th>Reason</th><th>Actions</th></tr></thead>' +
            '<tbody id="rrGhRunsTbody"><tr><td colspan="8" class="muted">Loading workflow runs...</td></tr></tbody></table>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div data-gh-pane="data" class="hidden" id="rrGhDataHost"></div>' +

      '<div data-gh-pane="bridge" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Durable MongoDB OpLog Bridge State</span><button type="button" class="btn btn-cyan btn-xs" id="rrGhBridgeRefreshBtn">↻ Refresh Ops</button></div>' +
            '<div id="rrGhBridgeStatesBox" class="muted text-sm">Loading bridge state...</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Dead-Letter Queue (DLQ)</span><button type="button" class="btn btn-danger btn-xs" id="rrGhDlqClearBtn">Clear All DLQ</button></div>' +
            '<div id="rrGhDlqBox" class="muted text-sm">No dead-letter operations recorded.</div>' +
          "</div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title"><span>Recent Bridge OpLog Entries (Latest 40)</span><span class="badge b-purple">ATOMIC LUA</span></div>' +
          '<div class="table-scroll" style="max-height:360px;overflow-y:auto;">' +
            '<table><thead><tr><th>Seq</th><th>Op ID</th><th>DB</th><th>Command / Key</th><th>State</th><th>Attempts</th><th>Time</th></tr></thead>' +
            '<tbody id="rrGhBridgeOpsBody"><tr><td colspan="7" class="muted">No buffered operations yet.</td></tr></tbody></table>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div data-gh-pane="repo" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>GitHub Control Plane Diagnostics <span class="badge b-cyan" id="rrGhHealthScoreBadge">--</span></span><button type="button" class="btn btn-sm" id="rrGhRunHealthBtn">🩺 Run Health Check</button></div>' +
            '<div id="rrGhHealthChecksBox" class="muted text-sm">Click <strong>Run Health Check</strong> to verify token access, repo privacy, workflow YAML parity, and live API rate limits.</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Actions Secrets Matrix (Names &amp; Rotation)</span><span class="badge b-purple">ZERO PLAINTEXT</span></div>' +
            '<div id="rrGhSecretsBox" class="muted text-sm">Run Health Check to inspect <code>REDRELAY_CLOUD_KEY_A</code> and <code>REDRELAY_CLOUD_KEY_B</code> status.</div>' +
            '<div class="flex gap-8 wrap mt-12">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-gh-rot-secret="a">Rotate Slot A Secret</button>' +
              '<button type="button" class="btn btn-cyan btn-xs" data-gh-rot-secret="b">Rotate Slot B Secret</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="card">' +
          '<div class="card-title">' +
            '<span>Managed Hardened Workflow Preview</span>' +
            '<div class="flex gap-6 wrap">' +
              '<button type="button" class="chip active" data-gh-yaml="yml">.github/workflows/redrelay-ci.yml</button>' +
              '<button type="button" class="chip" data-gh-yaml="js">scripts/ci-verify.js</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrGhCopyYamlBtn">Copy</button>' +
              '<button type="button" class="btn btn-sm" id="rrGhPushYamlBtn">Push to Repo</button>' +
            "</div>" +
          "</div>" +
          '<div id="rrGhYamlBox" class="rr-gh-yaml-box">Loading workflow preview...</div>' +
        "</div>" +
      "</div>" +

      '<div data-gh-pane="schedule" id="rrGhSchedPane" class="hidden">' +
        '<div class="rr-gh-kpi-grid mb-14">' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Operating Mode</div><div class="rr-gh-kpi-val" id="rrGhSchModeVal">BACKUP-ONLY</div><div class="rr-gh-kpi-sub">Safe ToS guard</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Runs Today (24h)</div><div class="rr-gh-kpi-val mono" id="rrGhSchQuotaVal">0 / 3</div><div class="rr-gh-kpi-sub">Daily safety cap</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Max Backup Window</div><div class="rr-gh-kpi-val mono" id="rrGhSchMaxWinVal">60 min</div><div class="rr-gh-kpi-sub">Auto-stop on return</div></div>' +
          '<div class="rr-gh-kpi"><div class="rr-gh-kpi-lbl">Runner Target</div><div class="rr-gh-kpi-val mono" id="rrGhSchTargetVal">ubuntu-latest</div><div class="rr-gh-kpi-sub">Hosted or self-hosted</div></div>' +
        "</div>" +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Schedule Temporary Backup / Maintenance Window</span><span class="badge b-cyan">PLANNED STANDBY</span></div>' +
            '<div class="muted text-xs mb-10">Schedule a short GitHub standby window before restarting/updating your Termux phone or primary server. It auto-stops once primary returns.</div>' +
            '<div class="field"><label>Window Label</label><input id="rrGhSchLabelIn" placeholder="e.g. Phone update maintenance" maxlength="80" /></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Start Date &amp; Time</label><input id="rrGhSchStartIn" type="datetime-local" /></div>' +
              '<div class="field"><label>Duration (mins)</label><select id="rrGhSchDurSel"><option value="15">15 min</option><option value="30">30 min</option><option value="45" selected>45 min</option><option value="60">60 min</option><option value="90">90 min</option><option value="120">120 min</option></select></div>' +
            "</div>" +
            '<div class="field"><label>Optional Node to Protect (Failover Target)</label><select id="rrGhSchNodeSel"><option value="">Canonical GitHub Standby Only</option></select></div>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrGhAddSchedBtn">+ Schedule Backup Window</button>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Upcoming &amp; Recent Maintenance Windows</span><span class="badge b-purple" id="rrGhSchListBadge">0</span></div>' +
            '<div id="rrGhSchListMount" class="muted text-xs">No maintenance windows scheduled yet.</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      '<div data-gh-pane="settings" class="hidden">' +
        '<div class="v5-gh-warn"><strong>Safety Note:</strong> Always connect a <strong>dedicated secondary GitHub account</strong> (never your primary work/personal account). Automated runners on free GitHub accounts can trigger platform restrictions if run continuously 24x7.</div>' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>GitHub Account Connection</span><span class="badge b-amber" id="rrGhSetConnBadge">NOT CONNECTED</span></div>' +
            '<div id="rrGhSetConnectBody">' +
              '<div class="flex gap-8 wrap items-center mb-10">' +
                '<button type="button" class="btn btn-sm" id="rrGhOauthBtn">Connect GitHub (OAuth)</button>' +
                '<span class="muted text-xs">or paste a scoped PAT (<code>repo</code> + <code>workflow</code>):</span>' +
              "</div>" +
              '<div class="flex gap-8 wrap mb-10">' +
                '<input id="rrGhPatIn" type="password" placeholder="ghp_xxxxxxxxxxxx" style="flex:1;min-width:200px;" />' +
                '<button type="button" class="btn btn-cyan btn-sm" id="rrGhPatBtn">Connect PAT</button>' +
              "</div>" +
              '<div class="mono muted text-xs" id="rrGhCbUrlBox">Callback URL: --</div>' +
            "</div>" +
            '<div class="flex gap-8 wrap mt-12">' +
              '<button type="button" class="btn btn-danger btn-sm hidden" id="rrGhDiscBtn">Disconnect GitHub</button>' +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Repository, Profile &amp; Memory Defaults</span><span class="badge b-cyan">RUNNER SPEC</span></div>' +
            '<div class="field"><label>Runner Private Repo Name</label><input id="rrGhRepoIn" placeholder="redrelay-cloud-runner" /></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Preferred CI Profile</label><select id="rrGhProfileSel"><option value="auto">Auto Rotate (All 5)</option></select></div>' +
              '<div class="field"><label>Redis Max Memory Override</label><select id="rrGhMemSel"><option value="">Auto (40% Runner RAM)</option><option value="512mb">512 MB</option><option value="1gb">1 GB</option><option value="2gb">2 GB</option><option value="4gb">4 GB</option></select></div>' +
            "</div>" +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Min Runtime (mins)</label><input id="rrGhMinRtIn" type="number" min="15" max="300" value="45" /></div>' +
              '<div class="field"><label>Max Runtime (mins)</label><input id="rrGhMaxRtIn" type="number" min="30" max="340" value="240" /></div>' +
            "</div>" +
            '<div class="field"><label>Rotation Lead Time (seconds before exit)</label><input id="rrGhLeadSecIn" type="number" min="60" max="900" value="180" /></div>' +
            '<div class="grid grid-3" style="gap:8px;">' +
              '<div class="field"><label>Daily Run Cap</label><input id="rrGhDailyLimIn" type="number" min="1" max="12" value="3" /></div>' +
              '<div class="field"><label>Max Backup Min</label><input id="rrGhMaxWinIn" type="number" min="15" max="180" value="60" /></div>' +
              '<div class="field"><label>Runner Target</label><select id="rrGhTargetSel"><option value="ubuntu-latest">GitHub Hosted</option><option value="self-hosted">Self-Hosted (0 Min)</option></select></div>' +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="grid grid-2">' +
          '<div class="card">' +
            '<div class="card-title"><span>Automation &amp; Failover Policy Toggles</span><span class="badge b-green">LIVE POLICY</span></div>' +
            '<div class="rr-toggle-list">' +
              switchToggleHtml("rrGhTogBackupOnly", "Backup-Only Safe Mode (Recommended)", "Prevents continuous 24/7 chaining & caps each hosted backup run to protect your GitHub account.", true, "SAFE", "b-green") +
              switchToggleHtml("rrGhTogAutoStop", "Auto-Stop Runner on Primary Return", "Automatically cancels temporary GitHub backup run after primary node completes failback.", true, "AUTO-STOP", "b-cyan") +
              switchToggleHtml("rrGhTogAutoRot", "Auto Blue-Green Rotation (24/7 — High Ban Risk)", "Only runs when Backup-Only Mode is OFF or Runner Target is Self-Hosted.", false, "ROTATE", "b-amber") +
              switchToggleHtml("rrGhTogBridge", "Zero-Error Durable MongoDB Bridge", "Journal live writes to MongoDB during runner changeover gaps.", false, "ZERO-LOSS", "b-green") +
              switchToggleHtml("rrGhTogBackup", "Emergency Failover Backup", "Auto-boot GitHub runner if Phone & Render standbys go offline.", false, "HA", "b-purple") +
              switchToggleHtml("rrGhTogPaused", "Pause All Automation", "Temporarily halt auto-rotation and emergency runner dispatches.", false, "PAUSE", "b-amber") +
              switchToggleHtml("rrGhTogAlertFail", "Alert on Runner Failure", "Raise console alert notifications when a runner fails or times out.", true, "ALERT", "b-brand") +
              switchToggleHtml("rrGhTogAutoClean", "Auto-Cleanup Failed Records", "Flag preference to keep historical ledger tidy.", false, "TIDY", "b-cyan") +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Durable Bridge MongoDB Connection</span><span class="badge b-purple" id="rrGhBridgeSavedBadge">NOT SET</span></div>' +
            '<div class="field"><label>Separate Public TLS MongoDB URI (SSRF-Guarded)</label><input id="rrGhBridgeUriIn" type="password" placeholder="mongodb+srv://user:pass@cluster.mongodb.net/redrelay_bridge" autocomplete="new-password" /></div>' +
            '<div class="muted text-xs mb-14" id="rrGhBridgeHintTxt">Leave blank when saving to preserve the existing encrypted URI.</div>' +
            '<div class="flex gap-8 wrap">' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrGhTestBridgeBtn">Test Bridge Connection</button>' +
              '<button type="button" class="btn btn-sm" id="rrGhSaveAllBtn">Save Orchestrator Settings</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);

    const dataHost = document.getElementById("rrGhDataHost");
    if (dataHost && dataCard) dataHost.appendChild(dataCard);

    if (!document.getElementById("rrGhLaunchModal")) {
      const modal = document.createElement("div");
      modal.id = "rrGhLaunchModal";
      modal.className = "modal-bg hidden";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      modal.innerHTML =
        '<div class="modal">' +
          '<div class="modal-head"><h3>Launch Custom GitHub Cloud Runner</h3><button type="button" class="btn btn-ghost btn-sm" data-action="close-modal" data-modal="rrGhLaunchModal">✕</button></div>' +
          '<div class="grid grid-2" style="gap:10px;">' +
            '<div class="field"><label>Target Slot</label><select id="rrGhModSlot"><option value="">Auto Alternate</option><option value="a">Slot A (REDRELAY_CLOUD_KEY_A)</option><option value="b">Slot B (REDRELAY_CLOUD_KEY_B)</option></select></div>' +
            '<div class="field"><label>Redis Max Memory</label><select id="rrGhModMem"><option value="">Default (Auto 40%)</option><option value="512mb">512 MB</option><option value="1gb">1 GB</option><option value="2gb">2 GB</option><option value="4gb">4 GB</option></select></div>' +
          "</div>" +
          '<div class="field"><label>CI Verification Profile</label><select id="rrGhModProf"><option value="auto">Auto Rotate Profile</option></select></div>' +
          '<div class="rr-slider-card">' +
            '<div class="rr-slider-head"><strong>Execution Budget</strong><span class="rr-slider-val" id="rrGhModRtVal">90 min</span></div>' +
            '<input type="range" class="rr-range" id="rrGhModRt" min="15" max="340" step="5" value="90" />' +
          "</div>" +
          '<div class="flex justify-between gap-8 mt-14">' +
            '<button type="button" class="btn btn-ghost" data-action="close-modal" data-modal="rrGhLaunchModal">Cancel</button>' +
            '<button type="button" class="btn" id="rrGhModSubmitBtn">Dispatch Runner Now →</button>' +
          "</div>" +
        "</div>";
      document.body.appendChild(modal);
      modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.add("hidden"); });
      modal.querySelector("#rrGhModRt").addEventListener("input", (e) => {
        modal.querySelector("#rrGhModRtVal").textContent = e.target.value + " min";
      });
      modal.querySelector("#rrGhModSubmitBtn").addEventListener("click", async () => {
        const b = modal.querySelector("#rrGhModSubmitBtn");
        b.disabled = true; b.textContent = "Dispatching...";
        try {
          const r = await window.api("/api/github/launch", {
            method: "POST",
            body: {
              slotOverride: modal.querySelector("#rrGhModSlot").value || null,
              runtimeMin: Number(modal.querySelector("#rrGhModRt").value || 90),
              profile: modal.querySelector("#rrGhModProf").value || "auto",
              runnerMemory: modal.querySelector("#rrGhModMem").value || ""
            }
          });
          modal.classList.add("hidden");
          window.toast("Dispatched " + r.workflowRunId + " (Slot " + String(r.slotId || "a").toUpperCase() + ", " + r.runtimeMin + "m)!", { type: "success", duration: 5000 });
          await refreshAllGithubData(true);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        finally { b.disabled = false; b.textContent = "Dispatch Runner Now →"; }
      });
    }

    bindEvents(root);
    startCountdownTicker();
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function switchSubTab(sub) {
    activeSubTab = sub || "deck";
    document.querySelectorAll(".rr-gh-subtab").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-gh-sub") === activeSubTab);
    });
    document.querySelectorAll("[data-gh-pane]").forEach((p) => {
      p.classList.toggle("hidden", p.getAttribute("data-gh-pane") !== activeSubTab);
    });
    if (activeSubTab === "bridge") loadBridgeOps();
    if (activeSubTab === "repo") loadYamlPreview();
    if (activeSubTab === "schedule") renderSchedulesPane();
  }

  function renderSchedulesPane() {
    const gh = (statusCache && statusCache.github) || {};
    const list = Array.isArray(gh.scheduledWindows) ? gh.scheduledWindows : [];
    const setT = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setT("rrGhCntSched", String(list.filter((x) => x.status === "scheduled" && x.enabled).length));
    setT("rrGhSchListBadge", String(list.length));
    setT("rrGhSchModeVal", gh.backupOnlyMode !== false ? "BACKUP-ONLY" : "CONTINUOUS");
    setT("rrGhSchQuotaVal", Number(gh.dailyRunsUsed || 0) + " / " + Number(gh.dailyRunLimit || 3));
    setT("rrGhSchMaxWinVal", Number(gh.maxBackupWindowMin || 60) + " min");
    setT("rrGhSchTargetVal", gh.runnerTarget || "ubuntu-latest");

    const nSel = document.getElementById("rrGhSchNodeSel");
    if (nSel && window.state && Array.isArray(window.state.nodes)) {
      const prev = nSel.value;
      const opts = ['<option value="">Canonical GitHub Standby Only</option>'];
      window.state.nodes.filter((n) => n.runtimeType !== "github").forEach((n) => {
        opts.push('<option value="' + esc(n.nodeId) + '">' + esc(n.nodeName) + " (" + esc(n.runtimeType || "edge") + ")</option>");
      });
      nSel.innerHTML = opts.join("");
      if (prev) nSel.value = prev;
    }

    const mount = document.getElementById("rrGhSchListMount");
    if (mount) {
      if (!list.length) {
        mount.innerHTML = '<div class="muted text-xs">No maintenance windows scheduled yet.</div>';
      } else {
        mount.innerHTML = list.map((w) =>
          '<div class="card mb-8" style="padding:10px 12px;">' +
            '<div class="flex justify-between items-center gap-6 wrap">' +
              '<strong>' + esc(w.label) + '</strong>' +
              '<span class="badge ' + (w.status === "completed" ? "b-green" : w.status === "failed" ? "b-red" : "b-cyan") + '">' + esc(String(w.status || "scheduled").toUpperCase()) + '</span>' +
            '</div>' +
            '<div class="mono muted text-xs mt-4">' + esc(new Date(w.startAt).toLocaleString()) + ' · ' + Number(w.durationMin || 45) + ' min' + (w.enabled ? "" : " · PAUSED") + (w.lastError ? (" · " + esc(w.lastError)) : "") + '</div>' +
            '<div class="flex gap-6 mt-6">' +
              (w.status === "scheduled" ? ('<button type="button" class="btn btn-ghost btn-xs" data-gh-sched-tog="' + esc(w.id) + '">' + (w.enabled ? "Pause" : "Resume") + '</button>') : "") +
              '<button type="button" class="btn btn-danger btn-xs" data-gh-sched-del="' + esc(w.id) + '">Delete</button>' +
            '</div>' +
          '</div>'
        ).join("");
      }
    }

    const pane = document.getElementById("rrGhSchedPane");
    if (pane && !pane.dataset.schedBound) {
      pane.dataset.schedBound = "1";
      pane.addEventListener("click", async (e) => {
        if (e.target && e.target.id === "rrGhAddSchedBtn") {
          const startVal = (document.getElementById("rrGhSchStartIn").value || "").trim();
          if (!startVal) return window.toast("Pick a start date and time first", { type: "warning" });
          const btn = document.getElementById("rrGhAddSchedBtn");
          btn.disabled = true;
          try {
            await window.api("/api/github/schedules", {
              method: "POST",
              body: {
                label: (document.getElementById("rrGhSchLabelIn").value || "").trim(),
                startAt: new Date(startVal).toISOString(),
                durationMin: Number(document.getElementById("rrGhSchDurSel").value || 45),
                targetNodeId: document.getElementById("rrGhSchNodeSel").value || ""
              }
            });
            document.getElementById("rrGhSchLabelIn").value = "";
            window.toast("Maintenance backup window scheduled!", { type: "success" });
            await refreshAllGithubData();
            renderSchedulesPane();
          } catch (err) { window.toast(err.message, { type: "error" }); }
          finally { btn.disabled = false; }
          return;
        }
        const tog = e.target.closest("[data-gh-sched-tog]");
        if (tog) {
          try {
            await window.api("/api/github/schedules/" + encodeURIComponent(tog.getAttribute("data-gh-sched-tog")) + "/toggle", { method: "POST" });
            await refreshAllGithubData();
            renderSchedulesPane();
          } catch (err) { window.toast(err.message, { type: "error" }); }
          return;
        }
        const del = e.target.closest("[data-gh-sched-del]");
        if (del) {
          try {
            await window.api("/api/github/schedules/" + encodeURIComponent(del.getAttribute("data-gh-sched-del")), { method: "DELETE" });
            window.toast("Scheduled window removed", { type: "info" });
            await refreshAllGithubData();
            renderSchedulesPane();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    }
  }

  function renderSlotsMatrix() {
    const grid = document.getElementById("rrGhSlotsGrid");
    if (!grid) return;
    const sum = (workflowsCache && workflowsCache.slotSummary) || {};
    const gh = (statusCache && statusCache.github) || {};

    grid.innerHTML = ["a", "b"].map((slot) => {
      const r = sum[slot] || null;
      const isLive = Boolean(r && r.status === "active");
      const isRot = Boolean(r && (r.status === "rotating" || r.status === "dispatching" || r.status === "queued" || r.status === "running"));
      const color = isLive ? "#10b981" : isRot ? "#38bdf8" : "#64748b";
      const cd = r && r.plannedEndsAt && (isLive || isRot) ? fmtCountdown(r.plannedEndsAt) : { text: isLive ? "LIVE" : "IDLE", sec: 0 };
      const totalDurSec = (r && r.startedAt && r.plannedEndsAt) ? Math.max(60, (new Date(r.plannedEndsAt) - new Date(r.startedAt)) / 1000) : 3600;
      const pct = isLive ? Math.round((cd.sec / totalDurSec) * 100) : isRot ? 60 : 0;
      const stateLabel = r ? String(r.status || "idle").toUpperCase() : "EMPTY";
      const bCls = isLive ? "b-green" : isRot ? "b-cyan" : (r && (r.status === "failed" || r.status === "timed_out") ? "b-red" : "b-purple");
      const activeBadge = String(gh.activeSlot || "a") === slot ? '<span class="badge b-brand">NEXT/CURR</span>' : "";

      return '<div class="rr-gh-slot-card' + (isLive ? " is-live" : (isRot ? " is-rotating" : "")) + '">' +
        '<div class="rr-gh-slot-top">' +
          '<div class="flex items-center gap-8 wrap">' +
            '<strong style="font-size:16px;">Slot ' + slot.toUpperCase() + "</strong>" +
            '<span class="badge ' + bCls + '">' + esc(stateLabel) + "</span>" + activeBadge +
          "</div>" +
          '<div class="flex gap-6">' +
            '<button type="button" class="btn btn-cyan btn-xs" data-gh-launch-slot="' + slot + '">Launch</button>' +
            (r && (isLive || isRot) ? ('<button type="button" class="btn btn-danger btn-xs" data-gh-cancel-wf="' + esc(r.workflowRunId) + '">Cancel</button>') : "") +
          "</div>" +
        "</div>" +
        '<div class="rr-gh-slot-body">' +
          ringSvg(pct, color, cd.text, isLive ? "left" : (isRot ? "boot" : "slot " + slot.toUpperCase())) +
          '<div class="rr-gh-slot-meta">' +
            '<div><span>Workflow ID</span><strong>' + esc((r && r.workflowRunId) || "—") + "</strong></div>" +
            '<div><span>GitHub Run #</span><strong>' + esc((r && r.githubRunId) ? ("#" + r.githubRunId) : "—") + "</strong></div>" +
            '<div><span>Profile</span><strong>' + esc((r && r.profile) || "—") + "</strong></div>" +
            '<div><span>Keys Count</span><strong>' + Number((r && r.lastKeysCount) || 0).toLocaleString() + "</strong></div>" +
            '<div><span>Secret Key</span><strong>REDRELAY_CLOUD_KEY_' + slot.toUpperCase() + "</strong></div>" +
            '<div><span>Public IP</span><strong>' + esc((r && r.ip) || "—") + "</strong></div>" +
          "</div>" +
        "</div>" +
      "</div>";
    }).join("");
  }

  function renderRunsTable() {
    const tb = document.getElementById("rrGhRunsTbody");
    if (!tb) return;
    let list = (workflowsCache && Array.isArray(workflowsCache.runs)) ? workflowsCache.runs.slice() : [];
    const q = historyQuery.trim().toLowerCase();
    if (historyFilter === "active") list = list.filter((r) => ["active", "rotating", "dispatching", "dispatched", "queued", "running"].includes(r.status));
    else if (historyFilter === "closed") list = list.filter((r) => r.status === "retired" || r.status === "ended");
    else if (historyFilter === "failed") list = list.filter((r) => r.status === "failed" || r.status === "timed_out");
    else if (historyFilter === "cancelled") list = list.filter((r) => r.status === "cancelled");
    if (q) {
      list = list.filter((r) =>
        String(r.workflowRunId || "").toLowerCase().includes(q) ||
        String(r.githubRunId || "").toLowerCase().includes(q) ||
        String(r.profile || "").toLowerCase().includes(q) ||
        String(r.reason || "").toLowerCase().includes(q) ||
        String(r.slotId || "").toLowerCase().includes(q)
      );
    }

    if (!list.length) {
      tb.innerHTML = '<tr><td colspan="8" class="muted">No workflow runs match this filter.</td></tr>';
      return;
    }

    tb.innerHTML = list.map((r) => {
      const isLive = ["active", "rotating", "dispatching", "dispatched", "queued", "running"].includes(r.status);
      const bCls = r.status === "active" ? "b-green" : isLive ? "b-cyan" : (r.status === "failed" || r.status === "timed_out") ? "b-red" : r.status === "cancelled" ? "b-amber" : "b-purple";
      const proof = r.terminationConfirmed ? ('<div class="muted text-xs">✓ ' + esc(r.terminationSource || "verified") + "</div>") : "";
      return "<tr>" +
        '<td class="mono"><strong>' + esc(r.workflowRunId) + "</strong>" + (r.githubRunId ? ('<div class="muted text-xs">#' + esc(r.githubRunId) + "</div>") : "") + "</td>" +
        '<td><span class="badge ' + bCls + '">' + esc(String(r.status || "").toUpperCase()) + "</span>" + proof + "</td>" +
        '<td class="mono">Slot ' + esc(String(r.slotId || "a").toUpperCase()) + (r.profile ? ('<div class="muted text-xs">' + esc(r.profile) + "</div>") : "") + "</td>" +
        '<td class="mono" style="white-space:nowrap;">' + esc(r.startedAt ? new Date(r.startedAt).toLocaleString() : "--") + "</td>" +
        '<td class="mono">' + fmtDur(r.durationSec) + "</td>" +
        '<td class="mono">' + Number(r.lastKeysCount || r.keysSyncedIn || 0) + "</td>" +
        '<td class="muted text-xs">' + esc(r.reason || "manual") + "</td>" +
        '<td><div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-cyan btn-xs" data-gh-inspect-wf="' + esc(r.workflowRunId) + '">Inspect</button>' +
          (isLive ? ('<button type="button" class="btn btn-danger btn-xs" data-gh-cancel-wf="' + esc(r.workflowRunId) + '">Cancel</button>')
                  : ('<button type="button" class="btn btn-ghost btn-xs" data-gh-del-wf="' + esc(r.workflowRunId) + '">Del</button>')) +
          (r.runUrl ? ('<a href="' + esc(r.runUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">GH ↗</a>') : "") +
        "</div></td>" +
      "</tr>";
    }).join("");
  }

  function hydrateUiFromCaches() {
    const gh = (statusCache && statusCache.github) || {};
    const cn = workflowsCache && workflowsCache.canonicalNode;
    const act = workflowsCache && (workflowsCache.activeRun || workflowsCache.inFlightRun);
    const st = (workflowsCache && workflowsCache.stats) || {};
    const bs = (workflowsCache && workflowsCache.bridgeStats) || {};

    const ga = (statusCache && statusCache.githubAuth) || {};
    const signedUser = ga.username || gh.signedInUsername || "";
    const connBadge = document.getElementById("rrGhHeroConnBadge");
    if (connBadge) {
      if (gh.connected) {
        connBadge.textContent = "@" + gh.username + " (" + String(gh.authMethod || "oauth").toUpperCase() + ")";
        connBadge.className = "badge b-green";
      } else if (ga.connected && signedUser) {
        connBadge.textContent = "@" + signedUser + " (LOGIN ONLY)";
        connBadge.className = "badge b-cyan";
      } else {
        connBadge.textContent = "NOT CONNECTED";
        connBadge.className = "badge b-amber";
      }
    }
    renderGithubPermBanner(gh, ga);
    const autoBadge = document.getElementById("rrGhHeroAutoBadge");
    if (autoBadge) {
      autoBadge.textContent = gh.paused ? "AUTOMATION PAUSED" : "AUTO-PILOT ACTIVE";
      autoBadge.className = "badge " + (gh.paused ? "b-amber" : "b-green");
    }
    const pauseBtn = document.getElementById("rrGhPauseBtn");
    if (pauseBtn) {
      pauseBtn.textContent = gh.paused ? "▶ Resume Auto" : "⏸ Pause Auto";
      pauseBtn.className = "btn " + (gh.paused ? "btn-success" : "btn-amber") + " btn-sm";
    }
    const rateBadge = document.getElementById("rrGhHeroRateBadge");
    if (rateBadge) {
      rateBadge.textContent = gh.rateLimitBackoffUntil ? "RATE LIMITED" : ("YAML v" + (gh.workflowTemplateVersion || 0) + " / v" + ((statusCache && statusCache.latestTemplateVersion) || 5));
    }

    const syncBtn = document.getElementById("rrGhSyncYamlBtn");
    if (syncBtn && !syncBtn.dataset.drift) {
      syncBtn.textContent = "Sync YAML v" + ((statusCache && statusCache.latestTemplateVersion) || 5);
    }

    const navBadge = document.getElementById("navGhActiveBadge");
    if (navBadge) {
      const ac = Number(st.activeCount || 0);
      navBadge.textContent = ac ? "LIVE" : "0";
      navBadge.style.background = ac ? "var(--green)" : "var(--red)";
      navBadge.classList.toggle("hidden", ac === 0);
    }

    const cr = document.getElementById("rrGhCntRuns");
    if (cr) cr.textContent = String(st.totalRuns || 0);
    const cd = document.getElementById("rrGhCntDlq");
    if (cd) {
      const dlqN = Number(bs.dlqCount || 0);
      cd.textContent = String(dlqN);
      cd.classList.toggle("warn", dlqN > 0);
    }

    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTxt("rrGhKpiWf", (act && act.workflowRunId) || "Standby");
    setTxt("rrGhKpiWfSub", act ? ("Slot " + String(act.slotId || "a").toUpperCase() + (act.profile ? (" · " + act.profile) : "")) : "Launch a run anytime");
    const cdown = act && act.plannedEndsAt ? fmtCountdown(act.plannedEndsAt) : { text: "--:--" };
    setTxt("rrGhKpiRem", cdown.text);
    setTxt("rrGhKpiEnd", act && act.plannedEndsAt ? ("Ends: " + new Date(act.plannedEndsAt).toLocaleTimeString()) : "Planned End: --");
    setTxt("rrGhKpiKeys", Number((cn && cn.totalKeys) || 0).toLocaleString());
    setTxt("rrGhKpiMem", "Mem: " + ((cn && cn.usedMemoryHuman) || "--"));
    setTxt("rrGhKpiRate", Number(st.successRatePct ?? 100) + "%");
    setTxt("rrGhKpiAvgDur", "Avg: " + fmtDur(st.avgDurationSec || 0));
    setTxt("rrGhKpiBridge", (cn && cn.bridge && cn.bridge.active) ? "ACTIVE" : (gh.bridgeEnabled ? "Standby" : "Off"));
    setTxt("rrGhKpiDlq", "Pend: " + Number(bs.pendingOps || 0) + " · DLQ: " + Number(bs.dlqCount || 0));
    const routed = (workflowsCache && workflowsCache.routedNodes) || [];
    setTxt("rrGhKpiFailover", routed.length ? (routed.length + " routed") : "Direct");
    setTxt("rrGhKpiCreds", "Active Keys: " + Number(gh.activeCredsCount || 0));

    const profs = (statusCache && Array.isArray(statusCache.profiles)) ? statusCache.profiles : [];
    ["rrGhProfileSel", "rrGhModProf"].forEach((sid) => {
      const sel = document.getElementById(sid);
      if (!sel || sel.options.length > 1) return;
      profs.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.id + " — " + p.label;
        sel.appendChild(opt);
      });
    });

    const gaSet = (statusCache && statusCache.githubAuth) || {};
    const signedSetUser = gaSet.username || gh.signedInUsername || "";
    const setConnBadge = document.getElementById("rrGhSetConnBadge");
    if (setConnBadge) {
      if (gh.connected) {
        setConnBadge.textContent = "@" + gh.username + " (WORKFLOWS READY)";
        setConnBadge.className = "badge b-green";
      } else if (gaSet.connected && signedSetUser) {
        setConnBadge.textContent = "@" + signedSetUser + " (PERMISSIONS NEEDED)";
        setConnBadge.className = "badge b-cyan";
      } else {
        setConnBadge.textContent = "NOT CONNECTED";
        setConnBadge.className = "badge b-amber";
      }
    }
    const oauthBtn = document.getElementById("rrGhOauthBtn");
    if (oauthBtn) {
      if (gh.connected) oauthBtn.textContent = "Reconnect / Switch GitHub Account";
      else if (gaSet.connected && signedSetUser) oauthBtn.textContent = "Grant Repo & Workflow Permissions";
      else oauthBtn.textContent = "Connect GitHub (OAuth)";
    }
    const discBtn = document.getElementById("rrGhDiscBtn");
    if (discBtn) discBtn.classList.toggle("hidden", !gh.connected);
    const cbBox = document.getElementById("rrGhCbUrlBox");
    if (cbBox && statusCache) cbBox.textContent = "Callback URL: " + (statusCache.callbackUrl || "") + (statusCache.oauthConfigured ? " (OAuth Ready)" : " (Set GITHUB_CLIENT_ID & SECRET on Hub, or use PAT)");

    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined && v !== null) el.value = String(v); };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setVal("rrGhRepoIn", gh.repoName || "redrelay-cloud-runner");
    setVal("rrGhProfileSel", gh.preferredProfile || "auto");
    setVal("rrGhMemSel", gh.runnerMemoryOverride || "");
    setVal("rrGhMinRtIn", gh.minRuntimeMin || 45);
    setVal("rrGhMaxRtIn", gh.maxRuntimeMin || 240);
    setVal("rrGhLeadSecIn", gh.rotationLeadSec || 180);
    setVal("rrGhDailyLimIn", gh.dailyRunLimit || 3);
    setVal("rrGhMaxWinIn", gh.maxBackupWindowMin || 60);
    setVal("rrGhTargetSel", gh.runnerTarget || "ubuntu-latest");
    setChk("rrGhTogBackupOnly", gh.backupOnlyMode !== false);
    setChk("rrGhTogAutoStop", gh.autoStopOnPrimaryReturn !== false);
    setChk("rrGhTogAutoRot", gh.autoRotate !== false);
    setChk("rrGhTogBridge", Boolean(gh.bridgeEnabled));
    setChk("rrGhTogBackup", Boolean(gh.useAsBackup));
    setChk("rrGhTogPaused", Boolean(gh.paused));
    setChk("rrGhTogAlertFail", gh.alertOnFailure !== false);
    setChk("rrGhTogAutoClean", Boolean(gh.autoCleanupFailedRuns));
    renderSchedulesPane();

    const bBadge = document.getElementById("rrGhBridgeSavedBadge");
    if (bBadge) {
      bBadge.textContent = gh.hasBridgeMongoUri ? "URI SAVED" : "NOT SET";
      bBadge.className = "badge " + (gh.hasBridgeMongoUri ? "b-green" : "b-purple");
    }
    const bHint = document.getElementById("rrGhBridgeHintTxt");
    if (bHint && gh.bridgeMongoHint) bHint.textContent = "Saved: " + gh.bridgeMongoHint + " (leave input blank to keep)";

    renderSlotsMatrix();
    renderRunsTable();
  }

  function startCountdownTicker() {
    if (countdownTimer) return;
    let ghTick = 0;
    countdownTimer = setInterval(() => {
      if (document.hidden) return; // v6.4 gh
      const tab = document.getElementById("tab-github");
      if (!tab || tab.classList.contains("hidden")) return;
      ghTick++;
      if (workflowsCache && workflowsCache.activeRun) {
        const remEl = document.getElementById("rrGhKpiRem");
        if (remEl && workflowsCache.activeRun.plannedEndsAt) {
          remEl.textContent = fmtCountdown(workflowsCache.activeRun.plannedEndsAt).text;
        }
        if (activeSubTab === "deck" && ghTick % 15 === 0) renderSlotsMatrix();
      }
    }, 1000);
  }

  async function refreshAllGithubData(forceRefresh) {
    mountCommandCenter();
    try {
      const [stRes, wfRes] = await Promise.all([
        window.api("/api/github/status"),
        window.api("/api/github/workflows" + (forceRefresh ? "?refresh=1" : ""))
      ]);
      statusCache = stRes;
      workflowsCache = wfRes;
      hydrateUiFromCaches();
    } catch (err) {
      const tb = document.getElementById("rrGhRunsTbody");
      if (tb) tb.innerHTML = '<tr><td colspan="8" class="muted">Failed to load GitHub data: ' + esc(err.message) + "</td></tr>";
    }
  }

  async function loadBridgeOps() {
    try {
      const r = await window.api("/api/github/bridge/ops");
      const stBox = document.getElementById("rrGhBridgeStatesBox");
      if (stBox) {
        stBox.innerHTML = (r.states && r.states.length)
          ? r.states.map((s) =>
            '<div class="rr-gh-check-row"><div><strong>' + esc(s.logicalNodeId) + '</strong><div class="muted text-xs">policy=' + esc(s.policy) + " · seq=" + s.nextSeq + " · flushed=" + s.flushedSeq + " · served=" + s.opsServed + '</div></div><span class="badge ' + (s.status === "active" ? "b-green" : "b-cyan") + '">' + esc(String(s.status || "").toUpperCase()) + "</span></div>"
          ).join("")
          : '<div class="muted text-sm">No active Durable Bridge sessions — bridge activates automatically during failovers or Blue-Green rotations.</div>';
      }

      const dlqBox = document.getElementById("rrGhDlqBox");
      if (dlqBox) {
        dlqBox.innerHTML = (r.dlq && r.dlq.length)
          ? r.dlq.map((d) =>
            '<div class="rr-gh-check-row"><div><strong class="mono">' + esc(d.opId) + '</strong><div class="muted text-xs">DB ' + d.db + " · " + esc(d.key) + " · " + esc(d.reason) + '</div></div><button type="button" class="btn btn-danger btn-xs" data-gh-dlq-del="' + esc(d._id) + '">Dismiss</button></div>'
          ).join("")
          : '<div class="badge b-green">DLQ EMPTY — ZERO FAILED OPS</div>';
      }

      const tb = document.getElementById("rrGhBridgeOpsBody");
      if (tb) {
        tb.innerHTML = (r.ops && r.ops.length)
          ? r.ops.map((o) =>
            "<tr><td class='mono'>" + o.seq + "</td><td class='mono'>" + esc(String(o.opId || "").slice(0, 14)) + "</td><td class='mono'>DB " + o.db + "</td><td class='mono'>" + esc(o.opType + " " + (o.key || "")) + "</td><td><span class='badge " + (o.state === "applied" ? "b-green" : o.state === "dlq" ? "b-red" : "b-cyan") + "'>" + esc(o.state) + "</span></td><td class='mono'>" + (o.attempts || 0) + "</td><td class='mono muted'>" + esc(o.createdAt ? new Date(o.createdAt).toLocaleTimeString() : "--") + "</td></tr>"
          ).join("")
          : '<tr><td colspan="7" class="muted">No buffered bridge OpLog entries yet.</td></tr>';
      }
    } catch (err) {
      window.toast(err.message, { type: "error" });
    }
  }

  async function runHealthDiagnostic() {
    const box = document.getElementById("rrGhHealthChecksBox");
    const secBox = document.getElementById("rrGhSecretsBox");
    if (box) box.innerHTML = '<div class="muted">Running live GitHub API health checks...</div>';
    try {
      const r = await window.api("/api/github/health");
      const sb = document.getElementById("rrGhHealthScoreBadge");
      if (sb) {
        sb.textContent = (r.score || 0) + "% HEALTH";
        sb.className = "badge " + (r.score >= 85 ? "b-green" : r.score >= 50 ? "b-amber" : "b-red");
      }
      if (box) {
        box.innerHTML = (r.checks || []).map((c) =>
          '<div class="rr-gh-check-row"><span>' + (c.ok ? "✅ " : "⚠️ ") + esc(c.label) + '</span><strong class="mono" style="color:' + (c.ok ? "var(--green)" : "var(--amber)") + ';">' + esc(c.detail) + "</strong></div>"
        ).join("");
        if (r.workflowDrifted) {
          const reasons = Array.isArray(r.driftReasons) ? r.driftReasons : [];
          box.innerHTML += '<div class="alert alert-err mt-8"><strong>Workflow drift detected</strong>' +
            (reasons.length ? (": " + esc(reasons.join(", "))) : "") +
            '. Click Sync YAML v' + esc(String(r.latestTemplateVersion || 5)) + ' to repair.</div>';
          const driftSyncBtn = document.getElementById("rrGhSyncYamlBtn");
          if (driftSyncBtn) {
            driftSyncBtn.dataset.drift = "1";
            driftSyncBtn.classList.add("btn-amber");
            driftSyncBtn.textContent = "Sync YAML v" + (r.latestTemplateVersion || 5) + " (drift)";
          }
        } else {
          const okSyncBtn = document.getElementById("rrGhSyncYamlBtn");
          if (okSyncBtn) {
            delete okSyncBtn.dataset.drift;
            okSyncBtn.classList.remove("btn-amber");
            okSyncBtn.textContent = "Sync YAML v" + (r.latestTemplateVersion || 5);
          }
        }
        if (r.rateLimit) {
          const pct = Math.round((r.rateLimit.remaining / Math.max(1, r.rateLimit.limit)) * 100);
          box.innerHTML += '<div class="mt-8"><div class="flex justify-between text-xs muted mono"><span>Core API Quota</span><span>' + r.rateLimit.remaining + " / " + r.rateLimit.limit + '</span></div><div class="bar-bg" style="margin-top:5px;"><div class="bar-fill" style="width:' + pct + '%"></div></div></div>';
        }
      }
      if (secBox) {
        secBox.innerHTML = (r.secrets && r.secrets.length)
          ? r.secrets.map((s) =>
            '<div class="rr-gh-secret-row"><div><strong class="mono">' + esc(s.name) + '</strong><div class="muted text-xs">Updated: ' + esc(s.updatedAt ? new Date(s.updatedAt).toLocaleString() : "—") + '</div></div><span class="badge b-green">ENCRYPTED</span></div>'
          ).join("")
          : '<div class="muted text-sm">No Actions secrets found yet. Rotate Slot A/B or launch a run.</div>';
      }
    } catch (err) {
      if (box) box.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  async function loadYamlPreview() {
    const box = document.getElementById("rrGhYamlBox");
    if (!box) return;
    try {
      if (!yamlCache) yamlCache = await window.api("/api/github/workflow/preview");
      box.textContent = yamlMode === "js" ? (yamlCache.testScript || "") : (yamlCache.yml || "");
    } catch (err) {
      box.textContent = "Failed to load preview: " + err.message;
    }
  }

  async function openRunInspectorDrawer(wfId) {
    const old = document.getElementById("rrGhRunDrawer");
    if (old) old.remove();
    const bd = document.createElement("div");
    bd.id = "rrGhRunDrawer";
    bd.className = "drawer-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.innerHTML = '<div class="drawer-panel"><div class="modal-head"><div><h3>Inspect ' + esc(wfId) + '</h3><div class="mono muted text-xs">Fetching live GitHub Actions jobs &amp; audit trail...</div></div><button type="button" class="btn btn-ghost btn-sm" id="rrGhDrwClose">✕</button></div><div id="rrGhDrwBody" class="muted text-sm">Loading...</div></div>';
    document.body.appendChild(bd);
    bd.addEventListener("click", (e) => { if (e.target === bd) bd.remove(); });
    bd.querySelector("#rrGhDrwClose").addEventListener("click", () => bd.remove());

    try {
      const r = await window.api("/api/github/runs/" + encodeURIComponent(wfId) + "/logs");
      const run = r.run || {};
      const body = bd.querySelector("#rrGhDrwBody");
      const jobsHtml = (r.jobs && r.jobs.length)
        ? r.jobs.map((j) =>
          '<div class="rr-gh-job-card">' +
            '<div class="flex justify-between items-center gap-6 wrap"><strong>' + esc(j.name) + '</strong><span class="badge ' + (j.conclusion === "success" ? "b-green" : j.conclusion === "failure" ? "b-red" : "b-cyan") + '">' + esc((j.conclusion || j.status || "").toUpperCase()) + "</span></div>" +
            (j.steps || []).map((st) => {
              const cls = st.conclusion === "success" ? "ok" : (st.conclusion === "failure" || st.conclusion === "cancelled") ? "err" : st.status === "in_progress" ? "run" : "idle";
              return '<div class="rr-gh-step-row"><span><i class="rr-gh-step-dot ' + cls + '"></i>' + st.number + ". " + esc(st.name) + '</span><span class="muted">' + esc(st.conclusion || st.status || "") + "</span></div>";
            }).join("") +
          "</div>"
        ).join("")
        : ('<div class="muted text-sm mb-10">' + esc(r.githubError || "No GitHub job step details available for this run yet.") + "</div>");

      const logsHtml = (r.auditLogs && r.auditLogs.length)
        ? r.auditLogs.map((l) => '<div class="rr-gh-check-row" style="font-size:11.5px;"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted">' + esc(l.message) + '</div></div><span class="mono muted">' + esc(new Date(l.timestamp).toLocaleTimeString()) + "</span></div>").join("")
        : '<div class="muted text-sm">No correlated Hub audit logs found.</div>';

      body.innerHTML =
        '<div class="flex gap-6 wrap mb-14">' +
          '<span class="badge b-purple">' + esc(String(run.status || "").toUpperCase()) + "</span>" +
          '<span class="badge b-cyan">Slot ' + esc(String(run.slotId || "a").toUpperCase()) + "</span>" +
          (run.runUrl ? ('<a href="' + esc(run.runUrl) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">Open GitHub Actions ↗</a>') : "") +
        "</div>" +
        '<div class="mb-14">' +
          '<div class="spec-row"><span class="muted">Repo</span><strong class="mono">' + esc(run.repo || "--") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">GitHub Run ID</span><strong class="mono">' + esc(run.githubRunId || "--") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Profile / Reason</span><strong class="mono">' + esc((run.profile || "—") + " · " + (run.reason || "manual")) + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Termination Proof</span><strong class="mono">' + (run.terminationConfirmed ? ("Verified (" + esc(run.terminationSource) + ")") : "Unconfirmed") + "</strong></div>" +
          '<div class="spec-row"><span class="muted">Runner Public IP</span><strong class="mono">' + esc(run.ip || "--") + "</strong></div>" +
        "</div>" +
        '<div class="card-title">GitHub Actions Job &amp; Step Timeline</div>' + jobsHtml +
        '<div class="card-title mt-12">Correlated Hub Audit Events</div>' + logsHtml;
    } catch (err) {
      const body = bd.querySelector("#rrGhDrwBody");
      if (body) body.innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    }
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-gh-sub]");
      if (sub) return switchSubTab(sub.getAttribute("data-gh-sub"));

      const fBtn = e.target.closest("[data-rr-ghf]");
      if (fBtn) {
        historyFilter = fBtn.getAttribute("data-rr-ghf") || "all";
        root.querySelectorAll("[data-rr-ghf]").forEach((x) => x.classList.toggle("active", x === fBtn));
        return renderRunsTable();
      }

      const yamlTab = e.target.closest("[data-gh-yaml]");
      if (yamlTab) {
        yamlMode = yamlTab.getAttribute("data-gh-yaml") || "yml";
        root.querySelectorAll("[data-gh-yaml]").forEach((x) => x.classList.toggle("active", x === yamlTab));
        return loadYamlPreview();
      }

      const lSlot = e.target.closest("[data-gh-launch-slot]");
      if (lSlot) {
        const slot = lSlot.getAttribute("data-gh-launch-slot");
        try {
          const r = await window.api("/api/github/launch", { method: "POST", body: { slotOverride: slot, reason: "slot_" + slot + "_manual_launch" } });
          window.toast("Dispatched Slot " + slot.toUpperCase() + " (" + r.workflowRunId + ", " + r.runtimeMin + "m)!", { type: "success" });
          refreshAllGithubData(true);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const inspBtn = e.target.closest("[data-gh-inspect-wf]");
      if (inspBtn) return openRunInspectorDrawer(inspBtn.getAttribute("data-gh-inspect-wf"));

      const cancelBtn = e.target.closest("[data-gh-cancel-wf]");
      if (cancelBtn) {
        const wfId = cancelBtn.getAttribute("data-gh-cancel-wf");
        return window.askConfirm({
          title: "Cancel Workflow " + wfId + "?",
          message: "Sends a live cancel request to GitHub Actions API and retires the runner socket.",
          btnText: "Cancel Run",
          onConfirm: async () => {
            try {
              const r = await window.api("/api/github/runs/" + encodeURIComponent(wfId) + "/cancel", { method: "POST" });
              window.toast("Cancelled " + wfId + " (API=" + r.apiCancelled + ")", { type: "warning" });
              refreshAllGithubData(true);
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }

      const delBtn = e.target.closest("[data-gh-del-wf]");
      if (delBtn) {
        const wfId = delBtn.getAttribute("data-gh-del-wf");
        try {
          await window.api("/api/github/runs/" + encodeURIComponent(wfId), { method: "DELETE" });
          window.toast("Removed " + wfId + " from ledger", { type: "info" });
          refreshAllGithubData(false);
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const dlqDel = e.target.closest("[data-gh-dlq-del]");
      if (dlqDel) {
        try {
          await window.api("/api/github/bridge/dlq/" + encodeURIComponent(dlqDel.getAttribute("data-gh-dlq-del")) + "/dismiss", { method: "POST" });
          window.toast("DLQ item dismissed", { type: "info" });
          loadBridgeOps();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const rotSec = e.target.closest("[data-gh-rot-secret]");
      if (rotSec) {
        const slot = rotSec.getAttribute("data-gh-rot-secret");
        return window.askConfirm({
          title: "Rotate REDRELAY_CLOUD_KEY_" + slot.toUpperCase() + "?",
          message: "Revokes unused keys for Slot " + slot.toUpperCase() + " and seals a fresh single-use encrypted secret directly into your GitHub repo.",
          btnText: "Rotate Secret",
          onConfirm: async () => {
            try {
              const r = await window.api("/api/github/secrets/rotate-slot", { method: "POST", body: { slot } });
              window.toast("Rotated " + r.secretName + " (" + r.hint + ")!", { type: "success" });
              runHealthDiagnostic();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
    on("rrGhSearchIn", "input", (e) => { historyQuery = e.target.value; renderRunsTable(); });
    on("rrGhLaunchModalBtn", "click", () => { if (typeof window.openModal === "function") window.openModal("rrGhLaunchModal"); });
    on("rrGhRefreshAllBtn", "click", () => refreshAllGithubData(true));
    on("rrGhBridgeRefreshBtn", "click", loadBridgeOps);
    on("rrGhRunHealthBtn", "click", runHealthDiagnostic);

    on("rrGhRotateNowBtn", "click", async () => {
      try {
        const r = await window.api("/api/github/rotate", { method: "POST", body: {} });
        window.toast("Blue-Green rotation dispatched (" + r.workflowRunId + ", Slot " + String(r.slotId || "a").toUpperCase() + ")!", { type: "success" });
        refreshAllGithubData(true);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrGhPauseBtn", "click", async () => {
      const nextPaused = !(statusCache && statusCache.github && statusCache.github.paused);
      try {
        await window.api("/api/github/pause", { method: "POST", body: { paused: nextPaused } });
        window.toast(nextPaused ? "GitHub automation PAUSED" : "GitHub automation RESUMED", { type: nextPaused ? "warning" : "success" });
        refreshAllGithubData(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrGhReconcileBtn", "click", async () => {
      try {
        const r = await window.api("/api/github/runs/reconcile-now", { method: "POST" });
        window.toast("Reconciled " + (r.checked || 0) + " open runs (" + (r.updated || 0) + " updated)" + (r.liveRunnerAttached ? " · Live runner attached!" : "!"), { type: "success" });
        refreshAllGithubData(false);
        if (r.liveRunnerAttached && typeof window.loadNodes === "function") window.loadNodes();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrGhForceAttachBtn", "click", () => {
      window.askConfirm({
        title: "Reset Stale Runner & Reattach Live Node?",
        message: "Clears any stuck offline runner route in RAM & MongoDB and immediately attaches a live GitHub Actions runner if one is connected.",
        btnText: "Reset & Reattach",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/github/force-reset-runner", { method: "POST" });
            if (r.attachedRunnerId) {
              window.toast("Attached live GitHub runner " + r.attachedRunnerId + " — ONLINE!", { type: "success" });
            } else {
              window.toast("Stale state cleared (no live runner connected yet — click Launch Custom Run).", { type: "info" });
            }
            refreshAllGithubData(true);
            if (typeof window.loadNodes === "function") window.loadNodes();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    const doSyncYaml = async () => {
      try {
        const r = await window.api("/api/github/workflow/sync", { method: "POST" });
        yamlCache = null;
        window.toast("Synced workflow v" + r.templateVersion + " (redrelay@" + r.pinnedPkg + ") to " + r.repo + "!", { type: "success" });
        if (activeSubTab === "repo") { loadYamlPreview(); runHealthDiagnostic(); }
        refreshAllGithubData(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrGhSyncYamlBtn", "click", doSyncYaml);
    on("rrGhPushYamlBtn", "click", doSyncYaml);

    on("rrGhCopyYamlBtn", "click", () => {
      const box = document.getElementById("rrGhYamlBox");
      if (box && typeof window.copyText === "function") window.copyText(box.textContent || "");
    });

    on("rrGhPurgeBtn", "click", () => {
      window.askConfirm({
        title: "Purge Stale Workflow Run Records?",
        message: "Keeps your latest 10 completed/failed runs and safely deletes older terminal history records (active runs are never touched).",
        btnText: "Purge Stale",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/github/runs/purge-stale", { method: "POST", body: { keepLatest: 10 } });
            window.toast("Purged " + (r.deletedCount || 0) + " stale run records", { type: "success" });
            refreshAllGithubData(false);
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrGhDlqClearBtn", "click", () => {
      window.askConfirm({
        title: "Clear Entire Bridge DLQ?",
        message: "Permanently deletes dead-letter entries for your account.",
        btnText: "Clear DLQ",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/github/bridge/dlq/clear", { method: "POST" });
            window.toast("Cleared " + (r.clearedCount || 0) + " DLQ items", { type: "warning" });
            loadBridgeOps();
            refreshAllGithubData(false);
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrGhOauthBtn", "click", () => openGithubConnectDisclaimerModal());
    on("rrGhPatBtn", "click", async () => {
      const inp = document.getElementById("rrGhPatIn");
      const tok = inp ? inp.value.trim() : "";
      if (!tok) return window.toast("Paste your GitHub PAT first", { type: "warning" });
      try {
        const r = await window.api("/api/github/connect-pat", { method: "POST", body: { token: tok } });
        if (inp) inp.value = "";
        window.toast("Connected GitHub @" + r.username + "!", { type: "success" });
        refreshAllGithubData(true);
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrGhDiscBtn", "click", () => {
      window.askConfirm({
        title: "Disconnect GitHub Account?",
        message: "Removes the encrypted OAuth/PAT token and disables emergency backup.",
        btnText: "Disconnect",
        onConfirm: async () => {
          try { await window.api("/api/github/disconnect", { method: "POST" }); window.toast("GitHub disconnected", { type: "warning" }); refreshAllGithubData(false); }
          catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });
    on("rrGhTestBridgeBtn", "click", async () => {
      const uri = document.getElementById("rrGhBridgeUriIn").value.trim();
      try {
        const r = await window.api("/api/github/bridge/test", { method: "POST", body: { bridgeMongoUri: uri } });
        window.toast("Bridge MongoDB OK (" + r.latencyMs + "ms)!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });
    on("rrGhSaveAllBtn", "click", async () => {
      const btn = document.getElementById("rrGhSaveAllBtn");
      const repoCheck = validateGithubRepoNameClient(document.getElementById("rrGhRepoIn").value);
      if (!repoCheck.ok) {
        window.toast(repoCheck.error, { type: "error" });
        document.getElementById("rrGhRepoIn").focus();
        return;
      }
      btn.disabled = true; btn.textContent = "Saving...";
      try {
        await window.api("/api/github/settings", {
          method: "POST",
          body: {
            repoName: repoCheck.value,
            preferredProfile: document.getElementById("rrGhProfileSel").value,
            runnerMemoryOverride: document.getElementById("rrGhMemSel").value,
            minRuntimeMin: Number(document.getElementById("rrGhMinRtIn").value || 45),
            maxRuntimeMin: Number(document.getElementById("rrGhMaxRtIn").value || 240),
            rotationLeadSec: Number(document.getElementById("rrGhLeadSecIn").value || 180),
            backupOnlyMode: Boolean(document.getElementById("rrGhTogBackupOnly") && document.getElementById("rrGhTogBackupOnly").checked),
            autoStopOnPrimaryReturn: Boolean(document.getElementById("rrGhTogAutoStop") && document.getElementById("rrGhTogAutoStop").checked),
            dailyRunLimit: Number((document.getElementById("rrGhDailyLimIn") && document.getElementById("rrGhDailyLimIn").value) || 3),
            maxBackupWindowMin: Number((document.getElementById("rrGhMaxWinIn") && document.getElementById("rrGhMaxWinIn").value) || 60),
            runnerTarget: (document.getElementById("rrGhTargetSel") && document.getElementById("rrGhTargetSel").value) || "ubuntu-latest",
            autoRotate: Boolean(document.getElementById("rrGhTogAutoRot").checked),
            bridgeEnabled: Boolean(document.getElementById("rrGhTogBridge").checked),
            useAsBackup: Boolean(document.getElementById("rrGhTogBackup").checked),
            paused: Boolean(document.getElementById("rrGhTogPaused").checked),
            alertOnFailure: Boolean(document.getElementById("rrGhTogAlertFail").checked),
            autoCleanupFailedRuns: Boolean(document.getElementById("rrGhTogAutoClean").checked),
            bridgeMongoUri: document.getElementById("rrGhBridgeUriIn").value.trim()
          }
        });
        document.getElementById("rrGhBridgeUriIn").value = "";
        yamlCache = null;
        window.toast("GitHub Orchestrator settings saved!", { type: "success" });
        refreshAllGithubData(false);
      } catch (err) { window.toast(err.message, { type: "error" }); }
      finally { btn.disabled = false; btn.textContent = "Save Orchestrator Settings"; }
    });
  }

  function renderGithubPermBanner(gh, ga) {
    const el = document.getElementById("rrGhPermBanner");
    if (!el) return;
    if (gh && gh.connected) {
      el.classList.add("hidden");
      el.innerHTML = "";
      return;
    }
    const signedUser = (ga && ga.username) || (gh && gh.signedInUsername) || "";
    const isLoggedInGh = Boolean(ga && ga.connected && signedUser);
    el.classList.remove("hidden");
    if (isLoggedInGh) {
      el.innerHTML =
        '<div class="rr-gh-perm-inner">' +
          '<div>' +
            '<div class="flex items-center gap-6 wrap mb-4">' +
              '<span class="badge b-green">GITHUB CONNECTED</span>' +
              '<strong class="mono">@' + esc(signedUser) + '</strong>' +
              '<span class="badge b-amber">REPO &amp; WORKFLOW PERMISSION NEEDED</span>' +
            '</div>' +
            '<div class="muted text-xs">You signed in with <strong>@' + esc(signedUser) + '</strong> using basic profile access only. To run Redis on GitHub Actions, please grant <code>repo</code> and <code>workflow</code> permissions (or connect a secondary GitHub account).</div>' +
          '</div>' +
          '<button type="button" class="btn btn-sm" id="rrGhPermGrantBtn">Grant Repo &amp; Workflow Permissions</button>' +
        '</div>';
    } else {
      el.innerHTML =
        '<div class="rr-gh-perm-inner">' +
          '<div>' +
            '<div class="flex items-center gap-6 wrap mb-4">' +
              '<span class="badge b-amber">GITHUB WORKFLOWS NOT CONNECTED</span>' +
            '</div>' +
            '<div class="muted text-xs">Connect a GitHub account with <code>repo</code> and <code>workflow</code> permissions to launch automated Blue-Green Redis runners.</div>' +
          '</div>' +
          '<button type="button" class="btn btn-sm" id="rrGhPermGrantBtn">Connect GitHub (OAuth)</button>' +
        '</div>';
    }
    const grantBtn = document.getElementById("rrGhPermGrantBtn");
    if (grantBtn) grantBtn.addEventListener("click", () => openGithubConnectDisclaimerModal());
  }

  async function startGithubWorkflowOAuth(switchAccount) {
    try {
      const qs = "?disclaimerAccepted=1" + (switchAccount ? "&switchAccount=1" : "");
      const r = await window.api("/api/github/oauth/start" + qs);
      if (r && r.authorizeUrl) location.assign(r.authorizeUrl);
    } catch (err) {
      window.toast(err.message, { type: "error" });
    }
  }

  async function openGithubConnectDisclaimerModal() {
    if (!statusCache && typeof window.api === "function") {
      try { statusCache = await window.api("/api/github/status"); } catch {}
    }
    const old = document.getElementById("rrGhDisclaimerModal");
    if (old) old.remove();
    const ga = (statusCache && statusCache.githubAuth) || {};
    const gh = (statusCache && statusCache.github) || {};
    const signedUser = ga.username || gh.signedInUsername || gh.username || "";
    const hasLoggedInGh = Boolean(signedUser);

    const bd = document.createElement("div");
    bd.id = "rrGhDisclaimerModal";
    bd.className = "modal-bg";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.innerHTML =
      '<div class="modal" style="max-width:540px;">' +
        '<div class="modal-head">' +
          '<h3>Important Disclaimer — GitHub Workflow Redis</h3>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrGhDiscClose">✕</button>' +
        '</div>' +

        '<div class="rr-gh-disc-warn mb-12">' +
          '<strong>Account Restriction Risk Notice:</strong> Running continuous automated Redis workflows on GitHub Actions can sometimes cause GitHub to flag or ban an account. While in ~80% of cases accounts have not been banned, automated runner usage always carries a risk.' +
        '</div>' +

        (hasLoggedInGh
          ? '<div class="rr-gh-disc-acct mb-12">' +
              '<div class="muted text-xs mb-4">CURRENTLY SIGNED-IN / LINKED GITHUB ACCOUNT</div>' +
              '<div class="flex items-center justify-between wrap gap-8">' +
                '<strong class="mono" style="font-size:14px;color:var(--text);">@' + esc(signedUser) + '</strong>' +
                '<span class="badge b-cyan">ACTIVE ACCOUNT</span>' +
              '</div>' +
              '<p class="muted text-xs mt-6" style="line-height:1.5;">If <strong>@' + esc(signedUser) + '</strong> is your primary personal or work GitHub account, we request you to use a <strong>secondary GitHub account</strong> or create a new one instead.</p>' +
            '</div>'
          : '<div class="rr-gh-disc-acct mb-12">' +
              '<p class="muted text-xs" style="line-height:1.5;margin:0;">Before connecting, please avoid using your primary personal or work GitHub account. We request you to use a <strong>secondary GitHub account</strong> or <a href="https://github.com/signup" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);">create a new GitHub account</a> dedicated to runners.</p>' +
            '</div>') +

        '<div class="muted text-xs mb-12">Required OAuth permissions for workflows: <code>repo</code>, <code>workflow</code>, <code>read:user</code> (used only to create your private runner repo and run Redis workflows).</div>' +

        '<div id="rrGhDiscMainActions" class="flex justify-between items-center gap-8 wrap">' +
          (hasLoggedInGh
            ? '<button type="button" class="btn btn-ghost btn-sm" id="rrGhDiscOtherBtn">Connect Another Account</button>' +
              '<button type="button" class="btn btn-sm" id="rrGhDiscContinueBtn">Continue with @' + esc(signedUser) + ' →</button>'
            : '<button type="button" class="btn btn-ghost btn-sm" id="rrGhDiscCancelBtn">Cancel</button>' +
              '<button type="button" class="btn btn-sm" id="rrGhDiscContinueBtn">Continue to Connect GitHub →</button>') +
        '</div>' +

        '<div id="rrGhDiscSwitchBox" class="hidden mt-12">' +
          '<div class="rr-gh-disc-acct mb-10">' +
            '<div style="font-weight:700;font-size:12.5px;margin-bottom:6px;">Connect a Secondary GitHub Account</div>' +
            '<div class="muted text-xs" style="line-height:1.55;">Because your browser is likely still signed into <strong>@' + esc(signedUser) + '</strong> on github.com, first sign out of your primary GitHub (or create a secondary account), then click Continue below:</div>' +
            '<div class="flex gap-8 wrap mt-10">' +
              '<a href="https://github.com/logout" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">1. Sign Out Primary on GitHub ↗</a>' +
              '<a href="https://github.com/signup" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">Or Create Secondary Account ↗</a>' +
            '</div>' +
          '</div>' +
          '<div class="flex justify-between gap-8 wrap">' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrGhDiscBackBtn">← Back</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrGhDiscSwitchGoBtn">Continue to GitHub OAuth →</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    document.body.appendChild(bd);
    const close = () => bd.remove();
    bd.addEventListener("click", (e) => { if (e.target === bd) close(); });
    bd.querySelector("#rrGhDiscClose").addEventListener("click", close);
    const cancelBtn = bd.querySelector("#rrGhDiscCancelBtn");
    if (cancelBtn) cancelBtn.addEventListener("click", close);
    bd.querySelector("#rrGhDiscContinueBtn").addEventListener("click", () => {
      close();
      startGithubWorkflowOAuth(false);
    });
    const otherBtn = bd.querySelector("#rrGhDiscOtherBtn");
    if (otherBtn) {
      otherBtn.addEventListener("click", () => {
        bd.querySelector("#rrGhDiscMainActions").classList.add("hidden");
        bd.querySelector("#rrGhDiscSwitchBox").classList.remove("hidden");
      });
    }
    const backBtn = bd.querySelector("#rrGhDiscBackBtn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        bd.querySelector("#rrGhDiscSwitchBox").classList.add("hidden");
        bd.querySelector("#rrGhDiscMainActions").classList.remove("hidden");
      });
    }
    const swGoBtn = bd.querySelector("#rrGhDiscSwitchGoBtn");
    if (swGoBtn) {
      swGoBtn.addEventListener("click", () => {
        close();
        startGithubWorkflowOAuth(true);
      });
    }
  }
  window.openGithubConnectDisclaimerModal = openGithubConnectDisclaimerModal;

  const prevLoad = window.loadGithubWorkflowsTab;
  window.loadGithubWorkflowsTab = async function v42LoadGithubTab(forceRefresh) {
    mountCommandCenter();
    if (typeof prevLoad === "function") {
      prevLoad(false).catch(() => {});
    }
    await refreshAllGithubData(forceRefresh);
  };
  setTimeout(() => {
    if (window.state && window.state.tab === "github") {
      window.loadGithubWorkflowsTab(false);
    }
  }, 80);
})();


