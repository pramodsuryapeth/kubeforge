# KubeForge

## Recent changes

- **Real outcome feedback, so the AI actually gets more accurate from
  experience.** This is not a trained model — it's honest about that —
  but every applied fix now reports back to the AI service whether it
  actually worked (`POST /feedback`), and that history biases future
  retrieval: an entry with a proven-poor track record ranks lower than an
  equally-text-matching entry that's actually worked before, and can even
  cause a *different* knowledge base entry to be chosen for the same
  error text once the first guess has failed enough times for real. See
  `ai-service/app/outcomes.py`; view the learned stats at `GET /stats` on
  the AI service.
- **Smarter retry: stops wasting attempts on a fix that's provably
  stuck.** If a retry fails with the *exact same* command and error as
  the previous attempt, that's strong evidence it's not a transient
  problem — so it now escalates for approval right away instead of
  blindly trying the identical thing a 3rd time. A fix whose error
  *changes* between attempts (genuinely transient) still gets its full
  3 tries.
- **Fixed the actual root cause of the containerd loop, not just the
  symptom:** kubeadm provisioning ran `systemctl enable --now containerd`
  *before* the apt-get install step, and that install step never
  actually included `containerd` in its package list — so the unit file
  could never exist yet. Both are fixed (install now includes containerd
  and runs first), and the container-runtime check was removed from
  preflight entirely, for every method, not just RKE2 — it doesn't belong
  as a pre-provisioning gate when provisioning itself is what installs
  the runtime.
- **Fixed a real SSH command-construction bug**, found from a pasted
  error log: sudo-wrapped commands used `JSON.stringify()` to quote
  arguments, which turns real newlines into a literal `\n` two-character
  sequence — valid JSON, but bash's double-quote parsing never converts
  that back into a newline. Any multi-line command (like the cluster
  validation step) came out as one unparseable line and failed with a
  syntax error. Replaced with proper POSIX single-quote shell escaping
  (`shellQuote.js`), reproduced the original failure through a real shell
  first to confirm the diagnosis, then confirmed the fix against every
  command shape actually used in the codebase.
- **The test harness itself was upgraded to close the gap that let that
  bug ship**: the mock SSH layer previously reimplemented command
  handling and never exercised the real sudo-wrapping/escaping logic at
  all. It now applies the *actual* shell-escaping code and runs every
  constructed command through a real `bash -n` syntax check before
  simulating a response — so a future escaping bug would fail the test
  suite immediately instead of only surfacing against a real VM.
- **New opt-in: fully automatic, including higher-risk fixes.** A
  checkbox on Create Project ("Fully automatic — apply higher-risk fixes
  too, without asking") lets a project skip approval even for things
  like wiping leftover Kubernetes data from a prior install. It's off by
  default and scoped per-project — not a global change — because that
  specific action is destructive. Every auto-approved fix is still
  logged and clearly tagged. Note this can't do anything about issues
  that have no command to run in the first place (wrong credentials, a
  VM that's genuinely too small) — those still need you regardless of
  the setting, since there's nothing to automate.
- **`kubectl` now works from your own home directory, not just root's.**
  Every remediation/provisioning command runs wrapped in `sudo`, which
  means `~`/`$HOME` inside those commands was always root's home — so
  kubeconfig only ever landed at `/root/.kube/config`. If you then SSH in
  as yourself and run `kubectl get nodes` from your own home directory,
  it used to fail. Setup now also writes kubeconfig to the actual SSH
  user's home with correct ownership, so it works immediately, no sudo
  or manual `KUBECONFIG` export needed.
- **Re-verified the firewall removal is complete** — grepped the whole
  codebase; nothing adds, checks, or modifies firewall rules anywhere.
- **Provisioning now follows the reference setup guide exactly**, command
  for command: RKE2's `config.yaml` sets `cni:`/`cluster-cidr:`/
  `service-cidr:`/`cluster-dns:` from your actual project config (CNI
  mapped to RKE2's built-in canal/calico/cilium, cluster-dns derived as
  the 10th address in your Service CIDR); kubeadm now generates the join
  command via `kubeadm token create --print-join-command` instead of
  parsing it out of `kubeadm init`'s output — more robust, and it removes
  a limitation called out in this README before; kubeadm's CNI step now
  properly supports all four options (Calico via the Tigera operator,
  Cilium via its CLI, Flannel, and a clearly-marked-legacy Weave path);
  Kubespray now generates the `group_vars/k8s_cluster/k8s-cluster.yml`
  file (network plugin + both CIDRs) alongside the inventory, and runs
  with `-b -v` as specified. Every provisioning run's first log line now
  states the exact method and CNI being used, so it's never ambiguous
  from the activity log which path actually ran.
- **On "my project was set to kubeadm but it provisioned with RKE2":** I
  re-tested the backend's method-selection branch directly and it
  correctly ran kubeadm-specific commands when `provisioningMethod` was
  `"kubeadm"` — and re-read the Create Project form's state handling,
  which also looks correct. I couldn't reproduce a bug in either place
  from here. If it happens again, the project page's subtitle always
  shows the stored method, and now the very first provisioning log line
  states it too — comparing those two tells you immediately whether the
  form failed to capture the selection or something else is going on;
  let me know what they show and I'll dig further from there.
- **Bounded auto-retry before ever asking for approval.** A SAFE fix
  whose command fails is no longer immediately escalated to a human — it
  gets re-diagnosed against the fresh error (which is new information)
  and retried automatically, up to 3 attempts, before pausing. Only a
  genuinely RISKY diagnosis, or a fix that fails 3 times in a row, asks
  for approval (unless the opt-in above is on).
- **Firewall configuration removed from setup.** Nothing in KubeForge
  touches host firewall rules anymore — that check, its knowledge base
  entry, and its discovery command are gone. Setup completes without
  needing any firewall changes.
- **A node that fails Check Connection/Discover no longer blocks the
  whole cluster.** It's excluded from provisioning entirely (visible in
  the Nodes table and logged), as long as at least one Control Plane node
  is still reachable. Cluster validation now checks against the nodes
  that were actually provisioned, not the full VM list.
- **Live streaming logs.** Check Connection, Discover, Start Setup,
  Approve, and Rollback all stream over Server-Sent Events now — you see
  each command as it actually runs, not a static result after a long
  wait.
- **Fixed a real bug:** Check Connection and Discover used to return a
  partial response that replaced the whole project state in the
  frontend, crashing the page (white screen) right after the first
  click. Every action now always resolves to the full project object.
- **Install failures now go through KubeForge AI on both Linux and Windows.**
  When a vendor install script exits non-zero — including the Windows case
  where the script was downloaded but never executed — the backend asks
  KubeForge AI for an OS-specific diagnosis, applies only safe PowerShell or
  shell fixes through the same SSH/WinRM channel, and re-runs the installer.
  Windows KB entries cover execution policy, MOTW blocks, missing scripts,
  stale scheduled tasks and transient TLS/download failures.
- **Every AI-assisted attempt is audited on the VM.** Clicking a host opens a
  terminal tab with one tab per installed script. Alongside the streamed
  output it shows `solution.json` from that VM: the exact error, the KubeForge
  AI diagnosis, each fix command that ran (with its exit code and output), and
  what happened on retry. Nothing about the failure is kept only in MongoDB.

## Remaining work

- **AI troubleshooting is named KubeForge AI.** The install-failure and
  Kerberos-setup diagnosis messages, the Create Project AI selector and the
  backend default all use "KubeForge AI". Automatic fixes now work on Linux
  and Windows. The one gap left is Kerberos-specific knowledge-base entries:
  the KB covers software installs, Kubernetes readiness and Windows install
  failures, but has no Kerberos domain-join entries yet.
- **Host add now supports creation-time entry.** Software/Kerberos projects
  can enter hosts in the New Project form using the same table as Kubernetes
  nodes (name, IP, Vault credential, OS, port), and the existing Add Hosts
  dialog on the project page still works for adding more later. Nothing
  writes hostname/IP entries into `/etc/hosts` or the Windows hosts file —
  that was not part of the approved change.
- **Optional symlink paths are exposed for Tomcat, WildFly, PostgreSQL,
  MySQL, NGINX, IIS, Docker and Harbor.** The first six installers already
  understood symlinks; the form previously hard-coded them off. Docker and
  Harbor now create a symlink too when both paths are supplied. Kerberos
  still has no symlink input because its worker script is precheck-only.
- **Per-instance ports and instance counts** are available in the form for
  the installers that support multiple instances. MySQL (one instance per
  run), Docker, Harbor and Kerberos remain single-purpose by design.
- **Uninstall scripts are generated but not wired in.** One script per
  installable software now exists under `backend/scripts/linux` and
  `backend/scripts/windows` (plus shared helpers); they are deliberately
  not exposed in the UI or backend yet. See "Uninstall scripts" below.
- **Windows Vault setup is added.** The Vault page now has a
  *Windows / WinRM* credential mode with an optional domain; the backend
  stores it as `windows-password` and WinRM builds `DOMAIN\user` (or
  `.\user` for local accounts) from it. Still to verify against a real
  domain-joined Windows host — the local test suite uses a fake SSH/WinRM
  transport.
- **Documentation is being kept in sync:** the stale WinRM paragraph in
  "Known limitations" has been corrected above.

## Uninstall scripts

Each installer has a matching uninstaller, now exposed in the UI only for a
host where **that exact script has a completed installation**. The backend
re-checks the on-host record and refuses anything prepared, running, failed or
merely present in another project. On Linux run
`sudo backend/scripts/linux/<Software>Uninstall.sh [config.json] [options]`;
on Windows run `backend/scripts/windows/<Software>Uninstall.ps1` from an
elevated PowerShell. Pass the same JSON config used for installation so
instance services, ports, symlinks and data paths are removed precisely.

Options: `--purge-data` (`-PurgeData` on Windows) deletes application data,
`--keep-symlinks` / `--keep-logs` preserve those items, `-y` / `-Yes` skips
the confirmation. By default the scripts remove the services, configs,
runtime files, symlinks and audit-recorded firewall rules they created, but
leave data in place. Docker's OS package and Kerberos domain membership are
never removed by these scripts.

## Adding hosts at project creation

The New Project page now shows a host table for Software and Kerberos
projects, matching the Kubernetes node table: name, IPv4 address, Vault
credential, OS and SSH/WinRM port. Selecting a Windows Vault credential
switches that row to Windows and port 5986 automatically. Hosts can still be
added later with the "Add hosts" dialog on the project page (up to 100 per
project), so both entry points are available.

## Windows Vault credentials

On the Vault page choose **Windows / WinRM** to register a credential for a
Windows host. Store a plain username and password, plus an optional domain.
The backend stores this as auth type `windows-password`; WinRM connects as
`DOMAIN\user` when a domain is set, otherwise as `.\user` for a local
account. Existing `password` credentials continue to work unchanged.

## On "self-modifying code"

You asked for the AI to change its own code when it hits an error. I'm
not building that, and it's worth explaining why plainly rather than
just quietly not doing it: this system already runs real commands with
sudo on real infrastructure. Every one of those commands goes through a
safety gate (SAFE auto-applies, RISKY asks you) precisely because a bad
command failing is loud and contained to one VM. A bad *code* change has
no equivalent review step, it affects every future run for every
project, and if it's subtly wrong it can compound in ways that are much
harder to detect than a shell command exiting non-zero. The outcome
feedback loop above is the responsible version of "gets better from
experience" — it learns from real results without ever touching its own
source. A genuine bug in the code itself should fail loudly with a full
stack trace and get fixed by a human (or by asking me), not get silently
patched by the same system that's already running with elevated access.

A real, self-healing Kubernetes provisioning platform. Give it VMs and
credentials; it checks connectivity, inspects each host over real SSH,
diagnoses anything not cluster-ready with a retrieval-augmented AI model,
fixes what's safe to fix automatically, installs Kubernetes, and validates
the result — pausing to ask you only when a fix is genuinely risky and
you haven't opted out of that, or when an automatic fix has failed
several times in a row with no sign it's transient.

## What this is, plainly

Every SSH connection, every discovery command, every remediation command,
and every `kubeadm`/RKE2 install step in this codebase is **real** — there
is no simulated success/failure anywhere. The backend actually opens SSH
sessions (via `ssh2`) and runs actual commands on your VMs; the AI service
actually retrieves from its knowledge base and returns a real diagnosis;
credentials are actually encrypted (AES-256-GCM) before they touch MongoDB.

The one honest caveat: this was built in a sandboxed environment with no
outbound network access, so none of the SSH/Mongo/Kubernetes code has been
run against a live target. Every piece was written against the standard,
well-documented APIs (`ssh2`, Mongoose, `kubeadm`/RKE2's own documented
output formats) and syntax-checked, but "correct by construction" isn't
the same as "verified against your infrastructure." Test it against a
disposable VM or two before pointing it at anything you care about.

## Architecture

```
frontend/    React + Vite + Tailwind — Dashboard, Create Project, Vault,
             and the simplified 3-step Project page
backend/     Node.js + Express — real SSH engines (connection, discovery,
             evidence, remediation, provisioning, validation), MongoDB
             persistence, AES-256-GCM credential vault, the setup
             orchestrator that ties it all into one automated flow
ai-service/  Python + FastAPI — KubeForge AI: TF-IDF retrieval over a
             20-entry knowledge base + structured synthesis, no external
             AI API required
```

```
frontend (5173) --/api proxy--> backend (5000) --/diagnose--> ai-service (8000)
                                      |
                                 real SSH (ssh2) ---> your VMs
                                      |
                                   MongoDB
```

## Prerequisites

- Node.js 18+, Python 3.10+, a running MongoDB (local `mongod` or Atlas)
- One or more VMs you actually control, reachable over SSH from wherever
  you run the backend
- **Passwordless sudo for the SSH user** (or root login). Remediation and
  provisioning commands run as `sudo -S` with the credential's password
  piped to stdin; if you're using SSH-key auth instead of a password,
  there's nothing to pipe, so that user **must** have `NOPASSWD` sudo
  configured (`visudo` → `youruser ALL=(ALL) NOPASSWD: ALL`, or scope it
  to the specific commands in `backend/src/services/*.js` if you'd rather
  not grant blanket NOPASSWD).
- For **Kubespray** specifically: it's an Ansible project meant to run
  *from a deploy host against an inventory*, not something installed on
  the target VMs. Clone it and install its requirements on the machine
  running this backend:
  ```bash
  git clone https://github.com/kubernetes-sigs/kubespray.git
  cd kubespray && pip install -r requirements.txt
  ```
  Then set `KUBESPRAY_PATH` in `backend/.env` for a local (non-Compose)
  backend, or in the root `.env` when running with Docker Compose. Compose
  mounts that checkout at `/kubespray` in the backend container and installs
  `ansible-playbook` there; the checkout must be writable because KubeForge
  writes its generated inventory into `inventory/kubeforge/`.

## Running it

### 1. AI service

```bash
cd ai-service
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

### 2. Backend

```bash
cd backend
cp .env.example .env
npm run generate-key        # paste the output into CREDENTIAL_ENCRYPTION_KEY in .env
# also set MONGODB_URI in .env if it's not a local default mongod
npm install
npm start
```

### 3. Frontend

```bash
cd frontend
npm install
npm run dev
```

## Using it

1. **Vault page** — the page lists saved credentials; use the **Add credential**
   button in the top-right to register a real SSH or WinRM login. Row actions
   let you edit or delete a credential. Secrets are encrypted before they're
   stored and are never shown again; you'll select credentials by name, not
   by pasting secrets again.
2. **Create Project** — fill in the cluster config and add your VMs by
   name/IP/role, picking the credential you just registered.
3. On the project page, three steps, left to right:
   - **Check Connection** — opens a real SSH session to every VM and
     closes it; confirms reachability and auth before anything else runs.
   - **Discover** — read-only. Runs ~16 real diagnostic commands per VM
     (swap, kernel modules, sysctl, firewall, container runtime, DNS,
     leftovers, clock sync) and records the actual output.
   - **Start Kubernetes Setup** — fully automated from here. It re-checks
     desired state against real state, and for anything wrong: gathers
     fresh evidence live, sends it to KubeForge AI, and either applies
     the fix immediately (low risk) or pauses with an **Approve &
     Continue** card (higher risk — things like firewall changes or
     wiping leftover cluster data always require your click). Once
     clean, it installs Kubernetes for real, and if any install command
     fails, the exact same AI-repair loop kicks in automatically before
     retrying. It finishes by running real `kubectl` checks against the
     new cluster.
4. **Rollback** uses an internal execution record of commands run on your
   VMs; each fix carries its own inverse command, and a provisioned cluster
   is undone via the real uninstall procedure for whichever method you used
   (`rke2-uninstall.sh`, `kubeadm reset`, or Kubespray's `reset.yml`). There
   is no project activity/audit tab or collection — that record exists only
   to make rollback possible.

## Provisioning methods — how "real" each one is

- **RKE2**: fully scripted per-VM over SSH — install script, token
  retrieval from the primary control plane, join config written to every
  other node. This is the most straightforward of the three (single
  install script, built-in CNI) and the path I'd trust most without
  testing it yourself first.
- **kubeadm**: fully scripted — package install, `kubeadm init` on the
  primary control plane, the join command is parsed out of its output
  with a regex matching the standard `kubeadm join ... --discovery-token-
  ca-cert-hash sha256:...` format, then run on every other node. The CNI
  step applies a pinned Calico/Flannel/Weave manifest; **Cilium has no
  single-manifest install**, so picking kubeadm + Cilium will provision
  the cluster but skip CNI installation — install Cilium yourself
  afterward (`cilium install` via its CLI) or pick a different CNI.
  Multiple control planes are supported for RKE2; kubeadm's HA control-
  plane certificate-sharing flow is not implemented — stick to one
  control-plane node with kubeadm for now.
- **Kubespray**: shells out locally to `ansible-playbook` against a
  generated inventory. Correct in shape, but it's the path most sensitive
  to your specific Kubespray version's expectations — read its docs for
  your target OS before relying on it.

## Known limitations, stated plainly

- **WinRM is implemented for software/Kerberos hosts, not for Kubernetes
  nodes.** Linux hosts use SSH; Windows hosts use WinRM with a Vault
  *Windows / WinRM* credential (see the Windows VMs section below). Kubernetes
  node setup still assumes Linux/SSH only.
- **Cluster-validation failures don't loop back into auto-repair.** If
  the post-install `kubectl` checks fail, the project is marked `Failed`
  with the check details shown — you fix it and re-run Start Setup,
  rather than the AI attempting a cluster-level fix on its own. Pre-
  install issues *do* get the full auto-repair treatment; this is a
  deliberate scope line, not an oversight — a wrong guess about *why* a
  live cluster is unhealthy is a worse failure mode than asking a human.
- **The regex that parses `kubeadm init`'s join command** matches the
  standard, current output format. If your kubeadm version changed that
  format, the AI's knowledge base has an entry for exactly this failure
  and will tell you to run `kubeadm token create --print-join-command`
  yourself.
- Rollback reverses remediations command-by-command and, if a cluster was
  provisioned, runs a full uninstall — it does not surgically undo
  individual provisioning steps (that's not really how real teardown
  works anyway; a clean uninstall is the standard practice).

## Extending the knowledge base

Everything the AI can diagnose lives in `ai-service/app/knowledge_base.py`
as a list of `{ id, title, keywords, root_cause, remediation, risk_level }`
entries, each remediation step optionally carrying a `rollback` command.
Add an entry and the retriever picks it up automatically.

---

## Software installs on VMs (Tomcat, WildFly, PostgreSQL, MySQL, Docker, Nginx, Harbor, Kerberos)

Open a project and click **Software on VMs**. Pick a VM, pick the software, fill the form the backend generates for that
script, and KubeForge uploads the vendor script plus an encrypted config to the VM, runs it, streams the output, and
reads the result back. The VM keeps the real install state and logs, but MongoDB holds a **project-scoped
`hostStatus` snapshot** captured by **Check Connection**. Opening a project or switching between projects reads that
snapshot (host shared by two projects gets one record in each); it never opens SSH/WinRM just to display data.
Reachability comes only from the SSH/WinRM check: if the login works but its account cannot sudo/read KubeForge state,
the host is still shown as connected with an "install data unavailable" note. An explicit **reveal passwords** click
is the only other read that reconnects to the host. Software details never appear in Kerberos or Kubernetes projects.

```
/opt/kubeforge/<software>/
  script/<Vendor>.sh              the vendor install script (backend/scripts/linux)
  kf-run.sh                       generated runner: reads key+env from stdin, decrypts config to a 0600 temp file, runs the script, deletes it
  config/worker-config.json.enc   exactly the JSON the script reads, AES-256-CBC (openssl format)
  config/values.json.enc          the form values incl. passwords (so re-runs and "reveal" work)
  meta.json                       version, instances, ports, usernames, state, attempts (no secrets)
  history.jsonl                   every attempt, AI diagnosis, fix and outcome
  status/ audit/ logs/            written by the vendor script itself (+ status/runner.json with the exit code)
```

**Encryption.** The passphrase is never stored: `HMAC(CREDENTIAL_ENCRYPTION_KEY, "<vm ip>:<software>")`. It travels only over
the SSH session's stdin for the length of one run. Passwords are never inside the JSON (it only names env vars such as
`KF_TOMCAT_MANAGER_PASSWORD`); they are passed via stdin as well and are redacted from the streamed log.

**Self-healing.** If the script fails, the last log lines go to the AI service (`/diagnose`; 18 new `inst-*` knowledge-base
entries: apt/dpkg locks, interrupted dpkg, stale index, rpm metadata, missing python3/curl/jq/tar/openssl, clock skew,
download/checksum failures, systemd reload, disk space, port in use, MariaDB conflict, non-empty PG data dir, Harbor
resources). Low-risk fixes are applied and the script is re-run; medium/high-risk fixes wait for **Approve fix** (unless the
project has auto-approve on); entries without a command stop with a manual-action message. At most 3 fixes per run, and an
identical repeated failure stops early. A fix's outcome is reported to the AI service only after the re-run, so ranking
learns from "did the install actually succeed", not "did the fix command exit 0".

**Kerberos.** Mark the DC VM as *Windows* (reached over WinRM with an Administrator login) and workers as *Linux* (key-based SSH
from the DC, passwordless sudo). *Prepare workers* uploads the worker script everywhere; *Run domain controller script* runs
`kerberos-dc-setup.ps1` on the DC (as a SYSTEM scheduled task, token passed as an environment variable), which calls `GET /api/kerberos/config`, promotes the forest if needed (reboot, then run it
again), copies `worker-config.enc` to each worker and calls `POST /api/kerberos/worker-ready` per worker; the backend then
SSHes into that worker and runs its script. Set `PUBLIC_BASE_URL` to an address the DC can reach. The worker script itself
still only does prechecks (domain join is not implemented in it).

**Requirements on Linux VMs.** An SSH user with sudo; Linux with systemd; `openssl` (for the runner) plus whatever each script
checks itself (python3, curl, tar, sha256sum; jq for Nginx; Docker for Harbor).

**Fixes made to the script copies** in `backend/scripts/linux`: state dirs moved from `/opt/software-installation/*` to
`/opt/kubeforge/*`; Tomcat and WildFly failed whenever no `symlink` block was configured; Tomcat compared the firewall flag
to `true` while Python prints `True`; PostgreSQL ran `-u` as a command when already root; Harbor can now answer its prompts
from `KF_*` variables (`KF_NONINTERACTIVE=1`); Windows PostgreSQL used an undefined `$activeProfiles`. The Windows copies in `backend/scripts/windows` got the same state-directory change.

**Tests (no real VMs needed).** `npm run test:routes`, `npm run test:install` (needs the AI service on :8000) and
`npm run test:windows` (needs PowerShell 7: `PWSH=/path/to/pwsh`) run the real runners, encryption, VM store, routes and AI fix loop
against a fake SSH server / real PowerShell and stand-in vendor scripts. The real vendor scripts and the WinRM network layer
have **not** been exercised against real VMs here.

### Windows VMs (WinRM)

Windows VMs are driven over **WinRM** (not SSH, and not RDP, which only carries a screen). Set **OS = Windows** on the VM row; the port
column then means the WinRM port (5986 HTTPS, the default, or 5985 HTTP). Supported on Windows: **Tomcat 11.x, PostgreSQL, Docker, NGINX, IIS**
(MySQL on Windows is not wired up yet) plus the Kerberos domain controller. A failed install goes through the same KubeForge AI loop as
Linux: diagnosis from Windows-specific KB entries, low-risk PowerShell fixes over WinRM, then an automatic re-run. Risky or unknown cases
still stop for a human to approve or fix. The error, diagnosis, commands applied and retry result are saved in `solution.json` on the VM
and shown in the host's Terminal tab.

Enable an HTTPS WinRM listener on each Windows VM (elevated PowerShell; use a real certificate in production):

```powershell
$cert = New-SelfSignedCertificate -DnsName $env:COMPUTERNAME -CertStoreLocation Cert:\LocalMachine\My
winrm create winrm/config/Listener?Address=*+Transport=HTTPS "@{Hostname=`"$env:COMPUTERNAME`";CertificateThumbprint=`"$($cert.Thumbprint)`"}"
New-NetFirewallRule -DisplayName "WinRM HTTPS" -Direction Inbound -Protocol TCP -LocalPort 5986 -Action Allow
```

Vault credential: choose *Windows / WinRM* (`windows-password`) and enter a plain username such as `Administrator`, optionally with a domain;
it is sent as `DOMAIN\Administrator` or `.\Administrator` (NTLM). A regular *password* credential with `DOMAIN\user` in the username still works.
The account must be a local administrator. TLS certificates are not verified by default (lab-friendly); `winrmVerifyTls` on the VM turns that on.

How a Windows install runs: files are uploaded in ~3 KB base64 chunks (a WinRM command line is limited to ~8 KB); the run is a one-shot **SYSTEM
scheduled task** (`KubeForge-<software>`) so it survives WinRM's operation time limit; the backend follows `logs\kf-run.log`. `kf-run.ps1` reads
the passphrase + environment from `run\payload.json` and deletes that file immediately, decrypts the config (needs .NET 4.7.2+, i.e. Windows
Server 2019 or newer), runs the vendor `.ps1`, removes the decrypted copy, and writes `status\runner.json`. The `run\` and `config\` folders
are restricted to SYSTEM and Administrators.

---

## Accounts, project types and the new UI

**Accounts.** Register and sign in at the login page. Passwords are hashed with scrypt; the session is a signed token in an
`httpOnly`, `SameSite=Strict` cookie (so page scripts cannot read it and the live-log streams are authenticated too). Every project, host
and Vault credential belongs to the user who created it; other users' data looks like "not found". Vault references are stored namespaced
per user (`<userId>:<ref>`). Repeated bad logins are throttled. `ALLOW_REGISTRATION=false` closes sign-up once your team has accounts.
Projects created before accounts existed have no owner and are no longer listed (assign an `owner` in MongoDB to keep them).

**Three project types**, each labelled by colour everywhere (mocha = Kubernetes, lavender = Kerberos, platinum = Software):
- *Kubernetes setup* - the original flow (nodes are chosen when the project is created).
- *Kerberos setup* - name only; add a Windows domain controller and Linux workers on the project page, then run the wizard.
- *Software installation* - name only; add up to **100 hosts** (one by one or paste a list), tick any number of them, pick the software, fill in
  just that software's fields, and install on all ticked hosts (3 at a time). Click a host to see what is installed there: status, ports, accounts,
  and the one command that was executed. Linux and Windows hosts are installed separately because their installers differ.

**Host login for scripts.** Each script run receives the host's own login as `KF_HOST_USER` / `KF_HOST_PASSWORD`, over the same channel as the
other secrets (stdin on Linux; the short-lived, SYSTEM/Administrators-only `run\payload.json` on Windows, deleted before the script starts).
Never on a command line, masked in streamed logs. The shipped scripts already run as root/SYSTEM, so none of them needed changes; a script that
has to authenticate as the host user can read those two variables.

**Design.** Mocha brown `#6F4E37`, platinum silver `#E5E4E2` and pale lavender `#E6E0F0` (plus tints of them) define the whole UI; Tailwind's
`gray` is remapped to platinum. Only success/failure/warning states use green/red/amber so problems stay obvious. See `frontend/tailwind.config.js`.

## Run with Docker

```bash
cp .env.example .env                 # set CREDENTIAL_ENCRYPTION_KEY:  openssl rand -hex 32
docker compose up -d --build
# open http://localhost:8080 and create your account
```

Six containers: `frontend` (nginx: serves the UI and proxies `/api`, with buffering off so install logs stream live), `backend`, `ai-service`
(learned outcomes and verified cases on the `ai-data` volume), `mongo` (`mongo-data` volume), plus the optional `ollama` and one-shot `ollama-init`
containers for the local planner. Only the web port is published. Behind HTTPS set `COOKIE_SECURE=true`.
For Kerberos set `PUBLIC_BASE_URL` to the address the domain controller uses to reach the web port. For Kubespray, set `KUBESPRAY_PATH` in the root
`.env` to a writable checkout on the host; it is mounted into the backend, which ships `ansible-playbook`.
The AI-service image and Compose configuration are built and verified here; the backend image includes Ansible for the Kubespray adapter.

**More tests.** `npm run test:auth` (accounts, ownership, project types, 100-host limit). `npm run ui:sandbox` serves the built UI against the real
routes with in-memory data and a fake SSH host, which is how the browser flow was checked.
