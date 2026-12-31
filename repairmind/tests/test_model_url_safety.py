"""SSRF hardening for operator-supplied local model URLs."""
import unittest
from unittest import mock

from repairmind import local_model
from repairmind.local_model import _local_model_name, _safe_model_url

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

    def test_external_llm_hosts_are_refused(self):
        public = [(2, 1, 6, "", ("104.18.7.192", 0))]
        with mock.patch.object(local_model.socket, "getaddrinfo", return_value=public):
            for raw in (
                "https://api.openai.com/v1", "https://ollama.com", "http://8.8.8.8:11434",
                "http://[2606:4700::1111]:11434", "http://134744072", "http://0x08080808", "http://0.0.0.0:11434",
            ):
                self.assertEqual(_safe_model_url(raw, _DEFAULT), _DEFAULT, raw)

    def test_dns_names_need_only_private_addresses(self):
        def answers(*ips):
            return mock.patch.object(local_model.socket, "getaddrinfo", return_value=[(2, 1, 6, "", (ip, 0)) for ip in ips])
        url = "http://ollama.corp.example:11434"
        with answers("10.1.2.3"):
            self.assertEqual(_safe_model_url(url, _DEFAULT), url)
        with answers("10.1.2.3", "8.8.8.8"):
            self.assertEqual(_safe_model_url(url, _DEFAULT), _DEFAULT)
        with mock.patch.object(local_model.socket, "getaddrinfo", side_effect=OSError):
            self.assertEqual(_safe_model_url(url, _DEFAULT), _DEFAULT)

    def test_ollama_cloud_models_are_refused(self):
        for name in ("gpt-oss:120b-cloud", "qwen3-coder:cloud", "", None):
            self.assertEqual(_local_model_name(name, "local"), "local", name)
        self.assertEqual(_local_model_name("qwen2.5:3b-instruct", "local"), "qwen2.5:3b-instruct")

    def test_default_is_used_when_empty(self):
        self.assertEqual(_safe_model_url("", _DEFAULT), _DEFAULT)


if __name__ == "__main__":
    unittest.main()
