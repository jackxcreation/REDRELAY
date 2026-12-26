# RedRelay Compatibility Matrix

Generated 2026-12-26 by `compat/report/generate.js` — do not edit by hand.
✅ pass · ❌ fail · ⛔ blocked by gate (honest not-supported) · — skip/no data


| Command | Category | Redis 7 | Redis 8 | Status |
|---|---|---|---|---|
| `PING` | generic | — | — | not run yet |
| `ECHO` | generic | — | — | not run yet |
| `EXISTS` | generic | — | — | not run yet |
| `TYPE` | generic | — | — | not run yet |
| `DEL` | generic | — | — | not run yet |
| `UNLINK` | generic | — | — | not run yet |
| `EXPIRE` | generic | — | — | not run yet |
| `PEXPIRE` | generic | — | — | not run yet |
| `EXPIREAT` | generic | — | — | not run yet |
| `TTL` | generic | — | — | not run yet |
| `PTTL` | generic | — | — | not run yet |
| `PERSIST` | generic | — | — | not run yet |
| `RENAME` | generic | — | — | not run yet |
| `RENAMENX` | generic | — | — | not run yet |
| `COPY` | generic | — | — | not run yet |
| `SCAN` | generic | — | — | not run yet |
| `DBSIZE` | generic | — | — | not run yet |
| `SET` | string | — | — | not run yet |
| `GET` | string | — | — | not run yet |
| `MGET` | string | — | — | not run yet |
| `MSET` | string | — | — | not run yet |
| `MSETNX` | string | — | — | not run yet |
| `SETEX` | string | — | — | not run yet |
| `PSETEX` | string | — | — | not run yet |
| `SETNX` | string | — | — | not run yet |
| `GETSET` | string | — | — | not run yet |
| `GETDEL` | string | — | — | not run yet |
| `APPEND` | string | — | — | not run yet |
| `STRLEN` | string | — | — | not run yet |
| `SETRANGE` | string | — | — | not run yet |
| `INCR` | string | — | — | not run yet |
| `INCRBY` | string | — | — | not run yet |
| `INCRBYFLOAT` | string | — | — | not run yet |
| `DECR` | string | — | — | not run yet |
| `DECRBY` | string | — | — | not run yet |
| `HSET` | hash | — | — | not run yet |
| `HMSET` | hash | — | — | not run yet |
| `HSETNX` | hash | — | — | not run yet |
| `HGET` | hash | — | — | not run yet |
| `HMGET` | hash | — | — | not run yet |
| `HGETALL` | hash | — | — | not run yet |
| `HKEYS` | hash | — | — | not run yet |
| `HVALS` | hash | — | — | not run yet |
| `HEXISTS` | hash | — | — | not run yet |
| `HLEN` | hash | — | — | not run yet |
| `HDEL` | hash | — | — | not run yet |
| `HINCRBY` | hash | — | — | not run yet |
| `HINCRBYFLOAT` | hash | — | — | not run yet |
| `HSCAN` | hash | — | — | not run yet |
| `LPUSH` | list | — | — | not run yet |
| `RPUSH` | list | — | — | not run yet |
| `LPOP` | list | — | — | not run yet |
| `RPOP` | list | — | — | not run yet |
| `LRANGE` | list | — | — | not run yet |
| `LLEN` | list | — | — | not run yet |
| `LINDEX` | list | — | — | not run yet |
| `LSET` | list | — | — | not run yet |
| `LTRIM` | list | — | — | not run yet |
| `LREM` | list | — | — | not run yet |
| `SADD` | set | — | — | not run yet |
| `SREM` | set | — | — | not run yet |
| `SMEMBERS` | set | — | — | not run yet |
| `SISMEMBER` | set | — | — | not run yet |
| `SCARD` | set | — | — | not run yet |
| `SPOP` | set | — | — | not run yet |
| `SSCAN` | set | — | — | not run yet |
| `ZADD` | zset | — | — | not run yet |
| `ZREM` | zset | — | — | not run yet |
| `ZRANGE` | zset | — | — | not run yet |
| `ZREVRANGE` | zset | — | — | not run yet |
| `ZRANGEBYSCORE` | zset | — | — | not run yet |
| `ZSCORE` | zset | — | — | not run yet |
| `ZRANK` | zset | — | — | not run yet |
| `ZCARD` | zset | — | — | not run yet |
| `ZINCRBY` | zset | — | — | not run yet |
| `ZREMRANGEBYSCORE` | zset | — | — | not run yet |
| `ZREMRANGEBYRANK` | zset | — | — | not run yet |
| `ZSCAN` | zset | — | — | not run yet |
| `XADD` | stream | — | — | not run yet |
| `XDEL` | stream | — | — | not run yet |
| `PFADD` | hyperloglog | — | — | not run yet |
| `PUBLISH` | pubsub | — | — | not run yet |
| `SUBSCRIBE` | pubsub | — | — | transport-specific |
| `PSUBSCRIBE` | pubsub | — | — | transport-specific |
| `UNSUBSCRIBE` | pubsub | — | — | transport-specific |
| `PUNSUBSCRIBE` | pubsub | — | — | transport-specific |
| `PUBSUB` | pubsub | — | — | transport-specific |
| `GETRANGE` | string | — | — | not supported (by design) |
| `GETEX` | string | — | — | not supported (by design) |
| `LPUSHX` | list | — | — | not supported (by design) |
| `RPUSHX` | list | — | — | not supported (by design) |
| `LMOVE` | list | — | — | not supported (by design) |
| `BLPOP` | list | — | — | not supported (by design) |
| `BRPOP` | list | — | — | not supported (by design) |
| `SDIFF` | set | — | — | not supported (by design) |
| `SINTER` | set | — | — | not supported (by design) |
| `SUNION` | set | — | — | not supported (by design) |
| `SRANDMEMBER` | set | — | — | not supported (by design) |
| `HRANDFIELD` | hash | — | — | not supported (by design) |
| `ZMSCORE` | zset | — | — | not supported (by design) |
| `ZREVRANK` | zset | — | — | not supported (by design) |
| `ZCOUNT` | zset | — | — | not supported (by design) |
| `XLEN` | stream | — | — | not supported (by design) |
| `XRANGE` | stream | — | — | not supported (by design) |
| `XREAD` | stream | — | — | not supported (by design) |
| `PFCOUNT` | hyperloglog | — | — | not supported (by design) |
| `GEOADD` | geo | — | — | not supported (by design) |
| `GEOPOS` | geo | — | — | not supported (by design) |
| `SETBIT` | bitmap | — | — | not supported (by design) |
| `GETBIT` | bitmap | — | — | not supported (by design) |
| `BITCOUNT` | bitmap | — | — | not supported (by design) |
| `EVAL` | scripting | — | — | not supported (by design) |
| `EVALSHA` | scripting | — | — | not supported (by design) |
| `MULTI` | transactions | — | — | not supported (by design) |
| `WATCH` | transactions | — | — | not supported (by design) |
| `KEYS` | generic | — | — | not supported (by design) |
| `FLUSHDB` | generic | — | — | not supported (by design) |
| `FLUSHALL` | generic | — | — | not supported (by design) |
| `CONFIG` | server | — | — | not supported (by design) |
| `INFO` | server | — | — | not supported (by design) |
| `SELECT` | connection | — | — | not supported (by design) |
| `AUTH` | connection | — | — | not supported (by design) |
| `QUIT` | connection | — | — | not supported (by design) |
