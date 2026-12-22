(function () {
  "use strict";

  let mounted = false;
  let summaryData = { isAdmin: false, unreadUserCount: 0, unreadAdminCount: 0, openAdminCount: 0, defaults: {} };
  let activePane = "compose"; // compose | mine | admin
  let selectedCategory = "bug";
  let pendingFiles = []; // [{ filename, mimeType, sizeBytes, dataBase64 }]

  let myTickets = [];
  let adminTickets = [];
  let activeTicketId = null;
  let activeTicketDetail = null;
  let adminFilterStatus = "";
  let adminFilterCat = "";
  let adminSearchQ = "";

  const esc = (s) => (typeof window.esc === "function" ? window.esc(s) : String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"));
  const fmtBytes = (b) => (typeof window.fmtBytes === "function" ? window.fmtBytes(b) : String(b || 0) + " B");
  const MSG_IC = '<svg class="rr-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

  const CAT_META = {
    bug: { label: "Bug / Error", sub: "Crash, latency or UI issue", badge: "b-red" },
    collaboration: { label: "Collaboration", sub: "Build or partner together", badge: "b-purple" },
    meeting: { label: "Meeting", sub: "Schedule call or demo", badge: "b-cyan" },
    suggestion: { label: "Suggestion", sub: "Feature or improvement", badge: "b-green" },
    support: { label: "Support", sub: "Setup or account help", badge: "b-amber" }
  };

  const STATUS_BADGE = {
    open: "b-red",
    in_progress: "b-amber",
    replied: "b-cyan",
    resolved: "b-green",
    closed: "b-purple"
  };

  // Client-side image compression so screenshots stay crisp (~150-350KB) and never bloat Atlas 512MB
  function compressImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read image"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve({ dataBase64: String(reader.result || ""), mimeType: file.type, sizeBytes: file.size });
        img.onload = () => {
          const maxDim = 1600;
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round((h / w) * maxDim); w = maxDim; }
            else { w = Math.round((w / h) * maxDim); h = maxDim; }
          }
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const ctx = c.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const outMime = "image/jpeg";
          const dataUrl = c.toDataURL(outMime, 0.82);
          const approxBytes = Math.round((dataUrl.length * 3) / 4);
          if (approxBytes < file.size || file.size > 400 * 1024) {
            resolve({ dataBase64: dataUrl, mimeType: outMime, sizeBytes: approxBytes });
          } else {
            resolve({ dataBase64: String(reader.result || ""), mimeType: file.type, sizeBytes: file.size });
          }
        };
        img.src = String(reader.result || "");
      };
      reader.readAsDataURL(file);
    });
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read file"));
      reader.onload = () => resolve({ dataBase64: String(reader.result || ""), mimeType: file.type || "text/plain", sizeBytes: file.size });
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(fileList) {
    const arr = Array.from(fileList || []);
    for (const f of arr) {
      if (pendingFiles.length >= 3) {
        window.toast("Maximum 3 files per request", { type: "warning" });
        break;
      }
      const mime = String(f.type || "").toLowerCase();
      const isImg = mime.startsWith("image/");
      const isVid = mime === "video/mp4" || mime === "video/webm";
      const isLog = mime === "text/plain" || mime === "application/json" || /\.(txt|log|json)$/i.test(f.name);
      if (!isImg && !isVid && !isLog) {
        window.toast("Unsupported file: " + f.name + " (use PNG/JPG/WEBP/MP4/WEBM/TXT/JSON)", { type: "warning" });
        continue;
      }
      if (isVid && f.size > 2.5 * 1024 * 1024) {
        window.toast(f.name + " is over 2.5 MB â€” paste a Drive/Loom/YouTube link in the Video Link box instead.", { type: "warning" });
        continue;
      }
      try {
        const res = isImg ? await compressImageFile(f) : await readFileAsBase64(f);
        const finalMime = isLog && !res.mimeType ? "text/plain" : res.mimeType;
        if (res.sizeBytes > 2.5 * 1024 * 1024) {
          window.toast(f.name + " exceeds 2.5 MB after compression.", { type: "warning" });
          continue;
        }
        pendingFiles.push({
          filename: f.name,
          mimeType: finalMime,
          sizeBytes: res.sizeBytes,
          dataBase64: res.dataBase64
        });
      } catch (err) {
        window.toast(err.message || "File read error", { type: "error" });
      }
    }
    renderPendingFiles();
  }

  function renderPendingFiles() {
    const box = document.getElementById("rrSupFileChips");
    if (!box) return;
    box.innerHTML = pendingFiles.map((f, idx) =>
      '<span class="rr-sup-file-chip">' +
        '<span>' + esc(f.filename) + " (" + fmtBytes(f.sizeBytes) + ")</span>" +
        '<button type="button" data-sup-rmfile="' + idx + '" aria-label="Remove file">âœ•</button>' +
      "</span>"
    ).join("");
  }

  function updateGlobalBadges() {
    const totalUnread = summaryData.isAdmin
      ? (Number(summaryData.unreadAdminCount || 0) + Number(summaryData.unreadUserCount || 0))
      : Number(summaryData.unreadUserCount || 0);

    const topBadge = document.getElementById("rrSupTopBadge");
    if (topBadge) {
      topBadge.textContent = String(totalUnread);
      topBadge.classList.toggle("hidden", totalUnread === 0);
    }
    const navBadge = document.getElementById("navSupportBadge");
    if (navBadge) {
      navBadge.textContent = String(totalUnread);
      navBadge.classList.toggle("hidden", totalUnread === 0);
    }
    const myBadge = document.getElementById("rrSupMyUnread");
    if (myBadge) {
      myBadge.textContent = String(summaryData.unreadUserCount || 0);
      myBadge.classList.toggle("hidden", !summaryData.unreadUserCount);
    }
    const admTab = document.getElementById("rrSupAdminTabBtn");
    if (admTab) admTab.classList.toggle("hidden", !summaryData.isAdmin);
    const admBadge = document.getElementById("rrSupAdmUnread");
    if (admBadge) {
      admBadge.textContent = String(summaryData.unreadAdminCount || 0);
      admBadge.classList.toggle("hidden", !summaryData.unreadAdminCount);
    }
  }

  function mountTopbarContactButton() {
    const topRight = document.querySelector(".topbar-right");
    if (!topRight || document.getElementById("rrTopContactBtn")) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "rrTopContactBtn";
    btn.className = "rr-sup-top-btn";
    btn.title = "1-Click Contact, Bug Report, Collaboration & Support Inbox";
    btn.innerHTML = MSG_IC + '<span>Contact</span><span class="rr-sup-top-badge hidden" id="rrSupTopBadge">0</span>';
    btn.addEventListener("click", () => {
      if (typeof window.switchTab === "function") window.switchTab("support");
    });
    const profWrap = document.getElementById("v5ProfileBtn") && document.getElementById("v5ProfileBtn").parentElement;
    if (profWrap && profWrap.parentElement === topRight) topRight.insertBefore(btn, profWrap);
    else topRight.appendChild(btn);
  }

  function mountSupportTab() {
    const tab = document.getElementById("tab-support");
    if (!tab || mounted) return;
    mounted = true;

    tab.innerHTML =
      '<div class="rr-sup-hero">' +
        '<div>' +
          '<div class="flex items-center gap-8 wrap">' +
            '<span class="badge b-cyan">Contact &amp; Support</span>' +
            '<span class="badge b-green" id="rrSupRoleBadge">Direct to Founder</span>' +
          "</div>" +
          "<h3>Contact, Bug Reports, Collaboration &amp; Meetings</h3>" +
          "<p>Drop screenshots, short videos, logs, or meeting requests in 1 click. Receive replies directly inside RedRelay Hub or on Telegram.</p>" +
        "</div>" +
        '<div class="flex gap-6 wrap">' +
          '<button type="button" class="btn btn-cyan btn-sm" id="rrSupQuickNewBtn">+ New Request</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="rrSupRefreshBtn">â†» Refresh</button>' +
        "</div>" +
      "</div>" +

      '<div class="rr-sup-tabs" role="tablist">' +
        '<button type="button" class="rr-sup-tab active" data-sup-pane="compose">New Request</button>' +
        '<button type="button" class="rr-sup-tab" data-sup-pane="mine">My Inbox <span class="rr-sup-top-badge hidden" id="rrSupMyUnread">0</span></button>' +
        '<button type="button" class="rr-sup-tab hidden" id="rrSupAdminTabBtn" data-sup-pane="admin">Founder Admin Inbox <span class="rr-sup-top-badge hidden" id="rrSupAdmUnread">0</span></button>' +
      "</div>" +

      // PANE 1: 1-CLICK COMPOSE
      '<div id="rrSupPaneCompose" class="card">' +
        '<div class="card-title"><span>Select Request Type</span><span class="badge b-purple">Instant Delivery</span></div>' +
        '<div class="rr-sup-cat-grid" id="rrSupCatGrid">' +
          Object.entries(CAT_META).map(([k, m]) =>
            '<button type="button" class="rr-sup-cat-btn' + (k === selectedCategory ? " active" : "") + '" data-sup-cat="' + k + '"><strong>' + esc(m.label) + "</strong><small>" + esc(m.sub) + "</small></button>"
          ).join("") +
        "</div>" +

        '<div class="grid grid-2" style="gap:12px;">' +
          '<div class="field"><label>Subject</label><input id="rrSupSubjIn" placeholder="e.g. Redis timeout on DB 2 / Let\'s collaborate on..." maxlength="140" /></div>' +
          '<div class="field"><label>Priority</label><select id="rrSupPrioSel"><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option><option value="low">Low</option></select></div>' +
        "</div>" +

        '<div class="field"><label>Details (Problem, Idea, Meeting Agenda, Steps to Reproduce)</label><textarea id="rrSupMsgIn" rows="4" placeholder="Describe everything clearly here..." maxlength="4000"></textarea></div>' +

        '<div class="grid grid-3" style="gap:10px;">' +
          '<div class="field"><label>Your Telegram @Handle (for direct contact)</label><input id="rrSupTgIn" class="mono" placeholder="e.g. jackxcreation" /></div>' +
          '<div class="field"><label>Preferred Reply Channel</label><select id="rrSupChanSel"><option value="hub">Inside RedRelay Hub</option><option value="telegram">Direct Telegram Bot / Handle</option><option value="email">Email</option><option value="meeting">Schedule Meeting</option></select></div>' +
          '<div class="field"><label>Preferred Meeting Time / External Video Link (Optional)</label><input id="rrSupMetaIn" placeholder="e.g. 7 PM IST or https://drive.google.com/..." /></div>' +
        "</div>" +

        '<div class="field">' +
          '<label>Screenshots, Short Videos (max 2.5 MB each) or Log Files (Optional â€” Drag &amp; Drop)</label>' +
          '<div class="rr-sup-dropzone" id="rrSupDropzone">' +
            '<div style="font-size:13px;font-weight:700;color:var(--text);">Click or Drop Screenshots, Videos (MP4/WebM), or Logs here</div>' +
            '<div class="muted text-xs mt-4">Up to 3 files Â· Images auto-compress cleanly Â· For long videos paste a Drive/Loom link above</div>' +
            '<input type="file" id="rrSupFileIn" class="hidden" multiple accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,text/plain,application/json,.log,.txt,.json" />' +
          "</div>" +
          '<div class="rr-sup-file-chips" id="rrSupFileChips"></div>' +
        "</div>" +

        '<div class="flex justify-between items-center wrap gap-10 mt-10">' +
          '<label class="flex items-center gap-6" style="font-size:12px;cursor:pointer;"><input type="checkbox" id="rrSupDiagChk" checked /> Attach active Node ID &amp; Console context (helps fix bugs faster)</label>' +
          '<button type="button" class="btn btn-cyan" id="rrSupSubmitBtn">Send Request Now</button>' +
        "</div>" +
      "</div>" +

      // PANE 2 & 3: INBOX (SHARED SPLIT VIEW FOR USER & ADMIN)
      '<div id="rrSupPaneInbox" class="hidden">' +
        '<div id="rrSupAdminFilterBar" class="card mb-12 hidden" style="padding:11px 14px;">' +
          '<div class="flex gap-8 wrap items-center">' +
            '<input id="rrSupAdmSearchIn" placeholder="Search username, ticket SUP-..., @handle, subject..." style="flex:1;min-width:200px;" />' +
            '<select id="rrSupAdmStatSel" style="width:140px;"><option value="">All Statuses</option><option value="open">Open</option><option value="in_progress">In Progress</option><option value="replied">Replied</option><option value="resolved">Resolved</option><option value="closed">Closed</option></select>' +
            '<select id="rrSupAdmCatSel" style="width:145px;"><option value="">All Categories</option><option value="bug">Bug / Error</option><option value="collaboration">Collaboration</option><option value="meeting">Meeting</option><option value="suggestion">Suggestion</option><option value="support">Support</option></select>' +
            '<button type="button" class="btn btn-cyan btn-sm" id="rrSupAdmSearchBtn">Filter</button>' +
          "</div>" +
        "</div>" +

        '<div class="rr-sup-split">' +
          '<div class="card" style="padding:12px;">' +
            '<div class="card-title"><span id="rrSupListTitle">Tickets</span><span class="badge b-cyan" id="rrSupListCount">0</span></div>' +
            '<div class="rr-sup-list" id="rrSupListMount"></div>' +
          "</div>" +
          '<div class="card" style="padding:14px;" id="rrSupDetailMount"><div class="muted text-sm" style="padding:40px 10px;text-align:center;">Select a request on the left to inspect media, view conversation, or reply directly.</div></div>' +
        "</div>" +
      "</div>";

    bindSupportEvents(tab);
  }

  function switchSupportPane(pane) {
    activePane = pane;
    const tab = document.getElementById("tab-support");
    if (!tab) return;
    tab.querySelectorAll("[data-sup-pane]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-sup-pane") === pane));
    document.getElementById("rrSupPaneCompose").classList.toggle("hidden", pane !== "compose");
    document.getElementById("rrSupPaneInbox").classList.toggle("hidden", pane === "compose");
    document.getElementById("rrSupAdminFilterBar").classList.toggle("hidden", pane !== "admin");
    if (pane === "mine") loadMyTickets();
    else if (pane === "admin") loadAdminTickets();
  }

  function renderTicketList(list, isAdminView) {
    const mount = document.getElementById("rrSupListMount");
    const cnt = document.getElementById("rrSupListCount");
    const title = document.getElementById("rrSupListTitle");
    if (title) title.textContent = isAdminView ? "All User Requests (Admin)" : "My Submitted Requests";
    if (cnt) cnt.textContent = String(list.length);
    if (!mount) return;
    if (!list.length) {
      mount.innerHTML = '<div class="muted text-xs" style="padding:26px 8px;text-align:center;">No requests found yet.</div>';
      return;
    }
    mount.innerHTML = list.map((t) => {
      const cm = CAT_META[t.category] || CAT_META.support;
      const unread = isAdminView ? t.unreadByAdmin : t.unreadByUser;
      return '<button type="button" class="rr-sup-row' + (t.id === activeTicketId ? " active" : "") + (unread ? " unread" : "") + '" data-sup-open="' + esc(t.id) + '">' +
        '<div class="flex justify-between items-center gap-6 wrap">' +
          '<div class="flex items-center gap-6"><span class="mono text-xs" style="color:var(--cyan);font-weight:700;">' + esc(t.ticketCode) + '</span><span class="badge ' + cm.badge + '">' + esc(cm.label) + "</span></div>" +
          '<span class="badge ' + (STATUS_BADGE[t.status] || "b-cyan") + '">' + esc(String(t.status || "open").toUpperCase()) + "</span>" +
        "</div>" +
        '<div class="rr-sup-row-subj">' + (unread ? "â— " : "") + esc(t.subject) + "</div>" +
        '<div class="rr-sup-row-prev">' + (isAdminView ? ("@" + esc(t.username) + " Â· ") : "") + esc(t.preview) + "</div>" +
        '<div class="flex justify-between items-center mt-4 mono text-xs muted">' +
          '<span>' + (t.attachmentCount ? (t.attachmentCount + " file(s)") : "No files") + " Â· " + t.messageCount + " repl" + (t.messageCount === 1 ? "y" : "ies") + "</span>" +
          '<span>' + esc(new Date(t.lastActivityAt).toLocaleDateString()) + "</span>" +
        "</div>" +
      "</button>";
    }).join("");
  }

  function renderTicketDetail() {
    const mount = document.getElementById("rrSupDetailMount");
    if (!mount) return;
    if (!activeTicketDetail) {
      mount.innerHTML = '<div class="muted text-sm" style="padding:40px 10px;text-align:center;">Select a request on the left to inspect media, view conversation, or reply directly.</div>';
      return;
    }
    const t = activeTicketDetail;
    const cm = CAT_META[t.category] || CAT_META.support;
    const isAdminView = activePane === "admin" && summaryData.isAdmin;
    const uc = t.userContact || {};
    const tgHandle = (uc.telegramUsername || (t.contactHandle && t.contactHandle.telegram) || "").replace(/^@/, "");
    const ghUser = uc.githubUsername || (t.contactHandle && t.contactHandle.github) || "";
    const emailAddr = uc.email || t.email || "";

    let adminContactHtml = "";
    if (isAdminView) {
      adminContactHtml =
        '<div class="rr-sup-contact-bar">' +
          '<div>' +
            '<div style="font-size:12.5px;font-weight:800;">User: @' + esc(t.username) + (emailAddr ? (" Â· " + esc(emailAddr)) : "") + "</div>" +
            '<div class="mono muted text-xs mt-2">Pref: ' + esc(String((t.contactHandle && t.contactHandle.preferredChannel) || "hub").toUpperCase()) +
              (tgHandle ? (" Â· TG: @" + esc(tgHandle)) : "") +
              (uc.telegramBotConnected ? " Â· Bot Linked" : " Â· Bot Not Linked") +
              (t.contactHandle && t.contactHandle.meetingSlot ? (" Â· Slot: " + esc(t.contactHandle.meetingSlot)) : "") +
            "</div>" +
          "</div>" +
          '<div class="flex gap-6 wrap">' +
            (uc.telegramBotConnected ? '<button type="button" class="btn btn-cyan btn-xs" id="rrSupDirectTgBtn">Send Direct Telegram Request</button>' : "") +
            (tgHandle ? ('<a href="https://t.me/' + encodeURIComponent(tgHandle) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">Open @' + esc(tgHandle) + "</a>") : "") +
            (emailAddr ? ('<a href="mailto:' + encodeURIComponent(emailAddr) + "?subject=" + encodeURIComponent("Re: [" + t.ticketCode + "] " + t.subject) + '" class="btn btn-ghost btn-xs">Email User</a>') : "") +
            (ghUser ? ('<a href="https://github.com/' + encodeURIComponent(ghUser) + '" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">GitHub</a>') : "") +
          "</div>" +
        "</div>";
    }

    const mediaHtml = (t.attachments && t.attachments.length)
      ? ('<div class="rr-sup-media-grid">' + t.attachments.map((a) => {
          let preview = '<div style="padding:26px 8px;text-align:center;" class="mono text-xs muted">Log / JSON File</div>';
          if (a.kind === "image") preview = '<a href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer"><img src="' + esc(a.url) + '" alt="' + esc(a.filename) + '" loading="lazy" /></a>';
          else if (a.kind === "video") preview = '<video src="' + esc(a.url) + '" controls preload="metadata"></video>';
          return '<div class="rr-sup-media-item">' + preview +
            '<div class="rr-sup-media-cap"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(a.filename) + '</span><a href="' + esc(a.url) + '" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);">Open</a></div>' +
          "</div>";
        }).join("") + "</div>")
      : "";

    const extUrlHtml = (t.contactHandle && t.contactHandle.externalUrl)
      ? ('<div class="mb-10 text-xs mono">External Link: <a href="' + esc(t.contactHandle.externalUrl) + '" target="_blank" rel="noopener noreferrer" style="color:var(--cyan);word-break:break-all;">' + esc(t.contactHandle.externalUrl) + "</a></div>")
      : "";

    const ctxHtml = (t.context && (t.context.activeNodeId || t.context.tab))
      ? ('<div class="muted mono text-xs mb-10">Context: Node ' + esc(t.context.activeNodeId || "none") + " Â· Tab " + esc(t.context.tab || "unknown") + "</div>")
      : "";

    const threadHtml = (t.messages && t.messages.length)
      ? t.messages.map((m) =>
          '<div class="rr-sup-msg' + (m.senderRole === "admin" ? " is-admin" : "") + '">' +
            '<div class="rr-sup-msg-head">' +
              '<span><strong>' + (m.senderRole === "admin" ? ("Founder @" + esc(m.senderName)) : ("@" + esc(m.senderName))) + "</strong> " +
                (m.deliveryChannels || ["hub"]).map((ch) => '<span class="badge b-cyan" style="font-size:9px;padding:1px 5px;">' + esc(ch.toUpperCase()) + "</span>").join(" ") +
              "</span>" +
              '<span class="mono muted">' + esc(new Date(m.createdAt).toLocaleString()) + "</span>" +
            "</div>" +
            '<div class="rr-sup-msg-body">' + esc(m.text) + "</div>" +
          "</div>"
        ).join("")
      : '<div class="muted text-xs" style="padding:8px 0;">No replies yet.</div>';

    const adminControlsHtml = isAdminView
      ? ('<div class="flex items-center gap-6 wrap">' +
          '<select id="rrSupStatusSel" style="width:128px;min-height:30px;font-size:11.5px;">' +
            ["open", "in_progress", "replied", "resolved", "closed"].map((st) => '<option value="' + st + '"' + (t.status === st ? " selected" : "") + ">" + st.toUpperCase() + "</option>").join("") +
          "</select>" +
          (t.attachments && t.attachments.length ? '<button type="button" class="btn btn-ghost btn-xs" id="rrSupPurgeAttBtn">Purge Media</button>' : "") +
          '<button type="button" class="btn btn-danger btn-xs" id="rrSupDelTicketBtn">Delete</button>' +
        "</div>")
      : ('<span class="badge ' + (STATUS_BADGE[t.status] || "b-cyan") + '">' + esc(String(t.status || "open").toUpperCase()) + "</span>");

    const adminChannelChks = isAdminView
      ? ('<div class="flex gap-10 wrap mb-8" style="font-size:12px;">' +
          '<label class="flex items-center gap-5"><input type="checkbox" checked disabled /> Show Reply in Hub</label>' +
          '<label class="flex items-center gap-5" style="cursor:pointer;"><input type="checkbox" id="rrSupSendTgChk"' + (uc.telegramBotConnected ? " checked" : "") + ' /> Also Send to User Telegram Bot</label>' +
          '<label class="flex items-center gap-5" style="cursor:pointer;"><input type="checkbox" id="rrSupSendEmChk" /> Also Send Email</label>' +
        "</div>")
      : "";

    mount.innerHTML =
      '<div class="flex justify-between items-center wrap gap-8 mb-10">' +
        '<div class="flex items-center gap-6 wrap">' +
          '<span class="badge b-cyan mono">' + esc(t.ticketCode) + "</span>" +
          '<span class="badge ' + cm.badge + '">' + esc(cm.label) + "</span>" +
          '<span class="badge b-purple">' + esc(String(t.priority || "normal").toUpperCase()) + "</span>" +
        "</div>" +
        adminControlsHtml +
      "</div>" +
      '<h4 style="font-size:16px;font-weight:800;margin:0 0 10px;">' + esc(t.subject) + "</h4>" +
      adminContactHtml +
      '<div class="rr-sup-msg mb-10"><div class="rr-sup-msg-body">' + esc(t.message) + "</div></div>" +
      extUrlHtml +
      ctxHtml +
      mediaHtml +
      '<div class="card-title mt-12" style="margin-bottom:6px;">Conversation Thread</div>' +
      '<div class="rr-sup-thread">' + threadHtml + "</div>" +
      '<div class="field mt-10" style="margin-bottom:8px;">' +
        '<textarea id="rrSupReplyTa" rows="3" placeholder="' + (isAdminView ? "Write your reply to @" + esc(t.username) + "..." : "Add a follow-up message...") + '"></textarea>' +
      "</div>" +
      adminChannelChks +
      '<div class="flex justify-end"><button type="button" class="btn btn-cyan btn-sm" id="rrSupReplySendBtn">' + (isAdminView ? "Send Reply" : "Send Follow-up") + "</button></div>";
  }

  async function refreshSummary() {
    try {
      const r = await window.api("/api/support/summary");
      if (r && r.ok) {
        summaryData = r;
        updateGlobalBadges();
        const tgIn = document.getElementById("rrSupTgIn");
        if (tgIn && !tgIn.value && r.defaults && r.defaults.telegramHandle) tgIn.value = r.defaults.telegramHandle;
        const roleB = document.getElementById("rrSupRoleBadge");
        if (roleB) roleB.textContent = r.isAdmin ? "Founder Admin Mode" : "Direct to Founder";
      }
    } catch {}
  }

  async function loadMyTickets() {
    try {
      const r = await window.api("/api/support/tickets");
      myTickets = (r && r.tickets) || [];
      renderTicketList(myTickets, false);
    } catch (err) { window.toast(err.message, { type: "error" }); }
  }

  async function loadAdminTickets() {
    try {
      const qs = new URLSearchParams();
      if (adminFilterStatus) qs.set("status", adminFilterStatus);
      if (adminFilterCat) qs.set("category", adminFilterCat);
      if (adminSearchQ) qs.set("q", adminSearchQ);
      const r = await window.api("/api/support/admin/tickets?" + qs.toString());
      adminTickets = (r && r.tickets) || [];
      renderTicketList(adminTickets, true);
    } catch (err) { window.toast(err.message, { type: "error" }); }
  }

  async function openTicketDetail(ticketId) {
    activeTicketId = ticketId;
    renderTicketList(activePane === "admin" ? adminTickets : myTickets, activePane === "admin");
    try {
      const r = await window.api("/api/support/tickets/" + encodeURIComponent(ticketId));
      activeTicketDetail = r.ticket;
      renderTicketDetail();
      refreshSummary();
    } catch (err) { window.toast(err.message, { type: "error" }); }
  }

  function bindSupportEvents(tab) {
    tab.addEventListener("click", async (e) => {
      const pBtn = e.target.closest("[data-sup-pane]");
      if (pBtn) return switchSupportPane(pBtn.getAttribute("data-sup-pane"));

      const cBtn = e.target.closest("[data-sup-cat]");
      if (cBtn) {
        selectedCategory = cBtn.getAttribute("data-sup-cat");
        tab.querySelectorAll("[data-sup-cat]").forEach((x) => x.classList.toggle("active", x === cBtn));
        return;
      }

      const rmBtn = e.target.closest("[data-sup-rmfile]");
      if (rmBtn) {
        pendingFiles.splice(Number(rmBtn.getAttribute("data-sup-rmfile")), 1);
        renderPendingFiles();
        return;
      }

      const openRow = e.target.closest("[data-sup-open]");
      if (openRow) return openTicketDetail(openRow.getAttribute("data-sup-open"));

      if (e.target && e.target.id === "rrSupQuickNewBtn") return switchSupportPane("compose");
      if (e.target && e.target.id === "rrSupRefreshBtn") {
        await refreshSummary();
        if (activePane === "mine") loadMyTickets();
        else if (activePane === "admin") loadAdminTickets();
        return;
      }

      if (e.target && e.target.id === "rrSupAdmSearchBtn") {
        adminSearchQ = (document.getElementById("rrSupAdmSearchIn").value || "").trim();
        adminFilterStatus = document.getElementById("rrSupAdmStatSel").value;
        adminFilterCat = document.getElementById("rrSupAdmCatSel").value;
        return loadAdminTickets();
      }

      if (e.target && e.target.id === "rrSupSubmitBtn") {
        const subject = (document.getElementById("rrSupSubjIn").value || "").trim();
        const message = (document.getElementById("rrSupMsgIn").value || "").trim();
        const metaRaw = (document.getElementById("rrSupMetaIn").value || "").trim();
        const isUrl = /^https?:\/\//i.test(metaRaw);
        const btn = document.getElementById("rrSupSubmitBtn");
        btn.disabled = true; btn.textContent = "Sending...";
        try {
          const includeDiag = Boolean(document.getElementById("rrSupDiagChk") && document.getElementById("rrSupDiagChk").checked);
          const r = await window.api("/api/support/tickets", {
            method: "POST",
            body: {
              category: selectedCategory,
              priority: document.getElementById("rrSupPrioSel").value,
              subject,
              message,
              telegramHandle: (document.getElementById("rrSupTgIn").value || "").trim(),
              preferredChannel: document.getElementById("rrSupChanSel").value,
              meetingSlot: isUrl ? "" : metaRaw,
              externalUrl: isUrl ? metaRaw : "",
              attachments: pendingFiles,
              context: includeDiag ? {
                activeNodeId: (window.state && window.state.activeNodeId) || "",
                tab: "support",
                viewport: window.innerWidth + "x" + window.innerHeight
              } : null
            }
          });
          document.getElementById("rrSupSubjIn").value = "";
          document.getElementById("rrSupMsgIn").value = "";
          document.getElementById("rrSupMetaIn").value = "";
          pendingFiles = [];
          renderPendingFiles();
          window.toast("Request " + (r.ticket && r.ticket.ticketCode) + " sent! You'll get replies right here.", { type: "success" });
          await refreshSummary();
          switchSupportPane("mine");
          if (r.ticket && r.ticket.id) openTicketDetail(r.ticket.id);
        } catch (err) {
          window.toast(err.message, { type: "error" });
        } finally {
          btn.disabled = false; btn.textContent = "Send Request Now";
        }
        return;
      }

      if (e.target && e.target.id === "rrSupReplySendBtn" && activeTicketDetail) {
        const ta = document.getElementById("rrSupReplyTa");
        const txt = (ta && ta.value || "").trim();
        if (!txt) return window.toast("Write a reply message first", { type: "warning" });
        const btn = document.getElementById("rrSupReplySendBtn");
        btn.disabled = true; btn.textContent = "Sending...";
        try {
          const isAdminView = activePane === "admin" && summaryData.isAdmin;
          const r = await window.api("/api/support/tickets/" + encodeURIComponent(activeTicketDetail.id) + "/reply", {
            method: "POST",
            body: {
              text: txt,
              asAdmin: isAdminView,
              sendTelegram: Boolean(document.getElementById("rrSupSendTgChk") && document.getElementById("rrSupSendTgChk").checked),
              sendEmail: Boolean(document.getElementById("rrSupSendEmChk") && document.getElementById("rrSupSendEmChk").checked)
            }
          });
          const chs = ["Hub"];
          if (r.delivery && r.delivery.telegram) chs.push("Telegram");
          if (r.delivery && r.delivery.email) chs.push("Email");
          window.toast("Reply delivered via: " + chs.join(" + "), { type: "success" });
          await openTicketDetail(activeTicketDetail.id);
          if (isAdminView) loadAdminTickets(); else loadMyTickets();
        } catch (err) {
          window.toast(err.message, { type: "error" });
        } finally {
          btn.disabled = false; btn.textContent = "Send Reply";
        }
        return;
      }

      if (e.target && e.target.id === "rrSupDirectTgBtn" && activeTicketDetail) {
        const btn = document.getElementById("rrSupDirectTgBtn");
        btn.disabled = true; btn.textContent = "Sending...";
        try {
          const customNote = (document.getElementById("rrSupReplyTa") && document.getElementById("rrSupReplyTa").value || "").trim();
          await window.api("/api/support/admin/tickets/" + encodeURIComponent(activeTicketDetail.id) + "/direct-telegram", {
            method: "POST",
            body: { message: customNote }
          });
          window.toast("Direct Telegram contact request sent to @" + activeTicketDetail.username + "!", { type: "success" });
          await openTicketDetail(activeTicketDetail.id);
          loadAdminTickets();
        } catch (err) {
          window.toast(err.message, { type: "error" });
        } finally {
          btn.disabled = false; btn.textContent = "Send Direct Telegram Request";
        }
        return;
      }

      if (e.target && e.target.id === "rrSupPurgeAttBtn" && activeTicketDetail) {
        window.askConfirm({
          title: "Purge Media Attachments?",
          message: "Deletes uploaded screenshots/videos on " + activeTicketDetail.ticketCode + " to free MongoDB storage while keeping the text thread.",
          btnText: "Purge Media",
          onConfirm: async () => {
            try {
              await window.api("/api/support/admin/tickets/" + encodeURIComponent(activeTicketDetail.id) + "?attachmentsOnly=1", { method: "DELETE" });
              window.toast("Media attachments purged", { type: "info" });
              openTicketDetail(activeTicketDetail.id);
              loadAdminTickets();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
        return;
      }

      if (e.target && e.target.id === "rrSupDelTicketBtn" && activeTicketDetail) {
        window.askConfirm({
          title: "Delete Ticket " + activeTicketDetail.ticketCode + "?",
          message: "Permanently deletes this ticket, thread, and all attachments.",
          btnText: "Delete Ticket",
          onConfirm: async () => {
            try {
              await window.api("/api/support/admin/tickets/" + encodeURIComponent(activeTicketDetail.id), { method: "DELETE" });
              activeTicketId = null; activeTicketDetail = null;
              window.toast("Ticket deleted", { type: "warning" });
              renderTicketDetail();
              loadAdminTickets();
              refreshSummary();
            } catch (err) { window.toast(err.message, { type: "error" }); }
          }
        });
      }
    });

    tab.addEventListener("change", async (e) => {
      if (e.target && e.target.id === "rrSupFileIn") {
        await addFiles(e.target.files);
        e.target.value = "";
      }
      if (e.target && e.target.id === "rrSupStatusSel" && activeTicketDetail) {
        try {
          await window.api("/api/support/admin/tickets/" + encodeURIComponent(activeTicketDetail.id) + "/status", {
            method: "POST",
            body: { status: e.target.value }
          });
          window.toast("Status updated to " + e.target.value.toUpperCase(), { type: "success" });
          loadAdminTickets();
        } catch (err) { window.toast(err.message, { type: "error" }); }
      }
    });

    const dz = document.getElementById("rrSupDropzone");
    const fi = document.getElementById("rrSupFileIn");
    if (dz && fi) {
      dz.addEventListener("click", () => fi.click());
      dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("is-drag"); });
      dz.addEventListener("dragleave", () => dz.classList.remove("is-drag"));
      dz.addEventListener("drop", (e) => {
        e.preventDefault();
        dz.classList.remove("is-drag");
        if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
      });
    }
  }

  window.loadSupportHubTab = async function v67LoadSupportTab() {
    mountSupportTab();
    await refreshSummary();
    if (summaryData.isAdmin && activePane === "compose" && summaryData.unreadAdminCount > 0) {
      switchSupportPane("admin");
    } else if (activePane === "mine") {
      loadMyTickets();
    } else if (activePane === "admin") {
      loadAdminTickets();
    }
  };

  window.onSupportSseEvent = function (type, data) {
    refreshSummary();
    if (type === "support_reply") {
      if (typeof window.toast === "function") {
        window.toast("New reply on " + (data.ticketCode || "ticket") + ": " + (data.preview || ""), {
          type: "info",
          title: "Founder Replied",
          duration: 6500,
          action: { label: "View Reply", onClick: () => { activePane = "mine"; if (typeof window.switchTab === "function") window.switchTab("support"); if (data.ticketId) setTimeout(() => openTicketDetail(data.ticketId), 150); } }
        });
      }
      if (window.state && window.state.tab === "support") {
        if (activePane === "mine") loadMyTickets();
        if (activeTicketId && data.ticketId === activeTicketId) openTicketDetail(activeTicketId);
      }
    } else if (type === "support_new" && summaryData.isAdmin) {
      if (typeof window.toast === "function") {
        window.toast("@" + (data.username || "user") + " â€” " + (data.subject || "New request"), {
          type: "warning",
          title: "New Contact Request (" + (data.ticketCode || "") + ")",
          duration: 6500,
          action: { label: "Open Inbox", onClick: () => { activePane = "admin"; if (typeof window.switchTab === "function") window.switchTab("support"); if (data.ticketId) setTimeout(() => openTicketDetail(data.ticketId), 150); } }
        });
      }
      if (window.state && window.state.tab === "support" && activePane === "admin") loadAdminTickets();
    }
  };

  setTimeout(() => {
    mountTopbarContactButton();
    refreshSummary();
  }, 650);
  setInterval(() => {
    if (!document.hidden && window.state && window.state.user) refreshSummary();
  }, 60000);
})();


