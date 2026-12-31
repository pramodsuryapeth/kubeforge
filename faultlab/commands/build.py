#!/usr/bin/env python3
"""
Builds the AI's command knowledge from downloaded documentation and Kaggle sets.

  python3 -I build.py DATA_DIR [--out FILE] [--related FILE]

Only sources whose licence allows shipping them are read here. Text only: nothing from the data is ever run.
"""
import argparse
import csv
import gzip
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

csv.field_size_limit(10 ** 9)
SOURCES = [
    {"name": "tldr-pages", "licence": "CC BY 4.0", "url": "https://github.com/tldr-pages/tldr"},
    {"name": "Microsoft PowerShell-Docs", "licence": "CC BY 4.0", "url": "https://github.com/MicrosoftDocs/PowerShell-Docs"},
    {"name": "Microsoft windows-powershell-docs", "licence": "CC BY 4.0", "url": "https://learn.microsoft.com/powershell/windows/"},
    {"name": "Kaggle: Kubernetes Commands", "licence": "CC0", "url": "https://www.kaggle.com/datasets/thedevastator/kubernetes-kubectl-command-dataset"},
    {"name": "Kaggle: Linux/CMD/MacOS Commands (names only)", "licence": "CC0", "url": "https://www.kaggle.com/datasets/vaibhavdlights/linuxcmdmacos-commands"},
    {"name": "Kaggle: Linux Terminal Commands Dataset", "licence": "MIT", "url": "https://www.kaggle.com/datasets/cyberprince/linux-terminal-commands-dataset"},
]
# Attack tools have no place in a tool that manages customers' servers.
ATTACK = re.compile(r"(?i)\b(exploit|brute.?force|crack|payload|reverse shell|pentest|penetration|phishing|spoof|deauth|password hash|vulnerabilit|subdomain|wordlist|fuzz|enumerat\w+ (users|shares|domain))")
# PowerShell modules present on a plain Windows Server or used for everyday server work (Active Directory, IIS, features).
EVERYDAY_MODULES = set("""Microsoft.PowerShell.Core Microsoft.PowerShell.Management Microsoft.PowerShell.Utility Microsoft.PowerShell.Security
 Microsoft.PowerShell.LocalAccounts Microsoft.PowerShell.Archive Microsoft.PowerShell.Diagnostics CimCmdlets NetTCPIP NetSecurity NetAdapter DnsClient SmbShare
 Storage ScheduledTasks ServerManager PKI ActiveDirectory ADDSDeployment WebAdministration NetConnection DISM GroupPolicy Defender BitsTransfer""".lower().split())
KUBE = ("kubectl", "kubeadm", "helm", "crictl", "k9s", "minikube", "kubectx", "kubens", "etcdctl")


def clean(text, limit=300):
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", str(text))
    text = re.sub(r"\[([a-zA-Z0-9])\]", r"\1", text)
    return re.sub(r"\s+", " ", re.sub(r"[`*]", "", text)).strip()[:limit].rstrip()


def tldr(root):
    for folder, system in (("linux", ["linux"]), ("common", ["linux", "any"]), ("windows", ["windows"])):
        for path in sorted((root / folder).glob("*.md")):
            text = path.read_text(encoding="utf-8", errors="replace")
            title = re.search(r"^# (.+)$", text, re.M)
            about = [line[1:].strip() for line in text.splitlines() if line.startswith(">")]
            about = clean(" ".join(a for a in about if not re.match(r"(More information|See also|Note|Some subcommands|This command is an alias)", a)))
            examples = []
            for task, cmd in re.findall(r"^- (.+?):?\n\n`(.+)`$", text, re.M):
                cmd = re.sub(r"\{\{\[([^\]|]+)\|([^\]]+)\]\}\}", r"\2", cmd)   # {{[-f|--follow]}} -> --follow
                cmd = re.sub(r"\{\{(.*?)\}\}", r"\1", cmd)
                examples.append([clean(task), cmd.strip()])
            if not title or not examples or title.group(1).strip().endswith('.py') or ATTACK.search(about) or "alias of" in text[:300]:
                continue
            name = title.group(1).strip()
            kube = name.split()[0] in KUBE
            yield {"name": name, "os": system + (["kubernetes"] if kube else []), "about": about, "examples": examples[:12], "source": 0}


def powershell(root, source):
    for path in sorted(root.glob("*/*-*.md")):
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        title = re.search(r"^# ([A-Za-z]+-\w+)\s*$", text, re.M)
        if not title:
            continue
        part = {m.group(1).strip().upper(): m.group(2) for m in re.finditer(r"^## (.+?)\n(.*?)(?=^## |\Z)", text, re.M | re.S)}
        about = clean(part.get("SYNOPSIS", ""))
        examples = []
        for title_, body in re.findall(r"^### (.+?)\n(.*?)(?=^### |\Z)", part.get("EXAMPLES", ""), re.M | re.S):
            block = re.search(r"```[\w-]*\n(.*?)```", body, re.S)
            if not block:
                continue
            code = [re.sub(r"^\s*(PS\s?[^>]*>|C:\\>)\s*", "", line) for line in block.group(1).splitlines()]
            code = [line.strip() for line in code if line.strip() and not line.strip().startswith("#")]
            code = next((line for line in code if title.group(1).lower() in line.lower()), code[0] if code else "")
            task = clean(re.sub(r"(?i)^(-+\s*)?example\s*\d*\s*[:.-]*\s*|-+$", "", title_), 200)
            prose = clean(re.split(r"```", body, maxsplit=2)[-1] if body.strip().startswith("```") else re.split(r"```", body)[0] or body.split("```")[-1], 160)
            if code and len(code) < 400:
                examples.append([task if len(task) > 12 else (prose or task or about), code])
        params = sorted({p for p in re.findall(r"^### -(\w+)", part.get("PARAMETERS", ""), re.M)})
        params += [a for line in re.findall(r"^Aliases:[ \t]*(\S.*)$", part.get("PARAMETERS", ""), re.M) for a in re.split(r"[,\s]+", line) if a]
        if about:
            yield {"name": title.group(1), "os": ["windows"], "about": about, "examples": examples[:8], "params": params, "source": source, "module": path.parent.name}


def kubectl(path, per_command=25):
    """19 661 rows, but most repeat one pattern with other names: keep the different ones."""
    groups, seen = defaultdict(list), set()
    for row in csv.DictReader(open(path, encoding="utf-8")):
        cmd = re.sub(r"\s+", " ", row["command"]).strip()
        if not cmd.startswith("kubectl ") or len(cmd) > 220 or cmd.count("'") % 2 or cmd.count('"') % 2:
            continue
        sub = cmd.split()[1]
        shape = (sub, tuple(sorted(set(re.findall(r"\s(--?[a-z-]+)", cmd)))), next((w for w in cmd.split()[2:] if not w.startswith("-")), "").split("/")[0])
        if not re.fullmatch(r"[a-z-]+", sub) or shape in seen:
            continue
        seen.add(shape)
        groups[sub].append([clean(row["objective"], 200), cmd, clean(row["description"].split("\n")[0], 200)])
    for sub, rows in groups.items():
        yield {"name": f"kubectl {sub}", "os": ["kubernetes", "linux", "any"], "about": rows[0][2], "examples": [r[:2] for r in rows[:per_command]], "source": 3}


def terminal(path):
    groups = defaultdict(list)
    for line in open(path, encoding="utf-8"):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        words = row["command"].split()
        if not words or ATTACK.search(row["description"]):
            continue
        groups[words[1] if words[0] == "sudo" and len(words) > 1 else words[0]].append([clean(row["description"]), row["command"]])
    for name, rows in groups.items():
        if re.fullmatch(r"[\w.+-]+", name):
            yield {"name": name, "os": ["linux"], "about": "", "examples": rows, "source": 5}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("data", type=Path)
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parents[2] / "ai-service/app/commands_data/catalogue.json.gz")
    ap.add_argument("--related", type=Path)
    a = ap.parse_args()
    kaggle, docs = a.data / "kaggle", a.data / "docs"
    merged = {}
    streams = [tldr(docs / "tldr"), powershell(docs / "PowerShell-Docs/reference/5.1", 1), powershell(docs / "winps/docset/winserver2019-ps", 2),
               kubectl(next(kaggle.glob("thedevastator*/train.csv"))), terminal(next(kaggle.glob("cyberprince__linux-terminal*/*.jsonl")))]
    read = Counter()
    for stream in streams:
        for c in stream:
            read[c["source"]] += 1
            key = (c["name"].lower(), "windows" in c["os"])
            old = merged.get(key)
            if old is None:
                merged[key] = c
                continue
            have = {x[1] for x in old["examples"]}
            old["examples"] += [x for x in c["examples"] if x[1] not in have]
            old["about"] = old["about"] or c["about"]
            old["os"] = sorted(set(old["os"]) | set(c["os"]))
            if c.get("params"):
                old["params"] = sorted(set(old.get("params", [])) | set(c["params"]))
    commands = [c for c in merged.values() if c["examples"] or c.get("params")]
    # A tool that other pages' examples use often is an everyday tool: that breaks ties against rare ones.
    uses, names = Counter(), {c["name"].lower() for c in commands}
    for c in commands:
        for _, cmd in c["examples"]:
            found = {w.lower() for w in re.findall(r"[A-Za-z][\w-]+", cmd)} & names
            found |= {" ".join(p).lower() for p in zip(cmd.split(), cmd.split()[1:])} & names
            uses.update(found - {c["name"].lower()})
    aliases, basic = {}, {"linux": set(), "windows": set()}
    folder = next(kaggle.glob("vaibhavdlights*"))
    for system, name in (("linux", "linux_commands.csv"), ("windows", "cmd_commands.csv")):
        basic[system] = {r["name"].strip().lower() for r in csv.DictReader(open(folder / name, encoding="utf-8", errors="replace"))}
    terminal_names = {c["name"].lower() for c in terminal(next(kaggle.glob("cyberprince__linux-terminal*/*.jsonl")))}
    for c in commands:
        name, windows = c["name"].lower(), "windows" in c["os"]
        c["uses"] = uses[name]
        module = c.pop("module", "").lower()
        c["everyday"] = int(module in EVERYDAY_MODULES if module else name in basic["windows"] if windows else name in basic["linux"] | terminal_names or name.split()[0] in ("kubectl", "kubeadm"))
    get_alias = next((c for c in commands if c["name"] == "Get-Alias"), None)
    if get_alias:
        aliases = {"gci": "Get-ChildItem", "gc": "Get-Content", "gsv": "Get-Service", "sasv": "Start-Service", "spsv": "Stop-Service", "gps": "Get-Process",
                   "iwr": "Invoke-WebRequest", "iex": "Invoke-Expression", "icm": "Invoke-Command", "gp": "Get-ItemProperty", "gwmi": "Get-WmiObject", "ni": "New-Item"}
    out = {"version": 1, "sources": SOURCES, "commands": sorted(commands, key=lambda c: (c["name"].lower(), c["os"])), "aliases": aliases,
           "related": json.loads(a.related.read_text()) if a.related else {}}
    a.out.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode()
    with open(a.out, "wb") as handle, gzip.GzipFile(fileobj=handle, mode="wb", mtime=0, filename="") as z:
        z.write(raw)
    print({SOURCES[k]["name"]: n for k, n in read.items()})
    print(len(commands), "commands,", sum(len(c["examples"]) for c in commands), "examples,", a.out.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    main()
