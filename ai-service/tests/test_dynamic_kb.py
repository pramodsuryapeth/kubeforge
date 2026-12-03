"""Approval-gated dynamic knowledge: candidates are inert until a human approves.

Environment is pointed at a temporary store before importing the app modules so
no test can write into the real ai-service/data directory.
"""
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-dynamic-kb-test-")
os.environ["DYNAMIC_KB_ENABLED"] = "true"
os.environ["DYNAMIC_KB_PATH"] = os.path.join(_TMP_DIR, "dynamic_kb.json")
os.environ["CASES_ENABLED"] = "true"
os.environ["CASES_PATH"] = os.path.join(_TMP_DIR, "cases.json")
os.environ["AI_ADMIN_TOKEN"] = "test-admin-token"

from fastapi import HTTPException  # noqa: E402

from app import cases, dynamic_kb, retriever  # noqa: E402
from app import main  # noqa: E402
from app.schemas import (  # noqa: E402
    ApprovalRequest, DynamicCandidateRequest, RejectRequest, VerifiedCaseRequest,
)

ADMIN = "test-admin-token"


def payload(signature="quartz-sync-marker-7781", commands=None, risk="medium"):
    return {
        "signature": signature,
        "failure": "quartz service did not start",
        "root_cause": "stale unit state after upgrade",
        "risk_level": risk,
        "context": {"os": "linux", "stage": "install", "software": "quartz"},
        "commands": commands if commands is not None else ["systemctl restart kubelet"],
    }


class DynamicKnowledgeTests(unittest.TestCase):
    def setUp(self):
        dynamic_kb.reset_for_tests(os.path.join(_TMP_DIR, "dynamic_kb.json"), enabled=True)
        cases.reset_for_tests(os.path.join(_TMP_DIR, "cases.json"), enabled=True)

    def tearDown(self):
        # Never leak learned entries into the diagnose / golden-set suites.
        dynamic_kb.reset_for_tests(os.path.join(_TMP_DIR, "empty-dynamic.json"), enabled=False)
        cases.reset_for_tests(os.path.join(_TMP_DIR, "empty-cases.json"), enabled=False)

    def test_candidate_is_inert_until_approved(self):
        entry_id = dynamic_kb.propose(payload())
        self.assertTrue(entry_id)
        self.assertEqual(dynamic_kb.list_entries()[0]["status"], "candidate")
        self.assertNotIn(entry_id, dynamic_kb.known_ids())

        query = "quartz-sync-marker-7781 quartz service did not start"
        before = [hit.entry["id"] for hit in retriever.retrieve(query, top_k=10, os="linux")]
        self.assertNotIn(entry_id, before)

        self.assertTrue(dynamic_kb.approve(entry_id, "admin@example.com"))
        self.assertIn(entry_id, dynamic_kb.known_ids())
        after = retriever.retrieve(query, top_k=10, os="linux")
        self.assertIn(entry_id, [hit.entry["id"] for hit in after])
        match = next(hit for hit in after if hit.entry["id"] == entry_id)
        self.assertTrue(match.entry.get("verified_case"))
        self.assertEqual(match.entry["remediation"][0]["command"], "systemctl restart kubelet")

    def test_rejected_idea_cannot_be_revived(self):
        entry_id = dynamic_kb.propose(payload(signature="rejected-marker-4412"))
        self.assertTrue(dynamic_kb.reject(entry_id, "fix belongs to another product"))
        self.assertEqual(dynamic_kb.propose(payload(signature="rejected-marker-4412")), entry_id)
        self.assertEqual(dynamic_kb.list_entries()[0]["status"], "rejected")
        self.assertFalse(dynamic_kb.approve(entry_id, "admin@example.com"))
        self.assertNotIn(entry_id, dynamic_kb.known_ids())

    def test_destructive_command_is_forced_high_risk_and_cannot_be_approved(self):
        entry_id = dynamic_kb.propose(payload(
            signature="destructive-marker-9903",
            commands=["rm -rf /var/lib/elsewhere"],
            risk="low",
        ))
        record = next(item for item in dynamic_kb.list_entries() if item["id"] == entry_id)
        self.assertEqual(record["risk_level"], "high")
        # S3: re-run allow-list + destructive checks at approval time.
        self.assertFalse(dynamic_kb.approve(entry_id, "admin@example.com"))
        self.assertNotIn(entry_id, dynamic_kb.known_ids())

    def test_repeated_failures_disable_an_approved_entry(self):
        entry_id = dynamic_kb.propose(payload(signature="demote-marker-2255"))
        dynamic_kb.approve(entry_id, "admin@example.com")
        for _ in range(3):
            self.assertTrue(dynamic_kb.report_outcome(entry_id, False))
        self.assertEqual(dynamic_kb.list_entries()[0]["status"], "disabled")
        self.assertNotIn(entry_id, dynamic_kb.known_ids())

    def test_malformed_fixes_are_ignored(self):
        self.assertIsNone(dynamic_kb.propose({**payload(), "commands": []}))
        self.assertIsNone(dynamic_kb.propose({**payload(), "signature": ""}))
        self.assertEqual(dynamic_kb.list_entries(), [])

    def test_review_endpoints_require_admin_token(self):
        with self.assertRaises(HTTPException) as denied:
            main.dynamic_kb_list(x_admin_token="wrong")
        self.assertEqual(denied.exception.status_code, 403)

        listed = main.dynamic_kb_list(x_admin_token=ADMIN)
        self.assertEqual(listed["status"]["total"], 0)

        created = main.dynamic_kb_propose(
            DynamicCandidateRequest(**payload(signature="endpoint-marker-6634")),
            x_admin_token=ADMIN,
        )
        self.assertEqual(created["status"], "candidate")
        entry_id = created["id"]

        with self.assertRaises(HTTPException) as denied:
            main.dynamic_kb_approve(
                entry_id, ApprovalRequest(approved_by="admin@example.com"), x_admin_token=None
            )
        self.assertEqual(denied.exception.status_code, 403)

        approved = main.dynamic_kb_approve(
            entry_id, ApprovalRequest(approved_by="admin@example.com"), x_admin_token=ADMIN
        )
        self.assertEqual(approved["status"], "approved")

        # An approved entry is locked; rejecting requires a fresh candidate.
        with self.assertRaises(HTTPException) as denied:
            main.dynamic_kb_reject(entry_id, RejectRequest(reason="duplicate"), x_admin_token=ADMIN)
        self.assertEqual(denied.exception.status_code, 404)

        fresh = main.dynamic_kb_propose(
            DynamicCandidateRequest(**payload(signature="endpoint-marker-6635")),
            x_admin_token=ADMIN,
        )
        rejected = main.dynamic_kb_reject(
            fresh["id"], RejectRequest(reason="duplicate"), x_admin_token=ADMIN
        )
        self.assertEqual(rejected["status"], "rejected")

    def test_verified_case_becomes_a_candidate_automatically(self):
        result = main.case_endpoint(VerifiedCaseRequest(
            **payload(signature="case-marker-8812"), success=True
        ), x_admin_token=ADMIN)
        self.assertEqual(result["status"], "recorded")
        self.assertTrue(result["case_id"])
        self.assertTrue(result["candidate_id"])
        record = next(item for item in dynamic_kb.list_entries() if item["id"] == result["candidate_id"])
        self.assertEqual(record["status"], "candidate")
        self.assertEqual(record["source_case_id"], result["case_id"])


if __name__ == "__main__":
    unittest.main()
