"""RedRelay Python SDK example - LOCAL DEV ONLY.

REDRELAY_URI='redrelay://<your-local-token>@localhost:3000/0' python dev/examples/python-example.py
Never paste a production URI here.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "redrelay-py"))
from redrelay_py import RedRelay  # noqa: E402


def main():
    if not os.environ.get("REDRELAY_URI"):
        print("Set REDRELAY_URI to your LOCAL hub URI first (see header).")
        return
    client = RedRelay(os.environ["REDRELAY_URI"], allow_insecure=True)
    print("PING ->", client.ping())
    print("SET  ->", client.set("demo:hello", "redrelay"))
    print("GET  ->", client.get("demo:hello"))


if __name__ == "__main__":
    main()
