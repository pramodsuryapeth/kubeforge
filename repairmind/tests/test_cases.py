import json
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-case-test-")
os.environ["CASES_ENABLED"] = "true"
os.environ["CASES_PATH"] = os.path.join(_TMP_DIR, "cases.json")

from repairmind import cases  # noqa: E402  (isolated store must be set first)


class CaseStoreTests(unittest.TestCase):
    def setUp(self):
        cases.reset_for_tests(os.path.join(_TMP_DIR, "cases.json"), enabled=True)

    def tearDown(self):
        # Do not leak a populated case library into diagnose/golden-set tests.
        cases.reset_for_tests(os.path.join(_TMP_DIR, "empty.json"), enabled=False)

    def test_description_and_failure_count_are_separate(self):
        case_id = cases.record_case({
            "signature": "disk headroom exhausted",
            "failure": "ERROR: Insufficient free space",
            "kb_id": "inst-insufficient-disk",
            "risk_level": "medium",
            "context": {"os": "linux", "stage": "install"},
            "commands": ["df -h"],
        }, success=False)

        case = next(item for item in cases._load() if item["id"] == case_id)
        self.assertEqual(case["failure"], "ERROR: Insufficient free space")
        self.assertEqual(case["failures"], 1)
        self.assertLess(cases.score_adjustment(case), 1.0)

        entry = cases.as_entry(case)
        self.assertIn("ERROR: Insufficient free space", entry["keywords"])
        self.assertEqual(entry["kb_id"], "inst-insufficient-disk")

    def test_legacy_integer_failure_field_is_migrated_on_read(self):
        legacy = [{
            "id": "legacy",
            "signature": "old case",
            "failure": 3,
            "commands": ["df -h"],
            "success": 2,
            "verified": True,
        }]
        with open(cases._STORE_PATH, "w", encoding="utf-8") as handle:
            json.dump(legacy, handle)

        loaded = cases._load()[0]
        self.assertEqual(loaded["failure"], "old case")
        self.assertEqual(loaded["failures"], 3)
        self.assertEqual(cases.success_rate("legacy"), 0.4)


if __name__ == "__main__":
    unittest.main()
