"""Zero-dependency HTTP client for RedRelay Central Hub."""
from __future__ import annotations
import json, os, ssl
from typing import Any, Dict, List, Optional, Sequence
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen
from .uri import DEFAULT_CENTRAL_HUB_URL, parse_redrelay_uri

class RedRelayError(RuntimeError):
    def __init__(self, message: str, status_code: int = 500, code: str = "REDRELAY_ERROR"):
        super().__init__(message)
        self.status_code = status_code
        self.code = code

class RedRelay:
    def __init__(self, uri: Optional[str] = None, *, url: Optional[str] = None, token: Optional[str] = None, db: Optional[int] = None, node_id: Optional[str] = None, app: str = "python", consistency: Optional[str] = None, timeout: float = 5.0, allow_insecure: bool = False) -> None:
        raw_uri = uri or (url if url and url.lower().startswith(("redrelay://", "redrelays://")) else None)
        if not raw_uri and not token: raw_uri = os.environ.get("REDRELAY_URI")
        parsed: Dict[str, Any] = parse_redrelay_uri(raw_uri, allow_insecure=allow_insecure) if raw_uri else {}
        final_token = (token or parsed.get("token") or "").strip()
        if not final_token: raise ValueError("RedRelay: provide REDRELAY_URI env var, uri='redrelay://...', or token='jrt_...'")
        final_url = (url if (url and not url.lower().startswith(("redrelay://", "redrelays://"))) else None) or parsed.get("url") or os.environ.get("REDRELAY_URL") or DEFAULT_CENTRAL_HUB_URL
        parse_redrelay_uri(final_url, allow_insecure=allow_insecure)
        self.base_url = final_url.rstrip("/")
        self.token = final_token
        self.db = int(db if db is not None else parsed.get("db", 0))
        self.node_id = node_id if node_id is not None else parsed.get("node_id")
        self.app = (app or parsed.get("app") or "python")[:24]
        self.consistency = consistency or parsed.get("consistency") or "strong"
        self.timeout = max(0.5, min(30.0, float(timeout)))
        self._ssl_ctx = ssl.create_default_context()

    def _endpoint(self, suffix: str = "") -> str:
        if self.node_id: return f"{self.base_url}/v1/{quote(str(self.node_id), safe='')}/db/{self.db}{suffix}"
        return f"{self.base_url}/db/{self.db}{suffix}"

    def _post(self, path_suffix: str, payload: Any, extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        body = json.dumps(payload).encode("utf-8")
        headers = {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json", "User-Agent": "redrelay-py/1.0.0", "X-App-Name": self.app, "X-RedRelay-Consistency": self.consistency, "X-Timeout-Ms": str(int(self.timeout * 1000))}
        if extra_headers: headers.update(extra_headers)
        req = Request(self._endpoint(path_suffix), data=body, headers=headers, method="POST")
        try:
            ctx = self._ssl_ctx if req.full_url.startswith("https://") else None
            with urlopen(req, timeout=self.timeout, context=ctx) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                if not data.get("ok"): raise RedRelayError(str(data.get("error") or "RedRelay error"), status_code=resp.status)
                return data
        except HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try: parsed = json.loads(raw); msg, code = str(parsed.get("error") or f"HTTP {exc.code}"), str(parsed.get("code") or f"HTTP_{exc.code}")
            except Exception: msg, code = raw or f"HTTP {exc.code}", f"HTTP_{exc.code}"
            raise RedRelayError(msg, status_code=exc.code, code=code) from exc
        except URLError as exc:
            raise RedRelayError(f"Connection failed: {exc.reason}", status_code=503, code="NETWORK_ERROR") from exc

    def cmd(self, command: Sequence[Any], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> Any:
        extra: Dict[str, str] = {}
        if consistency: extra["X-RedRelay-Consistency"] = consistency
        if idempotency_key: extra["X-Idempotency-Key"] = str(idempotency_key)
        return self._post("", list(command), extra).get("result")

    def pipeline(self, commands: Sequence[Sequence[Any]], *, atomic: bool = False) -> List[Any]:
        return self._post("/pipeline", [list(c) for c in commands], {"X-Redis-Atomic": "true" if atomic else "false"}).get("results", [])

    def multi(self, commands: Sequence[Sequence[Any]]) -> List[Any]: return self.pipeline(commands, atomic=True)
    def ping(self) -> str: return self.cmd(["PING"])
    def get(self, key: str) -> Optional[str]: return self.cmd(["GET", str(key)])
    def set(self, key: str, value: Any, ex: Optional[int] = None, px: Optional[int] = None, nx: bool = False) -> Optional[str]:
        args: List[Any] = ["SET", str(key), str(value)]
        if ex is not None: args.extend(["EX", int(ex)])
        if px is not None: args.extend(["PX", int(px)])
        if nx: args.append("NX")
        return self.cmd(args)
    def delete(self, *keys: str) -> int: return int(self.cmd(["DEL", *[str(k) for k in keys]]))
    def exists(self, *keys: str) -> int: return int(self.cmd(["EXISTS", *[str(k) for k in keys]]))
    def expire(self, key: str, seconds: int) -> int: return int(self.cmd(["EXPIRE", str(key), int(seconds)]))
    def ttl(self, key: str) -> int: return int(self.cmd(["TTL", str(key)]))
    def incr(self, key: str) -> int: return int(self.cmd(["INCR", str(key)]))
    def incrby(self, key: str, amount: int) -> int: return int(self.cmd(["INCRBY", str(key), int(amount)]))
    def decr(self, key: str) -> int: return int(self.cmd(["DECR", str(key)]))
    def mget(self, *keys: str) -> List[Optional[str]]: return self.cmd(["MGET", *[str(k) for k in keys]])
    def mset(self, mapping: Dict[str, Any]) -> str:
        args: List[Any] = ["MSET"]
        for k, v in mapping.items(): args.extend([str(k), str(v)])
        return self.cmd(args)
    def hset(self, key: str, field: str, value: Any) -> int: return int(self.cmd(["HSET", str(key), str(field), str(value)]))
    def hget(self, key: str, field: str) -> Optional[str]: return self.cmd(["HGET", str(key), str(field)])
    def hgetall(self, key: str) -> Any: return self.cmd(["HGETALL", str(key)])
    def lpush(self, key: str, *values: Any) -> int: return int(self.cmd(["LPUSH", str(key), *[str(v) for v in values]]))
    def rpush(self, key: str, *values: Any) -> int: return int(self.cmd(["RPUSH", str(key), *[str(v) for v in values]]))
    def lrange(self, key: str, start: int, stop: int) -> List[str]: return self.cmd(["LRANGE", str(key), int(start), int(stop)])
    def sadd(self, key: str, *members: Any) -> int: return int(self.cmd(["SADD", str(key), *[str(m) for m in members]]))
    def smembers(self, key: str) -> List[str]: return self.cmd(["SMEMBERS", str(key)])
    def zadd(self, key: str, score: float, member: str) -> int: return int(self.cmd(["ZADD", str(key), float(score), str(member)]))
    def zrange(self, key: str, start: int, stop: int, withscores: bool = False) -> List[Any]:
        args: List[Any] = ["ZRANGE", str(key), int(start), int(stop)]
        if withscores: args.append("WITHSCORES")
        return self.cmd(args)
    def publish(self, channel: str, message: Any) -> int: return int(self.cmd(["PUBLISH", str(channel), str(message)]))
