# Backend software-install process

This document describes KubeForge's **software-install pipeline** as implemented in the current `backend/` working tree. It covers the request flow, every file in `backend/src/install/`, the target-VM scripts, generated runner files, encrypted state, logs, pre-flight checks, uninstall, Kerberos, and the way KubeForge AI investigates and repairs failures.

No model selection or provider details are required. The references below are to real source files, functions, routes and on-host paths.

---

## 1. Scope and main concepts

### What this pipeline does

For a **Software** project, KubeForge installs one catalog item at a time on one Linux or Windows VM. It:

1. renders and validates a form from `backend/src/install/catalog.ts`;
2. builds a non-secret vendor configuration plus runtime secrets;
3. uploads a vendor installer script, generated runner, encrypted configuration and optional extra files to the target VM;
4. runs **read-only pre-flight checks** on the VM;
5. runs the vendor script and streams output back;
6. classifies a failure, collects read-only evidence, asks KubeForge AI for a diagnosis, applies a safe or approved remedy, and retries, with a bounded number of attempts;
7. records metadata, history, logs, audit data and an AI `solution.json` on the VM;
8. saves a lightweight `hostStatus` snapshot in KubeForge's database for the UI;
9. can run a matching uninstaller, then remove KubeForge state created for that software.

Kubernetes provisioning, Kerberos cluster orchestration around the DC/workers, and KubeForge's own three local services are separate from this software-install path. The Kerberos **worker** and **domain-controller** scripts used by `backend/src/install/kerberos.ts` are documented separately below.

### Important names

- **VM** – a Linux or Windows host in `project.vms`. `findVm(project, vmName)` finds it.
- **Software id** – e.g. `tomcat`, `wildfly`, `postgresql`, `nginx`, `docker`. `catalog.resolve(id, os)` validates that it exists for the OS.
- **Catalog entry** – `CATALOG[id]`, including `label`, `description`, `script`, `fields`, `validate`, `build`, optional Windows overrides, `configArg`, `winArgs`, `special`, `windowsOnly`, `noPreflight`, `noDecrypt`, `uninstall`, etc.
- **`values`** – sanitized form values produced by `catalog.normalize`.
- **`built`** – output of `entry.build(values)`. It can contain `config`, `secrets`, `env`, `ports`, `accounts`, `files`, `args`, `winArgs`, `version`, `instances`, and web-verification hints.
- **Root** – `/opt/kubeforge/<id>` on Linux; `C:\ProgramData\KubeForge\<id>` on Windows. `store.rootOf(id)` and `drivers.windows` construct it. `KF_WIN_BASE` can change the Windows base in tests/deployments; `KF_SCRIPT_DIR` can replace the backend's script directory.
- **Passphrase** – `passFor(vm, id) = derivePassphrase("${vm.ip}:${id}")`. It is derived locally from `CREDENTIAL_ENCRYPTION_KEY`; it is sent to the target only as `KFKEY`/runner payload for decryption and is not printed in the shown command.
- **`emit`** – event callback used by `installer.prepare`, `installer.run`, `installer.uninstall`, and Kerberos. HTTP routes forward events over SSE.
- **`investigation`, `diagnosis`, `evidence`, `prepared`** – outputs of `failureInvestigator`, KubeForge AI, read-only probe collection, and `repairHarness.prepareFix`.

---

## 2. Supported software and shipped scripts

### Catalog – `backend/src/install/catalog.ts`

`CATALOG` currently contains Linux entries for:

- `tomcat` – Apache Tomcat, `TomcatInstallation.sh`, `TomcatUninstall.sh`
- `wildfly` – WildFly, `WildFlyInstallation.sh`, `WildFlyUninstall.sh`
- `postgresql` – PostgreSQL, `PostgreSQLInstallation.sh`, `PostgreSQLUninstall.sh`
- `mysql` – MySQL, `MySQLInstallation.sh`, `MySQLUninstall.sh`
- `docker` – Docker, `DockerInstallation.sh`, `DockerUninstall.sh`
- `nginx` – NGINX, `NginxInstallation.sh`, `NginxUninstall.sh`
- `harbor` – Harbor, `HarborInstallation.sh`, `HarborUninstall.sh`
- `kerberos` – Kerberos worker precheck/package-space check, `KerberosWorker.sh`, `KerberosWorkerUninstall.sh`

Windows `CATALOG[id].windows` / Windows-only entries currently expose:

- `tomcat` – `TomcatInstallation.ps1`, `TomcatUninstall.ps1`
- `postgresql` – `PostgreSQLInstallation.ps1`, `PostgreSQLUninstall.ps1`
- `docker` – `DockerInstallation.ps1`, `DockerUninstall.ps1`
- `nginx` – `NginxInstallation.ps1`, `NginxUninstall.ps1`
- `iis` – `IISInstallation.ps1`, `IISUninstall.ps1`
- `kerberos` uninstall mapping `KerberosWorkerUninstall.ps1`, where supplied; Kerberos setup itself uses Linux workers
- hidden `kerberos-dc`, resolved only for Kerberos, script `KerberosDC.ps1`, uninstall `KerberosDCUninstall.ps1`

Windows **MySQL** scripts exist in `backend/scripts/windows/`, but `CATALOG.mysql.windows` is not currently enabled. MySQL on Windows is not supported by the catalog. WildFly and Harbor are not supported on Windows.

### Catalog APIs

- `get(id)`, `resolve(id, os)`, `normalize(id, raw, os)`
- `publicCatalog()` – safe browser form metadata; functions are not sent to the browser.
- `visibleIds(projectType)` – `software`, `kerberos`, and `kubernetes` project filtering. `kerberos-dc` is not a normal catalog card.
- `portFields(id, os, values)` – explicit, validated port fields for port retries/pre-flight. It handles scalar ports and instance paths such as `instances[0].port`.
- `applyPortValues(id, os, values, ports)` – changes **only requested port fields**, validates ranges, requires at least one actual change, then re-normalizes. Passwords and unrelated fields are not re-sent by the browser.
- `canUninstall(id, os)`, `uninstallScript(id, os)`
- `webLinks(software, meta)`, `root`, `MB`
- `applyDefaultPlaceholders`

### Catalog `build()` contract

For each item, `build(values)` converts form values into what its real script expects.

```text
config   non-secret JSON consumed by the vendor script
secrets  { ENV_NAME: value }; vendor JSON normally names the env var (e.g. password_env), never its value
env      extra non-secret environment variables
ports    ports shown in the UI and checked in pre-flight
accounts generated accounts shown in the UI; secretEnv names where the password came from / can be revealed
files    extra absolute-path uploads { path, content, mode }
args     extra positional arguments for Linux scripts
winArgs  PowerShell arguments on Windows; '@cfg' becomes decrypted config; '@env:NAME' becomes $env:NAME
```

Scripts are read from `driver.scriptDir()`:

- Linux: `backend/scripts/linux` (`KF_SCRIPT_DIR` override)
- Windows: `backend/scripts/windows` (`KF_SCRIPT_DIR` override)

All vendor scripts keep KubeForge-owned per-software state under `/opt/kubeforge/<id>/` or `C:\ProgramData\KubeForge\<id>\`, in addition to software-specific state they themselves create. Their real purpose and what they create/remove are implemented in each `*Installation.*` / `*Uninstall.*` script.

---

## 3. HTTP API in `backend/src/routes/install.ts`

All routes below are under `/api`, mounted by `backend/server.ts`, and require authentication plus at least **viewer** at the global `requireRole` layer. `projectAccess.findOwned` / `verifyProjectTenant` restrict project access; `softwareAllowed(project, id)` applies `catalog.visibleIds`. Write requests are checked by `readOnlySafeWrites(['operator','approver','reviewer','admin'], requireRole)` at server level; `auditMiddleware` records requests. `POST` routes are rate limited.

### Catalog and reads

```http
GET  /api/install/catalog
GET  /api/projects/:id/installations
GET  /api/projects/:id/vms/:vm/installations
GET  /api/projects/:id/vms/:vm/installations/:software
GET  /api/projects/:id/vms/:vm/installations/:software?reveal=1
GET  /api/install/catalog          -> { software, publicBaseUrl }
```

- `/install/catalog` returns `publicCatalog()` and `PUBLIC_BASE_URL`.
- Host rows are read from saved `project.hostStatus`; opening a page does not contact machines.
- Host rows always get `links` added on read by `hostStatus.withLinks`, even for older snapshots.
- Normal detail reads use `detailCache`; a legacy card with no saved detail performs one live `installer.details()` read and saves it.
- `reveal=1` returns generated secrets/account data and additionally requires **operator, approver, reviewer or admin**; viewers cannot reveal. It uses live `installer.details(..., { reveal: true })`, not just saved output.

### Prepare, sync, run, retry, manual approval

```http
POST /api/projects/:id/vms/:vm/installations/:software
POST /api/projects/:id/vms/:vm/installations/:software/sync-script
POST /api/projects/:id/vms/:vm/installations/:software/retry-port
POST /api/projects/:id/vms/:vm/installations/:software/clear-port
POST /api/projects/:id/vms/:vm/installations/:software/ack-manual
```

- **Prepare** (`POST .../installations/:software`) takes `{ values }`, calls `installer.prepare`, writes fresh `details`, updates `hostStatus`, returns `201`.
- **Sync script** (`POST .../sync-script`, `installer.syncScript`) replaces only the vendor script + generated runner on an already-prepared, not-currently-running VM. It does **not** change saved values, ports, version, configuration, state or completion status. It uses `values.json.enc`, rebuilds `built`, uploads current script + runner, records `scriptSyncedAt`, previous/current SHA-256, appends `script_synced`, updates `scriptSha256` + `scriptOutdated=false`, returns `{ script, scriptSha256, previousSha256, updated }`. No `catalog.resolve` form rebuild is required. `404` if no prepared installation/encrypted values; `409` if running or busy.
- **Run** (SSE `GET .../run`, `installer.run`) runs a prepared installation. `?restart=1` permits re-running a saved `running` state only after the user explicitly chooses Re-run; it does not run concurrently because `running` holds `${vm.ip}:${id}`. `409` if nothing can run or already busy; `404` if not prepared / encrypted values are missing.
- **Approve** (SSE `GET .../approve`, `installer.run(..., { approve: true })`) applies the backend-stored `meta.pendingFix.diagnosis`, clears `pendingFix`, runs remediation, then re-runs. No command text or diagnosis is accepted from the browser.
- **Re-run without fix** in the frontend calls normal Run; it clears `pendingFix` at the start of an attempt.
- **Retry port** (`retry-port`, `installer.retryPorts`) reads `meta.portPrompt`, applies only user-chosen port fields, calls `prepare(..., note)`, which re-uploads. The caller starts normal Run. No passwords are re-sent. `catalog.applyPortValues` reports `portsChanged`.
- **Clear port** (`clear-port`, `installer.clearPort`) requires `confirmed === true`; only takes `holders`. It uses `portPrompt.ports` when present, otherwise current port field values. It re-inspects fresh holders and intersects them with `{ port, pid }` values the user saw. It refuses PID reuse/changed holder, protected processes, no decision, already-installed, and busy. It stops only confirmed PIDs, verifies the port is no longer held, appends `fix_applied` / `port_decision` / `port_takeover_failed`, records `portDecision='takeover'`, then the caller re-runs. It never chooses a port change itself. `portHolders.commandsFor` shows what would run.
- **Acknowledge manual** (`ack-manual`, `installer.acknowledgeManual`) requires `confirmed === true`. Only an `external` `manualPrompt` can be acknowledged. It records `manual_action_confirmed`, returns state to `prepared`, clears `manualPrompt`, `manualAction`, `pendingFix`, `lastError`, sets `manualDecision`, sets `solution.outcome='awaiting_verification'`; the caller re-runs verification. It does not execute a browser-provided command. Port prompts use retry-port/clear-port, not ack-manual; `alreadyInstalled` cannot be acknowledged.

### Streaming wrapper `stream()`

```text
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no
```

`stream(projectHandler)` sends `data: ${JSON.stringify(payload)}\n\n`, a `: keep-alive` comment every 20 seconds, then exactly one final `{ type: 'done', result }`, or `{ type: 'error', message, details }`, and closes. `rememberResult(project, vm, software, result, details)` updates saved `hostStatus`; `freshDetails` performs one live read; result fields `portPrompt`, `manualPrompt`, `manualAction`, `alreadyInstalled`, `pendingFix`, `portDecision`, `state`, `lastError`, `completedAt`, `uninstallFailed` are retained/cleared according to result. `project.save()` persists it.

### Uninstall

```http
GET /api/projects/:id/vms/:vm/installations/:software/uninstall[?purgeData=1]
```

SSE `installer.uninstall(..., { purgeData })`. `purgeData=1` passes `--purge-data` on Linux or `-PurgeData` on Windows. Only a `completed` installation, or `uninstallFailed` retry, can be uninstalled. `running`, other states, already-uninstalled, or busy are rejected. `result.state` is `uninstalled` or `failed`; HTTP `rememberResult` records `uninstalled` only on success. Failure keeps `state='completed'`, `uninstallFailed=true`, `lastError`; success clears those and marks `uninstalled`. Project host card removal/hiding in the frontend checks `uninstalled`. **KubeForge `purgeData` controls application data only; package-removal options inside vendor uninstallers are separate when a script exposes them.**

### Kerberos routes

```http
POST /api/projects/:id/kerberos      start(project, input, baseUrl)
GET  /api/projects/:id/kerberos      publicSession(project)  (DSRM removed)
GET  /api/projects/:id/kerberos/run  runDc(project, emit)
GET  /api/kerberos/config?project=<projectId>  token-protected DC configuration
POST /api/kerberos/worker-ready?project=<projectId>  token-protected worker-ready callback
```

Kerberos `urls()` builds `GET /api/kerberos/config?project=<projectId>` and `POST /api/kerberos/worker-ready?project=<projectId>`. Both `kerberosPublicRouter` routes authenticate `Authorization: Bearer <tokenFor(projectId)>`; `tokenOk` uses per-project `tokenFor(project.id)` + `crypto.timingSafeEqual`. `dcAuth` finds `Project` and requires `project.kerberos`. `POST worker-ready` reads `req.body['dc info file transfer host']`, requires it, and passes it as `ip`; missing `ip` => `400`. It responds `202`. The DC receives `BackendConfigEndpoint`, `BackendReadyEndpoint`, `KF_DC_TOKEN`, `StateRoot`, and backend base URL `PUBLIC_BASE_URL`. Kerberos `start`, called with `req.body.backend_url || PUBLIC_BASE_URL || ''`, prepares Kerberos workers, sends encrypted DC package, runs `KerberosDC.ps1`, and `workerReady(project, ip)` starts matching `installer.run(worker, 'kerberos')` for workers when `worker-ready` is called.

### Current access-control caveat

The route table does **not** add an explicit `hasRole(operator+)` check to the SSE **run**, **approve**, or **uninstall** endpoints. They are `GET`, and `readOnlySafeWrites` only guards non-GET methods; global `requireRole` allows viewer. Prepare and retry/clear/ack POSTs are operator+, but this legacy SSE gap exists in current code. This document describes actual behavior; it does not claim operator-only enforcement for run/approve/uninstall. (No code change is made by this document.)

---

## 4. Installer `backend/src/install/installer.ts`

### Construction helpers

- `findVm(project, name)`
- `context(project, vmName, id)` – returns `{ vm, driver, entry }`; `driver = drivers.forVm(vm)`; `entry = catalog.resolve(id, vm.os)`.
- `passFor(vm, id)`
- `redactor(secrets)` – returns `(line) => ...`; strips ANSI escape sequences; replaces every supplied secret value of length `>=4` with `****`. It masks KubeForge-known secrets; it is not a general secret scanner for arbitrary vendor output.
- `pickErrorLine(lines)` – chooses the best recent error line; skips blank lines; recognizes `error/fail/fatal/cannot/denied/not found/unable/timed out/conflict/lock`, clips to 300 chars; falls back to last line or `Script exited without output`; skips **benign** `Backend endpoint not supplied`, `Backend callback failed`, `summary kept locally`.
- `alreadyInstalledNote(tail)` – recognizes **`KF_ALREADY_INSTALLED: <message>`** only (case-insensitive, final matching line, trimmed, max 1000). On this shortcut it appends `already_installed`, returns `failed` + `alreadyInstalled=true`, and **does not call AI**. Separately, `failureInvestigator` recognizes `KF_ALREADY_INSTALLED`, `already installed`, `already present`, and `repairHarness` maps `inst-software-already-installed` to `terminal`; no port change or process takeover is proposed. NGINX/Harbor have pre-flight owned-vs-foreign checks; many KubeForge scripts reuse a KubeForge-owned installation. A bare `already exists` is not an already-installed match.
- `backendScript(driver, entry)` – reads the backend-shipped script; returns `{ name, text, sha256 }`.
- `withScriptFreshness(driver, entry, meta)` – returns `currentScriptSha256`, `scriptOutdated`; stale when both saved and current hashes exist and differ. `scriptSha256` records what was actually uploaded, not merely prepare-time text.
- `writeManualWorkerConfig` – **Windows Docker only**. Because Docker on Windows can be run manually, writes readable, ACL-restricted `config.json`, `config/worker-config.json`, in addition to `config/worker-config.json.enc`. No secrets are written for this case.
- `mapLimit` – bounded concurrency.

### `prepare(project, vmName, id, rawValues, note?)`

1. `catalog.normalize(id, rawValues, vm.os)`.
2. `entry.build(values)`.
3. Reject `409` if currently `running`. Re-submitting resets terminal fields; existing `attempts`, `createdAt` are preserved when a record exists.
4. `driver.ensureDirs`.
5. Upload `script/<entry.script>` mode `0700`.
6. Upload `driver.runnerName` (`kf-run.sh` Linux / `kf-run.ps1` Windows) mode `0700`.
7. `driver.putAbs` for each `built.files`.
8. Upload `config/worker-config.json.enc`, `encryptCbc(JSON.stringify(built.config, null, 2), pass)`, mode `0600`.
9. Upload `config/values.json.enc`, `encryptCbc(JSON.stringify(values), pass)`, mode `0600`.
10. `writeManualWorkerConfig`.
11. Write `meta.json` (`driver.writeMeta`) with:
   - `software`, `label`, `os`, `script`, `command`, `scriptSha256`, `version`, `instances`, `ports`, `web`, `accounts`, `vm`, `state='prepared'`, `attempts`, `createdAt`, `completedAt=null`, `lastError=null`, `pendingFix=null`, `portPrompt=null`, `manualPrompt=null`, `manualAction=null`, `alreadyInstalled=false`
12. `appendHistory('prepared', ...)`.
13. `detailCache.invalidate(project.id, vmName, id)`.

`driver.describeCommand` shown in UI contains no secrets. Linux `configArg='positional'` produces `sudo bash <root>/script/<script> <decrypted config> [args]`; `env:CONFIG_PATH` produces `sudo CONFIG_PATH=<decrypted config> bash <script>`; otherwise `sudo bash <script>`. Windows uses `powershell.exe -File ...` / `@cfg` display; actual generated runner uses `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File kf-run.ps1`.

### `syncScript(project, vmName, id)`

Described above. Key differences from `prepare`: no form reset; no `values.json.enc` rewrite; no `built.files`; no config rewrite; no state change except `command`, `scriptSha256`, `scriptSyncedAt`; refuses `running`. Local script read errors propagate. Source current script + generated runner replace stale VM copies.

### `run(project, vmName, id, emit, { approve=false, restart=false })`

#### Start and re-sync

1. Per-`${vm.ip}:${id}` `running` lock; `detailCache.invalidate`.
2. Require `driver.readInstallation`. Require `meta`. If `meta.state==='running'`, reject unless `approve===true` or `restart===true`; reject concurrent in-process lock. `restart=true` on a saved `running` install appends `restarted`, `Re-run requested for a stalled installation`. HTTP `run` exposes `restart=1`; `approve` is separate. `prepare` rejects preparing over a currently running install; `syncScript` rejects it too.
3. Read + `decrypt(valuesEnc, passFor(vm,id))`. If `values.json.enc` is absent, re-submit form. Note `approve` still needs saved values and a `pendingFix`.
4. **Self-heal before executing:** read current backend `entry.script`, compute SHA-256, upload it; `writeManualWorkerConfig`; regenerate/upload runner; rebuild `built`; update `command` + `scriptSha256` if changed. Therefore a prepared VM can replace an old KubeForge installer before run. `Preflight`, output wrapper, script fixes and KB fixes shipped by a newer backend are picked up. `prepare` + `run` always re-upload; `syncScript` is the no-change update path.
5. `save(patch)` merges + writes `meta`; `finish(state,message,extra)` saves state + appends history + emits `status`, returns `{ state, message, ...extra }`.

#### Attempt loop

Each iteration:

1. `save({ state:'running', attempts:+1, lastError:null, pendingFix:null })`; append `attempt_started`; emit `running` + `Running <script> (attempt N)`.
2. **`preflightGate(values)`** on supported Linux/Windows VMs unless `entry.noPreflight`.
3. If pre-flight returns `stop`, return it. If `gate.host` has repairable host findings, **do not run vendor script this iteration**; `code='preflight'`, `tail=gate.host`, emit `[preflight] ...`; send those findings to AI. Otherwise run `executeScript`.
4. If nonzero and `alreadyInstalledNote(tail)` finds `KF_ALREADY_INSTALLED: <message>`, append `already_installed`, save `lastError`, return `failed` + `alreadyInstalled=true` + `manualAction`; no AI. Other already-installed output can reach `failureInvestigator`, which also maps `inst-software-already-installed` to `terminal`.
5. If `code===0`:
   - if `solution`, `settleSolution('resolved', { retry: { exitCode:0, state:'completed' } })`.
   - If a fix was applied, call `harness.recordOutcome(lastFix, true, { verifiedCase: harness.buildVerifiedCase(...) })`; `harness.rememberVerifiedFix`. `lastFixIssue.output` is the real original error line; `lastFixEntries` contains actual successful commands. **Only verified retry success records learned success.**
   - **On success remove `script/` only** (`driver.removeScripts`), emit `[cleanup] removed KubeForge scripts`; state/config/history/logs/status remain. Cleanup failure does not turn a successful install into failed; message notes `scripts could not be removed`. On success `finish('completed', ..., { completedAt, lastError:null })`.
6. On nonzero failure:
   - `pickErrorLine(tail)`; append `attempt_failed`; `lastError`.
   - If `solution` from an applied fix, `settleSolution(still_failing/fix_failed, retry...)`; `harness.recordOutcome(lastFix,false)`.
   - `solution = { attempt, command, error, exitCode, diagnosis:null, fix:null, outcome:'diagnosing' }`.
   - Unsupported driver -> `unsupported` + failed.
   - `MAX_FIX_ATTEMPTS = 3`; if already applied 3 fixes -> `stopped`, `Still failing after 3 automatic fix attempts`.
   - Repeated `code + errorLine` since last fix -> `stopped`, `The same failure repeated after the fix; stopping so a human can look`.
   - In `repairHarness`, identical fix output twice and bounded retry loops are also guarded.
   - Ask `harness.prepareFix` with:
     - `issue.key='install-<id>'`, `issue.label`, `issue.software=id`, `issue.root`, `issue.task='KubeForge-<id>'`, `issue.vmName`, `issue.description`, `issue.output`, `issue.severity='high'`, `command=entry.script`
     - `output=tail.slice(-100)`, `evidence.command=entry.script`, `evidence.stdout=tail.slice(-80)`, `evidence.stderr=''`, `evidence.exit_code=code`
     - current/desired state where available, `stage='install:<id>'`, `autoApproveRisky=project.autoApproveRisky`, `applyFix`, `emit`.
   - `description` says whether vendor script failed with exit code or pre-flight found a host problem.

### `executeScript`

- Rebuilds `built`.
- Environment sent to vendor script:
```text
DEBIAN_FRONTEND=noninteractive
KF_HOST_USER=<VM username, if any>
KF_HOST_PASSWORD=<VM password, only for password auth, if any>
...built.env
...built.secrets
```
- `KF_HOST_USER` / `KF_HOST_PASSWORD` are passed on private stdin/payload channels, never command line, never written to disk, and `KF_HOST_PASSWORD` + `built.secrets` are redacted in logs.
- `driver.execute(..., passFor(vm,id), emit, redact(...), env)`.
- `built.secrets` are extracted at run time from saved encrypted **form values**. `worker-config.json.enc` itself is built `config`, not `built.secrets`. Vendor config names secrets by env var; values are provided only in environment for this run.

### `applyFix`

Builds:
```text
vmName, key='install-<script>', description='<label> installation fix',
root=<root>, task='KubeForge-<id>', software=<id>
```
Adds `stage='remediation'`, placeholders `{{ROOT}}` / `{{TASK}}`. Linux `remediationEngine.applyRemediation`; Windows `winRemediationEngine.applyWindowsRemediation`. Results normalized for `success`, `exitCode`, `stdout`, `stderr`, `command`, `rollbackCommand`, `note`. Each result emits `[fix] ok/FAILED (exit N): <command-or-note>`. `solution.fix` uses `fixSummary` (`command`, `exitCode`, `success`, `stdout`, `stderr`, `note`, clipped 2000); remediation `rollbackCommand` remains on remediation result, not `solution.fix`. Stops at first failed remediation command. `fix.ok` requires at least one result and every result successful. `approve` uses `approvedBy='user'` and `solution.fix.approvedBy='user'`; automatic installer runs mark `solution.fix.auto=true`.

### Solution record `solution.json`

`saveSolution` writes `{ host, software, script, platform, updatedAt, ...record }`. Fields used:
```text
attempt, command, error, exitCode, diagnosis, fix, outcome, approvedBy, reason,
retry, verification, manualPrompt, manualAction, detail, verifiedCase (not sent raw in summary)
```
- `diagnosisSummary`: `rootCause`, `explanation`, `matchedId`, `confidence`, `riskLevel`, `plan[]`; `plan` has `action`, `description`, `command`. The original `remediation_plan` passed to `applyFix` can carry `rollback`, `dynamic`, `destructive`, and `risk`, but those are not copied into `solution.diagnosis.plan`.
- `fixSummary`: `command`, `exitCode`, `success`, `stdout`, `stderr`, `note`, clipped stdout/stderr to 2000 chars.
- Outcomes written include `diagnosing`, `applied`, `resolved`, `still_failing`, `fix_failed`, `awaiting_approval`, `ai_unavailable`, `terminal`, `manual_action`, `stopped`, `unsupported`, `awaiting_verification`, `fix_failed`. `appendHistory('ai_solution', ...)`.
- Solution records are read back by `store.readInstallation`, `installer.details`, `hostStatus`, frontend `SolutionPanel` + AI commands. They are saved even for unsuccessful AI attempts when `solution` exists.

### History and metadata updates

`store.appendHistory(id,type,message,data?)`. Common installer event types:
```text
prepared, script_synced, attempt_started, attempt_failed, already_installed,
preflight_blocked, preflight_host_issue, diagnosis, fix_applied, ai_solution,
manual_action_confirmed, port_takeover_failed, port_decision, restarted,
uninstall_failed
```
After `run`, `uninstall`, `retryPorts`, `clearPort`, `acknowledgeManual`, `syncScript`, routes `rememberResult`, `hostStatus.update`, `project.save`. `detailCache.invalidate` happens on prepare/run/sync/retry/clear/ack/uninstall and finish of run. `detailCache.invalidate(projectId, vmName?, software?)`. `detailCache` itself does not read the VM.

---

## 5. Pre-flight `backend/src/install/preflight.ts`, `Preflight.sh`, `Preflight.ps1`

### Purpose

Preflight runs **before anything real is installed**. It exists because late failures can leave packages/software behind; retrying with corrected ports then sees “already installed” or another stale conflict. Findings are read-only; repairs are applied separately by KubeForge AI, or a choice is requested from the user. `Preflight.sh` says it changes nothing; `Preflight.ps1` says it changes nothing. Linux `Preflight.sh` may **wait** for apt/dpkg locks; Windows `Preflight.ps1` may wait for Windows Installer. Neither installs or removes software.

### `preflight.plan(id, values, os)`

Common output `PreflightPlan { software, os?, ports[], storage[] }`. `ports` entries are `PortCheck { port, fieldKey, label, ownUnit, ownPath?, ownHttpSys? }`. `storage` entries are `{ path, bytes }`. Disk estimate `need(mb)=ceil(mb * 1MiB * 1.2)`; `HEADROOM=1.2`. Ports come from `catalog.portFields`. Explicit ports `1..65535`, deduped. `PORT_PATH_RE` maps instance ports.

**Linux port checks** (`plan`, `os='linux'`):
- Tomcat per instance: HTTP `p`, shutdown `p+1`, redirect `p+2`; `ownUnit=tomcat-<name>\.service`. `p` comes from `instances[i].port`, `fieldKey=instances[i].port`. Same `fieldKey` means retry changes instance HTTP port while preserving offsets.
- WildFly per instance: HTTP `p`, management `9990 + (p - 8080)`; `ownUnit=wildfly-<name>\.service`. Name sanitization prevents regex injection.
- NGINX per instance `listen_port`, `ownUnit=nginx-<name>\.service`.
- PostgreSQL instance ports `ownUnit=postgresql-<name>\.service`.
- MySQL `mysqld?\.service`.
- Harbor `http_port`, `https_port` only if `https`, `ownUnit=''`.
- other port-bearing ids use returned port fields. `kerberos`, `mysql` etc. get whatever `portFields` returns.
- Storage estimates:
  - Tomcat `install_root`, `storage_mb`
  - WildFly `install_base`, `storage_mb`
  - PostgreSQL first instance `data_directory`, `storage_mb`, default `/var/lib/postgresql`
  - MySQL `/var/lib/mysql`, `storage_mb`
  - Docker `/var/lib/docker`, `storage_mb`
  - NGINX `/`, `storage_mb`
  - Harbor `data_dir` default `/data/harbor`, **at least 40 GiB**
- Only absolute `/...` paths. Own-unit listener on requested port does not create conflict.

**Windows `planWindows`**:
- Tomcat `p`, `p+1`, `ownUnit=Tomcat-<name>`; no `p+2`; storage `install_root`, `storage_mb`, default `C:\Apache`.
- PostgreSQL `ownUnit=postgresql.*`; storage first `data_directory`, `C:\Postgresql`, `storage_mb`.
- NGINX `ownPath=C:\ProgramData\KubeForge\nginx\runtime\`; storage `C:\`, `storage_mb`.
- Docker `C:\ProgramData\docker`, `storage_mb`.
- IIS `ownUnit=W3SVC`, `ownHttpSys=true`; storage `site_path`, `C:\inetpub\wwwroot`, `storage_mb`.
- PostgreSQL, Docker etc. use form-derived ports. Windows-only `iis` port fields map `instances[].port`, etc. when supplied. Disk paths `C:\...`. `WIN_WAIT_SECONDS=40`; `waitSeconds`. `nginxRoot`.

### Linux `Preflight.sh`

Invoked without uploading; backend reads file and sends it on stdin:
```text
bash -s -- --software ID
  [--port PORT:OWNUNIT_REGEX]...
  [--storage PATH:BYTES]...
  [--lock-wait SECONDS]        default 120; backend passes preflight.run lockWait=120
```
Shell safe quoting via `shellSingleQuote`. `KF_PF_SKIP_APT`, `KF_PF_APT_ETC` test hooks. Output protocol: each finding `KF_PF <json>`; final `KF_PF_DONE`. Malformed `KF_PF` JSON lines are ignored. If `KF_PF_DONE` absent, `preflight.run` returns `{ ok:false }`, not findings; installer logs pre-flight could not run and proceeds. Exit code itself is not the decision; findings are.

**Checks:**
- **Ports:** Linux `ss`, then `lsof`, then `/proc/net/tcp*`; `pid=...`, `/proc/<pid>/comm`, `/proc/<pid>/cgroup`, `unit_of_pid`, `ps`. `owned=true` if `OWNUNIT_REGEX` full-matches unit. `busy`, `pid`, `process`, `unit`, `owned`; `free`. Unknown PID/process still reports busy; unknown ownership is not conflict if `owned`. No PID available `pid=0`, `process=unknown`.
- **Storage:** nearest existing ancestor probe; `df -PB1`; `free`, `required`, `status=ok/low/unknown`, `probe`. Required includes estimate + 20%.
- **Apt:** on apt hosts unless `KF_PF_SKIP_APT=1`:
  - scan `/etc/apt/sources.list`, `sources.list.d/*.list`, `sources.list.d/*.sources` for active `deb` / `deb-src` / `URIs:` `cdrom:`, `file:/cdrom`, `file:///cdrom`; emit `apt_cdrom`. Disabled `#` lines are not matched. Official network repositories are unaffected.
  - wait for apt/dpkg locks `/var/lib/dpkg/lock-frontend`, `/var/lib/dpkg/lock`, `/var/lib/apt/lists/lock`, `/var/cache/apt/archives/lock`; `fuser`, `pgrep`, `unattended-upgrade-shutdown`; poll 5s up to `LOCK_WAIT`. `apt_lock bad`, `apt_lock ok`, `waited`.
  - `dpkg --audit`; `dpkg_interrupted`.
- **Foreign software:** `nginx` – if `nginx` exists, `present`; `owned` true if `/var/lib/nginx-automation/kubeforge-installed-package` or `/var/log/nginx-automation/*.jsonl` contains `"event":"nginx_installed"`. `harbor` – scan `/opt/harbor`, `/opt/harbor-*`, `/usr/local/harbor`, require `harbor.yml` or `docker-compose.yml`; `owned=false`. Foreign = `check=present status=present !owned`. `harbor` also has foreign Harbor containers in the real script; pre-flight's directory checks and script checks both matter. KubeForge-owned NGINX is reused.

### Windows `Preflight.ps1`

Invoked by uploading `script/Preflight.ps1`, then `[scriptblock]::Create(ReadAllText(...))` + `-SpecB64`. JSON spec is base64 UTF-8, avoiding command-line quoting. Base64 contains `software`, `waitSeconds`, `ports`, `storage`, `nginxRoot`; `ownService`, `ownPath`, `ownHttpSys`. No extra secret. Output `KF_PF <json>` + `KF_PF_DONE`. Any `KF_PF_DONE` + parseable `KF_PF` lines is `ok`; no `KF_PF_DONE` => `ok:false`. Malformed lines are skipped.

**Checks:**
- `Get-NetTCPConnection -State Listen`, `OwningProcess`, `Get-Process`, `Win32_Process`, service map `Win32_Service`, `name`, `path`, `unit`, `owned`.
- Owned checks: `ownService` regex against service names; `ownPath` prefix against exe path; `ownHttpSys` + PID 4 + W3SVC for IIS; PostgreSQL/NGINX owned services as planned; `free` / `busy`.
- `Get-CimInstance Win32_LogicalDisk`, `FreeSpace`, root drive, `required`, `free`, `low`, `unknown`.
- Pending reboot registry `Component Based Servicing\RebootPending`, `WindowsUpdate\Auto Update\RebootRequired`; `reboot_pending bad`, `detail`.
- `Global\_MSIExecute`, `msiexec`, `TiWorker`, `TrustedInstaller`; `Test-MsiBusy`; `UnauthorizedAccessException` means busy; wait up to `waitSeconds`; `msi_busy bad`, `msi_busy ok`, `waited`. Never stops/kills servicing.
- Foreign NGINX checks existing `nginx.exe`, `nginx*` service/process, `C:\nginx`, existing KubeForge NGINX version + `kubeforge-installed`, `nginx-*`, root paths; ignores instances under `C:\ProgramData\KubeForge\nginx\runtime`. KubeForge-owned NGINX reused; foreign `present`.

### `evaluate()` decisions

Output lists:
```text
portConflicts   port, fieldKey, label, pid, process, unit; foreign !owned busy only
lowStorage      path, probe, required, free; status=low
foreign         software, path; check=present status=present !owned
host            repairable strings phrased like real script errors
rebootPending   Windows restart required details or null
waitedForLock   apt / MSI lock wait seconds or 0
```
- apt cdrom -> phrase matching `inst-apt-cdrom-source`, names `file:/cdrom/dists`, `failed to fetch cdrom`, source `line`, `file`.
- `dpkg_interrupted` -> `dpkg was interrupted`, `dpkg --configure -a`, `dpkg --audit`.
- `apt_lock` bad -> `Could not get lock`, lock-frontend, PID/process, waited.
- `msi_busy` bad -> `Global\_MSIExecute`, error `1618`, another installation in progress, waited; matching `win-msi-installer-busy`. `msi_busy ok` only adjusts `waitedForLock`.
- Own-unit ports are not conflicts.

### `preflightGate(vals)`

Order in `installer`:
1. Nothing if not Linux/Windows or `entry.noPreflight`.
2. `preflight.plan(id, vals, vm.os)`. Emit step listing ports + disk + `pending reboot, Windows Installer` (Windows) / `apt/dpkg health` (Linux).
3. `preflight.run`; if throws / `ok:false`, emit `[preflight] could not run`, return no block. **Pre-flight itself can never prevent install merely because checking failed.**
4. Log `[preflight]` findings except `free` / `ok`; log `waitedForLock`.
5. `waitedForLock`, `findings`, `portConflicts`, etc. not persisted to meta except prompts/history.
6. **Foreign** => `already_installed`, `failed`, `alreadyInstalled=true`, `manualAction`, message `<label> is already installed/present... Nothing was changed. Use existing installation, or uninstall it first and re-run.` History `preflight_blocked check=present`; no port prompt.
7. **Port conflicts** => `portHolders.inspect` for exactly busy ports. `portPrompt`:
```text
matchedId='inst-port-in-use', reason/message, fields, holders, holderInspectError,
ports=busy, conflicts, preflight=true
```
Message says nothing installed yet; choose free ports or keep current and confirm stopping exact process. `failed` + `manualAction`, `portPrompt`. `portHolders.inspect` failure does not hide changing-port choice; `holderInspectError`. History `preflight_blocked check=port`, `ports`.
8. **Reboot pending** (Windows) => `failed`, `manualPrompt id='preflight-reboot'`, `title='Restart the Windows VM'`, `matchedId='win-reboot-pending'`, `external=true`, instructions restart + confirm + rerun.
9. **Low storage** => `failed`, `manualPrompt id='preflight-disk'`, `title='Free disk space on the VM'`, `matchedId='inst-insufficient-disk'`, `external=true`, message nothing installed + required/free + actions.
10. Remaining `host` findings do **not** block immediate preflight; they are emitted + history `preflight_host_issue`, `code='preflight'`, fed to AI. No `[preflight] ports free...` in that case. Otherwise emit ports/disk/package checks good.

### Port inspection `backend/src/install/portHolders.ts`

- Linux `ss -ltnpH`, `lsof`, `/proc`, `ps`; Windows `Get-NetTCPConnection`, `Win32_Process`, owner. `normalize` dedupe `port:pid`, protected checks. `protectedReason`: low PID `<=5`, system processes, KubeForge / `kf-run`, `sshd`, `winrm`, `wsmprovhost`, remote access, etc. `LINUX_PROTECTED_NAME`, `WINDOWS_PROTECTED_NAME`, `PROTECTED_COMMAND`. `commandsFor`.
- `inspect` read-only.
- `stop`, called only after explicit `clearPort` confirmation, re-inspects before action. Linux `kill -TERM`, short wait, `kill -0`, `kill -KILL`; Windows `Stop-Process -Id N -Force`. `kill` commands in Linux are generated `kill -TERM N`, `kill -KILL N`, shown but actual `remote.sh` runs generated commands. No PID killing in `retryPorts`. `clearPort` verifies `still`; protected PID not killed. `commandsFor` is display; `stop` emits executed commands.

### Non-preflight port prompting `portPromptFor`

Used when AI matches `inst-port-in-use` or similar `PORT_ISSUE_RE` / port-in-use output for a not-known-existing install. Fields include **all** `catalog.portFields`, not just failing field. Holder inspection runs read-only. Message `KubeForge did not find an existing ... installation`, `portPrompt.ports` is not set on this path; `clearPort` then uses field values. `holderInspectError`. User has exactly two choices: new free port(s), or keep port + explicitly stop displayed exact PID(s); never automatic. `manualPlaybooks` recognizes `PORT_CONFLICT`, `inst-port-in-use`, `.*-port-in-use`, `.*port-conflict`, returns `skipPrompt` so this dedicated prompt is rendered.

---

## 6. Remote transport

### Linux `backend/src/install/remote.ts`

- `withVm(vm, fn, opts?)`: `getCredential(vm.credentialRef)` from `cryptoVault`; `sshClient.withConnection(vm, credential, conn => fn(makeRemote(conn, credential)), opts)`. No registered credential => `400`. SSH key/password/host verification and timeouts are `sshClient` responsibilities.
- `makeRemote(conn, credential).sh(command, { stdin='', onLine=null })`:
  ```bash
  sudo -S -p '' bash -c <shellSingleQuote(command)>
  ```
  Sends `[sudo password line if needed] + stdin`. **Recent hardening:** `sudoNeedsPassword()` runs `sudo -n -p '' bash -c ':'` once per connection. Only if sudo actually needs authentication does it prepend `credential.secret + '\n'`. On NOPASSWD or cached sudo it does not consume a phantom password. This protects `writeFile` base64 payloads. `sudoNeedsPw` cached per connection. Password only for `authType==='password'`.
- `sh` streams SSH `stdout` + `stderr`, splits lines, calls `onLine`, returns full `{ code, stdout, stderr }`, `code=1` if no exit code. `raw(command,...)` runs without sudo (Kerberos OpenSSH DC).
- `writeFile(path, content, mode='0600')`: creates parent directory, base64-encodes content (Buffer or UTF-8), wraps lines at 76 chars, sends base64 on stdin, writes `path.kf-tmp`, `chmod`, atomic `mv -f`. No secret in shell command.
- `readFile(path)`: `base64 -w0`, returns Buffer or `null`.
- `credential`, `ShResult`, `withVm`, `makeRemote`.

### Windows `backend/src/install/winrm.ts`

- `withWinVm`, `makeWinRemote`, `psq`, `ps`, PowerShell script bootstrapping, `setExecutor` test hook, `verifyWinrmCertificatePin`, `normaliseWinrmFingerprint`, `applyWinrmCustomCa`.
- `psq` PowerShell single-quoted literal escaping.
- `bootstrap(script)`: base64 UTF-8 + `Invoke-Expression`, checks `cmd.exe` command-line capacity `MAX_BOOTSTRAP=7400`, chunks upload `CHUNK=3000` where applicable.
- `wrapScript(script)`: accumulate output, capture errors, emit `KFOUT:<base64>`, `KFCODE`. This is used for individual PowerShell calls, not a substitute for generated `kf-run.ps1` streaming log output. Failure still returns output accumulated before failure.
- `parse`: extracts `KFOUT`, `KFCODE`, returns `{ code, stdout }`; missing markers => `protocolError`, raw/diagnostic output.
- WinRM certificate pinning/custom CA support `applyWinrmCustomCa`, `verifyWinrmCertificatePin`, `normaliseWinrmFingerprint`.
- `remote.ps` generated by `makeWinRemote`, WinRM runs PowerShell Administrator on target. `winRemediationEngine` uses same channel; no separate agent or extra port.

### Shell quoting helpers

- `shellQuote.shellSingleQuote`, re-exported `sshClient.shellSingleQuote`, used for Linux args/paths.
- `catalog` regex validation for instance names, paths, symlinks, ports.
- Windows generated PowerShell uses `psq`, `winwrapper`, catalog `WIN_PATH_RE`, no browser shell.

---

## 7. Generated target runners

### Linux `backend/src/install/wrapper.ts` -> `/opt/kubeforge/<id>/kf-run.sh`

`runnerScript(id, entry, args)` generates bash with `set -Eeuo pipefail`. `ROOT=/opt/kubeforge/<id>`. It:
1. reads stdin lines:
   ```text
   KFKEY:<passphrase>
   KFENV:<NAME>:<base64(value)>   (NAME must match shell identifier regex)
   KFEND
   ```
2. requires `KFKEY`; exports each `KFENV`; unsets `KFKEY`.
3. `mkdir -p $ROOT/{logs,audit,status}`; chmod config 700 at prepare;
4. invokes vendor script:
   - `configArg='positional'`: `bash script/<script> "$CFG" <shellSingleQuote(args)...>`
   - `configArg='env:CONFIG_PATH'`: `CONFIG_PATH="$CFG" bash script/<script>`
   - `configArg='none'`: `bash script/<script>`
   - uninstall `configArg='positional'`: `"$CFG"` + args; Kerberos `noDecrypt` can leave `$CFG` empty
5. `< /dev/null`; capture `rc`.
6. Unless `noStatus`, write `$ROOT/status/runner.json`: `{ exit_code, started_at, finished_at, script }`.
7. `exit $rc`. It does **not** itself `tee` vendor output to `kf-run.log`. Live output reaches KubeForge over SSH. Vendor scripts may `tee` their own `logs/install-*.log`.

**Decrypt block `DECRYPT_BLOCK`:** `mktemp /dev/shm` or `mktemp`, chmod 600, trap remove, `openssl enc -d -aes-256-cbc -pbkdf2 -iter 100000 -md sha256 -pass stdin`, input `worker-config.json.enc`, key on stdin, output temp. Failure exit 91 unless `noDecrypt` / optional uninstall.

**`OPTIONAL_DECRYPT_BLOCK`** (`entry.decryptOptional`, used for uninstallers): try encrypted `worker-config.json.enc`; on failure use existing plaintext `worker-config.json`; otherwise `CFG=''`; emit explanatory warning; vendor uninstaller uses standard paths and installed units. **`noDecrypt`** skips decryption. **`noStatus`** suppresses runner status. **`uninstall`** passed through for Windows; Linux uninstallers control their own cleanup.

### Windows `backend/src/install/winwrapper.ts` -> `kf-run.ps1`

`winRunnerScript(id, root, entry, argv, exe, opts)` generates PowerShell:
1. `$ROOT`; `$logFile=logs/kf-run.log` (or sibling uninstall log `uninstallPaths`); `$statusFile=status/runner.json` (or sibling uninstall status); `$utf8`.
2. `Log()` append line. `KF` output `*>&1 | ForEach-Object { Log ([string]$_) }`.
3. reads + deletes `run/payload.json` `{ key, env }`; sets process env; decrypts `config/worker-config.json.enc` to temp `run/cfg-*.json`; `Unblock-File`; cleanup temp in `finally`.
4. vendor script invocation `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File script/<entry.script> ...`.
5. `@cfg` -> temp decrypted path; `@env:NAME` -> `$env:NAME`; `-ConfigPath @cfg`; `noDecrypt` skip.
6. Captures `$LASTEXITCODE`, errors into log, `ERROR: Installer script exited with code N`; exit code; `runner.json`; removes `KubeForge-<id>` scheduled task in `finally`.
- `DECRYPT` Windows AES-CBC `Salted__`, salt bytes `[8..15]`, `Rfc2898DeriveBytes` SHA256 100000, key 32 + IV 16, PKCS7, `KFKEY`; output temp.
- `uninstallPaths(id, root)`: log/status in `C:\ProgramData\KubeForge\kf-<id>-runner\kf-<id>-uninstall.log` + `kf-<id>-uninstall-runner.json`, sibling of root. Keeps logs readable when uninstaller removes `$ROOT`. Both `SYSTEM` and `Administrators`.
- `winOptions`: `startMode` `task` (register `KubeForge-<id>`, run `SYSTEM`, Highest, start) or process; `exe`, `pollMs`, `maxMinutes`. `winRoot`, `BASE`.

---

## 8. What is uploaded / created on target VM

### Linux per-software tree

```text
/opt/kubeforge/<id>/
  script/<InstallerScript>.sh       uploaded; removed on successful install; re-uploaded
  script/Preflight.sh               where applicable; uploaded transiently
  script/<Uninstaller>.sh           uploaded for uninstall
  script/UninstallCommon.sh         shared helper uploaded for uninstall
  kf-run.sh                         generated runner
  config/
    worker-config.json.enc          encrypted built.config
    values.json.enc                 encrypted original sanitized form values
    worker-config.json              Windows-Docker exception; Linux manual fallback only if independently present
  logs/                             vendor installer logs + KubeForge state; not removed except by uninstall
    install-*.log                   vendor `tee` logs when provided
  audit/                            vendor JSONL audit when provided
  status/                           runner + vendor status
  status/runner.json                generated runner result
  meta.json                         KubeForge installation metadata
  history.jsonl                     KubeForge event history
  solution.json                     last AI investigation/fix + retry/outcome
  extra files                       any catalog `built.files`
```

Uninstall logs for Linux vendor uninstallers are `/var/log/kubeforge-uninstall/<id>-uninstall-*.log`. On KubeForge-driven successful uninstall, `drivers.cleanup` removes root + matching uninstall logs; individual vendor `--keep-logs` / `KF_REMOVE_LOGS` are not passed by KubeForge.

### Windows per-software tree

```text
C:\ProgramData\KubeForge\<id>\
  script\<InstallerScript>.ps1
  script\Preflight.ps1              transient
  script\<Uninstaller>.ps1
  script\UninstallCommon.ps1
  kf-run.ps1
  config\worker-config.json.enc
  config\values.json.enc
  config.json + config\worker-config.json   only Windows Docker manual-run exception
  logs\kf-run.log
  logs\*                            vendor logs when provided
  audit\*                           vendor audit when provided
  status\runner.json
  status\*                          vendor status when provided
  run\payload.json                  transient; removed at runner start
  run\cfg-*.json                    temp; removed in runner
  meta.json
  history.jsonl
  solution.json
```
`C:\ProgramData\KubeForge\kf-<id>-runner\` holds uninstall log/status sibling. `C:\ProgramData\KubeForge\kerberos-dc\` etc. are ordinary per-id roots.

### `meta.json`

Written by `store.writeMeta`. In addition to fields in `prepare`, includes recently added `scriptSha256`, `scriptSyncedAt`, `scriptOutdated`/`currentScriptSha256` when read, `uninstallFailed`, `uninstall`, `manualDecision`, `portDecision`, `lastError`, `alreadyInstalled`, `manualPrompt`, `portPrompt`, `pendingFix`, `completedAt`. `meta.accounts` stores generated account labels/usernames/database only; `reveal=1` reads real generated secret env values from encrypted values/runtime output according to `installer.details`. Secrets are never placed in `meta.command`.

### `store.ts`

- `BASE=/opt/kubeforge`, `rootOf`.
- `sections('@@KF:name...')`; `parseJson`, `parseAudit`, `parseHistory`, `listeningPorts`, `withListeningPorts`.
- `parseAudit` accepts JSONL, JSON array, single object, vendor audit shapes; emits `{ step, status, detail, time }`; `logTail`, `auditFile`, `logFile`.
- `readInstallation` output:
```text
software, meta, status, runner, solution, history, steps, auditFile, logFile, logTail, ports
```
  `status` picks latest `status/*.json` excluding `runner.json`; `runner` reads `status/runner.json`; `logTail` reads newest `logs/*.log` last 120; `logFile`; `auditFile`; `audit` reads newest `audit/*` or `logs/*.jsonl`, last 300; `history` last 200; `ports` merges `meta.ports` + `listening` from `ss -ltnH`.
- `listInstallations` returns light `meta` + last exit + per ports; `writeSolution`, `appendHistory`, `writeMeta`.
- On-host, not MongoDB, is source of truth. KubeForge's `hostStatus` is a cached projection.

### Crypto `backend/src/install/crypto.ts`

- `CREDENTIAL_ENCRYPTION_KEY` (hex) required.
- `derivePassphrase(scope)`: HMAC-SHA256 keyed by master key over `kubeforge:<scope>`; output hex. Scope `${vm.ip}:${id}` for installs.
- **CBC worker configs:** `encryptCbc(plaintext, passphrase)`. OpenSSL-compatible AES-256-CBC `Salted__`, 8-byte salt, PBKDF2-SHA256 iterations 100000, derive key 32 + IV 16.
- **GCM helper `encrypt` / `decrypt`:** `KFGCM1` magic + version 1 + salt 16 + iv 12 + tag 16 + ciphertext; PBKDF2-SHA256 100000 key; random salt/iv. `decrypt` accepts GCM + legacy CBC.
- Passwords are not printed in `driver.describeCommand`. `redactor` masks KubeForge-known secrets on live output; `dynamicAiGuard.containsSecretMaterial` checks generated commands; `verifiedCommands` rejects learned secrets; `cases._DESTRUCTIVE` rejects known destructive commands in learned cases. This is separate from raw persisted vendor logs.

---

## 9. Logs and live output

### Linux live output

`drivers.linux.execute` runs `bash <root>/kf-run.sh`. `remote.sh(..., onLine)` receives SSH `stdout` + `stderr`. `lineSplitter` splits `\n`, removes trailing `\r`, flushes remainder. `onLine` applies `redact`, adds the line to rolling **`tail` max 300**, emits `{ type:'log', line }`. Because vendor output reaches SSH regardless of whether it is written to a file, terminal output streams live. KubeForge itself doesn't create `kf-run.log` on Linux.

**Persistence** depends on vendor script. Many installers use `exec > >(tee -a "$LOG") 2>&1`. Tomcat `LOG="$LOG_DIR/install-$(...).log"`, `LOG_DIR="$ROOT/logs"`; WildFly `LOG="$ROOT/logs/install-$(...).log"`. Not every script tees full terminal output. `store.logTail`, KubeForge `details`, `hostStatus`, UI read persisted `logs/*.log`, `history`, `audit`, `solution`, `status`; they are not a separate KubeForge console transcript.

### Windows live output

KubeForge's `kf-run.ps1` **does** create `logs/kf-run.log`, captures `*>&1`, and writes each output object as text. Backend `drivers.windows.execute` polls it:
```text
offset byte offset; read new bytes; base64; read status runner.json; task state
```
- Max chunk 65536 bytes per poll; incremental `pending.text`; split `\r?\n`; final drain after `done`.
- `take` emits `{ type:'log', line }`, applies `redact`, rolling **`tail` max 300**; `onLine` output is not also echoed to backend console.
- `runner.json` `exit_code`; `done`. `winOptions.pollMs`, `winOptions.maxMinutes`; timeout. `missing` thresholds: 20 contact failures; 5 ended-without-result. `The install task ended without reporting a result`, task state, recent log hint.
- `status` + `logs`, `history`, `audit`, `solution`.

### Event types

```text
log     { type:'log', line }
step    { type:'step', message }
status  { type:'status', state, message }
done    { type:'done', result }
error   { type:'error', message, details }
```
Frontend adds `» <message>` for `step`, `ERROR: <message>` for errors. Backend adds `[fix]`, `[cleanup]`, `[stop]`, `[preflight]`, `[port]` where shown. SSE `type='status'` for `running`, `completed`, `failed`, `awaiting_approval`, `uninstalled`, etc.

### Frontend output (`frontend/src/pages/HostsProject.tsx`, `frontend/src/components/HostDrawer.tsx`, `frontend/src/api/client.ts`)

- `streamInstall()` `EventSource`, JSON SSE, `onLog`, `onStep`, `onStatus`, `onDone`, `onError`, closes on done/error.
- `HostsProject.stream()` appends `log`, prefixes `step`, keeps last **600** lines per host + software, tracks state/message/finished. `pool(...,3,...)` runs multi-host installs 3 at a time.
- Host drawer per-script terminal + saved details. `LogViewer`. `SolutionPanel`, `ManualPrompt`, `PortPrompt`, `WebLinks`. API `syncInstallScript`, `retryInstallPorts`, `clearInstalledPort`, `ackManualAction`, `prepareInstall`. Local `syncScript`, `retryPorts`, `takeoverPort`, `acknowledgeManual`. `Update script on VM`, `Re-run without fix`, `Apply fix & re-run`.
- `webLinks` generated `{ label,url,note }`. Browser links appear only when state=`completed`. KubeForge currently generates links for:
  - Tomcat welcome + `/manager/html`, Manager shown when configured; note remote vs localhost-only
  - WildFly HTTP + management `/console`, note loopback-only vs management account
  - NGINX `/` + `/health` on Linux; Windows NGINX `/`; IIS `/`
  - Harbor HTTPS `/`, Harbor HTTP `/`
  - IPv6 host `[...]`; `http`; host + recorded ports; no links for non-web software or no host/port.
- Catalog `manager_remote` (Tomcat) `managerRemote`, `web.manager`, `web.managementBind`, `web.os`. Linux Tomcat installer `MANAGER_REMOTE`, removes `RemoteAddrValve` localhost restriction when remote allowed; stays password protected.

### Installed application logs vs installer logs

KubeForge's `logs/` and `kf-run.log` contain output of the **installer**, not necessarily runtime logs of installed software. Separately inspect service/application logs on target:
- Tomcat `$CATALINA_BASE/logs`, e.g. `catalina.out`, `localhost`, `manager`, plus `kubeforge` install logs
- WildFly `<instance-base>/standalone/log/server.log`
- NGINX `/var/log/nginx-instances/<name>`, per-instance service `journalctl -u nginx-<name>`, or Windows NGINX `logs`
- PostgreSQL server logs / systemd journal / Windows Event Log + service logs
- MySQL `mysqld`, `mysql`, `/var/log/mysql`, or Windows service logs
- Docker `docker logs`, `docker events`, `journalctl -u docker`, or Windows event/service logs
- Harbor `/var/log/harbor-automation`, Harbor containers, `docker compose` logs
- Kerberos Windows Event Log, DC `dc-setup-status.json`, worker `worker-setup-status.json`, `logs/worker-setup.log`, `logs`.

---

## 10. Script-specific current additions and hardening

This section records recently added code in the current working tree; it does not imply commits or external verification.

### Backend installer / routes

- **Pre-flight:** `preflight.ts`, `Preflight.sh`, `Preflight.ps1`, `preflightGate`, preflight unit/e2e tests. Checks before installing; port + disk + package + reboot + foreign checks; correct prompts; no silent blocking when preflight itself fails. Tomcat port+1/+2, WildFly management, etc. `Preflight` on re-run recognizes own unit.
- **Port correctness:** `catalog.portFields`, `applyPortValues`, `retryPorts`, `clearPort`, `portHolders`; `portPrompt.ports`, `holderInspectError`, preflight `conflicts`, `reason`, `message`, `matchedId`, `fields`, `holders`. Pre-flight ensures late conflicts don't leave partial installs.
- **Script freshness:** `backendScript`, `scriptSha256`, `scriptOutdated`, `currentScriptSha256`, `scriptSyncedAt`, `syncScript`, `POST sync-script`. `run` updates stale hash. `syncScript` replaces script + runner. Scripts removed on successful install are re-uploaded.
- **Output integrity:** `pickErrorLine` benign noise filtering; real error no longer hidden by benign `Backend ... callback failed` / `summary kept locally`. `solution`, `repairHarness` output; `case` learning.
- **Safe remote write:** `remote.writeFile` atomic tmp+mv + base64 + correct `sudo -n` probe; `sudo` password prefix only when required. Conditional `sudoNeedsPassword`.
- **Runner uninstall:** `OPTIONAL_DECRYPT_BLOCK`, `decryptOptional`; uninstall proceeds with plaintext fallback or no config; standard paths + installed units; no abort because `CREDENTIAL_ENCRYPTION_KEY` or worker config lost. Linux `KF_ALREADY_INSTALLED`.
- **Cleanup:** `drivers.cleanup` removes `/var/log/kubeforge-uninstall/<id>-uninstall-*.log` (glob outside quotes); `removeScripts` only removes `script/`, never config/status/history/logs; `UninstallCommon` recursively verifies gone + safe paths.
- **AI matching:** `failureInvestigator` additions `inst-tomcat-manager-access`, `inst-script-sigpipe-exit-141`, `inst-apt-cdrom-source`, `win-msi-installer-busy`. `inst-port-in-use` runs before `inst-software-already-installed`; concrete bind conflict wins over benign reuse lines. Bare `already exists` removed. `alreadyInstalled` checks still run first if script itself says already installed.
- **Apt cdrom:** patterns for `cdrom:`, `file:/cdrom`, `file:///cdrom`, `/cdrom/dists`, failed fetch / media change; `.list`, `.sources`, `deb`, `deb-src`, `URIs`; preflight scans + repair matching; `evidenceCatalog` `package-sources`, `apt`. Fix backs up source files, comments only stale entries, refreshes package index. KB `inst-apt-cdrom-source`.
- **SIGPIPE:** vendor Linux pipelines changed from early-exit readers (`head`, `grep -q`, `grep -m`, early `awk exit`, `sort | head`) to consume input + `sed`, full `awk END`, etc. because `set -Eeuo pipefail` + `SIGPIPE` => **141**. `inst-script-sigpipe-exit-141`.
- **Case learning quality:** `repairHarness.isGenericCaseSignature`; real observed error `output`, `investigation`, `verifiedCase`; `lastFixIssue.output`. AI `cases._is_generic` rejects empty/generic `installation fix`, `install-*`, `<software> installation fix`; blocked from record/retrieve. `rememberVerifiedFix` per-VM **5**, commands **4**, no secrets/stdout.

### Per-software Linux changes currently in working tree

- **Tomcat:** preflight ports + space; `manager_remote`; `manager-gui,manager-status`; no `manager-script`; correct `http://tomcat.apache.org/xml` namespace; repair broken `ns0`; update existing user + password; form source of truth; `roles`; Manager + ROOT context descriptors; shared `CATALINA_HOME`, per-instance `CATALINA_BASE`; per instance port/shutdown/redirect; webapps; firewall; service wait + welcome + `/manager/html`; fail `401`, `403`, `404`, rejected login / denied; shutdown order. Uninstall removes units, bases, shared home, account only if KubeForge-owned, symlinks, firewall, packages created, KubeForge state; purge `data_root`.
- **WildFly:** SIGPIPE-safe version/hash reads; `port_owned_by_this_instance` requires `ss` listener + `/proc/<pid>/cmdline` + `java` + exact `-Djboss.server.base.dir=<base>`; service active or listener owned by this instance reuses; foreign conflict; `already_running`; no kill; `wait_service=no` when external listener; readiness checks port + service where appropriate; avoid false `already exists`. Uninstall removes units, bases, homes, staging, account/group, symlinks, firewall, KubeForge state; purge data root.
- **NGINX:** ports checked before install; KubeForge-owned reuse + `kubeforge-installed-package` / `nginx_installed` audit marker; `OWNED_MARKER`; `owned_by_kubeforge`; `quiet_distro_service`; per-instance; preserve `KF_ALREADY_INSTALLED` for foreign. SIGPIPE hardening. Uninstall removes per-site units + state + package + KubeForge logs; purge web roots. KubeForge `installer` only offers uninstall for a KubeForge `completed` installation; the vendor `NginxUninstall.sh` itself removes NGINX packages when invoked. **Windows NGINX** checks ports first; TLS 1.2; KubeForge-owned reuse; foreign checks; `kubeforge-installed`; `nginx_downloaded`.
- **PostgreSQL:** server vs client `initdb`, `pg_ctl`, `psql`; `find_pg_bin`; distro + Ubuntu codenames `jammy/noble/resolute`; PGDG prompts + `DEBIAN_FRONTEND`; SIGPIPE `Candidate`; version + data; instance ports; service readiness; `detect_distro` newline; `callback return 0`. Uninstall removes created per-instance services + processes + symlinks + firewall + packages + PGDG conditionally + KubeForge; purge data.
- **MySQL:** no MariaDB; version checks; `mysql` vs `mysqld`; SIGPIPE; readiness; `zz-software-installation-mysql.cnf`; no vendor overwrite. Uninstall removes packages + KubeForge + drop-in + symlinks + firewall; purge `/var/lib/mysql`, `/etc/mysql`, `/var/log/mysql`, data dir; `mysql-common` retained.
- **Docker:** SIGPIPE. Uninstall distinguishes KubeForge-installed vs pre-existing (`SKIPPED_ALREADY_INSTALLED`, audit `Execute official Docker installer`); KubeForge-owned packages/repo/symlinks removed; foreign Docker left; Harbor still installed blocks; running containers warning; `/var/lib/docker`, `/var/lib/containerd`, `/etc/docker` only purge; Harbor check.
- **Harbor:** SIGPIPE; `version_ge`; release selection; `find_existing_harbor`; `check_firewall`; preflight; install dir + version + data. Uninstall `docker compose down -v`, removes Harbor `harbor-*` + `harbor_*` matching KubeForge/compose label + `goharbor` images, not generic `nginx`/`redis`, firewall, logs/lock, KubeForge; purge `DATA_DIR`; `KF_REMOVE_PACKAGES`, `KF_REMOVE_LOGS`, `KF_DRY_RUN`.
- **Kerberos:** `KerberosWorker` uses `/opt/kubeforge/kerberos`, worker config `worker-config.enc`, `worker-setup-status.json`, `worker-setup.log`, package dry-run + storage headroom; ready `READY_FOR_BACKEND_EXECUTION`. Uninstall removes KubeForge state; `/etc/krb5.keytab` only purge; domain membership not undone (`realm leave` optional); KubeForge-owned account checks in common.
- **UninstallCommon:** `kf_uninstall_init`, `kf_query`, `kf_json`, `kf_query []`, `kf_remove_units`, `kf_remove_unit`, `kf_remove_paths`, `kf_remove_symlinks`, `kf_remove_instance_ports`, `kf_remove_firewall_ports`, `kf_remove_packages`, `kf_remove_account`, `kf_kill_using`, `kf_verify_gone`, `kf_finish`, `kf_warn`, `kf_run`, `kf_add_audit_dir`, `kf_remove_empty_dirs`, `kf_kill_user`, protected paths. Optional args `--purge-data`, `--keep-packages`, `--keep-symlinks`, `--keep-logs`, `-y/--yes`, `--help`, `KF_DRY_RUN`, `KF_FAKE_INSTALLED`, `KF_UNINSTALL_LOG_DIR`, `KF_SYSTEMD_DIR`. Every cleanup step best effort; **final verification fails if required artifacts remain**.

---

## 11. Uninstall process in detail

`catalog.UNINSTALL_SCRIPTS` maps ids for Linux + Windows. Uninstall scripts are read from `driver.scriptDir`. For each uninstall:
1. `catalog.uninstallScript(id, vm.os)`, `400` if no matching script.
2. `driver.readInstallation`; require `meta.software===id`.
3. Require retryable `state='completed'` or `uninstallFailed=true`; `running`, `prepared`, `failed`, `uninstalled`, etc. rejected.
4. `running` lock.
5. `detailCache.invalidate`.
6. `ensureDirs`.
7. Upload `script/<uninstaller>`, generated runner, shared `UninstallCommon` helper (`UninstallCommon.sh` Linux / `UninstallCommon.ps1` Windows).
8. Generated runner receives **same KubeForge key** `passFor(vm,id)`; secrets map `{}`; env `{}`. Config fallback tries `worker-config.json.enc`, then plaintext `worker-config.json`, then no config.
9. Linux args `['--yes', ...(purgeData ? ['--purge-data'] : [])]`. Windows args `['-Yes', ...(purgeData ? ['-PurgeData'] : [])]`, plus `['-ConfigPath','@cfg', ...]` unless `noDecrypt`. Hidden `kerberos-dc` `noDecrypt=true`. Kerberos DC id `kerberos-dc`, root `C:\ProgramData\KubeForge\kerberos-dc`.
10. `emit step Running <uninstaller> on <vmName>`. `driver.execute`; `emit log`, `status`.
11. On `code===0`, `driver.cleanup(root)`, emit `[cleanup] removed all KubeForge traces`; remove matching uninstall logs; cleanup failure records `uninstallFailed` or `cleanupNote`, tries `state='uninstalled'`, still returns uninstalled-with-cleanup-note if appropriate; `driver.cleanup` failure does not necessarily mean vendor uninstall failed.
12. On nonzero, `pickErrorLine(tail)`, `uninstall_failed`, `state='completed'`, `uninstallFailed=true`, `lastError`, failed result `Uninstall failed (exit N): ...`.
13. Success `state='uninstalled'`, `uninstallFailed=false`, `lastError=null`, `message`. KubeForge `rememberResult`. Failed uninstall can be retried.

**Purge data** deletes application data where script supports it (databases, web roots, Docker images/volumes as implemented, Harbor registry data, PostgreSQL clusters, etc.). Without it, **application data** remains. KubeForge's `purgeData` does not select `keep-packages`; KubeForge-driven uninstall uses vendor defaults. Nothing outside recorded configuration + software's own KubeForge locations is intentionally removed; vendor scripts contain safeguards for foreign/system/pre-existing items.

---

## 12. Kerberos `backend/src/install/kerberos.ts`

### Supported model

Kerberos `kerberosSetupOrchestrator.ts` calls Kerberos **`start`**, **`runDc`**, and worker setup. `kerberos.ts` itself manages generated session + target scripts; it does not create a Kubernetes cluster.

`start(project,input,baseUrl)`:
- `dcVm`, `workers`; `dcVm != any worker`; workers **must be Linux**; if hosts have `DC`/`Worker` roles, DC must have `DC`, workers `Worker`.
- Domain `domain_fqdn`, `netbios_name`, DSRM password **at least 8**; DSRM from input or encrypted `project.kerberosSetup.dsrm`; passphrase `kerberos-dsrm:<project.id>`; base URL `PUBLIC_BASE_URL` or `setup.baseUrl` or supplied `backend_url`, else error instructing `PUBLIC_BASE_URL`.
- Prepare each Linux worker `installer.prepare(project, worker, 'kerberos', values)`, which uploads `KerberosWorker.sh`, `kf-run.sh`, encrypted files. Worker records `{ name, ip, username, ssh_port, os:'linux' }`. Credentials via `getCredential(worker.credentialRef)`.
- Save `project.kerberos` `{ dcVm, workers, domain_fqdn, netbios_name, dsrm encrypted, baseUrl, createdAt, dc state='prepared', workers... }`, `markModified`, `save`.
- `publicSession` strips DSRM, returns `endpoints`.
- `kerberos-dc` hidden Windows catalog; `runDc` requires Windows DC. It reads `KerberosDC.ps1`, uploads it + `kf-run.ps1`. `KerberosDC.ps1` gets `BackendConfigEndpoint`, `BackendReadyEndpoint`, `ApiToken`, `StateRoot`. Token `KF_DC_TOKEN=tokenFor(project.id)`. `tokenFor` HMAC/SHA-derived per project `kerberos-token`. `tokenOk` timing-safe equal. Bearer `Bearer <token>`.
- `configResponse` returns `domain_fqdn`, `netbios_name`, `dsrm_password`, `workers`, `dc_ip`, `workers[].ip/os/username/ssh_port`, `workers[].destination='/opt/kubeforge/kerberos/config/worker-config.enc'`, `config_package`. `config_package` is `encryptCbc(JSON.stringify({ domain_fqdn, netbios_name, dc_ip, issued_at }), derivePassphrase("kerberos-package:<projectId>"))`, base64.
- `configResponse` URL `/api/kerberos/config?project=<id>`, `workerReady` `/api/kerberos/worker-ready`. `workerReady` authenticates then finds worker by `ip`; returns `404` if no worker. It `setImmediate`s `installer.run(worker,'kerberos',noop)`, records result `hostStatus`, `project.save`.
- `runDc` reads `kerberos`, builds URLs; runs scheduled `KerberosDC.ps1`; reads `status/dc-setup-status.json`; `state`, `message`, `waiting_for_reboot`, `COMPLETED`, `FAILED`; redacts KubeForge token; includes bounded `detail`. If WinRM stops responding during DC promotion reboot, `waiting_for_reboot`, restart + re-run.
- Kerberos worker on VM `KerberosWorker.sh` reads `/opt/kubeforge/kerberos/config/worker-config.enc`, verifies package format, decrypts worker-config payload, validates domain, calculates required package space with package-manager dry runs + 20%, writes `worker-setup-status.json`, tee logs. Its KubeForge runner itself uses `noDecrypt`, because domain-controller setup supplies `worker-config.enc`, not KubeForge `worker-config.json.enc`. Skips if `READY_FOR_BACKEND_EXECUTION`.

---

## 13. How KubeForge AI helps solve the problem

### Nothing runs without a failure; nothing AI suggests runs unchecked

On vendor or pre-flight failure, KubeForge first tries to identify the **root cause**, not merely reprint the visible symptom. The pipeline is:

```text
failed output / pre-flight findings
  -> failureInvestigator.investigate
       key, label, signatures, evidenceCommands, fingerprint, playbookId
  -> read-only evidence already collected by preflight/vendor + failure evidence
  -> additional read-only evidence commands
  -> aiClient.diagnose
  -> KubeForge AI retrieval + diagnosis + remediation proposal
  -> safetyEngine + dynamicAiGuard + manualPlaybooks
  -> remediationEngine / winRemediationEngine
  -> retry original vendor script
  -> verify success from actual exit code + vendor verification + preflight
```

KubeForge AI can help in six concrete ways:

1. **Match known failure patterns.** `failureInvestigator.PLAYBOOKS` has canonical `key`s matching AI KB ids. It extracts distinctive `signatures`, strips ANSI, removes duplicates, scores failure-like lines, preserves trusted keys, maps placeholders `{{ROOT}}` / `{{TASK}}`, scopes tasks (`software`, `kubernetes`, `kerberos`), chooses Linux/Windows evidence. `suggestedIssueKey` + `issueKey`, `label`, `description`, `output`, `command`, `os`, `vmName`, `stage`, `software`, `context`.
2. **Ask for targeted, read-only evidence.** Playbook `evidence`, `windowsEvidence`, `EXTRA_EVIDENCE_COMMANDS`, `evidenceCatalog.CATALOG`, `selectProbes`. `evidenceEngine.collectDynamicEvidence`, `collectEvidence`. Commands run as **root/sudo** on Linux only where KubeForge uses `sshClient.exec(...sudo...)`, read-only by contract. No fix runs in evidence. `max 8`, output `4000`, combined evidence `16`, AI `12`, outputs clipped; KubeForge sends `tail`.
3. **Return a structured diagnosis.** `root_cause`, `explanation`, `remediation_plan`, `confidence`, `risk_level`, `matched_id`, `matched_knowledge`, `matched_ids`, `scores`, `signals`, `planner`, `planner_note`, `abstained`, `case_matches`, optional `reasoning`. Remediation steps `{ action, description, command|null, rollback|null, dynamic?, destructive? }`. **No command** means manual review; KubeForge uses deterministic manual playbooks or an external-change prompt, never invents shell.
4. **Choose root-cause remedies.** Known KB remedies are commands/procedures tied to actual cause. KubeForge AI retrieval uses error + evidence + canonical key + OS + distro + CNI + method + stage + software. `_evidence_corroborates`, `MIN_MATCH_SCORE`, calibrated confidence `0.05..0.98`, ambiguity margin, `MIN_AUTO_CONFIDENCE=0.62`, `MIN_ADAPTIVE_CONFIDENCE=0.62`, `MIN_ABSTAIN_CONFIDENCE=0.30`, confidence threshold in backend `0.62`. Unknown/weak matches abstain.
5. **Gather more evidence once when weak.** `repairHarness` detects `abstained`, confidence `<0.62`, `reasoning.needs_more_evidence`. Up to `MAX_ADAPTIVE_PROBES=2`. It first asks `aiClient.suggestProbes` for read-only probes; `dynamicAiGuard.validProbeCommands`, `isReadOnlyCommand`, allowed shapes + no secrets + no chaining + paths; rejected output falls back `evidenceCatalog.selectProbes`. It runs + re-asks AI. Failed adaptive probes don't erase a usable first diagnosis.
6. **Apply + verify + remember verified fixes.** Safe plan -> `applyFix`; then retry; **verification is actual original installation success**, not merely fix commands returning `0`. Verified commands are sanitized + length-clipped; `solution.json`, `history`, per-VM `repairHistory`, `recordOutcome`, verified-case POST. Learned case retrieval can later match a similar real error. `recordOutcome` `/feedback`, `/cases`, dynamic-KB candidate. Learned candidates require approval where KubeForge's dynamic KB workflow requires it; already-approved dynamic KB entries are still checked per command.

### What AI receives (and what it does not receive)

**Received:** canonical issue + label + description + bounded log excerpt + read-only evidence + exit code + extracted signatures + current/desired state + OS/distro/CNI/method/stage/software + project `tenantId`, `vmName`. AI settings `platformSettings` are forwarded only non-secret.

**Not required / not sent in this flow:** no model-specific explanation; no credentials; no `KF_HOST_PASSWORD`, `KFKEY`, `KFENV`, generated `secrets`, `CREDENTIAL_ENCRYPTION_KEY`, DSRM, `KF_DC_TOKEN`, private key. Backend `dynamicAiGuard`, `_apply_model_plan`, `_apply_freeform_plan`, `_unsafe_dynamic_command`, `safetyEngine`, `verifiedCommands`, `cases._DESTRUCTIVE`, `redactor`, `UNSAFE_CHARS`, `SENSITIVE_PATH`, remediation checks reduce accidental secret/unsafe commands; only `dynamicAiGuard.containsSecretMaterial`, `verifiedCommands`, `_apply_freeform_plan`, etc. checks secrets in proposed commands.

### Safety gate `safetyEngine`

A plan normally applies automatically only if:
```text
at least one executable command
no destructive step / always-risky action
not hard-blocked dynamic command
confidence >= 0.62
matched_id known
risk_level low OR medium
no high risk
no conflicting safety flags
```
`evaluateSafety` returns `SAFE` or `RISKY`, reason.
- **Low risk:** reversible + known + confident + command + not high.
- **Medium risk:** auto-applied by policy if otherwise `SAFE`; exact command emitted + saved; **not** that it is merely recommended.
- **High risk:** `RISKY`, needs explicit approval (or can run only through explicit approval; not auto).
- `isHardBlocked` = `destructive`, `ALWAYS_RISKY_ACTIONS` (`delete_data`,`wipe_etcd`,`reboot_host`), unsafe dynamic, secret material, `DESTRUCTIVE_COMMAND_PATTERNS`, `Remove-Item` dangerous forms, `rm -rf /`, `mkfs`, `shutdown/reboot`, etc. **Never auto-applied.**
- `hardBlocked` can send an exact plan to approval; explicit user **Apply fix & re-run** approves backend-stored plan. It cannot be auto-applied silently.
- `project.autoApproveRisky` can allow non-hard-blocked `RISKY` plans in `repairHarness`; **hard-blocked / destructive plans still require explicit approval**, not automatic.
- **Dynamic commands** (model-written or dynamic-KB) are untrusted and re-validated. `dynamicAiGuard.isAllowlistedDynamicCommand`, allowed services/packages/modules/sysctls/paths, no `;&|` backticks `>` `$` `\` newline quotes, no `..`, no sensitive paths, no `~/`, matching OS. Only reversible known shapes; examples Linux `systemctl start/restart/reload/try-restart/enable`, `swapoff/on -a`, `modprobe`, allowed `apt/apt-get/dnf/yum/apk install`, `sysctl -w`, `mkdir`, `touch`, `chmod`, allowed `docker`/`crictl pull`; Windows `Start-Service`, `Restart-Service`, `Install-WindowsFeature` allowed, matching names. No arbitrary shell.

### Retry bounds and stopping

- `installer.MAX_FIX_ATTEMPTS=3` per installation run.
- `repairHarness.DEFAULT_MAX_ATTEMPTS=3` for `runRepairLoop`.
- One adaptive evidence round + refined diagnosis.
- `nextFailure` appends new output/signatures; `previousFingerprint`; stop if **same fix output occurs twice** or **same failure repeated after fix**; stop `ai_unavailable`, `manual_action`, `awaiting_approval`, `terminal`, `stopped`, `fix_failed`, `unsupported`, etc.
- `applyFix` stops at first failed command; no piling changes onto failed change.
- **No automatic rollback** in `repairHarness` / software `remediationEngine`. `rollback` / `rollbackCommand` fields are recorded where supplied; destructive changes require approval. Other workflows outside software-install (Kubernetes provisioning) have their own rollback; don't confuse it with this pipeline. Uninstall is separate and explicit.

### Manual playbooks `manualPlaybooks`

When AI returns `manual_review` / no executable command:
- **`TERMINAL`:** `inst-software-already-installed`.
- **`PORT_CONFLICT`:** `inst-port-in-use`, `.*-port-in-use`, `.*port-conflict`, etc. KubeForge renders dedicated port prompt instead of arbitrary command.
- **`HOST_PLAYBOOKS`:** fixed commands only (e.g. `dpkg`, disk cleanup, service restart, MariaDB conflict backup/remove, Harbor, Kerberos-related fixed playbooks); no AI interpolation. `rollback`, `destructive`, `inspection`.
- **`EXTERNAL_EXACT` / `EXTERNAL_PATTERNS`:** resize VM, vault, network/firewall, CIDR, WinRM, Kerberos, Kubernetes cases; external user change + read-only inspection + confirm + re-verify.
- **`SOFTWARE_UNITS`:** only known KubeForge-managed units may be restarted.
- `inspection` read-only commands collected automatically; `inspectionEvidence` bounded. `external`, `destructive`, `commands`, `title`, `reason`, `matchedId`, `id`, `at`.
- `skipPrompt` for port. `port`, `terminal`. No browser `copy/paste command`; backend either auto-applies safe or shows exact commands for one explicit approval.
- Deterministic playbook steps are re-checked with `isHardBlocked`. `playbook.destructive` => explicit approval, never silent auto. `auto` requires confidence `0.62`, `!playbook.destructive`, `!hardBlocked`.

### Concrete root-cause cases already represented

| Failure | KubeForge AI / backend key | What happens |
|---|---|---|
| Stale `deb cdrom`, `deb file:/cdrom`, `cdrom:`, `file:///cdrom`, `/cdrom/dists`, `.list`, `.sources`, Ubuntu Jammy `Release` missing | `inst-apt-cdrom-source` | Reads actual apt sources; disables only active stale installation-media entries after backup; comments `# disabled by KubeForge (stale cdrom source):`; leaves official network repos + disabled lines; `apt-get update`. Retry. Success requires `apt-get update` code `0`, not merely removing a warning. |
| apt/dpkg interrupted | `inst-dpkg-interrupted` | `dpkg --audit`, `dpkg --configure -a`, retry. |
| apt/dpkg lock (unattended upgrades etc.) | `inst-apt-dpkg-lock` | Bounded waiting; **does not kill** unrelated package process unless a separately matched/safe playbook says so. Pre-flight waits. |
| Clock `Release ... not valid yet`, `is not valid yet`, `invalid for another`, `clock skew`, `synchronized:no`, `TLS`, etc. | `inst-release-not-valid-yet` / `time-sync-drift` / `inst-release...` matching in AI KB + backend investigator as supported by current entries | Evidence checks time + sync; `timedatectl`, `chronyc`; `sync_clock` `timedatectl set-ntp true; sleep 10` + rollback `timedatectl set-ntp false`. **Do not treat stale `cdrom` as merely clock.** Stale `cdrom` matching is checked first/specifically. |
| No package found / stale index | `inst-apt-stale-index`, `inst-release-not-valid-yet`, etc. | Refresh only when repository config isn't the blocker; stale `cdrom` requires disable before `apt-get update`. |
| Port in use | `inst-port-in-use` | Pre-flight or script checks listener; exact process/PID shown; no silent kill. New port + re-prepare or confirm stop + retry. Concrete bind conflict takes precedence over `already exists`. |
| Software already installed / present | `inst-software-already-installed` | Terminal no-change; don't reconfigure foreign software; KubeForge-owned re-runs can reuse; `preflight.foreign`; nothing changed. |
| Exit `141`, `SIGPIPE`, early pipe reader + `pipefail` | `inst-script-sigpipe-exit-141` | Correct pipeline vs network/repo issue; re-run uploads corrected KubeForge script. |
| Tomcat Manager `401`, `403`, `404`, bad password, `ns0`, missing Manager | `inst-tomcat-manager-access` | Re-run corrected Tomcat; rewrite namespace/user/password; `manager-gui`,`manager-status`; `manager.xml`; `RemoteAddrValve`; verify `/manager/html`. |
| WildFly instance already running | `inst-port-in-use` vs owned listener | Same instance `-Djboss.server.base.dir=<base>` + listener => reuse + ready; foreign listener => conflict; don't kill. Benign `WildFly ... already exists; reusing it` doesn't mean already-installed failure. |
| Windows Installer `1618`, `_MSIExecute`, MSI/TiWorker/TrustedInstaller, Windows Update | `win-msi-installer-busy` | Wait; never kill servicing; preflight waits `WIN_WAIT_SECONDS=40`; stop with clear message if still busy. |
| Windows pending reboot | `preflight-reboot`, `win-reboot-pending` matching where configured | Explicit restart + confirm + rerun; nothing installed. |
| Insufficient disk | `inst-insufficient-disk`, `preflight-disk` | Required **estimate + 20%**; current usage + required/free shown; free space or purge appropriate caches only if safe; explicit external change + re-run; nothing installed. |
| Tomcat `manager_remote` etc. | `catalog`, not failure key | `manager_remote` defaults `true`, can disable; `allow_remote` separate firewall choice. `manager_password`, `manager_user`. |
| Script on VM stale | `scriptOutdated`, `currentScriptSha256`, `scriptSha256` | Not an AI diagnosis. `syncScript` replaces script + runner. `run` self-heals. |

### Examples of bad matching prevented

- Benign `WildFly 35.0.1.Final already exists; reusing it.` cannot match `already exists` because bare `already exists` was removed; concrete `HTTP port ... already in use` can match `inst-port-in-use`.
- `alreadyInstalledNote` in installer checks actual already-installed output separately, but port conflicts are checked before broad `already installed` in `failureInvestigator`.
- Benign `Backend endpoint not supplied; summary kept locally`, `Backend callback failed`, etc. cannot hide real error via `pickErrorLine`.
- `already installed` must not trigger random apt or port fix. `inst-software-already-installed` is terminal.
- SIGPIPE under `pipefail` must not be misdiagnosed as apt/network/download.
- Generic learned case `Apache Tomcat installation fix`, `install-tomcat`, `install-TomcatInstallation.sh`, `Tomcat installation fix`, etc. can't replay unrelated fix; a plain `TomcatInstallation.sh` signature isn't rejected merely for not matching `install-*`, but any string ending `installation fix`, plus `install-*`, is.

---

## 14. FailureInvestigator `backend/src/services/failureInvestigator.ts`

### Canonical playbooks

`PLAYBOOKS[]`, `key`, `label`, `patterns`, `evidence`, optional `windowsEvidence`, `tasks`, `trustedKey`. Current categories:
- Kubernetes readiness + Linux preflight (`swap`, modules, sysctls, runtime, DNS, time, leftovers)
- Kubernetes distributions `rke2`, `kubespray`, `kubeadm`, CNI `calico`,`cilium`,`flannel`,`weave`,`canal`, CoreDNS, service/network checks
- Linux software install: `inst-tomcat-manager-access`, `inst-script-sigpipe-exit-141`, `inst-apt-dpkg-lock`, `inst-dpkg-interrupted`, `inst-apt-cdrom-source`, `inst-apt-stale-index`, `inst-release-not-valid-yet`, `inst-rpm-metadata`, `inst-prereq-*`, `inst-insufficient-disk`, **`inst-port-in-use` before `inst-software-already-installed`**, `inst-mariadb-conflict`, `inst-pg-datadir-not-empty`, `inst-download-failed`, `win-msi-installer-busy`, `win-*`, Kerberos `kerberos-*`.
- `DEFAULT_LINUX_EVIDENCE`, `DEFAULT_WINDOWS_EVIDENCE`.
- `extractSignatures`, `SIGNAL_RE`, `fingerprint`, `investigate`.

**Recently narrowed matching:** `inst-release-not-valid-yet` KB keyword `"release file"` renamed `"release file is not valid yet"`, while `"is not valid yet"` remains; `time-sync-drift` backend matching `is not valid yet`. `inst-apt-cdrom-source` has priority matching. `inst-port-in-use` ordering prevents `inst-software-already-installed` preempting real bind. `inst-software-already-installed` doesn't match `already exists`.

### EvidenceCatalog `backend/src/services/evidenceCatalog.ts`

`CATALOG`, `TAGS`, `tagsFor`, `selectProbes`. Groups include `package-sources` **first** with `apt` tag; apt sources `.list`,`.sources`,`cdrom`, `file:/cdrom`; `cluster-pods`, `node-network`, `systemd-health`, `dns`, `package-health`, `disk`, `time`, `windows`, Kerberos. `package-sources` read-only apt source inspection; `id`, `os`, `tags`, `commands`. `selectProbes` avoids already-collected commands, honors OS, `limit`, tags.

### RemediationEngine `backend/src/services/remediationEngine.ts`

Linux `applyRemediation`. Filters `remediation_plan` to `step.command`. Sends each in order over one SSH session, **sudo root**; password if `authType='password'`. Entries `{ vmName, issueKey, description, command, rollbackCommand, stdout, stderr, exitCode, success, stage, appliedAt }`. No steps => `requiresManualAction`, `success=false`, `note`, no command. Stops at first `code!==0`. **No commands from browser; no automatic rollback.** Safety was checked upstream.

### WindowsRemediationEngine `backend/src/services/winRemediationEngine.ts`

`applyWindowsRemediation`, `fill`. `{{ROOT}}`=`C:\ProgramData\KubeForge\<software>`, `{{TASK}}`=`KubeForge-<software>`. `r.ps`. Same order + stop-on-first-failure. stdout/stderr 4000. `rollbackCommand`. No-op manual + `requiresManualAction`.

### RepairHarness `backend/src/services/repairHarness.ts`

Functions `diagnoseFailure`, `prepareFix`, `runRepairLoop`, `recordOutcome`, `rememberVerifiedFix`, `buildVerifiedCase`, `hasExecutableFix`, `manualNote`, `MAX_VM_REPAIR_HISTORY=5`.

- `diagnoseFailure` investigation + `collectDynamicEvidence` + `evidence`, `uniqueEvidence`, `appendText`, `askAI`, `suggestProbes`, `nextFailure`. `emitStep`, `emitReasoning`.
- `diagnoseFailure` returns `ai_unavailable`, `diagnosed`; diagnosis has `safety`, `safetyReason`, `hardBlocked`, `investigation`, `issue`.
- `prepareFix` returns `applied`, `fix_failed`, `awaiting_approval`, `terminal`, `manual_action`, `ai_unavailable`, plus `playbook`.
- **Manual `commands` in `awaiting_approval` are exact backend-known or hard-blocked plan commands**, shown for approval; not client-submitted.
- `runRepairLoop` verification `{ success, terminal, evidence, message, failure }`, `verifiedCase`, `recordOutcome`, `rememberVerifiedFix`, `nextFailure`.
- `caseContext` `{ os,distro,cni,method,stage,software }`. `clipHistory`. `verifiedCommands`.
- `buildVerifiedCase` uses `investigation.fingerprint`, `signatures`, `issue.output`, `description`, `key`; `failure`, `rootCause`, `matched_id`, `riskLevel`, `commands`. Rejects `isGenericCaseSignature`; blocks `containsSecretMaterial`.
- `aiClient.cleanPlan`, `cleanEvidence`, `cleanList`, `cleanReasoning`, `requestHeaders`, `scopedConfig`. `AI_SERVICE_URL`, `AI_TIMEOUT_MS`, `AI_ADMIN_TOKEN`, dynamic investigation/apply settings `platformSettings`. AI request `POST /diagnose`, `POST /probe`, `POST /feedback`, `POST /cases`, `POST /dynamic-kb/candidates`, `POST /dynamic-kb/...approve/reject/outcomes`, `GET /dynamic-kb`. Timeout => `504`, other service failure => `502`, invalid response rejected, confidence clamped `0..1`, risk restricted `low/medium/high`, unknown fields dropped.

---

## 15. Drivers `backend/src/install/drivers.ts`

### `forVm(vm)`

Returns `windows` when `vm.os==='windows'`, otherwise `linux`. `assertSafeId(id)` `/^[a-z][a-z0-9-]*$/`. Common `sleep`.

### Linux driver

```text
os='linux'; fixes=true; runnerName='kf-run.sh'
scriptDir backend/scripts/linux
root=store.rootOf(id)
withRemote=withVm
runner=wrapper.runnerScript(id,entry,built.args)
describeCommand
```
- `ensureDirs`: `script config logs audit status`, config chmod 700.
- `putFile`, `putAbs`, `getFile`, `readInstallation`, `listInstallations`, `writeMeta`, `appendHistory`, `writeSolution`.
- `putFile` safe `rel` joined under root by `drivers.linux.putFile`, then `remote.writeFile`; KubeForge calls only known `rel`. `putAbs` used for catalog `built.files`.
- `execute`: key + `KFENV` base64 lines on stdin; `KFEND`; `sudo bash kf-run.sh` via `remote.sh`, output + `onLine`, redacted, `tail`.
- `applyFix`.
- `removeScripts`: `rm -rf -- <root>/script`. `cleanup`: `rm -rf root` + `/var/log/kubeforge-uninstall/<id>-uninstall-*`; `shellSingleQuote`.

### Windows driver

```text
os='windows'; fixes=true; runnerName='kf-run.ps1'
BASE=C:\ProgramData\KubeForge (KF_WIN_BASE override)
scriptDir backend/scripts/windows
root=<BASE>\<id>
withRemote=withWinVm
runner=winRunnerScript(...)
```
- `ensureDirs`: `script config logs audit status run`; ACL `SYSTEM` + `Administrators` `icacls`; uninstall sibling dir.
- `putFile`, `putAbs`, `getFile`, `readInstallation`, `listInstallations`, `appendHistory`, `removeScripts`, `cleanup`, `execute`. Windows `readInstallation` shape same. `writeMeta` + `appendHistory` read/modify `meta.json` + `history.jsonl`.
- `execute` writes `run/payload.json` `{ key, env }`; writes empty log; removes old runner status; registers scheduled task or starts process. Scheduled task `KubeForge-<id>`, runner `kf-run.ps1`, `SYSTEM`, Highest, `-NoProfile`, `-ExecutionPolicy Bypass`.
- `opts.uninstall` uses `uninstallPaths`. `describeCommand`.
- `applyFix`.

---

## 16. `detailCache`, `hostStatus`, `store`, and KubeForge database projection

### `detailCache.ts`

In-memory `Map`, cloned JSON, key `${projectId}\0${vmName}\0${software}\0${reveal?1:0}`. `DEFAULT_TTL_MS=KF_DETAIL_CACHE_TTL_MS || 60000`; `REVEAL_TTL_MS=KF_REVEAL_CACHE_TTL_MS || 15000`; `MAX_ENTRIES=KF_DETAIL_CACHE_MAX || 500`; insertion-oldest evict. `get`, `set`, `invalidate`, `clear`, `size`, `keyFor`. No passwords persisted to disk; `reveal` cache only shorter in-memory.

### `hostStatus.ts`

`rows`, `row`, `snapshot`, `details`, `update`, `isRecent`, `SNAPSHOT_TTL_MS`, `PARALLEL_HOSTS`. Cached `project.hostStatus`. `withLinks`.
- `SNAPSHOT_TTL_MS=KF_HOST_SNAPSHOT_TTL_MS || 60000`; `KF_HOST_SNAPSHOT_PARALLEL || 6`.
- `snapshot` reuses recent `checkedAt` or refreshes hosts `mapLimit`; connection checks; `listInstallations`; per-software details; ports; `uninstallable`.
- `emptyRow`, `clone`, `withLinks`.
- `update(project, vmName, software, { meta=null, remove=false, details=null })`.
- **Not source of truth** – VM `store` is.

### `store.ts` details

`meta`, `history`, `solution`, `audit`, `logTail`, `ports`, `status`.

### `installer.ts` read models

`readDetails` + `details`, and `readOverview` + `overview`, use `store.readInstallation`, `store.listInstallations`, `driver.getFile`, `detailCache`. `readOverview` adds `withScriptFreshness`, `links`, `uninstallable`, filters `uninstalled`, applies `catalog.visibleIds`. `readOverview` filters `kerberos`, `software`. `readDetails` returns `reveal`, `encryptedPreview`, `config`, `values`, `accounts`, `root`, `solution`, `history`, `meta`, `status`, `ports`, `audit`, `logTail`. `encryptedPreview` returns the first bytes of **encrypted** config base64-encoded, not secret plaintext. `snapshot` + `hostStatus`.

---

## 17. Backend file inventory

### `backend/src/install/`

| File | Responsibility |
|---|---|
| `catalog.ts` | Catalog + per-software fields, OS variants, validation, `build`, `web`, `accounts`, `ports`, `files`, `secrets`, `args`, symlink fields, instance fields, `UNINSTALL_SCRIPTS`, `webLinks`, `portFields`, `applyPortValues`, `publicCatalog`, `visibleIds`, `normalize`, `resolve`, `root`. Currently contains Tomcat `manager_remote`, WildFly `web`, Kerberos `special`, Kerberos DC hidden entry, Kerberos worker. |
| `installer.ts` | Main lifecycle `prepare`, `syncScript`, `run`, `executeScript`, `applyFix`, preflight gate, attempts, `retryPorts`, `clearPort`, `acknowledgeManual`, `details`, `overview`, `snapshot`, `uninstall`, `findVm`, `passFor`, `MAX_FIX_ATTEMPTS`; script re-sync + hashes; encrypted config; output + logs; solution + history; port prompts; AI fix + verified learning; `alreadyInstalled`; `pickErrorLine`; `redactor`; KubeForge + vendor extra files. |
| `preflight.ts` | Build preflight plans; Linux + Windows findings; evaluate + messages; run `Preflight.sh` / `Preflight.ps1`. |
| `drivers.ts` | OS driver abstraction Linux + Windows; upload/read/write; generated runner; execute/stream; state; uninstall; cleanup; fixes. |
| `remote.ts` | Linux SSH `sh`, `raw`, `writeFile`, `readFile`; sudo + password handling; base64 atomic uploads; output streaming; `withVm`, `makeRemote`. (Current working tree contains recently added conditional sudo probe; don't overwrite.) |
| `winrm.ts` | Windows WinRM PowerShell; base64 bootstrap; output capture; certificate pinning/CA; `withWinVm`, `makeWinRemote`. |
| `wrapper.ts` | Generated Linux `kf-run.sh`; key + env; config decrypt; invoke; status; optional uninstall fallback. |
| `winwrapper.ts` | Generated Windows `kf-run.ps1`; config decrypt; invoke; output log; status; scheduled-task cleanup; `uninstallPaths`. |
| `crypto.ts` | `CREDENTIAL_ENCRYPTION_KEY`, `derivePassphrase`, CBC + GCM encryption, `decrypt`, salt/iv/tag; per-scope keys. |
| `store.ts` | On-host `/opt/kubeforge` read/write; `meta`, `history`, `solution`, `audit`, `logs`, `status`, `ports`; `sections`, `parseAudit`, `parseHistory`, `parseJson`, `listInstallations`, `readInstallation`. |
| `portHolders.ts` | Find listener PIDs; process/user/command; protected checks; user-authorized termination; verify; re-inspect. |
| `hostStatus.ts` | KubeForge cached host view; links; details; snapshots; updates; TTL. |
| `detailCache.ts` | Short in-memory detail cache; reveal shorter TTL; invalidation. |
| `kerberos.ts` | Kerberos workers + DC `KerberosDC.ps1`; package; encrypted config; DSRM; per-project token; `configResponse`, `workerReady`, `runDc`, `start`, `publicSession`. |

### `backend/src/routes/install.ts`

SSE `stream`, `sseSend`, `sseStart`, `loadProject`, `wrap`, `rememberResult`, `freshDetails`, `softwareAllowed`, `softwareError`. Routes listed in §3. `installRouter`.

### Related backend services

| File | Role in this process |
|---|---|
| `services/repairHarness.ts` | AI investigation, evidence, diagnosis, safety, safe/approved remedy, verify, learning, retry loop. |
| `services/failureInvestigator.ts` | Deterministic failure classifier + canonical playbooks + read-only evidence + signatures + trusted key. |
| `services/evidenceCatalog.ts` | Bounded safe probe catalog + matching. |
| `services/evidenceEngine.ts` | Runs read-only evidence on Linux SSH / Windows WinRM; output normalization + clipping. |
| `services/aiClient.ts` | KubeForge backend client for AI `/diagnose`, `/probe`, feedback + learning, schemas, clipping, timeouts, settings. No provider/model details needed. |
| `services/safetyEngine.ts` | `SAFE` / `RISKY`, hard blocks, confidence `0.62`, known id, risk, destructive patterns, dynamic checks. |
| `services/dynamicAiGuard.ts` | Strict allow-list + secret/shape/path checks for model-generated probes + fixes; `containsSecretMaterial`. |
| `services/manualPlaybooks.ts` | Fixed manual playbooks, terminal already-installed, port conflict, external action, no arbitrary AI command. |
| `services/remediationEngine.ts` | Linux ordered SSH remediation + stop-on-failure + log + rollback field. |
| `services/winRemediationEngine.ts` | Windows ordered PowerShell remediation + `{{ROOT}}`,`{{TASK}}`. |
| `services/sshClient.ts` | SSH connection + `exec` + sudo + `withConnection`. |
| `services/cryptoVault.ts` | `getCredential(vm.credentialRef)`, generated credentials, secret storage; `KF_HOST_USER`, `KF_HOST_PASSWORD` source. |
| `services/shellQuote.ts` | Safe shell quoting. |
| `services/audit.ts`, `middleware/audit.ts` | Request + operation audit. |
| `services/projectAccess.ts`, `services/tenant.ts`, `middleware/auth.ts`, `middleware/security.ts` | Project/tenant isolation + RBAC + rate limits. |
| `services/kerberosSetupOrchestrator.ts` | Kerberos phase + repair orchestration around Kerberos workers/DC; `PUBLIC_BASE_URL`. |
| `services/platformSettings.ts` | Effective AI config; non-secret per-tenant forwarding. |

### `backend/scripts/linux`

Shared `UninstallCommon.sh`. `Preflight.sh`. Installers/uninstallers:
```text
TomcatInstallation.sh / TomcatUninstall.sh
WildFlyInstallation.sh / WildFlyUninstall.sh
PostgreSQLInstallation.sh / PostgreSQLUninstall.sh
MySQLInstallation.sh / MySQLUninstall.sh
DockerInstallation.sh / DockerUninstall.sh
NginxInstallation.sh / NginxUninstall.sh
HarborInstallation.sh / HarborUninstall.sh
KerberosWorker.sh / KerberosWorkerUninstall.sh
```
### `backend/scripts/windows`

Shared `UninstallCommon.ps1`. `Preflight.ps1`. Installers/uninstallers:
```text
TomcatInstallation.ps1 / TomcatUninstall.ps1
PostgreSQLInstallation.ps1 / PostgreSQLUninstall.ps1
MySQLInstallation.ps1 / MySQLUninstall.ps1       (shipped; not catalog-enabled currently)
DockerInstallation.ps1 / DockerUninstall.ps1
NginxInstallation.ps1 / NginxUninstall.ps1
IISInstallation.ps1 / IISUninstall.ps1
KerberosWorker.ps1 / KerberosWorkerUninstall.ps1   (shipped; Kerberos setup uses Linux workers)
KerberosDC.ps1 / KerberosDCUninstall.ps1
```
### `backend/test/`

Relevant current tests:
```text
preflight.test.cts
remote-write.test.cts             user-owned/untracked in current session; do not rewrite
remote-write...                   conditional sudo + writeFile coverage
tomcat-installer.test.cts
web-links.test.cts
failure-investigator.test.cts
harness-resilience.test.cts
repair-harness.test.mts
manual-playbooks.test.cts
evidence-engine.test.cts
evidence-engine...                 package-sources
linux-uninstall.test.cts
e2e-routes.cts                    sync-script + hostStatus + run
e2e-install.cts / e2e-windows.cts live VM tests
```
Other untracked `remote-write.test.cts`, `tomcat-installer.test.cts`, `web-links.test.cts`, `preflight.test.cts` are present; don't assume committed.

---

## 18. End-to-end traces

### Tomcat software install on Linux

```text
User submits Tomcat form
-> POST /api/projects/:id/vms/:vm/installations/tomcat { values }
-> catalog.normalize + validate + build
   version, java_major, install_root, storage_mb, manager_user/password,
   manager_remote, allow_remote, instances[{name,port}], symlink...
-> prepare uploads TomcatInstallation.sh + kf-run.sh + encrypted config + values
-> run re-syncs current script + runner
-> preflight checks p,p+1,p+2 + storage + apt + existing conflicts
-> TomcatInstallation.sh runs
   downloads Tomcat, creates tomcat + per-instance CATALINA_BASE,
   rewrites tomcat-users.xml, deploys ROOT + manager, writes systemd,
   opens firewall if allow_remote, verifies welcome + /manager/html
-> SSE output streams
-> completed + webLinks
```

### apt failure example `file:/cdrom`

```text
TomcatInstallation.sh apt-get update fails on file:/cdrom jammy Release
-> output lines + errorLine
-> failureInvestigator matches inst-apt-cdrom-source
-> evidence reads /etc/apt/sources.list + sources.list.d + actual lines
-> AI returns disable_stale_cdrom_source + refresh_package_index
-> safety checks known id + confidence + non-destructive + medium/low + commands
-> remediation backs up source files, comments active cdrom/file:/cdrom lines, apt-get update
-> original TomcatInstallation.sh retries
-> success only if original script + verification return code 0
-> solution.json outcome resolved, verified case/history/feedback
```

### Port-conflict example

```text
preflight finds p busy by PID 1234
-> meta.portPrompt fields + holders + ports + conflicts
-> user chooses new ports -> retry-port -> prepare re-upload -> run
OR user explicitly keeps port + confirms PID 1234
   -> clear-port re-inspects -> verifies same PID + not protected
   -> kill -TERM / kill -KILL or Stop-Process -> verify free -> run
OR user picks external change / restart / free space / already installed
   -> ack-manual only if external=true -> re-run
```

### Failed install vs prepared re-run

- **Prepared** -> Run.
- **Failed** -> Re-run; pre-flight rechecks; any old logs remain + new attempts append; current script + runner re-uploaded.
- **Awaiting approval** -> Apply fix & re-run OR Re-run without fix.
- **Port prompt** -> choose new ports or explicitly takeover.
- **Manual prompt** -> confirm external change + re-verify.
- **Already installed** -> no change; use existing, uninstall KubeForge-owned, or reconfigure separately.
- **Stale script** -> `sync-script` / `syncScript`.
- **Successful** `script/` removed but logs/state/config/history/solution + installed app remain.

---

## 19. Failure handling and diagnostic checklist

When an install fails, inspect in order:
1. **SSE `error`, `done`, `status`, `step`, last `[fix]`, `[preflight]`, `[port]`, `[cleanup]`, `[stop]`.**
2. `meta.json` `state`, `lastError`, `attempts`, `portPrompt`, `manualPrompt`, `pendingFix`, `alreadyInstalled`, `scriptSha256`.
3. `solution.json` `rootCause`, `explanation`, `matchedId`, `confidence`, `riskLevel`, plan, commands, `outcome`, retry.
4. `history.jsonl`.
5. `logs/` newest installer log; Linux `kf-run` output if vendor logs; Windows `kf-run.log`.
6. `audit/`.
7. `status/`.
8. KubeForge `details`, `overview`, `hostStatus`.
9. On target, confirm service + actual app logs + ports + packages.
10. Confirm VM still reachable + credential + sudo/Administrator + pending reboot + disk + network + OS supported.
11. Check `scriptOutdated` + `syncScript`.
12. Confirm failure wasn't pre-existing foreign software, port, cluster, or other user's process; KubeForge protects it.

**When KubeForge AI cannot run:** `ai_unavailable`, original failure + logs preserved, no remediation invented, re-run after service restored. **When preflight can't run:** proceeds to vendor script. **When only manual review exists:** human applies external change or approves fixed playbook. **When safety says RISKY:** explicit approval or user-selected safe change; hard-blocked never silently runs. **When already installed:** stop, don't overwrite.

---

## 20. Security invariants

- Never execute arbitrary client-submitted shell/PowerShell. Browser sends validated form values + explicit confirmation + explicit ports/PIDs/holders only.
- `approve` applies only backend `meta.pendingFix`.
- AI cannot choose arbitrary hard-blocked/destructive commands for auto.
- Secrets are not placed on shell command line or `driver.describeCommand`; key/payload go on private stdin/channels.
- `KFENV`, `KFKEY`, `KF_HOST_PASSWORD`, `built.secrets`, generated passwords are not printed by KubeForge. `KF_HOST_USER` is passed but not secret-redacted. Live output applies `redact`, which replaces KubeForge-supplied secret values (`>=4` chars); it cannot sanitize arbitrary output a vendor script itself prints.
- KubeForge-written history does not intentionally store credentials. Persisted vendor logs are returned by `details` as stored; KubeForge can't guarantee an arbitrary vendor script didn't print a secret. AI verified-case promotion rejects `containsSecretMaterial`; verified cases contain no raw stdout.
- Source config `values.json.enc`, `worker-config.json.enc`, `payload.json`, temp `CFG` permissions restricted; encrypted tmp + atomic move.
- `reveal=1` is role checked.
- `Preflight` read-only checks except lock waiting; no package changes.
- `evidence` read-only; dynamic probes allow-list; fixed evidence.
- Port kill only explicit confirmation + exact fresh PID + not protected + verify.
- No takeover of foreign software; no overwrite; no second copy by accident.
- Pre-existing uncommitted user-owned `backend/src/install/remote.ts`, `backend/test/remote-write.test.cts` etc. are not to be reverted/removed.

---

## 21. Source map for recent changes

### Current backend diff areas (working tree)

- `backend/src/install/catalog.ts` – `manager_remote`, `web`, `webLinks`, `web` meta.
- `backend/src/install/drivers.ts` – uninstall log cleanup.
- `backend/src/install/hostStatus.ts` – `withLinks`.
- `backend/src/install/installer.ts` – preflight, sync script, hashes, `pickErrorLine`, `portPrompt`, `clearPort`, `retryPorts`, AI cases, `pendingFix`, `approve`, `uninstall` fallback.
- `backend/src/install/preflight.ts` **new**.
- `backend/src/install/remote.ts` – conditional sudo password.
- `backend/src/install/wrapper.ts` – optional uninstall decryption.
- `backend/src/routes/install.ts` – `sync-script`.
- `backend/scripts/linux/Preflight.sh` **new**; `backend/scripts/windows/Preflight.ps1` **new**.
- `backend/scripts/linux/UninstallCommon.sh` – package/symlink/firewall/path/service/data safety + verification.
- `backend/scripts/linux/Tomcat*`; `WildFly*`; `Nginx*`; `PostgreSQL*`; `MySQL*`; `Docker*`; `Harbor*`; `KerberosWorkerUninstall`; `Docker` SIGPIPE etc.
- `backend/scripts/windows/NginxInstallation.ps1`.
- `backend/src/services/failureInvestigator.ts`.
- `backend/src/services/evidenceCatalog.ts`.
- `backend/src/services/repairHarness.ts`.
- AI `ai-service/kb/v1/entries.json`, `ai-service/app/cases.py`.
- Frontend `client.ts`, `HostsProject.tsx`, `HostDrawer.tsx`, types; UI exposes sync + links + prompts + verified repairs.
- `docs/USER_GUIDE.md`, verification docs etc. are separate documentation changes; not required for runtime.
- `backend/test/preflight.test.cts`, `remote-write.test.cts`, `tomcat-installer.test.cts`, `web-links.test.cts`, related backend tests.

### Frontend API names matching backend

```ts
prepareInstall -> POST prepare
syncInstallScript -> POST sync-script
retryInstallPorts -> POST retry-port
clearInstalledPort -> POST clear-port
ackManualAction -> POST ack-manual
streamInstall(.../run) -> SSE run
streamInstall(.../approve) -> SSE approve
streamInstall(.../uninstall?purgeData=1) -> SSE uninstall
```

### Validation commands (repository `backend/`)

```bash
npm run check
npm run test:unit
npm run test:harness
npm run test:ai-engine
```
Targeted tests:
```bash
node --experimental-strip-types --test test/preflight.test.cts
node --experimental-strip-types --test test/tomcat-installer.test.cts
node --experimental-strip-types --test test/web-links.test.cts
node --experimental-strip-types --experimental-test-module-mocks --test test/remote-write.test.cts
node --experimental-strip-types --experimental-test-module-mocks --test test/failure-investigator.test.cts
node --experimental-strip-types --experimental-test-module-mocks --test test/harness-resilience.test.cts
node --experimental-strip-types --test test/linux-uninstall.test.cts
```
### Verification in this worktree

- `npm run check` (backend TypeScript) **passed**.
- `npm run test:unit` **212/213 passed**. The only failure is `backend/test/remote-write.test.cts`: **`sh without payload does not probe for sudo`**; test expects `probes.count===0`, but current `remote.sh` always awaits `sudoNeedsPassword()`. `remote.ts` was not changed.
- Targeted `preflight`, `tomcat-installer`, `web-links`, `linux-uninstall`, `failure-investigator`, `repair-harness`, `harness-resilience`, `manual-playbooks`, `evidence-engine`, `e2e-routes`, `remote-write`, `sync-script` coverage as named above: relevant runs passed except `remote-write.test.cts` case above. `test/e2e-routes.cts` passed including `sync-script`, `hostStatus`, `approve`, `uninstall`, `ack-manual`.
- AI-service targeted `test_diagnose`, `test_accuracy_variants`, `test_cases` (`32 tests`) **passed** using `ai-service/.venv`.
- No live Linux/Windows VM verification, real external services, external AI provider, SMTP, Kerberos DC, or production deploy was performed for this document.
- Check current test output; this worktree contains unrelated existing changes.
