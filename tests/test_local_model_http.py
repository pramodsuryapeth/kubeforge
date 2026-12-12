"""HTTP-boundary smoke test for the optional local Ollama planner.

The Python unit tests mock plan()/similarity() at the function level. This one
starts a real local HTTP server that speaks Ollama's /api/generate and
/api/embed shapes, so the request payload, JSON extraction, timeout and
fallback paths are exercised over the network without pulling a multi-GB model.
"""
import json
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from repairmind import local_model

STATE = {
    "mode": "ok",
    "generate_requests": [],
    "embed_requests": [],
}


class OllamaStub(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(length).decode("utf-8") or "{}")

    def _reply(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        payload = self._body()
        if self.path == "/api/generate":
            STATE["generate_requests"].append(payload)
            if STATE["mode"] == "slow":
                time.sleep(0.6)
            # Ollama wraps JSON in a response string; the planner must extract it.
            answer = json.dumps({
                "root_cause": "download failed",
                "explanation": "retry the transfer",
                "steps": [{"source_id": "inst-download-failed", "step_index": 0}],
                "confidence": 0.8,
                "manual_review": False,
            })
            self._reply({"model": payload.get("model"), "response": f"Sure:\n{answer}\nDone.", "done": True})
            return
        if self.path == "/api/embed":
            STATE["embed_requests"].append(payload)
            if STATE["mode"] == "bad":
                self._reply({"model": payload.get("model"), "embeddings": [[1, 0]]})
                return
            vectors = []
            for index, text in enumerate(payload.get("input") or []):
                vectors.append([1.0, 0.0] if index == 0 else [0.9 - 0.3 * index, 0.1 * index])
            self._reply({"model": payload.get("model"), "embeddings": vectors})
            return
        self._reply({"error": "not found"}, status=404)


class LocalModelHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), OllamaStub)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def setUp(self):
        STATE["mode"] = "ok"
        STATE["generate_requests"] = []
        STATE["embed_requests"] = []
        self.saved = {
            "ENABLED": local_model.ENABLED,
            "URL": local_model.URL,
            "MODEL": local_model.MODEL,
            "TIMEOUT": local_model.TIMEOUT,
            "_down_until": local_model._down_until,
            "EMBEDDINGS_ENABLED": local_model.EMBEDDINGS_ENABLED,
            "EMBEDDINGS_URL": local_model.EMBEDDINGS_URL,
            "_embedding_cache": dict(local_model._embedding_cache),
            "_embeddings_down_until": local_model._embeddings_down_until,
        }
        local_model.ENABLED = True
        local_model.URL = self.url
        local_model.MODEL = "qwen2.5:3b-instruct"
        local_model.TIMEOUT = 2.0
        local_model._down_until = 0.0
        local_model.EMBEDDINGS_ENABLED = False
        local_model.EMBEDDINGS_URL = self.url
        local_model._embedding_cache = {}
        local_model._embeddings_down_until = 0.0

    def tearDown(self):
        for key, value in self.saved.items():
            setattr(local_model, key, value)

    def test_generate_request_shape_and_json_extraction(self):
        result = local_model.plan({
            "os": "linux",
            "issue_key": "inst-download-failed",
            "failure_info": "download failed",
            "signatures": ["curl: (28)"],
            "evidence": [{"command": "install.sh", "stdout": "", "stderr": "curl: (28)", "exit_code": 1}],
            "entries": [{
                "id": "inst-download-failed",
                "title": "Download failed",
                "risk_level": "low",
                "remediation": [{"action": "retry_download", "description": "Retry", "command": "sleep 10"}],
            }],
        })
        self.assertIsInstance(result, dict)
        self.assertEqual(result["steps"], [{"source_id": "inst-download-failed", "step_index": 0}])
        self.assertEqual(len(STATE["generate_requests"]), 1)
        request = STATE["generate_requests"][0]
        self.assertEqual(request["model"], "qwen2.5:3b-instruct")
        self.assertEqual(request["format"], "json")
        self.assertIs(request["stream"], False)
        self.assertEqual(request["options"]["temperature"], 0)
        self.assertIn("inst-download-failed", request["prompt"])
        self.assertIn("sleep 10", request["prompt"])

    def test_timeout_enters_cooldown_without_raising(self):
        STATE["mode"] = "slow"
        local_model.TIMEOUT = 0.15
        self.assertIsNone(local_model.plan({"entries": []}))
        self.assertGreater(local_model._down_until, time.monotonic())
        self.assertIsNone(local_model.plan({"entries": []}))
        self.assertEqual(len(STATE["generate_requests"]), 1, "cooldown must suppress repeat calls")

    def test_embed_round_trip_and_invalid_vector_fallback(self):
        local_model.EMBEDDINGS_ENABLED = True
        scores = local_model.similarity("download failed", ["download failed", "unrelated"])
        self.assertEqual(len(scores), 2)
        self.assertGreater(scores[0], scores[1])
        self.assertEqual(len(STATE["embed_requests"]), 1)
        self.assertEqual(STATE["embed_requests"][0]["model"], local_model.EMBEDDINGS_MODEL)

        local_model._embedding_cache = {}
        local_model._embeddings_down_until = 0.0
        STATE["mode"] = "bad"
        self.assertIsNone(local_model.similarity("download failed", ["a", "b"]))
        self.assertGreater(local_model._embeddings_down_until, time.monotonic())


if __name__ == "__main__":
    unittest.main()
