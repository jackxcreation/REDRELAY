"use strict";

(function () {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);

  const SUITE_META = [
    { key: "compatibility", dataKey: "compatibility", label: "Redis Compatibility" },
    { key: "connection", dataKey: "connection-tests", label: "Connection Reliability" },
    { key: "chaos", dataKey: "chaos-tests", label: "Chaos Testing" },
    { key: "failover", dataKey: "failover-tests", label: "Failover & Recovery" },
    { key: "integrity", dataKey: "integrity-tests", label: "Data Integrity" },
    { key: "sdk", dataKey: "sdk-tests", label: "SDK Consistency" },
    { key: "benchmarks", dataKey: "benchmarks", label: "Performance Benchmarks" }
  ];

  const state = {
    configured: false,
    transport: "unconfigured",
    wsConnected: false,
    sseOpen: false,
    hubHealth: null,
    lastSyncMs: null,
    currentRunId: null,
    currentRun: null,
    currentSummary: null,
    recentRuns: [],
    benchFilter: "all",
    benchSort: { key: "opsPerSec", dir: "desc" },
    compareIds: [],
    openSuites: new Set(),
    openChaos: new Set(),
    canTrigger: false,
    running: false,
    activeRun: null,
    pollTimer: null,
    tickTimer: null,
    sse: null,
    toastTimer: null
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        node.setAttribute(k, String(v));
      }
    }
    return node;
  }

  function fmtMs(val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
    const n = Number(val);
    if (n >= 1000) return (n / 1000).toFixed(2) + " s";
    if (n >= 10) return n.toFixed(1) + " ms";
    return n.toFixed(2) + " ms";
  }

  function fmtInt(val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
    return Math.round(Number(val)).toLocaleString("en-US");
  }

  function fmtOps(val) {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
    const n = Number(val);
    if (n >= 1000) return Math.round(n).toLocaleString("en-US");
    return n.toFixed(1);
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
  }

  function relativeAge(ms) {
    if (!ms) return "Not synced";
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 5) return "Updated just now";
    if (diffSec < 60) return "Updated " + diffSec + "s ago";
    const m = Math.floor(diffSec / 60);
    if (m < 60) return "Updated " + m + "m ago";
    return "Updated " + Math.floor(m / 60) + "h ago";
  }

  function humanizeId(id) {
    return String(id || "")
      .replace(/[-_]+/g, " ")
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  // Strict status rules:
  // FAIL if fail > 0; PARTIAL if fail === 0 and skip > 0; PASS if pass > 0 and fail === 0 and skip === 0; else NOT RUN.
  function deriveStrictStatus(counts) {
    const p = Number(counts && counts.pass) || 0;
    const f = Number(counts && counts.fail) || 0;
    const s = Number(counts && counts.skip) || 0;
    if (f > 0) return "FAIL";
    if (s > 0) return "PARTIAL";
    if (p > 0) return "PASS";
    return "NOT RUN";
  }

  function badgeClassFor(status) {
    const s = String(status || "").toUpperCase();
    if (s === "PASS") return "badge pass";
    if (s === "FAIL") return "badge fail";
    if (s === "PARTIAL" || s === "SKIPPED" || s === "WARN") return "badge partial";
    if (s === "RUNNING" || s === "NOT_IMPLEMENTED") return "badge info";
    return "badge neutral";
  }

  function suiteCardBorder(status) {
    const s = String(status || "").toUpperCase();
    if (s === "FAIL") return " is-fail";
    if (s === "PARTIAL" || s === "SKIPPED") return " is-partial";
    if (s === "PASS") return " is-pass";
    return "";
  }

  function countsFromSummaryEntry(entry) {
    if (!entry || !entry.counts) return { pass: 0, fail: 0, skip: 0 };
    return {
      pass: Number(entry.counts.pass || 0),
      fail: Number(entry.counts.fail || 0),
      skip: Number(entry.counts.skipped || 0)
    };
  }

  function countsFromCases(cases) {
    let pass = 0, fail = 0, skip = 0;
    for (const c of cases || []) {
      const st = String(c.status || "").toUpperCase();
      if (st === "PASS") pass++;
      else if (st === "FAIL") fail++;
      else skip++;
    }
    return { pass, fail, skip };
  }

  function countsFromSummaryTotals(summary) {
    const t = (summary && summary.totals) || {};
    return {
      pass: Number(t.passed || 0),
      fail: Number(t.failed || 0),
      skip: Number(t.skipped || 0) + Number(t.notApplicable || 0) + Number(t.notImplemented || 0)
    };
  }

  function showBanner(msg, tone) {
    const b = $("statusBanner");
    if (!b) return;
    if (!msg) {
      b.className = "lab-banner hidden";
      b.textContent = "";
      return;
    }
    b.textContent = msg;
    b.className = "lab-banner" + (tone ? " " + tone : "");
  }

  function showToast(msg) {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.classList.remove("hidden");
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => t.classList.add("hidden"), 2200);
  }

  // ---------- 3 Distinct Honest Header States ----------
  function renderStreamPill() {
    const pill = $("streamPill");
    const text = $("streamPillText");
    if (!pill || !text) return;
    if (state.configured && state.transport === "wss" && state.wsConnected) {
      pill.className = "status-pill ok";
      text.textContent = state.running ? "WSS LIVE · RUN" : "WSS LIVE";
      pill.title = "Validated WebSocket connection active to Reliability Lab backend";
    } else if (state.configured && (state.transport === "http_fallback" || state.lastSyncMs)) {
      pill.className = "status-pill warn";
      text.textContent = state.running ? "POLLING · RUN" : "POLLING";
      pill.title = "WebSocket inactive; syncing via HTTP polling fallback";
    } else {
      pill.className = "status-pill fail";
      text.textContent = "OFFLINE";
      pill.title = state.configured ? "Lab backend unreachable" : "LAB_SERVICE_URL not configured";
    }
  }

  function renderHubHealthPill() {
    const pill = $("hubHealthPill");
    const text = $("hubHealthText");
    if (!pill || !text) return;
    const h = state.hubHealth;
    if (!h) {
      pill.className = "status-pill neutral";
      text.textContent = "HUB CHECK";
      pill.title = "Checking Central Hub /health";
      return;
    }
    if (h.ok) {
      pill.className = "status-pill ok";
      text.textContent = "HUB HEALTHY";
      const parts = ["Central Hub /health: 200 OK"];
      if (h.version) parts.push("v" + h.version);
      if (typeof h.onlineNodes === "number") parts.push(h.onlineNodes + " nodes online");
      if (typeof h.uptimeSec === "number") parts.push("uptime " + h.uptimeSec + "s");
      pill.title = parts.join(" · ");
    } else if (h.status === "degraded") {
      pill.className = "status-pill warn";
      text.textContent = "HUB DEGRADED";
      pill.title = "Central Hub /health returned degraded status (HTTP 503)";
    } else {
      pill.className = "status-pill fail";
      text.textContent = "HUB OFFLINE";
      pill.title = "Central Hub /health unreachable";
    }
  }

  function updateLastUpdated() {
    const lbl = $("lastUpdatedLabel");
    if (lbl) lbl.textContent = relativeAge(state.lastSyncMs);
  }

  async function checkHubHealth() {
    try {
      const res = await fetch("/health", { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data && data.ok) {
        state.hubHealth = data;
      } else {
        state.hubHealth = { ok: false, status: (data && data.status) || "degraded" };
      }
    } catch {
      state.hubHealth = { ok: false, status: "offline" };
    }
    renderHubHealthPill();
  }

  // ---------- Overview & Metadata ----------
  function renderOverview(summary, runData) {
    if (!summary) return;
    const env = (runData && runData.environment) || summary.environment || {};
    const tc = env.toolchains || {};

    let counts = countsFromSummaryTotals(summary);
    if (runData) {
      let p = 0, f = 0, s = 0;
      for (const sm of SUITE_META) {
        const mod = runData[sm.dataKey];
        if (!mod || !Array.isArray(mod.cases)) continue;
        const mc = countsFromCases(mod.cases);
        p += mc.pass; f += mc.fail; s += mc.skip;
      }
      if (p + f + s > 0) counts = { pass: p, fail: f, skip: s };
    }
    const total = counts.pass + counts.fail + counts.skip;
    const strictOverall = deriveStrictStatus(counts);

    const badge = $("overallStatusBadge");
    badge.className = badgeClassFor(strictOverall);
    badge.textContent = strictOverall === "NOT RUN" ? "NO RUNS" : strictOverall;

    $("metaRunId").textContent = summary.runId || "—";
    $("metaCompleted").textContent = fmtTime(summary.completedAt || summary.startedAt);
    const commitSha = summary.commitSha || summary.gitSha || env.commitSha || env.gitCommit || "";
    if (commitSha) {
      $("metaCommitWrap").classList.remove("hidden");
      $("metaCommit").textContent = String(commitSha).slice(0, 12);
    } else {
      $("metaCommitWrap").classList.add("hidden");
    }
    const osStr = [env.platform, env.arch].filter(Boolean).join("/");
    $("metaEnv").textContent = osStr || "—";
    $("metaNode").textContent = env.nodeVersion || "—";
    const redisVer = tc.redisServer && tc.redisServer.available ? tc.redisServer.version : "Not installed";
    $("metaRedis").textContent = redisVer ? redisVer.replace(/^Redis server\s+/i, "") : "—";
    const mongoVer = tc.mongod && tc.mongod.available ? tc.mongod.version : "";
    if (mongoVer) {
      $("metaMongoWrap").classList.remove("hidden");
      $("metaMongo").textContent = String(mongoVer).replace(/^db version\s+/i, "");
    } else {
      $("metaMongoWrap").classList.add("hidden");
    }
    $("metaDuration").textContent = summary.durationMs != null ? fmtMs(summary.durationMs) : "—";

    const kPass = $("kpiPass");
    kPass.textContent = total > 0 ? (counts.pass + " / " + total) : "0";
    kPass.className = "kpi-value" + (counts.pass > 0 && counts.fail === 0 ? " val-pass" : "");
    $("kpiPassSub").textContent = "Total checks: " + total;

    const kFail = $("kpiFail");
    kFail.textContent = String(counts.fail);
    kFail.className = "kpi-value" + (counts.fail > 0 ? " val-fail" : "");
    $("kpiFailCard").className = "kpi-card" + (counts.fail > 0 ? " is-fail" : "");
    $("kpiFailSub").textContent = counts.fail > 0 ? "Requires investigation" : "Zero failures in run";

    const kSkip = $("kpiSkip");
    kSkip.textContent = String(counts.skip);
    kSkip.className = "kpi-value" + (counts.skip > 0 ? " val-warn" : "");
    $("kpiSkipCard").className = "kpi-card" + (counts.skip > 0 ? " is-warn" : "");

    const workloads = (runData && runData.benchmarks && Array.isArray(runData.benchmarks.workloads))
      ? runData.benchmarks.workloads : [];
    const wsW = workloads.find((w) => /ws/i.test(w.name));
    if (wsW && wsW.latencyMs) {
      $("kpiWsP95").textContent = fmtMs(wsW.latencyMs.p95);
      $("kpiWsOps").textContent = "Throughput: " + fmtOps(wsW.opsPerSec) + " ops/s";
    } else {
      $("kpiWsP95").textContent = "—";
      $("kpiWsOps").textContent = "Throughput: —";
    }
  }

  // ---------- Interactive Test Suite Explorer ----------
  function renderSuites(summary, runData) {
    const host = $("suiteList");
    host.textContent = "";
    const sumMods = (summary && summary.modules) || {};

    let rendered = 0;
    for (const meta of SUITE_META) {
      const modDetail = runData && runData[meta.dataKey];
      const modSum = sumMods[meta.key];
      if (!modDetail && !modSum) continue;
      rendered++;

      const cases = (modDetail && Array.isArray(modDetail.cases)) ? modDetail.cases : [];
      const counts = cases.length ? countsFromCases(cases) : countsFromSummaryEntry(modSum);
      const strictSt = deriveStrictStatus(counts);
      const durMs = (modDetail && modDetail.durationMs != null) ? modDetail.durationMs : (modSum ? modSum.durationMs : null);
      const note = (modDetail && modDetail.note) || (modSum && modSum.note) || "";
      const isOpen = state.openSuites.has(meta.key);

      const card = el("div", "suite-card" + suiteCardBorder(strictSt) + (isOpen ? " open" : ""));
      const trigger = el("button", "suite-trigger");
      trigger.type = "button";
      trigger.setAttribute("aria-expanded", String(isOpen));

      const nameCol = el("div", "suite-name-col");
      nameCol.appendChild(el("span", "suite-title", meta.label));
      if (note) nameCol.appendChild(el("span", "suite-note", note));

      const badge = el("span", badgeClassFor(strictSt), strictSt);

      const countsEl = el("div", "suite-counts");
      countsEl.appendChild(el("span", counts.pass > 0 ? "cnt-pass" : "cnt-muted", counts.pass + " pass"));
      countsEl.appendChild(el("span", counts.fail > 0 ? "cnt-fail" : "cnt-muted", counts.fail + " fail"));
      countsEl.appendChild(el("span", counts.skip > 0 ? "cnt-skip" : "cnt-muted", counts.skip + " skip"));

      const durEl = el("span", "suite-dur", fmtMs(durMs));
      const chev = el("span", "suite-chevron", "▸");
      chev.setAttribute("aria-hidden", "true");

      trigger.append(nameCol, badge, countsEl, durEl, chev);

      const body = el("div", "suite-body" + (isOpen ? "" : " hidden"));
      if (!cases.length) {
        body.appendChild(el("div", "empty-state compact", "Detailed case records not loaded for this suite."));
      } else {
        const list = el("div", "case-list");
        for (const c of cases) {
          const row = el("div", "case-row");
          const top = el("div", "case-top");
          const tw = el("div", "case-title-wrap");
          tw.appendChild(el("span", "case-name", humanizeId(c.id || c.name)));
          if (c.id) tw.appendChild(el("span", "case-id", c.id));

          const mr = el("div", "case-meta-right");
          if (c.durationMs != null) mr.appendChild(el("span", "case-dur", fmtMs(c.durationMs)));
          mr.appendChild(el("span", badgeClassFor(c.status), String(c.status || "UNKNOWN").toUpperCase()));
          top.append(tw, mr);
          row.appendChild(top);

          if (c.detail) {
            row.appendChild(el("div", "case-detail", c.detail));
          }

          const extras = [];
          if (c.objective) extras.push(["Objective", c.objective]);
          if (c.expectedBehavior) extras.push(["Expected", c.expectedBehavior]);
          if (c.actualBehavior) extras.push(["Actual", c.actualBehavior]);
          if (extras.length) {
            const kvg = el("div", "case-kv-grid");
            for (const [k, v] of extras) {
              const kv = el("div", "case-kv");
              kv.appendChild(el("span", "case-k", k));
              kv.appendChild(el("span", "case-v", v));
              kvg.appendChild(kv);
            }
            row.appendChild(kvg);
          }
          list.appendChild(row);
        }
        body.appendChild(list);
      }

      trigger.addEventListener("click", () => {
        const nextOpen = !state.openSuites.has(meta.key);
        if (nextOpen) state.openSuites.add(meta.key);
        else state.openSuites.delete(meta.key);
        card.classList.toggle("open", nextOpen);
        body.classList.toggle("hidden", !nextOpen);
        trigger.setAttribute("aria-expanded", String(nextOpen));
      });

      card.append(trigger, body);
      host.appendChild(card);
    }

    if (!rendered) {
      host.appendChild(el("div", "empty-state", "No test suite results available yet."));
    }
  }

  // ---------- Performance Intelligence Center ----------
  function classifyWorkload(name) {
    const n = String(name || "").toLowerCase();
    if (n.includes("direct_redis") || n.includes("direct")) return "direct";
    if (n.includes("_ws_") || n.includes("ws")) return "ws";
    if (n.includes("http") || n.includes("edge")) return "http";
    return "other";
  }

  function modeLabel(kind) {
    if (kind === "direct") return "Direct Redis";
    if (kind === "ws") return "RedRelay WS";
    if (kind === "http") return "RedRelay HTTP";
    return "Other";
  }

  function modeBadgeClass(kind) {
    if (kind === "direct") return "badge neutral";
    if (kind === "ws") return "badge info";
    if (kind === "http") return "badge partial";
    return "badge neutral";
  }

  function renderThroughputSvg(host, workloads) {
    host.textContent = "";
    if (!workloads.length) {
      host.appendChild(el("div", "empty-state compact", "No workloads match the selected filter."));
      return;
    }
    const maxOps = Math.max(1, ...workloads.map((w) => Number(w.opsPerSec) || 0));
    const rowH = 38;
    const width = 560;
    const height = Math.max(60, workloads.length * rowH + 14);
    const barMaxW = 360;
    const labelW = 190;

    const svg = svgEl("svg", {
      viewBox: `0 0 ${width} ${height}`,
      class: "svg-chart",
      role: "img",
      "aria-label": "Horizontal bar chart of measured throughput in ops per second"
    });

    workloads.forEach((w, i) => {
      const y = i * rowH + 8;
      const ops = Number(w.opsPerSec) || 0;
      const bw = Math.max(3, Math.round((ops / maxOps) * barMaxW));
      const kind = classifyWorkload(w.name);
      const fill = kind === "ws" ? "#48BDEB" : (kind === "http" ? "#E9AD45" : "#20C997");

      const lbl = svgEl("text", { x: 0, y: y + 11, fill: "#94A3B8", "font-size": 11, "font-family": "ui-monospace, Menlo, monospace" });
      lbl.textContent = w.name.length > 26 ? w.name.slice(0, 25) + "…" : w.name;
      svg.appendChild(lbl);

      svg.appendChild(svgEl("rect", { x: labelW, y: y + 2, width: barMaxW, height: 12, rx: 3, fill: "#131E2E" }));
      const bar = svgEl("rect", { x: labelW, y: y + 2, width: bw, height: 12, rx: 3, fill });
      const title = svgEl("title");
      title.textContent = `${w.name}: ${fmtOps(ops)} ops/s`;
      bar.appendChild(title);
      svg.appendChild(bar);

      const val = svgEl("text", { x: labelW + barMaxW - 2, y: y + 27, fill: "#E8EEF7", "font-size": 10.5, "text-anchor": "end", "font-family": "ui-monospace, Menlo, monospace" });
      val.textContent = fmtOps(ops) + " ops/s";
      svg.appendChild(val);
    });

    host.appendChild(svg);
  }

  function renderLatencySvg(host, workloads) {
    host.textContent = "";
    if (!workloads.length) {
      host.appendChild(el("div", "empty-state compact", "No workloads match the selected filter."));
      return;
    }
    const maxLat = Math.max(0.1, ...workloads.map((w) => Number(w.latencyMs && w.latencyMs.p99) || 0));
    const rowH = 44;
    const width = 560;
    const height = Math.max(60, workloads.length * rowH + 14);
    const labelW = 190;
    const barMaxW = 360;

    const svg = svgEl("svg", {
      viewBox: `0 0 ${width} ${height}`,
      class: "svg-chart",
      role: "img",
      "aria-label": "Horizontal bar chart of P50, P95, and P99 latencies in milliseconds"
    });

    workloads.forEach((w, i) => {
      const y = i * rowH + 6;
      const lat = w.latencyMs || {};
      const p50 = Number(lat.p50) || 0;
      const p95 = Number(lat.p95) || 0;
      const p99 = Number(lat.p99) || 0;

      const lbl = svgEl("text", { x: 0, y: y + 12, fill: "#94A3B8", "font-size": 11, "font-family": "ui-monospace, Menlo, monospace" });
      lbl.textContent = w.name.length > 26 ? w.name.slice(0, 25) + "…" : w.name;
      svg.appendChild(lbl);

      const vals = [
        { v: p50, color: "#48BDEB", oy: 0, tag: "P50" },
        { v: p95, color: "#E9AD45", oy: 8, tag: "P95" },
        { v: p99, color: "#F16C75", oy: 16, tag: "P99" }
      ];
      for (const s of vals) {
        svg.appendChild(svgEl("rect", { x: labelW, y: y + s.oy, width: barMaxW, height: 6, rx: 2, fill: "#131E2E" }));
        const bw = Math.max(2, Math.round((s.v / maxLat) * barMaxW));
        const rect = svgEl("rect", { x: labelW, y: y + s.oy, width: bw, height: 6, rx: 2, fill: s.color });
        const title = svgEl("title");
        title.textContent = `${w.name} ${s.tag}: ${fmtMs(s.v)}`;
        rect.appendChild(title);
        svg.appendChild(rect);
      }

      const txt = svgEl("text", { x: labelW + barMaxW - 2, y: y + 34, fill: "#94A3B8", "font-size": 10, "text-anchor": "end", "font-family": "ui-monospace, Menlo, monospace" });
      txt.textContent = `p50 ${fmtMs(p50)} · p95 ${fmtMs(p95)} · p99 ${fmtMs(p99)}`;
      svg.appendChild(txt);
    });

    host.appendChild(svg);
  }

  function sortWorkloads(list) {
    const { key, dir } = state.benchSort;
    const mul = dir === "asc" ? 1 : -1;
    return list.slice().sort((a, b) => {
      let va, vb;
      if (key === "name") { va = String(a.name || ""); vb = String(b.name || ""); return va.localeCompare(vb) * mul; }
      if (key === "mode") { va = modeLabel(classifyWorkload(a.name)); vb = modeLabel(classifyWorkload(b.name)); return va.localeCompare(vb) * mul; }
      if (key === "opsPerSec") { va = Number(a.opsPerSec) || 0; vb = Number(b.opsPerSec) || 0; return (va - vb) * mul; }
      if (key === "errors") { va = Number(a.errors) || 0; vb = Number(b.errors) || 0; return (va - vb) * mul; }
      va = Number((a.latencyMs && a.latencyMs[key]) || 0);
      vb = Number((b.latencyMs && b.latencyMs[key]) || 0);
      return (va - vb) * mul;
    });
  }

  function updateSortHeaders() {
    document.querySelectorAll(".sort-btn[data-sort]").forEach((btn) => {
      const k = btn.getAttribute("data-sort");
      const th = btn.closest("th");
      const ind = btn.querySelector(".sort-ind");
      if (k === state.benchSort.key) {
        if (th) th.setAttribute("aria-sort", state.benchSort.dir === "asc" ? "ascending" : "descending");
        if (ind) ind.textContent = state.benchSort.dir === "asc" ? "▲" : "▼";
      } else {
        if (th) th.setAttribute("aria-sort", "none");
        if (ind) ind.textContent = "";
      }
    });
  }

  function renderBenchmarks(runData) {
    const bench = runData && runData.benchmarks;
    const allWorkloads = (bench && Array.isArray(bench.workloads)) ? bench.workloads : [];
    const baseFiltered = state.benchFilter === "all"
      ? allWorkloads
      : allWorkloads.filter((w) => classifyWorkload(w.name) === state.benchFilter);
    const filtered = sortWorkloads(baseFiltered);
    updateSortHeaders();

    renderThroughputSvg($("throughputChart"), filtered);
    renderLatencySvg($("latencyChart"), filtered);

    const tbody = $("benchTableBody");
    const mHost = $("benchCardsMobile");
    tbody.textContent = "";
    mHost.textContent = "";

    if (!filtered.length) {
      const tr = el("tr");
      const td = el("td", "td-empty", allWorkloads.length ? "No workloads match the active filter." : "No benchmark data in this run.");
      td.colSpan = 7;
      tr.appendChild(td);
      tbody.appendChild(tr);
      mHost.appendChild(el("div", "empty-state compact", allWorkloads.length ? "No workloads match the active filter." : "No benchmark data in this run."));
    } else {
      for (const w of filtered) {
        const kind = classifyWorkload(w.name);
        const lat = w.latencyMs || {};
        const reqs = Number(w.opsRequested) || (Number(w.succeeded || 0) + Number(w.errors || 0));
        const errRate = reqs > 0 ? ((Number(w.errors || 0) / reqs) * 100).toFixed(1) + "%" : "0%";

        const tr = el("tr");
        tr.appendChild(el("td", "wl-cell", w.name));
        const mtd = el("td");
        mtd.appendChild(el("span", modeBadgeClass(kind), modeLabel(kind)));
        tr.appendChild(mtd);
        tr.appendChild(el("td", "num mono", fmtOps(w.opsPerSec)));
        tr.appendChild(el("td", "num mono", fmtMs(lat.p50)));
        tr.appendChild(el("td", "num mono", fmtMs(lat.p95)));
        tr.appendChild(el("td", "num mono", fmtMs(lat.p99)));
        const etd = el("td", "num mono" + (Number(w.errors || 0) > 0 ? " cnt-fail" : ""), `${w.errors || 0} (${errRate})`);
        tr.appendChild(etd);
        tbody.appendChild(tr);

        const mc = el("div", "bench-m-card");
        const mh = el("div", "bench-m-head");
        mh.appendChild(el("div", "bench-m-name", w.name));
        mh.appendChild(el("span", modeBadgeClass(kind), modeLabel(kind)));
        mc.appendChild(mh);
        const mg = el("div", "bench-m-grid");
        for (const [k, v] of [["Ops/s", fmtOps(w.opsPerSec)], ["P50", fmtMs(lat.p50)], ["P95", fmtMs(lat.p95)], ["P99", fmtMs(lat.p99)], ["Errors", String(w.errors || 0)], ["Err rate", errRate]]) {
          const cell = el("div");
          cell.appendChild(el("div", "bench-m-k", k));
          cell.appendChild(el("div", "bench-m-v", v));
          mg.appendChild(cell);
        }
        mc.appendChild(mg);
        mHost.appendChild(mc);
      }
    }

    // Methodology Accordion
    const mBody = $("methodologyBody");
    mBody.textContent = "";
    const cfg = (bench && bench.config) || null;
    const env = (runData && runData.environment) || {};
    if (!cfg && !env.nodeVersion) {
      mBody.appendChild(el("div", "empty-state compact", "Methodology metadata appears once a benchmark run is loaded."));
    } else {
      const grid = el("div", "method-grid");
      const items = [
        ["Operations / Workload", cfg && cfg.ops != null ? String(cfg.ops) : "—"],
        ["Concurrency", cfg && cfg.concurrency != null ? String(cfg.concurrency) : "—"],
        ["Payload Size", cfg && cfg.payloadBytes != null ? cfg.payloadBytes + " B" : "—"],
        ["Warm-up Ops", cfg && cfg.warmup != null ? String(cfg.warmup) : "—"],
        ["Runtime", [env.nodeVersion, env.platform && env.arch ? env.platform + "/" + env.arch : ""].filter(Boolean).join(" · ") || "—"],
        ["Harness Scope", (bench && bench.note) || "Loopback / isolated lab runtime"]
      ];
      for (const [k, v] of items) {
        const it = el("div", "method-item");
        it.appendChild(el("div", "method-k", k));
        it.appendChild(el("div", "method-v", v));
        grid.appendChild(it);
      }
      mBody.appendChild(grid);
      const ul = el("ul", "method-notes");
      ul.appendChild(el("li", null, "Direct Redis workloads execute single-operation SET/GET loops (concurrency 1) against local loopback Redis."));
      ul.appendChild(el("li", null, "RedRelay WS and HTTP workloads execute mixed SET/GET operations through the isolated gateway harness; compare latencies within matching modes."));
      ul.appendChild(el("li", null, "Measurements reflect the lab execution environment and do not claim production internet round-trip latency."));
      mBody.appendChild(ul);
    }
  }

  // ---------- Chaos & Recovery ----------
  function renderChaos(runData) {
    const grid = $("chaosGrid");
    const strip = $("failoverMeasureStrip");
    grid.textContent = "";
    strip.textContent = "";

    const failover = runData && runData["failover-tests"];
    const meas = failover && failover.measurements;
    if (meas && meas.inMemoryRouteFlipRtoMs != null) {
      strip.classList.remove("hidden");
      strip.appendChild(el("span", "status-pill info", "In-memory route flip RTO: " + meas.inMemoryRouteFlipRtoMs + " ms"));
    } else {
      strip.classList.add("hidden");
    }

    const items = [];
    for (const c of (runData && runData["chaos-tests"] && runData["chaos-tests"].cases) || []) {
      items.push(Object.assign({ source: "Chaos" }, c));
    }
    for (const c of (failover && failover.cases) || []) {
      items.push(Object.assign({ source: "Failover" }, c));
    }

    if (!items.length) {
      grid.appendChild(el("div", "empty-state", "No chaos or failover scenarios recorded in this run."));
      return;
    }

    items.forEach((item, idx) => {
      const key = (item.source || "c") + ":" + (item.id || idx);
      const isOpen = state.openChaos.has(key);
      const st = String(item.status || "UNKNOWN").toUpperCase();
      const card = el("article", "chaos-card" + suiteCardBorder(st));

      const trigger = el("button", "chaos-trigger");
      trigger.type = "button";
      trigger.setAttribute("aria-expanded", String(isOpen));

      const left = el("div", "chaos-head-left");
      left.appendChild(el("div", "chaos-name", humanizeId(item.id)));
      left.appendChild(el("div", "chaos-id-line", item.source + " · " + item.id));

      const right = el("div", "chaos-head-right");
      if (item.durationMs != null) right.appendChild(el("span", "case-dur", fmtMs(item.durationMs)));
      right.appendChild(el("span", badgeClassFor(st), st));

      trigger.append(left, right);
      card.appendChild(trigger);

      if (item.recoveryVerified !== undefined || item.dataIntegrityVerified !== undefined || item.injectionMethod) {
        const flags = el("div", "chaos-flags");
        if (item.recoveryVerified !== undefined) {
          flags.appendChild(el("span", item.recoveryVerified ? "badge pass" : "badge neutral", "Recovery: " + (item.recoveryVerified ? "Verified" : "Unverified")));
        }
        if (item.dataIntegrityVerified !== undefined) {
          flags.appendChild(el("span", item.dataIntegrityVerified ? "badge pass" : "badge neutral", "Integrity: " + (item.dataIntegrityVerified ? "Verified" : "Unverified")));
        }
        card.appendChild(flags);
      }

      const body = el("div", "chaos-body" + (isOpen ? "" : " hidden"));
      const fields = [
        ["Objective", item.objective],
        ["Failure / Injection", item.injectionMethod],
        ["Initial State", item.initialState],
        ["Expected Behavior", item.expectedBehavior],
        ["Actual Behavior", item.actualBehavior],
        ["Diagnostic Detail", item.detail],
        ["Limitation", item.source === "Failover" && meas && meas.rpoNote ? meas.rpoNote : null]
      ].filter(([, v]) => v);

      if (!fields.length) {
        body.appendChild(el("div", "case-detail", "No extended diagnostic details returned for this scenario."));
      } else {
        for (const [k, v] of fields) {
          const kv = el("div", "case-kv");
          kv.appendChild(el("span", "case-k", k));
          kv.appendChild(el("span", "case-v", v));
          body.appendChild(kv);
        }
      }

      trigger.addEventListener("click", () => {
        const next = !state.openChaos.has(key);
        if (next) state.openChaos.add(key);
        else state.openChaos.delete(key);
        body.classList.toggle("hidden", !next);
        trigger.setAttribute("aria-expanded", String(next));
      });

      card.appendChild(body);
      grid.appendChild(card);
    });
  }

  // ---------- History Table ----------
  function renderHistory() {
    const tbody = $("historyTableBody");
    const note = $("historyEmptyNote");
    const sel = $("runHistorySelect");
    tbody.textContent = "";

    const runs = state.recentRuns || [];
    if (sel) {
      const prev = sel.value;
      sel.textContent = "";
      if (!runs.length) {
        const opt = el("option", null, "No runs recorded");
        opt.value = "";
        sel.appendChild(opt);
      } else {
        for (const r of runs) {
          const c = countsFromSummaryTotals(r);
          const st = deriveStrictStatus(c);
          const opt = el("option", null, r.runId + " (" + st + ")");
          opt.value = r.runId;
          sel.appendChild(opt);
        }
        if (state.currentRunId && runs.some((r) => r.runId === state.currentRunId)) sel.value = state.currentRunId;
        else if (prev && runs.some((r) => r.runId === prev)) sel.value = prev;
      }
    }

    const stFilter = $("historyStatusFilter").value;
    const textFilter = $("historyDateFilter").value.trim().toLowerCase();

    const filtered = runs.filter((r) => {
      const st = deriveStrictStatus(countsFromSummaryTotals(r));
      if (stFilter !== "ALL" && st !== stFilter) return false;
      if (textFilter) {
        const env = r.environment || {};
        const hay = [r.runId, r.completedAt, r.startedAt, env.platform, env.arch, env.nodeVersion].join(" ").toLowerCase();
        if (!hay.includes(textFilter)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      const tr = el("tr");
      const td = el("td", "td-empty", runs.length ? "No runs match the current filters." : "No historical runs exposed by the Reliability Lab backend yet.");
      td.colSpan = 9;
      tr.appendChild(td);
      tbody.appendChild(tr);
    } else {
      for (const r of filtered) {
        const c = countsFromSummaryTotals(r);
        const st = deriveStrictStatus(c);
        const env = r.environment || {};
        const tr = el("tr", "history-row" + (r.runId === state.currentRunId ? " active-run" : ""));

        const cmpTd = el("td", "cmp-cell");
        const cb = el("input", "cmp-check");
        cb.type = "checkbox";
        cb.checked = state.compareIds.includes(r.runId);
        cb.setAttribute("aria-label", "Compare run " + r.runId);
        cb.addEventListener("click", (e) => {
          e.stopPropagation();
          const idx = state.compareIds.indexOf(r.runId);
          if (idx !== -1) state.compareIds.splice(idx, 1);
          else {
            if (state.compareIds.length >= 2) state.compareIds.shift();
            state.compareIds.push(r.runId);
          }
          renderHistory();
        });
        cmpTd.appendChild(cb);
        tr.appendChild(cmpTd);

        tr.appendChild(el("td", "mono", r.runId));
        tr.appendChild(el("td", "mono", fmtTime(r.completedAt || r.startedAt)));
        const std = el("td");
        std.appendChild(el("span", badgeClassFor(st), st));
        tr.appendChild(std);
        tr.appendChild(el("td", "num mono cnt-pass", String(c.pass)));
        tr.appendChild(el("td", "num mono" + (c.fail > 0 ? " cnt-fail" : " cnt-muted"), String(c.fail)));
        tr.appendChild(el("td", "num mono" + (c.skip > 0 ? " cnt-skip" : " cnt-muted"), String(c.skip)));
        tr.appendChild(el("td", "num mono", fmtMs(r.durationMs)));
        tr.appendChild(el("td", "mono", [env.nodeVersion, env.platform].filter(Boolean).join(" · ") || "—"));
        tr.addEventListener("click", () => {
          loadRunDetail(r.runId);
          $("overview").scrollIntoView({ behavior: "smooth" });
        });
        tbody.appendChild(tr);
      }
    }

    renderComparePanel(runs);

    if (runs.length === 1) {
      note.textContent = "Trend comparison requires at least 2 recorded runs. Currently 1 run is stored in the Lab container.";
      note.classList.remove("hidden");
    } else if (runs.length === 0) {
      note.textContent = "No historical runs available yet. Runs appear automatically after execution.";
      note.classList.remove("hidden");
    } else {
      note.classList.add("hidden");
    }
  }

  function renderComparePanel(runs) {
    const panel = $("historyComparePanel");
    if (!panel) return;
    panel.textContent = "";
    const selected = state.compareIds
      .map((id) => runs.find((r) => r.runId === id))
      .filter(Boolean);
    if (selected.length < 2) {
      panel.classList.add("hidden");
      return;
    }
    const [a, b] = selected;
    const ca = countsFromSummaryTotals(a);
    const cb = countsFromSummaryTotals(b);
    const deltaStr = (n, suffix) => (n > 0 ? "+" : "") + n + (suffix || "");

    panel.classList.remove("hidden");
    const head = el("div", "compare-head");
    head.appendChild(el("div", "compare-title", "Comparing " + a.runId + " → " + b.runId));
    const clearBtn = el("button", "lab-btn compact ghost", "Clear comparison");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => { state.compareIds = []; renderHistory(); });
    head.appendChild(clearBtn);
    panel.appendChild(head);

    const grid = el("div", "compare-grid");
    const metrics = [
      ["Passed", ca.pass + " → " + cb.pass, deltaStr(cb.pass - ca.pass), cb.pass >= ca.pass ? "cnt-pass" : "cnt-fail"],
      ["Failed", ca.fail + " → " + cb.fail, deltaStr(cb.fail - ca.fail), cb.fail <= ca.fail ? "cnt-pass" : "cnt-fail"],
      ["Skipped", ca.skip + " → " + cb.skip, deltaStr(cb.skip - ca.skip), "cnt-skip"],
      ["Duration", fmtMs(a.durationMs) + " → " + fmtMs(b.durationMs), deltaStr(Math.round((Number(b.durationMs || 0) - Number(a.durationMs || 0))), " ms"), "cnt-muted"]
    ];
    for (const [k, v, d, cls] of metrics) {
      const card = el("div", "compare-card");
      card.appendChild(el("div", "compare-k", k));
      card.appendChild(el("div", "compare-v", v));
      card.appendChild(el("div", "compare-d " + cls, d));
      grid.appendChild(card);
    }
    panel.appendChild(grid);
  }

  // ---------- Reports & Doctor / Events ----------
  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildSanitizedHtmlReport() {
    const s = state.currentSummary || {};
    const c = countsFromSummaryTotals(s);
    const md = (state.currentRun && state.currentRun["summary.md"]) || "";
    const rows = SUITE_META.map((m) => {
      const mod = state.currentRun && state.currentRun[m.dataKey];
      if (!mod) return "";
      const mc = countsFromCases(mod.cases || []);
      const st = deriveStrictStatus(mc);
      return `<tr><td>${escapeHtml(m.label)}</td><td>${escapeHtml(st)}</td><td>${mc.pass}</td><td>${mc.fail}</td><td>${mc.skip}</td><td>${escapeHtml(fmtMs(mod.durationMs))}</td></tr>`;
    }).join("");
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>RedRelay Lab Report ${escapeHtml(state.currentRunId || "")}</title></head>`
      + `<body><h1>RedRelay Reliability Lab Report</h1>`
      + `<p>Run ID: <code>${escapeHtml(s.runId || "unknown")}</code> | Completed: ${escapeHtml(fmtTime(s.completedAt || s.startedAt))} | Status: <strong>${escapeHtml(deriveStrictStatus(c))}</strong></p>`
      + `<p>Passed: ${c.pass} | Failed: ${c.fail} | Skipped: ${c.skip} | Duration: ${escapeHtml(fmtMs(s.durationMs))}</p>`
      + `<table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Suite</th><th>Status</th><th>Pass</th><th>Fail</th><th>Skip</th><th>Duration</th></tr></thead><tbody>${rows}</tbody></table>`
      + (md ? `<h2>Markdown Summary</h2><pre>${escapeHtml(md)}</pre>` : "")
      + `</body></html>\n`;
  }

  function renderReportsMeta() {
    const hasRun = Boolean(state.currentRun);
    const hasMd = Boolean(state.currentRun && state.currentRun["summary.md"]);
    const hasId = Boolean(state.currentRunId);
    $("downloadJsonBtn").disabled = !hasRun;
    $("copyJsonBtn").disabled = !hasRun;
    $("downloadMdBtn").disabled = !hasMd;
    $("copyMdBtn").disabled = !hasMd;
    $("downloadHtmlBtn").disabled = !hasRun;
    $("copyRunIdBtn").disabled = !hasId;
    $("copyRefBtn").disabled = !hasId;

    const id = state.currentRunId || "—";
    $("jsonExportMeta").textContent = hasRun ? ("Ready · run-" + id + ".json") : "No run loaded";
    $("mdExportMeta").textContent = hasMd ? ("Ready · run-" + id + ".md") : (hasRun ? "Markdown not included in payload" : "No run loaded");
    $("htmlExportMeta").textContent = hasRun ? ("Ready · run-" + id + ".html") : "No run loaded";
  }

  function renderDoctor(doc) {
    const host = $("doctorList");
    host.textContent = "";
    const checks = (doc && Array.isArray(doc.checks)) ? doc.checks : [];
    if (!checks.length) {
      host.appendChild(el("div", "empty-state compact", "No toolchain doctor checks returned."));
      return;
    }
    for (const chk of checks) {
      const row = el("div", "doctor-row");
      const info = el("div", "doctor-info");
      info.appendChild(el("div", "doctor-id", chk.id));
      if (chk.detail) info.appendChild(el("div", "doctor-detail", chk.detail));
      row.append(info, el("span", badgeClassFor(chk.status), String(chk.status || "UNKNOWN").toUpperCase()));
      host.appendChild(row);
    }
  }

  function appendEvent(ev) {
    const box = $("eventLog");
    if (!box) return;
    const empty = box.querySelector(".log-empty");
    if (empty) empty.remove();
    const ts = ev.ts ? String(ev.ts).slice(11, 19) : "";
    const parts = [ts, ev.type || "event", ev.module || "", ev.status || "", ev.message || ev.error || ""].filter(Boolean);
    box.prepend(el("div", "log-line", parts.join(" | ")));
    while (box.childNodes.length > 60) box.removeChild(box.lastChild);
    const meta = $("streamSummaryMeta");
    if (meta) meta.textContent = "Latest: " + (ev.type || "event") + (ts ? " at " + ts : "");
  }

  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Downloaded " + filename);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast("Copied " + label);
    } catch {
      showToast("Clipboard unavailable — use Download instead");
    }
  }

  // ---------- Data Loading ----------
  async function loadRunDetail(runId) {
    if (!runId) return;
    try {
      const res = await fetch("/api/lab/runs/" + encodeURIComponent(runId), { cache: "no-store" });
      const data = await res.json();
      if (!data || !data.ok || !data.run) return;
      state.currentRunId = runId;
      state.currentRun = data.run;
      state.currentSummary = data.run.summary || state.currentSummary;
      renderOverview(state.currentSummary, state.currentRun);
      renderSuites(state.currentSummary, state.currentRun);
      renderBenchmarks(state.currentRun);
      renderChaos(state.currentRun);
      renderHistory();
      renderReportsMeta();
    } catch {}
  }

  async function refreshStatus() {
    checkHubHealth();
    try {
      const res = await fetch("/api/lab/status", { cache: "no-store" });
      const data = await res.json();
      state.configured = Boolean(data.configured);
      state.transport = data.transport || "unconfigured";
      state.wsConnected = Boolean(data.wsConnected);
      state.running = Boolean(data.running);
      state.activeRun = data.activeRun || null;
      state.canTrigger = Boolean(data.canTrigger);

      if (state.canTrigger) {
        $("adminControls").classList.remove("hidden");
        $("runBtn").disabled = state.running;
        $("cancelBtn").classList.toggle("hidden", !state.running);
      } else {
        $("adminControls").classList.add("hidden");
      }

      if (!data.configured) {
        renderStreamPill();
        showBanner(data.setupHint || "Reliability Lab backend is not configured on Central Hub.", "warn");
        return;
      }

      if (!data.ok) {
        state.wsConnected = false;
        renderStreamPill();
        showBanner("Reliability Lab backend is currently unreachable (may be waking from sleep): " + (data.error || "HTTP 503"), "error");
        if (data.cachedStatus && data.cachedStatus.latestRun) {
          state.currentSummary = data.cachedStatus.latestRun;
          renderOverview(state.currentSummary, state.currentRun);
          renderSuites(state.currentSummary, state.currentRun);
        }
        return;
      }

      state.lastSyncMs = Date.now();
      updateLastUpdated();
      renderStreamPill();
      showBanner(state.running ? ("Active verification run in progress: " + (state.activeRun && state.activeRun.runId || "starting")) : "", state.running ? "warn" : "");

      state.recentRuns = Array.isArray(data.recentRuns) ? data.recentRuns : [];
      if (data.doctor) renderDoctor(data.doctor);

      if (Array.isArray(data.recentEvents) && data.recentEvents.length) {
        $("eventLog").textContent = "";
        for (const ev of data.recentEvents) appendEvent(ev);
      }

      const targetRunId = (state.currentRunId && state.recentRuns.some((r) => r.runId === state.currentRunId))
        ? state.currentRunId
        : (data.latestRun && data.latestRun.runId);

      if (data.latestRun && (!state.currentSummary || targetRunId === data.latestRun.runId)) {
        state.currentSummary = data.latestRun;
        renderOverview(state.currentSummary, state.currentRun);
        renderSuites(state.currentSummary, state.currentRun);
      }
      renderHistory();

      if (targetRunId) {
        await loadRunDetail(targetRunId);
      } else {
        renderReportsMeta();
      }
    } catch (err) {
      state.wsConnected = false;
      renderStreamPill();
      showBanner("Failed to reach Central Hub Lab bridge: " + (err && err.message ? err.message : String(err)), "error");
    }
  }

  function startStream() {
    if (state.sse) { try { state.sse.close(); } catch {} }
    try {
      state.sse = new EventSource("/api/lab/stream");
      state.sse.onopen = () => { state.sseOpen = true; renderStreamPill(); };
      state.sse.onerror = () => { state.sseOpen = false; state.wsConnected = false; renderStreamPill(); };
      state.sse.addEventListener("transport", (e) => {
        try {
          const d = JSON.parse(e.data);
          state.transport = d.transport || state.transport;
          state.wsConnected = Boolean(d.wsConnected);
          if (typeof d.running === "boolean") state.running = d.running;
          renderStreamPill();
        } catch {}
      });
      state.sse.addEventListener("lab_event", (e) => {
        try {
          const ev = JSON.parse(e.data);
          appendEvent(ev);
          if (ev.type === "run_completed" || ev.type === "run_cancelled" || ev.type === "run_error") {
            refreshStatus();
          }
        } catch {}
      });
    } catch {}
  }

  async function postAdmin(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
      body: JSON.stringify(body || {})
    });
    const data = await res.json();
    if (!res.ok || data.ok === false) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  // ---------- Tooltip System (CSS/JS, zero inline styles? Use CSS positioning via class + transform/left/top? Wait: keep CSP clean!) ----------
  // Using element.style.left/top violates style-src only if inline style attr exists in HTML,
  // or strict CSP. We avoid inline HTML style="" and position via CSSOM only on hover.
  const tooltip = $("labTooltip");
  function showTip(target) {
    const msg = target.getAttribute("data-tip");
    if (!msg || !tooltip) return;
    tooltip.textContent = msg;
    tooltip.classList.remove("hidden");
    const r = target.getBoundingClientRect();
    const tw = tooltip.offsetWidth || 240;
    const th = tooltip.offsetHeight || 60;
    const left = Math.max(10, Math.min(window.innerWidth - tw - 10, r.left + r.width / 2 - tw / 2));
    const top = r.top - th - 8 > 8 ? r.top - th - 8 : r.bottom + 8;
    tooltip.style.left = left + "px";
    tooltip.style.top = top + "px";
  }
  function hideTip() {
    if (tooltip) tooltip.classList.add("hidden");
  }

  document.addEventListener("mouseover", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t) showTip(t);
  });
  document.addEventListener("mouseout", (e) => {
    if (e.target.closest && e.target.closest("[data-tip]")) hideTip();
  });
  document.addEventListener("focusin", (e) => {
    const t = e.target.closest && e.target.closest("[data-tip]");
    if (t) showTip(t);
  });
  document.addEventListener("focusout", (e) => {
    if (e.target.closest && e.target.closest("[data-tip]")) hideTip();
  });

  // ---------- Wire Controls & Navigation ----------
  $("refreshBtn").addEventListener("click", () => {
    refreshStatus();
    showToast("Refreshing lab data…");
  });

  $("runHistorySelect").addEventListener("change", (e) => {
    if (e.target.value) loadRunDetail(e.target.value);
  });

  $("historyStatusFilter").addEventListener("change", renderHistory);
  $("historyDateFilter").addEventListener("input", renderHistory);

  $("expandAllSuitesBtn").addEventListener("click", () => {
    for (const m of SUITE_META) state.openSuites.add(m.key);
    renderSuites(state.currentSummary, state.currentRun);
  });
  $("collapseAllSuitesBtn").addEventListener("click", () => {
    state.openSuites.clear();
    renderSuites(state.currentSummary, state.currentRun);
  });

  document.querySelectorAll("[data-bench-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.benchFilter = btn.getAttribute("data-bench-filter") || "all";
      document.querySelectorAll("[data-bench-filter]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      renderBenchmarks(state.currentRun);
    });
  });

  document.querySelectorAll(".sort-btn[data-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const k = btn.getAttribute("data-sort");
      if (state.benchSort.key === k) {
        state.benchSort.dir = state.benchSort.dir === "asc" ? "desc" : "asc";
      } else {
        state.benchSort.key = k;
        state.benchSort.dir = (k === "name" || k === "mode" || k === "p50" || k === "p95" || k === "p99" || k === "errors") ? "asc" : "desc";
      }
      renderBenchmarks(state.currentRun);
    });
  });

  $("downloadJsonBtn").addEventListener("click", () => {
    if (!state.currentRun) return;
    triggerDownload("redrelay-lab-run-" + (state.currentRunId || "latest") + ".json", JSON.stringify(state.currentRun, null, 2), "application/json");
  });
  $("copyJsonBtn").addEventListener("click", () => {
    if (!state.currentRun) return;
    copyText(JSON.stringify(state.currentRun, null, 2), "JSON report");
  });
  $("downloadMdBtn").addEventListener("click", () => {
    const md = state.currentRun && state.currentRun["summary.md"];
    if (!md) return;
    triggerDownload("redrelay-lab-run-" + (state.currentRunId || "latest") + ".md", md, "text/markdown");
  });
  $("copyMdBtn").addEventListener("click", () => {
    const md = state.currentRun && state.currentRun["summary.md"];
    if (!md) return;
    copyText(md, "Markdown report");
  });
  $("downloadHtmlBtn").addEventListener("click", () => {
    if (!state.currentRun) return;
    triggerDownload("redrelay-lab-run-" + (state.currentRunId || "latest") + ".html", buildSanitizedHtmlReport(), "text/html");
  });
  $("copyRunIdBtn").addEventListener("click", () => {
    if (!state.currentRunId) return;
    copyText(state.currentRunId, "Run ID");
  });
  $("copyRefBtn").addEventListener("click", () => {
    if (!state.currentRunId) return;
    const ref = `RedRelay Reliability Lab run ${state.currentRunId} (${window.location.origin}/lab)`;
    copyText(ref, "report reference");
  });

  // Mobile nav toggle
  const menuBtn = $("mobileMenuBtn");
  const navWrap = $("primaryNavWrap");
  menuBtn.addEventListener("click", () => {
    const open = navWrap.classList.toggle("open");
    menuBtn.setAttribute("aria-expanded", String(open));
  });
  navWrap.querySelectorAll("a[data-section]").forEach((a) => {
    a.addEventListener("click", () => {
      navWrap.classList.remove("open");
      menuBtn.setAttribute("aria-expanded", "false");
    });
  });

  // Active nav highlighting on scroll
  const navLinks = Array.from(document.querySelectorAll(".nav-link[data-section]"));
  if ("IntersectionObserver" in window) {
    const obs = new IntersectionObserver((entries) => {
      const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
      if (!visible) return;
      const id = visible.target.id;
      navLinks.forEach((l) => l.classList.toggle("active", l.getAttribute("data-section") === id));
    }, { rootMargin: "-20% 0px -65% 0px", threshold: [0.1, 0.4] });
    navLinks.forEach((l) => {
      const sec = $(l.getAttribute("data-section"));
      if (sec) obs.observe(sec);
    });
  }

  // Admin buttons (server still enforces requireAuth + isSupportAdmin + CSRF header)
  $("wakeBtn").addEventListener("click", async () => {
    showBanner("Waking Reliability Lab service (cold start can take 20–40s)…", "warn");
    try {
      await postAdmin("/api/lab/wake", {});
      showBanner("Reliability Lab service is awake.", "");
      await refreshStatus();
    } catch (err) {
      showBanner("Wake failed: " + err.message, "error");
    }
  });
  $("runBtn").addEventListener("click", async () => {
    const suites = $("suiteSelect").value;
    $("runBtn").disabled = true;
    try {
      await postAdmin("/api/lab/run", { suites });
      showBanner("Triggered Reliability Lab run (" + suites + "). Streaming events…", "warn");
      await refreshStatus();
    } catch (err) {
      showBanner("Trigger failed: " + err.message, "error");
      $("runBtn").disabled = false;
    }
  });
  $("cancelBtn").addEventListener("click", async () => {
    try {
      await postAdmin("/api/lab/cancel", {});
      await refreshStatus();
    } catch (err) {
      showBanner("Cancel failed: " + err.message, "error");
    }
  });

  // Boot
  refreshStatus();
  startStream();
  if (!document.querySelector('script[src="/lab-live.js"]')) {
    const liveScript = document.createElement("script");
    liveScript.src = "/lab-live.js";
    liveScript.defer = true;
    document.head.appendChild(liveScript);
  }
  state.pollTimer = setInterval(refreshStatus, 15000);
  state.tickTimer = setInterval(updateLastUpdated, 10000);
  window.addEventListener("beforeunload", () => {
    if (state.pollTimer) clearInterval(state.pollTimer);
    if (state.tickTimer) clearInterval(state.tickTimer);
    if (state.sse) state.sse.close();
  });
})();
