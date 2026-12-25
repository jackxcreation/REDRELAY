"""REDRELAY_URI parser and validator (zero external dependencies)."""
from __future__ import annotations
from typing import Any, Dict
from urllib.parse import parse_qs, unquote, urlparse

DEFAULT_CENTRAL_HUB_URL = "https://redrelay.onrender.com"

def _is_local_host(hostname: str) -> bool:
    return (hostname or "").strip().lower() in ("localhost", "127.0.0.1", "::1", "[::1]")

def parse_redrelay_uri(raw_uri: str, allow_insecure: bool = False) -> Dict[str, Any]:
    s = (raw_uri or "").strip()
    if not s: raise ValueError("REDRELAY_URI is empty")
    normalized = s
    if normalized.lower().startswith("redrelays://"): normalized = "https://" + normalized[12:]
    elif normalized.lower().startswith("redrelay://"): normalized = "https://" + normalized[11:]
    u = urlparse(normalized)
    if u.scheme not in ("https", "http"): raise ValueError(f"Unsupported RedRelay URI scheme: {u.scheme}")
    if not u.hostname: raise ValueError("RedRelay URI missing hostname")
    qs = parse_qs(u.query)
    allow_http = allow_insecure or (qs.get("insecure", ["0"])[0] in ("1", "true"))
    if u.scheme == "http" and not _is_local_host(u.hostname) and not allow_http:
        raise ValueError("Insecure http:// is blocked for remote hosts; use redrelay:// or https://")
    token = unquote(u.password) if u.password else (unquote(u.username) if u.username else None)
    # Strict DB path: empty path means DB 0; otherwise only /<db>, /db/<db>
    # or /v1/<node>/db/<db> with db in 0..31. Anything else (/-1, /abc, /32)
    # is an error instead of silently defaulting to DB 0.
    segments = [seg for seg in (u.path or "").split("/") if seg != ""]
    db = 0
    node_from_path = None
    if segments:
        if len(segments) == 1:
            db_segment = segments[0]
        elif len(segments) == 2 and segments[0] == "db":
            db_segment = segments[1]
        elif len(segments) == 4 and segments[0] == "v1" and segments[2] == "db":
            node_from_path = segments[1]
            db_segment = segments[3]
        else:
            raise ValueError("Redis DB index must be between 0 and 31")
        if not db_segment.isdigit():
            raise ValueError("Redis DB index must be between 0 and 31")
        db = int(db_segment)
        if db < 0 or db > 31: raise ValueError("Redis DB index must be between 0 and 31")
    host_fmt = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
    netloc = f"{host_fmt}:{u.port}" if u.port else host_fmt
    consistency = qs.get("consistency", ["strong"])[0]
    if consistency not in ("strong", "fast"): consistency = "strong"
    return {"url": f"{u.scheme}://{netloc}", "token": token, "db": db, "node_id": qs.get("node", [None])[0] or node_from_path, "app": qs.get("app", ["python"])[0], "consistency": consistency}

def mask_redrelay_uri(raw_uri: str) -> str:
    try:
        info = parse_redrelay_uri(raw_uri, allow_insecure=True)
        tok = info.get("token") or ""
        masked = (tok[:8] + "..." + tok[-4:]) if len(tok) > 12 else "***"
        host = info["url"].replace("https://", "").replace("http://", "")
        qs = f"?node={info['node_id']}" if info.get("node_id") else ""
        return f"redrelay://{masked}@{host}/{info['db']}{qs}"
    except Exception:
        return "redrelay://***"
