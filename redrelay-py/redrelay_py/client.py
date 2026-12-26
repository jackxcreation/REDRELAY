"""Zero-dependency HTTP client for RedRelay Central Hub."""
from __future__ import annotations
import json, os, ssl, threading
from http.client import HTTPConnection, HTTPSConnection, HTTPException
from typing import Any, Dict, List, Optional, Sequence
from urllib.parse import quote, urlparse
from ._version import __version__
from .uri import DEFAULT_CENTRAL_HUB_URL, parse_redrelay_uri

class RedRelayError(RuntimeError):
    def __init__(self, message: str, status_code: int = 500, code: str = "REDRELAY_ERROR"):
        super().__init__(message)
        self.status_code = status_code
        self.code = code

class RedRelay:
    def __init__(self, uri: Optional[str] = None, *, url: Optional[str] = None, token: Optional[str] = None, db: Optional[int] = None, node_id: Optional[str] = None, app: Optional[str] = None, consistency: Optional[str] = None, timeout: float = 5.0, allow_insecure: bool = False) -> None:
        raw_uri = uri or (url if url and url.lower().startswith(("redrelay://", "redrelays://")) else None)
        if not raw_uri and not token: raw_uri = os.environ.get("REDRELAY_URI")
        parsed: Dict[str, Any] = parse_redrelay_uri(raw_uri, allow_insecure=allow_insecure) if raw_uri else {}
        final_token = (token or parsed.get("token") or "").strip()
        if not final_token: raise ValueError("RedRelay: provide REDRELAY_URI env var, uri='redrelay://...', or token='jrt_...'")
        final_url = (url if (url and not url.lower().startswith(("redrelay://", "redrelays://"))) else None) or parsed.get("url") or os.environ.get("REDRELAY_URL") or DEFAULT_CENTRAL_HUB_URL
        parse_redrelay_uri(final_url, allow_insecure=allow_insecure)
        self.base_url = final_url.rstrip("/")
        self.token = final_token
        raw_db = db if db is not None else parsed.get("db", 0)
        if isinstance(raw_db, bool) or not isinstance(raw_db, int) or raw_db < 0 or raw_db > 31:
            raise ValueError("Redis DB index must be between 0 and 31")
        self.db = raw_db
        self.node_id = node_id if node_id is not None else parsed.get("node_id")
        self.app = (app or parsed.get("app") or "python")[:24]
        self.consistency = consistency or parsed.get("consistency") or "strong"
        self.timeout = max(0.5, min(30.0, float(timeout)))
        self._ssl_ctx = ssl.create_default_context()
        # Persistent keep-alive connection, created lazily on first request and
        # reused across calls. The lock serializes requests on the single
        # connection (http.client connections are not thread-safe).
        self._conn: Optional[Any] = None
        self._lock = threading.Lock()

    def _endpoint(self, suffix: str = "") -> str:
        if self.node_id: return f"{self.base_url}/v1/{quote(str(self.node_id), safe='')}/db/{self.db}{suffix}"
        return f"{self.base_url}/db/{self.db}{suffix}"

    def _get_connection(self) -> Any:
        if self._conn is None:
            u = urlparse(self.base_url)
            if u.scheme == "https":
                self._conn = HTTPSConnection(u.hostname, u.port, timeout=self.timeout, context=self._ssl_ctx)
            else:
                self._conn = HTTPConnection(u.hostname, u.port, timeout=self.timeout)
        return self._conn

    def _drop_connection(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            try: conn.close()
            except Exception: pass

    def close(self) -> None:
        """Close the persistent connection (if any). The next call reconnects."""
        with self._lock:
            self._drop_connection()

    def __enter__(self) -> "RedRelay":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def _post(self, path_suffix: str, payload: Any, extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        body = json.dumps(payload).encode("utf-8")
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json", "User-Agent": f"redrelay-py/{__version__}", "X-App-Name": self.app, "X-RedRelay-Consistency": self.consistency, "X-Timeout-Ms": str(int(self.timeout * 1000)), "Connection": "keep-alive", "Content-Length": str(len(body))}
        if extra_headers: headers.update(extra_headers)
        path = urlparse(self._endpoint(path_suffix)).path or "/"
        with self._lock:
            conn = self._get_connection()
            try:
                sock = getattr(conn, "sock", None)
                if sock is not None: sock.settimeout(self.timeout)
                conn.request("POST", path, body=body, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
                status = resp.status
                will_close = bool(getattr(resp, "will_close", False))
            except (OSError, HTTPException) as exc:
                # The command may already have been sent, so NEVER blindly retry
                # it on a fresh connection. Drop the connection and surface the
                # failure; the next call reconnects.
                self._drop_connection()
                raise RedRelayError(f"Connection failed: {exc}", status_code=503, code="NETWORK_ERROR") from exc
            if will_close:
                # Server will not keep this connection alive; next call reconnects.
                self._drop_connection()
            text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
            if status >= 400:
                try:
                    parsed_err = json.loads(text)
                    if not isinstance(parsed_err, dict): raise ValueError("non-object error body")
                    msg = str(parsed_err.get("error") or f"HTTP {status}")
                    code = str(parsed_err.get("code") or f"HTTP_{status}")
                except Exception:
                    msg, code = text or f"HTTP {status}", f"HTTP_{status}"
                raise RedRelayError(msg, status_code=status, code=code)
            try:
                data = json.loads(text)
            except Exception as exc:
                raise RedRelayError(f"Invalid response from RedRelay hub (HTTP {status}): non-JSON body", status_code=status, code="INVALID_RESPONSE") from exc
            if not isinstance(data, dict):
                raise RedRelayError(f"Invalid response from RedRelay hub (HTTP {status}): expected JSON object", status_code=status, code="INVALID_RESPONSE")
            if not data.get("ok"):
                raise RedRelayError(str(data.get("error") or "RedRelay error"), status_code=status, code=str(data.get("code") or "REDRELAY_ERROR"))
            return data

    def cmd(self, command: Sequence[Any], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> Any:
        extra: Dict[str, str] = {}
        if consistency: extra["X-RedRelay-Consistency"] = consistency
        if idempotency_key: extra["X-Idempotency-Key"] = str(idempotency_key)
        return self._post("", list(command), extra).get("result")

    def pipeline(self, commands: Sequence[Sequence[Any]], *, atomic: bool = False, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> List[Any]:
        extra: Dict[str, str] = {"X-Redis-Atomic": "true" if atomic else "false"}
        if consistency: extra["X-RedRelay-Consistency"] = consistency
        if idempotency_key: extra["X-Idempotency-Key"] = str(idempotency_key)
        return self._post("/pipeline", [list(c) for c in commands], extra).get("results", [])

    def multi(self, commands: Sequence[Sequence[Any]], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> List[Any]:
        return self.pipeline(commands, atomic=True, consistency=consistency, idempotency_key=idempotency_key)
    def ping(self) -> str: return self.cmd(["PING"])
    def get(self, key: str) -> Optional[str]: return self.cmd(["GET", str(key)])
    def set(self, key: str, value: Any, ex: Optional[int] = None, px: Optional[int] = None, nx: bool = False, xx: bool = False) -> Optional[str]:
        if nx and xx: raise ValueError("set() nx and xx are mutually exclusive")
        if ex is not None and px is not None: raise ValueError("set() ex and px are mutually exclusive")
        for name, val in (("ex", ex), ("px", px)):
            if val is not None and (isinstance(val, bool) or not isinstance(val, int) or val <= 0):
                raise ValueError(f"set() {name} must be a positive integer")
        args: List[Any] = ["SET", str(key), str(value)]
        if ex is not None: args.extend(["EX", int(ex)])
        if px is not None: args.extend(["PX", int(px)])
        if nx: args.append("NX")
        if xx: args.append("XX")
        return self.cmd(args)
    def delete(self, *keys: str) -> int:
        if not keys: raise ValueError("delete() requires at least one key")
        return int(self.cmd(["DEL", *[str(k) for k in keys]]))
    def exists(self, *keys: str) -> int:
        if not keys: raise ValueError("exists() requires at least one key")
        return int(self.cmd(["EXISTS", *[str(k) for k in keys]]))
    def expire(self, key: str, seconds: int) -> int: return int(self.cmd(["EXPIRE", str(key), int(seconds)]))
    def ttl(self, key: str) -> int: return int(self.cmd(["TTL", str(key)]))
    def incr(self, key: str) -> int: return int(self.cmd(["INCR", str(key)]))
    def incrby(self, key: str, amount: int) -> int: return int(self.cmd(["INCRBY", str(key), int(amount)]))
    def decr(self, key: str) -> int: return int(self.cmd(["DECR", str(key)]))
    def mget(self, *keys: str) -> List[Optional[str]]:
        if not keys: raise ValueError("mget() requires at least one key")
        return self.cmd(["MGET", *[str(k) for k in keys]])
    def mset(self, mapping: Dict[str, Any]) -> str:
        if not mapping: raise ValueError("mset() requires at least one key-value pair")
        args: List[Any] = ["MSET"]
        for k, v in mapping.items(): args.extend([str(k), str(v)])
        return self.cmd(args)
    def hset(self, key: str, field: str, value: Any) -> int: return int(self.cmd(["HSET", str(key), str(field), str(value)]))
    def hget(self, key: str, field: str) -> Optional[str]: return self.cmd(["HGET", str(key), str(field)])
    def hgetall(self, key: str) -> Any:
        result = self.cmd(["HGETALL", str(key)])
        if isinstance(result, dict) or result is None: return result
        if isinstance(result, list):
            return {str(result[i]): (result[i + 1] if i + 1 < len(result) else "") for i in range(0, len(result), 2)}
        return result
    def lpush(self, key: str, *values: Any) -> int:
        if not values: raise ValueError("lpush() requires at least one value")
        return int(self.cmd(["LPUSH", str(key), *[str(v) for v in values]]))
    def rpush(self, key: str, *values: Any) -> int:
        if not values: raise ValueError("rpush() requires at least one value")
        return int(self.cmd(["RPUSH", str(key), *[str(v) for v in values]]))
    def lrange(self, key: str, start: int, stop: int) -> List[str]: return self.cmd(["LRANGE", str(key), int(start), int(stop)])
    def sadd(self, key: str, *members: Any) -> int:
        if not members: raise ValueError("sadd() requires at least one member")
        return int(self.cmd(["SADD", str(key), *[str(m) for m in members]]))
    def smembers(self, key: str) -> List[str]: return self.cmd(["SMEMBERS", str(key)])
    def zadd(self, key: str, score: float, member: str) -> int: return int(self.cmd(["ZADD", str(key), float(score), str(member)]))
    def zrange(self, key: str, start: int, stop: int, withscores: bool = False) -> List[Any]:
        args: List[Any] = ["ZRANGE", str(key), int(start), int(stop)]
        if withscores: args.append("WITHSCORES")
        return self.cmd(args)
    def publish(self, channel: str, message: Any) -> int: return int(self.cmd(["PUBLISH", str(channel), str(message)]))
