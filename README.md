# KubeForge

**Self-hosted infrastructure automation with a local repair engine.**

KubeForge turns a list of Linux and Windows machines into verified Kubernetes clusters, Kerberos domains, or software installations. You provide credentials in an encrypted Vault, choose a workflow, and KubeForge connects over real SSH/WinRM from the backend — there is no agent to install on target hosts and no cloud LLM in the loop.

**📖 Live documentation:** <https://pramodsuryapeth.github.io/kubeforge/>

**Repository:** <https://github.com/pramodsuryapeth/kubeforge>

---

## Table of contents

- [Why KubeForge](#why-kubeforge)
- [What it can do](#what-it-can-do)
- [Architecture](#architecture)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Using the workspace](#using-the-workspace)
- [Repair engine and safety policy](#repair-engine-and-safety-policy)
- [Port conflicts and manual decisions](#port-conflicts-and-manual-decisions)
- [Kubernetes provisioning](#kubernetes-provisioning)
- [Software installs](#software-installs)
- [Kerberos projects](#kerberos-projects)
- [Security and data handling](#security-and-data-handling)
- [Repository layout](#repository-layout)
- [Tests](#tests)
- [Documentation](#documentation)
- [Extending the knowledge base](#extending-the-knowledge-base)
- [Known limits and design decisions](#known-limits-and-design-decisions)

---

## Why KubeForge

Most automation tools either run commands blindly or stop at the first error. KubeForge closes the loop:

1. It performs a real action on a host (install, configure, provision).
2. It verifies the result with a fresh read over the same connection.
3. On failure it collects bounded, read-only evidence and asks a **local** AI service for a diagnosis.
4. A deterministic safety gate decides whether the fix can be applied automatically or needs a human.
5. The exact command is shown before it runs, stored on the host, and replayed in the UI.
6. Only a verified success is recorded as a learning case.

The browser never executes shell commands and never asks you to copy/paste one. Every command is executed by the backend using the Vault credential for that host.

---

## What it can do

- **Vault** — store SSH passwords, SSH keys, and WinRM credentials encrypted with AES-256-GCM. Secrets are never returned to the browser after saving.
- **Projects** — Kubernetes, Kerberos, and Software workspaces, scoped per user and per host role. Up to 100 hosts per project.
- **Check Connection** — bounded-parallel SSH/WinRM reads that save a project-scoped snapshot. Opening a page later is a database read, not a host scan.
- **Discover** — read-only inspection of Kubernetes and Kerberos hosts.
- **Provision** — RKE2, kubeadm, or Kubespray with Calico, Cilium, Flannel, Weave, or Canal; all 15 method × CNI combinations are validated.
- **Install software** — Tomcat, WildFly, PostgreSQL, MySQL, Docker, NGINX, Harbor, and IIS on Linux or Windows, with encrypted per-install config.
- **Repair** — one harness for every workflow: normalise, investigate, collect evidence, retrieve, safety-gate, apply, verify, and record feedback.
- **Approve or take over** — destructive fixes, port takeovers, and external changes require an explicit one-click decision. Details always show the exact commands first.
- **Verify, rollback, uninstall** — final checks, an internal execution log used for rollback, and uninstallers matched to the exact completed install.

---

## Architecture

```text
 browser (React + Vite + Tailwind)
        │  /api
        ▼
 backend (Node.js + Express, port 5000)
        ├── Vault (AES-256-GCM)            └── MongoDB (projects, snapshots, users)
        ├── SSH engine (ssh2)              ├── WinRM engine (winrm-client)
        ├── repair harness + safety gate   ├── install orchestrator + SSE logs
        │        │ /diagnose /cases /feedback
        ▼        ▼
 ai-service (Python + FastAPI, port 8000)
        ├── strict KB loader (kb/v1)
        ├── verified local cases + outcome ranking
        └── optional local Ollama planner (default: qwen2.5:3b-instruct)
```

- **frontend/** — React + Vite + Tailwind dashboard, full-width project pages, narrow modals/drawers, and a full-screen in-app guide at `/docs`.
- **backend/** — Express APIs, SSH/WinRM engines, install orchestrator, repair harness, safety gate, MongoDB persistence, and encrypted credential store.
- **ai-service/** — FastAPI retrieval engine. The optional planner may only recombine retrieved steps; it cannot invent commands. Missing or slow Ollama falls back to deterministic retrieval.
- **scripts/** — helper scripts used in deployment and documentation image copy.

Kerberos DCs call back to `${PUBLIC_BASE_URL}/api/kerberos/config` and `/api/kerberos/worker-ready`. Software runners do not need a backend callback.

---

## Quick start

### Prerequisites

- Node.js 18+, Python 3.10+, MongoDB (local or Atlas).
- Linux targets: SSH reachable from the backend and passwordless sudo for key-based users.
- Windows targets: WinRM HTTPS on 5986, a local administrator account, .NET Framework 4.7.2+ (Windows Server 2019+).
- Firewall rules must allow the **backend** to reach host SSH/WinRM ports. KubeForge never opens or changes firewall rules.
- For Kubespray: a writable checkout on the machine running the backend (see [Kubespray setup](#kubernetes-provisioning)).

### Docker Compose (recommended)

```bash
cp .env.example .env
# Generate a key and put it in CREDENTIAL_ENCRYPTION_KEY:
openssl rand -hex 32
docker compose up -d --build
# Open http://localhost:8080
```

Compose starts `frontend`, `backend`, `ai-service`, and `mongo`, plus optional `ollama` and one-shot `ollama-init` containers. Only the web port is published. Learned cases and outcomes persist on the `ai-data` volume.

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
npm run generate-key        # put the output in CREDENTIAL_ENCRYPTION_KEY
npm install
npm start                   # listens on 0.0.0.0:5000

# Frontend
cd frontend
npm install
npm run dev                 # http://localhost:5173
```

Set `MONGODB_URI`, `CREDENTIAL_ENCRYPTION_KEY`, and (for Kerberos) `PUBLIC_BASE_URL` in `backend/.env`. A weak or placeholder `JWT_SECRET` is rejected; use a long random value in production.

### VM callbacks with a Dev Tunnel

`PUBLIC_BASE_URL` must be reachable **from the VM**, not only from your browser. For local development you can forward backend port 5000 through a public/anonymous VS Code Dev Tunnel:

```bash
# 1. Start a public tunnel forwarding port 5000; copy its HTTPS origin.
# 2. In backend/.env (local) or .env (Compose), set it without a trailing slash:
PUBLIC_BASE_URL=https://<your-tunnel>.inc1.devtunnels.ms
# 3. Restart the backend, then re-prepare generated scripts so they embed the new URL.
curl https://<your-tunnel>/api/health
```

The old dummy Docker callback endpoint was removed and generated runners re-sync their scripts before every run, so stale files self-heal.

---

## Configuration

Values come from `.env.example` (Compose) or `backend/.env` (local run).

| Variable | Required | Purpose |
| --- | --- | --- |
| `CREDENTIAL_ENCRYPTION_KEY` | Yes | 64 hex chars (`openssl rand -hex 32`). Losing it makes stored credentials and install configs undecryptable. |
| `JWT_SECRET` | Recommended | Signs login sessions; at least 32 random chars. Placeholder values are rejected. |
| `MONGODB_URI` | Local runs | MongoDB connection string (Compose supplies `mongodb://mongo:27017/kubeforge`). |
| `PUBLIC_BASE_URL` | Kerberos | HTTPS origin the Windows DC can reach for config/worker callbacks. No trailing slash. |
| `KUBEFORGE_PORT` | No | Published web port for Compose (default `8080`). |
| `ALLOW_REGISTRATION` | No | `false` closes sign-ups after accounts are created. |
| `COOKIE_SECURE`, `SESSION_HOURS` | No | Cookie security flag and session lifetime. |
| `LOCAL_MODEL_ENABLED`, `LOCAL_MODEL`, `LOCAL_MODEL_TIMEOUT` | No | Optional local Ollama-compatible planner and its timeout. |
| `LOCAL_EMBEDDINGS_ENABLED`, `LOCAL_EMBEDDINGS_MODEL` | No | Optional semantic reranking (`nomic-embed-text`). |
| `CASES_ENABLED`, `MAX_CASES` | No | Verified local case learning and its cap. |
| `AI_TIMEOUT_MS` | No | Backend wait for the AI service. |
| `KUBESPRAY_PATH` | Kubespray only | Absolute path to a local Kubespray checkout. Compose mounts it at `/kubespray` and writes generated inventory there. |
| `KF_HOST_SNAPSHOT_TTL_MS`, `KF_HOST_SNAPSHOT_PARALLEL` | No | Host snapshot freshness window (default 60 s) and parallel host reads (default 6). |

---

## Using the workspace

1. **Vault** — add a Linux password, SSH key, or Windows/WinRM credential. The list shows only reference names and usernames.
2. **Create a project** — pick Kubernetes, Kerberos, or Software; add hosts by name/IP/role/OS/port/credential. The AI choice is always `KubeForge AI`. The optional **Fully automatic** flag may auto-apply non-destructive high-risk fixes; destructive actions always require approval.
3. **Check Connection** — the live read that creates the saved snapshot. Discover and install require it.
4. **Discover** (Kubernetes/Kerberos) — read-only host inspection; unreachable nodes are excluded while one usable Control Plane remains.
5. **Start Setup / Install** — explicit actions that change machines. Logs stream over SSE. Low/medium-risk fixes are applied automatically; risky ones pause with the exact command.
6. **Verify / Rollback / Uninstall** — final `kubectl` checks, internal execution log for rollback, and matching uninstallers for exact completed installs.

Software visibility is project-scoped: Kerberos and Kubernetes projects never show the general software catalog.

---

## Repair engine and safety policy

`backend/src/services/repairHarness.js` owns the same pipeline everywhere:

| Stage | What happens |
| --- | --- |
| Normalise | Failure output, command and OS become a canonical problem shape. |
| Investigate | `failureInvestigator.js` matches OS-specific signatures (including Windows PID/port errors and the Docker SID error) and chooses probes. |
| Collect evidence | `evidenceEngine.js` runs fresh read-only commands over the same SSH/WinRM channel. Output is bounded and redacted. |
| Retrieve | `ai-service` ranks strict KB entries, verified local cases, and real outcome statistics. |
| Plan | Optional local Ollama planner may only select retrieved steps. It never invents commands. |
| Safety gate | `safetyEngine.js` enforces risk, confidence, and "must have an executable command" rules. `manualPlaybooks.js` resolves manual-review notes to fixed, allow-listed backend commands. |
| Apply | The backend runs the command with the project's Vault credential. The exact command is emitted first and stored in `solution.json`. |
| Verify | The caller re-runs the failed check. Only a verified success becomes a case or outcome. Up to 3 attempts; an identical repeat stops early. |
| Feedback | `/feedback` and `/cases` update future ranking with bounded, sanitised data. |

| Plan | Behaviour |
| --- | --- |
| Low or medium risk, known match, confidence ≥ 0.62, executable command | Auto-applied and re-verified; command shown in the log. |
| High risk | Pauses with the exact command: **Apply fix & re-run** / **Apply & Continue Setup**. |
| `delete_data`, `wipe_etcd`, `reboot_host`, destructive shell/PowerShell patterns | Always pause, even with **Fully automatic** enabled. |
| Manual-review note with a deterministic allow-listed playbook | Safe playbook auto-applies at sufficient confidence; destructive playbook applies after one explicit approval. |
| External-only case (VM resize, Vault credential, CIDR, firewall, console change) | Shows an "I completed this — verify automatically" card with **no command**; confirming re-runs verification from the backend. |
| Already installed (NGINX) | Terminal stop. No AI loop, no port prompt, no takeover. |

Install details and the host drawer show the diagnosis, matched pattern, confidence, proposed plan, exact commands KubeForge executed with their exit codes, and the retry result. The same compact record lives on the VM in `solution.json`.

---

## Port conflicts and manual decisions

When the target software is **not installed** but its configured port is already in use, KubeForge AI reports `inst-port-in-use` without inventing a command. The host drawer shows the inspected PID, process name and command line, then offers exactly two choices:

1. **Choose another port** — enter a free port; KubeForge patches the already-encrypted `values.json.enc`, re-prepares the artifacts, and restarts the install SSE stream.
2. **Use the same port and stop the existing process** — you must explicitly confirm. KubeForge then re-inspects the port immediately before stopping anything and aborts if the holder changed. Protected system, remote-access and KubeForge processes are refused.

Port conflicts are never resolved autonomously: no process is killed and no port is changed without your decision. NGINX "already installed" is a separate terminal case and never enters this flow.

Other manual-review cases are resolved by fixed backend playbooks (MariaDB conflict, service restarts, CNI cleanup, disk cleanup, CoreDNS/Metrics, and similar). Destructive playbooks show the exact commands and require one explicit approval. Cases that cannot be changed from a host shell use a no-command confirmation card instead.

---

## Kubernetes provisioning

Every run logs its method and CNI as the first line; KubeForge validates the pair against the same matrix the UI offers and never silently substitutes a plugin.

| Method | Calico | Cilium | Flannel | Weave | Canal |
| --- | --- | --- | --- | --- | --- |
| RKE2 | built-in | built-in | `cni: none` + manifest | `cni: none` + community manifest | built-in |
| kubeadm | Tigera operator | Cilium CLI | manifest | community manifest (legacy) | Tigera operator, VXLAN |
| Kubespray | built-in | built-in | built-in | no plugin + community manifest | built-in |

- RKE2 writes `cni`, `cluster-cidr`, `service-cidr`, and derived `cluster-dns` into `config.yaml`.
- kubeadm generates the join command with `kubeadm token create --print-join-command` and writes kubeconfig for the SSH user as well as root.
- Kubespray generates inventory plus `group_vars/k8s_cluster/k8s-cluster.yml` and runs with `-b -v`.

To use Kubespray, clone it on the machine running the backend and install its Python requirements, then set `KUBESPRAY_PATH`:

```bash
git clone https://github.com/kubernetes-sigs/kubespray.git
cd kubespray && pip install -r requirements.txt
# set KUBESPRAY_PATH=/absolute/path/to/kubespray
```

Multiple control planes are supported for RKE2 and Kubespray. Keep kubeadm to one control plane; its HA certificate-sharing flow is not implemented.

---

## Software installs

KubeForge uploads the vendor script, an encrypted config, and a runner wrapper to the target host. The passphrase is derived from `HMAC(CREDENTIAL_ENCRYPTION_KEY, "<vm ip>:<software>")` and travels only over SSH stdin for one run. Secrets are passed as environment variables, never embedded in the config file, and redacted in streamed logs.

```text
/opt/kubeforge/<software>/
  script/<Vendor>.sh              vendor installer (removed after a successful install)
  kf-run.sh                       decrypts config to a 0600 temp file and runs the installer
  config/worker-config.json.enc   AES-256-CBC encrypted settings
  config.json                     plaintext path used by some scripts at runtime
  meta.json / history.jsonl / solution.json
  status/ audit/ logs/            written by the vendor script and runner
```

A successful install removes **only that software's `script/` directory**; JSON, state, history, and status files stay so the host drawer keeps working. A failed uninstall keeps the retryable card; a successful uninstall removes all traces of that software and never touches shared KubeForge state or other installs.

Supported products: Tomcat, WildFly, PostgreSQL, MySQL, Docker, NGINX, Harbor, IIS. Linux and Windows hosts may live in one project but must be installed in separate batches. The Kerberos worker entry is reserved for the Kerberos flow.

### Windows notes

Windows installs use WinRM, ~3 KB base64 file chunks, and a one-shot SYSTEM scheduled task so they survive WinRM operation timeouts. `kf-run.ps1` deletes its payload immediately, decrypts config, runs the vendor script, and writes `status\runner.json`. Uninstall runners use a fixed, ACL'd directory under `C:\ProgramData\KubeForge` because the SYSTEM task and the WinRM user have different temp folders.

For Docker on Windows, KubeForge writes config at `C:\ProgramData\KubeForge\docker\config.json` and patches Microsoft's downloaded bootstrap script before execution (`AtLogOn` → `AtStartup`, explicit `SYSTEM` principal, deferred reboot). This avoids `No mapping between account names and security IDs was done.` / `0x80070534`. Do **not** add the removed dummy `-BackendStatusEndpoint` argument.

---

## Kerberos projects

A Kerberos project has exactly one Windows Domain Controller and at least one Linux Worker:

1. The DC is promoted as a SYSTEM scheduled task and calls `GET /api/kerberos/config` using `PUBLIC_BASE_URL`.
2. Encrypted worker config is distributed; each worker calls `POST /api/kerberos/worker-ready`.
3. The backend connects to each worker and runs the worker script through the repair harness.
4. If promotion reboots the DC, the project shows **Awaiting Reboot**; rerun Start Kerberos Setup after it returns.

The shipped worker script performs prechecks and reports `READY_FOR_BACKEND_EXECUTION`; it does not perform the domain join itself. DSRM password and backend URL are captured at project creation and encrypted with the project id. External-only failures (credential, domain, or console changes) are confirmed in the UI and then re-verified without running a browser-supplied command.

---

## Security and data handling

- Vault secrets are AES-256-GCM encrypted at rest and decrypted only in memory for the connection that needs them.
- Project data, snapshots, discovery state, and install visibility are scoped per project and per user. Another user's project returns `404`.
- No stdout, credentials, or full command output is sent to the AI service. Verified cases contain signature, context, and commands only.
- Opening a page never contacts hosts. Check Connection, Reveal passwords, and workflows you start do.
- There is no Activity tab or audit collection. An internal `project.executionLog` exists only to make rollback possible.
- KubeForge never configures firewalls, never uninstalls on host/project deletion, never kills a process without explicit confirmation, and never installs an AI agent on a VM.
- The AI cannot invent credentials, reach hosts outside the project, browse the internet, or modify its own source code.

---

## Repository layout

```text
frontend/
  src/                 React pages, components, API client
  public/docs/reference/  screenshots used by the in-app guide
backend/
  src/routes/          Express routes (projects, install, pipeline, auth, Kerberos)
  src/install/         installers, drivers, host snapshots, catalog, port-holder inspection
  src/services/        repair harness, safety engine, playbooks, orchestrators
  scripts/linux|windows/  vendor installers and uninstallers
  test/                unit, HTTP, and end-to-end suites
ai-service/
  app/                 FastAPI app, KB loader, retriever, feedback
  kb/v1/               strict knowledge-base entries
  tests/               Python unit and golden-set tests
docs/
  USER_GUIDE.md        full product manual (also served by GitHub Pages)
  index.md             GitHub Pages entry point
  reference/           screenshots for the hosted guide
scripts/               deployment/documentation helpers
docker-compose.yml     full local stack
```

---

## Tests

```bash
# Backend
cd backend
npm run test:routes
npm run test:projects
npm run test:kerberos-steps
npm run test:install          # requires AI service on :8000
npm run test:auth
npm run test:jwt
npm run test:ai-engine
npm run test:harness           # repair harness, deterministic playbooks, port holders
npm run test:provisioner
npm run test:linux-scripts

# AI service
cd ../ai-service && python3 -m unittest discover -s tests -t . -v
python3 scripts/evaluate_golden_set.py

# Frontend
cd ../frontend && npm run build
```

`npm run test:windows` needs PowerShell 7 (`PWSH=/path/to/pwsh`) and a Windows target; it cannot run on a Linux-only workstation. A full Kubespray cluster run and a pulled-model smoke test still need independent validation in a real environment; HTTP boundaries and command construction are covered by tests.

---

## Documentation

- **Hosted guide:** <https://pramodsuryapeth.github.io/kubeforge/>
- **Source manual:** [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) — searchable, printable, and downloadable from the app
- **In-app guide:** open `/docs` in a running KubeForge instance (search with `/` or `Ctrl/⌘ + K`)

The hosted site is generated from `docs/USER_GUIDE.md` by GitHub Pages (Jekyll) from the `docs/` folder on `main`. After editing the manual, keep the in-app guide in sync and commit both.

---

## Extending the knowledge base

Source entries live in `ai-service/kb/v1/entries.json`. Generated extensions live in `ai-service/kb/v1/extended.json` and are rebuilt with:

```bash
python3 ai-service/scripts/build_extended_kb.py
```

`app/kb_loader.py` validates every entry at startup and rejects unsafe commands or inconsistent risk labels. Add a validated entry and the retriever picks it up automatically; inspect the loaded set at `GET /knowledge`. Deterministic host fixes belong in `backend/src/services/manualPlaybooks.js`, never in AI-generated commands.

---

## Known limits and design decisions

- **No self-modifying AI.** A bad command fails loudly on one VM and goes through a safety gate; a bad code change would affect every future run with no equivalent review step. Learning happens through verified outcomes, not source edits.
- **No autonomous port takeover or port change.** Both require an explicit user decision.
- **No client-side shell.** The browser sends decisions; the backend executes commands.
- **External changes stay external.** VM resizing, Vault credential rotation, CIDR changes, and cloud/network console changes cannot be performed from a host shell; KubeForge re-verifies after you confirm them.
- **Windows tests need PowerShell 7 and a real Windows host.** WinRM-specific runtime behavior is not fully verifiable in a Linux development environment.
