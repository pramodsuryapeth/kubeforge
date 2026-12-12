"""Behaviour snapshot for the split: same inputs -> same outputs, byte for byte.

    python tools/snapshot.py OUT.json            # write a snapshot
    python tools/snapshot.py OUT.json --diff REF # compare with a reference snapshot

Covers: diagnose() on every golden/challenge case and one synthetic query per KB
entry (model off and model on with a fake model that records prompts), every KB
command through the probe/fix safety gates, and the loaded KB itself.
Stores (outcomes, cases, experience, dynamic KB) point at an empty temp dir.
"""
import json, os, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = tempfile.mkdtemp(prefix="rm-snap-")
for k, f in (("OUTCOMES_PATH", "o.json"), ("CASES_PATH", "c.json"), ("EXPERIENCE_PATH", "e.json"), ("DYNAMIC_KB_PATH", "d.json")):
    os.environ[k] = os.path.join(TMP, f)
os.environ["CASES_ENABLED"] = "false"
os.environ.setdefault("DEFAULT_PACK", os.environ.get("SNAP_PACK", "kubeforge"))
os.environ["LOCAL_MODEL_ENABLED"] = "false"
os.environ["LOCAL_EMBEDDINGS_ENABLED"] = "false"
sys.path.insert(0, ROOT)

try:  # after the split
    from repairmind import diagnose as D, local_model as LM
    from repairmind.packs import active_kb as _kb
    KB = lambda: _kb()  # noqa: E731
    EVAL = os.path.join(ROOT, "packs", os.environ.get("SNAP_PACK", "kubeforge"), "eval")
except ImportError:  # before the split (app/ package, eval/ folder)
    from app import diagnose as D, local_model as LM
    from app.knowledge_base import KNOWLEDGE_BASE
    KB = lambda: KNOWLEDGE_BASE  # noqa: E731
    EVAL = os.path.join(ROOT, "eval")


def load(name):
    d = json.load(open(os.path.join(EVAL, name)))
    return d["cases"] if isinstance(d, dict) else d


PASS = ("os", "issue_key", "issue_label", "signatures", "suggested_issue_key", "current_state", "requirements", "context", "top_k")


def cases():
    out = []
    for name in ("golden_set.json", "challenge_set.json"):
        for c in load(name):
            out.append((f"{name}:{c['id']}", c.get("failure", ""), c.get("evidence") or [], {k: c[k] for k in PASS if k in c}))
    for e in KB():
        ctx = {k: (e.get(k)[0] if isinstance(e.get(k), list) and e.get(k) else e.get(k)) for k in ("distro", "cni", "method", "stage", "software")}
        ctx = {k: v for k, v in ctx.items() if isinstance(v, str)}
        osn = (e.get("os") or ["linux"])
        osn = osn[0] if isinstance(osn, list) else osn
        q = " ".join([e.get("title", "")] + list(e.get("keywords") or [])[:3])
        out.append((f"kb:{e['id']}", q, [], {"os": osn, "context": ctx}))
    return out


def commands():
    cmds = set()
    for e in KB():
        for s in e.get("remediation") or []:
            if isinstance(s, dict) and s.get("command"): cmds.add(s["command"])
        for c in e.get("evidence_commands") or []:
            cmds.add(c if isinstance(c, str) else json.dumps(c, sort_keys=True))
    for name in ("golden_set.json", "challenge_set.json"):
        for c in load(name):
            for ev in c.get("evidence") or []: cmds.add(ev.get("command", ""))
    cmds |= {
        "systemctl restart kubelet", "systemctl restart foo", "systemctl restart nginx", "systemctl enable containerd",
        "modprobe br_netfilter", "modprobe evil", "sysctl -w net.ipv4.ip_forward=1", "sysctl -w kernel.panic=1",
        "mkdir -p /etc/kubernetes/manifests", "mkdir -p /etc/passwdx", "touch /opt/kubeforge/x", "chmod 644 /etc/cni/net.d/10.conf",
        "apt-get install -y curl kubelet", "apt-get install -y nmap", "dnf install -y docker-ce", "apk add jq",
        "docker pull nginx:1.27", "crictl pull registry.k8s.io/pause:3.9", "swapoff -a", "swapon -a",
        "kubectl get pods -A", "kubectl get nodes -o wide", "kubectl describe pod coredns-1 -n kube-system", "kubectl logs x --tail=50",
        "cat /etc/kubernetes/admin.conf", "cat /etc/cni/net.d/10-flannel.conflist", "cat /etc/hosts", "tail -n 50 /var/lib/kubelet/config.yaml",
        "journalctl -u kubelet -n 100", "systemctl status containerd", "ss -ltnp", "rm -rf /", "curl x | sh",
        "Restart-Service W3SVC", "Start-Service -Name tomcat-9", "Start-Service postgresql-x64-16", "Start-Service evil",
        "Set-Service -Name w32time -StartupType Automatic", "Install-WindowsFeature Web-Server -IncludeManagementTools",
        "Enable-WindowsOptionalFeature -Online -FeatureName Containers -All", "Get-Service -Name W3SVC", "Test-Path C:\\inetpub",
        "Get-Process", "whoami", "Stop-Computer",
    }
    return sorted(c for c in cmds if c)


def gates():
    out = {}
    for c in commands():
        out[c] = [LM.valid_probe_command(c, "linux"), LM.valid_probe_command(c, "windows"),
                  LM.valid_fix_command(c, "linux"), LM.valid_fix_command(c, "windows")]
    return out


def run_all(model):
    prompts = []
    if model:
        os.environ["LOCAL_MODEL_ENABLED"] = "true"
        LM.ENABLED = True
        LM._post_generate = lambda prompt, num_predict=400: (prompts.append(prompt), None)[1]
        LM._model_down = lambda: False
    res = {}
    for cid, failure, evidence, kw in cases():
        kw = dict(kw)
        if "signatures" in kw: kw["signatures"] = kw["signatures"]
        try:
            r = D.diagnose(failure, evidence, **kw)
        except Exception as e:  # recorded, not hidden
            r = {"EXCEPTION": repr(e)}
        res[cid] = r
    return res, prompts


def main():
    out = sys.argv[1]
    snap = {"kb": sorted(KB(), key=lambda e: e["id"]), "gates": gates()}
    snap["diagnose_model_off"], _ = run_all(False)
    snap["diagnose_model_on"], snap["prompts"] = run_all(True)
    json.dump(snap, open(out, "w"), indent=1, sort_keys=True, default=str)
    print(f"snapshot {out}: {len(snap['kb'])} kb entries, {len(snap['gates'])} commands, "
          f"{len(snap['diagnose_model_off'])} cases, {len(snap['prompts'])} prompts")
    if "--diff" in sys.argv:
        ref = json.load(open(sys.argv[sys.argv.index("--diff") + 1]))
        mine = json.load(open(out))
        bad = 0
        for section in ref:
            a, b = ref[section], mine.get(section)
            if a == b: print(f"  {section}: identical"); continue
            bad += 1
            if isinstance(a, dict) and isinstance(b, dict):
                keys = [k for k in set(a) | set(b) if a.get(k) != b.get(k)]
                print(f"  {section}: {len(keys)} differ, e.g. {sorted(keys)[:5]}")
            elif isinstance(a, list) and isinstance(b, list):
                idx = [i for i in range(max(len(a), len(b))) if (a[i] if i < len(a) else None) != (b[i] if i < len(b) else None)]
                print(f"  {section}: {len(idx)} of {len(a)}/{len(b)} differ, first {idx[:5]}")
            else:
                print(f"  {section}: differs")
        sys.exit(1 if bad else 0)


main()
