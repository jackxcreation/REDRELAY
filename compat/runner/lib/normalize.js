"use strict";
/**
 * Reply normalization + comparison for the differential runner.
 * JSON gateway replies can differ in shape from RESP replies
 * (int vs numeric string, HGETALL object vs flat array, nil vs undefined).
 * Normalization removes shape noise; real semantic differences still fail.
 */

function unwrap(value) {
  if (value && typeof value === "object" && !Array.isArray(value)
      && "ok" in value && "result" in value) return value.result;
  return value;
}

function normalize(value) {
  value = unwrap(value);
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    // HGETALL object form -> flat [field, value, ...] sorted by field
    const out = [];
    for (const k of Object.keys(value).sort()) out.push(k, normalize(value[k]));
    return out;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  if (typeof value === "string" && /^-?\d+\.\d+$/.test(value)) return Number(value);
  return value;
}

function errorPrefix(err) {
  const msg = String((err && err.message) || err || "");
  const m = msg.match(/^([A-Z][A-Z0-9_]*)\b/);
  return m ? m[1] : "ERR";
}

function isBlockedError(err) {
  const msg = String((err && err.message) || err || "").toLowerCase();
  return /not allowed|blocked|denied|not supported|unknown command|command.*not.*permitted|forbidden/.test(msg);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  return false;
}

/**
 * Compare one vector outcome from both sides.
 * outcome = { ok: true, value } | { ok: false, error }
 * Returns { status: "pass"|"fail"|"blocked", detail }
 */
function compare(entry, vector, redis, relay) {
  if (entry.expected === "blocked") {
    if (!relay.ok && isBlockedError(relay.error)) {
      return { status: "blocked", detail: "gate rejected as expected" };
    }
    if (!relay.ok) {
      return { status: "blocked", detail: "rejected (other error): " + relay.error.message };
    }
    return { status: "fail", detail: "expected blocked but command succeeded — update corpus/allowlist docs" };
  }
  if (!redis.ok || !relay.ok) {
    if (!redis.ok && !relay.ok) {
      const rp = errorPrefix(redis.error);
      const lp = errorPrefix(relay.error);
      if (rp === lp || vector.compare === "error-prefix") {
        return { status: "pass", detail: "both error (" + rp + " / " + lp + ")" };
      }
      return { status: "fail", detail: "error prefix differs: redis=" + rp + " redrelay=" + lp };
    }
    if (!relay.ok && isBlockedError(relay.error)) {
      return { status: "fail", detail: "supported command blocked by gate: " + relay.error.message };
    }
    return {
      status: "fail",
      detail: "one side errored: redis=" + (redis.ok ? "ok" : redis.error.message)
        + " redrelay=" + (relay.ok ? "ok" : relay.error.message),
    };
  }
  let a = normalize(redis.value);
  let b = normalize(relay.value);
  if (vector.compare === "scan") {
    // [cursor, [items...]] — cursor values legitimately differ; compare items
    a = Array.isArray(a) && Array.isArray(a[1]) ? a[1].slice().sort() : a;
    b = Array.isArray(b) && Array.isArray(b[1]) ? b[1].slice().sort() : b;
  }
  if (vector.compare === "sorted" && Array.isArray(a) && Array.isArray(b)) {
    a = a.slice().sort();
    b = b.slice().sort();
  }
  if (vector.compare === "tolerance"
      && typeof a === "number" && typeof b === "number") {
    const tol = Math.max(2, Math.abs(a) * 0.05);
    return Math.abs(a - b) <= tol
      ? { status: "pass", detail: a + " ~= " + b }
      : { status: "fail", detail: "numeric differs: redis=" + a + " redrelay=" + b };
  }
  return deepEqual(a, b)
    ? { status: "pass", detail: "" }
    : { status: "fail", detail: "reply differs: redis=" + JSON.stringify(a)
        + " redrelay=" + JSON.stringify(b) };
}

module.exports = { normalize, compare, isBlockedError, errorPrefix };
