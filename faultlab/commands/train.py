#!/usr/bin/env python3
"""
Trains the command search. Needs numpy + scipy (only here; the service itself needs neither).

  python3 train.py relations DATA_DIR OUT.json   learns which words mean nearly the same, from the shippable sources only
  python3 train.py weights DATA_DIR              chooses ranking weights on the practice questions
  python3 train.py score DATA_DIR [--hidden]     right command first / in the first 3 / in the first 5
DATA_DIR holds the downloads. The Kaggle set "Natural Language to Linux Commands" comes partly from NL2Bash (GPL), so it is
only used to measure; nothing from it is shipped.
"""
import csv, glob, json, random, re, sys
from collections import Counter, defaultdict
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "ai-service"))
import importlib.util
spec = importlib.util.spec_from_file_location("commands", HERE.parents[1] / "ai-service/app/commands.py")
C = importlib.util.module_from_spec(spec); spec.loader.exec_module(C)


def questions(name):
    out = []
    for line in (HERE / name).read_text().splitlines():
        if line.strip() and not line.startswith("#"):
            system, q, ok = [x.strip() for x in line.split("|", 2)]
            out.append((system, q, {o.strip().lower() for o in (ok.split("|") if system == "kubernetes" else ok.split())}))
    return out


def kaggle_linux(data, part, count, idx):
    """Independent questions written by other people. Those that are copied tldr lines are left out: the search already holds them."""
    known = {" ".join(C.words(t)) for c in idx.commands for t, _ in c["examples"]}
    programs = {c["name"].lower().split()[0] for c in idx.commands}
    rows = [json.loads(x) for x in open(glob.glob(f"{data}/kaggle/shinchanff*/{part}.jsonl")[0])]
    random.Random(5).shuffle(rows)
    out, per = [], Counter()
    for r in rows:
        name = C._program(r["cmd"].strip("` "))[0].lower()
        if name not in programs or " ".join(C.words(r["nl"])) in known or not 4 <= len(r["nl"].split()) <= 25 or per[name] >= count // 12:
            continue
        per[name] += 1
        out.append(("linux", r["nl"], {name}))
        if len(out) == count: break
    return out


def right(name, ok):
    name = name.lower()
    return name in ok or name.split()[0] in ok


def score(rows, idx, weights=None):
    top = [0, 0, 0]; missed = []
    for system, q, ok in rows:
        got = [r["name"] for r in C.search(q, system, 5, idx, weights)]
        place = next((i for i, n in enumerate(got) if right(n, ok)), 9)
        top[0] += place < 1; top[1] += place < 3; top[2] += place < 5
        if place > 2: missed.append((system, q, sorted(ok)[:2], got[:3]))
    return top, missed


def relations(data, out):
    import numpy as np
    from scipy.sparse import csr_matrix, diags
    from scipy.sparse.linalg import svds
    idx = C.index()
    docs = []
    for c in idx.commands:
        docs.append(C.words(c["name"] + " " + c["about"]) * 2)
        for t, cmd in c["examples"]:
            docs.append(C.words(t) + C.words(c["name"]))
    for r in csv.DictReader(open(glob.glob(f"{data}/kaggle/thedevastator*/train.csv")[0])):   # the same request in two wordings
        docs.append(C.words(r["objective"]) + C.words(r["question"]))
    seen = Counter(w for d in docs for w in set(d))
    vocab = [w for w, n in seen.items() if n >= 8 and not w.isdigit() and len(w) > 2]
    at = {w: i for i, w in enumerate(vocab)}
    pairs = Counter()
    for d in docs:
        d = sorted({at[w] for w in d if w in at})[:40]
        for i in d:
            for j in d:
                if i != j: pairs[i, j] += 1 / len(d)
    n = len(vocab); r, c = zip(*pairs); m = csr_matrix((list(pairs.values()), (r, c)), shape=(n, n))
    total = m.sum(); row = np.asarray(m.sum(1)).ravel(); ctx = row ** .75; ctx /= ctx.sum()
    m = m.tocoo(); v = np.log(m.data / (row[m.row] * ctx[m.col])); keep = v > 0
    u, s, _ = svds(csr_matrix((v[keep], (m.row[keep], m.col[keep])), shape=(n, n)), k=160, random_state=1)
    x = u * np.sqrt(s); x /= np.linalg.norm(x, axis=1, keepdims=True) + 1e-9
    sim = x @ x.T; np.fill_diagonal(sim, 0)
    rel = {}
    for i, w in enumerate(vocab):
        best = [(vocab[j], round(float(sim[i, j]), 2)) for j in np.argsort(-sim[i])[:4] if sim[i, j] >= .5]
        if best: rel[w] = best
    Path(out).write_text(json.dumps(rel, sort_keys=True))
    print(len(vocab), "words,", len(rel), "with relations")
    for w in "restart reboot folder firewall uninstall disk port certificate user delete".split(): print(" ", w, rel.get(C.stem(w)))


def tune(data, idx):
    """All signals once per question, then 40 000 mixes are compared in seconds."""
    import numpy as np
    groups = []
    for rows in (questions("practice_questions.txt"), kaggle_linux(data, "final_train", 240, idx)):
        items = []
        for system, q, ok in rows:
            look = C.wants_to_look(q)
            page, ex, name, mean, _ = C.signals(q, idx, 0.0)
            ids = [i for i in set(page) | set(mean) if C._fits(idx.commands[i], system)]
            f = np.array([[page.get(i, 0), ex.get(i, 0), name.get(i, 0), mean.get(i, 0)] for i in ids], "float32")
            c = [idx.commands[i] for i in ids]
            extra = np.array([[np.log1p(x["uses"]), x["everyday"], C._fits(x, system) < 1, look is not None and idx.kind(i) is (not look)] for i, x in zip(ids, c)], "float32")
            items.append((f, extra, np.array([right(x["name"], ok) for x in c])))
        groups.append(items)
    def value(k):
        total = 0
        for items, share in zip(groups, (2, 1)):
            got = 0.0
            for f, e, good in items:
                s = (f @ k[:4]) * (1 + k[4] * e[:, 0] + k[5] * e[:, 1]) * np.where(e[:, 2] > 0, k[6], 1) * np.where(e[:, 3] > 0, k[7], 1)
                if good.any():
                    rank = int((s > s[good].max()).sum()); got += 1 / (1 + rank) if rank < 10 else 0
            total += share * got / len(items)
        return total / 3
    names = ["page", "example", "name", "meaning", "common_use", "everyday", "shared", "other_kind"]
    rnd = np.random.default_rng(2); best = np.array([C.WEIGHTS[n] for n in names]); top = value(best); print("start", round(top, 4))
    import time; t = time.time(); step = 0
    while time.time() - t < 45:
        step += 1
        k = best.copy(); pick = rnd.integers(0, 8, 2); k[pick] = k[pick] * rnd.choice([.5, .8, 1.25, 2], 2) + rnd.choice([0, 0, .1], 2); k[6:] = np.minimum(1, k[6:])
        v = value(k)
        if v > top + 1e-6: top, best = v, k
    print("after", step, "tries", round(top, 4), {n: round(float(x), 3) for n, x in zip(names, best)})


def main():
    mode, data = sys.argv[1], sys.argv[2]
    if mode == "relations": return relations(data, sys.argv[3])
    idx = C.index()
    if mode == "weights": return tune(data, idx)
    sets = {"practice": questions("practice_questions.txt"), "kaggle practice": kaggle_linux(data, "final_train", 240, idx)}
    if "--hidden" in sys.argv:
        hid = questions("hidden_questions.txt")
        sets = {**{f"hidden {s}": [q for q in hid if q[0] == s] for s in C.SYSTEMS}, "hidden all": hid, "kaggle test (other people's questions)": kaggle_linux(data, "final_test", 500, idx)}
    for name, rows in sets.items():
        top, missed = score(rows, idx)
        print(f"{name:42} {len(rows):4}  first {top[0]:4} ({top[0]/len(rows):.0%})  in 3 {top[1]:4} ({top[1]/len(rows):.0%})  in 5 {top[2]:4} ({top[2]/len(rows):.0%})")
        if "-v" in sys.argv:
            for x in missed[:45]: print("    ", *x)
if __name__ == "__main__":
    main()
