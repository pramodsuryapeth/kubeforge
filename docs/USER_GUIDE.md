# KubeForge User Guide

KubeForge is a local-AI infrastructure workspace. It turns Linux and Windows hosts into verified Kubernetes clusters, Kerberos domains, and software installations, with repair built into every workflow.

This is the product manual for **version 2.2**. A hosted, searchable copy is live at <https://pramodsuryapeth.github.io/kubeforge/>. Every screenshot is copied byte-for-byte from the real interface into `frontend/public/docs/reference/` (and `docs/reference/` for the hosted guide) — no resizing, recolouring or regeneration.

> Keep this guide open in a second tab while you work. Press `/` or `Ctrl/⌘ + K` in the in-app docs to search.

---

## Contents

1. [Start here](#1-start-here)
2. [Before you begin](#2-before-you-begin)
3. [Core concepts](#3-core-concepts)
4. [Quick start](#4-quick-start)
5. [Workspace tour](#5-workspace-tour)
6. [Vault credentials](#6-vault-credentials)
7. [Hosts and roles](#7-hosts-and-roles)
8. [Check Connection](#8-check-connection)
9. [Kubernetes projects](#9-kubernetes-projects)
10. [Kerberos projects](#10-kerberos-projects)
11. [Software projects](#11-software-projects)
12. [Uninstall installed software](#12-uninstall-installed-software)
13. [AI repair and approvals](#13-ai-repair-and-approvals)
14. [Local AI engine and harness](#14-local-ai-engine-and-harness)
15. [Status meanings](#15-status-meanings)
16. [Menus and everyday operations](#16-menus-and-everyday-operations)
17. [Common recipes](#17-common-recipes)
18. [Security and data separation](#18-security-and-data-separation)
19. [Reachability and VM callbacks](#19-reachability-and-vm-callbacks)
20. [Install settings examples](#20-install-settings-examples)
21. [Screenshot index](#21-screenshot-index)
22. [Platform capabilities](#22-platform-capabilities)
23. [Troubleshooting](#23-troubleshooting)
24. [FAQ](#24-faq)
25. [Glossary](#25-glossary)

---

## 1. Start here

Choose the workflow that matches your goal.

| Goal | Project type | Host roles | Main buttons |
| --- | --- | --- | --- |
| Provision a Kubernetes cluster | **Kubernetes** | `Control Plane`, `Worker` | Check Connection → Discover → Start Kubernetes Setup |
| Promote a Windows domain controller and prepare Linux workers | **Kerberos** | `DC`, `Worker` | Check Connection → Discover → Start Kerberos Setup |
| Install or uninstall Tomcat, Docker, PostgreSQL, NGINX, IIS, etc. | **Software** | `Host` | Check Connection → Install on N host(s) → Uninstall |

![Project type chooser](reference/project-types.png)

![Project type chooser after Vault setup](reference/choose-project-type.png)

### The five rules

1. **Credentials live in Vault.** Hosts reference a credential name; secrets are never typed into the project form.
2. **Connection is a saved snapshot.** Opening a project later does not contact your machines.
3. **Discover is read-only.** Kubernetes and Kerberos require successful discovery before setup.
4. **Setup is explicit.** Nothing is installed just because you opened a page.
5. **High-risk and destructive fixes wait for you.** Low and medium-risk fixes apply automatically with the command shown.

---

## 2. Before you begin

- [ ] You can sign in to the KubeForge workspace.
- [ ] Every target host has a reachable IP address or DNS name.
- [ ] Linux hosts allow SSH on port `22` (or your custom port) and the user has **passwordless sudo** (`NOPASSWD`); `sudo -n true` must succeed without a prompt.
- [ ] Windows hosts allow WinRM HTTPS on port `5986` with a local administrator account.
- [ ] You have a Vault credential for each OS and account type.
- [ ] Firewall rules allow the **backend** to reach host SSH/WinRM ports. KubeForge never changes firewall rules.
- [ ] For Kerberos, you know the domain FQDN, NetBIOS name, DSRM password, and a backend URL the DC can reach.
- [ ] For software installs, you know the target ports so you can avoid conflicts.

> Up to **100 hosts per project**. Host names use letters, numbers, dot, underscore and hyphen, and are limited to 48 characters.

Accounts use scrypt password hashes, signed `httpOnly` / `SameSite=Strict` session cookies (12 hours by default), and generic login errors after throttling.

---

## 3. Core concepts

| Term | Meaning |
| --- | --- |
| Workspace | Your private area. Projects and Vault credentials are scoped to your account. |
| Project | A container for one workflow: Kubernetes, Kerberos, or Software. |
| Host / VM | A machine with a name, IP, OS, port, role and Vault credential reference. |
| Vault credential | An encrypted SSH or WinRM login. The browser sees only the reference and username. |
| Connection snapshot | The last Check Connection result saved on the project. |
| Discovery | Read-only inspection used by Kubernetes and Kerberos before setup. |
| Setup | The action that changes machines: provisioning, DC promotion or installation. |
| AI repair | Evidence-based diagnosis with a safety gate and a visible solution record. |
| Activity log | Live command output shown in the project page during workflows. |
| Approval gate | A pause that shows the exact command before a high-risk or destructive change. |

![Full-width workspace](reference/workspace.png)

---

## 4. Quick start

### Step 1 — Add a Vault credential

Open **Vault**, select **Add credential**, and enter a reference such as `prod-ssh-key`.

- **Linux password**: username `ubuntu`, password.
- **SSH key**: username, PEM private key, optional passphrase.
- **Windows / WinRM**: plain username, password, optional domain `CORP`.

![Vault credential list](reference/vault.png)

![Add credential dialog](reference/vault-add-credential.png)

### Step 2 — Create a project

Choose Kubernetes, Kerberos or Software. The **AI Model** choice is always `KubeForge AI`. The optional **Fully automatic** flag can auto-apply non-destructive high-risk fixes; destructive actions still require approval.

![Kubernetes project form](reference/new-project.png)

### Step 3 — Add hosts with roles

Add name, IP, credential, OS, port and role. You can paste hosts one per line:

```text
k8s-worker-01, 10.0.0.11
k8s-worker-02, 10.0.0.12
10.0.0.13
```

![Kubernetes hosts and roles](reference/kubernetes-hosts.png)

### Step 4 — Check Connection

Run **Check Connection**. It opens real sessions, saves a project-scoped snapshot, and is the only display-oriented live read. Opening a page later reads MongoDB only; **Reveal passwords** is an explicit separate read.

![Check Connection step](reference/project-kubernetes.png)

### Step 5 — Discover or install

- Kubernetes and Kerberos: run **Discover** first.
- Software: tick hosts, choose a product, and select **Install on N host(s)**. An install batch must contain one OS.

### Step 6 — Run setup and watch output

Select Start Kubernetes Setup, Start Kerberos Setup, or the installer. Logs stream over SSE into the project page. Low and medium-risk repairs apply automatically; high-risk and destructive fixes pause with the exact command.

### Step 7 — Verify

Check host rows, output panels and the host drawer. Install cards show the AI diagnosis, matched pattern, confidence, applied commands, exit codes and retry result.

### Step 8 — Uninstall or download the guide

Open a completed install card to **Uninstall**. Use **Help & docs → Guide** to save this Markdown version.

---

## 5. Workspace tour

The workspace uses the full browser width. The sidebar contains **Overview**, **New project** and **Vault**. The top bar contains **Help & docs** and the account menu. Documentation is a full-screen route with no sidebar and opens in a new tab.

| Area | What it does |
| --- | --- |
| Overview | Project totals, readiness, type filters, search and quick launch cards. |
| Project page | Full-width Check Connection / Discover / Setup flow. |
| Host drawer | Narrow drawer with Overview, Details and Terminal tabs for one host. |
| Vault | Corner **Add credential** button; row actions edit or delete. |

![Full-width workspace](reference/workspace.png)

---

## 6. Vault credentials

| Credential type | Use | Required fields |
| --- | --- | --- |
| Linux password | SSH hosts | Reference, username, password |
| SSH private key | Linux hosts | Reference, username, PEM key, optional passphrase |
| Windows password | WinRM hosts | Reference, username, password, optional domain |

- Reference names are what you select on hosts and projects.
- Editing never shows the current secret. Leave the secret blank to keep it.
- Changing auth type requires a new secret.
- Deleting a credential does not rewrite hosts; re-point them before the next connection.
- For domain accounts put `CORP` in the domain field; KubeForge builds `CORP\user`. Local accounts use `.\user`.

![Vault list](reference/vault.png)

![Add credential dialog](reference/vault-add-credential.png)

---

## 7. Hosts and roles

| Project type | Allowed roles | OS rule | Transport |
| --- | --- | --- | --- |
| Kubernetes | Control Plane, Worker | Linux nodes | SSH |
| Kerberos | DC, Worker | DC must be Windows; workers Linux | WinRM for DC, SSH for workers |
| Software | Host | Linux and Windows may be mixed | SSH or WinRM |

Host row menus let you update a host, check one host (Software/Kerberos) or delete the record from the project. Deleting a host never changes the machine.

![Kubernetes host table](reference/kubernetes-hosts.png)

---

## 8. Check Connection

1. Choose the target: Kubernetes step button, Software/Kerberos ticked hosts, or one host from its row menu.
2. KubeForge opens SSH for Linux and WinRM for Windows with the referenced credential.
3. The host table shows Connected or Failed with auth type, timestamp and reason.
4. The result is written to that project's `hostStatus`; opening the page later reads the saved snapshot.

| Result | Meaning |
| --- | --- |
| Connected | The session opened successfully. |
| Connected · nothing installed | Reachable, with no saved installs in this project. |
| Connected · install data unavailable | Reachable, but elevated read rights were missing. |
| Failed | Authentication, port or reachability failed. |

Live checks use bounded parallelism (default six hosts) and one session per host for all installation reads. API callers may pass `cached=1` or `fresh=0` to reuse a snapshot younger than 60 seconds without contacting hosts.

![Project workspace](reference/project-kubernetes.png)

---

## 9. Kubernetes projects

| Setting | Example | Notes |
| --- | --- | --- |
| Kubernetes version | `v1.34.1` | Target package version. |
| Provisioning method | `RKE2` | RKE2, kubeadm or Kubespray. |
| CNI | `Calico` | Calico, Cilium, Flannel, Weave or Canal. |
| Pod CIDR | `10.244.0.0/16` | Pod address range. |
| Service CIDR | `10.96.0.0/12` | Service address range. |

Pod CIDR and Service CIDR must differ; at least one host must be Control Plane. KubeForge never configures firewalls.

### Workflow

1. Assign one or more `Control Plane` hosts and the rest `Worker`.
2. Check Connection.
3. Discover OS, kernel, CPU, RAM, swap, disk, modules, sysctls, DNS, leftovers and NTP.
4. Start Kubernetes Setup. The first log line states the method and CNI.
5. Low/medium failures repair automatically; high-risk and destructive fixes pause for approval.
6. Rollback uninstalls the cluster and reverses remediations with a recorded inverse.

Reachable hosts are excluded from provisioning if they failed discovery, provided one usable Control Plane remains. Final checks verify nodes, CoreDNS, pod health, service networking and CNI pods in the correct namespace.

### Method × CNI matrix

| Method | Calico | Cilium | Flannel | Weave | Canal |
| --- | --- | --- | --- | --- | --- |
| RKE2 | Built-in | Built-in | `cni: none` + manifest | `cni: none` + community manifest | Built-in |
| kubeadm | Tigera operator | Cilium CLI | Manifest | Community manifest (legacy) | Tigera operator, VXLAN |
| Kubespray | Built-in | Built-in | Built-in | No plugin + community manifest | Built-in |

kubeadm generates join commands with `kubeadm token create --print-join-command` and writes kubeconfig for the SSH user as well as root. Kubespray generates inventory plus `group_vars/k8s_cluster/k8s-cluster.yml` and runs with `-b -v`. Docker Compose downloads a pinned Kubespray release into a volume at `/kubespray` on first start, so `KUBESPRAY_PATH` is set automatically and no manual checkout is needed. Keep kubeadm to one control plane; its HA certificate-sharing flow is not implemented.

![Kubernetes project](reference/project-kubernetes.png)

---

## 10. Kerberos projects

A Kerberos project promotes exactly one Windows DC and prepares at least one Linux worker. The worker script performs prechecks and reports `READY_FOR_BACKEND_EXECUTION`; it does not perform the domain join itself.

| Field | Example | Notes |
| --- | --- | --- |
| Domain FQDN | `corp.example.com` | Full DNS name of the new domain. |
| NetBIOS name | `CORP` | Short name, at most 15 characters. |
| DSRM password | — | Encrypted with the project id; only `dsrmSaved` is exposed. |
| Backend URL | `https://<your-tunnel>.inc1.devtunnels.ms` | Address the DC uses for configuration callbacks. |

![Kerberos setup fields](reference/kerberos-setup.png)

These fields are creation-time only. The Edit dialog changes name, description and AI assistant.

Workflow: add the Windows DC and Linux workers → Check Connection → Discover → Start Kerberos Setup. The DC runs as a SYSTEM scheduled task, calls `GET /api/kerberos/config`, distributes encrypted worker config and calls `POST /api/kerberos/worker-ready`. If the DC reboots, the project shows **Awaiting Reboot**; rerun Start Kerberos Setup after it returns.

![Kerberos project](reference/project-kerberos.png)

---

## 11. Software projects

A Software project groups hosts that receive installers. Hosts are plain `Host` roles. Linux and Windows machines may coexist, but each install batch must contain one OS.

Workflow:

1. Create the project and add hosts with a Vault credential.
2. Check Connection. Linux needs passwordless sudo to read KubeForge state; Windows needs local admin.
3. Tick hosts, choose a product and fill the generated form.
4. Select **Install on N host(s)** and watch the streamed output.
5. Open the host drawer's Overview or Details to see ports, accounts and the AI solution when a repair occurred.
6. Uninstall from the install card when available.

The software catalog is hidden in Kubernetes projects and reserved for the worker flow in Kerberos projects. Windows Docker installs write `C:\ProgramData\KubeForge\docker\config.json` and patch Microsoft's bootstrap task so it works when KubeForge runs as SYSTEM.

### Updating the installer script on a host

KubeForge ships the installer scripts with the backend. Each prepared host stores a copy of the script plus the hash of the copy that was uploaded. After a KubeForge update, the host may still hold the old script. The install card then shows **This host still holds an older copy…** with an **Update script on VM** button. That button uploads the current backend script and regenerated runner to the host without changing settings, ports or installation state. The same action is always available from the card footer as **Update script on VM**. A normal **Re-run** also re-uploads the current script, so the fix for an outdated copy is either action.

![Software project](reference/project-software.png)

![Software project form](reference/software-project-form.png)

---

## 12. Uninstall installed software

Uninstall appears only for an exact completed install with a matching uninstaller for that OS. A failed uninstall keeps the card and changes the action to **Retry uninstall**; it does not hide the record. A successful uninstall removes only that software's scripts, config, history, status and runner state — never the shared KubeForge root or another install.

| Action | When available | What it does |
| --- | --- | --- |
| Uninstall / Retry uninstall | Completed install, or failed uninstall that left software installed. | Runs the matching uninstaller, then cleans that software's KubeForge files. |
| Uninstall and delete data | Inside Details on an eligible card. | Also removes the stored data directory. Irreversible. |
| Remove host / Delete project | Row or project menu. | Removes KubeForge records only; nothing is uninstalled remotely. |

On Linux run `sudo backend/scripts/linux/<Software>Uninstall.sh [config.json] [--purge-data]`. On Windows use elevated `backend/scripts/windows/<Software>Uninstall.ps1 [-PurgeData]`.

---

## 13. AI repair and approvals

The diagnosis engine is **KubeForge AI**. It is a local retrieval engine with verified cases and an optional local planner — not a chatbot and not an agent installed on your hosts.

Bounded high-level reasoning is enabled by default. It compares the leading retrieved hypotheses, records evidence gaps and plan checks, lowers confidence when two patterns are equally supported, and asks the repair harness for one more read-only probe before acting. Reasoning is advisory only: it never writes, selects or authorises a command, and a confidence drop can only keep or raise the safety level. The reasoning trace is emitted in the activity log. `HIGH_LEVEL_REASONING_ENABLED=false` turns the layer off.

### The repair loop

1. A setup, discovery or install step fails a verification check.
2. KubeForge collects fresh evidence over SSH or WinRM: command output, service state, packages, ports, permissions and logs.
3. `failureInvestigator.js` normalises the failure and selects OS-specific probes. A Windows port conflict, for example, is matched from `TCP port 80 is already in use by PID 4` and probed with `Get-NetTCPConnection`.
4. The AI service ranks knowledge entries, verified cases and real outcome history. No match means `manual_review`.
5. The safety engine classifies the plan. Low and medium-risk fixes with a known match, confidence ≥ 0.62 and an executable command are applied automatically; the exact command is emitted first. High-risk, destructive and manual-only plans wait for a human.
6. The caller re-runs the failed check. Only a verified fix is promoted into local cases and outcome statistics. Up to three attempts; an identical repeated failure stops early. A command counts as successful only when it exits `0`; a `success` flag cannot override a nonzero `exitCode`/`exit_code`, both `exitCode` and `exit_code` are accepted, and commands containing credential-like material are not promoted.

### Where to see the solution

Install cards and Details show the failure, matched pattern and confidence, proposed plan and commands, manual action, the exact commands KubeForge ran with exit codes, and the retry result. The same compact record is kept on the VM in `solution.json`. There is no separate Activity tab or audit terminal; the internal execution log exists only for rollback.

### Safety policy

| Plan | Behaviour |
| --- | --- |
| Low risk, executable command, known match, confidence ≥ 0.62 | Auto-applied and re-verified; command shown in the log. |
| Medium risk with the same requirements | Auto-applied and re-verified; command shown in the log. |
| High risk | Pauses with the exact command; use **Apply fix & re-run** or **Apply & Continue Setup**. |
| `delete_data`, `wipe_etcd`, `reboot_host`, destructive patterns, `destructive: true`, unsafe dynamic commands, credential-like material | Always pause, even if a project enables **Fully automatic**. |
| Manual-review note with a deterministic backend playbook | Safe, allow-listed commands auto-apply at sufficient confidence; destructive playbooks show the exact commands and apply after one explicit approval. The combined final plan is rechecked before auto-apply. |
| External-only case (VM size, credentials, CIDRs, firewalls, console changes) | Shows a no-command confirmation card. Confirming re-runs backend verification; the browser never supplies a command. |
| Already installed software | KubeForge reports the existing installation and makes no changes. |
| Port conflict on a free port | Two explicit choices only (see below); nothing is killed or changed automatically. |

A port conflict is deliberately a user decision. When the target software is not installed but its port is in use, the drawer shows the exact PID, process name and command line. Choose a different free port (KubeForge patches the encrypted config and re-runs the install), or explicitly confirm that KubeForge should stop that process and keep the port. KubeForge re-checks the holder immediately before stopping it, refuses protected system/remote-access processes, and records every command it ran.

---

## 14. Local AI engine and harness

Everything runs in your deployment. There is no cloud LLM call.

| Stage | What happens |
| --- | --- |
| Normalise | Failure text, OS and command are converted to a canonical problem shape. |
| Investigate | OS-specific signatures select probes, including Windows PID/port errors and the Docker SID error. |
| Collect evidence | Fresh read-only commands run over the same SSH/WinRM channel. |
| Retrieve | Strict KB entries (227 loaded in the current build), verified cases and outcome statistics are ranked for the current context. |
| Reason | Bounded high-level layer compares the top hypotheses, records evidence gaps and plan checks, and recommends one extra read-only probe for close matches. |
| Plan | Optional Ollama-compatible `qwen2.5:3b-instruct` planner. By default it only selects retrieved steps; with `DYNAMIC_APPLY_ENABLED=true` it can write evidence-adaptive commands that are validated and safety-gated. |
| Safety gate | `safetyEngine.js` enforces the policy in the table above. |
| Apply and verify | The caller re-runs the check before success is recorded. |
| Feedback | `/feedback` and `/cases` update future ranking with bounded, sanitised data. |

If Ollama is unavailable, times out or returns an unsafe plan, the deterministic retrieval result is used. `LOCAL_MODEL_ENABLED=false` disables the planner; `LOCAL_EMBEDDINGS_ENABLED=true` enables optional semantic reranking after pulling `nomic-embed-text`.

Dynamic mode is optional and still bounded. `DYNAMIC_INVESTIGATION_ENABLED=true` lets the local model propose up to two extra read-only probes when a diagnosis is weak; unknown, chained or credential-reading probes are discarded and the fixed catalogue is used instead. `DYNAMIC_APPLY_ENABLED=true` lets it write the fix command from live evidence. Only single reversible commands (restart/start, package install, bounded sysctl, file creation) can auto-apply; every other command — including destructive patterns — pauses for approval with the exact command shown. `POST /probe` is best-effort: a failure never blocks a repair. If probe collection or refined retrieval fails, the initial diagnosis is retained; the refined diagnosis replaces it only after the second retrieval succeeds.

Endpoints: `GET /health`, `GET /stats`, `GET /knowledge`, `GET /cases`, `POST /diagnose`, `POST /probe`, `POST /feedback`, `POST /cases`. Verified cases contain signature, context and commands only — never stdout, credentials or full command output. Credential-like material in verified commands is filtered, commands are bounded, and up to four successful commands are retained. KubeForge AI never modifies its own source code.

---

## 15. Status meanings

| Status | Meaning | Next action |
| --- | --- | --- |
| Draft | Project exists with no successful workflow state. | Run Check Connection. |
| Connected | At least one connection result is saved. | Run Discover or install. |
| Discovered | Kubernetes/Kerberos inspection completed. | Start the relevant setup. |
| Setting Up / Running | A workflow is running. | Watch the output. |
| Awaiting Approval | A high-risk or destructive fix is waiting. | Read the exact command, then approve. |
| Awaiting Reboot | Kerberos DC promotion requires a reboot. | Wait, then rerun Start Kerberos Setup. |
| Ready | Workflow completed and verified. | Review hosts, ports and install records. |
| Failed | A step failed. | Read the log and rerun after fixing the cause. |

---

## 16. Menus and everyday operations

| Task | How |
| --- | --- |
| Rotate a credential | Add or edit the Vault credential; leave secret blank to keep it, or enter a new one. Re-check affected hosts. |
| Fix one unreachable host | Software/Kerberos row menu → Check connection. |
| Resume after approval | Review the command, then select the apply button shown in the card. |
| Resume after reboot | Wait for the DC, then select Start Kerberos Setup again. |
| Inspect install details | Open the host drawer and use Overview or Details. |
| Retry an uninstall | Open the failed install card and select **Retry uninstall**. |
| Remove a host/project | Use the row or project menu. Machines are not changed remotely. |

---

## 17. Common recipes

### A — First Kubernetes cluster

1. Add an Ubuntu SSH credential in Vault.
2. Create a Kubernetes project with RKE2 and Calico.
3. Add one Control Plane and two Worker hosts.
4. Check Connection → Discover.
5. Start Kubernetes Setup; approve only after reading high-risk commands.
6. Confirm the project shows Ready.

### B — First Kerberos domain

1. Add a Windows WinRM credential and a Linux SSH credential.
2. Create a Kerberos project with FQDN, NetBIOS name, DSRM password and a reachable backend URL.
3. Add one Windows DC and at least one Linux worker.
4. Check Connection → Discover → Start Kerberos Setup.
5. If the DC reboots, rerun after it returns.

### C — Install Docker on Windows

1. Create a Software project with the Windows host and a Windows/WinRM credential.
2. Check Connection and confirm local admin rights.
3. Choose Docker and fill the form.
4. Watch the SYSTEM scheduled-task output.
5. If the Microsoft bootstrap reports SID error `0x80070534`, rerun from KubeForge so the patched script is used.
6. Open the host drawer to see ports, config path and any AI repair commands.

### D — Recover from a port conflict

1. Open the install card. KubeForge reports that the selected port is in use and shows the inspected owner.
2. Pick **Change port** and enter a free port. KubeForge updates the encrypted config, re-prepares the artifacts and re-runs the install — or pick **Use the same port** and explicitly confirm that KubeForge should stop the process.
3. On takeover, KubeForge re-inspects the port first and aborts if the holder changed. Protected system, remote-access and KubeForge processes are refused.
4. Confirm only when you accept the exact commands shown. KubeForge never picks a port or kills a process on its own.

---

## 18. Security and data separation

- Vault credentials are AES-256-GCM encrypted at rest and decrypted only in memory for the connection that needs them.
- Secrets are not returned after saving. Reveal passwords is an explicit live action and is never cached.
- DSRM passwords are encrypted with the project id; project JSON exposes only `dsrmSaved`.
- Project lookups are owner-scoped; another user's project returns `404`.
- Saved details are cached briefly in the browser and backend, then invalidated after every action.
- Opening a page never contacts hosts. Check Connection, Reveal and user-triggered workflows do.
- Software visibility is filtered by project type: Kerberos and Kubernetes projects never show the general catalog.
- There is no Activity tab or audit collection; an internal execution log supports rollback only.

KubeForge never configures firewalls, installs a permanent AI agent, guesses an uninstaller, uninstalls software when you delete records, or sends full command output to the AI service.

---

## 19. Reachability and VM callbacks

Backend connects out to hosts over SSH/WinRM. Kerberos DCs and workers call back through `PUBLIC_BASE_URL`; that value must be reachable from the VM, not just from your browser.

| Purpose | Current address |
| --- | --- |
| UI (local dev) | `http://localhost:5173` |
| UI (Compose) | `http://localhost:8080` |
| Backend | `http://localhost:5000` |
| AI service | `http://localhost:8000` |
| VM → backend callbacks | `https://<your-tunnel>.inc1.devtunnels.ms` |

To recreate it: start a public/anonymous VS Code Dev Tunnel forwarding port 5000, set `PUBLIC_BASE_URL` to the HTTPS origin without a trailing slash, restart the backend, re-prepare generated scripts, and verify `curl https://<tunnel>/api/health`.

The old dummy Docker callback `http://127.0.0.1:9/kubeforge-unused` was removed. Runners re-sync the vendor script, wrapper and Docker config before each run, so stale generated files self-heal.

---

## 20. Install settings examples

| Software | Example settings |
| --- | --- |
| Apache Tomcat | Version `10.1.34`, Java 17, instance `main` on port `8081` |
| WildFly | Version `35.0.1.Final`, bind `0.0.0.0`, management user `cloudhedge` |
| PostgreSQL | Version `16`, database `appdb`, instance `main` on port `5433` |
| MySQL | Series `8.0`, database `sampledb`, port `3306` |
| Docker | 2048 MB disk check, optional data symlink `/srv/docker-data` |
| NGINX | Site `site1`, port `8085`, web root `/var/www/site1` |
| Harbor | `registry.example.com`, HTTP 80, data dir `/data/harbor` |
| IIS | Site `Default-Web-Site`, port 80, folder `C:\inetpub\wwwroot` |

---

## 21. Screenshot index

Every image below is supplied from the real KubeForge interface and copied byte-for-byte. Open any image in a new tab for the full screen.

| File | Screen |
| --- | --- |
| `workspace.png` | Full-width workspace |
| `project-types.png` | Project type chooser |
| `choose-project-type.png` | Choose project type |
| `vault.png` | Vault credential list |
| `vault-add-credential.png` | Add credential dialog |
| `new-project.png` | New project form |
| `kubernetes-hosts.png` | Kubernetes hosts and roles |
| `kerberos-setup.png` | Kerberos setup fields |
| `software-project-form.png` | Software project form |
| `project-kubernetes.png` | Kubernetes project workflow |
| `project-kerberos.png` | Kerberos project workflow |
| `project-software.png` | Software project workflow |

---

## 22. Platform capabilities

| Area | Capability |
| --- | --- |
| Projects | Kubernetes, Kerberos and Software workspaces with role-based hosts. |
| Kubernetes | RKE2, kubeadm and Kubespray with five CNI options and post-setup verification. |
| Kerberos | Windows domain controller promotion and Linux worker preparation with callbacks through `PUBLIC_BASE_URL`. |
| Software | Install, inspect and uninstall a catalog of server products on Linux or Windows. |
| Vault | Encrypted credentials referenced by hosts; secrets are never shown after saving. |
| Connection | Bounded-parallel live checks saved as a project snapshot; page loads read the snapshot. |
| AI | Local retrieval, verified outcomes and an optional local planner with deterministic fallback. |
| Safety | Automatic low/medium fixes; approval for high-risk, destructive and port decisions. |
| Details | Diagnosis, matched pattern, executed commands and results shown in the host drawer and kept on the host. |
| Lifecycle | Retryable uninstall, cleanup scoped to one product, and rollback where an inverse is recorded. |

---

## 23. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Host unreachable | Check IP, port, credential and network reachability from the backend. |
| Connected but install data unavailable | Grant passwordless sudo (Linux) or local admin rights (Windows), then re-check. |
| Discover disabled | Re-check failed hosts; Kubernetes discovery must succeed. |
| Start Setup disabled | Run Discover and resolve failed hosts. |
| Kubernetes setup pauses | Read the exact high-risk command, then approve if you accept it. |
| Software install pauses | Open the host drawer and review the command before applying. |
| Port conflict | Use the **Change port** choice, or confirm **Use the same port** after reviewing the exact stop command. |
| Windows Docker SID `0x80070534` | Re-run from KubeForge to use the patched Microsoft bootstrap task. |
| Uninstall failed | Fix the host cause and use **Retry uninstall**. |
| Kerberos DC cannot fetch config | Check `PUBLIC_BASE_URL` and the tunnel from the DC, restart backend, rerun setup. |
| Credential list empty | Add a Vault credential first. |
| Docs opened inside the app shell | Reload `/docs`; it is intentionally full-screen. |

---

## 24. FAQ

**Does opening a project contact my hosts?**  
No. It reads saved state. Check Connection, Reveal passwords, and workflows you start do the live reads.

**Can two projects use the same host?**  
Yes. Each project keeps its own snapshot, discovery state and install visibility.

**Which AI heals the VM?**  
KubeForge AI: local retrieval, verified cases and an optional local planner. It applies low/medium fixes with the command shown and asks before high-risk or destructive changes.

**Does KubeForge install an AI agent on my VM?**  
No. Repairs are SSH or WinRM commands during a workflow. The AI does not browse the internet or modify its own source.

**Where are secrets stored?**  
Vault credentials are AES-256-GCM encrypted and never returned to the browser. DSRM passwords are encrypted with the project id.

**Can I change Kerberos domain fields after creation?**  
No. They are captured at creation and reused by Start Kerberos Setup.

**Can I mix Linux and Windows in one install?**  
You can keep both in a project, but an install batch must contain one OS.

**Does deleting a host or project uninstall software?**  
No. Use the Uninstall action on an eligible install card.

**Is there an activity log?**  
There is no separate tab. Kubernetes has an inline Activity Log; Software shows connection and install panels; the internal execution log supports rollback only.

**Why is Documentation not in the sidebar?**  
It opens from **Help & docs** in the top bar or **Documentation** in the account menu, in a new full-screen tab.

**Can I download this guide?**  
Yes. Use the **Guide** button in the docs header, or Print for the browser's PDF option. A hosted version is at <https://pramodsuryapeth.github.io/kubeforge/>.

**Can KubeForge fix any manual problem by itself?**<br>
Only with a fixed, allow-listed backend playbook. Destructive playbooks wait for one explicit approval with the exact commands shown; changes outside the host (VM size, Vault credentials, CIDRs, firewalls) are confirmed and then re-verified.

---

## 25. Glossary

| Term | Short definition |
| --- | --- |
| DC | Domain Controller; the Windows host that runs Kerberos setup. |
| Worker | A Linux host prepared by the Kerberos or Kubernetes workflow. |
| Control Plane | A Kubernetes node that runs control components. |
| CNI | Container Network Interface plugin, for example Calico. |
| CIDR | An IP range used for pods or services. |
| DSRM | Directory Services Restore Mode password. |
| NetBIOS name | Short domain name, for example `CORP`. |
| Snapshot | Saved result of a Check Connection run. |
| Approval gate | Pause that shows the exact command before a high-risk or destructive fix. |
| Rollback | Cluster uninstall plus reversal of recorded fixes where an inverse exists. |
| Uninstall | Running the matching recorded uninstaller for an exact completed install. |
| Dev Tunnel | Public HTTPS path that lets VMs call back to the local backend. |
| Port takeover | Explicit user decision to stop the inspected process holding a port and continue an install. |
| Deterministic playbook | Fixed, allow-listed backend commands used instead of an untrusted AI "manual" note. |
| External confirmation | No-command card used when a required change cannot be made from the target host shell. |
