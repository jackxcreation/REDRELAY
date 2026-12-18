"use strict";

const os = require("os");
const { HubInstanceLease } = require("./models");
const { randomHex } = require("./utils/crypto");

class HubLeaseManager {
  constructor(opts) {
    const o = opts || {};
    this.leaseKey = String(o.leaseKey || "primary_hub");
    this.holderId = String(o.holderId || ("hub_" + process.pid + "_" + randomHex(6)));
    this.ttlMs = Math.max(5000, Number(o.ttlMs || 30000));
    this.renewIntervalMs = Math.max(1000, Math.min(Math.floor(this.ttlMs / 3), Number(o.renewIntervalMs || 10000)));
    this.safetyMarginMs = Math.max(1000, Math.min(Math.floor(this.ttlMs / 4), Number(o.safetyMarginMs || 3000)));
    this.Model = o.Model || HubInstanceLease;
    this.nowFn = typeof o.nowFn === "function" ? o.nowFn : () => Date.now();
    this.onLeaseLost = typeof o.onLeaseLost === "function" ? o.onLeaseLost : null;

    this.enforced = false;
    this.held = false;
    this.leaseEpoch = 0;
    this.expiresAtMs = 0;
    this.renewTimer = null;
    this.acquireRetryTimer = null;
    this.lastError = null;
  }

  _dbReady() {
    if (this.Model !== HubInstanceLease) return true;
    return Boolean(this.Model.db && this.Model.db.readyState === 1);
  }

  async acquire() {
    this.enforced = true;
    if (!this._dbReady()) {
      this._markLost("MONGODB_DISCONNECTED");
      return { acquired: false, reason: "MONGODB_DISCONNECTED", leaseEpoch: this.leaseEpoch };
    }
    const nowMs = this.nowFn();
    const now = new Date(nowMs);
    const expiresAt = new Date(nowMs + this.ttlMs);

    try {
      // Atomic CAS acquire: only succeeds if lease does not exist, has expired, or is already held by this exact holderId!
      const doc = await this.Model.findOneAndUpdate(
        {
          leaseKey: this.leaseKey,
          $or: [{ expiresAt: { $lte: now } }, { holderId: this.holderId }]
        },
        {
          $set: {
            leaseKey: this.leaseKey,
            holderId: this.holderId,
            pid: process.pid,
            hostname: os.hostname(),
            renewedAt: now,
            expiresAt
          },
          $setOnInsert: { startedAt: now },
          $inc: { leaseEpoch: 1 }
        },
        { upsert: true, returnDocument: "after" }
      );
      if (!doc || doc.holderId !== this.holderId) {
        this._markLost("LEASE_HELD_BY_PEER");
        return { acquired: false, reason: "LEASE_HELD_BY_PEER", leaseEpoch: this.leaseEpoch };
      }
      this.held = true;
      this.leaseEpoch = Number(doc.leaseEpoch || 1);
      this.expiresAtMs = expiresAt.getTime();
      this.lastError = null;
      return { acquired: true, holderId: this.holderId, leaseEpoch: this.leaseEpoch, expiresAtMs: this.expiresAtMs };
    } catch (err) {
      // NEVER treat DB errors (11000 OR network errors) as leaseOk! Fail closed!
      const reason = err && err.code === 11000 ? "LEASE_HELD_BY_PEER" : ("LEASE_ACQUIRE_ERROR: " + (err && err.message ? err.message : String(err)));
      this._markLost(reason);
      return { acquired: false, reason, leaseEpoch: this.leaseEpoch };
    }
  }

  async renew() {
    if (!this.held) return { renewed: false, reason: "NOT_HELD" };
    if (!this._dbReady()) {
      this._markLost("MONGODB_DISCONNECTED_DURING_RENEW");
      return { renewed: false, reason: "MONGODB_DISCONNECTED_DURING_RENEW" };
    }
    const nowMs = this.nowFn();
    // If local clock already passed expiry (e.g. long GC/process pause), fail-stop immediately without renewing!
    if (nowMs >= this.expiresAtMs) {
      this._markLost("LOCAL_LEASE_EXPIRED_BEFORE_RENEW");
      return { renewed: false, reason: "LOCAL_LEASE_EXPIRED_BEFORE_RENEW" };
    }
    const now = new Date(nowMs);
    const nextExpiresAt = new Date(nowMs + this.ttlMs);

    try {
      // Strict Compare-And-Set renewal: holderId + leaseEpoch + unexpired!
      const res = await this.Model.updateOne(
        {
          leaseKey: this.leaseKey,
          holderId: this.holderId,
          leaseEpoch: this.leaseEpoch,
          expiresAt: { $gt: now }
        },
        { $set: { renewedAt: now, expiresAt: nextExpiresAt } }
      );
      const matched = Number((res && (res.matchedCount ?? res.modifiedCount)) || 0);
      if (matched !== 1) {
        this._markLost("CAS_RENEW_REJECTED_STALE_LEASE");
        return { renewed: false, reason: "CAS_RENEW_REJECTED_STALE_LEASE" };
      }
      this.expiresAtMs = nextExpiresAt.getTime();
      this.lastError = null;
      return { renewed: true, leaseEpoch: this.leaseEpoch, expiresAtMs: this.expiresAtMs };
    } catch (err) {
      this._markLost("CAS_RENEW_ERROR: " + (err && err.message ? err.message : String(err)));
      return { renewed: false, reason: this.lastError };
    }
  }

  async release(opts) {
    this.stopRenewalLoop();
    if (!(opts && opts.keepRetryLoop)) this.stopAcquireRetryLoop();
    const wasEpoch = this.leaseEpoch;
    const wasHeld = this.held;
    this.held = false;
    this.expiresAtMs = 0;
    if (!wasHeld || !this._dbReady()) return { released: false };
    try {
      const res = await this.Model.deleteOne({
        leaseKey: this.leaseKey,
        holderId: this.holderId,
        leaseEpoch: wasEpoch
      });
      return { released: Number((res && res.deletedCount) || 0) === 1 };
    } catch {
      return { released: false };
    }
  }

  startRenewalLoop() {
    this.stopRenewalLoop();
    this.renewTimer = setInterval(() => {
      this.renew().catch(() => {});
    }, this.renewIntervalMs);
    if (typeof this.renewTimer.unref === "function") this.renewTimer.unref();
  }

  stopRenewalLoop() {
    if (this.renewTimer) { clearInterval(this.renewTimer); this.renewTimer = null; }
  }

  startAcquireRetryLoop(onAcquired, intervalMs) {
    this.stopAcquireRetryLoop();
    const waitMs = Math.max(1000, Number(intervalMs || 3000));
    let busy = false;
    this.acquireRetryTimer = setInterval(async () => {
      if (busy || this.held) return;
      busy = true;
      try {
        const r = await this.acquire().catch(() => ({ acquired: false }));
        if (r && r.acquired) {
          this.startRenewalLoop();
          if (typeof onAcquired === "function") {
            try {
              await onAcquired(r);
            } catch (actErr) {
              // Activation failed -> NEVER hold an unusable lease! Release & keep retrying cleanly!
              this.lastError = "ACTIVATION_FAILED: " + (actErr && actErr.message ? actErr.message : String(actErr));
              await this.release({ keepRetryLoop: true }).catch(() => {});
              return;
            }
          }
          this.stopAcquireRetryLoop();
        }
      } finally {
        busy = false;
      }
    }, waitMs);
    if (typeof this.acquireRetryTimer.unref === "function") this.acquireRetryTimer.unref();
  }

  stopAcquireRetryLoop() {
    if (this.acquireRetryTimer) { clearInterval(this.acquireRetryTimer); this.acquireRetryTimer = null; }
  }

  _markLost(reason) {
    const wasHeld = this.held;
    this.held = false;
    this.expiresAtMs = 0;
    this.lastError = String(reason || "LEASE_LOST");
    this.stopRenewalLoop();
    if (wasHeld && this.onLeaseLost) {
      try { this.onLeaseLost(this.lastError); } catch {}
    }
  }

  handleMongoDisconnect() {
    if (this.enforced) this._markLost("MONGODB_DISCONNECTED");
  }

  isValid() {
    if (!this.enforced) return true; // Unit tests that do not start server() bypass lease enforcement
    if (!this.held) return false;
    if (!this._dbReady()) {
      this._markLost("MONGODB_DISCONNECTED");
      return false;
    }
    const nowMs = this.nowFn();
    if (nowMs >= (this.expiresAtMs - this.safetyMarginMs)) {
      this._markLost("LEASE_EXPIRED_SAFETY_MARGIN");
      return false;
    }
    return true;
  }

  assertValid(opLabel) {
    if (!this.isValid()) {
      throw Object.assign(
        new Error("HUB_LEASE_LOST: this Hub instance does not hold an active authoritative lease (" + (this.lastError || "expired") + ") for " + (opLabel || "operation")),
        { statusCode: 503, code: "HUB_LEASE_LOST" }
      );
    }
  }

  getStatus() {
    return {
      enforced: this.enforced,
      held: this.held,
      valid: this.isValid(),
      holderId: this.holderId,
      leaseEpoch: this.leaseEpoch,
      expiresAtMs: this.expiresAtMs,
      lastError: this.lastError
    };
  }
}

const primaryHubLease = new HubLeaseManager();

module.exports = { HubLeaseManager, primaryHubLease };
