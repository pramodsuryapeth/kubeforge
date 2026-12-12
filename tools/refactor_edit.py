"""One-off helper for the split: exact, asserted text replacements.
usage: python tools/refactor_edit.py file.py <<< JSON list of [old, new] pairs"""
import json, sys

path = sys.argv[1]
pairs = json.load(sys.stdin)
text = open(path, encoding="utf-8").read()
for old, new in pairs:
    n = text.count(old)
    if n != 1:
        sys.exit(f"{path}: expected 1 match, found {n}: {old[:80]!r}")
    text = text.replace(old, new)
open(path, "w", encoding="utf-8").write(text)
print(f"{path}: {len(pairs)} edits")
