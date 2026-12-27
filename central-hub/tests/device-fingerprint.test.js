"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const {
  normalizeDeviceFingerprint,
  findNodeForAutoReclaim
} = require("../src/utils/device-fingerprint");
const { Node, PairingSession } = require("../src/models");

function sha256(s) {
  return crypto.createHash("sha256").update(s, "utf8").digest("hex");
}

function createFakeNodeModel(initialNodes) {
  const rows = initialNodes.map((n) => ({ ...n }));
  return {
    rows,
    findOne(filter) {
      const matches = rows.filter((row) =>
        Object.entries(filter).every(([k, v]) => String(row[k] || "") === String(v || ""))
      );
      const resultObj = {
        sort(spec) {
          const sorted = [...matches].sort((a, b) => {
            if (spec.revoked) {
              const ar = a.revoked ? 1 : 0;
              const br = b.revoked ? 1 : 0;
              if (ar !== br) return ar - br;
            }
            if (spec.updatedAt === -1) {
              return new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime();
            }
            return 0;
          });
          return Promise.resolve(sorted[0] || null);
        },
        then(onFulfilled, onRejected) {
          return Promise.resolve(matches[0] || null).then(onFulfilled, onRejected);
        }
      };
      return resultObj;
    }
  };
}

describe("Central Hub device fingerprinting & auto-reclaim", () => {
  it("normalizes valid 64-char hex fingerprints and rejects invalid inputs", () => {
    const valid = sha256("redrelay-fp-v1:win32:abc-123");
    assert.equal(normalizeDeviceFingerprint(valid), valid);
    assert.equal(normalizeDeviceFingerprint("  " + valid.toUpperCase() + "  "), valid);
    assert.equal(normalizeDeviceFingerprint(""), "");
    assert.equal(normalizeDeviceFingerprint(null), "");
    assert.equal(normalizeDeviceFingerprint("too-short"), "");
    assert.equal(normalizeDeviceFingerprint("z".repeat(64)), "");
    assert.equal(normalizeDeviceFingerprint(valid + "0"), "");
  });

  it("reclaims existing nodeId when ownerId and deviceFingerprint match (0 duplicates)", async () => {
    const fp = sha256("redrelay-fp-v1:android:device-alpha");
    const NodeModel = createFakeNodeModel([
      {
        nodeId: "nd_existing_1",
        ownerId: "user_A",
        deviceId: "dev_old_install",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-01-01T00:00:00Z")
      }
    ]);

    const res = await findNodeForAutoReclaim({
      NodeModel,
      ownerId: "user_A",
      deviceId: "dev_new_reinstall",
      deviceFingerprint: fp
    });

    assert.equal(res.reclaimed, true);
    assert.ok(res.node);
    assert.equal(res.node.nodeId, "nd_existing_1");
  });

  it("does NOT reclaim across different owners (prevents resold-device hijack)", async () => {
    const fp = sha256("redrelay-fp-v1:android:resold-phone");
    const NodeModel = createFakeNodeModel([
      {
        nodeId: "nd_owner_A",
        ownerId: "user_A",
        deviceId: "dev_owner_A",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-01-01T00:00:00Z")
      }
    ]);

    const res = await findNodeForAutoReclaim({
      NodeModel,
      ownerId: "user_B",
      deviceId: "dev_owner_B",
      deviceFingerprint: fp
    });

    assert.equal(res.reclaimed, false);
    assert.equal(res.node, null);
  });

  it("prefers exact { ownerId, deviceId } match before fingerprint reclaim", async () => {
    const fp = sha256("redrelay-fp-v1:linux:box-1");
    const NodeModel = createFakeNodeModel([
      {
        nodeId: "nd_exact",
        ownerId: "user_A",
        deviceId: "dev_same",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-01-01T00:00:00Z")
      },
      {
        nodeId: "nd_other",
        ownerId: "user_A",
        deviceId: "dev_other",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-02-01T00:00:00Z")
      }
    ]);

    const res = await findNodeForAutoReclaim({
      NodeModel,
      ownerId: "user_A",
      deviceId: "dev_same",
      deviceFingerprint: fp
    });

    assert.equal(res.reclaimed, false);
    assert.equal(res.node.nodeId, "nd_exact");
  });

  it("prefers non-revoked and most recently updated node during fingerprint reclaim", async () => {
    const fp = sha256("redrelay-fp-v1:linux:box-2");
    const NodeModel = createFakeNodeModel([
      {
        nodeId: "nd_revoked_newer",
        ownerId: "user_A",
        deviceId: "dev_1",
        deviceFingerprint: fp,
        revoked: true,
        updatedAt: new Date("2026-03-01T00:00:00Z")
      },
      {
        nodeId: "nd_active_older",
        ownerId: "user_A",
        deviceId: "dev_2",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-01-01T00:00:00Z")
      },
      {
        nodeId: "nd_active_newer",
        ownerId: "user_A",
        deviceId: "dev_3",
        deviceFingerprint: fp,
        revoked: false,
        updatedAt: new Date("2026-02-01T00:00:00Z")
      }
    ]);

    const res = await findNodeForAutoReclaim({
      NodeModel,
      ownerId: "user_A",
      deviceId: "dev_reinstall",
      deviceFingerprint: fp
    });

    assert.equal(res.reclaimed, true);
    assert.equal(res.node.nodeId, "nd_active_newer");
  });

  it("ignores invalid or omitted deviceFingerprint for backward compatibility", async () => {
    const NodeModel = createFakeNodeModel([
      {
        nodeId: "nd_no_fp",
        ownerId: "user_A",
        deviceId: "dev_1",
        deviceFingerprint: "",
        revoked: false
      }
    ]);

    const r1 = await findNodeForAutoReclaim({ NodeModel, ownerId: "user_A", deviceId: "dev_2", deviceFingerprint: "" });
    assert.equal(r1.node, null);
    assert.equal(r1.reclaimed, false);

    const r2 = await findNodeForAutoReclaim({ NodeModel, ownerId: "user_A", deviceId: "dev_2", deviceFingerprint: "not-a-hash" });
    assert.equal(r2.node, null);
    assert.equal(r2.reclaimed, false);
  });

  it("defines deviceFingerprint fields and partial compound index on Mongoose schemas", () => {
    assert.ok(Node.schema.path("deviceFingerprint"));
    assert.equal(Node.schema.path("deviceFingerprint").options.default, "");

    const indexes = Node.schema.indexes();
    const fpIdx = indexes.find(([fields]) => fields.ownerId === 1 && fields.deviceFingerprint === 1);
    assert.ok(fpIdx, "Expected { ownerId: 1, deviceFingerprint: 1 } index on Node schema");
    assert.deepEqual(fpIdx[1].partialFilterExpression, { deviceFingerprint: { $gt: "" } });

    assert.ok(PairingSession.schema.path("deviceFingerprint"));
    assert.ok(PairingSession.schema.path("approvedReclaimed"));
  });
});
