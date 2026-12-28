# 🐍 `redrelay-py` — Python SDK for RedRelay (`v3.4.0`)

[![Version](https://img.shields.io/badge/redrelay--py-v3.4.0-3776ab?style=for-the-badge&logo=python)](./pyproject.toml)
[![Conformance](https://img.shields.io/badge/RRM1-Golden%20Vectors-00e599?style=for-the-badge)](../docs/conformance/rrm1-vectors.json)
[![License](https://img.shields.io/badge/License-Apache%202.0-10b981?style=for-the-badge)](../LICENSE)

Official synchronous & `asyncio` Python 3.9+ SDK for RedRelay `v3.4.0` with Zero-Trust `RRM1` E2EE, 4-Tier Automatic Waterfall, optional `aiortc` WebRTC DataChannel support, and byte-for-byte conformance against `docs/conformance/rrm1-vectors.json`.

## Install (`v3.4.0`)

```bash
pip install "redrelay-py==3.4.0"
# With optional Tier-2 WebRTC DataChannel support:
pip install "redrelay-py[webrtc]==3.4.0"
```

## Quick Start

```python
from redrelay_py import RedRelay

with RedRelay() as r:  # reads REDRELAY_URI
    r.set("hello", "world", ex=60)
    print(r.get("hello"), r.active_transport_tier)
```

### Async Mesh Client

```python
import asyncio
from redrelay_py import AsyncRedRelay

async def main():
    async with AsyncRedRelay() as r:
        await r.connect_mesh()
        print("Tier:", r.active_transport_tier)
        print(await r.ping())

asyncio.run(main())
```

## Features (`v3.4.0`)
- **`RRM1` E2EE (`mesh_crypto.py`):** Uses `cryptography` when installed with automatic stdlib pure-Python fallback so `unittest` passes with zero installs.
- **4-Tier Waterfall (`mesh_client.py`):** `TIER1_LAN` (`250 ms`), `TIER2_WEBRTC_P2P` (`1500 ms` `aiortc` extra with clean fallback), `TIER3_REGIONAL_RELAY` (`300 ms` Top-3 RTT race), `TIER4_HUB_WSS`.
- **Global & Perf Parity:** Happy Eyeballs (`150 ms` stagger), `bootstrap_hub_urls`, single-frame encrypted `pipeline()` (up to 500 cmds), `< 500 ms` `migrate_relay`, and `429` token rate-limit jittered backoff (never retrying backpressure 429s).

## Verification

```bash
python -m unittest discover -s tests -v
```

See root [`README.md`](../README.md) and [`llms.txt`](../llms.txt).
