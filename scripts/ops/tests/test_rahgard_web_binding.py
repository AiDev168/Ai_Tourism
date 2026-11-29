import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rahgard_web_binding import loopback_web_port


class WebBindingTests(unittest.TestCase):
    def test_uses_configured_loopback_port(self):
        self.assertEqual(loopback_web_port(json.dumps({"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "18081"}]})), 18081)

    def test_rejects_public_bind(self):
        with self.assertRaisesRegex(ValueError, "loopback"):
            loopback_web_port(json.dumps({"8080/tcp": [{"HostIp": "0.0.0.0", "HostPort": "18081"}]}))

    def test_rejects_duplicate_bindings(self):
        with self.assertRaisesRegex(ValueError, "exactly one"):
            loopback_web_port(json.dumps({"8080/tcp": [
                {"HostIp": "127.0.0.1", "HostPort": "18081"},
                {"HostIp": "127.0.0.1", "HostPort": "18082"},
            ]}))

    def test_rejects_missing_and_invalid_ports(self):
        for bindings in ({}, {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "80"}]},
                         {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "abc"}]}):
            with self.subTest(bindings=bindings), self.assertRaises(ValueError):
                loopback_web_port(json.dumps(bindings))


if __name__ == "__main__":
    unittest.main()
