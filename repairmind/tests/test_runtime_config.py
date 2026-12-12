"""Request-scoped AI configuration: validation, isolation and fallbacks.

These tests prove that tenant/platform settings forwarded by the backend take
effect only for the request that carried them, never leak into another request,
and never accept infrastructure secrets.
"""
import os
import tempfile
import unittest
from unittest import mock

from repairmind import cases, dynamic_kb, local_model, reasoning, runtime_config
from repairmind.main import diagnose_endpoint
from repairmind.schemas import DiagnoseRequest


def _activate(overrides=None, tenant=None):
    return runtime_config.activate(runtime_config.build(overrides, tenant))


class SanitizeTests(unittest.TestCase):
    def test_explicit_false_and_zero_are_preserved(self):
        out = runtime_config.sanitize({
            "enabled": False,
            "dynamicApplyEnabled": "false",
            "maxCases": 0,
            "maxDynamicKbEntries": "12",
        })
        self.assertIs(out["enabled"], False)
        self.assertIs(out["dynamicApplyEnabled"], False)
        self.assertEqual(out["maxCases"], 0)
        self.assertEqual(out["maxDynamicKbEntries"], 12)

    def test_secret_and_infrastructure_keys_are_rejected(self):
        out = runtime_config.sanitize({
            "AI_ADMIN_TOKEN": "leak",
            "LOCAL_MODEL_URL": "http://evil",
            "MONGODB_URI": "mongodb://evil",
            "jwt_secret": "leak",
            "localModel": "mistral",
        })
        self.assertEqual(out, {"localModel": "mistral"})

    def test_invalid_values_fall_back(self):
        out = runtime_config.sanitize({
            "enabled": "not-a-bool",
            "maxCases": "many",
            "localModel": "   ",
        })
        self.assertEqual(out, {})

    def test_numbers_are_clamped(self):
        out = runtime_config.sanitize({"maxCases": 10 ** 9})
        self.assertEqual(out["maxCases"], 100000)
        out = runtime_config.sanitize({"maxCases": -5})
        self.assertEqual(out["maxCases"], 0)


class ScopingTests(unittest.TestCase):
    def test_context_applies_only_inside_the_request(self):
        token = _activate({"localModelEnabled": True}, "tenant-a")
        try:
            self.assertTrue(local_model.model_enabled())
            self.assertEqual(runtime_config.tenant_id(), "tenant-a")
        finally:
            runtime_config.reset(token)

        token = _activate({"localModelEnabled": False}, "tenant-a")
        try:
            self.assertFalse(local_model.model_enabled())
        finally:
            runtime_config.reset(token)

        # After reset the accessor mirrors the legacy env-backed global again.
        self.assertEqual(local_model.model_enabled(), bool(local_model.ENABLED))
        self.assertIsNone(runtime_config.tenant_id())

    def test_reasoning_toggle_is_request_scoped(self):
        token = _activate({"highLevelReasoningEnabled": False})
        try:
            self.assertFalse(reasoning.enabled())
            self.assertFalse(reasoning.status()["enabled"])
        finally:
            runtime_config.reset(token)
        self.assertEqual(reasoning.enabled(), bool(reasoning.ENABLED))

    def test_two_tenants_do_not_share_config(self):
        token_a = _activate({"localModel": "model-a"}, "tenant-a")
        try:
            self.assertEqual(local_model._cfg("localModel", local_model.MODEL), "model-a")
            token_b = _activate({"localModel": "model-b"}, "tenant-b")
            try:
                self.assertEqual(local_model._cfg("localModel", local_model.MODEL), "model-b")
            finally:
                runtime_config.reset(token_b)
            # Back on tenant A after the nested request finished.
            self.assertEqual(local_model._cfg("localModel", local_model.MODEL), "model-a")
        finally:
            runtime_config.reset(token_a)

    def test_cases_and_dynamic_kb_store_paths_are_tenant_scoped(self):
        token = _activate({}, "tenant-a")
        try:
            cases_a = cases._store_file()
            kb_a = dynamic_kb._store_file()
            self.assertIn("tenant-tenant-a", cases_a)
            self.assertIn("tenant-tenant-a", kb_a)
        finally:
            runtime_config.reset(token)
        token = _activate({}, "tenant-b")
        try:
            self.assertNotEqual(cases._store_file(), cases_a)
            self.assertNotEqual(dynamic_kb._store_file(), kb_a)
        finally:
            runtime_config.reset(token)
        self.assertNotIn("tenant-", cases._store_file())


class TenantStoreIsolationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="kubeforge-ai-tenant-")

    def _payload(self, signature):
        return {
            "signature": signature,
            "failure": "service did not start",
            "root_cause": "stale state",
            "risk_level": "medium",
            "context": {"os": "linux", "stage": "install"},
            "commands": ["systemctl restart demo"],
        }

    def test_verified_case_does_not_cross_tenants(self):
        base = os.path.join(self.tmp, "cases.json")
        with mock.patch.object(cases, "_STORE_PATH", base):
            token_a = _activate({"casesEnabled": True}, "tenant-a")
            try:
                case_id = cases.record_case(self._payload("tenant a marker"))
                self.assertTrue(case_id)
                self.assertIn(case_id, cases.known_ids())
            finally:
                runtime_config.reset(token_a)

            token_b = _activate({"casesEnabled": True}, "tenant-b")
            try:
                self.assertEqual(cases._load(), [])
                self.assertEqual(cases.known_ids(), set())
            finally:
                runtime_config.reset(token_b)

            token_a = _activate({"casesEnabled": True}, "tenant-a")
            try:
                self.assertIn(case_id, cases.known_ids())
            finally:
                runtime_config.reset(token_a)

    def test_disabled_flags_suppress_learning(self):
        base = os.path.join(self.tmp, "cases.json")
        kb_path = os.path.join(self.tmp, "dynamic_kb.json")
        with mock.patch.object(cases, "_STORE_PATH", base), \
                mock.patch.object(dynamic_kb, "_STORE_PATH", kb_path):
            token = _activate({"casesEnabled": False, "dynamicKbEnabled": False}, "tenant-a")
            try:
                self.assertIsNone(cases.record_case(self._payload("disabled marker")))
                self.assertIsNone(dynamic_kb.propose(self._payload("disabled marker")))
            finally:
                runtime_config.reset(token)


class EndpointScopingTests(unittest.TestCase):
    def test_diagnose_endpoint_honours_forwarded_reasoning_flag(self):
        enabled = diagnose_endpoint(DiagnoseRequest(
            vm_name="vm1",
            failure_info="an entirely unknown failure xyz",
            config={"highLevelReasoningEnabled": True},
        ))
        self.assertIsNotNone(enabled.reasoning)

        disabled = diagnose_endpoint(DiagnoseRequest(
            vm_name="vm1",
            failure_info="an entirely unknown failure xyz",
            config={"highLevelReasoningEnabled": False},
        ))
        self.assertIsNone(disabled.reasoning)

    def test_config_does_not_leak_from_one_call_to_the_next(self):
        diagnose_endpoint(DiagnoseRequest(
            vm_name="vm1",
            failure_info="an entirely unknown failure xyz",
            tenant_id="tenant-a",
            config={"localModelEnabled": False, "highLevelReasoningEnabled": False},
        ))
        self.assertIsNone(runtime_config.current())
        self.assertEqual(local_model.model_enabled(), bool(local_model.ENABLED))
        self.assertEqual(reasoning.enabled(), bool(reasoning.ENABLED))


if __name__ == "__main__":
    unittest.main()
