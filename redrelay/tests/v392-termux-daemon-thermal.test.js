"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { checkBinaryRunnable, openUrlInBrowser, installTermuxDeps } = require("../src/setup");
const { computeEffectiveThermalC } = require("../src/telemetry");

test("v3.2.2: daemon.js boots when loaded via bin/redrelay.js _daemon (PC & Termux)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../src/daemon.js"), "utf8");
  const matches = src.match(/process\.argv\[2\] === "_daemon"/g) || [];
  assert.equal(matches.length, 2, "Both top-level init and main() boot guards must allow _daemon invocation");
});

test("v3.2.2: checkBinaryRunnable detects Termux OpenSSL/Redis ABI mismatch (CANNOT LINK EXECUTABLE)", () => {
  const brokenSpawn = () => ({
    status: 1,
    stdout: "",
    stderr: 'CANNOT LINK EXECUTABLE "redis-server": library "libssl.so.4" not found: needed by main executable'
  });
  const resBad = checkBinaryRunnable("redis-server", ["--version"], brokenSpawn);
  assert.equal(resBad.ok, false);
  assert.equal(resBad.linkerBroken, true);

  const okSpawn = () => ({ status: 0, stdout: "Redis server v=8.12.2 sha=00000000:0\n", stderr: "" });
  const resOk = checkBinaryRunnable("redis-server", ["--version"], okSpawn);
  assert.equal(resOk.ok, true);
  assert.equal(resOk.linkerBroken, false);
});

test("v3.2.2: installTermuxDeps auto-heals broken libssl/redis ABI mismatch via pkg upgrade + install", async () => {
  const calls = [];
  let healed = false;
  const mockSpawn = (cmd, args) => {
    calls.push([cmd, ...(args || [])]);
    if (cmd === "redis-server") {
      if (!healed) return { status: 1, stdout: "", stderr: 'CANNOT LINK EXECUTABLE "redis-server": library "libssl.so.4" not found' };
      return { status: 0, stdout: "Redis server v=8.12.2\n", stderr: "" };
    }
    if (cmd === "pkg" && args[0] === "upgrade") { healed = true; return { status: 0, stdout: "", stderr: "" }; }
    return { status: 0, stdout: "", stderr: "" };
  };
  const out = await installTermuxDeps({ spawnFn: mockSpawn, hasBinFn: () => true });
  assert.equal(out.status, "ok");
  assert.equal(out.healedAbi, true);
  assert.ok(calls.some((c) => c[0] === "pkg" && c[1] === "upgrade" && c.includes("Dpkg::Options::=--force-confold")));
  assert.ok(calls.some((c) => c[0] === "pkg" && c[1] === "install" && c.includes("redis")));
});

test("v3.2.2: openUrlInBrowser on Termux prioritizes termux-open-url & rejects false status=0 Error output", () => {
  const tried = [];
  const okTermuxOpen = openUrlInBrowser("https://redrelay.onrender.com/pair?code=RR-TEST", {
    isTermux: true,
    hasBinFn: (b) => b === "termux-open-url" || b === "termux-clipboard-set",
    spawnFn: (cmd, args) => { tried.push([cmd, ...(args || [])]); return { status: 0, stdout: "", stderr: "" }; }
  });
  assert.equal(okTermuxOpen, true);
  assert.ok(tried.some((c) => c[0] === "termux-open-url"));

  // If termux-open-url missing and first am prints Error: with status=0, must fall through!
  const tried2 = [];
  const fellThrough = openUrlInBrowser("https://redrelay.onrender.com/pair?code=RR-TEST2", {
    isTermux: true,
    hasBinFn: () => false,
    spawnFn: (cmd, args) => {
      tried2.push([cmd, ...(args || [])]);
      if (tried2.length === 1) return { status: 0, stdout: "", stderr: "Error: Activity not started, unable to resolve Intent" };
      return { status: 0, stdout: "Starting: Intent { act=android.intent.action.VIEW }", stderr: "" };
    }
  });
  assert.equal(fellThrough, true);
  assert.equal(tried2.length, 2);
});

test("v3.2.2: computeEffectiveThermalC avoids false 46C write-block on cool phone battery (31C) with normal 53C CPU, while escalating on >=46C battery or >=75C CPU", () => {
  assert.equal(computeEffectiveThermalC(31, 53), 31);
  assert.equal(computeEffectiveThermalC(46.5, 55), 46.5);
  assert.equal(computeEffectiveThermalC(34, 78), 78);
  assert.equal(computeEffectiveThermalC(null, 55), null);
  assert.equal(computeEffectiveThermalC(null, 80), 80);
});

test("v3.2.2 P0-1: BackupManager createBackup & restoreBackup strictly use getAdminClient (rr_admin), not getClient (rr_runtime)", async () => {
  const os = require("os");
  const { BackupManager } = require("../src/backup-manager");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-p01-bkp-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), Buffer.from("REDIS0011_ADMIN_ACL_TEST"));

  let runtimeCalled = false;
  let adminBgsave = false;
  let adminConfigSet = false;
  const mockRedisMgr = {
    getClient() {
      runtimeCalled = true;
      throw new Error("NOPERM: rr_runtime must NOT be used for backup/restore admin ops");
    },
    getAdminClient() {
      return {
        ping: async () => "PONG",
        bgsave: async () => { adminBgsave = true; return "Background saving started"; },
        call: async (cmd, ...args) => {
          if (cmd === "CONFIG" && args[0] === "SET" && args[1] === "appendonly") adminConfigSet = true;
          return "OK";
        },
        info: async () => "rdb_bgsave_in_progress:0\nrdb_last_bgsave_status:ok\naof_enabled:1\naof_rewrite_in_progress:0\n"
      };
    },
    stopServer: async () => {},
    startServer: async () => {},
    isLocalPingOk: async () => false,
    writeRedisConfigFile: () => {}
  };
  const cfg = { backupKeyId: "bk_v1", backupKey: "c".repeat(64), backupKeyRing: { bk_v1: "c".repeat(64) }, backupEncrypt: true, aofEnabled: true };
  const bm = new BackupManager(cfg, mockRedisMgr, { dataDir, backupDir, historyFile: path.join(tmpDir, "hist.json") });

  const entry = await bm.createBackup({ trigger: "test" });
  assert.equal(entry.verified, true);
  assert.equal(adminBgsave, true);
  assert.equal(runtimeCalled, false);

  const rest = await bm.restoreBackup(entry.id);
  assert.equal(rest.status, "restored");
  assert.equal(adminConfigSet, true);
  assert.equal(runtimeCalled, false);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("v3.2.2 P1-1 & P1-3: redactConfigForDisplay hides all secrets & github.js stops system redis-server after apt-get", () => {
  const { redactConfigForDisplay } = require("../src/cli");
  const safe = redactConfigForDisplay({
    nodeId: "nd_123",
    nodeSecret: "rrs_secret",
    redisPassword: "pw_secret",
    agentAclPassword: "admin_acl_secret",
    runtimeAclPassword: "rt_acl_secret",
    backupKey: "bk_secret",
    backupKeyRing: { bk_v1: "bk_secret_1", bk_v2: "bk_secret_2" },
    offsiteBackup: { bucket: "b1", secretAccessKey: "aws_secret" }
  });
  const dump = JSON.stringify(safe);
  for (const rawSecret of ["rrs_secret", "pw_secret", "admin_acl_secret", "rt_acl_secret", "bk_secret", "aws_secret"]) {
    assert.equal(dump.includes(rawSecret), false, "Config output leaked secret: " + rawSecret);
  }
  assert.equal(safe.nodeId, "nd_123");
  assert.equal(safe.backupKeyRing.bk_v1, "***hidden***");

  const ghSrc = fs.readFileSync(path.join(__dirname, "../src/platforms/github.js"), "utf8");
  assert.match(ghSrc, /systemctl",\s*"stop",\s*"redis-server"/);
});

test("v3.2.2 final: db_flush, Web CLI SLOWLOG GET/LASTSAVE use rr_admin & uplink preserves errCode", () => {
  const rmSrc = fs.readFileSync(path.join(__dirname, "../src/redis-manager.js"), "utf8");
  assert.ok(rmSrc.includes('"overview", "db_flush", "db_import"'));
  assert.ok(rmSrc.includes("useCliDiagAdmin"));
  const upSrc = fs.readFileSync(path.join(__dirname, "../src/uplink.js"), "utf8");
  assert.ok(upSrc.includes("errCode: (err && err.code)"));
});
