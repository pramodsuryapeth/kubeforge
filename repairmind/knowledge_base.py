"""
Knowledge of the active pack.

The playbooks live in each pack's versioned JSON (packs/<name>/kb) rather than in
Python so they can be reviewed and extended without code changes.
``KNOWLEDGE_BASE`` is resolved on access to the request's pack (the default pack
outside a request), so existing ``from repairmind.knowledge_base import
KNOWLEDGE_BASE`` callers keep working.
"""
from repairmind import packs
from repairmind.kb_loader import KB_VERSION  # noqa: F401  (re-exported)


def __getattr__(name):
    if name == "KNOWLEDGE_BASE":
        return packs.current().kb
    raise AttributeError(name)
