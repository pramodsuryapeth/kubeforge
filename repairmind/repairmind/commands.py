"""
Command knowledge: which command fits a task, what a command line does, and
whether it is written correctly. Linux, Kubernetes and Windows PowerShell.

This is reference knowledge from documentation, NOT proven fixes, so it is kept
apart from the repair playbooks on purpose: it never takes part in diagnose()
or its confidence and nothing found here is ever run automatically.

Data: commands_data/, made by faultlab/commands (build.py, learn_vectors.py). No model server, no network.
Without numpy the trained vectors are skipped and plain word search answers.
This file and commands_data/ are the same in ai-service/app and repairmind/repairmind.
"""
import gzip
import json
import math
import re
import shlex
import threading
from collections import Counter, defaultdict
from pathlib import Path

CATALOGUE = Path(__file__).resolve().parent / "commands_data" / "catalogue.json.gz"
VECTORS = CATALOGUE.with_name("vectors.npz")
SYSTEMS = ("linux", "windows", "kubernetes")

_WORD = re.compile(r"[a-z0-9]+")
_CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_STOP = set(
    "a an the of to in on for and or with from by at is are be it its this that these those my your our i you we me "
    "how what which who do does did can could should would will want need please show me tell give using use used "
    "command commands cmdlet specified given example one all some any into as if so not no only just there then".split()
) - {"who", "all", "not", "show"}
# Ranking weights, chosen on the development questions only (faultlab/commands/train.py).
WEIGHTS = {"page": 1.69, "example": 0.42, "name": 0.37, "meaning": 0.69, "related": 0.0, "common_use": 0.05, "everyday": 0.56, "shared": 0.4, "other_kind": 0.75}


def stem(word: str) -> str:
    """Joins the forms of one word: restarts, restarted, restarting -> restart."""
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    for end in ("ing", "ed"):
        if word.endswith(end) and len(word) - len(end) >= 3:
            word = word[: -len(end)]
            if len(word) > 3 and word[-1] == word[-2] and word[-1] not in "lsz":
                word = word[:-1]
            return word.rstrip("e") if len(word) > 3 else word
    if len(word) > 3 and word.endswith("s") and not word.endswith(("ss", "us", "is")):
        word = word[:-1]
    return word[:-1] if len(word) > 4 and word.endswith("e") else word


def words(text: str) -> list:
    text = _CAMEL.sub(" ", str(text or ""))
    return [stem(w) for w in _WORD.findall(text.lower()) if w not in _STOP and (len(w) > 1 or w.isdigit())]


def _load_vectors(count: int):
    """(numpy, word vectors, command vectors, word pieces), or None without numpy or without the trained file."""
    try:
        import numpy as np
        with np.load(VECTORS, allow_pickle=False) as data:
            commands = data["commands"].astype("float32")
            commands /= np.linalg.norm(commands, axis=1, keepdims=True)
            vocab = {w: i for i, w in enumerate(bytes(data["vocab"]).decode().split("\n"))}
            tokens = data["tokens"].astype("float32") * data["scale"][:, None]
    except (ImportError, OSError, KeyError, ValueError):
        return None
    return (np, tokens, commands, vocab) if len(commands) == count else None


class _Index:
    def __init__(self, data: dict):
        self.sources = data["sources"]
        self.commands = data["commands"]
        self.related = data.get("related") or {}
        self.by_name = defaultdict(list)
        self.aliases = data.get("aliases") or {}
        self.pages = defaultdict(dict)      # word -> {command: count}
        self.examples = defaultdict(set)    # word -> {(command, example)}
        self.kinds = {}
        self.example_len = {}
        self.page_len = []
        self.names = []
        for i, c in enumerate(self.commands):
            self.by_name[c["name"].lower()].append(i)
            name = set(words(c["name"]))
            self.names.append(name)
            page = Counter(words(c["about"]))
            for w in list(page):
                page[w] *= 2
            page.update(name)
            for j, (task, _) in enumerate(c["examples"]):
                found = set(words(task))
                page.update(found)
                self.example_len[i, j] = len(found) or 1
                for w in found | name:
                    self.examples[w].add((i, j))
            self.page_len.append(sum(page.values()) or 1)
            for w, n in page.items():
                self.pages[w][i] = n
        self.vectors = _load_vectors(len(self.commands))
        self.average = sum(self.page_len) / max(1, len(self.page_len))
        total = len(self.commands)
        self.idf = {w: math.log(1 + (total - len(d) + 0.5) / (len(d) + 0.5)) for w, d in self.pages.items()}

    def kind(self, i: int):
        if i not in self.kinds:
            self.kinds[i] = _kind(self.commands[i])
        return self.kinds[i]

    def meaning(self, text: str) -> dict:
        """Closeness by the trained vectors; empty when they are not installed, then word search works alone."""
        if self.vectors is None:
            return {}
        np, tokens, commands, vocab = self.vectors
        found = pieces(text, vocab)
        if not found:
            return {}
        q = tokens[found].astype("float32").mean(axis=0)
        near = commands @ (q / (float(np.linalg.norm(q)) or 1.0))
        return {int(i): max(0.0, float(near[i])) for i in np.argpartition(-near, 300)[:300]}

    def query(self, text: str, weights: dict) -> dict:
        """The question's words, plus words the training found to mean nearly the same."""
        asked = {w: 1.0 for w in words(text)}
        for w in list(asked):
            for other, closeness in self.related.get(w, ()):
                if other not in asked:
                    asked[other] = max(asked.get(other, 0), weights["related"] * closeness)
        return asked


_lock = threading.Lock()
_index = None


def index() -> _Index:
    """Loaded at the first question, so a diagnosis never pays for it."""
    global _index
    if _index is None:
        with _lock:
            if _index is None:
                with gzip.open(CATALOGUE, "rt", encoding="utf-8") as handle:
                    _index = _Index(json.load(handle))
    return _index


def _fits(command: dict, system: str) -> float:
    """1 = made for this system, 0 = not for it, between = also runs there."""
    if not system or system in command["os"]:
        return 1.0
    return WEIGHTS["shared"] if "any" in command["os"] and system != "kubernetes" else 0.0


_LOOK = set("show list see check display find get read view print look watch test count compare search who whom which where why when tell monitor query inspect is are does".split())


def wants_to_look(text: str) -> bool | None:
    """True for "show/list/check ...", False for "create/delete/restart ...", None when the first word does not say."""
    first = next((w for w in re.findall(r"[a-z]+", str(text or "").lower()) if w not in _POLITE), "")
    return True if first in _LOOK else False if first in _ACT else None


_POLITE = set("how to do can i we you please the a an my me command for want need would like could should help what".split())
_ACT = set("""make create add new delete remove erase set change start stop restart reboot install uninstall enable disable turn open close allow block
 lock unlock kill empty clean clear load unload mount unmount join leave rename copy move sync grow extend resize shrink format build run force reset
 restore replace update upgrade download upload unpack unzip zip compress extract generate import export configure schedule put bring take switch apply
 expose initialise initialize promote map copy give grant revoke unblock reload trust register""".split())


def _kind(command: dict) -> bool | None:
    """True when a command only looks, False when it changes things, by its PowerShell verb or its documented examples."""
    name = command["name"]
    if re.fullmatch(r"[A-Z][a-zA-Z]+-\w+", name):
        return name.split("-")[0].lower() in _READ_VERBS
    effects = [effect(cmd) for _, cmd in command["examples"]]
    if not effects or "unknown" in effects:
        return None
    return True if set(effects) == {"read"} else False if "read" not in effects else None


def signals(text: str, idx: _Index, related: float = 0.35) -> tuple:
    """How well every command fits the question: page text, best single example, name, meaning (each about 0..1)."""
    asked = idx.query(text, {"related": related})
    known = {w: v * idx.idf[w] for w, v in asked.items() if w in idx.idf}
    page, hits, example, named = defaultdict(float), defaultdict(float), {}, {}
    if known:
        best = sum(v for w, v in known.items() if asked[w] == 1.0) or sum(known.values())
        for w, value in known.items():
            for i, n in idx.pages[w].items():
                page[i] += value * n / (n + 1.2 * (0.25 + 0.75 * idx.page_len[i] / idx.average)) / best
            for key in idx.examples[w]:
                hits[key] += value
        for (i, j), value in hits.items():
            example[i] = max(example.get(i, 0), value / best / (1 + 0.04 * idx.example_len[i, j]))
        for i in page:
            named[i] = sum(known.get(w, 0) for w in idx.names[i]) / best / max(1, len(idx.names[i]) / 2)
    return page, example, named, idx.meaning(text), hits


def search(text: str, system: str = "", limit: int = 5, idx: _Index = None, weights: dict = None) -> list:
    """The commands that fit a task best, each with its nearest documented examples."""
    idx, k = idx or index(), weights or WEIGHTS
    page, example, named, meaning, hits = signals(text, idx, k["related"])
    look = wants_to_look(text)
    ranked = []
    for i in set(page) | set(meaning):
        c = idx.commands[i]
        fit = _fits(c, system)
        if fit:
            if look is not None and idx.kind(i) is (not look):
                fit *= k["other_kind"]
            score = k["page"] * page.get(i, 0) + k["example"] * example.get(i, 0) + k["name"] * named.get(i, 0) + k["meaning"] * meaning.get(i, 0)
            ranked.append((fit * score * (1 + k["common_use"] * math.log1p(c.get("uses", 0)) + k["everyday"] * c.get("everyday", 0)), i))
    ranked.sort(key=lambda r: (-r[0], idx.commands[r[1]]["name"]))
    out = []
    for score, i in ranked[:limit]:
        c = idx.commands[i]
        order = sorted(range(len(c["examples"])), key=lambda j: -hits.get((i, j), 0) / (1 + 0.04 * idx.example_len[i, j]))
        shown = [{"task": c["examples"][j][0], "command": c["examples"][j][1], "effect": effect(c["examples"][j][1])} for j in order[:3]]
        out.append({"name": c["name"], "about": c["about"], "system": c["os"], "score": round(score, 3),
                    "examples": shown, "source": idx.sources[c["source"]]})
    return out


# ---- what a command line does ------------------------------------------------
# The label is information for people. It never allows anything: the backend's
# safety engine alone decides what may run. Unknown commands say so.
_DANGER = re.compile(
    r"(?i)(\brm\s+(-\S+\s+)*-\S*[rf]|\bmkfs|\bwipefs\b|\bdd\b.*\bof=|\bshred\b|>\s*/dev/(sd|nvme|vd|disk)|\b(fdisk|parted|sgdisk|sfdisk)\b(?!.*\s-l)"
    r"|\b(lv|vg|pv)remove\b|\bkubeadm\s+reset|\bkubectl\s+(delete|drain)|\bkubectl\s+replace\b.*--force|\bhelm\s+(uninstall|delete)"
    r"|\b(docker|podman)\s+(system|volume|image|container)\s+(prune|rm)|\bfind\b.*\s-delete|\bfind\b.*-exec\s+rm\b|\buserdel\b|\biptables\s+(-F|--flush)"
    r"|\b(shutdown|reboot|poweroff|halt)\b|\bsystemctl\s+(reboot|poweroff|halt|isolate)|\binit\s+[06]\b"
    r"|\b(Format|Clear|Remove|Uninstall|Reset|Initialize|Restart|Stop)-(Volume|Disk|Partition|Item|Computer|VM|AD\w+|WindowsFeature|PhysicalDisk|VirtualDisk|Cluster\w*|Website)\b"
    r"|\bRemove-\w+|\bUninstall-\w+|\bdiskpart\b|\bformat\s+[a-z]:|\b(del|erase|rd|rmdir)\s+/s|\breg\s+delete|\bcipher\s+/w|\bbcdedit\b\s+/|\bvssadmin\s+delete)")
_READ_VERBS = {"get", "test", "show", "find", "select", "measure", "resolve", "compare", "search", "where", "sort", "group", "read", "trace", "convertfrom", "convertto"}
_VIEWS = {"out-null", "out-string", "out-host", "format-table", "format-list", "format-wide", "format-custom", "format-hex"}
_READ = set("""ls cat less more head tail grep egrep zgrep df du free ps top htop ss netstat lsof ip-show id who whoami w last uptime uname
 lscpu lsblk lsmod lspci lsusb blkid stat file wc sort uniq cut which whereis type dig nslookup host getent ping traceroute tracepath mtr
 journalctl dmesg getenforce sestatus findmnt nproc vmstat iostat pidstat sar env printenv pwd date history diff cmp md5sum sha256sum strings
 systeminfo tasklist ipconfig findstr whoami hostname gpresult driverquery ver tracert pathping quser""".split())
_READ_SUB = {
    "kubectl": {"get", "describe", "events", "logs", "top", "explain", "version", "api-resources", "api-versions", "cluster-info", "diff"},
    "systemctl": {"status", "show", "cat", "list-units", "list-unit-files", "is-active", "is-enabled", "is-failed", "list-timers", "list-dependencies"},
    "docker": {"ps", "logs", "inspect", "images", "stats", "top", "version", "info", "port", "diff", "history"},
    "helm": {"list", "ls", "status", "get", "history", "search", "show", "template", "version"},
    "ip": {"a", "addr", "address", "r", "route", "link", "neigh"}, "crictl": {"ps", "logs", "inspect", "images", "info", "pods", "stats"},
    "rpm": {"-q", "-qa", "-qf", "-qi", "-ql", "-V"}, "dpkg": {"-l", "-L", "-S", "-s"}, "git": {"status", "log", "diff", "show", "blame"},
    "firewall-cmd": {"--list-all", "--state", "--get-active-zones", "--list-ports", "--list-services"}, "sysctl": {"-a", "-n"},
    "timedatectl": {"status", "show", "list-timezones"}, "hostnamectl": {"status"}, "sc": {"query", "queryex", "qc"}, "reg": {"query"},
}
_READ_SUB["podman"] = _READ_SUB["docker"]
_WRITES = re.compile(r"(?<![0-9&=-])>{1,2}(?!\s*(/dev/null|&|\$null))|\btee\b|\b-(delete|exec|ok)\b|--vacuum|--rotate|--clear|\s-w\b|\|\s*(sh|bash|iex|xargs)\b|\$\(|`|\)?\.\w+\(")
_IP_CHANGE = re.compile(r"\bip\s+\S+\s+(add|del|delete|set|flush|replace|change)\b|\bdmesg\s+(-c|-C|--clear)|\bdate\s+(-s|--set|\d)|\bhistory\s+-[acdnrsw]|\bhostname\s+[^-\s|]|\bipconfig\s+/(release|renew|flushdns|registerdns)")


def _program(part: str) -> tuple:
    """(program, arguments) of one simple command, without sudo, env values and the like."""
    try:
        parts = shlex.split(part, posix=True)
    except ValueError:
        parts = part.split()
    while parts and (parts[0] in {"sudo", "nohup", "time", "env", "exec", "&", "then", "do", "!"} or re.fullmatch(r"[A-Za-z_]\w*=.*", parts[0])):
        wrapper = parts.pop(0)
        while wrapper == "sudo" and parts and parts[0].startswith("-"):
            parts = parts[2:] if parts[0] in {"-u", "-g"} else parts[1:]
    if not parts:
        return "", []
    name = re.split(r"[\\/]", parts[0])[-1]
    return re.sub(r"(?i)\.exe$", "", name), parts[1:]


def split_line(line: str) -> list:
    """Splits at | ; && || and new lines outside quotes and brackets."""
    parts, start, quote, depth, i = [], 0, "", 0, 0
    while i < len(line):
        ch = line[i]
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch in "({":
            depth += 1
        elif ch in ")}":
            depth = max(0, depth - 1)
        elif depth == 0 and ch in "|;\n" or (depth == 0 and line.startswith("&&", i)):
            parts.append(line[start:i])
            i += 1 if line[i:i + 2] in ("||", "&&") else 0
            start = i + 1
        elif depth == 0 and ch == "&" and line[start:i].strip() and line[i - 1] not in "><" and line[i + 1:i + 2] != ">":
            parts.append(line[start:i])         # "a & b": both run; not 2>&1, &>file or PowerShell's leading call operator
            start = i + 1
        i += 1
    parts.append(line[start:])
    return [p.strip() for p in parts if p.strip()]


def effect(line: str) -> str:
    """danger = can destroy data or stop the machine; change = changes something; read = only looks; unknown."""
    if _DANGER.search(line):
        return "danger"
    if _WRITES.search(line) or _IP_CHANGE.search(line):
        return "change"
    parts = split_line(line)
    kinds = []
    for part in parts:
        name, args = _program(part)
        low = name.lower()
        verb = low.split("-")[0] if re.fullmatch(r"[a-z]+-[a-z]\w*", low) and name[:1].isupper() else ""
        if low == "sort" and any(re.match(r"-[a-zA-Z]*o|--output", a) for a in args):
            kinds.append("change")
        elif low == "kubectl" and args[:1] == ["auth"]:
            kinds.append("read" if args[1:2] in (["can-i"], ["whoami"]) else "change")
        elif verb:
            kinds.append("read" if verb in _READ_VERBS or low in _VIEWS else "change")
        elif low in _READ:
            kinds.append("read")
        elif low in _READ_SUB:
            sub = next((a for a in args if a in _READ_SUB[low]), None)
            first = next((a for a in args if not a.startswith("-")), None)
            kinds.append("read" if sub and (first in (sub, None) or sub.startswith("-") or args[0] == sub) else "change")
        else:
            kinds.append("unknown")
    if not kinds:
        return "unknown"
    return "change" if "change" in kinds else "unknown" if "unknown" in kinds else "read"


def _lookup(idx: _Index, name: str, args: list) -> dict | None:
    """The most exact page: 'kubectl rollout' before 'kubectl'."""
    plain = [a for a in args if not a.startswith("-")]
    for size in (2, 1, 0):
        found = idx.by_name.get(" ".join([name, *plain[:size]]).lower())
        if found and len(plain) >= size:
            return idx.commands[found[0]]
    alias = idx.aliases.get(name.lower())
    return idx.commands[idx.by_name[alias.lower()][0]] if alias and alias.lower() in idx.by_name else None


def explain(line: str, idx: _Index = None) -> dict:
    """Each command of the line: what it is, its nearest documented use, and mistakes that can be proven."""
    idx = idx or index()
    steps, problems = [], []
    for part in split_line(line)[:20]:
        name, args = _program(part)
        page = _lookup(idx, name, args) if name else None
        step = {"command": part, "name": page["name"] if page else name, "about": page["about"] if page else "", "known": bool(page),
                "effect": effect(part), "similar": None, "source": idx.sources[page["source"]] if page else None}
        if page:
            mine = set(re.findall(r"[\w-]{2,}", part.lower())) - {name.lower()}
            scored = [(len(mine & set(re.findall(r"[\w-]{2,}", cmd.lower()))), -j) for j, (_, cmd) in enumerate(page["examples"])]
            if scored and max(scored)[0]:
                task, cmd = page["examples"][-max(scored)[1]]
                step["similar"] = {"task": task, "command": cmd}
            problems += _parameter_problems(page, part)
        steps.append(step)
    return {"effect": effect(line), "steps": steps, "problems": problems}


_COMMON = "verbose debug erroraction warningaction informationaction errorvariable warningvariable informationvariable outvariable outbuffer pipelinevariable whatif confirm ea wa ia ev wv iv ov ob pv vb db wi cf usetransaction usetx progressaction".split()


def _parameter_problems(page: dict, part: str) -> list:
    """PowerShell only: a parameter the cmdlet does not have. Prefixes are allowed, as in PowerShell."""
    known = page.get("params")
    if not known:
        return []
    bare = re.sub(r"'[^']*'|\"[^\"]*\"", " '' ", part)
    while re.search(r"[({][^(){}]*[)}]", bare):
        bare = re.sub(r"[({][^(){}]*[)}]", " _ ", bare)
    allowed = [p.lower() for p in known] + _COMMON
    out = []
    for used in re.findall(r"(?<=\s)-([A-Za-z]\w*)", bare):
        if not any(p.startswith(used.lower()) for p in allowed) and used.lower() not in (
                "eq ne gt lt ge le like notlike match notmatch contains notcontains in notin and or not is isnot as f replace split join".split()):
            out.append({"command": page["name"], "parameter": used, "message": f"{page['name']} has no parameter -{used} in the Windows Server 2019 documentation"})
    return out


def spaced(name: str) -> str:
    return _CAMEL.sub(" ", name).replace("-", " ")


def pieces(text: str, vocab: dict) -> list:
    """Splits a question into the word pieces the vectors were trained on (WordPiece, lower case)."""
    out = []
    for word in re.findall(r"[a-z0-9]+|[^\sa-z0-9]", str(text or "").lower())[:200]:
        if word in _STOP:
            continue
        at, found = 0, []
        while at < len(word):
            for end in range(len(word), at, -1):
                piece = ("##" if at else "") + word[at:end]
                if piece in vocab:
                    found.append(vocab[piece])
                    at = end
                    break
            else:
                found = []
                break
        out += found
    return out
