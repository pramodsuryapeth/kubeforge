# KubeForge

KubeForge is a local-AI infrastructure workspace. Give it Linux/Windows hosts and Vault credentials; it checks connectivity, inspects hosts, provisions Kubernetes or Kerberos, installs software, repairs failures, and verifies the result. Every action runs over real SSH or WinRM from the backend — there is no agent installed on your VMs and no cloud LLM.

> **Documentation version 2.1.** The in-app guide (`/docs`) and the downloadable [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) are kept in sync with this README.

## What changed in v2.1

- **One repair harness for every failure.** Kubernetes preflight/provisioning, Kerberos setup and software installs all use the same sequence: normalise the failure → investigate → collect fresh evidence → retrieve a known diagnosis → safety gate → apply the fix → verify → report only the verified outcome back. See `backend/src/services/repairHarness.js`.
- **Local AI, not a cloud model.** `ai-service` combines strict knowledge-base retrieval, verified local cases, real outcome feedback and an optional local Ollama-compatible planner (`qwen2.5:3b-instruct` by default). The planner may only recombine retrieved steps; it never invents commands. A missing or slow model falls back to the deterministic result. Current health: `GET /health` reports 226 loaded entries from the strict `kb/v1` loader.
- **Bounded, sanitised learning.** Applied fixes become verified cases only after the caller re-runs the failed check. `/cases` receives signature, context and commands only — no stdout, credentials or full command output. `/feedback` records whether a matched playbook actually worked and biases future ranking.
- **Safety policy is explicit.** Low and medium-risk fixes with a known match, confidence ≥ 0.62 and an executable command are applied automatically; the exact command is emitted before execution. High-risk fixes pause for approval and show the exact command. `delete_data`, `wipe_etcd`, `reboot_host` and destructive shell/PowerShell patterns **always** require approval, even when a project opts into fully automatic high-risk fixes. Manual-only diagnoses never gain a command from another playbook.
- **The AI solution is visible in the UI.** Install cards and Details show the diagnosis, matched pattern and confidence, proposed plan, manual action, exact commands KubeForge ran with exit codes, and the retry result. The VM keeps the same compact record in `solution.json`.
- **Windows Docker install fixed for SYSTEM runs.** KubeForge patches Microsoft's downloaded `install-docker-ce.ps1` before execution: `AtLogOn` becomes `AtStartup`, an explicit `SYSTEM` principal is registered, and the reboot is deferred. This avoids `No mapping between account names and security IDs was done.` / `0x80070534`. The manual config is written at exactly `C:\ProgramData\KubeForge\docker\config.json` (and the conventional `config\worker-config.json` is retained).
- **Self-healing VM runners.** Before each run KubeForge rewrites the vendor script, `kf-run.sh`/`kf-run.ps1` and manual Docker config on the host, so stale scripts and the removed dummy callback endpoint cannot survive an upgrade.
- **Faster, project-scoped host snapshots.** Check Connection opens bounded-parallel sessions (default 6) and reads all installations for a host through one session. Detail reads are briefly cached in the browser (10 s) and on the backend (60 s), with invalidation after every action. An opt-in API path `?cached=1`/`?fresh=0` reuses a recent snapshot without contacting hosts.
- **Uninstall is safer and retryable.** A failed uninstall keeps the install card and shows **Retry uninstall**. A successful uninstall removes only that software's scripts, config, history, status and runner state — never the shared KubeForge root or another install. Windows uninstall runners use a fixed, ACL'd sibling directory instead of `$env:TEMP`, because the SYSTEM task and the WinRM user have different temp folders.
- **Kubernetes method/CNI matrix is explicit.** All 15 method × CNI combinations are validated and logged. CNI health checks use the correct namespace and selector for each plugin, `kubeadm` generates join commands with `kubeadm token create --print-join-command`, and kubeconfig is written for the SSH user as well as root.
- **Callbacks work through a VS Code Dev Tunnel.** `PUBLIC_BASE_URL` is authoritative for Kerberos DC/worker callbacks. Backend listens on all interfaces; generated scripts use the public URL instead of a LAN address that a VM cannot reach.

## Architecture

```
frontend/    React + Vite + Tailwind — dashboard, full-width project pages,
             Vault, narrow modals/drawers/forms, full-screen /docs
backend/     Node.js + Express — SSH/WinRM engines, repair harness, safety gate,
             install orchestrator, MongoDB persistence, AES-256-GCM vault
ai-service/  Python + FastAPI — strict KB loader, hybrid retriever, verified
             cases, outcome ranking, optional local Ollama planner
```

```
browser --/api--> backend (5000) --/diagnose,/feedback,/cases--> ai-service (8000)
                       |                         |
                       | SSH (22) / WinRM (5986)  + local Ollama (11434, optional)
                       v
                    your VMs                MongoDB (local or Atlas)
```

Kerberos DC scripts call back to `${PUBLIC_BASE_URL}/api/kerberos/config` and `/api/kerberos/worker-ready`. Software runners no longer require a backend callback.

## Prerequisites

- Node.js 18+, Python 3.10+, MongoDB (local or Atlas).
- Linux targets: SSH on 22 (or custom port) and passwordless sudo for key-based users; commands are run with elevated privileges.
- Windows targets: WinRM HTTPS on 5986, a local administrator account, .NET Framework 4.7.2+ (Windows Server 2019+).
- Firewall rules must allow the **backend** to reach host SSH/WinRM ports. KubeForge never creates or changes firewall rules.
- For Kubespray, a writable checkout on the machine running the backend:

  ```bash
  git clone https://github.com/kubernetes-sigs/kubespray.git
  cd kubespray && pip install -r requirements.txt
  ```

  Set `KUBESPRAY_PATH` in `backend/.env` (local run) or root `.env` (Compose). Compose mounts it at `/kubespray` and the backend image ships `ansible-playbook`.

## Running it

### Local services

```bash
# AI service
cd ai-service
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000

# Backend
cd backend
cp .env.example .env
npm run generate-key       # put the output in CREDENTIAL_ENCRYPTION_KEY
npm install
npm start                  # listens on 0.0.0.0:5000 via app.listen(PORT)

# Frontend
cd frontend
npm install
npm run dev                # http://localhost:5173
```

Set `MONGODB_URI` and `PUBLIC_BASE_URL` in `backend/.env`. A weak or missing `JWT_SECRET` is rejected; use a long random value in production.

### Docker Compose

```bash
cp .env.example .env       # set CREDENTIAL_ENCRYPTION_KEY and PUBLIC_BASE_URL
docker compose up -d --build
# http://localhost:8080
```

Six containers: `frontend`, `backend`, `ai-service`, `mongo`, plus optional `ollama` and one-shot `ollama-init`. Only the web port is published. Behind HTTPS set `COOKIE_SECURE=true`. Learned outcomes and cases persist on the `ai-data` volume.

### Current deployment and Dev Tunnel

These are the values used in this workspace; replace them if the tunnel changes:

| Purpose | Address |
| --- | --- |
| UI | `http://10.83.212.121:5173` |
| Backend on the LAN | `http://10.83.212.121:5000` |
| AI service | `http://10.83.212.121:8000` |
| VM → backend callbacks | `https://0cnp8bv8-5000.inc1.devtunnels.ms` |

To recreate the callback path:

1. Start a public/anonymous VS Code Dev Tunnel forwarding backend port 5000.
2. Set `PUBLIC_BASE_URL` to that HTTPS origin **without a trailing slash** in `backend/.env` (local run) and root `.env` (Compose).
3. Restart the backend. Re-prepare any generated install scripts so they embed the new URL.
4. Verify `curl https://<tunnel>/api/health` returns `{"status":"ok",...}`.

The LAN address alone is not enough: VMs outside that network cannot reach it. No secret values are stored in this README.

## Using the workspace

1. **Vault** — add a Linux password, SSH key or Windows/WinRM credential. The list shows only reference names and usernames; secrets are encrypted with AES-256-GCM and never returned to the browser. Use the corner **Add credential** button; row actions edit or delete.
2. **Create Project** — choose Kubernetes, Kerberos or Software. Add hosts by name/IP/role/OS/port/credential (up to 100 per project). The AI choice is always `KubeForge AI`. The optional **Fully automatic** flag can auto-apply non-destructive high-risk fixes; destructive actions still require approval.
3. **Check Connection** — the display-oriented live read. It opens real SSH/WinRM sessions, saves a project-scoped snapshot, and is required before Discover/install. Opening a project later reads MongoDB only. The only other display read is the explicit **Reveal passwords** action in the host drawer.
4. **Discover** — read-only inspection for Kubernetes and Kerberos. It excludes unreachable nodes from provisioning as long as one usable Control Plane remains.
5. **Start Setup / Install** — explicit actions that change machines. Low/medium-risk repair fixes apply automatically; high-risk and destructive fixes pause with the exact command. Logs stream over SSE.
6. **Verify / Rollback / Uninstall** — final `kubectl` checks, internal execution log for rollback, and matching uninstallers only for exact completed installs.

Software visibility is project-scoped: Kerberos and Kubernetes projects never show the general software catalog, and Kubernetes projects skip host install snapshots.

## AI repair harness

`backend/src/services/repairHarness.js` owns the same pipeline everywhere:

| Stage | What happens |
| --- | --- |
| Normalise | Failure output, command and OS are converted to a canonical problem shape. |
| Investigate | `failureInvestigator.js` matches OS-specific signatures (including Windows PID/port errors and the Docker SID error) and picks targeted probes. |
| Collect evidence | `evidenceEngine.js` runs fresh read-only probes over the same SSH/WinRM channel. Evidence is bounded and redacted. |
| Retrieve | `ai-service` ranks strict KB entries, verified local cases and real outcome statistics. Optional Ollama planner may only select retrieved steps. |
| Safety gate | `safetyEngine.js` requires an executable command, known match, confidence ≥ 0.62, and low/medium risk. High/destructive/manual actions wait for a human. |
| Apply | Commands run with the project's Vault credential. The exact command is shown before execution and stored in `solution.json`. |
| Verify | The caller re-runs the failed check; only a verified success becomes a case or outcome. Up to 3 attempts; an identical repeated failure stops early. |
| Feedback | `/feedback` and `/cases` update future ranking with bounded, sanitised data. |

AI-only endpoints: `GET /health`, `GET /stats`, `GET /knowledge`, `GET /cases`, `POST /diagnose`, `POST /feedback`, `POST /cases`. `LOCAL_MODEL_ENABLED=false` disables the planner; `LOCAL_EMBEDDINGS_ENABLED=true` enables optional semantic reranking after pulling `nomic-embed-text`.

The AI cannot invent credentials, reach hosts outside the project, browse the internet, install a permanent agent, or modify its own source code. See “Why no self-modifying code” below.

## Kubernetes provisioning matrix

Every provisioning run logs its method and CNI as the first line. The selected pair is validated against the same matrix the UI offers; KubeForge never silently substitutes a plugin.

| Method | Calico | Cilium | Flannel | Weave | Canal |
| --- | --- | --- | --- | --- | --- |
| RKE2 | built-in | built-in | `cni: none` + manifest | `cni: none` + community manifest | built-in |
| kubeadm | Tigera operator | Cilium CLI | manifest | community manifest (legacy) | Tigera operator, VXLAN |
| Kubespray | built-in | built-in | built-in | no plugin + community manifest | built-in |

- RKE2 writes `cni`, `cluster-cidr`, `service-cidr` and derived `cluster-dns` into `config.yaml`.
- kubeadm generates the join command with `kubeadm token create --print-join-command` and writes kubeconfig to the SSH user's home with correct ownership.
- Kubespray generates inventory plus `group_vars/k8s_cluster/k8s-cluster.yml` and runs with `-b -v`.
- Post-install checks verify nodes, CoreDNS, pod health, service networking and a CNI-specific pod selector in the correct namespace.

Multiple control planes are supported on RKE2 and Kubespray. Keep kubeadm to one control plane; its HA certificate-sharing flow is not implemented.

## Software installs on VMs

Open a Software project, tick hosts, choose a product and fill the generated form. KubeForge uploads the vendor script plus an encrypted config, runs it, streams output and stores the result in that project's host snapshot.

```
/opt/kubeforge/<software>/
  script/<Vendor>.sh              vendor installer
  kf-run.sh                       reads key/env from stdin, decrypts config to a 0600 temp file
  config/worker-config.json.enc   AES-256-CBC encrypted install settings
  config.json                     exact plaintext path used by some scripts at runtime
  meta.json / history.jsonl / solution.json
  status/ audit/ logs/            written by the vendor script and runner
```

The passphrase is derived from `HMAC(CREDENTIAL_ENCRYPTION_KEY, "<vm ip>:<software>")` and travels only over the SSH stdin for one run. Script secrets are passed as environment variables, never embedded in the config file, and redacted in streamed logs.

Supported products include Tomcat, WildFly, PostgreSQL, MySQL, Docker, NGINX, Harbor and IIS. Linux and Windows hosts can live in the same project but must be installed in separate batches. Kerberos workers are reserved for the Kerberos flow.

### Windows VMs and Docker

Windows installs use WinRM, ~3 KB base64 file chunks and a one-shot SYSTEM scheduled task so they survive WinRM operation timeouts. `kf-run.ps1` deletes its payload immediately, decrypts config, runs the vendor script and writes `status\runner.json`.

For the current Docker workspace flow:

```powershell
powershell.exe -ExecutionPolicy Bypass -File "C:\ProgramData\KubeForge\docker\script\DockerInstallation.ps1" -ConfigPath "C:\ProgramData\KubeForge\docker\config.json" -Base "C:\ProgramData\KubeForge\docker"
```

Do not add `-BackendStatusEndpoint http://127.0.0.1:9/kubeforge-unused`; that dummy callback was removed. If the installer reports `No mapping between account names and security IDs was done.` or `0x80070534`, re-run from KubeForge: the current script patches the Microsoft bootstrap task before execution. Re-prepare also refreshes `kf-run.ps1` and the exact `config.json` path.

## Kerberos projects

A Kerberos project has exactly one Windows Domain Controller and at least one Linux Worker. The DC is promoted as a SYSTEM scheduled task, calls `GET /api/kerberos/config` using `PUBLIC_BASE_URL`, distributes encrypted worker config, and calls `POST /api/kerberos/worker-ready` per worker. The backend then runs each worker script through the repair harness. If promotion reboots the DC, the project shows **Awaiting Reboot**; rerun Start Kerberos Setup after it returns.

The shipped worker script performs prechecks and reports `READY_FOR_BACKEND_EXECUTION`; it does not perform the domain join itself. DSRM password and backend URL are captured at project creation and encrypted with the project id.

## Uninstall software

Uninstall appears only for an exact completed install with a matching uninstaller for that OS. A failed uninstall keeps the card and shows **Retry uninstall**. `Uninstall and delete data` is irreversible and must be chosen explicitly in Details. Removing a host or project from KubeForge never changes the machine.

Linux: `sudo backend/scripts/linux/<Software>Uninstall.sh [config.json] [--purge-data]`. Windows: elevated `backend/scripts/windows/<Software>Uninstall.ps1 [-PurgeData]`.

## Security and data separation

- Vault secrets are AES-256-GCM encrypted at rest, decrypted only in memory for the connection that needs them.
- Project data, connection snapshots, discovery state and install visibility are scoped per project and per user.
- No stdout, credentials or full command output is sent to the AI service; verified cases contain signature, context and commands only.
- There is no Activity tab or audit collection. The Kubernetes page has an inline Activity Log; an internal `project.executionLog` exists only to make rollback possible.
- Opening a page never contacts hosts. Check Connection, explicit Reveal, and user-triggered workflows do.
- KubeForge never configures firewalls, never uninstalls software on host/project deletion, and never installs an AI agent.

## Verification

```bash
# Backend suites
cd backend
npm run test:ai
npm run test:install          # AI service on :8000
npm run test:routes
npm run test:projects
npm run test:kerberos-steps
node --test test/kerberos-safety.test.js
npm run test:auth
npm run test:jwt
npm run test:provisioner

# AI service
cd ai-service && python3 -m unittest discover -s tests

# Frontend / Compose
cd frontend && npm run build
cd .. && docker compose config --quiet
```

`npm run test:windows` requires PowerShell 7 (`PWSH=/path/to/pwsh`) and could not run in the Linux development environment. The real pulled-model smoke test, full Kubespray cluster run and final real-VM Docker outcome are still pending independent validation; the HTTP boundary and command construction are covered by tests.

## Extending the knowledge base

Source entries live in `ai-service/kb/v1/entries.json`; generated extensions live in `ai-service/kb/v1/extended.json` and are rebuilt with `python3 ai-service/scripts/build_extended_kb.py`. `app/kb_loader.py` validates every entry at startup and rejects unsafe commands or inconsistent risk labels. Add a validated entry and the retriever picks it up automatically; view the loaded set at `GET /knowledge`.

## Why no self-modifying code

You asked for the AI to change its own code when it hits an error. KubeForge deliberately does not do that. A bad command fails loudly on one VM and goes through a safety gate; a bad code change affects every future run and has no equivalent review step. The verified outcome loop above is the responsible version of “gets better from experience”: it learns from real results without touching its own source. Genuine code bugs should fail loudly and be fixed by a human.
