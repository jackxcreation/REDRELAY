import json, unittest
from unittest.mock import patch
import redrelay_py.client as client_mod
from redrelay_py import RedRelayError
from redrelay_py import RedRelay, parse_redrelay_uri, mask_redrelay_uri

class TestRedRelayPy(unittest.TestCase):
    def test_uri_parse_and_mask(self):
        u = "redrelay://jrt_secret1234567890@redrelay.onrender.com/3?node=nd_abc123&app=bot&consistency=fast"
        p = parse_redrelay_uri(u)
        self.assertEqual(p["url"], "https://redrelay.onrender.com")
        self.assertEqual(p["db"], 3)
        self.assertEqual(p["node_id"], "nd_abc123")
        self.assertNotIn("secret1234567890", mask_redrelay_uri(u))

    def test_blocks_insecure_remote_http(self):
        with self.assertRaises(ValueError): parse_redrelay_uri("http://example.com/0")
        self.assertEqual(parse_redrelay_uri("http://127.0.0.1:3000/1")["db"], 1)

    def test_client_endpoint_build(self):
        c = RedRelay("redrelay://jrt_tok1234567890@redrelay.onrender.com/2?node=nd_test99")
        self.assertEqual(c._endpoint(""), "https://redrelay.onrender.com/v1/nd_test99/db/2")


    def test_ipv6_uri_reconstruction(self):
        p = parse_redrelay_uri("http://[::1]:3000/1")
        self.assertEqual(p["url"], "http://[::1]:3000")
        self.assertEqual(p["db"], 1)
        p2 = parse_redrelay_uri("redrelay://jrt_tok1234567890@[::1]:8443/2?node=nd_v6")
        self.assertEqual(p2["url"], "https://[::1]:8443")
        self.assertEqual(p2["db"], 2)
        self.assertIn("[::1]:8443", mask_redrelay_uri("redrelay://jrt_tok1234567890@[::1]:8443/2?node=nd_v6"))

class _FakeResponse:
    def __init__(self, status=200, body=b'{"ok": true, "result": "PONG"}', will_close=False):
        self.status = status
        self._body = body
        self.will_close = will_close
    def read(self):
        return self._body

class _FakeConnection:
    instances = []
    # Queue of behaviours consumed per request: _FakeResponse or Exception.
    behaviours = []
    def __init__(self, host, port=None, timeout=None, context=None):
        self.host, self.port, self.timeout, self.context = host, port, timeout, context
        self.sock = None
        self.requests = []
        self.closed = False
        _FakeConnection.instances.append(self)
    def request(self, method, path, body=None, headers=None):
        self.requests.append((method, path, body, headers))
        self._pending = _FakeConnection.behaviours.pop(0) if _FakeConnection.behaviours else _FakeResponse()
        if isinstance(self._pending, Exception):
            raise self._pending
    def getresponse(self):
        return self._pending
    def close(self):
        self.closed = True

class TestPersistentConnection(unittest.TestCase):
    def setUp(self):
        _FakeConnection.instances = []
        _FakeConnection.behaviours = []
        patcher = patch.object(client_mod, "HTTPSConnection", _FakeConnection)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.client = RedRelay("redrelay://jrt_tok1234567890@redrelay.onrender.com/2?node=nd_test99", timeout=3.0)
        self.addCleanup(self.client.close)

    def test_connection_reused_for_two_commands(self):
        self.assertEqual(self.client.ping(), "PONG")
        self.assertEqual(self.client.ping(), "PONG")
        self.assertEqual(len(_FakeConnection.instances), 1)
        conn = _FakeConnection.instances[0]
        self.assertEqual(len(conn.requests), 2)
        self.assertEqual(conn.timeout, 3.0)
        method, path, body, headers = conn.requests[0]
        self.assertEqual((method, path), ("POST", "/v1/nd_test99/db/2"))
        self.assertEqual(json.loads(body), ["PING"])
        self.assertEqual(headers["User-Agent"], "redrelay-py/1.0.2")
        self.assertEqual(headers["Connection"], "keep-alive")
        self.assertFalse(conn.closed)

    def test_transport_failure_raises_and_next_call_reconnects_without_retry(self):
        _FakeConnection.behaviours = [ConnectionResetError("boom"), _FakeResponse()]
        with self.assertRaises(RedRelayError) as cm:
            self.client.ping()
        self.assertEqual(cm.exception.status_code, 503)
        self.assertEqual(cm.exception.code, "NETWORK_ERROR")
        # Exactly one attempt was made for the failed command (no blind retry).
        self.assertEqual(len(_FakeConnection.instances), 1)
        self.assertEqual(len(_FakeConnection.instances[0].requests), 1)
        self.assertTrue(_FakeConnection.instances[0].closed)
        # Next call creates a fresh connection and succeeds.
        self.assertEqual(self.client.ping(), "PONG")
        self.assertEqual(len(_FakeConnection.instances), 2)

    def test_non_json_and_non_dict_responses_raise_redrelay_error(self):
        for body in (b"not json", b"", b'["ok"]', b'"ok"', b"123"):
            _FakeConnection.behaviours = [_FakeResponse(200, body)]
            with self.assertRaises(RedRelayError):
                self.client.ping()

    def test_http_error_body_mapping_preserved(self):
        _FakeConnection.behaviours = [_FakeResponse(403, b'{"ok": false, "error": "denied", "code": "FORBIDDEN"}')]
        with self.assertRaises(RedRelayError) as cm:
            self.client.ping()
        self.assertEqual((cm.exception.status_code, cm.exception.code, str(cm.exception)), (403, "FORBIDDEN", "denied"))
        _FakeConnection.behaviours = [_FakeResponse(502, b"bad gateway")]
        with self.assertRaises(RedRelayError) as cm:
            self.client.ping()
        self.assertEqual((cm.exception.status_code, cm.exception.code), (502, "HTTP_502"))

    def test_empty_keys_and_values_raise_value_error(self):
        for call in (self.client.delete, self.client.exists, self.client.mget):
            with self.assertRaises(ValueError):
                call()
        for call in (self.client.lpush, self.client.rpush, self.client.sadd):
            with self.assertRaises(ValueError):
                call("k")
        self.assertEqual(len(_FakeConnection.instances), 0)

    def test_close_and_context_manager(self):
        with RedRelay("redrelay://jrt_tok1234567890@redrelay.onrender.com/0") as c:
            self.assertEqual(c.ping(), "PONG")
        self.assertTrue(_FakeConnection.instances[-1].closed)
        # After close, a later call reconnects.
        self.assertEqual(c.ping(), "PONG")
        self.assertEqual(len(_FakeConnection.instances), 2)
        c.close()

if __name__ == "__main__": unittest.main()


