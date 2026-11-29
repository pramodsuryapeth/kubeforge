---
layout: default
title: KubeForge Documentation
---

# KubeForge Documentation

KubeForge is a self-hosted workspace for provisioning Kubernetes clusters, setting up Kerberos domains, and installing software on Linux and Windows hosts. It connects from the backend over SSH or WinRM, verifies the result, and repairs failures with a local AI engine.

> **Start here:** choose the project type that matches your goal. The rest of this page explains what each type supports, how the workspace is organized, and how to get started.
>
> For a chapter-by-chapter manual with screenshots, open the [detailed user guide](USER_GUIDE.html).

![KubeForge workspace](reference/workspace.png)

---

## Supported project types

| Project | Purpose | Host roles | Host OS | Main actions |
| --- | --- | --- | --- | --- |
| **Kubernetes** | Build and verify a cluster | Control Plane, Worker | Linux | Check Connection → Discover → Start Setup → Verify |
| **Kerberos** | Promote a domain controller and prepare workers | DC, Worker | Windows DC + Linux workers | Check Connection → Discover → Start Setup → Verify |
| **Software** | Install, inspect and uninstall products | Host | Linux or Windows | Check Connection → Install → Verify / Uninstall |

![Project type chooser](reference/project-types.png)

### Kubernetes projects

- **Provisioning methods:** RKE2, kubeadm, Kubespray
- **Network plugins:** Calico, Cilium, Flannel, Weave, Canal
- **Configuration:** Kubernetes version, method, CNI, Pod CIDR, Service CIDR
- **Validation:** nodes, DNS, pod health, service networking and plugin-specific checks
- **Additional actions:** rollback of a provisioned cluster and recorded remediations

### Kerberos projects

- One Windows Domain Controller and at least one Linux Worker
- Creation-time settings: domain FQDN, NetBIOS name, DSRM password and a backend URL reachable from the DC
- The DC publishes configuration to workers; the backend then runs and verifies each worker setup

### Software projects

Hosts are plain `Host` roles. Linux and Windows machines can be kept in one project, but an install batch contains a single operating system.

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

![Software project form](reference/software-project-form.png)

---

## Core concepts

| Concept | Meaning |
| --- | --- |
| **Workspace** | Your private area containing projects and Vault credentials. |
| **Project** | One workflow: Kubernetes, Kerberos or Software. |
| **Host** | A machine with a name, address, operating system, role and credential reference. |
| **Vault credential** | An encrypted SSH or WinRM login. Only its reference and username are shown. |
| **Connection snapshot** | The saved result of a Check Connection run. |
| **Discovery** | Read-only inspection required before Kubernetes or Kerberos setup. |
| **Setup / install** | The explicit action that changes machines. |
| **Repair** | Evidence-based diagnosis with a safety gate and a visible result. |
| **Approval** | A pause that shows the exact command before a high-risk change. |

---

## How the workspace works

1. Add a credential in **Vault**.
2. Create a project and add hosts with roles.
3. Run **Check Connection** to save a live snapshot.
4. For Kubernetes or Kerberos, run **Discover**.
5. Start **Setup** or **Install**; output streams into the project page.
6. Review host rows and the host drawer; use **Verify**, **Rollback** or **Uninstall** where available.

Opening a project only reads saved state. Live host access happens during Check Connection, explicit reveal actions, and workflows you start.

![Kubernetes project](reference/project-kubernetes.png)

---

## Architecture

```text
 browser  ──/api──>  backend (:5000)  ──SSH / WinRM──>  your hosts
                          │
                          └──/diagnose──>  ai-service (:8000)
                                            └── optional local Ollama model
```

- **frontend/** — React dashboard, project pages, credential vault, host drawer and in-app docs
- **backend/** — Express APIs, transport engines, install orchestration, repair harness and MongoDB persistence
- **ai-service/** — FastAPI retrieval engine, verified cases and optional local planner

The browser never runs shell commands. The backend executes every action with the credential selected for that host.

---

## Safety model

| Situation | behaviour |
| --- | --- |
| Known low/medium-risk fix | Applied automatically with the command shown first |
| High-risk or destructive fix | Paused for explicit approval with the exact command displayed |
| Manual-review diagnosis | Resolved by fixed backend playbooks; destructive ones need one approval |
| External change required | Confirmed in the UI, then re-verified by the backend |
| Port already in use | Presented as a user decision; never resolved automatically |

Only verified successes are recorded as learning outcomes. The user can always review the diagnosis, commands and result in the install details.

---

## Security and data separation

- Vault secrets are encrypted at rest and decrypted only in memory for the connection that needs them.
- Project data, snapshots and install visibility are scoped to the owning account and project.
- Learning data contains signatures, bounded context and commands — not stdout or credentials.
- KubeForge does not install an agent, change firewall rules, uninstall software when records are deleted, or let the AI modify its own source code.

---

## Getting started

See the [README](https://github.com/pramodsuryapeth/kubeforge#readme) for prerequisites, Docker Compose and local development commands.

**Quick Compose start:**

```bash
cp .env.example .env
openssl rand -hex 32    # put the value in CREDENTIAL_ENCRYPTION_KEY
docker compose up -d --build
# http://localhost:8080
```

For Kerberos, also set `PUBLIC_BASE_URL` to an HTTPS address that the Windows DC can reach.

---

## More information

- [Detailed user guide](USER_GUIDE.html) — all workflows, status meanings, recipes, troubleshooting and FAQ
- [Source repository](https://github.com/pramodsuryapeth/kubeforge)
- In a running KubeForge instance, open `/docs` for the searchable in-app guide
