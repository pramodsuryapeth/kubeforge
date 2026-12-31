"""
Hybrid retrieval half of the RepairMind pipeline.

Four independent signals rank a repair playbook:

  1. BM25 lexical relevance against the entry's symptoms, cause and plan;
  2. exact error-phrase hits, which outrank generic word overlap when a log
     line contains a known signature;
  3. context fit on the active pack's context fields (e.g. for KubeForge:
     distro / CNI / method / stage / software, so a RKE2 Flannel fix cannot
     outrank a kubeadm Canal fix for the same symptom);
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

from repairmind import cases, dynamic_kb, local_model, packs
from repairmind.outcomes import score_adjustment, success_rate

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
    for field in packs.current().context_fields:
        parts.extend(entry.get(field) or [])
    return " ".join(str(part) for part in parts)


class _CorpusStats:
    """BM25 and phrase statistics for one slice of the knowledge base."""

    def __init__(self, entries: list):
        tokens = [_tokens(_doc_text(entry)) for entry in entries]
        self.doc_count = max(1, len(tokens))
        self.doc_freq = Counter(token for doc in tokens for token in doc)
        self.avg_doc_length = max(1.0, sum(len(doc) for doc in tokens) / self.doc_count)
        self.phrase_df = Counter()
        for entry in entries:
            for phrase in {str(value).strip().lower() for value in (entry.get("keywords") or [])}:
                if phrase:
                    self.phrase_df[phrase] += 1
        self.max_phrase_idf = math.log(1.0 + self.doc_count)


def _entry_platforms(entry: dict) -> list:
    value = entry.get("os_list") or entry.get("os") or "linux"
    return [value] if isinstance(value, str) else [str(item) for item in value]


# Statistics are computed per pack and per platform, over the entries that
# platform can actually retrieve: adding Windows knowledge must never shift how
# a Linux failure scores (and vice versa), and one pack's knowledge never shifts
# another's. The "" slice serves callers without an OS.
def _pack_stats() -> dict:
    pack = packs.current()
    stats = pack.cache.get("retrieval_stats")
    if stats is None:
        kb = pack.kb
        stats = {"": _CorpusStats(kb)}
        for platform in {p for entry in kb for p in _entry_platforms(entry)}:
            stats[platform] = _CorpusStats([entry for entry in kb if platform in _entry_platforms(entry)])
        pack.cache["retrieval_stats"] = stats
    return stats


def _stats_for(platform: str = None) -> _CorpusStats:
    stats = _pack_stats()
    return stats.get(str(platform or "").lower(), stats[""])


def playbooks_with(phrase: str, platform: str = None) -> int:
    """How many playbooks for this platform use the keyword."""
    return _stats_for(platform).phrase_df.get(phrase, 0)


def _bm25(query: str, doc_tokens: set, stats: _CorpusStats = None) -> float:
    """Okapi BM25 with idf computed over the pack's knowledge base."""
    stats = stats or _stats_for()
    if not doc_tokens:
        return 0.0
    counts = Counter(_tokens(query))
    if not counts:
        return 0.0
    score = 0.0
    doc_length = len(doc_tokens)
    for token, frequency in counts.items():
        document_frequency = stats.doc_freq.get(token, 0)
        if not document_frequency:
            continue
        idf = math.log(1.0 + (stats.doc_count - document_frequency + 0.5) / (document_frequency + 0.5))
        denominator = frequency + 1.5 * (1 - 0.75 + 0.75 * doc_length / stats.avg_doc_length)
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


def _text_score(query: str, entry: dict = None, doc_tokens: set = None, stats: _CorpusStats = None) -> float:
    """Backwards-compatible text similarity used by tests and tooling."""
    tokens = doc_tokens if doc_tokens is not None else _tokens(_doc_text(entry or {}))
    return (0.4 * _bm25(query, tokens, stats)) + (0.6 * _coverage(query, tokens))


# Placeholders a keyword may use for the parts of an error line that change
# from run to run (ports, PIDs, addresses, paths, versions). Without them a
# signature like "listen tcp :9090: bind: address already in use" only matches
# the one port it was written for. Only keywords that contain a placeholder
# are matched as patterns; every other keyword keeps exact substring matching.
_PLACEHOLDERS = {
    "<n>": r"\d+",
    "<port>": r"\d{1,5}",
    "<ip>": r"(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f:]{2,39}\]?)",
    "<path>": r"(?:[a-z]:)?[\\/][^\s\"'<>|]*",
    "<word>": r"[a-z0-9_.@-]+",
}
_PLACEHOLDER_RE = re.compile("|".join(re.escape(token) for token in _PLACEHOLDERS))
_PATTERN_CACHE: dict = {}


def _keyword_pattern(phrase: str):
    """Compiled pattern for a keyword with placeholders, else None."""
    if "<" not in phrase:
        return None
    if phrase not in _PATTERN_CACHE:
        parts, last = [], 0
        for match in _PLACEHOLDER_RE.finditer(phrase):
            parts.append(re.escape(phrase[last:match.start()]))
            parts.append(_PLACEHOLDERS[match.group(0)])
            last = match.end()
        parts.append(re.escape(phrase[last:]))
        _PATTERN_CACHE[phrase] = re.compile("".join(parts)) if last else None
    return _PATTERN_CACHE[phrase]


def phrase_in(phrase: str, text_lower: str) -> bool:
    """True when a (lower-cased) keyword occurs in lower-cased text, honouring
    placeholders. Shared with diagnose's evidence corroboration so a pattern
    keyword is judged the same way in both places."""
    pattern = _keyword_pattern(phrase)
    if pattern is not None:
        return pattern.search(text_lower) is not None
    return phrase in text_lower


def _phrase_matches(phrase: str, query_lower: str) -> bool:
    """Substring match for real error phrases, word-boundary match for short
    single words. Without the boundary, a keyword like "dead" matches inside
    "0xDEAD" and a keyword like "apt" matches inside "adapt"."""
    if _keyword_pattern(phrase) is not None:
        return phrase_in(phrase, query_lower)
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


def _phrase_score(entry: dict, query_lower: str, stats: _CorpusStats = None) -> tuple:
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
    stats = stats or _stats_for()
    weights = []
    for phrase in matched:
        # Rare error phrases are stronger than generic ones like
        # "connection timed out", which appears in several playbooks.
        idf = math.log(1.0 + stats.doc_count / (1 + stats.phrase_df.get(phrase, 0)))
        specificity = max(0.25, idf / stats.max_phrase_idf)
        weight = min(1.0, len(phrase) / 18.0) * specificity
        # Generic failure vocabulary is not diagnostic on its own. Keep it as
        # supporting evidence, but never let it dominate the ranking.
        if _is_generic_phrase(phrase):
            weight *= 0.35
        weights.append(weight)
    divisor = max(1, min(4, len(weights)))
    return min(1.0, sum(weights) / divisor), matched[:6]



def _context_score(entry: dict, wanted: dict, query_lower: str = "") -> tuple:
    """Rewards matching context, penalises conflicting context, and stays
    neutral for generic KB entries with no context tags."""
    wanted = wanted or {}
    bonus = 0.0
    notes = []
    for field in packs.current().context_fields:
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
    # A fix written for one install method (kubespray, rke2, kubeadm) needs some
    # sign of that method. Without it, a generic fix for the same error is better.
    methods = [str(item).lower() for item in (entry.get("method") or [])]
    if methods and not str(wanted.get("method") or "").strip() and not any(m in query_lower for m in methods):
        bonus -= 0.07
        notes.append("install method not seen")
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
    context: dict = None,
    include_cases: bool = True,
    **fields,
) -> list:
    """Returns up to top_k hits, highest score first.

    OS is a hard filter. Context (the pack's context fields, given as
    ``context={...}`` or as keyword arguments such as ``software="tomcat"``) is a
    ranked preference: a generic entry remains available when no specific
    playbook exists, but a direct context match wins ties and a conflicting
    context is penalised. The pack's boundary field is a hard filter.
    """
    pack = packs.current()
    given = {**(context or {}), **{k: v for k, v in fields.items() if v is not None}}
    wanted = {field: given.get(field) for field in pack.context_fields}
    platform = str(os or "").lower()

    candidates = [entry for entry in pack.kb if not platform or platform in _platforms(entry)]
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
    # The pack's boundary field (KubeForge: software) is a hard boundary, not a
    # preference: a Kerberos DC or Tomcat fix must never be offered while
    # installing IIS or NGINX. Generic entries (no tag) stay available
    # everywhere. The investigator's exact key is already task-gated by the
    # caller, so it always stays eligible. Companion rules in pack.json add
    # values (KubeForge: Kerberos flows also allow "kerberos" entries).
    boundary = pack.boundary_field
    wanted_boundary = str(wanted.get(boundary) or "").strip().lower() if boundary else ""
    allowed = pack.allowed_with_boundary(wanted)
    if allowed:
        candidates = [
            entry for entry in candidates
            if not entry.get(boundary)
            or entry.get("id") == preferred_id
            or allowed & {str(item).lower() for item in entry.get(boundary) or []}
        ]
    if not candidates:
        return []

    query_lower = str(query or "").lower()
    stats = _stats_for(platform)
    hits = []
    for entry in candidates:
        is_case = bool(entry.get("verified_case"))
        doc_tokens = _tokens(_doc_text(entry))
        text_score = _text_score(query, doc_tokens=doc_tokens, stats=stats)
        phrase_score, phrases = _phrase_score(entry, query_lower, stats)
        context_bonus, context_notes = _context_score(entry, wanted, query_lower)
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
    ranked = _prefer_software_specific(ranked, wanted_boundary)
    return [item["hit"] for item in ranked[:top_k] if item["hit"].score > 0]


# A fix written for the software being installed beats a generic fix when the
# evidence supports both about equally. Without this, a near-tie is settled by
# corpus statistics, so adding unrelated knowledge (another product's entries)
# could flip "WildFly download failed" from the WildFly playbook to the generic
# download playbook.
SPECIFIC_TIE_MARGIN = 0.02


def _prefer_software_specific(ranked: list, wanted_software: str) -> list:
    """Applies to the pack's boundary field (KubeForge: software)."""
    field = packs.current().boundary_field
    if not field or not wanted_software or len(ranked) < 2:
        return ranked
    top = ranked[0]["hit"]
    if top.exact_key or top.entry.get(field):
        return ranked
    for index, item in enumerate(ranked[1:], start=1):
        hit = item["hit"]
        if top.score - hit.score > SPECIFIC_TIE_MARGIN:
            break
        tags = {str(tag).lower() for tag in hit.entry.get(field) or []}
        if wanted_software in tags and hit.score > 0:
            promoted = dict(item)
            promoted["hit"] = hit._replace(
                score=top.score, signals=list(hit.signals) + [f"{field}-specific fix preferred over a generic tie"],
            )
            return [promoted] + ranked[:index] + ranked[index + 1:]
    return ranked
