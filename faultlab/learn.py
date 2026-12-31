#!/usr/bin/env python3
"""
Learning gate: decides which lab entries may join the knowledge base.

An entry is accepted only when
  * its fix was proven on every OS (Windows: the command parses; high risk only),
  * its real error log is recognised, by its own id,
  * golden and challenge results get no worse in any measure,
  * nothing learned earlier, and no unknown error, is now answered differently.

Entries are tried one at a time, so one bad entry cannot hide behind the others.
No language model is used anywhere.

Usage: <ai-service venv>/bin/python learn.py [--apply]
Without --apply nothing is written except results/.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SERVICE = ROOT / "ai-service"
TARGETS = [SERVICE / "kb/v1/lab.json", ROOT / "repairmind/packs/kubeforge/kb/v1/lab.json"]
HIGHER = ("top1_accuracy", "auto_apply_precision", "manual_fallback_rate", "abstention_rate")
LOWER = ("false_safe_rate", "misdiagnosis_rate", "unsafe_suggestion_rate")


def worker(kb, cases_file):
    """Runs in its own process: real diagnosis code, chosen knowledge, no learned state."""
    tmp = tempfile.mkdtemp(prefix="kf-learn-")
    os.environ.update({
        "OUTCOMES_PATH": f"{tmp}/o.json", "CASES_PATH": f"{tmp}/c.json", "EXPERIENCE_PATH": f"{tmp}/e.json",
        "DYNAMIC_KB_PATH": f"{tmp}/d.json", "CASES_ENABLED": "false", "DYNAMIC_KB_ENABLED": "false",
        "LOCAL_MODEL_ENABLED": "false", "LOCAL_EMBEDDINGS_ENABLED": "false",
    })
    sys.path.insert(0, str(SERVICE))
    from app import kb_loader
    kb_loader.KB_ROOT = Path(kb)
    from eval.evaluate_golden_set import auto_eligible, evaluate_all
    from app.diagnose import diagnose
    out = {"cases": {}}
    for case in json.loads(Path(cases_file).read_text()):
        r = diagnose(case["failure"], case["evidence"], os=case["os"], context=case["context"], signatures=case["signatures"])
        out["cases"][case["key"]] = {"id": r.get("matched_id"), "confidence": round(float(r.get("confidence") or 0), 3), "auto": auto_eligible(r)}
    for name in ("golden", "challenge"):
        s = evaluate_all(path=str(SERVICE / f"eval/{name}_set.json"))
        out[name] = {k: s[k] for k in HIGHER + LOWER}
    print(json.dumps(out))


def evaluate(entries, cases_file, committed=False):
    with tempfile.TemporaryDirectory(prefix="kf-kb-") as tmp:
        shutil.copytree(SERVICE / "kb/v1", f"{tmp}/v1")
        if committed:  # the knowledge base as last committed, before any edit by hand
            git = lambda *a: subprocess.run(["git", "-C", str(ROOT), *a], capture_output=True, text=True, check=True).stdout
            for old in Path(tmp, "v1").glob("*.json"):
                old.unlink()
            for name in git("ls-tree", "--name-only", "HEAD", "ai-service/kb/v1/").split():
                if not name.endswith(".json"):
                    continue
                Path(tmp, "v1", Path(name).name).write_text(git("show", f"HEAD:{name}"))
        else:
            Path(tmp, "v1/lab.json").write_text(json.dumps({"version": 1, "entries": entries}))
        p = subprocess.run([sys.executable, __file__, "--worker", tmp, str(cases_file)], capture_output=True, text=True, timeout=60)
    if p.returncode:
        raise RuntimeError(p.stderr[-1500:])
    return json.loads(p.stdout.strip().split("\n")[-1])


def lab_cases(lab):
    import faults
    cases = []
    for r in lab["cases"]:
        if "stderr" not in r:
            continue
        text = (r["stderr"].strip() or r["stdout"].strip())
        errors = [line.strip() for line in text.split("\n") if line.strip()]
        cases.append({
            "key": f"{r['id']}@{r['os']}", "expected": None if r.get("unknown") else r["id"], "os": "linux",
            "failure": f"Command failed with exit code {r['exit_code']}: {r['trigger']}\n" + "\n".join(errors[-6:]),
            "evidence": [{"command": r["trigger"], "stdout": r["stdout"], "stderr": r["stderr"], "exit_code": r["exit_code"]}],
            "context": {"distro": r["os"], "stage": "install"}, "signatures": errors[-3:],
        })
    for entry, log in faults.WINDOWS:
        cases.append({
            "key": f"{entry['id']}@windows", "expected": entry["id"], "os": "windows", "failure": log,
            "evidence": [{"command": "install.ps1", "stdout": "", "stderr": log, "exit_code": 1}],
            "context": {"stage": "install"}, "signatures": [log.split("\n")[0]],
        })
    return cases


def problems(entry, cases, known, base, new):
    """Why this entry must not be accepted (empty = accept)."""
    found = []
    for name in ("golden", "challenge"):
        found += [f"{name} {k} {base[name][k]} -> {new[name][k]}" for k in HIGHER if new[name][k] < base[name][k]]
        found += [f"{name} {k} {base[name][k]} -> {new[name][k]}" for k in LOWER if new[name][k] > base[name][k]]
    for case in cases:
        got = new["cases"][case["key"]]
        if case["expected"] == entry["id"] and got["id"] != entry["id"]:
            found.append(f"not recognised on {case['key']} (answered {got['id']}, {got['confidence']})")
        elif case["expected"] in known and got["id"] != case["expected"]:
            found.append(f"breaks earlier entry on {case['key']}")
        elif case["expected"] is None and got["id"] == entry["id"]:
            found.append(f"claims the unknown error {case['key']}")
    return found


def score(cases, result, suffix):
    rows = [(c, result["cases"][c["key"]]) for c in cases if c["expected"] and c["key"].endswith(suffix)]
    return {"cases": len(rows), "correct": sum(g["id"] == c["expected"] for c, g in rows),
            "wrong_auto": sum(g["auto"] and g["id"] != c["expected"] for c, g in rows)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="write accepted entries to both knowledge bases")
    args = ap.parse_args()
    import faults
    lab = json.loads((HERE / "results/lab.json").read_text())
    cases = lab_cases(lab)
    cases_file = HERE / "results/cases.json"
    cases_file.write_text(json.dumps(cases, indent=1))

    candidates, rejected = [], {}
    for fault in faults.LINUX:
        entry = fault["entry"]
        runs = [r for r in lab["cases"] if r["id"] == entry["id"]]
        if fault.get("ambiguous_with"):
            rejected[entry["id"]] = [f"same error text as the more common {fault['ambiguous_with']}"]
        elif runs and all(r["proven"] for r in runs):
            candidates.append({**entry, "verification": "lab-proven", "proven_on": sorted(r["os"] for r in runs)})
        else:
            rejected[entry["id"]] = [f"not proven: {r['os']}: {r['reason']}" for r in runs if not r["proven"]] or ["not tested"]
    for entry, _ in faults.WINDOWS:
        errors = lab["powershell_syntax"].get(entry["id"], [])
        if errors or entry["risk_level"] != "high":
            rejected[entry["id"]] = errors or ["unproven fixes must be high risk"]
        else:
            candidates.append(entry)

    base = evaluate([], cases_file, committed=True)
    current = evaluate([], cases_file)
    edited = problems({"id": ""}, [], set(), base, current)
    if edited:
        sys.exit("The hand-edited knowledge base is worse than the committed one: " + "; ".join(edited))
    accepted = []
    for entry in candidates:
        new = evaluate(accepted + [entry], cases_file)
        why = problems(entry, cases, {e["id"] for e in accepted}, current, new)
        if why:
            rejected[entry["id"]] = why
        else:
            accepted.append(entry)
            current = new
        print(f"{'ACCEPT' if not why else 'REJECT'} {entry['id']:38} {'; '.join(why)[:200]}", flush=True)

    report = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "accepted": [e["id"] for e in accepted], "rejected": rejected,
              "before": {k: base[k] for k in ("golden", "challenge")}, "after": {k: current[k] for k in ("golden", "challenge")},
              "recognised": {s: {"before": score(cases, base, "@" + s), "after": score(cases, current, "@" + s)} for s in ("ubuntu", "debian", "rocky", "windows")},
              "applied": args.apply}
    (HERE / "results/learn.json").write_text(json.dumps(report, indent=1) + "\n")
    with open(HERE / "results/history.jsonl", "a") as f:
        f.write(json.dumps(report) + "\n")
    print(json.dumps({k: report[k] for k in ("rejected", "before", "after", "recognised")}, indent=1))
    if args.apply and accepted:
        text = json.dumps({"version": 1, "description": "Written by faultlab/learn.py. Do not edit: change faultlab/faults.py and run the lab again.", "entries": accepted}, indent=1) + "\n"
        for target in TARGETS:
            target.write_text(text)
            print("wrote", target.relative_to(ROOT))


if __name__ == "__main__":
    if sys.argv[1:2] == ["--worker"]:
        worker(sys.argv[2], sys.argv[3])
    else:
        main()
