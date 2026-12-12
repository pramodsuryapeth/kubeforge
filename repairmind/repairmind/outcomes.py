"""
Tracks whether each knowledge base entry's suggested fix actually worked.

This is the honest, buildable version of "the AI improves over time":
real verified outcomes feed back into retrieval ranking. A fix that worked
before ranks slightly higher; a fix that repeatedly failed ranks lower. It is
a tiebreaker informed by experience, never a replacement for evidence.

Persisted as a small local JSON file so the service stays self-contained.
OUTCOMES_PATH lets a container keep it on a mounted volume. Each pack has its
own file (see Pack.store_path).
"""
import json
import os
import threading

from repairmind import packs

_STORE_PATH = os.environ.get("OUTCOMES_PATH") or os.path.join(os.path.dirname(__file__), "outcomes.json")
_lock = threading.Lock()


def _path() -> str:
    return packs.current().store_path(_STORE_PATH)


def _load() -> dict:
    path = _path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (json.JSONDecodeError, OSError, TypeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    clean = {}
    for kb_id, counts in raw.items():
        if not isinstance(counts, dict):
            continue
        try:
            successes = max(0, int(counts.get("successes", 0)))
            failures = max(0, int(counts.get("failures", 0)))
        except (TypeError, ValueError):
            continue
        clean[str(kb_id)] = {"successes": successes, "failures": failures}
    return clean


def _save(data: dict) -> None:
    path = _path()
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp_path, path)  # atomic on POSIX — avoids a torn write


def record_outcome(kb_id: str, success: bool) -> None:
    """Call once per fix, after verification shows whether it resolved the issue."""
    if not kb_id:
        return
    with _lock:
        data = _load()
        entry = data.get(str(kb_id), {"successes": 0, "failures": 0})
        if success:
            entry["successes"] += 1
        else:
            entry["failures"] += 1
        data[str(kb_id)] = entry
        _save(data)


def success_rate(kb_id: str) -> float:
    """Laplace-smoothed success rate. Untested entries start neutral at 0.5 so
    one early result cannot dominate ranking."""
    if not kb_id:
        return 0.5
    entry = _load().get(str(kb_id))
    if not entry:
        return 0.5
    s, f = entry["successes"], entry["failures"]
    return (s + 1) / (s + f + 2)


def score_adjustment(kb_id: str) -> float:
    """Bounded multiplier applied to retrieval scores: 0.65 - 1.35."""
    return 0.65 + (0.7 * success_rate(kb_id))


def all_stats() -> dict:
    """Every entry's raw counts + computed rate, for the /stats endpoint."""
    return {
        kb_id: {**counts, "success_rate": round(success_rate(kb_id), 3)}
        for kb_id, counts in _load().items()
    }


def reset_for_tests(path=None) -> None:
    """Test-only helper: use an isolated store so evaluation stays repeatable."""
    global _STORE_PATH
    _STORE_PATH = path or _STORE_PATH
    with _lock:
        if os.path.exists(_path()):
            os.remove(_path())
