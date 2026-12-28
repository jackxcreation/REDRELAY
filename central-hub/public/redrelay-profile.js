(function () {
  "use strict";

  let mounted = false;
  let activeSubTab = "identity"; // identity | integrations | security | prefs | data
  let profileCache = null;
  let swipeIdx = 0;
  let swipeDir = "left";
  let touchStartX = null;
  let selectedAvatar = "crimson";
  let selectedEmblem = "initials";
  let revealObs = null;
  let emailEditMode = false;

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));

  const IC = {
    user: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
    github: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/></svg>',
    cloud: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>',
    telegram: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>',
    mail: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>',
    webhook: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
    shield: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    lock: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
    sparkles: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/></svg>',
    dl: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    sync: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
    left: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"/></svg>',
    right: '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"/></svg>'
  };

  function scoreRingSvg(score, grade) {
    const pct = Math.max(0, Math.min(100, Number(score || 100)));
    const col = pct >= 85 ? "#10b981" : pct >= 65 ? "#f59e0b" : "#ef4444";
    const lit = Math.round(pct / 10);
    let segs = "";
    for (let i = 0; i < 10; i++) segs += '<i class="' + (i < lit ? "on" : "") + '"></i>';
    return '<div class="rr-sec-ring rr-hud-gauge" style="--hud-col:' + col + ';">' +
      '<div class="rr-hud-top"><span class="rr-hud-lbl">Security</span><span class="rr-hud-grade" style="color:' + col + ';">' + esc(grade || "A+") + "</span></div>" +
      '<div class="rr-hud-val">' + pct + "%</div>" +
      '<div class="rr-hud-segs" aria-hidden="true">' + segs + "</div>" +
    "</div>";
  }

  function avatarBgById(id) {
    const list = (profileCache && profileCache.avatarThemes) || [];
    const hit = list.find((a) => a.id === id);
    return hit ? hit.bg : "linear-gradient(135deg,#ff405e,#f97316)";
  }

  function avatarGlyph(username, emblem) {
    if (emblem === "bolt") return "⚡";
    if (emblem === "shield") return "🛡";
    if (emblem === "terminal") return ">_";
    if (emblem === "rocket") return "🚀";
    if (emblem === "globe") return "🌐";
    return String(username || "RR").slice(0, 2).toUpperCase();
  }

  function initProfileScrollChoreography(root) {
    if (!document.getElementById("rrPfScrollProg")) {
      const wrap = document.createElement("div");
      wrap.id = "rrPfScrollProg";
      wrap.className = "rr-pf-scroll-prog";
      wrap.innerHTML = '<div class="rr-pf-scroll-bar" id="rrPfScrollBar"></div>';
      document.body.appendChild(wrap);
      let pfScrollRaf = false;
      const upd = () => {
        pfScrollRaf = false;
        const tab = document.getElementById("tab-profile");
        const active = tab && !tab.classList.contains("hidden");
        wrap.classList.toggle("active", Boolean(active));
        if (!active) return;
        const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        const pct = Math.min(100, Math.max(0, (window.scrollY / max) * 100));
        const fill = document.getElementById("rrPfScrollBar");
        if (fill) fill.style.width = pct.toFixed(1) + "%";
      };
      const schedUpd = () => { if (!pfScrollRaf) { pfScrollRaf = true; requestAnimationFrame(upd); } };
      window.addEventListener("scroll", schedUpd, { passive: true });
      window.addEventListener("resize", schedUpd, { passive: true });
    }
    const items = root.querySelectorAll("[data-pf-reveal]");
    if (typeof IntersectionObserver !== "function") { items.forEach((x) => x.classList.add("is-visible")); return; }
    if (revealObs) revealObs.disconnect();
    revealObs = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) {
          en.target.classList.add("is-visible");
          revealObs.unobserve(en.target);
        }
      });
    }, { threshold: 0.06 });
    items.forEach((x) => revealObs.observe(x));
  }

  function mountProfileHub() {
    const tab = document.getElementById("tab-profile");
    if (!tab || mounted) return;
    mounted = true;

    const root = document.createElement("div");
    root.id = "rrPfProRoot";
    root.innerHTML =
      // 1. HERO OPERATOR BANNER
      '<div class="rr-pf-hero" data-pf-reveal="scale">' +
        '<div class="rr-flt-hero-grid">' +
          '<div class="rr-flt-hero-left">' +
            '<div class="rr-pf-avatar-lg" id="rrPfAvatarHero">RR</div>' +
            "<div>" +
              '<!-- v5.7 clean profile --><div class="flex items-center gap-6 wrap">' +
                '<span class="badge b-purple">Profile</span>' +
                '<span class="badge b-green" id="rrPfRoleBadge">USER</span>' +
                '<span class="badge b-cyan mono" id="rrPfCompBadge">0% COMPLETE</span>' +
              "</div>" +
              '<h3 id="rrPfHeroName">Loading profile...</h3>' +
              '<p id="rrPfHeroMeta">@username · email · Member since --</p>' +
            "</div>" +
          "</div>" +
          '<div class="flex items-center gap-8 wrap">' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrPfJumpIntegBtn">' + IC.telegram + " Integrations</button>" +
            '<button type="button" class="btn btn-ghost btn-sm" id="rrPfExportBtn">' + IC.dl + " Export Data</button>" +
            '<button type="button" class="btn btn-ghost btn-icon" id="rrPfRefBtn" title="Refresh Profile" aria-label="Refresh">' + IC.sync + "</button>" +
          "</div>" +
        "</div>" +
      "</div>" +

      // 2. FOCUSED 3-CELL ACCOUNT SUMMARY STRIP
      '<div class="rr-pf-kpi-grid" data-pf-reveal="up">' +
        '<div class="rr-pf-kpi"><span>Connected Accounts</span><strong id="rrPfKpiConn">0 / 4</strong><small id="rrPfKpiConnSub">GitHub · Render · Telegram · Webhook</small></div>' +
        '<div class="rr-pf-kpi"><span>Active Sessions</span><strong id="rrPfKpiSess">1</strong><small id="rrPfKpiLogins">0 total logins</small></div>' +
        '<div class="rr-pf-kpi"><span>Linked Nodes</span><strong id="rrPfKpiNodes">0</strong><small id="rrPfKpiOn">0 online now</small></div>' +
      "</div>" +

      // 3. SUB-TAB NAVIGATION
      '<div class="rr-pf-subtabs" role="tablist" aria-label="Profile Sections">' +
        '<button type="button" class="rr-pf-subtab active" data-pf-sub="identity">' + IC.user + " Identity</button>" +
        '<button type="button" class="rr-pf-subtab" data-pf-sub="integrations">' + IC.telegram + ' Integrations <span class="rr-tok-cnt" id="rrPfCntInt">0</span></button>' +
        '<button type="button" class="rr-pf-subtab" data-pf-sub="security">' + IC.shield + " Security</button>" +
        '<button type="button" class="rr-pf-subtab" data-pf-sub="prefs">' + IC.sparkles + " Appearance</button>" +
        '<button type="button" class="rr-pf-subtab" data-pf-sub="data">' + IC.dl + " Quotas &amp; Export</button>" +
      "</div>" +

      // 4. PANE 1: IDENTITY & AVATAR
      '<div data-pf-pane="identity">' +

        '<div class="grid grid-2 mb-14">' +
          '<div class="card" data-pf-reveal="left">' +
            '<div class="card-title"><span>' + IC.user + ' Edit Operator Identity</span><span class="badge b-cyan">MONGODB SYNCED</span></div>' +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Display Name</label><input id="rrPfDispIn" placeholder="e.g. Chandan Tripathy" /></div>' +
              '<div class="field"><label>Email Address</label><input id="rrPfEmailIn" type="email" placeholder="you@domain.com" /></div>' +
              '<div class="field"><label>Organization / Brand</label><input id="rrPfOrgIn" placeholder="e.g. JACK ESSENTIALS" /></div>' +
              '<div class="field"><label>Location / Region</label><input id="rrPfLocIn" placeholder="e.g. Frankfurt, EU or Austin, US" /></div>' +
            "</div>" +
            '<div class="grid grid-2" style="gap:10px;">' +
              '<div class="field"><label>Timezone</label><select id="rrPfTzSel"></select></div>' +
              '<div class="field"><label>Website / Portfolio URL</label><input id="rrPfWebIn" placeholder="https://your-site.com" /></div>' +
            "</div>" +
            '<div class="field"><label>Operator Bio</label><textarea id="rrPfBioIn" rows="2" placeholder="Full-stack builder running edge Redis on RedRelay..."></textarea></div>' +
            '<button type="button" class="btn btn-sm" id="rrPfSaveIdBtn">Save Operator Profile</button>' +
          "</div>" +

          '<div class="card" data-pf-reveal="right">' +
            '<div class="card-title"><span>' + IC.sparkles + ' Interactive Avatar &amp; Emblem Customizer</span><span class="badge b-purple">SELECT FX</span></div>' +
            '<div class="muted text-xs mb-6">Select Avatar Gradient Theme:</div>' +
            '<div class="rr-pf-select-grid mb-14" id="rrPfAvThemeGrid"></div>' +
            '<div class="muted text-xs mb-6">Select Avatar Emblem:</div>' +
            '<div class="rr-pf-select-grid mb-14" id="rrPfAvEmblemGrid"></div>' +
            '<div class="card-title">Account Summary</div>' +
            '<div id="rrPfAcctMetaBox" class="muted text-xs">Loading account timeline...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 5. PANE 2: CONNECTED ACCOUNTS & INTEGRATIONS VAULT (GitHub, Render, Telegram, Webhooks, Roadmap)
      '<div data-pf-pane="integrations" class="hidden">' +
        '<div class="rr-pf-integ-grid">' +
          // Card 1: GitHub
          '<div class="rr-pf-integ-card" id="rrPfCardGh">' +
            '<div class="flex justify-between items-center gap-8"><strong style="font-size:16px;">' + IC.github + ' GitHub Account</strong><span class="badge b-amber" id="rrPfGhBadge">DISCONNECTED</span></div>' +
            '<div id="rrPfGhBody" class="muted text-xs">Connect GitHub OAuth or PAT to orchestrate Blue-Green cloud Redis runners &amp; workflow history.</div>' +
            '<div class="flex gap-6 wrap mt-4">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-pf-nav="github">Open GitHub Studio →</button>' +
              '<button type="button" class="btn btn-danger btn-xs hidden" id="rrPfGhDiscBtn">Disconnect GitHub</button>' +
            "</div>" +
          "</div>" +

          // Card 2: Render Cloud
          '<div class="rr-pf-integ-card" id="rrPfCardRen">' +
            '<div class="flex justify-between items-center gap-8"><strong style="font-size:16px;">' + IC.cloud + ' Render Cloud Account</strong><span class="badge b-amber" id="rrPfRenBadge">NOT LINKED</span></div>' +
            '<div id="rrPfRenBody" class="muted text-xs">Link 24x7 Render Redis containers with scoped rrc_ credentials and 5-min anti-sleep keep-alive.</div>' +
            '<div class="flex gap-6 wrap mt-4">' +
              '<button type="button" class="btn btn-cyan btn-xs" data-pf-nav="render">Open Render Studio →</button>' +
              '<button type="button" class="btn btn-ghost btn-xs" data-pf-nav="devices">HA Failover →</button>' +
            "</div>" +
          "</div>" +

          // Card 3: Telegram Bot Connector (LIVE & WORKABLE!)
          '<div class="rr-pf-integ-card" id="rrPfCardTg">' +
            '<div class="flex justify-between items-center gap-8"><strong style="font-size:16px;">' + IC.telegram + ' Telegram Instant Alerts</strong><span class="badge b-cyan" id="rrPfTgBadge">READY TO CONNECT</span></div>' +
            '<div class="muted text-xs" id="rrPfTgHint">Connect a @BotFather Bot Token (AES-256-GCM encrypted) + your Chat ID for live outage, failover &amp; security alerts.</div>' +
            '<div class="grid grid-2" style="gap:8px;">' +
              '<div class="field" style="margin:0;"><label>Bot Token (Encrypted)</label><input id="rrPfTgTokIn" type="password" class="mono" placeholder="123456789:ABCdef..." autocomplete="off" /></div>' +
              '<div class="field" style="margin:0;"><label>Chat ID / @Channel</label><input id="rrPfTgChatIn" class="mono" placeholder="e.g. 987654321" /></div>' +
            "</div>" +
            '<div class="flex gap-6 wrap" id="rrPfTgEvRow">' +
              '<label class="badge b-purple" style="cursor:pointer;"><input type="checkbox" id="rrTgEvCrit" checked /> Critical</label>' +
              '<label class="badge b-purple" style="cursor:pointer;"><input type="checkbox" id="rrTgEvOff" checked /> Node Offline</label>' +
              '<label class="badge b-purple" style="cursor:pointer;"><input type="checkbox" id="rrTgEvFo" checked /> Failover</label>' +
              '<label class="badge b-purple" style="cursor:pointer;"><input type="checkbox" id="rrTgEvSec" checked /> Security</label>' +
            "</div>" +
            '<div class="flex gap-6 wrap mt-4">' +
              '<button type="button" class="btn btn-sm" id="rrPfTgOfficialBtn">' + IC.telegram + " 1-Click Connect Official Bot</button>" +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrPfTgSaveBtn">Save Custom Bot</button>' +
              '<button type="button" class="btn btn-cyan btn-xs" id="rrPfTgTestBtn">' + IC.telegram + " Send Live Test</button>" +
              '<button type="button" class="btn btn-danger btn-xs hidden" id="rrPfTgDiscBtn">Disconnect</button>' +
            "</div>" +
          '<div class="mt-8" id="rrPfTgBotPanel" style="padding:10px 12px;border-radius:12px;background:rgba(56,189,248,0.06);border:1px solid rgba(56,189,248,0.22);">' +
              '<div class="flex justify-between items-center gap-6 wrap mb-6"><strong style="font-size:12.5px;">Interactive Chat Commands</strong><span class="badge b-green">LIVE NOW</span></div>' +
              '<div class="muted text-xs mono mb-8">/status &middot; /ping &middot; /keys &middot; /failover &middot; /panic_revoke</div>' +
              '<div class="flex gap-8 wrap mb-8" style="font-size:12px;">' +
                '<label class="flex items-center gap-4" style="cursor:pointer;"><input type="checkbox" id="rrTgIntEn" checked /> Enable Commands</label>' +
                '<label class="flex items-center gap-4" style="cursor:pointer;"><input type="checkbox" id="rrTgIntFo" checked /> Allow /failover</label>' +
                '<label class="flex items-center gap-4" style="cursor:pointer;color:#fca5a5;"><input type="checkbox" id="rrTgIntPanic" /> Allow /panic_revoke</label>' +
              '</div>' +
              '<div class="flex gap-6 wrap items-center">' +
                '<button type="button" class="btn btn-cyan btn-xs" id="rrPfTgBotSaveBtn">Save Bot Permissions</button>' +
                '<a id="rrPfTgOpenBotLink" href="#" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs hidden">Open Bot Chat</a>' +
              '</div>' +
            '</div>' +
          "</div>" +

          // Card 4: Discord / Slack / Custom Webhook
          '<div class="rr-pf-integ-card" id="rrPfCardWh">' +
            '<div class="flex justify-between items-center gap-8"><strong style="font-size:16px;">' + IC.webhook + ' Discord / Slack / Custom Webhook</strong><span class="badge b-amber" id="rrPfWhBadge">NOT SET</span></div>' +
            '<div class="muted text-xs" id="rrPfWhHint">SSRF-validated &amp; HMAC-SHA256 signed webhook deliveries for DevOps channels.</div>' +
            '<div class="field" style="margin:0;"><label>HTTPS Webhook URL (Encrypted at rest)</label><input id="rrPfWhUrlIn" type="password" class="mono" placeholder="https://discord.com/api/webhooks/..." autocomplete="off" /></div>' +
            '<div class="flex gap-6 wrap mt-4">' +
              '<button type="button" class="btn btn-sm" id="rrPfWhSaveBtn">Save Webhook</button>' +
              '<button type="button" class="btn btn-cyan btn-xs" id="rrPfWhTestBtn">Send Signed Test</button>' +
              '<button type="button" class="btn btn-danger btn-xs hidden" id="rrPfWhDiscBtn">Remove</button>' +
            "</div>" +
          "</div>" +

          // Card 5: Email Alerts & Verification Bridge (In Production)
          '<div class="rr-pf-integ-card" id="rrPfCardEmail">' +
            '<div class="flex justify-between items-center gap-8 wrap">' +
              '<strong style="font-size:16px;">' + IC.mail + ' Email Alerts &amp; Verification</strong>' +
              '<div class="flex items-center gap-6"><span class="badge b-amber" id="rrPfEmStageBadge">IN PRODUCTION</span><span class="badge b-purple" id="rrPfEmVerifyBadge">UNVERIFIED</span></div>' +
            "</div>" +
            '<div class="muted text-xs" id="rrPfEmHint">Dedicated Email Server bridge is currently <strong>In Production</strong>. Configure your alert email &amp; verification preferences now — delivery activates automatically once the Email Server goes live.</div>' +
            '<div class="rr-pf-em-form-grid" id="rrPfEmFormGrid">' +
              '<div class="field" style="margin:0;"><label>Alert &amp; Verification Email</label><input id="rrPfEmAddrIn" type="email" class="mono" placeholder="you@domain.com" autocomplete="email" /><div id="rrPfEmVerifiedBar" class="rr-pf-em-status-row hidden"><span class="rr-pf-em-status-ok" id="rrPfEmVerifiedTxt">Email verified and active.</span><button type="button" class="btn btn-ghost btn-xs" id="rrPfEmChangeBtn">Change Email</button></div><div id="rrPfEmCancelBar" class="rr-pf-em-status-row hidden"><span id="rrPfEmPendingNote">Enter your new email, click Send Code, then Verify.</span><button type="button" class="btn btn-ghost btn-xs" id="rrPfEmCancelChangeBtn">Cancel</button></div></div>' +
              '<div class="field" id="rrPfEmCodeWrap" style="margin:0;"><label>6-Digit Verification Code</label><div class="rr-pf-em-otp-row"><input id="rrPfEmCodeIn" type="text" class="mono" maxlength="6" placeholder="123456" autocomplete="one-time-code" /><button type="button" class="btn btn-ghost btn-sm" id="rrPfEmSendCodeBtn">Send Code</button><button type="button" class="btn btn-cyan btn-sm" id="rrPfEmVerifyBtn">Verify</button></div></div>' +
            "</div>" +
            '<div class="rr-pf-em-chips">' +
              '<label class="rr-pf-em-chip is-master"><input type="checkbox" id="rrPfEmEnableChk" /> Enable Alerts</label>' +
              '<label class="rr-pf-em-chip"><input type="checkbox" id="rrPfEmEvCrit" checked /> Critical</label>' +
              '<label class="rr-pf-em-chip"><input type="checkbox" id="rrPfEmEvOff" checked /> Node Offline</label>' +
              '<label class="rr-pf-em-chip"><input type="checkbox" id="rrPfEmEvFo" checked /> Failover</label>' +
              '<label class="rr-pf-em-chip"><input type="checkbox" id="rrPfEmEvBk" /> Backup</label>' +
              '<label class="rr-pf-em-chip"><input type="checkbox" id="rrPfEmEvSec" checked /> Security</label>' +
            "</div>" +
            '<div class="rr-pf-em-actions">' +
              '<button type="button" class="btn btn-sm" id="rrPfEmSaveBtn">Save Email Config</button>' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrPfEmTestBtn">' + IC.mail + ' Send Test Email</button>' +
            "</div>" +
          "</div>" +
        "</div>" +

        // Upcoming Connectors Roadmap + Early-Access Waitlist Votes
        '<div class="card">' +
          '<div class="card-title"><span><svg class="rr-ic rr-ic-roadmap" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg> Connectors &amp; Integrations Roadmap</span><span class="badge b-cyan">LIVE &amp; UPCOMING</span></div>' +
          '<div class="rr-pf-road-grid" id="rrPfRoadGrid"></div>' +
        "</div>" +
      "</div>" +

      // 6. PANE 3: SECURITY, PASSWORD & ACTIVE SESSIONS
      '<div data-pf-pane="security" class="hidden">' +
        '<div class="card mb-14">' +
          '<div class="flex justify-between items-center wrap gap-10">' +
            '<div>' +
              '<div class="card-title" style="margin-bottom:4px;"><span>' + IC.lock + ' Password &amp; Active Sessions</span><span class="badge b-cyan" id="rrPfPwAgeB">--</span></div>' +
              '<div class="muted text-xs">Password rotation and active browser session management live in one canonical place under Settings → Account &amp; Security.</div>' +
            '</div>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrPfGoSettingsSecBtn">Manage in Settings →</button>' +
          '</div>' +
        '</div>' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.shield + ' Account Security Checks</span><span class="badge b-green" id="rrPfPostureB">--</span></div>' +
            '<div id="rrPfSecChecksBox" class="muted text-xs">Loading security checks...</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Recent Security Audit Trail</span><span class="badge b-purple">90D LOG</span></div>' +
            '<div id="rrPfSecLogsList" style="max-height:280px;overflow-y:auto;" class="muted text-xs">Loading audit trail...</div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 7. PANE 4: APPEARANCE, ACCENTS & WORKSPACE PREFERENCES
      '<div data-pf-pane="prefs" class="hidden">' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>' + IC.sparkles + ' Theme &amp; Accent Color Studio</span><span class="badge b-cyan">INSTANT APPLY</span></div>' +
            '<div class="muted text-xs mb-6">Console Theme:</div>' +
            '<div class="grid grid-2 mb-14" style="gap:8px;" id="rrPfThemeRow">' +
              '<button type="button" class="rr-pf-swatch" data-pf-theme="dark"><strong>🌙 Obsidian Dark</strong><div class="muted text-xs">Liquid Glass Night</div></button>' +
              '<button type="button" class="rr-pf-swatch" data-pf-theme="light"><strong>☀️ Frosted Pearl</strong><div class="muted text-xs">Clean Daylight Glass</div></button>' +
            "</div>" +
            '<div class="muted text-xs mb-6">Accent Color Aura:</div>' +
            '<div class="grid grid-4" style="gap:8px;" id="rrPfAccentRow">' +
              '<button type="button" class="rr-pf-swatch" data-pf-accent="coral"><div class="rr-pf-swatch-orb" style="background:linear-gradient(135deg,#ff405e,#f97316);"></div>Coral</button>' +
              '<button type="button" class="rr-pf-swatch" data-pf-accent="cyan"><div class="rr-pf-swatch-orb" style="background:linear-gradient(135deg,#38bdf8,#0ea5e9);"></div>Cyan</button>' +
              '<button type="button" class="rr-pf-swatch" data-pf-accent="emerald"><div class="rr-pf-swatch-orb" style="background:linear-gradient(135deg,#10b981,#14b8a6);"></div>Emerald</button>' +
              '<button type="button" class="rr-pf-swatch" data-pf-accent="violet"><div class="rr-pf-swatch-orb" style="background:linear-gradient(135deg,#a78bfa,#ec4899);"></div>Violet</button>' +
            "</div>" +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Motion, Consistency &amp; Notification Prefs</span><button type="button" class="btn btn-cyan btn-xs" id="rrPfSavePrefsBtn">Save to Cloud</button></div>' +
            '<div class="rr-toggle-list">' +
              '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>3D Glass Card Tilt &amp; Ripple FX</span></div><div class="rr-toggle-desc">Smooth GPU hover depth and button click waves.</div></div><label class="rr-switch"><input type="checkbox" id="rrPfTiltChk" checked /><span class="rr-switch-track"></span></label></div>' +
              '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>Auto-Stream Live SSE Telemetry</span></div><div class="rr-toggle-desc">Receive real-time alerts, heartbeats &amp; failover pushes.</div></div><label class="rr-switch"><input type="checkbox" id="rrPfSseChk" checked /><span class="rr-switch-track"></span></label></div>' +
              '<div class="rr-toggle-row"><div class="rr-toggle-info"><div class="rr-toggle-title"><span>Alert Sound Chimes</span></div><div class="rr-toggle-desc">Play a subtle WebAudio chime on critical incidents.</div></div><label class="rr-switch"><input type="checkbox" id="rrPfSoundChk" /><span class="rr-switch-track"></span></label></div>' +
            "</div>" +
            '<div class="field mt-10"><label>Default Read Consistency</label><select id="rrPfConsSel"><option value="strong">strong (Authoritative Edge Redis)</option><option value="fast">fast (&lt;5ms Hub HotCache Read)</option></select></div>' +
          "</div>" +
        "</div>" +
      "</div>" +

      // 8. PANE 5: QUOTAS, DATA PORTABILITY & DANGER ZONE
      '<div data-pf-pane="data" class="hidden">' +
        '<div class="rr-pf-arch-card"><img src="/assets/profile-identity-mesh.svg" alt="Operator Profile & AES-256-GCM Integrations Vault Architecture" loading="lazy" /></div>' +
        '<div class="grid grid-2 mb-14">' +
          '<div class="card">' +
            '<div class="card-title"><span>Account Resource Quotas &amp; Usage</span><span class="badge b-cyan">MONGODB LIVE</span></div>' +
            '<div id="rrPfQuotasBox" class="muted text-xs">Loading resource usage...</div>' +
          "</div>" +
          '<div class="card">' +
            '<div class="card-title"><span>Data Portability &amp; Emergency Controls</span><span class="badge b-red">SECURITY</span></div>' +
            '<p class="muted text-xs mb-12">Export your sanitized account profile, linked fleet inventory, scoped token metadata, and audit trail as JSON — zero secrets included.</p>' +
            '<div class="flex gap-8 wrap mb-14">' +
              '<button type="button" class="btn btn-cyan btn-sm" id="rrPfExportBtn2">' + IC.dl + " Download Full Account JSON</button>" +
            "</div>" +
            '<div class="card-title" style="color:var(--red);">Danger Zone</div>' +
            '<div class="flex gap-8 wrap">' +
              '<button type="button" class="btn btn-danger btn-sm" id="rrPfPanicAllBtn">🚨 Panic Revoke ALL API Tokens</button>' +
              '<button type="button" class="btn btn-ghost btn-sm" id="rrPfSignOutBtn">Sign Out This Session</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>";

    tab.innerHTML = "";
    tab.appendChild(root);
    bindEvents(root);
    initProfileScrollChoreography(root);
    if (typeof window.enhanceAllPageSelects === "function") window.enhanceAllPageSelects();
  }

  function renderIntegrationsSwipeDeck() {
    if (!profileCache) return;
    const it = profileCache.integrations || {};
    const slides = [
      {
        id: "github",
        icon: IC.github,
        title: "GitHub Cloud & Blue-Green Workflows",
        connected: it.github && it.github.connected,
        badge: it.github && it.github.connected ? ("@" + it.github.username) : "NOT CONNECTED",
        desc: it.github && it.github.connected
          ? ("Repo: " + (it.github.repo || "redrelay-cloud-runner") + " · Slot " + String(it.github.activeSlot || "a").toUpperCase() + " · " + (it.github.rotationCount || 0) + " rotations")
          : "Link GitHub OAuth or PAT to run automated Blue-Green Redis runners in GitHub Actions.",
        cta: "Open GitHub Studio",
        nav: "github"
      },
      {
        id: "render",
        icon: IC.cloud,
        title: "Render Cloud 24x7 Containers",
        connected: it.render && it.render.connected,
        badge: it.render && it.render.connected ? (it.render.servicesCount + " Service(s) · " + it.render.credentialsCount + " Key(s)") : "NOT LINKED",
        desc: it.render && it.render.connected
          ? (it.render.onlineCount + " / " + it.render.servicesCount + " Render nodes online with 5-minute anti-sleep ping-pong keep-alive.")
          : "Deploy a free Render Redis standby container with zero-downtime auto-failover.",
        cta: "Open Render Studio",
        nav: "render"
      },
      {
        id: "telegram",
        icon: IC.telegram,
        title: "Telegram Bot Instant Alerts",
        connected: it.telegram && it.telegram.connected,
        badge: it.telegram && it.telegram.connected ? ("CHAT " + it.telegram.chatId) : "READY NOW",
        desc: it.telegram && it.telegram.connected
          ? ("Encrypted Bot Token (" + it.telegram.tokenHint + ") armed for live critical, offline, failover & security alerts.")
          : "Connect your Telegram Bot in 30 seconds for real-time mobile outage notifications + upcoming /ping & /status bot commands.",
        cta: "Configure Telegram",
        sub: "integrations"
      },
      {
        id: "webhook",
        icon: IC.webhook,
        title: "Discord / Slack / Custom Webhooks",
        connected: it.webhook && it.webhook.connected,
        badge: it.webhook && it.webhook.connected ? String(it.webhook.provider || "webhook").toUpperCase() : "NOT SET",
        desc: it.webhook && it.webhook.connected
          ? ("Encrypted endpoint (" + it.webhook.urlHint + ") with HMAC-SHA256 payload signatures.")
          : "Route signed JSON alerts to Discord channels, Slack workspaces, or custom automation endpoints.",
        cta: "Configure Webhook",
        sub: "integrations"
      }
    ];

    swipeIdx = ((swipeIdx % slides.length) + slides.length) % slides.length;
    const cur = slides[swipeIdx];
    const dots = document.getElementById("rrPfSwDots");
    if (dots) {
      dots.innerHTML = slides.map((s, i) => '<button type="button" class="rr-pf-dot' + (i === swipeIdx ? " active" : "") + '" data-pf-dot="' + i + '" aria-label="Slide ' + (i + 1) + '"></button>').join("");
    }
    const host = document.getElementById("rrPfSwipeHost");
    if (host) {
      host.innerHTML =
        '<div class="rr-pf-swipe-card slide-' + swipeDir + ' flex justify-between items-center wrap gap-12">' +
          '<div style="flex:1;min-width:240px;">' +
            '<div class="flex items-center gap-8 wrap mb-6"><span class="badge ' + (cur.connected ? "b-green" : "b-amber") + '">' + (cur.connected ? "● CONNECTED" : "○ AVAILABLE") + '</span><span class="badge b-cyan mono">' + esc(cur.badge) + "</span></div>" +
            '<h4 style="font-size:18px;font-weight:850;margin-bottom:4px;">' + cur.icon + " " + esc(cur.title) + "</h4>" +
            '<p class="muted text-xs">' + esc(cur.desc) + "</p>" +
          "</div>" +
          '<button type="button" class="btn btn-cyan btn-sm" ' + (cur.nav ? ('data-pf-nav="' + esc(cur.nav) + '"') : ('data-pf-sub="' + esc(cur.sub) + '"')) + ">" + esc(cur.cta) + " →</button>" +
        "</div>";
    }
  }

  function syncEmailVerifyUi() {
    const em = (profileCache && profileCache.integrations && profileCache.integrations.email) || {};
    const userEmail = (profileCache && profileCache.user && profileCache.user.email) || "";
    const isVerified = Boolean(em.verified);
    const showCodeBox = !isVerified || emailEditMode;

    const grid = document.getElementById("rrPfEmFormGrid");
    const addrIn = document.getElementById("rrPfEmAddrIn");
    const codeWrap = document.getElementById("rrPfEmCodeWrap");
    const verBar = document.getElementById("rrPfEmVerifiedBar");
    const cancelBar = document.getElementById("rrPfEmCancelBar");
    const verTxt = document.getElementById("rrPfEmVerifiedTxt");
    const pendNote = document.getElementById("rrPfEmPendingNote");

    if (grid) grid.classList.toggle("is-verified-locked", !showCodeBox);
    if (codeWrap) codeWrap.classList.toggle("hidden", !showCodeBox);
    if (verBar) verBar.classList.toggle("hidden", !(isVerified && !emailEditMode));
    if (cancelBar) cancelBar.classList.toggle("hidden", !(isVerified && emailEditMode));
    if (addrIn) {
      addrIn.readOnly = isVerified && !emailEditMode;
      addrIn.placeholder = emailEditMode ? "Enter new email address" : "you@domain.com";
      if (!emailEditMode && (em.address || userEmail)) addrIn.value = em.address || userEmail;
    }
    if (verTxt) {
      verTxt.textContent = "Verified" + (em.verifiedAt ? (" on " + new Date(em.verifiedAt).toLocaleDateString()) : "") + " - active for alerts & recovery.";
    }
    if (pendNote) {
      pendNote.textContent = em.pendingEmail ? ("Code sent to " + em.pendingEmail + ". Enter it on the right.") : "Enter your new email, click Send Code, then Verify.";
    }
  }

  function hydrateProfileUi() {
    if (!profileCache) return;
    const u = profileCache.user || {};
    const m = profileCache.profileMeta || {};
    const pr = profileCache.preferences || {};
    const sec = profileCache.security || { score: 100, grade: "A+", checks: [] };
    const it = profileCache.integrations || {};
    const q = profileCache.quotas || {};
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ""; };

    selectedAvatar = m.avatarStyle || "crimson";
    selectedEmblem = m.avatarEmblem || "initials";

    const av = document.getElementById("rrPfAvatarHero");
    if (av) {
      av.style.background = avatarBgById(selectedAvatar);
      av.textContent = avatarGlyph(u.username, selectedEmblem);
    }
    setTxt("rrPfRoleBadge", String(u.role || "user").toUpperCase());
    setTxt("rrPfCompBadge", (u.completionPct || 0) + "% PROFILE");
    setTxt("rrPfHeroName", m.displayName || ("@" + (u.username || "operator")));
    setTxt("rrPfHeroMeta", "@" + (u.username || "") + " · " + (u.email || "") + " · Joined " + (u.createdAt ? new Date(u.createdAt).toLocaleDateString() : "--"));

    const ring = document.getElementById("rrPfSecRingHost");
    if (ring) ring.innerHTML = scoreRingSvg(sec.score, sec.grade);

    // KPIs
    setTxt("rrPfKpiSec", sec.score + "%");
    setTxt("rrPfKpiGrade", "Grade " + sec.grade);
    setTxt("rrPfKpiConn", (it.connectedCount || 0) + " / 4");
    setTxt("rrPfKpiConnSub", (it.github && it.github.connected ? "GH " : "") + (it.render && it.render.connected ? "Ren " : "") + (it.telegram && it.telegram.connected ? "TG " : "") + (it.webhook && it.webhook.connected ? "Hook" : "") || "Connect below");
    setTxt("rrPfKpiSess", String((profileCache.sessions || []).length));
    setTxt("rrPfKpiLogins", (u.loginCount || 0) + " total logins");
    setTxt("rrPfKpiNodes", String(q.totalNodes || 0));
    setTxt("rrPfKpiOn", (q.onlineNodes || 0) + " online now");
    setTxt("rrPfKpiToks", String(q.activeTokens || 0));
    setTxt("rrPfKpiDbs", (q.configuredDbs || 0) + " configured DBs");
    setTxt("rrPfKpiSnaps", String(q.cloudSnapshots || 0));
    setTxt("rrPfKpiAud", (q.auditLogs || 0) + " audit events");
    setTxt("rrPfCntInt", String(it.connectedCount || 0));

    // Identity Form
    setVal("rrPfDispIn", m.displayName || "");
    setVal("rrPfEmailIn", u.email || "");
    setVal("rrPfOrgIn", m.organization || "");
    setVal("rrPfLocIn", m.location || "");
    const tzSel = document.getElementById("rrPfTzSel");
    if (tzSel) {
      const tzList = (window.RRI18n && typeof window.RRI18n.listTimezones === "function")
        ? window.RRI18n.listTimezones()
        : [
            { value: "UTC", label: "UTC (UTC+0)" },
            { value: "America/New_York", label: "America/New_York" },
            { value: "Europe/Berlin", label: "Europe/Berlin" },
            { value: "Asia/Tokyo", label: "Asia/Tokyo" },
            { value: "Asia/Singapore", label: "Asia/Singapore" }
          ];
      tzSel.innerHTML = tzList.map((item) => '<option value="' + esc(item.value) + '">' + esc(item.label) + "</option>").join("");
    }
    const detectedTz = (window.RRI18n && typeof window.RRI18n.getBrowserTimeZone === "function")
      ? window.RRI18n.getBrowserTimeZone()
      : "UTC";
    setVal("rrPfTzSel", m.timezone || detectedTz);
    setVal("rrPfWebIn", m.website || "");
    setVal("rrPfBioIn", m.bio || "");

    // Avatar Theme & Emblem Select Grids
    const thGrid = document.getElementById("rrPfAvThemeGrid");
    if (thGrid) {
      thGrid.innerHTML = (profileCache.avatarThemes || []).map((t) =>
        '<button type="button" class="rr-pf-swatch' + (t.id === selectedAvatar ? " selected" : "") + '" data-av-theme="' + esc(t.id) + '"><div class="rr-pf-swatch-orb" style="background:' + esc(t.bg) + ';"></div>' + esc(t.label.split(" ")[0]) + "</button>"
      ).join("");
    }
    const emGrid = document.getElementById("rrPfAvEmblemGrid");
    if (emGrid) {
      const ems = [
        { id: "initials", lbl: "Initials", g: String(u.username || "RR").slice(0, 2).toUpperCase() },
        { id: "bolt", lbl: "Bolt", g: "⚡" },
        { id: "shield", lbl: "Shield", g: "🛡" },
        { id: "terminal", lbl: "CLI", g: ">_" },
        { id: "rocket", lbl: "Rocket", g: "🚀" },
        { id: "globe", lbl: "Edge", g: "🌐" }
      ];
      emGrid.innerHTML = ems.map((e) =>
        '<button type="button" class="rr-pf-swatch' + (e.id === selectedEmblem ? " selected" : "") + '" data-av-emblem="' + esc(e.id) + '"><div style="font-size:17px;margin-bottom:4px;">' + esc(e.g) + "</div>" + esc(e.lbl) + "</button>"
      ).join("");
    }

    const acctBox = document.getElementById("rrPfAcctMetaBox");
    if (acctBox) {
      acctBox.innerHTML =
        '<div class="rr-tok-check-row"><span>Username</span><strong class="mono">@' + esc(u.username) + "</strong></div>" +
        '<div class="rr-tok-check-row"><span>Last Login</span><strong class="mono">' + (u.lastLoginAt ? esc(new Date(u.lastLoginAt).toLocaleString()) : "Current") + (u.lastLoginIp ? (" · " + esc(u.lastLoginIp)) : "") + "</strong></div>" +
        '<div class="rr-tok-check-row"><span>Cloud Bootstrap Key</span><strong class="mono">' + esc(u.cloudBootstrapKeyHint || "Not generated") + "</strong></div>";
    }

    // Integrations Vault Cards
    const gh = it.github || {};
    document.getElementById("rrPfCardGh").classList.toggle("is-live", Boolean(gh.connected));
    const ghB = document.getElementById("rrPfGhBadge");
    if (ghB) { ghB.textContent = gh.connected ? ("@" + gh.username + (gh.online ? " · LIVE" : "")) : "DISCONNECTED"; ghB.className = "badge " + (gh.connected ? "b-green" : "b-amber"); }
    document.getElementById("rrPfGhDiscBtn").classList.toggle("hidden", !gh.connected);
    document.getElementById("rrPfGhBody").innerHTML = gh.connected
      ? ('<div class="rr-tok-check-row"><span>Repository</span><strong class="mono">' + esc(gh.repo) + '</strong></div><div class="rr-tok-check-row"><span>Auth / Slot / Rotations</span><strong class="mono">' + esc(String(gh.authMethod || "token").toUpperCase()) + " · Slot " + esc(String(gh.activeSlot || "a").toUpperCase()) + " · " + (gh.rotationCount || 0) + "x</strong></div>")
      : "Connect your GitHub account via OAuth or PAT to manage Blue-Green cloud Redis workflows.";

    const ren = it.render || {};
    document.getElementById("rrPfCardRen").classList.toggle("is-live", Boolean(ren.connected));
    const renB = document.getElementById("rrPfRenBadge");
    if (renB) { renB.textContent = ren.connected ? (ren.onlineCount + "/" + ren.servicesCount + " ONLINE") : "NOT LINKED"; renB.className = "badge " + (ren.connected ? "b-green" : "b-amber"); }
    document.getElementById("rrPfRenBody").innerHTML = ren.connected
      ? ('<div class="rr-tok-check-row"><span>Render Services</span><strong class="mono">' + ren.servicesCount + " linked (" + ren.onlineCount + ' online)</strong></div><div class="rr-tok-check-row"><span>Scoped rrc_ Credentials</span><strong class="mono">' + ren.credentialsCount + " active</strong></div>")
      : "Deploy and pair a 24x7 Render container with 5-min anti-sleep keep-alive and HA failover.";

    const tg = it.telegram || {};
    document.getElementById("rrPfCardTg").classList.toggle("is-live", Boolean(tg.connected));
    const tgB = document.getElementById("rrPfTgBadge");
    if (tgB) {
      const lbl = tg.connected
        ? (tg.mode === "official" ? ("OFFICIAL BOT · " + (tg.telegramUsername ? ("@" + tg.telegramUsername) : tg.chatId)) : ("CUSTOM · " + tg.chatId))
        : "READY TO CONNECT";
      tgB.textContent = lbl;
      tgB.className = "badge " + (tg.connected ? "b-green" : "b-cyan");
    }
    const offBtn = document.getElementById("rrPfTgOfficialBtn");
    if (offBtn) offBtn.classList.toggle("hidden", !tg.officialBotAvailable && tg.mode !== "official");
    document.getElementById("rrPfTgDiscBtn").classList.toggle("hidden", !tg.connected);
    setVal("rrPfTgChatIn", tg.chatId || "");
    if (tg.connected) {
      const modeTxt = tg.mode === "official" ? ("Connected via Official Bot @" + (tg.botUsername || "RedRelayBot")) : ("Encrypted Bot Token: " + tg.tokenHint);
      setTxt("rrPfTgHint", modeTxt + (tg.lastTestAt ? (" · Last test: " + (tg.lastTestOk ? "OK" : "FAILED")) : ""));
    }

    const wh = it.webhook || {};
    document.getElementById("rrPfCardWh").classList.toggle("is-live", Boolean(wh.connected));
    const whB = document.getElementById("rrPfWhBadge");
    if (whB) { whB.textContent = wh.connected ? (String(wh.provider || "HOOK").toUpperCase() + " LIVE") : "NOT SET"; whB.className = "badge " + (wh.connected ? "b-green" : "b-amber"); }
    document.getElementById("rrPfWhDiscBtn").classList.toggle("hidden", !wh.connected);
    if (wh.connected) setTxt("rrPfWhHint", "Encrypted Endpoint: " + wh.urlHint + (wh.lastTestAt ? (" · Last test: " + (wh.lastTestOk ? "OK" : "FAILED")) : ""));

    const em = it.email || {};
    const emCard = document.getElementById("rrPfCardEmail");
    if (emCard) emCard.classList.toggle("is-live", Boolean(em.connected));
    const emStageB = document.getElementById("rrPfEmStageBadge");
    if (emStageB) {
      if (em.inProduction !== false && !em.bridgeReady) {
        emStageB.textContent = "IN PRODUCTION";
        emStageB.className = "badge b-amber";
      } else {
        emStageB.textContent = em.enabled ? "EMAIL LIVE" : "READY";
        emStageB.className = "badge " + (em.enabled ? "b-green" : "b-cyan");
      }
    }
    const emVerB = document.getElementById("rrPfEmVerifyBadge");
    if (emVerB) {
      emVerB.textContent = em.verified ? "VERIFIED" : "UNVERIFIED";
      emVerB.className = "badge " + (em.verified ? "b-green" : "b-purple");
    }
    const emAddrIn = document.getElementById("rrPfEmAddrIn");
    if (emAddrIn && !emAddrIn.value && !emailEditMode) emAddrIn.value = em.address || (profileCache.user && profileCache.user.email) || "";
    const emEn = document.getElementById("rrPfEmEnableChk");
    if (emEn) emEn.checked = Boolean(em.enabled);
    const emEv = em.events || {};
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setChk("rrPfEmEvCrit", emEv.critical !== false);
    setChk("rrPfEmEvOff", emEv.nodeOffline !== false);
    setChk("rrPfEmEvFo", emEv.failover !== false);
    setChk("rrPfEmEvBk", Boolean(emEv.backup));
    setChk("rrPfEmEvSec", emEv.security !== false);
    if (em.bridgeReady) {
      setTxt("rrPfEmHint", "Email Server bridge connected (" + (em.fromEmail || "alerts") + ")." + (em.lastTestAt ? (" Last test: " + (em.lastTestOk ? "OK" : "FAILED")) : ""));
    }
    syncEmailVerifyUi();

    // Upcoming Roadmap Waitlist
    const votes = new Set(m.waitlistVotes || []);
    const rGrid = document.getElementById("rrPfRoadGrid");
    if (rGrid) {
      rGrid.innerHTML = (profileCache.upcomingConnectors || []).map((c) => {
        if (c.live) {
          return '<div class="rr-pf-road-card voted">' +
            '<div><div class="flex justify-between items-center mb-4"><strong style="font-size:13px;">' + esc(c.name) + '</strong><span class="badge b-green">' + esc(c.badge) + '</span></div><div class="muted text-xs">' + esc(c.desc) + '</div></div>' +
            (c.id === "s3_r2_backup" ? '<button type="button" class="btn btn-cyan btn-xs" data-pf-jump-s3="1">Configure S3 / R2 DR</button>' : '<button type="button" class="btn btn-cyan btn-xs" data-pf-jump-tg="1">Configure Interactive Bot</button>') +
          '</div>';
        }
        const v = votes.has(c.id);
        return '<div class="rr-pf-road-card' + (v ? " voted" : "") + '">' +
          '<div><div class="flex justify-between items-center mb-4"><strong style="font-size:13px;">' + esc(c.name) + '</strong><span class="badge b-purple">' + esc(c.badge) + '</span></div><div class="muted text-xs">' + esc(c.desc) + '</div></div>' +
          '<button type="button" class="btn ' + (v ? "btn-cyan" : "btn-ghost") + ' btn-xs" data-pf-vote="' + esc(c.id) + '">' + (v ? "Early Access Requested" : "+ Notify Me When Live") + '</button>' +
        '</div>';
      }).join("");
    }

    // Security & Sessions
    setTxt("rrPfPwAgeB", "Updated " + (u.passwordAgeDays || 0) + "d ago");
    setTxt("rrPfPostureB", sec.grade + " (" + sec.score + "%)");
    const chkEl = document.getElementById("rrPfSecChecksBox");
    if (chkEl) {
      chkEl.innerHTML = (sec.checks || []).map((c) =>
        '<div class="rr-tok-check-row"><span>' + (c.ok ? "✅ " : "⚠️ ") + esc(c.label) + '</span><strong class="mono">' + esc(c.detail) + "</strong></div>"
      ).join("");
    }

    const sessEl = document.getElementById("rrPfSessList");
    if (sessEl) {
      sessEl.innerHTML = (profileCache.sessions || []).map((s) =>
        '<div class="rr-tok-check-row"><div><strong>' + esc(s.parsed && s.parsed.label || "Browser") + (s.current ? ' <span class="badge b-green">THIS DEVICE</span>' : "") + '</strong><div class="muted text-xs mono">' + esc(s.ip) + " · " + esc(new Date(s.createdAt).toLocaleString()) + '</div></div>' + (!s.current ? ('<button type="button" class="btn btn-danger btn-xs" data-pf-rev-sess="' + esc(s.id) + '">Revoke</button>') : "") + "</div>"
      ).join("") || '<div class="muted">No active sessions.</div>';
    }

    const secLogEl = document.getElementById("rrPfSecLogsList");
    if (secLogEl) {
      secLogEl.innerHTML = (profileCache.recentSecLogs || []).map((l) =>
        '<div class="rr-tok-check-row"><div><strong class="mono">' + esc(l.action) + '</strong><div class="muted text-xs">' + esc(l.message) + '</div></div><span class="mono muted text-xs">' + esc(new Date(l.timestamp).toLocaleTimeString()) + "</span></div>"
      ).join("") || '<div class="muted">No security logs yet.</div>';
    }
    const goSetBtn = document.getElementById("rrPfGoSettingsSecBtn");
    if (goSetBtn && !goSetBtn.dataset.bound) {
      goSetBtn.dataset.bound = "1";
      goSetBtn.addEventListener("click", () => { if (typeof window.switchTab === "function") window.switchTab("settings"); });
    }

    // Appearance & Prefs
    document.querySelectorAll("[data-pf-theme]").forEach((b) => b.classList.toggle("selected", b.getAttribute("data-pf-theme") === (pr.theme || "dark")));
    document.querySelectorAll("[data-pf-accent]").forEach((b) => b.classList.toggle("selected", b.getAttribute("data-pf-accent") === (pr.accent || "coral")));
    setChk("rrPfTiltChk", pr.cardTilt !== false);
    setChk("rrPfSseChk", pr.autoStreamSse !== false);
    setChk("rrPfSoundChk", Boolean(pr.alertSound));
    setVal("rrPfConsSel", pr.defaultConsistency || "strong");

    // Quotas
    const qBox = document.getElementById("rrPfQuotasBox");
    if (qBox) {
      const rows = [
        { lbl: "Fleet Edge & Cloud Nodes", cur: q.totalNodes || 0, max: 25 },
        { lbl: "Scoped API Tokens (jrt_)", cur: q.activeTokens || 0, max: 50 },
        { lbl: "Configured Logical Databases", cur: q.configuredDbs || 0, max: 32 },
        { lbl: "Cloud Snapshots Stored", cur: q.cloudSnapshots || 0, max: 50 },
        { lbl: "Open Operational Alerts", cur: q.openAlerts || 0, max: 50 }
      ];
      qBox.innerHTML = rows.map((r) => {
        const pct = Math.min(100, Math.round((r.cur / r.max) * 100));
        return '<div class="mb-10"><div class="flex justify-between mono text-xs mb-4"><span>' + esc(r.lbl) + "</span><strong>" + r.cur + " / " + r.max + '</strong></div><div class="bar-bg"><div class="bar-fill" style="width:' + pct + '%"></div></div></div>';
      }).join("");
    }

    renderIntegrationsSwipeDeck();
    if (typeof window.syncTopbarProfileBadge === "function") window.syncTopbarProfileBadge(u, m, pr);
    if (typeof window.syncAllCustomSelects === "function") window.syncAllCustomSelects();
  }

  async function refreshProfileHub() {
    mountProfileHub();
    try {
      profileCache = await window.api("/api/profile/overview");
      hydrateProfileUi();
    } catch (err) {
      const root = document.getElementById("rrPfProRoot");
      if (root) window.toast(err.message, { type: "error" });
    }
  }

  function switchSubTab(sub) {
    activeSubTab = sub || "identity";
    document.querySelectorAll(".rr-pf-subtab").forEach((b) => b.classList.toggle("active", b.getAttribute("data-pf-sub") === activeSubTab));
    document.querySelectorAll("[data-pf-pane]").forEach((p) => p.classList.toggle("hidden", p.getAttribute("data-pf-pane") !== activeSubTab));
  }

  function bindEvents(root) {
    root.addEventListener("click", async (e) => {
      const sub = e.target.closest("[data-pf-sub]");
      if (sub) return switchSubTab(sub.getAttribute("data-pf-sub"));

      const nav = e.target.closest("[data-pf-nav]");
      if (nav && typeof window.switchTab === "function") return window.switchTab(nav.getAttribute("data-pf-nav"));

      const dot = e.target.closest("[data-pf-dot]");
      if (dot) {
        const next = Number(dot.getAttribute("data-pf-dot"));
        swipeDir = next >= swipeIdx ? "left" : "right";
        swipeIdx = next;
        return renderIntegrationsSwipeDeck();
      }

      const avTh = e.target.closest("[data-av-theme]");
      if (avTh) {
        selectedAvatar = avTh.getAttribute("data-av-theme");
        root.querySelectorAll("[data-av-theme]").forEach((b) => b.classList.toggle("selected", b === avTh));
        const av = document.getElementById("rrPfAvatarHero");
        if (av) av.style.background = avatarBgById(selectedAvatar);
        return;
      }

      const avEm = e.target.closest("[data-av-emblem]");
      if (avEm) {
        selectedEmblem = avEm.getAttribute("data-av-emblem");
        root.querySelectorAll("[data-av-emblem]").forEach((b) => b.classList.toggle("selected", b === avEm));
        const av = document.getElementById("rrPfAvatarHero");
        if (av && profileCache) av.textContent = avatarGlyph(profileCache.user.username, selectedEmblem);
        return;
      }

      const voteBtn = e.target.closest("[data-pf-vote]");
      if (voteBtn) {
        try {
          const r = await window.api("/api/profile/integrations/waitlist", { method: "POST", body: { connectorId: voteBtn.getAttribute("data-pf-vote") } });
          window.toast(r.joined ? "Added to Early Access waitlist!" : "Removed from waitlist", { type: "success" });
          refreshProfileHub();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const revSess = e.target.closest("[data-pf-rev-sess]");
      if (revSess) {
        try {
          await window.api("/api/auth/sessions/revoke", { method: "POST", body: { sessionId: revSess.getAttribute("data-pf-rev-sess") } });
          window.toast("Session revoked!", { type: "warning" });
          refreshProfileHub();
        } catch (err) { window.toast(err.message, { type: "error" }); }
        return;
      }

      const thBtn = e.target.closest("[data-pf-theme]");
      if (thBtn) {
        const theme = thBtn.getAttribute("data-pf-theme");
        document.documentElement.setAttribute("data-theme", theme);
        try { localStorage.setItem("rr_theme_v5", theme); } catch {}
        root.querySelectorAll("[data-pf-theme]").forEach((b) => b.classList.toggle("selected", b === thBtn));
        window.api("/api/profile/preferences", { method: "POST", body: { theme } }).catch(() => {});
        window.toast("Switched theme to " + theme.toUpperCase(), { type: "info" });
        return;
      }

      const accBtn = e.target.closest("[data-pf-accent]");
      if (accBtn) {
        const accent = accBtn.getAttribute("data-pf-accent");
        document.documentElement.setAttribute("data-accent", accent);
        root.querySelectorAll("[data-pf-accent]").forEach((b) => b.classList.toggle("selected", b === accBtn));
        window.api("/api/profile/preferences", { method: "POST", body: { accent } }).catch(() => {});
        window.toast("Accent color updated to " + accent.toUpperCase(), { type: "success" });
      }
    });

    const on = (id, ev, fn) => { const el = root.querySelector("#" + id); if (el) el.addEventListener(ev, fn); };
    on("rrPfRefBtn", "click", refreshProfileHub);
    on("rrPfJumpIntegBtn", "click", () => switchSubTab("integrations"));
    on("rrPfSwPrev", "click", () => { swipeDir = "right"; swipeIdx--; renderIntegrationsSwipeDeck(); });
    on("rrPfSwNext", "click", () => { swipeDir = "left"; swipeIdx++; renderIntegrationsSwipeDeck(); });

    const stage = root.querySelector("#rrPfSwipeStage");
    if (stage) {
      stage.addEventListener("touchstart", (e) => { touchStartX = e.touches && e.touches[0] ? e.touches[0].clientX : null; }, { passive: true });
      stage.addEventListener("touchend", (e) => {
        if (touchStartX === null) return;
        const dx = (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : touchStartX) - touchStartX;
        touchStartX = null;
        if (Math.abs(dx) > 40) { swipeDir = dx < 0 ? "left" : "right"; swipeIdx += dx < 0 ? 1 : -1; renderIntegrationsSwipeDeck(); }
      }, { passive: true });
    }

    on("rrPfSaveIdBtn", "click", async () => {
      try {
        await window.api("/api/profile/update", {
          method: "POST",
          body: {
            displayName: document.getElementById("rrPfDispIn").value.trim(),
            email: document.getElementById("rrPfEmailIn").value.trim(),
            organization: document.getElementById("rrPfOrgIn").value.trim(),
            location: document.getElementById("rrPfLocIn").value.trim(),
            timezone: document.getElementById("rrPfTzSel").value,
            website: document.getElementById("rrPfWebIn").value.trim(),
            bio: document.getElementById("rrPfBioIn").value.trim(),
            avatarStyle: selectedAvatar,
            avatarEmblem: selectedEmblem
          }
        });
        window.toast("Operator profile saved to MongoDB!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    // Integrations handlers
    on("rrPfGhDiscBtn", "click", () => {
      window.askConfirm({
        title: "Disconnect GitHub Account?",
        message: "Removes your stored GitHub token from RedRelay Hub.",
        btnText: "Disconnect",
        onConfirm: async () => {
          try { await window.api("/api/github/disconnect", { method: "POST" }); window.toast("GitHub disconnected", { type: "warning" }); refreshProfileHub(); }
          catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrPfTgOfficialBtn", "click", async () => {
      try {
        const r = await window.api("/api/profile/integrations/telegram/official-link", { method: "POST" });
        if (r && r.deepLink) {
          window.open(r.deepLink, "_blank", "noopener,noreferrer");
          window.toast("Telegram opened! Tap START in @" + (r.botUsername || "RedRelayBot") + " to finish linking.", { type: "success", duration: 5500 });
        }
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfTgSaveBtn", "click", async () => {
      try {
        await window.api("/api/profile/integrations/telegram", {
          method: "POST",
          body: {
            botToken: document.getElementById("rrPfTgTokIn").value.trim(),
            chatId: document.getElementById("rrPfTgChatIn").value.trim(),
            enabled: true,
            events: {
              critical: document.getElementById("rrTgEvCrit").checked,
              nodeOffline: document.getElementById("rrTgEvOff").checked,
              failover: document.getElementById("rrTgEvFo").checked,
              security: document.getElementById("rrTgEvSec").checked
            }
          }
        });
        document.getElementById("rrPfTgTokIn").value = "";
        window.toast("Telegram Bot connected & encrypted!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfTgTestBtn", "click", async () => {
      try {
        const r = await window.api("/api/profile/integrations/telegram/test", { method: "POST" });
        window.toast("Telegram Test Sent: " + (r.detail || "OK"), { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfTgBotSaveBtn", "click", async () => {
      try {
        await window.api("/api/profile/integrations/telegram/interactive", {
          method: "POST",
          body: {
            enabled: Boolean(document.getElementById("rrTgIntEn") && document.getElementById("rrTgIntEn").checked),
            allowFailover: Boolean(document.getElementById("rrTgIntFo") && document.getElementById("rrTgIntFo").checked),
            allowPanicRevoke: Boolean(document.getElementById("rrTgIntPanic") && document.getElementById("rrTgIntPanic").checked)
          }
        });
        window.toast("Telegram Interactive Bot permissions saved!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    root.addEventListener("click", (ev) => {
      if (ev.target && ev.target.closest && ev.target.closest("[data-pf-jump-tg]")) {
        const card = document.getElementById("rrPfCardTg");
        if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      if (ev.target && ev.target.closest && ev.target.closest("[data-pf-jump-s3]")) {
        if (typeof window.switchTab === "function") window.switchTab("backups");
      }
    });

    on("rrPfTgDiscBtn", "click", async () => {
      try { await window.api("/api/profile/integrations/telegram", { method: "POST", body: { disconnect: true } }); window.toast("Telegram disconnected", { type: "warning" }); refreshProfileHub(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfWhSaveBtn", "click", async () => {
      try {
        await window.api("/api/profile/integrations/webhook", { method: "POST", body: { url: document.getElementById("rrPfWhUrlIn").value.trim(), enabled: true } });
        document.getElementById("rrPfWhUrlIn").value = "";
        window.toast("Webhook encrypted & saved!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfWhTestBtn", "click", async () => {
      try { const r = await window.api("/api/profile/integrations/webhook/test", { method: "POST" }); window.toast("Signed Webhook OK (HTTP " + r.statusCode + ")!", { type: "success" }); refreshProfileHub(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfWhDiscBtn", "click", async () => {
      try { await window.api("/api/profile/integrations/webhook", { method: "POST", body: { disconnect: true } }); window.toast("Webhook removed", { type: "warning" }); refreshProfileHub(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfEmChangeBtn", "click", () => {
      emailEditMode = true;
      const addrIn = document.getElementById("rrPfEmAddrIn");
      const codeIn = document.getElementById("rrPfEmCodeIn");
      if (codeIn) codeIn.value = "";
      if (addrIn) { addrIn.value = ""; addrIn.readOnly = false; }
      syncEmailVerifyUi();
      if (addrIn) addrIn.focus();
    });

    on("rrPfEmCancelChangeBtn", "click", () => {
      emailEditMode = false;
      const codeIn = document.getElementById("rrPfEmCodeIn");
      if (codeIn) codeIn.value = "";
      syncEmailVerifyUi();
    });

    on("rrPfEmSendCodeBtn", "click", async () => {
      try {
        const email = (document.getElementById("rrPfEmAddrIn").value || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return window.toast("Enter a valid email address first.", { type: "warning" });
        }
        const em = (profileCache && profileCache.integrations && profileCache.integrations.email) || {};
        const curEmail = String(em.address || (profileCache && profileCache.user && profileCache.user.email) || "").trim().toLowerCase();
        if (emailEditMode && em.verified && email === curEmail) {
          return window.toast("Enter a different email address to change.", { type: "warning" });
        }
        const r = await window.api("/api/profile/email/send-code", { method: "POST", body: { email } });
        window.toast(r.message || "Verification code sent!", { type: r.inProduction ? "info" : "success" });
        await refreshProfileHub();
        const codeIn = document.getElementById("rrPfEmCodeIn");
        if (codeIn && !r.inProduction) codeIn.focus();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfEmVerifyBtn", "click", async () => {
      try {
        const code = (document.getElementById("rrPfEmCodeIn").value || "").trim();
        const r = await window.api("/api/profile/email/verify-code", { method: "POST", body: { code } });
        emailEditMode = false;
        const codeIn = document.getElementById("rrPfEmCodeIn");
        const addrIn = document.getElementById("rrPfEmAddrIn");
        if (codeIn) codeIn.value = "";
        if (addrIn && r.email) addrIn.value = r.email;
        window.toast("Email verified & updated: " + (r.email || ""), { type: "success" });
        await refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfEmSaveBtn", "click", async () => {
      try {
        const emNow = (profileCache && profileCache.integrations && profileCache.integrations.email) || {};
        if (emailEditMode && emNow.verified) {
          return window.toast("Verify the new email code first, or click Cancel to keep your current email.", { type: "warning" });
        }
        const getChk = (id) => Boolean(document.getElementById(id) && document.getElementById(id).checked);
        await window.api("/api/profile/integrations/email", {
          method: "POST",
          body: {
            enabled: getChk("rrPfEmEnableChk"),
            address: (document.getElementById("rrPfEmAddrIn").value || "").trim(),
            events: {
              critical: getChk("rrPfEmEvCrit"),
              nodeOffline: getChk("rrPfEmEvOff"),
              failover: getChk("rrPfEmEvFo"),
              backup: getChk("rrPfEmEvBk"),
              security: getChk("rrPfEmEvSec")
            }
          }
        });
        window.toast("Email alert configuration saved!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfEmTestBtn", "click", async () => {
      try {
        const address = (document.getElementById("rrPfEmAddrIn").value || "").trim();
        const r = await window.api("/api/profile/integrations/email/test", { method: "POST", body: { address } });
        window.toast(r.message || "Test email triggered", { type: r.inProduction ? "info" : "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    // Password strength meter + update
    on("rrPfNewPw", "input", (e) => {
      const v = e.target.value || "";
      let s = 0;
      if (v.length >= 8) s += 25;
      if (v.length >= 12) s += 20;
      if (/[A-Z]/.test(v) && /[a-z]/.test(v)) s += 20;
      if (/\d/.test(v)) s += 15;
      if (/[^A-Za-z0-9]/.test(v)) s += 20;
      const bar = document.getElementById("rrPfPwBar");
      const h = document.getElementById("rrPfPwHint");
      if (bar) { bar.style.width = s + "%"; bar.style.background = s >= 80 ? "#10b981" : s >= 50 ? "#f59e0b" : "#ef4444"; }
      if (h) h.textContent = "Strength: " + (s >= 80 ? "Strong" : s >= 50 ? "Fair" : "Weak") + " (" + s + "%)";
    });

    on("rrPfPwSaveBtn", "click", async () => {
      try {
        const r = await window.api("/api/auth/change-password", {
          method: "POST",
          body: { currentPassword: document.getElementById("rrPfCurPw").value, newPassword: document.getElementById("rrPfNewPw").value }
        });
        document.getElementById("rrPfCurPw").value = "";
        document.getElementById("rrPfNewPw").value = "";
        window.toast(r.message || "Password updated!", { type: "success" });
        refreshProfileHub();
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfRevOthersBtn", "click", async () => {
      try { await window.api("/api/auth/sessions/revoke", { method: "POST", body: { allOthers: true } }); window.toast("Signed out all other devices!", { type: "warning" }); refreshProfileHub(); }
      catch (err) { window.toast(err.message, { type: "error" }); }
    });

    on("rrPfSavePrefsBtn", "click", async () => {
      try {
        await window.api("/api/profile/preferences", {
          method: "POST",
          body: {
            cardTilt: document.getElementById("rrPfTiltChk").checked,
            autoStreamSse: document.getElementById("rrPfSseChk").checked,
            alertSound: document.getElementById("rrPfSoundChk").checked,
            defaultConsistency: document.getElementById("rrPfConsSel").value
          }
        });
        window.toast("Workspace preferences synced to cloud!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    });

    const doExport = async () => {
      try {
        const r = await window.api("/api/profile/export");
        const blob = new Blob([JSON.stringify(r.report, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = r.filename; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        window.toast("Downloaded sanitized account export JSON!", { type: "success" });
      } catch (err) { window.toast(err.message, { type: "error" }); }
    };
    on("rrPfExportBtn", "click", doExport);
    on("rrPfExportBtn2", "click", doExport);

    on("rrPfPanicAllBtn", "click", () => {
      window.askConfirm({
        title: "Account-Wide Panic Revoke ALL API Tokens?",
        message: "Immediately revokes EVERY scoped jrt_ token across ALL your devices and closes live SDK WebSockets.",
        requireWord: "REVOKE",
        btnText: "Revoke All Tokens",
        onConfirm: async () => {
          try {
            const r = await window.api("/api/profile/panic-revoke-all-tokens", { method: "POST" });
            window.toast("Revoked " + r.revokedCount + " tokens (" + r.closedSockets + " sockets closed)!", { type: "warning" });
            refreshProfileHub();
          } catch (err) { window.toast(err.message, { type: "error" }); }
        }
      });
    });

    on("rrPfSignOutBtn", "click", () => {
      const btn = document.getElementById("logoutBtn");
      if (btn) btn.click();
    });
  }

  window.loadProfileHubTab = async function v53LoadProfileHub() {
    await refreshProfileHub();
  };

  setTimeout(() => {
    if (window.state && window.state.tab === "profile") window.loadProfileHubTab();
  }, 120);
})();


