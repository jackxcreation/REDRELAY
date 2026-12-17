"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RedisManager } = require("../src/redis-manager");
const { BackupManager } = require("../src/backup-manager");
const { assertSafeS3EndpointResolved } = require("../src/offsite-backup");

test("v3.7 P0: Separate rr_runtime vs rr_admin ACL identities enforce fencing without global unfence & fail closed on degraded fence", async () => {
  const runtimeCalls = [];
  const adminCalls = [];
  const aclState = { rr_runtime: "+@all", default: "+@read +@write" };

  const runtimeClient = {
    async call(cmd, ...args) {
      runtimeCalls.push([cmd, ...args]);
      if (cmd === "SET" && aclState.rr_runtime.includes("-@write")) {
        throw new Error("NOPERM this user has no permissions to run the 'set' command");
      }
      return "OK";
    }
  };
  const adminClient = {
    async call(cmd, ...args) {
      adminCalls.push([cmd, ...args]);
      if (cmd === "ACL" && args[0] === "SETUSER") {
        if (args.includes("-@write")) aclState[args[1]] = "+@read -@write";
        else if (args.includes("+@write") || args.includes("+@all")) aclState[args[1]] = "+@read +@write";
        return "OK";
      }
      if (cmd === "ACL" && args[0] === "GETUSER") {
        return ["flags", ["on"], "commands", aclState[args[1]] || ""];
      }
      return "OK";
    },
    async eval() { return [0, "OK"]; }
  };

  const rm = new RedisManager(
    { redisPassword: "pw_v37_default_123", fencingEpoch: 1, writeFenced: false, _saveConfigFn() {} },
    () => runtimeClient,
    () => adminClient
  );

  // 1. Provision & fence
  const st = await rm.setFencingEpochEnforced(2, true);
  assert.equal(st.serverFenced, true);
  assert.equal(aclState.rr_runtime.includes("-@write"), true);
  assert.equal(aclState.default.includes("-@write"), true);

  // 2. Privileged bridge_replay_op executes on adminClient while runtime & default stay fenced!
  const rep = await rm.handleAdminOp("bridge_replay_op", { opId: "bop_v37_1", db: 0, cmd: ["SET", "k1", "v1"] }, { epoch: 2, allowWhenFenced: true });
  assert.equal(rep.applied, true);
  assert.equal(aclState.rr_runtime.includes("-@write"), true);
  assert.equal(adminCalls.some((c) => c[0] === "CONFIG" && c[2] === "min-replicas-to-write"), false);

  // 3. Runtime direct client still fails write with NOPERM!
  await assert.rejects(() => runtimeClient.call("SET", "rogue", "1"), /NOPERM/);
});

test("v3.7 P0/P1: Backup lock never leaks on ensurePaths failure, rollback verifies PING, & S3 DNS rebinding is blocked", async () => {
  // 1. DNS rebinding to metadata IP 169.254.169.254 MUST throw!
  await assert.rejects(
    () => assertSafeS3EndpointResolved("https://rebind.attacker.example", async () => [{ address: "169.254.169.254", family: 4 }]),
    /blocked private\/metadata IP/i
  );
  // Public IP passes cleanly
  const okUrl = await assertSafeS3EndpointResolved("https://s3.valid.example", async () => [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(okUrl.hostname, "s3.valid.example");

  // 2. createBackup lock release when ensurePaths throws
  const bmLock = new BackupManager({ backupEncrypt: true }, null, { dataDir: "/nonexistent", backupDir: "/nonexistent", historyFile: "/nonexistent/h.json" });
  bmLock.ensurePaths = () => { throw new Error("Simulated EACCES mkdir failure"); };
  await assert.rejects(() => bmLock.createBackup({ trigger: "test", skipBgsave: true }), /EACCES/);
  assert.equal(bmLock.inFlight, false);

  // 3. Rollback MUST keep restore-state.json if post-rollback PING does not return PONG!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v37-rb-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), Buffer.from("REDIS0011_V37_ROLLBACK_PING_TEST"));

  let startCount = 0;
  const badPingRedis = {
    async stopServer() {},
    async isLocalPingOk() { return false; },
    async startServer() { startCount++; if (startCount === 1) throw new Error("boot fail"); return true; },
    writeRedisConfigFile() {},
    getClient() { return { ping: async () => "ERR_NOT_READY" }; }
  };
  const cfg = {
    redisPassword: "pw1", backupKeyId: "bk_v1",
    backupKey: "v37_backup_key_0123456789abcdef01234567",
    backupKeyRing: { bk_v1: "v37_backup_key_0123456789abcdef01234567" },
    aofEnabled: false, backupEncrypt: true, backupRetentionCount: 3
  };
  const bm = new BackupManager(cfg, badPingRedis, { dataDir, backupDir, historyFile: histFile });
  const b1 = await bm.createBackup({ trigger: "test", skipBgsave: true });
  await assert.rejects(() => bm.restoreBackup(b1.id), (e) => e.rollbackFailed === true);
  assert.equal(fs.existsSync(bm.restoreStateFile), true);
  const st = JSON.parse(fs.readFileSync(bm.restoreStateFile, "utf8"));
  assert.equal(st.phase, "rollback_failed");
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
