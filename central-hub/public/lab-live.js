"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const reducedMotion = Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  const tzName = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
  })();

  const timeFmt = (() => {
    try {
      return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch { return null; }
  })();

  const numFmt = new Intl.NumberFormat();

  const state = {
    snap: null,
    sse: null,
    pollTimer: null,
    sseRetryTimer: null,
    clockTimer: null,
    uptimeBaseSec: 0,
    uptimeSyncAtMs: 0,
    lastEventAtMs: 0,
    mode: "connecting", // sse | polling | connecting
    rafId: null,
    animated: {
      health: 100,
      ops: 0,
      conns: 0,
      users: 0,
      kbps: 0,
      payload: 0
    },
    targets: {
      health: 100,
      ops: 0,
      conns: 0,
      users: 0,
      kbps: 0,
      payload: 0
    },
    hoverIdx: -1
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const pad = (n) => (n < 10 ? "0" + n : String(n));
    return (d > 0 ? d + "d " : "") + pad(h) + ":" + pad(m) + ":" + pad(r);
  }

  function fmtBytes(bytes) {
    const b = Number(bytes || 0);
    if (b >= 1024 * 1024 * 1024) return (b / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + " MB";
    if (b >= 1024) return (b / 1024).toFixed(1) + " KB";
    return Math.round(b) + " B";
  }

  function fmtLocalTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return timeFmt ? timeFmt.format(d) : d.toISOString().slice(11, 19);
  }

  function setLiveBadge(mode, text) {
    state.mode = mode;
    const pill = $("mcLivePill");
    const lbl = $("mcLiveText");
    if (!pill || !lbl) return;
    pill.className = "mc-live-pill" + (mode === "polling" ? " polling" : (mode === "connecting" ? " connecting" : ""));
    lbl.textContent = text;
  }

  function updateAnimatedNumbers() {
    const keys = ["health", "ops", "conns", "users", "kbps", "payload"];
    let moving = false;
    const factor = reducedMotion ? 1 : 0.24;
    for (const k of keys) {
      const diff = state.targets[k] - state.animated[k];
      if (Math.abs(diff) < 0.05) {
        state.animated[k] = state.targets[k];
      } else {
        state.animated[k] += diff * factor;
        moving = true;
      }
    }

    const hVal = Math.round(state.animated.health);
    const hEl = $("mcHealthScore");
    if (hEl) hEl.textContent = String(hVal);

    const arc = $("mcHealthArc");
    if (arc) {
      const circ = 314.16;
      const pct = Math.max(0, Math.min(100, state.animated.health)) / 100;
      arc.style.strokeDashoffset = String((circ * (1 - pct)).toFixed(2));
    }

    const opsEl = $("mcOpsPerSec");
    if (opsEl) opsEl.textContent = state.animated.ops >= 100 ? numFmt.format(Math.round(state.animated.ops)) : state.animated.ops.toFixed(1);
    const conEl = $("mcActiveConns");
    if (conEl) conEl.textContent = numFmt.format(Math.round(state.animated.conns));
    const usrEl = $("mcActiveUsers");
    if (usrEl) usrEl.textContent = numFmt.format(Math.round(state.animated.users));
    const kbEl = $("mcTrafficKBps");
    if (kbEl) {
      const kbs = state.animated.kbps;
      kbEl.textContent = kbs >= 1024 ? (kbs / 1024).toFixed(2) + " MB/s" : kbs.toFixed(1) + " KB/s";
    }
    const payEl = $("mcAvgPayload");
    if (payEl) payEl.textContent = fmtBytes(state.animated.payload);

    if (moving && !document.hidden) {
      state.rafId = requestAnimationFrame(updateAnimatedNumbers);
    } else {
      state.rafId = null;
    }
  }

  function scheduleNumberTween() {
    if (reducedMotion || document.hidden) {
      updateAnimatedNumbers();
      return;
    }
    if (!state.rafId) {
      state.rafId = requestAnimationFrame(updateAnimatedNumbers);
    }
  }

  function drawWaveform() {
    if (document.hidden) return;
    const canvas = $("mcWaveCanvas");
    if (!canvas || !state.snap) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.round(rect.width || 720));
    const h = 210;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const history = Array.isArray(state.snap.history) ? state.snap.history : [];
    const padL = 36, padR = 12, padT = 16, padB = 24;
    const cw = Math.max(40, w - padL - padR);
    const ch = Math.max(40, h - padT - padB);

    // Subtle gridlines
    ctx.strokeStyle = "rgba(148, 163, 184, 0.12)";
    ctx.lineWidth = 1;
    ctx.font = "10px ui-monospace, monospace";
    ctx.fillStyle = "#64748B";
    for (let i = 0; i <= 4; i++) {
      const y = padT + (ch * i) / 4;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
    }

    if (!history.length) return;
    const maxOps = Math.max(5, ...history.map((d) => Number(d.opsPerSec || 0)));
    const maxKB = Math.max(5, ...history.map((d) => Number(d.totalKBps || 0)));

    ctx.fillText(Math.round(maxOps) + " op/s", 2, padT + 4);
    ctx.fillText("0", 14, padT + ch + 3);

    const n = history.length;
    const xAt = (idx) => n === 1 ? padL + cw : padL + (idx / (n - 1)) * cw;

    const plotSeries = (vals, maxVal, strokeColor, fillTop, fillBot) => {
      const pts = vals.map((v, idx) => ({
        x: xAt(idx),
        y: padT + ch - Math.min(1, Math.max(0, v / maxVal)) * ch
      }));
      ctx.save();
      ctx.beginPath();
      pts.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.lineTo(pts[pts.length - 1].x, padT + ch);
      ctx.lineTo(pts[0].x, padT + ch);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, padT, 0, padT + ch);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, fillBot);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    };

    plotSeries(
      history.map((d) => Number(d.totalKBps || 0)),
      maxKB,
      "#f04455",
      "rgba(240, 68, 85, 0.22)",
      "rgba(240, 68, 85, 0.0)"
    );
    plotSeries(
      history.map((d) => Number(d.opsPerSec || 0)),
      maxOps,
      "#48bdeb",
      "rgba(72, 189, 235, 0.28)",
      "rgba(72, 189, 235, 0.0)"
    );

    if (state.hoverIdx >= 0 && state.hoverIdx < history.length) {
      const pt = history[state.hoverIdx];
      const hx = xAt(state.hoverIdx);
      ctx.strokeStyle = "rgba(232, 238, 247, 0.45)";
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + ch);
      ctx.stroke();
      const tip = $("mcWaveTooltip");
      if (tip) {
        tip.textContent = `${fmtLocalTime(pt.ts)} · ${Number(pt.opsPerSec || 0).toFixed(1)} ops/s · ${Number(pt.totalKBps || 0).toFixed(1)} KB/s · Conns ${pt.activeConnections || 0}`;
        tip.classList.remove("hidden");
      }
    }
  }

  function renderMeshTiers(tiers) {
    const host = $("mcMeshTiers");
    if (!host) return;
    host.textContent = "";
    const list = Array.isArray(tiers) ? tiers : [];
    for (const t of list) {
      const row = el("div", "mc-tier-row");
      const top = el("div", "mc-tier-top");
      top.appendChild(el("span", "mc-tier-name", t.label || t.key));
      top.appendChild(el("span", "mc-tier-meta mono", `${t.sharePct || 0}% · ${t.activeCount || 0} active · ~${Number(t.avgLatencyMs || 0).toFixed(1)}ms`));
      const rail = el("div", "mc-tier-rail");
      const fill = el("div", "mc-tier-fill tier-" + (t.tier || 4));
      fill.style.width = Math.max(4, Math.min(100, Number(t.sharePct || 0))) + "%";
      rail.appendChild(fill);
      if ((t.sharePct || 0) > 0 || (t.activeCount || 0) > 0) {
        rail.appendChild(el("span", "mc-tier-pulse"));
      }
      row.appendChild(top);
      row.appendChild(rail);
      host.appendChild(row);
    }
  }

  function renderTrafficAndPayload(snap) {
    const tr = snap.traffic || {};
    const lat = tr.latencyMs || {};
    const p50 = Number(lat.p50 || 0), p95 = Number(lat.p95 || 0), p99 = Number(lat.p99 || 0);
    const latScale = Math.max(20, p99 * 1.15);

    if ($("mcLatP50")) $("mcLatP50").textContent = p50.toFixed(1) + " ms";
    if ($("mcLatP95")) $("mcLatP95").textContent = p95.toFixed(1) + " ms";
    if ($("mcLatP99")) $("mcLatP99").textContent = p99.toFixed(1) + " ms";
    if ($("mcLatP50Bar")) $("mcLatP50Bar").style.width = Math.min(100, (p50 / latScale) * 100) + "%";
    if ($("mcLatP95Bar")) $("mcLatP95Bar").style.width = Math.min(100, (p95 / latScale) * 100) + "%";
    if ($("mcLatP99Bar")) $("mcLatP99Bar").style.width = Math.min(100, (p99 / latScale) * 100) + "%";

    if ($("mcErr429Badge")) {
      $("mcErr429Badge").textContent = `Err ${Number(tr.errorRatePct || 0).toFixed(2)}% · 429 ${Number(tr.rateLimit429Pct || 0).toFixed(2)}%`;
    }

    const totalB = Math.max(1, Number(tr.totalBytesIn || 0) + Number(tr.totalBytesOut || 0));
    const inPct = Math.round((Number(tr.totalBytesIn || 0) / totalB) * 100);
    if ($("mcIngressBar")) $("mcIngressBar").style.width = inPct + "%";
    if ($("mcEgressBar")) $("mcEgressBar").style.width = (100 - inPct) + "%";
    if ($("mcInOutLabel")) $("mcInOutLabel").textContent = `${fmtBytes(tr.totalBytesIn || 0)} in · ${fmtBytes(tr.totalBytesOut || 0)} out`;
    if ($("mcRrm1RatioLabel")) $("mcRrm1RatioLabel").textContent = `RRM1 Encrypted ${Number(tr.rrm1EncryptionPct || 100).toFixed(1)}%`;

    const bucketsHost = $("mcPayloadBuckets");
    if (bucketsHost) {
      bucketsHost.textContent = "";
      const pb = tr.payloadBuckets || {};
      const items = [
        ["<= 256B", pb.b256 || 0],
        ["256B–1KB", pb.b1k || 0],
        ["1KB–4KB", pb.b4k || 0],
        ["4KB–16KB+", pb.b16kPlus || 0]
      ];
      for (const [label, val] of items) {
        const card = el("div", "mc-bucket-card");
        card.appendChild(el("span", "mc-bucket-label", label));
        card.appendChild(el("span", "mc-bucket-val mono", numFmt.format(val)));
        bucketsHost.appendChild(card);
      }
    }
  }

  function renderServersAndFleet(snap) {
    const srv = snap.servers || {};
    const strip = $("mcServersStrip");
    if (strip) {
      strip.textContent = "";
      const cards = [
        {
          name: "Central Hub",
          state: srv.hub ? srv.hub.status : "ACTIVE",
          cls: srv.hub && srv.hub.status === "ACTIVE" ? "" : "fail",
          meta: `${(srv.hub && srv.hub.region) || "global"} · ${Number((srv.hub && srv.hub.p50LatencyMs) || 0).toFixed(1)}ms`
        },
        {
          name: "Database Engine",
          state: srv.database ? srv.database.status : "STANDBY",
          cls: srv.database && srv.database.status === "ACTIVE" ? "" : "warn",
          meta: srv.database && srv.database.pingMs != null ? `Ping ${srv.database.pingMs}ms` : "Pooled"
        },
        {
          name: "Reliability Lab",
          state: srv.reliabilityLab && srv.reliabilityLab.connected ? "WSS LIVE" : (srv.reliabilityLab && srv.reliabilityLab.configured ? "STANDBY" : "BUILTIN"),
          cls: srv.reliabilityLab && srv.reliabilityLab.connected ? "" : "warn",
          meta: (srv.reliabilityLab && srv.reliabilityLab.running) ? "Run Active" : "Ready"
        },
        {
          name: "Global Federation",
          state: srv.federation && srv.federation.enabled ? "FEDERATED" : "STANDALONE",
          cls: srv.federation && srv.federation.enabled ? "" : "warn",
          meta: `${(srv.federation && srv.federation.unlockedRegionsCount) || 0} peer regions`
        }
      ];
      for (const c of cards) {
        const card = el("div", "mc-srv-card");
        card.appendChild(el("span", "mc-srv-name", c.name));
        card.appendChild(el("span", "mc-srv-state " + c.cls, c.state));
        card.appendChild(el("span", "mc-srv-meta mono", c.meta));
        strip.appendChild(card);
      }
    }

    const platHost = $("mcPlatformBars");
    if (platHost) {
      platHost.textContent = "";
      const p = (snap.connections && snap.connections.platforms) || {};
      const rows = [
        ["Android APK", p.androidApk || 0, "emerald"],
        ["CLI Agent", p.cli || 0, "cyan"],
        ["Termux ARM64", p.termux || 0, "amber"],
        ["Docker / Cloud", (p.docker || 0) + (p.cloud || 0), "rose"]
      ];
      const maxP = Math.max(1, ...rows.map((r) => r[1]));
      for (const [lbl, cnt, tone] of rows) {
        const rEl = el("div", "mc-plat-row");
        const top = el("div", "mc-plat-top");
        top.appendChild(el("span", "", lbl));
        top.appendChild(el("span", "mono", String(cnt)));
        const bar = el("div", "mc-bar");
        const fill = el("div", "mc-bar-fill " + tone);
        fill.style.width = cnt > 0 ? Math.max(8, Math.round((cnt / maxP) * 100)) + "%" : "0%";
        bar.appendChild(fill);
        rEl.appendChild(top);
        rEl.appendChild(bar);
        platHost.appendChild(rEl);
      }
    }

    const clustHost = $("mcRelayClusters");
    if (clustHost) {
      clustHost.textContent = "";
      const clusters = Array.isArray(srv.relayClusters) ? srv.relayClusters : [];
      if (!clusters.length) {
        clustHost.appendChild(el("div", "mc-cluster-item", "No regional relays registered yet — Hub WSS Tier 4 active"));
      } else {
        for (const cl of clusters) {
          const item = el("div", "mc-cluster-item");
          const left = el("div", "mc-cluster-left");
          left.appendChild(el("span", "mc-cluster-reg mono", `${cl.regionCode || "global"} (${cl.continent || "GL"})`));
          const clsTone = cl.state === "DRAINING" ? " draining" : (cl.state === "QUARANTINED" ? " quarantined" : "");
          left.appendChild(el("span", "mc-cluster-tag" + clsTone, `${cl.type || "official"} · ${cl.state || "ACTIVE"}`));
          item.appendChild(left);
          const rttStr = cl.avgRttMs != null ? `${cl.avgRttMs}ms` : "—";
          item.appendChild(el("span", "mono mc-tier-meta", `${cl.relayCount || 0} nodes · ${cl.activeTunnels || 0} tun · ${rttStr}`));
          clustHost.appendChild(item);
        }
      }
    }
  }

  function renderApiMatrix(list) {
    const host = $("mcApiMatrix");
    if (!host) return;
    host.textContent = "";
    for (const api of list || []) {
      const row = el("div", "mc-api-row");
      const top = el("div", "mc-api-top");
      const title = el("div", "mc-api-title");
      const dotCls = api.status === "incident" ? " incident" : (api.status === "degraded" ? " degraded" : "");
      title.appendChild(el("span", "mc-api-dot" + dotCls));
      title.appendChild(el("span", "", api.name));
      top.appendChild(title);
      top.appendChild(el("span", "mc-api-stats mono", `${Number(api.successRatePct || 100).toFixed(1)}% · p50 ${Number(api.p50Ms || 0).toFixed(1)}ms · p95 ${Number(api.p95Ms || 0).toFixed(1)}ms`));

      const spark = el("div", "mc-spark");
      for (const b of api.sparkline || []) {
        const cls = b.status === "down" ? " down" : (b.status === "degraded" ? " degraded" : "");
        const bar = el("span", "mc-spark-bar" + cls);
        bar.title = `Uptime ${b.uptimePct}% · P95 ${b.p95Ms}ms · Req ${b.requests}`;
        spark.appendChild(bar);
      }
      row.appendChild(top);
      row.appendChild(spark);
      host.appendChild(row);
    }
  }

  function renderTestsAndProbes(tests) {
    const pHost = $("mcProbesRow");
    if (pHost) {
      pHost.textContent = "";
      for (const p of (tests && tests.probes) || []) {
        const card = el("div", "mc-probe-card");
        const left = el("div");
        left.appendChild(el("div", "mc-probe-name", p.name));
        left.appendChild(el("div", "mc-probe-det mono", p.detail || ""));
        const right = el("div", "mc-probe-right");
        const stCls = p.status === "PASS" ? "pass" : (p.status === "WARN" ? "warn" : "fail");
        right.appendChild(el("span", "mc-badge " + stCls, p.status));
        right.appendChild(el("span", "mc-probe-lat mono", `${Number(p.latencyMs || 0).toFixed(1)}ms`));
        card.appendChild(left);
        card.appendChild(right);
        pHost.appendChild(card);
      }
    }

    const cHost = $("mcConformanceGrid");
    if (cHost) {
      cHost.textContent = "";
      for (const s of (tests && tests.suites) || []) {
        const card = el("div", "mc-conf-card");
        const top = el("div", "mc-conf-top");
        top.appendChild(el("span", "", s.name));
        const st = String(s.status || "PASS").toUpperCase();
        const stCls = st === "PASS" ? "pass" : (st === "PARTIAL" || st === "WARN" ? "warn" : "fail");
        top.appendChild(el("span", "mc-badge " + stCls, st));
        const meta = el("div", "mc-conf-meta mono");
        meta.appendChild(el("span", "", `${s.source || "v3.4.0"} · ${s.passed || 0} passed` + (s.failed ? `, ${s.failed} failed` : "")));
        meta.appendChild(el("span", "", fmtLocalTime(s.verifiedAt)));
        const bar = el("div", "mc-bar");
        const fill = el("div", "mc-bar-fill " + (stCls === "pass" ? "emerald" : (stCls === "warn" ? "amber" : "rose")));
        const total = Math.max(1, Number(s.passed || 0) + Number(s.failed || 0) + Number(s.skipped || 0));
        fill.style.width = Math.round((Number(s.passed || 0) / total) * 100) + "%";
        bar.appendChild(fill);
        card.appendChild(top);
        card.appendChild(meta);
        card.appendChild(bar);
        cHost.appendChild(card);
      }
    }
  }

  function applySnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    state.snap = snap;
    state.uptimeBaseSec = Number(snap.uptimeSec || 0);
    state.uptimeSyncAtMs = Date.now();

    if ($("mcRegionPill")) $("mcRegionPill").textContent = `Region: ${snap.region || "global"} (${snap.continent || "GL"})`;
    if ($("mcTimezonePill")) $("mcTimezonePill").textContent = `${tzName} · ${fmtLocalTime(snap.generatedAt)}`;

    const h = snap.health || {};
    const ops = snap.ops || {};
    const conn = snap.connections || {};
    const usr = snap.activeUsers || {};
    const tr = snap.traffic || {};

    state.targets.health = Number(h.score != null ? h.score : 100);
    state.targets.ops = Number(ops.opsPerSec || 0);
    state.targets.conns = Number(conn.totalActive || 0);
    state.targets.users = Number(usr.online || 0);
    state.targets.kbps = Number(tr.totalKBps || 0);
    state.targets.payload = Number(tr.avgPayloadBytes || 0);

    const tone = h.status === "Operational" ? "emerald" : (h.status === "Degraded" ? "amber" : "rose");
    if ($("mcHealthArc")) $("mcHealthArc").setAttribute("class", "mc-ring-progress " + tone);
    if ($("mcHealthStatus")) {
      $("mcHealthStatus").className = "mc-health-status " + tone;
      $("mcHealthStatus").textContent = h.status || "Operational";
    }
    if ($("mcHealthSub")) {
      $("mcHealthSub").textContent = h.dbConnected ? `MongoDB ${h.dbPingMs != null ? h.dbPingMs + "ms" : "OK"} · All Probes Live` : "DB Standby · Hub Mesh Live";
    }

    if ($("mcOpsSub")) $("mcOpsSub").textContent = `Peak: ${Number(ops.peakOpsPerSec || 0).toFixed(1)} · Total: ${numFmt.format(ops.totalOps || 0)}`;
    if ($("mcActiveConnsSub")) $("mcActiveConnsSub").textContent = `Clients: ${conn.sdkClients || 0} · Nodes: ${conn.edgeNodes || 0}`;
    if ($("mcActiveUsersSub")) $("mcActiveUsersSub").textContent = `Registered: ${numFmt.format(usr.totalRegistered || 0)}`;
    if ($("mcTrafficSub")) $("mcTrafficSub").textContent = `In: ${Number(tr.ingressKBps || 0).toFixed(1)} · Out: ${Number(tr.egressKBps || 0).toFixed(1)} KB/s`;
    if ($("mcAvgPayloadSub")) $("mcAvgPayloadSub").textContent = `P50: ${Number((tr.latencyMs && tr.latencyMs.p50) || 0).toFixed(1)}ms · RRM1: ${Number(tr.rrm1EncryptionPct || 100).toFixed(0)}%`;
    if ($("mcRelaysCount")) $("mcRelaysCount").textContent = `${conn.activeRelays || 0} / ${conn.totalRelays || 0}`;
    if ($("mcRelaysSub")) $("mcRelaysSub").textContent = `Fed Regions: ${conn.federatedRegions || 0}`;

    scheduleNumberTween();
    drawWaveform();
    renderMeshTiers(snap.meshTiers);
    renderTrafficAndPayload(snap);
    renderServersAndFleet(snap);
    renderApiMatrix(snap.apiHealth);
    renderTestsAndProbes(snap.tests);
  }

  async function fetchSnapshotOnce() {
    const t0 = performance.now();
    try {
      const res = await fetch("/api/public/lab/snapshot", { cache: "no-store" });
      if (!res.ok) return false;
      const data = await res.json();
      if ($("mcTickLatency")) $("mcTickLatency").textContent = Math.max(1, Math.round(performance.now() - t0)) + " ms";
      applySnapshot(data);
      return true;
    } catch {
      return false;
    }
  }

  function startPollingFallback() {
    setLiveBadge("polling", "POLLING 3s");
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => {
      if (!document.hidden) fetchSnapshotOnce();
    }, 3000);
    if (!state.sseRetryTimer) {
      state.sseRetryTimer = setInterval(() => {
        if (!state.sse && !document.hidden) connectSse();
      }, 15000);
    }
  }

  function stopPollingFallback() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.sseRetryTimer) { clearInterval(state.sseRetryTimer); state.sseRetryTimer = null; }
  }

  function connectSse() {
    if (typeof EventSource === "undefined") {
      startPollingFallback();
      return;
    }
    if (state.sse) {
      try { state.sse.close(); } catch {}
      state.sse = null;
    }
    setLiveBadge("connecting", "CONNECTING");
    const es = new EventSource("/api/public/lab/stream");
    state.sse = es;

    es.onopen = () => {
      stopPollingFallback();
      setLiveBadge("sse", "LIVE SSE");
      state.lastEventAtMs = Date.now();
    };

    es.addEventListener("telemetry", (ev) => {
      try {
        const snap = JSON.parse(ev.data);
        const now = Date.now();
        if (state.lastEventAtMs && $("mcTickLatency")) {
          const dt = now - state.lastEventAtMs;
          $("mcTickLatency").textContent = dt < 10000 ? (dt + " ms") : "2000 ms";
        }
        state.lastEventAtMs = now;
        setLiveBadge("sse", "LIVE SSE");
        applySnapshot(snap);
      } catch {}
    });

    es.onerror = () => {
      try { es.close(); } catch {}
      if (state.sse === es) state.sse = null;
      startPollingFallback();
    };
  }

  // Canvas hover inspector
  const waveCanvas = $("mcWaveCanvas");
  if (waveCanvas) {
    waveCanvas.addEventListener("mousemove", (ev) => {
      if (!state.snap || !Array.isArray(state.snap.history) || !state.snap.history.length) return;
      const rect = waveCanvas.getBoundingClientRect();
      const relX = Math.max(0, Math.min(1, (ev.clientX - rect.left - 36) / Math.max(1, rect.width - 48)));
      state.hoverIdx = Math.min(state.snap.history.length - 1, Math.round(relX * (state.snap.history.length - 1)));
      drawWaveform();
    });
    waveCanvas.addEventListener("mouseleave", () => {
      state.hoverIdx = -1;
      const tip = $("mcWaveTooltip");
      if (tip) tip.classList.add("hidden");
      drawWaveform();
    });
  }

  const recheckBtn = $("mcRecheckBtn");
  if (recheckBtn) {
    recheckBtn.addEventListener("click", () => {
      fetchSnapshotOnce();
    });
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.snap) {
      drawWaveform();
      scheduleNumberTween();
    }
  });

  window.addEventListener("resize", () => {
    if (!document.hidden && state.snap) drawWaveform();
  });

  state.clockTimer = setInterval(() => {
    if (state.uptimeSyncAtMs && $("mcUptimeClock")) {
      const elapsed = Math.floor((Date.now() - state.uptimeSyncAtMs) / 1000);
      $("mcUptimeClock").textContent = fmtUptime(state.uptimeBaseSec + elapsed);
    }
  }, 1000);

  window.addEventListener("beforeunload", () => {
    if (state.sse) { try { state.sse.close(); } catch {} }
    stopPollingFallback();
    if (state.clockTimer) clearInterval(state.clockTimer);
    if (state.rafId) cancelAnimationFrame(state.rafId);
  });

  fetchSnapshotOnce();
  connectSse();
})();
