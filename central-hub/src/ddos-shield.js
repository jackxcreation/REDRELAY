"use strict";

const { extractClientIp } = require("./utils/crypto");

const MAX_IP_BUCKETS = 25000;
const MAX_TEMP_BANS = 10000;
const MAX_STRIKES = 15000;

const ipWindowBuckets = new Map(); // ip -> { count, authCount, wsUpgrades, resetAt }
const ipStrikes = new Map();       // ip -> { strikes, resetAt }
const tempBannedIps = new Map();   // ip -> { untilMs, reason, hitsWhileBanned, bannedAt }

let underAttackMode = String(process.env.DDOS_UNDER_ATTACK || "").toLowerCase() === "true";
const stats = {
  blockedTotal: 0,
  blockedHttpFlood: 0,
  blockedTempBan: 0,
  blockedWsFlood: 0,
  autoBansIssued: 0,
  startedAt: new Date().toISOString()
};

function normalizeIp(raw) {
  let s = String(raw || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (s.startsWith("::ffff:") && s.slice(7).includes(".")) s = s.slice(7);
  return s || "unknown";
}

function isLoopback(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "localhost";
}

function capMap(map, max) {
  while (map.size >= max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function isTempBanned(rawIp) {
  const ip = normalizeIp(rawIp);
  if (isLoopback(ip) && process.env.DDOS_ENFORCE_LOOPBACK !== "true") return null;
  const entry = tempBannedIps.get(ip);
  if (!entry) return null;
  if (Date.now() >= entry.untilMs) {
    tempBannedIps.delete(ip);
    return null;
  }
  return entry;
}

function issueTempBan(rawIp, reason, baseMs) {
  const ip = normalizeIp(rawIp);
  if (isLoopback(ip) && process.env.DDOS_ENFORCE_LOOPBACK !== "true") return null;
  const now = Date.now();
  let st = ipStrikes.get(ip);
  if (!st || now > st.resetAt) {
    capMap(ipStrikes, MAX_STRIKES);
    st = { strikes: 1, resetAt: now + 60 * 60 * 1000 };
    ipStrikes.set(ip, st);
  } else {
    st.strikes = Math.min(10, st.strikes + 1);
  }
  const durationMs = Math.min(30 * 60 * 1000, (baseMs || 5 * 60 * 1000) * st.strikes);
  capMap(tempBannedIps, MAX_TEMP_BANS);
  const rec = {
    ip,
    reason: String(reason || "Flood threshold exceeded").slice(0, 120),
    strikes: st.strikes,
    hitsWhileBanned: 0,
    bannedAt: new Date(now).toISOString(),
    untilMs: now + durationMs
  };
  tempBannedIps.set(ip, rec);
  stats.autoBansIssued++;
  return rec;
}

function recordStrikeAndCheckBan(rawIp, reason) {
  const ip = normalizeIp(rawIp);
  if (isLoopback(ip) && process.env.DDOS_ENFORCE_LOOPBACK !== "true") return false;
  const now = Date.now();
  let st = ipStrikes.get(ip);
  if (!st || now > st.resetAt) {
    capMap(ipStrikes, MAX_STRIKES);
    st = { strikes: 1, resetAt: now + 10 * 60 * 1000 };
    ipStrikes.set(ip, st);
  } else {
    st.strikes++;
  }
  if (st.strikes >= 3) {
    issueTempBan(ip, reason, 5 * 60 * 1000);
    return true;
  }
  return false;
}

function getBucket(ip, now) {
  let b = ipWindowBuckets.get(ip);
  if (!b || now >= b.resetAt) {
    capMap(ipWindowBuckets, MAX_IP_BUCKETS);
    b = { count: 0, authCount: 0, wsUpgrades: 0, resetAt: now + 10000 };
    ipWindowBuckets.set(ip, b);
  }
  return b;
}

function checkWsUpgradeShield(req) {
  const ip = normalizeIp(extractClientIp(req));
  if (isLoopback(ip) && process.env.DDOS_ENFORCE_LOOPBACK !== "true") return { ok: true, ip };
  const banned = isTempBanned(ip);
  if (banned) {
    banned.hitsWhileBanned++;
    stats.blockedTotal++;
    stats.blockedTempBan++;
    return { ok: false, statusLine: "429 Too Many Requests", ip, reason: banned.reason };
  }
  const b = getBucket(ip, Date.now());
  b.wsUpgrades++;
  const wsCap = underAttackMode ? 8 : 30;
  if (b.wsUpgrades > wsCap) {
    stats.blockedTotal++;
    stats.blockedWsFlood++;
    if (b.wsUpgrades > wsCap * 2) issueTempBan(ip, "WebSocket upgrade flood", 5 * 60 * 1000);
    return { ok: false, statusLine: "429 Too Many Requests", ip, reason: "WS upgrade flood" };
  }
  return { ok: true, ip };
}

function ddosShieldMiddleware(req, res, next) {
  if (req.path === "/health/live" || req.path === "/health") return next();
  const ip = normalizeIp(extractClientIp(req));
  if (isLoopback(ip) && process.env.DDOS_ENFORCE_LOOPBACK !== "true") return next();

  const banned = isTempBanned(ip);
  if (banned) {
    banned.hitsWhileBanned++;
    stats.blockedTotal++;
    stats.blockedTempBan++;
    const retrySec = Math.max(1, Math.ceil((banned.untilMs - Date.now()) / 1000));
    res.setHeader("Retry-After", String(retrySec));
    res.setHeader("Connection", "close");
    return res.status(429).json({ ok: false, code: "DDOS_TEMP_BAN", error: "Temporarily blocked due to abnormal request flood. Retry in " + retrySec + "s." });
  }

  const now = Date.now();
  const b = getBucket(ip, now);
  b.count++;

  const isAuthOrPair = req.path.startsWith("/api/auth/") || req.path.startsWith("/api/pair/") || req.path.startsWith("/api/cloud/bootstrap");
  if (isAuthOrPair) b.authCount++;

  const isStatic = /.(js|css|svg|png|ico|webp|woff2?)$/i.test(req.path);
  const reqCap = underAttackMode ? (isStatic ? 120 : 60) : (isStatic ? 400 : 240);
  const authCap = underAttackMode ? 12 : 40;

  if (b.count > reqCap || (isAuthOrPair && b.authCount > authCap)) {
    stats.blockedTotal++;
    stats.blockedHttpFlood++;
    if (b.count > reqCap * 2 || b.authCount > authCap * 2) {
      issueTempBan(ip, isAuthOrPair ? "Auth/Pair burst flood" : "HTTP flood burst", 5 * 60 * 1000);
    }
    res.setHeader("Retry-After", "10");
    res.setHeader("Connection", "close");
    return res.status(429).json({ ok: false, code: "DDOS_BURST_SHIELD", error: "Too many requests from this IP. Slow down." });
  }
  return next();
}

function getDdosShieldStatus() {
  const now = Date.now();
  const activeTempBans = [];
  for (const [ip, rec] of tempBannedIps.entries()) {
    if (now >= rec.untilMs) { tempBannedIps.delete(ip); continue; }
    activeTempBans.push({
      ip,
      reason: rec.reason,
      strikes: rec.strikes,
      hitsWhileBanned: rec.hitsWhileBanned,
      remainingSec: Math.max(0, Math.ceil((rec.untilMs - now) / 1000)),
      bannedAt: rec.bannedAt
    });
  }
  activeTempBans.sort((a, b) => b.hitsWhileBanned - a.hitsWhileBanned);
  return {
    underAttackMode,
    activeIpBuckets: ipWindowBuckets.size,
    activeTempBansCount: activeTempBans.length,
    activeTempBans: activeTempBans.slice(0, 80),
    stats: Object.assign({}, stats)
  };
}

function setUnderAttackMode(enabled) {
  underAttackMode = Boolean(enabled);
  return underAttackMode;
}

function unbanTempIp(rawIp) {
  const ip = normalizeIp(rawIp);
  const existed = tempBannedIps.delete(ip);
  ipStrikes.delete(ip);
  ipWindowBuckets.delete(ip);
  return existed;
}

function clearAllTempBans() {
  const count = tempBannedIps.size;
  tempBannedIps.clear();
  ipStrikes.clear();
  ipWindowBuckets.clear();
  return count;
}

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of ipWindowBuckets.entries()) if (now >= v.resetAt) ipWindowBuckets.delete(k);
  for (const [k, v] of tempBannedIps.entries()) if (now >= v.untilMs) tempBannedIps.delete(k);
  for (const [k, v] of ipStrikes.entries()) if (now >= v.resetAt) ipStrikes.delete(k);
}, 30000).unref();

module.exports = {
  ddosShieldMiddleware,
  checkWsUpgradeShield,
  recordStrikeAndCheckBan,
  issueTempBan,
  isTempBanned,
  getDdosShieldStatus,
  setUnderAttackMode,
  unbanTempIp,
  clearAllTempBans
};
