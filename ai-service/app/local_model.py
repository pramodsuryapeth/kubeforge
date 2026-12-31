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
import ipaddress
import json
import socket
import math
import os
import re
import shlex
import time
import urllib.parse
import urllib.request

from app import runtime_config

_TRUE = {"1", "true", "yes", "on"}

# Cloud instance-metadata endpoints that must never be reachable via an
# operator-supplied model URL (SSRF hardening). Local/private model hosts
# (127.0.0.1, private ranges, compose `ollama`, ...) remain supported.
_BLOCKED_MODEL_HOSTS = {"169.254.169.254", "169.254.170.2", "metadata.google.internal", "metadata"}


_LOCAL_SUFFIXES = (".internal", ".local", ".lan", ".localdomain", ".localhost", ".svc", ".home.arpa")
_SERVICE_NAME = re.compile(r"[a-z][a-z0-9_-]{0,62}")


def _private_address(value: str) -> bool:
    """Loopback or private-network address; everything else is the internet."""
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return False
    address = getattr(address, "ipv4_mapped", None) or address
    if address.is_link_local or address.is_unspecified or address.is_multicast or address.is_reserved:
        return False
    return address.is_loopback or address.is_private


def _is_local_host(host: str) -> bool:
    """KubeForge never uses an external LLM: the model must run on our network."""
    try:
        ipaddress.ip_address(host)
        return _private_address(host)
    except ValueError:
        pass
    if host.endswith(_LOCAL_SUFFIXES):
        return True
    if "." not in host:  # compose / Kubernetes service name such as "ollama"
        return _SERVICE_NAME.fullmatch(host) is not None
    # Any other DNS name is accepted only when every address it has is private.
    try:
        found = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except (OSError, UnicodeError):
        return False
    return bool(found) and all(_private_address(value) for value in found)


def _local_model_name(name: str, default: str) -> str:
    """Ollama forwards its "cloud" models to an external service; refuse them."""
    text = str(name or "").strip()
    if not text or re.search(r"[:-]cloud$", text, re.I):
        return default
    return text


def _safe_model_url(raw: str, default: str) -> str:
    """Validate an Ollama-compatible base URL; fall back to `default`.

    Rejects non-HTTP(S) schemes, embedded credentials and cloud metadata
    hosts, and every public address: an external LLM is never allowed.
    Private-network model servers are fine: local embeddings and Ollama
    normally run on the same private network.
    """
    try:
        parsed = urllib.parse.urlparse((raw or "").strip().rstrip("/"))
    except (ValueError, AttributeError):
        return default
    if parsed.scheme not in ("http", "https"):
        return default
    if parsed.username or parsed.password:
        return default
    host = (parsed.hostname or "").lower()
    if not host or host in _BLOCKED_MODEL_HOSTS or not _is_local_host(host):
        return default
    return parsed.geturl().rstrip("/")


def _flag(name: str, default: str) -> bool:
    return os.getenv(name, default).strip().lower() in _TRUE


def _cfg(key: str, fallback):
    """Request-scoped override, falling back to the module/env default."""
    return runtime_config.value(key, fallback)


ENABLED = _flag("LOCAL_MODEL_ENABLED", "true")
_DEFAULT_URL = "http://127.0.0.1:11434"
URL = _safe_model_url(os.getenv("LOCAL_MODEL_URL", _DEFAULT_URL), _DEFAULT_URL)
_DEFAULT_MODEL = "qwen2.5:3b-instruct"
MODEL = _local_model_name(os.getenv("LOCAL_MODEL", _DEFAULT_MODEL), _DEFAULT_MODEL)
TIMEOUT = float(os.getenv("LOCAL_MODEL_TIMEOUT", "6") or 6)
MAX_PROMPT = int(os.getenv("LOCAL_MODEL_MAX_PROMPT", "6000") or 6000)
DYNAMIC_INVESTIGATION_ENABLED = _flag("DYNAMIC_INVESTIGATION_ENABLED", "true")
DYNAMIC_APPLY_ENABLED = _flag("DYNAMIC_APPLY_ENABLED", "true")

# A dead local model must not add a timeout to every diagnosis.
_COOLDOWN_SECONDS = 30.0
_down_until = 0.0
# Per-tenant cooldowns: one tenant's failed model must not suppress another
# tenant's requests. The unscoped `_down_until` above keeps legacy/test and
# single-tenant behaviour. Keyed by `runtime_config.tenant_id()`.
_down_until_by_tenant: dict[str, float] = {}


def _tenant_scope() -> str:
    try:
        return runtime_config.tenant_id() or ""
    except Exception:
        return ""


def _model_down() -> bool:
    now = time.monotonic()
    scope = _tenant_scope()
    if scope:
        return now < _down_until_by_tenant.get(scope, 0.0)
    return now < _down_until


def _set_model_down(until: float) -> None:
    scope = _tenant_scope()
    if scope:
        if len(_down_until_by_tenant) > 10_000:
            _prune_down_map(_down_until_by_tenant)
        _down_until_by_tenant[scope] = until
    else:
        globals()["_down_until"] = until


def _prune_down_map(mapping: dict[str, float]) -> None:
    now = time.monotonic()
    for key in [k for k, v in mapping.items() if v <= now]:
        mapping.pop(key, None)
    if len(mapping) > 10_000:
        mapping.clear()


# Optional semantic reranking. Disabled by default because a deployment may
# only have the planner model pulled; enable after pulling EMBEDDINGS_MODEL.
EMBEDDINGS_ENABLED = _flag("LOCAL_EMBEDDINGS_ENABLED", "false")
EMBEDDINGS_MODEL = _local_model_name(os.getenv("LOCAL_EMBEDDINGS_MODEL", "nomic-embed-text"), "nomic-embed-text")
EMBEDDINGS_URL = _safe_model_url(os.getenv("LOCAL_EMBEDDINGS_URL", URL), URL)
_embedding_cache = {}
_embedding_cache_max = 512
_embeddings_down_until = 0.0
_embeddings_down_until_by_tenant: dict[str, float] = {}


def _embeddings_down() -> bool:
    now = time.monotonic()
    scope = _tenant_scope()
    if scope:
        return now < _embeddings_down_until_by_tenant.get(scope, 0.0)
    return now < _embeddings_down_until


def _set_embeddings_down(until: float) -> None:
    scope = _tenant_scope()
    if scope:
        if len(_embeddings_down_until_by_tenant) > 10_000:
            _prune_down_map(_embeddings_down_until_by_tenant)
        _embeddings_down_until_by_tenant[scope] = until
    else:
        globals()["_embeddings_down_until"] = until

# Guard rails mirrored in backend/src/services/dynamicAiGuard.js. The backend
# re-validates everything. Output is accepted only when the whole command is on
# a strict allow-list with validated arguments and a matching execution context.
_UNSAFE_CHARS = re.compile(r"""[;&|`><$\\\n\r'"]""")
_SECRET = re.compile(
    r"(-----BEGIN [A-Z ]*PRIVATE KEY-----)"
    r"|((password|passwd|token|api[_-]?key|secret|access[_-]?key)\s*[=:]\s*['\"]?[^\s'\"]{6,})",
    re.I,
)
_SENSITIVE_PATH = re.compile(
    r"credential|secret|password|token|\.env\b|\.aws/|\.kube/config|shadow|id_rsa|private[_-]?key"
    r"|admin\.conf|\.key\b|\.pem\b|\.p12\b|\.pfx\b", re.I,
)
_EXPECTED_FIELDS = {
    "plan": {"root_cause", "explanation", "steps", "confidence", "manual_review"},
    "probe": {"commands", "confidence"},
    "freeform": {"root_cause", "explanation", "steps", "confidence", "manual_review"},
    "review": {"preferred_hypothesis_id", "confidence_delta", "notes", "evidence_gaps"},
}
MAX_PROBE_LENGTH = 240
MAX_FIX_LENGTH = 400

_ALLOWED_LINUX_SERVICES = {
    "kubelet", "containerd", "docker", "crio", "rke2-server", "rke2-agent",
    "k3s-server", "k3s-agent", "sshd", "ssh", "nginx", "apache2", "httpd",
    "chronyd", "systemd-timesyncd", "firewalld",
}
_ALLOWED_WINDOWS_SERVICES = {
    "w3svc", "iisadmin", "dns", "netlogon", "w32time", "adws", "rke2-server", "nginx",
}
_ALLOWED_LINUX_PACKAGES = {
    "curl", "wget", "jq", "git", "socat", "conntrack", "ipset", "ebtables",
    "ethtool", "ca-certificates", "apt-transport-https", "gnupg", "python3",
    "containerd.io", "docker-ce", "kubelet", "kubeadm", "kubectl",
}
_ALLOWED_WINDOWS_FEATURES = {
    "ad-domain-services", "dns", "rsat-ad-tools", "iis-webserver",
    "web-server", "web-mgmt-console", "containers", "iis-webserverrole", "iis-managementconsole",
}
# Services that KubeForge itself installs on Windows (see backend/scripts/windows).
_KUBEFORGE_WINDOWS_SERVICE = re.compile(
    r"(?:tomcat-[a-z0-9_.-]{1,32}|postgresql-[a-z0-9_.-]{1,40}|mysql[0-9]{0,3}|com\.docker\.service|was)", re.I,
)


def _allowed_windows_service(name: str) -> bool:
    lower = str(name or "").lower()
    return lower in {s.lower() for s in _ALLOWED_WINDOWS_SERVICES} or bool(_KUBEFORGE_WINDOWS_SERVICE.fullmatch(lower))


def _windows_fix_ok(exe: str, args: list) -> bool:
    """Mirror of backend dynamicAiGuard.windowsFixOk: additive/reversible only."""
    cmd = exe.lower()
    flags = [a.lower() for a in args]
    named = lambda items: items[1:] if items[:1] and items[0].lower() == "-name" else items  # noqa: E731
    if cmd in {"start-service", "restart-service"}:
        rest = named(args)
        return len(rest) == 1 and _allowed_windows_service(rest[0])
    if cmd == "set-service":
        rest = named(args)
        return (
            len(rest) == 3 and _allowed_windows_service(rest[0])
            and rest[1].lower() == "-startuptype" and rest[2].lower() in {"automatic", "manual"}
        )
    if cmd == "install-windowsfeature":
        rest = [a for a in named(args) if a.lower() != "-includemanagementtools"]
        return len(rest) == 1 and all(f.lower() in _ALLOWED_WINDOWS_FEATURES for f in rest[0].split(","))
    if cmd == "enable-windowsoptionalfeature":
        if "-online" not in flags or "-featurename" not in flags:
            return False
        at = flags.index("-featurename")
        if at + 1 >= len(args):
            return False
        extra = [f for i, f in enumerate(flags) if i not in (at, at + 1) and f not in {"-online", "-all", "-norestart"}]
        return not extra and all(f.lower() in _ALLOWED_WINDOWS_FEATURES for f in args[at + 1].split(","))
    return False
_ALLOWED_MODULES = {"br_netfilter", "overlay", "ip_vs", "nf_conntrack"}
_ALLOWED_SYSCTLS = {
    "net.ipv4.ip_forward", "net.bridge.bridge-nf-call-iptables",
    "net.bridge.bridge-nf-call-ip6tables", "vm.swappiness",
}
_ALLOWED_PATH_PREFIXES = (
    "/etc/kubernetes/", "/etc/cni/", "/var/lib/kubelet/", "/opt/kubeforge/", "/tmp/kubeforge/",
)

_PATH = r"/[A-Za-z0-9_./-]+"
_K8S_NAME = r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?"
_NAMESPACE = r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
_READ_ONLY_LINUX = [
    re.compile(pattern, re.I) for pattern in [
        r"(uname|date|id|uptime|whoami)(?:\s+-[a-z]+)?",
        r"(?:df|free)\s+-h",
        r"ip\s+(?:addr|route|link)",
        r"ss\s+-ltnp",
        r"netstat\s+-tulpen",
        rf"(?:cat|stat)\s+{_PATH}",
        rf"head\s+-n\s+\d{{1,3}}\s+{_PATH}",
        rf"tail\s+-n\s+\d{{1,3}}\s+{_PATH}",
        rf"ls\s+-la(?:\s+{_PATH})?",
        r"ps\s+aux",
        r"lsof\s+-i\s+:\d{1,5}",
        r"mount|lsblk|fdisk\s+-l",
        r"systemctl\s+--failed",
        r"systemctl\s+(?:status|is-active|is-enabled)\s+[a-z0-9@_.-]+",
        r"journalctl\s+-u\s+[a-z0-9@_.-]+(?:\s+-n\s+\d{1,3})?",
        r"kubectl\s+get\s+(?:pods|nodes|services|events)(?:\s+-A|\s+-n\s+" + _NAMESPACE + r")?(?:\s+-o\s+(?:wide|json|yaml))?",
        rf"kubectl\s+describe\s+(?:pod|node|service)\s+{_K8S_NAME}(?:\s+-n\s+{_NAMESPACE})?",
        rf"kubectl\s+logs\s+{_K8S_NAME}(?:\s+-n\s+{_NAMESPACE})?(?:\s+--tail=\d{{1,4}})?",
        r"(?:crictl|docker)\s+(?:ps|images|info)",
        r"dpkg\s+-l(?:\s+[a-z0-9+._-]+)?",
        r"rpm\s+-q\s+[a-z0-9+._-]+",
        r"apt-cache\s+policy\s+[a-z0-9+._-]+",
        r"timedatectl|chronyc\s+tracking|sysctl\s+[a-z0-9._-]+",
        rf"openssl\s+x509\s+-in\s+{_PATH}\s+-noout\s+-(?:dates|subject|issuer)",
    ]
]
_READ_ONLY_WINDOWS = [
    re.compile(r"Get-(?:NetTCPConnection|Process|Service|ComputerInfo|Date|ExecutionPolicy)(?:\s+-[A-Za-z]+\s+[A-Za-z0-9_.:-]+)*", re.I),
    re.compile(r"Test-(?:NetConnection|Path|NetworkConnection|NetworkPath)(?:\s+-[A-Za-z]+\s+[A-Za-z0-9_.:\\/-]+)*", re.I),
    re.compile(r"whoami|\$PSVersionTable", re.I),
]


def _has_only_fields(raw, kind: str) -> bool:
    expected = _EXPECTED_FIELDS.get(kind)
    return bool(expected) and set(raw.keys()).issubset(expected)


def _allowed_path(path: str) -> bool:
    text = str(path or "")
    return (
        len(text) <= 200
        and ".." not in text
        and re.fullmatch(_PATH, text) is not None
        and any(text.startswith(prefix) for prefix in _ALLOWED_PATH_PREFIXES)
    )


def status() -> dict:
    return {
        "enabled": _cfg("localModelEnabled", ENABLED),
        "model": _local_model_name(_cfg("localModel", MODEL), MODEL),
        "url": URL,
        "timeout_seconds": TIMEOUT,
        "embeddings_enabled": _cfg("localEmbeddingsEnabled", EMBEDDINGS_ENABLED),
        "embeddings_model": EMBEDDINGS_MODEL,
        "dynamic_investigation": _cfg("dynamicInvestigationEnabled", DYNAMIC_INVESTIGATION_ENABLED),
        "dynamic_apply": _cfg("dynamicApplyEnabled", DYNAMIC_APPLY_ENABLED),
    }


def model_enabled() -> bool:
    """Request-scoped local-model toggle (falls back to env/global)."""
    return bool(_cfg("localModelEnabled", ENABLED))


def dynamic_investigation_enabled() -> bool:
    return bool(_cfg("dynamicInvestigationEnabled", DYNAMIC_INVESTIGATION_ENABLED))


def dynamic_apply_enabled() -> bool:
    return bool(_cfg("dynamicApplyEnabled", DYNAMIC_APPLY_ENABLED))


def embeddings_enabled() -> bool:
    return bool(_cfg("localEmbeddingsEnabled", EMBEDDINGS_ENABLED))


def _tail(value, limit: int) -> str:
    """Keeps the END of command output: journalctl, kubectl logs and install
    scripts print the newest lines, where the actual error is, last."""
    text = str(value if value is not None else "")
    return text if len(text) <= limit else "..." + text[-(limit - 3):]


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
    if not _cfg("localModelEnabled", ENABLED) or _model_down():
        return None
    payload = json.dumps({
        "model": _local_model_name(_cfg("localModel", MODEL), MODEL),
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
        _set_model_down(0.0)
        return parsed
    except Exception:
        # A model outage is optional degradation, never a failed repair.
        _set_model_down(time.monotonic() + _COOLDOWN_SECONDS)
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
    failed = [str(item) for item in (context.get("failed_fixes") or []) if item][:8]
    if failed:
        lines.append(
            "ALREADY FAILED for this error (do not propose these again): "
            + _clip(" || ".join(failed), 800)
        )
    for item in (context.get("evidence") or [])[:6]:
        lines.append(
            "Evidence: "
            + _clip(item.get("command"), 120)
            + " | stdout=" + _tail(item.get("stdout"), 500)
            + " | stderr=" + _tail(item.get("stderr"), 500)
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
    raw = _post_generate(build_prompt(context))
    if not raw or not _has_only_fields(raw, "plan"):
        return None
    steps = raw.get("steps")
    if steps is not None and (
        not isinstance(steps, list)
        or any(
            not isinstance(item, dict) or not set(item.keys()).issubset({"source_id", "step_index"})
            for item in steps
        )
    ):
        return None
    return raw


def _shared_lines(context: dict) -> list:
    lines = [
        f"OS: {_clip(context.get('os'), 40)}",
        f"Issue key: {_clip(context.get('issue_key'), 200)}",
        f"Failure: {_clip(context.get('failure_info'), 1200)}",
        f"Signatures: {_clip('; '.join(context.get('signatures') or []), 800)}",
    ]
    failed = [str(item) for item in (context.get("failed_fixes") or []) if item][:8]
    if failed:
        lines.append(
            "ALREADY FAILED for this error (do not propose these again): "
            + _clip(" || ".join(failed), 800)
        )
    for item in (context.get("evidence") or [])[:6]:
        lines.append(
            "Evidence: "
            + _clip(item.get("command"), 120)
            + " | stdout=" + _tail(item.get("stdout"), 500)
            + " | stderr=" + _tail(item.get("stderr"), 500)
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


def _common_command_checks(text: str, limit: int) -> bool:
    return bool(
        text
        and len(text) <= limit
        and not _UNSAFE_CHARS.search(text)
        and not _SECRET.search(text)
        and not _SENSITIVE_PATH.search(text)
        and not re.search(r"\.\./|~/", text)
    )


def valid_probe_command(command, os_name: str = "linux") -> bool:
    """A probe must fully match a read-only shape with validated arguments."""
    text = str(command or "").strip()
    if not _common_command_checks(text, MAX_PROBE_LENGTH):
        return False
    patterns = _READ_ONLY_WINDOWS if str(os_name).lower() == "windows" else _READ_ONLY_LINUX
    if not any(pattern.fullmatch(text) for pattern in patterns):
        return False
    if str(os_name).lower() != "windows":
        for path in re.findall(_PATH, text):
            if not _allowed_path(path):
                return False
    return True


def valid_fix_command(command, os_name: str = "linux") -> bool:
    """A fix must fully match a reversible shape on the allow-list.

    Argument values are checked against bounded sets, not just searched for
    blocked words. Anything unknown waits for a human.
    """
    text = str(command or "").strip()
    if not _common_command_checks(text, MAX_FIX_LENGTH):
        return False
    parts = text.split()
    exe, args = parts[0], parts[1:]
    windows = str(os_name).lower() == "windows"

    if windows:
        return _windows_fix_ok(exe, args)

    if exe == "systemctl":
        return (
            len(args) == 2 and args[0] in {"restart", "try-restart", "reload", "start", "enable"}
            and args[1] in _ALLOWED_LINUX_SERVICES
        )
    if exe in {"swapoff", "swapon"}:
        return args == ["-a"]
    if exe == "modprobe":
        return len(args) == 1 and args[0] in _ALLOWED_MODULES
    if exe in {"apt-get", "apt", "dnf", "yum"}:
        return (
            len(args) >= 3 and args[0] == "install" and args[1] == "-y"
            and all(package in _ALLOWED_LINUX_PACKAGES for package in args[2:])
        )
    if exe == "apk":
        return (
            len(args) >= 2 and args[0] == "add"
            and all(package in _ALLOWED_LINUX_PACKAGES for package in args[1:])
        )
    if exe == "sysctl":
        if len(args) != 2 or args[0] != "-w" or "=" not in args[1]:
            return False
        key, value = args[1].split("=", 1)
        return key in _ALLOWED_SYSCTLS and value.isdigit() and len(value) <= 8
    if exe in {"mkdir", "touch", "chmod"}:
        if exe == "mkdir":
            return len(args) == 2 and args[0] == "-p" and _allowed_path(args[1])
        if exe == "touch":
            return len(args) == 1 and _allowed_path(args[0])
        return (
            len(args) == 2 and re.fullmatch(r"[0-7]{3,4}", args[0]) is not None
            and _allowed_path(args[1])
        )
    if exe in {"crictl", "docker"}:
        return (
            len(args) == 2 and args[0] == "pull"
            and re.fullmatch(r"[a-z0-9./_-]+(?::[a-z0-9._-]+)?", args[1]) is not None
        )
    return False


# Existing names kept as thin aliases for callers and regression tests. With no
# explicit OS they accept a command that is safe in either context; production
# callers always pass the real host OS so context restrictions still apply.
def _read_only_ok(command, os_name: str = None) -> bool:
    if os_name:
        return valid_probe_command(command, os_name)
    return valid_probe_command(command, "linux") or valid_probe_command(command, "windows")


def _fix_command_ok(command, os_name: str = None) -> bool:
    if os_name:
        return valid_fix_command(command, os_name)
    return valid_fix_command(command, "linux") or valid_fix_command(command, "windows")


def probe(context: dict) -> dict | None:
    """Dynamic investigation: local-SLM-written, validated read-only probes."""
    if not _cfg("localModelEnabled", ENABLED) or not _cfg("dynamicInvestigationEnabled", DYNAMIC_INVESTIGATION_ENABLED):
        return None
    raw = _post_generate(build_probe_prompt(context), num_predict=240)
    if not raw or not _has_only_fields(raw, "probe"):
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
    if not _cfg("localModelEnabled", ENABLED) or not _cfg("dynamicApplyEnabled", DYNAMIC_APPLY_ENABLED):
        return None
    raw = _post_generate(build_freeform_prompt(context), num_predict=500)
    if not raw or not _has_only_fields(raw, "freeform") or raw.get("manual_review") is True:
        return None
    steps = raw.get("steps")
    if not isinstance(steps, list) or not steps or len(steps) > 3:
        return None
    cleaned = []
    for item in steps:
        if (
            not isinstance(item, dict)
            or not set(item.keys()).issubset({"action", "description", "command", "rollback", "risk"})
            or not _fix_command_ok(item.get("command"), context.get("os"))
        ):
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
        confidence = float(raw.get("confidence"))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(confidence):
        return None
    confidence = max(0.0, min(1.0, confidence))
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
    if not _cfg("localModelEnabled", ENABLED):
        return None
    raw = _post_generate(build_review_prompt(context), num_predict=240)
    if not raw or not _has_only_fields(raw, "review"):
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
    documents = list(documents or [])
    if not _cfg("localEmbeddingsEnabled", EMBEDDINGS_ENABLED) or not documents or _embeddings_down():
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
                    # Bounded cache: content-keyed, safe across tenants; evict
                    # oldest entries when the cap is reached.
                    if len(_embedding_cache) >= _embedding_cache_max:
                        for stale in list(_embedding_cache.keys())[: _embedding_cache_max // 4]:
                            _embedding_cache.pop(stale, None)
                    _embedding_cache[key] = [float(value) for value in vector]
            _set_embeddings_down(0.0)
        except Exception:
            _set_embeddings_down(time.monotonic() + _COOLDOWN_SECONDS)
            return None

    query_vector = _embedding_cache.get(keys[0])
    if not query_vector:
        return None
    return [max(0.0, _cosine(query_vector, _embedding_cache.get(key))) for key in keys[1:]]
