"use strict";

// Bounded per-node & global LRU read cache for opt-in consistency="fast" (<5ms Hub reads).
// Prevents stale late GETs from overwriting newer writes using per-key monotonic write versions.

// Clone array/object values so caller mutation (on the way in or out) can
// never corrupt the cached entry. Primitives are returned as-is.
function cloneCacheValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof structuredClone === "function") {
    try { return structuredClone(value); } catch { /* fall through to JSON */ }
  }
  try { return JSON.parse(JSON.stringify(value)); } catch { return value; }
}

class HubHotCache {
  constructor(opts) {
    const o = opts || {};
    this.maxKeysPerNode = Number(o.maxKeysPerNode || 1000);
    this.maxValueBytes = Number(o.maxValueBytes || 64 * 1024);
    this.maxTotalBytes = Number(o.maxTotalBytes || 16 * 1024 * 1024); // 16MB hard global cap
    this.defaultTtlMs = Number(o.defaultTtlMs || 15000);
    this.nodes = new Map();
    this.baseKeyIndex = new Map(); // "nodeId:db:baseKey" -> Set<cacheKey>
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
        if (oldestVal && oldestVal.baseKey) this._untrackBaseIndex(nid, oldestVal.db, oldestVal.baseKey, oldestKey);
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
      if (entry.baseKey) this._untrackBaseIndex(nodeId, entry.db, entry.baseKey, k);
      this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
      this.stats.misses++;
      return { hit: false };
    }
    m.delete(k);
    m.set(k, entry);
    this.stats.hits++;
    return { hit: true, value: cloneCacheValue(entry.value), version: entry.version };
  }

  _baseKeyFromCacheKey(key) {
    const s = String(key);
    const sep = s.indexOf("\u001f");
    return sep >= 0 ? s.slice(0, sep) : s;
  }

  _trackBaseIndex(nodeId, db, baseKey, cacheKey) {
    const ik = this._genKey(nodeId, db, baseKey);
    let set = this.baseKeyIndex.get(ik);
    if (!set) { set = new Set(); this.baseKeyIndex.set(ik, set); }
    set.add(cacheKey);
  }

  _untrackBaseIndex(nodeId, db, baseKey, cacheKey) {
    const ik = this._genKey(nodeId, db, baseKey);
    const set = this.baseKeyIndex.get(ik);
    if (!set) return;
    set.delete(cacheKey);
    if (!set.size) this.baseKeyIndex.delete(ik);
  }

  set(nodeId, db, key, value, ttlMs, expectedGen) {
    if (value === undefined) return false;
    const baseKey = this._baseKeyFromCacheKey(key);
    if (expectedGen !== undefined && this.getGeneration(nodeId, db, baseKey) !== expectedGen) {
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
      if (oldestVal && oldestVal.baseKey) this._untrackBaseIndex(nodeId, oldestVal.db, oldestVal.baseKey, oldestKey);
      this.totalBytes = Math.max(0, this.totalBytes - ((oldestVal && oldestVal.bytes) || 0));
      this.stats.evictions++;
    }

    this._evictGlobalIfNeeded(sz);
    // Global eviction may have emptied+unregistered this node's map; re-register
    // it or the entry below would be written into an orphaned map and lost.
    if (this.nodes.get(nodeId) !== m) this.nodes.set(nodeId, m);
    const effectiveTtl = Math.max(250, Math.min(this.defaultTtlMs, Number(ttlMs || this.defaultTtlMs)));
    const version = (prev ? prev.version : 0) + 1;
    m.set(k, { value: cloneCacheValue(value), version, bytes: sz, db, baseKey, expiresAt: Date.now() + effectiveTtl });
    this._trackBaseIndex(nodeId, db, baseKey, k);
    this.totalBytes += sz;
    return true;
  }

  invalidateKeys(nodeId, db, keys) {
    if (!Array.isArray(keys)) return;
    const m = this.nodes.get(nodeId);
    for (const rawKey of keys) {
      const baseKey = this._baseKeyFromCacheKey(rawKey);
      this.bumpGeneration(nodeId, db, baseKey);
      if (m) {
        const directK = this._key(db, baseKey);
        const ik = this._genKey(nodeId, db, baseKey);
        const derived = this.baseKeyIndex.get(ik);
        const toDelete = derived ? Array.from(derived) : [];
        if (!toDelete.includes(directK)) toDelete.push(directK);
        for (const ck of toDelete) {
          const entry = m.get(ck);
          if (entry) {
            m.delete(ck);
            this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
            this.stats.invalidations++;
          }
        }
        this.baseKeyIndex.delete(ik);
      }
    }
  }

  invalidateDb(nodeId, db) {
    const m = this.nodes.get(nodeId);
    if (!m) {
      const indexPfx = nodeId + ":" + db + ":";
      for (const ik of Array.from(this.baseKeyIndex.keys())) {
        if (ik.startsWith(indexPfx)) this.baseKeyIndex.delete(ik);
      }
      return;
    }
    const pfx = db + ":";
    const bumpedBaseKeys = new Set();
    for (const [k, entry] of Array.from(m.entries())) {
      if (k.startsWith(pfx)) {
        // Bump the BASE key generation (strip any \u001f derived suffix) so a
        // late read that started before invalidation cannot repopulate a
        // derived entry (set() checks the base-key generation).
        const baseKey = entry.baseKey || this._baseKeyFromCacheKey(k.slice(pfx.length));
        if (!bumpedBaseKeys.has(baseKey)) {
          bumpedBaseKeys.add(baseKey);
          this.bumpGeneration(nodeId, db, baseKey);
        }
        m.delete(k);
        this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
        this.stats.invalidations++;
      }
    }
    // Drop baseKeyIndex entries for this node+db so the index cannot leak or
    // point at deleted cache keys.
    const indexPfx = nodeId + ":" + db + ":";
    for (const ik of Array.from(this.baseKeyIndex.keys())) {
      if (ik.startsWith(indexPfx)) this.baseKeyIndex.delete(ik);
    }
  }

  invalidateNode(nodeId) {
    const m = this.nodes.get(nodeId);
    if (!m) {
      const indexPfx = nodeId + ":";
      for (const ik of Array.from(this.baseKeyIndex.keys())) {
        if (ik.startsWith(indexPfx)) this.baseKeyIndex.delete(ik);
      }
      return;
    }
    const bumped = new Set();
    for (const entry of m.values()) {
      this.totalBytes = Math.max(0, this.totalBytes - (entry.bytes || 0));
      // Bump every cached base key's generation so in-flight reads started
      // before invalidation cannot repopulate stale values afterwards.
      if (entry.baseKey) {
        const gk = entry.db + ":" + entry.baseKey;
        if (!bumped.has(gk)) {
          bumped.add(gk);
          this.bumpGeneration(nodeId, entry.db, entry.baseKey);
        }
      }
    }
    this.nodes.delete(nodeId);
    const indexPfx = nodeId + ":";
    for (const ik of Array.from(this.baseKeyIndex.keys())) {
      if (ik.startsWith(indexPfx)) this.baseKeyIndex.delete(ik);
    }
    this.stats.invalidations++;
  }

  getStats() {
    let totalKeys = 0;
    for (const m of this.nodes.values()) totalKeys += m.size;
    return { ...this.stats, totalBytes: this.totalBytes, maxTotalBytes: this.maxTotalBytes, cachedNodes: this.nodes.size, cachedKeys: totalKeys };
  }
}

module.exports = { HubHotCache };
