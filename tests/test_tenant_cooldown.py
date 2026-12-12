"""Concurrent-tenant safety for shared local-model cooldowns and caches."""
import unittest

from repairmind import runtime_config, local_model


def _activate(tenant_id):
    return runtime_config.activate(runtime_config.build({}, tenant_id=tenant_id))


class TenantCooldownIsolationTests(unittest.TestCase):
    def setUp(self):
        self._saved_down = local_model._down_until
        self._saved_by_tenant = dict(local_model._down_until_by_tenant)
        self._saved_embeddings = local_model._embeddings_down_until
        self._saved_embeddings_by_tenant = dict(local_model._embeddings_down_until_by_tenant)
        local_model._down_until = 0.0
        local_model._down_until_by_tenant.clear()
        local_model._embeddings_down_until = 0.0
        local_model._embeddings_down_until_by_tenant.clear()

    def tearDown(self):
        local_model._down_until = self._saved_down
        local_model._down_until_by_tenant.clear()
        local_model._down_until_by_tenant.update(self._saved_by_tenant)
        local_model._embeddings_down_until = self._saved_embeddings
        local_model._embeddings_down_until_by_tenant.clear()
        local_model._embeddings_down_until_by_tenant.update(self._saved_embeddings_by_tenant)

    def test_one_tenant_failure_does_not_suppress_another(self):
        token_a = _activate("tenant-a")
        try:
            local_model._set_model_down(float("inf"))
            self.assertTrue(local_model._model_down())
        finally:
            runtime_config.reset(token_a)

        token_b = _activate("tenant-b")
        try:
            self.assertFalse(local_model._model_down())
        finally:
            runtime_config.reset(token_b)

    def test_one_tenant_embeddings_failure_does_not_suppress_another(self):
        token_a = _activate("tenant-a")
        try:
            local_model._set_embeddings_down(float("inf"))
            self.assertTrue(local_model._embeddings_down())
        finally:
            runtime_config.reset(token_a)

        token_b = _activate("tenant-b")
        try:
            self.assertFalse(local_model._embeddings_down())
        finally:
            runtime_config.reset(token_b)

    def test_same_tenant_requests_share_their_own_cooldown(self):
        token = _activate("tenant-a")
        try:
            local_model._set_model_down(float("inf"))
            self.assertTrue(local_model._model_down())
        finally:
            runtime_config.reset(token)

        token = _activate("tenant-a")
        try:
            self.assertTrue(local_model._model_down())
        finally:
            runtime_config.reset(token)

    def test_unscoped_calls_keep_legacy_shared_cooldown(self):
        local_model._down_until = float("inf")
        self.assertTrue(local_model._model_down())


if __name__ == "__main__":
    unittest.main()
