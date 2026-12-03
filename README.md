# KubeForge

**A self-hosted workspace for building and verifying infrastructure.**

KubeForge takes a list of Linux and Windows hosts and turns them into a **Kubernetes cluster**, a **Kerberos domain**, or a set of **installed and verified software**. It connects from the backend over real SSH or WinRM — no agent is installed on your machines and no cloud LLM is involved.

**Documentation:** <https://pramodsuryapeth.github.io/kubeforge/><br>
**Repository:** <https://github.com/pramodsuryapeth/kubeforge>

---

## What KubeForge supports

| Project type | What it does | Host roles | Host operating systems | Typical workflow |
| --- | --- | --- | --- | --- |
| **Kubernetes** | Provisions a cluster and verifies nodes, networking and workloads | Control Plane, Worker | Linux | Check Connection → Discover → Start Setup → Verify |
| **Kerberos** | Promotes a Windows domain controller and prepares Linux workers | DC, Worker | Windows DC + Linux workers | Check Connection → Discover → Start Setup → Verify |
| **Software** | Installs, verifies and uninstalls products on individual hosts | Host | Linux or Windows (one OS per install batch) | Check Connection → Install → Verify / Uninstall |

Projects are private to the account that creates them. Each project keeps its own credentials references, hosts, connection snapshot, discovery result and installation records.

### Supported software

| Product | Linux | Windows |
| --- | :---: | :---: |
| Apache Tomcat | ✓ | ✓ |
| WildFly | ✓ | — |
| PostgreSQL | ✓ | — |
| MySQL | ✓ | — |
| Docker | ✓ | ✓ |
| NGINX | ✓ | ✓ |
| Harbor | ✓ | — |
| IIS | — | ✓ |

### Kubernetes provisioning options

| Method | Supported CNI plugins |
| --- | --- |
| RKE2 | Calico, Cilium, Flannel, Weave, Canal |
| kubeadm | Calico, Cilium, Flannel, Weave, Canal |
| Kubespray | Calico, Cilium, Flannel, Weave, Canal |

Each provisioning run validates the selected method/CNI pair and records it in the output. Post-setup checks verify nodes, DNS, pod health and service networking.

---

## Features

- **Encrypted credential Vault** — SSH passwords, SSH keys and WinRM credentials stored with AES-256-GCM, never returned to the browser after saving.
- **Connection snapshots** — Check Connection performs the live read once and saves the result on the project. Opening a project later is a database read, not a host scan.
- **Read-only discovery** — inspects hosts before Kubernetes or Kerberos setup.
- **Drift detection** — compares a later read-only discovery against an accepted baseline, records severity-scored changes in durable reports, and never contacts hosts just to open a page. Baseline acceptance uses the stored snapshot; it does not re-scan. A deterministic maintenance score cites its evidence instead of predicting a specific failure.
- **Structured approvals** — each paused fix is recorded as a durable, per-project approval with a stable plan digest, expiry, risk level and the deciding user. Approving replays the exact plan that was recorded; rejecting or expiring it never starts a job. A read-only pre-flight endpoint returns a go/no-go verdict from stored evidence only.
- **Signed template registry** — project templates and declarative workflow plugins. Bundled content ships with the app; an external registry is accepted only when its Ed25519 signature matches `KF_REGISTRY_PUBLIC_KEYS`. Plugin steps name bounded actions; the registry never carries executable code.
- **HMAC webhook notifications** — optional outbound endpoints receive bounded, secret-free JSON for approval and job/drift events. Each delivery is signed (`X-KubeForge-Signature: sha256=...`) over the timestamp and canonical body; a test button sends one to a chosen endpoint.
- **Software lifecycle** — prepare, install, inspect and uninstall; a failed uninstall stays retryable and a successful one removes only that product's files.
- **Automated repair** — a local AI service diagnoses failed steps from bounded evidence; a safety gate decides whether a fix is applied automatically or paused for approval.
- **Verifiable output** — streamed logs over SSE, install details, status files on the host, and an internal execution log used for rollback.
- **Project-scoped visibility** — software catalog and install records appear only in the project types where they apply.

---

## How it works

```text
 browser (React + Vite + Tailwind)
        │  /api
        ▼
 backend (Node.js + Express, :5000)
        ├── Vault (AES-256-GCM)      └── MongoDB (projects, users, snapshots)
        ├── SSH engine               ├── WinRM engine
        ├── repair harness           └── install orchestrator + SSE logs
        │   /diagnose /cases /feedback
        ▼
 ai-service (Python + FastAPI, :8000)
        ├── strict knowledge base
        ├── verified local cases
        └── optional local Ollama planner
```

- **frontend/** — dashboard, project pages, Vault, host drawer, and an in-app guide at `/docs`.
- **backend/** — APIs, SSH/WinRM transport, repair harness, safety gate, install orchestration and persistence.
- **ai-service/** — local retrieval engine with an optional Ollama-compatible planner; it falls back to deterministic results when the model is unavailable.

The browser only sends decisions. All commands are executed by the backend using the host credential selected in the project.

---

## Getting started

### Requirements

- Node.js 18+, Python 3.10+, MongoDB (local or Atlas).
- Linux hosts: SSH reachable from the backend, with sudo for key-based users.
- Windows hosts: WinRM HTTPS on 5986 and a local administrator account.
- Network access from the backend to host SSH/WinRM ports. KubeForge does not change firewall rules.
- Kubespray is downloaded automatically by the Compose `kubespray-init` service; no local checkout is needed. For a local (non-Compose) backend, clone Kubespray yourself and point `KUBESPRAY_PATH` at it.

### Docker Compose

```bash
cp .env.example .env
# Generate CREDENTIAL_ENCRYPTION_KEY:
openssl rand -hex 32
docker compose up -d --build
# Open http://localhost:8080
```

On first start the one-shot `kubespray-init` container clones a pinned Kubespray release into the `kubespray-data` volume and mounts it at `/kubespray` in the backend. `KUBESPRAY_PATH=/kubespray` is already set in `.env.example`, so Kubespray provisioning works straight after a clone. Pin a different release with `KUBESPRAY_VERSION` (default `v2.26.0`).

### Local development

```bash
# AI service
cd ai-service
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

# Backend
cd backend
cp .env.example .env
npm run generate-key
npm install
npm start                  # :5000

# Frontend
cd frontend
npm install
npm run dev                # http://localhost:5173
```

Set `MONGODB_URI`, `CREDENTIAL_ENCRYPTION_KEY`, a separate `JWT_SECRET` and, for Kerberos, `PUBLIC_BASE_URL` (an address reachable from the Windows DC). See `.env.example` for all options.

### First workflow

1. Add a credential in **Vault**.
2. Create a **Kubernetes**, **Kerberos** or **Software** project and add hosts with roles.
3. Run **Check Connection** on the hosts you want to use.
4. For Kubernetes or Kerberos, run **Discover**.
5. Start the setup or install action and watch the live output.
6. Review the result in the host rows, project panels and host drawer.

---

## Configuration

| Variable | Purpose |
| --- | --- |
| `CREDENTIAL_ENCRYPTION_KEY` | Required 64-hex-character key for credentials and install configs. Back it up; losing it makes stored secrets undecryptable. |
| `CREDENTIAL_KEY_PROVIDER`, `CREDENTIAL_ENCRYPTION_KEYS`, `CREDENTIAL_ACTIVE_KEY_ID` | Optional versioned key ring (`env`/`file`/`exec`). Rotate with `npm run keys:status` and `npm run keys:rotate -- --apply`. |
| `CREDENTIAL_KMS_COMMAND` | With `CREDENTIAL_KEY_PROVIDER=exec`, an operator-owned bridge command that prints a JSON key ring. No cloud SDK is bundled. |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME` | Optional OTLP/HTTP trace export. JSON access logs and Prometheus metrics are always local. |
| `KF_REGISTRY_DIR`, `KF_REGISTRY_PUBLIC_KEYS` | External signed template/plugin registry and its trusted Ed25519 public key(s). External registries fail closed without a valid signature. |
| `APPROVAL_TTL_HOURS` | How long a pending approval stays actionable before it expires (default `72`, max `8760`). Expired requests never auto-approve. |
| `WEBHOOK_TIMEOUT_MS`, `WEBHOOK_ALLOWED_HOSTS` | Outbound webhook timeout and an optional comma-separated host allowlist. Without a list, any non-metadata `http(s)` host is accepted. |
| `JWT_SECRET` | Required long random value used to sign sessions. Separate from `CREDENTIAL_ENCRYPTION_KEY`. Placeholder values are rejected. |
| `MONGODB_URI` | MongoDB connection string (Compose supplies its own). |
| `PUBLIC_BASE_URL` | HTTPS origin reachable from hosts for Kerberos callbacks. No trailing slash. |
| `KUBEFORGE_PORT` | Published web port for Compose (default `8080`). |
| `ALLOW_REGISTRATION` | Set `false` to close sign-ups. |
| `COOKIE_SECURE`, `SESSION_HOURS` | Cookie security and session lifetime. |
| `LOCAL_MODEL_ENABLED`, `LOCAL_MODEL`, `LOCAL_MODEL_TIMEOUT` | Optional local Ollama-compatible planner. |
| `DYNAMIC_INVESTIGATION_ENABLED`, `DYNAMIC_APPLY_ENABLED` | Let the local SLM write read-only probes and evidence-adaptive fix commands (both gated). Set `false` for retrieval-only planning. |
| `LOCAL_EMBEDDINGS_ENABLED`, `LOCAL_EMBEDDINGS_MODEL` | Optional semantic reranking. |
| `CASES_ENABLED`, `MAX_CASES` | Verified-outcome learning and its cap. |
| `DYNAMIC_KB_ENABLED`, `MAX_DYNAMIC_KB_ENTRIES` | Approval-gated dynamic repair knowledge and its cap. |
| `AI_ADMIN_TOKEN` | Shared secret for dynamic-knowledge review endpoints. Generate with `openssl rand -hex 24`. |
| `KNOWLEDGE_ADMIN_EMAILS` | Comma-separated accounts allowed to approve dynamic entries. Empty means any signed-in user. |
| `AI_TIMEOUT_MS` | Backend timeout for the AI service. |
| `KUBESPRAY_PATH` | Path to the Kubespray checkout used by that method. Defaults to `/kubespray` (the Compose-mounted volume). |
| `KF_HOST_SNAPSHOT_TTL_MS`, `KF_HOST_SNAPSHOT_PARALLEL` | Snapshot freshness window and parallel host reads. |

---

## Safety and repair

Every failure follows the same loop: normalise the error → collect read-only evidence → retrieve a diagnosis from the local AI service → apply the safety policy → execute from the backend → re-run the failed check → record only verified outcomes.

| Situation | Behaviour |
| --- | --- |
| Known low/medium-risk fix | Applied automatically; the command is shown before it runs. |
| High-risk or destructive fix | Paused for explicit approval with the exact command displayed. Hard-blocked actions, `destructive: true`, unsafe dynamic commands and credential-like material always require approval. |
| Manual-review diagnosis | Resolved by fixed backend playbooks; destructive ones require one approval; the combined final plan is rechecked before auto-apply. |
| Change outside the host (VM size, credentials, network configuration) | Confirmed in the UI, then verified again by the backend. |
| Port already in use | Presented as a decision to the user; KubeForge never changes a port or stops a process without explicit confirmation. |

With `DYNAMIC_APPLY_ENABLED=true`, the local SLM may write the exact command from live evidence (port, PID, service, path). It still goes through the same gate: only commands on a reversible allow-list can auto-apply; unknown, chained, secret-bearing or destructive commands always wait for approval. `DYNAMIC_INVESTIGATION_ENABLED=true` lets it propose extra read-only probes when the first diagnosis is weak; the fixed probe catalogue is the fallback. A failed probe or refined retrieval keeps the initial diagnosis.

Nothing is executed from the browser, and the user is never asked to copy or run a command.

### Dynamic repair knowledge

The curated `ai-service/kb/v1` playbooks stay read-only. Fixes that are actually verified on a host are also promoted into an approval-gated dynamic layer:

1. A successful repair is stored as a sanitized case (signature, context, root cause and exact commands only).
2. The AI service creates a **candidate** dynamic entry. Candidates are not retrievable and cannot reach the safety gate.
3. A signed-in reviewer lists candidates with `GET /api/knowledge/dynamic` and approves the exact commands with `POST /api/knowledge/dynamic/:id/approve`.
4. Only approved entries join retrieval. Destructive commands are forced to `high` risk, so they still pause for one explicit confirmation before execution.
5. Repeated failures demote and disable an approved entry automatically.

Rejected ideas stay rejected even if the same failure is seen again. No model-generated command can become executable without a human approving it.

---

## Security

- Credentials are encrypted at rest and decrypted only in memory for the connection that needs them.
- **Scoped API tokens** (`POST /api/tokens`) store only a SHA-256 hash, expire by default in 30 days, and can never grant a higher role or scope than the person who created them. Use the CLI: `node backend/scripts/kf.mjs token create --name ci --role operator --scopes jobs:read,jobs:write`.
- Project data and install visibility are scoped per user and per project.
- Verified learning data contains signatures, bounded context and commands — not stdout, secrets or full logs. Commands must exit `0`, credential-like material is filtered, commands are bounded, and up to four successful commands are retained.
- Opening a page does not contact hosts; only explicit checks and workflows do.
- KubeForge does not install an agent, modify firewalls, uninstall software when records are deleted, or let the AI change its own source code.

---

## Repository layout

```text
frontend/    React UI, API client, in-app docs and screenshots
backend/     Express APIs, SSH/WinRM engines, installers, repair harness, tests
ai-service/  FastAPI engine, knowledge base, Python tests
docs/        Hosted documentation and screenshots
scripts/     Deployment and documentation helpers
docker-compose.yml
```

---

## Development checks

```bash
# TypeScript source check + test syntax + full CI-safe backend suite
cd backend
npm run check
npm run check:test-syntax
npm run test:ci
npm run test:coverage

# Real Python/FastAPI tests + golden + held-out challenge
cd ../ai-service
python3 -m unittest discover -s tests -t . -v
python3 scripts/evaluate_golden_set.py
python3 scripts/evaluate_challenge_set.py

# React/Vite type check + tests + production bundle
cd ../frontend
npm run check
npm run test:ci
npm run test:coverage
```

`npm run check` is **not currently green on this converted TypeScript tree**; CI uses `npm run check:test-syntax`. `npm run test:ci` is green. Live-server tests are not CI-safe: `npm run test:live:ai`, `test:live:windows`, `test:live:sandbox`, `test:install`, `test:windows`. `KF_SCRIPT_DIR`, real MongoDB, SSH/WinRM, pwsh, Docker/VM infra, `AI_SERVICE_URL`, `AI_ADMIN_TOKEN`, `CREDENTIAL_ENCRYPTION_KEY`, `JWT_SECRET`, `MONGODB_URI`, `PUBLIC_BASE_URL` are required where applicable.

Security checks:
```bash
cd backend && npm audit --audit-level=high
cd ../frontend && npm audit --audit-level=high
cd ../ai-service && pip-audit -r requirements.txt -r requirements-dev.txt
```

### Coverage and benchmark

```bash
# Coverage (fails below the configured floor)
cd backend && npm run test:coverage   # global + per-directory floors; see scripts/check-coverage-floors.mts
cd ../frontend && npm run test:coverage
cd ../ai-service && pip install -r requirements-dev.txt && bash scripts/coverage.sh

# Golden-set accuracy, held-out challenge set, and diagnosis latency
cd ai-service && python3 scripts/evaluate_golden_set.py       # regression set (tuned)
cd ai-service && python3 scripts/evaluate_challenge_set.py    # held-out; safe, not necessarily 100%
cd ai-service && python3 scripts/benchmark_latency.py --iterations 50
```

### Coverage caveats

- **Backend `test:coverage` uses c8 `--all`.** Unloaded `src/**` counts as 0. Floors are global + per-directory, aggregated from summed totals (`backend/scripts/check-coverage-floors.mts`). CI-safe `e2e-routes` is included. `test:integration:ci` runs separately. **Thresholds are not lowered.**
- **Frontend is `.tsx`.** `check:test-syntax` uses `tsc` `noCheck`; `npm run check` is full source `tsc`. Coverage uses Node `--test-coverage-*` on `.mts` tests. **`100%` is not app-wide unless app modules are imported.** `test/**` excluded.
- **AI coverage** uses `coverage.py` over `app/` + `eval/`.



KubeForge AI includes bounded high-level reasoning by default. It compares the
retrieved hypotheses, records evidence gaps and plan checks, lowers confidence
for ambiguous matches, and asks the repair harness for one more read-only probe
when appropriate. Reasoning is strictly advisory: it never writes, selects or
authorises a command, and a confidence drop can only keep or raise the required
safety level. `HIGH_LEVEL_REASONING_ENABLED=false` disables the layer.
`HIGH_LEVEL_MODEL_REVIEW_ENABLED=true` adds an optional local-model review that
can only recognise a retrieved hypothesis, contribute notes and lower confidence
— it cannot switch the diagnosis, write commands or bypass the Safety Engine.

Model-written probe and fix commands are accepted only when the whole command
matches a strict allow-list with validated arguments and the correct host OS.
Unknown commands, chained shell, destructive operations, unexpected JSON fields
and invented hypotheses fall back to the deterministic path or wait for a human.
Adversarial and workflow-level tests cover each of those cases.

### Pre-merge checks

Pull requests into `main` automatically run `.github/workflows/pre-merge.yml`.

- Backend: `npm run check:test-syntax`, `test:coverage`, `test:integration:ci`, `npm audit --audit-level=high`.
- Frontend: `check:test-syntax`, `test:coverage`, production build, `npm audit --audit-level=high`.
- AI service: `coverage.sh`, golden-set, **held-out challenge set**, latency benchmark, `pip-audit`.
- Code is **TypeScript `.ts/.tsx/.cts/.mts`, `.jsx` imports resolved by Vite, Python**. No JS-only claim.
- CI-safe local integration/fake SSH runs; live tests skipped: real AI service, real MongoDB, real SSH/WinRM, pwsh, Docker/VM infra, `test:live:*`, `ui-sandbox`. **`npm run check` is not currently green; don't claim.**

The required status check names are:

- `TypeScript unit and module tests (backend)`
- `TypeScript module tests and build (frontend)`
- `Python unit and module tests (ai-service)`

In GitHub, require both checks under **Settings → Branches → main → Branch protection rules** so they must pass before merging.

---

## Documentation

- **Overview and supported projects:** <https://pramodsuryapeth.github.io/kubeforge/>
- **Detailed manual:** <https://pramodsuryapeth.github.io/kubeforge/USER_GUIDE.html> — also available as [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md)
- **In-app guide:** open `/docs` in a running KubeForge instance

The hosted documentation is published with GitHub Pages from the `docs/` folder on `main`.

---

## Extending the system

Curated knowledge-base entries live in `ai-service/kb/v1/` and are validated at startup. Approved dynamic entries are stored on the mounted `ai-data` volume at `/data/dynamic_kb.json`. Deterministic host fixes belong in `backend/src/services/manualPlaybooks.ts`. New installers and uninstallers live under `backend/scripts/linux/` and `backend/scripts/windows/`.
