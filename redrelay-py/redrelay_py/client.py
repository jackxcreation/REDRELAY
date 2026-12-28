"""Synchronous and Asyncio clients for RedRelay Edge Redis Cloud."""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
import socket
import ssl
import threading
import time
import uuid
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from typing import Any, Callable, Dict, List, Optional, Sequence
from urllib.parse import quote, urlparse

from ._version import __version__
from .mesh_client import AsyncMeshClient
from .uri import DEFAULT_CENTRAL_HUB_URL, parse_redrelay_uri

try:
    import websockets  # type: ignore
    HAS_WEBSOCKETS = True
except Exception:
    websockets = None
    HAS_WEBSOCKETS = False


class RedRelayError(RuntimeError):
    def __init__(self, message: str, status_code: int = 500, code: str = "REDRELAY_ERROR") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code


def _is_token_rate_limit_429(status_code: int, message: str) -> bool:
    return status_code == 429 and bool(re.search(r"rate limit", str(message or ""), re.IGNORECASE))


class RedRelay:
    """Thread-safe synchronous client for RedRelay Central Hub (with optional sync Mesh wrapper)."""

    def __init__(
        self,
        uri: Optional[str] = None,
        *,
        url: Optional[str] = None,
        token: Optional[str] = None,
        db: Optional[int] = None,
        node_id: Optional[str] = None,
        app: Optional[str] = None,
        consistency: Optional[str] = None,
        timeout: float = 5.0,
        allow_insecure: bool = False,
        bootstrap_hub_urls: Optional[Sequence[str]] = None,
        retry_on_rate_limit: bool = True,
        max_rate_limit_retries: int = 3,
    ) -> None:
        raw_uri = uri or (url if url and url.lower().startswith(("redrelay://", "redrelays://")) else None)
        if not raw_uri and not token:
            raw_uri = os.environ.get("REDRELAY_URI")
        parsed: Dict[str, Any] = parse_redrelay_uri(raw_uri, allow_insecure=allow_insecure) if raw_uri else {}
        final_token = (token or parsed.get("token") or "").strip()
        if not final_token:
            raise ValueError("RedRelay: provide REDRELAY_URI env var, uri='redrelay://...', or token='jrt_...'")
        final_url = (
            (url if (url and not url.lower().startswith(("redrelay://", "redrelays://"))) else None)
            or parsed.get("url")
            or os.environ.get("REDRELAY_URL")
            or DEFAULT_CENTRAL_HUB_URL
        )
        parse_redrelay_uri(final_url, allow_insecure=allow_insecure)
        self.base_url = final_url.rstrip("/")
        self.bootstrap_hub_urls: List[str] = []
        for u in [self.base_url, *(bootstrap_hub_urls or [])]:
            clean = str(u or "").strip().rstrip("/")
            if clean and clean not in self.bootstrap_hub_urls:
                self.bootstrap_hub_urls.append(clean)
        self._hub_index = 0
        self.token = final_token
        raw_db = db if db is not None else parsed.get("db", 0)
        if isinstance(raw_db, bool) or not isinstance(raw_db, int) or raw_db < 0 or raw_db > 31:
            raise ValueError("Redis DB index must be between 0 and 31")
        self.db = raw_db
        self.node_id = node_id if node_id is not None else parsed.get("node_id")
        self.app = (app or parsed.get("app") or "python")[:24]
        self.consistency = consistency or parsed.get("consistency") or "strong"
        self.timeout = max(0.5, min(30.0, float(timeout)))
        self.retry_on_rate_limit = bool(retry_on_rate_limit)
        self.max_rate_limit_retries = max(0, min(10, int(max_rate_limit_retries)))
        self._active_transport_tier = "TIER4_HUB_HTTPS"
        self._ssl_ctx = ssl.create_default_context()
        self._conn: Optional[Any] = None
        self._lock = threading.Lock()

    @property
    def active_transport_tier(self) -> str:
        return self._active_transport_tier

    def _endpoint(self, suffix: str = "") -> str:
        if self.node_id:
            return f"{self.base_url}/v1/{quote(str(self.node_id), safe='')}/db/{self.db}{suffix}"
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
            try:
                conn.close()
            except Exception:
                pass

    def close(self) -> None:
        """Close the persistent connection (if any). The next call reconnects."""
        with self._lock:
            self._drop_connection()

    def __enter__(self) -> "RedRelay":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def _post_once(self, path_suffix: str, payload: Any, extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        body = json.dumps(payload).encode("utf-8")
        headers = {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
            "User-Agent": f"redrelay-py/{__version__}",
            "X-App-Name": self.app,
            "X-RedRelay-Consistency": self.consistency,
            "X-Timeout-Ms": str(int(self.timeout * 1000)),
            "Connection": "keep-alive",
            "Content-Length": str(len(body)),
        }
        if extra_headers:
            headers.update(extra_headers)
        path = urlparse(self._endpoint(path_suffix)).path or "/"
        with self._lock:
            conn = self._get_connection()
            try:
                sock = getattr(conn, "sock", None)
                if sock is not None:
                    sock.settimeout(self.timeout)
                conn.request("POST", path, body=body, headers=headers)
                resp = conn.getresponse()
                raw = resp.read()
                status = resp.status
                will_close = bool(getattr(resp, "will_close", False))
            except (OSError, HTTPException) as exc:
                self._drop_connection()
                if len(self.bootstrap_hub_urls) > 1:
                    self._hub_index = (self._hub_index + 1) % len(self.bootstrap_hub_urls)
                    self.base_url = self.bootstrap_hub_urls[self._hub_index]
                raise RedRelayError(f"Connection failed: {exc}", status_code=503, code="NETWORK_ERROR") from exc
            if will_close:
                self._drop_connection()
            text = raw.decode("utf-8", errors="replace") if isinstance(raw, (bytes, bytearray)) else str(raw or "")
            if status >= 400:
                try:
                    parsed_err = json.loads(text)
                    if not isinstance(parsed_err, dict):
                        raise ValueError("non-object error body")
                    msg = str(parsed_err.get("error") or f"HTTP {status}")
                    code = str(parsed_err.get("code") or f"HTTP_{status}")
                except Exception:
                    msg, code = text or f"HTTP {status}", f"HTTP_{status}"
                raise RedRelayError(msg, status_code=status, code=code)
            try:
                data = json.loads(text)
            except Exception as exc:
                raise RedRelayError(
                    f"Invalid response from RedRelay hub (HTTP {status}): non-JSON body",
                    status_code=status,
                    code="INVALID_RESPONSE",
                ) from exc
            if not isinstance(data, dict):
                raise RedRelayError(
                    f"Invalid response from RedRelay hub (HTTP {status}): expected JSON object",
                    status_code=status,
                    code="INVALID_RESPONSE",
                )
            if not data.get("ok"):
                raise RedRelayError(
                    str(data.get("error") or "RedRelay error"),
                    status_code=status,
                    code=str(data.get("code") or "REDRELAY_ERROR"),
                )
            return data

    def _post(self, path_suffix: str, payload: Any, extra_headers: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
        attempt = 0
        while True:
            try:
                return self._post_once(path_suffix, payload, extra_headers)
            except RedRelayError as err:
                # Never retry backpressure 429s; only token rate limit 429s (pre-execution)
                if (
                    self.retry_on_rate_limit
                    and attempt < self.max_rate_limit_retries
                    and _is_token_rate_limit_429(err.status_code, str(err))
                ):
                    delay_ms = min(2000.0, (50.0 + random.random() * 250.0) * (2**attempt))
                    attempt += 1
                    time.sleep(delay_ms / 1000.0)
                    continue
                raise

    def cmd(self, command: Sequence[Any], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> Any:
        extra: Dict[str, str] = {}
        if consistency:
            extra["X-RedRelay-Consistency"] = consistency
        if idempotency_key:
            extra["X-Idempotency-Key"] = str(idempotency_key)
        return self._post("", list(command), extra).get("result")

    def pipeline(
        self,
        commands: Sequence[Sequence[Any]],
        *,
        atomic: bool = False,
        consistency: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> List[Any]:
        extra: Dict[str, str] = {"X-Redis-Atomic": "true" if atomic else "false"}
        if consistency:
            extra["X-RedRelay-Consistency"] = consistency
        if idempotency_key:
            extra["X-Idempotency-Key"] = str(idempotency_key)
        return self._post("/pipeline", [list(c) for c in commands], extra).get("results", [])

    def multi(self, commands: Sequence[Sequence[Any]], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> List[Any]:
        return self.pipeline(commands, atomic=True, consistency=consistency, idempotency_key=idempotency_key)

    def ping(self) -> str:
        return self.cmd(["PING"])

    def get(self, key: str) -> Optional[str]:
        return self.cmd(["GET", str(key)])

    def set(self, key: str, value: Any, ex: Optional[int] = None, px: Optional[int] = None, nx: bool = False, xx: bool = False) -> Optional[str]:
        if nx and xx:
            raise ValueError("set() nx and xx are mutually exclusive")
        if ex is not None and px is not None:
            raise ValueError("set() ex and px are mutually exclusive")
        for name, val in (("ex", ex), ("px", px)):
            if val is not None and (isinstance(val, bool) or not isinstance(val, int) or val <= 0):
                raise ValueError(f"set() {name} must be a positive integer")
        args: List[Any] = ["SET", str(key), str(value)]
        if ex is not None:
            args.extend(["EX", int(ex)])
        if px is not None:
            args.extend(["PX", int(px)])
        if nx:
            args.append("NX")
        if xx:
            args.append("XX")
        return self.cmd(args)

    def delete(self, *keys: str) -> int:
        if not keys:
            raise ValueError("delete() requires at least one key")
        return int(self.cmd(["DEL", *[str(k) for k in keys]]))

    def exists(self, *keys: str) -> int:
        if not keys:
            raise ValueError("exists() requires at least one key")
        return int(self.cmd(["EXISTS", *[str(k) for k in keys]]))

    def expire(self, key: str, seconds: int) -> int:
        return int(self.cmd(["EXPIRE", str(key), int(seconds)]))

    def ttl(self, key: str) -> int:
        return int(self.cmd(["TTL", str(key)]))

    def incr(self, key: str) -> int:
        return int(self.cmd(["INCR", str(key)]))

    def incrby(self, key: str, amount: int) -> int:
        return int(self.cmd(["INCRBY", str(key), int(amount)]))

    def decr(self, key: str) -> int:
        return int(self.cmd(["DECR", str(key)]))

    def mget(self, *keys: str) -> List[Optional[str]]:
        if not keys:
            raise ValueError("mget() requires at least one key")
        return self.cmd(["MGET", *[str(k) for k in keys]])

    def mset(self, mapping: Dict[str, Any]) -> str:
        if not mapping:
            raise ValueError("mset() requires at least one key-value pair")
        args: List[Any] = ["MSET"]
        for k, v in mapping.items():
            args.extend([str(k), str(v)])
        return self.cmd(args)

    def hset(self, key: str, field: str, value: Any) -> int:
        return int(self.cmd(["HSET", str(key), str(field), str(value)]))

    def hget(self, key: str, field: str) -> Optional[str]:
        return self.cmd(["HGET", str(key), str(field)])

    def hgetall(self, key: str) -> Any:
        result = self.cmd(["HGETALL", str(key)])
        if isinstance(result, dict) or result is None:
            return result
        if isinstance(result, list):
            return {str(result[i]): (result[i + 1] if i + 1 < len(result) else "") for i in range(0, len(result), 2)}
        return result

    def hdel(self, key: str, *fields: str) -> int:
        if not fields:
            raise ValueError("hdel() requires at least one field")
        return int(self.cmd(["HDEL", str(key), *[str(f) for f in fields]]))

    def lpush(self, key: str, *values: Any) -> int:
        if not values:
            raise ValueError("lpush() requires at least one value")
        return int(self.cmd(["LPUSH", str(key), *[str(v) for v in values]]))

    def rpush(self, key: str, *values: Any) -> int:
        if not values:
            raise ValueError("rpush() requires at least one value")
        return int(self.cmd(["RPUSH", str(key), *[str(v) for v in values]]))

    def lpop(self, key: str) -> Optional[str]:
        return self.cmd(["LPOP", str(key)])

    def rpop(self, key: str) -> Optional[str]:
        return self.cmd(["RPOP", str(key)])

    def lrange(self, key: str, start: int, stop: int) -> List[str]:
        return self.cmd(["LRANGE", str(key), int(start), int(stop)])

    def sadd(self, key: str, *members: Any) -> int:
        if not members:
            raise ValueError("sadd() requires at least one member")
        return int(self.cmd(["SADD", str(key), *[str(m) for m in members]]))

    def srem(self, key: str, *members: Any) -> int:
        if not members:
            raise ValueError("srem() requires at least one member")
        return int(self.cmd(["SREM", str(key), *[str(m) for m in members]]))

    def smembers(self, key: str) -> List[str]:
        return self.cmd(["SMEMBERS", str(key)])

    def zadd(self, key: str, score: float, member: str) -> int:
        return int(self.cmd(["ZADD", str(key), float(score), str(member)]))

    def zrange(self, key: str, start: int, stop: int, withscores: bool = False) -> List[Any]:
        args: List[Any] = ["ZRANGE", str(key), int(start), int(stop)]
        if withscores:
            args.append("WITHSCORES")
        return self.cmd(args)

    def keys(self, pattern: str = "*") -> List[str]:
        return self.cmd(["KEYS", str(pattern)])

    def scan(self, cursor: int = 0, match: Optional[str] = None, count: Optional[int] = None) -> List[Any]:
        args: List[Any] = ["SCAN", int(cursor)]
        if match is not None:
            args.extend(["MATCH", str(match)])
        if count is not None:
            args.extend(["COUNT", int(count)])
        return self.cmd(args)

    def dbsize(self) -> int:
        return int(self.cmd(["DBSIZE"]))

    def flushdb(self) -> str:
        return self.cmd(["FLUSHDB"])

    def info(self, section: Optional[str] = None) -> str:
        return self.cmd(["INFO", str(section)] if section else ["INFO"])

    def publish(self, channel: str, message: Any) -> int:
        return int(self.cmd(["PUBLISH", str(channel), str(message)]))


class AsyncRedRelay:
    """Asyncio WebSocket + 4-Tier RRM1 E2EE Mesh Client for RedRelay Edge Redis Cloud."""

    def __init__(
        self,
        uri: Optional[str] = None,
        *,
        url: Optional[str] = None,
        token: Optional[str] = None,
        db: Optional[int] = None,
        node_id: Optional[str] = None,
        app: Optional[str] = None,
        consistency: Optional[str] = None,
        timeout: float = 5.0,
        allow_insecure: bool = False,
        mesh: bool = False,
        relay_policy: str = "auto",
        region: str = "",
        country: str = "",
        state: str = "",
        continent: str = "",
        lan_ip: str = "",
        ipv6: str = "",
        bootstrap_hub_urls: Optional[Sequence[str]] = None,
        hub_public_key: Optional[str] = None,
        retry_on_rate_limit: bool = True,
        max_rate_limit_retries: int = 3,
        silent_mesh_log: bool = False,
    ) -> None:
        raw_uri = uri or (url if url and url.lower().startswith(("redrelay://", "redrelays://")) else None)
        if not raw_uri and not token:
            raw_uri = os.environ.get("REDRELAY_URI")
        parsed = parse_redrelay_uri(raw_uri, allow_insecure=allow_insecure) if raw_uri else {}
        final_token = (token or parsed.get("token") or "").strip()
        if not final_token:
            raise ValueError("AsyncRedRelay: provide REDRELAY_URI env var, uri='redrelay://...', or token='jrt_...'")
        final_url = (
            (url if (url and not url.lower().startswith(("redrelay://", "redrelays://"))) else None)
            or parsed.get("url")
            or os.environ.get("REDRELAY_URL")
            or DEFAULT_CENTRAL_HUB_URL
        )
        parse_redrelay_uri(final_url, allow_insecure=allow_insecure)
        self.base_url = final_url.rstrip("/")
        self.bootstrap_hub_urls: List[str] = []
        for u in [self.base_url, *(bootstrap_hub_urls or [])]:
            clean = str(u or "").strip().rstrip("/")
            if clean and clean not in self.bootstrap_hub_urls:
                self.bootstrap_hub_urls.append(clean)
        self._hub_index = 0
        self.token = final_token
        raw_db = db if db is not None else parsed.get("db", 0)
        if isinstance(raw_db, bool) or not isinstance(raw_db, int) or raw_db < 0 or raw_db > 31:
            raise ValueError("Redis DB index must be between 0 and 31")
        self.db = raw_db
        self.node_id = node_id if node_id is not None else parsed.get("node_id")
        self.app = (app or parsed.get("app") or "python")[:24]
        self.consistency = consistency or parsed.get("consistency") or "strong"
        self.timeout = max(0.5, min(30.0, float(timeout)))
        self.retry_on_rate_limit = bool(retry_on_rate_limit)
        self.max_rate_limit_retries = max(0, min(10, int(max_rate_limit_retries)))
        self.mesh_enabled = bool(mesh)
        self.ws: Any = None
        self.connected = False
        self.closed = False
        self._recv_task: Optional[asyncio.Task[Any]] = None
        self._pending: Dict[str, asyncio.Future[Any]] = {}
        self._listeners: Dict[str, List[Callable[..., Any]]] = {}
        self._subscribed_channels: set[str] = set()
        self.mesh_client: Optional[AsyncMeshClient] = (
            AsyncMeshClient(
                base_url=self.base_url,
                bootstrap_hub_urls=self.bootstrap_hub_urls,
                token=self.token,
                node_id=self.node_id,
                db=self.db,
                relay_policy=relay_policy,
                region=region,
                country=country,
                state=state,
                continent=continent,
                lan_ip=lan_ip,
                ipv6=ipv6,
                hub_public_key=hub_public_key,
                send_signal=lambda sig: asyncio.ensure_future(self._send_ws_json(sig)) if self.ws else None,
                silent=silent_mesh_log,
            )
            if self.mesh_enabled
            else None
        )

    @property
    def active_transport_tier(self) -> str:
        if self.mesh_client and self.mesh_client.is_active():
            return self.mesh_client.active_transport_tier
        return "TIER4_HUB_WSS"

    def _ws_url(self) -> str:
        ws_base = re.sub(r"^http", "ws", self.base_url, flags=re.IGNORECASE)
        prefix = f"/v1/{quote(str(self.node_id), safe='')}/db/{self.db}" if self.node_id else f"/db/{self.db}"
        return f"{ws_base}{prefix}?app={quote(self.app, safe='')}&sdk=redrelay-py/{__version__}"

    def on(self, event: str, fn: Callable[..., Any]) -> "AsyncRedRelay":
        self._listeners.setdefault(event, []).append(fn)
        return self

    def _emit(self, event: str, *args: Any) -> None:
        for fn in list(self._listeners.get(event, [])):
            try:
                fn(*args)
            except Exception:
                pass

    async def _send_ws_json(self, obj: Dict[str, Any]) -> None:
        if self.ws is not None:
            await self.ws.send(json.dumps(obj, separators=(",", ":")))

    async def connect(self) -> "AsyncRedRelay":
        if not HAS_WEBSOCKETS:
            raise RuntimeError("websockets package is required for AsyncRedRelay")
        self.closed = False
        ws = await websockets.connect(  # type: ignore[union-attr]
            self._ws_url(),
            additional_headers={"Authorization": f"Bearer {self.token}", "x-redrelay-sdk": f"redrelay-py/{__version__}"},
            compression=None,
        )
        try:
            sock = ws.transport.get_extra_info("socket")
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        self.ws = ws
        self.connected = True
        self._recv_task = asyncio.create_task(self._recv_loop(ws))

        if self.mesh_client:
            try:
                plan = await self.mesh_client.request_route_plan()
                await self.mesh_client.connect_with_plan(plan)
                if self.mesh_client.session_id:
                    await self._send_ws_json({"id": f"mbind_{uuid.uuid4()}", "type": "mesh_session_bind", "sessionId": self.mesh_client.session_id})
            except Exception as exc:
                self._emit("mesh_fallback", {"reason": str(exc)})
        return self

    async def _recv_loop(self, ws: Any) -> None:
        try:
            async for raw in ws:
                msg = json.loads(raw if isinstance(raw, str) else raw.decode("utf-8"))
                t = msg.get("type")
                if t == "pong":
                    continue
                if t == "pubsub_message":
                    self._emit("message", str(msg.get("channel") or ""), str(msg.get("message") or ""))
                    continue
                if t in ("webrtc_answer", "webrtc_ice") and self.mesh_client:
                    await self.mesh_client.handle_webrtc_signal(msg)
                    continue
                if t == "migrate_relay" and self.mesh_client:
                    await self.mesh_client.migrate_to(msg)
                    continue
                if t == "mesh_route_revoked" and self.mesh_client:
                    await self.mesh_client.close()
                    self._emit("mesh_revoked", msg)
                    continue
                req_id = msg.get("id")
                if req_id and str(req_id) in self._pending:
                    fut = self._pending.pop(str(req_id))
                    if not fut.done():
                        if msg.get("ok"):
                            fut.set_result(msg)
                        else:
                            fut.set_exception(RedRelayError(str(msg.get("error") or "RedRelay error"), int(msg.get("code") or 500), str(msg.get("errCode") or "REDRELAY_ERROR")))
        except asyncio.CancelledError:
            return
        except Exception as exc:
            self.connected = False
            for fut in list(self._pending.values()):
                if not fut.done():
                    fut.set_exception(RedRelayError(f"WebSocket closed: {exc}", 503, "NETWORK_ERROR"))
            self._pending.clear()

    async def _send_hub_ws(self, payload: Dict[str, Any], timeout_s: Optional[float] = None) -> Dict[str, Any]:
        if self.ws is None or not self.connected:
            raise RedRelayError("AsyncRedRelay is disconnected", 503, "NETWORK_ERROR")
        req_id = str(uuid.uuid4())
        wire = {**payload, "id": req_id, "correlationId": f"cid_{req_id[:12]}", "consistency": self.consistency, "db": self.db}
        fut: asyncio.Future[Dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[req_id] = fut
        await self._send_ws_json(wire)
        try:
            return await asyncio.wait_for(fut, timeout=timeout_s or self.timeout)
        except Exception:
            self._pending.pop(req_id, None)
            raise

    async def cmd(self, command: Sequence[Any], *, consistency: Optional[str] = None, idempotency_key: Optional[str] = None) -> Any:
        is_pubsub = bool(command and str(command[0]).upper() in ("SUBSCRIBE", "UNSUBSCRIBE", "PSUBSCRIBE", "PUNSUBSCRIBE", "PUBLISH", "PUBSUB"))
        attempt = 0
        while True:
            try:
                if not is_pubsub and self.mesh_client and self.mesh_client.is_active():
                    out = await self.mesh_client.send_command(command, db=self.db, timeout_ms=int(self.timeout * 1000))
                    return out.get("result")
                payload: Dict[str, Any] = {"cmd": list(command)}
                if consistency:
                    payload["consistency"] = consistency
                if idempotency_key:
                    payload["idempotencyKey"] = idempotency_key
                return (await self._send_hub_ws(payload)).get("result")
            except RedRelayError as err:
                if self.retry_on_rate_limit and attempt < self.max_rate_limit_retries and _is_token_rate_limit_429(err.status_code, str(err)):
                    delay_ms = min(2000.0, (50.0 + random.random() * 250.0) * (2**attempt))
                    attempt += 1
                    await asyncio.sleep(delay_ms / 1000.0)
                    continue
                raise

    async def pipeline(self, commands: Sequence[Sequence[Any]], *, atomic: bool = False) -> List[Any]:
        if self.mesh_client and self.mesh_client.is_active():
            out = await self.mesh_client.send_pipeline(commands, atomic=atomic, db=self.db)
            return list(out.get("results") or [])
        out = await self._send_hub_ws({"pipeline": [list(c) for c in commands], "atomic": bool(atomic)}, timeout_s=8.0)
        return list(out.get("results") or [])

    async def multi(self, commands: Sequence[Sequence[Any]]) -> List[Any]:
        return await self.pipeline(commands, atomic=True)

    async def ping(self) -> str: return await self.cmd(["PING"])
    async def get(self, key: str) -> Optional[str]: return await self.cmd(["GET", str(key)])
    async def set(self, key: str, value: Any, ex: Optional[int] = None, px: Optional[int] = None, nx: bool = False, xx: bool = False) -> Optional[str]:
        args: List[Any] = ["SET", str(key), str(value)]
        if ex is not None: args.extend(["EX", int(ex)])
        if px is not None: args.extend(["PX", int(px)])
        if nx: args.append("NX")
        if xx: args.append("XX")
        return await self.cmd(args)
    async def delete(self, *keys: str) -> int: return int(await self.cmd(["DEL", *[str(k) for k in keys]]))
    async def exists(self, *keys: str) -> int: return int(await self.cmd(["EXISTS", *[str(k) for k in keys]]))
    async def expire(self, key: str, seconds: int) -> int: return int(await self.cmd(["EXPIRE", str(key), int(seconds)]))
    async def ttl(self, key: str) -> int: return int(await self.cmd(["TTL", str(key)]))
    async def incr(self, key: str) -> int: return int(await self.cmd(["INCR", str(key)]))
    async def decr(self, key: str) -> int: return int(await self.cmd(["DECR", str(key)]))
    async def mget(self, *keys: str) -> List[Optional[str]]: return await self.cmd(["MGET", *[str(k) for k in keys]])
    async def mset(self, mapping: Dict[str, Any]) -> str:
        args: List[Any] = ["MSET"]
        for k, v in mapping.items(): args.extend([str(k), str(v)])
        return await self.cmd(args)
    async def hget(self, key: str, field: str) -> Optional[str]: return await self.cmd(["HGET", str(key), str(field)])
    async def hset(self, key: str, field: str, value: Any) -> int: return int(await self.cmd(["HSET", str(key), str(field), str(value)]))
    async def hgetall(self, key: str) -> Any:
        res = await self.cmd(["HGETALL", str(key)])
        if isinstance(res, list):
            return {str(res[i]): (res[i + 1] if i + 1 < len(res) else "") for i in range(0, len(res), 2)}
        return res
    async def hdel(self, key: str, *fields: str) -> int: return int(await self.cmd(["HDEL", str(key), *[str(f) for f in fields]]))
    async def lpush(self, key: str, *values: Any) -> int: return int(await self.cmd(["LPUSH", str(key), *[str(v) for v in values]]))
    async def rpush(self, key: str, *values: Any) -> int: return int(await self.cmd(["RPUSH", str(key), *[str(v) for v in values]]))
    async def lpop(self, key: str) -> Optional[str]: return await self.cmd(["LPOP", str(key)])
    async def rpop(self, key: str) -> Optional[str]: return await self.cmd(["RPOP", str(key)])
    async def lrange(self, key: str, start: int, stop: int) -> List[str]: return await self.cmd(["LRANGE", str(key), int(start), int(stop)])
    async def sadd(self, key: str, *members: Any) -> int: return int(await self.cmd(["SADD", str(key), *[str(m) for m in members]]))
    async def srem(self, key: str, *members: Any) -> int: return int(await self.cmd(["SREM", str(key), *[str(m) for m in members]]))
    async def smembers(self, key: str) -> List[str]: return await self.cmd(["SMEMBERS", str(key)])
    async def zadd(self, key: str, score: float, member: str) -> int: return int(await self.cmd(["ZADD", str(key), float(score), str(member)]))
    async def zrange(self, key: str, start: int, stop: int, withscores: bool = False) -> List[Any]:
        args: List[Any] = ["ZRANGE", str(key), int(start), int(stop)]
        if withscores: args.append("WITHSCORES")
        return await self.cmd(args)
    async def keys(self, pattern: str = "*") -> List[str]: return await self.cmd(["KEYS", str(pattern)])
    async def scan(self, cursor: int = 0, match: Optional[str] = None, count: Optional[int] = None) -> List[Any]:
        args: List[Any] = ["SCAN", int(cursor)]
        if match is not None: args.extend(["MATCH", str(match)])
        if count is not None: args.extend(["COUNT", int(count)])
        return await self.cmd(args)
    async def publish(self, channel: str, message: Any) -> int: return int(await self.cmd(["PUBLISH", str(channel), str(message)]))
    async def subscribe(self, *channels: str) -> Any:
        res = await self.cmd(["SUBSCRIBE", *[str(c) for c in channels]])
        self._subscribed_channels.update(str(c) for c in channels)
        return res
    async def dbsize(self) -> int: return int(await self.cmd(["DBSIZE"]))
    async def flushdb(self) -> str: return await self.cmd(["FLUSHDB"])
    async def info(self, section: Optional[str] = None) -> str: return await self.cmd(["INFO", str(section)] if section else ["INFO"])

    async def close(self) -> None:
        self.closed = True
        self.connected = False
        if self._recv_task and not self._recv_task.done():
            self._recv_task.cancel()
        if self.mesh_client:
            await self.mesh_client.close()
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None

    async def __aenter__(self) -> "AsyncRedRelay":
        return await self.connect()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()
