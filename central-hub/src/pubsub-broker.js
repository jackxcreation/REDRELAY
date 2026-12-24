"use strict";

const MAX_SUBS_PER_SOCKET = Math.max(8, Number(process.env.MAX_PUBSUB_SUBS_PER_SOCKET || 64));
const MAX_PATTERNS_PER_SOCKET = Math.max(4, Number(process.env.MAX_PUBSUB_PATTERNS_PER_SOCKET || 32));
const MAX_CHANNEL_LEN = 160;
const MAX_PUBSUB_MSG_BYTES = Math.max(1024, Number(process.env.MAX_PUBSUB_MSG_BYTES || 256 * 1024));

const scopes = new Map(); // "ownerId:nodeId" -> { channels: Map<ch, Set<ws>>, patterns: Map<pat, Set<ws>> }
const socketSubs = new WeakMap(); // ws -> { scopeKey, channels: Set<string>, patterns: Set<string> }

function makeScopeKey(ownerId, nodeId) {
  return String(ownerId || "") + ":" + String(nodeId || "");
}

function getOrCreateScope(scopeKey) {
  let sc = scopes.get(scopeKey);
  if (!sc) {
    sc = { channels: new Map(), patterns: new Map() };
    scopes.set(scopeKey, sc);
  }
  return sc;
}

function pruneScopeIfEmpty(scopeKey) {
  const sc = scopes.get(scopeKey);
  if (sc && sc.channels.size === 0 && sc.patterns.size === 0) scopes.delete(scopeKey);
}

// Linear-time glob matcher (greedy two-pointer with single-star backtracking).
// Only "*" (any run, incl. empty) and "?" (exactly one char) are wildcards;
// every other character -- including regex metachars like . + ( ) [ ] \\ --
// is matched literally. No RegExp is built from user input, so adversarial
// patterns (e.g. "*a" repeated) cannot trigger catastrophic backtracking.
function matchRedisGlob(pattern, channel) {
  const pat = String(pattern || "");
  const str = String(channel || "");
  let p = 0, s = 0;
  let starP = -1, starS = 0; // last "*" seen and how much of str it has consumed
  while (s < str.length) {
    if (p < pat.length && (pat[p] === "?" || pat[p] === str[s])) {
      p++; s++;
    } else if (p < pat.length && pat[p] === "*") {
      starP = p++; starS = s;
    } else if (starP !== -1) {
      p = starP + 1; s = ++starS;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat[p] === "*") p++;
  return p === pat.length;
}

function channelMatchesPrefix(principal, channelOrPattern, isPattern) {
  if (!principal || principal.isAdmin || !principal.keyPrefix) return true;
  const prefix = String(principal.keyPrefix);
  const val = String(channelOrPattern || "");
  if (!val) return false;
  if (isPattern && /[*?\[\]\\]/.test(val.slice(0, prefix.length))) return false;
  if (/[:_\-/]$/.test(prefix)) return val.startsWith(prefix);
  if (val === prefix) return true;
  if (!val.startsWith(prefix)) return false;
  return /[:_\-/]/.test(val.charAt(prefix.length));
}

function validateChannelName(ch) {
  const s = String(ch ?? "").trim();
  if (!s || s.length > MAX_CHANNEL_LEN || /[\r\n\0]/.test(s)) {
    throw Object.assign(new Error("Invalid Pub/Sub channel name (1-" + MAX_CHANNEL_LEN + " printable chars)"), { statusCode: 400, code: "INVALID_CHANNEL" });
  }
  return s;
}

function getOrInitSocketState(ws, scopeKey) {
  let st = socketSubs.get(ws);
  if (!st) {
    st = { scopeKey, channels: new Set(), patterns: new Set() };
    socketSubs.set(ws, st);
  }
  return st;
}

function totalSubCount(st) { return st ? (st.channels.size + st.patterns.size) : 0; }

function subscribeSocket(ws, ownerId, nodeId, principal, rawChannels) {
  const channels = (Array.isArray(rawChannels) ? rawChannels : [rawChannels]).map(validateChannelName);
  if (!channels.length) throw Object.assign(new Error("SUBSCRIBE requires at least 1 channel"), { statusCode: 400 });
  const scopeKey = makeScopeKey(ownerId, nodeId);
  const st = getOrInitSocketState(ws, scopeKey);
  const sc = getOrCreateScope(scopeKey);
  for (const ch of channels) {
    if (!channelMatchesPrefix(principal, ch, false)) {
      throw Object.assign(new Error("Channel '" + ch + "' violates token keyPrefix policy"), { statusCode: 403, code: "PUBSUB_PREFIX_FORBIDDEN" });
    }
  }
  for (const ch of channels) {
    if (!st.channels.has(ch)) {
      if (st.channels.size >= MAX_SUBS_PER_SOCKET) {
        throw Object.assign(new Error("Max " + MAX_SUBS_PER_SOCKET + " channel subscriptions per socket exceeded"), { statusCode: 429, code: "PUBSUB_LIMIT_EXCEEDED" });
      }
      st.channels.add(ch);
      if (!sc.channels.has(ch)) sc.channels.set(ch, new Set());
      sc.channels.get(ch).add(ws);
    }
  }
  return { channels, count: totalSubCount(st) };
}

function unsubscribeSocket(ws, rawChannels) {
  const st = socketSubs.get(ws);
  if (!st) return { channels: [], count: 0 };
  const sc = scopes.get(st.scopeKey);
  const targets = (Array.isArray(rawChannels) && rawChannels.length) ? rawChannels.map((c) => String(c ?? "")) : Array.from(st.channels);
  for (const ch of targets) {
    if (st.channels.delete(ch) && sc && sc.channels.has(ch)) {
      const set = sc.channels.get(ch);
      set.delete(ws);
      if (!set.size) sc.channels.delete(ch);
    }
  }
  pruneScopeIfEmpty(st.scopeKey);
  return { channels: targets, count: totalSubCount(st) };
}

function psubscribeSocket(ws, ownerId, nodeId, principal, rawPatterns) {
  const patterns = (Array.isArray(rawPatterns) ? rawPatterns : [rawPatterns]).map(validateChannelName);
  if (!patterns.length) throw Object.assign(new Error("PSUBSCRIBE requires at least 1 pattern"), { statusCode: 400 });
  const scopeKey = makeScopeKey(ownerId, nodeId);
  const st = getOrInitSocketState(ws, scopeKey);
  const sc = getOrCreateScope(scopeKey);
  for (const pat of patterns) {
    if (!channelMatchesPrefix(principal, pat, true)) {
      throw Object.assign(new Error("Pattern '" + pat + "' violates token keyPrefix policy"), { statusCode: 403, code: "PUBSUB_PREFIX_FORBIDDEN" });
    }
  }
  for (const pat of patterns) {
    if (!st.patterns.has(pat)) {
      if (st.patterns.size >= MAX_PATTERNS_PER_SOCKET) {
        throw Object.assign(new Error("Max " + MAX_PATTERNS_PER_SOCKET + " pattern subscriptions per socket exceeded"), { statusCode: 429, code: "PUBSUB_LIMIT_EXCEEDED" });
      }
      st.patterns.add(pat);
      if (!sc.patterns.has(pat)) sc.patterns.set(pat, new Set());
      sc.patterns.get(pat).add(ws);
    }
  }
  return { patterns, count: totalSubCount(st) };
}

function punsubscribeSocket(ws, rawPatterns) {
  const st = socketSubs.get(ws);
  if (!st) return { patterns: [], count: 0 };
  const sc = scopes.get(st.scopeKey);
  const targets = (Array.isArray(rawPatterns) && rawPatterns.length) ? rawPatterns.map((p) => String(p ?? "")) : Array.from(st.patterns);
  for (const pat of targets) {
    if (st.patterns.delete(pat) && sc && sc.patterns.has(pat)) {
      const set = sc.patterns.get(pat);
      set.delete(ws);
      if (!set.size) sc.patterns.delete(pat);
    }
  }
  pruneScopeIfEmpty(st.scopeKey);
  return { patterns: targets, count: totalSubCount(st) };
}

function cleanupSocketSubscriptions(ws) {
  const st = socketSubs.get(ws);
  if (!st) return;
  const sc = scopes.get(st.scopeKey);
  if (sc) {
    for (const ch of st.channels) { const set = sc.channels.get(ch); if (set) { set.delete(ws); if (!set.size) sc.channels.delete(ch); } }
    for (const pat of st.patterns) { const set = sc.patterns.get(pat); if (set) { set.delete(ws); if (!set.size) sc.patterns.delete(pat); } }
    pruneScopeIfEmpty(st.scopeKey);
  }
  socketSubs.delete(ws);
}

function repointNodeSubscriptions(sourceNodeId, targetNodeId, ownerId) {
  if (!sourceNodeId || !targetNodeId || sourceNodeId === targetNodeId) return 0;
  const srcKey = makeScopeKey(ownerId, sourceNodeId);
  const dstKey = makeScopeKey(ownerId, targetNodeId);
  const srcSc = scopes.get(srcKey);
  if (!srcSc) return 0;
  const dstSc = getOrCreateScope(dstKey);
  const moved = new Set();
  for (const [ch, set] of srcSc.channels.entries()) {
    if (!dstSc.channels.has(ch)) dstSc.channels.set(ch, new Set());
    const dSet = dstSc.channels.get(ch);
    for (const ws of set) { dSet.add(ws); moved.add(ws); }
  }
  for (const [pat, set] of srcSc.patterns.entries()) {
    if (!dstSc.patterns.has(pat)) dstSc.patterns.set(pat, new Set());
    const dSet = dstSc.patterns.get(pat);
    for (const ws of set) { dSet.add(ws); moved.add(ws); }
  }
  for (const ws of moved) { const st = socketSubs.get(ws); if (st) st.scopeKey = dstKey; }
  scopes.delete(srcKey);
  return moved.size;
}

function publishToScope(ownerId, nodeId, principal, rawChannel, rawMessage) {
  if (principal && !principal.isAdmin && principal.role === "readonly") {
    throw Object.assign(new Error("PUBLISH is forbidden for readonly tokens"), { statusCode: 403, code: "PUBSUB_READONLY_FORBIDDEN" });
  }
  const channel = validateChannelName(rawChannel);
  if (!channelMatchesPrefix(principal, channel, false)) {
    throw Object.assign(new Error("Channel '" + channel + "' violates token keyPrefix policy"), { statusCode: 403, code: "PUBSUB_PREFIX_FORBIDDEN" });
  }
  const message = String(rawMessage ?? "");
  if (Buffer.byteLength(message, "utf8") > MAX_PUBSUB_MSG_BYTES) {
    throw Object.assign(new Error("PUBLISH payload exceeds max " + Math.round(MAX_PUBSUB_MSG_BYTES / 1024) + " KB"), { statusCode: 413, code: "PUBSUB_PAYLOAD_TOO_LARGE" });
  }
  const sc = scopes.get(makeScopeKey(ownerId, nodeId));
  if (!sc) return 0;
  const ts = new Date().toISOString();
  let delivered = 0;

  const chSet = sc.channels.get(channel);
  if (chSet && chSet.size) {
    const frame = JSON.stringify({ type: "pubsub_message", channel, message, ts });
    const bytes = Buffer.byteLength(frame, "utf8");
    for (const ws of Array.from(chSet)) {
      if (!ws || ws.readyState !== 1) { cleanupSocketSubscriptions(ws); continue; }
      if ((ws.bufferedAmount || 0) > 8 * 1024 * 1024) { try { ws.close(4413, "Slow consumer"); } catch {} continue; }
      try { ws.send(frame); if (ws.tokenMeta) ws.tokenMeta.bytesOut = (ws.tokenMeta.bytesOut || 0) + bytes; delivered++; } catch {}
    }
  }
  for (const [pat, pSet] of Array.from(sc.patterns.entries())) {
    if (!pSet || !pSet.size || !matchRedisGlob(pat, channel)) continue;
    const frame = JSON.stringify({ type: "pubsub_pmessage", pattern: pat, channel, message, ts });
    const bytes = Buffer.byteLength(frame, "utf8");
    for (const ws of Array.from(pSet)) {
      if (!ws || ws.readyState !== 1) { cleanupSocketSubscriptions(ws); continue; }
      if ((ws.bufferedAmount || 0) > 8 * 1024 * 1024) { try { ws.close(4413, "Slow consumer"); } catch {} continue; }
      try { ws.send(frame); if (ws.tokenMeta) ws.tokenMeta.bytesOut = (ws.tokenMeta.bytesOut || 0) + bytes; delivered++; } catch {}
    }
  }
  return delivered;
}

function handlePubSubInfoCommand(ownerId, nodeId, principal, args) {
  const sub = String((args && args[0]) || "").toUpperCase();
  const sc = scopes.get(makeScopeKey(ownerId, nodeId));
  if (sub === "CHANNELS") {
    const pat = args && args[1] ? String(args[1]) : "*";
    if (!sc) return [];
    const out = [];
    for (const [ch, set] of sc.channels.entries()) {
      if (set.size > 0 && matchRedisGlob(pat, ch) && channelMatchesPrefix(principal, ch, false)) out.push(ch);
    }
    return out;
  }
  if (sub === "NUMSUB") {
    const out = [];
    for (const rawCh of (args || []).slice(1)) {
      const ch = String(rawCh || "");
      const cnt = (sc && sc.channels.has(ch) && channelMatchesPrefix(principal, ch, false)) ? sc.channels.get(ch).size : 0;
      out.push(ch, cnt);
    }
    return out;
  }
  if (sub === "NUMPAT") return sc ? sc.patterns.size : 0;
  throw Object.assign(new Error("Unsupported PUBSUB subcommand (supported: CHANNELS, NUMSUB, NUMPAT)"), { statusCode: 400 });
}

function getPubSubStats(ownerId, nodeId) {
  const sc = scopes.get(makeScopeKey(ownerId, nodeId));
  if (!sc) return { channels: 0, patterns: 0, totalSubscriptions: 0 };
  let total = 0;
  for (const s of sc.channels.values()) total += s.size;
  for (const s of sc.patterns.values()) total += s.size;
  return { channels: sc.channels.size, patterns: sc.patterns.size, totalSubscriptions: total };
}

function resetPubSubForTest() {
  scopes.clear();
}

module.exports = {
  MAX_SUBS_PER_SOCKET, MAX_PATTERNS_PER_SOCKET, MAX_PUBSUB_MSG_BYTES,
  matchRedisGlob, channelMatchesPrefix, subscribeSocket, unsubscribeSocket,
  psubscribeSocket, punsubscribeSocket, cleanupSocketSubscriptions,
  repointNodeSubscriptions, publishToScope, handlePubSubInfoCommand,
  getPubSubStats, resetPubSubForTest
};


