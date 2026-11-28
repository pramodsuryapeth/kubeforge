"""
KubeForge repair knowledge.

The playbooks live in versioned JSON under kb/v1 rather than in Python so they
can be reviewed, validated and extended independently. Entries are validated on
import; a malformed or unsafe playbook fails loudly instead of reaching the
safety engine.
"""
from app.kb_loader import KB_VERSION, load_knowledge_base

KNOWLEDGE_BASE = load_knowledge_base()
