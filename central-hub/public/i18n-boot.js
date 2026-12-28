(function () {
  "use strict";
  function mountClassic() {
    if (!window.RRI18n) return;
    window.RRI18n.init().then(() => {
      // Mount Language & Timezone selectors in auth nav or console topbar if present
      const targets = [
        document.querySelector(".ap-nav-right"),
        document.querySelector(".topbar-right")
      ].filter(Boolean);
      for (const bar of targets) {
        if (!bar.querySelector("[data-rr-lang-select]")) {
          const sel = window.RRI18n.createLanguageSelect("rr-lang-select");
          bar.insertBefore(sel, bar.firstChild);
        }
        if (bar.classList.contains("topbar-right")) {
          if (!bar.querySelector("[data-rr-tz-select]") && typeof window.RRI18n.createTimezoneSelect === "function") {
            const tzSel = window.RRI18n.createTimezoneSelect("rr-lang-select");
            bar.insertBefore(tzSel, bar.firstChild);
          }
          if (!bar.querySelector(".rr-region-badge")) {
            const badge = document.createElement("span");
            badge.className = "rr-region-badge hidden";
            badge.id = "rrClassicRegionBadge";
            bar.insertBefore(badge, bar.firstChild);
            window.RRI18n.renderRegionBadge(badge);
          }
        }
      }
      window.RRI18n.onChange(() => {
        const badge = document.getElementById("rrClassicRegionBadge");
        if (badge) window.RRI18n.renderRegionBadge(badge);
      });
    });
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountClassic);
  } else {
    mountClassic();
  }
})();
