"""
Domain packs: everything that makes RepairMind about one kind of software.

The engine (retrieval, reasoning, learning, safety gates, model planner) knows
nothing about any product. A pack is a folder with a ``pack.json`` and its
knowledge base:

    packs/<name>/pack.json        identity, context fields, safety policy, prompt persona
    packs/<name>/kb/...           knowledge entries (*.json) + optional procedures/*.json
    packs/<name>/eval/...         optional golden/challenge sets

Packs are loaded from ``PACKS_DIR`` (default: ./packs next to the package).
``DEFAULT_PACK`` picks the pack used when a request names none; with a single
pack installed that pack is the default. A request selects a pack with its
``pack`` field; the choice is request-scoped (ContextVar), so concurrent
requests for different packs never see each other's knowledge or rules.

See docs/PACKS.md for the full pack.json reference.
"""
import json
import os
import re
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Optional

PACKS_DIR = Path(os.environ.get("PACKS_DIR") or Path(__file__).resolve().parent.parent / "packs")
_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

# Placeholders a pack may use inside its extra probe patterns.
_PLACEHOLDERS = {
    "<path>": r"/[A-Za-z0-9_./-]+",
    "<name>": r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?",
    "<namespace>": r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?",
}


class PackError(ValueError):
    """A pack folder or pack.json is invalid, or a request named an unknown pack."""


def _list(value, field, name):
    if value is None:
        return []
    if not isinstance(value, list) or not all(isinstance(v, str) for v in value):
        raise PackError(f"pack {name}: {field} must be a list of strings")
    return list(value)


def _pattern(text):
    for token, regex in _PLACEHOLDERS.items():
        text = text.replace(token, regex)
    return re.compile(text, re.I)


class Pack:
    """One loaded pack. Knowledge is loaded lazily and cached."""

    def __init__(self, folder: Path):
        self.folder = Path(folder)
        path = self.folder / "pack.json"
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise PackError(f"{path}: {exc}") from exc
        if not isinstance(raw, dict):
            raise PackError(f"{path}: must be an object")
        name = str(raw.get("name") or "")
        if not _NAME_RE.match(name):
            raise PackError(f"{path}: invalid name {name!r}")
        self.raw = raw
        self.name = name
        self.title = str(raw.get("title") or name)
        self.description = str(raw.get("description") or "")
        self.product_name = str(raw.get("product_name") or self.title)
        self.persona = str(raw.get("persona") or self.title)
        self.probe_example = str(raw.get("probe_example") or "systemctl --failed")
        self.kb_dir = self.folder / str(raw.get("kb_dir") or "kb")
        self.eval_dir = self.folder / str(raw.get("eval_dir") or "eval")
        self.platforms = _list(raw.get("platforms") or ["linux", "windows"], "platforms", name)
        # Data files (outcomes, cases, experience, dynamic KB) are per pack:
        # "<prefix><file>". The default prefix keeps packs apart; a pack that
        # takes over an existing deployment can set "" to keep its old files.
        self.store_prefix = str(raw.get("store_prefix", f"pack-{name}-"))

        ctx = raw.get("context") or {}
        self.context_fields = tuple(_list(ctx.get("fields"), "context.fields", name))
        self.learning_fields = tuple(_list(ctx.get("learning_fields", list(self.context_fields)), "context.learning_fields", name))
        self.gap_fields = tuple(_list(ctx.get("gap_fields", list(self.context_fields)), "context.gap_fields", name))
        for field in self.learning_fields + self.gap_fields:
            if field not in self.context_fields:
                raise PackError(f"pack {name}: {field!r} is not one of context.fields")
        self.boundary_field = ctx.get("boundary_field") or None
        if self.boundary_field and self.boundary_field not in self.context_fields:
            raise PackError(f"pack {name}: boundary_field must be one of context.fields")
        self.companions = []
        for rule in ctx.get("boundary_companions") or []:
            self.companions.append({
                "allow": str(rule["allow"]).lower(),
                "text": str(rule.get("when_text") or "").lower(),
                "fields": tuple(rule.get("in_fields") or ()),
                "equals": {str(v).lower() for v in rule.get("or_boundary_equals") or ()},
            })

        s = raw.get("safety") or {}
        self.linux_services = set(_list(s.get("linux_services"), "safety.linux_services", name))
        self.windows_services = {v.lower() for v in _list(s.get("windows_services"), "safety.windows_services", name)}
        patterns = _list(s.get("windows_service_patterns"), "safety.windows_service_patterns", name)
        self.windows_service_re = re.compile("(?:" + "|".join(patterns) + ")", re.I) if patterns else None
        self.linux_packages = set(_list(s.get("linux_packages"), "safety.linux_packages", name))
        self.windows_features = set(_list(s.get("windows_features"), "safety.windows_features", name))
        self.kernel_modules = set(_list(s.get("kernel_modules"), "safety.kernel_modules", name))
        self.sysctls = set(_list(s.get("sysctls"), "safety.sysctls", name))
        self.path_prefixes = tuple(_list(s.get("path_prefixes"), "safety.path_prefixes", name))
        self.image_pull_tools = set(_list(s.get("image_pull_tools"), "safety.image_pull_tools", name))
        self.extra_probes = {
            "linux": [_pattern(p) for p in _list(s.get("extra_probes_linux"), "safety.extra_probes_linux", name)],
            "windows": [_pattern(p) for p in _list(s.get("extra_probes_windows"), "safety.extra_probes_windows", name)],
        }

        self._kb = None
        self.cache = {}  # per-pack derived data (retrieval statistics, ...)

    @property
    def kb(self) -> list:
        if self._kb is None:
            from repairmind.kb_loader import load_knowledge_base
            with use(self):
                self._kb = load_knowledge_base(root=self.kb_dir)
        return self._kb

    @property
    def known_ids(self) -> set:
        if "known_ids" not in self.cache:
            self.cache["known_ids"] = {entry["id"] for entry in self.kb}
        return self.cache["known_ids"]

    def store_path(self, path: str) -> str:
        """Per-pack variant of a data-file path."""
        if not self.store_prefix:
            return path
        folder, base = os.path.split(path)
        return os.path.join(folder, self.store_prefix + base)

    def allowed_with_boundary(self, wanted: dict) -> Optional[set]:
        """Values of the boundary field a request may retrieve, or None when unrestricted."""
        if not self.boundary_field:
            return None
        value = str((wanted or {}).get(self.boundary_field) or "").strip().lower()
        if not value:
            return None
        allowed = {value}
        for rule in self.companions:
            joined = " ".join(str((wanted or {}).get(f) or "").lower() for f in rule["fields"])
            if (rule["text"] and rule["text"] in joined) or value in rule["equals"]:
                allowed.add(rule["allow"])
        return allowed

    def summary(self) -> dict:
        return {
            "name": self.name, "title": self.title, "description": self.description,
            "platforms": self.platforms, "context_fields": list(self.context_fields),
            "knowledge_entries": len(self.kb),
        }


_packs: Optional[dict] = None
_current: ContextVar[Optional[Pack]] = ContextVar("repairmind_pack", default=None)


def load_all(folder=None) -> dict:
    """Loads every pack under PACKS_DIR (cached)."""
    global _packs
    if _packs is not None and folder is None:
        return _packs
    base = Path(folder) if folder else PACKS_DIR
    found = {}
    if base.is_dir():
        for child in sorted(base.iterdir()):
            if (child / "pack.json").is_file():
                pack = Pack(child)
                if pack.name in found:
                    raise PackError(f"duplicate pack name {pack.name!r}")
                found[pack.name] = pack
    if not found:
        raise PackError(f"no packs found in {base} (set PACKS_DIR)")
    if folder is None:
        _packs = found
    return found


def default() -> Pack:
    packs = load_all()
    wanted = os.environ.get("DEFAULT_PACK")
    if wanted:
        if wanted not in packs:
            raise PackError(f"DEFAULT_PACK={wanted!r} is not installed ({', '.join(packs)})")
        return packs[wanted]
    if len(packs) == 1:
        return next(iter(packs.values()))
    raise PackError(f"several packs installed ({', '.join(packs)}): set DEFAULT_PACK")


def get(name: Optional[str]) -> Pack:
    if not name:
        return default()
    packs = load_all()
    if name not in packs:
        raise PackError(f"unknown pack {name!r}; installed: {', '.join(packs)}")
    return packs[name]


def current() -> Pack:
    return _current.get() or default()


@contextmanager
def use(pack):
    """Makes ``pack`` (a Pack or a pack name; None = default) current for the block."""
    pack = pack if isinstance(pack, Pack) else get(pack)
    token = _current.set(pack)
    try:
        yield pack
    finally:
        _current.reset(token)


def active_kb() -> list:
    return current().kb
