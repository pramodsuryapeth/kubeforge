#!/usr/bin/env python3
"""
Trains word and command vectors: which command answers which question. Needs torch (training only).

  python3 learn_vectors.py DATA_DIR OUT.npz [--epochs N]

Start: potion-base-8M (MIT, 30 MB word vectors, no chat model). Training pairs: the documented tasks of every command
in our catalogue plus the second wording of the Kaggle kubectl requests. The practice questions pick the round to keep.
"""
import csv, glob, json, random, re, struct, sys
from collections import defaultdict
from pathlib import Path
import numpy as np, torch
import torch.nn.functional as F
import train as T
C = T.C
data, out = Path(sys.argv[1]), sys.argv[2]
epochs = int(sys.argv[sys.argv.index("--epochs") + 1]) if "--epochs" in sys.argv else 8
torch.manual_seed(1); random.seed(1); torch.set_num_threads(6)

raw = open(data / "vectors/model.safetensors", "rb").read()
n = struct.unpack("<Q", raw[:8])[0]
base = np.frombuffer(raw[8 + n:], "<f4").reshape(29528, 256).copy()
vocab = json.load(open(data / "vectors/tokenizer.json"))["model"]["vocab"]
pieces = C.pieces
idx = C.index(); N = len(idx.commands)
rows = []                                             # (tokens, command, weight)
def add(text, i):
    t = pieces(text, vocab)
    if t: rows.append((t[:40], i))
names = {}
for i, c in enumerate(idx.commands):
    names.setdefault(c["name"].lower(), i)
    add(c["about"], i); add(C.spaced(c["name"]), i)
    for t, _ in c["examples"]: add(t, i)
start = len(rows)
kub = [r for r in csv.DictReader(open(glob.glob(f"{data}/kaggle/thedevastator*/train.csv")[0])) if r["command"].startswith("kubectl ")]
random.shuffle(kub); per = defaultdict(int)
for r in kub:
    i = names.get(" ".join(r["command"].split()[:2]).lower())
    if i is not None and per[i] < 60: per[i] += 1; add(r["question"], i)
print(len(rows), "training questions for", N, "commands")

def bag(batch, drop=0.0):
    flat, offs = [], []
    for t in batch:
        offs.append(len(flat))
        keep = [x for x in t if random.random() >= drop] or t[:1]
        flat += keep
    return torch.tensor(flat), torch.tensor(offs)

E = torch.nn.EmbeddingBag.from_pretrained(torch.tensor(base), freeze=False, mode="mean")
with torch.no_grad():
    W = torch.zeros(N, 256)
    for k in range(0, start, 4096):
        part = rows[k:min(start, k + 4096)]
        W.index_add_(0, torch.tensor([i for _, i in part]), F.normalize(E(*bag([t for t, _ in part])), dim=1))
    W = F.normalize(W, dim=1)
W0 = W.clone(); W = torch.nn.Parameter(W)
fits = {s: np.array([C._fits(c, s) for c in idx.commands]) for s in C.SYSTEMS}
sets = [("practice", T.questions("practice_questions.txt")), ("kaggle practice", T.kaggle_linux(data, "final_train", 240, idx))]

def test(tag):
    line, total = [], 0
    with torch.no_grad():
        w = F.normalize(W, dim=1).numpy()
        for name, qs in sets:
            q = F.normalize(E(*bag([pieces(x[1], vocab) for x in qs])), dim=1).numpy() @ w.T
            top = [0, 0, 0]
            for r, (system, _, ok) in zip(q, qs):
                best = np.argsort(-(r * fits[system]))[:5]
                p = next((k for k, i in enumerate(best) if T.right(idx.commands[i]["name"], ok)), 9)
                top = [top[0] + (p < 1), top[1] + (p < 3), top[2] + (p < 5)]
            total += (top[0] + top[1]) / len(qs); line.append(f"{name} " + "/".join(f"{x/len(qs):.0%}" for x in top))
    print(f"{tag:8}", " | ".join(line), flush=True)
    return total

best = test("start")
keep = (E.weight.detach().clone(), W.detach().clone())
opt = torch.optim.Adam([{"params": E.parameters(), "lr": 1e-3}, {"params": [W], "lr": 1e-3}])
for epoch in range(epochs):
    random.shuffle(rows); loss_sum = 0
    for k in range(0, len(rows), 512):
        part = rows[k:k + 512]
        q = F.normalize(E(*bag([t for t, _ in part], .25)), dim=1)
        w = F.normalize(W, dim=1)
        loss = F.cross_entropy(q @ w.T * 20, torch.tensor([i for _, i in part]), label_smoothing=.1) + 20 * ((w - W0) ** 2).sum(1).mean()
        opt.zero_grad(); loss.backward(); opt.step(); loss_sum += float(loss.detach())
    v = test(f"round {epoch+1}")
    if v > best: best = v; keep = (E.weight.detach().clone(), W.detach().clone())
e, w = keep[0].numpy(), F.normalize(keep[1], dim=1).numpy()
# Whole numbers -127..127 instead of 32-bit fractions: 4 times smaller, same answers.
def small(m):
    top = np.abs(m).max(1, keepdims=True) + 1e-9
    return np.round(m / top * 127).astype("int8"), (top / 127).astype("float32").ravel()
tok, scale = small(e); com, _ = small(w)
words_ = sorted(vocab, key=vocab.get); assert [vocab[x] for x in words_] == list(range(len(words_)))
np.savez_compressed(out, tokens=tok, scale=scale, commands=com, vocab=np.frombuffer("\n".join(words_).encode(), "uint8"))
print("kept", round(best, 3))
