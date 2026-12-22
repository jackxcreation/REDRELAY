"use strict";

const crypto = require("crypto");
const mongoose = require("mongoose");
const { User, SupportTicket } = require("./models");
const { recordAuditLog } = require("./db-logger");
const { broadcastToOwner } = require("./relay");
const { sendAdminOpsAlert, sendUserTelegramAlert } = require("./utils/telegram-bridge");
const { sendAdminEmailAlert, sendUserEmailAlert } = require("./utils/email-bridge");

const ALLOWED_CATEGORIES = ["bug", "collaboration", "meeting", "suggestion", "support"];
const ALLOWED_PRIORITIES = ["low", "normal", "high", "urgent"];
const ALLOWED_STATUSES = ["open", "in_progress", "replied", "resolved", "closed"];
const ALLOWED_CHANNELS = ["hub", "telegram", "email", "meeting"];
const ALLOWED_MIMES = new Map([
  ["image/png", "image"],
  ["image/jpeg", "image"],
  ["image/webp", "image"],
  ["image/gif", "image"],
  ["video/mp4", "video"],
  ["video/webm", "video"],
  ["text/plain", "log"],
  ["application/json", "log"]
]);

const MAX_ATTACHMENTS_PER_TICKET = 3;
const MAX_SINGLE_ATT_BYTES = Math.round(2.5 * 1024 * 1024); // 2.5 MB max single clip/screenshot
const MAX_TOTAL_ATT_BYTES = Math.round(3.5 * 1024 * 1024);  // 3.5 MB total per ticket (Atlas 512MB safe)
const TICKET_TTL_DAYS = Math.max(7, Math.min(365, Number(process.env.SUPPORT_TICKET_TTL_DAYS || 60)));

let _warnedNoSupportAdminAllowlist = false;
function getAdminAllowlist() {
  const rawUsers = String(
    process.env.SUPPORT_ADMIN_USERNAMES ||
    process.env.ADMIN_USERNAMES ||
    process.env.FOUNDER_USERNAME ||
    ""
  );
  const rawEmails = String(process.env.SUPPORT_ADMIN_EMAILS || process.env.ADMIN_EMAILS || "");
  const usernames = new Set(rawUsers.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const emails = new Set(rawEmails.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  if (!usernames.size && !emails.size && !_warnedNoSupportAdminAllowlist) {
    _warnedNoSupportAdminAllowlist = true;
    console.warn("[support] No SUPPORT_ADMIN_USERNAMES/ADMIN_USERNAMES/FOUNDER_USERNAME env set; support-admin allowlist is empty (role=admin still works).");
  }
  return { usernames, emails };
}

function isSupportAdmin(userDoc) {
  if (!userDoc || userDoc.suspended) return false;
  if (String(userDoc.role || "").toLowerCase() === "admin") return true;
  const { usernames, emails } = getAdminAllowlist();
  const u = String(userDoc.username || "").trim().toLowerCase();
  const e = String(userDoc.email || "").trim().toLowerCase();
  return Boolean((u && usernames.has(u)) || (e && emails.has(e)));
}

function cleanStr(val, maxLen) {
  return String(val ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, maxLen);
}

function cleanHandle(val) {
  return cleanStr(val, 64).replace(/^@+/, "").replace(/[^a-zA-Z0-9_.-]/g, "");
}

function cleanExternalUrl(raw) {
  const s = cleanStr(raw, 400);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

function parseAttachments(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [];
  if (rawList.length > MAX_ATTACHMENTS_PER_TICKET) {
    throw Object.assign(new Error("Maximum " + MAX_ATTACHMENTS_PER_TICKET + " attachments allowed per request"), { statusCode: 400 });
  }
  const parsed = [];
  let totalBytes = 0;

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const mime = String(item.mimeType || "").trim().toLowerCase().split(";")[0];
    const kind = ALLOWED_MIMES.get(mime);
    if (!kind) {
      throw Object.assign(new Error("Unsupported attachment type: " + (mime || "unknown") + " (allowed: PNG, JPG, WEBP, GIF, MP4, WEBM, TXT, JSON)"), { statusCode: 400 });
    }
    const rawB64 = String(item.dataBase64 || "").replace(/^data:[^;]+;base64,/i, "").trim();
    if (!rawB64) continue;
    const buf = Buffer.from(rawB64, "base64");
    if (!buf.length) continue;
    if (buf.length > MAX_SINGLE_ATT_BYTES) {
      throw Object.assign(new Error("File '" + cleanStr(item.filename || "file", 48) + "' exceeds 2.5 MB limit. For long videos, paste a Google Drive / Loom / YouTube link."), { statusCode: 413 });
    }
    totalBytes += buf.length;
    if (totalBytes > MAX_TOTAL_ATT_BYTES) {
      throw Object.assign(new Error("Total attachments exceed 3.5 MB limit per ticket."), { statusCode: 413 });
    }
    const safeName = cleanStr(item.filename || ("attachment_" + (parsed.length + 1)), 80).replace(/[^\w.\- ()]/g, "_");
    parsed.push({
      attId: "att_" + crypto.randomBytes(6).toString("hex"),
      filename: safeName || ("file_" + (parsed.length + 1)),
      mimeType: mime,
      kind,
      sizeBytes: buf.length,
      data: buf
    });
  }
  return parsed;
}

function serializeTicketSummary(t) {
  const atts = Array.isArray(t.attachments) ? t.attachments : [];
  const msgs = Array.isArray(t.messages) ? t.messages : [];
  return {
    id: String(t._id),
    ticketCode: t.ticketCode,
    ownerId: String(t.ownerId),
    username: t.username,
    email: t.email,
    category: t.category,
    priority: t.priority,
    status: t.status,
    subject: t.subject,
    preview: String(t.message || "").slice(0, 140),
    contactHandle: t.contactHandle || {},
    attachmentCount: atts.length,
    attachmentBytes: atts.reduce((a, x) => a + Number(x.sizeBytes || 0), 0),
    messageCount: msgs.length,
    unreadByUser: Boolean(t.unreadByUser),
    unreadByAdmin: Boolean(t.unreadByAdmin),
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt || t.updatedAt || t.createdAt
  };
}

function serializeTicketDetail(t, userExtra) {
  const atts = Array.isArray(t.attachments) ? t.attachments : [];
  const msgs = Array.isArray(t.messages) ? t.messages : [];
  return {
    id: String(t._id),
    ticketCode: t.ticketCode,
    ownerId: String(t.ownerId),
    username: t.username,
    email: t.email,
    category: t.category,
    priority: t.priority,
    status: t.status,
    subject: t.subject,
    message: t.message,
    contactHandle: t.contactHandle || {},
    context: t.context || {},
    attachments: atts.map((a) => ({
      attId: a.attId,
      filename: a.filename,
      mimeType: a.mimeType,
      kind: a.kind,
      sizeBytes: a.sizeBytes,
      url: "/api/support/tickets/" + encodeURIComponent(String(t._id)) + "/attachments/" + encodeURIComponent(a.attId)
    })),
    messages: msgs.map((m) => ({
      msgId: m.msgId,
      senderRole: m.senderRole,
      senderName: m.senderName,
      text: m.text,
      deliveryChannels: Array.isArray(m.deliveryChannels) ? m.deliveryChannels : ["hub"],
      createdAt: m.createdAt
    })),
    unreadByUser: Boolean(t.unreadByUser),
    unreadByAdmin: Boolean(t.unreadByAdmin),
    createdAt: t.createdAt,
    lastActivityAt: t.lastActivityAt || t.updatedAt || t.createdAt,
    userContact: userExtra || null
  };
}

async function notifyOnlineAdmins(eventName, payload) {
  try {
    const { usernames, emails } = getAdminAllowlist();
    const orList = [{ role: "admin" }];
    if (usernames.size) orList.push({ username: { $in: Array.from(usernames) } });
    if (emails.size) orList.push({ email: { $in: Array.from(emails) } });
    const admins = await User.find({ $or: orList }).select("_id").lean().catch(() => []);
    for (const adm of admins) {
      broadcastToOwner(String(adm._id), eventName, payload);
    }
    try {
      const av = require("./admin-vault-orchestrator");
      if (av && typeof av.emitAdminEvent === "function") {
        av.emitAdminEvent("ticket_update", Object.assign({ eventName }, payload || {}));
      }
    } catch {}
  } catch {}
}

function attachSupportRoutes(app, deps) {
  const { requireAuth, safeError, extractClientIp, hitRateLimit } = deps;

  function requireSupportAdmin(req, res, next) {
    if (!isSupportAdmin(req.user)) {
      return res.status(403).json({ ok: false, error: "Founder / Admin access required" });
    }
    next();
  }

  // 1. Lightweight Summary & Unread Badge Counts
  app.get("/api/support/summary", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      const admin = isSupportAdmin(req.user);
      const [unreadUserCount, myTotalCount, userDoc, adminStats] = await Promise.all([
        SupportTicket.countDocuments({ ownerId: uid, unreadByUser: true }).catch(() => 0),
        SupportTicket.countDocuments({ ownerId: uid }).catch(() => 0),
        User.findById(uid).select("username email githubAuth integrations").lean().catch(() => null),
        admin
          ? Promise.all([
              SupportTicket.countDocuments({ unreadByAdmin: true }).catch(() => 0),
              SupportTicket.countDocuments({ status: { $in: ["open", "in_progress"] } }).catch(() => 0),
              SupportTicket.countDocuments({}).catch(() => 0)
            ])
          : Promise.resolve([0, 0, 0])
      ]);

      const tg = (userDoc && userDoc.integrations && userDoc.integrations.telegram) || {};
      const gh = (userDoc && userDoc.githubAuth) || {};
      res.json({
        ok: true,
        isAdmin: admin,
        unreadUserCount,
        myTotalCount,
        unreadAdminCount: adminStats[0],
        openAdminCount: adminStats[1],
        totalAdminCount: adminStats[2],
        defaults: {
          username: (userDoc && userDoc.username) || req.user.username || "",
          email: (userDoc && userDoc.email) || req.user.email || "",
          telegramHandle: tg.telegramUsername || "",
          telegramBotConnected: Boolean(tg.connected && tg.chatId),
          githubUsername: gh.username || ""
        }
      });
    } catch (err) { safeError(res, err, "Failed to load support summary"); }
  });

  // 2. User: List My Tickets
  app.get("/api/support/tickets", requireAuth, async (req, res) => {
    try {
      const q = { ownerId: req.user._id };
      const st = String(req.query.status || "").trim();
      const cat = String(req.query.category || "").trim();
      if (st && ALLOWED_STATUSES.includes(st)) q.status = st;
      if (cat && ALLOWED_CATEGORIES.includes(cat)) q.category = cat;

      const list = await SupportTicket.find(q)
        .select("-attachments.data")
        .sort({ lastActivityAt: -1 })
        .limit(60)
        .lean();
      res.json({ ok: true, tickets: list.map(serializeTicketSummary) });
    } catch (err) { safeError(res, err, "Failed to list support tickets"); }
  });

  // 3. User: Create New 1-Click Support / Collab / Meeting / Bug Ticket with Media
  app.post("/api/support/tickets", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      if (typeof hitRateLimit === "function" && hitRateLimit("support_create:" + String(uid), 12, 3600000)) {
        return res.status(429).json({ ok: false, error: "Too many requests submitted recently. Please wait before opening another ticket." });
      }

      const b = req.body || {};
      const category = ALLOWED_CATEGORIES.includes(String(b.category || "").toLowerCase())
        ? String(b.category).toLowerCase()
        : "support";
      const priority = ALLOWED_PRIORITIES.includes(String(b.priority || "").toLowerCase())
        ? String(b.priority).toLowerCase()
        : (category === "bug" ? "high" : "normal");
      const subject = cleanStr(b.subject, 140);
      const message = cleanStr(b.message, 4000);
      if (subject.length < 3) return res.status(400).json({ ok: false, error: "Please enter a brief subject (at least 3 characters)." });
      if (message.length < 5) return res.status(400).json({ ok: false, error: "Please describe your issue, idea, or request (at least 5 characters)." });

      const attachments = parseAttachments(b.attachments);
      const userDoc = await User.findById(uid).select("username email githubAuth integrations").lean();
      const tg = (userDoc && userDoc.integrations && userDoc.integrations.telegram) || {};
      const gh = (userDoc && userDoc.githubAuth) || {};

      const preferredChannel = ALLOWED_CHANNELS.includes(String(b.preferredChannel || "").toLowerCase())
        ? String(b.preferredChannel).toLowerCase()
        : (tg.connected ? "telegram" : "hub");
      const telegramHandle = cleanHandle(b.telegramHandle || tg.telegramUsername || "");
      const meetingSlot = cleanStr(b.meetingSlot, 120);
      const externalUrl = cleanExternalUrl(b.externalUrl);

      const ticketCode = "SUP-" + crypto.randomBytes(3).toString("hex").toUpperCase();
      const expiresAt = new Date(Date.now() + TICKET_TTL_DAYS * 86400000);

      const ctx = (b.context && typeof b.context === "object") ? {
        activeNodeId: cleanStr(b.context.activeNodeId, 64),
        tab: cleanStr(b.context.tab, 32),
        viewport: cleanStr(b.context.viewport, 32),
        userAgent: cleanStr(req.headers["user-agent"] || "", 180)
      } : {};

      const doc = await SupportTicket.create({
        ticketCode,
        ownerId: uid,
        username: (userDoc && userDoc.username) || req.user.username || "user",
        email: (userDoc && userDoc.email) || req.user.email || "",
        category,
        priority,
        status: "open",
        subject,
        message,
        contactHandle: {
          telegram: telegramHandle,
          github: cleanHandle(gh.username || ""),
          preferredChannel,
          meetingSlot,
          externalUrl,
          telegramBotLinked: Boolean(tg.connected && tg.chatId)
        },
        context: ctx,
        attachments,
        messages: [],
        unreadByUser: false,
        unreadByAdmin: true,
        lastActivityAt: new Date(),
        expiresAt
      });

      recordAuditLog({
        ownerId: uid, category: "CONFIG", action: "support_ticket_created", level: "info",
        actor: doc.username, ip: extractClientIp(req),
        message: "Opened " + ticketCode + " [" + category.toUpperCase() + "] " + subject + " (" + attachments.length + " attachment(s))"
      });

      const alertSpec = {
        code: "SUPPORT_TICKET_NEW",
        severity: priority === "urgent" || category === "bug" ? "warn" : "info",
        title: "New " + category.toUpperCase() + " Request (" + ticketCode + ")",
        actor: doc.username,
        message: subject + " â€” " + message.slice(0, 260),
        fields: {
          Ticket: ticketCode,
          Category: category.toUpperCase(),
          Handle: telegramHandle ? ("@" + telegramHandle) : (doc.email || doc.username),
          Media: attachments.length ? (attachments.length + " file(s)") : (externalUrl ? "External Link" : "None")
        },
        tab: "support"
      };
      sendAdminOpsAlert(alertSpec).catch(() => {});
      sendAdminEmailAlert(alertSpec).catch(() => {});
      notifyOnlineAdmins("support_new", {
        ticketId: String(doc._id),
        ticketCode,
        category,
        subject,
        username: doc.username
      }).catch(() => {});

      res.json({ ok: true, ticket: serializeTicketSummary(doc) });
    } catch (err) { safeError(res, err, "Failed to submit request"); }
  });

  // 4. Admin: Browse All User Tickets with Filters & Search
  app.get("/api/support/admin/tickets", requireAuth, requireSupportAdmin, async (req, res) => {
    try {
      const q = {};
      const st = String(req.query.status || "").trim();
      const cat = String(req.query.category || "").trim();
      const search = cleanStr(req.query.q || "", 80);
      if (st && ALLOWED_STATUSES.includes(st)) q.status = st;
      if (cat && ALLOWED_CATEGORIES.includes(cat)) q.category = cat;
      if (search) {
        const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        q.$or = [{ ticketCode: rx }, { username: rx }, { email: rx }, { subject: rx }, { message: rx }, { "contactHandle.telegram": rx }];
      }

      const [tickets, openCnt, inProgCnt, repliedCnt, unreadCnt] = await Promise.all([
        SupportTicket.find(q).select("-attachments.data").sort({ lastActivityAt: -1 }).limit(100).lean(),
        SupportTicket.countDocuments({ status: "open" }).catch(() => 0),
        SupportTicket.countDocuments({ status: "in_progress" }).catch(() => 0),
        SupportTicket.countDocuments({ status: "replied" }).catch(() => 0),
        SupportTicket.countDocuments({ unreadByAdmin: true }).catch(() => 0)
      ]);

      res.json({
        ok: true,
        counts: { open: openCnt, inProgress: inProgCnt, replied: repliedCnt, unread: unreadCnt, total: tickets.length },
        tickets: tickets.map(serializeTicketSummary)
      });
    } catch (err) { safeError(res, err, "Failed to load admin inbox"); }
  });

  // 5. Get Single Ticket Detail (Owner or Admin)
  app.get("/api/support/tickets/:ticketId", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });

      const t = await SupportTicket.findById(id).select("-attachments.data").lean();
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });

      const admin = isSupportAdmin(req.user);
      const isOwner = String(t.ownerId) === String(req.user._id);
      if (!isOwner && !admin) return res.status(403).json({ ok: false, error: "Access denied" });

      const clearPatch = {};
      if (isOwner && t.unreadByUser) clearPatch.unreadByUser = false;
      if (admin && t.unreadByAdmin) clearPatch.unreadByAdmin = false;
      if (Object.keys(clearPatch).length) {
        SupportTicket.updateOne({ _id: t._id }, { $set: clearPatch }).catch(() => {});
        Object.assign(t, clearPatch);
      }

      let userExtra = null;
      if (admin) {
        const uDoc = await User.findById(t.ownerId).select("username email emailVerified githubAuth integrations").lean().catch(() => null);
        const tg = (uDoc && uDoc.integrations && uDoc.integrations.telegram) || {};
        const gh = (uDoc && uDoc.githubAuth) || {};
        userExtra = {
          username: (uDoc && uDoc.username) || t.username,
          email: (uDoc && uDoc.email) || t.email,
          emailVerified: Boolean(uDoc && uDoc.emailVerified),
          telegramBotConnected: Boolean(tg.connected && tg.chatId),
          telegramUsername: tg.telegramUsername || (t.contactHandle && t.contactHandle.telegram) || "",
          githubUsername: gh.username || (t.contactHandle && t.contactHandle.github) || ""
        };
      }

      res.json({ ok: true, isAdmin: admin, ticket: serializeTicketDetail(t, userExtra) });
    } catch (err) { safeError(res, err, "Failed to load ticket details"); }
  });

  // 6. Serve Authenticated Attachment (Same-Origin 'self' â€” CSP-safe inline <img> & <video>)
  app.get("/api/support/tickets/:ticketId/attachments/:attId", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      const attId = String(req.params.attId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id) || !attId) return res.status(400).json({ ok: false, error: "Invalid attachment request" });

      const t = await SupportTicket.findById(id).select("ownerId attachments").lean();
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });
      if (String(t.ownerId) !== String(req.user._id) && !isSupportAdmin(req.user)) {
        return res.status(403).json({ ok: false, error: "Access denied" });
      }
      const att = (t.attachments || []).find((a) => a.attId === attId);
      if (!att || !att.data) return res.status(404).json({ ok: false, error: "Attachment not found or already purged" });

      const rawBuf = Buffer.isBuffer(att.data) ? att.data : (att.data.buffer ? Buffer.from(att.data.buffer) : Buffer.from(att.data));
      res.setHeader("Content-Type", att.mimeType || "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=300");
      const disp = (att.kind === "image" || att.kind === "video") ? "inline" : "attachment";
      res.setHeader("Content-Disposition", disp + '; filename="' + String(att.filename || "file").replace(/"/g, "") + '"');
      res.send(rawBuf);
    } catch (err) { safeError(res, err, "Failed to load attachment"); }
  });

  // 7. Post Reply (User follow-up OR Admin multi-channel reply: Hub + Telegram + Email)
  app.post("/api/support/tickets/:ticketId/reply", requireAuth, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });

      const t = await SupportTicket.findById(id).select("-attachments.data");
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });

      const admin = isSupportAdmin(req.user);
      const isOwner = String(t.ownerId) === String(req.user._id);
      if (!isOwner && !admin) return res.status(403).json({ ok: false, error: "Access denied" });

      const b = req.body || {};
      const text = cleanStr(b.text, 4000);
      if (!text) return res.status(400).json({ ok: false, error: "Reply message cannot be empty." });

      const actingAsAdmin = admin && (b.asAdmin !== false && (!isOwner || b.asAdmin === true));
      const deliveryChannels = ["hub"];
      let telegramDelivered = false;
      let emailDelivered = false;

      if (actingAsAdmin) {
        if (b.sendTelegram) {
          const tgRes = await sendUserTelegramAlert(t.ownerId, {
            code: "SUPPORT_REPLY",
            severity: "info",
            title: "Reply on " + t.ticketCode + ": " + t.subject,
            actor: req.user.username,
            message: text,
            fields: { Ticket: t.ticketCode, From: "@" + req.user.username },
            tab: "support",
            actionLabel: "Open Reply in Hub"
          }, { ignoreEnabled: true }).catch(() => ({ ok: false }));
          if (tgRes && tgRes.ok) {
            telegramDelivered = true;
            deliveryChannels.push("telegram");
          }
        }
        if (b.sendEmail) {
          const emRes = await sendUserEmailAlert(t.ownerId, {
            code: "SUPPORT_REPLY",
            severity: "info",
            title: "Reply on " + t.ticketCode + ": " + t.subject,
            actor: req.user.username,
            message: text,
            fields: { Ticket: t.ticketCode, From: "@" + req.user.username },
            tab: "support"
          }, { ignoreEnabled: true, ignoreVerified: true }).catch(() => ({ ok: false }));
          if (emRes && emRes.ok) {
            emailDelivered = true;
            deliveryChannels.push("email");
          }
        }
      }

      const msgObj = {
        msgId: "msg_" + crypto.randomBytes(6).toString("hex"),
        senderRole: actingAsAdmin ? "admin" : "user",
        senderName: req.user.username || (actingAsAdmin ? "founder" : "user"),
        text,
        deliveryChannels,
        createdAt: new Date()
      };

      t.messages.push(msgObj);
      t.lastActivityAt = new Date();
      if (actingAsAdmin) {
        t.unreadByUser = true;
        t.unreadByAdmin = false;
        if (b.nextStatus && ALLOWED_STATUSES.includes(String(b.nextStatus))) {
          t.status = String(b.nextStatus);
        } else if (t.status === "open" || t.status === "in_progress") {
          t.status = "replied";
        }
      } else {
        t.unreadByAdmin = true;
        t.unreadByUser = false;
        if (t.status === "replied" || t.status === "resolved") t.status = "open";
      }
      await t.save();

      if (actingAsAdmin) {
        broadcastToOwner(String(t.ownerId), "support_reply", {
          ticketId: String(t._id),
          ticketCode: t.ticketCode,
          subject: t.subject,
          from: req.user.username,
          preview: text.slice(0, 140)
        });
      } else {
        const followAlert = {
          code: "SUPPORT_FOLLOWUP",
          severity: "info",
          title: "Follow-up on " + t.ticketCode + " (@" + t.username + ")",
          actor: t.username,
          message: text.slice(0, 260),
          fields: { Ticket: t.ticketCode, Subject: t.subject.slice(0, 60) },
          tab: "support"
        };
        sendAdminOpsAlert(followAlert).catch(() => {});
        sendAdminEmailAlert(followAlert).catch(() => {});
        notifyOnlineAdmins("support_new", {
          ticketId: String(t._id),
          ticketCode: t.ticketCode,
          category: t.category,
          subject: "Follow-up: " + t.subject,
          username: t.username
        }).catch(() => {});
      }

      res.json({
        ok: true,
        message: msgObj,
        status: t.status,
        delivery: { hub: true, telegram: telegramDelivered, email: emailDelivered }
      });
    } catch (err) { safeError(res, err, "Failed to send reply"); }
  });

  // 8. Admin: 1-Click Direct Telegram Contact / Meeting Request to User's Bot
  app.post("/api/support/admin/tickets/:ticketId/direct-telegram", requireAuth, requireSupportAdmin, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      const t = await SupportTicket.findById(id).select("-attachments.data");
      if (!t) return res.status(404).json({ ok: false, error: "Ticket not found" });

      const customMsg = cleanStr((req.body && req.body.message) || "", 1000) ||
        ("Hi @" + t.username + ", regarding your RedRelay request (" + t.ticketCode + ": " + t.subject + ") â€” let's connect directly!");

      const tgRes = await sendUserTelegramAlert(t.ownerId, {
        code: "FOUNDER_DIRECT_CONTACT",
        severity: "info",
        title: "Direct Contact Request from RedRelay Founder (@" + req.user.username + ")",
        actor: req.user.username,
        message: customMsg,
        fields: { Ticket: t.ticketCode, Category: String(t.category || "support").toUpperCase() },
        tab: "support",
        actionLabel: "Reply in Console"
      }, { ignoreEnabled: true });

      if (!tgRes || !tgRes.ok) {
        return res.status(400).json({
          ok: false,
          error: (tgRes && tgRes.error) || "User has not linked their Telegram bot in RedRelay yet â€” use their @handle link or reply directly in Hub."
        });
      }

      t.messages.push({
        msgId: "msg_" + crypto.randomBytes(6).toString("hex"),
        senderRole: "admin",
        senderName: req.user.username,
        text: "[Direct Telegram Request Sent] " + customMsg,
        deliveryChannels: ["hub", "telegram"],
        createdAt: new Date()
      });
      t.unreadByUser = true;
      t.unreadByAdmin = false;
      if (t.status === "open") t.status = "in_progress";
      t.lastActivityAt = new Date();
      await t.save();

      broadcastToOwner(String(t.ownerId), "support_reply", {
        ticketId: String(t._id),
        ticketCode: t.ticketCode,
        subject: t.subject,
        from: req.user.username,
        preview: customMsg.slice(0, 140)
      });

      res.json({ ok: true, delivered: true, status: t.status });
    } catch (err) { safeError(res, err, "Failed to send direct Telegram request"); }
  });

  // 9. Admin: Update Ticket Status
  app.post("/api/support/admin/tickets/:ticketId/status", requireAuth, requireSupportAdmin, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      const status = String((req.body && req.body.status) || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      if (!ALLOWED_STATUSES.includes(status)) return res.status(400).json({ ok: false, error: "Invalid ticket status" });

      const upd = await SupportTicket.findByIdAndUpdate(
        id,
        { $set: { status, lastActivityAt: new Date() } },
        { returnDocument: "after", projection: { "attachments.data": 0 } }
      ).lean();
      if (!upd) return res.status(404).json({ ok: false, error: "Ticket not found" });
      res.json({ ok: true, status: upd.status });
    } catch (err) { safeError(res, err, "Failed to update ticket status"); }
  });

  // 10. Admin: Delete Ticket OR Purge Media Attachments (Atlas 512MB Hygiene)
  app.delete("/api/support/admin/tickets/:ticketId", requireAuth, requireSupportAdmin, async (req, res) => {
    try {
      const id = String(req.params.ticketId || "").trim();
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ ok: false, error: "Invalid ticket ID" });
      if (String(req.query.attachmentsOnly || "") === "1") {
        await SupportTicket.updateOne({ _id: id }, { $set: { attachments: [] } });
        return res.json({ ok: true, purgedAttachments: true });
      }
      await SupportTicket.deleteOne({ _id: id });
      res.json({ ok: true, deleted: true });
    } catch (err) { safeError(res, err, "Failed to delete ticket"); }
  });
}

module.exports = {
  isSupportAdmin,
  attachSupportRoutes,
  ALLOWED_CATEGORIES,
  ALLOWED_STATUSES
};


