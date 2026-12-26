"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const { RespClient, parseReply } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));
const { runCorpus } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "engine"));
const { runCompatibility } = require(path.join(REPO_ROOT, "reliability-lab", "modules", "compatibility"));
const { LocalGatewayHarness } = require(path.join(REPO_ROOT, "reliability-lab", "lib", "harness"));

function encodeResp(val) {
  if (val === null || val === undefined) return "$-1\r\n";
  if (val instanceof Error) return "-" + val.message + "\r\n";
  if (typeof val === "number") return ":" + Math.trunc(val) + "\r\n";
  if (Array.isArray(val)) return "*" + val.length + "\r\n" + val.map(encodeResp).join("");
  const s = String(val);
  return "$" + Buffer.byteLength(s) + "\r\n" + s + "\r\n";
}

function parseCommands(buf) {
  const cmds = [];
  let off = 0;
  while (off < buf.length) {
    if (buf[off] !== 0x2a) break; // '*'
    const le = buf.indexOf("\r\n", off);
    if (le === -1) break;
    const count = Number(buf.toString("utf8", off + 1, le));
    let pos = le + 2;
    const args = [];
    let complete = true;
    for (let i = 0; i < count; i++) {
      if (pos >= buf.length || buf[pos] !== 0x24) { complete = false; break; }
      const dle = buf.indexOf("\r\n", pos);
      if (dle === -1) { complete = false; break; }
      const len = Number(buf.toString("utf8", pos + 1, dle));
      const start = dle + 2;
      if (buf.length < start + len + 2) { complete = false; break; }
      args.push(buf.toString("utf8", start, start + len));
      pos = start + len + 2;
    }
    if (!complete) break;
    cmds.push(args);
    off = pos;
  }
  return { cmds, rest: buf.slice(off) };
}

function startMockRespServer(handler) {
  const received = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseCommands(buf);
      buf = parsed.rest;
      for (const cmd of parsed.cmds) {
        received.push(cmd);
        const reply = handler(cmd, sock);
        if (reply !== undefined) {
          sock.write(reply instanceof Buffer ? reply : encodeResp(reply));
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        url: "redis://127.0.0.1:" + port,
        received,
        close: () => new Promise((res) => {
          for (const s of sockets) { try { s.destroy(); } catch {} }
          server.close(() => res());
        })
      });
    });
  });
}

test("v114 RespClient: handles chunked replies across all RESP2 types", () => {
  const sample = Buffer.from("+OK\r\n-ERR boom\r\n:42\r\n$5\r\nhello\r\n$-1\r\n*2\r\n$1\r\na\r\n:7\r\n*-1\r\n");
  // Feed partial slices
  for (let i = 1; i < 4; i++) assert.equal(parseReply(sample.subarray(0, i), 0), null);
  let off = 0;
  const values = [];
  while (off < sample.length) {
    const r = parseReply(sample, off);
    assert.ok(r);
    values.push(r.value);
    off = r.next;
  }
  assert.equal(values[0], "OK");
  assert.ok(values[1] instanceof Error && values[1].message === "ERR boom");
  assert.equal(values[2], 42);
  assert.equal(values[3], "hello");
  assert.equal(values[4], null);
  assert.deepEqual(values[5], ["a", 7]);
  assert.equal(values[6], null);
});

test("v114 RespClient: rejects immediately on socket close and command timeout (no hang)", async () => {
  const mock = await startMockRespServer((cmd, sock) => {
    if (cmd[0] === "QUIT") { sock.destroy(); return undefined; }
    if (cmd[0] === "BLPOP") return undefined; // simulate blocking forever
    return "PONG";
  });
  try {
    // 1. Socket close rejects pending waiter
    const c1 = new RespClient(mock.url, { connectTimeoutMs: 1000, callTimeoutMs: 1500 });
    await c1.connect();
    await assert.rejects(() => c1.call(["QUIT"]), /closed|ended/i);
    c1.close();

    // 2. Blocking command rejects with ETIMEDOUT
    const c2 = new RespClient(mock.url, { connectTimeoutMs: 1000, callTimeoutMs: 150 });
    await c2.connect();
    await assert.rejects(
      () => c2.call(["BLPOP", "empty", "0"], 150),
      (err) => err && err.code === "ETIMEDOUT"
    );
    c2.close();
  } finally {
    await mock.close();
  }
});

test("v114 compat engine & compatibility.js: never send blocked commands (BLPOP/BRPOP/MULTI/QUIT) to real Redis", async () => {
  const dangerous = new Set(["BLPOP", "BRPOP", "MULTI", "WATCH", "QUIT", "FLUSHDB", "FLUSHALL", "SELECT"]);
  const mock = await startMockRespServer((cmd) => {
    const cu = cmd[0].toUpperCase();
    // SELECT is now explicitly used to isolate DB 0 (execRedis) vs DB 1 (execRelay)
    if (cu === "SELECT") return "OK";
    if (dangerous.has(cu)) {
      // If engine/compatibility ever sends these, hang forever to prove the bug is dead!
      return undefined;
    }
    if (cu === "PING") return cmd[1] !== undefined ? cmd[1] : "PONG";
    if (cu === "ECHO") return cmd[1] === undefined ? new Error("ERR wrong number of arguments for 'echo' command") : cmd[1];
    return "OK";
  });

  const prevRedisUrl = process.env.REDIS_URL;
  const prevUri = process.env.REDRELAY_URI;
  process.env.REDIS_URL = mock.url;
  delete process.env.REDRELAY_URI;

  try {
    const report = await runCompatibility({
      only: ["PING", "BLPOP", "BRPOP", "MULTI", "WATCH", "QUIT", "FLUSHDB", "FLUSHALL", "SELECT"]
    });
    const sentCmds = mock.received.map((c) => c[0].toUpperCase());
    for (const d of dangerous) {
      if (d === "SELECT") continue;
      assert.equal(sentCmds.includes(d), false, `Dangerous blocked command '${d}' must NEVER be sent to Redis`);
    }
    // Verify the SELECT commands were strictly setup calls: DB 0 and DB 1 (never user vector SELECT 1)
    const selectArgs = mock.received.filter((c) => c[0].toUpperCase() === "SELECT").map((c) => c[1]);
    assert.deepEqual(selectArgs.sort(), ["0", "1"]);
    assert.equal(report.status, "PASS");
    assert.equal(report.differential.summary.pass, 1);
    assert.equal(report.differential.summary.blocked, 8);
    assert.equal(report.differential.summary.fail, 0);
  } finally {
    if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = prevRedisUrl;
    if (prevUri === undefined) delete process.env.REDRELAY_URI;
    else process.env.REDRELAY_URI = prevUri;
    await mock.close();
  }
});

test("v114 compatibility.js: isolates execRedis (DB 0) and execRelay (DB 1) so INCR/DEL/SET NX match", async () => {
  const dbs = new Map([["0", new Map()], ["1", new Map()]]);
  const connDb = new WeakMap();
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    connDb.set(sock, "0");
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseCommands(buf);
      buf = parsed.rest;
      for (const cmd of parsed.cmds) {
        const cu = cmd[0].toUpperCase();
        const curDb = connDb.get(sock) || "0";
        if (!dbs.has(curDb)) dbs.set(curDb, new Map());
        const store = dbs.get(curDb);
        let reply;
        if (cu === "SELECT") { connDb.set(sock, String(cmd[1])); reply = "OK"; }
        else if (cu === "SET") {
          const hasNx = cmd.slice(3).some((a) => String(a).toUpperCase() === "NX");
          const hasXx = cmd.slice(3).some((a) => String(a).toUpperCase() === "XX");
          if (cmd.length < 3) reply = new Error("ERR wrong number of arguments for 'set' command");
          else if (hasNx && store.has(cmd[1])) reply = null;
          else if (hasXx && !store.has(cmd[1])) reply = null;
          else { store.set(cmd[1], cmd[2]); reply = "OK"; }
        } else if (cu === "GET") {
          reply = store.has(cmd[1]) ? store.get(cmd[1]) : null;
        } else if (cu === "DEL") {
          let n = 0;
          for (const k of cmd.slice(1)) { if (store.delete(k)) n++; }
          reply = n;
        } else if (cu === "INCR") {
          const raw = store.get(cmd[1]);
          if (raw !== undefined && !/^-?\d+$/.test(raw)) reply = new Error("ERR value is not an integer or out of range");
          else { const next = Number(raw || "0") + 1; store.set(cmd[1], String(next)); reply = next; }
        } else {
          reply = "OK";
        }
        sock.write(encodeResp(reply));
      }
    });
  });

  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const url = "redis://127.0.0.1:" + server.address().port;
  const prevRedisUrl = process.env.REDIS_URL;
  const prevUri = process.env.REDRELAY_URI;
  process.env.REDIS_URL = url;
  delete process.env.REDRELAY_URI;

  try {
    const report = await runCompatibility({ only: ["SET", "DEL", "INCR"] });
    assert.equal(report.status, "PASS", JSON.stringify(report.differential.results, null, 2));
    assert.equal(report.differential.summary.pass, 3);
    assert.equal(report.differential.summary.fail, 0);
  } finally {
    if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = prevRedisUrl;
    if (prevUri === undefined) delete process.env.REDRELAY_URI;
    else process.env.REDRELAY_URI = prevUri;
    for (const s of sockets) { try { s.destroy(); } catch {} }
    await new Promise((res) => server.close(() => res()));
  }
});

test("v114 LocalGatewayHarness.stop() closes cleanly even with active HTTP keep-alive socket", async () => {
  const gw = new LocalGatewayHarness();
  const info = await gw.start();
  await fetch(info.url + "/db/0", {
    method: "POST",
    headers: { Authorization: "Bearer " + info.token, "Content-Type": "application/json" },
    body: JSON.stringify(["PING"])
  });
  const t0 = Date.now();
  await gw.stop();
  assert.ok(Date.now() - t0 < 2000, "gw.stop() must complete promptly");
});

test("v114 runCorpus skips execRedis for expected=blocked", async () => {
  const redisCalls = [];
  const relayCalls = [];
  const report = await runCorpus({
    only: ["BLPOP", "BRPOP", "QUIT", "MULTI"],
    execRedis: async (args) => { redisCalls.push(args[0]); throw new Error("should not call execRedis"); },
    execRelay: async (args) => { relayCalls.push(args[0]); throw new Error("Command '" + args[0] + "' is blocked"); }
  });
  assert.equal(redisCalls.length, 0);
  assert.equal(relayCalls.length, 4);
  assert.equal(report.summary.blocked, 4);
  assert.equal(report.summary.fail, 0);
});

test("v114 RespClient: handles multi-byte UTF-8 emojis/Unicode and nested arrays split 1 byte at a time", async () => {
  const unicode = "🔥 RedRelay नमस्ते 你好 café";
  const nested = [["alpha", unicode], [null, 42, new Error("ERR nested")]];
  const mock = await startMockRespServer((cmd, sock) => {
    const cu = cmd[0].toUpperCase();
    const raw = Buffer.from(encodeResp(cu === "GET" ? unicode : nested), "utf8");
    // Drip reply byte-by-byte to stress Buffer length slicing across UTF-8 boundaries
    for (let i = 0; i < raw.length; i++) {
      setImmediate(() => { if (!sock.destroyed) sock.write(raw.subarray(i, i + 1)); });
    }
    return undefined;
  });
  const c = new RespClient(mock.url, { connectTimeoutMs: 1000, callTimeoutMs: 2000 });
  try {
    await c.connect();
    assert.equal(await c.call(["GET", "k:utf8"]), unicode);
    const res = await c.call(["CUSTOM_NESTED"]);
    assert.deepEqual(res[0], ["alpha", unicode]);
    assert.equal(res[1][0], null);
    assert.equal(res[1][1], 42);
    assert.ok(res[1][2] instanceof Error && res[1][2].message === "ERR nested");
  } finally {
    c.close();
    await mock.close();
  }
});

test("v114 compat/runner/run.js --redis-only: isolates DB 0/1, never sends blocked commands and exits 0", async () => {
  const dangerous = new Set(["BLPOP", "BRPOP", "MULTI", "WATCH", "QUIT", "FLUSHDB", "FLUSHALL"]);
  const dbs = new Map([["0", new Map()], ["1", new Map()]]);
  const connDb = new WeakMap();
  const received = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    connDb.set(sock, "0");
    sock.on("close", () => sockets.delete(sock));
    let buf = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const parsed = parseCommands(buf);
      buf = parsed.rest;
      for (const cmd of parsed.cmds) {
        received.push(cmd);
        const cu = cmd[0].toUpperCase();
        if (dangerous.has(cu)) return; // would hang forever if ever sent
        const curDb = connDb.get(sock) || "0";
        if (!dbs.has(curDb)) dbs.set(curDb, new Map());
        const store = dbs.get(curDb);
        let reply;
        if (cu === "SELECT") { connDb.set(sock, String(cmd[1])); reply = "OK"; }
        else if (cu === "PING") reply = cmd[1] !== undefined ? cmd[1] : "PONG";
        else if (cu === "ECHO") reply = cmd[1] === undefined ? new Error("ERR wrong number of arguments for 'echo' command") : cmd[1];
        else if (cu === "SET") {
          const hasNx = cmd.slice(3).some((a) => String(a).toUpperCase() === "NX");
          const hasXx = cmd.slice(3).some((a) => String(a).toUpperCase() === "XX");
          if (cmd.length < 3) reply = new Error("ERR wrong number of arguments for 'set' command");
          else if (hasNx && store.has(cmd[1])) reply = null;
          else if (hasXx && !store.has(cmd[1])) reply = null;
          else { store.set(cmd[1], cmd[2]); reply = "OK"; }
        } else if (cu === "GET") {
          reply = store.has(cmd[1]) ? store.get(cmd[1]) : null;
        } else if (cu === "DEL") {
          let n = 0;
          for (const k of cmd.slice(1)) { if (store.delete(k)) n++; }
          reply = n;
        } else if (cu === "INCR") {
          const raw = store.get(cmd[1]);
          if (raw !== undefined && !/^-?\d+$/.test(raw)) reply = new Error("ERR value is not an integer or out of range");
          else { const next = Number(raw || "0") + 1; store.set(cmd[1], String(next)); reply = next; }
        } else {
          reply = "OK";
        }
        sock.write(encodeResp(reply));
      }
    });
  });

  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const url = "redis://127.0.0.1:" + server.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-compat-test-"));
  const outPath = path.join(tmpDir, "redis-only.json");
  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, "compat", "runner", "run.js"),
          "--redis-only",
          "--label", "mock-redis",
          "--only", "PING,ECHO,SET,DEL,INCR,BLPOP,BRPOP,MULTI,WATCH,QUIT,FLUSHDB,FLUSHALL,SELECT",
          "--out", outPath
        ],
        {
          env: Object.assign({}, process.env, { REDIS_URL: url }),
          stdio: ["ignore", "pipe", "pipe"]
        }
      );
      const killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} reject(new Error("run.js --redis-only hung!")); }, 5000);
      child.once("exit", (code) => { clearTimeout(killTimer); resolve(code); });
      child.once("error", (err) => { clearTimeout(killTimer); reject(err); });
    });
    assert.equal(exitCode, 0, "run.js --redis-only must exit 0 cleanly");
    const sent = received.map((c) => c[0].toUpperCase());
    for (const d of dangerous) {
      assert.equal(sent.includes(d), false, `run.js --redis-only must NEVER send '${d}' to Redis`);
    }
    const selectArgs = received.filter((c) => c[0].toUpperCase() === "SELECT").map((c) => c[1]);
    assert.deepEqual(selectArgs.sort(), ["0", "1"]);
    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(report.summary.pass, 5);
    assert.equal(report.summary.blocked, 8);
    assert.equal(report.summary.fail, 0);
  } finally {
    for (const s of sockets) { try { s.destroy(); } catch {} }
    await new Promise((res) => server.close(() => res()));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
