"""CLI wrapper for the golden-set evaluator (kept for existing scripts)."""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from eval.evaluate_golden_set import main  # noqa: E402  (path setup above is required)


if __name__ == "__main__":
    sys.exit(main())
