"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  FP_PREFIX,
  FALLBACK_ID_FILENAME,
  computeFingerprint,
  readRawMachineId,
  getDeviceFingerprint,
  resetDeviceFingerprintCache
} = require("../src/device-fingerprint");

describe("PC / Termux device fingerprinting", () => {
  it("computes deterministic 64-char lowercase hex SHA-256", () => {
    const a = computeFingerprint("win32", "11111111-2222-3333-4444-555555555555");
    const b = computeFingerprint("win32", "11111111-2222-3333-4444-555555555555");
    const expected = crypto
      .createHash("sha256")
      .update(`${FP_PREFIX}:win32:11111111-2222-3333-4444-555555555555`, "utf8")
      .digest("hex");

    assert.equal(a, expected);
    assert.equal(a, b);
    assert.match(a, /^[a-f0-9]{64}$/);
  });

  it("produces distinct hashes across platforms and raw IDs", () => {
    const win = computeFingerprint("win32", "same-id");
    const lin = computeFingerprint("linux", "same-id");
    const other = computeFingerprint("win32", "different-id");

    assert.notEqual(win, lin);
    assert.notEqual(win, other);
  });

  it("reads Windows MachineGuid via registry without leaking raw ID", () => {
    const rawGuid = "ABCD1234-5678-90EF-1234-567890ABCDEF";
    const fp = getDeviceFingerprint({
      platform: "win32",
      env: {},
      exec: (cmd) => {
        if (cmd === "reg") {
          return `HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${rawGuid}\r\n`;
        }
        throw new Error("unexpected cmd");
      }
    });

    assert.equal(fp, computeFingerprint("win32", rawGuid));
    assert.ok(!fp.includes(rawGuid));
  });

  it("reads Linux /etc/machine-id deterministically", () => {
    const rawId = "0123456789abcdef0123456789abcdef";
    const fp = getDeviceFingerprint({
      platform: "linux",
      env: {},
      readFile: (p) => (p === "/etc/machine-id" ? rawId + "\n" : "")
    });

    assert.equal(fp, computeFingerprint("linux", rawId));
  });

  it("reads macOS IOPlatformUUID from ioreg", () => {
    const rawUuid = "123E4567-E89B-12D3-A456-426614174000";
    const fp = getDeviceFingerprint({
      platform: "darwin",
      env: {},
      exec: () => `    "IOPlatformUUID" = "${rawUuid}"\n`
    });

    assert.equal(fp, computeFingerprint("darwin", rawUuid));
  });

  it("persists Termux fallback UUID in ~/.redrelay-device-id across calls", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "rr-fp-test-"));
    try {
      const opts = {
        platform: "linux",
        arch: "arm64",
        env: { TERMUX_VERSION: "0.118.0" },
        homeDir: tmpHome
      };
      const first = getDeviceFingerprint(opts);
      const second = getDeviceFingerprint(opts);
      assert.equal(first, second);
      assert.match(first, /^[a-f0-9]{64}$/);

      const idFile = path.join(tmpHome, FALLBACK_ID_FILENAME);
      assert.ok(fs.existsSync(idFile));
      const stored = fs.readFileSync(idFile, "utf8").trim();
      assert.equal(first, computeFingerprint("termux", `termux:arm64:${stored}`));

      // Confirm readRawMachineId reuses persisted ID
      const info = readRawMachineId(opts);
      assert.equal(info.platformLabel, "termux");
      assert.equal(info.rawId, `termux:arm64:${stored}`);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("caches fingerprint on default calls and returns deterministic hex", () => {
    resetDeviceFingerprintCache();
    const fp1 = getDeviceFingerprint();
    const fp2 = getDeviceFingerprint();
    assert.equal(fp1, fp2);
    assert.match(fp1, /^[a-f0-9]{64}$/);
  });
});
