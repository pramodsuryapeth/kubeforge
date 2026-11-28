# KubeForge User Guide

KubeForge is a SaaS-style infrastructure workspace. It turns a list of Linux and Windows hosts into verified Kubernetes clusters, Kerberos domains, and software installations, with AI-assisted repair built into the workflow.

This guide is the product manual. It explains what to click, what to expect, and what KubeForge does behind the scenes. Every screenshot is copied byte-for-byte from the real interface into `frontend/public/docs/reference/` — no resizing, recolouring, or regeneration.

> Version 2.0 · Reading time: about 20 minutes · Keep this guide open in a second tab while you work.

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
14. [Status meanings](#14-status-meanings)
15. [Menus and everyday operations](#15-menus-and-everyday-operations)
16. [Common recipes](#16-common-recipes)
17. [Security and data separation](#17-security-and-data-separation)
18. [Troubleshooting](#18-troubleshooting)
19. [Screenshot index](#19-screenshot-index)
20. [FAQ](#20-faq)
21. [Glossary](#21-glossary)

---

## 1. Start here

Choose the workflow that matches your goal. The project type controls which roles, buttons, and catalog items you see.

| Your goal | Project type | Host roles | Main buttons |
| --- | --- | --- | --- |
| Provision a Kubernetes cluster | **Kubernetes** | `Control Plane`, `Worker` | Check Connection → Discover → Start Kubernetes Setup |
| Promote a Windows domain controller and prepare Linux workers | **Kerberos** | `DC`, `Worker` | Check Connection → Discover → Start Kerberos Setup |
| Install or uninstall Tomcat, PostgreSQL, Docker, NGINX, IIS, etc. | **Software** | `Host` | Check Connection → Install on N host(s) → Uninstall from host drawer |

![Project type chooser](/docs/reference/project-types.png)

![Project type chooser after adding a credential](/docs/reference/choose-project-type.png)

### Choosing the right flow

| Goal | Roles | Buttons you will use | Result |
| --- | --- | --- | --- |
| Provision a cluster | `Control Plane`, `Worker` | Check Connection → Discover → Start Kubernetes Setup | Validated Kubernetes cluster |
| Create a domain | `DC`, `Worker` | Check Connection → Discover → Start Kerberos Setup | Windows DC plus prepared Linux workers |
| Install or remove software | `Host` | Check Connection → Install on N host(s) → Uninstall | Installed or uninstalled software records |

- **Kubernetes:** Vault credential → hosts and roles → Check Connection → Discover → Start Setup → Verify.
- **Kerberos:** Vault credentials → DC and Workers → Check Connection → Discover → Start Setup → Worker ready.
- **Software:** Vault credential → hosts → Check Connection → choose software → Install → Uninstall.

### The five rules of KubeForge

1. **Credentials live in Vault.** Hosts reference a credential name; the secret is never typed into the project form.
2. **Connection is a saved snapshot.** Opening a project later does not contact your machines.
3. **Discover is read-only.** Kubernetes and Kerberos require a successful discovery before setup is enabled.
4. **Setup is explicit.** Nothing is installed just because you opened a page.
5. **Risky fixes wait for you.** KubeForge AI applies safe fixes automatically and pauses on medium/high-risk changes.

---

## 2. Before you begin

Use this checklist before creating your first project.

- [ ] You can sign in to the KubeForge workspace. Registration is available when the deployment has it enabled.
- [ ] Every target host has a reachable IPv4 address or DNS name.
- [ ] Linux hosts allow SSH on port `22` (or your custom port) and the user can run `sudo`.
- [ ] Windows hosts allow WinRM HTTPS on port `5986` and the account has local admin rights.
- [ ] You have a Vault credential for each OS/account type you plan to use.
- [ ] Firewall rules allow the workspace to reach the host ports.
- [ ] For Kerberos, you know the domain FQDN, NetBIOS name, DSRM password, and a backend URL the workers can reach.
- [ ] For software installs, you know the target ports so you can avoid conflicts.

> KubeForge supports up to **100 hosts per project**. Host names use letters, numbers, dot, underscore and hyphen, and are limited to 48 characters.

### Accounts and sessions

- Registration requires a name, a valid email and a password of 8–128 characters. Duplicate emails are rejected.
- Passwords are stored as scrypt hashes. Login messages are deliberately generic.
- After eight failed logins from the same IP and email within ten minutes, sign-in is throttled.
- Sessions use an HttpOnly, SameSite=Strict cookie and last 12 hours by default. Sign out clears the cookie.

---

## 3. Core concepts

| Term | Meaning |
| --- | --- |
| Workspace | Your private area. Projects and Vault credentials are scoped to your account. |
| Project | A container for one workflow: Kubernetes, Kerberos, or Software. |
| Host / VM | A machine inside a project. It has a name, IP, OS, port, role, and Vault credential reference. |
| Vault credential | An encrypted SSH or WinRM login. The browser only sees the reference name and username. |
| Connection snapshot | The last Check Connection result saved on the project. |
| Discovery | A read-only inspection used by Kubernetes and Kerberos before setup. |
| Setup | The action that changes machines: provisioning a cluster, promoting a DC, or installing software. |
| AI repair | Evidence-based diagnosis with a safety gate; safe fixes run automatically, risky fixes require approval. |
| Activity log | Live command output shown in the project page during setup, discovery, and installs. |

![Full-width workspace](/docs/reference/workspace.png)

---

## 4. Quick start

### Step 1 — Add a Vault credential

Open **Vault**, select **Add credential**, and enter a reference name such as `prod-ssh-key`.

- **Linux password**: username `ubuntu`, password.
- **SSH key**: username, PEM private key, optional key passphrase.
- **Windows password**: username `svc-deploy`, password, and optional domain `CORP`.

![Vault credential list](/docs/reference/vault.png)

![Add credential dialog](/docs/reference/vault-add-credential.png)

### Step 2 — Create a project

Select **New project**, choose the type, and enter realistic values. The **AI Model** dropdown is present on every project form; `KubeForge AI` is the shipped model.

![Kubernetes project information](/docs/reference/new-project.png)

### Step 3 — Add hosts with roles

Add name, IP, credential, OS, port, and role. You can paste hosts one per line:

```text
k8s-worker-01, 10.0.0.11
k8s-worker-02, 10.0.0.12
10.0.0.13
```

![Kubernetes hosts and roles](/docs/reference/kubernetes-hosts.png)

### Step 4 — Check Connection

Run **Check Connection** from the project page. For Software and Kerberos, the project action checks ticked hosts, or all hosts if none are ticked. A Software or Kerberos host row’s three-dot menu can check one host. Kubernetes uses its step button.

![Check Connection step in a project](/docs/reference/project-kubernetes.png)

### Step 5 — Discover or install

- Kubernetes and Kerberos: run **Discover** first.
- Software: tick hosts, choose a product, and select **Install on N host(s)**. An install batch must contain one operating system.

### Step 6 — Run setup

- **Start Kubernetes Setup**, **Start Kerberos Setup**, or the software installer.
- Kubernetes shows an inline Activity Log. Software shows connection and install output panels. Kerberos shows step status in the project workflow.
- Approve risky fixes when prompted.

### Step 7 — Verify the result

Check the host rows, the output panel, and the host drawer for ports, accounts, and AI repair details.

### Step 8 — Uninstall or download the guide

Open a completed install card in the host drawer to **Uninstall**. Use **Help & docs → Guide** to save this Markdown version.

---

## 5. Workspace tour

The workspace uses the full browser width. The sidebar contains **Overview**, **New project**, and **Vault**. The top bar contains **Help & docs**, **New project**, and the account menu.

| Area | What it does |
| --- | --- |
| Overview | Shows project counts, onboarding progress, type filters, search and quick launch cards. |
| New project | Opens the project type chooser. `?type=` preselects a valid type. |
| Vault | Adds, edits, and deletes credentials. |
| Project card | Opens a project workspace with its step flow. |
| Help & docs | Opens this full-screen guide in a new browser tab. |
| Account menu | Shows your name/email, Documentation and Sign out. |

Opening a project page reads saved state. It does **not** open SSH or WinRM sessions. `/docs` is a full-page route with no workspace sidebar; reload it if a stale in-shell view appears.

---

## 6. Vault credentials

### Credential types

| Type | Use | Required fields | Notes |
| --- | --- | --- | --- |
| Linux password | SSH hosts | Reference, username, password | Common for lab VMs. |
| SSH key | Linux hosts | Reference, username, private key | PEM key content is encrypted at rest; passphrase is optional. |
| Windows password | WinRM hosts | Reference, username, password | Put a domain account’s domain in the separate domain field. |

### Editing and rotating

- Reference names such as `prod-ssh-key` are what you select on hosts and in projects.
- Leave the secret blank while editing to keep the current secret.
- Changing the authentication type requires a new secret.
- An SSH-key passphrase can be removed with **Remove the saved passphrase**.
- Deleting a credential does not rewrite hosts. Re-point those hosts before their next connection.
- Listing returns only references and usernames; no secret is returned to the browser.

> For Windows domain accounts, store the plain username in the username field and `CORP` in the domain field. KubeForge builds `DOMAIN\user` for WinRM.

---

## 7. Hosts and roles

### Role matrix

| Project type | Allowed roles | OS rule | Transport |
| --- | --- | --- | --- |
| Kubernetes | `Control Plane`, `Worker` | Linux nodes | SSH |
| Kerberos | `DC`, `Worker` | DC must be Windows; workers must be Linux | WinRM for DC, SSH for workers |
| Software | `Host` | Linux or Windows may be mixed | SSH or WinRM |

### Host fields

| Field | Example | Purpose |
| --- | --- | --- |
| Name | `k8s-worker-01` | Identifies the host inside the project. |
| IP address | `10.0.0.11` | Connection target. |
| Credential | `prod-ssh-key` | Selects a Vault credential; the secret is never stored on the project. |
| Role | `Worker` | Controls which workflow can use the host. |
| OS | Linux / Windows | Chooses SSH or WinRM and the matching scripts. |
| Port | `22` / `5986` | Transport port override. Windows WinRM HTTPS is recommended. |

### Host row actions

The three-dot menu on a host row provides:

- **Software and Kerberos**: Check connection for that single host.
- **Update host** to change name, IP, credential, role, OS, or port.
- **Delete host** to remove it from the project. Nothing is uninstalled on the machine.

Kubernetes nodes offer Update host and Delete host; use the project’s Check Connection step for the cluster. Selecting role `DC` forces Windows/WinRM port `5986`; `Worker` forces Linux/SSH port `22`. Renaming a host keeps its saved records by re-keying project caches.

---

## 8. Check Connection

Check Connection is the only manual action whose purpose is to show current reachability and install data.

What happens:

1. KubeForge opens a real session to the selected hosts — SSH for Linux, WinRM for Windows.
2. It authenticates with the Vault credential referenced by each host.
3. It saves a result per host on the project: `Connected` or `Failed` (with reason), auth type, timestamp.
4. For non-Kubernetes projects, it also snapshots saved install records into the host status.
5. The result appears in the host table and project output panel. Opening the project later reads this snapshot.

Selection rules:

- Kubernetes: use the **Check Connection** step button.
- Software and Kerberos: use the page action for ticked hosts; if none are ticked, all hosts are checked.
- Software and Kerberos: use a host row’s three-dot menu to check one host.
- Unknown host names are ignored. A host without a Vault credential fails with guidance to add one on the Vault page.

![Check Connection step in a project](/docs/reference/project-kubernetes.png)

---

## 9. Kubernetes projects

### Create the project

| Setting | Example | Why it matters |
| --- | --- | --- |
| Kubernetes version | `v1.34.1` | Target version for cluster packages. |
| Provisioning method | `RKE2` | RKE2, kubeadm, or Kubespray. |
| CNI | `Calico` | Calico, Cilium, Flannel, or Weave. |
| Pod CIDR | `10.244.0.0/16` | Pod address range. |
| Service CIDR | `10.96.0.0/12` | Service address range. |
| AI Model | `KubeForge AI` | Diagnosis engine used during repair. |

Pod CIDR and Service CIDR must be different. At least one host must have the `Control Plane` role. KubeForge never configures firewalls.

![Kubernetes host table](/docs/reference/kubernetes-hosts.png)

### Workflow

1. **Assign roles** — one or more `Control Plane` hosts; the rest `Worker`.
2. **Check Connection** — save the project-scoped reachability snapshot.
3. **Discover** — read OS, kernel, architecture, CPU, RAM, swap, disk, modules, sysctls, container runtime, DNS, Kubernetes leftovers and NTP. Setup stays disabled until discovery succeeds.
4. **Start Kubernetes Setup** — provision the cluster and stream command output into the project page.
5. **Repair and verify** — safe fixes run automatically; risky fixes wait for **Approve & Continue Setup**.
6. **Roll back** when available — uninstalls the provisioned cluster and reverses remediations that recorded an inverse command.

Hosts that never reached `Connected` in discovery are excluded from setup; at least one usable Control Plane is required. Discovery checks include: swap disabled, `br_netfilter` and `overlay` loaded, bridge iptables and IP forwarding enabled, working DNS, no Kubernetes leftovers, NTP sync, minimum 2 vCPU for Control Plane and 1 otherwise, and at least 2 GB RAM.

Final validation checks control plane reachability, node readiness, CoreDNS, pod health in all namespaces and service networking.

Provisioning notes: RKE2 maps Calico/Cilium directly and Flannel/Weave to canal; kubeadm supports all four CNIs; Kubespray maps Weave to Calico and needs `KUBESPRAY_PATH` plus `ansible-playbook` on the backend.

![Kubernetes project](/docs/reference/project-kubernetes.png)

> Kubernetes projects do not show software install lists. A host shared with a Software project keeps its install records in that Software project only.

---

## 10. Kerberos projects

A Kerberos project prepares an Active Directory–style domain controller and gets Linux machines ready as workers. The shipped worker script performs prechecks and reports readiness before the backend continues; it does not perform the domain join itself.

### Creation-time fields

| Field | Example | Notes |
| --- | --- | --- |
| Domain FQDN | `corp.example.com` | Full DNS name of the new domain. |
| NetBIOS name | `CORP` | Short name, at most 15 characters. |
| DSRM password | — | Encrypted with the project id; only `dsrmSaved` is exposed in project JSON. |
| Backend URL | `http://10.0.0.5:5000` | Address the DC and workers use to fetch configuration. |

![Kerberos setup fields](/docs/reference/kerberos-setup.png)

These fields are captured at creation and reused by Start Kerberos Setup. The visible Edit project dialog changes only name, description and AI assistant.

### Workflow

1. Add exactly one Windows host with role `DC`. It uses WinRM on port `5986`.
2. Add at least one Linux host with role `Worker`. They use SSH and need sudo.
3. Run **Check Connection**. KubeForge verifies WinRM and SSH separately.
4. Run **Discover**. This is OS-aware: PowerShell on the DC, shell commands on workers. Setup stays disabled until all DC and Worker hosts are connected and inspected.
5. Select **Start Kerberos Setup**. KubeForge reuses the saved domain details, uploads worker scripts, runs the DC script as a SYSTEM scheduled task and promotes the forest.
6. If the DC reboots during promotion, the project shows **Awaiting Reboot**. Bring the DC back and run **Start Kerberos Setup** again.
7. The DC distributes encrypted config and calls `worker-ready`. The backend runs each worker script through the AI repair loop and polls readiness for up to five minutes.
8. Worker scripts check disk, tools and paths, then report `READY_FOR_BACKEND_EXECUTION`.

![Kerberos project](/docs/reference/project-kerberos.png)

> Kerberos projects reserve the software catalog for the Kerberos worker flow. Use a Software project for Tomcat, PostgreSQL, NGINX and other general installers.

---

## 11. Software projects

A Software project groups hosts that receive one or more installers. Hosts use the plain `Host` role; Linux and Windows machines can be mixed in the project, but one install batch must contain a single OS.

![Software project form](/docs/reference/software-project-form.png)

### Workflow

1. Create the project and add hosts with names such as `web-01` and IPs such as `10.0.2.11`.
2. Run **Check Connection**. Linux sudo or Windows local admin rights are needed to read install state.
3. Tick the target hosts, open the **Software** step, and choose a product. Use **All Linux** or **All Windows** when both OS types exist.
4. Complete the form. Values are validated before any host is changed. Install batch forms support text, password, number, select, textarea, boolean, conditional fields and repeatable instances.
5. Select **Install on N host(s)**. KubeForge validates, encrypts secrets, prepares each host, runs the installer and streams progress.
6. Open the host drawer’s **Overview** or **Terminal** tab to see ports, accounts and the KubeForge AI solution when a repair was needed.

![Software project](/docs/reference/project-software.png)

### Catalog availability

| Software | Platforms and notes |
| --- | --- |
| Apache Tomcat | Linux and Windows; one systemd service per instance. |
| WildFly | Linux; standalone with port offsets per instance. |
| PostgreSQL | Linux and Windows; versions 14–18. |
| MySQL | Linux only; rejects MariaDB conflicts. |
| Docker Engine | Linux; uses the official get.docker.com installer. |
| NGINX website | Linux and Windows; sites include a `/health` route. |
| Harbor registry | Linux; needs 2 CPU, 4 GB RAM and 40 GB free disk. |
| IIS web server | Windows only. |
| Kerberos worker | Special entry shown only in Kerberos projects. |

Config secrets are encrypted on the host with PBKDF2-backed OpenSSL encryption; the passphrase is derived from the master key, host and software and is never stored. Windows runs a one-shot SYSTEM scheduled task and removes its bootstrap payload immediately.

---

## 12. Uninstall installed software

Every completed install can be removed when KubeForge has a matching uninstaller for that software and OS. Uninstall runs the recorded script over SSH or WinRM and changes the install state to `uninstalled`.

### How to uninstall

1. Open the **Software** project that performed the install.
2. Click the host row to open the host drawer.
3. On **Overview**, find the install card for the software. Use **Terminal** to watch output.
4. Expand **Details** if you need the stored root path, script audit, history or configuration.
5. Select **Uninstall** and confirm. The action appears only for a completed install with a matching uninstaller.
6. Watch the Terminal LogViewer. When the run finishes, the card shows `uninstalled` and its port pills no longer report a listening service.
7. Verify the service or process on the machine if your change window requires independent confirmation.

### Available removal actions

| Action | When available | What it does |
| --- | --- | --- |
| **Uninstall** | Completed install with a matching uninstaller for that OS. | Runs the recorded uninstaller and marks that install uninstalled. |
| **Uninstall and delete data** | Inside Details on an eligible install card. | Runs the uninstaller and removes the software’s stored data directory. This is irreversible. |
| **Remove host from project** | Any host row menu. | Removes the KubeForge record only. Nothing is uninstalled on the machine. |
| **Delete project** | Project actions menu. | Deletes saved KubeForge results only. Nothing is uninstalled on any host. |

> Uninstall is deliberately restricted. If an install is still running, awaiting approval, prepared or failed, or if no uninstaller exists for that OS, the action is hidden. KubeForge does not guess how to remove software.

If **Uninstall** is missing, check that the install is completed, the exact software has an uninstaller for that OS, the record is not marked non-uninstallable, and you are in the Software project that owns the record. Kerberos worker installs are reserved for the Kerberos flow.

---

## 13. AI repair and approvals

The diagnosis engine is **KubeForge AI**. It is a local retrieval engine over a bundled knowledge base, not a chatbot and not an agent installed on your hosts. The project form and API normalise the choice to this single name.

### The repair loop

1. A setup, discovery, or install step fails a verification check.
2. KubeForge collects fresh evidence over SSH or WinRM: command output, service state, packages, ports, permissions, and logs.
3. The evidence is matched against the local knowledge base. A match returns a remediation plan; no match returns `manual_review`.
4. The safety engine classifies the fix. Low-risk fixes are `SAFE`; medium/high-risk actions such as deleting data, wiping etcd, rebooting a host, DNS failures or insufficient resources require approval or manual action.
5. Safe fixes run automatically with the Vault credential. Risky fixes wait for **Approve & Continue Setup** or **Approve fix**.
6. Verification runs again. If it passes, the workflow continues; if not, a manual-action message is shown.

### When a fix runs automatically

An auto-fix must have an executable command, a known matched pattern, confidence of at least 0.62, low risk, and no delete, wipe or reboot action. The project option **Fully automatic — apply higher-risk fixes too, without asking** is off by default.

### What AI cannot do

- It cannot invent credentials or reach hosts you did not add.
- It cannot bypass the approval gate.
- It cannot silently change machines outside the current project.
- It does not browse the internet or install a permanent agent.

Kubernetes shows live command output in an inline Activity Log. Software uses connection and install output panels. There is no separate Activity tab or audit terminal. Rollback uses an internal execution record where an inverse command exists.

---

## 14. Status meanings

| Status | Meaning | Next action |
| --- | --- | --- |
| Draft | Project exists, but no successful workflow state is saved. | Run Check Connection. |
| Connected | At least one connection result is saved. | Run Discover or install. |
| Discovered | Kubernetes/Kerberos inspection completed. | Start the relevant setup. |
| Setting Up / Running | A workflow is running. | Watch the project output. |
| Awaiting Approval | A risky fix is waiting for review. | Approve after reading the plan. |
| Awaiting Reboot | Kerberos DC promotion requires a reboot. | Wait for the DC, then rerun Start Kerberos Setup. |
| Ready | The workflow completed and verified. | Review hosts and install records. |
| Failed | A step failed. | Read the log, fix the cause, rerun the step. |

Install states: `completed` and `uninstalled` are green; `running` and `uninstalling` are blue; `awaiting_approval` is amber; `prepared` is grey; `failed` is red.

Setup buttons are gated: Discover is disabled until the required hosts are `Connected`; Start Setup is disabled until discovery has succeeded.

---

## 15. Menus and everyday operations

### Project actions menu

- **Edit project** — change name, description or AI assistant.
- **Delete project** — remove this project and its saved results.

Check Connection is a page step button, not a project menu item. Its scope depends on the project type and host selection.

### Host three-dot menu

- **Software and Kerberos**: Check connection for one host.
- **Update host** — change name, IP, credential, role, OS or port.
- **Delete host** — remove it from this project. Nothing is uninstalled.

### Common operations

| Task | How |
| --- | --- |
| Rotate a credential | Add/edit the Vault credential, leave the secret blank to keep it, or enter a new secret to rotate. Then re-check affected hosts. |
| Fix one unreachable host | In Software or Kerberos, open its row menu and choose Check connection. Read the reason in the host table or connection panel. |
| Resume setup after approval | Review the proposed fix and select Approve & Continue Setup or Approve fix. |
| Resume Kerberos after reboot | Wait for the DC to return, then select Start Kerberos Setup again. |
| Inspect install details | Open the host drawer and use Overview or Terminal. |
| Uninstall software | Open a completed install card and select Uninstall, or Uninstall and delete data in Details. |
| Remove a host | Use the host row menu → Delete host. Nothing is uninstalled. |
| Delete a project | Use the project actions menu → Delete project. Nothing is uninstalled. |

---

## 16. Common recipes

### Recipe A — First Kubernetes cluster

1. Add an `ubuntu` SSH credential in Vault.
2. Create a Kubernetes project with RKE2 and Calico.
3. Add one `Control Plane` and two `Worker` hosts.
4. Check Connection, then Discover.
5. Start Kubernetes Setup and approve only after reviewing risky fixes.
6. Confirm the project shows `Ready`.

### Recipe B — First Kerberos domain

1. Add a Windows WinRM credential with the domain field set.
2. Add a Linux SSH credential for workers.
3. Create a Kerberos project with FQDN, NetBIOS name, DSRM password and backend URL.
4. Add one Windows `DC` and at least one Linux `Worker`.
5. Check Connection → Discover → Start Kerberos Setup.
6. If the DC reboots, rerun Start Kerberos Setup after it returns.

### Recipe C — Install Tomcat on two hosts

1. Create a Software project and add two Linux hosts.
2. Check Connection and confirm both show `Connected`.
3. Tick both hosts, open Software, choose Tomcat.
4. Enter version `10.1.34`, Java `17`, port `8081`.
5. Select **Install on 2 host(s)** and watch the streamed output.
6. Open each host drawer to confirm ports and accounts.

### Recipe D — Uninstall a completed install

1. Open the Software project that installed the software.
2. Click the host and open the install card’s Details if you need to confirm the stored path.
3. Select **Uninstall** and confirm. Choose **Uninstall and delete data** only if you also want the data directory removed.
4. Watch the Terminal output and confirm the card shows `uninstalled`.

### Recipe E — Move a host to a new credential

1. Add the new credential in Vault.
2. Edit the host and select the new reference.
3. Check that one host from its row menu.
4. Run the workflow again if the previous result was `Failed`.

---

## 17. Security and data separation

- Vault credentials are encrypted at rest with AES-256-GCM and decrypted in memory only for the connection that needs them.
- Secrets are not returned to the browser after saving.
- DSRM passwords are encrypted with the project id; project JSON only exposes `dsrmSaved`.
- Install account passwords can be revealed only by the explicit **Reveal passwords** action in the host drawer.
- Connection results are stored per project, never globally.
- A host can belong to several projects; each project keeps its own snapshot and install visibility.
- Project lookups are owner-scoped; another user’s project returns `404 Project not found`.
- Software visibility is filtered by project type: Kerberos and Kubernetes projects never show general software install lists.
- Opening a page does not contact hosts. Only explicit actions do.

### What KubeForge never does

- It never configures firewalls.
- It never installs a permanent AI agent on a host.
- It never guesses how to uninstall software.
- It never uninstalls software when you delete a host or project.
- It does not automatically contact hosts when you open a page.

### What is saved and for how long

Connection snapshots, discovery state, install records and an internal execution log are saved in the project so results survive page reloads. Install scripts also keep history and audit files on the host. In the UI, connection logs keep the last 300 entries, install runs keep the last 600 lines, and Kubernetes activity lines are shortened to 400 characters for display.

---

## 18. Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Host unreachable | Wrong IP, port, firewall, or credential. | Verify the IP/port, check the Vault credential, then re-check the host. |
| Connected but install data unavailable | SSH sudo or WinRM admin rights missing. | Grant elevated read rights, then re-run Check Connection. |
| Discover disabled | Not all hosts are `Connected`. | Check failed hosts first. |
| Start Setup disabled | Discovery missing or failed. | Run Discover and resolve failed host results. |
| Kubernetes setup pauses | Risky fix detected. | Read the plan, then select Approve & Continue Setup. |
| Software install pauses | Risky fix detected during install. | Open the host drawer and select Approve fix. |
| Kerberos DC shows Awaiting Reboot | Promotion rebooted the DC. | Wait for the host, then run Start Kerberos Setup again. |
| Kerberos worker never ready | Backend URL unreachable, worker lacks sudo, or five-minute poll expired. | Check URL reachability and sudo access, then rerun setup. |
| Port conflict | Another process uses the chosen port. | Choose another port in the software form. |
| Catalog hidden | Mixed Linux and Windows selection. | Use All Linux or All Windows, then install each group separately. |
| Uninstall missing | Install not completed, or no matching uninstaller for that OS. | Confirm the install state and project type; remove the KubeForge record only if you do not need machine cleanup. |
| Credential list empty | No Vault credential created yet. | Add one in Vault, then return to the project form. |
| Docs opened inside app shell | Stale route or reload issue. | Reload `/docs`; it is a full-page route with no workspace sidebar. |

### Before asking for help

Collect these details so the problem can be traced quickly:

- Project type and project name.
- Host name, IP, OS and role.
- The status shown on the project and the host.
- The time of the failed action and the relevant output lines.
- The Vault credential reference, but never the secret itself.
- Whether Check Connection and Discover succeeded before the failure.

---

## 19. Screenshot index

| File | Shows |
| --- | --- |
| `workspace.png` | Full-width workspace with projects and quick launch |
| `project-types.png` | Initial project type chooser |
| `choose-project-type.png` | Project type chooser after Vault setup |
| `vault.png` | Vault credential list |
| `vault-add-credential.png` | Add credential dialog |
| `new-project.png` | Kubernetes project form with AI Model dropdown |
| `kubernetes-hosts.png` | Host table with roles, OS, credential, and port |
| `kerberos-setup.png` | Kerberos domain/setup fields |
| `software-project-form.png` | Software project host form |
| `project-kubernetes.png` | Kubernetes workflow with Check Connection, Discover, Setup |
| `project-kerberos.png` | Kerberos workflow with DC and Worker roles |
| `project-software.png` | Software project with host selection and Install panel |

![Full-width workspace](/docs/reference/workspace.png)

![Kubernetes project](/docs/reference/project-kubernetes.png)

![Kerberos project](/docs/reference/project-kerberos.png)

![Software project](/docs/reference/project-software.png)

---

## 20. FAQ

**Does opening a project contact my hosts?**  
No. Opening reads saved state. Check Connection and an explicit Reveal passwords action contact a host for display data; setup, discovery and installs contact hosts because you asked them to run.

**Can two projects use the same host?**  
Yes. Each project keeps its own connection snapshot, discovery state and install visibility.

**Which AI heals the VM?**  
KubeForge AI. It matches fresh host evidence to a local knowledge base and applies safe low-risk fixes or asks for approval on risky ones.

**Does KubeForge install an AI agent on my VM?**  
No. Repairs are SSH or WinRM commands run during a workflow. The diagnosis engine does not browse the internet.

**Where are secrets stored?**  
Vault credentials are encrypted at rest with AES-256-GCM and decrypted in memory only for the connection that needs them. DSRM passwords are encrypted with the project id.

**Can I change Kerberos domain fields after creation?**  
No. They are captured at creation and reused by Start Kerberos Setup. Edit project changes only name, description and AI assistant.

**Can I mix Linux and Windows in one install?**  
You can keep both in a Software project, but an install batch must contain one OS. Mixed selections show a warning and hide the catalog.

**Does deleting a host or project uninstall software?**  
No. Use the Uninstall action on a completed install card in the host drawer. Deleting records only removes them from KubeForge.

**Is there an activity log?**  
There is no separate Activity tab. Kubernetes has an inline Activity Log; Software shows connection and install output panels; Kerberos shows step status.

**Why is Documentation not in the sidebar?**  
It is opened from Help & docs in the top bar or Documentation in the account menu, so the sidebar stays focused on projects and Vault.

**Can I download this guide?**  
Yes. Use the Guide button in the docs header, or Print to use the browser’s PDF option.

**Any keyboard shortcuts?**  
Press `/` or `Ctrl/⌘ + K` to focus docs search, use the left/right arrow keys in the screenshot tour, and use `Esc` to leave the search box.

---

## 21. Glossary

| Term | Short definition |
| --- | --- |
| DC | Domain Controller; the Windows host that runs the Kerberos domain setup. |
| Worker | A Linux host prepared by the Kerberos or Kubernetes workflow. |
| Control Plane | A Kubernetes node that runs cluster control components. |
| CNI | Container Network Interface plugin, for example Calico. |
| CIDR | An IP address range used for pods or services. |
| DSRM | Directory Services Restore Mode password used during domain controller setup. |
| NetBIOS name | Short domain name, for example `CORP`. |
| Snapshot | Saved result of a Check Connection run. |
| Approval gate | Safety step that pauses medium/high-risk fixes until a human confirms. |
| Rollback | Removal of a provisioned cluster plus reversal of recorded fixes where an inverse command exists. |
| Uninstall | Running the matching recorded uninstaller for a completed install. |
