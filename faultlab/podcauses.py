#!/usr/bin/env python3
"""
Scores the pod reader on Kaggle "K8s-EvidenceBench" (Trinh Thi Hai Yen, CC BY 4.0): real failures from test clusters.

  <ai venv>/bin/python podcauses.py DATA_DIR [--app payment-api|inventory-api] [-v]

payment-api was used to write the reader; inventory-api is the hidden half: never look at its failures to change rules.
"""
import csv, glob, json, os, sys
from collections import Counter, defaultdict
from pathlib import Path
for k in ("OUTCOMES_PATH", "CASES_PATH", "EXPERIENCE_PATH", "DYNAMIC_KB_PATH"):
    os.environ[k] = "/nonexistent/none.json"
os.environ.update(CASES_ENABLED="false", DYNAMIC_KB_ENABLED="false", LOCAL_MODEL_ENABLED="false")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ai-service"))
from app.diagnose import diagnose
EXACT = {
    "bug-crash": {"pod-app-crash"}, "bug-memory-leak": {"pod-memory-leak"}, "cm-missing-key": {"pod-configmap-key-missing"}, "cm-wrong-name": {"pod-configmap-missing"},
    "dep-database": {"pod-dependency-down"}, "dep-http": {"pod-dependency-down"}, "heal-dependency": {"pod-recovered"}, "image-missing-tag": {"pod-image-tag-missing"},
    "image-wrong-name": {"pod-image-name-wrong"}, "mem-lowered-limit": {"pod-memory-limit-lowered"}, "probe-liveness-delay": {"pod-liveness-probe-kills"},
    "probe-readiness-path": {"pod-readiness-path-wrong"}, "probe-startup-threshold": {"pod-startup-probe-too-short"}, "secret-wrong-name": {"pod-secret-missing"}}
# True but less exact answers: right direction, a person must still find the detail.
NEAR = {"bug-memory-leak": {"pod-out-of-memory"}, "mem-lowered-limit": {"pod-out-of-memory"},
        **{k: {"pod-image-not-found", "cluster-image-pull-backoff"} for k in ("image-missing-tag", "image-wrong-name")}}
VIEWS = {"all 8 outputs": "12345678", "only pod, logs, endpoints": "1238"}   # q4 yaml, q5 metrics, q6 config, q7 rollout differences


def main():
    root = Path(glob.glob(f"{sys.argv[1]}/kaggle/yentrinhthihai*")[0])
    only = sys.argv[sys.argv.index("--app") + 1] if "--app" in sys.argv else None
    rows = [r for r in csv.DictReader(open(root / "incidents.csv")) if only in (None, r["app"])]
    for view, use in VIEWS.items():
        total, per, wrong = defaultdict(Counter), defaultdict(Counter), []
        for r in rows:
            folder = root / "incidents" / r["incident_id"]
            evidence = [{"command": "kubectl", "stdout": (folder / "tools" / f"q{q}.txt").read_text(), "stderr": "", "exit_code": 0} for q in use]
            out = diagnose(json.loads((folder / "alert.json").read_text())["text"], evidence, os="linux", context={"stage": "validation"})
            got, s = out.get("matched_id"), r["scenario"]
            kind = "exact" if got in EXACT[s] else "near" if got in NEAR.get(s, ()) else "none" if out.get("abstained") or not got else "wrong"
            assert out["risk_level"] == "high" and not any(x.get("command") for x in out["remediation_plan"]) or not str(got).startswith("pod-")
            total[r["app"]][kind] += 1; per[s][kind, got] += 1
            if kind != "exact": wrong.append((r["incident_id"], got))
        for app, c in sorted(total.items()):
            n = sum(c.values()); print(f"{view:26} {app:14} {n:3} failures | exact {c['exact']:3} ({c['exact']/n:.0%}) | right direction {c['near']:3} | no answer {c['none']:3} | wrong {c['wrong']:3}")
        if "-v" in sys.argv:
            for s, c in sorted(per.items()):
                if any(k[0] != "exact" for k in c): print("    ", s, dict(c))
            print("    ", wrong[:6])
main()
