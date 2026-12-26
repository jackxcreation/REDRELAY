"use strict";
/** Minimal RESP2 client — no external dependency needed for the lab. */
const net = require("net");

class RespClient {
  constructor(url) {
    const u = new URL(url || "redis://127.0.0.1:6379");
    this.host = u.hostname || "127.0.0.1";
    this.port = Number(u.port || 6379);
    this.password = u.password ? decodeURIComponent(u.password) : null;
    this.db = u.pathname && u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0;
    this.buffer = Buffer.alloc(0);
    this.waiters = [];
    this.socket = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection(this.port, this.host);
      this.socket.once("error", reject);
      this.socket.on("data", (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this._drain();
      });
      this.socket.once("connect", async () => {
        try {
          if (this.password) await this.call(["AUTH", this.password]);
          if (this.db) await this.call(["SELECT", String(this.db)]);
          resolve();
        } catch (e) { reject(e); }
      });
    });
  }

  _drain() {
    while (this.waiters.length) {
      const parsed = parseReply(this.buffer, 0);
      if (!parsed) return;
      this.buffer = this.buffer.slice(parsed.next);
      const waiter = this.waiters.shift();
      if (parsed.value instanceof Error) waiter.reject(parsed.value);
      else waiter.resolve(parsed.value);
    }
  }

  call(args) {
    const parts = ["*" + args.length + "\r\n"];
    for (const a of args) {
      const s = String(a);
      parts.push("$" + Buffer.byteLength(s) + "\r\n" + s + "\r\n");
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.socket.write(parts.join(""));
    });
  }

  close() { if (this.socket) this.socket.destroy(); }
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
    if (len === -1) return { value: null, next: after };
    if (buf.length < after + len + 2) return null;
    return { value: buf.toString("utf8", after, after + len), next: after + len + 2 };
  }
  if (type === "*") {
    const count = Number(line);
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

module.exports = { RespClient };
