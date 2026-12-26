"use strict";

const fs = require("fs");
const os = require("os");
const net = require("net");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { REPO_ROOT, probeBin } = require("./env");
const { reaper } = require("./safety");
let WebSocketServer;
try {
  ({ WebSocketServer } = require("ws"));
} catch {
  ({ WebSocketServer } = require(path.join(REPO_ROOT, "central-hub", "node_modules", "ws")));
}
const { RespClient } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

class EphemeralRedis {
  constructor(opts = {}) {
    this.port = opts.port || 0;
    this.appendOnly = Boolean(opts.appendOnly);
    this.maxMemoryMb = Math.max(16, Math.min(256, Number(process.env.LAB_MAX_REDIS_MB || opts.maxMemoryMb || 64)));
    this.dir = null;
    this.proc = null;
    this._untrackCleanup = null;
    this._exitInfo = null;
    this._logBuf = "";
  }

  _appendLog(chunk) {
    this._logBuf += chunk.toString("utf8");
    if (this._logBuf.length > 8192) this._logBuf = this._logBuf.slice(-8192);
  }

  static isAvailable() {
    return probeBin("redis-server", ["--version"]).available;
  }

  async start() {
    if (!EphemeralRedis.isAvailable()) {
      throw Object.assign(new Error("redis-server binary is not installed on PATH"), { code: "REDIS_UNAVAILABLE" });
    }
    if (!this.port) this.port = await getFreePort();
    if (!this.dir) {
      this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-lab-redis-"));
      this._untrackCleanup = reaper.trackCleanup(() => {
        try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
      });
    }
    this._exitInfo = null;
    this._logBuf = "";
    const args = [
      "--bind", "127.0.0.1",
      "--port", String(this.port),
      "--dir", this.dir,
      "--save", "",
      "--appendonly", this.appendOnly ? "yes" : "no",
      "--appendfsync", "always",
      "--maxmemory", this.maxMemoryMb + "mb",
      "--maxmemory-policy", "noeviction",
      "--databases", "16",
      "--loglevel", "warning"
    ];
    const child = reaper.trackChild(spawn("redis-server", args, { stdio: ["ignore", "pipe", "pipe"] }));
    this.proc = child;
    if (child.stdout) child.stdout.on("data", (d) => this._appendLog(d));
    if (child.stderr) child.stderr.on("data", (d) => this._appendLog(d));
    child.once("error", (err) => {
      this._exitInfo = { error: err.message };
    });
    child.once("exit", (code, signal) => {
      if (!this._exitInfo) this._exitInfo = { code, signal };
    });
    try {
      await this.waitForPing(10000);
    } catch (err) {
      await this.stopAndClean();
      throw err;
    }
    return { host: "127.0.0.1", port: this.port, url: "redis://127.0.0.1:" + this.port };
  }

  async waitForPing(timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < deadline) {
      if (this._exitInfo) {
        const detail = this._logBuf.trim() || "(no output)";
        const reason = this._exitInfo.error
          ? `spawn error: ${this._exitInfo.error}`
          : `exit code=${this._exitInfo.code} signal=${this._exitInfo.signal}`;
        throw new Error(`Ephemeral redis-server exited early (${reason}) on port ${this.port}: ${detail}`);
      }
      const c = new RespClient("redis://127.0.0.1:" + this.port, { connectTimeoutMs: 1200, callTimeoutMs: 1200 });
      try {
        await c.connect(1200);
        const r = await c.call(["PING"], 1200);
        if (r === "PONG") return true;
      } catch (err) {
        lastErr = err;
      } finally {
        c.close();
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const detail = this._logBuf.trim();
    throw new Error(
      `Ephemeral redis-server failed to respond to PING on port ${this.port} within ${timeoutMs}ms`
      + (lastErr ? ` (lastErr=${lastErr.message})` : "")
      + (detail ? `: ${detail}` : "")
    );
  }

  async killHard() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    await new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(done, 1500);
      if (t.unref) t.unref();
      p.once("exit", done);
      try { p.kill("SIGKILL"); } catch { done(); }
    });
  }

  async stopAndClean() {
    await this.killHard();
    if (this._untrackCleanup) { this._untrackCleanup(); this._untrackCleanup = null; }
    if (this.dir) {
      try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {}
      this.dir = null;
    }
  }
}

/**
 * Isolated in-process RedRelay Gateway Harness (HTTP + WS) matching the exact
 * wire contract of central-hub/src/server.js & central-hub/src/relay.js.
 * Supports either an in-memory command engine OR forwarding to a live RespClient.
 */
class LocalGatewayHarness {
  constructor(opts = {}) {
    this.token = opts.token || "jrt_lab_local_token_1234567890abcdef";
    this.respClient = opts.respClient || null;
    this.delayMs = 0;
    this.rejectHandshakeStatus = 0;
    this.retryAfterHeader = null;
    this.store = new Map();
    this.hashes = new Map();
    this.sockets = new Set();
    this.cmdLog = [];
    this.server = null;
    this.wss = null;
    this.port = 0;
  }

  async execLocal(cmdArr) {
    this.cmdLog.push(cmdArr.slice());
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.respClient) return this.respClient.call(cmdArr);
    const cu = String(cmdArr[0] || "").toUpperCase();
    if (cu === "EVAL" || cu === "FLUSHALL") {
      throw Object.assign(new Error("Command '" + cu + "' is blocked on gateway for multi-tenant & stability safety"), { statusCode: 400 });
    }
    if (cu === "PING") return cmdArr[1] !== undefined ? String(cmdArr[1]) : "PONG";
    if (cu === "SET") { this.store.set(String(cmdArr[1]), String(cmdArr[2])); return "OK"; }
    if (cu === "GET") return this.store.has(String(cmdArr[1])) ? this.store.get(String(cmdArr[1])) : null;
    if (cu === "DEL") {
      let n = 0;
      for (const k of cmdArr.slice(1)) { if (this.store.delete(String(k)) || this.hashes.delete(String(k))) n++; }
      return n;
    }
    if (cu === "INCR") {
      const k = String(cmdArr[1]);
      const next = (Number(this.store.get(k) || 0) || 0) + 1;
      this.store.set(k, String(next));
      return next;
    }
    if (cu === "HSET") {
      const k = String(cmdArr[1]);
      if (!this.hashes.has(k)) this.hashes.set(k, {});
      const h = this.hashes.get(k);
      let added = 0;
      for (let i = 2; i < cmdArr.length; i += 2) {
        if (!(String(cmdArr[i]) in h)) added++;
        h[String(cmdArr[i])] = String(cmdArr[i + 1] ?? "");
      }
      return added;
    }
    if (cu === "HGETALL") {
      const h = this.hashes.get(String(cmdArr[1])) || {};
      const flat = [];
      for (const [k, v] of Object.entries(h)) flat.push(k, v);
      return flat;
    }
    throw Object.assign(new Error("ERR unsupported in local stub: " + cu), { statusCode: 400 });
  }

  async start() {
    this.wss = new WebSocketServer({ noServer: true });
    this.server = http.createServer(async (req, res) => {
      const auth = String(req.headers.authorization || "");
      if (auth !== "Bearer " + this.token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      }
      if (req.url === "/api/v1/ws-ticket" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, ticket: "rrt_lab_ticket", expiresInSec: 30 }));
      }
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "[]"); }
      catch { res.writeHead(400, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ ok: false, error: "Invalid JSON" })); }

      try {
        if (/\/pipeline$/.test(req.url)) {
          const results = [];
          for (const c of body) results.push(await this.execLocal(c));
          res.writeHead(200, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ ok: true, results, succeeded: results.length, failed: 0, ms: 0.5 }));
        }
        const result = await this.execLocal(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, result, ms: 0.5 }));
      } catch (err) {
        res.writeHead(err.statusCode || 400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });

    this.server.on("upgrade", (req, socket, head) => {
      if (this.rejectHandshakeStatus) {
        const hdrs = ["HTTP/1.1 " + this.rejectHandshakeStatus + " Rejected"];
        if (this.retryAfterHeader) hdrs.push("Retry-After: " + this.retryAfterHeader);
        socket.write(hdrs.join("\r\n") + "\r\n\r\n");
        socket.destroy();
        return;
      }
      const auth = String(req.headers.authorization || "");
      const u = new URL(req.url, "http://127.0.0.1");
      if (auth !== "Bearer " + this.token && u.searchParams.get("ticket") !== "rrt_lab_ticket") {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.add(ws);
        ws.on("close", () => this.sockets.delete(ws));
        ws.on("message", async (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString("utf8")); } catch { return; }
          if (msg.type === "ping") {
            if (ws.readyState === 1) ws.send(JSON.stringify({ id: msg.id, ok: true, type: "pong", serverTs: Date.now() }));
            return;
          }
          try {
            if (Array.isArray(msg.pipeline)) {
              const results = [];
              for (const c of msg.pipeline) results.push(await this.execLocal(c));
              if (ws.readyState === 1) ws.send(JSON.stringify({ id: msg.id, ok: true, results, succeeded: results.length, failed: 0, ms: 0.4 }));
            } else if (Array.isArray(msg.cmd)) {
              const result = await this.execLocal(msg.cmd);
              if (ws.readyState === 1) ws.send(JSON.stringify({ id: msg.id, ok: true, result, ms: 0.4 }));
            }
          } catch (err) {
            if (ws.readyState === 1) ws.send(JSON.stringify({ id: msg.id, ok: false, code: err.statusCode || 400, error: err.message }));
          }
        });
      });
    });

    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    return { url: "http://127.0.0.1:" + this.port, token: this.token, port: this.port };
  }

  dropAllClients(code = 1006, reason = "Simulated drop") {
    for (const ws of Array.from(this.sockets)) {
      try {
        if (code === 1006) ws.terminate();
        else ws.close(code, reason);
      } catch {}
    }
  }

  async stop() {
    this.dropAllClients(1000, "Harness stop");
    if (this.wss) { try { this.wss.close(); } catch {} }
    if (this.server) {
      try { if (typeof this.server.closeAllConnections === "function") this.server.closeAllConnections(); } catch {}
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
        const t = setTimeout(finish, 2000);
        if (t.unref) t.unref();
        this.server.close(finish);
      });
    }
  }
}

module.exports = { getFreePort, EphemeralRedis, LocalGatewayHarness };
