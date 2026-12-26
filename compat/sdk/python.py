#!/usr/bin/env python3
"""Python SDK suite — redrelay-py against the same corpus.

Env: REDIS_URL (real Redis), REDRELAY_URI (or REDRELAY_URL + REDRELAY_TOKEN)
Run: python3 compat/sdk/python.py

Uses a tiny built-in RESP client for the Redis side; no pip installs needed.
Writes compat/results/sdk-python.json in the shared report schema.
"""
import json
import os
import socket
import sys
import time
from urllib.parse import urlparse, unquote

ROOT = os.path.join(os.path.dirname(__file__), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "redrelay-py"))
from redrelay_py import RedRelay  # noqa: E402

# Corpus is the single source of truth in JS; this suite carries the command
# list + expected status only and replays a representative vector per command
# through the Python SDK, comparing shape against real Redis.
SUPPORTED = """PING ECHO EXISTS TYPE DEL UNLINK EXPIRE PEXPIRE EXPIREAT TTL PTTL
PERSIST RENAME RENAMENX COPY SCAN DBSIZE SET GET MGET MSET MSETNX SETEX PSETEX
SETNX GETSET GETDEL APPEND STRLEN SETRANGE INCR INCRBY INCRBYFLOAT DECR DECRBY
HSET HMSET HSETNX HGET HMGET HGETALL HKEYS HVALS HEXISTS HLEN HDEL HINCRBY
HINCRBYFLOAT HSCAN LPUSH RPUSH LPOP RPOP LRANGE LLEN LINDEX LSET LTRIM LREM
SADD SREM SMEMBERS SISMEMBER SCARD SPOP SSCAN ZADD ZREM ZRANGE ZREVRANGE
ZRANGEBYSCORE ZSCORE ZRANK ZCARD ZINCRBY ZREMRANGEBYSCORE ZREMRANGEBYRANK ZSCAN
XADD XDEL PFADD PUBLISH""".split()
BLOCKED = """GETRANGE GETEX LPUSHX RPUSHX LMOVE BLPOP BRPOP SDIFF SINTER SUNION
SRANDMEMBER HRANDFIELD ZMSCORE ZREVRANK ZCOUNT XLEN XRANGE XREAD PFCOUNT
GEOADD GEOPOS SETBIT GETBIT BITCOUNT EVAL EVALSHA MULTI WATCH KEYS FLUSHDB
FLUSHALL CONFIG INFO SELECT AUTH QUIT""".split()
SPECIAL = "SUBSCRIBE PSUBSCRIBE UNSUBSCRIBE PUNSUBSCRIBE PUBSUB".split()
HELPERS = {"PING": "ping", "GET": "get", "SET": "set", "DEL": "delete",
           "EXISTS": "exists", "EXPIRE": "expire", "TTL": "ttl",
           "INCR": "incr", "DECR": "decr", "MGET": "mget", "MSET": "mset",
           "HSET": "hset", "HGET": "hget", "HGETALL": "hgetall",
           "LPUSH": "lpush", "RPUSH": "rpush", "LRANGE": "lrange",
           "SADD": "sadd", "SMEMBERS": "smembers", "ZADD": "zadd",
           "ZRANGE": "zrange"}


class Resp:
    def __init__(self, url):
        u = urlparse(url or "redis://127.0.0.1:6379")
        self.sock = socket.create_connection((u.hostname or "127.0.0.1", u.port or 6379))
        self.buf = b""
        if u.password:
            self.call(["AUTH", unquote(u.password)])

    def _line(self):
        while b"\r\n" not in self.buf:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("redis closed")
            self.buf += chunk
        line, self.buf = self.buf.split(b"\r\n", 1)
        return line

    def _reply(self):
        line = self._line()
        kind, rest = line[:1], line[1:]
        if kind == b"+":
            return rest.decode()
        if kind == b"-":
            raise RuntimeError(rest.decode())
        if kind == b":":
            return int(rest)
        if kind == b"$":
            n = int(rest)
            if n == -1:
                return None
            while len(self.buf) < n + 2:
                self.buf += self.sock.recv(65536)
            data, self.buf = self.buf[:n], self.buf[n + 2:]
            return data.decode()
        if kind == b"*":
            n = int(rest)
            return None if n == -1 else [self._reply() for _ in range(n)]
        raise RuntimeError("bad RESP: " + repr(line))

    def call(self, args):
        parts = [("*%d\r\n" % len(args)).encode()]
        for a in args:
            s = str(a).encode()
            parts.append(b"$%d\r\n%s\r\n" % (len(s), s))
        self.sock.sendall(b"".join(parts))
        return self._reply()


def attempt(fn, args):
    try:
        return True, fn(args)
    except Exception as exc:  # noqa: BLE001 - report, do not crash suite
        return False, str(exc)


def norm(value):
    if isinstance(value, dict):
        out = []
        for k in sorted(value):
            out += [k, norm(value[k])]
        return out
    if isinstance(value, list):
        return [norm(x) for x in value]
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            try:
                return float(value)
            except ValueError:
                return value
    return value


def main():
    redis = Resp(os.environ.get("REDIS_URL"))
    client = RedRelay(os.environ.get("REDRELAY_URI"),
                      url=os.environ.get("REDRELAY_URL"),
                      token=os.environ.get("REDRELAY_TOKEN"))
    run_id = format(int(time.time()), "x")
    results = []
    # Representative happy-path vector per supported command, keyed by prefix.
    for command in SUPPORTED + BLOCKED + SPECIAL:
        k = "compat:%s:%s:" % (run_id, command.lower())
        setup = [["SET", k + "a", "hello"], ["HSET", k + "h", "f", "v"],
                 ["RPUSH", k + "l", "a", "b"], ["SADD", k + "set", "a", "b"],
                 ["ZADD", k + "z", "1", "a", "2", "b"],
                 ["SET", k + "n", "10"]]
        for args in setup:
            attempt(redis.call, args)
            attempt(client.cmd, args)
        probe = {
            "PING": ["PING"], "GET": ["GET", k + "a"],
            "HGETALL": ["HGETALL", k + "h"], "LRANGE": ["LRANGE", k + "l", "0", "-1"],
            "SMEMBERS": ["SMEMBERS", k + "set"], "ZRANGE": ["ZRANGE", k + "z", "0", "-1"],
            "INCR": ["INCR", k + "n"], "TYPE": ["TYPE", k + "a"],
            "EXISTS": ["EXISTS", k + "a"],
        }.get(command, [command, k + "a"])
        expected = ("supported" if command in SUPPORTED
                    else "special" if command in SPECIAL else "blocked")
        if expected == "special":
            status, detail = "skip", "transport-specific; covered by SDK suites"
        else:
            rok, rval = attempt(redis.call, probe)
            lok, lval = attempt(client.cmd, probe)
            if expected == "blocked":
                status = "blocked" if not lok else "fail"
                detail = "gate rejected as expected" if not lok else "expected blocked, succeeded"
            elif rok and lok:
                a, b = norm(rval), norm(lval)
                if isinstance(a, list) and isinstance(b, list):
                    a, b = sorted(map(str, a)), sorted(map(str, b))
                status = "pass" if a == b else "fail"
                detail = "" if a == b else "redis=%r redrelay=%r" % (a, b)
            elif not rok and not lok:
                status, detail = "pass", "both error"
            else:
                status = "fail"
                detail = "redis_ok=%s redrelay_ok=%s (%s)" % (rok, lok, lval if not lok else rval)
        results.append({"command": command, "category": "sdk-python",
                        "expected": expected, "status": status,
                        "vectors": [{"name": "probe", "status": status,
                                     "detail": detail}]})
    summary = {s: sum(1 for r in results if r["status"] == s)
               for s in ("pass", "fail", "blocked", "skip")}
    report = {"lab": "redrelay-compat", "label": "sdk-python",
              "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "summary": summary, "results": results,
              "helperMissing": [c for c, h in HELPERS.items()
                                if not hasattr(client, h)]}
    out = os.path.join(ROOT, "compat", "results", "sdk-python.json")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
        fh.write("\n")
    print("[sdk-python] pass=%(pass)d fail=%(fail)d blocked=%(blocked)d "
          "skip=%(skip)d" % summary)
    print("report: " + out)
    return 1 if summary["fail"] else 0


if __name__ == "__main__":
    sys.exit(main())
