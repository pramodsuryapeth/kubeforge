"""
Structured, bounded high-level diagnostic reasoning for KubeForge AI.

This layer makes the existing retrieval decision explicit. It compares the top
hypotheses, records evidence gaps, checks that the remediation plan still
matches the selected cause, and can request one more read-only probe when the
leading patterns are too close to call.

It never executes commands, invents commands, replaces the Safety Engine, or
allows a model to escalate risk. An optional local-model review may only select
another retrieved hypothesis of nearly equal score or lower confidence.
"""
import os

from app import local_model

_TRUE = {"1", "true", "yes", "on"}
_CHECK_CONFIDENCE = 0.62
_MAX_HYPOTHESES = 4
_MAX_GAPS = 5
_MAX_CHECKS = 6
_MAX_TRACE = 1200
_AMBIGUITY_MARGIN = 0.12
_NEAR_TIE_MARGIN = 0.05
_MAX_CONFIDENCE_DROP = 0.12
_MAX_CONFIDENCE_GAIN = 0.03


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).strip().lower() in _TRUE


ENABLED = _flag("HIGH_LEVEL_REASONING_ENABLED", "true")
MODEL_REVIEW_ENABLED = _flag("HIGH_LEVEL_MODEL_REVIEW_ENABLED", "false")


def status() -> dict:
    return {
        "enabled": ENABLED,
        "model_review": MODEL_REVIEW_ENABLED,
        "ambiguity_margin": _AMBIGUITY_MARGIN,
    }


def _clip(value, limit: int) -> str:
    return str(value if value is not None else "")[:limit]


def _linked_id(entry: dict) -> str:
    return str(entry.get("kb_id") or entry.get("id") or "")


def _support(hit) -> list:
    support = []
    for signal in (getattr(hit, "signals", None) or []):
        text = _clip(signal, 160)
        if text and text not in support:
            support.append(text)
        if len(support) >= 3:
            break
    return support


def build_hypotheses(results: list, selected_id: str = None) -> list:
    """Turns retrieval hits into a short, inspectable hypothesis list."""
    hypotheses = []
    for hit in (results or [])[:_MAX_HYPOTHESES]:
        entry = getattr(hit, "entry", None) or {}
        identifier = _linked_id(entry)
        hypotheses.append({
            "id": identifier,
            "title": _clip(entry.get("title", "unknown"), 200),
            "score": round(float(getattr(hit, "score", 0.0) or 0.0), 3),
            "risk_level": _clip(entry.get("risk_level", "medium"), 20),
            "status": "selected" if identifier == selected_id else "alternative",
            "support": _support(hit),
        })
    return hypotheses


def find_gaps(results: list, evidence: list = None, context: dict = None) -> list:
    """Identifies what is still unknown before a fix should be trusted."""
    gaps = []
    hits = list(results or [])
    exact = any(
        getattr(hit, "exact_key", False)
        or any("matched error signature" in str(signal).lower() for signal in (getattr(hit, "signals", None) or []))
        for hit in hits
    )
    close = len(hits) > 1 and (
        float(getattr(hits[0], "score", 0.0) or 0.0) - float(getattr(hits[1], "score", 0.0) or 0.0)
    ) < _AMBIGUITY_MARGIN
    items = [item for item in (evidence or []) if isinstance(item, dict)]
    thin = not items or not any(
        str(item.get("stdout") or "").strip() or str(item.get("stderr") or "").strip()
        for item in items
    )

    if close and not exact:
        gaps.append("The leading patterns are close; one more read-only probe should separate them.")
    if thin and not exact:
        gaps.append("Host output is thin; confirm service, package and state evidence before applying.")
    if not exact:
        gaps.append("No exact error signature was confirmed, so the leading match remains a hypothesis.")
    wanted = {key: value for key, value in (context or {}).items() if key in {"cni", "method", "stage", "software"} and value}
    if wanted and not any(
        any(str(key).lower() in str(signal).lower() for key in wanted for signal in (getattr(hit, "signals", None) or []))
        for hit in hits
    ):
        gaps.append("Deployment context was supplied but no retrieved pattern explicitly confirmed it.")
    return gaps[:_MAX_GAPS]


def build_checks(result: dict, results: list) -> list:
    checks = [
        "Commands must come from retrieved playbooks or the validated dynamic allow-list.",
        "The selected hypothesis and remediation plan are re-checked by the backend Safety Engine.",
    ]
    plan = result.get("remediation_plan") or []
    executable = any(isinstance(step, dict) and step.get("command") for step in plan)
    if executable:
        checks.append("At least one reversible command is present; risk and confidence were re-evaluated.")
    else:
        checks.append("Manual-only pattern stays command-free; no fix may be inferred from a second hypothesis.")
    if float(result.get("confidence") or 0.0) < _CHECK_CONFIDENCE:
        checks.append("Confidence is below the auto-apply threshold, so the plan stays at medium risk or higher.")
    if any(getattr(hit, "exact_key", False) for hit in (results or [])):
        checks.append("An exact issue-key match anchors the diagnosis to a reviewed pattern.")
    return checks[:_MAX_CHECKS]


def needs_more_evidence(results: list, evidence: list = None) -> bool:
    hits = list(results or [])
    if not hits:
        return True
    exact = any(
        getattr(hit, "exact_key", False)
        or any("matched error signature" in str(signal).lower() for signal in (getattr(hit, "signals", None) or []))
        for hit in hits
    )
    if exact:
        return False
    close = len(hits) > 1 and (
        float(getattr(hits[0], "score", 0.0) or 0.0) - float(getattr(hits[1], "score", 0.0) or 0.0)
    ) < _AMBIGUITY_MARGIN
    items = [item for item in (evidence or []) if isinstance(item, dict)]
    thin = not items or not any(
        str(item.get("stdout") or "").strip() or str(item.get("stderr") or "").strip()
        for item in items
    )
    return bool(close or thin)


def confidence_adjustment(results: list, evidence: list = None) -> float:
    """Ambiguity lowers confidence; it never raises it on its own."""
    if not needs_more_evidence(results, evidence):
        return 0.0
    return -0.08


def analyze(result: dict, results: list, evidence: list = None, context: dict = None) -> dict:
    """Builds the bounded reasoning record attached to a diagnosis."""
    selected = result.get("matched_id")
    hypotheses = build_hypotheses(results, selected)
    gaps = find_gaps(results, evidence, context)
    checks = build_checks(result, results)
    more = needs_more_evidence(results, evidence)
    selected_title = next(
        (item["title"] for item in hypotheses if item["status"] == "selected"),
        "no knowledge-base pattern",
    )
    trace = (
        f"Compared {len(hypotheses)} retrieved hypothesis/hypotheses and selected {selected_title}. "
        + ("The evidence was ambiguous, so confidence was reduced and another read-only probe is recommended. " if more else "The leading evidence was decisive enough to keep the retrieval confidence. ")
        + "Checks: " + "; ".join(checks[:3]) + "."
    )
    return {
        "mode": "bounded-high-level",
        "selected": selected,
        "hypotheses": hypotheses,
        "evidence_gaps": gaps,
        "checks": checks,
        "trace": _clip(trace, _MAX_TRACE),
        "needs_more_evidence": more,
        "confidence_adjustment": round(confidence_adjustment(results, evidence), 3),
        "model_review": None,
    }


def review_context(result: dict, results: list, evidence: list = None, context: dict = None) -> dict:
    return {
        "os": str((context or {}).get("os") or "linux"),
        "failure_info": _clip(result.get("root_cause"), 800),
        "explanation": _clip(result.get("explanation"), 800),
        "confidence": result.get("confidence", 0.0),
        "evidence": (evidence or [])[:6],
        "hypotheses": build_hypotheses(results),
    }


def apply_model_review(result: dict, results: list, reasoning: dict, evidence: list = None, context: dict = None) -> tuple:
    """Applies an optional SLM review without letting it invent authority.

    The model may only prefer one of the retrieved hypotheses of nearly equal
    score, and may only adjust confidence by a small bounded amount. It cannot
    add commands, change risk directly, or unlock a manual-only pattern.
    """
    raw = local_model.review(review_context(result, results, evidence, context)) if MODEL_REVIEW_ENABLED else None
    if not raw:
        return result, reasoning

    reasoning = dict(reasoning)
    review = {
        "preferred": raw.get("preferred_hypothesis_id") or None,
        "notes": _clip(raw.get("notes"), 500),
        "accepted": False,
    }

    plan = result.get("remediation_plan") or []
    executable = any(isinstance(step, dict) and step.get("command") for step in plan)
    preferred = str(review["preferred"] or "")
    hits = list(results or [])
    chosen = None
    if executable and preferred:
        for hit in hits:
            if _linked_id(hit.entry or {}) == preferred:
                chosen = hit
                break
        top_score = float(getattr(hits[0], "score", 0.0) or 0.0) if hits else 0.0
        if chosen and float(getattr(chosen, "score", 0.0) or 0.0) >= top_score - _NEAR_TIE_MARGIN:
            entry = chosen.entry or {}
            result = dict(result)
            result.update({
                "root_cause": _clip(entry.get("root_cause", ""), 1000),
                "explanation": _clip(
                    f"High-level review preferred {entry.get('title', preferred)}: " + review["notes"],
                    1500,
                ),
                "remediation_plan": entry.get("remediation") or [],
                "matched_id": _linked_id(entry) or result.get("matched_id"),
                "matched_knowledge": [_clip(entry.get("title", ""), 200)],
                "planner": "bounded-high-level",
                "planner_note": "model review selected an equally supported retrieved hypothesis",
            })
            review["accepted"] = True
            reasoning["selected"] = result["matched_id"]
            reasoning["hypotheses"] = build_hypotheses(hits, result["matched_id"])

    try:
        delta = float(raw.get("confidence_delta") or 0.0)
    except (TypeError, ValueError):
        delta = 0.0
    delta = max(-_MAX_CONFIDENCE_DROP, min(_MAX_CONFIDENCE_GAIN, delta))
    confidence = round(max(0.05, min(0.98, float(result.get("confidence") or 0.0) + delta)), 2)
    result = dict(result)
    result["confidence"] = confidence
    signals = list(result.get("signals") or [])
    signals.append(f"bounded high-level review applied confidence delta {delta:+.2f}")
    result["signals"] = signals

    reasoning["model_review"] = review
    reasoning["confidence_adjustment"] = round(
        float(reasoning.get("confidence_adjustment") or 0.0) + delta, 3,
    )
    reasoning["trace"] = _clip(
        reasoning.get("trace", "") + f" Model review: {review['notes'] or 'no extra notes'}.",
        _MAX_TRACE,
    )
    return result, reasoning
