(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])));
  const toast = (msg, errOrOpts) => (typeof window.toast === "function" ? window.toast(msg, errOrOpts) : null);
  const api = (url, opts) => (typeof window.api === "function" ? window.api(url, opts) : Promise.reject(new Error("API unavailable")));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0));

  function t(key, fallback, vars) {
    if (window.RRI18n && typeof window.RRI18n.t === "function") {
      const val = window.RRI18n.t(key, vars);
      if (val && val !== key) return val;
    }
    return fallback || key;
  }

  function fmtLocalDate(iso) {
    if (!iso) return "—";
    if (window.RRI18n && typeof window.RRI18n.formatDate === "function") {
      return window.RRI18n.formatDate(iso);
    }
    try { return new Date(iso).toLocaleString(); } catch { return String(iso); }
  }

  let cacheTargets = [];
  let cacheSnapshots = [];
  let cacheOauthConfigured = false;
  let oauthHandledOnBoot = false;

  function statusBadge(st) {
    if (st === "ok") return '<span class="badge b-green">' + esc(t("extBackup.statusOk", "OK")) + "</span>";
    if (st === "failover_ok") return '<span class="badge b-amber">' + esc(t("extBackup.statusFailover", "FAILOVER OK")) + "</span>";
    if (st === "failed") return '<span class="badge b-red">' + esc(t("extBackup.statusFailed", "FAILED")) + "</span>";
    return '<span class="badge b-purple">' + esc(t("extBackup.statusNever", "NEVER")) + "</span>";
  }

  function openAddTargetModal() {
    const old = $("rrExtAddModal");
    if (old) old.remove();

    let activeProv = "supabase";
    const m = document.createElement("div");
    m.id = "rrExtAddModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.innerHTML =
      '<div class="modal modal-lg">' +
        '<div class="modal-head"><h3>' + esc(t("extBackup.modalTitle", "Add External Backup Database")) + '</h3><button type="button" class="btn btn-ghost btn-sm" id="rrExtMClose">✕</button></div>' +
        '<div class="flex gap-8 wrap mb-12" id="rrExtProvTabs">' +
          '<button type="button" class="chip active" data-ext-prov="supabase">Supabase</button>' +
          '<button type="button" class="chip" data-ext-prov="turso">Turso (libSQL)</button>' +
          '<button type="button" class="chip" data-ext-prov="mongodb">MongoDB Atlas</button>' +
        "</div>" +
        '<div id="rrExtProvBody"></div>' +
      "</div>";
    document.body.appendChild(m);

    const close = () => m.remove();
    m.addEventListener("click", (e) => { if (e.target === m) close(); });
    m.querySelector("#rrExtMClose").addEventListener("click", close);

    const renderBody = () => {
      m.querySelectorAll("[data-ext-prov]").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-ext-prov") === activeProv);
      });
      const body = m.querySelector("#rrExtProvBody");
      const commonFields =
        '<div class="grid grid-2 mb-10" style="gap:10px;">' +
          '<div class="field"><label>' + esc(t("extBackup.scheduleLabel", "Schedule")) + '</label><select id="rrExtSchedIn"><option value="0">' + esc(t("extBackup.scheduleManual", "Manual Only")) + '</option><option value="60">' + esc(t("extBackup.schedule1h", "Every 1h")) + '</option><option value="360">' + esc(t("extBackup.schedule6h", "Every 6h")) + '</option><option value="1440">' + esc(t("extBackup.schedule24h", "Every 24h")) + "</option></select></div>" +
          '<div class="field" style="display:flex;flex-direction:column;justify-content:flex-end;">' +
            '<label class="flex items-center gap-6" style="cursor:pointer;"><input type="checkbox" id="rrExtMirrorChk" /> ' + esc(t("extBackup.mirrorLabel", "Mirror to Secondaries")) + "</label>" +
            '<label class="flex items-center gap-6 mt-4" style="cursor:pointer;"><input type="checkbox" id="rrExtDefChk" /> ' + esc(t("extBackup.setDefaultBtn", "Set as Primary Default")) + "</label>" +
          "</div>" +
        "</div>";

      if (activeProv === "supabase") {
        body.innerHTML =
          '<div class="card mb-12" style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.28);">' +
            '<div class="flex justify-between items-center wrap gap-8">' +
              '<div><strong>1-Click Supabase OAuth2 + PKCE</strong><div class="muted text-xs">Zero database passwords stored. Authorizes least-privilege project SQL API.</div></div>' +
              '<button type="button" class="btn btn-sm" id="rrExtSupaOauthBtn">' + esc(t("extBackup.connectSupabase", "Connect with Supabase")) + "</button>" +
            "</div>" +
            (!cacheOauthConfigured ? '<div class="muted text-xs mt-8" style="color:var(--amber);">' + esc(t("extBackup.oauthNotConfigured", "OAuth env vars not configured on this Hub — use Manual mode below or set SUPABASE_OAUTH_CLIENT_ID.")) + "</div>" : "") +
          "</div>" +
          '<details open>' +
            '<summary style="cursor:pointer;font-weight:700;font-size:13px;" class="mb-10">' + esc(t("extBackup.manualOption", "Manual Postgres URI or Project URL + Service Key")) + "</summary>" +
            '<form id="rrExtManForm">' +
              '<div class="field"><label>Label / Name</label><input id="rrExtNameIn" placeholder="e.g. Supabase Prod" /></div>' +
              '<div class="field"><label>Direct Postgres URI (postgresql://... — optional if using URL+Key)</label><input id="rrExtPgUriIn" class="mono" placeholder="postgresql://postgres.<ref>:<pass>@aws-0-...pooler.supabase.com:6543/postgres" /></div>' +
              '<div class="grid grid-2" style="gap:10px;">' +
                '<div class="field"><label>OR Supabase Project URL</label><input id="rrExtSupaUrlIn" class="mono" placeholder="https://xyzcompany.supabase.co" /></div>' +
                '<div class="field"><label>Service Role Key</label><input id="rrExtSupaKeyIn" type="password" class="mono" autocomplete="off" placeholder="eyJ..." /></div>' +
              "</div>" +
              commonFields +
              '<button type="submit" class="btn btn-block" id="rrExtManSaveBtn">' + esc(t("common.save", "Save")) + " Supabase Target</button>" +
            "</form>" +
          "</details>";

        const oauthBtn = body.querySelector("#rrExtSupaOauthBtn");
        if (oauthBtn) {
          oauthBtn.addEventListener("click", () => {
            if (!cacheOauthConfigured) {
              toast(t("extBackup.oauthNotConfigured", "Supabase OAuth is not configured on this Hub"), true);
              return;
            }
            window.location.href = "/api/backups/oauth/supabase/start?platform=web";
          });
        }
        body.querySelector("#rrExtManForm").addEventListener("submit", async (e) => {
          e.preventDefault();
          const btn = body.querySelector("#rrExtManSaveBtn");
          btn.disabled = true;
          try {
            await api("/api/backups/targets", {
              method: "POST",
              body: {
                provider: "supabase",
                name: body.querySelector("#rrExtNameIn").value.trim(),
                postgresUri: body.querySelector("#rrExtPgUriIn").value.trim(),
                supabaseUrl: body.querySelector("#rrExtSupaUrlIn").value.trim(),
                serviceRoleKey: body.querySelector("#rrExtSupaKeyIn").value.trim(),
                scheduleIntervalMinutes: Number(body.querySelector("#rrExtSchedIn").value || 0),
                mirrorAllBackups: body.querySelector("#rrExtMirrorChk").checked,
                isDefault: body.querySelector("#rrExtDefChk").checked
              }
            });
            close();
            toast("Supabase backup target added!", { type: "success" });
            loadExternalBackupsPanel();
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        });
      } else if (activeProv === "turso") {
        body.innerHTML =
          '<form id="rrExtTursoForm">' +
            '<div class="muted text-xs mb-10">Create a libSQL database at <a href="https://app.turso.tech" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);">app.turso.tech</a> and paste the URL &amp; auth token.</div>' +
            '<div class="field"><label>Label / Name</label><input id="rrExtNameIn" placeholder="e.g. Turso Edge Secondary" /></div>' +
            '<div class="field"><label>Turso Database URL</label><input id="rrExtTursoUrlIn" class="mono" placeholder="libsql://your-db-org.turso.io" required /></div>' +
            '<div class="field"><label>Turso Auth Token</label><input id="rrExtTursoTokIn" type="password" class="mono" autocomplete="off" placeholder="eyJ..." required /></div>' +
            commonFields +
            '<button type="submit" class="btn btn-block" id="rrExtTursoSaveBtn">' + esc(t("common.save", "Save")) + " Turso Target</button>" +
          "</form>";

        body.querySelector("#rrExtTursoForm").addEventListener("submit", async (e) => {
          e.preventDefault();
          const btn = body.querySelector("#rrExtTursoSaveBtn");
          btn.disabled = true;
          try {
            await api("/api/backups/targets", {
              method: "POST",
              body: {
                provider: "turso",
                name: body.querySelector("#rrExtNameIn").value.trim(),
                tursoUrl: body.querySelector("#rrExtTursoUrlIn").value.trim(),
                tursoAuthToken: body.querySelector("#rrExtTursoTokIn").value.trim(),
                scheduleIntervalMinutes: Number(body.querySelector("#rrExtSchedIn").value || 0),
                mirrorAllBackups: body.querySelector("#rrExtMirrorChk").checked,
                isDefault: body.querySelector("#rrExtDefChk").checked
              }
            });
            close();
            toast("Turso backup target added!", { type: "success" });
            loadExternalBackupsPanel();
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        });
      } else {
        body.innerHTML =
          '<form id="rrExtMongoForm">' +
            '<div class="muted text-xs mb-10">Create a cluster at <a href="https://cloud.mongodb.com" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);">cloud.mongodb.com</a> and paste your <code>mongodb+srv://</code> connection URI.</div>' +
            '<div class="field"><label>Label / Name</label><input id="rrExtNameIn" placeholder="e.g. Atlas Failover Vault" /></div>' +
            '<div class="field"><label>MongoDB Atlas URI</label><input id="rrExtMongoUriIn" type="password" class="mono" autocomplete="off" placeholder="mongodb+srv://user:pass@cluster.mongodb.net/redrelay" required /></div>' +
            commonFields +
            '<button type="submit" class="btn btn-block" id="rrExtMongoSaveBtn">' + esc(t("common.save", "Save")) + " MongoDB Target</button>" +
          "</form>";

        body.querySelector("#rrExtMongoForm").addEventListener("submit", async (e) => {
          e.preventDefault();
          const btn = body.querySelector("#rrExtMongoSaveBtn");
          btn.disabled = true;
          try {
            await api("/api/backups/targets", {
              method: "POST",
              body: {
                provider: "mongodb",
                name: body.querySelector("#rrExtNameIn").value.trim(),
                mongoUri: body.querySelector("#rrExtMongoUriIn").value.trim(),
                scheduleIntervalMinutes: Number(body.querySelector("#rrExtSchedIn").value || 0),
                mirrorAllBackups: body.querySelector("#rrExtMirrorChk").checked,
                isDefault: body.querySelector("#rrExtDefChk").checked
              }
            });
            close();
            toast("MongoDB Atlas target added!", { type: "success" });
            loadExternalBackupsPanel();
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        });
      }
    };

    m.querySelectorAll("[data-ext-prov]").forEach((b) => {
      b.addEventListener("click", () => {
        activeProv = b.getAttribute("data-ext-prov");
        renderBody();
      });
    });
    renderBody();
  }

  async function openSupabaseProjectPicker(sessionToken) {
    try {
      const data = await api("/api/backups/oauth/supabase/pending?session=" + encodeURIComponent(sessionToken));
      const projects = data.projects || [];
      if (!projects.length) {
        toast("No Supabase projects found in authorized account.", true);
        return;
      }

      const old = $("rrExtPickModal");
      if (old) old.remove();
      const m = document.createElement("div");
      m.id = "rrExtPickModal";
      m.className = "modal-bg";
      m.setAttribute("role", "dialog");
      m.setAttribute("aria-modal", "true");
      m.innerHTML =
        '<div class="modal">' +
          '<div class="modal-head"><h3>' + esc(t("extBackup.pickProjectTitle", "Select Supabase Project")) + '</h3><button type="button" class="btn btn-ghost btn-sm" id="rrExtPickClose">✕</button></div>' +
          '<form id="rrExtPickForm">' +
            '<div class="field"><label>' + esc(t("extBackup.pickProjectLabel", "Authorized Supabase Project")) + '</label><select id="rrExtPickProj">' +
              projects.map((p) => '<option value="' + esc(p.projectRef) + '">' + esc(p.organizationName + " — " + p.name + " (" + p.projectRef + ")") + "</option>").join("") +
            "</select></div>" +
            '<div class="field"><label>Custom Name (optional)</label><input id="rrExtPickName" placeholder="e.g. Supabase Prod" /></div>' +
            '<div class="field"><label>' + esc(t("extBackup.scheduleLabel", "Schedule")) + '</label><select id="rrExtPickSched"><option value="0">' + esc(t("extBackup.scheduleManual", "Manual Only")) + '</option><option value="60">' + esc(t("extBackup.schedule1h", "Every 1h")) + '</option><option value="360">' + esc(t("extBackup.schedule6h", "Every 6h")) + '</option><option value="1440">' + esc(t("extBackup.schedule24h", "Every 24h")) + "</option></select></div>" +
            '<label class="flex items-center gap-6 mb-8" style="cursor:pointer;"><input type="checkbox" id="rrExtPickDef" checked /> ' + esc(t("extBackup.setDefaultBtn", "Set as Primary Default")) + "</label>" +
            '<label class="flex items-center gap-6 mb-12" style="cursor:pointer;"><input type="checkbox" id="rrExtPickMirror" /> ' + esc(t("extBackup.mirrorLabel", "Mirror to Secondaries")) + "</label>" +
            '<button type="submit" class="btn btn-block" id="rrExtPickSaveBtn">' + esc(t("extBackup.saveProjectBtn", "Connect Selected Project")) + "</button>" +
          "</form>" +
        "</div>";
      document.body.appendChild(m);
      const close = () => m.remove();
      m.querySelector("#rrExtPickClose").addEventListener("click", close);
      m.querySelector("#rrExtPickForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = m.querySelector("#rrExtPickSaveBtn");
        btn.disabled = true;
        try {
          await api("/api/backups/oauth/supabase/select-project", {
            method: "POST",
            body: {
              session: sessionToken,
              projectRef: m.querySelector("#rrExtPickProj").value,
              name: m.querySelector("#rrExtPickName").value.trim(),
              scheduleIntervalMinutes: Number(m.querySelector("#rrExtPickSched").value || 0),
              isDefault: m.querySelector("#rrExtPickDef").checked,
              mirrorAllBackups: m.querySelector("#rrExtPickMirror").checked
            }
          });
          close();
          toast("Supabase project connected for E2EE Redis backups!", { type: "success" });
          loadExternalBackupsPanel();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      });
    } catch (err) {
      toast(err.message, true);
    }
  }

  function renderMount() {
    const mount = $("rrExtBackupsMount");
    if (!mount) return;

    const nodes = (window.state && Array.isArray(window.state.nodes)) ? window.state.nodes : [];
    const activeId = (window.state && window.state.activeNodeId) || (nodes[0] ? nodes[0].nodeId : "");
    let secIdx = 0;

    mount.innerHTML =
      '<div class="card mb-14">' +
        '<div class="flex justify-between items-center wrap gap-8 mb-10">' +
          '<div>' +
            '<div style="font-weight:700;font-size:15px;">' + esc(t("extBackup.title", "External Cloud Backup Databases (Multi-DB Failover)")) + "</div>" +
            '<div class="muted text-xs">' + esc(t("extBackup.subtitle", "Store AES-256-GCM encrypted Redis snapshots across Supabase, Turso, and MongoDB Atlas with 1 Primary Default and priority Secondary failover.")) + "</div>" +
          "</div>" +
          '<div class="flex gap-8 wrap">' +
            '<button type="button" class="btn btn-sm" id="rrExtAddBtn">+ ' + esc(t("extBackup.addTarget", "Add Backup Database")) + "</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrExtRefBtn">↻ ' + esc(t("common.refresh", "Refresh")) + "</button>" +
          "</div>" +
        "</div>" +
        (cacheTargets.length
          ? '<div style="overflow-x:auto;"><table><thead><tr><th>Role / Priority</th><th>' + esc(t("extBackup.providerLabel", "Provider")) + '</th><th>' + esc(t("extBackup.endpointLabel", "Target")) + '</th><th>' + esc(t("extBackup.lastBackupLabel", "Last Backup")) + '</th><th>' + esc(t("common.status", "Status")) + '</th><th>' + esc(t("extBackup.scheduleLabel", "Schedule")) + '</th><th>' + esc(t("common.actions", "Actions")) + '</th></tr></thead><tbody>' +
            cacheTargets.map((tg) => {
              if (!tg.isDefault) secIdx += 1;
              const roleBadge = tg.isDefault
                ? '<span class="badge b-green">' + esc(t("extBackup.defaultBadge", "DEFAULT (Primary)")) + "</span>"
                : '<span class="badge b-cyan">' + esc(t("extBackup.secondaryBadge", "BACKUP #{{n}}", { n: secIdx })) + "</span>";
              return "<tr>" +
                "<td>" + roleBadge + "</td>" +
                '<td><strong>' + esc(tg.name) + '</strong> <span class="badge b-purple">' + esc(tg.provider.toUpperCase()) + '</span> <span class="muted text-xs mono">' + esc(tg.authMode) + "</span></td>" +
                '<td class="mono text-xs">' + esc(tg.displaySummary || "—") + (tg.lastError ? ('<div class="text-xs" style="color:var(--red);">' + esc(tg.lastError) + "</div>") : "") + "</td>" +
                '<td class="mono text-xs">' + esc(fmtLocalDate(tg.lastBackupAt)) + (tg.lastSnapshotBytes ? (" · " + esc(fmtBytes(tg.lastSnapshotBytes))) : "") + "</td>" +
                "<td>" + statusBadge(tg.lastStatus) + "</td>" +
                '<td><select class="mono" style="min-width:110px;" data-ext-sched="' + esc(tg.id) + '">' +
                  [0, 60, 360, 1440].map((v) => '<option value="' + v + '"' + (Number(tg.scheduleIntervalMinutes) === v ? " selected" : "") + ">" + esc(v === 0 ? t("extBackup.scheduleManual", "Manual Only") : v === 60 ? t("extBackup.schedule1h", "Every 1h") : v === 360 ? t("extBackup.schedule6h", "Every 6h") : t("extBackup.schedule24h", "Every 24h")) + "</option>").join("") +
                '</select>' +
                (tg.isDefault ? '<label class="flex items-center gap-4 text-xs mt-4" style="cursor:pointer;"><input type="checkbox" data-ext-mirror="' + esc(tg.id) + '"' + (tg.mirrorAllBackups ? " checked" : "") + " /> " + esc(t("extBackup.mirrorLabel", "Mirror to Secondaries")) + "</label>" : "") +
                "</td>" +
                '<td><div class="flex gap-6 wrap">' +
                  '<button type="button" class="btn btn-cyan btn-xs" data-ext-test="' + esc(tg.id) + '">' + esc(t("extBackup.testBtn", "Test")) + "</button>" +
                  (!tg.isDefault ? '<button type="button" class="btn btn-ghost btn-xs" data-ext-def="' + esc(tg.id) + '">' + esc(t("extBackup.setDefaultBtn", "Set Default")) + "</button>" : "") +
                  '<button type="button" class="btn btn-danger btn-xs" data-ext-del="' + esc(tg.id) + '">' + esc(t("extBackup.deleteBtn", "Delete")) + "</button>" +
                "</div></td>" +
              "</tr>";
            }).join("") +
            "</tbody></table></div>"
          : '<div class="muted text-sm">' + esc(t("extBackup.noTargets", "No external backup databases configured yet. Add Supabase, Turso, or MongoDB Atlas above.")) + "</div>") +
      "</div>" +
      '<div class="card mb-14">' +
        '<div class="flex justify-between items-center wrap gap-8 mb-10">' +
          '<div class="card-title" style="margin:0;">' + esc(t("extBackup.snapshotsTitle", "Cloud Snapshots & 1-Click Failover Restore")) + "</div>" +
          '<div class="flex gap-8 wrap items-center">' +
            '<select id="rrExtRunNodeSel" style="min-width:170px;">' +
              (nodes.length
                ? nodes.map((n) => '<option value="' + esc(n.nodeId) + '"' + (n.nodeId === activeId ? " selected" : "") + ">" + (n.online ? "● " : "○ ") + esc(n.nodeName) + "</option>").join("")
                : '<option value="">' + esc(t("common.noActiveNode", "No active node")) + "</option>") +
            "</select>" +
            '<button type="button" class="btn btn-sm" id="rrExtRunBtn">☁ ' + esc(t("extBackup.backupNow", "Backup Now")) + "</button>" +
          "</div>" +
        "</div>" +
        (cacheSnapshots.length
          ? '<div style="overflow-x:auto;"><table><thead><tr><th>Snapshot ID</th><th>Node</th><th>Created</th><th>Size</th><th>Stored In</th><th>' + esc(t("common.actions", "Actions")) + '</th></tr></thead><tbody>' +
            cacheSnapshots.map((s) =>
              "<tr>" +
                '<td class="mono text-xs">' + esc(s.id) + "</td>" +
                '<td class="mono text-xs">' + esc(s.nodeId || "—") + "</td>" +
                '<td class="mono text-xs">' + esc(fmtLocalDate(s.createdAt)) + "</td>" +
                '<td class="mono text-xs">' + esc(fmtBytes(s.sizeBytes)) + "</td>" +
                '<td><div class="flex gap-4 wrap">' + (s.targets || []).map((loc) => '<span class="badge ' + (loc.isDefault ? "b-green" : "b-purple") + '">' + esc(loc.provider.toUpperCase() + ": " + loc.name) + "</span>").join("") + "</div></td>" +
                '<td><button type="button" class="btn btn-amber btn-xs" data-ext-restore="' + esc(s.id) + '" data-ext-target="' + esc((s.targets && s.targets[0] && s.targets[0].targetId) || "") + '">' + esc(t("extBackup.restoreBtn", "Restore")) + "</button></td>" +
              "</tr>"
            ).join("") +
            "</tbody></table></div>"
          : '<div class="muted text-sm">' + esc(t("extBackup.snapshotsEmpty", "No cloud snapshots stored yet. Click Backup Now above.")) + "</div>") +
      "</div>";

    $("rrExtAddBtn").addEventListener("click", openAddTargetModal);
    $("rrExtRefBtn").addEventListener("click", loadExternalBackupsPanel);

    $("rrExtRunBtn").addEventListener("click", async () => {
      const btn = $("rrExtRunBtn");
      const selNode = $("rrExtRunNodeSel") ? $("rrExtRunNodeSel").value : "";
      if (!selNode) return toast(t("common.selectNodeFirst", "Select or link a node first."), true);
      btn.disabled = true;
      try {
        const res = await api("/api/backups/run", { method: "POST", body: { nodeId: selNode } });
        if (res.failoverUsed) {
          toast("Primary failed (" + (res.primaryError || "error") + ") — failed over cleanly to backup target! (" + res.keyCount + " keys)", { type: "warning" });
        } else {
          toast("Snapshot saved (" + res.keyCount + " keys across " + (res.results ? res.results.filter((x) => x.ok).length : 1) + " target(s))!", { type: "success" });
        }
        loadExternalBackupsPanel();
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
      }
    });

    mount.querySelectorAll("[data-ext-test]").forEach((b) => {
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          const r = await api("/api/backups/targets/" + encodeURIComponent(b.getAttribute("data-ext-test")) + "/test", { method: "POST" });
          toast((r.detail || "Connection OK") + " (" + r.latencyMs + "ms)", { type: "success" });
        } catch (err) {
          toast(err.message, true);
        } finally {
          b.disabled = false;
        }
      });
    });

    mount.querySelectorAll("[data-ext-def]").forEach((b) => {
      b.addEventListener("click", async () => {
        try {
          await api("/api/backups/targets/" + encodeURIComponent(b.getAttribute("data-ext-def")) + "/set-default", { method: "POST" });
          toast("Promoted target to Primary Default", { type: "success" });
          loadExternalBackupsPanel();
        } catch (err) { toast(err.message, true); }
      });
    });

    mount.querySelectorAll("[data-ext-sched]").forEach((sel) => {
      sel.addEventListener("change", async () => {
        try {
          await api("/api/backups/targets/" + encodeURIComponent(sel.getAttribute("data-ext-sched")), {
            method: "PATCH",
            body: { scheduleIntervalMinutes: Number(sel.value) }
          });
          toast("Schedule updated", { type: "success" });
        } catch (err) { toast(err.message, true); }
      });
    });

    mount.querySelectorAll("[data-ext-mirror]").forEach((chk) => {
      chk.addEventListener("change", async () => {
        try {
          await api("/api/backups/targets/" + encodeURIComponent(chk.getAttribute("data-ext-mirror")), {
            method: "PATCH",
            body: { mirrorAllBackups: chk.checked }
          });
          toast("Mirror replication " + (chk.checked ? "enabled" : "disabled"), { type: "success" });
        } catch (err) { toast(err.message, true); }
      });
    });

    mount.querySelectorAll("[data-ext-del]").forEach((b) => {
      b.addEventListener("click", () => {
        const tid = b.getAttribute("data-ext-del");
        const doDel = async () => {
          try {
            await api("/api/backups/targets/" + encodeURIComponent(tid), { method: "DELETE" });
            toast("Backup target deleted", { type: "warning" });
            loadExternalBackupsPanel();
          } catch (err) { toast(err.message, true); }
        };
        if (typeof window.askConfirm === "function") {
          window.askConfirm({
            title: t("extBackup.confirmDeleteTitle", "Delete Backup Target?"),
            message: t("extBackup.confirmDeleteMsg", "Removes saved credentials from RedRelay (does not delete existing data inside your database)."),
            btnText: t("extBackup.deleteBtn", "Delete"),
            onConfirm: doDel
          });
        } else { doDel(); }
      });
    });

    mount.querySelectorAll("[data-ext-restore]").forEach((b) => {
      b.addEventListener("click", () => {
        const sid = b.getAttribute("data-ext-restore");
        const tid = b.getAttribute("data-ext-target");
        const selNode = ($("rrExtRunNodeSel") && $("rrExtRunNodeSel").value) || activeId;
        if (!selNode) return toast(t("common.selectNodeFirst", "Select or link a node first."), true);
        const doRestore = async () => {
          try {
            const res = await api("/api/backups/restore", {
              method: "POST",
              body: { snapshotId: sid, targetId: tid || undefined, nodeId: selNode, confirm: "RESTORE" }
            });
            toast("Restored " + Number(res.imported || 0) + " keys onto node!", { type: "success" });
          } catch (err) { toast(err.message, true); }
        };
        if (typeof window.askConfirm === "function") {
          window.askConfirm({
            title: t("extBackup.confirmRestoreTitle", "Restore Cloud Snapshot?"),
            message: t("extBackup.confirmRestoreMsg", "Flushes current keys on the target Redis node and restores snapshot {{id}} with SHA-256 verification.", { id: sid }),
            requireWord: "RESTORE",
            btnText: t("extBackup.restoreBtn", "Restore"),
            onConfirm: doRestore
          });
        } else { doRestore(); }
      });
    });
  }

  async function loadExternalBackupsPanel() {
    const mount = $("rrExtBackupsMount");
    if (!mount) return;
    try {
      const [tgtRes, snapRes] = await Promise.all([
        api("/api/backups/targets"),
        api("/api/backups/snapshots").catch(() => ({ snapshots: [] }))
      ]);
      cacheTargets = tgtRes.targets || [];
      cacheOauthConfigured = Boolean(tgtRes.supabaseOauthConfigured);
      cacheSnapshots = snapRes.snapshots || [];
      renderMount();

      if (!oauthHandledOnBoot) {
        oauthHandledOnBoot = true;
        const qp = new URLSearchParams(window.location.search || "");
        const st = qp.get("supabase_oauth");
        const sess = qp.get("session");
        if (st === "pick" && sess) {
          try { window.history.replaceState({}, document.title, window.location.pathname + "#backups"); } catch {}
          openSupabaseProjectPicker(sess);
        } else if (st === "error") {
          toast(qp.get("msg") || "Supabase OAuth authorization failed", true);
          try { window.history.replaceState({}, document.title, window.location.pathname + "#backups"); } catch {}
        }
      }
    } catch (err) {
      mount.innerHTML = '<div class="alert alert-err mb-14">' + esc(err.message) + "</div>";
    }
  }

  window.loadExternalBackupsPanel = loadExternalBackupsPanel;
  if (window.RRI18n && typeof window.RRI18n.onChange === "function") {
    window.RRI18n.onChange(() => { if ($("rrExtBackupsMount") && !$("tab-backups").classList.contains("hidden")) renderMount(); });
  }
})();
