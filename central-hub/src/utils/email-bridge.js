"use strict";

/**
 * ============================================================================
 *  REDRELAY CENTRAL HUB -> EMAIL SERVER ENTERPRISE ALERT & VERIFICATION BRIDGE
 *  Mirrors utils/telegram-bridge.js architecture 1-to-1.
 *
 *  Import from ANY Hub module and call in 1 line:
 *    const {
 *      sendEmailAlert,
 *      sendAdminEmailAlert,
 *      sendUserEmailAlert,
 *      sendEmailVerificationCode,
 *      getEmailBridgeStatus
 *    } = require("./utils/email-bridge");
 *
 *  Features:
 *   - Routes formatted executive alerts to your dedicated Email Server (/api/redrelay/email/send)
 *   - Routes 6-digit email verification OTPs to /api/redrelay/email/verify-send
 *   - Optional AES-256-GCM E2E envelope matching Telegram Server's utils/secureTransport.js
 *   - Safe "In Production" / dummy mode when EMAIL_BRIDGE_ENABLED !== "true" (never blocks Hub)
 * ============================================================================
 */

const crypto = require("crypto");
const { User } = require("../models");

const DUMMY_URL_RE = /(?:^https?:\/\/(?:example\.com|dummy|placeholder|your-email-server)|replace[-_]?me)/i;

function getEmailBridgeConfig() {
  const enabled = String(process.env.EMAIL_BRIDGE_ENABLED || "false").trim().toLowerCase() === "true";
  const serverUrl = String(process.env.EMAIL_SERVER_URL || "").trim().replace(/\/+$/, "");
  const secret = String(
    process.env.REDRELAY_EMAIL_BRIDGE_SECRET ||
    process.env.EMAIL_BRIDGE_SECRET ||
    ""
  ).trim();
  const fromEmail = String(process.env.EMAIL_FROM_ADDRESS || "alerts@redrelay.local").trim();
  const fromName = String(process.env.EMAIL_FROM_NAME || "RedRelay Cloud").trim();
  const adminTo = String(process.env.EMAIL_ADMIN_TO || "").trim();
  const publicUrl = String(process.env.PUBLIC_BASE_URL || "https://redrelay.onrender.com").trim().replace(/\/+$/, "");
  const useE2E = String(process.env.EMAIL_BRIDGE_E2E || "").toLowerCase() === "true";
  const e2eSecret = String(process.env.E2E_ENCRYPTION_KEY || secret).trim();
  const timeoutMs = Math.max(1500, Math.min(15000, Number(process.env.EMAIL_BRIDGE_TIMEOUT_MS || 5000)));
  return { enabled, serverUrl, secret, fromEmail, fromName, adminTo, publicUrl, useE2E, e2eSecret, timeoutMs };
}

function isEmailBridgeConfigured() {
  const cfg = getEmailBridgeConfig();
  if (!cfg.enabled || !cfg.serverUrl || !cfg.secret) return false;
  if (DUMMY_URL_RE.test(cfg.serverUrl)) return false;
  if (/^(?:dummy|changeme|replace_me|your_)/i.test(cfg.secret)) return false;
  return true;
}

function getEmailBridgeStatus() {
  const cfg = getEmailBridgeConfig();
  const configured = isEmailBridgeConfigured();
  return {
    configured,
    enabled: cfg.enabled,
    inProduction: !configured,
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName,
    adminConfigured: Boolean(cfg.adminTo && !/@example\.com$/i.test(cfg.adminTo)),
    e2eEnabled: cfg.useE2E
  };
}

function escHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

function formatCompanyAlertEmail(spec) {
  const s = spec || {};
  const sev = String(s.severity || "info").toLowerCase();
  const code = String(s.code || s.event || "SYSTEM_EVENT").toUpperCase();
  let accent = "#38bdf8", label = "INFO", band = "PLATFORM UPDATE";
  if (code.includes("RESOLVED") || code.includes("ONLINE") || code.includes("FAILBACK") || sev === "resolved" || sev === "success") {
    accent = "#10b981"; label = "RESOLVED"; band = "OPERATIONAL RECOVERY";
  } else if (sev === "critical" || sev === "high" || code === "NODE_OFFLINE" || code === "FAILOVER_ACTIVATED" || code === "SECURITY_PANIC_REVOKE") {
    accent = "#ef4444"; label = "CRITICAL"; band = "INCIDENT ALERT";
  } else if (code.startsWith("SECURITY") || code.startsWith("AUTH") || code === "DEVICE_UNLINKED") {
    accent = "#a78bfa"; label = "SECURITY"; band = "SECURITY NOTICE";
  } else if (sev === "warn" || sev === "warning") {
    accent = "#f59e0b"; label = "WARNING"; band = "THRESHOLD ADVISORY";
  }

  const now = s.timestamp ? new Date(s.timestamp) : new Date();
  let ist = now.toISOString();
  try {
    ist = now.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
    }) + " IST";
  } catch {}

  const metaRows = [
    ["Severity", label],
    ["Event", code]
  ];
  if (s.nodeName || s.nodeId) {
    metaRows.push(["Node", s.nodeName && s.nodeId && s.nodeName !== s.nodeId ? (s.nodeName + " (" + s.nodeId + ")") : (s.nodeName || s.nodeId)]);
  }
  if (s.actor) metaRows.push(["Account", "@" + String(s.actor).replace(/^@/, "")]);
  if (s.incidentId) metaRows.push(["Incident", s.incidentId]);
  if (s.fields && typeof s.fields === "object") {
    for (const [fk, fv] of Object.entries(s.fields)) {
      if (fv !== undefined && fv !== null && String(fv).trim() !== "") metaRows.push([String(fk).slice(0, 24), String(fv).slice(0, 120)]);
    }
  }
  metaRows.push(["Time (IST)", ist]);

  const consoleUrl = getEmailBridgeConfig().publicUrl;
  const actionUrl = (s.actionUrl && /^https:\/\//i.test(s.actionUrl))
    ? s.actionUrl
    : (consoleUrl + "/console?tab=" + encodeURIComponent(s.tab || "alerts"));

  const rowsHtml = metaRows.map(([k, v]) =>
    '<tr><td style="padding:6px 10px;color:#94a3b8;font-family:monospace;font-size:12px;border-bottom:1px solid #1e293b;">' + escHtml(k) +
    '</td><td style="padding:6px 10px;color:#f8fafc;font-family:monospace;font-size:12px;border-bottom:1px solid #1e293b;">' + escHtml(v) + "</td></tr>"
  ).join("");

  const subject = "[" + label + "] RedRelay Cloud: " + String(s.title || code);
  const html =
    '<div style="background:#070b14;color:#e2e8f0;padding:24px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">' +
      '<div style="max-width:600px;margin:0 auto;background:#0f1626;border:1px solid #1e293b;border-top:3px solid ' + accent + ';border-radius:12px;padding:22px;">' +
        '<div style="font-family:monospace;font-size:11px;letter-spacing:0.08em;color:' + accent + ';font-weight:700;">REDRELAY CLOUD · ' + escHtml(band) + "</div>" +
        '<h2 style="margin:8px 0 14px;font-size:18px;color:#f8fafc;">' + escHtml(s.title || code) + "</h2>" +
        '<table style="width:100%;border-collapse:collapse;background:#090e1a;border-radius:8px;overflow:hidden;margin-bottom:16px;">' + rowsHtml + "</table>" +
        '<div style="background:#090e1a;border-left:3px solid ' + accent + ';padding:12px 14px;border-radius:6px;font-size:13.5px;line-height:1.5;color:#cbd5e1;">' + escHtml(s.message || "No additional details.") + "</div>" +
        '<div style="margin-top:18px;"><a href="' + escHtml(actionUrl) + '" style="display:inline-block;padding:9px 16px;background:' + accent + ';color:#050811;text-decoration:none;border-radius:8px;font-weight:700;font-size:13px;">Open Console</a></div>' +
        '<div style="margin-top:18px;font-size:11px;color:#64748b;font-family:monospace;">RedRelay Automated Operations · ' + escHtml(now.toISOString()) + "</div>" +
      "</div>" +
    "</div>";

  const text =
    "[" + label + "] REDRELAY CLOUD - " + String(s.title || code) + "\n" +
    metaRows.map(([k, v]) => k + ": " + v).join("\n") + "\n\n" +
    String(s.message || "") + "\n\nConsole: " + actionUrl;

  return { subject, html, text };
}

function formatVerificationCodeEmail({ toEmail, username, code, expiresMinutes }) {
  const mins = Math.max(1, Number(expiresMinutes || 10));
  const safeUser = escHtml(username || "operator");
  const safeCode = escHtml(String(code || ""));
  const subject = "Your RedRelay Verification Code: " + String(code || "");
  const html =
    '<div style="background:#070b14;color:#e2e8f0;padding:24px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;">' +
      '<div style="max-width:520px;margin:0 auto;background:#0f1626;border:1px solid #1e293b;border-top:3px solid #38bdf8;border-radius:12px;padding:24px;">' +
        '<div style="font-family:monospace;font-size:11px;letter-spacing:0.08em;color:#38bdf8;font-weight:700;">REDRELAY CLOUD · EMAIL VERIFICATION</div>' +
        '<h2 style="margin:10px 0 8px;font-size:19px;color:#f8fafc;">Verify your email address</h2>' +
        '<p style="margin:0 0 16px;font-size:13.5px;color:#94a3b8;line-height:1.5;">Hi @' + safeUser + ', enter this 6-digit verification code in RedRelay Central Hub to verify <strong>' + escHtml(toEmail || "") + "</strong>:</p>" +
        '<div style="text-align:center;padding:16px;background:#090e1a;border:1px solid #334155;border-radius:10px;font-family:monospace;font-size:30px;font-weight:800;letter-spacing:0.24em;color:#38bdf8;">' + safeCode + "</div>" +
        '<p style="margin:16px 0 0;font-size:12px;color:#64748b;">This code expires in ' + mins + " minutes. If you did not request this, you can safely ignore this email.</p>" +
      "</div>" +
    "</div>";
  const text =
    "RedRelay Email Verification\n\nHi @" + String(username || "operator") +
    ",\nYour 6-digit verification code is: " + String(code || "") +
    "\nThis code expires in " + mins + " minutes.";
  return { subject, html, text };
}

async function postToEmailServer(endpointPath, payload, timeoutMs) {
  const cfg = getEmailBridgeConfig();
  if (!isEmailBridgeConfigured()) {
    return {
      ok: false,
      skipped: true,
      inProduction: true,
      error: "Email Server is currently in production (set EMAIL_BRIDGE_ENABLED=true, EMAIL_SERVER_URL & REDRELAY_EMAIL_BRIDGE_SECRET)"
    };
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
  const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs || cfg.timeoutMs || 5000));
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
      inProduction: false,
      error: (data && data.error) || (!res.ok ? ("Email Server HTTP " + res.status) : null)
    };
  } catch (err) {
    return {
      ok: false,
      status: 504,
      inProduction: false,
      error: err && err.name === "AbortError" ? "Email Server timeout" : (err && err.message ? err.message : "Network error")
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Core 1-line Hub Email alert sender -> POST /api/redrelay/email/send
 */
async function sendEmailAlert(spec) {
  const cfg = getEmailBridgeConfig();
  const s = spec || {};
  const to = String(s.to || "").trim().toLowerCase();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { ok: false, skipped: true, error: "Valid recipient email (to) is required" };
  }
  const formatted = formatCompanyAlertEmail(s);
  const payload = Object.assign({
    channel: s.channel || "alert",
    brand: s.brand || "REDRELAY CLOUD",
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName,
    to,
    subject: s.subject || formatted.subject,
    html: s.html || formatted.html,
    text: s.text || formatted.text,
    environment: process.env.NODE_ENV === "production" ? "Production" : "Development",
    consoleUrl: cfg.publicUrl,
    timestamp: new Date().toISOString()
  }, s);
  return postToEmailServer("/api/redrelay/email/send", payload, Number(s.timeoutMs || cfg.timeoutMs));
}

/**
 * 1-line Founder / Platform Ops admin email alert (mirrors sendAdminOpsAlert in telegram-bridge.js)
 */
async function sendAdminEmailAlert(spec) {
  const cfg = getEmailBridgeConfig();
  if (!isEmailBridgeConfigured() || !cfg.adminTo) {
    return { ok: false, skipped: true, inProduction: !isEmailBridgeConfigured() };
  }
  return sendEmailAlert(Object.assign({
    channel: "admin_ops",
    brand: "REDRELAY HUB OPS",
    severity: "info",
    to: cfg.adminTo
  }, spec || {}));
}

/**
 * Sends a company-grade alert email to a RedRelay user (mirrors sendUserTelegramAlert).
 */
async function sendUserEmailAlert(userOrOwnerId, alertSpec, opts) {
  const o = opts || {};
  try {
    const userDoc = (userOrOwnerId && typeof userOrOwnerId === "object" && userOrOwnerId.integrations)
      ? userOrOwnerId
      : await User.findById(userOrOwnerId).select("username email emailVerified integrations").lean();
    if (!userDoc) return { ok: false, skipped: true, error: "User not found" };

    const em = (userDoc.integrations && userDoc.integrations.email) || {};
    const targetEmail = String(o.overrideEmail || em.address || userDoc.email || "").trim().toLowerCase();
    if (!targetEmail) return { ok: false, skipped: true, error: "User email not set" };
    if (!o.ignoreEnabled && em.enabled !== true) {
      return { ok: false, skipped: true, error: "User email alerts disabled" };
    }
    if (!o.ignoreVerified && !userDoc.emailVerified) {
      return { ok: false, skipped: true, error: "User email not verified yet" };
    }

    return await sendEmailAlert(Object.assign({}, alertSpec, {
      channel: "user_alert",
      to: targetEmail,
      actor: (alertSpec && alertSpec.actor) || userDoc.username || undefined
    }));
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : "Email dispatch error" };
  }
}

/**
 * Sends a 6-digit email verification code via Email Server (/api/redrelay/email/verify-send).
 */
async function sendEmailVerificationCode({ toEmail, username, code, expiresMinutes }) {
  const cfg = getEmailBridgeConfig();
  const to = String(toEmail || "").trim().toLowerCase();
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    return { ok: false, error: "Invalid email address" };
  }
  const mins = Math.max(1, Number(expiresMinutes || 10));
  const formatted = formatVerificationCodeEmail({ toEmail: to, username, code, expiresMinutes: mins });
  return postToEmailServer("/api/redrelay/email/verify-send", {
    purpose: "email_verification",
    brand: "REDRELAY CLOUD",
    fromEmail: cfg.fromEmail,
    fromName: cfg.fromName,
    to,
    username: String(username || "operator"),
    code: String(code || ""),
    expiresMinutes: mins,
    subject: formatted.subject,
    html: formatted.html,
    text: formatted.text,
    consoleUrl: cfg.publicUrl,
    timestamp: new Date().toISOString()
  }, cfg.timeoutMs);
}

module.exports = {
  getEmailBridgeConfig,
  isEmailBridgeConfigured,
  getEmailBridgeStatus,
  formatCompanyAlertEmail,
  formatVerificationCodeEmail,
  sendEmailAlert,
  sendAdminEmailAlert,
  sendUserEmailAlert,
  sendEmailVerificationCode
};
