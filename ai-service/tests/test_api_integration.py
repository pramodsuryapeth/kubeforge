"""CI-safe API integration tests using FastAPI TestClient.

These run in-process (no external server). They validate request/response
contracts and auth boundaries for the AI service endpoints.
"""
import os
import tempfile
import unittest

_TMP = tempfile.mkdtemp(prefix='kf-ai-api-')
os.environ.setdefault('CASES_ENABLED', 'false')
os.environ.setdefault('CASES_PATH', os.path.join(_TMP, 'cases.json'))
os.environ.setdefault('DYNAMIC_KB_ENABLED', 'true')
os.environ.setdefault('DYNAMIC_KB_PATH', os.path.join(_TMP, 'dynamic_kb.json'))
os.environ.setdefault('AI_ADMIN_TOKEN', 'test-admin-token')
os.environ.setdefault('LOCAL_MODEL_ENABLED', 'false')

try:
    from fastapi.testclient import TestClient
    from app.main import app
    HTTPX_AVAILABLE = True
except Exception as exc:  # pragma: no cover - environment dependent
    HTTPX_AVAILABLE = False
    _IMPORT_ERR = exc
    TestClient = None
    app = None


@unittest.skipUnless(HTTPX_AVAILABLE, f'FastAPI TestClient/httpx unavailable: {globals().get("_IMPORT_ERR")}')
class ApiIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app)

    def test_health_and_knowledge_contract(self):
        health = self.client.get('/health')
        self.assertEqual(health.status_code, 200)
        body = health.json()
        self.assertEqual(body['status'], 'ok')
        self.assertGreater(body['knowledge_entries'], 0)
        self.assertIn('local_model', body)
        self.assertIn('reasoning', body)

        knowledge = self.client.get('/knowledge')
        self.assertEqual(knowledge.status_code, 200)
        entries = knowledge.json()
        self.assertIsInstance(entries, list)
        self.assertGreater(len(entries), 0)
        sample = entries[0]
        for key in ['id', 'title', 'os', 'risk_level', 'evidence_commands']:
            self.assertIn(key, sample)

    def test_diagnose_contract_and_validation(self):
        res = self.client.post('/diagnose', headers={'x-admin-token': 'test-admin-token'}, json={
            'vm_name': 'node1',
            'failure_info': 'Swap disabled — check failed',
            'evidence': [{'command': 'free -h', 'stdout': 'Swap: 1 0 1', 'stderr': '', 'exit_code': 0}],
            'os': 'linux',
            'issue_key': 'swap-enabled',
            'context': {'stage': 'preflight'},
        })
        self.assertEqual(res.status_code, 200)
        body = res.json()
        for key in ['root_cause', 'explanation', 'remediation_plan', 'confidence', 'risk_level', 'matched_knowledge', 'signals', 'planner']:
            self.assertIn(key, body)
        self.assertEqual(body['matched_id'], 'swap-enabled')
        self.assertTrue(body['remediation_plan'])

        bad = self.client.post('/diagnose', headers={'x-admin-token': 'test-admin-token'}, json={'vm_name': 'n1'})
        self.assertEqual(bad.status_code, 422)

    def test_probe_feedback_and_cases_contract(self):
        probe = self.client.post('/probe', headers={'x-admin-token': 'test-admin-token'}, json={
            'vm_name': 'node1',
            'failure_info': 'port 8080 already in use',
            'evidence': [],
            'os': 'linux',
            'issue_key': 'inst-port-in-use',
        })
        self.assertEqual(probe.status_code, 200)
        self.assertIn('commands', probe.json())
        self.assertIsInstance(probe.json()['commands'], list)

        feedback = self.client.post('/feedback', headers={'x-admin-token': 'test-admin-token'}, json={'matched_id': 'nonexistent-id', 'success': True})
        self.assertEqual(feedback.status_code, 200)
        self.assertEqual(feedback.json().get('status'), 'ignored')

        case = self.client.post('/cases', headers={'x-admin-token': 'test-admin-token'}, json={
            'signature': 'api-case-marker',
            'failure': 'service failed',
            'root_cause': 'unit failed',
            'matched_id': 'swap-enabled',
            'risk_level': 'low',
            'context': {'os': 'linux'},
            'commands': ['systemctl restart demo'],
            'success': True,
        })
        self.assertEqual(case.status_code, 200)
        self.assertIn(case.json().get('status'), {'recorded', 'ignored'})

    def test_dynamic_kb_admin_boundary(self):
        denied = self.client.get('/dynamic-kb')
        self.assertEqual(denied.status_code, 403)
        denied2 = self.client.get('/dynamic-kb', headers={'x-admin-token': 'wrong'})
        self.assertEqual(denied2.status_code, 403)

        ok = self.client.get('/dynamic-kb', headers={'x-admin-token': 'test-admin-token'})
        self.assertEqual(ok.status_code, 200)
        body = ok.json()
        self.assertIn('entries', body)
        self.assertIn('status', body)

        created = self.client.post('/dynamic-kb/candidates', headers={'x-admin-token': 'test-admin-token'}, json={
            'signature': 'api-dyn-marker',
            'failure': 'service failed',
            'root_cause': 'stale state',
            'risk_level': 'medium',
            'context': {'os': 'linux'},
            'commands': ['systemctl restart demo'],
            'verified': True,
        })
        self.assertEqual(created.status_code, 200)
        self.assertIn(created.json().get('status'), {'candidate', 'ignored'})


if __name__ == '__main__':
    unittest.main()


    def test_phase1_shared_service_token_on_diagnose_feedback_cases_stats(self):
        diagnose_json = {'vm_name': 'n1', 'failure_info': 'x'}
        self.assertEqual(self.client.post('/diagnose', json=diagnose_json).status_code, 403)
        self.assertEqual(self.client.post('/diagnose', headers={'x-admin-token': 'wrong'}, json=diagnose_json).status_code, 403)
        self.assertEqual(self.client.post('/feedback', json={'matched_id': 'swap-enabled', 'success': True}).status_code, 403)
        self.assertEqual(self.client.post('/cases', json={'signature': 'x', 'commands': ['systemctl restart demo']}).status_code, 403)
        self.assertEqual(self.client.get('/stats').status_code, 403)
        self.assertEqual(self.client.get('/stats', headers={'x-admin-token': 'test-admin-token'}).status_code, 200)
