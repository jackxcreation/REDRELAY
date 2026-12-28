const $ = (id) => document.getElementById(id);

const state = {
  user: null,
  nodes: [],
  activeNodeId: null,
  tokens: [],
  tab: "overview",
  dbFilter: "configured",
  keyTypeFilter: "all",
  browserCursor: "0",
  browserKeys: [],
  selectedKeys: new Set(),
  currentInspKey: null,
  cliMode: "single",
  cliHistory: [],
  cliHistIdx: -1,
  logCat: "ALL",
  logLines: [],
  sseEnabled: true,
  sseObj: null,
  chartHistory: {},
  connSnips: {},
  keyActionMode: "rename",
  confirmCallback: null,
  confirmRequiredWord: null,
  pendingPairCode: (() => { const u = new URLSearchParams(location.search).get("code"); if (u) { try { sessionStorage.setItem("rr_pair_code", u); } catch {} return u; } try { return sessionStorage.getItem("rr_pair_code"); } catch { return null; } })()
};
window.state = state;

const REDIS_CMDS = [
  ["GET", "key"], ["SET", "key value [EX sec]"], ["DEL", "key [key ...]"], ["UNLINK", "key"],
  ["EXISTS", "key"], ["EXPIRE", "key seconds"], ["TTL", "key"], ["PERSIST", "key"], ["TYPE", "key"],
  ["INCR", "key"], ["INCRBY", "key amount"], ["DECR", "key"], ["MGET", "k1 k2"], ["MSET", "k1 v1 k2 v2"],
  ["HSET", "key field value"], ["HGET", "key field"], ["HGETALL", "key"], ["HDEL", "key field"], ["HLEN", "key"],
  ["LPUSH", "key val"], ["RPUSH", "key val"], ["LPOP", "key"], ["RPOP", "key"], ["LRANGE", "key 0 -1"], ["LLEN", "key"],
  ["SADD", "key member"], ["SMEMBERS", "key"], ["SREM", "key member"], ["SCARD", "key"],
  ["ZADD", "key score member"], ["ZRANGE", "key 0 -1 WITHSCORES"], ["ZREM", "key member"], ["ZCARD", "key"],
  ["SCAN", "0 MATCH * COUNT 50"], ["DBSIZE", ""], ["PING", ""], ["INFO", "[memory|stats|keyspace]"],
  ["MEMORY", "USAGE key"], ["SLOWLOG", "GET 10"], ["RENAME", "oldkey newkey"], ["TIME", ""]
];

const TITLES = {
  overview: "Overview & Live Monitor",
  perf: "Latency & Performance Center",
  apps: "Connected Applications (SDK / WS)",
  alerts: "Alert Center & Thresholds",
  backups: "Backup & Restore Center (Local Device)",
  devices: "Fleet & Hardware Telemetry",
  github: "GitHub Workflows & Live Data",
  render: "Render Cloud Command Center",
  dbs: "Databases (0–31) & Scoped jrt_ Tokens",
  browser: "Data Browser & Visual Key Editor",
  cli: "Interactive Web CLI & Batch",
  logs: "Live Audit Stream (SSE)",
  settings: "Settings, Privacy & Security",
  guide: "Setup & Architecture Guides",
  profile: "Operator Profile & Connected Accounts",
  support: "Contact, Support & Inbox",
  admin: "Founder Admin Vault"
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

function renderNodePlatformBadge(n) {
  if (!n) return "";
  const dm = (n.deviceMeta && typeof n.deviceMeta === "object") ? n.deviceMeta : {};
  const prof = (n.profile && typeof n.profile === "object") ? n.profile : {};
  const rt = String(n.runtimeType || "").toLowerCase();
  const isApk = rt === "android_app" || n.clientOrigin === "android_app" || prof.appPackage === "com.redrelay.android" || prof.clientSource === "android_app";
  if (isApk) {
    const ver = n.appVersion || dm.appVersion || n.agentVersion || "3.4.0";
    const model = dm.deviceModel || prof.deviceName || "Android";
    const ram = dm.ramGb ? (dm.ramGb + " GB RAM") : "";
    const tier = dm.capabilityTier ? String(dm.capabilityTier).toUpperCase() : "";
    const tip = [model, ram, tier, dm.androidApi ? ("API " + dm.androidApi) : ""].filter(Boolean).join(" · ");
    const outDot = n.outdatedApk ? ' <span title="Update available" style="color:var(--amber);">●</span>' : "";
    return '<span class="badge b-green" title="' + esc(tip) + '">APK v' + esc(ver) + outDot + "</span>";
  }
  if (rt === "render" || n.clientOrigin === "render_cloud") return '<span class="badge b-cyan">RENDER</span>';
  if (rt === "github" || n.clientOrigin === "github_runner") return '<span class="badge b-purple">GITHUB</span>';
  if (rt === "docker") return '<span class="badge b-cyan">DOCKER</span>';
  if (rt === "termux" || n.clientOrigin === "termux_cli") return '<span class="badge b-cyan">TERMUX</span>';
  if (rt === "pc" || prof.platformType === "pc" || n.clientOrigin === "pc_cli") return '<span class="badge b-cyan">CLI</span>';
  return '<span class="badge b-cyan">' + esc(String(rt || "CLI").toUpperCase()) + "</span>";
}
window.renderNodePlatformBadge = renderNodePlatformBadge;

function fmtBytes(b) {
  const n = Number(b || 0);
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  if (n < 1073741824) return (n / 1048576).toFixed(2) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}

function fmtUptime(sec) {
  const s = Number(sec || 0);
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h < 24 ? (h + "h " + m + "m") : (Math.floor(h / 24) + "d " + (h % 24) + "h");
}

function toast(msg, isErr) {
  const stack = $("toastStack");
  if (!stack) return;
  while (stack.children.length >= 3) {
    if (stack.firstElementChild) stack.firstElementChild.remove();
  }
  const div = document.createElement("div");
  div.className = "toast" + (isErr ? " err" : "");
  div.textContent = msg;
  stack.appendChild(div);
  setTimeout(() => div.remove(), isErr ? 5500 : 3500);
}

async function copyText(txt) {
  const str = String(txt ?? "");
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      toast("Copied to clipboard!");
      return;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    toast(ok ? "Copied to clipboard!" : "Copy failed — select manually", !ok);
  } catch {
    toast("Copy failed — select manually", true);
  }
}

const RR_MODAL_LAZY_BUNDLES = { linkGuideModal: "guide", newTokenModal: "dbs", newDbModal: "dbs" };
function openModal(id) {
  $(id).classList.remove("hidden");
  const lazyKey = RR_MODAL_LAZY_BUNDLES[id];
  if (lazyKey && typeof window.ensureRedRelayTabAssets === "function") {
    window.ensureRedRelayTabAssets(lazyKey).catch(() => {});
  }
}
function closeModal(id) { $(id).classList.add("hidden"); }

function revealTokenOnce(tokenStr, connectionUri, envLine) {
  const n = getActiveNode();
  const host = (n && n.httpBase) ? n.httpBase.replace(/^https?:\/\//i, "") : location.host;
  const fallbackUri = "redrelay://" + encodeURIComponent(String(tokenStr || "")) + "@" + host + "/0" + (n ? ("?node=" + encodeURIComponent(n.nodeId)) : "");
  const uri = connectionUri || fallbackUri;
  $("revealUriBox").textContent = uri;
  $("revealEnvBox").textContent = envLine || ("REDRELAY_URI=" + uri);
  $("revealTokenBox").textContent = tokenStr || "";
  openModal("revealTokenModal");
}

function askConfirm(opts) {
  $("cfmTitle").textContent = opts.title || "Confirm Action";
  $("cfmMsg").textContent = opts.message || "Are you sure?";
  $("cfmOkBtn").textContent = opts.btnText || "Confirm";
  state.confirmRequiredWord = opts.requireWord || null;
  state.confirmCallback = opts.onConfirm;
  if (opts.requireWord) {
    $("cfmInputWrap").classList.remove("hidden");
    $("cfmInputLabel").textContent = 'Type "' + opts.requireWord + '" to proceed';
    $("cfmInput").value = "";
    $("cfmInput").placeholder = opts.requireWord;
  } else {
    $("cfmInputWrap").classList.add("hidden");
  }
  openModal("confirmModal");
  if (opts.requireWord) setTimeout(() => $("cfmInput").focus(), 50);
}

$("cfmOkBtn").addEventListener("click", async () => {
  if (state.confirmRequiredWord && $("cfmInput").value.trim() !== state.confirmRequiredWord) {
    return toast('Please type "' + state.confirmRequiredWord + '" exactly', true);
  }
  const cb = state.confirmCallback;
  closeModal("confirmModal");
  if (cb) await cb();
});

async function api(url, opts) {
  const o = opts || {};
  const headers = Object.assign({ "X-Requested-With": "RedRelayUI" }, o.headers || {});
  const fetchOpts = Object.assign({ cache: "no-store" }, o, { headers, credentials: "same-origin" });
  if (o.body && typeof o.body === "object") {
    headers["Content-Type"] = "application/json";
    fetchOpts.body = JSON.stringify(o.body);
  }
  const res = await fetch(url, fetchOpts);
  const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
  if (res.status === 401 && !url.includes("/api/auth/")) {
    showAuth();
    throw new Error("Session expired — please sign in again.");
  }
  if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function getActiveNode() {
  return state.nodes.find((n) => n.nodeId === state.activeNodeId) || null;
}

function populateDbSelects(dbMeta) {
  const meta = dbMeta || {};
  const opts = Array.from({ length: 32 }, (_, i) => {
    const label = meta[String(i)] ? ("DB " + i + " — " + meta[String(i)].name) : ("DB " + i);
    return '<option value="' + i + '">' + esc(label) + "</option>";
  }).join("");
  ["browserDb", "cliDb", "ndIndex", "benchDb", "kamToDb", "ghDataDbSel"].forEach((id) => {
    if ($(id)) {
      const prev = $(id).value;
      $(id).innerHTML = opts;
      if (prev) $(id).value = prev;
    }
  });
}

// ==============================================================================
// AUTH & CHROME PAIRING FLOW
// ==============================================================================
function showAuth() {
  stopSse();
  const cur = location.pathname + location.search;
  const qs = cur && cur !== "/" && cur !== "/console" ? ("?next=" + encodeURIComponent(cur)) : "";
  location.assign("/login" + qs);
  return;
  $("consoleView").classList.add("hidden");
  $("pairView").classList.add("hidden");
  $("authView").classList.remove("hidden");
  $("authMsg").innerHTML = "";
  if (state.pendingPairCode) $("pairNotice").classList.remove("hidden");
}

$("authModeLoginBtn").addEventListener("click", () => {
  $("authModeLoginBtn").className = "btn btn-sm";
  $("authModeSignupBtn").className = "btn btn-ghost btn-sm";
  $("loginForm").classList.remove("hidden");
  $("signupForm").classList.add("hidden");
  $("authTitle").textContent = "RedRelay Cloud Console";
});

$("authModeSignupBtn").addEventListener("click", () => {
  $("authModeSignupBtn").className = "btn btn-sm";
  $("authModeLoginBtn").className = "btn btn-ghost btn-sm";
  $("signupForm").classList.remove("hidden");
  $("loginForm").classList.add("hidden");
  $("authTitle").textContent = "Create RedRelay Account";
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("authMsg").innerHTML = "";
  $("loginSubmitBtn").disabled = true;
  try {
    const res = await api("/api/auth/login", {
      method: "POST",
      body: { identifier: $("loginId").value.trim(), password: $("loginPass").value }
    });
    state.user = res.user;
    routeAfterAuth();
  } catch (err) {
    $("authMsg").innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
  } finally {
    $("loginSubmitBtn").disabled = false;
  }
});

$("signupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("authMsg").innerHTML = "";
  $("suSubmitBtn").disabled = true;
  try {
    const res = await api("/api/auth/signup", {
      method: "POST",
      body: { username: $("suUser").value.trim(), email: $("suEmail").value.trim(), password: $("suPass").value }
    });
    state.user = res.user;
    routeAfterAuth();
  } catch (err) {
    $("authMsg").innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
  } finally {
    $("suSubmitBtn").disabled = false;
  }
});

$("logoutBtn").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  state.user = null;
  location.assign("/login");
});

function clearPendingPairCode() {
  state.pendingPairCode = null;
  try { sessionStorage.removeItem("rr_pair_code"); } catch {}
  try { history.replaceState({}, "", "/console"); } catch {}
}

async function showPairPopup(code) {
  $("pairView").classList.remove("hidden");
  $("pairCodeBadge").textContent = code;
  $("pairMsg").innerHTML = "";
  $("pairApproveBtn").disabled = false;
  $("pairApproveBtn").textContent = "✅ Add & Connect";
  $("pairSpecsBox").innerHTML = '<div class="muted" style="font-size:13px;">Loading device details from Termux...</div>';

  try {
    const d = await api("/api/pair/details/" + encodeURIComponent(code));
    const p = d.profile || {};
    const hw = d.initialTelemetry || {};
    $("pairNodeName").value = d.deviceName || p.deviceName || "Android Node";
    $("pairSpecsBox").innerHTML =
      '<div class="spec-row"><span class="muted">Device Model</span><strong>' + esc(d.deviceName || p.deviceName || "Android") + "</strong></div>" +
      '<div class="spec-row"><span class="muted">Brand / Model</span><strong class="mono">' + esc((p.brand || "?") + " · " + (p.model || "?")) + "</strong></div>" +
      '<div class="spec-row"><span class="muted">OS / Processor</span><strong class="mono">' + esc(p.platformType === "pc" ? ("💻 " + (p.osLabel || "PC") + " · " + (p.soc || "?")) : ("📱 Android " + (p.androidVersion || "?") + " · " + (p.soc || "?"))) + "</strong></div>" +
      '<div class="spec-row"><span class="muted">RAM / CPU</span><strong class="mono">' + esc(p.totalRamMb || "?") + " MB · " + esc(p.cpuCores || "?") + " cores</strong></div>" +
      '<div class="spec-row"><span class="muted">Battery</span><strong class="mono">' + (hw.battery && hw.battery.percentage !== null ? hw.battery.percentage + "%" + (hw.battery.charging ? " ⚡" : "") : "N/A") + "</strong></div>" +
      '<div class="spec-row"><span class="muted">Network</span><strong class="mono">' + esc((hw.network && hw.network.operator) || "?") + " (" + esc((hw.network && hw.network.transport) || "?") + ")</strong></div>";

    $("pairApproveBtn").onclick = async () => {
      $("pairApproveBtn").disabled = true;
      $("pairApproveBtn").textContent = "⏳ Connecting...";
      try {
        const res = await api("/api/pair/approve", {
          method: "POST",
          body: { pairCode: code, nodeName: $("pairNodeName").value.trim(), redisPassword: $("pairRedisPass").value.trim() }
        });
        clearPendingPairCode();
        $("pairMsg").innerHTML = '<div class="alert alert-ok">✅ Saved to database! Waiting for Termux to auto-connect live WSS uplink...</div>';

        // Wait up to 15s for Termux to pick up credentials & establish WSS uplink
        let isLive = false;
        for (let i = 0; i < 10; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          await loadNodes(res.nodeId);
          const linked = state.nodes.find((x) => x.nodeId === res.nodeId);
          if (linked && linked.online) { isLive = true; break; }
        }
        $("pairView").classList.add("hidden");
        selectActiveNode(res.nodeId);
        switchTab("overview");
        toast(isLive ? ("🎉 " + res.nodeName + " connected & LIVE!") : ("✅ " + res.nodeName + " approved — connecting in background!"));
      } catch (err) {
        $("pairMsg").innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
        $("pairApproveBtn").disabled = false;
        $("pairApproveBtn").textContent = "✅ Add & Connect";
      }
    };

    $("pairLaterBtn").onclick = async () => {
      await api("/api/pair/defer", { method: "POST", body: { pairCode: code } }).catch(() => {});
      clearPendingPairCode();
      $("pairView").classList.add("hidden");
      toast("Pairing deferred — run 'redrelay link' on Termux anytime.");
    };

    $("pairRejectBtn").onclick = async () => {
      await api("/api/pair/reject", { method: "POST", body: { pairCode: code } }).catch(() => {});
      clearPendingPairCode();
      $("pairView").classList.add("hidden");
      toast("Device pairing request rejected.");
    };
  } catch (err) {
    $("pairMsg").innerHTML = '<div class="alert alert-err">' + esc(err.message) + "</div>";
    $("pairApproveBtn").disabled = true;
    $("pairLaterBtn").onclick = () => { clearPendingPairCode(); $("pairView").classList.add("hidden"); };
    $("pairRejectBtn").onclick = () => { clearPendingPairCode(); $("pairView").classList.add("hidden"); };
  }
}

async function routeAfterAuth() {
  await showConsole();
  if (state.pendingPairCode) {
    showPairPopup(state.pendingPairCode);
  }
}

async function showConsole(selectNodeId) {
  $("authView").classList.add("hidden");
  $("pairView").classList.add("hidden");
  $("consoleView").classList.remove("hidden");
  $("sideUser").textContent = state.user ? state.user.username : "admin";
  if ($("navAdminBtn")) {
    $("navAdminBtn").classList.toggle("hidden", !(state.user && state.user.isFounderEligible));
  }
  const qpBoot = new URLSearchParams(window.location.search || "");
  if (qpBoot.get("supabase_oauth") || window.location.hash === "#backups") {
    state.tab = "backups";
  }
  await loadNodes(selectNodeId);
  switchTab(state.tab);
}

// ==============================================================================
// MULTI-DEVICE LOADER & LIVE SSE STREAM
// ==============================================================================
function pushChartSample(nodeId, redisObj) {
  if (!nodeId || !redisObj) return;
  if (!state.chartHistory[nodeId]) state.chartHistory[nodeId] = [];
  const arr = state.chartHistory[nodeId];
  arr.push({
    ops: Number(redisObj.opsPerSec || 0),
    memMb: Number((Number(redisObj.usedMemoryBytes || 0) / 1048576).toFixed(2))
  });
  if (arr.length > 45) arr.shift();
}

async function loadNodes(preferredId) {
  try {
    const r = await api("/api/nodes");
    state.nodes = r.nodes || [];
    if ($("hubReadyPill")) {
      $("hubReadyPill").textContent = r.hubReady ? ("DB: READY v" + (r.hubVersion || "2.2")) : "DB: DEGRADED";
      $("hubReadyPill").style.color = r.hubReady ? "var(--green)" : "var(--red)";
    }
    $("sideNodeCount").textContent = state.nodes.length + (state.nodes.length === 1 ? " node" : " nodes");
    const sel = $("nodeSelect");

    if (!state.nodes.length) {
      sel.innerHTML = '<option value="">No phones linked</option>';
      $("emptyBanner").classList.toggle("hidden", state.tab === "overview" || state.tab === "guide" || state.tab === "github" || state.tab === "settings" || state.tab === "render" || state.tab === "logs" || state.tab === "profile" || state.tab === "support" || state.tab === "admin" || state.tab === "backups");
      state.activeNodeId = null;
      populateDbSelects({});
      renderTopbarAndViews();
      return;
    }

    $("emptyBanner").classList.add("hidden");
    sel.innerHTML = state.nodes.map((n) =>
      '<option value="' + esc(n.nodeId) + '">' + (n.online ? "● " : "○ ") + esc(n.nodeName) + "</option>"
    ).join("");

    state.activeNodeId = preferredId || (state.nodes.some((n) => n.nodeId === state.activeNodeId) ? state.activeNodeId : state.nodes[0].nodeId);
    sel.value = state.activeNodeId;

    for (const n of state.nodes) {
      if (n.redis) pushChartSample(n.nodeId, n.redis);
    }

    const active = getActiveNode();
    populateDbSelects(active ? active.dbMeta : {});
    renderTopbarAndViews();
    startSse();
  } catch (err) {
    toast(err.message, true);
  }
}

function selectActiveNode(nodeId) {
  if (!nodeId || nodeId === state.activeNodeId) return;
  state.activeNodeId = nodeId;
  $("nodeSelect").value = nodeId;
  state.logLines = [];
  state.browserKeys = [];
  state.currentInspKey = null;
  const active = getActiveNode();
  populateDbSelects(active ? active.dbMeta : {});
  renderTopbarAndViews();
  startSse();
  loadTab(state.tab);
  toast("Switched to " + (active ? active.nodeName : nodeId));
}

$("nodeSelect").addEventListener("change", () => selectActiveNode($("nodeSelect").value));

function startSse() {
  stopSse();
  if (!state.activeNodeId || !state.sseEnabled) return;
  try {
    const es = new EventSource("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/stream");
    es.addEventListener("telemetry", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const node = state.nodes.find((x) => x.nodeId === d.nodeId);
        if (node) {
          node.online = true;
          if (d.hardware) node.telemetry = d.hardware;
          if (d.redis) {
            node.redis = d.redis;
            pushChartSample(d.nodeId, d.redis);
          }
          if (d.nodeId === state.activeNodeId) renderTopbarAndViews();
          if (typeof window.onRedRelayLiveSync === "function") window.onRedRelayLiveSync("telemetry", d);
          if (state.tab === "devices") renderDevicesGrid();
        }
      } catch {}
    });
    es.addEventListener("node_status", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const node = state.nodes.find((x) => x.nodeId === d.nodeId);
        if (node) {
          node.online = d.status === "online";
          const opt = $("nodeSelect").querySelector('option[value="' + d.nodeId + '"]');
          if (opt) opt.textContent = (node.online ? "● " : "○ ") + node.nodeName;
          if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
          if (d.nodeId === state.activeNodeId) renderTopbarAndViews();
          if (typeof window.onRedRelayLiveSync === "function") window.onRedRelayLiveSync("node_status", d);
          if (state.tab === "devices") renderDevicesGrid();
          else if (state.tab === "overview") refreshOverviewLive();
          else if (state.tab === "perf") loadPerfCenter();
        }
      } catch {}
    });
    es.addEventListener("cloud_ping", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const node = state.nodes.find((x) => x.nodeId === d.nodeId);
        if (node) {
          node.cloudMeta = Object.assign({}, node.cloudMeta || {}, {
            lastPingAt: d.lastPingAt, lastPingMs: d.latencyMs, lastPingOk: d.ok, pingCount: d.pingCount,
            livePing: { active: true, keepAliveUrl: d.keepAliveUrl, lastPingAt: d.lastPingAt, lastPingMs: d.latencyMs, lastPingOk: d.ok, pingCount: d.pingCount, nextPingAt: d.nextPingAt, lastError: d.error }
          });
          if (d.nodeId === state.activeNodeId) renderTopbarAndViews();
        }
        if (typeof window.onRenderCloudPingEvent === "function") window.onRenderCloudPingEvent(d);
      } catch {}
    });
    es.addEventListener("alert", (ev) => {
      try {
        const a = JSON.parse(ev.data);
        if (a && a.title) {
          toast(a.message || a.title, a.severity === "critical"
            ? { type: "critical", title: a.title, duration: 5500, action: { label: "Open Alerts", onClick: () => switchTab("alerts") } }
            : { type: "warning", title: a.title, duration: 5500 });
          if (typeof window.onOverviewLiveAlert === "function") window.onOverviewLiveAlert(a);
        }
      } catch {}
    });
    es.addEventListener("failover_event", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        const okModes = ["failback", "failback_ready", "failback_soak_progress", "seamless_switch_complete", "github_workflow_live", "blue_green_complete", "github_backup_live"];
        const isOk = okModes.includes(d.mode);
        const msg = d.message || (d.mode === "failback_ready" ? "Primary back online! " : d.mode === "failback" ? "Safe Failback OK! " : "Failover Active -> " + (d.targetNodeName || "") + " (" + (d.keysRestored || 0) + " keys)");
        toast(msg, !isOk);
        const nextNodeId = (d.mode === "seamless_switch_complete" && d.targetNodeId) ? d.targetNodeId : state.activeNodeId;
        loadNodes(nextNodeId);
      } catch {}
    });
    es.addEventListener("audit", (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.nodeId === state.activeNodeId && d.line) {
          state.logLines.unshift(d.line);
          if (state.logLines.length > 350) state.logLines.pop();
          if (state.tab === "logs") renderLogs();
          if (typeof window.onRedRelayAuditLine === "function") window.onRedRelayAuditLine(d.line, d.nodeId);
        }
      } catch {}
    });
    es.addEventListener("support_reply", (ev) => {
      try { if (typeof window.onSupportSseEvent === "function") window.onSupportSseEvent("support_reply", JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener("support_new", (ev) => {
      try { if (typeof window.onSupportSseEvent === "function") window.onSupportSseEvent("support_new", JSON.parse(ev.data)); } catch {}
    });
    state.sseObj = es;
  } catch {}
}

function stopSse() {
  if (state.sseObj) { state.sseObj.close(); state.sseObj = null; }
}

async function adminOp(op, payload) {
  if (!state.activeNodeId) throw new Error("No active phone node selected");
  const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/admin", {
    method: "POST",
    body: { op, payload: payload || {} }
  });
  return r.data;
}

// ==============================================================================
// NAVIGATION, TOPBAR & COMMAND PALETTE
// ==============================================================================
const NAV_GROUPS = {
  overview: [
    { tab: "overview", label: "Overview & Health" },
    { tab: "perf", label: "Performance & Latency" }
  ],
  data: [
    { tab: "browser", label: "Data Browser" },
    { tab: "cli", label: "Web CLI & Batch" }
  ],
  connect: [
    { tab: "dbs", label: "URIs & Databases (0–31)" },
    { tab: "apps", label: "Connected Apps" }
  ],
  reliability: [
    { tab: "alerts", label: "Alert Center" },
    { tab: "backups", label: "Backup & Restore" },
    { tab: "logs", label: "Audit Logs & Errors" }
  ],
  devices: [],
  settings: []
};

function findGroupForTab(tab) {
  if (tab === "overview" || tab === "perf") return "overview";
  if (tab === "browser" || tab === "cli") return "data";
  if (tab === "dbs" || tab === "apps") return "connect";
  if (tab === "alerts" || tab === "backups" || tab === "logs") return "reliability";
  if (tab === "devices") return "devices";
  if (tab === "admin") return "admin";
  return "settings";
}

function renderGroupSubnav(activeTab) {
  const grp = findGroupForTab(activeTab);
  const items = NAV_GROUPS[grp] || [];
  const bar = $("groupSubnav");
  if (!bar) return;
  if (!items.length) { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  bar.innerHTML = items.map((it) =>
    '<button type="button" role="tab" aria-selected="' + (it.tab === activeTab ? "true" : "false") + '" class="chip ' + (it.tab === activeTab ? "active" : "") + '" data-action="subnav-tab" data-tab="' + it.tab + '">' + it.label + "</button>"
  ).join("");
}

let rrTabSwitchSeq = 0;
function switchTab(tab) {
  const switchSeq = ++rrTabSwitchSeq;
  state.tab = tab;
  const grp = findGroupForTab(tab);
  document.querySelectorAll("#navMenu button").forEach((b) => {
    const isAct = b.dataset.group === grp;
    b.classList.toggle("active", isAct);
    b.setAttribute("aria-selected", isAct ? "true" : "false");
  });
  renderGroupSubnav(tab);
  $("pageTitle").textContent = TITLES[tab] || "Console";
  Object.keys(TITLES).forEach((t) => { if ($("tab-" + t)) $("tab-" + t).classList.toggle("hidden", t !== tab); });
  if ($("emptyBanner")) {
    $("emptyBanner").classList.toggle("hidden", state.nodes.length > 0 || tab === "overview" || tab === "guide" || tab === "github" || tab === "settings" || tab === "render" || tab === "logs" || tab === "profile" || tab === "support" || tab === "admin" || tab === "backups");
  }
  $("sidebar").classList.remove("open");
  if (typeof window.ensureRedRelayTabAssets === "function"
      && typeof window.isRedRelayTabAssetsLoaded === "function"
      && !window.isRedRelayTabAssetsLoaded(tab)) {
    window.ensureRedRelayTabAssets(tab).then(() => {
      if (switchSeq === rrTabSwitchSeq && state.tab === tab) loadTab(tab);
    }).catch(() => {
      if (switchSeq === rrTabSwitchSeq && state.tab === tab) {
        toast("Could not load " + tab + " workspace. Check connection and tap the tab again.", true);
        loadTabNow(tab);
      }
    });
    return;
  }
  loadTab(tab);
}

// Lazy bundles: direct loadTab callers wait for tab assets, then run once.
const rrLoadTabPending = new Set();
function loadTab(tab) {
  const ready = typeof window.isRedRelayTabAssetsLoaded !== "function"
    || window.isRedRelayTabAssetsLoaded(tab);
  if (ready) { loadTabNow(tab); return; }
  renderTopbarAndViews();
  if (rrLoadTabPending.has(tab)) return;
  rrLoadTabPending.add(tab);
  const done = () => { rrLoadTabPending.delete(tab); if (state.tab === tab) loadTabNow(tab); };
  window.ensureRedRelayTabAssets(tab).then(done).catch(done);
}

function loadTabNow(tab) {
  renderTopbarAndViews();
  if (tab === "guide" && window.renderSetupGuidesTab) { window.renderSetupGuidesTab(); return; }
  if (tab === "overview" && !state.activeNodeId) { refreshOverviewLive(); return; }
  if (runZeroNodeTab(tab)) return;
  if (!state.activeNodeId) return;
  if (tab === "overview") refreshOverviewLive();
  else if (tab === "perf") loadPerfCenter();
  else if (tab === "apps") loadAppsCenter();
  else if (tab === "alerts") loadAlertsCenter();
  else if (tab === "backups") loadBackupsCenter();
  else if (tab === "devices") renderDevicesGrid();
  else if (tab === "dbs") loadDbsAndTokens();
  else if (tab === "browser") loadKeys(false);
  else if (tab === "cli" && typeof window.loadCliStudioTab === "function") window.loadCliStudioTab();
  else if (tab === "logs") loadLogs();
  else if (tab === "settings") loadSettings();
}

function runZeroNodeTab(tab) {
  if (tab === "profile" && window.loadProfileHubTab) { window.loadProfileHubTab(); return true; }
  if (tab === "support" && window.loadSupportHubTab) { window.loadSupportHubTab(); return true; }
  if (tab === "github" && window.loadGithubWorkflowsTab) { window.loadGithubWorkflowsTab(); return true; }
  if (tab === "render" && window.loadRenderCloudTab) { window.loadRenderCloudTab(); return true; }
  if (tab === "admin" && window.loadAdminVaultTab) { window.loadAdminVaultTab(); return true; }
  if (tab === "logs") { loadLogs(); return true; }
  if (tab === "settings" && !state.activeNodeId) { loadSettings(); return true; }
  if (tab === "devices" && !state.activeNodeId) { renderDevicesGrid(); return true; }
  if (tab === "dbs" && !state.activeNodeId) { loadDbsAndTokens(); return true; }
  if (tab === "backups" && !state.activeNodeId) { loadBackupsCenter(); return true; }
  return false;
}

document.querySelectorAll("#navMenu button").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

$("mobileMenuBtn").addEventListener("click", () => $("sidebar").classList.toggle("open"));
$("mainArea").addEventListener("click", (e) => {
  if (!e.target.closest("#mobileMenuBtn")) $("sidebar").classList.remove("open");
});

$("openLinkGuideBtn").addEventListener("click", () => openModal("linkGuideModal"));
$("openLinkGuideBtn2").addEventListener("click", () => openModal("linkGuideModal"));
$("refreshBtn").addEventListener("click", async () => { await loadNodes(state.activeNodeId); loadTab(state.tab); toast("Refreshed!"); });

async function syncTelemetryNow() {
  try {
    const snap = await adminOp("telemetry_now", { forceGps: true });
    const n = getActiveNode();
    if (n && snap) {
      n.online = true;
      if (snap.hardware) n.telemetry = snap.hardware;
      if (snap.redis) { n.redis = snap.redis; pushChartSample(n.nodeId, snap.redis); }
      renderTopbarAndViews();
    }
    toast("Live telemetry & GPS synced!");
  } catch (e) { toast(e.message, true); }
}
$("syncTelBtn").addEventListener("click", syncTelemetryNow);
$("syncGpsBtn2").addEventListener("click", syncTelemetryNow);

$("backupBtn").addEventListener("click", async () => {
  try { const r = await adminOp("bgsave"); toast(r.message || "RDB snapshot saved!"); }
  catch (e) { toast(e.message, true); }
});

// Command Palette (Ctrl+K)
const CMDK_ITEMS = [
  { label: "⚡ Go to Overview & Live Monitor", run: () => switchTab("overview") },
  { label: "📱 Go to Linked Devices & Hardware Telemetry", run: () => switchTab("devices") },
  { label: "🗄️ Go to Databases (0–31) & jrt_ Tokens", run: () => switchTab("dbs") },
  { label: "🔍 Go to Data Browser", run: () => switchTab("browser") },
  { label: "💻 Go to Web CLI & Pipeline", run: () => switchTab("cli") },
  { label: "📜 Go to Live Audit Stream", run: () => switchTab("logs") },
  { label: "⚙️ Go to Settings & REDIS_PASSWORD", run: () => switchTab("settings") },
  { label: "📱 Link a New Android Phone", run: () => openModal("linkGuideModal") },
  { label: "➕ Configure Database Name", run: () => { switchTab("dbs"); openDbModal(); } },
  { label: "🔑 Create / Import jrt_ Token", run: () => { switchTab("dbs"); openModal("newTokenModal"); } },
  { label: "➕ Add New Key in Data Browser", run: () => { switchTab("browser"); openModal("newKeyModal"); } },
  { label: "📍 Sync Live Phone Telemetry & GPS", run: () => syncTelemetryNow() },
  { label: "💾 Save Redis RDB Snapshot Now", run: () => $("backupBtn").click() },
  { label: "▶ Run Instant Latency Benchmark", run: () => { switchTab("overview"); $("runBenchBtn").click(); } }
];

function renderCmdk(filter) {
  const f = (filter || "").toLowerCase();
  const list = CMDK_ITEMS.filter((i) => i.label.toLowerCase().includes(f));
  $("cmdkList").innerHTML = list.map((it) =>
    '<div class="cmdk-item" data-action="cmdk-run" data-idx="' + CMDK_ITEMS.indexOf(it) + '">' + esc(it.label) + '<span class="kbd">↵</span></div>'
  ).join("") || '<div class="muted" style="padding:12px;">No matching actions</div>';
}

function openCmdk() {
  $("cmdkInput").value = "";
  renderCmdk("");
  openModal("cmdkModal");
  setTimeout(() => $("cmdkInput").focus(), 40);
}
$("openCmdkBtn").addEventListener("click", openCmdk);
$("cmdkInput").addEventListener("input", (e) => renderCmdk(e.target.value));
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openCmdk(); }
  if (e.key === "Escape") {
    document.querySelectorAll(".modal-bg:not(.hidden)").forEach((m) => m.classList.add("hidden"));
  }
});

// ==============================================================================
// TAB 1 & TAB 2: RENDER OVERVIEW + DUAL CHARTS + DEEP PHONE TELEMETRY
// ==============================================================================
function drawLineChart(canvasId, series, color, fillRgba, unit) {
  const c = $(canvasId);
  if (!c || c.clientWidth === 0) return;
  const ctx = c.getContext("2d");
  const w = c.width = Math.max(300, c.clientWidth * 2);
  const h = c.height = 320;
  ctx.clearRect(0, 0, w, h);

  const vals = series.length >= 2 ? series : [0, ...series, 0];
  const max = Math.max(unit === "MB" ? 2 : 10, ...vals) * 1.15;

  ctx.strokeStyle = "rgba(148,163,184,0.12)";
  ctx.fillStyle = "rgba(148,163,184,0.65)";
  ctx.font = "20px ui-monospace, monospace";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const y = 26 + ((h - 52) / 3) * i;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    const labelVal = (max - (max / 3) * i).toFixed(unit === "MB" ? 1 : 0);
    ctx.fillText(labelVal + unit, 8, y - 6);
  }

  const step = w / Math.max(1, vals.length - 1);
  const grad = ctx.createLinearGradient(0, 20, 0, h);
  grad.addColorStop(0, fillRgba);
  grad.addColorStop(1, "rgba(0,0,0,0)");

  ctx.beginPath();
  vals.forEach((v, i) => {
    const x = i * step;
    const y = h - 24 - (v / max) * (h - 52);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 4;
  ctx.lineJoin = "round";
  ctx.stroke();

  ctx.lineTo(w, h - 24);
  ctx.lineTo(0, h - 24);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();
}

function renderTopbarAndViews() {
  const n = getActiveNode();
  if (!n) {
    $("pageSub").textContent = "No Android device linked yet";
    $("statusDot").className = "dot red";
    $("statusText").textContent = "NO DEVICE";
    $("netPill").textContent = "📶 --";
    return;
  }

  $("pageSub").textContent = n.nodeName + " (" + n.nodeId + ") · " + (n.profile.deviceName || n.deviceId);
  $("statusDot").className = n.online ? "dot" : "dot red";
  $("statusText").textContent = n.online ? "LIVE WSS" : "OFFLINE";

  const hw = n.telemetry || {};
  const bat = hw.battery || {};
  const cpu = hw.cpu || {};
  const gpu = hw.gpu || {};
  const mem = hw.memory || {};
  const sto = hw.storage || {};
  const net = hw.network || {};
  const spd = net.speed || {};
  const dat = net.dataUsedToday || {};
  const gps = hw.gps || {};
  const tmp = hw.temperature || {};
  const r = n.redis || {};
  const st = r.stats || {};

  $("netPill").textContent = "📶 " + (net.transport || "--") + (bat.percentage != null ? (" · 🔋" + bat.percentage + "%") : "");

  // Overview KPIs
  const memPct = r.maxMemoryBytes > 0 ? Math.min(100, Math.round((r.usedMemoryBytes / r.maxMemoryBytes) * 100)) : 0;
  $("kpiMem").textContent = r.usedMemoryHuman || "--";
  $("kpiMemSub").textContent = "Max: " + (r.maxMemoryHuman || "--") + " | Peak: " + (r.peakMemoryHuman || "--") + " | Frag: " + (r.memFragRatio || "1.0") + "x";
  $("memPctBadge").textContent = memPct + "%";
  $("memPctBadge").className = "badge " + (memPct > 85 ? "b-red" : memPct > 65 ? "b-amber" : "b-green");
  $("memBar").style.width = memPct + "%";

  $("kpiOps").textContent = (r.opsPerSec || 0) + " ops/s";
  $("kpiLat").textContent = "Avg Exec: " + (st.avgExecMs || 0) + "ms | Total: " + (st.totalCommands || 0);
  $("kpiTrafficSplit").textContent = "Writes: " + (st.writes || 0) + " | Reads: " + (st.reads || 0) + " | Pipe: " + (st.pipelines || 0);

  $("kpiHit").textContent = (r.hitRate != null ? r.hitRate : 100) + "%";
  $("kpiHitSub").textContent = "Hits: " + Number(r.hits || 0).toLocaleString() + " | Misses: " + Number(r.misses || 0).toLocaleString();
  $("hitBar").style.width = (r.hitRate != null ? r.hitRate : 100) + "%";

  $("kpiKeys").textContent = Number(r.totalKeys || 0).toLocaleString();
  $("kpiDbsSub").textContent = "Active DBs: " + (r.activeDbCount || 0) + "/32 | Clients: " + (r.connectedClients || 0);
  $("kpiEvictSub").textContent = "Expired: " + (r.expiredKeys || 0) + " | Evicted: " + (r.evictedKeys || 0);

  // Overview Quick Hardware & Permanent Drop-In Endpoints
  $("hwBatPill").textContent = bat.charging ? ("⚡ CHARGING") : "BATTERY";
  $("hwBat").textContent = (bat.percentage != null ? bat.percentage + "%" : "N/A") + " · " + (bat.tempC != null ? bat.tempC + "°C" : "--");
  $("hwCpuRam").textContent = (cpu.usagePct != null ? cpu.usagePct + "%" : "--") + " · " + (mem.usedPct != null ? mem.usedPct + "%" : "--");
  $("hwNet").textContent = (net.operator || "Unknown") + " (" + (net.transport || "--") + ") ↓" + fmtBytes(spd.downloadBps) + "/s";
  $("hwDataToday").textContent = fmtBytes(dat.termuxAgentTotalBytes || 0);

  const epHost = String(n.httpBase || location.origin).replace(/^https?:\/\//i, "");
  if ($("epUri")) $("epUri").textContent = "redrelay://<YOUR_JRT_TOKEN>@" + epHost + "/0?node=" + n.nodeId + "&app=myapp";
  $("epHttps").textContent = n.httpBase + "/db/0";
  $("epWss").textContent = n.wsBase + "/db/0?app=ecom";

  // Dual Charts
  const hist = state.chartHistory[n.nodeId] || [];
  const opsSeries = hist.map((x) => x.ops);
  const memSeries = hist.map((x) => x.memMb);
  if (!opsSeries.length) opsSeries.push(Number(r.opsPerSec || 0));
  if (!memSeries.length) memSeries.push(Number((Number(r.usedMemoryBytes || 0) / 1048576).toFixed(2)));
  $("opsPeakBadge").textContent = "Peak: " + Math.max.apply(null, opsSeries) + " ops/s";
  $("memChartBadge").textContent = "Now: " + (r.usedMemoryHuman || "0B");
  drawLineChart("opsChart", opsSeries, "#00e599", "rgba(0,229,153,0.32)", "");
  drawLineChart("memChart", memSeries, "#a78bfa", "rgba(167,139,250,0.30)", "MB");

  // Slowlog
  const sl = r.slowlog || [];
  $("slowlogBody").innerHTML = sl.length
    ? sl.map((s) => '<tr><td class="mono">#' + s.id + '</td><td class="mono">' + (s.durationUs / 1000).toFixed(2) + 'ms</td><td class="mono">' + esc(s.cmd) + "</td></tr>").join("")
    : '<tr><td colspan="3" class="muted">No slow commands recorded.</td></tr>';

  // Tab 2: Deep Hardware Telemetry
  $("dBatPct").textContent = bat.percentage != null ? bat.percentage + "%" : "N/A";
  $("dBatBadge").textContent = bat.charging ? ("CHARGING · " + (bat.plugged || "AC")) : "DISCHARGING";
  $("dBatBadge").className = "badge " + (bat.charging ? "b-green" : "b-amber");
  $("dBatMeta").textContent = "Health: " + (bat.health || "N/A") + (bat.voltageV ? " | " + bat.voltageV + "V" : "") + (bat.currentMa ? " | " + bat.currentMa + "mA" : "");
  $("dBatBar").style.width = (bat.percentage || 0) + "%";

  $("dCpuPct").textContent = cpu.usagePct != null ? cpu.usagePct + "%" : "N/A";
  $("dCpuMeta").textContent = (cpu.cores || "?") + " cores" + (cpu.avgFreqMhz ? " @ " + cpu.avgFreqMhz + " MHz" : "") + " | Load: " + (cpu.load1m ?? "-");
  $("dGpuMeta").textContent = "GPU: " + (gpu.model || "Android") + (gpu.loadPct != null ? " (" + gpu.loadPct + "%)" : " (SELinux)") + (gpu.curFreqMhz ? " @ " + gpu.curFreqMhz + " MHz" : "");

  $("dNetOp").textContent = net.operator || "Unknown";
  $("dNetGen").textContent = net.transport || "--";
  $("dNetSpeed").textContent = "↓ " + fmtBytes(spd.downloadBps) + "/s  |  ↑ " + fmtBytes(spd.uploadBps) + "/s";
  $("dNetSig").textContent = "Signal: " + (net.signalDbm != null ? net.signalDbm + " dBm" : "N/A") + (net.wifiSsid ? " · " + net.wifiSsid : "") + " · IP: " + (net.ipAddress || "-");

  $("dTermuxData").textContent = fmtBytes(dat.termuxAgentTotalBytes || 0);
  $("dDeviceData").textContent = "Total Device Net Today: " + fmtBytes(dat.deviceTotalBytes || 0);
  $("dDataDate").textContent = "IST Date: " + (dat.date || "--");

  $("dModelOs").textContent = n.profile.platformType === "pc" ? ("💻 " + (n.profile.deviceName || "PC") + " · " + (n.profile.osLabel || "Desktop")) : ("📱 " + (n.profile.deviceName || "Android") + " · Android " + (n.profile.androidVersion || "?"));
  $("dSocArch").textContent = (n.profile.soc || "?") + " (" + (n.profile.arch || "?") + ")";
  $("dRam").textContent = mem.totalMb ? (mem.usedMb + " / " + mem.totalMb + " MB (" + mem.usedPct + "%)") : "N/A";
  $("dStorage").textContent = sto.totalGb ? (sto.usedGb + " / " + sto.totalGb + " GB (" + sto.usedPct + "%)") : "N/A";
  $("dRdbDisk").textContent = fmtBytes((r.rdb && r.rdb.sizeBytes) || sto.redisDataBytes || 0);
  $("dTemps").textContent = "Bat " + (tmp.batteryC != null ? tmp.batteryC + "°C" : "N/A") + " · CPU " + (tmp.cpuC != null ? tmp.cpuC + "°C" : "N/A");
  $("dUptimes").textContent = fmtUptime(hw.uptimeSec || 0) + " / " + fmtUptime(hw.osUptimeSec || 0);

  if (gps.available && gps.latitude != null) {
    $("dGpsCoords").textContent = gps.latitude + ", " + gps.longitude;
    $("dGpsAcc").textContent = "+/-" + (gps.accuracyM ?? "?") + "m · Alt " + (gps.altitude ?? "?") + "m";
    $("dGpsProv").textContent = (gps.provider || "gps") + (gps.speedMps != null ? " · " + gps.speedMps + " m/s" : "");
    $("dGpsTime").textContent = gps.updatedAt ? new Date(gps.updatedAt).toLocaleTimeString() : "--";
    $("dGpsMapLink").href = "https://maps.google.com/?q=" + gps.latitude + "," + gps.longitude;
    $("dGpsMapLink").classList.remove("hidden");
  } else {
    $("dGpsCoords").textContent = "Unavailable";
    $("dGpsAcc").textContent = "Grant Location to Termux:API";
    $("dGpsProv").textContent = "--";
    $("dGpsTime").textContent = "--";
    $("dGpsMapLink").classList.add("hidden");
  }
}

function renderDevicesGrid() {
  $("devicesGrid").innerHTML = state.nodes.map((n) => {
    const hw = n.telemetry || {};
    const bat = hw.battery || {};
    const net = hw.network || {};
    const red = n.redis || {};
    const active = n.nodeId === state.activeNodeId;
    return '<div class="card ' + (active ? "card-active" : "") + '" style="cursor:pointer;" data-action="select-node" data-node="' + esc(n.nodeId) + '">' +
      '<div class="card-title"><span>' + (n.online ? "🟢 ONLINE" : "🔴 OFFLINE") + '</span><span class="flex gap-4">' + renderNodePlatformBadge(n) + '<span class="badge ' + (active ? "b-green" : "b-cyan") + '">' + (active ? "ACTIVE" : "SWITCH") + "</span></span></div>" +
      '<div style="font-size:16px;font-weight:800;margin-bottom:4px;">' + (n.runtimeType === "render" ? "☁️ " : "") + esc(n.nodeName) + "</div>" +
      '<div class="mono muted mb-10" style="font-size:11.5px;">' + esc(n.profile.deviceName || n.deviceId) + " · " + esc(n.nodeId) + "</div>" +
      '<div class="flex gap-6 wrap">' +
        '<span class="badge b-green">🔋 ' + (bat.percentage != null ? bat.percentage + "%" : "N/A") + (bat.charging ? " ⚡" : "") + "</span>" +
        '<span class="badge b-cyan">📶 ' + esc(net.transport || "--") + "</span>" +
        '<span class="badge b-purple">🗄️ ' + (red.totalKeys || 0) + " keys</span>" +
      "</div>" +
    "</div>";
  }).join("") || '<div class="muted">No phones linked yet.</div>';
}

async function refreshOverviewLive() {
  const n = getActiveNode();
  if (!n || !n.online) return;
  try {
    const r = await adminOp("overview");
    n.redis = r;
    pushChartSample(n.nodeId, r);
    renderTopbarAndViews();
  } catch {}
}

$("copyGpsBtn").addEventListener("click", () => copyText($("dGpsCoords").textContent));

$("resetSlowlogBtn").addEventListener("click", async () => {
  try { await adminOp("slowlog_reset"); toast("Slowlog cleared!"); refreshOverviewLive(); }
  catch (e) { toast(e.message, true); }
});

$("runBenchBtn").addEventListener("click", async () => {
  const btn = $("runBenchBtn");
  btn.disabled = true;
  btn.textContent = "Running...";
  $("benchResult").textContent = "Running real Redis operations on phone...";
  try {
    const r = await adminOp("benchmark", {
      db: Number($("benchDb").value),
      opType: $("benchType").value,
      ops: Number($("benchOps").value)
    });
    $("benchResult").textContent =
      "✅ Benchmark Complete (DB " + r.db + " · " + r.opType + " × " + r.ops + ")\n" +
      "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
      "Throughput : " + Number(r.opsPerSec || 0).toLocaleString() + " ops/sec\n" +
      "Total Time : " + r.totalMs + " ms\n" +
      "Avg Latency: " + r.avgMs + " ms\n" +
      "p50 / p95  : " + r.p50Ms + " ms / " + r.p95Ms + " ms\n" +
      "p99        : " + r.p99Ms + " ms";
    toast("Benchmark: " + r.opsPerSec + " ops/sec (p95: " + r.p95Ms + "ms)");
  } catch (e) {
    $("benchResult").textContent = "❌ Benchmark error: " + e.message;
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "▶ Run Test";
  }
});

// ==============================================================================
// TAB 3: DATABASES (0-31) & jrt_ TOKENS
// ==============================================================================
async function loadDbsAndTokens() {
  const n = getActiveNode();
  if (!n) return;
  try {
    const [tokRes, redRes] = await Promise.all([
      api("/api/nodes/" + encodeURIComponent(n.nodeId) + "/tokens"),
      n.online ? adminOp("overview").catch(() => null) : Promise.resolve(null)
    ]);
    state.tokens = tokRes.tokens || [];
    if (redRes) n.redis = redRes;
    renderDbsGrid();
  } catch (e) { toast(e.message, true); }
}

function renderDbsGrid() {
  const n = getActiveNode();
  if (!n) return;
  const meta = n.dbMeta || {};
  const rawDbs = (n.redis && n.redis.dbs) ? n.redis.dbs : Array.from({ length: 32 }, (_, i) => ({ db: i, keys: 0, expires: 0 }));

  const enriched = rawDbs.map((d) => {
    const m = meta[String(d.db)] || null;
    const projs = state.tokens.filter((t) => Array.isArray(t.allowedDbs) && t.allowedDbs.includes(d.db));
    return {
      db: d.db,
      keys: d.keys || 0,
      expires: d.expires || 0,
      name: m ? m.name : (d.db === 0 ? "Default Primary" : "Database #" + d.db),
      desc: m ? m.desc : "",
      color: m ? m.color : "#38bdf8",
      configured: Boolean(m) || d.keys > 0 || projs.length > 0 || d.db === 0,
      projects: projs
    };
  });

  const list = state.dbFilter === "all" ? enriched : enriched.filter((x) => x.configured);

  $("dbsGrid").innerHTML = list.map((db) => {
    const tokensHtml = db.projects.map((p) =>
      '<div style="background:rgba(0,0,0,0.32);border:1px solid var(--border);padding:7px 9px;border-radius:9px;margin-bottom:6px;">' +
        '<div class="flex justify-between items-center gap-6 wrap">' +
          '<span class="mono" style="font-weight:700;">' + esc(p.name) + ' <span class="badge ' + (p.role === "readonly" ? "b-amber" : "b-purple") + '">' + esc(p.role) + "</span></span>" +
          '<div class="flex gap-6">' +
            '<button type="button" class="btn btn-ghost btn-xs" data-action="rotate-proj" data-id="' + esc(p.id) + '" data-name="' + esc(p.name) + '" title="Rotate token">↻</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-action="toggle-proj-role" data-id="' + esc(p.id) + '" title="Toggle readonly/readwrite">Role</button>' +
            '<button type="button" class="btn btn-danger btn-xs" data-action="del-proj" data-id="' + esc(p.id) + '" data-name="' + esc(p.name) + '">✕</button>' +
          "</div>" +
        "</div>" +
        '<div class="mono muted" style="font-size:11px;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + esc(p.uriHint || p.tokenPrefix) + '">URI: ' + esc(p.uriHint || p.tokenPrefix) + "</div>" +
        '<div class="mono muted" style="font-size:10.5px;margin-top:2px;">DBs: [' + p.allowedDbs.join(",") + "] · Hits: " + (p.usageCount || 0) + (p.lastUsedAt ? (" · Last: " + new Date(p.lastUsedAt).toLocaleTimeString()) : "") + "</div>" +
      "</div>"
    ).join("");

    return '<div class="card">' +
      '<div class="card-title"><span style="color:' + esc(db.color) + '">● DB ' + db.db + '</span><span class="badge ' + (db.keys > 0 ? "b-green" : "b-cyan") + '">' + db.keys + " keys</span></div>" +
      '<div style="font-size:16px;font-weight:700;margin-bottom:3px;">' + esc(db.name) + "</div>" +
      '<div style="font-size:12px;color:var(--muted);margin-bottom:10px;">' + esc(db.desc || "Isolated Redis logical database") + "</div>" +
      '<div style="font-size:12px;color:var(--muted);margin-bottom:10px;">Expiring: <b>' + db.expires + "</b> · jrt_ Tokens: <b>" + db.projects.length + "</b></div>" +
      tokensHtml +
      '<div class="flex gap-6 wrap mt-12">' +
        '<button type="button" class="btn btn-cyan btn-xs" data-action="open-connect" data-db="' + db.db + '">Connect</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="jump-browser" data-db="' + db.db + '">Browse</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="analyze-db" data-db="' + db.db + '">Analyze</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="edit-db" data-db="' + db.db + '">Edit</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="export-db" data-db="' + db.db + '">Export</button>' +
        '<button type="button" class="btn btn-ghost btn-xs" data-action="import-db" data-db="' + db.db + '">Import</button>' +
        '<button type="button" class="btn btn-danger btn-xs" data-action="flush-db" data-db="' + db.db + '">Flush</button>' +
      "</div>" +
    "</div>";
  }).join("");
}

document.querySelectorAll("#dbFilterChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#dbFilterChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    state.dbFilter = c.dataset.dbfilter;
    renderDbsGrid();
  });
});

function openDbModal(dbNum) {
  $("newDbForm").reset();
  const n = getActiveNode();
  const m = n && n.dbMeta ? n.dbMeta[String(dbNum)] : null;
  if (dbNum !== undefined && dbNum !== null) {
    $("newDbModalTitle").textContent = "Edit Database #" + dbNum;
    $("ndIndex").value = String(dbNum);
    $("ndName").value = m ? m.name : (dbNum === 0 ? "Default Primary" : "Database #" + dbNum);
    $("ndDesc").value = m ? (m.desc || "") : "";
    $("ndColor").value = m ? (m.color || "#00e599") : "#00e599";
    $("ndCreateTok").checked = false;
    $("ndTokenFields").classList.add("hidden");
  } else {
    $("newDbModalTitle").textContent = "Configure / Name Database";
    $("ndCreateTok").checked = true;
    $("ndTokenFields").classList.remove("hidden");
  }
  openModal("newDbModal");
}

$("openNewDbBtn").addEventListener("click", () => openDbModal());
$("openNewTokenBtn").addEventListener("click", () => { $("newTokenForm").reset(); $("ntDbs").value = "0"; openModal("newTokenModal"); });
$("ndCreateTok").addEventListener("change", (e) => $("ndTokenFields").classList.toggle("hidden", !e.target.checked));

$("newDbForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/dbs", {
      method: "POST",
      body: {
        db: Number($("ndIndex").value),
        name: $("ndName").value.trim(),
        desc: $("ndDesc").value.trim(),
        color: $("ndColor").value,
        createToken: $("ndCreateTok").checked,
        projectName: $("ndProjName").value.trim(),
        customToken: $("ndCustomTok").value.trim(),
        role: $("ndRole").value
      }
    });
    const n = getActiveNode();
    if (n && res.dbMeta) { n.dbMeta = res.dbMeta; populateDbSelects(n.dbMeta); }
    closeModal("newDbModal");
    toast("DB " + res.db + " saved!");
    if (res.rawToken) revealTokenOnce(res.rawToken, res.connectionUri, res.envLine);
    loadDbsAndTokens();
  } catch (err) { toast(err.message, true); }
});

$("newTokenForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/tokens", {
      method: "POST",
      body: {
        name: $("ntName").value.trim(),
        dbs: $("ntDbs").value.trim(),
        customToken: $("ntCustomTok").value.trim(),
        keyPrefix: $("ntKeyPrefix") ? $("ntKeyPrefix").value.trim() : "",
        rateLimitPerMin: $("ntRateLimit") ? Number($("ntRateLimit").value || 600) : 600,
        role: $("ntRole").value,
        relayPolicy: $("ntRelayPolicy") ? $("ntRelayPolicy").value : "auto",
        allowedContinents: $("ntContinents") ? $("ntContinents").value.trim() : "",
        allowedCountries: $("ntCountries") ? $("ntCountries").value.trim() : ""
      }
    });
    closeModal("newTokenModal");
    toast("Token saved for " + res.token.name + "!");
    revealTokenOnce(res.rawToken, res.connectionUri, res.envLine);
    loadDbsAndTokens();
  } catch (err) { toast(err.message, true); }
});

function openConnectModal(dbNum) {
  const n = getActiveNode();
  if (!n) return;
  const m = (n.dbMeta && n.dbMeta[String(dbNum)]) || { name: dbNum === 0 ? "Default Primary" : "Database #" + dbNum };
  const base = n.httpBase;
  const wsBase = n.wsBase;
  const tok = "<YOUR_JRT_TOKEN_OR_REDIS_PASSWORD>";

  $("connModalTitle").textContent = "Connect to DB " + dbNum + " — " + m.name;
  const hostOnly = String(base || location.origin).replace(/^https?:\/\//i, "");
  const singleUri = "redrelay://" + tok + "@" + hostOnly + "/" + dbNum + "?node=" + n.nodeId + "&app=" + encodeURIComponent(m.name.toLowerCase().replace(/[^a-z0-9_-]/g, "_"));
  $("connTokNote").textContent = "Single .env variable REDRELAY_URI carries your token, DB #" + dbNum + ", Hub host & Node ID!";
  state.connSnips = {
    sdk: '# 1. Put ONLY this one line in your .env file:\nREDRELAY_URI=' + singleUri + '\n\n// 2. npm install redrelay-sdk  ->  Zero-config Node.js code:\nconst { RedRelayIORedis } = require("redrelay-sdk");\nconst redis = new RedRelayIORedis(); // auto-reads process.env.REDRELAY_URI\n\nawait redis.set("hello", "redrelay", "EX", 3600);\nconsole.log(await redis.get("hello"));',
    curl: 'curl -X POST "' + base + "/db/" + dbNum + '" \\\n  -H "Authorization: Bearer ' + tok + '" \\\n  -H "Content-Type: application/json" \\\n  -d \'["SET","hello","redrelay","EX","3600"]\'',
    js: 'const res = await fetch("' + base + "/db/" + dbNum + '", {\n  method: "POST",\n  headers: {\n    "Authorization": "Bearer ' + tok + '",\n    "Content-Type": "application/json"\n  },\n  body: JSON.stringify(["GET", "hello"])\n});\nconst data = await res.json();\nconsole.log(data);',
    py: 'import requests\n\nres = requests.post(\n    "' + base + "/db/" + dbNum + '",\n    headers={"Authorization": "Bearer ' + tok + '"},\n    json=["SET", "hello", "from-python"]\n)\nprint(res.json())',
    ws: '// WebSocket Ultra-Low-Latency Pipe (Node.js ws)\nimport WebSocket from "ws";\nconst ws = new WebSocket("' + wsBase + "/db/" + dbNum + '?app=ecom", {\n  headers: { Authorization: "Bearer ' + tok + '" }\n});\nws.on("open", () => {\n  ws.send(JSON.stringify({ id: 1, cmd: ["GET", "hello"] }));\n});\nws.on("message", (d) => console.log(JSON.parse(d)));',
    pipe: '// Atomic Pipeline (up to 100 commands in 1 round-trip)\nawait fetch("' + base + "/db/" + dbNum + '/pipeline", {\n  method: "POST",\n  headers: {\n    "Authorization": "Bearer ' + tok + '",\n    "Content-Type": "application/json"\n  },\n  body: JSON.stringify([\n    ["SET", "user:1", "Jack"],\n    ["INCR", "hits"],\n    ["GET", "user:1"]\n  ])\n});'
  };
  document.querySelectorAll("#connLangChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.snip === "sdk"));
  $("connSnipBox").textContent = state.connSnips.sdk;
  openModal("connectModal");
}

document.querySelectorAll("#connLangChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#connLangChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    $("connSnipBox").textContent = state.connSnips[c.dataset.snip] || "";
  });
});

async function openAnalyzeDb(dbNum) {
  $("analyzeModalTitle").textContent = "DB " + dbNum + " — Memory & Prefix Analyzer";
  $("analyzeModalBody").innerHTML = '<div class="muted">Sampling keys and memory usage on phone...</div>';
  openModal("analyzeModal");
  try {
    const d = await adminOp("db_analyze", { db: dbNum });
    const typeBadges = Object.entries(d.byType || {}).map(([k, v]) => '<span class="badge b-purple">' + esc(k) + ": " + v + "</span>").join(" ");
    $("analyzeModalBody").innerHTML =
      '<div class="grid grid-4 mb-14">' +
        '<div class="stat-tile"><div class="kpi-sub">Total Keys</div><div class="stat-tile-v">' + d.dbsize + "</div></div>" +
        '<div class="stat-tile"><div class="kpi-sub">Sampled</div><div class="stat-tile-v">' + d.sampled + "</div></div>" +
        '<div class="stat-tile"><div class="kpi-sub">Sampled RAM</div><div class="stat-tile-v">' + fmtBytes(d.totalSampledBytes) + "</div></div>" +
        '<div class="stat-tile"><div class="kpi-sub">Expiring / Perm</div><div class="stat-tile-v" style="font-size:16px;">' + d.expiringCount + " / " + d.persistentCount + "</div></div>" +
      "</div>" +
      '<div class="mb-14">' + (typeBadges || '<span class="muted">Database is empty</span>') + "</div>" +
      '<div class="card-title">Memory by Key Prefix</div>' +
      '<table class="mb-14"><thead><tr><th>Prefix</th><th>Keys</th><th>Memory</th></tr></thead><tbody>' +
        ((d.prefixes || []).map((p) => '<tr><td class="mono">' + esc(p.prefix) + "</td><td>" + p.count + '</td><td class="mono">' + fmtBytes(p.bytes) + "</td></tr>").join("") || '<tr><td colspan="3" class="muted">None</td></tr>') +
      "</tbody></table>" +
      '<div class="card-title">Top Largest Keys</div>' +
      '<table><thead><tr><th>Key</th><th>Type</th><th>TTL</th><th>Size</th></tr></thead><tbody>' +
        ((d.topKeys || []).map((k) => '<tr><td class="mono" style="word-break:break-all;">' + esc(k.key) + '</td><td><span class="badge b-cyan">' + esc(k.type) + '</span></td><td class="mono">' + (k.ttl < 0 ? "∞" : k.ttl + "s") + '</td><td class="mono">' + fmtBytes(k.bytes) + "</td></tr>").join("") || '<tr><td colspan="4" class="muted">None</td></tr>') +
      "</tbody></table>";
  } catch (e) {
    $("analyzeModalBody").innerHTML = '<div class="alert alert-err">' + esc(e.message) + "</div>";
  }
}

async function exportDbJson(dbNum) {
  try {
    toast("Exporting DB " + dbNum + " from phone...");
    const d = await adminOp("db_export", { db: dbNum });
    const blob = new Blob([JSON.stringify(d, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "redrelay-db" + dbNum + "-" + Date.now() + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    const extra = (d.skippedKeys && d.skippedKeys.length ? (" | skipped " + d.skippedKeys.length + " oversized") : "") + (d.hasMore ? " | paginated (hasMore=true)" : "");
    toast("Exported " + d.count + " keys (" + fmtBytes(d.totalBytes || 0) + ")" + extra);
  } catch (e) { toast(e.message, true); }
}

$("impFile").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  $("impJson").value = await f.text();
});

$("importForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const dbNum = Number($("impDb").value);
  try {
    const parsed = JSON.parse($("impJson").value);
    const records = Array.isArray(parsed) ? parsed : (parsed.records || []);
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/db-import", {
      method: "POST",
      body: { db: dbNum, records }
    });
    closeModal("importModal");
    if (r.failedCount > 0) {
      toast("Partial import: " + r.imported + " ok, " + r.failedCount + " failed (first: " + ((r.failed && r.failed[0]) ? r.failed[0].key + " - " + r.failed[0].error : "error") + ")", true);
    } else {
      toast("Imported " + r.imported + " keys into DB " + dbNum + "!");
    }
    loadDbsAndTokens();
  } catch (err) { toast(err.message, true); }
});

// ==============================================================================
// TAB 4: DATA BROWSER
// ==============================================================================
async function loadKeys(append) {
  if (!state.activeNodeId) return;
  const db = Number($("browserDb").value);
  const pattern = $("browserPattern").value.trim() || "*";
  const cursor = append ? state.browserCursor : "0";
  if (!append) {
    state.browserKeys = [];
    state.selectedKeys.clear();
    updateBulkUi();
  }
  try {
    const d = await adminOp("keys_scan", { db, pattern, cursor, type: state.keyTypeFilter });
    state.browserCursor = d.nextCursor;
    const seen = new Set(state.browserKeys.map((x) => x.key));
    for (const item of (d.items || [])) {
      if (!seen.has(item.key)) state.browserKeys.push(item);
    }
    $("browserDbInfo").textContent = "DB " + db + " · " + Number(d.dbsize || 0).toLocaleString() + " total keys";
    $("keyCountBadge").textContent = state.browserKeys.length;
    $("loadMoreWrap").classList.toggle("hidden", d.nextCursor === "0");
    renderKeysTable();
  } catch (e) { toast(e.message, true); }
}

function renderKeysTable() {
  const tb = $("keysListBody");
  if (!state.browserKeys.length) {
    tb.innerHTML = '<tr><td colspan="5" class="muted">No matching keys found. Try pattern "*" or add a key.</td></tr>';
    return;
  }
  const curDb = Number($("browserDb").value);
  tb.innerHTML = state.browserKeys.map((k, idx) => {
    const sel = state.selectedKeys.has(k.key);
    const active = state.currentInspKey && state.currentInspKey.key === k.key && state.currentInspKey.db === curDb;
    return '<tr class="' + (active ? "selected-row" : "") + '">' +
      '<td><input type="checkbox" data-action="chk-key" data-idx="' + idx + '" ' + (sel ? "checked" : "") + " /></td>" +
      '<td class="mono" style="color:var(--cyan);word-break:break-all;cursor:pointer;" data-action="inspect-key" data-idx="' + idx + '">' + esc(k.key) + "</td>" +
      '<td><span class="badge b-purple">' + esc(k.type) + "</span></td>" +
      '<td class="mono">' + (k.ttl < 0 ? "∞" : k.ttl + "s") + "</td>" +
      '<td class="mono muted">' + fmtBytes(k.memBytes) + "</td>" +
    "</tr>";
  }).join("");
}

function updateBulkUi() {
  const n = state.selectedKeys.size;
  $("bulkCount").textContent = n;
  $("bulkDelBtn").classList.toggle("hidden", n === 0);
}

async function inspectKeyObj(db, key) {
  try {
    const d = await adminOp("key_get", { db, key });
    state.currentInspKey = { db, key: d.key, type: d.type };
    $("keyInspectorEmpty").classList.add("hidden");
    $("keyInspector").classList.remove("hidden");
    $("inspKey").textContent = d.key;
    $("inspType").textContent = d.type.toUpperCase();
    $("inspMeta").textContent = fmtBytes(d.memBytes) + " · len:" + d.length + " · " + d.encoding;
    $("inspTtl").value = d.ttl;
    if (d.type === "string") {
      try { $("inspVal").value = JSON.stringify(JSON.parse(d.value), null, 2); }
      catch { $("inspVal").value = d.value ?? ""; }
    } else {
      $("inspVal").value = JSON.stringify(d.value, null, 2);
    }
    renderKeysTable();
  } catch (e) { toast(e.message, true); }
}

$("scanBtn").addEventListener("click", () => loadKeys(false));
$("loadMoreKeysBtn").addEventListener("click", () => loadKeys(true));
$("browserDb").addEventListener("change", () => {
  state.currentInspKey = null;
  $("keyInspector").classList.add("hidden");
  $("keyInspectorEmpty").classList.remove("hidden");
  loadKeys(false);
});
$("browserPattern").addEventListener("keydown", (e) => { if (e.key === "Enter") loadKeys(false); });

document.querySelectorAll("#typeFilterChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#typeFilterChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    state.keyTypeFilter = c.dataset.keytype;
    loadKeys(false);
  });
});

$("selectAllKeysChk").addEventListener("change", (e) => {
  state.selectedKeys.clear();
  if (e.target.checked) state.browserKeys.forEach((k) => state.selectedKeys.add(k.key));
  updateBulkUi();
  renderKeysTable();
});

$("bulkDelBtn").addEventListener("click", () => {
  const keys = Array.from(state.selectedKeys);
  if (!keys.length) return;
  const db = Number($("browserDb").value);
  askConfirm({
    title: "Delete " + keys.length + " Selected Keys?",
    message: "This will permanently unlink " + keys.length + " key(s) from DB " + db + ".",
    btnText: "Delete " + keys.length + " Keys",
    onConfirm: async () => {
      try {
        const r = await adminOp("key_delete", { db, keys });
        toast("Deleted " + r.removed + " keys!");
        $("selectAllKeysChk").checked = false;
        loadKeys(false);
      } catch (e) { toast(e.message, true); }
    }
  });
});

$("openNewKeyBtn").addEventListener("click", () => { $("newKeyForm").reset(); openModal("newKeyModal"); });
$("newKeyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await adminOp("key_set", {
      db: Number($("browserDb").value),
      key: $("nkKey").value.trim(),
      type: $("nkType").value,
      ttl: $("nkTtl").value,
      value: $("nkVal").value
    });
    closeModal("newKeyModal");
    toast("Key saved!");
    loadKeys(false);
  } catch (err) { toast(err.message, true); }
});

$("inspSaveBtn").addEventListener("click", async () => {
  if (!state.currentInspKey) return;
  try {
    await adminOp("key_set", {
      db: state.currentInspKey.db,
      key: state.currentInspKey.key,
      type: state.currentInspKey.type,
      ttl: Number($("inspTtl").value),
      value: $("inspVal").value
    });
    toast("Key updated!");
    loadKeys(false);
    inspectKeyObj(state.currentInspKey.db, state.currentInspKey.key);
  } catch (e) { toast(e.message, true); }
});

$("inspSetTtlBtn").addEventListener("click", async () => {
  if (!state.currentInspKey) return;
  try {
    await adminOp("key_ttl", { db: state.currentInspKey.db, key: state.currentInspKey.key, ttl: Number($("inspTtl").value) });
    toast("TTL updated!");
    loadKeys(false);
  } catch (e) { toast(e.message, true); }
});

$("inspPersistBtn").addEventListener("click", async () => {
  if (!state.currentInspKey) return;
  try {
    await adminOp("key_ttl", { db: state.currentInspKey.db, key: state.currentInspKey.key, ttl: -1 });
    $("inspTtl").value = -1;
    toast("Key is now persistent (∞)!");
    loadKeys(false);
  } catch (e) { toast(e.message, true); }
});

$("inspPrettyBtn").addEventListener("click", () => {
  try { $("inspVal").value = JSON.stringify(JSON.parse($("inspVal").value), null, 2); toast("Formatted JSON"); }
  catch { toast("Value is not valid JSON", true); }
});
$("inspCopyValBtn").addEventListener("click", () => copyText($("inspVal").value));

$("inspRenameBtn").addEventListener("click", () => {
  if (!state.currentInspKey) return;
  state.keyActionMode = "rename";
  $("kamTitle").textContent = "Rename Key";
  $("kamDbWrap").classList.add("hidden");
  $("kamLabel").textContent = "New Key Name";
  $("kamNewKey").value = state.currentInspKey.key;
  $("kamSubmitBtn").textContent = "Rename Key";
  openModal("keyActionModal");
});

$("inspCloneBtn").addEventListener("click", () => {
  if (!state.currentInspKey) return;
  state.keyActionMode = "clone";
  $("kamTitle").textContent = "Clone Key to Another DB / Name";
  $("kamDbWrap").classList.remove("hidden");
  $("kamToDb").value = String(state.currentInspKey.db);
  $("kamLabel").textContent = "Destination Key Name";
  $("kamNewKey").value = state.currentInspKey.key + "_copy";
  $("kamSubmitBtn").textContent = "Clone Key";
  openModal("keyActionModal");
});

$("keyActionForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!state.currentInspKey) return;
  try {
    if (state.keyActionMode === "rename") {
      const r = await adminOp("key_rename", {
        db: state.currentInspKey.db,
        oldKey: state.currentInspKey.key,
        newKey: $("kamNewKey").value.trim()
      });
      closeModal("keyActionModal");
      toast("Renamed to " + r.newKey);
      loadKeys(false);
      inspectKeyObj(state.currentInspKey.db, r.newKey);
    } else {
      await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/key-clone", {
        method: "POST",
        body: {
          fromDb: state.currentInspKey.db,
          key: state.currentInspKey.key,
          toDb: Number($("kamToDb").value),
          newKey: $("kamNewKey").value.trim()
        }
      });
      closeModal("keyActionModal");
      toast("Cloned to DB " + $("kamToDb").value + "!");
      if (Number($("kamToDb").value) === Number($("browserDb").value)) loadKeys(false);
    }
  } catch (err) { toast(err.message, true); }
});

$("inspDelBtn").addEventListener("click", () => {
  if (!state.currentInspKey) return;
  const info = state.currentInspKey;
  askConfirm({
    title: "Delete Key?",
    message: 'Permanently delete "' + info.key + '" from DB ' + info.db + "?",
    btnText: "Delete Key",
    onConfirm: async () => {
      try {
        await adminOp("key_delete", { db: info.db, key: info.key });
        state.currentInspKey = null;
        $("keyInspector").classList.add("hidden");
        $("keyInspectorEmpty").classList.remove("hidden");
        toast("Key deleted!");
        loadKeys(false);
      } catch (e) { toast(e.message, true); }
    }
  });
});

// ==============================================================================
// TAB 5: WEB CLI + AUTOCOMPLETE + PIPELINE
// ==============================================================================
document.querySelectorAll("#cliModeChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#cliModeChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    state.cliMode = c.dataset.climode;
    $("cliSingleRow").classList.toggle("hidden", state.cliMode !== "single");
    $("cliPipeRow").classList.toggle("hidden", state.cliMode !== "pipeline");
  });
});

async function runCli(cmdStr) {
  const command = (cmdStr !== undefined ? cmdStr : $("cliInput").value).trim();
  if (!command || !state.activeNodeId) return;
  const db = Number($("cliDb").value);
  state.cliHistory.unshift(command);
  state.cliHistIdx = -1;
  $("cliInput").value = "";
  $("cliAcBox").classList.add("hidden");
  const out = $("cliOutput");
  out.innerHTML += '\n<div class="cli-prompt">db:' + db + "&gt; " + esc(command) + "</div>";
  try {
    const res = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/cli", {
      method: "POST",
      body: { db, command }
    });
    const formatted = typeof res.result === "object" ? JSON.stringify(res.result, null, 2) : String(res.result);
    out.innerHTML += '<div class="cli-out">' + esc(formatted) + ' <span class="muted">(' + res.ms + "ms)</span></div>";
  } catch (e) {
    out.innerHTML += '<div class="cli-err">ERR: ' + esc(e.message) + "</div>";
  }
  out.scrollTop = out.scrollHeight;
}

$("cliRunBtn").addEventListener("click", () => runCli());
$("cliClearBtn").addEventListener("click", () => { $("cliOutput").textContent = "Cleared."; });
$("cliCopyOutBtn").addEventListener("click", () => copyText($("cliOutput").innerText));

$("cliRunPipeBtn").addEventListener("click", async () => {
  const script = $("cliPipeInput").value.trim();
  if (!script || !state.activeNodeId) return toast("Enter at least one command", true);
  const db = Number($("cliDb").value);
  const out = $("cliOutput");
  out.innerHTML += '\n<div class="cli-prompt">⚡ PIPELINE (db:' + db + ")</div>";
  try {
    const atomic = Boolean($("cliPipeAtomicChk") && $("cliPipeAtomicChk").checked);
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/cli/pipeline", {
      method: "POST",
      body: { db, script, atomic }
    });
    (r.results || []).forEach((item, i) => {
      const val = typeof item.result === "object" ? JSON.stringify(item.result) : String(item.result);
      out.innerHTML += '<div class="' + (item.ok ? "cli-out" : "cli-err") + '">[' + (i + 1) + "] " + esc(item.cmd) + " ⇒ " + esc(val) + "</div>";
    });
    out.innerHTML += '<div class="muted">Completed ' + (r.results || []).length + " commands in " + r.ms + "ms</div>";
    toast("Pipeline done (" + r.ms + "ms)");
  } catch (e) {
    out.innerHTML += '<div class="cli-err">PIPELINE ERR: ' + esc(e.message) + "</div>";
  }
  out.scrollTop = out.scrollHeight;
});

$("cliInput").addEventListener("input", (e) => {
  const val = e.target.value.trim().toUpperCase();
  const box = $("cliAcBox");
  if (!val || val.includes(" ")) { box.classList.add("hidden"); return; }
  const matches = REDIS_CMDS.filter(([c]) => c.startsWith(val)).slice(0, 8);
  if (!matches.length) { box.classList.add("hidden"); return; }
  box.innerHTML = matches.map(([c, hint]) =>
    '<div class="cli-ac-item" data-action="cli-ac-pick" data-cmd="' + c + '"><strong>' + c + '</strong><span class="muted">' + esc(hint) + "</span></div>"
  ).join("");
  box.classList.remove("hidden");
});

$("cliInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); runCli(); }
  else if (e.key === "ArrowUp" && state.cliHistory.length) {
    e.preventDefault();
    state.cliHistIdx = Math.min(state.cliHistIdx + 1, state.cliHistory.length - 1);
    $("cliInput").value = state.cliHistory[state.cliHistIdx];
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    state.cliHistIdx = Math.max(state.cliHistIdx - 1, -1);
    $("cliInput").value = state.cliHistIdx >= 0 ? state.cliHistory[state.cliHistIdx] : "";
  }
});

// ==============================================================================
// TAB 6: LIVE AUDIT STREAM
// ==============================================================================
async function loadLogs() {
  if (!state.activeNodeId) return;
  try {
    const r = await adminOp("audit_list");
    state.logLines = r.logs || [];
    renderLogs();
  } catch (e) {
    $("logsViewerBox").textContent = "Phone offline or audit unavailable: " + e.message;
  }
}

function renderLogs() {
  const q = $("logSearchInput").value.trim().toLowerCase();
  const cat = state.logCat;
  const filtered = state.logLines.filter((l) => {
    if (cat !== "ALL" && !l.includes(cat)) return false;
    if (q && !l.toLowerCase().includes(q)) return false;
    return true;
  });
  $("logsViewerBox").textContent = filtered.length ? filtered.join("\n") : "No matching audit entries.";
}

document.querySelectorAll("#logCatChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#logCatChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    state.logCat = c.dataset.logcat;
    renderLogs();
  });
});

$("logSearchInput").addEventListener("input", renderLogs);

$("toggleSseBtn").addEventListener("click", () => {
  state.sseEnabled = !state.sseEnabled;
  $("toggleSseBtn").textContent = state.sseEnabled ? "● Live Stream: ON" : "○ Live Stream: OFF";
  $("toggleSseBtn").className = state.sseEnabled ? "btn btn-sm" : "btn btn-ghost btn-sm";
  if (state.sseEnabled) startSse(); else stopSse();
});

$("clearAuditBtn").addEventListener("click", async () => {
  await adminOp("audit_clear").catch(() => {});
  state.logLines = [];
  renderLogs();
  toast("Audit log view cleared");
});

$("downloadLogsBtn").addEventListener("click", () => {
  const src = state.logSource || "db";
  let payload = $("logsViewerBox").textContent;
  let ext = "log", mime = "text/plain";
  if (src === "db") { payload = JSON.stringify(state.dbLogsCache || [], null, 2); ext = "json"; mime = "application/json"; }
  else if (src === "errors") { payload = JSON.stringify(state.dbErrorsCache || [], null, 2); ext = "json"; mime = "application/json"; }
  const blob = new Blob([payload], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "redrelay-" + src + "-" + Date.now() + "." + ext;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// ==============================================================================
// TAB 7: SETTINGS & SECURITY
// ==============================================================================
async function loadSettings() {
  const n = getActiveNode();
  if (n) {
    const r = n.redis || {};
    $("setMaxMem").value = r.maxMemoryHuman || "384mb";
    $("setEvictPolicy").value = r.maxMemoryPolicy || "allkeys-lru";
    $("mpHint").textContent = n.masterPasswordHint || "Not set";
    $("setNodeNameIn").value = n.nodeName;
    $("setRuntimeInfo").textContent = "Node: " + n.nodeId + " | Device: " + (n.profile.deviceName || "Android");
  }
  try {
    const s = await api("/api/auth/sessions");
    $("sessionsList").innerHTML = (s.sessions || []).map((se) =>
      '<div class="flex justify-between items-center gap-8" style="padding:9px 10px;background:rgba(255,255,255,0.03);border:1px solid var(--border);border-radius:10px;margin-bottom:6px;">' +
        '<div style="min-width:0;">' +
          '<div class="mono"><strong>' + esc(se.ip) + "</strong> " + (se.current ? '<span class="badge b-green">THIS DEVICE</span>' : "") + "</div>" +
          '<div class="muted" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(se.ua) + "</div>" +
        "</div>" +
        (se.current ? "" : '<button type="button" class="btn btn-danger btn-xs" data-action="revoke-sess" data-sid="' + esc(se.id) + '">Revoke</button>') +
      "</div>"
    ).join("") || '<div class="muted">No active sessions</div>';
  } catch {}
}

$("redisSettingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await adminOp("config_set", { maxmemory: $("setMaxMem").value.trim(), policy: $("setEvictPolicy").value });
    toast("Redis memory settings applied live on phone!");
    refreshOverviewLive();
  } catch (err) { toast(err.message, true); }
});

$("savePowerBtn").addEventListener("click", async () => {
  try {
    await adminOp("power_override", { override: $("setPowerOverride").value });
    toast("Power mode updated on phone!");
  } catch (e) { toast(e.message, true); }
});

$("saveMasterPassBtn").addEventListener("click", async () => {
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/master-password", {
      method: "POST",
      body: { password: $("setMasterPassIn").value.trim() }
    });
    $("setMasterPassIn").value = "";
    $("mpHint").textContent = r.hint;
    $("masterPassOut").classList.remove("hidden");
    $("masterPassOut").textContent = "SINGLE .env LINE (Shown once):\n" + (r.envLine || ("REDRELAY_URI=" + r.connectionUri)) + "\n\nRAW MASTER PASSWORD:\n" + r.redisPassword;
    if (r.connectionUri) revealTokenOnce(r.redisPassword, r.connectionUri, r.envLine);
    const n = getActiveNode();
    if (n) n.masterPasswordHint = r.hint;
    toast("Master REDIS_PASSWORD saved!");
  } catch (e) { toast(e.message, true); }
});

$("saveNodeNameBtn").addEventListener("click", async () => {
  try {
    await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/rename", {
      method: "POST",
      body: { nodeName: $("setNodeNameIn").value.trim() }
    });
    toast("Node renamed!");
    loadNodes(state.activeNodeId);
  } catch (e) { toast(e.message, true); }
});

$("unlinkNodeBtn").addEventListener("click", () => {
  const n = getActiveNode();
  if (!n) return;
  askConfirm({
    title: 'Unlink "' + n.nodeName + '"?',
    message: "This will disconnect the phone immediately and revoke its cloud secret & scoped tokens.",
    requireWord: "UNLINK",
    btnText: "Unlink Phone",
    onConfirm: async () => {
      try {
        await api("/api/nodes/" + encodeURIComponent(n.nodeId), { method: "DELETE" });
        toast("Phone unlinked & revoked.");
        loadNodes();
      } catch (e) { toast(e.message, true); }
    }
  });
});

$("changePassForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const r = await api("/api/auth/change-password", {
      method: "POST",
      body: { currentPassword: $("cpOld").value, newPassword: $("cpNew").value }
    });
    $("changePassForm").reset();
    toast(r.message);
    loadSettings();
  } catch (err) { toast(err.message, true); }
});

$("revokeOtherSessBtn").addEventListener("click", async () => {
  try {
    await api("/api/auth/sessions/revoke", { method: "POST", body: { allOthers: true } });
    toast("Logged out all other devices");
    loadSettings();
  } catch (e) { toast(e.message, true); }
});

// ==============================================================================
// UNIFIED EVENT DELEGATION
// ==============================================================================
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const act = el.dataset.action;

  if (act === "close-modal") return closeModal(el.dataset.modal);
  if (act === "open-new-token") return openModal("newTokenModal");
  if (act === "copy-el") return copyText($(el.dataset.target) ? $(el.dataset.target).textContent : "");
  if (act === "copy-raw") return copyText(el.dataset.val || "");
  if (act === "select-node") return selectActiveNode(el.dataset.node);
  if (act === "cmdk-run") {
    closeModal("cmdkModal");
    const item = CMDK_ITEMS[Number(el.dataset.idx)];
    if (item) item.run();
    return;
  }
  if (act === "cli-chip") return runCli(el.dataset.cmd);
  if (act === "cli-ac-pick") {
    $("cliInput").value = el.dataset.cmd + " ";
    $("cliAcBox").classList.add("hidden");
    $("cliInput").focus();
    return;
  }

  // Databases & Tokens
  if (act === "open-connect") return openConnectModal(Number(el.dataset.db));
  if (act === "jump-browser") { $("browserDb").value = el.dataset.db; switchTab("browser"); return; }
  if (act === "analyze-db") return openAnalyzeDb(Number(el.dataset.db));
  if (act === "edit-db") return openDbModal(Number(el.dataset.db));
  if (act === "export-db") return exportDbJson(Number(el.dataset.db));
  if (act === "import-db") {
    $("importForm").reset();
    $("impDb").value = el.dataset.db;
    $("importModalTitle").textContent = "Import JSON into DB " + el.dataset.db;
    openModal("importModal");
    return;
  }
  if (act === "flush-db") {
    const dbNum = Number(el.dataset.db);
    return askConfirm({
      title: "Flush Database #" + dbNum + "?",
      message: "This will permanently delete ALL keys in DB " + dbNum + " on your phone.",
      requireWord: "FLUSH",
      btnText: "Flush DB",
      onConfirm: async () => {
        try { await adminOp("db_flush", { db: dbNum, confirm: "FLUSH" }); toast("DB " + dbNum + " flushed!"); loadDbsAndTokens(); }
        catch (err) { toast(err.message, true); }
      }
    });
  }
  if (act === "rotate-proj") {
    const id = el.dataset.id;
    const name = el.dataset.name;
    return askConfirm({
      title: 'Rotate jrt_ Token for "' + name + '"?',
      message: "The old API token will immediately stop working and a new jrt_ token will be generated.",
      btnText: "Rotate Token",
      onConfirm: async () => {
        try {
          const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/tokens/" + encodeURIComponent(id) + "/rotate", { method: "POST" });
          toast("Token rotated!");
          revealTokenOnce(r.rawToken, r.connectionUri, r.envLine);
          loadDbsAndTokens();
        } catch (err) { toast(err.message, true); }
      }
    });
  }
  if (act === "toggle-proj-role") {
    try {
      const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/tokens/" + encodeURIComponent(el.dataset.id) + "/toggle-role", { method: "POST" });
      toast("Role changed to " + r.role);
      loadDbsAndTokens();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (act === "del-proj") {
    const id = el.dataset.id;
    const name = el.dataset.name;
    return askConfirm({
      title: 'Revoke Token "' + name + '"?',
      message: "Apps using this token will immediately lose access.",
      btnText: "Revoke Token",
      onConfirm: async () => {
        try {
          await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/tokens/" + encodeURIComponent(id), { method: "DELETE" });
          toast("Token revoked");
          loadDbsAndTokens();
        } catch (err) { toast(err.message, true); }
      }
    });
  }

  // Data Browser
  if (act === "inspect-key") {
    const item = state.browserKeys[Number(el.dataset.idx)];
    if (item) inspectKeyObj(Number($("browserDb").value), item.key);
    return;
  }
  if (act === "chk-key") {
    const item = state.browserKeys[Number(el.dataset.idx)];
    if (!item) return;
    if (el.checked) state.selectedKeys.add(item.key);
    else state.selectedKeys.delete(item.key);
    updateBulkUi();
    return;
  }

  // Sessions
  if (act === "revoke-sess") {
    try {
      await api("/api/auth/sessions/revoke", { method: "POST", body: { sessionId: el.dataset.sid } });
      toast("Session revoked");
      loadSettings();
    } catch (err) { toast(err.message, true); }
    return;
  }
});

document.querySelectorAll(".modal-bg").forEach((bg) => {
  bg.addEventListener("click", (e) => { if (e.target === bg) bg.classList.add("hidden"); });
});

async function init() {
  populateDbSelects({});
  try {
    const me = await api("/api/auth/me");
    if (me.authenticated) {
      state.user = me.user;
      return routeAfterAuth();
    }
  } catch {}
  showAuth();
}


// ==============================================================================
// v2.2.0 CLOUD CONTROL PANEL CONTROLLERS (PERF, APPS, ALERTS, BACKUPS, FLEET, PRIVACY)
// ==============================================================================
async function loadPerfCenter() {
  if (!state.activeNodeId) return;
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/performance");
    const l = r.latency || {};
    $("pConnState").textContent = r.online ? "WARM WSS" : "OFFLINE";
    $("pConnState").className = "badge " + (r.online ? "b-green" : "b-red");
    if (l.measured && l.hub_agent_rtt_ms) {
      $("pRttP50").textContent = l.hub_agent_rtt_ms.p50 + " ms";
      $("pRttSub").textContent = "P95: " + l.hub_agent_rtt_ms.p95 + "ms | P99: " + l.hub_agent_rtt_ms.p99 + "ms | Max: " + l.hub_agent_rtt_ms.max + "ms";
    } else {
      $("pRttP50").textContent = "Unmeasured";
      $("pRttSub").textContent = "Run Remote Probe or send SDK traffic to record real RTT samples";
    }
    const g = l.byOp && l.byOp.GET, s = l.byOp && l.byOp.SET;
    $("pGetSet").textContent = (g ? g.p50 + "ms" : "--") + " / " + (s ? s.p50 + "ms" : "--");
    $("pGetSetSub").textContent = "GET P95: " + (g ? g.p95 + "ms" : "--") + " | SET P95: " + (s ? s.p95 + "ms" : "--");
    $("pRedisAgent").textContent = (l.redis_ms ? l.redis_ms.p50 + "ms" : "--") + " / " + (l.agent_processing_ms ? l.agent_processing_ms.p50 + "ms" : "--");
    $("pQueueSub").textContent = "Relay Queue Depth: " + (l.queueDepth || 0) + " | Samples: " + (l.sampleCount || 0);
    $("pErrRate").textContent = (l.errorRatePct || 0) + "%";
    $("pErrDetail").textContent = "Timeouts: " + (l.timeoutRatePct || 0) + "% | Disconn: " + (l.disconnectedCount || 0) + " | Backpress: " + (l.backpressureCount || 0);

    const hist = l.history || [];
    drawLineChart("perfRttChart", hist.map((x) => x.p95Rtt || 0), "#38bdf8", "rgba(56,189,248,0.28)", "ms");
  } catch (e) { toast(e.message, true); }
}

$("runRemoteProbeBtn").addEventListener("click", async () => {
  const btn = $("runRemoteProbeBtn"); btn.disabled = true; btn.textContent = "Probing...";
  $("probeResultBox").textContent = "Sending remote SET probes from Render Hub -> Phone Agent -> Local Redis...";
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/e2e-probe", {
      method: "POST", body: { samples: Number($("probeSamples").value || 20), db: 0 }
    });
    const h = r.hub_agent_rtt_ms, rd = r.redis_ms;
    $("probeResultBox").textContent =
      "Scope : " + r.scope + " (" + r.succeeded + "/" + r.samplesRequested + " ok, " + r.failed + " failed)\n" +
      "Hub <-> Phone RTT : " + (h ? ("P50=" + h.p50 + "ms | P95=" + h.p95 + "ms | P99=" + h.p99 + "ms | Max=" + h.max + "ms") : "No samples") + "\n" +
      "Local Phone Redis : " + (rd ? ("P50=" + rd.p50 + "ms | P95=" + rd.p95 + "ms") : "N/A") + "\n" +
      "Note  : " + r.note;
    loadPerfCenter();
  } catch (e) { $("probeResultBox").textContent = "Probe failed: " + e.message; toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = "⚡ Run Hub <-> Phone Probe"; }
});

$("refreshInsightsBtn").addEventListener("click", async () => {
  $("perfInsightsBox").textContent = "Analyzing DB 0 key types, TTL buckets & command frequency...";
  try {
    const d = await adminOp("db_insights", { db: 0 });
    const tb = d.ttlBuckets || {};
    const cmds = (d.topCommands || []).map((c) => '<span class="badge b-cyan">' + esc(c.command) + ": " + c.count + "</span>").join(" ");
    const types = Object.entries(d.byType || {}).map(([k, v]) => '<span class="badge b-purple">' + esc(k) + ": " + v + "</span>").join(" ");
    $("perfInsightsBox").innerHTML =
      '<div class="mb-10"><strong>Types:</strong> ' + (types || "Empty DB") + "</div>" +
      '<div class="mb-10 mono"><strong>TTL Distribution:</strong> Persistent=' + (tb.persistent || 0) + " | <5m=" + (tb.under5m || 0) + " | <1h=" + (tb.under1h || 0) + " | <24h=" + (tb.under24h || 0) + " | >24h=" + (tb.over24h || 0) + "</div>" +
      '<div><strong>Top Commands:</strong> ' + (cmds || "None recorded yet") + "</div>";
  } catch (e) { $("perfInsightsBox").textContent = "Insights error: " + e.message; }
});

async function loadAppsCenter() {
  if (!state.activeNodeId) return;
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/connections");
    const list = r.connections || [];
    $("appsCountBadge").textContent = list.length;
    $("appsTableBody").innerHTML = list.length ? list.map((c) => {
      const transportBadge = c.transport === "direct" ? ' <span class="badge b-green">DIRECT</span>' : "";
      return "<tr>" +
        '<td><strong>' + esc(c.app) + '</strong>' + transportBadge + '<div class="mono muted" style="font-size:11px;">' + esc(c.sdkVersion) + " · " + esc(c.ip) + "</div></td>" +
        '<td class="mono">' + esc(c.tokenName) + ' <span class="badge b-purple">' + esc(c.role) + "</span></td>" +
        '<td class="mono">DB ' + c.db + "</td>" +
        '<td class="mono">' + fmtUptime(c.uptimeSec) + '<div class="muted" style="font-size:11px;">' + new Date(c.lastActivityAt).toLocaleTimeString() + "</div></td>" +
        '<td class="mono">' + c.reqCount + " (" + c.getCount + "/" + c.setCount + ")</td>" +
        '<td class="mono">' + (c.p95Ms !== null ? c.p95Ms + "ms" : "--") + " / " + c.errorRatePct + "%</td>" +
        '<td><button type="button" class="btn btn-danger btn-xs" data-action="disc-app-conn" data-conn="' + esc(c.connId) + '">Disconnect</button></td>' +
      "</tr>";
    }).join("") : '<tr><td colspan="7" class="muted">No active SDK/WS applications connected right now.</td></tr>';
  } catch (e) { toast(e.message, true); }
}
$("refreshAppsBtn").addEventListener("click", loadAppsCenter);

async function loadAlertsCenter() {
  if (!state.activeNodeId) return;
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/alerts");
    const c = r.alertConfig || {};
    $("acLat").value = c.latencyP95Ms || 120; $("acErr").value = c.errorRatePct || 5;
    $("acCpu").value = c.cpuPct || 85; $("acMem").value = c.memoryPct || 85;
    $("acTemp").value = c.tempC || 44; $("acBat").value = c.batteryLowPct || 15;
    $("acQueue").value = c.queueDepth || 64; $("acWebhook").value = c.webhookUrl || "";

    const list = r.alerts || [];
    $("alertsListBox").innerHTML = list.length ? list.map((a) =>
      '<div class="alert-item ' + (a.severity === "critical" ? "sev-critical" : "sev-warn") + '">' +
        '<div class="flex justify-between items-center gap-6 wrap">' +
          '<span><span class="badge ' + (a.severity === "critical" ? "b-red" : "b-amber") + '">' + esc(a.severity.toUpperCase()) + '</span> <strong>' + esc(a.title) + '</strong> <span class="badge b-cyan">' + esc(a.status) + " ×" + a.occurrences + "</span></span>" +
          '<div class="flex gap-6">' +
            (a.status === "open" ? '<button type="button" class="btn btn-ghost btn-xs" data-action="ack-alert" data-id="' + esc(a.id) + '">Ack</button>' : "") +
            (a.status !== "resolved" ? '<button type="button" class="btn btn-cyan btn-xs" data-action="res-alert" data-id="' + esc(a.id) + '">Resolve</button>' : "") +
          "</div>" +
        "</div>" +
        '<div class="muted" style="font-size:12px;margin-top:4px;">' + esc(a.message) + " · " + new Date(a.lastSeenAt).toLocaleString() + "</div>" +
      "</div>"
    ).join("") : '<div class="muted">No alerts triggered for this node.</div>';
  } catch (e) { toast(e.message, true); }
}
$("refreshAlertsBtn").addEventListener("click", loadAlertsCenter);
$("alertCfgForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/alert-config", {
      method: "POST",
      body: {
        latencyP95Ms: Number($("acLat").value), errorRatePct: Number($("acErr").value),
        cpuPct: Number($("acCpu").value), memoryPct: Number($("acMem").value),
        tempC: Number($("acTemp").value), batteryLowPct: Number($("acBat").value),
        queueDepth: Number($("acQueue").value), webhookUrl: $("acWebhook").value.trim()
      }
    });
    toast("Alert thresholds saved!");
  } catch (err) { toast(err.message, true); }
});

async function loadBackupsCenter() {
  if (typeof window.loadExternalBackupsPanel === "function") {
    window.loadExternalBackupsPanel();
  }
  if (!state.activeNodeId) return;
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/backups");
    $("bkpMetaNote").textContent = (r.note || "") + " Retention: " + r.retentionCount + " | Schedule: every " + r.intervalMin + "m";
    const list = r.backups || [];
    $("backupsTableBody").innerHTML = list.length ? list.map((b) =>
      "<tr>" +
        '<td class="mono">' + esc(b.id) + "</td>" +
        "<td>" + esc(b.trigger) + "</td>" +
        '<td class="mono">' + fmtBytes(b.storedSizeBytes) + (b.encrypted ? ' <span class="badge b-green">AES-GCM</span>' : "") + "</td>" +
        '<td class="mono">' + esc(String(b.sha256 || "").slice(0, 12)) + "…</td>" +
        '<td><span class="badge ' + (b.verified ? "b-green" : "b-red") + '">' + (b.verified ? "VERIFIED" : "UNVERIFIED") + "</span></td>" +
        '<td class="mono">' + new Date(b.createdAt).toLocaleString() + "</td>" +
        '<td><div class="flex gap-6">' +
          '<button type="button" class="btn btn-cyan btn-xs" data-action="bkp-verify" data-id="' + esc(b.id) + '">Verify</button>' +
          '<button type="button" class="btn btn-amber btn-xs" data-action="bkp-restore" data-id="' + esc(b.id) + '">Restore</button>' +
        "</div></td>" +
      "</tr>"
    ).join("") : '<tr><td colspan="7" class="muted">No local backups created yet. Click "Create Verified Backup Now".</td></tr>';

    const fails = r.failures || [];
    const lr = r.lastRestore ? ("Last Restore: " + r.lastRestore.backupId + " (" + r.lastRestore.status + " @ " + r.lastRestore.at + ")\n") : "";
    $("backupFailuresBox").textContent = lr + (fails.length ? fails.map((f) => "[" + f.at + "] " + f.trigger + ": " + f.error).join("\n") : "No backup failures recorded.");
  } catch (e) {
    $("backupsTableBody").innerHTML = '<tr><td colspan="7" class="muted">Phone offline or backup query failed: ' + esc(e.message) + "</td></tr>";
  }
}
$("refreshBackupsBtn").addEventListener("click", loadBackupsCenter);
$("createBackupBtn").addEventListener("click", async () => {
  try { toast("Creating checksummed encrypted backup on phone..."); await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/backups/create", { method: "POST", body: { encrypt: true } }); toast("Verified backup created!"); loadBackupsCenter(); }
  catch (e) { toast(e.message, true); }
});

// Fleet Management Controls
function syncFleetPanel() {
  const n = getActiveNode();
  if (!n || !$("fleetGroupIn")) return;
  $("fleetGroupIn").value = n.group || "default";
  $("fleetTagsIn").value = (n.tags || []).join(", ");
  $("fleetMaintChk").checked = Boolean(n.maintenance);
  $("fleetAgentVer").textContent = "Agent v" + (n.agentVersion || "?");
  $("fleetHeartbeatInfo").textContent = "Last Heartbeat: " + (n.lastHeartbeatAt ? new Date(n.lastHeartbeatAt).toLocaleString() : "--") + " | Open Alerts: " + (n.openAlerts || 0) + " | Active Apps: " + (n.activeAppConnections || 0);
  const priv = (n.telemetry && n.telemetry.privacy) || null;
  if (priv && $("privGps")) {
    $("privDeviceInfo").checked = priv.deviceInfo !== false;
    $("privBattery").checked = priv.battery !== false;
    $("privNetwork").checked = priv.network !== false;
    $("privNetDetails").checked = Boolean(priv.networkDetails);
    $("privGps").checked = Boolean(priv.gps);
  }
}
const _origRenderTopbar = renderTopbarAndViews;
renderTopbarAndViews = function () { _origRenderTopbar(); syncFleetPanel(); };

$("saveFleetBtn").addEventListener("click", async () => {
  try {
    await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/fleet", {
      method: "POST",
      body: { group: $("fleetGroupIn").value.trim(), tags: $("fleetTagsIn").value, maintenance: $("fleetMaintChk").checked }
    });
    toast("Fleet metadata saved!"); loadNodes(state.activeNodeId);
  } catch (e) { toast(e.message, true); }
});

$("restartRedisBtn").addEventListener("click", () => {
  askConfirm({
    title: "Restart Local Redis on Phone?",
    message: "Redis will save and restart cleanly (~2s downtime).",
    btnText: "Restart Redis",
    onConfirm: async () => {
      try { const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/fleet", { method: "POST", body: { action: "restart_redis" } }); toast(r.message); }
      catch (e) { toast(e.message, true); }
    }
  });
});

$("safeDisconnectBtn").addEventListener("click", () => {
  askConfirm({
    title: "Safely Disconnect Phone Uplink?",
    message: "The agent will gracefully close its WSS link and reconnect automatically with backoff.",
    btnText: "Disconnect",
    onConfirm: async () => {
      try { const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/fleet", { method: "POST", body: { action: "disconnect" } }); toast(r.message); }
      catch (e) { toast(e.message, true); }
    }
  });
});

// Privacy Controls
$("savePrivacyBtn").addEventListener("click", async () => {
  try {
    await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/privacy", {
      method: "POST",
      body: {
        deviceInfo: $("privDeviceInfo").checked,
        battery: $("privBattery").checked,
        network: $("privNetwork").checked,
        networkDetails: $("privNetDetails").checked,
        gps: $("privGps").checked
      }
    });
    toast("Privacy settings applied live on phone!");
  } catch (e) { toast(e.message, true); }
});

$("clearTelemetryBtn").addEventListener("click", () => {
  askConfirm({
    title: "Wipe Stored Telemetry & GPS?",
    message: "Removes cached telemetry and GPS coordinates stored in MongoDB for this node.",
    btnText: "Wipe Telemetry",
    onConfirm: async () => {
      try { const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/telemetry", { method: "DELETE" }); toast(r.message); loadNodes(state.activeNodeId); }
      catch (e) { toast(e.message, true); }
    }
  });
});

// Delegated clicks for new buttons (Apps Disconnect, Alerts Ack/Resolve, Backups Verify/Restore)
document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const act = el.dataset.action;
  if (act === "disc-app-conn") {
    try { await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/connections/" + encodeURIComponent(el.dataset.conn) + "/disconnect", { method: "POST" }); toast("Application disconnected"); loadAppsCenter(); }
    catch (err) { toast(err.message, true); }
  } else if (act === "ack-alert") {
    try { await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/alerts/" + encodeURIComponent(el.dataset.id) + "/ack", { method: "POST" }); toast("Alert acknowledged"); loadAlertsCenter(); }
    catch (err) { toast(err.message, true); }
  } else if (act === "res-alert") {
    try { await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/alerts/" + encodeURIComponent(el.dataset.id) + "/resolve", { method: "POST" }); toast("Alert resolved"); loadAlertsCenter(); }
    catch (err) { toast(err.message, true); }
  } else if (act === "bkp-verify") {
    try { const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/backups/verify", { method: "POST", body: { backupId: el.dataset.id } }); toast("Verified OK (" + fmtBytes(r.verification.rawSizeBytes) + ")"); loadBackupsCenter(); }
    catch (err) { toast(err.message, true); }
  } else if (act === "bkp-restore") {
    const id = el.dataset.id;
    askConfirm({
      title: "Restore Backup " + id + "?",
      message: "Current dump.rdb will be saved as a .pre-restore safety copy before restoring and restarting local Redis.",
      requireWord: "RESTORE",
      btnText: "Restore Backup",
      onConfirm: async () => {
        try { await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/backups/restore", { method: "POST", body: { backupId: id, confirm: "RESTORE" } }); toast("Backup restored cleanly!"); loadBackupsCenter(); }
        catch (err) { toast(err.message, true); }
      }
    });
  }
});


// ==============================================================================
// v2.7.0 MONGODB PERSISTENT RECORDS, ACTIVITY LOGS, ERROR TRACKER & QUICK URI
// ==============================================================================
state.logSource = "db";
state.dbLogCat = "ALL";
state.dbLogsCache = [];
state.dbErrorsCache = [];

if ($("quickGenUriBtn")) {
  $("quickGenUriBtn").addEventListener("click", () => {
    $("newTokenForm").reset();
    $("ntDbs").value = "0";
    openModal("newTokenModal");
  });
}

async function loadMongoDbOverview() {
  try {
    const r = await api("/api/db-overview");
    const c = r.counts || {};
    if ($("mdbSessions")) $("mdbSessions").textContent = (c.activeSessions || 0) + " active";
    if ($("mdbUserMeta")) $("mdbUserMeta").textContent = "Logins: " + ((r.user && r.user.loginCount) || 1) + " · Last: " + (r.user && r.user.lastLoginAt ? new Date(r.user.lastLoginAt).toLocaleString() : "Now");
    if ($("mdbDbsToks")) $("mdbDbsToks").textContent = (c.databases || 0) + " DBs · " + (c.tokens || 0) + " URIs";
    if ($("mdbConfigsSub")) $("mdbConfigsSub").textContent = "Saved Configs: " + (c.configs || 0) + " · Nodes: " + (c.nodes || 0);
    if ($("mdbAuditCount")) $("mdbAuditCount").textContent = Number(c.auditLogs || 0).toLocaleString();
    if ($("mdbErrCount")) $("mdbErrCount").textContent = Number(c.errorLogs || 0).toLocaleString();
  } catch {}
}

async function loadMongoAuditLogs() {
  try {
    const q = $("dbLogSearchInput") ? $("dbLogSearchInput").value.trim() : "";
    const params = new URLSearchParams({ category: state.dbLogCat, limit: "100" });
    if (q) params.set("q", q);
    const r = await api("/api/logs/db?" + params.toString());
    state.dbLogsCache = r.logs || [];
    renderMongoAuditLogs();
  } catch (e) {
    if ($("dbLogsTableBody")) $("dbLogsTableBody").innerHTML = '<tr><td colspan="5" class="muted">Failed to load MongoDB logs: ' + esc(e.message) + "</td></tr>";
  }
}

function renderMongoAuditLogs() {
  const tb = $("dbLogsTableBody");
  if (!tb) return;
  if (!state.dbLogsCache.length) {
    tb.innerHTML = '<tr><td colspan="5" class="muted">No MongoDB activity records match this filter.</td></tr>';
    return;
  }
  tb.innerHTML = state.dbLogsCache.map((l) => {
    const badgeCls = l.level === "error" ? "b-red" : l.level === "warn" ? "b-amber" : l.category === "TOKEN" || l.category === "PASSWORD" ? "b-purple" : "b-cyan";
    return "<tr>" +
      '<td class="mono" style="white-space:nowrap;">' + esc(new Date(l.timestamp).toLocaleString()) + "</td>" +
      '<td><span class="badge ' + badgeCls + '">' + esc(l.category) + "</span></td>" +
      '<td class="mono">' + esc(l.action) + "</td>" +
      '<td class="mono muted">' + esc(l.actor || "system") + (l.ip ? (" · " + esc(l.ip)) : "") + "</td>" +
      '<td style="word-break:break-word;">' + esc(l.message) + "</td>" +
    "</tr>";
  }).join("");
}

async function loadMongoErrorLogs() {
  try {
    const r = await api("/api/errors?limit=100");
    state.dbErrorsCache = r.errors || [];
    const tb = $("dbErrorsTableBody");
    if (!tb) return;
    if (!state.dbErrorsCache.length) {
      tb.innerHTML = '<tr><td colspan="5" class="muted">Zero errors recorded in MongoDB! System is healthy.</td></tr>';
      return;
    }
    tb.innerHTML = state.dbErrorsCache.map((e) =>
      "<tr>" +
        '<td class="mono" style="white-space:nowrap;">' + esc(new Date(e.timestamp).toLocaleString()) + "</td>" +
        '<td><span class="badge b-amber">' + esc(String(e.source || "hub").toUpperCase()) + "</span></td>" +
        '<td><span class="badge b-red">' + esc(e.statusCode) + "</span></td>" +
        '<td class="mono muted">' + esc((e.method ? (e.method + " ") : "") + (e.path || "-")) + (e.ip ? (" · " + esc(e.ip)) : "") + "</td>" +
        '<td style="word-break:break-word;"><div>' + esc(e.message) + '</div><div class="mono muted" style="font-size:10.5px;">' + esc(e.code || "") + (e.correlationId ? (" · " + esc(e.correlationId)) : "") + "</div></td>" +
      "</tr>"
    ).join("");
  } catch (e) {
    if ($("dbErrorsTableBody")) $("dbErrorsTableBody").innerHTML = '<tr><td colspan="5" class="muted">Failed to load errors: ' + esc(e.message) + "</td></tr>";
  }
}

function switchLogSource(src) {
  state.logSource = src;
  document.querySelectorAll("#logSourceChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.logsrc === src));
  if ($("logsDbPanel")) $("logsDbPanel").classList.toggle("hidden", src !== "db");
  if ($("logsErrPanel")) $("logsErrPanel").classList.toggle("hidden", src !== "errors");
  if ($("logsSsePanel")) $("logsSsePanel").classList.toggle("hidden", src !== "sse");
  if ($("clearMongoErrorsBtn")) $("clearMongoErrorsBtn").classList.toggle("hidden", src !== "errors");
  if ($("toggleSseBtn")) $("toggleSseBtn").classList.toggle("hidden", src !== "sse");
  if ($("clearAuditBtn")) $("clearAuditBtn").classList.toggle("hidden", src !== "sse");
  if (src === "db") loadMongoAuditLogs();
  else if (src === "errors") loadMongoErrorLogs();
  else _origLoadLogs();
}

document.querySelectorAll("#logSourceChips .chip").forEach((c) => {
  c.addEventListener("click", () => switchLogSource(c.dataset.logsrc));
});
document.querySelectorAll("#dbLogCatChips .chip").forEach((c) => {
  c.addEventListener("click", () => {
    document.querySelectorAll("#dbLogCatChips .chip").forEach((x) => x.classList.remove("active"));
    c.classList.add("active");
    state.dbLogCat = c.dataset.dbcat;
    loadMongoAuditLogs();
  });
});
if ($("dbLogSearchInput")) $("dbLogSearchInput").addEventListener("input", () => loadMongoAuditLogs());
if ($("refreshMongoLogsBtn")) $("refreshMongoLogsBtn").addEventListener("click", () => { loadMongoDbOverview(); switchLogSource(state.logSource); toast("MongoDB records refreshed!"); });
if ($("clearMongoErrorsBtn")) $("clearMongoErrorsBtn").addEventListener("click", () => {
  askConfirm({
    title: "Clear MongoDB Error Logs?",
    message: "Deletes stored error records for your account from MongoDB.",
    btnText: "Clear Errors",
    onConfirm: async () => {
      try { await api("/api/errors", { method: "DELETE" }); toast("MongoDB error logs cleared!"); loadMongoDbOverview(); loadMongoErrorLogs(); }
      catch (e) { toast(e.message, true); }
    }
  });
});

const _origLoadLogs = loadLogs;
loadLogs = async function () {
  await loadMongoDbOverview();
  switchLogSource(state.logSource || "db");
};


// ==============================================================================
// v3.0.0 UI/UX OVERHAUL: SUBNAV, ONBOARDING, DOCTOR, WATERFALL, COLD-START & RAF THROTTLE
// ==============================================================================
document.addEventListener("click", (e) => {
  const sub = e.target.closest('[data-action="subnav-tab"]');
  if (sub && sub.dataset.tab) switchTab(sub.dataset.tab);
});

// RAF-throttled telemetry rendering so SSE bursts never jank mobile browsers
let _rafPending = false;
const _v27RenderTopbar = renderTopbarAndViews;
renderTopbarAndViews = function () {
  if (_rafPending) return;
  _rafPending = true;
  requestAnimationFrame(() => {
    _rafPending = false;
    _v27RenderTopbar();
    renderOnboardingChecklist();
    const active = getActiveNode();
    if (active && active.latency && Array.isArray(active.latency.waterfalls)) {
      renderLatencyWaterfall(active.latency.waterfalls);
    }
  });
};

function renderOnboardingChecklist() {
  const card = $("onboardingCard");
  if (!card) return;
  try { if (localStorage.getItem("rr_onb_hidden") === "1") { card.classList.add("hidden"); return; } } catch {}
  const active = getActiveNode();
  const hasNode = state.nodes.length > 0;
  const isOnline = Boolean(active && active.online);
  const hasToken = (state.tokens && state.tokens.length > 0) || Boolean(active && active.activeAppConnections > 0);
  const hasTraffic = Boolean(active && active.latency && active.latency.totalRequests > 0);
  const steps = [
    { done: hasNode, title: "1. Link Android Phone or PC", desc: hasNode ? ("Linked: " + active.nodeName) : "Run: npm install -g redrelay", btn: hasNode ? null : { label: "Guide", act: "link" } },
    { done: isOnline, title: "2. Edge Node Online (WSS Uplink)", desc: isOnline ? "Live & Connected" : "Start agent: redrelay start", btn: null },
    { done: hasToken, title: "3. Generate Single REDRELAY_URI", desc: "Create a scoped token for .env", btn: hasToken ? null : { label: "+ Create URI", act: "uri" } },
    { done: hasTraffic, title: "4. Verify Live Redis Traffic", desc: hasTraffic ? (active.latency.totalRequests + " commands relayed") : "Run Connection Doctor or send a command", btn: hasTraffic ? null : { label: "Run Doctor", act: "doctor" } }
  ];
  const doneCount = steps.filter((s) => s.done).length;
  if (doneCount === 4) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");
  $("onbPctBadge").textContent = doneCount + "/4";
  $("onbStepsList").innerHTML = steps.map((s) =>
    '<div class="step-item ' + (s.done ? "done" : "") + '">' +
      '<div><strong>' + (s.done ? "✓ " : "○ ") + esc(s.title) + '</strong><div class="muted" style="font-size:12px;">' + esc(s.desc) + "</div></div>" +
      (s.btn ? '<button type="button" class="btn btn-cyan btn-xs" data-onb-act="' + esc(s.btn.act) + '">' + esc(s.btn.label) + "</button>" : '<span class="badge ' + (s.done ? "b-green" : "b-amber") + '">' + (s.done ? "DONE" : "NEXT") + "</span>") +
    "</div>"
  ).join("");
}

if ($("dismissOnbBtn")) {
  $("dismissOnbBtn").addEventListener("click", () => {
    try { localStorage.setItem("rr_onb_hidden", "1"); } catch {}
    $("onboardingCard").classList.add("hidden");
  });
}

function renderLatencyWaterfall(samples) {
  const box = $("waterfallListBox");
  if (!box) return;
  if (!Array.isArray(samples) || !samples.length) {
    box.innerHTML = '<div class="muted" style="font-size:12.5px;">No recent requests yet — click <strong>Run Doctor</strong> or run a CLI command.</div>';
    return;
  }
  box.innerHTML = samples.slice(0, 5).map((s) => {
    const total = Math.max(0.5, Number(s.hub_agent_rtt_ms || 0));
    const hub = Number(s.hub_processing_ms || 0);
    const red = Number(s.redis_ms || 0);
    const ag = Math.max(0, Number(s.agent_processing_ms || 0) - red);
    const net = Math.max(0, total - hub - ag - red);
    const pHub = Math.max(3, Math.round((hub / total) * 100));
    const pNet = Math.max(5, Math.round((net / total) * 100));
    const pAg = Math.max(2, Math.round((ag / total) * 100));
    const pRed = Math.max(3, 100 - pHub - pNet - pAg);
    return '<div class="wf-row">' +
      '<div class="flex justify-between items-center mono" style="font-size:11.5px;">' +
        '<span><span class="badge ' + (s.ok ? "b-green" : "b-red") + '">' + esc(s.opType) + '</span> ' + (s.fromCache ? '<span class="badge b-cyan">FAST CACHE</span>' : "") + '</span>' +
        '<strong>' + total.toFixed(1) + 'ms</strong>' +
      '</div>' +
      '<div class="wf-track">' +
        '<div class="wf-seg-hub" style="width:' + pHub + '%" title="Hub: ' + hub + 'ms"></div>' +
        '<div class="wf-seg-net" style="width:' + pNet + '%" title="Network: ' + net.toFixed(1) + 'ms"></div>' +
        '<div class="wf-seg-ag" style="width:' + pAg + '%" title="Agent: ' + ag.toFixed(1) + 'ms"></div>' +
        '<div class="wf-seg-red" style="width:' + pRed + '%" title="Redis: ' + red + 'ms"></div>' +
      '</div>' +
      '<div class="muted mono" style="font-size:10.5px;margin-top:4px;">Hub ' + hub.toFixed(1) + 'ms · Net ' + net.toFixed(1) + 'ms · Agent ' + ag.toFixed(1) + 'ms · Redis ' + red.toFixed(1) + 'ms</div>' +
    '</div>';
  }).join("");
}

async function runConnectionDoctor() {
  if (!state.activeNodeId) return toast("Select or link a node first", true);
  const btn = $("runDoctorBtn");
  if (btn) { btn.disabled = true; btn.textContent = "Checking..."; }
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/doctor", { method: "POST" });
    if ($("docScoreBadge")) {
      $("docScoreBadge").textContent = r.score + "% HEALTH";
      $("docScoreBadge").className = "badge " + (r.score >= 85 ? "b-green" : r.score >= 60 ? "b-amber" : "b-red");
    }
    const checksHtml = (r.checks || []).map((c) =>
      '<div class="spec-row"><span>' + (c.ok ? "✅ " : "⚠️ ") + esc(c.label) + '</span><strong class="mono" style="color:' + (c.ok ? "var(--green)" : "var(--amber)") + ';">' + esc(c.detail) + "</strong></div>"
    ).join("");
    const fixHtml = (r.fixes && r.fixes.length)
      ? '<div class="alert alert-info mt-8" style="margin-bottom:0;font-size:12px;"><strong>Recommended Fixes:</strong><br/>' + r.fixes.map((f) => "• " + esc(f)).join("<br/>") + "</div>"
      : '<div class="alert alert-ok mt-8" style="margin-bottom:0;font-size:12px;">All checks passed — your edge Redis node is healthy!</div>';
    $("doctorChecksBox").innerHTML = checksHtml + fixHtml;
    if (r.latency && r.latency.waterfalls) renderLatencyWaterfall(r.latency.waterfalls);
  } catch (e) {
    $("doctorChecksBox").innerHTML = '<div class="alert alert-err">' + esc(e.message) + "</div>";
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "⚡ Run Doctor"; }
  }
}

if ($("runDoctorBtn")) $("runDoctorBtn").addEventListener("click", runConnectionDoctor);
if ($("refreshWaterfallBtn")) $("refreshWaterfallBtn").addEventListener("click", async () => {
  if (!state.activeNodeId) return;
  try {
    const r = await api("/api/nodes/" + encodeURIComponent(state.activeNodeId) + "/performance");
    renderLatencyWaterfall((r.latency && r.latency.waterfalls) || []);
  } catch {}
});

// Honest Hub Cold-Start Detector during initial boot
const _origInit = init;
init = async function () {
  const wakeTimer = setTimeout(() => { if ($("hubWakeBanner")) $("hubWakeBanner").classList.remove("hidden"); }, 2200);
  try { await _origInit(); }
  finally { clearTimeout(wakeTimer); if ($("hubWakeBanner")) $("hubWakeBanner").classList.add("hidden"); }
};

init();


