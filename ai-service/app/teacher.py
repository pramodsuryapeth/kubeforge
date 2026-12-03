"""
Bring-your-own (BYO) teacher proposals.

An operator may run any stronger model they like *outside* KubeForge and submit
its remediation proposal for a failure. This module stores those proposals in a
separate, inert collection:

- a proposal is never retrieved by /diagnose;
- a proposal is never returned to the backend safety gate;
- a proposal can never be executed directly.

A proposal becomes a dynamic-KB *candidate* only after an operator attests that
it was verified on a host. That candidate still needs the normal human approval,
and the backend re-validates every command again at apply time.

No teacher endpoint is called from this service. There is no cloud SDK, no URL
fetch and no prompt execution here: the teacher runs wherever the operator
chooses, and only its JSON output is accepted. The same validators that guard
the curated and dynamic knowledge bases guard this intake.
"""
import hashlib
import json
import os
import re
import threading
import time

from app import dynamic_kb
from app.kb_loader import KBValidationError, validate_entry

_MAX_TEXT = 240
_MAX_ROOT_CAUSE = 400
_MAX_COMMAND = 240
_MAX_COMMANDS = 4
_MAX_MODELS = 5
_STATUSES = {"proposed", "promoted", "rejected"}

_STORE_PATH = os.environ.get("TEACHER_PROPOSALS_PATH") or os.path.join(
    os.path.dirname(__file__), "..", "data", "teacher_proposals.json"
)
_ENABLED = os.getenv("TEACHER_PROPOSALS_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
_MAX_ENTRIES = int(os.getenv("TEACHER_MAX_PROPOSALS", "200") or 200)

_DESTRUCTIVE = [
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|-fr|/s\s+/q)\b", re.I),
    re.compile(r"\bRemove-Item\b.*\b-Recurse\b", re.I),
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|/s\s+/q)\s+[\"']?/(?:\s|$|[\"'])", re.I),
    re.compile(r"\bmkfs\b", re.I),
    re.compile(r"\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b", re.I),
    re.compile(r"\bdd\s+if=", re.I),
    re.compile(r"\biptables\s+-F\b", re.I),
]

_lock = threading.Lock()


def _clip(value, limit=_MAX_TEXT):
    return str(value if value is not None else "").strip()[:limit]


def _clean_commands(value):
    if not isinstance(value, (list, tuple)):
        return []
    return [_clip(item, _MAX_COMMAND) for item in value[:_MAX_COMMANDS] if str(item or "").strip()]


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


def _model_label(value):
    label = _clip(value, 120)
    return label or "external-teacher"


def _identity(signature, context, commands):
    """Stable across teachers: the same fix from two models de-duplicates."""
    core = "|".join([
        signature.lower(),
        context["os"], context["distro"], context["cni"],
        context["method"], context["stage"], context["software"],
        "|".join(command.lower() for command in commands),
    ])
    return "tea-" + hashlib.sha1(core.encode("utf-8")).hexdigest()[:16]


def _digest(signature, failure, root_cause, risk, context, commands):
    stable = {
        "signature": signature,
        "failure": failure,
        "root_cause": root_cause,
        "risk_level": risk,
        "context": context,
        "commands": commands,
    }
    encoded = json.dumps(stable, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _blockers(commands, os_name):
    """Reasons this proposal could never become an approvable candidate."""
    reasons = []
    for command in commands:
        if any(pattern.search(command) for pattern in _DESTRUCTIVE):
            reasons.append("contains a destructive command")
            break
    for command in commands:
        if not dynamic_kb.command_safe_for_apply(command, os_name):
            reasons.append("command is not on the reversible allow-list")
            break
    return reasons


def _load():
    if not _ENABLED or not os.path.exists(_STORE_PATH):
        return []
    try:
        with open(_STORE_PATH, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, TypeError):
        return []
    if not isinstance(raw, list):
        return []
    return [item for item in raw if isinstance(item, dict) and item.get("status") in _STATUSES][-_MAX_ENTRIES:]


def _save(entries):
    directory = os.path.dirname(os.path.abspath(_STORE_PATH))
    os.makedirs(directory, exist_ok=True)
    temporary = f"{_STORE_PATH}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(entries[-_MAX_ENTRIES:], handle, indent=2, ensure_ascii=False)
    os.replace(temporary, _STORE_PATH)


def _build(payload):
    """Returns a validated, inert proposal record, or None when unusable."""
    if not isinstance(payload, dict):
        return None
    signature = _clip(payload.get("signature"))
    failure = _clip(payload.get("failure")) or signature
    root_cause = _clip(payload.get("root_cause") or payload.get("rootCause"), _MAX_ROOT_CAUSE)
    commands = _clean_commands(payload.get("commands"))
    if not signature or not commands:
        return None

    context = _context(payload.get("context"))
    risk = str(payload.get("risk_level") or "medium").lower()
    if risk not in {"low", "medium", "high"}:
        risk = "medium"
    if any(any(pattern.search(command) for pattern in _DESTRUCTIVE) for command in commands):
        risk = "high"

    entry_id = _identity(signature, context, commands)
    keywords = [signature, failure] if failure != signature else [signature]
    raw = {
        "id": entry_id,
        "title": f"Teacher proposal: {failure[:120]}",
        "root_cause": root_cause or "A stronger external model proposed this fix; it is not verified.",
        "keywords": keywords,
        "remediation": [
            {
                "action": "teacher_proposal",
                "description": "Command proposed by an external teacher model",
                "command": command,
                "rollback": None,
            }
            for command in commands
        ],
        "risk_level": risk,
        "os": context["os"] or "linux",
        "distro": [context["distro"]] if context["distro"] else [],
        "cni": [context["cni"]] if context["cni"] else [],
        "method": [context["method"]] if context["method"] else [],
        "stage": [context["stage"]] if context["stage"] else [],
        "software": [context["software"]] if context["software"] else [],
        "evidence_commands": [],
    }
    try:
        validate_entry(raw, "teacher")
    except KBValidationError:
        return None

    blockers = _blockers(commands, context["os"] or "linux")
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {
        "id": entry_id,
        "status": "proposed",
        "signature": signature,
        "failure": failure,
        "root_cause": raw["root_cause"],
        "risk_level": risk,
        "context": context,
        "commands": commands,
        "model": _model_label(payload.get("model")),
        "models": [_model_label(payload.get("model"))],
        "notes": _clip(payload.get("notes"), 400),
        "matched_id": _clip(payload.get("matched_id"), 120) or None,
        "kb_id": _clip(payload.get("kb_id"), 120) or None,
        "digest": _digest(signature, failure, raw["root_cause"], risk, context, commands),
        "eligible_for_promotion": not blockers,
        "blockers": blockers,
        "observed": 1,
        "created_at": now,
        "updated_at": now,
        "promoted_at": None,
        "promoted_id": None,
        "verified_by": None,
        "rejection_reason": None,
    }


def propose(payload):
    """Creates or refreshes an inert proposal. Returns a small result dict or None."""
    if not _ENABLED:
        return None
    candidate = _build(payload)
    if not candidate:
        return None
    with _lock:
        entries = _load()
        existing = next((item for item in entries if item.get("id") == candidate["id"]), None)
        if existing:
            # Rejected proposals are never revived by a later identical submission.
            if existing.get("status") == "rejected":
                return None
            existing["observed"] = int(existing.get("observed", 0)) + 1
            existing["updated_at"] = candidate["created_at"]
            model = candidate["model"]
            models = [m for m in existing.get("models", []) if m != model]
            existing["models"] = (models + [model])[-_MAX_MODELS:]
            _save(entries)
            return _summary(existing)
        entries.append(candidate)
        _save(entries)
    return _summary(candidate)


def _summary(item):
    return {
        "id": item.get("id"),
        "status": item.get("status"),
        "eligible_for_promotion": bool(item.get("eligible_for_promotion")),
        "blockers": list(item.get("blockers") or []),
    }


def promote(entry_id, verified_by):
    """Attests host verification and creates an inert dynamic-KB candidate.

    Returns (candidate_id, reason). On failure candidate_id is None and reason
    explains why. This never approves the candidate.
    """
    if not _ENABLED or not _clip(verified_by):
        return None, "an operator attestation (verified_by) is required"
    with _lock:
        entries = _load()
        entry = next((item for item in entries if item.get("id") == entry_id), None)
        if not entry:
            return None, "no proposal with that id"
        if entry.get("status") == "rejected":
            return None, "the proposal was rejected"
        if entry.get("status") == "promoted":
            return None, "the proposal was already promoted"
        commands = _clean_commands(entry.get("commands"))
        os_name = (entry.get("context") or {}).get("os") or "linux"
        reasons = _blockers(commands, os_name)
        if reasons:
            entry["eligible_for_promotion"] = False
            entry["blockers"] = reasons
            _save(entries)
            return None, "; ".join(reasons)
        candidate_id = dynamic_kb.propose({
            "signature": entry.get("signature"),
            "failure": entry.get("failure"),
            "root_cause": entry.get("root_cause"),
            "matched_id": entry.get("matched_id"),
            "risk_level": entry.get("risk_level"),
            "context": entry.get("context"),
            "commands": commands,
            "verified": True,
            "case_id": f"teacher:{entry_id}",
        })
        if not candidate_id:
            return None, "the proposal did not pass dynamic-KB validation"
        entry["status"] = "promoted"
        entry["promoted_id"] = candidate_id
        entry["promoted_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        entry["verified_by"] = _clip(verified_by, 120)
        _save(entries)
        return candidate_id, None


def reject(entry_id, reason=""):
    if not _ENABLED:
        return False
    with _lock:
        entries = _load()
        entry = next((item for item in entries if item.get("id") == entry_id), None)
        if not entry or entry.get("status") == "promoted":
            return False
        entry["status"] = "rejected"
        entry["rejection_reason"] = _clip(reason, 240)
        entry["updated_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _save(entries)
    return True


def list_proposals():
    return [{
        "id": item.get("id"),
        "status": item.get("status"),
        "signature": item.get("signature"),
        "failure": item.get("failure"),
        "root_cause": item.get("root_cause"),
        "risk_level": item.get("risk_level"),
        "context": item.get("context"),
        "commands": item.get("commands"),
        "model": item.get("model"),
        "models": item.get("models", []),
        "notes": item.get("notes"),
        "digest": item.get("digest"),
        "eligible_for_promotion": bool(item.get("eligible_for_promotion")),
        "blockers": item.get("blockers", []),
        "observed": item.get("observed", 0),
        "promoted_id": item.get("promoted_id"),
        "verified_by": item.get("verified_by"),
        "rejection_reason": item.get("rejection_reason"),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
    } for item in _load()]


def status():
    entries = _load()
    counts = {name: 0 for name in sorted(_STATUSES)}
    for item in entries:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    return {
        "enabled": _ENABLED,
        "path": _STORE_PATH,
        "total": len(entries),
        "by_status": counts,
        "executable": False,
    }


def reset_for_tests(path=None, enabled=True):
    global _STORE_PATH, _ENABLED
    _STORE_PATH = path or _STORE_PATH
    _ENABLED = enabled
    if os.path.exists(_STORE_PATH):
        os.remove(_STORE_PATH)
