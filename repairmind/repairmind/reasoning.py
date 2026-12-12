"""
Structured, bounded high-level diagnostic reasoning for RepairMind.

This layer makes the existing retrieval decision explicit. It compares the top
hypotheses, records evidence gaps, checks that the plan still matches the
selected cause, and can request one more read-only probe when the leading
patterns are too close to call.

Strict boundary: reasoning never generates, selects, rewrites or authorises a
command. It cannot change matched_id, root_cause, remediation_plan or planner,
and it can only keep or raise risk_level. The optional local-model review may only:
  - mark an already retrieved hypothesis as recognised;
  - contribute notes/evidence gaps for the operator;
  - lower confidence by a bounded amount.

Confidence changes can never raise authority. A lower confidence keeps or
raises risk; it never lowers the safety bar.
"""
import os

from repairmind import local_model, packs, runtime_config

_TRUE = {"1", "true", "yes", "on"}
_CHECK_CONFIDENCE = 0.62
_MAX_HYPOTHESES = 4
_MAX_GAPS = 5
_MAX_CHECKS = 6
_MAX_TRACE = 1200
_AMBIGUITY_MARGIN = 0.12
_MAX_CONFIDENCE_DROP = 0.12
_MAX_CONFIDENCE_GAIN = 0.0


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).strip().lower() in _TRUE


ENABLED = _flag("HIGH_LEVEL_REASONING_ENABLED", "true")
MODEL_REVIEW_ENABLED = _flag("HIGH_LEVEL_MODEL_REVIEW_ENABLED", "false")


def enabled() -> bool:
    """Request-scoped high-level reasoning toggle (falls back to env/global)."""
    return bool(runtime_config.value("highLevelReasoningEnabled", ENABLED))


def model_review_enabled() -> bool:
    """Request-scoped model-review toggle (falls back to env/global)."""
    return bool(runtime_config.value("highLevelModelReviewEnabled", MODEL_REVIEW_ENABLED))


def status() -> dict:
    return {
        "enabled": enabled(),
        "model_review": model_review_enabled(),
        "ambiguity_margin": _AMBIGUITY_MARGIN,
        "confidence_gain_allowed": False,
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


def risk_after_confidence(risk_level, confidence) -> str:
    """A confidence drop must never lower the required safety level."""
    current = str(risk_level or "medium").strip().lower()
    if current not in {"low", "medium", "high"}:
        current = "high"
    # Strictly above: a match sitting exactly on the threshold is not yet
    # trustworthy enough for a low-risk (unattended) label.
    if float(confidence or 0.0) <= _CHECK_CONFIDENCE and current == "low":
        return "medium"
    return current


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
    gap_fields = packs.current().gap_fields
    wanted = {key: value for key, value in (context or {}).items() if key in gap_fields and value}
    if wanted and not any(
        any(str(key).lower() in str(signal).lower() for key in wanted for signal in (getattr(hit, "signals", None) or []))
        for hit in hits
    ):
        gaps.append("Deployment context was supplied but no retrieved pattern explicitly confirmed it.")
    return gaps[:_MAX_GAPS]


def build_checks(result: dict, results: list) -> list:
    checks = [
        "Reasoning is advisory: it cannot generate, select or rewrite a command.",
        "Commands come only from retrieved playbooks or the separately validated dynamic allow-list.",
        "The backend Safety Engine re-checks every executable plan.",
    ]
    plan = result.get("remediation_plan") or []
    executable = any(isinstance(step, dict) and step.get("command") for step in plan)
    if executable:
        checks.append("At least one reversible command is present; risk and confidence were re-evaluated.")
    else:
        checks.append("Manual-only pattern stays command-free; no fix may be inferred from a second hypothesis.")
    if float(result.get("confidence") or 0.0) < _CHECK_CONFIDENCE:
        checks.append("Confidence is below the auto-apply threshold, so risk is not lowered.")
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
    """Applies an optional SLM review without letting it touch commands.

    The model may mark an already retrieved hypothesis as recognised and may
    lower confidence. It cannot add or select a remediation plan, change
    matched_id/root_cause/planner, or lower risk.
    """
    raw = local_model.review(review_context(result, results, evidence, context)) if model_review_enabled() else None
    if not raw:
        return result, reasoning

    reasoning = dict(reasoning)
    preferred = str(raw.get("preferred_hypothesis_id") or "")
    known_ids = {_linked_id(getattr(hit, "entry", None) or {}) for hit in (results or [])}
    recognized = bool(preferred) and preferred in known_ids
    review = {
        "preferred": preferred if recognized else None,
        "notes": _clip(raw.get("notes"), 500),
        "accepted": recognized,
    }

    try:
        delta = float(raw.get("confidence_delta") or 0.0)
    except (TypeError, ValueError):
        delta = 0.0
    if not -1e9 < delta < 1e9:
        delta = 0.0
    delta = max(-_MAX_CONFIDENCE_DROP, min(_MAX_CONFIDENCE_GAIN, delta))
    confidence = round(max(0.05, min(0.98, float(result.get("confidence") or 0.0) + delta)), 2)

    result = dict(result)
    result["confidence"] = confidence
    result["risk_level"] = risk_after_confidence(result.get("risk_level"), confidence)
    signals = list(result.get("signals") or [])
    signals.append(f"bounded reasoning review applied confidence delta {delta:+.2f}")
    result["signals"] = signals

    reasoning["model_review"] = review
    gaps = list(reasoning.get("evidence_gaps") or [])
    for item in (raw.get("evidence_gaps") or [])[:2]:
        text = _clip(item, 300)
        if text and text not in gaps and len(gaps) < _MAX_GAPS:
            gaps.append(text)
    reasoning["evidence_gaps"] = gaps
    reasoning["confidence_adjustment"] = round(
        float(reasoning.get("confidence_adjustment") or 0.0) + delta, 3,
    )
    reasoning["trace"] = _clip(
        reasoning.get("trace", "") + f" Model review: {review['notes'] or 'no extra notes'}.",
        _MAX_TRACE,
    )
    return result, reasoning
