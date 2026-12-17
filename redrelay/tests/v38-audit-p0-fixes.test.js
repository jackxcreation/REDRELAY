"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RedisManager } = require("../src/redis-manager");
const { isBlockedS3Host, assertSafeS3EndpointResolved } = require("../src/offsite-backup");
const { verifyStartupRestoreRecovery } = require("../src/daemon");

test("v3.8 P0: ACL provisioning switches to rr_admin BEFORE restricting default (zero NOPERM self-lockout), applyServerSideFencing uses fresh admin client & startServer provisions on already-running Redis", async () => {
  // Simulate REAL Redis 6/7 ACL semantics where restricting `default` immediately revokes `@admin` on default-authenticated connections!
  const aclTable = { default: "+@all" };
  let adminPoolCreations = 0;
  let staleClientUsedAfterReset = false;

  const makeConn = (identity) => {
    let disconnected = false;
    return {
      identity,
      disconnect() { disconnected = true; },
      async call(cmd, ...args) {
        if (disconnected) { staleClientUsedAfterReset = true; throw new Error("Used disconnected stale client!"); }
        const perms = aclTable[identity] || "";
        if (cmd === "ACL") {
          if (!perms.includes("+@all") && !perms.includes("+@admin")) {
            throw new Error("NOPERM user '" + identity + "' cannot run ACL " + args[0]);
          }
          if (args[0] === "WHOAMI") return identity;
          if (args[0] === "SETUSER") {
            const target = args[1];
            if (args.includes("reset")) {
              aclTable[target] = args.filter((a) => a.startsWith("+") || a.startsWith("-")).join(" ");
            } else {
              const cur = (aclTable[target] || "").replace(/\s*-@write\b|\s*\+@write\b/g, "");
              aclTable[target] = (cur + " " + args.slice(2).join(" ")).trim();
            }
            return "OK";
          }
          if (args[0] === "GETUSER") {
            return ["flags", ["on"], "commands", aclTable[args[1]] || ""];
          }
        }
        return "OK";
      }
    };
  };

  let rm;
  const adminFactory = () => {
    adminPoolCreations++;
    // When aclUserActive is false -> authenticates as `default`; once true -> authenticates as `rr_admin`!
    return makeConn(rm.aclUserActive ? "rr_admin" : "default");
  };
  rm = new RedisManager(
    { redisPassword: "pw_default_123", fencingEpoch: 1, writeFenced: false, _saveConfigFn() {} },
    () => makeConn("rr_runtime"),
    adminFactory
  );

  // 1. Fresh Redis: applyServerSideFencing(true) MUST create rr_admin first, switch to fresh rr_admin, restrict default, and readback WITHOUT NOPERM or stale client!
  const st = await rm.setFencingEpochEnforced(2, true);
  assert.equal(st.serverFenced, true);
  assert.equal(staleClientUsedAfterReset, false);
  assert.ok(adminPoolCreations >= 2);
  assert.equal(aclTable.default.includes("-@write"), true);
  assert.equal(aclTable.default.includes("+@all"), false);

  // 2. startServer() when Redis is ALREADY running (isLocalPingOk === true) MUST still run provisionAclUsers()!
  let provisionedCalled = false;
  rm.isLocalPingOk = async () => true;
  rm.provisionAclUsers = async () => { provisionedCalled = true; return { provisioned: true }; };
  await rm.startServer();
  assert.equal(provisionedCalled, true);
});

test("v3.8 P1: S3 host validator blocks ALL IPv4-mapped IPv6 private ranges & DNS failure fails closed; daemon fails closed on rollbackFailed", async () => {
  // 1. Complete IPv4-mapped IPv6 coverage (dotted AND hex!)
  for (const bad of [
    "::ffff:192.168.1.10",
    "::ffff:172.16.0.5",
    "::ffff:100.64.0.1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:c0a8:101",     // 192.168.1.1
    "::ffff:ac10:1",       // 172.16.0.1
    "::ffff:7f00:1",       // 127.0.0.1
    "::ffff:a9fe:a9fe",    // 169.254.169.254
    "::ffff:6440:1"        // 100.64.0.1
  ]) {
    assert.equal(isBlockedS3Host(bad), true, "Expected blocked IPv6-mapped private IP: " + bad);
  }
  assert.equal(isBlockedS3Host("::ffff:93.184.216.34"), false);

  // 2. DNS failure MUST fail closed (never silently return URL!)
  await assert.rejects(
    () => assertSafeS3EndpointResolved("https://nonexistent.invalid.example", async () => { throw new Error("ENOTFOUND"); }),
    /DNS resolution failed/i
  );

  // 3. Successful DNS resolution pins resolvedAddress & resolvedFamily on returned URL
  const okU = await assertSafeS3EndpointResolved("https://s3.valid.example", async () => [{ address: "93.184.216.34", family: 4 }]);
  assert.equal(okU.resolvedAddress, "93.184.216.34");
  assert.equal(okU.resolvedFamily, 4);

  // 4. Daemon startup recovery MUST throw fatal error when rollbackFailed===true!
  await assert.rejects(
    () => verifyStartupRestoreRecovery({ recoverInterruptedRestore: async () => ({ recovered: false, rollbackFailed: true, errors: ["redis_start:ECONNREFUSED"] }) }),
    (e) => e.code === "RESTORE_RECOVERY_FAILED" && e.rollbackFailed === true
  );
  const cleanRec = await verifyStartupRestoreRecovery({ recoverInterruptedRestore: async () => ({ recovered: false }) });
  assert.equal(cleanRec.recovered, false);
});
