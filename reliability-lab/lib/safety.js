"use strict";

const crypto = require("crypto");

const PROD_HOST_PATTERNS = [
  /(^|\.)redrelay\.onrender\.com$/i,
  /\.onrender\.com$/i,
  /\.mongodb\.net$/i
];

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "redis", "mongo", "hub"]);

function isLocalHost(hostname) {
  return LOCAL_HOSTS.has(String(hostname || "").toLowerCase().replace(/^\[|\]$/g, ""));
}

function assertSafeTargetUrl(rawUrl, opts = {}) {
  if (!rawUrl) return { safe: true, local: true, host: null };
  const normalized = String(rawUrl).replace(/^redrelays?:\/\//i, "https://");
  let u;
  try { u = new URL(normalized); }
  catch { throw new Error("Invalid target URL format"); }

  const host = u.hostname.toLowerCase();
  const local = isLocalHost(host);
  const looksProd = PROD_HOST_PATTERNS.some((re) => re.test(host));

  if (opts.chaos && !local) {
    throw new Error("SAFETY BLOCK: Chaos tests can ONLY target isolated local/ephemeral hosts, never '" + host + "'");
  }
  if (looksProd && process.env.LAB_ALLOW_REMOTE_TARGET !== "1") {
    throw new Error("SAFETY BLOCK: Refusing to target production-looking host '" + host + "'. Set LAB_ALLOW_REMOTE_TARGET=1 only for non-destructive read/compat sandboxes.");
  }
  return { safe: true, local, host };
}

function redactString(str) {
  return String(str || "")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <REDACTED>")
    .replace(/\b(jrt_|rrs_|rrk_|rrc_|rrt_|ghp_|github_pat_)[A-Za-z0-9._-]+/g, "$1<REDACTED>")
    .replace(/\b(redrelays?|mongodb(?:\+srv)?|rediss?|https?):\/\/([^/\s@]+)@/gi, "$1://<REDACTED>@")
    .replace(/(password|secret|token|apiKey|authorization)\s*[:=]\s*["']?[^\s"',}]+/gi, "$1=<REDACTED>");
}

function redactDeep(val, depth = 0) {
  if (depth > 12 || val === null || val === undefined) return val;
  if (typeof val === "string") return redactString(val);
  if (Array.isArray(val)) return val.map((x) => redactDeep(x, depth + 1));
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/^(token|secret|password|authorization|pollSecret|nodeSecret|apiKey|labSecret)$/i.test(k)) {
        out[k] = "<REDACTED>";
      } else {
        out[k] = redactDeep(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function safeEqualSecret(a, b) {
  const sa = Buffer.from(String(a || ""), "utf8");
  const sb = Buffer.from(String(b || ""), "utf8");
  if (!sa.length || sa.length !== sb.length) return false;
  return crypto.timingSafeEqual(sa, sb);
}

function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 1337;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class ProcessReaper {
  constructor() {
    this.children = new Set();
    this.cleanups = new Set();
    this._wired = false;
  }
  wireSignals() {
    if (this._wired) return;
    this._wired = true;
    const reap = () => { this.reapAllSync(); };
    process.once("SIGINT", () => { reap(); process.exit(130); });
    process.once("SIGTERM", () => { reap(); process.exit(143); });
    process.once("exit", reap);
  }
  trackChild(child) {
    this.wireSignals();
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));
    return child;
  }
  trackCleanup(fn) {
    this.cleanups.add(fn);
    return () => this.cleanups.delete(fn);
  }
  reapAllSync() {
    for (const c of Array.from(this.children)) {
      try { c.kill("SIGKILL"); } catch {}
      this.children.delete(c);
    }
    for (const fn of Array.from(this.cleanups)) {
      try { fn(); } catch {}
      this.cleanups.delete(fn);
    }
  }
}

const reaper = new ProcessReaper();

module.exports = {
  isLocalHost, assertSafeTargetUrl, redactString, redactDeep, safeEqualSecret, mulberry32, reaper
};
