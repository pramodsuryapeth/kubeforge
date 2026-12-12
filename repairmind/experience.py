"""
Experience memory: what happened every time a fix was tried for an error.

The older stores learn too coarsely for unattended repair:
  - outcomes.json counts successes per knowledge entry, across every error, so
    a playbook that fails for one error is penalised for all of them;
  - cases.json remembers only successes, so a fix that keeps failing for an
    error is suggested again on the next host.

This store keys each record by (normalised error signature, deployment
context, fix). It remembers failures as well as successes, which hosts a fix
was verified on, and whether a human approved it. diagnose.py uses it to:
  - skip fixes that already failed for this exact error ("failed out");
  - trust fixes that were verified repeatedly on different hosts ("proven"),
    so a fix a human approved and verified twice no longer needs approval.

It stores no stdout, credentials or secrets: only the normalised signature,
context, commands and counters. Per-tenant like cases.json.
"""
import hashlib
import json
import os
import re
import threading
import time

from repairmind import packs, runtime_config

_STORE_PATH = os.environ.get("EXPERIENCE_PATH") or os.path.join(
    os.path.dirname(__file__), "..", "data", "experience.json"
)
_ENABLED = os.getenv("EXPERIENCE_ENABLED", "true").strip().lower() in {"1", "true", "yes", "on"}
MAX_RECORDS = int(os.getenv("MAX_EXPERIENCE_RECORDS", "2000") or 2000)
# Successes on distinct hosts, with no failure in the recent window, before a
# fix counts as proven for an error.
PROVEN_MIN_SUCCESSES = int(os.getenv("EXPERIENCE_PROVEN_MIN", "2") or 2)
PROVEN_MIN_HOSTS = int(os.getenv("EXPERIENCE_PROVEN_MIN_HOSTS", "2") or 2)
RECENT_WINDOW = 5
MAX_HOSTS = 20
MAX_COMMANDS = 6
MAX_TEXT = 240
def context_keys() -> tuple:
    """"os" plus the active pack's learning fields (KubeForge: method, cni, software)."""
    return ("os", *packs.current().learning_fields)


def __getattr__(name):  # CONTEXT_KEYS kept for existing callers
    if name == "CONTEXT_KEYS":
        return context_keys()
    raise AttributeError(name)

_lock = threading.Lock()

_NORMALISERS = [
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I), "<uuid>"),
    (re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b"), "<ip>"),
    (re.compile(r"\b[0-9a-f]{12,}\b", re.I), "<hex>"),
    (re.compile(r"\b\d{4}-\d{2}-\d{2}[t ][\d:.]+z?\b", re.I), "<time>"),
    (re.compile(r"\b\d+(?:\.\d+)?(?:ms|s|m|h)\b"), "<dur>"),
    # pod/replica suffixes such as coredns-5d78c9869d-x7k2p (needs a digit)
    (re.compile(r"(?<=-)(?=[a-z]*\d)[a-z0-9]{5,10}\b"), "<id>"),
    (re.compile(r"\b\d+\b"), "<n>"),
]


def _cfg(key, fallback):
    return runtime_config.value(key, fallback)


def enabled() -> bool:
    return bool(_cfg("experienceEnabled", _ENABLED))


def _store_file() -> str:
    path = packs.current().store_path(_STORE_PATH)
    tenant = runtime_config.tenant_id()
    if not tenant:
        return path
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", tenant)[:80]
    base = os.path.dirname(os.path.abspath(path))
    return os.path.join(base, f"tenant-{safe}-{os.path.basename(path)}")


def _clip(value, limit=MAX_TEXT) -> str:
    return str(value if value is not None else "").strip()[:limit]


def normalize_signature(text) -> str:
    """Strips volatile detail (IPs, ids, numbers, timestamps) from an error so
    the same failure on another host or another day maps to the same key."""
    value = " ".join(str(text or "").lower().split())[:600]
    for pattern, replacement in _NORMALISERS:
        value = pattern.sub(replacement, value)
    return value[:MAX_TEXT]


def pick_signature(experience_signature=None, signatures=None, failure_info=None) -> str:
    """The raw text the experience key is derived from, in priority order:
    the backend's explicit key, the first investigator signature, then the
    first line of the failure text."""
    for candidate in (experience_signature, (signatures or [None])[0]):
        text = _clip(candidate, 600)
        if text:
            return text
    lines = str(failure_info or "").strip().splitlines()
    return _clip(lines[0], 600) if lines else ""


def _context(value) -> dict:
    value = value if isinstance(value, dict) else {}
    return {key: _clip(value.get(key), 60).lower() for key in context_keys()}


def _commands(value) -> list:
    if not isinstance(value, (list, tuple)):
        return []
    return [_clip(item) for item in value[:MAX_COMMANDS] if _clip(item)]


def fix_key(kb_id=None, commands=None) -> str:
    """Identifies a fix by its exact commands, or by its playbook when none ran."""
    cleaned = [" ".join(command.split()).lower() for command in _commands(commands)]
    if cleaned:
        return "cmd-" + hashlib.sha1("\n".join(cleaned).encode("utf-8")).hexdigest()[:16]
    return "kb-" + _clip(kb_id, 120) if kb_id else ""


def _record_key(signature: str, context: dict, key: str) -> str:
    core = "|".join([signature, *(context[k] for k in context_keys()), key])
    return hashlib.sha1(core.encode("utf-8")).hexdigest()[:20]


def _load() -> dict:
    path = _store_file()
    if not enabled() or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, TypeError):
        return {}
    return {k: v for k, v in raw.items() if isinstance(v, dict)} if isinstance(raw, dict) else {}


def _save(records: dict) -> None:
    if len(records) > MAX_RECORDS:
        ordered = sorted(records.items(), key=lambda item: item[1].get("last_at", ""))
        records = dict(ordered[-MAX_RECORDS:])
    path = _store_file()
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(records, handle, indent=2, ensure_ascii=False)
    os.replace(temporary, path)


def record(signature, context=None, kb_id=None, commands=None, success=False,
           host=None, human_approved=False) -> str | None:
    """Records one verified attempt. Returns the record key, or None."""
    if not enabled():
        return None
    normalised = normalize_signature(signature)
    key = fix_key(kb_id, commands)
    if not normalised or not key:
        return None
    ctx = _context(context)
    record_key = _record_key(normalised, ctx, key)
    host_id = _clip(host, 64)
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with _lock:
        records = _load()
        item = records.get(record_key) or {
            "signature": normalised,
            "context": ctx,
            "fix_key": key,
            "kb_id": _clip(kb_id, 120) or None,
            "commands": _commands(commands),
            "successes": 0,
            "failures": 0,
            "hosts": [],
            "recent": [],
            "human_approved": False,
            "created_at": now,
        }
        item["successes" if success else "failures"] = int(item.get("successes" if success else "failures", 0)) + 1
        item["recent"] = (list(item.get("recent") or []) + [bool(success)])[-RECENT_WINDOW:]
        if success and host_id and host_id not in item["hosts"]:
            item["hosts"] = (item["hosts"] + [host_id])[-MAX_HOSTS:]
        # Approval is credited only when the approved fix was verified: a
        # human approving a fix that then failed must not make it trusted.
        item["human_approved"] = bool(item.get("human_approved")) or bool(human_approved and success)
        item["last_at"] = now
        records[record_key] = item
        try:
            _save(records)
        except OSError:
            return None
    return record_key


def _verdict(item: dict) -> dict:
    successes = int(item.get("successes", 0))
    failures = int(item.get("failures", 0))
    recent = list(item.get("recent") or [])
    hosts = len(item.get("hosts") or [])
    proven = (
        successes >= PROVEN_MIN_SUCCESSES
        and hosts >= PROVEN_MIN_HOSTS
        and all(recent[-3:])
    )
    failed_out = (failures >= 2 and successes == 0) or recent[-2:] == [False, False]
    return {
        "fix_key": item.get("fix_key"),
        "kb_id": item.get("kb_id"),
        "successes": successes,
        "failures": failures,
        "hosts": hosts,
        "human_approved": bool(item.get("human_approved")),
        "commands": list(item.get("commands") or []),
        "proven": proven and not failed_out,
        "failed_out": failed_out,
    }


def lookup(signature, context=None, kb_id=None, commands=None) -> dict | None:
    """Track record of one fix for one error in one context, or None."""
    if not enabled():
        return None
    normalised = normalize_signature(signature)
    key = fix_key(kb_id, commands)
    if not normalised or not key:
        return None
    item = _load().get(_record_key(normalised, _context(context), key))
    return _verdict(item) if item else None


def history(signature, context=None) -> list:
    """Every fix tried for this error in this context, best first."""
    if not enabled():
        return []
    normalised = normalize_signature(signature)
    if not normalised:
        return []
    ctx = _context(context)
    found = [
        _verdict(item) for item in _load().values()
        if item.get("signature") == normalised and _context(item.get("context")) == ctx
    ]
    return sorted(found, key=lambda v: (v["proven"], v["successes"] - v["failures"]), reverse=True)


def status() -> dict:
    records = _load()
    verdicts = [_verdict(item) for item in records.values()]
    return {
        "enabled": enabled(),
        "path": _store_file(),
        "records": len(records),
        "proven": sum(1 for v in verdicts if v["proven"]),
        "failed_out": sum(1 for v in verdicts if v["failed_out"]),
        "proven_min_successes": PROVEN_MIN_SUCCESSES,
        "proven_min_hosts": PROVEN_MIN_HOSTS,
    }


def reset_for_tests(path=None, enabled_flag=True):
    global _STORE_PATH, _ENABLED
    _STORE_PATH = path or _STORE_PATH
    _ENABLED = bool(enabled_flag)
    with _lock:
        if os.path.exists(_STORE_PATH):
            os.remove(_STORE_PATH)
