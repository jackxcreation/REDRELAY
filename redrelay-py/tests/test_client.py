import unittest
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

if __name__ == "__main__": unittest.main()
