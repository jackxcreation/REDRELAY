"use strict";

const { sha256 } = require("./crypto");

class IdempotencyManager {
  constructor(ttlMs) {
    this.ttlMs = Number(ttlMs || 30000);
    this.store = new Map();
  }

  cleanup() {
    const now = Date.now();
    for (const [k, v] of this.store.entries()) {
      if (v.status === "done" && now > v.expiresAt) this.store.delete(k);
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
      this.store.delete(scopeKey);
      throw err;
    });

    this.store.set(scopeKey, entry);
    return entry.promise;
  }
}

module.exports = { IdempotencyManager };
