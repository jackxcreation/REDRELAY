(function () {
  "use strict";

  var savedTheme = "dark";
  try { savedTheme = localStorage.getItem("rr_theme_v5") || "dark"; } catch {}
  document.documentElement.setAttribute("data-theme", savedTheme);

  var tBtn = document.getElementById("stThemeBtn");
  function syncTheme() {
    if (!tBtn) return;
    var cur = document.documentElement.getAttribute("data-theme") || "dark";
    tBtn.textContent = cur === "dark" ? "Light Mode" : "Dark Mode";
  }
  syncTheme();
  if (tBtn) {
    tBtn.addEventListener("click", function () {
      var next = (document.documentElement.getAttribute("data-theme") || "dark") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem("rr_theme_v5", next); } catch {}
      syncTheme();
    });
  }

  function fmtUptime(sec) {
    var s = Math.max(0, Number(sec || 0));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m";
    var h = Math.floor(s / 3600);
    return h < 24 ? (h + "h " + Math.floor((s % 3600) / 60) + "m") : (Math.floor(h / 24) + "d " + (h % 24) + "h");
  }

  function setTxt(id, val) {
    var el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  async function checkStatus() {
    var t0 = Date.now();
    try {
      var r = await fetch("/api/public/status", { credentials: "same-origin" });
      var d = await r.json().catch(function () { return null; });
      var ms = Date.now() - t0;
      if (!d) throw new Error("Unreachable");

      var ok = Boolean(d.ok && d.dbConnected);
      setTxt("stHeadline", ok ? "All Core Systems Operational" : "Central Hub Degraded / Warming Up");
      setTxt("stApiVal", (r.ok ? "Operational" : "Degraded") + " · " + ms + "ms response");
      setTxt("stDbVal", d.dbConnected ? "Connected & Ready" : "Connecting / Reconnecting");
      setTxt("stUpVal", fmtUptime(d.uptimeSec) + " · Hub v" + (d.version || "3.0.0"));
      setTxt("stUpdatedAt", "Checked " + new Date().toLocaleTimeString());
    } catch {
      setTxt("stHeadline", "Unable to Reach Central Hub");
      setTxt("stApiVal", "Offline or cold-starting");
      setTxt("stDbVal", "Unknown");
      setTxt("stUpdatedAt", "Retrying in 30s");
    }
  }

  var refBtn = document.getElementById("stRefreshBtn");
  if (refBtn) refBtn.addEventListener("click", checkStatus);
  checkStatus();
  setInterval(function () { if (!document.hidden) checkStatus(); }, 30000);
})();
