# RepairMind

Evidence-based diagnosis, remediation planning and learning for software
installation and operations failures — for **any** software, through pluggable
**domain packs**.

RepairMind started as the AI service inside KubeForge. The engine is now
product-neutral; everything about one kind of software lives in a pack:

| Engine (`repairmind/`) — same for every pack | Pack (`packs/<name>/`) — one per domain |
|---|---|
| Hybrid retrieval: BM25 + exact error phrases + context fit + outcome history | Knowledge base: failure patterns, root causes, fixes, probes, procedures |
| Bounded high-level reasoning, abstention when evidence is weak | Context fields (e.g. `distro/cni/method/stage/software`, or `engine/version/stage`) |
| Learning loop: outcomes, verified cases, experience memory, approval-gated dynamic KB | Boundary field (hard filter) and companion rules |
| Safety gates: generic command grammar, secret/path/destructive checks | Safety policy: allowed services, packages, sysctls, modules, paths, extra read-only probes |
| Optional local model (Ollama) planner, investigator and reviewer | Prompt persona, product name, probe example |
| Request-scoped tenant config, per-tenant and per-pack data files | Golden / challenge eval sets |

Bundled packs:

- **`kubeforge`** — Kubernetes node readiness, cluster installs (kubeadm, RKE2,
  Kubespray), software installs and Kerberos/AD on Linux and Windows (276 entries).
- **`databases`** — a small example pack (PostgreSQL, MySQL/MariaDB, Redis,
  MongoDB) that shows a new domain needs only data, no code.

## Run

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt pytest
DEFAULT_PACK=kubeforge .venv/bin/uvicorn repairmind.main:app --port 8000
```

Docker:

```bash
docker build -t repairmind .
docker run -p 8000:8000 -e DEFAULT_PACK=kubeforge -v repairmind-data:/data repairmind
# your own packs, no rebuild:  -v /path/to/my-packs:/srv/packs
```

With more than one pack installed, `DEFAULT_PACK` is required (the service
refuses to start without it, rather than guess).

## API

Every request may carry `"pack": "<name>"`; without it the default pack is used,
so existing clients keep working unchanged.

| Endpoint | Purpose |
|---|---|
| `POST /diagnose` | failure text + evidence + context → root cause, plan, confidence, risk |
| `POST /probe` | model-written read-only probes, validated against the pack's policy |
| `POST /feedback`, `/experience`, `/cases` | verified outcomes feed the learning loop |
| `GET/POST /dynamic-kb…` | admin-token approval flow for learned fixes |
| `GET /packs` | installed packs and the default |
| `GET /knowledge?pack=`, `/stats?pack=`, `/health?pack=` | per-pack views |

`/diagnose` example for the databases pack:

```json
{"pack": "databases", "os": "linux",
 "failure_info": "mariadbd will not start",
 "evidence": [{"command": "journalctl -u mariadb",
               "stderr": "error while loading shared libraries: libaio.so.1: cannot open shared object file"}],
 "context": {"engine": "mysql"}}
```

Older KubeForge clients may still send `kubernetes_requirements`; it is accepted
as `requirements`.

## Add a pack

See [docs/PACKS.md](docs/PACKS.md). In short: create `packs/<name>/pack.json`
and `packs/<name>/kb/*.json`, add an eval set, and check it:

```bash
PACK=<name> .venv/bin/python scripts/evaluate_golden_set.py
```

## Data files

Learning data (`OUTCOMES_PATH`, `CASES_PATH`, `EXPERIENCE_PATH`,
`DYNAMIC_KB_PATH`) is kept per pack: `pack-<name>-<file>` next to the configured
path (and per tenant: `tenant-<id>-…`). A pack can set `"store_prefix": ""` to
keep plain file names; the `kubeforge` pack does, so an existing KubeForge
deployment keeps its learned data.

## Tests and regression proof

```bash
.venv/bin/python -m pytest -q                       # engine + kubeforge + multi-pack tests
.venv/bin/python scripts/evaluate_golden_set.py      # kubeforge golden set
.venv/bin/python scripts/evaluate_challenge_set.py   # kubeforge challenge set (tracked gaps)
PACK=databases .venv/bin/python scripts/evaluate_golden_set.py
.venv/bin/python tools/snapshot.py OUT.json --diff REF.json   # byte-level behaviour comparison
```

The split from KubeForge was verified with `tools/snapshot.py`: for 338
diagnose cases (model off and with a recording fake model), 366 commands through
the safety gates, all 196 model prompts and the loaded KB, the output is
identical to the original KubeForge `ai-service`.

`tests/test_diagnose.py` has one test that reads a KubeForge install script; it
runs when the KubeForge repo is found (`KUBEFORGE_DIR`, default: the repo that contains
this `repairmind/` folder)
and is skipped otherwise.
