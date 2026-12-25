"use strict";

const {
  User, Session, Node, DatabaseRecord, ApiToken, CloudCredential,
  NodeSnapshotManifest, AuditLog, ErrorLog, Alert
} = require("./models");
const crypto = require("crypto");
const {
  encryptSecret, decryptSecret, maskSecretHint, sha256, safeEqual, hmacTokenHash,
  assertSafeWebhookUrl, signWebhookPayload
} = require("./utils/crypto");
const { recordAuditLog } = require("./db-logger");
const { dispatchUserIntegrations } = require("./alerts");
const { sendUserTelegramAlert, requestOfficialBotLink, getTelegramBridgeStatus } = require("./utils/telegram-bridge");
const { sendUserEmailAlert, sendEmailVerificationCode, getEmailBridgeStatus } = require("./utils/email-bridge");
const { activeNodes, revokeTokenSessions, getActiveNodeForOwner, getCloudPingState } = require("./relay");

const AVATAR_THEMES = [
  { id: "crimson", label: "RedRelay Coral", bg: "linear-gradient(135deg,#ff405e,#f97316)" },
  { id: "cyber", label: "Cyan Matrix", bg: "linear-gradient(135deg,#0ea5e9,#10b981)" },
  { id: "nebula", label: "Violet Nebula", bg: "linear-gradient(135deg,#8b5cf6,#ec4899)" },
  { id: "emerald", label: "Emerald Edge", bg: "linear-gradient(135deg,#10b981,#14b8a6)" },
  { id: "solar", label: "Solar Gold", bg: "linear-gradient(135deg,#f59e0b,#ef4444)" },
  { id: "obsidian", label: "Stealth Slate", bg: "linear-gradient(135deg,#334155,#0f172a)" }
];

const UPCOMING_CONNECTORS = [
  { id: "telegram_bot_commands", name: "Telegram Interactive Bot", badge: "LIVE NOW", live: true, desc: "Run /status, /ping, /keys, /failover and /panic_revoke straight from your linked Official RedRelay Telegram Bot." },
  { id: "passkey_sso", name: "Passkeys & WebAuthn 2FA", badge: "SECURITY", desc: "Passwordless fingerprint / hardware key login with instant step-up approval." },
  { id: "s3_r2_backup", name: "Cloudflare R2 & AWS S3 Vault", badge: "LIVE NOW", live: true, desc: "Auto-ship encrypted RRB3 snapshots directly to zero-egress object storage." },
  { id: "vercel_env_sync", name: "Vercel & Netlify Auto-Env", badge: "DEVOPS", desc: "One-click sync of rotated REDRELAY_URI tokens straight into deployment envs." },
  { id: "whatsapp_alerts", name: "WhatsApp Cloud Alert Bridge", badge: "MOBILE", desc: "Critical outage and thermal warnings delivered via Meta WhatsApp Business API." }
];

function parseUserAgentSummary(ua) {
  const s = String(ua || "");
  let browser = "Browser";
  if (/Edg\//i.test(s)) browser = "Edge";
  else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = "Chrome";
  else if (/Firefox\//i.test(s)) browser = "Firefox";
  else if (/Safari\//i.test(s) && !/Chrome/i.test(s)) browser = "Safari";
  else if (/curl/i.test(s)) browser = "cURL";
  else if (/node/i.test(s)) browser = "Node.js";

  let os = "Unknown OS";
  if (/Android/i.test(s)) os = "Android";
  else if (/iPhone|iPad|iOS/i.test(s)) os = "iOS";
  else if (/Windows/i.test(s)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(s)) os = "macOS";
  else if (/Linux/i.test(s)) os = "Linux";

  return { browser, os, label: browser + " on " + os };
}

function sanitizeSafeUrl(raw) {
  const s = String(raw || "").trim().slice(0, 180);
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    // v10.8 (round 010): never store/show a profile URL carrying
    // embedded credentials (https://user:pass@host) -- it would leak
    // the password into the profile, exports and logs.
    if (u.username || u.password) return "";
    return u.toString();
  } catch {
    return "";
  }
}

function sanitizeProfileMeta(raw, existing) {
  const prev = (existing && typeof existing === "object") ? existing : {};
  const b = (raw && typeof raw === "object") ? raw : {};
  const validAvatars = new Set(AVATAR_THEMES.map((a) => a.id));
  const avatarStyle = validAvatars.has(b.avatarStyle) ? b.avatarStyle : (validAvatars.has(prev.avatarStyle) ? prev.avatarStyle : "crimson");
  const validEmblems = new Set(["initials", "bolt", "shield", "terminal", "rocket", "globe"]);
  const avatarEmblem = validEmblems.has(b.avatarEmblem) ? b.avatarEmblem : (validEmblems.has(prev.avatarEmblem) ? prev.avatarEmblem : "initials");

  return {
    displayName: typeof b.displayName === "string" ? b.displayName.trim().slice(0, 48) : String(prev.displayName || ""),
    bio: typeof b.bio === "string" ? b.bio.trim().slice(0, 220) : String(prev.bio || ""),
    organization: typeof b.organization === "string" ? b.organization.trim().slice(0, 60) : String(prev.organization || ""),
    location: typeof b.location === "string" ? b.location.trim().slice(0, 60) : String(prev.location || ""),
    timezone: typeof b.timezone === "string" ? b.timezone.trim().slice(0, 48) : String(prev.timezone || "Asia/Kolkata"),
    website: b.website !== undefined ? sanitizeSafeUrl(b.website) : String(prev.website || ""),
    githubUrl: b.githubUrl !== undefined ? sanitizeSafeUrl(b.githubUrl) : String(prev.githubUrl || ""),
    portfolioUrl: b.portfolioUrl !== undefined ? sanitizeSafeUrl(b.portfolioUrl) : String(prev.portfolioUrl || ""),
    avatarStyle,
    avatarEmblem,
    waitlistVotes: Array.isArray(prev.waitlistVotes) ? prev.waitlistVotes : []
  };
}

function sanitizeProfilePrefs(raw, existing) {
  const prev = (existing && typeof existing === "object") ? existing : {};
  const b = (raw && typeof raw === "object") ? raw : {};
  const pick = (val, allowed, fb) => (allowed.includes(val) ? val : fb);
  return Object.assign({}, prev, {
    theme: pick(b.theme, ["dark", "light"], prev.theme || "dark"),
    accent: pick(b.accent, ["coral", "cyan", "emerald", "violet"], prev.accent || "coral"),
    glassFx: pick(b.glassFx, ["full", "balanced", "off"], prev.glassFx || "full"),
    defaultConsistency: pick(b.defaultConsistency, ["strong", "fast"], prev.defaultConsistency || "strong"),
    cardTilt: typeof b.cardTilt === "boolean" ? b.cardTilt : (prev.cardTilt !== false),
    buttonRipple: typeof b.buttonRipple === "boolean" ? b.buttonRipple : (prev.buttonRipple !== false),
    tabAnimations: typeof b.tabAnimations === "boolean" ? b.tabAnimations : (prev.tabAnimations !== false),
    compactDensity: typeof b.compactDensity === "boolean" ? b.compactDensity : Boolean(prev.compactDensity),
    autoStreamSse: typeof b.autoStreamSse === "boolean" ? b.autoStreamSse : (prev.autoStreamSse !== false),
    alertSound: typeof b.alertSound === "boolean" ? b.alertSound : Boolean(prev.alertSound),
    weeklyDigest: typeof b.weeklyDigest === "boolean" ? b.weeklyDigest : Boolean(prev.weeklyDigest)
  });
}

function sanitizeTelegramInput(raw) {
  const b = (raw && typeof raw === "object") ? raw : {};
  const botToken = String(b.botToken || "").trim();
  const chatId = String(b.chatId || "").trim().slice(0, 48);
  if (botToken && !/^\d{6,14}:[A-Za-z0-9_-]{20,80}$/.test(botToken)) {
    throw Object.assign(new Error("Invalid Telegram Bot Token format (expected 123456789:ABCdef...)"), { statusCode: 400 });
  }
  if (chatId && !/^-?\d{4,20}$|^@[a-zA-Z0-9_]{4,32}$/.test(chatId)) {
    throw Object.assign(new Error("Invalid Telegram Chat ID (use numeric ID like 123456789 or -100... or @channel)"), { statusCode: 400 });
  }
  const ev = (b.events && typeof b.events === "object") ? b.events : {};
  return {
    botToken,
    chatId,
    enabled: b.enabled !== false,
    events: {
      critical: ev.critical !== false,
      nodeOffline: ev.nodeOffline !== false,
      failover: ev.failover !== false,
      backup: Boolean(ev.backup),
      security: ev.security !== false
    }
  };
}

function computeAccountSecurityScore({ passwordAgeDays, activeSessions, githubConnected, renderCredsCount, telegramConnected, webhookConnected, scopedTokensCount, profileCompletionPct }) {
  let score = 50;
  const checks = [];

  const pwFresh = passwordAgeDays <= 180;
  checks.push({ ok: pwFresh, label: "Password Hygiene (<180d)", detail: passwordAgeDays + "d old" });
  if (pwFresh) score += 10;

  const sessOk = activeSessions <= 4;
  checks.push({ ok: sessOk, label: "Clean Active Sessions", detail: activeSessions + " active session(s)" });
  if (sessOk) score += 10;

  const tokOk = scopedTokensCount > 0;
  checks.push({ ok: tokOk, label: "Scoped jrt_ API Tokens", detail: scopedTokensCount > 0 ? (scopedTokensCount + " scoped token(s)") : "Create least-privilege tokens" });
  if (tokOk) score += 10;

  const alertOk = telegramConnected || webhookConnected;
  checks.push({ ok: alertOk, label: "Offsite Alert Channel (Telegram / Webhook)", detail: telegramConnected ? "Telegram Armed" : (webhookConnected ? "Webhook Armed" : "Not configured") });
  if (alertOk) score += 10;

  const cloudOk = githubConnected || renderCredsCount > 0;
  checks.push({ ok: cloudOk, label: "Cloud HA Account Connected", detail: (githubConnected ? "GitHub " : "") + (renderCredsCount > 0 ? "Render" : (githubConnected ? "" : "None")) });
  if (cloudOk) score += 5;

  const profOk = profileCompletionPct >= 70;
  checks.push({ ok: profOk, label: "Operator Identity Complete", detail: profileCompletionPct + "% complete" });
  if (profOk) score += 5;

  const finalScore = Math.max(25, Math.min(100, Math.round(score)));
  const grade = finalScore >= 90 ? "A+" : finalScore >= 80 ? "A" : finalScore >= 68 ? "B" : finalScore >= 52 ? "C" : "D";
  return { score: finalScore, grade, checks };
}

function computeProfileCompletion(user, meta) {
  const fields = [
    Boolean(user && user.username),
    Boolean(user && user.email),
    Boolean(meta && meta.displayName),
    Boolean(meta && meta.bio),
    Boolean(meta && meta.organization),
    Boolean(meta && meta.location),
    Boolean(meta && meta.timezone)
  ];
  const filled = fields.filter(Boolean).length;
  return Math.round((filled / fields.length) * 100);
}

function attachProfileRoutes(app, deps) {
  const { requireAuth, safeError, getBaseUrl, extractClientIp } = deps;

  // 1. Unified Operator Profile, Connected Accounts, Sessions & Quotas Overview
  app.get("/api/profile/overview", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      const [
        userDoc, sessions, nodes, tokens, renderCreds,
        dbCount, snapCount, auditCount, errorCount, openAlerts, recentSecLogs
      ] = await Promise.all([
        User.findById(uid).lean(),
        Session.find({ userId: uid, expiresAt: { $gt: new Date() } }).sort({ createdAt: -1 }).lean(),
        Node.find({ ownerId: uid, revoked: false, isEphemeralSlot: { $ne: true } }).sort({ createdAt: -1 }).lean(),
        ApiToken.find({ ownerId: uid, revoked: false }).select("nodeId name role paused expiresAt usageCount").lean(),
        CloudCredential.find({ ownerId: uid, status: { $ne: "revoked" } }).sort({ createdAt: -1 }).lean(),
        DatabaseRecord.countDocuments({ ownerId: uid }).catch(() => 0),
        NodeSnapshotManifest.countDocuments({ ownerId: uid }).catch(() => 0),
        AuditLog.countDocuments({ ownerId: uid }).catch(() => 0),
        ErrorLog.countDocuments({ ownerId: uid }).catch(() => 0),
        Alert.countDocuments({ ownerId: uid, status: "open" }).catch(() => 0),
        AuditLog.find({ ownerId: uid, category: { $in: ["AUTH", "PASSWORD", "TOKEN", "CONFIG", "DEVICE"] } }).sort({ timestamp: -1 }).limit(18).lean().catch(() => [])
      ]);

      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });

      const meta = sanitizeProfileMeta(userDoc.profileMeta, userDoc.profileMeta);
      const prefs = sanitizeProfilePrefs(userDoc.preferences, userDoc.preferences);
      const gh = userDoc.githubIntegration || {};
      const integ = userDoc.integrations || {};
      const tg = integ.telegram || {};
      const wh = integ.webhook || {};

      // Live Render services summary
      const renderNodes = nodes.filter((n) => n.runtimeType === "render").map((n) => {
        const live = activeNodes.get(n.nodeId);
        const online = Boolean(live && live.ws && live.ws.readyState === 1);
        return {
          nodeId: n.nodeId,
          nodeName: n.nodeName,
          online,
          region: (n.cloudMeta && n.cloudMeta.region) || "render",
          keepAlive: getCloudPingState(n.nodeId) || null
        };
      });
      const renderActiveCreds = renderCreds.filter((c) => c.provider === "render");

      // GitHub live summary
      const ghNode = nodes.find((n) => n.runtimeType === "github");
      const ghLive = ghNode ? getActiveNodeForOwner(ghNode.nodeId, uid) : null;
      const ghOnline = Boolean(ghLive && ghLive.ws && ghLive.ws.readyState === 1);

      const passwordAgeDays = userDoc.passwordUpdatedAt
        ? Math.max(0, Math.floor((Date.now() - new Date(userDoc.passwordUpdatedAt).getTime()) / 86400000))
        : 0;
      const completionPct = computeProfileCompletion(userDoc, meta);
      const em = integ.email || {};
      const emailBridgeSt = getEmailBridgeStatus();
      const emailConnected = Boolean(em.enabled && (em.address || userDoc.email) && userDoc.emailVerified && emailBridgeSt.configured);
      const connectedCount =
        (gh.connected ? 1 : 0) +
        ((renderNodes.length > 0 || renderActiveCreds.length > 0) ? 1 : 0) +
        (tg.connected ? 1 : 0) +
        (wh.connected ? 1 : 0) +
        (emailConnected ? 1 : 0);

      const security = computeAccountSecurityScore({
        passwordAgeDays,
        activeSessions: sessions.length,
        githubConnected: Boolean(gh.connected),
        renderCredsCount: renderActiveCreds.length,
        telegramConnected: Boolean(tg.connected),
        webhookConnected: Boolean(wh.connected),
        scopedTokensCount: tokens.length,
        profileCompletionPct: completionPct
      });

      const onlineNodes = nodes.filter((n) => {
        const lv = n.runtimeType === "github" ? getActiveNodeForOwner(n.nodeId, uid) : activeNodes.get(n.nodeId);
        return Boolean(lv && lv.ws && lv.ws.readyState === 1);
      }).length;

      res.json({
        ok: true,
        hubUrl: getBaseUrl(req),
        avatarThemes: AVATAR_THEMES,
        upcomingConnectors: UPCOMING_CONNECTORS,
        user: {
          id: String(userDoc._id),
          username: userDoc.username,
          email: userDoc.email,
          role: userDoc.role || "user",
          loginCount: Number(userDoc.loginCount || 0),
          lastLoginAt: userDoc.lastLoginAt || null,
          lastLoginIp: userDoc.lastLoginIp || "",
          passwordUpdatedAt: userDoc.passwordUpdatedAt || userDoc.createdAt,
          passwordAgeDays,
          createdAt: userDoc.createdAt,
          cloudBootstrapKeyHint: userDoc.cloudBootstrapKeyHint || "",
          completionPct
        },
        profileMeta: meta,
        preferences: prefs,
        security,
        integrations: {
          connectedCount,
          github: {
            connected: Boolean(gh.connected),
            username: gh.username || "",
            authMethod: gh.authMethod || "",
            repo: (gh.repoOwner && gh.repoName) ? (gh.repoOwner + "/" + gh.repoName) : (gh.repoName || ""),
            activeSlot: gh.activeSlot || "a",
            online: ghOnline,
            rotationCount: Number(gh.rotationCount || 0),
            bridgeEnabled: Boolean(gh.bridgeEnabled),
            paused: Boolean(gh.paused),
            lastLaunchedAt: gh.lastLaunchedAt || null
          },
          render: {
            connected: renderNodes.length > 0 || renderActiveCreds.length > 0,
            servicesCount: renderNodes.length,
            onlineCount: renderNodes.filter((x) => x.online).length,
            credentialsCount: renderActiveCreds.length,
            services: renderNodes,
            credentials: renderActiveCreds.map((c) => ({
              credId: c.credId,
              serviceName: c.serviceName,
              secretHint: c.secretHint,
              status: c.status,
              generation: c.generation || 1,
              lastUsedAt: c.lastUsedAt || null
            }))
          },
          telegram: {
            connected: Boolean(tg.connected && tg.chatId && (tg.mode === "official" || tg.botTokenEnc)),
            mode: tg.mode === "official" ? "official" : "custom",
            enabled: tg.enabled !== false,
            blockedByUser: Boolean(tg.blockedByUser),
            chatId: tg.chatId || "",
            telegramUsername: tg.telegramUsername || "",
            botUsername: tg.botUsername || "",
            tokenHint: tg.tokenHint || "",
            officialBotAvailable: getTelegramBridgeStatus().configured,
            events: tg.events || { critical: true, nodeOffline: true, failover: true, backup: false, security: true },
            interactiveCommands: {
              enabled: !(tg.interactiveCommands && tg.interactiveCommands.enabled === false),
              allowFailover: !(tg.interactiveCommands && tg.interactiveCommands.allowFailover === false),
              allowPanicRevoke: Boolean(tg.interactiveCommands && tg.interactiveCommands.allowPanicRevoke)
            },
            lastTestAt: tg.lastTestAt || null,
            lastTestOk: tg.lastTestOk ?? null
          },
          webhook: {
            connected: Boolean(wh.connected && wh.urlEnc),
            enabled: wh.enabled !== false,
            urlHint: wh.urlHint || "",
            provider: wh.provider || "custom",
            events: wh.events || { critical: true, failover: true, security: true },
            lastTestAt: wh.lastTestAt || null,
            lastTestOk: wh.lastTestOk ?? null
          },
          email: {
            connected: emailConnected,
            enabled: Boolean(em.enabled),
            address: em.address || userDoc.email || "",
            accountEmail: userDoc.email || "",
            verified: Boolean(userDoc.emailVerified),
            verifiedAt: userDoc.emailVerifiedAt || null,
            pendingEmail: (userDoc.emailVerification && userDoc.emailVerification.pendingEmail) || "",
            bridgeReady: emailBridgeSt.configured,
            inProduction: emailBridgeSt.inProduction,
            fromEmail: emailBridgeSt.fromEmail,
            events: em.events || { critical: true, nodeOffline: true, failover: true, backup: false, security: true },
            lastTestAt: em.lastTestAt || null,
            lastTestOk: em.lastTestOk ?? null
          }
        },
        sessions: sessions.map((s) => ({
          id: String(s._id),
          ip: s.ip || "unknown",
          ua: s.userAgent || "Browser",
          parsed: parseUserAgentSummary(s.userAgent),
          createdAt: s.createdAt,
          lastActiveAt: s.lastActiveAt || s.createdAt,
          current: String(s._id) === String(req.sessionId)
        })),
        quotas: {
          totalNodes: nodes.length,
          onlineNodes,
          activeTokens: tokens.length,
          configuredDbs: dbCount,
          cloudSnapshots: snapCount,
          auditLogs: auditCount,
          errorLogs: errorCount,
          openAlerts
        },
        recentSecLogs
      });
    } catch (err) { safeError(res, err, "Failed to load Operator Profile"); }
  });

  // 2. Update Operator Profile Identity & Avatar
  app.post("/api/profile/update", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });

      const b = req.body || {};
      const nextMeta = sanitizeProfileMeta(b, userDoc.profileMeta);

      // Optional Email update with uniqueness check
      if (typeof b.email === "string" && b.email.trim()) {
        const cleanEmail = b.email.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          return res.status(400).json({ ok: false, error: "Enter a valid email address" });
        }
        if (cleanEmail !== userDoc.email) {
          const dup = await User.findOne({ email: cleanEmail, _id: { $ne: userDoc._id } }).select("_id").lean();
          if (dup) return res.status(409).json({ ok: false, error: "Email address is already in use by another account" });
          userDoc.email = cleanEmail;
          userDoc.emailVerified = false;
          userDoc.emailVerifiedAt = null;
          userDoc.emailVerification = {};
          userDoc.markModified("emailVerification");
        }
      }

      userDoc.profileMeta = nextMeta;
      userDoc.markModified("profileMeta");
      await userDoc.save();

      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "profile_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated operator profile (" + (nextMeta.displayName || req.user.username) + ")"
      });
      res.json({ ok: true, email: userDoc.email, profileMeta: nextMeta, completionPct: computeProfileCompletion(userDoc, nextMeta) });
    } catch (err) { safeError(res, err, "Failed to update profile"); }
  });

  // 3. Connect / Update / Disconnect Telegram Bot Integration (AES-256-GCM encrypted token!)
  app.post("/api/profile/integrations/telegram", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });
      const b = req.body || {};
      const curInteg = Object.assign({}, userDoc.integrations || {});

      if (b.disconnect) {
        curInteg.telegram = { connected: false, enabled: false, chatId: "", tokenHint: "", botTokenEnc: null };
        userDoc.integrations = curInteg;
        userDoc.markModified("integrations");
        await userDoc.save();
        recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "telegram_disconnected", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Disconnected Telegram Bot integration" });
        return res.json({ ok: true, connected: false });
      }

      const clean = sanitizeTelegramInput(b);
      const prevTg = curInteg.telegram || {};
      const tokenEnc = clean.botToken ? encryptSecret(clean.botToken, "telegram-bot-token") : prevTg.botTokenEnc;
      const tokenHint = clean.botToken ? maskSecretHint(clean.botToken) : (prevTg.tokenHint || "");
      const chatId = clean.chatId || prevTg.chatId || "";
      if (!tokenEnc || !chatId) {
        return res.status(400).json({ ok: false, error: "Both Telegram Bot Token and Chat ID are required" });
      }

      curInteg.telegram = {
        connected: true,
        enabled: clean.enabled,
        botTokenEnc: tokenEnc,
        tokenHint,
        chatId,
        events: clean.events,
        updatedAt: new Date().toISOString(),
        lastTestAt: prevTg.lastTestAt || null,
        lastTestOk: prevTg.lastTestOk ?? null
      };
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "telegram_connected",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Saved encrypted Telegram Bot connector for chat " + chatId
      });
      res.json({ ok: true, connected: true, tokenHint, chatId, enabled: clean.enabled, events: clean.events });
    } catch (err) { safeError(res, err, "Failed to save Telegram connector"); }
  });

  // 3b. Generate 1-Click Official RedRelay Telegram Bot Deep-Link
  app.post("/api/profile/integrations/telegram/official-link", requireAuth, async (req, res) => {
    try {
      const out = await requestOfficialBotLink({
        ownerId: String(req.user._id),
        username: req.user.username,
        email: req.user.email,
        hubCallbackUrl: getBaseUrl(req)
      });
      res.json({ ok: true, deepLink: out.deepLink, botUsername: out.botUsername, expiresInSec: out.expiresInSec });
    } catch (err) { safeError(res, err, "Could not generate Official Telegram Bot link"); }
  });


  // 3c. Update Interactive Telegram Bot Command Permissions (Official Bot)
  app.post("/api/profile/integrations/telegram/interactive", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });
      const b = req.body || {};
      const curInteg = Object.assign({}, userDoc.integrations || {});
      const prevTg = Object.assign({}, curInteg.telegram || {});
      const prevInt = (prevTg.interactiveCommands && typeof prevTg.interactiveCommands === "object") ? prevTg.interactiveCommands : {};
      const nextInt = {
        enabled: b.enabled !== undefined ? Boolean(b.enabled) : (prevInt.enabled !== false),
        allowFailover: b.allowFailover !== undefined ? Boolean(b.allowFailover) : (prevInt.allowFailover !== false),
        allowPanicRevoke: b.allowPanicRevoke !== undefined ? Boolean(b.allowPanicRevoke) : Boolean(prevInt.allowPanicRevoke)
      };
      prevTg.interactiveCommands = nextInt;
      prevTg.updatedAt = new Date().toISOString();
      curInteg.telegram = prevTg;
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "telegram_interactive_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Updated Telegram Interactive Bot permissions (enabled=" + nextInt.enabled + ", failover=" + nextInt.allowFailover + ", panic=" + nextInt.allowPanicRevoke + ")"
      });
      res.json({ ok: true, interactiveCommands: nextInt });
    } catch (err) { safeError(res, err, "Failed to save Telegram interactive command permissions"); }
  });

  // 4. Send Real Live Company-Grade Test Alert (Official Bot OR Custom Bot)
  app.post("/api/profile/integrations/telegram/test", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      const tg = userDoc && userDoc.integrations && userDoc.integrations.telegram;
      if (!tg || !tg.connected || !tg.chatId || (tg.mode !== "official" && !tg.botTokenEnc)) {
        return res.status(400).json({ ok: false, error: "Connect Official RedRelay Bot or your Custom Bot Token & Chat ID first" });
      }

      const sendRes = await sendUserTelegramAlert(userDoc, {
        code: "TEST_ALERT",
        severity: "resolved",
        title: "Telegram Alert Pipeline Verified",
        actor: userDoc.username,
        message: "Live test notification from RedRelay Central Hub delivered cleanly via " + (tg.mode === "official" ? "Official RedRelay Bot" : "Custom Bot") + ".",
        fields: { Channel: tg.mode === "official" ? "Official Bot" : "Custom Bot", ChatID: String(tg.chatId) },
        tab: "profile"
      }, { ignoreEnabled: true, direct: true });

      const okDelivery = Boolean(sendRes && sendRes.ok);
      const detail = okDelivery
        ? ("Delivered" + (sendRes.messageId || (sendRes.data && sendRes.data.messageId) ? (" message #" + (sendRes.messageId || sendRes.data.messageId)) : " cleanly"))
        : (sendRes && sendRes.error ? sendRes.error : "Delivery failed");

      const curInteg = Object.assign({}, userDoc.integrations || {});
      curInteg.telegram = Object.assign({}, tg, { lastTestAt: new Date().toISOString(), lastTestOk: okDelivery, blockedByUser: Boolean(sendRes && sendRes.blockedByUser) });
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      if (!okDelivery) return res.status(502).json({ ok: false, error: "Telegram delivery failed: " + detail });
      res.json({ ok: true, detail });
    } catch (err) { safeError(res, err, "Telegram test failed"); }
  });

  // 5. Connect / Update / Disconnect Discord, Slack or Custom Webhook (SSRF-Safe + Encrypted!)
  app.post("/api/profile/integrations/webhook", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });
      const b = req.body || {};
      const curInteg = Object.assign({}, userDoc.integrations || {});

      if (b.disconnect) {
        curInteg.webhook = { connected: false, enabled: false, urlHint: "", urlEnc: null };
        userDoc.integrations = curInteg;
        userDoc.markModified("integrations");
        await userDoc.save();
        return res.json({ ok: true, connected: false });
      }

      const prevWh = curInteg.webhook || {};
      const rawUrl = String(b.url || "").trim();
      let urlEnc = prevWh.urlEnc || null;
      let urlHint = prevWh.urlHint || "";
      let provider = prevWh.provider || "custom";

      if (rawUrl) {
        await assertSafeWebhookUrl(rawUrl);
        urlEnc = encryptSecret(rawUrl, "webhook-url");
        const u = new URL(rawUrl);
        urlHint = u.protocol + "//" + u.host + "/•••" + rawUrl.slice(-6);
        provider = /discord\.com|discordapp\.com/i.test(u.host) ? "discord" : /hooks\.slack\.com/i.test(u.host) ? "slack" : "custom";
      }
      if (!urlEnc) return res.status(400).json({ ok: false, error: "Enter a valid HTTPS webhook URL" });

      const ev = (b.events && typeof b.events === "object") ? b.events : (prevWh.events || {});
      curInteg.webhook = {
        connected: true,
        enabled: b.enabled !== false,
        urlEnc,
        urlHint,
        provider,
        events: { critical: ev.critical !== false, failover: ev.failover !== false, security: ev.security !== false },
        updatedAt: new Date().toISOString(),
        lastTestAt: prevWh.lastTestAt || null,
        lastTestOk: prevWh.lastTestOk ?? null
      };
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      recordAuditLog({ ownerId: req.user._id, category: "CONFIG", action: "webhook_connected", level: "info", actor: req.user.username, ip: extractClientIp(req), message: "Configured encrypted " + provider + " webhook integration" });
      res.json({ ok: true, connected: true, provider, urlHint });
    } catch (err) { safeError(res, err, "Failed to save webhook integration"); }
  });

  // 6. Send Live Signed Test Webhook Delivery
  app.post("/api/profile/integrations/webhook/test", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      const wh = userDoc && userDoc.integrations && userDoc.integrations.webhook;
      if (!wh || !wh.connected || !wh.urlEnc) return res.status(400).json({ ok: false, error: "Configure a webhook URL first" });
      const rawUrl = decryptSecret(wh.urlEnc, "webhook-url");
      if (!rawUrl) return res.status(400).json({ ok: false, error: "Could not decrypt webhook URL" });
      await assertSafeWebhookUrl(rawUrl);

      const textMsg = "⚡ RedRelay Hub Webhook Verified for @" + userDoc.username + " (" + new Date().toISOString() + ")";
      const payload = wh.provider === "discord"
        ? { content: textMsg }
        : wh.provider === "slack"
          ? { text: textMsg }
          : { event: "redrelay.webhook.test", operator: userDoc.username, message: textMsg, ts: new Date().toISOString() };
      const bodyStr = JSON.stringify(payload);
      const sig = signWebhookPayload(bodyStr);

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 6500);
      let okDelivery = false, statusCode = 0;
      try {
        const resp = await fetch(rawUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-RedRelay-Signature": sig || "" },
          body: bodyStr,
          signal: ctrl.signal,
          redirect: "error"
        });
        statusCode = resp.status;
        okDelivery = resp.ok;
      } finally { clearTimeout(timer); }

      const curInteg = Object.assign({}, userDoc.integrations || {});
      curInteg.webhook = Object.assign({}, wh, { lastTestAt: new Date().toISOString(), lastTestOk: okDelivery });
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      if (!okDelivery) return res.status(502).json({ ok: false, error: "Webhook returned HTTP " + statusCode });
      res.json({ ok: true, statusCode, provider: wh.provider });
    } catch (err) { safeError(res, err, "Webhook test failed"); }
  });

  // 6B. Send 6-Digit Email Verification Code (via Email Server Bridge)
  app.post("/api/profile/email/send-code", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });

      const rawEmail = String((req.body && req.body.email) || userDoc.email || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        return res.status(400).json({ ok: false, error: "Enter a valid email address" });
      }
      if (rawEmail !== userDoc.email) {
        const dup = await User.findOne({ email: rawEmail, _id: { $ne: userDoc._id } }).select("_id").lean();
        if (dup) return res.status(409).json({ ok: false, error: "Email address is already used by another account" });
      }

      const prevVer = (userDoc.emailVerification && typeof userDoc.emailVerification === "object") ? userDoc.emailVerification : {};
      if (prevVer.sentAt && (Date.now() - new Date(prevVer.sentAt).getTime()) < 60000) {
        return res.status(429).json({ ok: false, error: "Please wait 60 seconds before requesting another verification code." });
      }

      const otpCode = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
      const codeHash = hmacTokenHash("rr_email_otp:" + String(userDoc._id) + ":" + rawEmail + ":" + otpCode);

      userDoc.emailVerification = {
        pendingEmail: rawEmail,
        codeHash,
        expiresAt: expiresAt.toISOString(),
        sentAt: new Date().toISOString(),
        attempts: 0
      };
      userDoc.markModified("emailVerification");
      await userDoc.save();

      const delivery = await sendEmailVerificationCode({
        toEmail: rawEmail,
        username: userDoc.username,
        code: otpCode,
        expiresMinutes: 10
      });

      recordAuditLog({
        ownerId: req.user._id, category: "AUTH", action: "email_verify_code_requested",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Email verification code generated for " + rawEmail + (delivery.inProduction ? " (Email Server in production)" : (delivery.ok ? " (sent)" : " (delivery failed)"))
      });

      if (delivery.inProduction) {
        return res.json({
          ok: true,
          sent: false,
          inProduction: true,
          email: rawEmail,
          expiresInSec: 600,
          message: "Email Server is currently in production. Verification code delivery will activate automatically once EMAIL_BRIDGE_ENABLED=true is enabled."
        });
      }
      if (!delivery.ok) {
        return res.status(502).json({ ok: false, error: delivery.error || "Email Server failed to send verification code" });
      }
      res.json({ ok: true, sent: true, inProduction: false, email: rawEmail, expiresInSec: 600, message: "6-digit verification code sent to " + rawEmail });
    } catch (err) { safeError(res, err, "Failed to send email verification code"); }
  });

  // 6C. Verify 6-Digit Email Code (Timing-Safe Hash Check + Max 5 Attempts)
  app.post("/api/profile/email/verify-code", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });

      const code = String((req.body && req.body.code) || "").trim();
      if (!/^\d{6}$/.test(code)) {
        return res.status(400).json({ ok: false, error: "Enter the exact 6-digit verification code" });
      }

      const ver = (userDoc.emailVerification && typeof userDoc.emailVerification === "object") ? userDoc.emailVerification : null;
      if (!ver || !ver.codeHash || !ver.pendingEmail || !ver.expiresAt) {
        return res.status(400).json({ ok: false, error: "No active verification code. Click Send Code first." });
      }
      if (Date.now() > new Date(ver.expiresAt).getTime()) {
        return res.status(400).json({ ok: false, error: "Verification code expired. Request a new code." });
      }
      if (Number(ver.attempts || 0) >= 5) {
        return res.status(429).json({ ok: false, error: "Too many incorrect attempts. Request a new verification code." });
      }

      // Atomic attempt claim (parallel guesses cannot all pass <5) and
      // HMAC code hash with legacy sha256 accepted until consumed.
      const claimed = await User.findOneAndUpdate(
        { _id: userDoc._id, "emailVerification.codeHash": ver.codeHash, "emailVerification.attempts": { $lt: 5 } },
        { $inc: { "emailVerification.attempts": 1 } }, { new: true }
      ).lean();
      if (!claimed) return res.status(429).json({ ok: false, error: "Too many incorrect attempts. Request a new verification code." });
      const attemptsNow = Number(claimed.emailVerification && claimed.emailVerification.attempts || 5);
      const expectedHmac = hmacTokenHash("rr_email_otp:" + String(userDoc._id) + ":" + ver.pendingEmail + ":" + code);
      const expectedLegacy = sha256("rr_email_otp:" + String(userDoc._id) + ":" + ver.pendingEmail + ":" + code);
      if (!safeEqual(expectedHmac, String(ver.codeHash)) && !safeEqual(expectedLegacy, String(ver.codeHash))) {
        return res.status(400).json({ ok: false, error: "Invalid verification code (" + Math.max(0, 5 - attemptsNow) + " attempt(s) left)" });
      }

      if (ver.pendingEmail !== userDoc.email) {
        const dup = await User.findOne({ email: ver.pendingEmail, _id: { $ne: userDoc._id } }).select("_id").lean();
        if (dup) return res.status(409).json({ ok: false, error: "Email address is already in use by another account" });
        userDoc.email = ver.pendingEmail;
      }
      const curInteg = Object.assign({}, userDoc.integrations || {});
      const prevEm = Object.assign({}, curInteg.email || {});
      if (prevEm.address !== userDoc.email) {
        prevEm.address = userDoc.email;
        curInteg.email = prevEm;
        userDoc.integrations = curInteg;
        userDoc.markModified("integrations");
      }
      userDoc.emailVerified = true;
      userDoc.emailVerifiedAt = new Date();
      userDoc.emailVerification = {};
      userDoc.markModified("emailVerification");
      await userDoc.save();

      recordAuditLog({
        ownerId: req.user._id, category: "AUTH", action: "email_verified",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Verified email address " + userDoc.email
      });
      res.json({ ok: true, verified: true, email: userDoc.email });
    } catch (err) { safeError(res, err, "Email verification failed"); }
  });

  // 6D. Configure Email Alert Preferences (Same Event Filters as Telegram)
  app.post("/api/profile/integrations/email", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });

      const b = req.body || {};
      const curInteg = Object.assign({}, userDoc.integrations || {});
      const prevEm = curInteg.email || {};

      if (b.disconnect) {
        curInteg.email = { enabled: false, address: userDoc.email || "", events: prevEm.events || { critical: true, nodeOffline: true, failover: true, backup: false, security: true } };
        userDoc.integrations = curInteg;
        userDoc.markModified("integrations");
        await userDoc.save();
        return res.json({ ok: true, enabled: false });
      }

      const address = String(b.address || prevEm.address || userDoc.email || "").trim().toLowerCase();
      if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
        return res.status(400).json({ ok: false, error: "Enter a valid alert email address" });
      }
      const ev = (b.events && typeof b.events === "object") ? b.events : (prevEm.events || {});
      curInteg.email = {
        enabled: b.enabled !== false,
        address,
        events: {
          critical: ev.critical !== false,
          nodeOffline: ev.nodeOffline !== false,
          failover: ev.failover !== false,
          backup: Boolean(ev.backup),
          security: ev.security !== false
        },
        updatedAt: new Date().toISOString(),
        lastTestAt: prevEm.lastTestAt || null,
        lastTestOk: prevEm.lastTestOk ?? null
      };
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      recordAuditLog({
        ownerId: req.user._id, category: "CONFIG", action: "email_alerts_updated",
        level: "info", actor: req.user.username, ip: extractClientIp(req),
        message: "Saved Email alert configuration for " + address + " (enabled=" + curInteg.email.enabled + ")"
      });
      res.json({ ok: true, email: curInteg.email, bridge: getEmailBridgeStatus() });
    } catch (err) { safeError(res, err, "Failed to save Email alert settings"); }
  });

  // 6E. Send Live Test Email Alert
  app.post("/api/profile/integrations/email/test", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });
      const em = (userDoc.integrations && userDoc.integrations.email) || {};
      const targetEmail = String((req.body && req.body.address) || em.address || userDoc.email || "").trim().toLowerCase();
      if (!targetEmail) return res.status(400).json({ ok: false, error: "Configure an email address first" });

      const result = await sendUserEmailAlert(userDoc, {
        code: "EMAIL_BRIDGE_TEST",
        severity: "info",
        title: "Email Alert Bridge Verified",
        message: "Test operational alert triggered from RedRelay Central Hub for @" + userDoc.username + ".",
        fields: { Recipient: targetEmail, Bridge: "Email Server" },
        tab: "profile"
      }, { ignoreEnabled: true, ignoreVerified: true, overrideEmail: targetEmail });

      if (result.inProduction) {
        return res.json({
          ok: true,
          inProduction: true,
          sent: false,
          message: "Email Server is currently in production. Once deployed and EMAIL_BRIDGE_ENABLED=true is set, test alerts will deliver to " + targetEmail + "."
        });
      }

      const curInteg = Object.assign({}, userDoc.integrations || {});
      curInteg.email = Object.assign({}, em, { address: targetEmail, lastTestAt: new Date().toISOString(), lastTestOk: Boolean(result.ok) });
      userDoc.integrations = curInteg;
      userDoc.markModified("integrations");
      await userDoc.save();

      if (!result.ok) return res.status(502).json({ ok: false, error: result.error || "Email Server test delivery failed" });
      res.json({ ok: true, sent: true, inProduction: false, message: "Test email alert delivered to " + targetEmail });
    } catch (err) { safeError(res, err, "Email test delivery failed"); }
  });

  // 7. Toggle Upcoming Connector Waitlist / Early-Access Votes
  app.post("/api/profile/integrations/waitlist", requireAuth, async (req, res) => {
    try {
      const id = String((req.body && req.body.connectorId) || "").trim();
      if (!UPCOMING_CONNECTORS.some((c) => c.id === id)) return res.status(400).json({ ok: false, error: "Unknown roadmap connector" });
      const userDoc = await User.findById(req.user._id);
      const meta = sanitizeProfileMeta(userDoc.profileMeta, userDoc.profileMeta);
      const set = new Set(meta.waitlistVotes || []);
      const joined = !set.has(id);
      if (joined) set.add(id); else set.delete(id);
      meta.waitlistVotes = Array.from(set);
      userDoc.profileMeta = meta;
      userDoc.markModified("profileMeta");
      await userDoc.save();
      res.json({ ok: true, connectorId: id, joined, waitlistVotes: meta.waitlistVotes });
    } catch (err) { safeError(res, err); }
  });

  // 8. Save Workspace Preferences & Appearance Theme to MongoDB
  app.post("/api/profile/preferences", requireAuth, async (req, res) => {
    try {
      const userDoc = await User.findById(req.user._id);
      if (!userDoc) return res.status(404).json({ ok: false, error: "Account not found" });
      const nextPrefs = sanitizeProfilePrefs(req.body, userDoc.preferences);
      userDoc.preferences = nextPrefs;
      userDoc.markModified("preferences");
      await userDoc.save();
      res.json({ ok: true, preferences: nextPrefs });
    } catch (err) { safeError(res, err, "Failed to save preferences"); }
  });

  // 9. Account-Wide Emergency Panic Revoke ALL Scoped API Tokens Across ALL Nodes
  app.post("/api/profile/panic-revoke-all-tokens", requireAuth, async (req, res) => {
    try {
      const toks = await ApiToken.find({ ownerId: req.user._id, revoked: false }).select("_id tokenHash").lean();
      if (!toks.length) return res.json({ ok: true, revokedCount: 0, closedSockets: 0 });
      await ApiToken.deleteMany({ _id: { $in: toks.map((t) => t._id) } });
      let closedSockets = 0;
      for (const t of toks) closedSockets += revokeTokenSessions(t.tokenHash, "Account-wide emergency revoke");
      recordAuditLog({
        ownerId: req.user._id, category: "TOKEN", action: "account_panic_revoke_tokens",
        level: "warn", actor: req.user.username, ip: extractClientIp(req),
        message: "Account-wide panic revoked " + toks.length + " token(s) across all nodes (closed " + closedSockets + " sockets)"
      });
      dispatchUserIntegrations(req.user._id, {
        code: "SECURITY_PANIC_REVOKE",
        severity: "critical",
        title: "Emergency Panic Revoke Executed",
        actor: req.user.username,
        message: "Revoked " + toks.length + " API token(s) across all nodes and closed " + closedSockets + " active SDK socket(s).",
        fields: { Tokens: String(toks.length), Sockets: String(closedSockets), IP: extractClientIp(req) },
        tab: "dbs"
      }).catch(() => {});
      res.json({ ok: true, revokedCount: toks.length, closedSockets });
    } catch (err) { safeError(res, err, "Account-wide revoke failed"); }
  });

  // 10. Sanitized GDPR / Account Data Portability Export JSON
  app.get("/api/profile/export", requireAuth, async (req, res) => {
    try {
      const uid = req.user._id;
      const [userDoc, nodes, tokens, sessions, audits] = await Promise.all([
        User.findById(uid).select("username email role loginCount lastLoginAt createdAt profileMeta preferences githubIntegration.connected githubIntegration.username githubIntegration.repoName").lean(),
        Node.find({ ownerId: uid, revoked: false }).select("nodeId nodeName runtimeType group tags maintenance agentVersion createdAt").lean(),
        ApiToken.find({ ownerId: uid, revoked: false }).select("nodeId name tokenPrefix allowedDbs role keyPrefix rateLimitPerMin usageCount paused expiresAt createdAt").lean(),
        Session.find({ userId: uid, expiresAt: { $gt: new Date() } }).select("ip userAgent createdAt lastActiveAt").lean(),
        AuditLog.find({ ownerId: uid }).sort({ timestamp: -1 }).limit(50).select("category action level message timestamp").lean()
      ]);
      const exportDoc = {
        exportedAt: new Date().toISOString(),
        schema: "redrelay.account.export.v1",
        account: userDoc,
        nodes,
        apiTokensMetadataOnly: tokens,
        activeSessions: sessions,
        recentAuditLogs: audits
      };
      res.json({ ok: true, filename: "redrelay-profile-" + req.user.username + "-" + Date.now() + ".json", report: exportDoc });
    } catch (err) { safeError(res, err, "Failed to export account data"); }
  });
}

module.exports = {
  AVATAR_THEMES,
  UPCOMING_CONNECTORS,
  parseUserAgentSummary,
  sanitizeSafeUrl,
  sanitizeProfileMeta,
  sanitizeProfilePrefs,
  sanitizeTelegramInput,
  computeAccountSecurityScore,
  attachProfileRoutes
};


