"""
Optional local-model planner for KubeForge AI.

The model never writes commands. It only selects step indexes from the
retrieved knowledge base entries; diagnose.py reconstructs the exact step
(action, description, command, rollback) from the knowledge base before the
backend's safety gate sees it. Any failure, timeout or invalid response falls
back to the deterministic retrieval result.

The HTTP shape matches Ollama's /api/generate endpoint, so any compatible
local server can be used via LOCAL_MODEL_URL. Uses only the standard library.
"""
import hashlib
import json
import math
import os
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


def status() -> dict:
    return {
        "enabled": ENABLED,
        "model": MODEL,
        "url": URL,
        "timeout_seconds": TIMEOUT,
        "embeddings_enabled": EMBEDDINGS_ENABLED,
        "embeddings_model": EMBEDDINGS_MODEL,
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
    """Returns a parsed model object, or None when unavailable/disabled."""
    global _down_until
    if not ENABLED or time.monotonic() < _down_until:
        return None

    prompt = build_prompt(context)[:MAX_PROMPT]
    payload = json.dumps({
        "model": MODEL,
        "prompt": prompt,
        "format": "json",
        "stream": False,
        "options": {"temperature": 0, "num_predict": 400, "num_ctx": 4096},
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
