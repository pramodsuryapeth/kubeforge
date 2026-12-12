"""SSRF hardening for operator-supplied local model URLs."""
import unittest

from repairmind.local_model import _safe_model_url

_DEFAULT = "http://127.0.0.1:11434"


class SafeModelUrlTests(unittest.TestCase):
    def test_local_and_private_hosts_are_allowed(self):
        self.assertEqual(_safe_model_url("http://ollama:11434", _DEFAULT), "http://ollama:11434")
        self.assertEqual(_safe_model_url("http://127.0.0.1:11434", _DEFAULT), "http://127.0.0.1:11434")
        self.assertEqual(_safe_model_url("http://192.168.1.10:11434/", _DEFAULT), "http://192.168.1.10:11434")

    def test_https_is_allowed(self):
        self.assertEqual(_safe_model_url("https://ollama.internal", _DEFAULT), "https://ollama.internal")

    def test_non_http_schemes_rejected(self):
        for raw in ("ftp://x", "file:///etc/passwd", "gopher://x", "javascript:x", "garbage"):
            self.assertEqual(_safe_model_url(raw, _DEFAULT), _DEFAULT, raw)

    def test_embedded_credentials_rejected(self):
        self.assertEqual(_safe_model_url("http://user:pw@host", _DEFAULT), _DEFAULT)

    def test_cloud_metadata_hosts_blocked(self):
        for raw in (
            "http://169.254.169.254/latest/meta-data",
            "http://169.254.170.2",
            "http://metadata.google.internal",
            "http://metadata",
        ):
            self.assertEqual(_safe_model_url(raw, _DEFAULT), _DEFAULT, raw)

    def test_default_is_used_when_empty(self):
        self.assertEqual(_safe_model_url("", _DEFAULT), _DEFAULT)


if __name__ == "__main__":
    unittest.main()
