"""Phase 4 resource/security limits for the AI service.

These tests pin the request-size guard, Pydantic field caps and the
configuration sanitizer so a direct caller cannot exhaust memory or smuggle
infrastructure values through the forwarded config block.
"""
import unittest

from pydantic import ValidationError

from repairmind import runtime_config
from repairmind import main as main_module
from repairmind.schemas import DiagnoseRequest, DynamicCandidateRequest, EvidenceItem


class ConfigLimitsTests(unittest.TestCase):
    def test_tenant_id_is_length_capped(self):
        cfg = runtime_config.build({}, "t" * 500)
        self.assertEqual(len(cfg.tenant_id), 120)

    def test_only_allowed_keys_survive_and_secret_looking_keys_are_dropped(self):
        payload = {f"junk{i}": i for i in range(100)}
        payload.update({
            "localModel": "model",
            "AI_ADMIN_TOKEN": "leak",
            "LOCAL_MODEL_URL": "http://evil",
            "maxCases": 7,
        })
        cfg = runtime_config.build(payload, "tenant")
        self.assertEqual(cfg.values.get("localModel"), "model")
        self.assertEqual(cfg.values.get("maxCases"), 7)
        self.assertNotIn("AI_ADMIN_TOKEN", cfg.values)
        self.assertNotIn("LOCAL_MODEL_URL", cfg.values)
        self.assertLessEqual(len(cfg.values), len(runtime_config._ALLOWED_BOOL_KEYS) + len(runtime_config._ALLOWED_NUM_KEYS) + 1)


class SchemaLimitsTests(unittest.TestCase):
    def test_vm_name_and_failure_info_are_bounded(self):
        with self.assertRaises(ValidationError):
            DiagnoseRequest(vm_name="x" * 121, failure_info="ok")
        with self.assertRaises(ValidationError):
            DiagnoseRequest(vm_name="vm", failure_info="x" * 20001)

    def test_evidence_and_commands_lists_are_bounded(self):
        with self.assertRaises(ValidationError):
            DiagnoseRequest(
                vm_name="vm",
                failure_info="f",
                evidence=[EvidenceItem(command="id")] * 51,
            )
        with self.assertRaises(ValidationError):
            DynamicCandidateRequest(signature="s", commands=["true"] * 51)

    def test_evidence_strings_are_bounded(self):
        with self.assertRaises(ValidationError):
            EvidenceItem(command="x" * 2001)
        with self.assertRaises(ValidationError):
            EvidenceItem(stdout="x" * 20001)


class BodyLimitTests(unittest.TestCase):
    def test_oversized_body_is_rejected_before_parsing(self):
        from fastapi.testclient import TestClient

        client = TestClient(main_module.app)
        original = main_module._MAX_REQUEST_BYTES
        main_module._MAX_REQUEST_BYTES = 16
        try:
            res = client.post("/probe", json={"vm_name": "vm", "failure_info": "a" * 100})
            self.assertEqual(res.status_code, 413)
            self.assertIn("too large", res.json()["detail"].lower())
        finally:
            main_module._MAX_REQUEST_BYTES = original

    def test_normal_request_still_passes_the_body_guard(self):
        from fastapi.testclient import TestClient

        client = TestClient(main_module.app)
        res = client.get("/health")
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["status"], "ok")


if __name__ == "__main__":
    unittest.main()
