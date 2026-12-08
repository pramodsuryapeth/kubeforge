"""
Synthesis half of the KubeForge AI RAG pipeline.

retrieve() ranks knowledge base entries using failure text, fresh host
evidence, exact error signatures and verified outcome history. This module
turns the best hit into the structured response the backend's Safety Engine
and Remediation Engine expect.

Deliberately has no FastAPI/pydantic import so it can be unit tested and
reused standalone — main.py is the only HTTP adapter.
"""
from app import local_model, reasoning
from app.retriever import retrieve

MIN_MATCH_SCORE = 0.10
MIN_AUTO_CONFIDENCE = 0.62
MIN_ABSTAIN_CONFIDENCE = 0.30
MAX_EVIDENCE_ITEMS = 12
MAX_MODEL_STEPS = 8
MODEL_CONFIDENCE_BONUS = 0.15
MAX_DYNAMIC_FIX_STEPS = 3


def _clip(value, limit: int = 1500) -> str:
    text = str(value if value is not None else "")
    return text[:limit]


def _flatten(value, depth: int = 0) -> str:
    """Turns discovery/requirement objects into a compact query fragment."""
    if depth > 2 or value is None:
        return ""
    if isinstance(value, dict):
        return " ".join(
            f"{k} {_flatten(v, depth + 1)}" for k, v in list(value.items())[:20]
        )
    if isinstance(value, (list, tuple)):
        return " ".join(_flatten(v, depth + 1) for v in value[:20])
    return _clip(value, 120)


def build_query(
    failure_info: str,
    evidence: list,
    os: str = "linux",
    issue_key: str = None,
    issue_label: str = None,
    current_state: dict = None,
    requirements: dict = None,
    signatures: list = None,
    suggested_issue_key: str = None,
    context: dict = None,
) -> str:
    """Builds a document-focused query. The canonical check key, investigation
    signature and label are repeated because they carry far more signal than a
    long stream of log output."""
    evidence_parts = []
    for item in (evidence or [])[:MAX_EVIDENCE_ITEMS]:
        if not isinstance(item, dict):
            continue
        evidence_parts.append(
            " ".join([
                _clip(item.get("command", ""), 300),
                _clip(item.get("stdout", ""), 1500),
                _clip(item.get("stderr", ""), 1500),
                f"exit_code={_clip(item.get('exit_code', ''), 20)}",
            ])
        )

    signature_text = " ".join(
        _clip(value, 400) for value in (signatures or [])[:8]
    )
    context_text = " ".join(
        f"{key} {_flatten(value, 1)}"
        for key, value in (context or {}).items()
        if key in {"distro", "cni", "method", "stage", "software"} and value
    )
    high_signal = " ".join(filter(None, [
        os, suggested_issue_key, issue_key, issue_label, signature_text, context_text,
    ]))
    return " ".join(filter(None, [
        high_signal,
        _clip(failure_info, 2000),
        high_signal,
        " ".join(evidence_parts),
        _flatten(current_state),
        _flatten(requirements),
    ]))


def _evidence_corpus(evidence) -> str:
    """Lower-cased text of freshly collected host evidence."""
    parts = []
    for item in (evidence or [])[:MAX_EVIDENCE_ITEMS]:
        if isinstance(item, dict):
            parts.extend(_clip(item.get(key), 1500) for key in ("command", "stdout", "stderr"))
        else:
            parts.append(_clip(item, 1500))
    return " ".join(parts).lower()


def _matched_phrases(signals) -> list:
    for signal in signals or []:
        if signal.startswith("matched error signature(s): "):
            return [
                phrase.strip().lower()
                for phrase in signal.split(": ", 1)[1].split(",")
                if phrase.strip()
            ]
    return []


def _evidence_corroborates(signals, evidence) -> bool:
    """True when at least one matched signature also appears in host evidence.

    A pattern found only in the caller's free-text failure report is a
    hypothesis, not a verified diagnosis. Requiring the host's own output to
    contain the signature is what keeps an unfamiliar failure from being
    auto-remediated on the strength of a few coincidental words.
    """
    phrases = _matched_phrases(signals)
    if not phrases:
        return False
    corpus = _evidence_corpus(evidence)
    return any(phrase in corpus for phrase in phrases)


def _remediation_plan(entry: dict) -> list:
    """Copy remediation and mark approved dynamic-KB steps as dynamic.

    The backend safety engine re-validates every `dynamic` step against the
    reversible allow-list and destructive patterns before execution.
    """
    dynamic = bool(entry.get("dynamic_entry") or entry.get("verified_case"))
    plan = []
    for step in entry.get("remediation") or []:
        if not isinstance(step, dict):
            continue
        item = dict(step)
        if dynamic and item.get("command"):
            item["dynamic"] = True
        plan.append(item)
    return plan


def _manual_diagnosis(results: list, query: str) -> dict:
    closest = ""
    if results:
        closest = f' The closest knowledge entry was "{results[0].entry.get("title", "unknown")}", but it was too weak to act on safely.'
    result = {
        "root_cause": "Unable to confidently match this failure to a known KubeForge AI pattern.",
        "explanation": (
            "No knowledge base entry scored above the safe-action threshold for the "
            f"supplied evidence.{closest} Inspect the host output and resolve it manually."
        ),
        "remediation_plan": [{
            "action": "manual_review",
            "description": "Inspect the host evidence and apply a manual fix; no automatic change was suggested.",
            "command": None,
            "rollback": None,
        }],
        "confidence": 0.15,
        "risk_level": "medium",
        "matched_knowledge": [h.entry.get("title", "") for h in results[:3]],
        "matched_ids": [h.entry.get("id") for h in results[:3]],
        "scores": [round(h.score, 3) for h in results[:3]],
        "signals": [],
        "matched_id": None,
        "planner": "retrieval",
        "planner_note": "",
        "abstained": True,
        "case_matches": [],
    }
    if reasoning.enabled():
        result["reasoning"] = {
            "mode": "bounded-high-level",
            "selected": None,
            "hypotheses": reasoning.build_hypotheses(results),
            "evidence_gaps": [
                "No retrieved pattern reached the minimum evidence score.",
                "Manual review is required; no command was authorised.",
            ],
            "checks": [
                "Retrieved patterns were compared but none was strong enough to select.",
                "Manual-only fallback stays command-free.",
            ],
            "trace": (
                "Compared the retrieved hypotheses and abstained because the evidence did not "
                "clear the safe-action threshold. Manual review is required."
            ),
            "needs_more_evidence": True,
            "confidence_adjustment": 0.0,
            "model_review": None,
        }
    return result


def _apply_model_plan(raw: dict, results: list, base: dict, query: str) -> dict | None:
    """Validates a local model response against the retrieved playbooks.

    The model may only reference (source_id, step_index) pairs that exist in
    the retrieval results. Commands always come from the knowledge base, so a
    hallucinated or destructive command can never reach the safety gate.
    """
    if not isinstance(raw, dict) or not set(raw.keys()).issubset({"root_cause", "explanation", "steps", "confidence", "manual_review"}):
        return None
    allowed = {hit.entry.get("id"): hit.entry for hit in results}
    steps = raw.get("steps")

    if raw.get("manual_review") is True or not isinstance(steps, list) or not steps:
        manual = _manual_diagnosis(results, query)
        manual["planner"] = "local-model"
        manual["planner_note"] = "local model requested manual review"
        return manual

    combined = []
    sources = []
    case_sources = []
    for item in steps[:MAX_MODEL_STEPS]:
        if not isinstance(item, dict) or not set(item.keys()).issubset({"source_id", "step_index"}):
            return None
        source = str(item.get("source_id") or "")
        entry = allowed.get(source)
        if not entry:
            return None
        remediation = entry.get("remediation") or []
        try:
            index = int(item.get("step_index"))
        except (TypeError, ValueError):
            return None
        if index < 0 or index >= len(remediation) or not isinstance(remediation[index], dict):
            return None
        item = dict(remediation[index])
        if entry.get("dynamic_entry") or entry.get("verified_case"):
            if item.get("command"):
                item["dynamic"] = True
        combined.append(item)
        if source not in sources:
            sources.append(source)
        if entry.get("verified_case") and source not in case_sources:
            case_sources.append(source)
    if not combined:
        return None

    try:
        model_confidence = float(raw.get("confidence"))
    except (TypeError, ValueError):
        return None
    model_confidence = max(0.0, min(1.0, model_confidence))
    confidence = min(model_confidence, base["confidence"] + MODEL_CONFIDENCE_BONUS)
    confidence = round(max(0.05, min(0.98, confidence)), 2)

    risk_rank = {"low": 0, "medium": 1, "high": 2}
    risks = [allowed[source].get("risk_level", "medium") for source in sources]
    risks.append(base.get("risk_level", "medium"))
    risk_level = max(risks, key=lambda value: risk_rank.get(value, 1))
    # A confidence drop can only keep or raise the safety level.
    risk_level = reasoning.risk_after_confidence(risk_level, confidence)

    # A verified case still credits the knowledge entry it came from, so the
    # backend safety gate keeps validating a known, reviewable pattern.
    kb_ids = []
    for source in sources:
        linked = allowed[source].get("kb_id") or source
        if linked not in kb_ids:
            kb_ids.append(linked)

    result = dict(base)
    result.update({
        "root_cause": _clip(raw.get("root_cause") or base.get("root_cause"), 1000),
        "explanation": _clip(raw.get("explanation") or base.get("explanation"), 1500),
        "remediation_plan": combined,
        "confidence": confidence,
        "risk_level": risk_level,
        "matched_id": kb_ids[0] if kb_ids else None,
        "matched_ids": kb_ids,
        "matched_knowledge": [allowed[source].get("title", "") for source in sources],
        "planner": "local-model",
        "planner_note": f"composed {len(combined)} step(s) from retrieved playbooks",
        "abstained": confidence < MIN_ABSTAIN_CONFIDENCE,
        "case_matches": case_sources,
    })
    signals = list(base.get("signals") or [])
    signals.append(f"local model composed {len(combined)} step(s) from {len(sources)} playbook(s)")
    if case_sources:
        signals.append(f"local model reused {len(case_sources)} verified case(s)")
    result["signals"] = signals
    return result


def _unsafe_dynamic_command(command, os_name: str = "linux") -> bool:
    """Last local check: strict allow-list, valid arguments, matching context."""
    return not local_model.valid_fix_command(command, os_name)


def _apply_freeform_plan(raw: dict, results: list, base: dict, query: str, os_name: str = "linux") -> dict | None:
    """Bounds an SLM-written plan before the backend Safety Engine sees it.

    The model may write commands, but confidence is capped to the retrieval
    score plus a small bonus, risk is raised to the highest of the retrieved
    pattern and the proposed steps, and any unsafe shape falls back to the
    deterministic result. The backend re-validates every command as well.
    """
    if not isinstance(raw, dict):
        return None
    steps = raw.get("steps")
    if not isinstance(steps, list) or not steps or len(steps) > MAX_DYNAMIC_FIX_STEPS:
        return None

    combined = []
    for item in steps:
        if (
            not isinstance(item, dict)
            or not set(item.keys()).issubset({"action", "description", "command", "rollback", "risk"})
            or _unsafe_dynamic_command(item.get("command"), os_name)
        ):
            return None
        risk = str(item.get("risk") or "medium").strip().lower()
        if risk not in {"low", "medium", "high"}:
            risk = "medium"
        combined.append({
            "action": _clip(item.get("action") or "dynamic_remediation", 120),
            "description": _clip(item.get("description") or "Apply the adaptive fix", 500),
            "command": str(item["command"]).strip(),
            "rollback": _clip(item.get("rollback"), 4000) or None,
            "risk": risk,
            "dynamic": True,
        })

    try:
        model_confidence = float(raw.get("confidence"))
    except (TypeError, ValueError):
        return None
    model_confidence = max(0.0, min(1.0, model_confidence))
    confidence = min(model_confidence, base["confidence"] + MODEL_CONFIDENCE_BONUS)
    confidence = round(max(0.05, min(0.98, confidence)), 2)

    rank = {"low": 0, "medium": 1, "high": 2}
    risk_level = max(
        [base.get("risk_level", "medium"), *(step["risk"] for step in combined)],
        key=lambda value: rank.get(value, 1),
    )
    if rank.get(risk_level, 1) < 1:
        risk_level = "medium"
    if confidence < MIN_AUTO_CONFIDENCE:
        risk_level = "high"

    result = dict(base)
    result.update({
        "root_cause": _clip(raw.get("root_cause") or base.get("root_cause"), 1000),
        "explanation": _clip(raw.get("explanation") or base.get("explanation"), 1500),
        "remediation_plan": combined,
        "confidence": confidence,
        "risk_level": risk_level,
        "matched_id": base.get("matched_id"),
        "matched_ids": list(base.get("matched_ids") or []),
        "matched_knowledge": list(base.get("matched_knowledge") or []),
        "planner": "local-model-freeform",
        "planner_note": f"local model wrote {len(combined)} evidence-adaptive command(s)",
        "abstained": confidence < MIN_ABSTAIN_CONFIDENCE,
        "case_matches": list(base.get("case_matches") or []),
    })
    signals = list(base.get("signals") or [])
    signals.append(f"local model wrote {len(combined)} evidence-adaptive command(s); safety gate re-checks each")
    result["signals"] = signals
    return result


def diagnose(
    failure_info: str,
    evidence: list,
    top_k: int = 3,
    os: str = "linux",
    issue_key: str = None,
    issue_label: str = None,
    current_state: dict = None,
    requirements: dict = None,
    signatures: list = None,
    suggested_issue_key: str = None,
    context: dict = None,
    dynamic_apply: bool = None,
) -> dict:
    query = build_query(
        failure_info, evidence, os=os, issue_key=issue_key, issue_label=issue_label,
        current_state=current_state, requirements=requirements,
        signatures=signatures, suggested_issue_key=suggested_issue_key,
        context=context,
    )
    # The harness's exact-signature playbook wins over a generic caller label;
    # both still prevent free-text guessing from selecting the wrong OS fix.
    preferred_id = suggested_issue_key or issue_key
    context = context or {}
    results = retrieve(
        query, top_k=top_k, os=os, preferred_id=preferred_id,
        distro=context.get("distro"), cni=context.get("cni"),
        method=context.get("method"), stage=context.get("stage"),
        software=context.get("software"),
    )

    if not results or results[0].score < MIN_MATCH_SCORE:
        return _manual_diagnosis(results, query)

    best = results[0]
    second_score = results[1].score if len(results) > 1 else 0.0
    margin = max(0.0, best.score - second_score)

    # Calibrated confidence: a good score alone is not enough when the next
    # best match is nearly as good. A clear margin makes automation defensible.
    confidence = 0.40 + (0.55 * min(1.0, best.score)) + (0.05 * min(1.0, margin / 0.25))
    confidence = round(max(0.05, min(0.98, confidence)), 2)

    # A retrieved pattern is a hypothesis until the host's own evidence backs
    # it. When none of the matched signatures appear in the fresh evidence, the
    # caller's free-text report is the only support: keep the suggestion, but
    # withhold unattended auto-remediation.
    supported = bool(best.exact_key) or _evidence_corroborates(best.signals, evidence)
    if not supported:
        confidence = round(min(confidence, MIN_AUTO_CONFIDENCE - 0.02), 2)

    risk_level = reasoning.risk_after_confidence(best.entry.get("risk_level", "medium"), confidence)

    signals = list(best.signals)
    if not supported:
        signals.append("no matching evidence signature; unattended auto-apply withheld")
    if signatures:
        signals.insert(0, "investigator supplied " + str(min(8, len(signatures))) + " failure signature(s)")
    if best.outcome_rate != 0.5:
        signals.append(f"verified outcome rate {best.outcome_rate:.0%}")

    matched_ids = []
    for hit in results:
        linked = hit.entry.get("kb_id") or hit.entry.get("id")
        if linked not in matched_ids:
            matched_ids.append(linked)
    case_matches = [hit.entry.get("id") for hit in results if hit.entry.get("verified_case")]
    source_label = "verified local case" if best.entry.get("verified_case") else "knowledge base entry"
    explanation = (
        f'Matched {source_label} "{best.entry.get("title", "unknown")}" '
        f'(ranking score {best.score:.2f}, margin {margin:.2f}). '
        + ("Evidence: " + "; ".join(signals) + "." if signals else "No exact error signature was present.")
    )

    result = {
        "root_cause": best.entry.get("root_cause", ""),
        "explanation": explanation,
        "remediation_plan": _remediation_plan(best.entry),
        "confidence": confidence,
        "risk_level": risk_level,
        "matched_knowledge": [h.entry.get("title", "") for h in results],
        "matched_ids": matched_ids,
        "scores": [round(h.score, 3) for h in results],
        "signals": signals,
        "matched_id": matched_ids[0] if matched_ids else None,
        "planner": "retrieval",
        "planner_note": "",
        "abstained": confidence < MIN_ABSTAIN_CONFIDENCE,
        "case_matches": case_matches,
    }

    # Bounded high-level reasoning is deterministic by default. It compares the
    # retrieved hypotheses, lowers confidence when the evidence is ambiguous,
    # and records the decision for operators. The optional model review is
    # validated again before it can change anything.
    if reasoning.enabled():
        analysis = reasoning.analyze(result, results, evidence, context)
        result["reasoning"] = analysis
        adjustment = float(analysis.get("confidence_adjustment") or 0.0)
        if adjustment:
            confidence = round(max(0.05, min(0.98, confidence + adjustment)), 2)
            result["confidence"] = confidence
        risk_level = reasoning.risk_after_confidence(risk_level, confidence)
        result["risk_level"] = risk_level
        result["abstained"] = confidence < MIN_ABSTAIN_CONFIDENCE

        reviewed, reviewed_reasoning = reasoning.apply_model_review(result, results, analysis, evidence, context)
        result = reviewed
        result["reasoning"] = reviewed_reasoning
        confidence = float(result.get("confidence") or 0.0)
        result["risk_level"] = reasoning.risk_after_confidence(result.get("risk_level"), confidence)

    # The optional local model may only recombine retrieved steps. If it is
    # unavailable or returns anything unsafe, the deterministic result above
    # is returned unchanged.
    #
    # A manual-only deterministic match must STAY manual. Otherwise the model
    # can bolt an executable step from a lower-ranked playbook onto it — e.g.
    # "unblock script" for a port that is genuinely held by another service.
    # Port conflicts, certificate expiries and similar cases are deliberately
    # manual: acting on them automatically can break a dependent service.
    if not any(step.get("command") for step in result["remediation_plan"] if isinstance(step, dict)):
        return result

    model_context = {
        "os": os,
        "issue_key": preferred_id,
        "issue_label": issue_label,
        "failure_info": failure_info,
        "signatures": signatures or [],
        "evidence": (evidence or [])[:MAX_EVIDENCE_ITEMS],
        "entries": [hit.entry for hit in results],
        "context": context,
    }

    # Dynamic apply: when enabled, the local SLM may write evidence-adaptive
    # commands. They are bounded here and re-gated by the backend before any
    # execution. A manual-only deterministic match stays manual above.
    want_dynamic = (
        local_model.dynamic_apply_enabled()
        if dynamic_apply is None else bool(dynamic_apply)
    )
    if want_dynamic:
        raw_free = local_model.freeform_plan(model_context)
        if raw_free:
            planned = _apply_freeform_plan(raw_free, results, result, query, os_name=os)
            if planned:
                return planned

    raw_plan = local_model.plan(model_context)
    if raw_plan:
        planned = _apply_model_plan(raw_plan, results, result, query)
        if planned:
            return planned
    return result
