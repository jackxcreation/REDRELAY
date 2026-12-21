(function () {
  "use strict";

  // v5.7: Duplicate ATP laser & select-pop removed (single progress bar lives in redrelay-polish.js)

  window.verifyReleaseReadiness = async function v55VerifyRelease() {
    if (typeof window.api !== "function") return null;
    const r = await window.api("/api/release/verify");
    if (r && r.ok && typeof window.toast === "function") {
      window.toast("Release Check: DB=" + (r.dbConnected ? "OK" : "ERR") + " · Nodes " + r.nodesOnline + "/" + r.nodesTotal + " · GH=" + (r.integrations.github ? "ON" : "OFF") + " · TG=" + (r.integrations.telegram ? "ON" : "OFF"), { type: "success" });
    }
    return r;
  };
})();
