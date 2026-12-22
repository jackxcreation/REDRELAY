"use strict";

const { sha256 } = require("./crypto");

class IdempotencyManager {
  constructor(ttlMs, maxEntries, opts) {
    const o = opts || {};
    this.ttlMs = Number(ttlMs || 30000);
    this.maxEntries = Math.max(100, Number(maxEntries || 10000));
    this.Model = o.Model || null;
    this.store = new Map();
  }

  _hasDurableModel() {
    if (!this.Model) return false;
    if (this.Model.db) return this.Model.db.readyState === 1;
    return typeof this.Model.create === "function";
  }

  cleanup() {
    const now = Date.now();
    for (const [k, v] of this.store.entries()) {
      if ((v.status === "done" || v.status === "ambiguous") && now > v.expiresAt) {
        this.store.delete(k);
      }
    }
  }

  _evictSafeCapacity() {
    if (this.store.size < this.maxEntries) return;
    this.cleanup();
    for (const [k, v] of this.store.entries()) {
      if (this.store.size < this.maxEntries) break;
      if (v.status === "done") this.store.delete(k);
    }
    if (this.store.size >= this.maxEntries) {
      throw Object.assign(new Error("Idempotency capacity saturated by active/uncertain writes; retry later"), { statusCode: 429, code: "IDEMPOTENCY_CAPACITY_EXCEEDED" });
    }
  }

  async _claimDurable(scopeKey, payloadHash) {
    const now = new Date();
    const claimExpiresAt = new Date(Date.now() + Math.max(60000, this.ttlMs));
    try {
      // Atomic claim via unique index on scopeKey — ONLY ONE concurrent caller across all Hub processes can win!
      await this.Model.create({
        scopeKey,
        payloadHash,
        status: "in_flight",
        body: null,
        expiresAt: claimExpiresAt
      });
      return { claimed: true };
    } catch (err) {
      if (!err || err.code !== 11000) {
        throw Object.assign(new Error("IDEMPOTENCY_STORAGE_ERROR: failed to acquire durable claim: " + (err && err.message ? err.message : String(err))), { statusCode: 503, code: "IDEMPOTENCY_STORAGE_ERROR" });
      }
      // Duplicate key race — inspect existing authoritative record!
      const dbRec = await this.Model.findOne({ scopeKey }).lean();
      if (dbRec && dbRec.expiresAt && new Date(dbRec.expiresAt) <= now) {
        // Atomically reclaim expired record
        const reclaimed = await this.Model.findOneAndUpdate(
          { scopeKey, expiresAt: { $lte: now } },
          { $set: { payloadHash, status: "in_flight", body: null, expiresAt: claimExpiresAt } },
          { returnDocument: "after" }
        );
        if (reclaimed) return { claimed: true };
        const freshRec = await this.Model.findOne({ scopeKey }).lean();
        return { claimed: false, existing: freshRec };
      }
      return { claimed: false, existing: dbRec };
    }
  }

  async run(scopeKey, payloadObj, workFn) {
    const payloadHash = sha256(JSON.stringify(payloadObj));
    const existing = this.store.get(scopeKey);

    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw Object.assign(new Error("Idempotency key reused with a different request payload"), { statusCode: 409 });
      }
      if (existing.status === "done" && Date.now() <= existing.expiresAt) {
        return { ...existing.body, idempotentReplay: true };
      }
      if (existing.status === "ambiguous" && Date.now() <= existing.expiresAt) {
        throw Object.assign(
          new Error("Previous request with this idempotency key timed out in an uncertain state; verify state or use a new idempotency key"),
          { statusCode: 409, code: "IDEMPOTENCY_OUTCOME_UNCERTAIN" }
        );
      }
      if (existing.status === "in_flight") {
        const shared = await existing.promise;
        return { ...shared, idempotentReplay: true };
      }
    }

    const useDb = this._hasDurableModel();
    if (useDb) {
      const claimRes = await this._claimDurable(scopeKey, payloadHash);
      if (!claimRes.claimed) {
        const dbRec = claimRes.existing;
        if (!dbRec) {
          throw Object.assign(new Error("IDEMPOTENCY_OUTCOME_UNCERTAIN: concurrent claim race"), { statusCode: 409, code: "IDEMPOTENCY_OUTCOME_UNCERTAIN" });
        }
        if (dbRec.payloadHash !== payloadHash) {
          throw Object.assign(new Error("Idempotency key reused with a different request payload"), { statusCode: 409 });
        }
        if (dbRec.status === "done") {
          return { ...(dbRec.body || {}), idempotentReplay: true };
        }
        throw Object.assign(
          new Error("Previous request with this idempotency key is in_flight or uncertain; verify state or use a new idempotency key"),
          { statusCode: 409, code: "IDEMPOTENCY_OUTCOME_UNCERTAIN" }
        );
      }
    }

    this._evictSafeCapacity();

    const entry = { status: "in_flight", payloadHash, promise: null, body: null, expiresAt: 0 };
    entry.promise = Promise.resolve().then(workFn).then(async (body) => {
      const doneExpiresAt = Date.now() + this.ttlMs;
      if (useDb) {
        try {
          const upd = await this.Model.updateOne(
            { scopeKey, payloadHash },
            { $set: { status: "done", body, expiresAt: new Date(doneExpiresAt) } }
          );
          const matched = upd && upd.matchedCount !== undefined ? Number(upd.matchedCount) : 1;
          if ((upd && upd.acknowledged === false) || matched < 1) {
            throw new Error("Completion update did not match durable claim");
          }
        } catch (persistErr) {
          // Operation MAY have executed on Redis, so mark local entry ambiguous & refuse blind re-execution!
          entry.status = "ambiguous";
          entry.expiresAt = doneExpiresAt;
          throw Object.assign(
            new Error("IDEMPOTENCY_PERSIST_FAILED: execution completed but durable result persistence failed: " + (persistErr && persistErr.message ? persistErr.message : String(persistErr))),
            { statusCode: 503, code: "IDEMPOTENCY_PERSIST_FAILED", ambiguousOutcome: true }
          );
        }
      }
      entry.status = "done";
      entry.body = body;
      entry.expiresAt = doneExpiresAt;
      return body;
    }).catch(async (err) => {
      if (err && err.code === "IDEMPOTENCY_PERSIST_FAILED") throw err;
      const code = (err && err.statusCode) || 500;
      if (code === 504 || code === 502 || (err && err.ambiguousOutcome)) {
        entry.status = "ambiguous";
        entry.expiresAt = Date.now() + this.ttlMs;
        if (useDb) {
          await this.Model.updateOne(
            { scopeKey, payloadHash },
            { $set: { status: "ambiguous", expiresAt: new Date(entry.expiresAt) } }
          ).catch(() => {});
        }
      } else {
        this.store.delete(scopeKey);
        if (useDb) {
          await this.Model.deleteOne({ scopeKey, payloadHash }).catch(() => {});
        }
      }
      throw err;
    });

    this.store.set(scopeKey, entry);
    return entry.promise;
  }
}

module.exports = { IdempotencyManager };


