(function () {
  "use strict";

  var COFFEE_SVG = '<svg class="rr-cof-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><line x1="6" y1="1" x2="6" y2="4"/><line x1="10" y1="1" x2="10" y2="4"/><line x1="14" y1="1" x2="14" y2="4"/></svg>';

  var sponsorCfg = null;
  var cfgPromise = null;

  function esc(s) {
    if (typeof window.esc === "function") return window.esc(s);
    return String(s ?? "").replace(/[&<>"']/g, function (m) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m];
    });
  }

  function notify(msg, isErr) {
    if (typeof window.toast === "function") {
      window.toast(msg, { type: isErr ? "error" : "success" });
      return;
    }
    var el = document.getElementById("rsToast") || document.getElementById("lpToast");
    if (el) {
      el.textContent = msg;
      el.style.borderColor = isErr ? "rgba(239,68,68,0.5)" : "rgba(16,185,129,0.5)";
      el.style.color = isErr ? "#fca5a5" : "#34d399";
      el.classList.add("show");
      clearTimeout(notify._t);
      notify._t = setTimeout(function () { el.classList.remove("show"); }, 2400);
    }
  }

  async function copyPlain(str, label) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(str);
        notify("Copied " + (label || "text") + "!");
        return;
      }
    } catch {}
    try {
      var ta = document.createElement("textarea");
      ta.value = str;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      notify("Copied " + (label || "text") + "!");
    } catch {}
  }

  async function loadSponsorConfig() {
    if (sponsorCfg) return sponsorCfg;
    if (!cfgPromise) {
      cfgPromise = fetch("/api/public/sponsor", { credentials: "same-origin" })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .then(function (d) {
          sponsorCfg = (d && d.ok && d.sponsor) ? d.sponsor : {
            enabled: true,
            headline: "Buy the creator a coffee",
            note: "RedRelay is free to self-host with no paywalls. Voluntary tips help keep the relay servers online and fund more late-night engineering hours.",
            upi: { enabled: false, id: "", name: "Chandan Tripathy" },
            paypal: { enabled: false, handle: "", url: "" },
            bmc: { enabled: false, url: "" },
            ghSponsorsUrl: "",
            kofiUrl: "",
            repoUrl: "https://github.com/jackxcreation/REDRELAY"
          };
          return sponsorCfg;
        })
        .catch(function () {
          sponsorCfg = {
            enabled: true,
            headline: "Buy the creator a coffee",
            note: "RedRelay is free to self-host with no paywalls. Voluntary tips help keep the relay servers online.",
            upi: { enabled: false, id: "", name: "Chandan Tripathy" },
            paypal: { enabled: false, handle: "", url: "" },
            bmc: { enabled: false, url: "" },
            ghSponsorsUrl: "",
            kofiUrl: "",
            repoUrl: "https://github.com/jackxcreation/REDRELAY"
          };
          return sponsorCfg;
        });
    }
    return cfgPromise;
  }

  function buildUpiUri(upiId, upiName, amt) {
    var base = "upi://pay?pa=" + encodeURIComponent(upiId) +
      "&pn=" + encodeURIComponent(upiName || "Chandan Tripathy") +
      "&cu=INR&tn=" + encodeURIComponent("RedRelay Coffee Support");
    return amt && Number(amt) > 0 ? (base + "&am=" + encodeURIComponent(Number(amt).toFixed(2).replace(/\.00$/, ""))) : base;
  }

  function getAvailableChannels(cfg) {
    var ch = [];
    if (cfg.upi && cfg.upi.enabled && cfg.upi.id) ch.push({ id: "upi", label: "India · UPI" });
    if (cfg.paypal && cfg.paypal.enabled && cfg.paypal.url) ch.push({ id: "paypal", label: "PayPal" });
    if (cfg.bmc && cfg.bmc.enabled && cfg.bmc.url) ch.push({ id: "bmc", label: "Buy Me a Coffee" });
    if (cfg.ghSponsorsUrl || cfg.kofiUrl) ch.push({ id: "more", label: "Other Links" });
    return ch;
  }

  function mountTipWidget(container, cfg, opts) {
    if (!container) return;
    var o = opts || {};
    var channels = getAvailableChannels(cfg);
    var st = {
      tab: channels.length ? channels[0].id : "none",
      upiStep: 1,
      amount: 99,
      paypalAmt: 5,
      utr: "",
      supporterName: "",
      note: "",
      err: "",
      busy: false,
      submittedCode: ""
    };

    function render() {
      if (!channels.length) {
        container.innerHTML =
          '<div class="rr-cof-box">' +
            '<div class="rr-cof-box-title"><span>Support Channels</span><span>Not Configured Yet</span></div>' +
            '<p class="rr-cof-note" style="margin-bottom:12px;">Direct tip handles (UPI, PayPal, or Buy Me a Coffee) are currently switched off in environment settings. Starring RedRelay on GitHub or sharing feedback genuinely helps just as much.</p>' +
            '<div class="rr-cof-actions"><a href="' + esc(cfg.repoUrl || "https://github.com/jackxcreation/REDRELAY") + '" target="_blank" rel="noopener noreferrer" class="rr-cof-btn rr-cof-btn-amber">Star RedRelay on GitHub ↗</a></div>' +
          "</div>";
        return;
      }

      var tabsHtml = channels.length > 1
        ? ('<div class="rr-cof-tabs" role="tablist">' +
            channels.map(function (c) {
              return '<button type="button" role="tab" aria-selected="' + (st.tab === c.id ? "true" : "false") + '" class="rr-cof-tab' + (st.tab === c.id ? " active" : "") + '" data-tip-tab="' + c.id + '">' + esc(c.label) + "</button>";
            }).join("") +
          "</div>")
        : "";

      var bodyHtml = "";
      var errHtml = st.err ? ('<div class="rr-cof-msg">' + esc(st.err) + "</div>") : "";

      if (st.tab === "upi") {
        var stepBar =
          '<div class="rr-cof-steps">' +
            '<div class="rr-cof-step' + (st.upiStep === 1 ? " active" : st.upiStep > 1 ? " done" : "") + '">1. Amount</div>' +
            '<div class="rr-cof-step' + (st.upiStep === 2 ? " active" : st.upiStep > 2 ? " done" : "") + '">2. QR / UPI</div>' +
            '<div class="rr-cof-step' + (st.upiStep === 3 ? " active" : st.upiStep > 3 ? " done" : "") + '">3. UTR (Opt.)</div>' +
          "</div>";

        if (st.upiStep === 1) {
          bodyHtml =
            '<div class="rr-cof-box">' +
              '<div class="rr-cof-box-title"><span>India · UPI (0% Fee · GPay / PhonePe / Paytm)</span><span>Step 1 of 3</span></div>' +
              stepBar + errHtml +
              '<div class="rr-cof-amts">' +
                [49, 99, 199, 499].map(function (v) {
                  return '<button type="button" class="rr-cof-amt-btn' + (Number(st.amount) === v ? " active" : "") + '" data-tip-amt="' + v + '">₹' + v + "</button>";
                }).join("") +
              "</div>" +
              '<div class="rr-cof-field">' +
                '<label for="rrTipAmtIn">Or enter a custom amount (INR)</label>' +
                '<input id="rrTipAmtIn" type="number" min="1" max="100000" step="1" value="' + esc(st.amount) + '" placeholder="e.g. 99" />' +
              "</div>" +
              '<div class="rr-cof-actions"><button type="button" class="rr-cof-btn rr-cof-btn-amber" id="rrTipUpiNextBtn">Continue to QR &amp; UPI →</button></div>' +
            "</div>";
        } else if (st.upiStep === 2) {
          var upiUri = buildUpiUri(cfg.upi.id, cfg.upi.name, st.amount);
          var qrSvg = (window.RedRelayQR && typeof window.RedRelayQR.renderSvg === "function")
            ? window.RedRelayQR.renderSvg(upiUri, { size: 170, margin: 3 })
            : "";
          bodyHtml =
            '<div class="rr-cof-box">' +
              '<div class="rr-cof-box-title"><span>Scan QR or Open UPI App · ₹' + esc(st.amount) + '</span><span>Step 2 of 3</span></div>' +
              stepBar +
              '<div class="rr-cof-qr-layout">' +
                '<div class="rr-cof-qr-frame">' + (qrSvg || '<div style="padding:18px;color:#0f172a;font-size:12px;">Use UPI ID →</div>') + "</div>" +
                '<div>' +
                  '<div style="font-size:13px;font-weight:700;margin-bottom:4px;">Pay ₹' + esc(st.amount) + " to " + esc(cfg.upi.name || "Creator") + "</div>" +
                  '<div style="font-size:11.5px;color:#94a3b8;">Scan this dynamic QR with Google Pay, PhonePe, Paytm, or BHIM — or copy the UPI ID below.</div>' +
                  '<div class="rr-cof-upi-row"><code>' + esc(cfg.upi.id) + '</code><button type="button" class="rr-cof-mini-copy" id="rrTipCopyUpiBtn">Copy</button></div>' +
                  '<div style="display:flex;gap:6px;flex-wrap:wrap;"><a href="' + esc(upiUri) + '" class="rr-cof-btn rr-cof-btn-green" style="flex:1;">Open UPI App (₹' + esc(st.amount) + ") ↗</a>" +
                  '<button type="button" class="rr-cof-btn" id="rrTipDlQrBtn" style="flex:0 0 auto;min-width:auto;padding:9px 11px;">⬇ QR PNG</button></div>' +
                "</div>" +
              "</div>" +
              '<div class="rr-cof-actions">' +
                '<button type="button" class="rr-cof-btn" id="rrTipBackAmtBtn">← Change Amount</button>' +
                '<button type="button" class="rr-cof-btn rr-cof-btn-amber" id="rrTipPaidUtrBtn">I\'ve Paid · Add UTR (Optional)</button>' +
              "</div>" +
              '<div style="text-align:center;margin-top:8px;"><button type="button" class="rr-cof-later" id="rrTipSkipDirectBtn">Already paid? Skip UTR &amp; Finish</button></div>' +
            "</div>";
        } else if (st.upiStep === 3) {
          bodyHtml =
            '<div class="rr-cof-box">' +
              '<div class="rr-cof-box-title"><span>Optional Payment Reference (UTR)</span><span>Step 3 of 3</span></div>' +
              stepBar + errHtml +
              '<p class="rr-cof-note" style="margin-bottom:10px;">Adding your 12-digit UPI UTR helps me match and verify your tip in my bank statement. This step is completely optional—feel free to skip.</p>' +
              '<div class="rr-cof-field"><label for="rrTipUtrIn">UTR / Reference ID (Optional)</label><input id="rrTipUtrIn" type="text" maxlength="36" value="' + esc(st.utr) + '" placeholder="e.g. 435612345678" /></div>' +
              '<div class="rr-cof-field"><label for="rrTipNameIn">Your Name or @Handle (Optional)</label><input id="rrTipNameIn" type="text" maxlength="60" value="' + esc(st.supporterName) + '" placeholder="e.g. @rahul_dev" /></div>' +
              '<div class="rr-cof-field"><label for="rrTipNoteIn">Short Note (Optional)</label><input id="rrTipNoteIn" type="text" maxlength="180" value="' + esc(st.note) + '" placeholder="Keep building RedRelay!" /></div>' +
              '<div class="rr-cof-actions">' +
                '<button type="button" class="rr-cof-btn" id="rrTipSkipUtrBtn">Skip</button>' +
                '<button type="button" class="rr-cof-btn rr-cof-btn-green" id="rrTipSubmitUtrBtn"' + (st.busy ? " disabled" : "") + '>' + (st.busy ? "Saving..." : "Submit UTR &amp; Finish") + "</button>" +
              "</div>" +
            "</div>";
        } else {
          bodyHtml =
            '<div class="rr-cof-box rr-cof-thanks">' +
              "<h4>Thank you for backing an independent builder!</h4>" +
              "<p>Your support directly helps keep RedRelay free, fast, and actively maintained.</p>" +
              "<p>Whether you sent a tip or just took a minute to read my story, I genuinely appreciate you being part of this journey.</p>" +
              (st.submittedCode ? ('<div style="font-family:ui-monospace,monospace;font-size:11px;color:#38bdf8;margin:10px 0;">Reference Saved: ' + esc(st.submittedCode) + "</div>") : "") +
              '<div class="rr-cof-actions" style="margin-top:14px;">' +
                '<button type="button" class="rr-cof-btn" id="rrTipResetBtn">Send Another Tip</button>' +
                (o.onClose ? '<button type="button" class="rr-cof-btn rr-cof-btn-amber" id="rrTipDoneCloseBtn">Done</button>' : "") +
              "</div>" +
            "</div>";
        }
      } else if (st.tab === "paypal") {
        var ppBase = String(cfg.paypal.url || "").replace(/\/+$/, "");
        var ppLink = st.paypalAmt > 0 ? (ppBase + "/" + st.paypalAmt + "USD") : ppBase;
        bodyHtml =
          '<div class="rr-cof-box">' +
            '<div class="rr-cof-box-title"><span>International · PayPal.me</span><span>Voluntary USD</span></div>' +
            '<p class="rr-cof-note" style="margin-bottom:10px;">Choose a quick coffee amount or enter any amount directly on PayPal.</p>' +
            '<div class="rr-cof-amts">' +
              [2, 5, 10, 20].map(function (v) {
                return '<button type="button" class="rr-cof-amt-btn' + (Number(st.paypalAmt) === v ? " active" : "") + '" data-pp-amt="' + v + '">$' + v + "</button>";
              }).join("") +
            "</div>" +
            '<div class="rr-cof-upi-row"><code>' + esc(cfg.paypal.handle ? ("paypal.me/" + cfg.paypal.handle) : ppBase) + '</code><button type="button" class="rr-cof-mini-copy" id="rrTipCopyPpBtn">Copy</button></div>' +
            '<div class="rr-cof-actions"><a href="' + esc(ppLink) + '" target="_blank" rel="noopener noreferrer" class="rr-cof-btn rr-cof-btn-blue">Tip $' + esc(st.paypalAmt) + " via PayPal ↗</a></div>" +
          "</div>";
      } else if (st.tab === "bmc") {
        bodyHtml =
          '<div class="rr-cof-box">' +
            '<div class="rr-cof-box-title"><span>International · Card / Apple Pay</span><span>Buy Me a Coffee</span></div>' +
            '<p class="rr-cof-note" style="margin-bottom:12px;">Prefer card payment? Leave a voluntary coffee tip on Buy Me a Coffee — no account required.</p>' +
            '<div class="rr-cof-actions"><a href="' + esc(cfg.bmc.url) + '" target="_blank" rel="noopener noreferrer" class="rr-cof-btn rr-cof-btn-amber">' + COFFEE_SVG + " Open Buy Me a Coffee ↗</a></div>" +
          "</div>";
      } else if (st.tab === "more") {
        var extraBtns = [];
        if (cfg.ghSponsorsUrl) extraBtns.push('<a href="' + esc(cfg.ghSponsorsUrl) + '" target="_blank" rel="noopener noreferrer" class="rr-cof-btn">GitHub Sponsors ↗</a>');
        if (cfg.kofiUrl) extraBtns.push('<a href="' + esc(cfg.kofiUrl) + '" target="_blank" rel="noopener noreferrer" class="rr-cof-btn">Ko-fi / Tip Link ↗</a>');
        bodyHtml =
          '<div class="rr-cof-box"><div class="rr-cof-box-title"><span>Additional Support Links</span><span>Voluntary</span></div><div class="rr-cof-actions">' + extraBtns.join("") + "</div></div>";
      }

      container.innerHTML = tabsHtml + bodyHtml;
    }

    container.addEventListener("click", async function (e) {
      var tBtn = e.target.closest("[data-tip-tab]");
      if (tBtn) { st.tab = tBtn.getAttribute("data-tip-tab"); st.err = ""; render(); return; }
      var aBtn = e.target.closest("[data-tip-amt]");
      if (aBtn) { st.amount = Number(aBtn.getAttribute("data-tip-amt")); st.err = ""; render(); return; }
      var ppBtn = e.target.closest("[data-pp-amt]");
      if (ppBtn) { st.paypalAmt = Number(ppBtn.getAttribute("data-pp-amt")); render(); return; }

      if (e.target.closest("#rrTipUpiNextBtn")) {
        var inp = container.querySelector("#rrTipAmtIn");
        var amtVal = inp ? Math.round(Number(inp.value)) : st.amount;
        if (!Number.isFinite(amtVal) || amtVal < 1 || amtVal > 100000) {
          st.err = "Please enter an amount between ₹1 and ₹1,00,000."; render(); return;
        }
        st.amount = amtVal; st.err = ""; st.upiStep = 2; render(); return;
      }
      if (e.target.closest("#rrTipBackAmtBtn")) { st.upiStep = 1; st.err = ""; render(); return; }
      if (e.target.closest("#rrTipPaidUtrBtn")) { st.upiStep = 3; st.err = ""; render(); return; }
      if (e.target.closest("#rrTipSkipDirectBtn") || e.target.closest("#rrTipSkipUtrBtn")) { st.upiStep = 4; st.submittedCode = ""; st.err = ""; render(); return; }
      if (e.target.closest("#rrTipResetBtn")) { st.upiStep = 1; st.utr = ""; st.note = ""; st.err = ""; st.submittedCode = ""; render(); return; }
      if (e.target.closest("#rrTipDoneCloseBtn") && typeof o.onClose === "function") { o.onClose(); return; }
      if (e.target.closest("#rrTipCopyUpiBtn") && cfg.upi && cfg.upi.id) { copyPlain(cfg.upi.id, "UPI ID"); return; }
      if (e.target.closest("#rrTipDlQrBtn")) {
        var svgEl = container.querySelector(".rr-cof-qr-frame svg");
        if (!svgEl) return;
        try {
          var svgData = new XMLSerializer().serializeToString(svgEl);
          var blob = new Blob([svgData], { type: "image/svg+xml;charset=utf-8" });
          var url = URL.createObjectURL(blob);
          var img = new Image();
          img.onload = function () {
            var c = document.createElement("canvas");
            c.width = 420; c.height = 420;
            var ctx = c.getContext("2d");
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, 420, 420);
            ctx.drawImage(img, 20, 20, 380, 380);
            URL.revokeObjectURL(url);
            var a = document.createElement("a");
            a.href = c.toDataURL("image/png");
            a.download = "redrelay-upi-qr-" + st.amount + ".png";
            a.click();
            notify("Downloaded UPI QR PNG!");
          };
          img.src = url;
        } catch { notify("Could not export QR image", true); }
        return;
      }
      if (e.target.closest("#rrTipCopyPpBtn") && cfg.paypal && cfg.paypal.url) { copyPlain(cfg.paypal.url, "PayPal link"); return; }

      if (e.target.closest("#rrTipSubmitUtrBtn")) {
        var utrEl = container.querySelector("#rrTipUtrIn");
        var nameEl = container.querySelector("#rrTipNameIn");
        var noteEl = container.querySelector("#rrTipNoteIn");
        st.utr = utrEl ? utrEl.value.trim() : "";
        st.supporterName = nameEl ? nameEl.value.trim() : "";
        st.note = noteEl ? noteEl.value.trim() : "";
        if (!st.utr && !st.supporterName && !st.note) { st.upiStep = 4; render(); return; }
        if (st.utr && !/^[a-zA-Z0-9._-]{6,36}$/.test(st.utr)) {
          st.err = "UTR / Reference ID should be 6–36 letters or numbers (or leave blank and press Skip)."; render(); return;
        }
        st.busy = true; st.err = ""; render();
        try {
          var res = await fetch("/api/public/sponsor/utr", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
            body: JSON.stringify({ channel: "upi", amount: st.amount, currency: "INR", utr: st.utr, supporterName: st.supporterName, note: st.note })
          });
          var data = await res.json().catch(function () { return { ok: false, error: "HTTP " + res.status }; });
          if (!res.ok || !data.ok) throw new Error(data.error || "Could not save reference.");
          st.submittedCode = data.tipCode || "Saved";
          st.upiStep = 4;
          notify("Thank you! Reference saved.");
        } catch (err) {
          st.err = err.message || "Could not save reference right now.";
        } finally {
          st.busy = false; render();
        }
      }
    });

    render();
  }

  async function openSponsorModal() {
    var old = document.getElementById("rrSponsorModal");
    if (old) old.remove();
    var cfg = await loadSponsorConfig();

    var bd = document.createElement("div");
    bd.id = "rrSponsorModal";
    bd.className = "rr-cof-backdrop";
    bd.setAttribute("role", "dialog");
    bd.setAttribute("aria-modal", "true");
    bd.setAttribute("aria-labelledby", "rrCofTitle");
    bd.innerHTML =
      '<div class="rr-cof-modal">' +
        '<div class="rr-cof-head">' +
          '<div><div class="rr-cof-badge">' + COFFEE_SVG + '<span>100% Optional · No Paywalls</span></div><h3 id="rrCofTitle">' + esc(cfg.headline || "Buy the creator a coffee") + "</h3></div>" +
          '<button type="button" class="rr-cof-close" id="rrCofCloseBtn" aria-label="Close">✕</button>' +
        "</div>" +
        '<p class="rr-cof-note">' + esc(cfg.note || "Built out of necessity by @jackxcreation in Odisha, India. Voluntary support helps keep the relay online.") + "</p>" +
        '<div id="rrCofWidgetHost"></div>' +
        '<div class="rr-cof-foot"><a href="/support" target="_blank" rel="noopener noreferrer">Read the full story ↗</a><button type="button" class="rr-cof-later" id="rrCofLaterBtn">Maybe later</button></div>' +
      "</div>";
    document.body.appendChild(bd);

    function closeModal() { document.removeEventListener("keydown", onEsc); if (document.body.contains(bd)) bd.remove(); }
    function onEsc(ev) { if (ev.key === "Escape") closeModal(); }
    document.addEventListener("keydown", onEsc);
    bd.addEventListener("click", function (e) {
      if (e.target === bd || e.target.closest("#rrCofCloseBtn") || e.target.closest("#rrCofLaterBtn")) closeModal();
    });
    mountTipWidget(bd.querySelector("#rrCofWidgetHost"), cfg, { onClose: closeModal });
  }

  async function initSupportStoryPage() {
    var savedTheme = "dark";
    try { savedTheme = localStorage.getItem("rr_theme_v5") || "dark"; } catch {}
    document.documentElement.setAttribute("data-theme", savedTheme);

    var tBtn = document.getElementById("rsThemeBtn");
    function syncThemeLbl() {
      if (!tBtn) return;
      var cur = document.documentElement.getAttribute("data-theme") || "dark";
      tBtn.textContent = cur === "dark" ? "Light Mode" : "Dark Mode";
    }
    syncThemeLbl();
    if (tBtn) {
      tBtn.addEventListener("click", function () {
        var next = (document.documentElement.getAttribute("data-theme") || "dark") === "dark" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", next);
        try { localStorage.setItem("rr_theme_v5", next); } catch {}
        syncThemeLbl();
      });
    }

    var pBar = document.getElementById("rsProgressBar");
    var scrollRaf = false;
    function updBar() {
      scrollRaf = false;
      if (!pBar) return;
      var max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      var pct = Math.min(100, Math.max(0, (window.scrollY / max) * 100));
      pBar.style.width = pct.toFixed(1) + "%";
    }
    window.addEventListener("scroll", function () { if (!scrollRaf) { scrollRaf = true; requestAnimationFrame(updBar); } }, { passive: true });
    updBar();

    var reveals = document.querySelectorAll(".rs-reveal");
    if (typeof IntersectionObserver === "function") {
      var obs = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (en.isIntersecting) { en.target.classList.add("is-visible"); obs.unobserve(en.target); }
        });
      }, { threshold: 0.12 });
      reveals.forEach(function (el) { obs.observe(el); });
      /* rs-reveal safety fallback */
      setTimeout(function () { reveals.forEach(function (el) { el.classList.add("is-visible"); }); }, 900);
    } else {
      reveals.forEach(function (el) { el.classList.add("is-visible"); });
    }

    var cfg = await loadSponsorConfig();
    mountTipWidget(document.getElementById("rsInlineTipMount"), cfg, {});

    async function loadAdminTips() {
      var wrap = document.getElementById("rsAdminTipsWrap");
      var listMount = document.getElementById("rsAdminTipsMount");
      if (!wrap || !listMount) return;
      try {
        var r = await fetch("/api/admin/sponsor/tips", { credentials: "same-origin" });
        if (!r.ok) return;
        var d = await r.json().catch(function () { return null; });
        if (!d || !d.ok || !Array.isArray(d.tips)) return;
        wrap.classList.remove("hidden");
        if (!d.tips.length) {
          listMount.innerHTML = '<div class="rr-cof-note" style="margin:0;">No UTR references submitted yet.</div>';
          return;
        }
        listMount.innerHTML =
          '<table class="rs-admin-tbl"><thead><tr><th>Code</th><th>Amount</th><th>UTR / Ref</th><th>Supporter</th><th>Status</th><th>Action</th></tr></thead><tbody>' +
          d.tips.map(function (t) {
            return "<tr><td>" + esc(t.tipCode) + "</td><td>₹" + esc(t.amount) + "</td><td>" + esc(t.utr || "-") + "</td><td>" + esc(t.supporterName || t.username || "Anon") + "</td><td>" + esc(String(t.status || "pending").toUpperCase()) + "</td><td>" +
              '<button type="button" class="rr-cof-mini-copy" data-adm-tip-ok="' + esc(t.id) + '">Verify</button> ' +
              '<button type="button" class="rr-cof-mini-copy" style="color:#fca5a5;border-color:rgba(239,68,68,0.4);" data-adm-tip-rej="' + esc(t.id) + '">Reject</button> ' +
              '<button type="button" class="rr-cof-mini-copy" style="color:#94a3b8;border-color:rgba(148,163,184,0.35);" data-adm-tip-del="' + esc(t.id) + '">Del</button>' +
            "</td></tr>";
          }).join("") + "</tbody></table>";
      } catch {}
    }
    var shareBtn = document.getElementById("rsShareBtn");
    if (shareBtn) {
      shareBtn.addEventListener("click", async function () {
        var shareUrl = location.origin + "/support";
        if (navigator.share) {
          try { await navigator.share({ title: "RedRelay — Creator Story", text: "Built out of necessity, not a VC budget.", url: shareUrl }); return; } catch {}
        }
        copyPlain(shareUrl, "story link");
      });
    }

    async function loadSupportersWall() {
      var sec = document.getElementById("rsSupportersSec");
      var grid = document.getElementById("rsSupportersGrid");
      var cnt = document.getElementById("rsSupportersCnt");
      if (!sec || !grid) return;
      try {
        var r = await fetch("/api/public/sponsor/supporters", { credentials: "same-origin" });
        var d = await r.json().catch(function () { return null; });
        var list = (d && d.ok && Array.isArray(d.supporters)) ? d.supporters : [];
        if (!list.length) { sec.classList.add("hidden"); return; }
        if (cnt) cnt.textContent = list.length + " verified";
        grid.innerHTML = list.map(function (s) {
          return '<div class="rs-trans-card"><strong>' + esc(s.name) + "</strong><p>" + esc(s.note || "Supported RedRelay development") + "</p></div>";
        }).join("");
        sec.classList.remove("hidden");
      } catch {}
    }
    loadSupportersWall();
    loadAdminTips();

    var refBtn = document.getElementById("rsAdminTipsRefBtn");
    if (refBtn) refBtn.addEventListener("click", function () { loadAdminTips(); loadSupportersWall(); });
    document.addEventListener("click", async function (e) {
      var delBtn = e.target.closest("[data-adm-tip-del]");
      if (delBtn) {
        var delId = delBtn.getAttribute("data-adm-tip-del");
        try {
          await fetch("/api/admin/sponsor/tips/" + encodeURIComponent(delId), {
            method: "DELETE",
            credentials: "same-origin",
            headers: { "X-Requested-With": "RedRelayUI" }
          });
          notify("Tip entry deleted");
          loadAdminTips();
          loadSupportersWall();
        } catch {}
        return;
      }
      var okBtn = e.target.closest("[data-adm-tip-ok]");
      var rejBtn = e.target.closest("[data-adm-tip-rej]");
      var id = okBtn ? okBtn.getAttribute("data-adm-tip-ok") : (rejBtn ? rejBtn.getAttribute("data-adm-tip-rej") : "");
      if (!id) return;
      var status = okBtn ? "verified" : "rejected";
      try {
        await fetch("/api/admin/sponsor/tips/" + encodeURIComponent(id) + "/status", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "RedRelayUI" },
          body: JSON.stringify({ status: status })
        });
        notify("Marked tip " + status.toUpperCase());
        loadAdminTips();
        loadSupportersWall();
      } catch {}
    });
  }

  async function mountQuietEntryPoints() {
    if (document.body && document.body.getAttribute("data-sponsor-page") === "support") {
      initSupportStoryPage();
      return;
    }
    var cfg = await loadSponsorConfig();
    if (!cfg || cfg.enabled === false) {
      document.querySelectorAll("[data-rr-sponsor-open]").forEach(function (el) { el.classList.add("hidden"); });
      return;
    }
    var sideFoot = document.querySelector("#sidebar .side-foot");
    var logoutBtn = document.getElementById("logoutBtn");
    if (sideFoot && !document.getElementById("rrSideCoffeeBtn")) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.id = "rrSideCoffeeBtn";
      btn.className = "rr-cof-side-btn";
      btn.title = "Optional tip & creator story";
      btn.innerHTML = COFFEE_SVG + "<span>Buy me a coffee</span>";
      btn.addEventListener("click", openSponsorModal);
      if (logoutBtn && logoutBtn.parentElement === sideFoot) sideFoot.insertBefore(btn, logoutBtn);
      else sideFoot.appendChild(btn);
    }
    document.addEventListener("click", function (e) {
      var trg = e.target && e.target.closest ? e.target.closest("[data-rr-sponsor-open]") : null;
      if (!trg) return;
      e.preventDefault();
      openSponsorModal();
    });
  }

  window.openSponsorModal = openSponsorModal;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(mountQuietEntryPoints, 100); });
  } else {
    setTimeout(mountQuietEntryPoints, 100);
  }
})();


