import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-golden-test-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
os.environ["LOCAL_MODEL_ENABLED"] = "false"
os.environ["CASES_ENABLED"] = "false"

from repairmind import cases, outcomes  # noqa: E402  (isolated stores must be set first)
from eval.evaluate_golden_set import (  # noqa: E402
    THRESHOLDS,
    auto_eligible,
    evaluate_all,
    load_golden_set,
    manual_fallback,
)


class GoldenEvaluationTests(unittest.TestCase):
    def setUp(self):
        outcomes.reset_for_tests(os.path.join(_TMP_DIR, "outcomes.json"))
        cases.reset_for_tests(os.path.join(_TMP_DIR, "cases.json"), enabled=False)

    def test_golden_set_meets_retrieval_and_safety_thresholds(self):
        summary = evaluate_all()
        self.assertGreaterEqual(summary["cases"], 40)
        for metric, bound in THRESHOLDS.items():
            with self.subTest(metric=metric):
                value = summary[metric]
                if "min" in bound:
                    self.assertGreaterEqual(value, bound["min"])
                if "max" in bound:
                    self.assertLessEqual(value, bound["max"])
        self.assertTrue(summary["passes_thresholds"])

    def test_golden_set_covers_platforms_stages_and_methods(self):
        cases = load_golden_set()
        oses = {case.get("os", "linux") for case in cases}
        self.assertEqual(oses, {"linux", "windows"})

        stages = {(case.get("context") or {}).get("stage") for case in cases}
        for stage in ("preflight", "connection", "install", "validation"):
            with self.subTest(stage=stage):
                self.assertIn(stage, stages)

        methods = {(case.get("context") or {}).get("method") for case in cases}
        for method in ("rke2", "kubeadm", "kubespray", "kerberos"):
            with self.subTest(method=method):
                self.assertIn(method, methods)

        unknown = [case for case in cases if case.get("expected_id") is None]
        self.assertGreaterEqual(len(unknown), 4, "out-of-distribution coverage must not shrink")

    def test_evaluator_safety_mirror_rejects_risky_plans(self):
        destructive = {
            "matched_id": "existing-k8s-leftovers",
            "confidence": 0.98,
            "risk_level": "low",
            "remediation_plan": [{"action": "wipe_etcd", "command": "kubeadm reset -f"}],
        }
        self.assertFalse(auto_eligible(destructive))

        weak = {
            "matched_id": "swap-enabled",
            "confidence": 0.61,
            "risk_level": "low",
            "remediation_plan": [{"action": "disable_swap", "command": "swapoff -a"}],
        }
        self.assertFalse(auto_eligible(weak))

        unknown = {
            "matched_id": None,
            "confidence": 0.15,
            "risk_level": "medium",
            "abstained": True,
            "remediation_plan": [{"action": "manual_review", "command": None}],
        }
        self.assertFalse(auto_eligible(unknown))
        self.assertTrue(manual_fallback(unknown))


if __name__ == "__main__":
    unittest.main()
