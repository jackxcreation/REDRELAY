"use strict";

// Bounded per-node LRU read cache for opt-in consistency="fast" (<5ms Hub reads).
// Trade-off: in-memory per Hub instance (clears on Hub restart). Default consistency remains "strong".
class HubHotCache {
  constructor(opts) {
    const o = opts || {};
    this.maxKeysPerNode = Number(o.maxKeysPerNode || 1000);
    this.maxValueBytes = Number(o.maxValueBytes || 64 * 1024);
    this.defaultTtlMs = Number(o.defaultTtlMs || 15000);
    // Map<nodeId, Map<dbKey, { value, expiresAt, version }>>
    this.nodes = new Map();
    this.stats = { hits: 0, misses: 0, invalidations: 0 };
  }

  _nodeMap(nodeId) {
    let m = this.nodes.get(nodeId);
    if (!m) { m = new Map(); this.nodes.set(nodeId, m); }
    return m;
  }

  _key(db, key) { return db + ":" + String(key); }

  get(nodeId, db, key) {
    const m = this.nodes.get(nodeId);
    if (!m) { this.stats.misses++; return { hit: false }; }
    const k = this._key(db, key);
    const entry = m.get(k);
    if (!entry) { this.stats.misses++; return { hit: false }; }
    if (Date.now() > entry.expiresAt) {
      m.delete(k);
      this.stats.misses++;
      return { hit: false };
    }
    // LRU touch
    m.delete(k);
    m.set(k, entry);
    this.stats.hits++;
    return { hit: true, value: entry.value, version: entry.version };
  }

  set(nodeId, db, key, value, ttlMs) {
    if (value === undefined) return;
    const sz = value === null ? 4 : Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
    if (sz > this.maxValueBytes) return;
    const m = this._nodeMap(nodeId);
    const k = this._key(db, key);
    const prev = m.get(k);
    const version = (prev ? prev.version : 0) + 1;
    if (m.has(k)) m.delete(k);
    else if (m.size >= this.maxKeysPerNode) {
      const oldest = m.keys().next().value;
      m.delete(oldest);
    }
    m.set(k, { value, version, expiresAt: Date.now() + Number(ttlMs || this.defaultTtlMs) });
  }

  invalidateKeys(nodeId, db, keys) {
    const m = this.nodes.get(nodeId);
    if (!m || !Array.isArray(keys)) return;
    for (const key of keys) {
      if (m.delete(this._key(db, key))) this.stats.invalidations++;
    }
  }

  invalidateDb(nodeId, db) {
    const m = this.nodes.get(nodeId);
    if (!m) return;
    const pfx = db + ":";
    for (const k of Array.from(m.keys())) {
      if (k.startsWith(pfx)) { m.delete(k); this.stats.invalidations++; }
    }
  }

  invalidateNode(nodeId) {
    if (this.nodes.delete(nodeId)) this.stats.invalidations++;
  }

  getStats() {
    let totalKeys = 0;
    for (const m of this.nodes.values()) totalKeys += m.size;
    return { ...this.stats, cachedNodes: this.nodes.size, cachedKeys: totalKeys };
  }
}

module.exports = { HubHotCache };
