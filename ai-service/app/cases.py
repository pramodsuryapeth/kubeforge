"""
Local library of VERIFIED repair cases.

The backend harness already keeps a bounded, sanitized repair history per VM.
This module promotes those records into a small shared case library so a fix
that worked on one host can be retrieved for a similar failure elsewhere. It
stores no stdout, credentials, secrets or full command output — only the
canonical signature, context, root cause and the commands that were verified.

Like outcomes.json, this is a local JSON file with an overridable path so a
container can keep it on a mounted volume.
"""
import hashlib
import json
import os
import re
import threading
import time

from app import runtime_config

_STORE_PATH = os.environ.get("CASES_PATH") or os.path.join(
    os.path.dirname(__file__), "..", "data", "cases.json"
)
_ENABLED = os.getenv("CASES_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
MAX_CASES = int(os.getenv("MAX_CASES", "250") or 250)
MAX_COMMANDS = 4
MAX_TEXT = 240
MAX_COMMAND = 240


def _cfg(key: str, fallback):
    return runtime_config.value(key, fallback)


def _enabled() -> bool:
    return bool(_cfg("casesEnabled", _ENABLED))


def _max_cases() -> int:
    try:
        return max(0, int(_cfg("maxCases", MAX_CASES)))
    except (TypeError, ValueError):
        return MAX_CASES


def _store_file() -> str:
    """Per-tenant case store. Falls back to the shared path when unauthenticated.

    Tenant isolation means a fix verified in one organisation never informs the
    retrieval of another. Without a tenant (self-hosted/tests) behaviour is
    unchanged.
    """
    tenant = runtime_config.tenant_id()
    if not tenant:
        return _STORE_PATH
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", tenant)[:80]
    base = os.path.dirname(os.path.abspath(_STORE_PATH))
    return os.path.join(base, f"tenant-{safe}-{os.path.basename(_STORE_PATH)}")

_lock = threading.Lock()
_TOKEN_RE = re.compile(r"[a-z0-9_][a-z0-9_.:/-]*")
_DESTRUCTIVE = [
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|/s\s+/q)\s+[\"']?/(?:\s|$|[\"'])", re.I),
    re.compile(r"\bmkfs\b", re.I),
    re.compile(r"\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b", re.I),
    re.compile(r"\bdd\s+if=", re.I),
]


def _clip(value, limit=MAX_TEXT):
    return str(value if value is not None else "").strip()[:limit]


def _clean_list(value, limit=8, item_limit=MAX_TEXT):
    if not isinstance(value, (list, tuple)):
        return []
    return [_clip(item, item_limit) for item in value[:limit] if str(item or "").strip()]


def _context(value):
    value = value if isinstance(value, dict) else {}
    return {
        "os": _clip(value.get("os") or "linux", 20).lower(),
        "distro": _clip(value.get("distro"), 60).lower(),
        "cni": _clip(value.get("cni"), 60).lower(),
        "method": _clip(value.get("method"), 60).lower(),
        "stage": _clip(value.get("stage"), 60).lower(),
        "software": _clip(value.get("software"), 60).lower(),
    }


def _load():
    path = _store_file()
    if not _enabled() or not os.path.exists(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, TypeError):
        return []
    if not isinstance(raw, list):
        return []
    normalised = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        case = dict(item)
        # Early case records reused "failure" for both the description and the
        # counter, so the counter won. Migrate them on read; never let an int
        # reach token-based retrieval.
        if isinstance(case.get("failure"), int):
            case["failures"] = case.pop("failure")
            case["failure"] = case.get("signature", "")
        else:
            try:
                case["failures"] = max(0, int(case.get("failures", 0)))
            except (TypeError, ValueError):
                case["failures"] = 0
        normalised.append(case)
    return normalised[-_max_cases():]


def _save(cases):
    path = _store_file()
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(cases[-_max_cases():], handle, indent=2, ensure_ascii=False)
    os.replace(temporary, path)


def _identity(payload):
    context = _context(payload.get("context"))
    commands = _clean_list(payload.get("commands"), MAX_COMMANDS, MAX_COMMAND)
    core = "|".join([
        _clip(payload.get("signature"), MAX_TEXT).lower(),
        context["os"], context["distro"], context["cni"],
        context["method"], context["stage"], context["software"],
        "|".join(command.lower() for command in commands),
    ])
    return hashlib.sha1(core.encode("utf-8")).hexdigest()[:16]


_GENERIC_SIGNATURE = re.compile(r"(installation fix|^install-[\w.-]+)$", re.I)


def _is_generic(signature):
    """A label such as "Apache Tomcat installation fix" is not an observed
    error: it matches every failure of that software, so a case keyed by it
    replays its fix for unrelated problems (e.g. a cdrom apt fix for a Tomcat
    login error). Such cases are never recorded or retrieved."""
    text = str(signature or "").strip()
    return not text or bool(_GENERIC_SIGNATURE.search(text))


def record_case(payload, success=True):
    """Records one verified case. Returns its id, or None when not recordable."""
    if not _enabled() or not isinstance(payload, dict):
        return None

    signature = _clip(payload.get("signature"))
    failure = _clip(payload.get("failure")) or signature
    commands = _clean_list(payload.get("commands"), MAX_COMMANDS, MAX_COMMAND)
    if not signature or not commands or _is_generic(signature):
        return None
    if any(any(pattern.search(command) for pattern in _DESTRUCTIVE) for command in commands):
        return None

    context = _context(payload.get("context"))
    case_id = _identity({**payload, "context": context, "commands": commands})
    risk = str(payload.get("risk_level") or "medium").lower()
    if risk not in {"low", "medium", "high"}:
        risk = "medium"

    with _lock:
        cases = _load()
        existing = next((item for item in cases if item.get("id") == case_id), None)
        if existing:
            existing["success"] = int(existing.get("success", 0)) + (1 if success else 0)
            existing["failures"] = int(existing.get("failures", 0)) + (0 if success else 1)
            existing["verified"] = bool(existing.get("verified")) or bool(success)
        else:
            existing = {
                "id": case_id,
                "signature": signature,
                "failure": failure,
                "root_cause": _clip(payload.get("root_cause"), MAX_TEXT),
                "risk_level": risk,
                "kb_id": _clip(payload.get("kb_id"), 120) or None,
                "context": context,
                "commands": commands,
                "success": 1 if success else 0,
                "failures": 0 if success else 1,
                "verified": bool(success),
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            }
            cases.append(existing)
        try:
            _save(cases)
        except OSError:
            return None
    return case_id


def _tokens(text):
    return {token for token in _TOKEN_RE.findall(str(text or "").lower()) if len(token) > 2}


def _context_bonus(context, wanted):
    score = 0.0
    for key in ("os", "distro", "cni", "method", "stage", "software"):
        value = str((wanted or {}).get(key) or "").lower()
        actual = str((context or {}).get(key) or "").lower()
        if not value or not actual:
            continue
        score += 0.04 if actual == value else -0.08
    return score


def score_adjustment(case):
    successes = int(case.get("success", 0))
    failures = int(case.get("failures", 0))
    if not case.get("verified") or successes == 0:
        return 0.75
    return min(1.16, 1.0 + (0.05 * min(4, successes)) - (0.12 * failures))


def success_rate(case_id):
    for case in _load():
        if case.get("id") == case_id:
            total = int(case.get("success", 0)) + int(case.get("failures", 0))
            return round(int(case.get("success", 0)) / total, 3) if total else 0.0
    return 0.0


def as_entry(case):
    """Presents a case as a retrieval entry with exact, previously verified steps."""
    context = case.get("context") or {}
    commands = _clean_list(case.get("commands"), MAX_COMMANDS, MAX_COMMAND)
    return {
        "id": f"case-{case.get('id')}",
        "case_id": case.get("id"),
        "kb_id": case.get("kb_id"),
        "title": f"Verified fix: {_clip(case.get('failure'), 120)}",
        "keywords": [case.get("signature", ""), case.get("failure", "")],
        "root_cause": _clip(case.get("root_cause"), MAX_TEXT) or "This exact failure was resolved on a similar host before.",
        "remediation": [
            {
                "action": "verified_command",
                "description": "Reuse the command that was verified on a previous host",
                "command": command,
                "rollback": None,
            }
            for command in commands
        ],
        "risk_level": case.get("risk_level", "medium"),
        "os": context.get("os", "linux"),
        "os_list": [context.get("os", "linux")],
        "distro": [context["distro"]] if context.get("distro") else [],
        "cni": [context["cni"]] if context.get("cni") else [],
        "method": [context["method"]] if context.get("method") else [],
        "stage": [context["stage"]] if context.get("stage") else [],
        "software": [context["software"]] if context.get("software") else [],
        "evidence_commands": [],
        "verified_case": True,
        "case_adjustment": score_adjustment(case),
    }


def retrieve_cases(query, context=None, top_k=3):
    """Returns the most relevant verified cases as retrieval-ready entries."""
    if not _enabled():
        return []
    query_tokens = _tokens(query)
    if not query_tokens:
        return []
    wanted = _context(context)
    scored = []
    for case in _load():
        if _is_generic(case.get("signature")):
            continue
        case_tokens = _tokens(" ".join([
            case.get("signature", ""), case.get("failure", ""), case.get("root_cause", ""),
        ]))
        if not case_tokens:
            continue
        overlap = len(query_tokens & case_tokens) / max(1, len(case_tokens))
        phrase = 0.35 if _clip(case.get("signature"), MAX_TEXT).lower() in str(query or "").lower() else 0.0
        score = overlap + phrase + _context_bonus(case.get("context"), wanted)
        score *= score_adjustment(case)
        if score > 0.12:
            scored.append((score, case))
    scored.sort(key=lambda item: item[0], reverse=True)
    return [as_entry(case) for _, case in scored[:top_k]]


def status():
    return {"enabled": _enabled(), "cases": len(_load()), "path": _store_file()}


def known_ids():
    return {str(case.get("id")) for case in _load() if case.get("id")}


def linked_kb_id(case_id):
    """Resolves a verified-case id back to the knowledge entry it proved."""
    for case in _load():
        if case.get("id") == case_id:
            return case.get("kb_id") or None
    return None


def reset_for_tests(path=None, enabled=True):
    """Test-only helper: point the store somewhere else and clear it."""
    global _STORE_PATH, _ENABLED
    _STORE_PATH = path or _STORE_PATH
    _ENABLED = bool(enabled)
    with _lock:
        if os.path.exists(_STORE_PATH):
            os.remove(_STORE_PATH)
