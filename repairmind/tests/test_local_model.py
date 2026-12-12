import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch

from repairmind import local_model


class _Handler(BaseHTTPRequestHandler):
    response_body = "{}"

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(length)
        body = json.dumps({"response": self.response_body}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class LocalModelClientTests(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.patches = [
            patch.object(local_model, "ENABLED", True),
            patch.object(local_model, "URL", f"http://127.0.0.1:{self.server.server_port}"),
            patch.object(local_model, "_down_until", 0.0),
        ]
        for item in self.patches:
            item.start()

    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_plan_parses_json_from_an_ollama_style_response(self):
        _Handler.response_body = '```json\n{"steps": [], "manual_review": true}\n```'
        self.assertEqual(local_model.plan({"os": "linux"}), {"steps": [], "manual_review": True})

    def test_invalid_model_output_starts_a_short_cooldown(self):
        _Handler.response_body = "not json"
        self.assertIsNone(local_model.plan({}))
        self.assertGreater(local_model._down_until, 0)


if __name__ == "__main__":
    unittest.main()
