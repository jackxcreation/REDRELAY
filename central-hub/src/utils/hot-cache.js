"use strict";

// Bounded per-node & global LRU read cache for opt-in consistency="fast" (<5ms Hub reads).
// Prevents stale late GETs from overwriting newer writes using per-key monotonic write versions.
class HubHotCache {
  constructor(opts) {
    const o = opts || {};
    this.maxKeysPerNode = Number(o.maxKeysPerNode || 1000);
    this.maxValueBytes = Number(o.maxValueBytes || 64 * 1024);
    this.maxTotalBytes = Number(o.maxTotalBytes || 16 * 1024 * 1024); // 16MB hard global cap
    this.defaultTtlMs = Number(o.defaultTtlMs || 15000);
    this.nodes = new Map();
    this.writeGenerations = new Map(); // "nodeId:db:key" -> monotonic integer
    this.totalBytes = 0;
    this.stats = { hits: 0, misses: 0, invalidations: 0, staleSkips: 0, evictions: 0 };
  }

  _nodeMap(nodeId) {
    let m = this.nodes.get(nodeId);
    if (!m) { m = new Map(); this.nodes.set(nodeId, m); }
    return m;
  }

  _key(db, key) { return db + ":" + String(key); }
  _genKey(nodeId, db, key) { return nodeId + ":" + db + ":" + String(key); }

  getGeneration(nodeId, db, key) {
    return this.writeGenerations.get(this._genKey(nodeId, db, key)) || 0;
  }

  bumpGeneration(nodeId, db, key) {
    const gk = this._genKey(nodeId, db, key);
    const next = (this.writeGenerations.get(gk) || 0) + 1;
    this.writeGenerations.set(gk, next);
    if (this.writeGenerations.size > 20000) {
      const oldest = this.writeGenerations.keys().next().value;
      this.writeGenerations.delete(oldest);
    }
    return next;
  }

  _evictGlobalIfNeeded(incomingBytes) {
    while (this.totalBytes + incomingBytes > this.maxTotalBytes && this.nodes.size > 0) {
      let evicted = false;
      for (const [nid, m] of this.nodes.entries()) {
        if (!m.size) { this.nodes.delete(nid); continue; }
        const oldestKey = m.keys().next().value;
        const oldestVal = m.get(oldestKey);
        m.delete(oldestKey);
        this.totalBytes = Math.max(0, this.totalBytes - ((oldestVal && oldestVal.bytes) || 0));
        this.stats.evictions++;
        evicted = true;
        if (!m.size) this.nodes.delete(nid);
        break;
      }
      if (!evicted) break;
    }
  }

  get(nodeId, db, key) {
    const m = this.nodes.get(nodeId);
    if (!m) { this.stats.misses++; return { hit: false }; }
    const k = this._key(db, key);
    const entry = m.get(k);
    if (!entry) { this.stats.misses++; return { hit: false }; }
    if (Date.now() > entry.expiresAt) {
      m.delete(k);
      this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
      this.stats.misses++;
      return { hit: false };
    }
    m.delete(k);
    m.set(k, entry);
    this.stats.hits++;
    return { hit: true, value: entry.value, version: entry.version };
  }

  set(nodeId, db, key, value, ttlMs, expectedGen) {
    if (value === undefined) return false;
    // Prevent a stale late GET response from overwriting a newer concurrent SET/DEL!
    if (expectedGen !== undefined && this.getGeneration(nodeId, db, key) !== expectedGen) {
      this.stats.staleSkips++;
      return false;
    }
    const sz = value === null ? 4 : Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
    if (sz > this.maxValueBytes) return false;

    const m = this._nodeMap(nodeId);
    const k = this._key(db, key);
    const prev = m.get(k);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - (prev.bytes || 0));
      m.delete(k);
    } else if (m.size >= this.maxKeysPerNode) {
      const oldestKey = m.keys().next().value;
      const oldestVal = m.get(oldestKey);
      m.delete(oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - ((oldestVal && oldestVal.bytes) || 0));
      this.stats.evictions++;
    }

    this._evictGlobalIfNeeded(sz);
    const effectiveTtl = Math.max(250, Math.min(this.defaultTtlMs, Number(ttlMs || this.defaultTtlMs)));
    const version = (prev ? prev.version : 0) + 1;
    m.set(k, { value, version, bytes: sz, expiresAt: Date.now() + effectiveTtl });
    this.totalBytes += sz;
    return true;
  }

  invalidateKeys(nodeId, db, keys) {
    if (!Array.isArray(keys)) return;
    const m = this.nodes.get(nodeId);
    for (const key of keys) {
      this.bumpGeneration(nodeId, db, key);
      if (m) {
        const k = this._key(db, key);
        const entry = m.get(k);
        if (entry) {
          m.delete(k);
          this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
          this.stats.invalidations++;
        }
      }
    }
  }

  invalidateDb(nodeId, db) {
    const m = this.nodes.get(nodeId);
    if (!m) return;
    const pfx = db + ":";
    for (const [k, entry] of Array.from(m.entries())) {
      if (k.startsWith(pfx)) {
        const rawKey = k.slice(pfx.length);
        this.bumpGeneration(nodeId, db, rawKey);
        m.delete(k);
        this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
        this.stats.invalidations++;
      }
    }
  }

  invalidateNode(nodeId) {
    const m = this.nodes.get(nodeId);
    if (!m) return;
    for (const entry of m.values()) {
      this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
    }
    this.nodes.delete(nodeId);
    this.stats.invalidations++;
  }

  getStats() {
    let totalKeys = 0;
    for (const m of this.nodes.values()) totalKeys += m.size;
    return { ...this.stats, totalBytes: this.totalBytes, maxTotalBytes: this.maxTotalBytes, cachedNodes: this.nodes.size, cachedKeys: totalKeys };
  }
}

module.exports = { HubHotCache };
