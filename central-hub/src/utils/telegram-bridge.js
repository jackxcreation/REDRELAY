"use strict";

/**
 * ============================================================================
 *  REDRELAY CENTRAL HUB -> TELEGRAM SERVER ENTERPRISE ALERT BRIDGE
 *  Import from ANY Hub module and call in 1 line:
 *    const { sendTelegramAlert, sendAdminOpsAlert, sendUserTelegramAlert } = require("./utils/telegram-bridge");
 *
 *  Features:
 *   - Routes formatted executive alerts to your dedicated Telegram Server (/api/redrelay/send)
 *   - Supports Official 1-Click RedRelay Bot (mode="official") AND Custom @BotFather Bots (mode="custom")
 *   - Built-in Company-Grade HTML Formatter + direct Telegram API fallback when TELEGRAM_SERVER_URL isn't set
 *   - Optional AES-256-GCM E2E envelope matching Telegram Server's utils/secureTransport.js
 *   - Non-blocking, strict 4.5s timeout, auto-pauses blocked (403) user bots
 * ============================================================================
 */

const crypto = require("crypto");
const { User } = require("../models");
const { decryptSecret } = require("./crypto");

function getBridgeConfig() {
  const serverUrl = String(process.env.TELEGRAM_SERVER_URL || "").trim().replace(/\/+$/, "");
  const secret = String(
    process.env.REDRELAY_TG_BRIDGE_SECRET ||
    process.env.TELEGRAM_BRIDGE_SECRET ||
    ""
  ).trim();
  const publicUrl = String(process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com").trim().replace(/\/+$/, "");
  const useE2E = String(process.env.TELEGRAM_BRIDGE_E2E || "").toLowerCase() === "true";
  const e2eSecret = String(process.env.E2E_ENCRYPTION_KEY || secret).trim();
  const officialBotUsername = String(process.env.REDRELAY_OFFICIAL_TG_BOT || "").trim().replace(/^@/, "");
  return { serverUrl, secret, publicUrl, useE2E, e2eSecret, officialBotUsername };
}

function isBridgeConfigured() {
  const cfg = getBridgeConfig();
  return Boolean(cfg.serverUrl && cfg.secret);
}

function escHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatCompanyAlertHtml(spec) {
  const s = spec || {};
  const sev = String(s.severity || "info").toLowerCase();
  const code = String(s.code || s.event || "SYSTEM_EVENT").toUpperCase();
  let dot = "🔵", label = "INFO", band = "PLATFORM UPDATE";
  if (code.includes("RESOLVED") || code.includes("ONLINE") || code.includes("FAILBACK") || sev === "resolved" || sev === "success") {
    dot = "🟢"; label = "RESOLVED"; band = "OPERATIONAL RECOVERY";
  } else if (sev === "critical" || sev === "high" || code === "NODE_OFFLINE" || code === "FAILOVER_ACTIVATED" || code === "SECURITY_PANIC_REVOKE") {
    dot = "🔴"; label = "CRITICAL"; band = "INCIDENT ALERT";
  } else if (code.startsWith("SECURITY") || code.startsWith("AUTH") || code === "DEVICE_UNLINKED") {
    dot = "🛡️"; label = "SECURITY"; band = "SECURITY NOTICE";
  } else if (sev === "warn" || sev === "warning") {
    dot = "🟠"; label = "WARNING"; band = "THRESHOLD ADVISORY";
  }

  const now = s.timestamp ? new Date(s.timestamp) : new Date();
  let ist = now.toISOString();
  try {
    ist = now.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
    }) + " IST";
  } catch {}
  const utc = now.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");

  const rows = [];
  const push = (k, v) => {
    if (v === undefined || v === null || String(v).trim() === "") return;
    rows.push(escHtml(String(k).padEnd(11, " ")) + ": " + escHtml(String(v).trim().slice(0, 80)));
  };
  push("Severity", label);
  push("Event", code);
  if (s.nodeName || s.nodeId) {
    push("Node", s.nodeName && s.nodeId && s.nodeName !== s.nodeId ? (s.nodeName + " (" + s.nodeId + ")") : (s.nodeName || s.nodeId));
  }
  if (s.actor) push("Account", "@" + String(s.actor).replace(/^@/, ""));
  if (s.incidentId) push("Incident", s.incidentId);
  if (s.fields && typeof s.fields === "object") {
    for (const [fk, fv] of Object.entries(s.fields)) push(fk.slice(0, 11), fv);
  }
  push("Time (IST)", ist);

  const lines = [
    dot + " <b>REDRELAY CLOUD  ·  " + escHtml(band) + "</b>",
    "━━━━━━━━━━━━━━━━━━━━━━",
    "<b>" + escHtml(s.title || code) + "</b>",
    "",
    "<pre>" + rows.join("\n") + "</pre>",
    "",
    "<blockquote><b>Summary</b>\n" + escHtml(s.message || "No additional details.") + "</blockquote>"
  ];
  if (s.hint) lines.push("<i>Next Step: " + escHtml(s.hint) + "</i>");
  lines.push("");
  lines.push("<code>" + escHtml(utc) + "</code>  ·  <i>RedRelay Automated Operations</i>");

  const consoleUrl = getBridgeConfig().publicUrl;
  const replyMarkup = /^https:\/\//i.test(consoleUrl)
    ? { inline_keyboard: [[{ text: String(s.actionLabel || "Open Console ↗"), url: (s.actionUrl && /^https:\/\//i.test(s.actionUrl)) ? s.actionUrl : (consoleUrl + "/console?tab=" + encodeURIComponent(s.tab || "alerts")) }]] }
    : undefined;

  return {
    html: lines.join("\n"),
    plain: "[" + label + "] REDRELAY CLOUD - " + String(s.title || code) + "\n" + String(s.message || "") + "\nTime: " + ist,
    replyMarkup
  };
}

function buildE2EEnvelope(payloadObj, secret) {
  const key = crypto.createHash("sha256").update(secret).digest();
  const iv = crypto.randomBytes(12);
  const wrapped = JSON.stringify({ _ts: Date.now(), _nonce: crypto.randomBytes(8).toString("hex"), payload: payloadObj });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(wrapped, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ivB64 = iv.toString("base64");
  const tagB64 = tag.toString("base64");
  const dataB64 = enc.toString("base64");
  const signature = crypto.createHmac("sha256", secret).update("v1." + ivB64 + "." + tagB64 + "." + dataB64).digest("hex");
  return { envelope: { e2e: "v1", iv: ivB64, tag: tagB64, data: dataB64 }, signature };
}

async function postToTelegramServer(endpointPath, payload, timeoutMs = 4500) {
  const cfg = getBridgeConfig();
  if (!cfg.serverUrl || !cfg.secret) {
    return { ok: false, skipped: true, error: "TELEGRAM_SERVER_URL or REDRELAY_TG_BRIDGE_SECRET not set" };
  }

  const headers = {
    "Content-Type": "application/json",
    "x-redrelay-secret": cfg.secret,
    "x-api-key": cfg.secret
  };
  let bodyObj = payload;
  if (cfg.useE2E && cfg.e2eSecret) {
    const { envelope, signature } = buildE2EEnvelope(payload, cfg.e2eSecret);
    bodyObj = envelope;
    headers["x-e2e-version"] = "v1";
    headers["x-e2e-signature"] = signature;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(cfg.serverUrl + endpointPath, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal
    });
    const data = await res.json().catch(() => ({}));
    return {
      ok: Boolean(res.ok && data.ok),
      status: res.status,
      data,
      blockedByUser: Boolean(data && data.blockedByUser),
      error: (data && data.error) || (!res.ok ? ("Telegram Server HTTP " + res.status) : null)
    };
  } catch (err) {
    return {
      ok: false,
      status: 504,
      error: err && err.name === "AbortError" ? "Telegram Server timeout" : (err && err.message ? err.message : "Network error")
    };
  } finally {
    clearTimeout(timer);
  }
}

async function sendDirectTelegramFallback(rawToken, chatId, spec) {
  if (!rawToken || !chatId) return { ok: false, error: "Missing bot token or chatId" };
  const formatted = formatCompanyAlertHtml(spec);
  const url = "https://api.telegram.org/bot" + encodeURIComponent(rawToken) + "/sendMessage";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  try {
    const bodyObj = {
      chat_id: chatId,
      text: formatted.html,
      parse_mode: "HTML",
      disable_web_page_preview: true
    };
    if (formatted.replyMarkup) bodyObj.reply_markup = formatted.replyMarkup;
    let res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal
    });
    let j = await res.json().catch(() => ({}));
    if (!res.ok && res.status === 400) {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: formatted.plain, disable_web_page_preview: true }),
        signal: ctrl.signal
      });
      j = await res.json().catch(() => ({}));
    }
    const ok = Boolean(res.ok && j.ok);
    const desc = String((j && j.description) || ("HTTP " + res.status));
    return {
      ok,
      status: res.status,
      messageId: j && j.result ? j.result.message_id : null,
      blockedByUser: res.status === 403 || /blocked by the user|chat not found/i.test(desc),
      error: ok ? null : desc
    };
  } catch (err) {
    return { ok: false, status: 504, error: err && err.name === "AbortError" ? "Telegram API timeout" : (err && err.message ? err.message : "Network error") };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Core 1-line Hub alert sender (routes via Telegram Server -> falls back to direct API if customBotToken supplied).
 */
async function sendTelegramAlert(spec) {
  const cfg = getBridgeConfig();
  const payload = Object.assign({
    bot: "redrelay",
    brand: "REDRELAY CLOUD",
    environment: process.env.NODE_ENV === "production" ? "Production" : "Development",
    consoleUrl: cfg.publicUrl,
    timestamp: new Date().toISOString()
  }, spec || {});

  if (cfg.serverUrl && cfg.secret) {
    const viaServer = await postToTelegramServer("/api/redrelay/send", payload, Number(payload.timeoutMs || 5000));
    if (viaServer.ok || viaServer.blockedByUser) return viaServer;
    // If Telegram Server is temporarily unreachable and we have a direct customBotToken, fall back seamlessly!
    if (payload.customBotToken && payload.chatId) {
      return sendDirectTelegramFallback(payload.customBotToken, payload.chatId, payload);
    }
    return viaServer;
  }

  if (payload.customBotToken && payload.chatId) {
    return sendDirectTelegramFallback(payload.customBotToken, payload.chatId, payload);
  }
  return { ok: false, skipped: true, error: "Telegram bridge not configured" };
}

/**
 * 1-line Founder / Platform Ops alert (goes to the `admin` bot on Telegram Server).
 */
async function sendAdminOpsAlert(spec) {
  if (!isBridgeConfigured()) return { ok: false, skipped: true };
  return sendTelegramAlert(Object.assign({
    bot: "admin",
    brand: "REDRELAY HUB OPS",
    severity: "info"
  }, spec || {}));
}

/**
 * Sends a company-grade alert to a RedRelay user via their Official 1-Click Bot OR Custom @BotFather token.
 */
async function sendUserTelegramAlert(userOrOwnerId, alertSpec, opts) {
  const o = opts || {};
  try {
    const userDoc = (userOrOwnerId && typeof userOrOwnerId === "object" && userOrOwnerId.integrations)
      ? userOrOwnerId
      : await User.findById(userOrOwnerId).select("username email integrations").lean();
    const tg = userDoc && userDoc.integrations && userDoc.integrations.telegram;
    if (!tg || !tg.connected || (!o.ignoreEnabled && tg.enabled === false) || !tg.chatId) {
      return { ok: false, skipped: true, error: "User Telegram not connected" };
    }

    const mode = tg.mode === "official" ? "official" : "custom";
    let customBotToken = null;
    if (mode !== "official") {
      if (!tg.botTokenEnc) return { ok: false, skipped: true, error: "Custom Telegram bot token missing" };
      customBotToken = decryptSecret(tg.botTokenEnc, "telegram-bot-token");
      if (!customBotToken) return { ok: false, error: "Could not decrypt Telegram token" };
    }

    const res = await sendTelegramAlert(Object.assign({}, alertSpec, {
      bot: mode === "official" ? (String(alertSpec.code || "").startsWith("SECURITY") ? "security" : "redrelay") : "custom",
      chatId: tg.chatId,
      customBotToken: customBotToken || undefined,
      actor: alertSpec.actor || (userDoc && userDoc.username) || undefined,
      direct: o.direct !== undefined ? Boolean(o.direct) : undefined
    }));

    // Auto-pause if user blocked the Telegram bot (403 Forbidden) so Hub doesn't hammer dead chats
    if (!res.ok && res.blockedByUser && userDoc && userDoc._id) {
      User.updateOne(
        { _id: userDoc._id },
        { $set: { "integrations.telegram.enabled": false, "integrations.telegram.blockedByUser": true, "integrations.telegram.lastError": res.error || "Blocked by user" } }
      ).catch(() => {});
    }
    return res;
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : "Telegram dispatch error" };
  }
}

async function requestOfficialBotLink({ ownerId, username, email, hubCallbackUrl }) {
  if (!isBridgeConfigured()) {
    throw Object.assign(new Error("Official RedRelay Telegram Bot bridge is not configured on Hub (set TELEGRAM_SERVER_URL & REDRELAY_TG_BRIDGE_SECRET)"), { statusCode: 400 });
  }
  const r = await postToTelegramServer("/api/redrelay/link-init", {
    ownerId: String(ownerId),
    username: String(username || "operator"),
    email: String(email || ""),
    hubCallbackUrl: String(hubCallbackUrl || getBridgeConfig().publicUrl)
  }, 6000);
  if (!r.ok || !r.data || !r.data.deepLink) {
    throw Object.assign(new Error(r.error || "Failed to generate Official Telegram Bot deep link"), { statusCode: 502 });
  }
  return r.data;
}

function getTelegramBridgeStatus() {
  const cfg = getBridgeConfig();
  return {
    configured: Boolean(cfg.serverUrl && cfg.secret),
    officialBotUsername: cfg.officialBotUsername || null,
    e2eEnabled: cfg.useE2E
  };
}

module.exports = {
  isBridgeConfigured,
  getBridgeConfig,
  getTelegramBridgeStatus,
  formatCompanyAlertHtml,
  sendTelegramAlert,
  sendAdminOpsAlert,
  sendUserTelegramAlert,
  requestOfficialBotLink
};


