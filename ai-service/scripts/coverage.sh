#!/usr/bin/env bash
# Runs the AI service unit tests with coverage and enforces a floor.
# Usage: bash scripts/coverage.sh [minimum-percent]
set -euo pipefail
cd "$(dirname "$0")/.."

PYTHON="${PYTHON:-python3}"
MINIMUM="${1:-85}"

"$PYTHON" -m coverage run --source=app,eval -m unittest discover -s tests -t .
"$PYTHON" -m coverage report -m --fail-under="$MINIMUM"
