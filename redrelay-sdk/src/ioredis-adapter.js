"use strict";

const { EventEmitter } = require("events");
const { RedRelayClient } = require("./client");

function flattenRedisArgs(args) {
  const out = [];
  for (const a of args) {
    if (Array.isArray(a)) {
      for (const item of a) out.push(item === undefined || item === null ? "" : String(item));
    } else {
      // v9.4: null/undefined become "" (ioredis-ish) instead of being dropped,
      // which would shift every following argument into the wrong position.
      out.push(a === undefined || a === null ? "" : String(a));
    }
  }
  return out;
}

// ioredis hgetall resolves to an object; the wire result is a flat
// [field, value, field, value, ...] array. Pass objects through unchanged.
function hgetallToObject(result) {
  if (!Array.isArray(result)) return result;
  const obj = {};
  for (let i = 0; i < result.length; i += 2) {
    obj[String(result[i])] = i + 1 < result.length ? result[i + 1] : "";
  }
  return obj;
}

class RedRelayBatchBuilder {
  constructor(adapter, atomic) {
    this.adapter = adapter;
    this.atomic = Boolean(atomic);
    this.commands = [];
  }

  call(cmd, ...args) {
    this.commands.push([String(cmd).toUpperCase(), ...flattenRedisArgs(args)]);
    return this;
  }

  get(k) { return this.call("GET", k); }
  set(k, v, ...rest) { return this.call("SET", k, v, ...rest); }
  setex(k, s, v) { return this.call("SETEX", k, s, v); }
  del(...keys) { return this.call("DEL", ...keys); }
  unlink(...keys) { return this.call("UNLINK", ...keys); }
  incr(k) { return this.call("INCR", k); }
  incrby(k, n) { return this.call("INCRBY", k, n); }
  decr(k) { return this.call("DECR", k); }
  expire(k, s) { return this.call("EXPIRE", k, s); }
  hget(k, f) { return this.call("HGET", k, f); }
  hset(k, f, v) { return this.call("HSET", k, f, v); }
  hincrby(k, f, n) { return this.call("HINCRBY", k, f, n); }
  ttl(k) { return this.call("TTL", k); }
  pttl(k) { return this.call("PTTL", k); }
  persist(k) { return this.call("PERSIST", k); }
  exists(...keys) { return this.call("EXISTS", ...keys); }
  type(k) { return this.call("TYPE", k); }
  mget(...keys) { return this.call("MGET", ...keys); }
  hdel(k, ...fields) { return this.call("HDEL", k, ...fields); }
  hgetall(k) { return this.call("HGETALL", k); }
  hlen(k) { return this.call("HLEN", k); }
  lpush(k, ...vals) { return this.call("LPUSH", k, ...vals); }
  rpush(k, ...vals) { return this.call("RPUSH", k, ...vals); }
  lrange(k, start, stop) { return this.call("LRANGE", k, start, stop); }
  llen(k) { return this.call("LLEN", k); }
  sadd(k, ...members) { return this.call("SADD", k, ...members); }
  srem(k, ...members) { return this.call("SREM", k, ...members); }
  smembers(k) { return this.call("SMEMBERS", k); }
  scard(k) { return this.call("SCARD", k); }
  zadd(k, ...args) { return this.call("ZADD", k, ...args); }
  zrange(k, start, stop, ...rest) { return this.call("ZRANGE", k, start, stop, ...rest); }
  zrem(k, ...members) { return this.call("ZREM", k, ...members); }
  zcard(k) { return this.call("ZCARD", k); }

  async exec() {
    // v9.4: drain the queue up-front so a second exec() (or a retry after a
    // failure) never re-sends the same commands.
    const commands = this.commands;
    this.commands = [];
    if (!commands.length) return [];
    await this.adapter._ensureConnected();
    const out = this.atomic
      ? await this.adapter.client.multi(commands)
      : await this.adapter.client.pipeline(commands);
    return (out.results || []).map((val, idx) => {
      if (val && typeof val === "object" && val.ok === false && val.error) {
        return [new Error(val.error), null];
      }
      if (commands[idx] && commands[idx][0] === "HGETALL") return [null, hgetallToObject(val)];
      return [null, val];
    });
  }
}

class RedRelayIORedis extends EventEmitter {
  constructor(opts, extraOpts) {
    super();
    // autoPipeline defaults ON inside RedRelayClient (v9.4); explicit
    // autoPipeline:false in opts/extraOpts or the URI is passed through as-is.
    if (opts instanceof RedRelayClient) {
      this.client = opts;
    } else if (typeof opts === "string") {
      this.client = new RedRelayClient(Object.assign({ uri: opts }, extraOpts || {}));
    } else {
      this.client = new RedRelayClient(opts);
    }
    this._readyPromise = null;
    if (typeof this.client.on === "function") {
      this.client.on("notice", (n) => this.emit("notice", n));
      this.client.on("revoked", (r) => this.emit("revoked", r));
      this.client.on("disconnected", (d) => this.emit("disconnected", d));
      this.client.on("message", (ch, msg) => this.emit("message", ch, msg));
      this.client.on("pmessage", (pat, ch, msg) => this.emit("pmessage", pat, ch, msg));
    }
  }

  async _ensureConnected() {
    if (this.client.connected) return;
    if (!this._readyPromise) {
      this._readyPromise = this.client.connect()
        .then(() => { this.emit("connect"); this.emit("ready"); })
        .catch((err) => { if (this.listenerCount("error") > 0) this.emit("error", err); throw err; })
        .finally(() => { this._readyPromise = null; });
    }
    await this._readyPromise;
  }

  async call(cmd, ...args) {
    await this._ensureConnected();
    return (await this.client.cmd([String(cmd).toUpperCase(), ...flattenRedisArgs(args)])).result;
  }

  ping() { return this.call("PING"); }
  get(key) { return this.call("GET", key); }
  getdel(key) { return this.call("GETDEL", key); }
  set(key, val, ...extra) { return this.call("SET", key, val, ...extra); }
  setex(key, sec, val) { return this.call("SETEX", key, sec, val); }
  psetex(key, ms, val) { return this.call("PSETEX", key, ms, val); }
  setnx(key, val) { return this.call("SETNX", key, val); }
  del(...keys) { return this.call("DEL", ...keys); }
  unlink(...keys) { return this.call("UNLINK", ...keys); }
  exists(...keys) { return this.call("EXISTS", ...keys); }
  expire(key, sec) { return this.call("EXPIRE", key, sec); }
  ttl(key) { return this.call("TTL", key); }
  pttl(key) { return this.call("PTTL", key); }
  persist(key) { return this.call("PERSIST", key); }
  incr(key) { return this.call("INCR", key); }
  incrby(key, amount) { return this.call("INCRBY", key, amount); }
  decr(key) { return this.call("DECR", key); }
  mget(...keys) { return this.call("MGET", ...keys); }
  mset(...args) {
    if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
      const flat = [];
      for (const [k, v] of Object.entries(args[0])) flat.push(k, v);
      return this.call("MSET", ...flat);
    }
    return this.call("MSET", ...args);
  }
  hget(key, field) { return this.call("HGET", key, field); }
  hmget(key, ...fields) { return this.call("HMGET", key, ...fields); }
  hset(key, fieldOrObj, val) {
    if (fieldOrObj && typeof fieldOrObj === "object" && !Array.isArray(fieldOrObj)) {
      const flat = [];
      for (const [k, v] of Object.entries(fieldOrObj)) flat.push(k, v);
      return this.call("HSET", key, ...flat);
    }
    return this.call("HSET", key, fieldOrObj, val);
  }
  hincrby(key, field, n) { return this.call("HINCRBY", key, field, n); }
  hincrbyfloat(key, field, n) { return this.call("HINCRBYFLOAT", key, field, n); }
  async hgetall(key) { return hgetallToObject(await this.call("HGETALL", key)); }
  hlen(key) { return this.call("HLEN", key); }
  hdel(key, ...fields) { return this.call("HDEL", key, ...fields); }
  lpush(key, ...vals) { return this.call("LPUSH", key, ...vals); }
  rpush(key, ...vals) { return this.call("RPUSH", key, ...vals); }
  lpop(key) { return this.call("LPOP", key); }
  rpop(key) { return this.call("RPOP", key); }
  llen(key) { return this.call("LLEN", key); }
  lrange(key, start, stop) { return this.call("LRANGE", key, start, stop); }
  sadd(key, ...members) { return this.call("SADD", key, ...members); }
  srem(key, ...members) { return this.call("SREM", key, ...members); }
  scard(key) { return this.call("SCARD", key); }
  sismember(key, member) { return this.call("SISMEMBER", key, member); }
  smembers(key) { return this.call("SMEMBERS", key); }
  zadd(key, ...args) { return this.call("ZADD", key, ...args); }
  zrem(key, ...members) { return this.call("ZREM", key, ...members); }
  zcard(key) { return this.call("ZCARD", key); }
  zscore(key, member) { return this.call("ZSCORE", key, member); }
  zrange(key, start, stop, ...rest) { return this.call("ZRANGE", key, start, stop, ...rest); }
  keys(pattern = "*") { return this.call("KEYS", pattern); }
  scan(cursor = 0, ...args) { return this.call("SCAN", cursor, ...args); }
  dbsize() { return this.call("DBSIZE"); }
  flushdb() { return this.call("FLUSHDB"); }
  info(section) { return section ? this.call("INFO", section) : this.call("INFO"); }

  publish(channel, message) { return this.call("PUBLISH", channel, message); }
  async subscribe(...channels) { await this._ensureConnected(); return this.client.subscribe(...channels); }
  async unsubscribe(...channels) { await this._ensureConnected(); return this.client.unsubscribe(...channels); }
  async psubscribe(...patterns) { await this._ensureConnected(); return this.client.psubscribe(...patterns); }
  async punsubscribe(...patterns) { await this._ensureConnected(); return this.client.punsubscribe(...patterns); }

  pipeline() { return new RedRelayBatchBuilder(this, false); }
  multi() { return new RedRelayBatchBuilder(this, true); }

  getLatencyMetrics() { return this.client.getLatencyMetrics(); }
  disconnect() { this.client.close(); this.emit("close"); }
  async quit() { this.client.close(); this.emit("close"); return "OK"; }
}

module.exports = { RedRelayIORedis, flattenRedisArgs, hgetallToObject };


