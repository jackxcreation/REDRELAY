(function () {
  "use strict";

  let mounted = false;
  let catalog = [];
  let blockedSet = new Set();
  let builtinMacros = [];
  let savedMacros = [];
  let cloudHistory = [];

  let safeReadOnly = false;
  let execMode = "single"; // single | pipeline | bench
  let viewFormat = "pretty"; // pretty | table | raw
  let sideTab = "quick"; // quick | macros | history | docs
  let watchIntervalSec = 0;
  let watchTimer = null;
  let acMatches = [];
  let acIdx = -1;
  let entrySeq = 0;

  let sessions = [
    { id: "s1", label: "Session 1", db: 0, entries: [], history: [], histPtr: -1, okCnt: 0, errCnt: 0, lastMs: null, lastCmd: "" }
  ];
  let activeSessionId = "s1";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");

  function getActiveSession() {
    return sessions.find((s) => s.id === activeSessionId) || sessions[0];
  }

  function syntaxHighlightJson(val) {
    let raw;
    try { raw = typeof val === "string" ? JSON.stringify(JSON.parse(val), null, 2) : JSON.stringify(val, null, 2); }
    catch { return esc(String(val ?? "")); }
    return esc(raw).replace(
      /(&quot;(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\&]|&(?!quot;))*&quot;(?:\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
      (m) => {
        if (m.startsWith("&quot;")) {
          return m.endsWith(":") ? ('<span class="rr-json-key">' + m + "</span>") : ('<span class="rr-json-str">' + m + "</span>");
        }
        if (m === "true" || m === "false") return '<span class="rr-json-bool">' + m + "</span>";
        if (m === "null") return '<span class="rr-json-null">' + m + "</span>";
        return '<span class="rr-json-num">' + m + "</span>";
      }
    );
  }

  function renderFormattedResult(result, cmdUpper, isErr) {
    if (isErr) return '<pre class="rr-cli-res-pre is-err">' + esc(String(result || "Command failed")) + "</pre>";
    if (viewFormat === "raw") {
      const txt = typeof result === "object" ? JSON.stringify(result) : String(result ?? "(nil)");
      return '<pre class="rr-cli-res-pre">' + esc(txt) + "</pre>";
    }

    // INFO section auto-table
    if (typeof result === "string" && (cmdUpper === "INFO" || (result.includes(":") && result.includes("\n") && result.split("\n").length > 3)) && viewFormat !== "raw") {
      const rows = result.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && l.includes(":"));
      if (rows.length >= 2) {
        return '<div style="max-height:260px;overflow:auto;"><table class="rr-cli-kv-table"><tbody>' +
          rows.map((r) => {
            const idx = r.indexOf(":");
            return "<tr><td>" + esc(r.slice(0, idx)) + "</td><td>" + esc(r.slice(idx + 1)) + "</td></tr>";
          }).join("") +
        "</tbody></table></div>";
      }
    }

    // Array or Object in Table mode
    if (viewFormat === "table" && result && typeof result === "object") {
      if (Array.isArray(result)) {
        return '<div style="max-height:260px;overflow:auto;"><table class="rr-cli-kv-table"><tbody>' +
          result.map((v, i) => "<tr><td>[" + i + "]</td><td>" + esc(typeof v === "object" ? JSON.stringify(v) : String(v ?? "(nil)")) + "</td></tr>").join("") +
        "</tbody></table></div>";
      }
      const ents = Object.entries(result);
      return '<div style="max-height:260px;overflow:auto;"><table class="rr-cli-kv-table"><tbody>' +
        ents.map(([k, v]) => "<tr><td>" + esc(k) + "</td><td>" + esc(typeof v === "object" ? JSON.stringify(v) : String(v ?? "")) + "</td></tr>").join("") +
      "</tbody></table></div>";
    }

    if (result === null || result === undefined) {
      return '<pre class="rr-cli-res-pre"><span class="rr-json-null">(nil)</span></pre>';
    }
    if (typeof result === "string") {
      const trimmed = result.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        return '<pre class="rr-cli-res-pre">' + syntaxHighlightJson(trimmed) + "</pre>";
      }
      return '<pre class="rr-cli-res-pre">' + esc(result) + "</pre>";
    }
    return '<pre class="rr-cli-res-pre">' + syntaxHighlightJson(result) + "</pre>";
  }

  function renderWaterfallHtml(timings, totalMs, payloadBytes) {
    if (!timings && totalMs == null) return "";
    const t = timings || {};
    const tot = Math.max(0.5, Number(totalMs || t.hub_agent_rtt_ms || 1));
    const hub = Number(t.hub_processing_ms || 0.4);
    const red = Number(t.redis_ms || 0.3);
    const ag = Math.max(0, Number(t.agent_processing_ms || 0.6) - red);
    const net = Math.max(0, tot - hub - ag - red);
    const pH = Math.max(3, Math.round((hub / tot) * 100));
    const pN = Math.max(6, Math.round((net / tot) * 100));
    const pA = Math.max(3, Math.round((ag / tot) * 100));
    const pR = Math.max(3, 100 - pH - pN - pA);
    return '<div class="rr-cli-wf">' +
      '<div class="rr-cli-wf-bar">' +
        '<i class="s-hub" style="width:' + pH + '%" title="Hub"></i>' +
        '<i class="s-net" style="width:' + pN + '%" title="Network"></i>' +
        '<i class="s-ag" style="width:' + pA + '%" title="Agent"></i>' +
        '<i class="s-red" style="width:' + pR + '%" title="Redis"></i>' +
      "</div>" +
      '<div class="rr-cli-wf-meta">' +
        "<span>Hub " + hub.toFixed(1) + "ms Â· Net " + net.toFixed(1) + "ms Â· Agent " + ag.toFixed(1) + "ms Â· Redis " + red.toFixed(1) + "ms</span>" +
        "<span><strong>" + tot.toFixed(1) + "ms</strong>" + (payloadBytes ? (" Â· " + fmtBytes(payloadBytes)) : "") + "</span>" +
      "</div>" +
    "</div>";
  }

  function tokenizeClient(str) {
    const out = [], re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g;
    let m;
    while ((m = re.exec(String(str || ""))) !== null) out.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
    return out;
  }

  function buildCodeExportModal(command, db) {
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const base = (n && n.httpBase) ? n.httpBase : location.origin;
    const nodeId = (n && n.nodeId) ? n.nodeId : "nd_xxx";
    const toks = tokenizeClient(command);
    const cmdLower = String(toks[0] || "ping").toLowerCase();
    const argsJson = JSON.stringify(toks);
    const argsList = toks.slice(1).map((a) => JSON.stringify(a)).join(", ");

    const snips = {
      sdk: 'const { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis(); // reads process.env.REDRELAY_URI\n\nconst res = await redis.' + cmdLower + "(" + argsList + ");\nconsole.log(res);",
      curl: 'curl -X POST "' + base + "/v1/" + nodeId + "/db/" + db + '" \\\n  -H "Authorization: Bearer <YOUR_JRT_TOKEN>" \\\n  -H "Content-Type: application/json" \\\n  -d \'' + argsJson + "'",
      py: 'import requests\n\nres = requests.post(\n    "' + base + "/v1/" + nodeId + "/db/" + db + '",\n    headers={"Authorization": "Bearer <YOUR_JRT_TOKEN>"},\n    json=' + argsJson + "\n)\nprint(res.json())",
      ws: '// WebSocket Low-Latency Frame\nws.send(JSON.stringify({ id: 1, cmd: ' + argsJson + " }));"
    };

    const old = document.getElementById("rrCliCodeModal");
    if (old) old.remove();
    const m = document.createElement("div");
    m.id = "rrCliCodeModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>Generate App Code for Command</h3><button type="button" class="btn btn-ghost btn-sm" id="rrCliCmClose">âœ•</button></div>' +
        '<div class="chips mb-10" id="rrCliCmChips"><button type="button" class="chip active" data-cm="sdk">Node SDK</button><button type="button" class="chip" data-cm="curl">cURL</button><button type="button" class="chip" data-cm="py">Python</button><button type="button" class="chip" data-cm="ws">WebSocket</button></div>' +
        '<div class="code-box mb-12" id="rrCliCmBox">' + esc(snips.sdk) + "</div>" +
        '<div class="flex justify-between"><span class="muted text-xs mono">DB ' + db + " Â· " + esc(command) + '</span><button type="button" class="btn btn-sm" id="rrCliCmCopy">ðŸ“‹ Copy Snippet</button></div>' +
      "</div>";
    document.body.appendChild(m);
    m.addEventListener("click", (e) => { if (e.target === m) m.remove(); });
    m.querySelector("#rrCliCmClose").addEventListener("click", () => m.remove());
    m.querySelector("#rrCliCmChips").addEventListener("click", (e) => {
      const b = e.target.closest("[data-cm]");
      if (!b) return;
      m.querySelectorAll("[data-cm]").forEach((x) => x.classList.toggle("active", x === b));
      m.querySelector("#rrCliCmBox").textContent = snips[b.getAttribute("data-cm")] || "";
    });
    m.querySelector("#rrCliCmCopy").addEventListener("click", () => {
      if (typeof window.copyText === "function") window.copyText(m.querySelector("#rrCliCmBox").textContent || "");
    });
  }

  function mountCliStudio() {
    const tab = document.getElementById("tab-cli");
    if (!tab || mounted) return;
    mounted = true;
    tab.classList.add("rr-cli-upgraded");

    const root = document.createElement("div");
    root.id = "rrCliProRoot";
    root.innerHTML =
      // 1. HERO COMMAND BAR
      '<div class="rr-cli-hero">' +
        '<div class="rr-cli-hero-top">' +
          "<div>" +
            '<div class="flex items-center gap-8 wrap">' +
              '<span class="badge b-cyan">Web CLI</span>' +
              '<span class="rr-cli-beacon" id="rrCliBeacon"><i></i><span id="rrCliBeaconTxt">READY</span></span>' +
              '<span class="badge b-purple" id="rrCliNodePill">NODE --</span>' +
            "</div>" +
            "<h3>Redis Terminal, Batch Pipelines &amp; Query Benchmark</h3>" +
            "<p>Run Redis commands with autocomplete, optional read-only guard, stage latency breakdown, watch polling, saved macros, and code export.</p>" +
          "</div>" +
          '<div class="flex gap-6 wrap items-center">' +
            '<button type="button" class="rr-cli-safe-pill" id="rrCliSafeBtn" title="Block write and delete commands on both UI and server">Read-Only Guard: Off</button>' +
            '<select id="rrCliWatchSel" style="width:128px;min-height:34px;font-size:12px;" aria-label="Auto Watch Interval"><option value="0">Watch: Off</option><option value="2">Watch: 2s</option><option value="5">Watch: 5s</option><option value="10">Watch: 10s</option></select>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrCliZenBtn">Fullscreen</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrCliExportBtn">Export</button>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. 4-CELL LIVE METRICS STRIP
      '<div class="rr-cli-kpi-strip">' +
        '<div class="rr-cli-kpi"><span>Session Commands</span><strong id="rrCliKpiCmds">0</strong><small id="rrCliKpiSplit">0 OK Â· 0 ERR</small></div>' +
        '<div class="rr-cli-kpi"><span>Last Execution RTT</span><strong id="rrCliKpiRtt">-- ms</strong><small id="rrCliKpiMode">Mode: Single Command</small></div>' +
        '<div class="rr-cli-kpi"><span>Active Database</span><strong id="rrCliKpiDb">DB 0</strong><small id="rrCliKpiWatch">Auto-Watch: Idle</small></div>' +
        '<div class="rr-cli-kpi"><span>Saved Cloud Macros</span><strong id="rrCliKpiMacros">5</strong><small id="rrCliKpiGuard">Guard: Full Admin CLI</small></div>' +
      "</div>" +

      // 3. MAIN 2-COLUMN SPLIT WORKSPACE
      '<div class="rr-cli-workspace">' +
        // LEFT: MULTI-TAB TERMINAL SHELL
        '<div class="rr-cli-shell">' +
          '<div class="rr-cli-tabs-bar">' +
            '<div class="rr-cli-tabs-list" id="rrCliTabsList"></div>' +
            '<button type="button" class="btn btn-ghost btn-xs" id="rrCliNewTabBtn">+ New Tab</button>' +
          "</div>" +
          '<div class="rr-cli-toolbar">' +
            '<div class="flex items-center gap-8 wrap">' +
              '<select id="rrCliDbSel" style="width:165px;min-height:34px;font-size:12px;" aria-label="Active CLI DB"></select>' +
              '<div class="chips" id="rrCliExecChips">' +
                '<button type="button" class="chip active" data-cli-mode="single">Single</button>' +
                '<button type="button" class="chip" data-cli-mode="pipeline">âš¡ Batch / MULTI</button>' +
                '<button type="button" class="chip" data-cli-mode="bench">ðŸ“Š Query Bench</button>' +
              "</div>" +
            "</div>" +
            '<div class="flex items-center gap-6 wrap">' +
              '<div class="chips" id="rrCliFmtChips">' +
                '<button type="button" class="chip active" data-cli-fmt="pretty">Pretty</button>' +
                '<button type="button" class="chip" data-cli-fmt="table">Table</button>' +
                '<button type="button" class="chip" data-cli-fmt="raw">Raw</button>' +
              "</div>" +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrCliCopyAllBtn">Copy</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" id="rrCliClearTermBtn">Clear</button>' +
            "</div>" +
          "</div>" +

          '<div class="rr-cli-stream" id="rrCliStream"></div>' +

          // INPUT DOCK
          '<div class="rr-cli-dock">' +
            '<div id="rrCliSyntaxBar" class="rr-cli-syntax-hint"><span>Type any Redis command â€” press <strong>Tab</strong> to autocomplete, <strong>â†‘/â†“</strong> for history, <strong>Ctrl+L</strong> to clear.</span><span class="badge b-cyan">70+ CMDS</span></div>' +

            // Mode 1: Single Command Prompt
            '<div id="rrCliSingleDock" style="position:relative;">' +
              '<div id="rrCliAcPop" class="rr-cli-ac-pop hidden"></div>' +
              '<div class="rr-cli-prompt-box">' +
                '<span class="rr-cli-prompt-prefix" id="rrCliPromptPfx">db:0&gt;</span>' +
                '<input id="rrCliMainIn" placeholder=\'SET user:jack "{\\"role\\":\\"admin\\"}" EX 3600\' autocomplete="off" spellcheck="false" />' +
                '<button type="button" class="btn btn-sm" id="rrCliExecBtn">â–¶ Run</button>' +
              "</div>" +
            "</div>" +

            // Mode 2: Batch / Atomic MULTI Pipeline Dock
            '<div id="rrCliPipeDock" class="hidden">' +
              '<textarea id="rrCliPipeTa" rows="5" class="mono" placeholder="# One command per line (comments starting with # are ignored)\nSET rr:test:1 &quot;hello&quot; EX 60\nINCR rr:test:hits\nGET rr:test:1\nGET rr:test:hits"></textarea>' +
              '<div class="flex justify-between items-center wrap gap-8 mt-8">' +
                '<div class="flex items-center gap-10 wrap">' +
                  '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="rrCliAtomicChk" /> Atomic Transaction (<code>MULTI / EXEC</code>)</label>' +
                  '<span class="badge b-purple mono" id="rrCliPipeLineCnt">0 / 100 lines</span>' +
                "</div>" +
                '<div class="flex gap-6">' +
                  '<button type="button" class="btn btn-ghost btn-sm" id="rrCliSavePipeMacroBtn">â˜… Save Macro</button>' +
                  '<button type="button" class="btn btn-sm" id="rrCliRunBatchBtn">âš¡ Execute Batch</button>' +
                "</div>" +
              "</div>" +
            "</div>" +

            // Mode 3: Query Latency Micro-Benchmark Dock
            '<div id="rrCliBenchDock" class="hidden">' +
              '<div class="flex gap-8 wrap items-center">' +
                '<input id="rrCliBenchCmdIn" class="mono" value="PING" placeholder="Read command to benchmark (e.g. PING, DBSIZE, GET key)" style="flex:1;min-width:200px;" />' +
                '<select id="rrCliBenchIterSel" style="width:120px;"><option value="5">5 runs</option><option value="10" selected>10 runs</option><option value="20">20 runs</option><option value="25">25 runs</option></select>' +
                '<button type="button" class="btn btn-cyan btn-sm" id="rrCliRunBenchBtn">ðŸ“Š Run Latency Bench</button>' +
              "</div>" +
            "</div>" +
          "</div>" +
        "</div>" +

        // RIGHT: PRO TOOLBOX SIDEBAR
        '<aside class="rr-cli-side">' +
          '<div class="rr-cli-side-tabs" role="tablist" aria-label="CLI Toolbox">' +
            '<button type="button" class="rr-cli-side-tab active" data-cli-side="quick">Quick Ops</button>' +
            '<button type="button" class="rr-cli-side-tab" data-cli-side="macros">Macros</button>' +
            '<button type="button" class="rr-cli-side-tab" data-cli-side="history">History</button>' +
            '<button type="button" class="rr-cli-side-tab" data-cli-side="docs">70+ Docs</button>' +
          "</div>" +
          '<div class="rr-cli-side-body" id="rrCliSideBody"></div>' +
        "</aside>" +
      "</div>";

    tab.insertBefore(root, tab.firstChild);
    bindEvents(root);
    renderAll();
  }

  function populateDbSelect() {
    const sel = document.getElementById("rrCliDbSel");
    if (!sel) return;
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const meta = (n && n.dbMeta) || {};
    const sess = getActiveSession();
    sel.innerHTML = Array.from({ length: 32 }, (_, i) => {
      const label = meta[String(i)] ? ("DB " + i + " â€” " + meta[String(i)].name) : ("DB " + i);
      return '<option value="' + i + '">' + esc(label) + "</option>";
    }).join("");
    sel.value = String(sess.db || 0);
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  function renderTabsBar() {
    const el = document.getElementById("rrCliTabsList");
    if (!el) return;
    el.innerHTML = sessions.map((s) =>
      '<button type="button" class="rr-cli-tab-pill' + (s.id === activeSessionId ? " active" : "") + '" data-sess-pick="' + esc(s.id) + '">' +
        "<span>" + esc(s.label) + " Â· db:" + s.db + "</span>" +
        (sessions.length > 1 ? ('<span class="rr-cli-tab-x" data-sess-close="' + esc(s.id) + '" title="Close tab">âœ•</span>') : "") +
      "</button>"
    ).join("");
  }

  function renderHeaderAndKpis() {
    const n = typeof window.getActiveNode === "function" ? window.getActiveNode() : null;
    const sess = getActiveSession();
    const online = Boolean(n && n.online);

    const b = document.getElementById("rrCliBeacon");
    if (b) b.className = "rr-cli-beacon" + (online ? "" : " is-off");
    const bt = document.getElementById("rrCliBeaconTxt");
    if (bt) bt.textContent = online ? "LIVE WSS TERMINAL" : (n ? "NODE OFFLINE" : "NO NODE LINKED");
    const np = document.getElementById("rrCliNodePill");
    if (np) np.textContent = n ? (n.nodeName + " (" + n.nodeId + ")") : "NO NODE";

    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    setTxt("rrCliKpiCmds", String(sess.okCnt + sess.errCnt));
    setTxt("rrCliKpiSplit", sess.okCnt + " OK Â· " + sess.errCnt + " ERR");
    setTxt("rrCliKpiRtt", sess.lastMs != null ? (sess.lastMs + " ms") : "-- ms");
    setTxt("rrCliKpiMode", "Mode: " + (execMode === "single" ? "Single Cmd" : execMode === "pipeline" ? "Batch / MULTI" : "Query Bench"));
    setTxt("rrCliKpiDb", "DB " + sess.db);
    setTxt("rrCliKpiWatch", watchIntervalSec ? ("Watching every " + watchIntervalSec + "s") : "Auto-Watch: Idle");
    setTxt("rrCliKpiMacros", String(builtinMacros.length + savedMacros.length));
    setTxt("rrCliKpiGuard", safeReadOnly ? "Guard: Read-Only Locked" : "Guard: Full Admin CLI");
    setTxt("rrCliPromptPfx", "db:" + sess.db + ">");
  }

  function renderStream() {
    const box = document.getElementById("rrCliStream");
    if (!box) return;
    const sess = getActiveSession();
    if (!sess.entries.length) {
      box.innerHTML =
        '<div style="padding:32px 18px;text-align:center;color:#94a3b8;">' +
          '<div class="badge b-cyan mb-10">REDRELAY WEB CLI PRO READY</div>' +
          '<div style="font-size:13px;color:#e2e8f0;margin-bottom:6px;">Connected to active edge node over encrypted TLS WebSockets.</div>' +
          '<div style="font-size:11.5px;">Try <code style="color:#7dd3fc;">PING</code>, <code style="color:#7dd3fc;">INFO memory</code>, or pick a 1-click Quick Op / Cloud Macro on the right.</div>' +
        "</div>";
      return;
    }

    box.innerHTML = sess.entries.map((en) => {
      const cls = "rr-cli-entry" + (en.isErr ? " is-err" : en.kind === "pipeline" ? " is-pipe" : en.risk === "write" || en.risk === "destructive" ? " is-write" : "");
      return '<div class="' + cls + '">' +
        '<div class="rr-cli-entry-head">' +
          '<div class="rr-cli-cmd-line">' +
            '<span class="rr-cli-db-tag">db:' + en.db + "</span>" +
            (en.kind === "pipeline" ? '<span class="badge b-purple">' + (en.atomic ? "MULTI/EXEC" : "PIPELINE") + "</span>" : "") +
            (en.kind === "bench" ? '<span class="badge b-cyan">BENCH Ã—' + en.iterations + "</span>" : "") +
            "<span>" + esc(en.command) + "</span>" +
          "</div>" +
          '<div class="rr-cli-entry-acts">' +
            '<span class="muted" style="font-size:10px;margin-right:4px;">' + esc(en.timeStr) + "</span>" +
            '<button type="button" class="rr-cli-mini-btn" data-en-rerun="' + en.id + '">â†»</button>' +
            '<button type="button" class="rr-cli-mini-btn" data-en-copy="' + en.id + '">Copy</button>' +
            (en.kind === "single" ? ('<button type="button" class="rr-cli-mini-btn" data-en-code="' + en.id + '">&lt;/&gt;</button>') : "") +
            '<button type="button" class="rr-cli-mini-btn" data-en-save="' + en.id + '">â˜…</button>' +
          "</div>" +
        "</div>" +
        renderFormattedResult(en.result, en.cmdUpper, en.isErr) +
        renderWaterfallHtml(en.timings, en.ms, en.payloadBytes) +
      "</div>";
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  function renderSidePanel() {
    const body = document.getElementById("rrCliSideBody");
    if (!body) return;

    if (sideTab === "quick") {
      const ops = [
        ["PING", "Live RTT check"],
        ["DBSIZE", "Active DB keys"],
        ["INFO memory", "RAM breakdown"],
        ["INFO stats", "Ops & hit rate"],
        ["SCAN 0 COUNT 25", "Safe key sample"],
        ["SLOWLOG GET 10", "Slowest 10 cmds"],
        ["LASTSAVE", "Last RDB save"],
        ["TIME", "Server clock"],
        ["RANDOMKEY", "Pick random key"],
        ["MEMORY STATS", "Allocator info"]
      ];
      body.innerHTML =
        '<div class="card-title" style="margin-bottom:8px;"><span>1-Click Edge Diagnostics</span><span class="badge b-green">SAFE</span></div>' +
        '<div class="rr-cli-qgrid">' +
          ops.map(([c, d]) => '<button type="button" class="rr-cli-qbtn" data-q-run="' + esc(c) + '"><strong>' + esc(c) + "</strong><small>" + esc(d) + "</small></button>").join("") +
        "</div>" +
        '<div class="rr-cli-arch-mini"><img src="/assets/cli-pipeline.svg" alt="Web CLI Multi-Tab TLS WSS Pipeline" loading="lazy" /></div>';
      return;
    }

    if (sideTab === "macros") {
      const all = [...savedMacros.map((x) => ({ ...x, builtin: false })), ...builtinMacros];
      body.innerHTML =
        '<div class="rr-cli-macro-card" style="border-color:rgba(56,189,248,0.34);">' +
          '<div class="text-xs mono muted mb-6">SAVE NEW CLOUD MACRO (MONGODB SYNCED)</div>' +
          '<input id="rrCliMacName" placeholder="Macro name (e.g. Inspect Cart)" style="min-height:32px;font-size:12px;margin-bottom:6px;" />' +
          '<textarea id="rrCliMacCode" rows="2" class="mono" placeholder="Command or multi-line script..." style="font-size:11.5px;margin-bottom:6px;"></textarea>' +
          '<button type="button" class="btn btn-cyan btn-xs btn-block" id="rrCliMacSaveBtn">â˜… Save Macro to Cloud</button>' +
        "</div>" +
        all.map((m) =>
          '<div class="rr-cli-macro-card">' +
            '<div class="flex justify-between items-center gap-6">' +
              '<strong style="font-size:12px;">' + esc(m.name) + '</strong>' +
              '<div class="flex gap-4">' +
                '<button type="button" class="rr-cli-mini-btn" data-mac-run="' + esc(m.id) + '">â–¶</button>' +
                '<button type="button" class="rr-cli-mini-btn" data-mac-load="' + esc(m.id) + '">âœŽ</button>' +
                (!m.builtin ? ('<button type="button" class="rr-cli-mini-btn" data-mac-del="' + esc(m.id) + '">âœ•</button>') : "") +
              "</div>" +
            "</div>" +
            '<div class="flex gap-4 wrap mt-4">' +
              '<span class="badge ' + (m.mode === "pipeline" ? "b-purple" : "b-cyan") + '">' + (m.mode === "pipeline" ? (m.atomic ? "MULTI" : "BATCH") : "SINGLE") + "</span>" +
              (m.builtin ? '<span class="badge b-green">BUILT-IN</span>' : '<span class="badge b-amber">CLOUD</span>') +
            "</div>" +
            '<div class="rr-cli-macro-code">' + esc(m.code) + "</div>" +
          "</div>"
        ).join("");
      return;
    }

    if (sideTab === "history") {
      const sess = getActiveSession();
      const localHtml = sess.history.length
        ? sess.history.slice(0, 20).map((cmd) =>
          '<div class="rr-cli-macro-card" style="padding:7px 9px;"><div class="flex justify-between items-center gap-6"><span class="mono" style="font-size:11.5px;word-break:break-all;">' + esc(cmd) + '</span><button type="button" class="rr-cli-mini-btn" data-q-run="' + esc(cmd) + '">â–¶</button></div></div>'
        ).join("")
        : '<div class="muted text-xs mb-10">No commands run in this session yet.</div>';

      const cloudHtml = cloudHistory.length
        ? cloudHistory.slice(0, 15).map((h) =>
          '<div class="rr-cli-macro-card" style="padding:7px 9px;"><div class="mono" style="font-size:11px;color:var(--text-2);">' + esc(h.message) + '</div><div class="muted text-xs mono mt-2">' + esc(new Date(h.timestamp).toLocaleString()) + "</div></div>"
        ).join("")
        : '<div class="muted text-xs">No MongoDB CLI audit entries yet.</div>';

      body.innerHTML =
        '<div class="card-title" style="margin-bottom:6px;">Session History</div>' + localHtml +
        '<div class="card-title mt-12" style="margin-bottom:6px;">Cloud Audit Trail (MongoDB)</div>' + cloudHtml;
      return;
    }

    // Docs tab (70+ searchable commands)
    const docsList = catalog.length ? catalog : [
      { cmd: "GET", group: "STRING", risk: "safe", syntax: "GET key", complexity: "O(1)", desc: "Get string value" },
      { cmd: "SET", group: "STRING", risk: "write", syntax: "SET key val [EX sec]", complexity: "O(1)", desc: "Set string value" }
    ];
    body.innerHTML =
      '<input id="rrCliDocsSearch" placeholder="Search 70+ commands (e.g. hash, ttl, zadd)..." style="min-height:34px;font-size:12px;margin-bottom:8px;" />' +
      '<div id="rrCliDocsList">' + renderDocsRows(docsList) + "</div>";
  }

  function renderDocsRows(list) {
    return list.slice(0, 40).map((c) =>
      '<div class="rr-cli-macro-card" style="padding:8px 10px;cursor:pointer;" data-doc-pick="' + esc(c.cmd) + '">' +
        '<div class="flex justify-between items-center gap-6"><strong class="mono" style="color:var(--cyan);">' + esc(c.cmd) + '</strong><span class="badge ' + (c.risk === "safe" ? "b-green" : c.risk === "destructive" ? "b-red" : "b-amber") + '">' + esc(c.group) + " Â· " + esc(c.complexity) + "</span></div>" +
        '<div class="mono text-xs muted mt-2">' + esc(c.syntax) + "</div>" +
        '<div class="text-xs muted mt-2">' + esc(c.desc) + "</div>" +
      "</div>"
    ).join("") || '<div class="muted text-xs">No matching commands.</div>';
  }

  function renderAll() {
    populateDbSelect();
    renderTabsBar();
    renderHeaderAndKpis();
    renderStream();
    renderSidePanel();
  }

  function updateSyntaxHint(rawInput) {
    const bar = document.getElementById("rrCliSyntaxBar");
    if (!bar) return;
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) {
      bar.className = "rr-cli-syntax-hint";
      bar.innerHTML = '<span>Type any Redis command â€” press <strong>Tab</strong> to autocomplete, <strong>â†‘/â†“</strong> for history, <strong>Ctrl+L</strong> to clear.</span><span class="badge b-cyan">' + (catalog.length || 70) + " CMDS</span>";
      return;
    }
    const first = trimmed.split(/\s+/)[0].toUpperCase();
    if (blockedSet.has(first)) {
      bar.className = "rr-cli-syntax-hint is-danger";
      bar.innerHTML = '<span>â›” <strong>' + esc(first) + '</strong> is blocked by RedRelay security policy (use Console UI controls instead).</span><span class="badge b-red">BLOCKED</span>';
      return;
    }
    const match = catalog.find((c) => c.cmd === first);
    if (match) {
      const warnGuard = safeReadOnly && match.risk !== "safe";
      bar.className = "rr-cli-syntax-hint" + (warnGuard ? " is-danger" : "");
      bar.innerHTML =
        '<span><strong>' + esc(match.syntax) + "</strong> â€” " + esc(match.desc) + (warnGuard ? " (Blocked by Safe Read-Only Mode)" : "") + "</span>" +
        '<span class="badge ' + (match.risk === "safe" ? "b-green" : match.risk === "destructive" ? "b-red" : "b-amber") + '">' + esc(match.complexity) + "</span>";
    }
  }

  function renderAutocomplete(val) {
    const pop = document.getElementById("rrCliAcPop");
    if (!pop) return;
    const q = String(val || "").trim().toUpperCase();
    if (!q || q.includes(" ")) { pop.classList.add("hidden"); acMatches = []; acIdx = -1; return; }
    acMatches = catalog.filter((c) => c.cmd.startsWith(q) || c.cmd.includes(q)).slice(0, 9);
    if (!acMatches.length) { pop.classList.add("hidden"); acIdx = -1; return; }
    acIdx = 0;
    pop.innerHTML = acMatches.map((c, i) =>
      '<div class="rr-cli-ac-row' + (i === acIdx ? " is-hi" : "") + '" data-ac-idx="' + i + '">' +
        '<span><strong style="color:#7dd3fc;">' + esc(c.cmd) + '</strong> <span class="muted">' + esc(c.syntax.slice(c.cmd.length).trim()) + "</span></span>" +
        '<span class="badge ' + (c.risk === "safe" ? "b-green" : c.risk === "destructive" ? "b-red" : "b-amber") + '">' + esc(c.group) + "</span>" +
      "</div>"
    ).join("");
    pop.classList.remove("hidden");
  }

  function pushEntry(sess, entry) {
    entry.id = ++entrySeq;
    entry.timeStr = new Date().toLocaleTimeString();
    sess.entries.push(entry);
    if (sess.entries.length > 80) sess.entries.shift();
    if (entry.isErr) sess.errCnt++; else sess.okCnt++;
    if (entry.ms != null) sess.lastMs = entry.ms;
    renderHeaderAndKpis();
    renderStream();
  }

  async function executeSingleCommand(cmdOverride) {
    const inp = document.getElementById("rrCliMainIn");
    const cmd = String(cmdOverride !== undefined ? cmdOverride : (inp ? inp.value : "")).trim();
    if (!cmd) return;
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return window.toast("Select or link a node first", { type: "warning" });

    const sess = getActiveSession();
    sess.lastCmd = cmd;
    if (!sess.history.length || sess.history[0] !== cmd) sess.history.unshift(cmd);
    if (sess.history.length > 60) sess.history.pop();
    sess.histPtr = -1;
    if (cmdOverride === undefined && inp) inp.value = "";
    const pop = document.getElementById("rrCliAcPop");
    if (pop) pop.classList.add("hidden");
    updateSyntaxHint("");

    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/cli/exec", {
        method: "POST",
        body: { db: sess.db, command: cmd, readOnlyGuard: safeReadOnly }
      });
      pushEntry(sess, {
        kind: "single",
        db: sess.db,
        command: cmd,
        cmdUpper: r.cmdUpper || cmd.split(/\s+/)[0].toUpperCase(),
        risk: r.risk || "safe",
        result: r.result,
        isErr: false,
        ms: r.totalMs || r.ms,
        timings: r.timings,
        payloadBytes: r.payloadBytes
      });
    } catch (err) {
      pushEntry(sess, {
        kind: "single",
        db: sess.db,
        command: cmd,
        cmdUpper: cmd.split(/\s+/)[0].toUpperCase(),
        risk: "error",
        result: err.message,
        isErr: true,
        ms: null
      });
    }
    if (sideTab === "history") renderSidePanel();
  }

  async function executeBatchScript(scriptOverride, atomicOverride) {
    const ta = document.getElementById("rrCliPipeTa");
    const script = String(scriptOverride !== undefined ? scriptOverride : (ta ? ta.value : "")).trim();
    if (!script) return window.toast("Enter at least one Redis command line", { type: "warning" });
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return window.toast("Select or link a node first", { type: "warning" });

    const sess = getActiveSession();
    const atomic = atomicOverride !== undefined ? Boolean(atomicOverride) : Boolean(document.getElementById("rrCliAtomicChk") && document.getElementById("rrCliAtomicChk").checked);
    const lines = script.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (safeReadOnly) {
      const mut = lines.find((l) => {
        const up = l.split(/\s+/)[0].toUpperCase();
        const item = catalog.find((c) => c.cmd === up);
        return !item || item.risk !== "safe";
      });
      if (mut) return window.toast("Safe Read-Only Mode blocked batch line: " + mut.split(/\s+/)[0], { type: "warning" });
    }

    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/cli/pipeline", {
        method: "POST",
        body: { db: sess.db, script, atomic }
      });
      const summary = (r.results || []).map((item, idx) => ({
        step: idx + 1,
        cmd: item.cmd,
        ok: item.ok,
        result: item.result
      }));
      pushEntry(sess, {
        kind: "pipeline",
        atomic,
        db: sess.db,
        command: lines.length + " commands (" + (atomic ? "MULTI/EXEC" : "Pipeline") + ")",
        rawScript: script,
        cmdUpper: "PIPELINE",
        risk: "write",
        result: summary,
        isErr: Number(r.failed || 0) > 0 && Number(r.succeeded || 0) === 0,
        ms: r.ms,
        timings: r.timings
      });
      window.toast("Executed " + lines.length + " commands in " + r.ms + "ms!", { type: "success" });
    } catch (err) {
      pushEntry(sess, {
        kind: "pipeline",
        atomic,
        db: sess.db,
        command: lines.length + " commands",
        rawScript: script,
        cmdUpper: "PIPELINE",
        result: err.message,
        isErr: true,
        ms: null
      });
    }
  }

  async function executeBenchmark() {
    const nid = window.state && window.state.activeNodeId;
    if (!nid) return window.toast("Select or link a node first", { type: "warning" });
    const cmd = (document.getElementById("rrCliBenchCmdIn").value || "PING").trim();
    const iterations = Number(document.getElementById("rrCliBenchIterSel").value || 10);
    const btn = document.getElementById("rrCliRunBenchBtn");
    btn.disabled = true; btn.textContent = "Running...";
    const sess = getActiveSession();
    try {
      const r = await window.api("/api/nodes/" + encodeURIComponent(nid) + "/cli/bench", {
        method: "POST",
        body: { db: sess.db, command: cmd, iterations, readOnlyGuard: safeReadOnly }
      });
      pushEntry(sess, {
        kind: "bench",
        iterations: r.iterations,
        db: sess.db,
        command: cmd,
        cmdUpper: "BENCH",
        risk: "safe",
        result: {
          succeeded: r.succeeded + " / " + r.iterations,
          hub_agent_rtt_ms: r.rtt,
          local_redis_ms: r.redis,
          samples_ms: r.samples,
          lastResult: r.lastResult
        },
        isErr: r.succeeded === 0,
        ms: r.rtt && r.rtt.p50
      });
      window.toast("Bench done: P50=" + (r.rtt && r.rtt.p50) + "ms | P95=" + (r.rtt && r.rtt.p95) + "ms", { type: "success" });
    } catch (err) {
      window.toast(err.message, { type: "error" });
    } finally {
      btn.disabled = false; btn.textContent = "ðŸ“Š Run Latency Bench";
    }
  }

  async function loadBackendData() {
    mountCliStudio();
    try {
      const [catRes, snipRes] = await Promise.all([
        window.api("/api/cli/catalog").catch(() => null),
        window.api("/api/cli/snippets").catch(() => null)
      ]);
      if (catRes && Array.isArray(catRes.commands)) {
        catalog = catRes.commands;
        blockedSet = new Set(catRes.blocked || []);
      }
      if (snipRes) {
        builtinMacros = snipRes.builtins || [];
        savedMacros = snipRes.saved || [];
      }
      if (window.state && window.state.activeNodeId) {
        const hRes = await window.api("/api/nodes/" + encodeURIComponent(window.state.activeNodeId) + "/cli/history").catch(() => null);
        if (hRes && Array.isArray(hRes.history)) cloudHistory = hRes.history;
      }
    } catch {}
    renderAll();
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sPick = e.target.closest("[data-sess-pick]");
      const sClose = e.target.closest("[data-sess-close]");
      if (sClose) {
        e.stopPropagation();
        const cid = sClose.getAttribute("data-sess-close");
        if (sessions.length > 1) {
          sessions = sessions.filter((x) => x.id !== cid);
          if (activeSessionId === cid) activeSessionId = sessions[0].id;
          renderAll();
        }
        return;
      }
      if (sPick) {
        activeSessionId = sPick.getAttribute("data-sess-pick");
        renderAll();
        return;
      }

      const modeBtn = e.target.closest("[data-cli-mode]");
      if (modeBtn) {
        execMode = modeBtn.getAttribute("data-cli-mode");
        root.querySelectorAll("[data-cli-mode]").forEach((b) => b.classList.toggle("active", b === modeBtn));
        document.getElementById("rrCliSingleDock").classList.toggle("hidden", execMode !== "single");
        document.getElementById("rrCliPipeDock").classList.toggle("hidden", execMode !== "pipeline");
        document.getElementById("rrCliBenchDock").classList.toggle("hidden", execMode !== "bench");
        renderHeaderAndKpis();
        return;
      }

      const fmtBtn = e.target.closest("[data-cli-fmt]");
      if (fmtBtn) {
        viewFormat = fmtBtn.getAttribute("data-cli-fmt");
        root.querySelectorAll("[data-cli-fmt]").forEach((b) => b.classList.toggle("active", b === fmtBtn));
        renderStream();
        return;
      }

      const sideBtn = e.target.closest("[data-cli-side]");
      if (sideBtn) {
        sideTab = sideBtn.getAttribute("data-cli-side");
        root.querySelectorAll("[data-cli-side]").forEach((b) => b.classList.toggle("active", b === sideBtn));
        renderSidePanel();
        return;
      }

      const qRun = e.target.closest("[data-q-run]");
      if (qRun) return executeSingleCommand(qRun.getAttribute("data-q-run"));

      const docPick = e.target.closest("[data-doc-pick]");
      if (docPick) {
        const cmd = docPick.getAttribute("data-doc-pick");
        const inp = document.getElementById("rrCliMainIn");
        if (inp) {
          execMode = "single";
          root.querySelectorAll("[data-cli-mode]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-cli-mode") === "single"));
          document.getElementById("rrCliSingleDock").classList.remove("hidden");
          document.getElementById("rrCliPipeDock").classList.add("hidden");
          document.getElementById("rrCliBenchDock").classList.add("hidden");
          inp.value = cmd + " ";
          inp.focus();
          updateSyntaxHint(inp.value);
        }
        return;
      }

      const acRow = e.target.closest("[data-ac-idx]");
      if (acRow) {
        const item = acMatches[Number(acRow.getAttribute("data-ac-idx"))];
        const inp = document.getElementById("rrCliMainIn");
        if (item && inp) {
          inp.value = item.cmd + " ";
          inp.focus();
          document.getElementById("rrCliAcPop").classList.add("hidden");
          updateSyntaxHint(inp.value);
        }
        return;
      }

      // Entry Actions
      const sess = getActiveSession();
      const findEn = (idAttr) => sess.entries.find((x) => x.id === Number(idAttr));
      const rr = e.target.closest("[data-en-rerun]");
      if (rr) {
        const en = findEn(rr.getAttribute("data-en-rerun"));
        if (!en) return;
        if (en.kind === "pipeline") return executeBatchScript(en.rawScript, en.atomic);
        return executeSingleCommand(en.command);
      }
      const cp = e.target.closest("[data-en-copy]");
      if (cp) {
        const en = findEn(cp.getAttribute("data-en-copy"));
        if (en && typeof window.copyText === "function") {
          window.copyText(typeof en.result === "object" ? JSON.stringify(en.result, null, 2) : String(en.result ?? ""));
        }
        return;
      }
      const cd = e.target.closest("[data-en-code]");
      if (cd) {
        const en = findEn(cd.getAttribute("data-en-code"));
        if (en) buildCodeExportModal(en.command, en.db);
        return;
      }
      const sv = e.target.closest("[data-en-save]");
      if (sv) {
        const en = findEn(sv.getAttribute("data-en-save"));
        if (!en) return;
        sideTab = "macros";
        root.querySelectorAll("[data-cli-side]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-cli-side") === "macros"));
        renderSidePanel();
        const nm = document.getElementById("rrCliMacName");
        const co = document.getElementById("rrCliMacCode");
        if (nm) nm.value = en.cmdUpper + " Macro";
        if (co) co.value = en.kind === "pipeline" ? (en.rawScript || "") : en.command;
        if (nm) nm.focus();
        return;
      }

      // Macro Actions
      const allMacros = [...savedMacros, ...builtinMacros];
      const mRun = e.target.closest("[data-mac-run]");
      if (mRun) {
        const mac = allMacros.find((x) => x.id === mRun.getAttribute("data-mac-run"));
        if (!mac) return;
        if (mac.mode === "pipeline") return executeBatchScript(mac.code, mac.atomic);
        return executeSingleCommand(mac.code);
      }
      const mLoad = e.target.closest("[data-mac-load]");
      if (mLoad) {
        const mac = allMacros.find((x) => x.id === mLoad.getAttribute("data-mac-load"));
        if (!mac) return;
        if (mac.mode === "pipeline") {
          execMode = "pipeline";
          root.querySelectorAll("[data-cli-mode]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-cli-mode") === "pipeline"));
          document.getElementById("rrCliSingleDock").classList.add("hidden");
          document.getElementById("rrCliPipeDock").classList.remove("hidden");
          document.getElementById("rrCliBenchDock").classList.add("hidden");
          document.getElementById("rrCliPipeTa").value = mac.code;
          document.getElementById("rrCliAtomicChk").checked = Boolean(mac.atomic);
        } else {
          execMode = "single";
          root.querySelectorAll("[data-cli-mode]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-cli-mode") === "single"));
          document.getElementById("rrCliSingleDock").classList.remove("hidden");
          document.getElementById("rrCliPipeDock").classList.add("hidden");
          document.getElementById("rrCliBenchDock").classList.add("hidden");
          const inp = document.getElementById("rrCliMainIn");
          inp.value = mac.code;
          inp.focus();
          updateSyntaxHint(mac.code);
        }
        return;
      }
      const mDel = e.target.closest("[data-mac-del]");
      if (mDel) {
        try {
          await window.api("/api/cli/snippets/" + encodeURIComponent(mDel.getAttribute("data-mac-del")), { method: "DELETE" });
          window.toast("Macro deleted", { type: "info" });
          loadBackendData();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      if (e.target && e.target.id === "rrCliMacSaveBtn") {
        const name = (document.getElementById("rrCliMacName").value || "").trim();
        const code = (document.getElementById("rrCliMacCode").value || "").trim();
        if (!name || !code) return window.toast("Enter macro name and command", { type: "warning" });
        const isMulti = code.includes("\n");
        try {
          await window.api("/api/cli/snippets", {
            method: "POST",
            body: { name, code, mode: isMulti ? "pipeline" : "single", atomic: false, db: sess.db }
          });
          window.toast("Saved macro to MongoDB Cloud!", { type: "success" });
          loadBackendData();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      }
    });

    root.addEventListener("input", (e) => {
      if (e.target && e.target.id === "rrCliDocsSearch") {
        const q = e.target.value.trim().toLowerCase();
        const filt = catalog.filter((c) => (c.cmd + " " + c.group + " " + c.desc).toLowerCase().includes(q));
        const box = document.getElementById("rrCliDocsList");
        if (box) box.innerHTML = renderDocsRows(filt);
      }
    });

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };

    on("rrCliNewTabBtn", "click", () => {
      if (sessions.length >= 6) return window.toast("Maximum 6 terminal tabs open", { type: "warning" });
      const n = sessions.length + 1;
      const id = "s" + Date.now();
      sessions.push({ id, label: "Session " + n, db: 0, entries: [], history: [], histPtr: -1, okCnt: 0, errCnt: 0, lastMs: null, lastCmd: "" });
      activeSessionId = id;
      renderAll();
    });

    on("rrCliDbSel", "change", (e) => {
      const sess = getActiveSession();
      sess.db = Number(e.target.value || 0);
      renderTabsBar();
      renderHeaderAndKpis();
    });

    on("rrCliSafeBtn", "click", () => {
      safeReadOnly = !safeReadOnly;
      const btn = document.getElementById("rrCliSafeBtn");
      if (btn) {
        btn.classList.toggle("is-safe", safeReadOnly);
        btn.textContent = safeReadOnly ? "Read-Only Guard: On" : "Read-Only Guard: Off";
      }
      renderHeaderAndKpis();
      const inp = document.getElementById("rrCliMainIn");
      if (inp) updateSyntaxHint(inp.value);
    });

    on("rrCliWatchSel", "change", (e) => {
      watchIntervalSec = Number(e.target.value || 0);
      clearInterval(watchTimer);
      watchTimer = null;
      if (watchIntervalSec > 0) {
        watchTimer = setInterval(() => {
          if (document.hidden) return;
          const tab = document.getElementById("tab-cli");
          const sess = getActiveSession();
          if (tab && !tab.classList.contains("hidden") && sess.lastCmd) {
            executeSingleCommand(sess.lastCmd);
          }
        }, watchIntervalSec * 1000);
        window.toast("Watch enabled (" + watchIntervalSec + "s) â€” re-runs last command automatically.", { type: "info" });
      }
      renderHeaderAndKpis();
    });

    on("rrCliZenBtn", "click", () => {
      const tab = document.getElementById("tab-cli");
      if (!tab) return;
      const isZen = tab.classList.toggle("rr-cli-zen");
      const btn = document.getElementById("rrCliZenBtn");
      if (btn) btn.textContent = isZen ? "Exit Fullscreen" : "Fullscreen";
    });

    on("rrCliExportBtn", "click", () => {
      const sess = getActiveSession();
      const blob = new Blob([JSON.stringify({ session: sess.label, db: sess.db, exportedAt: new Date().toISOString(), entries: sess.entries }, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "redrelay-cli-" + sess.label.toLowerCase().replace(/\s+/g, "-") + "-" + Date.now() + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      window.toast("Exported session transcript!", { type: "success" });
    });

    on("rrCliCopyAllBtn", "click", () => {
      const sess = getActiveSession();
      const txt = sess.entries.map((e) => "db:" + e.db + "> " + e.command + "\n" + (typeof e.result === "object" ? JSON.stringify(e.result, null, 2) : String(e.result ?? ""))).join("\n\n");
      if (typeof window.copyText === "function") window.copyText(txt || "Empty terminal");
    });

    on("rrCliClearTermBtn", "click", () => {
      const sess = getActiveSession();
      sess.entries = [];
      renderStream();
    });

    on("rrCliExecBtn", "click", () => executeSingleCommand());
    on("rrCliRunBatchBtn", "click", () => executeBatchScript());
    on("rrCliRunBenchBtn", "click", () => executeBenchmark());

    on("rrCliSavePipeMacroBtn", "click", () => {
      const code = (document.getElementById("rrCliPipeTa").value || "").trim();
      sideTab = "macros";
      root.querySelectorAll("[data-cli-side]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-cli-side") === "macros"));
      renderSidePanel();
      if (document.getElementById("rrCliMacCode")) document.getElementById("rrCliMacCode").value = code;
      if (document.getElementById("rrCliMacName")) document.getElementById("rrCliMacName").focus();
    });

    on("rrCliPipeTa", "input", (e) => {
      const lines = e.target.value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).length;
      const el = document.getElementById("rrCliPipeLineCnt");
      if (el) el.textContent = lines + " / 100 lines";
    });

    on("rrCliMainIn", "input", (e) => {
      updateSyntaxHint(e.target.value);
      renderAutocomplete(e.target.value);
    });

    on("rrCliMainIn", "keydown", (e) => {
      const sess = getActiveSession();
      const pop = document.getElementById("rrCliAcPop");
      const popOpen = pop && !pop.classList.contains("hidden") && acMatches.length > 0;

      if (e.ctrlKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        sess.entries = [];
        return renderStream();
      }
      if (e.key === "Tab" && popOpen) {
        e.preventDefault();
        const pick = acMatches[Math.max(0, acIdx)];
        if (pick) {
          e.target.value = pick.cmd + " ";
          pop.classList.add("hidden");
          updateSyntaxHint(e.target.value);
        }
        return;
      }
      if (e.key === "Escape" && popOpen) {
        pop.classList.add("hidden");
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        return executeSingleCommand();
      }
      if (e.key === "ArrowUp") {
        if (popOpen) {
          e.preventDefault();
          acIdx = (acIdx - 1 + acMatches.length) % acMatches.length;
          pop.querySelectorAll(".rr-cli-ac-row").forEach((r, i) => r.classList.toggle("is-hi", i === acIdx));
        } else if (sess.history.length) {
          e.preventDefault();
          sess.histPtr = Math.min(sess.histPtr + 1, sess.history.length - 1);
          e.target.value = sess.history[sess.histPtr];
          updateSyntaxHint(e.target.value);
        }
      } else if (e.key === "ArrowDown") {
        if (popOpen) {
          e.preventDefault();
          acIdx = (acIdx + 1) % acMatches.length;
          pop.querySelectorAll(".rr-cli-ac-row").forEach((r, i) => r.classList.toggle("is-hi", i === acIdx));
        } else {
          e.preventDefault();
          sess.histPtr = Math.max(sess.histPtr - 1, -1);
          e.target.value = sess.histPtr >= 0 ? sess.history[sess.histPtr] : "";
          updateSyntaxHint(e.target.value);
        }
      }
    });
  }

  window.loadCliStudioTab = async function v46LoadCliStudio() {
    await loadBackendData();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "cli") {
      window.loadCliStudioTab();
    }
  }, 80);
})();


