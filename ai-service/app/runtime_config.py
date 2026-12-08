"""Request-scoped AI runtime configuration.

The backend resolves platform + tenant AI settings and forwards only the
non-secret keys with each request (`config` plus `tenant_id`). This module makes
that configuration request-scoped using a :class:`contextvars.ContextVar`, so
two concurrent requests from different tenants can never observe each other's
settings.

When no request config is active (self-hosted / single-tenant, health checks,
scripts and tests) every accessor falls back to the legacy environment
variables. That keeps the previous behaviour fully backward compatible.

Infrastructure and secret values (model URL, timeouts, admin token, database
credentials) are deliberately *not* part of the forwarded schema and are never
accepted from a request body.
"""
from contextvars import ContextVar
import os
from typing import Any, Dict, Optional

_TRUE = {"1", "true", "yes", "on"}

# Non-secret keys the backend may forward. Anything else is ignored.
_ALLOWED_BOOL_KEYS = {
    "enabled",
    "dynamicInvestigationEnabled",
    "dynamicApplyEnabled",
    "dynamicKbEnabled",
    "highLevelReasoningEnabled",
    "highLevelModelReviewEnabled",
    "localModelEnabled",
    "localEmbeddingsEnabled",
    "casesEnabled",
    "allowDynamicProbes",
    "allowModelReviewLowerConfidenceOnly",
}
_ALLOWED_STR_KEYS = {"localModel"}
_ALLOWED_NUM_KEYS = {"maxCases", "maxDynamicKbEntries"}

# A key whose upper-case form contains any of these fragments is never accepted
# from a request, even if it also matches an allowed key.
_SECRET_FRAGMENTS = (
    "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "MONGODB", "JWT",
    "URL", "KUBESPRAY", "RKE2", "PRIVATE",
)

_NUM_MIN = 0
_NUM_MAX = 100000
_MAX_TENANT_ID_LEN = 120
_MAX_CONFIG_KEYS = 32


def _flag(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return default
    return str(raw).strip().lower() in _TRUE


def _int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw == "":
        return default
    try:
        return int(raw)
    except (TypeError, ValueError):
        return default


class RequestConfig:
    """Immutable snapshot of the AI settings for a single request."""

    __slots__ = ("values", "tenant_id", "source")

    def __init__(self, values: Dict[str, Any], tenant_id: Optional[str] = None):
        self.values = values
        self.tenant_id = tenant_id
        self.source = "request" if values else "env"

    def get(self, key: str, default: Any = None) -> Any:
        return self.values.get(key, default)


_current: ContextVar[Optional[RequestConfig]] = ContextVar(
    "kubeforge_ai_request_config", default=None
)


def env_defaults() -> Dict[str, Any]:
    """Legacy environment-backed defaults (used when nothing is forwarded)."""
    return {
        "enabled": True,
        "dynamicInvestigationEnabled": _flag("DYNAMIC_INVESTIGATION_ENABLED", True),
        "dynamicApplyEnabled": _flag("DYNAMIC_APPLY_ENABLED", True),
        "dynamicKbEnabled": _flag("DYNAMIC_KB_ENABLED", True),
        "highLevelReasoningEnabled": _flag("HIGH_LEVEL_REASONING_ENABLED", True),
        "highLevelModelReviewEnabled": _flag("HIGH_LEVEL_MODEL_REVIEW_ENABLED", False),
        "localModelEnabled": _flag("LOCAL_MODEL_ENABLED", True),
        "localModel": os.getenv("LOCAL_MODEL", "qwen2.5:3b-instruct"),
        "localEmbeddingsEnabled": _flag("LOCAL_EMBEDDINGS_ENABLED", False),
        "casesEnabled": _flag("CASES_ENABLED", True),
        "maxCases": _int("MAX_CASES", 250),
        "maxDynamicKbEntries": _int("MAX_DYNAMIC_KB_ENTRIES", 200),
        "allowDynamicProbes": True,
        "allowModelReviewLowerConfidenceOnly": True,
    }


def sanitize(payload: Any) -> Dict[str, Any]:
    """Validate and clamp forwarded overrides.

    Explicit ``false``/``0`` are preserved; invalid values are dropped so the
    environment/legacy fallback applies. Secret-looking keys are rejected.
    """
    out: Dict[str, Any] = {}
    if not isinstance(payload, dict):
        return out
    for key, value in payload.items():
        if len(out) >= _MAX_CONFIG_KEYS:
            break
        if not isinstance(key, str):
            continue
        upper = key.upper()
        if any(fragment in upper for fragment in _SECRET_FRAGMENTS):
            continue
        if key in _ALLOWED_BOOL_KEYS:
            if isinstance(value, bool):
                out[key] = value
            elif value == "true":
                out[key] = True
            elif value == "false":
                out[key] = False
        elif key in _ALLOWED_STR_KEYS:
            if isinstance(value, str) and value.strip():
                out[key] = value.strip()[:120]
        elif key in _ALLOWED_NUM_KEYS:
            try:
                number = int(value)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                continue
            out[key] = max(_NUM_MIN, min(_NUM_MAX, number))
    return out


def build(payload: Any, tenant_id: Optional[str] = None) -> RequestConfig:
    """Builds a request config. Empty overrides mean "use env defaults"."""
    sanitized = sanitize(payload)
    tid = str(tenant_id).strip()[:_MAX_TENANT_ID_LEN] if tenant_id else None
    return RequestConfig(sanitized, tid or None)


def activate(config: RequestConfig):
    """Installs ``config`` as the current context; returns a reset token."""
    return _current.set(config)


def reset(token) -> None:
    """Restores the previous context. Safe to call in a ``finally`` block."""
    try:
        _current.reset(token)
    except (ValueError, RuntimeError):
        # Token already reset (e.g. nested activation); nothing left to do.
        pass


def current() -> Optional[RequestConfig]:
    return _current.get()


def value(key: str, fallback: Any) -> Any:
    """Request override for ``key`` if present, else the legacy fallback."""
    config = _current.get()
    if config is not None and key in config.values:
        return config.values[key]
    return fallback


def tenant_id() -> Optional[str]:
    config = _current.get()
    return config.tenant_id if config is not None else None


def public_status() -> Dict[str, Any]:
    """Non-secret effective config for health/debugging."""
    config = _current.get()
    values = dict(env_defaults())
    if config is not None:
        values.update(config.values)
    return {
        "source": config.source if config is not None else "env",
        "tenant_scoped": bool(config and config.tenant_id),
        "config": values,
    }
