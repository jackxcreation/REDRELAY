"use strict";

const { DEFAULT_CENTRAL_HUB_URL, parseRedRelayUri } = require("./uri");

class RedRelayEdgeClient {
  constructor(opts) {
    let rawOpts = {}, parsedUri = {};
    if (typeof opts === "string") parsedUri = parseRedRelayUri(opts);
    else if (opts && typeof opts === "object") {
      rawOpts = opts;
      if (rawOpts.uri || (typeof rawOpts.url === "string" && /^redrelays?:\/\//i.test(rawOpts.url))) {
        parsedUri = parseRedRelayUri(rawOpts.uri || rawOpts.url);
      }
    }
    if (!parsedUri.token && !rawOpts.token && typeof process !== "undefined" && process.env && process.env.REDRELAY_URI) {
      parsedUri = parseRedRelayUri(process.env.REDRELAY_URI);
    }
    const o = Object.assign({}, parsedUri, rawOpts);
    if (!o.token) throw new Error("RedRelayEdgeClient: pass REDRELAY_URI ('redrelay://...') or { token }");
    const resolvedUrl = (parsedUri.url && (!rawOpts.url || /^redrelays?:\/\//i.test(rawOpts.url))) ? parsedUri.url : (rawOpts.url || DEFAULT_CENTRAL_HUB_URL);
    parseRedRelayUri(resolvedUrl, { allowInsecure: Boolean(o.allowInsecure) });
    this.baseUrl = String(resolvedUrl).replace(/\/+$/, "");
    this.token = String(o.token).trim();
    this.nodeId = o.nodeId ? String(o.nodeId).trim() : null;
    this.db = Number(o.db || 0);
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
  async cmd(cmdArray, opts) {
    const o = opts || {};
    const headers = { "Authorization": "Bearer " + this.token, "Content-Type": "application/json", "X-App-Name": this.app, "X-RedRelay-Consistency": o.consistency || this.consistency, "X-Timeout-Ms": String(o.timeoutMs || this.timeoutMs) };
    if (o.idempotencyKey) headers["X-Idempotency-Key"] = String(o.idempotencyKey);
    const res = await this.fetchImpl(this._endpoint(""), { method: "POST", headers, body: JSON.stringify(cmdArray), signal: o.signal });
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || ("RedRelay HTTP " + res.status)), { statusCode: res.status });
    return data.result;
  }
  async pipeline(commands, opts) {
    const o = opts || {};
    const headers = { "Authorization": "Bearer " + this.token, "Content-Type": "application/json", "X-App-Name": this.app, "X-Redis-Atomic": o.atomic ? "true" : "false" };
    const res = await this.fetchImpl(this._endpoint("/pipeline"), { method: "POST", headers, body: JSON.stringify(commands), signal: o.signal });
    const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
    if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || ("RedRelay HTTP " + res.status)), { statusCode: res.status });
    return data.results;
  }
  multi(commands, opts) { return this.pipeline(commands, Object.assign({}, opts, { atomic: true })); }
  ping(opts) { return this.cmd(["PING"], opts); }
  get(key, opts) { return this.cmd(["GET", String(key)], opts); }
  set(key, val, exSec, opts) { return this.cmd(exSec ? ["SET", String(key), String(val), "EX", String(exSec)] : ["SET", String(key), String(val)], opts); }
  del(...keys) { return this.cmd(["DEL", ...keys.map(String)]); }
  incr(key, opts) { return this.cmd(["INCR", String(key)], opts); }
  decr(key, opts) { return this.cmd(["DECR", String(key)], opts); }
  expire(key, sec, opts) { return this.cmd(["EXPIRE", String(key), String(sec)], opts); }
  ttl(key, opts) { return this.cmd(["TTL", String(key)], opts); }
  hget(key, field, opts) { return this.cmd(["HGET", String(key), String(field)], opts); }
  hset(key, field, val, opts) { return this.cmd(["HSET", String(key), String(field), String(val)], opts); }
  hgetall(key, opts) { return this.cmd(["HGETALL", String(key)], opts); }
  publish(channel, message, opts) { return this.cmd(["PUBLISH", String(channel), String(message)], opts); }
}

module.exports = { RedRelayEdgeClient };
