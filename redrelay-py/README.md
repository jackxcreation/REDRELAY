# redrelay-py

Zero-dependency Python SDK for **RedRelay Edge Redis Cloud** (Python 3.9+, FastAPI, Django, Telegram/WhatsApp bots & AI agents).

## Install
```bash
pip install ./redrelay-py
```

## Quickstart
```python
from redrelay_py import RedRelay

r = RedRelay()  # Automatically reads REDRELAY_URI from env
print(r.ping())  # PONG
r.set("user:1", "jack", ex=3600)
print(r.get("user:1"))
r.publish("chat:room1", "Hello from Python!")
```
