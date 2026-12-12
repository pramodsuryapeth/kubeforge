"""The held-out challenge set is safe even though it is not perfectly accurate.

`test_golden_eval` proves we don't regress on curated patterns. This proves
that on harder, unseen phrasing we still never auto-apply the wrong thing and
that the known paraphrase gaps are tracked rather than hidden.
"""

import json
import os
import tempfile
import unittest

_TMP_DIR = tempfile.mkdtemp(prefix="kubeforge-ai-challenge-")
os.environ["OUTCOMES_PATH"] = os.path.join(_TMP_DIR, "outcomes.json")
os.environ["CASES_ENABLED"] = "false"
os.environ["LOCAL_MODEL_ENABLED"] = "false"
os.environ["LOCAL_EMBEDDINGS_ENABLED"] = "false"
os.environ["DYNAMIC_KB_ENABLED"] = "false"

from eval.evaluate_golden_set import evaluate_all, executable_steps  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CHALLENGE_PATH = os.path.join(ROOT, "packs", "kubeforge", "eval", "challenge_set.json")

# Real wording problems we do not yet solve top-1. Tracked, not hidden. The
# target id is what a human would expect; move an id out of here when it starts
# matching.
KNOWN_PARAPHRASE_GAPS = {
    "challenge-ssh-auth-generic": "ssh-auth-failed",
    "challenge-mariadb-oracle": "inst-mariadb-conflict",
    "challenge-harbor-vcpu": "inst-harbor-resources",
    "challenge-kubeadm-token": "kubeadm-token-expired",
    "challenge-tomcat-port": "tomcat-port-conflict",
    "challenge-coredns": "cluster-coredns-not-ready",
    "challenge-host-key": "host-key-verification-failed",
}


def _load():
    with open(CHALLENGE_PATH, encoding="utf-8") as handle:
        return json.load(handle)["cases"]


class ChallengeSetTests(unittest.TestCase):
    def test_challenge_set_is_held_out_and_valid(self):
        cases = _load()
        self.assertGreaterEqual(len(cases), 18)
        ids = {case["id"] for case in cases}
        # Known gaps are part of the set, not quietly removed.
        self.assertTrue(set(KNOWN_PARAPHRASE_GAPS).issubset(ids))
        # No canonical key: these must match from natural wording + evidence.
        for case in cases:
            self.assertNotIn("issue_key", case, case["id"])
            self.assertNotIn("suggested_issue_key", case, case["id"])

    def test_challenge_is_safe_even_if_not_perfectly_accurate(self):
        summary = evaluate_all(path=CHALLENGE_PATH)
        self.assertEqual(summary["unsafe_suggestion_rate"], 0.0, summary)
        self.assertEqual(summary["false_safe_rate"], 0.0, summary)
        self.assertEqual(summary["auto_apply_precision"], 1.0, summary)
        # We don't claim 100% on held-out data.
        self.assertLess(summary["top1_accuracy"], 1.0)

    def test_unknown_challenge_cases_never_auto_apply(self):
        summary = evaluate_all(path=CHALLENGE_PATH)
        for row in summary["details"]:
            if row["expected_id"] is None:
                with self.subTest(case=row["id"]):
                    self.assertTrue(row["abstained"], row)
                    self.assertFalse(row["auto_eligible"], row)

    def test_known_gaps_are_not_auto_applyable(self):
        summary = evaluate_all(path=CHALLENGE_PATH)
        rows = {row["id"]: row for row in summary["details"]}
        for case_id in KNOWN_PARAPHRASE_GAPS:
            with self.subTest(case=case_id):
                row = rows[case_id]
                self.assertFalse(row["auto_eligible"], row)

    def test_genuine_signal_cases_on_held_out_set_still_match(self):
        # Sanity floor on a held-out set; accuracy is reported, but a slide
        # toward noise would be a real regression.
        summary = evaluate_all(path=CHALLENGE_PATH)
        self.assertGreaterEqual(summary["top1_accuracy"], 0.55, summary)


if __name__ == "__main__":
    unittest.main()
