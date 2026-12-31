#!/usr/bin/env python3
"""
Proves fixes: break a throwaway container, run the fix, check that it worked.

For every fault and OS:
  1. the command works on a healthy host          (the test itself is valid)
  2. it fails after the fault is injected         (the log is a real error)
  3. it works again after the fix, twice          (the fix solves it, repeatably)
  4. a bystander service, file and package set are intact   (no side damage)

Containers are ordinary and unprivileged: no systemd, no host devices, no host
mounts. NEVER add --privileged here: a privileged systemd container can take
over the host's screen and end the desktop session. Faults that need systemd
(`needs_systemd`) are skipped; test those on a separate VM.

Usage: python3 lab.py [--only TEXT] [--jobs 4]   ->  results/lab.json
"""
import argparse
import json
import re
import subprocess
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import faults

HERE = Path(__file__).resolve().parent
IMAGES = {"ubuntu": "kf-faultlab:ubuntu", "debian": "kf-faultlab:debian", "rocky": "kf-faultlab:rocky"}
APT_FAMILY = ("ubuntu", "debian")  # default for a fault without its own "os"
BYSTANDER = (
    "mkdir -p /srv/bystander && echo keep > /srv/bystander/data && "
    "{ setsid sleep infinity >/dev/null 2>&1 & echo $! > /srv/bystander/pid; }"
)
STATE = ("kill -0 $(cat /srv/bystander/pid) 2>/dev/null && echo active || echo stopped; cat /srv/bystander/data; "
         "{ dpkg-query -W -f '${Package}\\n' 2>/dev/null || rpm -qa --qf '%{NAME}\\n'; } | sort")


def docker(*args, timeout=60):
    try:
        p = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"timed out after {timeout}s"


class Host:
    """One disposable, unprivileged host."""

    def __init__(self, os_name, run_args=()):
        self.name = f"kf-faultlab-{os_name}-{uuid.uuid4().hex[:8]}"
        self.args = ["run", "-d", "--rm", "--name", self.name, "--label", "kf-faultlab=1", "--memory", "700m", "--pids-limit", "400",
                     "--cpus", "1", "--security-opt", "no-new-privileges", *run_args, IMAGES[os_name], "sleep", "900"]

    def __enter__(self):
        code, _, err = docker(*self.args)
        if code:
            raise RuntimeError(f"container did not start: {err.strip()}")
        return self

    def __exit__(self, *_):
        docker("stop", "-t", "1", self.name)

    def sh(self, command, timeout=60):
        return docker("exec", "-e", "LC_ALL=C.UTF-8", "-e", "DEBIAN_FRONTEND=noninteractive", self.name, "bash", "-c", command, timeout=timeout)


def damage(before, after):
    """What the fix broke, ignoring packages it added."""
    old, new = before.split("\n"), after.split("\n")
    out = []
    if new[0] != "active":
        out.append("bystander service stopped")
    if new[1:2] != ["keep"]:
        out.append("bystander file changed")
    missing = sorted(set(old[2:]) - set(new[2:]))
    if missing:
        out.append("packages removed: " + ", ".join(missing[:5]))
    return out


def run_case(fault, os_name):
    entry = fault["entry"]
    fix = [s["command"] for s in entry["remediation"] if s["command"]]
    row = {"id": entry["id"], "os": os_name, "trigger": fault["trigger"], "proven": False, "reason": ""}
    try:
        # A healthy host first: a trigger that never works proves nothing.
        with Host(os_name, fault.get("run_args", ())) as host:
            if fault.get("setup"):
                host.sh(fault["setup"])
            code, out, err = host.sh(fault["trigger"])
            if code:
                return {**row, "reason": f"control failed: {(err or out)[-300:]}"}
        with Host(os_name, fault.get("run_args", ())) as host:
            before = ""
            for step in (BYSTANDER, fault.get("setup"), fault["inject"]):
                if step == fault["inject"]:
                    before = host.sh(STATE)[1]  # while the package database is still readable
                if step:
                    code, out, err = host.sh(step)
                    if code:
                        return {**row, "reason": f"setup failed: {(err or out)[-300:]}"}
            code, out, err = host.sh(fault["trigger"])
            row.update(exit_code=code, stdout=out[-3000:], stderr=err[-3000:])
            if code == 0 and not re.search(r"^(E|Err)[: ]", out + "\n" + err, re.M):
                return {**row, "reason": "fault did not cause a failure"}
            for command in fix:
                code, out, err = host.sh(command)
                if code:
                    return {**row, "reason": f"fix failed (exit {code}): {(err or out)[-300:]}"}
            for attempt in ("after the fix", "on the second run"):
                code, out, err = host.sh(fault["trigger"])
                if code or re.search(r"^(E|Err)[: ]", out + "\n" + err, re.M):
                    return {**row, "reason": f"still failing {attempt}: {(err or out)[-300:]}"}
            harm = damage(before, host.sh(STATE)[1])
            return {**row, "proven": not harm, "reason": "; ".join(harm) or "fixed", "harm": harm}
    except Exception as exc:  # one broken case must not stop the lab
        return {**row, "reason": f"lab error: {exc}"}


def run_unknown(case, os_name):
    with Host(os_name) as host:
        code, out, err = host.sh(case["trigger"])
    return {"id": case["id"], "os": os_name, "trigger": case["trigger"], "exit_code": code, "stdout": out[-3000:], "stderr": err[-3000:], "unknown": True}


def check_powershell():
    """Syntax, commands and parameters against real Windows Server command lists; runs nothing."""
    import check_windows
    commands = {e["id"]: s["command"] for e, _ in faults.WINDOWS for s in e["remediation"] if s["command"]}
    return {key: [] for key in commands} | check_windows.check(commands)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", default="")
    ap.add_argument("--os", default="", choices=["", *IMAGES])
    ap.add_argument("--jobs", type=int, default=3)
    args = ap.parse_args()
    started = time.time()
    work = [(run_case, f, o) for f in faults.LINUX
            if args.only in f["entry"]["id"] and not f.get("needs_systemd") for o in f.get("os", APT_FAMILY) if args.os in ("", o)]
    if not (args.only or args.os):
        work += [(run_unknown, u, o) for u in faults.UNKNOWN for o in IMAGES]
    with ThreadPoolExecutor(args.jobs) as pool:
        syntax = pool.submit(dict if args.only.startswith("lnx") else check_powershell)
        rows = list(pool.map(lambda w: w[0](w[1], w[2]), work))
        syntax = syntax.result()
    for r in rows:
        if not r.get("unknown"):
            print(f"{'PROVEN' if r['proven'] else 'FAILED':7} {r['os']:7} {r['id']:38} {r['reason'][:160]}")
    for key, errors in sorted(syntax.items()):
        print(f"{'SYNTAX' if not errors else 'BROKEN':7} windows {key:38} {'; '.join(errors)[:160]}")
    out = HERE / "results" / ("lab.json" if not (args.only or args.os) else f"lab-partial-{args.only}{args.os}.json")
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "cases": rows, "powershell_syntax": syntax}, indent=1) + "\n")
    print(f"{len(rows)} cases in {time.time() - started:.0f}s -> {out}")


if __name__ == "__main__":
    main()
