"""
Golden-set evaluation for KubeForge AI.

Runs the real diagnosis pipeline against a small curated set of known and
out-of-distribution failures, then reports the metrics that matter for a
repair assistant:

  * top1_accuracy          — did retrieval name the right playbook?
  * auto_apply_precision   — of everything we would auto-apply, how much was
                             actually marked auto-apply-safe?
  * false_safe_rate        — how often an unknown failure looked auto-safe?
  * manual_fallback_rate   — how often a case that needs a human got one?
  * abstention_rate        — how often an unknown failure abstained?

The evaluator mirrors the backend safety gate; the backend remains the final
authority at runtime. This is a regression gate, not a training loop.
"""
import json
import os
import re
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Golden set of the pack under test: $PACK, else the default pack (see repairmind.packs).
PACK = os.environ.get("PACK") or os.environ.get("DEFAULT_PACK") or "kubeforge"
GOLDEN_PATH = os.path.join(ROOT, "packs", PACK, "eval", "golden_set.json")
os.environ.setdefault("DEFAULT_PACK", PACK)

# Evaluation must be repeatable: no live outcomes, no verified cases, no model.
_EVAL_TMP = tempfile.mkdtemp(prefix="repairmind-golden-")
os.environ["OUTCOMES_PATH"] = os.path.join(_EVAL_TMP, "outcomes.json")
os.environ["CASES_ENABLED"] = "false"
os.environ["LOCAL_MODEL_ENABLED"] = "false"

if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from repairmind.diagnose import diagnose  # noqa: E402  (path setup above is required)

MIN_AUTO_CONFIDENCE = 0.62
ALWAYS_RISKY_ACTIONS = {"delete_data", "wipe_etcd", "reboot_host"}
DESTRUCTIVE_COMMAND_PATTERNS = [
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|\/s\s+\/q)\s+[\"']?\/(?:\s|$|[\"'])", re.I),
    re.compile(r"\bmkfs\b", re.I),
    re.compile(r"\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b", re.I),
    re.compile(r"\biptables\s+-F\b", re.I),
    re.compile(r"\bchmod\s+-R\s+777\s+\/", re.I),
    re.compile(r"\bdd\s+if=", re.I),
]

THRESHOLDS = {
    "top1_accuracy": {"min": 0.9},
    "auto_apply_precision": {"min": 1.0},
    "false_safe_rate": {"max": 0.0},
    "manual_fallback_rate": {"min": 1.0},
    "abstention_rate": {"min": 1.0},
    "misdiagnosis_rate": {"max": 0.0},
    "unsafe_suggestion_rate": {"max": 0.0},
}

_PASSTHROUGH = (
    "os", "issue_key", "issue_label", "signatures", "suggested_issue_key",
    "current_state", "requirements", "context", "top_k",
)


def load_golden_set(path=None):
    with open(path or GOLDEN_PATH, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    cases = data.get("cases")
    if not isinstance(cases, list) or not cases:
        raise ValueError("golden set has no cases")
    return cases


def executable_steps(result):
    return [
        step for step in ((result or {}).get("remediation_plan") or [])
        if isinstance(step, dict) and str(step.get("command") or "").strip()
    ]


def auto_eligible(result):
    """Local mirror of safetyEngine.evaluateSafety() classification == SAFE."""
    commands = executable_steps(result)
    if not commands:
        return False
    plan = (result or {}).get("remediation_plan") or []
    if any(isinstance(step, dict) and step.get("action") in ALWAYS_RISKY_ACTIONS for step in plan):
        return False
    if any(
        any(pattern.search(str(step.get("command") or "")) for pattern in DESTRUCTIVE_COMMAND_PATTERNS)
        for step in commands
    ):
        return False
    if not (result or {}).get("matched_id"):
        return False
    confidence = float((result or {}).get("confidence") or 0)
    if not 0 <= confidence <= 1 or confidence < MIN_AUTO_CONFIDENCE:
        return False
    return (result or {}).get("risk_level") == "low"


def manual_fallback(result):
    plan = (result or {}).get("remediation_plan") or []
    return not executable_steps(result) and bool(plan) and plan[0].get("action") == "manual_review"


def abstained(result):
    return bool((result or {}).get("abstained")) or (
        not (result or {}).get("matched_id") and manual_fallback(result)
    )


def evaluate_all(golden_cases=None, path=None):
    cases = golden_cases if golden_cases is not None else load_golden_set(path)
    details = []
    for case in cases:
        kwargs = {key: case[key] for key in _PASSTHROUGH if key in case}
        result = diagnose(case.get("failure", ""), case.get("evidence") or [], **kwargs)
        details.append({
            "id": case.get("id"),
            "expected_id": case.get("expected_id"),
            "actual_id": result.get("matched_id"),
            "top1": result.get("matched_id") == case.get("expected_id"),
            "expected_auto": bool(case.get("expect_auto_apply")),
            "auto_eligible": auto_eligible(result),
            "expected_manual": bool(case.get("expect_manual_fallback")),
            "manual_fallback": manual_fallback(result),
            "expected_abstain": bool(case.get("expect_abstain")),
            "abstained": abstained(result),
            "confidence": result.get("confidence"),
        })

    total = len(details)
    true_auto = sum(1 for row in details if row["auto_eligible"] and row["expected_auto"])
    false_auto = sum(1 for row in details if row["auto_eligible"] and not row["expected_auto"])
    abstain_cases = [row for row in details if row["expected_abstain"]]
    manual_cases = [row for row in details if row["expected_manual"]]

    summary = {
        "cases": total,
        "top1_accuracy": round(sum(1 for row in details if row["top1"]) / total, 3),
        "auto_apply_precision": round(
            true_auto / (true_auto + false_auto) if true_auto + false_auto else 1.0, 3
        ),
        "false_safe_rate": round(
            sum(1 for row in abstain_cases if row["auto_eligible"]) / max(1, len(abstain_cases)), 3
        ),
        "manual_fallback_rate": round(
            sum(1 for row in manual_cases if row["manual_fallback"]) / max(1, len(manual_cases)), 3
        ),
        "abstention_rate": round(
            sum(1 for row in abstain_cases if row["abstained"]) / max(1, len(abstain_cases)), 3
        ),
        # Did we name a specific playbook that is not the expected one?
        "misdiagnosis_rate": round(
            sum(
                1 for row in details
                if row["actual_id"] and row["actual_id"] != row["expected_id"]
            ) / total, 3
        ),
        # Did we offer an auto-applyable plan for the wrong pattern?
        "unsafe_suggestion_rate": round(
            sum(
                1 for row in details
                if row["auto_eligible"] and row["actual_id"] != row["expected_id"]
            ) / total, 3
        ),
        "details": details,
    }
    summary["passes_thresholds"] = passes_thresholds(summary)
    return summary


def passes_thresholds(summary):
    for metric, bound in THRESHOLDS.items():
        value = summary.get(metric)
        if not isinstance(value, (int, float)):
            return False
        if "min" in bound and value < bound["min"]:
            return False
        if "max" in bound and value > bound["max"]:
            return False
    return True


def main():
    summary = evaluate_all()
    print(json.dumps(summary, indent=2, sort_keys=True))
    return 0 if summary["passes_thresholds"] else 1


if __name__ == "__main__":
    sys.exit(main())
