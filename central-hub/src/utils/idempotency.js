"use strict";

const { sha256 } = require("./crypto");

class IdempotencyManager {
  constructor(ttlMs, maxEntries) {
    this.ttlMs = Number(ttlMs || 30000);
    this.maxEntries = Math.max(100, Number(maxEntries || 10000));
    this.store = new Map();
  }

  cleanup() {
    const now = Date.now();
    for (const [k, v] of this.store.entries()) {
      if ((v.status === "done" || v.status === "ambiguous") && now > v.expiresAt) {
        this.store.delete(k);
      }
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

    const entry = { status: "in_flight", payloadHash, promise: null, body: null, expiresAt: 0 };
    entry.promise = Promise.resolve().then(workFn).then((body) => {
      entry.status = "done";
      entry.body = body;
      entry.expiresAt = Date.now() + this.ttlMs;
      return body;
    }).catch((err) => {
      const code = (err && err.statusCode) || 500;
      if (code === 504 || code === 502) {
        // Timeout/disconnect after forwarding: execution outcome is uncertain; keep tombstone to block double-write!
        entry.status = "ambiguous";
        entry.expiresAt = Date.now() + this.ttlMs;
      } else {
        this.store.delete(scopeKey);
      }
      throw err;
    });

    if (this.store.size >= this.maxEntries) {
      this.cleanup();
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.set(scopeKey, entry);
    return entry.promise;
  }
}

module.exports = { IdempotencyManager };
