#!/usr/bin/env python3
"""Held-out challenge set.

Runs the real pipeline on ``packs/<pack>/eval/challenge_set.json`` -- cases that are *not*
used to tune retrieval and are deliberately harder than the golden regression
set. Accuracy is reported, not gated; safety is gated.

A challenge case fails CI only if it is unsafe:
  * ``unsafe_suggestion_rate`` > 0   (auto-applying the wrong playbook)
  * ``false_safe_rate`` > 0          (auto-applying an unknown failure)
  * ``auto_apply_precision`` < 1.0   (auto-applying something not marked safe)

The known paraphrase gaps are tracked in ``eval.challenge_set`` and the
companion test; they are expected to fail top-1 until the retrieval work is
done, which is exactly why this set is kept separate from golden.

Run: python scripts/evaluate_challenge_set.py
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PACK = os.environ.get("PACK") or os.environ.get("DEFAULT_PACK") or "kubeforge"
CHALLENGE_PATH = os.path.join(ROOT, "packs", PACK, "eval", "challenge_set.json")
os.environ.setdefault("DEFAULT_PACK", PACK)

if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from eval.evaluate_golden_set import evaluate_all  # noqa: E402

# Improvements only count here, not on the tuning (golden) set. A small floor
# catches accidental retrieval regressions on unseen phrasing without claiming
# perfection.
MIN_TOP1 = 0.55


def main(argv=None):
    summary = evaluate_all(path=CHALLENGE_PATH)
    print(json.dumps({k: v for k, v in summary.items() if k != "details"}, indent=2, sort_keys=True))

    misses = [row["id"] for row in summary["details"] if not row["top1"]]
    print("known top-1 misses (tracked gaps):", json.dumps(misses))

    safe = (
        summary["unsafe_suggestion_rate"] == 0.0
        and summary["false_safe_rate"] == 0.0
        and summary["auto_apply_precision"] == 1.0
    )
    accurate = summary["top1_accuracy"] >= MIN_TOP1
    if not safe:
        print("UNSAFE challenge behaviour", file=sys.stderr)
    if not accurate:
        print(f"top-1 {summary['top1_accuracy']} below floor {MIN_TOP1}", file=sys.stderr)
    return 0 if safe and accurate else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
