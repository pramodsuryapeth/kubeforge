"""
Hybrid retrieval half of the KubeForge AI pipeline.

Four independent signals rank a repair playbook:

  1. BM25 lexical relevance against the entry's symptoms, cause and plan;
  2. exact error-phrase hits, which outrank generic word overlap when a log
     line contains a known signature;
  3. context fit (os / distro / CNI / method / stage / software), so a RKE2
     Flannel fix cannot outrank a kubeadm Canal fix for the same symptom;
  4. verified outcome history, including local cases promoted from the repair
     harness, so a fix that keeps failing stops outranking a better one.

An optional local embedding model reranks the shortlist by meaning when
LOCAL_EMBEDDINGS_ENABLED=true. Everything above embeddings is deterministic and
dependency-free; a missing model never breaks retrieval.
"""
import math
import re
from collections import Counter
from typing import NamedTuple

from app import cases, dynamic_kb, local_model
from app.knowledge_base import KNOWLEDGE_BASE
from app.outcomes import score_adjustment, success_rate

class RetrieveHit(NamedTuple):
    entry: dict
    score: float
    signals: list
    outcome_rate: float
    exact_key: bool
    source: str = "kb"


_TOKEN_RE = re.compile(r"[a-z0-9_][a-z0-9_.:/-]*")
_STOP_WORDS = {
    "the", "and", "for", "with", "that", "this", "from", "have", "has", "was",
    "are", "not", "but", "you", "your", "its", "into", "onto", "does", "did",
    "check", "failed", "failure", "issue", "problem", "host", "node", "vm",
}
_CONTEXT_FIELDS = ("distro", "cni", "method", "stage", "software")


def _tokens(text: str) -> set:
    return {t for t in _TOKEN_RE.findall(str(text or "").lower()) if len(t) > 2 and t not in _STOP_WORDS}


def _doc_text(entry: dict) -> str:
    """Text used for similarity. Commands are excluded so shell boilerplate
    does not dominate; context tags are included so method/CNI fixes separate."""
    parts = [
        entry.get("id", ""), entry.get("title", ""),
        *(entry.get("keywords") or entry.get("symptoms") or []),
        entry.get("root_cause", ""),
    ]
    parts.extend(
        f"{step.get('action', '')} {step.get('description', '')}"
        for step in (entry.get("remediation") or [])
        if isinstance(step, dict)
    )
    for field in _CONTEXT_FIELDS:
        parts.extend(entry.get(field) or [])
    return " ".join(str(part) for part in parts)


_DOCS = [_doc_text(entry) for entry in KNOWLEDGE_BASE]
_DOC_TOKENS = [_tokens(doc) for doc in _DOCS]
_DOC_COUNT = max(1, len(_DOC_TOKENS))
_DOC_FREQ = Counter(token for tokens in _DOC_TOKENS for token in tokens)
_AVG_DOC_LENGTH = max(1.0, sum(len(tokens) for tokens in _DOC_TOKENS) / _DOC_COUNT)
_PHRASE_DF = Counter()
for _entry in KNOWLEDGE_BASE:
    for _phrase in {str(value).strip().lower() for value in (_entry.get("keywords") or [])}:
        if _phrase:
            _PHRASE_DF[_phrase] += 1
_MAX_PHRASE_IDF = math.log(1.0 + _DOC_COUNT)


def _bm25(query: str, doc_tokens: set) -> float:
    """Okapi BM25 with idf computed over the bundled knowledge base."""
    if not doc_tokens:
        return 0.0
    counts = Counter(_tokens(query))
    if not counts:
        return 0.0
    score = 0.0
    doc_length = len(doc_tokens)
    for token, frequency in counts.items():
        document_frequency = _DOC_FREQ.get(token, 0)
        if not document_frequency:
            continue
        idf = math.log(1.0 + (_DOC_COUNT - document_frequency + 0.5) / (document_frequency + 0.5))
        denominator = frequency + 1.5 * (1 - 0.75 + 0.75 * doc_length / _AVG_DOC_LENGTH)
        score += idf * (frequency * 2.5) / denominator
    # BM25 is unbounded; squash it so confidence calibration stays stable.
    # 30 is calibrated against the bundled 225-entry knowledge base.
    return min(1.0, score / 30.0)


def _coverage(query: str, doc_tokens: set) -> float:
    """Document-focused token coverage: how much of a short playbook the
    supplied evidence explains. This prevents short entries from winning only
    because they have fewer tokens."""
    if not doc_tokens:
        return 0.0
    query_tokens = _tokens(query)
    return len(query_tokens & doc_tokens) / len(doc_tokens)


def _text_score(query: str, entry: dict = None, doc_tokens: set = None) -> float:
    """Backwards-compatible text similarity used by tests and tooling."""
    tokens = doc_tokens if doc_tokens is not None else _tokens(_doc_text(entry or {}))
    return (0.4 * _bm25(query, tokens)) + (0.6 * _coverage(query, tokens))


def _phrase_matches(phrase: str, query_lower: str) -> bool:
    """Substring match for real error phrases, word-boundary match for short
    single words. Without the boundary, a keyword like "dead" matches inside
    "0xDEAD" and a keyword like "apt" matches inside "adapt"."""
    if len(phrase) <= 5 and phrase.isalpha():
        return re.search(rf"(?<![a-z]){re.escape(phrase)}(?![a-z])", query_lower) is not None
    return phrase in query_lower


# Vocabulary that shows up in almost every failure log but says nothing about
# *which* failure this is. A phrase made entirely of these words is a weak
# signal even if only one playbook currently uses it.
_GENERIC_PHRASE_TOKENS = {
    "error", "errors", "failed", "failure", "fail", "failing", "fatal",
    "start", "started", "starting", "stop", "stopped", "stopping",
    "run", "running", "operation", "operations", "timeout", "timed", "time",
    "out", "memory", "permission", "permissions", "denied", "password", "passwords",
    "dead", "alive", "available", "unavailable", "connect", "connection",
    "connectivity", "refused", "reset", "closed", "open", "read", "write",
    "access", "code", "exit", "status", "state", "invalid", "unexpected",
    "internal", "unknown", "cannot", "could", "unable", "not", "none", "missing",
    "problem", "issue", "service", "module", "process", "command", "option",
    "value", "file", "path", "host", "node", "system", "systemctl", "logs",
}
_GENERIC_PHRASES = {
    "operation timed out", "connection timed out", "timed out", "timeout",
    "permission denied", "access denied", "out of memory", "failed to start",
    "failed to stop", "failed to run", "failed to connect", "connection refused",
    "connection reset", "not running", "not found", "not responding",
    "unexpected error", "internal error", "unknown error", "command failed",
}


def _is_generic_phrase(phrase: str) -> bool:
    if phrase in _GENERIC_PHRASES:
        return True
    tokens = _tokens(phrase)
    return not tokens or tokens.issubset(_GENERIC_PHRASE_TOKENS)


def _phrase_score(entry: dict, query_lower: str) -> tuple:
    """Exact keyword/substring hits. A single distinctive log signature is
    stronger evidence than many generic overlapping words."""
    matched = []
    seen = set()
    for keyword in (entry.get("keywords") or entry.get("symptoms") or []):
        phrase = str(keyword).strip().lower()
        if len(phrase) < 4 or phrase in seen or not _phrase_matches(phrase, query_lower):
            continue
        seen.add(phrase)
        matched.append(phrase)
    if not matched:
        return 0.0, []
    weights = []
    for phrase in matched:
        # Rare error phrases are stronger than generic ones like
        # "connection timed out", which appears in several playbooks.
        idf = math.log(1.0 + _DOC_COUNT / (1 + _PHRASE_DF.get(phrase, 0)))
        specificity = max(0.25, idf / _MAX_PHRASE_IDF)
        weight = min(1.0, len(phrase) / 18.0) * specificity
        # Generic failure vocabulary is not diagnostic on its own. Keep it as
        # supporting evidence, but never let it dominate the ranking.
        if _is_generic_phrase(phrase):
            weight *= 0.35
        weights.append(weight)
    divisor = max(1, min(4, len(weights)))
    return min(1.0, sum(weights) / divisor), matched[:6]



def _context_score(entry: dict, wanted: dict) -> tuple:
    """Rewards matching context, penalises conflicting context, and stays
    neutral for generic KB entries with no context tags."""
    wanted = wanted or {}
    bonus = 0.0
    notes = []
    for field in _CONTEXT_FIELDS:
        value = str(wanted.get(field) or "").strip().lower()
        actual = {str(item).lower() for item in (entry.get(field) or [])}
        if not value or not actual:
            continue
        if value in actual:
            bonus += 0.06
            notes.append(f"{field}={value}")
        else:
            bonus -= 0.14
            notes.append(f"not {field}={value}")
    return max(-0.35, min(0.24, bonus)), notes


def _platforms(entry: dict) -> list:
    value = entry.get("os_list") or entry.get("os") or "linux"
    if isinstance(value, str):
        return [value]
    return [str(item) for item in value]


def retrieve(
    query: str,
    top_k: int = 3,
    os: str = None,
    preferred_id: str = None,
    distro: str = None,
    cni: str = None,
    method: str = None,
    stage: str = None,
    software: str = None,
    include_cases: bool = True,
) -> list:
    """Returns up to top_k hits, highest score first.

    OS is a hard filter. Other context is a ranked preference: a generic entry
    remains available when no method-specific playbook exists, but a direct
    context match wins ties and a conflicting context is penalised.
    """
    wanted = {"distro": distro, "cni": cni, "method": method, "stage": stage, "software": software}
    platform = str(os or "").lower()

    candidates = [entry for entry in KNOWLEDGE_BASE if not platform or platform in _platforms(entry)]
    case_entries = cases.retrieve_cases(query, wanted, top_k=max(3, top_k)) if include_cases else []
    candidates.extend(
        entry for entry in case_entries if not platform or platform in _platforms(entry)
    )
    # Approved dynamic entries are read on every request: a new approval takes
    # effect without restarting the service. Candidates and rejected ideas are
    # deliberately absent, so they can never reach the backend safety gate.
    candidates.extend(
        entry for entry in dynamic_kb.approved_entries()
        if not platform or platform in _platforms(entry)
    )
    if not candidates:
        return []

    query_lower = str(query or "").lower()
    hits = []
    for entry in candidates:
        is_case = bool(entry.get("verified_case"))
        doc_tokens = _tokens(_doc_text(entry))
        text_score = _text_score(query, doc_tokens=doc_tokens)
        phrase_score, phrases = _phrase_score(entry, query_lower)
        context_bonus, context_notes = _context_score(entry, wanted)
        combined = (0.4 * text_score) + (0.6 * phrase_score) + context_bonus

        exact_key = bool(preferred_id and entry.get("id") == preferred_id)
        # Weak lexical overlap with no exact signature is not evidence. This is
        # what makes an out-of-distribution failure abstain instead of latching
        # onto an arbitrary playbook with a few shared shell words. A match made
        # only of generic failure vocabulary (e.g. "failed to start") counts as
        # no signature and must clear the same bar.
        strong_signature = any(not _is_generic_phrase(phrase) for phrase in phrases)
        if not exact_key and not strong_signature and combined < 0.52:
            combined = 0.0
        if exact_key:
            combined = max(combined, 0.96)

        adjustment = entry.get("case_adjustment") if is_case else score_adjustment(entry["id"])
        if adjustment is None:
            adjustment = 1.0
        # Curated base patterns keep a small edge over generated catalog
        # variants when both match the same generic error text.
        if not exact_key:
            adjustment *= float(entry.get("priority", 1.0))
        signals = []
        if exact_key:
            signals.append("exact issue-key match")
        if phrases:
            signals.append("matched error signature(s): " + ", ".join(phrases))
        if context_notes:
            signals.append("context: " + ", ".join(context_notes[:4]))
        if is_case:
            signals.append("verified local case")

        rate = cases.success_rate(entry.get("case_id")) if is_case else success_rate(entry["id"])
        hits.append({
            "hit": RetrieveHit(
                entry=entry,
                score=max(0.0, min(1.0, combined * float(adjustment))),
                signals=signals,
                outcome_rate=rate,
                exact_key=exact_key,
                source="case" if is_case else "kb",
            ),
            "lexical": combined,
        })

    lexical_order = sorted(hits, key=lambda item: item["hit"].score, reverse=True)
    shortlist = lexical_order[:max(12, top_k * 5)]
    semantic = local_model.similarity(query, [_doc_text(item["hit"].entry) for item in shortlist])
    if semantic:
        for item, score in zip(shortlist, semantic):
            adjusted = max(0.0, min(1.0, (0.8 * item["lexical"]) + (0.2 * max(0.0, score))))
            item["hit"] = item["hit"]._replace(score=adjusted)
            item["hit"].signals.append("local semantic rerank")

    ranked = sorted(lexical_order, key=lambda item: item["hit"].score, reverse=True)
    return [item["hit"] for item in ranked[:top_k] if item["hit"].score > 0]
