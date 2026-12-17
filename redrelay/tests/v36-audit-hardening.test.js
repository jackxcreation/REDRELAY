"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { RedisManager } = require("../src/redis-manager");
const { BackupManager } = require("../src/backup-manager");
const { assertSafeS3Endpoint, encodeRfc3986, listRemoteBackups } = require("../src/offsite-backup");

test("v3.6 P0-01 & P1-04: Key-position reserved check allows string values, fails closed on missing Redis client & ACL readback mismatch; zero global temp-unfence", async () => {
  const executed = [];
  let badReadback = false;
  const aclUsers = { rr_runtime: "+@all", default: "+@read +@write" };
  const fakeRedis = {
    async call(cmd, ...args) {
      executed.push([cmd, ...args]);
      if (cmd === "ACL" && args[0] === "SETUSER") {
        if (args.includes("-@write")) aclUsers[args[1]] = "+@read -@write";
        else if (args.includes("+@write") || args.includes("+@all")) aclUsers[args[1]] = "+@read +@write";
        return "OK";
      }
      if (cmd === "ACL" && args[0] === "GETUSER") {
        return ["flags", ["on"], "commands", badReadback ? "+@all" : (aclUsers[args[1]] || "")];
      }
      return "OK";
    },
    async eval() { return [0, "OK"]; }
  };

  const rm = new RedisManager({ redisPassword: "pw_test_1234567890", fencingEpoch: 2, writeFenced: false, _saveConfigFn() {} }, () => fakeRedis);

  const okVal = await rm.execCommand(0, ["SET", "user:note", "__rr_bop:not_a_key"], "readwrite", "test", false, { epoch: 2 });
  assert.equal(okVal.result, "OK");
  await assert.rejects(
    () => rm.execCommand(0, ["SET", "__rr_bop:forged", "1"], "readwrite", "test", false, { epoch: 2 }),
    (e) => e.statusCode === 403 && e.code === "RESERVED_KEY_NAMESPACE"
  );

  const rmNoClient = new RedisManager({ redisPassword: "pw", fencingEpoch: 1, writeFenced: false, _saveConfigFn() {} }, () => null);
  await assert.rejects(() => rmNoClient.setFencingEpochEnforced(2, true), (e) => e.code === "REDIS_SERVER_FENCE_FAILED" || e.code === "REDIS_ACL_PROVISION_FAILED");

  // Bridge replay on fenced node uses dedicated admin client & NEVER runs CONFIG SET min-replicas-to-write 0!
  await rm.setFencingEpochEnforced(3, true);
  await rm.handleAdminOp("bridge_replay_op", { opId: "bop_acl_1", db: 0, cmd: ["SET", "k", "v"] }, { epoch: 3, allowWhenFenced: true });
  assert.equal(executed.some((c) => c[0] === "CONFIG" && c[1] === "SET" && c[2] === "min-replicas-to-write"), false);

  // ACL readback mismatch MUST fail closed with REDIS_ACL_READBACK_FAILED & leave fencingDegraded=true!
  badReadback = true;
  await assert.rejects(() => rm.setFencingEpochEnforced(4, true), (e) => e.code === "REDIS_ACL_READBACK_FAILED");
  assert.equal(rm.fencingDegraded, true);
  assert.equal(rm.cfg.writeFenced, true);
});

test("v3.6 P0-10 & P1-03: Backup shared lock, fail-closed stopServer check, S3 SSRF, RFC3986 & brand-new-device remote DR restore", async () => {
  assert.throws(() => assertSafeS3Endpoint("http://s3.example.com"), /https/i);
  assert.throws(() => assertSafeS3Endpoint("https://169.254.169.254"), /private|metadata|localhost/i);
  assert.throws(() => assertSafeS3Endpoint("https://127.0.0.1:9000"), /private|metadata|localhost/i);
  assert.throws(() => assertSafeS3Endpoint("https://localhost/bucket"), /localhost/i);
  assert.equal(encodeRfc3986("a!b'c(d)*"), "a%21b%27c%28d%29%2A");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v36-bkp-"));
  const dataDir = path.join(tmpDir, "data");
  const backupDir = path.join(tmpDir, "backups");
  const histFile = path.join(tmpDir, "history.json");
  fs.mkdirSync(dataDir, { recursive: true });

  const sampleRdb = Buffer.from("REDIS0011_V36_NEW_DEVICE_DR_TEST");
  fs.writeFileSync(path.join(dataDir, "dump.rdb"), sampleRdb);

  const s3Store = new Map();
  const mockS3 = async (url, init) => {
    const m = String((init && init.method) || "GET").toUpperCase();
    if (m === "PUT") {
      const chunks = [];
      for await (const ch of init.body) chunks.push(Buffer.from(ch));
      s3Store.set(url, { buf: Buffer.concat(chunks), sha: init.headers["x-amz-meta-sha256"] });
      return { ok: true, status: 200, headers: new Map([["etag", '"e1"']]) };
    }
    if (m === "HEAD") {
      const o = s3Store.get(url);
      return o ? { ok: true, status: 200, headers: new Map([["content-length", String(o.buf.length)], ["x-amz-meta-sha256", o.sha]]) } : { ok: false, status: 404 };
    }
    if (m === "GET" && url.includes("list-type=2")) {
      const keys = Array.from(s3Store.keys()).map((u) => {
        const k = decodeURIComponent(new URL(u).pathname.replace(/^\/redrelay-dr\//, ""));
        return `<Contents><Key>${k}</Key><Size>${s3Store.get(u).buf.length}</Size><LastModified>2026-12-17T10:00:00.000Z</LastModified></Contents>`;
      }).join("");
      return { ok: true, status: 200, text: async () => `<ListBucketResult>${keys}</ListBucketResult>` };
    }
    if (m === "GET") {
      const o = s3Store.get(url);
      return o ? { ok: true, status: 200, arrayBuffer: async () => o.buf } : { ok: false, status: 404 };
    }
    return { ok: true, status: 204 };
  };

  const offsiteCfg = {
    enabled: true, endpoint: "https://s3.mock.example.com", bucket: "redrelay-dr",
    region: "auto", accessKeyId: "AKIA_V36", secretAccessKey: "SECRET_V36", maxRetries: 1, pruneRemote: true
  };
  const cfg = {
    redisPassword: "pw1", backupKeyId: "bk_v1",
    backupKey: "v36_master_backup_key_0123456789abcdef0123",
    backupKeyRing: { bk_v1: "v36_master_backup_key_0123456789abcdef0123" },
    aofEnabled: true, backupEncrypt: true, backupRetentionCount: 1, offsiteBackup: offsiteCfg
  };

  const stubbornRedisMgr = {
    async stopServer() {},
    async isLocalPingOk() { return true; },
    async startServer() { return true; },
    writeRedisConfigFile() {},
    getClient() { return { ping: async () => "PONG" }; }
  };
  const bm = new BackupManager(cfg, stubbornRedisMgr, { dataDir, backupDir, historyFile: histFile });
  const b1 = await bm.createBackup({ trigger: "test", skipBgsave: true, fetchFn: mockS3 });
  assert.equal(b1.remote.verified, true);
  await assert.rejects(() => bm.restoreBackup(b1.id), (e) => e.code === "REDIS_STOP_FAILED");

  bm.inFlight = true;
  await assert.rejects(() => bm.restoreBackup(b1.id, { skipRedisRestart: true }), (e) => e.statusCode === 409 && e.code === "BACKUP_LOCK_BUSY");
  bm.inFlight = false;

  const newDevDir = fs.mkdtempSync(path.join(os.tmpdir(), "rr-v36-newdev-"));
  const newData = path.join(newDevDir, "data");
  const newBkp = path.join(newDevDir, "backups");
  const newHist = path.join(newDevDir, "history.json");
  fs.mkdirSync(newData, { recursive: true });
  const remoteList = await listRemoteBackups({ config: offsiteCfg, fetchFn: mockS3 });
  assert.equal(remoteList.length, 1);

  const bmNewDev = new BackupManager(cfg, null, { dataDir: newData, backupDir: newBkp, historyFile: newHist });
  const drRes = await bmNewDev.restoreFromRemoteKey(remoteList[0].key, { skipRedisRestart: true, fetchFn: mockS3 });
  assert.equal(drRes.status, "restored");
  assert.deepEqual(fs.readFileSync(path.join(newData, "dump.rdb")), sampleRdb);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(newDevDir, { recursive: true, force: true });
});
