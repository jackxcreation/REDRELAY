"use strict";

const { RedRelayClient } = require("./client");

class RedRelayBatchBuilder {
  constructor(adapter, atomic) {
    this.adapter = adapter;
    this.atomic = Boolean(atomic);
    this.commands = [];
  }

  call(cmd, ...args) {
    this.commands.push([String(cmd).toUpperCase(), ...args.map(String)]);
    return this;
  }

  get(k) { return this.call("GET", k); }
  set(k, v, ...rest) { return this.call("SET", k, v, ...rest); }
  del(...keys) { return this.call("DEL", ...keys); }
  incr(k) { return this.call("INCR", k); }
  decr(k) { return this.call("DECR", k); }
  expire(k, s) { return this.call("EXPIRE", k, s); }
  hget(k, f) { return this.call("HGET", k, f); }
  hset(k, f, v) { return this.call("HSET", k, f, v); }
  lpush(k, ...vals) { return this.call("LPUSH", k, ...vals); }
  rpush(k, ...vals) { return this.call("RPUSH", k, ...vals); }
  sadd(k, ...members) { return this.call("SADD", k, ...members); }

  async exec() {
    await this.adapter._ensureConnected();
    const out = this.atomic
      ? await this.adapter.client.multi(this.commands)
      : await this.adapter.client.pipeline(this.commands);
    // Return exact ioredis [err, result] tuple format!
    return (out.results || []).map((val) => {
      if (val && typeof val === "object" && val.ok === false && val.error) {
        return [new Error(val.error), null];
      }
      return [null, val];
    });
  }
}

class RedRelayIORedis {
  constructor(opts) {
    this.client = opts instanceof RedRelayClient ? opts : new RedRelayClient(opts);
    this._readyPromise = null;
  }

  async _ensureConnected() {
    if (this.client.connected) return;
    if (!this._readyPromise) {
      this._readyPromise = this.client.connect().finally(() => { this._readyPromise = null; });
    }
    await this._readyPromise;
  }

  async call(cmd, ...args) {
    await this._ensureConnected();
    return (await this.client.cmd([String(cmd).toUpperCase(), ...args.map(String)])).result;
  }

  ping() { return this.call("PING"); }
  get(key) { return this.call("GET", key); }
  set(key, val, ...extra) { return this.call("SET", key, val, ...extra); }
  del(...keys) { return this.call("DEL", ...keys); }
  exists(...keys) { return this.call("EXISTS", ...keys); }
  expire(key, sec) { return this.call("EXPIRE", key, sec); }
  ttl(key) { return this.call("TTL", key); }
  incr(key) { return this.call("INCR", key); }
  decr(key) { return this.call("DECR", key); }
  mget(...keys) { return this.call("MGET", ...keys); }
  mset(...args) {
    if (args.length === 1 && args[0] && typeof args[0] === "object") {
      const flat = [];
      for (const [k, v] of Object.entries(args[0])) flat.push(k, v);
      return this.call("MSET", ...flat);
    }
    return this.call("MSET", ...args);
  }
  hget(key, field) { return this.call("HGET", key, field); }
  hset(key, fieldOrObj, val) {
    if (fieldOrObj && typeof fieldOrObj === "object") {
      const flat = [];
      for (const [k, v] of Object.entries(fieldOrObj)) flat.push(k, v);
      return this.call("HSET", key, ...flat);
    }
    return this.call("HSET", key, fieldOrObj, val);
  }
  hgetall(key) { return this.call("HGETALL", key); }
  hdel(key, ...fields) { return this.call("HDEL", key, ...fields); }
  lpush(key, ...vals) { return this.call("LPUSH", key, ...vals); }
  rpush(key, ...vals) { return this.call("RPUSH", key, ...vals); }
  lrange(key, start, stop) { return this.call("LRANGE", key, start, stop); }
  sadd(key, ...members) { return this.call("SADD", key, ...members); }
  smembers(key) { return this.call("SMEMBERS", key); }
  zadd(key, ...args) { return this.call("ZADD", key, ...args); }
  zrange(key, start, stop, ...rest) { return this.call("ZRANGE", key, start, stop, ...rest); }

  pipeline() { return new RedRelayBatchBuilder(this, false); }
  multi() { return new RedRelayBatchBuilder(this, true); }

  getLatencyMetrics() { return this.client.getLatencyMetrics(); }
  disconnect() { this.client.close(); }
  async quit() { this.client.close(); return "OK"; }
}

module.exports = { RedRelayIORedis };
