"""BYO teacher proposals are inert until an operator attests host verification.

The teacher itself runs outside this service. These tests cover the intake
boundary: validation, de-duplication, eligibility, promotion to an unapproved
dynamic-KB candidate, and the authenticated API shape.
"""
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-teacher-test-")
os.environ["TEACHER_PROPOSALS_ENABLED"] = "true"
os.environ["TEACHER_PROPOSALS_PATH"] = os.path.join(_TMP_DIR, "teacher_proposals.json")
os.environ["DYNAMIC_KB_ENABLED"] = "true"
os.environ["DYNAMIC_KB_PATH"] = os.path.join(_TMP_DIR, "dynamic_kb.json")
os.environ["CASES_ENABLED"] = "true"
os.environ["CASES_PATH"] = os.path.join(_TMP_DIR, "cases.json")
os.environ["AI_ADMIN_TOKEN"] = "test-admin-token"
os.environ["LOCAL_MODEL_ENABLED"] = "false"

from app import dynamic_kb, teacher  # noqa: E402


def proposal(**overrides):
    payload = {
        "signature": "teacher-quartz-marker-9917",
        "failure": "quartz service did not start",
        "root_cause": "stale unit state after upgrade",
        "risk_level": "medium",
        "context": {"os": "linux", "stage": "install", "software": "quartz"},
        "commands": ["systemctl restart kubelet"],
        "model": "teacher-large-v1",
        "notes": "proposed from a larger offline model",
    }
    payload.update(overrides)
    return payload


class TeacherProposalTests(unittest.TestCase):
    def setUp(self):
        teacher.reset_for_tests(os.path.join(_TMP_DIR, "teacher_proposals.json"), enabled=True)
        dynamic_kb.reset_for_tests(os.path.join(_TMP_DIR, "dynamic_kb.json"), enabled=True)

    def tearDown(self):
        teacher.reset_for_tests(os.path.join(_TMP_DIR, "empty-teacher.json"), enabled=False)
        dynamic_kb.reset_for_tests(os.path.join(_TMP_DIR, "empty-dynamic.json"), enabled=False)

    def test_proposal_is_inert_and_never_enters_retrieval(self):
        result = teacher.propose(proposal())
        self.assertTrue(result["id"])
        self.assertEqual(result["status"], "proposed")
        self.assertTrue(result["eligible_for_promotion"])
        self.assertEqual(teacher.list_proposals()[0]["status"], "proposed")
        # No dynamic entry exists before promotion, so nothing is retrievable.
        self.assertEqual(dynamic_kb.list_entries(), [])
        self.assertEqual(dynamic_kb.known_ids(), set())
        self.assertIn("teacher-quartz-marker-9917", teacher.list_proposals()[0]["signature"])

    def test_identical_proposals_dedupe_across_teachers(self):
        first = teacher.propose(proposal(model="teacher-a"))
        second = teacher.propose(proposal(model="teacher-b"))
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(teacher.list_proposals()), 1)
        stored = teacher.list_proposals()[0]
        self.assertEqual(stored["observed"], 2)
        self.assertEqual(stored["models"], ["teacher-a", "teacher-b"])

        other = teacher.propose(proposal(commands=["systemctl restart containerd"]))
        self.assertNotEqual(first["id"], other["id"])
        self.assertEqual(len(teacher.list_proposals()), 2)

    def test_unsafe_commands_are_stored_but_not_promotable(self):
        result = teacher.propose(proposal(commands=["rm -rf /"]))
        self.assertTrue(result["id"])
        self.assertFalse(result["eligible_for_promotion"])
        self.assertTrue(result["blockers"])
        stored = teacher.list_proposals()[0]
        self.assertEqual(stored["risk_level"], "high")
        candidate_id, reason = teacher.promote(result["id"], "admin@example.com")
        self.assertIsNone(candidate_id)
        self.assertIn("destructive", reason)
        self.assertEqual(dynamic_kb.list_entries(), [])

    def test_promotion_creates_an_unapproved_candidate(self):
        result = teacher.propose(proposal())
        candidate_id, reason = teacher.promote(result["id"], "operator@example.com")
        self.assertIsNone(reason)
        self.assertTrue(candidate_id)
        self.assertEqual(teacher.list_proposals()[0]["status"], "promoted")
        self.assertEqual(teacher.list_proposals()[0]["verified_by"], "operator@example.com")

        entries = dynamic_kb.list_entries()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["status"], "candidate")
        self.assertNotIn(candidate_id, dynamic_kb.known_ids())

        # A second promotion is refused; the existing candidate is untouched.
        again, again_reason = teacher.promote(result["id"], "operator@example.com")
        self.assertIsNone(again)
        self.assertIn("already promoted", again_reason)

        # Only the existing human approval makes it retrievable.
        self.assertTrue(dynamic_kb.approve(candidate_id, "approver@example.com"))
        self.assertIn(candidate_id, dynamic_kb.known_ids())

    def test_promotion_requires_attestation(self):
        result = teacher.propose(proposal())
        candidate_id, reason = teacher.promote(result["id"], "")
        self.assertIsNone(candidate_id)
        self.assertIn("attestation", reason)
        self.assertEqual(teacher.list_proposals()[0]["status"], "proposed")
        self.assertEqual(dynamic_kb.list_entries(), [])

    def test_rejected_proposal_is_never_revived(self):
        result = teacher.propose(proposal())
        self.assertTrue(teacher.reject(result["id"], "not reproducible"))
        self.assertEqual(teacher.list_proposals()[0]["status"], "rejected")
        self.assertIsNone(teacher.propose(proposal()))
        self.assertEqual(len(teacher.list_proposals()), 1)
        candidate_id, _ = teacher.promote(result["id"], "operator@example.com")
        self.assertIsNone(candidate_id)

    def test_invalid_proposals_are_ignored(self):
        self.assertIsNone(teacher.propose({"signature": "", "commands": []}))
        self.assertIsNone(teacher.propose({"signature": "x", "commands": []}))
        self.assertIsNone(teacher.propose("not a mapping"))

    def test_disabled_intake_records_nothing(self):
        teacher.reset_for_tests(os.path.join(_TMP_DIR, "disabled.json"), enabled=False)
        self.assertIsNone(teacher.propose(proposal()))
        self.assertEqual(teacher.list_proposals(), [])


try:
    from fastapi.testclient import TestClient
    from app.main import app
    HTTPX_AVAILABLE = True
except Exception as exc:  # pragma: no cover - environment dependent
    HTTPX_AVAILABLE = False
    _IMPORT_ERR = exc
    TestClient = None
    app = None


@unittest.skipUnless(HTTPX_AVAILABLE, f"FastAPI TestClient/httpx unavailable: {globals().get('_IMPORT_ERR')}")
class TeacherApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(app)

    def setUp(self):
        teacher.reset_for_tests(os.path.join(_TMP_DIR, "teacher_proposals.json"), enabled=True)
        dynamic_kb.reset_for_tests(os.path.join(_TMP_DIR, "dynamic_kb.json"), enabled=True)

    def test_admin_token_is_required(self):
        self.assertEqual(self.client.get("/teacher/proposals").status_code, 403)
        self.assertEqual(self.client.post("/teacher/proposals", json=proposal()).status_code, 403)

    def test_propose_list_promote_and_reject_contract(self):
        created = self.client.post(
            "/teacher/proposals",
            json=proposal(),
            headers={"X-Admin-Token": "test-admin-token"},
        )
        self.assertEqual(created.status_code, 200)
        body = created.json()
        self.assertEqual(body["status"], "proposed")
        entry_id = body["id"]

        listed = self.client.get("/teacher/proposals", headers={"X-Admin-Token": "test-admin-token"})
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.json()["proposals"][0]["id"], entry_id)
        self.assertEqual(listed.json()["proposals"][0]["status"], "proposed")

        promoted = self.client.post(
            f"/teacher/proposals/{entry_id}/promote",
            json={"verified_by": "operator@example.com"},
            headers={"X-Admin-Token": "test-admin-token"},
        )
        self.assertEqual(promoted.status_code, 200)
        self.assertTrue(promoted.json()["candidate_id"])
        self.assertEqual(dynamic_kb.list_entries()[0]["status"], "candidate")

        rejected = self.client.post(
            f"/teacher/proposals/{entry_id}/reject",
            json={"reason": "already promoted"},
            headers={"X-Admin-Token": "test-admin-token"},
        )
        self.assertEqual(rejected.status_code, 404)

    def test_promote_rejects_an_unsafe_proposal(self):
        created = self.client.post(
            "/teacher/proposals",
            json=proposal(commands=["rm -rf /"]),
            headers={"X-Admin-Token": "test-admin-token"},
        )
        entry_id = created.json()["id"]
        promoted = self.client.post(
            f"/teacher/proposals/{entry_id}/promote",
            json={"verified_by": "operator@example.com"},
            headers={"X-Admin-Token": "test-admin-token"},
        )
        self.assertEqual(promoted.status_code, 409)
        self.assertIn("destructive", promoted.json()["detail"])
        self.assertEqual(dynamic_kb.list_entries(), [])
