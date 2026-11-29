"""
Optional local-model planner for KubeForge AI.

Two modes are supported:

1. Constrained planning (default): the model may only select step indexes from
   retrieved knowledge base entries. diagnose.py reconstructs the exact step so
   a hallucinated command can never reach the safety gate.
2. Dynamic planning (DYNAMIC_APPLY_ENABLED, DYNAMIC_INVESTIGATION_ENABLED): the
   local SLM may write its own evidence-adaptive probe and fix commands. Those
   commands are untrusted: this module validates them (read-only for probes,
   reversible allow-list for fixes), diagnose.py bounds their confidence and
   risk, and the backend Safety Engine gates them again before execution.

No cloud API is used. The HTTP shape matches Ollama's /api/generate endpoint,
so any compatible local server can be used via LOCAL_MODEL_URL. Uses only the
standard library.
"""
import hashlib
import json
import math
import os
import re
import time
import urllib.request

_TRUE = {"1", "true", "yes", "on"}


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).strip().lower() in _TRUE


ENABLED = _flag("LOCAL_MODEL_ENABLED", "true")
URL = os.getenv("LOCAL_MODEL_URL", "http://127.0.0.1:11434").rstrip("/")
MODEL = os.getenv("LOCAL_MODEL", "qwen2.5:3b-instruct")
TIMEOUT = float(os.getenv("LOCAL_MODEL_TIMEOUT", "6") or 6)
MAX_PROMPT = int(os.getenv("LOCAL_MODEL_MAX_PROMPT", "6000") or 6000)
DYNAMIC_INVESTIGATION_ENABLED = _flag("DYNAMIC_INVESTIGATION_ENABLED", "true")
DYNAMIC_APPLY_ENABLED = _flag("DYNAMIC_APPLY_ENABLED", "true")

# A dead local model must not add a timeout to every diagnosis.
_COOLDOWN_SECONDS = 30.0
_down_until = 0.0

# Optional semantic reranking. Disabled by default because a deployment may
# only have the planner model pulled; enable after pulling EMBEDDINGS_MODEL.
EMBEDDINGS_ENABLED = _flag("LOCAL_EMBEDDINGS_ENABLED", "false")
EMBEDDINGS_MODEL = os.getenv("LOCAL_EMBEDDINGS_MODEL", "nomic-embed-text")
EMBEDDINGS_URL = os.getenv("LOCAL_EMBEDDINGS_URL", URL)
_embedding_cache = {}
_embeddings_down_until = 0.0

# Guard rails mirrored in backend/src/services/dynamicAiGuard.js. The backend
# re-validates everything; these checks stop unsafe output at the source.
_SHELL_META = re.compile(r"[;><`|]|\|\||&&|\$\(|[\r\n]")
_SECRET = re.compile(
    r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)"
    r"|((password|passwd|token|api[_-]?key|secret|access[_-]?key)\s*[=:]\s*['\"]?[^\s'\"]{6,})",
    re.I,
)
_SENSITIVE_PATH = re.compile(
    r"credential|secret|password|token|\.env\b|\.aws/|\.kube/config|shadow|id_rsa|private[_-]?key", re.I,
)
_PROBE_MUTATING = [
    re.compile(pattern, re.I) for pattern in [
        r"\b(rm|rmdir|del|remove-item|remove|unlink|kill|killall|pkill|mkfs|dd|chmod|chown|chgrp|mv|cp|tee|truncate|shutdown|reboot|halt|poweroff)\b",
        r"\b(stop|restart|start|set|new|install|uninstall|enable|disable)-",
        r"\b(git\s+(push|reset|clean)|kubectl\s+(delete|apply|patch|edit|rollout|drain|cordon|uncordon|taint|label)|docker\s+(rm|stop|kill|prune))\b",
        r"(-delete|-exec|-ok)\b",
    ]
]
_READ_ONLY_LINUX = [
    re.compile(pattern, re.I) for pattern in [
        r"^(uname|date|id|df|du|uptime|free|whoami)\b",
        r"^(ip|ifconfig|route|ss|netstat|getent|host|dig|nslookup)\b",
        r"^(cat|head|tail|ls|stat|find|grep|wc|sort|uniq)\b",
        r"^(ps|lsof|mount|lsblk|lsmod|fdisk\s+-l)\b",
        r"^systemctl\s+(--failed|is-active|is-enabled|status|list-units|list-daemons|show|cat)\b",
        r"^journalctl\b",
        r"^kubectl\s+(get|describe|logs|explain|api-resources|version|top|config\s+view)\b",
        r"^crictl\s+(ps|images|logs|info|inspect)\b",
        r"^docker\s+(ps|images|info|logs|version|inspect)\b",
        r"^apt-cache\b",
        r"^(dpkg|dpkg-query|rpm)\b",
        r"^(dnf|yum)\s+repolist\b",
        r"^apk\s+info\b",
        r"^timedatectl\b|^chronyc\b|^ntpstat\b",
        r"^sysctl\b(?!\s+-w\b)",
        r"^openssl\s+(x509|version|s_client)\b",
    ]
]
_READ_ONLY_WINDOWS = [
    re.compile(r"^get-[a-z0-9]+", re.I),
    re.compile(r"^test-(netconnection|path|networkconnection|networkpath)\b", re.I),
    re.compile(r"^(whoami|\$PSVersionTable|Get-Date|Get-ExecutionPolicy)\b", re.I),
]
_FIX_ALLOW = [
    re.compile(pattern, re.I) for pattern in [
        r"^systemctl\s+(restart|try-restart|reload|start|enable)\s+[a-z0-9@_.\-]+$",
        r"^(swapoff|swapon)\s+-a$",
        r"^modprobe\s+[a-z0-9_-]+$",
        r"^(apt-get|apt)\s+install\s+-y\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$",
        r"^(dnf|yum)\s+install\s+-y\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$",
        r"^apk\s+add\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$",
        r"^sysctl\s+-w\s+(net\.ipv4\.ip_forward|net\.bridge\.bridge-nf-call-iptables|net\.bridge\.bridge-nf-call-ip6tables|vm\.swappiness)=\d+$",
        r"^mkdir\s+-p\s+/[a-z0-9_/.-]+$",
        r"^touch\s+/[a-z0-9_/.-]+$",
        r"^chmod\s+[0-7]{3,4}\s+/[a-z0-9_/.-]+$",
        r"^chown\s+[a-z0-9_-]+(?::[a-z0-9_-]+)?\s+/[a-z0-9_/.-]+$",
        r"^kubectl\s+(apply|label|annotate|uncordon|taint)\b",
        r"^(crictl|docker)\s+pull\s+[a-z0-9./_-]+(?::[a-z0-9._-]+)?$",
        r"^(curl|wget)\s+\S+\s+(?:-o|--output|-O)\s+/[a-z0-9_/.-]+$",
        r"^Start-Service\s+[A-Za-z0-9_-]+$",
        r"^Restart-Service\s+[A-Za-z0-9_-]+$",
        r"^Set-ExecutionPolicy\s+-Scope\s+Process\b",
        r"^Install-WindowsFeature\b",
        r"^New-Item\s+-ItemType\s+Directory\b",
    ]
]
_FIX_DESTRUCTIVE = [
    re.compile(pattern, re.I) for pattern in [
        r"\b(rm|rmdir|del|remove-item|unlink|mkfs|dd|shutdown|reboot|halt|poweroff|truncate)\b",
        r"\b(kill|killall|pkill)\b",
        r"(-delete|-exec|-ok|-Recurse)\b",
    ]
]


def status() -> dict:
    return {
        "enabled": ENABLED,
        "model": MODEL,
        "url": URL,
        "timeout_seconds": TIMEOUT,
        "embeddings_enabled": EMBEDDINGS_ENABLED,
        "embeddings_model": EMBEDDINGS_MODEL,
        "dynamic_investigation": DYNAMIC_INVESTIGATION_ENABLED,
        "dynamic_apply": DYNAMIC_APPLY_ENABLED,
    }


def _clip(value, limit: int) -> str:
    return str(value if value is not None else "")[:limit]


def _extract_json(text) -> dict | None:
    text = str(text or "").strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        parsed = json.loads(text[start:end + 1])
    except (ValueError, TypeError):
        return None
    return parsed if isinstance(parsed, dict) else None


def _post_generate(prompt: str, num_predict: int = 400) -> dict | None:
    """One bounded Ollama-compatible request. A failure enters a cooldown."""
    global _down_until
    if not ENABLED or time.monotonic() < _down_until:
        return None
    payload = json.dumps({
        "model": MODEL,
        "prompt": prompt[:MAX_PROMPT],
        "format": "json",
        "stream": False,
        "options": {"temperature": 0, "num_predict": num_predict, "num_ctx": 4096},
    }).encode("utf-8")
    request = urllib.request.Request(
        URL + "/api/generate",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            body = json.loads(response.read().decode("utf-8", "replace"))
        parsed = _extract_json(body.get("response"))
        if parsed is None:
            raise ValueError("local model did not return a JSON object")
        _down_until = 0.0
        return parsed
    except Exception:
        # A model outage is optional degradation, never a failed repair.
        _down_until = time.monotonic() + _COOLDOWN_SECONDS
        return None


def build_prompt(context: dict) -> str:
    """Builds a constrained prompt: the model chooses from numbered KB steps."""
    lines = [
        "You are the KubeForge repair planner. Select remediation steps ONLY from the ALLOWED STEPS list.",
        "Never invent commands, paths, package names or actions. You may combine steps from different entries.",
        "Sources with an id starting case- are verified local cases; their commands were proven on a similar host.",
        "If no listed step fits, set manual_review to true and return an empty steps list.",
        'Return JSON only: {"root_cause":"","explanation":"","steps":[{"source_id":"id","step_index":0}],"confidence":0.0,"manual_review":false}',
        "",
        f"OS: {_clip(context.get('os'), 40)}",
        f"Issue key: {_clip(context.get('issue_key'), 200)}",
        f"Failure: {_clip(context.get('failure_info'), 1200)}",
        f"Signatures: {_clip('; '.join(context.get('signatures') or []), 800)}",
    ]
    for item in (context.get("evidence") or [])[:6]:
        lines.append(
            "Evidence: "
            + _clip(item.get("command"), 120)
            + " | stdout=" + _clip(item.get("stdout"), 500)
            + " | stderr=" + _clip(item.get("stderr"), 500)
            + " | exit=" + _clip(item.get("exit_code"), 20)
        )
    lines.append("")
    lines.append("ALLOWED STEPS:")
    for entry in context.get("entries") or []:
        lines.append(
            f"- id={_clip(entry.get('id'), 120)} risk={_clip(entry.get('risk_level'), 20)} "
            f"title={_clip(entry.get('title'), 160)}"
        )
        for index, step in enumerate(entry.get("remediation") or []):
            if index >= 8:
                break
            lines.append(
                f"  [{index}] action={_clip(step.get('action'), 80)} :: "
                f"{_clip(step.get('description'), 220)} :: "
                f"command={_clip(step.get('command'), 240)}"
            )
    return "\n".join(lines)


def plan(context: dict) -> dict | None:
    """Constrained planner: returns a parsed model object, or None."""
    return _post_generate(build_prompt(context))


def _shared_lines(context: dict) -> list:
    lines = [
        f"OS: {_clip(context.get('os'), 40)}",
        f"Issue key: {_clip(context.get('issue_key'), 200)}",
        f"Failure: {_clip(context.get('failure_info'), 1200)}",
        f"Signatures: {_clip('; '.join(context.get('signatures') or []), 800)}",
    ]
    for item in (context.get("evidence") or [])[:6]:
        lines.append(
            "Evidence: "
            + _clip(item.get("command"), 120)
            + " | stdout=" + _clip(item.get("stdout"), 500)
            + " | stderr=" + _clip(item.get("stderr"), 500)
            + " | exit=" + _clip(item.get("exit_code"), 20)
        )
    return lines


def build_probe_prompt(context: dict) -> str:
    lines = [
        "You are the KubeForge investigator. Given the failure and fresh host evidence, "
        "write 1-3 additional READ-ONLY diagnostic commands that would best explain it.",
        "Commands must be single, read-only, non-chained shell/PowerShell commands. "
        "Never mutate state, read credential files or embed secrets. "
        "If you cannot propose a safe probe, return an empty commands list.",
        'Return JSON only: {"commands":["kubectl get pods -A"],"confidence":0.0}',
        "",
        *_shared_lines(context),
    ]
    return "\n".join(lines)


def build_freeform_prompt(context: dict) -> str:
    lines = [
        "You are the KubeForge repair planner. Write an evidence-adaptive remediation plan.",
        "Use the retrieved playbooks as grounding, but adapt the exact command to the live "
        "evidence (port, PID, path, service name, package name).",
        "Write 1-3 single, reversible commands. Never use destructive operations, "
        "command chaining, redirection, secrets or credential files. "
        "Prefer restart/start, package install, sysctl or file creation. "
        "Set manual_review true when no safe command fits.",
        'Return JSON only: {"root_cause":"","explanation":"","steps":['
        '{"action":"","description":"","command":"","rollback":"","risk":"low|medium|high"}],'
        '"confidence":0.0,"manual_review":false}',
        "",
        *_shared_lines(context),
        "",
        "RETRIEVED PLAYBOOKS:",
    ]
    for entry in (context.get("entries") or [])[:4]:
        lines.append(
            f"- id={_clip(entry.get('id'), 120)} risk={_clip(entry.get('risk_level'), 20)} "
            f"title={_clip(entry.get('title'), 160)}"
        )
        for step in (entry.get("remediation") or [])[:4]:
            lines.append(
                "  " + _clip(step.get("description"), 220)
                + " :: command=" + _clip(step.get("command"), 240)
            )
    return "\n".join(lines)


def _read_only_ok(command, os_name: str) -> bool:
    text = str(command or "").strip()
    if not text or len(text) > 240:
        return False
    if _SHELL_META.search(text) or _SECRET.search(text) or _SENSITIVE_PATH.search(text):
        return False
    if any(pattern.search(text) for pattern in _PROBE_MUTATING):
        return False
    patterns = _READ_ONLY_WINDOWS if os_name == "windows" else _READ_ONLY_LINUX
    return any(pattern.match(text) for pattern in patterns)


def _fix_command_ok(command) -> bool:
    text = str(command or "").strip()
    if not text or len(text) > 400:
        return False
    if _SHELL_META.search(text) or _SECRET.search(text) or _SENSITIVE_PATH.search(text):
        return False
    if any(pattern.search(text) for pattern in _FIX_DESTRUCTIVE):
        return False
    return any(pattern.match(text) for pattern in _FIX_ALLOW)


def probe(context: dict) -> dict | None:
    """Dynamic investigation: local-SLM-written, validated read-only probes."""
    if not ENABLED or not DYNAMIC_INVESTIGATION_ENABLED:
        return None
    raw = _post_generate(build_probe_prompt(context), num_predict=240)
    if not raw:
        return None
    commands = []
    for candidate in raw.get("commands") or []:
        if not isinstance(candidate, str) or not _read_only_ok(candidate, context.get("os")):
            continue
        if candidate not in commands:
            commands.append(candidate)
        if len(commands) >= 3:
            break
    return {"commands": commands} if commands else None


def freeform_plan(context: dict) -> dict | None:
    """Dynamic apply: local-SLM-written, validated remediation steps."""
    if not ENABLED or not DYNAMIC_APPLY_ENABLED:
        return None
    raw = _post_generate(build_freeform_prompt(context), num_predict=500)
    if not raw or raw.get("manual_review") is True:
        return None
    steps = raw.get("steps")
    if not isinstance(steps, list) or not steps or len(steps) > 3:
        return None
    cleaned = []
    for item in steps:
        if not isinstance(item, dict) or not _fix_command_ok(item.get("command")):
            return None
        risk = str(item.get("risk") or "medium").strip().lower()
        if risk not in {"low", "medium", "high"}:
            risk = "medium"
        cleaned.append({
            "action": _clip(item.get("action") or "dynamic_remediation", 120),
            "description": _clip(item.get("description") or "Apply the adaptive fix", 500),
            "command": item["command"].strip(),
            "rollback": _clip(item.get("rollback"), 400) or None,
            "risk": risk,
            "dynamic": True,
        })
    try:
        confidence = max(0.0, min(1.0, float(raw.get("confidence"))))
    except (TypeError, ValueError):
        return None
    return {
        "root_cause": _clip(raw.get("root_cause") or "Evidence-adaptive repair", 1000),
        "explanation": _clip(raw.get("explanation") or "Local model wrote a bounded remediation plan", 1500),
        "steps": cleaned,
        "confidence": confidence,
    }


def build_review_prompt(context: dict) -> str:
    lines = [
        "You are the KubeForge high-level reasoning reviewer.",
        "Compare the hypotheses with the evidence and explain the choice briefly.",
        "You may only prefer an existing hypothesis id. Never write commands, paths or package names.",
        "Return JSON only: "
        '{"preferred_hypothesis_id":"","confidence_delta":0.0,"notes":"","evidence_gaps":[""]}',
        "",
        f"OS: {_clip(context.get('os'), 40)}",
        f"Current diagnosis: {_clip(context.get('failure_info'), 800)}",
        f"Explanation: {_clip(context.get('explanation'), 800)}",
    ]
    for item in (context.get("evidence") or [])[:6]:
        lines.append(
            "Evidence: "
            + _clip(item.get("command"), 120)
            + " | stdout=" + _clip(item.get("stdout"), 400)
            + " | stderr=" + _clip(item.get("stderr"), 400)
            + " | exit=" + _clip(item.get("exit_code"), 20)
        )
    lines.append("")
    lines.append("HYPOTHESES:")
    for item in (context.get("hypotheses") or [])[:4]:
        lines.append(
            f"- id={_clip(item.get('id'), 120)} score={_clip(item.get('score'), 20)} "
            f"risk={_clip(item.get('risk_level'), 20)} title={_clip(item.get('title'), 160)}"
        )
        for support in (item.get("support") or [])[:2]:
            lines.append("  support=" + _clip(support, 180))
    return "\n".join(lines)


def review(context: dict) -> dict | None:
    """Optional high-level review. Output is treated as untrusted advice."""
    if not ENABLED:
        return None
    raw = _post_generate(build_review_prompt(context), num_predict=240)
    if not raw:
        return None
    gaps = []
    for item in (raw.get("evidence_gaps") or [])[:3]:
        if isinstance(item, str) and item.strip():
            text = _clip(item.strip(), 300)
            if text not in gaps:
                gaps.append(text)
    return {
        "preferred_hypothesis_id": _clip(raw.get("preferred_hypothesis_id"), 200),
        "confidence_delta": raw.get("confidence_delta", 0.0),
        "notes": _clip(raw.get("notes"), 500),
        "evidence_gaps": gaps,
    }


def _cosine(left, right) -> float:
    if not left or not right or len(left) != len(right):
        return 0.0
    dot = sum(a * b for a, b in zip(left, right))
    left_norm = math.sqrt(sum(a * a for a in left))
    right_norm = math.sqrt(sum(b * b for b in right))
    if not left_norm or not right_norm:
        return 0.0
    return max(-1.0, min(1.0, dot / (left_norm * right_norm)))


def similarity(query: str, documents: list) -> list | None:
    """Optional Ollama /api/embed reranking. Returns None when unavailable."""
    global _embeddings_down_until
    documents = list(documents or [])
    if not EMBEDDINGS_ENABLED or not documents or time.monotonic() < _embeddings_down_until:
        return None

    keys = [hashlib.sha1(text.encode("utf-8")).hexdigest() for text in [query, *documents]]
    missing = []
    for key, text in zip(keys, [query, *documents]):
        if key not in _embedding_cache and key not in missing:
            missing.append((key, text))
    if missing:
        payload = json.dumps({
            "model": EMBEDDINGS_MODEL,
            "input": [text for _, text in missing],
        }).encode("utf-8")
        request = urllib.request.Request(
            EMBEDDINGS_URL + "/api/embed",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
                body = json.loads(response.read().decode("utf-8", "replace"))
            vectors = body.get("embeddings")
            if not isinstance(vectors, list) or len(vectors) != len(missing):
                raise ValueError("local embedding service returned an invalid vector list")
            for (key, _), vector in zip(missing, vectors):
                if isinstance(vector, list) and vector:
                    _embedding_cache[key] = [float(value) for value in vector]
            _embeddings_down_until = 0.0
        except Exception:
            _embeddings_down_until = time.monotonic() + _COOLDOWN_SECONDS
            return None

    query_vector = _embedding_cache.get(keys[0])
    if not query_vector:
        return None
    return [max(0.0, _cosine(query_vector, _embedding_cache.get(key))) for key in keys[1:]]
