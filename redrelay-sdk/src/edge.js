"use strict";

const { DEFAULT_CENTRAL_HUB_URL, parseRedRelayUri } = require("./uri");

// Same semantics as hgetallToObject in ioredis-adapter.js: flat wire arrays
// become objects, objects/null pass through unchanged, [] becomes {}.
function hgetallToObject(result) {
  if (!Array.isArray(result)) return result;
  const obj = {};
  for (let i = 0; i < result.length; i += 2) {
    obj[String(result[i])] = i + 1 < result.length ? result[i + 1] : "";
  }
  return obj;
}

class RedRelayEdgeClient {
  constructor(opts) {
    let rawOpts = {}, parsedUri = {};
    if (typeof opts === "string") parsedUri = parseRedRelayUri(opts);
    else if (opts && typeof opts === "object") {
      rawOpts = opts;
      if (rawOpts.uri || (typeof rawOpts.url === "string" && /^redrelays?:\/\//i.test(rawOpts.url))) {
        parsedUri = parseRedRelayUri(rawOpts.uri || rawOpts.url, { allowInsecure: Boolean(rawOpts.allowInsecure) });
      }
    }
    if (!parsedUri.token && !rawOpts.token && typeof process !== "undefined" && process.env && process.env.REDRELAY_URI) {
      parsedUri = parseRedRelayUri(process.env.REDRELAY_URI, { allowInsecure: Boolean(rawOpts.allowInsecure) });
    }
    const o = Object.assign({}, parsedUri, rawOpts);
    if (!o.token) throw new Error("RedRelayEdgeClient: pass REDRELAY_URI ('redrelay://...') or { token }");
    const resolvedUrl = (parsedUri.url && (!rawOpts.url || /^redrelays?:\/\//i.test(rawOpts.url))) ? parsedUri.url : (rawOpts.url || DEFAULT_CENTRAL_HUB_URL);
    parseRedRelayUri(resolvedUrl, { allowInsecure: Boolean(o.allowInsecure) });
    this.baseUrl = String(resolvedUrl).replace(/\/+$/, "");
    this.token = String(o.token).trim();
    this.nodeId = o.nodeId ? String(o.nodeId).trim() : null;
    const rawDb = (o.db === undefined || o.db === null) ? 0 : o.db;
    const dbNum = (typeof rawDb === "boolean" || (typeof rawDb === "string" && rawDb.trim() === "")) ? NaN : Number(rawDb);
    if (!Number.isInteger(dbNum) || dbNum < 0 || dbNum > 31) {
      throw new RangeError("RedRelayEdgeClient: db must be an integer between 0 and 31");
    }
    this.db = dbNum;
    this.app = String(o.app || "edge").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "edge";
    this.consistency = o.consistency === "fast" ? "fast" : "strong";
    this.timeoutMs = Math.min(15000, Math.max(500, Number(o.timeoutMs || 4000)));
    this.fetchImpl = typeof o.fetch === "function" ? o.fetch : globalThis.fetch;
    if (typeof this.fetchImpl !== "function") throw new Error("RedRelayEdgeClient requires global fetch()");
  }
  _endpoint(suffix) {
    const pfx = this.nodeId ? ("/v1/" + encodeURIComponent(this.nodeId) + "/db/" + this.db) : ("/db/" + this.db);
    return this.baseUrl + pfx + (suffix || "");
  }
  async _fetchWithTimeout(url, init, timeoutMs, externalSignal) {
    const ms = Math.min(30000, Math.max(100, Number(timeoutMs || this.timeoutMs)));
    const hasAbort = typeof AbortController === "function";
    if (!hasAbort) return this.fetchImpl(url, Object.assign({}, init, { signal: externalSignal }));
    const ctrl = new AbortController();
    let timedOut = false;
    const onExtAbort = () => ctrl.abort(externalSignal && externalSignal.reason);
    if (externalSignal) {
      if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
      else externalSignal.addEventListener("abort", onExtAbort, { once: true });
    }
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, ms);
    if (timer.unref) timer.unref();
    try {
      return await this.fetchImpl(url, Object.assign({}, init, { signal: ctrl.signal }));
    } catch (err) {
      if (timedOut) {
        throw Object.assign(new Error("RedRelayEdgeClient request timed out after " + ms + "ms"), { statusCode: 504, code: "ETIMEDOUT" });
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal && typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onExtAbort);
      }
    }
  }
  async cmd(cmdArray, opts) {
    const o = opts || {};
    const ms = Math.min(30000, Math.max(100, Number(o.timeoutMs || this.timeoutMs)));
    const headers = { "Authorization": "Bearer " + this.token, "Content-Type": "application/json", "X-App-Name": this.app, "X-RedRelay-Consistency": o.consistency || this.consistency, "X-Timeout-Ms": String(ms) };
    if (o.idempotencyKey) headers["X-Idempotency-Key"] = String(o.idempotencyKey);
    const res = await this._fetchWithTimeout(this._endpoint(""), { method: "POST", headers, body: JSON.stringify(cmdArray) }, ms, o.signal);
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || ("RedRelay HTTP " + res.status)), { statusCode: res.status });
    return data.result;
  }
  async pipeline(commands, opts) {
    const o = opts || {};
    const ms = Math.min(30000, Math.max(100, Number(o.timeoutMs || this.timeoutMs)));
    const headers = { "Authorization": "Bearer " + this.token, "Content-Type": "application/json", "X-App-Name": this.app, "X-Redis-Atomic": o.atomic ? "true" : "false", "X-RedRelay-Consistency": o.consistency || this.consistency, "X-Timeout-Ms": String(ms) };
    if (o.idempotencyKey) headers["X-Idempotency-Key"] = String(o.idempotencyKey);
    const res = await this._fetchWithTimeout(this._endpoint("/pipeline"), { method: "POST", headers, body: JSON.stringify(commands) }, ms, o.signal);
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || ("RedRelay HTTP " + res.status)), { statusCode: res.status });
    return data.results;
  }
  multi(commands, opts) { return this.pipeline(commands, Object.assign({}, opts, { atomic: true })); }
  ping(opts) { return this.cmd(["PING"], opts); }
  get(key, opts) { return this.cmd(["GET", String(key)], opts); }
  set(key, val, exSec, opts) { if (exSec && typeof exSec === "object") { opts = exSec; exSec = undefined; } return this.cmd(exSec ? ["SET", String(key), String(val), "EX", String(exSec)] : ["SET", String(key), String(val)], opts); }
  _splitVariadicOpts(args) {
    if (args.length > 1) {
      const last = args[args.length - 1];
      if (last && typeof last === "object" && !Array.isArray(last)) {
        return { items: args.slice(0, -1), opts: last };
      }
    }
    return { items: args, opts: undefined };
  }
  del(...keys) { const { items, opts } = this._splitVariadicOpts(keys); return this.cmd(["DEL", ...items.map(String)], opts); }
  incr(key, opts) { return this.cmd(["INCR", String(key)], opts); }
  decr(key, opts) { return this.cmd(["DECR", String(key)], opts); }
  expire(key, sec, opts) { return this.cmd(["EXPIRE", String(key), String(sec)], opts); }
  ttl(key, opts) { return this.cmd(["TTL", String(key)], opts); }
  hget(key, field, opts) { return this.cmd(["HGET", String(key), String(field)], opts); }
  hset(key, field, val, opts) { return this.cmd(["HSET", String(key), String(field), String(val)], opts); }
  async hgetall(key, opts) { return hgetallToObject(await this.cmd(["HGETALL", String(key)], opts)); }
  publish(channel, message, opts) { return this.cmd(["PUBLISH", String(channel), String(message)], opts); }
}

module.exports = { RedRelayEdgeClient };
