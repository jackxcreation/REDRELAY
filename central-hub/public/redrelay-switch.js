(function () {
  "use strict";

  const esc = (s) => {
    if (typeof window.esc === "function") return window.esc(s);
    const amp = String.fromCharCode(38);
    const map = {};
    map[amp] = amp + "amp;";
    map["<"] = amp + "lt;";
    map[">"] = amp + "gt;";
    map['"'] = amp + "quot;";
    map["'"] = amp + "#39;";
    return String(s ?? "").replace(/[&<>"']/g, (c) => map[c] || c);
  };

  async function reqApi(url, opts) {
    if (typeof window.api === "function") return window.api(url, opts);
    const o = opts || {};
    const res = await fetch(url, {
      method: o.method || "GET",
      credentials: "same-origin",
      headers: Object.assign({ "X-Requested-With": "RedRelayUI" }, o.body ? { "Content-Type": "application/json" } : {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function showToast(msg, type) {
    if (typeof window.toast === "function") return window.toast(msg, type === "error");
    console.log("[LiveSwitch]", msg);
  }

  function runtimeLabel(rt) {
    const k = String(rt || "termux").toLowerCase();
    if (k === "github") return "GitHub Cloud";
    if (k === "render") return "Render Cloud";
    if (k === "pc" || k === "desktop") return "PC / VPS";
    return "Termux Phone";
  }

  async function openLiveSwitchModal() {
    const old = document.getElementById("rrLiveSwitchModal");
    if (old) old.remove();

    let nodes = (window.state && Array.isArray(window.state.nodes)) ? window.state.nodes : [];
    try {
      const fresh = await reqApi("/api/nodes");
      if (fresh && Array.isArray(fresh.nodes)) {
        nodes = fresh.nodes;
        if (window.state) window.state.nodes = nodes;
      }
    } catch {}

    if (nodes.length < 2) {
      return showToast("Kam se kam 2 nodes linked hone chahiye (e.g. Termux + GitHub ya Render) switch karne ke liye.", "error");
    }

    let selectedSourceId = (window.state && window.state.activeNodeId) || nodes[0].nodeId;
    if (!nodes.some((n) => n.nodeId === selectedSourceId)) selectedSourceId = nodes[0].nodeId;

    const pickDefaultTarget = (srcId) => {
      const candidates = nodes.filter((n) => n.nodeId !== srcId);
      const live = candidates.find((n) => n.online) || candidates[0];
      return live ? live.nodeId : "";
    };
    let selectedTargetId = pickDefaultTarget(selectedSourceId);

    const m = document.createElement("div");
    m.id = "rrLiveSwitchModal";
    m.className = "modal-bg";
    m.setAttribute("role", "dialog");
    m.setAttribute("aria-modal", "true");
    m.style.zIndex = "240";

    const renderModalContent = () => {
      const srcNode = nodes.find((n) => n.nodeId === selectedSourceId) || nodes[0];
      const others = nodes.filter((n) => n.nodeId !== srcNode.nodeId);
      if (!others.some((n) => n.nodeId === selectedTargetId)) selectedTargetId = pickDefaultTarget(srcNode.nodeId);

      const fromOpts = nodes.map((n) =>
        '<option value="' + esc(n.nodeId) + '"' + (n.nodeId === srcNode.nodeId ? " selected" : "") + '>' +
          (n.online ? "[ONLINE] " : "[OFFLINE] ") + esc(n.nodeName) + " [" + esc(runtimeLabel(n.runtimeType)) + "] - " + Number((n.redis && n.redis.totalKeys) || 0) + " keys" +
        "</option>"
      ).join("");

      const targetCards = others.map((n) => {
        const sel = n.nodeId === selectedTargetId;
        const border = sel ? "border:1.5px solid var(--cyan);background:rgba(56,189,248,0.14);" : "border:1px solid rgba(255,255,255,0.12);background:rgba(10,15,28,0.55);";
        return '<button type="button" data-sw-target="' + esc(n.nodeId) + '" style="width:100%;text-align:left;padding:11px 13px;border-radius:12px;margin-bottom:8px;cursor:pointer;color:var(--text);display:flex;align-items:center;justify-content:space-between;gap:10px;' + border + '">' +
          '<div><div style="font-weight:800;font-size:13.5px;">' + esc(n.nodeName) + ' <span class="badge b-purple" style="margin-left:6px;">' + esc(runtimeLabel(n.runtimeType)) + '</span></div>' +
          '<div class="mono muted" style="font-size:11px;margin-top:3px;">' + esc(n.nodeId) + ' | Keys: ' + Number((n.redis && n.redis.totalKeys) || 0) + ' | Apps: ' + Number(n.activeAppConnections || 0) + '</div></div>' +
          '<span class="badge ' + (n.online ? "b-green" : "b-red") + '">' + (n.online ? "ONLINE" : "OFFLINE") + '</span>' +
        "</button>";
      }).join("");

      m.innerHTML =
        '<div class="modal modal-lg" style="max-width:580px;border-color:rgba(56,189,248,0.45);">' +
          '<div class="modal-head">' +
            '<div><h3 style="margin:0;">1-Click Zero-Downtime Live Switch</h3><div class="muted" style="font-size:12px;margin-top:3px;">Transfer DBs, Keys, Secret URLs and Live App Connections with 0ms drop</div></div>' +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrSwClose">X</button>' +
          "</div>" +
          '<div class="field">' +
            '<label>FROM (SOURCE NODE)</label>' +
            '<select id="rrSwFromSel" style="width:100%;">' + fromOpts + "</select>" +
            '<div class="mono muted" style="font-size:11px;margin-top:5px;">' +
              (srcNode.online
                ? ("Live keys: " + Number((srcNode.redis && srcNode.redis.totalKeys) || 0) + " | Active Apps: " + Number(srcNode.activeAppConnections || 0))
                : "Source node is OFFLINE - latest Hub snapshot + all secret URLs will be transferred safely.") +
            "</div>" +
          "</div>" +
          '<div class="field">' +
            '<label>TO (SELECT TARGET ONLINE NODE)</label>' +
            '<div id="rrSwTargets">' + targetCards + "</div>" +
          "</div>" +
          '<div class="card mb-12" style="padding:10px 12px;background:rgba(16,185,129,0.08);border-color:rgba(16,185,129,0.28);font-size:12px;">' +
            '<label class="flex items-center gap-8 mb-6" style="cursor:pointer;"><input type="checkbox" id="rrSwDataChk" checked /> Transfer all Databases (0-31), Keys, TTLs and Labels</label>' +
            '<label class="flex items-center gap-8 mb-6" style="cursor:pointer;"><input type="checkbox" id="rrSwTokChk" checked /> Transfer all Secret URLs (<code>REDRELAY_URI</code> / <code>jrt_</code> tokens) - no .env edit</label>' +
            '<div class="muted" style="font-size:11px;margin-top:4px;">Open WebSocket apps stay connected in-place - server ko pata bhi nahi chalega!</div>' +
          "</div>" +
          '<div id="rrSwStatus" class="hidden alert alert-info mb-12" style="font-size:12.5px;"></div>' +
          '<div class="flex gap-8">' +
            '<button type="button" class="btn btn-ghost" id="rrSwCancel" style="flex:1;">Cancel</button>' +
            '<button type="button" class="btn btn-cyan" id="rrSwRun" style="flex:2;font-weight:800;">Switch + Transfer Now</button>' +
          "</div>" +
        "</div>";

      m.querySelector("#rrSwClose").addEventListener("click", () => m.remove());
      m.querySelector("#rrSwCancel").addEventListener("click", () => m.remove());
      m.querySelector("#rrSwFromSel").addEventListener("change", (ev) => {
        selectedSourceId = ev.target.value;
        selectedTargetId = pickDefaultTarget(selectedSourceId);
        renderModalContent();
      });

      m.querySelector("#rrSwRun").addEventListener("click", async () => {
        const targetObj = others.find((x) => x.nodeId === selectedTargetId);
        if (!targetObj) return showToast("Target node select karo", "error");
        if (!targetObj.online) return showToast(targetObj.nodeName + " abhi OFFLINE hai. Pehle use online lao.", "error");

        const runBtn = m.querySelector("#rrSwRun");
        const stBox = m.querySelector("#rrSwStatus");
        runBtn.disabled = true;
        runBtn.textContent = "Transferring Live (Zero Drop)...";
        stBox.className = "alert alert-info mb-12";
        stBox.textContent = "Syncing all DBs, keys, TTLs, and secret URLs inside Zero-Drop Bridge...";

        try {
          const res = await reqApi("/api/nodes/" + encodeURIComponent(srcNode.nodeId) + "/seamless-transfer", {
            method: "POST",
            body: {
              targetNodeId: selectedTargetId,
              transferData: Boolean(m.querySelector("#rrSwDataChk").checked),
              transferTokens: Boolean(m.querySelector("#rrSwTokChk").checked),
              transferDbMeta: true
            }
          });

          stBox.className = "alert alert-ok mb-12";
          stBox.textContent = "LIVE SWITCH DONE! " + res.keysTransferred + " keys (" + res.dbsTransferred + " DBs), " + res.tokensTransferred + " secret URLs -> " + res.targetNodeName + ". Live sockets kept alive: " + res.liveSocketsRepointed + " (0 dropped!).";
          showToast("Switched to " + res.targetNodeName + " with 0 dropped connections!");

          if (typeof window.loadNodes === "function") await window.loadNodes(selectedTargetId).catch(() => {});
          if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
          if (window.state && typeof window.loadTab === "function") window.loadTab(window.state.tab);
          setTimeout(() => { if (document.body.contains(m)) m.remove(); }, 1800);
        } catch (err) {
          stBox.className = "alert alert-err mb-12";
          stBox.textContent = "Transfer failed: " + (err.message || "Unknown error");
          runBtn.disabled = false;
          runBtn.textContent = "Switch + Transfer Now";
        }
      });
    };

    m.addEventListener("click", (e) => {
      if (e.target === m) m.remove();
      const tBtn = e.target.closest("[data-sw-target]");
      if (tBtn) {
        selectedTargetId = tBtn.getAttribute("data-sw-target");
        renderModalContent();
      }
    });

    renderModalContent();
    document.body.appendChild(m);
  }

  function injectSwitchButtons() {
    const devSw = document.querySelector(".device-switcher");
    if (devSw && !document.getElementById("rrSideLiveSwitchBtn")) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = "rrSideLiveSwitchBtn";
      b.className = "btn btn-cyan btn-xs";
      b.style.width = "100%";
      b.style.marginTop = "8px";
      b.style.fontWeight = "800";
      b.textContent = "Live Switch Node";
      b.addEventListener("click", openLiveSwitchModal);
      devSw.appendChild(b);
    }

    const topRight = document.querySelector(".topbar-right");
    if (topRight && !document.getElementById("rrTopLiveSwitchBtn")) {
      const b = document.createElement("button");
      b.type = "button";
      b.id = "rrTopLiveSwitchBtn";
      b.className = "btn btn-cyan btn-sm";
      b.textContent = "Live Switch";
      b.title = "1-Click Zero-Downtime Database, Key and Secret Transfer";
      b.addEventListener("click", openLiveSwitchModal);
      topRight.insertBefore(b, topRight.firstChild);
    }
  }

  window.openLiveSwitchModal = openLiveSwitchModal;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => { injectSwitchButtons(); setTimeout(injectSwitchButtons, 900); });
  } else {
    injectSwitchButtons();
    setTimeout(injectSwitchButtons, 900);
  }
})();
