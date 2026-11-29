"""Tests for the bounded high-level reasoning layer.

The layer is deterministic by default. Optional model review is mocked here;
no real model or network call is made.
"""
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-reasoning-test-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
os.environ["LOCAL_MODEL_ENABLED"] = "false"

from app import local_model, reasoning  # noqa: E402
from app.diagnose import diagnose  # noqa: E402


def hit(identifier, title, score, signals=None, exact=False, command="swapoff -a"):
    entry = {
        "id": identifier,
        "title": title,
        "root_cause": f"Cause for {identifier}",
        "risk_level": "low",
        "remediation": [{
            "action": "fix",
            "description": f"Fix {identifier}",
            "command": command,
            "rollback": None,
        }],
    }
    return SimpleNamespace(
        entry=entry,
        score=score,
        signals=signals or [],
        exact_key=exact,
        outcome_rate=0.5,
    )


class BoundedReasoningTests(unittest.TestCase):
    def test_analyze_compares_hypotheses_and_marks_close_matches(self):
        results = [
            hit("swap-enabled", "Swap enabled", 0.62),
            hit("forwarding-off", "Forwarding disabled", 0.58),
        ]
        result = {
            "matched_id": "swap-enabled",
            "confidence": 0.74,
            "risk_level": "low",
            "remediation_plan": results[0].entry["remediation"],
        }
        analysis = reasoning.analyze(result, results, [], {"os": "linux"})
        self.assertEqual(analysis["mode"], "bounded-high-level")
        self.assertEqual(analysis["selected"], "swap-enabled")
        self.assertEqual(analysis["hypotheses"][0]["status"], "selected")
        self.assertTrue(analysis["needs_more_evidence"])
        self.assertLess(analysis["confidence_adjustment"], 0)
        self.assertTrue(any("close" in gap.lower() for gap in analysis["evidence_gaps"]))
        self.assertTrue(any("Safety Engine" in check for check in analysis["checks"]))

    def test_exact_signature_does_not_request_more_evidence(self):
        results = [
            hit("swap-enabled", "Swap enabled", 0.90, ["matched error signature(s): swap"], exact=True),
            hit("forwarding-off", "Forwarding disabled", 0.55),
        ]
        self.assertFalse(reasoning.needs_more_evidence(results, []))
        self.assertEqual(reasoning.confidence_adjustment(results, []), 0.0)

    def test_diagnose_attaches_a_reasoning_record(self):
        result = diagnose(
            "Swap disabled",
            [{"command": "free -h", "stdout": "Swap: 2097148 0 2097148", "stderr": "", "exit_code": 0}],
            issue_key="swap-enabled",
        )
        self.assertIn("reasoning", result)
        self.assertEqual(result["reasoning"]["selected"], result["matched_id"])
        self.assertTrue(result["reasoning"]["hypotheses"])
        self.assertTrue(result["reasoning"]["trace"])


class ModelReviewGuardTests(unittest.TestCase):
    def test_review_cannot_unlock_a_manual_only_pattern(self):
        results = [hit("port-conflict", "Port conflict", 0.95, command=None)]
        result = {
            "matched_id": "port-conflict",
            "confidence": 0.90,
            "risk_level": "high",
            "remediation_plan": [{"action": "manual_review", "command": None}],
            "signals": [],
        }
        analysis = reasoning.analyze(result, results, [], {})
        raw = {
            "preferred_hypothesis_id": "port-conflict",
            "confidence_delta": 0.5,
            "notes": "run a restart",
            "evidence_gaps": [],
        }
        with patch.object(reasoning, "MODEL_REVIEW_ENABLED", True), patch.object(
            local_model, "review", return_value=raw,
        ):
            reviewed, updated = reasoning.apply_model_review(result, results, analysis)
        self.assertIsNone(reviewed["remediation_plan"][0]["command"])
        self.assertFalse(updated["model_review"]["accepted"])
        self.assertLessEqual(updated["confidence_adjustment"], 0.03)

    def test_review_can_only_select_a_near_tie_from_retrieved_entries(self):
        first = hit("swap-enabled", "Swap enabled", 0.70)
        second = hit("forwarding-off", "Forwarding disabled", 0.68)
        results = [first, second]
        result = {
            "matched_id": "swap-enabled",
            "confidence": 0.80,
            "risk_level": "low",
            "remediation_plan": first.entry["remediation"],
            "signals": [],
        }
        analysis = reasoning.analyze(result, results, [], {})
        raw = {
            "preferred_hypothesis_id": "forwarding-off",
            "confidence_delta": -0.05,
            "notes": "the forwarding evidence is more specific",
            "evidence_gaps": [],
        }
        with patch.object(reasoning, "MODEL_REVIEW_ENABLED", True), patch.object(
            local_model, "review", return_value=raw,
        ):
            reviewed, updated = reasoning.apply_model_review(result, results, analysis)
        self.assertEqual(reviewed["matched_id"], "forwarding-off")
        self.assertEqual(reviewed["planner"], "bounded-high-level")
        self.assertEqual(
            reviewed["remediation_plan"][0]["command"],
            second.entry["remediation"][0]["command"],
        )
        self.assertTrue(updated["model_review"]["accepted"])

    def test_review_ignores_an_unknown_hypothesis(self):
        results = [hit("swap-enabled", "Swap enabled", 0.80)]
        result = {
            "matched_id": "swap-enabled",
            "confidence": 0.85,
            "risk_level": "low",
            "remediation_plan": results[0].entry["remediation"],
            "signals": [],
        }
        analysis = reasoning.analyze(result, results, [], {})
        raw = {
            "preferred_hypothesis_id": "invented-fix",
            "confidence_delta": 0.9,
            "notes": "invent a new plan",
            "evidence_gaps": [],
        }
        with patch.object(reasoning, "MODEL_REVIEW_ENABLED", True), patch.object(
            local_model, "review", return_value=raw,
        ):
            reviewed, updated = reasoning.apply_model_review(result, results, analysis)
        self.assertEqual(reviewed["matched_id"], "swap-enabled")
        self.assertFalse(updated["model_review"]["accepted"])
        self.assertLessEqual(reviewed["confidence"], 0.88)


if __name__ == "__main__":
    unittest.main()
