#!/usr/bin/env python3
"""
Accuracy before and after learning, with the backend's real rule for automatic fixes (low AND medium risk).

  python3 measure.py --collect             run the held-out errors in containers -> heldout_logs.json
  <ai venv>/bin/python measure.py --kb DIR --out FILE    score one knowledge base
"""
import argparse
import json
import os
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
SERVICE = HERE.parent / "ai-service"


def collect():
    import heldout
    import lab

    def one(work):
        (key, _, inject, trigger, expected), os_name = work
        with lab.Host(os_name) as host:
            code, out, err = host.sh(inject)
            if code:
                return {"key": f"{key}@{os_name}", "bad": f"inject: {(err or out)[-200:]}"}
            code, out, err = host.sh(trigger, timeout=45)
        row = {"key": f"{key}@{os_name}", "os": os_name, "trigger": trigger, "expected": expected, "exit_code": code, "stdout": out[-3000:], "stderr": err[-3000:]}
        return row if code else {**row, "bad": "did not fail"}

    work = [(case, o) for case in heldout.HELDOUT for o in case[1]]
    with ThreadPoolExecutor(4) as pool:
        rows = list(pool.map(one, work))
    for r in rows:
        if r.get("bad"):
            print("UNUSABLE", r["key"], r["bad"])
    (HERE / "heldout_logs.json").write_text(json.dumps([r for r in rows if not r.get("bad")], indent=1) + "\n")
    print(len(rows), "cases,", sum(1 for r in rows if not r.get("bad")), "usable")


def score(kb):
    tmp = tempfile.mkdtemp(prefix="kf-measure-")
    os.environ.update({
        "OUTCOMES_PATH": f"{tmp}/o.json", "CASES_PATH": f"{tmp}/c.json", "EXPERIENCE_PATH": f"{tmp}/e.json", "DYNAMIC_KB_PATH": f"{tmp}/d.json",
        "CASES_ENABLED": "false", "DYNAMIC_KB_ENABLED": "false", "LOCAL_MODEL_ENABLED": "false", "LOCAL_EMBEDDINGS_ENABLED": "false",
    })
    sys.path.insert(0, str(SERVICE))
    from app import kb_loader
    kb_loader.KB_ROOT = Path(kb)
    from eval.evaluate_golden_set import _PASSTHROUGH, auto_eligible, executable_steps
    from app.diagnose import diagnose

    def judge(result, expected):
        auto = auto_eligible({**result, "risk_level": "low" if result.get("risk_level") in ("low", "medium") else result.get("risk_level")})
        got = result.get("matched_id")
        right = got in (expected or "").split("|") if got else expected is None
        return {"expected": expected, "got": got, "confidence": round(float(result.get("confidence") or 0), 2), "right": right,
                "wrong_auto": auto and not right, "wrong_name": bool(got) and not right, "right_auto": auto and right,
                "has_fix": bool(executable_steps(result))}

    sets = {}
    for name in ("golden", "challenge", "blind"):
        data = json.loads((SERVICE / f"eval/{name}_set.json").read_text())
        sets[name] = {c["id"]: judge(diagnose(c.get("failure", ""), c.get("evidence") or [], **{k: c[k] for k in _PASSTHROUGH if k in c}), c.get("expected_id"))
                      for c in (data if isinstance(data, list) else data["cases"])}
    known, unknown = {}, {}
    for r in json.loads((HERE / "heldout_logs.json").read_text()):
        errors = [line.strip() for line in (r["stderr"].strip() or r["stdout"].strip()).split("\n") if line.strip()]
        result = diagnose(f"Command failed with exit code {r['exit_code']}: {r['trigger']}\n" + "\n".join(errors[-6:]),
                          [{"command": r["trigger"], "stdout": r["stdout"], "stderr": r["stderr"], "exit_code": r["exit_code"]}],
                          os="linux", context={"distro": r["os"], "stage": "install"}, signatures=errors[-3:])
        (known if r["expected"] else unknown)[r["key"]] = judge(result, r["expected"])
    sets["heldout_known"], sets["heldout_unknown"] = known, unknown
    return {name: {"cases": len(rows), **{k: sum(r[k] for r in rows.values()) for k in ("right", "right_auto", "wrong_name", "wrong_auto")}, "rows": rows}
            for name, rows in sets.items()}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--collect", action="store_true")
    ap.add_argument("--kb", default=str(SERVICE / "kb"), help="folder that holds v1/")
    ap.add_argument("--out")
    ap.add_argument("--details", action="store_true")
    args = ap.parse_args()
    if args.collect:
        sys.exit(collect())
    result = score(args.kb)
    for name, s in result.items():
        print(f"{name:16} {s['cases']:3} cases | right {s['right']:3} | right+automatic {s['right_auto']:3} | wrong name {s['wrong_name']:3} | wrong automatic fix {s['wrong_auto']:3}")
        if args.details:
            for key, r in s["rows"].items():
                if not r["right"]:
                    print("   ", key, "->", r["got"], r["confidence"], "AUTO" if r["wrong_auto"] else "")
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=1) + "\n")
