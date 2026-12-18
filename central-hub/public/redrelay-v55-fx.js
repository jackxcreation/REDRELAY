(function () {
  "use strict";

  function fireAtp() {
    let el = document.getElementById("rrV55AtpBar");
    if (!el) {
      el = document.createElement("div");
      el.id = "rrV55AtpBar";
      el.className = "rr-v55-atp-bar";
      document.body.appendChild(el);
    }
    el.classList.add("active");
    el.style.width = "40%";
    requestAnimationFrame(() => { el.style.width = "92%"; });
    setTimeout(() => {
      el.style.width = "100%";
      setTimeout(() => { el.classList.remove("active"); el.style.width = "0%"; }, 180);
    }, 220);
  }

  document.addEventListener("click", (e) => {
    const tabBtn = e.target && e.target.closest ? e.target.closest('[role="tab"], .rr-pf-subtab, .rr-flt-subtab, .rr-tok-subtab, .rr-rel-subtab, .rr-ren-subtab') : null;
    if (tabBtn) {
      tabBtn.classList.remove("rr-v55-select-pop");
      void tabBtn.offsetWidth;
      tabBtn.classList.add("rr-v55-select-pop");
      fireAtp();
    }
  });

  window.verifyReleaseReadiness = async function v55VerifyRelease() {
    if (typeof window.api !== "function") return null;
    const r = await window.api("/api/release/verify");
    if (r && r.ok && typeof window.toast === "function") {
      window.toast("Release Check: DB=" + (r.dbConnected ? "OK" : "ERR") + " · Nodes " + r.nodesOnline + "/" + r.nodesTotal + " · GH=" + (r.integrations.github ? "ON" : "OFF") + " · TG=" + (r.integrations.telegram ? "ON" : "OFF"), { type: "success" });
    }
    return r;
  };
})();
