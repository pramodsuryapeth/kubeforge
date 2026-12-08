"""
Approval-gated dynamic repair knowledge.

The curated KB under kb/v1 stays read-only. This module adds a small writable
layer for fixes that were actually verified on a host. A verified fix first
becomes a *candidate*; it is not retrievable and cannot reach the backend's
safety gate until a human approves it. Rejected ideas are never revived by a
later identical observation.

Entries contain signatures, bounded context and exact commands only — no
stdout, credentials or full command output. Every entry passes the same
validator as the curated knowledge base before it becomes executable.
"""
import hashlib
import json
import os
import re
import threading
import time

from app import local_model, runtime_config
from app.kb_loader import KBValidationError, validate_entry

_DESTRUCTIVE = [
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|-fr|/s\s+/q)\b", re.I),
    re.compile(r"\bRemove-Item\b.*\b-Recurse\b", re.I),
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|/s\s+/q)\s+[\"']?/(?:\s|$|[\"'])", re.I),
    re.compile(r"\bmkfs\b", re.I),
    re.compile(r"\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b", re.I),
    re.compile(r"\bdd\s+if=", re.I),
    re.compile(r"\biptables\s+-F\b", re.I),
]

_STORE_PATH = os.environ.get("DYNAMIC_KB_PATH") or os.path.join(
    os.path.dirname(__file__), "..", "data", "dynamic_kb.json"
)
_ENABLED = os.getenv("DYNAMIC_KB_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
_MAX_ENTRIES = int(os.getenv("MAX_DYNAMIC_KB_ENTRIES", "200") or 200)
_MAX_TEXT = 240
_MAX_COMMAND = 240
_MAX_COMMANDS = 4
_STATUSES = {"candidate", "approved", "rejected", "disabled"}


def _cfg(key: str, fallback):
    return runtime_config.value(key, fallback)


def _enabled() -> bool:
    return bool(_cfg("dynamicKbEnabled", _ENABLED))


def _max_entries() -> int:
    try:
        return max(0, int(_cfg("maxDynamicKbEntries", _MAX_ENTRIES)))
    except (TypeError, ValueError):
        return _MAX_ENTRIES


def _store_file() -> str:
    """Per-tenant dynamic-KB store. Shared path when no tenant is active."""
    tenant = runtime_config.tenant_id()
    if not tenant:
        return _STORE_PATH
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", tenant)[:80]
    base = os.path.dirname(os.path.abspath(_STORE_PATH))
    return os.path.join(base, f"tenant-{safe}-{os.path.basename(_STORE_PATH)}")

_lock = threading.Lock()


def _clip(value, limit=_MAX_TEXT):
    return str(value if value is not None else "").strip()[:limit]


def _clean_commands(value):
    if not isinstance(value, (list, tuple)):
        return []
    return [_clip(item, _MAX_COMMAND) for item in value[:_MAX_COMMANDS] if str(item or "").strip()]


def _string_list(value):
    if not isinstance(value, (list, tuple)):
        value = [value] if value else []
    return [_clip(item, 80) for item in value if str(item or "").strip()]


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


def _identity(payload):
    context = _context(payload.get("context"))
    core = "|".join([
        _clip(payload.get("signature")).lower(),
        context["os"], context["distro"], context["cni"],
        context["method"], context["stage"], context["software"],
        "|".join(command.lower() for command in _clean_commands(payload.get("commands"))),
    ])
    return "dyn-" + hashlib.sha1(core.encode("utf-8")).hexdigest()[:16]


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
    return [item for item in raw if isinstance(item, dict) and item.get("status") in _STATUSES][-_max_entries():]


def _save(entries):
    path = _store_file()
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(entries[-_max_entries():], handle, indent=2, ensure_ascii=False)
    os.replace(temporary, path)


def _build_entry(payload):
    """Returns a validated candidate entry, or None when it is not recordable."""
    signature = _clip(payload.get("signature"))
    failure = _clip(payload.get("failure")) or signature
    root_cause = _clip(payload.get("root_cause") or payload.get("rootCause"), 400)
    commands = _clean_commands(payload.get("commands"))
    if not signature or not commands:
        return None

    context = _context(payload.get("context"))
    risk = str(payload.get("risk_level") or "medium").lower()
    if risk not in {"low", "medium", "high"}:
        risk = "medium"
    # A learned destructive command is never marked low/medium. Even after a
    # human approves the KB entry, the backend safety gate will pause it again
    # and show the exact command before execution.
    if any(any(pattern.search(command) for pattern in _DESTRUCTIVE) for command in commands):
        risk = "high"
    keywords = [signature, failure] if failure != signature else [signature]

    raw = {
        "id": _identity(payload),
        "title": f"Verified fix: {failure[:120]}",
        "root_cause": root_cause or "This failure was resolved on a similar host.",
        "keywords": keywords,
        "remediation": [
            {
                "action": "verified_command",
                "description": "Reuse a command that was verified by a successful repair",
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
        entry = validate_entry(raw, "dynamic")
    except KBValidationError:
        return None
    entry.update({
        "status": "candidate",
        "signature": signature,
        "failure": failure,
        "context": context,
        "source_case_id": _clip(payload.get("case_id"), 120) or None,
        "kb_id": _clip(payload.get("kb_id"), 120) or None,
        "verified": bool(payload.get("verified", True)),
        "observed": 1,
        "success": 0,
        "failures": 0,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "approved_at": None,
        "approved_by": None,
        "rejection_reason": None,
        "dynamic_entry": True,
    })
    return entry


def propose(payload):
    """Creates or refreshes a candidate from a verified fix. Returns its id or None."""
    if not _enabled() or not isinstance(payload, dict):
        return None
    candidate = _build_entry(payload)
    if not candidate or not candidate["verified"]:
        return None
    entry_id = candidate["id"]
    with _lock:
        entries = _load()
        existing = next((item for item in entries if item.get("id") == entry_id), None)
        if existing:
            if existing.get("status") != "rejected":
                existing["observed"] = int(existing.get("observed", 0)) + 1
                _save(entries)
            return entry_id
        entries.append(candidate)
        _save(entries)
    return entry_id


def _command_safe_for_apply(command, os_name):
    """S3: re-run allow-list + destructive checks before approval and apply."""
    text = str(command or "").strip()
    if not text:
        return False
    if any(pattern.search(text) for pattern in _DESTRUCTIVE):
        return False
    try:
        return bool(local_model.valid_fix_command(text, "windows" if str(os_name).lower() == "windows" else "linux"))
    except Exception:
        return False


def approve(entry_id, approved_by):
    """Approves one candidate. Returns True only for a validated, verified entry.

    Re-validates KB shape and every command against the reversible allow-list
    and destructive patterns at approval time; backend re-checks at apply time.
    """
    if not _enabled() or not _clip(approved_by):
        return False
    with _lock:
        entries = _load()
        entry = next((item for item in entries if item.get("id") == entry_id), None)
        if not entry or entry.get("status") not in {"candidate", "disabled"} or not entry.get("verified"):
            return False
        try:
            normalised = validate_entry(entry, "dynamic")
        except KBValidationError:
            return False
        os_name = (entry.get("os") or (entry.get("os_list") or ["linux"])[0] or "linux")
        for step in normalised.get("remediation") or []:
            command = step.get("command")
            if command and not _command_safe_for_apply(command, os_name):
                return False
        entry["status"] = "approved"
        entry["approved_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        entry["approved_by"] = _clip(approved_by, 120)
        entry["rejection_reason"] = None
        _save(entries)
    return True


def reject(entry_id, reason=""):
    if not _enabled():
        return False
    with _lock:
        entries = _load()
        entry = next((item for item in entries if item.get("id") == entry_id), None)
        if not entry or entry.get("status") == "approved":
            return False
        entry["status"] = "rejected"
        entry["rejection_reason"] = _clip(reason, 240)
        _save(entries)
    return True


def report_outcome(entry_id, success):
    """Demotes an approved entry that keeps failing after approval."""
    if not _enabled():
        return False
    with _lock:
        entries = _load()
        entry = next((item for item in entries if item.get("id") == entry_id), None)
        if not entry or entry.get("status") != "approved":
            return False
        entry["success"] = int(entry.get("success", 0)) + (1 if success else 0)
        entry["failures"] = int(entry.get("failures", 0)) + (0 if success else 1)
        if entry["failures"] >= 3 and entry["failures"] > entry["success"]:
            entry["status"] = "disabled"
        _save(entries)
    return True


def approved_entries():
    """Entries that are safe for retrieval and for the backend safety gate."""
    entries = []
    for item in _load():
        if item.get("status") != "approved" or not item.get("verified"):
            continue
        try:
            entry = validate_entry(item, "dynamic")
        except KBValidationError:
            continue
        # Re-check at apply time too. Unknown/destructive commands are not retrievable.
        os_name = entry.get("os") or (entry.get("os_list") or ["linux"])[0] or "linux"
        safe_steps = []
        for step in entry.get("remediation") or []:
            command = step.get("command")
            if command and not _command_safe_for_apply(command, os_name):
                safe_steps = []
                break
            if command:
                step = {**step, "dynamic": True}
            safe_steps.append(step)
        if not safe_steps:
            continue
        entry["remediation"] = safe_steps
        entry["dynamic_entry"] = True
        entry["verified_case"] = True
        entries.append(entry)
    return entries


def known_ids():
    return {entry["id"] for entry in approved_entries()}


def list_entries():
    return [{
        "id": item.get("id"),
        "title": item.get("title"),
        "status": item.get("status"),
        "signature": item.get("signature"),
        "failure": item.get("failure"),
        "risk_level": item.get("risk_level"),
        "os": item.get("os"),
        "commands": [step.get("command") for step in (item.get("remediation") or []) if isinstance(step, dict) and step.get("command")],
        "observed": item.get("observed", 0),
        "success": item.get("success", 0),
        "failures": item.get("failures", 0),
        "verified": bool(item.get("verified")),
        "source_case_id": item.get("source_case_id"),
        "approved_by": item.get("approved_by"),
        "rejection_reason": item.get("rejection_reason"),
        "created_at": item.get("created_at"),
        "approved_at": item.get("approved_at"),
    } for item in _load()]


def status():
    entries = _load()
    counts = {name: 0 for name in sorted(_STATUSES)}
    for item in entries:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    return {"enabled": _enabled(), "path": _store_file(), "total": len(entries), "by_status": counts}


def reset_for_tests(path=None, enabled=True):
    global _STORE_PATH, _ENABLED
    _STORE_PATH = path or _STORE_PATH
    _ENABLED = enabled
    if os.path.exists(_STORE_PATH):
        os.remove(_STORE_PATH)
