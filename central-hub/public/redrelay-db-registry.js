(function () {
  "use strict";

  // DB Registry + Live Switch + Scheduled Switch (URIs, DBs & Apps tab).
  // A DB is its own entity: create as many as you want, assign particular
  // DBs to a node, live-switch them to another node (keys copied, URL and
  // DB name unchanged), or schedule the switch for a date/time.
  // Every control here calls the real /api/dbs contract - no fake buttons.

  var esc = function (s) {
    return (typeof window.esc === "function" ? window.esc(s)
      : String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"));
  };
  var state = { dbs: [], nodes: [], schedules: [], selected: new Set(), tests: null, loading: false };

  function toast(msg, isErr) {
    if (typeof window.toast === "function") window.toast(msg, isErr ? { type: "error" } : { type: "success" });
  }

  // Raw fetch so preflight/transfer failures keep their per-test results
  // (window.api throws on ok:false and would drop the tests array).
  function rrFetch(url, opts) {
    var o = opts || {};
    var headers = { "X-Requested-With": "RedRelayUI" };
    var fetchOpts = { method: o.method || "GET", headers: headers, credentials: "same-origin" };
    if (o.body !== undefined) {
      headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(o.body);
    }
    return fetch(url, fetchOpts).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: "HTTP " + res.status }; })
        .then(function (data) { data._httpStatus = res.status; return data; });
    });
  }

  function nodeOptions(selectedId, includeUnassigned) {
    var html = includeUnassigned ? '<option value="">— Unassigned —</option>' : "";
    html += state.nodes.map(function (n) {
      return '<option value="' + esc(n.id) + '"' + (n.id === selectedId ? " selected" : "") + ">" +
        esc(n.name) + " (" + esc(n.type) + (n.online ? ", online" : ", OFFLINE") + ")</option>";
    }).join("");
    if (!state.nodes.length) html += '<option value="">No nodes linked yet</option>';
    return html;
  }

  function fmtIst(iso) {
    try {
      if (window.RRI18n && typeof window.RRI18n.formatDate === "function") {
        return window.RRI18n.formatDate(iso);
      }
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short"
      }).format(new Date(iso));
    } catch (e) { return String(iso || ""); }
  }

  function parseRange(raw) {
    var wanted = new Set();
    String(raw || "").split(",").forEach(function (part) {
      part = part.trim();
      if (!part) return;
      var m = part.match(/^(\d+)\s*-\s*(\d+)$/);
      if (m) {
        var a = Math.max(0, Math.min(31, Number(m[1])));
        var b = Math.max(0, Math.min(31, Number(m[2])));
        for (var i = Math.min(a, b); i <= Math.max(a, b); i++) wanted.add(i);
      } else if (/^\d+$/.test(part)) {
        var n = Number(part);
        if (n >= 0 && n <= 31) wanted.add(n);
      }
    });
    return wanted;
  }

  function selectedIds() { return Array.from(state.selected); }

  function render() {
    var mount = document.getElementById("rrDbRegistryMount");
    if (!mount) return;
    var keep = {};
    ["rrRegAssignNode", "rrRegSwitchFrom", "rrRegSwitchTo", "rrRegSchedFrom", "rrRegSchedTo", "rrRegRange", "rrRegNewName", "rrRegNewIndex", "rrRegWhen"]
      .forEach(function (id) { var el = document.getElementById(id); if (el) keep[id] = el.value; });

    var rows = state.dbs.map(function (d) {
      var node = state.nodes.find(function (n) { return n.id === d.assignedNodeId; });
      var nodeHtml = d.assignedNodeId
        ? '<span class="rr-reg-dot ' + (node && node.online ? "on" : "off") + '"></span>' + esc(d.assignedNodeName || d.assignedNodeId) +
          (node && !node.online ? ' <span class="badge b-amber">offline</span>' : "")
        : '<span class="muted">Unassigned</span>';
      return '<div class="rr-reg-row">' +
        '<label class="rr-reg-check"><input type="checkbox" data-reg-db="' + esc(d.id) + '"' + (state.selected.has(d.id) ? " checked" : "") + "></label>" +
        '<div class="rr-reg-main"><div class="rr-reg-name">' + esc(d.name) +
          ' <span class="badge b-cyan mono">DB ' + d.logicalIndex + '</span>' +
          ' <span class="badge ' + (d.status === "active" ? "b-green" : d.status === "transferring" ? "b-amber" : d.status === "scheduled" ? "b-purple" : "") + '">' + esc(d.status) + "</span></div>" +
          '<div class="rr-reg-meta">' + nodeHtml + " · " + Number(d.keyCount || 0) + " keys</div>" +
          '<div class="rr-reg-url mono" title="Masked URL pattern - your existing token URI keeps working unchanged after a switch">' + esc(d.url) + "</div></div>" +
        '<div class="rr-reg-actions">' +
          '<button type="button" class="btn btn-ghost btn-xs" data-reg-copy="' + esc(d.url) + '">Copy URL</button>' +
          '<button type="button" class="btn btn-danger btn-xs" data-reg-del="' + esc(d.id) + '" data-reg-name="' + esc(d.name) + '">Delete</button>' +
        "</div></div>";
    }).join("");

    var testsHtml = "";
    if (state.tests) {
      testsHtml = '<div class="rr-reg-tests">' + state.tests.map(function (t) {
        return '<div class="rr-reg-test ' + (t.ok ? "ok" : "fail") + '">' +
          "<span>" + (t.ok ? "PASS" : "FAIL") + "</span><div><strong>" + esc(t.name) + "</strong>" +
          '<div class="muted">' + esc(t.detail) + " · " + Number(t.ms || 0) + " ms</div></div></div>";
      }).join("") + "</div>";
    }

    var schedHtml = state.schedules.length ? state.schedules.map(function (s) {
      return '<div class="rr-reg-sched"><div><strong>' + esc((s.dbNames || []).join(", ") || "DBs") + "</strong>" +
        ' <span class="badge ' + (s.status === "done" ? "b-green" : s.status === "failed" ? "b-amber" : s.status === "pending" ? "b-purple" : "") + '">' + esc(s.status) + "</span>" +
        '<div class="muted">' + esc(fmtIst(s.runAt)) + " → node " + esc(nodeName(s.toNodeId)) +
        (s.error ? '<div class="rr-reg-err">' + esc(s.error) + "</div>" : "") + "</div></div>" +
        (s.status === "pending"
          ? '<button type="button" class="btn btn-danger btn-xs" data-reg-cancel-sched="' + esc(s.id) + '">Cancel</button>' : "") +
        "</div>";
    }).join("") : '<div class="muted" style="font-size:13px;">No scheduled switches yet.</div>';

    mount.innerHTML =
      '<div class="card mb-14 rr-reg-card">' +
        '<div class="card-title"><span>DB Registry &amp; Live Switch <span class="badge b-cyan">' + state.dbs.length + ' DBs</span></span>' +
        '<button type="button" class="btn btn-ghost btn-sm" id="rrRegRefreshBtn">Refresh</button></div>' +
        '<p class="muted" style="font-size:13px;margin:0 0 12px;">DBs are their own entities now - not tied to a node. Create as many as you want, assign particular DBs (e.g. 6, 10, 18) to a node, and live-switch them to another node with keys copied. The DB name and your existing REDRELAY_URI stay the same, even if a node is deleted (its DBs become unassigned until you assign them elsewhere). Assign only changes routing; Live Switch copies the keys after a real read/write preflight on the target. During the final seconds of a switch, commands to that DB get a retryable 503 instead of being lost.</p>' +

        '<div class="rr-reg-toolbar">' +
          '<input id="rrRegNewName" placeholder="New DB name (e.g. Orders)" maxlength="64" style="flex:2;min-width:160px;">' +
          '<input id="rrRegNewIndex" type="number" min="0" max="31" placeholder="Index 0-31 (auto)" style="width:150px;">' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrRegCreateBtn">+ Create DB</button>' +
        "</div>" +

        '<div class="rr-reg-toolbar">' +
          '<input id="rrRegRange" placeholder="Select by index: 0-31 or 6,10,18" style="flex:1;min-width:170px;">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrRegRangeBtn">Select range</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrRegSelectAllBtn">Select all</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrRegSelectNoneBtn">None</button>' +
          '<span class="muted" style="font-size:12.5px;">' + state.selected.size + " selected</span>" +
        "</div>" +

        '<div class="rr-reg-list">' + (rows || '<div class="muted" style="font-size:13px;">No DBs yet - create your first DB above.</div>') + "</div>" +

        '<div class="rr-reg-panel"><h4>Assign selected DBs</h4>' +
          '<div class="rr-reg-toolbar"><select id="rrRegAssignNode" style="flex:1;min-width:180px;">' + nodeOptions(keep.rrRegAssignNode, true) + "</select>" +
          '<button type="button" class="btn btn-sm" id="rrRegAssignBtn">Assign (routing only)</button></div>' +
          '<p class="muted" style="font-size:12.5px;margin:6px 0 0;">Assign does not copy keys. Same logical index cannot live twice on one node - conflicts are rejected with a clear error.</p></div>' +

        '<div class="rr-reg-panel"><h4>Live Switch (copy keys + move)</h4>' +
          '<div class="rr-reg-toolbar">' +
            '<select id="rrRegSwitchFrom" style="flex:1;min-width:160px;" title="Picking a source selects its DBs"><option value="">From node (selects its DBs)…</option>' + nodeOptions(keep.rrRegSwitchFrom, false) + "</select>" +
            '<select id="rrRegSwitchTo" style="flex:1;min-width:160px;">' + nodeOptions(keep.rrRegSwitchTo, false) + "</select>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrRegPreflightBtn">Run preflight tests</button>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrRegTransferBtn">Live Switch selected</button>' +
          "</div>" + testsHtml +
          '<p class="muted" style="font-size:12.5px;margin:6px 0 0;">Preflight runs PING, SET, GET, overwrite and DELETE probes on the target (cleaned up after). Transfer re-runs preflight on the server and moves nothing if any test fails. The target slot is overwritten; source keys stay as a rollback copy.</p></div>' +

        '<div class="rr-reg-panel"><h4>Schedule a switch</h4>' +
          '<div class="rr-reg-toolbar">' +
            '<input id="rrRegWhen" type="datetime-local" style="min-width:200px;">' +
            '<select id="rrRegSchedFrom" style="flex:1;min-width:150px;"><option value="">From (current node)</option>' + nodeOptions(keep.rrRegSchedFrom, false) + "</select>" +
            '<select id="rrRegSchedTo" style="flex:1;min-width:150px;">' + nodeOptions(keep.rrRegSchedTo, false) + "</select>" +
            '<button type="button" class="btn btn-sm" id="rrRegScheduleBtn">Schedule selected</button>' +
          "</div>" +
          '<p class="muted" style="font-size:12.5px;margin:6px 0 10px;">Time is your browser time; schedules below are shown in IST. If the hub is down at the scheduled time, the switch runs as soon as it is back. A failed scheduled switch is marked failed with its error - it does not retry in a loop.</p>' +
          schedHtml +
        "</div>" +
      "</div>";

    Object.keys(keep).forEach(function (id) {
      var el = document.getElementById(id);
      if (el && keep[id]) el.value = keep[id];
    });
    wire(mount);
  }

  function nodeName(id) {
    var n = state.nodes.find(function (x) { return x.id === id; });
    return n ? n.name : (id || "-");
  }

  function needSelection() {
    if (!state.selected.size) { toast("Select at least one DB first", true); return false; }
    return true;
  }

  function wire(mount) {
    mount.querySelectorAll("[data-reg-db]").forEach(function (cb) {
      cb.addEventListener("change", function () {
        if (cb.checked) state.selected.add(cb.dataset.regDb); else state.selected.delete(cb.dataset.regDb);
        render();
      });
    });
    mount.querySelectorAll("[data-reg-copy]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (typeof window.copyText === "function") window.copyText(btn.dataset.regCopy);
      });
    });
    mount.querySelectorAll("[data-reg-del]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        var id = btn.dataset.regDel;
        var res = await rrFetch("/api/dbs/" + encodeURIComponent(id), { method: "DELETE" });
        if (res.ok) { state.selected.delete(id); toast("DB deleted from registry"); return loadRegistry(); }
        if (res._httpStatus === 409 && window.confirm(res.error + "\n\nForce delete the registry entry? Keys on the node are NOT deleted.")) {
          var forced = await rrFetch("/api/dbs/" + encodeURIComponent(id) + "?force=1", { method: "DELETE" });
          if (forced.ok) { state.selected.delete(id); toast("DB registry entry deleted (node keys untouched)"); return loadRegistry(); }
          return toast(forced.error || "Delete failed", true);
        }
        toast(res.error || "Delete failed", true);
      });
    });
    mount.querySelectorAll("[data-reg-cancel-sched]").forEach(function (btn) {
      btn.addEventListener("click", async function () {
        var res = await rrFetch("/api/dbs/schedules/" + encodeURIComponent(btn.dataset.regCancelSched), { method: "DELETE" });
        if (res.ok) { toast("Schedule cancelled"); loadRegistry(); }
        else toast(res.error || "Cancel failed", true);
      });
    });

    var on = function (id, ev, fn) { var el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };

    on("rrRegRefreshBtn", "click", loadRegistry);
    on("rrRegCreateBtn", "click", async function () {
      var name = document.getElementById("rrRegNewName").value.trim();
      var idxRaw = document.getElementById("rrRegNewIndex").value;
      if (!name) return toast("DB name required", true);
      var body = { name: name };
      if (idxRaw !== "") body.logicalIndex = Number(idxRaw);
      var res = await rrFetch("/api/dbs", { method: "POST", body: body });
      if (res.ok) { toast("DB \"" + res.db.name + "\" created (DB " + res.db.logicalIndex + ", unassigned)"); loadRegistry(); }
      else toast(res.error || "Create failed", true);
    });
    on("rrRegRangeBtn", "click", function () {
      var wanted = parseRange(document.getElementById("rrRegRange").value);
      if (!wanted.size) return toast("Enter indexes like 0-31 or 6,10,18", true);
      state.dbs.forEach(function (d) { if (wanted.has(d.logicalIndex)) state.selected.add(d.id); });
      render();
    });
    on("rrRegSelectAllBtn", "click", function () {
      state.dbs.forEach(function (d) { state.selected.add(d.id); }); render();
    });
    on("rrRegSelectNoneBtn", "click", function () { state.selected.clear(); render(); });
    on("rrRegAssignBtn", "click", async function () {
      if (!needSelection()) return;
      var nodeId = document.getElementById("rrRegAssignNode").value || null;
      var res = await rrFetch("/api/dbs/assign", { method: "POST", body: { dbIds: selectedIds(), nodeId: nodeId } });
      if (res.ok) { toast(nodeId ? "Assigned to " + nodeName(nodeId) : "Unassigned"); if (res.warning) toast(res.warning); loadRegistry(); }
      else toast(res.error || "Assign failed", true);
    });
    on("rrRegSwitchFrom", "change", function (e) {
      var from = e.target.value;
      if (!from) return;
      state.selected = new Set(state.dbs.filter(function (d) { return d.assignedNodeId === from; }).map(function (d) { return d.id; }));
      render();
      var sel = document.getElementById("rrRegSwitchFrom");
      if (sel) sel.value = from;
    });
    on("rrRegPreflightBtn", "click", async function () {
      if (!needSelection()) return;
      var to = document.getElementById("rrRegSwitchTo").value;
      if (!to) return toast("Pick a target node", true);
      var btn = document.getElementById("rrRegPreflightBtn");
      btn.disabled = true; btn.textContent = "Testing target…";
      var res = await rrFetch("/api/dbs/transfer/preflight", { method: "POST", body: { dbIds: selectedIds(), toNodeId: to } });
      state.tests = res.tests || null;
      render();
      toast(res.ok ? "Preflight passed - safe to switch" : ("Preflight failed: " + (res.error || "see tests")), !res.ok);
    });
    on("rrRegTransferBtn", "click", function () {
      if (!needSelection()) return;
      var to = document.getElementById("rrRegSwitchTo").value;
      if (!to) return toast("Pick a target node", true);
      var names = state.dbs.filter(function (d) { return state.selected.has(d.id); })
        .map(function (d) { return d.name + " (DB " + d.logicalIndex + ")"; }).join(", ");
      var doTransfer = async function () {
        var btn = document.getElementById("rrRegTransferBtn");
        if (btn) { btn.disabled = true; btn.textContent = "Switching…"; }
        var res = await rrFetch("/api/dbs/transfer", { method: "POST", body: { dbIds: selectedIds(), toNodeId: to } });
        state.tests = res.tests || state.tests;
        if (res.ok) { toast("Live switch done - same URL, keys moved to " + nodeName(to)); state.selected.clear(); }
        else toast(res.error || "Transfer failed - nothing moved", true);
        loadRegistry();
      };
      if (typeof window.askConfirm === "function") {
        window.askConfirm({
          title: "Live Switch DBs",
          message: "Move " + names + " to " + nodeName(to) + "? Keys are copied after server preflight; the target slot is overwritten and the URL stays the same.",
          btnText: "Live Switch",
          requireWord: "SWITCH",
          onConfirm: doTransfer
        });
      } else if (window.confirm("Live switch " + names + " to " + nodeName(to) + "?")) {
        doTransfer();
      }
    });
    on("rrRegScheduleBtn", "click", async function () {
      if (!needSelection()) return;
      var when = document.getElementById("rrRegWhen").value;
      var to = document.getElementById("rrRegSchedTo").value;
      var from = document.getElementById("rrRegSchedFrom").value || null;
      if (!when) return toast("Pick a date and time", true);
      if (!to) return toast("Pick a target node", true);
      var runAt = new Date(when);
      if (isNaN(runAt.getTime())) return toast("Invalid date/time", true);
      var res = await rrFetch("/api/dbs/schedules", {
        method: "POST",
        body: { dbIds: selectedIds(), fromNodeId: from, toNodeId: to, runAt: runAt.toISOString() }
      });
      if (res.ok) { toast("Switch scheduled for " + fmtIst(res.schedule.runAt)); loadRegistry(); }
      else toast(res.error || "Schedule failed", true);
    });
  }

  async function loadRegistry() {
    if (state.loading) return;
    state.loading = true;
    try {
      var results = await Promise.all([
        rrFetch("/api/dbs"),
        rrFetch("/api/dbs/schedules")
      ]);
      if (!results[0].ok) throw new Error(results[0].error || "Failed to load DBs");
      state.dbs = results[0].dbs || [];
      state.nodes = results[0].nodes || [];
      state.schedules = (results[1] && results[1].schedules) || [];
      var valid = new Set(state.dbs.map(function (d) { return d.id; }));
      state.selected = new Set(Array.from(state.selected).filter(function (id) { return valid.has(id); }));
      render();
    } catch (e) {
      var mount = document.getElementById("rrDbRegistryMount");
      if (mount) mount.innerHTML = '<div class="card mb-14"><div class="card-title"><span>DB Registry &amp; Live Switch</span></div>' +
        '<p class="muted" style="font-size:13px;">Could not load DB registry: ' + esc(e.message) +
        '</p><button type="button" class="btn btn-sm" id="rrRegRetryBtn">Retry</button></div>';
      var retry = document.getElementById("rrRegRetryBtn");
      if (retry) retry.addEventListener("click", loadRegistry);
    } finally {
      state.loading = false;
    }
  }

  window.loadDbRegistry = loadRegistry;

  var prevLoadDbs = window.loadDbsAndTokens;
  window.loadDbsAndTokens = async function loadDbsWithRegistry() {
    if (typeof prevLoadDbs === "function") {
      try { await prevLoadDbs(); } catch (e) { /* registry still loads below */ }
    }
    await loadRegistry();
  };

  if (window.state && window.state.tab === "dbs") loadRegistry();
})();
