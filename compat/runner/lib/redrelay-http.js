"use strict";
/**
 * RedRelay gateway client for the lab: plain HTTP JSON, same wire shape the
 * Edge SDK uses (POST /db/<db> or /v1/<nodeId>/db/<db>, Bearer token,
 * body = command array, reply = { ok, result | error }).
 *
 * Config via env:
 *   REDRELAY_URI   redrelay://<token>@<host>/<db>?node=<id>&app=<name>
 *   or REDRELAY_URL + REDRELAY_TOKEN (+ optional REDRELAY_DB, REDRELAY_NODE_ID)
 */

function parseUri(uri) {
  const u = new URL(uri.replace(/^redrelays?:\/\//i, "https://"));
  return {
    baseUrl: "https://" + u.host,
    token: decodeURIComponent(u.username || ""),
    db: u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    nodeId: u.searchParams.get("node") || null,
  };
}

class RedRelayHttp {
  constructor(env) {
    env = env || process.env;
    let cfg = {};
    if (env.REDRELAY_URI) cfg = parseUri(env.REDRELAY_URI);
    this.baseUrl = (env.REDRELAY_URL || cfg.baseUrl || "").replace(/\/+$/, "");
    this.token = env.REDRELAY_TOKEN || cfg.token || "";
    this.db = env.REDRELAY_DB !== undefined ? Number(env.REDRELAY_DB)
      : (cfg.db !== undefined ? cfg.db : 0);
    this.nodeId = env.REDRELAY_NODE_ID || cfg.nodeId || null;
    this.timeoutMs = Math.max(500, Math.min(30000, Number(env.REDRELAY_TIMEOUT_MS || 8000)));
    if (!this.baseUrl || !this.token) {
      throw new Error("Set REDRELAY_URI, or REDRELAY_URL + REDRELAY_TOKEN");
    }
  }

  async call(args) {
    const path = this.nodeId
      ? "/v1/" + encodeURIComponent(this.nodeId) + "/db/" + this.db
      : "/db/" + this.db;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    if (timer.unref) timer.unref();
    try {
      const res = await fetch(this.baseUrl + path, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + this.token,
          "Content-Type": "application/json",
          "X-App-Name": "compat-lab",
        },
        body: JSON.stringify(args.map(String)),
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
      if (!res.ok || !data.ok) throw new Error(data.error || ("RedRelay HTTP " + res.status));
      return data.result;
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error(`RedRelay HTTP timeout after ${this.timeoutMs}ms on ${String((args && args[0]) || "CMD")}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  close() {}
}

module.exports = { RedRelayHttp };
