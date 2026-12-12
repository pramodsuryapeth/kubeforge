"""
Versioned, validated knowledge-base loader.

KubeForge ships its repair knowledge as JSON under kb/v1. Keeping it outside
Python makes it reviewable and lets a deployment replace/extend knowledge with
a mounted file without editing service code. All entries are validated at
import time so a malformed playbook cannot silently become an auto-fix.
"""
import json
import re
from pathlib import Path

KB_ROOT = Path(__file__).resolve().parent.parent / "kb"
KB_VERSION = "v1"

_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,96}$")
_RISK_LEVELS = {"low", "medium", "high"}
_PLATFORMS = {"linux", "windows"}
_DESTRUCTIVE = [
    re.compile(r"(^|[\s;])(rm|del)\s+(-rf|/s\s+/q)\s+[\"']?/(?:\s|$|[\"'])", re.I),
    re.compile(r"\bmkfs\b", re.I),
    re.compile(r"\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b", re.I),
    re.compile(r"\bdd\s+if=", re.I),
    re.compile(r"\biptables\s+-F\b", re.I),
]


class KBValidationError(ValueError):
    """Raised when a knowledge file does not satisfy the v1 contract."""


def _string_list(value, field, entry_id, source):
    if value is None:
        return []
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        raise KBValidationError(f"{source}: {entry_id}.{field} must be a list or string")
    clean = []
    for item in value:
        if not isinstance(item, str) or not item.strip():
            raise KBValidationError(f"{source}: {entry_id}.{field} contains an empty/non-string value")
        clean.append(item.strip().lower())
    return clean


_PROBE_MUTATION = re.compile(
    r"(sed\s+-i|\btee\b|\brm\s|\bmv\s|\bcp\s|\bchmod\b|\bchown\b|>\s*/(?!dev/null)"
    r"|systemctl\s+(start|stop|restart|enable|disable)|apt(-get)?\s+(install|remove|purge)"
    r"|Set-|Remove-|New-|Stop-|Start-|Restart-|Install-|Uninstall-)",
    re.I,
)
_PLACEHOLDER = re.compile(r"\{\{(file|line|basename|value|stamp)\}\}")


def _validate_procedure(entry, steps, entry_id, source):
    """Validates investigate/verify/target_paths and for_each references.

    Probes must be read-only: they run before any approval. A step may only
    expand over a probe that exists, and placeholders that inject a path need
    a target_paths allow-list the backend checks every found path against.
    """
    probes = entry.get("investigate") or []
    if not isinstance(probes, list) or len(probes) > 4:
        raise KBValidationError(f"{source}: {entry_id}.investigate must be a list of at most 4 probes")
    ids = set()
    clean_probes = []
    for probe in probes:
        if not isinstance(probe, dict) or not probe.get("id") or not probe.get("command"):
            raise KBValidationError(f"{source}: {entry_id}.investigate entries need id and command")
        command = str(probe["command"])
        if _PROBE_MUTATION.search(command):
            raise KBValidationError(f"{source}: {entry_id}.investigate[{probe['id']}] is not read-only")
        ids.add(str(probe["id"]))
        clean_probes.append({
            "id": str(probe["id"]),
            "description": str(probe.get("description") or probe["id"]),
            "command": command,
            "parse": "lines" if probe.get("parse") == "lines" else "file_line",
            "require": bool(probe.get("require")),
            **({"require_group": str(probe["require_group"])} if probe.get("require_group") else {}),
            **({"value_pattern": str(probe["value_pattern"])} if probe.get("value_pattern") else {}),
        })
        if probe.get("value_pattern"):
            try:
                re.compile(str(probe["value_pattern"]))
            except re.error as exc:
                raise KBValidationError(f"{source}: {entry_id}.investigate[{probe['id']}] bad value_pattern: {exc}") from exc
    for step in steps:
        ref = step.get("for_each") or step.get("for_each_file")
        if ref and ref not in ids:
            raise KBValidationError(f"{source}: {entry_id} step {step['action']} expands over unknown probe {ref!r}")
    by_id = {probe["id"]: probe for probe in clean_probes}
    for step in steps:
        ref = step.get("for_each") or step.get("for_each_file")
        uses_value = any("{{value}}" in str(step.get(key) or "") for key in ("command", "rollback"))
        if uses_value and (not ref or not by_id.get(ref, {}).get("value_pattern")):
            raise KBValidationError(
                f"{source}: {entry_id} step {step['action']} injects {{{{value}}}} without a value_pattern on its probe")
    uses_path = any(
        "{{file}}" in str(step.get(key) or "") or "{{basename}}" in str(step.get(key) or "")
        for step in steps for key in ("command", "rollback")
    )
    target_paths = [str(p) for p in (entry.get("target_paths") or [])]
    if uses_path and not target_paths:
        raise KBValidationError(f"{source}: {entry_id} injects {{{{file}}}} without a target_paths allow-list")
    for pattern in target_paths:
        try:
            re.compile(pattern)
        except re.error as exc:
            raise KBValidationError(f"{source}: {entry_id}.target_paths has an invalid regex: {exc}") from exc
    checks = entry.get("verify") or []
    if not isinstance(checks, list) or len(checks) > 4:
        raise KBValidationError(f"{source}: {entry_id}.verify must be a list of at most 4 checks")
    clean_checks = []
    for check in checks:
        if not isinstance(check, dict) or not check.get("command"):
            raise KBValidationError(f"{source}: {entry_id}.verify entries need a command")
        clean_checks.append({
            "description": str(check.get("description") or check["command"])[:300],
            "command": str(check["command"]),
            "expect": str(check.get("expect") or "exit_0"),
        })
    out = {}
    if clean_probes:
        out["investigate"] = clean_probes
    if clean_checks:
        out["verify"] = clean_checks
    if target_paths:
        out["target_paths"] = target_paths
    return out


def validate_entry(entry, source):
    """Validates and normalises one entry, returning a safe copy."""
    if not isinstance(entry, dict):
        raise KBValidationError(f"{source}: entry is not an object")

    entry_id = str(entry.get("id") or "")
    if not _ID_RE.match(entry_id):
        raise KBValidationError(f"{source}: invalid entry id {entry_id!r}")

    title = str(entry.get("title") or "").strip()
    root_cause = str(entry.get("root_cause") or "").strip()
    if not title or not root_cause:
        raise KBValidationError(f"{source}: {entry_id} needs title and root_cause")

    keywords = _string_list(entry.get("keywords") or entry.get("symptoms"), "keywords", entry_id, source)
    if len(keywords) < 1:
        raise KBValidationError(f"{source}: {entry_id} needs at least one keyword/symptom")

    risk = str(entry.get("risk_level") or "medium").lower()
    if risk not in _RISK_LEVELS:
        raise KBValidationError(f"{source}: {entry_id} has invalid risk_level {risk!r}")

    platforms = _string_list(entry.get("os") or entry.get("platforms") or "linux", "os", entry_id, source)
    if not platforms or any(platform not in _PLATFORMS for platform in platforms):
        raise KBValidationError(f"{source}: {entry_id} has invalid os {platforms!r}")

    remediation = entry.get("remediation")
    if not isinstance(remediation, list) or not remediation:
        raise KBValidationError(f"{source}: {entry_id} needs a non-empty remediation list")

    steps = []
    for index, step in enumerate(remediation):
        if not isinstance(step, dict):
            raise KBValidationError(f"{source}: {entry_id}.remediation[{index}] is not an object")
        action = str(step.get("action") or "").strip()
        description = str(step.get("description") or "").strip()
        if not action or not description:
            raise KBValidationError(f"{source}: {entry_id}.remediation[{index}] needs action and description")
        command = step.get("command")
        rollback = step.get("rollback")
        command = None if command is None else str(command)
        rollback = None if rollback is None else str(rollback)
        if command and len(command) > 4000:
            raise KBValidationError(f"{source}: {entry_id}.remediation[{index}].command is too long")
        if rollback and len(rollback) > 4000:
            raise KBValidationError(f"{source}: {entry_id}.remediation[{index}].rollback is too long")
        for candidate in (command, rollback):
            if candidate and any(pattern.search(candidate) for pattern in _DESTRUCTIVE) and risk == "low":
                raise KBValidationError(
                    f"{source}: {entry_id} has a destructive command but risk_level is low"
                )
        item = {
            "action": action,
            "description": description,
            "command": command or None,
            "rollback": rollback or None,
        }
        for key in ("for_each", "for_each_file"):
            if step.get(key):
                item[key] = str(step[key])
        steps.append(item)

    procedure = _validate_procedure(entry, steps, entry_id, source)

    try:
        priority = float(entry.get("priority", 1.0))
    except (TypeError, ValueError):
        raise KBValidationError(f"{source}: {entry_id} has an invalid priority")
    if not 0.5 <= priority <= 1.0:
        raise KBValidationError(f"{source}: {entry_id}.priority must be between 0.5 and 1.0")

    normalised = dict(entry)
    normalised.update(procedure)
    normalised.update({
        "id": entry_id,
        "title": title,
        "keywords": keywords,
        "symptoms": keywords,
        "root_cause": root_cause,
        "remediation": steps,
        "risk_level": risk,
        "priority": priority,
        "os": platforms[0] if len(platforms) == 1 else "linux",
        "os_list": platforms,
        "distro": _string_list(entry.get("distro"), "distro", entry_id, source),
        "cni": _string_list(entry.get("cni"), "cni", entry_id, source),
        "method": _string_list(entry.get("method"), "method", entry_id, source),
        "stage": _string_list(entry.get("stage"), "stage", entry_id, source),
        "software": _string_list(entry.get("software"), "software", entry_id, source),
        "evidence_commands": _string_list(
            entry.get("evidence_commands") or entry.get("evidence"), "evidence_commands", entry_id, source
        ),
    })
    return normalised


def load_knowledge_base(root=None, version=KB_VERSION):
    """Loads and validates every JSON file in kb/<version> in filename order."""
    base = Path(root) if root else KB_ROOT / version
    if not base.is_dir():
        raise KBValidationError(f"knowledge directory is missing: {base}")

    entries = []
    seen = set()
    for path in sorted(base.glob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise KBValidationError(f"{path}: invalid JSON: {exc}") from exc
        if isinstance(payload, dict):
            if str(payload.get("version", "1")) != "1":
                raise KBValidationError(f"{path}: unsupported knowledge schema version")
            records = payload.get("entries")
        else:
            records = payload
        if not isinstance(records, list):
            raise KBValidationError(f"{path}: entries must be a list")
        for record in records:
            entry = validate_entry(record, path.name)
            if entry["id"] in seen:
                raise KBValidationError(f"{path}: duplicate entry id {entry['id']}")
            seen.add(entry["id"])
            entries.append(entry)

    if not entries:
        raise KBValidationError("knowledge base is empty")
    return _apply_procedures(base / "procedures", entries)


def _apply_procedures(folder, entries):
    """Overlays investigate -> targeted fix -> verify procedures by entry id.

    Procedures live apart from generated (extended.json) and hand-edited
    files. An overlay replaces the entry's remediation/investigate/verify/
    target_paths and is validated together with the entry it extends.
    """
    if not folder.is_dir():
        return entries
    index = {entry["id"]: i for i, entry in enumerate(entries)}
    for path in sorted(folder.glob("*.json")):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise KBValidationError(f"{path}: invalid JSON: {exc}") from exc
        records = payload.get("procedures") if isinstance(payload, dict) else payload
        if not isinstance(records, list):
            raise KBValidationError(f"{path}: procedures must be a list")
        for record in records:
            entry_id = str((record or {}).get("id") or "")
            if entry_id not in index:
                raise KBValidationError(f"{path}: procedure for unknown entry {entry_id!r}")
            base = {k: v for k, v in entries[index[entry_id]].items()
                    if k not in {"investigate", "verify", "target_paths"}}
            base.update({k: v for k, v in record.items() if k != "id"})
            entries[index[entry_id]] = validate_entry(base, path.name)
    return entries
