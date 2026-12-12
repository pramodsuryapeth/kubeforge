"""The bundled tests exercise the KubeForge pack unless a test selects another."""
import os

os.environ.setdefault("DEFAULT_PACK", "kubeforge")
