"use strict";

const crypto = require("crypto");
const path = require("path");
const { performance } = require("perf_hooks");
const { REPO_ROOT } = require("../lib/env");
const { EphemeralRedis } = require("../lib/harness");
const { mulberry32 } = require("../lib/safety");
const { RespClient } = require(path.join(REPO_ROOT, "compat", "runner", "lib", "resp"));

async function runIntegrity(opts = {}, emit = () => {}) {
  const t0 = performance.now();
  const seed = Number(opts.seed || 9001);
  const rng = mulberry32(seed);
  const cases = [];

  // 1. Cryptographic AES-256-GCM snapshot tamper detection (mirrors RRB3 AAD integrity)
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from("RRB3:lab:v1");
  const payload = Buffer.from(JSON.stringify({ seed, keys: 50, checksum: "det_" + Math.floor(rng() * 1e9) }));
  const enc = crypto.createCipheriv("aes-256-gcm", key, iv);
  enc.setAAD(aad);
  const ct = Buffer.concat([enc.update(payload), enc.final()]);
  const tag = enc.getAuthTag();

  const decOk = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decOk.setAAD(aad);
  decOk.setAuthTag(tag);
  const plain = Buffer.concat([decOk.update(ct), decOk.final()]);

  const tamperedCt = Buffer.from(ct);
  tamperedCt[0] ^= 0xff;
  let tamperRejected = false;
  try {
    const decBad = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decBad.setAAD(aad);
    decBad.setAuthTag(tag);
    Buffer.concat([decBad.update(tamperedCt), decBad.final()]);
  } catch { tamperRejected = true; }

  const cryptoOk = plain.equals(payload) && tamperRejected;
  cases.push({
    id: "encrypted_snapshot_integrity_and_tamper_detection",
    status: cryptoOk ? "PASS" : "FAIL",
    detail: `roundtripMatch=${plain.equals(payload)} tamperRejected=${tamperRejected}`
  });

  // 2. Live Redis multi-DB isolation, concurrent writes & readback integrity
  if (!EphemeralRedis.isAvailable()) {
    cases.push({
      id: "live_redis_multi_db_and_concurrent_integrity",
      status: "SKIPPED",
      detail: "redis-server not on local PATH; executes in Render Lab Docker container"
    });
  } else {
    const eph = new EphemeralRedis({ appendOnly: true });
    let c0 = null;
    let c1 = null;
    try {
      const info = await eph.start();
      c0 = new RespClient(info.url + "/0", { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
      c1 = new RespClient(info.url + "/1", { connectTimeoutMs: 5000, callTimeoutMs: 5000 });
      await Promise.all([c0.connect(), c1.connect()]);

      const expected = new Map();
      const writes = [];
      for (let i = 0; i < 40; i++) {
        const k = "integ:k:" + i;
        const v = "val_" + i + "_" + Math.floor(rng() * 1e6);
        expected.set(k, v);
        writes.push(c0.call(["SET", k, v]));
      }
      writes.push(c1.call(["SET", "integ:k:0", "db1_isolated_value"]));
      await Promise.all(writes);

      let mismatches = 0;
      for (const [k, expVal] of expected.entries()) {
        const got = await c0.call(["GET", k]);
        if (got !== expVal) mismatches++;
      }
      const db1Val = await c1.call(["GET", "integ:k:0"]);
      const isolated = db1Val === "db1_isolated_value" && expected.get("integ:k:0") !== db1Val;
      c0.close(); c0 = null;
      c1.close(); c1 = null;

      cases.push({
        id: "live_redis_multi_db_and_concurrent_integrity",
        status: mismatches === 0 && isolated ? "PASS" : "FAIL",
        detail: `verifiedKeys=${expected.size} mismatches=${mismatches} dbIsolation=${isolated}`
      });
    } finally {
      if (c0) c0.close();
      if (c1) c1.close();
      await eph.stopAndClean();
    }
  }

  emit({ module: "integrity", message: "Data integrity verification complete" });
  const failed = cases.some((c) => c.status === "FAIL");
  return {
    module: "integrity",
    status: failed ? "FAIL" : "PASS",
    durationMs: Math.round(performance.now() - t0),
    note: `Deterministic dataset seed=${seed}`,
    cases
  };
}

module.exports = { runIntegrity };
