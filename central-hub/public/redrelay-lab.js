"use strict";

(function () {
  const $ = (id) => document.getElementById(id);

  let currentRunId = null;
  let pollTimer = null;
  let sse = null;

  function badgeClass(status) {
    const s = String(status || "").toUpperCase();
    if (s === "PASS" || s === "WSS") return "pill pass";
    if (s === "FAIL") return "pill fail";
    if (s === "SKIPPED" || s === "HTTP_FALLBACK" || s === "RUNNING") return "pill warn";
    return "pill info";
  }

  function setBanner(msg, isError) {
    const el = $("statusBanner");
    if (!msg) { el.classList.add("hidden"); el.textContent = ""; return; }
    el.textContent = msg;
    el.className = isError ? "lab-banner error" : "lab-banner";
  }

  function makeCell(text, isCode) {
    const td = document.createElement("td");
    if (isCode) {
      const c = document.createElement("code");
      c.textContent = text;
      td.appendChild(c);
    } else {
      td.textContent = text;
    }
    return td;
  }

  function makeStatusCell(status) {
    const td = document.createElement("td");
    const span = document.createElement("span");
    span.className = badgeClass(status);
    span.textContent = status;
    td.appendChild(span);
    return td;
  }

  function appendEvent(ev) {
    const box = $("eventLog");
    if (!box) return;
    const line = document.createElement("div");
    line.className = "log-line";
    const ts = ev.ts ? String(ev.ts).slice(11, 19) : "";
    const parts = [ts, ev.type || "event", ev.module || "", ev.status || "", ev.message || ev.error || ""].filter(Boolean);
    line.textContent = parts.join(" | ");
    box.prepend(line);
    while (box.childNodes.length > 60) box.removeChild(box.lastChild);
  }

  function renderSummary(summary) {
    if (!summary) return;
    currentRunId = summary.runId;
    $("overallBadge").className = badgeClass(summary.overallStatus);
    $("overallBadge").textContent = summary.overallStatus || "UNKNOWN";
    $("runIdBadge").textContent = "RUN: " + summary.runId;
    const t = summary.totals || {};
    $("kpiPass").textContent = String(t.passed ?? "--");
    $("kpiTotal").textContent = "Total: " + String(t.total ?? "--");
    $("kpiFail").textContent = String(t.failed ?? "--");
    $("kpiSkip").textContent = String((t.skipped || 0) + (t.notApplicable || 0) + (t.notImplemented || 0));
    $("kpiDuration").textContent = summary.durationMs != null ? (summary.durationMs + " ms") : "--";
    const env = summary.environment || {};
    $("kpiEnv").textContent = (env.nodeVersion || "--") + " \u00b7 " + (env.platform || "--");

    const tbody = $("modulesTableBody");
    tbody.textContent = "";
    const mods = summary.modules || {};
    for (const [name, info] of Object.entries(mods)) {
      const tr = document.createElement("tr");
      const c = info.counts || {};
      tr.appendChild(makeCell(name, true));
      tr.appendChild(makeStatusCell(info.status));
      tr.appendChild(makeCell(String(c.pass ?? 0)));
      tr.appendChild(makeCell(String(c.fail ?? 0)));
      tr.appendChild(makeCell(String(c.skipped ?? 0)));
      tr.appendChild(makeCell((info.durationMs ?? 0) + " ms"));
      tbody.appendChild(tr);
    }
  }

  function renderRunDetails(runData) {
    if (!runData) return;
    if (runData.summary) renderSummary(runData.summary);

    // Benchmarks
    const bBody = $("benchTableBody");
    bBody.textContent = "";
    const workloads = (runData.benchmarks && runData.benchmarks.workloads) || [];
    if (!workloads.length) {
      const tr = document.createElement("tr");
      const td = makeCell("No benchmarks in this run.");
      td.colSpan = 6;
      tr.appendChild(td);
      bBody.appendChild(tr);
    } else {
      for (const w of workloads) {
        const tr = document.createElement("tr");
        const l = w.latencyMs || {};
        tr.appendChild(makeCell(w.name, true));
        tr.appendChild(makeCell(String(w.opsPerSec)));
        tr.appendChild(makeCell(String(l.p50) + "ms"));
        tr.appendChild(makeCell(String(l.p95) + "ms"));
        tr.appendChild(makeCell(String(l.p99) + "ms"));
        tr.appendChild(makeCell(String(w.errors)));
        bBody.appendChild(tr);
      }
      const wsW = workloads.find((x) => x.name.includes("ws")) || workloads[0];
      if (wsW && wsW.latencyMs) {
        $("kpiP95").textContent = wsW.latencyMs.p95 + " ms";
        $("kpiOps").textContent = wsW.opsPerSec + " ops/s";
      }
    }

    // Chaos + Failover + Integrity diagnostics
    const cBody = $("chaosTableBody");
    cBody.textContent = "";
    const diagCases = []
      .concat((runData["chaos-tests"] && runData["chaos-tests"].cases) || [])
      .concat((runData["failover-tests"] && runData["failover-tests"].cases) || [])
      .concat((runData["integrity-tests"] && runData["integrity-tests"].cases) || []);
    if (!diagCases.length) {
      const tr = document.createElement("tr");
      const td = makeCell("No chaos/failover/integrity results in this run.");
      td.colSpan = 3;
      tr.appendChild(td);
      cBody.appendChild(tr);
    } else {
      for (const item of diagCases) {
        const tr = document.createElement("tr");
        tr.appendChild(makeCell(item.id, true));
        tr.appendChild(makeStatusCell(item.status));
        tr.appendChild(makeCell(item.detail || item.actualBehavior || ""));
        cBody.appendChild(tr);
      }
    }

    // SDK Parity
    const sBody = $("sdkDoctorBody");
    sBody.textContent = "";
    const sdkCases = (runData["sdk-tests"] && runData["sdk-tests"].cases) || [];
    for (const item of sdkCases) {
      const tr = document.createElement("tr");
      tr.appendChild(makeCell(item.id, true));
      tr.appendChild(makeStatusCell(item.status));
      tr.appendChild(makeCell(item.detail || ""));
      sBody.appendChild(tr);
    }
  }

  async function loadRunDetail(runId) {
    if (!runId) return;
    try {
      const res = await fetch("/api/lab/runs/" + encodeURIComponent(runId));
      const data = await res.json();
      if (data && data.ok && data.run) renderRunDetails(data.run);
    } catch {}
  }

  function updateTransportBadge(transport, running) {
    const el = $("transportBadge");
    if (running) {
      el.className = "pill warn";
      el.textContent = (transport === "wss" ? "WSS LIVE" : "HTTP FALLBACK") + " \u00b7 RUNNING";
      return;
    }
    if (transport === "wss") {
      el.className = "pill pass";
      el.textContent = "WSS LIVE";
    } else if (transport === "http_fallback") {
      el.className = "pill warn";
      el.textContent = "HTTP FALLBACK";
    } else {
      el.className = "pill info";
      el.textContent = String(transport || "UNCONFIGURED").toUpperCase();
    }
  }

  async function refreshStatus() {
    try {
      const res = await fetch("/api/lab/status");
      const data = await res.json();
      updateTransportBadge(data.transport, data.running);

      if (data.canTrigger) {
        $("adminControls").classList.remove("hidden");
        $("runBtn").disabled = Boolean(data.running);
        $("cancelBtn").classList.toggle("hidden", !data.running);
      }

      if (!data.configured) {
        setBanner(data.setupHint || "LAB_SERVICE_URL not configured yet on Central Hub.", false);
        return;
      }
      if (!data.ok) {
        setBanner("Lab backend unreachable (may be sleeping on Render free tier): " + (data.error || "HTTP 503"), true);
        if (data.cachedStatus && data.cachedStatus.latestRun) renderSummary(data.cachedStatus.latestRun);
        return;
      }
      setBanner(data.running ? ("Active run in progress: " + (data.activeRun && data.activeRun.runId)) : "", false);

      // Populate run selector
      const sel = $("runHistorySelect");
      if (sel && Array.isArray(data.recentRuns)) {
        const prev = sel.value;
        sel.textContent = "";
        for (const r of data.recentRuns) {
          const opt = document.createElement("option");
          opt.value = r.runId;
          opt.textContent = r.runId + " (" + r.overallStatus + ")";
          sel.appendChild(opt);
        }
        if (prev && data.recentRuns.some((r) => r.runId === prev)) sel.value = prev;
      }

      if (data.latestRun) {
        renderSummary(data.latestRun);
        await loadRunDetail(sel && sel.value ? sel.value : data.latestRun.runId);
      }
      if (data.doctor && Array.isArray(data.doctor.checks)) {
        const sBody = $("sdkDoctorBody");
        if (!data.latestRun) sBody.textContent = "";
        else {
          Array.from(sBody.querySelectorAll("tr[data-doctor='1']")).forEach((el) => el.remove());
        }
        for (const chk of data.doctor.checks) {
          const tr = document.createElement("tr");
          tr.setAttribute("data-doctor", "1");
          tr.appendChild(makeCell("doctor:" + chk.id, true));
          tr.appendChild(makeStatusCell(chk.status));
          tr.appendChild(makeCell(chk.detail || ""));
          sBody.appendChild(tr);
        }
      }
      if (Array.isArray(data.recentEvents) && data.recentEvents.length) {
        $("eventLog").textContent = "";
        for (const ev of data.recentEvents) appendEvent(ev);
      }
    } catch (err) {
      setBanner("Failed to reach Central Hub Lab bridge: " + err.message, true);
    }
  }

  function startStream() {
    if (sse) { try { sse.close(); } catch {} }
    try {
      sse = new EventSource("/api/lab/stream");
      sse.addEventListener("transport", (e) => {
        try {
          const d = JSON.parse(e.data);
          updateTransportBadge(d.transport, d.running);
        } catch {}
      });
      sse.addEventListener("lab_event", (e) => {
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

  $("refreshBtn").addEventListener("click", refreshStatus);
  $("runHistorySelect").addEventListener("change", (e) => loadRunDetail(e.target.value));

  $("wakeBtn").addEventListener("click", async () => {
    setBanner("Waking Render Reliability Lab service (cold start can take 20-40s)...", false);
    try {
      await postAdmin("/api/lab/wake", {});
      setBanner("Reliability Lab service is awake.", false);
      await refreshStatus();
    } catch (err) {
      setBanner("Wake failed: " + err.message, true);
    }
  });

  $("runBtn").addEventListener("click", async () => {
    const suites = $("suiteSelect").value;
    $("runBtn").disabled = true;
    try {
      await postAdmin("/api/lab/run", { suites });
      setBanner("Triggered Reliability Lab run (" + suites + "). Streaming events...", false);
      await refreshStatus();
    } catch (err) {
      setBanner("Trigger failed: " + err.message, true);
      $("runBtn").disabled = false;
    }
  });

  $("cancelBtn").addEventListener("click", async () => {
    try {
      await postAdmin("/api/lab/cancel", {});
      await refreshStatus();
    } catch (err) {
      setBanner("Cancel failed: " + err.message, true);
    }
  });

  refreshStatus();
  startStream();
  pollTimer = setInterval(refreshStatus, 15000);
  window.addEventListener("beforeunload", () => {
    if (pollTimer) clearInterval(pollTimer);
    if (sse) sse.close();
  });
})();
