"use strict";

/**
 * Validate and normalize a client-supplied SHA-256 device fingerprint.
 * Accepts only a 64-character hex string; returns "" otherwise.
 */
function normalizeDeviceFingerprint(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(s) ? s : "";
}

/**
 * Strict owner-scoped lookup for device auto-reclaim during pairing.
 * NEVER match on deviceFingerprint alone so resold/shared devices cannot
 * hijack another account's node.
 *
 * Resolution order:
 *   1. Exact match on { ownerId, deviceId } (re-pair of same install)
 *   2. Exact match on { ownerId, deviceFingerprint } (reinstall auto-reclaim)
 *      preferring non-revoked, most recently updated node.
 */
async function findNodeForAutoReclaim({ NodeModel, ownerId, deviceId, deviceFingerprint }) {
  if (!NodeModel) throw new Error("NodeModel is required");
  if (!ownerId) return { node: null, reclaimed: false };

  if (deviceId) {
    const byDevice = await NodeModel.findOne({ ownerId, deviceId });
    if (byDevice) return { node: byDevice, reclaimed: false };
  }

  const fp = normalizeDeviceFingerprint(deviceFingerprint);
  if (fp) {
    const query = NodeModel.findOne({ ownerId, deviceFingerprint: fp });
    const byFp = (query && typeof query.sort === "function")
      ? await query.sort({ revoked: 1, updatedAt: -1 })
      : await query;
    if (byFp) return { node: byFp, reclaimed: true };
  }

  return { node: null, reclaimed: false };
}

module.exports = {
  normalizeDeviceFingerprint,
  findNodeForAutoReclaim
};
