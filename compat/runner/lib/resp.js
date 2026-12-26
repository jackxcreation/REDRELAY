"use strict";
/** Minimal RESP2 client — no external dependency needed for the lab. */
const net = require("net");

const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_CALL_TIMEOUT_MS = 5000;

class RespClient {
  constructor(url, opts = {}) {
    const u = new URL(url || "redis://127.0.0.1:6379");
    this.host = u.hostname || "127.0.0.1";
    this.port = Number(u.port || 6379);
    this.password = u.password ? decodeURIComponent(u.password) : null;
    this.db = u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0;
    this.connectTimeoutMs = Number(opts.connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS);
    this.callTimeoutMs = Number(opts.callTimeoutMs || DEFAULT_CALL_TIMEOUT_MS);
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.socket = null;
    this.closed = false;
  }

  _failAll(err) {
    this.closed = true;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      if (w.timer) { clearTimeout(w.timer); w.timer = null; }
      try { w.reject(err); } catch {}
    }
  }

  connect(timeoutMs = this.connectTimeoutMs) {
    if (this.closed) return Promise.reject(new Error("RESP client is closed"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) {
          this._failAll(err);
          if (this.socket) { try { this.socket.destroy(); } catch {} }
          reject(err);
        } else {
          resolve();
        }
      };

      const ms = Math.max(100, Number(timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS));
      const timer = setTimeout(() => {
        done(Object.assign(new Error(`RESP connect timed out after ${ms}ms (${this.host}:${this.port})`), { code: "ETIMEDOUT" }));
      }, ms);
      if (timer.unref) timer.unref();

      const sock = net.createConnection(this.port, this.host);
      this.socket = sock;

      sock.on("error", (err) => {
        if (!settled) done(err);
        else this._failAll(err);
      });
      sock.on("close", () => {
        const err = new Error(`RESP socket closed (${this.host}:${this.port})`);
        if (!settled) done(err);
        else this._failAll(err);
      });
      sock.on("end", () => {
        this._failAll(new Error(`RESP socket ended by peer (${this.host}:${this.port})`));
      });
      sock.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this._drain();
      });
      sock.once("connect", async () => {
        try {
          if (this.password) await this.call(["AUTH", this.password], ms);
          if (this.db) await this.call(["SELECT", String(this.db)], ms);
          done(null);
        } catch (e) {
          done(e);
        }
      });
    });
  }

  _drain() {
    while (this.waiters.length) {
      const parsed = parseReply(this.buffer, 0);
      if (!parsed) return;
      this.buffer = this.buffer.slice(parsed.next);
      const waiter = this.waiters.shift();
      if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
      if (parsed.value instanceof Error) waiter.reject(parsed.value);
      else waiter.resolve(parsed.value);
    }
  }

  call(args, timeoutMs = this.callTimeoutMs) {
    if (this.closed || !this.socket || this.socket.destroyed) {
      return Promise.reject(new Error(`RESP client is not connected (${this.host}:${this.port})`));
    }
    const parts = ["*" + args.length + "\r\n"];
    for (const a of args) {
      const s = String(a);
      parts.push("$" + Buffer.byteLength(s) + "\r\n" + s + "\r\n");
    }
    const ms = Math.max(100, Number(timeoutMs || DEFAULT_CALL_TIMEOUT_MS));
    const cmdLabel = String((args && args[0]) || "UNKNOWN").toUpperCase();
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        waiter.timer = null;
        const err = Object.assign(
          new Error(`RESP command '${cmdLabel}' timed out after ${ms}ms (${this.host}:${this.port})`),
          { code: "ETIMEDOUT" }
        );
        // A timed-out pipelined command leaves the TCP stream desynced; fail all waiters and destroy socket.
        this._failAll(err);
        if (this.socket) { try { this.socket.destroy(); } catch {} }
      }, ms);
      if (waiter.timer.unref) waiter.timer.unref();
      this.waiters.push(waiter);
      try {
        this.socket.write(parts.join(""));
      } catch (err) {
        if (waiter.timer) { clearTimeout(waiter.timer); waiter.timer = null; }
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(err);
      }
    });
  }

  close() {
    this._failAll(new Error("RESP client closed"));
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

function parseReply(buf, offset) {
  if (offset >= buf.length) return null;
  const type = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;
  const line = buf.toString("utf8", offset + 1, lineEnd);
  const after = lineEnd + 2;
  if (type === "+") return { value: line, next: after };
  if (type === "-") return { value: new Error(line), next: after };
  if (type === ":") return { value: Number(line), next: after };
  if (type === "$") {
    const len = Number(line);
    if (!Number.isInteger(len) || len < -1) return { value: new Error("RESP invalid bulk length: " + line), next: after };
    if (len === -1) return { value: null, next: after };
    if (buf.length < after + len + 2) return null;
    return { value: buf.toString("utf8", after, after + len), next: after + len + 2 };
  }
  if (type === "*") {
    const count = Number(line);
    if (!Number.isInteger(count) || count < -1) return { value: new Error("RESP invalid array length: " + line), next: after };
    if (count === -1) return { value: null, next: after };
    const items = [];
    let pos = after;
    for (let i = 0; i < count; i++) {
      const item = parseReply(buf, pos);
      if (!item) return null;
      items.push(item.value);
      pos = item.next;
    }
    return { value: items, next: pos };
  }
  return { value: new Error("RESP parse error: " + type), next: after };
}

module.exports = { RespClient, parseReply };
